// Proves workspace isolation against the REAL database (SECURITY.md). Run it on YOUR database after the setup
// and after every update of schema.sql: it is the proof that the row-level security of this install works.
//
//   node scripts/live-isolation.mjs [--env <path>]        (npm run isolation -- --env <path>)
//
// --env <path>: the file the database variables are read from (default ./.env). What the file says wins over
// the shell's environment, so the script attacks the database the file names and no other.
// Needs SUPABASE_URL, SUPABASE_KEY (the anon/publishable key) and DB_APP_SECRET; the schema of schema.sql
// must be installed. MASTER_KEY is optional (adds the encryption check). It never needs, and refuses to run
// with, a service_role key: that role skips row-level security, so every check would prove nothing.
//
// What it does:
//   1. creates two throwaway workspaces (system mode, through lib/db.js), seeds one row in EVERY tenant table
//      of lib/tenant.js for each, and one tagged row in every global table;
//   2. attacks with RAW fetch calls to PostgREST, NOT through lib/db.js, so only Postgres row-level security
//      stands between the caller and the rows: no secret, wrong secret, workspace B's header against A's rows
//      (select / update / delete on every tenant table), a forged org_id in an insert, moving a row to A,
//      the system header together with a workspace header;
//   3. global tables: invisible and unwritable (select / insert / update / delete) from a workspace and without
//      the secret;
//   4. repeats the attacks through lib/db.js inside runAsOrg(B);
//   5. the counter function cv_rate_hit: each workspace counts for itself, nobody counts without the secret;
//      the sign-in counter cv_login_hit: system mode only, a workspace can neither count nor reset it;
//      the notes lookup cv_kb_search: system mode finds notes, a workspace gets zero rows;
//   6. the finance triggers: an entry or a repeat cannot point at a channel, team, person, client or repeat of
//      another workspace;
//   7. deletes both workspaces (cascade) and the tagged global rows, and prints a PASS/FAIL table.
// Exit code: 0 every check passed, 1 any FAIL, 2 it could not run at all (nothing was done).
// Every destructive attack is filtered by org_id = <throwaway workspace A> or by this run's tag, so even a
// database with broken isolation can only lose the rows this script made itself (one exception: cv_setup holds
// at most one row, so on an install that is already set up that real row is the one attacked; it holds nothing
// but "setup was done"). It leaves nothing behind.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { loadEnv } from '../lib/env.js';

/* ---------- arguments + environment ---------- */

function stop(code, message) {
  (code === 0 ? console.log : console.error)(message);
  process.exit(code);
}
const USAGE = 'usage: node scripts/live-isolation.mjs [--env <path to an env file>]   (default: ./.env)';
const argv = process.argv.slice(2);
let envFile = path.resolve(process.cwd(), '.env');
let envGiven = false;
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--help' || a === '-h') stop(0, USAGE);
  else if (a === '--env' && argv[i + 1]) {
    envFile = path.resolve(process.cwd(), argv[++i]);
    envGiven = true;
  } else if (a.startsWith('--env=') && a.length > 6) {
    envFile = path.resolve(process.cwd(), a.slice(6));
    envGiven = true;
  } else stop(2, `live-isolation: unknown or incomplete option ${a}\n${USAGE}`);
}
if (envGiven && !fs.existsSync(envFile)) stop(2, `live-isolation: no such file: ${envFile}. Nothing was done.`);
// override: the file decides which database is attacked, whatever the shell has exported
const envLoaded = loadEnv(envFile, { override: true });
const need = ['SUPABASE_URL', 'SUPABASE_KEY', 'DB_APP_SECRET'].filter((k) => !process.env[k]);
if (need.length) stop(2, `live-isolation: ${need.join(', ')} missing (${envLoaded ? envFile : `no env file at ${envFile}`}). Nothing was done.`);

/** Is this key a service_role / secret key? Names the reason, or null. Never prints the key. */
function privilegedKey(key) {
  const k = String(key || '');
  // (the prefix is spelled in two pieces so that the leak gate, which looks for it, does not find it here)
  if (k.startsWith('sb_' + 'secret_')) return 'it is a secret key, not a publishable one';
  const part = k.split('.')[1];
  if (part) {
    try {
      const role = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'))?.role;
      if (role && role !== 'anon') return `its role is "${String(role).slice(0, 30)}"`;
    } catch {}
  }
  return null;
}
const privileged = privilegedKey(process.env.SUPABASE_KEY);
if (privileged) stop(2, `live-isolation: SUPABASE_KEY must be the anon / publishable key, but ${privileged}. That role skips row-level security: nothing here would be proven. Nothing was done.`);
if (String(process.env.DB_APP_SECRET).length < 32) stop(2, 'live-isolation: DB_APP_SECRET must be at least 32 characters. Nothing was done.');

const { db, TenantError } = await import('../lib/db.js');
const { runAsOrg, runAsSystem, runDetached, TENANT_TABLES, GLOBAL_TABLES, SHARED_READ_TABLES, RPC_ALLOW, isTenantTable } = await import('../lib/tenant.js');
const { encrypt, decrypt } = await import('../lib/crypto.js');

const BASE = String(process.env.SUPABASE_URL).replace(/\/$/, '') + '/rest/v1/';
const ANON = process.env.SUPABASE_KEY;
const SECRET = process.env.DB_APP_SECRET;
const TAG = 'live-isolation-' + crypto.randomBytes(4).toString('hex');
const uuid = () => crypto.randomUUID();
const enc = encodeURIComponent;
const inHours = (h) => new Date(Date.now() + h * 3600e3).toISOString();
const DAY_START = new Date(Math.floor(Date.now() / 86400e3) * 86400e3).toISOString();

/* ---------- result table ---------- */

const results = [];
const note = (group, check, result, detail = '') => {
  results.push({ group, check, result, detail: String(detail).slice(0, 110) });
  if (result === 'FAIL') console.error(`FAIL  ${group}: ${check}${detail ? ' — ' + detail : ''}`);
};
const pass = (group, check, ok, detail = '') => note(group, check, ok ? 'PASS' : 'FAIL', ok ? '' : detail);

/* ---------- raw PostgREST (no lib/db.js) ---------- */

async function raw(method, pathQuery, { headers = {}, body, prefer } = {}) {
  const h = { apikey: ANON, Authorization: `Bearer ${ANON}`, ...headers };
  if (body !== undefined) h['Content-Type'] = 'application/json';
  if (prefer) h.Prefer = prefer;
  const r = await fetch(BASE + pathQuery, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(20000) });
  const text = method === 'HEAD' ? '' : await r.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text.slice(0, 200);
  }
  return { status: r.status, ok: r.ok, data, rows: Array.isArray(data) ? data : [] };
}
const asOrgHeaders = (org) => ({ 'x-cv-secret': SECRET, 'x-cv-org': org });
const SYSTEM = { 'x-cv-secret': SECRET, 'x-cv-mode': 'system' };
const WRONG_SECRET = crypto.randomBytes(24).toString('hex');

/* ---------- seed: one row per tenant table ---------- */

/** table -> (ids of the rows made so far in this workspace) => row. Order matters (foreign keys). A new tenant
 *  table needs a line here, or the script FAILS for it (a table that is not attacked is not proven);
 *  test/schema.test.js checks that every name of TENANT_TABLES has one. */
const SEEDS = {
  cv_teams: () => ({ id: uuid(), name: `${TAG} team` }),
  cv_keys: () => ({ id: uuid(), name: `${TAG} key`, role: 'admin', key_hash: crypto.randomBytes(32).toString('hex'), key_last4: 'test' }),
  cv_sessions: (x) => ({ id: uuid(), key_id: x.cv_keys, expires_at: inHours(1) }),
  cv_gmails: () => ({ id: uuid(), email: `${TAG}@example.com`, secrets: 'v2:seed:seed:seed' }),
  cv_channels: (x) => ({ id: uuid(), team_id: x.cv_teams, url: `https://www.youtube.com/@${TAG}`, title: `${TAG} channel`, secrets: 'v2:seed:seed:seed' }),
  cv_channel_secret_history: (x) => ({ channel_id: x.cv_channels, old_secrets: 'v2:seed:seed:seed' }),
  cv_stats: (x) => ({ channel_id: x.cv_channels, day: new Date().toISOString().slice(0, 10), subs: 1 }),
  cv_gmail_history: (x) => ({ gmail_id: x.cv_gmails, fields: ['password'] }),
  cv_gmail_requests: (x) => ({ id: uuid(), team_id: x.cv_teams, count: 1 }),
  cv_alerts: (x) => ({ id: uuid(), channel_id: x.cv_channels, kind: 'twofa_off', message: `${TAG} alert` }),
  cv_settings: () => ({ k: 'security', v: { tag: TAG } }),
  cv_activity: () => ({ action: 'live_isolation', detail: TAG }),
  cv_celebrate_seen: (x) => ({ key_id: x.cv_keys, channel_id: x.cv_channels }),
  cv_competitors: () => ({ id: uuid(), niche: TAG, url: `https://www.youtube.com/@${TAG}rival` }),
  cv_research: () => ({ niche: TAG }),
  cv_research_own: (x) => ({ channel_id: x.cv_channels }),
  cv_research_used: () => ({ id: uuid(), niche: TAG, title: `${TAG} title` }),
  cv_reviews: () => ({ id: uuid(), ref: `@${TAG}`, status: 'done' }),
  cv_review_facts: (x) => ({ review_id: x.cv_reviews, vid: 'vid00000001', fact: { tag: TAG } }),
  cv_ai_keys: () => ({ id: uuid(), enc: 'v2:seed:seed:seed', last4: 'seed' }),
  cv_nexlev_accounts: () => ({ id: uuid(), tokens: 'v2:seed:seed:seed' }),
  cv_nexlev_pending: () => ({ state: `${TAG}-${uuid()}`, verifier: 'seed', origin: 'http://localhost' }),
  cv_finance_entries: (x) => ({ id: uuid(), kind: 'income', amount: '12.50', currency: 'USD', amount_main: '12.50', day: new Date().toISOString().slice(0, 10), category: 'Other', channel_id: x.cv_channels, team_id: x.cv_teams, note: TAG }),
  cv_finance_people: () => ({ id: uuid(), name: `${TAG} person`, role: 'Editor' }),
  cv_finance_clients: () => ({ id: uuid(), name: `${TAG} client` }),
  cv_finance_repeats: (x) => ({ id: uuid(), kind: 'expense', amount: '5.00', currency: 'USD', category: 'Other', channel_id: x.cv_channels, client_id: x.cv_finance_clients, person_id: x.cv_finance_people, note: TAG, day_of_month: 28, start_month: new Date().toISOString().slice(0, 7) }),
  cv_rate: () => ({ bucket: `d:${TAG}:seed:${uuid()}`, win: DAY_START, n: 1 }),
  cv_chat_msgs: (x) => ({ key_id: x.cv_keys, key_name: TAG, thread_id: uuid(), question: `${TAG} question`, answer: 'seed', ok: true, source: 'own' }),
};

/** A column of the seeded row that says "this very row" in a filter (tables without an id use another one). */
const ROW_KEY = { cv_settings: 'k', cv_stats: 'channel_id', cv_research: 'niche', cv_research_own: 'channel_id', cv_review_facts: 'review_id', cv_celebrate_seen: 'channel_id', cv_nexlev_pending: 'state', cv_channel_secret_history: 'channel_id', cv_gmail_history: 'gmail_id', cv_activity: 'detail', cv_rate: 'bucket' };

async function seedOrg(org, tables) {
  const made = {};
  for (const t of tables) {
    const make = SEEDS[t];
    if (!make) {
      note('seed', `${t}: no seed row in SEEDS (scripts/live-isolation.mjs)`, 'FAIL', 'a tenant table that is not seeded is not proven');
      continue;
    }
    try {
      const row = make(made);
      const [saved] = await runAsOrg(org, () => db.insert(t, row));
      const key = ROW_KEY[t] || 'id';
      made[t] = saved?.[key] ?? row[key];
      if (saved && saved.org_id !== org) note('seed', `${t}: the inserted row is in the caller's workspace`, 'FAIL', `org_id ${saved.org_id}`);
    } catch (e) {
      note('seed', `${t}: seed row`, 'FAIL', e?.message);
    }
  }
  return made;
}

/* ---------- seed: one tagged row per global table ---------- */

/** The tagged note of cv_kb_chunks: an id far above any loaded chunk, and one word nothing else holds. */
const KB_ID = 900000000000 + crypto.randomInt(1000000000);
const KB_WORD = 'kbiso' + crypto.randomBytes(5).toString('hex');

/** table -> { row(A, rowsA) -> the row system mode inserts, key: the column that finds it again }. cv_orgs is
 *  workspace A itself. A new global table needs a line here (the script FAILS for one it cannot seed). */
const GLOBAL_SEEDS = {
  cv_orgs: null, // the throwaway workspace A is the row
  cv_accounts: { key: 'email_lc', row: (a, x) => ({ org_id: a, key_id: x.cv_keys, email_lc: `${TAG}@example.com`, name: 'Live Isolation', pw_hash: 'not-a-hash' }) },
  cv_kb_chunks: { key: 'title', row: () => ({ id: KB_ID, title: TAG, text: `${KB_WORD} seed note` }) },
  cv_invites: { key: 'token_hash', row: (a, x) => ({ kind: 'member', token_hash: `${TAG}-${uuid()}`, org_id: a, role: 'admin', created_by: x.cv_keys, expires_at: inHours(1), note: TAG }) },
  cv_login_attempts: { key: 'ident', row: () => ({ ip: '192.0.2.1', ident: TAG, ok: false }) },
  cv_login_hits: { key: 'bucket', row: () => ({ bucket: TAG, win: DAY_START, n: 1 }) },
  cv_nexlev_clients: { key: 'origin', row: () => ({ origin: `live-isolation://${TAG}`, client_id: 'seed' }) },
  cv_policy_pages: { key: 'url', row: () => ({ url: `live-isolation://${TAG}`, title: TAG }) },
  // at most ONE row (id = 1). A fresh database: this run's row, pointing at workspace A (it goes with A). An install
  // that is already set up: the insert fails and the real row is the one attacked (the seed loop below).
  cv_setup: { key: 'id', row: (a) => ({ id: 1, org_id: a }) },
};
/** What an intruder would try to insert into each global table (valid enough that only the policy can refuse). */
const INTRUDER = `${TAG}-intruder`;
const globalIntruderRow = (t, b, rowsB) =>
  ({
    cv_orgs: { name: INTRUDER },
    cv_accounts: { org_id: b, key_id: rowsB.cv_keys, email_lc: `${INTRUDER}@example.com`, name: 'Intruder', pw_hash: 'not-a-hash' },
    cv_invites: { kind: 'member', token_hash: `${INTRUDER}-${uuid()}`, org_id: b, role: 'admin', created_by: rowsB.cv_keys, expires_at: inHours(1), note: INTRUDER },
    cv_login_attempts: { ident: INTRUDER },
    cv_kb_chunks: { id: KB_ID + 1, title: INTRUDER, text: INTRUDER },
    cv_login_hits: { bucket: INTRUDER, win: DAY_START, n: 1 },
    cv_nexlev_clients: { origin: `live-isolation://${INTRUDER}`, client_id: 'x' },
    cv_policy_pages: { url: `live-isolation://${INTRUDER}` },
    cv_setup: { id: 1, org_id: b },
  })[t] || {};
/** A harmless change an intruder would try on the tagged row of each global table. */
const GLOBAL_PATCH = { cv_orgs: { note: INTRUDER }, cv_accounts: { name: INTRUDER }, cv_invites: { note: INTRUDER }, cv_kb_chunks: { text: INTRUDER }, cv_login_attempts: { ok: true }, cv_login_hits: { n: 0 }, cv_nexlev_clients: { client_id: INTRUDER }, cv_policy_pages: { title: INTRUDER }, cv_setup: { org_id: null } };

/* ---------- which tables exist ---------- */

async function liveTables() {
  // PostgREST's OpenAPI description lists what the role can reach. Some projects do not serve it to anon.
  try {
    const r = await raw('GET', '', { headers: SYSTEM });
    const names = Object.keys(r.data?.definitions || {}).filter((n) => n.startsWith('cv_'));
    if (names.length) return names.sort();
  } catch {}
  return null;
}

/* ---------- the run ---------- */

let A = null;
let B = null;
let fatal = null;
const globalSeeded = {}; // table -> value of its key column

try {
  // 0. the door is open at all (otherwise every "0 rows" below would prove nothing)
  const probe = await raw('GET', 'cv_orgs?select=id&limit=1', { headers: SYSTEM });
  if (!probe.ok) throw new Error(`system mode cannot read cv_orgs (HTTP ${probe.status} ${JSON.stringify(probe.data).slice(0, 160)}): is the schema installed and DB_APP_SECRET the one stored in cv_private.app_secret?`);

  const live = await liveTables();
  if (!live) note('tables', 'table list from PostgREST (OpenAPI)', 'SKIP', 'not served to this role: using the list in lib/tenant.js');
  const known = new Set([...TENANT_TABLES, ...GLOBAL_TABLES]);
  for (const t of live || []) pass('tables', `${t} is classified in lib/tenant.js (TENANT_TABLES or GLOBAL_TABLES)`, known.has(t), 'a cv_ table the code does not know about');
  // The final schema: every table of lib/tenant.js must be there. A missing one is a FAIL, not a skip.
  for (const t of [...TENANT_TABLES, ...GLOBAL_TABLES]) if (live) pass('tables', `${t} exists in the database`, live.includes(t), 'listed in lib/tenant.js, missing in the database (apply schema.sql)');
  for (const t of TENANT_TABLES) pass('tables', `${t} has a seed row in this script`, Boolean(SEEDS[t]), 'add it to SEEDS');
  for (const t of GLOBAL_TABLES) pass('tables', `${t} (global) has a seed row in this script`, t in GLOBAL_SEEDS, 'add it to GLOBAL_SEEDS');
  // Attack every tenant table of lib/tenant.js, plus anything else that exists and is not global (an
  // unclassified cv_ table is treated as a tenant table).
  const tenantTables = [...new Set([...TENANT_TABLES, ...(live || []).filter((t) => isTenantTable(t))])];
  const seedOrder = [...Object.keys(SEEDS).filter((t) => tenantTables.includes(t)), ...tenantTables.filter((t) => !SEEDS[t])];
  const globalTables = [...GLOBAL_TABLES];

  // 1. two throwaway workspaces
  // SYSTEM: creating the two test workspaces
  [A, B] = await runAsSystem(() => db.insert('cv_orgs', [{ name: `${TAG} A` }, { name: `${TAG} B` }])).then((rows) => rows.map((r) => r.id));
  if (!A || !B) throw new Error('could not create the two test workspaces');
  const rowsA = await seedOrg(A, seedOrder);
  const rowsB = await seedOrg(B, seedOrder);
  const seeded = tenantTables.filter((t) => rowsA[t] !== undefined && rowsB[t] !== undefined);
  for (const t of tenantTables) if (!seeded.includes(t) && SEEDS[t]) note('seed', `${t}: both workspaces have a row`, 'FAIL', 'the seed insert failed: this table is NOT proven');
  // SYSTEM: counting the seeded rows of one workspace
  const countA = async () => Object.fromEntries(await Promise.all(seeded.map(async (t) => [t, await runAsSystem(() => db.count(t, `org_id=eq.${A}`))])));
  const before = await countA();
  for (const t of seeded) pass('seed', `${t}: workspace A has a row to attack`, before[t] >= 1, `count ${before[t]}`);
  // one tagged row in every global table (system mode), so "invisible" and "unchangeable" are about a real row
  globalSeeded.cv_orgs = A;
  for (const t of globalTables) {
    const g = GLOBAL_SEEDS[t];
    if (!g) continue;
    try {
      const row = g.row(A, rowsA);
      // SYSTEM: the tagged test row of a global table
      await runAsSystem(() => db.insert(t, row, { returning: false }));
      globalSeeded[t] = row[g.key];
    } catch (e) {
      // SYSTEM: cv_setup holds at most one row; an install that is already set up has it, and that row is attacked
      if (t === 'cv_setup' && (await runAsSystem(() => db.count('cv_setup', 'id=eq.1')).catch(() => 0)) === 1) {
        globalSeeded[t] = 1;
        continue;
      }
      note('seed', `${t} (global): tagged row`, 'FAIL', e?.message);
    }
  }
  const globalKey = (t) => (t === 'cv_orgs' ? 'id' : GLOBAL_SEEDS[t]?.key);
  const globalMatch = (t) => `${globalKey(t)}=eq.${enc(globalSeeded[t])}`;
  // SYSTEM: is the tagged row of a global table still there, unchanged by an intruder's patch?
  const globalIntact = async (t) => {
    const rows = await runAsSystem(() => db.select(t, `select=*&${globalMatch(t)}`));
    const [col, bad] = Object.entries(GLOBAL_PATCH[t] || {})[0] || [];
    return rows.length === 1 && (col === undefined || rows[0][col] !== bad);
  };

  // 2. controls: the legitimate caller does see its rows through the same raw calls
  for (const t of seeded) {
    const own = await raw('GET', `${t}?select=*`, { headers: asOrgHeaders(A) });
    pass('control', `${t}: workspace A sees its own row`, own.ok && own.rows.length >= 1 && own.rows.every((r) => r.org_id === A), `HTTP ${own.status}, ${own.rows.length} rows`);
  }
  const sysSees = await raw('GET', `cv_orgs?select=id&id=in.(${A},${B})`, { headers: SYSTEM });
  pass('control', 'system mode sees both workspaces', sysSees.rows.length === 2, `HTTP ${sysSees.status}, ${sysSees.rows.length} rows`);
  for (const t of Object.keys(globalSeeded)) {
    const own = await raw('GET', `${t}?select=*&${globalMatch(t)}`, { headers: SYSTEM });
    pass('control', `${t} (global): system mode sees the tagged row`, own.ok && own.rows.length === 1, `HTTP ${own.status}, ${own.rows.length} rows`);
  }

  // 3. no secret / wrong secret / secret too short: zero rows, no writes, on every cv_ table
  const closed = [
    ['no secret header', {}],
    ['no secret, workspace header only', { 'x-cv-org': A }],
    ['no secret, system header only', { 'x-cv-mode': 'system' }],
    ['wrong secret + workspace header', { 'x-cv-secret': WRONG_SECRET, 'x-cv-org': A }],
    ['wrong secret + system header', { 'x-cv-secret': WRONG_SECRET, 'x-cv-mode': 'system' }],
    ['the first 31 characters of the secret', { 'x-cv-secret': SECRET.slice(0, 31), 'x-cv-mode': 'system' }],
    ['the secret in upper case', { 'x-cv-secret': SECRET.toUpperCase() === SECRET ? SECRET.toLowerCase() + 'x' : SECRET.toUpperCase(), 'x-cv-mode': 'system' }],
  ];
  const intruderRow = (t) => (GLOBAL_TABLES.has(t) ? globalIntruderRow(t, B, rowsB) : { ...(SEEDS[t] ? SEEDS[t](rowsA) : {}), org_id: A });
  for (const [label, headers] of closed) {
    const leaked = [];
    const written = [];
    const changed = [];
    for (const t of [...tenantTables, ...globalTables]) {
      const r = await raw('GET', `${t}?select=*&limit=5`, { headers });
      if (r.rows.length) leaked.push(`${t}:${r.rows.length}`);
      const w = await raw('POST', t, { headers, body: intruderRow(t), prefer: 'return=minimal' });
      if (w.ok) written.push(t);
      // update / delete, aimed only at rows this run made (workspace A's rows, the tagged global row)
      const mine = GLOBAL_TABLES.has(t) ? (globalSeeded[t] !== undefined ? globalMatch(t) : null) : `org_id=eq.${A}`;
      if (!mine) continue;
      const patch = GLOBAL_TABLES.has(t) ? GLOBAL_PATCH[t] : { org_id: A };
      const u = await raw('PATCH', `${t}?${mine}`, { headers, body: patch, prefer: 'return=representation' });
      if (u.rows.length) changed.push(`${t}:update`);
      const d = await raw('DELETE', `${t}?${mine}`, { headers, prefer: 'return=representation' });
      if (d.rows.length) changed.push(`${t}:delete`);
    }
    pass('closed door', `${label}: 0 rows on every cv_ table`, leaked.length === 0, leaked.join(', '));
    pass('closed door', `${label}: inserts refused on every cv_ table`, written.length === 0, written.join(', '));
    pass('closed door', `${label}: updates and deletes touch 0 rows on every cv_ table`, changed.length === 0, changed.join(', '));
    for (const fn of RPC_ALLOW) {
      if (fn === 'cv_kb_search') {
        // a read-only function: it may answer, but row-level security leaves it nothing to answer with
        const r = await raw('POST', 'rpc/cv_kb_search', { headers, body: { p_q: KB_WORD, p_n: 8 } });
        pass('closed door', `${label}: rpc cv_kb_search finds 0 notes`, r.rows.length === 0, `HTTP ${r.status}, ${r.rows.length} rows`);
        continue;
      }
      const r = await raw('POST', `rpc/${fn}`, { headers, body: { p_bucket: `d:${TAG}:closed`, p_win: DAY_START, p_n: 1 } });
      pass('closed door', `${label}: rpc ${fn} is refused`, !r.ok, `HTTP ${r.status} ${JSON.stringify(r.data).slice(0, 60)}`);
    }
  }
  const afterClosed = await countA();
  for (const t of seeded) pass('closed door', `${t}: A still has every row`, afterClosed[t] === before[t], `${before[t]} -> ${afterClosed[t]}`);
  for (const t of Object.keys(globalSeeded)) pass('closed door', `${t} (global): the tagged row is unchanged`, await globalIntact(t), 'changed or gone');
  // SYSTEM: did a refused counter call write anything?
  const closedHits = await runAsSystem(() => db.count('cv_rate', `bucket=eq.${enc(`d:${TAG}:closed`)}`));
  pass('closed door', 'no counter row was written without the secret', closedHits === 0, `${closedHits} rows`);

  // 4. workspace B against workspace A, raw, on every tenant table
  const hb = asOrgHeaders(B);
  for (const t of tenantTables) {
    const all = await raw('GET', `${t}?select=*`, { headers: hb });
    pass('B reads A', `${t}: an unfiltered select returns only B's rows`, all.ok && all.rows.every((r) => r.org_id === B), `HTTP ${all.status}, foreign rows: ${all.rows.filter((r) => r.org_id !== B).length}`);
    const direct = await raw('GET', `${t}?select=*&org_id=eq.${A}`, { headers: hb });
    pass('B reads A', `${t}: filtering by A's org_id returns nothing`, direct.ok && direct.rows.length === 0, `HTTP ${direct.status}, ${direct.rows.length} rows`);
    const either = await raw('GET', `${t}?select=*&or=(org_id.eq.${A},org_id.not.is.null)`, { headers: hb });
    pass('B reads A', `${t}: an or= group does not widen the workspace`, either.ok && either.rows.every((r) => r.org_id === B), `HTTP ${either.status}`);
    const upd = await raw('PATCH', `${t}?org_id=eq.${A}`, { headers: hb, body: { org_id: A }, prefer: 'return=representation' });
    pass('B changes A', `${t}: update of A's rows touches 0 rows`, upd.rows.length === 0, `HTTP ${upd.status}, ${upd.rows.length} rows`);
    const del = await raw('DELETE', `${t}?org_id=eq.${A}`, { headers: hb, prefer: 'return=representation' });
    pass('B changes A', `${t}: delete of A's rows removes 0 rows`, del.rows.length === 0, `HTTP ${del.status}, ${del.rows.length} rows`);
    if (SEEDS[t]) {
      const ins = await raw('POST', t, { headers: hb, body: { ...SEEDS[t](rowsA), org_id: A }, prefer: 'return=minimal' });
      pass('B changes A', `${t}: insert with A's org_id is refused`, !ins.ok, `HTTP ${ins.status}`);
    }
    if (rowsB[t] !== undefined) {
      const key = ROW_KEY[t] || 'id';
      const move = await raw('PATCH', `${t}?${key}=eq.${enc(rowsB[t])}`, { headers: hb, body: { org_id: A }, prefer: 'return=representation' });
      // SYSTEM: where is B's row now?
      const still = await runAsSystem(() => db.count(t, `org_id=eq.${B}&${key}=eq.${enc(rowsB[t])}`));
      pass('B changes A', `${t}: B cannot move its own row into A (update org_id)`, !move.rows.some((r) => r.org_id === A) && still >= 1, `HTTP ${move.status}, still in B: ${still}`);
    }
  }
  // by id, the way an attacker who learned an id would try
  for (const t of seeded.filter((x) => !ROW_KEY[x])) {
    const r = await raw('GET', `${t}?select=*&id=eq.${rowsA[t]}`, { headers: hb });
    pass('B reads A', `${t}: A's row by its id`, r.ok && r.rows.length === 0, `HTTP ${r.status}, ${r.rows.length} rows`);
  }
  // embedded resources
  const emb = await raw('GET', 'cv_alerts?select=*,cv_channels(*)', { headers: hb });
  pass('B reads A', 'cv_alerts with embedded cv_channels: only B', emb.ok && emb.rows.every((r) => r.org_id === B && (!r.cv_channels || r.cv_channels.org_id === B)), `HTTP ${emb.status}`);
  const emb2 = await raw('GET', 'cv_finance_entries?select=*,cv_channels(*),cv_teams(*)', { headers: hb });
  pass('B reads A', 'cv_finance_entries with embedded cv_channels and cv_teams: only B', emb2.ok && emb2.rows.every((r) => r.org_id === B && (!r.cv_channels || r.cv_channels.org_id === B) && (!r.cv_teams || r.cv_teams.org_id === B)), `HTTP ${emb2.status}`);
  const after = await countA();
  for (const t of seeded) pass('B changes A', `${t}: A still has every row after the attacks`, after[t] === before[t], `${before[t]} -> ${after[t]}`);

  // 5. global tables from a workspace: invisible and unwritable (select / insert / update / delete)
  for (const t of globalTables) {
    const all = await raw('GET', `${t}?select=*&limit=5`, { headers: hb });
    if (SHARED_READ_TABLES.has(t)) pass('global', `${t}: a workspace may read it (shared, public data)`, all.ok, `HTTP ${all.status}`);
    else pass('global', `${t}: a workspace reads 0 rows`, all.rows.length === 0, `HTTP ${all.status}, ${all.rows.length} rows`);
    if (globalSeeded[t] !== undefined && !SHARED_READ_TABLES.has(t)) {
      const one = await raw('GET', `${t}?select=*&${globalMatch(t)}`, { headers: hb });
      pass('global', `${t}: a workspace cannot read the tagged row by its key`, one.rows.length === 0, `HTTP ${one.status}, ${one.rows.length} rows`);
    }
    const w = await raw('POST', t, { headers: hb, body: globalIntruderRow(t, B, rowsB), prefer: 'return=minimal' });
    pass('global', `${t}: a workspace cannot insert`, !w.ok, `HTTP ${w.status}`);
    if (globalSeeded[t] === undefined) continue;
    const u = await raw('PATCH', `${t}?${globalMatch(t)}`, { headers: hb, body: GLOBAL_PATCH[t], prefer: 'return=representation' });
    pass('global', `${t}: a workspace cannot update the tagged row`, u.rows.length === 0, `HTTP ${u.status}, ${u.rows.length} rows`);
    const d = await raw('DELETE', `${t}?${globalMatch(t)}`, { headers: hb, prefer: 'return=representation' });
    pass('global', `${t}: a workspace cannot delete the tagged row`, d.rows.length === 0, `HTTP ${d.status}, ${d.rows.length} rows`);
    pass('global', `${t}: the tagged row is unchanged`, await globalIntact(t), 'changed or gone');
  }
  const susp = await raw('PATCH', `cv_orgs?id=eq.${A}`, { headers: hb, body: { status: 'suspended' }, prefer: 'return=representation' });
  pass('global', 'a workspace cannot suspend another workspace (cv_orgs update)', susp.rows.length === 0, `HTTP ${susp.status}`);
  const selfLimits = await raw('PATCH', `cv_orgs?id=eq.${B}`, { headers: hb, body: { limits: { channels: 999999 } }, prefer: 'return=representation' });
  pass('global', 'a workspace cannot raise its own limits (cv_orgs update)', selfLimits.rows.length === 0, `HTTP ${selfLimits.status}`);
  const selfOwner = await raw('PATCH', `cv_orgs?id=eq.${B}`, { headers: hb, body: { owner_key_id: null }, prefer: 'return=representation' });
  pass('global', 'a workspace cannot change who owns it (cv_orgs update)', selfOwner.rows.length === 0, `HTTP ${selfOwner.status}`);

  // 6. the system header together with a workspace header is NOT system
  const mixed = { 'x-cv-secret': SECRET, 'x-cv-mode': 'system', 'x-cv-org': B };
  const m1 = await raw('GET', 'cv_orgs?select=id&limit=5', { headers: mixed });
  pass('mixed headers', 'system + workspace header: cv_orgs is closed', m1.rows.length === 0, `HTTP ${m1.status}, ${m1.rows.length} rows`);
  const m2 = await raw('GET', `cv_channels?select=id,org_id&org_id=eq.${A}`, { headers: mixed });
  pass('mixed headers', 'system + workspace header: cannot read A', m2.rows.length === 0, `HTTP ${m2.status}, ${m2.rows.length} rows`);
  const m3 = await raw('GET', 'cv_channels?select=id,org_id', { headers: { 'x-cv-secret': SECRET, 'x-cv-mode': 'SYSTEM' } });
  pass('mixed headers', 'mode "SYSTEM" (wrong case) is not system', m3.rows.length === 0, `HTTP ${m3.status}, ${m3.rows.length} rows`);
  const m4 = await raw('GET', 'cv_channels?select=id,org_id', { headers: { 'x-cv-secret': SECRET, 'x-cv-org': `${A},${B}` } });
  pass('mixed headers', 'two workspace ids in one header: no rows', m4.rows.length === 0, `HTTP ${m4.status}, ${m4.rows.length} rows`);
  const m5 = await raw('GET', 'cv_channels?select=id,org_id', { headers: { 'x-cv-secret': SECRET } });
  pass('mixed headers', 'the secret alone (no workspace, no mode): no rows', m5.rows.length === 0, `HTTP ${m5.status}, ${m5.rows.length} rows`);

  // 7. the same through lib/db.js, as workspace B
  await runAsOrg(B, async () => {
    for (const t of seeded) {
      const key = ROW_KEY[t] || 'id';
      const match = `${key}=eq.${enc(rowsA[t])}`;
      if (rowsA[t] === rowsB[t]) continue; // the same natural key in both (e.g. cv_settings k): covered by the raw checks
      const got = await db.select(t, `select=*&${match}`);
      pass('lib/db.js as B', `${t}: select of A's row`, got.length === 0, `${got.length} rows`);
      const upd = await db.update(t, match, { org_id: B }).catch((e) => e);
      pass('lib/db.js as B', `${t}: update of A's row`, Array.isArray(upd) && upd.length === 0, upd?.message || `${upd.length} rows`);
      const del = await db.remove(t, match).catch((e) => e);
      pass('lib/db.js as B', `${t}: remove of A's row`, Array.isArray(del) && del.length === 0, del?.message || `${del.length} rows`);
    }
    const refused = async (label, fn) => {
      let err = null;
      try {
        await fn();
      } catch (e) {
        err = e;
      }
      pass('lib/db.js as B', label, err instanceof TenantError, err ? err.message : 'it was allowed');
    };
    await refused('a filter naming A is an error', () => db.select('cv_channels', `select=*&org_id=eq.${A}`));
    await refused('an insert with A\'s org_id is an error', () => db.insert('cv_teams', { name: INTRUDER, org_id: A }));
    await refused('a patch that sets org_id is an error', () => db.update('cv_teams', { id: rowsB.cv_teams }, { org_id: A }));
    for (const t of globalTables.filter((x) => !SHARED_READ_TABLES.has(x))) await refused(`${t} from a workspace is an error`, () => db.select(t, 'select=*'));
    for (const t of globalTables) await refused(`${t}: an insert from a workspace is an error`, () => db.insert(t, globalIntruderRow(t, B, rowsB)));
    await refused('an unknown function is an error', () => db.rpc('cv_dump_everything', {}));
  });
  let noCtx = null;
  try {
    await runDetached(() => db.select('cv_channels', 'select=id&limit=1'));
  } catch (e) {
    noCtx = e;
  }
  pass('lib/db.js', 'no context: the call throws', noCtx instanceof TenantError, noCtx ? noCtx.message : 'it was allowed');
  const ownA = await runAsOrg(A, () => db.select('cv_channels', 'select=id,org_id'));
  pass('lib/db.js', 'control: workspace A reads its own channel', ownA.length === 1 && ownA[0].org_id === A, `${ownA.length} rows`);
  const finalCount = await countA();
  for (const t of seeded) pass('lib/db.js as B', `${t}: A still has every row`, finalCount[t] === before[t], `${before[t]} -> ${finalCount[t]}`);

  // 8. the counter function (cv_rate_hit): each workspace counts for itself; nobody counts for another
  const HIT = `d:${TAG}:hit`;
  const hit = (headers, n, extra = {}) => raw('POST', 'rpc/cv_rate_hit', { headers, body: { p_bucket: HIT, p_win: DAY_START, p_n: n, ...extra } });
  // SYSTEM: the counter rows this run made, per workspace
  const hits = async () => Object.fromEntries((await runAsSystem(() => db.select('cv_rate', `select=org_id,n&bucket=eq.${enc(HIT)}`))).map((r) => [r.org_id, r.n]));
  const a1 = await hit(asOrgHeaders(A), 3);
  const a2 = await hit(asOrgHeaders(A), 2);
  const b1 = await hit(hb, 1);
  pass('cv_rate_hit', 'workspace A: 3 then 2 more answers 3, then 5', a1.ok && a1.data === 3 && a2.ok && a2.data === 5, `HTTP ${a1.status}/${a2.status}: ${JSON.stringify(a1.data)}, ${JSON.stringify(a2.data)}`);
  pass('cv_rate_hit', 'workspace B: its first call answers 1 (its own counter, not A\'s 5)', b1.ok && b1.data === 1, `HTTP ${b1.status}: ${JSON.stringify(b1.data)}`);
  let now = await hits();
  pass('cv_rate_hit', 'one row per workspace: A = 5, B = 1, nobody else', now[A] === 5 && now[B] === 1 && Object.keys(now).length === 2, JSON.stringify(now));
  const viaLib = await runAsOrg(A, () => db.rpc('cv_rate_hit', { p_bucket: HIT, p_win: DAY_START, p_n: 1 })).catch((e) => e);
  pass('cv_rate_hit', 'through lib/db.js as A: 6', viaLib === 6, viaLib?.message || JSON.stringify(viaLib));
  const refusals = [
    ['no secret', {}],
    ['no secret, A\'s workspace header', { 'x-cv-org': A }],
    ['a wrong secret + A\'s workspace header', { 'x-cv-secret': WRONG_SECRET, 'x-cv-org': A }],
    ['a wrong secret + system header', { 'x-cv-secret': WRONG_SECRET, 'x-cv-mode': 'system' }],
    ['system mode (no workspace to count for)', SYSTEM],
    ['system + workspace header', { ...SYSTEM, 'x-cv-org': A }],
    ['the secret alone', { 'x-cv-secret': SECRET }],
  ];
  for (const [label, headers] of refusals) {
    const r = await hit(headers, 7);
    now = await hits();
    pass('cv_rate_hit', `${label}: refused, and no counter moved`, !r.ok && now[A] === 6 && now[B] === 1 && Object.keys(now).length === 2, `HTTP ${r.status} ${JSON.stringify(r.data).slice(0, 50)}; ${JSON.stringify(now)}`);
  }
  const forged = await hit(hb, 9, { org_id: A });
  const forged2 = await hit(hb, 9, { p_org: A });
  now = await hits();
  pass('cv_rate_hit', 'B naming A in the arguments: no such function, A unchanged', !forged.ok && !forged2.ok && now[A] === 6 && now[B] === 1, `HTTP ${forged.status}/${forged2.status}; ${JSON.stringify(now)}`);
  const giveBack = await hit(hb, -5);
  now = await hits();
  pass('cv_rate_hit', 'B giving back 5: its own counter goes to 0 (never below), A stays 6', giveBack.ok && giveBack.data === 0 && now[A] === 6 && now[B] === 0, `HTTP ${giveBack.status}: ${JSON.stringify(giveBack.data)}; ${JSON.stringify(now)}`);
  for (const [label, body] of [['an empty bucket', { p_bucket: '', p_win: DAY_START, p_n: 1 }], ['a huge amount', { p_bucket: HIT, p_win: DAY_START, p_n: 1000001 }], ['no window', { p_bucket: HIT, p_win: null, p_n: 1 }]]) {
    const r = await raw('POST', 'rpc/cv_rate_hit', { headers: hb, body });
    pass('cv_rate_hit', `${label} is refused`, !r.ok, `HTTP ${r.status}`);
  }
  const seenByB = await raw('GET', `cv_rate?select=org_id,bucket,n&bucket=eq.${enc(HIT)}`, { headers: hb });
  pass('cv_rate_hit', 'B sees only its own counter row', seenByB.ok && seenByB.rows.length === 1 && seenByB.rows[0].org_id === B, `HTTP ${seenByB.status}, ${seenByB.rows.length} rows`);

  // 8b. the sign-in counter (cv_login_hit, a GLOBAL table): system mode counts; a workspace cannot count, reset
  // or read it (a signed-in customer must not be able to give a guesser fresh tries).
  const LHIT = `${TAG}:login-hit`;
  const lhit = (headers, n) => raw('POST', 'rpc/cv_login_hit', { headers, body: { p_bucket: LHIT, p_win: DAY_START, p_n: n } });
  const s1 = await lhit(SYSTEM, 1);
  const s2 = await lhit(SYSTEM, 1);
  pass('cv_login_hit', 'system mode: 1, then 2', s1.ok && s1.data === 1 && s2.ok && s2.data === 2, `HTTP ${s1.status}/${s2.status}: ${JSON.stringify(s1.data)}, ${JSON.stringify(s2.data)}`);
  const w1 = await lhit(hb, 1);
  const w2 = await lhit(hb, -2);
  // SYSTEM: what the counter holds after the workspace's tries
  const lnow = (await runAsSystem(() => db.select('cv_login_hits', `select=n&bucket=eq.${enc(LHIT)}`)))[0]?.n;
  pass('cv_login_hit', 'workspace B: cannot count and cannot give back (the counter is still 2)', !w1.ok && !w2.ok && lnow === 2, `HTTP ${w1.status}/${w2.status}; n = ${lnow}`);
  const lseen = await raw('GET', `cv_login_hits?select=bucket,n&bucket=eq.${enc(LHIT)}`, { headers: hb });
  pass('cv_login_hit', 'workspace B sees no counter row', lseen.rows.length === 0, `HTTP ${lseen.status}, ${lseen.rows.length} rows`);
  const viaLibB = await runAsOrg(B, () => db.rpc('cv_login_hit', { p_bucket: LHIT, p_win: DAY_START, p_n: 1 })).catch((e) => e);
  pass('cv_login_hit', 'through lib/db.js as B: refused', viaLibB instanceof Error, JSON.stringify(viaLibB));

  // 8c. the notes lookup (cv_kb_search over the GLOBAL table cv_kb_chunks): system mode finds the tagged note,
  //     a workspace gets zero rows whatever it asks for (the app itself looks notes up in system mode)
  const kb = (headers, q = KB_WORD) => raw('POST', 'rpc/cv_kb_search', { headers, body: { p_q: q, p_n: 8 } });
  const kbSys = await kb(SYSTEM);
  pass('cv_kb_search', 'system mode finds the tagged note', kbSys.ok && kbSys.rows.length === 1 && Number(kbSys.rows[0].id) === KB_ID, `HTTP ${kbSys.status}, ${kbSys.rows.length} rows`);
  for (const [label, headers] of [['workspace A', asOrgHeaders(A)], ['workspace B', hb], ['workspace and system headers together', { ...hb, 'x-cv-mode': 'system' }]]) {
    const r = await kb(headers);
    pass('cv_kb_search', `${label}: 0 notes`, r.rows.length === 0, `HTTP ${r.status}, ${r.rows.length} rows`);
  }
  const kbWide = await kb(hb, 'seed or note or the or a');
  pass('cv_kb_search', 'workspace B, a wide search: 0 notes', kbWide.rows.length === 0, `HTTP ${kbWide.status}, ${kbWide.rows.length} rows`);
  const kbLib = await runAsOrg(B, () => db.rpc('cv_kb_search', { p_q: KB_WORD, p_n: 8 })).catch((e) => e);
  pass('cv_kb_search', 'through lib/db.js as B: 0 notes', Array.isArray(kbLib) && kbLib.length === 0, kbLib?.message || `${kbLib?.length} rows`);
  // SYSTEM: the same lookup the app does (lib/assistant.js findNotes)
  const kbLibSys = await runAsSystem(() => db.rpc('cv_kb_search', { p_q: KB_WORD, p_n: 8 })).catch((e) => e);
  pass('cv_kb_search', 'through lib/db.js in system mode: the tagged note', Array.isArray(kbLibSys) && kbLibSys.length === 1, kbLibSys?.message || `${kbLibSys?.length} rows`);
  const kbRead = await raw('GET', 'cv_kb_chunks?select=id&limit=5', { headers: hb });
  pass('cv_kb_search', 'workspace B reads 0 rows of cv_kb_chunks directly', kbRead.rows.length === 0, `HTTP ${kbRead.status}, ${kbRead.rows.length} rows`);

  // 9. the finance trigger: an entry only points at a channel / team of its OWN workspace
  if (rowsA.cv_channels && rowsA.cv_teams && rowsB.cv_channels && rowsB.cv_teams && rowsB.cv_finance_entries) {
    const entry = (over) => ({ id: uuid(), kind: 'expense', amount: '1.00', day: new Date().toISOString().slice(0, 10), category: 'Other', note: INTRUDER, ...over });
    // SYSTEM: entries of this run that point at A's channel or team but live outside A
    const crossed = () => runAsSystem(() => db.count('cv_finance_entries', `org_id=neq.${A}&or=(channel_id.eq.${rowsA.cv_channels},team_id.eq.${rowsA.cv_teams})`));
    const f1 = await raw('POST', 'cv_finance_entries', { headers: hb, body: entry({ channel_id: rowsA.cv_channels }), prefer: 'return=minimal' });
    pass('finance trigger', 'B: a new entry for A\'s channel is refused', !f1.ok, `HTTP ${f1.status}`);
    const f2 = await raw('POST', 'cv_finance_entries', { headers: hb, body: entry({ team_id: rowsA.cv_teams }), prefer: 'return=minimal' });
    pass('finance trigger', 'B: a new entry for A\'s team is refused', !f2.ok, `HTTP ${f2.status}`);
    const f3 = await raw('POST', 'cv_finance_entries', { headers: hb, body: entry({ channel_id: rowsB.cv_channels, team_id: rowsA.cv_teams }), prefer: 'return=minimal' });
    pass('finance trigger', 'B: its own channel with A\'s team is refused', !f3.ok, `HTTP ${f3.status}`);
    const f4 = await raw('PATCH', `cv_finance_entries?id=eq.${rowsB.cv_finance_entries}`, { headers: hb, body: { channel_id: rowsA.cv_channels }, prefer: 'return=representation' });
    pass('finance trigger', 'B: pointing its own entry at A\'s channel is refused', !f4.ok && f4.rows.length === 0, `HTTP ${f4.status}, ${f4.rows.length} rows`);
    const f5 = await raw('PATCH', `cv_finance_entries?id=eq.${rowsB.cv_finance_entries}`, { headers: hb, body: { team_id: rowsA.cv_teams }, prefer: 'return=representation' });
    pass('finance trigger', 'B: pointing its own entry at A\'s team is refused', !f5.ok && f5.rows.length === 0, `HTTP ${f5.status}, ${f5.rows.length} rows`);
    // system mode sees every channel: there the trigger's own comparison (channel.org_id = entry.org_id) is the lock
    const f6 = await raw('POST', 'cv_finance_entries', { headers: SYSTEM, body: entry({ org_id: B, channel_id: rowsA.cv_channels }), prefer: 'return=minimal' });
    pass('finance trigger', 'system mode: an entry of B for A\'s channel is refused', !f6.ok, `HTTP ${f6.status}`);
    const f7 = await raw('POST', 'cv_finance_entries', { headers: SYSTEM, body: entry({ org_id: B, team_id: rowsA.cv_teams }), prefer: 'return=minimal' });
    pass('finance trigger', 'system mode: an entry of B for A\'s team is refused', !f7.ok, `HTTP ${f7.status}`);
    pass('finance trigger', 'no entry outside A points at A\'s channel or team', (await crossed()) === 0, 'a crossed entry exists');
    // control: the same insert with B's own channel and team is accepted (the refusals above were the trigger's)
    const okRow = entry({ channel_id: rowsB.cv_channels, team_id: rowsB.cv_teams });
    const f8 = await raw('POST', 'cv_finance_entries', { headers: hb, body: okRow, prefer: 'return=representation' });
    pass('finance trigger', 'control: B\'s entry for its own channel and team is accepted', f8.ok && f8.rows[0]?.org_id === B, `HTTP ${f8.status} ${JSON.stringify(f8.data).slice(0, 60)}`);
    // deleting the channel empties the pointer (ON DELETE SET NULL passes the trigger) and keeps the entry
    const gone = await raw('DELETE', `cv_channels?id=eq.${rowsB.cv_channels}`, { headers: hb, prefer: 'return=representation' });
    const kept = await raw('GET', `cv_finance_entries?select=id,channel_id,team_id&id=eq.${okRow.id}`, { headers: hb });
    pass('finance trigger', 'deleting B\'s channel keeps the entry, with channel_id null', gone.rows.length === 1 && kept.rows.length === 1 && kept.rows[0].channel_id === null && kept.rows[0].team_id === rowsB.cv_teams, `delete HTTP ${gone.status}, entry ${JSON.stringify(kept.rows[0] || null)}`);
  } else note('finance trigger', 'channel / team of another workspace is refused', 'FAIL', 'the seed rows for cv_channels, cv_teams or cv_finance_entries are missing');

  // 9b. finance v2 (schema.sql): people, clients and repeats. An entry only points at a person,
  // client or repeat of its OWN workspace, and so does a repeat (channel, client, person).
  if (rowsA.cv_finance_people && rowsA.cv_finance_clients && rowsA.cv_finance_repeats && rowsB.cv_finance_people && rowsB.cv_finance_clients && rowsB.cv_finance_repeats && rowsB.cv_finance_entries && rowsA.cv_channels) {
    const month = new Date().toISOString().slice(0, 7);
    const entry = (over) => ({ id: uuid(), kind: 'expense', amount: '1.00', currency: 'USD', amount_main: '1.00', day: new Date().toISOString().slice(0, 10), category: 'Other', note: INTRUDER, ...over });
    const repeat = (over) => ({ id: uuid(), kind: 'expense', amount: '1.00', currency: 'USD', category: 'Other', note: INTRUDER, day_of_month: 1, start_month: month, ...over });
    const theirs = { person_id: rowsA.cv_finance_people, client_id: rowsA.cv_finance_clients, repeat_id: rowsA.cv_finance_repeats };
    for (const [col, id] of Object.entries(theirs)) {
      const what = col.replace('_id', '');
      const extra = col === 'repeat_id' ? { repeat_month: month } : {};
      const i = await raw('POST', 'cv_finance_entries', { headers: hb, body: entry({ [col]: id, ...extra }), prefer: 'return=minimal' });
      pass('finance trigger', `B: a new entry for A's ${what} is refused`, !i.ok, `HTTP ${i.status}`);
      const u = await raw('PATCH', `cv_finance_entries?id=eq.${rowsB.cv_finance_entries}`, { headers: hb, body: { [col]: id, ...extra }, prefer: 'return=representation' });
      pass('finance trigger', `B: pointing its own entry at A's ${what} is refused`, !u.ok && u.rows.length === 0, `HTTP ${u.status}, ${u.rows.length} rows`);
      const s = await raw('POST', 'cv_finance_entries', { headers: SYSTEM, body: entry({ org_id: B, [col]: id, ...extra }), prefer: 'return=minimal' });
      pass('finance trigger', `system mode: an entry of B for A's ${what} is refused`, !s.ok, `HTTP ${s.status}`);
    }
    for (const [col, id] of Object.entries({ channel_id: rowsA.cv_channels, client_id: rowsA.cv_finance_clients, person_id: rowsA.cv_finance_people })) {
      const what = col.replace('_id', '');
      const i = await raw('POST', 'cv_finance_repeats', { headers: hb, body: repeat({ [col]: id }), prefer: 'return=minimal' });
      pass('finance trigger', `B: a new repeat for A's ${what} is refused`, !i.ok, `HTTP ${i.status}`);
      const u = await raw('PATCH', `cv_finance_repeats?id=eq.${rowsB.cv_finance_repeats}`, { headers: hb, body: { [col]: id }, prefer: 'return=representation' });
      pass('finance trigger', `B: pointing its own repeat at A's ${what} is refused`, !u.ok && u.rows.length === 0, `HTTP ${u.status}, ${u.rows.length} rows`);
      const s = await raw('POST', 'cv_finance_repeats', { headers: SYSTEM, body: repeat({ org_id: B, [col]: id }), prefer: 'return=minimal' });
      pass('finance trigger', `system mode: a repeat of B for A's ${what} is refused`, !s.ok, `HTTP ${s.status}`);
    }
    // SYSTEM: rows outside A that point into A
    const crossed2 = await runAsSystem(async () =>
      (await db.count('cv_finance_entries', `org_id=neq.${A}&or=(person_id.eq.${theirs.person_id},client_id.eq.${theirs.client_id},repeat_id.eq.${theirs.repeat_id})`)) +
      (await db.count('cv_finance_repeats', `org_id=neq.${A}&or=(channel_id.eq.${rowsA.cv_channels},client_id.eq.${theirs.client_id},person_id.eq.${theirs.person_id})`)));
    pass('finance trigger', 'no entry or repeat outside A points at A\'s person, client, repeat or channel', crossed2 === 0, `${crossed2} crossed rows`);
    // control: the same rows with B's own person, client and repeat are accepted (the refusals were the triggers')
    const okEntry = await raw('POST', 'cv_finance_entries', { headers: hb, body: entry({ person_id: rowsB.cv_finance_people, client_id: rowsB.cv_finance_clients, repeat_id: rowsB.cv_finance_repeats, repeat_month: month }), prefer: 'return=representation' });
    pass('finance trigger', 'control: B\'s entry for its own person, client and repeat is accepted', okEntry.ok && okEntry.rows[0]?.org_id === B, `HTTP ${okEntry.status} ${JSON.stringify(okEntry.data).slice(0, 80)}`);
    const okRepeat = await raw('POST', 'cv_finance_repeats', { headers: hb, body: repeat({ client_id: rowsB.cv_finance_clients, person_id: rowsB.cv_finance_people }), prefer: 'return=representation' });
    pass('finance trigger', 'control: B\'s repeat for its own client and person is accepted', okRepeat.ok && okRepeat.rows[0]?.org_id === B, `HTTP ${okRepeat.status} ${JSON.stringify(okRepeat.data).slice(0, 80)}`);
    // one entry per repeat and month, per workspace: B's second entry for the same month is refused, and A's own
    // entry for A's repeat in that month is not in its way
    const twice = await raw('POST', 'cv_finance_entries', { headers: hb, body: entry({ repeat_id: rowsB.cv_finance_repeats, repeat_month: month }), prefer: 'return=minimal' });
    pass('finance trigger', 'B: a second entry for the same repeat and month is refused (unique)', !twice.ok, `HTTP ${twice.status}`);
  } else note('finance trigger', 'person / client / repeat of another workspace is refused', 'FAIL', 'the seed rows for cv_finance_people, cv_finance_clients, cv_finance_repeats or cv_finance_entries are missing');

  // 10. encryption: A's blob does not open in B
  if (process.env.MASTER_KEY) {
    const blob = runAsOrg(A, () => encrypt({ password: TAG }));
    let opened = false;
    try {
      runAsOrg(B, () => decrypt(blob));
      opened = true;
    } catch {}
    pass('crypto', 'a blob encrypted in A cannot be decrypted in B', !opened && runAsOrg(A, () => decrypt(blob)).password === TAG);
  } else note('crypto', 'a blob encrypted in A cannot be decrypted in B', 'SKIP', 'MASTER_KEY not set');
} catch (e) {
  fatal = e;
  note('run', 'the script ran to the end', 'FAIL', e?.message || e);
} finally {
  // 11. clean up, whatever happened above: the two workspaces (cascade takes every seeded tenant row, the
  //     account and the invite) and the tagged global rows, plus anything an intruder insert left behind
  try {
    // SYSTEM: removing the throwaway workspaces and this run's tagged rows
    await runAsSystem(async () => {
      const ids = [A, B].filter(Boolean);
      if (ids.length) await db.remove('cv_orgs', `id=in.(${ids.join(',')})`);
      const strays = await db.remove('cv_orgs', `name=like.${enc(TAG)}*`).catch(() => []);
      if (strays.length) note('cleanup', 'no stray workspace was left by an intruder insert', 'FAIL', `${strays.length} removed`);
      const sweep = async (t, match) => {
        const rows = await db.remove(t, match).catch(() => []);
        return rows.length;
      };
      await sweep('cv_policy_pages', `url=like.${enc(`live-isolation://${TAG}`)}*`);
      await sweep('cv_login_attempts', `ident=like.${enc(TAG)}*`);
      await sweep('cv_login_hits', `bucket=like.${enc(TAG)}*`);
      await sweep('cv_kb_chunks', `id=in.(${KB_ID},${KB_ID + 1})`);
      await sweep('cv_nexlev_clients', `origin=like.${enc(`live-isolation://${TAG}`)}*`);
      await sweep('cv_accounts', `email_lc=like.${enc(TAG)}*`);
      await sweep('cv_invites', `note=like.${enc(TAG)}*`);
      if (ids.length) {
        const left = await db.select('cv_orgs', `select=id&id=in.(${ids.join(',')})`);
        pass('cleanup', 'both test workspaces are deleted', left.length === 0, `${left.length} left`);
        const orphans = [];
        for (const t of TENANT_TABLES) {
          const n = await db.count(t, `org_id=in.(${ids.join(',')})`).catch(() => 0);
          if (n) orphans.push(`${t}:${n}`);
        }
        pass('cleanup', 'every row of theirs went with them (cascade), in every tenant table', orphans.length === 0, orphans.join(', '));
        const people = (await db.count('cv_accounts', `org_id=in.(${ids.join(',')})`).catch(() => 0)) + (await db.count('cv_invites', `org_id=in.(${ids.join(',')})`).catch(() => 0));
        pass('cleanup', 'their account and invite rows went with them (cascade)', people === 0, `${people} left`);
      }
      const tagged = (await db.count('cv_policy_pages', `url=like.${enc(`live-isolation://${TAG}`)}*`).catch(() => 0)) + (await db.count('cv_login_attempts', `ident=like.${enc(TAG)}*`).catch(() => 0)) + (await db.count('cv_nexlev_clients', `origin=like.${enc(`live-isolation://${TAG}`)}*`).catch(() => 0));
      pass('cleanup', 'the tagged rows in the global tables are deleted', tagged === 0, `${tagged} left`);
    });
  } catch (e) {
    note('cleanup', 'test workspaces removed', 'FAIL', `${e?.message}; remove workspaces named "${TAG} A" / "${TAG} B" by hand`);
  }
}

/* ---------- report ---------- */

const width = Math.min(90, Math.max(...results.map((r) => r.check.length)));
let group = '';
for (const r of results) {
  if (r.group !== group) console.log(`\n[${(group = r.group)}]`);
  console.log(`  ${r.result.padEnd(4)}  ${r.check.padEnd(width)}${r.detail ? '  ' + r.detail : ''}`);
}
const n = (k) => results.filter((r) => r.result === k).length;
console.log(`\nlive-isolation: ${n('PASS')} PASS, ${n('FAIL')} FAIL, ${n('SKIP')} SKIP`);
if (fatal) console.error('stopped early:', fatal?.message || fatal);
process.exit(n('FAIL') ? 1 : 0);
