// Gmail Pool: pool of Gmail logins handed out to teams, requests, approvals,
// kept/wasted lifecycle, encrypted secrets with edit history, channel <-> gmail link.
// Same rules as the channel routes in handler.js: session scope, perms, askKeyBeforeReveal, reveal rate limit,
// activity log (never secret values), AES-GCM via crypto.js.
import { db, enc, clientError } from './db.js';
import { encrypt, decrypt, maskEmail, maskPhone, hmac } from './crypto.js';
import { SUGGEST_KINDS, DEFAULT_GMAIL_RULES } from './rank.js';
import { totp } from './totp.js';
import { isAdmin, can, isUuid } from './auth.js';
import { archiveChannelSecrets, validHistoryId } from './secret-history.js';
import { requireOrg } from './tenant.js';
import { assertBelow } from './limits.js';
import {
  HttpError,
  json,
  readBody,
  log,
  requireKeyIfAsked,
  revealGuard,
  mergeSecrets,
  derivedFromSecrets,
  parseCodeText,
  deltaOver,
  getSettings,
  scopedRanks,
  teamRows,
} from './handler.js';

export const GMAIL_STATUSES = ['free', 'assigned', 'in_use', 'kept', 'wasted', 'retired'];
/** Statuses a team key can ever see. */
export const TEAM_VISIBLE = ['assigned', 'in_use', 'kept', 'wasted'];
/** Statuses a team key may move a Gmail out of (wasted -> anything is admin-only "restore"). */
const TEAM_FROM = ['assigned', 'in_use', 'kept'];
const TEAM_TO = ['assigned', 'in_use', 'kept', 'wasted'];
const CHANNEL_SECRET_FIELDS = ['gmail', 'password', 'recovery_email', 'recovery_phone', 'totp_secret', 'backup_codes', 'other'];
export const GMAIL_SECRET_FIELDS = ['password', 'totp_secret', 'backup_codes', 'recovery_email', 'recovery_phone'];
export const GMAIL_REVEAL_FIELDS = ['password', 'backup_codes', 'recovery_email', 'recovery_phone'];
const LINKABLE = ['assigned', 'in_use'];
export const IMPORT_MAX = 300;
export const POOL_LOW = 10;
const LIST_COLS =
  'id,email,email_hint,status,team_id,channel_id,has_2fa,backup_left,batch,source,notes,waste_reason,good_reason,assigned_at,used_at,decided_at,created_at,updated_at,' +
  'pw_changed,totp_changed,codes_changed,recovery_changed,secured_at';
/** Statuses that count for "not secured" (the team holds the login). */
export const SECURE_STATUSES = ['assigned', 'in_use', 'kept'];
const DAY = 86400000;

const fail = (status, error, extra = {}) => {
  throw new HttpError(status, { error, ...extra });
};
const need = (key, perm) => {
  if (!can(key, perm)) fail(403, 'forbidden', { perm });
};
const adminOnly = (key) => {
  if (!isAdmin(key)) fail(403, 'admin_only');
};
const nowIso = () => new Date().toISOString();
const str = (v, max = 500) => (v == null ? '' : String(v).trim().slice(0, max));
const inList = (ids) => `in.(${ids.map(enc).join(',')})`;
const tag = (g) => `gmail:${g.id} ${g.email_hint || maskEmail(g.email) || ''}`.trim();

export const EMAIL_RE = /^[^\s@:|,;"'<>()]+@[^\s@:|,;"'<>()]+\.[a-z]{2,}$/i;
export const normEmail = (v) => String(v ?? '').trim().toLowerCase();

/* ---------- secrets ---------- */

export function emptyGmailSecrets() {
  return { password: '', totp_secret: '', backup_codes: [], recovery_email: '', recovery_phone: '' };
}
const pick = (blob) => Object.fromEntries(GMAIL_SECRET_FIELDS.map((f) => [f, blob[f]]));

/** Partial patch merged into a Gmail blob (same validation as channel secrets: base32 2FA, backup code parsing). */
export function mergeGmailSecrets(base, patch) {
  const p = {};
  if (patch && typeof patch === 'object') for (const f of GMAIL_SECRET_FIELDS) if (patch[f] !== undefined) p[f] = patch[f];
  return pick(mergeSecrets({ ...emptyGmailSecrets(), ...(base || {}) }, p));
}

export function readGmailSecrets(row) {
  if (!row?.secrets) return emptyGmailSecrets();
  return { ...emptyGmailSecrets(), ...pick({ ...emptyGmailSecrets(), ...decrypt(row.secrets) }) };
}

function gmailDerived(blob) {
  const d = derivedFromSecrets(blob);
  return { has_2fa: d.has_2fa, backup_left: d.backup_left };
}

function gmailVault(blob) {
  return {
    has_password: Boolean(blob.password),
    has_2fa: Boolean(blob.totp_secret),
    backup_total: (blob.backup_codes || []).length,
    backup_left: (blob.backup_codes || []).filter((c) => !c.used).length,
    recovery_email_hint: maskEmail(blob.recovery_email),
    recovery_phone_hint: maskPhone(blob.recovery_phone),
  };
}

/* ---------- secured / not secured (Addendum 2) ---------- */

/** Comparable forms of the four secret groups ('' = empty). */
function secretForms(blob) {
  const b = { ...emptyGmailSecrets(), ...(blob || {}) };
  const codes = (b.backup_codes || [])
    .map((c) => String(c?.code ?? c ?? '').replace(/\s+/g, ''))
    .filter(Boolean)
    .sort()
    .join(',');
  const re = String(b.recovery_email || '').trim().toLowerCase();
  const rp = String(b.recovery_phone || '').replace(/[^\d+]/g, '');
  return {
    password: String(b.password || ''),
    totp: String(b.totp_secret || '').replace(/[\s-]/g, '').toUpperCase(),
    codes,
    recovery: re || rp ? `${re}|${rp}` : '',
  };
}

/** HMAC-SHA256 (KEY_PEPPER) fingerprints of the seller's originals. Never plaintext; null for an empty field.
 *  The workspace id is part of what is hashed: the same password in two workspaces gives two different
 *  fingerprints, so nothing can be matched across workspaces. Needs a workspace context (throws without one). */
export function secretFingerprints(blob, pepper = process.env.KEY_PEPPER) {
  const org = requireOrg();
  const f = secretForms(blob);
  return Object.fromEntries(Object.entries(f).map(([k, v]) => [k, v ? hmac(`gmail:${org}:${k}:${v}`, pepper) : null]));
}

/** Flag = current value is non-empty AND its fingerprint differs from the seller's original. */
export function securityFlags(origHashes, blob, pepper = process.env.KEY_PEPPER) {
  const o = origHashes || {};
  const cur = secretFingerprints(blob, pepper);
  const ch = (k) => Boolean(cur[k]) && cur[k] !== (o[k] ?? null);
  return { pw_changed: ch('password'), totp_changed: ch('totp'), codes_changed: ch('codes'), recovery_changed: ch('recovery') };
}

export const isSecured = (r) => Boolean(r?.pw_changed && r?.totp_changed && r?.codes_changed);

/** Patch with the four flags + secured_at, and whether this edit made it secured. */
export function securityPatch(row, blob, now = nowIso()) {
  const flags = securityFlags(row.orig_hashes, blob);
  const secured = isSecured(flags);
  return {
    patch: { ...flags, secured_at: secured ? row.secured_at || now : null },
    becameSecured: secured && !isSecured(row),
  };
}

/* ---------- import parsing ---------- */

const isTotpToken = (t) => {
  const s = t.replace(/[\s-]/g, '').toUpperCase();
  return /^[A-Z2-7]{16,64}$/.test(s) && /[A-Z]/.test(s);
};
const isCodesToken = (t) => /^\d{8}$/.test(t) || /^\d{4}[\s-]\d{4}$/.test(t) || /^(\d{4}[\s-]?\d{4})([\s,]+\d{4}[\s-]?\d{4})+$/.test(t);
const isPhoneToken = (t) => {
  if (!/^\+?[\d\s().-]{7,22}$/.test(t)) return false;
  const digits = t.replace(/\D/g, '').length;
  return digits >= 7 && digits <= 15 && (t.startsWith('+') || digits >= 10);
};

/** One line's tokens -> a row. The first non-email token is the password unless it is clearly something else. */
export function classifyTokens(tokens) {
  const r = { email: '', password: '', totp_secret: '', backup_codes: [], recovery_email: '', recovery_phone: '', notes: '' };
  const extra = [];
  let passwordSlot = true;
  for (const raw of tokens) {
    const t = String(raw ?? '').trim();
    if (!t) continue;
    if (EMAIL_RE.test(t)) {
      if (!r.email) r.email = t;
      else if (!r.recovery_email) r.recovery_email = t;
      else extra.push(t);
      continue;
    }
    if (r.email && passwordSlot) {
      passwordSlot = false;
      const strongTotp = isTotpToken(t) && /\s/.test(t);
      const manyCodes = isCodesToken(t) && t.replace(/\D/g, '').length > 8;
      if (!strongTotp && !manyCodes) {
        r.password = t;
        continue;
      }
    }
    if (!r.totp_secret && isTotpToken(t)) r.totp_secret = t.replace(/[\s-]/g, '').toUpperCase();
    else if (isCodesToken(t)) r.backup_codes.push(...parseCodeText(t));
    else if (!r.recovery_phone && isPhoneToken(t)) r.recovery_phone = t;
    else extra.push(t);
  }
  r.notes = extra.join(' · ').slice(0, 2000);
  return r;
}

function splitCsvLine(line, sep) {
  const out = [];
  let cur = '';
  let q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) {
      if (c === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (c === '"') q = false;
      else cur += c;
    } else if (c === '"') q = true;
    else if (c === sep) {
      out.push(cur);
      cur = '';
    } else cur += c;
  }
  out.push(cur);
  return out.map((s) => s.trim());
}

const HEADER_MAP = [
  [/recovery.*mail|rec.*e-?mail|backup.*e-?mail|secondary.*mail/, 'recovery_email'],
  [/phone|mobile|number/, 'recovery_phone'],
  [/e-?mail|gmail|login|account|user/, 'email'],
  [/pass/, 'password'],
  [/2fa|totp|secret|auth/, 'totp_secret'],
  [/backup|codes?/, 'backup_codes'],
  [/note|comment/, 'notes'],
];
function headerField(h) {
  const s = h.toLowerCase();
  for (const [re, f] of HEADER_MAP) if (re.test(s)) return f;
  return null;
}

/**
 * Pasted text / .txt / .csv -> {rows, errors}. Per line: separators tab, `|`, else `:` `;` `,`.
 * CSV with a header row (a cell like "email") maps columns by name.
 */
export function parseGmailText(text) {
  const lines = String(text || '').replace(/^﻿/, '').split(/\r?\n/);
  const rows = [];
  const errors = [];
  const first = lines.findIndex((l) => l.trim());
  if (first < 0) return { rows, errors };
  const head = lines[first];
  const csvSep = head.includes('\t') ? '\t' : head.includes(';') && !head.includes(',') ? ';' : ',';
  const headCells = splitCsvLine(head, csvSep);
  const isHeader = headCells.length > 1 && !headCells.some((c) => EMAIL_RE.test(c)) && headCells.some((c) => headerField(c) === 'email');
  if (isHeader) {
    const map = headCells.map(headerField);
    for (let i = first + 1; i < lines.length; i++) {
      if (!lines[i].trim()) continue;
      const cells = splitCsvLine(lines[i], csvSep);
      const r = { email: '', password: '', totp_secret: '', backup_codes: [], recovery_email: '', recovery_phone: '', notes: '' };
      cells.forEach((c, j) => {
        const f = map[j];
        if (!f || !c) return;
        if (f === 'backup_codes') r.backup_codes.push(...parseCodeText(c));
        else if (f === 'totp_secret') r.totp_secret = c.replace(/[\s-]/g, '').toUpperCase();
        else if (!r[f]) r[f] = c;
      });
      if (!r.email) errors.push({ row: i, error: 'no email' });
      else rows.push({ ...r, line: i });
    }
    return { rows, errors };
  }
  for (let i = first; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    const toks = line.includes('\t') ? line.split('\t') : line.includes('|') ? line.split('|') : line.split(/[:;,]/);
    const r = classifyTokens(toks);
    if (!r.email) errors.push({ row: i, error: 'no email' });
    else rows.push({ ...r, line: i });
  }
  return { rows, errors };
}

/* ---------- shapes / scope ---------- */

async function teamsMap() {
  return new Map((await teamRows()).map((t) => [t.id, t])); // shared with the rest of a read-only request
}

/** id -> {id,title,handle,avatar,views28} for linked channels. */
async function channelsInfo(ids) {
  const out = new Map();
  const uniq = [...new Set(ids.filter(Boolean))];
  const since = new Date(Date.now() - 30 * DAY).toISOString().slice(0, 10);
  for (let i = 0; i < uniq.length; i += 100) {
    const part = uniq.slice(i, i + 100);
    const [chs, stats] = await Promise.all([
      db.select('cv_channels', `select=id,title,handle,avatar,views,team_id&id=${inList(part)}`),
      db.select('cv_stats', `select=channel_id,day,views&channel_id=${inList(part)}&day=gte.${since}&order=day.asc`),
    ]);
    const byCh = new Map();
    for (const s of stats) {
      if (!byCh.has(s.channel_id)) byCh.set(s.channel_id, []);
      byCh.get(s.channel_id).push({ day: s.day, views: s.views == null ? null : Number(s.views) });
    }
    for (const c of chs)
      out.set(c.id, { ...c, views28: deltaOver(byCh.get(c.id) || [], 'views', 28, c.views == null ? null : Number(c.views)) });
  }
  return out;
}

export function gmailOut(row, teams, chans, ranks) {
  const { secrets, orig_hashes, ...rest } = row;
  const ch = row.channel_id ? chans?.get(row.channel_id) : null;
  const rk = row.channel_id ? ranks?.get(row.channel_id) : null;
  return {
    ...rest,
    secured: isSecured(row),
    security: {
      password: Boolean(row.pw_changed),
      twofa: Boolean(row.totp_changed),
      codes: Boolean(row.codes_changed),
      recovery: Boolean(row.recovery_changed),
    },
    team_name: (row.team_id && teams?.get(row.team_id)?.name) || null,
    team_color: (row.team_id && teams?.get(row.team_id)?.color) || null,
    channel_title: ch?.title ?? null,
    channel_handle: ch?.handle ?? null,
    channel_avatar: ch?.avatar ?? null,
    views28: ch ? ch.views28 : null,
    rank: rk?.rank ?? null,
    rankScore: rk?.rankScore ?? null,
  };
}

/** Team keys: own team only and never free/retired; anything else is a 404 (no existence leak). */
export function canSeeGmail(key, row) {
  if (!key || !row) return false;
  if (isAdmin(key)) return true;
  return Boolean(key.team_id) && row.team_id === key.team_id && TEAM_VISIBLE.includes(row.status);
}

async function gmailInScope(key, id, cols = '*') {
  if (!isUuid(id)) fail(404, 'not_found');
  if (cols !== '*' && !cols.split(',').includes('channel_id')) cols += ',channel_id';
  const row = await db.one('cv_gmails', `select=${cols}&id=eq.${enc(id)}`);
  if (!row || !canSeeGmail(key, row)) fail(404, 'not_found');
  // 2026-12-09: a Gmail whose channel now belongs to another team is that team's login, whatever its own team_id says.
  if (!isAdmin(key) && row.channel_id) {
    const ch = await db.one('cv_channels', `select=team_id&id=eq.${enc(row.channel_id)}`);
    if (ch && ch.team_id !== key.team_id) fail(404, 'not_found');
  }
  return row;
}

/**
 * A channel changed team: its linked pool Gmail is the same login and goes with it (2026-12-09, the old team
 * could still reveal it and read live 2FA codes). Call after the cv_channels update.
 */
export async function moveLinkedGmail(channelIds, teamId, now = nowIso()) {
  const ids = [...new Set([].concat(channelIds).filter(Boolean))];
  if (!ids.length) return [];
  return db.update('cv_gmails', `channel_id=${inList(ids)}`, { team_id: teamId || null, assigned_at: now, updated_at: now });
}

async function validTeam(id) {
  if (!isUuid(id)) fail(400, 'invalid_team');
  const t = await db.one('cv_teams', `select=id,name&id=eq.${enc(id)}`);
  if (!t) fail(400, 'invalid_team');
  return t;
}

/* ---------- assign (race-safe) ---------- */

/**
 * Hand the oldest `free` Gmails to a team. Each UPDATE carries `status=eq.free`, so a row another approval
 * grabbed in between is simply not changed (Postgres re-checks the WHERE after the row lock) and we only count
 * rows that really changed; then we top up from the next-oldest free rows.
 */
export async function assignFree(teamId, count, now = nowIso()) {
  const got = [];
  const rows = [];
  for (let round = 0; round < 6 && got.length < count; round++) {
    const want = count - got.length;
    const cand = await db.select('cv_gmails', `select=id&status=eq.free&order=created_at.asc,id.asc&limit=${want}`);
    if (!cand.length) break;
    const changed = await db.update('cv_gmails', `id=${inList(cand.map((c) => c.id))}&status=eq.free`, {
      status: 'assigned',
      team_id: teamId,
      channel_id: null,
      assigned_at: now,
      used_at: null,
      decided_at: null,
      waste_reason: null,
      good_reason: null,
      updated_at: now,
    });
    got.push(...changed.map((r) => r.id));
    rows.push(...changed);
  }
  return { assigned: got, short: Math.max(0, count - got.length) };
}

/* ---------- status transitions ---------- */

/** Patch for moving `row` to `to`. Team keys: own rows, no free/retired, no restore from wasted. */
/** A wasted Gmail has rested long enough to try again (views often come back after ~2 months). */
export function retryReady(row, days = DEFAULT_GMAIL_RULES.retryAfterDays, now = Date.now()) {
  if (!row || row.status !== 'wasted' || !row.decided_at) return false;
  return now - Date.parse(row.decided_at) >= Math.max(1, Number(days) || 60) * 86400e3;
}

export function statusPatch(row, to, { reason = '', team_id = null, admin = false, retryDays = null } = {}, now = nowIso()) {
  if (!GMAIL_STATUSES.includes(to)) fail(400, 'invalid_status');
  if (!admin) {
    // Teams may bring back their own wasted Gmail once it has rested (Retry) — nothing else out of Wasted.
    const retry = row.status === 'wasted' && to === 'assigned' && retryReady(row, retryDays ?? undefined, Date.parse(now));
    // Teams may give an unused Gmail (no channel on it) back to the pool.
    const giveBack = to === 'free' && ['assigned', 'in_use'].includes(row.status) && !row.channel_id;
    if (!giveBack && !TEAM_TO.includes(to)) fail(403, 'admin_only');
    if (!retry && !giveBack && !TEAM_FROM.includes(row.status)) fail(403, row.status === 'wasted' ? 'still_resting' : 'admin_only');
  }
  const why = str(reason, 200) || null;
  const p = { status: to, updated_at: now };
  if (to === 'free') {
    return { ...p, team_id: null, channel_id: null, assigned_at: null, used_at: null, decided_at: null, waste_reason: null, good_reason: null };
  }
  if (to === 'retired') return { ...p, decided_at: now, ...(why ? { waste_reason: why } : {}) };
  // Admin may waste a free (pool) Gmail straight away — it has no team.
  if (to === 'wasted' && admin && !row.team_id && !team_id) return { ...p, waste_reason: why, good_reason: null, decided_at: now };
  const team = admin && team_id ? team_id : row.team_id;
  if (!team) fail(400, 'team_required');
  if (team !== row.team_id) Object.assign(p, { team_id: team, assigned_at: now, channel_id: null });
  else if (!row.assigned_at) p.assigned_at = now;
  if (to === 'assigned') Object.assign(p, { decided_at: null, waste_reason: null, good_reason: null });
  // 2026-12-09: retry / restore of a wasted Gmail starts clean; the old channel link blocked every new channel.
  if (to === 'assigned' && row.status === 'wasted' && row.channel_id) p.channel_id = null;
  if (to === 'in_use') Object.assign(p, { used_at: row.used_at || now, decided_at: null, waste_reason: null, good_reason: null });
  if (to === 'kept') Object.assign(p, { good_reason: why, waste_reason: null, decided_at: now, used_at: row.used_at || now });
  if (to === 'wasted') Object.assign(p, { waste_reason: why, good_reason: null, decided_at: now });
  return p;
}

/* ---------- channel <-> gmail link ---------- */

const channelVaultEmpty = (b) =>
  !b.gmail && !b.password && !b.totp_secret && !b.recovery_email && !b.recovery_phone && !(b.backup_codes || []).length;

/** Validate a gmail_id for a channel of `teamId`: caller's team's Gmail, status assigned/in_use, not on another channel. */
export async function gmailForChannel(key, gmailId, teamId, channelId = null, { allowKept = false } = {}) {
  if (!isUuid(gmailId)) fail(400, 'invalid_gmail');
  const g = await db.one('cv_gmails', `select=*&id=eq.${enc(gmailId)}`);
  if (!g) fail(400, 'invalid_gmail');
  if (!isAdmin(key) && g.team_id !== key.team_id) fail(400, 'invalid_gmail');
  if (!LINKABLE.includes(g.status) && !(allowKept && g.status === 'kept')) fail(409, 'gmail_not_available', { status: g.status });
  if (teamId && g.team_id !== teamId) fail(400, 'gmail_team_mismatch');
  if (g.channel_id && g.channel_id !== channelId) fail(409, 'gmail_linked');
  return g;
}

/**
 * Link gmail `g` to channel `ch` (ch must include secrets + gmail_id). Claims the Gmail first (conditional update),
 * copies its secrets into the channel vault only if that vault is empty, sets gmail in_use/used_at/channel_id.
 */
export async function linkGmail(ctx, g, ch) {
  const now = nowIso();
  const claimed = await db.update(
    'cv_gmails',
    `id=eq.${enc(g.id)}&status=in.(assigned,in_use,kept)&or=(channel_id.is.null,channel_id.eq.${enc(ch.id)})`,
    { status: g.status === 'kept' ? 'kept' : 'in_use', used_at: g.used_at || now, channel_id: ch.id, updated_at: now },
  );
  if (!claimed.length) fail(409, 'gmail_linked');
  if (ch.gmail_id && ch.gmail_id !== g.id) await unlinkGmail(ch.gmail_id, ch.id, now);
  const patch = { gmail_id: g.id, updated_at: now };
  let copied = false;
  let blob = {};
  let readable = true;
  try {
    blob = ch.secrets ? decrypt(ch.secrets) : {};
  } catch {
    readable = false; // undecryptable vault: never overwrite it
  }
  if (!readable) {
    /* leave it */
  } else if (channelVaultEmpty(blob)) {
    const gs = readGmailSecrets(g);
    const next = mergeSecrets(blob, { gmail: g.email, ...gs });
    patch.secrets = encrypt(next);
    Object.assign(patch, derivedFromSecrets(next));
    if (gs.password) patch.secrets_changed_at = now;
    copied = true;
  } else {
    // Vault already has some logins (e.g. a password typed in "Add channel" next to a pool pick): keep every value
    // that is there and only fill the EMPTY ones from the Gmail (always the Gmail address itself).
    const gs = readGmailSecrets(g);
    const fill = {};
    if (!blob.gmail) fill.gmail = g.email;
    for (const f of ['password', 'totp_secret', 'recovery_email', 'recovery_phone']) if (!blob[f] && gs[f]) fill[f] = gs[f];
    if (!(blob.backup_codes || []).length && (gs.backup_codes || []).length) fill.backup_codes = gs.backup_codes;
    if (Object.keys(fill).length) {
      const next = mergeSecrets(blob, fill);
      patch.secrets = encrypt(next);
      Object.assign(patch, derivedFromSecrets(next));
      copied = true;
    }
  }
  if (patch.secrets) {
    // Undo point for the channel vault (v1.3): field names that the Gmail filled in.
    const next = decrypt(patch.secrets);
    const fields = CHANNEL_SECRET_FIELDS.filter((f) => JSON.stringify(blob[f] ?? null) !== JSON.stringify(next[f] ?? null));
    try {
      await archiveChannelSecrets(ctx, ch, fields);
    } catch (e) {
      console.error('[link] secret history insert failed:', e.message); // the Gmail is already claimed: still link
    }
  }
  const [updated] = await db.update('cv_channels', { id: ch.id }, patch);
  await log(ctx, 'gmail_link', { channel: updated || ch, team_id: g.team_id, detail: `${tag(g)}${copied ? ' (vault filled from Gmail)' : ''}` });
  return { channel: updated || { ...ch, ...patch }, copied, gmail: claimed[0] };
}

/** Drop the link from the Gmail side; an in_use Gmail goes back to assigned. */
export async function unlinkGmail(gmailId, channelId, now = nowIso()) {
  const g = await db.one('cv_gmails', `select=id,status,channel_id&id=eq.${enc(gmailId)}`);
  if (!g || g.channel_id !== channelId) return;
  await db.update('cv_gmails', `id=eq.${enc(gmailId)}&channel_id=eq.${enc(channelId)}`, {
    channel_id: null,
    ...(g.status === 'in_use' ? { status: 'assigned' } : {}),
    updated_at: now,
  });
}

/* ---------- routes ---------- */

const decodeCursor = (s) => {
  const [at, id] = String(s || '').split('|');
  // Keep the timestamp exactly as Postgres returned it (microseconds); a ms-rounded value would skip/repeat rows.
  if (!at || !/^[0-9T:. +Z-]{10,40}$/.test(at) || Number.isNaN(Date.parse(at)) || (id && !isUuid(id))) fail(400, 'invalid_before');
  return { at: at.replace(' ', '+'), id };
};

async function routeList(ctx, params) {
  const { key } = ctx;
  const admin = isAdmin(key);
  const scope = [];
  if (!admin) scope.push(`team_id=eq.${enc(key.team_id || '00000000-0000-0000-0000-000000000000')}`);
  else {
    const team = params.get('team');
    if (team === 'none') scope.push('team_id=is.null');
    else if (team) {
      if (!isUuid(team)) fail(400, 'invalid_team');
      scope.push(`team_id=eq.${enc(team)}`);
    }
  }
  const visible = admin ? GMAIL_STATUSES : TEAM_VISIBLE;
  const retryDays = Number((await getSettings()).gmailRules?.retryAfterDays) || DEFAULT_GMAIL_RULES.retryAfterDays;
  const restedBefore = new Date(Date.now() - retryDays * 86400e3).toISOString();
  // The tab counts are asked for together and, further down, awaited together with the rows (2026-12-12: they
  // were four steps one after the other before the list itself was read).
  const countsP = Promise.all([
    Promise.all(GMAIL_STATUSES.map((s) => (visible.includes(s) ? db.count('cv_gmails', [...scope, `status=eq.${s}`].join('&')) : 0))),
    db.count('cv_gmails', [...scope, `status=in.(${SECURE_STATUSES.join(',')})`, 'secured_at=is.null'].join('&')),
    db.count('cv_gmails', [...scope, 'status=eq.wasted', `decided_at=lt.${enc(restedBefore)}`].join('&')),
  ]).then(([countList, unsecured, retry]) => ({
    ...Object.fromEntries(GMAIL_STATUSES.map((s, i) => [s, countList[i]])),
    unsecured,
    retry,
    retryAfterDays: retryDays,
  }));
  countsP.catch(() => {}); // awaited below; a request refused before that must not leave a rejection nobody handles

  const raw = params.get('status');
  let statuses = visible;
  if (raw) {
    statuses = raw.split(',').map((s) => s.trim()).filter((s) => visible.includes(s));
    if (!statuses.length) return json(ctx.res, 200, { gmails: [], counts: await countsP, next: null });
  }
  const f = [`select=${LIST_COLS}`, ...scope];
  if (statuses.length !== GMAIL_STATUSES.length) f.push(`status=in.(${statuses.join(',')})`);
  const batch = str(params.get('batch'), 80);
  if (batch) f.push(`batch=eq.${enc(batch)}`);
  // secured_at is set exactly while pw + 2FA + codes are all changed (kept in sync by securityPatch).
  const sec = params.get('secured');
  if (sec === 'false') f.push('secured_at=is.null');
  else if (sec === 'true') f.push('secured_at=not.is.null');
  if (params.get('retry') === '1') f.push(`decided_at=lt.${enc(restedBefore)}`); // wasted + rested = ready to retry
  const sortParam = params.get('sort');
  const byRank = sortParam === 'rank' || (!sortParam && statuses.length === 1 && ['kept', 'in_use'].includes(statuses[0]));
  const logic = [];
  const q = str(params.get('q'), 80).toLowerCase().replace(/[^a-z0-9@._+ -]/g, '');
  if (q) logic.push(`or(email.ilike."*${q}*",batch.ilike."*${q}*",notes.ilike."*${q}*")`);
  const before = byRank ? null : params.get('before');
  if (before) {
    const c = decodeCursor(before);
    logic.push(
      c.id ? `or(created_at.lt."${c.at}",and(created_at.eq."${c.at}",id.lt.${c.id}))` : `or(created_at.lt."${c.at}")`,
    );
  }
  if (logic.length) f.push(`and=${enc(`(${logic.join(',')})`)}`);
  const limit = Math.min(1000, Math.max(1, Number(params.get('limit')) || 200));
  f.push(sortParam === 'oldest' ? 'order=created_at.asc,id.asc' : 'order=created_at.desc,id.desc', `limit=${limit}`);
  const teamsP = teamsMap();
  const [rows, counts] = await Promise.all([db.select('cv_gmails', f.join('&')), countsP, teamsP.catch(() => null)]);
  const linked = rows.some((r) => r.channel_id);
  const [teams, chans, ranks] = await Promise.all([
    teamsP,
    channelsInfo(rows.map((r) => r.channel_id)),
    linked ? scopedRanks(key) : new Map(),
  ]);
  // 2026-12-09: a team never lists a Gmail whose channel sits with another team (same rule as gmailInScope).
  const mine = admin ? rows : rows.filter((r) => !r.channel_id || !chans.get(r.channel_id) || chans.get(r.channel_id).team_id === key.team_id);
  let gmails = mine.map((r) => gmailOut(r, teams, chans, ranks));
  if (byRank) gmails = gmails.sort((a, b) => (a.rank ?? Infinity) - (b.rank ?? Infinity) || String(b.created_at).localeCompare(String(a.created_at)));
  const last = rows[rows.length - 1];
  return json(ctx.res, 200, {
    gmails,
    counts,
    sort: byRank ? 'rank' : sortParam === 'oldest' ? 'oldest' : 'created',
    next: !byRank && sortParam !== 'oldest' && rows.length === limit && last ? `${last.created_at}|${last.id}` : null,
  });
}

async function routeGet(ctx, id) {
  const row = await gmailInScope(ctx.key, id);
  const [teams, chans, ranks] = await Promise.all([
    teamsMap(),
    channelsInfo([row.channel_id]),
    row.channel_id ? scopedRanks(ctx.key) : new Map(),
  ]);
  let vault;
  try {
    vault = gmailVault(readGmailSecrets(row));
  } catch {
    vault = { ...gmailVault(emptyGmailSecrets()), error: 'decrypt_failed' };
  }
  const out = { gmail: gmailOut(row, teams, chans, ranks), vault };
  if (isAdmin(ctx.key)) out.history_count = await db.count('cv_gmail_history', `gmail_id=eq.${enc(id)}`);
  return json(ctx.res, 200, out);
}

/** Validate + normalise import rows; dupes (in pool or repeated in this import) are skipped and listed. */
export async function prepareImport(rows, { batch = '', source = '', createdBy = null } = {}) {
  const errors = [];
  const skipped = [];
  const valid = [];
  const seen = new Set();
  // created_at = import order (1 ms apart) so "oldest free first" follows the pasted order.
  const base = Date.now();
  rows.forEach((r0, i) => {
    const r = r0 && typeof r0 === 'object' ? r0 : {};
    const email = normEmail(r.email);
    if (!email || !EMAIL_RE.test(email)) return errors.push({ row: i, error: 'invalid email' });
    if (seen.has(email)) return skipped.push(email);
    seen.add(email);
    let blob;
    try {
      blob = mergeGmailSecrets(emptyGmailSecrets(), {
        password: r.password ?? '',
        totp_secret: r.totp_secret ?? '',
        backup_codes: r.backup_codes ?? [],
        recovery_email: normEmail(r.recovery_email),
        recovery_phone: r.recovery_phone ?? '',
      });
    } catch (e) {
      return errors.push({ row: i, error: clientError(e) });
    }
    valid.push({
      row: i,
      data: {
        email,
        email_hint: maskEmail(email),
        created_at: new Date(base + i).toISOString(),
        status: 'free',
        secrets: encrypt(blob),
        ...gmailDerived(blob),
        orig_hashes: secretFingerprints(blob),
        pw_changed: false,
        totp_changed: false,
        codes_changed: false,
        recovery_changed: false,
        secured_at: null,
        batch: str(batch, 80) || null,
        source: str(r.source || source, 80) || null,
        notes: str(r.notes, 2000),
        created_by: createdBy,
      },
    });
  });
  const existing = new Set();
  const emails = valid.map((v) => v.data.email);
  for (let i = 0; i < emails.length; i += 100) {
    const part = emails.slice(i, i + 100);
    (await db.select('cv_gmails', `select=email&email=${inList(part)}`)).forEach((r) => existing.add(r.email));
  }
  const toInsert = [];
  for (const v of valid) (existing.has(v.data.email) ? skipped : toInsert).push(existing.has(v.data.email) ? v.data.email : v);
  return { toInsert, skipped, errors };
}

const FP_KEY = { password: 'password', totp_secret: 'totp', backup_codes: 'codes', recovery_email: 'recovery', recovery_phone: 'recovery' };
const emptyVal = (v) => (Array.isArray(v) ? !v.length : !v);

/**
 * Re-import of Gmails already in the pool: fill only their EMPTY secret fields (backup codes kept in a Google Doc,
 * a 2FA key added later…). Nothing already stored is ever changed. Filled values count as the seller's originals
 * (orig_hashes), so they don't look "changed by the team". A linked channel's vault gets the same empty fields.
 * -> { filled: [{email, fields}], untouched: [emails] }
 */
export async function fillExistingGmails(ctx, rows, emails) {
  const byEmail = new Map();
  for (const r of rows) {
    const e = normEmail(r && r.email);
    if (e && !byEmail.has(e)) byEmail.set(e, r);
  }
  const filled = [];
  const untouched = [];
  const now = new Date().toISOString();
  const list = [...new Set(emails)];
  for (let i = 0; i < list.length; i += 100) {
    const part = list.slice(i, i + 100);
    for (const ex of await db.select('cv_gmails', `select=*&email=${inList(part)}`)) {
      const r = byEmail.get(ex.email) || {};
      let old;
      let incoming;
      try {
        old = readGmailSecrets(ex);
        incoming = mergeGmailSecrets(emptyGmailSecrets(), {
          password: r.password ?? '',
          totp_secret: r.totp_secret ?? '',
          backup_codes: r.backup_codes ?? [],
          recovery_email: normEmail(r.recovery_email),
          recovery_phone: r.recovery_phone ?? '',
        });
      } catch {
        untouched.push(ex.email);
        continue;
      }
      const fill = {};
      for (const f of GMAIL_SECRET_FIELDS) if (!emptyVal(incoming[f]) && emptyVal(old[f])) fill[f] = incoming[f];
      const fields = Object.keys(fill);
      if (!fields.length) {
        untouched.push(ex.email);
        continue;
      }
      const blob = mergeGmailSecrets(old, fill);
      const fp = secretFingerprints(blob);
      const orig = { ...(ex.orig_hashes || {}) };
      for (const f of fields) if (!orig[FP_KEY[f]]) orig[FP_KEY[f]] = fp[FP_KEY[f]];
      const sec = securityPatch({ ...ex, orig_hashes: orig }, blob, now);
      await db.update('cv_gmails', { id: ex.id }, { secrets: encrypt(blob), ...gmailDerived(blob), orig_hashes: orig, ...sec.patch, updated_at: now });
      try {
        await db.insert('cv_gmail_history', { gmail_id: ex.id, key_id: ctx.key?.id || null, key_name: ctx.key?.name || 'import', fields, old_secrets: ex.secrets || null }, { returning: false });
      } catch (e) {
        console.error('[import fill] history insert failed:', e.message);
      }
      if (ex.channel_id) await fillChannelVault(ctx, ex.channel_id, fill);
      filled.push({ email: ex.email, fields });
    }
  }
  return { filled, untouched };
}

/** Linked channel: copy the newly filled Gmail fields into its vault where the vault is still empty. */
async function fillChannelVault(ctx, channelId, fill) {
  try {
    const ch = await db.one('cv_channels', `select=*&id=eq.${enc(channelId)}`);
    if (!ch) return;
    const blob = ch.secrets ? decrypt(ch.secrets) : {};
    const add = {};
    for (const [f, v] of Object.entries(fill)) if (emptyVal(blob[f])) add[f] = v;
    if (!Object.keys(add).length) return;
    await archiveChannelSecrets(ctx, ch, Object.keys(add));
    const next = mergeSecrets(blob, add);
    await db.update('cv_channels', { id: ch.id }, { secrets: encrypt(next), ...derivedFromSecrets(next), updated_at: new Date().toISOString() });
  } catch (e) {
    console.error('[import fill] channel vault not filled:', e.message); // undecryptable vault: leave it alone
  }
}

async function routeImport(ctx) {
  adminOnly(ctx.key);
  const body = await readBody(ctx.req);
  let rows = Array.isArray(body.rows) ? body.rows : null;
  let parseErrors = [];
  if (!rows && typeof body.text === 'string') {
    const parsed = parseGmailText(body.text);
    rows = parsed.rows;
    parseErrors = parsed.errors.map((e) => ({ ...e, error: `line ${e.row + 1}: ${e.error}` }));
  }
  if (!rows) fail(400, 'rows_required');
  if (rows.length > IMPORT_MAX) fail(400, 'too_many_rows', { max: IMPORT_MAX });
  const { toInsert, skipped, errors } = await prepareImport(rows, {
    batch: body.batch,
    source: body.source,
    createdBy: ctx.key.id,
  });
  // Per workspace (lib/limits.js): the whole import must fit under the cap, or nothing is written.
  if (toInsert.length) await assertBelow('gmails', (await db.count('cv_gmails')) + toInsert.length - 1);
  let created = 0;
  const ids = [];
  try {
    if (toInsert.length) {
      const out = await db.insert('cv_gmails', toInsert.map((v) => v.data));
      created = out.length;
      ids.push(...out.map((r) => r.id));
    }
  } catch {
    // One-by-one so a single bad row (or a dupe inserted meanwhile) doesn't sink the batch.
    for (const v of toInsert) {
      try {
        const [r] = await db.insert('cv_gmails', v.data);
        created++;
        ids.push(r.id);
      } catch (e) {
        if (e?.code === '23505') skipped.push(v.data.email);
        else errors.push({ row: v.row, error: clientError(e) });
      }
    }
  }
  const allErrors = [...parseErrors, ...errors];
  // Already in the pool: fill their empty fields (default on; fill_existing:false keeps the old "skip" behaviour).
  let filled = [];
  if (body.fill_existing !== false && skipped.length) {
    const res = await fillExistingGmails(ctx, rows, skipped);
    filled = res.filled;
    const done = new Set(filled.map((f) => f.email));
    for (let i = skipped.length - 1; i >= 0; i--) if (done.has(skipped[i])) skipped.splice(i, 1);
  }
  await log(ctx, 'gmail_import', {
    detail: `${created} created, ${filled.length} filled, ${skipped.length} skipped, ${allErrors.length} errors${body.batch ? ` · batch ${str(body.batch, 80)}` : ''}`,
  });
  return json(ctx.res, 200, {
    created,
    ids,
    filled: filled.map((f) => ({ email: f.email, fields: f.fields })),
    skipped,
    errors: allErrors,
  });
}

async function routeReveal(ctx, id) {
  need(ctx.key, 'reveal');
  const row = await gmailInScope(ctx.key, id);
  const body = await readBody(ctx.req, 4096);
  const field = body.field;
  if (!GMAIL_REVEAL_FIELDS.includes(field)) fail(400, 'invalid_field');
  await requireKeyIfAsked(ctx, body);
  const blob = readGmailSecrets(row);
  await revealGuard(ctx, null, { action: `gmail_reveal_${field}`, opts: { team_id: row.team_id, detail: tag(row) } });
  const value = blob[field] ?? (field === 'backup_codes' ? [] : '');
  return json(ctx.res, 200, { value });
}

async function routeTotp(ctx, id) {
  need(ctx.key, 'copy2fa');
  const row = await gmailInScope(ctx.key, id);
  const body = await readBody(ctx.req, 4096);
  await requireKeyIfAsked(ctx, body);
  const blob = readGmailSecrets(row);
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
    `action=eq.view_gmail_2fa&key_id=eq.${enc(ctx.key.id)}&detail=like.${enc(`gmail:${row.id}*`)}&at=gte.${enc(since)}`,
  );
  await revealGuard(ctx, null, recent ? null : { action: 'view_gmail_2fa', opts: { team_id: row.team_id, detail: tag(row) } });
  return json(ctx.res, 200, out);
}

async function routeCopied(ctx, id) {
  const row = await gmailInScope(ctx.key, id, 'id,email_hint,team_id,status');
  const body = await readBody(ctx.req, 4096);
  const field = String(body.field || '');
  if (!/^[a-z0-9_]{1,30}$/.test(field)) fail(400, 'invalid_field');
  await log(ctx, `gmail_copy_${field}`, { team_id: row.team_id, detail: tag(row) });
  return json(ctx.res, 200, { ok: true });
}

/** Old encrypted blob -> cv_gmail_history BEFORE the update; if that insert fails, nothing changes. */
async function archiveSecrets(key, row, fields) {
  await db.insert(
    'cv_gmail_history',
    { gmail_id: row.id, key_id: key?.id || null, key_name: key?.name || 'system', fields, old_secrets: row.secrets || null },
    { returning: false },
  );
}

/** Update guarded by the secrets we just archived (optimistic lock), so two edits can't lose a history entry. */
async function lockedUpdate(row, patch) {
  const lock = patch.secrets ? `&secrets=${row.secrets ? `eq.${enc(row.secrets)}` : 'is.null'}` : '';
  const [u] = await db.update('cv_gmails', `id=eq.${enc(row.id)}${lock}`, patch);
  if (!u) fail(409, 'conflict');
  return u;
}

/**
 * A channel's vault was edited and that channel is linked via gmail_id: copy the changed login fields into the
 * Gmail blob (history + secured flags as for a direct Gmail edit). Only when the Gmail is linked back to this channel.
 */
export async function syncGmailFromChannel(ctx, gmailId, channelId, channelBlob, changedFields) {
  const fields = GMAIL_SECRET_FIELDS.filter((f) => changedFields.includes(f));
  if (!gmailId || !fields.length) return null;
  const row = await db.one('cv_gmails', `select=*&id=eq.${enc(gmailId)}`);
  if (!row || row.channel_id !== channelId) return null;
  // 2026-12-09: never copy one team's new password into a Gmail another team can still open.
  const ch = await db.one('cv_channels', `select=team_id&id=eq.${enc(channelId)}`);
  if (ch && (ch.team_id || null) !== (row.team_id || null)) return null;
  const old = readGmailSecrets(row);
  const next = mergeGmailSecrets(old, Object.fromEntries(fields.map((f) => [f, channelBlob[f]])));
  const diff = fields.filter((f) => JSON.stringify(old[f]) !== JSON.stringify(next[f]));
  if (!diff.length) return null;
  const now = nowIso();
  const sp = securityPatch(row, next, now);
  await archiveSecrets(ctx.key, row, diff);
  const u = await lockedUpdate(row, { secrets: encrypt(next), ...gmailDerived(next), ...sp.patch, updated_at: now });
  await log(ctx, 'gmail_edit', { team_id: row.team_id, detail: `${tag(row)} ${diff.map((f) => `secrets.${f}`).join(',')} (from channel vault)` });
  if (sp.becameSecured) await log(ctx, 'gmail_secured', { team_id: row.team_id, detail: `${tag(row)} secured by ${ctx.key?.name || 'system'}` });
  return u;
}

/** Kept/wasted/retired/free Gmail: its channel's open drop/keep suggestions are done. */
async function clearSuggestions(channelIds) {
  const ids = [...new Set(channelIds.filter(Boolean))];
  if (!ids.length) return;
  await db.update('cv_alerts', `channel_id=${inList(ids)}&kind=in.(${SUGGEST_KINDS.join(',')})&handled_at=is.null`, {
    handled_at: nowIso(),
  });
}

async function routePatch(ctx, id) {
  const { key } = ctx;
  need(key, 'edit');
  const row = await gmailInScope(key, id);
  const body = await readBody(ctx.req);
  const patch = {};
  const changed = [];
  let fields = [];
  if (body.secrets && typeof body.secrets === 'object') {
    // An edit-only key must not overwrite/wipe credentials (same rule as channels, L3). 2026-12-09: asked before
    // comparing with the stored value, so a right guess (200) cannot be told from a wrong one (403).
    if (GMAIL_SECRET_FIELDS.some((f) => body.secrets[f] !== undefined)) need(key, 'reveal');
    const old = readGmailSecrets(row);
    const next = mergeGmailSecrets(old, body.secrets);
    fields = GMAIL_SECRET_FIELDS.filter((f) => body.secrets[f] !== undefined && JSON.stringify(old[f]) !== JSON.stringify(next[f]));
    if (fields.length) {
      patch.secrets = encrypt(next);
      Object.assign(patch, gmailDerived(next));
      changed.push(...fields.map((f) => `secrets.${f}`));
    }
  }
  if (body.notes !== undefined && str(body.notes, 2000) !== (row.notes || '')) {
    patch.notes = str(body.notes, 2000);
    changed.push('notes');
  }
  if (isAdmin(key) && body.batch !== undefined && (str(body.batch, 80) || null) !== (row.batch || null)) {
    patch.batch = str(body.batch, 80) || null;
    changed.push('batch');
  }
  let current = row;
  if (Object.keys(patch).length) {
    patch.updated_at = nowIso();
    let became = false;
    if (patch.secrets) {
      const sp = securityPatch(row, readGmailSecrets({ secrets: patch.secrets }), patch.updated_at);
      Object.assign(patch, sp.patch);
      became = sp.becameSecured;
      await archiveSecrets(key, row, fields);
    }
    current = await lockedUpdate(row, patch);
    await log(ctx, 'gmail_edit', { team_id: row.team_id, detail: `${tag(row)} ${changed.join(',')}` });
    if (became) await log(ctx, 'gmail_secured', { team_id: row.team_id, detail: `${tag(row)} secured by ${key.name}` });
  }
  if (body.channel_id !== undefined && (body.channel_id || null) !== (current.channel_id || null)) {
    if (!body.channel_id) {
      await unlinkGmail(current.id, current.channel_id);
      await db.update('cv_channels', `id=eq.${enc(current.channel_id)}&gmail_id=eq.${enc(current.id)}`, { gmail_id: null });
      await log(ctx, 'gmail_unlink', { team_id: current.team_id, detail: tag(current) });
    } else {
      if (!isUuid(body.channel_id)) fail(400, 'invalid_channel');
      const ch = await db.one('cv_channels', `select=*&id=eq.${enc(body.channel_id)}`);
      if (!ch || (!isAdmin(key) && ch.team_id !== key.team_id)) fail(400, 'invalid_channel');
      if (!LINKABLE.includes(current.status) && current.status !== 'kept') fail(409, 'gmail_not_available', { status: current.status });
      if (ch.team_id && current.team_id && ch.team_id !== current.team_id) fail(400, 'gmail_team_mismatch');
      // Change linked channel: free the old channel first, then link the new one.
      const old = current.channel_id;
      if (old) {
        await db.update('cv_channels', `id=eq.${enc(old)}&gmail_id=eq.${enc(current.id)}`, { gmail_id: null });
        await db.update('cv_gmails', `id=eq.${enc(current.id)}&channel_id=eq.${enc(old)}`, { channel_id: null, updated_at: nowIso() });
      }
      const g = await gmailForChannel(key, current.id, ch.team_id, ch.id, { allowKept: true });
      await linkGmail(ctx, g, ch);
      if (old) await log(ctx, 'gmail_relink', { team_id: current.team_id, detail: `${tag(current)} channel changed` });
    }
    changed.push('channel_id');
    current = await db.one('cv_gmails', `select=*&id=eq.${enc(id)}`);
  }
  const [teams, chans] = await Promise.all([teamsMap(), channelsInfo([current.channel_id])]);
  return json(ctx.res, 200, { gmail: gmailOut(current, teams, chans), changed });
}

async function routeStatus(ctx, id) {
  const { key } = ctx;
  const admin = isAdmin(key);
  if (!admin) need(key, 'edit');
  const row = await gmailInScope(key, id);
  const body = await readBody(ctx.req, 8192);
  const to = String(body.status || '');
  let team_id = null;
  if (admin && body.team_id) team_id = (await validTeam(body.team_id)).id;
  const retryDays = Number((await getSettings()).gmailRules?.retryAfterDays) || DEFAULT_GMAIL_RULES.retryAfterDays;
  const patch = statusPatch(row, to, { reason: body.reason, team_id, admin, retryDays });
  // 2026-12-09: a Gmail wasted by mistake while its channel is still live must not lose the link silently.
  if (row.status === 'wasted' && to === 'assigned' && row.channel_id) {
    const ch = await db.one('cv_channels', `select=id,archived_at&id=eq.${enc(row.channel_id)}&gmail_id=eq.${enc(id)}`);
    if (ch && !ch.archived_at) fail(409, 'channel_still_linked', { message: 'This Gmail still runs a live channel. Choose In use instead.' });
  }
  const [u] = await db.update('cv_gmails', `id=eq.${enc(id)}&status=eq.${enc(row.status)}`, patch);
  if (!u) fail(409, 'conflict');
  // Back to pool / moved to another team: the old channel link is gone too.
  if (row.channel_id && patch.channel_id === null)
    await db.update('cv_channels', `id=eq.${enc(row.channel_id)}&gmail_id=eq.${enc(id)}`, { gmail_id: null });
  if (['kept', 'wasted', 'retired', 'free'].includes(to)) await clearSuggestions([row.channel_id]);
  await log(ctx, 'gmail_status', {
    team_id: row.team_id || u.team_id,
    detail: `${tag(row)} ${row.status}->${to}${patch.waste_reason || patch.good_reason ? `: ${patch.waste_reason || patch.good_reason}` : ''}`,
  });
  const [teams, chans] = await Promise.all([teamsMap(), channelsInfo([u.channel_id])]);
  return json(ctx.res, 200, { gmail: gmailOut(u, teams, chans) });
}

async function routeAssign(ctx) {
  adminOnly(ctx.key);
  const body = await readBody(ctx.req, 8192);
  const team = await validTeam(body.team_id);
  const count = Number(body.count);
  if (!Number.isInteger(count) || count < 1 || count > 500) fail(400, 'invalid_count');
  const out = await assignFree(team.id, count);
  await log(ctx, 'gmail_assign', { team_id: team.id, detail: `${out.assigned.length} to ${team.name}${out.short ? ` (short ${out.short})` : ''}` });
  return json(ctx.res, 200, out);
}

const BULK_ACTIONS = ['waste', 'keep', 'unassign', 'retire', 'delete', 'move'];

async function routeBulk(ctx) {
  const { key } = ctx;
  const admin = isAdmin(key);
  const body = await readBody(ctx.req);
  const action = String(body.action || '');
  if (!BULK_ACTIONS.includes(action)) fail(400, 'invalid_action');
  if (!admin) {
    if (!['waste', 'keep', 'unassign'].includes(action)) fail(403, 'admin_only');
    need(key, 'edit');
  }
  const ids = Array.isArray(body.ids) ? [...new Set(body.ids.filter(isUuid))].slice(0, 500) : [];
  if (!ids.length) fail(400, 'no_ids');
  let team = null;
  if (action === 'move') team = await validTeam(body.team_id);
  const rows = await db.select('cv_gmails', `select=id,status,team_id,channel_id&id=${inList(ids)}`);
  let ok = rows.filter((r) => canSeeGmail(key, r) && (admin || TEAM_FROM.includes(r.status)));
  const now = nowIso();
  const why = str(body.reason, 200) || null;
  let changed = 0;
  const changedRows = [];
  const upd = async (list, patch) => {
    if (!list.length) return [];
    const out = await db.update('cv_gmails', `id=${inList(list.map((r) => r.id))}`, { ...patch, updated_at: now });
    changed += out.length;
    changedRows.push(...out);
    return out;
  };
  const dropLinks = async (list) => {
    const linked = list.filter((r) => r.channel_id).map((r) => r.id);
    if (linked.length) await db.update('cv_channels', `gmail_id=${inList(linked)}`, { gmail_id: null });
  };
  if (action === 'waste') await upd(ok, { status: 'wasted', waste_reason: why, good_reason: null, decided_at: now });
  else if (action === 'keep') {
    ok = ok.filter((r) => r.team_id);
    await upd(ok, { status: 'kept', good_reason: why, waste_reason: null, decided_at: now });
  } else if (action === 'retire') await upd(ok, { status: 'retired', decided_at: now, ...(why ? { waste_reason: why } : {}) });
  else if (action === 'unassign') {
    // Team "Give back to pool": only its unused Gmails (no channel on them); admin may unassign anything.
    if (!admin) ok = ok.filter((r) => ['assigned', 'in_use'].includes(r.status) && !r.channel_id);
    await dropLinks(ok);
    await upd(ok, statusPatch({}, 'free', { admin: true }, now));
  } else if (action === 'delete') {
    await dropLinks(ok);
    if (ok.length) changed = (await db.remove('cv_gmails', `id=${inList(ok.map((r) => r.id))}`)).length;
  } else if (action === 'move') {
    const moving = ok.filter((r) => r.team_id !== team.id);
    await dropLinks(moving);
    await upd(moving.filter((r) => r.status === 'free'), { status: 'assigned', team_id: team.id, assigned_at: now, channel_id: null });
    await upd(moving.filter((r) => r.status !== 'free'), { team_id: team.id, assigned_at: now, channel_id: null });
  }
  if (action !== 'move') await clearSuggestions(ok.map((r) => r.channel_id));
  await log(ctx, `gmail_bulk_${action}`, {
    team_id: team?.id || (admin ? null : key.team_id),
    detail: `${changed} Gmails${team ? ` -> ${team.name}` : ''}${why ? `: ${why}` : ''}`,
  });
  return json(ctx.res, 200, { updated: changed, skipped: ids.length - changed });
}

async function routeHistory(ctx, id) {
  adminOnly(ctx.key);
  const row = await gmailInScope(ctx.key, id, 'id,email_hint,team_id,status');
  const rows = await db.select('cv_gmail_history', `select=*&gmail_id=eq.${enc(id)}&order=at.desc&limit=200`);
  const history = rows.map((h) => {
    let old = null;
    try {
      const blob = h.old_secrets ? readGmailSecrets({ secrets: h.old_secrets }) : emptyGmailSecrets();
      const fields = h.fields?.length ? h.fields : GMAIL_SECRET_FIELDS;
      old = Object.fromEntries(fields.filter((f) => GMAIL_SECRET_FIELDS.includes(f)).map((f) => [f, blob[f]]));
    } catch {
      old = { error: 'decrypt_failed' };
    }
    return { id: h.id, at: h.at, key_name: h.key_name, fields: h.fields || [], old };
  });
  await log(ctx, 'gmail_history_view', { team_id: row.team_id, detail: tag(row) });
  return json(ctx.res, 200, { history });
}

/* ---------- secrets undo (v1.3) ---------- */

const RESTORE_RE = /\(version ([^)]+)\)$/;

/** Earlier versions of a Gmail's secrets: field names + who/when, never values. restored_at comes from the activity log. */
async function routeSecretHistory(ctx, id) {
  adminOnly(ctx.key);
  const row = await gmailInScope(ctx.key, id, 'id,team_id,status');
  const [rows, restores] = await Promise.all([
    db.select('cv_gmail_history', `select=id,at,key_name,fields&gmail_id=eq.${enc(row.id)}&order=at.desc,id.desc&limit=20`),
    db.select('cv_activity', `select=at,detail&action=eq.gmail_secret_restore&detail=like.${enc(`gmail:${row.id}*`)}&order=at.desc&limit=200`),
  ]);
  const restoredAt = new Map();
  for (const a of restores) {
    const hid = RESTORE_RE.exec(a.detail || '')?.[1];
    if (hid && !restoredAt.has(hid)) restoredAt.set(hid, a.at);
  }
  const items = rows.map((h) => ({ id: h.id, at: h.at, key_name: h.key_name, fields: h.fields || [], restored_at: restoredAt.get(String(h.id)) || null }));
  return json(ctx.res, 200, { items });
}

/** Put an earlier Gmail secrets blob back; the replaced one is archived first (so the restore can be undone). */
async function routeSecretRestore(ctx, id, hid) {
  adminOnly(ctx.key);
  const row = await gmailInScope(ctx.key, id);
  if (!validHistoryId(hid)) fail(404, 'not_found');
  const h = await db.one('cv_gmail_history', `select=*&id=eq.${enc(hid)}&gmail_id=eq.${enc(row.id)}`);
  if (!h) fail(404, 'not_found');
  let target;
  try {
    target = readGmailSecrets({ secrets: h.old_secrets });
  } catch {
    fail(422, 'decrypt_failed');
  }
  let current = null;
  try {
    current = readGmailSecrets(row);
  } catch {
    /* unreadable: restore every field */
  }
  const fields = current
    ? GMAIL_SECRET_FIELDS.filter((f) => JSON.stringify(current[f] ?? null) !== JSON.stringify(target[f] ?? null))
    : [...GMAIL_SECRET_FIELDS];
  if (fields.length) {
    const now = nowIso();
    const sp = securityPatch(row, target, now);
    await archiveSecrets(ctx.key, row, fields);
    const u = await lockedUpdate(row, { secrets: h.old_secrets || encrypt(target), ...gmailDerived(target), ...sp.patch, updated_at: now });
  }
  await log(ctx, 'gmail_secret_restore', { team_id: row.team_id, detail: `${tag(row)} ${fields.join(',') || 'no change'} (version ${h.id})` });
  return json(ctx.res, 200, { ok: true });
}

/* ---------- requests ---------- */

async function requestOut(rows) {
  const teams = await teamsMap();
  return rows.map((r) => ({ ...r, team_name: teams.get(r.team_id)?.name || null, team_color: teams.get(r.team_id)?.color || null }));
}

async function routeRequests(ctx, params) {
  const { key } = ctx;
  const f = ['select=*'];
  if (!isAdmin(key)) f.push(`team_id=eq.${enc(key.team_id || '00000000-0000-0000-0000-000000000000')}`);
  else if (params.get('team')) {
    if (!isUuid(params.get('team'))) fail(400, 'invalid_team');
    f.push(`team_id=eq.${enc(params.get('team'))}`);
  }
  const st = params.get('status');
  if (st) {
    const list = st.split(',').filter((s) => ['pending', 'approved', 'partial', 'rejected', 'cancelled'].includes(s));
    if (!list.length) fail(400, 'invalid_status');
    f.push(`status=in.(${list.join(',')})`);
  }
  f.push('order=created_at.desc', 'limit=300');
  return json(ctx.res, 200, { requests: await requestOut(await db.select('cv_gmail_requests', f.join('&'))) });
}

async function routeRequestCreate(ctx) {
  const { key } = ctx;
  if (isAdmin(key)) fail(403, 'team_only');
  if (!key.team_id) fail(403, 'no_team');
  const body = await readBody(ctx.req, 8192);
  const count = Number(body.count);
  if (!Number.isInteger(count) || count < 1 || count > 50) fail(400, 'invalid_count');
  const [row] = await db.insert('cv_gmail_requests', {
    team_id: key.team_id,
    count,
    note: str(body.note, 500),
    status: 'pending',
    requested_by: key.id,
    requested_by_name: key.name,
  });
  await log(ctx, 'gmail_request', { detail: `${count} Gmails${row.note ? `: ${row.note}` : ''}` });
  return json(ctx.res, 201, { request: (await requestOut([row]))[0] });
}

async function pendingRequest(id) {
  if (!isUuid(id)) fail(404, 'not_found');
  const r = await db.one('cv_gmail_requests', `select=*&id=eq.${enc(id)}`);
  if (!r) fail(404, 'not_found');
  return r;
}

async function routeApprove(ctx, id) {
  const { key } = ctx;
  adminOnly(key);
  const req = await pendingRequest(id);
  const body = await readBody(ctx.req, 8192);
  const n = body.count == null || body.count === '' ? req.count : Number(body.count);
  if (!Number.isInteger(n) || n < 1 || n > 50) fail(400, 'invalid_count');
  const now = nowIso();
  // Claim the request first so two admins can't approve it twice.
  const [claimed] = await db.update('cv_gmail_requests', `id=eq.${enc(id)}&status=eq.pending`, {
    status: 'approved',
    decided_by: key.id,
    decided_by_name: key.name,
    decided_at: now,
  });
  if (!claimed) fail(409, 'not_pending', { status: req.status });
  let out;
  try {
    out = await assignFree(req.team_id, n);
  } catch (e) {
    await db.update('cv_gmail_requests', { id }, { status: 'pending', decided_by: null, decided_by_name: null, decided_at: null });
    throw e;
  }
  if (!out.assigned.length) {
    await db.update('cv_gmail_requests', { id }, { status: 'pending', decided_by: null, decided_by_name: null, decided_at: null });
    fail(409, 'pool_empty');
  }
  const status = out.assigned.length >= req.count ? 'approved' : 'partial';
  const [updated] = await db.update('cv_gmail_requests', { id }, { status, assigned: out.assigned.length });
  await log(ctx, 'gmail_approve', {
    team_id: req.team_id,
    detail: `request ${id}: ${out.assigned.length}/${req.count} assigned${status === 'partial' ? ' (partial)' : ''}`,
  });
  return json(ctx.res, 200, { request: (await requestOut([updated]))[0], assigned: out.assigned, short: Math.max(0, req.count - out.assigned.length) });
}

async function routeReject(ctx, id) {
  const { key } = ctx;
  adminOnly(key);
  const req = await pendingRequest(id);
  const body = await readBody(ctx.req, 8192);
  const [u] = await db.update('cv_gmail_requests', `id=eq.${enc(id)}&status=eq.pending`, {
    status: 'rejected',
    reject_reason: str(body.reason, 300) || null,
    decided_by: key.id,
    decided_by_name: key.name,
    decided_at: nowIso(),
  });
  if (!u) fail(409, 'not_pending', { status: req.status });
  await log(ctx, 'gmail_reject', { team_id: req.team_id, detail: `request ${id} (${req.count})${u.reject_reason ? `: ${u.reject_reason}` : ''}` });
  return json(ctx.res, 200, { request: (await requestOut([u]))[0] });
}

async function routeCancel(ctx, id) {
  const { key } = ctx;
  const req = await pendingRequest(id);
  if (isAdmin(key) || req.team_id !== key.team_id) fail(404, 'not_found');
  const [u] = await db.update('cv_gmail_requests', `id=eq.${enc(id)}&status=eq.pending`, {
    status: 'cancelled',
    decided_by: key.id,
    decided_by_name: key.name,
    decided_at: nowIso(),
  });
  if (!u) fail(409, 'not_pending', { status: req.status });
  await log(ctx, 'gmail_request_cancel', { detail: `request ${id} (${req.count})` });
  return json(ctx.res, 200, { request: (await requestOut([u]))[0] });
}

/* ---------- overview + alerts ---------- */

const NO_TEAM = '00000000-0000-0000-0000-000000000000';

export async function gmailOverview(key) {
  const unsecuredQ = (scope) => `${scope}status=in.(${SECURE_STATUSES.join(',')})&secured_at=is.null`;
  if (isAdmin(key)) {
    const [free, pendingRequests, withTeams, unsecured] = await Promise.all([
      db.count('cv_gmails', 'status=eq.free'),
      db.count('cv_gmail_requests', 'status=eq.pending'),
      db.count('cv_gmails', 'status=in.(assigned,in_use)'),
      db.count('cv_gmails', unsecuredQ('')),
    ]);
    return { free, pendingRequests, withTeams, unsecured };
  }
  const team = enc(key.team_id || NO_TEAM);
  const [assigned, inUse, unsecured, pend] = await Promise.all([
    db.count('cv_gmails', `team_id=eq.${team}&status=eq.assigned`),
    db.count('cv_gmails', `team_id=eq.${team}&status=eq.in_use`),
    db.count('cv_gmails', unsecuredQ(`team_id=eq.${team}&`)),
    db.select('cv_gmail_requests', `select=id,count,note,status,created_at&team_id=eq.${team}&status=eq.pending&order=created_at.desc&limit=1`),
  ]);
  return { assigned, in_use: inUse, unsecured, pendingRequest: pend[0] || null };
}

const mark = (b) => (b ? '✓' : '✗');
function agoText(ms) {
  const h = Math.floor(ms / 3600e3);
  if (h < 48) return `${h} hour${h === 1 ? '' : 's'}`;
  const d = Math.floor(h / 24);
  return `${d} days`;
}

/** `gmail_unsecured` (warn): held by a team longer than secureWithinHours and still not secured. */
export function unsecuredAlert(g, hours, now = Date.now()) {
  if (!SECURE_STATUSES.includes(g.status) || isSecured(g) || !g.assigned_at) return null;
  const age = now - new Date(g.assigned_at).getTime();
  if (!(age > hours * 3600e3)) return null;
  return {
    id: `gmail_unsecured:${g.id}`,
    kind: 'gmail_unsecured',
    severity: 'warn',
    message: `Not secured ${agoText(age)} after assign: password ${mark(g.pw_changed)} · 2FA ${mark(g.totp_changed)} · codes ${mark(g.codes_changed)}`,
    created_at: new Date(new Date(g.assigned_at).getTime() + hours * 3600e3).toISOString(),
    channel_id: g.channel_id || null,
    virtual: true,
    gmail_id: g.id,
    email_hint: g.email_hint,
    team_id: g.team_id,
  };
}

/**
 * Virtual (not stored) alerts — no channel row, can't be "handled", they clear by themselves:
 * admin: `gmail_pool_low` (free < 10, once the pool is in use) + one `gmail_request` per pending request;
 * admin + team (own): `gmail_unsecured`.
 */
export async function gmailAlerts(key, now = Date.now()) {
  const settings = await getSettings();
  const hours = Number(settings.gmailRules?.secureWithinHours) || DEFAULT_GMAIL_RULES.secureWithinHours;
  const cutoff = new Date(now - hours * 3600e3).toISOString();
  const scope = isAdmin(key) ? '' : `&team_id=eq.${enc(key.team_id || NO_TEAM)}`;
  const unsecQ = `select=id,email_hint,status,team_id,channel_id,assigned_at,pw_changed,totp_changed,codes_changed,secured_at` +
    `&status=in.(${SECURE_STATUSES.join(',')})&secured_at=is.null&assigned_at=lt.${enc(cutoff)}${scope}&order=assigned_at.asc&limit=300`;
  const admin = isAdmin(key);
  const retryDays = Number(settings.gmailRules?.retryAfterDays) || DEFAULT_GMAIL_RULES.retryAfterDays;
  const restedBefore = new Date(now - retryDays * 86400e3).toISOString();
  const [unsec, free, total, pend, teams, rested] = await Promise.all([
    db.select('cv_gmails', unsecQ),
    admin ? db.count('cv_gmails', 'status=eq.free') : 0,
    admin ? db.count('cv_gmails', '') : 0,
    admin
      ? db.select('cv_gmail_requests', 'select=id,team_id,count,note,requested_by_name,created_at&status=eq.pending&order=created_at.asc&limit=100')
      : [],
    teamsMap(),
    db.count('cv_gmails', `status=eq.wasted&decided_at=lt.${enc(restedBefore)}${scope}`),
  ]);
  const out = [];
  // Wasted Gmails that have rested long enough: one grouped "ready to retry" item (not one per Gmail).
  if (rested > 0)
    out.push({
      id: 'gmail_retry_ready',
      kind: 'gmail_retry_ready',
      severity: 'info',
      message: `${rested} wasted Gmail${rested === 1 ? ' has' : 's have'} rested ${retryDays}+ days · ready to retry`,
      created_at: new Date(now).toISOString(),
      channel_id: null,
      virtual: true,
      count: rested,
      days: retryDays,
    });
  if (admin && total > 0 && free < POOL_LOW)
    out.push({
      id: 'gmail_pool_low',
      kind: 'gmail_pool_low',
      severity: 'info',
      message: `Gmail pool low: ${free} free`,
      created_at: new Date(now).toISOString(),
      channel_id: null,
      virtual: true,
      free,
    });
  for (const r of pend)
    out.push({
      id: `gmail_request:${r.id}`,
      kind: 'gmail_request',
      severity: 'info',
      message: `${teams.get(r.team_id)?.name || 'A team'} requests ${r.count} Gmail${r.count === 1 ? '' : 's'}`,
      created_at: r.created_at,
      channel_id: null,
      virtual: true,
      request_id: r.id,
      team_id: r.team_id,
      team_name: teams.get(r.team_id)?.name || null,
      count: r.count,
      note: r.note || '',
    });
  const un = unsec.map((g) => ({ g, a: unsecuredAlert(g, hours, now) })).filter((x) => x.a);
  // 2026-12-09: admin gets ONE grouped row (158 per-Gmail rows buried the real channel alerts); a team keeps
  // its own few, one per Gmail.
  if (admin && un.length)
    out.push({
      id: 'gmail_unsecured',
      kind: 'gmail_unsecured',
      severity: 'warn',
      message: `${un.length} Gmail${un.length === 1 ? '' : 's'} not secured ${hours}+ h after assign`,
      created_at: un[un.length - 1].a.created_at,
      channel_id: null,
      virtual: true,
      count: un.length,
    });
  else for (const { g, a } of un) out.push({ ...a, team_name: teams.get(g.team_id)?.name || null });
  return out;
}

/* ---------- router ---------- */

/** Returns true when the request was a Gmail route (response sent). */
export async function routeGmailApi(ctx, method, r, params) {
  const is = (m, ...parts) => method === m && r.length === parts.length && parts.every((p, i) => p === '*' || p === r[i]);
  if (r[0] === 'gmails') {
    if (is('GET', 'gmails')) return routeList(ctx, params);
    if (is('POST', 'gmails', 'import')) return routeImport(ctx);
    if (is('POST', 'gmails', 'assign')) return routeAssign(ctx);
    if (is('POST', 'gmails', 'bulk')) return routeBulk(ctx);
    if (is('GET', 'gmails', '*')) return routeGet(ctx, r[1]);
    if (is('PATCH', 'gmails', '*')) return routePatch(ctx, r[1]);
    if (is('POST', 'gmails', '*', 'reveal')) return routeReveal(ctx, r[1]);
    if (is('POST', 'gmails', '*', 'totp')) return routeTotp(ctx, r[1]);
    if (is('POST', 'gmails', '*', 'copied')) return routeCopied(ctx, r[1]);
    if (is('POST', 'gmails', '*', 'status')) return routeStatus(ctx, r[1]);
    if (is('GET', 'gmails', '*', 'history')) return routeHistory(ctx, r[1]);
    if (is('GET', 'gmails', '*', 'secret-history')) return routeSecretHistory(ctx, r[1]);
    if (is('POST', 'gmails', '*', 'secret-history', '*', 'restore')) return routeSecretRestore(ctx, r[1], r[3]);
  }
  if (r[0] === 'gmail-requests') {
    if (is('GET', 'gmail-requests')) return routeRequests(ctx, params);
    if (is('POST', 'gmail-requests')) return routeRequestCreate(ctx);
    if (is('POST', 'gmail-requests', '*', 'approve')) return routeApprove(ctx, r[1]);
    if (is('POST', 'gmail-requests', '*', 'reject')) return routeReject(ctx, r[1]);
    if (is('POST', 'gmail-requests', '*', 'cancel')) return routeCancel(ctx, r[1]);
  }
  return json(ctx.res, 404, { error: 'not_found' });
}
