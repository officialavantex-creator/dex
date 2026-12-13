// Database round trips per request (2026-12-12). Every tab felt slow because each request made several round
// trips ONE AFTER THE OTHER before and inside its route. These tests pin what was reached, so it cannot creep back:
//   calls  = round trips the request made (lib/reqctx.js countDb, the number Server-Timing reports)
//   stages = round trips it had to WAIT for one after the other (calls started together count once)
// They also pin what must not have changed: revocation and suspension inside the documented cache windows.
import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { setTestEnv, mockDb, call, makeOrg } from './helpers.js';

setTestEnv();
const { db } = await import('../lib/db.js');
const auth = await import('../lib/auth.js');
const orgs = await import('../lib/orgs.js');
const tenant = await import('../lib/tenant.js');
const reqctx = await import('../lib/reqctx.js');
const H = await import('../lib/handler.js');

describe('latency: database round trips per request', () => {
  let tables;
  let A;
  let stages;
  let log; // tables asked, in order
  const cold = () => {
    auth.invalidateKey();
    auth.invalidateSession();
    orgs.invalidateOrg(); // also every per-workspace cache (settings, rate state)
  };
  /** Wraps the in-memory database: calls started in the same moment share one stage, as parallel requests share
   *  one wait on the network. */
  const instrument = () => {
    let batch = null;
    const tick = () => {
      if (!batch) {
        stages++;
        batch = new Promise((res) => setTimeout(() => { batch = null; res(); }, 3));
      }
      return batch;
    };
    for (const m of ['select', 'count', 'insert', 'update', 'remove', 'rpc']) {
      const f = db[m];
      db[m] = async (...a) => {
        log.push(a[0]);
        await tick();
        return f(...a);
      };
    }
    db.selectAll = db.select;
    db.one = async (n, q) => (await db.select(n, q))[0] || null;
  };
  /** One request -> { status, json, calls, stages, tables }. calls comes from the Server-Timing header. */
  const get = async (url, who = A, method = 'GET', body = undefined) => {
    stages = 0;
    log = [];
    const r = await call(H.handleRequest, { method, url, body, headers: who.headers });
    const m = /db;desc="(\d+) db calls"/.exec(r.headers['Server-Timing'] || '');
    return { status: r.status, json: r.json, headers: r.headers, calls: m ? Number(m[1]) : null, stages, tables: log };
  };

  beforeEach(() => {
    process.env.DEBUG_TIMING = '1';
    cold();
    tenant.dropOrgCache();
    tables = mockDb(db, {});
    A = makeOrg(tables, 'Alpha');
    const team = A.addTeam('Blue');
    const now = new Date().toISOString();
    for (let i = 0; i < 6; i++) {
      const gid = crypto.randomUUID();
      const cid = crypto.randomUUID();
      (tables.cv_gmails ||= []).push({ id: gid, org_id: A.id, team_id: team.id, email: `g${i}@gmail.com`, status: 'in_use', channel_id: cid, created_at: now });
      (tables.cv_channels ||= []).push({ id: cid, org_id: A.id, team_id: team.id, title: `Ch ${i}`, status: 'active', gmail_id: gid, created_at: now, subs: 10, views: 100, videos: 3 });
      (tables.cv_alerts ||= []).push({ id: crypto.randomUUID(), org_id: A.id, channel_id: cid, kind: 'no_upload', severity: 'warn', created_at: now, handled_at: null });
    }
    instrument();
  });
  afterEach(() => {
    delete process.env.DEBUG_TIMING;
  });

  test('before the route: a cold request finds its session, key and workspace in ONE round trip; a warm one in none', async () => {
    const c = await get('/api/settings');
    assert.equal(c.status, 200);
    assert.deepEqual(c.tables, ['cv_sessions', 'cv_settings'], 'session + key + workspace in one select, then the route\'s own read');
    assert.deepEqual([c.calls, c.stages], [2, 2]);
    const w = await get('/api/settings');
    assert.deepEqual([w.status, w.calls, w.stages], [200, 0, 0], 'caches warm: no database at all, the rate limit included');
  });

  test('GET /api/channels with warm caches: at most 5 round trips, all at once (was 6 in 2 steps)', async () => {
    assert.equal((await get('/api/channels')).status, 200);
    const w = await get('/api/channels');
    assert.equal(w.status, 200);
    assert.equal(w.json.channels?.length ?? w.json.length, 6);
    assert.ok(w.calls <= 5, `GET /api/channels made ${w.calls} database calls (bound: 5): ${w.tables.join(', ')}`);
    assert.ok(w.stages <= 1, `GET /api/channels waited ${w.stages} times one after the other (bound: 1)`);
    assert.ok(!w.tables.some((t) => ['cv_sessions', 'cv_keys', 'cv_orgs', 'cv_settings', 'cv_rate', 'cv_accounts'].includes(t)) && !w.tables.some((t) => t.startsWith('rpc/')), `nothing before the route: ${w.tables.join(', ')}`);
    assert.equal(w.tables.filter((t) => t === 'cv_stats').length, 1, 'the list and its ranks share one read of the stats');
  });

  test('the other heavy pages, warm: bounded calls and steps', async () => {
    // [url, calls, stages] reached on 2026-12-12 (before: overview 19 / 6, gmails 14 / 5, alerts 8 / 2, session 0 / 0)
    for (const [url, maxCalls, maxStages] of [['/api/overview', 17, 1], ['/api/gmails', 14, 2], ['/api/alerts', 7, 1], ['/api/session', 0, 0]]) {
      assert.equal((await get(url)).status, 200, url);
      const w = await get(url);
      assert.equal(w.status, 200, url);
      assert.ok(w.calls <= maxCalls, `${url}: ${w.calls} database calls (bound: ${maxCalls})`);
      assert.ok(w.stages <= maxStages, `${url}: ${w.stages} steps one after the other (bound: ${maxStages})`);
      assert.ok(w.tables.filter((t) => t === 'cv_teams').length <= 1, `${url}: the teams are read once per request`);
    }
  });

  test('cold: channels 6 calls in 2 steps, overview in 3 steps (was 9 in 5, and 10 steps)', async () => {
    for (const [url, maxCalls, maxStages] of [['/api/channels', 6, 2], ['/api/overview', 19, 3], ['/api/gmails', 16, 4], ['/api/alerts', 9, 3], ['/api/session', 2, 2]]) {
      cold();
      const c = await get(url);
      assert.equal(c.status, 200, url);
      assert.ok(c.calls <= maxCalls && c.stages <= maxStages, `${url} cold: ${c.calls} calls in ${c.stages} steps (bounds: ${maxCalls}, ${maxStages})`);
    }
  });

  test('requests that arrive together (one page load) share one session lookup', async () => {
    stages = 0;
    log = [];
    const all = await Promise.all(['/api/settings', '/api/settings', '/api/settings', '/api/settings'].map((url) => call(H.handleRequest, { url, headers: A.headers })));
    assert.deepEqual(all.map((r) => r.status), [200, 200, 200, 200]);
    assert.equal(log.filter((t) => t === 'cv_sessions').length, 1);
    assert.ok(!log.includes('cv_keys') && !log.includes('cv_orgs'));
  });

  test('Server-Timing: only with DEBUG_TIMING=1, numbers only', async () => {
    const on = await get('/api/settings');
    assert.match(on.headers['Server-Timing'], /^total;dur=\d+(\.\d)?, db;desc="\d+ db calls"$/);
    delete process.env.DEBUG_TIMING;
    const off = await call(H.handleRequest, { url: '/api/settings', headers: A.headers });
    assert.equal(off.status, 200);
    assert.ok(!('Server-Timing' in off.headers), 'off by default');
    const err = await call(H.handleRequest, { url: '/api/settings' });
    assert.ok(err.status === 401 && !('Server-Timing' in err.headers));
  });
});

describe('latency: what the shortcuts must not change', () => {
  let tables;
  let A;
  let B;
  const api = (who, url, method = 'GET', body = undefined) => call(H.handleRequest, { method, url, body, headers: who.headers });
  beforeEach((t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2027, 0, 10, 12, 0, 0) });
    auth.invalidateKey();
    auth.invalidateSession();
    orgs.invalidateOrg();
    tenant.dropOrgCache();
    tables = mockDb(db, {});
    A = makeOrg(tables, 'Alpha');
    B = makeOrg(tables, 'Bravo');
    // sessions made by makeOrg expire an hour after the REAL clock: give them the mocked one
    for (const s of tables.cv_sessions) s.expires_at = new Date(Date.now() + 3600e3).toISOString();
  });
  const cookieOf = (o) => {
    const sid = crypto.randomUUID();
    const exp = Math.floor(Date.now() / 1000) + 3600;
    tables.cv_sessions.push({ id: sid, org_id: o.id, key_id: o.adminKey.id, expires_at: new Date(exp * 1000).toISOString(), revoked_at: null });
    return { headers: { cookie: `cv_s=${auth.signCookie(sid, exp)}` }, sid };
  };

  test('a revoked session and a revoked key stop working within 20 s on an instance that had them cached', async (t) => {
    const s = cookieOf(A);
    assert.equal((await api(s, '/api/settings')).status, 200);
    tables.cv_sessions.find((x) => x.id === s.sid).revoked_at = new Date().toISOString(); // revoked by ANOTHER instance
    t.mock.timers.tick(19000);
    assert.equal((await api(s, '/api/settings')).status, 200, 'inside the documented 20 s window');
    t.mock.timers.tick(1001);
    assert.equal((await api(s, '/api/settings')).status, 401, 'after 20 s the row is read again');

    const s2 = cookieOf(A);
    assert.equal((await api(s2, '/api/settings')).status, 200);
    tables.cv_keys.find((k) => k.id === A.adminKey.id).revoked_at = new Date().toISOString();
    t.mock.timers.tick(20001);
    assert.equal((await api(s2, '/api/settings')).status, 401, 'the key row is re-read with the session');
  });

  test('a suspended workspace is refused within 15 s; on the instance that suspended it, at once', async (t) => {
    const s = cookieOf(A);
    assert.equal((await api(s, '/api/settings')).status, 200);
    tables.cv_orgs.find((o) => o.id === A.id).status = 'suspended';
    t.mock.timers.tick(14000);
    assert.equal((await api(s, '/api/settings')).status, 200, 'inside the documented 15 s window');
    t.mock.timers.tick(1001);
    const r = await api(s, '/api/settings');
    assert.deepEqual([r.status, r.json.error], [403, 'workspace_suspended']);
    // and a session that is NOT cached finds the workspace row in the same select: suspended from its first request
    auth.invalidateSession();
    orgs.invalidateOrg();
    assert.equal((await api(cookieOf(A), '/api/settings')).status, 403);
    assert.equal((await api(cookieOf(B), '/api/settings')).status, 200, 'the other workspace is untouched');
  });

  test('the workspace row the session lookup brings is the session\'s own; a session never crosses workspaces', async () => {
    const s = cookieOf(A);
    tables.cv_sessions.find((x) => x.id === s.sid).org_id = B.id; // a row that names another workspace than its key
    assert.equal((await api(s, '/api/settings')).status, 401);
    const b = await api(B, '/api/session');
    assert.equal(b.json.org.id, B.id);
    const a = await api(A, '/api/session');
    assert.equal(a.json.org.id, A.id);
  });

  test('the request memo: on for a read, off for a write, never shared between workspaces or requests', async () => {
    let loads = 0;
    const load = () => reqctx.memo('thing', async () => ++loads);
    assert.equal(await load(), 1, 'outside a request: no memo');
    assert.equal(await load(), 2);
    await reqctx.runRequest(async () => {
      assert.deepEqual([await A.run(load), await A.run(load)], [3, 4], 'a request that did not turn it on (a write, a cron) reads fresh');
      reqctx.enableMemo();
      assert.deepEqual([await A.run(load), await A.run(load)], [5, 5], 'a read-only request reads once');
      assert.equal(await B.run(load), 6, 'another workspace never gets that value');
      assert.equal(await tenant.runAsSystem(load), 7, 'nor does system mode');
      reqctx.forget('thing');
      assert.equal(await A.run(load), 8);
      await assert.rejects(A.run(() => reqctx.memo('bad', async () => { throw new Error('x'); })));
      assert.equal(await A.run(() => reqctx.memo('bad', async () => 'second try')), 'second try', 'a failed load is not kept');
    });
    await reqctx.runRequest(async () => {
      reqctx.enableMemo();
      assert.equal(await A.run(load), 9, 'the next request starts empty');
    });
    // a write through the API then a read: the team made by POST is in the next GET
    assert.ok([200, 201].includes((await api(A, '/api/teams', 'POST', { name: 'Green' })).status));
    assert.ok((await api(A, '/api/teams')).json.teams.some((x) => x.name === 'Green'));
  });

  test('the rate limit costs no round trip on an ordinary read; a write and every 10th read ask the shared counter', async () => {
    const rpc = [];
    const real = db.rpc;
    db.rpc = async (fn, args) => {
      rpc.push(fn);
      return real(fn, args);
    };
    for (let i = 0; i < 9; i++) assert.equal((await api(A, '/api/settings')).status, 200);
    assert.equal(rpc.length, 0, '9 reads: memory only');
    assert.equal((await api(A, '/api/settings')).status, 200);
    assert.equal(rpc.filter((f) => f === 'cv_rate_hit').length, 3, 'the 10th read flushes the three scopes in one go');
    rpc.length = 0;
    await api(A, '/api/teams', 'POST', { name: 'Red' });
    assert.ok(rpc.filter((f) => f === 'cv_rate_hit').length >= 3, 'every state-changing request is counted');
  });

  test('a database that refuses the combined select: one read per row as before, and it is not asked again', async () => {
    tables.__noEmbed = true;
    const seen = [];
    for (const m of ['select', 'rpc']) {
      const f = db[m];
      db[m] = async (...a) => { seen.push(a[0]); return f(...a); };
    }
    db.one = async (n, q) => (await db.select(n, q))[0] || null;
    const get = async (url) => { seen.length = 0; const r = await api(A, url); return { status: r.status, tables: [...seen] }; };
    const cold = () => { auth.invalidateKey(); auth.invalidateSession(); orgs.invalidateOrg(); };
    const c = await get('/api/settings');
    assert.equal(c.status, 200);
    assert.deepEqual(c.tables, ['cv_sessions', 'cv_sessions', 'cv_keys', 'cv_orgs', 'cv_settings']);
    cold();
    assert.deepEqual((await get('/api/settings')).tables, ['cv_sessions', 'cv_keys', 'cv_orgs', 'cv_settings'], 'remembered for this instance');
    // the flag is module state of lib/auth.js (one boolean): this test is the LAST of the file for that reason
  });
});
