// Channel ranking + Gmail drop/keep suggestions. Pure functions, no DB.

export const DEFAULT_GMAIL_RULES = {
  minVideos: 10,
  dropMaxSubs: 100,
  dropMaxBestViews: 1000,
  dropMaxAvgViews: 100,
  keepMinSubs: 1000,
  keepMinBestViews: 10000,
  enabled: true,
  secureWithinHours: 48,
  retryAfterDays: 60, // wasted Gmails can be retried after resting this long
};
export const SUGGEST_KINDS = ['gmail_drop_suggest', 'gmail_keep_suggest'];
export const MIN_RANK_VIDEOS = 3;
const DAY = 86400000;

const n = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
const fmt = (v) => Math.round(Number(v) || 0).toLocaleString('en-US');

/** avg/best views of the stored latest videos (cv_channels.recent). */
export function videoMetrics(recent) {
  const views = (Array.isArray(recent) ? recent : []).map((v) => n(v?.views)).filter((v) => v != null);
  if (!views.length) return { avgViews: null, bestViews: null, sampled: 0 };
  return {
    avgViews: Math.round(views.reduce((a, b) => a + b, 0) / views.length),
    bestViews: Math.max(...views),
    sampled: views.length,
  };
}

const videoCount = (c) => n(c.videos) ?? (Array.isArray(c.recent) ? c.recent.length : 0);
const logPart = (v, decades) => Math.min(1, Math.log10(Math.max(0, Number(v) || 0) + 1) / decades);

/**
 * 0-100: avg views per recent video (log, 35%) + views per 28 days (log, 30%) + subs (log, 20%)
 * + subs gained per 28 days (log, 15%). Absolute numbers only: a % growth gave a 2 -> 4 sub channel the
 * same credit as a real breakout. < 3 videos -> null ("too new").
 */
export function rankScore({ avgViews, views28, subs, subsGained28, videos }) {
  if ((Number(videos) || 0) < MIN_RANK_VIDEOS) return null;
  const s =
    35 * logPart(avgViews, 6) +
    30 * logPart(views28, 7) +
    20 * logPart(subs, 6) +
    15 * logPart(subsGained28, 5);
  return Math.round(s * 10) / 10;
}

/**
 * Gain of `field` per 28 days. Baseline = the stats row on/before 28 days ago, else the oldest row; when the
 * history is shorter than 28 days the gain is scaled up to a 28-day pace (min 3 days of history, so one noisy
 * day can't explode), so newly added channels aren't stuck at 0 for their first month.
 */
export function pace28(rows, field, current, now = Date.now()) {
  // 2026-12-09: only rows that have the number. A null in the baseline row gave "0 gained" and halved the rank.
  rows = (rows || []).filter((r) => r[field] != null);
  if (!rows.length) return 0;
  const cutoff = new Date(now - 28 * DAY).toISOString().slice(0, 10);
  let base = null;
  for (const r of rows) if (r.day <= cutoff) base = r;
  base = base || rows[0];
  const cur = current ?? rows[rows.length - 1][field];
  if (base?.[field] == null || cur == null) return 0;
  const gain = Math.max(0, Number(cur) - Number(base[field]));
  const spanDays = (now - Date.parse(base.day + 'T00:00:00Z')) / DAY;
  if (spanDays >= 28) return gain;
  if (spanDays < 1) return 0;
  return Math.round((gain / Math.max(3, spanDays)) * 28);
}

/**
 * channels: [{id, subs, views, videos, recent, archived_at, status}] (archived / banned / sold -> unranked), stats: Map(id -> [{day, subs, views}] ascending).
 * -> Map(id -> {rank, rankScore, avgViews, bestViews}); rank 1 = best within the given list, null when unranked.
 */
export function computeRanks(channels, stats = new Map(), now = Date.now()) {
  const out = new Map();
  const scored = [];
  for (const c of channels) {
    const rows = stats.get(c.id) || [];
    const m = videoMetrics(c.recent);
    const score = rankScore({
      avgViews: m.avgViews,
      views28: pace28(rows, 'views', n(c.views), now),
      subs: n(c.subs),
      subsGained28: pace28(rows, 'subs', n(c.subs), now),
      videos: videoCount(c),
    });
    // 2026-12-09: banned and sold channels hold no rank (a terminated one sat at #6 with frozen numbers).
    const dead = c.archived_at || c.wasted_at || c.status === 'banned' || c.status === 'sold'; // 2026-12-10: + waste
    const o = { rank: null, rankScore: dead ? null : score, avgViews: m.avgViews, bestViews: m.bestViews };
    out.set(c.id, o);
    if (o.rankScore != null) scored.push({ id: c.id, score, subs: n(c.subs) || 0 });
  }
  scored.sort((a, b) => b.score - a.score || b.subs - a.subs);
  scored.forEach((s, i) => (out.get(s.id).rank = i + 1));
  return out;
}

/**
 * Drop/keep suggestion for one channel (stored as an alert). gmailStatus = status of the linked Gmail or null.
 * Kept/wasted Gmails, sold or archived channels and disabled rules -> none.
 */
export function gmailSuggestion(channel, rules = {}, gmailStatus = null) {
  const r = { ...DEFAULT_GMAIL_RULES, ...(rules || {}) };
  if (!r.enabled) return null;
  if (gmailStatus === 'kept' || gmailStatus === 'wasted' || gmailStatus === 'retired') return null;
  if (channel.status === 'sold' || channel.archived_at || channel.wasted_at) return null;
  const linked = Boolean(channel.gmail_id);
  const subs = n(channel.subs) ?? 0;
  const vids = videoCount(channel);
  const { avgViews, bestViews } = videoMetrics(channel.recent);
  const best = bestViews ?? 0;
  const avg = avgViews ?? 0;
  if (subs >= r.keepMinSubs || best >= r.keepMinBestViews)
    return {
      kind: 'gmail_keep_suggest',
      severity: 'info',
      message: `${fmt(subs)} subs, best video ${fmt(best)} views — keep this ${linked ? 'Gmail' : 'channel'}?`,
    };
  if (channel.status !== 'monetized' && vids >= r.minVideos && subs < r.dropMaxSubs && (best < r.dropMaxBestViews || avg < r.dropMaxAvgViews))
    return {
      kind: 'gmail_drop_suggest',
      severity: 'warn',
      message: `${fmt(vids)} videos, ${fmt(subs)} subs, best video ${fmt(best)} views — drop this ${linked ? 'Gmail' : 'channel'}?`,
    };
  return null;
}

/** Validate a gmailRules patch against the current rules. Throws Error(field) on bad input. */
export function cleanGmailRules(cur, b) {
  const s = { ...DEFAULT_GMAIL_RULES, ...(cur || {}) };
  const lim = {
    minVideos: [0, 10000],
    dropMaxSubs: [0, 1e9],
    dropMaxBestViews: [0, 1e12],
    dropMaxAvgViews: [0, 1e12],
    keepMinSubs: [0, 1e9],
    keepMinBestViews: [0, 1e12],
    secureWithinHours: [1, 24 * 90],
    retryAfterDays: [7, 365],
  };
  for (const [k, [min, max]] of Object.entries(lim)) {
    if (b[k] === undefined) continue;
    const v = Number(b[k]);
    if (!Number.isFinite(v) || v < min || v > max) throw new Error(`invalid_${k}`);
    s[k] = Math.round(v);
  }
  if (b.enabled !== undefined) s.enabled = b.enabled === true;
  return s;
}
