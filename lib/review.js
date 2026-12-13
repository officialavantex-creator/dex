// Channel review: the "Channel Review Simulator" skill inside the app.
// Flow, split so every step fits one serverless call (vercel maxDuration 300 s):
//   POST /api/review/start {channel}      -> resolve channel, read the two public feeds, pick 8 videos, save a running row
//   POST /api/review/:id/watch {video}    -> Gemini watches ONE video, fact sheet saved (the page runs 3 at a time)
//   POST /api/review/:id/finish           -> Gemini compares the channel + reads thumbnails, fixed rubric -> evidence
//   GET  /api/review, GET /api/review/:id -> dashboard + list / one review
// 2026-12-10: + auto reviews. GET/POST /api/cron/review (lib/handler.js) calls runAutoReview once per workspace, inside
// that workspace's context: at most ONE watched channel per workspace per run, all 8 videos in parallel, finished
// when 5 of 8 were watched. Rules of the queue: lib/review-auto.js.
// The rubric and prompts live in lib/review-rubric.js (port of channel_review.py); Gemini transport in lib/review-gemini.js.
// Keys: the workspace's own Gemini pool (lib/ai-keys.js, saved in Settings). There is no deployment key.
// Team keys see and run reviews for their own team only.
import { db, enc, dbSafeMessage } from './db.js';
import { HttpError, json, readBody, log, recomputeAlerts } from './handler.js';
import { isAdmin, isUuid } from './auth.js';
import * as yt from './youtube.js';
import { pick, buildReview } from './review-rubric.js';
import { watchVideo, compareChannel, readThumbs } from './review-gemini.js';
import { AUTO_PER_NIGHT, AUTO_GIVE_UP, MIN_WATCHED, SAMPLE, dueNow, queuePlan, needsFixing, dashStats, topFix, utcDay } from './review-auto.js';
import { policyList, policyNotes } from './policy.js';
import { withGemini, probePool, poolState, getReviewState, setReviewState, PAUSE, REVIEW_MODEL as MODEL } from './ai-keys.js';
import { spend } from './limits.js';

const fail = (status, error, message) => { throw new HttpError(status, { error, message }); };
const str = (v, n) => String(v ?? '').trim().slice(0, n);
// reviews started per key per day (each one costs Gemini tokens on the workspace's key). The workspace's own daily
// bucket (lib/limits.js 'review') sits on top, so minting more keys does not buy more reviews.
const DAILY_CAP = 15;
const COLS = 'id,ref,cid,channel_id,title,team_id,status,level,percent,error,by_name,auto,created_at';
const NO_TEAM = '00000000-0000-0000-0000-000000000000';
const nowIso = () => new Date().toISOString();

const FEED_UA = { 'User-Agent': 'Mozilla/5.0 (channel-review)', 'Accept-Language': 'en-US,en' };
const unxml = (s) => String(s || '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
const tag = (x, t) => { const m = new RegExp(`<${t}(?:\\s[^>]*)?>([\\s\\S]*?)</${t}>`).exec(x); return m ? unxml(m[1]) : ''; };

/** Public YouTube Atom feed -> {title, videos}. 403/429 stops the review (spec 1.5). */
export function parseFeed(xml) {
  const head = String(xml).split('<entry>')[0];
  const title = tag(tag(head, 'author'), 'name').trim();
  const videos = [];
  for (const e of String(xml).split('<entry>').slice(1)) {
    const id = tag(e, 'yt:videoId').trim();
    const t = tag(e, 'title').trim();
    const pub = tag(e, 'published').trim();
    const views = Number(/<media:statistics[^>]*views="(\d+)"/.exec(e)?.[1] || 0);
    if (id && t) videos.push({ id, title: t, publishedAt: pub.slice(0, 10), publishedFull: pub, description: tag(e, 'media:description').slice(0, 600), views });
  }
  return { title, videos };
}

async function feed(url) {
  let r;
  try { r = await fetch(url, { headers: FEED_UA, signal: AbortSignal.timeout(30000) }); } catch { return { title: '', videos: [] }; }
  if (r.status === 429 || r.status === 403) fail(502, 'youtube_refused', `YouTube refused the feed request (${r.status}). Try again later.`);
  if (!r.ok) return { title: '', videos: [] };
  try { return parseFeed(await r.text()); } catch { return { title: '', videos: [] }; }
}

/** Link / @handle / UC id -> channel facts + the merged listing (popular first, then new recent ones). */
async function gather(ref) {
  const raw = ref.trim();
  const url = /^UC[\w-]{22}$/.test(raw) ? `https://www.youtube.com/channel/${raw}` : /^@[\w.-]+$/.test(raw) ? `https://www.youtube.com/${raw}` : raw;
  let meta;
  try { meta = await yt.resolve(url, { recentLimit: 1 }); } catch (e) { fail(400, 'channel_not_found', dbSafeMessage(e) || 'Could not open that channel.'); }
  const cid = meta.yt_id || /channel\/(UC[\w-]{22})/.exec(raw)?.[1] || (/^UC[\w-]{22}$/.test(raw) ? raw : null);
  if (!cid) fail(400, 'channel_not_found', 'Could not read the channel ID from that link. Paste the channel ID (UC…, 24 characters) instead.');
  const [recent, popular] = await Promise.all([
    feed(`https://www.youtube.com/feeds/videos.xml?channel_id=${cid}`),
    feed(`https://www.youtube.com/feeds/videos.xml?playlist_id=UULP${cid.slice(2)}`),
  ]);
  const map = new Map();
  for (const v of popular.videos) map.set(v.id, v);
  for (const v of recent.videos) map.set(v.id, v);
  const videos = [...map.values()];
  if (!videos.length) fail(400, 'no_videos', 'No public videos found in this channel’s feeds.');
  const channel = { id: cid, title: meta.title || recent.title, handle: meta.handle || undefined, subscribers: meta.subs ?? undefined, views: meta.views ?? undefined, videoCount: meta.videos ?? undefined, url: meta.url };
  if (meta.about != null) channel.description = meta.about;
  return { channel, videos, popularCount: popular.videos.length };
}
const sampleOf = (videos) => pick(videos, Math.min(SAMPLE, videos.length)).map((v) => ({ id: v.id, title: v.title }));

function scope(ctx) {
  return isAdmin(ctx.key) ? '' : `&team_id=eq.${enc(ctx.key.team_id || NO_TEAM)}`;
}
async function loadRow(ctx, id) {
  if (!isUuid(id)) fail(404, 'not_found');
  const row = await db.one('cv_reviews', `select=*&id=eq.${enc(id)}${scope(ctx)}`);
  if (!row) fail(404, 'not_found');
  return row;
}
const isPending = (f) => Boolean(f?.pending ?? f?.fact?._pending); // a watch that is running right now (2026-12-09)
const doneMap = (facts) => Object.fromEntries(facts.filter((f) => !isPending(f)).map((f) => [f.vid, f.ok ? 'ok' : 'failed']));
const WATCH_LOCK_MS = 5 * 60e3; // one watch runs at most 270 s
// 2026-12-11: the key is a POOL (lib/ai-keys.js): the keys this workspace saved in Settings.
const needKey = async () => ((await poolState()).total ? true : fail(503, 'gemini_missing', 'No Gemini key is set. Add one in Settings.'));

/* ---------- is Gemini usable? (2026-12-10: also remembered, so the page can say "paused" without a paid call) ---------- */

// the remembered state is one cv_settings row 'review_state': {gemini: {ok, code, reason, at}} (lib/ai-keys.js)
const getState = getReviewState, setState = setReviewState;
const whyOff = (p) => p?.reason || PAUSE[p?.code] || 'Gemini is not usable';
export const pausedText = (code, reason) => `Auto reviews are paused: ${reason || PAUSE[code] || 'Gemini is not usable'}.`;
const noteGemini = (p) => (p.unsure ? null : setState({ gemini: { ok: p.ok, code: p.code || null, reason: p.reason || null, at: nowIso() } }));

/** One tiny Gemini call per key until ONE answers -> {ok} | {ok:false, code: billing|quota|key|missing, reason?}.
 *  `reason` says how many keys and why (more than one key only). A network blip counts as usable. */
export const geminiProbe = (opts) => probePool(opts);

/** Before a manual review starts, so dead keys fail at once instead of after 8 videos. */
async function geminiReady() {
  await needKey();
  const p = await geminiProbe();
  await noteGemini(p);
  if (p.ok) return;
  if (p.reason) fail(p.code === 'billing' ? 402 : p.code === 'quota' ? 429 : 503, `gemini_${p.code}`, `Gemini is not usable: ${p.reason}. Add a working key in Settings, or try again later.`);
  if (p.code === 'billing') fail(402, 'gemini_billing', 'Gemini credits are used up. Top up the Gemini account (AI Studio > Billing), then try again.');
  if (p.code === 'quota') fail(429, 'gemini_quota', 'Gemini is busy right now (quota). Try again in a few minutes.');
  if (p.code === 'key') fail(503, 'gemini_key', 'The Gemini key was refused. Check the key in Settings.');
  fail(503, 'gemini_missing', 'No Gemini key is set. Add one in Settings.');
}

/** For the dashboard. A saved key with status ok = on (no paid call). Otherwise the remembered answer of the pool;
 *  asked again after 6 h (1 h while it is off, so a top-up shows soon). */
async function geminiStatus(now = Date.now()) {
  const pool = await poolState();
  if (!pool.total) return { ok: false, reason: pausedText('missing') };
  if (pool.live) return { ok: true, reason: '' };
  let g = (await getState()).gemini;
  const age = g?.at ? now - Date.parse(g.at) : Infinity;
  if (!g || age > (g.ok ? 6 : 1) * 3600e3) {
    const p = await geminiProbe({ timeoutMs: 8000 });
    if (!p.unsure) { g = { ok: p.ok, code: p.code || null, reason: p.reason || null }; await noteGemini(p); } else g = g || { ok: true };
  }
  return g.ok ? { ok: true, reason: '' } : { ok: false, reason: pausedText(g.code, g.reason) };
}

/* ---------- finishing a review (the page's /finish and the auto runner) ---------- */

/** After a finished review of one of OUR channels: remember the level on the channel, so the alert rule
 *  (lib/alerts.js review_risk) opens for High / Very high and clears itself on a later Low / Moderate. */
async function syncChannel(row, level, evidence) {
  if (!row.channel_id || !['Low', 'Moderate', 'High', 'Very high'].includes(level)) return;
  try {
    const [ch] = await db.update('cv_channels', { id: row.channel_id }, { review_level: level, review_flag: topFix(evidence?.violations).flagged || null, review_at: nowIso() });
    if (ch && !ch.archived_at) await recomputeAlerts(ch);
  } catch (e) { console.error('[review] channel not updated:', e.message); }
}

/** Facts -> compare + thumbnails -> fixed rubric -> stored. Throws 502 when no video was watched. */
async function finishReview(row, { timeoutMs, attempts, compare = compareChannel, thumbs: readT = readThumbs } = {}) {
  const rows = await db.select('cv_review_facts', `select=vid,fact,ok&review_id=eq.${enc(row.id)}`);
  const byVid = new Map(rows.filter((x) => !isPending(x)).map((x) => [x.vid, x.fact]));
  const facts = (row.sample || []).map((v) => byVid.get(v.id) || { id: v.id, title: v.title, _error: 'not watched' });
  const good = facts.filter((f) => !f._error);
  if (!good.length) {
    const why = facts.find((f) => f._error && f._error !== 'not watched')?._error || 'No video could be watched.';
    await db.update('cv_reviews', { id: row.id }, { status: 'failed', error: str(why, 300), updated_at: nowIso() });
    fail(502, 'review_failed', why);
  }
  await needKey();
  const model = MODEL();
  // each call picks its own key from the pool; a key switch only gets the time that is left (left = undefined: no budget)
  const [chan, thumbs] = await Promise.all([
    withGemini((key, left) => compare({ key, model, channel: row.channel, videos: row.videos, facts: good, timeoutMs: left ?? timeoutMs, attempts }), { timeoutBudgetMs: timeoutMs }).catch(() => null),
    withGemini((key, left) => readT({ key, model, sample: row.sample, timeoutMs: left ?? timeoutMs, attempts }), { timeoutBudgetMs: timeoutMs }).catch(() => null),
  ]);
  const { score, evidence } = buildReview({ channel: row.channel, videos: row.videos, popularCount: row.popular_count, facts, chan, thumbs, reader: model, depth: 'watched', now: new Date() });
  // 2026-12-10: a policy page that changed in the last 30 days is noted on the report. The rubric numbers stay fixed.
  try {
    const notes = policyNotes(await db.select('cv_policy_pages', 'select=title,changed_at,summary&changed_at=not.is.null'));
    if (notes.length) evidence.policyNotes = notes;
  } catch { /* the review does not depend on the policy watch */ }
  await db.update('cv_reviews', { id: row.id }, {
    status: 'done', evidence, level: score.level, percent: evidence.hitNote?.percent ?? null, error: null, updated_at: nowIso(),
  });
  await syncChannel(row, score.level, evidence);
  return { level: score.level, evidence };
}

/* ---------- auto review runner (cron) ---------- */

const CH_COLS = 'id,title,url,avatar,team_id,status,subs,yt_id,archived_at,wasted_at';
// 2026-12-10: channels in waste are not watched, queued or matched (same as archived).
const LIVE = 'archived_at=is.null&wasted_at=is.null';
const LIGHT = 'id,cid,channel_id,title,team_id,status,level,percent,auto,created_at';
// 2026-12-10: one run works on an auto review at a time. Vercel may fire the 21:00 and 21:30 crons close together
// (Hobby: "some time in that hour") and an admin can call the route by hand; two runs on the same row would pay for
// every watch twice. A run stamps updated_at when it takes the row; a second run inside 6 minutes leaves it alone.
const RUN_LOCK_MS = 6 * 60e3;

/** A run that has less than this left of the cron's time does not start (or resume) a review: a watch needs minutes. */
export const AUTO_MIN_MS = 60e3;

/**
 * One cron run for the CURRENT workspace = at most ONE channel inside ~280 s.
 * -> {state: paused|idle|skipped|busy|done|waiting|failed|error, detail}
 * deps (tests): probe, gather, watch, compare, thumbs. budget: watchBy / endBy in ms from the start of the run.
 * budgetMs: what the cron gives this workspace (lib/handler.js); the watch and scoring deadlines shrink to fit it.
 */
export async function runAutoReview({ now = Date.now(), deps = {}, budget = {}, budgetMs = null } = {}) {
  const t0 = Date.now();
  const d = { probe: geminiProbe, gather, watch: watchVideo, compare: compareChannel, thumbs: readThumbs, ...deps };
  const cap = Number.isFinite(budgetMs) && budgetMs > 0 ? budgetMs : null;
  // 2026-12-10: endBy 255 s, not 275: readThumbs first fetches the jpegs (up to 20 s) and only then starts its timed Gemini call
  const { watchBy = cap ? Math.min(200e3, cap * 0.77) : 200e3, endBy = cap ? Math.min(255e3, cap * 0.95) : 255e3 } = budget;
  const left = (by) => Math.max(20e3, by - (Date.now() - t0));

  // 1. is there anything to do for this workspace? Database reads only: a workspace with no watched channel (or
  //    nothing due) ends here, without a Gemini call and without touching its remembered key state.
  let row = await db.one('cv_reviews', 'select=*&auto=is.true&status=eq.running&order=created_at.asc');
  let ch = null;
  if (!row) {
    const [channels, reviews] = await Promise.all([
      db.selectAll('cv_channels', `select=${CH_COLS}&${LIVE}`),
      db.select('cv_reviews', `select=${LIGHT}&status=neq.pending&order=created_at.desc&limit=1000`),
    ]);
    ch = dueNow(channels, reviews, now)[0];
    if (!ch) return { state: 'idle', detail: 'nothing due' };
  }
  if (cap !== null && cap < AUTO_MIN_MS) return { state: 'skipped', detail: 'no time left in this run, continues next run' };

  // 2. cheap preflight on the workspace's OWN keys: no key or no credits = no review row, only the state the page shows
  const p = await d.probe();
  await noteGemini(p);
  if (!p.ok) return { state: 'paused', detail: `auto reviews paused: ${whyOff(p)}` };

  // 3. an unfinished auto review goes first, else the head of the queue
  const stamp = new Date(now).toISOString();
  const busy = (r) => ({ state: 'busy', id: r.id, detail: `${r.title || r.ref}: another run is working on it` });
  const resumed = Boolean(row);
  if (row) {
    const at = Date.parse(row.updated_at);
    if (Number.isFinite(at) && Math.abs(now - at) < RUN_LOCK_MS) return busy(row);
  }
  if (!row) {
    const ref = ch.url || (ch.yt_id ? `https://www.youtube.com/channel/${ch.yt_id}` : '');
    const base = { ref: str(ref, 300) || ch.title || '?', title: str(ch.title, 200) || null, team_id: ch.team_id || null, auto: true, channel_id: ch.id, by_key: null, by_name: 'Auto', auto_tries: 0 };
    let g;
    try { g = await d.gather(ref); } catch (e) {
      const why = str(e?.payload?.message || dbSafeMessage(e) || 'Could not open the channel.', 300);
      // YouTube refusing our server is not the channel's fault: nothing is stored, the next run tries again.
      if (e?.payload?.error === 'youtube_refused') return { state: 'error', detail: `${base.title || ref}: ${why}` };
      // 2026-12-10: any other start failure is stored as a failed auto review, so one broken link can not block the queue.
      await db.insert('cv_reviews', [{ ...base, status: 'failed', error: why }], { returning: false });
      return { state: 'failed', detail: `${base.title || ref}: ${why}` };
    }
    [row] = await db.insert('cv_reviews', [{ ...base, cid: g.channel.id, title: str(g.channel.title || ch.title, 200) || null, status: 'running', channel: g.channel, videos: g.videos, popular_count: g.popularCount, sample: sampleOf(g.videos), updated_at: stamp }]);
  }
  const name = row.title || row.ref;
  const sample = row.sample || [];

  // one "night" = one UTC day this review was worked on
  const day = utcDay(now);
  const tries = Number(row.auto_tries || 0) + (row.auto_day === day ? 0 : 1);
  // take the row: the update only matches the row as we read it, so of two runs at the same moment one gets nothing
  const mine = `id=eq.${enc(row.id)}&status=eq.running${resumed && row.updated_at ? `&updated_at=eq.${enc(row.updated_at)}` : ''}`;
  const got = await db.update('cv_reviews', mine, { auto_tries: tries, auto_day: day, updated_at: stamp });
  if (!got.length) return busy(row);

  // 4. watch what is not watched yet: all at once, each cut off so the step ends by ~200 s
  const have = await db.select('cv_review_facts', `select=vid,ok&review_id=eq.${enc(row.id)}`);
  const ok = new Set(have.filter((f) => f.ok).map((f) => f.vid));
  const timeoutMs = left(watchBy);
  let dead = null;
  await Promise.all(sample.filter((v) => !ok.has(v.id)).map(async (v) => {
    let fact, good = true;
    // 2026-12-11: every video goes through the key pool on its own; a refused key hands the video to the next key
    // inside the same time budget. A billing / quota error only reaches us when every key was refused.
    try { fact = await withGemini((key, left) => d.watch({ key, model: MODEL(), video: v, timeoutMs: left, attempts: 1 }), { timeoutBudgetMs: timeoutMs }); } catch (e) {
      good = false;
      if (e?.exhausted && e.dead) dead = e.dead;
      else if (e?.code === 'billing' || e?.code === 'quota') dead = { code: e.code };
      fact = { id: v.id, title: v.title, _error: str(e?.code === 'billing' ? 'Gemini credits are used up.' : e?.code === 'quota' ? 'Gemini is busy (quota).' : dbSafeMessage(e), 300) };
    }
    const old = have.find((f) => f.vid === v.id);
    if (old) await db.update('cv_review_facts', `review_id=eq.${enc(row.id)}&vid=eq.${enc(v.id)}`, { fact, ok: good, created_at: nowIso() });
    else await db.insert('cv_review_facts', [{ review_id: row.id, vid: v.id, fact, ok: good }], { returning: false });
    if (good) ok.add(v.id);
  }));
  if (dead) await setState({ gemini: { ok: false, code: dead.code, reason: dead.reason || null, at: nowIso() } });

  // 5. five of eight is enough for the rubric; less waits for the next run, three nights at most
  const need = Math.max(1, Math.min(MIN_WATCHED, Math.ceil(sample.length * MIN_WATCHED / SAMPLE)));
  if (ok.size >= need) {
    try {
      const f = await finishReview(row, { timeoutMs: left(endBy), attempts: 1, compare: d.compare, thumbs: d.thumbs });
      return { state: 'done', id: row.id, level: f.level, detail: `${name}: ${f.level}` };
    } catch (e) {
      const why = str(e?.payload?.message || dbSafeMessage(e), 200);
      // 2026-12-10: scoring that keeps failing gives up after 3 nights too; an unfinished auto review is always taken
      // first, so without this one bad row blocked the whole queue and paid for compare + thumbnails every night.
      if (tries >= AUTO_GIVE_UP) {
        await db.update('cv_reviews', `id=eq.${enc(row.id)}&status=eq.running`, { status: 'failed', error: str(`Scoring failed in ${AUTO_GIVE_UP} nights: ${why}`, 300), updated_at: nowIso() }).catch(() => {});
        return { state: 'failed', id: row.id, detail: `${name}: gave up after ${AUTO_GIVE_UP} nights (${why})` };
      }
      return { state: 'error', id: row.id, detail: `${name}: ${why}` };
    }
  }
  if (tries >= AUTO_GIVE_UP) {
    await db.update('cv_reviews', { id: row.id }, { status: 'failed', error: `Only ${ok.size} of ${sample.length} videos could be watched in ${AUTO_GIVE_UP} nights.`, updated_at: nowIso() });
    return { state: 'failed', id: row.id, detail: `${name}: gave up after ${AUTO_GIVE_UP} nights (${ok.size} of ${sample.length} watched)` };
  }
  return { state: 'waiting', id: row.id, detail: `${name}: ${ok.size} of ${sample.length} videos watched, continues next run` };
}

/* ---------- dashboard ---------- */

/** Everything #/review shows in one call. A team key gets its own team's channels and reviews; the policy watch is for all. */
async function dashboard(ctx) {
  const admin = isAdmin(ctx.key);
  const team = admin ? '' : `&team_id=eq.${enc(ctx.key.team_id || NO_TEAM)}`;
  const [reviews, channels, policy, gemini, teams] = await Promise.all([
    db.select('cv_reviews', `select=${COLS}${scope(ctx)}&status=neq.pending&order=created_at.desc&limit=600`),
    db.select('cv_channels', `select=${CH_COLS}&${LIVE}&order=title.asc&limit=1000${team}`),
    policyList(),
    geminiStatus(),
    db.select('cv_teams', 'select=id,name').catch(() => []),
  ]);
  const teamName = new Map(teams.map((t) => [t.id, t.name]));
  const fix = needsFixing(channels, reviews);
  if (fix.length) {
    // the five labels of just these reviews (the whole evidence blob is far too big for a list)
    const ev = await db.select('cv_reviews', `select=id,violations:evidence->violations&id=in.(${fix.map((x) => enc(x.id)).join(',')})`).catch(() => []);
    const byId = new Map(ev.map((r) => [r.id, r.violations ?? r.evidence?.violations]));
    for (const x of fix) Object.assign(x, topFix(byId.get(x.id)), { team: teamName.get(x.team_id) || null });
  }
  // 2026-12-10: there is ONE queue for all teams (2 channels a night). A team key sees only its own channels, but at
  // their real place in that queue; planned from its own channels alone, every team was told "Tonight".
  const now = Date.now();
  let queue = queuePlan(channels, reviews, now);
  if (!admin) {
    const [allCh, allRv] = await Promise.all([
      db.selectAll('cv_channels', `select=${CH_COLS}&${LIVE}`),
      db.select('cv_reviews', `select=${LIGHT}&status=neq.pending&order=created_at.desc&limit=1000`),
    ]);
    const mine = new Set(channels.map((c) => c.id));
    queue = queuePlan(allCh, allRv, now, { limit: 120 }).filter((q) => mine.has(q.channel_id)).slice(0, 8);
  }
  return {
    reviews: reviews.slice(0, 40),
    total: reviews.length,
    ours: channels.filter((c) => c.url).map((c) => ({ title: c.title, url: c.url })),
    stats: dashStats(channels, reviews, now, gemini, queue),
    needsFixing: fix,
    queue,
    perNight: AUTO_PER_NIGHT,
    policy,
    gemini,
  };
}

export async function routeReviewApi(ctx, method, r) {
  const is = (m, ...segs) => method === m && r.length === segs.length + 1 && segs.every((s, i) => s === '*' || s === r[i + 1]);
  const admin = isAdmin(ctx.key);

  // GET /api/review -> the dashboard: stats, needs fixing, queue, policy watch, past reviews, our channels for the picker
  if (is('GET')) return json(ctx.res, 200, await dashboard(ctx));

  // GET /api/review/:id
  if (is('GET', '*')) {
    const row = await loadRow(ctx, r[1]);
    const facts = await db.select('cv_review_facts', `select=vid,ok,pending:fact->_pending&review_id=eq.${enc(row.id)}`);
    return json(ctx.res, 200, { ...row, channel: { title: row.title }, done: doneMap(facts) });
  }

  // POST /api/review/start {channel}
  if (is('POST', 'start')) {
    const body = await readBody(ctx.req, 4096);
    const ref = str(body.channel, 300);
    if (!ref) fail(400, 'channel_required', 'Paste a channel link or @handle.');
    await needKey();
    const since = new Date(Date.now() - 86400e3).toISOString();
    const q = `by_key=eq.${enc(ctx.key.id)}&created_at=gte.${enc(since)}`; // auto reviews have no by_key: never counted
    const capped = (n) => fail(429, 'review_cap', `You ran ${n} reviews in the last 24 hours. Try again tomorrow.`);
    const today = await db.count('cv_reviews', q);
    if (today >= DAILY_CAP) capped(today);
    // 2026-12-09: the place is taken BEFORE the slow calls and counted again; a burst of parallel starts used to
    // pass the cap because each one counted first and inserted seconds later.
    const [held] = await db.insert('cv_reviews', [{
      ref, team_id: admin ? null : ctx.key.team_id || null, status: 'pending', by_key: ctx.key.id, by_name: str(ctx.key.name, 80) || null,
    }]);
    let g, sample, row;
    try {
      const now = await db.count('cv_reviews', q);
      if (now > DAILY_CAP) capped(now - 1);
      await geminiReady();
      await spend('ytFetchPerDay', 3); // the channel page + its two feeds
      g = await gather(ref);
      await spend('reviewsPerDay'); // the workspace's daily bucket: taken once the channel is found, before any paid watch
      sample = sampleOf(g.videos);
      // 2026-12-10: a review of one of OUR channels is tied to it (dashboard, alert). A team key only ties its own
      // team's channels; an admin's review then belongs to the channel's team, so that team can open the report.
      const ours = await db.one('cv_channels', `select=id,team_id&yt_id=eq.${enc(g.channel.id)}&${LIVE}`).catch(() => null);
      const link = ours && (admin || ours.team_id === ctx.key.team_id) ? { channel_id: ours.id, ...(admin ? { team_id: ours.team_id || null } : {}) } : {};
      [row] = await db.update('cv_reviews', { id: held.id }, {
        cid: g.channel.id, title: str(g.channel.title, 200) || null, status: 'running', channel: g.channel, videos: g.videos,
        popular_count: g.popularCount, sample, updated_at: nowIso(), ...link,
      });
    } catch (e) {
      await db.remove('cv_reviews', { id: held.id }).catch(() => {}); // a start that failed does not use up a place
      throw e;
    }
    await log(ctx, 'review_start', { detail: str(g.channel.title || ref, 120) });
    return json(ctx.res, 200, { id: row.id, ref, channel: { title: row.title }, sample, done: {} });
  }

  // POST /api/review/:id/watch {video}
  if (is('POST', '*', 'watch')) {
    const row = await loadRow(ctx, r[1]);
    // 2026-12-10: an auto review is driven by the cron only; a page must not start paid watches for it.
    if (row.auto) fail(409, 'auto_review', 'This is an automatic review. It continues on its own.');
    const body = await readBody(ctx.req, 1024);
    const v = (row.sample || []).find((x) => x.id === body.video);
    if (!v) fail(400, 'not_in_sample');
    const fq = `review_id=eq.${enc(row.id)}&vid=eq.${enc(v.id)}`;
    const have = await db.one('cv_review_facts', `select=ok,fact,created_at&${fq}`);
    if (have?.ok) return json(ctx.res, 200, { ok: true });
    // 2026-12-09: one paid watch per video at a time. The video is claimed first (insert, or an update that only
    // matches the row we just read); parallel calls for the same video used to start one Gemini watch each.
    const busy = () => fail(409, 'watch_running', 'This video is being watched right now.');
    if (isPending(have) && Date.now() - Date.parse(have.created_at) < WATCH_LOCK_MS) busy();
    const claim = { fact: { _pending: true }, ok: false, created_at: nowIso() };
    if (have) {
      const got = await db.update('cv_review_facts', `${fq}&ok=eq.false&created_at=eq.${enc(have.created_at)}`, claim);
      if (!got.length) busy();
    } else {
      try {
        await db.insert('cv_review_facts', [{ review_id: row.id, vid: v.id, ...claim }], { returning: false });
      } catch (e) {
        if (e?.code === '23505') busy();
        throw e;
      }
    }
    let fact, ok = true;
    try { fact = await withGemini((key, left) => watchVideo({ key, model: MODEL(), video: v, timeoutMs: left }), { timeoutBudgetMs: 270000 }); }
    catch (e) { ok = false; fact = { id: v.id, title: v.title, _error: str(e.code === 'billing' ? 'Gemini credits are used up. Top up the Gemini account, then run the review again.' : e.code === 'quota' ? 'Gemini is busy (quota). Try again in a minute.' : dbSafeMessage(e), 300) }; }
    await db.insert('cv_review_facts', [{ review_id: row.id, vid: v.id, fact, ok }], { upsert: true, onConflict: 'review_id,vid', returning: false });
    return json(ctx.res, 200, { ok, error: ok ? undefined : fact._error });
  }

  // POST /api/review/:id/finish
  if (is('POST', '*', 'finish')) {
    const row = await loadRow(ctx, r[1]);
    if (row.status === 'done') return json(ctx.res, 200, { ok: true });
    if (row.auto) fail(409, 'auto_review', 'This is an automatic review. It continues on its own.');
    const f = await finishReview(row);
    await log(ctx, 'review_done', { detail: `${str(row.title, 100)}: ${f.level}` });
    return json(ctx.res, 200, { ok: true, level: f.level });
  }

  // DELETE /api/review/:id (admin)
  if (is('DELETE', '*')) {
    if (!admin) fail(403, 'admin_only');
    await db.remove('cv_reviews', { id: (await loadRow(ctx, r[1])).id });
    return json(ctx.res, 200, { ok: true });
  }

  fail(404, 'not_found');
}
