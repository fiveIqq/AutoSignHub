/**
 * Site-type presets.
 *
 * Endpoints below were read out of upstream sources, not guessed:
 *   new-api   router/api-router.go -> selfRoute POST /checkin   (v1.0.0-rc and later only)
 *   Veloera   router/api-router.go -> selfRoute POST /check_in
 *   AnyRouter POST /api/user/sign_in
 *   VoAPI v2  POST /api/check_in, {code,data,msg} envelope, raw JWT auth
 *
 * one-api, done-hub and Sub2API have no check-in route at all and will 404.
 */

// new-api default: 500000 quota == $1. Overridable per site.
export const QUOTA_PER_UNIT = 500000;

// Each fork reads a different header for "which user am I", and the server
// cross-checks it against the session. Fanning the same id out across every
// known name lets one request work on all forks without detecting which it is.
export const USER_ID_HEADERS = [
  "New-API-User",
  "Veloera-User",
  "voapi-user",
  "X-Api-User",
  "User-id",
  "Rix-Api-User",
  "neo-api-user",
];

// Where the check-in button lives and how to recognise it, for DOM mode.
// Tried in order, so put the likeliest first — each miss costs a page load.
const NEW_API_DOM = {
  // Personal-centre routes first: that is where forks actually put the check-in
  // panel. /console/personal is confirmed in the wild (jianzhile.vip); plain
  // /console is usually just the dashboard and has no check-in button.
  paths: [
    "/console/personal",
    "/panel/personal",
    "/console",
    "/panel",
    "/",
    "/profile",
    "/console/profile",
    "/panel/profile",
    "/personal",
  ],
  selectors: [
    "button#checkin",
    "button[data-testid='checkin']",
    "[class*='checkin' i] button",
    "[class*='check-in' i] button",
  ],
  textPatterns: ["每日签到", "签到", "签 到", "check in", "check-in", "checkin", "daily sign"],
};

export const PRESETS = {
  "new-api": {
    id: "new-api",
    label: "New API",
    hint: "QuantumNous/new-api 及大多数二改站。签到需 v1.0.0-rc 及以上，旧版本会 404。",
    family: "new-api",
    selfPath: "/api/user/self",
    tokenPath: "/api/user/token",
    signPath: "/api/user/checkin",
    signMethod: "POST",
    signBody: "{}",
    statusPath: "/api/user/checkin",
    rewardFields: ["quota_awarded", "quota"],
    dom: NEW_API_DOM,
  },
  veloera: {
    id: "veloera",
    label: "Veloera",
    hint: "Veloera/Veloera。路径带下划线，用户头是 Veloera-User。上游已停止维护。",
    family: "new-api",
    selfPath: "/api/user/self",
    tokenPath: "/api/user/token",
    signPath: "/api/user/check_in",
    signMethod: "POST",
    signBody: "",
    statusPath: "/api/user/check_in_status",
    rewardFields: ["quota", "quota_awarded"],
    dom: NEW_API_DOM,
  },
  anyrouter: {
    id: "anyrouter",
    label: "AnyRouter",
    hint: "签到路径是第三种命名 /api/user/sign_in。",
    family: "new-api",
    selfPath: "/api/user/self",
    tokenPath: "/api/user/token",
    signPath: "/api/user/sign_in",
    signMethod: "POST",
    signBody: "{}",
    statusPath: "",
    rewardFields: ["quota", "quota_awarded"],
    dom: NEW_API_DOM,
  },
  "voapi-v2": {
    id: "voapi-v2",
    label: "VoAPI (新版 v2)",
    hint: "接口在顶层 /api/check_in，响应是 {code,data,msg}，Authorization 放裸 JWT 不加 Bearer。",
    family: "voapi-v2",
    selfPath: "/api/user/info",
    tokenPath: "",
    signPath: "/api/check_in",
    signMethod: "POST",
    signBody: "{}",
    statusPath: "/api/check_in/stats",
    authMode: "raw", // Authorization: <jwt>, no "Bearer " prefix
    rewardFields: ["quota", "reward", "amount"],
    dom: { ...NEW_API_DOM, paths: ["/panel", "/console", "/"] },
  },
  "dom-only": {
    id: "dom-only",
    label: "仅页面点击",
    hint: "不调接口，直接打开页面找签到按钮点击。适合接口未知或有验证码的站点。",
    family: "dom",
    selfPath: "/api/user/self",
    tokenPath: "",
    signPath: "",
    signMethod: "POST",
    signBody: "",
    statusPath: "",
    rewardFields: [],
    dom: NEW_API_DOM,
  },
  custom: {
    id: "custom",
    label: "自定义",
    hint: "自己填接口路径、方法、请求体和选择器。",
    family: "new-api",
    selfPath: "/api/user/self",
    tokenPath: "/api/user/token",
    signPath: "/api/user/checkin",
    signMethod: "POST",
    signBody: "{}",
    statusPath: "",
    rewardFields: ["quota_awarded", "quota"],
    dom: NEW_API_DOM,
  },
};

// Order shown in the site-type dropdown.
export const PRESET_ORDER = ["new-api", "veloera", "anyrouter", "voapi-v2", "dom-only", "custom"];

// Probed in this order when auto-detecting an unknown site.
export const DETECT_ORDER = ["new-api", "veloera", "voapi-v2", "anyrouter"];

export function getPreset(id) {
  return PRESETS[id] || PRESETS.custom;
}

/** Merge a site's overrides over its preset. Site fields win when non-empty. */
export function resolveConfig(site) {
  const preset = getPreset(site.presetId);
  const out = { ...preset };
  for (const key of ["selfPath", "signPath", "signMethod", "signBody", "statusPath", "tokenPath"]) {
    if (site[key] !== undefined && site[key] !== null && site[key] !== "") out[key] = site[key];
  }
  if (site.dom && (site.dom.selectors?.length || site.dom.textPatterns?.length || site.dom.paths?.length)) {
    out.dom = {
      paths: site.dom.paths?.length ? site.dom.paths : preset.dom.paths,
      selectors: site.dom.selectors?.length ? site.dom.selectors : preset.dom.selectors,
      textPatterns: site.dom.textPatterns?.length ? site.dom.textPatterns : preset.dom.textPatterns,
    };
  }
  if (site.extraHeaders) out.extraHeaders = site.extraHeaders;
  return out;
}
