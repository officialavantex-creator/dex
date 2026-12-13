// POST /api/logout must work whatever the workspace's state is: the "workspace suspended / deleted" screen has a
// Sign out button, and every other route answers 403 there (SECURITY.md, 5.1 steps 4 and 6).
import { describe, test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { setTestEnv, mockDb, call, makeOrg } from './helpers.js';

setTestEnv();
const { db } = await import('../lib/db.js');
const auth = await import('../lib/auth.js');
const orgs = await import('../lib/orgs.js');
const { handleRequest, invalidateSettings } = await import('../lib/handler.js');

describe('sign out from a blocked workspace', () => {
  let tables;
  let A;
  const sessionRow = () => tables.cv_sessions.find((s) => s.org_id === A.id);
  const block = (status) => {
    const row = tables.cv_orgs.find((o) => o.id === A.id);
    row.status = status;
    if (status === 'deleted') row.deleted_at = new Date().toISOString();
    if (status === 'suspended') row.suspended_at = new Date().toISOString();
    orgs.invalidateOrg();
  };
  const cleared = (r) => /^cv_s=;/.test(String(r.headers['Set-Cookie'])) && /Max-Age=0/i.test(String(r.headers['Set-Cookie']));

  beforeEach(() => {
    auth.invalidateKey();
    auth.invalidateSession();
    orgs.invalidateOrg();
    invalidateSettings();
    tables = mockDb(db, { cv_activity: [], cv_settings: [] });
    A = makeOrg(tables, 'Alpha');
  });

  for (const [status, error] of [['suspended', 'workspace_suspended'], ['deleted', 'workspace_deleted']]) {
    test(`${status}: every route is 403, logout is 200, clears the cookie and ends the session`, async () => {
      assert.equal((await call(handleRequest, { url: '/api/overview', headers: A.headers })).status, 200);
      block(status);
      for (const url of ['/api/session', '/api/overview', '/api/channels']) {
        const r = await call(handleRequest, { url, headers: A.headers });
        assert.deepEqual([r.status, r.json], [403, { error }], url);
      }
      assert.equal(sessionRow().revoked_at, null);
      const out = await call(handleRequest, { method: 'POST', url: '/api/logout', headers: A.headers });
      assert.deepEqual([out.status, out.json], [200, { ok: true }]);
      assert.ok(cleared(out), `Set-Cookie: ${out.headers['Set-Cookie']}`);
      assert.ok(sessionRow().revoked_at, 'the session row is revoked');
      // the copied cookie is dead: the caller is simply signed out now (no longer "blocked")
      assert.deepEqual((await call(handleRequest, { url: '/api/session', headers: A.headers })).json, { authed: false });
      assert.equal((await call(handleRequest, { url: '/api/overview', headers: A.headers })).status, 401);
      // a second click is harmless
      assert.equal((await call(handleRequest, { method: 'POST', url: '/api/logout', headers: A.headers })).status, 200);
    });
  }

  test('a workspace that was erased (no row left): logout still answers 200 and clears the cookie', async () => {
    tables.cv_orgs.splice(tables.cv_orgs.findIndex((o) => o.id === A.id), 1);
    orgs.invalidateOrg();
    assert.equal((await call(handleRequest, { url: '/api/session', headers: A.headers })).status, 403);
    const out = await call(handleRequest, { method: 'POST', url: '/api/logout', headers: A.headers });
    assert.deepEqual([out.status, out.json, cleared(out)], [200, { ok: true }, true]);
    // ... and when its sessions and keys went with it (on delete cascade)
    tables.cv_sessions.length = 0;
    tables.cv_keys.length = 0;
    auth.invalidateKey();
    auth.invalidateSession();
    const gone = await call(handleRequest, { method: 'POST', url: '/api/logout', headers: A.headers });
    assert.deepEqual([gone.status, gone.json, cleared(gone)], [200, { ok: true }, true]);
  });

  test('the cookie is cleared even when the session row cannot be written; no cookie at all is fine too', async () => {
    block('suspended');
    const update = db.update;
    db.update = async (name, ...rest) => {
      if (name === 'cv_sessions') throw new Error('database is down');
      return update(name, ...rest);
    };
    const out = await call(handleRequest, { method: 'POST', url: '/api/logout', headers: A.headers });
    assert.deepEqual([out.status, out.json, cleared(out)], [200, { ok: true }, true]);
    db.update = update;
    const anon = await call(handleRequest, { method: 'POST', url: '/api/logout' });
    assert.deepEqual([anon.status, anon.json, cleared(anon)], [200, { ok: true }, true]);
  });

  test('logout keeps the same-origin check (a foreign page cannot sign somebody out)', async () => {
    block('suspended');
    const r = await call(handleRequest, { method: 'POST', url: '/api/logout', headers: { ...A.headers, origin: 'https://evil.example' } });
    assert.deepEqual([r.status, r.json], [403, { error: 'bad_origin' }]);
    assert.equal(sessionRow().revoked_at, null);
  });
});
