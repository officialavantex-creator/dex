// Tenancy sweep of the existing modules (SECURITY.md). test/tenancy.test.js attacks rows by their id; this file
// covers what the sweep changed or had to prove: per-workspace settings and caches on ONE warm process, the same
// YouTube channel / Gmail in two workspaces, alerts, activity, keys, sessions, the Gmail pool, research + Claude on
// the workspace's own key, reviews and the auto-review runner, celebrate, export / backup, the per-workspace limits
// at the costly points and the cron loop. Two workspaces, Alpha (A) and Bravo (B), through the real HTTP handler.
import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { setTestEnv, mockDb, call, makeOrg, asSystem, TEST_ORG, assert429, addAccount, TEST_PASSWORD } from './helpers.js';

setTestEnv();
const { db } = await import('../lib/db.js');
const tenant = await import('../lib/tenant.js');
const auth = await import('../lib/auth.js');
const orgs = await import('../lib/orgs.js');
const { encrypt } = await import('../lib/crypto.js');
const H = await import('../lib/handler.js');
const G = await import('../lib/gmails.js');
const R = await import('../lib/review.js');
const RS = await import('../lib/research.js');
const BK = await import('../lib/backup.js');
const P = await import('../lib/policy.js');
const K = await import('../lib/ai-keys.js');
const AC = await import('../lib/account.js');

const uuid = () => crypto.randomUUID();
const iso = (msAgo = 0) => new Date(Date.now() - msAgo).toISOString();
const DAY = 86400e3;
const realFetch = globalThis.fetch;
const TOTP = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';

let tables;
let A;
let B;
let fetched; // every URL the code asked for
const api = (who, method, url, body) => call(H.handleRequest, { method, url, body, headers: who.headers });
const noNetwork = () => {
  fetched = [];
  globalThis.fetch = async (u) => {
    fetched.push(String(u));
    throw new Error('no network in tests');
  };
};

/** A YouTube that knows one channel page per @handle: `ids` = {handle: UC id}. Everything else is an empty 200. */
const ytPage = (ytId, handle) => `<meta property="og:title" content="${handle}"><script>{"externalId":"${ytId}","canonicalBaseUrl":"/@${handle}"}</script>`;
function fakeYouTube(ids, extra = () => null) {
  fetched = [];
  globalThis.fetch = async (u, o) => {
    const s = String(u);
    fetched.push(s);
    const more = extra(s, o);
    if (more) return more;
    if (s.includes('youtube.com')) {
      const handle = Object.keys(ids).find((h) => s.includes(`/@${h}`) || s.includes(`/channel/${ids[h]}`));
      return new Response(handle && s.includes('/about') ? ytPage(ids[handle], handle) : '', { status: 200 });
    }
    return new Response('{}', { status: 200 });
  };
}

/** A channel row of workspace `o` (vault sealed with that workspace's key). */
function channel(o, title, over = {}) {
  const row = {
    id: uuid(), org_id: o.id, team_id: null, title, url: `https://www.youtube.com/@${title.toLowerCase().replace(/\W+/g, '')}`, yt_id: null, handle: null,
    niche: null, status: 'active', subs: 10, views: 100, videos: 1, recent: [], notes: '', has_2fa: true, backup_left: 5, gmail_id: null,
    secrets: o.run(() => encrypt({ gmail: `${title}@example.com`, password: `${title}-pw`, recovery_email: '', recovery_phone: '', totp_secret: TOTP, backup_codes: [], other: [] })),
    archived_at: null, wasted_at: null, refreshed_at: iso(), created_at: iso(1e6), updated_at: iso(1e6), ...over,
  };
  (tables.cv_channels ||= []).push(row);
  return row;
}
const geminiKey = (o, over = {}) => {
  const row = { id: uuid(), org_id: o.id, provider: 'gemini', label: 'Gemini 1', enc: o.run(() => encrypt({ k: `AIza${o.id.replace(/-/g, '')}` })), last4: 'test', status: 'ok', status_at: iso(), status_note: null, uses: 0, created_at: iso(), ...over };
  (tables.cv_ai_keys ||= []).push(row);
  return row;
};

function seed(limitsA = {}, limitsB = {}) {
  auth.invalidateKey();
  auth.invalidateSession();
  orgs.invalidateOrg();
  H.invalidateSettings();
  tenant.dropOrgCache(); // every per-workspace cache of every module (a warm instance between two tests)
  RS.setClaudeKeySource(null);
  tables = mockDb(db, {});
  A = makeOrg(tables, 'ALPHA workspace', { limits: limitsA });
  B = makeOrg(tables, 'BRAVO workspace', { limits: limitsB });
  noNetwork();
}
const rowsOf = (name, o) => (tables[name] || []).filter((r) => r.org_id === o.id);

describe('sweep: settings and caches on one warm process', () => {
  beforeEach(() => seed());
  afterEach(() => { globalThis.fetch = realFetch; });

  test('settings: each workspace has its own rows and its own cached copy', async () => {
    assert.equal((await api(A, 'GET', '/api/settings')).json.security.clipboardClearSec, 30); // A's cache is warm now
    assert.equal((await api(A, 'PUT', '/api/settings', { security: { clipboardClearSec: 77, askKeyBeforeReveal: true }, alerts: { noUploadDays: 3 } })).status, 200);
    const b = (await api(B, 'GET', '/api/settings')).json;
    assert.deepEqual([b.security.clipboardClearSec, b.security.askKeyBeforeReveal, b.alerts.noUploadDays], [30, false, 7], 'Bravo still has the defaults');
    assert.equal((await api(B, 'PUT', '/api/settings', { security: { clipboardClearSec: 11 } })).status, 200);
    assert.equal((await api(A, 'GET', '/api/settings')).json.security.clipboardClearSec, 77, 'Bravo\'s save did not replace or evict Alpha\'s settings');
    assert.equal((await api(B, 'GET', '/api/session')).json.settings.askKeyBeforeReveal, false);
    assert.equal((await api(A, 'GET', '/api/session')).json.settings.askKeyBeforeReveal, true);
    // one 'security' row per workspace (primary key org_id + k), nothing in the default test workspace
    assert.deepEqual(tables.cv_settings.filter((s) => s.k === 'security').map((s) => s.org_id).sort(), [A.id, B.id].sort());
    assert.equal(rowsOf('cv_settings', { id: TEST_ORG }).length, 0);
    // the module-level cache is one Map per workspace: the same call, two answers
    assert.equal((await A.run(() => H.getSettings())).security.clipboardClearSec, 77);
    assert.equal((await B.run(() => H.getSettings())).security.clipboardClearSec, 11);
    await assert.rejects(async () => tenant.runDetached(() => H.getSettings()), tenant.TenantError, 'no workspace, no settings');
    await assert.rejects(async () => asSystem(() => H.getSettings()), tenant.TenantError, 'system mode has no settings of its own');
  });

  test('key and session caches: warm for Alpha, still nothing for Bravo; Bravo cannot poison them', async () => {
    const sid = tables.cv_sessions.find((s) => s.key_id === A.adminKey.id).id;
    assert.equal((await api(A, 'GET', '/api/keys')).status, 200); // both caches now hold Alpha's rows
    assert.equal(await B.run(() => auth.getKey(A.adminKey.id)), null, 'a cached key row of another workspace does not exist');
    assert.equal(await B.run(() => auth.getSession(sid)), null);
    assert.equal((await A.run(() => auth.getKey(A.adminKey.id))).id, A.adminKey.id);
    assert.equal((await api(A, 'GET', '/api/keys')).status, 200, 'Alpha still signed in after Bravo asked for its ids');
    // a cookie of Alpha is Alpha, whoever sends it: there is no way to "be" Bravo with it
    const mixed = await call(H.handleRequest, { url: '/api/session', headers: { cookie: A.cookie } });
    assert.equal(mixed.json.org.id, A.id);
  });

  test('module-level state of the swept modules: nothing but constants, functions and the two documented id caches', () => {
    // A new top-level `let` / Map / Set / array / object literal in these files must be looked at: customer data
    // belongs in orgCache(name). The allowed ones are listed with their reason.
    const allowed = {
      // cache, sessCache: keyed by an unguessable uuid, filled in system mode, read through ownRow().
      // sessLoading (2026-12-12): the session lookups under way, same key, same rows, same ownRow(); an entry is
      // gone the moment its read ends. combined: one boolean ("this database answers the one-round-trip lookup").
      'auth.js': ['cache', 'combined', 'sessCache', 'sessLoading'],
      'monetize.js': ['nxOpener'], // tests only: a function
      'research.js': ['claudeKeySource'], // tests only: a function
    };
    const files = ['handler.js', 'alerts.js', 'backup.js', 'channels-extra.js', 'exposure.js', 'gmails.js', 'monetize.js', 'policy.js', 'radar.js', 'rank.js',
      'research.js', 'review.js', 'review-auto.js', 'review-gemini.js', 'review-rubric.js', 'secret-history.js', 'youtube.js', 'auth.js'];
    for (const f of files) {
      const src = fs.readFileSync(new URL(`../lib/${f}`, import.meta.url), 'utf8');
      const found = [...src.matchAll(/^(?:export )?(?:let|var) ([A-Za-z_$][\w$]*)|^(?:export )?const ([A-Za-z_$][\w$]*) = new (?:Map|WeakMap)\(/gm)].map((m) => m[1] || m[2]);
      assert.deepEqual(found.sort(), (allowed[f] || []).sort(), `${f}: module-level state`);
      assert.ok(!/process\.env\.(ANTHROPIC|GEMINI)[A-Z_]*/.test(src), `${f}: no AI key from env`);
    }
  });
});

describe('sweep: the same channel and the same Gmail in two workspaces', () => {
  beforeEach(() => seed({ channels: 2, teams: 1, keys: 2, gmails: 3 }));
  afterEach(() => { globalThis.fetch = realFetch; });

  test('a YouTube channel Alpha has can be added by Bravo; "duplicate" is only ever about the caller\'s own vault', async () => {
    fakeYouTube({ dup: 'UCTESTdupdupdupdupdup000' });
    const a = await api(A, 'POST', '/api/channels', { url: 'https://www.youtube.com/@dup' });
    assert.equal(a.status, 201);
    const pre = await api(B, 'POST', '/api/channels/preview', { url: 'https://www.youtube.com/@dup' });
    assert.deepEqual([pre.status, pre.json.duplicate], [200, null], 'the preview does not say that somebody else has it');
    const b = await api(B, 'POST', '/api/channels', { url: 'https://www.youtube.com/@dup' });
    assert.equal(b.status, 201, 'not a duplicate: another workspace');
    assert.notEqual(b.json.channel.id, a.json.channel.id);
    const again = await api(B, 'POST', '/api/channels', { url: 'https://www.youtube.com/@dup' });
    assert.deepEqual([again.status, again.json.error, again.json.id], [409, 'duplicate', b.json.channel.id], 'its own one is named');
    assert.ok(!JSON.stringify(again.json).includes(a.json.channel.id));
    assert.deepEqual(tables.cv_channels.map((c) => [c.org_id, c.yt_id]).sort(), [[A.id, 'UCTESTdupdupdupdupdup000'], [B.id, 'UCTESTdupdupdupdupdup000']].sort());
    // the import's duplicate check reads the caller's channels only
    const imp = await api(B, 'POST', '/api/import', { rows: [{ url: 'https://www.youtube.com/@dup' }, { url: 'https://www.youtube.com/@fresh' }] });
    assert.deepEqual([imp.json.created, imp.json.skipped], [1, 1]);
    const impA = await api(A, 'POST', '/api/import', { rows: [{ url: 'https://www.youtube.com/@fresh' }] });
    assert.deepEqual([impA.json.created, impA.json.skipped], [1, 0], 'Bravo\'s @fresh is not Alpha\'s duplicate');
  });

  test('limits are per workspace: Alpha at its cap is refused, Bravo is not; an import that does not fit writes nothing', async () => {
    fakeYouTube({ one: 'UCTESTone0000000000000000'.slice(0, 24), two: 'UCTESTtwo0000000000000000'.slice(0, 24), three: 'UCTESTthree00000000000000'.slice(0, 24) });
    for (const h of ['one', 'two']) assert.equal((await api(A, 'POST', '/api/channels', { url: `https://www.youtube.com/@${h}` })).status, 201);
    const before = fetched.length;
    const third = await api(A, 'POST', '/api/channels', { url: 'https://www.youtube.com/@three' });
    assert.deepEqual([third.status, third.json], [409, { error: 'limit_reached', limit: 'channels', max: 2 }]);
    assert.equal(fetched.length, before, 'refused before YouTube was asked');
    for (const h of ['one', 'two', 'three']) assert.equal((await api(B, 'POST', '/api/channels', { url: `https://www.youtube.com/@${h}` })).status, 201, `Bravo @${h}`);
    // import: 0 channels and 0 teams left for Alpha -> refused as a whole, no team row either
    const teamsBefore = rowsOf('cv_teams', A).length;
    const imp = await api(A, 'POST', '/api/import', { rows: [{ url: 'https://www.youtube.com/@x1', team: 'Blue' }] });
    assert.deepEqual([imp.status, imp.json.limit], [409, 'channels']);
    assert.equal(rowsOf('cv_teams', A).length, teamsBefore);
    assert.equal(rowsOf('cv_channels', A).length, 2);
    // teams (cap 1) and keys (cap 2: the admin key + one more)
    assert.equal((await api(A, 'POST', '/api/teams', { name: 'Blue' })).status, 201);
    assert.deepEqual((await api(A, 'POST', '/api/teams', { name: 'Red' })).json, { error: 'limit_reached', limit: 'teams', max: 1 });
    assert.equal((await api(A, 'POST', '/api/keys', { name: 'k2', role: 'admin' })).status, 201);
    assert.deepEqual((await api(A, 'POST', '/api/keys', { name: 'k3', role: 'admin' })).json, { error: 'limit_reached', limit: 'keys', max: 2 });
    for (const n of ['T1', 'T2']) assert.equal((await api(B, 'POST', '/api/teams', { name: n })).status, 201, 'Bravo has its own count');
    assert.equal((await api(B, 'POST', '/api/teams', { name: 'Blue' })).status, 201, 'a team name Alpha uses is free in Bravo');
  });

  test('Gmail pool: the same address in both pools, each pool hands out only its own, fingerprints never match across workspaces', async () => {
    const rows = [{ email: 'shared@example.com', password: 'same-password' }, { email: 'second@example.com', password: 'pw2' }];
    const a = await api(A, 'POST', '/api/gmails/import', { rows });
    assert.deepEqual([a.status, a.json.created, a.json.skipped], [200, 2, []]);
    const b = await api(B, 'POST', '/api/gmails/import', { rows: [rows[0]] });
    assert.deepEqual([b.status, b.json.created, b.json.skipped, b.json.filled], [200, 1, [], []], 'not "already in the pool": that is Alpha\'s pool');
    const ga = rowsOf('cv_gmails', A).find((g) => g.email === 'shared@example.com');
    const gb = rowsOf('cv_gmails', B).find((g) => g.email === 'shared@example.com');
    assert.ok(ga.orig_hashes.password && gb.orig_hashes.password);
    assert.notEqual(ga.orig_hashes.password, gb.orig_hashes.password, 'same password, two workspaces, two fingerprints');
    assert.notEqual(ga.secrets, gb.secrets);
    assert.throws(() => tenant.runDetached(() => G.secretFingerprints({ password: 'x' })), tenant.TenantError, 'no fingerprint without a workspace');
    // lists and counts
    const listB = (await api(B, 'GET', '/api/gmails')).json;
    assert.deepEqual(listB.gmails.map((g) => g.email), ['shared@example.com']);
    assert.ok(!JSON.stringify(listB).includes('second@example.com'));
    assert.equal(JSON.stringify((await api(B, 'GET', '/api/overview')).json.gmails).includes('2'), false, 'Bravo\'s pool numbers do not count Alpha\'s Gmails');
    // Bravo asks for 5: it gets its own one, Alpha's two stay free
    const team = B.addTeam('Bravo team');
    const give = await api(B, 'POST', '/api/gmails/assign', { team_id: team.id, count: 5 });
    assert.equal(give.status, 200);
    assert.deepEqual(rowsOf('cv_gmails', A).map((g) => g.status), ['free', 'free']);
    assert.deepEqual(rowsOf('cv_gmails', B).map((g) => [g.status, g.team_id]), [['assigned', team.id]]);
    // Alpha's cap is 3: two more do not fit, and nothing of that import is written
    const over = await api(A, 'POST', '/api/gmails/import', { rows: [{ email: 'x1@example.com' }, { email: 'x2@example.com' }] });
    assert.deepEqual([over.status, over.json], [409, { error: 'limit_reached', limit: 'gmails', max: 3 }]);
    assert.equal(rowsOf('cv_gmails', A).length, 2);
    // a re-import in Bravo fills Bravo's row only
    const fill = await api(B, 'POST', '/api/gmails/import', { rows: [{ email: 'second@example.com', password: 'bravo-pw' }, { email: 'shared@example.com', totp_secret: TOTP }] });
    assert.deepEqual([fill.json.created, fill.json.filled.map((f) => f.email)], [1, ['shared@example.com']]);
    assert.equal(rowsOf('cv_gmails', A).find((g) => g.email === 'shared@example.com').has_2fa, false, 'Alpha\'s Gmail was not filled by Bravo\'s import');
  });
});

describe('sweep: alerts, activity, keys, sessions, celebrate', () => {
  let ca;
  let cb;
  beforeEach(() => {
    seed();
    ca = channel(A, 'AlphaChan', { has_2fa: false, status: 'monetized', mon_auto_at: iso(3600e3) });
    cb = channel(B, 'BravoChan', { has_2fa: false, status: 'monetized', mon_auto_at: iso(3600e3) });
    for (const [o, c] of [[A, ca], [B, cb]]) tables.cv_alerts = [...(tables.cv_alerts || []), { id: uuid(), org_id: o.id, channel_id: c.id, kind: 'twofa_off', severity: 'warn', message: `${c.title} has no 2FA`, created_at: iso(1e5), handled_at: null }];
  });
  afterEach(() => { globalThis.fetch = realFetch; });

  test('alerts: lists, counts and "Handled" stay inside the workspace', async () => {
    const la = (await api(A, 'GET', '/api/alerts')).json;
    assert.deepEqual([la.alerts.map((x) => x.channel_title), la.counts], [['AlphaChan'], { twofa_off: 1 }]);
    const lb = (await api(B, 'GET', '/api/alerts?kind=twofa_off')).json;
    assert.deepEqual(lb.alerts.map((x) => x.channel_title), ['BravoChan']);
    assert.equal((await api(B, 'GET', '/api/overview')).json.needsAttention, 1);
    const alphaAlert = tables.cv_alerts.find((x) => x.org_id === A.id);
    assert.equal((await api(B, 'POST', `/api/alerts/${alphaAlert.id}/handle`)).status, 404);
    assert.equal(alphaAlert.handled_at, null);
    // a settings change in Bravo recomputes Bravo's alerts only (alert rules are per workspace)
    assert.equal((await api(B, 'PUT', '/api/settings', { alerts: { twoFaOff: false } })).status, 200);
    assert.equal(tables.cv_alerts.find((x) => x.org_id === B.id).handled_at !== null, true, 'Bravo switched the rule off: its alert closed');
    assert.equal(alphaAlert.handled_at, null, 'Alpha keeps its rule and its alert');
    assert.equal((await api(A, 'GET', '/api/alerts')).json.alerts.length, 1);
  });

  test('activity: rows are written in the actor\'s workspace and read there only, with any filter', async () => {
    await api(A, 'POST', `/api/channels/${ca.id}/reveal`, { field: 'password' });
    await api(B, 'POST', `/api/channels/${ca.id}/reveal`, { field: 'password' }); // 404: not Bravo's channel
    const sumA = (await api(A, 'GET', '/api/activity')).json.summary;
    const sumB = (await api(B, 'GET', '/api/activity')).json.summary;
    assert.deepEqual([sumA.revealsToday, sumB.revealsToday], [1, 0], 'the "reveals today" tile counts one workspace');
    assert.deepEqual([sumA.activeKeys, sumB.activeKeys], [1, 1]);
    await api(B, 'POST', `/api/channels/${cb.id}/copied`, { field: 'password' });
    assert.deepEqual(rowsOf('cv_activity', A).map((x) => x.action), ['reveal_password']);
    assert.deepEqual(rowsOf('cv_activity', B).map((x) => x.action), ['copy_password']);
    for (const q of ['', `?channel=${ca.id}`, '?group=reveals', '?action=reveal', `?team=${uuid()}`, '?limit=200']) {
      const r = await api(B, 'GET', `/api/activity${q}`);
      assert.equal(r.status, 200, q);
      assert.ok(!JSON.stringify(r.json).includes('AlphaChan') && !r.json.items.some((x) => x.action === 'reveal_password'), `Bravo GET /api/activity${q}`);
    }
    // the reveal rate limit counts the workspace's own rows: 40 reveal rows in Alpha do not block Bravo's team key
    const team = B.addTeam('T');
    const k = B.addKey({ role: 'team', team_id: team.id, perms: { reveal: true } });
    cb.team_id = team.id;
    for (let i = 0; i < 40; i++) tables.cv_activity.push({ id: 1e6 + i, org_id: A.id, key_id: k.row.id, action: 'reveal_password', at: iso(1000) }); // even with Bravo's key id forged into them
    assert.equal((await call(H.handleRequest, { method: 'POST', url: `/api/channels/${cb.id}/reveal`, body: { field: 'password' }, headers: k.headers })).status, 200);
  });

  test('keys: list, exposure, edit and revoke know only the workspace\'s own keys', async () => {
    const extra = A.addKey({ role: 'admin', name: 'ALPHA second admin' });
    const lb = (await api(B, 'GET', '/api/keys')).json;
    assert.deepEqual(lb.keys.map((k) => k.id), [B.adminKey.id]);
    assert.ok(!JSON.stringify(lb).includes('ALPHA') && !JSON.stringify(lb).includes('key_hash'));
    for (const [m, u, body] of [['POST', `/api/keys/${extra.row.id}/revoke`], ['PATCH', `/api/keys/${extra.row.id}`, { name: 'mine now' }], ['GET', `/api/keys/${extra.row.id}/exposure`]]) {
      assert.equal((await api(B, m, u, body)).status, 404, `${m} ${u}`);
    }
    assert.deepEqual([extra.row.revoked_at, extra.row.name], [null, 'ALPHA second admin']);
    assert.equal((await call(H.handleRequest, { url: '/api/keys', headers: extra.headers })).status, 200, 'Alpha\'s key still works');
    // a team delete in Bravo with Alpha's team id deletes nothing
    const teamA = A.addTeam('ALPHA team');
    const teamKey = A.addKey({ role: 'team', team_id: teamA.id });
    assert.equal((await api(B, 'DELETE', `/api/teams/${teamA.id}`)).status, 404);
    assert.ok(tables.cv_keys.some((k) => k.id === teamKey.row.id) && tables.cv_teams.some((t) => t.id === teamA.id));
    const teamsB = (await api(B, 'GET', '/api/teams')).json;
    assert.deepEqual([teamsB.teams.length, teamsB.unassigned], [0, 1], 'Bravo counts its own channel only');
  });

  test('sessions: "sign out my other devices" and a key revoke end sessions of the caller\'s workspace only', async () => {
    const second = { cookie: A.session(A.adminKey) }; // Alpha's admin on a second device
    assert.equal((await api(B, 'POST', '/api/sessions/revoke-others')).status, 200);
    assert.equal((await call(H.handleRequest, { url: '/api/session', headers: second })).json.authed, true, 'Bravo\'s button did not sign Alpha out');
    assert.equal((await api(A, 'GET', '/api/session')).json.authed, true);
    assert.ok(tables.cv_sessions.every((s) => !s.revoked_at));
    assert.equal((await api(A, 'POST', '/api/sessions/revoke-others')).status, 200);
    assert.equal((await call(H.handleRequest, { url: '/api/session', headers: second })).json.authed, false);
    assert.equal((await api(A, 'GET', '/api/session')).json.authed, true, 'the asking device stays');
    assert.equal((await api(B, 'GET', '/api/session')).json.authed, true, 'Bravo is untouched');
    // sign-out writes its activity row where the session lives
    await call(H.handleRequest, { method: 'POST', url: '/api/logout', headers: B.headers });
    assert.deepEqual(tables.cv_activity.filter((x) => x.action === 'logout').map((x) => x.org_id), [B.id]);
    assert.equal((await api(A, 'GET', '/api/session')).json.authed, true);
  });

  test('"ask again before a reveal": an e-mail account proves itself with its password, counted per account in its own workspace', async () => {
    // Alpha's admin signed in by e-mail: the cv_keys row behind the account has no raw key anybody could type
    const acct = A.addKey({ role: 'admin', name: 'ALPHA owner' });
    acct.row.key_hash = 'account:' + 'ab'.repeat(32);
    tables.cv_accounts = [{ id: uuid(), org_id: A.id, key_id: acct.row.id, email_lc: 'owner@alpha.example', name: 'ALPHA owner', pw_hash: await AC.hashPassword('correct horse battery'), disabled_at: null }];
    auth.invalidateKey();
    assert.equal((await api(A, 'PUT', '/api/settings', { security: { askKeyBeforeReveal: true } })).status, 200);
    const reveal = (who, body) => call(H.handleRequest, { method: 'POST', url: `/api/channels/${ca.id}/reveal`, body: { field: 'password', ...body }, headers: who.headers });
    const none = await reveal(acct, {});
    assert.deepEqual([none.status, none.json], [403, { error: 'key_required', ask: 'password' }]);
    const ok = await reveal(acct, { password: 'correct horse battery' });
    assert.deepEqual([ok.status, ok.json.value], [200, 'AlphaChan-pw']);
    assert.equal((await reveal(acct, { key: 'correct horse battery' })).status, 200, 'a page with one box sends it as "key"');
    assert.equal((await reveal(acct, { key: A.rawKey })).status, 403, 'another key of the workspace is not the password of this person');
    // a raw-key session of the same workspace still proves itself with its key
    assert.equal((await reveal(A, { key: A.rawKey })).status, 200);
    assert.equal((await reveal(A, { key: 'correct horse battery' })).status, 403);
    // guesses are counted: 5 wrong in 10 minutes (one above already), then even the right one waits
    for (let i = 0; i < 4; i++) assert.equal((await reveal(acct, { password: `guess ${i}` })).status, 403);
    const locked = await reveal(acct, { password: 'correct horse battery' });
    assert.deepEqual([locked.status, locked.json.error], [429, 'too_many_attempts']);
    assert.equal(rowsOf('cv_activity', A).filter((x) => x.action === 'reveal_denied').length, 5);
    assert.ok(tables.cv_rate.filter((r) => r.bucket.includes(':pw:')).every((r) => r.org_id === A.id) && tables.cv_rate.some((r) => r.bucket.includes(':pw:')), 'the counter is a row of Alpha');
    assert.equal((await reveal(A, { key: A.rawKey })).status, 200, 'only that account waits');
    // Bravo never switched the setting on, and Alpha's lock is not Bravo's
    assert.equal((await call(H.handleRequest, { method: 'POST', url: `/api/channels/${cb.id}/reveal`, body: { field: 'password' }, headers: B.headers })).status, 200);
  });

  test('celebrate: a newly monetized channel is shown to its own workspace; "seen" cannot be set from outside', async () => {
    assert.deepEqual((await api(A, 'GET', '/api/celebrate')).json.channels.map((c) => c.title), ['AlphaChan']);
    assert.deepEqual((await api(B, 'GET', '/api/celebrate')).json.channels.map((c) => c.title), ['BravoChan']);
    assert.deepEqual((await api(B, 'POST', '/api/celebrate/seen', { ids: [ca.id] })).json, { ok: true, seen: 0 });
    assert.equal((tables.cv_celebrate_seen || []).length, 0);
    assert.equal((await api(B, 'POST', '/api/celebrate/seen', { ids: [cb.id, ca.id] })).json.seen, 1);
    assert.deepEqual(tables.cv_celebrate_seen.map((s) => [s.org_id, s.channel_id]), [[B.id, cb.id]]);
    assert.equal((await api(B, 'GET', '/api/celebrate')).json.channels.length, 0);
    assert.equal((await api(A, 'GET', '/api/celebrate')).json.channels.length, 1, 'Alpha has not seen its own yet');
  });
});

describe('sweep: export and backup', () => {
  beforeEach(() => {
    seed();
    channel(A, 'AlphaChan');
    channel(B, 'BravoChan');
    tables.cv_policy_pages = [{ url: 'https://support.google.com/youtube/answer/1311392', title: 'Channel monetization policies', text: 'PUBLIC POLICY TEXT', hash: 'h', checked_at: iso(), changed_at: null }];
    tables.cv_accounts = [{ id: uuid(), org_id: B.id, key_id: B.adminKey.id, email_lc: 'bravo-owner@example.com', name: 'Bravo owner', password_hash: 'HASH-OF-BRAVO' }];
    tables.cv_login_attempts = [{ id: 1, ip: '9.9.9.9', ident: 'bravo-owner@example.com', ok: false, at: iso() }];
    tables.cv_setup = [{ id: 1, org_id: B.id, at: iso() }];
  });
  afterEach(() => { globalThis.fetch = realFetch; });

  test('POST /api/export and POST /api/admin/backup: admin + password, the caller\'s rows only, no global table', async () => {
    const team = A.addTeam('ALPHA team');
    const teamKey = A.addKey({ role: 'team', team_id: team.id });
    addAccount(tables, A.adminKey, { email: 'alpha-owner@example.com' });
    for (const url of ['/api/export', '/api/admin/backup']) {
      assert.equal((await call(H.handleRequest, { method: 'POST', url, body: { password: TEST_PASSWORD }, headers: teamKey.headers })).status, 403, `${url}: a team key`);
      assert.equal((await call(H.handleRequest, { method: 'POST', url, body: { password: TEST_PASSWORD } })).status, 401, `${url}: nobody`);
      assert.deepEqual((await api(A, 'GET', url)).json, { error: 'password_required' }, `${url}: a GET carries no password and reads nothing`);
      // Bravo's password hash is another row: Alpha's admin cannot pass with a password of their own workspace only
      assert.deepEqual((await api(A, 'POST', url, { password: 'HASH-OF-BRAVO' })).json, { error: 'wrong_password' }, url);
    }
    const exp = (await api(A, 'POST', '/api/export', { password: TEST_PASSWORD })).json;
    assert.deepEqual(exp.cv_channels.map((c) => c.title), ['AlphaChan']);
    assert.ok(!/BRAVO|BravoChan|bravo-owner/.test(JSON.stringify(exp)));
    const dump = (await api(A, 'POST', '/api/admin/backup', { password: TEST_PASSWORD })).json;
    assert.deepEqual(Object.keys(dump.tables).filter((t) => tenant.GLOBAL_TABLES.has(t)), [], 'no global table, readable or not');
    for (const t of ['cv_orgs', 'cv_accounts', 'cv_invites', 'cv_setup', 'cv_policy_pages', 'cv_login_attempts', 'cv_login_hits', 'cv_sessions', 'cv_rate']) assert.ok(!(t in dump.tables), `${t} is not in a workspace's download`);
    for (const [t, rows] of Object.entries(dump.tables)) for (const r of rows) assert.equal(r.org_id, A.id, `${t}: a row of another workspace`);
    assert.ok(dump.tables.cv_channels.length === 1 && dump.tables.cv_keys.length === 2);
    assert.ok(dump.tables.cv_keys.every((k) => !('key_hash' in k)), 'a customer download has no key hash');
    assert.ok(!/BRAVO|BravoChan|bravo-owner|HASH-OF-BRAVO|PUBLIC POLICY TEXT|9\.9\.9\.9/.test(JSON.stringify(dump)));
    assert.equal(dump.errors, undefined);
    // the activity rows of both downloads are Alpha's
    assert.deepEqual(tables.cv_activity.filter((x) => ['export', 'backup_export'].includes(x.action)).map((x) => x.org_id), [A.id, A.id]);
    // the installer's backup (system mode, scripts/backup.mjs) is the only one with everything
    const all = await asSystem(() => BK.dumpTables(db));
    assert.ok(all.tables.cv_orgs.length >= 2 && all.tables.cv_accounts.length === 2 && all.tables.cv_policy_pages.length === 1);
    assert.ok(all.tables.cv_keys.every((k) => k.key_hash), 'the full backup can be restored');
    assert.deepEqual([...new Set(all.tables.cv_channels.map((c) => c.org_id))].sort(), [A.id, B.id].sort());
    for (const t of BK.BACKUP_EXCLUDED) assert.ok(!(t in all.tables), `${t} is never backed up`);
    // every table of a workspace download is a tenant table; the lists name nothing twice
    assert.ok(BK.BACKUP_TABLES.every((t) => tenant.isTenantTable(t)));
    assert.ok(BK.GLOBAL_BACKUP_TABLES.every((t) => tenant.GLOBAL_TABLES.has(t)));
  });
});

describe('sweep: research and Claude on the workspace\'s own key', () => {
  const NOW = Date.now();
  let n = 0;
  const vid = (title, views) => ({ id: 'v' + String(n++).padStart(10, '0'), title, views, published: new Date(NOW - 10 * DAY).toISOString(), dur: 600 });
  const comps = () => [
    { id: 's', title: 'Small', videos: [1, 2, 3, 4, 5].map((i) => vid('cheap house ' + i, 1000)).concat([vid('fixer upper mansion', 9000)]) },
    { id: 'b', title: 'Big', videos: [1, 2, 3, 4, 5].map((i) => vid('cheap house ' + i, 100000)).concat([vid('fixer upper castle', 900000)]) },
  ];
  let compA;
  beforeEach(() => {
    seed({ titleChecksPerDay: 2, aiCallsPerDay: 50 }, { titleChecksPerDay: 50, aiCallsPerDay: 1 });
    const stats = RS.computeStats(comps(), NOW);
    compA = { id: uuid(), org_id: A.id, niche: 'Cabins', url: 'https://www.youtube.com/@alpharival', yt_id: 'UCTESTalpharival00000000', title: 'ALPHA rival', videos: comps()[0].videos, created_at: iso(1e6), updated_at: iso(1e6) };
    tables.cv_competitors = [compA];
    tables.cv_research = [{ org_id: A.id, niche: 'cabins', label: 'Cabins', stats, own_niches: [], updated_at: iso() }, { org_id: B.id, niche: 'cabins', label: 'Cabins', stats, own_niches: [], updated_at: iso() }];
    tables.cv_research_used = [{ id: uuid(), org_id: A.id, niche: 'cabins', title: 'ALPHA used title', source: 'copy', team_id: null, created_at: iso(1e5) }];
  });
  afterEach(() => { globalThis.fetch = realFetch; RS.setClaudeKeySource(null); delete process.env.CLAUDE_MODEL; delete process.env.ANTHROPIC_API_KEY; });

  test('research data: niches, competitors, tracked titles and their by-id routes are per workspace', async () => {
    const la = (await api(A, 'GET', '/api/research')).json;
    assert.deepEqual(la.niches.map((x) => [x.key, x.competitors]), [['cabins', 1]]);
    assert.deepEqual((await api(B, 'GET', '/api/research')).json.niches, [], 'Bravo has a stats row of its own but no competitor: nothing of Alpha\'s shows');
    const nb = (await api(B, 'GET', '/api/research/niche?key=cabins')).json;
    assert.deepEqual(nb.competitors, []);
    assert.ok(!JSON.stringify(nb).includes('ALPHA'));
    for (const [m, u] of [['DELETE', `/api/research/competitors/${compA.id}`], ['POST', `/api/research/competitors/${compA.id}/refresh`], ['DELETE', `/api/research/assign/${tables.cv_research_used[0].id}`]]) {
      assert.equal((await api(B, m, u)).status, 404, `${m} ${u}`);
    }
    assert.equal(tables.cv_competitors.length, 1);
    // the same competitor in the same niche name: "already added" is about the caller's own list
    fakeYouTube({ alpharival: 'UCTESTalpharival00000000' });
    const add = await api(B, 'POST', '/api/research/competitors', { niche: 'Cabins', url: 'https://www.youtube.com/@alpharival' });
    assert.equal(add.status, 201);
    const twice = await api(B, 'POST', '/api/research/competitors', { niche: 'Cabins', url: 'https://www.youtube.com/@alpharival' });
    assert.deepEqual([twice.status, twice.json.error], [409, 'already_added']);
    assert.deepEqual(tables.cv_competitors.map((c) => c.org_id).sort(), [A.id, B.id].sort());
    // a recount in Bravo wrote Bravo's cv_research row, not Alpha's
    assert.equal(tables.cv_research.filter((r) => r.niche === 'cabins').length, 2);
    // a tracked title lands in the workspace that tracked it
    assert.equal((await api(B, 'POST', '/api/research/used', { niche: 'cabins', title: 'BRAVO tracked title' })).status, 200);
    assert.deepEqual(tables.cv_research_used.map((u) => [u.org_id, u.title]).sort(), [[A.id, 'ALPHA used title'], [B.id, 'BRAVO tracked title']].sort());
    assert.ok(!JSON.stringify((await api(A, 'GET', '/api/research/niche?key=cabins')).json).includes('BRAVO'));
  });

  test('Claude: no key = no_claude_key and no call; a call carries the caller workspace\'s key, never an env key', async () => {
    process.env.ANTHROPIC_API_KEY = 'sk-ant-FROM-ENV-MUST-NEVER-BE-USED';
    const sent = [];
    fetched = [];
    globalThis.fetch = async (u, o) => {
      fetched.push(String(u));
      if (!String(u).includes('api.anthropic.com')) throw new Error('no network in tests');
      sent.push({ key: o.headers['x-api-key'], workspace: o.headers['anthropic-workspace-id'], model: JSON.parse(o.body).model });
      return new Response(JSON.stringify({ stop_reason: 'end_turn', usage: {}, content: [{ type: 'text', text: JSON.stringify({ score: 7, verdict: 'ok', good: [], fix: [], better: ['a', 'b', 'c', 'd', 'e'] }) }] }), { status: 200 });
    };
    // 1. the real source (lib/ai-keys.js): nobody has a Claude key
    for (const o of [A, B]) {
      const r = await api(o, 'POST', '/api/research/check', { niche: 'cabins', title: 'A cheap house title' });
      assert.deepEqual([r.status, r.json.error], [409, 'no_claude_key']);
      assert.equal((await api(o, 'GET', '/api/research')).json.ai, false);
      const brief = await api(o, 'POST', '/api/research/brief', { niche: 'cabins' });
      assert.deepEqual([brief.status, brief.json.error], [409, 'no_claude_key']);
    }
    assert.deepEqual(sent, [], 'the env key was not used');
    assert.equal((tables.cv_activity || []).filter((x) => x.action === 'research_check').length, 0, 'a refused check is not counted');
    // 2. Alpha saves a Claude key (a cv_ai_keys row sealed with Alpha's key); Bravo still has none
    tables.cv_ai_keys = [{ id: uuid(), org_id: A.id, provider: 'anthropic', label: 'Claude 1', enc: A.run(() => encrypt({ k: 'sk-ant-api03-ALPHA-own-key-0000000000' })), last4: '0000', status: 'ok', status_at: iso(), uses: 0, created_at: iso() }];
    K.invalidateAiKeys(A.id);
    K.invalidateAiKeys(B.id);
    const a1 = await api(A, 'POST', '/api/research/check', { niche: 'cabins', title: 'A cheap house title' });
    assert.deepEqual([a1.status, a1.json.score], [200, 7]);
    assert.deepEqual(sent, [{ key: 'sk-ant-api03-ALPHA-own-key-0000000000', workspace: undefined, model: 'claude-sonnet-5-5' }]);
    assert.equal((await api(A, 'GET', '/api/research')).json.ai, true);
    const b1 = await api(B, 'POST', '/api/research/check', { niche: 'cabins', title: 'A cheap house title' });
    assert.deepEqual([b1.status, b1.json.error], [409, 'no_claude_key'], 'Alpha\'s key (and its warm cache) is not Bravo\'s');
    assert.equal(sent.length, 1);
    // 3. the model comes from env CLAUDE_MODEL
    process.env.CLAUDE_MODEL = 'claude-haiku-5-5';
    await api(A, 'POST', '/api/research/check', { niche: 'cabins', title: 'Another cheap house title' });
    assert.equal(sent[1].model, 'claude-haiku-5-5');
    // 4. Alpha's daily bucket (titleChecksPerDay: 2) is the workspace's, whatever key asks
    const other = A.addKey({ role: 'admin', name: 'second admin' });
    const third = await call(H.handleRequest, { method: 'POST', url: '/api/research/check', body: { niche: 'cabins', title: 'A third cheap house title' }, headers: other.headers });
    assert429(third, { error: 'limit_reached', limit: 'titleChecksPerDay', max: 2 });
    assert.equal(sent.length, 2, 'no call past the cap');
    // 5. Bravo with a key of its own: its bucket is its own (Alpha being at its cap changes nothing), aiCallsPerDay: 1
    RS.setClaudeKeySource(async () => (tenant.currentOrg() === B.id ? 'sk-ant-api03-BRAVO-own-key' : null));
    assert.equal((await api(B, 'POST', '/api/research/check', { niche: 'cabins', title: 'Bravo cheap house title' })).status, 200);
    assert.equal(sent[2].key, 'sk-ant-api03-BRAVO-own-key');
    const capped = await api(B, 'POST', '/api/research/check', { niche: 'cabins', title: 'Bravo second title' });
    assert.deepEqual([capped.status, capped.json.limit], [429, 'aiCallsPerDay']);
    assert.equal(sent.length, 3);
    // 6. a key Anthropic refuses: a clear state for the customer, not a server error
    globalThis.fetch = async () => new Response(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } }), { status: 401 });
    RS.setClaudeKeySource(async () => 'sk-ant-api03-refused');
    const tA = A.addTeam('t');
    void tA;
    orgs.invalidateOrg();
    tables.cv_orgs.find((o) => o.id === A.id).limits = { titleChecksPerDay: 50 };
    const refused = await api(A, 'POST', '/api/research/check', { niche: 'cabins', title: 'One more cheap house' });
    assert.deepEqual([refused.status, refused.json.error], [409, 'claude_key_refused']);
  });

  test('the weekly job of a workspace without competitors costs one query and calls nobody', async () => {
    let queries = 0;
    const select = db.select;
    db.select = async (...a) => { queries++; return select(...a); };
    try {
      const out = await B.run(() => RS.weeklyRefresh({ budgetMs: 5000, gapMs: 0 }));
      assert.deepEqual(out, { refreshed: 0, failed: 0, niches: 0, briefs: 0, own: { ok: 0, failed: 0 } });
      assert.equal(queries, 1);
      assert.deepEqual(fetched, []);
    } finally { db.select = select; }
    await assert.rejects(async () => tenant.runDetached(() => RS.weeklyRefresh()), tenant.TenantError);
  });
});

describe('sweep: reviews', () => {
  const feed = (cid) => `<feed><author><name>Chan</name></author>${[1, 2, 3].map((i) => `<entry><yt:videoId>vid${cid.slice(-4)}000${i}</yt:videoId><title>Video ${i}</title><published>2026-11-0${i}T00:00:00+00:00</published><media:statistics views="${i}00"/></entry>`).join('')}</feed>`;
  const reviewWorld = () => fakeYouTube({ alpha: 'UCTESTalpha0000000000000', bravo: 'UCTESTbravo0000000000000' }, (s) => {
    if (s.includes('feeds/videos.xml')) return new Response(feed(/UC[\w-]{22}/.exec(s)?.[0] || /UULP([\w-]{22})/.exec(s)?.[1] || 'x'), { status: 200 });
    if (s.includes('generativelanguage')) return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'ok' }] } }] }), { status: 200 });
    return null;
  });
  beforeEach(() => seed({ reviewsPerDay: 1 }));
  afterEach(() => { globalThis.fetch = realFetch; });

  test('a review belongs to the workspace that ran it; the daily bucket is the workspace\'s, not the key\'s', async () => {
    geminiKey(A);
    geminiKey(B);
    reviewWorld();
    const a = await api(A, 'POST', '/api/review/start', { channel: 'https://www.youtube.com/@alpha' });
    assert.equal(a.status, 200, JSON.stringify(a.json));
    assert.deepEqual(tables.cv_reviews.map((r) => [r.org_id, r.status]), [[A.id, 'running']]);
    for (const [m, u, body] of [['GET', `/api/review/${a.json.id}`], ['DELETE', `/api/review/${a.json.id}`], ['POST', `/api/review/${a.json.id}/finish`], ['POST', `/api/review/${a.json.id}/watch`, { video: a.json.sample[0].id }]]) {
      assert.equal((await api(B, m, u, body)).status, 404, `Bravo ${m} ${u}`);
    }
    assert.deepEqual((await api(B, 'GET', '/api/review')).json.reviews, []);
    assert.equal((tables.cv_review_facts || []).length, 0, 'no paid watch was started from outside');
    // Alpha's bucket is 1 a day: a SECOND admin key of Alpha does not get a review of its own
    const other = A.addKey({ role: 'admin', name: 'second admin' });
    const before = fetched.filter((u) => u.includes('generativelanguage')).length;
    const second = await call(H.handleRequest, { method: 'POST', url: '/api/review/start', body: { channel: 'https://www.youtube.com/@alpha' }, headers: other.headers });
    assert429(second, { error: 'limit_reached', limit: 'reviewsPerDay', max: 1 });
    assert.equal(rowsOf('cv_reviews', A).length, 1, 'the held place of the refused start is given back');
    assert.equal(fetched.filter((u) => u.includes('generativelanguage')).length - before <= 1, true, 'at most the preflight, never a watch');
    // Bravo: its own bucket, its own key
    const b = await api(B, 'POST', '/api/review/start', { channel: 'https://www.youtube.com/@alpha' });
    assert.equal(b.status, 200, 'the same YouTube channel, reviewed by another workspace');
    assert.deepEqual(tables.cv_reviews.map((r) => r.org_id).sort(), [A.id, B.id].sort());
  });

  test('a workspace without a Gemini key cannot start a review, whatever keys other workspaces have', async () => {
    geminiKey(A);
    reviewWorld();
    const b = await api(B, 'POST', '/api/review/start', { channel: 'https://www.youtube.com/@bravo' });
    assert.deepEqual([b.status, b.json.error], [503, 'gemini_missing']);
    assert.deepEqual(fetched, [], 'nothing was asked on Alpha\'s key');
    assert.equal((await api(B, 'GET', '/api/review')).json.gemini.ok, false);
    assert.equal((await api(A, 'GET', '/api/review')).json.gemini.ok, true);
  });

  test('auto review runner: one channel per workspace per run, only with work and a working key, inside its time', async () => {
    const fact = (v) => ({ id: v.id, title: v.title, access: 'frames+audio', voice: 'human', on_camera: true, footage: { third_party: 0, ai_generated: 0 }, commentary: 'substantial', thesis: 't', thesis_specific: true });
    const made = (o) => {
      const calls = { probe: 0, gather: [], watch: 0 };
      const deps = {
        probe: async () => { calls.probe++; return o.probe || { ok: true }; },
        gather: async (ref) => { calls.gather.push(ref); return { channel: { id: 'UCx', title: 'T' }, popularCount: 2, videos: [1, 2, 3, 4, 5, 6, 7, 8].map((i) => ({ id: `vid0000000${i}`, title: `V${i}`, views: i, publishedAt: '2026-11-01' })) }; },
        watch: async ({ video }) => { calls.watch++; return fact(video); },
        compare: async () => ({}),
        thumbs: async () => ({}),
      };
      return { calls, deps };
    };
    geminiKey(A); // the watches go through Alpha's own key pool
    const a1 = channel(A, 'Alpha one', { status: 'monetized' });
    channel(A, 'Alpha two', { status: 'monetized' });
    channel(B, 'Bravo small', { subs: 5 }); // not watched: under 1,000 subscribers, not monetized
    // Bravo: nothing to do -> no Gemini call at all, no remembered state written
    const b = made({});
    assert.deepEqual(await B.run(() => R.runAutoReview({ deps: b.deps })), { state: 'idle', detail: 'nothing due' });
    assert.deepEqual([b.calls.probe, b.calls.gather.length], [0, 0]);
    assert.equal(rowsOf('cv_settings', B).length, 0);
    // Alpha, but the cron has only 30 s left for it: nothing is started, nothing is paid
    const short = made({});
    assert.equal((await A.run(() => R.runAutoReview({ deps: short.deps, budgetMs: 30e3 }))).state, 'skipped');
    assert.deepEqual([short.calls.probe, short.calls.gather.length, (tables.cv_reviews || []).length], [0, 0, 0]);
    // Alpha, key refused: paused, remembered in Alpha's settings only
    const dead = made({ probe: { ok: false, code: 'billing' } });
    assert.equal((await A.run(() => R.runAutoReview({ deps: dead.deps }))).state, 'paused');
    assert.deepEqual([dead.calls.gather.length, rowsOf('cv_settings', A).map((s) => s.k), rowsOf('cv_settings', B).length], [0, ['review_state'], 0]);
    // Alpha with a working key: ONE of its two due channels
    const a = made({});
    const done = await A.run(() => R.runAutoReview({ deps: a.deps, budgetMs: 200e3 }));
    assert.equal(done.state, 'done');
    assert.deepEqual([a.calls.gather.length, a.calls.watch], [1, 8]);
    assert.deepEqual(tables.cv_reviews.map((r) => [r.org_id, r.channel_id, r.status, r.auto]), [[A.id, a1.id, 'done', true]]);
    assert.ok(tables.cv_review_facts.every((f) => f.org_id === A.id));
    assert.ok(tables.cv_channels.find((c) => c.id === a1.id).review_level);
    assert.equal(rowsOf('cv_reviews', B).length, 0);
    await assert.rejects(async () => tenant.runDetached(() => R.runAutoReview({ deps: a.deps })), tenant.TenantError, 'the runner needs a workspace');
  });
});

describe('sweep: crons', () => {
  const cron = (name) => call(H.handleRequest, { url: `/api/cron/${name}`, headers: { authorization: 'Bearer test-cron' } });
  beforeEach(() => seed());
  afterEach(() => { globalThis.fetch = realFetch; });

  test('review cron: per workspace, no customer text in the scheduler\'s answer, the activity row in the workspace', async () => {
    channel(A, 'Alpha secret channel name', { status: 'monetized' }); // due, but Alpha has no Gemini key
    const r = await cron('review');
    assert.equal(r.status, 200);
    const by = Object.fromEntries(r.json.results.map((x) => [x.org, x]));
    assert.deepEqual([by[A.id].state, by[B.id].state, by[TEST_ORG].state], ['paused', 'idle', 'idle']);
    assert.ok(!JSON.stringify(r.json).includes('Alpha secret'), 'channel names stay out of the cron answer');
    assert.ok(r.json.results.every((x) => x.detail === undefined));
    assert.deepEqual(tables.cv_activity.filter((x) => x.action === 'cron_review' && x.detail.includes('paused')).map((x) => x.org_id), [A.id]);
    assert.deepEqual(fetched, [], 'no key, no call');
  });

  test('refresh cron: an empty workspace costs one query; a YouTube rate limit met in one workspace spares the others', async () => {
    // every workspace has three channels and YouTube answers 429 to everything
    for (const o of [A, B, { id: TEST_ORG, run: (fn) => tenant.runAsOrg(TEST_ORG, fn) }]) for (const t of ['one', 'two', 'three']) channel(o, `${o.id.slice(0, 4)} ${t}`, { refreshed_at: null });
    fetched = [];
    globalThis.fetch = async (u) => { fetched.push(String(u)); return new Response('slow down', { status: 429 }); };
    const r = await cron('refresh');
    assert.equal(r.status, 200);
    const limited = r.json.results.filter((x) => x.limited);
    const spared = r.json.results.filter((x) => x.skipped === 'youtube_rate_limit');
    assert.deepEqual([limited.length, spared.length, r.json.failed], [1, 2, 0]);
    assert.equal(fetched.length, 3, 'three 429s in the first workspace, then nobody else is sent to YouTube');
    const failedIn = new Set(tables.cv_activity.filter((x) => x.action === 'refresh_failed').map((x) => x.org_id));
    assert.deepEqual([...failedIn], [limited[0].org], 'refresh_failed rows only where a refresh was tried');
    for (const x of spared) assert.ok(tables.cv_activity.some((a) => a.org_id === x.org && a.action === 'cron_refresh' && /skipped: YouTube rate limit/.test(a.detail)));
    assert.ok(!JSON.stringify(r.json).includes(' one'), 'no channel title in the answer');
    // a workspace with no live channel: one query, no settings read, no YouTube
    tables.cv_channels = tables.cv_channels.filter((c) => c.org_id !== B.id);
    let queries = 0;
    const select = db.select;
    db.select = async (...a) => { queries++; return select(...a); };
    try {
      const out = await B.run(() => H.refreshBatch({ actor: 'cron' }, { limit: 400, gapMs: 0 }));
      assert.deepEqual([out.refreshed, out.failed, out.items, queries], [0, 0, [], 1]);
    } finally { db.select = select; }
  });

  test('refresh: the "ads flag readable" canary is asked once per cron run, not once per workspace', async () => {
    const watch = '"playabilityStatus":{"status":"OK"} "key":"yt_ad","value":"1"';
    const world = () => fakeYouTube({ alphachan: 'UCTESTalphachan000000000', bravochan: 'UCTESTbravochan000000000' }, (s) => (s.includes('/watch?v=') ? new Response(watch, { status: 200 }) : null));
    const mk = (o, t) => channel(o, t, { status: 'monetized', subs: 5000, refreshed_at: null, recent: [{ id: 'abcdefghijk', title: 'x', views: 1, published: iso(5 * DAY) }] });
    mk(A, 'AlphaChan');
    mk(B, 'BravoChan');
    const canaries = () => fetched.filter((u) => /watch\?v=(dQw4w9WgXcQ|9bZkp7q19f0|kJQP7kiw5Fk)/.test(u)).length;
    world();
    const shared = { canary: null };
    await A.run(() => H.refreshBatch({ actor: 'cron' }, { limit: 10, gapMs: 0, nexlev: false, shared }));
    await B.run(() => H.refreshBatch({ actor: 'cron' }, { limit: 10, gapMs: 0, nexlev: false, shared }));
    assert.equal(canaries(), 1, 'one canary page for the whole run');
    assert.ok(fetched.some((u) => u.includes('alphachan') || u.includes('UCTESTalphachan')) && fetched.some((u) => u.includes('bravochan') || u.includes('UCTESTbravochan')), 'both workspaces were refreshed');
    assert.deepEqual(tables.cv_channels.map((c) => Boolean(c.refreshed_at)), [true, true]);
    // what a run learned is not kept in the module: the next run (and a batch without `shared`) asks again
    for (const o of [A, B]) {
      tables.cv_channels.forEach((c) => { c.mon_checked_at = null; c.recent = [{ id: 'abcdefghijk', title: 'x', views: 1, published: iso(5 * DAY) }]; c.status = 'monetized'; });
      world();
      await o.run(() => H.refreshBatch({ actor: 'cron' }, { limit: 10, gapMs: 0, nexlev: false }));
      assert.equal(canaries(), 1, 'asked again');
    }
  });

  test('a person\'s refresh comes out of the workspace\'s daily YouTube bucket; the cron does not', async () => {
    orgs.invalidateOrg();
    tables.cv_orgs.find((o) => o.id === A.id).limits = { ytFetchPerDay: 2 };
    fakeYouTube({ alphachan: 'UCTESTalphachan000000000' });
    const c = channel(A, 'AlphaChan');
    const other = A.addKey({ role: 'admin', name: 'second admin' });
    assert.equal((await api(A, 'POST', `/api/channels/${c.id}/refresh`)).status, 200);
    assert.equal((await call(H.handleRequest, { method: 'POST', url: '/api/channels/preview', body: { url: 'https://www.youtube.com/@alphachan' }, headers: other.headers })).status, 200);
    const before = fetched.length;
    for (const [who, m, u, body] of [[A, 'POST', `/api/channels/${c.id}/refresh`], [other, 'POST', '/api/channels/preview', { url: 'https://www.youtube.com/@alphachan' }], [A, 'POST', '/api/refresh-batch'], [A, 'POST', '/api/channels', { url: 'https://www.youtube.com/@new' }]]) {
      const r = await call(H.handleRequest, { method: m, url: u, body, headers: who.headers });
      assert429(r, { error: 'limit_reached', limit: 'ytFetchPerDay', max: 2 }, `${m} ${u}`);
    }
    assert.equal(fetched.length, before, 'refused before YouTube was asked');
    assert.equal((await api(A, 'POST', '/api/channels/preview', { url: 'not a link' })).status, 400, 'a bad link is refused before it is counted');
    // the scheduler's refresh is not a person's: it still runs for Alpha, and Bravo's bucket was never touched
    const out = await A.run(() => H.refreshBatch({ actor: 'cron' }, { limit: 10, gapMs: 0, nexlev: false }));
    assert.equal(out.refreshed, 1);
    channel(B, 'BravoChan');
    assert.equal((await api(B, 'POST', '/api/refresh-batch')).status, 200);
    assert.ok((tables.cv_rate || []).every((r) => r.org_id === A.id || r.org_id === B.id));
  });

  test('cronFirst: no workspace is always last, whatever the count and the hour of the job; greedy shares', async () => {
    const at = (day, h, m = 0) => day * DAY + h * 3600e3 + m * 60e3;
    assert.deepEqual([0, 1, 2].map((h) => H.cronFirst(h * 3600e3, 3)), [0, 1, 2], 'moves with the hour');
    assert.equal(H.cronFirst(123, 0), 0);
    for (const n of [2, 3, 4, 5, 6, 8, 12, 24, 25, 50]) {
      const daily = new Set();
      for (let d = 20000; d < 20000 + 4 * n; d++) daily.add(H.cronFirst(at(d, 21), n));
      assert.equal(daily.size, n, `a job at 21:00 every day starts with each of ${n} workspaces in turn`);
      for (let d = 20000; d < 20010; d++) assert.notEqual(H.cronFirst(at(d, 21), n), H.cronFirst(at(d, 21, 30), n), '21:00 and 21:30 start differently');
    }
    // greedy (the review cron): the first workspace gets nearly everything, the ones after it what it left
    const seen = [];
    const out = await tenant.runDetached(() => H.eachOrg('test', 9000, async (budgetMs, org) => { seen.push([org.id, budgetMs, tenant.currentOrg()]); return {}; }, { greedy: true }));
    assert.equal(out.done, 3);
    assert.ok(seen.every(([id, , ctx]) => id === ctx));
    assert.ok(seen[0][1] >= 7000 && seen[0][1] <= 7200, `first share ${seen[0][1]}`);
    assert.ok(seen[2][1] > 8000, 'nothing used: the last one still has the time');
  });

  test('policy cron: global, no AI call, no workspace key, summary from the diff', async () => {
    geminiKey(A);
    RS.setClaudeKeySource(async () => { throw new Error('a customer key was asked for by a global job'); });
    const body = (extra = '') => `<html><body><article>${'<p>Channels must add original commentary to reused material, every time.</p>'.repeat(12)}${extra}</article></body></html>`;
    let extra = '';
    fetched = [];
    globalThis.fetch = async (u) => { fetched.push(String(u)); return new Response(body(String(u).includes('1311392') ? extra : ''), { status: 200 }); };
    assert.equal((await cron('policy')).json.baseline, 6);
    extra = '<p>New: inauthentic content made from one template is not eligible for monetization.</p>';
    const second = (await cron('policy')).json;
    assert.deepEqual([second.changed, second.titles], [1, ['Channel monetization policies']]);
    const row = tables.cv_policy_pages.find((p) => p.url.includes('1311392'));
    assert.match(row.summary, /^- 1 line added, 0 lines removed\./);
    assert.ok(fetched.every((u) => u.startsWith('https://support.google.com/')), 'only the six public pages were fetched');
    assert.equal(row.org_id, undefined, 'the pages belong to no workspace');
    assert.equal((tables.cv_activity || []).filter((x) => x.action.startsWith('cron')).length, 0);
    assert.equal(typeof P.diffSummary, 'function');
    RS.setClaudeKeySource(null);
  });
});
