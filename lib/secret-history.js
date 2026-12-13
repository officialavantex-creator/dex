// Channel secrets undo (v1.3): every write of cv_channels.secrets first copies the OLD encrypted blob + changed
// field names into cv_channel_secret_history (newest SECRET_HISTORY_KEEP per channel). Values are never decrypted
// or logged here; the blob is stored exactly as it was (AES-GCM, needs MASTER_KEY).
import { db, enc } from './db.js';

export const SECRET_HISTORY_KEEP = 20;
const TABLE = 'cv_channel_secret_history';

/**
 * Archive `row.secrets` (the blob about to be replaced) for `row.id`. `who` = ctx (ctx.key / ctx.actor) or a key row.
 * Throws when the insert fails, so the caller's update does not run without a history entry.
 */
export async function archiveChannelSecrets(who, row, fields) {
  const key = who?.key !== undefined || who?.actor !== undefined ? who.key : who;
  const name = key?.name || who?.actor || 'system';
  await db.insert(
    TABLE,
    { channel_id: row.id, key_id: key?.id || null, key_name: String(name).slice(0, 120), fields: [...(fields || [])], old_secrets: row.secrets || null },
    { returning: false },
  );
  await trimChannelSecretHistory(row.id);
}

/** Keep only the newest `keep` rows for a channel. Never throws (a failed trim only leaves extra rows). */
export async function trimChannelSecretHistory(channelId, keep = SECRET_HISTORY_KEEP) {
  try {
    const rows = await db.select(TABLE, `select=id,at&channel_id=eq.${enc(channelId)}&order=at.desc,id.desc&limit=500`);
    const extra = rows.slice(keep).map((r) => r.id);
    if (extra.length) await db.remove(TABLE, `id=in.(${extra.map(enc).join(',')})`);
  } catch (e) {
    console.error('[secret-history] trim failed:', e.message);
  }
}

/** History list for the UI: field names + who/when only, never values. */
export async function channelSecretHistory(channelId) {
  const rows = await db.select(
    TABLE,
    `select=id,at,key_name,fields,restored_at&channel_id=eq.${enc(channelId)}&order=at.desc,id.desc&limit=${SECRET_HISTORY_KEEP}`,
  );
  return rows.map((h) => ({ id: h.id, at: h.at, key_name: h.key_name, fields: h.fields || [], restored_at: h.restored_at || null }));
}

/** History ids are bigserial in the DB (uuid in the test mock); anything else is a 404. */
export const validHistoryId = (hid) => /^[0-9a-zA-Z-]{1,64}$/.test(String(hid || ''));
