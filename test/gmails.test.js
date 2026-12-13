// Gmail Pool (ranking, suggestions, secured detection).
import { describe, test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { setTestEnv, mockDb, call } from './helpers.js';

setTestEnv();
const { db } = await import('../lib/db.js');
const auth = await import('../lib/auth.js');
const { encrypt, decrypt } = await import('../lib/crypto.js');
const { handleRequest, invalidateSettings, recomputeAlerts, REVEAL_LIMIT } = await import('../lib/handler.js');
const G = await import('../lib/gmails.js');
const R = await import('../lib/rank.js');

const TEAM_A = 'aaaaaaaa-0000-4000-8000-0000000000a1';
const TEAM_B = 'bbbbbbbb-0000-4000-8000-0000000000b2';
const K_TEAM = 'dddddddd-0000-4000-8000-0000000000a1'; // team A: reveal, copy2fa, edit, add
const K_EDIT = 'dddddddd-0000-4000-8000-0000000000a2'; // team A: edit only
const K_VIEW = 'dddddddd-0000-4000-8000-0000000000a3'; // team A: no perms
const K_ADMIN = 'dddddddd-0000-4000-8000-0000000000ad';
const CH_A = 'cccccccc-0000-4000-8000-0000000000aa';
const CH_A2 = 'cccccccc-0000-4000-8000-0000000000ab';
const TOTP = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
const TOTP2 = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
const HOUR = 3600e3;

let tables;
let seq = 0;
const uuid = () => crypto.randomUUID();
const iso = (msAgo = 0) => new Date(Date.now() - msAgo).toISOString();

/** A pool row as import would create it (seller's originals fingerprinted). */
function gmailRow(over = {}) {
  const blob = {
    password: 'seller-pw',
    totp_secret: TOTP,
    backup_codes: [{ code: '1111 2222', used: false }, { code: '3333 4444', used: false }],
    recovery_email: 'seller@mail.com',
    recovery_phone: '',
    ...(over.blob || {}),
  };
  const { blob: _b, ...rest } = over;
  seq++;
  return {
    id: uuid(),
    email: `g${seq}@gmail.com`,
    email_hint: `g${seq}****@gmail.com`,
    status: 'free',
    team_id: null,
    channel_id: null,
    secrets: encrypt(blob),
    orig_hashes: G.secretFingerprints(blob),
    has_2fa: true,
    backup_left: 2,
    pw_changed: false,
    totp_changed: false,
    codes_changed: false,
    recovery_changed: false,
    secured_at: null,
    notes: '',
    created_at: iso(1000 * (100 - seq)), // later seq = newer
    ...rest,
  };
}

function seed(extra = {}) {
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
      { id: K_TEAM, name: 'team a', role: 'team', team_id: TEAM_A, key_hash: 'x1', perms: { reveal: true, copy2fa: true, edit: true, add: true } },
      { id: K_EDIT, name: 'team a edit', role: 'team', team_id: TEAM_A, key_hash: 'x2', perms: { edit: true } },
      { id: K_VIEW, name: 'team a view', role: 'team', team_id: TEAM_A, key_hash: 'x3', perms: {} },
      { id: K_ADMIN, name: 'admin', role: 'admin', team_id: null, key_hash: 'x4', perms: {} },
    ],
    cv_channels: [],
    cv_stats: [],
    cv_alerts: [],
    cv_sessions: [],
    cv_activity: [],
    cv_gmails: [],
    cv_gmail_history: [],
    cv_gmail_requests: [],
    ...extra,
  });
}

function as(keyId) {
  const sid = uuid();
  const exp = Math.floor(Date.now() / 1000) + 3600;
  tables.cv_sessions.push({ id: sid, key_id: keyId, expires_at: new Date(exp * 1000).toISOString(), revoked_at: null });
  return { cookie: `cv_s=${auth.signCookie(sid, exp)}` };
}
const api = (h, method, url, body) => call(handleRequest, { method, url, body, headers: h });
const gm = (id) => tables.cv_gmails.find((g) => g.id === id);

/* ---------- import parsing ---------- */

describe('gmail import parsing', () => {
  test('mixed formats: colon, pipe with 2FA/codes/recovery/phone, tab, codes run', () => {
    const { rows, errors } = G.parseGmailText(
      [
        'One.User@Gmail.com:pass:word1',
        'two@gmail.com|P@ss2|JBSW Y3DP EHPK 3PXP|1234 5678 2345 6789|rec@yahoo.com|+15550101234',
        'three@gmail.com\tpw3\t12345678 87654321',
        'no email here',
        '',
      ].join('\n'),
    );
    assert.equal(rows.length, 3);
    assert.deepEqual(errors, [{ row: 3, error: 'no email' }]);
    assert.equal(rows[0].email, 'One.User@Gmail.com');
    assert.equal(rows[0].password, 'pass'); // ':' splits — the preview lets the admin fix columns
    assert.equal(rows[1].password, 'P@ss2');
    assert.equal(rows[1].totp_secret, 'JBSWY3DPEHPK3PXP');
    assert.deepEqual(rows[1].backup_codes, ['1234 5678', '2345 6789']);
    assert.equal(rows[1].recovery_email, 'rec@yahoo.com');
    assert.equal(rows[1].recovery_phone, '+15550101234');
    assert.deepEqual(rows[2].backup_codes, ['12345678', '87654321']);
  });

  test('CSV with header maps columns by name', () => {
    const { rows } = G.parseGmailText('Email,Password,2FA Secret,Backup codes,Recovery email\n"a@gmail.com","p,w","JBSWY3DPEHPK3PXP","11112222 33334444",r@x.com');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].password, 'p,w');
    assert.deepEqual(rows[0].backup_codes, ['11112222', '33334444']);
    assert.equal(rows[0].recovery_email, 'r@x.com');
  });

  beforeEach(() => seed());

  test('import: lowercased+trimmed, dupes (pool + same batch) skipped and listed, encrypted, fingerprints only', async () => {
    tables.cv_gmails.push(gmailRow({ email: 'old@gmail.com' }));
    const r = await api(as(K_ADMIN), 'POST', '/api/gmails/import', {
      batch: 'Seller A',
      rows: [
        { email: '  New.One@Gmail.com ', password: 'pw1', totp_secret: 'jbsw y3dp ehpk 3pxp', backup_codes: '1111 2222\n3333 4444' },
        { email: 'OLD@gmail.com', password: 'x' },
        { email: 'new.one@gmail.com', password: 'again' },
        { email: 'not-an-email', password: 'x' },
        { email: 'b@gmail.com' },
      ],
    });
    assert.equal(r.status, 200);
    assert.equal(r.json.created, 2);
    assert.deepEqual(r.json.skipped.sort(), ['new.one@gmail.com', 'old@gmail.com']);
    assert.equal(r.json.errors.length, 1);
    const g = tables.cv_gmails.find((x) => x.email === 'new.one@gmail.com');
    assert.equal(g.status, 'free');
    assert.equal(g.batch, 'Seller A');
    assert.equal(g.has_2fa, true);
    assert.equal(g.backup_left, 2);
    assert.ok(!JSON.stringify(g).includes('pw1'), 'no plaintext in the row');
    assert.equal(decrypt(g.secrets).password, 'pw1');
    assert.equal(Object.keys(g.orig_hashes).length, 4);
    assert.ok(g.orig_hashes.password && g.orig_hashes.password !== 'pw1');
    assert.ok(tables.cv_activity.some((a) => a.action === 'gmail_import'));
  });

  test('import from raw text works too; team key gets 403', async () => {
    const ok = await api(as(K_ADMIN), 'POST', '/api/gmails/import', { text: 'x@gmail.com:pw\ny@gmail.com|pw2' });
    assert.equal(ok.json.created, 2);
    const no = await api(as(K_TEAM), 'POST', '/api/gmails/import', { text: 'z@gmail.com:pw' });
    assert.equal(no.status, 403);
  });
});

/* ---------- scope + perms ---------- */

describe('gmail scope and perms', () => {
  let free, mine, other, retired, wasted;
  beforeEach(() => {
    seed();
    free = gmailRow();
    mine = gmailRow({ status: 'assigned', team_id: TEAM_A, assigned_at: iso() });
    other = gmailRow({ status: 'assigned', team_id: TEAM_B, assigned_at: iso() });
    retired = gmailRow({ status: 'retired', team_id: TEAM_A });
    wasted = gmailRow({ status: 'wasted', team_id: TEAM_A });
    tables.cv_gmails.push(free, mine, other, retired, wasted);
  });

  test('team list: own team only, never free/retired, no secrets or fingerprints', async () => {
    const r = await api(as(K_VIEW), 'GET', '/api/gmails');
    assert.equal(r.status, 200);
    const ids = r.json.gmails.map((g) => g.id).sort();
    assert.deepEqual(ids, [mine.id, wasted.id].sort());
    assert.equal(r.json.counts.free, 0);
    assert.equal(r.json.counts.retired, 0);
    assert.ok(!('secrets' in r.json.gmails[0]) && !('orig_hashes' in r.json.gmails[0]));
    assert.equal((await api(as(K_VIEW), 'GET', '/api/gmails?status=free')).json.gmails.length, 0);
    const adm = await api(as(K_ADMIN), 'GET', '/api/gmails');
    assert.equal(adm.json.gmails.length, 5);
    assert.equal(adm.json.counts.free, 1);
  });

  test('team: other team / free / retired rows are 404; admin routes 403', async () => {
    const h = as(K_TEAM);
    for (const g of [other, free, retired]) {
      assert.equal((await api(h, 'GET', `/api/gmails/${g.id}`)).status, 404);
      assert.equal((await api(h, 'POST', `/api/gmails/${g.id}/reveal`, { field: 'password' })).status, 404);
    }
    assert.equal((await api(h, 'GET', `/api/gmails/${mine.id}`)).status, 200);
    assert.equal((await api(h, 'GET', `/api/gmails/${mine.id}/history`)).status, 403);
    assert.equal((await api(h, 'POST', '/api/gmails/assign', { team_id: TEAM_A, count: 1 })).status, 403);
    gm(mine.id).channel_id = CH_A;
    assert.equal((await api(h, 'POST', `/api/gmails/${mine.id}/status`, { status: 'free' })).status, 403, 'a Gmail with a channel cannot be given back');
    gm(mine.id).channel_id = null;
    assert.equal((await api(h, 'POST', `/api/gmails/${wasted.id}/status`, { status: 'assigned' })).status, 403, 'restore is admin-only');
    assert.equal((await api(h, 'POST', '/api/gmails/bulk', { ids: [mine.id], action: 'retire' })).status, 403);
    tables.cv_gmail_requests.push({ id: uuid(), team_id: TEAM_A, count: 1, status: 'pending', created_at: iso() });
    const rid = tables.cv_gmail_requests[0].id;
    assert.equal((await api(h, 'POST', `/api/gmail-requests/${rid}/approve`, {})).status, 403);
  });

  test('team gives unused Gmails back to the pool (single + bulk); linked ones stay', async () => {
    const h = as(K_TEAM);
    const r = await api(h, 'POST', `/api/gmails/${mine.id}/status`, { status: 'free' });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(gm(mine.id).status, 'free'); assert.equal(gm(mine.id).team_id, null);
    const a = gmailRow({ status: 'assigned', team_id: TEAM_A, assigned_at: iso() });
    const b = gmailRow({ status: 'in_use', team_id: TEAM_A, assigned_at: iso(), channel_id: CH_A });
    tables.cv_gmails.push(a, b);
    const k = await api(h, 'POST', '/api/gmails/bulk', { ids: [a.id, b.id, other.id], action: 'unassign' });
    assert.equal(k.status, 200);
    assert.equal(k.json.updated, 1); assert.equal(k.json.skipped, 2);
    assert.equal(gm(a.id).status, 'free'); assert.equal(gm(b.id).status, 'in_use'); assert.equal(gm(other.id).team_id, TEAM_B);
    const w = await api(h, 'POST', '/api/gmails/bulk', { ids: [b.id], action: 'waste', reason: 'Disabled' });
    assert.equal(w.json.updated, 1); assert.equal(gm(b.id).status, 'wasted');
  });

  test('perms: reveal needs `reveal`, 2FA needs `copy2fa`, edit-only key cannot change secrets', async () => {
    assert.equal((await api(as(K_EDIT), 'POST', `/api/gmails/${mine.id}/reveal`, { field: 'password' })).status, 403);
    assert.equal((await api(as(K_EDIT), 'POST', `/api/gmails/${mine.id}/totp`, {})).status, 403);
    const rv = await api(as(K_TEAM), 'POST', `/api/gmails/${mine.id}/reveal`, { field: 'password' });
    assert.equal(rv.json.value, 'seller-pw');
    const t = await api(as(K_TEAM), 'POST', `/api/gmails/${mine.id}/totp`, {});
    assert.match(t.json.code, /^\d{6}$/);
    assert.equal((await api(as(K_EDIT), 'PATCH', `/api/gmails/${mine.id}`, { secrets: { password: 'x' } })).status, 403);
    assert.equal((await api(as(K_EDIT), 'PATCH', `/api/gmails/${mine.id}`, { notes: 'hi' })).status, 200);
    assert.equal((await api(as(K_VIEW), 'PATCH', `/api/gmails/${mine.id}`, { notes: 'hi' })).status, 403);
    const logged = tables.cv_activity.filter((a) => a.action.startsWith('gmail_reveal_') || a.action === 'view_gmail_2fa');
    assert.equal(logged.length, 2);
    assert.ok(logged.every((a) => !String(a.detail).includes('seller-pw')));
  });

  test('gmail reveals share the 30/10min reveal budget with channel reveals', async () => {
    for (let i = 0; i < REVEAL_LIMIT; i++) tables.cv_activity.push({ id: 1000 + i, key_id: K_TEAM, action: 'reveal_password', at: iso() });
    const r = await api(as(K_TEAM), 'POST', `/api/gmails/${mine.id}/reveal`, { field: 'password' });
    assert.equal(r.status, 429);
    assert.equal(r.json.error, 'reveal_rate');
  });

  test('askKeyBeforeReveal applies to gmail reveal', async () => {
    tables.cv_settings[0].v.askKeyBeforeReveal = true;
    invalidateSettings();
    const r = await api(as(K_TEAM), 'POST', `/api/gmails/${mine.id}/reveal`, { field: 'password' });
    assert.equal(r.status, 403);
    assert.equal(r.json.error, 'key_required');
  });

  test('team marks waste/keep on own Gmail; reasons stored; admin restores', async () => {
    const w = await api(as(K_EDIT), 'POST', `/api/gmails/${mine.id}/status`, { status: 'wasted', reason: 'Phone verify' });
    assert.equal(w.status, 200);
    assert.equal(gm(mine.id).waste_reason, 'Phone verify');
    assert.ok(gm(mine.id).decided_at);
    const back = await api(as(K_ADMIN), 'POST', `/api/gmails/${mine.id}/status`, { status: 'free' });
    assert.equal(back.status, 200);
    assert.equal(gm(mine.id).team_id, null);
    assert.equal(gm(mine.id).waste_reason, null);
  });
});

/* ---------- assign / requests ---------- */

describe('gmail assign + requests', () => {
  beforeEach(() => seed());

  test('assignFree picks the oldest free Gmails', async () => {
    const rows = [gmailRow(), gmailRow(), gmailRow(), gmailRow()]; // rows[0] is the oldest
    tables.cv_gmails.push(...rows);
    const out = await G.assignFree(TEAM_A, 2);
    assert.deepEqual(out.assigned.sort(), [rows[0].id, rows[1].id].sort());
    assert.equal(out.short, 0);
  });

  test('two concurrent assignments never hand out the same Gmail', async () => {
    for (let i = 0; i < 7; i++) tables.cv_gmails.push(gmailRow());
    const [a, b] = await Promise.all([G.assignFree(TEAM_A, 3), G.assignFree(TEAM_B, 3)]);
    assert.equal(a.assigned.length, 3);
    assert.equal(b.assigned.length, 3);
    assert.equal(new Set([...a.assigned, ...b.assigned]).size, 6);
    for (const id of a.assigned) assert.equal(gm(id).team_id, TEAM_A);
    for (const id of b.assigned) assert.equal(gm(id).team_id, TEAM_B);
    const c = await G.assignFree(TEAM_A, 3);
    assert.equal(c.assigned.length, 1);
    assert.equal(c.short, 2);
  });

  test('a row grabbed between select and update is not counted (status=eq.free guard)', async () => {
    const rows = [gmailRow(), gmailRow(), gmailRow()];
    tables.cv_gmails.push(...rows);
    const realUpdate = db.update;
    let first = true;
    db.update = async (name, match, patch) => {
      if (first && name === 'cv_gmails') {
        first = false;
        Object.assign(gm(rows[0].id), { status: 'assigned', team_id: TEAM_B }); // someone else won this one
      }
      return realUpdate(name, match, patch);
    };
    const out = await G.assignFree(TEAM_A, 2);
    db.update = realUpdate;
    assert.deepEqual(out.assigned.sort(), [rows[1].id, rows[2].id].sort());
    assert.equal(gm(rows[0].id).team_id, TEAM_B);
  });

  test('request -> partial approve when pool is short; second approve 409; empty pool keeps it pending', async () => {
    tables.cv_gmails.push(gmailRow(), gmailRow());
    const team = as(K_VIEW);
    assert.equal((await api(team, 'POST', '/api/gmail-requests', { count: 51 })).status, 400);
    const req = await api(team, 'POST', '/api/gmail-requests', { count: 3, note: 'for cooking niche' });
    assert.equal(req.status, 201);
    const id = req.json.request.id;
    const ov = await api(as(K_ADMIN), 'GET', '/api/overview');
    assert.equal(ov.json.gmails.pendingRequests, 1);
    assert.ok(ov.json.openAlerts.some((a) => a.kind === 'gmail_request'));
    const ap = await api(as(K_ADMIN), 'POST', `/api/gmail-requests/${id}/approve`, {});
    assert.equal(ap.status, 200);
    assert.equal(ap.json.request.status, 'partial');
    assert.equal(ap.json.assigned.length, 2);
    assert.equal(ap.json.short, 1);
    assert.equal((await api(as(K_ADMIN), 'POST', `/api/gmail-requests/${id}/approve`, {})).status, 409);
    const req2 = await api(team, 'POST', '/api/gmail-requests', { count: 1 });
    const empty = await api(as(K_ADMIN), 'POST', `/api/gmail-requests/${req2.json.request.id}/approve`, {});
    assert.equal(empty.status, 409);
    assert.equal(empty.json.error, 'pool_empty');
    assert.equal(tables.cv_gmail_requests.find((r) => r.id === req2.json.request.id).status, 'pending');
    const tov = await api(team, 'GET', '/api/overview');
    assert.equal(tov.json.gmails.assigned, 2);
    assert.equal(tov.json.gmails.pendingRequest.id, req2.json.request.id);
    assert.equal((await api(team, 'POST', `/api/gmail-requests/${req2.json.request.id}/cancel`)).json.request.status, 'cancelled');
  });

  test('pool-low alert for admin once the pool exists', async () => {
    let a = await api(as(K_ADMIN), 'GET', '/api/alerts');
    assert.ok(!a.json.alerts.some((x) => x.kind === 'gmail_pool_low'));
    tables.cv_gmails.push(gmailRow());
    a = await api(as(K_ADMIN), 'GET', '/api/alerts');
    assert.ok(a.json.alerts.some((x) => x.kind === 'gmail_pool_low'));
    a = await api(as(K_TEAM), 'GET', '/api/alerts');
    assert.ok(!a.json.alerts.some((x) => x.kind === 'gmail_pool_low'));
  });
});

/* ---------- history + secured ---------- */

describe('gmail history + secured detection', () => {
  let g;
  beforeEach(() => {
    seed();
    g = gmailRow({ status: 'assigned', team_id: TEAM_A, assigned_at: iso(72 * HOUR) });
    tables.cv_gmails.push(g);
  });

  test('every secrets edit writes the OLD encrypted blob to history first; admin reads old values', async () => {
    const origSecrets = g.secrets;
    const h = as(K_TEAM);
    const r = await api(h, 'PATCH', `/api/gmails/${g.id}`, { secrets: { password: 'team-pw-1' } });
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.changed, ['secrets.password']);
    assert.equal(tables.cv_gmail_history.length, 1);
    assert.equal(tables.cv_gmail_history[0].old_secrets, origSecrets);
    assert.deepEqual(tables.cv_gmail_history[0].fields, ['password']);
    await api(h, 'PATCH', `/api/gmails/${g.id}`, { secrets: { password: 'team-pw-2' } });
    const hist = await api(as(K_ADMIN), 'GET', `/api/gmails/${g.id}/history`);
    assert.equal(hist.status, 200);
    assert.deepEqual(hist.json.history.map((x) => x.old.password).sort(), ['seller-pw', 'team-pw-1']);
    assert.ok(tables.cv_activity.some((a) => a.action === 'gmail_history_view'));
    assert.ok(tables.cv_activity.filter((a) => a.action === 'gmail_edit').every((a) => !/team-pw|seller-pw/.test(a.detail)));
    // no change -> no history row
    await api(h, 'PATCH', `/api/gmails/${g.id}`, { secrets: { password: 'team-pw-2' } });
    assert.equal(tables.cv_gmail_history.length, 2);
  });

  test('secured = password + 2FA + codes changed; reverting to the seller value un-secures', async () => {
    const h = as(K_TEAM);
    let r = await api(h, 'PATCH', `/api/gmails/${g.id}`, { secrets: { password: 'mine', totp_secret: TOTP2 } });
    assert.equal(r.json.gmail.secured, false);
    assert.deepEqual(r.json.gmail.security, { password: true, twofa: true, codes: false, recovery: false });
    let alerts = await api(h, 'GET', '/api/alerts');
    const un = alerts.json.alerts.find((a) => a.kind === 'gmail_unsecured');
    assert.ok(un, 'unsecured alert after 48 h');
    assert.match(un.message, /3 days after assign: password ✓ · 2FA ✓ · codes ✗/);
    // 2026-12-09: admin sees ONE grouped row; the team keeps one per Gmail.
    tables.cv_gmails.push(gmailRow({ status: 'in_use', team_id: TEAM_A, assigned_at: iso(80 * HOUR) }), gmailRow({ status: 'kept', team_id: TEAM_A, assigned_at: iso(90 * HOUR) }));
    const adm = (await api(as(K_ADMIN), 'GET', '/api/alerts')).json.alerts.filter((a) => a.kind === 'gmail_unsecured');
    assert.equal(adm.length, 1);
    assert.equal(adm[0].count, 3);
    assert.equal(adm[0].virtual, true);
    assert.match(adm[0].message, /^3 Gmails not secured 48\+ h after assign$/);
    const mine = (await api(h, 'GET', '/api/alerts')).json.alerts.filter((a) => a.kind === 'gmail_unsecured');
    assert.equal(mine.length, 3);
    assert.ok(mine.every((a) => a.gmail_id));
    tables.cv_gmails.splice(-2);
    r = await api(h, 'PATCH', `/api/gmails/${g.id}`, { secrets: { backup_codes: '5555 6666\n7777 8888' } });
    assert.equal(r.json.gmail.secured, true);
    assert.ok(gm(g.id).secured_at);
    assert.ok(tables.cv_activity.some((a) => a.action === 'gmail_secured' && a.key_id === K_TEAM));
    alerts = await api(h, 'GET', '/api/alerts');
    assert.ok(!alerts.json.alerts.some((a) => a.kind === 'gmail_unsecured'));
    assert.equal((await api(h, 'GET', '/api/gmails')).json.counts.unsecured, 0);
    r = await api(h, 'PATCH', `/api/gmails/${g.id}`, { secrets: { password: 'seller-pw' } });
    assert.equal(r.json.gmail.secured, false);
    assert.equal(gm(g.id).secured_at, null);
    assert.equal(gm(g.id).pw_changed, false);
  });

  test('no seller 2FA/codes: flag turns true once the team adds its own', () => {
    const orig = G.secretFingerprints({ password: 'p', totp_secret: '', backup_codes: [] });
    assert.deepEqual(G.securityFlags(orig, { password: 'p', totp_secret: '', backup_codes: [] }), {
      pw_changed: false,
      totp_changed: false,
      codes_changed: false,
      recovery_changed: false,
    });
    const f = G.securityFlags(orig, { password: 'p2', totp_secret: TOTP, backup_codes: [{ code: '12345678' }] });
    assert.equal(f.pw_changed && f.totp_changed && f.codes_changed, true);
  });
});

/* ---------- channel <-> gmail link ---------- */

describe('channel <-> gmail link', () => {
  let g, gB, gFree;
  beforeEach(() => {
    seed();
    g = gmailRow({ status: 'assigned', team_id: TEAM_A, assigned_at: iso() });
    gB = gmailRow({ status: 'assigned', team_id: TEAM_B, assigned_at: iso() });
    gFree = gmailRow();
    tables.cv_gmails.push(g, gB, gFree);
    tables.cv_channels.push(
      { id: CH_A, team_id: TEAM_A, title: 'A chan', status: 'active', secrets: null, gmail_id: null },
      { id: CH_A2, team_id: TEAM_A, title: 'A full', status: 'active', secrets: encrypt({ gmail: 'own@x.com', password: 'own-pw' }), gmail_id: null },
    );
  });

  test('PATCH channel gmail_id: empty vault filled from Gmail; gmail in_use + used_at + channel_id', async () => {
    const h = as(K_TEAM);
    assert.equal((await api(h, 'PATCH', `/api/channels/${CH_A}`, { gmail_id: gB.id })).status, 400, "other team's gmail");
    assert.equal((await api(as(K_ADMIN), 'PATCH', `/api/channels/${CH_A}`, { gmail_id: gFree.id })).status, 409, 'free gmail');
    const r = await api(h, 'PATCH', `/api/channels/${CH_A}`, { gmail_id: g.id });
    assert.equal(r.status, 200);
    const ch = tables.cv_channels.find((c) => c.id === CH_A);
    assert.equal(ch.gmail_id, g.id);
    const vault = decrypt(ch.secrets);
    assert.equal(vault.gmail, g.email);
    assert.equal(vault.password, 'seller-pw');
    assert.equal(ch.has_2fa, true);
    assert.equal(gm(g.id).status, 'in_use');
    assert.equal(gm(g.id).channel_id, CH_A);
    assert.ok(gm(g.id).used_at);
    // the same Gmail cannot go on a second channel
    assert.equal((await api(h, 'PATCH', `/api/channels/${CH_A2}`, { gmail_id: g.id })).status, 409);
  });

  test('a channel with its own vault keeps it when linked', async () => {
    await api(as(K_TEAM), 'PATCH', `/api/channels/${CH_A2}`, { gmail_id: g.id });
    const ch = tables.cv_channels.find((c) => c.id === CH_A2);
    assert.equal(decrypt(ch.secrets).password, 'own-pw');
    assert.equal(gm(g.id).channel_id, CH_A2);
  });

  test('vault edit on a linked channel syncs the Gmail blob (history + secured flags)', async () => {
    const h = as(K_TEAM);
    await api(h, 'PATCH', `/api/channels/${CH_A}`, { gmail_id: g.id });
    const r = await api(h, 'PATCH', `/api/channels/${CH_A}`, {
      secrets: { password: 'new-pw', totp_secret: TOTP2, backup_codes: '9999 0000 1212 3434' },
    });
    assert.equal(r.status, 200);
    const row = gm(g.id);
    assert.equal(decrypt(row.secrets).password, 'new-pw');
    assert.equal(row.backup_left, 2);
    assert.ok(row.secured_at);
    assert.equal(tables.cv_gmail_history.length, 1);
    assert.equal(decrypt(tables.cv_gmail_history[0].old_secrets).password, 'seller-pw');
  });

  test('gmail PATCH channel_id links too; null unlinks (in_use -> assigned)', async () => {
    const h = as(K_TEAM);
    const r = await api(h, 'PATCH', `/api/gmails/${g.id}`, { channel_id: CH_A });
    assert.equal(r.status, 200);
    assert.equal(r.json.gmail.channel_id, CH_A);
    assert.equal(tables.cv_channels.find((c) => c.id === CH_A).gmail_id, g.id);
    const u = await api(h, 'PATCH', `/api/gmails/${g.id}`, { channel_id: null });
    assert.equal(u.json.gmail.channel_id, null);
    assert.equal(u.json.gmail.status, 'assigned');
    assert.equal(tables.cv_channels.find((c) => c.id === CH_A).gmail_id, null);
  });

  test('gmail PATCH channel_id changes an existing link (in_use and kept)', async () => {
    const h = as(K_TEAM);
    assert.equal((await api(h, 'PATCH', `/api/gmails/${g.id}`, { channel_id: CH_A })).status, 200);
    const r = await api(h, 'PATCH', `/api/gmails/${g.id}`, { channel_id: CH_A2 });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.gmail.channel_id, CH_A2);
    assert.equal(r.json.gmail.status, 'in_use');
    assert.equal(tables.cv_channels.find((c) => c.id === CH_A).gmail_id, null);
    assert.equal(tables.cv_channels.find((c) => c.id === CH_A2).gmail_id, g.id);
    gm(g.id).status = 'kept';
    const k = await api(h, 'PATCH', `/api/gmails/${g.id}`, { channel_id: CH_A });
    assert.equal(k.status, 200, JSON.stringify(k.json));
    assert.equal(k.json.gmail.status, 'kept');
    assert.equal(k.json.gmail.channel_id, CH_A);
    assert.equal(tables.cv_channels.find((c) => c.id === CH_A2).gmail_id, null);
  });
});

/* ---------- ranking + suggestions ---------- */

const vids = (n, views) => Array.from({ length: n }, (_, i) => ({ id: `v${i}`, views, published: iso(i * 86400e3) }));

describe('ranking + drop/keep suggestions', () => {
  test('rankScore: < 3 videos unranked; bigger channel ranks higher', () => {
    assert.equal(R.rankScore({ avgViews: 1e5, views28: 1e6, subs: 1e5, subsGained28: 10, videos: 2 }), null);
    // a tiny channel doubling (2 -> 4 subs) must not outrank a big steady one
    const tiny = R.rankScore({ avgViews: 30, views28: 60, subs: 4, subsGained28: 2, videos: 5 });
    const steady = R.rankScore({ avgViews: 5000, views28: 80000, subs: 3000, subsGained28: 150, videos: 20 });
    assert.ok(steady > tiny * 2, `steady ${steady} vs tiny ${tiny}`);
    const ranks = R.computeRanks([
      { id: 'small', subs: 50, views: 1000, videos: 12, recent: vids(12, 40) },
      { id: 'big', subs: 20000, views: 5e6, videos: 40, recent: vids(30, 50000) },
      { id: 'new', subs: 10, views: 10, videos: 1, recent: vids(1, 10) },
    ]);
    assert.equal(ranks.get('big').rank, 1);
    assert.equal(ranks.get('small').rank, 2);
    assert.equal(ranks.get('new').rank, null);
    assert.equal(ranks.get('big').bestViews, 50000);
    const s = ranks.get('big').rankScore;
    assert.ok(s > 0 && s <= 100);
  });

  test('gmailSuggestion: drop / keep / none / kept Gmail / disabled', () => {
    const drop = { videos: 12, subs: 34, recent: vids(12, 41).map((v, i) => ({ ...v, views: i === 0 ? 410 : 20 })), gmail_id: 'g' };
    const s = R.gmailSuggestion(drop, {});
    assert.equal(s.kind, 'gmail_drop_suggest');
    assert.equal(s.severity, 'warn');
    assert.equal(s.message, '12 videos, 34 subs, best video 410 views — drop this Gmail?');
    assert.match(R.gmailSuggestion({ ...drop, gmail_id: null }, {}).message, /drop this channel\?/);
    assert.equal(R.gmailSuggestion({ videos: 5, subs: 34, recent: vids(5, 10) }, {}), null, 'too few videos');
    assert.equal(R.gmailSuggestion({ videos: 20, subs: 1500, recent: vids(5, 10) }, {}).kind, 'gmail_keep_suggest');
    assert.equal(R.gmailSuggestion({ videos: 3, subs: 5, recent: vids(3, 12000) }, {}).kind, 'gmail_keep_suggest');
    assert.equal(R.gmailSuggestion(drop, {}, 'kept'), null);
    assert.equal(R.gmailSuggestion(drop, { enabled: false }), null);
  });

  test('recomputeAlerts stores the suggestion; marking the Gmail wasted clears it; "keep trying" snoozes', async () => {
    seed();
    const g = gmailRow({ status: 'in_use', team_id: TEAM_A, assigned_at: iso(), channel_id: CH_A });
    tables.cv_gmails.push(g);
    const ch = { id: CH_A, team_id: TEAM_A, title: 'Weak', status: 'active', videos: 12, subs: 34, recent: vids(12, 20), has_2fa: true, gmail_id: g.id };
    tables.cv_channels.push(ch);
    await recomputeAlerts(ch);
    let open = tables.cv_alerts.filter((a) => !a.handled_at && a.kind === 'gmail_drop_suggest');
    assert.equal(open.length, 1);
    const ov = await api(as(K_ADMIN), 'GET', '/api/overview');
    assert.equal(ov.json.suggestions.drop, 1);
    const w = await api(as(K_TEAM), 'POST', `/api/gmails/${g.id}/status`, { status: 'wasted', reason: 'No views (auto rule)' });
    assert.equal(w.status, 200);
    open = tables.cv_alerts.filter((a) => !a.handled_at && a.kind === 'gmail_drop_suggest');
    assert.equal(open.length, 0);
    await recomputeAlerts(ch);
    assert.equal(tables.cv_alerts.filter((a) => !a.handled_at && a.kind === 'gmail_drop_suggest').length, 0, 'wasted Gmail: no new suggestion');
    // Channel without a Gmail: dismiss = keep trying (handled by a person -> not re-added for 14 days)
    const ch2 = { ...ch, id: CH_A2, gmail_id: null };
    tables.cv_channels.push(ch2);
    await recomputeAlerts(ch2);
    const a2 = tables.cv_alerts.find((a) => a.channel_id === CH_A2 && a.kind === 'gmail_drop_suggest');
    assert.ok(a2);
    assert.equal((await api(as(K_TEAM), 'POST', `/api/alerts/${a2.id}/handle`)).status, 200);
    await recomputeAlerts(ch2);
    assert.equal(tables.cv_alerts.filter((a) => a.channel_id === CH_A2 && !a.handled_at && a.kind === 'gmail_drop_suggest').length, 0);
  });

  test('channels list has rank fields + sort=rank; overview topRanked; settings gmailRules', async () => {
    seed();
    tables.cv_channels.push(
      { id: CH_A, team_id: TEAM_A, title: 'small', status: 'active', subs: 50, views: 1000, videos: 12, recent: vids(12, 40) },
      { id: CH_A2, team_id: TEAM_A, title: 'big', status: 'active', subs: 20000, views: 5e6, videos: 40, recent: vids(30, 50000) },
    );
    const l = await api(as(K_TEAM), 'GET', '/api/channels?sort=rank');
    assert.deepEqual(l.json.channels.map((c) => [c.title, c.rank]), [['big', 1], ['small', 2]]);
    assert.equal(l.json.channels[0].bestViews, 50000);
    const ov = await api(as(K_ADMIN), 'GET', '/api/overview');
    assert.equal(ov.json.topRanked[0].title, 'big');
    const bad = await api(as(K_ADMIN), 'PUT', '/api/settings', { gmailRules: { minVideos: -1 } });
    assert.equal(bad.status, 400);
    const ok = await api(as(K_ADMIN), 'PUT', '/api/settings', { gmailRules: { minVideos: 8, secureWithinHours: 24, enabled: false } });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.gmailRules.minVideos, 8);
    assert.equal(ok.json.gmailRules.dropMaxSubs, 100);
    assert.equal(ok.json.gmailRules.enabled, false);
  });
});

test('pace28: full window = plain gain; short history scaled to 28 days; same-day = 0', () => {
  const now = Date.parse('2026-11-24T12:00:00Z');
  const rows = (pairs) => pairs.map(([day, views]) => ({ day, views }));
  assert.equal(R.pace28(rows([['2026-10-20', 100], ['2026-10-26', 400]]), 'views', 1100, now), 700);
  assert.equal(R.pace28(rows([['2026-11-17', 100]]), 'views', 800, now), Math.round((700 / 7.5) * 28));
  assert.equal(R.pace28(rows([['2026-11-23', 100]]), 'views', 160, now), Math.round((60 / 3) * 28)); // min 3 days
  assert.equal(R.pace28(rows([['2026-11-24', 100]]), 'views', 200, now), 0);
  assert.equal(R.pace28([], 'views', 200, now), 0);
});

test('archived channels: no rank, no drop/keep suggestion', () => {
  const ranks = R.computeRanks([
    { id: 'a', subs: 20000, views: 5e6, videos: 40, recent: vids(30, 50000), archived_at: iso() },
    { id: 'b', subs: 50, views: 1000, videos: 12, recent: vids(12, 40) },
  ]);
  assert.equal(ranks.get('a').rank, null);
  assert.equal(ranks.get('b').rank, 1);
  assert.equal(R.gmailSuggestion({ videos: 12, subs: 3, recent: vids(12, 5), archived_at: iso() }, {}), null);
});

/* ---------- re-import fills empty fields; Google Sheet reader ---------- */

describe('gmail import: fill existing', () => {
  beforeEach(() => seed());

  test('a Gmail already in the pool gets only its EMPTY fields; stored values never change; linked vault filled too', async () => {
    const g = gmailRow({ email: 'have@gmail.com', status: 'in_use', team_id: TEAM_A, channel_id: CH_A, blob: { backup_codes: [] }, backup_left: 0 });
    tables.cv_gmails.push(g);
    tables.cv_channels.push({ id: CH_A, title: 'Ch', team_id: TEAM_A, gmail_id: g.id, secrets: encrypt({ gmail: 'have@gmail.com', password: 'seller-pw', backup_codes: [] }), backup_left: 0 });
    const r = await api(as(K_ADMIN), 'POST', '/api/gmails/import', {
      rows: [{ email: 'HAVE@gmail.com', password: 'other-pw', totp_secret: TOTP2, backup_codes: ['5555 6666', '7777 8888'] }],
    });
    assert.equal(r.status, 200);
    assert.equal(r.json.created, 0);
    assert.deepEqual(r.json.filled, [{ email: 'have@gmail.com', fields: ['backup_codes'] }]);
    assert.deepEqual(r.json.skipped, []);
    const s = decrypt(gm(g.id).secrets);
    assert.equal(s.password, 'seller-pw', 'password kept');
    assert.equal(s.totp_secret, TOTP, '2FA kept');
    assert.equal(s.backup_codes.length, 2);
    assert.equal(gm(g.id).backup_left, 2);
    assert.equal(gm(g.id).codes_changed, false, 'filled codes count as the seller originals');
    assert.ok(tables.cv_gmail_history.some((h) => h.gmail_id === g.id));
    const v = decrypt(tables.cv_channels[0].secrets);
    assert.equal(v.backup_codes.length, 2, 'linked channel vault filled');
    assert.equal(v.password, 'seller-pw');
    // again: nothing empty left -> skipped
    const again = await api(as(K_ADMIN), 'POST', '/api/gmails/import', { rows: [{ email: 'have@gmail.com', backup_codes: ['9999 0000'] }] });
    assert.deepEqual(again.json.filled, []);
    assert.deepEqual(again.json.skipped, ['have@gmail.com']);
    assert.equal(decrypt(gm(g.id).secrets).backup_codes.length, 2);
    // opt-out keeps the old behaviour
    const off = await api(as(K_ADMIN), 'POST', '/api/gmails/import', { fill_existing: false, rows: [{ email: 'have@gmail.com', password: 'z' }] });
    assert.deepEqual(off.json.skipped, ['have@gmail.com']);
  });

  test('the Google Sheet reader is gone: no route, no reader token', async () => {
    const r = await api(as(K_ADMIN), 'POST', '/api/gmails/from-sheet', { url: 'https://docs.google.com/spreadsheets/d/AAAAAAAAAAAAAAAAAAAAAAAA/edit' });
    assert.equal(r.status, 404);
    assert.equal(G.readerToken, undefined);
    assert.equal(G.verifyReaderToken, undefined);
    assert.ok(!tables.cv_activity.some((a) => a.action === 'gmail_sheet_read'));
  });
});

/* ---------- audit 2026-12-09: retry / restore of a wasted Gmail drops its old channel link ---------- */

describe('gmail restore from wasted (audit 2026-12-09)', () => {
  beforeEach(() => seed());

  test('statusPatch: wasted -> assigned clears the channel link; other moves keep it', () => {
    const row = { status: 'wasted', team_id: TEAM_A, channel_id: CH_A, assigned_at: iso(90 * 86400e3), decided_at: iso(61 * 86400e3) };
    assert.equal(G.statusPatch(row, 'assigned', { retryDays: 60 }).channel_id, null);
    assert.equal(G.statusPatch({ ...row, status: 'assigned' }, 'in_use').channel_id, undefined);
  });

  test('team retry: archived old channel is unlinked both ways; a live channel blocks the restore', async () => {
    const g = gmailRow({ status: 'wasted', team_id: TEAM_A, channel_id: CH_A, assigned_at: iso(90 * 86400e3), decided_at: iso(61 * 86400e3) });
    tables.cv_gmails.push(g);
    tables.cv_channels.push({ id: CH_A, team_id: TEAM_A, title: 'old', status: 'banned', secrets: null, gmail_id: g.id, archived_at: iso() });
    const r = await api(as(K_TEAM), 'POST', `/api/gmails/${g.id}/status`, { status: 'assigned' });
    assert.equal(r.status, 200);
    assert.equal(gm(g.id).channel_id, null);
    assert.equal(tables.cv_channels.find((c) => c.id === CH_A).gmail_id, null);

    const g2 = gmailRow({ status: 'wasted', team_id: TEAM_A, channel_id: CH_A, assigned_at: iso(90 * 86400e3), decided_at: iso(61 * 86400e3) });
    tables.cv_gmails.push(g2);
    Object.assign(tables.cv_channels.find((c) => c.id === CH_A), { gmail_id: g2.id, archived_at: null });
    const no = await api(as(K_ADMIN), 'POST', `/api/gmails/${g2.id}/status`, { status: 'assigned' });
    assert.equal(no.status, 409);
    assert.equal(no.json.error, 'channel_still_linked');
    assert.equal(gm(g2.id).status, 'wasted');
    assert.equal(gm(g2.id).channel_id, CH_A, 'link kept');
    assert.equal((await api(as(K_ADMIN), 'POST', `/api/gmails/${g2.id}/status`, { status: 'in_use' })).status, 200);
    assert.equal(gm(g2.id).channel_id, CH_A);
  });
});
