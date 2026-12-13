// Workspace ("org") context for one request or job. Contract: SECURITY.md.
// Nothing here reads an org from env, a header or a default: a context exists only because code called
// runAsOrg(<uuid from the authenticated key row>) or runAsSystem(). Without one, lib/db.js refuses to talk.
import { AsyncLocalStorage } from 'node:async_hooks';

const als = new AsyncLocalStorage();
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Thrown for every tenancy violation (no context, forged org_id, global table from a workspace, ...). It is a
 *  bug or an attack, never a user error: the handler answers 500 and logs it. */
export class TenantError extends Error {
  constructor(message) {
    super(message);
    this.name = 'TenantError';
  }
}

export const isOrgId = (v) => typeof v === 'string' && UUID_RE.test(v);

/** Run `fn` as one workspace. `orgId` must be a uuid (it comes from cv_keys.org_id / cv_sessions.org_id). */
export function runAsOrg(orgId, fn) {
  if (!isOrgId(orgId)) throw new TenantError('runAsOrg: org id must be a uuid.');
  if (typeof fn !== 'function') throw new TenantError('runAsOrg: fn missing.');
  return als.run(Object.freeze({ org: orgId.toLowerCase(), system: false }), fn);
}

/** Run `fn` in system mode (sees every workspace). Every call site carries a `// SYSTEM: <reason>` comment. */
export function runAsSystem(fn) {
  if (typeof fn !== 'function') throw new TenantError('runAsSystem: fn missing.');
  return als.run(Object.freeze({ org: null, system: true }), fn);
}

/** Run `fn` with NO context, whatever the caller had. The request entry uses it so that a route can never
 *  inherit a context it did not set itself. */
export function runDetached(fn) {
  return als.exit(fn);
}

/** -> workspace uuid, or null (system mode or no context). */
export function currentOrg() {
  return als.getStore()?.org ?? null;
}

export function isSystem() {
  return als.getStore()?.system === true;
}

export function hasContext() {
  return als.getStore() !== undefined;
}

/** -> workspace uuid; throws in system mode and without a context. */
export function requireOrg() {
  const org = currentOrg();
  if (!org) throw new TenantError(isSystem() ? 'This needs a workspace context (system mode has none).' : 'No workspace context.');
  return org;
}

/* ---------- per-workspace caches ---------- */

const caches = new Map(); // name -> Map(org -> Map)

/**
 * A Map private to the current workspace: the only allowed home for module-level state that holds customer data
 * (settings, decrypted keys, pools, rate maps). Throws in system mode and without a context.
 *   const cache = () => orgCache('settings');   cache().get('v')
 */
export function orgCache(name) {
  const org = requireOrg();
  let byOrg = caches.get(name);
  if (!byOrg) caches.set(name, (byOrg = new Map()));
  let m = byOrg.get(org);
  if (!m) byOrg.set(org, (m = new Map()));
  return m;
}

/** Forget cached state: one named cache of one workspace, a whole workspace (name = null), or one name in
 *  every workspace (orgId = null). dropOrgCache() forgets everything. */
export function dropOrgCache(name = null, orgId = null) {
  const org = orgId ? String(orgId).toLowerCase() : null;
  for (const [n, byOrg] of caches) {
    if (name && n !== name) continue;
    if (org) byOrg.delete(org);
    else byOrg.clear();
  }
}

/* ---------- table classes ---------- */

/** Tables that belong to the deployment, not to a workspace. System mode only (see SHARED_READ_TABLES).
 *  Every table of schema.sql is in this set or in TENANT_TABLES (test/schema.test.js fails otherwise). */
export const GLOBAL_TABLES = new Set([
  'cv_orgs',
  'cv_accounts',
  'cv_invites',
  'cv_kb_chunks', // schema.sql: the assistant's notes (no workspace data); NOT shared-read
  'cv_login_attempts',
  'cv_login_hits', // schema.sql: atomic sign-in counters (keyed hashes and numbers only)
  'cv_nexlev_clients',
  'cv_policy_pages',
  'cv_setup', // the first-run setup slot: at most one row (lib/account.js claimSetup)
]);

/** Global tables any workspace may READ (public data only). */
export const SHARED_READ_TABLES = new Set(['cv_policy_pages']);

/** Postgres functions db.rpc may call. They must be `security invoker` (RLS applies) and granted to anon only
 *  (test/schema.test.js checks both against schema.sql). */
export const RPC_ALLOW = new Set(['cv_rate_hit', 'cv_login_hit', 'cv_kb_search']);

/** Every table with an org_id column (schema.sql, make_tenant). A new tenant table is added here too:
 *  scripts/live-isolation.mjs attacks each one. isTenantTable() does not depend on this list (any cv_ table
 *  that is not global is treated as a tenant table: fail closed). */
export const TENANT_TABLES = Object.freeze([
  'cv_teams', 'cv_keys', 'cv_sessions', 'cv_gmails', 'cv_channels', 'cv_channel_secret_history',
  'cv_stats', 'cv_gmail_history', 'cv_gmail_requests', 'cv_alerts', 'cv_settings', 'cv_activity', 'cv_celebrate_seen',
  'cv_competitors', 'cv_research', 'cv_research_own', 'cv_research_used', 'cv_reviews', 'cv_review_facts',
  'cv_ai_keys', 'cv_nexlev_accounts', 'cv_nexlev_pending',
  'cv_finance_entries', // schema.sql
  'cv_finance_people', 'cv_finance_clients', 'cv_finance_repeats', // schema.sql
  'cv_rate', // schema.sql: per-workspace counters (numbers only)
  'cv_chat_msgs', // schema.sql: the assistant's questions and answers (lib/assistant.js)
]);

export const TABLE_RE = /^cv_[a-z0-9_]+$/;

export function isTenantTable(name) {
  return TABLE_RE.test(String(name || '')) && !GLOBAL_TABLES.has(name);
}

/* ---------- tests only ---------- */

/** TEST ONLY (test/helpers.js): makes the rest of the current async execution a workspace context, so old tests
 *  that call db.* or encrypt() at the top of a test keep working. Never call it from lib/, api/ or scripts/. */
export function __enterOrgForTests(orgId) {
  if (!isOrgId(orgId)) throw new TenantError('__enterOrgForTests: org id must be a uuid.');
  als.enterWith(Object.freeze({ org: orgId.toLowerCase(), system: false }));
}
