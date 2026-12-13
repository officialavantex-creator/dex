// NexLev: every workspace connects its OWN NexLev accounts (OAuth, the same way Claude connects), and the app
// spreads that workspace's NexLev calls over them. NexLev's free plan counts EVERY tool call (polls included):
// 50 per rolling 7 days per account, so we count too and stop at 48.
//
// NexLev = an MCP server (streamable HTTP, JSON-RPC) with standard MCP OAuth: dynamic client registration + PKCE.
// Tables (SECURITY.md):
//   cv_nexlev_accounts  tenant   tokens AES-GCM encrypted with the WORKSPACE's key, calls used in the last 7 days
//   cv_nexlev_pending   tenant   state -> PKCE verifier (encrypted with the workspace's key), single use, 10 minutes
//   cv_nexlev_clients   GLOBAL   our OAuth client per app origin: system mode only, secret with encryptSystem
// The app origin (redirect URI) comes from env APP_ORIGIN, never from a request's Host header.
// Routes and JSON: lib/routes/.

import crypto from 'node:crypto';
import { db, enc } from './db.js';
import { runAsOrg, runAsSystem, requireOrg, TenantError } from './tenant.js';
import { encrypt, decrypt, encryptSystem, decryptSystem, safeEqual, maskEmail } from './crypto.js';
import { isAdmin, isUuid, keyStatus, parseCookies, isHttps, appOrigin } from './auth.js';
import { getOrg, orgBlock } from './orgs.js';
import { limitsFor, assertBelow, LimitError } from './limits.js';
import { BRAND } from './brand.js';
import { HttpError } from './http-error.js';
import { json, log } from './handler.js';

const fail = (status, error, extra = {}) => {
  throw new HttpError(status, { error, ...extra });
};
const nowIso = () => new Date().toISOString();
const str = (v, n) => String(v ?? '').trim().slice(0, n);

export const NX = {
  base: 'https://prod.dashboard.nexlev.io',
  mcp: 'https://prod.dashboard.nexlev.io/api/claude-mcp',
  authorize: 'https://prod.dashboard.nexlev.io/api/mcp/oauth/authorize',
  token: 'https://prod.dashboard.nexlev.io/api/mcp/oauth/token',
  register: 'https://prod.dashboard.nexlev.io/api/mcp/oauth/register',
  userinfo: 'https://prod.dashboard.nexlev.io/api/mcp/oauth/userinfo',
};
export const WEEK_LIMIT = 50;
const SAFE_LIMIT = 48; // keep 2 spare so a half-finished job (poll) never hits the wall
const WEEK = 7 * 86400e3;
export const CALLBACK_PATH = '/api/nexlev/callback';
/** A Connect that is not finished after this long is dead (the state and the browser cookie). */
export const PENDING_MS = 10 * 60e3;

const b64url = (buf) => Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

/** Calls used in the last 7 days (timestamps kept on the row). */
export function usedThisWeek(acc, now = Date.now()) {
  return (Array.isArray(acc.used) ? acc.used : []).filter((t) => now - Date.parse(t) < WEEK).length;
}
/** The connected account with the most calls left (null when everyone is out). */
export function pickAccount(accounts, now = Date.now(), need = 1, tool = null) {
  const ok = accounts
    .filter((a) => a.status !== 'revoked' && (!a.limit_until || Date.parse(a.limit_until) <= now))
    // some tools have their own daily cap on the free plan (get_similar_channels: 1 per 24 h)
    .filter((a) => !tool || !a.tool_limits || !a.tool_limits[tool] || Date.parse(a.tool_limits[tool]) <= now)
    .map((a) => ({ a, left: SAFE_LIMIT - usedThisWeek(a, now) }))
    .filter((x) => x.left >= need)
    .sort((x, y) => y.left - x.left);
  return ok.length ? ok[0].a : null;
}
/** "Your weekly limit resets on 2026-11-30 at 16:00 UTC" -> ISO time (else +7 days). */
export function resetFromMessage(msg, now = Date.now()) {
  const m = /resets on (\d{4}-\d{2}-\d{2}) at (\d{1,2}:\d{2}) UTC/i.exec(String(msg || ''));
  if (m) {
    const t = Date.parse(`${m[1]}T${m[2].padStart(5, '0')}:00Z`);
    if (Number.isFinite(t)) return new Date(t).toISOString();
  }
  return new Date(now + WEEK).toISOString();
}

/** The cap of NexLev accounts for the current workspace (cv_orgs.limits.nexlevAccounts, else the default). */
export async function maxNexlevAccounts() {
  return limitsFor(await getOrg(requireOrg())).nexlevAccounts;
}

/* ---------------- OAuth ---------------- */

/**
 * The app's public origin, used for the OAuth redirect URI: env APP_ORIGIN and nothing else. A request's Host
 * header is never read (it would let a caller choose where the redirect points). Without APP_ORIGIN:
 *   production (Vercel, or NODE_ENV=production)  -> null: Connect is off until APP_ORIGIN is set
 *   local development                            -> http://localhost:<PORT> (PORT from env, default 5180)
 */
export function nexlevOrigin(env = process.env) {
  if (env.APP_ORIGIN) return appOrigin(null, env); // validated: https, or http for localhost; else null
  if (env.VERCEL || env.NODE_ENV === 'production') return null;
  return `http://localhost:${Number(env.PORT) || 5180}`;
}

/** The OAuth client secret of a cv_nexlev_clients row (stored with encryptSystem) or null. */
function openSecret(row) {
  if (!row?.client_secret) return null;
  try {
    return String(decryptSystem(row.client_secret).s || '') || null;
  } catch {
    console.error('[nexlev] client secret not readable');
    return null;
  }
}
// SYSTEM: cv_nexlev_clients is a global table (one OAuth client per app origin, no customer data)
const readClient = (origin) => runAsSystem(() => db.one('cv_nexlev_clients', `select=*&origin=eq.${enc(origin)}`));

/** Our OAuth client at NexLev for this origin: {client_id, client_secret|null}. Registered once, then stored. */
async function clientFor(origin) {
  const row = await readClient(origin);
  if (row) return { client_id: row.client_id, client_secret: openSecret(row) };
  const r = await fetch(NX.register, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_name: BRAND.name,
      redirect_uris: [origin + CALLBACK_PATH],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      scope: 'openid profile email',
    }),
    signal: AbortSignal.timeout(15000),
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || !d.client_id) {
    console.error('[nexlev] register', r.status, str(d.error, 80));
    fail(502, 'nexlev_register_failed');
  }
  const secret = d.client_secret ? String(d.client_secret) : null;
  const rec = { origin, client_id: str(d.client_id, 300), client_secret: secret ? encryptSystem({ s: secret }) : null };
  try {
    // SYSTEM: cv_nexlev_clients is a global table (see above). No upsert: the first stored client stays.
    await runAsSystem(() => db.insert('cv_nexlev_clients', [rec], { returning: false }));
  } catch (e) {
    if (e instanceof TenantError) throw e;
    // another request registered this origin a moment ago: everyone uses the stored one
    const other = await readClient(origin);
    if (!other) throw e;
    return { client_id: other.client_id, client_secret: openSecret(other) };
  }
  return { client_id: rec.client_id, client_secret: secret };
}

async function tokenRequest(form) {
  const r = await fetch(NX.token, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams(form).toString(),
    signal: AbortSignal.timeout(15000),
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || !d.access_token) {
    const e = new Error('nexlev token ' + r.status + ' ' + str(d.error, 80));
    e.status = r.status;
    throw e;
  }
  return d;
}

// encrypt() = the current workspace's key: tokens are sealed and opened only inside runAsOrg(<that workspace>)
const sealTokens = (d, prev = {}) => encrypt({ access: d.access_token, refresh: d.refresh_token || prev.refresh || null });

/** Where the browser lands after Connect: a fixed list (never a URL from the request). */
const BACK = { research: '/#/research', settings: '/#/settings' };
const backTo = (from) => (Object.hasOwn(BACK, from) ? from : 'research');
const STATE_RE = /^[A-Za-z0-9_-]{20,64}$/;

/** Ties the callback to the browser that pressed Connect (Lax: it comes back on the redirect from NexLev).
 *  Value: "<state>.<from>". */
const NX_COOKIE = 'cv_nx';
function nxCookie(req, value, maxAge) {
  const parts = [`${NX_COOKIE}=${value}`, 'Path=/api/nexlev', 'HttpOnly', 'SameSite=Lax', `Max-Age=${maxAge}`];
  if (isHttps(req)) parts.push('Secure');
  return parts.join('; ');
}
function redirect(ctx, location, cookie) {
  ctx.res.writeHead(302, { Location: location, 'Cache-Control': 'no-store', ...(cookie ? { 'Set-Cookie': cookie } : {}) });
  ctx.res.end();
}

/**
 * GET /api/nexlev/connect[?from=settings|research] -> NexLev's Allow page (admin only; a top-level navigation,
 * so a refusal is a redirect back into the app with ?nexlev=<code>, not a JSON page).
 */
async function routeConnect(ctx, params) {
  const from = backTo(params?.get?.('from'));
  const back = (code) => redirect(ctx, `${BACK[from]}?nexlev=${code}`);
  if (!isAdmin(ctx.key)) return back('admin');
  const origin = nexlevOrigin();
  if (!origin) return back('unavailable'); // APP_ORIGIN is not set on this deployment
  let client;
  try {
    client = await clientFor(origin);
  } catch (e) {
    if (e instanceof TenantError) throw e;
    console.error('[nexlev] connect', e?.message);
    return back('failed');
  }
  const verifier = b64url(crypto.randomBytes(32));
  const state = b64url(crypto.randomBytes(18)); // 144 random bits
  // this workspace's dead states (lib/db.js pins both calls to the workspace)
  await db.remove('cv_nexlev_pending', `created_at=lt.${enc(new Date(Date.now() - PENDING_MS).toISOString())}`).catch((e) => {
    if (e instanceof TenantError) throw e;
  });
  await db.insert('cv_nexlev_pending', [{ state, verifier: encrypt({ v: verifier }), key_id: ctx.key.id, origin }], { returning: false });
  const q = new URLSearchParams({
    response_type: 'code',
    client_id: client.client_id,
    redirect_uri: origin + CALLBACK_PATH,
    scope: 'openid profile email',
    state,
    code_challenge: b64url(crypto.createHash('sha256').update(verifier).digest()),
    code_challenge_method: 'S256',
    resource: NX.mcp,
  });
  return redirect(ctx, `${NX.authorize}?${q}`, nxCookie(ctx.req, `${state}.${from}`, Math.round(PENDING_MS / 1000)));
}

/**
 * GET /api/nexlev/callback?code&state (top-level navigation back from NexLev). It arrives WITHOUT a usable
 * session: the app's session cookie is SameSite=Strict and does not come along on a redirect from NexLev's site,
 * and lib/handler.js calls this before authentication, with no workspace context. The workspace is known only
 * from the pending row: its state is 144 random bits, made by a signed-in admin (GET /api/nexlev/connect), bound
 * to that browser by the cv_nx cookie, single use, 10 minutes. A session cookie that does come along is ignored.
 * Always answers with a redirect into the app: ?nexlev=ok|denied|bad|session|expired|workspace|limit|failed.
 */
export async function routeCallback(ctx, params) {
  const [cookieState = '', cookieFrom = ''] = String(parseCookies(ctx.req.headers?.cookie)[NX_COOKIE] || '').split('.');
  const from = backTo(cookieFrom);
  const back = (code) => redirect(ctx, `${BACK[from]}?nexlev=${code}`, nxCookie(ctx.req, '', 0));
  try {
    const state = str(params.get('state'), 100);
    const code = str(params.get('code'), 2000);
    const denied = Boolean(params.get('error'));
    if (!STATE_RE.test(state) || (!code && !denied)) return back('bad');
    // Someone else's browser (a forwarded Allow link) must not land its NexLev account in this workspace.
    if (!cookieState || !safeEqual(cookieState, state)) return back('session');
    // SYSTEM: NexLev OAuth callback lookup. There is no session here, so the workspace is known only from the
    // pending row (found by its unguessable state, which this browser's own cookie matched above).
    const p = await runAsSystem(() => db.one('cv_nexlev_pending', `select=*&state=eq.${enc(state)}`));
    if (!p || !isUuid(p.org_id)) return back('expired'); // unknown, used already, or cleaned up
    if (orgBlock(await getOrg(p.org_id))) return back('workspace'); // suspended or deleted meanwhile
    // Everything from here on belongs to the workspace that pressed Connect.
    return await runAsOrg(p.org_id, () => finishConnect(ctx, p, { state, code, denied, back }));
  } catch (e) {
    // a redirect, whatever happened: this is a browser navigation. A tenancy violation is logged as one.
    console.error(e instanceof TenantError ? '[tenant]' : '[nexlev] callback', e?.message);
    return back('failed');
  }
}

/** The second half of the callback, inside runAsOrg(pending.org_id). */
async function finishConnect(ctx, p, { state, code, denied, back }) {
  // Single use: the state is deleted first, and only the request whose delete removed the row goes on.
  const gone = await db.remove('cv_nexlev_pending', `state=eq.${enc(state)}`);
  if (!gone.length) return back('expired');
  if (denied) return back('denied');
  if (!(Date.now() - Date.parse(p.created_at) <= PENDING_MS)) return back('expired');
  // The admin who pressed Connect, read inside this workspace: a key of another workspace is not found here.
  // The key must still be live (not revoked, not expired) and still an admin.
  const key = isUuid(p.key_id) ? await db.one('cv_keys', `select=id,name,role,team_id,revoked_at,expires_at&id=eq.${enc(p.key_id)}`) : null;
  if (!key || keyStatus(key) !== 'active' || !isAdmin(key)) return back('session');
  const origin = nexlevOrigin();
  if (!origin || origin !== p.origin) return back('expired'); // APP_ORIGIN changed meanwhile
  let verifier = '';
  try {
    verifier = String(decrypt(p.verifier).v || ''); // sealed with this workspace's key
  } catch (e) {
    if (e instanceof TenantError) throw e;
  }
  if (!verifier) return back('expired');
  const client = await clientFor(origin);
  const t = await tokenRequest({ grant_type: 'authorization_code', code, redirect_uri: origin + CALLBACK_PATH, client_id: client.client_id, code_verifier: verifier, resource: NX.mcp, ...(client.client_secret ? { client_secret: client.client_secret } : {}) });
  let email = null;
  try {
    const u = await fetch(NX.userinfo, { headers: { Authorization: `Bearer ${t.access_token}` }, signal: AbortSignal.timeout(10000) });
    if (u.ok) email = str((await u.json()).email, 120) || null;
  } catch {}
  // One row per NexLev account (its e-mail) per workspace: connecting the same account again replaces the tokens
  // and keeps the call count. A new account must fit under the workspace's cap.
  const all = await db.select('cv_nexlev_accounts', 'select=id,email&limit=500');
  const prev = email ? all.find((a) => String(a.email || '').toLowerCase() === email.toLowerCase()) : null;
  const row = { key_id: key.id, team_id: key.team_id || null, name: str(key.name, 80), email, tokens: sealTokens(t), expires_at: new Date(Date.now() + (Number(t.expires_in) || 3600) * 1000).toISOString(), status: 'ok', error: null, client_origin: origin, updated_at: nowIso() };
  if (prev) {
    await db.update('cv_nexlev_accounts', `id=eq.${enc(prev.id)}`, row);
  } else {
    try {
      await assertBelow('nexlevAccounts', all.length); // lib/limits.js (per workspace)
    } catch (e) {
      if (e instanceof LimitError) return back('limit');
      throw e;
    }
    await db.insert('cv_nexlev_accounts', [row], { returning: false });
  }
  await log({ ...ctx, key }, 'nexlev_connect', { team_id: key.team_id || null, detail: `${key.name} connected NexLev` });
  return back('ok');
}

/**
 * The OAuth client a refresh must use = the one the account was connected with: a refresh token only works with
 * the client it was issued to, and cv_nexlev_clients is keyed by app origin (a second row appears when the app
 * moves to a new domain). So: the account's own client_origin, never a request's origin (the cron has none).
 */
async function refreshClient(acc) {
  const origin = acc.client_origin || nexlevOrigin();
  const row = origin ? await readClient(origin) : null;
  return row ? { client_id: row.client_id, client_secret: openSecret(row) } : null;
}

async function accessToken(acc) {
  let tk;
  try {
    tk = decrypt(acc.tokens); // only the workspace that owns the row can open it
  } catch (e) {
    if (e instanceof TenantError) throw e;
    fail(502, 'nexlev_token_unreadable');
  }
  if (acc.expires_at && Date.parse(acc.expires_at) - Date.now() > 60e3) return tk.access;
  if (!tk.refresh) return tk.access;
  const client = await refreshClient(acc);
  try {
    const t = await tokenRequest({ grant_type: 'refresh_token', refresh_token: tk.refresh, client_id: client?.client_id || '', resource: NX.mcp, ...(client?.client_secret ? { client_secret: client.client_secret } : {}) });
    await db.update('cv_nexlev_accounts', `id=eq.${enc(acc.id)}`, { tokens: sealTokens(t, tk), expires_at: new Date(Date.now() + (Number(t.expires_in) || 3600) * 1000).toISOString(), status: 'ok', error: null });
    return t.access_token;
  } catch (e) {
    if (e.status === 400 || e.status === 401) await db.update('cv_nexlev_accounts', `id=eq.${enc(acc.id)}`, { status: 'revoked', error: 'Please connect again' });
    throw e;
  }
}

/* ---------------- MCP calls ---------------- */

/** Parse a JSON-RPC answer that may come as plain JSON or as an SSE stream ("data: {...}"). */
export function parseRpc(text) {
  const t = String(text || '').trim();
  if (t.startsWith('{')) return JSON.parse(t);
  const datas = t.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).filter(Boolean);
  for (let i = datas.length - 1; i >= 0; i--) {
    try {
      const o = JSON.parse(datas[i]);
      if (o && (o.result || o.error)) return o;
    } catch {}
  }
  throw new Error('bad MCP answer');
}
/** Tool result -> JS value (the tools answer with JSON text in content[0].text). */
export function toolValue(result) {
  if (result?.structuredContent) return result.structuredContent;
  const texts = (result?.content || []).filter((c) => c.type === 'text').map((c) => c.text);
  // NexLev sometimes sends the same JSON twice in one answer ("{...}{...}" or two text blocks): take the first.
  for (const t of texts) {
    const v = firstJson(t);
    if (v !== undefined) return v;
  }
  return texts.join('\n');
}

/** The first complete JSON object/array in a text (string-aware brace matching). undefined if none. */
export function firstJson(text) {
  const s = String(text || '').trim();
  try {
    return JSON.parse(s);
  } catch {}
  const start = s.search(/[{[]/);
  if (start < 0) return undefined;
  let depth = 0;
  let inStr = false;
  for (let i = start; i < s.length; i++) {
    const ch = s[i];
    if (inStr) {
      if (ch === '\\') i++;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === '{' || ch === '[') depth++;
    else if (ch === '}' || ch === ']') {
      depth--;
      if (depth === 0) {
        try {
          return JSON.parse(s.slice(start, i + 1));
        } catch {
          return undefined;
        }
      }
    }
  }
  return undefined;
}

async function rpc(token, body, session) {
  const r = await fetch(NX.mcp, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${token}`, ...(session ? { 'Mcp-Session-Id': session } : {}), 'MCP-Protocol-Version': '2025-06-18' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(120000),
  });
  const text = await r.text();
  return { status: r.status, session: r.headers.get('mcp-session-id') || session, text };
}

async function markUsed(acc, n = 1) {
  const now = Date.now();
  const used = [...(Array.isArray(acc.used) ? acc.used : []).filter((t) => now - Date.parse(t) < WEEK), ...Array.from({ length: n }, () => new Date(now).toISOString())];
  acc.used = used;
  await db.update('cv_nexlev_accounts', `id=eq.${enc(acc.id)}`, { used, updated_at: nowIso() });
}

/** "You've used 1/1 calls for get_similar_channels in the last 24 hour(s)" -> { tool, until } */
export function toolLimitFrom(msg, now = Date.now()) {
  const m = /RATE LIMIT EXCEEDED[\s\S]*?calls for (\w+) in the last (\d+) hour/i.exec(String(msg || ''));
  return m ? { tool: m[1], until: new Date(now + Number(m[2]) * 3600e3).toISOString() } : null;
}

/**
 * Open a NexLev session on the current workspace's best account and return call(tool, args). One "job" (e.g.
 * similar channels + its polls) stays on one account. `need` = calls the job expects to use.
 * Workspace context only: lib/db.js pins every read and write below to the workspace, and the tokens open only
 * with that workspace's key.
 */
export async function nexlevSession(need = 1, { tool = null } = {}) {
  requireOrg(); // never in system mode: a pool over every workspace's accounts must not exist
  const accounts = await db.select('cv_nexlev_accounts', 'select=*&limit=200');
  if (!accounts.length) fail(400, 'nexlev_not_connected');
  const tried = new Set();
  for (;;) {
    const acc = pickAccount(accounts.filter((a) => !tried.has(a.id)), Date.now(), need, tool);
    if (!acc) {
      const waits = tool ? accounts.map((a) => a.tool_limits?.[tool]).filter((x) => x && Date.parse(x) > Date.now()).sort() : [];
      if (waits.length) fail(429, 'nexlev_tool_limited', { tool, resetsAt: waits[0] });
      fail(429, 'nexlev_out_of_calls', { resetsAt: accounts.map((a) => a.limit_until).filter(Boolean).sort()[0] || null });
    }
    tried.add(acc.id);
    let token;
    try {
      token = await accessToken(acc);
    } catch (e) {
      if (e instanceof TenantError) throw e;
      continue;
    }
    const init = await rpc(token, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: BRAND.name, version: '1' } } });
    if (init.status === 401) {
      await db.update('cv_nexlev_accounts', `id=eq.${enc(acc.id)}`, { status: 'revoked', error: 'Please connect again' });
      continue;
    }
    if (init.status >= 400) fail(502, 'nexlev_unreachable');
    const session = init.session;
    await rpc(token, { jsonrpc: '2.0', method: 'notifications/initialized' }, session).catch(() => {});
    let id = 10;
    const call = async (name, args) => {
      const r = await rpc(token, { jsonrpc: '2.0', id: id++, method: 'tools/call', params: { name, arguments: args || {} } }, session);
      await markUsed(acc);
      let o;
      try {
        o = parseRpc(r.text);
      } catch {
        fail(502, 'nexlev_bad_answer');
      }
      const res = o.result || {};
      const val = toolValue(res);
      const msg = typeof val === 'string' ? val : '';
      if (res.isError || o.error) {
        const text = msg || o.error?.message || '';
        if (/WEEKLY LIMIT/i.test(text)) {
          await db.update('cv_nexlev_accounts', `id=eq.${enc(acc.id)}`, { limit_until: resetFromMessage(text) });
          fail(429, 'nexlev_out_of_calls');
        }
        const tl = toolLimitFrom(text);
        if (tl) {
          acc.tool_limits = { ...(acc.tool_limits || {}), [tl.tool]: tl.until };
          await db.update('cv_nexlev_accounts', `id=eq.${enc(acc.id)}`, { tool_limits: acc.tool_limits });
          fail(429, 'nexlev_tool_limited', { tool: tl.tool, resetsAt: tl.until });
        }
        fail(502, 'nexlev_tool_failed', { message: str(text, 160) });
      }
      return val;
    };
    return { call, account: acc.name };
  }
}

/* ---------------- accounts of the current workspace ---------------- */

const ACCOUNT_COLS = 'select=id,key_id,team_id,name,email,used,limit_until,status,error,created_at&order=created_at.asc&limit=200';
/** 'ok' | 'resting' (weekly limit hit, until limit_until) | 'revoked' (connect again). */
const accountStatus = (a, now) => (a.status === 'revoked' ? 'revoked' : a.limit_until && Date.parse(a.limit_until) > now ? 'resting' : a.status || 'ok');

/**
 * The current workspace's NexLev accounts for the Settings page (never a token):
 *   admin  {id, name, emailMasked, status, statusNote, weekUsed, weekMax, limitUntil, connectedAt}
 *   team   {name, status, weekUsed, weekMax}
 * -> {accounts, max, weekLeft, live}
 */
export async function listNexlevAccounts({ admin = false, now = Date.now() } = {}) {
  const rows = await db.select('cv_nexlev_accounts', ACCOUNT_COLS);
  const live = rows.filter((a) => a.status !== 'revoked');
  const accounts = rows.map((a) => {
    const base = { name: a.name ?? null, status: accountStatus(a, now), weekUsed: usedThisWeek(a, now), weekMax: WEEK_LIMIT };
    if (!admin) return base;
    return { id: a.id, ...base, emailMasked: a.email ? maskEmail(a.email) : null, statusNote: a.error ?? null, limitUntil: a.limit_until && Date.parse(a.limit_until) > now ? a.limit_until : null, connectedAt: a.created_at ?? null };
  });
  return { accounts, max: await maxNexlevAccounts(), weekLeft: live.reduce((s, a) => s + Math.max(0, WEEK_LIMIT - usedThisWeek(a, now)), 0), live: live.length };
}

/** Removes the account row and with it the stored tokens. -> the removed row's {id, name} or null. */
export async function disconnectNexlev(id) {
  if (!isUuid(id)) return null;
  const [gone] = await db.remove('cv_nexlev_accounts', `id=eq.${enc(id)}`);
  return gone ? { id: gone.id, name: gone.name ?? null } : null;
}

/* ---------------- routes: /api/nexlev/... (session required, inside the workspace context) ---------------- */

export async function routeNexlevApi(ctx, method, r, params) {
  const admin = isAdmin(ctx.key);
  if (method === 'GET' && r[1] === 'connect' && r.length === 2) return routeConnect(ctx, params || ctx.query);
  // GET /api/nexlev/accounts -> every member sees how many accounts and calls there are; e-mails only for an admin
  if (method === 'GET' && r[1] === 'accounts' && r.length === 2) {
    const rows = await db.select('cv_nexlev_accounts', ACCOUNT_COLS);
    const now = Date.now();
    const out = rows.map((a) => ({ id: admin ? a.id : null, name: a.name, email: admin ? a.email : null, team_id: admin ? a.team_id : null, mine: a.key_id === ctx.key.id, used: usedThisWeek(a, now), limit: WEEK_LIMIT, status: accountStatus(a, now), resetsAt: a.limit_until, error: admin ? a.error : null, created_at: a.created_at }));
    const live = rows.filter((a) => a.status !== 'revoked');
    return json(ctx.res, 200, { accounts: out, totalLeft: live.reduce((s, a) => s + Math.max(0, WEEK_LIMIT - usedThisWeek(a, now)), 0), totalAccounts: live.length, max: await maxNexlevAccounts() });
  }
  // DELETE /api/nexlev/accounts/:id (admin) -> the row and its tokens are deleted
  if (method === 'DELETE' && r[1] === 'accounts' && r.length === 3) {
    if (!admin) fail(403, 'admin_only');
    const gone = await disconnectNexlev(r[2]);
    if (!gone) fail(404, 'not_found');
    await log(ctx, 'nexlev_disconnect', { detail: `${gone.name || 'account'} NexLev disconnected` });
    return json(ctx.res, 200, { ok: true });
  }
  return json(ctx.res, 404, { error: 'not_found' });
}
