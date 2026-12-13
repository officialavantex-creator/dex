import { test } from 'node:test';
import assert from 'node:assert/strict';
import { totp, isBase32 } from '../lib/totp.js';

// RFC 6238 SHA1 secret "12345678901234567890" in base32
const SECRET = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';

test('RFC 6238 SHA1 vectors (6 digits)', () => {
  assert.equal(totp(SECRET, 59 * 1000).code, '287082'); // 94287082
  assert.equal(totp(SECRET, 1111111109 * 1000).code, '081804'); // 07081804
  assert.equal(totp(SECRET, 1111111111 * 1000).code, '050471'); // 14050471
  assert.equal(totp(SECRET, 1234567890 * 1000).code, '005924'); // 89005924
  assert.equal(totp(SECRET, 2000000000 * 1000).code, '279037'); // 69279037
  assert.equal(totp(SECRET, 20000000000 * 1000).code, '353130'); // 65353130
});

test('8-digit RFC vector', () => {
  assert.equal(totp(SECRET, 59 * 1000, { digits: 8 }).code, '94287082');
});

test('remaining seconds', () => {
  assert.equal(totp(SECRET, 59 * 1000).remaining, 1);
  assert.equal(totp(SECRET, 60 * 1000).remaining, 30);
});

test('accepts spaces and lowercase', () => {
  const messy = 'gezd gnbv gy3t qojq gezd gnbv gy3t qojq';
  assert.equal(totp(messy, 59 * 1000).code, '287082');
  assert.ok(isBase32(messy));
  assert.ok(!isBase32('not-base32-!!'));
});
