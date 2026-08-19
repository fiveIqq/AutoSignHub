/**
 * Minimal fake of the extension APIs the core modules touch, plus a routable
 * fetch. Enough to drive signer.js and detector.js end to end under node.
 */

export function installChrome({ grantedOrigins = [], workerCookiesWork = true } = {}) {
  const store = {};
  const listeners = { message: [], alarm: [] };
  const state = {
    tabs: new Map(),
    nextTabId: 1,
    createdTabs: [],
    removedTabs: [],
    activatedTabs: [],
    alarms: new Map(),
    notifications: [],
    granted: new Set(grantedOrigins),
    // True while an injected function runs, so the fetch router can tell
    // page-context requests from worker requests.
    inPage: false,
    requests: [],
    workerCookiesWork,
  };

  const chrome = {
    runtime: {
      id: "test-extension",
      getURL: (p) => "chrome-extension://test/" + p,
      lastError: null,
      sendMessage: async (msg) => {
        for (const l of listeners.message) l(msg, {}, () => {});
        return undefined;
      },
      onMessage: { addListener: (fn) => listeners.message.push(fn) },
      onInstalled: { addListener: () => {} },
      onStartup: { addListener: () => {} },
      openOptionsPage: () => {},
      getPlatformInfo: async () => {
        state.keepAlivePokes = (state.keepAlivePokes || 0) + 1;
        return { os: "win", arch: "x86-64" };
      },
    },
    storage: {
      local: {
        async get(key) {
          if (key === null || key === undefined) return { ...store };
          if (typeof key === "string") return key in store ? { [key]: store[key] } : {};
          const out = {};
          for (const k of Array.isArray(key) ? key : Object.keys(key)) {
            if (k in store) out[k] = store[k];
          }
          return out;
        },
        async set(obj) {
          Object.assign(store, structuredClone(obj));
        },
        async remove(k) {
          delete store[k];
        },
        async clear() {
          for (const k of Object.keys(store)) delete store[k];
        },
      },
    },
    permissions: {
      async contains({ origins }) {
        return origins.every((o) => state.granted.has(o));
      },
      async request({ origins }) {
        for (const o of origins) state.granted.add(o);
        return true;
      },
    },
    alarms: {
      async create(name, info) {
        state.alarms.set(name, { name, scheduledTime: info.when, periodInMinutes: info.periodInMinutes });
      },
      async clear(name) {
        return state.alarms.delete(name);
      },
      async get(name) {
        return state.alarms.get(name);
      },
      onAlarm: { addListener: (fn) => listeners.alarm.push(fn) },
    },
    notifications: {
      async create(opts) {
        state.notifications.push(opts);
        return "n" + state.notifications.length;
      },
    },
    tabs: {
      async create({ url, active }) {
        const id = state.nextTabId++;
        const tab = { id, url, active, status: "complete", windowId: 1 };
        state.tabs.set(id, tab);
        state.createdTabs.push({ id, url });
        return tab;
      },
      async get(id) {
        const t = state.tabs.get(id);
        if (!t) throw new Error("no such tab");
        return t;
      },
      async update(id, props) {
        const t = state.tabs.get(id);
        if (!t) throw new Error("no such tab");
        Object.assign(t, props);
        if (props.active) state.activatedTabs.push(id);
        return t;
      },
      async remove(id) {
        if (!state.tabs.has(id)) throw new Error("no such tab");
        state.tabs.delete(id);
        state.removedTabs.push(id);
      },
      onUpdated: { addListener: () => {}, removeListener: () => {} },
    },
    windows: {
      async update() {
        return {};
      },
    },
    scripting: {
      async executeScript({ func, args }) {
        // Invoke the real injected function. It reads globalThis.document /
        // globalThis.fetch, which the stubs provide. inPage tells the fetch
        // router that this request carries the page's own cookies.
        state.inPage = true;
        try {
          return [{ result: await func(...args) }];
        } finally {
          state.inPage = false;
        }
      },
    },
  };

  globalThis.chrome = chrome;
  return { chrome, state, store, listeners };
}

/** Install a global fetch that answers from a route table. */
export function installFetch(state, router) {
  state.requests = [];
  globalThis.fetch = async (url, opts = {}) => {
    const req = {
      url: String(url),
      method: (opts.method || "GET").toUpperCase(),
      headers: opts.headers || {},
      body: opts.body,
      credentials: opts.credentials,
      inPage: !!state.inPage,
      workerCookiesWork: state.workerCookiesWork,
    };
    state.requests.push(req);
    const res = await router(req);
    if (res && res.throw) throw new Error(res.throw);
    return {
      ok: (res.status || 200) >= 200 && (res.status || 200) < 300,
      status: res.status || 200,
      text: async () => (typeof res.body === "string" ? res.body : JSON.stringify(res.body ?? {})),
    };
  };
}
