import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { setTestEnv, mockDb, call, TEST_ORG } from './helpers.js';

setTestEnv();
const { db } = await import('../lib/db.js');
const auth = await import('../lib/auth.js');
const tenant = await import('../lib/tenant.js');
const { hashKey } = await import('../lib/crypto.js');
const { handleRequest, invalidateSettings } = await import('../lib/handler.js');

const SECRET = 'test-session-secret';
const KEY_ID = '11111111-2222-4333-8444-555555555555';

/* ---------- cookie ---------- */

test('cookie sign/verify', () => {
  const exp = Math.floor(Date.now() / 1000) + 3600;
  const c = auth.signCookie(KEY_ID, exp, SECRET);
  assert.deepEqual(auth.verifyCookie(c, Date.now(), SECRET), { sid: KEY_ID, exp });
});

test('cookie expiry', () => {
  const exp = Math.floor(Date.now() / 1000) - 1;
  assert.equal(auth.verifyCookie(auth.signCookie(KEY_ID, exp, SECRET), Date.now(), SECRET), null);
  const exp2 = Math.floor(Date.now() / 1000) + 10;
  assert.equal(auth.verifyCookie(auth.signCookie(KEY_ID, exp2, SECRET), Date.now() + 11000, SECRET), null);
});

test('cookie tamper', () => {
  const exp = Math.floor(Date.now() / 1000) + 3600;
  const c = auth.signCookie(KEY_ID, exp, SECRET);
  const [id, e, sig] = c.split('.');
  assert.equal(auth.verifyCookie(`${id}.${Number(e) + 999}.${sig}`, Date.now(), SECRET), null, 'extended expiry');
  assert.equal(auth.verifyCookie(`99999999-2222-4333-8444-555555555555.${e}.${sig}`, Date.now(), SECRET), null, 'other id');
  assert.equal(auth.verifyCookie(`${id}.${e}.${sig.slice(0, -2)}xx`, Date.now(), SECRET), null, 'bad sig');
  assert.equal(auth.verifyCookie(c, Date.now(), 'other-secret'), null, 'other secret');
  assert.equal(auth.verifyCookie('garbage', Date.now(), SECRET), null);
  assert.equal(auth.verifyCookie('', Date.now(), SECRET), null);
});

const onVercel = async (fn) => {
  const prev = process.env.VERCEL;
  process.env.VERCEL = '1';
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env.VERCEL;
    else process.env.VERCEL = prev;
  }
};

test('cookie attributes: HttpOnly, SameSite=Strict, Secure only on https', async () => {
  const plain = auth.sessionCookie({ headers: {} }, 'v');
  assert.match(plain, /HttpOnly/);
  assert.match(plain, /SameSite=Strict/);
  assert.doesNotMatch(plain, /Secure/);
  assert.doesNotMatch(auth.sessionCookie({ headers: { 'x-forwarded-proto': 'https' } }, 'v'), /Secure/, 'proto header not trusted locally');
  await onVercel(() => assert.match(auth.sessionCookie({ headers: { 'x-forwarded-proto': 'https' } }, 'v'), /; Secure/));
});

test('client ip: LAST x-forwarded-for element on Vercel only, socket address elsewhere (M2)', async () => {
  const req = { headers: { 'x-forwarded-for': '6.6.6.6, 1.2.3.4', 'x-vercel-ip-city': 'Lahore' }, socket: { remoteAddress: '127.0.0.1' } };
  assert.equal(auth.clientIp(req), '127.0.0.1', 'spoofable header ignored locally');
  assert.equal(auth.clientCity(req), '');
  await onVercel(() => {
    assert.equal(auth.clientIp(req), '1.2.3.4');
    assert.equal(auth.clientIp({ headers: {}, socket: { remoteAddress: '::1' } }), '::1');
    assert.equal(auth.clientCity({ headers: { 'x-vercel-ip-city': 'S%C3%A3o%20Paulo' } }), 'São Paulo');
    assert.equal(auth.clientCity({ headers: { 'x-vercel-ip-city': '%E0%A4%A' } }), '%E0%A4%A', 'bad encoding is safe');
  });
});

/* ---------- scope + perms ---------- */

test('scope: team key cannot see another team channel', () => {
  const team = { role: 'team', team_id: 'A', perms: {} };
  const admin = { role: 'admin' };
  assert.equal(auth.canSee(team, { team_id: 'A' }), true);
  assert.equal(auth.canSee(team, { team_id: 'B' }), false);
  assert.equal(auth.canSee(team, { team_id: null }), false);
  assert.equal(auth.canSee({ role: 'team', team_id: null }, { team_id: null }), false);
  assert.equal(auth.canSee(admin, { team_id: 'B' }), true);
  assert.equal(auth.scopeFilter(admin), '');
  assert.equal(auth.scopeFilter(team), 'team_id=eq.A');
});

test('perms: admin has all, team only granted ones', () => {
  assert.equal(auth.can({ role: 'admin' }, 'delete'), true);
  assert.equal(auth.can({ role: 'team', perms: { reveal: true } }, 'reveal'), true);
  assert.equal(auth.can({ role: 'team', perms: { reveal: true } }, 'delete'), false);
  assert.equal(auth.can({ role: 'team', perms: { reveal: 'yes' } }, 'reveal'), false);
});

/* ---------- lockout (db mocked) ---------- */

test('isLockedOut counts failed cv_login_attempts rows for the ip in the last 10 min (global table, system mode)', async () => {
  const now = Date.now();
  const rows = [];
  const fake = {
    count: async (table, q) => {
      const ip = /ip=eq\.([^&]+)/.exec(q)[1];
      const since = decodeURIComponent(/at=gte\.([^&]+)/.exec(q)[1]);
      assert.equal(table, 'cv_login_attempts');
      assert.match(q, /ok=eq\.false/);
      assert.equal(tenant.isSystem(), true, 'counted in system mode: a failed login has no workspace');
      return rows.filter((r) => r.ip === decodeURIComponent(ip) && r.at >= since).length;
    },
  };
  // the table holds a keyed hash of the address (auth.ipTag), never the address
  const T = auth.ipTag;
  assert.match(T('1.2.3.4'), /^[0-9a-f]{32}$/);
  assert.notEqual(T('1.2.3.4'), T('9.9.9.9'));
  for (let i = 0; i < 4; i++) rows.push({ ip: T('1.2.3.4'), at: new Date(now - 1000).toISOString() });
  rows.push({ ip: T('1.2.3.4'), at: new Date(now - 11 * 60e3).toISOString() }); // too old
  rows.push({ ip: T('9.9.9.9'), at: new Date(now - 1000).toISOString() }); // other ip
  rows.push({ ip: '1.2.3.4', at: new Date(now - 1000).toISOString() }); // an address in clear is never what is asked for
  assert.equal(await auth.isLockedOut('1.2.3.4', 5, fake, now), false);
  rows.push({ ip: T('1.2.3.4'), at: new Date(now - 500).toISOString() });
  assert.equal(await auth.isLockedOut('1.2.3.4', 5, fake, now), true);
  assert.equal(await auth.isLockedOut('9.9.9.9', 5, fake, now), false);
});

/* ---------- handler-level (mock db) ---------- */

let tables;
const TEAM_A = 'aaaaaaaa-0000-4000-8000-000000000001';
const TEAM_B = 'bbbbbbbb-0000-4000-8000-000000000002';
const CH_A = 'cccccccc-0000-4000-8000-00000000000a';
const CH_B = 'cccccccc-0000-4000-8000-00000000000b';
const TEAM_KEY = 'dddddddd-0000-4000-8000-000000000001';
const ADMIN_KEY = 'dddddddd-0000-4000-8000-000000000002';
const RAW_TEAM = 'cv_tm_ABCDEFGHIJKLMNOPQRSTUVWX';

beforeEach(() => {
  auth.invalidateKey();
  auth.invalidateSession();
  invalidateSettings();
  tables = mockDb(db, {
    cv_settings: [
      { k: 'security', v: { maxWrongTries: 5, askKeyBeforeReveal: false } },
      { k: 'alerts', v: {} },
    ],
    cv_teams: [
      { id: TEAM_A, name: 'A' },
      { id: TEAM_B, name: 'B' },
    ],
    cv_keys: [
      { id: TEAM_KEY, name: 'team a', role: 'team', team_id: TEAM_A, key_hash: hashKey(RAW_TEAM), perms: { reveal: true } },
      { id: ADMIN_KEY, name: 'admin', role: 'admin', team_id: null, key_hash: 'x', perms: {} },
    ],
    cv_channels: [
      { id: CH_A, team_id: TEAM_A, title: 'A chan', status: 'active', secrets: null },
      { id: CH_B, team_id: TEAM_B, title: 'B chan', status: 'active', secrets: null },
    ],
  });
});

/** Creates a cv_sessions row for the key and returns its signed cookie header. */
const cookieFor = (keyId) => {
  const sid = crypto.randomUUID();
  const exp = Math.floor(Date.now() / 1000) + 3600;
  (tables.cv_sessions ||= []).push({ id: sid, key_id: keyId, expires_at: new Date(exp * 1000).toISOString(), revoked_at: null });
  return `cv_s=${auth.signCookie(sid, exp)}`;
};

test('handler: team key gets 404 for other team channel, 200 for own, 403 on admin routes', async () => {
  const h = { cookie: cookieFor(TEAM_KEY) };
  assert.equal((await call(handleRequest, { url: `/api/channels/${CH_B}`, headers: h })).status, 404);
  const own = await call(handleRequest, { url: `/api/channels/${CH_A}`, headers: h });
  assert.equal(own.status, 200);
  assert.equal(own.json.channel.secrets, undefined);
  const list = await call(handleRequest, { url: '/api/channels', headers: h });
  assert.deepEqual(list.json.channels.map((c) => c.id), [CH_A]);
  assert.equal((await call(handleRequest, { url: '/api/keys', headers: h })).status, 403);
  assert.equal((await call(handleRequest, { method: 'POST', url: `/api/channels/${CH_B}/reveal`, body: { field: 'password' }, headers: h })).status, 404);
  assert.equal((await call(handleRequest, { method: 'DELETE', url: `/api/channels/${CH_A}`, headers: h })).status, 403, 'no delete perm');
  const admin = { cookie: cookieFor(ADMIN_KEY) };
  assert.equal((await call(handleRequest, { url: `/api/channels/${CH_B}`, headers: admin })).status, 200);
});

test('handler: no cookie -> 401; revoked key -> 401; cannot revoke own key', async () => {
  assert.equal((await call(handleRequest, { url: '/api/overview' })).status, 401);
  const admin = { cookie: cookieFor(ADMIN_KEY) };
  const own = await call(handleRequest, { method: 'POST', url: `/api/keys/${ADMIN_KEY}/revoke`, headers: admin });
  assert.equal(own.status, 400);
  const r = await call(handleRequest, { method: 'POST', url: `/api/keys/${TEAM_KEY}/revoke`, headers: admin });
  assert.equal(r.status, 200);
  assert.equal(r.json.row.key_hash, undefined);
  assert.equal((await call(handleRequest, { url: '/api/overview', headers: { cookie: cookieFor(TEAM_KEY) } })).status, 401);
});

test('handler: login works, then the address waits after 20 failures -> 429; a parallel burst gets no more (attempts are global, hashed, not workspace activity)', () => onVercel(async () => {
  const ok = await call(handleRequest, { method: 'POST', url: '/api/login', body: { key: RAW_TEAM } });
  assert.equal(ok.status, 200);
  assert.match(ok.headers['Set-Cookie'], /^cv_s=.+HttpOnly; SameSite=Strict/);
  assert.equal(ok.json.key.role, 'team');
  const hdr = { 'x-forwarded-for': '7.7.7.7' };
  // 50 wrong keys at the same moment: the attempt is reserved before the key is looked up, so exactly 20 are
  // looked up (a count read first would have let all 50 through)
  const burst = await Promise.all(Array.from({ length: 50 }, () => call(handleRequest, { method: 'POST', url: '/api/login', body: { key: 'cv_tm_wrongwrongwrongwrongwron' }, headers: hdr })));
  assert.deepEqual([burst.filter((r) => r.status === 401).length, burst.filter((r) => r.status === 429 && r.json.error === 'too_many_attempts').length], [20, 30]);
  const blocked = await call(handleRequest, { method: 'POST', url: '/api/login', body: { key: RAW_TEAM }, headers: hdr });
  assert.equal(blocked.status, 429);
  assert.ok(blocked.json.retryAfterSec >= 1 && blocked.json.retryAfterSec <= 600 && blocked.headers['Retry-After'] === String(blocked.json.retryAfterSec));
  assert.ok(!JSON.stringify([tables.cv_login_attempts, tables.cv_login_hits]).includes('7.7.7.7'), 'the address is never stored in clear');
  const tries = tables.cv_login_attempts.filter((a) => a.ip === auth.ipTag('7.7.7.7'));
  assert.deepEqual([tries.length, tries.every((a) => a.ok === false && a.ident === 'key' && a.org_id === undefined)], [20, true]);
  assert.equal((tables.cv_activity || []).filter((a) => a.action === 'login_failed').length, 0, 'an unknown key belongs to no workspace: no activity row anywhere');
  assert.ok(!JSON.stringify(tables.cv_login_attempts).includes('wrongwrong'), 'the key that was tried is never stored');
  // A different ip is not blocked
  const other = await call(handleRequest, { method: 'POST', url: '/api/login', body: { key: RAW_TEAM }, headers: { 'x-forwarded-for': '7.7.7.7, 8.8.8.8' } });
  assert.equal(other.status, 200);
  // a blocked attempt is refused before the key is even read: it adds no row
  await call(handleRequest, { method: 'POST', url: '/api/login', body: { key: RAW_TEAM }, headers: hdr });
  assert.equal(tables.cv_login_attempts.filter((a) => a.ip === auth.ipTag('7.7.7.7')).length, 20);
  // a right key gives its reservation back: signing in many times from one address is never a lockout
  for (let i = 0; i < 25; i++) assert.equal((await call(handleRequest, { method: 'POST', url: '/api/login', body: { key: RAW_TEAM }, headers: { 'x-forwarded-for': '5.5.5.5' } })).status, 200);
  // the successful logins are recorded too, with the key id (never the key)
  assert.equal(tables.cv_login_attempts.filter((a) => a.ok === true && a.ident === `key:${TEAM_KEY}`).length, 27);
  // a revoked key is a failed attempt AND an activity row of its own workspace
  tables.cv_keys.find((k) => k.id === TEAM_KEY).revoked_at = new Date().toISOString();
  auth.invalidateKey();
  const revoked = await call(handleRequest, { method: 'POST', url: '/api/login', body: { key: RAW_TEAM }, headers: { 'x-forwarded-for': '6.6.6.6' } });
  assert.equal(revoked.status, 401);
  const failed = tables.cv_activity.filter((a) => a.action === 'login_failed');
  assert.deepEqual([failed.length, failed[0].org_id, failed[0].detail], [1, TEST_ORG, 'key revoked']);
}));

test('handler: bad JSON and oversized body are JSON errors', async () => {
  const { Readable } = await import('node:stream');
  const req = Readable.from([Buffer.from('{bad')]);
  Object.assign(req, { method: 'POST', url: '/api/login', headers: { host: 'localhost', origin: 'http://localhost' }, socket: {} });
  let out = {};
  const res = { writeHead: (c) => (out.code = c), end: (b) => (out.body = b), headersSent: false };
  await handleRequest(req, res);
  assert.equal(out.code, 400);
  assert.equal(JSON.parse(out.body).error, 'invalid_json');
  const bad = await call(handleRequest, { url: '/api/channels/%E0%A4%A', headers: { cookie: cookieFor(ADMIN_KEY) } });
  assert.equal(bad.status, 404);
});
