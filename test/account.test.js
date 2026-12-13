// E-mail + password accounts (lib/account.js, lib/routes/account.js) through the real
// HTTP handler, against the in-memory database (test/helpers.js: production request rules + imitated row-level
// security). Sign-up, sign-in, invites, joins, resets, lockouts, and the question every feature must answer:
// can one workspace reach anything of another through these routes?
import { describe, test, before, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTestEnv, mockDb, call, makeOrg } from './helpers.js';

setTestEnv();
const { db, DbError } = await import('../lib/db.js');
const auth = await import('../lib/auth.js');
const orgs = await import('../lib/orgs.js');
const { encrypt } = await import('../lib/crypto.js');
const { handleRequest, invalidateSettings } = await import('../lib/handler.js');
const account = await import('../lib/account.js');
const routes = await import('../lib/routes/account.js');

const uuid = () => crypto.randomUUID();
const iso = (msFromNow = 0) => new Date(Date.now() + msFromNow).toISOString();
const PW = 'correct horse battery'; // the password of every seeded account
const PW2 = 'a second, longer passphrase';
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const cookieOf = (r) => /^(cv_s=[^;]+)/.exec(r.headers['Set-Cookie'] || '')?.[1] || null;
// The limits before sign-in count in fixed windows that start on the clock (15 minutes, 1 hour, 1 day): a test that
// began at 11:59:59 used to send half its requests into one window and half into the next, and failed. Every test
// here therefore runs at ONE instant: Date.now() answers the moment the test began until the test is over (the
// code under test takes its `now` from Date.now()). The limits themselves are untouched; a test that wants a
// window to pass moves the counter rows back, as before.
const realNow = Date.now;
const pinClock = (at = realNow.call(Date)) => { Date.now = () => at; };
const freeClock = () => { Date.now = realNow; };

describe('accounts', () => {
  let tables;
  let A;
  let B;
  let pwHash; // scrypt of PW, made once (each hash costs real CPU)
  let ipSeq = 0;

  before(async () => {
    pwHash = await account.hashPassword(PW);
  });
  beforeEach(() => {
    pinClock();
    auth.invalidateKey();
    auth.invalidateSession();
    orgs.invalidateOrg();
    invalidateSettings();
    account.forgetWorkspace();
    tables = mockDb(db, {});
    A = makeOrg(tables, 'Alpha');
    B = makeOrg(tables, 'Bravo');
    A.adminKey.created_at = iso(-9e6); // the first admin is the oldest admin key
    B.adminKey.created_at = iso(-9e6);
  });
  afterEach(() => {
    freeClock();
  });

  /** A fresh address per call: the per-ip lockout must not leak from one request to the next unless a test wants it. */
  const freshIp = () => `10.1.${Math.floor(++ipSeq / 250)}.${(ipSeq % 250) + 1}`;
  const post = (url, body, { headers = {}, ip = freshIp() } = {}) => call(handleRequest, { method: 'POST', url, body, headers, ip });
  const get = (url, headers = {}) => call(handleRequest, { url, headers });
  const del = (url, headers = {}) => call(handleRequest, { method: 'DELETE', url, headers });
  const login = (email, password, opts) => post('/api/auth/login', { email, password }, opts);
  const authed = async (cookie) => (await get('/api/session', { cookie })).json?.authed === true;
  const rows = (name) => tables[name] || [];

  /** An account seeded straight into the tables: a key of workspace `o` + its cv_accounts row. */
  function seedAccount(o, { email, name = 'Seeded Person', role = 'admin', team_id = null, perms = {}, created_at = iso(), adminKey = false } = {}) {
    const k = adminKey ? { row: o.adminKey, headers: o.headers, cookie: o.cookie } : o.addKey({ role, team_id, perms, name });
    k.row.created_at = adminKey ? k.row.created_at : created_at;
    const recoveryCode = account.newRecoveryCode();
    const acc = { id: uuid(), org_id: o.id, key_id: k.row.id, email_lc: email, name, pw_hash: pwHash, recovery_hash: account.recoveryHash(recoveryCode), created_at: iso(), last_login_at: null, disabled_at: null, pw_changed_at: iso() };
    (tables.cv_accounts ||= []).push(acc);
    if (adminKey) o.org.owner_key_id = k.row.id; // the workspace's own admin is its owner, as after the first-run setup
    return { acc, key: k.row, headers: k.headers, cookie: k.cookie, recoveryCode, email };
  }
  function seedChannel(o, team, title) {
    const row = { id: uuid(), org_id: o.id, team_id: team?.id || null, url: `https://www.youtube.com/@${title.replace(/\s+/g, '')}`, yt_id: null, handle: `@${title.replace(/\s+/g, '')}`, title, niche: 'n', status: 'active', subs: 1, views: 1, videos: 1, recent: [], notes: '', secrets: o.run(() => encrypt({ gmail: 'x@example.com', password: 'p', recovery_email: '', recovery_phone: '', totp_secret: '', backup_codes: [], other: [] })), has_2fa: false, backup_left: 0, archived_at: null, wasted_at: null, created_at: iso(-5e6), updated_at: iso(-5e6), refreshed_at: iso(-1000) };
    (tables.cv_channels ||= []).push(row);
    return row;
  }
  const signupBody = (over = {}) => ({ workspace: 'Acme Media', name: 'Dana Lee', email: 'Dana@Example.com', password: PW, ...over });
  /** Nothing secret may sit in a log table: not a password, not a token, not a recovery code. */
  const assertNoSecretLogged = (...secrets) => {
    const hay = JSON.stringify([rows('cv_activity'), rows('cv_login_attempts')]);
    for (const s of secrets) assert.ok(s && !hay.includes(s), 'a secret was written to a log table');
  };

  /* ---------- passwords ---------- */

  test('passwords: scrypt format, verify, rules', async () => {
    assert.match(pwHash, /^scrypt\$32768\$8\$1\$[A-Za-z0-9_-]{22}\$[A-Za-z0-9_-]{43}$/);
    assert.notEqual(await account.hashPassword(PW), pwHash, 'a new salt every time');
    assert.equal(await account.verifyPassword(PW, pwHash), true);
    assert.equal(await account.verifyPassword(PW + ' ', pwHash), false);
    assert.equal(await account.verifyPassword('ｃorrect horse battery', pwHash), true, 'NFKC: the same password typed on another keyboard');
    for (const bad of ['', null, 'plain', 'scrypt$2$8$1$AAAAAAAAAAAAAAAAAAAAAA$' + 'A'.repeat(43), 'scrypt$1048576$8$1$AAAAAAAAAAAAAAAAAAAAAA$' + 'A'.repeat(43), pwHash.replace('scrypt', 'md5')])
      assert.equal(await account.verifyPassword(PW, bad), false, String(bad));
    assert.equal(await account.passwordMatches(PW, null), false, 'no account: still a full scrypt run, always false');
    assert.equal(await account.passwordMatches('', pwHash), false);
    assert.equal(await account.passwordMatches({ $ne: '' }, pwHash), false);

    const p = account.passwordProblem;
    assert.equal(p('short'), 'too_short');
    assert.equal(p('123456789'), 'too_short');
    assert.equal(p('1234567890'), null);
    assert.equal(p('x'.repeat(200)), null);
    assert.equal(p('x'.repeat(201)), 'too_long');
    assert.equal(p(12345678901), 'too_short');
    assert.equal(p('Dana@Example.com', { email: 'dana@example.com' }), 'same_as_email');
    assert.equal(p('alexander  HAMILTON', { name: 'Alexander Hamilton' }), 'same_as_name');
    assert.equal(p('acme media co', { workspace: 'Acme Media Co' }), 'same_as_workspace');
    assert.equal(p(PW, { current: PW }), 'same_as_current');
    assert.equal(p(PW, { email: 'dana@example.com', name: 'Dana Lee', workspace: 'Acme', current: PW2 }), null);
  });

  test('config: sign-up of workspaces is closed; the page learns whether the install still needs its first-run setup', async () => {
    const r = await get('/api/auth/config');
    assert.equal(r.status, 200);
    assert.deepEqual(r.json, { signupMode: 'closed', setup: false, brand: r.json.brand, passwordMin: 10, passwordMax: 200 });
    assert.equal(typeof r.json.brand, 'string');
    // no environment variable opens sign-up again
    for (const v of ['open', 'OPEN', 'invite', 'yes']) {
      process.env.SIGNUP_MODE = v;
      assert.equal((await get('/api/auth/config')).json.signupMode, 'closed', v);
    }
    delete process.env.SIGNUP_MODE;
    assert.equal(account.signupMode(), 'closed');
    assert.equal(await routes.publicRoute({}), false);
    assert.equal(await routes.route({}), false);
  });

  test('there is no route that signs a further workspace up, and no link that could', async () => {
    const n = rows('cv_orgs').length;
    for (const body of [signupBody(), signupBody({ invite: 'cvw_' + 'A'.repeat(43) })]) {
      const r = await post('/api/auth/signup', body);
      assert.deepEqual([r.status, r.json.error, cookieOf(r)], [401, 'unauthorized', null], 'not a route: it falls through to "sign in first"');
      const signedIn = await post('/api/auth/signup', body, { headers: A.headers });
      assert.deepEqual([signedIn.status, signedIn.json.error], [404, 'not_found']);
    }
    assert.equal(rows('cv_orgs').length, n);
    assert.equal(account.tokenKind('cvw_' + 'A'.repeat(43)), null, 'a workspace link is not a kind of link any more');
    assert.deepEqual([account.tokenKind(account.newToken('member')), account.tokenKind(account.newToken('reset'))], ['member', 'reset']);
    assert.equal(account.createWorkspaceInvite, undefined);
    assert.equal(account.signup, undefined);
    assert.equal(account.linkFor('https://app.example', 'workspace', 'cvw_x'), null);
  });

  /* ---------- member invites + join ---------- */

  test('member invite -> join: the key lands in the inviting workspace with exactly the invited team and perms', async () => {
    const blue = A.addTeam('Blue');
    const red = A.addTeam('Red');
    const chBlue = seedChannel(A, blue, 'Alpha Blue channel');
    const chRed = seedChannel(A, red, 'Alpha Red channel');
    const chB = seedChannel(B, B.addTeam('Blue'), 'Bravo secret channel');

    const inv = await post('/api/invites', { role: 'team', teamId: blue.id, perms: { reveal: true, add: true, bogus: true, delete: 'yes', edit: 1 }, note: 'editor', days: 3, email: 'Sam@Example.com' }, { headers: A.headers });
    assert.equal(inv.status, 201);
    assert.match(inv.json.token, /^cvm_[0-9A-Za-z]{43}$/);
    assert.equal(inv.json.link, `http://localhost/#/join/${inv.json.token}`);
    assert.deepEqual(inv.json.invite.perms, { reveal: true, copy2fa: false, add: true, edit: false, delete: false }, 'only a strict true grants');
    const row = rows('cv_invites').find((i) => i.id === inv.json.invite.id);
    assert.deepEqual([row.kind, row.org_id, row.team_id, row.role, row.created_by, row.email_lc, row.note], ['member', A.id, blue.id, 'team', A.adminKey.id, 'sam@example.com', 'editor']);
    assert.ok(Math.abs(new Date(row.expires_at) - Date.now() - 3 * 864e5) < 60e3);
    assert.ok(!JSON.stringify(tables).includes(inv.json.token), 'only the hash is stored');
    assert.ok(rows('cv_activity').some((x) => x.org_id === A.id && x.action === 'invite_created' && x.key_id === A.adminKey.id));

    const info = await post('/api/auth/join-info', { token: inv.json.token });
    assert.deepEqual(info.json, { ok: true, kind: 'member', workspace: 'Alpha', role: 'team', team: 'Blue', email: 'sam@example.com', expiresAt: row.expires_at });

    const wrongEmail = await post('/api/auth/join', { token: inv.json.token, name: 'Sam', email: 'other@example.com', password: PW });
    assert.deepEqual([wrongEmail.status, wrongEmail.json.error], [403, 'invite_invalid']);
    const weak = await post('/api/auth/join', { token: inv.json.token, name: 'Sam', email: 'sam@example.com', password: 'alpha     ' });
    assert.deepEqual([weak.status, weak.json.error], [400, 'weak_password']);
    assert.equal(row.used_at, null);

    // the request tries to choose its own workspace, role, team and permissions: all of it is ignored
    const j = await post('/api/auth/join', { token: inv.json.token, name: 'Sam Reed', email: 'sam@example.com', password: PW, org_id: B.id, org: B.id, role: 'admin', teamId: red.id, team_id: red.id, perms: { delete: true, edit: true }, is_vendor: true });
    assert.equal(j.status, 201);
    assert.match(j.json.recoveryCode, /^rc_/);
    assert.deepEqual(j.json.account, { name: 'Sam Reed', email: 'sam@example.com', role: 'team' });
    assert.equal(j.json.workspace.id, A.id);
    const acc = rows('cv_accounts').find((a) => a.email_lc === 'sam@example.com');
    const key = rows('cv_keys').find((k) => k.id === acc.key_id);
    assert.deepEqual([acc.org_id, key.org_id, key.role, key.team_id], [A.id, A.id, 'team', blue.id]);
    assert.ok(!('is_vendor' in acc));
    assert.deepEqual(key.perms, { reveal: true, copy2fa: false, add: true, edit: false, delete: false });
    assert.match(key.key_hash, /^account:/);
    assert.deepEqual([Boolean(row.used_at), row.used_by], [true, acc.id]);
    assert.ok(rows('cv_activity').some((x) => x.org_id === A.id && x.action === 'invite_used' && x.key_id === key.id));
    assert.equal(rows('cv_activity').filter((x) => x.org_id === B.id).length, 0);
    assert.equal(rows('cv_sessions').at(-1).org_id, A.id);

    // the member is a team key of Alpha: own team's channel only, nothing of Bravo, no admin pages
    const h = { cookie: cookieOf(j) };
    const s = await get('/api/session', h);
    assert.deepEqual([s.json.key.role, s.json.key.team_id, s.json.org.id], ['team', blue.id, A.id]);
    const list = await get('/api/channels', h);
    assert.equal(list.status, 200);
    const text = JSON.stringify(list.json);
    assert.ok(text.includes('Alpha Blue channel') && !text.includes('Alpha Red channel') && !text.includes('Bravo'));
    assert.equal((await get(`/api/channels/${chBlue.id}`, h)).status, 200);
    assert.equal((await get(`/api/channels/${chRed.id}`, h)).status, 404);
    assert.equal((await get(`/api/channels/${chB.id}`, h)).status, 404);
    for (const url of ['/api/keys', '/api/invites', '/api/accounts', '/api/onboarding']) assert.equal((await get(url, h)).status, 403, url);
    assert.deepEqual((await post('/api/invites', { role: 'admin' }, { headers: h })).json, { error: 'admin_only' });
    assert.equal((await post(`/api/accounts/${A.adminKey.id}/reset-link`, {}, { headers: h })).status, 403);
    assert.equal((await get('/api/account', h)).json.workspace.id, A.id);

    // single use
    const again = await post('/api/auth/join', { token: inv.json.token, name: 'Sam Two', email: 'sam2@example.com', password: PW });
    assert.deepEqual([again.status, again.json.error, cookieOf(again)], [403, 'invite_invalid', null]);
    assert.equal((await post('/api/auth/join-info', { token: inv.json.token })).status, 404);
    assertNoSecretLogged(PW, inv.json.token, j.json.recoveryCode);
  });

  test('member invite: admin role, single use in parallel, listing, deleting, expiry', async () => {
    const blue = A.addTeam('Blue');
    const adminInv = await post('/api/invites', { role: 'admin', teamId: blue.id, perms: { reveal: false } }, { headers: A.headers });
    assert.equal(adminInv.status, 201);
    assert.deepEqual([adminInv.json.invite.role, adminInv.json.invite.teamId], ['admin', null]);
    const rs = await Promise.all([1, 2, 3].map((i) => post('/api/auth/join', { token: adminInv.json.token, name: `Co ${i}`, email: `co${i}@example.com`, password: PW })));
    assert.deepEqual(rs.map((r) => r.status).sort(), [201, 403, 403]);
    assert.equal(rows('cv_accounts').length, 1);
    const key = rows('cv_keys').find((k) => k.id === rows('cv_accounts')[0].key_id);
    assert.deepEqual([key.org_id, key.role, key.team_id], [A.id, 'admin', null]);
    assert.equal(rows('cv_keys').filter((k) => k.org_id === A.id).length, 2, 'the losers left no key behind');

    const t1 = await post('/api/invites', { role: 'team', teamId: blue.id }, { headers: A.headers });
    const t2 = await post('/api/invites', { role: 'team', teamId: blue.id, note: 'x'.repeat(500) }, { headers: A.headers });
    assert.deepEqual(t1.json.invite.perms, { reveal: false, copy2fa: false, add: false, edit: false, delete: false }, 'no perms asked = none given');
    assert.equal(t2.json.invite.note.length, 200);
    assert.ok(Math.abs(new Date(t1.json.invite.expiresAt) - Date.now() - 7 * 864e5) < 60e3, 'default 7 days');
    const bInv = await post('/api/invites', { role: 'admin' }, { headers: B.headers });

    const list = await get('/api/invites', A.headers);
    assert.deepEqual(list.json.invites.map((i) => i.id).sort(), [t1.json.invite.id, t2.json.invite.id].sort(), 'pending only, own workspace only');
    assert.deepEqual(list.json.resets, []);
    assert.deepEqual(Object.keys(list.json.invites[0]).sort(), ['createdAt', 'createdBy', 'email', 'expiresAt', 'id', 'note', 'perms', 'role', 'teamId', 'teamName']);
    assert.ok(!JSON.stringify(list.json).includes(rows('cv_invites')[1].token_hash), 'the hash never leaves the server');
    assert.deepEqual([list.json.invites[0].teamName, list.json.invites[0].createdBy], ['Blue', 'Alpha admin']);

    // Bravo cannot delete Alpha's link, and does not see it
    assert.equal((await del(`/api/invites/${t1.json.invite.id}`, B.headers)).status, 404);
    assert.ok(rows('cv_invites').some((i) => i.id === t1.json.invite.id));
    assert.deepEqual((await get('/api/invites', B.headers)).json.invites.map((i) => i.id), [bInv.json.invite.id]);
    assert.equal((await del('/api/invites/not-a-uuid', A.headers)).status, 404);
    assert.equal((await del(`/api/invites/${t1.json.invite.id}`, A.headers)).status, 200);
    assert.equal((await del(`/api/invites/${t1.json.invite.id}`, A.headers)).status, 404);
    assert.equal((await post('/api/auth/join', { token: t1.json.token, name: 'Late', email: 'late@example.com', password: PW })).status, 403);

    rows('cv_invites').find((i) => i.id === t2.json.invite.id).expires_at = iso(-1000);
    assert.deepEqual((await get('/api/invites', A.headers)).json.invites, []);
    assert.equal((await post('/api/auth/join', { token: t2.json.token, name: 'Late', email: 'late@example.com', password: PW })).status, 403);

    for (const [body, status, error] of [
      [{ role: 'owner' }, 400, 'invalid_role'],
      [{}, 400, 'invalid_role'],
      [{ role: 'team' }, 400, 'team_required'],
      [{ role: 'team', teamId: 'x' }, 400, 'team_required'],
      [{ role: 'team', teamId: uuid() }, 400, 'team_required'],
      [{ role: 'admin', days: 31 }, 400, 'invalid_days'],
      [{ role: 'admin', days: 0 }, 400, 'invalid_days'],
      [{ role: 'admin', email: 'nope' }, 400, 'invalid_email'],
    ]) {
      const r = await post('/api/invites', body, { headers: A.headers });
      assert.deepEqual([r.status, r.json.error], [status, error], JSON.stringify(body));
    }
    assert.equal((await post('/api/invites', { role: 'admin', days: 30 }, { headers: A.headers })).status, 201);

    // the workspace's own cap on keys (lib/limits.js) holds for a join too, and a refused join keeps the link
    const C = makeOrg(tables, 'Capped', { limits: { keys: 2 } });
    const c1 = await post('/api/invites', { role: 'admin' }, { headers: C.headers });
    const c2 = await post('/api/invites', { role: 'admin' }, { headers: C.headers });
    assert.equal((await post('/api/auth/join', { token: c1.json.token, name: 'One', email: 'one@example.com', password: PW })).status, 201);
    const full = await post('/api/auth/join', { token: c2.json.token, name: 'Two', email: 'two@example.com', password: PW });
    assert.deepEqual([full.status, full.json, cookieOf(full)], [409, { error: 'limit_reached', limit: 'keys', max: 2 }, null]);
    assert.equal(rows('cv_keys').filter((k) => k.org_id === C.id).length, 2);
    assert.equal(rows('cv_invites').find((i) => i.id === c2.json.invite.id).used_at, null);
    // old links are swept
    rows('cv_invites')[0].expires_at = iso(-40 * 864e5);
    const before = rows('cv_invites').length;
    assert.equal(await account.purgeInvites(), 1);
    assert.equal(rows('cv_invites').length, before - 1);
  });

  /* ---------- sign-in: lockouts, no enumeration ---------- */

  test('sign-in: an unknown address and a wrong password get the same answer at the same cost', async () => {
    const known = seedAccount(A, { email: 'known@example.com', adminKey: true });
    const counted = () => {
      const c = { n: 0, by: {} };
      for (const m of ['select', 'count', 'insert', 'update', 'remove']) {
        const f = db[m];
        db[m] = (...a) => {
          c.n++;
          c.by[m] = (c.by[m] || 0) + 1;
          return f(...a);
        };
      }
      return c;
    };
    const c = counted();
    const strip = (r) => ({ status: r.status, json: r.json, cookie: cookieOf(r), type: r.headers['Content-Type'], length: r.headers['Content-Length'] });
    const wrong = await login(known.email, 'not the password!');
    const afterWrong = { ...c.by };
    const unknown = await login('nobody@example.com', 'not the password!');
    const afterUnknown = Object.fromEntries(Object.entries(c.by).map(([k, v]) => [k, v - (afterWrong[k] || 0)]));
    assert.deepEqual(strip(wrong), { status: 401, json: { error: 'bad_login' }, cookie: null, type: 'application/json; charset=utf-8', length: 21 });
    assert.deepEqual(strip(unknown), strip(wrong));
    assert.equal(Object.values(afterUnknown).reduce((a, b) => a + b, 0), Object.values(afterWrong).reduce((a, b) => a + b, 0), 'the same number of database round trips');
    for (const body of [{ email: 'not-an-address', password: PW }, { email: known.email }, { email: known.email, password: '' }, { email: known.email, password: ['x'] }, { password: PW }, {}, { email: { a: 1 }, password: { b: 2 } }, { email: known.email, password: 'x'.repeat(900) }]) {
      const r = await post('/api/auth/login', body);
      assert.deepEqual(strip(r), strip(wrong), JSON.stringify(body));
    }
    // each attempt is recorded by what was tried, never with the password
    const idents = rows('cv_login_attempts').map((a) => a.ident);
    assert.equal(new Set(idents).size, 3, 'the known address, the unknown one and "no usable address": three different hashes');
    assert.ok(idents.every((i) => /^email:[0-9a-f]{32}$/.test(i)) && !JSON.stringify(rows('cv_login_attempts')).includes('example.com'), 'a keyed hash, never the address itself');
    assert.ok(rows('cv_login_attempts').every((a) => a.ok === false));
    assertNoSecretLogged(PW, 'not the password!');
    // the known account's own workspace sees the attempts, nobody else's does
    assert.ok(rows('cv_activity').some((x) => x.org_id === A.id && x.action === 'login_failed' && x.key_id === known.key.id));
    assert.equal(rows('cv_activity').filter((x) => x.org_id !== A.id).length, 0);
    assert.equal((await login(known.email, PW)).status, 200);
  });

  test('sign-in: a disabled account, a revoked or expired key, a deleted workspace all look like a wrong password', async () => {
    const a = seedAccount(A, { email: 'a@example.com', adminKey: true });
    const generic = async (why) => {
      const r = await login(a.email, PW);
      assert.deepEqual([r.status, r.json, cookieOf(r)], [401, { error: 'bad_login' }, null], why);
    };
    assert.equal((await login(a.email, PW)).status, 200);
    a.acc.disabled_at = iso();
    await generic('disabled');
    a.acc.disabled_at = null;
    a.key.revoked_at = iso();
    await generic('revoked key');
    a.key.revoked_at = null;
    a.key.expires_at = iso(-1000);
    await generic('expired key');
    a.key.expires_at = null;
    a.key.role = 'owner';
    await generic('unknown role');
    a.key.role = 'admin';
    a.acc.org_id = B.id; // an account row pointing at a key of another workspace is nobody
    await generic('account and key of different workspaces');
    a.acc.org_id = A.id;
    A.org.status = 'deleted';
    orgs.invalidateOrg();
    await generic('deleted workspace');
    tables.cv_orgs.splice(tables.cv_orgs.indexOf(A.org), 1);
    orgs.invalidateOrg();
    await generic('workspace row gone');
  });

  test('suspended workspace: named only after a correct password; no join, no session', async () => {
    const blue = A.addTeam('Blue');
    const a = seedAccount(A, { email: 'a@example.com', adminKey: true });
    const inv = await post('/api/invites', { role: 'team', teamId: blue.id }, { headers: A.headers });
    assert.equal((await login(a.email, PW)).status, 200);
    A.org.status = 'suspended';
    orgs.invalidateOrg();
    const wrong = await login(a.email, 'wrong password 1');
    assert.deepEqual([wrong.status, wrong.json], [401, { error: 'bad_login' }], 'a wrong password does not tell that the workspace is suspended');
    const right = await login(a.email, PW);
    assert.deepEqual([right.status, right.json, cookieOf(right)], [403, { error: 'workspace_suspended' }, null]);
    assert.equal((await get('/api/account', a.headers)).status, 403);
    assert.equal((await post('/api/invites', { role: 'admin' }, { headers: a.headers })).status, 403);
    const j = await post('/api/auth/join', { token: inv.json.token, name: 'Sam', email: 'sam@example.com', password: PW });
    assert.deepEqual([j.status, j.json.error], [403, 'invite_invalid']);
    assert.equal((await post('/api/auth/join-info', { token: inv.json.token })).status, 404);
    assert.equal(rows('cv_accounts').length, 1);
    // back to active: everything works again
    A.org.status = 'active';
    orgs.invalidateOrg();
    assert.equal((await login(a.email, PW)).status, 200);
    assert.equal((await post('/api/auth/join', { token: inv.json.token, name: 'Sam', email: 'sam@example.com', password: PW })).status, 201);
  });

  test('sign-in limit per e-mail + address: counted before the password is checked, so a parallel burst gets 5 tries, not 30; the wait grows', async () => {
    const a = seedAccount(A, { email: 'victim@example.com', adminKey: true });
    const ip = '203.0.113.20';
    const burst = await Promise.all(Array.from({ length: 30 }, (_, i) => login(a.email, `guess number ${i}`, { ip })));
    assert.equal(burst.filter((r) => r.status === 401).length, account.LOGIN_LIMITS.pair[0].max, 'only 5 of 30 parallel guesses were checked at all');
    assert.equal(burst.filter((r) => r.status === 429 && r.json.error === 'locked').length, 25);
    assert.equal(rows('cv_activity').filter((x) => x.action === 'login_failed').length, 5, 'a refused request checks nothing and writes nothing');
    const locked = await login(a.email, PW, { ip });
    assert.equal(locked.status, 429, 'from that address even the right password waits');
    assert.ok(Number.isInteger(locked.json.retryAfterSec) && locked.json.retryAfterSec >= 1 && locked.json.retryAfterSec <= 900 && locked.headers['Retry-After'] === String(locked.json.retryAfterSec));
    assert.equal(cookieOf(locked), null);
    // an unknown address is limited the same way (the count is of what was tried, not of who exists)
    const ghost = await Promise.all(Array.from({ length: 12 }, () => login('ghost@example.com', 'whatever it is', { ip })));
    assert.deepEqual([ghost.filter((r) => r.status === 401).length, ghost.filter((r) => r.status === 429).length], [5, 7]);
    // the quarter hour passes: 5 more, and then the HOUR is full (10) although the quarter hour is fresh
    const pass = (...kinds) => { for (const r of rows('cv_login_hits')) if (kinds.includes(r.bucket.split(':')[0])) r.win = iso(-3 * 86400e3); };
    pass('pe0', 'ip', 'ipd', 'em');
    for (let i = 0; i < 5; i++) assert.equal((await login(a.email, `second round ${i}`, { ip })).status, 401);
    pass('pe0', 'ip', 'ipd', 'em');
    const hour = await login(a.email, PW, { ip });
    assert.deepEqual([hour.status, hour.json.error, hour.json.retryAfterSec > 0 && hour.json.retryAfterSec <= 3600], [429, 'locked', true]);
    // the hour passes: 10 more make 20 today, then the DAY is full
    pass('pe0', 'pe1', 'ip', 'ipd', 'em');
    for (let i = 0; i < 5; i++) assert.equal((await login(a.email, `third round ${i}`, { ip })).status, 401);
    pass('pe0', 'ip', 'ipd', 'em');
    for (let i = 0; i < 5; i++) assert.equal((await login(a.email, `fourth round ${i}`, { ip })).status, 401);
    pass('pe0', 'pe1', 'ip', 'ipd', 'em');
    const day = await login(a.email, PW, { ip });
    assert.deepEqual([day.status, day.json.error, day.json.retryAfterSec <= 86400], [429, 'locked', true]);
    pass('pe0', 'pe1', 'pe2', 'ip', 'ipd', 'em');
    assert.equal((await login(a.email, PW, { ip })).status, 200, 'the next day');
  });

  test('a lockout is not a weapon: failures at one address do not lock the person out elsewhere, and never block the recovery code', async () => {
    const a = seedAccount(A, { email: 'victim@example.com', adminKey: true });
    const attacker = '203.0.113.30';
    const home = '198.51.100.30';
    assert.equal((await login(a.email, PW, { ip: home })).status, 200, 'the person signs in at home once');
    for (let i = 0; i < 40; i++) await login(a.email, `guess number ${i}`, { ip: attacker }); // far past the limit
    assert.equal((await login(a.email, PW, { ip: attacker })).status, 429, 'the attacker\'s own address waits');
    assert.equal((await login(a.email, PW, { ip: home })).status, 200, 'the person at home is not affected');
    assert.equal((await login(a.email, PW, { ip: '198.51.100.31' })).status, 200, 'nor at a new address');
    // a correct password does not use up tries: many good sign-ins in a row are fine
    for (let i = 0; i < 12; i++) assert.equal((await login(a.email, PW, { ip: home })).status, 200);
    // the recovery code has its own counter: it works even from the address whose sign-in is locked
    const reset = await post('/api/auth/reset', { email: a.email, recoveryCode: a.recoveryCode, newPassword: PW2 }, { ip: attacker });
    assert.equal(reset.status, 200, 'sign-in failures do not block the way back in');
    // and wrong recovery codes do not block sign-in
    for (let i = 0; i < 8; i++) await post('/api/auth/reset', { email: a.email, recoveryCode: account.newRecoveryCode(), newPassword: PW }, { ip: home });
    assert.equal((await post('/api/auth/reset', { email: a.email, recoveryCode: reset.json.recoveryCode, newPassword: PW }, { ip: home })).status, 429, 'the code has a limit of its own (5 per e-mail and address)');
    assert.equal((await login(a.email, PW2, { ip: home })).status, 200);

    // the ceiling for one e-mail over ALL addresses: past it, only an address the account knows reaches the check
    const win = new Date(Math.floor(Date.now() / account.LOGIN_LIMITS.email.ms) * account.LOGIN_LIMITS.email.ms).toISOString();
    tables.cv_login_hits.push({ bucket: auth.hitTag('em', a.email), win, n: account.LOGIN_LIMITS.email.max + 50 });
    tables.cv_login_hits = tables.cv_login_hits.filter((r, i, all) => all.findIndex((x) => x.bucket === r.bucket && x.win === r.win) === i || r.n > 100);
    for (const r of tables.cv_login_hits) if (r.bucket === auth.hitTag('em', a.email)) r.n = account.LOGIN_LIMITS.email.max + 50;
    const stranger = await login(a.email, PW2, { ip: '192.0.2.77' });
    assert.deepEqual([stranger.status, stranger.json.error], [429, 'locked'], 'a new address waits while the e-mail is under attack from many addresses');
    assert.equal((await login(a.email, PW2, { ip: home })).status, 200, 'the right password from an address the account signed in from before is never blocked by others');
    assert.equal((await login(a.email, 'not the password!', { ip: home })).status, 401, 'and a wrong one there is still just wrong');
  });

  test('one address, many people: 30 students behind one address are not blocked by a few mistakes each; one guesser spraying is', async () => {
    const school = '203.0.113.40';
    const students = Array.from({ length: 30 }, (_, i) => seedAccount(A, { email: `student${i}@example.com` }));
    for (const s of students) for (let i = 0; i < 2; i++) assert.equal((await login(s.email, 'typo in password', { ip: school })).status, 401, 'a mistake is a 401, not a lockout');
    for (const s of students) assert.equal((await login(s.email, PW, { ip: school })).status, 200, '60 mistakes at this address and everybody still gets in');
    // a guesser at another address tries 5 passwords on each of 40 e-mails: the address is stopped long before 200 guesses
    const sprayer = '203.0.113.41';
    const out = [];
    for (let e = 0; e < 40; e++) for (let i = 0; i < 5; i++) out.push((await login(`target${e}@example.com`, `guess ${i}`, { ip: sprayer })).status);
    const checked = out.filter((s) => s === 401).length;
    assert.ok(checked < 100 && out.filter((s) => s === 429).length > 100, `${checked} guesses were checked`);
    assert.equal((await login(students[0].email, PW, { ip: school })).status, 200, 'the school is another address');
  });

  test('one-time links have their own limit per address (30 in 15 minutes), counted before the link is looked up', async () => {
    const a = seedAccount(A, { email: 'a@example.com', adminKey: true });
    const ip = '203.0.113.7';
    const tries = await Promise.all(Array.from({ length: 40 }, () => post('/api/auth/join-info', { token: account.newToken('member') }, { ip })));
    assert.deepEqual([tries.filter((r) => r.status === 404).length, tries.filter((r) => r.status === 429).length], [30, 10]);
    for (const [url, body] of [
      ['/api/auth/join-info', { token: account.newToken('member') }],
      ['/api/auth/join', { token: account.newToken('member'), name: 'X', email: 'x@example.com', password: PW }],
      ['/api/auth/reset-token', { token: account.newToken('reset'), newPassword: PW2 }],
    ]) {
      const r = await post(url, body, { ip });
      assert.deepEqual([r.status, r.json.error], [429, 'locked'], url);
    }
    assert.equal((await login(a.email, PW, { ip })).status, 200, 'sign-in by e-mail is counted separately: bad links do not lock it');
    assert.equal((await post('/api/auth/join-info', { token: account.newToken('member') }, { ip: '203.0.113.8' })).status, 404, 'another address is not locked');
    for (const r of rows('cv_login_hits')) r.win = iso(-3 * 86400e3);
    assert.equal((await post('/api/auth/join-info', { token: account.newToken('member') }, { ip })).status, 404);
  });

  test('no e-mail and no address is stored in clear by the sign-in limits; the counters cannot be reached from a workspace', async () => {
    const a = seedAccount(A, { email: 'private.person@example.com', adminKey: true });
    const ip = '203.0.113.99';
    await login(a.email, 'not the password!', { ip });
    await login(a.email, PW, { ip });
    await post('/api/auth/reset', { email: a.email, recoveryCode: account.newRecoveryCode(), newPassword: PW2 }, { ip });
    await post('/api/auth/join-info', { token: account.newToken('member') }, { ip });
    await call(handleRequest, { method: 'POST', url: '/api/login', body: { key: 'cv_ad_' + 'x'.repeat(24) }, ip });
    assert.ok(rows('cv_login_attempts').length >= 4 && rows('cv_login_hits').length >= 4);
    const stored = JSON.stringify([rows('cv_login_attempts'), rows('cv_login_hits'), rows('cv_accounts').map((x) => x.known_ips)]);
    assert.ok(!stored.includes(ip) && !stored.includes('203.0.113') && !stored.includes('private.person') && !stored.includes('example.com'), stored.slice(0, 300));
    assert.equal(a.acc.known_ips.length, 1);
    assert.match(a.acc.known_ips[0], /^[0-9a-f]{24}$/);
    // a signed-in customer cannot give a guesser fresh tries: the function and the table are system-mode only
    await assert.rejects(A.run(() => db.rpc('cv_login_hit', { p_bucket: 'x', p_win: iso(), p_n: -5 })));
    await assert.rejects(A.run(() => db.select('cv_login_hits', 'select=*')), /global|TenantError|workspace/i);
    // when the counter cannot be reached nothing is checked (fail closed), not even the right password
    const rpc = db.rpc;
    db.rpc = async () => { throw new Error('function public.cv_login_hit does not exist'); };
    try {
      const r = await login(a.email, PW, { ip });
      assert.deepEqual([r.status, r.json, cookieOf(r)], [503, { error: 'try_again' }, null]);
    } finally {
      db.rpc = rpc;
    }
  });

  test('reset by recovery code: new password, new code, every session of the key ends', async () => {
    // Dana's own workspace, as the first-run setup leaves it: an owner account that signs in by e-mail
    const dana = seedAccount(makeOrg(tables, 'Acme Media'), { email: 'dana@example.com', name: 'Dana Lee', adminKey: true });
    const su = { json: { recoveryCode: dana.recoveryCode } };
    const code = su.json.recoveryCode;
    const c1 = cookieOf(await login('dana@example.com', PW));
    const c2 = cookieOf(await login('dana@example.com', PW));
    const acc = rows('cv_accounts')[0];
    const other = seedAccount(A, { email: 'other@example.com', adminKey: true });
    assert.deepEqual([await authed(c1), await authed(c2)], [true, true]);

    const reset = (body, opts) => post('/api/auth/reset', { email: 'dana@example.com', recoveryCode: code, newPassword: PW2, ...body }, opts);
    const generic = async (body, why) => {
      const r = await reset(body);
      assert.deepEqual([r.status, r.json, cookieOf(r)], [401, { error: 'bad_reset' }, null], why);
    };
    await generic({ recoveryCode: account.newRecoveryCode() }, 'wrong code');
    await generic({ email: 'nobody@example.com' }, 'unknown address: the same answer');
    await generic({ recoveryCode: other.recoveryCode }, "somebody else's code");
    await generic({ recoveryCode: '' }, 'empty');
    await generic({ recoveryCode: { $ne: 1 } }, 'not a string');
    await generic({ email: other.email }, 'right code, wrong account');
    const weak = await reset({ newPassword: 'short' });
    assert.deepEqual([weak.status, weak.json.error, weak.json.reason], [400, 'weak_password', 'too_short']);
    // "same as your name" is only said to somebody who proved the code (it would describe the account otherwise)
    assert.deepEqual((await reset({ recoveryCode: account.newRecoveryCode(), newPassword: 'dana lee   ' })).json, { error: 'bad_reset' });
    assert.deepEqual([(await reset({ newPassword: 'acme media' })).json.reason, acc.pw_hash.length > 0], ['same_as_workspace', true]);
    assert.equal(await authed(c1), true, 'nothing happened yet');
    assert.equal(acc.recovery_hash, account.recoveryHash(code));

    for (const a of rows('cv_login_attempts')) a.at = iso(-20 * 60e3); // the failures above are not what is tested next
    const [r1, r2] = await Promise.all([reset({}), reset({})]);
    assert.deepEqual([r1.status, r2.status].sort(), [200, 401], 'the same code twice at once: one wins');
    const ok = r1.status === 200 ? r1 : r2;
    assert.match(ok.json.recoveryCode, /^rc_[0-9A-Za-z]{43}$/);
    assert.notEqual(ok.json.recoveryCode, code);
    assert.equal(cookieOf(ok), null, 'a reset does not sign in');
    auth.invalidateSession();
    assert.deepEqual([await authed(c1), await authed(c2)], [false, false]);
    assert.equal((await login('dana@example.com', PW)).status, 401);
    assert.equal((await login('dana@example.com', PW2)).status, 200);
    await generic({ newPassword: 'yet another passphrase' }, 'the old code is dead');
    assert.equal((await reset({ recoveryCode: ` ${ok.json.recoveryCode} `, newPassword: 'yet another passphrase' })).status, 200, 'the new code works (spaces around it do not matter)');
    assert.ok(rows('cv_activity').some((x) => x.org_id === acc.org_id && x.action === 'password_reset' && x.key_id === acc.key_id));
    assert.equal(other.acc.pw_hash, pwHash, "nobody else's password moved");
    assert.equal(await authed(other.cookie), true);
    assertNoSecretLogged(PW, PW2, code, ok.json.recoveryCode, 'yet another passphrase');
  });

  test('reset link: an admin makes it for a member of the same workspace; single use; first-admin rule', async () => {
    const blue = A.addTeam('Blue');
    const founder = seedAccount(A, { email: 'founder@example.com', adminKey: true, name: 'Founder' });
    const second = seedAccount(A, { email: 'second@example.com', role: 'admin', name: 'Second Admin', created_at: iso(-1000) });
    const member = seedAccount(A, { email: 'member@example.com', role: 'team', team_id: blue.id, name: 'Member', perms: { reveal: true } });
    const keyOnly = A.addKey({ role: 'team', team_id: blue.id, name: 'Raw key user' });
    const bMember = seedAccount(B, { email: 'bm@example.com', role: 'team', team_id: B.addTeam('Blue').id, name: 'Bravo Member' });
    const link = (who, keyId) => post(`/api/accounts/${keyId}/reset-link`, {}, { headers: who.headers });

    assert.deepEqual([(await link(member, founder.key.id)).status, (await link(member, member.key.id)).status], [403, 403], 'not an admin');
    assert.deepEqual((await link(founder, founder.key.id)).json, { error: 'own_account' });
    assert.deepEqual((await link(founder, keyOnly.row.id)).json, { error: 'no_account' });
    assert.equal((await link(founder, uuid())).status, 404);
    assert.equal((await link(founder, 'x')).status, 404);
    assert.deepEqual([(await link(founder, bMember.key.id)).status, (await link(B, member.key.id)).status], [404, 404], 'another workspace: not found');
    assert.deepEqual((await link(second, founder.key.id)).json, { error: 'first_admin_only' });
    assert.equal(rows('cv_invites').length, 0);

    const list = await get('/api/accounts', founder.headers);
    assert.deepEqual(list.json.accounts.map((a) => [a.email, a.role, a.isYou, a.firstAdmin, a.canReset]), [
      ['founder@example.com', 'admin', true, true, false],
      ['second@example.com', 'admin', false, false, true],
      ['member@example.com', 'team', false, false, true],
    ]);
    assert.deepEqual((await get('/api/accounts', second.headers)).json.accounts.map((a) => a.canReset), [false, false, true]);
    assert.deepEqual((await get('/api/accounts', B.headers)).json.accounts.map((a) => a.email), ['bm@example.com'], 'own workspace only');
    assert.ok(!JSON.stringify(list.json).includes('scrypt') && !JSON.stringify(list.json).includes(member.acc.recovery_hash));

    const first = await link(second, member.key.id);
    assert.equal(first.status, 201);
    assert.match(first.json.token, /^cvr_[0-9A-Za-z]{43}$/);
    assert.equal(first.json.link, `http://localhost/#/reset/${first.json.token}`);
    assert.ok(Math.abs(new Date(first.json.expiresAt) - Date.now() - 24 * 3600e3) < 60e3);
    const again = await link(founder, member.key.id);
    assert.equal(rows('cv_invites').filter((i) => i.kind === 'reset').length, 1, 'one live link per account');
    const row = rows('cv_invites')[0];
    assert.deepEqual([row.kind, row.org_id, row.account_id, row.created_by], ['reset', A.id, member.acc.id, founder.key.id]);
    assert.deepEqual((await get('/api/invites', founder.headers)).json.resets.map((r) => [r.keyId, r.name, r.email]), [[member.key.id, 'Member', 'member@example.com']]);
    assert.deepEqual((await get('/api/invites', B.headers)).json.resets, []);

    const use = (token, newPassword = PW2) => post('/api/auth/reset-token', { token, newPassword });
    assert.deepEqual((await use(first.json.token)).json, { error: 'bad_reset' }, 'the replaced link is dead');
    assert.equal((await post('/api/auth/join-info', { token: again.json.token })).json.kind, 'reset');
    assert.deepEqual((await use(again.json.token, 'short')).json.error, 'weak_password');
    assert.deepEqual((await use(again.json.token, 'member@example.com')).json.reason, 'same_as_email');
    assert.equal(row.used_at, null);
    assert.equal(await authed(member.cookie), true);
    const [u1, u2] = await Promise.all([use(again.json.token), use(again.json.token)]);
    assert.deepEqual([u1.status, u2.status].sort(), [200, 401], 'single use, also in parallel');
    const ok = u1.status === 200 ? u1 : u2;
    assert.match(ok.json.recoveryCode, /^rc_/);
    assert.notEqual(account.recoveryHash(member.recoveryCode), member.acc.recovery_hash, 'the recovery code was replaced too');
    assert.deepEqual([Boolean(row.used_at), row.used_by], [true, member.acc.id]);
    auth.invalidateSession();
    assert.equal(await authed(member.cookie), false, "the member's sessions ended");
    assert.deepEqual([await authed(founder.cookie), await authed(second.cookie)], [true, true]);
    assert.deepEqual([(await login(member.email, PW)).status, (await login(member.email, PW2)).status], [401, 200]);
    assert.deepEqual([founder.acc.pw_hash, second.acc.pw_hash, bMember.acc.pw_hash], [pwHash, pwHash, pwHash]);
    assert.ok(rows('cv_activity').some((x) => x.org_id === A.id && x.action === 'reset_link_created' && x.key_id === founder.key.id));
    assert.ok(rows('cv_activity').some((x) => x.org_id === A.id && x.action === 'password_reset' && x.key_id === member.key.id));
    assert.equal(rows('cv_activity').filter((x) => x.org_id === B.id).length, 0);

    // the first admin may make one for another admin; a link dies with its maker's rights
    const forSecond = await link(founder, second.key.id);
    assert.equal(forSecond.status, 201);
    founder.key.revoked_at = iso();
    assert.deepEqual((await use(forSecond.json.token)).json, { error: 'bad_reset' });
    assert.equal((await post('/api/auth/join-info', { token: forSecond.json.token })).status, 404);
    founder.key.revoked_at = null;
    assert.equal((await use(forSecond.json.token)).status, 200);
    assertNoSecretLogged(PW, PW2, first.json.token, again.json.token, forSecond.json.token, ok.json.recoveryCode);
  });

  /* ---------- the signed-in account ---------- */

  test('password change: needs the current one, ends the OTHER sessions, keeps this one', async () => {
    // Dana's own workspace, as the first-run setup leaves it: an owner account that signs in by e-mail
    const dana = seedAccount(makeOrg(tables, 'Acme Media'), { email: 'dana@example.com', name: 'Dana Lee', adminKey: true });
    const su = { json: { recoveryCode: dana.recoveryCode } };
    const c1 = cookieOf(await login('dana@example.com', PW));
    const c2 = cookieOf(await login('dana@example.com', PW));
    const c3 = cookieOf(await login('dana@example.com', PW));
    const acc = rows('cv_accounts')[0];
    const bystander = seedAccount(A, { email: 'by@example.com', adminKey: true });
    const change = (body, cookie = c1) => post('/api/account/password', body, { headers: { cookie } });

    assert.equal((await post('/api/account/password', { current: PW, next: PW2 })).status, 401, 'no session');
    assert.deepEqual((await change({ current: 'not my password', next: PW2 })).json, { error: 'bad_password', field: 'current' });
    assert.deepEqual((await change({ next: PW2 })).json.error, 'bad_password');
    for (const [next, reason] of [['short', 'too_short'], [PW, 'same_as_current'], ['dana@example.com', 'same_as_email'], ['Acme Media', 'same_as_workspace']])
      assert.deepEqual([(await change({ current: PW, next })).json.error, (await change({ current: PW, next })).json.reason], ['weak_password', reason], next);
    assert.deepEqual([await authed(c1), await authed(c2), await authed(c3)], [true, true, true]);

    // an admin made a reset link for this account earlier (say, an intruder who was an admin for a while)
    const staleLink = account.newToken('reset');
    (tables.cv_invites ||= []).push({ id: uuid(), kind: 'reset', token_hash: account.tokenHash(staleLink), org_id: acc.org_id, account_id: acc.id, perms: {}, created_by: acc.key_id, created_at: iso(), expires_at: iso(3600e3), used_at: null, used_by: null });
    const ok = await change({ current: PW, next: PW2 });
    assert.equal(ok.status, 200);
    assert.match(ok.json.recoveryCode, /^rc_[0-9A-Za-z]{43}$/);
    assert.deepEqual(ok.json, { ok: true, recoveryCode: ok.json.recoveryCode }, 'the NEW recovery code, shown once');
    // whoever held the old recovery code or an unused reset link is out with the old password
    assert.equal(acc.recovery_hash, account.recoveryHash(ok.json.recoveryCode));
    assert.ok(acc.recovery_changed_at);
    assert.equal((await post('/api/auth/reset', { email: 'dana@example.com', recoveryCode: su.json.recoveryCode, newPassword: 'intruder passphrase 1' })).status, 401, 'the old recovery code is dead');
    assert.equal(rows('cv_invites').filter((i) => i.kind === 'reset' && i.account_id === acc.id).length, 0, 'the unused reset link is cancelled');
    assert.equal((await post('/api/auth/reset-token', { token: staleLink, newPassword: 'intruder passphrase 2' })).status, 401);
    assert.equal(acc.pw_hash.startsWith('scrypt$'), true);
    auth.invalidateSession();
    assert.deepEqual([await authed(c1), await authed(c2), await authed(c3)], [true, false, false]);
    assert.equal(await authed(bystander.cookie), true);
    assert.equal(bystander.acc.pw_hash, pwHash);
    assert.deepEqual([(await login('dana@example.com', PW)).status, (await login('dana@example.com', PW2)).status], [401, 200]);
    assert.ok(rows('cv_activity').some((x) => x.org_id === acc.org_id && x.action === 'password_changed' && x.key_id === acc.key_id));

    // a new recovery code needs the password; the old code stops working
    assert.deepEqual((await post('/api/account/recovery', { password: PW }, { headers: { cookie: c1 } })).json.error, 'bad_password');
    const rot = await post('/api/account/recovery', { password: PW2 }, { headers: { cookie: c1 } });
    assert.equal(rot.status, 200);
    assert.match(rot.json.recoveryCode, /^rc_/);
    assert.equal(acc.recovery_hash, account.recoveryHash(rot.json.recoveryCode));
    assert.equal((await post('/api/auth/reset', { email: 'dana@example.com', recoveryCode: ok.json.recoveryCode, newPassword: 'third passphrase here' })).status, 401);
    assert.ok(rows('cv_activity').some((x) => x.org_id === acc.org_id && x.action === 'recovery_rotated'));
    assert.equal((await get('/api/account', { cookie: c1 })).json.recoveryChangedAt, acc.recovery_changed_at, 'the person can see when the code was last replaced');

    // a session made with a raw access key has no account
    assert.deepEqual((await get('/api/account', B.headers)).json, { hasAccount: false, name: 'Bravo admin', email: null, role: 'admin', teamId: null, workspace: { id: B.id, name: 'Bravo', plan: 'pilot' }, hasRecovery: false, passwordChangedAt: null, recoveryChangedAt: null, isOwner: false });
    assert.deepEqual([(await change({ current: PW, next: PW2 }, B.cookie)).status, (await change({ current: PW, next: PW2 }, B.cookie)).json.error], [409, 'no_account']);
    assert.equal((await post('/api/account/recovery', { password: PW }, { headers: B.headers })).status, 409);

    // a stolen session cannot guess the current password for long (counted per key: nobody outside can cause it)
    // The try is reserved before the password is checked: 20 guesses sent at the same moment get 5 checks, not 20.
    tables.cv_rate = (tables.cv_rate || []).filter((x) => !x.bucket.includes(':pw:')); // the wrong passwords typed above are not what is tested next
    const before = rows('cv_activity').filter((x) => x.action === 'password_check_failed').length;
    const burst = await Promise.all(Array.from({ length: 20 }, (_, i) => change({ current: `guess number ${i}`, next: 'third passphrase here' })));
    assert.deepEqual([burst.filter((x) => x.status === 403).length, burst.filter((x) => x.status === 429 && x.json.error === 'locked').length], [5, 15]);
    assert.equal(rows('cv_activity').filter((x) => x.action === 'password_check_failed').length - before, 5, 'a refused try is not checked');
    assert.deepEqual([(await change({ current: PW2, next: 'third passphrase here' })).status, (await change({ current: PW2, next: 'third passphrase here' })).json.error], [429, 'locked']);
    assert.equal(acc.pw_hash.length > 0 && (await login('dana@example.com', PW2)).status, 200, 'sign-in by e-mail is not locked by it, and the password did not change');
    // a wrong password typed in Settings is counted for the key only: it never reaches the sign-in counters of the address
    assert.ok(!rows('cv_login_attempts').some((x) => String(x.ident).startsWith('pw:')));
    assertNoSecretLogged(PW, PW2, rot.json.recoveryCode, su.json.recoveryCode);
  });

  /* ---------- the owner (cv_orgs.owner_key_id) ---------- */

  test('owner: a co-admin cannot revoke, expire, edit or reset the owner, and never inherits ownership', async () => {
    const founder = seedAccount(A, { email: 'founder@example.com', adminKey: true, name: 'Founder' });
    const second = seedAccount(A, { email: 'second@example.com', role: 'admin', name: 'Second Admin' });
    const third = seedAccount(A, { email: 'third@example.com', role: 'admin', name: 'Third Admin' });
    const patch = (who, keyId, body) => call(handleRequest, { method: 'PATCH', url: `/api/keys/${keyId}`, body, headers: who.headers });
    const revoke = (who, keyId) => post(`/api/keys/${keyId}/revoke`, {}, { headers: who.headers });
    const link = (who, keyId) => post(`/api/accounts/${keyId}/reset-link`, {}, { headers: who.headers });
    const before = JSON.stringify(founder.key);

    // every way a co-admin could end or change the owner's key
    assert.deepEqual([(await revoke(second, founder.key.id)).status, (await revoke(second, founder.key.id)).json], [403, { error: 'owner_only' }]);
    for (const body of [{ expiresDays: 0.0001 }, { expires_at: iso(60e3) }, { name: 'Renamed away' }, { perms: { reveal: false } }, { expiresDays: 30, name: 'x' }]) {
      const r = await patch(second, founder.key.id, body);
      assert.deepEqual([r.status, r.json], [403, { error: 'owner_only' }], JSON.stringify(body));
    }
    assert.deepEqual((await link(second, founder.key.id)).json, { error: 'first_admin_only' }, 'no reset link for the owner');
    assert.deepEqual((await link(second, third.key.id)).json, { error: 'first_admin_only' }, 'and none for another admin');
    assert.equal(JSON.stringify(founder.key), before, 'the owner\'s key row is untouched');
    assert.equal(await authed(founder.cookie), true);
    assert.equal(rows('cv_invites').length, 0);
    assert.equal((await login(founder.email, PW)).status, 200, 'the owner still signs in');

    // the owner cannot end their own key either: the workspace would have no owner
    assert.deepEqual((await revoke(founder, founder.key.id)).json, { error: 'cannot_revoke_own_key' });
    assert.deepEqual([(await patch(founder, founder.key.id, { expiresDays: 30 })).status, (await patch(founder, founder.key.id, { expiresDays: 30 })).json], [409, { error: 'owner_must_transfer' }]);
    assert.equal(founder.key.expires_at, null);
    assert.equal((await patch(founder, founder.key.id, { name: 'Founder B' })).status, 200, 'renaming the own key is fine');

    // Ownership is a stored fact. Even with the owner's key dead (written straight into the table here: no route
    // does it), the oldest admin that is still active is NOT the owner.
    founder.key.revoked_at = iso();
    auth.invalidateKey();
    assert.equal(A.org.owner_key_id, founder.key.id);
    assert.deepEqual((await link(second, third.key.id)).json, { error: 'first_admin_only' }, 'the next-oldest admin inherited nothing');
    const list = (await get('/api/accounts', second.headers)).json.accounts;
    assert.deepEqual(list.map((a) => [a.email, a.firstAdmin, a.owner, a.canReset, a.canMakeOwner]), [
      ['founder@example.com', true, true, false, false],
      ['second@example.com', false, false, false, false],
      ['third@example.com', false, false, false, false],
    ]);
    founder.key.revoked_at = null;
    auth.invalidateKey();
    // the owner, and only the owner, may revoke or reset another admin
    assert.equal((await link(founder, third.key.id)).status, 201);
    assert.equal((await revoke(founder, third.key.id)).status, 200);
    // another workspace's admin gets nowhere near it
    assert.ok([403, 404].includes((await revoke(B, founder.key.id)).status));
    assert.equal(founder.key.revoked_at, null);
  });

  test('owner: ownership moves only by the owner\'s own transfer, with the password, to an admin who signs in by e-mail', async () => {
    const blue = A.addTeam('Blue');
    const founder = seedAccount(A, { email: 'founder@example.com', adminKey: true, name: 'Founder' });
    const second = seedAccount(A, { email: 'second@example.com', role: 'admin', name: 'Second Admin' });
    const member = seedAccount(A, { email: 'member@example.com', role: 'team', team_id: blue.id, name: 'Member' });
    const rawAdmin = A.addKey({ role: 'admin', name: 'Raw admin key' });
    const expiring = seedAccount(A, { email: 'temp@example.com', role: 'admin', name: 'Temp Admin' });
    expiring.key.expires_at = iso(30 * 86400e3);
    const bAdmin = seedAccount(B, { email: 'b@example.com', adminKey: true });
    const give = (who, keyId, body = { password: PW }) => post(`/api/accounts/${keyId}/make-owner`, body, { headers: who.headers });

    assert.deepEqual([(await give(second, second.key.id)).status, (await give(second, second.key.id)).json], [403, { error: 'owner_only' }], 'a co-admin cannot take it');
    assert.deepEqual((await give(member, member.key.id)).json.error, 'admin_only');
    assert.deepEqual((await give(founder, second.key.id, {})).json, { error: 'bad_password', field: 'current' }, 'no password, no transfer');
    assert.deepEqual((await give(founder, second.key.id, { password: 'not the password!' })).json, { error: 'bad_password', field: 'current' });
    assert.deepEqual((await give(founder, founder.key.id)).json, { error: 'own_account' });
    for (const [target, reason] of [[member.key.id, 'not_admin'], [rawAdmin.row.id, 'no_account'], [expiring.key.id, 'key_expires']]) {
      const r = await give(founder, target);
      assert.deepEqual([r.status, r.json], [409, { error: 'not_eligible', reason }], reason);
    }
    assert.equal((await give(founder, bAdmin.key.id)).status, 404, 'a key of another workspace is not found');
    assert.equal((await give(founder, uuid())).status, 404);
    assert.deepEqual([A.org.owner_key_id, B.org.owner_key_id], [founder.key.id, bAdmin.key.id], 'nothing moved so far');
    assert.ok(!rows('cv_activity').some((x) => x.action === 'owner_transferred'));

    tables.cv_rate = (tables.cv_rate || []).filter((x) => !x.bucket.includes(':pw:'));
    const ok = await give(founder, second.key.id);
    assert.deepEqual([ok.status, ok.json], [200, { ok: true, owner: { keyId: second.key.id, name: 'Second Admin' } }]);
    assert.equal(A.org.owner_key_id, second.key.id);
    assert.equal(B.org.owner_key_id, bAdmin.key.id);
    assert.ok(rows('cv_activity').some((x) => x.org_id === A.id && x.action === 'owner_transferred' && x.key_id === founder.key.id));
    // the old owner is an ordinary admin now; the new owner has the owner's rights and protection
    assert.deepEqual((await give(founder, founder.key.id)).json, { error: 'owner_only' });
    assert.deepEqual((await post(`/api/keys/${second.key.id}/revoke`, {}, { headers: founder.headers })).json, { error: 'owner_only' });
    assert.equal((await post(`/api/accounts/${founder.key.id}/reset-link`, {}, { headers: second.headers })).status, 201);
    assert.deepEqual([(await get('/api/account', second.headers)).json.isOwner, (await get('/api/account', founder.headers)).json.isOwner], [true, false]);
    // the operator's script: names an owner where there is none; the same conditions as a transfer
    B.org.owner_key_id = null;
    assert.deepEqual((await post(`/api/accounts/${bAdmin.key.id}/reset-link`, {}, { headers: bAdmin.headers })).json, { error: 'own_account' });
    assert.deepEqual(await account.setOwnerByEmail('member@example.com'), { ok: false, reason: 'not_admin' });
    assert.deepEqual(await account.setOwnerByEmail('temp@example.com'), { ok: false, reason: 'key_expires' });
    assert.deepEqual(await account.setOwnerByEmail('nobody@example.com'), { ok: false, reason: 'no_account' });
    assert.deepEqual(await account.setOwnerByEmail('B@Example.com'), { ok: true, email: 'b@example.com', name: 'Seeded Person', orgId: B.id });
    assert.equal(B.org.owner_key_id, bAdmin.key.id);
    assertNoSecretLogged(PW);
  });

  test('join: an address that has an account in another workspace is answered exactly like a dead link', async () => {
    const admin = seedAccount(A, { email: 'admin@example.com', adminKey: true });
    seedAccount(B, { email: 'elsewhere@example.com', adminKey: true });
    const inv = await post('/api/invites', { role: 'admin' }, { headers: admin.headers });
    assert.equal(inv.status, 201);
    const strip = (r) => ({ status: r.status, json: r.json, cookie: cookieOf(r) });
    const dead = await post('/api/auth/join', { token: account.newToken('member'), name: 'Probe', email: 'free@example.com', password: PW });
    const keys = rows('cv_keys').length;
    const taken = await post('/api/auth/join', { token: inv.json.token, name: 'Probe', email: 'elsewhere@example.com', password: PW });
    assert.deepEqual(strip(taken), strip(dead), 'the same answer as a link that does not exist');
    assert.deepEqual(strip(taken), { status: 403, json: { error: 'invite_invalid' }, cookie: null });
    assert.equal(rows('cv_keys').length, keys);
    assert.equal(rows('cv_invites').find((i) => i.id === inv.json.invite.id).used_at, null, 'the link is still good for another address');
    // A workspace at its key cap cannot be used to ask for free: a taken and a free address get the SAME refusal
    A.org.limits = { keys: rows('cv_keys').filter((k) => k.org_id === A.id && !k.revoked_at).length };
    orgs.invalidateOrg(A.id);
    const fullFree = await post('/api/auth/join', { token: inv.json.token, name: 'Probe', email: 'free@example.com', password: PW });
    const fullTaken = await post('/api/auth/join', { token: inv.json.token, name: 'Probe', email: 'elsewhere@example.com', password: PW });
    assert.equal(fullFree.status, 409);
    assert.deepEqual(strip(fullTaken), strip(fullFree));
    // every refusal is counted against the address that asks
    const ip = '203.0.113.60';
    const many = [];
    for (let i = 0; i < 34; i++) many.push((await post('/api/auth/join', { token: inv.json.token, name: 'Probe', email: 'elsewhere@example.com', password: PW }, { ip })).status);
    assert.deepEqual([many.filter((x) => x === 409).length, many.filter((x) => x === 429).length], [30, 4]);
    // and the link does what it is for
    A.org.limits = {};
    orgs.invalidateOrg(A.id);
    assert.equal((await post('/api/auth/join', { token: inv.json.token, name: 'New Person', email: 'free@example.com', password: PW })).status, 201);
  });

  test('password reset: sessions end, unused reset links die; a disabled account and a deleted workspace cannot reset, a suspended one cannot sign in', async () => {
    const a = seedAccount(A, { email: 'a@example.com', adminKey: true });
    const b = seedAccount(B, { email: 'b@example.com', adminKey: true });
    const other = A.session(a.key);
    const stale = account.newToken('reset');
    (tables.cv_invites ||= []).push({ id: uuid(), kind: 'reset', token_hash: account.tokenHash(stale), org_id: A.id, account_id: a.acc.id, perms: {}, created_by: a.key.id, created_at: iso(), expires_at: iso(3600e3), used_at: null, used_by: null });
    const r = await post('/api/auth/reset', { email: a.email, recoveryCode: a.recoveryCode, newPassword: PW2 });
    assert.equal(r.status, 200);
    auth.invalidateSession();
    assert.deepEqual([await authed(a.cookie), await authed(other.replace(/^cv_s=/, 'cv_s=')), await authed(b.cookie)], [false, false, true], 'every session of that key ended, nobody else\'s');
    assert.equal(rows('cv_invites').filter((i) => i.account_id === a.acc.id && !i.used_at).length, 0, 'the unused reset link is cancelled by the reset');
    assert.equal((await post('/api/auth/reset-token', { token: stale, newPassword: 'another passphrase 3' })).status, 401);
    // disabled account: neither the code nor a signed-in change
    b.acc.disabled_at = iso();
    assert.equal((await post('/api/auth/reset', { email: b.email, recoveryCode: b.recoveryCode, newPassword: PW2 })).status, 401);
    assert.deepEqual((await post('/api/account/password', { current: PW, next: PW2 }, { headers: b.headers })).json, { error: 'no_account' });
    assert.equal(b.acc.pw_hash, pwHash);
    b.acc.disabled_at = null;
    // suspended workspace: the owner may still repair the password, but nobody gets a session
    B.org.status = 'suspended';
    orgs.invalidateOrg(B.id);
    const rs = await post('/api/auth/reset', { email: b.email, recoveryCode: b.recoveryCode, newPassword: PW2 });
    assert.deepEqual([rs.status, cookieOf(rs)], [200, null]);
    assert.deepEqual((await login(b.email, PW2)).json, { error: 'workspace_suspended' });
    // deleted workspace: nothing
    B.org.status = 'deleted';
    orgs.invalidateOrg(B.id);
    assert.equal((await post('/api/auth/reset', { email: b.email, recoveryCode: rs.json.recoveryCode, newPassword: 'another passphrase 4' })).status, 401);
    assert.equal((await login(b.email, PW2)).status, 401);
  });

  /* ---------- escalation + cross-workspace misuse ---------- */

  test('an invite never grants more than its maker has, at creation and at use', async () => {
    const blue = A.addTeam('Blue');
    const teamKey = A.addKey({ role: 'team', team_id: blue.id, perms: { reveal: true, add: true } });
    // the rule itself
    const refused = (fn, field) => assert.throws(fn, (e) => e.status === 403 && e.code === 'cannot_grant' && e.payload.field === field);
    refused(() => account.grantable(teamKey.row, 'admin', {}), 'role');
    refused(() => account.grantable(teamKey.row, 'team', { reveal: true, delete: true }), 'delete');
    refused(() => account.grantable(null, 'team', { reveal: true }), 'reveal');
    assert.deepEqual(account.grantable(teamKey.row, 'team', { reveal: true, add: true, edit: false }), { reveal: true, copy2fa: false, add: true, edit: false, delete: false });
    assert.deepEqual(account.grantable(A.adminKey, 'team', { delete: true, admin: true, role: 'admin' }), { reveal: false, copy2fa: false, add: false, edit: false, delete: true });
    assert.throws(() => account.grantable(A.adminKey, 'owner', {}), (e) => e.status === 400);
    // a team key cannot make links at all, whatever it asks for
    for (const body of [{ role: 'admin' }, { role: 'team', teamId: blue.id, perms: { reveal: true } }]) {
      const r = await post('/api/invites', body, { headers: teamKey.headers });
      assert.deepEqual([r.status, r.json], [403, { error: 'admin_only' }]);
    }
    await assert.rejects(A.run(() => account.createMemberInvite(teamKey.row, { role: 'team', teamId: blue.id })), (e) => e.status === 403);
    assert.equal(rows('cv_invites').length, 0);

    // an admin link whose maker is no longer an admin when it is used: dead
    const second = A.addKey({ role: 'admin', name: 'Second' });
    const inv = await post('/api/invites', { role: 'admin' }, { headers: second.headers });
    const teamInv = await post('/api/invites', { role: 'team', teamId: blue.id, perms: { delete: true } }, { headers: second.headers });
    const tryJoin = (token, email) => post('/api/auth/join', { token, name: 'Eve', email, password: PW });
    second.row.role = 'team';
    second.row.team_id = blue.id;
    second.row.perms = { reveal: true };
    assert.deepEqual((await tryJoin(inv.json.token, 'eve@example.com')).json, { error: 'invite_invalid' });
    assert.deepEqual((await tryJoin(teamInv.json.token, 'eve@example.com')).json, { error: 'invite_invalid' });
    second.row.role = 'admin';
    second.row.team_id = null;
    second.row.revoked_at = iso();
    assert.deepEqual((await tryJoin(inv.json.token, 'eve@example.com')).json, { error: 'invite_invalid' });
    assert.equal((await post('/api/auth/join-info', { token: inv.json.token })).status, 404);
    assert.equal(rows('cv_accounts').length, 0);
    // a stored row that says more than the rules allow is still cut down to them
    second.row.revoked_at = null;
    rows('cv_invites').find((i) => i.id === teamInv.json.invite.id).perms = { delete: true, reveal: 'yes', superuser: true };
    const j = await tryJoin(teamInv.json.token, 'eve@example.com');
    assert.equal(j.status, 201);
    assert.deepEqual(rows('cv_keys').at(-1).perms, { reveal: false, copy2fa: false, add: false, edit: false, delete: true });
    assert.deepEqual([rows('cv_keys').at(-1).role, rows('cv_keys').at(-1).team_id], ['team', blue.id]);
  });

  test('links and tokens cannot be used across workspaces or for another purpose', async () => {
    const aBlue = A.addTeam('Blue');
    const bBlue = B.addTeam('Blue');
    const aMember = seedAccount(A, { email: 'am@example.com', role: 'team', team_id: aBlue.id, name: 'Alpha Member' });
    const bMember = seedAccount(B, { email: 'bm@example.com', role: 'team', team_id: bBlue.id, name: 'Bravo Member' });

    // Bravo's admin cannot invite into Alpha's team: the team is looked up inside Bravo
    const cross = await post('/api/invites', { role: 'team', teamId: aBlue.id, org_id: A.id }, { headers: B.headers });
    assert.equal(cross.status, 400);
    assert.deepEqual((await post('/api/invites', { role: 'team', teamId: aBlue.id }, { headers: B.headers })).json, { error: 'team_required', field: 'teamId' });
    assert.equal((await call(handleRequest, { method: 'POST', url: `/api/invites?org_id=${A.id}`, body: { role: 'admin' }, headers: B.headers })).status, 400);
    assert.equal(rows('cv_invites').length, 0);

    const member = await post('/api/invites', { role: 'team', teamId: aBlue.id }, { headers: A.headers });
    const reset = await post(`/api/accounts/${aMember.key.id}/reset-link`, {}, { headers: A.headers });
    const body = { name: 'Mallory', email: 'mallory@example.com', password: PW, newPassword: PW2, workspace: 'Mallory Co' };
    const tryAll = async (token, allowed) => {
      const tries = {
        signup: () => post('/api/auth/signup', { ...body, invite: token }),
        join: () => post('/api/auth/join', { ...body, token }),
        reset: () => post('/api/auth/reset-token', { ...body, token }),
      };
      for (const [k, send] of Object.entries(tries)) {
        if (k === allowed) continue; // the one purpose the link was made for is tested elsewhere
        const r = await send();
        assert.ok((r.status === 401 || r.status === 403) && !cookieOf(r), `${k} accepted a ${allowed || 'made-up'} link: ${r.status}`);
      }
    };
    await tryAll(member.json.token, 'join');
    await tryAll(reset.json.token, 'reset');
    // a token with another kind's prefix glued on is just an unknown token
    for (const t of [member.json.token.replace('cvm_', 'cvr_'), reset.json.token.replace('cvr_', 'cvm_'), member.json.token.replace('cvm_', 'cvw_'), 'cvw_' + 'A'.repeat(43)]) await tryAll(t, null);
    assert.equal(rows('cv_accounts').length, 2, 'nobody got in');
    assert.deepEqual([aMember.acc.pw_hash, bMember.acc.pw_hash], [pwHash, pwHash]);
    assert.ok(rows('cv_invites').every((i) => i.used_at === null), 'and no link was burned by the misuse');

    // forged / corrupted rows (what a broken write somewhere else could leave behind) are refused at use
    const plant = (row) => {
      const token = account.newToken(row.kind);
      tables.cv_invites.push({ id: uuid(), token_hash: account.tokenHash(token), perms: {}, created_at: iso(), expires_at: iso(3600e3), used_at: null, used_by: null, ...row });
      return token;
    };
    const join = (token) => post('/api/auth/join', { ...body, token });
    // a link of Bravo that names Alpha's team
    assert.equal((await join(plant({ kind: 'member', org_id: B.id, team_id: aBlue.id, role: 'team', created_by: B.adminKey.id }))).status, 403);
    // a link into Alpha "made by" Bravo's admin
    assert.equal((await join(plant({ kind: 'member', org_id: A.id, team_id: aBlue.id, role: 'team', created_by: B.adminKey.id }))).status, 403);
    assert.equal((await join(plant({ kind: 'member', org_id: A.id, role: 'admin', created_by: B.adminKey.id }))).status, 403);
    // made by a team key, by nobody, for no workspace, with an unknown role
    assert.equal((await join(plant({ kind: 'member', org_id: A.id, role: 'admin', created_by: aMember.key.id }))).status, 403);
    assert.equal((await join(plant({ kind: 'member', org_id: A.id, role: 'admin', created_by: null }))).status, 403);
    assert.equal((await join(plant({ kind: 'member', org_id: null, role: 'admin', created_by: A.adminKey.id }))).status, 403);
    assert.equal((await join(plant({ kind: 'member', org_id: A.id, role: 'owner', created_by: A.adminKey.id }))).status, 403);
    assert.equal((await join(plant({ kind: 'member', org_id: A.id, role: 'team', team_id: null, created_by: A.adminKey.id }))).status, 403);
    // a reset link of Bravo that names Alpha's account, or one made by another workspace's admin
    const resetWith = (token) => post('/api/auth/reset-token', { token, newPassword: PW2 });
    assert.equal((await resetWith(plant({ kind: 'reset', org_id: B.id, account_id: aMember.acc.id, created_by: B.adminKey.id }))).status, 401);
    assert.equal((await resetWith(plant({ kind: 'reset', org_id: A.id, account_id: aMember.acc.id, created_by: B.adminKey.id }))).status, 401);
    assert.equal((await resetWith(plant({ kind: 'reset', org_id: A.id, account_id: bMember.acc.id, created_by: A.adminKey.id }))).status, 401);
    assert.equal((await resetWith(plant({ kind: 'reset', org_id: A.id, account_id: aMember.acc.id, created_by: aMember.key.id }))).status, 401);
    assert.equal(rows('cv_accounts').length, 2);
    assert.deepEqual([aMember.acc.pw_hash, bMember.acc.pw_hash], [pwHash, pwHash]);
    assert.deepEqual([await authed(aMember.cookie), await authed(bMember.cookie)], [true, true]);

    // signed-in callers: every account route answers for the caller's own workspace only
    assert.equal((await get('/api/account', aMember.headers)).json.workspace.id, A.id);
    assert.equal((await get('/api/account', bMember.headers)).json.email, 'bm@example.com');
    assert.deepEqual((await get('/api/accounts', A.headers)).json.accounts.map((a) => a.email), ['am@example.com']);
    assert.equal((await del(`/api/invites/${member.json.invite.id}`, B.headers)).status, 404);
    assert.equal((await post(`/api/accounts/${aMember.key.id}/reset-link`, {}, { headers: B.headers })).status, 404);
    // an account row that claims a key of another workspace is nobody's account
    aMember.acc.org_id = B.id;
    assert.equal((await get('/api/account', aMember.headers)).json.hasAccount, false);
    assert.equal((await post('/api/account/password', { current: PW, next: PW2 }, { headers: aMember.headers })).status, 409);
    assert.deepEqual((await get('/api/accounts', B.headers)).json.accounts.map((a) => a.email), ['bm@example.com'], 'and it is not listed where its key does not live');
    assert.equal((await login('am@example.com', PW)).status, 401);
  });

  /* ---------- what an account is NOT ---------- */

  test('the account password of a key; a reset link made by an admin of ANOTHER workspace opens nothing', async () => {
    const a = seedAccount(A, { email: 'boss@example.com', adminKey: true, name: 'Boss' });
    assert.equal(await account.verifyAccountPassword(a.key, PW), true);
    assert.equal(await account.verifyAccountPassword(a.key, PW2), false);
    assert.equal(await account.verifyAccountPassword(B.adminKey, PW), null);
    assert.equal(account.isVendorKey, undefined, 'no account is more than an account of its own workspace');
    assert.equal(account.setVendor, undefined);
    assert.ok(!('isVendor' in (await get('/api/account', a.headers)).json));
    // A row planted in cv_invites that names an account of Bravo but was "made" by Alpha's admin: nobody of
    // another workspace can make a way into this one, whatever the environment says.
    const owner = seedAccount(B, { email: 'owner@example.com', adminKey: true, name: 'Bravo Owner' });
    const token = account.newToken('reset');
    (tables.cv_invites ||= []).push({ id: uuid(), kind: 'reset', token_hash: account.tokenHash(token), org_id: B.id, account_id: owner.acc.id, perms: {}, note: 'planted', created_by: a.key.id, created_at: iso(), expires_at: iso(3600e3) });
    for (const flag of [undefined, '1']) {
      if (flag === undefined) delete process.env.VENDOR_OWNER_RESET;
      else process.env.VENDOR_OWNER_RESET = flag;
      const r = await post('/api/auth/reset-token', { token, newPassword: PW2 });
      assert.deepEqual([r.status, r.json], [401, { error: 'bad_reset' }], String(flag));
    }
    delete process.env.VENDOR_OWNER_RESET;
    assert.equal(owner.acc.pw_hash, pwHash);
    assert.equal(account.linkFor('https://app.example.com', 'member', 'cvm_x'), 'https://app.example.com/#/join/cvm_x');
    assert.equal(account.linkFor(null, 'member', 'cvm_x'), null);
  });
});
