/** Display helpers shared by popup and options. */

import { QUOTA_PER_UNIT } from "./presets.js";
import { STATUS } from "./http.js";

export const BADGE = {
  [STATUS.SUCCESS]: { cls: "ok", text: "已签到" },
  [STATUS.ALREADY]: { cls: "already", text: "已签到" },
  [STATUS.NOT_SUPPORTED]: { cls: "warn", text: "无签到" },
  [STATUS.AUTH_EXPIRED]: { cls: "err", text: "需登录" },
  [STATUS.TURNSTILE]: { cls: "warn", text: "需验证" },
  [STATUS.CAPTCHA_CLICK]: { cls: "warn", text: "点一下" },
  [STATUS.CAPTCHA_MANUAL]: { cls: "err", text: "需手动" },
  [STATUS.BLOCKED]: { cls: "err", text: "被拦截" },
  [STATUS.NETWORK]: { cls: "err", text: "网络错误" },
  [STATUS.UNKNOWN]: { cls: "err", text: "失败" },
};

/** Vendor/kind shown as a persistent site marker, e.g. "Turnstile 勾选". */
const VENDOR_LABEL = {
  turnstile: "Turnstile",
  hcaptcha: "hCaptcha",
  recaptcha: "reCAPTCHA",
  "recaptcha-v3": "reCAPTCHA v3",
  geetest: "极验",
  native: "站点自带",
  cloudflare: "Cloudflare",
};

const KIND_LABEL = {
  checkbox: "勾选",
  image: "图形",
  interstitial: "整页拦截",
  passive: "隐形",
  passed: "自动通过",
};

/**
 * Render a site's recorded challenge, or null when it has none. Only ever
 * called with a challenge the signer actually confirmed — a widget merely
 * being present on the page does not produce one.
 */
export function challengeLabel(challenge) {
  if (!challenge || !challenge.kind) return null;
  const vendor = VENDOR_LABEL[challenge.vendor] || challenge.vendor || "验证";
  const kind = KIND_LABEL[challenge.kind] || challenge.kind;
  const manual = challenge.kind === "image" || challenge.kind === "interstitial";
  return {
    text: `${vendor} ${kind}`,
    cls: manual ? "err" : "warn",
    manual,
    detail: challenge.detail || "",
  };
}

export function badgeFor(site, todayStr) {
  if (!site.lastStatus) return { cls: "", text: "未签到" };
  const b = BADGE[site.lastStatus] || BADGE[STATUS.UNKNOWN];
  // A stale success from a previous day is not today's state.
  if ((site.lastStatus === STATUS.SUCCESS || site.lastStatus === STATUS.ALREADY) &&
      site.lastSignedDate !== todayStr) {
    return { cls: "", text: "未签到" };
  }
  return b;
}

export function formatQuota(quota, perUnit) {
  if (typeof quota !== "number") return "";
  const p = perUnit || QUOTA_PER_UNIT;
  const units = quota / p;
  if (units >= 1000) return "$" + units.toFixed(0);
  if (units >= 1) return "$" + units.toFixed(2);
  return "$" + units.toFixed(4).replace(/0+$/, "").replace(/\.$/, "");
}

export function timeAgo(ts) {
  if (!ts) return "";
  const s = Math.floor((Date.now() - ts) / 1000);
  if (s < 60) return "刚刚";
  if (s < 3600) return `${Math.floor(s / 60)} 分钟前`;
  if (s < 86400) return `${Math.floor(s / 3600)} 小时前`;
  return `${Math.floor(s / 86400)} 天前`;
}

export function formatClock(ts) {
  if (!ts) return "";
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, "0");
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function hostOf(origin) {
  try {
    return new URL(origin).host;
  } catch {
    return origin;
  }
}
