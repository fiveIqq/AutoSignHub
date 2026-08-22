/** chrome.storage.local wrapper: sites, settings, run state. */

import { withLock } from "./mutex.js";

const KEY_SITES = "sites";
const KEY_SETTINGS = "settings";
const KEY_STATE = "runState";

export const DEFAULT_SETTINGS = {
  autoEnabled: true,
  dailyTime: "08:00", // local time
  notify: true,
  concurrency: 3, // API-mode parallelism; DOM mode is always serial
  timeoutMs: 20000,
  // How long to leave a promoted tab waiting for you to clear a checkbox
  // captcha before giving up and moving on.
  solveTimeoutMs: 90000,
  storeTokens: true, // when false, never persist access tokens (cookie/in-page only)
};

/** A site record. `id` is a uuid; `origin` is scheme+host, no trailing slash. */
export function makeSite(fields = {}) {
  return {
    id: crypto.randomUUID(),
    name: "",
    origin: "",
    presetId: "new-api",
    enabled: true,
    mode: "auto", // auto | token | cookie | inpage | dom
    userId: "",
    accessToken: "",
    // Per-site overrides; empty means "use the preset".
    selfPath: "",
    signPath: "",
    signMethod: "",
    signBody: "",
    statusPath: "",
    tokenPath: "",
    dom: { paths: [], selectors: [], textPatterns: [] },
    extraHeaders: {},
    quotaPerUnit: 0, // 0 = use global default
    // Runtime bookkeeping, written by the signer.
    lastStatus: "", // success | already_signed | ...
    lastMessage: "",
    lastSignedDate: "", // YYYY-MM-DD, only set on success/already
    lastRunAt: 0,
    lastModeUsed: "",
    // { kind, vendor, detail, at } once a check-in actually concluded on a
    // captcha. Cleared whenever a run gets through without one.
    challenge: null,
    balance: null, // { quota, used, username } or null
    balanceAt: 0,
    ...fields,
  };
}

export async function getSites() {
  const got = await chrome.storage.local.get(KEY_SITES);
  return Array.isArray(got[KEY_SITES]) ? got[KEY_SITES] : [];
}

export async function setSites(sites) {
  await chrome.storage.local.set({ [KEY_SITES]: sites });
}

export async function getSite(id) {
  return (await getSites()).find((s) => s.id === id) || null;
}

export async function upsertSite(site) {
  return withLock(KEY_SITES, async () => {
    const sites = await getSites();
    const i = sites.findIndex((s) => s.id === site.id);
    if (i >= 0) sites[i] = site;
    else sites.push(site);
    await setSites(sites);
    return site;
  });
}

/** Merge a partial patch into one site. Locked against concurrent writers. */
export async function patchSite(id, patch) {
  return withLock(KEY_SITES, async () => {
    const sites = await getSites();
    const i = sites.findIndex((s) => s.id === id);
    if (i < 0) return null;
    sites[i] = { ...sites[i], ...patch };
    await setSites(sites);
    return sites[i];
  });
}

export async function removeSite(id) {
  await withLock(KEY_SITES, async () => {
    await setSites((await getSites()).filter((s) => s.id !== id));
  });
}

export async function reorderSites(orderedIds) {
  await withLock(KEY_SITES, async () => {
    const sites = await getSites();
    const byId = new Map(sites.map((s) => [s.id, s]));
    const next = orderedIds.map((id) => byId.get(id)).filter(Boolean);
    for (const s of sites) if (!orderedIds.includes(s.id)) next.push(s);
    await setSites(next);
  });
}

export async function getSettings() {
  const got = await chrome.storage.local.get(KEY_SETTINGS);
  return { ...DEFAULT_SETTINGS, ...(got[KEY_SETTINGS] || {}) };
}

export async function setSettings(patch) {
  return withLock(KEY_SETTINGS, async () => {
    const next = { ...(await getSettings()), ...patch };
    await chrome.storage.local.set({ [KEY_SETTINGS]: next });
    return next;
  });
}

export async function getState() {
  const got = await chrome.storage.local.get(KEY_STATE);
  return { lastRunDate: "", running: false, ...(got[KEY_STATE] || {}) };
}

export async function setState(patch) {
  return withLock(KEY_STATE, async () => {
    const next = { ...(await getState()), ...patch };
    await chrome.storage.local.set({ [KEY_STATE]: next });
    return next;
  });
}

/** Local YYYY-MM-DD. Check-in resets are per site-local-day; local time is the closest proxy. */
export function today() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export function normalizeOrigin(input) {
  let raw = String(input || "").trim();
  if (!raw) return "";
  if (!/^https?:\/\//i.test(raw)) raw = "https://" + raw;
  let u;
  try {
    u = new URL(raw);
  } catch {
    return "";
  }
  // URL() is lenient: "ht!tp://???" parses as host "ht!tp". Require a hostname
  // that could actually resolve, or the site would just fail later.
  const host = u.hostname;
  if (!/^[a-z0-9.-]+$/i.test(host)) return "";
  if (!host.includes(".") && host !== "localhost") return "";
  if (host.startsWith(".") || host.endsWith(".") || host.includes("..")) return "";
  return `${u.protocol}//${u.host}`;
}
