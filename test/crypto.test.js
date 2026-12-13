import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { encrypt, decrypt, encryptSystem, decryptSystem, hashKey, newRawKey, maskEmail } from '../lib/crypto.js';
import { runAsOrg, runAsSystem, runDetached } from '../lib/tenant.js';

const KEY = crypto.randomBytes(32).toString('base64');
const OTHER = crypto.randomBytes(32).toString('base64');
const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';
const asA = (fn) => runAsOrg(ORG_A, fn);
const asB = (fn) => runAsOrg(ORG_B, fn);
const flip = (b64) => {
  const b = Buffer.from(b64, 'base64url');
  b[0] ^= 1;
  return b.toString('base64url');
};

test('encrypt/decrypt round-trip inside one workspace (v2)', () => {
  const blob = { gmail: 'a@b.com', password: 'p@ss', backup_codes: [{ code: '123', used: false }] };
  const s = asA(() => encrypt(blob, KEY));
  assert.match(s, /^v2:[\w-]+:[\w-]+:[\w-]+$/);
  assert.deepEqual(asA(() => decrypt(s, KEY)), blob);
  assert.notEqual(asA(() => encrypt(blob, KEY)), s, 'fresh IV every time');
  assert.ok(!s.includes('p@ss'));
  // MASTER_KEY from the environment when no key is passed
  const was = process.env.MASTER_KEY;
  process.env.MASTER_KEY = KEY;
  try {
    assert.deepEqual(asA(() => decrypt(asA(() => encrypt(blob)))), blob);
    assert.deepEqual(asA(() => decrypt(s)), blob);
  } finally {
    if (was === undefined) delete process.env.MASTER_KEY;
    else process.env.MASTER_KEY = was;
  }
});

test('a blob of workspace A cannot be opened in workspace B (own key + org id as AAD), nor without a context', () => {
  const s = asA(() => encrypt({ password: 'secret-of-a' }, KEY));
  assert.throws(() => asB(() => decrypt(s, KEY)), 'another workspace');
  assert.deepEqual(asA(() => decrypt(s, KEY)), { password: 'secret-of-a' });
  // no context / system mode: there is no workspace key at all
  assert.throws(() => runDetached(() => decrypt(s, KEY)), /workspace/i);
  assert.throws(() => runDetached(() => encrypt({ a: 1 }, KEY)), /workspace/i);
  assert.throws(() => runAsSystem(() => decrypt(s, KEY)), /workspace/i);
  assert.throws(() => runAsSystem(() => encrypt({ a: 1 }, KEY)), /workspace/i);
  // the two workspaces really use different keys: the same plaintext and IV would not give the same tag.
  // Proven from the outside: B's own blob opens in B and not in A.
  const b = asB(() => encrypt({ password: 'secret-of-b' }, KEY));
  assert.deepEqual(asB(() => decrypt(b, KEY)), { password: 'secret-of-b' });
  assert.throws(() => asA(() => decrypt(b, KEY)));
});

test('tamper detection', () => {
  const s = asA(() => encrypt({ password: 'secret' }, KEY));
  const [v, iv, tag, ct] = s.split(':');
  assert.throws(() => asA(() => decrypt([v, iv, tag, flip(ct)].join(':'), KEY)));
  assert.throws(() => asA(() => decrypt([v, iv, flip(tag), ct].join(':'), KEY)));
  assert.throws(() => asA(() => decrypt([v, flip(iv), tag, ct].join(':'), KEY)));
  assert.throws(() => asA(() => decrypt(s, OTHER)), 'wrong key');
  assert.throws(() => asA(() => decrypt('garbage', KEY)));
  // no truncated GCM tags (a 4-byte tag would be guessable)
  const short = Buffer.from(tag, 'base64url').subarray(0, 4).toString('base64url');
  assert.throws(() => asA(() => decrypt([v, iv, short, ct].join(':'), KEY)), /tag/);
  // there is no v1 format any more, and a relabelled blob does not open
  assert.throws(() => asA(() => decrypt(['v1', iv, tag, ct].join(':'), KEY)), /format/);
  assert.throws(() => asA(() => decrypt(['s2', iv, tag, ct].join(':'), KEY)), /format/);
});

test('system secrets: s2 blobs need no workspace and are a different key space', () => {
  const s = runDetached(() => encryptSystem({ token: 'deploy-wide' }, KEY));
  assert.match(s, /^s2:[\w-]+:[\w-]+:[\w-]+$/);
  assert.deepEqual(runDetached(() => decryptSystem(s, KEY)), { token: 'deploy-wide' });
  assert.deepEqual(asA(() => decryptSystem(s, KEY)), { token: 'deploy-wide' });
  assert.throws(() => decryptSystem(s, OTHER));
  assert.throws(() => asA(() => decrypt(s, KEY)), /format/, 'a system blob is not a workspace blob');
  const [, iv, tag, ct] = s.split(':');
  assert.throws(() => asA(() => decrypt(['v2', iv, tag, ct].join(':'), KEY)), 'relabelled as a workspace blob');
  const w = asA(() => encrypt({ p: 1 }, KEY));
  assert.throws(() => decryptSystem(w, KEY), /format/);
  assert.throws(() => decryptSystem(['s2', ...w.split(':').slice(1)].join(':'), KEY), 'a workspace blob relabelled as system');
});

test('rejects a bad master key', () => {
  assert.throws(() => asA(() => encrypt({}, Buffer.alloc(16).toString('base64'))));
  assert.throws(() => encryptSystem({}, Buffer.alloc(16).toString('base64')));
});

test('hashKey is stable, peppered and hex', () => {
  const a = hashKey('cv_ad_abc', 'pepper1');
  assert.equal(a, hashKey('cv_ad_abc', 'pepper1'));
  assert.notEqual(a, hashKey('cv_ad_abc', 'pepper2'));
  assert.notEqual(a, hashKey('cv_ad_abd', 'pepper1'));
  assert.match(a, /^[0-9a-f]{64}$/);
});

test('raw key format', () => {
  assert.match(newRawKey('admin'), /^cv_ad_[0-9A-Za-z]{24}$/);
  assert.match(newRawKey('team'), /^cv_tm_[0-9A-Za-z]{24}$/);
  assert.notEqual(newRawKey('team'), newRawKey('team'));
});

test('maskEmail', () => {
  assert.equal(maskEmail('calm.reads@gmail.com'), 'calm.r****@gmail.com');
  assert.equal(maskEmail(''), '');
});
