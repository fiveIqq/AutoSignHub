import { getSites, today } from "../core/storage.js";
import { STATUS_LABEL } from "../core/http.js";
import { badgeFor, formatQuota, hostOf, formatClock, challengeLabel } from "../core/format.js";

const $ = (id) => document.getElementById(id);
const listEl = $("list");
const emptyEl = $("empty");
const allBtn = $("btn-all");
const progressEl = $("progress");
const fillEl = $("progress-fill");
const progressText = $("progress-text");
const footEl = $("next-run");

let sites = [];
const pending = new Set(); // site ids currently being checked in

const send = (msg) => chrome.runtime.sendMessage(msg);

function rowFor(site) {
  const li = document.createElement("li");
  li.className = "row" + (site.enabled ? "" : " disabled");
  li.dataset.id = site.id;

  const info = document.createElement("div");
  info.className = "info";

  const name = document.createElement("div");
  name.className = "name";
  name.append(document.createTextNode(site.name || hostOf(site.origin)));
  const badge = document.createElement("span");
  badge.className = "badge";
  name.append(badge);
  // Persistent marker for a confirmed captcha, shown before you click.
  const chip = document.createElement("span");
  chip.className = "badge chip-hidden";
  name.append(chip);
  info.append(name);

  const sub = document.createElement("div");
  sub.className = "sub";
  info.append(sub);

  const bal = document.createElement("span");
  bal.className = "bal";

  const btn = document.createElement("button");
  btn.className = "sign";
  btn.textContent = "签到";
  btn.addEventListener("click", () => signOne(site.id));

  li.append(info, bal, btn);
  li._parts = { badge, chip, sub, bal, btn };
  return li;
}

function paintRow(li, site) {
  const { badge, chip, sub, bal, btn } = li._parts;
  const b = badgeFor(site, today());
  badge.className = "badge " + b.cls;
  badge.textContent = b.text;

  const ch = challengeLabel(site.challenge);
  if (ch) {
    chip.className = "badge " + ch.cls;
    chip.textContent = ch.manual ? ch.text : ch.text + " 需你点";
    chip.title = ch.detail ? `上次遇到：${ch.detail}` : "";
  } else {
    chip.className = "badge chip-hidden";
    chip.textContent = "";
    chip.title = "";
  }

  if (pending.has(site.id)) {
    sub.textContent = "签到中…";
  } else if (site.lastMessage) {
    const label = STATUS_LABEL[site.lastStatus] || "";
    const when = site.lastRunAt ? formatClock(site.lastRunAt) + " " : "";
    sub.textContent = `${when}${label}：${site.lastMessage}`.slice(0, 90);
  } else {
    sub.textContent = hostOf(site.origin);
  }
  sub.title = site.lastMessage || site.origin;

  bal.textContent = site.balance ? formatQuota(site.balance.quota, site.quotaPerUnit) : "";
  bal.title = site.balance?.username ? `账号 ${site.balance.username}` : "";

  const busy = pending.has(site.id);
  btn.disabled = busy || !site.enabled;
  btn.classList.toggle("spin", busy);
  btn.textContent = busy ? "…" : "签到";
  li.className = "row" + (site.enabled ? "" : " disabled");
}

function render() {
  const seen = new Set();
  for (const site of sites) {
    let li = listEl.querySelector(`li[data-id="${site.id}"]`);
    if (!li) {
      li = rowFor(site);
      listEl.append(li);
    }
    paintRow(li, site);
    seen.add(site.id);
  }
  for (const li of [...listEl.children]) {
    if (!seen.has(li.dataset.id)) li.remove();
  }
  emptyEl.hidden = sites.length > 0;
  allBtn.disabled = sites.filter((s) => s.enabled).length === 0 || pending.size > 0;
}

async function reload() {
  sites = await getSites();
  render();
}

async function signOne(id) {
  if (pending.has(id)) return;
  pending.add(id);
  render();
  try {
    const res = await send({ type: "signOne", siteId: id, force: true });
    if (!res?.ok) footEl.textContent = res?.error || "签到请求失败";
  } catch (e) {
    footEl.textContent = String(e?.message || e);
  } finally {
    pending.delete(id);
    await reload();
  }
}

function showProgress(done, total) {
  progressEl.hidden = false;
  fillEl.style.width = total ? `${(done / total) * 100}%` : "0";
  progressText.textContent = `${done}/${total}`;
}

async function signAll() {
  const targets = sites.filter((s) => s.enabled);
  if (!targets.length) return;
  for (const s of targets) pending.add(s.id);
  allBtn.disabled = true;
  allBtn.textContent = "签到中…";
  showProgress(0, targets.length);
  render();
  const res = await send({ type: "signAll", force: true });
  if (!res?.ok) {
    footEl.textContent = res?.error || "启动失败";
    pending.clear();
    render();
  }
}

// Progress events from the service worker.
chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === "run:start") {
    showProgress(0, msg.total);
  } else if (msg?.type === "run:site:done") {
    pending.delete(msg.result.siteId);
    showProgress(msg.done, msg.total);
    reload();
  } else if (msg?.type === "run:done") {
    pending.clear();
    allBtn.textContent = "一键签到";
    const t = { ok: 0, already: 0, fail: 0 };
    for (const r of msg.results) {
      if (r.status === "success") t.ok++;
      else if (r.status === "already_signed") t.already++;
      else t.fail++;
    }
    footEl.textContent = `完成：成功 ${t.ok} · 已签 ${t.already} · 失败 ${t.fail}`;
    setTimeout(() => {
      progressEl.hidden = true;
    }, 1200);
    reload();
  } else if (msg?.type === "site:updated") {
    reload();
  }
});

allBtn.addEventListener("click", signAll);
$("btn-options").addEventListener("click", () => chrome.runtime.openOptionsPage());
$("btn-add").addEventListener("click", () => chrome.runtime.openOptionsPage());
$("btn-refresh").addEventListener("click", async () => {
  const btn = $("btn-refresh");
  btn.disabled = true;
  btn.textContent = "刷新中…";
  await send({ type: "refreshAll" });
  btn.disabled = false;
  btn.textContent = "刷新余额";
  await reload();
});

(async function init() {
  await reload();
  const [state, next] = await Promise.all([send({ type: "runState" }), send({ type: "nextRun" })]);
  if (state?.running) {
    for (const s of sites.filter((x) => x.enabled)) pending.add(s.id);
    render();
  }
  if (next?.scheduledAt) {
    footEl.textContent = `下次自动签到：${formatClock(next.scheduledAt)}`;
  } else {
    footEl.textContent = "自动签到未开启";
  }
})();
