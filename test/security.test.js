// Security fixes: M1 reveal rate limit, M3 headers, L1 server-side sessions,
// L3 secrets PATCH needs reveal, L4 duplicate 409 scope, L5 other_labels, L6 totp + askKeyBeforeReveal,
// L8 GCM tag length, L10 same-origin check.
import { describe, test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { setTestEnv, mockDb, call } from './helpers.js';

setTestEnv();
const { db } = await import('../lib/db.js');
const auth = await import('../lib/auth.js');
const { hashKey, encrypt, decrypt } = await import('../lib/crypto.js');
const { handleRequest, invalidateSettings, REVEAL_LIMIT, activityGroupFilter } = await import('../lib/handler.js');
const { SECURITY_HEADERS, INLINE_SCRIPT_HASHES } = await import('../lib/headers.js');

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const TEAM_A = 'aaaaaaaa-0000-4000-8000-0000000000a1';
const TEAM_B = 'bbbbbbbb-0000-4000-8000-0000000000b2';
const CH_A = 'cccccccc-0000-4000-8000-0000000000aa';
const CH_B = 'cccccccc-0000-4000-8000-0000000000bb';
const K_REVEAL = 'dddddddd-0000-4000-8000-0000000000a1'; // team A, reveal + copy2fa + edit + add
const K_EDIT = 'dddddddd-0000-4000-8000-0000000000a2'; // team A, edit only
const K_ADMIN = 'dddddddd-0000-4000-8000-0000000000ad';
const RAW_REVEAL = 'cv_tm_RRRRRRRRRRRRRRRRRRRRRRRR';
const RAW_ADMIN = 'cv_ad_AAAAAAAAAAAAAAAAAAAAAAAA';
const TOTP = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';

let tables;
const realFetch = globalThis.fetch;
after(() => {
  globalThis.fetch = realFetch;
});

const secrets = () =>
  encrypt({
    gmail: 'a@gmail.com',
    password: 'pw-1',
    totp_secret: TOTP,
    backup_codes: [{ code: '11112222', used: false }],
    other: [{ label: '', user: 'secret.login@example.com', password: 'x' }],
  });

function seed(securityOverrides = {}) {
  auth.invalidateKey();
  auth.invalidateSession();
  invalidateSettings();
  tables = mockDb(db, {
    cv_settings: [
      { k: 'security', v: { maxWrongTries: 5, askKeyBeforeReveal: false, ...securityOverrides } },
      { k: 'alerts', v: {} },
    ],
    cv_teams: [
      { id: TEAM_A, name: 'A' },
      { id: TEAM_B, name: 'B' },
    ],
    cv_keys: [
      { id: K_REVEAL, name: 'team a', role: 'team', team_id: TEAM_A, key_hash: hashKey(RAW_REVEAL), perms: { reveal: true, copy2fa: true, edit: true, add: true } },
      { id: K_EDIT, name: 'team a edit', role: 'team', team_id: TEAM_A, key_hash: 'e', perms: { edit: true } },
      { id: K_ADMIN, name: 'admin', role: 'admin', team_id: null, key_hash: hashKey(RAW_ADMIN), perms: {} },
    ],
    cv_channels: [
      { id: CH_A, team_id: TEAM_A, title: 'A chan', status: 'active', yt_id: 'UCTESTaaaaaaaaaaaaaaaaaa', secrets: secrets() },
      { id: CH_B, team_id: TEAM_B, title: 'B chan', status: 'active', yt_id: 'UCTESTbbbbbbbbbbbbbbbbbb', secrets: secrets() },
    ],
    cv_sessions: [],
    cv_activity: [],
  });
}

async function login(raw) {
  const r = await call(handleRequest, { method: 'POST', url: '/api/login', body: { key: raw } });
  assert.equal(r.status, 200, 'login');
  return { cookie: /^(cv_s=[^;]+)/.exec(r.headers['Set-Cookie'])[1] };
}

/** Session row + cookie for a key without going through /login (for keys whose raw value the test doesn't have). */
function sessionFor(keyId) {
  const sid = crypto.randomUUID();
  const exp = Math.floor(Date.now() / 1000) + 3600;
  tables.cv_sessions.push({ id: sid, key_id: keyId, expires_at: new Date(exp * 1000).toISOString(), revoked_at: null });
  return { cookie: `cv_s=${auth.signCookie(sid, exp)}` };
}

const reveal = (h, ch = CH_A, extra = {}) =>
  call(handleRequest, { method: 'POST', url: `/api/channels/${ch}/reveal`, body: { field: 'password', ...extra }, headers: h });

describe('security fixes', () => {
  beforeEach(() => seed());

  /* ---------- L1 sessions ---------- */

  test('L1: login creates a cv_sessions row; cookie carries the session id, not the key id', async () => {
    const h = await login(RAW_REVEAL);
    assert.equal(tables.cv_sessions.length, 1);
    const s = tables.cv_sessions[0];
    assert.equal(s.key_id, K_REVEAL);
    assert.ok(new Date(s.expires_at).getTime() > Date.now() + 11 * 3600e3);
    assert.equal(s.ip, '127.0.0.1');
    assert.equal(auth.verifyCookie(h.cookie.slice(5)).sid, s.id);
    assert.ok(!h.cookie.includes(K_REVEAL));
    assert.equal((await call(handleRequest, { url: '/api/session', headers: h })).json.authed, true);
  });

  test('L1: logout revokes the session row; the copied cookie stops working at once', async () => {
    const h = await login(RAW_REVEAL);
    assert.equal((await call(handleRequest, { url: '/api/overview', headers: h })).status, 200);
    const out = await call(handleRequest, { method: 'POST', url: '/api/logout', headers: h });
    assert.equal(out.status, 200);
    assert.ok(tables.cv_sessions[0].revoked_at, 'revoked_at set');
    assert.equal((await call(handleRequest, { url: '/api/overview', headers: h })).status, 401);
    assert.equal((await call(handleRequest, { url: '/api/session', headers: h })).json.authed, false);
  });

  test('L1: a validly signed cookie for an unknown, expired or revoked session is rejected', async () => {
    const exp = Math.floor(Date.now() / 1000) + 3600;
    const forged = { cookie: `cv_s=${auth.signCookie(crypto.randomUUID(), exp)}` };
    assert.equal((await call(handleRequest, { url: '/api/overview', headers: forged })).status, 401, 'unknown sid');
    const old = { cookie: `cv_s=${auth.signCookie(K_REVEAL, exp)}` };
    assert.equal((await call(handleRequest, { url: '/api/overview', headers: old })).status, 401, 'old key-id cookie');
    const h = await login(RAW_REVEAL);
    tables.cv_sessions[0].expires_at = new Date(Date.now() - 1000).toISOString();
    auth.invalidateSession();
    assert.equal((await call(handleRequest, { url: '/api/overview', headers: h })).status, 401, 'expired row');
  });

  test('L1: revoking a key revokes all its sessions', async () => {
    const t1 = await login(RAW_REVEAL);
    const t2 = await login(RAW_REVEAL);
    const admin = await login(RAW_ADMIN);
    const r = await call(handleRequest, { method: 'POST', url: `/api/keys/${K_REVEAL}/revoke`, headers: admin });
    assert.equal(r.status, 200);
    const mine = tables.cv_sessions.filter((s) => s.key_id === K_REVEAL);
    assert.equal(mine.length, 2);
    assert.ok(mine.every((s) => s.revoked_at));
    assert.ok(!tables.cv_sessions.find((s) => s.key_id === K_ADMIN).revoked_at, 'admin session untouched');
    for (const h of [t1, t2]) assert.equal((await call(handleRequest, { url: '/api/overview', headers: h })).status, 401);
  });

  /* ---------- M1 reveal rate limit ---------- */

  test(`M1: team key gets 429 reveal_rate on reveal #${REVEAL_LIMIT + 1}; one reveal_burst row; totp blocked too`, async () => {
    const h = await login(RAW_REVEAL);
    for (let i = 1; i <= REVEAL_LIMIT; i++) {
      const r = await reveal(h);
      assert.equal(r.status, 200, `reveal ${i}`);
    }
    const blocked = await reveal(h);
    assert.equal(blocked.status, 429);
    assert.equal(blocked.json.error, 'reveal_rate');
    assert.equal(blocked.json.value, undefined);
    assert.equal((await reveal(h, CH_A, { field: 'backup_codes' })).status, 429, 'backup reveal');
    assert.equal((await call(handleRequest, { method: 'POST', url: `/api/channels/${CH_A}/totp`, headers: h })).status, 429, 'totp');
    const bursts = tables.cv_activity.filter((a) => a.action === 'reveal_burst');
    assert.equal(bursts.length, 1, 'logged once');
    assert.equal(bursts[0].key_id, K_REVEAL);
    assert.match(bursts[0].detail, /^danger:/);
    assert.equal(tables.cv_activity.filter((a) => a.action === 'reveal_password').length, REVEAL_LIMIT);
  });

  test('M1: reveals older than 10 min and other keys do not count', async () => {
    const old = new Date(Date.now() - 11 * 60e3).toISOString();
    for (let i = 0; i < 40; i++) tables.cv_activity.push({ id: 1000 + i, at: old, key_id: K_REVEAL, action: 'reveal_password' });
    for (let i = 0; i < 40; i++) tables.cv_activity.push({ id: 2000 + i, at: new Date().toISOString(), key_id: K_ADMIN, action: 'reveal_password' });
    const h = await login(RAW_REVEAL);
    assert.equal((await reveal(h)).status, 200);
  });

  test('M1: admins are not blocked, but the burst is still logged once', async () => {
    const now = new Date().toISOString();
    for (let i = 0; i < REVEAL_LIMIT; i++) tables.cv_activity.push({ id: 3000 + i, at: now, key_id: K_ADMIN, action: 'view_2fa' });
    const h = await login(RAW_ADMIN);
    assert.equal((await reveal(h, CH_B)).status, 200);
    assert.equal((await reveal(h, CH_B)).status, 200);
    assert.equal(tables.cv_activity.filter((a) => a.action === 'reveal_burst' && a.key_id === K_ADMIN).length, 1);
  });

  /* ---------- L6 ---------- */

  test('L6: askKeyBeforeReveal also guards /totp', async () => {
    seed({ askKeyBeforeReveal: true });
    const h = await login(RAW_REVEAL);
    const url = `/api/channels/${CH_A}/totp`;
    assert.equal((await call(handleRequest, { method: 'POST', url, headers: h })).json.error, 'key_required');
    assert.equal((await call(handleRequest, { method: 'POST', url, body: { key: RAW_ADMIN }, headers: h })).status, 403, 'other key');
    const ok = await call(handleRequest, { method: 'POST', url, body: { key: RAW_REVEAL }, headers: h });
    assert.equal(ok.status, 200);
    assert.match(ok.json.code, /^\d{6}$/);
  });

  /* ---------- L3 ---------- */

  test('L3: edit-only key cannot change password/totp/backup/recovery; reveal+edit can, logged as secrets_changed', async () => {
    const editOnly = sessionFor(K_EDIT);
    const url = `/api/channels/${CH_A}`;
    for (const secretsPatch of [{ password: 'x' }, { totp_secret: '' }, { backup_codes: [] }, { recovery_email: 'r@x.com' }]) {
      const r = await call(handleRequest, { method: 'PATCH', url, body: { secrets: secretsPatch }, headers: editOnly });
      assert.equal(r.status, 403, JSON.stringify(secretsPatch));
    }
    assert.equal(decrypt(tables.cv_channels[0].secrets).password, 'pw-1', 'unchanged');
    const notes = await call(handleRequest, { method: 'PATCH', url, body: { notes: 'hi', secrets: { gmail: 'a@gmail.com' } }, headers: editOnly });
    assert.equal(notes.status, 200, 'non-secret edits and unchanged values still fine');
    const h = await login(RAW_REVEAL);
    const ok = await call(handleRequest, { method: 'PATCH', url, body: { secrets: { password: 'pw-2' } }, headers: h });
    assert.equal(ok.status, 200);
    const row = tables.cv_activity.find((a) => a.action === 'secrets_changed');
    assert.equal(row.detail, 'password');
    assert.ok(!JSON.stringify(tables.cv_activity).includes('pw-2'), 'no secret values in the log');
  });

  /* ---------- L5 ---------- */

  test('L5: vault other_labels hide the username from keys without reveal', async () => {
    const r = await call(handleRequest, { url: `/api/channels/${CH_A}`, headers: sessionFor(K_EDIT) });
    assert.deepEqual(r.json.vault.other_labels, ['Other']);
    const withReveal = await call(handleRequest, { url: `/api/channels/${CH_A}`, headers: await login(RAW_REVEAL) });
    assert.deepEqual(withReveal.json.vault.other_labels, ['secret.login@example.com']);
  });

  /* ---------- L4 ---------- */

  test("L4: duplicate 409 hides another team's channel id; own-scope duplicate still returns it", async () => {
    const page = (ytId) =>
      `<meta property="og:title" content="Dup"><script>{"externalId":"${ytId}","canonicalBaseUrl":"/@dup"}</script>`;
    let ytId = 'UCTESTbbbbbbbbbbbbbbbbbb';
    globalThis.fetch = async (u) => {
      const s = String(u);
      if (s.includes('youtube.com')) return new Response(s.includes('/about') ? page(ytId) : '', { status: 200 });
      return realFetch(u);
    };
    try {
      const h = await login(RAW_REVEAL);
      const other = await call(handleRequest, { method: 'POST', url: '/api/channels', body: { url: 'https://www.youtube.com/@dup' }, headers: h });
      assert.equal(other.status, 409);
      assert.equal(other.json.error, 'duplicate');
      assert.equal(other.json.id, null, 'no foreign id');
      assert.ok(!JSON.stringify(other.json).includes(CH_B));
      ytId = 'UCTESTaaaaaaaaaaaaaaaaaa';
      const own = await call(handleRequest, { method: 'POST', url: '/api/channels', body: { url: 'https://www.youtube.com/@dup' }, headers: h });
      assert.equal(own.status, 409);
      assert.equal(own.json.id, CH_A);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  /* ---------- L10 ---------- */

  test('L10: state-changing requests need a same-origin Origin or Referer', async () => {
    const h = await login(RAW_ADMIN);
    const post = (headers) => call(handleRequest, { method: 'POST', url: '/api/teams', body: { name: 'T' + Math.random() }, headers: { ...h, ...headers } });
    assert.equal((await post({ origin: null })).json?.error, 'bad_origin', 'no Origin, no Referer');
    assert.equal((await post({ origin: 'https://evil.example' })).status, 403);
    assert.equal((await post({ origin: 'null' })).status, 403);
    assert.equal((await post({ origin: null, referer: 'https://evil.example/x' })).status, 403);
    assert.equal((await post({ origin: null, referer: 'http://localhost/#/teams' })).status, 201, 'referer fallback');
    assert.equal((await post({})).status, 201, 'same Origin');
    // Login and logout are covered too; GETs are not.
    assert.equal((await call(handleRequest, { method: 'POST', url: '/api/login', body: { key: RAW_ADMIN }, headers: { origin: null } })).status, 403);
    assert.equal((await call(handleRequest, { url: '/api/overview', headers: h })).status, 200);
    // x-forwarded-host is only trusted on Vercel
    assert.equal((await post({ origin: 'https://evil.example', 'x-forwarded-host': 'evil.example' })).status, 403);
  });

  /* ---------- M3 headers ---------- */

  test('M3: API responses carry the CSP + security headers', async () => {
    const r = await call(handleRequest, { url: '/api/session' });
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) assert.equal(r.headers[k], v, k);
    assert.match(r.headers['Content-Security-Policy'], /frame-ancestors 'none'/);
    assert.match(r.headers['Content-Security-Policy'], /script-src 'self' 'sha256-/);
    assert.doesNotMatch(r.headers['Content-Security-Policy'], /unsafe-eval|script-src[^;]*unsafe-inline/);
  });
});

test('M3: vercel.json headers match lib/headers.js', () => {
  const v = JSON.parse(fs.readFileSync(path.join(ROOT, 'vercel.json'), 'utf8'));
  const all = v.headers.find((h) => h.source === '/(.*)');
  assert.deepEqual(Object.fromEntries(all.headers.map((h) => [h.key, h.value])), SECURITY_HEADERS);
});

test('M3: CSP script hashes match every inline <script> in public/index.html', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  // Browsers hash the script text AFTER the HTML parser normalised newlines (CRLF / CR -> LF), so a CRLF checkout
  // must hash the same as an LF one.
  const inline = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)].map(
    (m) => `'sha256-${crypto.createHash('sha256').update(m[1].replace(/\r\n?/g, '\n'), 'utf8').digest('base64')}'`,
  );
  for (const h of inline) assert.ok(INLINE_SCRIPT_HASHES.includes(h), `inline script ${h} not allowed by the CSP: update lib/headers.js + vercel.json`);
});

test('L8: decrypt rejects truncated GCM tags', () => {
  const blob = encrypt({ a: 1 });
  const [v, iv, tag, ct] = blob.split(':');
  const short = Buffer.from(tag, 'base64url').subarray(0, 4).toString('base64url');
  assert.throws(() => decrypt([v, iv, short, ct].join(':')), /tag/i);
  assert.deepEqual(decrypt(blob), { a: 1 });
});

/* ---------- 2026-12-09 data audit (mod-people) ---------- */
describe('audit 2026-12-09: ask-key and alert settings', () => {
  beforeEach(() => seed());

  test('askKeyBeforeReveal: every key is asked; the old "Google member" exemption is gone with that feature', async () => {
    seed({ askKeyBeforeReveal: true });
    // 2026-12-11: member sign-in was removed. A member_id on a key row exempts nobody any more (an e-mail account
    // proves itself with its password: test/sweep-tenancy.test.js).
    tables.cv_keys.find((k) => k.id === K_REVEAL).member_id = 'eeeeeeee-0000-4000-8000-0000000000e1';
    auth.invalidateKey();
    const member = await reveal(sessionFor(K_REVEAL));
    assert.deepEqual([member.status, member.json.error], [403, 'key_required']);
    const admin = sessionFor(K_ADMIN);
    const no = await reveal(admin);
    assert.equal(no.status, 403);
    assert.equal(no.json.error, 'key_required');
    assert.equal((await reveal(admin, CH_A, { key: RAW_ADMIN })).status, 200);
  });

  test('PUT /api/settings alerts: open alerts follow the new rules at once, archived channels untouched', async () => {
    const ARCH = 'cccccccc-0000-4000-8000-0000000000cc';
    tables.cv_channels.push({ id: ARCH, team_id: TEAM_A, title: 'Old', status: 'active', secrets: secrets(), archived_at: '2026-11-01T00:00:00Z' });
    tables.cv_stats = [];
    tables.cv_alerts = [CH_A, CH_B, ARCH].map((id, i) => ({ id: `a${i}`, channel_id: id, kind: 'twofa_off', severity: 'danger', message: 'x', created_at: '2026-12-01T00:00:00Z', handled_at: null }));
    const r = await call(handleRequest, { method: 'PUT', url: '/api/settings', body: { alerts: { twoFaOff: false } }, headers: sessionFor(K_ADMIN) });
    assert.equal(r.status, 200);
    const open = (id) => tables.cv_alerts.filter((a) => a.channel_id === id && a.kind === 'twofa_off' && !a.handled_at).length;
    assert.equal(open(CH_A), 0);
    assert.equal(open(CH_B), 0);
    assert.equal(open(ARCH), 1);
  });

  test('activity group filter: the Reveals chip set includes 2FA views and Gmail-pool rows', () => {
    const f = activityGroupFilter('reveals');
    for (const a of ['action.like.reveal_*', 'action.like.gmail_reveal_*', 'action.eq.view_2fa', 'action.eq.view_gmail_2fa']) assert.ok(f.includes(a), a);
    assert.ok(activityGroupFilter('copies').includes('gmail_copy_*'));
    assert.equal(activityGroupFilter('deletes'), 'action=like.*delete*');
    assert.equal(activityGroupFilter('constructor'), null);
  });

  test('GET /api/activity?group=: unknown group is refused, deletes finds a delete action', async () => {
    const h = sessionFor(K_ADMIN);
    tables.cv_activity.push({ id: 1, at: '2026-12-08T00:00:00Z', action: 'gmail_bulk_delete', key_id: K_ADMIN }, { id: 2, at: '2026-12-08T00:00:01Z', action: 'login', key_id: K_ADMIN });
    assert.equal((await call(handleRequest, { url: '/api/activity?group=nope', headers: h })).status, 400);
    const r = await call(handleRequest, { url: '/api/activity?group=deletes', headers: h });
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.items.map((x) => x.action), ['gmail_bulk_delete']);
  });
});
