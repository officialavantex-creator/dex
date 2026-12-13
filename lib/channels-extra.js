// v1.1 channel extras: archive/unarchive, full-Gmail search (gmail_lc),
// "who did it" audit (secrets_changed_by, last_access_*), key edit, import "update existing".
// Kept out of handler.js so parallel work there doesn't collide. Imports from handler.js are used only
// inside functions (handler.js imports this module too — ESM cycle, same pattern as gmails.js).
import { db, enc, clientError } from './db.js';
import { decrypt, encrypt } from './crypto.js';
import { isAdmin, can, canSee, isUuid, keyStatus, cleanPerms, invalidateKey } from './auth.js';
import { HttpError, json, readBody, log, mergeSecrets, derivedFromSecrets, recomputeAlerts, STATUSES } from './handler.js';
import { syncGmailFromChannel, moveLinkedGmail } from './gmails.js';
import { archiveChannelSecrets } from './secret-history.js';
import { assertBelow } from './limits.js';
import { ownerGuard } from './owner.js';

const DAY = 86400000;
export const ACCESS_THROTTLE_MS = 5 * 60 * 1000;
/** Secret fields whose change stamps secrets_changed_at/by ("password, 2FA, codes"). */
export const AUDITED_SECRET_FIELDS = ['password', 'totp_secret', 'backup_codes'];
/** Columns the channel search matches server-side (ilike). */
export const SEARCH_COLS = ['title', 'handle', 'niche', 'gmail_lc'];

const fail = (status, error, extra = {}) => {
  throw new HttpError(status, { error, ...extra });
};
const nowIso = () => new Date().toISOString();
const str = (v, max = 500) => (v == null ? '' : String(v).trim().slice(0, max));

/* ---------- archive filter + search ---------- */

/** A live channel: not archived and not in waste (2026-12-10). Use this wherever a list means "channels we work on". */
export const LIVE_FILTER = 'archived_at=is.null&wasted_at=is.null';

/** PostgREST fragment: live channels (default), archived ones only (true) or the waste tab ('waste'). */
export function archivedFilter(archived = false) {
  if (archived === 'waste') return 'archived_at=is.null&wasted_at=not.is.null';
  return archived ? 'archived_at=not.is.null' : LIVE_FILTER;
}

/** Lowercased full Gmail for the plain search column. */
export function gmailLc(gmail) {
  return str(gmail, 200).toLowerCase() || null;
}

/**
 * Value for `col.ilike.<v>` inside a PostgREST or=(...) list: LIKE wildcards (% _ \) are escaped so they match
 * literally, `*` (PostgREST's wildcard) is dropped from user input, and the whole value is double-quoted
 * (with " and \ backslash-escaped) so reserved chars like , . ( ) : are safe.
 */
export function ilikeValue(q) {
  const like = String(q || '')
    .toLowerCase()
    .replace(/\*/g, '')
    .replace(/[\\%_]/g, (m) => '\\' + m);
  return `"*${like.replace(/["\\]/g, (m) => '\\' + m)}*"`;
}

/** URL fragment `or=(title.ilike."*q*",...)` (encoded), or '' when q has nothing searchable. */
export function searchOrFilter(q) {
  const clean = String(q || '').replace(/\*/g, '').trim();
  if (!clean) return '';
  const v = ilikeValue(clean);
  return `or=${enc(`(${SEARCH_COLS.map((c) => `${c}.ilike.${v}`).join(',')})`)}`;
}

/** Ids of channels in the key's scope whose title/handle/niche/full Gmail contains q (case-insensitive). */
export async function searchIds(key, q, archived = false) {
  const or = searchOrFilter(q);
  if (!or) return null;
  const scope = isAdmin(key) ? '' : `&team_id=eq.${enc(key?.team_id || '00000000-0000-0000-0000-000000000000')}`;
  const rows = await db.selectAll('cv_channels', `select=id&${or}${scope}&${archivedFilter(archived)}`);
  return new Set(rows.map((r) => r.id));
}

/* ---------- small shared helpers ---------- */

async function channelInScope(key, id, cols = '*') {
  if (!isUuid(id)) fail(404, 'not_found');
  const row = await db.one('cv_channels', `select=${cols}&id=eq.${enc(id)}`);
  if (!row || !canSee(key, row)) fail(404, 'not_found');
  return row;
}

async function validTeamId(id) {
  if (id == null || id === '') return null;
  if (!isUuid(id)) fail(400, 'invalid_team');
  const t = await db.one('cv_teams', `select=id&id=eq.${enc(id)}`);
  if (!t) fail(400, 'invalid_team');
  return id;
}

/** Stamp for secrets_changed_at/by when password / 2FA / backup codes changed ({} otherwise). */
export function secretsChangedPatch(fields, keyId, at = nowIso()) {
  if (!fields?.some((f) => AUDITED_SECRET_FIELDS.includes(f))) return {};
  return { secrets_changed_at: at, secrets_changed_by: keyId || null };
}

/* ---------- archive / unarchive ---------- */

const ARCHIVE_OUT = 'id,title,team_id,archived_at,archived_by,archive_reason';

export async function routeArchive(ctx, id) {
  const { key } = ctx;
  if (!can(key, 'delete')) fail(403, 'forbidden', { perm: 'delete' });
  const row = await channelInScope(key, id, 'id,title,team_id,archived_at');
  if (row.archived_at) fail(409, 'already_archived');
  const body = await readBody(ctx.req, 8192);
  const reason = str(body.reason, 300);
  const at = nowIso();
  const [updated] = await db.update(
    'cv_channels',
    `id=eq.${enc(id)}&archived_at=is.null`,
    { archived_at: at, archived_by: key.id, archive_reason: reason || null, updated_at: at },
  );
  if (!updated) fail(409, 'already_archived');
  // Archived channels drop out of alerts: close what is open now.
  await db.update('cv_alerts', `channel_id=eq.${enc(id)}&handled_at=is.null`, { handled_at: at });
  await log(ctx, 'archive', { channel: row, detail: reason });
  return json(ctx.res, 200, { channel: pick(updated, ARCHIVE_OUT) });
}

export async function routeUnarchive(ctx, id) {
  const { key } = ctx;
  if (!can(key, 'delete')) fail(403, 'forbidden', { perm: 'delete' });
  const row = await channelInScope(key, id);
  if (!row.archived_at) fail(409, 'not_archived');
  const [updated] = await db.update(
    'cv_channels',
    { id },
    { archived_at: null, archived_by: null, archive_reason: null, updated_at: nowIso() },
  );
  await recomputeAlerts(updated || { ...row, archived_at: null });
  await log(ctx, 'unarchive', { channel: row });
  return json(ctx.res, 200, { channel: pick(updated || row, ARCHIVE_OUT) });
}

/* ---------- waste / bring back (2026-12-10) ---------- */
// A team can move its own channels it is not working on right now to "waste".
// Not archive: no 'delete' permission, any signed-in key for a channel in its own scope. Nothing is deleted;
// the channel only leaves lists, counts, ranks, alerts, the cron refresh and the checks until it is brought back.

export const WASTE_REASON_MAX = 200;
const WASTE_OUT = 'id,title,team_id,wasted_at,wasted_by,wasted_by_name,waste_reason';

export async function routeWaste(ctx, id) {
  const { key } = ctx;
  const row = await channelInScope(key, id, 'id,title,team_id,archived_at,wasted_at');
  if (row.archived_at) fail(409, 'archived');
  if (row.wasted_at) fail(409, 'already_wasted');
  const body = await readBody(ctx.req, 8192);
  const reason = str(body.reason, WASTE_REASON_MAX);
  const at = nowIso();
  // The filters make it atomic: two people pressing at once write one row, the second gets 409.
  const [updated] = await db.update(
    'cv_channels',
    `id=eq.${enc(id)}&archived_at=is.null&wasted_at=is.null`,
    { wasted_at: at, wasted_by: key.id, wasted_by_name: str(key.name, 60) || null, waste_reason: reason || null, updated_at: at },
  );
  if (!updated) fail(409, 'already_wasted');
  await db.update('cv_alerts', `channel_id=eq.${enc(id)}&handled_at=is.null`, { handled_at: at });
  await log(ctx, 'waste', { channel: row, detail: reason });
  return json(ctx.res, 200, { channel: pick(updated, WASTE_OUT) });
}

export async function routeUnwaste(ctx, id) {
  const row = await channelInScope(ctx.key, id);
  if (row.archived_at) fail(409, 'archived');
  if (!row.wasted_at) fail(409, 'not_wasted');
  const [updated] = await db.update(
    'cv_channels',
    `id=eq.${enc(id)}&wasted_at=not.is.null`,
    { wasted_at: null, wasted_by: null, wasted_by_name: null, waste_reason: null, updated_at: nowIso() },
  );
  if (!updated) fail(409, 'not_wasted');
  await recomputeAlerts(updated);
  await log(ctx, 'unwaste', { channel: row, detail: str(row.waste_reason, WASTE_REASON_MAX) });
  return json(ctx.res, 200, { channel: pick(updated, WASTE_OUT) });
}

/** Wasted channels of the last `days` days, for the admin's Overview row: {count, teams: [{team_id, count}]}. */
export async function wasteRecent(days = 7, now = Date.now()) {
  const since = new Date(now - days * DAY).toISOString();
  const rows = await db.select('cv_channels', `select=id,team_id,wasted_at&${archivedFilter('waste')}&wasted_at=gte.${enc(since)}&limit=1000`);
  const per = new Map();
  for (const r of rows) per.set(r.team_id || null, (per.get(r.team_id || null) || 0) + 1);
  return { count: rows.length, teams: [...per.entries()].map(([team_id, count]) => ({ team_id, count })).sort((a, b) => b.count - a.count) };
}

function pick(row, cols) {
  return Object.fromEntries(cols.split(',').map((c) => [c, row?.[c] ?? null]));
}

/* ---------- "who did it" ---------- */

/** Record who last touched a secret of this channel (reveal / 2FA / copy). At most one write per key+channel per 5 min. */
export async function touchAccess(ctx, row, now = Date.now()) {
  if (!row?.id || !ctx?.key?.id) return false;
  const last = row.last_access_at ? Date.parse(row.last_access_at) : 0;
  if (row.last_access_by === ctx.key.id && last && now - last < ACCESS_THROTTLE_MS) return false;
  try {
    await db.update(
      'cv_channels',
      { id: row.id },
      { last_access_at: new Date(now).toISOString(), last_access_by: ctx.key.id, last_access_city: str(ctx.city, 120) || null },
    );
    return true;
  } catch (e) {
    console.error('[access] touch failed:', e.message);
    return false;
  }
}

/** Audit line for the channel page; key names resolved from cv_keys. */
export async function channelAudit(row) {
  const ids = [...new Set([row.created_by, row.secrets_changed_by, row.last_access_by, row.archived_by].filter(isUuid))];
  const names = new Map();
  if (ids.length) {
    const keys = await db.select('cv_keys', `select=id,name&id=in.(${ids.map(enc).join(',')})`);
    for (const k of keys) names.set(k.id, k.name);
  }
  const nm = (id) => (id ? names.get(id) || null : null);
  return {
    added_by_name: nm(row.created_by),
    added_at: row.created_at || null,
    secrets_changed_by_name: nm(row.secrets_changed_by),
    secrets_changed_at: row.secrets_changed_at || null,
    last_access_by_name: nm(row.last_access_by),
    last_access_at: row.last_access_at || null,
    last_access_city: row.last_access_city || null,
    archived_by_name: nm(row.archived_by),
  };
}

/* ---------- PATCH /api/keys/:id ---------- */

export async function routeKeyPatch(ctx, id) {
  if (!isAdmin(ctx.key)) fail(403, 'admin_only');
  if (!isUuid(id)) fail(404, 'not_found');
  const row = await db.one('cv_keys', `select=*&id=eq.${enc(id)}`);
  if (!row) fail(404, 'not_found');
  const body = await readBody(ctx.req, 8192);
  const own = id === ctx.key.id;
  // The owner's key (lib/owner.js): nobody else may change anything on it (name, permissions, expiry, team):
  // 403 owner_only. The owner may rename their own key; an expiry on it is refused further down.
  const ownerId = await ownerGuard(ctx.key, id);
  if (body.role !== undefined && body.role !== row.role) fail(400, 'cannot_change_role');
  const patch = {};
  if (body.name !== undefined) {
    const name = str(body.name, 60);
    if (!name) fail(400, 'name_required');
    if (name !== row.name) patch.name = name;
  }
  if (body.perms !== undefined) {
    if (!body.perms || typeof body.perms !== 'object') fail(400, 'invalid_perms');
    const next = cleanPerms(body.perms, row.role);
    const prev = cleanPerms(row.perms, row.role);
    // Own key: refuse any requested change, even one the role would silently undo (admin perms are always all-true);
    // sending the current perms back is a no-op.
    if (own && Object.entries(body.perms).some(([k, v]) => k in prev && Boolean(v) !== Boolean(prev[k]))) fail(400, 'cannot_edit_own_perms');
    if (JSON.stringify(next) !== JSON.stringify(prev)) {
      if (own) fail(400, 'cannot_edit_own_perms');
      patch.perms = next;
    }
  }
  if (body.expires_at !== undefined || body.expiresDays !== undefined) {
    let expires_at = null;
    if (body.expires_at !== undefined) {
      if (body.expires_at !== null && body.expires_at !== '') {
        const t = Date.parse(body.expires_at);
        if (!Number.isFinite(t)) fail(400, 'invalid_expiry');
        expires_at = new Date(t).toISOString();
      }
    } else {
      const days = Number(body.expiresDays);
      if (body.expiresDays !== null && body.expiresDays !== '' && days !== 0) {
        if (!Number.isFinite(days) || days < 0 || days > 3650) fail(400, 'invalid_expiry');
        expires_at = new Date(Date.now() + days * DAY).toISOString();
      }
    }
    // Past expiry = a revoke in disguise (and on your own key, a lock-out): use revoke instead.
    if (expires_at && Date.parse(expires_at) <= Date.now()) fail(400, 'expiry_in_past');
    // An expiry on the owner's own key would leave the workspace without an owner: transfer ownership first.
    if (expires_at && id === ownerId) fail(409, 'owner_must_transfer');
    if ((expires_at || null) !== (row.expires_at ? new Date(row.expires_at).toISOString() : null)) patch.expires_at = expires_at;
  }
  if (body.team_id !== undefined && (body.team_id || null) !== (row.team_id || null)) {
    if (row.role !== 'team') fail(400, 'admin_key_has_no_team');
    const team_id = await validTeamId(body.team_id);
    if (!team_id) fail(400, 'team_required');
    patch.team_id = team_id;
  }
  const changed = Object.keys(patch);
  let updated = row;
  if (changed.length) {
    [updated] = await db.update('cv_keys', { id }, patch);
    invalidateKey(id);
    await log(ctx, 'key_edit', { detail: `${updated?.name || row.name}: ${changed.join(',')}` });
  }
  const teams = await db.select('cv_teams', 'select=id,name');
  const { key_hash, ...rest } = updated || row;
  return json(ctx.res, 200, {
    row: { ...rest, status: keyStatus(updated || row), team_name: teams.find((t) => t.id === (updated || row).team_id)?.name || null },
    changed,
  });
}

/* ---------- import: update existing ---------- */

const IMPORT_SECRET_FIELDS = ['password', 'totp_secret', 'backup_codes', 'recovery_email', 'recovery_phone'];
const nonEmpty = (v) => (Array.isArray(v) ? v.length > 0 : v != null && String(v).trim() !== '');
const codeList = (codes) => (codes || []).map((c) => String(c.code).replace(/\s+/g, ' ').trim()).join('|');

/**
 * Pure merge for "update existing": non-empty import fields overwrite the stored vault. Backup codes that are the
 * same list as stored are left alone (keeps their used flags). Returns {blob, fields} (fields = secret names changed).
 */
export function mergeImportSecrets(oldBlob, r) {
  const base = mergeSecrets(oldBlob || {}, {});
  const sp = {};
  for (const f of IMPORT_SECRET_FIELDS) if (nonEmpty(r?.[f])) sp[f] = r[f];
  let next;
  try {
    next = mergeSecrets(base, sp);
  } catch (e) {
    throw new Error(clientError(e));
  }
  if (sp.backup_codes !== undefined && codeList(next.backup_codes) === codeList(base.backup_codes)) next.backup_codes = base.backup_codes;
  const fields = Object.keys(sp).filter((f) => JSON.stringify(base[f]) !== JSON.stringify(next[f]));
  return { blob: next, fields };
}

/** Team id for an import row's team name (created if missing, like a normal import). undefined = no team given. */
export async function importTeamId(ctx, name, teamByName) {
  const tname = str(name, 60);
  if (!tname) return undefined;
  let id = teamByName.get(tname.toLowerCase());
  if (!id) {
    await assertBelow('teams', teamByName.size); // per workspace (lib/limits.js); teamByName = every team it has
    const [t] = await db.insert('cv_teams', { name: tname });
    id = t.id;
    teamByName.set(tname.toLowerCase(), id);
    await log(ctx, 'team_create', { detail: `${tname} (import)` });
  }
  return id;
}

/**
 * Apply one import row to an existing channel. `teamId` = resolved team id (undefined = no team given).
 * Returns true when something changed (logged as `edit` with field names), false when nothing differed.
 */
export async function importUpdateRow(ctx, channelId, r, teamId) {
  const ch = await db.one('cv_channels', `select=*&id=eq.${enc(channelId)}`);
  if (!ch) throw new Error('existing channel vanished');
  let old;
  try {
    old = ch.secrets ? decrypt(ch.secrets) : {};
  } catch {
    throw new Error('existing vault cannot be decrypted');
  }
  const { blob, fields } = mergeImportSecrets(old, r);
  const patch = {};
  const changed = [];
  if (nonEmpty(r.status)) {
    const status = String(r.status).toLowerCase().trim();
    if (!STATUSES.includes(status)) throw new Error('invalid status');
    if (status !== ch.status) (patch.status = status), changed.push('status');
  }
  const niche = str(r.niche, 80);
  if (niche && niche !== (ch.niche || '')) (patch.niche = niche), changed.push('niche');
  const notes = str(r.notes, 5000);
  if (notes && notes !== (ch.notes || '')) (patch.notes = notes), changed.push('notes');
  if (teamId && teamId !== ch.team_id) (patch.team_id = teamId), changed.push('team_id');
  if (fields.length) {
    patch.secrets = encrypt(blob);
    Object.assign(patch, derivedFromSecrets(blob), secretsChangedPatch(fields, ctx.key?.id));
    changed.push(...fields.map((f) => `secrets.${f}`));
  }
  if (!changed.length) return false;
  patch.updated_at = nowIso();
  if (fields.length) await archiveChannelSecrets(ctx, ch, fields); // undo point (v1.3)
  const [updated] = await db.update('cv_channels', { id: channelId }, patch);
  const row = updated || { ...ch, ...patch };
  if (patch.team_id) await moveLinkedGmail(channelId, patch.team_id); // 2026-12-09
  if (fields.length && row.gmail_id) {
    try {
      await syncGmailFromChannel(ctx, row.gmail_id, channelId, blob, fields);
    } catch (e) {
      console.error('[import] gmail sync failed:', e.message);
    }
  }
  if (!row.archived_at) await recomputeAlerts(row);
  await log(ctx, 'edit', { channel: row, detail: `${changed.join(',')} (import)` });
  if (fields.length) await log(ctx, 'secrets_changed', { channel: row, detail: fields.join(',') });
  return true;
}
