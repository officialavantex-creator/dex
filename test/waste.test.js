// 2026-12-10 waste: a team parks a channel it is not working on. Not archive: no 'delete'
// permission, own scope only, nothing deleted; the channel leaves lists, counts, ranks, alerts, cron and checks.
import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { setTestEnv, mockDb, call } from './helpers.js';

setTestEnv();
const { db } = await import('../lib/db.js');
const auth = await import('../lib/auth.js');
const { encrypt } = await import('../lib/crypto.js');
const { handleRequest, invalidateSettings, recomputeAlerts, refreshBatch, scopedRanks, reapplyAlertSettings } = await import('../lib/handler.js');
const CX = await import('../lib/channels-extra.js');
const RA = await import('../lib/review-auto.js');
const { computeRanks, gmailSuggestion } = await import('../lib/rank.js');

const TEAM_A = 'aaaaaaaa-0000-4000-8000-0000000000a1';
const TEAM_B = 'bbbbbbbb-0000-4000-8000-0000000000b2';
const K_ADMIN = 'dddddddd-0000-4000-8000-0000000000ad';
const K_A = 'dddddddd-0000-4000-8000-0000000000a1'; // team A, no permission at all
const K_B = 'dddddddd-0000-4000-8000-0000000000b1'; // team B, every permission
const CH1 = 'cccccccc-0000-4000-8000-0000000000a1';
const CH2 = 'cccccccc-0000-4000-8000-0000000000a2';
const CH_B = 'cccccccc-0000-4000-8000-0000000000b1';
const DAY = 86400e3;

let tables;

function channel(over = {}) {
  return {
    id: crypto.randomUUID(),
    team_id: TEAM_A,
    url: 'https://www.youtube.com/@x',
    yt_id: null,
    handle: '@x',
    title: 'X',
    niche: 'Crafts',
    status: 'active',
    subs: 10,
    views: 100,
    videos: 12,
    recent: [],
    notes: '',
    secrets: encrypt({ gmail: '', password: '', totp_secret: '', backup_codes: [] }),
    gmail_hint: null,
    has_2fa: false,
    backup_left: 0,
    archived_at: null,
    wasted_at: null,
    wasted_by: null,
    wasted_by_name: null,
    waste_reason: null,
    refreshed_at: null,
    created_by: K_ADMIN,
    created_at: new Date().toISOString(),
    ...over,
  };
}

function seed(extra = []) {
  auth.invalidateKey();
  auth.invalidateSession();
  invalidateSettings();
  tables = mockDb(db, {
    cv_settings: [{ k: 'security', v: { askKeyBeforeReveal: false } }],
    cv_teams: [
      { id: TEAM_A, name: 'Hamza' },
      { id: TEAM_B, name: 'Sana' },
    ],
    cv_keys: [
      { id: K_ADMIN, name: 'Boss', role: 'admin', team_id: null, key_hash: 'h1', perms: {} },
      { id: K_A, name: 'Hamza', role: 'team', team_id: TEAM_A, key_hash: 'h2', perms: {} },
      { id: K_B, name: 'Sana', role: 'team', team_id: TEAM_B, key_hash: 'h3', perms: { reveal: true, copy2fa: true, add: true, edit: true, delete: true } },
    ],
    cv_channels: [
      channel({ id: CH1, title: 'Paper Craft Studio', url: 'https://www.youtube.com/@papercraft', subs: 217 }),
      channel({ id: CH2, title: 'Chess Corner', url: 'https://www.youtube.com/@chesscorner', subs: 1240 }),
      channel({ id: CH_B, team_id: TEAM_B, title: 'Tiny Aquarium', url: 'https://www.youtube.com/@tinyaq', subs: 131 }),
      ...extra,
    ],
    cv_stats: [],
    cv_alerts: [{ id: crypto.randomUUID(), channel_id: CH1, kind: 'twofa_off', severity: 'danger', message: 'x', handled_at: null, created_at: new Date().toISOString() }],
    cv_sessions: [],
    cv_activity: [],
    cv_gmails: [],
  });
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
const openAlerts = (id) => tables.cv_alerts.filter((a) => a.channel_id === id && !a.handled_at);
const waste = (h, id, reason) => api(h, 'POST', `/api/channels/${id}/waste`, reason === undefined ? {} : { reason });
const unwaste = (h, id) => api(h, 'POST', `/api/channels/${id}/unwaste`, {});

// Seeded per describe, not at the top level: test/index.js loads every file into one run, where a root hook
// would reseed the db under the other files' tests.
describe('waste: who may do it', () => {
  beforeEach(() => seed());
  test('a team key without any permission wastes and brings back its own channel', async () => {
    const h = as(K_A);
    const r = await waste(h, CH1, '  niche not working  ');
    assert.equal(r.status, 200);
    assert.equal(r.json.channel.waste_reason, 'niche not working');
    assert.equal(r.json.channel.wasted_by_name, 'Hamza');
    assert.equal(ch(CH1).wasted_by, K_A);
    assert.ok(ch(CH1).wasted_at);
    assert.equal(ch(CH1).archived_at, null); // waste is not archive
    const back = await unwaste(h, CH1);
    assert.equal(back.status, 200);
    assert.equal(ch(CH1).wasted_at, null);
    assert.equal(ch(CH1).wasted_by_name, null);
    assert.equal(ch(CH1).waste_reason, null);
  });

  test("a team key cannot waste or bring back another team's channel (404, nothing written)", async () => {
    assert.equal((await waste(as(K_A), CH_B)).status, 404);
    assert.equal(ch(CH_B).wasted_at, null);
    await waste(as(K_B), CH_B);
    assert.equal((await unwaste(as(K_A), CH_B)).status, 404);
    assert.ok(ch(CH_B).wasted_at);
    assert.equal(acts('waste').length, 1);
    assert.equal(acts('unwaste').length, 0);
  });

  test('admin may waste and bring back any channel; signed out = 401', async () => {
    assert.equal((await waste({}, CH1)).status, 401);
    assert.equal((await waste(as(K_ADMIN), CH_B)).status, 200);
    assert.equal((await unwaste(as(K_ADMIN), CH_B)).status, 200);
  });
});

describe('waste: state', () => {
  beforeEach(() => seed());
  test('409 when already wasted, not wasted, or archived', async () => {
    const h = as(K_A);
    assert.equal((await unwaste(h, CH1)).json.error, 'not_wasted');
    await waste(h, CH1);
    const again = await waste(h, CH1);
    assert.equal(again.status, 409);
    assert.equal(again.json.error, 'already_wasted');
    ch(CH2).archived_at = new Date().toISOString();
    const arch = await waste(h, CH2);
    assert.equal(arch.status, 409);
    assert.equal(arch.json.error, 'archived');
    ch(CH1).archived_at = new Date().toISOString();
    assert.equal((await unwaste(h, CH1)).json.error, 'archived');
    assert.equal((await waste(h, 'not-a-uuid')).status, 404);
  });

  test('reason is optional and cut at 200 characters', async () => {
    const h = as(K_A);
    await waste(h, CH1, 'x'.repeat(500));
    assert.equal(ch(CH1).waste_reason.length, CX.WASTE_REASON_MAX);
    await waste(h, CH2);
    assert.equal(ch(CH2).waste_reason, null);
  });

  test('activity rows: waste and unwaste, with the reason and the channel', async () => {
    const h = as(K_A);
    await waste(h, CH1, 'no time this month');
    await unwaste(h, CH1);
    const [w] = acts('waste');
    assert.equal(w.channel_id, CH1);
    assert.equal(w.detail, 'no time this month');
    assert.equal(w.key_id, K_A);
    const [u] = acts('unwaste');
    assert.equal(u.channel_id, CH1);
    assert.equal(u.detail, 'no time this month');
  });
});

describe('waste: the channel drops out everywhere', () => {
  beforeEach(() => seed());
  test('channel list, tab counts and the Waste tab', async () => {
    const h = as(K_A);
    await waste(h, CH1, 'niche not working');
    const list = await api(h, 'GET', '/api/channels');
    assert.deepEqual(list.json.channels.map((c) => c.id), [CH2]);
    assert.equal(list.json.activeCount, 1);
    assert.equal(list.json.wasteCount, 1);
    const w = await api(h, 'GET', '/api/channels?waste=1');
    assert.deepEqual(w.json.channels.map((c) => c.id), [CH1]);
    assert.equal(w.json.channels[0].wasted_by_name, 'Hamza');
    assert.equal(w.json.channels[0].waste_reason, 'niche not working');
    assert.ok(w.json.channels[0].wasted_at);
    assert.equal(w.json.channels[0].secrets, undefined);
    assert.equal(w.json.activeCount, 1);
    assert.equal(w.json.wasteCount, 1);
    // scope: team B sees none of it, admin sees it; an archived channel is not in the Waste tab
    assert.equal((await api(as(K_B), 'GET', '/api/channels?waste=1')).json.channels.length, 0);
    assert.equal((await api(as(K_ADMIN), 'GET', '/api/channels?waste=1')).json.channels.length, 1);
    ch(CH1).archived_at = new Date().toISOString();
    assert.equal((await api(h, 'GET', '/api/channels?waste=1')).json.channels.length, 0);
    assert.equal((await api(as(K_ADMIN), 'GET', '/api/channels?archived=1')).json.channels.length, 1);
  });

  test('the channel page still opens for people in scope', async () => {
    await waste(as(K_A), CH1, 'later');
    const r = await api(as(K_A), 'GET', `/api/channels/${CH1}`);
    assert.equal(r.status, 200);
    assert.equal(r.json.channel.waste_reason, 'later');
    assert.equal(r.json.channel.rank, null);
    assert.ok(r.json.vault);
    assert.equal((await api(as(K_B), 'GET', `/api/channels/${CH1}`)).status, 404);
  });

  test('overview counts, team totals and ranks', async () => {
    const admin = as(K_ADMIN);
    const before = (await api(admin, 'GET', '/api/overview')).json;
    assert.equal(before.channels, 3);
    assert.equal(before.subs, 217 + 1240 + 131);
    await waste(as(K_A), CH1);
    const o = (await api(admin, 'GET', '/api/overview')).json;
    assert.equal(o.channels, 2);
    assert.equal(o.subs, 1240 + 131);
    assert.equal(o.teams.find((t) => t.id === TEAM_A).channels, 1);
    assert.ok(!o.topRanked.some((c) => c.id === CH1));
    assert.ok(!o.topGrowing.some((c) => c.id === CH1));
    assert.equal(o.mon.ready, 1); // Chess Corner (1,240 subscribers); nothing from the waste
    const teams = (await api(admin, 'GET', '/api/teams')).json.teams;
    assert.equal(teams.find((t) => t.id === TEAM_A).channels, 1);
    assert.equal(teams.find((t) => t.id === TEAM_A).subs, 1240);
    const ranks = await scopedRanks({ role: 'admin' });
    assert.equal(ranks.has(CH1), false);
    assert.ok(ranks.get(CH2).rank);
    // pure helpers agree when they are handed a wasted row
    assert.equal(computeRanks([{ ...ch(CH1), wasted_at: null }]).get(CH1).rank, 1);
    assert.equal(computeRanks([ch(CH1)]).get(CH1).rank, null);
    assert.equal(gmailSuggestion({ ...ch(CH1), videos: 50 }, { enabled: true }), null);
    const ins = (await api(admin, 'GET', '/api/insights')).json;
    assert.equal(ins.statusCounts.active, 2);
  });

  test('admin overview says who moved how many this week; team keys get no such row', async () => {
    await waste(as(K_A), CH1);
    await waste(as(K_A), CH2);
    await waste(as(K_B), CH_B);
    ch(CH_B).wasted_at = new Date(Date.now() - 9 * DAY).toISOString(); // older than a week
    const o = (await api(as(K_ADMIN), 'GET', '/api/overview')).json;
    assert.deepEqual(o.waste, { week: 2, teams: [{ id: TEAM_A, name: 'Hamza', count: 2 }] });
    assert.equal((await api(as(K_A), 'GET', '/api/overview')).json.waste, undefined);
  });

  test('alerts: open ones are closed, none is created while wasted, the Alerts page shows none', async () => {
    assert.equal(openAlerts(CH1).length, 1);
    await waste(as(K_A), CH1);
    assert.equal(openAlerts(CH1).length, 0);
    assert.equal(await recomputeAlerts(ch(CH1)), null);
    await reapplyAlertSettings(undefined);
    assert.equal(openAlerts(CH1).length, 0);
    assert.ok(openAlerts(CH2).length > 0); // the live channel (no 2FA) does get its alert
    // a stray open alert of a wasted channel never reaches the Alerts page or the overview count
    tables.cv_alerts.push({ id: crypto.randomUUID(), channel_id: CH1, kind: 'strike', severity: 'danger', message: 'x', handled_at: null, created_at: new Date().toISOString() });
    const al = (await api(as(K_A), 'GET', '/api/alerts')).json.alerts;
    assert.ok(!al.some((a) => a.channel_id === CH1));
    assert.ok(al.some((a) => a.channel_id === CH2));
  });

  test('review: not watched, not in the queue', async () => {
    const big = { ...ch(CH2) };
    assert.equal(RA.isWatched(big), true);
    assert.equal(RA.isWatched({ ...big, wasted_at: new Date().toISOString() }), false);
    const q = RA.queueOrder([big, { ...big, id: CH1, wasted_at: new Date().toISOString() }], []);
    assert.deepEqual(q.map((x) => x.c.id), [CH2]);
    assert.equal(RA.needsFixing([{ ...big, wasted_at: 'x' }], [{ status: 'done', channel_id: CH2, level: 'High', created_at: new Date().toISOString() }]).length, 0);
  });

  test('monetization selection: celebrate list and "ready" count skip the waste', async () => {
    const now = new Date().toISOString();
    const M1 = crypto.randomUUID();
    const M2 = crypto.randomUUID();
    seed([
      channel({ id: M1, title: 'Live win', status: 'monetized', subs: 5000, mon_state: 'on', mon_auto_at: now }),
      channel({ id: M2, title: 'Parked win', status: 'monetized', subs: 5000, mon_state: 'on', mon_auto_at: now, wasted_at: now }),
    ]);
    const seen = [];
    const sel = db.select;
    db.select = (name, q) => (seen.push([name, q]), sel(name, q));
    const r = await api(as(K_ADMIN), 'GET', '/api/celebrate');
    assert.equal(r.status, 200);
    assert.ok(!r.json.channels.some((c) => c.id === M2));
    assert.ok(seen.some(([n, q]) => n === 'cv_channels' && q.includes('mon_auto_at=gte.') && q.includes('wasted_at=is.null')));
    const o = (await api(as(K_ADMIN), 'GET', '/api/overview')).json;
    assert.equal(o.mon.week, 1);
    assert.equal(o.monetized, 1);
  });
});

describe('waste: cron refresh', () => {
  beforeEach(() => seed());
  const realFetch = globalThis.fetch;
  let hits;
  beforeEach(() => {
    hits = [];
    globalThis.fetch = async (u) => (hits.push(String(u)), new Response('x', { status: 500 }));
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  test('wasted channels are not in the nightly batch; back in it after "Bring back"', async () => {
    await waste(as(K_A), CH1);
    const r = await refreshBatch({ actor: 'cron' }, { limit: 400, gapMs: 0, nexlev: false });
    assert.ok(hits.some((u) => u.includes('chesscorner')));
    assert.ok(!hits.some((u) => u.includes('papercraft')));
    assert.ok(!r.items.some((i) => i.id === CH1));
    assert.equal(r.items.length, 2);
    await unwaste(as(K_A), CH1);
    tables.cv_activity.length = 0; // forget the failures above (a failed channel waits 20 h)
    hits.length = 0;
    await refreshBatch({ actor: 'cron' }, { limit: 400, gapMs: 0, nexlev: false });
    assert.ok(hits.some((u) => u.includes('papercraft')));
  });
});

describe('waste: bring back restores', () => {
  beforeEach(() => seed());
  test('back in the list, counts, ranks; alerts are computed again', async () => {
    const h = as(K_A);
    await waste(h, CH1);
    assert.equal(openAlerts(CH1).length, 0);
    await unwaste(h, CH1);
    const list = (await api(h, 'GET', '/api/channels')).json;
    assert.deepEqual(list.channels.map((c) => c.id).sort(), [CH1, CH2].sort());
    assert.equal(list.wasteCount, 0);
    assert.equal(list.activeCount, 2);
    assert.ok(openAlerts(CH1).some((a) => a.kind === 'twofa_off'));
    assert.ok((await scopedRanks({ role: 'team', team_id: TEAM_A })).get(CH1).rank);
    assert.equal((await api(as(K_ADMIN), 'GET', '/api/overview')).json.channels, 3);
  });
});

describe('waste: filters', () => {
  test('archivedFilter: live excludes waste, the Waste tab excludes archived', () => {
    assert.equal(CX.archivedFilter(false), 'archived_at=is.null&wasted_at=is.null');
    assert.equal(CX.archivedFilter(true), 'archived_at=not.is.null');
    assert.equal(CX.archivedFilter('waste'), 'archived_at=is.null&wasted_at=not.is.null');
  });
});
