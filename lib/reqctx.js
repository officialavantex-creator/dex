// Per-request scratch state: a database round-trip counter (for Server-Timing and the regression test) and a
// memo for rows one request would otherwise read twice. It lives in its own AsyncLocalStorage, separate from
// the workspace context of lib/tenant.js: it decides nothing about tenancy and dies with the request.
// The memo is NOT a cache: nothing in it outlives the request that filled it, so it holds no customer data
// between requests (SECURITY.md rule 2 is about module-level state; this is not one).
import { AsyncLocalStorage } from 'node:async_hooks';
import { currentOrg, isSystem } from './tenant.js';

const als = new AsyncLocalStorage();

/** Run `fn` as one request. -> what fn returns. */
export function runRequest(fn) {
  return als.run({ t0: performance.now(), db: 0, memo: new Map(), memoOn: false }, fn);
}

/** Turn the memo on for the rest of this request. lib/handler.js does it for authenticated GET / HEAD requests
 *  only: they change nothing, so a row read at the start of the request is still right at its end. A request
 *  that writes (and every cron) reads fresh each time. */
export function enableMemo() {
  const s = als.getStore();
  if (s) s.memoOn = true;
}

/** One database round trip was started (lib/db.js request(); the in-memory test database calls it too). */
export function countDb() {
  const s = als.getStore();
  if (s) s.db += 1;
}

/** -> { ms, db } of the current request, or null outside one. */
export function requestStats() {
  const s = als.getStore();
  return s ? { ms: performance.now() - s.t0, db: s.db } : null;
}

/**
 * The value of `load()` once per request and context: a second call with the same `name` in the same request
 * AND the same workspace (or system mode) gets the first call's promise. Outside a request, and in a request
 * whose memo is not on (enableMemo), it just calls load().
 * The context is part of the key, so a value read as one workspace can never answer for another one.
 * A failed load is forgotten (the next caller tries again).
 */
export function memo(name, load) {
  const s = als.getStore();
  if (!s || !s.memoOn) return load();
  const k = `${isSystem() ? 'system' : currentOrg() || 'none'}|${name}`;
  if (s.memo.has(k)) return s.memo.get(k);
  const p = Promise.resolve().then(load);
  s.memo.set(k, p);
  p.catch(() => s.memo.delete(k));
  return p;
}

/** Forget memoized values of the current request (after a write to what they hold). No name = all. */
export function forget(name = null) {
  const s = als.getStore();
  if (!s) return;
  if (!name) return s.memo.clear();
  for (const k of [...s.memo.keys()]) if (k.endsWith(`|${name}`)) s.memo.delete(k);
}
