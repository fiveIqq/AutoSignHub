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
import { STATUS, STATUS_LABEL, buildHeaders, normalizeSign, bgFetch } from "./http.js";
import { withTab, runInTab, hasPermission } from "./tabs.js";
import { pageFetch, clickCheckin, readIdentity } from "../content/dom-sign.js";
import { patchSite, today } from "./storage.js";
import { addLog } from "./logger.js";
import { log, warn, groupStart, groupEnd } from "./debug.js";

export { STATUS, STATUS_LABEL };

/** Statuses where trying another transport cannot change the answer. */
const TERMINAL = new Set([STATUS.SUCCESS, STATUS.ALREADY]);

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
async function attemptDom(site, cfg, timeoutMs) {
  const paths = cfg.dom?.paths?.length ? cfg.dom.paths : ["/"];
  let last = { status: STATUS.UNKNOWN, message: "未执行", reward: null };

  for (const path of paths) {
    const url = join(site.origin, path);
    // eslint-disable-next-line no-await-in-loop
    last = await withTab(url, { timeoutMs, settleMs: 1800 }, async (tabId, promote) => {
      const r = await runInTab(tabId, clickCheckin, [
        cfg.dom?.selectors || [],
        cfg.dom?.textPatterns || [],
        6000,
      ]);
      if (!r) return { status: STATUS.UNKNOWN, message: "注入无返回", reward: null };

      if (r.alreadyDisabled) {
        return { status: STATUS.ALREADY, message: r.message || "按钮已禁用", reward: null };
      }
      if (!r.clicked) {
        if (r.sawTurnstile) {
          await promote();
          return { status: STATUS.TURNSTILE, message: "站点有人机验证，已把标签页切到前台，请手动完成", reward: null };
        }
        return { status: STATUS.NOT_SUPPORTED, message: r.message || "未找到签到按钮", reward: null };
      }

      const msg = r.message || "";
      if (r.sawTurnstile && !msg) {
        await promote();
        return { status: STATUS.TURNSTILE, message: "点击后出现人机验证，已切到前台，请手动完成", reward: null };
      }
      const guess = normalizeSign({
        ok: true,
        httpStatus: 200,
        bodyText: JSON.stringify({ success: !/失败|error|错误/i.test(msg), message: msg }),
        family: "new-api",
        rewardFields: cfg.rewardFields,
      });
      if (!msg) {
        // Clicked, nothing rendered. Treat as success but say so plainly.
        return { status: STATUS.SUCCESS, message: `已点击「${r.label || "签到"}」，页面未返回提示`, reward: null };
      }
      return { ...guess, message: msg };
    });

    if (TERMINAL.has(last.status) || last.status === STATUS.TURNSTILE) break;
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
export async function signSite(site, { timeoutMs = 20000, force = false } = {}) {
  const cfg = resolveConfig(site);

  const finish = async (status, message, reward, modeUsed) => {
    const patch = {
      lastStatus: status,
      lastMessage: message,
      lastRunAt: Date.now(),
      lastModeUsed: modeUsed || "",
    };
    if (status === STATUS.SUCCESS || status === STATUS.ALREADY) patch.lastSignedDate = today();
    await patchSite(site.id, patch);
    await addLog({ siteId: site.id, siteName: site.name || site.origin, status, message, reward, mode: modeUsed || "" });
    return { siteId: site.id, name: site.name || site.origin, status, message, reward, mode: modeUsed || "" };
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
  try {
    // Explicit single-mode requests bypass the ladder.
    if (site.mode && site.mode !== "auto") {
      log("指定方式:", site.mode);
      const r = site.mode === "dom"
        ? await attemptDom(site, cfg, timeoutMs)
        : await attempt(site, cfg, site.mode, timeoutMs);
      return await finish(r.status, r.message, r.reward, site.mode);
    }
    if (cfg.family === "dom" || !cfg.signPath) {
      log("站点类型为页面点击模式");
      const r = await attemptDom(site, cfg, timeoutMs);
      return await finish(r.status, r.message, r.reward, "dom");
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
        if (last.status === STATUS.TURNSTILE || last.status === STATUS.NOT_SUPPORTED) break;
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
    const domResult = await attemptDom(working, cfg, timeoutMs);
    log("  dom ->", domResult.status, domResult.message);
    if (TERMINAL.has(domResult.status) || domResult.status === STATUS.TURNSTILE) {
      return await finish(domResult.status, domResult.message, domResult.reward, "dom");
    }
    // DOM added nothing; report whichever answer was more specific.
    const prefer = last.status === STATUS.UNKNOWN ? domResult : last;
    return await finish(prefer.status, prefer.message, prefer.reward, prefer === last ? usedMode : "dom");
  } finally {
    groupEnd();
  }
}

export function quotaToUnits(quota, perUnit) {
  const p = perUnit || QUOTA_PER_UNIT;
  if (typeof quota !== "number" || !p) return null;
  return quota / p;
}
