// Research Pro (2026-12-01): numbers that help a team scale, no basic advice.
// Pure numbers, unit-tested (test/radar.test.js). Built from data the app already stores:
//   competitor uploads (cv_competitors.videos), our uploads (cv_research_own), assignments (cv_research_used),
//   Claude's topic list (cv_research.topics). recompute() in research.js saves the result as cv_research.radar.
//
//   outliers  competitor videos from the last 14 days at >= 3x their channel's normal (blowing up right now)
//   topics    hit topics of the competitors that we made 0 times (or only flops)
//   ourHits   our videos from the last 30 days at >= 2x their channel's normal -> repeat on other channels
//   slipping  our channels whose last 5 videos are at <= 0.5x their normal, or no upload for 7+ days
//   score     assigned / copied titles -> how many became hits vs our normal hit rate, extra views, est. $
import { median, r2, titleSimilarity, HIT, OWN_HIT, OWN_FLOP } from './research.js';
import { keepDates } from './youtube.js';

const DAY = 86400e3;
const MIN_AGE = 3 * DAY; // younger videos are not judged into a channel's normal
const ageDays = (v, now) => (v.published ? Math.max(0, Math.floor((now - Date.parse(v.published)) / DAY)) : null);

/** Typical views of a channel = median of its uploads that are at least 3 days old (needs 5). */
export function channelNormal(videos, now = Date.now()) {
  const old = (videos || []).filter((v) => v && v.views > 0 && (!v.published || now - Date.parse(v.published) >= MIN_AGE));
  return old.length >= 5 ? median(old.map((v) => v.views)) : 0;
}

/* ---------- early outliers (catch a hit in its first days) ----------
 * The daily scan keeps each young video's views per day of age in v.snap = {"1": views, "2": views, ...} (days 0-7).
 * Expected views at age N = median of the channel's own snap[N] (once 4+ videos have one), else normal x a typical curve. */
export const SNAP_DAYS = 7;
const CURVE = [0.12, 0.3, 0.42, 0.5, 0.56, 0.61, 0.65, 0.68]; // rough share of a video's "normal" views by day 0..7 (replaced once learned)

/** Fresh scan + the stored list -> fresh videos with their snapshots carried over and today's added. */
export function mergeSnaps(fresh, old, now = Date.now()) {
  const prev = new Map((old || []).filter((v) => v && v.snap).map((v) => [v.id, v.snap]));
  // 2026-12-09: keep the stored publish date (the scan only has "2 weeks ago", which made "last 14 days" cover 21).
  return keepDates(fresh, old).map((v) => {
    const age = ageDays(v, now);
    const snap = { ...(prev.get(v.id) || {}) };
    if (age != null && age <= SNAP_DAYS && v.views != null) snap[age] = v.views;
    return Object.keys(snap).length ? { ...v, snap } : v;
  });
}

/** Views a video of this channel usually has at `age` days. */
export function expectedAt(videos, normal, age) {
  const a = Math.min(SNAP_DAYS, Math.max(0, age));
  const seen = (videos || []).map((v) => v.snap && v.snap[a]).filter((x) => x > 0);
  if (seen.length >= 4) return { views: median(seen), learned: true };
  return { views: normal * CURVE[a], learned: false };
}

const norm = (s) => ' ' + String(s || '').toLowerCase().replace(/[’']/g, '').replace(/[^a-z0-9$]+/g, ' ').trim() + ' ';
/** Does a title belong to a topic? Topic = Claude's short phrases ("town for sale", "village for sale"). */
export function inTopic(title, match) {
  const t = norm(title);
  return (match || []).some((p) => {
    const q = norm(p).trim();
    return q.length >= 3 && t.includes(' ' + q + ' ');
  });
}

/** Does a title use a format? f = {must:[fixed phrases, all needed], starts_number, price} from Claude. */
export function inFormat(title, f) {
  if (!f) return false;
  const t = norm(title);
  if (f.starts_number && !/^\s*\d/.test(String(title))) return false;
  if (f.price && !/\$\s?\d/.test(String(title))) return false;
  return (f.must || []).every((p) => {
    const q = norm(p).trim();
    return q && t.includes(' ' + q + ' ');
  });
}

/** Title formats: how often competitors use each, how it does vs their other videos, rising or not, do we use it. */
export function computeFormats(formats, compVids, ownVids) {
  const judged = compVids.filter((v) => !v.early && (v.days == null || v.days >= 3));
  const all = median(judged.map((v) => v.score)) || 1;
  return (formats || []).map((f) => {
    const list = judged.filter((v) => inFormat(v.title, f));
    if (list.length < 3) return null;
    const recent = list.filter((v) => v.days != null && v.days <= 30).length;
    const before = list.filter((v) => v.days != null && v.days > 30 && v.days <= 120).length / 3; // per 30 days
    const ours = ownVids.filter((v) => inFormat(v.title, f));
    const oursJudged = ours.filter((v) => v.score != null && v.days != null && v.days >= 7);
    const best = [...list].sort((a, b) => b.score - a.score)[0];
    return {
      template: f.template, must: f.must,
      n: list.length,
      hitRate: Math.round((list.filter((v) => v.score >= HIT).length / list.length) * 100),
      lift: r2(median(list.map((v) => v.score)) / all),
      recent,
      trend: recent >= 2 ? (before > 0 ? r2(recent / before) : 9) : null, // uses in the last 30 days vs a normal month before
      ours: ours.length,
      ourLift: oursJudged.length >= 3 ? r2(median(oursJudged.map((v) => v.score))) : null,
      example: best ? { id: best.id, title: best.title, score: r2(best.score), chTitle: best.chTitle } : null,
    };
  }).filter((x) => x && ((x.lift >= 1.2 && x.hitRate >= 15) || x.ours >= 3)).sort((a, b) => b.lift * Math.log(1 + b.n) - a.lift * Math.log(1 + a.n)).slice(0, 8);
}

/** Did any of our uploads already cover this competitor video? (same main words) */
const covered = (title, ours) => ours.some((v) => titleSimilarity(title, v.title) >= 0.6);

/**
 * comps: [{id,title,videos}] competitors · own: [{id,title,team_id,avatar,videos}] our channels in the niche
 * used: cv_research_used rows (+ tracked from computeProven) · topics: [{name, match:[phrases]}] · rpm: niche RPM
 */
export function computeRadar({ comps = [], own = [], used = [], tracked = [], topics = [], formats = [], rpm = null } = {}, now = Date.now()) {
  // --- competitors, each video vs its own channel's normal
  const compVids = [];
  for (const c of comps) {
    const med = channelNormal(c.videos, now);
    if (!med) continue;
    for (const v of c.videos || []) {
      if (!v || !v.title || v.views == null) continue;
      const days = ageDays(v, now);
      let score = v.views / med;
      let early = false;
      if (days != null && days <= SNAP_DAYS) {
        // a young video is judged against what this channel's videos usually have at the same age
        const exp = expectedAt(c.videos, med, days);
        const vel = exp.views > 0 ? v.views / exp.views : 0;
        // until the channel's own day-by-day numbers are learned the curve is a guess, so ask for 5x then
        if (score < HIT && vel >= (exp.learned ? HIT : 5)) (early = true), (score = vel);
      }
      compVids.push({ ...v, score, early, ch: c.id, chTitle: c.title, days });
    }
  }
  // --- ours, same rule
  const ownVids = [];
  const ownMed = new Map();
  for (const c of own) {
    const med = channelNormal(c.videos, now);
    ownMed.set(c.id, med);
    for (const v of c.videos || []) if (v && v.title) ownVids.push({ ...v, score: med && v.views != null ? v.views / med : null, ch: c.id, chTitle: c.title, team_id: c.team_id || null, days: ageDays(v, now) });
  }
  const assigns = used.filter((u) => u.source === 'assign');
  const teamsFor = (test) => [...new Set(assigns.filter(test).map((u) => u.team_id).filter(Boolean))];

  // 1. outliers: last 14 days, >= 3x, newest big ones first
  const outliers = compVids
    .filter((v) => v.days != null && v.days < 14 && v.score >= HIT) // < 14: a first-seen "2 weeks ago" video is outside
    .sort((a, b) => b.score - a.score)
    .slice(0, 15)
    .map((v) => ({
      id: v.id, title: v.title, views: v.views, score: r2(v.score), days: v.days, early: v.early, ch: v.ch, chTitle: v.chTitle, dur: v.dur ?? null,
      done: covered(v.title, ownVids.filter((o) => o.days == null || o.days <= 60)),
      teams: teamsFor((u) => u.ref === v.id),
    }));

  // 2. topics we are missing (Claude named the topics; counting is code)
  const compHits = compVids.filter((v) => v.score >= HIT && !v.early && (v.days == null || v.days >= 3));
  const topicRows = (topics || []).map((t) => {
    const hits = compHits.filter((v) => inTopic(v.title, t.match));
    const ours = ownVids.filter((v) => inTopic(v.title, t.match));
    const ourHits = ours.filter((v) => v.score != null && v.score >= OWN_HIT).length;
    const ourFlops = ours.filter((v) => v.score != null && v.days >= 7 && v.score <= OWN_FLOP).length;
    const best = [...hits].sort((a, b) => b.score - a.score)[0];
    return {
      name: t.name, match: t.match, hits: hits.length, ours: ours.length, ourHits, ourFlops,
      avg: hits.length ? r2(median(hits.map((v) => v.score))) : 0,
      example: best ? { id: best.id, title: best.title, score: r2(best.score), chTitle: best.chTitle } : null,
      teams: teamsFor((u) => u.kind === 'topic' && u.title === t.name),
    };
  });
  const missing = topicRows
    .filter((t) => t.hits >= 2 && t.ourHits === 0 && t.ours <= 1)
    .sort((a, b) => b.hits * Math.log(1 + b.avg) - a.hits * Math.log(1 + a.avg))
    .slice(0, 8);

  // 3. our hits from the last 30 days -> make the same topic on other channels / teams
  const ourHits = ownVids
    .filter((v) => v.score != null && v.days != null && v.days < 30 && v.days >= 2 && v.score >= OWN_HIT) // < 30: "1 month ago" is outside
    .sort((a, b) => b.score - a.score)
    .slice(0, 8)
    .map((v) => ({ id: v.id, title: v.title, views: v.views, score: r2(v.score), days: v.days, ch: v.ch, chTitle: v.chTitle, team_id: v.team_id, teams: teamsFor((u) => u.ref === v.id || (u.kind === 'ours' && !u.ref && u.title === v.title)) })); // no ref: taken by a team that may not see the id

  // 4. slipping channels
  const slipping = [];
  for (const c of own) {
    const med = ownMed.get(c.id);
    const list = (c.videos || []).filter((v) => v && v.title);
    const last = list.map((v) => ageDays(v, now)).filter((x) => x != null).sort((a, b) => a - b)[0];
    // 2026-12-09: a young video counts once it is already above the flop line (it can only gain views), so a
    // channel with a fresh hit is no longer listed as slipping.
    const judged = list.filter((v) => v.views != null && v.published && (now - Date.parse(v.published) >= MIN_AGE || (med > 0 && v.views > OWN_FLOP * med))).slice(0, 5);
    const recent = med && judged.length >= 3 ? median(judged.map((v) => v.views)) / med : null;
    const idle = last != null && last >= 7 ? last : null;
    if ((recent != null && recent <= 0.5) || idle) {
      slipping.push({
        ch: c.id, title: c.title, team_id: c.team_id || null, avatar: c.avatar || null,
        recent: recent != null ? r2(recent) : null, idle,
        spark: med ? list.filter((v) => v.views != null).slice(0, 8).reverse().map((v) => r2(Math.min(3, v.views / med))) : [],
      });
    }
  }
  slipping.sort((a, b) => (a.recent ?? 1) - (b.recent ?? 1) || (b.idle || 0) - (a.idle || 0));

  // 5. scoreboard: our normal hit rate (last 90 days) vs the hit rate of what we copied from here
  const recentOwn = ownVids.filter((v) => v.score != null && v.days != null && v.days >= 7 && v.days <= 90);
  const normalRate = recentOwn.length >= 10 ? Math.round((recentOwn.filter((v) => v.score >= OWN_HIT).length / recentOwn.length) * 100) : null;
  return {
    at: new Date(now).toISOString(),
    outliers,
    topics: missing,
    topicsAll: topicRows.length,
    formats: computeFormats(formats, compVids, ownVids),
    ourHits,
    slipping: slipping.slice(0, 20),
    normalRate,
    score: scoreOf(tracked, normalRate, rpm, now),
  };
}

/** Scoreboard over the copies of the last 30 days (tracked = computeProven().tracked, checks excluded). */
export function scoreOf(tracked, normalRate, rpm, now = Date.now()) {
  const list = (tracked || []).filter((t) => t.source !== 'check' && now - Date.parse(t.at) <= 30 * DAY);
  const judged = list.filter((t) => ['hit', 'flop', 'normal'].includes(t.status));
  const hits = list.filter((t) => t.status === 'hit').length;
  const extra = judged.reduce((a, t) => a + (t.views != null && t.med ? Math.max(0, t.views - t.med) : 0), 0);
  return {
    copies: list.length,
    made: list.filter((t) => t.status !== 'not_uploaded').length,
    hits,
    flops: list.filter((t) => t.status === 'flop').length,
    waiting: list.filter((t) => t.status === 'waiting' || t.status === 'not_uploaded').length,
    rate: judged.length >= 3 ? Math.round((hits / judged.length) * 100) : null,
    normalRate,
    extraViews: Math.round(extra),
    revenue: rpm ? Math.round((extra / 1000) * rpm) : null,
  };
}
