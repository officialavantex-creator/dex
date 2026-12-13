// lib/limits.js: request rate (checkRate), daily spend caps (spend), count caps (assertBelow), limitsFor,
// GET /api/limits, purgeRate. Everything is per workspace.
import { describe, test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { setTestEnv, mockDb, call, makeOrg, installRateHit } from './helpers.js';

setTestEnv();
const { db, scopeRequest, TenantError } = await import('../lib/db.js');
const { currentOrg, runDetached, runAsSystem, dropOrgCache } = await import('../lib/tenant.js');
const auth = await import('../lib/auth.js');
const orgs = await import('../lib/orgs.js');
const { handleRequest, invalidateSettings } = await import('../lib/handler.js');
const limits = await import('../lib/limits.js');
const { LimitError, DEFAULT_LIMITS, MAX_LIMITS } = limits;

const T0 = Date.UTC(2027, 0, 10, 12, 0, 0); // a Sunday noon, UTC
const MIN = 60000;
const DAY = 86400000;

const fakeRes = () => ({ headersSent: false, headers: {}, setHeader(k, v) { this.headers[k] = v; } });
const limited = (code, extra = {}) => (e) => {
  assert.ok(e instanceof LimitError, `LimitError expected, got ${e?.name}: ${e?.message}`);
  assert.equal(e.code, code);
  for (const [k, v] of Object.entries(extra)) assert.equal(e[k], v, k);
  return true;
};

describe('limits', () => {
  let tables;
  let calls;
  let A;
  let B;
  beforeEach((t) => {
    t.mock.timers.enable({ apis: ['Date'], now: T0 });
    auth.invalidateKey();
    auth.invalidateSession();
    orgs.invalidateOrg(); // also drops every workspace's in-memory rate state
    invalidateSettings();
    tables = mockDb(db, {});
    calls = installRateHit(db, tables); // the cv_rate_hit mockDb installs, with a log of its calls
    A = makeOrg(tables, 'Alpha', { limits: { apiPerMin: 5, reviewsPerDay: 3, channels: 2 } });
    B = makeOrg(tables, 'Bravo');
  });
  const rate = (o, { key = o.adminKey, ip = '10.0.0.1', method = 'GET', res = fakeRes() } = {}) => o.run(() => limits.checkRate({ org: o.org, key, ip, method, res }));
  const dayRow = (o, bucket) => tables.cv_rate?.find((r) => r.org_id === o.id && r.bucket === `d:${bucket}`)?.n ?? 0;

  test('limitsFor: defaults, a workspace\'s own numbers, upper bounds, junk ignored', () => {
    assert.deepEqual(limits.limitsFor(null), DEFAULT_LIMITS);
    assert.deepEqual(limits.limitsFor({ limits: null }), DEFAULT_LIMITS);
    assert.deepEqual(limits.limitsFor({ limits: [5, 6] }), DEFAULT_LIMITS);
    assert.deepEqual(limits.limitsFor({ limits: { channels: 5, apiPerMin: '10', aiCallsPerDay: 7.9 } }), { ...DEFAULT_LIMITS, channels: 5, apiPerMin: 10, aiCallsPerDay: 7 });
    // not numbers, negative, unknown names: the default stays
    assert.deepEqual(limits.limitsFor({ limits: { teams: -1, keys: 'x', gmails: true, aiKeys: '', nexlevAccounts: NaN, channels: Infinity, unknown: 9, __proto__: { x: 1 } } }), DEFAULT_LIMITS);
    // a typo with too many zeros does not switch a cap off
    const big = limits.limitsFor({ limits: Object.fromEntries(Object.keys(DEFAULT_LIMITS).map((k) => [k, 1e12])) });
    assert.deepEqual(big, MAX_LIMITS);
    assert.deepEqual(Object.keys(MAX_LIMITS).sort(), Object.keys(DEFAULT_LIMITS).sort());
    for (const k of Object.keys(DEFAULT_LIMITS)) assert.ok(MAX_LIMITS[k] >= DEFAULT_LIMITS[k], k);
    assert.equal(limits.limitsFor({ limits: { channels: 0 } }).channels, 0);
  });

  test('assertBelow: the cap of the caller\'s workspace, 409 with limit and max', async () => {
    await A.run(async () => {
      assert.equal(await limits.assertBelow('channels', 0), undefined);
      assert.equal(await limits.assertBelow('channels', 1), undefined);
      await assert.rejects(limits.assertBelow('channels', 2), limited('limit_reached', { status: 409, limit: 'channels', max: 2 }));
      await assert.rejects(limits.assertBelow('channels', 50), limited('limit_reached', { status: 409, max: 2 }));
      assert.equal(await limits.assertBelow('teams', 29), undefined);
      await assert.rejects(limits.assertBelow('teams', 30), limited('limit_reached', { limit: 'teams', max: 30 }));
    });
    // Bravo has the default, Alpha's small cap is not Bravo's
    await B.run(async () => {
      assert.equal(await limits.assertBelow('channels', 299), undefined);
      await assert.rejects(limits.assertBelow('channels', 300), limited('limit_reached', { max: 300 }));
    });
    // a typo is a bug (500), never "allowed"
    for (const kind of ['channel', 'apiPerMin', 'ytFetchPerDay', '', undefined, '__proto__']) {
      await assert.rejects(A.run(() => limits.assertBelow(kind, 0)), (e) => !(e instanceof LimitError) && /unknown kind/.test(e.message), String(kind));
    }
    for (const n of [undefined, null, 'x', -1, NaN]) await assert.rejects(A.run(() => limits.assertBelow('channels', n)), /current count/);
    // no workspace, no answer
    await assert.rejects(runDetached(async () => limits.assertBelow('channels', 0)), TenantError);
    await assert.rejects(runAsSystem(async () => limits.assertBelow('channels', 0)), TenantError);
  });

  test('assertBelow through the handler\'s error mapper: 409 JSON', async () => {
    const routes = await import('../lib/routes/index.js');
    const probe = async (ctx) => {
      if (ctx.path !== '/api/limit-probe') return false;
      await limits.assertBelow('channels', Number(ctx.query.get('n')));
      return ctx.send(200, { ok: true });
    };
    routes.authedRoutes.push(probe);
    try {
      assert.equal((await call(handleRequest, { url: '/api/limit-probe?n=1', headers: A.headers })).status, 200);
      const r = await call(handleRequest, { url: '/api/limit-probe?n=2', headers: A.headers });
      assert.deepEqual([r.status, r.json], [409, { error: 'limit_reached', limit: 'channels', max: 2 }]);
      assert.equal((await call(handleRequest, { url: '/api/limit-probe?n=2', headers: B.headers })).status, 200);
    } finally {
      routes.authedRoutes.splice(routes.authedRoutes.indexOf(probe), 1);
    }
  });

  test('spend: a daily cap per workspace; a refused request gives its share back', async () => {
    await A.run(async () => {
      assert.equal(await limits.spend('reviewsPerDay', 2), undefined);
      assert.equal(dayRow(A, 'reviewsPerDay'), 2);
      await assert.rejects(limits.spend('reviewsPerDay', 2), limited('limit_reached', { status: 429, limit: 'reviewsPerDay', max: 3 }));
      assert.equal(dayRow(A, 'reviewsPerDay'), 2, 'the refused 2 were given back');
      assert.equal(await limits.spend('reviewsPerDay'), undefined, 'the last one still fits');
      assert.equal(dayRow(A, 'reviewsPerDay'), 3);
      for (let i = 0; i < 4; i++) await assert.rejects(limits.spend('reviewsPerDay'), limited('limit_reached', { max: 3 }));
      assert.equal(dayRow(A, 'reviewsPerDay'), 3, 'hammering a full bucket does not push the number up');
      // another bucket of the same workspace is its own counter
      assert.equal(await limits.spend('ytFetchPerDay', 3000), undefined);
      await assert.rejects(limits.spend('ytFetchPerDay', 1), limited('limit_reached', { limit: 'ytFetchPerDay', max: 3000 }));
    });
    // Alpha being full is nothing to Bravo
    await B.run(async () => {
      for (let i = 0; i < 10; i++) assert.equal(await limits.spend('reviewsPerDay'), undefined);
      await assert.rejects(limits.spend('reviewsPerDay'), limited('limit_reached', { max: 10 }));
    });
    assert.equal(dayRow(A, 'reviewsPerDay'), 3);
    assert.equal(dayRow(B, 'reviewsPerDay'), 10);
    // every counter row belongs to the workspace that spent
    assert.ok(tables.cv_rate.every((r) => [A.id, B.id].includes(r.org_id)));
    assert.ok(calls.every((c) => /^d:/.test(c.p_bucket) && c.p_win === new Date(T0 - (T0 % DAY)).toISOString()));
  });

  test('spend: the bucket is the workspace\'s, whichever key or code path spends', async () => {
    // spend() takes no key at all: three "different callers" of one workspace share one bucket
    await A.run(() => limits.spend('reviewsPerDay'));
    await A.run(() => limits.spend('reviewsPerDay'));
    await A.run(() => limits.spend('reviewsPerDay'));
    await assert.rejects(A.run(() => limits.spend('reviewsPerDay')), limited('limit_reached'));
    assert.equal(tables.cv_rate.filter((r) => r.org_id === A.id && r.bucket === 'd:reviewsPerDay').length, 1);
  });

  test('spend: a new UTC day starts from zero; a raised cap (cv_orgs.limits) applies', async (t) => {
    await A.run(() => limits.spend('reviewsPerDay', 3));
    await assert.rejects(A.run(() => limits.spend('reviewsPerDay')), limited('limit_reached'));
    t.mock.timers.setTime(T0 + 11 * 3600e3); // 23:00 the same day
    await assert.rejects(A.run(() => limits.spend('reviewsPerDay')), limited('limit_reached'));
    t.mock.timers.setTime(T0 + 12 * 3600e3 + 1000); // 00:00:01 the next day
    assert.equal(await A.run(() => limits.spend('reviewsPerDay', 3)), undefined);
    await assert.rejects(A.run(() => limits.spend('reviewsPerDay')), limited('limit_reached'));
    tables.cv_orgs.find((o) => o.id === A.id).limits = { reviewsPerDay: 5 };
    orgs.invalidateOrg(A.id);
    assert.equal(await A.run(() => limits.spend('reviewsPerDay', 2)), undefined);
    await assert.rejects(A.run(() => limits.spend('reviewsPerDay')), limited('limit_reached', { max: 5 }));
  });

  test('spend: bad calls are bugs, and nothing is spent without a workspace', async () => {
    assert.deepEqual(limits.DAY_BUCKETS, ['ytFetchPerDay', 'reviewsPerDay', 'titleChecksPerDay', 'aiCallsPerDay', 'assistantWorkspacePerDay']);
    // one name per bucket, in full: a short form ("reviews") is a typo like any other; a per-key bucket is not spent per workspace
    for (const b of ['', 'assistantPerDay', 'apiPerMin', 'channels', 'financeEntries', 'nope', 'reviewsPerDayPerDay', 'reviews', 'ytFetch', 'REVIEWSPERDAY', undefined, null, ['reviewsPerDay']]) {
      await assert.rejects(A.run(() => limits.spend(b)), (e) => !(e instanceof LimitError) && /unknown bucket/.test(e.message), String(b));
    }
    for (const n of [0, -1, 1.5, '2', NaN, 1e9]) await assert.rejects(A.run(() => limits.spend('reviewsPerDay', n)), /whole number/, String(n));
    await assert.rejects(runDetached(async () => limits.spend('reviewsPerDay')), TenantError);
    await assert.rejects(runAsSystem(async () => limits.spend('reviewsPerDay')), TenantError);
    assert.equal(calls.length, 0);
    assert.equal((tables.cv_rate || []).length, 0);
  });

  test('spend: fails closed when the counter cannot be reached', async () => {
    db.rpc = async () => {
      throw new Error('connection reset');
    };
    await assert.rejects(A.run(() => limits.spend('ytFetchPerDay')), /connection reset/);
  });

  test('spend: fails closed when the database function gives no number; nothing is counted another way', async () => {
    for (const answer of [[], null, {}, 'x', -1, [1, 2]]) {
      db.rpc = async () => answer;
      await assert.rejects(A.run(() => limits.spend('reviewsPerDay')), (e) => !(e instanceof LimitError) && /gave no count/.test(e.message), JSON.stringify(answer));
      await assert.rejects(A.run(() => limits.spendFixed('exports', 3)), /gave no count/);
    }
    assert.equal((tables.cv_rate || []).length, 0, 'no read-then-write on the table');
  });

  test('the stock test database counts like Postgres: mockDb installs the same cv_rate_hit', async () => {
    mockDb(db, tables); // the stock rpc (test/helpers.js installRateHit), without this file's call log
    await A.run(async () => {
      await limits.spend('reviewsPerDay', 2);
      await assert.rejects(limits.spend('reviewsPerDay', 2), limited('limit_reached', { max: 3 }));
      await limits.spend('reviewsPerDay', 1);
      await assert.rejects(limits.spend('reviewsPerDay', 1), limited('limit_reached'));
      // twenty at the same moment for a cap of 3 that is used up: none gets through, the counter ends where it was
      const burst = await Promise.allSettled(Array.from({ length: 20 }, () => limits.spend('reviewsPerDay')));
      assert.equal(burst.filter((r) => r.status === 'fulfilled').length, 0);
    });
    assert.equal(dayRow(A, 'reviewsPerDay'), 3);
    assert.equal(await B.run(() => limits.spend('reviewsPerDay', 1)), undefined);
    assert.equal(dayRow(B, 'reviewsPerDay'), 1);
    // the function's own checks, as the database makes them
    await assert.rejects(A.run(() => db.rpc('cv_rate_hit', { bucket: 'x' })), (e) => e.code === 'PGRST202');
    await assert.rejects(A.run(() => db.rpc('cv_rate_hit', { p_bucket: '', p_win: new Date(T0).toISOString(), p_n: 1 })), /bad bucket/);
    await assert.rejects(A.run(() => db.rpc('cv_rate_hit', { p_bucket: 'd:x', p_win: new Date(T0).toISOString(), p_n: 1e6 })), /bad window or amount/);
    await assert.rejects(runAsSystem(() => db.rpc('cv_rate_hit', { p_bucket: 'd:x', p_win: new Date(T0).toISOString(), p_n: 1 })), /org_id/, 'system mode has no workspace to count for');
    // an old window of the same bucket goes when a new one is written (days: older than 3 days)
    await A.run(() => db.rpc('cv_rate_hit', { p_bucket: 'd:reviewsPerDay', p_win: new Date(T0 + 4 * DAY).toISOString(), p_n: 1 }));
    assert.deepEqual(tables.cv_rate.filter((r) => r.org_id === A.id && r.bucket === 'd:reviewsPerDay').map((r) => r.n), [1]);
    assert.equal(dayRow(B, 'reviewsPerDay'), 1, 'the rows of another workspace are never cleaned up by it');
  });

  test('checkRate: a burst is cut at apiPerMin per key, with Retry-After; tokens come back with time', async (t) => {
    for (let i = 0; i < 5; i++) assert.equal(await rate(A), undefined, `request ${i + 1}`);
    const res = fakeRes();
    await assert.rejects(rate(A, { res }), limited('rate_limited', { status: 429, limit: 'apiPerMin', max: 5 }));
    assert.equal(res.headers['Retry-After'], '12', '5 a minute = one token every 12 seconds');
    t.mock.timers.tick(11000);
    await assert.rejects(rate(A), limited('rate_limited'));
    t.mock.timers.tick(1000);
    assert.equal(await rate(A), undefined, 'one token after 12 s');
    await assert.rejects(rate(A), limited('rate_limited'));
    t.mock.timers.tick(MIN);
    for (let i = 0; i < 5; i++) assert.equal(await rate(A), undefined, `after a minute: request ${i + 1}`);
    await assert.rejects(rate(A), limited('rate_limited'));
    // read requests of one instance below the flush step never touched the database
    assert.equal(calls.length, 0);
  });

  test('checkRate: per workspace, not per key: more keys or more addresses do not buy more requests', async () => {
    assert.equal(limits.RATE_ORG_FACTOR, 5);
    assert.equal(limits.RATE_IP_FACTOR, 2);
    // one address: the second key gets its own 5, then the address (2 x 5) is used up for a third key
    const k2 = A.addKey({ name: 'second' }).row;
    const k3 = A.addKey({ name: 'third' }).row;
    for (let i = 0; i < 5; i++) await rate(A);
    for (let i = 0; i < 5; i++) await rate(A, { key: k2 });
    await assert.rejects(rate(A, { key: k3 }), limited('rate_limited'), 'a fresh key behind a used-up address');
    // fresh keys from fresh addresses: the workspace ceiling (5 x 5 = 25) holds; 10 are used already
    let ok = 0;
    for (let i = 0; i < 10; i++) {
      const k = A.addKey({ name: `k${i}` }).row;
      for (let j = 0; j < 5; j++) {
        try {
          await rate(A, { key: k, ip: `10.1.${i}.${j}` });
          ok++;
        } catch (e) {
          assert.ok(limited('rate_limited')(e));
        }
      }
    }
    assert.equal(ok, 15, '25 for the whole workspace in one burst, whoever asks');
    await assert.rejects(rate(A, { key: A.addKey().row, ip: '10.9.9.9' }), limited('rate_limited'));
    // Bravo (default 240) is not touched by Alpha's burst, even from the same address
    for (let i = 0; i < 100; i++) assert.equal(await rate(B), undefined);
  });

  test('checkRate: the shared counter is asked for every write and catches a burst spread over instances', async (t) => {
    const newInstance = () => dropOrgCache('rate'); // another warm instance: empty memory, same database
    for (let i = 0; i < 5; i++) {
      newInstance();
      assert.equal(await rate(A, { method: 'POST' }), undefined, `write ${i + 1}`);
    }
    assert.equal(calls.length, 15, 'three counters (key, workspace, address) per write');
    assert.deepEqual(new Set(calls.map((c) => c.org)), new Set([A.id]));
    const win = new Date(T0).toISOString();
    assert.deepEqual(tables.cv_rate.map((r) => [r.bucket.replace(/^m:ip:.*/, 'm:ip'), r.win, r.n]).sort(), [['m:ip', win, 5], [`m:k:${A.adminKey.id}`, win, 5], ['m:org', win, 5]]);
    assert.ok(!JSON.stringify(tables.cv_rate).includes('10.0.0.1'), 'the address is stored hashed');
    newInstance();
    const res = fakeRes();
    await assert.rejects(rate(A, { method: 'POST', res }), limited('rate_limited', { max: 5 }));
    assert.equal(res.headers['Retry-After'], '60');
    // this instance now knows: reads are refused too, without another round trip, until the minute ends
    const before = calls.length;
    t.mock.timers.tick(20000);
    const res2 = fakeRes();
    await assert.rejects(rate(A, { res: res2 }), limited('rate_limited'));
    assert.equal(res2.headers['Retry-After'], '40');
    assert.equal(calls.length, before);
    // Bravo writes freely meanwhile
    assert.equal(await rate(B, { method: 'DELETE' }), undefined);
    // the window rolls: a new minute, a new row
    t.mock.timers.tick(40000);
    assert.equal(await rate(A, { method: 'POST' }), undefined);
    assert.equal(tables.cv_rate.find((r) => r.org_id === A.id && r.bucket === 'm:org' && r.win === new Date(T0 + MIN).toISOString()).n, 1);
  });

  test('checkRate: reads reach the shared counter every 10th request, all ten in one call', async () => {
    for (let i = 0; i < 9; i++) await rate(B);
    assert.equal(calls.length, 0);
    await rate(B);
    assert.deepEqual(calls.map((c) => [c.p_bucket.replace(/^m:ip:.*/, 'm:ip'), c.p_n]).sort(), [['m:ip', 10], [`m:k:${B.adminKey.id}`, 10], ['m:org', 10]]);
    for (let i = 0; i < 9; i++) await rate(B);
    assert.equal(calls.length, 3);
    await rate(B, { method: 'HEAD' });
    assert.equal(calls.length, 6);
    assert.equal(tables.cv_rate.find((r) => r.bucket === 'm:org').n, 20);
  });

  test('checkRate: a counter that cannot be reached lets the request through (memory still limits)', async () => {
    db.rpc = async () => {
      throw new Error('connection reset');
    };
    for (let i = 0; i < 5; i++) assert.equal(await rate(A, { method: 'POST' }), undefined);
    await assert.rejects(rate(A, { method: 'POST' }), limited('rate_limited'));
  });

  test('checkRate: a counter that gives no number is not replaced by table writes', async () => {
    db.rpc = async () => [];
    for (let i = 0; i < 5; i++) assert.equal(await rate(A, { method: 'POST' }), undefined);
    await assert.rejects(rate(A, { method: 'POST' }), limited('rate_limited'), 'the memory layer still limits');
    for (let i = 0; i < 30; i++) await rate(B, { method: i % 2 ? 'POST' : 'GET' });
    assert.equal((tables.cv_rate || []).length, 0, 'a request alone never writes a row there');
  });

  test('checkRate: needs a workspace; a bare ctx is enough inside one', async () => {
    await assert.rejects(runDetached(async () => limits.checkRate({ org: A.org, key: A.adminKey })), TenantError);
    assert.equal(await A.run(() => limits.checkRate({})), undefined);
    assert.equal(await A.run(() => limits.checkRate(undefined)), undefined);
    // the cap is read from the workspace of the CONTEXT, not from a ctx.org of somebody else
    for (let i = 0; i < 5; i++) await A.run(() => limits.checkRate({ org: B.org, key: A.adminKey }));
    await assert.rejects(A.run(() => limits.checkRate({ org: B.org, key: A.adminKey })), limited('rate_limited', { max: 5 }));
  });

  test('through the handler: 429 JSON with Retry-After for the busy workspace only', async () => {
    for (let i = 0; i < 5; i++) assert.equal((await call(handleRequest, { url: '/api/teams', headers: A.headers })).status, 200);
    const r = await call(handleRequest, { url: '/api/teams', headers: A.headers });
    assert.deepEqual([r.status, r.json], [429, { error: 'rate_limited', limit: 'apiPerMin', max: 5, retryAfterSec: 12 }]);
    assert.equal(r.headers['Retry-After'], '12');
    // a daily bucket says when the day ends (T0 is noon UTC: 12 hours), a count cap (409) has nothing to wait for
    orgs.invalidateOrg(); // (drops the in-memory request counters: the next calls are about the buckets)
    A.org.limits = { ...A.org.limits, apiPerMin: 100, ytFetchPerDay: 0 };
    const day = await call(handleRequest, { method: 'POST', url: '/api/channels/preview', body: { url: 'https://www.youtube.com/@x' }, headers: A.headers });
    assert.deepEqual([day.status, day.json, day.headers['Retry-After']], [429, { error: 'limit_reached', limit: 'ytFetchPerDay', max: 0, retryAfterSec: 43200 }, '43200']);
    A.org.limits = { ...A.org.limits, teams: 0 };
    orgs.invalidateOrg();
    const cap = await call(handleRequest, { method: 'POST', url: '/api/teams', body: { name: 'Blue' }, headers: A.headers });
    assert.deepEqual([cap.status, cap.json, cap.headers['Retry-After']], [409, { error: 'limit_reached', limit: 'teams', max: 0 }, undefined]);
    assert.equal((await call(handleRequest, { url: '/api/teams', headers: B.headers })).status, 200);
  });

  test('GET /api/limits: usage against limits, admin only, own workspace only', async () => {
    const team = A.addTeam('Blue');
    tables.cv_channels = [
      { id: crypto.randomUUID(), org_id: A.id, title: 'one', team_id: team.id },
      { id: crypto.randomUUID(), org_id: B.id, title: 'theirs' },
      { id: crypto.randomUUID(), org_id: B.id, title: 'theirs too' },
    ];
    tables.cv_gmails = [{ id: crypto.randomUUID(), org_id: B.id, email: 'b@example.com' }];
    const revoked = A.addKey({ name: 'old' });
    tables.cv_keys.find((k) => k.id === revoked.row.id).revoked_at = new Date().toISOString();
    const member = A.addKey({ role: 'team', team_id: team.id });
    await A.run(() => limits.spend('reviewsPerDay', 2));
    await B.run(() => limits.spend('ytFetchPerDay', 40));

    const r = await call(handleRequest, { url: '/api/limits', headers: A.headers });
    assert.equal(r.status, 200);
    assert.equal(r.json.day, '2027-01-10');
    assert.equal(r.json.resetsAt, '2027-01-11T00:00:00.000Z');
    assert.deepEqual(r.json.counts.channels, { used: 1, max: 2, left: 1 });
    assert.deepEqual(r.json.counts.teams, { used: 1, max: 30, left: 29 });
    assert.deepEqual(r.json.counts.keys, { used: 2, max: 40, left: 38 }, 'the revoked key is not counted');
    assert.deepEqual(r.json.counts.gmails, { used: 0, max: 3000, left: 3000 });
    assert.deepEqual(r.json.today.reviewsPerDay, { used: 2, max: 3, left: 1 });
    assert.deepEqual(r.json.today.ytFetchPerDay, { used: 0, max: 3000, left: 3000 }, 'Bravo\'s 40 are not Alpha\'s');
    assert.deepEqual(Object.keys(r.json.counts), limits.COUNT_KINDS);
    assert.deepEqual(Object.keys(r.json.today), limits.DAY_BUCKETS);
    assert.deepEqual(r.json.perMinute, { apiPerMin: 5, perAddress: 10, workspace: 25 });
    assert.deepEqual(r.json.limits, { ...DEFAULT_LIMITS, apiPerMin: 5, reviewsPerDay: 3, channels: 2 });

    const b = await call(handleRequest, { url: '/api/limits', headers: B.headers });
    assert.deepEqual([b.json.counts.channels.used, b.json.counts.gmails.used, b.json.today.ytFetchPerDay.used, b.json.today.reviewsPerDay.used], [2, 1, 40, 0]);
    const t = await call(handleRequest, { url: '/api/limits', headers: member.headers });
    assert.deepEqual([t.status, t.json], [403, { error: 'forbidden' }]);
    assert.equal((await call(handleRequest, { url: '/api/limits' })).status, 401);
    assert.equal((await call(handleRequest, { method: 'POST', url: '/api/limits', body: {}, headers: B.headers })).status, 404);
  });

  test('purgeRate: old counters go, in every workspace, from any context; today\'s stay', async () => {
    const at = (ms) => new Date(T0 + ms).toISOString();
    tables.cv_rate = [
      { org_id: A.id, bucket: 'd:reviewsPerDay', win: at(-12 * 3600e3), n: 3 }, // today
      { org_id: A.id, bucket: 'd:reviewsPerDay', win: at(-36 * 3600e3), n: 9 }, // yesterday
      { org_id: A.id, bucket: 'd:reviewsPerDay', win: at(-60 * 3600e3), n: 9 }, // 2.5 days: goes
      { org_id: B.id, bucket: 'd:ytFetchPerDay', win: at(-5 * DAY), n: 1 }, // goes
      { org_id: B.id, bucket: 'm:org', win: at(-30 * MIN), n: 4 }, // half an hour: stays
      { org_id: B.id, bucket: 'm:org', win: at(-61 * MIN), n: 4 }, // goes
      { org_id: A.id, bucket: 'm:k:abc', win: at(-3 * 3600e3), n: 4 }, // goes
      { org_id: A.id, bucket: 'm:org', win: at(0), n: 1 },
    ];
    const out = await runDetached(() => limits.purgeRate());
    assert.deepEqual(out, { ok: true, removed: 4 });
    assert.deepEqual(tables.cv_rate.map((r) => [r.org_id === A.id ? 'A' : 'B', r.bucket, r.n]), [['A', 'd:reviewsPerDay', 3], ['A', 'd:reviewsPerDay', 9], ['B', 'm:org', 4], ['A', 'm:org', 1]]);
    assert.deepEqual(await A.run(() => limits.purgeRate()), { ok: true, removed: 0 });
    // never throws: a cron that calls it goes on
    db.remove = async () => {
      throw new Error('boom');
    };
    assert.deepEqual(await limits.purgeRate(), { ok: false, error: 'failed' }, 'a stable word; the detail stays in the server log');
  });

  test('the SQL file: a tenant table, a security invoker function, the names lib/limits.js uses', async () => {
    const fs = await import('node:fs');
    const sql = fs.readFileSync(new URL('../schema.sql', import.meta.url), 'utf8');
    assert.match(sql, /create table if not exists public\.cv_rate \(/);
    assert.match(sql, /org_id uuid not null default cv_private\.ctx_org\(\) references public\.cv_orgs\(id\) on delete cascade/);
    assert.match(sql, /primary key \(org_id, bucket, win\)/);
    assert.match(sql, /select cv_private\.make_tenant\('public\.cv_rate'\)/);
    assert.match(sql, /function public\.cv_rate_hit\(p_bucket text, p_win timestamptz, p_n integer\)\s+returns integer\s+language plpgsql\s+security invoker/);
    const tenant = await import('../lib/tenant.js');
    assert.ok(tenant.RPC_ALLOW.has('cv_rate_hit'));
    assert.ok(tenant.isTenantTable('cv_rate'));
  });
});
