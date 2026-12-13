// The self-host edition: the first-run setup (POST /api/auth/setup, scripts/first-admin.mjs, scripts/setup.mjs)
// and the proof that nothing of an operator layer is left (no route, no table, no word).
import { describe, test, before, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTestEnv, mockDb, call, makeOrg } from './helpers.js';

setTestEnv();
const { db, DbError } = await import('../lib/db.js');
const auth = await import('../lib/auth.js');
const orgs = await import('../lib/orgs.js');
const tenant = await import('../lib/tenant.js');
const limits = await import('../lib/limits.js');
const backup = await import('../lib/backup.js');
const { handleRequest, invalidateSettings } = await import('../lib/handler.js');
const account = await import('../lib/account.js');

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const exists = (p) => fs.existsSync(path.join(ROOT, p));
const TOKEN = 'setup-token-for-the-TEST-run-0123456789'; // what an installer would have put into SETUP_TOKEN
const PW = 'correct horse battery';
const cookieOf = (r) => /^(cv_s=[^;]+)/.exec(r.headers['Set-Cookie'] || '')?.[1] || null;
const realNow = Date.now;

describe('first-run setup', () => {
  let tables;
  let ipSeq = 0;
  const rows = (name) => tables[name] || [];
  const freshIp = () => `10.9.${Math.floor(++ipSeq / 250)}.${(ipSeq % 250) + 1}`;
  const post = (url, body, { headers = {}, ip = freshIp() } = {}) => call(handleRequest, { method: 'POST', url, body, headers, ip });
  const get = (url, headers = {}) => call(handleRequest, { url, headers });
  const body = (over = {}) => ({ token: TOKEN, workspace: 'Acme Media', name: 'Dana Lee', email: 'Dana@Example.com', password: PW, ...over });
  const setup = (over, opts) => post('/api/auth/setup', body(over), opts);
  const counts = () => [rows('cv_orgs').length, rows('cv_keys').length, rows('cv_accounts').length, rows('cv_sessions').length];

  beforeEach(() => {
    Date.now = () => realNow.call(Date); // (other files pin the clock; this one runs on the real one)
    auth.invalidateKey();
    auth.invalidateSession();
    orgs.invalidateOrg();
    invalidateSettings();
    account.forgetWorkspace();
    process.env.SETUP_TOKEN = TOKEN;
    tables = mockDb(db, {});
    tables.cv_orgs.length = 0; // a FRESH database: not even the tests' default workspace
  });
  afterEach(() => {
    delete process.env.SETUP_TOKEN;
    account.forgetWorkspace();
  });

  test('a fresh database says so; the setup creates the workspace, its owner account and key, and signs in', async () => {
    assert.deepEqual((await get('/api/auth/config')).json, { signupMode: 'closed', setup: true, brand: (await get('/api/auth/config')).json.brand, passwordMin: 10, passwordMax: 200 });
    const r = await setup({ org_id: crypto.randomUUID(), role: 'team', is_vendor: true });
    assert.equal(r.status, 201);
    assert.match(r.json.recoveryCode, /^rc_[0-9A-Za-z]{43}$/);
    assert.deepEqual(r.json.account, { name: 'Dana Lee', email: 'dana@example.com', role: 'admin' });
    assert.equal(r.json.workspace.name, 'Acme Media');
    const cookie = cookieOf(r);
    assert.ok(cookie);
    assert.match(r.headers['Set-Cookie'], /HttpOnly; SameSite=Strict/);

    assert.deepEqual(counts(), [1, 1, 1, 1]);
    const [org] = rows('cv_orgs');
    const [acc] = rows('cv_accounts');
    const [key] = rows('cv_keys');
    assert.deepEqual([org.name, org.status, org.owner_key_id], ['Acme Media', 'active', key.id], 'the person who sets the install up owns its workspace');
    assert.deepEqual([acc.org_id, acc.key_id, acc.email_lc, key.org_id, key.role, key.team_id, key.name], [org.id, key.id, 'dana@example.com', org.id, 'admin', null, 'Dana Lee']);
    assert.ok(!('is_vendor' in acc));
    assert.match(key.key_hash, /^account:[0-9a-f]{64}$/, 'not the HMAC of anything: no access key can match it');
    assert.match(acc.pw_hash, /^scrypt\$32768\$8\$1\$/);
    assert.equal(acc.recovery_hash, account.recoveryHash(r.json.recoveryCode));
    assert.deepEqual(rows('cv_setup').map((s) => [s.id, s.org_id]), [[1, org.id]], 'the one setup slot names the workspace it made');
    assert.deepEqual(rows('cv_activity').map((x) => [x.org_id, x.action, x.key_id]), [[org.id, 'setup', key.id]]);
    const stored = JSON.stringify(tables);
    for (const secret of [PW, r.json.recoveryCode, TOKEN]) assert.ok(!stored.includes(secret), 'neither the password, the code nor the setup token is stored');

    // a normal session of the new workspace
    const s = await get('/api/session', { cookie });
    assert.deepEqual([s.json.authed, s.json.key.role, s.json.org.id], [true, 'admin', org.id]);
    const me = await get('/api/account', { cookie });
    assert.deepEqual(me.json, { hasAccount: true, name: 'Dana Lee', email: 'dana@example.com', role: 'admin', teamId: null, workspace: { id: org.id, name: 'Acme Media', plan: null }, hasRecovery: true, passwordChangedAt: acc.pw_changed_at, recoveryChangedAt: null, isOwner: true });
    assert.equal((await get('/api/auth/config')).json.setup, false);

    // sign out, sign in by e-mail; the first steps of the app start from zero; the owner can invite the team
    await post('/api/logout', {}, { headers: { cookie } });
    const inn = await post('/api/auth/login', { email: 'DANA@example.COM', password: PW });
    assert.deepEqual([inn.status, inn.json.workspace.id], [200, org.id]);
    const c2 = cookieOf(inn);
    assert.deepEqual((await get('/api/onboarding', { cookie: c2 })).json, { steps: { channel: false, team: false, invite: false, gemini: false, nexlev: false }, done: false });
    const inv = await post('/api/invites', { role: 'admin' }, { headers: { cookie: c2 } });
    assert.equal(inv.status, 201);
    assert.match(inv.json.token, /^cvm_/);
    const joined = await post('/api/auth/join', { token: inv.json.token, name: 'Sam Reed', email: 'sam@example.com', password: PW });
    assert.deepEqual([joined.status, joined.json.workspace.id, rows('cv_orgs').length], [201, org.id, 1], 'a team member joins THE workspace: no second one');
  });

  test('wrong, missing or malformed token: 403, the same for all, nothing is created, nothing of it is logged', async () => {
    const before = counts();
    for (const token of ['', undefined, null, 42, { $ne: '' }, ['x'], 'short', TOKEN.slice(0, -1), TOKEN + 'x', TOKEN.toUpperCase(), ` ${TOKEN.slice(1)}`, 'x'.repeat(5000)]) {
      const r = await setup({ token });
      assert.deepEqual([r.status, r.json, cookieOf(r)], [403, { error: 'bad_setup_token', field: 'token' }, null], JSON.stringify(token)?.slice(0, 40));
    }
    assert.deepEqual(counts(), before);
    assert.deepEqual(rows('cv_setup'), [], 'the slot was never taken');
    // the attempts are on record as keyed hashes: no token, no address
    const attempts = rows('cv_login_attempts');
    assert.ok(attempts.length >= 10 && attempts.every((a) => a.ok === false));
    assert.ok(!JSON.stringify([attempts, rows('cv_login_hits'), rows('cv_activity')]).includes(TOKEN.slice(0, 12)));
    assert.ok(!JSON.stringify(attempts).includes('10.9.'));
    // surrounding white space of a pasted token is forgiven, nothing else
    assert.equal((await setup({ token: `  ${TOKEN}\n` })).status, 201);
  });

  test('SETUP_TOKEN is required: unset, empty or too short means no setup at all (503), whatever is sent', async () => {
    for (const value of [undefined, '', '   ', 'tooshort', 'x'.repeat(account.SETUP_TOKEN_MIN - 1)]) {
      if (value === undefined) delete process.env.SETUP_TOKEN;
      else process.env.SETUP_TOKEN = value;
      for (const token of [value ?? '', '', 'undefined', TOKEN]) {
        const r = await setup({ token });
        assert.deepEqual([r.status, r.json.error, cookieOf(r)], [503, 'setup_token_missing', null], `SETUP_TOKEN=${JSON.stringify(value)} token=${JSON.stringify(token)}`);
      }
    }
    assert.deepEqual(counts(), [0, 0, 0, 0]);
    assert.equal(account.setupToken({ SETUP_TOKEN: ` ${TOKEN} ` }), TOKEN);
    assert.equal(account.setupToken({}), '');
    // the comparison is constant-time: both sides are hashed, then compared with timingSafeEqual
    const src = read('lib/account.js');
    assert.match(src, /safeEqual\(hashKey\(`setup:\$\{given\}`\), hashKey\(`setup:\$\{expected\}`\)\)/);
    assert.match(read('lib/crypto.js'), /export function safeEqual[\s\S]{0,200}crypto\.timingSafeEqual/);
    assert.ok(!/given ===? expected|expected ===? given|setupToken\(\) ===?/.test(src), 'no plain string comparison of the token');
  });

  test('it cannot run twice: once a workspace exists the route is 404 for everybody, right token or wrong', async () => {
    assert.equal((await setup()).status, 201);
    const after = counts();
    for (const over of [{}, { email: 'second@example.com', workspace: 'Second Co' }, { token: 'wrong' }, { token: '' }]) {
      const r = await setup(over);
      assert.deepEqual([r.status, r.json, cookieOf(r)], [404, { error: 'not_found' }, null], JSON.stringify(over));
    }
    assert.deepEqual(counts(), after);
    assert.equal(rows('cv_orgs').length, 1);
    // a cold instance (nothing remembered) asks the database and answers the same
    account.forgetWorkspace();
    assert.equal((await setup({ email: 'third@example.com' })).status, 404);
    // still 404 when SETUP_TOKEN was never removed, and when it was
    delete process.env.SETUP_TOKEN;
    assert.equal((await setup()).status, 404);
    // closed, suspended: a workspace in ANY state closes the setup
    for (const status of ['suspended', 'deleted']) {
      rows('cv_orgs')[0].status = status;
      account.forgetWorkspace();
      process.env.SETUP_TOKEN = TOKEN;
      assert.equal((await setup({ email: `${status}@example.com` })).status, 404, status);
      assert.equal((await get('/api/auth/config')).json.setup, false, status);
    }
  });

  test('a workspace made any other way also closes the setup (and a workspace that was erased opens it again)', async () => {
    const A = makeOrg(tables, 'By hand');
    const r = await setup();
    assert.deepEqual([r.status, r.json.error], [404, 'not_found']);
    assert.equal(rows('cv_orgs').length, 1);
    // the workspace and its setup slot are erased (in Postgres the slot goes with it: on delete cascade)
    tables.cv_orgs.length = 0;
    tables.cv_keys.length = 0;
    tables.cv_sessions.length = 0;
    tables.cv_setup = [];
    orgs.invalidateOrg(A.id);
    account.forgetWorkspace();
    assert.equal((await get('/api/auth/config')).json.setup, true);
    assert.equal((await setup()).status, 201);
  });

  test('two setups at the same moment: exactly one workspace, one account, one session', async () => {
    const rs = await Promise.all([1, 2, 3, 4, 5, 6].map((i) => setup({ email: `p${i}@example.com`, workspace: `Parallel ${i}`, name: `Person ${i}` })));
    assert.equal(rs.filter((r) => r.status === 201).length, 1, rs.map((r) => r.status).join(','));
    for (const r of rs.filter((x) => x.status !== 201)) {
      assert.ok((r.status === 409 && r.json.error === 'setup_in_progress') || (r.status === 404 && r.json.error === 'not_found'), `${r.status} ${r.json.error}`);
      assert.equal(cookieOf(r), null);
      assert.equal(r.json.recoveryCode, undefined);
    }
    assert.deepEqual(counts(), [1, 1, 1, 1]);
    assert.equal(rows('cv_setup').length, 1);
    const winner = rs.find((r) => r.status === 201);
    assert.equal(rows('cv_orgs')[0].name, winner.json.workspace.name);
    assert.equal(rows('cv_accounts')[0].email_lc, winner.json.account.email);
    assert.equal(rows('cv_setup')[0].org_id, rows('cv_orgs')[0].id);
    // and afterwards: 404
    assert.equal((await setup({ email: 'late@example.com' })).status, 404);
  });

  test('the slot is what decides the race: a held slot refuses, a slot of a setup that died is taken over after two minutes', async () => {
    tables.cv_setup = [{ id: 1, org_id: null, at: new Date(Date.now() - 30e3).toISOString() }];
    const held = await setup();
    assert.deepEqual([held.status, held.json.error, cookieOf(held)], [409, 'setup_in_progress', null]);
    assert.deepEqual(counts(), [0, 0, 0, 0]);
    tables.cv_setup[0].at = new Date(Date.now() - account.SETUP_CLAIM_STALE_MS - 1000).toISOString();
    const taken = await setup();
    assert.equal(taken.status, 201);
    assert.deepEqual(rows('cv_setup').map((s) => [s.id, s.org_id]), [[1, rows('cv_orgs')[0].id]]);
  });

  test('a setup that fails half-way leaves nothing behind and gives the slot back', async () => {
    const insert = db.insert;
    db.insert = async (name, ...rest) => {
      if (name === 'cv_accounts') throw new DbError(500, { code: 'XX000', message: 'disk full' });
      return insert(name, ...rest);
    };
    let r;
    try {
      r = await setup();
    } finally {
      db.insert = insert;
    }
    assert.ok(r.status >= 500, `a server error, not a success: ${r.status}`);
    assert.ok(!JSON.stringify(r.json).includes('disk full'), 'no database text in the answer');
    assert.equal(cookieOf(r), null);
    assert.deepEqual(counts(), [0, 0, 0, 0], 'the half-made workspace and key are gone');
    assert.deepEqual(rows('cv_setup'), [], 'the slot is free again');
    assert.equal((await get('/api/auth/config')).json.setup, true);
    assert.equal((await setup()).status, 201, 'and the next try works');
  });

  test('field checks come after the token, cost no try, and create nothing', async () => {
    const ip = '203.0.113.40';
    const bad = async (over, error, extra = {}) => {
      const r = await setup(over, { ip });
      assert.deepEqual([r.status, r.json.error, cookieOf(r)], [400, error, null], JSON.stringify(over));
      for (const [k, v] of Object.entries(extra)) assert.equal(r.json[k], v);
    };
    await bad({ workspace: ' ' }, 'workspace_required');
    await bad({ name: '' }, 'name_required');
    for (const email of ['', 'no-at', 'a@b', 'a b@example.com', 42, null]) await bad({ email }, 'invalid_email');
    await bad({ password: 'too short' }, 'weak_password', { reason: 'too_short', min: 10 });
    await bad({ password: 'x'.repeat(201) }, 'weak_password', { reason: 'too_long' });
    await bad({ password: 'dana@example.com' }, 'weak_password', { reason: 'same_as_email' });
    await bad({ workspace: 'Acme Media Co', password: 'ACME MEDIA CO' }, 'weak_password', { reason: 'same_as_workspace' });
    // a wrong token is answered before any field is looked at: a stranger learns nothing about the form
    assert.equal((await setup({ token: 'nope', workspace: '', email: 'x' }, { ip })).json.error, 'bad_setup_token');
    assert.deepEqual(counts(), [0, 0, 0, 0]);
    assert.deepEqual(rows('cv_setup'), []);
    // 13 requests with the right token from one address used up none of its tries
    assert.equal((await setup({}, { ip })).status, 201);
  });

  test('rate limit: ten wrong tokens from one address, then even the right one waits; another address is not locked', async () => {
    const ip = '203.0.113.41';
    const tries = await Promise.all(Array.from({ length: 25 }, () => setup({ token: 'guess-' + crypto.randomBytes(8).toString('hex') }, { ip })));
    assert.deepEqual([tries.filter((r) => r.status === 403).length, tries.filter((r) => r.status === 429).length], [account.SETUP_LIMITS.ip.max, 25 - account.SETUP_LIMITS.ip.max], 'counted BEFORE the token is looked at: a parallel burst gets ten checks');
    const locked = await setup({}, { ip });
    assert.deepEqual([locked.status, locked.json.error, cookieOf(locked)], [429, 'locked', null]);
    assert.ok(locked.json.retryAfterSec > 0 && locked.json.retryAfterSec <= 900);
    assert.equal(String(locked.headers['Retry-After']), String(locked.json.retryAfterSec));
    assert.deepEqual(counts(), [0, 0, 0, 0]);
    // the counter holds a keyed hash, not the address
    assert.ok(!JSON.stringify(rows('cv_login_hits')).includes(ip));
    // everybody together has a ceiling too (a guesser with many addresses)
    assert.ok(account.SETUP_LIMITS.all.max >= account.SETUP_LIMITS.ip.max);
    assert.equal((await setup({}, { ip: '203.0.113.42' })).status, 201, 'another address');
  });

  test('when the sign-in counters cannot be reached nothing is checked (fail closed)', async () => {
    const rpc = db.rpc;
    db.rpc = async () => {
      throw new Error('function public.cv_login_hit does not exist');
    };
    try {
      const r = await setup();
      assert.deepEqual([r.status, r.json, cookieOf(r)], [503, { error: 'try_again' }, null]);
    } finally {
      db.rpc = rpc;
    }
    assert.deepEqual(counts(), [0, 0, 0, 0]);
  });

  test('the route is a POST from the app\'s own page: no GET, no other origin, no org_id', async () => {
    assert.equal((await get('/api/auth/setup')).status, 401, 'GET is not the route');
    const x = await setup({}, { headers: { origin: 'https://evil.example' } });
    assert.deepEqual([x.status, x.json.error], [403, 'bad_origin']);
    const big = await setup({ workspace: 'x'.repeat(20000) });
    assert.equal(big.status, 413);
    assert.deepEqual(counts(), [0, 0, 0, 0]);
  });

  test('createFirstWorkspace (the script\'s way in): same rules, same single slot', async () => {
    const made = await account.createFirstWorkspace({ workspace: 'Script Co', name: 'Robin', email: 'robin@example.com', password: PW });
    assert.match(made.recoveryCode, /^rc_/);
    assert.deepEqual([rows('cv_orgs').length, rows('cv_orgs')[0].owner_key_id, rows('cv_setup')[0].org_id], [1, made.key.id, made.org.id]);
    assert.equal(rows('cv_sessions').length, 0, 'the script signs nobody in');
    await assert.rejects(account.createFirstWorkspace({ workspace: 'Again Co', name: 'Robin', email: 'again@example.com', password: PW }), (e) => e.status === 404);
    await assert.rejects(account.createFirstWorkspace({ workspace: 'x', name: 'Robin', email: 'again@example.com', password: PW }), (e) => e.status === 400);
    assert.equal(rows('cv_orgs').length, 1);
    // naming an owner from the command line: an existing admin account only
    assert.deepEqual(await account.setOwnerByEmail('nobody@example.com'), { ok: false, reason: 'no_account' });
    assert.equal((await account.setOwnerByEmail('Robin@Example.com')).ok, true);
  });
});

describe('the installer\'s scripts', () => {
  let dir;
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dex-setup-'));
  });
  const bare = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(SUPABASE_|DB_APP_SECRET|MASTER_KEY|KEY_PEPPER|SESSION_SECRET|CRON_SECRET|SETUP_TOKEN|APP_ORIGIN|VERCEL)/.test(k)));
  const run = (script, args, { env = bare(), input = null } = {}) =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, [path.join(ROOT, 'scripts', script), ...args], { env, cwd: dir });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (c) => (stdout += c));
      child.stderr.on('data', (c) => (stderr += c));
      child.on('close', (code) => resolve({ code, stdout, stderr, out: stdout + stderr }));
      child.stdin.end(input === null ? '' : input);
    });
  const envOf = (file) => Object.fromEntries(fs.readFileSync(file, 'utf8').split(/\r?\n/).filter((l) => /^[A-Z_]+=/.test(l)).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));

  test('scripts/setup.mjs: makes the six secrets locally, writes them to the env file, prints the hash statement and no secret', async () => {
    const file = path.join(dir, 'first.env');
    const r = await run('setup.mjs', ['--env', file]);
    assert.equal(r.code, 0, r.out);
    const env = envOf(file);
    const SECRETS = ['MASTER_KEY', 'KEY_PEPPER', 'SESSION_SECRET', 'CRON_SECRET', 'DB_APP_SECRET', 'SETUP_TOKEN'];
    for (const k of SECRETS) assert.ok(env[k] && env[k].length >= 32, `${k} was made`);
    assert.equal(Buffer.from(env.MASTER_KEY, 'base64').length, 32, 'MASTER_KEY: 32 bytes, base64');
    assert.equal(new Set(SECRETS.map((k) => env[k])).size, 6, 'six different values');
    assert.ok(env.SETUP_TOKEN.length >= account.SETUP_TOKEN_MIN);
    assert.deepEqual([env.SUPABASE_URL, env.SUPABASE_KEY, env.APP_ORIGIN], ['', '', ''], 'the three lines the installer fills in are there, empty');
    for (const k of SECRETS) assert.ok(!r.out.includes(env[k]), `${k} was printed`);
    // the ONE statement: the sha256 of DB_APP_SECRET, never the secret
    const hash = crypto.createHash('sha256').update(env.DB_APP_SECRET, 'utf8').digest('hex');
    const statements = r.stdout.split(/\r?\n/).filter((l) => /^insert into /.test(l));
    assert.deepEqual(statements, [`insert into cv_private.app_secret (id, sha256_hex) values (1, '${hash}') on conflict (id) do update set sha256_hex = excluded.sha256_hex, rotated_at = now();`]);
    assert.match(read('schema.sql'), /cv_private\.app_secret s where s\.id = 1\)\s+= encode\(sha256\(convert_to\(cv_private\.hdr\('x-cv-secret'\), 'UTF8'\)\), 'hex'\)/, 'the same hash the database computes');

    // a second run changes nothing (a new MASTER_KEY would make every stored login unreadable)
    const again = await run('setup.mjs', ['--env', file]);
    assert.equal(again.code, 0);
    assert.deepEqual(envOf(file), env);
    assert.match(again.stdout, /nothing: every secret was already there/);
    // a file with some values keeps them and gets the rest
    const partial = path.join(dir, 'partial.env');
    fs.writeFileSync(partial, 'SUPABASE_URL=https://your-project-ref.supabase.co\nMASTER_KEY=' + env.MASTER_KEY + '\n');
    await run('setup.mjs', ['--env', partial]);
    const p = envOf(partial);
    assert.deepEqual([p.SUPABASE_URL, p.MASTER_KEY], ['https://your-project-ref.supabase.co', env.MASTER_KEY]);
    assert.ok(p.DB_APP_SECRET && p.DB_APP_SECRET !== env.DB_APP_SECRET);
    // --print is the only way to see them
    const printed = await run('setup.mjs', ['--env', file, '--print']);
    for (const k of SECRETS) assert.ok(printed.stdout.includes(`${k}=${env[k]}`), k);
    assert.equal((await run('setup.mjs', ['--nope'])).code, 2);
  });

  test('scripts/vercel-env.mjs: names only, never a value; refuses a privileged database key; --dry-run touches nothing', async () => {
    const file = path.join(dir, 'vercel.env');
    const value = 'value-that-must-not-be-printed-TEST-0123456789';
    fs.writeFileSync(file, `# a comment\nSUPABASE_URL=https://your-project-ref.supabase.co\nSUPABASE_KEY=publishable-TEST\nMASTER_KEY=${value}\nAPP_ORIGIN=\nPORT=5180\nHOST=127.0.0.1\nBACKUP_DIR=x\n`);
    const r = await run('vercel-env.mjs', ['--env', file, '--dry-run']);
    assert.equal(r.code, 0, r.out);
    assert.match(r.stdout, /would set 3 variable\(s\) for "production": SUPABASE_URL, SUPABASE_KEY, MASTER_KEY$/m, 'empty lines and the local-only variables are left out');
    assert.ok(!r.out.includes(value));
    const only = await run('vercel-env.mjs', ['--env', file, '--dry-run', '--only', 'MASTER_KEY', '--target', 'preview']);
    assert.match(only.stdout, /would set 1 variable\(s\) for "preview": MASTER_KEY$/m);
    const bad = path.join(dir, 'bad.env');
    fs.writeFileSync(bad, `SUPABASE_KEY=${'sb_' + 'secret_'}TEST0123456789\n`);
    const refused = await run('vercel-env.mjs', ['--env', bad, '--dry-run']);
    assert.deepEqual([refused.code, /publishable \(anon\) key only/.test(refused.stderr)], [2, true]);
    for (const args of [[], ['--env', path.join(dir, 'nope.env')], ['--env', file, '--target', 'everywhere'], ['--env', file, '--value', 'x']]) assert.equal((await run('vercel-env.mjs', args)).code, 2, args.join(' '));
    // the values travel on standard input, never as an argument
    const src = read('scripts/vercel-env.mjs');
    assert.match(src, /vercel\(\['env', 'add', name, opt\.target\], value\)/);
    assert.ok(!/\['env', 'add', name, [^\]]*value[^\]]*\]/.test(src));
  });

  test('scripts/first-admin.mjs: the same setup from the command line, system mode, password from the terminal, recovery code shown once', async () => {
    // A stand-in for PostgREST on a local port: records what the script sends, answers like the real thing.
    const seen = [];
    let existing = [];
    const server = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        const sent = raw ? JSON.parse(raw) : null;
        seen.push({ method: req.method, url: req.url, headers: req.headers, body: sent });
        let answer = [];
        if (req.method === 'GET') answer = req.url.startsWith('/rest/v1/cv_orgs') ? existing : [];
        else if (req.method === 'POST') answer = (Array.isArray(sent) ? sent : [sent]).map((row) => ({ id: req.url.startsWith('/rest/v1/cv_setup') ? 1 : crypto.randomUUID(), ...row }));
        else if (req.method === 'PATCH') answer = [{ id: crypto.randomUUID(), ...sent }];
        res.writeHead(req.method === 'POST' ? 201 : 200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(answer));
      });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const secrets = { SUPABASE_KEY: 'anon-key-for-the-TEST', DB_APP_SECRET: 'db-app-secret-for-the-script-TEST-0123456789', KEY_PEPPER: 'pepper-for-the-script-TEST', SESSION_SECRET: 'session-for-the-script-TEST', MASTER_KEY: crypto.randomBytes(32).toString('base64') };
    const file = path.join(dir, 'admin.env');
    fs.writeFileSync(file, [`SUPABASE_URL=http://127.0.0.1:${server.address().port}`, ...Object.entries(secrets).map(([k, v]) => `${k}=${v}`)].join('\n'));
    const args = ['--env', file, '--workspace', 'Acme Media', '--name', 'Dana Lee', '--email', 'Dana@Example.com'];
    try {
      const r = await run('first-admin.mjs', args, { input: `${PW}\n` });
      assert.equal(r.code, 0, r.out);
      const code = r.stdout.split(/\r?\n/).find((l) => /^rc_[0-9A-Za-z]{43}$/.test(l));
      assert.ok(code, 'the recovery code is printed, on a line of its own');
      assert.equal(r.stdout.split(code).length, 2, 'once');
      assert.match(r.stdout, /workspace "Acme Media" created, owner dana@example\.com/);
      assert.match(r.stdout, /remove SETUP_TOKEN/);
      for (const s of [PW, ...Object.values(secrets)]) assert.ok(!r.out.includes(s), 'a secret was printed');
      // what went to the database: system mode, never a workspace header, never the password or the code in clear
      assert.ok(seen.length >= 6);
      for (const s of seen) assert.deepEqual([s.headers['x-cv-secret'], s.headers['x-cv-mode'] === 'system' || Boolean(s.headers['x-cv-org'])], [secrets.DB_APP_SECRET, true]);
      const wrote = (table) => seen.filter((s) => s.method === 'POST' && s.url.startsWith(`/rest/v1/${table}`)).map((s) => s.body);
      assert.deepEqual(wrote('cv_orgs').map((b) => [b.name, b.status]), [['Acme Media', 'active']]);
      assert.equal(wrote('cv_setup').length, 1, 'the one slot is taken first');
      assert.ok(seen.findIndex((s) => s.url.startsWith('/rest/v1/cv_setup')) < seen.findIndex((s) => s.method === 'POST' && s.url.startsWith('/rest/v1/cv_orgs')));
      const [acc] = wrote('cv_accounts');
      assert.deepEqual([acc.email_lc, acc.name, /^scrypt\$/.test(acc.pw_hash), 'is_vendor' in acc], ['dana@example.com', 'Dana Lee', true, false]);
      assert.equal(acc.recovery_hash, crypto.createHmac('sha256', secrets.KEY_PEPPER).update(`recovery:${code}`).digest('hex'), 'hashed with the deployment\'s own pepper');
      const sentText = JSON.stringify(seen.map((s) => s.body));
      assert.ok(!sentText.includes(PW) && !sentText.includes(code));
      assert.equal(seen.filter((s) => /cv_sessions/.test(s.url)).length, 0, 'the script signs nobody in');

      // a database that has a workspace: refused before anything is written
      existing = [{ id: crypto.randomUUID() }];
      seen.length = 0;
      const second = await run('first-admin.mjs', args, { input: `${PW}\n` });
      assert.equal(second.code, 1);
      assert.match(second.stderr, /already has a workspace/);
      assert.equal(seen.filter((s) => s.method !== 'GET').length, 0);
      existing = [];

      // refuses to run half-configured or half-asked, and before anything is sent
      seen.length = 0;
      const short = path.join(dir, 'short.env');
      fs.writeFileSync(short, `SUPABASE_URL=http://127.0.0.1:${server.address().port}\nSUPABASE_KEY=x\n`);
      for (const [a, opts, text] of [
        [[], {}, /usage:/],
        [['--env', file], {}, /usage:/],
        [['--env', path.join(dir, 'nope.env'), '--workspace', 'A B', '--name', 'N', '--email', 'n@example.com'], {}, /no such env file/],
        [['--env', short, '--workspace', 'A B', '--name', 'N', '--email', 'n@example.com'], {}, /not complete/],
        [[...args, '--password', PW], {}, /unknown or incomplete option/],
        [args, { input: '' }, /no password given/],
        [args, { env: { ...bare(), VERCEL: '1' }, input: `${PW}\n` }, /local script/],
      ]) {
        const x = await run('first-admin.mjs', a, opts);
        assert.equal(x.code, 2, a.join(' '));
        assert.match(x.stderr, text);
      }
      const weak = await run('first-admin.mjs', args, { input: 'short\n' });
      assert.deepEqual([weak.code, /weak_password/.test(weak.stderr)], [1, true], weak.out);
      assert.equal(seen.filter((s) => s.method !== 'GET').length, 0, 'none of the refused runs wrote anything');
      assert.ok(!/--password/.test(read('scripts/first-admin.mjs').split('\n').filter((l) => !l.startsWith('//')).join('\n')), 'the password is never an argument');
    } finally {
      await new Promise((r) => server.close(r));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('no operator layer: this install has one owner, the agency that runs it', () => {
  let tables;
  let A;
  beforeEach(() => {
    auth.invalidateKey();
    auth.invalidateSession();
    orgs.invalidateOrg();
    invalidateSettings();
    account.forgetWorkspace();
    tables = mockDb(db, {});
    A = makeOrg(tables, 'Alpha');
  });

  const WORDS = /vendor|is_vendor|cv_traffic|cv_ai_log|VENDOR_|TRAFFIC_|AI_LOG_|operatorClaude|operatorAi|traffic\.js/i;
  /** Every text file the package ships and runs (the tests and the two gate scripts name the words to forbid them). */
  function shipped() {
    const out = ['schema.sql', 'server.js', 'vercel.json', 'package.json', '.env.example', '.gitignore', '.vercelignore'];
    const walk = (d) => {
      for (const ent of fs.readdirSync(path.join(ROOT, d), { withFileTypes: true })) {
        const p = `${d}/${ent.name}`;
        if (ent.isDirectory()) walk(p);
        else if (/\.(m?js|css|html|json|svg|sql)$/.test(ent.name)) out.push(p);
      }
    };
    for (const d of ['api', 'lib', 'public', 'scripts']) walk(d);
    return out.filter((f) => !['scripts/leak-gate.mjs', 'scripts/scan-secrets.mjs'].includes(f));
  }

  test('the files of the console, the page-view counter and the AI log are gone, and nothing loads them', () => {
    for (const f of [
      'lib/vendor.js', 'lib/routes/vendor.js', 'lib/traffic.js', 'lib/routes/traffic.js', 'lib/ai-log.js',
      'public/js/pages/vendor.js', 'public/css/pages/vendor.css', 'public/js/mock/vendor.js', 'public/js/traffic.js', 'public/js/pages/auth-signup.js',
      'scripts/create-vendor.mjs', 'test/vendor.test.js', 'test/vendor-channels.test.js', 'test/traffic.test.js', 'test/ai-log.test.js',
      'db', 'docs', '.vercel', '.git', 'node_modules',
    ]) assert.equal(exists(f), false, f);
    for (const f of ['schema.sql', 'README.md', 'SETUP-FOR-CLAUDE.md', 'SECURITY.md', 'LICENSE', 'scripts/setup.mjs', 'scripts/first-admin.mjs', 'scripts/kb-load.mjs', 'scripts/live-isolation.mjs', 'public/js/pages/auth-setup.js']) assert.equal(exists(f), true, f);
    for (const page of ['index.html', 'privacy.html', 'terms.html', 'security.html', 'acceptable-use.html']) {
      const html = read(`public/${page}`);
      for (const m of html.matchAll(/(?:src|href)="((?:js|css|img)\/[^"?#]+)/g)) assert.ok(exists('public/' + m[1]), `${page} links ${m[1]}, which is missing`);
      assert.ok(!WORDS.test(html), page);
    }
  });

  test('no shipped file says the words', () => {
    const files = shipped();
    assert.ok(files.length > 80, `only ${files.length} files scanned`);
    const hits = [];
    for (const f of files) {
      read(f).split('\n').forEach((line, i) => {
        if (WORDS.test(line)) hits.push(`${f}:${i + 1}  ${line.trim().slice(0, 80)}`);
      });
    }
    assert.deepEqual(hits, []);
  });

  test('no route: what the console answered to is 404 for a signed-in owner and 401 without a session', async () => {
    for (const [method, url] of [
      ['GET', '/api/vendor/health'], ['GET', '/api/vendor/orgs'], ['GET', `/api/vendor/orgs/${A.id}`], ['POST', `/api/vendor/orgs/${A.id}/suspend`], ['POST', `/api/vendor/orgs/${A.id}/restore`],
      ['POST', '/api/vendor/invites'], ['GET', '/api/vendor/chats'], ['GET', '/api/vendor/traffic'], ['GET', '/api/vendor/ai-log'], ['POST', `/api/vendor/orgs/${A.id}/owner-reset`],
      ['POST', '/api/public/hit'], ['POST', '/api/auth/signup'],
    ]) {
      const b = method === 'GET' ? undefined : {};
      const signedIn = await call(handleRequest, { method, url, body: b, headers: A.headers });
      assert.deepEqual([signedIn.status, signedIn.json], [404, { error: 'not_found' }], `${method} ${url}`);
      const anon = await call(handleRequest, { method, url, body: b });
      assert.equal(anon.status, 401, `anon ${method} ${url}`);
    }
    assert.equal(orgs.getOrg && (await orgs.getOrg(A.id)).status, 'active', 'nothing suspended anything');
  });

  test('no table, function, limit, variable or flag', async () => {
    for (const t of [...tenant.TENANT_TABLES, ...tenant.GLOBAL_TABLES, ...backup.ALL_TABLES]) assert.ok(!/vendor|traffic|ai_log/.test(t), t);
    assert.deepEqual([...tenant.RPC_ALLOW].sort(), ['cv_kb_search', 'cv_login_hit', 'cv_rate_hit']);
    assert.ok(tenant.GLOBAL_TABLES.has('cv_setup'));
    assert.ok(!Object.keys(limits.DEFAULT_LIMITS).some((k) => /operator/i.test(k)));
    assert.ok(!Object.keys(limits.MAX_LIMITS).some((k) => /operator/i.test(k)));
    const profile = await call(handleRequest, { url: '/api/account', headers: A.headers });
    assert.ok(!('isVendor' in profile.json));
    tables.cv_ai_keys = [];
    const integ = await call(handleRequest, { url: '/api/integrations', headers: A.headers });
    assert.equal(integ.status, 200);
    assert.ok(!('operator' in integ.json.claude), 'no included key: every install uses the keys its admin adds');
    assert.equal(integ.json.claude.working, 0);
    // no key comes from the environment either
    const env = read('.env.example');
    assert.ok(!/^(ANTHROPIC|GEMINI|GOOGLE|CLAUDE)[A-Z_]*(KEY|TOKEN|SECRET)=/m.test(env));
    process.env.VENDOR_CLAUDE_KEY = 'sk-ant-FAKE-TEST-KEY-not-real-0001';
    process.env.VENDOR_CLAUDE_UNTIL = '2999-01-01T00:00:00Z';
    try {
      const research = await import('../lib/research.js');
      assert.equal(await A.run(() => research.claudeAccess()), null, 'a workspace without its own key has no Claude, whatever the environment holds');
      const status = await call(handleRequest, { url: '/api/assistant', headers: A.headers });
      assert.deepEqual([status.json.available, status.json.reason], [false, 'no_key']);
    } finally {
      delete process.env.VENDOR_CLAUDE_KEY;
      delete process.env.VENDOR_CLAUDE_UNTIL;
    }
  });

  test('the package: name, licence, scripts, no dependency, no region, crons at most once a day each', () => {
    const pkg = JSON.parse(read('package.json'));
    assert.deepEqual([pkg.name, pkg.version, pkg.license, pkg.type], ['dex', '1.0.0', 'SEE LICENSE IN LICENSE', 'module']);
    assert.equal(typeof pkg.author, 'string');
    assert.deepEqual([pkg.dependencies, pkg.devDependencies], [undefined, undefined]);
    for (const s of ['start', 'setup', 'test', 'gate', 'scan', 'check', 'backup', 'isolation']) assert.ok(pkg.scripts[s], s);
    const vercel = JSON.parse(read('vercel.json'));
    assert.equal(vercel.regions, undefined);
    assert.equal(vercel.redirects, undefined);
    for (const c of vercel.crons) assert.match(c.schedule, /^\d{1,2} \d{1,2} \* \* \*$/, `${c.path}: once a day (the Hobby plan allows no more)`);
    const license = read('LICENSE');
    assert.match(license, /^Dex licence\r?\n/);
    assert.match(license, /remove, disable, change or get around the license key check/);
    assert.match(read('CLAUDE.md'), /Never edit, remove, disable, stub or get around the license key check/);
    assert.equal(license.split(/\r?\n/).filter((l) => /^Copyright \(c\) /.test(l)).length, 1);
    // the knowledge base ships empty: no notes file in the package, the loader documents the format
    assert.ok(!fs.readdirSync(ROOT).some((f) => /\.jsonl$/.test(f)));
    assert.match(read('scripts/kb-load.mjs'), /chunks\.jsonl[\s\S]{0,200}"title"[\s\S]{0,80}"tags"[\s\S]{0,80}"text"/);
  });

  test('the documents for the installer are there and say the things that must not be missed', () => {
    const setup = read('SETUP-FOR-CLAUDE.md');
    for (const must of ['schema.sql', 'node scripts/setup.mjs', 'cv_private.app_secret', 'service_role', 'SETUP_TOKEN', 'APP_ORIGIN', 'node scripts/live-isolation.mjs --env .env', 'npm run check', 'MASTER_KEY', 'vercel env add', 'Hobby', 'PowerShell', 'never do', 'node scripts/first-admin.mjs', 'chunks.jsonl', 'Node.js 18'])
      assert.ok(setup.toLowerCase().includes(must.toLowerCase()), `SETUP-FOR-CLAUDE.md does not mention ${must}`);
    const security = read('SECURITY.md');
    for (const must of ['row-level security', 'MASTER_KEY', 'no MFA', 'not end-to-end', 'DB_APP_SECRET', 'service_role']) assert.ok(security.toLowerCase().includes(must.toLowerCase()), `SECURITY.md does not mention ${must}`);
    const readme = read('README.md');
    for (const must of ['public/brand.js', 'lib/brand.js', 'SETUP-FOR-CLAUDE.md', 'license key', 'npm run check']) assert.ok(readme.includes(must), `README.md does not mention ${must}`);
    for (const doc of [setup, security, readme]) assert.ok(!/\bvendor console\b|operator console/i.test(doc));
  });
});
