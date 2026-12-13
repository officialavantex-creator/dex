// The owner of a workspace: ONE cv_keys row, named by cv_orgs.owner_key_id (schema.sql).
//
// It is written at the first-run setup and changed only by the owner's own "transfer ownership" (lib/account.js
// transferOwnership) or by the installer (scripts/first-admin.mjs --owner). It is never worked out from "the oldest admin
// key that is still active": revoking, expiring or deleting a key can therefore not make anybody an owner, and a
// workspace whose owner key is gone simply has none until the installer names one.
//
// What only the owner may do, and what nobody else may do to the owner, is decided here (ownerGuard) and used
// by every route that changes a key or an account: lib/handler.js (revoke), lib/channels-extra.js (edit),
// lib/account.js (reset links, accounts list, transfer).
//
// Tenancy (SECURITY.md): cv_orgs is a GLOBAL table, so every read and write below is a system-mode call
// that names one workspace id. That id always comes from the caller's context (requireOrg) or from a row the
// caller already proved; never from a request.
import { db, enc } from './db.js';
import { runAsSystem, requireOrg, isOrgId } from './tenant.js';
import { HttpError } from './http-error.js';
import { isUuid } from './auth.js';

/** The owner's key id of a workspace, read fresh (no cache: a transfer must hold at once), or null (no owner). */
export async function ownerKeyId(orgId = requireOrg()) {
  if (!isOrgId(orgId)) return null;
  // SYSTEM: cv_orgs is a global table; one row, by the workspace id of the caller's context
  const row = await runAsSystem(() => db.one('cv_orgs', `select=id,owner_key_id&id=eq.${enc(orgId)}`));
  return isUuid(row?.owner_key_id) ? row.owner_key_id : null;
}

/** Is this authenticated key the owner of its own workspace? */
export async function isOwner(key) {
  if (!isUuid(key?.id) || !isOrgId(key?.org_id)) return false;
  return (await ownerKeyId(key.org_id)) === key.id;
}

/** Names the owner of a workspace. First-run setup (the workspace was created by this very request) and the
 *  installer's script only. `onlyIfNone`: write only while the workspace has no owner. -> true when a row was written. */
export async function setOwner(orgId, keyId, { onlyIfNone = false } = {}) {
  if (!isOrgId(orgId) || !isUuid(keyId)) throw new Error('setOwner: workspace id and key id must be uuids.');
  // SYSTEM: cv_orgs is a global table; the workspace is the one this request created (setup) or the installer named
  const rows = await runAsSystem(() => db.update('cv_orgs', `id=eq.${enc(orgId)}${onlyIfNone ? '&owner_key_id=is.null' : ''}`, { owner_key_id: keyId }));
  return rows.length === 1;
}

/** Ownership moves from `fromKeyId` to `toKeyId` in one statement that only matches while `fromKeyId` still IS
 *  the owner: of two transfers at the same moment one finds nothing. -> true when it moved. */
export async function moveOwner(orgId, fromKeyId, toKeyId) {
  if (!isOrgId(orgId) || !isUuid(fromKeyId) || !isUuid(toKeyId)) return false;
  // SYSTEM: cv_orgs is a global table; the workspace is the caller's context, the old owner the caller's own key
  const rows = await runAsSystem(() => db.update('cv_orgs', `id=eq.${enc(orgId)}&owner_key_id=eq.${enc(fromKeyId)}`, { owner_key_id: toKeyId }));
  return rows.length === 1;
}

/**
 * The rule for every change to a key or its account (call inside the workspace context):
 *   - the owner's key: nobody but the owner may revoke, expire, edit, re-scope, rename or reset it -> 403 owner_only;
 *   - the owner on their own key: may rename it, but may not revoke or expire it (`ends` = the change would end
 *     the key now or later), because the workspace would be left without an owner -> 409 owner_must_transfer.
 * `ends` = the change is a revoke or sets an expiry. Returns the owner's key id (or null).
 */
export async function ownerGuard(callerKey, targetKeyId, { ends = false } = {}) {
  const owner = await ownerKeyId();
  if (!owner || targetKeyId !== owner) return owner;
  if (callerKey?.id !== owner) throw new HttpError(403, 'owner_only');
  if (ends) throw new HttpError(409, 'owner_must_transfer');
  return owner;
}
