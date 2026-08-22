/** Background-tab lifecycle for in-page and DOM modes. */

// Tab work is serialized process-wide. Without this, a run-all over eight sites
// would open eight tabs at once, which is both hostile to the user and prone to
// tripping rate limits.
let tabQueue = Promise.resolve();

function serialize(task) {
  const run = tabQueue.then(task, task);
  // Keep the chain alive even if this task rejects.
  tabQueue = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

/** Resolve once the tab finishes loading, or on timeout (SPAs often never idle). */
function waitForLoad(tabId, timeoutMs) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      chrome.tabs.onUpdated.removeListener(onUpdated);
      clearTimeout(timer);
      resolve(ok);
    };
    const onUpdated = (id, info) => {
      if (id === tabId && info.status === "complete") finish(true);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    chrome.tabs.onUpdated.addListener(onUpdated);
    // It may already be complete before the listener attached.
    chrome.tabs.get(tabId).then(
      (t) => {
        if (t && t.status === "complete") finish(true);
      },
      () => finish(false)
    );
  });
}

/**
 * Open `url` in a background tab, hand the tabId to `work`, then clean up.
 * `work` may call promote() to bring the tab forward (used when a captcha
 * needs the user), which suppresses the automatic close.
 */
export function withTab(url, opts, work) {
  return serialize(() => withTabNow(url, opts, work));
}

async function withTabNow(url, { timeoutMs = 20000, settleMs = 1200 }, work) {
  let tab;
  let keepOpen = false;
  try {
    tab = await chrome.tabs.create({ url, active: false });
  } catch (e) {
    throw new Error("无法打开标签页: " + String(e?.message || e));
  }
  try {
    await waitForLoad(tab.id, timeoutMs);
    // SPA shells report "complete" before the app mounts.
    await new Promise((r) => setTimeout(r, settleMs));
    const promote = async () => {
      keepOpen = true;
      try {
        await chrome.tabs.update(tab.id, { active: true });
        await chrome.windows.update(tab.windowId, { focused: true });
      } catch {
        /* window may be gone */
      }
    };
    // Undo a promote(): used after the user clears a captcha and the check-in
    // completes, so a solved tab does not linger.
    const release = () => {
      keepOpen = false;
    };
    return await work(tab.id, promote, release);
  } finally {
    if (!keepOpen) {
      try {
        await chrome.tabs.remove(tab.id);
      } catch {
        /* already closed by the user */
      }
    }
  }
}

/** Run one of the dom-sign functions inside the tab and return its value. */
export async function runInTab(tabId, func, args) {
  const [res] = await chrome.scripting.executeScript({
    target: { tabId },
    func,
    args,
    world: "ISOLATED",
  });
  return res?.result;
}

export function originPattern(origin) {
  return origin.replace(/\/+$/, "") + "/*";
}

export async function hasPermission(origin) {
  try {
    return await chrome.permissions.contains({ origins: [originPattern(origin)] });
  } catch {
    return false;
  }
}
