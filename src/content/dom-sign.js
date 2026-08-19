/**
 * Injected via chrome.scripting.executeScript({ func }). Both functions are
 * stringified and run in the page's isolated world, so they must stay
 * self-contained — no imports, no closure over module scope.
 */

/**
 * Read the logged-in user's id out of the page's own storage.
 *
 * Needed because new-api v1.0.0-rc.1..rc.20 reject every /api/user/* call with
 * 401 unless the New-Api-User header carries the user id — including the call
 * you would otherwise use to *discover* that id. The frontend keeps the user
 * object in localStorage, so read it from there instead.
 *
 * Returns { userId, username, source, keys } — keys is the storage key list,
 * for diagnostics when nothing matches. Never returns token values.
 */
export function readIdentity() {
  const out = { userId: "", username: "", source: "", keys: [] };

  const stores = [];
  try {
    stores.push(["localStorage", localStorage]);
  } catch {
    /* storage can be blocked */
  }
  try {
    stores.push(["sessionStorage", sessionStorage]);
  } catch {
    /* ignore */
  }

  const looksLikeUser = (o) =>
    o && typeof o === "object" && !Array.isArray(o) &&
    (typeof o.id === "number" || /^\d+$/.test(String(o.id ?? "")));

  const take = (o, where) => {
    out.userId = String(o.id);
    out.username = String(o.username ?? o.name ?? o.email ?? "");
    out.source = where;
  };

  for (const [label, store] of stores) {
    let names = [];
    try {
      names = Object.keys(store);
    } catch {
      continue;
    }
    for (const n of names) out.keys.push(`${label}.${n}`);

    // Pass 1: the conventional key names, in preference order.
    for (const key of ["user", "userInfo", "user_info", "currentUser", "profile"]) {
      if (!names.includes(key)) continue;
      try {
        const parsed = JSON.parse(store.getItem(key));
        if (looksLikeUser(parsed)) {
          take(parsed, `${label}.${key}`);
          return out;
        }
        // Some forks nest it one level down.
        for (const inner of ["user", "data", "userInfo"]) {
          if (looksLikeUser(parsed?.[inner])) {
            take(parsed[inner], `${label}.${key}.${inner}`);
            return out;
          }
        }
      } catch {
        /* not JSON */
      }
    }

    // Pass 2: any key whose value parses to something user-shaped.
    for (const n of names) {
      let raw;
      try {
        raw = store.getItem(n);
      } catch {
        continue;
      }
      if (!raw || raw.length > 20000 || !raw.trimStart().startsWith("{")) continue;
      try {
        const parsed = JSON.parse(raw);
        if (looksLikeUser(parsed) && (parsed.username || parsed.name || parsed.email)) {
          take(parsed, `${label}.${n}`);
          return out;
        }
      } catch {
        /* not JSON */
      }
    }
  }

  return out;
}

/** Same-origin fetch from inside the page, so session cookies always apply. */
export function pageFetch(url, method, headersJson, body, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  return fetch(url, {
    method,
    headers: JSON.parse(headersJson),
    body: body || undefined,
    credentials: "include",
    signal: ctrl.signal,
  })
    .then(async (res) => ({ ok: res.ok, httpStatus: res.status, bodyText: await res.text() }))
    .catch((e) => ({
      transportError: e && e.name === "AbortError" ? "页内请求超时" : String((e && e.message) || e),
    }))
    .finally(() => clearTimeout(timer));
}

/**
 * Find the check-in control, click it, and read back whatever the page says.
 * Returns { clicked, label, message, alreadyDisabled, sawTurnstile }.
 */
export function clickCheckin(selectors, textPatterns, waitMs) {
  const lower = (s) => String(s || "").toLowerCase();
  const pats = textPatterns.map(lower);

  const visible = (el) => {
    if (!el || !el.isConnected) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return false;
    const cs = getComputedStyle(el);
    return cs.visibility !== "hidden" && cs.display !== "none" && cs.opacity !== "0";
  };

  // Prefer text match over position: safer than trusting a generic selector.
  const byText = () => {
    const nodes = document.querySelectorAll(
      "button, a[role='button'], [role='button'], .semi-button, .ant-btn, .btn, div[tabindex], span[role='button']"
    );
    const hits = [];
    for (const el of nodes) {
      if (!visible(el)) continue;
      const t = lower(el.innerText || el.textContent || el.getAttribute("aria-label")).trim();
      if (!t || t.length > 24) continue;
      for (const p of pats) {
        if (!t.includes(p)) continue;
        // The keyword has to be most of the label. A sentence that merely
        // mentions 签到 is prose or a container, not the control — clicking it
        // could hit whatever is nested inside.
        if (t.length > p.length + 8) continue;
        hits.push({ el, exact: t === p });
        break;
      }
    }
    hits.sort((a, b) => Number(b.exact) - Number(a.exact));
    return hits.map((h) => h.el);
  };

  const bySelector = () => {
    const out = [];
    for (const sel of selectors) {
      let found = [];
      try {
        found = document.querySelectorAll(sel);
      } catch {
        continue; // tolerate a bad user-supplied selector
      }
      for (const el of found) if (visible(el)) out.push(el);
    }
    return out;
  };

  const isDisabled = (el) =>
    el.disabled === true ||
    el.getAttribute("aria-disabled") === "true" ||
    /disabled/i.test(el.className || "");

  const readBanner = () => {
    const sels = [
      ".semi-toast-content", ".semi-toast", ".ant-message-notice-content", ".ant-message",
      ".Toastify__toast-body", "[role='alert']", ".toast", ".notification", ".el-message",
    ];
    const texts = [];
    for (const sel of sels) {
      for (const el of document.querySelectorAll(sel)) {
        if (!visible(el)) continue;
        const t = (el.innerText || "").trim();
        if (t) texts.push(t);
      }
    }
    return texts.join(" | ").slice(0, 300);
  };

  const sawTurnstile = () =>
    !!document.querySelector(
      "iframe[src*='challenges.cloudflare.com'], .cf-turnstile, iframe[src*='turnstile'], iframe[src*='hcaptcha'], iframe[src*='recaptcha']"
    );

  const deadline = Date.now() + waitMs;

  const attempt = () => {
    const candidates = [...byText(), ...bySelector()];
    if (!candidates.length) {
      if (Date.now() < deadline) return null; // keep polling; SPA may still be rendering
      return {
        clicked: false,
        label: "",
        message: "页面上找不到签到按钮",
        alreadyDisabled: false,
        sawTurnstile: sawTurnstile(),
      };
    }
    const el = candidates[0];
    const label = (el.innerText || el.textContent || "").trim().slice(0, 40);
    if (isDisabled(el)) {
      return {
        clicked: false,
        label,
        message: "按钮为禁用状态，通常表示今日已签到",
        alreadyDisabled: true,
        sawTurnstile: sawTurnstile(),
      };
    }
    el.click();
    return { clicked: true, label, message: "", alreadyDisabled: false, sawTurnstile: false };
  };

  return new Promise((resolve) => {
    const poll = setInterval(() => {
      let r = null;
      try {
        r = attempt();
      } catch (e) {
        clearInterval(poll);
        resolve({ clicked: false, label: "", message: "注入执行出错: " + String(e), alreadyDisabled: false, sawTurnstile: false });
        return;
      }
      if (!r) return;
      clearInterval(poll);
      if (!r.clicked) {
        resolve(r);
        return;
      }
      // Give the request time to land, then scrape the toast for the outcome.
      setTimeout(() => {
        resolve({ ...r, message: readBanner(), sawTurnstile: sawTurnstile() });
      }, 2500);
    }, 400);
  });
}
