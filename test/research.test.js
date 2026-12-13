// Research (lib/research.js): scoring vs each channel's own median, trigger-word lift, price bands, title matches,
// admin-only routes.
import { describe, test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { setTestEnv, mockDb, call } from './helpers.js';

setTestEnv();
const { db } = await import('../lib/db.js');
const auth = await import('../lib/auth.js');
const { handleRequest, invalidateSettings } = await import('../lib/handler.js');
const R = await import('../lib/research.js');
const yt = await import('../lib/youtube.js');

const NOW = Date.parse('2026-11-30T12:00:00Z');
const ago = (d) => new Date(NOW - d * 86400e3).toISOString();
let n = 0;
const vid = (title, views, days = 10, dur = 600) => ({ id: 'v' + n++, title, views, published: ago(days), dur });

describe('research: numbers', () => {
  test('score = views / channel median, so small and big channels compare fairly', () => {
    const small = { id: 's', title: 'Small', videos: [1, 2, 3, 4, 5].map((i) => vid('cheap house ' + i, 1000)).concat([vid('fixer upper mansion', 9000)]) };
    const big = { id: 'b', title: 'Big', videos: [1, 2, 3, 4, 5].map((i) => vid('cheap house ' + i, 100000)).concat([vid('fixer upper castle', 900000)]) };
    const s = R.computeStats([small, big], NOW);
    assert.equal(s.totals.scored, 12);
    assert.equal(s.totals.hits, 2);
    assert.deepEqual(s.top.slice(0, 2).map((v) => v.score), [9, 9]);
    const fixer = s.boost.find((t) => t.term === 'fixer' || t.term === 'fixer upper');
    assert.equal(fixer, undefined, 'needs at least 4 videos');
  });

  test('young videos are not scored; channels with under 5 scored videos are skipped', () => {
    const ch = { id: 'c', title: 'C', videos: [vid('a b c', 10, 1), vid('a b c d', 10, 2), vid('x y z', 100), vid('x y', 100), vid('q', 100)] };
    const s = R.computeStats([ch], NOW);
    assert.equal(s.totals.scored, 0);
    assert.equal(s.channels[0].scored, 0);
  });

  test('trigger words: lift vs the niche, numbers ignored, nested phrases merged', () => {
    const videos = [];
    for (let i = 0; i < 6; i++) videos.push(vid(`Fixer upper farmhouse for sale $${(40 + i) * 1000}`, 8000));
    for (let i = 0; i < 14; i++) videos.push(vid(`Luxury pool home tour ${i}`, 1000));
    for (let i = 0; i < 10; i++) videos.push(vid(`Old house walk ${i}`, 2000));
    const s = R.computeStats([{ id: 'a', title: 'A', videos }], NOW);
    const terms = s.boost.map((t) => t.term);
    assert.ok(terms.includes('fixer') || terms.includes('fixer upper'));
    assert.ok(!(terms.includes('fixer') && terms.includes('upper')), 'fixer + upper travel together: one finding');
    assert.ok(s.drag.some((t) => t.term === 'luxury' || t.term === 'luxury pool'));
    assert.ok(!terms.some((t) => /^\$?\d+$/.test(t)), 'bare numbers are not trigger words');
    const band = s.patterns.find((p) => p.label === 'Price under $50K');
    assert.equal(band.n, 6);
    assert.ok(band.lift > 1.5);
  });

  test('priceOf + words', () => {
    assert.equal(R.priceOf('This House Is $8,900 (Plus 9 More)'), 8900);
    assert.equal(R.priceOf('$50K farmhouse'), 50000);
    assert.equal(R.priceOf('A $1.2 million castle'), 1200000);
    assert.equal(R.priceOf('no price'), null);
    assert.deepEqual(R.words("It's a $50,000 Fixer-Upper!"), ["it's", 'a', '$50000', 'fixer', 'upper']);
  });

  test('titleMatches finds measured words and patterns in a new title', () => {
    const stats = { boost: [{ term: 'fixer', lift: 4 }], drag: [{ term: 'luxury', lift: 0.4 }], patterns: [{ label: 'Price in the title ($)', lift: 1.4 }, { label: 'Question mark', lift: 0.7 }] };
    const m = R.titleMatches('Luxury fixer for $90K', stats);
    assert.deepEqual(m.boost.map((x) => x.term), ['fixer']);
    assert.deepEqual(m.drag.map((x) => x.term), ['luxury']);
    assert.deepEqual(m.patterns.map((x) => x.label), ['Price in the title ($)']);
  });

  test('parseVideoCards reads both the page and the continuation view-count shapes', () => {
    const page = '"lockupViewModel":{"x":"/vi/AAAAAAAAAAA/hq.jpg","thumbnailBadgeViewModel":{"text":"12:05"},"title":{"content":"House A"},"metadataParts":[{"text":{"content":"6.2K"},"accessibilityLabel":"6.2 thousand views"},{"text":{"content":"5d ago"},"accessibilityLabel":"5 days ago"}]}';
    const cont = '"lockupViewModel":{"x":"/vi/BBBBBBBBBBB/hq.jpg","thumbnailBadgeViewModel":{"text":"1:02:03"},"title":{"content":"House B"},"metadataParts":[{"text":{"content":"658 views"}},{"text":{"content":"5 months ago"},"accessibilityLabel":"5 months ago"}]}';
    const v = yt.parseVideoCards(page + cont, NOW);
    assert.equal(v.length, 2);
    assert.deepEqual([v[0].views, v[0].dur, v[1].views, v[1].dur], [6200, 725, 658, 3723]);
    assert.equal(v[0].published.slice(0, 10), '2026-11-25');
  });
});

describe('research: routes', () => {
  const K_ADMIN = 'dddddddd-0000-4000-8000-0000000000ad';
  const K_TEAM = 'dddddddd-0000-4000-8000-0000000000a1';
  let tables;
  beforeEach(() => {
    auth.invalidateKey();
    auth.invalidateSession();
    invalidateSettings();
    tables = mockDb(db, {
      cv_settings: [],
      cv_teams: [{ id: 'aaaaaaaa-0000-4000-8000-0000000000a1', name: 'Alpha' }],
      cv_keys: [
        { id: K_ADMIN, name: 'admin', role: 'admin', team_id: null, key_hash: 'x1', perms: {} },
        { id: K_TEAM, name: 'team a', role: 'team', team_id: 'aaaaaaaa-0000-4000-8000-0000000000a1', key_hash: 'x2', perms: { edit: true } },
      ],
      cv_sessions: [],
      cv_activity: [],
      cv_channels: [{ id: 'cccccccc-0000-4000-8000-0000000000aa', title: 'Mine', niche: 'Cabins', archived_at: null }],
      cv_competitors: [{ id: crypto.randomUUID(), niche: 'Cabins', url: 'https://www.youtube.com/@x', title: 'X', videos: [] }],
      cv_research: [],
    });
  });
  const as = (keyId) => {
    const sid = crypto.randomUUID();
    const exp = Math.floor(Date.now() / 1000) + 3600;
    tables.cv_sessions.push({ id: sid, key_id: keyId, expires_at: new Date(exp * 1000).toISOString(), revoked_at: null });
    return { cookie: `cv_s=${auth.signCookie(sid, exp)}` };
  };
  const api = (h, method, url, body) => call(handleRequest, { method, url, body, headers: h });

  test('team keys: only niches mapped to their channels, no writes; admin lists niches + own niches', async () => {
    const t = await api(as(K_TEAM), 'GET', '/api/research');
    assert.equal(t.status, 200);
    assert.deepEqual(t.json.niches, [], 'no niche is mapped to the team yet');
    assert.equal((await api(as(K_TEAM), 'GET', '/api/research/niche?key=cabins')).status, 404);
    assert.equal((await api(as(K_TEAM), 'POST', '/api/research/own', { niche: 'cabins', own: ['Cabins'] })).status, 403);
    assert.equal((await api(as(K_TEAM), 'POST', '/api/research/brief', { niche: 'cabins' })).status, 403);
    const r = await api(as(K_ADMIN), 'GET', '/api/research');
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.niches.map((x) => [x.key, x.competitors]), [['cabins', 1]]);
    assert.deepEqual(r.json.ownNiches, ['Cabins']);
  });

  test('bad input is refused before any YouTube call', async () => {
    const h = as(K_ADMIN);
    assert.equal((await api(h, 'POST', '/api/research/competitors', { niche: '', url: 'https://www.youtube.com/@x' })).json.error, 'niche_required');
    assert.equal((await api(h, 'POST', '/api/research/competitors', { niche: 'Cabins', url: 'not a link' })).json.error, 'invalid_url');
    assert.equal((await api(h, 'POST', '/api/research/check', { niche: 'cabins', title: 'abc' })).json.error, 'title_required');
  });

  test('used titles: saved once per niche; a team cannot log into a niche it cannot see', async () => {
    tables.cv_research_used = [];
    const h = as(K_ADMIN);
    const r = await api(h, 'POST', '/api/research/used', { niche: 'cabins', title: 'This $45K House Has a Secret Room', source: 'idea' });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(tables.cv_research_used.length, 1);
    assert.equal(tables.cv_research_used[0].source, 'idea');
    assert.equal((await api(as(K_TEAM), 'POST', '/api/research/used', { niche: 'cabins', title: 'This $45K House Has a Secret Room' })).status, 404);
  });
});

describe('research: compare with our channels', () => {
  test('gaps = what competitors use (and lifts) that we do not; follow % per own channel', () => {
    const comp = [];
    for (let i = 0; i < 8; i++) comp.push(vid(`Cheap fixer house for $${40 + i}K`, 9000));
    for (let i = 0; i < 12; i++) comp.push(vid(`Plain home walk ${i}`, 1000));
    const stats = R.computeStats([{ id: 'c', title: 'C', videos: comp }], NOW);
    const own = [{ id: 'o', title: 'Ours', team_id: 't', videos: [1, 2, 3, 4, 5, 6].map((i) => vid(`Nice home walk ${i}!`, 500)) }];
    const c = R.computeCompare([{ id: 'c', videos: comp }], own, stats, NOW);
    assert.ok(c.gaps.some((g) => g.label === 'Price in the title ($)' && g.comp === 40 && g.own === 0));
    assert.equal(c.channels[0].follow, 0);
    assert.equal(c.channels[0].team_id, 't');
    assert.deepEqual(R.guessOwnNiches('cabins homes', ['Cabins', 'Cabins UK', 'Finance']), ['Cabins', 'Cabins UK']);
  });
});

describe('research: learning loop (Proven for you)', () => {
  test('works / failed are measured on OUR videos; used titles are matched to the upload and judged after 7 days', () => {
    const videos = [];
    for (let i = 0; i < 4; i++) videos.push(vid(`Cheap cabin for $${30 + i}K in Maine`, 3000, 20 + i));
    for (let i = 0; i < 6; i++) videos.push(vid(`Amazing home tour number ${i}!`, 400, 30 + i));
    for (let i = 0; i < 4; i++) videos.push(vid(`Old farmhouse walk ${i}`, 1000, 40 + i));
    videos.push(vid('This $45K Kentucky House Has a Hidden Basement', 5000, 10));
    videos.push(vid('Nobody Will Buy This $15K Cabin', 900, 2));
    const own = [{ id: 'o1', title: 'Ours', team_id: 't1', videos }];
    const brief = { formulas: [{ pattern: 'This $[price] [state] house has a [secret]' }] };
    const used = [
      { id: 'u1', title: 'This $45K Kentucky House Has a Hidden Basement', created_at: ago(15) },
      { id: 'u2', title: 'Nobody Will Buy This $15K Cabin', created_at: ago(5) },
      { id: 'u3', title: 'A Castle Nobody Ever Saw', created_at: ago(1) },
    ];
    const p = R.computeProven(own, { boost: [], drag: [] }, brief, used, NOW);
    assert.ok(p.works.some((x) => x.label === 'Price in the title ($)' && x.lift > 1.3));
    assert.ok(p.failed.some((x) => x.label === 'Exclamation mark'));
    const by = Object.fromEntries(p.tracked.map((t) => [t.id, t]));
    assert.equal(by.u1.status, 'hit');
    assert.equal(by.u1.channel, 'Ours');
    assert.equal(by.u2.status, 'waiting', 'uploaded 2 days ago: too early to judge');
    assert.equal(by.u3.status, 'not_uploaded');
    assert.deepEqual([p.totals.tracked, p.totals.hits, p.totals.waiting], [3, 1, 2]);
    assert.ok(R.titleSimilarity('8 Cheap Fixer Upper Houses Under $60,000', '8 cheap fixer-upper houses under $60K!') >= 0.6);
    assert.ok(R.titleSimilarity('8 Cheap Fixer Upper Houses', 'Luxury mansion tour') < 0.3);
  });
});
