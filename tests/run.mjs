/**
 * Test runner. Drives the real core modules under a fake chrome + fetch + DOM.
 * Run: node tests/run.mjs
 */

import { installChrome, installFetch } from "./chrome-stub.mjs";
import { makeDocument, resetDom, makeStorage, resetStorage } from "./dom-stub.mjs";

let pass = 0;
let fail = 0;
const failures = [];

function ok(cond, name, detail = "") {
  if (cond) {
    pass++;
    console.log(`  \x1b[32mPASS\x1b[0m ${name}`);
  } else {
    fail++;
    failures.push(name + (detail ? ` — ${detail}` : ""));
    console.log(`  \x1b[31mFAIL\x1b[0m ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

function eq(actual, expected, name) {
  ok(actual === expected, name, actual === expected ? "" : `got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)}`);
}

function group(title) {
  console.log(`\n\x1b[1m${title}\x1b[0m`);
}

// Bootstrap a chrome before any module import that might touch it.
installChrome();

const { normalizeSign, STATUS, CAPTCHA_STATUSES } = await import("../src/core/http.js");
const { resolveConfig, PRESETS } = await import("../src/core/presets.js");
const { badgeFor, formatQuota } = await import("../src/core/format.js");
const storage = await import("../src/core/storage.js");
const { signSite, fetchSelf } = await import("../src/core/signer.js");
const { detectSite } = await import("../src/core/detector.js");
const { clickCheckin, readIdentity } = await import("../src/content/dom-sign.js");
const { classifyChallenge, waitForSolve } = await import("../src/content/challenge.js");

const NEW_API = { family: "new-api", rewardFields: ["quota_awarded", "quota"] };
const VOAPI = { family: "voapi-v2", rewardFields: ["quota"] };
const j = (o) => JSON.stringify(o);

// --------------------------------------------------------------------------
group("normalizeSign — new-api family");
{
  let r = normalizeSign({ ok: true, httpStatus: 200, bodyText: j({ success: true, message: "签到成功", data: { quota_awarded: 12000, checkin_date: "2026-08-19" } }), ...NEW_API });
  eq(r.status, STATUS.SUCCESS, "success envelope");
  eq(r.reward, 12000, "reads data.quota_awarded");

  r = normalizeSign({ ok: true, httpStatus: 200, bodyText: j({ success: false, message: "今日已签到" }), ...NEW_API });
  eq(r.status, STATUS.ALREADY, "already signed (HTTP 200 + success:false)");

  r = normalizeSign({ ok: true, httpStatus: 200, bodyText: j({ success: false, message: "签到功能未启用" }), ...NEW_API });
  eq(r.status, STATUS.NOT_SUPPORTED, "feature disabled");

  r = normalizeSign({ ok: false, httpStatus: 404, bodyText: "404 page not found", ...NEW_API });
  eq(r.status, STATUS.NOT_SUPPORTED, "404 route missing");

  r = normalizeSign({ ok: false, httpStatus: 405, bodyText: "", ...NEW_API });
  eq(r.status, STATUS.NOT_SUPPORTED, "405 wrong method");

  r = normalizeSign({ ok: false, httpStatus: 401, bodyText: j({ success: false, message: "未提供 Veloera-User" }), ...NEW_API });
  eq(r.status, STATUS.AUTH_EXPIRED, "401 missing user header");

  r = normalizeSign({ ok: false, httpStatus: 403, bodyText: j({ success: false, message: "Turnstile 校验失败" }), ...NEW_API });
  eq(r.status, STATUS.TURNSTILE, "403 turnstile, not mistaken for auth");

  r = normalizeSign({ ok: true, httpStatus: 200, bodyText: "<!DOCTYPE html><html>spa shell</html>", ...NEW_API });
  eq(r.status, STATUS.NOT_SUPPORTED, "HTML shell means no API route");

  r = normalizeSign({ ok: false, httpStatus: 502, bodyText: "bad gateway", ...NEW_API });
  eq(r.status, STATUS.NETWORK, "5xx is a network-class failure");

  r = normalizeSign({ transportError: "请求超时（20000ms）", ...NEW_API });
  eq(r.status, STATUS.NETWORK, "transport error");

  r = normalizeSign({ ok: true, httpStatus: 200, bodyText: j({ success: true, data: { quota: 5000 } }), family: "new-api", rewardFields: ["quota_awarded", "quota"] });
  eq(r.reward, 5000, "falls back to data.quota (Veloera shape)");
}

group("normalizeSign — VoAPI v2 envelope");
{
  let r = normalizeSign({ ok: true, httpStatus: 200, bodyText: j({ code: 0, msg: "签到成功", data: { quota: 300 } }), ...VOAPI });
  eq(r.status, STATUS.SUCCESS, "code 0 success");
  eq(r.reward, 300, "reward from data.quota");

  r = normalizeSign({ ok: true, httpStatus: 200, bodyText: j({ code: 1, msg: "今日已签到" }), ...VOAPI });
  eq(r.status, STATUS.ALREADY, "code 1 already");

  r = normalizeSign({ ok: true, httpStatus: 200, bodyText: j({ code: 2, msg: "认证过期" }), ...VOAPI });
  eq(r.status, STATUS.AUTH_EXPIRED, "code 2 auth expired");

  // A success envelope must not be read with the wrong family.
  r = normalizeSign({ ok: true, httpStatus: 200, bodyText: j({ code: 0, msg: "ok" }), ...NEW_API });
  ok(r.status !== STATUS.SUCCESS, "voapi body under new-api family is not a false success");
}

group("resolveConfig");
{
  const base = resolveConfig({ presetId: "veloera" });
  eq(base.signPath, "/api/user/check_in", "veloera default path");
  eq(base.signBody, "", "veloera sends no body");

  const over = resolveConfig({ presetId: "new-api", signPath: "/api/custom/sign", signMethod: "GET" });
  eq(over.signPath, "/api/custom/sign", "override wins");
  eq(over.signMethod, "GET", "method override wins");
  eq(over.selfPath, "/api/user/self", "unset fields keep preset value");

  const empty = resolveConfig({ presetId: "new-api", signPath: "" });
  eq(empty.signPath, "/api/user/checkin", "empty string does not clobber preset");

  const dom = resolveConfig({ presetId: "new-api", dom: { selectors: ["#x"], paths: [], textPatterns: [] } });
  eq(dom.dom.selectors[0], "#x", "dom selector override");
  ok(dom.dom.textPatterns.length > 0, "dom text patterns fall back to preset");
  eq(PRESETS["voapi-v2"].authMode, "raw", "voapi uses raw Authorization");
}

group("format helpers");
{
  const t = storage.today();
  eq(badgeFor({ lastStatus: "success", lastSignedDate: t }, t).text, "已签到", "today's success shows signed");
  eq(badgeFor({ lastStatus: "success", lastSignedDate: "2020-01-01" }, t).text, "未签到", "yesterday's success is stale");
  eq(badgeFor({ lastStatus: "" }, t).text, "未签到", "never run");
  eq(badgeFor({ lastStatus: "auth_expired", lastSignedDate: "" }, t).cls, "err", "auth error badge");
  eq(formatQuota(500000, 0), "$1.00", "default quota conversion");
  eq(formatQuota(1000000, 500000), "$2.00", "explicit perUnit");
  eq(formatQuota(null, 0), "", "no balance renders empty");
}

// --------------------------------------------------------------------------
// Shared scaffolding for the integration tests.

const ORIGIN = "https://relay.example.com";
const SELF_OK = { success: true, message: "", data: { id: 42, username: "kirouser", quota: 1500000, used_quota: 250000 } };

/** Was this request authenticated at all, and how? */
function authOf(req) {
  if (req.headers?.Authorization) return "token";
  if (req.inPage) return "cookie"; // same-origin, cookies always ride along
  if (req.credentials === "include" && req.workerCookiesWork) return "cookie";
  return "none";
}

/**
 * Build a fetch router. `routes` maps "METHOD /path" to a response object or a
 * function of (req, auth). Unlisted paths 404 like a real server.
 */
function routerFor(routes) {
  return async (req) => {
    const path = new URL(req.url).pathname;
    const auth = authOf(req);
    const hit = routes[`${req.method} ${path}`];
    if (!hit) return { status: 404, body: "404 page not found" };
    const res = typeof hit === "function" ? hit(req, auth) : hit;
    return res ?? { status: 404, body: "404 page not found" };
  };
}

/** Reset chrome + storage and register one site. Returns { site, state }. */
async function setupSite(siteFields = {}, { workerCookiesWork = true, granted = true } = {}) {
  const { state } = installChrome({
    grantedOrigins: granted ? [ORIGIN + "/*"] : [],
    workerCookiesWork,
  });
  const site = storage.makeSite({ origin: ORIGIN, name: "Relay", presetId: "new-api", ...siteFields });
  await storage.setSites([site]);
  return { site, state };
}

const requireAuth = (body) => (req, auth) =>
  auth === "none"
    ? { status: 401, body: j({ success: false, message: "未登录或登录已过期" }) }
    : { status: 200, body: j(body) };

group("signer — transport ladder");
{
  // 1. token first, no tab needed
  {
    const { site, state } = await setupSite({ accessToken: "sk-test-token" });
    installFetch(state, routerFor({
      "POST /api/user/checkin": requireAuth({ success: true, message: "签到成功", data: { quota_awarded: 8000 } }),
    }));
    const r = await signSite(site);
    eq(r.status, STATUS.SUCCESS, "token mode succeeds");
    eq(r.mode, "token", "reports token as the mode used");
    eq(r.reward, 8000, "reward surfaced");
    eq(state.createdTabs.length, 0, "token mode opens no tab");
    const req = state.requests[0];
    eq(req.headers.Authorization, "Bearer sk-test-token", "Bearer prefix for new-api family");
    eq(req.credentials, "omit", "token mode does not send cookies");
  }

  // 2. no token, worker cookies work
  {
    const { site, state } = await setupSite();
    installFetch(state, routerFor({
      "POST /api/user/checkin": requireAuth({ success: true, message: "签到成功", data: { quota_awarded: 100 } }),
    }));
    const r = await signSite(site);
    eq(r.mode, "cookie", "falls to cookie when no token");
    eq(r.status, STATUS.SUCCESS, "cookie mode succeeds");
    eq(state.createdTabs.length, 0, "cookie mode opens no tab");
  }

  // 3. worker cookies dropped -> escalate into the page
  {
    const { site, state } = await setupSite({}, { workerCookiesWork: false });
    installFetch(state, routerFor({
      "POST /api/user/checkin": requireAuth({ success: true, message: "签到成功", data: { quota_awarded: 100 } }),
    }));
    const r = await signSite(site);
    eq(r.status, STATUS.SUCCESS, "in-page retry recovers from dropped cookies");
    eq(r.mode, "inpage", "reports inpage");
    eq(state.createdTabs.length, 1, "opened exactly one tab");
    eq(state.removedTabs.length, 1, "and closed it again");
  }

  // 4. userId is fanned out across every known fork header
  {
    const { site, state } = await setupSite({ userId: "42", accessToken: "t" });
    installFetch(state, routerFor({
      "POST /api/user/checkin": requireAuth({ success: true, message: "ok" }),
    }));
    await signSite(site);
    const h = state.requests[0].headers;
    eq(h["New-API-User"], "42", "New-API-User set");
    eq(h["Veloera-User"], "42", "Veloera-User set");
    eq(h["voapi-user"], "42", "voapi-user set");
  }

  // 5. Veloera dialect hits the underscore path with no body
  {
    const { site, state } = await setupSite({ presetId: "veloera", accessToken: "t" });
    installFetch(state, routerFor({
      "POST /api/user/check_in": requireAuth({ success: true, message: "签到成功", data: { quota: 777 } }),
    }));
    const r = await signSite(site);
    eq(r.status, STATUS.SUCCESS, "veloera path used");
    eq(r.reward, 777, "veloera reward field");
    eq(state.requests[0].body, undefined, "veloera request carries no body");
  }

  // 6. already signed today short-circuits without any request
  {
    const { site, state } = await setupSite({ lastSignedDate: storage.today(), accessToken: "t" });
    installFetch(state, routerFor({}));
    const r = await signSite(site, { force: false });
    eq(r.status, STATUS.ALREADY, "cached same-day state respected");
    ok(r.skipped === true, "marked as skipped");
    eq(state.requests.length, 0, "no network traffic when skipping");
  }

  // 7. missing host permission is refused up front
  {
    const { site, state } = await setupSite({ accessToken: "t" }, { granted: false });
    installFetch(state, routerFor({
      "POST /api/user/checkin": { status: 200, body: j({ success: true }) },
    }));
    const r = await signSite(site);
    eq(r.status, STATUS.UNKNOWN, "no permission -> refused");
    ok(/权限/.test(r.message), "message names the permission problem", r.message);
    eq(state.requests.length, 0, "and issues no request");
  }

  // 8. explicit single mode does not walk the ladder
  {
    const { site, state } = await setupSite({ mode: "cookie" }, { workerCookiesWork: false });
    installFetch(state, routerFor({
      "POST /api/user/checkin": requireAuth({ success: true }),
    }));
    const r = await signSite(site);
    eq(r.status, STATUS.AUTH_EXPIRED, "pinned cookie mode reports its own failure");
    eq(state.createdTabs.length, 0, "pinned mode never escalates to a tab");
  }
}

group("signer — status pre-check (avoids needless captchas)");
{
  const NEW_API_STATUS = "GET /api/user/checkin";

  // Already signed on the website by hand: must skip without any POST, and
  // without opening a tab that would make the user clear a captcha.
  {
    const { site, state } = await setupSite({ accessToken: "t" });
    installFetch(state, routerFor({
      [NEW_API_STATUS]: requireAuth({ success: true, data: { enabled: true, stats: { checked_in_today: true, checkin_count: 4 } } }),
      "POST /api/user/checkin": { status: 200, body: j({ success: true, message: "不该被调用" }) },
    }));
    const r = await signSite(site, { force: true });
    eq(r.status, STATUS.ALREADY, "status route reported today as done");
    eq(r.mode, "status", "reported the pre-check as the source");
    ok(!state.requests.some((q) => q.method === "POST"), "never POSTed");
    eq(state.createdTabs.length, 0, "opened no tab, so no captcha was triggered");
    eq((await storage.getSite(site.id)).lastSignedDate, storage.today(), "recorded as signed");
  }

  // Not yet signed: pre-check must not block the real attempt.
  {
    const { site, state } = await setupSite({ accessToken: "t" });
    installFetch(state, routerFor({
      [NEW_API_STATUS]: requireAuth({ success: true, data: { enabled: true, stats: { checked_in_today: false } } }),
      "POST /api/user/checkin": requireAuth({ success: true, message: "签到成功", data: { quota_awarded: 4200 } }),
    }));
    const r = await signSite(site, { force: true });
    eq(r.status, STATUS.SUCCESS, "went on to sign");
    eq(r.reward, 4200, "got the reward");
  }

  // Veloera's inverted field: can_check_in false means already signed.
  {
    const { site, state } = await setupSite({ presetId: "veloera", accessToken: "t" });
    installFetch(state, routerFor({
      "GET /api/user/check_in_status": requireAuth({ success: true, data: { can_check_in: false } }),
      "POST /api/user/check_in": { status: 200, body: j({ success: true, message: "不该被调用" }) },
    }));
    const r = await signSite(site, { force: true });
    eq(r.status, STATUS.ALREADY, "can_check_in:false read as already signed");
    ok(!state.requests.some((q) => q.method === "POST"), "no POST issued");
  }

  // can_check_in true must fall through to signing.
  {
    const { site, state } = await setupSite({ presetId: "veloera", accessToken: "t" });
    installFetch(state, routerFor({
      "GET /api/user/check_in_status": requireAuth({ success: true, data: { can_check_in: true } }),
      "POST /api/user/check_in": requireAuth({ success: true, message: "签到成功", data: { quota: 55 } }),
    }));
    const r = await signSite(site, { force: true });
    eq(r.status, STATUS.SUCCESS, "can_check_in:true proceeds");
  }

  // A missing or broken status route must never block the attempt.
  {
    const { site, state } = await setupSite({ accessToken: "t" });
    installFetch(state, routerFor({
      "POST /api/user/checkin": requireAuth({ success: true, message: "签到成功", data: { quota_awarded: 7 } }),
    }));
    const r = await signSite(site, { force: true });
    eq(r.status, STATUS.SUCCESS, "404 status route falls through to signing");
  }
  {
    const { site, state } = await setupSite({ accessToken: "t" });
    installFetch(state, routerFor({
      [NEW_API_STATUS]: { status: 500, body: "boom" },
      "POST /api/user/checkin": requireAuth({ success: true, message: "签到成功", data: { quota_awarded: 7 } }),
    }));
    const r = await signSite(site, { force: true });
    eq(r.status, STATUS.SUCCESS, "broken status route falls through too");
  }

  // The pre-check itself must not be the thing that burns a check-in.
  {
    const { site, state } = await setupSite({ accessToken: "t" });
    installFetch(state, routerFor({
      [NEW_API_STATUS]: requireAuth({ success: true, data: { stats: { checked_in_today: true } } }),
    }));
    await signSite(site, { force: true });
    ok(state.requests.every((q) => q.method === "GET"), "pre-check only ever GETs");
  }

  // Opting out is honoured.
  {
    const { site, state } = await setupSite({ accessToken: "t" });
    installFetch(state, routerFor({
      [NEW_API_STATUS]: requireAuth({ success: true, data: { stats: { checked_in_today: true } } }),
      "POST /api/user/checkin": requireAuth({ success: true, message: "签到成功" }),
    }));
    const r = await signSite(site, { force: true, checkStatusFirst: false });
    eq(r.status, STATUS.SUCCESS, "skipping the pre-check signs directly");
    ok(state.requests.some((q) => q.method === "POST"), "and does POST");
  }
}

group("signer — jianzhile.vip regression (real responses)");
{
  // Verbatim shapes observed on jianzhile.vip, a new-api fork that (a) puts the
  // check-in panel at /console/personal, (b) refuses background requests, and
  // (c) advertises captcha_enabled in its status route.
  const STATUS_BODY = {
    success: true,
    data: {
      captcha_enabled: true,
      enabled: true,
      max_quota: 5000000,
      min_quota: 5000000,
      stats: { checked_in_today: false, checkin_count: 5 },
    },
  };

  // captcha_enabled:true must skip the HTTP ladder entirely.
  {
    const { site, state } = await setupSite({
      dom: { paths: ["/console/personal"], selectors: [], textPatterns: ["签到"] },
    });
    installFetch(state, routerFor({
      "GET /api/user/checkin": requireAuth(STATUS_BODY),
      "POST /api/user/checkin": { status: 200, body: j({ success: false, message: "请从网站页面发起签到" }) },
    }));
    makeDocument({ buttons: [{ text: "立即签到" }], toasts: ["签到成功，获得 ¥10.00"] });
    const r = await signSite(site, { force: true });
    resetDom();
    eq(r.mode, "dom", "went straight to the page");
    ok(!state.requests.some((q) => q.method === "POST"), "wasted no POST on a captcha-gated site");
    eq(r.status, STATUS.SUCCESS, "signed via the page");
  }

  // "立即签到" must match the "签到" pattern — it is 4 chars against a 2-char
  // keyword, which the length guard has to allow.
  {
    makeDocument({ buttons: [{ text: "退出登录" }, { text: "立即签到" }, { text: "钱包管理" }] });
    const c = await clickCheckin([], ["签到", "check in"], 400);
    const found = document.querySelectorAll("button").filter((e) => e.clicks > 0);
    resetDom();
    ok(c.clicked, "clicked");
    eq(found.length, 1, "clicked exactly one button");
    eq(found[0].innerText, "立即签到", "and it was the right one");
  }

  // "请从网站页面发起签到" is about request origin, not verification.
  {
    const r = normalizeSign({
      ok: true, httpStatus: 200,
      bodyText: j({ success: false, message: "请从网站页面发起签到" }),
      ...NEW_API,
    });
    eq(r.status, STATUS.PAGE_ONLY, "classified as page-origin-required");
    ok(r.status !== STATUS.UNKNOWN, "not a generic unknown error");
    ok(!CAPTCHA_STATUSES.has(r.status), "and not mistaken for a captcha");
  }

  // PAGE_ONLY on the first rung must abandon the rest of the ladder.
  {
    const { site, state } = await setupSite({
      accessToken: "t",
      dom: { paths: ["/console/personal"], selectors: [], textPatterns: ["签到"] },
    });
    installFetch(state, routerFor({
      "POST /api/user/checkin": { status: 200, body: j({ success: false, message: "请从网站页面发起签到" }) },
    }));
    makeDocument({ buttons: [{ text: "立即签到" }], toasts: ["签到成功"] });
    const r = await signSite(site, { force: true, checkStatusFirst: false });
    resetDom();
    eq(r.status, STATUS.SUCCESS, "recovered via the page");
    const posts = state.requests.filter((q) => q.method === "POST").length;
    eq(posts, 1, "tried the API exactly once, not three times");
  }

  // The mislabel that actually happened: a site with a working check-in button
  // reported as 无签到 because the button was on an unprobed path.
  {
    const { site, state } = await setupSite({ accessToken: "t" });
    installFetch(state, routerFor({
      "POST /api/user/checkin": { status: 200, body: j({ success: false, message: "请从网站页面发起签到" }) },
    }));
    // Button present, and /console/personal is in the default preset paths.
    makeDocument({ buttons: [{ text: "立即签到" }], toasts: ["签到成功，获得 ¥10.00"] });
    const r = await signSite(site, { force: true, checkStatusFirst: false });
    resetDom();
    ok(r.status !== STATUS.NOT_SUPPORTED, "no longer mislabelled as 无签到", r.status);
    eq(r.status, STATUS.SUCCESS, "found the button on a personal-centre path");
  }

  // Balance parsing for this site's quota scale (¥220 at 500000/unit).
  {
    eq(formatQuota(110000000, 0), "$220.00", "quota 110000000 matches the ¥220.00 shown on the site");
  }
}

group("signer — must never fabricate success from a click");
{
  const DOMP = { paths: ["/console/personal"], selectors: [], textPatterns: ["签到"] };
  const STATUS_NOT_SIGNED = {
    success: true,
    data: { captcha_enabled: true, enabled: true, stats: { checked_in_today: false } },
  };
  const STATUS_SIGNED = {
    success: true,
    data: { captcha_enabled: true, enabled: true, stats: { checked_in_today: true } },
  };

  // The exact bug that shipped: clicked, no toast, and it claimed success while
  // the site had not recorded anything.
  {
    const { site, state } = await setupSite({ dom: DOMP });
    installFetch(state, routerFor({ "GET /api/user/checkin": requireAuth(STATUS_NOT_SIGNED) }));
    makeDocument({ buttons: [{ text: "立即签到" }] }); // click yields no toast
    const r = await signSite(site, { force: true, solveTimeoutMs: 1500 });
    resetDom();
    ok(r.status !== STATUS.SUCCESS, "a bare click is not success", r.status);
    ok(/仍未签到|无法确认/.test(r.message), "says plainly it could not confirm", r.message);
    eq((await storage.getSite(site.id)).lastSignedDate, "", "did NOT mark today as signed");
  }

  // Same click, but the site confirms it landed — then it is success.
  {
    const { site, state } = await setupSite({ dom: DOMP });
    let signed = false;
    installFetch(state, async (req) => {
      const p = new URL(req.url).pathname;
      if (p === "/api/user/checkin" && req.method === "GET") {
        return { status: 200, body: j(signed ? STATUS_SIGNED : STATUS_NOT_SIGNED) };
      }
      return { status: 404, body: "no" };
    });
    const h = makeDocument({ buttons: [{ text: "立即签到", onClick: () => { signed = true; } }] });
    void h;
    const r = await signSite(site, { force: true, solveTimeoutMs: 1500 });
    resetDom();
    eq(r.status, STATUS.SUCCESS, "confirmed by the status route");
    ok(/站点确认/.test(r.message), "message credits the site, not the click", r.message);
    eq((await storage.getSite(site.id)).lastSignedDate, storage.today(), "marked signed");
  }

  // A native image captcha opening on click must be detected and reported.
  {
    const { site, state } = await setupSite({ dom: DOMP });
    installFetch(state, routerFor({ "GET /api/user/checkin": requireAuth(STATUS_NOT_SIGNED) }));
    makeDocument({
      buttons: [{ text: "立即签到" }],
      elements: [
        { tag: "img", src: "/api/captcha/img?id=abc", width: 120, height: 44 },
        { tag: "input", type: "text", name: "captcha_code", width: 140, height: 32 },
      ],
    });
    const r = await signSite(site, { force: true, solveTimeoutMs: 1500 });
    resetDom();
    eq(r.status, STATUS.CAPTCHA_MANUAL, "reported as needing manual entry");
    eq(r.challenge?.vendor, "native", "vendor recorded as site-native");
    ok(state.activatedTabs.length >= 1, "brought forward for the user");
    eq((await storage.getSite(site.id)).lastSignedDate, "", "did not mark as signed");
  }

  // A data: URI captcha with no telltale attributes, inside a modal.
  {
    makeDocument({
      elements: [
        {
          tag: "div",
          attrs: { role: "dialog" },
          width: 420,
          height: 260,
          children: [
            { tag: "img", src: "data:image/png;base64,iVBORw0KGgo=", width: 110, height: 40 },
            { tag: "input", type: "text", width: 140, height: 32 },
          ],
        },
      ],
    });
    const c = await classifyChallenge(500);
    resetDom();
    eq(c.kind, "image", "caught by the image+input pairing");
    eq(c.vendor, "native", "vendor native");
  }

  // A captcha input alone (image served as CSS background) still counts.
  {
    makeDocument({
      elements: [{ tag: "input", type: "text", attrs: { placeholder: "请输入验证码" }, width: 140, height: 32 }],
    });
    const c = await classifyChallenge(500);
    resetDom();
    eq(c.kind, "image", "placeholder alone is enough evidence");
  }

  // An ordinary page with a text box must NOT be read as a captcha.
  {
    makeDocument({
      buttons: [{ text: "立即签到" }],
      elements: [{ tag: "input", type: "text", attrs: { placeholder: "搜索模型" }, width: 200, height: 32 }],
    });
    const c = await classifyChallenge(500);
    resetDom();
    eq(c.kind, "none", "a search box is not a captcha");
  }
}

group("signer — fetchSelf / balance");
{
  const { site, state } = await setupSite({ accessToken: "t" });
  installFetch(state, routerFor({ "GET /api/user/self": requireAuth(SELF_OK) }));
  const r = await fetchSelf(site);
  ok(r.ok, "fetchSelf ok");
  eq(r.data.userId, 42, "user id parsed");
  eq(r.data.username, "kirouser", "username parsed");
  eq(r.data.quota, 1500000, "quota parsed");
  eq(formatQuota(r.data.quota, 0), "$3.00", "quota renders as dollars");
}

group("dom-sign — clickCheckin against a real-ish DOM");
{
  const TEXTS = ["每日签到", "签到", "check in", "checkin"];

  // finds and clicks the check-in button, ignoring unrelated ones
  {
    const { els } = makeDocument({
      buttons: [
        { text: "退出登录", tag: "button" },
        { text: "删除账号", tag: "button" },
        { text: "每日签到", tag: "button", id: "checkin" },
        { text: "复制密钥", tag: "button" },
      ],
      toasts: ["签到成功，获得 10000 额度"],
    });
    const r = await clickCheckin([], TEXTS, 300);
    ok(r.clicked, "clicked");
    eq(els[2].clicks, 1, "clicked the check-in button");
    eq(els[0].clicks, 0, "did not touch 退出登录");
    eq(els[1].clicks, 0, "did not touch 删除账号");
    ok(/签到成功/.test(r.message), "read the toast back", r.message);
    resetDom();
  }

  // a disabled button means today is already done
  {
    makeDocument({ buttons: [{ text: "已签到", tag: "button", disabled: true }, { text: "签到", tag: "button", disabled: true }] });
    const r = await clickCheckin([], TEXTS, 300);
    ok(!r.clicked, "did not click a disabled control");
    ok(r.alreadyDisabled, "flagged as already signed");
    resetDom();
  }

  // nothing matching, and a captcha frame present
  {
    makeDocument({ buttons: [{ text: "登录", tag: "button" }], turnstile: true });
    const r = await clickCheckin([], TEXTS, 300);
    ok(!r.clicked, "no candidate found");
    ok(r.sawTurnstile, "reported the captcha frame");
    resetDom();
  }

  // long text is treated as a container, not a button
  {
    const { els } = makeDocument({
      buttons: [{ text: "每天签到可以领取额度，点击右侧按钮完成签到操作", tag: "div" }],
    });
    const r = await clickCheckin([], TEXTS, 300);
    ok(!r.clicked, "skipped the long paragraph");
    eq(els[0].clicks, 0, "paragraph not clicked");
    resetDom();
  }

  // an invalid user selector must not throw
  {
    const { els } = makeDocument({ buttons: [{ text: "签到", tag: "button" }] });
    const r = await clickCheckin(["!!! not a selector", "button"], TEXTS, 300);
    ok(r.clicked, "survived a malformed selector");
    eq(els[0].clicks, 1, "still clicked via text match");
    resetDom();
  }
}

group("classifyChallenge — telling 'needs a human' from 'has a widget'");
{
  const TS_SRC = "https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/turnstile/if/ov2/av0/0/k";

  // The reported case: interactive Turnstile, checkbox rendered and unticked.
  {
    makeDocument({ turnstile: true, title: "控制台" });
    const c = await classifyChallenge(400);
    resetDom();
    eq(c.kind, "checkbox", "visible unticked Turnstile needs one gesture");
    eq(c.vendor, "turnstile", "vendor identified");
    ok(/300x65/.test(c.detail), "reported the widget size", c.detail);
  }

  // Same widget, but already cleared — must NOT be flagged.
  {
    const h = makeDocument({ turnstile: true });
    h.solveChallenge();
    const c = await classifyChallenge(400);
    resetDom();
    eq(c.kind, "passed", "a filled response token means cleared");
    eq(c.vendor, "turnstile", "vendor still identified");
  }

  // Invisible Turnstile: iframe present but zero-sized. No human needed.
  {
    makeDocument({ elements: [{ tag: "iframe", src: TS_SRC, width: 0, height: 0 }] });
    const c = await classifyChallenge(400);
    resetDom();
    eq(c.kind, "passive", "zero-sized widget is invisible mode, not a blocker");
  }

  // reCAPTCHA v3 badge only.
  {
    makeDocument({ elements: [{ tag: "div", className: "grecaptcha-badge", width: 70, height: 60 }] });
    const c = await classifyChallenge(400);
    resetDom();
    eq(c.kind, "passive", "v3 badge needs no interaction");
    eq(c.vendor, "recaptcha-v3", "identified as v3");
  }

  // Second screenshot's class: an image challenge is open.
  {
    makeDocument({
      elements: [
        { tag: "iframe", src: "https://newassets.hcaptcha.com/captcha/v1/x/static/hcaptcha-challenge.html#frame=challenge", width: 400, height: 520 },
      ],
    });
    const c = await classifyChallenge(400);
    resetDom();
    eq(c.kind, "image", "expanded hCaptcha challenge needs real work");
    eq(c.vendor, "hcaptcha", "vendor identified");
  }

  // reCAPTCHA bframe only counts when actually expanded.
  {
    makeDocument({ elements: [{ tag: "iframe", src: "https://www.google.com/recaptcha/api2/bframe?k=x", width: 400, height: 8 }] });
    let c = await classifyChallenge(400);
    resetDom();
    ok(c.kind !== "image", "collapsed bframe is not an image challenge", c.kind);

    makeDocument({ elements: [{ tag: "iframe", src: "https://www.google.com/recaptcha/api2/bframe?k=x", width: 400, height: 580 }] });
    c = await classifyChallenge(400);
    resetDom();
    eq(c.kind, "image", "expanded bframe is");
  }

  // Full-page Cloudflare interstitial.
  {
    makeDocument({ elements: [{ tag: "div", id: "challenge-running", width: 400, height: 200 }] });
    let c = await classifyChallenge(400);
    resetDom();
    eq(c.kind, "interstitial", "detected by element id");

    makeDocument({ title: "Just a moment..." });
    c = await classifyChallenge(400);
    resetDom();
    eq(c.kind, "interstitial", "detected by page title");
    eq(c.vendor, "cloudflare", "vendor identified");
  }

  // Site's own image captcha.
  {
    makeDocument({
      elements: [
        { tag: "img", src: "/api/captcha?t=123", width: 120, height: 40 },
        { tag: "input", type: "text", name: "captcha_code", width: 120, height: 30 },
      ],
    });
    const c = await classifyChallenge(400);
    resetDom();
    eq(c.kind, "image", "hand-rolled image captcha");
    eq(c.vendor, "native", "reported as site-native");
    ok(/输入框/.test(c.detail), "noticed the input field", c.detail);
  }

  // Geetest slider vs puzzle.
  {
    makeDocument({ elements: [{ tag: "div", className: "geetest_slider_button", width: 40, height: 40 }] });
    let c = await classifyChallenge(400);
    resetDom();
    eq(c.kind, "checkbox", "geetest slider is one gesture");
    eq(c.vendor, "geetest", "vendor identified");

    makeDocument({ elements: [{ tag: "div", className: "geetest_panel_box", width: 300, height: 300 }] });
    c = await classifyChallenge(400);
    resetDom();
    eq(c.kind, "image", "geetest puzzle panel needs real work");
  }

  // Clean page: nothing at all.
  {
    makeDocument({ buttons: [{ text: "签到" }], title: "控制台" });
    const c = await classifyChallenge(400);
    resetDom();
    eq(c.kind, "none", "no captcha on a clean page");
  }

  // A container that never boots must be treated as absent, not as a blocker.
  {
    makeDocument({ elements: [{ tag: "div", className: "cf-turnstile", width: 300, height: 65 }] });
    const c = await classifyChallenge(700);
    resetDom();
    eq(c.kind, "none", "empty container that never loads is not 'needs human'");
  }
}

group("waitForSolve");
{
  // Resolves as soon as the token appears.
  {
    const h = makeDocument({ turnstile: true });
    setTimeout(() => h.solveChallenge(), 700);
    const r = await waitForSolve(6000);
    resetDom();
    ok(r.solved, "noticed the human finished");
    eq(r.vendor, "turnstile", "vendor reported");
    ok(r.waitedMs >= 500 && r.waitedMs < 4000, "returned promptly after solving", `${r.waitedMs}ms`);
  }

  // Times out cleanly when nobody acts.
  {
    makeDocument({ turnstile: true });
    const r = await waitForSolve(1200);
    resetDom();
    ok(!r.solved, "timed out");
    ok(r.waitedMs >= 1000, "waited the full window", `${r.waitedMs}ms`);
  }
}

group("signer — DOM escalation");
{
  // API says 404, so the ladder skips straight to clicking the page.
  const { site, state } = await setupSite({
    accessToken: "t",
    dom: { paths: ["/"], selectors: [], textPatterns: ["签到"] },
  });
  installFetch(state, routerFor({})); // every API path 404s
  makeDocument({ buttons: [{ text: "签到", tag: "button" }], toasts: ["签到成功"] });
  const r = await signSite(site);
  resetDom();
  eq(r.status, STATUS.SUCCESS, "DOM click carried the check-in");
  eq(r.mode, "dom", "reported dom mode");
  ok(state.createdTabs.length >= 1, "opened a tab to click in");
  eq(state.removedTabs.length, state.createdTabs.length, "closed every tab it opened");
}

group("signer — captcha handling end to end");
{
  const DOM1 = { paths: ["/"], selectors: [], textPatterns: ["签到"] };

  // Checkbox Turnstile, nobody clicks: classified, promoted, tab left open.
  {
    const { site, state } = await setupSite({ accessToken: "t", dom: DOM1 });
    installFetch(state, routerFor({
      "POST /api/user/checkin": { status: 403, body: j({ success: false, message: "Turnstile 校验失败" }) },
    }));
    makeDocument({ buttons: [{ text: "签到" }], turnstile: true });
    const r = await signSite(site, { solveTimeoutMs: 1500 });
    resetDom();
    eq(r.status, STATUS.CAPTCHA_CLICK, "classified as one-gesture, not generic");
    ok(state.activatedTabs.length >= 1, "brought the tab forward for the user");
    eq(state.removedTabs.length, 0, "left the tab open to be solved");
    eq(r.challenge?.vendor, "turnstile", "recorded the vendor");
    eq(r.challenge?.kind, "checkbox", "recorded the kind");
    const saved = await storage.getSite(site.id);
    eq(saved.challenge?.kind, "checkbox", "persisted the marker on the site");
  }

  // The payoff: user clicks the box, extension finishes the check-in itself.
  {
    const { site, state } = await setupSite({ accessToken: "t", dom: DOM1 });
    installFetch(state, routerFor({
      "POST /api/user/checkin": { status: 403, body: j({ success: false, message: "Turnstile token 为空" }) },
    }));
    const h = makeDocument({ buttons: [{ text: "签到" }], turnstile: true });
    // A person only ticks the box once the tab is brought forward. Watch for
    // the promote, then solve — solving earlier would make the classifier see
    // an already-cleared challenge, which is a different case entirely.
    const watcher = setInterval(() => {
      if (state.activatedTabs.length > 0) {
        clearInterval(watcher);
        h.solveChallenge();
        h.addToast("签到成功，获得 10000 额度");
      }
    }, 100);
    const r = await signSite(site, { solveTimeoutMs: 20000 });
    clearInterval(watcher);
    resetDom();
    eq(r.status, STATUS.SUCCESS, "completed after the human ticked the box");
    ok(/验证已通过/.test(r.message), "said so in the message", r.message);
    eq(state.removedTabs.length, 1, "closed the tab once done");
    const saved = await storage.getSite(site.id);
    eq(saved.challenge, null, "cleared the marker after getting through");
    eq(saved.lastSignedDate, storage.today(), "recorded today as signed");
  }

  // Image captcha: never waits for a solve, marks as manual.
  {
    const { site, state } = await setupSite({ accessToken: "t", dom: DOM1 });
    installFetch(state, routerFor({
      "POST /api/user/checkin": { status: 403, body: j({ success: false, message: "请完成验证码" }) },
    }));
    makeDocument({
      buttons: [{ text: "签到" }],
      elements: [
        { tag: "iframe", src: "https://newassets.hcaptcha.com/captcha/v1/x.html#frame=challenge", width: 400, height: 520 },
      ],
    });
    const started = Date.now();
    const r = await signSite(site, { solveTimeoutMs: 30000 });
    const took = Date.now() - started;
    resetDom();
    eq(r.status, STATUS.CAPTCHA_MANUAL, "classified as needing real work");
    eq(r.challenge?.vendor, "hcaptcha", "vendor recorded");
    ok(took < 20000, "did not sit waiting on an unsolvable-by-click challenge", `${took}ms`);
    eq(state.removedTabs.length, 0, "left it open for the user");
  }

  // Full-page block.
  {
    const { site, state } = await setupSite({ accessToken: "t", dom: DOM1 });
    installFetch(state, routerFor({
      "POST /api/user/checkin": { status: 403, body: j({ success: false, message: "captcha required" }) },
    }));
    makeDocument({ title: "Just a moment...", elements: [{ tag: "div", id: "challenge-running", width: 400, height: 300 }] });
    const r = await signSite(site, { solveTimeoutMs: 2000 });
    resetDom();
    eq(r.status, STATUS.BLOCKED, "reported as a page-level block");
    eq(r.challenge?.kind, "interstitial", "kind recorded");
  }

  // Invisible Turnstile must NOT mark the site: the widget exists but the
  // check-in simply failed for another reason.
  {
    const { site, state } = await setupSite({ accessToken: "t", dom: DOM1 });
    installFetch(state, routerFor({
      "POST /api/user/checkin": { status: 403, body: j({ success: false, message: "Turnstile token 为空" }) },
    }));
    makeDocument({
      buttons: [{ text: "签到" }],
      elements: [{ tag: "iframe", src: "https://challenges.cloudflare.com/x/if/ov2", width: 0, height: 0 }],
    });
    const r = await signSite(site, { solveTimeoutMs: 1500 });
    resetDom();
    ok(!CAPTCHA_STATUSES.has(r.status), "invisible widget is not reported as needing a human", r.status);
    const saved = await storage.getSite(site.id);
    ok(!saved.challenge, "and the site is not marked");
  }

  // A stale marker from a previous day gets cleared on a clean run.
  {
    const { site, state } = await setupSite({
      accessToken: "t",
      dom: DOM1,
      challenge: { kind: "checkbox", vendor: "turnstile", detail: "旧标记", at: Date.now() - 86400000 },
    });
    installFetch(state, routerFor({
      "POST /api/user/checkin": requireAuth({ success: true, message: "签到成功", data: { quota_awarded: 100 } }),
    }));
    const r = await signSite(site);
    eq(r.status, STATUS.SUCCESS, "signed without any captcha");
    eq((await storage.getSite(site.id)).challenge, null, "stale marker cleared");
  }
}

group("readIdentity — reading the user id out of page storage");
{
  makeStorage({ user: { id: 42, username: "kirouser", role: 1 }, theme: "dark" });
  let r = readIdentity();
  eq(r.userId, "42", "found id under the conventional 'user' key");
  eq(r.username, "kirouser", "username too");
  eq(r.source, "localStorage.user", "reported the source key");
  resetStorage();

  // Some forks wrap it a level down.
  makeStorage({ userInfo: { data: { id: 7, username: "nested" } } });
  r = readIdentity();
  eq(r.userId, "7", "found a nested user object");
  resetStorage();

  // Unconventional key name, found by shape.
  makeStorage({ "app.state.v2": { id: 99, username: "byshape", quota: 1 } });
  r = readIdentity();
  eq(r.userId, "99", "found by shape when the key name is unknown");
  resetStorage();

  // Session storage as a fallback.
  makeStorage({ junk: "not json" }, { user: { id: 5, username: "sess" } });
  r = readIdentity();
  eq(r.userId, "5", "fell through to sessionStorage");
  resetStorage();

  // Nothing usable: must report the key list rather than throwing.
  makeStorage({ theme: "dark", lang: "zh" });
  r = readIdentity();
  eq(r.userId, "", "no id found");
  ok(r.keys.includes("localStorage.theme"), "listed the keys for diagnostics");
  resetStorage();

  // No storage at all (blocked) must not throw.
  resetStorage();
  r = readIdentity();
  eq(r.userId, "", "survives having no storage");
}

group("detector — new-api rc builds that demand New-Api-User");
{
  // Reproduces the reported failure: /api/user/self 401s unless the request
  // carries New-Api-User, which is the very thing we wanted self to tell us.
  const needsUserHeader = (body) => (req) =>
    req.headers?.["New-API-User"]
      ? { status: 200, body: j(body) }
      : { status: 401, body: j({ success: false, message: "无权进行此操作，未提供 New-Api-User" }) };

  // Without the identity read, this site is undetectable.
  {
    const { state } = await setupSite();
    resetStorage();
    installFetch(state, routerFor({
      "GET /api/user/self": needsUserHeader(SELF_OK),
      "GET /api/user/checkin": needsUserHeader({ success: true, data: { enabled: true, stats: {} } }),
    }));
    const r = await detectSite(ORIGIN);
    ok(!r.ok, "no page identity -> detection reports failure");
    ok(/未登录/.test(r.error), "explains the site refused us", r.error);
    ok(r.probes.length >= 1, "probe trail recorded for the user to read");
  }

  // With it, detection works: the id comes from localStorage first.
  {
    const { state } = await setupSite();
    makeStorage({ user: { id: 42, username: "kirouser" } });
    installFetch(state, routerFor({
      "GET /api/user/self": needsUserHeader(SELF_OK),
      "GET /api/user/checkin": needsUserHeader({ success: true, data: { enabled: true, min_quota: 1, max_quota: 2, stats: { checked_in_today: false } } }),
    }));
    const r = await detectSite(ORIGIN);
    resetStorage();
    ok(r.ok, "detected via the page identity");
    eq(r.presetId, "new-api", "identified new-api");
    eq(r.userId, "42", "user id came from localStorage");
    ok(state.requests.every((q) => q.headers["New-API-User"] === "42"), "every probe carried the header");
    ok(!state.requests.some((q) => q.method === "POST"), "still never POSTs");
  }

  // API refuses but the page says we are logged in -> usable via DOM.
  {
    const { state } = await setupSite();
    makeStorage({ user: { id: 42, username: "kirouser" } });
    installFetch(state, routerFor({
      "GET /api/user/self": { status: 403, body: j({ success: false, message: "无权进行此操作" }) },
    }));
    const r = await detectSite(ORIGIN);
    resetStorage();
    ok(r.ok, "still usable");
    eq(r.presetId, "dom-only", "configured for page clicking");
    eq(r.userId, "42", "kept the id from the page");
    ok(r.notes.some((n) => /页面显示已登录/.test(n)), "explained why", r.notes.join("|"));
  }

  // signSite self-heals a site saved with no user id.
  {
    const { site, state } = await setupSite({ userId: "", accessToken: "" });
    makeStorage({ user: { id: 42, username: "kirouser" } });
    installFetch(state, routerFor({
      "POST /api/user/checkin": (req) =>
        req.headers?.["New-API-User"] === "42"
          ? { status: 200, body: j({ success: true, message: "签到成功", data: { quota_awarded: 3000 } }) }
          : { status: 401, body: j({ success: false, message: "未提供 New-Api-User" }) },
    }));
    const r = await signSite(site);
    resetStorage();
    eq(r.status, STATUS.SUCCESS, "recovered after reading the id from the page");
    eq(r.reward, 3000, "got the reward");
    eq((await storage.getSite(site.id)).userId, "42", "persisted the id so next time is direct");
  }

  // And must not loop forever when the page has no id either.
  {
    const { site, state } = await setupSite({ userId: "", accessToken: "" });
    resetStorage();
    installFetch(state, routerFor({
      "POST /api/user/checkin": { status: 401, body: j({ success: false, message: "未提供 New-Api-User" }) },
    }));
    makeDocument({ buttons: [{ text: "登录", tag: "button" }] });
    const r = await signSite({ ...site, dom: { paths: ["/"], selectors: [], textPatterns: ["签到"] } });
    resetDom();
    ok(r.status === STATUS.AUTH_EXPIRED || r.status === STATUS.NOT_SUPPORTED, "terminated with a verdict", r.status);
    ok(state.requests.length <= 6, "did not retry unboundedly", `${state.requests.length} requests`);
  }
}

group("detector");
{
  // new-api: status route answers with the enabled/stats shape
  {
    const { state } = await setupSite({}, { granted: true });
    installFetch(state, routerFor({
      "GET /api/user/self": requireAuth(SELF_OK),
      "GET /api/user/checkin": requireAuth({ success: true, data: { enabled: true, min_quota: 1000, max_quota: 9000, stats: { checked_in_today: false, checkin_count: 3 } } }),
    }));
    const r = await detectSite(ORIGIN);
    ok(r.ok, "detected");
    eq(r.presetId, "new-api", "identified new-api");
    eq(r.userId, "42", "captured user id");
    eq(r.username, "kirouser", "captured username");
    ok(!state.requests.some((q) => q.method === "POST"), "detection never POSTs (would burn the check-in)");
  }

  // veloera: only the underscore status route exists
  {
    const { state } = await setupSite();
    installFetch(state, routerFor({
      "GET /api/user/self": requireAuth(SELF_OK),
      "GET /api/user/check_in_status": requireAuth({ success: true, message: "", data: { can_check_in: true } }),
    }));
    const r = await detectSite(ORIGIN);
    eq(r.presetId, "veloera", "identified veloera by its status route");
  }

  // voapi v2: different self path and envelope
  {
    const { state } = await setupSite();
    installFetch(state, routerFor({
      "GET /api/user/info": requireAuth({ code: 0, msg: "ok", data: { id: 7, username: "vo", quota: 100000 } }),
      "GET /api/check_in/stats": requireAuth({ code: 0, msg: "", data: { total: 3 } }),
    }));
    const r = await detectSite(ORIGIN);
    eq(r.presetId, "voapi-v2", "identified voapi v2");
    eq(r.selfPath, "/api/user/info", "recorded the voapi self path");
  }

  // one-api / done-hub: user route works, no check-in anywhere -> DOM fallback
  {
    const { state } = await setupSite();
    installFetch(state, routerFor({ "GET /api/user/self": requireAuth(SELF_OK) }));
    const r = await detectSite(ORIGIN);
    ok(r.ok, "still usable");
    eq(r.presetId, "dom-only", "fell back to page clicking");
    ok(r.notes.some((n) => /没有识别出/.test(n)), "explained the fallback");
  }

  // not logged in
  {
    const { state } = await setupSite({}, { workerCookiesWork: false });
    installFetch(state, routerFor({
      "GET /api/user/self": (req, auth) =>
        auth === "none"
          ? { status: 401, body: j({ success: false, message: "未登录" }) }
          : { status: 401, body: j({ success: false, message: "未登录" }) },
    }));
    const r = await detectSite(ORIGIN);
    ok(!r.ok, "detection fails when not logged in");
    ok(/登录/.test(r.error), "message tells the user to log in", r.error);
  }

  // no permission granted yet
  {
    const { state } = await setupSite({}, { granted: false });
    installFetch(state, routerFor({}));
    const r = await detectSite(ORIGIN);
    ok(!r.ok, "refused without permission");
    ok(/权限/.test(r.error), "names the permission", r.error);
  }
}

group("storage");
{
  installChrome();
  const a = storage.makeSite({ origin: "https://a.com", name: "A" });
  const b = storage.makeSite({ origin: "https://b.com", name: "B" });
  const c = storage.makeSite({ origin: "https://c.com", name: "C" });
  await storage.setSites([a, b, c]);

  await storage.reorderSites([c.id, a.id, b.id]);
  let all = await storage.getSites();
  eq(all.map((s) => s.name).join(""), "CAB", "reorder applied");

  await storage.reorderSites([b.id]);
  all = await storage.getSites();
  eq(all[0].name, "B", "partial order list puts the named one first");
  eq(all.length, 3, "and keeps the rest");

  await storage.patchSite(a.id, { lastStatus: "success" });
  eq((await storage.getSite(a.id)).lastStatus, "success", "patch merges");
  eq((await storage.getSite(a.id)).name, "A", "patch leaves other fields alone");

  await storage.removeSite(a.id);
  eq((await storage.getSites()).length, 2, "remove works");

  const s = await storage.setSettings({ dailyTime: "09:30" });
  eq(s.dailyTime, "09:30", "settings write");
  eq(s.concurrency, 3, "settings keep defaults for untouched keys");

  eq(storage.normalizeOrigin("relay.example.com/console/"), "https://relay.example.com", "bare host gets https and loses the path");
  eq(storage.normalizeOrigin("http://x.com:3000/a?b=1"), "http://x.com:3000", "port kept, path dropped");
  eq(storage.normalizeOrigin("  "), "", "blank input");
  eq(storage.normalizeOrigin("ht!tp://???"), "", "garbage input");
  eq(storage.normalizeOrigin("http://localhost:3000"), "http://localhost:3000", "localhost allowed for self-hosted");
  eq(storage.normalizeOrigin("no-dot-host"), "", "single-label host rejected");
}

group("concurrent writes (the run-all race)");
{
  installChrome();
  const { addLog, getLogs, clearLogs } = await import("../src/core/logger.js");
  await clearLogs();

  const many = Array.from({ length: 12 }, (_, i) =>
    storage.makeSite({ origin: `https://s${i}.example.com`, name: "S" + i })
  );
  await storage.setSites(many);

  // All 12 patch different sites at the same instant.
  await Promise.all(many.map((s, i) => storage.patchSite(s.id, { lastStatus: "success", lastMessage: "m" + i })));
  const after = await storage.getSites();
  eq(after.filter((s) => s.lastStatus === "success").length, 12, "every parallel patch survived");
  eq(after.length, 12, "no site lost");

  await Promise.all(many.map((s, i) => addLog({ siteId: s.id, siteName: s.name, status: "success", message: "#" + i })));
  eq((await getLogs()).length, 12, "every parallel log entry survived");

  // Interleaved settings writes must not drop keys.
  await Promise.all([
    storage.setSettings({ dailyTime: "07:00" }),
    storage.setSettings({ notify: false }),
    storage.setSettings({ concurrency: 5 }),
  ]);
  const s = await storage.getSettings();
  eq(s.dailyTime, "07:00", "dailyTime kept");
  eq(s.notify, false, "notify kept");
  eq(s.concurrency, 5, "concurrency kept");
}

group("service worker — scheduling and run-all");
{
  const { state, listeners } = installChrome({ grantedOrigins: [ORIGIN + "/*", "https://two.example.com/*"] });
  const sw = await import("../src/background/service-worker.js");
  void sw;
  const call = (msg) =>
    new Promise((resolve) => {
      for (const l of listeners.message) if (l(msg, {}, resolve)) return;
      resolve(undefined);
    });

  await storage.setSettings({ autoEnabled: true, dailyTime: "23:59", notify: true, concurrency: 2 });
  const res = await call({ type: "reschedule" });
  ok(res?.ok, "reschedule handled");
  ok(res.scheduledAt > Date.now(), "alarm is in the future");
  const alarm = state.alarms.get("autosign-daily");
  eq(alarm.periodInMinutes, 1440, "repeats daily");
  const at = new Date(alarm.scheduledTime);
  eq(`${at.getHours()}:${at.getMinutes()}`, "23:59", "aimed at the configured time");

  await storage.setSettings({ autoEnabled: false });
  await call({ type: "reschedule" });
  ok(!state.alarms.get("autosign-daily"), "alarm cleared when auto is off");

  // run all: two sites, mixed outcomes
  const s1 = storage.makeSite({ origin: ORIGIN, name: "One", accessToken: "t" });
  const s2 = storage.makeSite({ origin: "https://two.example.com", name: "Two", accessToken: "t" });
  await storage.setSites([s1, s2]);
  installFetch(state, async (req) => {
    const u = new URL(req.url);
    if (u.pathname === "/api/user/self") return { status: 200, body: j(SELF_OK) };
    if (u.pathname !== "/api/user/checkin") return { status: 404, body: "nope" };
    return u.host === "two.example.com"
      ? { status: 200, body: j({ success: false, message: "今日已签到" }) }
      : { status: 200, body: j({ success: true, message: "签到成功", data: { quota_awarded: 500 } }) };
  });

  const started = await call({ type: "signAll", force: true });
  ok(started?.ok, "signAll acknowledged immediately");
  // Wait for the background run to settle.
  for (let i = 0; i < 60; i++) {
    const st = await call({ type: "runState" });
    if (!st.running) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  const sites = await storage.getSites();
  eq(sites.find((x) => x.name === "One").lastStatus, "success", "site One signed");
  eq(sites.find((x) => x.name === "Two").lastStatus, "already_signed", "site Two already signed");
  eq((await storage.getState()).lastRunDate, storage.today(), "run date recorded for catch-up");
  eq(state.notifications.length, 1, "one summary notification");
  ok(/成功 1/.test(state.notifications[0].message), "summary counts successes", state.notifications[0].message);

  const logs = await (await import("../src/core/logger.js")).getLogs();
  ok(logs.length >= 2, "logged both sites");
  ok(logs[0].at >= logs[logs.length - 1].at, "log is newest-first");

  // balance refresh after a successful check-in
  const one = (await storage.getSites()).find((x) => x.name === "One");
  ok(one.balance && one.balance.quota === 1500000, "balance refreshed after success");
}

// --------------------------------------------------------------------------
console.log(`\n\x1b[1m${pass} passed, ${fail} failed\x1b[0m`);
if (failures.length) {
  console.log("\nFailures:");
  for (const f of failures) console.log("  - " + f);
}
process.exit(fail ? 1 : 0);
