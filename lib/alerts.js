// computeAlerts (pure) + syncAlerts (DB: insert new open alerts, auto-handle cleared ones).
import { db as realDb, enc } from './db.js';
import { isDemonetized, demonetizedMessage } from './monetize.js';

export const DEFAULT_ALERT_SETTINGS = { noUploadDays: 7, subDropPct: 3, twoFaOff: true, strike: true, demonetized: true };
const DAY = 86400000;
export const FETCH_FAIL_RUNS = 3;

/** Subs value from the stats row nearest to (and not after) `days` ago. */
export function subsDaysAgo(stats, days, now = Date.now()) {
  const cutoff = new Date(now - days * DAY).toISOString().slice(0, 10);
  let best = null;
  for (const s of stats || []) {
    if (s.day <= cutoff && (!best || s.day > best.day)) best = s;
  }
  return best ? Number(best.subs) : null;
}

export const isReviewRisk = (c) => c?.review_level === 'High' || c?.review_level === 'Very high';
export const reviewRiskMessage = (c) => `${c.review_level} risk in the monetization review: ${c.review_flag || 'no single label'}`;

/**
 * computeAlerts(channel, stats, settings) -> [{kind, severity, message}]
 * channel may carry `backup_total` and `fetch_failures` (computed by the caller).
 */
export function computeAlerts(channel, stats = [], settings = {}, now = Date.now()) {
  const s = { ...DEFAULT_ALERT_SETTINGS, ...(settings || {}) };
  const out = [];
  const status = channel.status || 'active';
  const dormant = ['paused', 'sold', 'banned'].includes(status);

  if (!dormant && channel.last_upload_at && Number(s.noUploadDays) > 0) {
    const days = Math.floor((now - new Date(channel.last_upload_at).getTime()) / DAY);
    if (days > Number(s.noUploadDays))
      out.push({ kind: 'no_upload', severity: 'warn', message: `No upload for ${days} days.` });
  }

  if (!dormant && channel.subs != null && Number(s.subDropPct) > 0) {
    const before = subsDaysAgo(stats, 7, now);
    if (before && before > 0) {
      const pct = ((before - Number(channel.subs)) / before) * 100;
      if (pct > Number(s.subDropPct))
        out.push({ kind: 'sub_drop', severity: 'warn', message: `Subscribers dropped ${pct.toFixed(1)}% in 7 days.` });
    }
  }

  if (s.twoFaOff && !channel.has_2fa)
    out.push({ kind: 'twofa_off', severity: 'danger', message: '2-step verification is not saved for this channel.' });

  if (s.strike && status === 'strike')
    out.push({ kind: 'strike', severity: 'danger', message: 'Channel has a strike.' });

  // 2026-12-10: ads missing on the newest videos on two different days (lib/monetize.js). Clears itself when a
  // later check sees ads again, because this rule then stops wanting it.
  if (s.demonetized !== false && isDemonetized(channel))
    out.push({ kind: 'demonetized', severity: 'danger', message: demonetizedMessage(channel) });

  // 2026-12-10: the channel's latest monetization review said High or Very high (lib/review.js writes review_level /
  // review_flag on the channel). Clears itself when a later review is Low or Moderate.
  if (s.reviewRisk !== false && !['sold', 'banned'].includes(status) && isReviewRisk(channel))
    out.push({ kind: 'review_risk', severity: 'warn', message: reviewRiskMessage(channel) });

  const total = channel.backup_total ?? null;
  const left = Number(channel.backup_left ?? 0);
  if ((total == null ? left > 0 : total > 0) && left <= 2)
    out.push({ kind: 'backup_low', severity: 'info', message: `Only ${left} backup code${left === 1 ? '' : 's'} left.` });

  if (Number(channel.fetch_failures || 0) >= FETCH_FAIL_RUNS)
    out.push({ kind: 'fetch_failed', severity: 'info', message: 'YouTube refresh failed 3 runs in a row.' });

  return out;
}

/** Kinds opened by an event (not by computeAlerts); a recompute never clears them unless `keep` says so. */
export const STICKY_KINDS = ['terminated'];

/**
 * One open alert per channel+kind; cleared conditions get handled_at. Returns {added, handled, updated}.
 * An alert that stays open gets its text / severity refreshed (2026-12-09: "No upload for 30 days" stayed at 30
 * while the real gap grew to 60); created_at is left alone so the list order does not jump.
 * `keep` = open kinds left alone even when not wanted (default STICKY_KINDS; [] = a successful refresh clears them).
 */
export async function syncAlerts(channelId, wanted, db = realDb, now = Date.now(), { keep = STICKY_KINDS } = {}) {
  const open = await db.select('cv_alerts', `select=id,kind,message,severity&channel_id=eq.${enc(channelId)}&handled_at=is.null`);
  const openKinds = new Set(open.map((a) => a.kind));
  const wantKinds = new Set(wanted.map((a) => a.kind));
  const add = wanted.filter((a) => !openKinds.has(a.kind)).map((a) => ({ channel_id: channelId, ...a }));
  const clear = open.filter((a) => !wantKinds.has(a.kind) && !keep.includes(a.kind)).map((a) => a.id);
  if (add.length) await db.insert('cv_alerts', add, { returning: false });
  if (clear.length)
    await db.update('cv_alerts', `id=in.(${clear.map(enc).join(',')})`, { handled_at: new Date(now).toISOString() });
  let updated = 0;
  for (const a of wanted) {
    const o = open.find((x) => x.kind === a.kind);
    if (!o || (o.message === a.message && o.severity === a.severity)) continue;
    await db.update('cv_alerts', { id: o.id }, { message: a.message, severity: a.severity });
    updated++;
  }
  return { added: add.length, handled: clear.length, updated };
}
