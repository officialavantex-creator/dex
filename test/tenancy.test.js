// Workspace isolation (SECURITY.md). Two workspaces, Alpha and Bravo, through the real HTTP handler and
// through `db` directly, against the in-memory database (test/helpers.js: it runs the production request rules
// and imitates row-level security). Every test asks the same question: can one workspace see or change
// anything of the other? The same attacks against the real database: scripts/live-isolation.mjs.
import { describe, test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { setTestEnv, mockDb, call, makeOrg, asOrg, asSystem, TEST_ORG, addAccount, TEST_PASSWORD } from './helpers.js';

setTestEnv();
const { db, TenantError } = await import('../lib/db.js');
const tenant = await import('../lib/tenant.js');
const auth = await import('../lib/auth.js');
const orgs = await import('../lib/orgs.js');
const { encrypt, decrypt } = await import('../lib/crypto.js');
const H = await import('../lib/handler.js');
const { invalidateAiKeys, geminiPool } = await import('../lib/ai-keys.js');

const uuid = () => crypto.randomUUID();
const iso = (msAgo = 0) => new Date(Date.now() - msAgo).toISOString();
const realFetch = globalThis.fetch;
after(() => {
  globalThis.fetch = realFetch;
});

let tables;
let A;
let B;

/** One workspace with a row in every table a customer fills. Every text field carries `mark`. */
function fill(o, mark) {
  const team = o.addTeam(`${mark} team`);
  const teamKey = o.addKey({ role: 'team', team_id: team.id, perms: { reveal: true, copy2fa: true, edit: true, add: true, delete: true }, name: `${mark} team key` });
  const id = { team: team.id, teamKey: teamKey.row.id, channel: uuid(), gmail: uuid(), alert: uuid(), review: uuid(), aiKey: uuid(), nexlev: uuid(), competitor: uuid(), request: uuid(), used: uuid() };
  const secret = `${mark}-password`;
  const sealed = o.run(() => encrypt({ gmail: `${mark.toLowerCase()}@example.com`, password: secret, recovery_email: '', recovery_phone: '', totp_secret: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', backup_codes: [{ code: '11112222', used: false }], other: [] }));
  const push = (name, row) => (tables[name] ||= []).push({ org_id: o.id, ...row });
  push('cv_gmails', { id: id.gmail, status: 'in_use', team_id: team.id, channel_id: id.channel, email: `${mark.toLowerCase()}@example.com`, email_hint: `${mark}****@example.com`, secrets: o.run(() => encrypt({ password: secret, recovery_email: '', recovery_phone: '', totp_secret: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', backup_codes: [] })), has_2fa: true, backup_left: 0, notes: `${mark} gmail note`, created_at: iso(5e6), updated_at: iso(5e6), orig_hashes: {} });
  push('cv_channels', { id: id.channel, team_id: team.id, url: `https://www.youtube.com/channel/UCTEST${mark}00000000000000`.slice(0, 56), yt_id: `UCTEST${mark}00000000000000`.slice(0, 24), handle: `@${mark}`, title: `${mark} channel`, niche: `${mark} niche`, status: 'active', subs: 10, views: 100, videos: 1, recent: [], notes: `${mark} note`, secrets: sealed, gmail_hint: `${mark}****@example.com`, gmail_lc: `${mark.toLowerCase()}@example.com`, gmail_id: id.gmail, has_2fa: true, backup_left: 1, archived_at: null, wasted_at: null, created_at: iso(5e6), updated_at: iso(5e6), refreshed_at: iso(1000) });
  push('cv_channel_secret_history', { id: Math.floor(Math.random() * 1e9), channel_id: id.channel, at: iso(1e6), key_id: o.adminKey.id, key_name: `${mark} admin`, fields: ['password'], old_secrets: sealed });
  push('cv_stats', { channel_id: id.channel, day: iso().slice(0, 10), subs: 10, views: 100, videos: 1 });
  push('cv_alerts', { id: id.alert, channel_id: id.channel, kind: 'twofa_off', severity: 'warn', message: `${mark} alert`, created_at: iso(1e6), handled_at: null });
  push('cv_reviews', { id: id.review, ref: `@${mark}`, cid: `UCTEST${mark}`, title: `${mark} review`, team_id: team.id, status: 'done', level: 'Low', percent: 10, by_key: o.adminKey.id, by_name: `${mark} admin`, created_at: iso(1e6), updated_at: iso(1e6), auto: false, channel_id: id.channel, sample: [], evidence: {} });
  push('cv_settings', { k: 'security', v: { askKeyBeforeReveal: false, clipboardClearSec: mark === 'ALPHA' ? 11 : 22 } });
  push('cv_activity', { id: Math.floor(Math.random() * 1e9), at: iso(1000), key_id: o.adminKey.id, key_name: `${mark} admin`, action: 'login', ip: '10.0.0.1', detail: `${mark} detail` });
  push('cv_ai_keys', { id: id.aiKey, provider: 'gemini', label: `${mark} ai key`, enc: o.run(() => encrypt({ k: `AIza${mark}0000000000000000000000000000000` })), last4: mark.slice(0, 4), status: 'ok', created_at: iso(1e6) });
  push('cv_nexlev_accounts', { id: id.nexlev, key_id: o.adminKey.id, name: `${mark} nexlev`, email: `${mark.toLowerCase()}-nx@example.com`, tokens: o.run(() => encrypt({ access: `${mark}-access`, refresh: `${mark}-refresh` })), used: [], status: 'ok', created_at: iso(1e6), updated_at: iso(1e6), tool_limits: {} });
  push('cv_competitors', { id: id.competitor, niche: `${mark} niche`, url: `https://www.youtube.com/@${mark}rival`, yt_id: `UCTEST${mark}rival`, title: `${mark} rival`, videos: [], created_at: iso(1e6), updated_at: iso(1e6) });
  push('cv_research', { niche: `${mark.toLowerCase()} niche`, label: `${mark} niche`, stats: {}, updated_at: iso(1e6), own_niches: [] });
  push('cv_research_used', { id: id.used, niche: `${mark.toLowerCase()} niche`, title: `${mark} used title`, source: 'copy', team_id: team.id, by_name: `${mark} admin`, created_at: iso(1e6) });
  push('cv_gmail_requests', { id: id.request, team_id: team.id, count: 2, note: `${mark} request`, status: 'pending', requested_by: teamKey.row.id, requested_by_name: `${mark} team key`, created_at: iso(1e6) });
  addAccount(tables, o.adminKey, { email: `owner-${id.team.slice(0, 8)}@example.com`, name: 'Workspace owner' });
  return { ...o, ids: id, mark, secret, team, teamKey, sealed };
}

function seed() {
  auth.invalidateKey();
  auth.invalidateSession();
  orgs.invalidateOrg();
  H.invalidateSettings();
  invalidateAiKeys();
  tables = mockDb(db, {});
  A = fill(makeOrg(tables, 'ALPHA workspace'), 'ALPHA');
  B = fill(makeOrg(tables, 'BRAVO workspace'), 'BRAVO');
}

const api = (who, method, url, body) => call(H.handleRequest, { method, url, body, headers: who.headers });
/** Every row of one workspace, as text: nothing of it may change while the other workspace attacks. */
/** (A table the workspace has no row in is left out, and so are the request counters of cv_rate: every write a
 *  caller makes counts against the caller's own workspace, which is not a change to anybody's data. That those
 *  counters never land in another workspace is checked where the attacks are made.) */
const snapshot = (o) => JSON.stringify(Object.fromEntries(Object.entries(tables).filter(([n]) => tenant.isTenantTable(n) && n !== 'cv_rate').map(([n, rows]) => [n, rows.filter((r) => r.org_id === o.id)]).filter(([, rows]) => rows.length).sort(([a], [b]) => (a < b ? -1 : 1))));
/** Does `text` carry anything of workspace `o`? Its mark, its secret, any of its row ids. */
const leaks = (text, o) => {
  const hay = String(text);
  for (const needle of [o.mark, o.mark.toLowerCase() + '@', o.id, o.adminKey.id, ...Object.values(o.ids)]) if (hay.includes(needle)) return needle;
  return null;
};

// (no file-level beforeEach: `node --test test/` loads every test file into one process, where it would run before
// the tests of the other files too)

describe('tenancy: through the HTTP handler', () => {
  beforeEach(seed);
  const LISTS = [
    '/api/overview', '/api/channels', '/api/channels?archived=1', '/api/gmails', '/api/gmail-requests', '/api/alerts', '/api/celebrate',
    '/api/insights', '/api/teams', '/api/keys', '/api/activity', '/api/settings', '/api/export', '/api/admin/backup', '/api/review',
    '/api/research', '/api/session',
  ];

  test('every list / dashboard / export route answers with the caller\'s workspace only (both directions)', async () => {
    for (const [me, other] of [[B, A], [A, B]]) {
      let own = 0;
      for (const url of LISTS) {
        // the two downloads need the admin's account password in a POST body (and share 3 a day)
        const download = url === '/api/export' || url === '/api/admin/backup';
        const r = download ? await api(me, 'POST', url, { password: TEST_PASSWORD }) : await api(me, 'GET', url);
        assert.equal(r.status, 200, `${me.mark} GET ${url}`);
        const text = JSON.stringify(r.json);
        assert.equal(leaks(text, other), null, `${me.mark} GET ${url} shows ${other.mark}'s data`);
        if (text.includes(me.mark)) own++;
      }
      assert.ok(own >= 10, `the sweep must see the caller's own data, or it proves nothing (${own} routes did)`);
    }
    // the same as a team key (the narrowest role)
    for (const url of ['/api/overview', '/api/channels', '/api/gmails', '/api/alerts', '/api/review', '/api/research', '/api/settings', '/api/session']) {
      const r = await call(H.handleRequest, { url, headers: B.teamKey.headers });
      assert.equal(r.status, 200, `team key GET ${url}`);
      assert.equal(leaks(JSON.stringify(r.json), A), null, `team key GET ${url}`);
    }
  });

  test('Bravo cannot read, change, delete or reveal any row of Alpha by its id', async () => {
    const a = A.ids;
    const before = snapshot(A);
    const attacks = [
      ['GET', `/api/channels/${a.channel}`],
      ['PATCH', `/api/channels/${a.channel}`, { title: 'taken over', notes: 'x', secrets: { password: 'pwned' } }],
      ['DELETE', `/api/channels/${a.channel}`],
      ['POST', `/api/channels/${a.channel}/archive`, { reason: 'x' }],
      ['POST', `/api/channels/${a.channel}/unarchive`, {}],
      ['POST', `/api/channels/${a.channel}/waste`, { reason: 'x' }],
      ['POST', `/api/channels/${a.channel}/unwaste`, {}],
      ['POST', `/api/channels/${a.channel}/reveal`, { field: 'password' }],
      ['POST', `/api/channels/${a.channel}/totp`, {}],
      ['POST', `/api/channels/${a.channel}/copied`, { field: 'password' }],
      ['POST', `/api/channels/${a.channel}/backup-used`, { code: '11112222' }],
      ['POST', `/api/channels/${a.channel}/refresh`, {}],
      ['GET', `/api/channels/${a.channel}/secret-history`],
      ['POST', `/api/channels/${a.channel}/secret-history/${tables.cv_channel_secret_history.find((h) => h.org_id === A.id).id}/restore`, {}],
      ['GET', `/api/gmails/${a.gmail}`],
      ['PATCH', `/api/gmails/${a.gmail}`, { notes: 'x', password: 'pwned' }],
      ['POST', `/api/gmails/${a.gmail}/reveal`, { field: 'password' }],
      ['POST', `/api/gmails/${a.gmail}/totp`, {}],
      ['POST', `/api/gmails/${a.gmail}/copied`, { field: 'password' }],
      ['POST', `/api/gmails/${a.gmail}/status`, { status: 'wasted', reason: 'x' }],
      ['GET', `/api/gmails/${a.gmail}/history`],
      ['GET', `/api/gmails/${a.gmail}/secret-history`],
      ['POST', `/api/gmail-requests/${a.request}/approve`, {}],
      ['POST', `/api/gmail-requests/${a.request}/reject`, { reason: 'x' }],
      ['POST', `/api/gmail-requests/${a.request}/cancel`, {}],
      ['POST', `/api/alerts/${a.alert}/handle`, {}],
      ['PATCH', `/api/teams/${a.team}`, { name: 'taken over' }],
      ['DELETE', `/api/teams/${a.team}`],
      ['POST', `/api/keys/${a.teamKey}/revoke`, {}],
      ['POST', `/api/keys/${A.adminKey.id}/revoke`, {}],
      ['PATCH', `/api/keys/${a.teamKey}`, { name: 'taken over', perms: { reveal: false } }],
      ['GET', `/api/keys/${a.teamKey}/exposure`],
      ['GET', `/api/review/${a.review}`],
      ['DELETE', `/api/review/${a.review}`],
      ['POST', `/api/review/${a.review}/watch`, { video: 'vid00000001' }],
      ['POST', `/api/review/${a.review}/finish`, {}],
      ['DELETE', `/api/research/competitors/${a.competitor}`],
      ['POST', `/api/research/competitors/${a.competitor}/refresh`, {}],
      ['DELETE', `/api/research/assign/${a.used}`],
    ];
    globalThis.fetch = async () => { throw new Error('no network in tests'); };
    for (const who of [B, { headers: B.teamKey.headers, mark: 'BRAVO team key' }]) {
      for (const [method, url, body] of attacks) {
        const r = await call(H.handleRequest, { method, url, body, headers: who.headers });
        assert.ok([400, 403, 404, 409].includes(r.status), `${who.mark} ${method} ${url} -> ${r.status} ${JSON.stringify(r.json)}`);
        assert.equal(leaks(JSON.stringify(r.json), A), null, `${method} ${url} answers with Alpha's data`);
      }
    }
    globalThis.fetch = realFetch;
    assert.equal(snapshot(A), before, 'not one row of Alpha changed');
    // and Alpha itself still gets all of it
    const own = await api(A, 'POST', `/api/channels/${a.channel}/reveal`, { field: 'password' });
    assert.deepEqual([own.status, own.json.value], [200, A.secret]);
    assert.equal((await api(A, 'GET', `/api/gmails/${a.gmail}`)).status, 200);
  });

  test('bulk routes and cross references: Alpha\'s ids inside Bravo\'s requests do nothing', async () => {
    const a = A.ids;
    const b = B.ids;
    const before = snapshot(A);
    const tries = [
      ['POST', '/api/channels/bulk', { ids: [a.channel], action: 'status', status: 'banned' }],
      ['POST', '/api/channels/bulk', { ids: [a.channel, b.channel], action: 'move', team_id: a.team }],
      ['POST', '/api/channels/bulk', { ids: [b.channel], action: 'move', team_id: a.team }],
      ['POST', '/api/gmails/bulk', { ids: [a.gmail], action: 'waste', reason: 'x' }],
      ['POST', '/api/gmails/bulk', { ids: [a.gmail], action: 'delete' }],
      ['POST', '/api/gmails/assign', { team_id: a.team, count: 1 }],
      ['PATCH', `/api/channels/${b.channel}`, { team_id: a.team }],
      ['PATCH', `/api/channels/${b.channel}`, { gmail_id: a.gmail }],
      ['PATCH', `/api/gmails/${b.gmail}`, { team_id: a.team }],
      ['POST', `/api/gmails/${b.gmail}/status`, { status: 'assigned', team_id: a.team }],
      ['POST', '/api/keys', { name: 'spy', role: 'team', team_id: a.team }],
      ['POST', '/api/gmail-requests', { team_id: a.team, count: 1 }],
      ['POST', '/api/celebrate/seen', { ids: [a.channel] }],
      ['POST', '/api/research/assign', { niche: 'alpha niche', title: 'x', team_id: a.team }],
    ];
    for (const [method, url, body] of tries) {
      const r = await api(B, method, url, body);
      assert.ok(r.status < 500, `${method} ${url} ${JSON.stringify(body)} -> ${r.status} ${JSON.stringify(r.json)}`);
      assert.equal(leaks(JSON.stringify(r.json), A), null, `${method} ${url} answers with Alpha's data`);
    }
    assert.equal(snapshot(A), before, 'not one row of Alpha changed');
    // no row of Bravo points at a row of Alpha
    const mine = snapshot(B);
    for (const id of [A.id, A.adminKey.id, ...Object.values(a)]) assert.ok(!mine.includes(id), `a Bravo row now references Alpha's ${id}`);
  });

  test('a request that names a workspace is refused: org_id in the query or the body', async () => {
    const before = [snapshot(A), snapshot(B)];
    for (const url of [`/api/channels?org_id=${A.id}`, `/api/gmails?org_id=${A.id}`, `/api/export?org_id=${A.id}`, `/api/channels/${A.ids.channel}?org_id=${A.id}`, `/api/channels?org_id=${B.id}`]) {
      const r = await api(B, 'GET', url);
      assert.deepEqual([r.status, r.json], [400, { error: 'org_id_not_allowed' }], url);
    }
    for (const [method, url, body] of [
      ['POST', '/api/teams', { name: 'planted', org_id: A.id }],
      ['POST', '/api/keys', { name: 'planted', role: 'admin', org_id: A.id }],
      ['PATCH', `/api/channels/${B.ids.channel}`, { title: 'moved', org_id: A.id }],
      ['PUT', '/api/settings', { security: { clipboardClearSec: 99 }, org_id: A.id }],
      ['PATCH', `/api/teams/${B.ids.team}`, { name: 'x', org_id: B.id }], // even its own id: the request never says it
    ]) {
      const r = await api(B, method, url, body);
      assert.deepEqual([r.status, r.json], [400, { error: 'org_id_not_allowed' }], `${method} ${url}`);
    }
    assert.deepEqual([snapshot(A), snapshot(B)], before, 'nothing was written anywhere');
    assert.ok(tables.cv_rate.length > 0 && tables.cv_rate.every((r) => r.org_id === B.id), 'the refused requests were counted, against the caller only');
    // without the field the same call works, and lands in the caller's workspace
    const ok = await api(B, 'POST', '/api/teams', { name: 'BRAVO second team' });
    assert.equal(ok.status, 201);
    const row = tables.cv_teams.find((t) => t.name === 'BRAVO second team');
    assert.equal(row.org_id, B.id);
  });

  test('a session belongs to one workspace: Alpha\'s cookie only ever opens Alpha, and a forged pairing opens nothing', async () => {
    const mine = await api(A, 'GET', `/api/channels/${A.ids.channel}`);
    assert.deepEqual([mine.status, mine.json.channel.title], [200, 'ALPHA channel']);
    assert.equal((await api(A, 'GET', `/api/channels/${B.ids.channel}`)).status, 404);
    const session = await api(A, 'GET', '/api/session');
    assert.deepEqual([session.json.authed, session.json.org.id, session.json.org.name], [true, A.id, 'ALPHA workspace']);
    // the cookie from a real login behaves the same, and its session row carries the workspace
    const viaLogin = await A.login(H.handleRequest);
    assert.equal(tables.cv_sessions.at(-1).org_id, A.id);
    const list = await call(H.handleRequest, { url: '/api/channels', headers: viaLogin });
    assert.deepEqual(list.json.channels.map((c) => c.id), [A.ids.channel]);
    assert.equal(tables.cv_activity.at(-1).org_id, A.id, 'the login is written into its own workspace\'s activity');
    // a session row of Alpha that names a key of Bravo (a tampered database row): no workspace at all
    const sid = uuid();
    const exp = Math.floor(Date.now() / 1000) + 3600;
    tables.cv_sessions.push({ id: sid, org_id: A.id, key_id: B.adminKey.id, expires_at: new Date(exp * 1000).toISOString(), revoked_at: null });
    const forged = { cookie: `cv_s=${auth.signCookie(sid, exp)}` };
    assert.equal((await call(H.handleRequest, { url: '/api/channels', headers: forged })).status, 401);
    assert.deepEqual((await call(H.handleRequest, { url: '/api/session', headers: forged })).json, { authed: false });
    // a key row without a workspace (cannot exist in the real schema): refused, not treated as "any"
    const stray = uuid();
    const sid2 = uuid();
    tables.cv_keys.push({ id: stray, org_id: null, name: 'stray', role: 'admin', key_hash: 'zz', perms: {}, revoked_at: null });
    tables.cv_sessions.push({ id: sid2, org_id: null, key_id: stray, expires_at: new Date(exp * 1000).toISOString(), revoked_at: null });
    assert.equal((await call(H.handleRequest, { url: '/api/channels', headers: { cookie: `cv_s=${auth.signCookie(sid2, exp)}` } })).status, 401);
  });

  test('settings are per workspace (cache included); writes of one never show in the other', async () => {
    assert.equal((await api(A, 'GET', '/api/settings')).json.security.clipboardClearSec, 11);
    assert.equal((await api(B, 'GET', '/api/settings')).json.security.clipboardClearSec, 22);
    const put = await api(B, 'PUT', '/api/settings', { security: { clipboardClearSec: 77, askKeyBeforeReveal: true } });
    assert.equal(put.status, 200);
    assert.equal((await api(B, 'GET', '/api/settings')).json.security.clipboardClearSec, 77);
    const a = await api(A, 'GET', '/api/settings');
    assert.deepEqual([a.json.security.clipboardClearSec, a.json.security.askKeyBeforeReveal], [11, false]);
    // Alpha still reveals without typing its key: Bravo's stricter setting is Bravo's
    assert.equal((await api(A, 'POST', `/api/channels/${A.ids.channel}/reveal`, { field: 'password' })).status, 200);
    assert.equal((await api(B, 'POST', `/api/channels/${B.ids.channel}/reveal`, { field: 'password' })).status, 403);
    assert.deepEqual(tables.cv_settings.filter((s) => s.k === 'security').map((s) => [s.org_id, s.v.clipboardClearSec]).sort(), [[A.id, 11], [B.id, 77]].sort());
  });

  test('what Bravo creates lands in Bravo, and the same team name may exist in both workspaces', async () => {
    const r = await api(B, 'POST', '/api/teams', { name: 'ALPHA team' }); // the name Alpha already uses
    assert.equal(r.status, 201, 'a name used by another workspace is free here (and nobody learns it is used there)');
    const k = await api(B, 'POST', '/api/keys', { name: 'new key', role: 'team', team_id: tables.cv_teams.at(-1).id });
    assert.equal(k.status, 201);
    assert.deepEqual([tables.cv_teams.at(-1).org_id, tables.cv_keys.at(-1).org_id], [B.id, B.id]);
    const act = tables.cv_activity.filter((x) => ['team_create', 'key_create'].includes(x.action));
    assert.ok(act.length >= 2 && act.every((x) => x.org_id === B.id), 'activity rows carry the workspace');
    assert.equal(leaks(JSON.stringify((await api(A, 'GET', '/api/activity')).json), B), null);
  });

  test('a copied blob is useless: Alpha\'s encrypted secrets placed in a Bravo row cannot be revealed', async () => {
    tables.cv_channels.find((c) => c.id === B.ids.channel).secrets = A.sealed; // as if someone copied the column in the database
    const r = await api(B, 'POST', `/api/channels/${B.ids.channel}/reveal`, { field: 'password' });
    assert.notEqual(r.status, 200);
    assert.ok(!JSON.stringify(r.json).includes(A.secret));
    const t = await api(B, 'POST', `/api/channels/${B.ids.channel}/totp`, {});
    assert.notEqual(t.status, 200);
    tables.cv_gmails.find((g) => g.id === B.ids.gmail).secrets = tables.cv_gmails.find((g) => g.id === A.ids.gmail).secrets;
    const g = await api(B, 'POST', `/api/gmails/${B.ids.gmail}/reveal`, { field: 'password' });
    assert.ok(g.status !== 200 || !JSON.stringify(g.json).includes(A.secret));
    assert.ok(!JSON.stringify(g.json).includes(A.secret));
  });

  test('suspended or deleted workspace: 403 on every authenticated route, on the session check and at login; the other workspace is untouched', async () => {
    for (const [status, error] of [['suspended', 'workspace_suspended'], ['deleted', 'workspace_deleted']]) {
      A.org.status = status;
      orgs.invalidateOrg(A.id);
      for (const [method, url, body] of [
        ['GET', '/api/overview'], ['GET', '/api/channels'], ['GET', `/api/channels/${A.ids.channel}`], ['POST', `/api/channels/${A.ids.channel}/reveal`, { field: 'password' }],
        ['GET', '/api/gmails'], ['GET', '/api/export'], ['GET', '/api/admin/backup'], ['PUT', '/api/settings', { security: {} }], ['POST', '/api/refresh-batch', {}],
        ['GET', '/api/session'], ['GET', '/api/no-such-route'],
      ]) {
        const r = await api(A, method, url, body);
        assert.deepEqual([r.status, r.json], [403, { error }], `${status}: ${method} ${url}`);
      }
      const team = await call(H.handleRequest, { url: '/api/channels', headers: A.teamKey.headers });
      assert.deepEqual([team.status, team.json.error], [403, error]);
      const login = await call(H.handleRequest, { method: 'POST', url: '/api/login', body: { key: A.rawKey } });
      assert.deepEqual([login.status, login.json.error, login.headers['Set-Cookie']], [403, error, undefined]);
      assert.equal((await api(B, 'GET', '/api/channels')).status, 200);
    }
    // logging out still works (the cookie is cleared, the session ended)
    const out = await api(A, 'POST', '/api/logout', {});
    assert.equal(out.status, 200);
    // a workspace row that is gone: the same answer as deleted
    tables.cv_orgs = tables.cv_orgs.filter((o) => o.id !== A.id);
    orgs.invalidateOrg(A.id);
    const gone = await call(H.handleRequest, { url: '/api/channels', headers: A.teamKey.headers });
    assert.deepEqual([gone.status, gone.json.error], [403, 'workspace_deleted']);
    // back to active: works again
    tables.cv_orgs.push(A.org);
    A.org.status = 'active';
    orgs.invalidateOrg(A.id);
    assert.equal((await call(H.handleRequest, { url: '/api/channels', headers: A.teamKey.headers })).status, 200);
  });

  // lib/ai-keys.js keeps its decrypted keys in orgCache (one Map per workspace) and reads no key from env.
  test('AI keys and NexLev accounts are per workspace', async () => {
    const a = await api(A, 'GET', '/api/ai-keys');
    assert.equal(a.status, 200);
    assert.ok(JSON.stringify(a.json).includes('ALPHA ai key'));
    const b = await api(B, 'GET', '/api/ai-keys');
    assert.equal(b.status, 200);
    assert.equal(leaks(JSON.stringify(b.json), A), null, 'Bravo sees Alpha\'s AI keys');
    assert.ok(JSON.stringify(b.json).includes('BRAVO ai key'));
    assert.ok([403, 404].includes((await api(B, 'DELETE', `/api/ai-keys/${A.ids.aiKey}`)).status));
    assert.ok(tables.cv_ai_keys.some((k) => k.id === A.ids.aiKey));
    const nx = await api(B, 'GET', '/api/nexlev');
    assert.equal(leaks(JSON.stringify(nx.json), A), null);
    // the pool the AI calls take their key from: Alpha asks first, Bravo must still get only its own key
    delete process.env.GEMINI_API_KEY;
    const poolA = await A.run(() => geminiPool());
    assert.deepEqual(poolA.map((k) => k.label), ['ALPHA ai key']);
    const poolB = await B.run(() => geminiPool());
    assert.deepEqual(poolB.map((k) => k.label), ['BRAVO ai key'], "Bravo's AI calls would run on Alpha's key");
  });
});

describe('tenancy: through db directly', () => {
  beforeEach(seed);
  test('no context: every db method throws before anything is read or written', async () => {
    const none = (fn) => tenant.runDetached(fn);
    const before = JSON.stringify(tables);
    await assert.rejects(none(() => db.select('cv_channels', 'select=*')), TenantError);
    await assert.rejects(none(() => db.selectAll('cv_channels', 'select=*')), TenantError);
    await assert.rejects(none(() => db.one('cv_keys', `select=*&id=eq.${A.adminKey.id}`)), TenantError);
    await assert.rejects(none(() => db.count('cv_gmails', '')), TenantError);
    await assert.rejects(none(() => db.insert('cv_teams', { name: 'x', org_id: A.id })), TenantError);
    await assert.rejects(none(() => db.update('cv_channels', { id: A.ids.channel }, { title: 'x' })), TenantError);
    await assert.rejects(none(() => db.remove('cv_channels', { id: A.ids.channel })), TenantError);
    await assert.rejects(none(() => db.select('cv_orgs', 'select=*')), TenantError);
    await assert.rejects(none(() => db.select('cv_policy_pages', 'select=*')), TenantError);
    await assert.rejects(none(() => db.rpc('cv_rate_hit', {})), TenantError);
    assert.equal(JSON.stringify(tables), before);
    assert.equal(tenant.runDetached(() => tenant.currentOrg()), null);
    assert.throws(() => tenant.runDetached(() => tenant.requireOrg()), TenantError);
    assert.throws(() => tenant.runDetached(() => tenant.orgCache('x')), TenantError);
    assert.throws(() => tenant.runAsSystem(() => tenant.orgCache('x')), TenantError, 'system mode has no workspace cache');
    assert.throws(() => tenant.runAsOrg('not-a-uuid', () => 1), TenantError);
    assert.throws(() => tenant.runAsOrg(undefined, () => 1), TenantError);
    assert.throws(() => tenant.runAsOrg("x' or '1'='1", () => 1), TenantError);
  });

  test('as Bravo: Alpha\'s rows do not exist for select / one / count / update / remove on any tenant table', async () => {
    const before = snapshot(A);
    await B.run(async () => {
      for (const name of Object.keys(tables).filter(tenant.isTenantTable)) {
        const rowsA = tables[name].filter((r) => r.org_id === A.id);
        if (!rowsA.length) continue;
        const all = await db.select(name, 'select=*');
        assert.ok(all.every((r) => r.org_id === B.id), `${name}: select`);
        assert.equal(await db.count(name, ''), tables[name].filter((r) => r.org_id === B.id).length, `${name}: count`);
        const target = rowsA[0];
        const col = ['id', 'k', 'niche', 'channel_id'].find((c) => target[c] !== undefined);
        const match = `${col}=eq.${encodeURIComponent(target[col])}`;
        const isOwnToo = tables[name].some((r) => r.org_id === B.id && String(r[col]) === String(target[col]));
        if (isOwnToo) continue; // (cv_settings k=security exists in both: covered by the settings test)
        assert.deepEqual(await db.select(name, `select=*&${match}`), [], `${name}: select by Alpha's ${col}`);
        assert.equal(await db.one(name, `select=*&${match}`), null, `${name}: one`);
        assert.deepEqual(await db.update(name, match, { note: 'pwned' }), [], `${name}: update`);
        assert.deepEqual(await db.remove(name, match), [], `${name}: remove`);
        // filters that try to widen the query do not widen the workspace
        assert.ok((await db.select(name, `select=*&or=(${col}.eq.${target[col]},${col}.not.is.null)`)).every((r) => r.org_id === B.id), `${name}: or=`);
      }
    });
    assert.equal(snapshot(A), before);
  });

  test('as Bravo: naming another workspace is an error, not a filter', async () => {
    const before = [snapshot(A), snapshot(B)];
    await B.run(async () => {
      await assert.rejects(db.select('cv_channels', `select=*&org_id=eq.${A.id}`), TenantError);
      await assert.rejects(db.select('cv_channels', `select=*&org_id=in.(${A.id},${B.id})`), TenantError);
      await assert.rejects(db.select('cv_channels', 'select=*&org_id=not.is.null'), TenantError);
      await assert.rejects(db.select('cv_channels', `select=*&or=(org_id.eq.${A.id},id.not.is.null)`), TenantError);
      await assert.rejects(db.select('cv_channels', `select=*&title=eq.x&org%5Fid=eq.${A.id}`), TenantError, 'an encoded name is still org_id');
      await assert.rejects(db.select('cv_stats', `select=*,cv_channels!inner(team_id)&cv_channels.org_id=eq.${A.id}`), TenantError);
      await assert.rejects(db.count('cv_gmails', `org_id=eq.${A.id}`), TenantError);
      await assert.rejects(db.update('cv_channels', `org_id=eq.${A.id}`, { title: 'pwned' }), TenantError);
      await assert.rejects(db.update('cv_channels', { id: B.ids.channel }, { org_id: A.id }), TenantError, 'a row cannot be moved into another workspace');
      await assert.rejects(db.update('cv_channels', { id: B.ids.channel }, { org_id: null }), TenantError);
      await assert.rejects(db.remove('cv_channels', `org_id=eq.${A.id}`), TenantError);
      await assert.rejects(db.insert('cv_teams', { name: 'planted', org_id: A.id }), TenantError);
      await assert.rejects(db.insert('cv_teams', [{ name: 'fine' }, { name: 'planted', org_id: A.id }]), TenantError, 'one bad row refuses the whole insert');
      await assert.rejects(db.insert('cv_settings', { k: 'security', v: {}, org_id: A.id }, { upsert: true, onConflict: 'k' }), TenantError);
      // global tables: not from a workspace
      for (const t of ['cv_orgs', 'cv_login_attempts', 'cv_nexlev_clients', 'cv_accounts', 'cv_invites', 'cv_setup']) {
        await assert.rejects(db.select(t, 'select=*'), TenantError, t);
        await assert.rejects(db.insert(t, { id: uuid() }), TenantError, t);
        await assert.rejects(db.update(t, 'id=not.is.null', { name: 'x' }), TenantError, t);
        await assert.rejects(db.remove(t, 'id=not.is.null'), TenantError, t);
      }
      await assert.rejects(db.insert('cv_policy_pages', { url: 'https://example.com' }), TenantError, 'shared-read is read only');
      assert.deepEqual(await db.select('cv_policy_pages', 'select=*'), []);
      // not a cv_ table, not an allowed function
      for (const t of ['pg_catalog.pg_roles', 'users', 'cv_channels?select=*', '../cv_orgs', 'CV_CHANNELS', 'cv_channels,cv_orgs', '']) await assert.rejects(db.select(t, 'select=*'), TenantError, t);
      await assert.rejects(db.rpc('cv_dump_everything', {}), TenantError);
      await assert.rejects(db.rpc('../cv_orgs', {}), TenantError);
      await assert.rejects(db.rpc('cv_rate_hit', { bucket: 'x' }), (e) => !(e instanceof TenantError), 'allowed by name, refused by the database for its arguments');
      // the one allowed function counts for the caller's workspace only
      const win = new Date(Math.floor(Date.now() / 86400000) * 86400000).toISOString();
      assert.equal(await db.rpc('cv_rate_hit', { p_bucket: 'd:probe', p_win: win, p_n: 2 }), 2);
      assert.deepEqual(tables.cv_rate.filter((r) => r.bucket === 'd:probe').map((r) => [r.org_id, r.n]), [[B.id, 2]]);
      await db.remove('cv_rate', 'bucket=eq.d%3Aprobe');
      // its own id as a filter is not an attack (it is redundant)
      assert.equal((await db.select('cv_channels', `select=*&org_id=eq.${B.id}`)).length, 1);
      const [own] = await db.insert('cv_teams', { name: 'own', org_id: B.id });
      assert.equal(own.org_id, B.id);
      await db.remove('cv_teams', { id: own.id });
    });
    assert.deepEqual([snapshot(A), snapshot(B)], before);
  });

  test('inserts are stamped with the caller\'s workspace; system mode sees all and must say which workspace it writes', async () => {
    const [row] = await B.run(() => db.insert('cv_teams', { name: 'stamped' }));
    assert.equal(row.org_id, B.id);
    const many = await A.run(() => db.insert('cv_teams', [{ name: 's1' }, { name: 's2', org_id: A.id }, { name: 's3', org_id: null }]));
    assert.deepEqual(many.map((r) => r.org_id), [A.id, A.id, A.id]);
    const all = await asSystem(() => db.select('cv_channels', 'select=id,org_id'));
    assert.deepEqual(all.map((c) => c.org_id).sort(), [A.id, B.id].sort());
    assert.equal((await asSystem(() => db.select('cv_orgs', 'select=id'))).length, 3, 'Alpha, Bravo and the default test workspace');
    await assert.rejects(asSystem(() => db.insert('cv_teams', { name: 'no workspace' })), TenantError);
    await assert.rejects(asSystem(() => db.insert('cv_teams', [{ name: 'ok', org_id: A.id }, { name: 'no workspace' }])), TenantError);
    await assert.rejects(asSystem(() => db.update('cv_teams', { id: row.id }, { org_id: A.id })), TenantError, 'not even system mode moves a row');
    const [sys] = await asSystem(() => db.insert('cv_teams', { name: 'by system', org_id: A.id }));
    assert.equal(sys.org_id, A.id);
    assert.equal((await B.run(() => db.select('cv_teams', `select=*&id=eq.${sys.id}`))).length, 0);
    // nested contexts: the inner one wins and the outer one comes back
    await A.run(async () => {
      assert.equal(tenant.currentOrg(), A.id);
      await asOrg(B.id, async () => assert.equal(tenant.currentOrg(), B.id));
      await asSystem(async () => assert.deepEqual([tenant.currentOrg(), tenant.isSystem()], [null, true]));
      assert.deepEqual([tenant.currentOrg(), tenant.isSystem()], [A.id, false]);
    });
    // two workspaces working at the same time never see each other's context
    const seen = await Promise.all([A, B, A, B].map((o, i) => o.run(async () => {
      await new Promise((r) => setTimeout(r, 5 * (4 - i)));
      const rows = await db.select('cv_channels', 'select=org_id');
      return [tenant.currentOrg(), ...rows.map((r) => r.org_id)];
    })));
    assert.deepEqual(seen, [[A.id, A.id], [B.id, B.id], [A.id, A.id], [B.id, B.id]]);
  });

  test('decrypt: Alpha\'s blob opens only inside Alpha', () => {
    assert.equal(A.run(() => decrypt(A.sealed)).password, 'ALPHA-password');
    assert.throws(() => B.run(() => decrypt(A.sealed)));
    assert.throws(() => asOrg(TEST_ORG, () => decrypt(A.sealed)));
    assert.throws(() => asSystem(() => decrypt(A.sealed)), TenantError);
    assert.throws(() => tenant.runDetached(() => decrypt(A.sealed)), TenantError);
    const aiKey = tables.cv_ai_keys.find((k) => k.id === A.ids.aiKey).enc;
    assert.throws(() => B.run(() => decrypt(aiKey)));
    const nx = tables.cv_nexlev_accounts.find((k) => k.id === A.ids.nexlev).tokens;
    assert.throws(() => B.run(() => decrypt(nx)));
    assert.equal(A.run(() => decrypt(nx)).access, 'ALPHA-access');
  });

  test('orgCache: one Map per workspace and name', () => {
    A.run(() => tenant.orgCache('t-cache').set('k', 'alpha'));
    B.run(() => assert.equal(tenant.orgCache('t-cache').get('k'), undefined));
    B.run(() => tenant.orgCache('t-cache').set('k', 'bravo'));
    A.run(() => assert.equal(tenant.orgCache('t-cache').get('k'), 'alpha'));
    A.run(() => assert.equal(tenant.orgCache('t-other').get('k'), undefined));
    tenant.dropOrgCache('t-cache', A.id);
    A.run(() => assert.equal(tenant.orgCache('t-cache').get('k'), undefined));
    B.run(() => assert.equal(tenant.orgCache('t-cache').get('k'), 'bravo'));
    orgs.invalidateOrg(B.id);
    B.run(() => assert.equal(tenant.orgCache('t-cache').get('k'), undefined));
  });

  test('table classes', () => {
    for (const t of ['cv_orgs', 'cv_accounts', 'cv_invites', 'cv_login_attempts', 'cv_login_hits', 'cv_nexlev_clients', 'cv_policy_pages', 'cv_setup']) {
      assert.ok(tenant.GLOBAL_TABLES.has(t), t);
      assert.equal(tenant.isTenantTable(t), false, t);
    }
    assert.deepEqual([...tenant.SHARED_READ_TABLES], ['cv_policy_pages']);
    assert.deepEqual([...tenant.RPC_ALLOW], ['cv_rate_hit', 'cv_login_hit', 'cv_kb_search']);
    for (const t of tenant.TENANT_TABLES) assert.equal(tenant.isTenantTable(t), true, t);
    assert.equal(tenant.isTenantTable('cv_some_new_table'), true, 'an unknown cv_ table is a tenant table (fail closed)');
    for (const t of ['users', 'CV_CHANNELS', 'cv_channels;drop', 'rpc/cv_rate_hit', '', null, undefined]) assert.equal(tenant.isTenantTable(t), false, String(t));
    assert.equal(new Set(tenant.TENANT_TABLES).size, tenant.TENANT_TABLES.length);
  });
});

describe('tenancy: crons', () => {
  let C;
  let D;
  beforeEach(() => {
    auth.invalidateKey();
    auth.invalidateSession();
    orgs.invalidateOrg();
    H.invalidateSettings();
    tables = mockDb(db, {});
    C = makeOrg(tables, 'Cron one');
    D = makeOrg(tables, 'Cron two');
  });
  const cron = (name) => call(H.handleRequest, { url: `/api/cron/${name}`, headers: { authorization: 'Bearer test-cron' } });

  test('the scheduler\'s secret is the only way in', async () => {
    for (const name of ['refresh', 'research', 'review', 'policy']) {
      assert.equal((await call(H.handleRequest, { url: `/api/cron/${name}` })).status, 401, name);
      assert.equal((await call(H.handleRequest, { url: `/api/cron/${name}`, headers: { authorization: 'Bearer nope' } })).status, 401, name);
      assert.equal((await call(H.handleRequest, { url: `/api/cron/${name}`, headers: C.headers })).status, 401, `${name}: a workspace admin`);
    }
  });

  test('refresh visits every active workspace inside its own context and writes one activity row in each', async () => {
    const paused = makeOrg(tables, 'Suspended', { status: 'suspended' });
    const r = await cron('refresh');
    assert.equal(r.status, 200);
    assert.deepEqual([r.json.orgs, r.json.done, r.json.failed], [3, 3, 0]);
    assert.deepEqual(r.json.results.map((x) => x.org).sort(), [C.id, D.id, TEST_ORG].sort());
    assert.ok(r.json.results.every((x) => x.ok && x.refreshed === 0 && x.items === undefined));
    const rows = tables.cv_activity.filter((a) => a.action === 'cron_refresh');
    assert.deepEqual(rows.map((a) => a.org_id).sort(), [C.id, D.id, TEST_ORG].sort());
    assert.ok(rows.every((a) => a.key_name === 'cron'));
    assert.ok(!rows.some((a) => a.org_id === paused.id), 'a suspended workspace is not worked on');
  });

  test('a throw in one workspace is caught and reported; the others still run', async () => {
    const select = db.select;
    db.select = async (name, q) => {
      if (tenant.currentOrg() === C.id && name === 'cv_channels') throw new Error('workspace one is broken');
      return select(name, q);
    };
    try {
      for (const name of ['refresh']) {
        const r = await cron(name);
        assert.equal(r.status, 200, name);
        assert.deepEqual([r.json.orgs, r.json.done, r.json.failed], [3, 2, 1], name);
        const byOrg = Object.fromEntries(r.json.results.map((x) => [x.org, x]));
        assert.equal(byOrg[C.id].ok, false, name);
        assert.match(byOrg[C.id].error, /workspace one is broken/, name);
        assert.equal(byOrg[D.id].ok, true, name);
        assert.equal(byOrg[TEST_ORG].ok, true, name);
        const rows = tables.cv_activity.filter((a) => a.action === `cron_${name}`);
        assert.deepEqual(rows.map((a) => a.org_id).sort(), [D.id, TEST_ORG].sort(), name);
      }
    } finally {
      db.select = select;
    }
    // the other per-workspace crons walk the same loop
    for (const name of ['research', 'review']) {
      const r = await cron(name);
      assert.deepEqual([r.status, r.json.orgs, r.json.done], [200, 3, 3], name);
      assert.deepEqual(tables.cv_activity.filter((a) => a.action === `cron_${name}`).map((a) => a.org_id).sort(), [C.id, D.id, TEST_ORG].sort(), name);
    }
  });

  test('eachOrg: context per workspace, the time is shared out, an overrun is left behind', async () => {
    const seen = [];
    const out = await tenant.runDetached(() => H.eachOrg('test', 9000, async (budgetMs, org) => {
      seen.push([tenant.currentOrg(), tenant.isSystem(), org.id, budgetMs]);
      return { n: (await db.select('cv_keys', 'select=id')).length };
    }));
    assert.equal(seen.length, 3);
    assert.ok(seen.every(([ctx, sys, id]) => ctx === id && sys === false));
    assert.deepEqual(seen.map(([, , id]) => id).sort(), [C.id, D.id, TEST_ORG].sort());
    assert.ok(seen[0][3] <= 3000 && seen[0][3] > 2900, `first share is a third of the total (${seen[0][3]})`);
    assert.ok(seen[2][3] <= 9000 && seen[2][3] > 2900, 'time a workspace did not use is passed on');
    const byOrg = Object.fromEntries(out.results.map((x) => [x.org, x]));
    assert.deepEqual([byOrg[C.id].n, byOrg[D.id].n, byOrg[TEST_ORG].n], [1, 1, 0], 'each job counted only its own workspace\'s keys');
    // a job that never returns: the cron moves on after its share + grace
    const order = [];
    const slow = await tenant.runDetached(() => H.eachOrg('test', 3600, async (_ms, org) => {
      order.push(org.id);
      if (order.length === 1) await new Promise((r) => setTimeout(r, 5000).unref());
      return {};
    }, { graceMs: 50 }));
    assert.equal(order.length, 3);
    assert.deepEqual([slow.done, slow.failed], [2, 1]);
    assert.match(slow.results.find((x) => !x.ok).error, /time budget exceeded/);
    // no time left: the rest is skipped and says so
    const none = await tenant.runDetached(() => H.eachOrg('test', 10, async () => ({})));
    assert.deepEqual([none.done, none.failed, none.results.every((x) => x.skipped && x.error === 'no_time_left')], [0, 3, true]);
    // the start of the list moves with the hour, so no workspace is always last
    const firsts = new Set();
    for (let h = 0; h < 3; h++) {
      const o = [];
      await tenant.runDetached(() => H.eachOrg('test', 9000, async (_ms, org) => { o.push(org.id); return {}; }, { now: h * 3600e3 }));
      firsts.add(o[0]);
    }
    assert.equal(firsts.size, 3);
  });

  test('the policy cron is global: system mode, shared pages, no workspace activity row; old sign-in attempts are cleared', async () => {
    tables.cv_login_attempts = [
      { id: 1, ip: '1.1.1.1', ident: 'key', ok: false, at: iso(26 * 3600e3) },
      { id: 2, ip: '1.1.1.1', ident: 'key', ok: false, at: iso(60e3) },
    ];
    globalThis.fetch = async () => { throw new Error('no network in tests'); };
    try {
      const r = await cron('policy');
      assert.equal(r.status, 200);
      assert.equal(r.json.failed, 6);
    } finally {
      globalThis.fetch = realFetch;
    }
    assert.equal((tables.cv_activity || []).filter((a) => a.action === 'cron_policy').length, 0);
    assert.deepEqual(tables.cv_login_attempts.map((a) => a.id), [2]);
  });
});
