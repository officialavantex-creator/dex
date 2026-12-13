// lib/lifecycle.js: export (secrets in clear), delete + purge after 7 days, activity retention. Each of the
// three asks for the account password again.
import { describe, test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import zlib from 'node:zlib';
import nodeCrypto from 'node:crypto';
import { setTestEnv, mockDb, call, makeOrg, assert429 } from './helpers.js';

setTestEnv();
const { db } = await import('../lib/db.js');
const { runDetached, TENANT_TABLES } = await import('../lib/tenant.js');
const auth = await import('../lib/auth.js');
const orgs = await import('../lib/orgs.js');
const { encrypt } = await import('../lib/crypto.js');
const { handleRequest, invalidateSettings } = await import('../lib/handler.js');
const lifecycle = await import('../lib/lifecycle.js');

const T0 = Date.UTC(2027, 0, 10, 12, 0, 0);
const MIN = 60000;
const DAY = 86400000;
const uuid = () => nodeCrypto.randomUUID();
const at = (ms = 0) => new Date(T0 + ms).toISOString();

/** A stored password hash in the documented format, made here without lib/account.js (N = 2^14 keeps tests fast). */
function pwHash(password, { N = 2 ** 14, r = 8, p = 1 } = {}) {
  const salt = nodeCrypto.randomBytes(16);
  const key = nodeCrypto.scryptSync(password.normalize('NFKC'), salt, 32, { N, r, p, maxmem: 256 * N * r * p });
  return ['scrypt', N, r, p, salt.toString('base64url'), key.toString('base64url')].join('$');
}
const PW_A = 'alpha correct horse battery';
const PW_B = 'bravo different passphrase';
const HASH_A = pwHash(PW_A);
const HASH_B = pwHash(PW_B);

function allKeys(v, out = new Set()) {
  if (Array.isArray(v)) v.forEach((x) => allKeys(x, out));
  else if (v && typeof v === 'object') {
    for (const [k, x] of Object.entries(v)) {
      out.add(k);
      allKeys(x, out);
    }
  }
  return out;
}

describe('workspace lifecycle', () => {
  let tables;
  let A; // admin signs in by e-mail: has an account and a password
  let B; // another customer, also with an account
  let K; // a customer whose admin uses a raw access key
  let accA;
  let ids;

  const addAccount = (org, key, pw_hash, extra = {}) => {
    const row = { id: uuid(), org_id: org.id, key_id: key.id, email_lc: `${org.org.name.toLowerCase()}@example.com`, name: `${org.org.name} Owner`, pw_hash, recovery_hash: 'r'.repeat(64), created_at: at(), last_login_at: null, disabled_at: null, ...extra };
    tables.cv_accounts.push(row);
    return row;
  };
  const post = (o, path, body, headers = o.headers) => call(handleRequest, { method: 'POST', url: path, body, headers });
  const orgRow = (o) => tables.cv_orgs.find((r) => r.id === o.id);
  const activityOf = (o, action) => tables.cv_activity.filter((r) => r.org_id === o.id && (!action || r.action === action));

  beforeEach((t) => {
    t.mock.timers.enable({ apis: ['Date'], now: T0 });
    auth.invalidateKey();
    auth.invalidateSession();
    orgs.invalidateOrg();
    invalidateSettings();
    tables = mockDb(db, { cv_accounts: [], cv_invites: [], cv_activity: [], cv_settings: [], cv_rate: [] });
    A = makeOrg(tables, 'Alpha');
    B = makeOrg(tables, 'Bravo');
    K = makeOrg(tables, 'Kilo');
    accA = addAccount(A, A.adminKey, HASH_A);
    addAccount(B, B.adminKey, HASH_B);
    ids = { chA: uuid(), chB: uuid(), gmA: uuid(), teamA: A.addTeam('Blue').id };
    A.run(() => {
      tables.cv_gmails = [{ id: ids.gmA, org_id: A.id, email: 'alpha.box@gmail.com', status: 'in_use', secrets: encrypt({ password: 'GM-ALPHA-PASS', totp_secret: 'ALPHATOTPSECRET' }) }];
      tables.cv_channels = [
        { id: ids.chA, org_id: A.id, title: 'Alpha Channel', url: 'https://youtube.com/@alpha', team_id: ids.teamA, secrets: encrypt({ gmail: 'alpha.box@gmail.com', password: 'YT-ALPHA-PASS', backup_codes: ['1111 2222'] }) },
        { id: uuid(), org_id: A.id, title: 'Alpha Empty', url: 'https://youtube.com/@alpha2', secrets: null },
      ];
      tables.cv_channel_secret_history = [{ id: 1, org_id: A.id, channel_id: ids.chA, at: at(-DAY), key_name: 'Alpha admin', fields: ['password'], old_secrets: encrypt({ password: 'YT-ALPHA-OLD-PASS' }) }];
      tables.cv_gmail_history = [{ id: 1, org_id: A.id, gmail_id: ids.gmA, at: at(-DAY), fields: ['password'], old_secrets: encrypt({ password: 'GM-ALPHA-OLD-PASS' }) }];
      tables.cv_ai_keys = [{ id: uuid(), org_id: A.id, provider: 'gemini', label: 'main', enc: encrypt({ key: 'AIza-ALPHA-KEY' }), last4: '-KEY' }];
      tables.cv_nexlev_accounts = [{ id: uuid(), org_id: A.id, email: 'nx@alpha.example', tokens: encrypt({ access: 'NX-ALPHA-TOKEN' }) }];
    });
    B.run(() => {
      tables.cv_channels.push({ id: ids.chB, org_id: B.id, title: 'Bravo Channel', url: 'https://youtube.com/@bravo', secrets: encrypt({ password: 'YT-BRAVO-PASS' }) });
      tables.cv_gmails.push({ id: uuid(), org_id: B.id, email: 'bravo.box@gmail.com', secrets: encrypt({ password: 'GM-BRAVO-PASS' }) });
    });
    tables.cv_settings.push({ org_id: A.id, k: 'security', v: { autoLockMin: 5 } }, { org_id: B.id, k: 'security', v: { autoLockMin: 99 } });
    tables.cv_finance_entries = [{ id: uuid(), org_id: A.id, kind: 'income', amount: 120, note: 'alpha adsense' }, { id: uuid(), org_id: B.id, kind: 'income', amount: 999, note: 'bravo adsense' }];
    tables.cv_research = [{ org_id: A.id, niche: 'alpha niche', stats: { n: 1 } }, { org_id: B.id, niche: 'bravo niche' }];
    tables.cv_reviews = [{ id: uuid(), org_id: A.id, ref: 'alpha review', status: 'done' }, { id: uuid(), org_id: B.id, ref: 'bravo review' }];
    tables.cv_activity.push({ id: 7001, org_id: A.id, at: at(-3600e3), key_id: A.adminKey.id, key_name: 'Alpha admin', action: 'reveal', detail: 'alpha activity' }, { id: 7002, org_id: B.id, at: at(-3600e3), key_id: B.adminKey.id, key_name: 'Bravo admin', action: 'reveal', detail: 'bravo activity' });
  });

  test('verifyPassword: the stored scrypt format, in step with lib/account.js', async () => {
    assert.equal(await lifecycle.verifyPassword(PW_A, HASH_A), true);
    assert.equal(await lifecycle.verifyPassword(PW_A + ' ', HASH_A), false);
    assert.equal(await lifecycle.verifyPassword(PW_B, HASH_A), false);
    assert.equal(await lifecycle.verifyPassword(PW_A, HASH_B), false);
    // NFKC: the same password typed as composed or decomposed characters
    const h = pwHash('pässwörd-lang-genug');
    assert.equal(await lifecycle.verifyPassword('pässwörd-lang-genug', h), true);
    for (const bad of [null, undefined, '', 'x', 'plain:' + PW_A, HASH_A.replace('scrypt', 'bcrypt'), HASH_A.replace('$16384$', '$16385$'), HASH_A.replace('$16384$', '$1024$'), HASH_A.replace('$16384$', '$1048576$'), HASH_A.replace('$8$1$', '$8$99$'), HASH_A.slice(0, -5), `${HASH_A}$x`, HASH_A.replace(/\$[^$]+$/, '$'), {}]) {
      assert.equal(await lifecycle.verifyPassword(PW_A, bad), false, String(bad).slice(0, 40));
    }
    for (const pw of [null, undefined, '', 12345, {}, ['a'], 'x'.repeat(1025)]) assert.equal(await lifecycle.verifyPassword(pw, HASH_A), false);
    const account = await import('../lib/account.js').catch(() => null);
    if (account?.hashPassword && account?.verifyPassword) {
      const theirs = await account.hashPassword('made by the account module 1');
      assert.equal(await lifecycle.verifyPassword('made by the account module 1', theirs), true, 'a hash lib/account.js writes must be accepted here');
      assert.equal(await lifecycle.verifyPassword('made by the account module 2', theirs), false);
      assert.equal(await account.verifyPassword(PW_A, HASH_A), true, 'and the format used in this test is the one lib/account.js reads');
    }
  });

  const GUARDED = [
    ['POST', '/api/workspace/export', {}],
    ['POST', '/api/workspace/delete', { confirmName: 'Alpha' }],
    ['PUT', '/api/workspace/retention', { days: 30 }],
  ];

  test('every lifecycle action needs an admin, an account, and the right password', async () => {
    const snapshot = () => JSON.stringify([tables.cv_orgs, tables.cv_settings, tables.cv_sessions]);
    const before = snapshot();
    const member = A.addKey({ role: 'team', team_id: ids.teamA });
    addAccount(A, member.row, HASH_A, { email_lc: 'member@alpha.example' });
    const before2 = snapshot();
    assert.notEqual(before, before2);
    for (const [method, url, extra] of GUARDED) {
      tables.cv_rate.length = 0; // (the wrong-password counter has its own test)
      const go = (body, headers) => call(handleRequest, { method, url, body, headers });
      // a team member, even with a password of their own
      let r = await go({ ...extra, password: PW_A }, member.headers);
      assert.deepEqual([r.status, r.json], [403, { error: 'forbidden' }], `${url}: team key`);
      // an admin signed in with a raw access key has no password to give
      r = await call(handleRequest, { method, url, body: { ...extra, confirmName: 'Kilo', password: PW_A }, headers: K.headers });
      assert.deepEqual([r.status, r.json], [403, { error: 'password_login_required' }], `${url}: access key`);
      // no password, a wrong one, somebody else's
      r = await go({ ...extra }, A.headers);
      assert.deepEqual([r.status, r.json], [400, { error: 'password_required' }], `${url}: no password`);
      r = await go({ ...extra, password: ['x'] }, A.headers);
      assert.equal(r.json.error, 'password_required');
      r = await go({ ...extra, password: 'wrong' }, A.headers);
      assert.deepEqual([r.status, r.json], [403, { error: 'wrong_password' }], `${url}: wrong password`);
      r = await go({ ...extra, password: PW_B }, A.headers);
      assert.deepEqual([r.status, r.json], [403, { error: 'wrong_password' }], `${url}: the password of another workspace's admin`);
      assert.equal((await go({ ...extra, password: PW_A }, {})).status, 401, `${url}: nobody`);
    }
    assert.equal(snapshot(), before2, 'nothing was exported, deleted or changed');
    assert.equal(activityOf(A, 'password_check_failed').length, 6);
    assert.equal(activityOf(A, 'workspace_export').length + activityOf(A, 'workspace_delete').length + activityOf(A, 'retention_change').length, 0);
    // a disabled account is no account
    accA.disabled_at = at();
    const r = await post(A, '/api/workspace/export', { password: PW_A });
    assert.deepEqual([r.status, r.json], [403, { error: 'password_login_required' }]);
  });

  test('wrong passwords are counted per key: 5 in 10 minutes, then even the right one waits', async (t) => {
    for (let i = 0; i < 5; i++) assert.equal((await post(A, '/api/workspace/export', { password: `guess ${i}` })).json.error, 'wrong_password');
    const locked = await post(A, '/api/workspace/export', { password: PW_A });
    const { retryAfterSec: wait, ...lockedJson } = locked.json;
    assert.deepEqual([locked.status, lockedJson, wait >= 1 && wait <= 600, locked.headers['Retry-After']], [429, { error: 'too_many_attempts', limit: 'passwordTries', max: 5 }, true, String(wait)]);
    assert.equal(activityOf(A, 'workspace_export').length, 0);
    // Bravo's admin is not locked by Alpha's guesses
    assert.equal((await post(B, '/api/workspace/export', { password: PW_B })).status, 200);
    t.mock.timers.tick(10 * MIN);
    orgs.invalidateOrg(); // (a fresh instance: the request-rate memory is not what is tested here)
    assert.equal((await post(A, '/api/workspace/export', { password: PW_A })).status, 200);
    // the day's cap: 20 wrong ones in all
    for (let round = 0; round < 3; round++) {
      t.mock.timers.tick(10 * MIN);
      for (let i = 0; i < 5; i++) assert.equal((await post(A, '/api/workspace/export', { password: 'nope' })).json.error, 'wrong_password', `round ${round}`);
    }
    t.mock.timers.tick(10 * MIN);
    const day = await post(A, '/api/workspace/export', { password: PW_A });
    assert.deepEqual([day.status, day.json.error, day.json.limit, day.json.max, day.json.retryAfterSec > 600], [429, 'too_many_attempts', 'passwordTries', 20, true]);
    // Bravo's right password reserved a try and gave it back: only Alpha's counter holds anything
    assert.ok(tables.cv_rate.filter((r) => /pw:/.test(r.bucket)).every((r) => r.org_id === A.id || r.n === 0));
  });

  test('the password try is reserved BEFORE the check: 40 wrong passwords sent at the same moment get 5 checks, on every password route', async () => {
    for (const [url, body] of [['/api/workspace/export', {}], ['/api/workspace/delete', { confirmName: 'Alpha' }], ['/api/workspace/retention', { days: 30 }]]) {
      tables.cv_rate = tables.cv_rate.filter((r) => !/pw:/.test(r.bucket));
      const seen = activityOf(A, 'password_check_failed').length;
      const method = url.endsWith('retention') ? 'PUT' : 'POST';
      const burst = await Promise.all(Array.from({ length: 40 }, (_, i) => call(handleRequest, { method, url, body: { ...body, password: `guess number ${i}` }, headers: A.headers })));
      assert.deepEqual([burst.filter((r) => r.json.error === 'wrong_password').length, burst.filter((r) => r.status === 429 && r.json.error === 'too_many_attempts').length], [5, 35], url);
      assert.equal(activityOf(A, 'password_check_failed').length - seen, 5, `${url}: a refused try was not checked`);
      // the counter holds the 5 wrong tries and nothing of the refused ones
      assert.equal(tables.cv_rate.find((r) => r.org_id === A.id && r.bucket.startsWith('m:pw:')).n, 5, url);
    }
    assert.equal(activityOf(A, 'workspace_export').length, 0);
    assert.equal(tables.cv_orgs.find((o) => o.id === A.id).status, 'active');
    // a right password gives its try back: using these routes properly never locks anybody
    tables.cv_rate = tables.cv_rate.filter((r) => !/pw:/.test(r.bucket));
    for (let i = 0; i < 8; i++) assert.equal((await call(handleRequest, { method: 'PUT', url: '/api/workspace/retention', body: { days: 30 + i, password: PW_A }, headers: A.headers })).status, 200);
    assert.ok(tables.cv_rate.filter((r) => /pw:/.test(r.bucket)).every((r) => r.n === 0));
  });

  test('export: everything of this workspace with its secrets in clear, nothing of another', async () => {
    // a blob that belongs to Bravo, copied into one of Alpha's rows: it must not open here
    const stolen = tables.cv_channels.find((c) => c.id === ids.chB).secrets;
    tables.cv_channels.push({ id: uuid(), org_id: A.id, title: 'Alpha Odd', url: 'https://youtube.com/@odd', secrets: stolen });

    const r = await post(A, '/api/workspace/export', { password: PW_A });
    assert.equal(r.status, 200);
    assert.match(r.headers['Content-Disposition'], /^attachment; filename="[a-z0-9-]+-workspace-export-2027-01-10\.json"$/);
    assert.equal(r.headers['Cache-Control'], 'no-store');
    assert.equal(r.headers['X-Content-Type-Options'], 'nosniff');
    const x = r.json;
    assert.deepEqual([x.kind, x.version, x.exported_at, x.workspace.id, x.workspace.name], ['workspace-export', 1, at(), A.id, 'Alpha']);
    assert.match(x.warning, /plain text/);

    // secrets are opened
    const ch = x.tables.cv_channels.find((c) => c.id === ids.chA);
    assert.deepEqual(ch.secrets, { gmail: 'alpha.box@gmail.com', password: 'YT-ALPHA-PASS', backup_codes: ['1111 2222'] });
    assert.equal(x.tables.cv_channels.find((c) => c.title === 'Alpha Empty').secrets, null);
    assert.deepEqual(x.tables.cv_gmails[0].secrets, { password: 'GM-ALPHA-PASS', totp_secret: 'ALPHATOTPSECRET' });
    assert.deepEqual(x.tables.cv_channel_secret_history[0].old_secrets, { password: 'YT-ALPHA-OLD-PASS' });
    assert.deepEqual(x.tables.cv_gmail_history[0].old_secrets, { password: 'GM-ALPHA-OLD-PASS' });
    // the rest of the workspace
    assert.deepEqual(x.tables.cv_teams.map((t) => t.name), ['Blue']);
    assert.deepEqual(x.tables.cv_settings, [{ k: 'security', v: { autoLockMin: 5 } }]);
    assert.deepEqual(x.tables.cv_finance_entries.map((f) => f.note), ['alpha adsense']);
    assert.deepEqual(x.tables.cv_research.map((f) => f.niche), ['alpha niche']);
    assert.deepEqual(x.tables.cv_reviews.map((f) => f.ref), ['alpha review']);
    assert.ok(x.tables.cv_activity.some((a) => a.detail === 'alpha activity'));
    assert.deepEqual(x.tables.cv_accounts.map((a) => [a.email, a.name]), [['alpha@example.com', 'Alpha Owner']]);
    assert.equal(x.counts.cv_channels, 3);
    // keys: what they are, not what opens the door
    assert.equal(x.tables.cv_keys.length, 1);
    assert.deepEqual([x.tables.cv_keys[0].id, x.tables.cv_keys[0].role, x.tables.cv_keys[0].key_last4], [A.adminKey.id, 'admin', A.adminKey.key_last4]);
    assert.deepEqual(x.tables.cv_ai_keys.map((k) => [k.provider, k.label, k.last4]), [['gemini', 'main', '-KEY']]);
    assert.deepEqual(x.tables.cv_nexlev_accounts.map((k) => k.email), ['nx@alpha.example']);
    const keys = allKeys(x.tables);
    for (const k of ['key_hash', 'pw_hash', 'recovery_hash', 'token_hash', 'enc', 'tokens', 'org_id']) assert.ok(!keys.has(k), `the export has a "${k}" column`);
    for (const t of ['cv_sessions', 'cv_rate', 'cv_nexlev_pending', 'cv_celebrate_seen', 'cv_orgs', 'cv_invites', 'cv_setup', 'cv_ai_log']) assert.equal(x.tables[t], undefined, t);
    assert.deepEqual(Object.keys(x.tables).sort(), [...lifecycle.exportTables(), 'cv_accounts'].sort());
    for (const t of TENANT_TABLES) assert.ok(lifecycle.exportTables().includes(t) || ['cv_sessions', 'cv_rate', 'cv_nexlev_pending', 'cv_celebrate_seen'].includes(t), `${t} is neither exported nor knowingly left out`);

    // nothing of Bravo, in any form
    const text = JSON.stringify(x);
    for (const s of ['BRAVO', 'bravo', 'Bravo', B.id, ids.chB, 'AIza-ALPHA-KEY', 'NX-ALPHA-TOKEN', 'v2:', HASH_A, A.rawKey]) assert.ok(!text.includes(s), `the export contains "${s.slice(0, 20)}"`);
    // the copied blob stayed shut and is reported
    const odd = x.tables.cv_channels.find((c) => c.title === 'Alpha Odd');
    assert.deepEqual([odd.secrets, odd.secrets_error], [null, 'could_not_decrypt']);
    assert.deepEqual(x.undecryptable, { cv_channels: 1 });

    // logged in Alpha's own activity, before the file left
    const logged = activityOf(A, 'workspace_export');
    assert.equal(logged.length, 1);
    assert.match(logged[0].detail, /^full export with secrets in plain text: 3 channels, 1 gmails/);
    assert.equal(logged[0].key_id, A.adminKey.id);
    assert.equal(activityOf(B, 'workspace_export').length, 0);

    // and Bravo's export is Bravo's
    const b = await post(B, '/api/workspace/export', { password: PW_B });
    assert.equal(b.json.tables.cv_channels[0].secrets.password, 'YT-BRAVO-PASS');
    assert.ok(!JSON.stringify(b.json).includes('ALPHA') && !JSON.stringify(b.json).includes('alpha'));
  });

  test('export: at most 3 a day per workspace', async (t) => {
    for (let i = 0; i < 3; i++) assert.equal((await post(A, '/api/workspace/export', { password: PW_A })).status, 200, `export ${i + 1}`);
    const r = await post(A, '/api/workspace/export', { password: PW_A });
    assert429(r, { error: 'limit_reached', limit: 'exports', max: 3 }); // + retryAfterSec: until the UTC day ends
    // a second admin of the same workspace shares the three
    const second = A.addKey({ role: 'admin', name: 'second' });
    addAccount(A, second.row, HASH_B, { email_lc: 'second@alpha.example' });
    assert.equal((await post(A, '/api/workspace/export', { password: PW_B }, second.headers)).status, 429);
    assert.equal(activityOf(A, 'workspace_export').length, 3);
    assert.equal((await post(B, '/api/workspace/export', { password: PW_B })).status, 200, 'Bravo has its own three');
    // a wrong password does not use one up, and is not let through by the cap either
    assert.equal((await post(B, '/api/workspace/export', { password: 'wrong' })).status, 403);
    assert.equal(tables.cv_rate.find((x) => x.org_id === B.id && x.bucket === 'd:exports').n, 1);
    t.mock.timers.tick(12 * 3600e3 + 1000); // the next UTC day
    assert.equal((await post(A, '/api/workspace/export', { password: PW_A }, { cookie: A.session(A.adminKey) })).status, 200);
  });

  test('export: gzipped when the browser takes it', async () => {
    let head = null;
    let sent = null;
    const ctx = {
      method: 'POST', path: '/api/workspace/export', parts: ['workspace', 'export'], key: A.adminKey, org: A.org, isAdmin: true, ip: '127.0.0.1', city: '', ua: 'test',
      req: { headers: { 'accept-encoding': 'gzip, deflate, br' } },
      res: { writeHead: (code, h) => (head = { code, h }), end: (b) => (sent = b) },
      readJson: async () => ({ password: PW_A }),
      log: async () => {},
      send: () => assert.fail('the export writes the file itself'),
    };
    assert.equal(await A.run(() => lifecycle.lifecycleRoute(ctx)), true);
    assert.deepEqual([head.code, head.h['Content-Encoding'], head.h.Vary, head.h['Content-Length']], [200, 'gzip', 'Accept-Encoding', sent.length]);
    const x = JSON.parse(zlib.gunzipSync(sent).toString('utf8'));
    assert.equal(x.tables.cv_channels.find((c) => c.id === ids.chA).secrets.password, 'YT-ALPHA-PASS');
    assert.equal(await A.run(() => lifecycle.lifecycleRoute({})), false);
    assert.equal(await A.run(() => lifecycle.lifecycleRoute({ method: 'GET', parts: ['workspace', 'export'] })), false);
  });

  test('delete: needs the workspace name; then everybody is out, only this workspace', async () => {
    const member = A.addKey({ role: 'team', team_id: ids.teamA });
    for (const confirmName of [undefined, '', 'alpha', 'Alpha2', 'Bravo', { name: 'Alpha' }]) {
      const r = await post(A, '/api/workspace/delete', { password: PW_A, confirmName });
      assert.deepEqual([r.status, r.json], [400, { error: 'name_mismatch' }], String(confirmName));
    }
    assert.equal(orgRow(A).status, 'active');
    assert.equal((await call(handleRequest, { url: '/api/channels', headers: member.headers })).status, 200);

    // where the workspace has an owner, closing it is the owner's decision alone: a co-admin's own right password is not enough
    const coKey = A.addKey({ role: 'admin', name: 'Co admin' });
    tables.cv_accounts.push({ id: crypto.randomUUID(), org_id: A.id, key_id: coKey.row.id, email_lc: 'co@alpha.example', name: 'Co', pw_hash: HASH_A, disabled_at: null });
    orgRow(A).owner_key_id = A.adminKey.id;
    const byCo = await call(handleRequest, { method: 'POST', url: '/api/workspace/delete', body: { password: PW_A, confirmName: 'Alpha' }, headers: coKey.headers });
    assert.deepEqual([byCo.status, byCo.json, orgRow(A).status], [403, { error: 'owner_only' }, 'active']);

    const r = await post(A, '/api/workspace/delete', { password: PW_A, confirmName: ' Alpha ' });
    assert.deepEqual([r.status, r.json], [200, { ok: true, status: 'deleted', deleted_at: at(), purge_at: at(7 * DAY), restore: 'installer_only' }]);
    assert.match(r.headers['Set-Cookie'], /^cv_s=;.*Max-Age=0/);
    assert.deepEqual([orgRow(A).status, orgRow(A).deleted_at], ['deleted', at()]);
    // every session of the workspace is ended, nobody else's
    assert.ok(tables.cv_sessions.filter((s) => s.org_id === A.id).every((s) => s.revoked_at === at()));
    assert.ok(tables.cv_sessions.filter((s) => s.org_id !== A.id).every((s) => s.revoked_at === null));
    // the old cookies are dead ...
    for (const headers of [A.headers, member.headers]) assert.equal((await call(handleRequest, { url: '/api/teams', headers })).status, 401);
    // ... signing in again is refused ...
    const login = await call(handleRequest, { method: 'POST', url: '/api/login', body: { key: A.rawKey } });
    assert.deepEqual([login.status, login.json], [403, { error: 'workspace_deleted' }]);
    const loginMember = await call(handleRequest, { method: 'POST', url: '/api/login', body: { key: member.raw } });
    assert.deepEqual([loginMember.status, loginMember.json], [403, { error: 'workspace_deleted' }]);
    // ... and a session that somehow still lives gets 403 on every route, for the admin and for a member
    for (const key of [A.adminKey, member.row]) {
      const cookie = A.session(key);
      for (const [method, url] of [['GET', '/api/teams'], ['GET', '/api/channels'], ['POST', '/api/channels'], ['GET', '/api/limits'], ['POST', '/api/workspace/export'], ['POST', '/api/workspace/delete'], ['GET', '/api/session']]) {
        const res = await call(handleRequest, { method, url, body: method === 'GET' ? undefined : { password: PW_A, confirmName: 'Alpha' }, headers: { cookie } });
        assert.deepEqual([res.status, res.json], [403, { error: 'workspace_deleted' }], `${method} ${url}`);
      }
    }
    // the data is still there for 7 days (the installer can restore it in the database), and Alpha's log says who closed it
    assert.equal(tables.cv_channels.filter((c) => c.org_id === A.id).length, 2);
    assert.match(activityOf(A, 'workspace_delete')[0].detail, /^workspace closed by Alpha Owner; data is erased on 2027-01-17$/);
    // Bravo and Kilo never noticed
    for (const o of [B, K]) {
      assert.equal(orgRow(o).status, 'active');
      assert.equal((await call(handleRequest, { url: '/api/teams', headers: o.headers })).status, 200);
    }
    assert.equal(tables.cv_channels.filter((c) => c.org_id === B.id).length, 1);
  });

  test('purgeDeleted: only workspaces deleted more than 7 days ago; everything else stays', async () => {
    const old = makeOrg(tables, 'Old');
    const recent = makeOrg(tables, 'Recent');
    const restored = makeOrg(tables, 'Restored');
    const suspended = makeOrg(tables, 'Suspended');
    const odd = makeOrg(tables, 'Odd');
    Object.assign(orgRow(old), { status: 'deleted', deleted_at: at(-7 * DAY - 1000) });
    Object.assign(orgRow(recent), { status: 'deleted', deleted_at: at(-7 * DAY + 60000) });
    Object.assign(orgRow(restored), { status: 'active', deleted_at: null });
    Object.assign(orgRow(suspended), { status: 'suspended', suspended_at: at(-90 * DAY), deleted_at: at(-90 * DAY) }); // a stale date on a row that is not deleted
    Object.assign(orgRow(odd), { status: 'deleted', deleted_at: null }); // no date: never guessed
    const out = await runDetached(() => lifecycle.purgeDeleted());
    assert.deepEqual(out, { ok: true, purged: [old.id] });
    assert.deepEqual(tables.cv_orgs.map((o) => o.name).sort(), ['Alpha', 'Bravo', 'Kilo', 'Odd', 'Recent', 'Restored', 'Suspended', 'Test workspace']);
    assert.deepEqual(await lifecycle.purgeDeleted(), { ok: true, purged: [] });
    // Alpha, Bravo: every row still there
    assert.equal(tables.cv_channels.length, 3);
    assert.equal(tables.cv_gmails.length, 2);
    // one second later the recent one is due
    assert.deepEqual(await lifecycle.purgeDeleted(T0 + 61000), { ok: true, purged: [recent.id] });
    // it reports a failure instead of throwing (a cron goes on with its other work)
    const due = makeOrg(tables, 'Due');
    Object.assign(due.org, { status: 'deleted', deleted_at: new Date(T0 - 20 * DAY).toISOString() });
    db.remove = async () => {
      throw new Error('db down');
    };
    assert.deepEqual(await lifecycle.purgeDeleted(), { ok: false, error: 'purge_failed', purged: [] }, 'a stable word, not the text of the database');
  });

  test('purge relies on the schema: every table of a workspace goes with its cv_orgs row', () => {
    // lib/lifecycle.js deletes ONE cv_orgs row; the in-memory test db has no foreign keys, so the cascade is
    // checked where it is declared. Every org_id column must reference cv_orgs with ON DELETE CASCADE.
    const seen = [];
    for (const f of ['schema.sql']) {
      const sql = fs.readFileSync(new URL('../' + f, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
      for (const m of sql.matchAll(/create table if not exists public\.(cv_[a-z0-9_]+) \(([\s\S]*?)\n\);/g)) {
        const [, table, body] = m;
        const col = body.split('\n').find((l) => /^\s*org_id\s+uuid/.test(l));
        if (!col) continue;
        seen.push(table);
        assert.match(col, /references public\.cv_orgs\(id\) on delete cascade/, `${f}: ${table}.org_id`);
      }
    }
    for (const t of [...TENANT_TABLES, 'cv_rate', 'cv_accounts', 'cv_invites', 'cv_setup']) assert.ok(seen.includes(t), `${t}: no org_id column found in schema.sql`);
  });

  test('retention: 180 days unless the workspace says otherwise (30 to 730), changed with the password', async () => {
    const get = (o, headers = o.headers) => call(handleRequest, { url: '/api/workspace/retention', headers });
    const put = (o, body) => call(handleRequest, { method: 'PUT', url: '/api/workspace/retention', body, headers: o.headers });
    assert.deepEqual((await get(A)).json, { days: 180, default: 180, min: 30, max: 730 });
    const member = A.addKey({ role: 'team', team_id: ids.teamA });
    assert.equal((await get(A, member.headers)).status, 403);
    for (const days of [29, 731, 0, -5, 90.5, '90', null, undefined, 'all']) {
      const r = await put(A, { password: PW_A, days });
      assert.deepEqual([r.status, r.json], [400, { error: 'bad_days', min: 30, max: 730 }], String(days));
    }
    const ok = await put(A, { password: PW_A, days: 90 });
    assert.deepEqual([ok.status, ok.json], [200, { days: 90, default: 180, min: 30, max: 730 }]);
    assert.deepEqual(tables.cv_settings.filter((s) => s.k === 'retention').map((s) => [s.org_id, s.v]), [[A.id, { activityDays: 90 }]]);
    assert.equal(activityOf(A, 'retention_change')[0].detail, 'activity log kept 90 days (was 180)');
    assert.equal((await get(A)).json.days, 90);
    assert.equal((await get(B)).json.days, 180, 'Bravo keeps its own');
    await put(A, { password: PW_A, days: 730 });
    assert.equal(tables.cv_settings.filter((s) => s.k === 'retention').length, 1, 'one row per workspace');
    assert.equal(activityOf(A, 'retention_change')[1].detail, 'activity log kept 730 days (was 90)');
    // a junk value in the table falls back to the default
    tables.cv_settings.find((s) => s.k === 'retention').v = { activityDays: 1 };
    assert.equal((await get(A)).json.days, 180);
    // the other settings were not touched
    assert.deepEqual(tables.cv_settings.find((s) => s.org_id === A.id && s.k === 'security').v, { autoLockMin: 5 });
  });

  test('pruneActivity and housekeeping: each workspace by its own number, old counters and due workspaces go', async () => {
    tables.cv_activity = [];
    for (const [o, days] of [[A, 10], [A, 40], [A, 100], [A, 200], [B, 40], [B, 100], [B, 179], [B, 181], [K, 500]]) {
      tables.cv_activity.push({ id: tables.cv_activity.length + 1, org_id: o.id, at: at(-days * DAY), action: 'reveal', detail: `${o.org.name} ${days}` });
    }
    tables.cv_settings.push({ org_id: A.id, k: 'retention', v: { activityDays: 30 } });
    // one workspace, by hand
    assert.deepEqual(await A.run(() => lifecycle.pruneActivity()), { days: 30, removed: 3 });
    assert.deepEqual(tables.cv_activity.map((r) => r.detail), ['Alpha 10', 'Bravo 40', 'Bravo 100', 'Bravo 179', 'Bravo 181', 'Kilo 500']);
    await assert.rejects(runDetached(async () => lifecycle.pruneActivity()), /context/);

    // the daily job: all of them, plus the purge and the counters
    const gone = makeOrg(tables, 'Gone');
    Object.assign(orgRow(gone), { status: 'deleted', deleted_at: at(-8 * DAY) });
    const closed = makeOrg(tables, 'Closed');
    Object.assign(orgRow(closed), { status: 'suspended' });
    tables.cv_activity.push({ id: 99, org_id: closed.id, at: at(-900 * DAY), action: 'reveal', detail: 'Closed 900' });
    tables.cv_rate.push({ org_id: A.id, bucket: 'd:exports', win: at(-5 * DAY), n: 3 }, { org_id: B.id, bucket: 'd:exports', win: at(-12 * 3600e3), n: 1 });
    const out = await runDetached(() => lifecycle.housekeeping());
    assert.deepEqual(out.purged, { ok: true, purged: [gone.id] });
    assert.deepEqual(out.rate, { ok: true, removed: 1 });
    assert.deepEqual(out.activity, { orgs: 4, removed: 2, failed: 0, skipped: 0 }); // Alpha, Bravo, Kilo, the default test workspace
    assert.deepEqual(tables.cv_activity.map((r) => r.detail), ['Alpha 10', 'Bravo 40', 'Bravo 100', 'Bravo 179', 'Closed 900'], 'a suspended workspace is left as it is');
    assert.deepEqual(tables.cv_rate.map((r) => r.org_id), [B.id]);
    assert.ok(!JSON.stringify(out).includes('Bravo'), 'numbers and ids only');

    // one workspace failing does not stop the others; no time left = skipped, not half done
    tables.cv_activity.push({ id: 100, org_id: K.id, at: at(-400 * DAY), action: 'reveal', detail: 'Kilo 400' });
    const remove = db.remove;
    db.remove = async (name, q) => {
      if (name === 'cv_activity' && (await import('../lib/tenant.js')).currentOrg() === A.id) throw new Error('boom');
      return remove(name, q);
    };
    const again = await lifecycle.housekeeping();
    assert.deepEqual(again.activity, { orgs: 3, removed: 1, failed: 1, skipped: 0 });
    db.remove = remove;
    assert.deepEqual((await lifecycle.housekeeping({ budgetMs: -1 })).activity, { orgs: 0, removed: 0, failed: 0, skipped: 4 });
  });
});
