// Channel Review rubric (lib/review-rubric.js): pick(), tiers/levels/statuses, and parity with the Python original.
// Parity fixtures (test/fixtures/review/*.json) = the real channel_review.py main() run with network and Gemini mocked.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { setTestEnv } from './helpers.js';

setTestEnv();
const R = await import('../lib/review-rubric.js');
const G = await import('../lib/review-gemini.js');

const CID = 'UCTESTabcdefghijklmnopqr';
const NOW = new Date('2026-12-04T10:00:00Z');
const v = (id, views, publishedAt, title = 'Video about ' + id) => ({ id, title, views, publishedAt });
const fact = (id, kw = {}) => ({ id, title: 'T ' + id, access: 'frames+audio', voice: 'human', voice_evidence: 'breaths', on_camera: true,
  footage: { third_party: 10, ai_generated: 0 }, commentary: 'substantial', cold_open_seconds: 10, section_count: 5, duration_seconds: 600,
  sources_cited: 4, thesis: 'Claim about ' + id, thesis_specific: true, coupling: 'argument', narrative_arc: 'clear', shock_reliance: 'none',
  emotional_manipulation: 'none', title_delivered: 'yes', deceptive_imagery: false, ai_persona: false, sensitive_topic: false, ...kw });
const run = (facts, extra = {}) => R.buildReview({ channel: { id: CID, title: 'Chan', description: 'We test claims.' },
  videos: facts.map((f, i) => v(f.id, 1000 * (i + 1), `2026-11-${String(1 + i * 3).padStart(2, '0')}`, ['Bridges of Lisbon', 'Desert railways', 'Cold war bunkers', 'Ocean liners', 'Salt mines', 'Glass towers', 'Canal locks', 'Ice roads', 'Tram networks', 'Lighthouse keepers'][i])),
  popularCount: 5, facts, chan: {}, thumbs: null, reader: 'gemini-3.8-flash', now: NOW, ...extra });

describe('review rubric', () => {
  test('pyRound is half-to-even on the exact value, like Python round()', () => {
    assert.equal(R.pyRound(12.5), 12);
    assert.equal(R.pyRound(13.5), 14);
    assert.equal(R.pyRound(0.5), 0);
    assert.equal(R.pyRound(0.125, 2), 0.12);
    assert.equal(R.pyRound(0.375, 2), 0.38);
    assert.equal(R.pyRound(2.675, 2), 2.67, '2.675 is really 2.67499..');
    assert.equal(R.pyRound(0.1 + 0.2, 3), 0.3);
  });

  test('pick: ceil(n/2) most viewed, then newest not chosen; ties keep order', () => {
    const vids = [v('a', 50, '2026-01-01'), v('b', 900, '2026-02-01'), v('c', 900, '2026-03-01'), v('d', 10, '2026-11-01'),
      v('e', 400, '2026-11-01'), v('f', 5, '2026-10-01'), v('g', 300, '2026-04-01'), v('h', 1, '2026-09-01'), v('i', 2, '2026-08-01'), v('j', 3, '2026-07-01')];
    assert.deepEqual(R.pick(vids, 8).map((x) => x.id), ['b', 'c', 'e', 'g', 'd', 'f', 'h', 'i']);
    assert.deepEqual(R.pick(vids, 7).map((x) => x.id), ['b', 'c', 'e', 'g', 'd', 'f', 'h']);
    assert.deepEqual(R.pick(vids, 3).map((x) => x.id), ['b', 'c', 'd'], 'n=3 -> 2 top + 1 newest (d before e: same date, merge order)');
    assert.deepEqual(R.pick(vids.slice(0, 2), 2).map((x) => x.id), ['b', 'a']);
  });

  test('clean channel -> Low, nothing raised, all four labels clear', () => {
    const facts = ['a', 'b', 'c', 'd', 'e', 'f'].map((id, i) => fact(id, { cold_open_seconds: [5, 40, 12, 90, 20, 60][i], section_count: [3, 9, 5, 12, 4, 7][i],
      duration_seconds: [300, 1500, 700, 2400, 500, 1100][i], sources_cited: [1, 12, 4, 20, 2, 8][i] }));
    const { score, evidence } = run(facts);
    assert.equal(score.level, 'Low');
    assert.equal(score.tier, 'Low');
    assert.equal(score.label, 'No policy label');
    assert.equal(evidence.hitNote.percent, 7);
    assert.deepEqual(evidence.hitNote.raised, []);
    assert.deepEqual(evidence.violations.map((x) => x.status), ['clear', 'clear', 'clear', 'clear', 'unseen']);
    assert.ok(evidence.hitNote.lowered.includes('a real presenter on camera'));
    assert.equal(evidence.linkReview.screening.classification, 'Authentic');
    assert.equal(evidence.linkReview.reviewedOn, '2026-12-04');
    assert.deepEqual(evidence.facts[0], { id: 'a', voice: 'human', on_camera: true, footage: { third_party: 10, ai_generated: 0 }, commentary: 'substantial' });
  });

  test('templated AI channel -> High / Very high with the right labels', () => {
    const ai = (id, tp) => fact(id, { voice: 'synthetic', voice_evidence: 'uniform TTS', on_camera: false, commentary: 'none', footage: { third_party: tp, ai_generated: 90 },
      thesis: 'none', thesis_specific: false, coupling: 'wallpaper', cold_open_seconds: 3, section_count: 5, duration_seconds: 600, sources_cited: 1 });
    const ids = ['a', 'b', 'c', 'd', 'e', 'f'];
    // moderate footage: flags come from repetition/genericity, capped at High
    const high = run(ids.map((id) => ai(id, 30)), { thumbs: { same_layout: true, distinct_types: 1 } });
    assert.equal(high.score.level, 'High');
    assert.equal(high.score.action, 'Apply label');
    assert.equal(high.score.label, 'Generic or repetitive');
    assert.equal(high.evidence.violations[0].status, 'flag');
    assert.equal(high.evidence.hitNote.percent, 75);
    assert.ok(high.evidence.hitNote.raised.some((x) => x.startsWith('visuals and voice are AI-made throughout (90% AI imagery')));
    assert.ok(high.evidence.hitNote.raised.includes('thumbnails share one layout'));
    assert.equal(high.evidence.linkReview.screening.classification, 'Synthetic');
    // mostly third-party footage with no commentary -> reuse >= 0.70 -> Very high
    const vh = run(ids.map((id) => ai(id, 80)));
    assert.equal(vh.score.level, 'Very high');
    assert.equal(vh.score.tier, 'Severe');
    assert.equal(vh.score.label, 'Reused content');
    assert.equal(vh.evidence.violations[1].status, 'flag');
    assert.equal(vh.evidence.hitNote.percent, 90);
    assert.deepEqual(vh.evidence.linkReview.suggestedLabels, [{ label: 'Reused content', reason: 'Risk tier Severe under the fixed rubric.' }]);
  });

  test('watch mode is never Incomplete; non-numeric footage counts as missing; failed sheets are skipped', () => {
    const facts = [fact('a', { footage: { third_party: '40%', ai_generated: 'lots' } }), fact('b', { footage: null }), fact('c', { footage: [1] }),
      { _error: 'HTTP 500: x', id: 'd', title: 'T d' }];
    const { score, evidence } = run(facts);
    assert.notEqual(score.level, 'Incomplete');
    assert.deepEqual(score.unchecked, []);
    assert.equal(score.n, 3);
    assert.deepEqual(score.per_video.map((p) => p.third_party), [0, 0, 0]);
    assert.deepEqual(evidence.facts[0].footage, { third_party: null, ai_generated: null });
    assert.ok(evidence.violations.slice(0, 4).every((x) => x.status !== 'nodata'));
    assert.deepEqual(evidence.checks.at(-1).evidence, ['d: HTTP 500: x']);
    assert.throws(() => run([{ _error: 'x', id: 'z', title: 'z' }]), /could not access/);
    assert.throws(() => run(facts, { depth: 'listing' }), /Only watch mode/);
  });

  test('mixed narrator over interview clips counts as synthetic; text says yes/no/unknown', () => {
    const facts = ['a', 'b', 'c'].map((id) => fact(id, { voice: 'mixed', voice_evidence: 'Synthetic narrator between interview clips', on_camera: false }));
    delete facts[2].commentary;
    const { score, evidence } = run(facts, { chan: { template: { same_structure: true, same_graphics: false } } });
    assert.equal(score.synthetic, 1);
    assert.match(evidence.checks[0].evidence[2], /commentary unknown, voice synthetic$/);
    assert.match(evidence.checks[3].reason, /^Same structure: yes\. Same graphics package: no\. Same voice: unknown\. $/);
    assert.equal(facts[0].voice, 'mixed', 'input not mutated');
  });

  test('gemini reply parser strips fences and takes the outer object', () => {
    assert.deepEqual(G.parseJsonReply('```json\n{"a":{"b":1}}\n```'), { a: { b: 1 } });
    assert.equal(G.parseJsonReply('no json here'), null);
    const p = R.factsParts({ id: 'xyz', title: 'Hello' });
    assert.deepEqual(p[0], { file_data: { file_uri: 'https://www.youtube.com/watch?v=xyz' } });
    assert.ok(p[1].text.startsWith('Video title: Hello\n\nWatch this YouTube video (frames and audio).'));
    assert.ok(R.thumbsParts([{ id: 'q', data: 'AAA' }]).at(-1).text.endsWith('"notes":string (max 30 words)}'));
  });
});

/* ---------- parity with channel_review.py ---------- */
const FIX = new URL('./fixtures/review/', import.meta.url);
// Python prints True/False/None where the port prints yes/no/unknown (deliberate); reviewedOn is today's date.
const pyWords = (x) => (typeof x === 'string' ? x.replace(/\bTrue\b/g, 'yes').replace(/\bFalse\b/g, 'no').replace(/\bNone\b/g, 'unknown')
  : Array.isArray(x) ? x.map(pyWords) : x && typeof x === 'object' ? Object.fromEntries(Object.entries(x).map(([k, y]) => [k, pyWords(y)])) : x);

describe('parity with channel_review.py', () => {
  for (const file of readdirSync(FIX).filter((f) => f.endsWith('.json'))) {
    test(file, () => {
      const { input, python } = JSON.parse(readFileSync(new URL(file, FIX), 'utf8'));
      const videos = R.mergeFeeds(input.popular, input.recent);
      const sample = R.pick(videos, Math.min(8, videos.length));
      assert.deepEqual(sample.map((x) => x.id), python.facts.map((f) => f.id), 'pick() order');
      const channel = { id: input.cid, title: input.channelTitle, ...(input.channelJson || {}) };
      if (!('description' in channel) && input.about !== null) channel.description = input.about;
      assert.equal(R.CHANNEL_PROMPT({ about: channel.description, facts: python.facts, videos }), python.channelPrompt, 'Call B prompt');
      const good = new Set(python.facts.filter((f) => R.WATCHED.includes(f.access)).map((f) => f.id));
      assert.deepEqual(sample.filter((x) => good.has(x.id)).map((x) => x.id), python.thumbSample, 'Call C sample');

      const { score, evidence } = R.buildReview({ channel, videos, recent: input.recent, popularCount: input.popular.length, facts: python.facts,
        chan: input.chan, thumbs: input.thumbs, reader: input.model, now: NOW });
      const pyEv = pyWords(python.evidence);
      delete pyEv.linkReview.reviewedOn;
      const { facts: compact, ...jsEv } = evidence;
      delete jsEv.linkReview.reviewedOn;
      assert.equal(compact.length, good.size);
      assert.equal(score.level, python.score.level);
      assert.equal(evidence.hitNote.percent, python.evidence.hitNote.percent);
      assert.equal(score.tier, python.score.tier);
      for (let i = 0; i < 5; i++) assert.deepEqual(jsEv.violations[i], pyEv.violations[i], 'violation ' + pyEv.violations[i].label);
      assert.deepEqual(jsEv.hitNote, pyEv.hitNote);
      assert.deepEqual(jsEv.structure, pyEv.structure);
      assert.deepEqual(jsEv.exhibit, pyEv.exhibit);
      assert.deepEqual(jsEv.checks, pyEv.checks);
      assert.deepEqual(jsEv, pyEv, 'whole evidence.json');
      assert.deepEqual(score, python.score, 'whole score.json');
    });
  }
});
