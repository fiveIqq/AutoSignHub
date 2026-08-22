/**
 * A DOM small enough to run the real clickCheckin() and classifyChallenge()
 * against: a mini selector engine over a flat element list, plus
 * getComputedStyle, getBoundingClientRect, getElementById and document.title.
 */

class El {
  constructor(spec) {
    this.tag = (spec.tag || "button").toLowerCase();
    this.innerText = spec.text ?? "";
    this.textContent = spec.text ?? "";
    this.className = spec.className || "";
    this.id = spec.id || "";
    this.disabled = !!spec.disabled;
    this.value = spec.value ?? "";
    this.src = spec.src || "";
    this.name = spec.name || "";
    this.type = spec.type || "";
    this.attrs = { ...(spec.attrs || {}) };
    if (spec.src) this.attrs.src = spec.src;
    if (spec.name) this.attrs.name = spec.name;
    if (spec.type) this.attrs.type = spec.type;
    this.hidden = !!spec.hidden;
    this.isConnected = spec.connected !== false;
    this.clicks = 0;
    this.onClick = spec.onClick || null;
    // Zero-sized means "present but invisible", which is how an invisible
    // Turnstile widget appears.
    this.width = spec.hidden ? 0 : spec.width ?? 80;
    this.height = spec.hidden ? 0 : spec.height ?? 32;
    // Nested children, so scoped queries inside a dialog can be modelled.
    this.kids = (spec.children || []).map((c) => new El(c));
  }
  getAttribute(name) {
    if (name === "src") return this.src || null;
    if (name === "name") return this.name || null;
    return this.attrs[name] ?? null;
  }
  getBoundingClientRect() {
    return { width: this.width, height: this.height, top: 0, left: 0 };
  }
  click() {
    this.clicks++;
    if (this.onClick) this.onClick(this);
  }
  /** Scoped query over this element's own descendants. */
  querySelectorAll(selector) {
    const parts = selector.split(",").map((s) => s.trim()).filter(Boolean);
    const out = [];
    const walk = (el) => {
      for (const kid of el.kids) {
        if (parts.some((p) => matchSimple(kid, p)) && !out.includes(kid)) out.push(kid);
        walk(kid);
      }
    };
    walk(this);
    return out;
  }
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }
}

/** Match one simple compound selector (no combinators) against an element. */
function matchSimple(el, sel) {
  let s = sel.trim();
  if (!s) return false;

  // Leading tag name.
  const tagM = s.match(/^([a-z][a-z0-9]*)/i);
  if (tagM) {
    if (el.tag !== tagM[1].toLowerCase()) return false;
    s = s.slice(tagM[1].length);
  }

  // Then any run of #id, .class, [attr...] parts.
  const partRe = /(#[\w-]+)|(\.[\w-]+)|(\[[^\]]+\])/g;
  let consumed = 0;
  let m;
  while ((m = partRe.exec(s)) !== null) {
    consumed += m[0].length;
    if (m[1]) {
      if (el.id !== m[1].slice(1)) return false;
    } else if (m[2]) {
      if (!String(el.className).split(/\s+/).includes(m[2].slice(1))) return false;
    } else if (m[3]) {
      const inner = m[3].slice(1, -1);
      // name, name=value, name*=value, with optional quotes and an i flag.
      const am = inner.match(/^([\w-]+)\s*(?:([*^$~|]?=)\s*(['"]?)(.*?)\3\s*(i)?)?$/);
      if (!am) return false;
      const [, attr, op, , wantRaw, iflag] = am;
      const have = el.getAttribute(attr);
      if (have === null || have === undefined) return false;
      if (!op) continue; // presence only
      const hv = iflag ? String(have).toLowerCase() : String(have);
      const wv = iflag ? String(wantRaw).toLowerCase() : String(wantRaw);
      if (op === "=" && hv !== wv) return false;
      if (op === "*=" && !hv.includes(wv)) return false;
      if (op === "^=" && !hv.startsWith(wv)) return false;
      if (op === "$=" && !hv.endsWith(wv)) return false;
    }
  }
  // Anything left over is a selector feature the stub does not model.
  return consumed === s.length;
}

/**
 * makeDocument({ elements, buttons, toasts, turnstile, title })
 *
 * `buttons` is sugar for clickable elements. `elements` takes arbitrary specs
 * (iframes, inputs, divs). `turnstile: true` adds a visible interactive
 * Turnstile iframe, matching the reported real-world case.
 */
export function makeDocument({
  elements = [],
  buttons = [],
  toasts = [],
  turnstile = false,
  title = "",
} = {}) {
  const specs = [...buttons.map((b) => ({ ...b, tag: b.tag || "button" })), ...elements];
  if (turnstile) {
    specs.push({
      tag: "iframe",
      src: "https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/turnstile/if/ov2/av0/0/abc",
      width: 300,
      height: 65,
    });
    specs.push({ tag: "input", name: "cf-turnstile-response", value: "", width: 0, height: 0 });
  }

  const els = specs.map((s) => new El(s));
  // Descendants must also be reachable from document-level queries.
  const flatten = (list) => {
    const out = [];
    for (const e of list) {
      out.push(e);
      out.push(...flatten(e.kids));
    }
    return out;
  };
  const allEls = flatten(els);
  const live = { toasts: [...toasts] };

  const doc = {
    title,
    querySelectorAll(selector) {
      // Toast containers are synthesised on demand so a click can create one.
      if (/toast|message-notice|ant-message|Toastify|role='alert'|el-message|notification/i.test(selector)) {
        return live.toasts.map(
          (t) => new El({ tag: "div", text: t, className: "semi-toast-content" })
        );
      }
      const parts = selector.split(",").map((s) => s.trim()).filter(Boolean);
      const out = [];
      for (const el of allEls) {
        if (parts.some((p) => matchSimple(el, p)) && !out.includes(el)) out.push(el);
      }
      return out;
    },
    querySelector(selector) {
      return doc.querySelectorAll(selector)[0] || null;
    },
    getElementById(id) {
      return allEls.find((e) => e.id === id) || null;
    },
  };

  globalThis.document = doc;
  globalThis.getComputedStyle = (el) => ({
    visibility: el.hidden ? "hidden" : "visible",
    display: el.hidden ? "none" : "block",
    opacity: el.hidden ? "0" : "1",
  });

  return {
    els,
    live,
    /** Simulate the user clearing the challenge. */
    solveChallenge(name = "cf-turnstile-response", token = "x".repeat(40)) {
      const f = els.find((e) => e.name === name);
      if (f) f.value = token;
      return !!f;
    },
    addToast(text) {
      live.toasts.push(text);
    },
  };
}

export function resetDom() {
  delete globalThis.document;
  delete globalThis.getComputedStyle;
}

/** Install a localStorage/sessionStorage pair for readIdentity() to scan. */
export function makeStorage(localEntries = {}, sessionEntries = null) {
  const mk = (entries) => {
    const map = new Map(
      Object.entries(entries).map(([k, v]) => [k, typeof v === "string" ? v : JSON.stringify(v)])
    );
    const api = {
      getItem: (k) => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => map.set(k, String(v)),
      removeItem: (k) => map.delete(k),
      get length() {
        return map.size;
      },
    };
    // readIdentity uses Object.keys(store), so keys must be own properties.
    for (const k of map.keys()) {
      Object.defineProperty(api, k, { value: map.get(k), enumerable: true, configurable: true });
    }
    return api;
  };
  globalThis.localStorage = mk(localEntries);
  if (sessionEntries) globalThis.sessionStorage = mk(sessionEntries);
  else delete globalThis.sessionStorage;
}

export function resetStorage() {
  delete globalThis.localStorage;
  delete globalThis.sessionStorage;
}
