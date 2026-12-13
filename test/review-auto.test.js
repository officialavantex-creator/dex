// 2026-12-10: auto reviews + policy watch. Queue / watched-set rules, the runner state machine with a fake Gemini,
// policy diff rules, the dashboard scope of a team key, and the review_risk alert.
import { describe, test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { setTestEnv, mockDb, call, makeOrg, asSystem, TEST_ORG } from './helpers.js';

setTestEnv();
const { db } = await import('../lib/db.js');
const auth = await import('../lib/auth.js');
const H = await import('../lib/handler.js');
const A = await import('../lib/review-auto.js');
const R = await import('../lib/review.js');
const P = await import('../lib/policy.js');
const AL = await import('../lib/alerts.js');
const K = await import('../lib/ai-keys.js');
const { encrypt } = await import('../lib/crypto.js');
// 2026-12-11: a workspace's Gemini key is a row of its own cv_ai_keys (no env key any more)
const geminiKey = () => ({ id: crypto.randomUUID(), provider: 'gemini', label: 'Gemini 1', enc: encrypt({ k: 'AIzaTestKey0123456789abcdefghij' }), last4: 'ghij', status: 'ok', status_at: new Date().toISOString(), status_note: null, uses: 0, created_at: new Date().toISOString() });

const DAY = 86400e3;
const NOW = Date.parse('2026-12-10T10:00:00Z'); // the next runs are 21:00 and 21:30 UTC
const TEAM_A = 'aaaaaaaa-0000-4000-8000-0000000000a1';
const TEAM_B = 'bbbbbbbb-0000-4000-8000-0000000000b2';
const K_A = 'dddddddd-0000-4000-8000-0000000000a1';
const K_ADMIN = 'dddddddd-0000-4000-8000-0000000000ad';
const uuid = () => crypto.randomUUID();
const isoAt = (t) => new Date(t).toISOString();
let n = 0;
const chan = (title, over = {}) => ({ id: uuid(), title, url: `https://www.youtube.com/@${title.toLowerCase().replace(/\W+/g, '')}`, yt_id: 'UC' + String(++n).padStart(22, '0'), avatar: '', team_id: TEAM_A, status: 'active', subs: 5000, archived_at: null, secrets: null, has_2fa: true, ...over });
const rev = (c, daysAgo, over = {}) => ({ id: uuid(), channel_id: c.id, cid: c.yt_id, title: c.title, team_id: c.team_id, status: 'done', level: 'Low', percent: 7, auto: true, created_at: isoAt(NOW - daysAgo * DAY), ...over });

describe('auto review: watched set and queue', () => {
  test('watched = live and (monetized or 1,000+ subs); banned, sold and archived are out', () => {
    const cs = [chan('Mon small', { status: 'monetized', subs: 12 }), chan('Big', { subs: 1000 }), chan('Small', { subs: 999 }), chan('Strike big', { status: 'strike', subs: 9000 }),
      chan('Banned', { status: 'banned', subs: 9e5 }), chan('Sold', { status: 'sold', subs: 9e5 }), chan('Gone', { status: 'monetized', archived_at: isoAt(NOW) }), chan('Null subs', { subs: null })];
    assert.deepEqual(A.watchedSet(cs).map((c) => c.title), ['Mon small', 'Big', 'Strike big']);
    assert.equal(A.tagOf(cs[0]), 'monetized');
    assert.equal(A.tagOf(cs[1]), 'subs');
  });

  test('order: never reviewed first, then the oldest latest review; a review inside 7 days is not due', () => {
    const a = chan('Alpha'), b = chan('Beta'), c = chan('Coffee Lab', { status: 'monetized' }), d = chan('Delta'), e = chan('Echo');
    const reviews = [rev(a, 20), rev(a, 9), rev(b, 12), rev(d, 3), rev(e, 30, { status: 'failed', auto: false })];
    assert.deepEqual(A.dueNow([a, b, c, d, e], reviews, NOW).map((x) => x.title), ['Coffee Lab', 'Echo', 'Beta', 'Alpha'], 'monetized before A-Z among the never reviewed; a failed manual review does not count');
    assert.ok(!A.dueNow([d], reviews, NOW).length, '3 days ago: not again');
    assert.equal(A.dueNow([d], reviews, NOW + 4 * DAY + 1).length, 1, 'due again after 7 days');
    // an auto review that gave up also spends the 7 days (one broken channel can not block the head of the queue)
    assert.equal(A.dueNow([e], [rev(e, 1, { status: 'failed', auto: true })], NOW).length, 0);
    // a manual review of our channel counts through the YouTube id when it has no channel_id
    assert.equal(A.dueNow([b], [{ ...rev(b, 2), channel_id: null, auto: false }], NOW).length, 0);
  });

  test('plan: 2 a night at 21:00 / 21:30 UTC, a channel waits for its 7 days', () => {
    assert.equal(isoAt(A.nextRunAt(NOW)), '2026-12-10T21:00:00.000Z');
    assert.equal(isoAt(A.nextRunAt(Date.parse('2026-12-10T21:10:00Z'))), '2026-12-10T21:30:00.000Z');
    assert.equal(isoAt(A.nextRunAt(Date.parse('2026-12-10T21:30:00Z'))), '2026-12-11T21:00:00.000Z');
    assert.equal(A.utcDay(Date.parse('2026-12-10T21:00:00Z')), '2026-12-10', 'both runs of a night fall on one UTC day');
    assert.equal(A.utcDay(Date.parse('2026-12-10T21:30:00Z')), '2026-12-10');
    assert.equal(A.utcDay(Date.parse('2026-12-11T00:00:00Z')), '2026-12-11');
    const cs = ['A', 'B', 'C', 'D', 'E'].map((t) => chan(t));
    const plan = A.queuePlan(cs, [rev(cs[4], 5)], NOW);
    assert.deepEqual(plan.map((q) => [q.title, q.night]), [['A', 0], ['B', 0], ['C', 1], ['D', 1], ['E', 2]]);
    assert.equal(plan[0].at, '2026-12-10T21:00:00.000Z');
    assert.equal(plan[1].at, '2026-12-10T21:30:00.000Z');
    // E was reviewed 1 day ago: it is due in 6 days, so nights 0..5 pass it by
    const late = A.queuePlan([cs[4]], [rev(cs[4], 1)], NOW);
    assert.deepEqual(late.map((q) => q.night), [6]);
    // between the two runs only one place is left tonight
    assert.deepEqual(A.queuePlan(cs, [], Date.parse('2026-12-10T21:10:00Z')).map((q) => q.night), [0, 1, 1, 2, 2]);
  });

  test('needs fixing: only the LATEST finished review counts, worst first; stats follow', () => {
    const a = chan('Brick Builders', { status: 'monetized' }), b = chan('Guitar in 10'), c = chan('Puppy School'), d = chan('Chess Corner'), e = chan('Tiny', { subs: 10 });
    const reviews = [rev(a, 2, { level: 'Very high', percent: 88 }), rev(b, 1, { level: 'High', percent: 75 }), rev(b, 9, { level: 'Low' }), rev(c, 3, { level: 'Moderate', percent: 40 }),
      rev(d, 1, { level: 'Low' }), rev(d, 8, { level: 'Very high' }), rev(e, 1, { level: 'High', auto: false }), rev(c, 0, { status: 'running', level: null })];
    const fix = A.needsFixing([a, b, c, d, e], reviews);
    assert.deepEqual(fix.map((x) => [x.title, x.level]), [['Brick Builders', 'Very high'], ['Guitar in 10', 'High'], ['Tiny', 'High'], ['Puppy School', 'Moderate']]);
    const st = A.dashStats([a, b, c, d, e], reviews, NOW, { ok: true });
    assert.equal(st.watched, 4);
    assert.equal(st.monetized, 1);
    assert.equal(st.subs1000, 3);
    assert.equal(st.atRisk, 4);
    assert.deepEqual(st.risk, { veryHigh: 1, high: 2, moderate: 1 });
    assert.equal(st.weekDone, 4);
    assert.deepEqual([st.next.state, st.next.night > 0], ['on', true], 'all four were reviewed this week: the next one is days away');
    assert.equal(A.dashStats([e], reviews, NOW, { ok: true }).next.state, 'empty', 'no watched channel');
    const off = A.dashStats([chan('New')], [], NOW, { ok: false, reason: 'Auto reviews are paused: Gemini credits are used up.' });
    assert.equal(off.next.state, 'paused');
    assert.equal(off.next.at, null);
    const on = A.dashStats([chan('New')], [], NOW, { ok: true });
    assert.deepEqual([on.next.state, on.next.at, on.next.channel], ['on', '2026-12-10T21:00:00.000Z', 'New']);
  });

  test('topFix: the first flagged label (else the first borderline one) and one sentence of its fix', () => {
    const v = [{ label: 'Generic or repetitive', status: 'watch', fix: 'Change the structure. Second sentence.' }, { label: 'Reused content', status: 'flag', fix: 'Keep proof of where footage came from, and more. Then this.' }];
    assert.deepEqual(A.topFix(v), { flagged: 'Reused content', fix: 'Keep proof of where footage came from, and more.' });
    assert.deepEqual(A.topFix([v[0]]), { flagged: 'Generic or repetitive', fix: 'Change the structure.' });
    assert.deepEqual(A.topFix([{ label: 'x', status: 'clear' }]), { flagged: '', fix: '' });
    assert.deepEqual(A.topFix(null), { flagged: '', fix: '' });
  });
});

/* ---------- runner ---------- */

const goodFact = (v, kw = {}) => ({ id: v.id, title: v.title, access: 'frames+audio', voice: 'human', voice_evidence: 'breaths', on_camera: true,
  footage: { third_party: 10, ai_generated: 0 }, commentary: 'substantial', cold_open_seconds: 10, section_count: 5, duration_seconds: 600,
  sources_cited: 4, thesis: 'Claim about ' + v.id, thesis_specific: true, coupling: 'argument', narrative_arc: 'clear', shock_reliance: 'none',
  emotional_manipulation: 'none', title_delivered: 'yes', deceptive_imagery: false, ai_persona: false, sensitive_topic: false, ...kw });
const slop = (v) => goodFact(v, { voice: 'synthetic', voice_evidence: 'uniform TTS', on_camera: false, commentary: 'none', footage: { third_party: 30, ai_generated: 90 },
  thesis: 'none', thesis_specific: false, coupling: 'wallpaper', cold_open_seconds: 3, section_count: 5, duration_seconds: 600, sources_cited: 1 });
const TITLES = ['Bridges of Lisbon', 'Desert railways', 'Cold war bunkers', 'Ocean liners', 'Salt mines', 'Glass towers', 'Canal locks', 'Ice roads'];
const gathered = (c) => ({ channel: { id: c.yt_id, title: c.title, description: 'We test claims.' }, popularCount: 4,
  videos: TITLES.map((t, i) => ({ id: 'vid0000000' + i, title: t, views: 1000 * (i + 1), publishedAt: `2026-11-${String(1 + i * 3).padStart(2, '0')}` })) });

describe('auto review: the runner', () => {
  let tables, calls, c1, c2;
  const deps = (over = {}) => ({
    probe: async () => ({ ok: true }),
    gather: async (ref) => { calls.gather.push(ref); return gathered([c1, c2].find((c) => c.url === ref)); },
    watch: async ({ video, attempts }) => { calls.watch.push(video.id); assert.equal(attempts, 1, 'no retry inside the time budget'); return goodFact(video); },
    compare: async () => ({}),
    thumbs: async () => ({}),
    ...over,
  });
  const run = (over, now = NOW) => R.runAutoReview({ now, deps: deps(over) });
  beforeEach((t) => {
    // The runner gets its clock as an argument (NOW); rows the test database stamps (created_at) must be on the
    // same clock, or "due again after 7 days" depends on the hour the tests are run at.
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    H.invalidateSettings();
    K.invalidateAiKeys();
    c1 = chan('Coffee Lab', { status: 'monetized' });
    c2 = chan('Chess Corner');
    calls = { gather: [], watch: [] };
    tables = mockDb(db, { cv_channels: [c1, c2], cv_reviews: [], cv_review_facts: [], cv_settings: [], cv_alerts: [], cv_stats: [], cv_activity: [], cv_policy_pages: [], cv_teams: [], cv_gmails: [], cv_ai_keys: [geminiKey()] });
  });

  test('start: head of the queue, all 8 watched at once, finished and stored as an auto review', async () => {
    const r = await run();
    assert.equal(r.state, 'done');
    assert.deepEqual(calls.gather, [c1.url], 'the monetized channel is first');
    assert.equal(calls.watch.length, 8);
    const row = tables.cv_reviews[0];
    assert.deepEqual([row.auto, row.by_name, row.by_key, row.channel_id, row.team_id, row.status, row.level], [true, 'Auto', null, c1.id, TEAM_A, 'done', r.level]);
    assert.equal(row.auto_tries, 1);
    assert.equal(tables.cv_channels[0].review_level, r.level);
    // the next run takes the next channel; the one after has nothing left for 7 days
    assert.equal((await run()).state, 'done');
    assert.deepEqual(calls.gather, [c1.url, c2.url]);
    assert.deepEqual(await run(), { state: 'idle', detail: 'nothing due' });
    assert.equal((await run({}, NOW + 8 * DAY)).state, 'done', 'due again after 7 days');
  });

  test('5 of 8 rule + resume: 4 watched waits, the next run keeps the good facts and watches only the rest', async () => {
    let fail = new Set(['vid00000000', 'vid00000001', 'vid00000002', 'vid00000003']);
    const watch = async ({ video }) => { calls.watch.push(video.id); if (fail.has(video.id)) throw new Error('timeout'); return goodFact(video); };
    const r1 = await run({ watch });
    assert.equal(r1.state, 'waiting');
    assert.match(r1.detail, /4 of 8 videos watched/);
    assert.equal(tables.cv_reviews[0].status, 'running');
    assert.equal(tables.cv_review_facts.filter((f) => f.ok).length, 4);
    calls.watch = [];
    fail = new Set(['vid00000000', 'vid00000001', 'vid00000002']);
    // 2026-12-10: a second run inside 6 minutes (two crons fired together, or an admin's click) leaves the row alone
    assert.equal((await run({ watch }, NOW + 60e3)).state, 'busy');
    assert.deepEqual(calls.watch, [], 'no paid watch twice');
    const r2 = await run({ watch }, NOW + 1800e3);
    assert.equal(r2.state, 'done', '5 of 8 is enough');
    assert.deepEqual(calls.watch.sort(), ['vid00000000', 'vid00000001', 'vid00000002', 'vid00000003'], 'watched facts are kept');
    assert.equal(calls.gather.length, 1, 'resumed, not started again');
    assert.equal(tables.cv_reviews.length, 1);
    assert.equal(tables.cv_reviews[0].auto_tries, 1, 'both runs were the same night');
    assert.equal(tables.cv_review_facts.length, 8);
    assert.equal(tables.cv_reviews[0].evidence.facts.length, 5, 'the rubric ran on the 5 watched videos');
  });

  test('gives up after 3 nights, then moves on to the next channel', async () => {
    const watch = async () => { throw new Error('timeout'); };
    assert.equal((await run({ watch }, NOW)).state, 'waiting');
    assert.equal((await run({ watch }, NOW + 1800e3)).state, 'waiting', 'second run of the same night');
    assert.equal(tables.cv_reviews[0].auto_tries, 1);
    assert.equal((await run({ watch }, NOW + DAY)).state, 'waiting');
    const r = await run({ watch }, NOW + 2 * DAY);
    assert.equal(r.state, 'failed');
    assert.deepEqual([tables.cv_reviews[0].status, tables.cv_reviews[0].auto_tries], ['failed', 3]);
    assert.match(tables.cv_reviews[0].error, /0 of 8 videos/);
    calls.gather = [];
    await run({}, NOW + 2 * DAY + 1800e3);
    assert.deepEqual(calls.gather, [c2.url], 'the failed channel does not block the queue');
  });

  test('scoring that keeps failing gives up after 3 nights too: it can not block the queue for ever', async () => {
    const compare = async () => { calls.compare = (calls.compare || 0) + 1; return {}; };
    const thumbs = async () => { throw Object.assign(new Error('boom'), { name: 'TypeError' }); };
    const orig = db.update;
    // the store of the finished review fails every time (bad data, a column gone, ...)
    const broken = () => { db.update = async (t, f, patch) => { if (t === 'cv_reviews' && patch.status === 'done') throw new Error('db said no'); return orig(t, f, patch); }; };
    broken();
    try {
      assert.equal((await run({ compare, thumbs }, NOW)).state, 'error');
      assert.equal(calls.watch.length, 8);
      assert.equal((await run({ compare, thumbs }, NOW + DAY)).state, 'error');
      assert.equal(calls.watch.length, 8, 'watched videos are never watched again');
      const r = await run({ compare, thumbs }, NOW + 2 * DAY);
      assert.equal(r.state, 'failed');
      assert.equal(tables.cv_reviews[0].status, 'failed');
      assert.match(tables.cv_reviews[0].error, /Scoring failed in 3 nights/);
    } finally { db.update = orig; }
    calls.gather = [];
    await run({}, NOW + 2 * DAY + 1800e3);
    assert.deepEqual(calls.gather, [c2.url], 'the queue moves on');
  });

  test('paused on a billing error: no review row, no watch, the state is remembered; a start failure is stored', async () => {
    const r = await run({ probe: async () => ({ ok: false, code: 'billing' }) });
    assert.deepEqual(r, { state: 'paused', detail: 'auto reviews paused: Gemini credits are used up' });
    assert.equal(tables.cv_reviews.length, 0);
    assert.equal(calls.gather.length + calls.watch.length, 0);
    const st = tables.cv_settings.find((s) => s.k === 'review_state').v.gemini;
    assert.deepEqual([st.ok, st.code], [false, 'billing']);
    assert.equal(R.pausedText('billing'), 'Auto reviews are paused: Gemini credits are used up.');
    assert.equal((await run({ probe: async () => ({ ok: false, code: 'quota' }) })).state, 'paused');
    const bad = await run({ gather: async () => { throw new H.HttpError(400, { error: 'channel_not_found', message: 'Could not open that channel.' }); } });
    assert.equal(bad.state, 'failed');
    assert.deepEqual([tables.cv_reviews[0].status, tables.cv_reviews[0].auto, tables.cv_reviews[0].channel_id], ['failed', true, c1.id]);
    assert.equal(tables.cv_settings.find((s) => s.k === 'review_state').v.gemini.ok, true);
    const refused = await run({ gather: async () => { throw new H.HttpError(502, { error: 'youtube_refused', message: 'YouTube refused the feed request (429).' }); } });
    assert.equal(refused.state, 'error');
    assert.equal(tables.cv_reviews.length, 1, 'a YouTube refusal stores nothing');
  });

  test('auto reviews never use up a person’s daily cap; the page can not drive an auto review', async () => {
    auth.invalidateKey();
    auth.invalidateSession();
    tables.cv_keys = [{ id: K_ADMIN, name: 'admin', role: 'admin', team_id: null, key_hash: 'x', perms: {} }];
    tables.cv_sessions = [];
    for (let i = 0; i < 20; i++) tables.cv_reviews.push(rev(c1, 0, { by_key: null, by_name: 'Auto', created_at: new Date().toISOString() }));
    const sid = uuid(), exp = Math.floor(Date.now() / 1000) + 3600;
    tables.cv_sessions.push({ id: sid, key_id: K_ADMIN, expires_at: new Date(exp * 1000).toISOString(), revoked_at: null });
    const cookie = `cv_s=${auth.signCookie(sid, exp)}`;
    const realFetch = globalThis.fetch;
    globalThis.fetch = async () => { throw new Error('no network in tests'); };
    try {
      const s = await call(H.handleRequest, { method: 'POST', url: '/api/review/start', body: { channel: '@somebody' }, headers: { cookie } });
      assert.notEqual(s.json.error, 'review_cap', '20 auto reviews today do not count');
      const id = uuid();
      tables.cv_reviews.push({ id, ref: 'x', auto: true, status: 'running', team_id: null, sample: [{ id: 'vid00000001', title: 'V' }], created_at: new Date().toISOString() });
      const w = await call(H.handleRequest, { method: 'POST', url: `/api/review/${id}/watch`, body: { video: 'vid00000001' }, headers: { cookie } });
      assert.deepEqual([w.status, w.json.error], [409, 'auto_review']);
      const f = await call(H.handleRequest, { method: 'POST', url: `/api/review/${id}/finish`, body: {}, headers: { cookie } });
      assert.deepEqual([f.status, f.json.error], [409, 'auto_review']);
    } finally { globalThis.fetch = realFetch; }
  });

  test('cron route: CRON_SECRET only (a signed-in admin cannot start a job for every workspace); one cv_activity row per workspace per run', async () => {
    auth.invalidateKey();
    auth.invalidateSession();
    tables.cv_sessions = [];
    assert.equal((await call(H.handleRequest, { url: '/api/cron/review' })).status, 401);
    assert.equal((await call(H.handleRequest, { url: '/api/cron/policy', headers: { authorization: 'Bearer wrong' } })).status, 401);
    const admin = makeOrg(tables, 'Cron admin');
    for (const p of ['review', 'refresh', 'research', 'policy']) {
      assert.equal((await call(H.handleRequest, { url: `/api/cron/${p}`, headers: admin.headers })).status, 401, `${p}: an admin session is not the scheduler`);
    }
    tables.cv_orgs = tables.cv_orgs.filter((o) => o.id !== admin.id);
    tables.cv_keys = [];
    tables.cv_sessions = [];
    tables.cv_ai_keys = []; // this workspace has no Gemini key
    K.invalidateAiKeys();
    const r = await call(H.handleRequest, { url: '/api/cron/review', headers: { authorization: 'Bearer test-cron' } });
    assert.equal(r.status, 200);
    assert.deepEqual([r.json.orgs, r.json.done, r.json.failed], [1, 1, 0]);
    assert.deepEqual([r.json.results[0].org, r.json.results[0].ok, r.json.results[0].state], [TEST_ORG, true, 'paused']);
    assert.equal(r.json.results[0].detail, undefined, 'the scheduler\'s answer carries no channel name or reason text');
    const rows = tables.cv_activity.filter((a) => a.action === 'cron_review');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].org_id, TEST_ORG);
    assert.equal(rows[0].detail, 'auto reviews paused: the Gemini key is not set');
    assert.equal(tables.cv_reviews.length, 0);
  });

  test('alert: High opens review_risk through the normal alert sync, a later Low clears it; policy notes reach the report', async () => {
    tables.cv_policy_pages.push({ url: 'u1', title: 'Advertiser-friendly content guidelines', changed_at: new Date(Date.now() - 2 * DAY).toISOString(), summary: '- one\n- two\n- three' },
      { url: 'u2', title: 'Old change', changed_at: new Date(Date.now() - 40 * DAY).toISOString(), summary: 'x' }, { url: 'u3', title: 'Never', changed_at: null });
    const r = await run({ watch: async ({ video }) => slop(video), thumbs: async () => ({ same_layout: true, distinct_types: 1 }) });
    assert.match(r.level, /High/);
    const ch = tables.cv_channels[0];
    assert.equal(ch.review_level, r.level);
    assert.equal(ch.review_flag, 'Generic or repetitive');
    const open = () => tables.cv_alerts.filter((a) => a.channel_id === c1.id && a.kind === 'review_risk' && !a.handled_at);
    assert.equal(open().length, 1);
    assert.deepEqual([open()[0].severity, open()[0].message], ['warn', `${r.level} risk in the monetization review: Generic or repetitive`]);
    assert.deepEqual(tables.cv_reviews[0].evidence.policyNotes.map((x) => x.title), ['Advertiser-friendly content guidelines'], 'only a change of the last 30 days');
    // a later clean review of the same channel
    const r2 = await run({}, NOW + 8 * DAY);
    assert.equal(calls.gather.at(-1), c2.url);
    const r3 = await run({}, NOW + 8 * DAY);
    assert.deepEqual([calls.gather.at(-1), r2.state], [c1.url, 'done']);
    assert.match(r3.level, /^(Low|Moderate)$/);
    assert.equal(open().length, 0, 'cleared by the Low / Moderate review');
    assert.ok(H.SNOOZE_KINDS.includes('review_risk'), '"Handled" by a person lasts 14 days');
  });

  test('computeAlerts: review_risk only for High / Very high, never for sold or banned channels, can be switched off', () => {
    const kinds = (c, s) => AL.computeAlerts({ has_2fa: true, ...c }, [], s).map((a) => a.kind);
    assert.deepEqual(kinds({ review_level: 'Very high', review_flag: 'Reused content' }), ['review_risk']);
    assert.deepEqual(kinds({ review_level: 'High' }), ['review_risk']);
    assert.equal(AL.computeAlerts({ has_2fa: true, review_level: 'High' })[0].message, 'High risk in the monetization review: no single label');
    for (const lv of ['Moderate', 'Low', 'Incomplete', null]) assert.deepEqual(kinds({ review_level: lv }), []);
    assert.deepEqual(kinds({ review_level: 'High', status: 'banned' }), []);
    assert.deepEqual(kinds({ review_level: 'High' }, { reviewRisk: false }), []);
  });
});

/* ---------- dashboard scope ---------- */

describe('review dashboard (GET /api/review)', () => {
  let tables, a1, b1;
  const as = (keyId) => {
    const sid = uuid(), exp = Math.floor(Date.now() / 1000) + 3600;
    tables.cv_sessions.push({ id: sid, key_id: keyId, expires_at: new Date(exp * 1000).toISOString(), revoked_at: null });
    return { cookie: `cv_s=${auth.signCookie(sid, exp)}` };
  };
  beforeEach(() => {
    auth.invalidateKey();
    auth.invalidateSession();
    H.invalidateSettings();
    K.invalidateAiKeys();
    a1 = chan('Brick Builders', { status: 'monetized' });
    b1 = chan('Guitar in 10', { team_id: TEAM_B });
    const ago = (d) => new Date(Date.now() - d * DAY).toISOString();
    tables = mockDb(db, {
      cv_keys: [{ id: K_A, name: 'team a', role: 'team', team_id: TEAM_A, key_hash: 'x1', perms: {} }, { id: K_ADMIN, name: 'admin', role: 'admin', team_id: null, key_hash: 'x4', perms: {} }],
      cv_teams: [{ id: TEAM_A, name: 'Hamza' }, { id: TEAM_B, name: 'Ayesha' }],
      cv_channels: [a1, b1, chan('Tiny A', { subs: 10 })],
      cv_reviews: [
        { ...rev(a1, 0), created_at: ago(2), level: 'Very high', percent: 88, evidence: { violations: [{ label: 'Generic or repetitive', status: 'flag', fix: 'Change the structure, not the paint. More.' }] } },
        { ...rev(b1, 0), created_at: ago(1), level: 'High', percent: 75, evidence: { violations: [{ label: 'Reused content', status: 'flag', fix: 'Keep proof. More.' }] } },
        { id: uuid(), ref: '@held', team_id: TEAM_A, status: 'pending', created_at: ago(0) },
      ],
      cv_policy_pages: [{ url: P.POLICY_PAGES[4].url, title: 'x', checked_at: ago(0), changed_at: ago(2), summary: '- a', text: 'SECRET LONG TEXT', prev_text: 'OLD' }],
      cv_sessions: [], cv_settings: [], cv_activity: [], cv_alerts: [], cv_stats: [],
    });
  });

  test('a team key sees only its team; the policy watch and the Gemini-off state are there for everyone', async () => {
    const r = await call(H.handleRequest, { url: '/api/review', headers: as(K_A) });
    assert.equal(r.status, 200);
    const d = r.json;
    assert.deepEqual(d.needsFixing.map((x) => [x.title, x.level, x.team, x.flagged, x.fix]), [['Brick Builders', 'Very high', 'Hamza', 'Generic or repetitive', 'Change the structure, not the paint.']]);
    assert.deepEqual(d.reviews.map((x) => x.title), ['Brick Builders']);
    assert.deepEqual(d.ours.map((x) => x.title), ['Brick Builders', 'Tiny A']);
    assert.deepEqual([d.stats.watched, d.stats.atRisk, d.stats.weekDone], [1, 1, 1]);
    assert.deepEqual(d.queue.map((q) => [q.title, q.tag, q.night >= 4]), [['Brick Builders', 'monetized', true]], 'reviewed 2 days ago: next turn in 5 days');
    assert.equal(d.policy.length, 6, 'always the six pages');
    assert.deepEqual(Object.keys(d.policy[4]).sort(), ['changed_at', 'checked_at', 'summary', 'title', 'url']);
    assert.equal(d.policy[4].title, 'Advertiser-friendly content guidelines');
    assert.equal(d.policy[0].checked_at, null, 'not read yet');
    assert.ok(!JSON.stringify(d).includes('SECRET LONG TEXT'));
    assert.deepEqual(d.gemini, { ok: false, reason: 'Auto reviews are paused: the Gemini key is not set.' });
    assert.equal(d.stats.next.state, 'paused');
    assert.ok(!JSON.stringify(d).includes('Guitar in 10'));
  });

  test('a team key sees its channels at their place in the ONE shared queue, never another team’s rows', async () => {
    // four never-reviewed monetized channels of team B are ahead (2 a night): team A's new channel is on night 2
    const names = ['Coffee Lab', 'Chess Corner', 'Puppy School', 'Bike Fix Garage'];
    for (const t of names) tables.cv_channels.push(chan(t, { team_id: TEAM_B, status: 'monetized' }));
    tables.cv_channels.push(chan('Zebra Crafts', { status: 'monetized' }));
    const d = (await call(H.handleRequest, { url: '/api/review', headers: as(K_A) })).json;
    assert.deepEqual(d.queue.map((q) => [q.title, q.night]).slice(0, 1), [['Zebra Crafts', 2]]);
    assert.ok(d.queue.every((q) => ['Zebra Crafts', 'Brick Builders'].includes(q.title)));
    for (const t of names) assert.ok(!JSON.stringify(d).includes(t), t);
  });

  test('admin sees every team; a remembered billing error pauses the queue without a paid call', async () => {
    tables.cv_ai_keys = [{ ...geminiKey(), status: 'billing' }]; // the saved key is out of credits (tried again after 6 h)
    K.invalidateAiKeys();
    tables.cv_settings.push({ k: 'review_state', v: { gemini: { ok: false, code: 'billing', at: new Date().toISOString() } } });
    const realFetch = globalThis.fetch;
    let fetched = 0;
    globalThis.fetch = async () => { fetched++; throw new Error('no network in tests'); };
    try {
      const d = (await call(H.handleRequest, { url: '/api/review', headers: as(K_ADMIN) })).json;
      assert.deepEqual(d.needsFixing.map((x) => x.title), ['Brick Builders', 'Guitar in 10']);
      assert.equal(d.needsFixing[1].team, 'Ayesha');
      assert.equal(d.total, 2, 'a pending place is not a review');
      assert.deepEqual(d.gemini, { ok: false, reason: 'Auto reviews are paused: Gemini credits are used up.' });
      assert.equal(fetched, 0);
      assert.equal(d.perNight, 2);
    } finally { globalThis.fetch = realFetch; }
  });
});

/* ---------- policy watch ---------- */

describe('policy watch', () => {
  const para = (i) => `Paragraph ${i}: channels must add significant original commentary to reused material, every single time.`;
  const page = (extra = '') => `<html><head><title>x</title><script>var a = "<p>not this</p>";</script></head><body><header><nav><a>Help Center</a></nav></header>
    <section class="article-container"><h1>Channel   monetization&nbsp;policies</h1><p>${para(1)}</p><ul><li>Reused &amp; repetitive content</li><li>${para(2)}</li></ul>
    <h2>What we check</h2><p>${para(3)}</p><p>${para(4)}</p><p>${para(5)}</p>${extra}</section>
    <div class="article-survey"><p>Was this helpful?</p><button>Yes</button></div><footer><p>©2026 Google</p></footer></body></html>`;

  test('extractArticle: the article only, headings and list items kept, entities and whitespace made plain', () => {
    const t = P.extractArticle(page());
    const lines = t.split('\n');
    assert.equal(lines[0], '# Channel monetization policies');
    assert.ok(lines.includes('- Reused & repetitive content'));
    assert.ok(lines.includes('# What we check'));
    assert.ok(!/not this|Help Center|Was this helpful|Google|<|>/.test(t));
    assert.equal(P.normalise(' a   b​ \r\n\r\n  c '), 'a b\nc');
  });

  test('decide: baseline, same, trivial change ignored, real change keeps the old text', () => {
    const t1 = P.extractArticle(page());
    const base = P.decide(null, t1, 1000);
    assert.equal(base.kind, 'baseline');
    assert.equal(base.patch.changed_at, null, 'the first read is never a change');
    const old = { ...base.patch };
    assert.equal(P.decide(old, t1, 2000).kind, 'same');
    const tiny = P.decide(old, t1.replace('Paragraph 3', 'Paragraph 3 (updated 9 Dec)'), 3000);
    assert.equal(tiny.kind, 'trivial');
    assert.deepEqual(Object.keys(tiny.patch).sort(), ['checked_at', 'error'], 'hash and text stay: small edits add up against the baseline');
    assert.ok(P.diffSize('a\nShort date line 1 Dec\nz', 'a\nShort date line 9 Dec\nz') < 5, 'only the part that differs inside a line counts');
    const t2 = P.extractArticle(page('<p>New rule: mass-produced videos made from one template are not eligible for monetization.</p>'));
    const ch = P.decide(old, t2, 4000);
    assert.equal(ch.kind, 'changed');
    assert.deepEqual([ch.patch.prev_text, ch.patch.changed_at, ch.patch.hash], [t1, new Date(4000).toISOString(), P.hashText(t2)]);
    assert.deepEqual(P.lineDiff(t1, t2), { removed: [], added: ['New rule: mass-produced videos made from one template are not eligible for monetization.'] });
  });

  test('checkPolicies: baseline run, then one real change (summary by Claude, its failure is harmless), a fetch failure keeps the row', async () => {
    const tables = mockDb(db, { cv_policy_pages: [] });
    const text = (url, extra = '') => P.extractArticle(page(`<p>Page ${url}</p>${extra}`));
    // cv_policy_pages is a global table: a workspace may read it, only system mode (the cron) writes it
    await assert.rejects(db.insert('cv_policy_pages', [{ url: 'https://example.com/x', title: 'x' }]), /global table/);
    await assert.rejects(db.update('cv_policy_pages', { url: 'https://example.com/x' }, { title: 'y' }), /global table/);
    assert.deepEqual(await db.select('cv_policy_pages', 'select=*'), [], 'reading is allowed');
    const asWorkspace = await P.checkPolicies({ now: 500, fetchPage: async (u) => text(u), summarise: async () => null });
    assert.deepEqual([asWorkspace.checked, asWorkspace.failed, tables.cv_policy_pages.length], [0, 6, 0], 'a workspace cannot write the shared pages');
    const first = await asSystem(() => P.checkPolicies({ now: 1000, fetchPage: async (u) => text(u), summarise: async () => { throw new Error('must not be called'); } }));
    assert.deepEqual([first.checked, first.baseline, first.changed, first.failed], [6, 6, 0, 0]);
    assert.equal(tables.cv_policy_pages.length, 6);
    assert.ok(tables.cv_policy_pages.every((r) => r.changed_at === null && r.hash && r.title));
    const [u0, u1, u2] = P.POLICY_PAGES.map((p) => p.url);
    const seen = [];
    const second = await asSystem(() => P.checkPolicies({
      now: 5000,
      fetchPage: async (u) => {
        if (u === u0) return text(u, '<p>A whole new paragraph about inauthentic content and what it means for channels.</p>');
        if (u === u1) throw new Error('HTTP 503');
        if (u === u2) return text(u, '<p>tiny</p>');
        return text(u);
      },
      summarise: async (x) => { seen.push(x.title); return '- a\n- b\n- c'; },
    }));
    assert.deepEqual([second.checked, second.changed, second.failed, second.titles], [5, 1, 1, ['Channel monetization policies']]);
    assert.deepEqual(seen, ['Channel monetization policies']);
    const row = (u) => tables.cv_policy_pages.find((r) => r.url === u);
    assert.deepEqual([row(u0).changed_at, row(u0).summary, row(u0).prev_text], [new Date(5000).toISOString(), '- a\n- b\n- c', text(u0)]);
    assert.deepEqual([row(u1).error, row(u1).checked_at, row(u1).hash], ['HTTP 503', new Date(1000).toISOString(), P.hashText(text(u1))], 'old row kept, only the error noted');
    assert.deepEqual([row(u2).changed_at, row(u2).hash], [null, P.hashText(text(u2))], 'a change under 40 characters is ignored');
    // Claude failing never fails the check
    const third = await asSystem(() => P.checkPolicies({ now: 9000, fetchPage: async (u) => text(u, u === P.POLICY_PAGES[3].url ? '<p>Another long new paragraph that clearly changes the policy text.</p>' : ''), summarise: async () => { throw new Error('claude down'); } }));
    assert.equal(third.changed >= 1, true);
    assert.equal(row(P.POLICY_PAGES[3].url).summary, null);
    assert.equal(row(u1).error, null, 'a good read clears the error');
  });

  test('the global policy cron never calls an AI: the summary is made from the diff, with no key and no network; policyNotes keeps 30 days', async () => {
    assert.equal(P.claudeText, undefined, 'no Claude call left in the policy module');
    assert.equal(P.summariseChange, undefined);
    const src = (await import('node:fs')).readFileSync(new URL('../lib/policy.js', import.meta.url), 'utf8');
    assert.ok(!/ANTHROPIC|api\.anthropic\.com|x-api-key|ai-keys/.test(src), 'no AI key is reachable from the policy module');
    const realFetch = globalThis.fetch;
    let fetched = 0;
    globalThis.fetch = async () => { fetched++; throw new Error('no network in tests'); };
    try {
      const sum = P.diffSummary({ prev: 'A\nOld rule about reused content.\nB', text: 'A\nB\n# New rule\n- mass-produced videos made from one template are not eligible.' });
      assert.deepEqual(sum.split('\n'), [
        '- 2 lines added, 1 line removed. Open the page to read the new text.',
        '- New: "mass-produced videos made from one template are not eligible."',
        '- Removed: "Old rule about reused content."',
      ]);
      assert.equal(P.diffSummary({ prev: 'same', text: 'same' }), null);
      assert.ok(P.diffSummary({ prev: '', text: 'x'.repeat(5000) }).length < 400, 'a long line is cut');
      // the default of the daily check is that diff summary
      const tables = mockDb(db, { cv_policy_pages: [] });
      const body = (extra = '') => `Policy page. ${'Channels must add original commentary to reused material. '.repeat(10)}${extra}`;
      await asSystem(() => P.checkPolicies({ now: 1000, fetchPage: async () => body() }));
      await asSystem(() => P.checkPolicies({ now: 5000, fetchPage: async (u) => body(u === P.POLICY_PAGES[0].url ? '\nNew: inauthentic content made from one template is not eligible for monetization.' : '') }));
      const row = tables.cv_policy_pages.find((r) => r.url === P.POLICY_PAGES[0].url);
      assert.match(row.summary, /^- 1 line added, 0 lines removed\./);
      assert.match(row.summary, /inauthentic content made from one template/);
      assert.equal(fetched, 0);
    } finally { globalThis.fetch = realFetch; }
    const now = Date.parse('2026-12-10T00:00:00Z');
    const notes = P.policyNotes([{ title: 'A', changed_at: '2026-12-01T00:00:00Z', summary: 's' }, { title: 'B', changed_at: '2026-11-01T00:00:00Z' }, { title: 'C', changed_at: null }], now);
    assert.deepEqual(notes.map((x) => x.title), ['A']);
  });
});

describe('vercel.json crons', () => {
  test('review at 21:00 + 21:30 UTC (the slots the queue plans with), policy at 20:30 UTC; no path/time twice', async () => {
    const { readFileSync } = await import('node:fs');
    const crons = JSON.parse(readFileSync(new URL('../vercel.json', import.meta.url), 'utf8')).crons;
    const of = (p) => crons.filter((c) => c.path === p).map((c) => c.schedule);
    assert.deepEqual(of('/api/cron/review'), A.RUN_SLOTS_UTC.map(([h, m]) => `${m} ${h} * * *`));
    assert.deepEqual(of('/api/cron/policy'), ['30 20 * * *']);
    assert.equal(new Set(crons.map((c) => c.path + c.schedule)).size, crons.length);
  });
});
