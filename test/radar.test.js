// Research Pro numbers (lib/radar.js): outliers, missing topics, our hits, slipping channels, scoreboard.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { setTestEnv } from './helpers.js';

setTestEnv();
const R = await import('../lib/radar.js');

const NOW = Date.parse('2026-12-01T12:00:00Z');
const ago = (d) => new Date(NOW - d * 86400e3).toISOString();
const vid = (id, title, views, days) => ({ id, title, views, published: ago(days), dur: 600 });
// a channel whose normal is 10,000 views (10 old videos)
const base = (p) => Array.from({ length: 10 }, (_, i) => vid(p + i, 'Normal house tour number ' + i, 10000, 20 + i * 3));

describe('radar', () => {
  test('outliers = last 14 days at >= 3x the channel normal; covered by us = done; assigned teams shown', () => {
    const comps = [{ id: 'c1', title: 'Porch', videos: [vid('n1', 'Whole Town For Sale for $299K', 90000, 2), vid('n2', 'Old hit cabin', 90000, 40), vid('n3', 'Small lake house', 20000, 3), ...base('a')] }];
    const own = [{ id: 'o1', title: 'Ours', team_id: 't1', videos: [vid('m1', 'Whole Town For Sale', 5000, 1), ...base('b')] }];
    const used = [{ source: 'assign', ref: 'n1', team_id: 't2', title: 'Whole Town For Sale for $299K' }];
    const r = R.computeRadar({ comps, own, used }, NOW);
    assert.deepEqual(r.outliers.map((v) => v.id), ['n1'], 'old hit and 2x video are not outliers');
    assert.equal(r.outliers[0].score, 9);
    assert.equal(r.outliers[0].done, true);
    assert.deepEqual(r.outliers[0].teams, ['t2']);
  });

  test('missing topics: competitor hits in a topic we never made; topic phrases match whole words', () => {
    assert.equal(R.inTopic('Entire TOWN for sale!', ['town for sale']), true);
    assert.equal(R.inTopic('Downtown for sale', ['town for sale']), false);
    const comps = [{ id: 'c1', title: 'Porch', videos: [vid('h1', 'This town for sale is cheap', 50000, 10), vid('h2', 'Another town for sale', 40000, 12), vid('h3', 'Hidden room in a mansion', 60000, 9), vid('h4', 'Secret hidden room house', 45000, 11), ...base('a')] }];
    const own = [{ id: 'o1', title: 'Ours', videos: [vid('m1', 'We found a hidden room', 30000, 15), ...base('b')] }];
    const topics = [{ name: 'Towns for sale', match: ['town for sale'] }, { name: 'Hidden rooms', match: ['hidden room'] }];
    const r = R.computeRadar({ comps, own, topics }, NOW);
    assert.deepEqual(r.topics.map((t) => t.name), ['Towns for sale'], 'we already have a hit on hidden rooms');
    assert.equal(r.topics[0].hits, 2);
    assert.equal(r.topics[0].example.id, 'h1');
  });

  test('our hits (30 days, >= 2x) and slipping channels (last 5 at <= 0.5x, or idle 7+ days)', () => {
    const good = { id: 'g', title: 'Good', team_id: 't1', videos: [vid('w1', 'Big win', 30000, 5), ...base('g')] };
    const down = { id: 'd', title: 'Down', team_id: 't2', videos: [3, 4, 5, 6, 7].map((d) => vid('x' + d, 'Low ' + d, 3000, d)).concat(base('d')) };
    const idle = { id: 'i', title: 'Idle', team_id: 't3', videos: base('i') };
    const r = R.computeRadar({ own: [good, down, idle] }, NOW);
    assert.deepEqual(r.ourHits.map((v) => v.id), ['w1']);
    assert.deepEqual(r.slipping.map((c) => c.ch), ['d', 'i']);
    assert.equal(r.slipping[0].recent, 0.3);
    assert.equal(r.slipping[1].idle, 20);
  });

  test('scoreboard: copies of the last 30 days, hit rate, extra views and money', () => {
    const t = (status, views, med, days = 3) => ({ status, views, med, source: 'assign', at: ago(days) });
    const s = R.scoreOf([t('hit', 50000, 10000), t('hit', 30000, 10000), t('flop', 2000, 10000), t('waiting'), { status: 'hit', source: 'check', at: ago(1) }, t('hit', 90000, 10000, 45)], 12, 2.5, NOW);
    assert.deepEqual([s.copies, s.hits, s.flops, s.waiting, s.rate, s.normalRate], [4, 2, 1, 1, 67, 12]);
    assert.equal(s.extraViews, 60000);
    assert.equal(s.revenue, 150);
  });
});

describe('radar: early outliers + title formats', () => {
  test('snapshots carry over per day of age; a 1-day-old video at 3x the channel usual day-1 views is an early outlier', () => {
    const old = [{ id: 'a', title: 'x', views: 100, published: ago(0), snap: { 0: 100 } }];
    const merged = R.mergeSnaps([{ id: 'a', title: 'x', views: 900, published: ago(1) }], old, NOW);
    assert.deepEqual(merged[0].snap, { 0: 100, 1: 900 });
    // channel learned: day-1 views are usually ~2,000 (4 videos), normal 10,000
    const learned = [1, 2, 3, 4].map((i) => Object.assign(vid('L' + i, 'Learned ' + i, 10000, 20 + i), { snap: { 1: 2000 } }));
    const comps = [{ id: 'c1', title: 'Porch', videos: [vid('e1', 'Fast starter', 7000, 1), vid('e2', 'Slow starter', 2500, 1), ...learned, ...base('a')] }];
    const r = R.computeRadar({ comps }, NOW);
    assert.deepEqual(r.outliers.map((v) => [v.id, v.early, v.score]), [['e1', true, 3.5]]);
    assert.equal(R.expectedAt([], 10000, 1).learned, false);
  });

  test('without learned numbers an early outlier needs 5x the rough curve', () => {
    const comps = [{ id: 'c1', title: 'Porch', videos: [vid('e1', 'Fast', 12000, 1), vid('e2', 'Faster', 16000, 1), ...base('a')] }]; // curve day 1 = 3,000
    const r = R.computeRadar({ comps }, NOW);
    assert.deepEqual(r.outliers.map((v) => v.id), ['e2']);
  });

  test('formats: all fixed phrases needed + number/price rules; lift vs the niche; rising; do we use it', () => {
    const f = { template: '[N] DIRT CHEAP [State] Homes', must: ['dirt cheap'], starts_number: true, price: false };
    assert.equal(R.inFormat('10 DIRT CHEAP Ohio Homes', f), true);
    assert.equal(R.inFormat('DIRT CHEAP Ohio Homes', f), false);
    const fmt = (id, n, views, days) => vid(id, n + ' Dirt Cheap Homes in State ' + id, views, days);
    const comps = [{ id: 'c1', title: 'Porch', videos: [fmt('f1', 10, 40000, 5), fmt('f2', 8, 30000, 10), fmt('f3', 7, 35000, 20), fmt('f4', 9, 25000, 70), ...base('a')] }];
    const own = [{ id: 'o1', title: 'Ours', videos: [vid('m1', '10 Dirt Cheap Homes in Ohio', 9000, 10), ...base('b')] }];
    const r = R.computeRadar({ comps, own, formats: [f, { template: 'Never seen', must: ['nope'] }] }, NOW);
    assert.equal(r.formats.length, 1);
    const x = r.formats[0];
    assert.deepEqual([x.n, x.recent, x.ours, x.example.id], [4, 3, 1, 'f1']);
    assert.ok(x.lift > 2 && x.trend > 2);
  });
});
