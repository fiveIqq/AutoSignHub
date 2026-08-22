/** Header building, response normalization, and the two fetch transports. */

import { USER_ID_HEADERS } from "./presets.js";
import { log, snippet } from "./debug.js";

export const STATUS = {
  SUCCESS: "success",
  ALREADY: "already_signed",
  NOT_SUPPORTED: "not_supported",
  AUTH_EXPIRED: "auth_expired",
  // Kept as the generic "a captcha stopped us" verdict, used when we know a
  // challenge blocked the request but have not classified it yet.
  TURNSTILE: "turnstile_needed",
  // Classified outcomes. CLICK is one gesture; MANUAL needs real work.
  CAPTCHA_CLICK: "captcha_click",
  CAPTCHA_MANUAL: "captcha_manual",
  BLOCKED: "page_blocked",
  // Site requires the check-in to come from its own page; only DOM mode can.
  PAGE_ONLY: "page_only",
  NETWORK: "network_error",
  UNKNOWN: "unknown_error",
};

export const STATUS_LABEL = {
  [STATUS.SUCCESS]: "签到成功",
  [STATUS.ALREADY]: "今日已签到",
  [STATUS.NOT_SUPPORTED]: "该站点无签到功能",
  [STATUS.AUTH_EXPIRED]: "登录已失效",
  [STATUS.TURNSTILE]: "需要人机验证",
  [STATUS.CAPTCHA_CLICK]: "需勾选验证",
  [STATUS.CAPTCHA_MANUAL]: "需手动验证",
  [STATUS.BLOCKED]: "页面被拦截",
  [STATUS.PAGE_ONLY]: "需从页面签到",
  [STATUS.NETWORK]: "网络错误",
  [STATUS.UNKNOWN]: "未知结果",
};

/** Every verdict that means "a human has to do something". */
export const CAPTCHA_STATUSES = new Set([
  STATUS.TURNSTILE,
  STATUS.CAPTCHA_CLICK,
  STATUS.CAPTCHA_MANUAL,
  STATUS.BLOCKED,
]);

/** Verdicts that cannot be resolved by one click — schedule these differently. */
export const HEAVY_CAPTCHA = new Set([STATUS.CAPTCHA_MANUAL, STATUS.BLOCKED]);

const ALREADY_RE = /已签到|已经签到|重复签到|今日已|already|duplicate|has signed|signed in today/i;
/**
 * Some sites refuse any check-in that did not originate from their own page
 * ("请从网站页面发起签到"). No HTTP transport can satisfy that, so treat it as a
 * distinct signal that means "go straight to clicking the page" rather than as
 * a generic failure.
 */
const PAGE_ONLY_RE = /请从网站页面|从网站页面发起|请在页面|page.?only|from the website/i;
const TURNSTILE_RE = /turnstile|captcha|验证码|人机验证|校验失败.*验证/i;
const DISABLED_RE = /未启用|未开启|not enabled|disabled|功能关闭/i;
const AUTH_RE = /未登录|请先登录|登录已过期|无权|unauthor|token.*(invalid|expired)|未提供/i;

export function buildHeaders(site, cfg, { json = true } = {}) {
  const headers = {};
  if (json) headers["Content-Type"] = "application/json";
  if (site.accessToken) {
    headers["Authorization"] =
      cfg.authMode === "raw" ? site.accessToken : `Bearer ${site.accessToken}`;
  }
  if (site.userId) {
    for (const name of USER_ID_HEADERS) headers[name] = String(site.userId);
  }
  for (const [k, v] of Object.entries(cfg.extraHeaders || {})) {
    if (k && v !== undefined && v !== null && String(v) !== "") headers[k] = String(v);
  }
  return headers;
}

/** Parse a body that may or may not be JSON. */
function parseBody(text) {
  if (!text) return { json: null, text: "" };
  try {
    return { json: JSON.parse(text), text };
  } catch {
    return { json: null, text };
  }
}

function pickReward(data, rewardFields) {
  if (!data || typeof data !== "object") return null;
  for (const f of rewardFields || []) {
    const v = data[f];
    if (typeof v === "number" && v !== 0) return v;
  }
  return null;
}

/**
 * Map an HTTP result onto a STATUS. `family` selects the response envelope:
 * new-api style uses {success, message, data}; voapi-v2 uses {code, msg, data}.
 */
export function normalizeSign({ ok, httpStatus, bodyText, family, rewardFields, transportError }) {
  if (transportError) {
    return { status: STATUS.NETWORK, message: transportError, reward: null };
  }
  const { json, text } = parseBody(bodyText);

  if (httpStatus === 404 || httpStatus === 405) {
    return { status: STATUS.NOT_SUPPORTED, message: `HTTP ${httpStatus}，接口不存在`, reward: null };
  }
  if (httpStatus === 401 || httpStatus === 403) {
    // 403 on these stacks is usually turnstile rejection rather than a real ACL.
    const msg = json?.message || json?.msg || text.slice(0, 200) || `HTTP ${httpStatus}`;
    if (TURNSTILE_RE.test(msg)) return { status: STATUS.TURNSTILE, message: msg, reward: null };
    return { status: STATUS.AUTH_EXPIRED, message: msg, reward: null };
  }
  if (httpStatus >= 500) {
    return { status: STATUS.NETWORK, message: `服务端错误 HTTP ${httpStatus}`, reward: null };
  }

  if (family === "voapi-v2") {
    if (!json || typeof json.code !== "number") {
      return { status: STATUS.UNKNOWN, message: text.slice(0, 200) || "响应无法解析", reward: null };
    }
    const msg = json.msg || json.message || "";
    if (json.code === 0) {
      return { status: STATUS.SUCCESS, message: msg || "签到成功", reward: pickReward(json.data, rewardFields) };
    }
    if (json.code === 1 || ALREADY_RE.test(msg)) {
      return { status: STATUS.ALREADY, message: msg || "今日已签到", reward: null };
    }
    if (json.code === 2 || AUTH_RE.test(msg)) {
      return { status: STATUS.AUTH_EXPIRED, message: msg || "认证过期", reward: null };
    }
    if (TURNSTILE_RE.test(msg)) return { status: STATUS.TURNSTILE, message: msg, reward: null };
    return { status: STATUS.UNKNOWN, message: msg || `code=${json.code}`, reward: null };
  }

  // new-api family. Note: these stacks return HTTP 200 even for failures.
  if (!json || typeof json.success !== "boolean") {
    if (!ok) return { status: STATUS.UNKNOWN, message: `HTTP ${httpStatus}`, reward: null };
    // An HTML body means we hit the SPA shell, not an API route.
    if (/^\s*<(!doctype|html)/i.test(text)) {
      return { status: STATUS.NOT_SUPPORTED, message: "返回的是页面而非接口", reward: null };
    }
    return { status: STATUS.UNKNOWN, message: text.slice(0, 200) || "响应无法解析", reward: null };
  }

  const msg = json.message || json.msg || "";
  if (json.success) {
    return { status: STATUS.SUCCESS, message: msg || "签到成功", reward: pickReward(json.data, rewardFields) };
  }
  if (ALREADY_RE.test(msg)) return { status: STATUS.ALREADY, message: msg, reward: null };
  // Checked before the captcha pattern: "请从网站页面发起签到" is about request
  // origin, not verification, and the two need different handling.
  if (PAGE_ONLY_RE.test(msg)) return { status: STATUS.PAGE_ONLY, message: msg, reward: null };
  if (DISABLED_RE.test(msg)) return { status: STATUS.NOT_SUPPORTED, message: msg, reward: null };
  if (TURNSTILE_RE.test(msg)) return { status: STATUS.TURNSTILE, message: msg, reward: null };
  if (AUTH_RE.test(msg)) return { status: STATUS.AUTH_EXPIRED, message: msg, reward: null };
  return { status: STATUS.UNKNOWN, message: msg || "签到失败", reward: null };
}

/** fetch from the service worker. Needs host permission for the origin. */
export async function bgFetch(url, { method = "GET", headers = {}, body, timeoutMs = 20000, credentials = "include" } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const started = Date.now();
  const cred = headers.Authorization ? "token" : credentials === "include" ? "cookie" : "none";
  try {
    const res = await fetch(url, {
      method,
      headers,
      body: body || undefined,
      credentials,
      redirect: "follow",
      signal: ctrl.signal,
    });
    const bodyText = await res.text();
    log(`${method} ${url} [后台/${cred}] ->`, res.status, `${Date.now() - started}ms`, snippet(bodyText, 200));
    return { ok: res.ok, httpStatus: res.status, bodyText };
  } catch (e) {
    const aborted = e?.name === "AbortError";
    const transportError = aborted ? `请求超时（${timeoutMs}ms）` : String(e?.message || e);
    log(`${method} ${url} [后台/${cred}] -> 失败:`, transportError);
    return { transportError };
  } finally {
    clearTimeout(timer);
  }
}
