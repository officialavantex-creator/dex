// Full backup (v1.3): every cv_* table except the ones in BACKUP_EXCLUDED. Secrets stay AES-encrypted (useless without MASTER_KEY).
// Used by POST /api/admin/backup and scripts/backup.mjs.
import fs from 'node:fs';
import path from 'node:path';
import { db as realDb, clientError } from './db.js';
import { isSystem, GLOBAL_TABLES } from './tenant.js';
import { BRAND, brandFileSlug } from './brand.js';

export const BACKUP_TABLES = [
  'cv_teams',
  'cv_keys',
  'cv_channels',
  'cv_channel_secret_history',
  'cv_stats',
  'cv_gmails',
  'cv_gmail_history',
  'cv_gmail_requests',
  'cv_alerts',
  'cv_settings',
  'cv_activity',
  'cv_competitors',
  'cv_research',
  'cv_research_own',
  'cv_research_used',
  'cv_reviews',
  'cv_review_facts',
  'cv_nexlev_accounts', // tokens are AES-encrypted like channel secrets
  'cv_ai_keys', // the workspace's own Gemini / Claude keys; AES-encrypted like channel secrets (useless without MASTER_KEY)
  'cv_finance_entries', // the workspace's income / expense book (lib/finance.js)
  'cv_finance_people', // ... and the people, clients and repeating entries of that book (schema.sql)
  'cv_finance_clients',
  'cv_finance_repeats',
  'cv_chat_msgs', // the workspace's assistant chats (lib/assistant.js); questions are redacted before they are stored
];
/** (Every name above is a tenant table: test/schema.test.js checks it, so a workspace's download can never ask
 *  for a global table.) */
/** Global tables (no workspace): only in the installer's backup (system mode, scripts/backup.mjs). A workspace's
 *  own download (POST /api/admin/backup) runs in workspace mode, where they cannot be read at all. */
export const GLOBAL_BACKUP_TABLES = [
  'cv_orgs',
  'cv_accounts', // sign-in accounts (password hashes): global, so never in a workspace's own download
  'cv_policy_pages', // public YouTube text, one copy for the deployment, not a workspace's data
];
/** Never in a backup: live login sessions, 10-minute OAuth state, the NexLev client secret (plain text, re-registers itself), sign-in attempts (a 10-minute lockout window),
 *  invite / reset links (short-lived bearer tokens: a restored one must not work again), the limit counters (lib/limits.js, one row per minute or day),
 *  the sign-in counters, the assistant's notes (cv_kb_chunks: loaded again from their file by scripts/kb-load.mjs)
 *  and the first-run setup slot (cv_setup: one row that only says setup was done). */
export const BACKUP_EXCLUDED = ['cv_sessions', 'cv_nexlev_pending', 'cv_nexlev_clients', 'cv_celebrate_seen', 'cv_login_attempts', 'cv_login_hits', 'cv_invites', 'cv_rate', 'cv_kb_chunks', 'cv_setup']; // cv_celebrate_seen: who already saw a "monetized" celebration (throw-away UI state)
/** Every cv_ table in the database. A new table must be added here AND to one of the lists above (test/mod-people.test.js checks). */
export const ALL_TABLES = [...GLOBAL_BACKUP_TABLES, ...BACKUP_TABLES, ...BACKUP_EXCLUDED];
export const BACKUP_KEEP = 12;

// Stable paging order (tables without an `id` column).
const ORDER = {
  cv_settings: 'k.asc', cv_stats: 'channel_id.asc,day.asc',
  cv_research: 'niche.asc', cv_research_own: 'channel_id.asc', cv_review_facts: 'review_id.asc,vid.asc',
};

/** -> { app, version, at, tables: {name: rows}, counts: {name: n}, errors: {name: message} } */
export async function dumpTables(db = realDb, now = new Date()) {
  const out = { app: BRAND.slug, version: 1, at: now.toISOString(), tables: {}, counts: {}, errors: {} };
  // Workspace mode: lib/db.js pins every table to the caller's workspace, and a global table is never asked for
  // (not even one a workspace may read): a workspace's download holds its own rows and nothing else.
  // System mode (installer, scripts/backup.mjs): every workspace + the global tables.
  const system = isSystem();
  for (const t of system ? [...GLOBAL_BACKUP_TABLES, ...BACKUP_TABLES] : BACKUP_TABLES) {
    if (BACKUP_EXCLUDED.includes(t)) continue;
    if (!system && GLOBAL_TABLES.has(t)) continue;
    let rows;
    try {
      rows = await db.selectAll(t, `select=*&order=${ORDER[t] || 'id.asc'}`);
    } catch {
      try {
        rows = await db.selectAll(t, 'select=*'); // table without the expected order column
      } catch (e) {
        out.errors[t] = clientError(e); // a stable word for a database failure; the detail goes to the server log
        rows = [];
      }
    }
    // A workspace's own download carries no key hash (GET /api/export never did): the hash is made with a secret
    // of the deployment and is of no use to the customer. The installer's backup keeps it (a restore needs it).
    if (!system && t === 'cv_keys') rows = rows.map(({ key_hash: _hash, ...r }) => r);
    out.tables[t] = rows;
    out.counts[t] = rows.length;
  }
  if (!Object.keys(out.errors).length) delete out.errors;
  return out;
}

/** Keep the newest `keep` <slug>-*.json files in `dir` (by modified time); deletes only those files. Returns deleted names. */
export function pruneBackups(dir, keep = BACKUP_KEEP, fsMod = fs, slug = brandFileSlug()) {
  const prefix = String(slug).toLowerCase() + '-';
  let names = [];
  try {
    names = fsMod.readdirSync(dir).filter((n) => n.toLowerCase().startsWith(prefix) && n.toLowerCase().endsWith('.json'));
  } catch {
    return [];
  }
  const files = names
    .map((n) => ({ n, t: fsMod.statSync(path.join(dir, n)).mtimeMs }))
    .sort((a, b) => b.t - a.t || b.n.localeCompare(a.n));
  const gone = files.slice(keep).map((f) => f.n);
  for (const n of gone) fsMod.unlinkSync(path.join(dir, n));
  return gone;
}
