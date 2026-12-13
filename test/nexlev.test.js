// NexLev pooling (lib/nexlev.js) + tolerant parsing of NexLev answers (lib/research.js).
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { setTestEnv } from './helpers.js';

setTestEnv();
const N = await import('../lib/nexlev.js');
const R = await import('../lib/research.js');

const NOW = Date.parse('2026-11-30T12:00:00Z');
const ago = (h) => new Date(NOW - h * 3600e3).toISOString();

describe('nexlev: pooled free accounts', () => {
  test('calls older than 7 days do not count; the account with most calls left is used', () => {
    const a = { id: 'a', used: [ago(1), ago(2), ago(200)] }; // 2 this week
    const b = { id: 'b', used: Array.from({ length: 40 }, () => ago(5)) };
    assert.equal(N.usedThisWeek(a, NOW), 2);
    assert.equal(N.pickAccount([b, a], NOW).id, 'a');
    // a job that needs 12 calls skips an account with only 8 left
    const c = { id: 'c', used: Array.from({ length: 40 }, () => ago(1)) };
    assert.equal(N.pickAccount([c], NOW, 12), null);
    assert.equal(N.pickAccount([c], NOW, 8).id, 'c');
  });

  test('accounts resting after "WEEKLY LIMIT" or revoked are skipped', () => {
    const resting = { id: 'r', used: [], limit_until: new Date(NOW + 3600e3).toISOString() };
    const revoked = { id: 'x', used: [], status: 'revoked' };
    const fine = { id: 'f', used: [] };
    assert.equal(N.pickAccount([resting, revoked, fine], NOW).id, 'f');
    assert.equal(N.pickAccount([resting, revoked], NOW), null);
    assert.equal(N.resetFromMessage('Your weekly limit resets on 2026-11-30 at 16:00 UTC.'), '2026-11-30T16:00:00.000Z');
    // free plan: get_similar_channels is 1 per 24 h per account -> that account is skipped for that tool only
    const tl = N.toolLimitFrom("RATE LIMIT EXCEEDED\n\nYou've used 1/1 calls for get_similar_channels in the last 24 hour(s).", NOW);
    assert.deepEqual(tl, { tool: 'get_similar_channels', until: new Date(NOW + 24 * 3600e3).toISOString() });
    const lim = { id: 'l', used: [], tool_limits: { get_similar_channels: tl.until } };
    assert.equal(N.pickAccount([lim], NOW, 1, 'get_similar_channels'), null);
    assert.equal(N.pickAccount([lim], NOW, 1, 'get_video_rpm').id, 'l');
  });

  test('MCP answers: plain JSON or SSE, tool text parsed as JSON', () => {
    const sse = 'event: message\ndata: {"jsonrpc":"2.0","id":3,"result":{"content":[{"type":"text","text":"{\\"jobId\\":\\"j1\\"}"}]}}\n\n';
    const o = N.parseRpc(sse);
    assert.deepEqual(N.toolValue(o.result), { jobId: 'j1' });
    assert.equal(N.toolValue({ content: [{ type: 'text', text: 'plain words' }] }), 'plain words');
    // real NexLev answer 2026-11-30: the same JSON twice in one text block
    const dup = '{\n  "success": true,\n  "prediction": { "rpm": 2.24 }\n}{\n  "success": true,\n  "prediction": { "rpm": 2.24 }\n}';
    assert.equal(N.toolValue({ content: [{ type: 'text', text: dup }] }).prediction.rpm, 2.24);
    assert.equal(N.firstJson('{"a":"x}{y"}{"a":2}').a, 'x}{y', 'braces inside strings are ignored');
  });
});

describe('nexlev: reading the answers', () => {
  test('channelsIn finds channels at any depth with any field names', () => {
    const v = { status: 'completed', result: { similarChannels: [
      { channelId: 'UC' + 'a'.repeat(22), channelTitle: 'Porch Light', subscriberCount: '182K', averageViews: 41000, isMonetized: true, rpm: 7.1 },
      { channel: { id: 'UC' + 'b'.repeat(22), name: 'Backroad', subscribers: 64000 } },
    ] } };
    const c = R.channelsIn(v);
    assert.equal(c.length, 2);
    assert.deepEqual([c[0].title, c[0].subs, c[0].avgViews, c[0].monetized, c[0].rpm], ['Porch Light', 182000, 41000, true, 7.1]);
    assert.equal(c[1].title, 'Backroad');
  });

  test('real NexLev shapes (2026-11-30): similar channels under "about", bulk transcripts with startMs', () => {
    const sim = { status: 'in_progress', progress: { data: [{ channelId: 'UCTEST0000000000000000A1', similarityScore: 62, about: { channelName: 'American Home Opportunities', subscriberCount: 52200, viewCount: 5011017, videoCount: 88, thumbnail: [{ url: 'https://yt3.googleusercontent.com/a' }], channelId: 'UCTEST0000000000000000A1' } }] } };
    const c = R.channelsIn(sim);
    assert.equal(c.length, 1);
    assert.deepEqual([c[0].title, c[0].subs, c[0].avgViews, c[0].score, c[0].avatar], ['American Home Opportunities', 52200, 56943, 62, 'https://yt3.googleusercontent.com/a']);
    const bulk = { videoIds: ['v1'], transcripts: { total: 1, results: [{ videoId: 'v1', success: true, data: { id: 'v1', transcript: [{ startMs: '30', text: 'This house' }, { startMs: '3200', text: 'costs $8,900.' }, { startMs: '61000', text: 'later' }] } }] } };
    assert.equal(R.openingOf(bulk, 'v1'), 'This house costs $8,900.');
  });

  test('suggestions: realtor / agency channels and tiny channels are dropped', () => {
    const ok = (title, avgViews, subs = 0) => R.goodSuggestion({ title, avgViews, subs, score: 50 });
    assert.equal(ok('RE/MAX Kokstad', 60000), false);
    assert.equal(ok('United Country River City Realty', 9000), false);
    assert.equal(ok('Whitetail Agents', 9000), false);
    assert.equal(ok('Realnomics', 75000), true);
    assert.equal(ok('Farmhouse Lovers', 677, 147), false, 'too small');
  });

  test('openingOf takes the first ~40 s from segment lists or plain text', () => {
    const bulk = { transcripts: [{ videoId: 'v1', segments: [{ start: 0, text: 'This house costs' }, { start: 3.2, text: 'less than a car.' }, { start: 55, text: 'later part' }] }, { videoId: 'v2', transcript: 'Plain text opening of the second video.' }] };
    assert.equal(R.openingOf(bulk, 'v1'), 'This house costs less than a car.');
    assert.equal(R.openingOf(bulk, 'v2'), 'Plain text opening of the second video.');
    assert.equal(R.openingOf(bulk, 'nope'), '');
  });
});

/* ---------- OAuth connect / callback and the accounts, per workspace (through the HTTP handler) ---------- */

const crypto = (await import('node:crypto')).default;
const { beforeEach, afterEach } = await import('node:test');
const { mockDb, call, makeOrg, asSystem } = await import('./helpers.js');
const { db } = await import('../lib/db.js');
const auth = await import('../lib/auth.js');
const orgs = await import('../lib/orgs.js');
const H = await import('../lib/handler.js');
const C = await import('../lib/crypto.js');
const { BRAND } = await import('../lib/brand.js');

const ORIGIN = 'https://app.example.test';
const REDIRECT = ORIGIN + '/api/nexlev/callback';
const reply = (obj, status = 200, headers = {}) => new Response(JSON.stringify(obj), { status, headers });
const sha = (v) => crypto.createHash('sha256').update(v).digest('base64url');
const minsAgo = (m) => new Date(Date.now() - m * 60e3).toISOString();

let tables, A, B, net, realFetch, tokenAnswer, saveEnv;
const calls = (url) => net.filter((n) => n.url === url);
const tokenForms = () => calls(N.NX.token).map((n) => new URLSearchParams(n.opts.body));

function setup() {
  auth.invalidateKey(); auth.invalidateSession(); orgs.invalidateOrg(); H.invalidateSettings();
  tables = mockDb(db, { cv_nexlev_accounts: [], cv_nexlev_pending: [], cv_nexlev_clients: [], cv_activity: [], cv_keys: [], cv_sessions: [], cv_teams: [], cv_ai_keys: [], cv_settings: [] });
  A = makeOrg(tables, 'Alpha');
  B = makeOrg(tables, 'Bravo');
  saveEnv = { APP_ORIGIN: process.env.APP_ORIGIN, NODE_ENV: process.env.NODE_ENV };
  process.env.APP_ORIGIN = ORIGIN;
  net = [];
  tokenAnswer = (form) => {
    const id = form.get('code') || form.get('refresh_token');
    return reply({ access_token: `at-${id}`, refresh_token: `rt-${id}`, expires_in: 3600 });
  };
  realFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    net.push({ url: u, opts });
    if (u === N.NX.register) return reply({ client_id: 'client-1', client_secret: 'registered-secret-1' });
    if (u === N.NX.token) return tokenAnswer(new URLSearchParams(opts.body));
    if (u === N.NX.userinfo) return reply({ email: `acct-${String(opts.headers.Authorization).replace('Bearer at-', '')}@example.test` });
    if (u === N.NX.mcp) {
      const body = JSON.parse(opts.body);
      if (body.method === 'initialize') return reply({ jsonrpc: '2.0', id: body.id, result: {} }, 200, { 'mcp-session-id': 's1' });
      if (body.method === 'tools/call') return reply({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: '{"answer":42}' }] } });
      return new Response('', { status: 202 });
    }
    return new Response('', { status: 404 });
  };
}
function teardown() {
  globalThis.fetch = realFetch;
  for (const [k, v] of Object.entries(saveEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  orgs.invalidateOrg();
}

/** Press Connect as `who` (an org of makeOrg, or {headers}). -> {status, location, state, cookie, url} */
async function connect(who, { from = '', headers = {} } = {}) {
  const r = await call(H.handleRequest, { url: `/api/nexlev/connect${from ? `?from=${from}` : ''}`, headers: { ...who.headers, ...headers } });
  const location = r.headers.Location || '';
  const url = location.startsWith('http') ? new URL(location) : null;
  const setCookie = String(r.headers['Set-Cookie'] || '');
  return { status: r.status, location, url, state: url?.searchParams.get('state') || null, cookie: /^(cv_nx=[^;]+)/.exec(setCookie)?.[1] || null, setCookie, json: r.json };
}
/** NexLev sends the browser back. No session cookie comes along (SameSite=Strict): only what `cookie` says. */
async function callback({ state, code = 'c1', cookie, query = '' }) {
  const r = await call(H.handleRequest, { url: `/api/nexlev/callback?state=${encodeURIComponent(state ?? '')}${code ? `&code=${code}` : ''}${query}`, headers: cookie ? { cookie } : {} });
  return { status: r.status, location: r.headers.Location, code: /nexlev=(\w+)/.exec(r.headers.Location || '')?.[1] || null, setCookie: String(r.headers['Set-Cookie'] || '') };
}
const link = async (who, code, opts) => { const c = await connect(who, opts); return callback({ state: c.state, code, cookie: c.cookie }); };
const accountsOf = (org) => tables.cv_nexlev_accounts.filter((a) => a.org_id === org.id);
const api = (who, method, url, body) => call(H.handleRequest, { method, url, body, headers: who.headers });

describe('nexlev: connect', () => {
  beforeEach(setup); afterEach(teardown);

  test('the origin: APP_ORIGIN only; required in production; a request is never asked', () => {
    assert.equal(N.nexlevOrigin.length <= 1, true, 'takes no request');
    assert.equal(N.nexlevOrigin({ APP_ORIGIN: 'https://app.example.com/' }), 'https://app.example.com');
    assert.equal(N.nexlevOrigin({ APP_ORIGIN: 'http://localhost:5180' }), 'http://localhost:5180');
    for (const bad of ['http://app.example.com', 'javascript:alert(1)', 'https://app.example.com/path', 'app.example.com']) assert.equal(N.nexlevOrigin({ APP_ORIGIN: bad }), null, bad);
    assert.equal(N.nexlevOrigin({ VERCEL: '1' }), null, 'production without APP_ORIGIN: off');
    assert.equal(N.nexlevOrigin({ NODE_ENV: 'production' }), null);
    assert.equal(N.nexlevOrigin({ NODE_ENV: 'production', APP_ORIGIN: 'https://app.example.com' }), 'https://app.example.com');
    assert.equal(N.nexlevOrigin({}), 'http://localhost:5180', 'local development');
    assert.equal(N.nexlevOrigin({ PORT: '6001' }), 'http://localhost:6001');
  });

  test('admin presses Connect: redirect URI from APP_ORIGIN (a forged Host is ignored), state kept for this workspace, verifier sealed, client stored in system mode', async () => {
    const c = await connect(A, { headers: { host: 'evil.example', 'x-forwarded-host': 'evil2.example' } });
    assert.equal(c.status, 302);
    assert.ok(c.location.startsWith(N.NX.authorize + '?'));
    assert.equal(c.url.searchParams.get('redirect_uri'), REDIRECT);
    assert.deepEqual([c.url.searchParams.get('client_id'), c.url.searchParams.get('code_challenge_method'), c.url.searchParams.get('response_type')], ['client-1', 'S256', 'code']);
    assert.match(c.state, /^[A-Za-z0-9_-]{24}$/);
    assert.equal(c.setCookie, `cv_nx=${c.state}.research; Path=/api/nexlev; HttpOnly; SameSite=Lax; Max-Age=600`);
    assert.ok(!c.location.includes('evil'));
    // the registration: our brand name, our redirect URI
    const reg = JSON.parse(calls(N.NX.register)[0].opts.body);
    assert.deepEqual([reg.client_name, reg.redirect_uris], [BRAND.name, [REDIRECT]]);
    // the client row is global and its secret is sealed with the system key
    assert.equal(tables.cv_nexlev_clients.length, 1);
    const client = tables.cv_nexlev_clients[0];
    assert.deepEqual([client.origin, client.client_id, client.org_id], [ORIGIN, 'client-1', undefined]);
    assert.match(client.client_secret, /^s2:/);
    assert.equal(C.decryptSystem(client.client_secret).s, 'registered-secret-1');
    assert.ok(!JSON.stringify(tables.cv_nexlev_clients).includes('registered-secret-1'));
    // the pending row: Alpha's, with the PKCE verifier sealed by Alpha's key
    assert.equal(tables.cv_nexlev_pending.length, 1);
    const p = tables.cv_nexlev_pending[0];
    assert.deepEqual([p.org_id, p.key_id, p.origin, p.state], [A.id, A.adminKey.id, ORIGIN, c.state]);
    assert.match(p.verifier, /^v2:/);
    assert.equal(sha(await A.run(() => C.decrypt(p.verifier).v)), c.url.searchParams.get('code_challenge'));
    assert.throws(() => B.run(() => C.decrypt(p.verifier)));
    // a second Connect (any workspace) uses the stored client: no second registration
    const c2 = await connect(B, { from: 'settings' });
    assert.equal(calls(N.NX.register).length, 1);
    assert.equal(c2.setCookie.split(';')[0], `cv_nx=${c2.state}.settings`);
    assert.notEqual(c2.state, c.state);
    assert.equal(tables.cv_nexlev_pending.find((x) => x.state === c2.state).org_id, B.id);
  });

  test('Connect is refused for a team key, without a session, and where APP_ORIGIN is missing in production', async () => {
    const team = A.addKey({ role: 'team', team_id: A.addTeam('Blue').id });
    const t = await connect(team, { from: 'settings' });
    assert.deepEqual([t.status, t.location], [302, '/#/settings?nexlev=admin']);
    assert.equal((await connect({ headers: {} })).status, 401);
    const open = await connect(A, { from: 'https://evil.example' });
    assert.equal(open.cookie, `cv_nx=${open.state}.research`, 'an unknown "from" is the default page, never a URL');
    tables.cv_nexlev_pending.length = 0;
    net.length = 0;
    delete process.env.APP_ORIGIN;
    process.env.NODE_ENV = 'production';
    const off = await connect(A, { headers: { host: 'app.example.test' } });
    assert.deepEqual([off.status, off.location], [302, '/#/research?nexlev=unavailable']);
    assert.equal((await api(A, 'GET', '/api/integrations')).json.nexlev.connectUrlAvailable, false);
    assert.equal((await api(A, 'GET', '/api/integrations')).json.nexlev.connectUrl, null);
    assert.deepEqual([tables.cv_nexlev_pending.length, net.length], [0, 0]);
  });
});

describe('nexlev: the callback (no session; the state decides)', () => {
  beforeEach(setup); afterEach(teardown);

  test('lands in the workspace that pressed Connect, also when another workspace\'s session cookie comes along; tokens sealed with that workspace\'s key', async () => {
    const c = await connect(A, { from: 'settings' });
    const r = await callback({ state: c.state, code: 'c1', cookie: `${B.cookie}; ${c.cookie}` });
    assert.deepEqual([r.status, r.location], [302, '/#/settings?nexlev=ok']);
    assert.match(r.setCookie, /^cv_nx=; .*Max-Age=0/);
    const form = tokenForms()[0];
    assert.deepEqual([form.get('grant_type'), form.get('code'), form.get('redirect_uri'), form.get('client_id'), form.get('client_secret')], ['authorization_code', 'c1', REDIRECT, 'client-1', 'registered-secret-1']);
    assert.equal(sha(form.get('code_verifier')), c.url.searchParams.get('code_challenge'));
    assert.equal(tables.cv_nexlev_accounts.length, 1);
    const acc = tables.cv_nexlev_accounts[0];
    assert.deepEqual([acc.org_id, acc.key_id, acc.email, acc.status, acc.client_origin], [A.id, A.adminKey.id, 'acct-c1@example.test', 'ok', ORIGIN]);
    assert.match(acc.tokens, /^v2:/);
    assert.ok(!JSON.stringify(tables.cv_nexlev_accounts).includes('at-c1') && !JSON.stringify(tables.cv_nexlev_accounts).includes('rt-c1'));
    assert.deepEqual(await A.run(() => C.decrypt(acc.tokens)), { access: 'at-c1', refresh: 'rt-c1' });
    assert.throws(() => B.run(() => C.decrypt(acc.tokens)), 'Bravo cannot open Alpha\'s tokens');
    assert.equal(tables.cv_nexlev_pending.length, 0, 'the state is used up');
    const logged = tables.cv_activity.filter((x) => x.action === 'nexlev_connect');
    assert.deepEqual(logged.map((x) => x.org_id), [A.id]);
    assert.deepEqual([(await api(A, 'GET', '/api/nexlev/accounts')).json.totalAccounts, (await api(B, 'GET', '/api/nexlev/accounts')).json.totalAccounts], [1, 0]);
  });

  test('replay: a state works once, also when two requests arrive together', async () => {
    const c = await connect(A);
    assert.equal((await callback({ state: c.state, code: 'c1', cookie: c.cookie })).code, 'ok');
    const again = await callback({ state: c.state, code: 'c1', cookie: c.cookie });
    assert.equal(again.code, 'expired');
    assert.deepEqual([tokenForms().length, tables.cv_nexlev_accounts.length], [1, 1]);
    const d = await connect(A);
    const both = await Promise.all([callback({ state: d.state, code: 'c2', cookie: d.cookie }), callback({ state: d.state, code: 'c2', cookie: d.cookie })]);
    assert.deepEqual(both.map((x) => x.code).sort(), ['expired', 'ok']);
    assert.deepEqual([tokenForms().length, tables.cv_nexlev_accounts.length], [2, 2]);
  });

  test('expired: 10 minutes; a late state is used up and nothing is exchanged', async () => {
    assert.equal(N.PENDING_MS, 10 * 60e3);
    const c = await connect(A);
    tables.cv_nexlev_pending[0].created_at = minsAgo(10.5);
    assert.equal((await callback({ state: c.state, cookie: c.cookie })).code, 'expired');
    assert.deepEqual([tables.cv_nexlev_pending.length, tokenForms().length, tables.cv_nexlev_accounts.length], [0, 0, 0]);
    const d = await connect(A);
    tables.cv_nexlev_pending[0].created_at = minsAgo(9);
    assert.equal((await callback({ state: d.state, cookie: d.cookie })).code, 'ok');
    // a row without a readable time is dead too
    const e = await connect(A);
    tables.cv_nexlev_pending.find((x) => x.state === e.state).created_at = null;
    assert.equal((await callback({ state: e.state, cookie: e.cookie })).code, 'expired');
    // Connect sweeps this workspace's dead states, not another workspace's
    tables.cv_nexlev_pending.push({ state: 'old-alpha-state-000000000', org_id: A.id, verifier: 'x', key_id: A.adminKey.id, origin: ORIGIN, created_at: minsAgo(30) }, { state: 'old-bravo-state-000000000', org_id: B.id, verifier: 'x', key_id: B.adminKey.id, origin: ORIGIN, created_at: minsAgo(30) });
    await connect(A);
    assert.deepEqual(tables.cv_nexlev_pending.map((x) => x.state).filter((s) => s.startsWith('old-')), ['old-bravo-state-000000000']);
  });

  test('another browser or another workspace cannot finish Alpha\'s Connect', async () => {
    const a = await connect(A);
    const b = await connect(B);
    // no cv_nx cookie (a forwarded Allow link), Bravo's cookie, a cookie for another state
    for (const cookie of [null, B.cookie, b.cookie, 'cv_nx=AAAAAAAAAAAAAAAAAAAAAAAA.research']) {
      const r = await callback({ state: a.state, code: 'stolen', cookie });
      assert.equal(r.code, 'session', String(cookie).slice(0, 12));
    }
    assert.deepEqual([tokenForms().length, tables.cv_nexlev_accounts.length], [0, 0]);
    assert.ok(tables.cv_nexlev_pending.some((x) => x.state === a.state), 'a foreign browser does not use up the state either');
    // Bravo finishes its own: the account is Bravo's
    assert.equal((await callback({ state: b.state, code: 'cb', cookie: b.cookie })).code, 'ok');
    assert.deepEqual(tables.cv_nexlev_accounts.map((x) => x.org_id), [B.id]);
    // a pending row that names a key of another workspace (forged in the database): the key is not found there
    const forged = 'forged-state-0000000000000';
    tables.cv_nexlev_pending.push({ state: forged, org_id: B.id, verifier: await B.run(() => C.encrypt({ v: 'v' })), key_id: A.adminKey.id, origin: ORIGIN, created_at: new Date().toISOString() });
    assert.equal((await callback({ state: forged, cookie: `cv_nx=${forged}.research` })).code, 'session');
    // Alpha's pending row copied into Bravo: its verifier is sealed with Alpha's key and does not open
    const copied = 'copied-state-0000000000000';
    tables.cv_nexlev_pending.push({ ...tables.cv_nexlev_pending.find((x) => x.state === a.state), state: copied, org_id: B.id, key_id: B.adminKey.id });
    assert.equal((await callback({ state: copied, cookie: `cv_nx=${copied}.research` })).code, 'expired');
    assert.deepEqual([tokenForms().length, tables.cv_nexlev_accounts.length], [1, 1]);
    // Alpha's own browser still can
    assert.equal((await callback({ state: a.state, code: 'ca', cookie: a.cookie })).code, 'ok');
    assert.deepEqual(tables.cv_nexlev_accounts.map((x) => x.org_id), [B.id, A.id]);
  });

  test('unknown or malformed state, denied, key revoked, role lost, workspace suspended, origin changed, NexLev refuses the code', async () => {
    const unknown = 'u'.repeat(24);
    assert.equal((await callback({ state: unknown, cookie: `cv_nx=${unknown}.research` })).code, 'expired');
    for (const bad of ['', 'x', 'has space in the state value', `${'a'.repeat(24)}&x=1`, 'a'.repeat(80)]) assert.equal((await callback({ state: bad, cookie: `cv_nx=${bad}.research` })).code, 'bad', bad);
    const noCode = await connect(A);
    assert.equal((await callback({ state: noCode.state, code: '', cookie: noCode.cookie })).code, 'bad');
    // denied on NexLev's page: the state is used up
    const d = await connect(A);
    assert.equal((await callback({ state: d.state, code: '', cookie: d.cookie, query: '&error=access_denied' })).code, 'denied');
    assert.ok(!tables.cv_nexlev_pending.some((x) => x.state === d.state));
    // the key was revoked / is no admin any more while the Allow page was open
    const k = await connect(A);
    A.adminKey.revoked_at = new Date().toISOString();
    assert.equal((await callback({ state: k.state, cookie: k.cookie })).code, 'session');
    A.adminKey.revoked_at = null;
    const role = await connect(A);
    A.adminKey.role = 'team';
    assert.equal((await callback({ state: role.state, cookie: role.cookie })).code, 'session');
    A.adminKey.role = 'admin';
    auth.invalidateKey(); auth.invalidateSession();
    // workspace suspended meanwhile
    const s = await connect(A);
    A.org.status = 'suspended';
    orgs.invalidateOrg();
    assert.equal((await callback({ state: s.state, cookie: s.cookie })).code, 'workspace');
    A.org.status = 'active';
    orgs.invalidateOrg();
    // APP_ORIGIN changed meanwhile
    const o = await connect(A);
    process.env.APP_ORIGIN = 'https://other.example.test';
    assert.equal((await callback({ state: o.state, cookie: o.cookie })).code, 'expired');
    process.env.APP_ORIGIN = ORIGIN;
    assert.equal(tokenForms().length, 0, 'nothing was exchanged so far');
    // NexLev refuses the code
    const f = await connect(A);
    tokenAnswer = () => reply({ error: 'invalid_grant' }, 400);
    assert.equal((await callback({ state: f.state, cookie: f.cookie })).code, 'failed');
    assert.equal(tables.cv_nexlev_accounts.length, 0);
  });
});

describe('nexlev: accounts per workspace', () => {
  beforeEach(setup); afterEach(teardown);

  test('cap from the workspace limits; the same NexLev account again replaces the tokens and keeps its count', async () => {
    for (const code of ['c1', 'c2', 'c3']) assert.equal((await link(A, code)).code, 'ok');
    assert.equal((await link(A, 'c4')).code, 'limit', 'default cap: 3');
    assert.equal(accountsOf(A).length, 3);
    assert.ok(!tables.cv_nexlev_accounts.some((a) => a.email === 'acct-c4@example.test'));
    // reconnect account 2 at the cap: same row, new tokens, counters kept
    const row = accountsOf(A).find((a) => a.email === 'acct-c2@example.test');
    Object.assign(row, { status: 'revoked', error: 'Please connect again', used: [minsAgo(5), minsAgo(6)] });
    const before = row.tokens;
    tokenAnswer = () => reply({ access_token: 'at-c2', refresh_token: 'rt-new', expires_in: 3600 });
    assert.equal((await link(A, 'c2')).code, 'ok');
    assert.equal(accountsOf(A).length, 3);
    assert.deepEqual([row.status, row.error, row.used.length, row.tokens !== before], ['ok', null, 2, true]);
    assert.equal((await A.run(() => C.decrypt(row.tokens))).refresh, 'rt-new');
    // another workspace has its own count and cap
    const S = makeOrg(tables, 'Small', { limits: { nexlevAccounts: 1 } });
    tokenAnswer = (form) => reply({ access_token: `at-${form.get('code')}`, expires_in: 3600 });
    assert.equal((await link(S, 'c1')).code, 'ok', 'the same NexLev e-mail as Alpha has: no clash, no hint');
    assert.equal((await link(S, 's2')).code, 'limit');
    assert.deepEqual([accountsOf(S).length, accountsOf(A).length, accountsOf(B).length], [1, 3, 0]);
    const sum = (await api(S, 'GET', '/api/integrations')).json.nexlev;
    assert.deepEqual([sum.max, sum.accounts.length, sum.connectUrlAvailable, sum.connectUrl], [1, 1, true, '/api/nexlev/connect?from=settings']);
  });

  test('Bravo never lists or disconnects Alpha\'s account; disconnect is admin only and deletes the tokens', async () => {
    await link(A, 'c1');
    const acc = accountsOf(A)[0];
    Object.assign(acc, { used: [minsAgo(1), minsAgo(2), minsAgo(3)] });
    const la = (await api(A, 'GET', '/api/nexlev/accounts')).json;
    assert.deepEqual([la.accounts.length, la.accounts[0].email, la.accounts[0].used, la.totalLeft, la.max], [1, 'acct-c1@example.test', 3, 47, 3]);
    const lb = await api(B, 'GET', '/api/nexlev/accounts');
    assert.deepEqual([lb.status, lb.json.accounts, lb.json.totalAccounts, lb.json.totalLeft], [200, [], 0, 0]);
    const sb = JSON.stringify((await api(B, 'GET', '/api/integrations')).json);
    assert.ok(!sb.includes(acc.id) && !sb.includes('acct-') && !sb.includes('Alpha'));
    const del = await api(B, 'DELETE', `/api/nexlev/accounts/${acc.id}`);
    assert.deepEqual([del.status, del.json.error], [404, 'not_found']);
    assert.ok(tables.cv_nexlev_accounts.includes(acc));
    // team member of Alpha: reads a reduced list, changes nothing
    const team = A.addKey({ role: 'team', team_id: A.addTeam('Blue').id });
    const lt = (await api(team, 'GET', '/api/nexlev/accounts')).json;
    assert.deepEqual([lt.accounts[0].email, lt.accounts[0].id, lt.accounts[0].used, lt.totalAccounts], [null, null, 3, 1]);
    const st = (await api(team, 'GET', '/api/integrations')).json;
    assert.deepEqual(st.nexlev.accounts, [{ name: 'Alpha admin', status: 'ok', weekUsed: 3, weekMax: 50 }]);
    assert.deepEqual([st.canEdit, st.nexlev.connectUrl], [false, null]);
    const td = await api(team, 'DELETE', `/api/nexlev/accounts/${acc.id}`);
    assert.deepEqual([td.status, td.json.error], [403, 'admin_only']);
    // admin summary: masked e-mail, no token
    const sa = (await api(A, 'GET', '/api/integrations')).json.nexlev;
    assert.deepEqual(Object.keys(sa.accounts[0]).sort(), ['connectedAt', 'emailMasked', 'id', 'limitUntil', 'name', 'status', 'statusNote', 'weekMax', 'weekUsed']);
    assert.match(sa.accounts[0].emailMasked, /\*\*\*\*@example\.test$/);
    assert.ok(!JSON.stringify(sa).includes('acct-c1@') && !JSON.stringify(sa).includes('v2:'));
    assert.deepEqual([sa.accounts[0].weekUsed, sa.accounts[0].weekMax, sa.weekLeft], [3, 50, 47]);
    // the admin disconnects: the row (and the tokens in it) is gone
    const ok = await api(A, 'DELETE', `/api/nexlev/accounts/${acc.id}`);
    assert.deepEqual([ok.status, ok.json], [200, { ok: true }]);
    assert.equal(tables.cv_nexlev_accounts.length, 0);
    assert.equal(tables.cv_activity.filter((x) => x.action === 'nexlev_disconnect' && x.org_id === A.id).length, 1);
    assert.equal((await api(A, 'DELETE', `/api/nexlev/accounts/${acc.id}`)).status, 404);
    assert.equal((await api(A, 'DELETE', '/api/nexlev/accounts/not-a-uuid')).status, 404);
  });

  test('calls: a session uses only the current workspace\'s accounts and tokens (Alpha first, then Bravo); never in system mode', async () => {
    await link(A, 'c1');
    const mcpAuth = () => calls(N.NX.mcp).map((n) => n.opts.headers.Authorization);
    const sa = await A.run(() => N.nexlevSession(1));
    assert.deepEqual(await A.run(() => sa.call('get_video_rpm', { id: 'x' })), { answer: 42 });
    assert.equal(accountsOf(A)[0].used.length, 1, 'counted on Alpha\'s account');
    assert.ok(mcpAuth().every((h) => h === 'Bearer at-c1'));
    // Bravo has no account: nothing of Alpha is used
    net.length = 0;
    await assert.rejects(B.run(() => N.nexlevSession(1)), (e) => e.payload?.error === 'nexlev_not_connected');
    // Alpha's account row copied into Bravo: the token blob does not open there, so there is no call
    tables.cv_nexlev_accounts.push({ ...accountsOf(A)[0], id: crypto.randomUUID(), org_id: B.id, used: [] });
    await assert.rejects(B.run(() => N.nexlevSession(1)), (e) => e.payload?.error === 'nexlev_out_of_calls');
    assert.equal(net.length, 0, 'no request with Alpha\'s token for Bravo');
    await assert.rejects(async () => asSystem(() => N.nexlevSession(1)), { name: 'TenantError' });
    // refresh: the stored client (system table, secret opened with the system key), new tokens sealed for Alpha
    const acc = accountsOf(A)[0];
    acc.expires_at = minsAgo(1);
    await A.run(() => N.nexlevSession(1));
    const form = tokenForms().at(-1);
    assert.deepEqual([form.get('grant_type'), form.get('refresh_token'), form.get('client_id'), form.get('client_secret')], ['refresh_token', 'rt-c1', 'client-1', 'registered-secret-1']);
    assert.deepEqual(await A.run(() => C.decrypt(acc.tokens)), { access: 'at-rt-c1', refresh: 'rt-rt-c1' });
    assert.equal(mcpAuth().at(-1), 'Bearer at-rt-c1');
  });
});
