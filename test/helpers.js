// Test helpers: in-memory PostgREST-ish mock for `db` (workspace-aware, like the real database), fake req/res.
import { Readable } from 'node:stream';
import crypto from 'node:crypto';
import { __enterOrgForTests, runAsOrg, runAsSystem, currentOrg, isSystem, isTenantTable } from '../lib/tenant.js';
import { db as sharedDb, scopeRequest, matchQuery, DbError } from '../lib/db.js';
import { hashKey, newRawKey } from '../lib/crypto.js';
import { signCookie } from '../lib/auth.js';
import { countDb } from '../lib/reqctx.js';

/** The workspace old tests live in: rows seeded without an org_id belong to it, and code a test calls directly
 *  (outside the HTTP handler) runs as it. The handler itself never uses it: it drops the ambient context first. */
export const TEST_ORG = 'a0a0a0a0-0000-4000-8000-00000000a001';

/** The untouched db methods (before any mockDb): test/db-tenancy.test.js checks the real request rewriting. */
export const REAL_DB = Object.freeze({ ...sharedDb });

const TEST_MASTER_KEY = crypto.randomBytes(32).toString('base64'); // one key for the whole run (all files share a process)

export function setTestEnv() {
  process.env.SUPABASE_URL = 'http://mock.invalid';
  process.env.SUPABASE_KEY = 'mock';
  process.env.DB_APP_SECRET = 'test-db-app-secret-0123456789abcdef';
  process.env.MASTER_KEY = TEST_MASTER_KEY;
  process.env.KEY_PEPPER = 'test-pepper';
  process.env.SESSION_SECRET = 'test-session-secret';
  process.env.CRON_SECRET = 'test-cron';
  __enterOrgForTests(TEST_ORG); // test-only: the rest of this file's tests run as TEST_ORG unless they say otherwise
}

/** Run `fn` as a workspace / in system mode (tests that build two workspaces). */
export const asOrg = (orgId, fn) => runAsOrg(orgId, fn);
export const asSystem = (fn) => runAsSystem(fn);

/** `or=(a.ilike."*x*",b.ilike."*x*")` (the quoted form the search helpers build) -> a row test; any other
 *  or= group -> null (ignored, as before). */
const OR_ILIKE = /^\((?:[a-z_]+\.ilike\."(?:[^"\\]|\\.)*"(?:,|(?=\))))+\)$/;
const reEscape = (c) => c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function orIlike(v) {
  if (!OR_ILIKE.test(v)) return null;
  const terms = [...v.matchAll(/([a-z_]+)\.ilike\."((?:[^"\\]|\\.)*)"/g)].map((m) => {
    const like = m[2].replace(/\\(.)/g, '$1'); // undo the quoting; what is left is the LIKE pattern
    let re = '';
    for (let i = 0; i < like.length; i++) {
      const c = like[i];
      if (c === '\\' && i + 1 < like.length) re += reEscape(like[++i]);
      else if (c === '*' || c === '%') re += '.*';
      else if (c === '_') re += '.';
      else re += reEscape(c);
    }
    return { col: m[1], re: new RegExp('^' + re + '$', 'is') };
  });
  return (row) => terms.some((t) => t.re.test(String(row[t.col] ?? '')));
}

function parse(query) {
  const filters = [];
  const groups = [];
  for (const part of String(query || '').split('&')) {
    if (!part) continue;
    const i = part.indexOf('=');
    const k = part.slice(0, i);
    const v = decodeURIComponent(part.slice(i + 1));
    if (k === 'or') {
      const g = orIlike(v);
      if (g) groups.push(g);
      continue;
    }
    if (['select', 'order', 'limit', 'offset', 'on_conflict'].includes(k) || k.includes('.')) continue; // a.b = embed filter, see select
    const dot = v.indexOf('.');
    filters.push({ k, op: v.slice(0, dot), val: v.slice(dot + 1) });
  }
  return (row) =>
    groups.every((g) => g(row)) &&
    filters.every(({ k, op, val }) => {
      const x = row[k];
      if (op === 'eq') return String(x) === val;
      if (op === 'neq') return String(x) !== val;
      if (op === 'is') return val === 'null' ? x == null : String(x) === val;
      if (op === 'not' && val === 'is.null') return x != null; // 2026-12-10: the Waste tab
      if (op === 'gte') return x != null && String(x) >= val;
      if (op === 'gt') return x != null && String(x) > val;
      if (op === 'lt') return x != null && String(x) < val;
      if (op === 'in') return val.replace(/^\(|\)$/g, '').split(',').includes(String(x));
      if (op === 'like') return new RegExp(`^${val.replace(/\*/g, '.*')}$`).test(String(x ?? ''));
      return true;
    });
}

/**
 * Installs an in-memory implementation on the shared db object. Returns the tables.
 * It behaves like the real database behind lib/db.js:
 *  - every call first goes through the production rules (scopeRequest): no context -> TenantError, a global
 *    table from a workspace -> TenantError, a foreign org_id in a filter or a row -> TenantError;
 *  - then row-level security is imitated independently of the query text: a workspace sees and changes only
 *    rows whose org_id is its own, system mode sees everything, inserts are stamped with the workspace.
 * Seed rows (and rows a test pushes into `tables` later) that have no org_id belong to TEST_ORG.
 */
export function mockDb(db, tables = {}) {
  const t = (name) => {
    const rows = (tables[name] ||= []);
    if (isTenantTable(name)) for (const r of rows) if (r && r.org_id === undefined) r.org_id = TEST_ORG;
    return rows;
  };
  for (const name of Object.keys(tables)) t(name); // seed rows get their workspace now (a test may snapshot them)
  if (!t('cv_orgs').some((o) => o.id === TEST_ORG)) {
    tables.cv_orgs.push({ id: TEST_ORG, name: 'Test workspace', status: 'active', plan: 'pilot', limits: {}, created_at: new Date().toISOString() });
  }
  /** Row-level security: which rows of `name` the current context may touch. */
  const rls = (name) => {
    if (isSystem()) return () => true;
    const org = currentOrg();
    if (!isTenantTable(name)) return () => true; // only shared-read global tables get this far (scopeRequest)
    return (r) => r.org_id === org;
  };
  const visible = (name) => t(name).filter(rls(name));
  let seq = 1;
  db.select = async (name, q = 'select=*') => {
    countDb(); // one round trip, as lib/db.js request() counts it
    const s = scopeRequest('GET', name, q);
    let rows = visible(name).filter(parse(s.query));
    // select=*,cv_channels!inner(...) + cv_channels.col=op.val (2026-12-09): embed the channel, drop rows without one.
    if (/cv_channels!inner/.test(s.query)) {
      const sub = s.query.split('&').filter((p) => p.startsWith('cv_channels.')).map((p) => p.slice(12)).join('&');
      const ok = parse(sub);
      const channels = visible('cv_channels');
      rows = rows
        .map((r) => ({ ...r, cv_channels: channels.find((c) => c.id === r.channel_id) }))
        .filter((r) => r.cv_channels && ok(r.cv_channels));
    }
    // select=...,alias:cv_table!fk_column(cols) (2026-12-12, the session lookup of lib/auth.js): a to-one embed
    // along a foreign key column -> row[alias] = the row of cv_table whose id is row[fk_column], or null. Row-level
    // security of the embedded table applies on its own, as in PostgREST. `tables.__noEmbed = true` makes this
    // database refuse such a select the way PostgREST does when it does not know the relationship (PGRST200).
    const embeds = [...(new URLSearchParams(s.query).get('select') || '').matchAll(/([a-z_]+):(cv_[a-z0-9_]+)!([a-z_]+)\(([^)]*)\)/g)];
    if (embeds.length) {
      if (tables.__noEmbed) throw new DbError(400, { code: 'PGRST200', message: `Could not find a relationship between '${name}' and '${embeds[0][2]}' in the schema cache` });
      rows = rows.map((r) => {
        const out = { ...r };
        for (const [, alias, table, col, cols] of embeds) {
          const hit = visible(table).find((x) => x.id === r[col]) || null;
          out[alias] = hit && cols !== '*' ? Object.fromEntries(cols.split(',').map((c) => [c, hit[c]])) : hit && { ...hit };
        }
        return out;
      });
    }
    // order=col.asc,col2.desc and limit=N (like PostgREST)
    const params = new URLSearchParams(s.query);
    const order = params.get('order');
    if (order) {
      const keys = order.split(',').map((o) => o.split('.'));
      rows = [...rows].sort((a, b) => {
        for (const [col, dir] of keys) {
          const x = String(a[col] ?? '');
          const y = String(b[col] ?? '');
          if (x !== y) return (x < y ? -1 : 1) * (dir === 'desc' ? -1 : 1);
        }
        return 0;
      });
    }
    const offset = Number(params.get('offset'));
    if (offset > 0) rows = rows.slice(offset);
    const limit = Number(params.get('limit'));
    if (limit > 0) rows = rows.slice(0, limit);
    return rows.map((r) => ({ ...r }));
  };
  db.selectAll = db.select;
  db.one = async (name, q) => (await db.select(name, q))[0] || null;
  db.count = async (name, q = '') => {
    countDb(); // one round trip, as lib/db.js request() counts it
    const s = scopeRequest('HEAD', name, `select=*${q ? `&${q}` : ''}`);
    return visible(name).filter(parse(s.query)).length;
  };
  db.insert = async (name, rows, { upsert = false, onConflict = '' } = {}) => {
    countDb(); // one round trip, as lib/db.js request() counts it
    const s = scopeRequest('POST', name, onConflict ? `on_conflict=${onConflict}` : '', rows);
    // upsert on named columns (resolution=merge-duplicates): the conflict target is what production sends, so in a
    // workspace it starts with org_id and a row of another workspace can never be the one that is merged into.
    const target = upsert && onConflict ? new URLSearchParams(s.query).get('on_conflict').split(',') : null;
    const out = [];
    for (const r of Array.isArray(s.body) ? s.body : [s.body]) {
      const old = target && visible(name).find((x) => target.every((c) => x[c] !== undefined && String(x[c]) === String(r[c])));
      if (old) {
        Object.assign(old, r);
        out.push(old);
        continue;
      }
      // cv_setup: at most one row, id = 1 (its primary key). A second insert is refused, as Postgres refuses it.
      if (name === 'cv_setup' && t(name).some((x) => Number(x.id) === Number(r.id ?? 1))) throw new DbError(409, { code: '23505', message: 'duplicate key value violates unique constraint "cv_setup_pkey"' });
      const row = { id: name === 'cv_activity' || name === 'cv_chat_msgs' ? seq++ : name === 'cv_setup' ? 1 : crypto.randomUUID(), at: new Date().toISOString(), created_at: new Date().toISOString(), ...r };
      t(name).push(row);
      out.push(row);
    }
    return out.map((r) => ({ ...r }));
  };
  db.update = async (name, match, patch) => {
    countDb(); // one round trip, as lib/db.js request() counts it
    const q = matchQuery(match);
    if (!q) throw new Error('update() without a filter is not allowed.');
    const s = scopeRequest('PATCH', name, q, patch);
    const rows = visible(name).filter(parse(s.query));
    rows.forEach((r) => Object.assign(r, s.body));
    return rows.map((r) => ({ ...r }));
  };
  db.remove = async (name, match) => {
    countDb(); // one round trip, as lib/db.js request() counts it
    const q = matchQuery(match);
    if (!q) throw new Error('remove() without a filter is not allowed.');
    const s = scopeRequest('DELETE', name, q);
    const f = parse(s.query);
    const gone = new Set(visible(name).filter(f));
    tables[name] = t(name).filter((r) => !gone.has(r));
    return [...gone];
  };
  installRateHit(db, tables);
  return tables;
}

/**
 * db.rpc with cv_rate_hit as Postgres runs it (schema.sql): the production rules first (a
 * context, RPC_ALLOW), then ONE atomic step on (org_id, bucket, win) of the calling workspace (nothing is awaited
 * between the read and the write, so two calls at the same moment are both counted), the same argument checks,
 * and the same clean-up of the bucket's old windows. System mode has no workspace: the insert fails, as it does
 * in the database. `calls` (optional) collects { org, p_bucket, p_win, p_n } of every call. mockDb installs it.
 */
export function installRateHit(db, tables, calls = []) {
  db.rpc = async (fn, args = {}) => {
    countDb(); // one round trip, as lib/db.js request() counts it
    scopeRequest('POST', `rpc/${fn}`, '', args);
    if (fn === 'cv_login_hit') return loginHitMock(tables, args);
    if (fn === 'cv_kb_search') return kbSearchMock(tables, args);
    if (fn !== 'cv_rate_hit') return [];
    const a = args && typeof args === 'object' ? args : {};
    const extra = Object.keys(a).filter((k) => !['p_bucket', 'p_win', 'p_n'].includes(k));
    if (extra.length || a.p_bucket === undefined || a.p_win === undefined || a.p_n === undefined) {
      throw new DbError(404, { code: 'PGRST202', message: 'Could not find the function public.cv_rate_hit with these arguments' });
    }
    const { p_bucket: bucket, p_win: win, p_n: n } = a;
    if (typeof bucket !== 'string' || bucket.length < 1 || bucket.length > 120) throw new DbError(400, { code: '22023', message: 'cv_rate_hit: bad bucket' });
    if (typeof win !== 'string' || !Number.isFinite(Date.parse(win)) || !Number.isInteger(n) || n < -100000 || n > 100000) {
      throw new DbError(400, { code: '22023', message: 'cv_rate_hit: bad window or amount' });
    }
    const org = currentOrg();
    if (!org) throw new DbError(400, { code: '23502', message: 'null value in column "org_id" of relation "cv_rate" violates not-null constraint' });
    calls.push({ org, ...a });
    const rows = (tables.cv_rate ||= []);
    let row = rows.find((r) => r.org_id === org && r.bucket === bucket && r.win === win);
    if (!row) rows.push((row = { org_id: org, bucket, win, n: 0 }));
    row.n = Math.max(0, Math.min(row.n + n, 2000000000));
    const cut = Date.parse(win) - (bucket.startsWith('m:') ? 15 * 60000 : 3 * 86400000);
    for (let i = rows.length - 1; i >= 0; i--) {
      const r = rows[i];
      if (r.org_id === org && r.bucket === bucket && Date.parse(r.win) < cut) rows.splice(i, 1);
    }
    return row.n;
  };
  return calls;
}

/**
 * cv_kb_search as Postgres runs it (schema.sql), near enough for tests: row-level security of a
 * global table first (system mode only: any other caller gets NO rows, without an error), then websearch-style
 * matching on whole words of title + text ("a b" = both, "a or b" = either), best first, at most least(p_n, 8).
 */
function kbSearchMock(tables, args) {
  const a = args && typeof args === 'object' ? args : {};
  const extra = Object.keys(a).filter((k) => !['p_q', 'p_n'].includes(k));
  if (extra.length || a.p_q === undefined || a.p_n === undefined) throw new DbError(404, { code: 'PGRST202', message: 'Could not find the function public.cv_kb_search with these arguments' });
  if (!isSystem()) return [];
  const groups = String(a.p_q || '').toLowerCase().split(/\s+or\s+/).map((g) => g.split(/[^\p{L}\p{N}]+/u).filter(Boolean)).filter((g) => g.length);
  const out = [];
  for (const r of tables.cv_kb_chunks || []) {
    const words = new Set(`${r.title || ''} ${r.text || ''}`.toLowerCase().split(/[^\p{L}\p{N}]+/u));
    const rank = groups.filter((g) => g.every((w) => words.has(w))).length;
    if (rank) out.push({ id: r.id, title: r.title || '', text: r.text, rank });
  }
  return out.sort((x, y) => y.rank - x.rank || x.id - y.id).slice(0, Math.max(1, Math.min(Number(a.p_n) || 6, 8)));
}

/** The password of every account addAccount() makes, and its scrypt hash (made once: scrypt is slow on purpose). */
export const TEST_PASSWORD = 'correct horse battery staple';
let testPwHash = null;
export function testPasswordHash() {
  if (!testPwHash) {
    const salt = crypto.randomBytes(16);
    const N = 2 ** 14;
    testPwHash = ['scrypt', N, 8, 1, salt.toString('base64url'), crypto.scryptSync(TEST_PASSWORD.normalize('NFKC'), salt, 32, { N, r: 8, p: 1, maxmem: 256 * N * 8 }).toString('base64url')].join('$');
  }
  return testPwHash;
}

/**
 * An e-mail account (cv_accounts row, password TEST_PASSWORD) for a key that is already in `tables`.
 * `owner: true` also names the key as the owner of its workspace (cv_orgs.owner_key_id), as sign-up does.
 * The session is then an ACCOUNT session only if the key's key_hash starts with 'account:' (`accountKey: true`
 * rewrites it, as lib/account.js makes such keys: no raw access key matches it any more).
 */
export function addAccount(tables, keyRow, { email = `${keyRow.id.slice(0, 8)}@example.com`, name = keyRow.name, owner = false, accountKey = false } = {}) {
  const acc = { id: crypto.randomUUID(), org_id: keyRow.org_id, key_id: keyRow.id, email_lc: email, name, pw_hash: testPasswordHash(), recovery_hash: null, created_at: new Date().toISOString(), last_login_at: null, disabled_at: null, pw_changed_at: null, known_ips: [] };
  (tables.cv_accounts ||= []).push(acc);
  if (accountKey) keyRow.key_hash = `account:${crypto.randomBytes(32).toString('hex')}`;
  if (owner) {
    const org = (tables.cv_orgs || []).find((o) => o.id === keyRow.org_id);
    if (org) org.owner_key_id = keyRow.id;
  }
  return acc;
}

/**
 * cv_login_hit as Postgres runs it (schema.sql): ONE atomic step on (bucket, win) of the global
 * table cv_login_hits (nothing is awaited between the read and the write), the same argument checks, and
 * row-level security of a global table: system mode only, anything else is refused.
 */
function loginHitMock(tables, args) {
  const a = args && typeof args === 'object' ? args : {};
  const extra = Object.keys(a).filter((k) => !['p_bucket', 'p_win', 'p_n'].includes(k));
  if (extra.length || a.p_bucket === undefined || a.p_win === undefined || a.p_n === undefined) {
    throw new DbError(404, { code: 'PGRST202', message: 'Could not find the function public.cv_login_hit with these arguments' });
  }
  const { p_bucket: bucket, p_win: win, p_n: n } = a;
  if (typeof bucket !== 'string' || bucket.length < 1 || bucket.length > 120) throw new DbError(400, { code: '22023', message: 'cv_login_hit: bad bucket' });
  if (typeof win !== 'string' || !Number.isFinite(Date.parse(win)) || !Number.isInteger(n) || n < -100 || n > 100) throw new DbError(400, { code: '22023', message: 'cv_login_hit: bad window or amount' });
  if (!isSystem()) throw new DbError(403, { code: '42501', message: 'new row violates row-level security policy for table "cv_login_hits"' });
  const rows = (tables.cv_login_hits ||= []);
  let row = rows.find((r) => r.bucket === bucket && r.win === win);
  if (!row) rows.push((row = { bucket, win, n: 0 }));
  row.n = Math.max(0, Math.min(row.n + n, 2000000000));
  const cut = Date.parse(win) - 2 * 86400000;
  for (let i = rows.length - 1; i >= 0; i--) if (rows[i].bucket === bucket && Date.parse(rows[i].win) < cut) rows.splice(i, 1);
  return row.n;
}

/**
 * A second (third, ...) workspace for a test: pushes a cv_orgs row and an admin key into `tables`.
 *   const A = makeOrg(tables, 'Alpha');
 *   await call(handleRequest, { url: '/api/channels', headers: A.headers });      // signed in as A's admin
 *   const cookie = await A.login(handleRequest);                                  // the same through POST /api/login
 *   const k = A.addKey({ role: 'team', team_id: A.addTeam('Blue').id, perms: { reveal: true } });   // k.headers
 *   await A.run(() => db.insert('cv_channels', {...}));                           // code run as workspace A
 */
export function makeOrg(tables, name = 'Workspace', { status = 'active', limits = {} } = {}) {
  const now = () => new Date().toISOString();
  const org = { id: crypto.randomUUID(), name, status, plan: 'pilot', limits, created_at: now() };
  (tables.cv_orgs ||= []).push(org);
  /** A live cv_sessions row for the key -> the Cookie header value. */
  const session = (keyRow) => {
    const sid = crypto.randomUUID();
    const exp = Math.floor(Date.now() / 1000) + 3600;
    (tables.cv_sessions ||= []).push({ id: sid, org_id: org.id, key_id: keyRow.id, expires_at: new Date(exp * 1000).toISOString(), revoked_at: null, created_at: now() });
    return `cv_s=${signCookie(sid, exp)}`;
  };
  const addKey = ({ role = 'admin', team_id = null, perms = {}, name: keyName = `${name} ${role}` } = {}) => {
    const raw = newRawKey(role);
    const row = { id: crypto.randomUUID(), org_id: org.id, name: keyName, role, team_id, key_hash: hashKey(raw), key_last4: raw.slice(-4), perms, expires_at: null, revoked_at: null, created_at: now() };
    (tables.cv_keys ||= []).push(row);
    const cookie = session(row);
    return { row, raw, cookie, headers: { cookie } };
  };
  const addTeam = (teamName = 'Team') => {
    const row = { id: crypto.randomUUID(), org_id: org.id, name: teamName, color: '#64748B', created_at: now() };
    (tables.cv_teams ||= []).push(row);
    return row;
  };
  const admin = addKey({ role: 'admin', name: `${name} admin` });
  return {
    org,
    id: org.id,
    adminKey: admin.row,
    rawKey: admin.raw,
    cookie: admin.cookie,
    headers: admin.headers,
    session,
    addKey,
    addTeam,
    run: (fn) => runAsOrg(org.id, fn),
    /** POST /api/login with a raw key (default: the admin's) -> { cookie } for `headers`. */
    async login(handleRequest, raw = admin.raw) {
      const r = await call(handleRequest, { method: 'POST', url: '/api/login', body: { key: raw } });
      if (r.status !== 200) throw new Error(`login failed: ${r.status} ${JSON.stringify(r.json)}`);
      return { cookie: /^(cv_s=[^;]+)/.exec(r.headers['Set-Cookie'])[1] };
    },
  };
}

/**
 * A 429 answer of the handler: the JSON is `expected` plus `retryAfterSec` (whole seconds, 1 to a day), and the
 * Retry-After header carries the same number. -> retryAfterSec
 */
export function assert429(r, expected, message = '') {
  const { retryAfterSec, ...rest } = r.json || {};
  const where = message ? `${message}: ` : '';
  if (r.status !== 429 || JSON.stringify(rest) !== JSON.stringify(expected)) throw new Error(`${where}expected 429 ${JSON.stringify(expected)}, got ${r.status} ${JSON.stringify(r.json)}`);
  if (!Number.isInteger(retryAfterSec) || retryAfterSec < 1 || retryAfterSec > 86400) throw new Error(`${where}retryAfterSec must be whole seconds from 1 to 86400, got ${JSON.stringify(retryAfterSec)}`);
  if (r.headers['Retry-After'] !== String(retryAfterSec)) throw new Error(`${where}Retry-After header ${JSON.stringify(r.headers['Retry-After'])} is not retryAfterSec ${retryAfterSec}`);
  return retryAfterSec;
}

/** Fake request. State-changing calls get a same-origin Origin header unless `headers.origin` is given (null = none). */
export async function call(handleRequest, { method = 'GET', url, body, headers = {}, ip = '127.0.0.1' }) {
  const data = body === undefined ? [] : [Buffer.from(JSON.stringify(body))];
  const req = Readable.from(data);
  req.method = method;
  req.url = url;
  const h = { host: 'localhost', ...(method !== 'GET' && method !== 'HEAD' ? { origin: 'http://localhost' } : {}), ...headers };
  for (const k of Object.keys(h)) if (h[k] === null) delete h[k];
  req.headers = h;
  req.socket = { remoteAddress: ip };
  const res = {
    statusCode: 0,
    headers: {},
    body: '',
    headersSent: false,
    writeHead(code, h) {
      this.statusCode = code;
      this.headers = { ...this.headers, ...h };
      this.headersSent = true;
    },
    setHeader(k, v) {
      this.headers[k] = v;
    },
    end(b) {
      if (b) this.body += b;
    },
  };
  await handleRequest(req, res);
  let parsed = null;
  try {
    parsed = JSON.parse(res.body);
  } catch {}
  return { status: res.statusCode, headers: res.headers, json: parsed };
}
