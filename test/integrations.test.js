// GET /api/integrations (lib/routes/integrations.js): the one summary behind the Settings "Integrations" page.
// Every key and token here is fake; no provider is called by this route.
import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { setTestEnv, mockDb, call, makeOrg } from './helpers.js';

setTestEnv();
const { db } = await import('../lib/db.js');
const auth = await import('../lib/auth.js');
const orgs = await import('../lib/orgs.js');
const H = await import('../lib/handler.js');
const K = await import('../lib/ai-keys.js');
const { ABOUT } = await import('../lib/routes/integrations.js');
const { encrypt } = await import('../lib/crypto.js');
const { dropOrgCache } = await import('../lib/tenant.js');

const uuid = () => crypto.randomUUID();
const ago = (ms) => new Date(Date.now() - ms).toISOString();
const HOUR = 3600e3;
const gkey = (n) => `FAKE-TEST-KEY-not-real-${String(n).padStart(4, '0')}`;
const ckey = (n) => `sk-ant-FAKE-TEST-KEY-not-real-${String(n).padStart(4, '0')}`;

let tables, A, B, realFetch, net, saveOrigin;
const api = (who, method, url, body) => call(H.handleRequest, { method, url, body, headers: who.headers });
/** A saved key of `org` (sealed with that workspace's key, like the server does). */
function addKey(org, provider, n, over = {}) {
  const k = provider === 'gemini' ? gkey(n) : ckey(n);
  const row = { id: uuid(), org_id: org.id, provider, label: `${org.org.name} ${provider} ${n}`, enc: org.run(() => encrypt({ k })), last4: k.slice(-4), status: 'ok', status_at: null, status_note: null, used_at: null, uses: 0, created_at: ago((100 - n) * HOUR), ...over };
  tables.cv_ai_keys.push(row);
  return row;
}
function addNexlev(org, n, over = {}) {
  const row = { id: uuid(), org_id: org.id, key_id: org.adminKey.id, team_id: null, name: `${org.org.name} admin`, email: `${org.org.name.toLowerCase()}.account${n}@example.test`, tokens: org.run(() => encrypt({ access: `at-${n}`, refresh: `rt-${n}` })), expires_at: new Date(Date.now() + HOUR).toISOString(), used: [], limit_until: null, status: 'ok', error: null, tool_limits: {}, client_origin: 'https://app.example.test', created_at: ago((50 - n) * HOUR), ...over };
  tables.cv_nexlev_accounts.push(row);
  return row;
}

describe('GET /api/integrations', () => {
  beforeEach(() => {
    auth.invalidateKey(); auth.invalidateSession(); orgs.invalidateOrg(); H.invalidateSettings(); dropOrgCache('ai-keys');
    tables = mockDb(db, { cv_ai_keys: [], cv_nexlev_accounts: [], cv_nexlev_pending: [], cv_nexlev_clients: [], cv_activity: [], cv_keys: [], cv_sessions: [], cv_teams: [], cv_settings: [] });
    A = makeOrg(tables, 'Alpha');
    B = makeOrg(tables, 'Bravo');
    saveOrigin = process.env.APP_ORIGIN;
    process.env.APP_ORIGIN = 'https://app.example.test';
    net = [];
    realFetch = globalThis.fetch;
    globalThis.fetch = async (url) => { net.push(String(url)); return new Response('', { status: 500 }); };
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
    if (saveOrigin === undefined) delete process.env.APP_ORIGIN; else process.env.APP_ORIGIN = saveOrigin;
    dropOrgCache('ai-keys');
    orgs.invalidateOrg();
  });

  test('admin: the whole page in one answer, with ids, last 4 characters and masked e-mails; never a key or a token', async () => {
    const g1 = addKey(A, 'gemini', 1, { used_at: ago(HOUR), uses: 7 });
    addKey(A, 'gemini', 2, { status: 'billing', status_at: ago(2 * HOUR), status_note: 'Credits are used up (HTTP 402).' });
    const c1 = addKey(A, 'anthropic', 3);
    const n1 = addNexlev(A, 1, { used: [ago(HOUR), ago(2 * HOUR), ago(8 * 24 * HOUR)] });
    addNexlev(A, 2, { limit_until: new Date(Date.now() + 5 * HOUR).toISOString() });
    addNexlev(A, 3, { status: 'revoked', error: 'Please connect again' });
    const r = await api(A, 'GET', '/api/integrations');
    assert.equal(r.status, 200);
    const s = r.json;
    assert.deepEqual(Object.keys(s).sort(), ['aiKeys', 'canEdit', 'claude', 'gemini', 'nexlev']);
    assert.equal(s.canEdit, true);
    assert.deepEqual(s.aiKeys, { used: 3, max: 10 });
    // gemini
    assert.deepEqual(Object.keys(s.gemini).sort(), ['keys', 'max', 'used_for', 'without_it', 'working']);
    assert.deepEqual(s.gemini.keys[0], { id: g1.id, label: 'Alpha gemini 1', last4: '0001', status: 'ok', statusNote: null, statusAt: null, usedAt: g1.used_at, uses: 7 });
    assert.deepEqual([s.gemini.keys[1].status, s.gemini.keys[1].statusNote, s.gemini.keys[1].last4], ['billing', 'Credits are used up (HTTP 402).', '0002']);
    assert.deepEqual([s.gemini.max, s.gemini.working, s.gemini.keys.length], [10, 1, 2]);
    // claude
    assert.deepEqual(s.claude.keys, [{ id: c1.id, label: 'Alpha anthropic 3', last4: '0003', status: 'ok', statusNote: null, statusAt: null, usedAt: null, uses: 0 }]);
    assert.deepEqual([s.claude.max, s.claude.working], [10, 1]);
    // nexlev
    assert.deepEqual(Object.keys(s.nexlev).sort(), ['accounts', 'connectUrl', 'connectUrlAvailable', 'max', 'used_for', 'weekLeft', 'without_it']);
    assert.deepEqual(s.nexlev.accounts[0], { id: n1.id, name: 'Alpha admin', status: 'ok', weekUsed: 2, weekMax: 50, emailMasked: 'alpha.****@example.test', statusNote: null, limitUntil: null, connectedAt: n1.created_at });
    assert.deepEqual(s.nexlev.accounts.map((a) => a.status), ['ok', 'resting', 'revoked']);
    assert.ok(s.nexlev.accounts[1].limitUntil && s.nexlev.accounts[2].statusNote === 'Please connect again');
    assert.deepEqual([s.nexlev.max, s.nexlev.weekLeft, s.nexlev.connectUrlAvailable, s.nexlev.connectUrl], [3, 48 + 50, true, '/api/nexlev/connect?from=settings']);
    // one "used for" and one "what works without it" sentence per integration
    for (const name of ['gemini', 'claude', 'nexlev']) {
      assert.deepEqual([s[name].used_for, s[name].without_it], [ABOUT[name].used_for, ABOUT[name].without_it]);
      for (const text of [s[name].used_for, s[name].without_it]) assert.ok(text.length > 30 && text.endsWith('.') && !text.includes('\n'), text);
      assert.match(s[name].without_it, /^Everything else works/);
    }
    // nothing secret, and no call to any provider for a page view
    const all = JSON.stringify(s);
    for (const bad of [gkey(1), ckey(3), gkey(1).slice(0, 12), 'v2:', 'at-1', 'rt-1', 'alpha.account1@', '"enc"', '"tokens"', A.id]) assert.ok(!all.includes(bad), `the summary contains ${bad}`);
    assert.equal(net.length, 0);
    assert.equal(tables.cv_activity.length, 0, 'reading the page is not an activity row');
  });

  test('team member: read only and reduced (no id, no last 4 characters, no e-mail, no connect link)', async () => {
    addKey(A, 'gemini', 1);
    addKey(A, 'anthropic', 2, { status: 'invalid', status_note: 'Anthropic refused this key.' });
    addNexlev(A, 1, { used: [ago(HOUR)] });
    const team = A.addKey({ role: 'team', team_id: A.addTeam('Blue').id });
    const r = await api(team, 'GET', '/api/integrations');
    assert.equal(r.status, 200);
    assert.equal(r.json.canEdit, false);
    assert.deepEqual(r.json.gemini.keys, [{ label: 'Alpha gemini 1', status: 'ok' }]);
    assert.deepEqual(r.json.claude.keys, [{ label: 'Alpha anthropic 2', status: 'invalid' }]);
    assert.deepEqual(r.json.nexlev.accounts, [{ name: 'Alpha admin', status: 'ok', weekUsed: 1, weekMax: 50 }]);
    assert.deepEqual([r.json.nexlev.connectUrlAvailable, r.json.nexlev.connectUrl, r.json.gemini.working, r.json.claude.working], [true, null, 1, 0]);
    const all = JSON.stringify(r.json);
    for (const bad of ['0001', '0002', 'last4', 'example.test', tables.cv_ai_keys[0].id, tables.cv_nexlev_accounts[0].id, 'statusNote']) assert.ok(!all.includes(bad), `a team member sees ${bad}`);
    // and no change through any route
    for (const [m, u, b] of [['POST', '/api/ai-keys', { key: gkey(5) }], ['POST', `/api/ai-keys/${tables.cv_ai_keys[0].id}/test`, {}], ['DELETE', `/api/ai-keys/${tables.cv_ai_keys[0].id}`], ['DELETE', `/api/nexlev/accounts/${tables.cv_nexlev_accounts[0].id}`]]) {
      const x = await api(team, m, u, b);
      assert.deepEqual([x.status, x.json.error], [403, 'admin_only'], `${m} ${u}`);
    }
    assert.deepEqual([tables.cv_ai_keys.length, tables.cv_nexlev_accounts.length, net.length], [2, 1, 0]);
  });

  test('workspace B never sees workspace A (A asks first, in the same process); an empty workspace gets an empty page', async () => {
    addKey(A, 'gemini', 1);
    addKey(A, 'anthropic', 2);
    addNexlev(A, 1);
    const bKey = addKey(B, 'gemini', 9);
    const a = await api(A, 'GET', '/api/integrations');
    await A.run(() => K.geminiPool()); // Alpha's pool is warm too
    assert.deepEqual([a.json.gemini.keys.length, a.json.claude.keys.length, a.json.nexlev.accounts.length], [1, 1, 1]);
    const b = await api(B, 'GET', '/api/integrations');
    assert.deepEqual(b.json.gemini.keys.map((k) => k.id), [bKey.id]);
    assert.deepEqual([b.json.claude.keys, b.json.nexlev.accounts, b.json.nexlev.weekLeft, b.json.claude.working], [[], [], 0, 0]);
    const all = JSON.stringify(b.json);
    for (const row of [...tables.cv_ai_keys, ...tables.cv_nexlev_accounts].filter((x) => x.org_id === A.id)) assert.ok(!all.includes(row.id) && !all.includes(row.label || row.email));
    assert.ok(!all.includes('Alpha') && !all.includes('"0001"') && !all.includes('alpha.'));
    // a third workspace with nothing, and its own limits
    const E = makeOrg(tables, 'Empty', { limits: { aiKeys: 4, nexlevAccounts: 0 } });
    const e = (await api(E, 'GET', '/api/integrations')).json;
    assert.deepEqual([e.gemini.keys, e.claude.keys, e.nexlev.accounts, e.gemini.max, e.claude.max, e.nexlev.max, e.aiKeys], [[], [], [], 4, 4, 0, { used: 0, max: 4 }]);
    // Alpha again: unchanged
    assert.deepEqual((await api(A, 'GET', '/api/integrations')).json, a.json);
  });

  test('guards: session needed, GET only, no org_id from the caller, a suspended workspace gets 403', async () => {
    addKey(A, 'gemini', 1);
    assert.equal((await call(H.handleRequest, { url: '/api/integrations' })).status, 401);
    for (const [m, u] of [['POST', '/api/integrations'], ['DELETE', '/api/integrations'], ['GET', '/api/integrations/gemini'], ['PUT', '/api/integrations/claude/keys']]) {
      const r = await api(A, m, u, m === 'GET' ? undefined : {});
      assert.deepEqual([r.status, r.json.error], [404, 'not_found'], `${m} ${u}`);
    }
    const forged = await api(B, 'GET', `/api/integrations?org_id=${A.id}`);
    assert.deepEqual([forged.status, forged.json.error], [400, 'org_id_not_allowed']);
    A.org.status = 'suspended';
    orgs.invalidateOrg();
    const s = await api(A, 'GET', '/api/integrations');
    assert.deepEqual([s.status, s.json.error], [403, 'workspace_suspended']);
  });

  test('without APP_ORIGIN in production there is no Connect link (the page says so instead of a broken button)', async () => {
    const keep = process.env.NODE_ENV;
    delete process.env.APP_ORIGIN;
    process.env.NODE_ENV = 'production';
    try {
      const s = (await api(A, 'GET', '/api/integrations')).json;
      assert.deepEqual([s.nexlev.connectUrlAvailable, s.nexlev.connectUrl], [false, null]);
    } finally { if (keep === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = keep; }
  });
});
