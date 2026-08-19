/**
 * Console logging for the service worker and pages.
 *
 * Deliberately always on: this extension is loaded unpacked, and when a site
 * refuses a check-in the only way to tell why is to see the actual requests.
 * Never log credential values — only whether one was present.
 */

const PREFIX = "[AutoSign]";

export function log(...args) {
  console.log(PREFIX, ...args);
}

export function warn(...args) {
  console.warn(PREFIX, ...args);
}

export function error(...args) {
  console.error(PREFIX, ...args);
}

/** Collapsible group, so a single check-in reads as one block. */
export function groupStart(label) {
  try {
    console.group(`${PREFIX} ${label}`);
  } catch {
    console.log(PREFIX, label);
  }
}

export function groupEnd() {
  try {
    console.groupEnd();
  } catch {
    /* no-op */
  }
}

/** Trim a response body for logging; these can be whole HTML pages. */
export function snippet(text, max = 300) {
  const s = String(text ?? "");
  return s.length > max ? s.slice(0, max) + `… (共 ${s.length} 字符)` : s;
}
