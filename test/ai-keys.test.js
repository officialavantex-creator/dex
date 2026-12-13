// The AI key pools (lib/ai-keys.js: Gemini and Claude, one pool per workspace) and the admin API.
// Google and Anthropic are a fake fetch; every key here is fake.
import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { setTestEnv, mockDb, call, makeOrg, asSystem, TEST_ORG } from './helpers.js';

setTestEnv();
const { db } = await import('../lib/db.js');
const auth = await import('../lib/auth.js');
const orgs = await import('../lib/orgs.js');
const { dropOrgCache } = await import('../lib/tenant.js');
const H = await import('../lib/handler.js');
const K = await import('../lib/ai-keys.js');
const R = await import('../lib/review.js');
const { encrypt } = await import('../lib/crypto.js');
const { BACKUP_TABLES } = await import('../lib/backup.js');

const HOUR = 3600e3;
const TEAM_A = 'aaaaaaaa-0000-4000-8000-0000000000a1';
const K_TEAM = 'dddddddd-0000-4000-8000-0000000000a1';
const K_ADMIN = 'dddddddd-0000-4000-8000-0000000000ad';
const uuid = () => crypto.randomUUID();
const ago = (ms) => new Date(Date.now() - ms).toISOString();
const fake = (n) => `FAKE-TEST-KEY-not-real-${String(n).padStart(4, '0')}`; // 27 characters, obviously not a Google key
const cfake = (n) => `sk-ant-FAKE-TEST-KEY-not-real-${String(n).padStart(4, '0')}`; // obviously not an Anthropic key
const tick = () => new Promise((r) => setTimeout(r, 5));
const gErr = (code, status, message = 'x') => Object.assign(new Error(message), { code, status });

let tables, realFetch, google, seen, anthropic, seenClaude;
/** A saved key row (sealed like the server does). */
const saved = (n, over = {}) => ({ id: uuid(), provider: 'gemini', label: `Gemini ${n}`, enc: encrypt({ k: fake(n) }), last4: fake(n).slice(-4), status: 'ok', status_at: null, status_note: null, used_at: null, uses: 0, created_at: ago((100 - n) * HOUR), ...over });
const row = (n) => tables.cv_ai_keys.find((r) => r.label === `Gemini ${n}`);
const as = (keyId) => {
  const sid = uuid(), exp = Math.floor(Date.now() / 1000) + 3600;
  tables.cv_sessions.push({ id: sid, key_id: keyId, expires_at: new Date(exp * 1000).toISOString(), revoked_at: null });
  return { cookie: `cv_s=${auth.signCookie(sid, exp)}` };
};
const api = (keyId, method, url, body) => call(H.handleRequest, { method, url, body, headers: as(keyId) });
const reply = (obj, status = 200) => new Response(JSON.stringify(obj), { status });
const geminiText = (text) => reply({ candidates: [{ content: { parts: [{ text }] } }] });

// Hooks are set per describe (test/index.js loads every file into ONE run: a top-level hook would run for all of them).
const setup = () => {
  auth.invalidateKey();
  auth.invalidateSession();
  H.invalidateSettings();
  orgs.invalidateOrg();
  dropOrgCache('ai-keys');
  delete process.env.GEMINI_API_KEY;
  delete process.env.ANTHROPIC_API_KEY;
  tables = mockDb(db, {
    cv_keys: [{ id: K_TEAM, name: 'team a', role: 'team', team_id: TEAM_A, key_hash: 'x1', perms: {} }, { id: K_ADMIN, name: 'admin', role: 'admin', team_id: null, key_hash: 'x4', perms: {} }],
    cv_ai_keys: [], cv_sessions: [], cv_settings: [], cv_activity: [], cv_reviews: [], cv_review_facts: [], cv_channels: [], cv_teams: [], cv_alerts: [], cv_stats: [], cv_policy_pages: [], cv_gmails: [],
  });
  seen = [];
  google = () => reply({ candidates: [] }); // per test: (key, url, opts) -> Response
  realFetch = globalThis.fetch;
  seenClaude = [];
  anthropic = () => reply({ content: [{ type: 'text', text: 'H' }], stop_reason: 'max_tokens' }); // per test: (key, url, opts) -> Response
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.startsWith('https://api.anthropic.com/v1/messages')) {
      const key = opts.headers?.['x-api-key'];
      seenClaude.push({ key, opts });
      return anthropic(key, u, opts);
    }
    const key = opts.headers?.['x-goog-api-key'];
    if (!u.includes('generativelanguage.googleapis.com')) return new Response('', { status: 404 });
    seen.push(key);
    return google(key, u, opts);
  };
};
const teardown = () => { globalThis.fetch = realFetch; delete process.env.GEMINI_API_KEY; delete process.env.ANTHROPIC_API_KEY; dropOrgCache('ai-keys'); orgs.invalidateOrg(); }; // the 60 s pool cache must not reach the next file
const hooks = () => { beforeEach(setup); afterEach(teardown); };

describe('gemini key pool', () => {
  hooks();
  test('order: ok keys least recently used first, then quota > 1 h and billing > 6 h; fresh dead keys and refused keys are out', async () => {
    tables.cv_ai_keys.push(
      saved(1, { used_at: ago(1 * HOUR) }), saved(2, { used_at: ago(5 * HOUR) }), saved(3), // 3 was never used: first
      saved(4, { status: 'quota', status_at: ago(0.5 * HOUR) }), saved(5, { status: 'quota', status_at: ago(2 * HOUR) }),
      saved(6, { status: 'billing', status_at: ago(5 * HOUR) }), saved(7, { status: 'billing', status_at: ago(7 * HOUR) }),
      saved(8, { status: 'invalid', status_at: ago(99 * HOUR) }),
    );
    const pool = await K.geminiPool();
    assert.deepEqual(pool.map((k) => k.label), ['Gemini 3', 'Gemini 2', 'Gemini 1', 'Gemini 7', 'Gemini 5']);
    assert.equal(pool[0].key, fake(3));
    assert.deepEqual(await K.poolState(), { total: 8, saved: 8, env: false, live: 3 });
    assert.deepEqual(await K.geminiStatus(), { provider: 'gemini', ok: true, code: null, reason: null, keys: 8, live: 3 });
  });

  test('no env fallback: a GEMINI_API_KEY / ANTHROPIC_API_KEY in the environment is never used, listed or counted', async () => {
    process.env.GEMINI_API_KEY = fake(50);
    process.env.GOOGLE_API_KEY = fake(51);
    process.env.ANTHROPIC_API_KEY = cfake(50);
    try {
      assert.deepEqual(await K.geminiPool(), []);
      let ran = 0;
      await assert.rejects(K.withGemini(async () => { ran++; }), (e) => e.code === 'missing' && e.exhausted === true);
      await assert.rejects(K.withClaude(async () => { ran++; }), (e) => e.code === 'missing' && e.exhausted === true);
      assert.equal(ran, 0);
      assert.deepEqual(await K.probePool(), { ok: false, code: 'missing' });
      assert.equal(await K.anthropicKey(), null);
      assert.deepEqual(await K.poolState(), { total: 0, saved: 0, env: false, live: 0 });
      assert.deepEqual(await K.geminiStatus(), { provider: 'gemini', ok: false, code: 'missing', reason: 'the Gemini key is not set', keys: 0, live: 0 });
      assert.deepEqual(await K.anthropicStatus(), { provider: 'anthropic', ok: false, code: 'missing', reason: 'the Claude key is not set', keys: 0, live: 0 });
      const list = await api(K_ADMIN, 'GET', '/api/ai-keys?provider=all');
      assert.deepEqual([list.status, list.json.keys, list.json.env], [200, [], false]);
      const sum = await api(K_ADMIN, 'GET', '/api/integrations');
      assert.deepEqual([sum.status, sum.json.gemini.keys, sum.json.claude.keys], [200, [], []]);
      assert.equal(seen.length + seenClaude.length, 0, 'no call to a provider');
      const all = JSON.stringify([list.json, sum.json]);
      for (const k of [fake(50), fake(51), cfake(50)]) assert.ok(!all.includes(k) && !all.includes(k.slice(-4)));
    } finally { delete process.env.GEMINI_API_KEY; delete process.env.GOOGLE_API_KEY; delete process.env.ANTHROPIC_API_KEY; }
    // and the code has no such read at all
    for (const f of ['ai-keys.js', 'nexlev.js', 'routes/integrations.js']) {
      const src = fs.readFileSync(new URL(`../lib/${f}`, import.meta.url), 'utf8');
      assert.ok(!/process\.env\.[A-Z_]*(GEMINI|GOOGLE|ANTHROPIC|CLAUDE|NEXLEV)[A-Z_]*(KEY|TOKEN|SECRET)/.test(src), `${f} reads a provider key from the environment`);
    }
  });

  test('rotation: billing, quota and a refused key are marked and the next key is used; success stamps the key', async () => {
    tables.cv_ai_keys.push(saved(1), saved(2), saved(3), saved(4));
    const tried = [];
    const out = await K.withGemini(async (key) => {
      tried.push(key);
      if (key === fake(1)) throw gErr('billing', 402);
      if (key === fake(2)) throw gErr('quota', 429);
      if (key === fake(3)) throw gErr('http', 400, 'Gemini HTTP 400: {"error":{"message":"API key not valid. Please pass a valid API key."}}');
      return 'watched';
    });
    assert.equal(out, 'watched');
    assert.deepEqual(tried, [fake(1), fake(2), fake(3), fake(4)]);
    await tick();
    assert.deepEqual([1, 2, 3, 4].map((n) => row(n).status), ['billing', 'quota', 'invalid', 'ok']);
    assert.match(row(1).status_note, /402/);
    assert.ok(row(1).status_at && row(2).status_at);
    assert.deepEqual([row(4).uses, Boolean(row(4).used_at), row(1).uses], [1, true, 0]);
    // the marks hold inside the 60 s cache too: the next call goes straight to the good key
    tried.length = 0;
    await K.withGemini(async (key) => { tried.push(key); return 1; });
    assert.deepEqual(tried, [fake(4)]);
  });

  test('no rotation on timeout, network, bad JSON, 5xx, or a 400 / 403 that is about the video: the error passes, the key stays ok', async () => {
    tables.cv_ai_keys.push(saved(1), saved(2));
    for (const e of [gErr('timeout'), gErr('network'), gErr('badjson'), gErr('nojson'), gErr('http', 500), gErr('http', 503), gErr('http', 400, 'Gemini HTTP 400: INVALID_ARGUMENT video is private'), gErr('http', 403, 'Gemini HTTP 403: PERMISSION_DENIED The caller does not have permission'), new Error('boom')]) {
      K.invalidateAiKeys();
      let n = 0;
      await assert.rejects(K.withGemini(async () => { n++; throw e; }), (x) => x === e && !x.exhausted);
      assert.equal(n, 1, `${e.code} ${e.status || ''}: one key only`);
    }
    assert.deepEqual([row(1).status, row(2).status], ['ok', 'ok']);
    assert.equal(K.keyFault(gErr('http', 401)), 'invalid');
    assert.equal(K.keyFault(gErr('http', 403, 'Your API key was reported as leaked.')), 'invalid');
  });

  test('load spreads: 8 calls at the same moment over 4 keys = 2 each', async () => {
    tables.cv_ai_keys.push(saved(1), saved(2), saved(3), saved(4));
    const used = {};
    await Promise.all(Array.from({ length: 8 }, () => K.withGemini(async (key) => { used[key] = (used[key] || 0) + 1; await tick(); return 1; })));
    assert.deepEqual(Object.values(used).sort(), [2, 2, 2, 2]);
    assert.equal(Object.keys(used).length, 4);
  });

  test('a key switch gets only the time that is left; with no time left the next key is not started', async () => {
    tables.cv_ai_keys.push(saved(1), saved(2));
    const lefts = [];
    await K.withGemini(async (key, left) => { lefts.push(left); if (lefts.length === 1) { await new Promise((r) => setTimeout(r, 40)); throw gErr('quota', 429); } return 1; }, { timeoutBudgetMs: 60000 });
    assert.ok(lefts[0] > 59900 && lefts[1] < lefts[0] - 30 && lefts[1] > 50000, String(lefts));
    K.invalidateAiKeys();
    tables.cv_ai_keys.length = 0;
    tables.cv_ai_keys.push(saved(1), saved(2));
    let n = 0;
    await assert.rejects(K.withGemini(async () => { n++; await new Promise((r) => setTimeout(r, 30)); throw gErr('quota', 429); }, { timeoutBudgetMs: 5010 }), (e) => e.code === 'quota' && !e.exhausted);
    assert.equal(n, 1);
    assert.equal(row(2).status, 'ok', 'the untried key is not blamed');
    // without a budget the callback gets undefined (the transport keeps its own default)
    await K.withGemini(async (key, left) => assert.equal(left, undefined));
  });

  test('retry later: a quota key older than 1 h is tried again and comes back to ok', async () => {
    tables.cv_ai_keys.push(saved(1, { status: 'quota', status_at: ago(2 * HOUR), status_note: 'Quota reached (HTTP 429).' }), saved(2, { status: 'billing', status_at: ago(1 * HOUR) }));
    assert.equal(await K.withGemini(async (key) => key), fake(1));
    await tick();
    assert.deepEqual([row(1).status, row(1).status_note, row(1).uses], ['ok', null, 1]);
    assert.equal(row(2).status, 'billing', 'billing waits 6 h');
  });

  test('all dead: every key refused -> exhausted with how many and why; the preflight says the same', async () => {
    tables.cv_ai_keys.push(saved(1), saved(2), saved(3, { status: 'invalid' }));
    await assert.rejects(K.withGemini(async (key) => { throw key === fake(1) ? gErr('billing', 402) : gErr('quota', 429); }), (e) => {
      assert.equal(e.exhausted, true);
      assert.deepEqual(e.dead, { ok: false, code: 'quota', reason: 'none of the 3 Gemini keys works right now (1 out of credits, 1 over quota, 1 refused)' });
      return true;
    });
    // preflight: one tiny call per usable key (the fresh dead ones are skipped: no call at all)
    google = () => reply({}, 402);
    assert.deepEqual(await K.probePool(), { ok: false, code: 'quota', reason: 'none of the 3 Gemini keys works right now (1 out of credits, 1 over quota, 1 refused)' });
    assert.deepEqual(seen, []);
    assert.deepEqual(await K.geminiStatus(), { provider: 'gemini', ok: false, code: 'quota', reason: 'none of the 3 Gemini keys works right now (1 out of credits, 1 over quota, 1 refused)', keys: 3, live: 0 });
    // ok as soon as ANY key answers; a retry-later key that answers is ok again
    K.invalidateAiKeys();
    row(1).status_at = ago(7 * HOUR);
    google = (key) => (key === fake(1) ? reply({ candidates: [] }) : reply({}, 402));
    assert.deepEqual(await K.probePool(), { ok: true });
    assert.equal(row(1).status, 'ok');
    // one key only: the short texts, no count
    K.invalidateAiKeys();
    tables.cv_ai_keys.length = 0;
    tables.cv_ai_keys.push(saved(1));
    google = () => reply({}, 402);
    assert.deepEqual(await K.probePool(), { ok: false, code: 'billing' });
    K.invalidateAiKeys();
    tables.cv_ai_keys.length = 0;
    tables.cv_ai_keys.push(saved(4));
    google = () => { throw new Error('offline'); };
    assert.deepEqual(await K.probePool(), { ok: true, unsure: true }, 'a network blip is not a dead key');
    assert.equal(row(4).status, 'ok');
  });

  test('a row that can not be decrypted (other MASTER_KEY) is skipped, never thrown', async () => {
    tables.cv_ai_keys.push(saved(1, { enc: 'v2:AAAA:BBBB:CCCC' }), saved(2));
    assert.deepEqual((await K.geminiPool()).map((k) => k.label), ['Gemini 2']);
  });

  test('backup: cv_ai_keys is in the backup (ciphertext only, like channel secrets)', () => {
    assert.ok(BACKUP_TABLES.includes('cv_ai_keys'));
  });
});

describe('admin API /api/ai-keys', () => {
  hooks();
  test('team key: 403 on all four routes', async () => {
    tables.cv_ai_keys.push(saved(1));
    const id = row(1).id;
    for (const [m, u, b] of [['GET', '/api/ai-keys'], ['POST', '/api/ai-keys', { key: fake(2) }], ['POST', `/api/ai-keys/${id}/test`, {}], ['DELETE', `/api/ai-keys/${id}`]]) {
      const r = await api(K_TEAM, m, u, b);
      assert.deepEqual([r.status, r.json.error], [403, 'admin_only'], `${m} ${u}`);
    }
    assert.equal(tables.cv_ai_keys.length, 1);
    assert.equal(seen.length, 0, 'no call to Google for a team key');
    assert.equal((await call(H.handleRequest, { url: '/api/ai-keys' })).status, 401);
  });

  test('add: tested BEFORE it is saved, stored encrypted, listed as label + last4 + status only', async () => {
    tables.cv_settings.push({ k: 'review_state', v: { gemini: { ok: false, code: 'billing', at: new Date().toISOString() } } });
    const r = await api(K_ADMIN, 'POST', '/api/ai-keys', { key: `  ${fake(1)}  `, label: 'Main key' });
    assert.equal(r.status, 201);
    assert.deepEqual(seen, [fake(1)], 'one tiny call with the new key');
    assert.deepEqual(Object.keys(r.json.key).sort(), ['created_at', 'id', 'label', 'last4', 'provider', 'status', 'status_at', 'status_note', 'used_at', 'uses']);
    assert.deepEqual([r.json.key.label, r.json.key.last4, r.json.key.status, r.json.key.uses], ['Main key', '0001', 'ok', 0]);
    const stored = tables.cv_ai_keys[0];
    assert.match(stored.enc, /^v2:/);
    assert.ok(!JSON.stringify(stored).includes(fake(1)), 'never stored in plain');
    assert.equal(stored.created_by, K_ADMIN);
    assert.equal(tables.cv_settings[0].v.gemini, null, 'the remembered "Gemini off" is forgotten');
    // billing and quota keys are saved too, with that status; the default label is the next free "Gemini N"
    google = () => reply({}, 402);
    const b = await api(K_ADMIN, 'POST', '/api/ai-keys', { key: fake(2) });
    assert.deepEqual([b.status, b.json.key.status, b.json.key.label], [201, 'billing', 'Gemini 2']);
    google = () => reply({}, 429);
    const q = await api(K_ADMIN, 'POST', '/api/ai-keys', { key: fake(3), label: fake(3) });
    assert.deepEqual([q.json.key.status, q.json.key.label], ['quota', 'Gemini 3'], 'a key pasted as the label is not kept as a label');
    const list = await api(K_ADMIN, 'GET', '/api/ai-keys');
    assert.deepEqual(list.json.keys.map((k) => [k.label, k.last4, k.status]), [['Main key', '0001', 'ok'], ['Gemini 2', '0002', 'billing'], ['Gemini 3', '0003', 'quota']]);
    assert.equal(list.json.env, false);
    assert.ok(!('enc' in list.json.keys[0]));
    const logs = tables.cv_activity.filter((a) => a.action === 'ai_key_add');
    assert.deepEqual(logs.map((a) => a.detail), ['Main key (…0001): ok', 'Gemini 2 (…0002): billing', 'Gemini 3 (…0003): quota']);
    // the new key is used at once (the pool cache was dropped)
    google = () => geminiText('{}');
    assert.equal(await K.withGemini(async (key) => key), fake(1));
  });

  test('add: refused by Google = 400 and nothing saved; malformed, duplicate, unreachable, the workspace cap', async () => {
    google = () => reply({ error: { message: 'API key not valid.' } }, 400);
    const bad = await api(K_ADMIN, 'POST', '/api/ai-keys', { key: fake(1) });
    assert.deepEqual([bad.status, bad.json.error, bad.json.message], [400, 'key_refused', 'Google refused this key.']);
    assert.equal(tables.cv_ai_keys.length, 0);
    assert.equal(tables.cv_activity.filter((a) => a.action === 'ai_key_add_refused').length, 1);
    seen.length = 0;
    for (const key of ['', 'short', 'has a space inside the key 1234567', 'x'.repeat(201), 12345, null, `${fake(1)}\nX-Evil: 1`]) {
      const r = await api(K_ADMIN, 'POST', '/api/ai-keys', { key });
      assert.deepEqual([r.status, r.json.error], [400, 'bad_key'], JSON.stringify(key).slice(0, 12));
    }
    assert.equal(seen.length, 0, 'a malformed key is never sent to Google');
    google = () => { throw new Error('offline'); };
    const off = await api(K_ADMIN, 'POST', '/api/ai-keys', { key: fake(1) });
    assert.deepEqual([off.status, off.json.error, tables.cv_ai_keys.length], [502, 'provider_unreachable', 0]);
    google = () => reply({ candidates: [] });
    assert.equal((await api(K_ADMIN, 'POST', '/api/ai-keys', { key: fake(1) })).status, 201);
    seen.length = 0;
    const dup = await api(K_ADMIN, 'POST', '/api/ai-keys', { key: fake(1) });
    assert.deepEqual([dup.status, dup.json.error], [409, 'duplicate_key']);
    assert.equal(seen.length, 0, 'a duplicate is not tested again');
    for (let n = 2; n <= 10; n++) assert.equal((await api(K_ADMIN, 'POST', '/api/ai-keys', { key: fake(n) })).status, 201);
    const eleven = await api(K_ADMIN, 'POST', '/api/ai-keys', { key: fake(11) });
    assert.deepEqual([eleven.status, eleven.json], [409, { error: 'limit_reached', limit: 'aiKeys', max: 10 }]);
    assert.ok(!seen.includes(fake(11)), 'a key over the cap is never sent to Google');
    assert.equal(tables.cv_ai_keys.length, 10);
    const big = await api(K_ADMIN, 'POST', '/api/ai-keys', { key: fake(12), label: 'x'.repeat(3000) });
    assert.equal(big.status, 413, 'small body cap');
  });

  test('add: 40 tries a day per workspace (whichever admin key), another workspace does not count', async () => {
    const other = makeOrg(tables, 'Other');
    for (let i = 0; i < 39; i++) tables.cv_activity.push({ id: 1000 + i, action: i % 2 ? 'ai_key_add' : 'ai_key_add_refused', key_id: i % 3 ? K_ADMIN : uuid(), at: ago(HOUR) });
    tables.cv_activity.push({ id: 2000, action: 'ai_key_add', key_id: K_ADMIN, at: ago(25 * HOUR) });
    for (let i = 0; i < 50; i++) tables.cv_activity.push({ id: 3000 + i, org_id: other.id, action: 'ai_key_add', key_id: other.adminKey.id, at: ago(HOUR) });
    assert.equal(K.ADDS_PER_DAY, 40);
    assert.equal((await api(K_ADMIN, 'POST', '/api/ai-keys', { key: fake(1) })).status, 201, 'number 40');
    const r = await api(K_ADMIN, 'POST', '/api/ai-keys', { key: fake(2) });
    assert.deepEqual([r.status, r.json.error], [429, 'ai_key_cap']);
    assert.equal(tables.cv_ai_keys.length, 1);
  });

  test('test: asks Google again and stores the answer; ok forgets "Gemini off"; delete removes and logs', async () => {
    tables.cv_ai_keys.push(saved(1, { status: 'billing', status_at: ago(HOUR), status_note: 'Credits are used up (HTTP 402).' }), saved(2));
    tables.cv_settings.push({ k: 'review_state', v: { gemini: { ok: false, code: 'billing', at: new Date().toISOString() } } });
    const id = row(1).id;
    google = () => reply({}, 429);
    const q = await api(K_ADMIN, 'POST', `/api/ai-keys/${id}/test`, {});
    assert.deepEqual([q.status, q.json.key.status, q.json.key.status_note], [200, 'quota', 'Quota reached (HTTP 429).']);
    assert.equal(tables.cv_settings[0].v.gemini.ok, false, 'still off');
    google = () => { throw new Error('offline'); };
    assert.equal((await api(K_ADMIN, 'POST', `/api/ai-keys/${id}/test`, {})).status, 502);
    assert.equal(row(1).status, 'quota', 'a network failure changes nothing');
    google = () => reply({ candidates: [] });
    const ok = await api(K_ADMIN, 'POST', `/api/ai-keys/${id}/test`, {});
    assert.deepEqual([ok.json.key.status, ok.json.key.status_note, row(1).status], ['ok', null, 'ok']);
    assert.equal(tables.cv_settings[0].v.gemini, null);
    google = () => reply({}, 403);
    assert.equal((await api(K_ADMIN, 'POST', `/api/ai-keys/${id}/test`, {})).json.key.status, 'invalid');
    assert.equal((await api(K_ADMIN, 'POST', `/api/ai-keys/${uuid()}/test`, {})).status, 404);
    assert.equal((await api(K_ADMIN, 'POST', '/api/ai-keys/not-a-uuid/test', {})).status, 404);
    // delete
    const d = await api(K_ADMIN, 'DELETE', `/api/ai-keys/${id}`);
    assert.deepEqual([d.status, d.json], [200, { ok: true }]);
    assert.deepEqual(tables.cv_ai_keys.map((r) => r.label), ['Gemini 2']);
    assert.deepEqual(tables.cv_activity.filter((a) => a.action === 'ai_key_remove').map((a) => a.detail), ['Gemini 1 (…0001)']);
    assert.equal((await api(K_ADMIN, 'DELETE', `/api/ai-keys/${id}`)).status, 404);
    assert.deepEqual((await K.geminiPool()).map((k) => k.label), ['Gemini 2'], 'gone from the pool at once');
    // a cross-site POST is refused like every other route
    const x = await call(H.handleRequest, { method: 'POST', url: '/api/ai-keys', body: { key: fake(5) }, headers: { ...as(K_ADMIN), origin: 'https://evil.example' } });
    assert.deepEqual([x.status, x.json.error], [403, 'bad_origin']);
  });

  test('the plain key never appears in a response, an activity row, a console line or a stored row', async () => {
    const lines = [];
    const orig = { log: console.log, error: console.error, warn: console.warn };
    for (const k of Object.keys(orig)) console[k] = (...a) => lines.push(a.map(String).join(' '));
    const out = [];
    try {
      const keep = async (p) => { const r = await p; out.push(JSON.stringify(r.json), JSON.stringify(r.headers)); return r; };
      const a = await keep(api(K_ADMIN, 'POST', '/api/ai-keys', { key: fake(1), label: 'One' }));
      google = () => reply({ error: { message: `API key not valid: ${fake(2)}` } }, 400);
      await keep(api(K_ADMIN, 'POST', '/api/ai-keys', { key: fake(2) }));
      await keep(api(K_ADMIN, 'POST', '/api/ai-keys', { key: fake(1) })); // duplicate
      await keep(api(K_ADMIN, 'POST', `/api/ai-keys/${a.json.key.id}/test`, {}));
      await keep(api(K_ADMIN, 'GET', '/api/ai-keys'));
      // a real call that Google refuses with a text that names the key: the stored note is our own fixed text
      await assert.rejects(K.withGemini(async () => { throw gErr('http', 400, `Gemini HTTP 400: API key not valid ${fake(1)}`); }));
      const orig2 = db.update;
      db.update = async () => { throw new Error('db down'); }; // the "status not saved" console line
      await K.withGemini(async () => 1).catch(() => {});
      db.update = orig2;
      await keep(api(K_ADMIN, 'GET', '/api/review'));
      await keep(api(K_ADMIN, 'DELETE', `/api/ai-keys/${a.json.key.id}`));
    } finally { Object.assign(console, orig); }
    const all = [...out, ...lines, JSON.stringify(tables.cv_activity), JSON.stringify(tables.cv_ai_keys), JSON.stringify(tables.cv_settings)].join('\n');
    for (const n of [1, 2]) assert.ok(!all.includes(fake(n)), `key ${n} leaked`);
    assert.ok(out.length >= 14);
  });

  // 2026-12-11 security review
  test('a key echoed by Google is cut out of the error that travels on (stored on the review, shown to the page)', async () => {
    tables.cv_ai_keys.push(saved(1));
    for (const [code, status] of [['http', 500], ['http', 400], ['timeout', undefined]]) {
      row(1).status = 'ok';
      K.invalidateAiKeys();
      await assert.rejects(K.withGemini(async (key) => { throw gErr(code, status, `Gemini said: API key not valid ${key} (${key})`); }), (e) => {
        assert.ok(!e.message.includes(fake(1)), `${code} ${status}: key in the error text`);
        assert.ok(e.message.includes('[key]'));
        return true;
      });
    }
  });

  test('label: a piece of the key in the label is never kept (label + last4 would rebuild the key)', async () => {
    const r = await api(K_ADMIN, 'POST', '/api/ai-keys', { key: fake(1), label: `key: ${fake(1).slice(0, 23)}` });
    assert.deepEqual([r.status, r.json.key.label], [201, 'Gemini 1']);
    const all = JSON.stringify([tables.cv_ai_keys.map(({ enc, ...x }) => x), tables.cv_activity, r.json]);
    assert.ok(!all.includes(fake(1).slice(0, 10)));
    const ok = await api(K_ADMIN, 'POST', '/api/ai-keys', { key: fake(2), label: 'Backup key' });
    assert.equal(ok.json.key.label, 'Backup key');
  });

  test('add / test / preflight: a Google 5xx or a 400 that does not name the key is not the key\'s fault', async () => {
    for (const bad of [() => reply({ error: { message: 'internal' } }, 500), () => reply({}, 503), () => reply({ error: { message: 'User location is not supported for the API use.' } }, 400)]) {
      google = bad;
      assert.deepEqual([(await api(K_ADMIN, 'POST', '/api/ai-keys', { key: fake(1) })).status, tables.cv_ai_keys.length], [502, 0], 'nothing saved');
    }
    tables.cv_ai_keys.push(saved(1), saved(2, { status: 'quota', status_at: ago(2 * HOUR) }));
    K.invalidateAiKeys();
    google = () => reply({}, 500);
    assert.equal((await api(K_ADMIN, 'POST', `/api/ai-keys/${row(1).id}/test`, {})).status, 502);
    assert.equal((await K.probePool()).ok, true, 'an outage counts as usable, the real calls decide');
    google = () => reply({ error: { message: 'User location is not supported for the API use.' } }, 400);
    assert.equal((await K.probePool()).ok, true);
    assert.deepEqual([row(1).status, row(2).status], ['ok', 'quota'], 'no key marked invalid, none revived by an outage');
    google = () => reply({ error: { message: 'API key not valid. Please pass a valid API key.', status: 'INVALID_ARGUMENT' } }, 400);
    assert.equal((await api(K_ADMIN, 'POST', `/api/ai-keys/${row(1).id}/test`, {})).json.key.status, 'invalid');
  });
});

describe('review uses the pool', () => {
  hooks();
  const VIDEOS = Array.from({ length: 8 }, (_, i) => ({ id: 'vid0000000' + i, title: 'Video ' + i, views: 1000 * (i + 1), publishedAt: `2026-11-${String(1 + i * 3).padStart(2, '0')}` }));
  const fact = (v) => ({ id: v.id, title: v.title, access: 'frames+audio', voice: 'human', voice_evidence: 'breaths', on_camera: true, footage: { third_party: 10, ai_generated: 0 }, commentary: 'substantial',
    cold_open_seconds: 10, section_count: 5, duration_seconds: 600, sources_cited: 4, thesis: 'Claim about ' + v.id, thesis_specific: true, coupling: 'argument', narrative_arc: 'clear', shock_reliance: 'none',
    emotional_manipulation: 'none', title_delivered: 'yes', deceptive_imagery: false, ai_persona: false, sensitive_topic: false });
  const review = (over = {}) => ({ id: uuid(), ref: '@x', cid: 'UC' + '0'.repeat(22), title: 'Coffee Lab', team_id: null, status: 'running', by_key: K_ADMIN, channel: { id: 'UC' + '0'.repeat(22), title: 'Coffee Lab', description: 'We test claims.' },
    videos: VIDEOS, popular_count: 4, sample: VIDEOS.map((v) => ({ id: v.id, title: v.title })), created_at: new Date().toISOString(), updated_at: new Date().toISOString(), ...over });

  test('manual watch: the first key is out of credits, the video is watched with the second; all dead = the old error text', async () => {
    tables.cv_ai_keys.push(saved(1), saved(2));
    const rv = review();
    tables.cv_reviews.push(rv);
    google = (key) => (key === fake(1) ? reply({}, 402) : geminiText(JSON.stringify(fact(VIDEOS[0]))));
    const w = await api(K_ADMIN, 'POST', `/api/review/${rv.id}/watch`, { video: VIDEOS[0].id });
    assert.deepEqual([w.status, w.json.ok], [200, true]);
    assert.deepEqual(seen, [fake(1), fake(2)]);
    assert.equal(row(1).status, 'billing');
    assert.ok(tables.cv_review_facts.some((x) => x.ok && x.fact.id === VIDEOS[0].id), 'the fact sheet is stored'); // (the mock db appends on upsert)
    google = () => reply({}, 402);
    const w2 = await api(K_ADMIN, 'POST', `/api/review/${rv.id}/watch`, { video: VIDEOS[1].id });
    assert.deepEqual([w2.status, w2.json.ok], [200, false]);
    assert.match(w2.json.error, /Gemini credits are used up/);
    assert.equal(row(2).status, 'billing');
    // nothing usable left: no call to Google at all
    seen.length = 0;
    const w3 = await api(K_ADMIN, 'POST', `/api/review/${rv.id}/watch`, { video: VIDEOS[2].id });
    assert.equal(w3.json.ok, false);
    assert.equal(seen.length, 0);
  });

  test('manual start and finish: no key anywhere = 503; finish runs compare and thumbnails through the pool', async () => {
    const rv = review();
    tables.cv_reviews.push(rv);
    tables.cv_review_facts.push(...VIDEOS.slice(0, 6).map((v) => ({ review_id: rv.id, vid: v.id, fact: fact(v), ok: true })));
    const none = await api(K_ADMIN, 'POST', `/api/review/${rv.id}/finish`, {});
    assert.deepEqual([none.status, none.json.error], [503, 'gemini_missing']);
    assert.deepEqual([(await api(K_ADMIN, 'POST', '/api/review/start', { channel: '@x' })).json.error, tables.cv_reviews.length], ['gemini_missing', 1]);
    tables.cv_ai_keys.push(saved(1), saved(2));
    K.invalidateAiKeys();
    google = (key) => (key === fake(1) ? reply({}, 429) : geminiText('{"summary":"fine"}'));
    const f = await api(K_ADMIN, 'POST', `/api/review/${rv.id}/finish`, {});
    assert.deepEqual([f.status, f.json.ok], [200, true]);
    assert.ok(seen.includes(fake(2)), 'compare ran on the second key');
    assert.equal(row(1).status, 'quota');
    assert.equal(tables.cv_reviews[0].status, 'done');
    // start: all keys dead -> stopped before any work, with how many keys and why
    google = () => reply({}, 402);
    row(1).status = 'ok';
    K.invalidateAiKeys();
    const s = await api(K_ADMIN, 'POST', '/api/review/start', { channel: '@somebody' });
    assert.deepEqual([s.status, s.json.error], [402, 'gemini_billing']);
    assert.match(s.json.message, /none of the 2 Gemini keys works right now \(2 out of credits\)/);
    assert.equal(tables.cv_reviews.length, 1, 'the held place is given back');
  });

  test('auto runner: each of the 8 videos goes through the pool on its own; a dead key hands over, the review finishes', async () => {
    tables.cv_ai_keys.push(saved(1), saved(2), saved(3));
    const ch = { id: uuid(), title: 'Coffee Lab', url: 'https://www.youtube.com/@coffeelab', yt_id: 'UC' + '0'.repeat(22), avatar: '', team_id: TEAM_A, status: 'monetized', subs: 5000, archived_at: null, wasted_at: null };
    tables.cv_channels.push(ch);
    const by = {}, got = { compare: null, thumbs: null };
    const r = await R.runAutoReview({ deps: {
      gather: async () => ({ channel: { id: ch.yt_id, title: ch.title, description: 'We test claims.' }, popularCount: 4, videos: VIDEOS }),
      watch: async ({ key, video, timeoutMs, attempts }) => {
        assert.ok(timeoutMs > 20000 && attempts === 1);
        if (key === fake(1)) throw gErr('billing', 402);
        by[key] = (by[key] || 0) + 1;
        return fact(video);
      },
      compare: async ({ key }) => { got.compare = key; return {}; },
      thumbs: async ({ key }) => { got.thumbs = key; return {}; },
    } });
    assert.equal(r.state, 'done', r.detail);
    assert.equal(seen.length, 1, 'the preflight asked one key');
    assert.equal(by[fake(2)] + by[fake(3)], 8);
    assert.ok(by[fake(2)] >= 2 && by[fake(3)] >= 2, 'spread over the two good keys');
    assert.equal(row(1).status, 'billing');
    assert.ok([fake(2), fake(3)].includes(got.compare) && [fake(2), fake(3)].includes(got.thumbs));
    assert.equal(tables.cv_review_facts.filter((x) => x.ok).length, 8);
    assert.ok(!JSON.stringify([tables.cv_reviews, tables.cv_review_facts]).includes('FAKE-TEST-KEY'));
  });

  test('auto runner + dashboard: every key dead -> paused with the count; a timeout on every video burns no key', async () => {
    tables.cv_ai_keys.push(saved(1), saved(2));
    const ch = { id: uuid(), title: 'Coffee Lab', url: 'https://www.youtube.com/@coffeelab', yt_id: 'UC' + '0'.repeat(22), avatar: '', team_id: TEAM_A, status: 'monetized', subs: 5000, archived_at: null, wasted_at: null };
    tables.cv_channels.push(ch);
    const gather = async () => ({ channel: { id: ch.yt_id, title: ch.title }, popularCount: 4, videos: VIDEOS });
    // 1. an outage: 8 timeouts, both keys stay ok, nothing is "paused"
    const t = await R.runAutoReview({ deps: { gather, watch: async () => { throw gErr('timeout'); } } });
    assert.equal(t.state, 'waiting');
    assert.deepEqual([row(1).status, row(2).status], ['ok', 'ok']);
    assert.deepEqual((await api(K_ADMIN, 'GET', '/api/review')).json.gemini, { ok: true, reason: '' });
    // 2. the credits run out during the watch step: both keys marked, the state is remembered with the reason
    tables.cv_reviews[0].updated_at = ago(HOUR);
    const d = await R.runAutoReview({ now: Date.now(), deps: { gather, watch: async () => { throw gErr('billing', 402); } } });
    assert.equal(d.state, 'waiting');
    assert.deepEqual([row(1).status, row(2).status], ['billing', 'billing']);
    const st = tables.cv_settings.find((s) => s.k === 'review_state').v.gemini;
    assert.deepEqual([st.ok, st.code, st.reason], [false, 'billing', 'none of the 2 Gemini keys works right now (2 out of credits)']);
    // 3. the next run stops at the preflight, without a call (no key is due for a retry yet)
    seen.length = 0;
    const p = await R.runAutoReview({ deps: { gather } });
    assert.deepEqual(p, { state: 'paused', detail: 'auto reviews paused: none of the 2 Gemini keys works right now (2 out of credits)' });
    assert.equal(seen.length, 0);
    const dash = (await api(K_ADMIN, 'GET', '/api/review')).json;
    assert.deepEqual(dash.gemini, { ok: false, reason: 'Auto reviews are paused: none of the 2 Gemini keys works right now (2 out of credits).' });
    assert.equal(dash.stats.next.state, 'paused');
    // 4. the owner adds a working key in Settings: on again at once
    google = () => reply({ candidates: [] });
    assert.equal((await api(K_ADMIN, 'POST', '/api/ai-keys', { key: fake(3) })).status, 201);
    assert.deepEqual((await api(K_ADMIN, 'GET', '/api/review')).json.gemini, { ok: true, reason: '' });
  });
});

/* ---------- per workspace: each workspace has its own keys, pool and cache ---------- */

describe('ai keys: one pool per workspace', () => {
  hooks();
  let A, B;
  beforeEach(() => { A = makeOrg(tables, 'Alpha'); B = makeOrg(tables, 'Bravo'); });
  /** A saved Gemini key of `org`, sealed with that workspace's key like the server does. */
  const keyOf = (org, n, over = {}) => ({ id: uuid(), org_id: org.id, provider: 'gemini', label: `${org.org.name} key ${n}`, enc: org.run(() => encrypt({ k: fake(n) })), last4: fake(n).slice(-4), status: 'ok', status_at: null, status_note: null, used_at: null, uses: 0, created_at: ago((100 - n) * HOUR), ...over });
  const apiAs = (org, method, url, body) => call(H.handleRequest, { method, url, body, headers: org.headers });
  const keysOf = (pool) => pool.map((k) => k.key);

  test('warm cache: Alpha asks first, Bravo gets only its own keys (pool, real calls, Claude key, status)', async () => {
    const claudeA = { ...keyOf(A, 4), provider: 'anthropic', label: 'Alpha claude', enc: A.run(() => encrypt({ k: cfake(4) })) };
    tables.cv_ai_keys.push(keyOf(A, 1), keyOf(A, 2), keyOf(B, 3), claudeA);
    assert.deepEqual(keysOf(await A.run(() => K.geminiPool())), [fake(1), fake(2)]);
    assert.deepEqual(keysOf(await B.run(() => K.geminiPool())), [fake(3)], "Alpha's pool is warm in this process");
    assert.deepEqual(keysOf(await A.run(() => K.geminiPool())), [fake(1), fake(2)]);
    // a real call as Bravo: its one key is refused -> exhausted. Alpha's working keys are never tried.
    const used = [];
    await assert.rejects(B.run(() => K.withGemini(async (key) => { used.push(key); throw gErr('billing', 402); })), (e) => e.exhausted === true && e.dead.code === 'billing');
    assert.deepEqual(used, [fake(3)]);
    assert.deepEqual(tables.cv_ai_keys.filter((r) => r.org_id === A.id).map((r) => r.status), ['ok', 'ok', 'ok'], "Alpha's rows are untouched");
    assert.equal(await A.run(() => K.withGemini(async (key) => key)), fake(1));
    assert.deepEqual(await B.run(() => K.probePool()), { ok: false, code: 'billing' });
    assert.equal(seen.length, 0, 'Bravo has nothing usable: no call, and never one with a key of Alpha');
    // Claude
    assert.equal(await A.run(() => K.anthropicKey()), cfake(4));
    assert.equal(await B.run(() => K.anthropicKey()), null);
    assert.equal(await A.run(() => K.anthropicKey()), cfake(4));
    // status
    assert.deepEqual(await B.run(() => K.geminiStatus()), { provider: 'gemini', ok: false, code: 'billing', reason: 'Gemini credits are used up', keys: 1, live: 0 });
    assert.deepEqual([(await A.run(() => K.geminiStatus())).keys, (await A.run(() => K.anthropicStatus())).live, (await B.run(() => K.anthropicStatus())).code], [2, 1, 'missing']);
    // the default test workspace has none of them
    assert.deepEqual(await K.geminiPool(), []);
    // both at the same moment
    const [a, b] = await Promise.all([
      A.run(() => K.withGemini(async (key) => { await tick(); return key; })),
      B.run(() => K.withGemini(async (key) => key).catch((e) => e.code)),
    ]);
    assert.ok([fake(1), fake(2)].includes(a));
    assert.equal(b, 'billing', 'Bravo: "No usable Gemini key", not a key of Alpha');
  });

  test('no workspace context, or system mode: there is no pool (TenantError), nothing is read or stored', async () => {
    tables.cv_ai_keys.push(keyOf(A, 1));
    const { runDetached } = await import('../lib/tenant.js');
    const tenant = { name: 'TenantError' };
    for (const fn of [() => K.geminiPool(), () => K.anthropicKey(), () => K.withGemini(async () => 1), () => K.withClaude(async () => 1), () => K.poolState(), () => K.geminiStatus(), () => K.probePool(),
      () => K.addAiKey({ key: fake(9) }), () => K.testAiKey(tables.cv_ai_keys[0].id), () => K.removeAiKey(tables.cv_ai_keys[0].id), () => K.listAiKeys('gemini', { admin: true })]) {
      await assert.rejects(async () => asSystem(fn), tenant);
      await assert.rejects(async () => runDetached(fn), tenant);
    }
    assert.equal(tables.cv_ai_keys.length, 1);
    assert.equal(seen.length, 0);
  });

  test('a key row copied into another workspace cannot be opened there; a foreign row handed back by the database is dropped', async () => {
    const a = keyOf(A, 1);
    const stolen = { ...a, id: uuid(), org_id: B.id, label: 'copied' };
    tables.cv_ai_keys.push(a, stolen);
    assert.deepEqual(await B.run(() => K.geminiPool()), [], 'the blob is bound to Alpha (AES-GCM additional data)');
    const t = await apiAs(B, 'POST', `/api/ai-keys/${stolen.id}/test`, {});
    assert.deepEqual([t.status, t.json.key.status], [200, 'invalid']);
    assert.match(t.json.message, /can not be read/);
    assert.equal(seen.length, 0, 'never sent anywhere');
    // row-level security broken on purpose: the database answers Bravo with every row
    tables.cv_ai_keys.push(keyOf(B, 2));
    dropOrgCache('ai-keys');
    const real = db.select;
    db.select = async (name, q) => (name === 'cv_ai_keys' ? tables.cv_ai_keys.map((r) => ({ ...r })) : real(name, q));
    try {
      assert.deepEqual(keysOf(await B.run(() => K.geminiPool())), [fake(2)]);
    } finally { db.select = real; }
  });

  test('HTTP: Bravo cannot list, test or remove Alpha\'s keys; the same key may be saved in both workspaces', async () => {
    const a1 = keyOf(A, 1, { label: 'ALPHA main' });
    tables.cv_ai_keys.push(a1, keyOf(B, 2, { label: 'BRAVO main' }));
    const la = await apiAs(A, 'GET', '/api/ai-keys');
    assert.deepEqual(la.json.keys.map((k) => k.label), ['ALPHA main']);
    assert.ok(JSON.stringify((await apiAs(A, 'GET', '/api/integrations')).json).includes('ALPHA main'));
    await A.run(() => K.geminiPool()); // warm
    const lb = await apiAs(B, 'GET', '/api/ai-keys?provider=all');
    assert.deepEqual(lb.json.keys.map((k) => k.label), ['BRAVO main']);
    const sb = JSON.stringify((await apiAs(B, 'GET', '/api/integrations')).json);
    assert.ok(!sb.includes('ALPHA') && !sb.includes(a1.id) && !sb.includes('"0001"') && sb.includes('BRAVO main'));
    const t = await apiAs(B, 'POST', `/api/ai-keys/${a1.id}/test`, {});
    assert.deepEqual([t.status, t.json.error], [404, 'not_found']);
    assert.equal(seen.length, 0, "Alpha's key was not sent to Google for Bravo");
    const d = await apiAs(B, 'DELETE', `/api/ai-keys/${a1.id}`);
    assert.deepEqual([d.status, d.json.error], [404, 'not_found']);
    assert.deepEqual([a1.status, a1.status_at, tables.cv_ai_keys.includes(a1)], ['ok', null, true]);
    // the same key string in both: no "duplicate" answer that would tell Bravo what Alpha has
    const addB = await apiAs(B, 'POST', '/api/ai-keys', { key: fake(1), label: 'same key' });
    assert.equal(addB.status, 201);
    const mine = tables.cv_ai_keys.find((r) => r.id === addB.json.key.id);
    assert.equal(mine.org_id, B.id);
    assert.notEqual(mine.enc, a1.enc);
    assert.equal(tables.cv_activity.filter((x) => x.action === 'ai_key_add').at(-1).org_id, B.id);
    const dupA = await apiAs(A, 'POST', '/api/ai-keys', { key: fake(1) });
    assert.deepEqual([dupA.status, dupA.json.error], [409, 'duplicate_key']);
    assert.deepEqual(keysOf(await B.run(() => K.geminiPool())), [fake(2), fake(1)]);
    assert.deepEqual(keysOf(await A.run(() => K.geminiPool())), [fake(1)]);
    // Bravo removes its own copy: Alpha's stays
    assert.equal((await apiAs(B, 'DELETE', `/api/ai-keys/${mine.id}`)).status, 200);
    assert.ok(tables.cv_ai_keys.includes(a1));
    assert.deepEqual(keysOf(await A.run(() => K.geminiPool())), [fake(1)]);
  });

  test('limits: the cap is the workspace\'s own (cv_orgs.limits.aiKeys); Gemini and Claude keys count together', async () => {
    const S = makeOrg(tables, 'Small', { limits: { aiKeys: 3 } });
    for (const n of [1, 2]) assert.equal((await apiAs(S, 'POST', '/api/ai-keys', { key: fake(n) })).status, 201);
    assert.equal((await apiAs(S, 'POST', '/api/ai-keys', { provider: 'claude', key: cfake(1) })).status, 201);
    seen.length = 0; seenClaude.length = 0;
    for (const body of [{ key: fake(3) }, { provider: 'claude', key: cfake(2) }]) {
      const over = await apiAs(S, 'POST', '/api/ai-keys', body);
      assert.deepEqual([over.status, over.json], [409, { error: 'limit_reached', limit: 'aiKeys', max: 3 }]);
    }
    assert.equal(seen.length + seenClaude.length, 0, 'over the cap: not tested, not stored');
    const list = (await apiAs(S, 'GET', '/api/ai-keys')).json;
    assert.deepEqual([list.max, list.used, list.keys.length], [3, 3, 2]);
    const sum = (await apiAs(S, 'GET', '/api/integrations')).json;
    assert.deepEqual([sum.aiKeys, sum.gemini.max, sum.gemini.keys.length, sum.claude.max, sum.claude.keys.length], [{ used: 3, max: 3 }, 3, 2, 3, 1]);
    // one removed: one fits again
    assert.equal((await apiAs(S, 'DELETE', `/api/ai-keys/${sum.gemini.keys[0].id}`)).status, 200);
    assert.equal((await apiAs(S, 'POST', '/api/ai-keys', { provider: 'claude', key: cfake(2) })).status, 201);
    assert.equal(tables.cv_ai_keys.filter((r) => r.org_id === S.id).length, 3);
    // another workspace is not affected by Small's keys or cap
    for (const n of [1, 2, 3]) assert.equal((await apiAs(A, 'POST', '/api/ai-keys', { key: fake(n) })).status, 201);
    assert.equal((await apiAs(A, 'GET', '/api/ai-keys')).json.max, 10);
  });
});

/* ---------- Claude keys (provider 'anthropic') and the test call ---------- */

describe('claude keys and the key test', () => {
  hooks();
  const csaved = (n, over = {}) => ({ id: uuid(), provider: 'anthropic', label: `Claude ${n}`, enc: encrypt({ k: cfake(n) }), last4: cfake(n).slice(-4), status: 'ok', status_at: null, status_note: null, used_at: null, uses: 0, created_at: ago((100 - n) * HOUR), ...over });
  const crow = (n) => tables.cv_ai_keys.find((r) => r.label === `Claude ${n}`);
  const aErr = (type, message, status) => reply({ type: 'error', error: { type, message } }, status);

  test('add: ONE 1-token call on the cheapest model, stored encrypted, listed by provider', async () => {
    tables.cv_settings.push({ k: 'review_state', v: { gemini: { ok: false, code: 'billing' } } });
    const r = await api(K_ADMIN, 'POST', '/api/ai-keys', { provider: 'claude', key: `  ${cfake(1)} `, label: 'Main' });
    assert.equal(r.status, 201);
    assert.deepEqual([r.json.key.provider, r.json.key.label, r.json.key.last4, r.json.key.status], ['anthropic', 'Main', '0001', 'ok']);
    assert.match(r.json.message, /Anthropic accepted this key/);
    assert.equal(seenClaude.length, 1);
    assert.equal(seen.length, 0, 'not sent to Google');
    const { key, opts } = seenClaude[0];
    assert.equal(key, cfake(1));
    const body = JSON.parse(opts.body);
    assert.deepEqual([body.model, body.max_tokens, body.messages.length], ['claude-haiku-5-5', 1, 1]);
    assert.ok(opts.headers['anthropic-version'] && opts.signal instanceof AbortSignal && opts.method === 'POST');
    const stored = tables.cv_ai_keys[0];
    assert.match(stored.enc, /^v2:/);
    assert.ok(!JSON.stringify(stored).includes(cfake(1)));
    assert.equal(tables.cv_settings[0].v.gemini.ok, false, 'a Claude key says nothing about "Gemini off"');
    const two = await api(K_ADMIN, 'POST', '/api/ai-keys', { provider: 'anthropic', key: cfake(2) });
    assert.deepEqual([two.status, two.json.key.label], [201, 'Claude 2']);
    google = () => reply({ candidates: [] });
    assert.equal((await api(K_ADMIN, 'POST', '/api/ai-keys', { key: fake(1) })).json.key.label, 'Gemini 1');
    const labels = async (q) => (await api(K_ADMIN, 'GET', `/api/ai-keys${q}`)).json.keys.map((k) => k.label);
    assert.deepEqual(await labels(''), ['Gemini 1']);
    assert.deepEqual(await labels('?provider=gemini'), ['Gemini 1']);
    assert.deepEqual(await labels('?provider=claude'), ['Main', 'Claude 2']);
    assert.deepEqual(await labels('?provider=anthropic'), ['Main', 'Claude 2']);
    assert.deepEqual(await labels('?provider=all'), ['Gemini 1', 'Main', 'Claude 2']);
    for (const r2 of [await api(K_ADMIN, 'GET', '/api/ai-keys?provider=openai'), await api(K_ADMIN, 'POST', '/api/ai-keys', { provider: 'openai', key: cfake(3) })]) assert.deepEqual([r2.status, r2.json.error], [400, 'bad_provider']);
    // the pools stay apart
    assert.deepEqual((await K.geminiPool()).map((k) => k.key), [fake(1)]);
    assert.deepEqual([await K.anthropicKey(), await K.anthropicKey()], [cfake(1), cfake(2)], 'the first working key; calls spread over the working keys');
    assert.deepEqual(tables.cv_activity.filter((a) => a.action === 'ai_key_add').map((a) => a.detail), ['Main (…0001): ok', 'Claude 2 (…0002): ok', 'Gemini 1 (…0001): ok']);
  });

  test('format: length and characters are checked before anything is sent or stored; the key is never echoed', async () => {
    const tries = [
      ['gemini', cfake(1), 'wrong_provider'], ['gemini', 'short', 'bad_key'], ['gemini', `${fake(1)} ${fake(2)}`, 'bad_key'], ['gemini', `${fake(1)}/../x`, 'bad_key'], ['gemini', `${fake(1)}\r\nX-Evil: 1`, 'bad_key'],
      ['gemini', 'x'.repeat(201), 'bad_key'], ['gemini', { k: fake(1) }, 'bad_key'], ['gemini', [fake(1)], 'bad_key'], ['gemini', '', 'bad_key'],
      ['claude', 'sk-ant-short', 'bad_key'], ['claude', `sk-ant-${'x'.repeat(301)}`, 'bad_key'], ['claude', `sk-ant-has a space-${'x'.repeat(30)}`, 'bad_key'], ['claude', `${cfake(1)}\nX-Evil: 1`, 'bad_key'],
      ['claude', fake(1), 'bad_key'], ['claude', `AIza${'x'.repeat(35)}`, 'wrong_provider'], ['claude', `sk-ant-admin01-${'x'.repeat(40)}`, 'bad_key'], ['claude', 12345, 'bad_key'], ['claude', null, 'bad_key'],
    ];
    for (const [provider, key, error] of tries) {
      const r = await api(K_ADMIN, 'POST', '/api/ai-keys', { provider, key });
      assert.deepEqual([r.status, r.json.error], [400, error], `${provider} ${JSON.stringify(key).slice(0, 24)}`);
      assert.ok(r.json.message.length > 10);
      if (typeof key === 'string' && key.length > 8) assert.ok(!JSON.stringify(r.json).includes(key.slice(0, 20)), 'the answer repeats the key');
    }
    assert.match((await api(K_ADMIN, 'POST', '/api/ai-keys', { provider: 'claude', key: `sk-ant-admin01-${'x'.repeat(40)}` })).json.message, /Admin key/);
    assert.equal(seen.length + seenClaude.length, 0, 'a malformed key is never sent to a provider');
    assert.equal(tables.cv_ai_keys.length, 0);
    assert.equal(tables.cv_activity.length, 0);
  });

  test('status mapping: the test call -> ok | billing | quota | invalid with a human sentence; an outage changes nothing', async () => {
    const timeout = () => { throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }); };
    const offline = () => { throw new TypeError('fetch failed'); };
    const cases = {
      gemini: [
        [() => reply({ candidates: [] }), 'ok'], [() => reply({}, 402), 'billing'], [() => reply({}, 429), 'quota'], [() => reply({}, 401), 'invalid'], [() => reply({}, 403), 'invalid'],
        [() => reply({ error: { message: 'API key not valid. Please pass a valid API key.', status: 'INVALID_ARGUMENT' } }, 400), 'invalid'],
        [() => reply({ error: { message: 'User location is not supported for the API use.' } }, 400), null], [() => reply({}, 500), null], [() => reply({}, 503), null], [offline, null], [timeout, null],
      ],
      anthropic: [
        [() => reply({ content: [], stop_reason: 'max_tokens' }), 'ok'], [() => aErr('authentication_error', 'invalid x-api-key', 401), 'invalid'], [() => aErr('permission_error', 'Your API key does not have permission', 403), 'invalid'],
        [() => aErr('billing_error', 'Billing problem', 402), 'billing'], [() => aErr('invalid_request_error', 'Your credit balance is too low to access the Anthropic API.', 400), 'billing'],
        [() => aErr('rate_limit_error', 'Too many requests', 429), 'quota'], [() => aErr('not_found_error', 'model: claude-haiku-5-5', 404), 'ok'],
        [() => aErr('invalid_request_error', 'max_tokens: field required', 400), null], [() => aErr('api_error', 'Internal', 500), null], [() => aErr('overloaded_error', 'Overloaded', 529), null], [offline, null], [timeout, null],
      ],
    };
    tables.cv_ai_keys.push(saved(1), csaved(1));
    for (const [provider, list] of Object.entries(cases)) {
      const r0 = provider === 'gemini' ? row(1) : crow(1);
      for (const [answer, want] of list) {
        Object.assign(r0, { status: 'quota', status_note: 'before', status_at: ago(HOUR) });
        seen.length = 0; seenClaude.length = 0;
        if (provider === 'gemini') google = answer; else anthropic = answer;
        const t = await api(K_ADMIN, 'POST', `/api/ai-keys/${r0.id}/test`, {});
        const where = `${provider} -> ${want}`;
        assert.deepEqual([seen.length, seenClaude.length], provider === 'gemini' ? [1, 0] : [0, 1], `${where}: exactly one call, to the right provider`);
        if (want === null) {
          assert.deepEqual([t.status, t.json.error], [502, 'provider_unreachable'], where);
          assert.match(t.json.message, provider === 'gemini' ? /reach Google/ : /reach Anthropic/);
          assert.deepEqual([r0.status, r0.status_note], ['quota', 'before'], `${where}: the stored status stays`);
          continue;
        }
        assert.deepEqual([t.status, t.json.key.status, r0.status], [200, want, want], where);
        assert.equal(t.json.message, K.statusMessage(provider, want));
        assert.ok(t.json.message.length > 30 && /^[A-Z]/.test(t.json.message), 'a sentence for a person');
        assert.equal(Boolean(t.json.key.status_note), want !== 'ok', 'a short note on the row for every status but ok');
        assert.ok(!('enc' in t.json.key) && !JSON.stringify(t.json).includes(provider === 'gemini' ? fake(1) : cfake(1)));
      }
    }
    assert.ok(tables.cv_activity.filter((a) => a.action === 'ai_key_test').length >= 13);
    // adding: billing / quota keys are saved with that status, a refused one is not saved
    anthropic = () => aErr('rate_limit_error', 'x', 429);
    assert.equal((await api(K_ADMIN, 'POST', '/api/ai-keys', { provider: 'claude', key: cfake(2) })).json.key.status, 'quota');
    anthropic = (key) => aErr('authentication_error', `invalid x-api-key ${key}`, 401);
    const bad = await api(K_ADMIN, 'POST', '/api/ai-keys', { provider: 'claude', key: cfake(3) });
    assert.deepEqual([bad.status, bad.json.error, bad.json.message], [400, 'key_refused', 'Anthropic refused this key.']);
    assert.ok(!tables.cv_ai_keys.some((r) => r.last4 === '0003'));
    assert.ok(!JSON.stringify([bad.json, tables.cv_activity]).includes(cfake(3)));
  });

  test('the test call has a 10 s limit; a provider that never answers counts as unreachable, not as a bad key', async () => {
    assert.equal(K.PROBE_MS, 10000);
    const asked = [];
    const realTimeout = AbortSignal.timeout;
    AbortSignal.timeout = (ms) => { asked.push(ms); return realTimeout.call(AbortSignal, ms); };
    try {
      tables.cv_ai_keys.push(saved(1), csaved(1));
      await api(K_ADMIN, 'POST', '/api/ai-keys', { key: fake(2) });
      await api(K_ADMIN, 'POST', '/api/ai-keys', { provider: 'claude', key: cfake(2) });
      await api(K_ADMIN, 'POST', `/api/ai-keys/${row(1).id}/test`, {});
      await api(K_ADMIN, 'POST', `/api/ai-keys/${crow(1).id}/test`, {});
    } finally { AbortSignal.timeout = realTimeout; }
    assert.deepEqual(asked, [10000, 10000, 10000, 10000]);
    const hang = (key, url, opts) => new Promise((_, rej) => opts.signal.addEventListener('abort', () => rej(opts.signal.reason)));
    google = hang; anthropic = hang;
    const t0 = Date.now();
    assert.deepEqual(await K.probeKey(fake(1), { timeoutMs: 40 }), { ok: true, unsure: true });
    assert.deepEqual(await K.probeKey(cfake(1), { provider: 'anthropic', timeoutMs: 40 }), { ok: true, unsure: true });
    assert.ok(Date.now() - t0 < 3000);
  });

  test('tests are capped per workspace and day; a team key can do none of it', async () => {
    tables.cv_ai_keys.push(csaved(1));
    for (let i = 0; i < K.TESTS_PER_DAY; i++) tables.cv_activity.push({ id: 5000 + i, action: 'ai_key_test', key_id: K_ADMIN, at: ago(HOUR) });
    const r = await api(K_ADMIN, 'POST', `/api/ai-keys/${crow(1).id}/test`, {});
    assert.deepEqual([r.status, r.json.error], [429, 'ai_key_test_cap']);
    for (const [m, u, b] of [['GET', '/api/ai-keys?provider=claude'], ['POST', '/api/ai-keys', { provider: 'claude', key: cfake(2) }], ['POST', `/api/ai-keys/${crow(1).id}/test`, {}], ['DELETE', `/api/ai-keys/${crow(1).id}`]]) {
      const t = await api(K_TEAM, m, u, b);
      assert.deepEqual([t.status, t.json.error], [403, 'admin_only'], `${m} ${u}`);
    }
    assert.equal(seenClaude.length, 0);
    assert.equal(tables.cv_ai_keys.length, 1);
  });

  test('withClaude: a refused key is marked and the next one is used; anthropicKey skips dead keys; errors are scrubbed', async () => {
    tables.cv_ai_keys.push(csaved(1), csaved(2), csaved(3, { status: 'invalid' }), csaved(4, { status: 'billing', status_at: ago(HOUR) }));
    const tried = [];
    const out = await K.withClaude(async (key) => { tried.push(key); if (key === cfake(1)) throw Object.assign(new Error('401 authentication_error'), { status: 401 }); return 'done'; });
    assert.equal(out, 'done');
    assert.deepEqual(tried, [cfake(1), cfake(2)]);
    await tick();
    assert.deepEqual([crow(1).status, crow(1).status_note, crow(2).status, crow(2).uses], ['invalid', 'Anthropic refused this key.', 'ok', 1]);
    assert.equal(await K.anthropicKey(), cfake(2));
    assert.deepEqual(await K.anthropicStatus(), { provider: 'anthropic', ok: true, code: null, reason: null, keys: 4, live: 1 });
    const f = (status, message = '') => K.claudeFault(Object.assign(new Error(message), { status }));
    assert.deepEqual([f(401), f(403), f(402), f(429), f(400, 'Your credit balance is too low'), f(400, 'messages: required'), f(500), f(529), K.claudeFault(new Error('x')), K.claudeFault(null)],
      ['invalid', 'invalid', 'billing', 'quota', 'billing', null, null, null, null, null]);
    await assert.rejects(K.withClaude(async (key) => { throw Object.assign(new Error(`upstream said ${key}`), { status: 500 }); }), (e) => !e.message.includes(cfake(2)) && e.message.includes('[key]') && !e.exhausted);
    // every key dead
    await assert.rejects(K.withClaude(async () => { throw Object.assign(new Error('rate'), { status: 429 }); }), (e) => e.exhausted === true && /none of the 4 Claude keys works right now/.test(e.dead.reason));
    assert.equal(await K.anthropicKey(), null);
  });
});
