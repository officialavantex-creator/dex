// 2026-12-09 data audit, areas "fresh" + "rank": null-safe baselines, UTC day, snapshot anchor, upload
// days, dead channels unranked, Teams without archived channels, refresh batch guards, cron entries.
import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { setTestEnv, mockDb, call } from './helpers.js';

setTestEnv();
const { db } = await import('../lib/db.js');
const auth = await import('../lib/auth.js');
const H = await import('../lib/handler.js');
const R = await import('../lib/rank.js');
const { handleRequest, invalidateSettings, deltaOver, growthPct, baseline, anchorNow, utcDay, uploadDays, refreshBatch, scopedRanks } = H;

const DAY = 86400000;
const TEAM_A = 'aaaaaaaa-0000-4000-8000-0000000000a1';
const K_ADMIN = 'dddddddd-0000-4000-8000-0000000000ad';
const K_TEAM = 'dddddddd-0000-4000-8000-0000000000a1';
const CH_A = 'cccccccc-0000-4000-8000-0000000000a1';
const CH_B = 'cccccccc-0000-4000-8000-0000000000a2';
const iso = (msAgo = 0) => new Date(Date.now() - msAgo).toISOString();
const sum = (m) => [...m.values()].reduce((a, b) => a + b, 0);

/* ---------- pure helpers ---------- */

test('null baseline row is skipped (gain, growth, rank pace)', () => {
  const now = Date.parse('2026-12-09T12:00:00Z');
  const rows = [
    { day: '2026-11-18', subs: null, views: null },
    { day: '2026-11-23', subs: 9, views: 100 },
    { day: '2026-12-09', subs: 397, views: 900 },
  ];
  assert.ok(R.pace28(rows, 'subs', 397, now) > 0);
  assert.equal(deltaOver(rows, 'views', 28, 900, now), 800);
  assert.equal(deltaOver(rows, 'subs', 28, 397, now), 388);
  assert.ok(growthPct(rows, 'subs', 28, 397, now) > 0);
  assert.equal(baseline(rows, 28, now, 'subs').day, '2026-11-23');
  assert.equal(baseline(rows, 28, now).day, '2026-11-18'); // without a field: the plain oldest row, as before
  // nothing but nulls -> 0, and a base of 0 is no percentage
  assert.equal(deltaOver([{ day: '2026-11-18', views: null }], 'views', 28, 900, now), 0);
  assert.equal(R.pace28([{ day: '2026-11-18', views: null }], 'views', 900, now), 0);
  assert.equal(growthPct([{ day: '2026-11-18', subs: 0 }, { day: '2026-12-09', subs: 88 }], 'subs', 28, 88, now), 0);
});

test('utcDay: the day changes at midnight UTC, wherever the server or the viewer is', () => {
  assert.equal(utcDay(0, Date.parse('2026-12-09T23:59:00Z')), '2026-12-09');
  assert.equal(utcDay(0, Date.parse('2026-12-10T00:00:00Z')), '2026-12-10');
  assert.equal(utcDay(0, Date.parse('2026-12-09T19:30:00Z')), '2026-12-09');
  assert.equal(utcDay(DAY, Date.parse('2026-12-10T00:30:00Z')), '2026-12-09');
});

test('anchorNow: before the first refresh of the day the window ends with yesterday, one day at most', () => {
  const rows = [{ day: '2026-12-08', views: 1000 }, { day: '2026-12-09', views: 1840 }];
  const map = new Map([['x', rows], ['dead', [{ day: '2026-11-20', views: 5 }]]]);
  const early = Date.parse('2026-12-10T00:30:00Z'); // just after midnight UTC, the cron has not run yet
  assert.equal(deltaOver(rows, 'views', 1, 1840, early), 0); // the old wall-clock window
  assert.equal(deltaOver(rows, 'views', 1, 1840, anchorNow(map, early)), 840);
  const after = Date.parse('2026-12-09T12:00:00Z');
  assert.equal(anchorNow(map, after), after); // today's snapshot exists -> the real clock
  // cron down for two days: the numbers decay instead of freezing
  assert.equal(deltaOver(rows, 'views', 1, 1840, anchorNow(map, Date.parse('2026-12-12T00:30:00Z'))), 0);
  assert.equal(anchorNow(new Map(), early), early);
  // a full week before the cron
  const wk = ['12-01', '12-02', '12-03', '12-04', '12-05', '12-06', '12-07', '12-08'].map((d, i) => ({ day: '2026-' + d, views: i * 100 }));
  const e2 = Date.parse('2026-12-09T01:00:00Z');
  assert.equal(deltaOver(wk, 'views', 7, 700, anchorNow(new Map([['x', wk]]), e2)), 700);
});

test('uploadDays: an upload just before the snapshot is counted once', () => {
  const rows = [{ day: '2026-12-08', videos: 108 }, { day: '2026-12-09', videos: 109 }];
  const m = uploadDays({ recent: [{ published: '2026-12-09T01:42:00.000Z' }] }, rows);
  assert.equal(sum(m), 1);
  assert.equal(m.get('2026-12-09'), 1); // the later row's day: its snapshot is the first one that saw the video
  assert.equal(m.get('2026-12-08'), undefined);
  // the last pair has no usable count -> the recent list still counts that video (once)
  const bad = uploadDays({ recent: [{ published: '2026-12-09T01:00:00Z' }] }, [{ day: '2026-12-08', videos: 108 }, { day: '2026-12-09', videos: null }]);
  assert.equal(sum(bad), 1);
  assert.equal(bad.get('2026-12-09'), 1);
});

test('uploadDays: a snapshot pair credits the later day; a gap is shaped by the recent list; UTC day for the list', () => {
  const m = uploadDays({ recent: [] }, [{ day: '2027-01-10', videos: 107 }, { day: '2027-01-11', videos: 109 }]);
  assert.equal(m.get('2027-01-11'), 2);
  assert.equal(m.get('2027-01-10'), undefined);
  const old = uploadDays({ recent: [] }, [{ day: '2026-11-19', videos: 40 }, { day: '2026-11-20', videos: 52 }]);
  assert.equal(old.get('2026-11-20'), 12);
  assert.equal(old.get('2026-11-19'), undefined);
  // a missed day (rows two days apart): the exact total is kept and spread over the gap by the recent list
  const mix = uploadDays(
    { recent: [{ published: '2026-12-10T08:00:00Z' }, { published: '2026-12-10T09:00:00Z' }, { published: '2026-12-09T09:00:00Z' }] },
    [{ day: '2026-12-08', videos: 10 }, { day: '2026-12-10', videos: 13 }],
  );
  assert.deepEqual([mix.get('2026-12-09'), mix.get('2026-12-10')], [1, 2]);
  // 20:30 UTC is still the same UTC day, whatever the viewer's time zone
  const late = uploadDays({ recent: [{ published: '2026-11-01T20:30:00Z' }] }, []);
  assert.equal(late.get('2026-11-01'), 1);
  assert.equal(late.get('2026-11-02'), undefined);
});

test('banned / sold channels are unranked but keep their video numbers', () => {
  const ch = [
    { id: 'a', subs: 1000, views: 1, videos: 10, recent: [{ views: 5000 }], status: 'banned' },
    { id: 'b', subs: 10, views: 1, videos: 10, recent: [{ views: 50 }], status: 'active' },
    { id: 'c', subs: 10, views: 1, videos: 10, recent: [{ views: 500 }], status: 'sold' },
    { id: 'd', subs: 5, views: 1, videos: 10, recent: [{ views: 20 }], status: 'paused' },
  ];
  const r = R.computeRanks(ch);
  assert.equal(r.get('a').rank, null);
  assert.equal(r.get('c').rank, null);
  assert.equal(r.get('b').rank, 1);
  assert.equal(r.get('d').rank, 2); // paused stays ranked
  assert.equal(r.get('a').avgViews, 5000);
});

test('vercel.json: the refresh runs 4 times a day, each entry once a day at its own hour', () => {
  const crons = JSON.parse(fs.readFileSync(new URL('../vercel.json', import.meta.url), 'utf8')).crons.filter((c) => c.path === '/api/cron/refresh');
  assert.ok(crons.length >= 4);
  for (const c of crons) assert.match(c.schedule, /^\d+ \d+ \* \* \*$/);
  assert.equal(new Set(crons.map((c) => c.schedule.split(' ')[1])).size, crons.length);
  assert.ok(crons.some((c) => c.schedule === '0 18 * * *')); // the day's last (closing) snapshot
});

/* ---------- routes ---------- */

let tables;
function channel(over = {}) {
  return {
    id: crypto.randomUUID(),
    team_id: TEAM_A,
    url: 'https://www.youtube.com/@calm',
    handle: '@calm',
    title: 'Calm',
    status: 'active',
    subs: 10,
    views: 100,
    videos: 3,
    recent: [],
    secrets: null,
    gmail_id: null,
    archived_at: null,
    refreshed_at: iso(2 * DAY),
    last_upload_at: iso(DAY),
    created_at: iso(40 * DAY),
    ...over,
  };
}
function seed(channels) {
  auth.invalidateKey();
  auth.invalidateSession();
  invalidateSettings();
  tables = mockDb(db, {
    cv_settings: [{ k: 'alerts', v: { noUploadDays: 7 } }],
    cv_teams: [{ id: TEAM_A, name: 'A' }],
    cv_keys: [
      { id: K_ADMIN, name: 'Boss', role: 'admin', team_id: null, key_hash: 'h1', perms: {} },
      { id: K_TEAM, name: 'Ali', role: 'team', team_id: TEAM_A, key_hash: 'h2', perms: {} },
    ],
    cv_channels: channels,
    cv_gmails: [],
    cv_stats: [],
    cv_alerts: [],
    cv_sessions: [],
    cv_activity: [],
    cv_sheet_outbox: [],
  });
}
function as(keyId) {
  const sid = crypto.randomUUID();
  const exp = Math.floor(Date.now() / 1000) + 3600;
  tables.cv_sessions.push({ id: sid, key_id: keyId, expires_at: new Date(exp * 1000).toISOString(), revoked_at: null });
  return { cookie: `cv_s=${auth.signCookie(sid, exp)}` };
}
const api = (h, method, url, body) => call(handleRequest, { method, url, body, headers: h });
const stat = (channel_id, daysAgo, o) => ({ channel_id, day: utcDay(daysAgo * DAY), subs: null, views: null, videos: null, ...o });

describe('routes', () => {
  test('GET /api/teams leaves archived channels out', async () => {
    seed([channel({ id: CH_A, subs: 185 }), channel({ id: CH_B, subs: 20000, archived_at: iso(DAY) })]);
    const seen = [];
    const all = db.selectAll;
    db.selectAll = (name, q) => (seen.push([name, q]), all(name, q));
    const r = await api(as(K_ADMIN), 'GET', '/api/teams');
    assert.equal(r.json.teams[0].channels, 1);
    assert.equal(r.json.teams[0].subs, 185);
    assert.ok(seen.some(([n, q]) => n === 'cv_channels' && q.includes('archived_at=is.null')));
  });

  test('stats pages are loaded in a unique order (day, channel)', async () => {
    seed([channel({ id: CH_A })]);
    const seen = [];
    const all = db.selectAll;
    db.selectAll = (name, q) => (seen.push([name, q]), all(name, q));
    await scopedRanks(tables.cv_keys[0]);
    await scopedRanks(tables.cv_keys[1]);
    const qs = seen.filter(([n]) => n === 'cv_stats').map(([, q]) => q);
    assert.equal(qs.length, 2);
    for (const q of qs) assert.match(q, /order=day\.asc,channel_id\.asc/);
  });

  test('overview: real per-day pace, window length, month subs past a null baseline, refreshedAt', async () => {
    const newest = iso(2 * 3600e3);
    seed([
      channel({ id: CH_A, views: 2000, subs: 397, refreshed_at: newest }),
      channel({ id: CH_B, views: 9000, subs: 50, refreshed_at: iso(5 * 3600e3) }),
      channel({ title: 'Dead', status: 'banned', refreshed_at: iso(15 * DAY) }),
    ]);
    tables.cv_stats.push(
      stat(CH_A, 12, {}), // empty first row: used to zero the month's subs
      stat(CH_A, 10, { views: 1000, subs: 9 }),
      stat(CH_A, 0, { views: 2000, subs: 397 }),
      stat(CH_B, 20, { views: 5000, subs: 50 }),
      stat(CH_B, 0, { views: 9000, subs: 50 }),
    );
    const o = (await api(as(K_ADMIN), 'GET', '/api/overview')).json;
    assert.equal(o.views28, 5000);
    assert.equal(o.viewsPerDay, 300); // 1000 / 10 + 4000 / 20, not 5000 / 28 = 179
    assert.equal(o.windowDays, 20);
    assert.equal(o.subsDelta28, 388);
    assert.equal(o.refreshedAt.newest, newest);
    assert.equal(o.refreshedAt.oldest, tables.cv_channels[1].refreshed_at); // the banned one does not pin it
    assert.equal(o.heatmap[o.heatmap.length - 1].day, utcDay());
  });

  test('channel page: uploads in 28 days come from the video-count history, not the 6 videos sent', async () => {
    const recent = Array.from({ length: 30 }, (_, i) => ({ id: 'v' + i, views: 10, published: iso(i * DAY * 0.4) }));
    seed([channel({ id: CH_A, videos: 109, recent })]);
    for (let d = 12; d >= 0; d--) tables.cv_stats.push(stat(CH_A, d, { videos: d === 12 ? 91 : 109 - Math.floor(d * 1.5), views: 100, subs: 10 }));
    const r = (await api(as(K_ADMIN), 'GET', `/api/channels/${CH_A}`)).json;
    assert.equal(r.channel.uploads28, 18);
    assert.equal(r.channel.uploadsDays, 12);
    assert.equal(r.recent.length, 6);
  });
});

describe('refreshBatch guards', () => {
  const realFetch = globalThis.fetch;
  let hits;
  let status;
  beforeEach(() => {
    hits = [];
    status = 500;
    globalThis.fetch = async (u) => (hits.push(String(u)), new Response('x', { status }));
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
  });
  const ctx = { actor: 'cron' };

  test('a channel YouTube called gone 2 h ago is left alone; the candidate cap is 1000, not 300', async () => {
    seed([channel({ id: CH_A, url: 'https://www.youtube.com/@gone1' }), channel({ id: CH_B, url: 'https://www.youtube.com/@fine1' })]);
    tables.cv_activity.push(
      { id: 1, action: 'refresh_failed', channel_id: CH_A, detail: 'gone: YouTube returned 404', at: iso(2 * 3600e3) },
      { id: 2, action: 'refresh_failed', channel_id: CH_B, detail: 'YouTube returned 500', at: iso(2 * 3600e3) },
    );
    const seen = [];
    const sel = db.select;
    db.select = (name, q) => (seen.push([name, q]), sel(name, q));
    const r = await refreshBatch(ctx, { limit: 400, gapMs: 0 });
    assert.ok(hits.length > 0);
    assert.ok(!hits.some((u) => u.includes('gone1')));
    assert.ok(hits.some((u) => u.includes('fine1'))); // a plain failure is retried
    assert.equal(r.items.length, 1);
    assert.ok(seen.some(([n, q]) => n === 'cv_channels' && q.includes('limit=1000')));
  });

  test('three 429s in a row stop the batch early', async () => {
    status = 429;
    seed(Array.from({ length: 6 }, (_, i) => channel({ url: `https://www.youtube.com/@c${i}`, title: 'c' + i })));
    const r = await refreshBatch(ctx, { limit: 10, gapMs: 0 });
    assert.equal(r.limited, true);
    assert.equal(r.items.length, 3);
    assert.equal(r.failed, 3);
    // any other failure does not stop it
    status = 500;
    seed(Array.from({ length: 6 }, (_, i) => channel({ url: `https://www.youtube.com/@c${i}`, title: 'c' + i })));
    const r2 = await refreshBatch(ctx, { limit: 10, gapMs: 0 });
    assert.equal(r2.limited, undefined);
    assert.equal(r2.items.length, 6);
  });
});
