// The extension points of SECURITY.md section 5: lib/routes/index.js (publicRoutes / authedRoutes), the route
// context, HttpError / LimitError, lib/limits.js. Feature modules are tested the same way as the example here.
import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { setTestEnv, mockDb, call, makeOrg } from './helpers.js';

setTestEnv();
const { db, TenantError } = await import('../lib/db.js');
const { runAsOrg, runAsSystem, currentOrg, isSystem, hasContext } = await import('../lib/tenant.js');
const auth = await import('../lib/auth.js');
const orgs = await import('../lib/orgs.js');
const { handleRequest, invalidateSettings } = await import('../lib/handler.js');
const { HttpError } = await import('../lib/http-error.js');
const limits = await import('../lib/limits.js');
const routes = await import('../lib/routes/index.js');

describe('extension points', () => {
  let tables;
  let A;
  let B;
  let added;
  const plug = (list, fn) => {
    list.push(fn);
    added.push([list, fn]);
  };
  beforeEach(() => {
    auth.invalidateKey();
    auth.invalidateSession();
    orgs.invalidateOrg();
    invalidateSettings();
    tables = mockDb(db, {});
    A = makeOrg(tables, 'Alpha');
    B = makeOrg(tables, 'Bravo');
    added = [];
  });
  afterEach(() => {
    for (const [list, fn] of added) list.splice(list.indexOf(fn), 1);
  });

  test('the route modules: five, each exports publicRoute and route; a request that is not theirs is passed on', async () => {
    assert.equal(routes.publicRoutes.length, 5);
    assert.equal(routes.authedRoutes.length, 5);
    for (const name of ['account', 'integrations', 'finance', 'lifecycle', 'assistant']) {
      const m = await import(`../lib/routes/${name}.js`);
      assert.equal(await m.publicRoute({}), false, name);
      assert.equal(await m.route({}), false, name);
    }
    assert.equal((await call(handleRequest, { url: '/api/finance/nothing', headers: A.headers })).status, 404);
    assert.equal((await call(handleRequest, { url: '/api/demo/summary', headers: A.headers })).status, 404, 'no module owns /api/demo');
    assert.equal((await call(handleRequest, { url: '/api/auth/nothing' })).status, 401, 'nobody handled it: the request needs a session like any other');
  });

  // The pattern of SECURITY.md section 5: sign in as a workspace admin, call the module's route. The module
  // here is a made-up one under /api/demo (the real ones own their prefixes and are asked first).
  test('an authenticated route: runs inside the caller\'s workspace, with the documented context', async () => {
    let seen = null;
    plug(routes.authedRoutes, async (ctx) => {
      if (ctx.parts[0] !== 'demo') return false;
      if (ctx.method === 'GET' && ctx.parts[1] === 'summary') {
        seen = { ...ctx, org_ctx: currentOrg(), system: isSystem() };
        const teams = await db.select('cv_teams', 'select=id,name'); // pinned to the workspace by lib/db.js
        await ctx.log('demo_view', `${teams.length} teams`);
        return ctx.send(200, { teams, month: ctx.query.get('month') });
      }
      if (ctx.method === 'POST' && ctx.parts[1] === 'entries') {
        if (!ctx.isAdmin) throw new HttpError(403, 'admin_only');
        const body = await ctx.readJson(4096);
        if (!body.amount) throw new HttpError(400, 'amount_required', { field: 'amount' });
        if (body.amount > 100) throw new limits.LimitError('limit_reached', { status: 409, limit: 'entries', max: 100 });
        if (body.amount === 99) throw new limits.LimitError('rate_limited', { limit: 'apiPerMin', max: 240 });
        return ctx.send(201, { ok: true, same: (await ctx.readJson()) === body });
      }
      return false;
    });
    A.addTeam('Blue');
    B.addTeam('Red');
    const r = await call(handleRequest, { url: '/api/demo/summary?month=2026-12', headers: { ...A.headers, 'user-agent': 'test-agent/1' } });
    assert.deepEqual([r.status, r.json.teams.map((t) => t.name), r.json.month], [200, ['Blue'], '2026-12']);
    assert.equal(seen.org_ctx, A.id);
    assert.equal(seen.system, false);
    assert.deepEqual([seen.method, seen.path, seen.parts, seen.isAdmin], ['GET', '/api/demo/summary', ['demo', 'summary'], true]);
    assert.deepEqual([seen.key.id, seen.key.org_id, seen.key.role, seen.key.team_id, typeof seen.key.perms, typeof seen.key.session_id], [A.adminKey.id, A.id, 'admin', null, 'object', 'string']);
    assert.deepEqual([seen.org.id, seen.org.name, seen.org.status, seen.org.plan, typeof seen.org.limits, typeof seen.org.created_at], [A.id, 'Alpha', 'active', 'pilot', 'object', 'string']);
    assert.deepEqual([seen.ip, seen.ua, typeof seen.city], ['127.0.0.1', 'test-agent/1', 'string']);
    // exactly the documented fields (SECURITY.md 5.2), nothing a module could come to rely on by accident
    assert.deepEqual(Object.keys(seen).sort(), ['city', 'clearCookie', 'ip', 'isAdmin', 'key', 'log', 'method', 'org', 'org_ctx', 'parts', 'path', 'query', 'readJson', 'req', 'res', 'send', 'setCookie', 'system', 'ua']);
    for (const f of ['readJson', 'send', 'log', 'setCookie', 'clearCookie']) assert.equal(typeof seen[f], 'function', f);
    assert.ok(seen.req && seen.res && seen.query instanceof URLSearchParams);
    const act = tables.cv_activity.at(-1);
    assert.deepEqual([act.action, act.detail, act.org_id, act.key_id, act.key_name], ['demo_view', '1 teams', A.id, A.adminKey.id, 'Alpha admin']);

    // errors map to JSON in one place
    const post = (who, body, headers = {}) => call(handleRequest, { method: 'POST', url: '/api/demo/entries', body, headers: { ...who.headers, ...headers } });
    assert.deepEqual([(await post(A, { amount: 5 })).status, (await post(A, { amount: 5 })).json], [201, { ok: true, same: true }]);
    const bad = await post(A, {});
    assert.deepEqual([bad.status, bad.json], [400, { error: 'amount_required', field: 'amount' }]);
    const cap = await post(A, { amount: 500 });
    assert.deepEqual([cap.status, cap.json], [409, { error: 'limit_reached', limit: 'entries', max: 100 }]);
    const rate = await post(A, { amount: 99 });
    assert.deepEqual([rate.status, rate.json], [429, { error: 'rate_limited', limit: 'apiPerMin', max: 240 }]);
    const team = A.addKey({ role: 'team', team_id: A.addTeam('Green').id });
    assert.deepEqual([(await post(team, { amount: 5 })).status, (await post(team, { amount: 5 })).json], [403, { error: 'admin_only' }]);
    // the handler's own guards protect extension routes too
    assert.equal((await post(A, { amount: 5 }, { origin: 'https://evil.example' })).status, 403, 'cross-site POST');
    assert.equal((await post(A, { amount: 5 }, { origin: null })).status, 403, 'POST without Origin');
    assert.deepEqual((await post(A, { amount: 5, org_id: B.id })).json, { error: 'org_id_not_allowed' });
    assert.equal((await call(handleRequest, { url: `/api/demo/summary?org_id=${B.id}`, headers: A.headers })).status, 400);
    assert.equal((await call(handleRequest, { url: '/api/demo/summary' })).status, 401, 'no session');
    B.org.status = 'suspended';
    orgs.invalidateOrg(B.id);
    assert.deepEqual((await call(handleRequest, { url: '/api/demo/summary', headers: B.headers })).json, { error: 'workspace_suspended' });
    // built-in routes win, an unhandled path is still 404
    assert.equal((await call(handleRequest, { url: '/api/teams', headers: A.headers })).status, 200);
    assert.equal((await call(handleRequest, { url: '/api/demo/nothing', headers: A.headers })).status, 404);
  });

  test('a public route: before authentication, only under /api/auth and /api/public, with no context of its own', async () => {
    const hits = [];
    plug(routes.publicRoutes, async (ctx) => {
      hits.push(ctx.path);
      if (ctx.parts[0] === 'public' && ctx.parts[1] === 'ping') {
        return ctx.send(200, { key: ctx.key, org: ctx.org, isAdmin: ctx.isAdmin, context: hasContext() });
      }
      if (ctx.parts[0] === 'public' && ctx.parts[1] === 'leaky') return ctx.send(200, await db.select('cv_keys', 'select=*')); // forgot runAsSystem
      if (ctx.method === 'POST' && ctx.parts[0] === 'auth' && ctx.parts[1] === 'demo-signin') {
        // how a sign-in route does it: look up in system mode, then create the session inside that workspace
        const body = await ctx.readJson(2048);
        // SYSTEM: sign-in lookup (test)
        const key = await runAsSystem(() => db.one('cv_keys', `select=*&name=eq.${encodeURIComponent(body.name)}`));
        if (!key) throw new HttpError(401, 'invalid_login');
        const s = await runAsOrg(key.org_id, async () => {
          const made = await auth.createSession(key, { ip: ctx.ip, ua: ctx.ua });
          await ctx.log('login', 'demo', {});
          return made;
        });
        ctx.setCookie(s.cookie);
        return ctx.send(200, { ok: true });
      }
      if (ctx.method === 'POST' && ctx.parts[0] === 'auth' && ctx.parts[1] === 'demo-signout') {
        ctx.clearCookie();
        return ctx.send(200, { ok: true });
      }
      return false;
    });
    const ping = await call(handleRequest, { url: '/api/public/ping' });
    assert.deepEqual([ping.status, ping.json], [200, { key: null, org: null, isAdmin: false, context: false }]);
    // a signed-in caller is NOT resolved for a public route either
    assert.deepEqual((await call(handleRequest, { url: '/api/public/ping', headers: A.headers })).json.key, null);
    // forgetting runAsSystem is a 500, never data
    const leaky = await call(handleRequest, { url: '/api/public/leaky' });
    assert.deepEqual([leaky.status, leaky.json], [500, { error: 'server_error' }]);
    // sign in through the module, then use the cookie on a built-in route
    const inn = await call(handleRequest, { method: 'POST', url: '/api/auth/demo-signin', body: { name: 'Bravo admin' } });
    assert.equal(inn.status, 200);
    assert.match(inn.headers['Set-Cookie'], /^cv_s=[^;]+; Path=\/; HttpOnly; SameSite=Strict; Max-Age=\d+$/);
    const cookie = /^(cv_s=[^;]+)/.exec(inn.headers['Set-Cookie'])[1];
    const s = await call(handleRequest, { url: '/api/session', headers: { cookie } });
    assert.deepEqual([s.json.authed, s.json.org.id, s.json.key.id], [true, B.id, B.adminKey.id]);
    assert.deepEqual([tables.cv_sessions.at(-1).org_id, tables.cv_activity.at(-1).org_id], [B.id, B.id]);
    assert.equal((await call(handleRequest, { method: 'POST', url: '/api/auth/demo-signin', body: { name: 'nobody' } })).status, 401);
    const out = await call(handleRequest, { method: 'POST', url: '/api/auth/demo-signout', body: {} });
    assert.match(out.headers['Set-Cookie'], /^cv_s=; .*Max-Age=0/);
    // the same-origin rule covers public routes
    assert.equal((await call(handleRequest, { method: 'POST', url: '/api/auth/demo-signin', body: { name: 'Bravo admin' }, headers: { origin: 'https://evil.example' } })).status, 403);
    // only the two prefixes are offered; everything else goes straight to authentication.
    hits.length = 0;
    assert.equal((await call(handleRequest, { url: '/api/channels' })).status, 401);
    assert.equal((await call(handleRequest, { url: '/api/authx/ping' })).status, 401);
    assert.equal((await call(handleRequest, { url: '/api/vendor/orgs' })).status, 401);
    assert.equal((await call(handleRequest, { method: 'POST', url: '/api/vendor/invites', body: {} })).status, 401);
    assert.equal((await call(handleRequest, { url: '/api/cron/housekeeping' })).status, 401);
    assert.deepEqual(hits, []);
    await call(handleRequest, { url: '/api/auth/anything' });
    await call(handleRequest, { url: '/api/public/anything' });
    assert.deepEqual(hits, ['/api/auth/anything', '/api/public/anything']);
    // an unhandled /api/auth path with a session reaches the authenticated routes (e.g. "change my password")
    plug(routes.authedRoutes, async (ctx) => (ctx.path === '/api/auth/me' ? ctx.send(200, { org: currentOrg() }) : false));
    assert.deepEqual((await call(handleRequest, { url: '/api/auth/me', headers: A.headers })).json, { org: A.id });
  });

  test('a route that breaks the tenancy rules answers 500 and tells the client nothing', async () => {
    plug(routes.authedRoutes, async (ctx) => {
      if (ctx.path === '/api/demo/peek') return ctx.send(200, await db.select('cv_teams', `select=*&org_id=eq.${ctx.query.get('o')}`));
      if (ctx.path === '/api/demo/orgs') return ctx.send(200, await db.select('cv_orgs', 'select=*'));
      return false;
    });
    B.addTeam('Red');
    const r = await call(handleRequest, { url: `/api/demo/peek?o=${B.id}`, headers: A.headers });
    assert.deepEqual([r.status, r.json], [500, { error: 'server_error' }]);
    const g = await call(handleRequest, { url: '/api/demo/orgs', headers: A.headers });
    assert.deepEqual([g.status, g.json], [500, { error: 'server_error' }]);
    await assert.rejects(runAsOrg(A.id, () => db.select('cv_orgs', 'select=*')), TenantError);
  });

  test('lib/limits.js: the signatures and the default numbers', async () => {
    assert.deepEqual(limits.DEFAULT_LIMITS, { channels: 300, teams: 30, keys: 40, gmails: 3000, aiKeys: 10, nexlevAccounts: 3, financeEntries: 20000, ytFetchPerDay: 3000, reviewsPerDay: 10, titleChecksPerDay: 100, aiCallsPerDay: 60, assistantPerDay: 40, assistantWorkspacePerDay: 200, apiPerMin: 240 });
    assert.deepEqual(limits.COUNT_KINDS, ['channels', 'teams', 'keys', 'gmails', 'aiKeys', 'nexlevAccounts', 'financeEntries']);
    assert.deepEqual(limits.DAY_BUCKETS, ['ytFetchPerDay', 'reviewsPerDay', 'titleChecksPerDay', 'aiCallsPerDay', 'assistantWorkspacePerDay']);
    assert.deepEqual(limits.KEY_DAY_BUCKETS, ['assistantPerDay'], 'counted per key (spendPerKey), so not a workspace bucket');
    assert.deepEqual(limits.limitsFor(null), limits.DEFAULT_LIMITS);
    assert.deepEqual(limits.limitsFor({ limits: { channels: 5, apiPerMin: '10', teams: -1, keys: 'x', unknown: 9 } }), { ...limits.DEFAULT_LIMITS, channels: 5, apiPerMin: 10 });
    const e = new limits.LimitError('limit_reached', { limit: 'channels', max: 300 });
    assert.deepEqual([e instanceof Error, e.code, e.status, e.limit, e.max], [true, 'limit_reached', 429, 'channels', 300]);
    assert.equal(new limits.LimitError('x', { status: 409 }).status, 409);
    await runAsOrg(A.id, async () => {
      assert.equal(await limits.checkRate({ org: A.org, key: A.adminKey }), undefined);
      assert.equal(await limits.assertBelow('channels', 299), undefined);
      await assert.rejects(limits.assertBelow('channels', 10_000), (e) => e instanceof limits.LimitError && e.code === 'limit_reached' && e.status === 409 && e.limit === 'channels' && e.max === 300);
      assert.equal(await limits.spend('ytFetchPerDay', 5), undefined);
      assert.equal(await limits.spend('aiCallsPerDay'), undefined);
      await assert.rejects(limits.spend('aiCallsPerDay', 60), (e) => e instanceof limits.LimitError && e.status === 429 && e.limit === 'aiCallsPerDay' && e.max === 60);
    });
    assert.deepEqual(tables.cv_rate.filter((r) => r.org_id === A.id && r.bucket.startsWith('d:')).map((r) => [r.bucket, r.n]).sort(), [['d:aiCallsPerDay', 1], ['d:ytFetchPerDay', 5]]);
    assert.ok(tables.cv_rate.every((r) => r.org_id === A.id), 'counters are rows of the calling workspace');
    // the handler asks checkRate once per authenticated request, inside the workspace context
    const src = fs.readFileSync(new URL('../lib/handler.js', import.meta.url), 'utf8');
    assert.equal(src.split('await checkRate(ctx)').length - 1, 1);
    const authed = src.slice(src.indexOf('async function routeAuthed('));
    assert.ok(authed.indexOf('await checkRate(ctx)') > 0 && authed.indexOf('await checkRate(ctx)') < authed.indexOf("is('GET', 'overview')"));
  });

  test('HttpError: both forms', () => {
    const a = new HttpError(409, 'duplicate', { id: 'x' });
    assert.deepEqual([a.status, a.code, a.payload, a.message, a instanceof Error], [409, 'duplicate', { error: 'duplicate', id: 'x' }, 'duplicate', true]);
    const b = new HttpError(400, { error: 'invalid_json' });
    assert.deepEqual([b.status, b.code, b.payload], [400, 'invalid_json', { error: 'invalid_json' }]);
    assert.deepEqual(new HttpError(404, 'not_found').payload, { error: 'not_found' });
  });
});
