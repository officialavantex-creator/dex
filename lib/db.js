// Supabase PostgREST via plain fetch. `db` is a mutable object so tests can swap methods.
//
// request() is the single choke point of the tenancy contract (SECURITY.md): it refuses to run without a
// workspace or system context (lib/tenant.js), sends the context to Postgres as headers (row-level security
// does the real isolation there) and, as a second independent layer, rewrites every workspace-mode call so it
// can only name its own workspace. SUPABASE_KEY is the anon/publishable key: the server never holds service_role.
import { TenantError, currentOrg, isSystem, isOrgId, GLOBAL_TABLES, SHARED_READ_TABLES, RPC_ALLOW, TABLE_RE } from './tenant.js';

import { countDb } from './reqctx.js';

export { TenantError };

export class DbError extends Error {
  constructor(status, body) {
    super(body?.message || `Database error ${status}`);
    this.status = status;
    this.code = body?.code || null;
    this.details = body?.details || null;
  }
}

const PAGE = 1000; // Supabase default max-rows

/**
 * The text of a caught error that may be sent to a client or stored in a customer's own log.
 * A database error (PostgREST's message names tables, columns and constraints), a network failure and a
 * programming error become one stable word, and the detail goes to the server log. A TenantError is thrown on:
 * it is a bug or an attack and must reach the handler's own answer (500 server_error, logged as [tenant]).
 * Only messages the app wrote itself (new Error('...'), HttpError codes) pass, cut to `max`.
 */
export function clientError(e, max = 200, fallback = 'failed') {
  if (e instanceof TenantError) throw e;
  if (e instanceof DbError) return dbSafeMessage(e);
  const timeout = e?.name === 'AbortError' || e?.name === 'TimeoutError';
  if (timeout || e instanceof TypeError || e instanceof RangeError || e instanceof ReferenceError || e instanceof SyntaxError || e?.cause) {
    console.error('[api]', e?.stack || e, e?.cause ? `cause: ${e.cause.code || ''} ${e.cause.message || e.cause}` : '');
    if (timeout) return 'timeout';
    return e instanceof TypeError && /fetch failed|network|socket|terminated/i.test(String(e.message)) ? 'network_error' : 'server_error';
  }
  const text = typeof e?.payload?.error === 'string' ? e.payload.error : typeof e?.message === 'string' ? e.message : '';
  return text.replace(/\s+/g, ' ').trim().slice(0, max) || fallback;
}

/** The narrow form of clientError for code that reports the errors of OTHER services (YouTube, an AI provider)
 *  in their own words: only the database's words are replaced ('database_error', detail to the server log), and
 *  a TenantError is thrown on. Everything else -> e.message (or `fallback`). */
export function dbSafeMessage(e, fallback = '') {
  if (e instanceof TenantError) throw e;
  if (e instanceof DbError) {
    console.error('[db]', e.status, e.code, e.message);
    return 'database_error';
  }
  return typeof e?.message === 'string' && e.message ? e.message : fallback;
}

/** Encode a filter value for a PostgREST query string. */
export const enc = (v) => encodeURIComponent(String(v));

/** {a:'x', b:null} -> 'a=eq.x&b=is.null'; strings pass through untouched. */
export function matchQuery(match) {
  if (!match) return '';
  if (typeof match === 'string') return match;
  return Object.entries(match)
    .map(([k, v]) => (v === null ? `${k}=is.null` : `${k}=eq.${enc(v)}`))
    .join('&');
}

/* ---------- tenancy: rewrite + refuse ---------- */

const dec = (v) => {
  try {
    return decodeURIComponent(String(v));
  } catch {
    return String(v);
  }
};
const LOGICAL_RE = /(^|\.)(or|and)$/; // or=, and=, not.or=, tbl.or= ...
const EMBED_RE = /(?:([a-z0-9_]+):)?(cv_[a-z0-9_]+)(?:![a-z0-9_]+)*\(/g; // [alias:]cv_table[!inner](

/** Workspace mode, tenant table: validate the caller's query and pin it to `org`. */
function scopeQuery(method, table, query, org) {
  const out = [];
  const have = new Set(); // embed names the caller already pinned itself
  let select = '';
  for (const part of String(query || '').split('&')) {
    if (!part) continue;
    const i = part.indexOf('=');
    const k = dec(i < 0 ? part : part.slice(0, i));
    const v = dec(i < 0 ? '' : part.slice(i + 1));
    if (k === 'org_id' || k.endsWith('.org_id')) {
      // rule 1 of the contract: nobody names another workspace. The only value let through is our own.
      if (v.toLowerCase() !== `eq.${org}`) throw new TenantError(`db ${method} ${table}: an org_id filter that is not the current workspace.`);
      if (k === 'org_id') continue; // ours is appended once below
      have.add(k.slice(0, -'.org_id'.length));
    } else if (LOGICAL_RE.test(k) && /org_id/i.test(v)) {
      throw new TenantError(`db ${method} ${table}: org_id inside an or/and group.`);
    } else if (k === 'on_conflict') {
      const cols = v.split(',').map((c) => c.trim()).filter(Boolean);
      out.push(`on_conflict=${(cols.includes('org_id') ? cols : ['org_id', ...cols]).join(',')}`);
      continue;
    } else if (k === 'select') select = v;
    out.push(part);
  }
  if (method === 'POST') return out.join('&'); // an insert has no row filter; its rows are stamped instead
  // Embedded resources are other tables: pin each embedded tenant table too, refuse a global one.
  for (const m of select.matchAll(EMBED_RE)) {
    const [, alias, embedded] = m;
    if (GLOBAL_TABLES.has(embedded)) {
      if (SHARED_READ_TABLES.has(embedded)) continue;
      throw new TenantError(`db ${method} ${table}: embeds the global table ${embedded}.`);
    }
    const name = alias || embedded;
    if (!have.has(name)) {
      have.add(name);
      out.push(`${name}.org_id=eq.${org}`);
    }
  }
  out.push(`org_id=eq.${org}`);
  return out.join('&');
}

/** A POST body row for a tenant table, forced into `org`. A different org_id from the caller is refused. */
function stampRow(method, table, row, org) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) throw new TenantError(`db ${method} ${table}: a row must be an object.`);
  const given = row.org_id;
  if (given != null && String(given).toLowerCase() !== org) throw new TenantError(`db ${method} ${table}: a row for another workspace.`);
  return { ...row, org_id: org };
}

/**
 * The tenancy rules for one PostgREST call. Pure (reads only the current context): the in-memory test database
 * (test/helpers.js) runs the same function, so tests and production refuse the same things.
 * -> { query, body, headers } to send; throws TenantError.
 */
export function scopeRequest(method, table, query = '', body = undefined) {
  const m = String(method || '').toUpperCase();
  const name = String(table || '');
  const system = isSystem();
  const org = currentOrg();
  if (!system && !org) throw new TenantError(`db ${m} ${name}: no workspace context (runAsOrg / runAsSystem).`);
  if (!['GET', 'HEAD', 'POST', 'PATCH', 'DELETE'].includes(m)) throw new TenantError(`db ${m} ${name}: method not allowed.`);
  const headers = system ? { 'x-cv-mode': 'system' } : { 'x-cv-org': org };

  if (name.startsWith('rpc/')) {
    const fn = name.slice(4);
    if (m !== 'POST' || !/^[a-z0-9_]+$/.test(fn) || !RPC_ALLOW.has(fn)) throw new TenantError(`db rpc ${fn}: not in RPC_ALLOW.`);
    return { query: '', body, headers };
  }
  if (!TABLE_RE.test(name)) throw new TenantError(`db ${m}: "${name.slice(0, 60)}" is not a cv_ table.`);
  const global = GLOBAL_TABLES.has(name);

  if (system) {
    // No rewriting. A tenant row must say which workspace it is for; a row never moves between workspaces.
    if (!global && m === 'POST') {
      for (const row of Array.isArray(body) ? body : [body]) {
        if (!row || typeof row !== 'object' || !isOrgId(row.org_id)) throw new TenantError(`db POST ${name}: system mode must pass org_id on every row.`);
      }
    }
    if (!global && m === 'PATCH' && body && typeof body === 'object' && 'org_id' in body) throw new TenantError(`db PATCH ${name}: org_id cannot be changed.`);
    return { query: String(query || ''), body, headers };
  }

  if (global) {
    if (SHARED_READ_TABLES.has(name) && (m === 'GET' || m === 'HEAD')) return { query: String(query || ''), body, headers };
    throw new TenantError(`db ${m} ${name}: global table, system mode only.`);
  }

  let outBody = body;
  if (m === 'POST') {
    if (body === undefined || body === null) throw new TenantError(`db POST ${name}: no rows.`);
    outBody = Array.isArray(body) ? body.map((r) => stampRow(m, name, r, org)) : stampRow(m, name, body, org);
  } else if (m === 'PATCH') {
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new TenantError(`db PATCH ${name}: the patch must be an object.`);
    if ('org_id' in body) {
      if (body.org_id == null || String(body.org_id).toLowerCase() !== org) throw new TenantError(`db PATCH ${name}: org_id cannot be changed.`);
      const { org_id: _same, ...rest } = body;
      outBody = rest;
    }
  }
  return { query: scopeQuery(m, name, query, org), body: outBody, headers };
}

async function request(method, table, query = '', { body, prefer, headers = {} } = {}) {
  const scoped = scopeRequest(method, table, query, body); // throws before anything leaves the process
  const secret = process.env.DB_APP_SECRET;
  if (!secret) throw new TenantError('DB_APP_SECRET missing.');
  query = scoped.query;
  body = scoped.body;
  const base = String(process.env.SUPABASE_URL || '').replace(/\/$/, '');
  const key = process.env.SUPABASE_KEY;
  const url = `${base}/rest/v1/${table}${query ? `?${query}` : ''}`;
  // The context headers come last: a caller-supplied header can never replace them.
  const h = { apikey: key, Authorization: `Bearer ${key}`, ...headers, ...scoped.headers, 'x-cv-secret': secret };
  if (body !== undefined) h['Content-Type'] = 'application/json';
  if (prefer) h.Prefer = prefer;
  // Reads are retried on network-level failures (stale keep-alive sockets get reset now and then).
  const tries = method === 'GET' || method === 'HEAD' ? 3 : 1;
  countDb(); // one round trip of this request (Server-Timing with DEBUG_TIMING=1, test/latency.test.js)
  // fetch() uses Node's global undici dispatcher: connections to PostgREST are kept alive and reused between the
  // requests of a warm instance. Never pass a per-request agent / dispatcher here (it would open a new TLS
  // connection for every call).
  let r;
  for (let i = 1; ; i++) {
    try {
      r = await fetch(url, {
        method,
        headers: h,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(20000),
      });
      break;
    } catch (e) {
      if (i >= tries) throw e;
      await new Promise((res) => setTimeout(res, 150 * i));
    }
  }
  const text = await r.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { message: text.slice(0, 200) };
    }
  }
  if (!r.ok) throw new DbError(r.status, data);
  return { data, headers: r.headers };
}

export const db = {
  /** select('cv_keys', 'select=*&id=eq.x') -> rows (single page, up to 1000) */
  async select(table, query = 'select=*') {
    const { data } = await request('GET', table, query);
    return data || [];
  },

  /** All rows across pages (Range header), capped. */
  async selectAll(table, query = 'select=*', cap = 100000) {
    const out = [];
    for (let from = 0; from < cap; from += PAGE) {
      const { data } = await request('GET', table, query, { headers: { Range: `${from}-${from + PAGE - 1}` } });
      const rows = data || [];
      out.push(...rows);
      if (rows.length < PAGE) break;
    }
    return out;
  },

  async one(table, query) {
    const rows = await db.select(table, `${query}&limit=1`);
    return rows[0] || null;
  },

  /** insert(table, row|rows, {upsert, onConflict, returning}) -> rows */
  async insert(table, rows, { upsert = false, onConflict = '', returning = true } = {}) {
    const prefer = [returning ? 'return=representation' : 'return=minimal'];
    if (upsert) prefer.push('resolution=merge-duplicates');
    const q = onConflict ? `on_conflict=${onConflict}` : '';
    const { data } = await request('POST', table, q, { body: rows, prefer: prefer.join(',') });
    return data || [];
  },

  async update(table, match, patch) {
    const q = matchQuery(match);
    if (!q) throw new Error('update() without a filter is not allowed.');
    const { data } = await request('PATCH', table, q, { body: patch, prefer: 'return=representation' });
    return data || [];
  },

  async remove(table, match) {
    const q = matchQuery(match);
    if (!q) throw new Error('remove() without a filter is not allowed.');
    const { data } = await request('DELETE', table, q, { prefer: 'return=representation' });
    return data || [];
  },

  /** Call a Postgres function: rpc('fn_name', {arg}) -> rows (or the scalar it returns). */
  async rpc(fn, args = {}) {
    const { data } = await request('POST', `rpc/${fn}`, '', { body: args });
    return data ?? [];
  },

  /** Exact row count for a filter. */
  async count(table, query = '') {
    const q = `select=*${query ? `&${query}` : ''}`;
    const { headers } = await request('HEAD', table, q, { prefer: 'count=exact' });
    const range = headers.get('content-range') || '';
    const n = Number(range.split('/')[1]);
    return Number.isFinite(n) ? n : 0;
  },
};

export default db;
