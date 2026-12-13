// Research: study competitor channels per niche and tell the agency what works.
// Admin only. Tables: cv_competitors (one row per channel per niche, its recent uploads in `videos`) and
// cv_research (per niche: computed `stats` + the Claude-written `brief`).
//
// How a video is judged: views ÷ that channel's own median (videos at least 3 days old). So a small channel's
// 30K hit counts the same as a big channel's 3M hit. "Trigger words" are counted in code (real numbers, not an
// AI guess): for every word / phrase / pattern, the typical score of titles that use it vs all titles.
// Claude (raw HTTP — this app has no npm dependencies) only writes the brief and the title check from those numbers
// + the hit / flop titles + a few thumbnails. The key is the WORKSPACE'S OWN Claude key (lib/ai-keys.js
// anthropicKey); there is no deployment key (SECURITY.md rule 8). No key = {error: 'no_claude_key'}, no call.

import { db, enc, dbSafeMessage } from './db.js';
import { HttpError, json, readBody, log, logStrict } from './handler.js';
import { isAdmin, isUuid } from './auth.js';
import * as yt from './youtube.js';
import { nexlevSession } from './nexlev.js';
import { computeRadar, scoreOf, inTopic, channelNormal, mergeSnaps } from './radar.js';
import { spend } from './limits.js';

const fail = (status, error, extra = {}) => {
  throw new HttpError(status, { error, ...extra });
};
const nowIso = () => new Date().toISOString();
const DAY = 86400e3;
const str = (v, n) => String(v ?? '').trim().slice(0, n);

export const MAX_VIDEOS = 120; // per competitor, newest first
const MIN_AGE_DAYS = 3; // younger videos have not had time to get their views
const MIN_SCORED = 5; // a channel needs this many scored videos to have a fair median
export const HIT = 3; // 3x the channel's normal = hit
export const FLOP = 0.3;
/** The Claude model: env CLAUDE_MODEL (deployment setting, not a secret), else the default. */
export const claudeModel = () => process.env.CLAUDE_MODEL || 'claude-sonnet-5-5';
/** One niche holds at most this many competitors, one workspace at most this many in all (each is a stored upload
 *  list of up to MAX_VIDEOS and a YouTube read on every cron run). */
export const MAX_COMPETITORS_NICHE = 40;
export const MAX_COMPETITORS = 400;

/** Niche label as typed ("Tiny homes") and its key ("tiny homes"). */
export const nicheKey = (s) => str(s, 60).toLowerCase().replace(/\s+/g, ' ');

/* ======================================================================
   NUMBERS (pure, unit-tested)
   ====================================================================== */

export const median = (xs) => {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const clampScore = (x) => Math.min(30, Math.max(0.03, x));
/** Geometric mean of scores: one 50x outlier must not drown 20 normal videos. */
export const gmean = (xs) => (xs.length ? Math.exp(xs.reduce((a, x) => a + Math.log(clampScore(x)), 0) / xs.length) : 0);
export const r2 = (x) => Math.round(x * 100) / 100;

const STOP = new Set(
  ('a an the and or but of to in on at for from by with without into onto over under about as is are was were be been ' +
    'this that these those it its it\'s i me my we our you your he she they them his her their what which who whom ' +
    'how why when where than then so if not no do does did can could will would should just very really vs via ' +
    'up out off all any some more most much many one ones video videos part full new here there s t')
    .split(' '),
);

/** Lowercase words of a title ($ and digits kept: "$89k" stays one word). */
export function words(title) {
  return String(title || '')
    .toLowerCase()
    .replace(/(\d),(?=\d{3})/g, '$1') // "$50,000" stays one number
    .replace(/[’']/g, "'")
    .replace(/[^a-z0-9$'%]+/g, ' ')
    .split(' ')
    .map((w) => w.replace(/^'+|'+$/g, ''))
    .filter(Boolean);
}

/** Title shape patterns we always measure (plain-English labels for the page). */
const PATTERNS = [
  ['Price in the title ($)', (t) => /\$\s?\d/.test(t)],
  ['Has a number', (t) => /\d/.test(t)],
  ['Starts with a number', (t) => /^\s*\d/.test(t)],
  ['A year (1900s / 2000s)', (t) => /\b(19|20)\d\d\b/.test(t)],
  ['Question mark', (t) => /\?/.test(t)],
  ['Exclamation mark', (t) => /!/.test(t)],
  ['A word in ALL CAPS', (t) => /\b[A-Z]{3,}\b/.test(t.replace(/\b(USA|UK|US|TV|DIY|HOA|NYC|LA|AI|CEO|FBI)\b/g, ''))],
  ['First person (I / my / we)', (t) => /\b(i|i'm|i've|my|we|our)\b/i.test(t)],
  ['Talks to viewer (you / your)', (t) => /\b(you|your|you're)\b/i.test(t)],
  ['Uses | or : separator', (t) => /[|:]/.test(t)],
  ['Has ( ) or [ ]', (t) => /[([]/.test(t)],
  ['Has an emoji', (t) => /\p{Extended_Pictographic}/u.test(t)],
  ['Price under $50K', (t) => inBand(t, 0, 50e3)],
  ['Price $50K–150K', (t) => inBand(t, 50e3, 150e3)],
  ['Price $150K–500K', (t) => inBand(t, 150e3, 500e3)],
  ['Price $500K–2M', (t) => inBand(t, 500e3, 2e6)],
  ['Price over $2M', (t) => inBand(t, 2e6, 1e13)],
];

/** First dollar amount in a title: "$8,900" -> 8900, "$50K" -> 50000, "$1.2M" -> 1200000. */
export function priceOf(title) {
  const m = /\$\s?([\d][\d,]*(?:\.\d+)?)\s?(k|m|million|thousand)?\b/i.exec(String(title || ''));
  if (!m) return null;
  const n = parseFloat(m[1].replace(/,/g, ''));
  const u = (m[2] || '').toLowerCase();
  return n * (u === 'k' || u === 'thousand' ? 1e3 : u === 'm' || u === 'million' ? 1e6 : 1);
}
function inBand(t, lo, hi) {
  const p = priceOf(t);
  return p != null && p >= lo && p < hi;
}
const TITLE_LEN = [
  ['Under 40 characters', 0, 40],
  ['40–55 characters', 40, 55],
  ['55–70 characters', 55, 70],
  ['70+ characters', 70, 1e9],
];
const DURATION = [
  ['Under 8 min', 0, 480],
  ['8–15 min', 480, 900],
  ['15–30 min', 900, 1800],
  ['30–60 min', 1800, 3600],
  ['Over 1 hour', 3600, 1e9],
];

/**
 * channels: [{id, title, handle, videos:[{id,title,views,published,dur}]}]
 * -> stats object stored in cv_research.stats (and shown on the page).
 */
export function computeStats(channels, now = Date.now(), opts = {}) {
  const scored = [];
  const perChannel = [];
  for (const ch of channels) {
    const vids = (ch.videos || []).filter((v) => v && v.title && v.views != null);
    const old = vids.filter((v) => !v.published || now - Date.parse(v.published) >= MIN_AGE_DAYS * DAY);
    const usable = old.filter((v) => v.views > 0);
    const med = median(usable.map((v) => v.views));
    const row = { id: ch.id, title: ch.title, handle: ch.handle || null, videos: vids.length, scored: 0, median: Math.round(med), hits: 0, flops: 0 };
    if (usable.length >= MIN_SCORED && med > 0) {
      for (const v of old) {
        const score = v.views / med;
        scored.push({ ...v, score, ch: ch.id, chTitle: ch.title });
        row.scored++;
        if (score >= HIT) row.hits++;
        if (score <= FLOP) row.flops++;
      }
    }
    perChannel.push(row);
  }
  const all = scored.map((v) => v.score);
  const base = gmean(all) || 1;
  const nChannels = new Set(scored.map((v) => v.ch)).size;
  const lift = (list) => r2(gmean(list.map((v) => v.score)) / base);
  const hitRate = (list) => (list.length ? Math.round((list.filter((v) => v.score >= HIT).length / list.length) * 100) : 0);

  // Words and 2-3 word phrases: counted once per title.
  const terms = new Map();
  for (const v of scored) {
    const w = words(v.title);
    const seen = new Set();
    for (let i = 0; i < w.length; i++) {
      for (let n = 1; n <= 3 && i + n <= w.length; n++) {
        const g = w.slice(i, i + n);
        if (STOP.has(g[0]) || STOP.has(g[g.length - 1])) continue;
        if (n === 1 && g[0].length < 3) continue;
        // Bare numbers / amounts ("8", "$50000") are measured as patterns and price bands instead.
        if (g.every((x) => /^\$?[\d.]+[km]?$/.test(x) || STOP.has(x))) continue;
        if (n === 1 && /^\$?[\d.]+[km]?$/.test(g[0])) continue;
        const k = g.join(' ');
        if (seen.has(k)) continue;
        seen.add(k);
        if (!terms.has(k)) terms.set(k, []);
        terms.get(k).push(v);
      }
    }
  }
  const minN = Math.max(4, Math.ceil(scored.length * 0.015));
  const minCh = nChannels >= 3 ? 2 : 1;
  // Benchmark 2026-11-30: a word's pooled lift was mostly ONE channel's luck and did not carry over to other
  // channels. So a word now counts only when it lifts INSIDE several channels (each vs that channel's other
  // titles) and they agree. lift = the channels' average; agree/of = how many channels show it.
  const byCh = new Map();
  for (const v of scored) (byCh.get(v.ch) || byCh.set(v.ch, []).get(v.ch)).push(v);
  const inChannels = (list) => {
    const hitIds = new Set(list.map((v) => v.ch + '|' + v.id));
    const per = [];
    for (const [, vs] of byCh) {
      const w = vs.filter((v) => hitIds.has(v.ch + '|' + v.id));
      const wo = vs.filter((v) => !hitIds.has(v.ch + '|' + v.id));
      if (w.length >= 2 && wo.length >= 3) per.push(Math.log(gmean(w.map((v) => v.score)) / gmean(wo.map((v) => v.score))));
    }
    if (!per.length) return { lift: null, agree: 0, of: 0 };
    const mean = per.reduce((a, x) => a + x, 0) / per.length;
    return { lift: r2(Math.exp(mean)), agree: per.filter((x) => Math.sign(x) === Math.sign(mean)).length, of: per.length };
  };
  const needCh = nChannels >= 4 ? 3 : nChannels >= 2 ? 2 : 1;
  let termRows = [];
  for (const [term, list] of terms) {
    if (list.length < minN) continue;
    if (new Set(list.map((v) => v.ch)).size < minCh) continue;
    const c = nChannels >= 2 ? inChannels(list) : { lift: lift(list), agree: 1, of: 1 };
    if (c.lift == null || c.of < needCh || c.agree / c.of < 0.67) continue;
    termRows.push({ term, n: list.length, channels: new Set(list.map((v) => v.ch)).size, lift: c.lift, agree: c.agree, of: c.of, hitRate: hitRate(list), example: [...list].sort((a, b) => b.score - a.score)[0].title, _ids: new Set(list.map((v) => v.ch + v.id)) });
  }
  // "upper" inside "fixer upper" (mostly the same videos) is one finding, not two: keep the stronger one.
  termRows.sort((a, b) => Math.abs(Math.log(b.lift)) - Math.abs(Math.log(a.lift)));
  const keep = [];
  for (const t of termRows) {
    const dup = keep.find((k) => {
      const nested = ` ${t.term} `.includes(` ${k.term} `) || ` ${k.term} `.includes(` ${t.term} `);
      let both = 0;
      for (const id of t._ids) if (k._ids.has(id)) both++;
      // nested words: 70% same videos; words that simply travel together ("fixer" + "upper"): 80%
      return both >= (nested ? 0.7 : 0.8) * Math.min(t._ids.size, k._ids.size);
    });
    if (!dup) keep.push(t);
  }
  termRows = keep.map(({ _ids, ...t }) => t).sort((a, b) => b.lift - a.lift);
  const boost = termRows.filter((t) => t.lift >= 1.15).slice(0, 30);
  // "avoid" needs every judging channel to agree (benchmark: weaker avoid-words did not hold on unseen channels)
  const drag = termRows.filter((t) => t.lift <= 0.85 && (t.of <= 1 || t.agree === t.of)).sort((a, b) => a.lift - b.lift).slice(0, 20);

  const groupRows = (defs, test) =>
    defs
      .map(([label, ...rest]) => {
        const list = scored.filter((v) => test(v, ...rest));
        const c = nChannels >= 2 && list.length ? inChannels(list) : null;
        // inside-channel lift when 2+ channels can judge it, else the pooled number (marked of: 1)
        return c && c.of >= 2
          ? { label, n: list.length, lift: c.lift, agree: c.agree, of: c.of, hitRate: hitRate(list) }
          : { label, n: list.length, lift: list.length ? lift(list) : null, agree: list.length ? 1 : 0, of: list.length ? 1 : 0, hitRate: hitRate(list) };
      })
      .filter((g) => g.n > 0);
  const patterns = groupRows(PATTERNS, (v, f) => f(v.title)).sort((a, b) => (b.lift || 0) - (a.lift || 0));
  const titleLength = groupRows(TITLE_LEN, (v, lo, hi) => v.title.length >= lo && v.title.length < hi);
  const duration = groupRows(DURATION, (v, lo, hi) => v.dur != null && v.dur >= lo && v.dur < hi);

  const slim = (v) => ({ id: v.id, title: v.title, views: v.views, score: r2(v.score), ch: v.ch, chTitle: v.chTitle, dur: v.dur ?? null, published: v.published || null });
  const byScore = [...scored].sort((a, b) => b.score - a.score);
  return {
    at: new Date(now).toISOString(),
    channels: perChannel,
    totals: { channels: channels.length, scoredChannels: nChannels, videos: channels.reduce((a, c) => a + (c.videos || []).length, 0), scored: scored.length, hits: scored.filter((v) => v.score >= HIT).length, flops: scored.filter((v) => v.score <= FLOP).length },
    boost,
    drag,
    patterns,
    titleLength,
    duration,
    top: byScore.slice(0, 40).map(slim),
    flops: byScore.filter((v) => v.score <= FLOP).slice(-25).reverse().map(slim),
    trust: opts.noCheck ? null : trustCheck(channels, now),
  };
}

/**
 * Self-check (the tool must catch its own mistakes): learn the word lists WITHOUT one channel, then see if
 * they hold on that channel; repeat for every channel. use.x > 1 / avoid.x < 1 = the list carries over to channels
 * it never saw (like ours). ok=false -> the page and Claude treat that list as "not proven yet".
 */
export function trustCheck(channels, now = Date.now()) {
  const usable = channels.filter((c) => (c.videos || []).filter((v) => v && v.views > 0).length >= 10);
  if (usable.length < 3) return { use: { ok: null, x: null, videos: 0 }, avoid: { ok: null, x: null, videos: 0 }, channels: usable.length };
  const has = (v, terms) => terms.some((term) => (' ' + words(v.title).join(' ') + ' ').includes(' ' + term + ' '));
  let gN = 0, gL = 0, bN = 0, bL = 0;
  for (const c of usable) {
    const old = c.videos.filter((v) => v && v.title && v.views > 0 && (!v.published || now - Date.parse(v.published) >= MIN_AGE_DAYS * DAY));
    if (old.length < 10) continue;
    const med = median(old.map((v) => v.views));
    const test = old.map((v) => ({ ...v, score: v.views / med }));
    const learned = computeStats(channels.filter((x) => x !== c), now, { noCheck: true });
    const up = learned.boost.filter((x) => x.lift >= 1.3).map((x) => x.term);
    const down = learned.drag.map((x) => x.term);
    const base = gmean(test.map((v) => v.score)) || 1;
    const g = test.filter((v) => has(v, up) && !has(v, down));
    const b = test.filter((v) => has(v, down) && !has(v, up));
    if (g.length) (gN += g.length), (gL += g.length * Math.log(gmean(g.map((v) => v.score)) / base));
    if (b.length) (bN += b.length), (bL += b.length * Math.log(gmean(b.map((v) => v.score)) / base));
  }
  const G = gN ? r2(Math.exp(gL / gN)) : null;
  const B = bN ? r2(Math.exp(bL / bN)) : null;
  return {
    channels: usable.length,
    use: { x: G, videos: gN, ok: G == null || gN < 15 ? null : G >= 1.05 },
    avoid: { x: B, videos: bN, ok: B == null || bN < 15 ? null : B <= 0.95 },
  };
}

/** Which measured words / patterns a given title uses (title checker, no AI). */
export function titleMatches(title, stats) {
  const w = ' ' + words(title).join(' ') + ' ';
  const has = (t) => w.includes(' ' + t.term + ' ');
  const pats = PATTERNS.filter(([, f]) => f(String(title || ''))).map(([label]) => label);
  return {
    boost: (stats?.boost || []).filter(has).map((t) => ({ term: t.term, lift: t.lift })),
    drag: (stats?.drag || []).filter(has).map((t) => ({ term: t.term, lift: t.lift })),
    patterns: (stats?.patterns || []).filter((p) => pats.includes(p.label)).map((p) => ({ label: p.label, lift: p.lift })),
    length: String(title || '').length,
  };
}

/* ======================================================================
   COMPARE: our own channels in the niche vs the competitors (phase 2)
   ====================================================================== */

const pct = (a, b) => (b ? Math.round((a / b) * 100) : 0);
/** Uploads per week over the last 8 weeks (dates from "3 weeks ago" text are rough, so only a guide). */
function perWeek(videos, now) {
  const since = now - 56 * DAY;
  return Math.round((videos.filter((v) => v.published && Date.parse(v.published) >= since).length / 8) * 10) / 10;
}

/**
 * comps: competitor channels with videos; own: [{id, title, team_id, avatar, videos}]; stats: computeStats(comps).
 * -> what the competitors do that we don't (and the other way round), per own channel how closely it follows.
 */
export function computeCompare(comps, own, stats, now = Date.now()) {
  if (!stats || !own.length) return null;
  const ownStats = computeStats(own.map((c) => ({ id: c.id, title: c.title, videos: c.videos })), now, { noCheck: true });
  const compTitles = comps.flatMap((c) => (c.videos || []).filter((v) => v && v.title));
  const ownVids = own.flatMap((c) => (c.videos || []).filter((v) => v && v.title).map((v) => ({ ...v, ch: c.id })));
  if (!ownVids.length) return null;
  // own videos scored vs their own channel's median (same rule as competitors)
  const meds = new Map(ownStats.channels.map((c) => [c.id, c.median]));
  const ownScored = ownVids.filter((v) => v.views != null && meds.get(v.ch) > 0 && (!v.published || now - Date.parse(v.published) >= MIN_AGE_DAYS * DAY)).map((v) => ({ ...v, score: v.views / meds.get(v.ch) }));
  const ownBase = gmean(ownScored.map((v) => v.score)) || 1;

  const hasTerm = (term) => {
    const t = ' ' + term + ' ';
    return (v) => (' ' + words(v.title).join(' ') + ' ').includes(t);
  };
  const row = (kind, label, test, lift) => {
    const c = compTitles.filter(test).length;
    const o = ownVids.filter(test).length;
    const os = ownScored.filter(test);
    return { kind, label, lift, comp: pct(c, compTitles.length), own: pct(o, ownVids.length), ownN: os.length, ownLift: os.length >= 3 ? r2(gmean(os.map((v) => v.score)) / ownBase) : null };
  };
  const items = [
    ...(stats.boost || []).slice(0, 25).map((t) => row('word', t.term, hasTerm(t.term), t.lift)),
    ...(stats.drag || []).slice(0, 15).map((t) => row('word', t.term, hasTerm(t.term), t.lift)),
    ...PATTERNS.map(([label, f]) => {
      const p = (stats.patterns || []).find((x) => x.label === label);
      return p ? row('pattern', label, (v) => f(v.title), p.lift) : null;
    }).filter(Boolean),
  ];
  const gaps = items.filter((x) => x.lift >= 1.2 && x.comp - x.own >= 5).sort((a, b) => (b.comp - b.own) * Math.log(b.lift) - (a.comp - a.own) * Math.log(a.lift)).slice(0, 10);
  const hurts = items.filter((x) => x.lift <= 0.85 && x.own - x.comp >= 5).sort((a, b) => (b.own - b.comp) * -Math.log(b.lift) - (a.own - a.comp) * -Math.log(a.lift)).slice(0, 8);
  const confirmed = items.filter((x) => x.lift >= 1.2 && x.ownLift != null && x.ownLift >= 1.2).sort((a, b) => b.ownLift - a.ownLift).slice(0, 8);

  const med = (xs) => Math.round(median(xs.filter((x) => x != null)));
  const goodTerms = (stats.boost || []).filter((t) => t.lift >= 1.5).slice(0, 12).map((t) => hasTerm(t.term));
  const priceTest = PATTERNS.find(([l]) => l === 'Price in the title ($)')[1];
  const follows = (v) => goodTerms.some((f) => f(v)) || ((stats.patterns || []).find((p) => p.label === 'Price in the title ($)')?.lift >= 1.2 && priceTest(v.title));
  const channels = own.map((c) => {
    const vids = (c.videos || []).filter((v) => v && v.title);
    const last10 = vids.slice(0, 10);
    const sc = ownStats.channels.find((x) => x.id === c.id) || {};
    return {
      id: c.id, title: c.title, team_id: c.team_id || null, avatar: c.avatar || null,
      videos: vids.length, median: sc.median || 0, hits: sc.hits || 0, flops: sc.flops || 0, scored: sc.scored || 0,
      perWeek: perWeek(vids, now), follow: pct(last10.filter(follows).length, last10.length),
      lastUpload: vids.map((v) => v.published).filter(Boolean).sort().pop() || null,
      medDur: med(vids.map((v) => v.dur)), medLen: med(vids.map((v) => v.title.length)),
    };
  });
  const compPerWeek = med(comps.map((c) => perWeek(c.videos || [], now) * 10)) / 10;
  const slim = (v) => ({ id: v.id, title: v.title, views: v.views, score: r2(v.score), ch: v.ch, chTitle: own.find((c) => c.id === v.ch)?.title || '', dur: v.dur ?? null });
  const byScore = [...ownScored].sort((a, b) => b.score - a.score);
  return {
    at: new Date(now).toISOString(),
    totals: { channels: own.length, videos: ownVids.length, scored: ownScored.length, hits: ownScored.filter((v) => v.score >= HIT).length },
    shape: {
      titleLen: { comp: med(compTitles.map((v) => v.title.length)), own: med(ownVids.map((v) => v.title.length)) },
      dur: { comp: med(compTitles.map((v) => v.dur)), own: med(ownVids.map((v) => v.dur)) },
      perWeek: { comp: compPerWeek, own: med(channels.map((c) => c.perWeek * 10)) / 10 },
      follow: { comp: pct(compTitles.filter(follows).length, compTitles.length), own: pct(ownVids.filter(follows).length, ownVids.length) },
    },
    gaps,
    hurts,
    confirmed,
    channels: channels.sort((a, b) => b.follow - a.follow || b.median - a.median),
    top: byScore.slice(0, 8).map(slim),
    flops: byScore.filter((v) => v.score <= FLOP).slice(-6).reverse().map(slim),
  };
}

/* ======================================================================
   LEARNING LOOP: what worked on OUR channels
   ====================================================================== */

export const OWN_HIT = 2; // on our (smaller) channels 2x the channel's normal already counts as a hit
export const OWN_FLOP = 0.5;
const sig = (t) => new Set(words(t).filter((w) => !STOP.has(w) && w.length >= 3 && !/^\$?[\d.]+[km]?$/.test(w)));

/** How alike two titles are: share of the used title's words found in the upload (0..1). */
export function titleSimilarity(used, upload) {
  const a = sig(used);
  const b = sig(upload);
  if (!a.size || !b.size) return 0;
  let both = 0;
  for (const w of a) if (b.has(w)) both++;
  return Math.max(both / a.size, both / new Set([...a, ...b]).size);
}

/** A brief formula like "This $[price] house in [place]" -> test on a title (its fixed words all there, $ if needed). */
function formulaTest(pattern) {
  const fixed = [...sig(String(pattern).replace(/\[[^\]]*\]/g, ' '))];
  const needsPrice = /\$\s*\[/.test(pattern) || /\$\d/.test(pattern);
  if (fixed.length < 2) return null;
  return (title) => {
    const t = sig(title);
    return fixed.every((w) => t.has(w)) && (!needsPrice || /\$\s?\d/.test(title));
  };
}

/**
 * own: our channels with videos; stats: competitor stats; brief: current brief (formulas); used: [{id,title,created_at,team_id,source}]
 * -> { works, failed, tracked, totals } measured on OUR videos only (each vs its own channel's median).
 */
export function computeProven(own, stats, brief, used = [], now = Date.now()) {
  const vids = [];
  for (const c of own) {
    const list = (c.videos || []).filter((v) => v && v.title && v.views != null);
    const old = list.filter((v) => !v.published || now - Date.parse(v.published) >= 7 * DAY);
    // 2026-12-09: same "normal" as the radar (3+ days old, needs 5) so one video has one multiple on the page.
    const med = channelNormal(c.videos, now) || median(old.filter((v) => v.views > 0).map((v) => v.views));
    for (const v of list) vids.push({ ...v, ch: c.id, chTitle: c.title, team_id: c.team_id || null, med, score: med > 0 ? v.views / med : null, ready: !v.published || now - Date.parse(v.published) >= 7 * DAY });
  }
  const scored = vids.filter((v) => v.score != null && v.ready);
  const base = gmean(scored.map((v) => v.score)) || 1;
  const item = (kind, label, test) => {
    const list = scored.filter(test);
    if (list.length < 5) return null; // fewer than 5 of our videos is luck, not proof
    return {
      kind, label, n: list.length,
      lift: r2(gmean(list.map((v) => v.score)) / base),
      dots: list.sort((a, b) => Date.parse(b.published || 0) - Date.parse(a.published || 0)).slice(0, 10).map((v) => (v.score >= OWN_HIT ? 'h' : v.score <= OWN_FLOP ? 'f' : 'n')),
    };
  };
  const hasTerm = (term) => (v) => (' ' + words(v.title).join(' ') + ' ').includes(' ' + term + ' ');
  const items = [
    ...PATTERNS.map(([label, f]) => item('pattern', label, (v) => f(v.title))),
    ...DURATION.map(([label, lo, hi]) => item('length', 'Videos ' + label.toLowerCase(), (v) => v.dur != null && v.dur >= lo && v.dur < hi)),
    ...[...(stats?.boost || []).slice(0, 25), ...(stats?.drag || []).slice(0, 15)].map((t) => item('word', '“' + t.term + '”', hasTerm(t.term))),
    ...((brief?.formulas || []).map((f) => { const ft = formulaTest(f.pattern); return ft ? item('formula', f.pattern, (v) => ft(v.title)) : null; })),
  ].filter(Boolean);
  const works = items.filter((x) => x.lift >= 1.3).sort((a, b) => b.lift - a.lift).slice(0, 6);
  const failed = items.filter((x) => x.lift <= 0.75).sort((a, b) => a.lift - b.lift).slice(0, 6);

  // titles the team took from Research -> the matching upload on one of our channels (published after it was taken)
  // an assignment to a team only counts on that team's channels; a topic assignment matches by its phrases
  const tracked = used.map((u) => {
    const since = Date.parse(u.created_at) - DAY;
    const onlyTeam = u.source === 'assign' && u.team_id;
    const phrases = Array.isArray(u.match) && u.match.length ? u.match : null;
    let best = null;
    let bestSim = 0;
    for (const v of vids) {
      if (v.published && Date.parse(v.published) < since) continue;
      if (onlyTeam && v.team_id !== u.team_id) continue;
      const s2 = phrases && inTopic(v.title, phrases) ? 1 : titleSimilarity(u.title, v.title);
      if (s2 > bestSim) (bestSim = s2), (best = v);
    }
    const base = { id: u.id, source: u.source || 'copy', kind: u.kind || null, ref: u.ref || null, by: u.by_name || null };
    if (!best || bestSim < 0.6) return { ...base, title: u.title, status: 'not_uploaded', team_id: u.team_id || null, at: u.created_at };
    const days = best.published ? Math.max(0, Math.round((now - Date.parse(best.published)) / DAY)) : null;
    const status = !best.ready || best.score == null ? 'waiting' : best.score >= OWN_HIT ? 'hit' : best.score <= OWN_FLOP ? 'flop' : 'normal';
    return { ...base, title: best.title, used: u.title, channel: best.chTitle, ch: best.ch, team_id: best.team_id, days, status, score: best.score != null ? r2(best.score) : null, video: best.id, views: best.views, med: best.med ? Math.round(best.med) : null, at: u.created_at };
  });
  const count = (st) => tracked.filter((t) => t.status === st).length;
  return {
    at: new Date(now).toISOString(),
    totals: { videos: scored.length, tracked: tracked.length, hits: count('hit'), flops: count('flop'), waiting: count('waiting') + count('not_uploaded') },
    works, failed, tracked,
  };
}

/** Our own niches that probably belong to a research niche ("Homes" for "tiny homes"). */
export function guessOwnNiches(key, ownNiches) {
  const kw = nicheKey(key).split(' ').filter((w) => w.length >= 3);
  return ownNiches.filter((n) => {
    const k = nicheKey(n);
    return k === nicheKey(key) || kw.some((w) => k.split(' ').includes(w));
  });
}

/* ======================================================================
   CLAUDE
   ====================================================================== */

let claudeKeySource = null; // TESTS ONLY (setClaudeKeySource): a function, never a key
/** Tests: replace where the Claude key comes from. fn() -> key | null. null = the real source (lib/ai-keys.js). */
export function setClaudeKeySource(fn) {
  claudeKeySource = typeof fn === 'function' ? fn : null;
}

/** The current workspace's own Claude key, or null. Asked on every call and never kept in this module: the key
 *  belongs to the workspace context it was read in. A source that is missing or fails means "no key". */
async function ownClaudeKey() {
  try {
    const k = claudeKeySource ? await claudeKeySource() : await (await import('./ai-keys.js')).anthropicKey(); // lazy: ai-keys.js imports handler.js
    const key = typeof k === 'string' ? k : k && typeof k === 'object' ? k.key : null;
    return typeof key === 'string' && key.trim() ? key.trim() : null;
  } catch (e) {
    if (e?.name === 'TenantError') throw e; // no workspace context is a bug, never "no key"
    return null;
  }
}

/**
 * The key a Claude call of the current workspace goes out on: { key, source: 'own' } (the workspace's own working
 * key, added in Settings > Integrations) or null (`no_claude_key`). There is no other key. Two callers use the
 * answer: claudeJson below and lib/assistant.js.
 */
export async function claudeAccess() {
  const own = await ownClaudeKey();
  return own ? { key: own, source: 'own' } : null;
}

/** Can this workspace use Claude right now? (the pages show "add a key" instead of the buttons when not) */
export async function claudeReady() {
  return Boolean(await claudeAccess());
}

/** One Messages call that must return JSON matching `schema` (structured outputs), on the workspace's own key. */
async function claudeJson({ system, content, schema, effort = 'medium', maxTokens = 16000 }) {
  const access = await claudeAccess();
  if (!access) fail(409, 'no_claude_key', { message: 'No Claude key is set for this workspace. Add one in Settings.' });
  const apiKey = access.key;
  await spend('aiCallsPerDay'); // per workspace (lib/limits.js): keys minted by an admin share one daily bucket
  const model = claudeModel();
  const headers = {
    'content-type': 'application/json',
    'x-api-key': apiKey,
    'anthropic-version': '2023-06-01',
    'anthropic-beta': 'server-side-fallback-2026-07-01',
  };
  const body = {
    model,
    max_tokens: maxTokens,
    system,
    messages: [{ role: 'user', content }],
    output_config: { effort, format: { type: 'json_schema', schema } },
    fallbacks: 'default',
  };
  let r;
  try {
    r = await fetch('https://api.anthropic.com/v1/messages', { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(240000) });
  } catch (e) {
    console.error('[research] claude network', e?.message);
    fail(502, 'ai_unreachable');
  }
  const text = await r.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {}
  if (!r.ok) {
    console.error('[research] claude', r.status, str(data?.error?.type, 60)); // never the body: it can echo the request
    // the workspace's own key was refused: say so, the customer can fix it in Settings
    if (r.status === 401 || r.status === 403) fail(409, 'claude_key_refused', { message: 'Claude refused this workspace\'s key. Check the key in Settings.' });
    fail(502, 'ai_failed', { status: r.status, message: str(data?.error?.message, 200) });
  }
  const out = (data.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
  if (data.stop_reason === 'refusal') {
    fail(502, 'ai_refused');
  }
  if (data.stop_reason === 'max_tokens') {
    fail(502, 'ai_too_long');
  }
  let parsed;
  try {
    parsed = JSON.parse(out);
  } catch {
    console.error('[research] claude bad json', out.slice(0, 200));
    fail(502, 'ai_bad_output');
  }
  return { json: parsed, usage: data.usage || null, model, source: access.source };
}

const obj = (props, required = Object.keys(props)) => ({ type: 'object', properties: props, required, additionalProperties: false });
const S = { type: 'string' };
const arr = (items) => ({ type: 'array', items });
const point = obj({ title: S, detail: S, evidence: S, proven: { type: 'boolean' } });

const BRIEF_SCHEMA = obj({
  summary: S,
  works: arr(point),
  avoid: arr(point),
  formulas: arr(obj({ pattern: S, example: S, why: S })),
  title_rules: arr(S),
  thumbnail_notes: arr(S),
  length_advice: S,
  ideas: arr(obj({ title: S, angle: S })),
});

const BRIEF_SYSTEM = `You are the head of strategy at a YouTube agency that runs many faceless channels.
You get a study of competitor channels in one niche: every video was scored as views ÷ that channel's own normal (median) views, so 3x = a hit and 0.3x = a flop, fair across big and small channels. Word and pattern "lift" numbers were measured in code: lift 2.0 means titles using it typically get twice the niche's normal score.
Write a SHORT brief the team can act on this week. The team does not read long text: every line must be an instruction they can follow, in plain, simple English. Rules:
- Base every point on the data given. Never invent numbers.
- "works" and "avoid": 3 to 5 points each, most important first. "title" = an instruction of 3 to 7 words ("Put a low price in the title"). "detail" = max 12 words. "evidence" = just the number, like "3.6x" or "41 videos".
- "formulas": 3 title templates with [brackets] for the parts to fill, a short example in this niche, "why" max 8 words.
- "title_rules": 4 to 5 rules, max 8 words each.
- "thumbnail_notes": 3 rules, max 8 words each, from what the hit thumbnails share vs the flops (you see a few of each).
- "length_advice": max 10 words, like "Make videos 15 to 30 minutes."
- "ideas": exactly 10 new video titles for this niche that follow the winning patterns. Original titles, never copies of a competitor title.
- "summary": ONE sentence, max 20 words.`;

/** The self-check result for Claude: did this word list hold on channels it was not learned from? */
function trustLine(kind, t) {
  if (!t || t.ok == null) return `(Self-check for the ${kind} list: not enough data yet — treat it as a hint.)`;
  return t.ok
    ? `(Self-check: this ${kind} list HELD on channels it never saw: ${t.x}x over ${t.videos} videos. Trust it.)`
    : `(Self-check: this ${kind} list did NOT hold on unseen channels (${t.x}x over ${t.videos} videos). Do NOT base advice on these words; use the patterns most channels agree on instead.)`;
}

/** The learning loop's lines for Claude: what already worked / failed on OUR channels. */
function provenLines(proven) {
  if (!proven || (!proven.works.length && !proven.failed.length)) return [];
  const f = (x) => `- ${x.label} | ${x.lift}x on our channels | ${x.n} of our videos`;
  return [
    '',
    `PROVEN ON OUR OWN CHANNELS (${proven.totals.videos} of our videos, each vs its own channel's normal). This beats competitor data:`,
    'Worked for us:', ...(proven.works.length ? proven.works.map(f) : ['- (nothing clear yet)']),
    'Failed for us:', ...(proven.failed.length ? proven.failed.map(f) : ['- (nothing clear yet)']),
    'Rules: put advice that worked for us first and set "proven": true on it. Do not give advice that failed for us. "proven" is false for everything else.',
  ];
}

function briefInput(label, stats, proven) {
  const t = stats.totals;
  const line = (v) => `${v.score}x | ${v.views.toLocaleString('en-US')} views | ${v.dur ? Math.round(v.dur / 60) + ' min' : '?'} | ${v.chTitle} | ${v.title}`;
  return [
    `Niche: ${label}`,
    `Studied: ${t.channels} competitor channels, ${t.videos} videos, ${t.scored} scored. Hits (3x+): ${t.hits}. Flops (0.3x or less): ${t.flops}.`,
    '',
    'Channels (median views, hits, flops):',
    ...stats.channels.map((c) => `- ${c.title}: median ${c.median.toLocaleString('en-US')}, ${c.hits} hits, ${c.flops} flops of ${c.scored} scored`),
    '',
    'Words / phrases that LIFT views (term | lift inside channels | videos | channels that agree):',
    ...stats.boost.map((x) => `- "${x.term}" | ${x.lift}x | ${x.n} | ${x.agree ?? '?'}/${x.of ?? '?'}`),
    trustLine('use', stats.trust?.use),
    '',
    'Words / phrases that DRAG views:',
    ...stats.drag.map((x) => `- "${x.term}" | ${x.lift}x | ${x.n} | ${x.agree ?? '?'}/${x.of ?? '?'}`),
    trustLine('avoid', stats.trust?.avoid),
    '',
    'Title patterns (label | lift inside channels | videos | channels that agree):',
    ...stats.patterns.map((p) => `- ${p.label} | ${p.lift}x | ${p.n} | ${p.agree ?? '?'}/${p.of ?? '?'}`),
    'Only trust a pattern when most channels agree (like 3/4). Patterns judged by 1 channel are weak.',
    'Title length:',
    ...stats.titleLength.map((p) => `- ${p.label} | ${p.lift}x | ${p.n}`),
    'Video length:',
    ...stats.duration.map((p) => `- ${p.label} | ${p.lift}x | ${p.n}`),
    '',
    'Top videos (score | views | length | channel | title):',
    ...stats.top.map(line),
    '',
    'Flops:',
    ...stats.flops.map(line),
    ...provenLines(proven),
  ].join('\n');
}

/** Write (or rewrite) the Claude brief for one niche from its stored stats. */
export async function writeBrief(key) {
  const row = await db.one('cv_research', `select=*&niche=eq.${enc(key)}`);
  const stats = row?.stats;
  if (!stats || !stats.totals?.scored) fail(400, 'not_enough_data');
  const brief = await makeBrief(row.label || key, stats, row.compare?.proven);
  await db.update('cv_research', `niche=eq.${enc(key)}`, { brief, brief_at: nowIso(), brief_error: null, updated_at: nowIso() });
  return brief;
}

/** Claude writes the brief from the measured stats (+ 6 hit and 3 flop thumbnails). */
export async function makeBrief(label, stats, proven = null) {
  const pics = [
    ...stats.top.slice(0, 6).map((v) => ['HIT ' + v.score + 'x', v]),
    ...stats.flops.slice(0, 3).map((v) => ['FLOP ' + v.score + 'x', v]),
  ];
  const content = [{ type: 'text', text: briefInput(label, stats, proven) }];
  for (const [tag, v] of pics) {
    content.push({ type: 'text', text: `Thumbnail — ${tag}: ${v.title}` });
    content.push({ type: 'image', source: { type: 'url', url: `https://i.ytimg.com/vi/${v.id}/mqdefault.jpg` } });
  }
  content.push({ type: 'text', text: 'Write the brief.' });
  let out;
  try {
    out = await claudeJson({ system: BRIEF_SYSTEM, content, schema: BRIEF_SCHEMA, effort: 'medium' });
  } catch (e) {
    // A dead thumbnail URL must not cost the whole brief: retry once with text only.
    if (e instanceof HttpError && e.status === 502 && pics.length) {
      out = await claudeJson({ system: BRIEF_SYSTEM, content: [content[0], { type: 'text', text: 'No thumbnails this time. Write the brief.' }], schema: BRIEF_SCHEMA, effort: 'medium' });
    } else throw e;
  }
  return { ...out.json, model: out.model, from: stats.at, usage: out.usage };
}

const CHECK_SCHEMA = obj({ score: { type: 'integer' }, verdict: S, good: arr(S), fix: arr(S), better: arr(S) });

export async function checkTitle(key, title) {
  const row = await db.one('cv_research', `select=*&niche=eq.${enc(key)}`);
  const stats = row?.stats;
  if (!stats || !stats.totals?.scored) fail(400, 'not_enough_data');
  const m = titleMatches(title, stats);
  const text = [
    `Niche: ${row.label || key}`,
    `Title to check: "${title}" (${m.length} characters)`,
    `Measured words it uses — lift: ${m.boost.map((x) => `"${x.term}" ${x.lift}x`).join(', ') || 'none'}; drag: ${m.drag.map((x) => `"${x.term}" ${x.lift}x`).join(', ') || 'none'}`,
    `Patterns it has: ${m.patterns.map((p) => `${p.label} ${p.lift}x`).join(', ') || 'none'}`,
    '',
    'Best words in this niche: ' + stats.boost.slice(0, 15).map((x) => `"${x.term}" ${x.lift}x`).join(', '),
    'Worst words: ' + stats.drag.slice(0, 10).map((x) => `"${x.term}" ${x.lift}x`).join(', '),
    'Title length: ' + stats.titleLength.map((p) => `${p.label} ${p.lift}x`).join(', '),
    '',
    'Top competitor titles:',
    ...stats.top.slice(0, 20).map((v) => `- ${v.score}x ${v.title}`),
    row.brief?.formulas?.length ? '\nWinning formulas: ' + row.brief.formulas.map((f) => f.pattern).join(' / ') : '',
  ].join('\n');
  const out = await claudeJson({
    system:
      'You check YouTube titles for a faceless channel agency against measured competitor data. Score 1-10 (10 = matches the winning patterns). verdict: one short sentence. good: what already works (0-3). fix: what hurts it, citing the numbers (0-4). better: exactly 5 improved titles, same topic, following the winning patterns, original (not copies). Plain simple English.',
    content: [{ type: 'text', text }],
    schema: CHECK_SCHEMA,
    effort: 'low',
    maxTokens: 4000,
  });
  return { ...out.json, score: Math.max(1, Math.min(10, Number(out.json.score) || 1)), matches: m };
}

const PLAN_SCHEMA = obj({
  summary: S,
  actions: arr(obj({ title: S, detail: S, why: S, proven: { type: 'boolean' } })),
  channels: arr(obj({ channel: S, verdict: S, next: S })),
});

/** Claude: what OUR channels should change, from the compare numbers. */
export async function makePlan(label, stats, compare, brief) {
  const fmtRow = (x) => `- ${x.label} | competitors use it in ${x.comp}% of titles, we use it in ${x.own}% | niche lift ${x.lift}x${x.ownLift != null ? ` | on our channels ${x.ownLift}x (${x.ownN} videos)` : ''}`;
  const s = compare.shape;
  const text = [
    `Niche: ${label}`,
    `Competitors: ${stats.totals.channels} channels, ${stats.totals.scored} videos scored. Our channels: ${compare.totals.channels}, ${compare.totals.videos} videos.`,
    '',
    'They do it, we do not (helps views):',
    ...compare.gaps.map(fmtRow),
    '',
    'We do it, it hurts views:',
    ...compare.hurts.map(fmtRow),
    '',
    'Proven on our own channels too:',
    ...compare.confirmed.map(fmtRow),
    '',
    `Median title length: competitors ${s.titleLen.comp}, ours ${s.titleLen.own} characters.`,
    `Median video length: competitors ${Math.round((s.dur.comp || 0) / 60)} min, ours ${Math.round((s.dur.own || 0) / 60)} min.`,
    `Uploads per week per channel: competitors ${s.perWeek.comp}, ours ${s.perWeek.own}.`,
    `Titles that use a winning word or a price: competitors ${s.follow.comp}%, ours ${s.follow.own}%.`,
    '',
    'Our channels (median views | hits | uploads per week | % of last 10 titles following the winners):',
    ...compare.channels.map((c) => `- ${c.title}: ${c.median} | ${c.hits} hits of ${c.scored} | ${c.perWeek}/week | ${c.follow}%`),
    '',
    'Our best videos: ' + compare.top.map((v) => `${v.score}x "${v.title}" (${v.chTitle})`).join('; '),
    'Our flops: ' + compare.flops.map((v) => `"${v.title}"`).join('; '),
    brief?.formulas?.length ? '\nWinning title formulas in the niche: ' + brief.formulas.map((f) => f.pattern).join(' / ') : '',
    ...provenLines(compare.proven),
  ].join('\n');
  const out = await claudeJson({
    system: `You are the head of strategy at a YouTube agency with many faceless channels. You compare OUR channels in one niche with the competitors, using numbers measured in code. Write an action plan the teams can follow this week.
The team does not read long text: plain, simple English, instructions only.
- "actions": 3 to 5 changes, most impact first. "title" = instruction of 3 to 7 words. "detail" = max 12 words. "why" = just the numbers, like "they 71%, you 18%".
- "channels": one entry for EVERY one of our channels listed, exact name. "verdict" max 6 words, "next" = one instruction, max 10 words.
- "summary": ONE sentence, max 20 words.
Never invent numbers.`,
    content: [{ type: 'text', text }],
    schema: PLAN_SCHEMA,
    effort: 'medium',
  });
  return { ...out.json, model: out.model, from: compare.at };
}

/* ======================================================================
   NEXLEV: find competitors, hooks of the hits, niche RPM — pooled free accounts (lib/nexlev.js)
   ====================================================================== */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const numOf = (v) => {
  if (v == null || v === '') return null;
  if (typeof v === 'number') return v;
  const n = yt.viewsToNumber(String(v));
  return Number.isFinite(n) ? n : null;
};
/** Every object in a NexLev answer that looks like a channel (has a UC… id). Field names vary, so be tolerant. */
export function channelsIn(val) {
  const out = [];
  const seen = new Set();
  const walk = (o, depth) => {
    if (!o || depth > 6) return;
    if (Array.isArray(o)) return o.forEach((x) => walk(x, depth + 1));
    if (typeof o !== 'object') return;
    const id = [o.channelId, o.channel_id, o.id, o.ytChannelId].find((x) => typeof x === 'string' && /^UC[\w-]{22}$/.test(x));
    if (id && !seen.has(id)) {
      seen.add(id);
      const a = o.about && typeof o.about === 'object' ? { ...o.about, ...o } : o; // NexLev keeps name/subs under "about"
      const thumb = Array.isArray(a.thumbnail) ? a.thumbnail[0]?.url : a.thumbnail;
      const views = numOf(a.viewCount ?? a.views);
      const vids = numOf(a.videoCount ?? a.videos);
      out.push({
        id,
        title: str(a.channelName || a.title || a.channelTitle || a.channel_title || a.name, 100),
        handle: str(a.handle || a.customUrl || a.custom_url, 60) || null,
        avatar: str(thumb || a.avatar || a.thumbnailUrl || a.thumbnail_url || a.channelThumbnail, 400) || null,
        subs: numOf(a.subscriberCount ?? a.subscribers ?? a.subscriber_count ?? a.subs),
        avgViews: numOf(a.avgViews ?? a.averageViews ?? a.average_views ?? a.avg_views ?? a.avgViewsPerVideo) ?? (views && vids ? Math.round(views / vids) : null),
        avgLen: numOf(a.avgVideoLengthSeconds) != null ? Math.round(numOf(a.avgVideoLengthSeconds)) : null,
        country: str(a.country, 40) || null,
        lastUpload: str(a.lastVideoUploadDate, 40) || null,
        monetized: typeof a.monetized === 'boolean' ? a.monetized : typeof a.isMonetized === 'boolean' ? a.isMonetized : typeof a.monetization === 'boolean' ? a.monetization : null,
        rpm: numOf(a.rpm ?? a.RPM ?? a.estimatedRpm ?? a.estimated_rpm),
        score: numOf(a.similarityScore ?? a.similarity ?? a.score),
      });
      return; // do not walk into this channel's own "about" (same id)
    }
    for (const k of Object.keys(o)) if (o[k] && typeof o[k] === 'object') walk(o[k], depth + 1);
  };
  walk(val, 0);
  return out;
}
const jobIdOf = (v) => (v && typeof v === 'object' ? v.jobId || v.job_id || v.id || null : null);
const doneOf = (v) => {
  const st = String((v && (v.status || v.state)) || '').toLowerCase();
  return st === 'completed' || st === 'complete' || st === 'done' ? 'done' : st === 'failed' || st === 'error' ? 'failed' : 'wait';
};
/** Start an async NexLev job and poll it sparingly (every poll is a counted call). */
async function nxJob(call, startTool, args, statusTool, { every = 20000, max = 4, enough = 10, jobId = null, onJob = null } = {}) {
  let job = jobId;
  if (!job) {
    const first = await call(startTool, { ...args, async: true });
    job = jobIdOf(first);
    if (!job) return first; // answered right away
    if (onJob) await onJob(job);
  }
  let last = null;
  for (let i = 0; i < max; i++) {
    await sleep(every);
    const st = await call(statusTool, { jobId: job });
    const d = doneOf(st);
    if (d === 'done') return st;
    if (d === 'failed') fail(502, 'nexlev_tool_failed', { message: 'NexLev search failed' });
    last = st;
    if (channelsIn(st).length >= enough) return st; // NexLev streams results while it works: take them, save calls
  }
  if (last && channelsIn(last).length) return last;
  fail(504, 'nexlev_slow');
}

/**
 * Benchmark 2026-11-30: NexLev's similar channels are mostly small realtor / agency channels (16 subs, 445 views).
 * Keep only real content competitors: enough views, not an agent's listing channel.
 */
export function goodSuggestion(c) {
  if (c.score != null && c.score < 30) return false;
  if (/\b(realty|realtor|re\/max|remax|brokerage|agents?|land specialist|properties|real estate group|the .* group)\b/i.test(c.title || '')) return false;
  return (c.avgViews || 0) >= 3000 || (c.subs || 0) >= 10000;
}

/** Find new competitors like the niche's strongest competitor (or our best channel). Stored in cv_research.suggest. */
export async function findCompetitors(key) {
  const comps = (await db.select('cv_competitors', `select=yt_id,title,videos&niche=ilike.${enc(key)}`)).filter((c) => c.yt_id);
  const row = await db.one('cv_research', `select=stats&niche=eq.${enc(key)}`);
  const strength = new Map((row?.stats?.channels || []).map((c) => [c.title, c.hits * 1000 + c.median / 1000]));
  const seed = [...comps].sort((a, b) => (strength.get(b.title) || 0) - (strength.get(a.title) || 0))[0];
  if (!seed) fail(400, 'not_enough_data');
  // A search started earlier (today) is only POLLED again — starting a new one is 1 per 24 h per free account.
  const prevRow = await db.one('cv_research', `select=suggest&niche=eq.${enc(key)}`);
  const pending = prevRow?.suggest?.pending && Date.now() - Date.parse(prevRow.suggest.pending.at) < 20 * 3600e3 ? prevRow.suggest.pending : null;
  const nx = await nexlevSession(pending ? 4 : 6, { tool: pending ? null : 'get_similar_channels' });
  const savePending = (jobId) => db.update('cv_research', `niche=eq.${enc(key)}`, { suggest: { ...(prevRow?.suggest || {}), pending: { jobId, seed: seed.title, at: nowIso() } } });
  const res = await nxJob(nx.call, 'get_similar_channels', { channelId: seed.yt_id, level: 1, channelType: 'all' }, 'get_similar_channels_status', { jobId: pending?.jobId || null, onJob: savePending });
  const have = new Set(comps.map((c) => c.yt_id));
  const found = channelsIn(res).filter((c) => !have.has(c.id) && c.id !== seed.yt_id && goodSuggestion(c)).sort((a, b) => (b.avgViews || 0) - (a.avgViews || 0)).slice(0, 12);
  const suggest = { at: nowIso(), seed: pending?.seed || seed.title, by: nx.account, channels: found };
  await db.update('cv_research', `niche=eq.${enc(key)}`, { suggest });
  return suggest;
}

const HOOK_SCHEMA = obj({ hooks: arr(obj({ title: S, example: S, count: { type: 'integer' } })) });

/** Hooks: the first ~40 s of the biggest hits (1 bulk transcript call) -> Claude -> 3-4 hook rules. + niche RPM (3 calls). */
export async function findHooks(key) {
  const row = await db.one('cv_research', `select=stats,label&niche=eq.${enc(key)}`);
  const top = (row?.stats?.top || []).filter((v) => v.dur == null || v.dur > 120).slice(0, 6);
  if (top.length < 3) fail(400, 'not_enough_data');
  const nx = await nexlevSession(5);
  const tr = await nx.call('get_bulk_video_transcripts', { videoIds: top.map((v) => v.id) });
  const openings = top.map((v) => ({ v, text: openingOf(tr, v.id) })).filter((x) => x.text.length > 40);
  let rpm = [];
  for (const v of top.slice(0, 3)) {
    try {
      const r = await nx.call('get_video_rpm', { videoId: v.id });
      const n = numOf(r && typeof r === 'object' ? r.prediction?.rpm ?? r.rpm ?? r.RPM ?? r.estimatedRpm ?? r.value : r);
      if (n != null && n > 0 && n < 100) rpm.push(n);
    } catch (e) {
      if (e?.payload?.error === 'nexlev_out_of_calls') break;
    }
  }
  let hooks = [];
  if (openings.length >= 2) {
    const out = await claudeJson({
      system: 'You study how hit YouTube videos START. You get the first seconds of the biggest hits in one niche. Find 3 to 4 hook patterns they share. "title" = an instruction of 3 to 8 words ("Say the price in the first 5 seconds"). "example" = one short real line from the openings (max 14 words, quote it exactly). "count" = in how many of the openings you see it. Very simple English. Never invent lines.',
      content: [{ type: 'text', text: `Niche: ${row.label || key}\n\n` + openings.map((x, i) => `Hit ${i + 1} (${x.v.score}x, "${x.v.title}"):\n${x.text}`).join('\n\n') }],
      schema: HOOK_SCHEMA,
      effort: 'low',
      maxTokens: 3000,
    });
    hooks = (out.json.hooks || []).slice(0, 4).map((h) => ({ ...h, of: openings.length }));
  }
  const hk = { at: nowIso(), by: nx.account, hooks, videos: openings.length, openings: openings.map((x) => ({ id: x.v.id, text: x.text.slice(0, 500) })) }; // kept so the benchmark can check Claude quoted real lines
  const money = rpm.length ? { at: nowIso(), rpm: Math.round((rpm.reduce((a, b) => a + b, 0) / rpm.length) * 100) / 100, videos: rpm.length } : null;
  await db.update('cv_research', `niche=eq.${enc(key)}`, { hooks: hk, ...(money ? { money } : {}) });
  return { hooks: hk, money };
}

/** First ~40 seconds of one video's transcript out of a bulk answer (shape varies: segments, text, per-id map). */
export function openingOf(val, videoId, seconds = 40) {
  const pickFor = (o) => {
    if (!o || typeof o !== 'object') return null;
    if (Array.isArray(o)) {
      const hit = o.find((x) => x && typeof x === 'object' && (x.videoId === videoId || x.video_id === videoId || x.id === videoId));
      return hit || null;
    }
    if (o[videoId]) return o[videoId];
    for (const k of ['transcripts', 'results', 'data', 'videos', 'items']) {
      const f = pickFor(o[k]);
      if (f) return f;
    }
    return null;
  };
  let v = pickFor(val);
  if (!v) return '';
  if (v.data && typeof v.data === 'object' && !Array.isArray(v.data)) v = v.data; // NexLev bulk: results[].data.transcript
  const segs = Array.isArray(v) ? v : v.segments || v.transcript || v.captions || v.subtitles || v.lines || null;
  if (Array.isArray(segs)) {
    const parts = [];
    for (const sg of segs) {
      const sec = sg.startMs != null ? Number(sg.startMs) / 1000 : (() => { const t = Number(sg.start ?? sg.offset ?? sg.time ?? 0); return t > 1000 ? t / 1000 : t; })();
      if (sec > seconds) break;
      parts.push(String(sg.text ?? sg.content ?? sg.line ?? '').trim());
    }
    return parts.join(' ').replace(/\s+/g, ' ').slice(0, 700);
  }
  const txt = typeof v === 'string' ? v : String(v.text || v.transcript || v.content || '');
  return txt.replace(/\s+/g, ' ').slice(0, 450);
}

/* ======================================================================
   DATA
   ====================================================================== */

const USED_COLS = 'id,title,team_id,source,kind,ref,match,by_name,created_at';
const COMP_COLS = 'id,niche,url,yt_id,handle,title,avatar,subs,refreshed_at,error,added_by,created_at';

/** Recount one niche from its competitors' stored videos and save the stats (brief untouched). */
export async function recompute(niche) {
  const key = nicheKey(niche);
  const rows = await db.select('cv_competitors', `select=id,niche,title,handle,videos&niche=ilike.${enc(key)}`);
  const sameKey = rows.filter((r) => nicheKey(r.niche) === key);
  const label = sameKey[0]?.niche || niche;
  if (!sameKey.length) {
    await db.remove('cv_research', `niche=eq.${enc(key)}`);
    return null;
  }
  const comps = sameKey.map((r) => ({ id: r.id, title: r.title, handle: r.handle, videos: r.videos || [] }));
  const stats = computeStats(comps);
  const prev = await db.one('cv_research', `select=own_niches,brief,topics,money&niche=eq.${enc(key)}`);
  const own = await ownChannels(prev?.own_niches || []);
  const compare = own.length ? computeCompare(comps, own, stats) : null;
  const used = await db.select('cv_research_used', `select=${USED_COLS}&niche=eq.${enc(key)}&order=created_at.desc&limit=300`);
  if (compare) compare.proven = computeProven(own, stats, prev?.brief, used);
  const radar = computeRadar({ comps, own, used, tracked: compare?.proven?.tracked || [], topics: prev?.topics?.list || [], formats: prev?.topics?.formats || [], rpm: prev?.money?.rpm || null });
  await db.insert('cv_research', [{ niche: key, label, stats, compare, radar, updated_at: nowIso() }], { upsert: true, onConflict: 'niche', returning: false });
  return stats;
}

/** Our live channels whose niche is one of `ownNiches`, with their stored uploads (cv_research_own). */
async function ownChannels(ownNiches, { withVideos = true } = {}) {
  const keys = new Set((ownNiches || []).map(nicheKey).filter(Boolean));
  if (!keys.size) return [];
  const rows = (await db.select('cv_channels', 'select=id,title,team_id,avatar,url,yt_id,niche&archived_at=is.null&wasted_at=is.null&niche=not.is.null&limit=2000')).filter((c) => keys.has(nicheKey(c.niche)));
  if (!withVideos || !rows.length) return rows;
  const vids = await db.select('cv_research_own', `select=channel_id,videos,refreshed_at&channel_id=in.(${rows.map((r) => r.id).join(',')})`);
  const by = new Map(vids.map((v) => [v.channel_id, v]));
  return rows.map((r) => ({ ...r, videos: by.get(r.id)?.videos || [], refreshed_at: by.get(r.id)?.refreshed_at || null }));
}

/** Upload list by channel id when known (a renamed @handle 404s), newest dates made exact from the feed (2026-12-09). */
async function scanVideos(row, max) {
  const [list, rss] = await Promise.all([yt.channelVideos(yt.scrapeUrl(row), { max }), row.yt_id ? yt.feed(row.yt_id) : null]);
  return yt.exactDates(list, rss);
}

/** Fresh scan + stored list of one of our channels. Stored dates are kept (see yt.keepDates). A stored video that
 *  sits above the last one the scan returned, yet is missing from it, was removed on YouTube and is dropped;
 *  everything below the scan's reach stays. An empty scan never replaces a stored list. */
export function mergeOwn(fresh, old = [], max = MAX_VIDEOS) {
  if (!fresh || !fresh.length) return (old || []).slice(0, max);
  const ids = new Set(fresh.map((v) => v.id));
  const lastSeen = (old || []).reduce((m, v, i) => (ids.has(v.id) ? i : m), -1);
  return [...yt.keepDates(fresh, old), ...(old || []).filter((v, i) => !ids.has(v.id) && (lastSeen < 0 || i > lastSeen))].slice(0, max);
}

/** Read our channels' uploads from YouTube (skips ones read in the last 20 h unless `force`), 3 at a time. */
async function fetchOwn(ownNiches, { force = false, budgetMs = 150000, charge = false } = {}) {
  const t0 = Date.now();
  const list = (await ownChannels(ownNiches))
    .filter((c) => c.url && (force || !c.refreshed_at || Date.now() - Date.parse(c.refreshed_at) > 20 * 3600e3))
    .sort((a, b) => Date.parse(a.refreshed_at || 0) - Date.parse(b.refreshed_at || 0));
  // charge = a person asked for it (POST /api/research/own): one YouTube read per channel from the workspace's
  // daily bucket, taken before the first read. The cron does not charge.
  if (charge && list.length) await spend('ytFetchPerDay', list.length);
  let ok = 0;
  let failed = 0;
  const queue = [...list];
  const worker = async () => {
    while (queue.length && Date.now() - t0 < budgetMs) {
      const c = queue.shift();
      try {
        const old = c.videos || [];
        // long lists: newest 30 on weekdays, a full re-read on Sundays so older views do not go stale
        const fresh = await scanVideos(c, old.length >= 60 && new Date().getUTCDay() !== 0 ? 30 : MAX_VIDEOS);
        if (!fresh.length && old.length) throw new Error('YouTube returned no videos; kept the stored list.');
        const videos = mergeOwn(fresh, old);
        await db.insert('cv_research_own', [{ channel_id: c.id, videos, refreshed_at: nowIso(), error: null }], { upsert: true, onConflict: 'channel_id', returning: false });
        ok++;
      } catch (e) {
        await db.insert('cv_research_own', [{ channel_id: c.id, error: str(dbSafeMessage(e), 200) }], { upsert: true, onConflict: 'channel_id', returning: false });
        failed++;
      }
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  return { ok, failed, left: queue.length };
}

/** Which research niches a team key may open: the ones mapped to a niche of the team's own channels. */
async function teamNicheKeys(key) {
  const [mine, rows] = await Promise.all([
    db.select('cv_channels', `select=niche&team_id=eq.${enc(key.team_id)}&archived_at=is.null&wasted_at=is.null&niche=not.is.null&limit=2000`),
    db.select('cv_research', 'select=niche,own_niches&limit=500'),
  ]);
  const have = new Set(mine.map((c) => nicheKey(c.niche)));
  return new Set(rows.filter((r) => (r.own_niches || []).some((n) => have.has(nicheKey(n)))).map((r) => r.niche));
}

async function fetchCompetitor(row) {
  const now = nowIso();
  try {
    const old = row.videos || (await db.one('cv_competitors', `select=videos&id=eq.${enc(row.id)}`))?.videos || [];
    const fresh = await scanVideos(row, MAX_VIDEOS);
    // 2026-12-09: a layout change / blocked page must not wipe a studied competitor
    if (!fresh.length && old.length >= 5) throw new Error('YouTube returned no videos; kept the stored list.');
    const videos = mergeSnaps(fresh, old); // keeps views-by-day for early outliers (and the stored dates)
    const [u] = await db.update('cv_competitors', `id=eq.${enc(row.id)}`, { videos, refreshed_at: now, error: null, updated_at: now });
    return u;
  } catch (e) {
    await db.update('cv_competitors', `id=eq.${enc(row.id)}`, { error: str(dbSafeMessage(e), 200), updated_at: now });
    return null;
  }
}

/** Claude action plan for our channels in one niche (needs the compare numbers). */
export async function writePlan(key) {
  const row = await db.one('cv_research', `select=*&niche=eq.${enc(key)}`);
  if (!row?.stats?.totals?.scored) fail(400, 'not_enough_data');
  if (!row.compare?.totals?.videos) fail(400, 'no_own_channels');
  const plan = await makePlan(row.label || key, row.stats, row.compare, row.brief);
  await db.update('cv_research', `niche=eq.${enc(key)}`, { plan, plan_at: nowIso(), plan_error: null, updated_at: nowIso() });
  return plan;
}

const BOOL = { type: 'boolean' };
const TOPIC_SCHEMA = obj({
  topics: arr(obj({ name: S, match: arr(S) })),
  formats: arr(obj({ template: S, must: arr(S), starts_number: BOOL, price: BOOL })),
});

/** Claude groups the competitors' hit videos into topics (WHAT the video is about); counting stays in code (radar.js). */
export async function writeTopics(key) {
  const [row, comps] = await Promise.all([
    db.one('cv_research', `select=label,stats&niche=eq.${enc(key)}`),
    db.select('cv_competitors', `select=id,title,niche,videos&niche=ilike.${enc(key)}`),
  ]);
  const hits = [];
  for (const c of comps.filter((r) => nicheKey(r.niche) === key)) {
    const med = channelNormal(c.videos);
    if (med) for (const v of c.videos || []) if (v.views != null && v.views / med >= HIT) hits.push({ t: v.title, s: r2(v.views / med) });
  }
  if (hits.length < 6) fail(400, 'not_enough_data');
  hits.sort((a, b) => b.s - a.s);
  const out = await claudeJson({
    system: 'You sort YouTube hit videos into TOPICS. A topic = what the video is about (the subject people click for), not the title style. ' +
      'Make 8 to 14 topics, each covering at least 2 of the titles. "name" = 2 to 6 plain words ("Whole towns for sale"). ' +
      '"match" = 2 to 6 short lowercase phrases (1 to 3 words) that appear word-for-word in titles of that topic and would NOT match other topics ("town for sale", "entire town"). No prices or numbers in match.\n' +
      'ALSO list 6 to 12 title FORMATS: the reusable skeleton of a title, any topic can be poured in. "template" uses [brackets] for the parts that change ("[N] DIRT CHEAP [State] Farmhouses With Land", "Nobody Wants This $[Price] [Thing]"). ' +
      '"must" = 1 to 3 fixed lowercase words or phrases EVERY title of that format contains word-for-word (not topic words, not numbers). "starts_number" = titles start with a number. "price" = titles contain a $ price. Each format must fit at least 2 of the titles.',
    content: [{ type: 'text', text: `Niche: ${row?.label || key}\nHit titles (score = views vs the channel's normal):\n` + hits.slice(0, 180).map((h) => `${h.s}x  ${h.t}`).join('\n') }],
    schema: TOPIC_SCHEMA,
    effort: 'medium',
    maxTokens: 6000,
  });
  const list = (out.json.topics || []).map((t) => ({ name: str(t.name, 60), match: (t.match || []).map((m) => str(m, 40).toLowerCase()).filter((m) => m.length >= 3).slice(0, 6) })).filter((t) => t.name && t.match.length).slice(0, 14);
  const formats = (out.json.formats || []).map((f) => ({ template: str(f.template, 90), must: (f.must || []).map((m) => str(m, 30).toLowerCase()).filter((m) => m.length >= 2).slice(0, 3), starts_number: !!f.starts_number, price: !!f.price })).filter((f) => f.template && (f.must.length || f.starts_number || f.price)).slice(0, 12);
  await db.update('cv_research', `niche=eq.${enc(key)}`, { topics: { at: nowIso(), list, formats } });
  await recompute(key);
  return list;
}

/** Daily (cron 05:00 UTC), once per workspace inside its own context (lib/handler.js eachOrg): refresh every
 *  competitor + our channels, recount (outliers, slipping, tracker). Once a week per niche (brief older than 6
 *  days): Claude brief, plan, topics on the workspace's own Claude key (none = skipped); NexLev hooks on its own
 *  NexLev accounts. A workspace without competitors costs one query. */
export async function weeklyRefresh({ budgetMs = 250000, gapMs = 600 } = {}) {
  const t0 = Date.now();
  const rows = await db.select('cv_competitors', `select=id,niche,url,yt_id,refreshed_at&order=refreshed_at.asc.nullsfirst&limit=500`);
  const touched = new Set();
  let ok = 0;
  let failed = 0;
  for (const r of rows) {
    if (Date.now() - t0 > budgetMs * 0.6) break; // leave time for the briefs
    const u = await fetchCompetitor(r);
    u ? ok++ : failed++;
    touched.add(nicheKey(r.niche));
    await new Promise((res) => setTimeout(res, gapMs));
  }
  let briefs = 0;
  const ai = touched.size ? await claudeReady() : false; // this workspace's own Claude key; none = numbers only
  const own = { ok: 0, failed: 0 }; // 2026-12-09: was thrown away, so own-channel failures never reached the cron log
  for (const key of touched) {
    const row = await db.one('cv_research', `select=own_niches,brief_at,topics&niche=eq.${enc(key)}`);
    if (row?.own_niches?.length && Date.now() - t0 < budgetMs * 0.75) {
      const got = await fetchOwn(row.own_niches, { budgetMs: Math.max(10000, budgetMs * 0.75 - (Date.now() - t0)) });
      own.ok += got.ok;
      own.failed += got.failed;
    }
    const stats = await recompute(key);
    const weekly = !row?.brief_at || Date.now() - Date.parse(row.brief_at) > 6 * DAY;
    if (stats?.totals?.scored && ai && Date.now() - t0 < budgetMs && (weekly || !row?.topics)) {
      try { await writeTopics(key); } catch (e) { /* next run tries again */ }
    }
    if (weekly && stats?.totals?.scored && Date.now() - t0 < budgetMs) {
      try { await findHooks(key); } catch (e) { /* NexLev may be out of calls: keep last week's */ }
    }
    if (weekly && stats?.totals?.scored && Date.now() - t0 < budgetMs && ai) {
      try {
        await writeBrief(key);
        briefs++;
      } catch (e) {
        await db.update('cv_research', `niche=eq.${enc(key)}`, { brief_error: str(e?.payload?.error || dbSafeMessage(e), 200) });
      }
      if (row?.own_niches?.length && Date.now() - t0 < budgetMs) {
        try {
          await writePlan(key);
        } catch (e) {
          await db.update('cv_research', `niche=eq.${enc(key)}`, { plan_error: str(e?.payload?.error || dbSafeMessage(e), 200) });
        }
      }
    }
  }
  return { refreshed: ok, failed, niches: touched.size, briefs, own };
}

/* ======================================================================
   ROUTES  (/api/research/...) — admin only (handler.js checks the session)
   ====================================================================== */

// Per-key caps stay; the workspace's own daily buckets (lib/limits.js: titleCheck, aiCall, ytFetch) sit on top of
// them, so an admin cannot multiply a cap by minting keys.
const CHECK_DAILY_CAP = 60; // title checks per team key per 24 h (each is a Claude call on the workspace's key)
const CHECK_DAILY_CAP_ADMIN = 300;
const USED_DAILY_CAP = 100; // tracked titles + tasks a team may add per 24 h (junk pushes real rows out of the 300 window)
const dayAgo = () => new Date(Date.now() - 86400e3).toISOString();
async function usedCap(ctx) {
  if (isAdmin(ctx.key) || !ctx.key.team_id) return;
  const n = await db.count('cv_research_used', `team_id=eq.${enc(ctx.key.team_id)}&created_at=gte.${enc(dayAgo())}`);
  if (n >= USED_DAILY_CAP) fail(429, 'used_cap', { message: 'Your team added too many titles today. Try again tomorrow.' });
}

export async function routeResearchApi(ctx, method, r, params) {
  const admin = isAdmin(ctx.key);
  const is = (m, ...segs) => method === m && r.length === segs.length + 1 && segs.every((s, i) => s === '*' || s === r[i + 1]);
  // Team keys: read the niches mapped to their own channels + title checker. Nothing else.
  const teamRead = is('GET') || is('GET', 'niche') || is('POST', 'check') || is('POST', 'used') || is('POST', 'assign') || is('DELETE', 'assign', '*');
  if (!admin && !teamRead) fail(403, 'admin_only');
  const teamKeys = admin ? null : await teamNicheKeys(ctx.key);
  const mayRead = (key) => admin || teamKeys.has(key);

  // GET /api/research -> niches with counts (+ the niches used on our own channels, for the picker)
  if (is('GET')) {
    const [comps, res, own] = await Promise.all([
      db.select('cv_competitors', 'select=niche&limit=2000'),
      db.select('cv_research', 'select=niche,label,brief_at,updated_at&limit=500'),
      db.select('cv_channels', 'select=niche&niche=not.is.null&archived_at=is.null&wasted_at=is.null&limit=2000'),
    ]);
    const map = new Map();
    for (const c of comps) {
      const k = nicheKey(c.niche);
      if (!map.has(k)) map.set(k, { key: k, label: c.niche, competitors: 0, brief_at: null });
      map.get(k).competitors++;
    }
    for (const x of res) if (map.has(x.niche)) Object.assign(map.get(x.niche), { label: x.label || map.get(x.niche).label, brief_at: x.brief_at });
    const ownNiches = [...new Set(own.map((c) => str(c.niche, 60)).filter(Boolean))].sort();
    const niches = [...map.values()].filter((n) => mayRead(n.key)).sort((a, b) => a.label.localeCompare(b.label));
    return json(ctx.res, 200, { niches, ownNiches: admin ? ownNiches : [], ai: await claudeReady(), admin });
  }

  // GET /api/research/niche?key=... -> competitors + stats + brief
  if (is('GET', 'niche')) {
    const key = nicheKey(params.get('key'));
    if (!key) fail(400, 'niche_required');
    if (!mayRead(key)) fail(404, 'not_found');
    const [comps, row, own] = await Promise.all([
      db.select('cv_competitors', `select=${COMP_COLS}&niche=ilike.${enc(key)}&order=created_at.asc`),
      db.one('cv_research', `select=*&niche=eq.${enc(key)}`),
      admin ? db.select('cv_channels', 'select=niche&niche=not.is.null&archived_at=is.null&wasted_at=is.null&limit=2000') : [],
    ]);
    let compare = row?.compare || null;
    let plan = row?.plan || null;
    let radar = row?.radar || null;
    if (!admin && radar) {
      // a team: outliers + missing topics as they are; our hits of other teams without the channel name; only its own slipping channels
      const mineCh = new Set((compare?.channels || []).filter((c) => c.team_id === ctx.key.team_id).map((c) => c.id));
      const tracked = (compare?.proven?.tracked || []).filter((t) => (t.ch ? mineCh.has(t.ch) : t.team_id === ctx.key.team_id));
      // 2026-12-09: another team's hit goes out without video id, views and team id (the id led straight to the
      // channel), and "who took it" lists never carry other teams' ids ('other' keeps the "Taken" mark).
      const mineOnly = (ts) => [...new Set((ts || []).map((t) => (t === ctx.key.team_id ? t : 'other')))];
      const trim = (list) => (Array.isArray(list) ? list.map((x) => ({ ...x, teams: mineOnly(x.teams) })) : list);
      radar = {
        ...radar,
        outliers: trim(radar.outliers),
        topics: trim(radar.topics),
        ourHits: (radar.ourHits || []).map((v) =>
          v.team_id === ctx.key.team_id
            ? { ...v, teams: mineOnly(v.teams) }
            : { id: null, title: v.title, score: v.score, days: v.days, chTitle: 'Other team', ch: null, teams: mineOnly(v.teams) },
        ),
        slipping: (radar.slipping || []).filter((c) => c.team_id === ctx.key.team_id),
        score: scoreOf(tracked, radar.normalRate, row?.money?.rpm || null),
      };
    }
    if (!admin && compare) {
      // a team sees only its own channels in the compare and the plan
      const mine = new Set(compare.channels.filter((c) => c.team_id === ctx.key.team_id).map((c) => c.id));
      const names = new Set(compare.channels.filter((c) => mine.has(c.id)).map((c) => c.title.toLowerCase()));
      compare = { ...compare, channels: compare.channels.filter((c) => mine.has(c.id)), top: compare.top.filter((v) => mine.has(v.ch)), flops: compare.flops.filter((v) => mine.has(v.ch)) };
      if (compare.proven) compare.proven = { ...compare.proven, tracked: compare.proven.tracked.filter((t) => (t.ch ? mine.has(t.ch) : t.team_id === ctx.key.team_id)) };
      if (plan) plan = { ...plan, channels: (plan.channels || []).filter((c) => names.has(String(c.channel).toLowerCase())) };
    }
    const ownNiches = [...new Set(own.map((c) => str(c.niche, 60)).filter(Boolean))].sort();
    return json(ctx.res, 200, {
      key,
      label: row?.label || comps[0]?.niche || key,
      competitors: comps.filter((c) => nicheKey(c.niche) === key),
      stats: row?.stats || null,
      brief: row?.brief || null,
      brief_at: row?.brief_at || null,
      brief_error: row?.brief_error || null,
      suggest: admin ? row?.suggest || null : null,
      hooks: row?.hooks || null,
      money: row?.money || null,
      own_niches: row?.own_niches || [],
      own_suggest: admin && !(row?.own_niches || []).length ? guessOwnNiches(key, ownNiches) : [],
      own_all: admin ? ownNiches : [],
      compare,
      radar,
      topics_at: row?.topics?.at || null,
      openings: (row?.hooks?.openings || []).map((o) => {
        const v = (row?.stats?.top || []).find((x) => x.id === o.id) || {};
        return { id: o.id, text: String(o.text || '').slice(0, 260), title: v.title || '', score: v.score ?? null, chTitle: v.chTitle || '' };
      }).slice(0, 6),
      plan,
      plan_at: row?.plan_at || null,
      plan_error: row?.plan_error || null,
      ai: await claudeReady(),
      admin,
    });
  }

  // POST /api/research/competitors {niche, url} -> resolve + fetch videos + recount
  if (is('POST', 'competitors')) {
    const body = await readBody(ctx.req, 8192);
    const niche = str(body.niche, 60).replace(/\s+/g, ' ');
    if (!niche) fail(400, 'niche_required');
    if (!yt.normalizeYouTubeUrl(body.url)) fail(400, 'invalid_url');
    const count = await db.count('cv_competitors', `niche=ilike.${enc(nicheKey(niche))}`);
    if (count >= MAX_COMPETITORS_NICHE) fail(400, 'too_many_competitors');
    if ((await db.count('cv_competitors')) >= MAX_COMPETITORS) fail(400, 'too_many_competitors', { max: MAX_COMPETITORS });
    await spend('ytFetchPerDay', 2); // the channel page + its upload list
    let info;
    try {
      info = await yt.resolve(body.url, { recentLimit: 1 });
    } catch (e) {
      fail(400, 'channel_not_found', { message: str(dbSafeMessage(e), 160) });
    }
    const existing = info.yt_id ? await db.select('cv_competitors', `select=id,niche&yt_id=eq.${enc(info.yt_id)}`) : [];
    if (existing.some((x) => nicheKey(x.niche) === nicheKey(niche))) fail(409, 'already_added');
    const sameNiche = await db.select('cv_competitors', `select=niche&niche=ilike.${enc(nicheKey(niche))}&limit=1`);
    const now = nowIso();
    const [row] = await db.insert('cv_competitors', [{
      niche: sameNiche[0]?.niche || niche,
      url: info.url,
      yt_id: info.yt_id,
      handle: info.handle,
      title: info.title,
      avatar: info.avatar,
      subs: info.subs,
      added_by: ctx.key.name || null,
      created_at: now,
      updated_at: now,
    }]);
    const fresh = await fetchCompetitor(row);
    const stats = await recompute(niche);
    await log(ctx, 'research_add', { detail: `${info.title} -> ${niche}` });
    const { videos, ...out } = fresh || row;
    return json(ctx.res, 201, { competitor: { ...out, videoCount: (videos || []).length }, stats });
  }

  // POST /api/research/competitors/:id/refresh
  if (is('POST', 'competitors', '*', 'refresh')) {
    if (!isUuid(r[2])) fail(404, 'not_found');
    const row = await db.one('cv_competitors', `select=id,niche,url,yt_id&id=eq.${enc(r[2])}`);
    if (!row) fail(404, 'not_found');
    await spend('ytFetchPerDay');
    const u = await fetchCompetitor(row);
    if (!u) fail(502, 'youtube_failed');
    await recompute(row.niche);
    return json(ctx.res, 200, { ok: true, videoCount: (u.videos || []).length });
  }

  // DELETE /api/research/competitors/:id
  if (is('DELETE', 'competitors', '*')) {
    if (!isUuid(r[2])) fail(404, 'not_found');
    const row = await db.one('cv_competitors', `select=id,niche,title&id=eq.${enc(r[2])}`);
    if (!row) fail(404, 'not_found');
    await db.remove('cv_competitors', `id=eq.${enc(row.id)}`);
    await recompute(row.niche);
    await log(ctx, 'research_remove', { detail: `${row.title} <- ${row.niche}` });
    return json(ctx.res, 200, { ok: true });
  }

  // POST /api/research/brief {niche}
  if (is('POST', 'brief')) {
    const body = await readBody(ctx.req, 4096);
    const key = nicheKey(body.niche);
    if (!key) fail(400, 'niche_required');
    try {
      const brief = await writeBrief(key);
      await log(ctx, 'research_brief', { detail: key });
      return json(ctx.res, 200, { brief, brief_at: nowIso() });
    } catch (e) {
      if (e instanceof HttpError) await db.update('cv_research', `niche=eq.${enc(key)}`, { brief_error: str(e.payload?.error, 120) }).catch(() => {});
      throw e;
    }
  }

  // POST /api/research/own {niche, own:[our niche labels], refresh?} -> read our channels' uploads + compare
  if (is('POST', 'own')) {
    const body = await readBody(ctx.req, 8192);
    const key = nicheKey(body.niche);
    if (!key) fail(400, 'niche_required');
    const row = await db.one('cv_research', `select=niche,own_niches&niche=eq.${enc(key)}`);
    if (!row) fail(400, 'not_enough_data');
    const own = Array.isArray(body.own) ? [...new Set(body.own.map((x) => str(x, 60)).filter(Boolean))].slice(0, 20) : row.own_niches || [];
    await db.update('cv_research', `niche=eq.${enc(key)}`, { own_niches: own, ...(own.length ? {} : { compare: null, plan: null }) });
    const got = own.length ? await fetchOwn(own, { force: Boolean(body.refresh), charge: true }) : { ok: 0, failed: 0, left: 0 };
    await recompute(key);
    const after = await db.one('cv_research', `select=compare&niche=eq.${enc(key)}`);
    await log(ctx, 'research_own', { detail: `${key}: ${own.join(', ') || 'none'} (${got.ok} read)` });
    return json(ctx.res, 200, { own_niches: own, read: got, compare: after?.compare || null });
  }

  // POST /api/research/plan {niche}
  if (is('POST', 'plan')) {
    const body = await readBody(ctx.req, 4096);
    const key = nicheKey(body.niche);
    if (!key) fail(400, 'niche_required');
    try {
      const plan = await writePlan(key);
      await log(ctx, 'research_plan', { detail: key });
      return json(ctx.res, 200, { plan, plan_at: nowIso() });
    } catch (e) {
      if (e instanceof HttpError) await db.update('cv_research', `niche=eq.${enc(key)}`, { plan_error: str(e.payload?.error, 120) }).catch(() => {});
      throw e;
    }
  }

  // POST /api/research/used {niche, title, source} — a title the team copied / checked (learning loop)
  if (is('POST', 'used')) {
    const body = await readBody(ctx.req, 4096);
    const key = nicheKey(body.niche);
    const title = str(body.title, 150);
    if (!key || title.length < 5) fail(400, 'title_required');
    if (!mayRead(key)) fail(404, 'not_found');
    await usedCap(ctx);
    const source = ['copy', 'check', 'idea'].includes(body.source) ? body.source : 'copy';
    try {
      await db.insert('cv_research_used', [{ niche: key, title, source, team_id: ctx.key.team_id || null, by_name: str(ctx.key.name, 80) || null }], { returning: false });
    } catch (e) {
      if (e?.code !== '23505') throw e; // already tracked: fine
    }
    await recompute(key); // DB only (no YouTube): the title shows as tracked right away
    return json(ctx.res, 200, { ok: true });
  }

  // POST /api/research/assign {niche, kind: outlier|topic|ours, title, ref?, match?, team_id?} -> one task for one team
  if (is('POST', 'assign')) {
    const body = await readBody(ctx.req, 8192);
    const key = nicheKey(body.niche);
    const title = str(body.title, 150);
    if (!key || title.length < 3) fail(400, 'title_required');
    if (!mayRead(key)) fail(404, 'not_found');
    const kind = ['outlier', 'topic', 'ours'].includes(body.kind) ? body.kind : 'outlier';
    const team = admin ? (isUuid(body.team_id) ? body.team_id : null) : ctx.key.team_id;
    if (!team) fail(400, 'team_required');
    await usedCap(ctx);
    if (admin && !(await db.one('cv_teams', `select=id&id=eq.${enc(team)}`))) fail(400, 'team_required');
    const match = Array.isArray(body.match) ? body.match.map((m) => str(m, 40).toLowerCase()).filter((m) => m.length >= 3).slice(0, 6) : null;
    try {
      await db.insert('cv_research_used', [{ niche: key, title, source: 'assign', kind, ref: str(body.ref, 40) || null, match: match && match.length ? match : null, team_id: team, by_name: str(ctx.key.name, 80) || null }], { returning: false });
    } catch (e) {
      if (e?.code !== '23505') throw e; // this team already has it
    }
    await log(ctx, 'research_assign', { detail: `${key}: ${kind} "${title}"` });
    await recompute(key);
    return json(ctx.res, 200, { ok: true });
  }

  // DELETE /api/research/assign/:id — take an assignment back (admin, or the team that has it)
  if (is('DELETE', 'assign', '*')) {
    if (!isUuid(r[2])) fail(404, 'not_found');
    const u = await db.one('cv_research_used', `select=id,niche,team_id,source&id=eq.${enc(r[2])}`);
    if (!u || u.source !== 'assign' || (!admin && u.team_id !== ctx.key.team_id)) fail(404, 'not_found');
    await db.remove('cv_research_used', `id=eq.${enc(u.id)}`);
    await recompute(u.niche);
    return json(ctx.res, 200, { ok: true });
  }

  // POST /api/research/topics {niche} — Claude groups the hits into topics (admin; the daily cron does it weekly)
  if (is('POST', 'topics')) {
    const body = await readBody(ctx.req, 4096);
    const key = nicheKey(body.niche);
    if (!key) fail(400, 'niche_required');
    const list = await writeTopics(key);
    await log(ctx, 'research_topics', { detail: `${key}: ${list.length} topics` });
    return json(ctx.res, 200, { topics: list.length });
  }

  // POST /api/research/find {niche} — NexLev: competitors like our strongest one (admin)
  if (is('POST', 'find')) {
    const body = await readBody(ctx.req, 4096);
    const key = nicheKey(body.niche);
    if (!key) fail(400, 'niche_required');
    const suggest = await findCompetitors(key);
    await log(ctx, 'research_find', { detail: `${key}: ${suggest.channels.length} suggested (NexLev ${suggest.by})` });
    return json(ctx.res, 200, { suggest });
  }

  // POST /api/research/hooks {niche} — NexLev transcripts of the hits -> hook rules + niche RPM (admin)
  if (is('POST', 'hooks')) {
    const body = await readBody(ctx.req, 4096);
    const key = nicheKey(body.niche);
    if (!key) fail(400, 'niche_required');
    const out = await findHooks(key);
    await log(ctx, 'research_hooks', { detail: `${key}: ${out.hooks.hooks.length} hooks (NexLev ${out.hooks.by})` });
    return json(ctx.res, 200, out);
  }

  // POST /api/research/check {niche, title}
  if (is('POST', 'check')) {
    const body = await readBody(ctx.req, 4096);
    const key = nicheKey(body.niche);
    const title = str(body.title, 150);
    if (!key) fail(400, 'niche_required');
    if (title.length < 5) fail(400, 'title_required');
    if (!mayRead(key)) fail(404, 'not_found');
    // 2026-12-09: every check is a Claude call on the workspace's key and had no limit at all. The row is written
    // BEFORE the call (parallel calls count; no row = no call). No key = no row and no count.
    if (!(await claudeReady())) fail(409, 'no_claude_key', { message: 'No Claude key is set for this workspace. Add one in Settings.' });
    const cap = admin ? CHECK_DAILY_CAP_ADMIN : CHECK_DAILY_CAP;
    const today = await db.count('cv_activity', `key_id=eq.${enc(ctx.key.id)}&action=eq.research_check&at=gte.${enc(dayAgo())}`);
    if (today >= cap) fail(429, 'check_cap', { message: `You checked ${today} titles in the last 24 hours. Try again tomorrow.` });
    await spend('titleChecksPerDay'); // the whole workspace's daily bucket, whatever key asks
    await logStrict(ctx, 'research_check', { detail: `${key}: "${title}"` });
    return json(ctx.res, 200, await checkTitle(key, title));
  }

  return json(ctx.res, 404, { error: 'not_found' });
}
