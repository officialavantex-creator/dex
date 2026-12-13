// A workspace's own data lifecycle: take everything out (export), close the workspace (delete, purged for
// real 7 days later), and how long the activity log is kept (retention).
//
// All three are for a workspace admin who proves it again with the ACCOUNT PASSWORD in the request body: a
// stolen session cookie alone can neither download every password in clear, nor close the workspace, nor
// shorten the log that would show what a thief did. Someone signed in with a raw access key has no password
// and is refused (`password_login_required`).
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { promisify } from 'node:util';
import { db, enc, TenantError, clientError } from './db.js';
import { runAsOrg, runAsSystem, requireOrg, TENANT_TABLES } from './tenant.js';
import { decrypt } from './crypto.js';
import { HttpError } from './http-error.js';
import { invalidateSession } from './auth.js';
import { getOrg, invalidateOrg, activeOrgs } from './orgs.js';
import { spendFixed, purgeRate, reservePasswordTry, PW_TRIES } from './limits.js';
import { ownerKeyId } from './owner.js';
import { isUuid } from './auth.js';
import { BRAND, brandFileSlug } from './brand.js';
import { SECURITY_HEADERS } from './headers.js';

const DAY = 86400000;
const iso = (ms = Date.now()) => new Date(ms).toISOString();
const str = (v, max) => (v == null ? '' : String(v).trim().slice(0, max));

export const EXPORTS_PER_DAY = 3;
/** Days between "close the workspace" and the real erase. Within them the installer can bring it back with one
 *  SQL statement in the database's own console (SETUP-FOR-CLAUDE.md, "Useful database statements"). */
export const PURGE_AFTER_DAYS = 7;

/** The account behind an authenticated key (with its password hash), or null. */
async function accountForKey(key, cols) {
  if (!isUuid(key?.id) || !isUuid(key?.org_id)) return null;
  // SYSTEM: cv_accounts is a global table; the row is looked up by the authenticated key and its workspace
  return runAsSystem(() => db.one('cv_accounts', `select=${cols}&key_id=eq.${enc(key.id)}&org_id=eq.${enc(key.org_id)}`));
}
export const RETENTION = Object.freeze({ default: 180, min: 30, max: 730 });
/** Wrong passwords on these routes, per key: 5 in 10 minutes, 20 in a day (lib/limits.js, one counter per key
 *  for every "type your password again" check of the app). */
export { PW_TRIES };

/* ---------- the password, again ---------- */

const scrypt = promisify(crypto.scrypt);
const PW_HASH_RE = /^scrypt\$(\d{1,7})\$(\d{1,2})\$(\d{1,2})\$([A-Za-z0-9_-]{22,86})\$([A-Za-z0-9_-]{43})$/;

/**
 * password + a stored 'scrypt$N$r$p$<salt>$<hash>' -> true | false. The SAME rules as lib/account.js, which
 * writes these hashes (that file is not imported here; test/lifecycle.test.js checks the two stay in step):
 * the password is NFKC-normalised, salt and hash are base64url, the salt's bytes are fed to scrypt, and the
 * cost numbers are bounded so a broken row cannot make one request burn memory. Never throws.
 */
export async function verifyPassword(password, stored) {
  try {
    if (typeof password !== 'string' || !password || password.length > 1024) return false;
    const m = PW_HASH_RE.exec(String(stored || ''));
    if (!m) return false;
    const [N, r, p] = [Number(m[1]), Number(m[2]), Number(m[3])];
    if (N < 2 ** 14 || N > 2 ** 18 || (N & (N - 1)) !== 0 || r < 8 || r > 16 || p < 1 || p > 4) return false;
    const want = Buffer.from(m[5], 'base64url');
    const got = await scrypt(password.normalize('NFKC'), Buffer.from(m[4], 'base64url'), want.length, { N, r, p, maxmem: 256 * N * r * p });
    return got.length === want.length && crypto.timingSafeEqual(got, want);
  } catch {
    return false;
  }
}

/** One cv_activity row for the current workspace that MUST exist before the work it describes: throws when
 *  the insert fails (ctx.log never throws, which is right for ordinary rows and wrong for these). */
async function activityStrict(ctx, action, detail = '') {
  await db.insert(
    'cv_activity',
    { key_id: ctx.key?.id || null, key_name: ctx.key?.name || 'system', team_id: ctx.key?.team_id || null, action, channel_id: null, channel_title: null, ip: ctx.ip || null, city: ctx.city || null, ua: str(ctx.ua, 300) || null, detail: str(detail, 500) || null },
    { returning: false },
  );
}

/**
 * Admin + account + the right password in body.password, or throws:
 *   403 forbidden (not an admin) · 403 password_login_required (signed in with an access key: no account)
 *   400 password_required · 429 too_many_attempts { limit: 'passwordTries', max, retryAfterSec } · 403 wrong_password
 * -> the caller's account row (without the hash).
 */
export async function confirmPassword(ctx, body) {
  requireOrg();
  if (!ctx.isAdmin) throw new HttpError(403, 'forbidden');
  const account = await accountForKey(ctx.key, 'id,org_id,key_id,email_lc,name,pw_hash,disabled_at');
  if (!account || account.disabled_at) throw new HttpError(403, 'password_login_required');
  const password = body?.password;
  if (typeof password !== 'string' || !password) throw new HttpError(400, 'password_required');
  // The try is reserved BEFORE the password is checked, by the atomic counter: of N wrong passwords sent at the
  // same moment at most PW_TRIES.short are checked at all (a count read first would have let every one through).
  // When the try cannot be counted the request fails instead of checking. A wrong password keeps its try.
  const release = await reservePasswordTry(ctx.key.id); // LimitError 429 too_many_attempts
  if (!(await verifyPassword(password, account.pw_hash))) {
    await ctx.log('password_check_failed', ctx.path);
    throw new HttpError(403, 'wrong_password');
  }
  await release();
  const { pw_hash: _never, ...safe } = account;
  return safe;
}

/* ---------- export ---------- */

// Tables that are not the customer's data: live sessions, 10-minute OAuth state, counters, UI state.
const EXPORT_SKIP = new Set(['cv_sessions', 'cv_nexlev_pending', 'cv_rate', 'cv_celebrate_seen']);
// Columns opened with the workspace's own key: the export carries them in clear.
const EXPORT_DECRYPT = { cv_channels: 'secrets', cv_gmails: 'secrets', cv_channel_secret_history: 'old_secrets', cv_gmail_history: 'old_secrets' };
// Columns left out: hashes are of no use to the customer; the AI keys and NexLev tokens are credentials of
// OTHER services that the customer already holds there (the export says which ones exist, not their value).
const EXPORT_DROP = { cv_keys: ['key_hash'], cv_ai_keys: ['enc'], cv_nexlev_accounts: ['tokens'] };
const EXPORT_ORDER = { cv_settings: 'k.asc', cv_stats: 'channel_id.asc,day.asc', cv_research: 'niche.asc', cv_research_own: 'channel_id.asc', cv_review_facts: 'review_id.asc,vid.asc' };
const EXPORT_ROW_CAP = 500000;
/** The tables a workspace export holds, in order: every tenant table of lib/tenant.js (test/schema.test.js
 *  keeps that list equal to schema.sql) except EXPORT_SKIP. Never a global table. */
export const exportTables = () => TENANT_TABLES.filter((t) => !EXPORT_SKIP.has(t));

function exportRow(table, row, problems) {
  const out = {};
  const sealed = EXPORT_DECRYPT[table];
  const drop = EXPORT_DROP[table] || [];
  for (const [k, v] of Object.entries(row)) {
    if (k === 'org_id' || k.endsWith('_hash') || drop.includes(k)) continue;
    if (k === sealed && v != null && v !== '') {
      try {
        out[k] = decrypt(v); // only inside this workspace's context; a blob of another workspace does not open
      } catch {
        out[k] = null;
        out[`${k}_error`] = 'could_not_decrypt';
        problems[table] = (problems[table] || 0) + 1;
      }
      continue;
    }
    out[k] = v;
  }
  return out;
}

/**
 * Everything the current workspace holds, secrets in clear. Runs in the workspace context: every read is
 * pinned to the workspace by lib/db.js and by row-level security, every blob is opened with the workspace's
 * own key. Tables come from TENANT_TABLES (lib/tenant.js), so a table added later is exported too.
 */
export async function exportWorkspace(now = Date.now()) {
  const orgId = requireOrg();
  const org = await getOrg(orgId);
  const tables = {};
  const counts = {};
  const errors = {};
  const undecryptable = {};
  for (const t of exportTables()) {
    let rows;
    try {
      rows = await db.selectAll(t, `select=*&order=${EXPORT_ORDER[t] || 'id.asc'}`, EXPORT_ROW_CAP);
    } catch (e) {
      if (e instanceof TenantError) throw e;
      try {
        rows = await db.selectAll(t, 'select=*', EXPORT_ROW_CAP); // a table without the expected order column
      } catch (e2) {
        if (e2 instanceof TenantError) throw e2;
        errors[t] = clientError(e2);
        rows = [];
      }
    }
    tables[t] = rows.map((r) => exportRow(t, r, undecryptable));
    counts[t] = rows.length;
  }
  // SYSTEM: the workspace's own people (cv_accounts is global); named by the workspace of the context, no hashes
  const accounts = await runAsSystem(() => db.select('cv_accounts', `select=id,key_id,email_lc,name,created_at,last_login_at,disabled_at&org_id=eq.${enc(orgId)}&order=created_at.asc&limit=1000`)).catch((e) => {
    if (e instanceof TenantError) throw e;
    errors.cv_accounts = clientError(e);
    return [];
  });
  // field by field: whatever the database answers, no hash can ride along
  tables.cv_accounts = accounts.map((a) => ({ id: a.id, key_id: a.key_id, email: a.email_lc, name: a.name, created_at: a.created_at, last_login_at: a.last_login_at || null, disabled_at: a.disabled_at || null }));
  counts.cv_accounts = accounts.length;
  return {
    app: BRAND.slug,
    kind: 'workspace-export',
    version: 1,
    exported_at: iso(now),
    warning: 'This file holds passwords, 2FA secrets and backup codes in plain text. Keep it offline and delete it when you are done.',
    workspace: org ? { id: org.id, name: org.name, plan: org.plan, created_at: org.created_at } : { id: orgId },
    counts,
    ...(Object.keys(errors).length ? { errors } : {}),
    ...(Object.keys(undecryptable).length ? { undecryptable } : {}),
    tables,
  };
}

async function routeExport(ctx) {
  const body = await ctx.readJson(4096);
  await confirmPassword(ctx, body);
  await spendFixed('exports', EXPORTS_PER_DAY); // LimitError 429 { error: 'limit_reached', limit: 'exports', max: 3 }
  const dump = await exportWorkspace();
  const c = dump.counts;
  await activityStrict(ctx, 'workspace_export', `full export with secrets in plain text: ${c.cv_channels || 0} channels, ${c.cv_gmails || 0} gmails, ${Object.keys(c).length} tables`);
  let out = Buffer.from(JSON.stringify(dump));
  const headers = {
    ...SECURITY_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Disposition': `attachment; filename="${brandFileSlug()}-workspace-export-${dump.exported_at.slice(0, 10)}.json"`,
    'Cache-Control': 'no-store',
  };
  // Serverless answers are size-capped; JSON shrinks about 10x and the browser un-gzips by itself.
  if (/\bgzip\b/.test(String(ctx.req?.headers?.['accept-encoding'] || ''))) {
    out = zlib.gzipSync(out);
    headers['Content-Encoding'] = 'gzip';
    headers.Vary = 'Accept-Encoding';
  }
  headers['Content-Length'] = out.length;
  ctx.res.writeHead(200, headers);
  ctx.res.end(out);
  return true;
}

/* ---------- delete (close the workspace) ---------- */

async function routeDelete(ctx) {
  const orgId = requireOrg();
  const body = await ctx.readJson(4096);
  const account = await confirmPassword(ctx, body);
  // Closing the workspace signs everybody out and cannot be undone from the app: where the workspace has an owner
  // (lib/owner.js) it is the owner's decision alone. A co-admin's own password does not make it theirs.
  const owner = await ownerKeyId();
  if (owner && owner !== ctx.key.id) throw new HttpError(403, 'owner_only');
  const org = await getOrg(orgId);
  if (!org || typeof body.confirmName !== 'string' || body.confirmName.trim() !== String(org.name).trim()) throw new HttpError(400, 'name_mismatch');
  const now = Date.now();
  await activityStrict(ctx, 'workspace_delete', `workspace closed by ${account.name || 'an admin'}; data is erased on ${iso(now + PURGE_AFTER_DAYS * DAY).slice(0, 10)}`);
  // Everybody is signed out, this caller included.
  const ended = await db.update('cv_sessions', 'revoked_at=is.null', { revoked_at: iso(now) });
  for (const s of ended) invalidateSession(s.id);
  // SYSTEM: cv_orgs is a global table; the id is the workspace of the authenticated key, never from the request
  const rows = await runAsSystem(() => db.update('cv_orgs', `id=eq.${enc(orgId)}&status=neq.deleted`, { status: 'deleted', deleted_at: iso(now) }));
  invalidateOrg(orgId);
  if (!rows.length) throw new HttpError(409, 'workspace_deleted');
  ctx.clearCookie();
  return ctx.send(200, { ok: true, status: 'deleted', deleted_at: iso(now), purge_at: iso(now + PURGE_AFTER_DAYS * DAY), restore: 'installer_only' });
}

/** At most this many workspaces are erased by one run (the rest are first the next day): the list of ids
 *  travels in one query string, and each one gets its lines in the server log. */
export const PURGE_BATCH = 100;

/**
 * Erases for good every workspace that was deleted more than 7 days ago: ONE delete on cv_orgs, and every
 * table of the workspace goes with it (each org_id column is `references cv_orgs on delete cascade`, in one
 * transaction: all of it or none). A restored workspace is `active` with deleted_at null and is never matched.
 *
 * It cannot be undone, so the server log says so FIRST (one line per workspace: its id and the day it was closed,
 * nothing of its content), then the delete runs, still with the status / deleted_at filter (one restored in
 * between is spared), then one line per workspace that really went.
 * For a daily cron; sets its own context; never throws (a TenantError, which is a bug, is passed on).
 * -> { ok, purged: [org ids] } | { ok: false, error, purged: [...] }
 */
export async function purgeDeleted(now = Date.now()) {
  let purged = [];
  try {
    const before = iso(now - PURGE_AFTER_DAYS * DAY);
    const due = `status=eq.deleted&deleted_at=lt.${enc(before)}`;
    // SYSTEM: purge of workspaces whose owners closed them more than 7 days ago (cv_orgs is a global table)
    return await runAsSystem(async () => {
      const rows = await db.select('cv_orgs', `select=id,deleted_at&${due}&order=deleted_at.asc&limit=${PURGE_BATCH}`);
      const ids = rows.map((o) => o.id).filter((id) => /^[0-9a-f-]{36}$/i.test(String(id)));
      if (!ids.length) return { ok: true, purged: [] };
      for (const o of rows.filter((x) => ids.includes(x.id))) console.log(`[lifecycle] purge_due ${o.id}: closed by its owner on ${String(o.deleted_at).slice(0, 10)}, more than ${PURGE_AFTER_DAYS} days ago`);
      // the irreversible step
      const gone = await db.remove('cv_orgs', `id=in.(${ids.map(enc).join(',')})&${due}&select=id`);
      purged = gone.map((o) => o.id);
      for (const id of purged) invalidateOrg(id);
      for (const id of purged) console.log(`[lifecycle] purge ${id}: workspace erased`);
      // An install whose only workspace is gone is a fresh install again: the first-run setup may run.
      if (purged.length) (await import('./account.js')).forgetWorkspace();
      return { ok: true, purged };
    });
  } catch (e) {
    if (e instanceof TenantError) throw e;
    console.error('[lifecycle] purgeDeleted failed:', e?.message);
    return { ok: false, error: 'purge_failed', purged };
  }
}

/* ---------- retention of the activity log ---------- */

const cleanDays = (v) => {
  const n = v;
  return typeof n === 'number' && Number.isInteger(n) && n >= RETENTION.min && n <= RETENTION.max ? n : null;
};

/** How many days the current workspace keeps its activity log (cv_settings k = 'retention'). */
export async function getRetention() {
  const row = await db.one('cv_settings', 'select=v&k=eq.retention');
  return cleanDays(row?.v?.activityDays) ?? RETENTION.default;
}

/** Deletes the current workspace's activity rows older than its retention. Workspace context (a cron calls it
 *  inside eachOrg / runAsOrg). -> { days, removed } */
export async function pruneActivity(now = Date.now()) {
  requireOrg();
  const days = await getRetention();
  const gone = await db.remove('cv_activity', `at=lt.${enc(iso(now - days * DAY))}&select=id`);
  return { days, removed: gone.length };
}

async function routeRetention(ctx) {
  if (!ctx.isAdmin) throw new HttpError(403, 'forbidden');
  if (ctx.method === 'GET') return ctx.send(200, { days: await getRetention(), ...RETENTION });
  const body = await ctx.readJson(4096);
  await confirmPassword(ctx, body);
  const days = cleanDays(body.days);
  if (days === null) throw new HttpError(400, 'bad_days', { min: RETENTION.min, max: RETENTION.max });
  const before = await getRetention();
  await activityStrict(ctx, 'retention_change', `activity log kept ${days} days (was ${before})`);
  await db.insert('cv_settings', { k: 'retention', v: { activityDays: days } }, { upsert: true, onConflict: 'k', returning: false });
  return ctx.send(200, { days, ...RETENTION });
}

/* ---------- one call for the daily cron ---------- */

/**
 * The three clean-ups in one call, for a daily cron: purge workspaces deleted more than 7 days ago, drop old
 * counters, and cut each active workspace's activity log to its retention (each inside its own runAsOrg; one
 * failing workspace does not stop the others). Never throws. Numbers and ids only in the answer.
 */
export async function housekeeping({ now = Date.now(), budgetMs = 30000 } = {}) {
  const started = Date.now();
  const purged = await purgeDeleted(now);
  const rate = await purgeRate(now);
  const activity = { orgs: 0, removed: 0, failed: 0, skipped: 0 };
  try {
    const orgs = await activeOrgs();
    const first = orgs.length ? Math.floor(now / DAY) % orgs.length : 0; // nobody is always last
    for (const org of [...orgs.slice(first), ...orgs.slice(0, first)]) {
      if (Date.now() - started > budgetMs) {
        activity.skipped++;
        continue;
      }
      try {
        const r = await runAsOrg(org.id, () => pruneActivity(now));
        activity.orgs++;
        activity.removed += r.removed;
      } catch (e) {
        activity.failed++;
        console.error(`[lifecycle] activity not pruned for workspace ${org.id}:`, e?.message);
      }
    }
  } catch (e) {
    console.error('[lifecycle] housekeeping could not list workspaces:', e?.message);
    activity.error = clientError(e);
  }
  return { purged, rate, activity, ms: Date.now() - started };
}

/* ---------- router ---------- */

/** /api/workspace/export | delete | retention of a signed-in caller. -> true when answered, else false. */
export async function lifecycleRoute(ctx) {
  const p = ctx?.parts;
  if (!Array.isArray(p) || p[0] !== 'workspace' || p.length !== 2) return false;
  if (ctx.method === 'POST' && p[1] === 'export') return routeExport(ctx);
  if (ctx.method === 'POST' && p[1] === 'delete') return routeDelete(ctx);
  if ((ctx.method === 'GET' || ctx.method === 'PUT') && p[1] === 'retention') return routeRetention(ctx);
  return false;
}
