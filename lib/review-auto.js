// Auto review: which channels are watched, in what order they are reviewed, and what the
// Review dashboard shows. Pure functions only (no DB, no network); the runner and the routes are in lib/review.js.
// Rules: watched = live channel that is monetized OR has 1,000+ subscribers (watch hours are not public).
// Queue: never reviewed first, then the oldest latest review; one review per channel every 7 days; 2 a night.

export const AUTO_PER_NIGHT = 2;
export const SPACING_DAYS = 7;
export const AUTO_GIVE_UP = 3; // nights an auto review may stay unfinished
export const MIN_WATCHED = 5; // of 8 sample videos, before the rubric runs
export const SAMPLE = 8;
// vercel.json: 21:00 and 21:30 UTC. Keep the two lists in step.
export const RUN_SLOTS_UTC = [[21, 0], [21, 30]];

const DAY = 86400e3;
const RANK = { 'Very high': 3, High: 2, Moderate: 1 };
const ms = (iso) => (iso ? Date.parse(iso) : NaN);

export const isWatched = (c) =>
  Boolean(c) && !c.archived_at && !c.wasted_at && !['banned', 'sold'].includes(c.status) && (c.status === 'monetized' || Number(c.subs) >= 1000);
export const watchedSet = (channels) => (channels || []).filter(isWatched);
export const tagOf = (c) => (c.status === 'monetized' ? 'monetized' : 'subs');

/** UTC calendar day of a moment: one "night" of auto reviews. */
export const utcDay = (now = Date.now()) => new Date(Number(now)).toISOString().slice(0, 10);

/** The first cron run strictly after `now`. */
export function nextRunAt(now = Date.now()) {
  return nightSlots(now, 0)[0] ?? nightSlots(now, 1)[0];
}
/** Run times of night k (0 = the night whose runs are not all over yet) that are still ahead of `now`. */
function nightSlots(now, k) {
  const d = new Date(now);
  const base = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  const last = RUN_SLOTS_UTC[RUN_SLOTS_UTC.length - 1];
  const first = base + last[0] * 3600e3 + last[1] * 60e3 > now ? base : base + DAY;
  return RUN_SLOTS_UTC.map(([h, m]) => first + k * DAY + h * 3600e3 + m * 60e3).filter((t) => t > now);
}

/** Does this review belong to this channel? channel_id when set, else the YouTube id (older manual reviews). */
const sameChannel = (r, c) => (r.channel_id ? r.channel_id === c.id : Boolean(r.cid && c.yt_id && r.cid === c.yt_id));

/** channel id -> its newest review that passes `keep`. */
export function latestByChannel(channels, reviews, keep = (r) => r.status === 'done') {
  const out = new Map();
  for (const c of channels || []) {
    let best = null;
    for (const r of reviews || []) if (keep(r) && sameChannel(r, c) && (!best || ms(r.created_at) > ms(best.created_at))) best = r;
    if (best) out.set(c.id, best);
  }
  return out;
}

/** A review that uses up the channel's 7 days: a finished one (auto or by hand), or an auto review that gave up. */
const spends = (r) => r.status === 'done' || (r.auto && r.status === 'failed');

/** The watched channels in review order, each with the moment it may be reviewed again (due = 0: now). */
export function queueOrder(channels, reviews) {
  const watched = watchedSet(channels);
  const last = latestByChannel(watched, reviews, spends);
  return watched
    .map((c) => {
      const at = ms(last.get(c.id)?.created_at);
      return { c, last: Number.isFinite(at) ? at : null, due: Number.isFinite(at) ? at + SPACING_DAYS * DAY : 0 };
    })
    .sort((a, b) => {
      if ((a.last == null) !== (b.last == null)) return a.last == null ? -1 : 1;
      if (a.last != null) return a.last - b.last;
      if (tagOf(a.c) !== tagOf(b.c)) return tagOf(a.c) === 'monetized' ? -1 : 1; // never reviewed: monetized first, then A-Z
      return String(a.c.title || '').localeCompare(String(b.c.title || ''));
    });
}

/** Channels the runner may review right now, head first. */
export const dueNow = (channels, reviews, now = Date.now()) => queueOrder(channels, reviews).filter((x) => x.due <= now).map((x) => x.c);

/** The queue as the page shows it: every watched channel with the run that will take it. night 0 = the coming night. */
export function queuePlan(channels, reviews, now = Date.now(), { limit = 8, perNight = AUTO_PER_NIGHT } = {}) {
  const left = queueOrder(channels, reviews);
  const out = [];
  for (let k = 0; left.length && out.length < limit && k < 60; k++) {
    for (const at of nightSlots(now, k).slice(0, perNight)) {
      const i = left.findIndex((x) => x.due <= at);
      if (i < 0) break;
      const [x] = left.splice(i, 1);
      out.push({ channel_id: x.c.id, title: x.c.title || '', avatar: x.c.avatar || '', tag: tagOf(x.c), at: new Date(at).toISOString(), night: k, last_at: x.last ? new Date(x.last).toISOString() : null });
      if (out.length >= limit) break;
    }
  }
  return out;
}

const firstSentences = (s, n = 1, max = 170) => {
  const parts = String(s || '').split(/(?<=[.!?])\s+/).filter(Boolean).slice(0, n).join(' ');
  return parts.length > max ? parts.slice(0, max - 1).trimEnd() + '…' : parts;
};

/** The label a reviewer would pick first and its one-line fix, from a review's five labels. */
export function topFix(violations) {
  const list = Array.isArray(violations) ? violations : [];
  const v = list.find((x) => x?.status === 'flag') || list.find((x) => x?.status === 'watch');
  if (!v) return { flagged: '', fix: '' };
  return { flagged: String(v.label || '').slice(0, 80), fix: firstSentences(v.fix, 1) };
}

/** Channels whose LATEST finished review is Moderate or worse, worst first. */
export function needsFixing(channels, reviews) {
  const live = (channels || []).filter((c) => !c.archived_at && !c.wasted_at); // 2026-12-10: + waste
  const last = latestByChannel(live, reviews);
  return live
    .map((c) => ({ c, r: last.get(c.id) }))
    .filter((x) => x.r && RANK[x.r.level])
    .sort((a, b) => RANK[b.r.level] - RANK[a.r.level] || (b.r.percent || 0) - (a.r.percent || 0) || ms(b.r.created_at) - ms(a.r.created_at))
    .map(({ c, r }) => ({ id: r.id, channel_id: c.id, title: c.title || r.title || '', avatar: c.avatar || '', team_id: c.team_id || null, level: r.level, percent: r.percent ?? null, auto: Boolean(r.auto), reviewed_at: r.created_at }));
}

/** The four tiles. `gemini` = {ok, reason}; next.state: on | paused | empty. */
export function dashStats(channels, reviews, now = Date.now(), gemini = { ok: true }, planned = null) {
  const watched = watchedSet(channels);
  const fix = needsFixing(channels, reviews);
  const last = latestByChannel(watched, reviews);
  const week = watched.map((c) => last.get(c.id)).filter((r) => r && now - ms(r.created_at) < SPACING_DAYS * DAY);
  const plan = planned || queuePlan(channels, reviews, now, { limit: 1 }); // planned: a team's rows of the shared queue
  const next = !watched.length ? { state: 'empty', at: null, reason: 'No monetized or 1,000+ subscriber channel yet.' }
    : !gemini.ok ? { state: 'paused', at: null, reason: gemini.reason || 'Auto reviews are paused.' }
      : !plan.length ? { state: 'empty', at: null, reason: 'Nothing is due.' }
        : { state: 'on', at: plan[0].at, night: plan[0].night, channel: plan[0].title };
  return {
    watched: watched.length,
    monetized: watched.filter((c) => c.status === 'monetized').length,
    subs1000: watched.filter((c) => c.status !== 'monetized').length,
    atRisk: fix.length,
    risk: { veryHigh: fix.filter((x) => x.level === 'Very high').length, high: fix.filter((x) => x.level === 'High').length, moderate: fix.filter((x) => x.level === 'Moderate').length },
    weekDone: week.length,
    weekAuto: week.filter((r) => r.auto).length,
    next,
  };
}
