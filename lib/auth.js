// Keys, sessions (signed cookie), DB-based lockout, scope + permission checks.
// Tenancy (SECURITY.md): a session cookie names a cv_sessions row; that row and its key say which workspace
// the request belongs to. Looking them up is one of the few system-mode reads; everything after it runs inside
// runAsOrg(key.org_id) (lib/handler.js).
import { db as realDb, enc } from './db.js';
import { hashKey, hmac, safeEqual } from './crypto.js';
import { runAsSystem, currentOrg, TenantError } from './tenant.js';
import { HttpError } from './http-error.js';
import { ORG_EMBED, primeOrg } from './orgs.js';

export const COOKIE = 'cv_s';
// Sign in once a week, not every 12 h.
export const SESSION_TTL_SEC = 7 * 24 * 3600;
export const LOCK_WINDOW_MS = 10 * 60 * 1000;
export const PERMS = ['reveal', 'copy2fa', 'add', 'edit', 'delete'];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (s) => UUID_RE.test(String(s || ''));

/* ---------- cookie ---------- */

/** '<sessionId>.<expEpoch>.<hmac>' (sessionId = cv_sessions.id). */
export function signCookie(sid, expEpoch, secret = process.env.SESSION_SECRET) {
  if (!secret) throw new Error('SESSION_SECRET missing.');
  const payload = `${sid}.${expEpoch}`;
  return `${payload}.${hmac(payload, secret)}`;
}

/** -> {sid, exp} or null (bad format, bad signature, expired). */
export function verifyCookie(value, now = Date.now(), secret = process.env.SESSION_SECRET) {
  if (!value || !secret) return null;
  const parts = String(value).split('.');
  if (parts.length !== 3) return null;
  const [sid, expStr, sig] = parts;
  if (!isUuid(sid) || !/^\d{1,12}$/.test(expStr)) return null;
  if (!safeEqual(sig, hmac(`${sid}.${expStr}`, secret))) return null;
  const exp = Number(expStr);
  if (exp * 1000 <= now) return null;
  return { sid, exp };
}

export function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i < 1) continue;
    const k = part.slice(0, i).trim();
    let v = part.slice(i + 1).trim();
    try {
      v = decodeURIComponent(v);
    } catch {}
    out[k] = v;
  }
  return out;
}

/** Proxy headers (x-forwarded-*, x-vercel-*) are only trusted on Vercel, whose edge overwrites them. */
export const behindTrustedProxy = () => Boolean(process.env.VERCEL);

const LOCAL_HOST = /^(localhost|127\.0\.0\.1)(:\d{1,5})?$/;
/**
 * The app's public origin, used to build OAuth redirect URIs. APP_ORIGIN (env) when set; without it only a
 * local development host is accepted. A request's Host header is never trusted for a public origin (it would
 * let a caller choose where an OAuth redirect points). -> 'https://app.example.com' | null
 */
export function appOrigin(req, env = process.env) {
  if (env.APP_ORIGIN) {
    const origin = String(env.APP_ORIGIN).trim().replace(/\/+$/, '').toLowerCase();
    return /^https:\/\/[a-z0-9.-]+(:\d{1,5})?$/.test(origin) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d{1,5})?$/.test(origin) ? origin : null;
  }
  const host = String(req?.headers?.host || '').split(',')[0].trim().toLowerCase();
  if (!LOCAL_HOST.test(host) || behindTrustedProxy()) return null;
  return `http://${host}`;
}

export function isHttps(req) {
  if (req.socket?.encrypted) return true;
  if (!behindTrustedProxy()) return false;
  const proto = String(req.headers?.['x-forwarded-proto'] || '')
    .split(',')
    .pop()
    .trim()
    .toLowerCase();
  return proto === 'https';
}

export function sessionCookie(req, value, maxAgeSec = SESSION_TTL_SEC) {
  const parts = [`${COOKIE}=${value}`, 'Path=/', 'HttpOnly', 'SameSite=Strict', `Max-Age=${maxAgeSec}`];
  if (isHttps(req)) parts.push('Secure');
  return parts.join('; ');
}

export function clearCookie(req) {
  return sessionCookie(req, '', 0);
}

/* ---------- request info ---------- */

/** On Vercel: LAST element of x-forwarded-for (the one the edge appended). Elsewhere: the socket address
 *  (a local client could send any x-forwarded-for and dodge the lockout). */
export function clientIp(req) {
  const xff = behindTrustedProxy()
    ? String(req.headers?.['x-forwarded-for'] || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    : [];
  const ip = xff.length ? xff[xff.length - 1] : req.socket?.remoteAddress || '';
  return String(ip).slice(0, 64);
}

export function safeDecode(s) {
  try {
    return decodeURIComponent(String(s ?? ''));
  } catch {
    return String(s ?? '');
  }
}

export function clientCity(req) {
  if (!behindTrustedProxy()) return '';
  return safeDecode(req.headers?.['x-vercel-ip-city'] || '').slice(0, 80);
}

/* ---------- keys ---------- */

export function keyStatus(row, now = Date.now()) {
  if (!row) return 'missing';
  if (row.revoked_at) return 'revoked';
  if (row.expires_at && new Date(row.expires_at).getTime() <= now) return 'expired';
  return 'active';
}

// The two caches below are the only module-level state that holds customer rows outside orgCache. They cannot be
// per-workspace: a request arrives with a session id only, and the row is what says which workspace it is. They
// are safe under contract rule 2 because the key is an unguessable uuid, the value is always read in system mode
// (never "what workspace X was allowed to see") and every read inside a workspace goes through ownRow().
const cache = new Map(); // keyId -> {row, at}
const CACHE_MS = 20000;
const CACHE_MAX = 5000; // entries per cache on one warm instance; a full cache is simply emptied (20 s entries)
const remember = (map, id, value) => {
  if (map.size >= CACHE_MAX && !map.has(id)) map.clear();
  map.set(id, value);
};

export function invalidateKey(id) {
  if (id) cache.delete(id);
  else cache.clear();
}

/** Inside a workspace context a row of another workspace does not exist. */
const ownRow = (row) => {
  const org = currentOrg();
  return row && org && row.org_id !== org ? null : row;
};

/** Key row by id. The cache is keyed by the key's uuid and always filled by a system-mode read, so one
 *  workspace asking for another's id can neither read the row (ownRow) nor poison the cache with "missing". */
export async function getKey(id, db = realDb, now = Date.now()) {
  if (!isUuid(id)) return null;
  const hit = cache.get(id);
  if (hit && now - hit.at < CACHE_MS) return ownRow(hit.row);
  // SYSTEM: session/key lookup (the workspace is not known before this row is read)
  const row = await runAsSystem(() => db.one('cv_keys', `select=*&id=eq.${enc(id)}`));
  remember(cache, id, { row, at: now });
  return ownRow(row);
}

/** Key row by raw access key. Runs in the caller's context: at login the caller is in system mode (the key says
 *  which workspace it is); inside a workspace only that workspace's keys can match. */
export async function findKeyByRaw(raw, db = realDb) {
  const s = String(raw || '').trim();
  if (!/^cv_(ad|tm)_[0-9A-Za-z]{24}$/.test(s)) return null;
  return db.one('cv_keys', `select=*&key_hash=eq.${enc(hashKey(s))}`);
}

/* ---------- server-side sessions (cv_sessions) ---------- */

const sessCache = new Map(); // sid -> {row, at}

export function invalidateSession(sid) {
  if (sid) sessCache.delete(sid);
  else sessCache.clear();
  if (sid) sessLoading.delete(sid);
  else sessLoading.clear();
}

/** Drop cached sessions of one key (after the key or its sessions were revoked). */
export function invalidateKeySessions(keyId) {
  for (const [sid, v] of sessCache) if (!keyId || v.row?.key_id === keyId) sessCache.delete(sid);
}

export async function getSession(sid, db = realDb, now = Date.now()) {
  if (!isUuid(sid)) return null;
  const hit = sessCache.get(sid);
  if (hit && now - hit.at < CACHE_MS) return ownRow(hit.row);
  // SYSTEM: session lookup (the cookie carries only the session id; the row says which workspace)
  const row = await runAsSystem(() => db.one('cv_sessions', `select=id,org_id,key_id,expires_at,revoked_at&id=eq.${enc(sid)}`));
  remember(sessCache, sid, { row, at: now });
  return ownRow(row);
}

// The session lookup of a request whose session is not cached: ONE round trip brings the session row, its key
// row and the workspace row (PostgREST embedded resources along the two foreign keys of cv_sessions), instead of
// three round trips one after the other. Each row lands in the cache it always lived in, for the same time
// (sessions and keys 20 s, the workspace row 15 s in lib/orgs.js): revocation and suspension take effect exactly
// as before. If this database cannot answer the combined select (PostgREST does not know the relationship), the
// lookup goes back to one read per row for the life of the instance.
const SESSION_COLS = 'id,org_id,key_id,expires_at,revoked_at';
let combined = true;
const sessLoading = new Map(); // sid -> the lookup under way (requests of one page load arrive together)

async function sessionWithKey(sid, db, now) {
  if (!isUuid(sid)) return null;
  const hit = sessCache.get(sid);
  if (hit && now - hit.at < CACHE_MS) return ownRow(hit.row);
  if (!combined) return getSession(sid, db, now);
  const busy = db === realDb ? sessLoading.get(sid) : null;
  if (busy) return ownRow(await busy);
  const load = (async () => {
    let row;
    try {
      // SYSTEM: session lookup (the cookie carries only the session id; the row says which workspace), with the
      // session's own key and workspace rows embedded
      row = await runAsSystem(() => db.one('cv_sessions', `select=${SESSION_COLS},key:cv_keys!key_id(*),${ORG_EMBED}&id=eq.${enc(sid)}`));
    } catch (e) {
      // 300 / 400 / 404 = PostgREST refused the select itself (PGRST200 / PGRST201: relationship unknown or
      // ambiguous). Anything else (network, 5xx, tenancy) is thrown on as before.
      if (e instanceof TenantError || ![300, 400, 404].includes(e?.status)) throw e;
      if (combined) console.error('[auth] combined session lookup refused, using one read per row:', e.code || e.status);
      combined = false;
      return getSession(sid, db, now);
    }
    if (!row) {
      remember(sessCache, sid, { row: null, at: now });
      return null;
    }
    const { key, org, ...sess } = row;
    remember(sessCache, sid, { row: sess, at: now });
    // The embedded rows are trusted only when they are the rows the session names; else they are read on their own.
    if (key && typeof key === 'object' && key.id === sess.key_id) remember(cache, key.id, { row: key, at: now });
    if (org && typeof org === 'object' && org.id === sess.org_id) primeOrg(org);
    return sess;
  })();
  if (db !== realDb) return ownRow(await load);
  sessLoading.set(sid, load);
  try {
    return ownRow(await load);
  } finally {
    if (sessLoading.get(sid) === load) sessLoading.delete(sid);
  }
}

export function sessionStatus(row, now = Date.now()) {
  if (!row) return 'missing';
  if (row.revoked_at) return 'revoked';
  if (!row.expires_at || new Date(row.expires_at).getTime() <= now) return 'expired';
  return 'active';
}

/** Insert a cv_sessions row for a fresh login -> {sid, exp, cookie}. Call it inside runAsOrg(keyRow.org_id):
 *  the session row is stamped with that workspace. */
export async function createSession(keyRow, { ip = null, ua = '' } = {}, db = realDb, now = Date.now()) {
  const exp = Math.floor(now / 1000) + SESSION_TTL_SEC;
  const [row] = await db.insert('cv_sessions', {
    key_id: keyRow.id,
    expires_at: new Date(exp * 1000).toISOString(),
    ip: ip || null,
    ua: String(ua || '').slice(0, 300) || null,
  });
  if (!row?.id) throw new Error('Session insert returned no row.');
  // cached only when the row says whose it is (the database stamps org_id): ownRow() needs it to refuse another workspace
  if (isUuid(row.org_id)) remember(sessCache, row.id, { row, at: now });
  return { sid: row.id, exp, cookie: signCookie(row.id, exp) };
}

export async function revokeSession(sid, db = realDb, now = Date.now()) {
  if (!isUuid(sid)) return;
  await db.update('cv_sessions', `id=eq.${enc(sid)}&revoked_at=is.null`, { revoked_at: new Date(now).toISOString() });
  invalidateSession(sid);
}

/** End every other session of this key, keep the one asking (2026-12-09). Other warm instances may serve a
 *  revoked session from their 20 s cache a little longer. */
export async function revokeOtherSessions(keyId, keepSid, db = realDb, now = Date.now()) {
  if (!isUuid(keyId) || !isUuid(keepSid)) return;
  await db.update('cv_sessions', `key_id=eq.${enc(keyId)}&id=neq.${enc(keepSid)}&revoked_at=is.null`, {
    revoked_at: new Date(now).toISOString(),
  });
  invalidateKeySessions(keyId);
}

export async function revokeKeySessions(keyId, db = realDb, now = Date.now()) {
  if (!isUuid(keyId)) return;
  await db.update('cv_sessions', `key_id=eq.${enc(keyId)}&revoked_at=is.null`, { revoked_at: new Date(now).toISOString() });
  invalidateKeySessions(keyId);
}

/** Valid signed cookie + active cv_sessions row + active key of the SAME workspace -> key row (with session_id
 *  and org_id), else null. The caller then loads the workspace and runs the route inside runAsOrg(key.org_id). */
export async function sessionKey(req, db = realDb, now = Date.now()) {
  const c = verifyCookie(parseCookies(req.headers?.cookie)[COOKIE], now);
  if (!c) return null;
  const sess = await sessionWithKey(c.sid, db, now);
  if (sessionStatus(sess, now) !== 'active') return null;
  const row = await getKey(sess.key_id, db, now); // from the cache sessionWithKey just filled
  if (keyStatus(row, now) !== 'active') return null;
  if (!isUuid(row.org_id) || row.org_id !== sess.org_id) return null; // a session never crosses workspaces
  return { ...row, session_id: sess.id };
}

/* ---------- lockout (DB-based, works on serverless) ---------- */
// A failed login has no workspace (the key or the e-mail was wrong), so attempts live in the global table
// cv_login_attempts (schema.sql), written and counted in system mode. The limit is one fixed
// number for the deployment: a workspace's own settings cannot apply before the workspace is known.

export const LOGIN_MAX_TRIES = 5;

/** A keyed hash (HMAC with KEY_PEPPER) of a client address: what the sign-in tables store instead of the
 *  address. No address: everybody without one shares one tag. */
export const ipTag = (ip) => hashKey(`ip:${String(ip || '').slice(0, 64) || 'unknown'}`).slice(0, 32);

/** What cv_login_attempts.ident may hold: a class word ('key', 'signup', 'link', ...), 'key:<key id>' or
 *  '<class>:<keyed hash>'. Anything that could be an address or an e-mail (an '@', a '.') is hashed here, so a
 *  caller cannot store one in clear by mistake. */
export function identTag(ident) {
  const s = String(ident || '').slice(0, 200);
  if (!s) return null;
  return /^[a-z]{1,12}(:[0-9a-f-]{1,64})?$/i.test(s) ? s : `h:${hashKey(`ident:${s}`).slice(0, 32)}`;
}

/** One row per sign-in attempt. `ident` says what was tried (never the secret itself): 'key', 'key:<key id>',
 *  'email:<keyed hash>'. The address is stored as a keyed hash (ipTag), never in clear.
 *  Never throws: a full table must not lock everybody out. This table is a record; the limits themselves are
 *  the atomic counters below (reserveAttempts). */
export async function recordLoginAttempt(ip, ident, ok, db = realDb) {
  try {
    // SYSTEM: login attempts are global (no workspace is known for a failed login)
    await runAsSystem(() => db.insert('cv_login_attempts', { ip: ipTag(ip), ident: identTag(ident), ok: Boolean(ok) }, { returning: false }));
  } catch (e) {
    console.error('[auth] login attempt not recorded:', e?.message);
  }
}

export async function failedLogins(ip, db = realDb, now = Date.now()) {
  const since = new Date(now - LOCK_WINDOW_MS).toISOString();
  // SYSTEM: login attempts are global
  return runAsSystem(() => db.count('cv_login_attempts', `ok=eq.false&ip=eq.${enc(ipTag(ip))}&at=gte.${enc(since)}`));
}

/* ---------- atomic sign-in counters (cv_login_hits, schema.sql) ---------- */
// Counting rows and then checking the secret is check-then-act: N requests sent at the same moment all read the
// same count and all get their guess checked. These counters are changed by ONE SQL statement (cv_login_hit)
// that returns the new number, and an attempt is reserved BEFORE the secret is looked at: of N parallel guesses
// at most `max` are ever checked. A wrong guess keeps its reservation; only a correct one gives it back.

/** A counter name for cv_login_hits: '<kind>:<keyed hash of the parts>'. No e-mail and no address in clear. */
export const hitTag = (kind, ...parts) => `${kind}:${hashKey(`hit:${kind}:${parts.join(String.fromCharCode(0))}`).slice(0, 40)}`;

const hitCount = (v) => {
  if (Array.isArray(v) && v.length === 1) v = v[0];
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    const vals = Object.values(v);
    v = vals.length === 1 ? vals[0] : null;
  }
  if (typeof v === 'string' && /^\d{1,10}$/.test(v)) v = Number(v);
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : null;
};

/** Whole seconds until the `ms` window that holds `now` ends (at least 1). */
export const untilWindowEnds = (now, ms) => Math.max(1, Math.ceil((Math.floor(now / ms) * ms + ms - now) / 1000));

/**
 * Adds `n` to the counter `bucket` of the `windowMs` window that holds `now` -> the new count (n = 0 reads).
 * Adding (n > 0) fails CLOSED: when the database gives no number the request is refused with 503 `try_again`,
 * because a guess that cannot be counted must not be checked. Giving back (n < 0) never throws.
 */
export async function loginHit(bucket, windowMs, n = 1, now = Date.now(), db = realDb) {
  const win = new Date(Math.floor(now / windowMs) * windowMs).toISOString();
  let count = null;
  try {
    // SYSTEM: sign-in counters are global (nobody is signed in yet, so there is no workspace)
    count = hitCount(await runAsSystem(() => db.rpc('cv_login_hit', { p_bucket: bucket, p_win: win, p_n: n })));
  } catch (e) {
    if (e instanceof TenantError) throw e;
    console.error('[auth] sign-in counter failed (schema.sql applied?):', e?.message);
  }
  if (count === null && n >= 0) throw new HttpError(503, 'try_again');
  return count;
}

/**
 * Reserves one attempt in every slot ({ bucket, max, ms }) at once, before the secret is checked. The slots are
 * in order, the narrowest first (e.g. quarter hour, hour, day; or "this e-mail from this address", then "this
 * address").
 * Over the limit in any slot -> 429 `code` with retryAfterSec (the longest wait among the slots that are
 * full), and the secret is not looked at. The refused request keeps its count in the first full slot and
 * gives back what it took from the slots AFTER it: a burst that the narrow limit refuses must not use up the
 * wider ones (the hour, the day, the room of everybody else behind the address).
 * -> { counts, release }: `release()` gives the reservations back (call it for a CORRECT secret only) and
 *    answers the counts after that.
 */
export async function reserveAttempts(slots, { code = 'locked', now = Date.now() } = {}) {
  const counts = await Promise.all(slots.map((s) => loginHit(s.bucket, s.ms, 1, now)));
  const first = slots.findIndex((s, i) => counts[i] > s.max);
  if (first >= 0) {
    const full = slots.filter((s, i) => counts[i] > s.max);
    await Promise.all(slots.slice(first + 1).map((s) => loginHit(s.bucket, s.ms, -1, now)));
    throw new HttpError(429, code, { retryAfterSec: Math.max(...full.map((s) => untilWindowEnds(now, s.ms))) });
  }
  return { counts, release: () => Promise.all(slots.map((s) => loginHit(s.bucket, s.ms, -1, now))) };
}

export async function isLockedOut(ip, maxWrongTries = LOGIN_MAX_TRIES, db = realDb, now = Date.now()) {
  const n = await failedLogins(ip, db, now);
  return n >= Math.max(1, Number(maxWrongTries) || LOGIN_MAX_TRIES);
}

/** Housekeeping (policy cron): attempts older than a day are of no use to the 10-minute window; sign-in
 *  counters of windows that ended two days ago are of no use to anybody. -> the removed attempt rows */
export async function purgeLoginAttempts(db = realDb, now = Date.now()) {
  // SYSTEM: login attempts and sign-in counters are global
  return runAsSystem(async () => {
    const gone = await db.remove('cv_login_attempts', `at=lt.${enc(new Date(now - 24 * 3600e3).toISOString())}`);
    await db.remove('cv_login_hits', `win=lt.${enc(new Date(now - 2 * 24 * 3600e3).toISOString())}`).catch((e) => console.error('[auth] sign-in counters not purged:', e?.message));
    return gone;
  });
}

/* ---------- scope + perms ---------- */

export const isAdmin = (key) => key?.role === 'admin';

export function can(key, perm) {
  if (!key) return false;
  if (isAdmin(key)) return true;
  return Boolean(key.perms && key.perms[perm] === true);
}

/** Team keys see only their own team's channels. */
export function canSee(key, channel) {
  if (!key || !channel) return false;
  if (isAdmin(key)) return true;
  return Boolean(key.team_id) && channel.team_id === key.team_id;
}

const NO_TEAM = '00000000-0000-0000-0000-000000000000';

/** PostgREST filter fragment for the key's channel scope ('' for admin). */
export function scopeFilter(key, column = 'team_id') {
  if (isAdmin(key)) return '';
  return `${column}=eq.${enc(key?.team_id || NO_TEAM)}`;
}

export function cleanPerms(input, role) {
  const out = {};
  for (const p of PERMS) out[p] = role === 'admin' ? true : Boolean(input && input[p] === true);
  return out;
}
