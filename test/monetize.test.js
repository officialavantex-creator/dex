// 2026-12-10 automatic monetization check: verdict rules, state machine, alert, celebration scope, cron budget guard.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { setTestEnv, mockDb, call } from './helpers.js';

setTestEnv();
const { db } = await import('../lib/db.js');
const auth = await import('../lib/auth.js');
const H = await import('../lib/handler.js');
const M = await import('../lib/monetize.js');
const { computeAlerts } = await import('../lib/alerts.js');
const { handleRequest, invalidateSettings, recomputeAlerts, monAllowed, MON_BUDGET_SHARE, SNOOZE_KINDS } = H;

const DAY = 86400000;
const TEAM_A = 'aaaaaaaa-0000-4000-8000-0000000000a1';
const TEAM_B = 'aaaaaaaa-0000-4000-8000-0000000000b1';
const K_ADMIN = 'dddddddd-0000-4000-8000-0000000000ad';
const K_A = 'dddddddd-0000-4000-8000-0000000000a1';
const K_B = 'dddddddd-0000-4000-8000-0000000000b1';
const CH_A = 'cccccccc-0000-4000-8000-0000000000a1';
const CH_B = 'cccccccc-0000-4000-8000-0000000000b1';
const CH_C = 'cccccccc-0000-4000-8000-0000000000c1';
const iso = (msAgo = 0) => new Date(Date.now() - msAgo).toISOString();
const D1 = Date.parse('2026-12-09T04:00:00Z'); // early in the UTC day
const D2 = D1 + DAY;
const D3 = D2 + DAY;

const page = (ads, status = 'OK') => `<html>"playabilityStatus":{"status":"${status}","playableInEmbed":true} "adPlacements":[{}] ${ads ? '{"key":"yt_ad","value":"1"}' : '{"key":"yt_ad","value":"0"}'}</html>`;
/** fetchHtml stub: `plan` maps a video id to true (ads) / false (no ads) / 'gone' (not playable) / 'err' / 429. */
function fetcher(plan, hits = []) {
  return async (url) => {
    const id = new URL(url).searchParams.get('v');
    hits.push(id);
    const p = plan[id];
    if (p === 'err') throw new Error('timeout');
    if (p === 429) throw Object.assign(new Error('YouTube returned 429'), { status: 429 });
    return p === 'gone' ? page(false, 'LOGIN_REQUIRED') : page(Boolean(p));
  };
}
const vids = (...ids) => ids.map((id) => ({ id: id.padEnd(11, '0'), title: id, views: 1 }));
const id11 = (s) => s.padEnd(11, '0');

let tables;
function channel(over = {}) {
  return {
    id: crypto.randomUUID(), title: 'Ch', handle: '@ch', url: 'https://www.youtube.com/@ch', team_id: TEAM_A, status: 'active', subs: 1500, views: 100, videos: 3,
    recent: vids('a', 'b', 'c'), secrets: null, gmail_id: null, archived_at: null, has_2fa: true, backup_left: 5,
    refreshed_at: iso(3600e3), last_upload_at: iso(DAY), created_at: iso(40 * DAY),
    mon_state: null, mon_ads: null, mon_checked: null, mon_checked_at: null, mon_since: null, mon_off_streak: 0, mon_off_at: null, mon_auto_at: null,
    ...over,
  };
}
function seed(channels) {
  auth.invalidateKey();
  auth.invalidateSession();
  invalidateSettings();
  tables = mockDb(db, {
    cv_settings: [{ k: 'alerts', v: { noUploadDays: 0, subDropPct: 0, twoFaOff: false, strike: true } }],
    cv_teams: [{ id: TEAM_A, name: 'Ayesha' }, { id: TEAM_B, name: 'Hamza' }],
    cv_keys: [
      { id: K_ADMIN, name: 'Boss', role: 'admin', team_id: null, key_hash: 'h1', perms: {} },
      { id: K_A, name: 'Ayesha', role: 'team', team_id: TEAM_A, key_hash: 'h2', perms: {} },
      { id: K_B, name: 'Hamza', role: 'team', team_id: TEAM_B, key_hash: 'h3', perms: {} },
    ],
    cv_channels: channels, cv_gmails: [], cv_stats: [], cv_alerts: [], cv_sessions: [], cv_activity: [], cv_sheet_outbox: [], cv_celebrate_seen: [],
  });
}
function as(keyId) {
  const sid = crypto.randomUUID();
  const exp = Math.floor(Date.now() / 1000) + 3600;
  tables.cv_sessions.push({ id: sid, key_id: keyId, expires_at: new Date(exp * 1000).toISOString(), revoked_at: null });
  return { cookie: `cv_s=${auth.signCookie(sid, exp)}` };
}
const api = (h, method, url, body) => call(handleRequest, { method, url, body, headers: h });
const stored = (id) => tables.cv_channels.find((c) => c.id === id);
const check = (id, plan, now) => M.applyCheck(stored(id), { fetchHtml: fetcher(plan), gapMs: 0, now });
const ALL_ON = { [id11('a')]: true, [id11('b')]: true, [id11('c')]: true };
const ALL_OFF = { [id11('a')]: false, [id11('b')]: false, [id11('c')]: false };

describe('verdict + page reading', () => {
  test('the yt_ad flag is the signal; adPlacements alone is not', () => {
    assert.equal(M.hasAds(page(true)), true);
    assert.equal(M.hasAds(page(false)), false);
    assert.equal(M.hasAds('"adPlacements":[{"x":1}]'), false);
    assert.equal(M.isPlayable(page(true)), true);
    assert.equal(M.isPlayable(page(true, 'LOGIN_REQUIRED')), false);
  });

  test('on = 2 of 3, or all of fewer than 3; off = none of at least 2; the rest is unknown', () => {
    const v = (ads, checked) => M.verdict({ ads, checked });
    assert.equal(v(3, 3), 'on');
    assert.equal(v(2, 3), 'on');
    assert.equal(v(1, 3), 'unknown');
    assert.equal(v(0, 3), 'off');
    assert.equal(v(2, 2), 'on');
    assert.equal(v(1, 2), 'unknown');
    assert.equal(v(0, 2), 'off');
    assert.equal(v(1, 1), 'on');
    assert.equal(v(0, 1), 'unknown'); // one video without ads proves nothing
    assert.equal(v(0, 0), 'unknown');
    assert.equal(M.verdict(null), 'unknown');
  });

  test('pickIds: the 3 newest long-form ids, no Shorts, no junk, no doubles', () => {
    const recent = [{ id: id11('s'), short: true }, { id: 'bad' }, ...vids('a', 'a', 'b', 'c', 'd')];
    assert.deepEqual(M.pickIds(recent), [id11('a'), id11('b'), id11('c')]);
    assert.deepEqual(M.pickIds(null), []);
  });

  test('checkVideos: at most 3 pages, one after the other; failed or unplayable pages are not counted', async () => {
    const hits = [];
    const r = await M.checkVideos([id11('a'), id11('b'), id11('c'), id11('d')], { fetchHtml: fetcher({ [id11('a')]: true, [id11('b')]: 'err', [id11('c')]: 'gone' }, hits), gapMs: 0 });
    assert.deepEqual(r, { ads: 1, checked: 1 });
    assert.equal(hits.length, 3);
    const lim = await M.checkVideos([id11('a'), id11('b')], { fetchHtml: fetcher({ [id11('a')]: 429 }, hits), gapMs: 0 });
    assert.deepEqual(lim, { ads: 0, checked: 0, limited: true }); // stops at the first 429
    assert.deepEqual(await M.checkVideos([], { gapMs: 0 }), { ads: 0, checked: 0 });
  });
});

describe('state machine', () => {
  test('first verdict on an active channel: becomes monetized, logged as auto, celebrated', () => {
    const s = M.nextState(channel(), { ads: 3, checked: 3 }, D1);
    assert.equal(s.event, 'auto_monetized');
    assert.equal(s.patch.status, 'monetized');
    assert.equal(s.patch.mon_state, 'on');
    assert.equal(s.patch.mon_auto_at, new Date(D1).toISOString());
    assert.equal(s.patch.mon_since, new Date(D1).toISOString());
  });

  test('baseline on an already monetized channel: no event, no status change, "since" set once', () => {
    const row = channel({ status: 'monetized' });
    const s = M.nextState(row, { ads: 2, checked: 3 }, D1);
    assert.equal(s.event, null);
    assert.equal(s.patch.status, undefined);
    assert.equal(s.patch.mon_auto_at, undefined);
    const again = M.nextState({ ...row, ...s.patch }, { ads: 3, checked: 3 }, D2);
    assert.equal(again.patch.mon_since, undefined); // keeps the first date
    assert.equal(again.patch.mon_checked_at, new Date(D2).toISOString());
  });

  test('baseline off on an active channel: state off, nothing else', () => {
    const s = M.nextState(channel(), { ads: 0, checked: 3 }, D1);
    assert.equal(s.event, null);
    assert.equal(s.patch.mon_state, 'off');
    assert.equal(s.patch.status, undefined);
    assert.equal(M.isDemonetized({ ...channel(), ...s.patch }), false); // not a monetized channel
  });

  test('unknown never changes anything', () => {
    for (const r of [{ ads: 0, checked: 0 }, { ads: 1, checked: 3 }, { ads: 0, checked: 1 }]) {
      const s = M.nextState(channel({ status: 'monetized', mon_state: 'on', mon_off_streak: 1 }), r, D2);
      assert.deepEqual(s, { verdict: 'unknown', patch: null, event: null });
    }
  });

  test('two strikes on different days demonetize; the same day twice counts once', () => {
    let row = channel({ status: 'monetized', mon_state: 'on', mon_since: '2026-10-12T00:00:00.000Z', mon_checked_at: new Date(D1 - DAY).toISOString() });
    let s = M.nextState(row, { ads: 0, checked: 3 }, D1);
    assert.equal(s.event, null);
    assert.equal(s.patch.mon_off_streak, 1);
    assert.equal(s.patch.mon_state, undefined); // one miss: still "on", "monetized since" untouched
    row = { ...row, ...s.patch };
    assert.equal(M.isDemonetized(row), false);
    s = M.nextState(row, { ads: 0, checked: 3 }, D1 + 5 * 3600e3); // manual refresh later the same UTC day
    assert.equal(s.patch.mon_off_streak, 1);
    assert.equal(s.event, null);
    row = { ...row, ...s.patch };
    s = M.nextState(row, { ads: 0, checked: 3 }, D2);
    assert.equal(s.patch.mon_off_streak, 2);
    assert.equal(s.patch.mon_state, 'off');
    assert.equal(s.patch.mon_since, new Date(D1).toISOString()); // off since the first miss
    assert.equal(s.patch.status, undefined); // the owner decides
    assert.equal(s.event, 'demonetized');
    row = { ...row, ...s.patch };
    assert.equal(M.isDemonetized(row), true);
    assert.equal(M.demonetizedMessage(row), 'Ads stopped showing on its 3 newest videos. Checked twice: 9 Dec and 10 Dec.');
    s = M.nextState(row, { ads: 0, checked: 3 }, D3);
    assert.equal(s.event, null); // already known
    assert.match(M.demonetizedMessage({ ...row, ...s.patch }), /Checked 3 times, 9 Dec to 11 Dec\./);
  });

  test('a monetized channel never checked before also needs two days', () => {
    let row = channel({ status: 'monetized' });
    let s = M.nextState(row, { ads: 0, checked: 2 }, D1);
    assert.equal(s.event, null);
    row = { ...row, ...s.patch };
    assert.equal(M.isDemonetized(row), false);
    s = M.nextState(row, { ads: 0, checked: 2 }, D2);
    assert.equal(s.event, 'demonetized');
  });

  test('recovery: ads back clears the streak; status monetized stays, no second celebration', () => {
    const row = channel({ status: 'monetized', mon_state: 'off', mon_off_streak: 2, mon_off_at: new Date(D1).toISOString(), mon_since: new Date(D1).toISOString(), mon_checked_at: new Date(D2).toISOString() });
    const s = M.nextState(row, { ads: 3, checked: 3 }, D3);
    assert.equal(s.event, null);
    assert.equal(s.patch.mon_state, 'on');
    assert.equal(s.patch.mon_off_streak, 0);
    assert.equal(s.patch.mon_off_at, null);
    assert.equal(s.patch.mon_since, new Date(D3).toISOString());
    assert.equal(M.isDemonetized({ ...row, ...s.patch }), false);
  });

  test('a blip (one off, then on) keeps "monetized since"', () => {
    let row = channel({ status: 'monetized', mon_state: 'on', mon_since: '2026-10-12T00:00:00.000Z' });
    row = { ...row, ...M.nextState(row, { ads: 0, checked: 3 }, D1).patch };
    row = { ...row, ...M.nextState(row, { ads: 3, checked: 3 }, D2).patch };
    assert.equal(row.mon_since, '2026-10-12T00:00:00.000Z');
    assert.equal(row.mon_off_streak, 0);
  });

  test('paused and strike channels are checked but their status is never touched', () => {
    for (const status of ['paused', 'strike']) {
      const on = M.nextState(channel({ status }), { ads: 3, checked: 3 }, D1);
      assert.equal(on.patch.status, undefined);
      assert.equal(on.event, null);
      assert.equal(on.patch.mon_state, 'on');
      let row = { ...channel({ status }), ...M.nextState(channel({ status }), { ads: 0, checked: 3 }, D1).patch };
      row = { ...row, ...M.nextState(row, { ads: 0, checked: 3 }, D2).patch };
      assert.equal(row.status, status);
      assert.equal(M.isDemonetized(row), false);
    }
    assert.equal(M.checkable(channel({ status: 'paused' })), true);
    assert.equal(M.checkable(channel({ status: 'banned' })), false);
    assert.equal(M.checkable(channel({ status: 'sold' })), false);
    assert.equal(M.checkable(channel({ archived_at: iso() })), false);
    assert.equal(M.checkable(channel({ recent: [] })), false);
  });
});

describe('stored check + alert', () => {
  test('applyCheck writes the result; fetch failures leave the row alone', async () => {
    const c = channel();
    seed([c]);
    const bad = await check(c.id, { [id11('a')]: 'err', [id11('b')]: 'err', [id11('c')]: 'err' }, D1);
    assert.equal(bad.verdict, 'unknown');
    assert.equal(stored(c.id).mon_checked_at, null);
    const r = await check(c.id, ALL_ON, D1);
    assert.equal(r.event, 'auto_monetized');
    assert.equal(stored(c.id).status, 'monetized');
    assert.equal(stored(c.id).mon_ads, 3);
    assert.equal(stored(c.id).mon_checked, 3);
  });

  test('demonetized alert: opens on the second day (danger), snoozes like the others, clears when ads return', async () => {
    const c = channel({ status: 'monetized', mon_state: 'on', mon_since: iso(60 * DAY) });
    seed([c]);
    const open = () => tables.cv_alerts.filter((a) => a.kind === 'demonetized' && !a.handled_at);
    await check(c.id, ALL_OFF, D1);
    await recomputeAlerts(stored(c.id));
    assert.equal(open().length, 0);
    const second = await check(c.id, ALL_OFF, D2);
    assert.equal(second.event, 'demonetized');
    await recomputeAlerts(stored(c.id));
    assert.equal(open().length, 1);
    assert.equal(open()[0].severity, 'danger');
    assert.match(open()[0].message, /Checked twice: 9 Dec and 10 Dec\./);
    assert.equal(stored(c.id).status, 'monetized'); // never changed automatically
    await check(c.id, ALL_ON, D3);
    await recomputeAlerts(stored(c.id));
    assert.equal(open().length, 0); // cleared itself
    assert.ok(SNOOZE_KINDS.includes('demonetized'));
  });

  test('computeAlerts: only a monetized channel with two off days; the settings switch turns it off', () => {
    const row = channel({ status: 'monetized', mon_state: 'off', mon_off_streak: 2, mon_checked: 3, mon_off_at: new Date(D1).toISOString(), mon_checked_at: new Date(D2).toISOString() });
    const kinds = (c, s = {}) => computeAlerts(c, [], { noUploadDays: 0, subDropPct: 0, twoFaOff: false, ...s }).map((a) => a.kind);
    assert.deepEqual(kinds(row), ['demonetized']);
    assert.deepEqual(kinds(row, { demonetized: false }), []);
    assert.deepEqual(kinds({ ...row, mon_off_streak: 1 }), []);
    assert.deepEqual(kinds({ ...row, status: 'active' }), []);
    assert.deepEqual(kinds({ ...row, status: 'paused' }), []);
  });
});

describe('review 2026-12-10: canary + status race', () => {
  test('signalOk: one canary with the flag is enough; none, unplayable or 429 = not readable', async () => {
    const [a, b, c] = M.CANARY_IDS;
    assert.equal(await M.signalOk({ fetchHtml: fetcher({ [a]: 'gone', [b]: true }), gapMs: 0 }), true);
    assert.equal(await M.signalOk({ fetchHtml: fetcher({ [a]: false, [b]: false, [c]: false }), gapMs: 0 }), false);
    assert.equal(await M.signalOk({ fetchHtml: fetcher({ [a]: 'err', [b]: 'gone', [c]: 'err' }), gapMs: 0 }), false);
    const hits = [];
    assert.equal(await M.signalOk({ fetchHtml: fetcher({ [a]: 429, [b]: true }, hits), gapMs: 0 }), false);
    assert.equal(hits.length, 1);
  });

  test('a status a person set while the watch pages loaded is not overwritten by active -> monetized', async () => {
    const c = channel();
    seed([c]);
    const seen = { ...stored(c.id) }; // what the check read
    stored(c.id).status = 'sold'; // changed meanwhile
    const r = await M.applyCheck(seen, { fetchHtml: fetcher(ALL_ON), gapMs: 0, now: D1 });
    assert.equal(r.event, null);
    assert.equal(stored(c.id).status, 'sold');
    assert.equal(stored(c.id).mon_auto_at, null);
    assert.equal(stored(c.id).mon_state, 'on');
  });
});

describe('cron budget guard', () => {
  test('monetization checks stop first: after their share of the budget, after a 429, and once a day', () => {
    const budgetMs = 260000;
    const started = D1;
    const fresh = channel();
    assert.ok(MON_BUDGET_SHARE < 1);
    assert.equal(monAllowed(fresh, { started, budgetMs, now: started + 1000 }), true);
    assert.equal(monAllowed(fresh, { started, budgetMs, now: started + budgetMs * MON_BUDGET_SHARE - 1 }), true);
    // The refresh itself still has budget left here, the monetization check does not.
    const late = started + budgetMs * MON_BUDGET_SHARE + 1;
    assert.ok(late - started < budgetMs);
    assert.equal(monAllowed(fresh, { started, budgetMs, now: late }), false);
    assert.equal(monAllowed(fresh, { started, budgetMs, stopped: true, now: started + 1000 }), false);
    // Already checked this UTC day: skipped; checked yesterday: due again.
    assert.equal(monAllowed(channel({ mon_checked_at: new Date(D1 - 3600e3).toISOString() }), { started, budgetMs, now: started + 1000 }), false);
    assert.equal(monAllowed(channel({ mon_checked_at: new Date(D1 - DAY).toISOString() }), { started, budgetMs, now: started + 1000 }), true);
    // 23:30 UTC is still the same UTC day as 04:00 UTC; 00:30 UTC is the next one.
    const at = new Date(D1).toISOString();
    assert.equal(M.checkedToday({ mon_checked_at: at }, Date.parse('2026-12-09T18:30:00Z')), true);
    assert.equal(M.checkedToday({ mon_checked_at: at }, Date.parse('2026-12-09T23:30:00Z')), true);
    assert.equal(M.checkedToday({ mon_checked_at: at }, Date.parse('2026-12-10T00:30:00Z')), false);
  });
});

describe('celebrate + overview', () => {
  const fresh = (over) => channel({ status: 'monetized', mon_state: 'on', mon_auto_at: iso(3600e3), ...over });

  test('team keys see only their team; admin sees all; seen is per key', async () => {
    seed([
      fresh({ id: CH_A, title: 'Chess Corner', team_id: TEAM_A, subs: 1240 }),
      fresh({ id: CH_B, title: 'Guitar in 10', team_id: TEAM_B, subs: 2010, mon_auto_at: iso(2 * 3600e3) }),
      fresh({ id: CH_C, title: 'Old news', team_id: TEAM_A, mon_auto_at: iso(30 * DAY) }), // past the 14 days
      channel({ title: 'Manual', status: 'monetized', team_id: TEAM_A }), // marked by a person: no celebration
      fresh({ title: 'Archived', team_id: TEAM_A, archived_at: iso(DAY) }),
    ]);
    const titles = async (k) => (await api(as(k), 'GET', '/api/celebrate')).json.channels.map((c) => c.title);
    assert.deepEqual(await titles(K_ADMIN), ['Chess Corner', 'Guitar in 10']); // newest first
    assert.deepEqual(await titles(K_A), ['Chess Corner']);
    assert.deepEqual(await titles(K_B), ['Guitar in 10']);
    const one = (await api(as(K_A), 'GET', '/api/celebrate')).json.channels[0];
    assert.deepEqual(Object.keys(one).sort(), ['at', 'avatar', 'id', 'subs', 'team_name', 'title']);
    assert.equal(one.team_name, 'Ayesha');
    assert.equal(one.subs, 1240);

    // A team key cannot mark another team's channel; its own goes away for that key only.
    const r = await api(as(K_A), 'POST', '/api/celebrate/seen', { ids: [CH_A, CH_B, 'junk'] });
    assert.equal(r.status, 200);
    assert.equal(r.json.seen, 1);
    assert.deepEqual(tables.cv_celebrate_seen.map((s) => [s.key_id, s.channel_id]), [[K_A, CH_A]]);
    assert.deepEqual(await titles(K_A), []);
    assert.deepEqual(await titles(K_ADMIN), ['Chess Corner', 'Guitar in 10']);
    assert.equal((await api(as(K_ADMIN), 'POST', '/api/celebrate/seen', { ids: [CH_A, CH_B] })).json.seen, 2);
    assert.deepEqual(await titles(K_ADMIN), []);
    assert.deepEqual(await titles(K_B), ['Guitar in 10']);
    assert.equal((await api({}, 'GET', '/api/celebrate')).status, 401);
  });

  test('monetized again after it was seen: shown again', async () => {
    seed([fresh({ id: CH_A, title: 'Chess Corner' })]);
    tables.cv_celebrate_seen.push({ key_id: K_ADMIN, channel_id: CH_A, at: iso(5 * DAY) });
    assert.equal((await api(as(K_ADMIN), 'GET', '/api/celebrate')).json.channels.length, 1);
    tables.cv_celebrate_seen.push({ key_id: K_ADMIN, channel_id: CH_A, at: iso(0) });
    assert.equal((await api(as(K_ADMIN), 'GET', '/api/celebrate')).json.channels.length, 0);
  });

  test('overview + list carry the monetization fields and the three "Needs you" counts', async () => {
    const lost = channel({ id: CH_A, title: 'Street Food Trails', status: 'monetized', mon_state: 'off', mon_off_streak: 2, mon_checked: 3, mon_off_at: iso(DAY), mon_checked_at: iso(3600e3), mon_since: iso(DAY) });
    seed([
      lost,
      fresh({ id: CH_B, team_id: TEAM_B }),
      fresh({ team_id: TEAM_B, mon_auto_at: iso(9 * DAY) }), // more than a week ago
      channel({ title: 'Coffee Lab', subs: 1630, mon_state: 'off' }), // ready
      channel({ title: 'Paper Craft Studio', subs: 217 }), // not yet
      channel({ title: 'Paused', status: 'paused', subs: 5000 }),
    ]);
    await recomputeAlerts(stored(CH_A));
    const o = (await api(as(K_ADMIN), 'GET', '/api/overview')).json;
    assert.equal(o.mon.lost, 1);
    assert.ok(o.mon.lostAt);
    assert.equal(o.mon.week, 1);
    assert.equal(o.mon.ready, 1);
    assert.equal(o.alertKinds.demonetized, 1);
    const team = (await api(as(K_B), 'GET', '/api/overview')).json;
    assert.deepEqual([team.mon.lost, team.mon.week, team.mon.ready], [0, 1, 0]);
    const list = (await api(as(K_ADMIN), 'GET', '/api/channels')).json.channels;
    const row = list.find((c) => c.id === CH_A);
    assert.equal(row.mon_state, 'off');
    assert.equal(row.mon_checked, 3);
    assert.ok(row.mon_checked_at && row.mon_since);
    assert.equal(row.secrets, undefined);
    const a = (await api(as(K_ADMIN), 'GET', '/api/alerts')).json.alerts.find((x) => x.kind === 'demonetized');
    assert.equal(a.channel_url, 'https://www.youtube.com/@ch');
  });
});

describe('wired into the refresh', () => {
  const realFetch = globalThis.fetch;
  const about =
    '<meta property="og:title" content="Chess Corner"><link rel="canonical" href="https://www.youtube.com/@ch">' +
    '"canonicalBaseUrl":"/@ch" "videoCountText":"3 videos" "content":"1.5K subscribers"';
  /** watch: true/false = ads or not, 500 = the watch pages fail. Returns the list of fetched URLs. */
  function stubFetch(watch, canary = true) {
    const hits = [];
    globalThis.fetch = async (u) => {
      const url = String(u);
      hits.push(url);
      if (M.CANARY_IDS.some((id) => url.includes(id))) return new Response(page(canary), { status: 200 }); // not counted by watched()
      if (url.includes('/watch')) return watch === 500 ? new Response('x', { status: 500 }) : new Response(page(watch), { status: 200 });
      return new Response(url.includes('/videos') ? '' : about, { status: 200 });
    };
    return hits;
  }
  const watched = (hits) => hits.filter((u) => u.includes('/watch') && !M.CANARY_IDS.some((id) => u.includes(id))).length;

  test('manual refresh runs the check: active becomes monetized, logged as auto; a failing check never fails the refresh', async () => {
    try {
      seed([channel({ id: CH_A }), channel({ id: CH_B, url: 'https://www.youtube.com/@two' })]);
      let hits = stubFetch(true);
      const ok = await api(as(K_ADMIN), 'POST', `/api/channels/${CH_A}/refresh`);
      assert.equal(ok.status, 200);
      assert.equal(watched(hits), 3);
      assert.equal(ok.json.channel.status, 'monetized');
      assert.equal(ok.json.channel.mon_state, 'on');
      const log = tables.cv_activity.find((a) => a.action === 'auto_monetized');
      assert.equal(log.key_name, 'auto');
      assert.equal(log.key_id, null);
      assert.equal(log.channel_id, CH_A);
      hits = stubFetch(500);
      const bad = await api(as(K_ADMIN), 'POST', `/api/channels/${CH_B}/refresh`);
      assert.equal(bad.status, 200); // the numbers still landed
      assert.equal(bad.json.channel.status, 'active');
      assert.equal(stored(CH_B).mon_state, null);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test('cron batch: one check per channel per day, none once the check budget is spent, the refresh goes on', async () => {
    try {
      seed([channel({ id: CH_A, mon_checked_at: iso(60e3), mon_state: 'off', refreshed_at: iso(5 * 3600e3) }), channel({ id: CH_B, refreshed_at: iso(4 * 3600e3) })]);
      let hits = stubFetch(false);
      const r = await H.refreshBatch({ actor: 'cron' }, { limit: 10, gapMs: 0 });
      assert.equal(r.refreshed, 2);
      assert.equal(r.monChecked, 1); // CH_A was checked today already
      assert.equal(watched(hits), 3);
      assert.equal(stored(CH_B).mon_state, 'off');
      assert.equal(stored(CH_B).status, 'active');
      // No budget left: no watch page is opened (monAllowed above proves the check stops before the refresh does).
      seed([channel({ id: CH_A }), channel({ id: CH_B })]);
      hits = stubFetch(true);
      const r2 = await H.refreshBatch({ actor: 'cron' }, { limit: 10, gapMs: 0, budgetMs: 0 });
      assert.equal(r2.monChecked, 0);
      assert.equal(watched(hits), 0);
      // 2026-12-10 (review): the canary shows no ads flag = not readable today: no channel is checked or counted off.
      seed([channel({ id: CH_A, status: 'monetized', mon_state: 'on', mon_off_streak: 0 }), channel({ id: CH_B })]);
      hits = stubFetch(false, false);
      const r3 = await H.refreshBatch({ actor: 'cron' }, { limit: 10, gapMs: 0 });
      assert.equal(r3.refreshed, 2);
      assert.equal(r3.monChecked, 0);
      assert.equal(r3.monBlind, true);
      assert.equal(watched(hits), 0);
      assert.equal(stored(CH_A).mon_off_streak, 0);
      assert.equal(stored(CH_A).mon_checked_at, null);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

// The server can not read the ads flag, so the cron asks NexLev's
// check_channel_monetization for a small prioritised set. All NexLev traffic here is a fake caller.
describe('NexLev as the source', () => {
  const realFetch = globalThis.fetch;
  const UC = (s) => 'UC' + s.padEnd(22, '0');
  const answer = (v, id) => ({ description: 'x', ...(id ? { channelId: id } : {}), monetization: { isMonetized: v, status: 'x' }, dataSource: { source: 'cms_cache' }, metadata: {} });
  const limitErr = () => new H.HttpError(429, { error: 'nexlev_tool_limited', tool: M.NX_TOOL });
  /** Fake NexLev: `plan` maps a channel id (UC…) to true / false / null / an Error to throw. */
  function fakeNx(plan, calls = [], opens = []) {
    return async (need, opts) => {
      opens.push({ need, ...opts });
      return {
        account: 'fake',
        call: async (tool, args) => {
          calls.push({ tool, ...args });
          const p = typeof plan === 'function' ? plan(args.channelId, calls.length) : plan[args.channelId];
          if (p instanceof Error) throw p;
          return answer(p === undefined ? null : p, args.channelId);
        },
      };
    };
  }
  const about =
    '<meta property="og:title" content="Chess Corner"><link rel="canonical" href="https://www.youtube.com/@ch">' +
    '"canonicalBaseUrl":"/@ch" "videoCountText":"3 videos" "content":"1.5K subscribers"';
  /** watch: true / false = ads or not, 'wall' = the sign-in wall the server gets. canary false = flag not readable. */
  function stubFetch(watch, canary = true) {
    const hits = [];
    globalThis.fetch = async (u) => {
      const url = String(u);
      hits.push(url);
      if (M.CANARY_IDS.some((id) => url.includes(id))) return new Response(canary ? page(true) : page(false, 'LOGIN_REQUIRED'), { status: 200 });
      if (url.includes('/watch')) return new Response(watch === 'wall' ? page(false, 'LOGIN_REQUIRED') : page(watch), { status: 200 });
      return new Response(url.includes('/videos') ? '' : about, { status: 200 });
    };
    return hits;
  }

  test('answer mapping: only a clear true / false counts (real shape of 2026-12-10 and a few others)', () => {
    assert.equal(M.nxVerdict(answer(true)), 'on');
    assert.equal(M.nxVerdict(answer(false)), 'off');
    assert.equal(M.nxVerdict(answer(null)), 'unknown');
    assert.equal(M.nxVerdict({ monetized: true, source: 'x' }), 'on');
    assert.equal(M.nxVerdict({ data: { monetized: false } }), 'off');
    assert.equal(M.nxVerdict({ monetization: { status: 'Unknown' } }), 'unknown');
    for (const junk of [null, undefined, '', 'Monetized', 'RATE LIMIT EXCEEDED', 7, [], {}, { monetized: 'maybe' }]) assert.equal(M.nxVerdict(junk), 'unknown');
    assert.equal(M.verdict({ src: 'nexlev', verdict: 'on' }), 'on');
    assert.equal(M.verdict({ src: 'nexlev', verdict: 'weird' }), 'unknown');
  });

  test('priority and spacing: confirmations, then tier A (3 days), then tier B (paused / strike 1,000+, 14 days); small channels never; never checked first, oldest first', () => {
    const now = D3;
    const ago = (d) => new Date(now - d * DAY).toISOString();
    const rows = [
      channel({ title: 'B old', yt_id: UC('b1'), status: 'paused', mon_checked_at: ago(20) }),
      channel({ title: 'B never', yt_id: UC('b2'), status: 'strike', subs: 1000 }),
      channel({ title: 'B fresh', yt_id: UC('b3'), status: 'paused', mon_checked_at: ago(13) }),
      channel({ title: 'small never', yt_id: UC('s1'), subs: 200 }),
      channel({ title: 'small old', yt_id: UC('s2'), subs: 999, mon_checked_at: ago(40) }),
      channel({ title: 'small paused', yt_id: UC('s3'), status: 'paused', subs: 200, mon_checked_at: ago(40) }),
      channel({ title: 'A 4d', yt_id: UC('a1'), status: 'monetized', mon_state: 'on', mon_checked_at: ago(4) }),
      channel({ title: 'A never', yt_id: UC('a2'), status: 'monetized' }),
      channel({ title: 'A 9d', yt_id: UC('a3'), subs: 5000, mon_checked_at: ago(9) }),
      channel({ title: 'A fresh', yt_id: UC('a4'), status: 'monetized', mon_state: 'on', mon_checked_at: ago(2) }),
      channel({ title: 'A unclear yesterday', yt_id: UC('a5'), status: 'monetized', mon_nx_at: ago(1) }),
      channel({ title: 'confirm', yt_id: UC('c1'), status: 'monetized', mon_state: 'on', mon_off_streak: 1, mon_checked_at: ago(1) }),
      channel({ title: 'no id', status: 'monetized' }),
      channel({ title: 'banned', yt_id: UC('x1'), status: 'banned' }),
      channel({ title: 'sold', yt_id: UC('x2'), status: 'sold' }),
      channel({ title: 'archived', yt_id: UC('x3'), status: 'monetized', archived_at: ago(1) }),
    ];
    assert.deepEqual(M.nxQueue(rows, now).map((r) => r.title), ['confirm', 'A never', 'A 9d', 'A 4d', 'B never', 'B old']);
    assert.equal(M.nxTier(channel({ status: 'active', subs: 999 })), 'B');
    assert.equal(M.nxTier(channel({ status: 'active', subs: 1000 })), 'A');
    assert.equal(M.nxTier(channel({ status: 'paused', subs: 9000 })), 'B');
    assert.equal(M.nxDue(channel({ yt_id: UC('s4'), status: 'active', subs: 999 }), now), false); // out of scope: never due
    assert.equal(M.nxDue(channel({ yt_id: UC('s5'), status: 'monetized', subs: 0 }), now), true);
    assert.equal(M.NX_PER_RUN, 3);
    assert.equal(M.NX_TIER_A_DAYS, 3);
    assert.equal(M.NX_TIER_B_DAYS, 14);
  });

  test('a run asks about at most 3 channels, on one account, with the tool named for its daily limit', async () => {
    const rows = ['1', '2', '3', '4', '5'].map((n) => channel({ yt_id: UC(n), status: 'monetized', mon_state: 'on', mon_since: iso(50 * DAY), mon_checked_at: iso((10 - Number(n)) * DAY) }));
    seed(rows);
    const calls = [], opens = [];
    const out = await M.nxRun(tables.cv_channels, { open: fakeNx(() => true, calls, opens), now: Date.now() });
    assert.deepEqual(out, { checked: 3, limit: false, noAccount: false, failed: false });
    assert.deepEqual(calls.map((c) => c.channelId), [UC('1'), UC('2'), UC('3')]); // oldest first
    assert.ok(calls.every((c) => c.tool === 'check_channel_monetization' && c.bypassCache === undefined));
    assert.deepEqual(opens, [{ need: M.NX_RESERVE, tool: 'check_channel_monetization' }]);
    assert.equal(tables.cv_channels.filter((c) => c.mon_src === 'nexlev').length, 3);
  });

  test('the first limit / 429 / missing account ends the run; nothing is asked twice', async () => {
    const mk = () => seed(['1', '2', '3'].map((n) => channel({ yt_id: UC(n), status: 'monetized', mon_checked_at: iso((10 - Number(n)) * DAY) })));
    mk();
    let calls = [];
    let out = await M.nxRun(tables.cv_channels, { open: fakeNx((id, n) => (n === 2 ? limitErr() : false), calls) });
    assert.deepEqual(out, { checked: 1, limit: true, noAccount: false, failed: false });
    assert.equal(calls.length, 2);
    assert.equal(tables.cv_channels.filter((c) => c.mon_src === 'nexlev').length, 1);
    mk();
    calls = [];
    out = await M.nxRun(tables.cv_channels, { open: fakeNx(() => new H.HttpError(502, { error: 'nexlev_tool_failed', message: 'Request failed with status code 429' }), calls) });
    assert.deepEqual([out.checked, out.limit, calls.length], [0, true, 1]);
    out = await M.nxRun(tables.cv_channels, { open: async () => { throw new H.HttpError(429, { error: 'nexlev_out_of_calls' }); } });
    assert.deepEqual([out.checked, out.limit], [0, true]);
    out = await M.nxRun(tables.cv_channels, { open: async () => { throw new H.HttpError(400, { error: 'nexlev_not_connected' }); } });
    assert.deepEqual([out.checked, out.limit, out.noAccount], [0, false, true]);
    calls = [];
    out = await M.nxRun(tables.cv_channels, { open: fakeNx(() => new Error('socket hang up'), calls) });
    assert.deepEqual([out.checked, out.failed, calls.length], [0, true, 1]); // any failure stops: no quota is burnt
    assert.ok(tables.cv_channels.every((c) => !c.mon_src));
    // review: an account limit stamps nobody; a call that failed for a channel stamps THAT channel, so the next run
    // moves on to the next one instead of asking the same broken channel 4 times a day
    assert.deepEqual(tables.cv_channels.map((c) => Boolean(c.mon_nx_at)), [true, true, false]);
    assert.deepEqual(calls.map((c) => c.channelId), [UC('2')]);
  });

  test('review: an account limit leaves the queue as it is; a wrong-channel, error or "do not know" answer is unknown', async () => {
    seed(['1', '2'].map((n) => channel({ yt_id: UC(n), status: 'monetized', mon_state: 'on', mon_since: iso(50 * DAY), mon_checked_at: iso((10 - Number(n)) * DAY) })));
    const calls = [];
    const out = await M.nxRun(tables.cv_channels, { open: fakeNx(() => limitErr(), calls) });
    assert.deepEqual([out.checked, out.limit, calls.length], [0, true, 1]);
    assert.ok(tables.cv_channels.every((c) => !c.mon_nx_at));
    assert.equal(M.nxVerdict(answer(false, UC('9')), UC('1')), 'unknown'); // about another channel
    assert.equal(M.nxVerdict(answer(false, UC('1')), UC('1')), 'off');
    assert.equal(M.nxVerdict({ error: 'upstream', monetization: { isMonetized: false } }), 'unknown');
    assert.equal(M.nxVerdict({ monetization: { isMonetized: false, status: 'Unknown (channel not found)' } }), 'unknown');
    assert.equal(M.nxVerdict({ monetization: { isMonetized: false, status: 'Not monetized' } }), 'off');
    assert.equal(M.nxVerdict({ monetization: { isMonetized: true, status: 'Monetized (ads enabled)' } }, UC('1')), 'on');
  });

  test('true -> on (active becomes monetized), false -> off, null -> unknown: no state is written, the queue moves on', async () => {
    const a = channel({ yt_id: UC('a'), subs: 4000 });
    const b = channel({ yt_id: UC('b'), subs: 3000 });
    const c = channel({ yt_id: UC('c'), status: 'monetized', mon_state: 'on', mon_ads: 3, mon_checked: 3, mon_src: 'watch', mon_since: iso(60 * DAY), mon_checked_at: iso(5 * DAY) });
    seed([a, b, c]);
    const before = { ...stored(c.id) };
    const call = (await fakeNx({ [UC('a')]: true, [UC('b')]: false, [UC('c')]: null })()).call;
    const on = await M.nxCheck(stored(a.id), call, { now: D1 });
    assert.equal(on.event, 'auto_monetized');
    assert.deepEqual([stored(a.id).status, stored(a.id).mon_state, stored(a.id).mon_src, stored(a.id).mon_ads, stored(a.id).mon_checked], ['monetized', 'on', 'nexlev', null, null]);
    const off = await M.nxCheck(stored(b.id), call, { now: D1 });
    assert.equal(off.event, null);
    assert.deepEqual([stored(b.id).status, stored(b.id).mon_state, stored(b.id).mon_src, stored(b.id).mon_off_streak], ['active', 'off', 'nexlev', 1]);
    const un = await M.nxCheck(stored(c.id), call, { now: D1 });
    assert.equal(un.verdict, 'unknown');
    assert.equal(un.event, null);
    const { mon_nx_at, ...rest } = stored(c.id);
    const { mon_nx_at: was, ...restBefore } = before;
    assert.deepEqual(rest, restBefore); // state, numbers, source, dates, updated_at: all as they were
    assert.equal(mon_nx_at, new Date(D1).toISOString());
    assert.equal(M.nxDue(stored(c.id), D1 + 3600e3), false); // not asked again on the next run
    assert.equal(M.nxDue(stored(c.id), D1 + 3 * DAY), true);
  });

  test('two NexLev "off" answers on different days demonetize; the alert names NexLev, not "3 newest videos"', async () => {
    const c = channel({ yt_id: UC('a'), status: 'monetized', mon_state: 'on', mon_since: iso(60 * DAY) });
    seed([c]);
    const open = () => tables.cv_alerts.filter((a) => a.kind === 'demonetized' && !a.handled_at);
    const call = (await fakeNx({ [UC('a')]: false })()).call;
    const first = await M.nxCheck(stored(c.id), call, { now: D1 });
    assert.equal(first.event, null);
    assert.equal(stored(c.id).mon_state, 'on'); // one off is a blip
    await M.nxCheck(stored(c.id), call, { now: D1 + 3600e3 }); // same day: counts once
    assert.equal(stored(c.id).mon_off_streak, 1);
    await recomputeAlerts(stored(c.id));
    assert.equal(open().length, 0);
    const second = await M.nxCheck(stored(c.id), call, { now: D2 });
    assert.equal(second.event, 'demonetized');
    await recomputeAlerts(stored(c.id));
    assert.equal(open().length, 1);
    assert.equal(open()[0].message, 'NexLev reports ads are off. Checked twice: 9 Dec and 10 Dec.');
    assert.doesNotMatch(open()[0].message, /newest videos/);
    assert.equal(stored(c.id).status, 'monetized');
    assert.match(M.demonetizedMessage({ ...stored(c.id), mon_src: 'watch', mon_checked: 3 }), /^Ads stopped showing on its 3 newest videos\./);
  });

  test('after the first "off" a monetized channel is due again the next day (fresh, not cached), then back to 3 days', async () => {
    const c = channel({ yt_id: UC('a'), status: 'monetized', mon_state: 'on', mon_since: iso(60 * DAY) });
    const other = channel({ yt_id: UC('b'), status: 'monetized', mon_state: 'on', mon_checked_at: new Date(D1 - 10 * DAY).toISOString() });
    const act = channel({ yt_id: UC('c'), subs: 5000 }); // active, 1,000+: an "off" there needs no confirmation
    seed([c, other, act]);
    const calls = [];
    const call = (await fakeNx({ [UC('a')]: false, [UC('c')]: false }, calls)()).call;
    await M.nxCheck(stored(c.id), call, { now: D1 });
    await M.nxCheck(stored(act.id), call, { now: D1 });
    assert.equal(calls[0].bypassCache, undefined);
    assert.equal(M.nxDue(stored(c.id), D1 + 6 * 3600e3), false); // same UTC day
    assert.equal(M.nxDue(stored(c.id), D2), true);
    assert.equal(M.nxDue(stored(act.id), D2), false);
    assert.equal(M.nxDue(stored(act.id), D1 + 3 * DAY), true);
    assert.equal(M.nxQueue(tables.cv_channels, D2)[0].id, c.id); // ahead of the channel not looked at for 10 days
    await M.nxCheck(stored(c.id), call, { now: D2 });
    assert.equal(calls.at(-1).bypassCache, true);
    assert.equal(stored(c.id).mon_off_streak, 2);
    assert.equal(M.nxDue(stored(c.id), D3), false);
    assert.equal(M.nxDue(stored(c.id), D2 + 3 * DAY), true);
  });

  test('manual refresh: blind watch pages -> NexLev once for that channel; readable watch pages -> NexLev is not asked', async () => {
    const calls = [];
    try {
      seed([channel({ id: CH_A, yt_id: UC('a') }), channel({ id: CH_B, yt_id: UC('b'), url: 'https://www.youtube.com/@two' })]);
      M.setNexlev(fakeNx({ [UC('a')]: true, [UC('b')]: true }, calls));
      stubFetch('wall');
      const r = await api(as(K_ADMIN), 'POST', `/api/channels/${CH_A}/refresh`);
      assert.equal(r.status, 200);
      assert.equal(calls.length, 1);
      assert.deepEqual([r.json.channel.status, r.json.channel.mon_state, r.json.channel.mon_src, r.json.channel.mon_ads], ['monetized', 'on', 'nexlev', null]);
      const log = tables.cv_activity.find((a) => a.action === 'auto_monetized');
      assert.match(log.detail, /NexLev reports ads are on/);
      assert.equal(log.key_name, 'auto');
      await api(as(K_ADMIN), 'POST', `/api/channels/${CH_A}/refresh`); // pressed again the same day
      assert.equal(calls.length, 1);
      stubFetch(false);
      const w = await api(as(K_ADMIN), 'POST', `/api/channels/${CH_B}/refresh`);
      assert.equal(calls.length, 1);
      assert.deepEqual([w.json.channel.mon_state, w.json.channel.mon_src, w.json.channel.mon_checked], ['off', 'watch', 3]);
      // NexLev out of calls: the refresh still answers, nothing is written
      seed([channel({ id: CH_C, yt_id: UC('c') })]);
      M.setNexlev(fakeNx({ [UC('c')]: limitErr() }, calls));
      stubFetch('wall');
      const l = await api(as(K_ADMIN), 'POST', `/api/channels/${CH_C}/refresh`);
      assert.equal(l.status, 200);
      assert.equal(stored(CH_C).mon_state, null);
    } finally {
      M.setNexlev(null);
      globalThis.fetch = realFetch;
    }
  });

  test('scope: only monetized or 1,000+ subscriber channels are checked, by watch pages or NexLev', async () => {
    const small = channel({ id: CH_A, yt_id: UC('a'), status: 'active', subs: 200 });
    const mon = channel({ id: CH_B, yt_id: UC('b'), status: 'monetized', subs: 0 });
    assert.deepEqual([M.inScope(small), M.checkable(small), M.nxDue(small)], [false, false, false]);
    assert.deepEqual([M.inScope(mon), M.checkable(mon), M.nxDue(mon)], [true, true, true]);
    assert.equal(M.checkable(channel({ subs: 1000 })), true);
    assert.equal(M.checkable(channel({ subs: 999 })), false);
    assert.deepEqual(M.nxQueue([small, mon]).map((r) => r.id), [CH_B]);
    const calls = [];
    try {
      seed([small]);
      M.setNexlev(fakeNx({ [UC('a')]: true }, calls));
      stubFetch('wall');
      const wall = globalThis.fetch; // same pages, but the channel still has 200 subscribers after the refresh
      globalThis.fetch = async (u) => new Response((await (await wall(u)).text()).replace('1.5K subscribers', '200 subscribers'), { status: 200 });
      const r = await api(as(K_ADMIN), 'POST', `/api/channels/${CH_A}/refresh`); // the Refresh button does not ask NexLev either
      assert.equal(r.status, 200);
      assert.equal(stored(CH_A).subs, 200);
      assert.equal(calls.length, 0);
      assert.deepEqual([stored(CH_A).mon_state, stored(CH_A).mon_checked_at], [null, null]);
    } finally {
      M.setNexlev(null);
      globalThis.fetch = realFetch;
    }
  });

  test('review: a hanging NexLev never holds the batch past its budget; the admin 8-channel batch never asks NexLev', async () => {
    const opens = [];
    try {
      seed([channel({ yt_id: UC('a'), status: 'monetized' }), channel({ yt_id: UC('b'), subs: 100 })]);
      stubFetch('wall', false);
      M.setNexlev(async () => {
        opens.push(1);
        return new Promise(() => {}); // never answers
      });
      const t0 = Date.now();
      const r = await H.refreshBatch({ actor: 'cron' }, { limit: 10, gapMs: 0, budgetMs: 1500 });
      assert.ok(Date.now() - t0 < 4000);
      assert.equal(r.refreshed, 2); // the refresh itself is not touched
      assert.deepEqual(r.nx, { checked: 0, limit: false, noAccount: false, failed: true });
      assert.equal(H.cronMonText(r), ', NexLev did not answer');
      assert.equal(opens.length, 1);
      const off = await H.refreshBatch({ actor: 'cron' }, { limit: 10, gapMs: 0, nexlev: false });
      assert.equal(off.nx, undefined);
      assert.equal(opens.length, 1);
    } finally {
      M.setNexlev(null);
      globalThis.fetch = realFetch;
    }
  });

  test('cron: readable canary = watch pages as before, NexLev untouched; blind canary = 3 NexLev checks, alerts + log text', async () => {
    const calls = [], opens = [];
    const five = () => [
      channel({ id: CH_A, yt_id: UC('a'), status: 'monetized', mon_state: 'off', mon_off_streak: 1, mon_off_at: iso(2 * DAY), mon_since: iso(90 * DAY), mon_checked_at: iso(2 * DAY) }),
      channel({ id: CH_B, yt_id: UC('b'), subs: 2500 }),
      channel({ id: CH_C, yt_id: UC('c'), subs: 100 }),
      channel({ yt_id: UC('d'), subs: 100 }),
      channel({ yt_id: UC('e'), status: 'monetized' }),
    ];
    try {
      M.setNexlev(fakeNx({ [UC('a')]: false, [UC('b')]: true, [UC('e')]: null }, calls, opens));
      seed(five());
      let hits = stubFetch(true, true);
      const pc = await H.refreshBatch({ actor: 'cron' }, { limit: 10, gapMs: 0 });
      assert.equal(pc.refreshed, 5);
      assert.equal(pc.monChecked, 3); // the two 100-subscriber channels are refreshed, not checked
      assert.equal(pc.nx, undefined);
      assert.equal(pc.monBlind, undefined);
      assert.deepEqual([calls.length, opens.length], [0, 0]);
      const small = (c) => [UC('c'), UC('d')].includes(c.yt_id); // seeded with 100 subscribers, not monetized
      assert.ok(tables.cv_channels.every((c) => (small(c) ? c.mon_src === undefined && c.mon_state === null && c.mon_checked_at === null : c.mon_src === 'watch' && c.mon_checked === 3)));
      assert.equal(H.cronMonText(pc), '');

      seed(five());
      hits = stubFetch('wall', false);
      const r = await H.refreshBatch({ actor: 'cron' }, { limit: 10, gapMs: 0 });
      assert.equal(r.refreshed, 5);
      assert.equal(r.monChecked, 0);
      assert.equal(r.monBlind, true);
      assert.deepEqual(r.nx, { checked: 3, limit: false, noAccount: false, failed: false });
      assert.equal(hits.filter((u) => u.includes('/watch') && !M.CANARY_IDS.some((id) => u.includes(id))).length, 0);
      assert.deepEqual(calls.map((c) => c.channelId), [UC('a'), UC('b'), UC('e')]); // the confirmation first, then tier A never-checked; the small channels are never asked
      assert.equal(opens.length, 1);
      assert.equal(stored(CH_A).mon_off_streak, 2);
      assert.equal(tables.cv_alerts.filter((a) => a.kind === 'demonetized' && a.channel_id === CH_A && !a.handled_at).length, 1);
      assert.match(tables.cv_activity.find((a) => a.action === 'auto_demonetized').detail, /NexLev reports ads are off, 2 days in a row/);
      assert.equal(stored(CH_B).status, 'monetized');
      assert.equal(stored(CH_C).mon_src, undefined);
      assert.deepEqual(M.nxQueue(five()).map((c) => c.yt_id), [UC('a'), UC('b'), UC('e')]); // the two small ones never queue
      assert.equal(H.cronMonText(r), ', 3 monetization checks (NexLev)');
      assert.equal(H.cronMonText({ monBlind: true, nx: { checked: 1, limit: true } }), ', 1 monetization check (NexLev), NexLev limit reached');
      assert.equal(H.cronMonText({ monBlind: true, nx: { checked: 0, limit: true } }), ', NexLev limit reached');
      assert.match(H.cronMonText({ monBlind: true }), /skipped: ads flag not readable/);
    } finally {
      M.setNexlev(null);
      globalThis.fetch = realFetch;
    }
  });

  test('the temporary probe route is gone', async () => {
    seed([]);
    const r = await api(as(K_ADMIN), 'GET', '/api/monetize/probe?v=dQw4w9WgXcQ');
    assert.equal(r.status, 404);
  });
});
