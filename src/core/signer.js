/**
 * Check-in engine. For mode "auto" it walks a transport ladder and stops at the
 * first conclusive answer:
 *
 *   token  -> Authorization: Bearer <token> from the worker. No tab needed.
 *   cookie -> worker fetch with credentials:"include". May be dropped by SameSite.
 *   inpage -> same fetch, but executed inside the site's own tab, so the session
 *             cookie always applies.
 *   dom    -> open the tab and click the button. The only path that survives
 *             Turnstile, since the challenge needs a real page.
 */

import { resolveConfig, QUOTA_PER_UNIT } from "./presets.js";
import {
  STATUS, STATUS_LABEL, CAPTCHA_STATUSES, buildHeaders, normalizeSign, bgFetch,
} from "./http.js";
import { withTab, runInTab, hasPermission } from "./tabs.js";
import { pageFetch, clickCheckin, readIdentity } from "../content/dom-sign.js";
import { classifyChallenge, waitForSolve } from "../content/challenge.js";
import { patchSite, today } from "./storage.js";
import { addLog } from "./logger.js";
import { log, warn, groupStart, groupEnd } from "./debug.js";

export { STATUS, STATUS_LABEL };

/** Statuses where trying another transport cannot change the answer. */
const TERMINAL = new Set([STATUS.SUCCESS, STATUS.ALREADY]);

/**
 * The server-side Turnstile middleware rejects with this before any check-in
 * happens, so seeing it means a challenge blocked us — not that check-in failed.
 */
const TOKEN_MISSING_RE = /turnstile\s*token\s*(为空|不能为空|missing|empty)|token\s*为空|请完成.*验证|请先.*验证/i;

const join = (origin, path) =>
  origin.replace(/\/+$/, "") + (path.startsWith("/") ? path : "/" + path);

function requestParts(site, cfg) {
  const method = (cfg.signMethod || "POST").toUpperCase();
  const body = method === "GET" || method === "HEAD" ? "" : cfg.signBody || "";
  return { method, body, headers: buildHeaders(site, cfg, { json: !!body }) };
}

/** One check-in attempt over a single transport. */
async function attempt(site, cfg, transport, timeoutMs) {
  const url = join(site.origin, cfg.signPath);
  const { method, body, headers } = requestParts(site, cfg);
  const norm = (raw) =>
    normalizeSign({ ...raw, family: cfg.family, rewardFields: cfg.rewardFields });

  if (transport === "token") {
    if (!site.accessToken) return { status: STATUS.AUTH_EXPIRED, message: "未配置 access token", reward: null };
    return norm(await bgFetch(url, { method, headers, body, timeoutMs, credentials: "omit" }));
  }

  if (transport === "cookie") {
    const h = { ...headers };
    delete h["Authorization"]; // let the session cookie be the credential
    return norm(await bgFetch(url, { method, headers: h, body, timeoutMs, credentials: "include" }));
  }

  if (transport === "inpage") {
    return await withTab(site.origin + "/", { timeoutMs }, async (tabId) => {
      const raw = await runInTab(tabId, pageFetch, [url, method, JSON.stringify(headers), body, timeoutMs]);
      return norm(raw || { transportError: "页内请求无返回" });
    });
  }

  throw new Error("unknown transport: " + transport);
}

/** DOM mode: click the button on whichever page hosts it. */
async function attemptDom(site, cfg, timeoutMs, solveTimeoutMs = 90000, verify = null) {
  const paths = cfg.dom?.paths?.length ? cfg.dom.paths : ["/"];
  let last = { status: STATUS.UNKNOWN, message: "未执行", reward: null };

  for (const path of paths) {
    const url = join(site.origin, path);
    // eslint-disable-next-line no-await-in-loop
    last = await withTab(url, { timeoutMs, settleMs: 1800 }, async (tabId, promote, release) => {
      const click = () =>
        runInTab(tabId, clickCheckin, [cfg.dom?.selectors || [], cfg.dom?.textPatterns || [], 6000]);
      const classify = (waitMs) => runInTab(tabId, classifyChallenge, [waitMs]);

      const r = await click();
      if (!r) return { status: STATUS.UNKNOWN, message: "注入无返回", reward: null };

      if (r.alreadyDisabled) {
        return { status: STATUS.ALREADY, message: r.message || "按钮已禁用", reward: null };
      }

      const msg = r.message || "";
      // A captcha is in play if we saw a widget, or the site told us the token
      // was missing ("Turnstile token 为空" comes from the server middleware).
      const captchaSuspected = r.sawTurnstile || TOKEN_MISSING_RE.test(msg);
      // Set when a no-message click turns out to have opened a checkbox widget,
      // so the handling below can reuse that classification.
      let ch0 = null;

      if (!r.clicked && !captchaSuspected) {
        // No button found. Before concluding the site has no check-in feature,
        // check whether the page itself was blocked — an interstitial means the
        // app never rendered, so of course there was no button to find.
        const why = (await classify(1200)) || { kind: "none" };
        if (why.kind === "interstitial") {
          await promote();
          return {
            status: STATUS.BLOCKED,
            message: `整页被 ${why.vendor} 拦截（${why.detail}），页面未加载出来，已切到前台`,
            reward: null,
            challenge: why,
          };
        }
        if (why.kind === "image" || why.kind === "checkbox") {
          await promote();
          return {
            status: why.kind === "image" ? STATUS.CAPTCHA_MANUAL : STATUS.CAPTCHA_CLICK,
            message: `页面出现验证（${why.vendor} ${why.detail}），签到按钮不可达，已切到前台`,
            reward: null,
            challenge: why,
          };
        }
        return {
          status: STATUS.NOT_SUPPORTED,
          message: msg || "未找到签到按钮",
          reward: null,
          captchaCleared: true,
        };
      }
      if (r.clicked && msg && !captchaSuspected) {
        const guess = normalizeSign({
          ok: true,
          httpStatus: 200,
          bodyText: JSON.stringify({ success: !/失败|error|错误/i.test(msg), message: msg }),
          family: "new-api",
          rewardFields: cfg.rewardFields,
        });
        return { ...guess, message: msg };
      }
      if (r.clicked && !msg) {
        // Clicked but the page said nothing. This is NOT success — a modal may
        // have opened instead (a captcha the iframe probe cannot see, because
        // sites often draw their own). Classify first, then verify against the
        // site's own status route. Never infer success from having clicked.
        const why = (await classify(2500)) || { kind: "none", vendor: "", detail: "" };
        log("点击后无提示，验证识别:", why.kind, why.vendor, why.detail);

        if (why.kind === "image") {
          await promote();
          return {
            status: STATUS.CAPTCHA_MANUAL,
            message: `点击后弹出图形验证（${why.vendor} ${why.detail}），需要你手动填写，已切到前台`,
            reward: null,
            challenge: why,
          };
        }
        if (why.kind === "interstitial") {
          await promote();
          return {
            status: STATUS.BLOCKED,
            message: `整页被 ${why.vendor} 拦截（${why.detail}），已切到前台`,
            reward: null,
            challenge: why,
          };
        }
        if (why.kind === "checkbox") {
          // Falls through to the checkbox handling further down.
          ch0 = why;
        } else {
          // No challenge found. Ask the site whether the check-in landed rather
          // than assuming it did.
          // captchaCleared: we looked and found no challenge, so an earlier
          // generic "needs verification" from the HTTP ladder must not stand.
          const after = verify ? await verify() : null;
          if (after?.known && after.signed) {
            return {
              status: STATUS.SUCCESS,
              message: `已点击「${r.label || "签到"}」，站点确认今日已签到`,
              reward: null,
              captchaCleared: true,
            };
          }
          if (after?.known && !after.signed) {
            return {
              status: STATUS.UNKNOWN,
              message: `已点击「${r.label || "签到"}」，但站点显示今日仍未签到`,
              reward: null,
              captchaCleared: true,
            };
          }
          return {
            status: STATUS.UNKNOWN,
            message: `已点击「${r.label || "签到"}」，页面无提示且无法确认结果`,
            reward: null,
            captchaCleared: true,
          };
        }
      }

      // ---- from here on, a challenge is involved. Classify before judging. ----
      const ch = ch0 || (await classify(2500)) || { kind: "none", vendor: "", detail: "" };
      if (!ch0) log("验证识别:", ch.kind, ch.vendor, ch.detail);

      if (ch.kind === "passed" || ch.kind === "passive" || ch.kind === "none") {
        // No human needed after all. If a click already happened and the site
        // complained about a missing token, retry now that it exists.
        if (r.clicked && TOKEN_MISSING_RE.test(msg)) {
          const again = await click();
          const m2 = again?.message || "";
          if (m2 && !TOKEN_MISSING_RE.test(m2)) {
            const g = normalizeSign({
              ok: true,
              httpStatus: 200,
              bodyText: JSON.stringify({ success: !/失败|error|错误/i.test(m2), message: m2 }),
              family: "new-api",
              rewardFields: cfg.rewardFields,
            });
            return { ...g, message: m2, challenge: null, captchaCleared: true };
          }
        }
        // captchaCleared tells signSite not to fall back on an earlier generic
        // "needs verification" verdict: we looked, and no human is required.
        if (!r.clicked) {
          return {
            status: STATUS.NOT_SUPPORTED,
            message: msg || "未找到签到按钮",
            reward: null,
            captchaCleared: true,
          };
        }
        return {
          status: STATUS.UNKNOWN,
          message: msg || `点击后无明确结果（验证识别: ${ch.kind}${ch.detail ? "，" + ch.detail : ""}）`,
          reward: null,
          captchaCleared: true,
        };
      }

      if (ch.kind === "interstitial") {
        await promote();
        return {
          status: STATUS.BLOCKED,
          message: `整页被 ${ch.vendor} 拦截（${ch.detail}），已切到前台，请手动通过后重试`,
          reward: null,
          challenge: ch,
        };
      }

      if (ch.kind === "image") {
        await promote();
        return {
          status: STATUS.CAPTCHA_MANUAL,
          message: `需要人工完成图形验证（${ch.detail}），已切到前台`,
          reward: null,
          challenge: ch,
        };
      }

      // checkbox: one gesture. Bring it forward and wait for the person, then
      // finish the check-in for them so they only ever click the widget.
      await promote();
      const solveWaitMs = Math.max(15000, solveTimeoutMs);
      log(`等待人工勾选，最多 ${Math.round(solveWaitMs / 1000)} 秒`);
      const solve = await runInTab(tabId, waitForSolve, [solveWaitMs]);

      if (!solve?.solved) {
        return {
          status: STATUS.CAPTCHA_CLICK,
          message: `等待勾选超时（${Math.round((solve?.waitedMs || 0) / 1000)} 秒未完成），标签页已留在前台`,
          reward: null,
          challenge: ch,
          keepTab: true,
        };
      }

      log(`人工勾选完成，用时 ${Math.round(solve.waitedMs / 1000)} 秒，继续签到`);
      const after = await click();
      const m3 = after?.message || "";
      if (after?.alreadyDisabled) {
        return { status: STATUS.ALREADY, message: m3 || "按钮已禁用", reward: null, challenge: ch };
      }
      if (m3 && !TOKEN_MISSING_RE.test(m3)) {
        const g = normalizeSign({
          ok: true,
          httpStatus: 200,
          bodyText: JSON.stringify({ success: !/失败|error|错误/i.test(m3), message: m3 }),
          family: "new-api",
          rewardFields: cfg.rewardFields,
        });
        // Done with this tab; the user already did their part.
        if (TERMINAL.has(g.status)) release();
        return { ...g, message: `验证已通过，${m3}`, challenge: ch };
      }
      return {
        status: STATUS.CAPTCHA_CLICK,
        message: m3 || "验证已通过但签到未返回结果，请在前台标签页手动点一次签到",
        reward: null,
        challenge: ch,
        keepTab: true,
      };
    });

    if (TERMINAL.has(last.status) || CAPTCHA_STATUSES.has(last.status)) break;
  }
  return last;
}

/** Fetch /api/user/self (or /api/user/info) for balance + userId. */
export async function fetchSelf(site, { timeoutMs = 20000, transport = "auto" } = {}) {
  const cfg = resolveConfig(site);
  const url = join(site.origin, cfg.selfPath);
  const headers = buildHeaders(site, cfg, { json: false });

  const order = transport === "auto"
    ? [...(site.accessToken ? ["token"] : []), "cookie", "inpage"]
    : [transport];

  let lastErr = "";
  for (const t of order) {
    let raw;
    if (t === "inpage") {
      // eslint-disable-next-line no-await-in-loop
      raw = await withTab(site.origin + "/", { timeoutMs }, (tabId) =>
        runInTab(tabId, pageFetch, [url, "GET", JSON.stringify(headers), "", timeoutMs])
      );
    } else {
      const h = { ...headers };
      if (t === "cookie") delete h["Authorization"];
      // eslint-disable-next-line no-await-in-loop
      raw = await bgFetch(url, { headers: h, timeoutMs, credentials: t === "cookie" ? "include" : "omit" });
    }
    if (!raw || raw.transportError) {
      lastErr = raw?.transportError || "无返回";
      continue;
    }
    if (raw.httpStatus === 401 || raw.httpStatus === 403) {
      lastErr = "未登录或登录已失效";
      continue;
    }
    let json = null;
    try {
      json = JSON.parse(raw.bodyText);
    } catch {
      lastErr = `响应不是 JSON（HTTP ${raw.httpStatus}）`;
      continue;
    }
    const d = json?.data ?? json?.user ?? null;
    if (!d || typeof d !== "object") {
      lastErr = json?.message || json?.msg || "响应中没有用户数据";
      continue;
    }
    return {
      ok: true,
      transport: t,
      data: {
        userId: d.id ?? d.user_id ?? d.userId ?? "",
        username: d.username ?? d.name ?? d.email ?? "",
        quota: typeof d.quota === "number" ? d.quota : typeof d.balance === "number" ? d.balance : null,
        used: typeof d.used_quota === "number" ? d.used_quota : null,
      },
    };
  }
  return { ok: false, error: lastErr || "获取用户信息失败" };
}

/**
 * Ask the site whether today is already done, using its read-only status route.
 *
 * Worth doing before anything else: the status routes carry no Turnstile
 * middleware (only the POST check-in route does), so this costs nothing and
 * consumes no check-in. If you already signed in manually on the website, this
 * is what stops the extension from opening a tab and making you clear a captcha
 * for a check-in that already happened.
 *
 * Returns { known, signed, message }. known:false means "could not tell" —
 * always fall through to a normal attempt in that case.
 */
export async function fetchCheckinStatus(site, { timeoutMs = 15000 } = {}) {
  const cfg = resolveConfig(site);
  if (!cfg.statusPath) return { known: false, signed: false, message: "该站点类型无状态接口" };

  const month = new Date().toISOString().slice(0, 7);
  const path = cfg.id === "new-api" ? `${cfg.statusPath}?month=${month}` : cfg.statusPath;
  const url = join(site.origin, path);
  const headers = buildHeaders(site, cfg, { json: false });

  const read = (raw) => {
    if (!raw || raw.transportError) return null;
    if (raw.httpStatus === 404 || raw.httpStatus === 405) return null;
    let json = null;
    try {
      json = JSON.parse(raw.bodyText);
    } catch {
      return null;
    }
    const d = json?.data;
    if (!d || typeof d !== "object") return null;

    // new-api also reports whether the site gates check-in behind a captcha.
    // Knowing that up front lets us skip an HTTP ladder that cannot succeed.
    const captcha = typeof d.captcha_enabled === "boolean" ? d.captcha_enabled : null;

    // new-api: data.stats.checked_in_today
    if (typeof d.stats?.checked_in_today === "boolean") {
      return { known: true, signed: d.stats.checked_in_today, captcha, message: "new-api 状态接口" };
    }
    if (typeof d.checked_in_today === "boolean") {
      return { known: true, signed: d.checked_in_today, captcha, message: "状态接口" };
    }
    // Veloera: data.can_check_in — inverted meaning.
    if (typeof d.can_check_in === "boolean") {
      return { known: true, signed: !d.can_check_in, captcha, message: "Veloera 状态接口" };
    }
    return null;
  };

  // Token first (no tab), then cookie. Never escalates to a tab: if neither
  // works, a normal attempt will sort it out anyway.
  const order = site.accessToken ? ["token", "cookie"] : ["cookie"];
  for (const t of order) {
    const h = { ...headers };
    if (t === "cookie") delete h["Authorization"];
    // eslint-disable-next-line no-await-in-loop
    const raw = await bgFetch(url, {
      headers: h,
      timeoutMs,
      credentials: t === "cookie" ? "include" : "omit",
    });
    const got = read(raw);
    if (got) return got;
  }
  return { known: false, signed: false, captcha: null, message: "状态接口未给出明确结果" };
}

export async function refreshBalance(site, opts = {}) {
  const r = await fetchSelf(site, opts);
  if (!r.ok) return r;
  await patchSite(site.id, {
    balance: { quota: r.data.quota, used: r.data.used, username: r.data.username },
    balanceAt: Date.now(),
    userId: site.userId || String(r.data.userId || ""),
  });
  return r;
}

/**
 * Check in on one site. Persists the outcome and writes a log entry.
 * Returns { siteId, status, message, reward, mode }.
 */
export async function signSite(
  site,
  { timeoutMs = 20000, force = false, solveTimeoutMs = 90000, checkStatusFirst = true } = {}
) {
  const cfg = resolveConfig(site);

  /**
   * Re-read the site's own check-in status. Used as the authority on whether a
   * DOM click actually worked: the page not showing a toast proves nothing, and
   * inferring success from "we clicked something" is how a day gets falsely
   * marked as signed.
   */
  const verifySigned = async () => {
    try {
      return await fetchCheckinStatus(site, { timeoutMs });
    } catch {
      return null;
    }
  };

  /**
   * Persist the verdict and log it. `challenge` is only written when the attempt
   * actually concluded on a captcha AND the classifier named a vendor and kind —
   * a widget merely existing on the page never marks the site.
   */
  const finish = async (status, message, reward, modeUsed, challenge) => {
    const patch = {
      lastStatus: status,
      lastMessage: message,
      lastRunAt: Date.now(),
      lastModeUsed: modeUsed || "",
    };
    if (status === STATUS.SUCCESS || status === STATUS.ALREADY) patch.lastSignedDate = today();

    const confirmed =
      CAPTCHA_STATUSES.has(status) && challenge && challenge.kind && challenge.vendor;
    if (confirmed) {
      patch.challenge = {
        kind: challenge.kind,
        vendor: challenge.vendor,
        detail: challenge.detail || "",
        at: Date.now(),
      };
      log("标记站点需人工:", challenge.vendor, challenge.kind, challenge.detail);
    } else if (TERMINAL.has(status)) {
      // Got through without needing a person: clear any stale marker.
      patch.challenge = null;
    }

    await patchSite(site.id, patch);
    await addLog({
      siteId: site.id,
      siteName: site.name || site.origin,
      status,
      message,
      reward,
      mode: modeUsed || "",
      challenge: confirmed ? `${challenge.vendor}/${challenge.kind}` : "",
    });
    return {
      siteId: site.id,
      name: site.name || site.origin,
      status,
      message,
      reward,
      mode: modeUsed || "",
      challenge: confirmed ? patch.challenge : null,
    };
  };

  if (!site.origin) return finish(STATUS.UNKNOWN, "站点地址为空", null, "");
  if (!force && site.lastSignedDate === today()) {
    return {
      siteId: site.id,
      name: site.name || site.origin,
      status: STATUS.ALREADY,
      message: "今日已签到（本地记录）",
      reward: null,
      mode: "cache",
      skipped: true,
    };
  }
  if (!(await hasPermission(site.origin))) {
    return finish(STATUS.UNKNOWN, "缺少该站点的访问权限，请在设置里重新授权", null, "");
  }

  groupStart(`签到 ${site.name || site.origin}`);

  // Ask the site first. This is free, needs no captcha, and skips the whole
  // attempt when today is already done — including when you signed in by hand
  // on the website, which the local record would not know about.
  if (checkStatusFirst) {
    try {
      const st = await fetchCheckinStatus(site, { timeoutMs });
      log(
        "状态预查:",
        st.known ? (st.signed ? "今日已签" : "今日未签") : "无法确定",
        st.captcha === true ? "· 站点已开启验证码" : st.captcha === false ? "· 站点未开启验证码" : "",
        `(${st.message})`
      );
      if (st.known && st.signed) {
        groupEnd();
        return await finish(STATUS.ALREADY, "站点接口显示今日已签到", null, "status");
      }
      // The site itself says check-in is captcha-gated. No HTTP transport can
      // produce a captcha token, so the ladder would only waste requests and
      // generate misleading errors. Go straight to the page.
      if (st.captcha === true) {
        log("站点开启了验证码，跳过接口阶梯，直接用页面点击");
        const r = await attemptDom(site, cfg, timeoutMs, solveTimeoutMs, verifySigned);
        groupEnd();
        return await finish(r.status, r.message, r.reward, "dom", r.challenge);
      }
    } catch (e) {
      warn("状态预查失败，按正常流程继续", e);
    }
  }
  try {
    // Explicit single-mode requests bypass the ladder.
    if (site.mode && site.mode !== "auto") {
      log("指定方式:", site.mode);
      const r = site.mode === "dom"
        ? await attemptDom(site, cfg, timeoutMs, solveTimeoutMs, verifySigned)
        : await attempt(site, cfg, site.mode, timeoutMs);
      return await finish(r.status, r.message, r.reward, site.mode, r.challenge);
    }
    if (cfg.family === "dom" || !cfg.signPath) {
      log("站点类型为页面点击模式");
      const r = await attemptDom(site, cfg, timeoutMs, solveTimeoutMs, verifySigned);
      return await finish(r.status, r.message, r.reward, "dom", r.challenge);
    }

    let working = site;
    let repaired = false;

    /** Walk token -> cookie -> inpage. Returns { result, mode }. */
    const runLadder = async () => {
      const ladder = [...(working.accessToken ? ["token"] : []), "cookie", "inpage"];
      log("传输阶梯:", ladder.join(" -> "), `userId=${working.userId || "(空)"}`);
      let last = { status: STATUS.UNKNOWN, message: "未执行", reward: null };
      let mode = "";
      for (const t of ladder) {
        // eslint-disable-next-line no-await-in-loop
        last = await attempt(working, cfg, t, timeoutMs);
        mode = t;
        log(`  ${t} ->`, last.status, last.message);
        if (TERMINAL.has(last.status)) break;
        // Turnstile needs a real page; a 404 means this path is wrong on every
        // transport. Both skip the rest of the HTTP rungs.
        // PAGE_ONLY means no HTTP transport can ever satisfy this site, so stop
        // burning requests on the remaining rungs and go clean to the page.
        if (
          CAPTCHA_STATUSES.has(last.status) ||
          last.status === STATUS.NOT_SUPPORTED ||
          last.status === STATUS.PAGE_ONLY
        ) {
          break;
        }
      }
      return { result: last, mode };
    };

    let { result: last, mode: usedMode } = await runLadder();

    // Some new-api builds (v1.0.0-rc.1..rc.20) 401 every /api/user/* call that
    // lacks the New-Api-User header. If we were refused and have no user id
    // stored, read it off the page and retry once before falling to DOM.
    if (last.status === STATUS.AUTH_EXPIRED && !repaired) {
      repaired = true;
      log("被拒绝，尝试从页面读取用户 ID 后重试");
      try {
        const ident = await withTab(site.origin + "/", { timeoutMs }, (tabId) =>
          runInTab(tabId, readIdentity, [])
        );
        if (ident?.userId && ident.userId !== site.userId) {
          log("读到用户 ID:", ident.userId, "来源", ident.source);
          await patchSite(site.id, { userId: ident.userId });
          working = { ...working, userId: ident.userId };
          ({ result: last, mode: usedMode } = await runLadder());
        } else {
          log("页面未提供新的用户 ID，跳过重试");
        }
      } catch (e) {
        warn("读取用户 ID 失败", e);
      }
    }

    if (TERMINAL.has(last.status)) {
      return await finish(last.status, last.message, last.reward, usedMode);
    }

    log("接口路线未成功，改用页面点击");
    const domResult = await attemptDom(working, cfg, timeoutMs, solveTimeoutMs, verifySigned);
    log("  dom ->", domResult.status, domResult.message);
    if (TERMINAL.has(domResult.status) || CAPTCHA_STATUSES.has(domResult.status)) {
      return await finish(domResult.status, domResult.message, domResult.reward, "dom", domResult.challenge);
    }
    // Report whichever answer was more specific. If the DOM pass established
    // that no human is needed, its verdict supersedes an earlier generic
    // "needs verification" — otherwise we would mislabel the site.
    const stale = CAPTCHA_STATUSES.has(last.status) && domResult.captchaCleared;
    const prefer = last.status === STATUS.UNKNOWN || stale ? domResult : last;
    if (stale) log("接口曾报需验证，但页面确认无需人工，采用页面结论");
    return await finish(
      prefer.status, prefer.message, prefer.reward,
      prefer === last ? usedMode : "dom", prefer.challenge
    );
  } finally {
    groupEnd();
  }
}

export function quotaToUnits(quota, perUnit) {
  const p = perUnit || QUOTA_PER_UNIT;
  if (typeof quota !== "number" || !p) return null;
  return quota / p;
}
