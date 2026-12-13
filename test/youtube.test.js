// YouTube scrape + refresh path (audit 2026-12-09): refresh by channel id, exact dates from the RSS feed,
// "could not read" vs "empty", empty channels, banned rows in the nightly batch, research merges.
import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { setTestEnv, mockDb, call } from './helpers.js';

setTestEnv();
const { db } = await import('../lib/db.js');
const auth = await import('../lib/auth.js');
const yt = await import('../lib/youtube.js');
const { handleRequest, metaPatch, refreshBatch, invalidateSettings } = await import('../lib/handler.js');
const R = await import('../lib/research.js');
const radar = await import('../lib/radar.js');

const DAY = 86400e3;
const HOUR = 3600e3;
const iso = (msAgo = 0) => new Date(Date.now() - msAgo).toISOString();
const UC = 'UC' + 'a'.repeat(22);
const VA = 'AAAAAAAAAAA';
const VB = 'BBBBBBBBBBB';
const VS = 'SSSSSSSSSSS';

/* ---------- fixtures ---------- */
const card = (id, title, views, ago, badge = '12:34') =>
  `"lockupViewModel":{"contentImage":{"url":"https://i.ytimg.com/vi/${id}/hq.jpg"},` +
  (badge ? `"thumbnailBadgeViewModel":{"text":"${badge}"},` : '') +
  `"title":{"content":"${title}"},"metadata":[{"content":"${views}"},{"content":"${ago}"}]}`;
const aboutPage = ({ handle = '@NewHandle', counts = true, extra = '' } = {}) =>
  `<meta property="og:title" content="Calm Rivers"><meta property="og:image" content="https://img/a.jpg">` +
  `"aboutChannelViewModel":{"channelId":"${UC}"} "externalId":"${UC}" ` +
  (handle ? `"canonicalBaseUrl":"/${handle}" ` : '') +
  (counts ? '"videoCountText":"3 videos" "viewCountText":"1,234 views" "content":"10 subscribers" ' : '') +
  extra;
const entry = (id, title, published, views, short = false) =>
  `<entry><id>yt:video:${id}</id><yt:videoId>${id}</yt:videoId><title>${title}</title>` +
  `<link rel="alternate" href="https://www.youtube.com/${short ? 'shorts/' : 'watch?v='}${id}"/>` +
  `<published>${published}</published><media:group><media:community><media:statistics views="${views}"/></media:community></media:group></entry>`;
const feedXml = (...entries) => `<?xml version="1.0"?><feed xmlns:yt="x" xmlns:media="y"><title>Calm</title>${entries.join('')}</feed>`;

/** fetch mock: routes = [[substring, body | status number | () => body/status]], first match wins; logs every URL. */
const realFetch = globalThis.fetch;
let seen = [];
function mockFetch(routes) {
  seen = [];
  globalThis.fetch = async (u) => {
    const url = String(u);
    seen.push(url);
    for (const [part, out] of routes) {
      if (!url.includes(part)) continue;
      const v = typeof out === 'function' ? out(url) : out;
      return typeof v === 'number' ? new Response('x', { status: v }) : new Response(v, { status: 200 });
    }
    return new Response('nope', { status: 500 });
  };
}

describe('youtube.js: feed, exact dates, parse failures', () => {
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  test('scrapeUrl: channel id page when the id is known, else the saved link', () => {
    assert.equal(yt.scrapeUrl({ yt_id: 'UCTEST0000000000000000B2', url: 'https://www.youtube.com/@old' }), 'https://www.youtube.com/channel/UCTEST0000000000000000B2');
    assert.equal(yt.scrapeUrl({ yt_id: null, url: 'https://www.youtube.com/@x' }), 'https://www.youtube.com/@x');
  });

  test('parseFeed: exact times, decoded titles, views, Shorts flag; null when it is not a feed', () => {
    const list = yt.parseFeed(feedXml(entry(VB, 'Old one', '2026-09-01T00:00:00+00:00', 5), entry(VA, 'T&#205;TULO &quot;ORIGINAL&quot; &amp; more', '2026-10-29T21:38:43+00:00', 17608), entry(VS, 'Short', '2026-10-01T10:00:00+00:00', 9, true)));
    assert.deepEqual(list.map((e) => e.id), [VA, VS, VB], 'newest first');
    assert.equal(list[0].published, '2026-10-29T21:38:43.000Z');
    assert.match(list[0].title, /"ORIGINAL" & more$/);
    assert.equal(list[0].views, 17608);
    assert.deepEqual(list.map((e) => e.short), [false, true, false]);
    assert.equal(yt.parseFeed('<html>blocked</html>'), null);
    assert.equal(yt.parseFeed(''), null);
    assert.deepEqual(yt.parseFeed(feedXml()), [], 'a channel with no uploads is an empty feed, not a failure');
  });

  test('resolve: the feed gives the real publish time of a "1 month ago" video', async () => {
    mockFetch([
      ['feeds/videos.xml', feedXml(entry(VA, 'Video A', '2026-10-29T21:38:43+00:00', 17608))],
      ['/about', aboutPage()],
      ['/videos', card(VA, 'Video A', '17K views', '1 month ago') + card(VB, 'Video B', '900 views', '3 months ago')],
    ]);
    const meta = await yt.resolve(`https://www.youtube.com/channel/${UC}`, { recentLimit: 30 });
    assert.equal(meta.recent[0].published, '2026-10-29T21:38:43.000Z');
    assert.equal(meta.recent[0].exact, true);
    assert.equal(meta.recent[0].views, 17000, 'views stay from the scrape');
    assert.ok(!meta.recent[1].exact, 'outside the feed: still a guess');
    assert.equal(meta.last_upload, '2026-10-29T21:38:43.000Z');
    assert.equal(meta.url, 'https://www.youtube.com/@NewHandle');
    assert.equal(metaPatch(meta).last_upload_at, '2026-10-29T21:38:43.000Z');
  });

  test('resolve: feed down -> old behaviour (date from the text), never an error', async () => {
    mockFetch([['feeds/videos.xml', 500], ['/about', aboutPage()], ['/videos', card(VA, 'Video A', '17K views', '2 weeks ago')]]);
    const meta = await yt.resolve(`https://www.youtube.com/channel/${UC}`);
    assert.equal(meta.feed_ok, false);
    assert.equal(meta.last_upload, null);
    const age = (Date.now() - Date.parse(meta.recent[0].published)) / DAY;
    assert.ok(Math.abs(age - 14) < 0.01);
    assert.ok(!meta.recent[0].exact);
    assert.equal(await yt.feed('not-an-id'), null);
  });

  test('recent(): unreadable page = null, loaded page without cards = []', async () => {
    mockFetch([['/videos', 429]]);
    assert.equal(await yt.recent('https://www.youtube.com/@x'), null);
    mockFetch([['/videos', '<html>no cards</html>']]);
    assert.deepEqual(await yt.recent('https://www.youtube.com/@x'), []);
  });

  test('resolve: no cards although the feed lists long videos = layout change -> recent null (not [])', async () => {
    mockFetch([['feeds/videos.xml', feedXml(entry(VA, 'Video A', '2026-10-29T21:38:43+00:00', 1))], ['/about', aboutPage()], ['/videos', '<html>new markup</html>']]);
    assert.equal((await yt.resolve(`https://www.youtube.com/channel/${UC}`)).recent, null);
    // Shorts-only channel: the feed has only Shorts, so an empty long-video list is real
    mockFetch([['feeds/videos.xml', feedXml(entry(VS, 'S', '2026-10-29T21:38:43+00:00', 1, true))], ['/about', aboutPage()], ['/videos', '<html></html>']]);
    assert.deepEqual((await yt.resolve(`https://www.youtube.com/channel/${UC}`)).recent, []);
  });

  test('empty channel: 0 videos / views / subs when YouTube says "no content"; unknown stays null without that line', async () => {
    mockFetch([['feeds/videos.xml', feedXml()], ['/about', aboutPage({ counts: false, extra: '"content":"This channel doesn\'t have any content"' })], ['/videos', '']]);
    const m = await yt.resolve(`https://www.youtube.com/channel/${UC}`);
    assert.deepEqual([m.videos, m.views, m.subs], [0, 0, 0]);
    mockFetch([['feeds/videos.xml', feedXml()], ['/about', aboutPage({ counts: false })], ['/videos', '']]);
    const g = await yt.resolve(`https://www.youtube.com/channel/${UC}`);
    assert.deepEqual([g.videos, g.views, g.subs], [null, null, null], 'a renamed count field must not write zeros');
  });

  test('durToSec: no badge = unknown (null), not 0', () => {
    assert.equal(yt.durToSec(''), null);
    assert.equal(yt.durToSec(null), null);
    assert.equal(yt.durToSec(undefined), null);
    assert.equal(yt.durToSec('LIVE'), null);
    assert.equal(yt.durToSec('12:34'), 754);
    assert.equal(yt.durToSec('1:02:03'), 3723);
    const [v] = yt.parseVideoCards(card(VA, 'Premiere', '5 views', '1 hour ago', ''));
    assert.equal(v.dur, null);
    assert.equal(yt.parseVideoCards(card(VA, 'Normal', '5 views', '1 hour ago'))[0].dur, 754);
  });

  test('keepDates: exact never replaced by a guess; of two guesses the earlier wins', () => {
    const fresh = [{ id: 'a', published: iso(14 * DAY) }, { id: 'b', published: iso(4 * DAY) }, { id: 'c', published: iso(30 * DAY) }, { id: 'd', published: null }, { id: 'e', published: '2026-11-01T00:00:00.000Z', exact: true }];
    const old = [{ id: 'a', published: '2026-11-20T10:00:00.000Z', exact: true }, { id: 'b', published: iso(3 * DAY) }, { id: 'c', published: iso(41 * DAY) }, { id: 'd', published: iso(9 * DAY) }, { id: 'e', published: iso(1 * DAY) }];
    const out = yt.keepDates(fresh, old);
    assert.deepEqual([out[0].published, out[0].exact], ['2026-11-20T10:00:00.000Z', true]);
    assert.equal(out[1].published, fresh[1].published, 'earlier guess wins (fresh)');
    assert.equal(out[2].published, old[2].published, 'earlier guess wins (stored)');
    assert.equal(out[3].published, old[3].published, 'premiere without a date keeps the stored one');
    assert.equal(out[4].published, '2026-11-01T00:00:00.000Z', 'a fresh exact date always wins');
    assert.deepEqual(yt.exactDates(null, []), null);
  });
});

describe('metaPatch: what a refresh may overwrite', () => {
  const meta = (over = {}) => ({ handle: '@h', title: 'T', subs: 5, views: 50, videos: 3, recent: [], feed_ok: false, last_upload: null, ...over });

  test('a video outside the feed keeps its stored date instead of a new guess', () => {
    const p = metaPatch(meta({ recent: [{ id: 'B', published: iso(30 * DAY) }] }), { recent: [{ id: 'B', published: '2026-09-01T00:00:00.000Z' }] });
    assert.equal(p.recent[0].published, '2026-09-01T00:00:00.000Z');
    assert.equal(p.last_upload_at, '2026-09-01T00:00:00.000Z');
  });

  test('unreadable /videos (null) leaves recent + last upload alone; with a feed the exact last upload is still saved', () => {
    const row = { recent: [{ id: 'a' }, { id: 'b' }], last_upload_at: 'x' };
    const p = metaPatch(meta({ recent: null }), row);
    assert.ok(!('recent' in p) && !('last_upload_at' in p));
    assert.equal(p.subs, 5);
    assert.equal(metaPatch(meta({ recent: null, last_upload: '2026-12-01T00:00:00.000Z' }), row).last_upload_at, '2026-12-01T00:00:00.000Z');
    // adding a channel: nothing stored, so start empty
    assert.deepEqual(metaPatch(meta({ recent: null })).recent, []);
  });

  test('0 cards while YouTube still counts videos and no feed = suspicious, keep; confirmed empty = clear', () => {
    const row = { recent: [{ id: 'a', published: iso(DAY) }], last_upload_at: 'x' };
    assert.ok(!('recent' in metaPatch(meta(), row)), 'layout change must not wipe the list');
    const cleared = metaPatch(meta({ feed_ok: true }), row);
    assert.deepEqual([cleared.recent, cleared.last_upload_at], [[], null]);
    const none = metaPatch(meta({ videos: 0 }), row);
    assert.deepEqual([none.recent, none.last_upload_at], [[], null], 'channel really has no videos');
  });

  test('last upload = newest feed date (Shorts included), unless the feed lags behind a brand-new upload', () => {
    const feedTop = iso(2 * DAY);
    const a = metaPatch(meta({ recent: [{ id: 'a', published: iso(5 * DAY), exact: true }], feed_ok: true, last_upload: feedTop }), {});
    assert.equal(a.last_upload_at, feedTop);
    const fresh = iso(HOUR);
    const b = metaPatch(meta({ recent: [{ id: 'n', published: fresh }, { id: 'a', published: iso(5 * DAY), exact: true }], feed_ok: true, last_upload: feedTop }), {});
    assert.equal(b.last_upload_at, fresh);
  });
});

describe('refresh path (mock db + fetch)', () => {
  let tables;
  const CH = 'cccccccc-0000-4000-8000-00000000c001';
  const channel = (over = {}) => ({
    id: crypto.randomUUID(), team_id: null, url: 'https://www.youtube.com/@oldhandle', handle: '@oldhandle', yt_id: UC, title: 'Calm Rivers',
    status: 'active', subs: 1, views: 1, videos: 3, recent: [], notes: '', has_2fa: true, backup_left: 5, gmail_id: null, archived_at: null,
    refreshed_at: iso(2 * DAY), last_upload_at: iso(DAY), created_at: iso(30 * DAY), ...over,
  });
  const seed = (channels) => {
    invalidateSettings();
    tables = mockDb(db, { cv_settings: [], cv_channels: channels, cv_stats: [], cv_alerts: [], cv_activity: [], cv_sheet_outbox: [], cv_gmails: [], cv_teams: [] });
  };
  const ch = (id) => tables.cv_channels.find((c) => c.id === id);
  const acts = (a) => tables.cv_activity.filter((x) => x.action === a);
  const run = () => refreshBatch({ actor: 'cron' }, { limit: 50, gapMs: 0 });
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  test('renamed @handle: refreshed by channel id, saved link + handle updated, never "gone", never banned', async () => {
    seed([channel({ id: CH })]);
    mockFetch([['@oldhandle', 404], ['feeds/videos.xml', 404], [`/channel/${UC}/about`, aboutPage()], [`/channel/${UC}/videos`, card(VA, 'Video A', '17K views', '2 days ago')]]);
    const one = await run();
    tables.cv_activity.forEach((a) => (a.at = iso(21 * HOUR)));
    const two = await run();
    assert.deepEqual([one.refreshed, one.failed, two.refreshed, two.failed], [1, 0, 1, 0]);
    assert.equal(ch(CH).status, 'active');
    assert.equal(ch(CH).url, 'https://www.youtube.com/@NewHandle');
    assert.equal(ch(CH).handle, '@NewHandle');
    assert.equal(ch(CH).subs, 10);
    assert.equal(acts('auto_banned').length + acts('refresh_failed').length, 0);
    assert.ok(!seen.some((u) => u.includes('@oldhandle')), 'the dead handle link is not even asked');
  });

  test('id page without a handle keeps the saved link and handle', async () => {
    seed([channel({ id: CH })]);
    mockFetch([['feeds/videos.xml', 404], ['/about', aboutPage({ handle: '' })], ['/videos', '']]);
    await run();
    assert.equal(ch(CH).url, 'https://www.youtube.com/@oldhandle');
    assert.equal(ch(CH).handle, '@oldhandle');
  });

  test('channel id page gone twice 20 h apart -> still auto-banned (real terminations keep working)', async () => {
    seed([channel({ id: CH })]);
    mockFetch([['/channel/', 404]]);
    await run();
    assert.match(acts('refresh_failed')[0].detail, /^gone: /);
    assert.equal(ch(CH).status, 'active');
    acts('refresh_failed')[0].at = iso(21 * HOUR);
    await run();
    assert.equal(ch(CH).status, 'banned');
  });

  test('/videos answers 429: numbers update, stored videos and last upload stay', async () => {
    const recent = [{ id: 'a', published: iso(DAY) }, { id: 'b', published: iso(2 * DAY) }, { id: 'c', published: iso(3 * DAY) }];
    const last = iso(DAY);
    seed([channel({ id: CH, recent, last_upload_at: last })]);
    mockFetch([['feeds/videos.xml', 500], ['/about', aboutPage()], ['/videos', 429]]);
    const r = await run();
    assert.equal(r.refreshed, 1);
    assert.equal(ch(CH).subs, 10);
    assert.equal(ch(CH).views, 1234);
    assert.equal(ch(CH).recent.length, 3);
    assert.equal(ch(CH).last_upload_at, last);
  });

  test('stored exact date survives a later refresh where the feed is down', async () => {
    seed([channel({ id: CH, recent: [{ id: VA, published: '2026-10-29T21:38:43.000Z', exact: true }], last_upload_at: '2026-10-29T21:38:43.000Z' })]);
    mockFetch([['feeds/videos.xml', 500], ['/about', aboutPage()], ['/videos', card(VA, 'Video A', '18K views', '1 month ago')]]);
    await run();
    assert.equal(ch(CH).recent[0].published, '2026-10-29T21:38:43.000Z');
    assert.equal(ch(CH).recent[0].views, 18000);
    assert.equal(ch(CH).last_upload_at, '2026-10-29T21:38:43.000Z');
  });

  test('banned channels: retried weekly, counted as dead, not as failures', async () => {
    const A = channel({ title: 'A', yt_id: null, url: 'https://www.youtube.com/@alive1', handle: '@alive1' });
    const B = channel({ title: 'B', yt_id: null, url: 'https://www.youtube.com/@alive2', handle: '@alive2' });
    const D = channel({ title: 'D', yt_id: null, url: 'https://www.youtube.com/@deadone', handle: '@deadone', status: 'banned' });
    seed([A, B, D]);
    tables.cv_activity.push({ id: 900, action: 'refresh_failed', channel_id: D.id, detail: 'gone: x', at: iso(DAY) });
    mockFetch([['@deadone', 404], ['/about', aboutPage({ handle: '' })], ['/videos', '']]);
    const one = await run();
    assert.deepEqual([one.refreshed, one.failed, one.dead], [2, 0, 0]);
    assert.ok(!seen.some((u) => u.includes('@deadone')), 'failed within 7 days: not asked again');
    tables.cv_activity.find((a) => a.id === 900).at = iso(8 * DAY);
    const two = await run();
    assert.deepEqual([two.refreshed, two.failed, two.dead], [2, 0, 1]);
    assert.ok(seen.some((u) => u.includes('@deadone')));
    assert.equal(ch(D.id).status, 'banned');
  });

  test('competitor refresh: an empty scan never replaces 5+ stored videos', async () => {
    const K = 'dddddddd-0000-4000-8000-0000000000ad';
    const COMP = 'eeeeeeee-0000-4000-8000-0000000000c1';
    auth.invalidateKey();
    auth.invalidateSession();
    seed([]);
    const sid = crypto.randomUUID();
    const exp = Math.floor(Date.now() / 1000) + 3600;
    Object.assign(tables, {
      cv_keys: [{ id: K, name: 'Boss', role: 'admin', team_id: null, key_hash: 'h1', perms: {} }],
      cv_sessions: [{ id: sid, key_id: K, expires_at: new Date(exp * 1000).toISOString(), revoked_at: null }],
      cv_competitors: [{ id: COMP, niche: 'Homes', url: 'https://www.youtube.com/@comp', yt_id: UC, videos: Array.from({ length: 6 }, (_, i) => ({ id: 'v' + i, title: 'T' + i, views: 10, published: iso((i + 5) * DAY) })) }],
      cv_research: [],
      cv_research_own: [],
      cv_research_used: [],
    });
    const refresh = () => call(handleRequest, { method: 'POST', url: `/api/research/competitors/${COMP}/refresh`, body: {}, headers: { cookie: `cv_s=${auth.signCookie(sid, exp)}` } });
    mockFetch([['feeds/videos.xml', 500], ['/videos', '<html>new markup</html>']]);
    assert.equal((await refresh()).status, 502);
    const row = tables.cv_competitors[0];
    assert.equal(row.videos.length, 6);
    assert.match(row.error, /kept the stored list/);
    assert.ok(seen.some((u) => u.includes(`/channel/${UC}/videos`)), 'scraped by channel id');
    // a good scan: stored guess (earlier) kept for v0, exact feed date for the new one
    mockFetch([
      ['feeds/videos.xml', feedXml(entry(VA, 'New', '2026-12-08T10:00:00+00:00', 3))],
      ['/videos', card(VA, 'New video', '300 views', '1 day ago') + card('v0000000000', 'Other', '20 views', '3 days ago')],
    ]);
    row.videos[0].id = 'v0000000000';
    const ok = await refresh();
    assert.equal(ok.status, 200);
    const saved = tables.cv_competitors[0].videos;
    assert.deepEqual(saved.map((v) => v.id), [VA, 'v0000000000']);
    assert.equal(saved[0].published, '2026-12-08T10:00:00.000Z');
    assert.ok(Math.abs((Date.now() - Date.parse(saved[1].published)) / DAY - 5) < 0.01, 'stored 5-day date beats the new "3 days ago" guess');
  });
});

describe('research merges + radar windows (audit 2026-12-09)', () => {
  const NOW = Date.parse('2026-12-01T12:00:00Z');
  const ago = (d) => new Date(NOW - d * DAY).toISOString();
  const vid = (id, title, views, days) => ({ id, title, views, published: ago(days), dur: 600 });
  const base = (p) => Array.from({ length: 10 }, (_, i) => vid(p + i, 'Normal house tour number ' + i, 10000, 20 + i * 3));

  test('mergeSnaps keeps the stored date when the scan only says "2 weeks ago"', () => {
    const old = [{ id: 'a', published: ago(16), views: 100 }];
    assert.equal(radar.mergeSnaps([{ id: 'a', published: ago(14), views: 120 }], old, NOW)[0].published, ago(16));
    assert.equal(radar.mergeSnaps([{ id: 'a', published: ago(4), views: 120 }], [{ id: 'a', published: ago(3), views: 1 }], NOW)[0].published, ago(4), 'earlier wins');
    const ex = radar.mergeSnaps([{ id: 'a', published: ago(1), views: 50 }], [{ id: 'a', published: ago(2), exact: true, views: 1, snap: { 1: 30 } }], NOW)[0];
    assert.deepEqual([ex.published, ex.exact, ex.snap], [ago(2), true, { 1: 30, 2: 50 }], 'snapshot is keyed by the kept date');
  });

  test('outliers: a video exactly 14 days old is outside, 13 is inside; our hits: 30 outside, 29 inside', () => {
    const comp = (d) => [{ id: 'c1', title: 'Porch', videos: [vid('n1', 'Whole Town For Sale', 90000, d), ...base('a')] }];
    assert.deepEqual(radar.computeRadar({ comps: comp(14) }, NOW).outliers.map((v) => v.id), []);
    assert.deepEqual(radar.computeRadar({ comps: comp(13) }, NOW).outliers.map((v) => v.id), ['n1']);
    const own = (d) => [{ id: 'o', title: 'Ours', videos: [vid('w1', 'Big win', 30000, d), vid('x', 'filler', 10000, 1), ...base('g')] }];
    assert.deepEqual(radar.computeRadar({ own: own(30) }, NOW).ourHits.map((v) => v.id), []);
    assert.deepEqual(radar.computeRadar({ own: own(29) }, NOW).ourHits.map((v) => v.id), ['w1']);
  });

  test('slipping: young videos already above the flop line count, so a fresh hit clears the channel', () => {
    const oldOnes = Array.from({ length: 6 }, (_, i) => vid('o' + i, 'Old ' + i, 1000, 10 + i * 6));
    const lows = [3, 4, 5, 6, 8].map((d) => vid('l' + d, 'Low ' + d, 300, d));
    const young = (views) => [0, 1, 2].map((d, i) => vid('y' + d, 'Young ' + d, views[i], d));
    const chan = (views) => ({ id: 'c', title: 'Chan', videos: [...young(views), ...lows, ...oldOnes] });
    assert.deepEqual(radar.computeRadar({ own: [chan([900, 950, 8000])] }, NOW).slipping, []);
    const s = radar.computeRadar({ own: [chan([50, 50, 50])] }, NOW).slipping;
    assert.deepEqual([s.length, s[0].recent], [1, 0.3]);
  });

  test('mergeOwn: removed videos inside the scan range are dropped, older ones kept, empty scan keeps all', () => {
    const v = (id) => ({ id, title: id, views: 1 });
    const ids = (l) => l.map((x) => x.id);
    assert.deepEqual(ids(R.mergeOwn([v('n'), v('a'), v('c')], [v('a'), v('b'), v('c'), v('d'), v('e')])), ['n', 'a', 'c', 'd', 'e']);
    assert.deepEqual(ids(R.mergeOwn([], [v('a'), v('b')])), ['a', 'b']);
    assert.deepEqual(ids(R.mergeOwn([v('x'), v('y')], [v('a'), v('b')])), ['x', 'y', 'a', 'b'], 'no overlap: keep everything');
    const kept = R.mergeOwn([{ id: 'a', published: ago(14) }], [{ id: 'a', published: ago(17) }]);
    assert.equal(kept[0].published, ago(17));
    assert.equal(R.mergeOwn([v('1'), v('2'), v('3')], [], 2).length, 2);
  });

  test('copy tracker uses the same channel normal as the radar (one multiple per video)', () => {
    const views = [311, 311, 312, 625, 832, 894, 1100, 3600, 23000];
    const videos = [
      vid('hit', 'This $45K Kentucky House Has a Hidden Basement', 6400, 2),
      ...[369, 136, 1200].map((n, i) => vid('m' + i, 'Mid video ' + i, n, 3 + i)),
      ...views.map((n, i) => vid('o' + i, 'Old video ' + i, n, 8 + i * 4)),
    ];
    const used = [{ id: 'u1', title: 'This $45K Kentucky House Has a Hidden Basement', created_at: ago(5) }];
    const p = R.computeProven([{ id: 'o1', title: 'Ours', videos }], { boost: [], drag: [] }, null, used, NOW);
    assert.equal(radar.channelNormal(videos, NOW), 728.5);
    assert.equal(p.tracked[0].med, 729, "rounded 728.5 (was 832 from the 7-day median)");
    // fewer than 5 old videos: the radar normal is 0, the tracker falls back to its own median
    const few = [vid('a', 'Alpha one', 100, 10), vid('b', 'Beta two', 300, 12), vid('c', 'Gamma three', 500, 14), vid('hit', 'This $45K Kentucky House Has a Hidden Basement', 900, 2)];
    const q = R.computeProven([{ id: 'o1', title: 'Ours', videos: few }], { boost: [], drag: [] }, null, used, NOW);
    assert.ok(q.tracked[0].med > 0);
  });
});
