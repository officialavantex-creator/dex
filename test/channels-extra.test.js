// v1.1 channel extras: archive, full-Gmail search, "who did it", key edit, import update-existing.
import { describe, test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { setTestEnv, mockDb, call } from './helpers.js';

setTestEnv();
const { db } = await import('../lib/db.js');
const auth = await import('../lib/auth.js');
const { encrypt, decrypt } = await import('../lib/crypto.js');
const { handleRequest, invalidateSettings } = await import('../lib/handler.js');
const CX = await import('../lib/channels-extra.js');

const TEAM_A = 'aaaaaaaa-0000-4000-8000-0000000000a1';
const TEAM_B = 'bbbbbbbb-0000-4000-8000-0000000000b2';
const K_ADMIN = 'dddddddd-0000-4000-8000-0000000000ad';
const K_ADMIN2 = 'dddddddd-0000-4000-8000-0000000000ae';
const K_DEL = 'dddddddd-0000-4000-8000-0000000000a1'; // team A: reveal, copy2fa, edit, delete
const K_NODEL = 'dddddddd-0000-4000-8000-0000000000a2'; // team A: edit only
const CH1 = 'cccccccc-0000-4000-8000-0000000000a1';
const CH2 = 'cccccccc-0000-4000-8000-0000000000a2';
const CH_B = 'cccccccc-0000-4000-8000-0000000000b1';
const TOTP = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';

let tables;

/** Extends the shared mock with what PostgREST does that helpers.js skips: `not.is.null` and `or=(col.ilike."*v*")`. */
function likeRe(pattern) {
  let re = '';
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '\\') re += (pattern[++i] || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    else if (ch === '*' || ch === '%') re += '.*';
    else if (ch === '_') re += '.';
    else re += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`, 'is');
}
function parseOr(v) {
  const inner = v.replace(/^\(|\)$/g, '');
  const parts = [];
  let cur = '';
  let q = false;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (q && ch === '\\') {
      cur += inner[++i];
      continue;
    }
    if (ch === '"') {
      q = !q;
      continue;
    }
    if (ch === ',' && !q) {
      parts.push(cur);
      cur = '';
      continue;
    }
    cur += ch;
  }
  parts.push(cur);
  return parts.map((p) => {
    const [col, op, ...rest] = p.split('.');
    assert.equal(op, 'ilike');
    return { col, re: likeRe(rest.join('.')) };
  });
}
function extendMock() {
  const base = db.select;
  db.select = async (name, q) => {
    const posts = [];
    const keep = [];
    for (const part of String(q || '').split('&')) {
      const i = part.indexOf('=');
      const k = part.slice(0, i);
      const v = decodeURIComponent(part.slice(i + 1));
      if (k === 'or') {
        const conds = parseOr(v);
        posts.push((r) => conds.some((c) => c.re.test(String(r[c.col] ?? '\u0000'))));
      } else if (v === 'not.is.null') posts.push((r) => r[k] != null);
      else keep.push(part);
    }
    const rows = await base(name, keep.join('&'));
    return rows.filter((r) => posts.every((p) => p(r)));
  };
  db.selectAll = db.select;
  db.one = async (name, q) => (await db.select(name, q))[0] || null;
}

function channel(over = {}) {
  const { blob: b, ...rest } = over;
  const blob = { gmail: '', password: '', totp_secret: '', backup_codes: [], ...(b || {}) };
  return {
    id: crypto.randomUUID(),
    team_id: TEAM_A,
    url: 'https://www.youtube.com/@x',
    yt_id: null,
    handle: '@x',
    title: 'X',
    niche: null,
    status: 'active',
    subs: 10,
    views: 100,
    videos: 1,
    recent: [],
    notes: '',
    secrets: encrypt(blob),
    gmail_hint: null,
    gmail_lc: blob.gmail ? blob.gmail.toLowerCase() : null,
    has_2fa: Boolean(blob.totp_secret),
    backup_left: 0,
    archived_at: null,
    created_by: K_ADMIN,
    created_at: new Date().toISOString(),
    ...rest,
  };
}

function seed() {
  auth.invalidateKey();
  auth.invalidateSession();
  invalidateSettings();
  tables = mockDb(db, {
    cv_settings: [{ k: 'security', v: { askKeyBeforeReveal: false } }],
    cv_teams: [
      { id: TEAM_A, name: 'A' },
      { id: TEAM_B, name: 'B' },
    ],
    cv_keys: [
      { id: K_ADMIN, name: 'Boss', role: 'admin', team_id: null, key_hash: 'h1', perms: {} },
      { id: K_ADMIN2, name: 'Boss2', role: 'admin', team_id: null, key_hash: 'h2', perms: {} },
      { id: K_DEL, name: 'Team A full', role: 'team', team_id: TEAM_A, key_hash: 'h3', perms: { reveal: true, copy2fa: true, edit: true, delete: true } },
      { id: K_NODEL, name: 'Team A edit', role: 'team', team_id: TEAM_A, key_hash: 'h4', perms: { edit: true } },
    ],
    cv_channels: [
      channel({ id: CH1, title: 'Calm Rivers', handle: '@calmrivers', url: 'https://www.youtube.com/@calmrivers', yt_id: 'UC1', blob: { gmail: 'Calm.Rivers_99@Gmail.com', password: 'pw1', totp_secret: TOTP } }),
      channel({ id: CH2, title: 'Night Owls', handle: '@nightowls', url: 'https://www.youtube.com/@nightowls', yt_id: 'UC2', blob: { gmail: 'owl%x@gmail.com' } }),
      channel({ id: CH_B, team_id: TEAM_B, title: 'Team B thing', handle: '@bthing', url: 'https://www.youtube.com/@bthing', yt_id: 'UC3', blob: { gmail: 'calm.b@gmail.com' } }),
    ],
    cv_stats: [],
    cv_alerts: [{ id: crypto.randomUUID(), channel_id: CH1, kind: 'twofa_off', severity: 'danger', message: 'x', handled_at: null }],
    cv_sessions: [],
    cv_activity: [],
    cv_gmails: [],
  });
  extendMock();
}

function as(keyId) {
  const sid = crypto.randomUUID();
  const exp = Math.floor(Date.now() / 1000) + 3600;
  tables.cv_sessions.push({ id: sid, key_id: keyId, expires_at: new Date(exp * 1000).toISOString(), revoked_at: null });
  return { cookie: `cv_s=${auth.signCookie(sid, exp)}` };
}
const api = (h, method, url, body) => call(handleRequest, { method, url, body, headers: h });
const ch = (id) => tables.cv_channels.find((c) => c.id === id);
const acts = (action) => tables.cv_activity.filter((a) => a.action === action);

describe('search escaping', () => {
  test('ilike value escapes LIKE wildcards, quotes, backslashes; drops *', () => {
    assert.equal(CX.ilikeValue('a_b%c'), '"*a\\\\_b\\\\%c*"');
    assert.equal(CX.ilikeValue('x"y'), '"*x\\"y*"');
    assert.equal(CX.ilikeValue('A*B'), '"*ab*"');
    assert.equal(CX.searchOrFilter('  ** '), '');
    const f = decodeURIComponent(CX.searchOrFilter('a.b,c'));
    assert.equal(f, 'or=(title.ilike."*a.b,c*",handle.ilike."*a.b,c*",niche.ilike."*a.b,c*",gmail_lc.ilike."*a.b,c*")');
  });
  test('gmailLc lowercases and trims, empty -> null', () => {
    assert.equal(CX.gmailLc('  Foo.Bar@Gmail.COM '), 'foo.bar@gmail.com');
    assert.equal(CX.gmailLc(''), null);
  });
});

describe('full gmail search', () => {
  beforeEach(seed);
  test('q matches the full gmail (case-insensitive), literal _ and %, scope respected', async () => {
    const admin = as(K_ADMIN);
    let r = await api(admin, 'GET', '/api/channels?q=calm.rivers_99@gmail');
    assert.deepEqual(r.json.channels.map((c) => c.id), [CH1]);
    r = await api(admin, 'GET', '/api/channels?q=rivers_9');
    assert.deepEqual(r.json.channels.map((c) => c.id), [CH1]);
    r = await api(admin, 'GET', '/api/channels?q=rivers%2599'); // "rivers%99": % is literal, no match
    assert.equal(r.json.channels.length, 0);
    r = await api(admin, 'GET', '/api/channels?q=owl%25x'); // literal % in the stored gmail
    assert.deepEqual(r.json.channels.map((c) => c.id), [CH2]);
    // team A key: calm.b@ belongs to team B -> not found
    r = await api(as(K_NODEL), 'GET', '/api/channels?q=calm.b@');
    assert.equal(r.json.channels.length, 0);
    r = await api(admin, 'GET', '/api/channels?q=calm.b@');
    assert.deepEqual(r.json.channels.map((c) => c.id), [CH_B]);
  });
  test('gmail_lc is kept in sync on edit; search never logs the gmail', async () => {
    const r = await api(as(K_DEL), 'PATCH', `/api/channels/${CH2}`, { secrets: { gmail: 'New.Owl@Gmail.com' } });
    assert.equal(r.status, 200);
    assert.equal(ch(CH2).gmail_lc, 'new.owl@gmail.com');
    assert.ok(!JSON.stringify(tables.cv_activity).includes('new.owl'));
  });
});

describe('archive', () => {
  beforeEach(seed);
  test('archive needs delete perm; hides channel from list/overview/alerts; handles open alerts; logs', async () => {
    let r = await api(as(K_NODEL), 'POST', `/api/channels/${CH1}/archive`, { reason: 'x' });
    assert.equal(r.status, 403);
    const del = as(K_DEL);
    r = await api(del, 'POST', `/api/channels/${CH1}/archive`, { reason: 'Sold to buyer' });
    assert.equal(r.status, 200);
    assert.ok(ch(CH1).archived_at);
    assert.equal(ch(CH1).archived_by, K_DEL);
    assert.equal(ch(CH1).archive_reason, 'Sold to buyer');
    assert.ok(tables.cv_alerts.every((a) => a.handled_at));
    assert.equal(acts('archive').length, 1);
    assert.equal((await api(del, 'POST', `/api/channels/${CH1}/archive`, {})).status, 409);
    r = await api(del, 'GET', '/api/channels');
    assert.deepEqual(r.json.channels.map((c) => c.id), [CH2]);
    r = await api(del, 'GET', '/api/channels?archived=1');
    assert.deepEqual(r.json.channels.map((c) => c.id), [CH1]);
    assert.equal(r.json.channels[0].archive_reason, 'Sold to buyer');
    r = await api(as(K_ADMIN), 'GET', '/api/overview');
    assert.equal(r.json.channels, 2); // CH2 + CH_B
    // other team can't archive
    assert.equal((await api(del, 'POST', `/api/channels/${CH_B}/archive`, {})).status, 404);
  });
  test('unarchive: delete perm or admin; recompute alerts; logs', async () => {
    await api(as(K_DEL), 'POST', `/api/channels/${CH2}/archive`, {});
    assert.equal((await api(as(K_NODEL), 'POST', `/api/channels/${CH2}/unarchive`, {})).status, 403);
    const r = await api(as(K_ADMIN), 'POST', `/api/channels/${CH2}/unarchive`, {});
    assert.equal(r.status, 200);
    assert.equal(ch(CH2).archived_at, null);
    assert.equal(acts('unarchive').length, 1);
    assert.equal((await api(as(K_ADMIN), 'POST', `/api/channels/${CH2}/unarchive`, {})).status, 409);
  });
  test('delete forever: admin only, and only once archived', async () => {
    assert.equal((await api(as(K_DEL), 'DELETE', `/api/channels/${CH2}`)).status, 403);
    assert.equal((await api(as(K_ADMIN), 'DELETE', `/api/channels/${CH2}`)).status, 409);
    await api(as(K_ADMIN), 'POST', `/api/channels/${CH2}/archive`, {});
    assert.equal((await api(as(K_ADMIN), 'DELETE', `/api/channels/${CH2}`)).status, 200);
    assert.equal(ch(CH2), undefined);
  });
});

describe('who did it', () => {
  beforeEach(seed);
  test('secrets_changed_by on password/2FA/codes change, not on notes', async () => {
    const del = as(K_DEL);
    await api(del, 'PATCH', `/api/channels/${CH2}`, { notes: 'hi' });
    assert.equal(ch(CH2).secrets_changed_by, undefined);
    await api(del, 'PATCH', `/api/channels/${CH2}`, { secrets: { backup_codes: '1111 2222\n3333 4444' } });
    assert.equal(ch(CH2).secrets_changed_by, K_DEL);
    assert.ok(ch(CH2).secrets_changed_at);
  });
  test('reveal/totp/copy stamp last access, throttled per key+channel; audit resolves names', async () => {
    const del = as(K_DEL);
    let r = await api(del, 'POST', `/api/channels/${CH1}/reveal`, { field: 'password' });
    assert.equal(r.json.value, 'pw1');
    const first = ch(CH1).last_access_at;
    assert.equal(ch(CH1).last_access_by, K_DEL);
    await api(del, 'POST', `/api/channels/${CH1}/totp`, {});
    assert.equal(ch(CH1).last_access_at, first); // throttled (same key, < 5 min)
    await api(as(K_ADMIN), 'POST', `/api/channels/${CH1}/copied`, { field: 'gmail' });
    assert.equal(ch(CH1).last_access_by, K_ADMIN); // another key -> new write
    r = await api(del, 'GET', `/api/channels/${CH1}`);
    assert.equal(r.json.audit.added_by_name, 'Boss');
    assert.equal(r.json.audit.last_access_by_name, 'Boss');
    assert.ok(r.json.audit.last_access_at);
  });
  test('touchAccess throttle window', async () => {
    const ctx = { key: { id: K_DEL }, city: 'Lahore' };
    const now = Date.now();
    const row = { id: CH2, last_access_by: K_DEL, last_access_at: new Date(now - 60e3).toISOString() };
    assert.equal(await CX.touchAccess(ctx, row, now), false);
    assert.equal(await CX.touchAccess(ctx, { ...row, last_access_at: new Date(now - 6 * 60e3).toISOString() }, now), true);
    assert.equal(ch(CH2).last_access_city, 'Lahore');
  });
});

describe('PATCH /api/keys/:id', () => {
  beforeEach(seed);
  test('admin-only; edits name/perms/expiry/team; logs field names', async () => {
    assert.equal((await api(as(K_DEL), 'PATCH', `/api/keys/${K_NODEL}`, { name: 'x' })).status, 403);
    const admin = as(K_ADMIN);
    const r = await api(admin, 'PATCH', `/api/keys/${K_NODEL}`, {
      name: 'Team B helper',
      perms: { reveal: true, edit: true },
      expiresDays: 7,
      team_id: TEAM_B,
    });
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.changed.sort(), ['expires_at', 'name', 'perms', 'team_id']);
    assert.equal(r.json.row.key_hash, undefined);
    assert.equal(r.json.row.team_name, 'B');
    const k = tables.cv_keys.find((x) => x.id === K_NODEL);
    assert.equal(k.perms.reveal, true);
    assert.equal(k.perms.delete, false);
    assert.match(acts('key_edit')[0].detail, /name,perms,expires_at,team_id/);
    // never expires
    await api(admin, 'PATCH', `/api/keys/${K_NODEL}`, { expires_at: null });
    assert.equal(tables.cv_keys.find((x) => x.id === K_NODEL).expires_at, null);
  });
  test('cannot change role, lock yourself out, or set a past expiry', async () => {
    const admin = as(K_ADMIN);
    assert.equal((await api(admin, 'PATCH', `/api/keys/${K_NODEL}`, { role: 'admin' })).json.error, 'cannot_change_role');
    assert.equal((await api(admin, 'PATCH', `/api/keys/${K_NODEL}`, { expires_at: '2001-01-01' })).json.error, 'expiry_in_past');
    assert.equal((await api(admin, 'PATCH', `/api/keys/${K_ADMIN2}`, { team_id: TEAM_A })).json.error, 'admin_key_has_no_team');
    // own admin key: perms are fixed (all true) -> a change is refused, a no-op is fine; name edit is fine
    let r = await api(admin, 'PATCH', `/api/keys/${K_ADMIN}`, { perms: { reveal: true, copy2fa: true, add: true, edit: true, delete: true } });
    assert.equal(r.status, 200);
    r = await api(admin, 'PATCH', `/api/keys/${K_ADMIN}`, { name: 'Boss renamed' });
    assert.equal(r.json.row.name, 'Boss renamed');
  });
  test('own team-key perms cannot be edited (lock-out guard)', async () => {
    // simulate: a team key can never call this route, so the guard is checked at function level
    const ctx = { key: { id: K_NODEL, role: 'admin' }, req: null, res: null };
    await assert.rejects(
      async () => {
        const { Readable } = await import('node:stream');
        ctx.req = Readable.from([Buffer.from(JSON.stringify({ perms: { reveal: true } }))]);
        ctx.req.headers = {};
        await CX.routeKeyPatch(ctx, K_NODEL);
      },
      (e) => e.payload?.error === 'cannot_edit_own_perms',
    );
  });
});

describe('import mode=update', () => {
  beforeEach(seed);
  test('merges non-empty fields into existing channels; skip mode unchanged', async () => {
    const admin = as(K_ADMIN);
    const rows = [
      { url: 'https://www.youtube.com/@calmrivers', password: 'newpw', backup_codes: '5555 6666', niche: 'Nature', team: 'B', notes: '' },
      { url: 'https://www.youtube.com/@nightowls', password: '' }, // nothing non-empty -> skipped
      { url: 'https://www.youtube.com/@brandnew', gmail: 'Fresh@Gmail.com', password: 'p' },
    ];
    let r = await api(admin, 'POST', '/api/import', { rows });
    assert.deepEqual([r.json.created, r.json.updated, r.json.skipped], [1, 0, 2]);
    assert.equal(decrypt(ch(CH1).secrets).password, 'pw1');
    const created = tables.cv_channels.find((c) => c.url.includes('brandnew'));
    assert.equal(created.gmail_lc, 'fresh@gmail.com');
    assert.equal(created.secrets_changed_by, K_ADMIN);

    r = await api(admin, 'POST', '/api/import', { rows: rows.slice(0, 2), mode: 'update' });
    assert.equal(r.status, 200);
    assert.deepEqual([r.json.created, r.json.updated, r.json.skipped], [0, 1, 1]);
    const s = decrypt(ch(CH1).secrets);
    assert.equal(s.password, 'newpw');
    assert.equal(s.totp_secret, TOTP); // untouched
    assert.equal(s.gmail, 'Calm.Rivers_99@Gmail.com'); // untouched
    assert.deepEqual(s.backup_codes, [{ code: '5555 6666', used: false }]);
    assert.equal(ch(CH1).niche, 'Nature');
    assert.equal(ch(CH1).team_id, TEAM_B);
    assert.equal(ch(CH1).secrets_changed_by, K_ADMIN);
    const edit = acts('edit').find((a) => a.channel_id === CH1);
    assert.match(edit.detail, /secrets\.password/);
    assert.ok(!edit.detail.includes('newpw'));
  });
  test('mergeImportSecrets keeps used flags when the code list is the same', () => {
    const old = { backup_codes: [{ code: '1111 2222', used: true }], password: 'a' };
    const { blob, fields } = CX.mergeImportSecrets(old, { backup_codes: '1111 2222', password: 'a' });
    assert.deepEqual(fields, []);
    assert.equal(blob.backup_codes[0].used, true);
  });
});
