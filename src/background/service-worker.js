/** Alarms, message routing, and run-all scheduling. */

import { getSites, getSettings, getState, setState, patchSite, today } from "../core/storage.js";
import { signSite, refreshBalance, STATUS, STATUS_LABEL } from "../core/signer.js";
import { detectSite } from "../core/detector.js";
import { bgFetch, buildHeaders, CAPTCHA_STATUSES } from "../core/http.js";
import { resolveConfig } from "../core/presets.js";
import { log } from "../core/debug.js";

const ALARM_DAILY = "autosign-daily";

// ---------------------------------------------------------------- scheduling

/** chrome.alarms has no cron, so aim at the next occurrence and repeat daily. */
function nextOccurrence(hhmm) {
  const [h, m] = String(hhmm || "08:00").split(":").map((n) => parseInt(n, 10) || 0);
  const now = new Date();
  const when = new Date(now);
  when.setHours(h, m, 0, 0);
  if (when <= now) when.setDate(when.getDate() + 1);
  return when.getTime();
}

async function rescheduleAlarm() {
  await chrome.alarms.clear(ALARM_DAILY);
  const s = await getSettings();
  if (!s.autoEnabled) return;
  await chrome.alarms.create(ALARM_DAILY, {
    when: nextOccurrence(s.dailyTime),
    periodInMinutes: 24 * 60,
  });
}

/** Run if today's scheduled time has passed and we have not run yet today. */
async function catchUpIfMissed() {
  const s = await getSettings();
  if (!s.autoEnabled) return;
  const state = await getState();
  if (state.lastRunDate === today()) return;
  const [h, m] = String(s.dailyTime).split(":").map((n) => parseInt(n, 10) || 0);
  const now = new Date();
  if (now.getHours() * 60 + now.getMinutes() >= h * 60 + m) {
    await runAll({ trigger: "catchup" });
  }
}

// ------------------------------------------------------------------- run all

let currentRun = null;
let keepAliveTimer = null;

/**
 * MV3 terminates an idle worker after ~30s. A DOM-mode check-in has quiet
 * stretches (waiting for an SPA to mount, polling for the button) with no
 * extension API calls, so poke an API periodically to reset the idle timer.
 */
function startKeepAlive() {
  if (keepAliveTimer) return;
  keepAliveTimer = setInterval(() => {
    chrome.runtime.getPlatformInfo().catch(() => {});
  }, 20000);
}

function stopKeepAlive() {
  if (!keepAliveTimer) return;
  clearInterval(keepAliveTimer);
  keepAliveTimer = null;
}

function broadcast(msg) {
  // Nothing is listening when the popup is closed; that rejection is expected.
  chrome.runtime.sendMessage(msg).catch(() => {});
}

async function mapLimited(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  const workers = new Array(Math.max(1, Math.min(limit, items.length))).fill(0).map(async () => {
    while (i < items.length) {
      const idx = i++;
      out[idx] = await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return out;
}

async function notify(title, message) {
  try {
    await chrome.notifications.create({
      type: "basic",
      iconUrl: chrome.runtime.getURL("icons/icon128.png"),
      title,
      message,
    });
  } catch {
    /* notifications can be blocked at the OS level */
  }
}

async function notifySummary(results, trigger) {
  const s = await getSettings();
  if (!s.notify) return;
  const tally = { ok: 0, already: 0, fail: 0 };
  for (const r of results) {
    if (r.status === STATUS.SUCCESS) tally.ok++;
    else if (r.status === STATUS.ALREADY) tally.already++;
    else tally.fail++;
  }
  // Sites still waiting on the user get their own notification: burying "go
  // click three boxes" inside a failure tally is how people miss it.
  const waiting = results.filter((r) => CAPTCHA_STATUSES.has(r.status));
  const failed = results.filter(
    (r) => r.status !== STATUS.SUCCESS && r.status !== STATUS.ALREADY && !CAPTCHA_STATUSES.has(r.status)
  );

  const lines = [`成功 ${tally.ok} · 已签 ${tally.already} · 失败 ${tally.fail}`];
  for (const f of failed.slice(0, 4)) {
    lines.push(`· ${f.name}：${STATUS_LABEL[f.status] || f.status}`);
  }
  await notify(
    trigger === "manual" ? "AutoSign Hub 签到完成" : "AutoSign Hub 定时签到完成",
    lines.join("\n")
  );

  if (waiting.length) {
    const w = [`${waiting.length} 个站点在等你操作：`];
    for (const x of waiting.slice(0, 5)) {
      w.push(`· ${x.name}：${STATUS_LABEL[x.status] || x.status}`);
    }
    await notify("AutoSign Hub 需要你点一下", w.join("\n"));
  }
}

async function runAll({ trigger = "manual", force = false, siteIds = null } = {}) {
  if (currentRun) return currentRun;

  const task = (async () => {
    const settings = await getSettings();
    let sites = (await getSites()).filter((s) => s.enabled && s.origin);
    if (siteIds) sites = sites.filter((s) => siteIds.includes(s.id));

    // Order: fully automatic first, then one-click captchas, then the ones that
    // need real work. Tab operations are serialized globally, so this means the
    // automatic sites are all done before anything asks for your attention, and
    // the sites that do need you come up back to back rather than scattered.
    const rank = (s) => {
      const k = s.challenge?.kind;
      if (!k) return 0;
      if (k === "checkbox") return 1;
      if (k === "image" || k === "interstitial") return 2;
      return 0;
    };
    sites = sites.map((s, i) => ({ s, i })).sort((a, b) => rank(a.s) - rank(b.s) || a.i - b.i).map((x) => x.s);
    const needsMe = sites.filter((s) => rank(s) > 0).length;
    if (needsMe) log(`${needsMe} 个站点已知需要人工，已排到最后`);

    await setState({ running: true });
    broadcast({ type: "run:start", total: sites.length });

    let done = 0;
    const results = await mapLimited(sites, settings.concurrency, async (site) => {
      broadcast({ type: "run:site:start", siteId: site.id });
      let r;
      try {
        r = await signSite(site, {
          timeoutMs: settings.timeoutMs,
          solveTimeoutMs: settings.solveTimeoutMs,
          force,
        });
      } catch (e) {
        r = {
          siteId: site.id,
          name: site.name || site.origin,
          status: STATUS.UNKNOWN,
          message: String(e?.message || e),
          reward: null,
        };
      }
      done++;
      broadcast({ type: "run:site:done", result: r, done, total: sites.length });
      // Balance moves after a successful check-in, so refresh it then.
      if (r.status === STATUS.SUCCESS) {
        try {
          await refreshBalance(site);
        } catch {
          /* balance is cosmetic; never fail the run over it */
        }
        broadcast({ type: "site:updated", siteId: site.id });
      }
      return r;
    });

    await setState({ running: false, lastRunDate: today() });
    broadcast({ type: "run:done", results });
    if (results.length) await notifySummary(results, trigger);
    return results;
  })();

  currentRun = task;
  startKeepAlive();
  try {
    return await task;
  } finally {
    currentRun = null;
    stopKeepAlive();
  }
}

// ------------------------------------------------------------------ messages

const handlers = {
  async ping() {
    return { ok: true };
  },

  async signOne({ siteId, force }) {
    const site = (await getSites()).find((s) => s.id === siteId);
    if (!site) return { ok: false, error: "站点不存在" };
    const settings = await getSettings();
    startKeepAlive(); // a DOM-mode single check-in can also outlast the idle timer
    try {
      const r = await signSite(site, {
        timeoutMs: settings.timeoutMs,
        solveTimeoutMs: settings.solveTimeoutMs,
        force: force !== false,
      });
      if (r.status === STATUS.SUCCESS) {
        try {
          await refreshBalance(site);
        } catch {
          /* balance is cosmetic */
        }
      }
      return { ok: true, result: r };
    } finally {
      if (!currentRun) stopKeepAlive();
    }
  },

  async signAll({ force }) {
    // Do not await: the popup needs the ack now and follows progress events.
    runAll({ trigger: "manual", force: !!force });
    return { ok: true, started: true };
  },

  async runState() {
    const st = await getState();
    return { ok: true, running: !!currentRun || st.running, lastRunDate: st.lastRunDate };
  },

  async detect({ origin }) {
    return { ok: true, result: await detectSite(origin) };
  },

  async refresh({ siteId }) {
    const site = (await getSites()).find((s) => s.id === siteId);
    if (!site) return { ok: false, error: "站点不存在" };
    const r = await refreshBalance(site);
    return r.ok ? { ok: true } : { ok: false, error: r.error };
  },

  async refreshAll() {
    const sites = (await getSites()).filter((s) => s.enabled && s.origin);
    const settings = await getSettings();
    await mapLimited(sites, settings.concurrency, async (site) => {
      try {
        await refreshBalance(site);
      } catch {
        /* ignore */
      }
      broadcast({ type: "site:updated", siteId: site.id });
    });
    return { ok: true };
  },

  /** Ask the site to mint an access token, so later runs can skip tabs. */
  async mintToken({ siteId }) {
    const sites = await getSites();
    const site = sites.find((s) => s.id === siteId);
    if (!site) return { ok: false, error: "站点不存在" };
    const settings = await getSettings();
    if (!settings.storeTokens) return { ok: false, error: "设置里已关闭 token 存储" };
    const cfg = resolveConfig(site);
    if (!cfg.tokenPath) return { ok: false, error: "该站点类型不支持生成 access token" };

    const url = site.origin.replace(/\/+$/, "") + cfg.tokenPath;
    const headers = buildHeaders({ ...site, accessToken: "" }, cfg, { json: false });
    const raw = await bgFetch(url, { headers, timeoutMs: settings.timeoutMs, credentials: "include" });
    if (raw.transportError) return { ok: false, error: raw.transportError };
    let json = null;
    try {
      json = JSON.parse(raw.bodyText);
    } catch {
      return { ok: false, error: `响应不是 JSON（HTTP ${raw.httpStatus}）` };
    }
    const token = json?.data ?? json?.token ?? "";
    if (typeof token !== "string" || !token) {
      return { ok: false, error: json?.message || "未能取到 token" };
    }
    await patchSite(siteId, { accessToken: token });
    return { ok: true };
  },

  async reschedule() {
    await rescheduleAlarm();
    const a = await chrome.alarms.get(ALARM_DAILY);
    return { ok: true, scheduledAt: a?.scheduledTime || null };
  },

  async nextRun() {
    const a = await chrome.alarms.get(ALARM_DAILY);
    return { ok: true, scheduledAt: a?.scheduledTime || null };
  },
};

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  const fn = handlers[msg?.type];
  if (!fn) return false; // not ours; let other listeners see it
  fn(msg)
    .then(sendResponse)
    .catch((e) => sendResponse({ ok: false, error: String(e?.message || e) }));
  return true; // async response
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM_DAILY) runAll({ trigger: "alarm" });
});

chrome.runtime.onInstalled.addListener(() => {
  rescheduleAlarm();
});

chrome.runtime.onStartup.addListener(async () => {
  await rescheduleAlarm();
  await catchUpIfMissed();
});
