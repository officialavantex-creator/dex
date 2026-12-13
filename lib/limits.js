// Per-workspace limits. Schema: schema.sql (cv_rate, cv_rate_hit).
//
//   await checkRate(ctx)                 once per authenticated request (lib/handler.js does it; routes do not)
//   await assertBelow('channels', n)     before creating one more of `kind` (n = how many the workspace has now)
//   await spend('ytFetchPerDay', 3)      before a costly action; counts against the workspace's daily bucket
// All three run inside the workspace context (requireOrg) and throw LimitError, which the handler turns into
// JSON: { error: <code>, limit: <kind or bucket>, max: <number> } with the error's status.
//
// Everything is counted per WORKSPACE. A workspace cannot raise a cap by making more keys, and one workspace
// using up its numbers never touches another's (the counters are rows of a tenant table, the in-memory state
// lives in orgCache).
import crypto from 'node:crypto';
import { db, enc, TenantError } from './db.js';
import { requireOrg, orgCache, runAsSystem } from './tenant.js';
import { getOrg } from './orgs.js';

export class LimitError extends Error {
  /** retryAfterSec (429 only): seconds until the counter that refused starts again; the handler puts it into
   *  the JSON answer and the Retry-After header. */
  constructor(code, { status = 429, limit, max, retryAfterSec } = {}) {
    super(String(code));
    this.name = 'LimitError';
    this.code = String(code);
    this.status = status;
    this.limit = limit;
    this.max = max;
    if (retryAfterSec !== undefined) this.retryAfterSec = retryAfterSec;
  }
}

/** Defaults for a workspace whose cv_orgs.limits does not say otherwise. Kinds (count caps): channels, teams,
 *  keys, gmails, aiKeys, nexlevAccounts, financeEntries. Buckets: the names ending in PerDay (one UTC day) and
 *  apiPerMin (one minute). A bucket is always named in full, exactly as here. */
export const DEFAULT_LIMITS = {
  channels: 300,
  teams: 30,
  keys: 40,
  gmails: 3000,
  aiKeys: 10,
  nexlevAccounts: 3,
  financeEntries: 20000,
  ytFetchPerDay: 3000,
  reviewsPerDay: 10,
  titleChecksPerDay: 100,
  aiCallsPerDay: 60,
  // The assistant (lib/assistant.js): questions per PERSON (key) and per workspace, each UTC day.
  assistantPerDay: 40,
  assistantWorkspacePerDay: 200,
  apiPerMin: 240,
};

/** The most a workspace can be given, whatever cv_orgs.limits says (a typo in that column must not
 *  switch a cap off). A bigger number is cut down to this. */
export const MAX_LIMITS = {
  channels: 20000,
  teams: 500,
  keys: 2000,
  gmails: 200000,
  aiKeys: 100,
  nexlevAccounts: 50,
  financeEntries: 200000,
  ytFetchPerDay: 200000,
  reviewsPerDay: 1000,
  titleChecksPerDay: 20000,
  aiCallsPerDay: 20000,
  assistantPerDay: 2000,
  assistantWorkspacePerDay: 20000,
  apiPerMin: 3000,
};

/** The count caps (assertBelow) and the daily buckets (spend), by their name in DEFAULT_LIMITS. */
export const COUNT_KINDS = Object.freeze(Object.keys(DEFAULT_LIMITS).filter((k) => !/Per(Day|Min)$/.test(k)));
/** Daily limits that are counted per KEY (one person), not per workspace: spendPerKey(), never spend(). */
export const KEY_DAY_BUCKETS = Object.freeze(['assistantPerDay']);
export const DAY_BUCKETS = Object.freeze(Object.keys(DEFAULT_LIMITS).filter((k) => k.endsWith('PerDay') && !KEY_DAY_BUCKETS.includes(k)));

/** The limits of one workspace: DEFAULT_LIMITS overridden by the numbers in its cv_orgs.limits. Only known
 *  names, only whole numbers from 0 up to MAX_LIMITS; anything else keeps the default. */
export function limitsFor(org) {
  const out = { ...DEFAULT_LIMITS };
  const own = org && typeof org.limits === 'object' && org.limits && !Array.isArray(org.limits) ? org.limits : {};
  for (const k of Object.keys(DEFAULT_LIMITS)) {
    const v = own[k];
    if (v == null || typeof v === 'boolean' || v === '') continue;
    const n = Number(v);
    if (Number.isFinite(n) && n >= 0) out[k] = Math.min(Math.floor(n), MAX_LIMITS[k] ?? DEFAULT_LIMITS[k]); // a name without a ceiling cannot be raised
  }
  return out;
}

/* ---------- the counter in the database ---------- */

const MIN = 60000;
const DAY = 86400000;
const iso = (ms) => new Date(ms).toISOString();
/** Start of the UTC day / of the `size` ms window that holds `now`. */
export const dayStart = (now = Date.now()) => Math.floor(now / DAY) * DAY;
const winStart = (now, size) => Math.floor(now / size) * size;
/** Whole seconds until the `size` ms window that holds `now` ends (at least 1). */
const untilNext = (now, size) => Math.max(1, Math.ceil((winStart(now, size) + size - now) / 1000));

/** What cv_rate_hit answered -> a whole number, or null when it is not one. */
function asCount(v) {
  if (Array.isArray(v) && v.length === 1) v = v[0];
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    const vals = Object.values(v);
    v = vals.length === 1 ? vals[0] : null;
  }
  if (typeof v === 'string' && /^\d{1,10}$/.test(v)) v = Number(v);
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : null;
}

/**
 * Adds `n` (negative = give back) to the current workspace's counter `bucket` for the window starting at
 * `winMs`; -> the new count. One atomic statement in Postgres (cv_rate_hit), so two requests at the same
 * moment are both counted. Workspace context only: the function fills org_id from the request's workspace.
 *
 * -> the new count, or null when the function did not answer with a number. There is no second way to count:
 * a read followed by a write would not be atomic. The callers decide what null means (take: refuse; checkRate:
 * the in-memory layer alone).
 */
async function hit(bucket, winMs, n) {
  requireOrg();
  return asCount(await db.rpc('cv_rate_hit', { p_bucket: bucket, p_win: iso(winMs), p_n: n }));
}

/**
 * Takes `n` from a counter that may reach `max` in its window, or throws `error()`. Count first, check after:
 * the refused request gives its share back, so a caller at the cap cannot push the number up and a smaller
 * request still fits later. Two requests racing for the last unit: at most one gets it (both may be refused).
 * A database failure, or an answer that is not a number, is thrown on (fail closed): a costly action does not
 * run uncounted.
 */
async function take(bucket, winMs, n, max, error) {
  const after = await hit(bucket, winMs, n);
  if (after === null) throw new Error('limits: cv_rate_hit gave no count (schema.sql).');
  if (after <= max) return after;
  try {
    await hit(bucket, winMs, -n);
  } catch (e) {
    if (e instanceof TenantError) throw e;
    console.error('[limits] could not give back', bucket, e?.message);
  }
  throw error();
}

/* ---------- request rate (checkRate) ---------- */

// Three scopes, all inside one workspace, all from the workspace's apiPerMin (L):
//   key        L per minute      one person, one browser
//   address    L x 2 per minute  several people of one office share an address
//   workspace  L x 5 per minute  the ceiling: more keys or more addresses do not buy more requests
//
// Two layers, and why:
//   1. A token bucket in this instance's memory. It costs nothing, so every request passes it. It stops a
//      burst that lands on one warm instance (the usual case: a script, a stuck page reloading).
//   2. A counter in the database (cv_rate, one row per scope and minute). Only that one is shared by all
//      serverless instances, but a database round trip on EVERY request would slow the whole app down for
//      something that almost never refuses. So it is asked on every state-changing request (rare, and the
//      ones worth protecting) and on every 10th read of a key; the reads in between are added in that one call.
//   The price: reads spread over many instances can pass up to 9 uncounted requests per instance before the
//   shared counter notices. A workspace can therefore exceed apiPerMin for reads by a small factor for a few
//   seconds; it cannot do so for writes. If the counter cannot be reached the request is let through (layer 1
//   still holds): a rate limit must not take the app down with it. spend() and assertBelow() do not do that.
export const RATE_IP_FACTOR = 2;
export const RATE_ORG_FACTOR = 5;
export const RATE_FLUSH_EVERY = 10;
const RATE_MAX_ENTRIES = 5000; // per workspace and instance; idle ones are dropped past this
let warnedNoCounter = false; // one log line per instance, not one per request

const rateState = () => {
  const m = orgCache('rate');
  let s = m.get('s');
  if (!s) m.set('s', (s = { buckets: new Map(), pending: new Map(), blocked: new Map() }));
  return s;
};

const addrId = (ip) => `ip:${crypto.createHash('sha256').update(String(ip)).digest('base64url').slice(0, 16)}`;

function rateLimited(ctx, max, retrySec) {
  const sec = Math.max(1, Math.min(60, Math.ceil(retrySec)));
  try {
    // The handler's error mapper adds no headers of its own; one set here is merged into its answer.
    if (ctx?.res && !ctx.res.headersSent) ctx.res.setHeader('Retry-After', String(sec));
  } catch {}
  return new LimitError('rate_limited', { status: 429, limit: 'apiPerMin', max, retryAfterSec: sec });
}

/** Request rate of the current workspace (apiPerMin). ctx = the handler's route context (ctx.org, ctx.key).
 *  Throws LimitError('rate_limited', {status: 429, limit: 'apiPerMin', max}) and sets Retry-After (seconds). */
export async function checkRate(ctx) {
  const org = requireOrg();
  const now = Date.now();
  const L = limitsFor(ctx?.org && ctx.org.id === org ? ctx.org : await getOrg(org)).apiPerMin;
  const scopes = [['org', L * RATE_ORG_FACTOR]];
  if (ctx?.key?.id) scopes.unshift([`k:${ctx.key.id}`, L]);
  if (ctx?.ip) scopes.push([addrId(ctx.ip), L * RATE_IP_FACTOR]);
  const s = rateState();

  // A scope the shared counter found over its cap stays closed until its minute ends.
  for (const [id] of scopes) {
    const until = s.blocked.get(id);
    if (until === undefined) continue;
    if (until > now) throw rateLimited(ctx, L, (until - now) / 1000);
    s.blocked.delete(id);
  }

  // Layer 1: memory. Fill every bucket first, take from all only when all have a token (a refused request
  // must not drain the scopes that would have let it pass).
  let wait = 0;
  for (const [id, cap] of scopes) {
    let b = s.buckets.get(id);
    if (!b) s.buckets.set(id, (b = { t: cap, at: now }));
    b.t = Math.min(cap, b.t + (Math.max(0, now - b.at) * cap) / MIN);
    b.at = now;
    if (b.t < 1) {
      const w = cap > 0 ? ((1 - b.t) * MIN) / cap / 1000 : 60;
      if (w > wait) wait = w;
    }
  }
  if (wait > 0) throw rateLimited(ctx, L, wait);
  for (const [id] of scopes) s.buckets.get(id).t -= 1;
  if (s.buckets.size > RATE_MAX_ENTRIES) {
    for (const [id, b] of s.buckets) if (now - b.at > 2 * MIN) s.buckets.delete(id);
  }

  // Layer 2: the shared counter.
  const win = winStart(now, MIN);
  for (const [id] of scopes) {
    const p = s.pending.get(id);
    if (p && p.win === win) p.n += 1;
    else s.pending.set(id, { win, n: 1 });
  }
  const method = String(ctx?.method || 'GET').toUpperCase();
  const write = method !== 'GET' && method !== 'HEAD';
  if (!write && s.pending.get(scopes[0][0]).n < RATE_FLUSH_EVERY) return;
  const sent = scopes.map(([id]) => s.pending.get(id).n);
  for (const [id] of scopes) s.pending.get(id).n = 0;
  let counts;
  try {
    counts = await Promise.all(scopes.map(([id], i) => hit(`m:${id}`, win, sent[i])));
  } catch (e) {
    if (e instanceof TenantError) throw e;
    console.error('[limits] rate counter not reachable, request let through:', e?.message);
    return;
  }
  if (counts.includes(null)) {
    // cv_rate_hit answered, but not with a number: this deployment's counter is not usable. Layer 1 still holds.
    if (!warnedNoCounter) console.error('[limits] cv_rate_hit gave no count: the request rate is limited per instance only (schema.sql).');
    warnedNoCounter = true;
    return;
  }
  if (s.pending.size > RATE_MAX_ENTRIES) {
    for (const [id, p] of s.pending) if (p.win !== win) s.pending.delete(id);
  }
  if (s.blocked.size > RATE_MAX_ENTRIES) {
    for (const [id, until] of s.blocked) if (until <= now) s.blocked.delete(id);
  }
  let over = false;
  scopes.forEach(([id, cap], i) => {
    if (counts[i] > cap) {
      s.blocked.set(id, win + MIN);
      over = true;
    }
  });
  if (over) throw rateLimited(ctx, L, (win + MIN - now) / 1000);
}

/* ---------- count caps and daily buckets ---------- */

async function ownLimits() {
  return limitsFor(await getOrg(requireOrg()));
}

/** Throws LimitError('limit_reached', {status: 409, limit: kind, max}) when currentCount >= the cap of `kind`. */
export async function assertBelow(kind, currentCount) {
  requireOrg();
  if (!COUNT_KINDS.includes(kind)) throw new Error(`limits: unknown kind "${String(kind).slice(0, 40)}"`);
  const n = currentCount;
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) throw new Error('limits: assertBelow needs the current count.');
  const max = (await ownLimits())[kind];
  if (n >= max) throw new LimitError('limit_reached', { status: 409, limit: kind, max });
}

/** Takes `n` from the current workspace's bucket for today (UTC); throws LimitError('limit_reached', {limit:
 *  bucket, max}) when it does not fit. `bucket` is one of DAY_BUCKETS, by its full name: ytFetchPerDay,
 *  reviewsPerDay, titleChecksPerDay, aiCallsPerDay. Anything else is a plain Error (a typo is never "allowed"). */
export async function spend(bucket, n = 1) {
  requireOrg();
  const key = typeof bucket === 'string' ? bucket : '';
  if (!DAY_BUCKETS.includes(key)) throw new Error(`limits: unknown bucket "${String(bucket).slice(0, 40)}"`);
  const amount = n;
  if (typeof amount !== 'number' || !Number.isInteger(amount) || amount < 1 || amount > 100000) throw new Error('limits: spend needs a whole number from 1.');
  const max = (await ownLimits())[key];
  const now = Date.now();
  await take(`d:${key}`, dayStart(now), amount, max, () => new LimitError('limit_reached', { status: 429, limit: key, max, retryAfterSec: untilNext(now, DAY) }));
}

const KEY_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const keyBucket = (bucket, keyId) => {
  if (!KEY_DAY_BUCKETS.includes(bucket)) throw new Error(`limits: unknown per-key bucket "${String(bucket).slice(0, 40)}"`);
  if (typeof keyId !== 'string' || !KEY_ID_RE.test(keyId)) throw new Error('limits: a per-key bucket needs the key id.');
  return `d:${bucket}:${keyId.toLowerCase()}`;
};

/** Takes 1 from the daily bucket of ONE key of the current workspace (KEY_DAY_BUCKETS: assistantPerDay); the cap
 *  is the workspace's limit of that name. Throws LimitError('limit_reached', {limit: bucket, max}) like spend().
 *  -> the key's count for today after this one. */
export async function spendPerKey(bucket, keyId) {
  requireOrg();
  const name = keyBucket(bucket, keyId);
  const max = (await ownLimits())[bucket];
  const now = Date.now();
  return take(name, dayStart(now), 1, max, () => new LimitError('limit_reached', { status: 429, limit: bucket, max, retryAfterSec: untilNext(now, DAY) }));
}

/** How much of a per-key daily bucket the key has used today, and its cap. -> { used, max } */
export async function usedPerKey(bucket, keyId, now = Date.now()) {
  requireOrg();
  const name = keyBucket(bucket, keyId);
  const [row, own] = await Promise.all([db.one('cv_rate', `select=n&bucket=eq.${enc(name)}&win=eq.${enc(iso(dayStart(now)))}`), ownLimits()]);
  return { used: Number(row?.n) || 0, max: own[bucket] };
}

/** Gives one unit of today's bucket back (a request that a LATER cap refused must not stay counted in the
 *  earlier ones). `bucket` = a DAY_BUCKETS name, or a KEY_DAY_BUCKETS name with keyId. Never throws for a
 *  database failure (the count then stays one too high, which is the safe side). */
export async function giveBack(bucket, { keyId = null, now = Date.now() } = {}) {
  requireOrg();
  const name = keyId ? keyBucket(bucket, keyId) : DAY_BUCKETS.includes(bucket) ? `d:${bucket}` : null;
  if (!name) throw new Error(`limits: unknown bucket "${String(bucket).slice(0, 40)}"`);
  try {
    await hit(name, dayStart(now), -1);
  } catch (e) {
    if (e instanceof TenantError) throw e;
    console.error('[limits] could not give back', bucket, e?.message);
  }
}

/**
 * A counter with a fixed cap that is not one of the workspace's own limits (lib/lifecycle.js: exports per day,
 * wrong passwords per 10 minutes). Same rules as spend(). `windowMs` = DAY or a number of whole minutes.
 */
export async function spendFixed(name, max, { n = 1, windowMs = DAY, code = 'limit_reached', now = Date.now() } = {}) {
  requireOrg();
  if (!/^[a-zA-Z0-9:_-]{1,80}$/.test(String(name))) throw new Error('limits: bad counter name.');
  const daily = windowMs >= DAY;
  const size = daily ? DAY : Math.max(MIN, Math.floor(windowMs / MIN) * MIN);
  return take(`${daily ? 'd' : 'm'}:${name}`, winStart(now, size), n, max, () => new LimitError(code, { status: 429, limit: name, max, retryAfterSec: untilNext(now, size) }));
}

/** Wrong passwords a signed-in key may type on "type your password again" checks (change password, new
 *  recovery code, transfer ownership, export, close the workspace, retention, weaker security settings, reveal
 *  with askKeyBeforeReveal): 5 in 10 minutes, 20 in a day, ONE counter per key for all of them together. */
export const PW_TRIES = Object.freeze({ short: 5, shortMs: 10 * MIN, day: 20 });

/**
 * Reserves one password try of the key BEFORE the password is checked (workspace context). The count is the
 * atomic cv_rate_hit, so of N guesses sent at the same moment at most PW_TRIES.short are ever checked.
 * Over the limit: LimitError 429 `code` (limit 'passwordTries'), and the password is not looked at.
 * -> release(): gives the try back. Call it for a CORRECT password only; a wrong one stays counted.
 */
export async function reservePasswordTry(keyId, code = 'too_many_attempts') {
  requireOrg();
  const counter = `pw:${keyId}`;
  const now = Date.now();
  const refuse = (size, max) => () => new LimitError(code, { status: 429, limit: 'passwordTries', max, retryAfterSec: untilNext(now, size) });
  await take(`m:${counter}`, winStart(now, PW_TRIES.shortMs), 1, PW_TRIES.short, refuse(PW_TRIES.shortMs, PW_TRIES.short));
  await take(`d:${counter}`, dayStart(now), 1, PW_TRIES.day, refuse(DAY, PW_TRIES.day));
  return async () => {
    for (const [bucket, win] of [[`m:${counter}`, winStart(now, PW_TRIES.shortMs)], [`d:${counter}`, dayStart(now)]]) {
      try {
        await hit(bucket, win, -1);
      } catch (e) {
        if (e instanceof TenantError) throw e;
        console.error('[limits] password try not given back:', e?.message);
      }
    }
  };
}

/** How much of a fixed counter is used in its current window (reads only). */
export async function usedFixed(name, { windowMs = DAY, now = Date.now() } = {}) {
  requireOrg();
  const daily = windowMs >= DAY;
  const size = daily ? DAY : Math.max(MIN, Math.floor(windowMs / MIN) * MIN);
  const row = await db.one('cv_rate', `select=n&bucket=eq.${enc(`${daily ? 'd' : 'm'}:${name}`)}&win=eq.${enc(iso(winStart(now, size)))}`);
  return Number(row?.n) || 0;
}

/* ---------- usage (Settings, "Usage" card) ---------- */

// What each count cap is compared with on the card: every row the workspace holds (keys: the ones not revoked,
// finance entries: the ones not deleted). The same filters the callers of assertBelow count with.
const COUNT_SOURCES = {
  channels: ['cv_channels', ''],
  teams: ['cv_teams', ''],
  keys: ['cv_keys', 'revoked_at=is.null'],
  gmails: ['cv_gmails', ''],
  aiKeys: ['cv_ai_keys', ''],
  nexlevAccounts: ['cv_nexlev_accounts', ''],
  financeEntries: ['cv_finance_entries', 'deleted_at=is.null'],
};

/** Current use against the limits of the current workspace. Numbers only. */
export async function usage(now = Date.now()) {
  const orgId = requireOrg();
  const org = await getOrg(orgId);
  const limits = limitsFor(org);
  const day = dayStart(now);
  const [counted, spent] = await Promise.all([
    Promise.all(COUNT_KINDS.map((k) => (COUNT_SOURCES[k] ? db.count(...COUNT_SOURCES[k]) : null))), // null: a kind this card cannot count itself
    db.select('cv_rate', `select=bucket,n&win=eq.${enc(iso(day))}&bucket=like.${enc('d:*')}`),
  ]);
  const byBucket = new Map(spent.map((r) => [r.bucket, Number(r.n) || 0]));
  const row = (used, max) => ({ used, max, left: Math.max(0, max - used) });
  return {
    plan: org?.plan || null,
    day: iso(day).slice(0, 10),
    resetsAt: iso(day + DAY),
    counts: Object.fromEntries(COUNT_KINDS.map((k, i) => [k, counted[i] === null ? { used: null, max: limits[k], left: null } : row(counted[i], limits[k])])),
    today: Object.fromEntries(DAY_BUCKETS.map((k) => [k, row(byBucket.get(`d:${k}`) || 0, limits[k])])),
    perMinute: { apiPerMin: limits.apiPerMin, perAddress: limits.apiPerMin * RATE_IP_FACTOR, workspace: limits.apiPerMin * RATE_ORG_FACTOR },
    limits,
  };
}

/** GET /api/limits (admin): the body of the Settings "Usage" card. -> true when answered, else false. */
export async function limitsRoute(ctx) {
  if (!(ctx?.method === 'GET' && ctx.path === '/api/limits')) return false;
  if (!ctx.isAdmin) return ctx.send(403, { error: 'forbidden' });
  return ctx.send(200, await usage());
}

/* ---------- housekeeping ---------- */

/**
 * Deletes counters nobody reads any more: every row older than 2 days, and the short-window rows ('m:')
 * older than an hour. Safe to call from any cron, as often as wanted: it sets its own context, touches only
 * cv_rate, and never throws. -> { ok, removed } | { ok: false, error }
 */
export async function purgeRate(now = Date.now()) {
  try {
    // SYSTEM: housekeeping over every workspace's counters (numbers only, no customer content)
    return await runAsSystem(async () => {
      const old = await db.remove('cv_rate', `win=lt.${enc(iso(now - 2 * DAY))}&select=win`);
      const short = await db.remove('cv_rate', `bucket=like.${enc('m:*')}&win=lt.${enc(iso(now - 60 * MIN))}&select=win`);
      return { ok: true, removed: old.length + short.length };
    });
  } catch (e) {
    console.error('[limits] purgeRate failed:', e?.message);
    console.error('[limits] purgeRate failed:', e?.message);
    return { ok: false, error: 'failed' }; // the detail stays in the server log
  }
}
