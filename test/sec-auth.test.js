// Security audit 2026-12-09, areas auth / authz / abuse (+ the two high findings).
import { describe, test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { setTestEnv, mockDb, call } from './helpers.js';

setTestEnv();
const { db } = await import('../lib/db.js');
const auth = await import('../lib/auth.js');
const { encrypt, decrypt } = await import('../lib/crypto.js');
const H = await import('../lib/handler.js');
const { handleRequest, invalidateSettings, readBody, mergeSecrets, REVEAL_LIMIT } = H;
const G = await import('../lib/gmails.js');
const T = await import('../lib/totp.js');
const RG = await import('../lib/review-gemini.js');
const RS = await import('../lib/research.js');
const K = await import('../lib/ai-keys.js');

const TEAM_A = 'aaaaaaaa-0000-4000-8000-0000000000a1';
const TEAM_B = 'bbbbbbbb-0000-4000-8000-0000000000b2';
const K_A = 'dddddddd-0000-4000-8000-0000000000a1'; // team A: everything
const K_B = 'dddddddd-0000-4000-8000-0000000000b1'; // team B: everything
const K_EDIT = 'dddddddd-0000-4000-8000-0000000000a2'; // team A: edit only
const K_ADMIN = 'dddddddd-0000-4000-8000-0000000000ad';
const K_ODD = 'dddddddd-0000-4000-8000-0000000000ee'; // role 'owner' (unknown)
const CH = 'cccccccc-0000-4000-8000-0000000000aa';
const CH2 = 'cccccccc-0000-4000-8000-0000000000ab';
const TOTP = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
const ALL = { reveal: true, copy2fa: true, edit: true, add: true };

let tables;
const uuid = () => crypto.randomUUID();
const iso = (msAgo = 0) => new Date(Date.now() - msAgo).toISOString();

function gmailRow(over = {}) {
  const blob = { password: 'gmail-pw', totp_secret: TOTP, backup_codes: [{ code: '1111 2222', used: false }], recovery_email: '', recovery_phone: '', ...(over.blob || {}) };
  const { blob: _b, ...rest } = over;
  return {
    id: uuid(), email: 'pool@gmail.com', email_hint: 'p****@gmail.com', status: 'in_use', team_id: TEAM_A, channel_id: null,
    secrets: encrypt(blob), orig_hashes: G.secretFingerprints(blob), notes: '', created_at: iso(), ...rest,
  };
}
const chan = (over = {}) => ({ id: CH, team_id: TEAM_A, title: 'Chan', status: 'active', secrets: null, gmail_id: null, gmail_lc: null, archived_at: null, ...over });

function seed(extra = {}) {
  auth.invalidateKey();
  auth.invalidateSession();
  invalidateSettings();
  tables = mockDb(db, {
    cv_settings: [{ k: 'security', v: { askKeyBeforeReveal: false, maxWrongTries: 7 } }],
    cv_teams: [{ id: TEAM_A, name: 'A' }, { id: TEAM_B, name: 'B' }],
    cv_keys: [
      { id: K_A, name: 'team a', role: 'team', team_id: TEAM_A, key_hash: 'x1', perms: ALL },
      { id: K_B, name: 'team b', role: 'team', team_id: TEAM_B, key_hash: 'x2', perms: ALL },
      { id: K_EDIT, name: 'a edit', role: 'team', team_id: TEAM_A, key_hash: 'x3', perms: { edit: true } },
      { id: K_ADMIN, name: 'admin', role: 'admin', team_id: null, key_hash: 'x4', perms: {} },
      { id: K_ODD, name: 'odd', role: 'owner', team_id: TEAM_A, key_hash: 'x5', perms: ALL },
    ],
    cv_channels: [], cv_stats: [], cv_alerts: [], cv_sessions: [], cv_activity: [], cv_gmails: [], cv_gmail_history: [],
    cv_gmail_requests: [], cv_channel_secret_history: [],
    ...extra,
  });
}
function as(keyId) {
  const sid = uuid();
  const exp = Math.floor(Date.now() / 1000) + 3600;
  tables.cv_sessions.push({ id: sid, key_id: keyId, expires_at: new Date(exp * 1000).toISOString(), revoked_at: null });
  return { cookie: `cv_s=${auth.signCookie(sid, exp)}`, sid };
}
const api = (h, method, url, body) => call(handleRequest, { method, url, body, headers: { cookie: h.cookie } });
const gm = (id) => tables.cv_gmails.find((g) => g.id === id);

describe('HIGH: a moved channel takes its linked Gmail along', () => {
  let g;
  beforeEach(() => {
    g = gmailRow({ channel_id: CH });
    seed({ cv_channels: [chan({ gmail_id: g.id })], cv_gmails: [g] });
  });

  test('PATCH team_id moves the Gmail; the old team loses list, reveal and 2FA', async () => {
    const a = as(K_A);
    assert.equal((await api(a, 'POST', `/api/gmails/${g.id}/reveal`, { field: 'password' })).status, 200);
    const r = await api(as(K_ADMIN), 'PATCH', `/api/channels/${CH}`, { team_id: TEAM_B });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(gm(g.id).team_id, TEAM_B);
    assert.equal((await api(a, 'POST', `/api/gmails/${g.id}/reveal`, { field: 'password' })).status, 404);
    assert.equal((await api(a, 'POST', `/api/gmails/${g.id}/totp`, {})).status, 404);
    assert.equal((await api(a, 'GET', '/api/gmails')).json.gmails.length, 0);
    assert.equal((await api(as(K_B), 'GET', '/api/gmails')).json.gmails.length, 1);
  });

  test('bulk move does the same, only for channels that really changed team', async () => {
    const other = gmailRow({ email: 'b@gmail.com', team_id: TEAM_B, channel_id: CH2, assigned_at: 'old' });
    tables.cv_gmails.push(other);
    tables.cv_channels.push(chan({ id: CH2, team_id: TEAM_B, gmail_id: other.id }));
    const r = await api(as(K_ADMIN), 'POST', '/api/channels/bulk', { action: 'move', ids: [CH, CH2], team_id: TEAM_B });
    assert.equal(r.json.updated, 2);
    assert.equal(gm(g.id).team_id, TEAM_B);
    assert.equal(gm(other.id).assigned_at, 'old', 'already in that team: untouched');
    assert.equal((await api(as(K_A), 'POST', `/api/gmails/${g.id}/reveal`, { field: 'password' })).status, 404);
  });

  test('defence in depth: a row left mismatched is closed to the old team and gets no new password', async () => {
    tables.cv_channels[0].team_id = TEAM_B; // as the old code left it
    const a = as(K_A);
    assert.equal((await api(a, 'POST', `/api/gmails/${g.id}/reveal`, { field: 'password' })).status, 404);
    assert.equal((await api(a, 'PATCH', `/api/gmails/${g.id}`, { channel_id: null })).status, 404);
    assert.equal((await api(a, 'GET', '/api/gmails')).json.gmails.length, 0);
    const r = await api(as(K_B), 'PATCH', `/api/channels/${CH}`, { secrets: { password: 'new-team-b-pw' } });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(decrypt(gm(g.id).secrets).password, 'gmail-pw', "team B's new password is not copied into a Gmail team A holds");
  });
});

describe('roles and settings', () => {
  beforeEach(() => seed());

  test('a key whose role is neither admin nor team is refused everywhere', async () => {
    const h = as(K_ODD);
    for (const url of ['/api/channels', '/api/overview', '/api/settings', '/api/gmails'])
      assert.equal((await api(h, 'GET', url)).status, 403, url);
    assert.equal((await api(as(K_A), 'GET', '/api/settings')).status, 200);
  });

  test('GET /api/settings: a team key gets only what its pages use; admin gets everything', async () => {
    const t = (await api(as(K_A), 'GET', '/api/settings')).json;
    assert.deepEqual(Object.keys(t).sort(), ['alerts', 'security']);
    assert.deepEqual(Object.keys(t.security).sort(), ['askKeyBeforeReveal', 'autoLockMin', 'clipboardClearSec']);
    assert.deepEqual(Object.keys(t.alerts), ['noUploadDays']);
    const a = (await api(as(K_ADMIN), 'GET', '/api/settings')).json;
    assert.equal(a.security.maxWrongTries, 7);
    assert.ok(a.gmailRules && a.alerts.subDropPct !== undefined);
    assert.equal((await api(as(K_A), 'GET', '/api/session')).json.settings.maxWrongTries, undefined);
  });

  test('POST /api/sessions/revoke-others ends my other sessions only', async () => {
    const a1 = as(K_A);
    const a2 = as(K_A);
    const b = as(K_B);
    assert.equal((await api(a1, 'POST', '/api/sessions/revoke-others', {})).status, 200);
    auth.invalidateSession();
    assert.equal((await api(a2, 'GET', '/api/session')).json.authed, false);
    assert.equal((await api(a1, 'GET', '/api/session')).json.authed, true);
    assert.equal((await api(b, 'GET', '/api/session')).json.authed, true);
    assert.ok(tables.cv_activity.some((x) => x.action === 'sessions_revoke_others' && x.key_id === K_A));
  });
});

describe('edit-only key: no guess oracle', () => {
  let g;
  beforeEach(() => {
    g = gmailRow({ status: 'assigned' });
    seed({ cv_channels: [chan({ secrets: encrypt({ gmail: 'c@gmail.com', password: 'P@ss1', recovery_phone: '+15550' }) })], cv_gmails: [g] });
  });

  test('right and wrong guesses both get 403; harmless edits still pass; edit+reveal still saves', async () => {
    const h = as(K_EDIT);
    for (const secrets of [{ password: 'P@ss1' }, { password: 'wrong' }, { recovery_phone: '+15550' }, { recovery_phone: 'x' }]) {
      const r = await api(h, 'PATCH', `/api/channels/${CH}`, { secrets });
      assert.equal(r.status, 403, JSON.stringify(secrets));
      assert.equal(r.json.perm, 'reveal');
    }
    assert.equal((await api(h, 'PATCH', `/api/channels/${CH}`, { secrets: { gmail: 'x@gmail.com' } })).status, 200);
    assert.equal((await api(h, 'PATCH', `/api/channels/${CH}`, { notes: 'x' })).status, 200);
    for (const secrets of [{ password: 'gmail-pw' }, { password: 'wrong' }])
      assert.equal((await api(h, 'PATCH', `/api/gmails/${g.id}`, { secrets })).status, 403, JSON.stringify(secrets));
    assert.equal((await api(h, 'PATCH', `/api/gmails/${g.id}`, { notes: 'n' })).status, 200);
    assert.equal((await api(as(K_A), 'PATCH', `/api/channels/${CH}`, { secrets: { password: 'new' } })).status, 200);
  });
});

describe('reveal burst limit holds for parallel requests', () => {
  test('60 reveals at once: at most REVEAL_LIMIT succeed', async () => {
    const chans = Array.from({ length: 60 }, () => chan({ id: uuid(), secrets: encrypt({ password: 'p' }) }));
    seed({ cv_channels: chans });
    const count = db.count;
    db.count = async (...a) => { // counts answer later than inserts, as on a real database under load
      await new Promise((r) => setTimeout(r, 5));
      return count(...a);
    };
    const h = as(K_A);
    const out = await Promise.all(chans.map((c) => api(h, 'POST', `/api/channels/${c.id}/reveal`, { field: 'password' })));
    const ok = out.filter((r) => r.status === 200).length;
    assert.ok(ok <= REVEAL_LIMIT, `${ok} passed`);
    assert.ok(out.filter((r) => r.status === 429).every((r) => r.json.error === 'reveal_rate'));
    assert.equal(ok + out.filter((r) => r.status === 429).length, 60);
  });

  test('one after another: 30 pass, #31 is blocked; a reveal that cannot be logged is refused', async () => {
    const c = chan({ secrets: encrypt({ password: 'p', totp_secret: TOTP }) });
    seed({ cv_channels: [c] });
    const h = as(K_A);
    for (let i = 0; i < REVEAL_LIMIT; i++) assert.equal((await api(h, 'POST', `/api/channels/${CH}/reveal`, { field: 'password' })).status, 200);
    assert.equal((await api(h, 'POST', `/api/channels/${CH}/reveal`, { field: 'password' })).status, 429);
    assert.equal(tables.cv_activity.filter((x) => x.action === 'reveal_burst').length, 1);
    seed({ cv_channels: [c] });
    const h2 = as(K_A);
    await api(h2, 'POST', `/api/channels/${CH}/totp`, {});
    await api(h2, 'POST', `/api/channels/${CH}/totp`, {});
    assert.equal(tables.cv_activity.filter((x) => x.action === 'view_2fa').length, 1, '2FA: one row per 5 min');
    const ins = db.insert;
    db.insert = async (name, ...rest) => {
      if (name === 'cv_activity') throw new Error('db down');
      return ins(name, ...rest);
    };
    assert.equal((await api(h2, 'POST', `/api/channels/${CH}/reveal`, { field: 'password' })).status, 503);
  });
});

describe('ReDoS + body caps', () => {
  test('cleanBase32 is fast on a hostile value and unchanged on a real one', () => {
    const t = Date.now();
    T.cleanBase32('='.repeat(2_000_000) + 'A');
    assert.ok(Date.now() - t < 200);
    assert.equal(T.cleanBase32('jbsw y3dp-ehpk 3pxp=='), 'JBSWY3DPEHPK3PXP');
    assert.equal(T.cleanBase32('=='), '');
  });

  test('mergeSecrets refuses a huge or non-text 2FA key before parsing it', () => {
    assert.throws(() => mergeSecrets({}, { totp_secret: '='.repeat(300) + 'A' }), (e) => e.status === 400);
    assert.throws(() => mergeSecrets({}, { totp_secret: { a: 1 } }), (e) => e.status === 400);
    assert.equal(mergeSecrets({}, { totp_secret: 'jbsw y3dp ehpk 3pxp' }).totp_secret, 'JBSWY3DPEHPK3PXP');
    assert.equal(mergeSecrets({ totp_secret: 'X' }, { totp_secret: null }).totp_secret, '');
  });

  test('readBody applies the cap to a body the platform parsed already', async () => {
    await assert.rejects(readBody({ headers: {}, body: { key: 'x'.repeat(5000) } }, 4096), (e) => e.status === 413);
    await assert.rejects(readBody({ headers: { 'content-length': '999999' }, body: undefined, on() {} }, 4096), (e) => e.status === 413);
    const broken = { headers: {}, get body() { throw new Error('bad json'); } };
    await assert.rejects(readBody(broken, 4096), (e) => e.status === 400);
    const small = { a: 1 };
    assert.equal(await readBody({ headers: {}, body: small }, 4096), small);
  });

  test('a path with thousands of trailing slashes still routes', async () => {
    seed();
    assert.equal((await call(handleRequest, { url: '/api/session' + '/'.repeat(5000) })).status, 200);
  });
});

describe('AI spend caps', () => {
  const NICHE = { niche: 'cabins', own_niches: ['Cabins'], radar: null, compare: null };
  let fetched;
  beforeEach(() => {
    seed({ cv_channels: [chan({ niche: 'Cabins' })], cv_research: [NICHE], cv_competitors: [], cv_research_used: [], cv_reviews: [], cv_review_facts: [] });
    fetched = 0;
    globalThis.fetch = async () => {
      fetched++;
      throw new Error('no network in tests');
    };
  });

  test('title checker: the row is written before the Claude call; call #61 in 24 h is refused without a call', async (t) => {
    const h = as(K_A);
    // 2026-12-11: the workspace's own Claude key. Without one: a clear state, no row, no count, no call.
    const none = await api(h, 'POST', '/api/research/check', { niche: 'cabins', title: 'A title to check' });
    assert.deepEqual([none.status, none.json.error, fetched], [409, 'no_claude_key', 0]);
    assert.equal(tables.cv_activity.filter((x) => x.action === 'research_check').length, 0);
    RS.setClaudeKeySource(async () => 'sk-ant-test-key');
    t.after(() => RS.setClaudeKeySource(null));
    await api(h, 'POST', '/api/research/check', { niche: 'cabins', title: 'A title to check' });
    assert.equal(tables.cv_activity.filter((x) => x.action === 'research_check' && x.key_id === K_A).length, 1);
    for (let i = 0; i < 59; i++) tables.cv_activity.push({ key_id: K_A, action: 'research_check', at: iso(3600e3) });
    const before = fetched;
    const r = await api(h, 'POST', '/api/research/check', { niche: 'cabins', title: 'One more title' });
    assert.equal(r.status, 429);
    assert.equal(r.json.error, 'check_cap');
    assert.equal(fetched, before, 'no model call');
    tables.cv_activity.forEach((x) => { if (x.action === 'research_check') x.at = iso(25 * 3600e3); });
    assert.notEqual((await api(h, 'POST', '/api/research/check', { niche: 'cabins', title: 'Next day title' })).status, 429);
  });

  test('tracked titles: 100 per team per day', async () => {
    for (let i = 0; i < 100; i++) tables.cv_research_used.push({ niche: 'cabins', title: `t${i}`, team_id: TEAM_A, created_at: iso(60e3) });
    const r = await api(as(K_A), 'POST', '/api/research/used', { niche: 'cabins', title: 'One too many' });
    assert.equal(r.json.error, 'used_cap');
    assert.equal((await api(as(K_A), 'POST', '/api/research/assign', { niche: 'cabins', title: 'A task', kind: 'topic' })).status, 429);
  });

  test('review start: a failed start leaves no row; watch: one paid watch per video at a time', async () => {
    // 2026-12-11: the workspace's own Gemini key (a cv_ai_keys row), no env key
    tables.cv_ai_keys = [{ id: uuid(), provider: 'gemini', label: 'Gemini 1', enc: encrypt({ k: 'AIzaTestKey0123456789abcdefghij' }), last4: 'ghij', status: 'ok', status_at: iso(), uses: 0, created_at: iso() }];
    K.invalidateAiKeys();
    const h = as(K_A);
    const s = await api(h, 'POST', '/api/review/start', { channel: '@somebody' });
    assert.notEqual(s.status, 200);
    assert.equal(tables.cv_reviews.length, 0, 'the held place is given back');
    const id = uuid();
    tables.cv_reviews.push({ id, ref: '@x', team_id: TEAM_A, status: 'running', sample: [{ id: 'vid00000001', title: 'V' }], by_key: K_A, created_at: iso() });
    tables.cv_review_facts.push({ review_id: id, vid: 'vid00000001', ok: false, fact: { _pending: true }, created_at: iso(30e3) });
    const before = fetched;
    const w = await api(h, 'POST', `/api/review/${id}/watch`, { video: 'vid00000001' });
    assert.equal(w.status, 409);
    assert.equal(w.json.error, 'watch_running');
    assert.equal(fetched, before, 'no second Gemini watch');
    assert.deepEqual((await api(h, 'GET', `/api/review/${id}`)).json.done, {}, 'a running watch is not shown as failed');
    tables.cv_review_facts[0].created_at = iso(6 * 60e3); // a watch that died: may be retried after 5 min
    const w2 = await api(h, 'POST', `/api/review/${id}/watch`, { video: 'vid00000001' });
    assert.equal(w2.status, 200);
    assert.equal(w2.json.ok, false);
    assert.ok(fetched > before);
    K.invalidateAiKeys();
  });

  test('the model cannot set our own "_" fields on a fact sheet', async () => {
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: '{"access":"frames+audio","_error":"x","_pending":true}' }] } }] }), { status: 200 });
    const f = await RG.watchVideo({ key: 'k', video: { id: 'v1', title: 'T' } });
    assert.equal(f.access, 'frames+audio');
    assert.equal(f._error, undefined);
    assert.equal(f._pending, undefined);
    assert.equal(f.id, 'v1');
  });
});

describe('research radar: other teams stay anonymous', () => {
  test("another team's hit has no video id, views or team id; admin still sees them", async () => {
    const radar = {
      outliers: [{ id: 'o1', title: 'Out', teams: [TEAM_A, TEAM_B] }],
      topics: [{ name: 'Topic', teams: [TEAM_B] }],
      ourHits: [
        { id: 'mineVID0001', title: 'Mine', views: 10, score: 3, days: 5, ch: CH, chTitle: 'Chan', team_id: TEAM_A, teams: [] },
        { id: 'otherVID002', title: 'Theirs', views: 99, score: 4, days: 6, ch: CH2, chTitle: 'B chan', team_id: TEAM_B, teams: [TEAM_B] },
      ],
      slipping: [],
    };
    seed({ cv_channels: [chan({ niche: 'Cabins' })], cv_research: [{ niche: 'cabins', own_niches: ['Cabins'], radar, compare: null }], cv_competitors: [] });
    const r = await api(as(K_A), 'GET', '/api/research/niche?key=cabins');
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const text = JSON.stringify(r.json.radar);
    assert.ok(!text.includes('otherVID002') && !text.includes(TEAM_B) && !text.includes('B chan'));
    const [mine, theirs] = r.json.radar.ourHits;
    assert.equal(mine.id, 'mineVID0001');
    assert.deepEqual(theirs, { id: null, title: 'Theirs', score: 4, days: 6, chTitle: 'Other team', ch: null, teams: ['other'] });
    assert.deepEqual(r.json.radar.outliers[0].teams, [TEAM_A, 'other']);
    const a = await api(as(K_ADMIN), 'GET', '/api/research/niche?key=cabins');
    assert.ok(JSON.stringify(a.json.radar).includes('otherVID002'));
  });
});

describe('NexLev connect is bound to the browser that started it', () => {
  const N = { state: 'st4te-' + 'a'.repeat(20), verifier: 'v', origin: 'http://localhost' };
  let tokenCalls;
  const cb = (cookie) => call(handleRequest, { url: `/api/nexlev/callback?code=c&state=${N.state}`, headers: cookie ? { cookie } : {} });
  beforeEach(() => {
    seed({ cv_nexlev_pending: [], cv_nexlev_accounts: [], cv_nexlev_clients: [{ origin: 'http://localhost', client_id: 'cid', client_secret: null }] });
    tokenCalls = 0;
    globalThis.fetch = async (url) => {
      if (/token/.test(String(url))) tokenCalls++;
      return new Response(JSON.stringify({ access_token: 'at', refresh_token: 'rt', expires_in: 3600, email: 'n@x.com' }), { status: 200 });
    };
  });
  const pend = (key_id = K_A) => tables.cv_nexlev_pending.push({ ...N, key_id, created_at: iso() });

  test('no cookie or a wrong one: nothing is exchanged', async () => {
    pend();
    assert.match((await cb()).headers.Location, /nexlev=session$/);
    assert.match((await cb('cv_nx=someone-else')).headers.Location, /nexlev=session$/);
    assert.equal(tokenCalls, 0);
    assert.equal(tables.cv_nexlev_accounts.length, 0);
  });

  test('an expired key cannot finish the connect', async () => {
    pend();
    tables.cv_keys.find((k) => k.id === K_A).expires_at = iso(1000);
    assert.match((await cb(`cv_nx=${N.state}`)).headers.Location, /nexlev=session$/);
    assert.equal(tokenCalls, 0);
  });
});
