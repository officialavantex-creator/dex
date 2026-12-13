// AES-256-GCM for the secrets blobs, HMAC-SHA256 for key hashes. Zero deps.
//
// Per-workspace encryption (SECURITY.md rule 3): every workspace has its own AES key, derived from
// MASTER_KEY with HKDF-SHA256 (salt = the workspace uuid, 16 bytes), and the workspace id is bound into each
// blob as GCM additional data. A blob copied into another workspace's row cannot be opened there.
//   encrypt/decrypt              'v2:<iv>:<tag>:<ct>'   need a workspace context (lib/tenant.js requireOrg)
//   encryptSystem/decryptSystem  's2:<iv>:<tag>:<ct>'   deployment-wide secrets (no workspace)
// There is no v1 format: this database starts empty.
import crypto from 'node:crypto';
import { requireOrg } from './tenant.js';

const b64u = (buf) => Buffer.from(buf).toString('base64url');
const fromB64u = (s) => Buffer.from(String(s), 'base64url');

function masterKey(keyB64 = process.env.MASTER_KEY) {
  const key = Buffer.from(String(keyB64 || ''), 'base64');
  if (key.length !== 32) throw new Error('MASTER_KEY must be 32 bytes (base64).');
  return key;
}

const ORG_INFO = 'cv-org-v2';
const SYSTEM_INFO = 'cv-system-v2';
const SYSTEM_AAD = Buffer.from('cv-system', 'utf8');

/** The workspace's own 32-byte key + the bytes bound into every blob of that workspace. */
function orgKey(org, keyB64) {
  const salt = Buffer.from(org.replace(/-/g, ''), 'hex');
  if (salt.length !== 16) throw new Error('Bad workspace id.');
  return { key: Buffer.from(crypto.hkdfSync('sha256', masterKey(keyB64), salt, ORG_INFO, 32)), aad: Buffer.from(org, 'utf8') };
}

function systemKey(keyB64) {
  return { key: Buffer.from(crypto.hkdfSync('sha256', masterKey(keyB64), Buffer.alloc(16), SYSTEM_INFO, 32)), aad: SYSTEM_AAD };
}

function seal(prefix, { key, aad }, obj) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(aad);
  const ct = Buffer.concat([cipher.update(JSON.stringify(obj ?? {}), 'utf8'), cipher.final()]);
  return `${prefix}:${b64u(iv)}:${b64u(cipher.getAuthTag())}:${b64u(ct)}`;
}

function open(prefix, str, material) {
  const parts = String(str || '').split(':');
  if (parts.length !== 4 || parts[0] !== prefix) throw new Error('Bad secrets format.');
  const [, iv, tag, ct] = parts;
  const tagBuf = fromB64u(tag);
  if (tagBuf.length !== 16) throw new Error('Bad secrets tag.'); // no truncated GCM tags
  const { key, aad } = material(); // only after the format checks: a foreign prefix never reaches a key
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, fromB64u(iv), { authTagLength: 16 });
  decipher.setAAD(aad);
  decipher.setAuthTag(tagBuf);
  const plain = Buffer.concat([decipher.update(fromB64u(ct)), decipher.final()]);
  return JSON.parse(plain.toString('utf8'));
}

/** encrypt(obj) -> 'v2:<iv>:<tag>:<ct>' (base64url parts), readable only inside the current workspace.
 *  `keyB64` replaces MASTER_KEY (tests, key rotation scripts); the workspace always comes from the context. */
export function encrypt(obj, keyB64) {
  return seal('v2', orgKey(requireOrg(), keyB64), obj);
}

/** decrypt(str) -> obj. Throws on tamper / wrong key / bad format / a blob of another workspace. */
export function decrypt(str, keyB64) {
  const org = requireOrg();
  return open('v2', str, () => orgKey(org, keyB64));
}

/** Deployment-wide secrets (no workspace): 's2:<iv>:<tag>:<ct>'. Never use it for customer data. */
export function encryptSystem(obj, keyB64) {
  return seal('s2', systemKey(keyB64), obj);
}

export function decryptSystem(str, keyB64) {
  return open('s2', str, () => systemKey(keyB64));
}

/** hashKey(raw) -> hex HMAC-SHA256 with KEY_PEPPER. */
export function hashKey(raw, pepper = process.env.KEY_PEPPER) {
  if (!pepper) throw new Error('KEY_PEPPER missing.');
  return crypto.createHmac('sha256', pepper).update(String(raw)).digest('hex');
}

export function hmac(data, secret) {
  return crypto.createHmac('sha256', String(secret)).update(String(data)).digest('base64url');
}

export function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  if (x.length !== y.length) return false;
  return crypto.timingSafeEqual(x, y);
}

const BASE62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

export function randomBase62(len = 24) {
  let out = '';
  while (out.length < len) {
    for (const b of crypto.randomBytes(len * 2)) {
      if (b < 248 && out.length < len) out += BASE62[b % 62]; // 248 = 62*4, no modulo bias
    }
  }
  return out;
}

/** cv_ad_<24 base62> (admin) / cv_tm_<24 base62> (team). */
export function newRawKey(role) {
  return `${role === 'admin' ? 'cv_ad_' : 'cv_tm_'}${randomBase62(24)}`;
}

/** calm.reads@gmail.com -> calm.r****@gmail.com */
export function maskEmail(email) {
  const s = String(email || '').trim();
  if (!s) return '';
  const at = s.lastIndexOf('@');
  if (at < 1) return s.slice(0, 2) + '****';
  const local = s.slice(0, at);
  const keep = Math.min(6, Math.max(1, local.length - 4));
  return `${local.slice(0, keep)}****${s.slice(at)}`;
}

/** +15550101234 -> +15******34 */
export function maskPhone(phone) {
  const s = String(phone || '').trim();
  if (!s) return '';
  if (s.length <= 4) return '****';
  return `${s.slice(0, 3)}${'*'.repeat(Math.max(4, s.length - 5))}${s.slice(-2)}`;
}
