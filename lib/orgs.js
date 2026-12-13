// Workspaces (cv_orgs, a global table): the row every authenticated request is checked against.
import { db, enc } from './db.js';
import { runAsSystem, isOrgId, dropOrgCache } from './tenant.js';

const cache = new Map(); // org id -> {row, at}. Holds only the cv_orgs row (name, status, plan, limits).
const CACHE_MS = 15000;
const ORG_COLS = 'id,name,status,plan,limits,created_at';
const loading = new Map(); // org id -> the read that is under way (requests that arrive together share it)

/** Forget a cached workspace row (after a suspend / delete / limits change), and with it that workspace's
 *  per-workspace caches. Other warm instances notice within CACHE_MS. No id = forget all. */
export function invalidateOrg(id = null) {
  if (id) {
    cache.delete(String(id).toLowerCase());
    loading.delete(String(id).toLowerCase()); // a read that started before the change must not fill the cache
  } else {
    cache.clear();
    loading.clear();
  }
  dropOrgCache(null, id);
}

/** cv_orgs row by id, or null. */
export async function getOrg(id, now = Date.now()) {
  if (!isOrgId(id)) return null;
  const k = id.toLowerCase();
  const hit = cache.get(k);
  if (hit && now - hit.at < CACHE_MS) return hit.row;
  const busy = loading.get(k);
  if (busy) return busy;
  // SYSTEM: cv_orgs is a global table; the id comes from the authenticated key row
  const p = runAsSystem(() => db.one('cv_orgs', `select=${ORG_COLS}&id=eq.${enc(k)}`)).then(
    (row) => {
      if (loading.get(k) === p) {
        loading.delete(k);
        cache.set(k, { row, at: now });
      }
      return row;
    },
    (e) => {
      if (loading.get(k) === p) loading.delete(k);
      throw e;
    },
  );
  loading.set(k, p);
  return p;
}

/** The embedded-resource select lib/auth.js adds to its session lookup, so that the session, its key and the
 *  workspace row arrive in ONE round trip. Same columns as getOrg(). */
export const ORG_EMBED = `org:cv_orgs!org_id(${ORG_COLS})`;

/** A cv_orgs row that was just read in system mode by the session lookup (lib/auth.js): remembered exactly like
 *  a getOrg() read made at this moment, for the same CACHE_MS. Anything that is not a full row is ignored. */
export function primeOrg(row, now = Date.now()) {
  if (!row || !isOrgId(row.id) || typeof row.status !== 'string') return;
  const k = row.id.toLowerCase();
  loading.delete(k);
  cache.set(k, { row, at: now });
}

/** null when the workspace may be used, else the error code every authenticated route answers with (403). */
export function orgBlock(org) {
  if (!org || org.status === 'deleted') return 'workspace_deleted';
  if (org.status !== 'active') return 'workspace_suspended';
  return null;
}

/** Active workspaces for a cron, oldest first. */
export async function activeOrgs() {
  // SYSTEM: a cron enumerates the active workspaces, then works inside runAsOrg for each
  return runAsSystem(() => db.selectAll('cv_orgs', 'select=id,name,status,plan,limits,created_at&status=eq.active&order=created_at.asc'));
}
