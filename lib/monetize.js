// Automatic monetization check (2026-12-10). A public watch page carries "key":"yt_ad","value":"1" when ads
// are enabled on that video (in testing, 11 of 13 monetized channels read correctly). "adPlacements" alone
// is NOT a signal. Pure rules (verdict, nextState) + one fetcher (checkVideos) + applyCheck (DB).
import * as yt from './youtube.js';
import { db as realDb, enc } from './db.js';

export const MON_VIDEOS = 3; // newest long-form videos looked at per check
export const MON_STRIKES = 2; // 'off' verdicts on different days before a monetized channel counts as demonetized
export const READY_SUBS = 1000; // "crossed 1,000 subscribers, not monetized yet"
export const CELEBRATE_DAYS = 14; // a newly monetized channel is celebrated for this long, then never
const utcDay = (t) => new Date(t).toISOString().slice(0, 10); // calendar days are UTC days (same as handler.utcDay)

const AD_MARK = /"key":"yt_ad","value":"1"/;
const PLAYABLE = /"playabilityStatus":\{"status":"OK"/;
/** Ads are enabled on this watch page. */
export const hasAds = (html) => AD_MARK.test(String(html || ''));
/** The page is a real, playable video (not private / removed / a sign-in or consent wall). */
export const isPlayable = (html) => PLAYABLE.test(String(html || ''));

/** Ids of the newest long-form videos in a stored `recent` list (newest first; Shorts carry no ads signal). */
export function pickIds(recent, n = MON_VIDEOS) {
  const out = [];
  for (const v of recent || []) {
    if (!v || v.short || !/^[\w-]{11}$/.test(String(v.id || '')) || out.includes(v.id)) continue;
    out.push(v.id);
    if (out.length >= n) break;
  }
  return out;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 2026-12-10 (review): proof that the ads flag is readable right now. Three old, huge, monetized music videos;
// one of them showing the flag is enough. If YouTube renames the flag or serves this server a page without the
// player data, none does, and the cron skips its checks for that run instead of counting 148 channels as "no ads".
export const CANARY_IDS = ['dQw4w9WgXcQ', '9bZkp7q19f0', 'kJQP7kiw5Fk'];
/** signalOk() -> true when at least one canary page is playable and carries the ads flag. Never throws. */
export async function signalOk({ fetchHtml = yt.fetchHtml, gapMs = 350, ids = CANARY_IDS } = {}) {
  for (let i = 0; i < ids.length; i++) {
    if (i && gapMs) await sleep(gapMs);
    try {
      const html = await fetchHtml(`https://www.youtube.com/watch?v=${ids[i]}`);
      if (isPlayable(html) && hasAds(html)) return true;
    } catch (e) {
      if (e?.status === 429) return false;
    }
  }
  return false;
}

/**
 * checkVideos(ids) -> {ads, checked, limited?}. One watch page after the other (gentle). A page that fails to
 * load or is not playable is simply not counted, so it can never read as "no ads". `limited` = YouTube said 429.
 */
export async function checkVideos(ids, { fetchHtml = yt.fetchHtml, gapMs = 350 } = {}) {
  let ads = 0;
  let checked = 0;
  let limited = false;
  const list = (ids || []).slice(0, MON_VIDEOS);
  for (let i = 0; i < list.length; i++) {
    if (i && gapMs) await sleep(gapMs);
    try {
      const html = await fetchHtml(`https://www.youtube.com/watch?v=${list[i]}`);
      if (!isPlayable(html)) continue;
      checked++;
      if (hasAds(html)) ads++;
    } catch (e) {
      if (e?.status === 429) {
        limited = true;
        break;
      }
    }
  }
  return { ads, checked, ...(limited ? { limited: true } : {}) };
}

/**
 * 'on'  = ads on at least 2 of 3; with fewer than 3 checkable videos: on ALL of them (and at least 1).
 * 'off' = no ads on any of at least 2 checked videos.
 * 'unknown' = everything else (fetch failures, no videos, 1 of 3, one lonely video without ads).
 */
export function verdict(r) {
  if (r?.src === 'nexlev') return r.verdict === 'on' || r.verdict === 'off' ? r.verdict : 'unknown'; // NexLev's own answer
  const ads = Number(r?.ads) || 0;
  const checked = Number(r?.checked) || 0;
  if (checked >= MON_VIDEOS ? ads >= 2 : checked >= 1 && ads === checked) return 'on';
  if (ads === 0 && checked >= 2) return 'off';
  return 'unknown';
}

/** A monetized channel whose ads were missing on MON_STRIKES different days (red "Demonetized" pill + alert). */
export const isDemonetized = (c) => c?.status === 'monetized' && c.mon_state === 'off' && Number(c.mon_off_streak || 0) >= MON_STRIKES;

/** Already checked today (UTC day)? The cron checks each channel once a day. */
export const checkedToday = (row, now = Date.now()) => Boolean(row?.mon_checked_at) && utcDay(row.mon_checked_at) === utcDay(now);

/** Only monetized channels and channels with 1,000+ subscribers are checked. Small channels are never
 *  checked, by the watch-page path or by NexLev: they cannot be monetized yet, and every check costs quota. */
export const inScope = (row) => Boolean(row) && (row.status === 'monetized' || Number(row.subs || 0) >= READY_SUBS);
/** Live in-scope channels with something to look at. Paused / strike are checked too; banned, sold and archived are not. */
export const checkable = (row) => Boolean(row) && !row.archived_at && !['banned', 'sold'].includes(row.status) && inScope(row) && pickIds(row.recent).length > 0;

/**
 * State machine (pure). nextState(row, {ads, checked}) -> {verdict, patch, event}.
 * A NexLev answer comes in as {src: 'nexlev', verdict: 'on' | 'off' | 'unknown'} and follows the same rules; the
 * patch then carries mon_src 'nexlev' and no ads / checked numbers (those are watch-page numbers).
 *  - unknown: nothing changes (patch null).
 *  - on: mon_state 'on', streak cleared. status 'active' becomes 'monetized' (event 'auto_monetized', the only
 *    thing that is celebrated). Paused / strike keep their status.
 *  - off: the streak grows once per UTC day. A channel that was 'on' stays 'on' after ONE off (a blip must
 *    not wipe "monetized since"); from the second day on it is 'off'. status is never changed here: the admin
 *    decides. Event 'demonetized' on the check that first makes isDemonetized() true.
 */
export function nextState(row, result, now = Date.now()) {
  const v = verdict(result);
  if (v === 'unknown') return { verdict: v, patch: null, event: null };
  const iso = new Date(now).toISOString();
  const nx = result?.src === 'nexlev';
  const patch = { mon_ads: nx ? null : Number(result.ads) || 0, mon_checked: nx ? null : Number(result.checked) || 0, mon_checked_at: iso, mon_src: nx ? 'nexlev' : 'watch' };
  let event = null;
  if (v === 'on') {
    Object.assign(patch, { mon_state: 'on', mon_off_streak: 0, mon_off_at: null });
    if (row.mon_state !== 'on' || !row.mon_since) patch.mon_since = iso;
    if ((row.status || 'active') === 'active') {
      Object.assign(patch, { status: 'monetized', mon_auto_at: iso });
      event = 'auto_monetized';
    }
    return { verdict: v, patch, event };
  }
  const before = Number(row.mon_off_streak || 0);
  const sameDay = before > 0 && row.mon_checked_at && utcDay(row.mon_checked_at) === utcDay(now);
  const streak = sameDay ? before : before + 1;
  patch.mon_off_streak = streak;
  patch.mon_off_at = before > 0 && row.mon_off_at ? row.mon_off_at : iso;
  if (row.mon_state !== 'off' && (row.mon_state !== 'on' || streak >= MON_STRIKES)) Object.assign(patch, { mon_state: 'off', mon_since: patch.mon_off_at });
  const after = { ...row, ...patch };
  if (isDemonetized(after) && !isDemonetized(row)) event = 'demonetized';
  return { verdict: v, patch, event };
}

const dayMonth = (t) => new Date(t).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });

/** Alert text for a demonetized channel (lib/alerts.js computeAlerts). Changes only when a new day is checked. */
export function demonetizedMessage(c) {
  const n = Number(c.mon_checked) || MON_VIDEOS;
  const d1 = c.mon_off_at ? dayMonth(c.mon_off_at) : '';
  const d2 = c.mon_checked_at ? dayMonth(c.mon_checked_at) : '';
  const streak = Number(c.mon_off_streak || 0);
  const when = !d1 || !d2 || d1 === d2 ? '' : streak <= 2 ? ` Checked twice: ${d1} and ${d2}.` : ` Checked ${streak} times, ${d1} to ${d2}.`;
  if (c.mon_src === 'nexlev') return `NexLev reports ads are off.${when}`; // no watch pages were read
  return `Ads stopped showing on its ${n} newest videos.${when}`;
}

/**
 * Run the check for one channel and store the result. Returns {row, verdict, event, limited}.
 * Throws nothing a caller must handle: the refresh wraps it anyway (a failed check never fails a refresh).
 */
export async function applyCheck(row, { fetchHtml, gapMs, now = Date.now(), db = realDb } = {}) {
  const result = await checkVideos(pickIds(row.recent), { fetchHtml, gapMs });
  return storeResult(row, result, { now, db });
}

/** Run the state machine on one result (watch pages or NexLev) and store it. `extra` = more columns for the same write. */
async function storeResult(row, result, { now = Date.now(), db = realDb, extra = {} } = {}) {
  const { verdict: v, patch: p0, event } = nextState(row, result, now);
  const patch = p0 ? { ...p0, ...extra } : null;
  if (!patch) return { row, verdict: v, event: null, result, limited: Boolean(result.limited) };
  const updated_at = new Date(now).toISOString();
  const limited = Boolean(result.limited);
  if (!patch.status) {
    const [u] = await db.update('cv_channels', { id: row.id }, { ...patch, updated_at });
    return { row: u || { ...row, ...patch }, verdict: v, event, result, limited };
  }
  // 2026-12-10 (review): active -> monetized is written only while the status is still the one the check saw.
  // The watch pages take seconds; a person who marked the channel sold / banned / paused meanwhile keeps that.
  const [u] = await db.update('cv_channels', { id: row.id, status: row.status ?? null }, { ...patch, updated_at });
  if (u) return { row: u, verdict: v, event, result, limited };
  const { status, mon_auto_at, ...rest } = patch;
  const [k] = await db.update('cv_channels', { id: row.id }, { ...rest, updated_at });
  return { row: k || { ...row, ...rest }, verdict: v, event: null, result, limited };
}

/**
 * Channels this key has not been shown yet: auto-monetized inside CELEBRATE_DAYS and still monetized.
 * `channels` = the caller's scope (team keys: their team only), rows with id,title,avatar,team_id,subs,status,mon_auto_at.
 */
export async function celebrateList(key, channels, teams, { now = Date.now(), db = realDb, max = 10 } = {}) {
  const since = now - CELEBRATE_DAYS * 86400000;
  const fresh = channels.filter((c) => c.mon_auto_at && c.status === 'monetized' && !c.archived_at && Date.parse(c.mon_auto_at) >= since);
  if (!fresh.length) return [];
  const seen = await db.select('cv_celebrate_seen', `select=channel_id,at&key_id=eq.${enc(key.id)}`);
  const seenAt = new Map();
  for (const s of seen) if (!seenAt.has(s.channel_id) || seenAt.get(s.channel_id) < s.at) seenAt.set(s.channel_id, s.at);
  return fresh
    .filter((c) => !seenAt.has(c.id) || Date.parse(seenAt.get(c.id)) < Date.parse(c.mon_auto_at)) // monetized again later: shown again
    .sort((a, b) => (a.mon_auto_at < b.mon_auto_at ? 1 : -1))
    .slice(0, max)
    .map((c) => ({ id: c.id, title: c.title || '', avatar: c.avatar || null, team_name: teams?.get(c.team_id)?.name || null, subs: c.subs ?? null, at: c.mon_auto_at }));
}

/** Mark channels as shown for this key (ids already limited to the key's scope by the caller). */
export async function celebrateSeen(key, ids, { now = Date.now(), db = realDb } = {}) {
  if (!ids.length) return 0;
  const at = new Date(now).toISOString();
  await db.insert('cv_celebrate_seen', ids.map((id) => ({ key_id: key.id, channel_id: id, at })), { upsert: true, onConflict: 'key_id,channel_id', returning: false });
  return ids.length;
}

/* ---------------- NexLev as the source (2026-12-10) ----------------
 * YouTube answers watch pages from Vercel's servers with "Sign in to confirm you're not a bot", so on the server the
 * ads flag is not readable (the canary says so). The cron then asks NexLev's MCP tool check_channel_monetization
 * instead, for a SMALL prioritised set per run. Real answer seen 2026-12-10:
 *   { channelId, monetization: { isMonetized: true, status: "Monetized (ads enabled)" },
 *     dataSource: { source: "cms_cache" }, metadata: { timestamp, cacheInfo: "... cached for 24 hours ..." } }
 * Free NexLev plan: 5 calls per 24 h per account for this tool (2 accounts connected = about 10 checks a day), and
 * every call also counts against the account's 50 calls a week that Research uses.
 *
 * Priority and spacing (2026-12-10):
 *   first  = a monetized channel with ONE "off" so far: asked again the next UTC day (bypassCache), so the
 *            two-different-days rule confirms in two days, not in a week
 *   only channels in scope (inScope: status 'monetized' or 1,000+ subscribers) are ever asked about
 *   tier A = status 'monetized' (any mon_state) and status 'active' with 1,000+ subscribers: every 3 days
 *   tier B = the rest of the scope, i.e. paused / strike channels with 1,000+ subscribers: every 14 days
 *   inside a tier: never looked at first, then the oldest look first. "Look" = the later of mon_checked_at (a
 *   verdict, from either source) and mon_nx_at (a NexLev answer that was unclear: stored nowhere else, but it must
 *   not be asked again on every run).
 *   At most NX_PER_RUN calls per cron run (4 runs a day = 12, the accounts allow about 10). The first limit / 429 /
 *   no-account / failed answer ends the run's NexLev checks. Nothing is ever retried.
 */
export const NX_TOOL = 'check_channel_monetization';
export const NX_TIER_A_DAYS = 3;
export const NX_TIER_B_DAYS = 14;
export const NX_PER_RUN = 3;
/** Weekly calls an account must still have for a monetization check to use it (the rest stays for Research). */
export const NX_RESERVE = 10;
const DAY_MS = 86400000;

/** NexLev can be asked about this channel: live, not banned / sold, and we know its UC… id. */
export const nxCheckable = (row) => Boolean(row) && !row.archived_at && !['banned', 'sold'].includes(row.status) && /^UC[\w-]{22}$/.test(String(row.yt_id || ''));
export const nxTier = (row) => (row.status === 'monetized' || ((row.status || 'active') === 'active' && Number(row.subs || 0) >= READY_SUBS) ? 'A' : 'B');
const nxLast = (row) => Math.max(Date.parse(row.mon_checked_at) || 0, Date.parse(row.mon_nx_at) || 0);
/** Looked at today (UTC day) already, by either source or by an unclear NexLev answer. */
export const nxSeenToday = (row, now = Date.now()) => nxLast(row) > 0 && utcDay(nxLast(row)) === utcDay(now);
/** A monetized channel one "off" away from the alert, last looked at on an earlier day: confirm today. */
export function nxConfirm(row, now = Date.now()) {
  const streak = Number(row.mon_off_streak || 0);
  return row.status === 'monetized' && streak > 0 && streak < MON_STRIKES && !nxSeenToday(row, now);
}
export function nxDue(row, now = Date.now()) {
  if (!nxCheckable(row) || !inScope(row)) return false; // small, not monetized channels are never asked
  if (nxConfirm(row, now)) return true;
  const last = nxLast(row);
  return !last || now - last >= (nxTier(row) === 'A' ? NX_TIER_A_DAYS : NX_TIER_B_DAYS) * DAY_MS;
}
/** The channels NexLev should be asked about now, most urgent first. */
export function nxQueue(rows, now = Date.now()) {
  const rank = (r) => (nxConfirm(r, now) ? 0 : nxTier(r) === 'A' ? 1 : 2);
  return (rows || []).filter((r) => nxDue(r, now)).sort((a, b) => rank(a) - rank(b) || nxLast(a) - nxLast(b));
}

/** NexLev's answer -> 'on' | 'off' | 'unknown'. Only a clear true / false counts; everything else is unknown.
 *  2026-12-10 (review): an answer about ANOTHER channel (`want` = the id we asked for), an answer that carries an
 *  error, and a "false" whose own status text says NexLev does not know, are unknown too. */
const NX_UNSURE = /unknown|unable|could ?n[o']t|not found|no data|unavailable|error|failed/i;
export function nxVerdict(raw, want = null) {
  if (raw && typeof raw === 'object') {
    if (raw.error || raw.isError) return 'unknown';
    if (want && typeof raw.channelId === 'string' && raw.channelId !== want) return 'unknown';
  }
  const v = nxFlag(raw);
  if (v !== 'off') return v;
  const m = raw.monetization && typeof raw.monetization === 'object' ? raw.monetization : raw;
  return typeof m.status === 'string' && NX_UNSURE.test(m.status) ? 'unknown' : 'off';
}
function nxFlag(raw) {
  const flag = (v) => (v === true || v === 'true' ? 'on' : v === false || v === 'false' ? 'off' : null);
  const seen = new Set();
  const walk = (o, depth) => {
    if (!o || typeof o !== 'object' || depth > 3 || seen.has(o)) return null;
    seen.add(o);
    for (const k of ['isMonetized', 'is_monetized', 'monetized']) if (k in o && flag(o[k])) return flag(o[k]);
    for (const k of ['monetization', 'data', 'result']) {
      const v = walk(o[k], depth + 1);
      if (v) return v;
    }
    return null;
  };
  return walk(raw, 0) || 'unknown';
}

/** A limit / no-account answer (HttpError from lib/nexlev.js, or the upstream's own 429 inside a tool error). */
export function nxIsLimit(e) {
  const code = e?.payload?.error || '';
  return e?.status === 429 || ['nexlev_tool_limited', 'nexlev_out_of_calls', 'nexlev_not_connected'].includes(code) || /\b429\b|rate limit/i.test(String(e?.payload?.message || e?.message || ''));
}

// TESTS ONLY (setNexlev): a function, never data. Production leaves it null and opens the CURRENT workspace's own
// NexLev session (lib/nexlev.js) on every pass; no session, token or answer is kept in this module.
let nxOpener = null;
/** setNexlev(fn) -> replace the NexLev session opener (tests). fn(need, {tool}) -> {call(tool, args)}. null = the real one. */
export function setNexlev(fn) {
  nxOpener = fn || null;
}
async function nxOpen(open) {
  const fn = open || nxOpener || (await import('./nexlev.js')).nexlevSession; // lazy: nexlev.js imports handler.js
  return fn(NX_RESERVE, { tool: NX_TOOL });
}

/**
 * Ask NexLev about one channel and store the answer. Returns {row, verdict, event, result} like applyCheck.
 * An unclear answer changes no monetization state; only mon_nx_at is stamped so the queue moves on.
 * Throws what the caller's `call` throws (limit, no account, tool failure): the caller stops, nothing is retried.
 */
export async function nxCheck(row, call, { now = Date.now(), db = realDb } = {}) {
  let raw;
  try {
    raw = await call(NX_TOOL, { channelId: row.yt_id, ...(nxConfirm(row, now) ? { bypassCache: true } : {}) });
  } catch (e) {
    // 2026-12-10 (review): a call that failed for THIS channel (tool error, bad answer, upstream 429, timeout) is
    // stamped like an unclear answer. Else the same channel stays first in the queue and is asked again on every
    // run, eating the day's calls while nobody else is ever checked. An account limit is not the channel's fault.
    if (!['nexlev_tool_limited', 'nexlev_out_of_calls', 'nexlev_not_connected'].includes(e?.payload?.error)) {
      try {
        await db.update('cv_channels', { id: row.id }, { mon_nx_at: new Date(now).toISOString() });
      } catch {}
    }
    throw e;
  }
  // (the answer is never logged: it names a customer's channel)
  const result = { src: 'nexlev', verdict: nxVerdict(raw, row.yt_id) };
  const mon_nx_at = new Date(now).toISOString();
  if (result.verdict === 'unknown') {
    await db.update('cv_channels', { id: row.id }, { mon_nx_at });
    return { row: { ...row, mon_nx_at }, verdict: 'unknown', event: null, result };
  }
  return storeResult(row, result, { now, db, extra: { mon_nx_at } });
}

/**
 * The cron's NexLev pass: at most `max` channels from nxQueue(rows), one after the other on one account.
 * Returns {checked, limit, noAccount, failed}. Never throws. opts.mayStart() = false stops before the next call
 * (time budget); opts.onCheck(result, row) runs after every stored or unclear answer (activity log, alerts).
 */
export async function nxRun(rows, { open, now, max = NX_PER_RUN, db = realDb, mayStart = () => true, onCheck } = {}) {
  const out = { checked: 0, limit: false, noAccount: false, failed: false };
  const stop = (e) => {
    if (e?.payload?.error === 'nexlev_not_connected') out.noAccount = true;
    else if (nxIsLimit(e)) out.limit = true;
    else {
      out.failed = true;
      console.error('[monetize] NexLev check failed:', e?.payload?.error || e?.message);
    }
  };
  const queue = nxQueue(rows, now ?? Date.now()).slice(0, max);
  if (!queue.length || !mayStart()) return out;
  let session;
  try {
    session = await nxOpen(open);
  } catch (e) {
    stop(e);
    return out;
  }
  for (const row of queue) {
    if (!mayStart()) break;
    let r;
    try {
      r = await nxCheck(row, session.call, { now: now ?? Date.now(), db });
    } catch (e) {
      stop(e);
      break;
    }
    out.checked++;
    try {
      await onCheck?.(r, row);
    } catch (e) {
      console.error('[monetize] after NexLev check:', e?.message);
    }
  }
  return out;
}

/**
 * Manual refresh fallback: the watch pages showed nothing (checked 0), so ask NexLev once for this channel.
 * Not when the channel was already looked at today (a Refresh button must not eat the day's 10 calls), and never
 * for a channel out of scope (inScope).
 * Returns the nxCheck result, or null when NexLev was not asked or did not answer. Never throws.
 */
export async function nxOnce(row, { open, now = Date.now(), db = realDb } = {}) {
  if (!nxCheckable(row) || !inScope(row) || nxSeenToday(row, now)) return null;
  try {
    const session = await nxOpen(open);
    return await nxCheck(row, session.call, { now, db });
  } catch (e) {
    if (!nxIsLimit(e)) console.error('[monetize] NexLev check failed:', e?.payload?.error || e?.message);
    return null;
  }
}
