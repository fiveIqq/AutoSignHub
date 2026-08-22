import {
  getSites, getSite, upsertSite, removeSite, patchSite, reorderSites,
  getSettings, setSettings, makeSite, normalizeOrigin, today,
} from "../core/storage.js";
import { PRESETS, PRESET_ORDER, getPreset } from "../core/presets.js";
import { STATUS_LABEL } from "../core/http.js";
import { getLogs, clearLogs } from "../core/logger.js";
import { badgeFor, formatQuota, hostOf, formatClock, challengeLabel } from "../core/format.js";

const $ = (id) => document.getElementById(id);
const send = (msg) => chrome.runtime.sendMessage(msg);

let editingId = null; // null = the form is in "add" mode

// --------------------------------------------------------------- small utils

function toast(text, ms = 2600) {
  const el = $("toast");
  el.textContent = text;
  el.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => {
    el.hidden = true;
  }, ms);
}

function note(el, text, kind = "") {
  if (!text) {
    el.hidden = true;
    return;
  }
  el.hidden = false;
  el.className = "note" + (kind ? " " + kind : "");
  el.textContent = text;
}

const linesToArray = (s) =>
  String(s || "").split("\n").map((x) => x.trim()).filter(Boolean);

function parseHeaderLines(s) {
  const out = {};
  for (const line of linesToArray(s)) {
    const i = line.indexOf(":");
    if (i <= 0) continue;
    const k = line.slice(0, i).trim();
    const v = line.slice(i + 1).trim();
    if (k) out[k] = v;
  }
  return out;
}

const headersToLines = (obj) =>
  Object.entries(obj || {}).map(([k, v]) => `${k}: ${v}`).join("\n");

// ------------------------------------------------------------------ the form

function fillPresetSelect() {
  const sel = $("f-preset");
  sel.innerHTML = "";
  for (const id of PRESET_ORDER) {
    const opt = document.createElement("option");
    opt.value = id;
    opt.textContent = PRESETS[id].label;
    sel.append(opt);
  }
}

function showPresetHint() {
  $("preset-hint").textContent = getPreset($("f-preset").value).hint || "";
}

function clearForm() {
  editingId = null;
  $("form-title").textContent = "添加站点";
  $("btn-cancel").hidden = true;
  for (const id of ["f-origin", "f-name", "f-userid", "f-quota", "f-signpath", "f-selfpath",
                    "f-signbody", "f-headers", "f-dompaths", "f-domsel", "f-domtext"]) {
    $(id).value = "";
  }
  $("f-preset").value = "new-api";
  $("f-mode").value = "auto";
  $("f-signmethod").value = "";
  $("advanced").open = false;
  showPresetHint();
  note($("detect-note"), "");
  note($("form-note"), "");
}

function loadIntoForm(site) {
  editingId = site.id;
  $("form-title").textContent = "编辑站点：" + (site.name || hostOf(site.origin));
  $("btn-cancel").hidden = false;
  $("f-origin").value = site.origin;
  $("f-name").value = site.name || "";
  $("f-preset").value = site.presetId;
  $("f-mode").value = site.mode || "auto";
  $("f-userid").value = site.userId || "";
  $("f-quota").value = site.quotaPerUnit || "";
  $("f-signpath").value = site.signPath || "";
  $("f-signmethod").value = site.signMethod || "";
  $("f-selfpath").value = site.selfPath || "";
  $("f-signbody").value = site.signBody || "";
  $("f-headers").value = headersToLines(site.extraHeaders);
  $("f-dompaths").value = (site.dom?.paths || []).join("\n");
  $("f-domsel").value = (site.dom?.selectors || []).join("\n");
  $("f-domtext").value = (site.dom?.textPatterns || []).join("\n");
  const custom =
    site.signPath || site.selfPath || site.signMethod || site.signBody ||
    Object.keys(site.extraHeaders || {}).length || site.dom?.selectors?.length;
  $("advanced").open = !!custom;
  showPresetHint();
  note($("detect-note"), "");
  note($("form-note"), "");
  window.scrollTo({ top: 0, behavior: "smooth" });
}

function readForm() {
  const origin = normalizeOrigin($("f-origin").value);
  return {
    origin,
    name: $("f-name").value.trim() || hostOf(origin),
    presetId: $("f-preset").value,
    mode: $("f-mode").value,
    userId: $("f-userid").value.trim(),
    quotaPerUnit: parseInt($("f-quota").value, 10) || 0,
    signPath: $("f-signpath").value.trim(),
    signMethod: $("f-signmethod").value,
    selfPath: $("f-selfpath").value.trim(),
    signBody: $("f-signbody").value.trim(),
    extraHeaders: parseHeaderLines($("f-headers").value),
    dom: {
      paths: linesToArray($("f-dompaths").value),
      selectors: linesToArray($("f-domsel").value),
      textPatterns: linesToArray($("f-domtext").value),
    },
  };
}

/** Save and return the site id, or null when validation fails. */
async function saveForm({ quiet = false } = {}) {
  const data = readForm();
  if (!data.origin) {
    note($("form-note"), "站点地址填写不正确", "err");
    return null;
  }
  const sites = await getSites();
  const clash = sites.find((s) => s.origin === data.origin && s.id !== editingId);
  if (clash) {
    note($("form-note"), `该站点已经添加过了（${clash.name}）`, "err");
    return null;
  }
  // Only *check* here. permissions.request() must run in a live user gesture,
  // and the awaits above have already severed it — asking now would throw.
  if (!(await hasPermission(data.origin))) {
    note($("form-note"), "还没有该站点的访问权限，签到会失败。请先点「授权并检测」。", "err");
    return null;
  }

  let site;
  if (editingId) {
    site = { ...(await getSite(editingId)), ...data };
  } else {
    site = makeSite(data);
  }
  await upsertSite(site);
  if (!quiet) {
    toast(editingId ? "已保存修改" : "站点已添加");
    clearForm();
  } else {
    editingId = site.id;
  }
  await renderSites();
  return site.id;
}

// ----------------------------------------------------------- permissions

const patternFor = (origin) => origin.replace(/\/+$/, "") + "/*";

async function hasPermission(origin) {
  try {
    return await chrome.permissions.contains({ origins: [patternFor(origin)] });
  } catch {
    return false;
  }
}

/**
 * Call this as the first await inside a click handler. request() is a no-op that
 * resolves true when the permission is already held, so there is no point
 * checking contains() first — that extra await can invalidate the gesture.
 */
async function ensurePermission(origin) {
  try {
    return await chrome.permissions.request({ origins: [patternFor(origin)] });
  } catch (e) {
    note($("detect-note"), "授权请求失败（需要在点击操作中直接触发）：" + String(e?.message || e), "err");
    return false;
  }
}

// -------------------------------------------------------------- detection

async function detect() {
  const origin = normalizeOrigin($("f-origin").value);
  if (!origin) {
    note($("detect-note"), "先填写站点地址", "err");
    return;
  }
  $("f-origin").value = origin;

  const btn = $("btn-detect");
  note($("detect-note"), "正在申请权限…");
  // Ask before touching anything async, so the click gesture is still valid.
  const granted = await ensurePermission(origin);
  btn.disabled = true;
  btn.textContent = "检测中…";
  try {
    if (!granted) {
      note($("detect-note"), "你拒绝了权限授予，无法访问该站点。", "warn");
      return;
    }
    note($("detect-note"), "已获授权，正在识别站点类型…");
    const res = await send({ type: "detect", origin });
    const r = res?.result;
    if (!r?.ok) {
      note($("detect-note"), (r?.error || "检测失败") + "。你可以手动选择站点类型后保存。", "err");
      return;
    }
    $("f-preset").value = r.presetId;
    if (r.userId) $("f-userid").value = r.userId;
    if (!$("f-name").value.trim()) {
      $("f-name").value = r.username ? `${hostOf(origin)} (${r.username})` : hostOf(origin);
    }
    if (r.selfPath && r.selfPath !== getPreset(r.presetId).selfPath) {
      $("f-selfpath").value = r.selfPath;
    }
    showPresetHint();

    const bits = [`识别为 ${getPreset(r.presetId).label}`];
    if (r.username) bits.push(`账号 ${r.username}`);
    if (r.userId) bits.push(`用户 ID ${r.userId}`);
    if (typeof r.quota === "number") bits.push(`余额 ${formatQuota(r.quota, 0)}`);
    if (r.transport === "inpage") bits.push("（后台请求带不上 cookie，已用页内请求）");
    const kind = r.presetId === "dom-only" ? "warn" : "ok";
    note($("detect-note"), bits.join(" · ") + (r.notes?.length ? "。" + r.notes.join("；") : ""), kind);
  } finally {
    btn.disabled = false;
    btn.textContent = "授权并检测";
  }
}

// -------------------------------------------------------------- site table

function renderSiteRow(site, tbody) {
  const tr = document.createElement("tr");
  tr.className = "site-row";
  tr.dataset.id = site.id;
  tr.draggable = true;

  const tdHandle = document.createElement("td");
  tdHandle.className = "handle";
  tdHandle.textContent = "⋮⋮";
  tdHandle.title = "拖动排序";

  const tdName = document.createElement("td");
  const nm = document.createElement("div");
  nm.textContent = site.name || hostOf(site.origin);
  const og = document.createElement("div");
  og.className = "mono truncate";
  og.textContent = site.origin;
  tdName.append(nm, og);

  const tdType = document.createElement("td");
  tdType.textContent = getPreset(site.presetId).label;
  if (site.mode && site.mode !== "auto") {
    const m = document.createElement("div");
    m.className = "mono";
    m.textContent = site.mode;
    tdType.append(m);
  }
  // Confirmed-captcha marker, with what was actually observed in the tooltip.
  const ch = challengeLabel(site.challenge);
  if (ch) {
    const tag = document.createElement("div");
    tag.className = "badge " + ch.cls;
    tag.style.marginTop = "3px";
    tag.textContent = ch.manual ? ch.text + " 需手动" : ch.text + " 需你点";
    const when = site.challenge?.at ? `，${formatClock(site.challenge.at)}` : "";
    tag.title = `上次签到时遇到：${ch.detail || ch.text}${when}。签到成功一次后此标记会自动清除。`;
    tdType.append(tag);
  }

  const tdBal = document.createElement("td");
  tdBal.textContent = site.balance ? formatQuota(site.balance.quota, site.quotaPerUnit) : "—";

  const tdToday = document.createElement("td");
  const b = badgeFor(site, today());
  const badge = document.createElement("span");
  badge.className = "badge " + b.cls;
  badge.textContent = b.text;
  badge.title = site.lastMessage
    ? `${STATUS_LABEL[site.lastStatus] || ""}：${site.lastMessage}`
    : "";
  tdToday.append(badge);

  const tdEnabled = document.createElement("td");
  const cb = document.createElement("input");
  cb.type = "checkbox";
  cb.checked = !!site.enabled;
  cb.title = "启用后参与一键签到和定时签到";
  cb.addEventListener("change", async () => {
    await patchSite(site.id, { enabled: cb.checked });
    toast(cb.checked ? "已启用" : "已停用");
  });
  tdEnabled.append(cb);

  const tdAct = document.createElement("td");
  tdAct.className = "actions-cell";
  const bSign = document.createElement("button");
  bSign.className = "sm";
  bSign.textContent = "签到";
  bSign.addEventListener("click", async () => {
    bSign.disabled = true;
    bSign.textContent = "…";
    const res = await send({ type: "signOne", siteId: site.id, force: true });
    const r = res?.result;
    toast(r ? `${site.name}：${STATUS_LABEL[r.status] || r.status} ${r.message || ""}`.trim() : res?.error || "失败", 4200);
    bSign.disabled = false;
    bSign.textContent = "签到";
    await renderSites();
    await renderLogs();
  });
  const bEdit = document.createElement("button");
  bEdit.className = "sm";
  bEdit.textContent = "编辑";
  bEdit.addEventListener("click", async () => loadIntoForm(await getSite(site.id)));
  const bDel = document.createElement("button");
  bDel.className = "sm danger";
  bDel.textContent = "删除";
  bDel.addEventListener("click", async () => {
    if (!confirm(`删除站点「${site.name || site.origin}」？只影响插件配置，不影响站点账号。`)) return;
    await removeSite(site.id);
    if (editingId === site.id) clearForm();
    toast("已删除");
    await renderSites();
  });
  tdAct.append(bSign, bEdit, bDel);

  tr.append(tdHandle, tdName, tdType, tdBal, tdToday, tdEnabled, tdAct);
  tbody.append(tr);
}

async function renderSites() {
  const sites = await getSites();
  const tbody = $("site-body");
  tbody.innerHTML = "";
  if (!sites.length) {
    const tr = document.createElement("tr");
    const td = document.createElement("td");
    td.colSpan = 7;
    td.className = "empty-cell";
    td.textContent = "还没有站点。在上面填地址后点「授权并检测」。";
    tr.append(td);
    tbody.append(tr);
  } else {
    for (const s of sites) renderSiteRow(s, tbody);
  }
  const on = sites.filter((s) => s.enabled).length;
  $("site-count").textContent = sites.length ? `${sites.length} 个站点，${on} 个启用` : "";
}

// Drag to reorder.
let dragId = null;
$("site-body").addEventListener("dragstart", (e) => {
  const tr = e.target.closest?.(".site-row");
  if (!tr) return;
  dragId = tr.dataset.id;
  tr.classList.add("dragging");
  e.dataTransfer.effectAllowed = "move";
  e.dataTransfer.setData("text/plain", dragId);
});
$("site-body").addEventListener("dragover", (e) => {
  const tr = e.target.closest?.(".site-row");
  if (!tr || tr.dataset.id === dragId) return;
  e.preventDefault();
  for (const el of $("site-body").children) el.classList.remove("drop-target");
  tr.classList.add("drop-target");
});
$("site-body").addEventListener("drop", async (e) => {
  e.preventDefault();
  const tr = e.target.closest?.(".site-row");
  for (const el of $("site-body").children) el.classList.remove("drop-target", "dragging");
  if (!tr || !dragId || tr.dataset.id === dragId) return;
  const ids = [...$("site-body").children].map((x) => x.dataset.id);
  const from = ids.indexOf(dragId);
  const to = ids.indexOf(tr.dataset.id);
  if (from < 0 || to < 0) return;
  ids.splice(to, 0, ids.splice(from, 1)[0]);
  dragId = null;
  await reorderSites(ids);
  await renderSites();
});
$("site-body").addEventListener("dragend", () => {
  for (const el of $("site-body").children) el.classList.remove("drop-target", "dragging");
  dragId = null;
});

// --------------------------------------------------------------- settings

async function loadSettings() {
  const s = await getSettings();
  $("s-auto").checked = s.autoEnabled;
  $("s-time").value = s.dailyTime;
  $("s-conc").value = s.concurrency;
  $("s-timeout").value = s.timeoutMs;
  $("s-solve").value = Math.round(s.solveTimeoutMs / 1000);
  $("s-notify").checked = s.notify;
  $("s-tokens").checked = s.storeTokens;
  await showNextRun();
}

async function showNextRun() {
  const res = await send({ type: "nextRun" });
  if (res?.scheduledAt) {
    note($("next-run"), `下次自动签到：${formatClock(res.scheduledAt)}`, "ok");
  } else {
    note($("next-run"), "自动签到当前未开启", "");
  }
}

async function saveSettingsFromForm() {
  const conc = Math.max(1, Math.min(8, parseInt($("s-conc").value, 10) || 3));
  const timeoutMs = Math.max(5000, Math.min(120000, parseInt($("s-timeout").value, 10) || 20000));
  const solveSec = Math.max(15, Math.min(600, parseInt($("s-solve").value, 10) || 90));
  $("s-conc").value = conc;
  $("s-timeout").value = timeoutMs;
  $("s-solve").value = solveSec;
  await setSettings({
    autoEnabled: $("s-auto").checked,
    dailyTime: $("s-time").value || "08:00",
    concurrency: conc,
    timeoutMs,
    solveTimeoutMs: solveSec * 1000,
    notify: $("s-notify").checked,
    storeTokens: $("s-tokens").checked,
  });
  await send({ type: "reschedule" });
  await showNextRun();
  toast("设置已保存");
}

for (const id of ["s-auto", "s-time", "s-conc", "s-timeout", "s-solve", "s-notify", "s-tokens"]) {
  $(id).addEventListener("change", saveSettingsFromForm);
}

// ------------------------------------------------------------------- logs

async function renderLogs() {
  const logs = await getLogs();
  const tbody = $("log-body");
  tbody.innerHTML = "";
  if (!logs.length) {
    const tr = document.createElement("tr");
    const td = document.createElement("td");
    td.colSpan = 5;
    td.className = "empty-cell";
    td.textContent = "暂无记录";
    tr.append(td);
    tbody.append(tr);
    return;
  }
  for (const l of logs) {
    const tr = document.createElement("tr");
    const cells = [
      formatClock(l.at),
      l.siteName || "",
      STATUS_LABEL[l.status] || l.status || "",
      l.mode || "",
      (l.reward ? `+${l.reward} · ` : "") +
        (l.challenge ? `[${l.challenge}] ` : "") +
        (l.message || ""),
    ];
    cells.forEach((text, i) => {
      const td = document.createElement("td");
      if (i === 4) {
        td.className = "truncate";
        td.style.maxWidth = "320px";
        td.title = text;
      }
      td.textContent = text;
      tr.append(td);
    });
    tbody.append(tr);
  }
}

// ----------------------------------------------------------------- wiring

$("btn-detect").addEventListener("click", detect);
$("f-preset").addEventListener("change", showPresetHint);
$("btn-save").addEventListener("click", () => saveForm());
$("btn-cancel").addEventListener("click", clearForm);

$("btn-test").addEventListener("click", async () => {
  const btn = $("btn-test");
  btn.disabled = true;
  btn.textContent = "测试中…";
  try {
    const id = await saveForm({ quiet: true });
    if (!id) return;
    const res = await send({ type: "signOne", siteId: id, force: true });
    const r = res?.result;
    if (!r) {
      note($("form-note"), res?.error || "测试失败", "err");
      return;
    }
    const kind = r.status === "success" || r.status === "already_signed" ? "ok"
      : r.status === "turnstile_needed" || r.status === "not_supported" ? "warn" : "err";
    const parts = [`${STATUS_LABEL[r.status] || r.status}`];
    if (r.reward) parts.push(`获得 ${r.reward}`);
    if (r.mode) parts.push(`方式 ${r.mode}`);
    if (r.message) parts.push(r.message);
    note($("form-note"), parts.join(" · "), kind);
    await renderSites();
    await renderLogs();
  } finally {
    btn.disabled = false;
    btn.textContent = "测试签到";
  }
});

$("btn-token").addEventListener("click", async () => {
  const btn = $("btn-token");
  btn.disabled = true;
  btn.textContent = "获取中…";
  try {
    const id = await saveForm({ quiet: true });
    if (!id) return;
    const res = await send({ type: "mintToken", siteId: id });
    if (res?.ok) {
      note($("form-note"), "已获取并保存 access token，之后签到可以不开标签页。", "ok");
    } else {
      note($("form-note"), "获取 token 失败：" + (res?.error || "未知错误"), "err");
    }
  } finally {
    btn.disabled = false;
    btn.textContent = "生成并保存 token";
  }
});

$("btn-log-refresh").addEventListener("click", renderLogs);
$("btn-log-clear").addEventListener("click", async () => {
  if (!confirm("清空签到日志？")) return;
  await clearLogs();
  await renderLogs();
});

// Reflect background activity while the page is open.
chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === "run:done" || msg?.type === "site:updated" || msg?.type === "run:site:done") {
    renderSites();
    renderLogs();
  }
});

(async function init() {
  fillPresetSelect();
  clearForm();
  await Promise.all([renderSites(), loadSettings(), renderLogs()]);
})();
