// RFC 6238 TOTP (SHA1, 30 s, 6 digits). Accepts spaces / lowercase / '=' padding in the secret.
import crypto from 'node:crypto';

const ALPHA = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function cleanBase32(secret) {
  // 2026-12-09: capped, and the '=' padding is cut by a loop: /=+$/ on a long run of '=' froze the function (ReDoS).
  const s = String(secret || '').slice(0, 512).replace(/[\s-]/g, '').toUpperCase();
  let e = s.length;
  while (e > 0 && s[e - 1] === '=') e--;
  return s.slice(0, e);
}

export function isBase32(secret) {
  const s = cleanBase32(secret);
  return s.length >= 8 && /^[A-Z2-7]+$/.test(s);
}

export function base32Decode(secret) {
  const s = cleanBase32(secret);
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of s) {
    const idx = ALPHA.indexOf(ch);
    if (idx < 0) throw new Error('Invalid base32 secret.');
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

export function hotp(key, counter, digits = 6) {
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(counter));
  const h = crypto.createHmac('sha1', key).update(buf).digest();
  const off = h[h.length - 1] & 0x0f;
  const bin = ((h[off] & 0x7f) << 24) | (h[off + 1] << 16) | (h[off + 2] << 8) | h[off + 3];
  return String(bin % 10 ** digits).padStart(digits, '0');
}

/** totp(secretBase32, now=Date.now()) -> {code, remaining} */
export function totp(secretBase32, now = Date.now(), { step = 30, digits = 6 } = {}) {
  const key = base32Decode(secretBase32);
  if (!key.length) throw new Error('Empty TOTP secret.');
  const sec = Math.floor(now / 1000);
  return { code: hotp(key, Math.floor(sec / step), digits), remaining: step - (sec % step) };
}
