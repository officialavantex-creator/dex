// lib/db.js request(): what really leaves the process for PostgREST. global fetch is stubbed and the exact URL,
// headers and body are checked for every method in workspace mode, in system mode and for the refused cases
// (where fetch must not be called at all). Uses the untouched db methods (REAL_DB), not the in-memory mock.
import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { setTestEnv, REAL_DB as db } from './helpers.js';

setTestEnv();
const { TenantError, scopeRequest } = await import('../lib/db.js');
const { runAsOrg, runAsSystem, runDetached } = await import('../lib/tenant.js');

const ORG = '11111111-aaaa-4111-8111-111111111111';
const OTHER = '22222222-bbbb-4222-8222-222222222222';
const BASE = 'http://mock.invalid/rest/v1/';
const SECRET = 'test-db-app-secret-0123456789abcdef';

describe('db request rewriting', () => {
  const realFetch = globalThis.fetch;
  let calls;
  let reply;
  beforeEach(() => {
    calls = [];
    reply = { status: 200, body: '[]', headers: {} };
    globalThis.fetch = async (url, opts = {}) => {
      calls.push({ url: String(url), method: opts.method, headers: { ...opts.headers }, body: opts.body === undefined ? undefined : JSON.parse(opts.body) });
      return new Response(opts.method === 'HEAD' ? null : reply.body, { status: reply.status, headers: reply.headers });
    };
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
  });
  const asOrg = (fn) => runAsOrg(ORG, fn);
  const last = () => calls.at(-1);
  const q = (c = last()) => c.url.slice(BASE.length);
  const WORKSPACE_HEADERS = { apikey: 'mock', Authorization: 'Bearer mock', 'x-cv-org': ORG, 'x-cv-secret': SECRET };
  const SYSTEM_HEADERS = { apikey: 'mock', Authorization: 'Bearer mock', 'x-cv-mode': 'system', 'x-cv-secret': SECRET };

  test('GET: the workspace filter is appended, whatever the query already holds', async () => {
    await asOrg(() => db.select('cv_channels'));
    assert.equal(q(), `cv_channels?select=*&org_id=eq.${ORG}`);
    assert.equal(last().method, 'GET');
    assert.deepEqual(last().headers, WORKSPACE_HEADERS);
    assert.equal(last().body, undefined);

    await asOrg(() => db.select('cv_channels', 'select=id,title&team_id=eq.t1&archived_at=is.null&order=created_at.desc&limit=5'));
    assert.equal(q(), `cv_channels?select=id,title&team_id=eq.t1&archived_at=is.null&order=created_at.desc&limit=5&org_id=eq.${ORG}`);

    // or= / and= groups: the workspace filter is a separate top-level parameter, so it is ANDed with the group
    await asOrg(() => db.select('cv_gmails', 'select=*&or=(status.eq.free,team_id.is.null)&and=(has_2fa.is.true,backup_left.gt.0)'));
    assert.equal(q(), `cv_gmails?select=*&or=(status.eq.free,team_id.is.null)&and=(has_2fa.is.true,backup_left.gt.0)&org_id=eq.${ORG}`);

    // embedded resources are pinned too
    await asOrg(() => db.select('cv_stats', 'select=day,subs,cv_channels!inner(team_id)&cv_channels.team_id=eq.t1&day=gte.2026-01-01&order=day.asc'));
    assert.equal(q(), `cv_stats?select=day,subs,cv_channels!inner(team_id)&cv_channels.team_id=eq.t1&day=gte.2026-01-01&order=day.asc&cv_channels.org_id=eq.${ORG}&org_id=eq.${ORG}`);
    await asOrg(() => db.select('cv_alerts', 'select=*,ch:cv_channels(id,title),cv_teams(name)'));
    assert.equal(q(), `cv_alerts?select=*,ch:cv_channels(id,title),cv_teams(name)&ch.org_id=eq.${ORG}&cv_teams.org_id=eq.${ORG}&org_id=eq.${ORG}`);

    // the caller's own redundant filter is not doubled
    await asOrg(() => db.select('cv_channels', `select=*&org_id=eq.${ORG}&id=eq.x`));
    assert.equal(q(), `cv_channels?select=*&id=eq.x&org_id=eq.${ORG}`);
    await asOrg(() => db.select('cv_channels', `select=*&org_id=eq.${ORG.toUpperCase()}`));
    assert.equal(q(), `cv_channels?select=*&org_id=eq.${ORG}`);

    // selectAll pages with Range and keeps the same pinning; a caller header never replaces the context headers
    reply.body = JSON.stringify([{ id: 1 }]);
    await asOrg(() => db.selectAll('cv_activity', 'select=*&order=id.asc'));
    assert.equal(q(), `cv_activity?select=*&order=id.asc&org_id=eq.${ORG}`);
    assert.deepEqual(last().headers, { ...WORKSPACE_HEADERS, Range: '0-999' });
    assert.equal(calls.length, 8);
  });

  test('HEAD (count), PATCH and DELETE are pinned the same way', async () => {
    reply.headers = { 'content-range': '0-0/42' };
    assert.equal(await asOrg(() => db.count('cv_gmails', 'status=eq.free')), 42);
    assert.equal(q(), `cv_gmails?select=*&status=eq.free&org_id=eq.${ORG}`);
    assert.deepEqual([last().method, last().headers], ['HEAD', { ...WORKSPACE_HEADERS, Prefer: 'count=exact' }]);
    await asOrg(() => db.count('cv_gmails'));
    assert.equal(q(), `cv_gmails?select=*&org_id=eq.${ORG}`);

    await asOrg(() => db.update('cv_channels', { id: 'c1', archived_at: null }, { title: 'New', org_id: ORG }));
    assert.equal(q(), `cv_channels?id=eq.c1&archived_at=is.null&org_id=eq.${ORG}`);
    assert.equal(last().method, 'PATCH');
    assert.deepEqual(last().body, { title: 'New' }, 'org_id never travels in a patch');
    assert.deepEqual(last().headers, { ...WORKSPACE_HEADERS, 'Content-Type': 'application/json', Prefer: 'return=representation' });
    await asOrg(() => db.update('cv_sessions', 'key_id=eq.k1&id=neq.s1&revoked_at=is.null', { revoked_at: 'now' }));
    assert.equal(q(), `cv_sessions?key_id=eq.k1&id=neq.s1&revoked_at=is.null&org_id=eq.${ORG}`);

    await asOrg(() => db.remove('cv_channels', { id: 'c1' }));
    assert.equal(q(), `cv_channels?id=eq.c1&org_id=eq.${ORG}`);
    assert.deepEqual([last().method, last().body, last().headers], ['DELETE', undefined, { ...WORKSPACE_HEADERS, Prefer: 'return=representation' }]);
    await asOrg(() => db.remove('cv_nexlev_pending', 'created_at=lt.2026-01-01T00%3A00%3A00.000Z'));
    assert.equal(q(), `cv_nexlev_pending?created_at=lt.2026-01-01T00%3A00%3A00.000Z&org_id=eq.${ORG}`);

    // a change without any filter would hit every row of the workspace: refused before the request
    const n = calls.length;
    await assert.rejects(asOrg(() => db.update('cv_channels', '', { title: 'x' })), /without a filter/);
    await assert.rejects(asOrg(() => db.update('cv_channels', {}, { title: 'x' })), /without a filter/);
    await assert.rejects(asOrg(() => db.remove('cv_channels', '')), /without a filter/);
    assert.equal(calls.length, n);
  });

  test('POST: every row is stamped; an upsert target starts with org_id', async () => {
    await asOrg(() => db.insert('cv_teams', { name: 'One' }));
    assert.equal(q(), 'cv_teams');
    assert.deepEqual(last().body, { name: 'One', org_id: ORG });
    assert.deepEqual(last().headers, { ...WORKSPACE_HEADERS, 'Content-Type': 'application/json', Prefer: 'return=representation' });

    const rows = [{ name: 'a' }, { name: 'b', org_id: ORG }, { name: 'c', org_id: null }, { name: 'd', org_id: undefined }];
    await asOrg(() => db.insert('cv_teams', rows, { returning: false }));
    assert.deepEqual(last().body, [{ name: 'a', org_id: ORG }, { name: 'b', org_id: ORG }, { name: 'c', org_id: ORG }, { name: 'd', org_id: ORG }]);
    assert.equal(last().headers.Prefer, 'return=minimal');
    assert.deepEqual(rows[0], { name: 'a' }, 'the caller\'s objects are not changed');

    await asOrg(() => db.insert('cv_settings', { k: 'security', v: { a: 1 } }, { upsert: true, onConflict: 'k', returning: false }));
    assert.equal(q(), 'cv_settings?on_conflict=org_id,k');
    assert.deepEqual(last().body, { k: 'security', v: { a: 1 }, org_id: ORG });
    assert.equal(last().headers.Prefer, 'return=minimal,resolution=merge-duplicates');
    await asOrg(() => db.insert('cv_stats', [{ channel_id: 'c1', day: '2026-01-01' }], { upsert: true, onConflict: 'channel_id,day' }));
    assert.equal(q(), 'cv_stats?on_conflict=org_id,channel_id,day');
    await asOrg(() => db.insert('cv_stats', [{ channel_id: 'c1', day: '2026-01-01' }], { upsert: true, onConflict: 'org_id,channel_id,day' }));
    assert.equal(q(), 'cv_stats?on_conflict=org_id,channel_id,day', 'already there: not added twice');
  });

  test('system mode: nothing is rewritten, the mode header replaces the workspace header', async () => {
    await runAsSystem(() => db.select('cv_keys', 'select=*&key_hash=eq.abc'));
    assert.equal(q(), 'cv_keys?select=*&key_hash=eq.abc');
    assert.deepEqual(last().headers, SYSTEM_HEADERS);
    assert.equal(last().headers['x-cv-org'], undefined, 'system + a workspace header together is not system for Postgres');
    await runAsSystem(() => db.select('cv_orgs', 'select=id&status=eq.active'));
    assert.equal(q(), 'cv_orgs?select=id&status=eq.active');
    await runAsSystem(() => db.select('cv_channels', `select=*&org_id=eq.${OTHER}`));
    assert.equal(q(), `cv_channels?select=*&org_id=eq.${OTHER}`, 'system mode may name a workspace');
    await runAsSystem(() => db.insert('cv_login_attempts', { ip: '1.1.1.1', ident: 'key', ok: false }, { returning: false }));
    assert.deepEqual([q(), last().body], ['cv_login_attempts', { ip: '1.1.1.1', ident: 'key', ok: false }]);
    await runAsSystem(() => db.insert('cv_policy_pages', [{ url: 'u', title: 't' }], { upsert: true, onConflict: 'url' }));
    assert.equal(q(), 'cv_policy_pages?on_conflict=url');
    await runAsSystem(() => db.insert('cv_teams', { name: 'x', org_id: OTHER }));
    assert.deepEqual(last().body, { name: 'x', org_id: OTHER });
    await runAsSystem(() => db.update('cv_orgs', { id: OTHER }, { status: 'suspended' }));
    assert.deepEqual([q(), last().body], [`cv_orgs?id=eq.${OTHER}`, { status: 'suspended' }]);
    await runAsSystem(() => db.remove('cv_orgs', { id: OTHER }));
    assert.equal(q(), `cv_orgs?id=eq.${OTHER}`);
    const n = calls.length;
    await assert.rejects(runAsSystem(() => db.insert('cv_teams', { name: 'x' })), TenantError);
    await assert.rejects(runAsSystem(() => db.insert('cv_teams', { name: 'x', org_id: 'not-a-uuid' })), TenantError);
    await assert.rejects(runAsSystem(() => db.update('cv_teams', { id: 't1' }, { org_id: ORG })), TenantError);
    await assert.rejects(runAsSystem(() => db.select('users', 'select=*')), TenantError);
    await assert.rejects(runAsSystem(() => db.rpc('anything', {})), TenantError);
    assert.equal(calls.length, n);
  });

  test('shared-read global table and allowed functions from a workspace', async () => {
    await asOrg(() => db.select('cv_policy_pages', 'select=title,changed_at&changed_at=not.is.null'));
    assert.equal(q(), 'cv_policy_pages?select=title,changed_at&changed_at=not.is.null', 'no org filter: the table has no org_id');
    assert.deepEqual(last().headers, WORKSPACE_HEADERS);
    reply.body = '7';
    assert.equal(await asOrg(() => db.rpc('cv_rate_hit', { bucket: 'api', n: 1 })), 7);
    assert.deepEqual([q(), last().method, last().body], ['rpc/cv_rate_hit', 'POST', { bucket: 'api', n: 1 }]);
    assert.deepEqual(last().headers, { ...WORKSPACE_HEADERS, 'Content-Type': 'application/json' });
  });

  test('refused: nothing is sent', async () => {
    const refused = async (fn, why) => {
      await assert.rejects(fn, TenantError, why);
      assert.equal(calls.length, 0, `${why}: a request went out`);
    };
    // no context
    await refused(() => runDetached(() => db.select('cv_channels')), 'no context: select');
    await refused(() => runDetached(() => db.insert('cv_teams', { name: 'x' })), 'no context: insert');
    await refused(() => runDetached(() => db.update('cv_teams', { id: 't' }, { name: 'x' })), 'no context: update');
    await refused(() => runDetached(() => db.remove('cv_teams', { id: 't' })), 'no context: remove');
    await refused(() => runDetached(() => db.count('cv_teams')), 'no context: count');
    await refused(() => runDetached(() => db.rpc('cv_rate_hit')), 'no context: rpc');
    // another workspace named in a filter, a group, an embed or a row
    await refused(() => asOrg(() => db.select('cv_channels', `select=*&org_id=eq.${OTHER}`)), 'filter');
    await refused(() => asOrg(() => db.select('cv_channels', `select=*&org_id=in.(${ORG},${OTHER})`)), 'in list');
    await refused(() => asOrg(() => db.select('cv_channels', `select=*&org_id=neq.${ORG}`)), 'neq');
    await refused(() => asOrg(() => db.select('cv_channels', 'select=*&org_id=is.null')), 'is null');
    await refused(() => asOrg(() => db.select('cv_channels', `select=*&or=(org_id.eq.${OTHER},id.eq.x)`)), 'or group');
    await refused(() => asOrg(() => db.select('cv_channels', `select=*&not.and=(org_id.eq.${ORG})`)), 'not.and group');
    await refused(() => asOrg(() => db.select('cv_channels', `select=*&title=eq.x&org%5Fid=eq.${OTHER}`)), 'encoded name');
    await refused(() => asOrg(() => db.select('cv_stats', `select=*,cv_channels!inner(id)&cv_channels.org_id=eq.${OTHER}`)), 'embed filter');
    await refused(() => asOrg(() => db.select('cv_channels', 'select=*,cv_orgs(name)')), 'embedding a global table');
    await refused(() => asOrg(() => db.count('cv_channels', `org_id=eq.${OTHER}`)), 'count');
    await refused(() => asOrg(() => db.update('cv_channels', `id=eq.c1&org_id=eq.${OTHER}`, { title: 'x' })), 'update filter');
    await refused(() => asOrg(() => db.update('cv_channels', { id: 'c1' }, { org_id: OTHER })), 'update body');
    await refused(() => asOrg(() => db.update('cv_channels', { id: 'c1' }, { org_id: null })), 'update body null');
    await refused(() => asOrg(() => db.remove('cv_channels', `org_id=eq.${OTHER}`)), 'delete filter');
    await refused(() => asOrg(() => db.insert('cv_teams', { name: 'x', org_id: OTHER })), 'insert row');
    await refused(() => asOrg(() => db.insert('cv_teams', [{ name: 'ok' }, { name: 'x', org_id: OTHER }])), 'insert rows');
    await refused(() => asOrg(() => db.insert('cv_teams', [{ name: 'ok' }, null])), 'a row that is not an object');
    await refused(() => asOrg(() => db.insert('cv_teams', undefined)), 'no rows');
    // a value that smuggles a second parameter (a caller forgot enc()): it shows up as an org_id filter and is refused
    await refused(() => asOrg(() => db.select('cv_channels', `select=*&title=eq.${'x&org_id=eq.' + OTHER}`)), 'injected parameter');
    // global tables from a workspace
    for (const t of ['cv_orgs', 'cv_accounts', 'cv_invites', 'cv_login_attempts', 'cv_nexlev_clients', 'cv_setup']) {
      await refused(() => asOrg(() => db.select(t)), `${t} select`);
      await refused(() => asOrg(() => db.insert(t, { a: 1 })), `${t} insert`);
      await refused(() => asOrg(() => db.update(t, { id: 'x' }, { a: 1 })), `${t} update`);
      await refused(() => asOrg(() => db.remove(t, { id: 'x' })), `${t} remove`);
      await refused(() => asOrg(() => db.count(t)), `${t} count`);
    }
    await refused(() => asOrg(() => db.insert('cv_policy_pages', { url: 'u' })), 'shared-read insert');
    await refused(() => asOrg(() => db.update('cv_policy_pages', { url: 'u' }, { title: 't' })), 'shared-read update');
    await refused(() => asOrg(() => db.remove('cv_policy_pages', { url: 'u' })), 'shared-read remove');
    // names that are not a cv_ table / not an allowed function
    for (const t of ['users', 'auth.users', 'CV_CHANNELS', 'cv_channels?select=*', 'cv_channels/../cv_orgs', 'cv_', ' cv_channels', 'rpc/', '']) {
      await refused(() => asOrg(() => db.select(t)), `table "${t}"`);
    }
    for (const f of ['cv_other', 'cv_rate_hit/../x', 'CV_RATE_HIT', 'cv_rate_hit?x=1', '']) await refused(() => asOrg(() => db.rpc(f)), `rpc "${f}"`);
    await refused(() => asOrg(async () => scopeRequest('GET', 'rpc/cv_rate_hit')), 'rpc is POST only');
    await refused(() => asOrg(async () => scopeRequest('PUT', 'cv_channels', 'id=eq.x', {})), 'PUT');
    // without the database secret nothing is sent either
    const was = process.env.DB_APP_SECRET;
    delete process.env.DB_APP_SECRET;
    try {
      await refused(() => asOrg(() => db.select('cv_channels')), 'DB_APP_SECRET missing');
    } finally {
      process.env.DB_APP_SECRET = was;
    }
  });

  test('scopeRequest is what both the real request and the test database run', () => {
    assert.deepEqual(runAsOrg(ORG, () => scopeRequest('GET', 'cv_channels', 'select=*')), { query: `select=*&org_id=eq.${ORG}`, body: undefined, headers: { 'x-cv-org': ORG } });
    assert.deepEqual(runAsOrg(ORG.toUpperCase(), () => scopeRequest('DELETE', 'cv_channels', 'id=eq.1')).headers, { 'x-cv-org': ORG }, 'the context is always lower case');
    assert.deepEqual(runAsSystem(() => scopeRequest('GET', 'cv_channels', 'select=*')), { query: 'select=*', body: undefined, headers: { 'x-cv-mode': 'system' } });
    assert.throws(() => runDetached(() => scopeRequest('GET', 'cv_channels', 'select=*')), TenantError);
  });

  test('database errors still surface as DbError; reads retry on a network failure, writes do not', async () => {
    reply = { status: 403, body: JSON.stringify({ code: '42501', message: 'new row violates row-level security policy' }), headers: {} };
    await assert.rejects(asOrg(() => db.insert('cv_teams', { name: 'x' })), (e) => e.name !== 'TenantError' && e.status === 403 && e.code === '42501');
    let n = 0;
    globalThis.fetch = async () => {
      n++;
      if (n < 3) throw new Error('socket hang up');
      return new Response('[]', { status: 200 });
    };
    assert.deepEqual(await asOrg(() => db.select('cv_teams')), []);
    assert.equal(n, 3);
    n = 0;
    await assert.rejects(asOrg(() => db.insert('cv_teams', { name: 'x' })), /socket hang up/);
    assert.equal(n, 1);
  });
});
