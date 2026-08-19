/** Ring-buffer check-in log, newest first. */

import { withLock } from "./mutex.js";

const KEY = "logs";
const MAX = 200;

export async function getLogs() {
  const got = await chrome.storage.local.get(KEY);
  return Array.isArray(got[KEY]) ? got[KEY] : [];
}

export async function addLog(entry) {
  // Locked: parallel sites finishing at once would otherwise clobber each other.
  await withLock(KEY, async () => {
    const logs = await getLogs();
    logs.unshift({ at: Date.now(), ...entry });
    if (logs.length > MAX) logs.length = MAX;
    await chrome.storage.local.set({ [KEY]: logs });
  });
}

export async function clearLogs() {
  await chrome.storage.local.set({ [KEY]: [] });
}
