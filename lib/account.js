// E-mail + password accounts on top of the key / session model. Routes: lib/routes/account.js.
// Tables: cv_accounts, cv_invites, cv_setup (GLOBAL, system mode only). First-run setup: setup() below.
//
// An account is a login for exactly one cv_keys row: role, team and permissions live on the key, and a signed-in
// person is a normal session of that key. The key's key_hash is random filler that no access key can hash to,
// so the only way in is the password. One e-mail = one account = one workspace.
//
// Tenancy (SECURITY.md): the workspace is never read from a request. Before sign-in it comes from the row
// the secret proves (account, invite); after sign-in from the authenticated key. Every system-mode call below
// says why, and every one made for a signed-in caller names the caller's key id AND workspace id.
// Nothing here writes a password, a token or a recovery code to a log or an activity row.
import crypto from 'node:crypto';
import { db, enc, DbError } from './db.js';
import { runAsOrg, runAsSystem, requireOrg } from './tenant.js';
import { HttpError } from './http-error.js';
import { hashKey, safeEqual, randomBase62 } from './crypto.js';
import {
  createSession,
  revokeKeySessions,
  revokeOtherSessions,
  recordLoginAttempt,
  reserveAttempts,
  loginHit,
  hitTag,
  untilWindowEnds,
  keyStatus,
  invalidateKey,
  cleanPerms,
  can,
  isUuid,
  PERMS,
} from './auth.js';
import { getOrg, orgBlock } from './orgs.js';
import { assertBelow, reservePasswordTry } from './limits.js';
import { ownerKeyId, setOwner, moveOwner } from './owner.js';
import { BRAND } from './brand.js';

const DAY = 24 * 3600e3;

export const PW_MIN = 10;
export const PW_MAX = 200;
/** scrypt cost of every NEW hash. A stored hash carries its own numbers, so raising these later is safe. */
export const SCRYPT = Object.freeze({ N: 2 ** 15, r: 8, p: 1, keylen: 32, saltlen: 16 });

const MIN = 60e3;
/**
 * The limits before sign-in (lib/routes/). Every one is an atomic counter in
 * cv_login_hits, reserved BEFORE the secret is checked and given back only when the secret was right.
 */
export const LOGIN_LIMITS = Object.freeze({
  // One e-mail from ONE address, wrong passwords: a wait that grows. 5 tries, then the rest of the quarter hour;
  // 10 in an hour, then the rest of the hour; 20 in a day, then the rest of the (UTC) day.
  // Somebody guessing at another address never uses up this e-mail's tries at yours.
  pair: Object.freeze([Object.freeze({ max: 5, ms: 15 * MIN }), Object.freeze({ max: 10, ms: 60 * MIN }), Object.freeze({ max: 20, ms: 24 * 60 * MIN })]),
  // One e-mail from EVERY address together: the absolute ceiling against a guesser with many addresses. Past
  // it only an address this account has signed in from before is still let through to the password check.
  email: Object.freeze({ max: 100, ms: 60 * MIN }),
  // One address, all e-mails together, per quarter hour: base + perEmail for each different e-mail it tried,
  // never more than ceil. A classroom behind one address has many e-mails and gets room for each of them.
  ip: Object.freeze({ base: 30, perEmail: 3, ceil: 300, ms: 15 * MIN }),
  // Reset with the recovery code: its OWN counters. Wrong passwords at sign-in never block the way back in.
  code: Object.freeze({ pair: Object.freeze({ max: 5, ms: 15 * MIN }), ip: Object.freeze({ max: 30, ms: 15 * MIN }) }),
  // One-time links (join, join-info, reset link), per address. The links are 256 random bits.
  link: Object.freeze({ max: 30, ms: 15 * MIN }),
  // How many addresses (as keyed hashes) an account remembers having signed in from.
  knownIps: 8,
});
// First-run setup (POST /api/auth/setup): tries per address and for everybody together, per quarter hour.
export const SETUP_LIMITS = Object.freeze({ ip: Object.freeze({ max: 10, ms: 15 * MIN }), all: Object.freeze({ max: 60, ms: 15 * MIN }) });
/** A setup that claimed the one slot and then died (no workspace came of it) may be taken over after this long. */
export const SETUP_CLAIM_STALE_MS = 2 * MIN;
/** SETUP_TOKEN must be at least this long to count as set (scripts/setup.mjs writes 43 characters). */
export const SETUP_TOKEN_MIN = 24;
export const INVITE_DAYS_DEFAULT = 7;
export const INVITE_DAYS_MAX = 30;
export const RESET_LINK_HOURS = 24;
export const MAX_PENDING_INVITES = 100; // per workspace

/* ---------- small helpers ---------- */

const nowIso = (now = Date.now()) => new Date(now).toISOString();
const NIL = '00000000-0000-0000-0000-000000000000';

/** One line of text: control characters out, runs of spaces folded, cut to `max`. */
export function cleanText(v, max = 60) {
  return String(v ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

const EMAIL_RE = /^[^\s@<>"',;:\\()[\]]{1,64}@[a-z0-9-]{1,63}(\.[a-z0-9-]{1,63})+$/;

/** -> the lower-case address, or '' when it is not a usable e-mail address. */
export function normEmail(v) {
  if (typeof v !== 'string') return '';
  const s = v.normalize('NFKC').trim().toLowerCase();
  return s.length <= 190 && EMAIL_RE.test(s) ? s : '';
}

/** This is a single-agency install: nobody can sign a further workspace up. The one workspace is created by
 *  the first-run setup (setup() below, or scripts/first-admin.mjs); team members join through member invites. */
export const signupMode = () => 'closed';

/** The installer's one-time SETUP_TOKEN, or '' when it is not set (or too short to be one). */
export function setupToken(env = process.env) {
  const t = String(env.SETUP_TOKEN || '').trim();
  return t.length >= SETUP_TOKEN_MIN ? t : '';
}

let knownWorkspace = false; // "a workspace exists" never becomes untrue while one instance lives long enough to matter
/** Forget what this instance knows about the database having a workspace (tests; after a purge). */
export const forgetWorkspace = () => { knownWorkspace = false; };

/** Does the database hold a workspace (in any state: active, suspended, closed)? */
export async function workspaceExists() {
  if (knownWorkspace) return true;
  // SYSTEM: first-run check before anybody is signed in (cv_orgs is a global table); one id, nothing else
  const rows = await runAsSystem(() => db.select('cv_orgs', 'select=id&limit=1'));
  if (rows.length) knownWorkspace = true;
  return rows.length > 0;
}

/** GET /api/auth/config. `setup`: the database has no workspace yet, the page shows "Set up". */
export async function authConfig() {
  let setup = false;
  try {
    setup = !(await workspaceExists());
  } catch (e) {
    console.error('[account] first-run check failed:', e?.message);
  }
  return { signupMode: signupMode(), setup, brand: BRAND.name, passwordMin: PW_MIN, passwordMax: PW_MAX };
}

/* ---------- passwords ---------- */

const normPw = (pw) => String(pw).normalize('NFKC');

function scrypt(password, salt, { N, r, p, keylen }) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, keylen, { N, r, p, maxmem: 256 * N * r * p }, (e, key) => (e ? reject(e) : resolve(key)));
  });
}

/** -> 'scrypt$N$r$p$<salt>$<hash>' (salt and hash base64url). */
export async function hashPassword(password) {
  const salt = crypto.randomBytes(SCRYPT.saltlen);
  const key = await scrypt(normPw(password), salt, SCRYPT);
  return ['scrypt', SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString('base64url'), key.toString('base64url')].join('$');
}

const HASH_RE = /^scrypt\$(\d{1,7})\$(\d{1,2})\$(\d{1,2})\$([A-Za-z0-9_-]{22,86})\$([A-Za-z0-9_-]{43})$/;

/** Constant-time check of a password against a stored hash. A hash this code did not make is simply "no". */
export async function verifyPassword(password, stored) {
  const m = HASH_RE.exec(String(stored || ''));
  if (!m) return false;
  const N = Number(m[1]);
  const r = Number(m[2]);
  const p = Number(m[3]);
  if (N < 2 ** 14 || N > 2 ** 18 || (N & (N - 1)) !== 0 || r < 8 || r > 16 || p < 1 || p > 4) return false;
  const want = Buffer.from(m[5], 'base64url');
  const got = await scrypt(normPw(password), Buffer.from(m[4], 'base64url'), { N, r, p, keylen: want.length });
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}

let dummyHash = null;
/** Like verifyPassword, but an account that does not exist costs the same scrypt run: no telling by the clock. */
export async function passwordMatches(password, stored) {
  const pw = typeof password === 'string' && password.length <= 4 * PW_MAX ? password : '';
  if (stored) return (await verifyPassword(pw, stored)) && pw !== '';
  dummyHash ||= hashPassword(crypto.randomBytes(24).toString('base64url')).catch((e) => {
    dummyHash = null;
    throw e;
  });
  await verifyPassword(pw, await dummyHash);
  return false;
}

/** null when the password may be used, else why not: too_short | too_long | same_as_email | same_as_name |
 *  same_as_workspace | same_as_current. */
export function passwordProblem(password, { email = '', name = '', workspace = '', current = null } = {}) {
  if (typeof password !== 'string') return 'too_short';
  const pw = normPw(password);
  const n = [...pw].length;
  if (n < PW_MIN) return 'too_short';
  if (n > PW_MAX) return 'too_long';
  const flat = (s) => normPw(s ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
  const p = flat(pw);
  if (email && p === flat(email)) return 'same_as_email';
  if (name && p === flat(name)) return 'same_as_name';
  if (workspace && p === flat(workspace)) return 'same_as_workspace';
  if (typeof current === 'string' && pw === normPw(current)) return 'same_as_current';
  return null;
}

const weak = (reason) => new HttpError(400, 'weak_password', { field: 'password', reason, min: PW_MIN, max: PW_MAX });

/* ---------- tokens + recovery codes (256 random bits; only an HMAC(KEY_PEPPER) hash is stored) ---------- */

const TOKEN_PREFIX = { member: 'cvm_', reset: 'cvr_' };
const TOKEN_RE = /^cv([mr])_[0-9A-Za-z]{43}$/;
const RECOVERY_RE = /^rc_[0-9A-Za-z]{43}$/;

export const newToken = (kind) => TOKEN_PREFIX[kind] + randomBase62(43);
export const tokenHash = (token) => hashKey(`invite:${token}`);
export const newRecoveryCode = () => `rc_${randomBase62(43)}`;
export const recoveryHash = (code) => hashKey(`recovery:${code}`);
/** 'member' | 'reset' | null: what a token says it is (the stored row decides). */
export function tokenKind(token) {
  const m = TOKEN_RE.exec(String(token || '').trim());
  return m ? { m: 'member', r: 'reset' }[m[1]] : null;
}

/** Where the pages for the two one-time links live. The token sits in the URL fragment: it is not sent to the
 *  server with the page request and so never reaches an access log. origin null -> null (the page uses its own). */
export function linkFor(origin, kind, token) {
  const page = { member: 'join', reset: 'reset' }[kind];
  return origin && page ? `${origin}/#/${page}/${token}` : null;
}

/* ---------- limits before sign-in (cv_login_hits: atomic counters; cv_login_attempts: the record) ---------- */
// Nothing here stores an e-mail or an address: counter names and record rows carry keyed hashes (lib/auth.js).
// Every limit is the same for an e-mail that has no account: what is counted is what was tried, not who exists.

const bucket = (ip) => String(ip || '').slice(0, 64) || 'unknown'; // no address: everybody without one shares a bucket
const emailIdent = (email) => `email:${hashKey(`email:${email || '?'}`).slice(0, 32)}`;

/** One row in the record of attempts (hashes only). The limits do not read it. */
const failed = (ip, ident) => recordLoginAttempt(bucket(ip), ident, false);

/** The keyed hash under which an account remembers an address it signed in from (per account: the same address
 *  has a different hash in every account, so the list says nothing about who shares an address). */
const knownIpTag = (acc, ip) => hashKey(`known:${acc.id}:${bucket(ip)}`).slice(0, 24);
const isKnownIp = (acc, ip) => Boolean(acc) && Array.isArray(acc.known_ips) && acc.known_ips.includes(knownIpTag(acc, ip));

/**
 * Reserves one sign-in attempt for (e-mail, address) BEFORE the password is looked at. Three steps, each only
 * when the one before let the request through, so that a refused request never uses up anybody else's room:
 *   1. this e-mail from this address (the growing wait)      -> 429 locked
 *   2. this address, all e-mails together (sized by e-mails)  -> 429 locked
 *   3. this e-mail from every address (the ceiling): reported as `emailFull`, the caller decides (an address
 *      the account knows is still let through).
 * -> { emailFull, emailWait, release }. release() is for a CORRECT password only.
 */
async function reserveSignIn(ip, email, now = Date.now()) {
  const L = LOGIN_LIMITS;
  const b = bucket(ip);
  const e = email || '?';
  const pair = await reserveAttempts(L.pair.map((s, i) => ({ bucket: hitTag(`pe${i}`, e, b), max: s.max, ms: s.ms })), { now });
  // A different e-mail from this address (the first try of this pair in the window) widens the address's room.
  const ipdTag = hitTag('ipd', b);
  const distinct = await loginHit(ipdTag, L.ip.ms, pair.counts[0] === 1 ? 1 : 0, now);
  const ipTagName = hitTag('ip', b);
  const fromIp = await loginHit(ipTagName, L.ip.ms, 1, now);
  if (fromIp > Math.min(L.ip.ceil, L.ip.base + L.ip.perEmail * distinct)) throw new HttpError(429, 'locked', { retryAfterSec: untilWindowEnds(now, L.ip.ms) });
  const emTag = hitTag('em', e);
  const forEmail = await loginHit(emTag, L.email.ms, 1, now);
  return {
    emailFull: forEmail > L.email.max,
    emailWait: untilWindowEnds(now, L.email.ms),
    release: async () => {
      const [left] = await pair.release();
      // the pair is back at zero: it no longer counts as one of the e-mails this address tried
      await Promise.all([loginHit(ipTagName, L.ip.ms, -1, now), loginHit(emTag, L.email.ms, -1, now), left === 0 ? loginHit(ipdTag, L.ip.ms, -1, now) : null]);
    },
  };
}

/** One attempt with a one-time link (or a sign-up) from this address, reserved before the link is looked up. */
const reserveLink = (ip) => reserveAttempts([{ bucket: hitTag('lk', bucket(ip)), max: LOGIN_LIMITS.link.max, ms: LOGIN_LIMITS.link.ms }]);

/** One attempt with a recovery code. Its own counters: wrong passwords at sign-in do not touch them. */
const reserveCode = (ip, email) =>
  reserveAttempts([
    { bucket: hitTag('rc', email || '?', bucket(ip)), max: LOGIN_LIMITS.code.pair.max, ms: LOGIN_LIMITS.code.pair.ms },
    { bucket: hitTag('rcip', bucket(ip)), max: LOGIN_LIMITS.code.ip.max, ms: LOGIN_LIMITS.code.ip.ms },
  ]);

/** One try at the first-run setup, counted BEFORE the token is looked at: per address and for everybody together. */
const reserveSetup = (ip) =>
  reserveAttempts([
    { bucket: hitTag('su', bucket(ip)), max: SETUP_LIMITS.ip.max, ms: SETUP_LIMITS.ip.ms },
    { bucket: hitTag('su-all'), max: SETUP_LIMITS.all.max, ms: SETUP_LIMITS.all.ms },
  ]);

/* ---------- activity ---------- */

/** One cv_activity row in the CURRENT workspace (call inside runAsOrg). Never throws. `key` = who it is about. */
async function activity(who, key, action, detail = '') {
  try {
    await db.insert(
      'cv_activity',
      {
        key_id: key?.id || null,
        key_name: cleanText(key?.name, 60) || 'system',
        team_id: key?.team_id || null,
        action,
        ip: who?.ip || null,
        city: who?.city || null,
        ua: String(who?.ua || '').slice(0, 300) || null,
        detail: String(detail || '').slice(0, 500) || null,
      },
      { returning: false },
    );
  } catch (e) {
    console.error('[activity] log failed:', e?.message);
  }
}

/* ---------- lookups ---------- */

/** Account by e-mail. Used before sign-in only. */
export async function accountByEmail(email) {
  if (!email) return null;
  // SYSTEM: sign-in / sign-up lookup by e-mail (the account row says which workspace it belongs to)
  return runAsSystem(() => db.one('cv_accounts', `select=*&email_lc=eq.${enc(email)}`));
}

/** The account behind an authenticated key, or null (a session made with a raw access key has none). */
export async function accountForKey(key) {
  if (!key || !isUuid(key.id) || !isUuid(key.org_id)) return null;
  // SYSTEM: cv_accounts is a global table; the filter names the caller's key AND workspace (from the authenticated key row)
  return runAsSystem(() => db.one('cv_accounts', `select=*&key_id=eq.${enc(key.id)}&org_id=eq.${enc(key.org_id)}`));
}

/** The key and workspace an account acts as, read fresh. null when the account may not be used at all (disabled,
 *  key revoked / expired / missing, workspace deleted). A suspended workspace is returned: the caller decides. */
async function accountContext(acc) {
  if (!acc || acc.disabled_at || !isUuid(acc.org_id) || !isUuid(acc.key_id)) return null;
  // SYSTEM: sign-in lookup of the account's own key (same workspace as the account row)
  const key = await runAsSystem(() => db.one('cv_keys', `select=*&id=eq.${enc(acc.key_id)}&org_id=eq.${enc(acc.org_id)}`));
  if (!key || keyStatus(key) !== 'active' || (key.role !== 'admin' && key.role !== 'team')) return null;
  const org = await getOrg(acc.org_id);
  if (!org || org.status === 'deleted') return null;
  return { key, org };
}

/** true / false for the account password of an authenticated key; null when the key has no account.
 *  (For "type your password again" checks elsewhere, e.g. before a reveal.) */
export async function verifyAccountPassword(key, password) {
  const acc = await accountForKey(key);
  if (!acc) return null;
  return passwordMatches(password, acc.pw_hash);
}

const isUnique = (e) => e instanceof DbError && (e.code === '23505' || e.status === 409);

/* ---------- invites ---------- */

/** A live (unused, unexpired) cv_invites row of exactly `kind` for this token, or null. */
export async function findInvite(token, kind, now = Date.now()) {
  const t = String(token || '').trim();
  if (tokenKind(t) !== kind) return null;
  // SYSTEM: a one-time link is checked before anybody is signed in (cv_invites is a global table)
  const row = await runAsSystem(() => db.one('cv_invites', `select=*&token_hash=eq.${enc(tokenHash(t))}&kind=eq.${kind}`));
  if (!row || row.kind !== kind || row.used_at || !(new Date(row.expires_at).getTime() > now)) return null;
  return row;
}

/** Single use: the update only matches a row that is still unused and alive, and exactly one row must come
 *  back. Of two parallel requests with the same link one gets null. -> the used_at written, or null. */
async function consumeInvite(invite, now = Date.now()) {
  const used_at = nowIso(now);
  // SYSTEM: cv_invites is a global table
  const rows = await runAsSystem(() => db.update('cv_invites', `id=eq.${enc(invite.id)}&used_at=is.null&expires_at=gt.${enc(used_at)}`, { used_at }));
  return rows.length === 1 ? used_at : null;
}

/** Give a link back when the work after consumeInvite failed (only the consumption this request made). */
async function releaseInvite(invite, used_at) {
  try {
    // SYSTEM: cv_invites is a global table
    await runAsSystem(() => db.update('cv_invites', `id=eq.${enc(invite.id)}&used_at=eq.${enc(used_at)}&used_by=is.null`, { used_at: null }));
  } catch (e) {
    console.error('[account] invite not released:', e?.message);
  }
}

async function markUsedBy(invite, accountId) {
  try {
    // SYSTEM: cv_invites is a global table
    await runAsSystem(() => db.update('cv_invites', `id=eq.${enc(invite.id)}`, { used_by: accountId }));
  } catch (e) {
    console.error('[account] invite used_by not written:', e?.message);
  }
}

function inviteDays(v, dflt = INVITE_DAYS_DEFAULT) {
  if (v === undefined || v === null || v === '') return dflt;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > INVITE_DAYS_MAX) throw new HttpError(400, 'invalid_days', { field: 'days', min: 1, max: INVITE_DAYS_MAX });
  return n;
}

/** What `creator` may hand out: never a role above their own, never a permission they do not hold. Throws 403. */
export function grantable(creator, role, perms) {
  if (role !== 'admin' && role !== 'team') throw new HttpError(400, 'invalid_role', { field: 'role' });
  if (role === 'admin') {
    if (creator?.role !== 'admin') throw new HttpError(403, 'cannot_grant', { field: 'role' });
    return cleanPerms(null, 'admin');
  }
  const want = cleanPerms(perms, 'team'); // known permission names only, each strictly true or false
  for (const p of PERMS) if (want[p] && !can(creator, p)) throw new HttpError(403, 'cannot_grant', { field: p });
  return want;
}

/** The cv_keys row that made an invite, when it is still an active admin of that workspace; else null. A link
 *  made by somebody who has since lost the right to make it is dead. */
async function liveCreator(invite) {
  if (!isUuid(invite.created_by) || !isUuid(invite.org_id)) return null;
  // SYSTEM: checking a one-time link before anybody is signed in; pinned to the invite's own workspace
  const key = await runAsSystem(() => db.one('cv_keys', `select=*&id=eq.${enc(invite.created_by)}&org_id=eq.${enc(invite.org_id)}`));
  return key && keyStatus(key) === 'active' && key.role === 'admin' ? key : null;
}

/** Everything a member invite needs to be usable right now, or null: workspace active, creator still an admin,
 *  the team still there (looked up INSIDE the invite's workspace), the grant still within the creator's rights. */
async function memberInviteContext(invite) {
  if (!invite || invite.kind !== 'member' || !isUuid(invite.org_id)) return null;
  const org = await getOrg(invite.org_id);
  if (orgBlock(org)) return null;
  const creator = await liveCreator(invite);
  if (!creator) return null;
  const role = invite.role === 'admin' ? 'admin' : invite.role === 'team' ? 'team' : null;
  if (!role) return null;
  let team = null;
  if (role === 'team') {
    if (!isUuid(invite.team_id)) return null;
    team = await runAsOrg(org.id, () => db.one('cv_teams', `select=id,name&id=eq.${enc(invite.team_id)}`));
    if (!team) return null;
  }
  let perms;
  try {
    perms = grantable(creator, role, invite.perms);
  } catch {
    return null;
  }
  return { org, creator, role, team, perms };
}

/** Installer only (scripts/first-admin.mjs --owner <email>): names an account's key as the owner of its workspace.
 *  For a workspace without an owner, or one whose owner cannot act any more. The same conditions as a transfer:
 *  an active admin key without an expiry, an account that is not disabled.
 *  -> { ok: true, email, name, orgId } | { ok: false, reason } */
export async function setOwnerByEmail(email) {
  const acc = await accountByEmail(normEmail(email));
  if (!acc || acc.disabled_at) return { ok: false, reason: 'no_account' };
  const found = await accountContext(acc);
  if (!found) return { ok: false, reason: 'not_active' };
  if (found.key.role !== 'admin') return { ok: false, reason: 'not_admin' };
  if (found.key.expires_at) return { ok: false, reason: 'key_expires' };
  if (!(await setOwner(acc.org_id, found.key.id))) return { ok: false, reason: 'not_written' };
  await runAsOrg(acc.org_id, () => activity(null, found.key, 'owner_set', 'the owner of this workspace was named from the command line'));
  return { ok: true, email: acc.email_lc, name: acc.name, orgId: acc.org_id };
}

/** Housekeeping (for a cron): links that ran out more than `keepDays` ago are of no use to anybody. */
export async function purgeInvites(now = Date.now(), keepDays = 30) {
  // SYSTEM: cv_invites is a global table
  const gone = await runAsSystem(() => db.remove('cv_invites', `expires_at=lt.${enc(nowIso(now - keepDays * DAY))}`));
  return gone.length;
}

/* ---------- creating the key + account rows ---------- */

/** The cv_keys row an account acts as. Call inside runAsOrg(<workspace>). The key_hash is not the HMAC of
 *  anything: no access key, typed or guessed, can ever match it. */
async function insertAccountKey({ name, role, team_id, perms }) {
  const [key] = await db.insert('cv_keys', {
    name,
    role,
    team_id: role === 'team' ? team_id : null,
    key_hash: `account:${crypto.randomBytes(32).toString('hex')}`,
    key_last4: 'acct',
    perms: cleanPerms(perms, role),
    expires_at: null,
    revoked_at: null,
  });
  if (!isUuid(key?.id)) throw new Error('Key insert returned no row.');
  return key;
}

async function insertAccount({ org_id, key_id, email, name, pw_hash, recoveryCode }) {
  // SYSTEM: setup / join creates the account row (cv_accounts is a global table); org_id and key_id are the
  // rows this same request just made or the invite named
  const [acc] = await runAsSystem(() =>
    db.insert('cv_accounts', { org_id, key_id, email_lc: email, name, pw_hash, recovery_hash: recoveryHash(recoveryCode), pw_changed_at: nowIso(), disabled_at: null }),
  );
  if (!isUuid(acc?.id)) throw new Error('Account insert returned no row.');
  return acc;
}

/** Best effort: take back the rows a failed setup / join made. Only ids this very request created. */
async function undo({ org = null, key = null, orgId = null }) {
  try {
    if (key?.id) await runAsOrg(org?.id || orgId, () => db.remove('cv_keys', { id: key.id }));
    // SYSTEM: removing the workspace this request created a moment ago (it has no data and no way in yet)
    if (org?.id) await runAsSystem(() => db.remove('cv_orgs', { id: org.id }));
  } catch (e) {
    console.error('[account] rollback failed:', e?.message);
  }
}

/* ---------- public flows (no session yet). who = { ip, city, ua } ---------- */

/** Takes the ONE setup slot (cv_setup holds at most the row id = 1: the primary key is what makes two setups at
 *  the same moment impossible). -> true when this request holds it. A slot whose setup died before it made a
 *  workspace is taken over after SETUP_CLAIM_STALE_MS, by an update only one request can match. */
async function claimSetup(now = Date.now()) {
  // SYSTEM: first-run setup, nobody is signed in and no workspace exists (cv_setup is a global table)
  return runAsSystem(async () => {
    try {
      const [row] = await db.insert('cv_setup', { id: 1, org_id: null, at: nowIso(now) });
      if (row) return true;
    } catch (e) {
      if (!isUnique(e)) throw e;
    }
    const taken = await db.update('cv_setup', `id=eq.1&org_id=is.null&at=lt.${enc(nowIso(now - SETUP_CLAIM_STALE_MS))}`, { at: nowIso(now) });
    return taken.length === 1;
  });
}

async function releaseSetup() {
  try {
    // SYSTEM: the setup this request started failed: give the slot back (only while it names no workspace)
    await runAsSystem(() => db.remove('cv_setup', 'id=eq.1&org_id=is.null'));
  } catch (e) {
    console.error('[account] setup slot not released:', e?.message);
  }
}

/**
 * Creates THE workspace of this install, its owner key and account. Shared by POST /api/auth/setup and
 * scripts/first-admin.mjs; the caller has already decided that this person may do it.
 * -> { recoveryCode, org, key, account }. Throws 404 `not_found` when a workspace exists or another setup holds the slot.
 */
export async function createFirstWorkspace({ workspace, name, email, password }) {
  const ws = cleanText(workspace, 60);
  const person = cleanText(name, 60);
  const mail = normEmail(email);
  if (ws.length < 2) throw new HttpError(400, 'workspace_required', { field: 'workspace' });
  if (!person) throw new HttpError(400, 'name_required', { field: 'name' });
  if (!mail) throw new HttpError(400, 'invalid_email', { field: 'email' });
  const problem = passwordProblem(password, { email: mail, name: person, workspace: ws });
  if (problem) throw weak(problem);
  const pw_hash = await hashPassword(password);
  if (await workspaceExists()) throw new HttpError(404, 'not_found');
  if (!(await claimSetup())) throw new HttpError(409, 'setup_in_progress');

  const recoveryCode = newRecoveryCode();
  let org = null;
  let key = null;
  let account = null;
  try {
    // A second look, now that this request holds the slot: a workspace made by hand (SQL, a script) also closes setup.
    // SYSTEM: first-run setup (cv_orgs is a global table)
    if ((await runAsSystem(() => db.select('cv_orgs', 'select=id&limit=1'))).length) throw new HttpError(404, 'not_found');
    // SYSTEM: first-run setup creates the workspace row (cv_orgs is a global table)
    [org] = await runAsSystem(() => db.insert('cv_orgs', { name: ws, status: 'active' }));
    if (!isUuid(org?.id)) throw new Error('Workspace insert returned no row.');
    key = await runAsOrg(org.id, () => insertAccountKey({ name: person, role: 'admin', team_id: null, perms: null }));
    account = await insertAccount({ org_id: org.id, key_id: key.id, email: mail, name: person, pw_hash, recoveryCode });
    // The person who sets the install up is the owner of its workspace (lib/owner.js).
    if (!(await setOwner(org.id, key.id, { onlyIfNone: true }))) throw new Error('Owner not written.');
    // SYSTEM: the slot now names the workspace it made (it goes with the workspace: on delete cascade)
    await runAsSystem(() => db.update('cv_setup', 'id=eq.1', { org_id: org.id }));
  } catch (e) {
    await undo({ org, key });
    await releaseSetup();
    throw e;
  }
  knownWorkspace = true;
  return { recoveryCode, org, key, account };
}

/**
 * POST /api/auth/setup { token, workspace, name, email, password }. The first-run setup of a fresh install:
 * works only while the database has no workspace, and only with the installer's SETUP_TOKEN.
 * -> { cookie, recoveryCode, org, key, account }
 */
export async function setup(who, body) {
  const attempt = await reserveSetup(who.ip); // counted before anything is looked at; given back for the right token
  if (await workspaceExists()) throw new HttpError(404, 'not_found');
  const expected = setupToken();
  if (!expected) throw new HttpError(503, 'setup_token_missing', { message: 'SETUP_TOKEN is not set on the server. Set it, redeploy and try again.' });
  const given = typeof body.token === 'string' ? body.token.trim() : '';
  // Both sides are hashed first: the comparison takes the same time whatever the length of what was typed.
  if (!safeEqual(hashKey(`setup:${given}`), hashKey(`setup:${expected}`))) {
    await failed(who.ip, 'setup');
    throw new HttpError(403, 'bad_setup_token', { field: 'token' });
  }
  await attempt.release();
  const made = await createFirstWorkspace(body);
  const session = await runAsOrg(made.org.id, async () => {
    const s = await createSession(made.key, { ip: who.ip, ua: who.ua });
    await activity(who, made.key, 'setup', made.org.name);
    return s;
  });
  return { cookie: session.cookie, ...made };
}

/**
 * POST /api/auth/login. Every wrong combination gets the same 401 `bad_login`, at the same cost.
 * -> { cookie, org, key, account }
 */
export async function login(who, body) {
  const email = normEmail(body.email);
  // The attempt is counted BEFORE the password is looked at (atomic): of N guesses sent at the same moment at
  // most LOGIN_LIMITS.pair[0].max are ever checked. 429 `locked` from here = nothing was checked.
  const attempt = await reserveSignIn(who.ip, email);
  const acc = await accountByEmail(email);
  // Past the ceiling for this e-mail (failures from many addresses): only an address the account has signed in
  // from before still reaches the password check, so the real person at their usual place is not shut out.
  if (attempt.emailFull && !isKnownIp(acc, who.ip)) throw new HttpError(429, 'locked', { retryAfterSec: attempt.emailWait });
  const right = await passwordMatches(body.password, acc?.pw_hash || null);
  if (!acc || !right) {
    await failed(who.ip, emailIdent(email));
    if (acc && isUuid(acc.org_id)) {
      // A known account: its own workspace sees the attempt (bounded by the limits above).
      await runAsOrg(acc.org_id, () => activity(who, { id: acc.key_id, name: acc.name }, 'login_failed', 'wrong password'));
    } else {
      // An unknown address costs the same number of database round trips as a known one.
      // SYSTEM: timing filler for the sign-in of an unknown address (reads nothing)
      await runAsSystem(() => db.one('cv_orgs', `select=id&id=eq.${NIL}`)).catch(() => null);
    }
    throw new HttpError(401, 'bad_login');
  }
  // The password was right. An account that may not be used still gets the generic answer.
  const found = await accountContext(acc);
  if (!found) {
    await failed(who.ip, emailIdent(email));
    throw new HttpError(401, 'bad_login');
  }
  const { key, org } = found;
  await attempt.release(); // the password was right: this attempt does not count against anybody
  const blocked = orgBlock(org);
  if (blocked) throw new HttpError(403, blocked); // 'workspace_suspended', only ever after a correct password
  await recordLoginAttempt(bucket(who.ip), emailIdent(email), true);
  const session = await runAsOrg(org.id, async () => {
    const s = await createSession(key, { ip: who.ip, ua: who.ua });
    await db.update('cv_keys', { id: key.id }, { last_used_at: nowIso(), last_used_ip: who.ip || null, last_used_city: who.city || null });
    invalidateKey(key.id);
    await activity(who, key, 'login', 'e-mail');
    return s;
  });
  try {
    // SYSTEM: cv_accounts is a global table; this is the account that just signed in
    // known_ips: keyed hashes of the last few addresses this account signed in from (never an address in clear)
    const tag = knownIpTag(acc, who.ip);
    const known_ips = [tag, ...(Array.isArray(acc.known_ips) ? acc.known_ips : []).filter((t) => typeof t === 'string' && t !== tag)].slice(0, LOGIN_LIMITS.knownIps);
    await runAsSystem(() => db.update('cv_accounts', { id: acc.id }, { last_login_at: nowIso(), known_ips }));
  } catch (e) {
    console.error('[account] last_login_at not written:', e?.message);
  }
  return { cookie: session.cookie, org, key, account: acc };
}

/** POST /api/auth/join-info. What a link is for, without using it. Works for both kinds of link. */
export async function linkInfo(who, body) {
  const attempt = await reserveLink(who.ip);
  const token = typeof body.token === 'string' ? body.token.trim() : '';
  const kind = tokenKind(token);
  const invite = kind ? await findInvite(token, kind) : null;
  let out = null;
  if (invite && kind === 'member') {
    const m = await memberInviteContext(invite);
    if (m) out = { ok: true, kind, workspace: m.org.name, role: m.role, team: m.team?.name || null, email: invite.email_lc || null, expiresAt: invite.expires_at };
  }
  if (invite && kind === 'reset') {
    if (await resetInviteContext(invite)) out = { ok: true, kind, expiresAt: invite.expires_at };
  }
  if (!out) {
    await failed(who.ip, 'link');
    throw new HttpError(404, 'invite_invalid');
  }
  await attempt.release();
  return out;
}

/**
 * POST /api/auth/join. A member invite becomes a key (role / team / perms exactly as the invite says, nothing
 * from the request), an account and a session in the invite's workspace.
 * -> { cookie, recoveryCode, org, key, account }
 */
export async function join(who, body) {
  const name = cleanText(body.name, 60);
  const email = normEmail(body.email);
  if (!name) throw new HttpError(400, 'name_required', { field: 'name' });
  if (!email) throw new HttpError(400, 'invalid_email', { field: 'email' });
  const generic = passwordProblem(body.password, { email, name });
  if (generic) throw weak(generic);
  const attempt = await reserveLink(who.ip); // kept unless the join succeeds: every refusal below is counted
  // The same scrypt run for every request that gets this far, whatever the link or the address turn out to be.
  const pw_hash = await hashPassword(body.password);

  // One answer for every reason a join cannot go through: a dead link, a link made for another address, AND an
  // address that already has an account in ANY workspace. A member link is made by a workspace admin, so a
  // separate "this address is taken" would tell that admin who has an account elsewhere in the deployment.
  const refuse = async () => {
    await failed(who.ip, 'join');
    throw new HttpError(403, 'invite_invalid');
  };
  let invite = await findInvite(body.token, 'member');
  if (invite?.email_lc && invite.email_lc !== email) invite = null;
  const m = invite ? await memberInviteContext(invite) : null;
  if (!m) return refuse();
  const { org, role, team, perms } = m;
  const problem = passwordProblem(body.password, { email, name, workspace: org.name });
  if (problem) throw weak(problem);
  // The workspace's own cap on keys (lib/limits.js), counted inside that workspace, BEFORE the address is looked
  // at: a full workspace cannot be used to ask about addresses for free.
  await runAsOrg(org.id, async () => assertBelow('keys', await db.count('cv_keys', 'revoked_at=is.null')));
  // Decided here, at join time, and answered like a dead link (the link itself stays usable for another address).
  if (await accountByEmail(email)) return refuse();
  const usedAt = await consumeInvite(invite);
  if (!usedAt) return refuse();

  const recoveryCode = newRecoveryCode();
  let key = null;
  let account = null;
  try {
    key = await runAsOrg(org.id, () => insertAccountKey({ name, role, team_id: team?.id || null, perms }));
    account = await insertAccount({ org_id: org.id, key_id: key.id, email, name, pw_hash, recoveryCode });
  } catch (e) {
    await undo({ key, orgId: org.id });
    await releaseInvite(invite, usedAt);
    if (isUnique(e)) return refuse(); // lost a race for the same address: the same generic answer
    throw e;
  }
  await markUsedBy(invite, account.id);
  await attempt.release();
  const session = await runAsOrg(org.id, async () => {
    const s = await createSession(key, { ip: who.ip, ua: who.ua });
    await activity(who, key, 'invite_used', `joined as ${role}${team ? ` · ${team.name}` : ''}`);
    return s;
  });
  return { cookie: session.cookie, recoveryCode, org, key, account };
}

/** Every unused reset link of an account stops working (whoever made it). Called whenever the password
 *  changes: a link that was issued for the OLD situation must not be a way back in afterwards. Never throws
 *  for the caller's sake... except that it does: a password change whose old links could not be cancelled is
 *  reported as failed, so nobody believes a link is dead when it is not. */
async function cancelResetLinks(acc) {
  // SYSTEM: cv_invites is a global table; the filter names the account AND its workspace
  await runAsSystem(() => db.remove('cv_invites', `kind=eq.reset&account_id=eq.${enc(acc.id)}&org_id=eq.${enc(acc.org_id)}&used_at=is.null`));
}

/** Writes the new password and a new recovery code, and cancels the account's unused reset links. `match` =
 *  extra filter that must still hold (single use of the old recovery code; the caller's own key).
 *  -> the new recovery code, or null (nothing matched). The callers end the sessions. */
async function setPassword(acc, pw_hash, match = '') {
  const recoveryCode = newRecoveryCode();
  const at = nowIso();
  // SYSTEM: cv_accounts is a global table; the row is the one the recovery code / reset link / own password proved
  const rows = await runAsSystem(() =>
    db.update('cv_accounts', `id=eq.${enc(acc.id)}&org_id=eq.${enc(acc.org_id)}${match ? `&${match}` : ''}`, { pw_hash, pw_changed_at: at, recovery_hash: recoveryHash(recoveryCode), recovery_changed_at: at }),
  );
  if (rows.length !== 1) return null;
  await cancelResetLinks(acc);
  return recoveryCode;
}

/** POST /api/auth/reset { email, recoveryCode, newPassword } -> { recoveryCode } (the NEW one). */
export async function resetWithCode(who, body) {
  const email = normEmail(body.email);
  const generic = passwordProblem(body.newPassword);
  if (generic) throw weak(generic);
  // Its own counters (per e-mail + address, and per address), reserved before the code is compared: failed
  // sign-ins, from this address or any other, never stand between a person and their recovery code.
  const attempt = await reserveCode(who.ip, email);
  const acc = await accountByEmail(email);
  const code = typeof body.recoveryCode === 'string' ? body.recoveryCode.replace(/\s+/g, '') : '';
  // Always one comparison of two hashes, whether or not the account exists.
  const right = safeEqual(recoveryHash(code), acc?.recovery_hash || recoveryHash('none')) && RECOVERY_RE.test(code) && Boolean(acc?.recovery_hash);
  if (!right) {
    await failed(who.ip, 'code');
    throw new HttpError(401, 'bad_reset');
  }
  const found = await accountContext(acc);
  if (!found) {
    await failed(who.ip, 'code');
    throw new HttpError(401, 'bad_reset');
  }
  await attempt.release(); // the code was right
  // Checks that depend on the account come only after the code was proven (they would describe the account).
  const problem = passwordProblem(body.newPassword, { email, name: acc.name, workspace: found.org.name });
  if (problem) throw weak(problem);
  const pw_hash = await hashPassword(body.newPassword);
  const recoveryCode = await setPassword(acc, pw_hash, `recovery_hash=eq.${enc(acc.recovery_hash)}`);
  if (!recoveryCode) throw new HttpError(401, 'bad_reset'); // the same code used twice at once
  await runAsOrg(acc.org_id, async () => {
    await revokeKeySessions(acc.key_id);
    await activity(who, found.key, 'password_reset', 'recovery code');
  });
  return { recoveryCode };
}

/** A reset link is usable when its account is (same workspace as the link) and its maker still has the right
 *  to make it: an active admin of that workspace. */
async function resetInviteContext(invite) {
  if (!invite || invite.kind !== 'reset' || !isUuid(invite.account_id) || !isUuid(invite.org_id)) return null;
  if (!(await liveCreator(invite))) return null;
  // SYSTEM: reset link checked before sign-in; the account must be of the workspace the link was made in
  const acc = await runAsSystem(() => db.one('cv_accounts', `select=*&id=eq.${enc(invite.account_id)}&org_id=eq.${enc(invite.org_id)}`));
  const found = await accountContext(acc);
  return found ? { acc, ...found } : null;
}

/** POST /api/auth/reset-token { token, newPassword } -> { recoveryCode } (the NEW one). */
export async function resetWithToken(who, body) {
  const generic = passwordProblem(body.newPassword);
  if (generic) throw weak(generic);
  const attempt = await reserveLink(who.ip);
  const invite = await findInvite(body.token, 'reset');
  const found = invite ? await resetInviteContext(invite) : null;
  if (!found) {
    await failed(who.ip, 'reset');
    throw new HttpError(401, 'bad_reset');
  }
  await attempt.release(); // the link was right
  const { acc, key, org } = found;
  const problem = passwordProblem(body.newPassword, { email: acc.email_lc, name: acc.name, workspace: org.name });
  if (problem) throw weak(problem);
  const pw_hash = await hashPassword(body.newPassword);
  const usedAt = await consumeInvite(invite);
  if (!usedAt) throw new HttpError(401, 'bad_reset');
  let recoveryCode = null;
  try {
    recoveryCode = await setPassword(acc, pw_hash);
  } catch (e) {
    await releaseInvite(invite, usedAt);
    throw e;
  }
  if (!recoveryCode) {
    await releaseInvite(invite, usedAt);
    throw new HttpError(401, 'bad_reset');
  }
  await markUsedBy(invite, acc.id);
  await runAsOrg(acc.org_id, async () => {
    await revokeKeySessions(acc.key_id);
    await activity(who, key, 'password_reset', 'reset link');
  });
  return { recoveryCode };
}

/* ---------- signed-in flows. Called inside runAsOrg(key.org_id) by the handler; `key` = ctx.key ---------- */

const adminOnly = (key) => {
  if (key?.role !== 'admin') throw new HttpError(403, 'admin_only');
};

/** The account of the caller, or 409 `no_account` (the session was made with a raw access key). */
async function ownAccount(key) {
  const acc = await accountForKey(key);
  if (!acc || acc.disabled_at) throw new HttpError(409, 'no_account'); // a disabled account changes nothing
  return acc;
}

/** "Type your current password" for a signed-in caller. Counted per key (not per e-mail and not per address:
 *  nobody outside can lock a signed-in person out of their own settings, and a wrong password here holds back
 *  nobody else behind the same address). The try is reserved BEFORE the password is checked, in the key's
 *  atomic counter (lib/limits.js reservePasswordTry: 5 in 10 minutes, 20 a day, shared with every other "type
 *  your password again" check): a stolen session cannot burst-guess its way through. 429 `locked`. */
async function requirePassword(key, acc, password, who) {
  const release = await reservePasswordTry(key.id, 'locked');
  if (await passwordMatches(password, acc.pw_hash)) return release();
  await activity(who, key, 'password_check_failed', 'account');
  throw new HttpError(403, 'bad_password', { field: 'current' });
}

/** GET /api/account */
export async function profile(key, org) {
  const acc = await accountForKey(key);
  return {
    hasAccount: Boolean(acc),
    name: acc?.name || key.name,
    email: acc?.email_lc || null,
    role: key.role,
    teamId: key.team_id || null,
    workspace: { id: org.id, name: org.name, plan: org.plan || null },
    hasRecovery: Boolean(acc?.recovery_hash),
    passwordChangedAt: acc?.pw_changed_at || null,
    // when the recovery code was last replaced: a date the person does not recognise means somebody else did it
    recoveryChangedAt: acc?.recovery_changed_at || null,
    isOwner: Boolean(acc) && (await ownerKeyId(org.id)) === key.id,
  };
}

/**
 * POST /api/account/password { current, next } -> { recoveryCode } (a NEW one, shown once).
 * Changing the password is what a person does when they think somebody else got in. So everything that
 * somebody else could still hold goes with it: every other session of the caller ends, the recovery code is
 * replaced (the old one, which an intruder may have rotated to their own, stops working) and every unused
 * reset link for the account is cancelled.
 */
export async function changePassword(key, org, who, body) {
  const acc = await ownAccount(key);
  await requirePassword(key, acc, body.current, who);
  const problem = passwordProblem(body.next, { email: acc.email_lc, name: acc.name, workspace: org.name, current: body.current });
  if (problem) throw weak(problem);
  const pw_hash = await hashPassword(body.next);
  // the extra filter names the caller's own key: the account row must still be the caller's
  const recoveryCode = await setPassword({ id: acc.id, org_id: key.org_id }, pw_hash, `key_id=eq.${enc(key.id)}`);
  if (!recoveryCode) throw new HttpError(409, 'no_account');
  await revokeOtherSessions(key.id, key.session_id);
  return { recoveryCode };
}

/** POST /api/account/recovery { password } -> a new recovery code (the old one stops working). */
export async function rotateRecovery(key, who, body) {
  const acc = await ownAccount(key);
  await requirePassword(key, acc, body.password, who);
  const recoveryCode = newRecoveryCode();
  // SYSTEM: cv_accounts is a global table; the filter names the caller's own account, key and workspace
  const rows = await runAsSystem(() =>
    db.update('cv_accounts', `id=eq.${enc(acc.id)}&key_id=eq.${enc(key.id)}&org_id=eq.${enc(key.org_id)}`, { recovery_hash: recoveryHash(recoveryCode), recovery_changed_at: nowIso() }),
  );
  if (rows.length !== 1) throw new HttpError(409, 'no_account');
  return { recoveryCode };
}

const inviteOut = (row, teams, keys) => ({
  id: row.id,
  role: row.role,
  teamId: row.team_id || null,
  teamName: teams.get(row.team_id)?.name || null,
  perms: cleanPerms(row.perms, row.role),
  email: row.email_lc || null,
  note: row.note || '',
  createdBy: keys.get(row.created_by)?.name || null,
  createdAt: row.created_at,
  expiresAt: row.expires_at,
});

/** The caller's workspace's pending links of `kinds`. cv_invites is global: the workspace filter is explicit. */
async function pendingInvites(org, kinds, now = Date.now()) {
  // SYSTEM: cv_invites is a global table; pinned to the caller's workspace (the context the handler set)
  return runAsSystem(() =>
    db.select('cv_invites', `select=*&org_id=eq.${enc(org)}&kind=in.(${kinds.join(',')})&used_at=is.null&expires_at=gt.${enc(nowIso(now))}&order=created_at.desc&limit=500`),
  );
}

/** POST /api/invites { role, teamId?, perms?, note?, days?, email? } (admin) -> { id, token, expiresAt, ... } */
export async function createMemberInvite(key, body, now = Date.now()) {
  adminOnly(key);
  const org = requireOrg();
  const role = body.role === 'admin' ? 'admin' : body.role === 'team' ? 'team' : null;
  if (!role) throw new HttpError(400, 'invalid_role', { field: 'role' });
  let team = null;
  if (role === 'team') {
    if (!isUuid(body.teamId)) throw new HttpError(400, 'team_required', { field: 'teamId' });
    // Workspace context: lib/db.js pins this to the caller's workspace, another workspace's team is not found.
    team = await db.one('cv_teams', `select=id,name&id=eq.${enc(body.teamId)}`);
    if (!team) throw new HttpError(400, 'team_required', { field: 'teamId' });
  }
  const perms = grantable(key, role, body.perms);
  const days = inviteDays(body.days);
  const email_lc = body.email ? normEmail(body.email) : '';
  if (body.email && !email_lc) throw new HttpError(400, 'invalid_email', { field: 'email' });
  if ((await pendingInvites(org, ['member'], now)).length >= MAX_PENDING_INVITES) throw new HttpError(409, 'too_many_invites', { max: MAX_PENDING_INVITES });
  const token = newToken('member');
  const expires_at = nowIso(now + days * DAY);
  // SYSTEM: cv_invites is a global table; org_id is the caller's workspace context, created_by the caller's key
  const [row] = await runAsSystem(() =>
    db.insert('cv_invites', {
      kind: 'member',
      token_hash: tokenHash(token),
      org_id: org,
      team_id: team?.id || null,
      role,
      perms,
      email_lc: email_lc || null,
      note: cleanText(body.note, 200) || null,
      created_by: key.id,
      expires_at,
      used_at: null,
      used_by: null,
    }),
  );
  if (!row?.id) throw new Error('Invite insert returned no row.');
  return { token, team, days, invite: inviteOut(row, new Map(team ? [[team.id, team]] : []), new Map([[key.id, key]])) };
}

/** GET /api/invites (admin) -> { invites: [...member links], resets: [...reset links] }, all still usable. */
export async function listInvites(key) {
  adminOnly(key);
  const org = requireOrg();
  const [rows, teams, keys] = await Promise.all([pendingInvites(org, ['member', 'reset']), db.select('cv_teams', 'select=id,name'), db.select('cv_keys', 'select=id,name')]);
  const teamMap = new Map(teams.map((t) => [t.id, t]));
  const keyMap = new Map(keys.map((k) => [k.id, k]));
  const resetRows = rows.filter((r) => r.kind === 'reset');
  let accounts = new Map();
  if (resetRows.length) {
    // SYSTEM: cv_accounts is a global table; pinned to the caller's workspace
    const accs = await runAsSystem(() => db.select('cv_accounts', `select=id,key_id,name,email_lc&org_id=eq.${enc(org)}`));
    accounts = new Map(accs.map((a) => [a.id, a]));
  }
  return {
    invites: rows.filter((r) => r.kind === 'member').map((r) => inviteOut(r, teamMap, keyMap)),
    resets: resetRows.map((r) => ({
      id: r.id,
      keyId: accounts.get(r.account_id)?.key_id || null,
      name: accounts.get(r.account_id)?.name || null,
      email: accounts.get(r.account_id)?.email_lc || null,
      createdBy: keyMap.get(r.created_by)?.name || null,
      createdAt: r.created_at,
      expiresAt: r.expires_at,
    })),
  };
}

/** DELETE /api/invites/:id (admin). Only an unused member / reset link of the caller's workspace. */
export async function deleteInvite(key, id) {
  adminOnly(key);
  const org = requireOrg();
  if (!isUuid(id)) throw new HttpError(404, 'not_found');
  // SYSTEM: cv_invites is a global table; the filter pins the caller's workspace, so another workspace's link is "not found"
  const gone = await runAsSystem(() => db.remove('cv_invites', `id=eq.${enc(id)}&org_id=eq.${enc(org)}&kind=in.(member,reset)&used_at=is.null`));
  if (gone.length !== 1) throw new HttpError(404, 'not_found');
  return gone[0];
}

/** The workspace's owner ("first admin" in the API): the key cv_orgs.owner_key_id names (lib/owner.js). It is a
 *  stored fact, not "the oldest admin that is still active": nobody becomes it by revoking somebody else. */
const firstAdminId = () => ownerKeyId();

/** GET /api/accounts (admin): the people of the caller's workspace who sign in by e-mail. */
export async function listAccounts(key) {
  adminOnly(key);
  const org = requireOrg();
  const [keys, teams, first] = await Promise.all([db.select('cv_keys', 'select=*'), db.select('cv_teams', 'select=id,name'), firstAdminId()]);
  // SYSTEM: cv_accounts is a global table; pinned to the caller's workspace
  const accs = await runAsSystem(() => db.select('cv_accounts', `select=*&org_id=eq.${enc(org)}&order=created_at.asc`));
  const keyMap = new Map(keys.map((k) => [k.id, k]));
  const teamMap = new Map(teams.map((t) => [t.id, t]));
  const out = [];
  for (const a of accs) {
    const k = keyMap.get(a.key_id);
    if (!k) continue;
    const active = keyStatus(k) === 'active' && !a.disabled_at;
    out.push({
      keyId: k.id,
      name: a.name,
      email: a.email_lc,
      role: k.role,
      teamId: k.team_id || null,
      teamName: teamMap.get(k.team_id)?.name || null,
      status: a.disabled_at ? 'disabled' : keyStatus(k),
      isYou: k.id === key.id,
      firstAdmin: k.id === first,
      owner: k.id === first,
      canReset: active && k.id !== key.id && k.id !== first && (k.role !== 'admin' || key.id === first),
      // the owner may hand the workspace to another admin who signs in by e-mail and whose key does not run out
      canMakeOwner: key.id === first && active && k.id !== key.id && k.role === 'admin' && !k.expires_at,
      createdAt: a.created_at,
      lastLoginAt: a.last_login_at || null,
    });
  }
  return { accounts: out };
}

/**
 * POST /api/accounts/:keyId/reset-link (admin): a one-time link with which a member of the SAME workspace sets
 * a new password. Another admin's account only by the workspace's first admin; never one's own.
 * -> { token, expiresAt, target: { keyId, name } }
 */
export async function createResetLink(key, targetKeyId, now = Date.now()) {
  adminOnly(key);
  const org = requireOrg();
  if (!isUuid(targetKeyId)) throw new HttpError(404, 'not_found');
  if (targetKeyId === key.id) throw new HttpError(400, 'own_account');
  // Workspace context: a key of another workspace is not found here.
  const target = await db.one('cv_keys', `select=*&id=eq.${enc(targetKeyId)}`);
  if (!target || keyStatus(target) !== 'active') throw new HttpError(404, 'not_found');
  // SYSTEM: cv_accounts is a global table; the filter names the target key AND the caller's workspace
  const acc = await runAsSystem(() => db.one('cv_accounts', `select=*&key_id=eq.${enc(target.id)}&org_id=eq.${enc(org)}`));
  if (!acc || acc.disabled_at) throw new HttpError(404, 'no_account');
  // Another admin's account: the owner only. The owner's own account: nobody (the owner uses the recovery code).
  const owner = await firstAdminId();
  if (target.id === owner || (target.role === 'admin' && owner !== key.id)) throw new HttpError(403, 'first_admin_only');
  const token = newToken('reset');
  const expires_at = nowIso(now + RESET_LINK_HOURS * 3600e3);
  // SYSTEM: cv_invites is a global table; an older unused link for the same account stops working, then the new
  // one is written with the caller's workspace and key
  const row = await runAsSystem(async () => {
    await db.remove('cv_invites', `kind=eq.reset&account_id=eq.${enc(acc.id)}&org_id=eq.${enc(org)}&used_at=is.null`);
    const [r] = await db.insert('cv_invites', { kind: 'reset', token_hash: tokenHash(token), org_id: org, account_id: acc.id, perms: {}, created_by: key.id, expires_at, used_at: null, used_by: null });
    return r;
  });
  if (!row?.id) throw new Error('Invite insert returned no row.');
  return { id: row.id, token, expiresAt: expires_at, target: { keyId: target.id, name: acc.name } };
}

/**
 * POST /api/accounts/:keyId/make-owner { password } (the owner only): hands the workspace to another admin.
 * The only way ownership ever moves. The caller must BE the owner and prove it with the account password in
 * this same request; the new owner must be an active admin of the same workspace who signs in by e-mail (an
 * access key cannot own a workspace) and whose key has no expiry. The old owner stays an ordinary admin.
 * -> { owner: { keyId, name } }
 */
export async function transferOwnership(key, who, targetKeyId, body) {
  adminOnly(key);
  const org = requireOrg();
  if (!isUuid(targetKeyId)) throw new HttpError(404, 'not_found');
  if ((await ownerKeyId()) !== key.id) throw new HttpError(403, 'owner_only');
  if (targetKeyId === key.id) throw new HttpError(400, 'own_account');
  const acc = await ownAccount(key);
  await requirePassword(key, acc, body.password, who);
  // Workspace context: a key of another workspace is not found here.
  const target = await db.one('cv_keys', `select=*&id=eq.${enc(targetKeyId)}`);
  if (!target) throw new HttpError(404, 'not_found');
  // SYSTEM: cv_accounts is a global table; the filter names the target key AND the caller's workspace
  const targetAcc = await runAsSystem(() => db.one('cv_accounts', `select=id,org_id,key_id,name,disabled_at&key_id=eq.${enc(target.id)}&org_id=eq.${enc(org)}`));
  const reason = target.role !== 'admin' ? 'not_admin' : keyStatus(target) !== 'active' ? 'not_active' : target.expires_at ? 'key_expires' : !targetAcc || targetAcc.disabled_at ? 'no_account' : null;
  if (reason) throw new HttpError(409, 'not_eligible', { reason });
  // One statement that only matches while the caller still is the owner (two transfers at once: one wins).
  if (!(await moveOwner(org, key.id, target.id))) throw new HttpError(409, 'owner_changed');
  // A reset link somebody made for the new owner's account before now must not outlive the change.
  await cancelResetLinks(targetAcc).catch((e) => console.error('[account] reset links of the new owner not cancelled:', e?.message));
  await activity(who, key, 'owner_transferred', `ownership handed to ${cleanText(targetAcc.name, 60)}`);
  return { owner: { keyId: target.id, name: targetAcc.name } };
}

/** GET /api/onboarding (admin) -> { steps: { channel, team, invite, gemini, nexlev }, done } from counts. */
export async function onboarding(key) {
  adminOnly(key);
  const org = requireOrg();
  const [channels, teams, keys, gemini, nexlev] = await Promise.all([
    db.count('cv_channels'),
    db.count('cv_teams'),
    db.count('cv_keys'),
    db.count('cv_ai_keys', 'provider=eq.gemini'),
    db.count('cv_nexlev_accounts'),
  ]);
  // SYSTEM: cv_invites is a global table; pinned to the caller's workspace
  const invites = await runAsSystem(() => db.count('cv_invites', `org_id=eq.${enc(org)}&kind=eq.member`));
  const steps = { channel: channels > 0, team: teams > 0, invite: invites > 0 || keys > 1, gemini: gemini > 0, nexlev: nexlev > 0 };
  return { steps, done: Object.values(steps).every(Boolean) };
}
