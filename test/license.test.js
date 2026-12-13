import { test } from 'node:test';
import assert from 'node:assert/strict';
import { licenseStatus, licenseRequired, installId, _resetLicenseCache, LICENSE_SERVER } from '../lib/license.js';

const KEY = 'DEX-ABCD-EFGH-JK23';
const ENV = { DEX_LICENSE_KEY: KEY, SUPABASE_URL: 'https://abc.supabase.co', APP_ORIGIN: 'https://my-dex.example.com' };
const answer = (status) => async () => ({ ok: true, json: async () => ({ status }) });

test('licenseRequired: on Vercel and in npm start only, never inside node --test', () => {
  assert.equal(licenseRequired({ VERCEL: '1', NODE_TEST_CONTEXT: 'child' }), false);
  assert.equal(licenseRequired({ VERCEL: '1' }), true);
  assert.equal(licenseRequired({ DEX_LICENSE_REQUIRED: '1' }), true);
  assert.equal(licenseRequired({}), false);
});

test('no key / wrong shape never calls the server', async () => {
  _resetLicenseCache();
  const boom = async () => { throw new Error('must not be called'); };
  assert.equal(await licenseStatus({ env: { SUPABASE_URL: 'x' }, fetchFn: boom }), 'missing');
  assert.equal(await licenseStatus({ env: { DEX_LICENSE_KEY: 'hello' }, fetchFn: boom }), 'bad_shape');
});

test('sends only key, install hash and host; never the Supabase address or anything else', async () => {
  _resetLicenseCache();
  let sent;
  const st = await licenseStatus({ env: { ...ENV, DB_APP_SECRET: 'x'.repeat(40), MASTER_KEY: 'm' }, fetchFn: async (url, opt) => { sent = { url, body: JSON.parse(opt.body) }; return answer('ok')(); } });
  assert.equal(st, 'ok');
  assert.equal(sent.url, LICENSE_SERVER + '/api/activate');
  assert.deepEqual(Object.keys(sent.body).sort(), ['host', 'install', 'key']);
  assert.equal(sent.body.key, KEY);
  assert.equal(sent.body.host, 'my-dex.example.com');
  assert.match(sent.body.install, /^[a-f0-9]{40}$/);
  assert.ok(!JSON.stringify(sent.body).includes('supabase'));
  assert.equal(sent.body.install, installId(ENV));
});

test('a good answer is cached; a bad one is shown', async () => {
  _resetLicenseCache();
  let calls = 0;
  const f = async () => { calls++; return answer('ok')(); };
  await licenseStatus({ env: ENV, fetchFn: f, now: 1000 });
  await licenseStatus({ env: ENV, fetchFn: f, now: 1000 + 60 * 60 * 1000 });
  assert.equal(calls, 1);
  _resetLicenseCache();
  assert.equal(await licenseStatus({ env: ENV, fetchFn: answer('used_elsewhere') }), 'used_elsewhere');
  _resetLicenseCache();
  assert.equal(await licenseStatus({ env: ENV, fetchFn: answer('revoked') }), 'revoked');
});

test('key server down: the app keeps working', async () => {
  _resetLicenseCache();
  assert.equal(await licenseStatus({ env: ENV, fetchFn: async () => { throw new Error('offline'); } }), 'ok');
  assert.equal(await licenseStatus({ env: ENV, fetchFn: async () => ({ ok: false, json: async () => ({}) }) }), 'ok');
});

test('install id depends on the Supabase address only', () => {
  assert.equal(installId({ SUPABASE_URL: 'https://ABC.supabase.co/' }), installId({ SUPABASE_URL: 'https://abc.supabase.co' }));
  assert.notEqual(installId({ SUPABASE_URL: 'https://abc.supabase.co' }), installId({ SUPABASE_URL: 'https://xyz.supabase.co' }));
});
