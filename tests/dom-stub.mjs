/**
 * A DOM small enough to run the real clickCheckin() against. Only the surface
 * that function touches: querySelectorAll, getComputedStyle,
 * getBoundingClientRect, click, isConnected, class/attr reads.
 */

class El {
  constructor(spec) {
    this.tag = (spec.tag || "button").toLowerCase();
    this.innerText = spec.text ?? "";
    this.textContent = spec.text ?? "";
    this.className = spec.className || "";
    this.id = spec.id || "";
    this.disabled = !!spec.disabled;
    this.attrs = { ...(spec.attrs || {}) };
    this.hidden = !!spec.hidden;
    this.isConnected = spec.connected !== false;
    this.clicks = 0;
    this.onClick = spec.onClick || null;
    this.width = spec.hidden ? 0 : spec.width ?? 80;
    this.height = spec.hidden ? 0 : spec.height ?? 32;
  }
  getAttribute(name) {
    if (name === "aria-disabled") return this.attrs["aria-disabled"] ?? null;
    return this.attrs[name] ?? null;
  }
  getBoundingClientRect() {
    return { width: this.width, height: this.height, top: 0, left: 0 };
  }
  click() {
    this.clicks++;
    if (this.onClick) this.onClick(this);
  }
  matchesSelector(sel) {
    const s = sel.trim();
    if (s.startsWith("button#")) return this.tag === "button" && this.id === s.slice(7);
    if (s === "button") return this.tag === "button";
    if (s.startsWith(".")) return this.className.split(/\s+/).includes(s.slice(1));
    if (s.startsWith("[role=")) {
      const want = s.replace(/^\[role=['"]?/, "").replace(/['"]?\]$/, "");
      return this.attrs.role === want;
    }
    if (s.includes("[data-testid=")) {
      const want = s.replace(/.*\[data-testid=['"]?/, "").replace(/['"]?\].*/, "");
      return this.attrs["data-testid"] === want;
    }
    // Selectors the stub does not model simply do not match.
    return false;
  }
}

/**
 * makeDocument({ buttons, toasts, turnstile }) installs globals and returns
 * handles. `toasts` may be a function so a click can create one.
 */
/** Install a localStorage/sessionStorage pair for readIdentity() to scan. */
export function makeStorage(localEntries = {}, sessionEntries = null) {
  const mk = (entries) => {
    const map = new Map(Object.entries(entries).map(([k, v]) => [k, typeof v === "string" ? v : JSON.stringify(v)]));
    const api = {
      getItem: (k) => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => map.set(k, String(v)),
      removeItem: (k) => map.delete(k),
      get length() {
        return map.size;
      },
    };
    // readIdentity uses Object.keys(store), so the keys must be own properties.
    for (const k of map.keys()) {
      Object.defineProperty(api, k, { value: map.get(k), enumerable: true, configurable: true });
    }
    return api;
  };
  globalThis.localStorage = mk(localEntries);
  if (sessionEntries) globalThis.sessionStorage = mk(sessionEntries);
  else delete globalThis.sessionStorage;
}

export function resetStorage() {
  delete globalThis.localStorage;
  delete globalThis.sessionStorage;
}

export function makeDocument({ buttons = [], toasts = [], turnstile = false } = {}) {
  const els = buttons.map((b) => new El(b));
  const live = { toasts: [...toasts], turnstile };

  const doc = {
    querySelectorAll(selector) {
      // The banner reader and turnstile probe use fixed selector lists.
      if (/toast|message|alert|notification|el-message/i.test(selector)) {
        return live.toasts.map((t) => new El({ tag: "div", text: t, className: "semi-toast-content" }));
      }
      if (/turnstile|cloudflare|hcaptcha|recaptcha|cf-/i.test(selector)) {
        return live.turnstile ? [new El({ tag: "iframe", text: "" })] : [];
      }
      // The candidate sweep passes a long comma list of button-ish selectors.
      if (selector.includes(",")) return els.filter((e) => !e.hidden);
      return els.filter((e) => e.matchesSelector(selector));
    },
    querySelector(selector) {
      return doc.querySelectorAll(selector)[0] || null;
    },
  };

  globalThis.document = doc;
  globalThis.getComputedStyle = (el) => ({
    visibility: el.hidden ? "hidden" : "visible",
    display: el.hidden ? "none" : "block",
    opacity: el.hidden ? "0" : "1",
  });

  return { els, live };
}

export function resetDom() {
  delete globalThis.document;
  delete globalThis.getComputedStyle;
}
