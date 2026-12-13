// 2026-12-09 data audit, area "mod-people": 2FA auto-renew cap, Activity chips, backup table list, palette, review, demo routes.
// The public/js files are plain browser IIFEs; they are loaded here in a vm with a stubbed window (no DOM harness).
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const { BACKUP_TABLES, BACKUP_EXCLUDED, GLOBAL_BACKUP_TABLES, ALL_TABLES } = await import('../lib/backup.js');
const { GLOBAL_TABLES } = await import('../lib/tenant.js');

/** Load public/js files into one fake browser. `search` = location.search (use '?mock=admin' for the demo backend). */
function browser(files, { search = '', CV = {} } = {}) {
  const noop = () => {};
  const node = () => ({ setAttribute: noop, appendChild: noop, addEventListener: noop, classList: { add: noop, remove: noop, toggle: noop }, style: {} });
  const store = new Map();
  const window = { CV, addEventListener: noop, removeEventListener: noop };
  const sandbox = {
    window, console, URL, URLSearchParams, setTimeout, clearTimeout, setInterval, clearInterval, Promise, Date, Math, JSON,
    document: { hidden: false, addEventListener: noop, removeEventListener: noop, querySelector: () => null, querySelectorAll: () => [], createElement: node, head: node(), body: node() },
    location: { search, hash: '', hostname: 'localhost', origin: 'http://localhost', pathname: '/', href: 'http://localhost/' + search },
    history: { replaceState: noop },
    sessionStorage: { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) },
    navigator: { platform: 'Win32', userAgent: 'node' },
  };
  sandbox.localStorage = sandbox.sessionStorage;
  Object.assign(window, { document: sandbox.document, location: sandbox.location, navigator: sandbox.navigator });
  vm.createContext(sandbox);
  for (const f of files) vm.runInContext(fs.readFileSync(path.join(ROOT, 'public', 'js', f), 'utf8'), sandbox, { filename: f });
  return window.CV;
}

describe('2FA code widget', () => {
  test('an expired code renews by itself only in a visible tab and at most 4 times', () => {
    const { totpShouldRenew } = browser(['ui.js']).ui;
    assert.equal(totpShouldRenew({ hidden: false, autoRenewals: 0 }), true);
    assert.equal(totpShouldRenew({ hidden: false, autoRenewals: 3 }), true);
    assert.equal(totpShouldRenew({ hidden: true, autoRenewals: 0 }), false);
    assert.equal(totpShouldRenew({ hidden: false, autoRenewals: 4 }), false);
    assert.equal(totpShouldRenew({ hidden: false, autoRenewals: 1, max: 1 }), false);
  });
  test('both widgets ask the helper before renewing', () => {
    for (const f of ['ui.js', 'pages/channel.js']) {
      const src = fs.readFileSync(path.join(ROOT, 'public', 'js', f), 'utf8');
      assert.match(src, /totpShouldRenew\(\{ hidden: document\.hidden/, f);
      assert.match(src, /visibilitychange/, f);
    }
  });
});

describe('Activity chips', () => {
  const { GROUPS, groupOf, serverFilter } = browser(['pages/activity.js']).pages.activity._test;
  test('2FA views, Gmail-pool rows and deletes belong to a chip', () => {
    assert.equal(groupOf('view_2fa').key, 'reveals');
    assert.equal(groupOf('reveal_password').key, 'reveals');
    assert.equal(groupOf('gmail_reveal_password').key, 'reveals');
    assert.equal(groupOf('view_gmail_2fa').key, 'reveals');
    assert.equal(groupOf('copy_totp').key, 'copies');
    assert.equal(groupOf('gmail_copy_totp').key, 'copies');
    for (const a of ['delete', 'gmail_delete', 'gmail_bulk_delete']) assert.equal(groupOf(a).key, 'deletes', a);
  });
  test('a lone chip never uses the narrow action prefix', () => {
    for (const k of ['reveals', 'copies', 'deletes']) assert.deepEqual({ ...serverFilter(new Set([k])) }, { action: '', group: k });
    assert.deepEqual({ ...serverFilter(new Set(['keys'])) }, { action: 'key', group: '' });
    assert.deepEqual({ ...serverFilter(new Set(['reveals', 'copies'])) }, { action: '', group: '' });
    assert.deepEqual({ ...serverFilter(new Set(GROUPS.map((g) => g.key))) }, { action: '', group: '' });
  });
});

describe('full backup', () => {
  test('every cv_ table the code touches is backed up or excluded on purpose', () => {
    const used = new Set();
    for (const f of fs.readdirSync(path.join(ROOT, 'lib'), { recursive: true }).map(String).filter((n) => n.endsWith('.js'))) {
      const src = fs.readFileSync(path.join(ROOT, 'lib', f), 'utf8');
      for (const m of src.matchAll(/db\.(?:select|selectAll|one|count|insert|update|upsert|delete|remove)\w*\(\s*['`](cv_[a-z_]+)['`]/g)) used.add(m[1]);
    }
    assert.ok(used.size >= 20, 'table scan found ' + used.size);
    for (const t of used) assert.ok(BACKUP_TABLES.includes(t) || GLOBAL_BACKUP_TABLES.includes(t) || BACKUP_EXCLUDED.includes(t), t + ' is in neither backup list');
    for (const t of GLOBAL_BACKUP_TABLES) assert.ok(GLOBAL_TABLES.has(t) && !BACKUP_TABLES.includes(t), t + ' is a global table: only the full backup (system mode) has it');
    assert.ok(GLOBAL_BACKUP_TABLES.includes('cv_orgs'), 'a full backup without the workspaces cannot be restored');
    for (const t of BACKUP_TABLES) assert.ok(!BACKUP_EXCLUDED.includes(t), t + ' is in both lists');
    assert.equal(new Set(ALL_TABLES).size, ALL_TABLES.length);
    for (const t of ['cv_competitors', 'cv_research', 'cv_reviews']) assert.ok(BACKUP_TABLES.includes(t), t);
    for (const t of ALL_TABLES) assert.ok(!/money|sheet/.test(t), t + ' belongs to a removed module'); // the assistant's two tables are new, not the removed chat
    for (const t of ['cv_sessions', 'cv_nexlev_pending', 'cv_nexlev_clients']) assert.ok(BACKUP_EXCLUDED.includes(t), t);
  });
});

describe('command palette', () => {
  const load = (admin) => browser(['palette.js'], { CV: { isAdmin: () => admin, ui: { h() {}, icon() {} }, api: {} } }).palette._test;
  test('pages match the rail: Gmails, Research, Review for all; People & keys and Finances for admin', () => {
    const admin = load(true).pages();
    const adminPages = admin.map((p) => p[0]);
    for (const l of ['Gmails', 'Research', 'Review', 'People & keys', 'Finances']) assert.ok(adminPages.includes(l), l);
    // Finances is the per-workspace money book (/api/finance, admin only), listed once, as the rail lists it
    assert.equal(JSON.stringify(admin.filter((p) => p[0] === 'Finances')), JSON.stringify([['Finances', '#/finance', 'wallet']]));
    assert.ok(!admin.some((p) => p[1] === '#/money'), 'the removed owner-only money page stays out');
    const teamPages = load(false).pages().map((p) => p[0]);
    for (const l of ['Gmails', 'Research', 'Review']) assert.ok(teamPages.includes(l), l);
    for (const l of ['People & keys', 'Teams', 'Activity', 'Finances', 'Settings']) assert.ok(!teamPages.includes(l), l);
  });
  test('a full Gmail address goes to the server search and its hit is merged', () => {
    const { needsServer, mergeHits } = load(true);
    assert.equal(needsServer('abcdefgh@gmail.com', 3), true);
    assert.equal(needsServer('zzzz', 0), true);
    assert.equal(needsServer('zz', 0), false);
    assert.equal(needsServer('river', 2), false);
    const out = mergeHits([{ id: 1 }], [{ id: 1 }, { id: 2 }, { id: 3 }], 2);
    assert.deepEqual(out.map((c) => c.id), [1, 2]);
  });
});

describe('review page', () => {
  test('the reason a video could not be watched is kept', () => {
    const { watchOutcome } = browser(['pages/review.js']).pages.review._test;
    assert.deepEqual({ ...watchOutcome({ ok: true }) }, { state: 'done', reason: '', billing: false });
    const b = watchOutcome({ ok: false, error: 'Gemini credits are used up. Top up the Gemini account, then run the review again.' });
    assert.equal(b.state, 'failed');
    assert.match(b.reason, /credits are used up/);
    assert.equal(b.billing, true);
    const t = watchOutcome(null, new Error('timeout'));
    assert.deepEqual({ ...t }, { state: 'failed', reason: 'timeout', billing: false });
  });
});

describe('demo (mock) backend', () => {
  test('routes the real server has answer something other than "No mock for"', async () => {
    const api = browser(['api.js'], { search: '?mock=admin' }).api;
    assert.equal(api.mock, true);
    // the downloads are a POST with the account password, like the real server (lib/handler.js exportGate)
    assert.ok((await api.post('/api/export', { password: 'a demo password' })).tables);
    assert.ok(await api.get('/api/export').then(() => false, () => true), 'a GET carries no password and is refused');
    for (const [m, p] of [['post', '/api/research/competitors/c1/refresh'], ['del', '/api/review/r1'], ['del', '/api/nexlev/accounts/a1']]) {
      const e = await api[m](p, {}).then(() => null, (x) => x);
      assert.ok(e && e.status !== 404, p);
      assert.ok(!/No mock for/.test(e.message), p);
    }
    const act = await api.get('/api/activity', { group: 'reveals', limit: 200 });
    assert.ok(act.items.every((x) => /^(gmail_)?reveal_|^view_(gmail_)?2fa$/.test(x.action)));
  });
});
