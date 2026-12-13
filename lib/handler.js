// All /api routes. Every request runs inside try/catch; errors are JSON {error}.
// Tenancy (SECURITY.md): a request starts with no context; the session says which workspace it belongs to and
// the whole route then runs inside runAsOrg(key.org_id). Feature modules plug in through lib/routes/index.js.
import { db, enc, DbError, clientError } from './db.js';
import { runRequest, requestStats, enableMemo, memo } from './reqctx.js';
import { TenantError, runAsOrg, runAsSystem, runDetached, orgCache, dropOrgCache, currentOrg } from './tenant.js';
import { HttpError } from './http-error.js';
import { LimitError, checkRate, assertBelow, spend, spendFixed, reservePasswordTry } from './limits.js';
import { getOrg, orgBlock, activeOrgs } from './orgs.js';
import { publicRoutes, authedRoutes } from './routes/index.js';
import { configErrors } from './env.js';
import { encrypt, decrypt, hashKey, safeEqual, newRawKey, maskEmail, maskPhone } from './crypto.js';
import { totp, isBase32, cleanBase32 } from './totp.js';
import * as yt from './youtube.js';
import * as mz from './monetize.js';
import { computeAlerts, syncAlerts, DEFAULT_ALERT_SETTINGS } from './alerts.js';
import { SECURITY_HEADERS } from './headers.js';
import { computeRanks, gmailSuggestion, cleanGmailRules, DEFAULT_GMAIL_RULES, videoMetrics } from './rank.js';
import {
  routeGmailApi,
  gmailOverview,
  gmailAlerts,
  gmailForChannel,
  linkGmail,
  unlinkGmail,
  syncGmailFromChannel,
  moveLinkedGmail,
} from './gmails.js';
import * as cx from './channels-extra.js';
import { archiveChannelSecrets, channelSecretHistory, validHistoryId } from './secret-history.js';
import { routeKeyExposure } from './exposure.js';
import { dumpTables } from './backup.js';
import { routeResearchApi, weeklyRefresh } from './research.js';
import { routeReviewApi, runAutoReview } from './review.js';
import { routeAiKeysApi } from './ai-keys.js';
import { checkPolicies } from './policy.js';
import { housekeeping, confirmPassword, EXPORTS_PER_DAY } from './lifecycle.js';
import { ownerGuard, isOwner } from './owner.js';
import { purgeChats } from './assistant.js';
import { generateRepeats } from './finance.js';
import { licenseRequired, licenseStatus, LICENSE_MESSAGES, KEY_PAGE } from './license.js';
import { purgeInvites, verifyAccountPassword } from './account.js';
import { BRAND, brandFileSlug } from './brand.js';
import * as nx from './nexlev.js';
import zlib from 'node:zlib';
import {
  COOKIE,
  sessionCookie,
  clearCookie,
  clientIp,
  clientCity,
  safeDecode,
  findKeyByRaw,
  sessionKey,
  keyStatus,
  invalidateKey,
  createSession,
  revokeSession,
  revokeOtherSessions,
  revokeKeySessions,
  behindTrustedProxy,
  recordLoginAttempt,
  purgeLoginAttempts,
  reserveAttempts,
  hitTag,
  isAdmin,
  can,
  canSee,
  scopeFilter,
  cleanPerms,
  isUuid,
} from './auth.js';

export { configErrors };

const MAX_BODY = 2 * 1024 * 1024;
const DAY = 86400000;
/** Overview team leaderboard windows. */
const BOARD_PERIODS = [['day', 1], ['week', 7], ['month', 30]];
export const STATUSES = ['active', 'monetized', 'strike', 'sold', 'banned', 'paused'];
const REVEAL_FIELDS = ['password', 'recovery_email', 'recovery_phone', 'backup_codes', 'other'];
// Changing these via PATCH needs `reveal` as well as `edit` (an edit-only key must not overwrite/wipe credentials).
const SENSITIVE_SECRET_FIELDS = [...REVEAL_FIELDS, 'totp_secret'];
// M1: max secret exposures (reveal_* + view_2fa rows) per key per 10 min before 429 reveal_rate.
export const REVEAL_LIMIT = 30;
export const REVEAL_WINDOW_MS = 10 * 60 * 1000;
// Gmail pool reveals share the same per-key budget.
const GMAIL_REVEAL_ACTIONS = ['password', 'backup_codes', 'recovery_email', 'recovery_phone'].map((f) => `gmail_reveal_${f}`);
const REVEAL_ACTIONS = [...REVEAL_FIELDS.map((f) => `reveal_${f}`), 'view_2fa', ...GMAIL_REVEAL_ACTIONS, 'view_gmail_2fa'];
const SECRET_FIELDS = ['gmail', 'password', 'recovery_email', 'recovery_phone', 'totp_secret', 'backup_codes', 'other'];
const DEFAULT_SECURITY = { autoLockMin: 0, askKeyBeforeReveal: false, clipboardClearSec: 30, maxWrongTries: 5 };
const SEVERITY_RANK = { danger: 0, warn: 1, info: 2 };
const CHANNEL_LIST_COLS =
  'id,title,handle,avatar,banner,url,team_id,niche,status,subs,views,videos,last_upload_at,gmail_hint,has_2fa,backup_left,gmail_id,refreshed_at,created_at,updated_at,archived_at,archived_by,archive_reason,wasted_at,wasted_by,wasted_by_name,waste_reason,mon_state,mon_ads,mon_checked,mon_checked_at,mon_since,mon_off_streak,mon_auto_at,mon_src';

/* ---------- small helpers ---------- */

export { HttpError }; // lib/http-error.js; kept here because the route modules import it from this file
const fail = (status, error, extra = {}) => {
  throw new HttpError(status, { error, ...extra });
};

const nowIso = () => new Date().toISOString();
const dayStr = (msAgo = 0, now = Date.now()) => new Date(now - msAgo).toISOString().slice(0, 10);
// Calendar days are UTC days everywhere on the server (stats rows, period cutoffs, upload days). The browser
// shows times in the viewer's own time zone.
export const utcDay = dayStr;
const str = (v, max = 500) => (v == null ? '' : String(v).trim().slice(0, max));
const num = (v) => (v == null || v === '' ? null : Number(v));

export function json(res, code, payload, headers = {}) {
  const body = JSON.stringify(payload);
  // DEBUG_TIMING=1 (off by default): how long the request took on the server and how many database round trips
  // it made. Numbers only.
  const stats = process.env.DEBUG_TIMING === '1' ? requestStats() : null;
  if (stats) headers = { 'Server-Timing': `total;dur=${stats.ms.toFixed(1)}, db;desc="${stats.db} db calls"`, ...headers };
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    ...SECURITY_HEADERS,
    ...headers,
  });
  res.end(body);
}

/** Contract rule 1: the workspace comes from the session, never from the request. An authenticated request whose
 *  JSON body has a top-level `org_id` is refused (the request entry marks such requests with req.cvTenant). */
function noOrgId(req, v) {
  if (req?.cvTenant && v && typeof v === 'object' && !Array.isArray(v) && Object.hasOwn(v, 'org_id')) throw new HttpError(400, 'org_id_not_allowed');
  return v;
}

export function readBody(req, cap = MAX_BODY) {
  return readBodyRaw(req, cap).then((v) => noOrgId(req, v));
}

function readBodyRaw(req, cap = MAX_BODY) {
  return new Promise((resolve, reject) => {
    // 2026-12-09: the cap also holds for a body Vercel parsed already (it used to be skipped there: 4.5 MB for all).
    const big = () => reject(new HttpError(413, { error: 'body_too_large' }));
    const len = Number(req.headers?.['content-length']);
    if (Number.isFinite(len) && len > cap) return big();
    let pre;
    try {
      pre = req.body; // Vercel's lazy getter throws on broken JSON
    } catch {
      return reject(new HttpError(400, { error: 'invalid_json' }));
    }
    if (pre !== undefined && pre !== null) {
      if (typeof pre === 'object' && !Buffer.isBuffer(pre)) {
        if (Buffer.byteLength(JSON.stringify(pre)) > cap) return big();
        return resolve(pre);
      }
      try {
        const s = Buffer.isBuffer(pre) ? pre.toString('utf8') : String(pre);
        if (Buffer.byteLength(s) > cap) return reject(new HttpError(413, { error: 'body_too_large' }));
        return resolve(s ? JSON.parse(s) : {});
      } catch {
        return reject(new HttpError(400, { error: 'invalid_json' }));
      }
    }
    let size = 0;
    let done = false;
    const chunks = [];
    req.on('data', (c) => {
      if (done) return;
      size += c.length;
      if (size > cap) {
        done = true;
        chunks.length = 0;
        reject(new HttpError(413, { error: 'body_too_large' }));
        req.resume(); // drain the rest so the 413 response still reaches the client
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (done) return;
      done = true;
      if (!chunks.length) return resolve({});
      try {
        const v = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        resolve(v && typeof v === 'object' ? v : {});
      } catch {
        reject(new HttpError(400, { error: 'invalid_json' }));
      }
    });
    req.on('error', (e) => {
      if (!done) {
        done = true;
        reject(e);
      }
    });
  });
}

/* ---------- settings ---------- */

// Cached per workspace (orgCache): one workspace's settings never answer for another.
/** Forget the cached settings of the current workspace (outside a workspace context: of every workspace). */
export function invalidateSettings() {
  if (currentOrg()) orgCache('settings').clear();
  else dropOrgCache('settings');
}
export async function getSettings() {
  const settingsCache = orgCache('settings').get('v');
  if (settingsCache && Date.now() - settingsCache.at < 20000) return settingsCache.v;
  // memo: the parts of one read-only request that ask at the same moment (cache cold) share one read
  return memo('settings', async () => {
    const rows = await db.select('cv_settings', 'select=k,v');
    const m = Object.fromEntries(rows.map((r) => [r.k, r.v || {}]));
    const v = {
      security: { ...DEFAULT_SECURITY, ...(m.security || {}) },
      alerts: { ...DEFAULT_ALERT_SETTINGS, ...(m.alerts || {}) },
      gmailRules: { ...DEFAULT_GMAIL_RULES, ...(m.gmailRules || {}) },
    };
    orgCache('settings').set('v', { v, at: Date.now() });
    return v;
  });
}

/** What a key may read of the settings (2026-12-09): admin all; a team key only what its pages use. */
export function settingsFor(key, s) {
  if (isAdmin(key)) return s;
  const { autoLockMin, clipboardClearSec, askKeyBeforeReveal } = s.security;
  return { security: { autoLockMin, clipboardClearSec, askKeyBeforeReveal }, alerts: { noUploadDays: s.alerts.noUploadDays } };
}

/* ---------- activity log ---------- */

const activityRow = (ctx, action, { channel = null, detail = '', team_id = null } = {}) => ({
  key_id: ctx.key?.id || null,
  key_name: ctx.key?.name || ctx.actor || 'system',
  team_id: ctx.key?.team_id || channel?.team_id || team_id || null,
  action,
  channel_id: channel?.id || null,
  channel_title: channel?.title || null,
  ip: ctx.ip || null,
  city: ctx.city || null,
  ua: str(ctx.ua, 300) || null,
  detail: str(detail, 500) || null,
});

/** Activity row that MUST be written before the work it counts (caps, 2026-12-09): throws when the insert fails. */
export async function logStrict(ctx, action, opts) {
  await db.insert('cv_activity', activityRow(ctx, action, opts), { returning: false });
}

export async function log(ctx, action, opts) {
  try {
    await db.insert('cv_activity', activityRow(ctx, action, opts), { returning: false });
  } catch (e) {
    console.error('[activity] log failed:', e.message);
  }
}

/* ---------- secrets ---------- */

function emptySecrets() {
  return { gmail: '', password: '', recovery_email: '', recovery_phone: '', totp_secret: '', backup_codes: [], other: [] };
}

// One code per line/comma; strips bullets/numbering ("* ", "- ", "1. "); Google prints codes as "4077 2301",
// so a run of 4-digit groups on one line is paired up instead of split per group.
export function parseCodeText(text) {
  const out = [];
  String(text || '').split(/[\n\r,;|]+/).forEach((line) => {
    const p = line.replace(/^\s*(?:[-*•·]+|\d{1,2}[.)])\s+/, '').trim();
    if (!p) return;
    const toks = p.split(/\s+/);
    if (toks.every((t) => /^\d{4}$/.test(t))) {
      for (let i = 0; i < toks.length; i += 2) out.push(toks[i + 1] ? toks[i] + ' ' + toks[i + 1] : toks[i]);
    } else toks.forEach((t) => { if (t) out.push(t); });
  });
  return out.filter((c) => c.replace(/\s/g, '').length >= 4);
}

function cleanBackupCodes(v) {
  let list = v;
  if (typeof v === 'string') list = parseCodeText(v);
  if (!Array.isArray(list)) return [];
  return list
    .map((c) => (typeof c === 'object' && c ? { code: str(c.code, 64), used: c.used === true } : { code: str(c, 64), used: false }))
    .filter((c) => c.code)
    .slice(0, 50);
}

function cleanOther(v) {
  if (!Array.isArray(v)) return [];
  return v
    .filter((o) => o && typeof o === 'object')
    .map((o) => ({ label: str(o.label, 80), user: str(o.user, 200), password: str(o.password, 500) }))
    .filter((o) => o.label || o.user || o.password)
    .slice(0, 30);
}

/** Merge a (partial) patch into a secrets blob; validates. */
export function mergeSecrets(base, patch) {
  const out = { ...emptySecrets(), ...(base || {}) };
  if (!patch || typeof patch !== 'object') return out;
  for (const k of ['gmail', 'recovery_email', 'recovery_phone']) if (patch[k] !== undefined) out[k] = str(patch[k], 200);
  if (patch.password !== undefined) out.password = str(patch.password, 500);
  if (patch.totp_secret !== undefined) {
    // 2026-12-09: checked before any parsing (a huge or non-text value must not reach the cleaner).
    if (patch.totp_secret != null && typeof patch.totp_secret !== 'string') fail(400, 'totp_secret is not a valid base32 key');
    if (String(patch.totp_secret ?? '').length > 256) fail(400, 'totp_secret is not a valid base32 key');
    const t = cleanBase32(patch.totp_secret);
    if (t && !isBase32(t)) fail(400, 'totp_secret is not a valid base32 key');
    out.totp_secret = t;
  }
  if (patch.backup_codes !== undefined) out.backup_codes = cleanBackupCodes(patch.backup_codes);
  if (patch.other !== undefined) out.other = cleanOther(patch.other);
  return out;
}

export function derivedFromSecrets(blob) {
  return {
    gmail_hint: maskEmail(blob.gmail) || null,
    gmail_lc: cx.gmailLc(blob.gmail),
    has_2fa: Boolean(blob.totp_secret),
    backup_left: (blob.backup_codes || []).filter((c) => !c.used).length,
  };
}

function readSecrets(row) {
  if (!row?.secrets) return emptySecrets();
  return { ...emptySecrets(), ...decrypt(row.secrets) };
}

function vaultSummary(blob, showUsers = false) {
  return {
    gmail: blob.gmail || '',
    has_password: Boolean(blob.password),
    recovery_email_hint: maskEmail(blob.recovery_email),
    recovery_phone_hint: maskPhone(blob.recovery_phone),
    has_2fa: Boolean(blob.totp_secret),
    backup_total: (blob.backup_codes || []).length,
    backup_left: (blob.backup_codes || []).filter((c) => !c.used).length,
    // Usernames of "other" logins are secrets too: only keys with `reveal` get them as a fallback label.
    other_labels: (blob.other || []).map((o) => o.label || (showUsers && o.user) || 'Other'),
  };
}

/* ---------- shapes ---------- */

/** Every team of the workspace, by name. One page needs them in several places (channel rows, alerts, Gmail
 *  alerts): a read-only request reads them once (lib/reqctx.js memo). */
export function teamRows() {
  return memo('teams', () => db.select('cv_teams', 'select=*&order=name.asc'));
}

async function teamsById() {
  return new Map((await teamRows()).map((t) => [t.id, t]));
}

function channelOut(row, teams) {
  const { secrets, recent, ...rest } = row;
  return { ...rest, team_name: teams?.get(row.team_id)?.name || null, team_color: teams?.get(row.team_id)?.color || null };
}

function keyOut(row, teams) {
  const { key_hash, ...rest } = row;
  return { ...rest, status: keyStatus(row), team_name: teams?.get(row.team_id)?.name || null };
}

/* ---------- stats helpers ---------- */

/** Map(channel id -> day rows since `sinceDay`) of the key's scope. Callers only read it: a read-only request
 *  that asks twice for the same scope and day (a list and its ranks) shares one read. */
function scopedStats(key, sinceDay) {
  return memo(`stats:${isAdmin(key) ? 'all' : key.team_id || 'none'}:${sinceDay}`, () => loadScopedStats(key, sinceDay));
}

async function loadScopedStats(key, sinceDay) {
  const cols = 'channel_id,day,subs,views,videos';
  const q = isAdmin(key)
    ? `select=${cols}&day=gte.${sinceDay}&order=day.asc,channel_id.asc`
    : `select=${cols},cv_channels!inner(team_id)&cv_channels.team_id=eq.${enc(key.team_id || '00000000-0000-0000-0000-000000000000')}&day=gte.${sinceDay}&order=day.asc,channel_id.asc`;
  // 2026-12-09: channel_id makes the order unique. With day alone the 1000-row pages cut through a day and
  // lost / doubled about 25 channel-days on every load.
  const rows = await db.selectAll('cv_stats', q);
  const map = new Map();
  for (const r of rows) {
    if (!map.has(r.channel_id)) map.set(r.channel_id, []);
    map.get(r.channel_id).push({ day: r.day, subs: num(r.subs), views: num(r.views), videos: num(r.videos) });
  }
  return map;
}

/**
 * Baseline row = latest row on/before `days` ago (UTC day), else the oldest row available.
 * 2026-12-09: with `field` only rows that HAVE that number count. A null in the baseline row used to give
 * "+0" for the whole window (25 channels, 1,300 subscribers missing from the month total).
 */
export function baseline(rows, days, now = Date.now(), field = null) {
  if (!rows?.length) return null;
  const cutoff = utcDay(days * DAY, now);
  let best = null;
  let first = null;
  for (const r of rows) {
    if (field && r[field] == null) continue;
    first ??= r;
    if (r.day <= cutoff) best = r;
  }
  return best || first;
}

/**
 * "now" for the gain windows. 2026-12-09: until the first refresh of a new day the newest snapshot is still
 * yesterday's, so a wall-clock window made "Today" +0 and cut a day off week / month every morning. Then the
 * window ends with yesterday instead. Uses the newest day over ALL channels (a dead channel must not keep
 * its old gain) and shifts one day at most (if the cron is down the numbers decay, they do not freeze).
 */
export function anchorNow(stats, now = Date.now()) {
  let last = '';
  for (const rows of stats?.values?.() || []) {
    const d = rows[rows.length - 1]?.day;
    if (d > last) last = d;
  }
  if (!last || last >= utcDay(0, now)) return now;
  return now - (now % DAY) - 1; // last millisecond of yesterday (UTC)
}

/**
 * Map(day -> uploads) for one channel. Days between two daily stats snapshots use the EXACT change in the
 * channel's total video count (deleted videos never make it negative). Days without a snapshot pair (before
 * history started) fall back to the recent-videos list, which holds at most 30 videos.
 * Days are UTC days. A stats row is that day's last snapshot (every refresh overwrites it), so a change in the
 * video count belongs to the LATER row's day. The newest snapshot day is covered too, so its uploads are not
 * counted twice (count change + recent list).
 */
export function uploadDays(channel, rows = []) {
  const out = new Map();
  const covered = new Set();
  const nextDay = (d) => new Date(Date.parse(d + 'T00:00:00Z') + DAY).toISOString().slice(0, 10);
  const recentPerDay = new Map();
  for (const v of Array.isArray(channel.recent) ? channel.recent : []) {
    const t = v?.published ? Date.parse(v.published) : NaN;
    if (!Number.isFinite(t)) continue;
    const d = utcDay(0, t);
    recentPerDay.set(d, (recentPerDay.get(d) || 0) + 1);
  }
  let lastPairOk = false;
  const add = (d, n) => { if (n) out.set(d, (out.get(d) || 0) + n); };
  for (let i = 1; i < rows.length; i++) {
    const a = rows[i - 1], b = rows[i];
    lastPairOk = Number(a.videos) > 0 && Number(b.videos) > 0;
    if (!lastPairOk) continue; // missing count -> no exact data
    const gap = [];
    const from = nextDay(a.day);
    const to = nextDay(b.day); // exclusive
    for (let d = from; d < to; d = nextDay(d)) { covered.add(d); gap.push(d); }
    const n = Math.max(0, Number(b.videos) - Number(a.videos));
    if (!n || !gap.length) continue;
    if (gap.length === 1) { add(gap[0], n); continue; }
    // Snapshot gap of several days (a missed refresh): spread the exact total over the gap, shaped by the
    // days the recent list shows uploads on (else evenly), instead of piling everything onto one day.
    const w = gap.map((d) => recentPerDay.get(d) || 0);
    const sum = w.reduce((s, x) => s + x, 0);
    const weights = sum ? w : gap.map(() => 1);
    const total = sum || gap.length;
    let given = 0;
    gap.forEach((d, j) => {
      const share = j === gap.length - 1 ? n - given : Math.round((n * weights[j]) / total);
      given += share;
      add(d, share);
    });
  }
  // `recent` and the stats row come from the same refresh, so nothing in it is newer than the last snapshot.
  if (lastPairOk) covered.add(rows[rows.length - 1].day);
  for (const [d, k] of recentPerDay) if (!covered.has(d)) add(d, k);
  return out;
}

export function deltaOver(rows, field, days, current = null, now = Date.now()) {
  if (!rows?.length) return 0;
  const base = baseline(rows, days, now, field);
  const latest = current ?? rows[rows.length - 1][field];
  if (base == null || base[field] == null || latest == null) return 0;
  return Math.max(0, Number(latest) - Number(base[field]));
}

export function growthPct(rows, field, days, current = null, now = Date.now()) {
  if (!rows?.length) return 0;
  const base = baseline(rows, days, now, field);
  const latest = current ?? rows[rows.length - 1][field];
  const b = Number(base?.[field]);
  if (!b || latest == null) return 0;
  return Math.round(((Number(latest) - b) / b) * 10000) / 100;
}

async function scopedChannels(key, cols = CHANNEL_LIST_COLS, archived = false) {
  const scope = scopeFilter(key);
  return db.selectAll('cv_channels', `select=${cols}${scope ? `&${scope}` : ''}&${cx.archivedFilter(archived)}&order=created_at.desc`);
}

async function scopedOpenAlerts(key, extra = '') {
  const team = isAdmin(key) ? '' : `&cv_channels.team_id=eq.${enc(key.team_id || '00000000-0000-0000-0000-000000000000')}`;
  const [rows, teams] = await Promise.all([
    db.selectAll(
      'cv_alerts',
      `select=*,cv_channels!inner(id,title,handle,url,avatar,team_id,status,gmail_id)&handled_at=is.null&cv_channels.archived_at=is.null&cv_channels.wasted_at=is.null${team}${extra}&order=created_at.desc`,
    ),
    teamsById(),
  ]);
  // Drop/keep suggestions act on the channel's linked pool Gmail: expose its id + email (null = "drop this channel").
  const gIds = [...new Set(rows.filter((r) => SUGGEST_ALERT_KINDS.includes(r.kind) && r.cv_channels?.gmail_id).map((r) => r.cv_channels.gmail_id))];
  const emails = new Map();
  for (let i = 0; i < gIds.length; i += 100) {
    const part = gIds.slice(i, i + 100);
    (await db.select('cv_gmails', `select=id,email&id=in.(${part.map(enc).join(',')})`)).forEach((g) => emails.set(g.id, g.email));
  }
  return rows.map(({ cv_channels: c, ...a }) => {
    const gid = (SUGGEST_ALERT_KINDS.includes(a.kind) && c?.gmail_id && emails.has(c.gmail_id) && c.gmail_id) || null;
    return {
      ...a,
      channel_title: c?.title || '',
      channel_handle: c?.handle || '',
      channel_url: c?.url || '', // 2026-12-10: "Run review" on a demonetized alert
      channel_avatar: c?.avatar || '',
      team_id: c?.team_id || null,
      team_name: (c?.team_id && teams.get(c.team_id)?.name) || null,
      gmail_id: gid,
      gmail_email: gid ? emails.get(gid) : null,
    };
  });
}
const SUGGEST_ALERT_KINDS = ['gmail_drop_suggest', 'gmail_keep_suggest'];

const sortAlerts = (list) =>
  list.sort((a, b) => (SEVERITY_RANK[a.severity] ?? 9) - (SEVERITY_RANK[b.severity] ?? 9) || (a.created_at < b.created_at ? 1 : -1));

/* ---------- channel access ---------- */

async function channelInScope(key, id, cols = '*') {
  if (!isUuid(id)) fail(404, 'not_found');
  const row = await db.one('cv_channels', `select=${cols}&id=eq.${enc(id)}`);
  if (!row || !canSee(key, row)) fail(404, 'not_found');
  return row;
}

function need(key, perm) {
  if (!can(key, perm)) fail(403, 'forbidden', { perm });
}
function adminOnly(key) {
  if (!isAdmin(key)) fail(403, 'admin_only');
}

/* ---------- alerts recompute + youtube refresh ---------- */

async function fetchFailures(row) {
  const since = row.refreshed_at || row.created_at || '1970-01-01T00:00:00Z';
  return db.count('cv_activity', `action=eq.refresh_failed&channel_id=eq.${enc(row.id)}&at=gt.${enc(since)}`);
}

export async function recomputeAlerts(row, alertSettings, syncOpts = undefined) {
  // 2026-12-10: a channel in waste gets no alerts (its open ones were closed when it was moved). "Bring back"
  // calls this again with wasted_at cleared.
  if (row?.wasted_at) return null;
  try {
    const settings = alertSettings || (await getSettings()).alerts;
    const stats = await db.select('cv_stats', `select=day,subs&channel_id=eq.${enc(row.id)}&day=gte.${dayStr(14 * DAY)}&order=day.asc`);
    let backup_total = null;
    try {
      backup_total = readSecrets(row).backup_codes.length;
    } catch {}
    const fetch_failures = await fetchFailures(row);
    let wanted = computeAlerts({ ...row, backup_total, fetch_failures }, stats, settings);
    const sug = await suggestionFor(row);
    if (sug) wanted.push(sug);
    // 2026-12-09: "Handled" by a person lasts SUGGEST_SNOOZE_DAYS. Before, the next refresh re-opened the same
    // alert within hours (2FA off: 27 of 27). The query runs only when a snoozable kind is wanted (cheap cron).
    if (wanted.some((a) => SNOOZE_KINDS.includes(a.kind))) {
      const done = await handledKinds(row.id);
      wanted = wanted.filter((a) => !(SNOOZE_KINDS.includes(a.kind) && done.has(a.kind)));
    }
    return await syncAlerts(row.id, wanted, undefined, undefined, syncOpts);
  } catch (e) {
    console.error('[alerts] recompute failed:', e.message);
    return null;
  }
}

export const SUGGEST_SNOOZE_DAYS = 14;

/** Kinds that stay away for SUGGEST_SNOOZE_DAYS after a person pressed "Handled". Strike and terminated always come back. */
export const SNOOZE_KINDS = ['no_upload', 'twofa_off', 'fetch_failed', 'backup_low', 'sub_drop', 'gmail_drop_suggest', 'gmail_keep_suggest', 'demonetized', 'review_risk']; // 2026-12-10: + review_risk

/** Alert kinds a person handled for this channel inside the snooze window (auto-clears write no alert_handle row). */
async function handledKinds(channelId, now = Date.now()) {
  const since = new Date(now - SUGGEST_SNOOZE_DAYS * DAY).toISOString();
  const rows = await db.select('cv_activity', `select=detail&action=eq.alert_handle&channel_id=eq.${enc(channelId)}&at=gte.${enc(since)}`);
  return new Set(rows.map((a) => a.detail));
}

/** Drop/keep suggestion for a channel. The "Keep trying" snooze (14 days) is applied by recomputeAlerts. */
async function suggestionFor(row) {
  const rules = (await getSettings()).gmailRules;
  let gmailStatus = null;
  if (row.gmail_id) gmailStatus = (await db.one('cv_gmails', `select=status&id=eq.${enc(row.gmail_id)}`))?.status || null;
  return gmailSuggestion(row, rules, gmailStatus) || null;
}

/** Ranks of every channel in the key's scope: Map(id -> {rank, rankScore, avgViews, bestViews}). */
export async function scopedRanks(key) {
  return (await rankData(key)).ranks;
}

/** Ranks + the window end they were computed for (anchorNow), so a page can use the same windows. */
async function rankData(key) {
  const [channels, stats] = await Promise.all([
    scopedChannels(key, 'id,subs,views,videos,recent,archived_at,wasted_at,status'),
    scopedStats(key, dayStr(30 * DAY)),
  ]);
  const now = anchorNow(stats);
  return { ranks: computeRanks(channels, stats, now), now };
}

async function upsertTodayStats(id, meta) {
  // 2026-12-09: a scrape that returned no number at all writes no row (empty rows became null baselines).
  if (meta.subs == null && meta.views == null && meta.videos == null) return;
  await db.insert(
    'cv_stats',
    { channel_id: id, day: utcDay(), subs: meta.subs ?? null, views: meta.views ?? null, videos: meta.videos ?? null },
    { upsert: true, onConflict: 'channel_id,day', returning: false },
  );
}

/** YouTube result -> channel columns. `row` = the stored channel on a refresh (absent when adding one). */
export function metaPatch(meta, row) {
  const out = {
    handle: meta.handle || null,
    title: meta.title || '',
    avatar: meta.avatar || null,
    banner: meta.banner || null,
    subs: meta.subs ?? null,
    views: meta.views ?? null,
    videos: meta.videos ?? null,
  };
  // 2026-12-09: the video list is only replaced by a list we trust. null = the /videos page could not be read;
  // an empty list while YouTube still counts videos (and no feed to confirm it) = the markup changed.
  // Both used to wipe `recent` and the last upload date while the refresh said OK.
  const had = (row?.recent || []).length;
  const unsure = !meta.recent || (!meta.recent.length && had && !meta.feed_ok && meta.videos > 0);
  if (unsure) {
    if (!row) Object.assign(out, { recent: [], last_upload_at: meta.last_upload || null });
    else if (meta.last_upload) out.last_upload_at = meta.last_upload;
    return out;
  }
  // Stored dates win over a new guess from "2 weeks ago" text (exact feed dates always win).
  const recent = yt.keepDates(meta.recent, row?.recent);
  const dates = recent.map((v) => v.published).filter(Boolean).sort();
  let last = dates.length ? dates[dates.length - 1] : null;
  if (meta.last_upload) {
    // The feed's newest date is the truth (Shorts included) unless the feed lags behind a brand-new upload.
    const top = recent[0];
    last = top && !top.exact && top.published > meta.last_upload ? top.published : meta.last_upload;
  }
  return { ...out, recent, last_upload_at: last };
}

/**
 * Monetization check for a freshly refreshed row (2026-12-10, lib/monetize.js). Never throws: a failed check must
 * not fail the refresh. opts.onMon({verdict, limited}) tells the batch what happened.
 */
async function monCheck(row, ctx, opts = {}) {
  try {
    let r = null;
    if (mz.checkable(row)) {
      r = await mz.applyCheck(row, { fetchHtml: opts.fetchHtml, gapMs: opts.monGapMs });
      opts.onMon?.(r);
    }
    // 2026-12-10: the watch pages showed nothing from here (the server gets a sign-in wall): ask NexLev once.
    if (opts.nxFallback && (!r || r.result.checked === 0)) r = (await mz.nxOnce(row)) || r;
    if (!r) return row;
    await monEvents(row, r, ctx);
    return r.row;
  } catch (e) {
    console.error('[monetize] check failed:', e.message);
    return row;
  }
}

/** Activity rows for what a monetization check changed. `row` = the channel before the check. */
async function monEvents(row, r, ctx) {
  const nexlev = r.result?.src === 'nexlev';
  if (r.event === 'auto_monetized') {
    // Written as "auto", not as whoever pressed Refresh: nobody chose this status.
    await log({ ...ctx, key: null, actor: 'auto' }, 'auto_monetized', {
      channel: r.row,
      detail: `was ${row.status || 'active'}; ${nexlev ? 'NexLev reports ads are on' : `ads on ${r.result.ads} of ${r.result.checked} newest videos`}`,
    });
  } else if (r.event === 'demonetized')
    await log({ ...ctx, key: null, actor: 'auto' }, 'auto_demonetized', {
      channel: r.row,
      detail: `${nexlev ? 'NexLev reports ads are off' : `no ads on ${r.result.checked} newest videos`}, ${r.row.mon_off_streak} days in a row`,
    });
}

/** Share of a batch's time budget in which monetization checks may still start. After it only the plain
 *  refresh goes on, so the numbers of every channel still land (2026-12-10). */
export const MON_BUDGET_SHARE = 0.6;
/** May this batch still run a monetization check for `row`? Once per UTC day, never after a 429 on a watch
 *  page, never in the last part of the budget. A skipped channel keeps its old mon_checked_at, so the next of
 *  the 4 daily runs checks it. */
export function monAllowed(row, { started, budgetMs, stopped = false, now = Date.now() }) {
  if (stopped || mz.checkedToday(row, now)) return false;
  return now - started < budgetMs * MON_BUDGET_SHARE;
}

/** Re-fetch YouTube for one channel. Returns updated row; throws on failure (after logging).
 *  opts.mon = also run the monetization check (cron: once a day; manual refresh: always). */
async function refreshChannel(row, ctx, settings, opts = {}) {
  try {
    // 2026-12-09: by channel id when known. A renamed @handle 404s on the saved link and that ended in a
    // wrong auto-ban; the id page keeps working and tells us the new handle, so the saved link heals itself.
    const meta = await yt.resolve(yt.scrapeUrl(row), { recentLimit: 30 });
    const patch = { ...metaPatch(meta, row), refreshed_at: nowIso(), updated_at: nowIso() };
    if (meta.yt_id && meta.yt_id !== row.yt_id) patch.yt_id = meta.yt_id;
    if (!meta.handle) delete patch.handle; // id page without a handle: keep the saved one
    else if (meta.url && meta.url !== row.url) patch.url = meta.url;
    let updated;
    try {
      [updated] = await db.update('cv_channels', { id: row.id }, patch);
    } catch (e) {
      if (e instanceof DbError && e.code === '23505') throw new Error('This YouTube channel is already in your vault (duplicate).'); // unique (org_id, yt_id): this workspace only
      throw e;
    }
    await upsertTodayStats(row.id, meta);
    let out = updated || { ...row, ...patch };
    if (opts.mon) out = await monCheck(out, ctx, opts);
    // A successful refresh closes a "terminated" alert (the status is NOT changed back).
    await recomputeAlerts(out, settings?.alerts, { keep: [] });
    return out;
  } catch (e) {
    const gone = yt.isGoneError(e);
    // clientError: a database / network / programming error is stored as one stable word (and a TenantError is thrown on)
    await log(ctx, 'refresh_failed', { channel: row, detail: str((gone ? GONE_PREFIX : '') + clientError(e), 200) });
    let current = row;
    if (gone) {
      try {
        current = (await autoBanIfGone(row, ctx)) || row;
      } catch (err) {
        console.error('[refresh] ban check failed:', err.message);
      }
    }
    await recomputeAlerts(current, settings?.alerts);
    throw e;
  }
}

/* ---------- ban / termination auto-detect (v1.3) ---------- */

export const GONE_PREFIX = 'gone: ';
export const BAN_CONFIRM_MS = 20 * 3600e3;
export const TERMINATED_ALERT = { kind: 'terminated', severity: 'danger', message: 'YouTube says this channel is gone or terminated.' };

/**
 * Called right after a `gone` refresh_failed row was logged. Bans only when the FIRST gone result since the last
 * successful refresh is at least 20 h old (so: two gone results >= 20 h apart). Never archives, never un-bans.
 * Returns the updated row when it banned, else null.
 */
export async function autoBanIfGone(row, ctx, now = Date.now()) {
  if (row.archived_at || row.wasted_at || ['banned', 'sold'].includes(row.status)) return null; // 2026-12-10: + waste
  const since = row.refreshed_at || row.created_at || '1970-01-01T00:00:00Z';
  const [first] = await db.select(
    'cv_activity',
    `select=at&action=eq.refresh_failed&channel_id=eq.${enc(row.id)}&detail=like.${enc(GONE_PREFIX)}*&at=gt.${enc(since)}&order=at.asc&limit=1`,
  );
  if (!first || now - new Date(first.at).getTime() < BAN_CONFIRM_MS) return null;
  const [u] = await db.update('cv_channels', { id: row.id }, { status: 'banned', updated_at: new Date(now).toISOString() });
  const updated = u || { ...row, status: 'banned' };
  const open = await db.count('cv_alerts', `channel_id=eq.${enc(row.id)}&kind=eq.terminated&handled_at=is.null`);
  if (!open) await db.insert('cv_alerts', { channel_id: row.id, ...TERMINATED_ALERT }, { returning: false });
  await log(ctx, 'auto_banned', { channel: updated, detail: `was ${row.status || 'active'}; YouTube page gone since ${first.at}` });
  return updated;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Refresh the CURRENT workspace's live channels (the caller is inside runAsOrg). Nothing in here outlives the call:
 * the queue, the counters and the canary answer are local, so two workspaces can never mix.
 *  charge: true  = a person started it: the YouTube reads come out of the workspace's daily bucket (lib/limits.js).
 *  shared        = {canary: Promise|null} owned by ONE cron request: the "is the ads flag readable from this server"
 *                  answer is a fact about the deployment, asked once per cron run instead of once per workspace.
 */
export async function refreshBatch(ctx, { limit = 40, gapMs = 1500, budgetMs = 250000, concurrency = 1, nexlev = true, charge = false, shared = null } = {}) {
  const started = Date.now();
  // Oldest refreshed first (never-refreshed first); skip channels that already failed in the last 20 h
  // so permanently broken ones can't starve the rotation.
  const candidates = await db.select(
    'cv_channels',
    // 2026-12-10: channels in waste are not refreshed by the cron (the Refresh button on their page still works).
    `select=*&${cx.LIVE_FILTER}&order=refreshed_at.asc.nullsfirst&limit=${Math.min(1000, limit * 3)}`, // was capped at 300
  );
  // A workspace without a live channel costs this one query and ends here (most trial workspaces, every cron run).
  if (!candidates.length) return { refreshed: 0, failed: 0, dead: 0, monChecked: 0, items: [], ms: Date.now() - started };
  const settings = await getSettings();
  // 2026-12-09: a banned channel is retried once a week, not nightly (6 dead rows made every run report
  // failures and hid the real ones). Weekly still notices a reinstated one.
  const banned = candidates.filter((c) => c.status === 'banned');
  if (banned.length) {
    const tried = await db.select(
      'cv_activity',
      `select=channel_id&action=eq.refresh_failed&at=gte.${enc(new Date(Date.now() - 7 * DAY).toISOString())}&channel_id=in.(${banned.map((c) => enc(c.id)).join(',')})`,
    );
    const skip = new Set(tried.map((r) => r.channel_id));
    for (let i = candidates.length - 1; i >= 0; i--) if (skip.has(candidates[i].id)) candidates.splice(i, 1);
  }
  let pool = candidates;
  if (candidates.length) {
    // In chunks of 100 ids: one in-list of every live channel makes a URL the API gateway can refuse (review 2026-12-09).
    const failSince = enc(new Date(Date.now() - BAN_CONFIRM_MS).toISOString());
    const recentFails = [];
    for (let i = 0; i < candidates.length; i += 100)
      recentFails.push(
        ...(await db.select(
          'cv_activity',
          `select=channel_id,detail&action=eq.refresh_failed&at=gte.${failSince}&channel_id=in.(${candidates.slice(i, i + 100).map((c) => enc(c.id)).join(',')})`,
        )),
      );
    // 2026-12-09: the refresh now runs 4 times a day. A channel YouTube called gone less than 20 h ago is
    // left alone until then (the ban check needs two gone results 20 h apart anyway), else it would log
    // refresh_failed 4 times a day.
    const gone = new Set(recentFails.filter((r) => String(r.detail || '').startsWith(GONE_PREFIX)).map((r) => r.channel_id));
    pool = candidates.filter((c) => !gone.has(c.id));
    if (pool.length > limit) {
      const failed = new Set(recentFails.map((r) => r.channel_id));
      pool = [...pool.filter((c) => !failed.has(c.id)), ...pool.filter((c) => failed.has(c.id))];
    }
  }
  const items = [];
  const queue = pool.slice(0, limit);
  if (charge && queue.length) await spend('ytFetchPerDay', queue.length);
  let hits429 = 0; // 429s in a row; 3 = YouTube is rate-limiting us: stop, the rest go first next run
  let limited = false;
  let monStop = false; // a watch page said 429: no more monetization checks in this run
  let monChecked = 0;
  const onMon = (r) => {
    monChecked++;
    if (r.limited) monStop = true;
  };
  // 2026-12-10 (review): before the first check of a run, one canary (lib/monetize.js signalOk). No ads flag on
  // videos that certainly have ads = the flag is not readable from here today: no checks this run, nobody is
  // counted as "no ads". Asked once, shared by the workers.
  let canary = null;
  const askCanary = () => (shared ? (shared.canary ||= mz.signalOk()) : mz.signalOk());
  let monBlind = false;
  const monGo = async (row) => {
    if (!monAllowed(row, { started, budgetMs, stopped: monStop }) || !mz.checkable(row)) return false;
    canary ||= askCanary();
    if (await canary) return !monStop;
    monStop = monBlind = true;
    return false;
  };
  // `concurrency` workers pull from one queue, each pausing gapMs between its own YouTube calls;
  // nobody starts a new channel once the time budget is spent (oldest-first order means the rest go next run).
  const worker = async (w) => {
    let first = true;
    while (queue.length) {
      if (limited || Date.now() - started > budgetMs) return;
      if (!first || w > 0) await sleep(first ? Math.round((gapMs * w) / Math.max(1, concurrency)) : gapMs);
      first = false;
      if (limited) return;
      const row = queue.shift();
      if (!row) return;
      try {
        const u = await refreshChannel(row, ctx, settings, { mon: await monGo(row), onMon });
        hits429 = 0;
        items.push({ id: row.id, title: u.title, ok: true });
      } catch (e) {
        if (e?.status === 429) limited = ++hits429 >= 3;
        else hits429 = 0;
        const dead = row.status === 'banned' && yt.isGoneError(e); // known dead: not a new failure
        items.push({ id: row.id, title: row.title, ok: false, ...(dead ? { dead: true } : {}), error: clientError(e) });
      }
    }
  };
  // 2026-12-10: when the canary says the ads flag is not readable from here, a
  // small prioritised set (lib/monetize.js nxQueue, at most NX_PER_RUN) is checked through NexLev instead. Runs
  // beside the workers; with a readable flag (PC run) NexLev is never asked. Never fails the batch.
  let nx = null;
  const nxPass = async () => {
    try {
      const mayStart = () => Date.now() - started < budgetMs * MON_BUDGET_SHARE;
      if (!nexlev || !mayStart() || !mz.nxQueue(pool).length) return;
      canary ||= askCanary();
      if (await canary) return;
      monStop = monBlind = true;
      // 2026-12-10 (review): a hanging NexLev (each of its requests may wait 120 s) must not carry the run past its
      // budget: at the end of the budget the pass is left behind and the batch returns what it has.
      let answered = 0;
      let timer;
      const late = new Promise((res) => {
        timer = setTimeout(() => res(null), Math.max(0, budgetMs - (Date.now() - started)));
      });
      const run = mz.nxRun(pool, {
        mayStart,
        onCheck: async (r, row) => {
          answered++;
          if (r.verdict === 'unknown') return;
          await monEvents(row, r, ctx);
          await recomputeAlerts(r.row, settings?.alerts);
        },
      });
      nx = (await Promise.race([run, late])) || { checked: answered, limit: false, noAccount: false, failed: true };
      clearTimeout(timer);
    } catch (e) {
      console.error('[monetize] NexLev pass failed:', e.message);
    }
  };
  await Promise.all([nxPass(), ...Array.from({ length: Math.max(1, Math.min(8, concurrency)) }, (_, w) => worker(w))]);
  return {
    refreshed: items.filter((i) => i.ok).length,
    failed: items.filter((i) => !i.ok && !i.dead).length,
    dead: items.filter((i) => i.dead).length,
    ...(limited ? { limited: true } : {}),
    monChecked,
    ...(monBlind ? { monBlind: true } : {}),
    ...(nx ? { nx } : {}),
    items,
    ms: Date.now() - started,
  };
}

/* ---------- route handlers ---------- */

async function sessionPayload(key, org = null) {
  const [settings, team] = await Promise.all([getSettings(), key.team_id ? db.one('cv_teams', `select=name&id=eq.${enc(key.team_id)}`) : null]);
  const team_name = team?.name || null;
  return {
    authed: true,
    key: {
      id: key.id,
      name: key.name,
      role: key.role,
      team_id: key.team_id,
      team_name,
      perms: cleanPerms(key.perms, key.role),
      via: 'key',
    },
    ...(org ? { org: { id: org.id, name: org.name, plan: org.plan || null } } : {}),
    settings: settingsFor(key, settings).security,
  };
}

/** Sign-ins with an access key per address in KEY_LOGIN_WINDOW_MS that may FAIL before the address waits. An
 *  access key is 24 random characters and cannot be guessed; the limit stops hammering, and it is sized for an
 *  office or classroom behind one address. Its own counter: wrong keys do not hold back e-mail sign-in. */
export const KEY_LOGIN_MAX = 20;
export const KEY_LOGIN_WINDOW_MS = 10 * 60e3;

/** POST /api/login {key}: sign in with a raw access key. Nothing here knows a workspace until the key row is
 *  found: the limit is global and atomic (cv_login_hits: the attempt is reserved BEFORE the key is looked up,
 *  and given back only when the key was right), the key is looked up in system mode, and the session is
 *  created inside the key's own workspace. */
async function routeLogin(ctx) {
  const attempt = await reserveAttempts([{ bucket: hitTag('ky', ctx.ip || 'unknown'), max: KEY_LOGIN_MAX, ms: KEY_LOGIN_WINDOW_MS }], { code: 'too_many_attempts' });
  const body = await readBody(ctx.req, 4096);
  // SYSTEM: login by access key (the key row says which workspace it belongs to)
  const row = await runAsSystem(() => findKeyByRaw(body.key));
  const org = row ? await getOrg(row.org_id) : null;
  if (!row || !org || keyStatus(row) !== 'active') {
    await recordLoginAttempt(ctx.ip, row ? `key:${row.id}` : 'key', false);
    // A known key that is revoked or expired: its own workspace sees the attempt in its activity.
    if (row && org) {
      await runAsOrg(row.org_id, () =>
        log({ ...ctx, key: { id: row.id, name: row.name, team_id: row.team_id }, actor: 'anonymous' }, 'login_failed', { detail: `key ${keyStatus(row)}` }),
      );
    }
    fail(401, 'invalid_key');
  }
  await attempt.release(); // the key was right
  const blocked = orgBlock(org);
  if (blocked) fail(403, blocked);
  await recordLoginAttempt(ctx.ip, `key:${row.id}`, true);
  return runAsOrg(row.org_id, async () => {
    const { cookie } = await createSession(row, { ip: ctx.ip, ua: ctx.ua });
    await db.update('cv_keys', { id: row.id }, { last_used_at: nowIso(), last_used_ip: ctx.ip || null, last_used_city: ctx.city || null });
    invalidateKey(row.id);
    await log({ ...ctx, key: row }, 'login');
    return json(ctx.res, 200, await sessionPayload(row, org), { 'Set-Cookie': sessionCookie(ctx.req, cookie) });
  });
}

/**
 * Admin-only `?team=<uuid>` (Team detail page): every number is computed as if a key of that team asked
 * (scope key {role:'team', team_id}) — channels, stats, alerts, Gmail pool, ranks. `teamBoard` is still built
 * over ALL teams (the admin may see it), and `teamRank: {day|week|month: {rank, of} | null}` says where this
 * team stands. Team keys can't use it: the param is ignored unless the caller is admin (they keep their own scope).
 */
export function overviewScope(key, teamParam) {
  const forTeam = isAdmin(key) && isUuid(teamParam) ? String(teamParam).toLowerCase() : null;
  return { forTeam, scope: forTeam ? { role: 'team', team_id: forTeam } : key };
}

async function routeOverview(ctx, params) {
  const { key } = ctx;
  const now = Date.now();
  const { forTeam, scope } = overviewScope(key, params?.get('team'));
  // forTeam: load every channel + stat (admin scope) so the team leaderboard stays complete, then keep this team's.
  // Everything the page needs is asked for at once (2026-12-12: these were seven steps one after the other).
  const admin = isAdmin(scope);
  const [allChannels, stats, alerts, teams, settings, ranks, gAlerts, gmailsOut, keyRows, w] = await Promise.all([
    scopedChannels(key, `${CHANNEL_LIST_COLS},recent`),
    scopedStats(key, dayStr(31 * DAY)),
    scopedOpenAlerts(scope),
    teamsById(),
    getSettings(),
    scopedRanks(scope), // archived channels are not ranked
    gmailAlerts(scope, now),
    gmailOverview(scope),
    admin ? db.select('cv_keys', 'select=team_id,revoked_at,expires_at&team_id=not.is.null') : null,
    admin ? cx.wasteRecent(7, now) : null, // 2026-12-10: "N channels moved to waste this week" (admin's "Needs you"), with who moved how many
  ]);
  const inScope = (c) => !forTeam || String(c.team_id || '').toLowerCase() === forTeam;
  const channels = forTeam ? allChannels.filter(inScope) : allChannels;
  // Gain windows (views / subs / uploads per period) end at the newest snapshot, see anchorNow(). The real
  // clock stays for the heatmap and the "no upload for N days" count.
  const asOf = anchorNow(stats, now);
  let subs = 0;
  let subsDelta28 = 0;
  let views28 = 0;
  let viewsPerDay = 0; // 2026-12-09: each channel's gain over the days it really covers (was: total / 28)
  let windowDays = 0; // longest of those spans; < 28 = "since tracking began"
  let monetized = 0;
  let uploadsWeek = 0;
  // Same threshold as the no_upload alert (Settings -> alerts.noUploadDays); 0 = that alert is off.
  const noUploadDays = Math.max(0, Number(settings.alerts?.noUploadDays) || 0);
  // 2026-12-09: the count IS the open no_upload alerts in scope, so Overview and Alerts > Uploads cannot disagree
  // (was 59 vs 31: paused channels were counted here but never alerted).
  const liveIds = new Set(channels.map((c) => c.id));
  const noUploadCount = noUploadDays > 0 ? alerts.filter((a) => a.kind === 'no_upload' && liveIds.has(a.channel_id)).length : 0;
  const heatFrom = utcDay(181 * DAY, now);
  const heat = new Map();
  const growing = [];
  const perTeam = new Map();
  const board = { day: new Map(), week: new Map(), month: new Map() };
  const bestChannel = { week: null, month: null };
  const weekViews = []; // {id,title,avatar,handle,subs,views gained in 7 days} per live channel in scope
  const chUploads = []; // per-channel uploads in the last 30 days (team Overview: "Your channels")
  for (const c of allChannels) {
    const rows = stats.get(c.id) || [];
    // Uploads per day: exact counts from the daily video-count history where we have it, else the
    // (approximate, max 30 videos) recent list. See uploadDays().
    const upDays = uploadDays(c, rows);
    // Team leaderboard: views / subs gained per period + uploads in that period (always every team).
    for (const [p, days] of BOARD_PERIODS) {
      const b = board[p].get(c.team_id) || { views: 0, subs: 0, uploads: 0, channels: 0 };
      b.channels++;
      b.views += deltaOver(rows, 'views', days, c.views, asOf);
      b.subs += deltaOver(rows, 'subs', days, c.subs, asOf);
      const from = utcDay(days * DAY, asOf);
      for (const [d, n] of upDays) if (d > from) b.uploads += n;
      board[p].set(c.team_id, b);
    }
    if (!inScope(c)) continue; // ?team=: everything below counts this team only
    const v28 = deltaOver(rows, 'views', 28, c.views, asOf);
    const sb = baseline(rows, 28, asOf, 'subs');
    if (sb?.subs != null && c.subs != null) subsDelta28 += Number(c.subs) - Number(sb.subs);
    const vb = baseline(rows, 28, asOf, 'views');
    const span = vb ? Math.round((Date.parse(rows[rows.length - 1].day) - Date.parse(vb.day)) / DAY) : 0;
    viewsPerDay += v28 / Math.max(1, span);
    windowDays = Math.max(windowDays, span);
    subs += Number(c.subs || 0);
    views28 += v28;
    if (c.status === 'monetized') monetized++;
    const weekFrom = utcDay(7 * DAY, asOf);
    const monthFrom = utcDay(30 * DAY, asOf);
    let chMonth = 0;
    for (const [d, n] of upDays) {
      if (d > weekFrom) uploadsWeek += n;
      if (d > monthFrom) chMonth += n;
      if (d >= heatFrom) heat.set(d, (heat.get(d) || 0) + n);
    }
    if (chMonth > 0 && !c.archived_at) chUploads.push({ id: c.id, title: c.title, uploads: chMonth });
    growing.push({
      id: c.id,
      title: c.title,
      handle: c.handle,
      avatar: c.avatar,
      team_name: teams.get(c.team_id)?.name || null,
      subs: c.subs,
      growthPct: growthPct(rows, 'subs', 7, c.subs, asOf),
      subsGained7: deltaOver(rows, 'subs', 7, c.subs, asOf),
      spark: rows.slice(-14).map((r) => r.subs ?? 0),
    });
    // Overview hero facts: channel with the most views gained this week / month.
    if (!c.archived_at) {
      for (const [p, days] of [['week', 7], ['month', 30]]) {
        const v = deltaOver(rows, 'views', days, c.views, asOf);
        if (v > (bestChannel[p]?.views || 0)) bestChannel[p] = { id: c.id, title: c.title, avatar: c.avatar, views: v };
        if (p === 'week') weekViews.push({ id: c.id, title: c.title, avatar: c.avatar, handle: c.handle, subs: c.subs, views: v });
      }
    }
    const t = perTeam.get(c.team_id) || { channels: 0, subs: 0, views: 0, views28: 0, monetized: 0 };
    t.channels++;
    t.subs += Number(c.subs || 0);
    t.views += Number(c.views || 0);
    t.views28 += v28;
    if (c.status === 'monetized') t.monetized++;
    perTeam.set(c.team_id, t);
  }
  const heatmap = [];
  for (let i = 181; i >= 0; i--) {
    const d = utcDay(i * DAY, now);
    heatmap.push({ day: d, count: heat.get(d) || 0 });
  }
  const ranked = channels.filter((c) => ranks.get(c.id)?.rank).sort((a, b) => ranks.get(a.id).rank - ranks.get(b.id).rank);
  const allAlerts = [...alerts, ...gAlerts];
  // When YouTube was last read: newest / oldest over the live channels (a banned one would pin "oldest" forever).
  const fresh = channels.filter((c) => c.refreshed_at && !['banned', 'sold'].includes(c.status)).map((c) => c.refreshed_at).sort();
  const out = {
    channels: channels.length,
    subs,
    subsDelta28,
    views28,
    viewsPerDay: Math.round(viewsPerDay),
    windowDays,
    refreshedAt: { newest: fresh[fresh.length - 1] || null, oldest: fresh[0] || null },
    monetized,
    needsAttention: allAlerts.length,
    // 2026-12-10: the three monetization rows of "Needs you" (lib/monetize.js). week = switched to monetized by
    // the auto check in the last 7 days; ready = enough subscribers, still active, no ads seen.
    mon: {
      lost: alerts.filter((a) => a.kind === 'demonetized' && liveIds.has(a.channel_id)).length,
      lostAt: alerts.filter((a) => a.kind === 'demonetized' && liveIds.has(a.channel_id)).map((a) => a.created_at).sort().pop() || null,
      week: channels.filter((c) => c.status === 'monetized' && c.mon_auto_at && Date.parse(c.mon_auto_at) >= now - 7 * DAY).length,
      ready: channels.filter((c) => c.status === 'active' && Number(c.subs || 0) >= mz.READY_SUBS && c.mon_state !== 'on').length,
    },
    // Open alerts counted per kind (Overview groups "Needs you" by problem instead of listing rows).
    alertKinds: allAlerts.reduce((m, a) => ((m[a.kind] = (m[a.kind] || 0) + 1), m), {}),
    topChannel: bestChannel,
    channelUploads: chUploads.sort((a, b) => b.uploads - a.uploads).slice(0, 8),
    uploadsWeek,
    noUpload: { days: noUploadDays, count: noUploadCount },
    openAlerts: sortAlerts(allAlerts).slice(0, 5),
    topRanked: ranked.slice(0, 5).map((c) => ({
      id: c.id,
      title: c.title,
      avatar: c.avatar,
      handle: c.handle,
      team_name: teams.get(c.team_id)?.name || null,
      rank: ranks.get(c.id).rank,
      rankScore: ranks.get(c.id).rankScore,
    })),
    rankedCount: ranked.length,
    suggestions: {
      drop: alerts.filter((a) => a.kind === 'gmail_drop_suggest').length,
      keep: alerts.filter((a) => a.kind === 'gmail_keep_suggest').length,
    },
    gmails: gmailsOut,
    // Views gained in the last 7 days, total + the 5 channels that gained most (Team detail: "Top channels this week").
    viewsWeek: weekViews.reduce((s, c) => s + c.views, 0),
    topWeek: weekViews.filter((c) => c.views > 0).sort((a, b) => b.views - a.views).slice(0, 5),
    // Absolute subs gained first: a % let a 3 -> 65 sub channel show "+2067%" above real growth.
    topGrowing: growing.sort((a, b) => b.subsGained7 - a.subsGained7 || b.growthPct - a.growthPct).slice(0, 5),
    teamBoard: Object.fromEntries(
      BOARD_PERIODS.map(([p]) => [
        p,
        [...board[p].entries()]
          .filter(([teamId]) => teamId && teams.has(teamId))
          .map(([teamId, b]) => ({ id: teamId, name: teams.get(teamId).name, color: teams.get(teamId).color, ...b }))
          .sort((a, b) => b.views - a.views || b.subs - a.subs || b.uploads - a.uploads),
      ]),
    ),
    heatmap,
  };
  if (forTeam) {
    // Where this team stands among all teams on the leaderboard (null = no channels on the board).
    out.teamRank = Object.fromEntries(
      BOARD_PERIODS.map(([p]) => {
        const i = out.teamBoard[p].findIndex((t) => String(t.id).toLowerCase() === forTeam);
        return [p, i < 0 ? null : { rank: i + 1, of: out.teamBoard[p].length }];
      }),
    );
  }
  if (admin) {
    const members = new Map();
    for (const k of keyRows) if (keyStatus(k) === 'active') members.set(k.team_id, (members.get(k.team_id) || 0) + 1);
    out.waste = { week: w.count, teams: w.teams.map((t) => ({ id: t.team_id, name: teams.get(t.team_id)?.name || 'No team', count: t.count })) };
    out.teamsCount = teams.size;
    out.teams = [...teams.values()]
      .map((t) => ({
        id: t.id,
        name: t.name,
        color: t.color,
        lead: t.lead,
        members: members.get(t.id) || 0,
        ...(perTeam.get(t.id) || { channels: 0, subs: 0, views: 0, views28: 0, monetized: 0 }),
      }))
      .sort((a, b) => b.views28 - a.views28 || b.subs - a.subs);
  }
  return json(ctx.res, 200, out);
}

async function routeChannelsList(ctx, params) {
  const { key } = ctx;
  // 2026-12-10: ?waste=1 = the Waste tab (channels the team parked). `archived` is then 'waste' for the filters.
  const waste = params.get('waste') === '1';
  const archived = waste ? 'waste' : params.get('archived') === '1';
  const q = str(params.get('q'), 100).toLowerCase();
  const scopeQ = scopeFilter(key);
  const [channels, stats, teams, qIds, otherCount, { ranks, now: asOf }] = await Promise.all([
    scopedChannels(key, `${CHANNEL_LIST_COLS},secrets`, archived),
    scopedStats(key, dayStr(30 * DAY)),
    teamsById(),
    q ? cx.searchIds(key, q, archived) : null, // title/handle/niche/full Gmail (gmail_lc), ilike server-side
    // The other tab's size, for the "Active · N / Waste · N" labels (not needed on the Archived view).
    archived === true ? 0 : db.count('cv_channels', `${scopeQ ? `${scopeQ}&` : ''}${cx.archivedFilter(waste ? false : 'waste')}`),
    // Rank within the caller's whole scope (not just the filtered rows); archived channels are not ranked.
    rankData(key), // same window end as the ranks (anchorNow)
  ]);
  const tabCounts = archived === true ? {} : { activeCount: waste ? otherCount : channels.length, wasteCount: waste ? channels.length : otherCount };
  const team = params.get('team');
  const status = params.get('status');
  const niche = str(params.get('niche'), 80).toLowerCase();
  let list = channels.filter((c) => {
    if (q && !qIds?.has(c.id) && ![c.title, c.handle, c.niche, c.gmail_hint, c.url].some((f) => String(f || '').toLowerCase().includes(q))) return false;
    if (team) {
      if (team === 'none') {
        if (c.team_id) return false;
      } else if (c.team_id !== team) return false;
    }
    if (status && c.status !== status) return false;
    if (niche && String(c.niche || '').toLowerCase() !== niche) return false;
    return true;
  });
  list = list.map((c) => {
    const rows = stats.get(c.id) || [];
    const rk = ranks.get(c.id) || {};
    let backup_total = 0;
    try {
      backup_total = (readSecrets(c).backup_codes || []).length;
    } catch {}
    return {
      ...channelOut(c, teams),
      backup_total,
      spark: rows.slice(-14).map((r) => r.subs ?? 0),
      views28: deltaOver(rows, 'views', 28, c.views, asOf),
      growth7: growthPct(rows, 'subs', 7, c.subs, asOf),
      rank: rk.rank ?? null,
      rankScore: rk.rankScore ?? null,
      avgViews: rk.avgViews ?? null,
      bestViews: rk.bestViews ?? null,
    };
  });
  const sort = params.get('sort') || (waste ? 'wasted' : 'subs'); // Waste tab: newest move first
  const by = {
    wasted: (a, b) => String(b.wasted_at || '').localeCompare(String(a.wasted_at || '')),
    subs: (a, b) => (b.subs || 0) - (a.subs || 0),
    views: (a, b) => (b.views || 0) - (a.views || 0),
    views28: (a, b) => b.views28 - a.views28,
    growth: (a, b) => b.growth7 - a.growth7,
    title: (a, b) => String(a.title || '').localeCompare(String(b.title || '')),
    recent: (a, b) => String(b.last_upload_at || '').localeCompare(String(a.last_upload_at || '')),
    last_upload: (a, b) => String(b.last_upload_at || '').localeCompare(String(a.last_upload_at || '')),
    created: (a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')),
    status: (a, b) => String(a.status).localeCompare(String(b.status)),
    rank: (a, b) => (a.rank ?? Infinity) - (b.rank ?? Infinity) || (b.subs || 0) - (a.subs || 0),
  }[sort] || ((a, b) => (b.subs || 0) - (a.subs || 0));
  list.sort(by);
  return json(ctx.res, 200, { channels: list, total: list.length, ...tabCounts });
}

async function routePreview(ctx) {
  need(ctx.key, 'add');
  const body = await readBody(ctx.req);
  if (!yt.normalizeYouTubeUrl(body.url)) fail(400, 'invalid_url'); // before the workspace pays for a YouTube read
  await spend('ytFetchPerDay');
  let meta;
  try {
    meta = await yt.resolve(body.url, { recentLimit: 6 });
  } catch (e) {
    fail(422, clientError(e, 200, 'youtube_failed'));
  }
  let duplicate = null;
  if (meta.yt_id) {
    const dup = await db.one('cv_channels', `select=id,team_id&yt_id=eq.${enc(meta.yt_id)}`);
    if (dup) duplicate = canSee(ctx.key, dup) ? dup.id : true;
  }
  return json(ctx.res, 200, { ...meta, recent: meta.recent || [], duplicate });
}

function validStatus(s, fallback = 'active') {
  if (s == null || s === '') return fallback;
  if (!STATUSES.includes(s)) fail(400, 'invalid_status');
  return s;
}

async function validTeamId(id) {
  if (id == null || id === '') return null;
  if (!isUuid(id)) fail(400, 'invalid_team');
  const t = await db.one('cv_teams', `select=id&id=eq.${enc(id)}`);
  if (!t) fail(400, 'invalid_team');
  return id;
}

async function routeChannelCreate(ctx) {
  const { key } = ctx;
  need(key, 'add');
  const body = await readBody(ctx.req);
  if (!yt.normalizeYouTubeUrl(body.url)) fail(400, 'invalid_url');
  const team_id = isAdmin(key) ? await validTeamId(body.team_id) : key.team_id || null;
  if (!isAdmin(key) && !team_id) fail(403, 'no_team');
  const status = validStatus(body.status);
  const blob = mergeSecrets(emptySecrets(), body.secrets || {});
  // Validate the Gmail before anything is written; the link itself happens after insert (linkGmail).
  const gmail = body.gmail_id ? await gmailForChannel(key, body.gmail_id, team_id) : null;
  // Per workspace (lib/limits.js). Every channel row counts, archived and waste too: they are still stored.
  await assertBelow('channels', await db.count('cv_channels'));
  await spend('ytFetchPerDay');
  let meta;
  try {
    meta = await yt.resolve(body.url, { recentLimit: 30 });
  } catch (e) {
    fail(422, clientError(e, 200, 'youtube_failed'));
  }
  if (meta.yt_id) {
    const dup = await db.one('cv_channels', `select=id,team_id&yt_id=eq.${enc(meta.yt_id)}`);
    if (dup) fail(409, 'duplicate', { id: canSee(key, dup) ? dup.id : null });
  }
  const row = {
    team_id,
    url: meta.url || yt.normalizeYouTubeUrl(body.url).toString(),
    yt_id: meta.yt_id,
    ...metaPatch(meta),
    niche: str(body.niche, 80) || null,
    status,
    notes: str(body.notes, 5000),
    secrets: encrypt(blob),
    ...derivedFromSecrets(blob),
    secrets_changed_at: blob.password ? nowIso() : null,
    secrets_changed_by: blob.password ? key.id : null,
    refreshed_at: nowIso(),
    created_by: key.id,
  };
  let created;
  try {
    [created] = await db.insert('cv_channels', row);
  } catch (e) {
    if (e instanceof DbError && e.code === '23505') {
      const dup = await db.one('cv_channels', `select=id,team_id&yt_id=eq.${enc(meta.yt_id)}`);
      fail(409, 'duplicate', { id: dup && canSee(key, dup) ? dup.id : null });
    }
    throw e;
  }
  await upsertTodayStats(created.id, meta);
  if (gmail) created = (await linkGmail(ctx, gmail, created)).channel;
  await recomputeAlerts(created);
  await log(ctx, 'add', { channel: created });
  return json(ctx.res, 201, { channel: channelOut(created, await teamsById()) });
}

async function routeChannelGet(ctx, id) {
  const row = await channelInScope(ctx.key, id);
  const [stats, alerts, teams] = await Promise.all([
    db.select('cv_stats', `select=day,subs,views,videos&channel_id=eq.${enc(id)}&day=gte.${dayStr(90 * DAY)}&order=day.asc`),
    db.select('cv_alerts', `select=*&channel_id=eq.${enc(id)}&handled_at=is.null&order=created_at.desc`),
    teamsById(),
  ]);
  let vault;
  try {
    vault = vaultSummary(readSecrets(row), can(ctx.key, 'reveal'));
  } catch {
    vault = { ...vaultSummary(emptySecrets()), error: 'decrypt_failed' };
  }
  const rows = stats.map((s) => ({ day: s.day, subs: num(s.subs), views: num(s.views), videos: num(s.videos) }));
  const { ranks, now: asOf } = await rankData(ctx.key);
  const rk = ranks.get(row.id) || {};
  const rankTotal = [...ranks.values()].filter((r) => r.rank).length;
  const vm = videoMetrics(row.recent);
  // 2026-12-09: uploads in 28 days from the daily video-count history. The page counted the 6 videos it is
  // sent, so it could never say more than 6. With less than 28 days of history only those days are counted
  // and uploadsDays says how many, so the label stays true.
  let uploads28 = null;
  let uploadsDays = null;
  if (rows.length) {
    const from28 = utcDay(28 * DAY, asOf);
    const first = rows[0].day;
    uploadsDays = Math.max(1, Math.min(28, Math.round((Date.parse(utcDay(0, asOf)) - Date.parse(first)) / DAY)));
    uploads28 = 0;
    // A stats row is its day's closing snapshot, so the counted days start AFTER the first row's day (uploadsDays
    // of them). With a single row there is no pair yet: that day's uploads from the recent list are shown.
    const inWindow = (d) => d > from28 && (rows.length === 1 ? d >= first : d > first);
    for (const [d, n] of uploadDays(row, rows)) if (inWindow(d)) uploads28 += n;
  }
  let gmail = null;
  if (row.gmail_id) {
    const g = await db.one('cv_gmails', `select=id,email,email_hint,status,team_id,secured_at&id=eq.${enc(row.gmail_id)}`);
    if (g) gmail = { id: g.id, email: g.email, email_hint: g.email_hint, status: g.status, secured: Boolean(g.secured_at) };
  }
  return json(ctx.res, 200, {
    gmail,
    channel: {
      ...channelOut(row, teams),
      rank: rk.rank ?? null,
      rankScore: rk.rankScore ?? null,
      rankOf: rankTotal,
      rankTotal, // "Rank #3 of 42"
      avgViews: vm.avgViews,
      bestViews: vm.bestViews,
      views28: deltaOver(rows, 'views', 28, row.views, asOf),
      growth7: growthPct(rows, 'subs', 7, row.subs, asOf),
      uploads28,
      uploadsDays,
    },
    stats: rows,
    recent: (Array.isArray(row.recent) ? row.recent : []).slice(0, 6),
    alerts: sortAlerts(alerts),
    vault,
    audit: await cx.channelAudit(row),
  });
}

async function routeChannelPatch(ctx, id) {
  const { key } = ctx;
  need(key, 'edit');
  const row = await channelInScope(ctx.key, id);
  const body = await readBody(ctx.req);
  const patch = {};
  const changed = [];
  if (body.team_id !== undefined && (body.team_id || null) !== (row.team_id || null)) {
    adminOnly(key);
    patch.team_id = await validTeamId(body.team_id);
    changed.push('team_id');
  }
  if (body.niche !== undefined) {
    patch.niche = str(body.niche, 80) || null;
    changed.push('niche');
  }
  if (body.status !== undefined) {
    patch.status = validStatus(body.status, row.status);
    changed.push('status');
  }
  if (body.notes !== undefined) {
    patch.notes = str(body.notes, 5000);
    changed.push('notes');
  }
  let secretFields = [];
  if (body.secrets && typeof body.secrets === 'object') {
    // 2026-12-09: asked BEFORE comparing with the stored value. It used to answer 200 for a right guess and 403 for
    // a wrong one, so an edit-only key could test passwords and recovery data.
    if (SENSITIVE_SECRET_FIELDS.some((f) => body.secrets[f] !== undefined)) need(key, 'reveal');
    const old = readSecrets(row);
    const next = mergeSecrets(old, body.secrets);
    const fields = SECRET_FIELDS.filter((f) => body.secrets[f] !== undefined && JSON.stringify(old[f]) !== JSON.stringify(next[f]));
    if (fields.length) {
      secretFields = fields;
      patch.secrets = encrypt(next);
      Object.assign(patch, derivedFromSecrets(next));
      Object.assign(patch, cx.secretsChangedPatch(fields, key.id)); // password / 2FA / codes -> who + when
      changed.push(...fields.map((f) => `secrets.${f}`));
    }
  }
  const gmailChange = body.gmail_id !== undefined && (body.gmail_id || null) !== (row.gmail_id || null);
  // Validate a new Gmail before anything is written (team, status, not on another channel).
  const gmail =
    gmailChange && body.gmail_id
      ? await gmailForChannel(key, body.gmail_id, patch.team_id !== undefined ? patch.team_id : row.team_id, id)
      : null;
  if (!Object.keys(patch).length && !gmailChange)
    return json(ctx.res, 200, { channel: channelOut(row, await teamsById()), changed: [] });
  let updated = row;
  if (Object.keys(patch).length) {
    patch.updated_at = nowIso();
    if (secretFields.length) await archiveChannelSecrets(ctx, row, secretFields); // undo point (v1.3)
    [updated] = await db.update('cv_channels', { id }, patch);
    if (patch.team_id !== undefined) await moveLinkedGmail(id, patch.team_id); // same login, same team (2026-12-09)
  }
  if (gmailChange) {
    if (gmail) updated = (await linkGmail(ctx, gmail, updated)).channel;
    else {
      await unlinkGmail(row.gmail_id, id);
      [updated] = await db.update('cv_channels', { id }, { gmail_id: null, updated_at: nowIso() });
      await log(ctx, 'gmail_unlink', { channel: updated, detail: `gmail:${row.gmail_id}` });
    }
    changed.push('gmail_id');
  }
  // Vault edit on a channel linked to a pool Gmail: keep the Gmail blob (and its secured flags) in sync.
  if (secretFields.length && updated.gmail_id && !gmailChange)
    await syncGmailFromChannel(ctx, updated.gmail_id, id, readSecrets(updated), secretFields);
  await recomputeAlerts(updated);
  await log(ctx, 'edit', { channel: updated, detail: changed.join(',') });
  // Field names only, never values. (Old Gmail-pool secrets go to cv_gmail_history.)
  if (secretFields.length) await log(ctx, 'secrets_changed', { channel: updated, detail: secretFields.join(',') });
  return json(ctx.res, 200, { channel: channelOut(updated, await teamsById()), changed });
}

/* ---------- secrets undo (v1.3) ---------- */

async function routeSecretHistory(ctx, id) {
  adminOnly(ctx.key);
  const row = await channelInScope(ctx.key, id, 'id,team_id');
  return json(ctx.res, 200, { items: await channelSecretHistory(row.id) });
}

/** Put an earlier secrets blob back; the replaced one becomes a new history row, so a restore can be undone. */
async function routeSecretRestore(ctx, id, hid) {
  adminOnly(ctx.key);
  const row = await channelInScope(ctx.key, id);
  if (!validHistoryId(hid)) fail(404, 'not_found');
  const h = await db.one('cv_channel_secret_history', `select=*&id=eq.${enc(hid)}&channel_id=eq.${enc(row.id)}`);
  if (!h) fail(404, 'not_found');
  let target;
  try {
    target = h.old_secrets ? { ...emptySecrets(), ...decrypt(h.old_secrets) } : emptySecrets();
  } catch {
    fail(422, 'decrypt_failed');
  }
  let current = null;
  try {
    current = readSecrets(row);
  } catch {
    /* unreadable current vault: archive it as-is and restore every field */
  }
  const fields = current
    ? SECRET_FIELDS.filter((f) => JSON.stringify(current[f] ?? null) !== JSON.stringify(target[f] ?? null))
    : [...SECRET_FIELDS];
  const now = nowIso();
  // Mark first: archiving the current blob may trim this (oldest) row away.
  await db.update('cv_channel_secret_history', { id: h.id }, { restored_at: now, restored_by: ctx.key.id });
  let updated = row;
  if (fields.length) {
    await archiveChannelSecrets(ctx, row, fields);
    const patch = {
      secrets: h.old_secrets || encrypt(target),
      ...derivedFromSecrets(target),
      ...cx.secretsChangedPatch(fields, ctx.key.id, now),
      updated_at: now,
    };
    const [u] = await db.update('cv_channels', { id: row.id }, patch);
    updated = u || { ...row, ...patch };
    if (updated.gmail_id) {
      try {
        await syncGmailFromChannel(ctx, updated.gmail_id, row.id, target, fields);
      } catch (e) {
        console.error('[restore] gmail sync failed:', e.message);
      }
    }
  }
  await recomputeAlerts(updated);
  await log(ctx, 'secret_restore', { channel: updated, detail: `${fields.join(',') || 'no change'} (version ${h.id})` });
  return json(ctx.res, 200, { ok: true });
}

async function deleteChannelCascade(id) {
  await db.remove('cv_alerts', { channel_id: id });
  await db.remove('cv_stats', { channel_id: id });
  await db.remove('cv_channels', { id });
}

/** "Delete forever": admin-only, and only after the channel was archived (POST /channels/:id/archive). */
async function routeChannelDelete(ctx, id) {
  adminOnly(ctx.key);
  const row = await channelInScope(ctx.key, id, 'id,title,team_id,archived_at');
  if (!row.archived_at) fail(409, 'archive_first');
  await deleteChannelCascade(id);
  await log(ctx, 'delete', { channel: row });
  return json(ctx.res, 200, { ok: true });
}


/** askKeyBeforeReveal (a workspace's own setting): the body must carry proof that the person at the keyboard is
 *  the one who signed in. A session made with a raw access key: that key (`key`). A session of an e-mail account
 *  (lib/account.js; its cv_keys row has no raw key anybody could type): the account's password (`password`, or
 *  `key` from a page that has one box). A password can be guessed, a 24-character key cannot: every try is
 *  reserved in the key's password counter BEFORE the password is checked (lib/limits.js reservePasswordTry:
 *  atomic, 5 in 10 minutes and 20 a day for all "type your password again" checks of that key together), so a
 *  burst of parallel guesses gets no more tries than a slow one. A wrong try stays counted and is logged. */
export async function requireKeyIfAsked(ctx, body) {
  const settings = await getSettings();
  if (!settings.security.askKeyBeforeReveal) return;
  return requireProof(ctx, body);
}

/** The proof itself, whatever the setting says (requireKeyIfAsked; turning the setting off, routeSettingsPut). */
async function requireProof(ctx, body) {
  if (String(ctx.key.key_hash || '').startsWith('account:')) {
    const typed = typeof body.password === 'string' && body.password ? body.password : typeof body.key === 'string' ? body.key : '';
    if (!typed) fail(403, 'key_required', { ask: 'password' });
    const release = await reservePasswordTry(ctx.key.id); // LimitError 429 too_many_attempts; nothing is checked then
    if ((await verifyAccountPassword(ctx.key, typed.slice(0, 1000))) === true) return release();
    await log(ctx, 'reveal_denied', { detail: 'wrong password' });
    fail(403, 'key_required', { ask: 'password' });
  }
  const raw = String(body.key || '').trim();
  if (!raw || !safeEqual(hashKey(raw), ctx.key.key_hash)) fail(403, 'key_required');
}

/** M1: per-key burst limit on secret exposures (DB-based, so it holds across serverless instances).
 *  At the limit: one `reveal_burst` activity row per key per window; team keys get 429, admins are only logged.
 *  2026-12-09: `reserve` {action, opts} = the reveal's own activity row. It is written HERE, before the secret is
 *  released, and counted again: parallel requests all saw the same count and all passed. A failed insert refuses
 *  the reveal (503) instead of letting it through uncounted. Callers that pass it must not log the action again. */
export async function revealGuard(ctx, channel, reserve = null, now = Date.now()) {
  const since = new Date(now - REVEAL_WINDOW_MS).toISOString();
  const q = `key_id=eq.${enc(ctx.key.id)}&action=in.(${REVEAL_ACTIONS.join(',')})&at=gte.${enc(since)}`;
  const over = async (n) => {
    const flagged = await db.count('cv_activity', `key_id=eq.${enc(ctx.key.id)}&action=eq.reveal_burst&at=gte.${enc(since)}`);
    if (!flagged)
      await log(ctx, 'reveal_burst', {
        channel,
        detail: `danger: ${n} secret reveals in 10 min${isAdmin(ctx.key) ? ' (admin, not blocked)' : ', key blocked for now'}`,
      });
    if (!isAdmin(ctx.key)) fail(429, 'reveal_rate', { retryAfterSec: Math.ceil(REVEAL_WINDOW_MS / 1000) });
  };
  const n = await db.count('cv_activity', q);
  if (n >= REVEAL_LIMIT) await over(n);
  if (!reserve) return;
  try {
    await logStrict(ctx, reserve.action, reserve.opts);
  } catch (e) {
    console.error('[activity] reveal not logged, refused:', e.message);
    fail(503, 'try_again');
  }
  if (isAdmin(ctx.key) || n >= REVEAL_LIMIT) return;
  const n2 = await db.count('cv_activity', q);
  if (n2 > REVEAL_LIMIT) await over(n2);
}

async function routeReveal(ctx, id) {
  need(ctx.key, 'reveal');
  const row = await channelInScope(ctx.key, id);
  const body = await readBody(ctx.req, 4096);
  const field = body.field;
  if (!REVEAL_FIELDS.includes(field)) fail(400, 'invalid_field');
  await requireKeyIfAsked(ctx, body);
  const blob = readSecrets(row);
  await revealGuard(ctx, row, { action: `reveal_${field}`, opts: { channel: row } });
  const value = blob[field] ?? (field === 'backup_codes' || field === 'other' ? [] : '');
  await cx.touchAccess(ctx, row);
  return json(ctx.res, 200, { value });
}

async function routeTotp(ctx, id) {
  need(ctx.key, 'copy2fa');
  const row = await channelInScope(ctx.key, id);
  const body = await readBody(ctx.req, 4096);
  await requireKeyIfAsked(ctx, body);
  const blob = readSecrets(row);
  if (!blob.totp_secret) fail(404, 'no_2fa');
  let out;
  try {
    out = totp(blob.totp_secret);
  } catch {
    fail(422, 'bad_totp_secret');
  }
  const since = new Date(Date.now() - 5 * 60e3).toISOString();
  const recent = await db.count(
    'cv_activity',
    `action=eq.view_2fa&key_id=eq.${enc(ctx.key.id)}&channel_id=eq.${enc(id)}&at=gte.${enc(since)}`,
  );
  await revealGuard(ctx, row, recent ? null : { action: 'view_2fa', opts: { channel: row } }); // one row per 5 min
  await cx.touchAccess(ctx, row);
  return json(ctx.res, 200, out);
}

async function routeCopied(ctx, id) {
  const row = await channelInScope(ctx.key, id, 'id,title,team_id,last_access_at,last_access_by');
  const body = await readBody(ctx.req, 4096);
  const field = String(body.field || '');
  if (!/^[a-z0-9_]{1,30}$/.test(field)) fail(400, 'invalid_field');
  await log(ctx, `copy_${field}`, { channel: row });
  await cx.touchAccess(ctx, row);
  return json(ctx.res, 200, { ok: true });
}

async function routeBackupUsed(ctx, id) {
  need(ctx.key, 'edit');
  const row = await channelInScope(ctx.key, id);
  const body = await readBody(ctx.req, 4096);
  const blob = readSecrets(row);
  const i = Number(body.index);
  if (!Number.isInteger(i) || i < 0 || i >= blob.backup_codes.length) fail(400, 'invalid_index');
  blob.backup_codes[i].used = body.used === false ? false : true;
  const derived = derivedFromSecrets(blob);
  const [updated] = await db.update('cv_channels', { id }, { secrets: encrypt(blob), backup_left: derived.backup_left, updated_at: nowIso() });
  await recomputeAlerts(updated);
  if (row.gmail_id) await syncGmailFromChannel(ctx, row.gmail_id, id, blob, ['backup_codes']);
  await log(ctx, 'backup_used', { channel: row, detail: `index ${i}` });
  return json(ctx.res, 200, { backup_left: derived.backup_left, backup_total: blob.backup_codes.length });
}

async function routeRefreshOne(ctx, id) {
  need(ctx.key, 'edit');
  const row = await channelInScope(ctx.key, id);
  await spend('ytFetchPerDay');
  let updated;
  try {
    // 2026-12-10: a channel in waste still refreshes by hand, but without the monetization check.
    updated = await refreshChannel(row, ctx, await getSettings(), row.wasted_at ? {} : { mon: true, nxFallback: true }); // 2026-12-10: + monetization check (NexLev when the watch pages are blind)
  } catch (e) {
    if (e instanceof HttpError || e instanceof LimitError) throw e;
    fail(422, clientError(e, 200, 'refresh_failed')); // never the database's own words (a TenantError is thrown on)
  }
  await log(ctx, 'refresh', { channel: updated });
  return json(ctx.res, 200, { channel: channelOut(updated, await teamsById()) });
}

async function routeBulk(ctx) {
  const { key } = ctx;
  const body = await readBody(ctx.req);
  const ids = Array.isArray(body.ids) ? [...new Set(body.ids.filter(isUuid))].slice(0, 500) : [];
  if (!ids.length) fail(400, 'no_ids');
  const patch = { updated_at: nowIso() };
  if (body.action === 'move') {
    adminOnly(key);
    patch.team_id = await validTeamId(body.team_id);
  } else if (body.action === 'status') {
    need(key, 'edit');
    patch.status = validStatus(body.status, null);
    if (!patch.status) fail(400, 'invalid_status');
  } else fail(400, 'invalid_action');
  const rows = await db.select('cv_channels', `select=id,team_id,title&id=in.(${ids.map(enc).join(',')})`);
  const oldTeam = new Map(rows.map((x) => [x.id, x.team_id]));
  const allowed = rows.filter((r) => canSee(key, r)).map((r) => r.id);
  let updated = [];
  if (allowed.length) updated = await db.update('cv_channels', `id=in.(${allowed.map(enc).join(',')})`, patch);
  if (body.action === 'move')
    await moveLinkedGmail(updated.filter((u) => (oldTeam.get(u.id) || null) !== (patch.team_id || null)).map((u) => u.id), patch.team_id);
  const settings = await getSettings();
  for (const u of updated) await recomputeAlerts(u, settings.alerts);
  await log(ctx, `bulk_${body.action}`, {
    detail: `${updated.length} channels -> ${body.action === 'move' ? patch.team_id || 'no team' : patch.status}`,
  });
  return json(ctx.res, 200, { updated: updated.length, skipped: ids.length - updated.length });
}

async function routeAlerts(ctx, params) {
  const kind = params.get('kind');
  const extra = kind && /^[a-z_]{1,30}$/.test(kind) ? `&kind=eq.${kind}` : '';
  const [all, open] = await Promise.all([gmailAlerts(ctx.key), scopedOpenAlerts(ctx.key, extra)]);
  const gAlerts = extra ? all.filter((a) => a.kind === kind) : all;
  const alerts = sortAlerts([...open, ...gAlerts]);
  const counts = {};
  for (const a of alerts) counts[a.kind] = (counts[a.kind] || 0) + 1;
  return json(ctx.res, 200, { alerts, counts });
}

/** Channels the auto check newly monetized that this key has not been shown yet (confetti on app start). */
async function routeCelebrate(ctx) {
  const scope = scopeFilter(ctx.key);
  const since = enc(new Date(Date.now() - mz.CELEBRATE_DAYS * DAY).toISOString());
  const [channels, teams] = await Promise.all([
    db.select(
      'cv_channels',
      `select=id,title,avatar,team_id,subs,status,archived_at,mon_auto_at${scope ? `&${scope}` : ''}&${cx.LIVE_FILTER}&mon_auto_at=gte.${since}&order=mon_auto_at.desc&limit=200`,
    ),
    teamsById(),
  ]);
  return json(ctx.res, 200, { channels: await mz.celebrateList(ctx.key, channels, teams) });
}

async function routeCelebrateSeen(ctx) {
  const body = await readBody(ctx.req);
  const ids = Array.isArray(body.ids) ? [...new Set(body.ids.filter(isUuid))].slice(0, 50) : [];
  if (!ids.length) return json(ctx.res, 200, { ok: true, seen: 0 });
  const rows = await db.select('cv_channels', `select=id,team_id&id=in.(${ids.map(enc).join(',')})`);
  const mine = rows.filter((c) => canSee(ctx.key, c)).map((c) => c.id); // never another team's channel
  return json(ctx.res, 200, { ok: true, seen: await mz.celebrateSeen(ctx.key, mine) });
}

async function routeAlertHandle(ctx, id) {
  need(ctx.key, 'edit');
  if (!isUuid(id)) fail(404, 'not_found');
  const a = await db.one('cv_alerts', `select=*&id=eq.${enc(id)}`);
  if (!a) fail(404, 'not_found');
  const ch = await channelInScope(ctx.key, a.channel_id, 'id,title,team_id');
  const [updated] = await db.update('cv_alerts', { id }, { handled_at: nowIso() });
  await log(ctx, 'alert_handle', { channel: ch, detail: a.kind });
  return json(ctx.res, 200, { alert: updated });
}

async function routeInsights(ctx) {
  const { key } = ctx;
  const now = new Date();
  const months = [];
  for (let i = 5; i >= 0; i--) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1));
    months.push(d.toISOString().slice(0, 7));
  }
  const prevMonthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 6, 1)).toISOString().slice(0, 10);
  const [channels, stats, teams] = await Promise.all([scopedChannels(key), scopedStats(key, prevMonthStart), teamsById()]);
  const teamOf = new Map(channels.map((c) => [c.id, c.team_id || null]));
  const series = new Map(); // team_id -> values[]
  for (const [cid, rows] of stats) {
    if (!teamOf.has(cid)) continue;
    const lastByMonth = new Map();
    const firstByMonth = new Map();
    for (const r of rows) {
      if (r.views == null) continue;
      const m = r.day.slice(0, 7);
      if (!firstByMonth.has(m)) firstByMonth.set(m, r.views);
      lastByMonth.set(m, r.views);
    }
    const allMonths = [...lastByMonth.keys()].sort();
    const tid = teamOf.get(cid);
    if (!series.has(tid)) series.set(tid, months.map(() => 0));
    const vals = series.get(tid);
    months.forEach((m, i) => {
      if (!lastByMonth.has(m)) return;
      const prev = allMonths.filter((x) => x < m).pop();
      const base = prev ? lastByMonth.get(prev) : firstByMonth.get(m);
      vals[i] += Math.max(0, lastByMonth.get(m) - base);
    });
  }
  const teamIds = isAdmin(key) ? [...teams.keys()] : key.team_id ? [key.team_id] : [];
  const viewsByTeam = teamIds.map((id) => ({
    team_id: id,
    name: teams.get(id)?.name || '',
    color: teams.get(id)?.color || null,
    values: series.get(id) || months.map(() => 0),
  }));
  if (isAdmin(key) && series.has(null)) viewsByTeam.push({ team_id: null, name: 'No team', color: null, values: series.get(null) });

  const statusCounts = Object.fromEntries(STATUSES.map((s) => [s, 0]));
  const niches = new Map();
  const growths = [];
  const withV28 = channels.map((c) => {
    statusCounts[c.status] = (statusCounts[c.status] || 0) + 1;
    const n = c.niche || 'Unsorted';
    niches.set(n, (niches.get(n) || 0) + 1);
    const rows = stats.get(c.id) || [];
    if (rows.length > 1) growths.push(growthPct(rows, 'subs', 28, c.subs));
    return {
      id: c.id,
      title: c.title,
      handle: c.handle,
      avatar: c.avatar,
      team_id: c.team_id,
      team_name: teams.get(c.team_id)?.name || null,
      subs: c.subs,
      views28: deltaOver(rows, 'views', 28, c.views),
    };
  });
  return json(ctx.res, 200, {
    months,
    viewsByTeam,
    statusCounts,
    top5: withV28.sort((a, b) => b.views28 - a.views28).slice(0, 5),
    nicheMix: [...niches.entries()].map(([niche, count]) => ({ niche, count })).sort((a, b) => b.count - a.count),
    avgSubsGrowthPct: growths.length ? Math.round((growths.reduce((a, b) => a + b, 0) / growths.length) * 100) / 100 : 0,
    growthWindowDays: 28,
  });
}

async function routeTeams(ctx) {
  adminOnly(ctx.key);
  const [teams, keys, channels] = await Promise.all([
    db.select('cv_teams', 'select=*&order=name.asc'),
    db.select('cv_keys', 'select=id,team_id,revoked_at,expires_at,role'),
    // 2026-12-09: archived channels were counted here only (169 channels shown, 148 live).
    db.selectAll('cv_channels', `select=id,team_id,subs,views,status&${cx.archivedFilter(false)}`),
  ]);
  const out = teams.map((t) => {
    const ch = channels.filter((c) => c.team_id === t.id);
    return {
      ...t,
      keys: keys.filter((k) => k.team_id === t.id && keyStatus(k) === 'active').length,
      channels: ch.length,
      monetized: ch.filter((c) => c.status === 'monetized').length,
      subs: ch.reduce((a, c) => a + Number(c.subs || 0), 0),
      views: ch.reduce((a, c) => a + Number(c.views || 0), 0),
    };
  });
  return json(ctx.res, 200, { teams: out, unassigned: channels.filter((c) => !c.team_id).length });
}

const HEX = /^#[0-9a-fA-F]{6}$/;

async function routeTeamCreate(ctx) {
  adminOnly(ctx.key);
  const body = await readBody(ctx.req, 8192);
  const name = str(body.name, 60);
  if (!name) fail(400, 'name_required');
  const row = { name, lead: str(body.lead, 80) || null };
  if (body.color) {
    if (!HEX.test(body.color)) fail(400, 'invalid_color');
    row.color = body.color;
  }
  await assertBelow('teams', await db.count('cv_teams'));
  let created;
  try {
    [created] = await db.insert('cv_teams', row);
  } catch (e) {
    if (e instanceof DbError && e.code === '23505') fail(409, 'team_exists');
    throw e;
  }
  await log(ctx, 'team_create', { detail: name });
  return json(ctx.res, 201, { team: created });
}

async function routeTeamPatch(ctx, id) {
  adminOnly(ctx.key);
  if (!isUuid(id)) fail(404, 'not_found');
  const body = await readBody(ctx.req, 8192);
  const patch = {};
  if (body.name !== undefined) {
    patch.name = str(body.name, 60);
    if (!patch.name) fail(400, 'name_required');
  }
  if (body.color !== undefined) {
    if (!HEX.test(body.color)) fail(400, 'invalid_color');
    patch.color = body.color;
  }
  if (body.lead !== undefined) patch.lead = str(body.lead, 80) || null;
  if (!Object.keys(patch).length) fail(400, 'nothing_to_change');
  let updated;
  try {
    [updated] = await db.update('cv_teams', { id }, patch);
  } catch (e) {
    if (e instanceof DbError && e.code === '23505') fail(409, 'team_exists');
    throw e;
  }
  if (!updated) fail(404, 'not_found');
  await log(ctx, 'team_edit', { detail: `${updated.name}: ${Object.keys(patch).join(',')}` });
  return json(ctx.res, 200, { team: updated });
}

async function routeTeamDelete(ctx, id) {
  adminOnly(ctx.key);
  if (!isUuid(id)) fail(404, 'not_found');
  const team = await db.one('cv_teams', `select=*&id=eq.${enc(id)}`);
  if (!team) fail(404, 'not_found');
  const n = await db.count('cv_channels', `team_id=eq.${enc(id)}`);
  if (n > 0) fail(409, 'team_has_channels', { channels: n });
  // A team key must have a team (DB check), so the team's member keys are deleted with it.
  // Their activity rows keep key_name (key_id becomes NULL via ON DELETE SET NULL).
  const keys = await db.select('cv_keys', `select=id,name&team_id=eq.${enc(id)}`);
  if (keys.length) {
    await db.remove('cv_keys', `team_id=eq.${enc(id)}`);
  }
  keys.forEach((k) => invalidateKey(k.id));
  // Unused Gmails of this team go back to the pool (used ones keep team_id = NULL via the FK).
  await db.update('cv_gmails', `team_id=eq.${enc(id)}&status=eq.assigned&channel_id=is.null`, {
    status: 'free',
    team_id: null,
    assigned_at: null,
    updated_at: nowIso(),
  });
  await db.remove('cv_teams', { id });
  await log(ctx, 'team_delete', { detail: `${team.name}${keys.length ? ` (+${keys.length} keys deleted)` : ''}` });
  return json(ctx.res, 200, { ok: true, deletedKeys: keys.length });
}

async function routeKeys(ctx) {
  adminOnly(ctx.key);
  const [rows, teams] = await Promise.all([db.select('cv_keys', 'select=*&order=created_at.desc'), teamsById()]);
  return json(ctx.res, 200, { keys: rows.map((r) => keyOut(r, teams)), current: ctx.key.id });
}

async function routeKeyCreate(ctx) {
  adminOnly(ctx.key);
  const body = await readBody(ctx.req, 8192);
  const name = str(body.name, 60);
  if (!name) fail(400, 'name_required');
  const role = body.role === 'admin' ? 'admin' : body.role === 'team' ? 'team' : null;
  if (!role) fail(400, 'invalid_role');
  const team_id = role === 'team' ? await validTeamId(body.team_id) : null;
  if (role === 'team' && !team_id) fail(400, 'team_required');
  let expires_at = null;
  const days = Number(body.expiresDays);
  if (body.expiresDays != null && body.expiresDays !== '' && days !== 0) {
    if (!Number.isFinite(days) || days < 0 || days > 3650) fail(400, 'invalid_expiry');
    expires_at = new Date(Date.now() + days * DAY).toISOString();
  }
  // Per workspace (lib/limits.js): keys that can still be used or re-used (not revoked). An expired key counts.
  await assertBelow('keys', await db.count('cv_keys', 'revoked_at=is.null'));
  const raw = newRawKey(role);
  const [row] = await db.insert('cv_keys', {
    name,
    role,
    team_id,
    key_hash: hashKey(raw),
    key_last4: raw.slice(-4),
    perms: cleanPerms(body.perms, role),
    expires_at,
  });
  await log(ctx, 'key_create', { detail: `${name} (${role})` });
  return json(ctx.res, 201, { key: raw, row: keyOut(row, await teamsById()) });
}

async function routeKeyRevoke(ctx, id) {
  adminOnly(ctx.key);
  if (!isUuid(id)) fail(404, 'not_found');
  if (id === ctx.key.id) fail(400, 'cannot_revoke_own_key');
  const row = await db.one('cv_keys', `select=*&id=eq.${enc(id)}`);
  if (!row) fail(404, 'not_found');
  // The owner's key (cv_orgs.owner_key_id, lib/owner.js) is revoked by nobody: 403 owner_only. Ownership is
  // never inherited, so a co-admin gains nothing by trying, and the owner first hands the workspace over.
  await ownerGuard(ctx.key, id, { ends: true });
  const [updated] = row.revoked_at ? [row] : await db.update('cv_keys', { id }, { revoked_at: nowIso() });
  invalidateKey(id);
  await revokeKeySessions(id);
  await log(ctx, 'key_revoke', { detail: row.name });
  return json(ctx.res, 200, { row: keyOut(updated, await teamsById()) });
}

// 2026-12-09: the Activity chips as server-side sets, so a lone Reveals/Copies/Deletes chip pages through the right rows
// (the old action prefix missed 2FA views and Gmail-pool rows).
const ACTIVITY_GROUPS = {
  reveals: 'or=(action.like.reveal_*,action.like.gmail_reveal_*,action.eq.view_2fa,action.eq.view_gmail_2fa)',
  copies: 'or=(action.like.copy_*,action.like.gmail_copy_*)',
  deletes: 'action=like.*delete*',
};
export function activityGroupFilter(group) {
  return Object.prototype.hasOwnProperty.call(ACTIVITY_GROUPS, group) ? ACTIVITY_GROUPS[group] : null;
}

async function routeActivity(ctx, params) {
  adminOnly(ctx.key);
  const f = ['select=*'];
  const team = params.get('team');
  if (team) {
    if (!isUuid(team)) fail(400, 'invalid_team');
    f.push(`team_id=eq.${enc(team)}`);
  }
  const channel = params.get('channel');
  if (channel) {
    if (!isUuid(channel)) fail(400, 'invalid_channel');
    f.push(`channel_id=eq.${enc(channel)}`);
  }
  const action = params.get('action');
  if (action) {
    if (!/^[a-z0-9_]{1,40}$/.test(action)) fail(400, 'invalid_action');
    f.push(`or=(action.eq.${action},action.like.${action}_*)`);
  }
  const group = params.get('group');
  if (group) {
    const gf = activityGroupFilter(group);
    if (!gf) fail(400, 'invalid_group');
    if (!action) f.push(gf);
  }
  const before = params.get('before');
  if (before) {
    if (Number.isNaN(Date.parse(before))) fail(400, 'invalid_before');
    f.push(`at=lt.${enc(new Date(before).toISOString())}`);
  }
  const limit = Math.min(200, Math.max(1, Number(params.get('limit')) || 50));
  f.push('order=at.desc', `limit=${limit}`);
  const dayStart = `${dayStr()}T00:00:00Z`;
  const [rawItems, revealsToday, blockedToday, keys, teams] = await Promise.all([
    db.select('cv_activity', f.join('&')),
    db.count('cv_activity', `${ACTIVITY_GROUPS.reveals}&at=gte.${enc(dayStart)}`),   // same definition as the Reveals chip
    db.count('cv_activity', `action=in.(login_failed,login_blocked)&at=gte.${enc(dayStart)}`),
    db.select('cv_keys', 'select=id,revoked_at,expires_at'),
    teamsById(),
  ]);
  const items = rawItems.map((it) => ({ ...it, team_name: (it.team_id && teams.get(it.team_id)?.name) || null }));
  return json(ctx.res, 200, {
    items,
    next: items.length === limit ? items[items.length - 1].at : null,
    summary: { revealsToday, activeKeys: keys.filter((k) => keyStatus(k) === 'active').length, blockedToday },
  });
}

/** Normalised identity keys of a channel URL for duplicate detection. */
export function urlKeys(url, handle, ytId) {
  const out = [];
  if (ytId) out.push(`c:${ytId}`);
  if (handle) out.push(`h:${String(handle).toLowerCase()}`);
  const u = yt.normalizeYouTubeUrl(url);
  if (u) {
    const parts = u.pathname.split('/').filter(Boolean);
    if (parts[0]?.startsWith('@')) out.push(`h:${safeDecode(parts[0]).toLowerCase()}`);
    else if (parts[0] === 'channel' && parts[1]) out.push(`c:${parts[1]}`);
    else if (parts.length) out.push(`p:${parts.slice(0, 2).join('/').toLowerCase()}`);
  }
  return out;
}

async function routeImport(ctx) {
  adminOnly(ctx.key);
  const body = await readBody(ctx.req);
  const rows = Array.isArray(body.rows) ? body.rows : null;
  if (!rows) fail(400, 'rows_required');
  if (rows.length > 300) fail(400, 'too_many_rows', { max: 300 });
  const skipDuplicates = body.skipDuplicates !== false;
  const mode = body.mode === 'update' ? 'update' : 'skip'; // update = merge non-empty fields into existing channels

  const existing = await db.selectAll('cv_channels', 'select=id,url,handle,yt_id');
  const seen = new Set(existing.flatMap((c) => urlKeys(c.url, c.handle, c.yt_id)));
  const existingByKey = new Map(existing.flatMap((c) => urlKeys(c.url, c.handle, c.yt_id).map((k) => [k, c.id])));
  const teams = await db.select('cv_teams', 'select=id,name');
  const teamByName = new Map(teams.map((t) => [t.name.toLowerCase(), t.id]));

  const errors = [];
  let skipped = 0;
  let updated = 0;
  const toInsert = [];
  const toUpdate = []; // mode=update: rows for channels that exist; applied after the limits were checked
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i] || {};
    try {
      const u = yt.normalizeYouTubeUrl(r.url);
      if (!u) throw new Error('invalid YouTube url');
      const keys = urlKeys(u.toString());
      if (keys.some((k) => seen.has(k))) {
        const exId = mode === 'update' ? keys.map((k) => existingByKey.get(k)).find(Boolean) : null;
        if (exId) {
          toUpdate.push({ row: i, exId, r });
          continue;
        }
        if (skipDuplicates) {
          skipped++;
          continue;
        }
        throw new Error('duplicate channel');
      }
      const status = r.status ? String(r.status).toLowerCase().trim() : 'active';
      if (!STATUSES.includes(status)) throw new Error('invalid status');
      let blob;
      try {
        blob = mergeSecrets(emptySecrets(), {
          gmail: r.gmail,
          password: r.password,
          recovery_email: r.recovery_email,
          recovery_phone: r.recovery_phone,
          totp_secret: r.totp_secret,
          backup_codes: r.backup_codes,
        });
      } catch (e) {
        throw new Error(clientError(e));
      }
      // A team that does not exist yet is only NAMED here. It is created after the limits were checked (below),
      // so an import that does not fit writes nothing at all.
      let team_id = null;
      const tname = str(r.team, 60);
      if (tname) team_id = teamByName.get(tname.toLowerCase()) || null;
      const newTeam = tname && !team_id ? tname : null;
      const handle = u.pathname.split('/').filter(Boolean)[0]?.startsWith('@') ? safeDecode(u.pathname.split('/').filter(Boolean)[0]) : null;
      keys.forEach((k) => seen.add(k));
      toInsert.push({
        row: i,
        newTeam,
        data: {
          team_id,
          url: u.toString(),
          handle,
          title: '',
          niche: str(r.niche, 80) || null,
          status,
          notes: str(r.notes, 5000),
          secrets: encrypt(blob),
          ...derivedFromSecrets(blob),
          secrets_changed_at: blob.password ? nowIso() : null,
          secrets_changed_by: blob.password ? ctx.key.id : null,
          created_by: ctx.key.id,
        },
      });
    } catch (e) {
      errors.push({ row: i, error: clientError(e) });
    }
  }
  // Per workspace (lib/limits.js): the new channels and EVERY team this import would make (for a new channel or
  // for an "update existing" row) must fit, or nothing is written. Nothing above this line wrote anything.
  const newTeams = new Map(); // lower-case name -> name as first typed
  for (const c of toInsert) if (c.newTeam && !newTeams.has(c.newTeam.toLowerCase())) newTeams.set(c.newTeam.toLowerCase(), c.newTeam);
  const wanted = new Set(newTeams.keys());
  for (const u of toUpdate) {
    const lc = str(u.r.team, 60).toLowerCase();
    if (lc && !teamByName.has(lc)) wanted.add(lc);
  }
  if (toInsert.length) await assertBelow('channels', existing.length + toInsert.length - 1);
  if (wanted.size) await assertBelow('teams', teamByName.size + wanted.size - 1);
  // The limits hold: now the rows for existing channels (each may make its team) ...
  for (const u of toUpdate) {
    try {
      const teamId = await cx.importTeamId(ctx, u.r.team, teamByName);
      if (await cx.importUpdateRow(ctx, u.exId, u.r, teamId)) updated++;
      else skipped++;
    } catch (e) {
      if (e instanceof TenantError) throw e;
      errors.push({ row: u.row, error: clientError(e) });
    }
  }
  errors.sort((a, b) => a.row - b.row);
  // ... then the teams of the new channels, then the channels.
  const missing = [...newTeams.keys()].filter((lc) => !teamByName.has(lc)); // an "update existing" row may have made one already
  for (const lc of missing) {
    try {
      const [t] = await db.insert('cv_teams', { name: newTeams.get(lc) });
      teamByName.set(lc, t.id);
      await log(ctx, 'team_create', { detail: `${newTeams.get(lc)} (import)` });
    } catch (e) {
      console.error('[import] team not created:', e.message);
    }
  }
  for (let i = toInsert.length - 1; i >= 0; i--) {
    const c = toInsert[i];
    if (!c.newTeam) continue;
    const id = teamByName.get(c.newTeam.toLowerCase());
    if (id) c.data.team_id = id;
    else {
      errors.push({ row: c.row, error: 'team could not be created' }); // the channel is not imported without its team
      toInsert.splice(i, 1);
    }
  }
  let created = 0;
  const createdRows = [];
  for (let i = 0; i < toInsert.length; i += 100) {
    const chunk = toInsert.slice(i, i + 100);
    try {
      const out = await db.insert('cv_channels', chunk.map((c) => c.data));
      created += chunk.length;
      createdRows.push(...out);
    } catch {
      // Fall back to one-by-one so a single bad row doesn't sink the chunk.
      for (const c of chunk) {
        try {
          createdRows.push(...(await db.insert('cv_channels', c.data)));
          created++;
        } catch (e) {
          errors.push({ row: c.row, error: clientError(e) });
        }
      }
    }
  }
  await log(ctx, 'import', { detail: `${created} created, ${updated} updated, ${skipped} skipped, ${errors.length} errors` });
  return json(ctx.res, 200, { created, updated, skipped, errors });
}

function clampNum(v, min, max, name) {
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max) fail(400, `invalid_${name}`);
  return n;
}

/** 2026-12-09: "Changes save at once" was not true for alerts; they kept the old rules until the next refresh.
 *  DB only (no YouTube calls), 10 channels at a time, awaited because a serverless function freezes after the response.
 *  Full rows on purpose: recomputeAlerts reads the secrets blob for backup_low. Never fails the save; what does not
 *  fit in the time budget heals at the next refresh. */
export async function reapplyAlertSettings(alerts, budgetMs = 8000) {
  const t0 = Date.now();
  let done = 0;
  try {
    const rows = await db.selectAll('cv_channels', `select=*&${cx.LIVE_FILTER}&order=id.asc`);
    for (let i = 0; i < rows.length && Date.now() - t0 < budgetMs; i += 10) {
      const part = rows.slice(i, i + 10);
      await Promise.all(part.map((row) => recomputeAlerts(row, alerts).catch(() => null)));
      done += part.length;
    }
  } catch {
    /* the next refresh applies the new rules */
  }
  return done;
}

/**
 * Which security settings a change makes WEAKER (old -> new), as short texts for the activity log; [] = none.
 *   askKeyBeforeReveal  on -> off
 *   autoLockMin         a number -> 0 (off), or a longer time
 *   maxWrongTries       more tries
 * Making a setting stricter, or sending the value it already has, is not in the list. clipboardClearSec is not a
 * gate (it tidies the clipboard of the device that copied) and is not in it either.
 */
export function weakerSecurity(cur, next) {
  const out = [];
  const looser = (a, b) => a !== b && a !== 0 && (b === 0 || b > a); // 0 = off: nothing is looser than off
  if (cur.askKeyBeforeReveal === true && next.askKeyBeforeReveal !== true) out.push('askKeyBeforeReveal on -> off');
  if (looser(Number(cur.autoLockMin) || 0, Number(next.autoLockMin) || 0)) out.push(`autoLockMin ${cur.autoLockMin} -> ${next.autoLockMin}`);
  if (Number(next.maxWrongTries) > Number(cur.maxWrongTries)) out.push(`maxWrongTries ${cur.maxWrongTries} -> ${next.maxWrongTries}`);
  return out;
}

async function routeSettingsPut(ctx) {
  adminOnly(ctx.key);
  const body = await readBody(ctx.req, 8192);
  const cur = await getSettings();
  const changed = [];
  let alertsNow = null;
  if (body.security && typeof body.security === 'object') {
    const s = { ...cur.security };
    const b = body.security;
    // 0 = idle auto-lock off.
    if (b.autoLockMin !== undefined) s.autoLockMin = Number(b.autoLockMin) === 0 ? 0 : clampNum(b.autoLockMin, 1, 1440, 'autoLockMin');
    if (b.clipboardClearSec !== undefined) s.clipboardClearSec = clampNum(b.clipboardClearSec, 0, 600, 'clipboardClearSec');
    if (b.maxWrongTries !== undefined) s.maxWrongTries = Math.round(clampNum(b.maxWrongTries, 1, 50, 'maxWrongTries'));
    if (b.askKeyBeforeReveal !== undefined) s.askKeyBeforeReveal = b.askKeyBeforeReveal === true;
    // A change that WEAKENS protection is exactly what somebody at an unlocked browser, or holding a stolen
    // session cookie, would do first. It needs the account password in this same request (body.password; the
    // atomic password counter of lib/limits.js: 403 password_login_required for a session made with an access
    // key, 400 password_required, 403 wrong_password, 429 too_many_attempts), switching askKeyBeforeReveal off
    // is for the workspace's owner alone (403 owner_only), and the change is written to the activity log
    // BEFORE it takes effect (no row, no change).
    const weaker = weakerSecurity(cur.security, s);
    if (weaker.length) {
      if (cur.security.askKeyBeforeReveal === true && s.askKeyBeforeReveal !== true && !(await isOwner(ctx.key))) fail(403, 'owner_only');
      await confirmPassword(ctx, body);
      await logStrict(ctx, 'security_weakened', { detail: weaker.join('; ') });
    }
    await db.insert('cv_settings', { k: 'security', v: s }, { upsert: true, onConflict: 'k', returning: false });
    changed.push('security');
  }
  if (body.alerts && typeof body.alerts === 'object') {
    const s = { ...cur.alerts };
    const b = body.alerts;
    if (b.noUploadDays !== undefined) s.noUploadDays = clampNum(b.noUploadDays, 1, 365, 'noUploadDays');
    if (b.subDropPct !== undefined) s.subDropPct = clampNum(b.subDropPct, 0, 100, 'subDropPct');
    if (b.twoFaOff !== undefined) s.twoFaOff = b.twoFaOff === true;
    if (b.strike !== undefined) s.strike = b.strike === true;
    if (b.demonetized !== undefined) s.demonetized = b.demonetized === true;
    await db.insert('cv_settings', { k: 'alerts', v: s }, { upsert: true, onConflict: 'k', returning: false });
    changed.push('alerts');
    if (JSON.stringify(s) !== JSON.stringify(cur.alerts)) alertsNow = s;
  }
  if (body.gmailRules && typeof body.gmailRules === 'object') {
    let s;
    try {
      s = cleanGmailRules(cur.gmailRules, body.gmailRules);
    } catch (e) {
      fail(400, e.message);
    }
    await db.insert('cv_settings', { k: 'gmailRules', v: s }, { upsert: true, onConflict: 'k', returning: false });
    changed.push('gmailRules');
  }
  if (!changed.length) fail(400, 'nothing_to_change');
  invalidateSettings();
  await log(ctx, 'settings_change', { detail: changed.join(',') });
  if (alertsNow) await reapplyAlertSettings(alertsNow);
  return json(ctx.res, 200, await getSettings());
}

/**
 * The two older downloads (POST /api/export, POST /api/admin/backup; secrets stay encrypted in both) stand under
 * the same rule as POST /api/workspace/export (lib/lifecycle.js): an admin who types the account password again
 * in the body ({ password }), and ONE counter of 3 downloads a day for all three routes together, taken before
 * anything is read. A GET cannot carry a password (it must never travel in an address): it is answered
 * 400 password_required and reads nothing.
 */
async function exportGate(ctx) {
  adminOnly(ctx.key);
  const body = ctx.method === 'POST' ? await ctx.readJson(4096) : {};
  await confirmPassword(ctx, body);
  await spendFixed('exports', EXPORTS_PER_DAY); // LimitError 429 { error: 'limit_reached', limit: 'exports', max: 3 }
}

async function routeExport(ctx) {
  await exportGate(ctx);
  const [teams, channels, keys, settings] = await Promise.all([
    db.selectAll('cv_teams', 'select=*&order=created_at.asc'),
    db.selectAll('cv_channels', 'select=*&order=created_at.asc'), // secrets stay ENCRYPTED
    db.selectAll(
      'cv_keys',
      'select=id,name,role,team_id,key_last4,perms,expires_at,revoked_at,created_at,last_used_at,last_used_ip,last_used_city&order=created_at.asc',
    ),
    db.select('cv_settings', 'select=*'),
  ]);
  await log(ctx, 'export', { detail: `${channels.length} channels, ${teams.length} teams, ${keys.length} keys` });
  const date = dayStr();
  const body = JSON.stringify(
    { app: BRAND.slug, version: 1, exported_at: nowIso(), cv_teams: teams, cv_channels: channels, cv_keys: keys, cv_settings: settings },
    null,
    2,
  );
  ctx.res.writeHead(200, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Disposition': `attachment; filename="${brandFileSlug()}-export-${date}.json"`,
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  return ctx.res.end(body);
}

/** POST /api/admin/backup { password }: every table of the workspace except the ones lib/backup.js leaves out,
 *  secrets still encrypted. Gzipped when the client allows. Gate: exportGate above. */
async function routeAdminBackup(ctx) {
  await exportGate(ctx);
  const dump = await dumpTables(db);
  const total = Object.values(dump.counts).reduce((a, b) => a + b, 0);
  await log(ctx, 'backup_export', {
    detail: `${Object.keys(dump.counts).length} tables, ${total} rows${dump.errors ? `; failed: ${Object.keys(dump.errors).join(',')}` : ''}`,
  });
  let body = Buffer.from(JSON.stringify(dump));
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Disposition': `attachment; filename="${brandFileSlug()}-backup-${dayStr()}.json"`,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  };
  // Serverless responses are size-capped; JSON shrinks ~10x and the browser un-gzips transparently.
  if (/\bgzip\b/.test(String(ctx.req.headers['accept-encoding'] || ''))) {
    body = zlib.gzipSync(body);
    headers['Content-Encoding'] = 'gzip';
    headers.Vary = 'Accept-Encoding';
  }
  headers['Content-Length'] = body.length;
  ctx.res.writeHead(200, headers);
  return ctx.res.end(body);
}

/* ---------- crons ---------- */

/** Who may call a cron route: only the scheduler (CRON_SECRET bearer). A cron works on EVERY workspace, so a
 *  signed-in admin of one workspace cannot start it (their own button is POST /api/refresh-batch). */
function cronAuth(ctx) {
  const auth = String(ctx.req.headers.authorization || '');
  const secret = process.env.CRON_SECRET || '';
  const viaSecret = Boolean(secret) && auth.startsWith('Bearer ') && safeEqual(auth.slice(7).trim(), secret);
  if (!viaSecret) fail(401, 'unauthorized');
  ctx.actor = 'cron';
}

const cronBudget = () => Number(process.env.CRON_BUDGET_MS) || 260000;
/** A workspace whose share of the run is smaller than this is left for the next run. */
export const CRON_MIN_ORG_MS = 1000;
/** How long past its share a workspace's job may run before the cron moves on without it. */
export const CRON_GRACE_MS = 5000;
/** Greedy crons: time kept back per workspace still waiting, so each can at least look whether it has work. */
export const CRON_QUICK_MS = 1500;

/** Which workspace a cron run starts with (index into the list of `n` active workspaces). It moves by one every
 *  hour of the day, by one more for the second half of an hour (two runs in one hour, 21:00 and 21:30, start
 *  differently) and by one every day. The day is counted on its own, not as 24 hours: a job that runs once a day
 *  at a fixed hour then moves by exactly one workspace a day, whatever their number. (Counting hours alone it
 *  would move by 24 a day and, with 2, 3, 4, 6, 8, 12 or 24 workspaces, start with the same one for ever.) */
export function cronFirst(now, n) {
  if (!(n > 0)) return 0;
  const hourOfDay = Math.floor(now / 3600e3) % 24;
  const half = Math.floor(now / 1800e3) % 2;
  const day = Math.floor(now / 86400e3);
  return (hourOfDay + half + day) % n;
}

/**
 * Contract rule 4: system mode only lists the active workspaces; each workspace's work then runs inside
 * runAsOrg with its own share of the time (what is left / workspaces left, so unused time is passed on).
 * A throw or an overrun in one workspace is caught, logged and reported; the loop goes on. The start of the
 * list moves by one every hour (cronFirst), so no workspace is always last.
 * work(budgetMs, org) -> a small result object (it is returned to the scheduler, keep customer data out of it).
 * greedy: true = a job that cannot be cut into small pieces (one auto review takes minutes): a workspace gets ALL
 * the time that is left, less a small reserve so the ones after it can still say "nothing to do" or "no time".
 */
export async function eachOrg(label, totalMs, work, { now = Date.now(), graceMs = CRON_GRACE_MS, greedy = false } = {}) {
  const started = Date.now();
  const orgs = await activeOrgs();
  const first = cronFirst(now, orgs.length);
  const order = [...orgs.slice(first), ...orgs.slice(0, first)];
  const results = [];
  for (let i = 0; i < order.length; i++) {
    const org = order[i];
    const leftMs = totalMs - (Date.now() - started);
    const after = order.length - i - 1;
    const share = greedy ? Math.floor(leftMs - Math.min(leftMs * 0.2, after * CRON_QUICK_MS)) : Math.floor(leftMs / (order.length - i));
    if (share < CRON_MIN_ORG_MS) {
      results.push({ org: org.id, ok: false, skipped: true, error: 'no_time_left' });
      continue;
    }
    let timer;
    try {
      const late = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('time budget exceeded')), share + graceMs);
      });
      const job = runAsOrg(org.id, () => work(share, org));
      job.catch(() => {}); // a job that fails after the cron moved on must not become an unhandled rejection
      const result = await Promise.race([job, late]);
      results.push({ org: org.id, ok: true, ...(result && typeof result === 'object' ? result : {}) });
    } catch (e) {
      console.error(`[cron] ${label} failed for workspace ${org.id}:`, e?.message);
      results.push({ org: org.id, ok: false, error: e instanceof TenantError ? 'server_error' : clientError(e) });
    } finally {
      clearTimeout(timer);
    }
  }
  return {
    orgs: order.length,
    done: results.filter((r) => r.ok).length,
    failed: results.filter((r) => !r.ok).length,
    results,
    ms: Date.now() - started,
  };
}

/** Nightly numbers: every live channel of every active workspace (4 parallel workers per workspace).
 *  Two facts are about the DEPLOYMENT (our server's address at YouTube), not about a workspace, and live only in
 *  this one request: the canary answer (asked once, see refreshBatch) and "YouTube is rate-limiting us". After a
 *  workspace's batch stopped on 429s the workspaces after it are not sent to YouTube in this run: they would only
 *  deepen the block for everybody. They go first in a later run (cronFirst). */
async function routeCron(ctx) {
  cronAuth(ctx);
  const shared = { canary: null };
  let ytLimited = false;
  const out = await eachOrg('refresh', cronBudget(), async (budgetMs) => {
    if (ytLimited) {
      await log(ctx, 'cron_refresh', { detail: 'skipped: YouTube rate limit (429) on our server, next run' });
      return { refreshed: 0, failed: 0, dead: 0, skipped: 'youtube_rate_limit' };
    }
    const result = await refreshBatch(ctx, { limit: 400, gapMs: 800, concurrency: 4, budgetMs, shared });
    if (result.limited) ytLimited = true;
    await log(ctx, 'cron_refresh', { detail: `${result.refreshed} ok, ${result.failed} failed${result.dead ? `, ${result.dead} dead` : ''}${result.limited ? ', stopped early: YouTube rate limit (429)' : ''}${result.monChecked ? `, ${result.monChecked} monetization checks` : ''}${cronMonText(result)}` });
    const { items: _perChannel, ...summary } = result; // channel titles stay inside the workspace
    return summary;
  });
  return json(ctx.res, 200, out);
}

/** The monetization part of the cron's activity line when the ads flag was not readable (2026-12-10: NexLev). */
export function cronMonText(result) {
  if (!result?.monBlind) return '';
  const nx = result.nx;
  if (!nx) return ', monetization checks skipped: ads flag not readable from YouTube';
  const parts = [];
  if (nx.checked) parts.push(`${nx.checked} monetization check${nx.checked === 1 ? '' : 's'} (NexLev)`);
  if (nx.limit) parts.push('NexLev limit reached');
  if (nx.noAccount) parts.push('NexLev not connected: no monetization checks');
  if (nx.failed) parts.push('NexLev did not answer');
  return parts.length ? ', ' + parts.join(', ') : '';
}

/** Weekly (Sunday) competitor refresh + new Research briefs (lib/research.js), one workspace after another. */
async function routeCronResearch(ctx) {
  cronAuth(ctx);
  const out = await eachOrg('research', cronBudget(), async (budgetMs) => {
    const result = await weeklyRefresh({ budgetMs });
    await log(ctx, 'cron_research', { detail: `${result.refreshed} competitors ok, ${result.failed} failed${result.own ? `, own ${result.own.ok} ok, ${result.own.failed} failed` : ''}, ${result.briefs} briefs` });
    return { refreshed: result.refreshed, failed: result.failed, briefs: result.briefs, ...(result.own ? { own: result.own } : {}) };
  });
  return json(ctx.res, 200, out);
}

/** 2026-12-10: auto review, at most one watched channel per workspace per run, on that workspace's own Gemini keys
 *  (lib/review.js runAutoReview). vercel.json: 21:00 + 21:30 UTC. One review takes minutes, so the loop is greedy:
 *  a workspace with nothing due answers in two small queries and passes its time on; the first one with work gets
 *  what is left, the next ones say "no time left" and are first in a later run (cronFirst). */
async function routeCronReview(ctx) {
  cronAuth(ctx);
  const out = await eachOrg('review', cronBudget(), async (budgetMs) => {
    let result;
    try {
      result = await runAutoReview({ budgetMs });
    } catch (e) {
      console.error('[cron] review failed:', e.message);
      result = { state: 'error', detail: str(e.payload?.message || clientError(e), 200) };
    }
    await log(ctx, 'cron_review', { detail: result.detail || result.state });
    return { state: result.state }; // the detail names a channel: it stays in the workspace's own activity log
  }, { greedy: true });
  return json(ctx.res, 200, out);
}

/** 2026-12-10: daily read of the six official YouTube policy pages (lib/policy.js). vercel.json: 20:30 UTC.
 *  The pages are the same for every workspace: this cron is global (cv_policy_pages, no workspace, no activity
 *  row). There is no built-in AI key and a workspace's key is never used for a global job, so a
 *  change is stored with the old text and a summary made from the diff itself (lib/policy.js diffSummary).
 *  It also clears old sign-in attempts. */
async function routeCronPolicy(ctx) {
  cronAuth(ctx);
  // SYSTEM: the policy pages are global (public YouTube text, no customer data)
  const result = await runAsSystem(() => checkPolicies());
  await purgeLoginAttempts().catch((e) => console.error('[cron] login attempts not purged:', e?.message));
  console.log(`[cron] policy: ${result.checked} pages read${result.baseline ? `, ${result.baseline} first time` : ''}${result.changed ? `, changed: ${result.titles.join(', ')}` : ''}${result.failed ? `, ${result.failed} failed` : ''}`);
  return json(ctx.res, 200, result);
}

/** How long the daily clean-up may work on activity logs (the purges before it are single statements). */
export const HOUSEKEEPING_BUDGET_MS = 120000;

/**
 * Daily clean-up (vercel.json: 02:15 UTC). Global job, numbers and workspace ids only in the answer:
 *   - lib/lifecycle.js housekeeping(): workspaces their owners closed more than 7 days ago are erased for good
 *     (one delete on cv_orgs, everything of the workspace goes with it), old limit counters are dropped, and
 *     each active workspace's activity log is cut to that workspace's own retention (inside runAsOrg, one after
 *     another; a failure in one does not stop the others);
 *   - one-time links that ran out more than 30 days ago (lib/account.js purgeInvites);
 *   - sign-in attempts older than a day (lib/auth.js purgeLoginAttempts);
 *   - the assistant's messages past CHAT_LOG_DAYS (lib/assistant.js purgeChats);
 *   - each active workspace's repeating finance entries that came due are added (lib/finance.js generateRepeats,
 *     inside eachOrg / runAsOrg; a workspace that got no time is left for its next page view or the next run).
 * Every step reports for itself and none stops the next. The run writes one summary line to the server log
 * (numbers only); a workspace that is erased gets its own lines there (lib/lifecycle.js purgeDeleted).
 * When a step failed the run answers 500 with ok:false, so the scheduler shows it as failed.
 */
async function routeCronHousekeeping(ctx) {
  cronAuth(ctx);
  const started = Date.now();
  const out = await housekeeping({ budgetMs: Math.min(cronBudget(), HOUSEKEEPING_BUDGET_MS) });
  const step = async (label, fn) => {
    try {
      return { ok: true, removed: await fn() };
    } catch (e) {
      if (e instanceof TenantError) throw e;
      console.error(`[cron] housekeeping: ${label} not purged:`, e?.message);
      return { ok: false, error: 'failed' }; // the detail is in the server log, not in the answer
    }
  };
  const invites = await step('invites', () => purgeInvites());
  const logins = await step('login attempts', async () => (await purgeLoginAttempts()).length);
  const chats = await step('assistant chats', () => purgeChats()); // the assistant's messages: rows older than CHAT_LOG_DAYS
  // Finance repeats, one workspace after another, each inside its own context. Numbers only in the answer.
  let repeats;
  try {
    const left = Math.max(CRON_MIN_ORG_MS, Math.min(cronBudget(), HOUSEKEEPING_BUDGET_MS) - (Date.now() - started));
    const run = await eachOrg('finance repeats', left, async () => ({ created: (await generateRepeats()).created || 0 }));
    const skipped = run.results.filter((r) => r.skipped).length;
    repeats = { ok: run.failed === skipped, orgs: run.done, created: run.results.reduce((n, r) => n + (r.created || 0), 0), failed: run.failed - skipped, skipped };
  } catch (e) {
    if (e instanceof TenantError) throw e;
    console.error('[cron] housekeeping: finance repeats not run:', e?.message);
    repeats = { ok: false, error: 'failed' };
  }
  const purged = Array.isArray(out.purged?.purged) ? out.purged.purged : [];
  const failed = [out.purged, out.rate, invites, logins, chats, repeats].some((s) => !s?.ok) || Boolean(out.activity?.failed || out.activity?.error);
  console.log(`[cron] housekeeping: ${failed ? 'WITH ERRORS: ' : ''}${purged.length} workspaces erased, ${out.rate?.removed ?? '?'} counters, ${out.activity?.removed ?? '?'} activity rows in ${out.activity?.orgs ?? 0} workspaces${out.activity?.failed ? ` (${out.activity.failed} failed)` : ''}${out.activity?.skipped ? ` (${out.activity.skipped} left for the next run)` : ''}, ${invites.removed ?? '?'} old links, ${logins.removed ?? '?'} sign-in attempts${chats.removed ? `, ${chats.removed} assistant messages` : ''}${repeats.created ? `, ${repeats.created} repeating finance entries added` : ''}`);
  return json(ctx.res, failed ? 500 : 200, { ok: !failed, purged: out.purged, rate: out.rate, activity: out.activity, invites, logins, chats, repeats, ms: Date.now() - started });
}

/* ---------- router ---------- */

/** GET /api/manifest (public): the web app manifest, named from lib/brand.js. No customer data. */
function routeManifest(ctx) {
  const body = JSON.stringify({
    name: BRAND.name,
    short_name: BRAND.name.slice(0, 12),
    description: 'Every channel. One vault.',
    start_url: '/#/overview',
    scope: '/',
    display: 'standalone',
    orientation: 'any',
    theme_color: '#0F172A',
    background_color: '#0F172A',
    // the brand's own icon files (public/img, byte-identical copies of the owner's logo)
    icons: [
      { src: '/img/dex_icon_192.png?v=7', sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: '/img/dex_icon_512.png?v=7', sizes: '512x512', type: 'image/png', purpose: 'any' },
      { src: '/img/dex_icon_512.png?v=7', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
    ],
  });
  ctx.res.writeHead(200, { 'Content-Type': 'application/manifest+json; charset=utf-8', 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'public, max-age=3600', ...SECURITY_HEADERS });
  return ctx.res.end(body);
}

/** State-changing requests must name our own host in Origin (or, failing that, Referer). Neither -> reject. */
export function sameOrigin(req) {
  const src = req.headers.origin || req.headers.referer || req.headers.referrer;
  if (!src || src === 'null') return false;
  try {
    const fwd = behindTrustedProxy() ? req.headers['x-forwarded-host'] : '';
    const host = String(fwd || req.headers.host || '').split(',')[0].trim().toLowerCase();
    return Boolean(host) && new URL(src).host.toLowerCase() === host;
  } catch {
    return false;
  }
}

/** Path prefixes whose requests are offered to the publicRoutes of lib/routes/index.js before authentication. */
const PUBLIC_PREFIXES = ['auth', 'public'];

/** One place that turns a thrown error into the JSON answer. */
function sendError(res, e) {
  try {
    if (res.headersSent) return res.end();
    // 429: how long to wait goes into the JSON (retryAfterSec) and into the Retry-After header, the same number.
    const wait = (sec) => (Number.isFinite(sec) && sec > 0 ? Math.min(86400, Math.ceil(sec)) : null);
    if (e instanceof HttpError) {
      const sec = e.status === 429 ? wait(e.payload?.retryAfterSec) : null;
      return json(res, e.status, e.payload, sec ? { 'Retry-After': String(sec) } : {});
    }
    if (e instanceof LimitError) {
      const status = e.status || 429;
      const sec = status === 429 ? wait(e.retryAfterSec) : null;
      return json(res, status, { error: e.code, ...(e.limit !== undefined ? { limit: e.limit } : {}), ...(e.max !== undefined ? { max: e.max } : {}), ...(sec ? { retryAfterSec: sec } : {}) }, sec ? { 'Retry-After': String(sec) } : {});
    }
    if (e instanceof TenantError) {
      // A bug or an attack (SECURITY.md): nothing about it goes to the client.
      console.error('[tenant]', e.message, e.stack?.split('\n').slice(1, 4).join(' | '));
      return json(res, 500, { error: 'server_error' });
    }
    if (e instanceof DbError) {
      console.error('[db]', e.status, e.code, e.message);
      return json(res, 502, { error: 'database_error' });
    }
    console.error('[api]', e?.stack || e, e?.cause ? `cause: ${e.cause.code || ''} ${e.cause.message || e.cause}` : '');
    return json(res, 500, { error: 'server_error' });
  } catch {
    try {
      res.end();
    } catch {}
  }
}

/** The route context (SECURITY.md section 5). The older route functions use req/res/key/ip/city/ua; the
 *  extension modules use the rest. */
function makeCtx(req, res, { method, path, parts, query }) {
  let cookie = null; // a Set-Cookie header waiting for the next send()
  let bodyRead = null;
  const ctx = {
    req,
    res,
    method,
    path,
    parts,
    query,
    key: null,
    org: null,
    isAdmin: false,
    ip: clientIp(req),
    city: clientCity(req),
    ua: req.headers['user-agent'] || '',
    /** The JSON body (an object), size-limited; read once, the same object on every call. */
    readJson: (maxBytes = MAX_BODY) => (bodyRead ||= readBody(req, maxBytes)),
    send: (status, obj, headers = {}) => {
      json(res, status, obj, { ...(cookie ? { 'Set-Cookie': cookie } : {}), ...headers });
      return true;
    },
    /** Writes one cv_activity row for the current workspace (never throws). Needs a workspace context. */
    log: (action, detail = '', extra = {}) => log(ctx, action, { ...extra, detail }),
    /** value = the `cookie` string of createSession() (lib/auth.js). Sent with the next send(). */
    setCookie: (value) => {
      cookie = sessionCookie(req, value);
    },
    clearCookie: () => {
      cookie = clearCookie(req);
    },
  };
  return ctx;
}

export function handleRequest(req, res) {
  // A request starts with NO context, whatever the caller had (a test, a previous request on a warm instance):
  // from here every database call is inside an explicit runAsSystem (lookups) or runAsOrg (the route).
  return runDetached(() => runRequest(() => handle(req, res)));
}

async function handle(req, res) {
  try {
    const url = new URL(req.url || '/', 'http://localhost');
    let path = url.pathname;
    while (path.endsWith('/')) path = path.slice(0, -1); // a loop, not /\/+$/ (slow on a long run of slashes, 2026-12-09)
    path ||= '/';
    const seg = path.split('/').filter(Boolean).map(safeDecode);
    const method = (req.method || 'GET').toUpperCase();
    if (seg[0] !== 'api') return json(res, 404, { error: 'not_found' });

    const problems = configErrors();
    if (problems.length) return json(res, 500, { error: 'server_config', missing: problems });

    // License key (lib/license.js): checked on Vercel and in `npm start`, at most every few hours.
    if (licenseRequired()) {
      const lic = await licenseStatus();
      if (lic !== 'ok') return json(res, 402, { error: 'license_required', reason: lic, message: LICENSE_MESSAGES[lic] || 'License key needed.', keyPage: KEY_PAGE });
    }

    const params = url.searchParams;
    const r = seg.slice(1);
    const ctx = makeCtx(req, res, { method, path, parts: r, query: params });
    const is = (m, ...parts) => method === m && r.length === parts.length && parts.every((p, i) => p === '*' || p === r[i]);

    if (method !== 'GET' && method !== 'HEAD' && !sameOrigin(req)) return json(res, 403, { error: 'bad_origin' });

    // Extension modules, before authentication (sign-up, sign-in by e-mail, joining by invite, password reset).
    // No context is set for them: each one calls runAsSystem / runAsOrg itself.
    if (PUBLIC_PREFIXES.includes(r[0])) {
      for (const f of publicRoutes) if (await f(ctx)) return;
    }

    // Public routes
    if (is('POST', 'login')) return await routeLogin(ctx);
    if (is('POST', 'logout')) {
      const key = await sessionKey(req); // SYSTEM: session lookup (inside lib/auth.js)
      // Signing out never depends on the workspace's state: the "workspace suspended / deleted" screen has a
      // Sign out button, so there is no orgBlock check here, and the cookie is cleared whatever happens below.
      if (key) {
        try {
          await runAsOrg(key.org_id, async () => {
            await revokeSession(key.session_id);
            await log({ ...ctx, key }, 'logout');
          });
        } catch (e) {
          console.error('[logout]', e?.message);
        }
      }
      return json(res, 200, { ok: true }, { 'Set-Cookie': clearCookie(req) });
    }
    if (is('GET', 'session')) {
      const key = await sessionKey(req); // SYSTEM: session lookup (inside lib/auth.js)
      if (!key) return json(res, 200, { authed: false });
      const org = await getOrg(key.org_id);
      const blocked = orgBlock(org);
      if (blocked) return json(res, 403, { error: blocked });
      return json(res, 200, await runAsOrg(key.org_id, () => sessionPayload(key, org)));
    }
    if (is('GET', 'manifest')) return routeManifest(ctx);
    if (is('GET', 'nexlev', 'callback')) return await nx.routeCallback(ctx, params);
    if ((method === 'GET' || method === 'POST') && r.length === 2 && r[0] === 'cron' && r[1] === 'refresh')
      return await routeCron(ctx);
    if ((method === 'GET' || method === 'POST') && r.length === 2 && r[0] === 'cron' && r[1] === 'research')
      return await routeCronResearch(ctx);
    if ((method === 'GET' || method === 'POST') && r.length === 2 && r[0] === 'cron' && r[1] === 'review') return await routeCronReview(ctx);
    if ((method === 'GET' || method === 'POST') && r.length === 2 && r[0] === 'cron' && r[1] === 'policy') return await routeCronPolicy(ctx);
    if ((method === 'GET' || method === 'POST') && r.length === 2 && r[0] === 'cron' && r[1] === 'housekeeping') return await routeCronHousekeeping(ctx);

    // Everything else needs a valid session. The session row and its key say which workspace this is.
    const key = await sessionKey(req); // SYSTEM: session lookup (inside lib/auth.js)
    if (!key) return json(res, 401, { error: 'unauthorized' }, { 'Set-Cookie': clearCookie(req) });
    // 2026-12-09: only the two known roles get in. Any other role text used to be treated as a team key.
    if (key.role !== 'admin' && key.role !== 'team') return json(res, 403, { error: 'forbidden' });
    // Contract rule 6: a suspended or deleted workspace gets 403 on every authenticated route.
    const org = await getOrg(key.org_id);
    const blocked = orgBlock(org);
    if (blocked) return json(res, 403, { error: blocked });
    // Contract rule 1: the workspace comes from the key row only. A request that names one is refused.
    if (params.has('org_id')) return json(res, 400, { error: 'org_id_not_allowed' });
    req.cvTenant = true; // readBody refuses a top-level org_id from here on
    ctx.key = key;
    ctx.org = org;
    ctx.isAdmin = isAdmin(key);
    // A request that only reads may share a row between its own parts (lib/reqctx.js); one that writes reads fresh.
    if (method === 'GET' || method === 'HEAD') enableMemo();
    return await runAsOrg(key.org_id, () => routeAuthed(ctx, { is, r, params, method }));
  } catch (e) {
    return sendError(res, e);
  }
}

/** Every authenticated route. Runs inside runAsOrg(ctx.key.org_id): each db call below is pinned to that workspace. */
async function routeAuthed(ctx, { is, r, params, method }) {
  const { res } = ctx;
  await checkRate(ctx); // per workspace (lib/limits.js); throws LimitError
  // Sign out my other devices (2026-12-09): a lost laptop's 7-day session could not be ended by its owner.
  if (is('POST', 'sessions', 'revoke-others')) {
    await revokeOtherSessions(ctx.key.id, ctx.key.session_id);
    await log(ctx, 'sessions_revoke_others');
    return json(res, 200, { ok: true });
  }

  if (is('GET', 'overview')) return await routeOverview(ctx, params);
  if (is('GET', 'channels')) return await routeChannelsList(ctx, params);
  if (is('POST', 'channels')) return await routeChannelCreate(ctx);
  if (is('POST', 'channels', 'preview')) return await routePreview(ctx);
  if (is('POST', 'channels', 'bulk')) return await routeBulk(ctx);
  if (is('GET', 'channels', '*')) return await routeChannelGet(ctx, r[1]);
  if (is('PATCH', 'channels', '*')) return await routeChannelPatch(ctx, r[1]);
  if (is('DELETE', 'channels', '*')) return await routeChannelDelete(ctx, r[1]);
  if (is('POST', 'channels', '*', 'archive')) return await cx.routeArchive(ctx, r[1]);
  if (is('POST', 'channels', '*', 'unarchive')) return await cx.routeUnarchive(ctx, r[1]);
  if (is('POST', 'channels', '*', 'waste')) return await cx.routeWaste(ctx, r[1]);
  if (is('POST', 'channels', '*', 'unwaste')) return await cx.routeUnwaste(ctx, r[1]);
  if (is('POST', 'channels', '*', 'reveal')) return await routeReveal(ctx, r[1]);
  if (is('POST', 'channels', '*', 'totp')) return await routeTotp(ctx, r[1]);
  if (is('POST', 'channels', '*', 'copied')) return await routeCopied(ctx, r[1]);
  if (is('POST', 'channels', '*', 'backup-used')) return await routeBackupUsed(ctx, r[1]);
  if (is('POST', 'channels', '*', 'refresh')) return await routeRefreshOne(ctx, r[1]);
  if (is('GET', 'channels', '*', 'secret-history')) return await routeSecretHistory(ctx, r[1]);
  if (is('POST', 'channels', '*', 'secret-history', '*', 'restore')) return await routeSecretRestore(ctx, r[1], r[3]);
  if (r[0] === 'gmails' || r[0] === 'gmail-requests') return await routeGmailApi(ctx, method, r, params);
  if (is('GET', 'celebrate')) return await routeCelebrate(ctx);
  if (is('POST', 'celebrate', 'seen')) return await routeCelebrateSeen(ctx);
  if (is('GET', 'alerts')) return await routeAlerts(ctx, params);
  if (is('POST', 'alerts', '*', 'handle')) return await routeAlertHandle(ctx, r[1]);
  if (is('GET', 'insights')) return await routeInsights(ctx);
  if (is('GET', 'teams')) return await routeTeams(ctx);
  if (is('POST', 'teams')) return await routeTeamCreate(ctx);
  if (is('PATCH', 'teams', '*')) return await routeTeamPatch(ctx, r[1]);
  if (is('DELETE', 'teams', '*')) return await routeTeamDelete(ctx, r[1]);
  if (is('GET', 'keys')) return await routeKeys(ctx);
  if (is('POST', 'keys')) return await routeKeyCreate(ctx);
  if (is('POST', 'keys', '*', 'revoke')) return await routeKeyRevoke(ctx, r[1]);
  if (is('GET', 'keys', '*', 'exposure')) return await routeKeyExposure(ctx, r[1], params);
  if (is('PATCH', 'keys', '*')) return await cx.routeKeyPatch(ctx, r[1]);
  if (r[0] === 'research') return await routeResearchApi(ctx, method, r, params);
  if (r[0] === 'review') return await routeReviewApi(ctx, method, r, params);
  if (r[0] === 'ai-keys') return await routeAiKeysApi(ctx, method, r); // 2026-12-11: Gemini key pool (admin only)
  if (r[0] === 'nexlev') return await nx.routeNexlevApi(ctx, method, r, params);
  if (is('GET', 'activity')) return await routeActivity(ctx, params);
  if (is('POST', 'import')) return await routeImport(ctx);
  if (is('GET', 'settings')) return json(res, 200, settingsFor(ctx.key, await getSettings()));
  if (is('PUT', 'settings')) return await routeSettingsPut(ctx);
  if (is('GET', 'export') || is('POST', 'export')) return await routeExport(ctx);
  if (is('GET', 'admin', 'backup') || is('POST', 'admin', 'backup')) return await routeAdminBackup(ctx);
  if (is('POST', 'refresh-batch')) {
    adminOnly(ctx.key);
    const result = await refreshBatch(ctx, { limit: 8, gapMs: 1500, budgetMs: 50000, nexlev: false, charge: true }); // 8 channels: no NexLev (its priority list needs every channel; the cron does that)
    await log(ctx, 'refresh_batch', { detail: `${result.refreshed} ok, ${result.failed} failed` });
    return json(res, 200, result);
  }
  // Extension modules (lib/routes/index.js), still inside the workspace context.
  for (const f of authedRoutes) if (await f(ctx)) return;
  return json(res, 404, { error: 'not_found' });
}

export { COOKIE };
