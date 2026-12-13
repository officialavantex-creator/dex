// v1.3 backend: secrets undo (channels + Gmails), ban auto-detect, key exposure, backup, overview noUpload.
import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { setTestEnv, mockDb, call, addAccount, TEST_PASSWORD } from './helpers.js';

setTestEnv();
const { db } = await import('../lib/db.js');
const auth = await import('../lib/auth.js');
const { encrypt, decrypt } = await import('../lib/crypto.js');
const { handleRequest, invalidateSettings, BAN_CONFIRM_MS } = await import('../lib/handler.js');
const CX = await import('../lib/channels-extra.js');
const G = await import('../lib/gmails.js');
const { aggregateExposure } = await import('../lib/exposure.js');
const { pruneBackups, BACKUP_TABLES } = await import('../lib/backup.js');
const { brandFileSlug } = await import('../lib/brand.js');
const SLUG = brandFileSlug();
const { SECRET_HISTORY_KEEP } = await import('../lib/secret-history.js');

const TEAM_A = 'aaaaaaaa-0000-4000-8000-0000000000a1';
const TEAM_B = 'bbbbbbbb-0000-4000-8000-0000000000b2';
const K_ADMIN = 'dddddddd-0000-4000-8000-0000000000ad';
const K_TEAM = 'dddddddd-0000-4000-8000-0000000000a1';
const CH1 = 'cccccccc-0000-4000-8000-0000000000a1';
const CH2 = 'cccccccc-0000-4000-8000-0000000000a2';
const CH_B = 'cccccccc-0000-4000-8000-0000000000b1';
const GM1 = 'eeeeeeee-0000-4000-8000-0000000000e1';
const TOTP = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
const HOUR = 3600e3;
const DAY = 86400000;
const iso = (msAgo = 0) => new Date(Date.now() - msAgo).toISOString();

let tables;

function channel(over = {}) {
  const { blob: b, ...rest } = over;
  const blob = { gmail: 'calm@gmail.com', password: 'pw1', totp_secret: '', backup_codes: [], ...(b || {}) };
  return {
    id: crypto.randomUUID(),
    team_id: TEAM_A,
    url: 'https://www.youtube.com/@calmrivers',
    handle: '@calmrivers',
    title: 'Calm Rivers',
    status: 'active',
    subs: 10,
    views: 100,
    videos: 3,
    recent: [],
    notes: '',
    secrets: encrypt(blob),
    has_2fa: Boolean(blob.totp_secret),
    backup_left: 0,
    gmail_id: null,
    archived_at: null,
    refreshed_at: iso(2 * DAY),
    last_upload_at: iso(DAY),
    created_at: iso(30 * DAY),
    ...rest,
  };
}

function seed() {
  auth.invalidateKey();
  auth.invalidateSession();
  invalidateSettings();
  const gblob = { password: 'g-old', totp_secret: TOTP, backup_codes: [], recovery_email: '', recovery_phone: '' };
  tables = mockDb(db, {
    cv_settings: [{ k: 'security', v: { askKeyBeforeReveal: false } }, { k: 'alerts', v: { noUploadDays: 7 } }],
    cv_teams: [
      { id: TEAM_A, name: 'A' },
      { id: TEAM_B, name: 'B' },
    ],
    cv_keys: [
      { id: K_ADMIN, name: 'Boss', role: 'admin', team_id: null, key_hash: 'h1', perms: {} },
      { id: K_TEAM, name: 'Ali', role: 'team', team_id: TEAM_A, key_hash: 'h2', perms: { reveal: true, copy2fa: true, edit: true } },
    ],
    cv_channels: [
      channel({ id: CH1 }),
      channel({ id: CH2, title: 'Night Owls', url: 'https://www.youtube.com/@nightowls', handle: '@nightowls', last_upload_at: iso(20 * DAY) }),
      channel({ id: CH_B, team_id: TEAM_B, title: 'B one', url: 'https://www.youtube.com/@bone', handle: '@bone', last_upload_at: null, videos: 4 }),
    ],
    cv_gmails: [
      {
        id: GM1,
        email: 'g1@gmail.com',
        email_hint: 'g1****@gmail.com',
        status: 'assigned',
        team_id: TEAM_A,
        channel_id: null,
        secrets: encrypt(gblob),
        orig_hashes: G.secretFingerprints(gblob),
        has_2fa: true,
        backup_left: 0,
        secured_at: null,
        notes: '',
      },
    ],
    cv_gmail_history: [],
    cv_channel_secret_history: [],
    cv_stats: [],
    cv_alerts: [],
    cv_sessions: [],
    cv_activity: [],
  });
}

function as(keyId) {
  const sid = crypto.randomUUID();
  const exp = Math.floor(Date.now() / 1000) + 3600;
  tables.cv_sessions.push({ id: sid, key_id: keyId, expires_at: new Date(exp * 1000).toISOString(), revoked_at: null });
  return { cookie: `cv_s=${auth.signCookie(sid, exp)}` };
}
const api = (h, method, url, body, extra = {}) => call(handleRequest, { method, url, body, headers: { ...h, ...extra } });
const ch = (id) => tables.cv_channels.find((c) => c.id === id);
const acts = (action) => tables.cv_activity.filter((a) => a.action === action);
const hist = (id) => tables.cv_channel_secret_history.filter((h) => h.channel_id === id);

// Hooks live inside this describe: test/index.js runs every file in one process, so a root-level
// beforeEach would re-seed the shared db for the other files' tests too.
describe('v1.3', () => {
beforeEach(seed);

describe('channel secrets undo', () => {
  test('PATCH archives the old blob + field names; history route never returns values', async () => {
    const admin = as(K_ADMIN);
    const before = ch(CH1).secrets;
    const r = await api(admin, 'PATCH', `/api/channels/${CH1}`, { secrets: { password: 'pw2' } });
    assert.equal(r.status, 200);
    const h = hist(CH1);
    assert.equal(h.length, 1);
    assert.deepEqual(h[0].fields, ['password']);
    assert.equal(h[0].old_secrets, before);
    assert.equal(h[0].key_name, 'Boss');
    const g = await api(admin, 'GET', `/api/channels/${CH1}/secret-history`);
    assert.equal(g.status, 200);
    assert.deepEqual(Object.keys(g.json.items[0]).sort(), ['at', 'fields', 'id', 'key_name', 'restored_at']);
    assert.ok(!JSON.stringify(g.json).includes('pw1'));
    // notes-only edit: no history row
    await api(admin, 'PATCH', `/api/channels/${CH1}`, { notes: 'hi' });
    assert.equal(hist(CH1).length, 1);
  });

  test('history + restore are admin only', async () => {
    const team = as(K_TEAM);
    assert.equal((await api(team, 'GET', `/api/channels/${CH1}/secret-history`)).status, 403);
    assert.equal((await api(team, 'POST', `/api/channels/${CH1}/secret-history/1/restore`)).status, 403);
  });

  test('restore puts the old blob back, recomputes derived fields, and is itself undoable', async () => {
    const admin = as(K_ADMIN);
    await api(admin, 'PATCH', `/api/channels/${CH1}`, { secrets: { password: 'pw2', totp_secret: TOTP } });
    assert.equal(ch(CH1).has_2fa, true);
    const [h] = hist(CH1);
    const r = await api(admin, 'POST', `/api/channels/${CH1}/secret-history/${h.id}/restore`);
    assert.equal(r.status, 200);
    assert.deepEqual(r.json, { ok: true });
    const blob = decrypt(ch(CH1).secrets);
    assert.equal(blob.password, 'pw1');
    assert.equal(blob.totp_secret, '');
    assert.equal(ch(CH1).has_2fa, false);
    assert.ok(ch(CH1).secrets_changed_at);
    const rows = hist(CH1);
    assert.equal(rows.length, 2);
    assert.ok(rows.find((x) => x.id === h.id).restored_at);
    const undo = rows.find((x) => x.id !== h.id);
    assert.equal(decrypt(undo.old_secrets).password, 'pw2');
    assert.deepEqual([...undo.fields].sort(), ['password', 'totp_secret']);
    assert.equal(acts('secret_restore').length, 1);
    assert.ok(!acts('secret_restore')[0].detail.includes('pw'));
    // unknown / other channel's version -> 404
    assert.equal((await api(admin, 'POST', `/api/channels/${CH2}/secret-history/${h.id}/restore`)).status, 404);
  });

  test('keeps only the newest 20 per channel', async () => {
    for (let i = 0; i < SECRET_HISTORY_KEEP; i++)
      tables.cv_channel_secret_history.push({ id: `old-${String(i).padStart(2, '0')}`, channel_id: CH1, at: iso((100 - i) * HOUR), fields: ['password'], old_secrets: null });
    tables.cv_channel_secret_history.push({ id: 'other-ch', channel_id: CH2, at: iso(500 * HOUR), fields: [], old_secrets: null });
    await api(as(K_ADMIN), 'PATCH', `/api/channels/${CH1}`, { secrets: { password: 'pw9' } });
    const rows = hist(CH1);
    assert.equal(rows.length, SECRET_HISTORY_KEEP);
    assert.ok(!rows.some((r) => r.id === 'old-00'), 'oldest dropped');
    assert.ok(rows.some((r) => r.id === 'old-01'));
    assert.equal(hist(CH2).length, 1, 'other channels untouched');
  });

  test('import update-existing archives too', async () => {
    const ctx = { key: { id: K_ADMIN, name: 'Boss', role: 'admin' }, ip: null };
    const changed = await CX.importUpdateRow(ctx, CH1, { password: 'from-import' }, undefined);
    assert.equal(changed, true);
    assert.equal(hist(CH1).length, 1);
    assert.equal(decrypt(hist(CH1)[0].old_secrets).password, 'pw1');
  });
});

describe('gmail secrets undo', () => {
  test('history lists versions, restore brings the old password back and marks it via activity', async () => {
    const admin = as(K_ADMIN);
    const p = await api(admin, 'PATCH', `/api/gmails/${GM1}`, { secrets: { password: 'g-new' } });
    assert.equal(p.status, 200);
    const g = await api(admin, 'GET', `/api/gmails/${GM1}/secret-history`);
    assert.equal(g.status, 200);
    assert.equal(g.json.items.length, 1);
    assert.deepEqual(g.json.items[0].fields, ['password']);
    assert.equal(g.json.items[0].restored_at, null);
    assert.ok(!JSON.stringify(g.json).includes('g-old'));
    const hid = g.json.items[0].id;
    const r = await api(admin, 'POST', `/api/gmails/${GM1}/secret-history/${hid}/restore`);
    assert.equal(r.status, 200);
    const row = tables.cv_gmails.find((x) => x.id === GM1);
    assert.equal(decrypt(row.secrets).password, 'g-old');
    assert.equal(tables.cv_gmail_history.length, 2, 'replaced blob archived');
    const g2 = await api(admin, 'GET', `/api/gmails/${GM1}/secret-history`);
    assert.ok(g2.json.items.find((x) => x.id === hid).restored_at);
    assert.equal((await api(as(K_TEAM), 'GET', `/api/gmails/${GM1}/secret-history`)).status, 403);
  });
});

describe('ban / termination auto-detect', () => {
  const realFetch = globalThis.fetch;
  let mode = 'gone';
  beforeEach(() => {
    mode = 'gone';
    globalThis.fetch = async (u) => {
      if (mode === 'gone') return new Response('not found', { status: 404 });
      const html =
        '<meta property="og:title" content="Calm Rivers"><link rel="canonical" href="https://www.youtube.com/@calmrivers">' +
        '"canonicalBaseUrl":"/@calmrivers" "videoCountText":"3 videos" "content":"10 subscribers"';
      return new Response(String(u).includes('/videos') ? '' : html, { status: 200 });
    };
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
  });
  const refresh = () => api(as(K_ADMIN), 'POST', `/api/channels/${CH1}/refresh`);
  const openTerminated = () => tables.cv_alerts.filter((a) => a.channel_id === CH1 && a.kind === 'terminated' && !a.handled_at);

  test('first gone result: logged, no ban', async () => {
    assert.equal((await refresh()).status, 422);
    const f = acts('refresh_failed');
    assert.equal(f.length, 1);
    assert.match(f[0].detail, /^gone: /);
    assert.equal(ch(CH1).status, 'active');
    assert.equal(openTerminated().length, 0);
    // a second gone result minutes later is still not enough
    await refresh();
    assert.equal(ch(CH1).status, 'active');
    assert.equal(acts('auto_banned').length, 0);
  });

  test('second gone >= 20 h after the first: banned + danger alert; alert survives recomputes; success resolves it', async () => {
    await refresh();
    acts('refresh_failed')[0].at = iso(BAN_CONFIRM_MS + HOUR);
    await refresh();
    assert.equal(ch(CH1).status, 'banned');
    assert.equal(ch(CH1).archived_at, null, 'never archived');
    assert.equal(acts('auto_banned').length, 1);
    const [a] = openTerminated();
    assert.equal(a.severity, 'danger');
    assert.equal(a.message, 'YouTube says this channel is gone or terminated.');
    // another gone run: no duplicate alert / log
    await refresh();
    assert.equal(openTerminated().length, 1);
    assert.equal(acts('auto_banned').length, 1);
    // an unrelated edit recomputes alerts but keeps the sticky one
    await api(as(K_ADMIN), 'PATCH', `/api/channels/${CH1}`, { notes: 'x' });
    assert.equal(openTerminated().length, 1);
    // successful refresh closes it, status stays banned
    mode = 'ok';
    const ok = await refresh();
    assert.equal(ok.status, 200);
    assert.equal(openTerminated().length, 0);
    assert.equal(ch(CH1).status, 'banned');
  });

  test('old gone row before the last successful refresh does not count', async () => {
    tables.cv_activity.push({ id: 999, action: 'refresh_failed', channel_id: CH1, detail: 'gone: x', at: iso(5 * DAY) });
    await refresh(); // refreshed_at is 2 days ago, so only this new one counts
    assert.equal(ch(CH1).status, 'active');
  });

  test('plain (non-gone) failures never ban', async () => {
    globalThis.fetch = async () => new Response('err', { status: 500 });
    await refresh();
    acts('refresh_failed')[0].at = iso(BAN_CONFIRM_MS + HOUR);
    await refresh();
    assert.equal(ch(CH1).status, 'active');
    assert.ok(!acts('refresh_failed')[0].detail.startsWith('gone'));
  });

  test('sold channel is never auto-banned', async () => {
    ch(CH1).status = 'sold';
    await refresh();
    acts('refresh_failed')[0].at = iso(BAN_CONFIRM_MS + HOUR);
    await refresh();
    assert.equal(ch(CH1).status, 'sold');
  });
});

describe('key exposure (offboarding)', () => {
  test('aggregateExposure counts reveals / copies per channel and Gmail', () => {
    const { channels, gmails } = aggregateExposure([
      { action: 'reveal_password', channel_id: CH1, channel_title: 'A', at: '2026-11-01T00:00:00Z' },
      { action: 'view_2fa', channel_id: CH1, at: '2026-11-03T00:00:00Z' },
      { action: 'copy_password', channel_id: CH1, at: '2026-11-02T00:00:00Z' },
      { action: 'gmail_reveal_password', detail: `gmail:${GM1} g1****@gmail.com`, at: '2026-11-04T00:00:00Z' },
      { action: 'view_gmail_2fa', detail: `gmail:${GM1} g1****@gmail.com`, at: '2026-11-01T00:00:00Z' },
      { action: 'gmail_copy_password', detail: `gmail:${GM1}`, at: '2026-11-01T00:00:00Z' },
      { action: 'edit', channel_id: CH2, at: '2026-11-05T00:00:00Z' },
    ]);
    assert.deepEqual(channels.get(CH1), { id: CH1, title: 'A', reveals: 2, copies: 1, last_at: '2026-11-03T00:00:00Z' });
    assert.equal(channels.has(CH2), false);
    assert.deepEqual(gmails.get(GM1), { id: GM1, hint: 'g1****@gmail.com', reveals: 2, copies: 1, last_at: '2026-11-04T00:00:00Z' });
  });

  test('route: changed_after from secrets_changed_at / gmail history, needs-change first, admin only', async () => {
    tables.cv_activity.push(
      { id: 1, key_id: K_TEAM, action: 'reveal_password', channel_id: CH1, channel_title: 'Calm Rivers', at: iso(3 * DAY) },
      { id: 2, key_id: K_TEAM, action: 'view_2fa', channel_id: CH2, channel_title: 'Night Owls', at: iso(2 * DAY) },
      { id: 3, key_id: K_TEAM, action: 'reveal_password', channel_id: CH_B, at: iso(40 * DAY) }, // outside 30 days
      { id: 4, key_id: K_ADMIN, action: 'reveal_password', channel_id: CH_B, at: iso(DAY) }, // other key
      { id: 5, key_id: K_TEAM, action: 'gmail_reveal_password', detail: `gmail:${GM1} g1****@gmail.com`, at: iso(DAY) },
    );
    ch(CH1).secrets_changed_at = iso(DAY); // changed after Ali saw it
    tables.cv_gmail_history.push({ id: 'gh1', gmail_id: GM1, at: iso(2 * DAY), fields: ['password'] }); // before
    const r = await api(as(K_ADMIN), 'GET', `/api/keys/${K_TEAM}/exposure?days=30`);
    assert.equal(r.status, 200);
    assert.equal(r.json.days, 30);
    assert.deepEqual(r.json.key, { id: K_TEAM, name: 'Ali' });
    assert.deepEqual(r.json.channels.map((c) => [c.id, c.changed_after]), [[CH2, false], [CH1, true]]);
    assert.deepEqual(Object.keys(r.json.channels[0]).sort(), ['changed_after', 'copies', 'id', 'last_at', 'reveals', 'team_name', 'title']);
    assert.equal(r.json.channels[0].team_name, 'A');
    assert.equal(r.json.gmails.length, 1);
    assert.equal(r.json.gmails[0].email_hint, 'g1****@gmail.com');
    assert.equal(r.json.gmails[0].changed_after, false);
    assert.equal((await api(as(K_TEAM), 'GET', `/api/keys/${K_TEAM}/exposure`)).status, 403);
    assert.equal((await api(as(K_ADMIN), 'GET', `/api/keys/${CH1}/exposure`)).status, 404);
  });
});

describe('backup', () => {
  test('POST /api/admin/backup: the account password again, attachment, every table but cv_sessions, secrets still encrypted, logged', async () => {
    // an admin signed in with an access key has no password to type: refused, nothing read
    assert.deepEqual([(await api(as(K_ADMIN), 'POST', '/api/admin/backup', { password: 'x' })).json], [{ error: 'password_login_required' }]);
    addAccount(tables, tables.cv_keys.find((k) => k.id === K_ADMIN));
    // a GET cannot carry the password; a wrong one is refused; neither reads or logs anything
    assert.deepEqual([(await api(as(K_ADMIN), 'GET', '/api/admin/backup')).status, (await api(as(K_ADMIN), 'GET', '/api/admin/backup')).json], [400, { error: 'password_required' }]);
    assert.deepEqual((await api(as(K_ADMIN), 'POST', '/api/admin/backup', { password: 'not the password' })).json, { error: 'wrong_password' });
    assert.equal(acts('backup_export').length, 0);
    const r = await api(as(K_ADMIN), 'POST', '/api/admin/backup', { password: TEST_PASSWORD });
    assert.equal(r.status, 200);
    assert.match(r.headers['Content-Disposition'], new RegExp(`attachment; filename="${SLUG}-backup-\\d{4}-\\d{2}-\\d{2}\\.json"`));
    assert.equal(r.json.app, SLUG);
    assert.ok(!('cv_sessions' in r.json.tables));
    assert.ok(!BACKUP_TABLES.includes('cv_sessions'));
    assert.ok('cv_channel_secret_history' in r.json.tables);
    const c = r.json.tables.cv_channels.find((x) => x.id === CH1);
    assert.match(c.secrets, /^v2:/);
    assert.ok(!JSON.stringify(r.json).includes('pw1'));
    assert.equal(acts('backup_export').length, 1);
    assert.equal((await api(as(K_TEAM), 'POST', '/api/admin/backup', { password: TEST_PASSWORD })).status, 403);
  });

  test('the older downloads share ONE counter of 3 a day with each other (and with POST /api/workspace/export)', async () => {
    addAccount(tables, tables.cv_keys.find((k) => k.id === K_ADMIN));
    const urls = ['/api/admin/backup', '/api/export', '/api/admin/backup'];
    for (const url of urls) assert.equal((await api(as(K_ADMIN), 'POST', url, { password: TEST_PASSWORD })).status, 200, url);
    for (const url of ['/api/export', '/api/admin/backup']) {
      const r = await api(as(K_ADMIN), 'POST', url, { password: TEST_PASSWORD });
      assert.deepEqual([r.status, r.json.error, r.json.limit, r.json.max], [429, 'limit_reached', 'exports', 3], url);
    }
    assert.equal(acts('backup_export').length + acts('export').length, 3, 'a refused download reads and logs nothing');
  });

  test('gzip when the client accepts it', async () => {
    const h = as(K_ADMIN);
    const res = { statusCode: 0, headers: {}, chunks: [] };
    const { Readable } = await import('node:stream');
    addAccount(tables, tables.cv_keys.find((k) => k.id === K_ADMIN));
    const req = Readable.from([Buffer.from(JSON.stringify({ password: TEST_PASSWORD }))]);
    Object.assign(req, { method: 'POST', url: '/api/admin/backup', headers: { host: 'localhost', origin: 'http://localhost', 'accept-encoding': 'gzip, br', ...h }, socket: { remoteAddress: '127.0.0.1' } });
    await handleRequest(req, {
      writeHead(code, hd) {
        res.statusCode = code;
        res.headers = { ...res.headers, ...hd };
      },
      setHeader(k, v) {
        res.headers[k] = v;
      },
      end(b) {
        if (b) res.chunks.push(Buffer.from(b));
      },
    });
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers['Content-Encoding'], 'gzip');
    const out = JSON.parse(zlib.gunzipSync(Buffer.concat(res.chunks)).toString('utf8'));
    assert.ok(out.tables.cv_channels.length === 3);
  });

  test('pruneBackups keeps the newest 12 <slug>-*.json and nothing else is touched', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-bk-'));
    try {
      const t0 = Date.now() / 1000;
      for (let i = 0; i < 15; i++) {
        const f = path.join(dir, `${SLUG}-${String(i).padStart(2, '0')}.json`);
        fs.writeFileSync(f, '{}');
        fs.utimesSync(f, t0 - (15 - i) * 3600, t0 - (15 - i) * 3600);
      }
      fs.writeFileSync(path.join(dir, 'notes.json'), '{}');
      fs.writeFileSync(path.join(dir, 'otherbrand-00.json'), '{}'); // another product's backup in the same folder
      const gone = pruneBackups(dir, 12);
      assert.deepEqual(gone.sort(), [`${SLUG}-00.json`, `${SLUG}-01.json`, `${SLUG}-02.json`]);
      const left = fs.readdirSync(dir);
      assert.equal(left.filter((n) => n.startsWith(SLUG + '-')).length, 12);
      assert.ok(left.includes('notes.json'));
      assert.ok(left.includes('otherbrand-00.json'));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('overview noUpload', () => {
  // 2026-12-09: the count is the open no_upload alerts in scope (same number as Alerts > Uploads).
  test('admin: open no_upload alerts on live channels; paused / banned never alert; team: own team only', async () => {
    const quiet = (over) => channel({ id: crypto.randomUUID(), has_2fa: true, last_upload_at: iso(10 * DAY), ...over });
    const rows = [
      quiet({ url: 'https://www.youtube.com/@q1' }),
      quiet({ url: 'https://www.youtube.com/@q2', status: 'paused' }),
      quiet({ url: 'https://www.youtube.com/@q3', status: 'banned' }),
      quiet({ url: 'https://www.youtube.com/@q4', team_id: TEAM_B }),
    ];
    tables.cv_channels.push(...rows);
    for (const r of rows) await api(as(K_ADMIN), 'PATCH', `/api/channels/${r.id}`, { notes: 'x' }); // recompute
    const open = () => tables.cv_alerts.filter((x) => x.kind === 'no_upload' && !x.handled_at);
    assert.deepEqual(open().map((x) => x.channel_id).sort(), [rows[0].id, rows[3].id].sort());
    const o = await api(as(K_ADMIN), 'GET', '/api/overview');
    assert.deepEqual(o.json.noUpload, { days: 7, count: 2 });
    const list = await api(as(K_ADMIN), 'GET', '/api/alerts?kind=no_upload');
    assert.equal(list.json.alerts.length, o.json.noUpload.count);
    assert.deepEqual((await api(as(K_TEAM), 'GET', '/api/overview')).json.noUpload, { days: 7, count: 1 });
    tables.cv_alerts.length = 0;
  });

  test('channels without an open alert are not counted (banned, sold, archived, no videos)', async () => {
    tables.cv_channels.push(
      channel({ id: crypto.randomUUID(), url: 'https://www.youtube.com/@b1', status: 'banned', last_upload_at: iso(30 * DAY) }),
      channel({ id: crypto.randomUUID(), url: 'https://www.youtube.com/@s1', status: 'sold', last_upload_at: iso(30 * DAY) }),
      channel({ id: crypto.randomUUID(), url: 'https://www.youtube.com/@a1', archived_at: iso(DAY), last_upload_at: iso(30 * DAY) }),
      channel({ id: crypto.randomUUID(), url: 'https://www.youtube.com/@e1', last_upload_at: null, videos: 0 }),
    );
    const a = await api(as(K_ADMIN), 'GET', '/api/overview');
    assert.equal(a.status, 200);
    assert.deepEqual(a.json.noUpload, { days: 7, count: 0 });
  });
});

// 2026-12-09: "Handled" lasts 14 days; before, the next refresh re-opened the same alert.
describe('alert handled = snoozed', () => {
  const open = (kind) => tables.cv_alerts.filter((x) => x.channel_id === CH1 && x.kind === kind && !x.handled_at);
  test('handled 2FA-off alert stays away while the condition is unchanged, returns after 14 days', async () => {
    const admin = as(K_ADMIN);
    await api(admin, 'PATCH', `/api/channels/${CH1}`, { notes: 'a' });
    assert.equal(open('twofa_off').length, 1);
    assert.equal((await api(admin, 'POST', `/api/alerts/${open('twofa_off')[0].id}/handle`)).status, 200);
    await api(admin, 'PATCH', `/api/channels/${CH1}`, { notes: 'b' });
    assert.equal(open('twofa_off').length, 0, 'not re-opened by the next recompute');
    acts('alert_handle')[0].at = iso(15 * DAY);
    await api(admin, 'PATCH', `/api/channels/${CH1}`, { notes: 'c' });
    assert.equal(open('twofa_off').length, 1, 'back after the snooze');
  });

  test('an alert re-opened before the fix closes itself; strike is never snoozed', async () => {
    const admin = as(K_ADMIN);
    ch(CH1).status = 'strike';
    tables.cv_alerts.push({ id: crypto.randomUUID(), channel_id: CH1, kind: 'twofa_off', severity: 'danger', message: 'm', handled_at: null, created_at: iso(DAY) });
    tables.cv_activity.push(
      { id: 9001, action: 'alert_handle', channel_id: CH1, detail: 'twofa_off', at: iso(3 * DAY) },
      { id: 9002, action: 'alert_handle', channel_id: CH1, detail: 'strike', at: iso(3 * DAY) },
    );
    await api(admin, 'PATCH', `/api/channels/${CH1}`, { notes: 'a' });
    assert.equal(open('twofa_off').length, 0);
    assert.equal(open('strike').length, 1);
  });
});

describe('overview ?team= (Team detail page)', () => {
  test('admin: scoped to that team + full teamBoard + teamRank; team keys and bad ids are ignored', async () => {
    // Team B gained 100 views this week (baseline 8 days ago = 0); team A has no history -> 0.
    tables.cv_stats.push({ channel_id: CH_B, day: new Date(Date.now() - 8 * DAY).toISOString().slice(0, 10), subs: 10, views: 0, videos: 4 });
    const a = await api(as(K_ADMIN), 'GET', `/api/overview?team=${TEAM_A}`);
    assert.equal(a.status, 200);
    assert.equal(a.json.channels, 2); // CH1 + CH2 only
    assert.ok(!JSON.stringify(a.json.topWeek).includes(CH_B));
    assert.equal(a.json.teamBoard.week.length, 2, 'leaderboard still has every team');
    assert.deepEqual(a.json.teamRank.week, { rank: 2, of: 2 });
    assert.equal(a.json.gmails.assigned, 1, 'Gmail pool as that team sees it');
    assert.equal(a.json.teams, undefined, 'no admin-wide team list in a team-scoped answer');
    const b = await api(as(K_ADMIN), 'GET', `/api/overview?team=${TEAM_B}`);
    assert.equal(b.json.channels, 1);
    assert.deepEqual(b.json.teamRank.week, { rank: 1, of: 2 });
    assert.equal(b.json.viewsWeek, 100);
    assert.equal(b.json.topWeek[0].id, CH_B);
    // Team key asking for another team: param ignored, still only its own channels, no rank.
    const t = await api(as(K_TEAM), 'GET', `/api/overview?team=${TEAM_B}`);
    assert.equal(t.status, 200);
    assert.equal(t.json.channels, 2);
    assert.equal(t.json.teamRank, undefined);
    assert.ok(!JSON.stringify(t.json).includes(CH_B));
    // Admin with a non-uuid team: whole agency as before.
    const all = await api(as(K_ADMIN), 'GET', '/api/overview?team=nope');
    assert.equal(all.json.channels, 3);
    assert.equal(all.json.teamRank, undefined);
    assert.equal(all.json.teamsCount, 2);
  });
});
});

import { uploadDays } from '../lib/handler.js';
test('uploadDays: exact video-count deltas where history exists, recent list elsewhere', () => {
  // A row is its day's closing snapshot: a change in the count belongs to the LATER row's day.
  const rows = [
    { day: '2026-11-19', videos: 40 },
    { day: '2026-11-20', videos: 52 }, // +12 -> credited to 11-20
    { day: '2026-11-21', videos: 51 }, // deleted one -> 0, not -1
    { day: '2026-11-23', videos: 60 }, // 2-day gap: +9 spread over 11-22/11-23 (recent list has 1 on 11-23 -> all 9 there)
    { day: '2026-11-24', videos: 0 },  // missing count -> no exact data for 11-24
  ];
  const recent = [
    { published: '2026-11-20T10:00:00.000Z' }, // covered by history -> ignored
    { published: '2026-11-23T10:00:00.000Z' }, // shapes the 11-22..11-23 gap
    { published: '2026-11-24T08:00:00.000Z' }, // not covered (bad pair) -> counted
    { published: '2026-11-10T08:00:00.000Z' }, // before history -> counted
    { published: '2026-11-10T09:00:00.000Z' },
  ];
  const m = uploadDays({ recent }, rows);
  assert.equal(m.get('2026-11-20'), 12);
  assert.equal(m.get('2026-11-19'), undefined);
  assert.equal(m.get('2026-11-21'), undefined);
  assert.equal(m.get('2026-11-22'), undefined);
  assert.equal(m.get('2026-11-23'), 9);
  assert.equal(m.get('2026-11-24'), 1);
  assert.equal(m.get('2026-11-10'), 2);
  assert.equal([...m.values()].reduce((a, b) => a + b, 0), 24); // nothing counted twice
  // no recent hints in a gap -> even split
  const even = uploadDays({ recent: [] }, [{ day: '2026-11-01', videos: 10 }, { day: '2026-11-04', videos: 16 }]);
  assert.deepEqual([even.get('2026-11-01'), even.get('2026-11-02'), even.get('2026-11-03'), even.get('2026-11-04')], [undefined, 2, 2, 2]);
});

import { retryReady, statusPatch } from '../lib/gmails.js';
test('retry: a wasted Gmail is ready after it rested N days; team may retry only then', () => {
  const now = Date.parse('2026-11-25T00:00:00Z');
  const old = { status: 'wasted', team_id: 't1', decided_at: '2026-09-20T00:00:00Z' };   // 66 days
  const fresh = { status: 'wasted', team_id: 't1', decided_at: '2026-11-01T00:00:00Z' }; // 24 days
  assert.equal(retryReady(old, 60, now), true);
  assert.equal(retryReady(fresh, 60, now), false);
  const p = statusPatch(old, 'assigned', { admin: false, retryDays: 60 }, new Date(now).toISOString());
  assert.equal(p.status, 'assigned'); assert.equal(p.waste_reason, null); assert.equal(p.decided_at, null);
  assert.throws(() => statusPatch(fresh, 'assigned', { admin: false, retryDays: 60 }, new Date(now).toISOString()), e => e.status === 403);
  assert.throws(() => statusPatch(old, 'free', { admin: false, retryDays: 60 }, new Date(now).toISOString()), e => e.status === 403);
});

test('admin can waste a free pool Gmail directly; team cannot', () => {
  const free = { id: 'g1', status: 'free', team_id: null };
  const p = statusPatch(free, 'wasted', { admin: true, reason: 'Disabled' });
  assert.equal(p.status, 'wasted'); assert.equal(p.waste_reason, 'Disabled'); assert.ok(p.decided_at); assert.equal(p.team_id, undefined);
  assert.throws(() => statusPatch(free, 'wasted', { admin: false, reason: 'x' }), e => e.status === 403);
});
