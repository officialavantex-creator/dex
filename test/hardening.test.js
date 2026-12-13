// Fixes from the backend security review (2026-12): one test per finding that is not covered next to the code
// it belongs to. Owner, sign-in limits, password change, join: test/account.test.js. Password re-check on the
// lifecycle routes: test/lifecycle.test.js. Purge audit: test/housekeeping.test.js.
import { describe, test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTestEnv, mockDb, call, makeOrg, addAccount, TEST_PASSWORD } from './helpers.js';

setTestEnv();
const { db, DbError, clientError, dbSafeMessage } = await import('../lib/db.js');
const { TenantError } = await import('../lib/tenant.js');
const auth = await import('../lib/auth.js');
const orgs = await import('../lib/orgs.js');
const { encrypt } = await import('../lib/crypto.js');
const H = await import('../lib/handler.js');
const { handleRequest, invalidateSettings, weakerSecurity } = H;

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const uuid = () => crypto.randomUUID();

describe('review fixes', () => {
  let tables;
  let A;
  let owner; // A's admin: an e-mail account, the workspace's owner
  let co; // a second admin with an account
  let raw; // a third admin signed in with a raw access key
  const api = (who, method, url, body) => call(handleRequest, { method, url, body, headers: who.headers });
  const acts = (action) => tables.cv_activity.filter((a) => a.action === action);
  const security = () => tables.cv_settings.find((s) => s.k === 'security' && s.org_id === A.id)?.v;

  beforeEach(() => {
    auth.invalidateKey();
    auth.invalidateSession();
    orgs.invalidateOrg();
    invalidateSettings();
    tables = mockDb(db, { cv_activity: [], cv_settings: [], cv_channels: [], cv_teams: [], cv_accounts: [], cv_rate: [], cv_stats: [], cv_alerts: [], cv_gmails: [] });
    A = makeOrg(tables, 'Alpha');
    owner = { row: A.adminKey, headers: A.headers };
    addAccount(tables, A.adminKey, { email: 'owner@example.com', owner: true, accountKey: true });
    co = A.addKey({ role: 'admin', name: 'Co admin' });
    addAccount(tables, co.row, { email: 'co@example.com', accountKey: true });
    raw = A.addKey({ role: 'admin', name: 'Raw key admin' });
    tables.cv_settings.push({ org_id: A.id, k: 'security', v: { autoLockMin: 5, askKeyBeforeReveal: true, clipboardClearSec: 30, maxWrongTries: 5 } });
  });

  /* ---------- 6. security settings that weaken protection ---------- */

  test('weakerSecurity: what counts as weaker', () => {
    const cur = { autoLockMin: 5, askKeyBeforeReveal: true, clipboardClearSec: 30, maxWrongTries: 5 };
    assert.deepEqual(weakerSecurity(cur, cur), []);
    assert.deepEqual(weakerSecurity(cur, { ...cur, autoLockMin: 3, maxWrongTries: 3, clipboardClearSec: 600 }), [], 'stricter, or the clipboard: no');
    assert.deepEqual(weakerSecurity(cur, { ...cur, askKeyBeforeReveal: false }), ['askKeyBeforeReveal on -> off']);
    assert.deepEqual(weakerSecurity(cur, { ...cur, autoLockMin: 0 }), ['autoLockMin 5 -> 0']);
    assert.deepEqual(weakerSecurity(cur, { ...cur, autoLockMin: 60, maxWrongTries: 50 }), ['autoLockMin 5 -> 60', 'maxWrongTries 5 -> 50']);
    assert.deepEqual(weakerSecurity({ ...cur, autoLockMin: 0, askKeyBeforeReveal: false }, { ...cur, autoLockMin: 10, askKeyBeforeReveal: true }), [], 'switching protection ON is never weaker');
  });

  test('askKeyBeforeReveal cannot be switched off from a session alone: owner only, with the password, and it is logged first', async () => {
    const off = { security: { askKeyBeforeReveal: false } };
    // the same session that could read the vault next: no password in the request -> nothing changes
    const bare = await api(owner, 'PUT', '/api/settings', off);
    assert.deepEqual([bare.status, bare.json], [400, { error: 'password_required' }]);
    assert.deepEqual((await api(owner, 'PUT', '/api/settings', { ...off, password: 'not the password' })).json, { error: 'wrong_password' });
    // a co-admin, even with their own right password; an admin on a raw access key
    assert.deepEqual([(await api(co, 'PUT', '/api/settings', { ...off, password: TEST_PASSWORD })).status, (await api(co, 'PUT', '/api/settings', { ...off, password: TEST_PASSWORD })).json], [403, { error: 'owner_only' }]);
    assert.deepEqual((await api(raw, 'PUT', '/api/settings', { ...off, key: raw.raw })).json, { error: 'owner_only' });
    assert.equal(security().askKeyBeforeReveal, true, 'still on');
    assert.equal(acts('security_weakened').length, 0);
    assert.equal(acts('settings_change').length, 0);
    // the owner with the password
    const ok = await api(owner, 'PUT', '/api/settings', { ...off, password: TEST_PASSWORD });
    assert.equal(ok.status, 200);
    assert.equal(security().askKeyBeforeReveal, false);
    assert.deepEqual(acts('security_weakened').map((a) => [a.key_id, a.detail]), [[A.adminKey.id, 'askKeyBeforeReveal on -> off']]);
    assert.ok(!JSON.stringify(tables.cv_activity).includes(TEST_PASSWORD));
  });

  test('other weakenings (auto-lock off / longer, more wrong tries) need the account password; stricter changes do not', async () => {
    // stricter, and settings that are not a gate: as before, no password
    assert.equal((await api(co, 'PUT', '/api/settings', { security: { autoLockMin: 2, maxWrongTries: 3, clipboardClearSec: 120 }, alerts: { noUploadDays: 9 } })).status, 200);
    assert.equal(acts('security_weakened').length, 0);
    for (const body of [{ autoLockMin: 0 }, { autoLockMin: 30 }, { maxWrongTries: 9 }]) {
      assert.deepEqual((await api(co, 'PUT', '/api/settings', { security: body })).json, { error: 'password_required' }, JSON.stringify(body));
      assert.deepEqual((await api(raw, 'PUT', '/api/settings', { security: body })).json, { error: 'password_login_required' }, 'a session made with an access key has no password to prove');
    }
    assert.deepEqual([security().autoLockMin, security().maxWrongTries], [2, 3]);
    const ok = await api(co, 'PUT', '/api/settings', { security: { autoLockMin: 0 }, password: TEST_PASSWORD });
    assert.equal(ok.status, 200);
    assert.deepEqual(acts('security_weakened').map((a) => a.detail), ['autoLockMin 2 -> 0']);
    // no activity row, no change: the row is written BEFORE the setting
    const insert = db.insert;
    db.insert = async (name, rows, opts) => {
      if (name === 'cv_activity') throw new DbError(500, { message: 'activity is down' });
      return insert(name, rows, opts);
    };
    try {
      const r = await api(co, 'PUT', '/api/settings', { security: { maxWrongTries: 40 }, password: TEST_PASSWORD });
      assert.equal(r.status, 502);
      assert.equal(security().maxWrongTries, 3);
    } finally {
      db.insert = insert;
    }
  });

  test('the password for a weaker setting is guess-limited atomically: 30 parallel guesses get 5 checks', async () => {
    const burst = await Promise.all(Array.from({ length: 30 }, (_, i) => api(owner, 'PUT', '/api/settings', { security: { askKeyBeforeReveal: false }, password: `guess number ${i}` })));
    assert.deepEqual([burst.filter((r) => r.json.error === 'wrong_password').length, burst.filter((r) => r.status === 429 && r.json.error === 'too_many_attempts').length], [5, 25]);
    assert.equal((await api(owner, 'PUT', '/api/settings', { security: { askKeyBeforeReveal: false }, password: TEST_PASSWORD })).status, 429, 'then even the right password waits');
    assert.equal(security().askKeyBeforeReveal, true);
  });

  /* ---------- 2. the reveal re-check ---------- */

  test('reveal with askKeyBeforeReveal: the password try is reserved before the check (a burst of 30 gets 5), a right one gives it back', async () => {
    const ch = { id: uuid(), org_id: A.id, team_id: null, url: 'https://www.youtube.com/@one', title: 'One', status: 'active', secrets: await A.run(() => encrypt({ gmail: 'one@example.com', password: 'vault-secret-1', recovery_email: '', recovery_phone: '', totp_secret: '', backup_codes: [], other: [] })) };
    tables.cv_channels.push(ch);
    const reveal = (password) => api(owner, 'POST', `/api/channels/${ch.id}/reveal`, { field: 'password', password });
    for (let i = 0; i < 8; i++) assert.equal((await reveal(TEST_PASSWORD)).json.value, 'vault-secret-1', 'right passwords never add up to a lockout');
    const burst = await Promise.all(Array.from({ length: 30 }, (_, i) => reveal(`guess number ${i}`)));
    assert.deepEqual([burst.filter((r) => r.status === 403 && r.json.error === 'key_required').length, burst.filter((r) => r.status === 429 && r.json.error === 'too_many_attempts').length], [5, 25]);
    assert.equal(acts('reveal_denied').length, 5, 'a refused try was not checked');
    assert.ok(!JSON.stringify(burst.map((r) => r.json)).includes('vault-secret-1'));
    assert.equal((await reveal(TEST_PASSWORD)).status, 429);
  });

  /* ---------- 8. no raw internal error text ---------- */

  test('clientError / dbSafeMessage: database, network and programming errors become one stable word; a TenantError is thrown on', () => {
    const err = console.error;
    console.error = () => {};
    try {
      assert.equal(clientError(new DbError(409, { code: '23514', message: 'new row for relation "cv_channels" violates check constraint "cv_channels_status_check"' })), 'database_error');
      assert.equal(clientError(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET', message: 'socket hang up 10.0.0.5:5432' } })), 'network_error');
      assert.equal(clientError(new TypeError("Cannot read properties of undefined (reading 'id')")), 'server_error');
      assert.equal(clientError(Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' })), 'timeout');
      assert.equal(clientError(new Error('This channel does not exist any more.')), 'This channel does not exist any more.', 'a sentence the app wrote itself passes');
      assert.equal(clientError(new Error('x'.repeat(500)), 50).length, 50);
      assert.equal(clientError(new Error('')), 'failed');
      assert.throws(() => clientError(new TenantError('db PATCH cv_channels: org_id of another workspace')), TenantError);
      assert.equal(dbSafeMessage(new DbError(500, { message: 'relation "cv_research" does not exist' })), 'database_error');
      assert.equal(dbSafeMessage(new Error('Gemini is busy.')), 'Gemini is busy.');
      assert.throws(() => dbSafeMessage(new TenantError('x')), TenantError);
    } finally {
      console.error = err;
    }
  });

  test('import and refresh: a database failure is answered with a stable word, never with the database\'s own text', async () => {
    const insert = db.insert;
    const update = db.update;
    const realFetch = globalThis.fetch;
    const err = console.error;
    const logged = [];
    console.error = (...a) => logged.push(a.join(' '));
    const LEAK = 'new row for relation "cv_channels" violates check constraint "cv_channels_secret_shape"';
    db.insert = async (name, rows, opts) => {
      if (name === 'cv_channels') throw new DbError(400, { code: '23514', message: LEAK });
      return insert(name, rows, opts);
    };
    try {
      const imp = await api(raw, 'POST', '/api/import', { rows: [{ url: 'https://www.youtube.com/@fresh-one' }] });
      assert.equal(imp.status, 200);
      assert.deepEqual(imp.json.errors.map((e) => e.error), ['database_error']);
      assert.ok(!JSON.stringify(imp.json).includes('cv_channels') && !JSON.stringify(imp.json).includes('constraint'));
      assert.ok(logged.some((l) => l.includes('cv_channels_secret_shape')), 'the detail is in the server log');
      // single refresh: the network to YouTube is down AND the database complains; the client hears neither's words
      db.insert = insert;
      const ch = { id: uuid(), org_id: A.id, team_id: null, url: 'https://www.youtube.com/@one', handle: '@one', title: 'One', status: 'active', secrets: null };
      tables.cv_channels.push(ch);
      globalThis.fetch = async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET', message: 'connect ECONNRESET 10.0.0.5:443' } }); };
      db.update = async (name, m, p) => {
        if (name === 'cv_channels') throw new DbError(400, { code: '23514', message: LEAK });
        return update(name, m, p);
      };
      const r = await api(raw, 'POST', `/api/channels/${ch.id}/refresh`, {});
      const text = JSON.stringify(r.json) + JSON.stringify(tables.cv_activity);
      for (const s of ['cv_channels_secret_shape', 'constraint', 'ECONNRESET', '10.0.0.5', 'relation']) assert.ok(!text.includes(s), `"${s}" reached the client or the customer's log: ${JSON.stringify(r.json)}`);
      assert.ok([422, 502].includes(r.status), String(r.status));
    } finally {
      db.insert = insert;
      db.update = update;
      globalThis.fetch = realFetch;
      console.error = err;
    }
  });

  test('no route sends a caught error\'s own message to the client (source check)', () => {
    // every `e.message` that is not a console line must go through clientError / dbSafeMessage, be an own error
    // class's payload, or sit on a line that only tests the text
    const allowed = /console\.(error|log|warn)|clientError\(|dbSafeMessage\(|\.test\(String\(e\??\.message|typeof e\??\.message|e\.message = |cleanGmailRules|instanceof/;
    const offenders = [];
    for (const f of ['handler.js', 'gmails.js', 'channels-extra.js', 'backup.js', 'lifecycle.js', 'limits.js', 'account.js', 'finance.js', 'owner.js', 'auth.js', 'routes/account.js', 'routes/lifecycle.js', 'routes/finance.js']) {
      const lines = fs.readFileSync(path.join(ROOT, 'lib', f), 'utf8').split('\n');
      lines.forEach((line, i) => {
        if (!/\be\d?\??\.message\b|String\(e\)/.test(line) || allowed.test(line)) return;
        if (f === 'handler.js' && /fail\(400, e\.message\)/.test(line) && /cleanGmailRules/.test(lines.slice(Math.max(0, i - 4), i).join('\n'))) return; // the rules' own validation words
        if (f === 'handler.js' && /\[tenant\]|\[db\]|\[api\]/.test(line)) return;
        offenders.push(`lib/${f}:${i + 1}  ${line.trim().slice(0, 120)}`);
      });
    }
    assert.deepEqual(offenders, []);
  });

  /* ---------- 11. what is deployed ---------- */

  test('.vercelignore: scripts, tests, documents, schema and env files stay local; public/mock-data is deployed', () => {
    const lines = fs.readFileSync(path.join(ROOT, '.vercelignore'), 'utf8').split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
    for (const must of ['scripts/', 'test/', 'schema.sql', 'README.md', 'SETUP-FOR-CLAUDE.md', 'SECURITY.md', 'LICENSE', '.env', '.env.*', 'server.js', 'data/']) assert.ok(lines.includes(must), `${must} must stay out of a deploy`);
    // a minimal reading of the ignore rules (last match wins; a name without a slash matches in every folder)
    const ignored = (file) => {
      let out = false;
      for (const raw of lines) {
        const neg = raw.startsWith('!');
        const rule = neg ? raw.slice(1) : raw;
        const dir = rule.endsWith('/');
        const pat = rule.replace(/\/\*\*$/, '/').replace(/\/$/, '');
        const rx = new RegExp(`^${pat.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*')}$`);
        const parts = file.split('/');
        let hit = false;
        if (pat.includes('/')) hit = file === pat || file.startsWith(`${pat}/`);
        else hit = parts.some((p, i) => rx.test(p) && (!dir || i < parts.length - 1));
        if (hit) out = !neg;
      }
      return out;
    };
    const samples = fs.readdirSync(path.join(ROOT, 'public', 'mock-data'));
    assert.ok(samples.length >= 1);
    for (const f of samples) assert.equal(ignored(`public/mock-data/${f}`), false, `public/mock-data/${f} must be deployed (mock / demo mode reads it)`);
    for (const f of ['public/index.html', 'public/js/api.js', 'api/index.js', 'lib/handler.js', 'vercel.json', 'package.json']) assert.equal(ignored(f), false, f);
    for (const f of ['scripts/leak-gate.mjs', 'test/helpers.js', 'SECURITY.md', 'SETUP-FOR-CLAUDE.md', 'README.md', 'LICENSE', 'schema.sql', '.env', '.env.local', '.env.production', 'data/x/run.json', 'apps/data/y.json', 'server.js', 'debug.log']) assert.equal(ignored(f), true, f);
    assert.ok(!lines.some((l) => !l.startsWith('!') && /sample\.json$|^\*\.json$|mock-data|^public\/?$/.test(l)), 'no rule names a sample file, json files, or public/');
  });

  /* ---------- 9. the public texts say what the code does ---------- */

  test('the four public texts are templates that say what the software does, and claim nothing more', () => {
    const page = (f) => fs.readFileSync(path.join(ROOT, 'public', f), 'utf8');
    const sec = page('security.html').replace(/\s+/g, ' ');
    const priv = page('privacy.html').replace(/\s+/g, ' ');
    for (const f of ['privacy.html', 'terms.html', 'security.html', 'acceptable-use.html']) {
      const html = page(f);
      assert.match(html, /<!-- TEMPLATE /, `${f} says it is a template`);
      assert.match(html, /\[Your company\]/, `${f}: the company is a placeholder filled from public/brand.js`);
      assert.match(html, /\[support e-mail\]/, `${f}: so is the support address`);
      assert.ok(!/vendor|operator|mentor|student|course|traffic\.js|page views? (are|is) counted/i.test(html), `${f} names nothing of a hosted service`);
      assert.ok(!/<script src="js\/traffic\.js"/.test(html));
    }
    // encryption at rest with a per-workspace key from the server's master key; never "end-to-end" as a claim
    assert.match(sec, /AES-256-GCM/);
    assert.match(sec, /MASTER_KEY/);
    assert.match(sec, /not end-to-end encryption/i);
    assert.match(priv, /not end-to-end encryption/i);
    for (const t of [sec, priv]) assert.ok(!/(?<!not )end-to-end encrypt/i.test(t), 'no claim of end-to-end encryption');
    assert.match(sec, /row-level security/i);
    assert.match(sec, /HttpOnly/);
    assert.match(sec, /no multi-factor/i, 'the known gap is said');
    assert.match(priv, /session cookie/i);
    assert.match(priv, /Vercel/);
    assert.match(priv, /Supabase/);
    assert.match(priv, /no analytics/i);
  });
});
