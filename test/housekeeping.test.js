// The daily clean-up cron (GET|POST /api/cron/housekeeping), the cron table of vercel.json, and the channel
// import's "check the limits before anything is written".
import { describe, test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { setTestEnv, mockDb, call, makeOrg } from './helpers.js';

setTestEnv();
const { db } = await import('../lib/db.js');
const auth = await import('../lib/auth.js');
const orgs = await import('../lib/orgs.js');
const { handleRequest, invalidateSettings, HOUSEKEEPING_BUDGET_MS } = await import('../lib/handler.js');

const DAY = 86400000;
const uuid = () => crypto.randomUUID();
const ago = (ms) => new Date(Date.now() - ms).toISOString();
const CRON = { authorization: 'Bearer test-cron' };

describe('cron: housekeeping', () => {
  let tables;
  let A; // an active customer
  let B; // another active customer
  let old; // closed 8 days ago: due
  let fresh; // closed 6 days ago: still restorable
  let paused; // suspended
  const orgRow = (o) => tables.cv_orgs.find((r) => r.id === o.id);
  const rowsOf = (table, o) => (tables[table] || []).filter((r) => r.org_id === o.id);
  const cron = (headers = CRON, method = 'GET') => call(handleRequest, { method, url: '/api/cron/housekeeping', headers, body: method === 'GET' ? undefined : {} });

  beforeEach(() => {
    auth.invalidateKey();
    auth.invalidateSession();
    orgs.invalidateOrg();
    invalidateSettings();
    tables = mockDb(db, { cv_activity: [], cv_rate: [], cv_invites: [], cv_login_attempts: [], cv_channels: [], cv_settings: [], cv_accounts: [] });
    A = makeOrg(tables, 'Alpha');
    B = makeOrg(tables, 'Bravo');
    old = makeOrg(tables, 'Old');
    fresh = makeOrg(tables, 'Fresh');
    paused = makeOrg(tables, 'Paused', { status: 'suspended' });
    Object.assign(orgRow(old), { status: 'deleted', deleted_at: ago(7 * DAY + 60000) });
    Object.assign(orgRow(fresh), { status: 'deleted', deleted_at: ago(7 * DAY - 60000) });
    for (const o of [A, B, old, fresh, paused]) {
      tables.cv_channels.push({ id: uuid(), org_id: o.id, title: `${o.org.name} channel`, url: `https://www.youtube.com/@${o.org.name.toLowerCase()}` });
      tables.cv_activity.push(
        { id: tables.cv_activity.length + 1, org_id: o.id, at: ago(10 * DAY), action: 'reveal', detail: `${o.org.name} new` },
        { id: tables.cv_activity.length + 2, org_id: o.id, at: ago(100 * DAY), action: 'reveal', detail: `${o.org.name} 100 days` },
        { id: tables.cv_activity.length + 3, org_id: o.id, at: ago(400 * DAY), action: 'reveal', detail: `${o.org.name} 400 days` },
      );
    }
    tables.cv_settings.push({ org_id: B.id, k: 'retention', v: { activityDays: 30 } }); // Bravo keeps 30 days, Alpha the default 180
    tables.cv_rate.push(
      { org_id: A.id, bucket: 'd:ytFetchPerDay', win: ago(5 * DAY), n: 9 },
      { org_id: A.id, bucket: 'd:ytFetchPerDay', win: ago(3600e3), n: 4 },
      { org_id: B.id, bucket: 'm:org', win: ago(2 * 3600e3), n: 7 },
    );
    tables.cv_invites.push(
      { id: uuid(), kind: 'workspace', token_hash: 'a'.repeat(64), org_id: null, expires_at: ago(31 * DAY), used_at: null },
      { id: uuid(), kind: 'member', token_hash: 'b'.repeat(64), org_id: A.id, expires_at: ago(5 * DAY), used_at: null },
      { id: uuid(), kind: 'member', token_hash: 'c'.repeat(64), org_id: B.id, expires_at: new Date(Date.now() + DAY).toISOString(), used_at: null },
    );
    tables.cv_login_attempts.push({ id: 1, ip: '203.0.113.5', ident: 'x@example.com', ok: false, at: ago(2 * DAY) }, { id: 2, ip: '203.0.113.5', ident: 'x@example.com', ok: false, at: ago(60000) });
  });

  /** One run and what it wrote to the server log (console.log lines): the purge lines and the summary line. */
  async function logged(fn) {
    const real = console.log;
    const lines = [];
    console.log = (...a) => lines.push(a.join(' '));
    try {
      return [await fn(), lines];
    } finally {
      console.log = real;
    }
  }

  test('only the scheduler: no secret, a wrong secret and a signed-in admin are all refused, and nothing is touched', async () => {
    const before = JSON.stringify(tables);
    tables.cv_accounts.push({ id: uuid(), org_id: A.id, key_id: A.adminKey.id, email_lc: 'ops@example.com', name: 'Ops', pw_hash: 'x', disabled_at: null });
    const withAccount = JSON.stringify(tables);
    assert.notEqual(before, withAccount);
    for (const [name, headers] of Object.entries({
      'no header': {},
      'wrong secret': { authorization: 'Bearer wrong' },
      'the secret without Bearer': { authorization: 'test-cron' },
      'empty bearer': { authorization: 'Bearer ' },
      'a prefix of the secret': { authorization: 'Bearer test-cro' },
      'the secret in a query-like header': { 'x-cron-secret': 'test-cron' },
      'a signed-in admin': A.headers,
      'a signed-in admin with a wrong bearer': { ...A.headers, authorization: 'Bearer nope' },
    })) {
      for (const method of ['GET', 'POST']) {
        const r = await cron(headers, method);
        assert.deepEqual([r.status, r.json], [401, { error: 'unauthorized' }], `${name} ${method}`);
      }
    }
    assert.equal((await call(handleRequest, { url: '/api/cron/housekeeping?secret=test-cron' })).status, 401, 'never from the URL');
    // other methods and deeper paths are not the cron: they need a session like anything else
    assert.equal((await call(handleRequest, { method: 'DELETE', url: '/api/cron/housekeeping', headers: CRON })).status, 401);
    assert.equal((await call(handleRequest, { url: '/api/cron/housekeeping/now', headers: CRON })).status, 401);
    // sessions touched last_used at most; no row of data, no counter, no link, no workspace went
    assert.deepEqual(tables.cv_orgs.map((o) => o.name).sort(), ['Alpha', 'Bravo', 'Fresh', 'Old', 'Paused', 'Test workspace']);
    assert.equal(tables.cv_activity.length, 15);
    assert.equal(tables.cv_rate.filter((r) => r.bucket.startsWith('d:')).length, 2);
    assert.equal(tables.cv_invites.length, 3);
    assert.equal(tables.cv_login_attempts.length, 2);
    // a missing CRON_SECRET never means "open"
    const secret = process.env.CRON_SECRET;
    process.env.CRON_SECRET = '';
    try {
      const r = await cron({ authorization: 'Bearer ' });
      assert.ok(r.status === 401 || r.status === 500, `no CRON_SECRET: ${r.status}`);
      assert.equal(tables.cv_orgs.length, 6);
    } finally {
      process.env.CRON_SECRET = secret;
    }
  });

  test('a workspace closed more than 7 days ago is erased; a newer one, a suspended one and every other workspace are untouched', async () => {
    const [r, log] = await logged(() => cron());
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.purged, { ok: true, purged: [old.id] });
    assert.ok(!('audit' in r.json));
    assert.equal(r.json.ok, true);
    // the workspace row is gone (in Postgres every row with its org_id goes with it: test/schema.test.js)
    assert.deepEqual(tables.cv_orgs.map((o) => o.name).sort(), ['Alpha', 'Bravo', 'Fresh', 'Paused', 'Test workspace']);
    assert.deepEqual([orgRow(fresh).status, orgRow(paused).status, orgRow(A).status, orgRow(B).status], ['deleted', 'suspended', 'active', 'active']);
    // nobody else lost a channel
    for (const o of [A, B, fresh, paused]) assert.equal(rowsOf('cv_channels', o).length, 1, o.org.name);
    // activity: each ACTIVE workspace by its own retention; closed and suspended workspaces are left as they are
    assert.deepEqual(rowsOf('cv_activity', A).map((x) => x.detail), ['Alpha new', 'Alpha 100 days'], 'Alpha keeps 180 days');
    assert.deepEqual(rowsOf('cv_activity', B).map((x) => x.detail), ['Bravo new'], 'Bravo keeps 30 days');
    assert.equal(rowsOf('cv_activity', fresh).length, 3);
    assert.equal(rowsOf('cv_activity', paused).length, 3);
    assert.deepEqual(r.json.activity, { orgs: 3, removed: 3, failed: 0, skipped: 0 }); // Alpha, Bravo, the default test workspace
    // counters: older than 2 days, and minute windows older than an hour
    assert.deepEqual(r.json.rate, { ok: true, removed: 2 });
    assert.deepEqual(tables.cv_rate.map((x) => [x.org_id, x.bucket, x.n]), [[A.id, 'd:ytFetchPerDay', 4]]);
    // links that ran out more than 30 days ago; sign-in attempts older than a day
    assert.deepEqual([r.json.invites, r.json.logins], [{ ok: true, removed: 1 }, { ok: true, removed: 1 }]);
    assert.deepEqual(tables.cv_invites.map((i) => i.token_hash[0]).sort(), ['b', 'c']);
    assert.deepEqual(tables.cv_login_attempts.map((x) => x.id), [2]);
    // the record of it is the server log: two lines per erased workspace (before and after the delete) and one for the run
    assert.deepEqual(log.filter((l) => l.startsWith('[lifecycle] purge')).map((l) => l.split(':')[0]), [`[lifecycle] purge_due ${old.id}`, `[lifecycle] purge ${old.id}`]);
    assert.match(log.at(-1), /^\[cron\] housekeeping: 1 workspaces erased, 2 counters, 3 activity rows in 3 workspaces, 1 old links, 1 sign-in attempts$/);
    // the answer and the log: numbers and ids, nothing of a customer
    const text = JSON.stringify(r.json) + log.join('\n');
    for (const s of ['Alpha', 'Bravo', 'Old', 'channel', 'youtube', 'x@example.com', '203.0.113.5']) assert.ok(!text.includes(s), s);
    // no customer's activity log gets a row for it
    assert.ok(!tables.cv_activity.some((x) => /housekeeping|purge/.test(x.action)));

    // a second run the same day finds nothing; one minute later "Fresh" is still inside its 7 days
    const again = await cron(CRON, 'POST');
    assert.deepEqual([again.status, again.json.purged, again.json.rate.removed, again.json.activity.removed], [200, { ok: true, purged: [] }, 0, 0]);
    assert.ok(orgRow(fresh));
    // the signed-in people of the untouched workspaces go on working
    assert.equal((await call(handleRequest, { url: '/api/channels', headers: A.headers })).status, 200);
    assert.deepEqual((await call(handleRequest, { url: '/api/channels', headers: fresh.headers })).json, { error: 'workspace_deleted' });
  });

  test('one step failing is reported and does not stop the others', async () => {
    const remove = db.remove;
    db.remove = async (name, q) => {
      if (name === 'cv_invites') throw new Error('invites table is locked');
      return remove(name, q);
    };
    const [r, log] = await logged(() => cron());
    db.remove = remove;
    assert.equal(r.status, 500, 'the scheduler sees a failed run');
    assert.deepEqual([r.json.ok, r.json.invites], [false, { ok: false, error: 'failed' }], 'a stable word: the text of the database stays in the server log');
    assert.ok(!JSON.stringify(r.json).includes('locked'));
    assert.deepEqual([r.json.purged.purged, r.json.logins], [[old.id], { ok: true, removed: 1 }]);
    assert.match(log.at(-1), /^\[cron\] housekeeping: WITH ERRORS: /);
    assert.equal(tables.cv_invites.length, 3);
    assert.ok(HOUSEKEEPING_BUDGET_MS <= 120000);
  });

  test('repeating finance entries that came due are added, each in its own workspace', async () => {
    const month = new Date().toISOString().slice(0, 7);
    const repeat = (o) => ({ id: uuid(), org_id: o.id, kind: 'expense', amount: '5.00', currency: 'USD', category: 'Other', channel_id: null, client_id: null, person_id: null, note: '', day_of_month: 1, pending: false, active: true, start_month: month, last_generated_month: null });
    tables.cv_finance_repeats = [repeat(A), repeat(old), repeat(paused)];
    tables.cv_finance_entries = [];
    tables.cv_settings.push({ org_id: A.id, k: 'finance', v: { currency: 'USD' } }, { org_id: old.id, k: 'finance', v: { currency: 'USD' } }, { org_id: paused.id, k: 'finance', v: { currency: 'USD' } });
    const [r, log] = await logged(() => cron());
    assert.deepEqual([r.status, r.json.ok], [200, true]);
    assert.ok(!('traffic' in r.json) && !('aiLog' in r.json), 'no step of a removed feature');
    assert.deepEqual(r.json.repeats, { ok: true, orgs: 3, created: 1, failed: 0, skipped: 0 }, 'every active workspace was visited (Alpha, Bravo and the test workspace), not the closed or suspended ones; numbers only');
    assert.deepEqual(tables.cv_finance_entries.map((e) => [e.org_id, e.repeat_month]), [[A.id, month]], 'only the active workspace that has a repeat got its entry');
    assert.match(log.at(-1), /, 1 repeating finance entries added$/);
    // a second run adds nothing: one entry per repeat and month
    const again = await cron();
    assert.deepEqual([again.json.repeats.created, tables.cv_finance_entries.length], [0, 1]);
  });

  test('the purge is on record in the server log BEFORE the irreversible delete; a delete that fails erases nothing and the run fails', async () => {
    const remove = db.remove;
    const order = [];
    let broken = true;
    db.remove = async (name, q) => {
      if (name === 'cv_orgs') {
        if (broken) throw new Error('relation "cv_orgs" is read-only');
        order.push('DELETE cv_orgs');
      }
      return remove(name, q);
    };
    const real = console.log;
    console.log = (...a) => {
      const line = a.join(' ');
      const m = /^\[lifecycle\] (purge_due|purge) /.exec(line);
      if (m) order.push(m[1]);
      else if (line.startsWith('[cron] housekeeping:')) order.push('summary');
    };
    try {
      // 1. the delete cannot be done: the workspace stays, the run answers 500 with a stable word
      const r = await cron();
      assert.ok(orgRow(old), 'the closed workspace is still there');
      assert.equal(r.status, 500);
      assert.deepEqual([r.json.ok, r.json.purged], [false, { ok: false, error: 'purge_failed', purged: [] }]);
      assert.ok(!JSON.stringify(r.json).includes('read-only'), 'no database text in the answer');
      // 2. the database works again: intent line, delete, completion line, summary, in that order
      broken = false;
      order.length = 0;
      const ok = await cron();
      assert.deepEqual(ok.json.purged, { ok: true, purged: [old.id] });
      assert.deepEqual(order, ['purge_due', 'DELETE cv_orgs', 'purge', 'summary']);
      assert.equal(orgRow(old), undefined);
      // no table of an operator console is written by the run
      assert.deepEqual(Object.keys(tables).filter((t) => /vendor|audit|traffic|ai_log/.test(t)), []);
    } finally {
      console.log = real;
      db.remove = remove;
    }
  });
});

describe('vercel.json: crons', () => {
  const vercel = JSON.parse(fs.readFileSync(new URL('../vercel.json', import.meta.url), 'utf8'));
  const handler = fs.readFileSync(new URL('../lib/handler.js', import.meta.url), 'utf8');

  test('housekeeping runs once a day at 02:15 UTC; every entry runs at most once a day; every path is a route', () => {
    const of = (p) => vercel.crons.filter((c) => c.path === p).map((c) => c.schedule);
    assert.deepEqual(of('/api/cron/housekeeping'), ['15 2 * * *']);
    for (const c of vercel.crons) {
      // minute and hour are single numbers, the rest are stars: one run a day for this entry
      assert.match(c.schedule, /^([0-5]?\d) ([01]?\d|2[0-3]) \* \* \*$/, `${c.path} ${c.schedule}`);
      const name = /^\/api\/cron\/([a-z]+)$/.exec(c.path)?.[1];
      assert.ok(name && handler.includes(`r[0] === 'cron' && r[1] === '${name}'`), `${c.path} has no route`);
    }
    assert.equal(new Set(vercel.crons.map((c) => `${c.path} ${c.schedule}`)).size, vercel.crons.length);
    assert.deepEqual([...new Set(vercel.crons.map((c) => c.path))].sort(), ['/api/cron/housekeeping', '/api/cron/policy', '/api/cron/refresh', '/api/cron/research', '/api/cron/review']);
    // every cron route in the handler checks the scheduler's secret first
    const routes = [...handler.matchAll(/r\[0\] === 'cron' && r\[1\] === '([a-z]+)'\)\s*(?:return await )?\s*(?:\n\s*return await )?(routeCron\w*)\(ctx\)/g)];
    assert.equal(routes.length, 5);
    for (const [, name, fn] of routes) {
      const body = handler.slice(handler.indexOf(`async function ${fn}(ctx) {`));
      assert.match(body.slice(0, 120), /\{\s*cronAuth\(ctx\);/, `${name}: cronAuth is the first statement`);
    }
  });
});

describe('channel import: the limits are checked before anything is written', () => {
  let tables;
  let A;
  const post = (body) => call(handleRequest, { method: 'POST', url: '/api/import', body, headers: A.headers });

  beforeEach(() => {
    auth.invalidateKey();
    auth.invalidateSession();
    orgs.invalidateOrg();
    invalidateSettings();
    tables = mockDb(db, { cv_channels: [], cv_teams: [], cv_activity: [], cv_settings: [], cv_stats: [], cv_alerts: [], cv_gmails: [] });
    A = makeOrg(tables, 'Alpha', { limits: { teams: 2, channels: 3 } });
    const blue = A.addTeam('Blue');
    tables.cv_channels.push({ id: uuid(), org_id: A.id, url: 'https://www.youtube.com/@existing', handle: '@existing', title: 'Existing', team_id: blue.id, status: 'active', notes: '', secrets: null });
  });
  const teams = () => tables.cv_teams.filter((t) => t.org_id === A.id).map((t) => t.name).sort();
  const channels = () => tables.cv_channels.filter((c) => c.org_id === A.id).length;

  test('mode=update: a team named by an "update existing" row is not created when the import is refused for its channels', async () => {
    // 1 channel + 3 new = 4 > 3: refused. The first row would have made the team "Green" for the existing channel.
    const r = await post({ mode: 'update', rows: [{ url: 'https://www.youtube.com/@existing', team: 'Green' }, { url: 'https://www.youtube.com/@n1' }, { url: 'https://www.youtube.com/@n2' }, { url: 'https://www.youtube.com/@n3' }] });
    assert.deepEqual([r.status, r.json], [409, { error: 'limit_reached', limit: 'channels', max: 3 }]);
    assert.deepEqual(teams(), ['Blue'], 'no team was left behind');
    assert.equal(channels(), 1);
    assert.equal(tables.cv_channels[0].team_id, tables.cv_teams[0].id, 'the existing channel was not moved');
    assert.ok(!tables.cv_activity.some((x) => ['team_create', 'edit', 'import'].includes(x.action)));
  });

  test('teams of update rows and of new channels are counted together: one too many refuses the whole import', async () => {
    // Blue exists; the import names Green (update row) and Red (new channel): 3 teams > 2
    const r = await post({ mode: 'update', rows: [{ url: 'https://www.youtube.com/@existing', team: 'Green' }, { url: 'https://www.youtube.com/@n1', team: 'Red' }] });
    assert.deepEqual([r.status, r.json], [409, { error: 'limit_reached', limit: 'teams', max: 2 }]);
    assert.deepEqual(teams(), ['Blue']);
    assert.equal(channels(), 1);
    // the same team named twice (any case) is one team: Blue + Green = 2 fits
    const ok = await post({ mode: 'update', rows: [{ url: 'https://www.youtube.com/@existing', team: 'Green' }, { url: 'https://www.youtube.com/@n1', team: 'green' }] });
    assert.deepEqual([ok.status, ok.json.created, ok.json.updated, ok.json.errors], [200, 1, 1, []]);
    assert.deepEqual(teams(), ['Blue', 'Green']);
    const green = tables.cv_teams.find((t) => t.name === 'Green').id;
    assert.deepEqual(tables.cv_channels.filter((c) => c.org_id === A.id).map((c) => c.team_id), [green, green]);
  });
});

describe('configuration: .env.example', () => {
  test('lists every environment variable the code reads, and nothing it no longer reads', () => {
    const root = new URL('../', import.meta.url);
    const files = ['server.js', ...['lib', 'lib/routes', 'api', 'scripts'].flatMap((d) => fs.readdirSync(new URL(d + '/', root)).filter((f) => /\.m?js$/.test(f)).map((f) => `${d}/${f}`))];
    const read = new Set();
    for (const f of files) {
      const src = fs.readFileSync(new URL(f, root), 'utf8');
      for (const m of src.matchAll(/\b(?:process\.)?env\.([A-Z][A-Z0-9_]+)\b/g)) read.add(m[1]);
      for (const m of src.matchAll(/process\.env\[['"]([A-Z][A-Z0-9_]+)['"]\]/g)) read.add(m[1]);
    }
    // lib/env.js names the required ones in a list, scripts name theirs in a list too
    for (const k of ['SUPABASE_URL', 'SUPABASE_KEY', 'DB_APP_SECRET', 'MASTER_KEY', 'KEY_PEPPER', 'SESSION_SECRET', 'CRON_SECRET']) read.add(k);
    const example = fs.readFileSync(new URL('.env.example', root), 'utf8');
    const listed = new Set([...example.matchAll(/^([A-Z][A-Z0-9_]+)=/gm)].map((m) => m[1]));
    const platform = ['VERCEL', 'NODE_ENV', 'VERCEL_URL', 'VERCEL_PROJECT_PRODUCTION_URL', 'DEX_LICENSE_REQUIRED', 'NODE_TEST_CONTEXT']; // set by the host, named in a comment only
    for (const k of platform) {
      assert.ok(read.has(k) && !listed.has(k), `${k}: set by the platform, not a line to fill in`);
      assert.ok(example.split(/\r?\n/).some((line) => line.startsWith('#') && line.includes(k)), `${k} is not mentioned in .env.example`);
    }
    assert.deepEqual([...listed].sort(), [...read].filter((k) => !platform.includes(k)).sort());
    // one comment line above every variable; no value that could be a real secret
    const lines = example.split(/\r?\n/);
    lines.forEach((line, i) => {
      const m = /^([A-Z][A-Z0-9_]+)=(.*)$/.exec(line);
      if (!m) return;
      assert.match(lines[i - 1] || '', /^# \S/, `${m[1]}: no comment line above it`);
      assert.ok(['', 'https://your-project-ref.supabase.co', 'https://your-app.vercel.app', 'Dex', 'dex', '5180'].includes(m[2]), `${m[1]} has a value in the example file`);
    });
    // the one-time setup token is a line to fill in, never a value in the example; the optional word filter is empty
    assert.match(example, /^SETUP_TOKEN=$/m);
    assert.match(example, /^ASSISTANT_DENY_TERMS=$/m);
    assert.ok(!/SIGNUP_MODE|VENDOR_|TRAFFIC_|AI_LOG_/.test(example));
    // grouped: Required, then Optional, then Local only
    const at = (s) => example.indexOf(s);
    assert.ok(at('Required') > 0 && at('Required') < at('SUPABASE_URL=') && at('SETUP_TOKEN=') < at('Optional') && at('Optional') < at('BRAND_NAME=') && at('DEBUG_TIMING=') < at('Local only'));
  });
});
