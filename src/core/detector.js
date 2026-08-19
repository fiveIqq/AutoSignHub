/**
 * Site auto-detection for the add-site flow.
 *
 * Runs entirely inside one tab on the target origin, because:
 *   1. same-origin means the session cookie is always sent, and
 *   2. the user id has to be read from the page's localStorage before any
 *      /api/user/* call will work on new-api v1.0.0-rc.1..rc.20, which 401 any
 *      request missing the New-Api-User header.
 *
 * Only GET status endpoints are probed. The POST check-in routes are never
 * touched here — hitting one would consume the day's check-in as a side effect
 * of merely adding the site.
 */

import { PRESETS, DETECT_ORDER } from "./presets.js";
import { buildHeaders } from "./http.js";
import { withTab, runInTab, hasPermission } from "./tabs.js";
import { pageFetch, readIdentity } from "../content/dom-sign.js";
import { log, warn, groupStart, groupEnd, snippet } from "./debug.js";

const join = (origin, path) =>
  origin.replace(/\/+$/, "") + (path.startsWith("/") ? path : "/" + path);

function asJson(raw) {
  if (!raw || raw.transportError || !raw.bodyText) return null;
  try {
    return JSON.parse(raw.bodyText);
  } catch {
    return null;
  }
}

/** Does this response look like a live check-in status endpoint? */
function statusLooksReal(presetId, raw) {
  if (!raw || raw.transportError) return false;
  if (raw.httpStatus === 404 || raw.httpStatus === 405) return false;
  const json = asJson(raw);
  if (!json) return false;
  if (presetId === "voapi-v2") return typeof json.code === "number";
  if (json.success !== true) return false;
  const d = json.data;
  if (presetId === "new-api") return !!d && (typeof d.enabled === "boolean" || !!d.stats);
  if (presetId === "veloera") return !!d && typeof d.can_check_in === "boolean";
  return true;
}

/**
 * Identify a site. Returns
 *   { ok, presetId, userId, username, quota, selfPath, notes[], probes[] }
 * or { ok:false, error, notes[], probes[] }.
 */
export async function detectSite(origin, { timeoutMs = 15000 } = {}) {
  const notes = [];
  const probes = []; // [{ path, status, note }] — surfaced to the user verbatim
  if (!(await hasPermission(origin))) {
    return { ok: false, error: "尚未获得该站点访问权限", notes, probes };
  }

  groupStart(`检测站点 ${origin}`);
  try {
    return await withTab(origin + "/", { timeoutMs, settleMs: 1500 }, async (tabId) => {
      // Step 0: who is logged in, according to the page itself.
      let ident = { userId: "", username: "", source: "", keys: [] };
      try {
        ident = (await runInTab(tabId, readIdentity, [])) || ident;
      } catch (e) {
        warn("读取页面身份失败", e);
      }
      log("页面身份:", ident.userId
        ? `userId=${ident.userId} username=${ident.username} 来源=${ident.source}`
        : `未读到用户信息，storage 键: ${ident.keys.slice(0, 25).join(", ") || "(空)"}`);
      if (!ident.userId) {
        notes.push("没能从页面里读到用户 ID。若站点要求 New-Api-User 头，请在高级里手填用户 ID。");
      }

      // Every probe carries the user id, which some forks demand up front.
      const headers = buildHeaders(
        { accessToken: "", userId: ident.userId },
        { extraHeaders: {} },
        { json: false }
      );

      const probe = async (path) => {
        const url = join(origin, path);
        let raw;
        try {
          raw = await runInTab(tabId, pageFetch, [url, "GET", JSON.stringify(headers), "", timeoutMs]);
        } catch (e) {
          raw = { transportError: String(e?.message || e) };
        }
        const status = raw?.transportError ? raw.transportError : raw?.httpStatus;
        log(`GET ${path} ->`, status, snippet(raw?.bodyText, 200));
        probes.push({ path, status });
        return raw;
      };

      // Step 1: which user endpoint answers.
      let self = null;
      let selfPath = "";
      let authBlocked = false;
      for (const p of ["/api/user/self", "/api/user/info"]) {
        // eslint-disable-next-line no-await-in-loop
        const raw = await probe(p);
        const json = asJson(raw);
        const d = json?.data ?? json?.user;
        if (d && typeof d === "object" && (d.id !== undefined || d.username !== undefined)) {
          self = d;
          selfPath = p;
          break;
        }
        if (raw?.httpStatus === 401 || raw?.httpStatus === 403) {
          authBlocked = true;
          const msg = json?.message || json?.msg || "";
          probes[probes.length - 1].note = msg;
          log(`  ${p} 被拒绝:`, msg || `HTTP ${raw.httpStatus}`);
        }
      }

      if (!self) {
        // Fall back to the page's own identity: if localStorage says we are
        // logged in, the site is usable even though its API refused us.
        if (ident.userId) {
          notes.push(
            `接口拒绝了请求（${probes.map((p) => `${p.path} ${p.status}`).join("，")}），` +
              "但页面显示已登录，已按页面点击模式配置。"
          );
          groupEnd();
          return {
            ok: true,
            presetId: "dom-only",
            userId: ident.userId,
            username: ident.username,
            quota: null,
            selfPath: "/api/user/self",
            notes,
            probes,
          };
        }
        const detail = probes.map((p) => `${p.path} → ${p.status}${p.note ? ` (${p.note})` : ""}`).join("；");
        groupEnd();
        return {
          ok: false,
          error: authBlocked
            ? `站点接口返回未登录。请确认你在这个 Chrome 里已登录该站点。探测详情：${detail}`
            : `无法读取用户信息，可能不是 new-api 系站点。探测详情：${detail}`,
          notes,
          probes,
        };
      }

      const userId = String(self.id ?? self.user_id ?? self.userId ?? ident.userId ?? "");
      log("用户信息读取成功:", `id=${userId} username=${self.username ?? ""} quota=${self.quota ?? "?"}`);

      // Step 2: which check-in dialect. Status routes only, never the POST.
      const month = new Date().toISOString().slice(0, 7);
      for (const pid of DETECT_ORDER) {
        const preset = PRESETS[pid];
        if (!preset.statusPath) continue;
        const path = pid === "new-api" ? `${preset.statusPath}?month=${month}` : preset.statusPath;
        // eslint-disable-next-line no-await-in-loop
        const raw = await probe(path);
        if (statusLooksReal(pid, raw)) {
          const json = asJson(raw);
          log("识别为", pid);
          if (pid === "new-api" && json?.data?.enabled === false) {
            notes.push("站点存在签到接口，但管理员当前未启用签到功能");
          }
          if (json?.data?.checked_in_today || json?.data?.stats?.checked_in_today) {
            notes.push("接口显示今日已签到");
          }
          groupEnd();
          return {
            ok: true,
            presetId: pid,
            userId,
            username: self.username ?? self.name ?? "",
            quota: typeof self.quota === "number" ? self.quota : null,
            selfPath: pid === "voapi-v2" ? "/api/user/info" : selfPath,
            notes,
            probes,
          };
        }
      }

      log("没有匹配到已知签到接口，回退 dom-only");
      notes.push(
        "没有识别出已知的签到接口，已回退到「仅页面点击」。" +
          `探测结果：${probes.map((p) => `${p.path} ${p.status}`).join("，")}`
      );
      groupEnd();
      return {
        ok: true,
        presetId: "dom-only",
        userId,
        username: self.username ?? self.name ?? "",
        quota: typeof self.quota === "number" ? self.quota : null,
        selfPath,
        notes,
        probes,
      };
    });
  } catch (e) {
    warn("检测过程出错", e);
    groupEnd();
    return { ok: false, error: "检测过程出错：" + String(e?.message || e), notes, probes };
  }
}
