/**
 * Serializes read-modify-write sequences against chrome.storage.
 *
 * chrome.storage has no transactions. A run-all with concurrency > 1 has several
 * tasks doing get -> mutate -> set on the same key at once, and without a lock
 * the last writer wins: one site's check-in result silently overwrites another's.
 */

const chains = new Map();

export function withLock(key, fn) {
  const prev = chains.get(key) || Promise.resolve();
  const run = prev.then(fn, fn);
  // Keep the chain alive past a rejection, and drop it once idle.
  const settled = run.then(
    () => undefined,
    () => undefined
  );
  chains.set(key, settled);
  settled.then(() => {
    if (chains.get(key) === settled) chains.delete(key);
  });
  return run;
}
