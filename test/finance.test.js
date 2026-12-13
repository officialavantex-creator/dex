// Finances (lib/finance.js, lib/routes/finance.js): sums in cents, month edges, validation,
// soft delete, CSV, the entry cap, and the tenancy attacks (workspace B against workspace A, team keys).
import { describe, test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import { setTestEnv, mockDb, call, makeOrg } from './helpers.js';

setTestEnv();
const { db } = await import('../lib/db.js');
const auth = await import('../lib/auth.js');
const orgs = await import('../lib/orgs.js');
const { handleRequest, invalidateSettings } = await import('../lib/handler.js');
const fin = await import('../lib/finance.js');
const { HttpError } = await import('../lib/http-error.js');

/** Like helpers.call, but keeps the raw body (the CSV download is not JSON). */
async function callRaw(url, headers) {
  const req = Readable.from([]);
  Object.assign(req, { method: 'GET', url, headers: { host: 'localhost', ...headers }, socket: { remoteAddress: '127.0.0.1' } });
  const res = {
    statusCode: 0,
    headers: {},
    body: '',
    headersSent: false,
    writeHead(code, h) {
      this.statusCode = code;
      this.headers = { ...this.headers, ...h };
      this.headersSent = true;
    },
    setHeader(k, v) {
      this.headers[k] = v;
    },
    end(b) {
      if (b) this.body += b;
    },
  };
  await handleRequest(req, res);
  return { status: res.statusCode, headers: res.headers, body: res.body };
}

/** Minimal RFC 4180 reader for the assertions: text -> rows of cells. */
function readCsv(text) {
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  const s = text.replace(/^﻿/, '');
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quoted) {
      if (c === '"' && s[i + 1] === '"') (cell += '"'), i++;
      else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') (row.push(cell), (cell = ''));
    else if (c === '\r' && s[i + 1] === '\n') (row.push(cell), rows.push(row), (row = []), (cell = ''), i++);
    else cell += c;
  }
  return rows;
}

describe('finances', () => {
  let tables;
  let A;
  let B;
  const get = (who, url) => call(handleRequest, { url, headers: who.headers });
  const send = (who, method, url, body) => call(handleRequest, { method, url, body, headers: who.headers });
  const add = (who, body) => send(who, 'POST', '/api/finance/entries', { kind: 'income', amount: '10.00', day: '2026-03-10', category: 'AdSense', ...body });
  const addChannel = (org, title, team_id = null) => {
    const row = { id: crypto.randomUUID(), org_id: org.id, title, team_id, url: `https://www.youtube.com/@${title.replace(/\W/g, '')}`, status: 'active' };
    (tables.cv_channels ||= []).push(row);
    return row;
  };
  const live = (org) => (tables.cv_finance_entries || []).filter((r) => r.org_id === org.id && !r.deleted_at);

  beforeEach(() => {
    auth.invalidateKey();
    auth.invalidateSession();
    orgs.invalidateOrg();
    invalidateSettings();
    tables = mockDb(db, {});
    A = makeOrg(tables, 'Alpha');
    B = makeOrg(tables, 'Bravo');
    // both workspaces chose their main currency already (a workspace that never chose is asked first: finance2.test.js)
    for (const o of [A, B]) (tables.cv_settings ||= []).push({ org_id: o.id, k: 'finance', v: { currency: 'USD' } });
  });

  /* ---------- money helpers ---------- */

  test('amounts: parsed to integer cents, never rounded silently', () => {
    const code = (v) => {
      try {
        return fin.parseAmount(v);
      } catch (e) {
        assert.ok(e instanceof HttpError && e.status === 400, String(e));
        return e.code;
      }
    };
    assert.deepEqual([code('12.5'), code('12.50'), code(12.5), code('0.01'), code(7), code(' 3 '), code('1000000000.00')], [1250, 1250, 1250, 1, 700, 300, 100000000000]);
    for (const v of ['', 'abc', '1,50', '1.234', '-5', '+5', '1e3', '.5', '5.', '0x10', null, undefined, true, {}, [], NaN, Infinity, 0.1 + 0.2, 1e21, '12 000']) {
      assert.equal(code(v), 'bad_amount', `amount ${String(v)}`);
    }
    assert.equal(code('0'), 'amount_not_positive');
    assert.equal(code('0.00'), 'amount_not_positive');
    assert.equal(code(0), 'amount_not_positive');
    assert.equal(code('1000000000.01'), 'amount_too_large');
    assert.equal(code('9999999999999'), 'amount_too_large');
    assert.deepEqual([fin.formatCents(0), fin.formatCents(5), fin.formatCents(1250), fin.formatCents(-3050), fin.formatCents(100000000000)], ['0.00', '0.05', '12.50', '-30.50', '1000000000.00']);
    // what the database hands back: a JSON number from PostgREST, the string we wrote in the test database
    assert.deepEqual([fin.centsOf(12.5), fin.centsOf('12.50'), fin.centsOf(0.07), fin.centsOf(1.15), fin.centsOf(999999999.99), fin.centsOf(null)], [1250, 1250, 7, 115, 99999999999, 0]);
  });

  test('days and months: real calendar days only, month ranges roll over the year', () => {
    assert.equal(fin.parseDay('2026-02-28'), '2026-02-28');
    assert.equal(fin.parseDay('2028-02-29'), '2028-02-29', 'leap day');
    for (const v of ['2026-02-29', '2026-02-30', '2026-13-01', '2026-00-10', '2026-1-5', '26-01-05', '2026/01/05', '1999-12-31', '2101-01-01', '', null, 20260105, '2026-01-05T00:00:00Z']) {
      assert.equal(fin.parseDay(v), null, String(v));
    }
    assert.deepEqual(fin.monthRange('2026-12'), { month: '2026-12', start: '2026-12-01', end: '2027-01-01', prev: '2026-11', next: '2027-01' });
    assert.deepEqual(fin.monthRange('2026-01'), { month: '2026-01', start: '2026-01-01', end: '2026-02-01', prev: '2025-12', next: '2026-02' });
    for (const v of ['2026-13', '2026-00', '2026-1', '202601', '2026', '', null, '1999-12']) assert.equal(fin.monthRange(v), null, String(v));
    assert.equal(fin.currentMonth(Date.UTC(2026, 11, 31, 23, 59)), '2026-12');
  });

  /* ---------- totals and breakdowns ---------- */

  test('month: totals, by channel, by team, by category, entries newest first, previous month', async () => {
    const blue = A.addTeam('Blue');
    const red = A.addTeam('Red');
    const c1 = addChannel(A, 'Space One', blue.id);
    const c2 = addChannel(A, 'Garden Two', red.id);
    const made = [
      await add(A, { kind: 'income', amount: '1000.10', day: '2026-03-05', category: 'AdSense', channelId: c1.id }),
      await add(A, { kind: 'income', amount: '0.20', day: '2026-03-06', category: 'adsense', channelId: c1.id }), // respelled as the suggestion
      await add(A, { kind: 'expense', amount: '300.05', day: '2026-03-07', category: 'Editors', channelId: c1.id, note: 'March edit' }),
      await add(A, { kind: 'income', amount: 250, day: '2026-03-08', category: 'Sponsorship', channelId: c2.id }),
      await add(A, { kind: 'expense', amount: '49.99', day: '2026-03-09', category: 'Tools' }), // no channel, no team
      await add(A, { kind: 'expense', amount: '20', day: '2026-03-10', category: 'Other', teamId: blue.id }), // a team cost without a channel
      await add(A, { kind: 'income', amount: '70.00', day: '2026-02-20', category: 'AdSense', channelId: c1.id }), // previous month
      await add(A, { kind: 'expense', amount: '10.50', day: '2026-02-21', category: 'Tools' }),
    ];
    for (const r of made) assert.equal(r.status, 201, JSON.stringify(r.json));
    assert.deepEqual(
      { ...made[2].json.entry, id: 0, createdAt: 0 },
      { id: 0, kind: 'expense', amount: '300.05', currency: 'USD', rate: '1', amountMain: '300.05', status: 'paid', dueDate: null, overdue: false, day: '2026-03-07', category: 'Editors', channelId: c1.id, channelTitle: 'Space One', teamId: blue.id, teamName: 'Blue', personId: null, personName: null, clientId: null, clientName: null, repeatId: null, repeatMonth: null, note: 'March edit', createdBy: 'Alpha admin', createdAt: 0, updatedAt: null, deletedAt: null },
    );
    assert.equal(made[1].json.entry.category, 'AdSense');
    assert.equal(live(A).find((r) => r.note === 'March edit').created_by, A.adminKey.id);

    const r = await get(A, '/api/finance?month=2026-03');
    assert.equal(r.status, 200);
    const j = r.json;
    assert.deepEqual([j.month, j.currency], ['2026-03', 'USD']);
    assert.deepEqual(j.totals, { income: '1250.30', expense: '370.04', net: '880.26' });
    assert.deepEqual(j.prev, { month: '2026-02', income: '70.00', expense: '10.50', net: '59.50' });
    assert.deepEqual(j.byChannel, [
      { channelId: c1.id, title: 'Space One', income: '1000.30', expense: '300.05', net: '700.25' },
      { channelId: c2.id, title: 'Garden Two', income: '250.00', expense: '0.00', net: '250.00' },
      { channelId: null, title: null, income: '0.00', expense: '69.99', net: '-69.99' },
    ]);
    assert.deepEqual(j.byTeam, [
      { teamId: blue.id, name: 'Blue', income: '1000.30', expense: '320.05', net: '680.25' },
      { teamId: red.id, name: 'Red', income: '250.00', expense: '0.00', net: '250.00' },
      { teamId: null, name: null, income: '0.00', expense: '49.99', net: '-49.99' },
    ]);
    assert.deepEqual(j.byCategory, [
      { kind: 'income', category: 'AdSense', total: '1000.30', count: 2 },
      { kind: 'income', category: 'Sponsorship', total: '250.00', count: 1 },
      { kind: 'expense', category: 'Editors', total: '300.05', count: 1 },
      { kind: 'expense', category: 'Tools', total: '49.99', count: 1 },
      { kind: 'expense', category: 'Other', total: '20.00', count: 1 },
    ]);
    assert.deepEqual(j.entries.map((e) => e.day), ['2026-03-10', '2026-03-09', '2026-03-08', '2026-03-07', '2026-03-06', '2026-03-05']);
    assert.deepEqual([j.entryCount, j.truncated, 'deleted' in j], [6, false, false]);
    assert.deepEqual(j.categories, { income: ['AdSense', 'Sponsorship', 'Client payment', 'Channel sale', 'Other'], expense: ['Tools & subscriptions', 'Accounts', 'Office & internet', 'Other'], team: ['Editor', 'Voice artist', 'Writer', 'Thumbnail designer', 'Manager'] });
    // the sums of the parts are the totals, to the cent
    const cents = (s) => Math.round(Number(s) * 100);
    for (const list of [j.byChannel, j.byTeam]) {
      assert.equal(list.reduce((n, x) => n + cents(x.income), 0), cents(j.totals.income));
      assert.equal(list.reduce((n, x) => n + cents(x.expense), 0), cents(j.totals.expense));
    }
    // an empty month is zeros, not an error; no month = the current one
    const empty = (await get(A, '/api/finance?month=2030-07')).json;
    assert.deepEqual([empty.totals, empty.entries, empty.byChannel, empty.byTeam, empty.byCategory], [{ income: '0.00', expense: '0.00', net: '0.00' }, [], [], [], []]);
    assert.equal((await get(A, '/api/finance')).json.month, new Date().toISOString().slice(0, 7));
  });

  test('no float drift: 1,000 entries of 0.10 and of 0.01 add up exactly', async () => {
    await A.run(async () => {
      const rows = [];
      for (let i = 0; i < 1000; i++) {
        rows.push({ kind: 'income', amount: '0.10', day: '2026-05-10', category: 'AdSense', note: '' });
        rows.push({ kind: 'expense', amount: 0.01, day: '2026-05-11', category: 'Tools', note: '' }); // PostgREST sends numbers
      }
      rows.push({ kind: 'income', amount: 0.1, day: '2026-05-12', category: 'Other', note: '' }, { kind: 'income', amount: 0.2, day: '2026-05-12', category: 'Other', note: '' });
      await db.insert('cv_finance_entries', rows);
    });
    const j = (await get(A, '/api/finance?month=2026-05')).json;
    assert.deepEqual(j.totals, { income: '100.30', expense: '10.00', net: '90.30' });
    assert.equal(j.byCategory.find((c) => c.category === 'Other').total, '0.30');
    assert.deepEqual([j.entries.length, j.entryCount, j.truncated], [500, 2002, true], 'the list is capped, the totals are not');
    assert.equal((await get(A, '/api/finance/year?year=2026')).json.months[4].net, '90.30');
  });

  test('month boundaries: the first and the last day belong to their own month, December rolls into January', async () => {
    for (const [day, amount] of [['2026-01-31', '1'], ['2026-02-01', '2'], ['2026-02-28', '4'], ['2026-03-01', '8'], ['2025-12-31', '16'], ['2026-01-01', '32'], ['2026-12-31', '64'], ['2027-01-01', '128']]) {
      assert.equal((await add(A, { day, amount })).status, 201);
    }
    const month = async (m) => (await get(A, `/api/finance?month=${m}`)).json;
    const feb = await month('2026-02');
    assert.deepEqual([feb.totals.income, feb.prev.income, feb.entries.map((e) => e.day)], ['6.00', '33.00', ['2026-02-28', '2026-02-01']]);
    const jan = await month('2026-01');
    assert.deepEqual([jan.totals.income, jan.prev.month, jan.prev.income], ['33.00', '2025-12', '16.00']);
    assert.deepEqual([(await month('2026-12')).totals.income, (await month('2027-01')).totals.income, (await month('2027-01')).prev.income], ['64.00', '128.00', '64.00']);
    assert.equal((await month('2026-03')).totals.income, '8.00');

    const y = (await get(A, '/api/finance/year?year=2026')).json;
    assert.deepEqual([y.year, y.currency, y.months.length], [2026, 'USD', 12]);
    assert.deepEqual(y.months.map((m) => m.month), ['01', '02', '03', '04', '05', '06', '07', '08', '09', '10', '11', '12'].map((m) => `2026-${m}`));
    assert.deepEqual(y.months.map((m) => m.income), ['33.00', '6.00', '8.00', '0.00', '0.00', '0.00', '0.00', '0.00', '0.00', '0.00', '0.00', '64.00']);
    assert.deepEqual(y.totals, { income: '111.00', expense: '0.00', net: '111.00' }, '2025-12-31 and 2027-01-01 are not in 2026');
    assert.equal((await get(A, '/api/finance/year?year=2025')).json.totals.income, '16.00');
    assert.equal((await get(A, '/api/finance/year')).json.year, new Date().getUTCFullYear());
    for (const bad of ['26', '1999', '2101', 'abcd', '2026-01']) assert.deepEqual((await get(A, `/api/finance/year?year=${bad}`)).json, { error: 'bad_year' }, bad);
    for (const bad of ['2026-13', '2026', '2026-1', 'march', '2026-03-01']) {
      const r = await get(A, `/api/finance?month=${bad}`);
      assert.deepEqual([r.status, r.json], [400, { error: 'bad_month' }], bad);
    }
  });

  /* ---------- validation ---------- */

  test('validation: every bad field has its own error code and nothing is stored', async () => {
    const ok = { kind: 'expense', amount: '5.00', day: '2026-03-10', category: 'Tools' };
    const cases = [
      [{ ...ok, kind: 'transfer' }, 'bad_kind'],
      [{ ...ok, kind: undefined }, 'bad_kind'],
      [{ ...ok, kind: 'Income' }, 'bad_kind'],
      [{ ...ok, amount: undefined }, 'bad_amount'],
      [{ ...ok, amount: 'ten' }, 'bad_amount'],
      [{ ...ok, amount: '1.999' }, 'bad_amount'],
      [{ ...ok, amount: -5 }, 'bad_amount'],
      [{ ...ok, amount: 0 }, 'amount_not_positive'],
      [{ ...ok, amount: '2000000000' }, 'amount_too_large'],
      [{ ...ok, day: undefined }, 'bad_day'],
      [{ ...ok, day: '2026-02-30' }, 'bad_day'],
      [{ ...ok, day: '10/03/2026' }, 'bad_day'],
      [{ ...ok, category: undefined }, 'category_required'],
      [{ ...ok, category: '   ' }, 'category_required'],
      [{ ...ok, category: 42 }, 'category_required'],
      [{ ...ok, category: 'x'.repeat(41) }, 'category_too_long'],
      [{ ...ok, note: 'n'.repeat(301) }, 'note_too_long'],
      [{ ...ok, note: 5 }, 'bad_note'],
      [{ ...ok, channelId: 'not-a-uuid' }, 'bad_channel_id'],
      [{ ...ok, channelId: 7 }, 'bad_channel_id'],
      [{ ...ok, teamId: 'x' }, 'bad_team_id'],
      [{ ...ok, channelId: crypto.randomUUID() }, 'channel_not_found'],
      [{ ...ok, teamId: crypto.randomUUID() }, 'team_not_found'],
      [{ ...ok, currency: 'EUR' }, 'currency_not_set'], // not one of the workspace's currencies
      [{ ...ok, currency: 'nope' }, 'bad_currency'],
      [{ ...ok, status: 'late' }, 'bad_status'],
      [{ ...ok, dueDate: '2026-02-30' }, 'bad_due_date'],
      [{ ...ok, personId: 'x' }, 'bad_person_id'],
      [{ ...ok, clientId: 'x' }, 'bad_client_id'],
      [{ ...ok, personId: crypto.randomUUID() }, 'person_not_found'],
      [{ ...ok, clientId: crypto.randomUUID() }, 'client_not_found'],
      [{ ...ok, repeat: 'yes' }, 'bad_repeat'],
      [{ ...ok, repeat: { dayOfMonth: 32 } }, 'bad_day_of_month'],
      [{ ...ok, created_by: A.adminKey.id }, 'unknown_field'],
      [{ ...ok, deleted_at: null }, 'unknown_field'],
      [{ ...ok, id: crypto.randomUUID() }, 'unknown_field'],
    ];
    for (const [body, code] of cases) {
      const r = await send(A, 'POST', '/api/finance/entries', body);
      assert.deepEqual([r.status, r.json.error], [400, code], JSON.stringify(body).slice(0, 80));
    }
    assert.equal((await send(A, 'POST', '/api/finance/entries', { ...ok, org_id: B.id })).json.error, 'org_id_not_allowed');
    assert.equal(live(A).length, 0);
    assert.equal((tables.cv_activity || []).filter((a) => String(a.action).startsWith('finance_')).length, 0);
    // the edges that ARE allowed
    const fine = await send(A, 'POST', '/api/finance/entries', { ...ok, category: `  ${'c'.repeat(40)}  `, note: ` ${'n'.repeat(300)}\r\nx`.slice(0, 301).trimEnd(), channelId: null, teamId: null });
    assert.equal(fine.status, 201, JSON.stringify(fine.json));
    assert.deepEqual([fine.json.entry.category.length, fine.json.entry.note.length], [40, 300]);
    const tidy = await send(A, 'POST', '/api/finance/entries', { ...ok, category: 'Voice\tover\n fees', note: 'line one\r\nline\u0000two' });
    assert.deepEqual([tidy.json.entry.category, tidy.json.entry.note], ['Voice over fees', 'line one\nline two']);
    // a stored row is exactly what was validated
    const row = live(A).at(-1);
    assert.deepEqual([row.kind, row.amount, row.day, row.org_id, row.created_by_name], ['expense', '5.00', '2026-03-10', A.id, 'Alpha admin']);
    // a body that is too large or not JSON never reaches the module
    assert.equal((await send(A, 'POST', '/api/finance/entries', { ...ok, note: 'x'.repeat(5000) })).status, 413);
  });

  test('edit: only the sent fields change; strict like create; a deleted entry cannot be edited', async () => {
    const team = A.addTeam('Blue');
    const ch = addChannel(A, 'Space One', team.id);
    const id = (await add(A, { amount: '10.00', channelId: ch.id, note: 'first' })).json.entry.id;
    const patch = (body, who = A, eid = id) => send(who, 'PATCH', `/api/finance/entries/${eid}`, body);

    const r = await patch({ amount: '12.34', note: 'second' });
    assert.deepEqual([r.status, r.json.changed, r.json.entry.amount, r.json.entry.note, r.json.entry.channelId, r.json.entry.teamId], [200, ['amount', 'note'], '12.34', 'second', ch.id, team.id]);
    assert.ok(r.json.entry.updatedAt);
    const same = await patch({ amount: 12.34, note: 'second' });
    assert.deepEqual([same.status, same.json.changed], [200, []], 'nothing really changed: no write, no activity row');
    const clear = await patch({ channelId: null, teamId: null, kind: 'expense', category: 'tools', day: '2026-04-01' });
    assert.deepEqual([clear.json.changed, clear.json.entry.channelId, clear.json.entry.teamId, clear.json.entry.kind, clear.json.entry.category, clear.json.entry.day], [['kind', 'day', 'category', 'channelId', 'teamId'], null, null, 'expense', 'Tools', '2026-04-01']);
    assert.equal((await get(A, '/api/finance?month=2026-03')).json.entryCount, 0, 'it moved to April');
    assert.deepEqual((await get(A, '/api/finance?month=2026-04')).json.totals, { income: '0.00', expense: '12.34', net: '-12.34' });

    for (const [body, code] of [[{}, 'nothing_to_change'], [{ amount: '0' }, 'amount_not_positive'], [{ kind: 'x' }, 'bad_kind'], [{ day: '2026-02-31' }, 'bad_day'], [{ category: '' }, 'category_required'], [{ note: 'n'.repeat(301) }, 'note_too_long'], [{ id: crypto.randomUUID() }, 'unknown_field'], [{ createdBy: 'me' }, 'unknown_field'], [{ deletedAt: null }, 'unknown_field'], [{ channelId: crypto.randomUUID() }, 'channel_not_found'], [{ teamId: crypto.randomUUID() }, 'team_not_found']]) {
      const bad = await patch(body);
      assert.deepEqual([bad.status, bad.json.error], [400, code], JSON.stringify(body));
    }
    for (const eid of [crypto.randomUUID(), 'nope', '1 or 1=1']) {
      const gone = await patch({ note: 'x' }, A, encodeURIComponent(eid));
      assert.deepEqual([gone.status, gone.json], [404, { error: 'not_found' }], eid);
    }
    assert.equal((await send(A, 'DELETE', `/api/finance/entries/${id}`)).status, 200);
    const dead = await patch({ note: 'after delete' });
    assert.deepEqual([dead.status, dead.json], [409, { error: 'entry_deleted' }]);
    assert.equal(tables.cv_finance_entries.find((x) => x.id === id).note, 'second');
  });

  /* ---------- soft delete / restore ---------- */

  test('delete is soft: the entry leaves every total, stays in the table, and comes back with restore', async () => {
    const keep = (await add(A, { amount: '100.00', day: '2026-03-05' })).json.entry;
    const drop = (await add(A, { amount: '40.00', day: '2026-03-06', kind: 'expense', category: 'Tools' })).json.entry;
    const totals = async () => (await get(A, '/api/finance?month=2026-03')).json.totals;
    assert.deepEqual(await totals(), { income: '100.00', expense: '40.00', net: '60.00' });

    const del = await send(A, 'DELETE', `/api/finance/entries/${drop.id}`);
    assert.deepEqual([del.status, del.json.ok, del.json.entry.id, typeof del.json.entry.deletedAt], [200, true, drop.id, 'string']);
    const row = tables.cv_finance_entries.find((x) => x.id === drop.id);
    assert.ok(row && row.deleted_at && row.deleted_by_name === 'Alpha admin', 'the row is still there');
    assert.deepEqual(await totals(), { income: '100.00', expense: '0.00', net: '100.00' });
    const month = (await get(A, '/api/finance?month=2026-03')).json;
    assert.deepEqual([month.entries.map((e) => e.id), month.byCategory.length, 'deleted' in month], [[keep.id], 1, false]);
    assert.equal((await get(A, '/api/finance/year?year=2026')).json.totals.expense, '0.00');
    const csv = await callRaw('/api/finance/export?from=2026-03-01&to=2026-03-31', A.headers);
    assert.ok(!csv.body.includes(drop.id) && csv.body.includes(keep.id), 'a deleted entry is not exported');
    const trash = (await get(A, '/api/finance?month=2026-03&deleted=1')).json;
    assert.deepEqual(trash.deleted.map((e) => [e.id, e.amount]), [[drop.id, '40.00']]);
    assert.deepEqual(trash.totals, { income: '100.00', expense: '0.00', net: '100.00' });

    const again = await send(A, 'DELETE', `/api/finance/entries/${drop.id}`);
    assert.deepEqual([again.status, again.json], [409, { error: 'already_deleted' }]);
    const live1 = await send(A, 'POST', `/api/finance/entries/${keep.id}/restore`);
    assert.deepEqual([live1.status, live1.json], [409, { error: 'not_deleted' }]);

    const back = await send(A, 'POST', `/api/finance/entries/${drop.id}/restore`);
    assert.deepEqual([back.status, back.json.entry.id, back.json.entry.deletedAt], [200, drop.id, null]);
    assert.deepEqual(await totals(), { income: '100.00', expense: '40.00', net: '60.00' });
    assert.equal(row.deleted_by_name, null);
    for (const eid of [crypto.randomUUID(), 'nope']) {
      assert.equal((await send(A, 'DELETE', `/api/finance/entries/${eid}`)).status, 404);
      assert.equal((await send(A, 'POST', `/api/finance/entries/${eid}/restore`)).status, 404);
    }
  });

  /* ---------- settings ---------- */

  test('currency: the one the workspace chose, one ISO 4217 code, a new label while everything is in it', async () => {
    assert.equal((await get(A, '/api/finance?month=2026-03')).json.currency, 'USD');
    const put = (who, body) => send(who, 'PUT', '/api/finance/settings', body);
    const r = await put(A, { currency: 'gbp' });
    assert.deepEqual([r.status, r.json], [200, { currency: 'GBP', second: null, rate: null, ratePer: null, rateAt: null, needsSetup: false }]);
    assert.deepEqual(tables.cv_settings.filter((s) => s.k === 'finance').map((s) => [s.org_id, s.v]), [[A.id, { currency: 'GBP' }], [B.id, { currency: 'USD' }]]);
    assert.equal((await get(A, '/api/finance?month=2026-03')).json.currency, 'GBP');
    assert.equal((await get(A, '/api/finance/year?year=2026')).json.currency, 'GBP');
    assert.equal((await put(A, { currency: 'EUR' })).json.currency, 'EUR');
    assert.equal(tables.cv_settings.filter((s) => s.k === 'finance' && s.org_id === A.id).length, 1, 'an upsert, not a second row');
    for (const bad of ['', 'US', 'USDT', 'U$D', '123', 'ZZZ', 'Dollar', null, 840, ['USD']]) {
      const b = await put(A, { currency: bad });
      assert.deepEqual([b.status, b.json], [400, { error: 'bad_currency' }], String(bad));
    }
    assert.deepEqual((await put(A, { currency: 'USD', main: 'USD' })).json, { error: 'unknown_field', field: 'main' });
    assert.equal(tables.cv_settings.find((s) => s.k === 'finance' && s.org_id === A.id).v.currency, 'EUR');
    // a broken settings row never breaks the page: the workspace is asked to choose again
    tables.cv_settings.find((s) => s.k === 'finance' && s.org_id === A.id).v = { currency: 'not a code' };
    const broken = (await get(A, '/api/finance?month=2026-03')).json;
    assert.deepEqual([broken.currency, broken.settings.needsSetup], [null, true]);
    // the other settings of the workspace are untouched and the handler's own settings page still answers
    assert.equal((await get(A, '/api/settings')).status, 200);
  });

  /* ---------- CSV ---------- */

  test('CSV cells: formula starters get a quote, quotes are doubled, every cell is quoted', () => {
    assert.equal(fin.csvCell('plain'), '"plain"');
    assert.equal(fin.csvCell(''), '""');
    assert.equal(fin.csvCell(null), '""');
    assert.equal(fin.csvCell('=1+1'), '"\'=1+1"');
    assert.equal(fin.csvCell('+1 555'), '"\'+1 555"');
    assert.equal(fin.csvCell('-5'), '"\'-5"');
    assert.equal(fin.csvCell('@SUM(A1)'), '"\'@SUM(A1)"');
    assert.equal(fin.csvCell('\t=1'), '"\'\t=1"');
    assert.equal(fin.csvCell('\r=1'), '"\'\r=1"');
    assert.equal(fin.csvCell('say "hi", ok'), '"say ""hi"", ok"');
    assert.equal(fin.csvCell('=HYPERLINK("http://x","y")'), '"\'=HYPERLINK(""http://x"",""y"")"');
    assert.equal(fin.csvCell('a=b'), '"a=b"', 'only the first character matters');
    assert.equal(fin.csvCell('two\nlines'), '"two\nlines"');
  });

  test('export: text/csv attachment, inclusive range, hostile text cannot become a formula or a new column', async () => {
    const team = A.addTeam('=Team');
    const ch = addChannel(A, '@evil "chan", inc', team.id);
    await add(A, { day: '2026-03-01', amount: '1.50', category: '=cmd|calc', channelId: ch.id, note: '+SUM(1,2)\nsecond "line"' });
    await add(A, { day: '2026-03-31', amount: '2', kind: 'expense', category: '-Tools', note: 'plain, with a comma' });
    await add(A, { day: '2026-02-28', amount: '99' }); // before the range
    await add(A, { day: '2026-04-01', amount: '98' }); // after the range
    const r = await callRaw('/api/finance/export?from=2026-03-01&to=2026-03-31', A.headers);
    assert.equal(r.status, 200);
    assert.equal(r.headers['Content-Type'], 'text/csv; charset=utf-8');
    assert.equal(r.headers['Content-Disposition'], 'attachment; filename="finance-2026-03-01_2026-03-31.csv"');
    assert.equal(r.headers['Cache-Control'], 'no-store');
    assert.equal(r.headers['X-Content-Type-Options'], 'nosniff');
    assert.equal(r.headers['Content-Length'], Buffer.byteLength(r.body));
    assert.ok(r.body.startsWith('﻿"Day","Kind"') && r.body.endsWith('\r\n'));
    const rows = readCsv(r.body);
    assert.deepEqual(rows[0], ['Day', 'Kind', 'Category', 'Amount', 'Currency', 'Rate', 'Amount in main currency', 'Main currency', 'Status', 'Due', 'Channel', 'Client', 'Person', 'Team', 'Repeats', 'Note', 'Added by', 'Created at', 'Id']);
    assert.equal(rows.length, 3, 'header + the two entries inside the range (both edge days included)');
    assert.deepEqual(rows[1].slice(0, 17), ['2026-03-01', 'income', "'=cmd|calc", '1.50', 'USD', '1', '1.50', 'USD', 'paid', '', "'@evil \"chan\", inc", '', '', "'=Team", '', "'+SUM(1,2)\nsecond \"line\"", 'Alpha admin']);
    assert.deepEqual(rows[2].slice(0, 17), ['2026-03-31', 'expense', "'-Tools", '2.00', 'USD', '1', '2.00', 'USD', 'paid', '', '', '', '', '', '', 'plain, with a comma', 'Alpha admin']);
    for (const row of rows) {
      assert.equal(row.length, 19);
      for (const cell of row) assert.ok(!/^[=+\-@\t\r]/.test(cell), `cell starts like a formula: ${cell}`);
    }
    const one = readCsv((await callRaw('/api/finance/export?from=2026-03-31&to=2026-03-31', A.headers)).body);
    assert.deepEqual(one.slice(1).map((x) => x[0]), ['2026-03-31']);
    for (const [q, code] of [['', 'bad_from'], ['from=2026-03-01', 'bad_to'], ['from=2026-03-31&to=2026-03-01', 'bad_range'], ['from=2026-02-30&to=2026-03-01', 'bad_from'], ['from=2026-03-01&to=soon', 'bad_to']]) {
      const bad = await get(A, `/api/finance/export?${q}`);
      assert.deepEqual([bad.status, bad.json], [400, { error: code }], q);
    }
  });

  /* ---------- activity ---------- */

  test('activity: finance_add / edit / delete / restore / export / settings rows, never an amount', async () => {
    const team = A.addTeam('Blue');
    const ch = addChannel(A, 'Space One', team.id);
    const id = (await add(A, { amount: '4321.09', channelId: ch.id, note: 'paid 4321.09 today' })).json.entry.id;
    await send(A, 'PATCH', `/api/finance/entries/${id}`, { amount: '8765.43' });
    await send(A, 'DELETE', `/api/finance/entries/${id}`);
    await send(A, 'POST', `/api/finance/entries/${id}/restore`);
    await callRaw('/api/finance/export?from=2026-03-01&to=2026-03-31', A.headers);
    await send(A, 'PUT', '/api/finance/settings', { currency: 'EUR' });
    await send(A, 'PUT', '/api/finance/settings', { currency: 'EUR' }); // no change: no row
    const acts = tables.cv_activity.filter((a) => String(a.action).startsWith('finance_'));
    assert.deepEqual(acts.map((a) => a.action), ['finance_add', 'finance_edit', 'finance_delete', 'finance_restore', 'finance_export', 'finance_settings']);
    assert.deepEqual(acts.map((a) => a.detail), [
      'income · AdSense · 2026-03-10',
      'income · AdSense · 2026-03-10 · changed: amount',
      'income · AdSense · 2026-03-10',
      'income · AdSense · 2026-03-10',
      '2026-03-01..2026-03-31 · 1 entries',
      'currency USD -> EUR',
    ]);
    for (const a of acts) {
      assert.deepEqual([a.org_id, a.key_id, a.key_name], [A.id, A.adminKey.id, 'Alpha admin']);
      // the text columns of the row (ids and timestamps are random digits, they are not checked)
      const text = [a.action, a.detail, a.channel_title, a.key_name].join(' | ');
      assert.ok(!/4321|8765|\d\.\d{2}/.test(text), `an amount in the activity row: ${text}`);
    }
    assert.deepEqual([acts[0].channel_id, acts[0].channel_title, acts[0].team_id], [ch.id, 'Space One', team.id]);
  });

  /* ---------- the cap ---------- */

  test('limit: 20,000 live entries per workspace; deleted ones do not count; other workspaces are not affected', async () => {
    const rows = (tables.cv_finance_entries ||= []);
    for (let i = 0; i < 19999; i++) rows.push({ id: `seed-${i}`, org_id: A.id, kind: 'income', amount: '1.00', day: '2020-01-01', category: 'Other', note: '', deleted_at: null });
    for (let i = 0; i < 50; i++) rows.push({ id: `gone-${i}`, org_id: A.id, kind: 'income', amount: '1.00', day: '2020-01-01', category: 'Other', note: '', deleted_at: '2026-01-01T00:00:00Z' });
    const last = await add(A, {});
    assert.equal(last.status, 201, 'number 20,000 fits');
    const over = await add(A, {});
    assert.deepEqual([over.status, over.json], [409, { error: 'limit_reached', limit: 'financeEntries', max: 20000 }]);
    assert.equal(live(A).length, 20000);
    assert.equal((await add(B, {})).status, 201, 'workspace B has its own count');
    // restoring would make 20,001
    const gone = rows.find((x) => x.id === 'gone-0');
    gone.id = crypto.randomUUID();
    const back = await send(A, 'POST', `/api/finance/entries/${gone.id}/restore`);
    assert.deepEqual([back.status, back.json.error, gone.deleted_at], [409, 'limit_reached', '2026-01-01T00:00:00Z']);
    // deleting one makes room again
    assert.equal((await send(A, 'DELETE', `/api/finance/entries/${last.json.entry.id}`)).status, 200);
    assert.equal((await add(A, {})).status, 201);
    assert.equal((await get(A, '/api/finance/year?year=2020')).json.totals.income, '19999.00');
  });

  /* ---------- tenancy ---------- */

  test('a channel or a team of another workspace is refused, exactly like one that does not exist', async () => {
    const teamB = B.addTeam('Red');
    const chB = addChannel(B, 'Bravo Secret Channel', teamB.id);
    const teamA = A.addTeam('Blue');
    const chA = addChannel(A, 'Alpha Channel', teamA.id);
    const unknown = await add(A, { channelId: crypto.randomUUID() });
    const foreign = await add(A, { channelId: chB.id });
    assert.deepEqual([foreign.status, foreign.json], [400, { error: 'channel_not_found' }]);
    assert.deepEqual(foreign.json, unknown.json, 'no hint that the channel exists somewhere else');
    const foreignTeam = await add(A, { teamId: teamB.id });
    assert.deepEqual([foreignTeam.status, foreignTeam.json], [400, { error: 'team_not_found' }]);
    assert.deepEqual((await add(A, { channelId: chA.id, teamId: teamB.id })).json, { error: 'team_not_found' });
    assert.deepEqual((await add(A, { channelId: chB.id, teamId: teamA.id })).json, { error: 'channel_not_found' });
    assert.equal(live(A).length, 0, 'nothing was stored');
    // the same through an edit
    const id = (await add(A, { channelId: chA.id })).json.entry.id;
    assert.deepEqual((await send(A, 'PATCH', `/api/finance/entries/${id}`, { channelId: chB.id })).json, { error: 'channel_not_found' });
    assert.deepEqual((await send(A, 'PATCH', `/api/finance/entries/${id}`, { teamId: teamB.id })).json, { error: 'team_not_found' });
    const row = tables.cv_finance_entries.find((x) => x.id === id);
    assert.deepEqual([row.channel_id, row.team_id], [chA.id, teamA.id]);
    assert.ok(!JSON.stringify((await get(A, '/api/finance?month=2026-03')).json).includes('Bravo'));
  });

  test('workspace B cannot read, change, delete, restore or export workspace A\'s entries or settings', async () => {
    const teamA = A.addTeam('Alpha Blue Team');
    const chA = addChannel(A, 'Alpha Secret Channel', teamA.id);
    const a1 = (await add(A, { amount: '777.77', day: '2026-03-05', channelId: chA.id, category: 'AlphaOnlyCategory', note: 'alpha private note' })).json.entry;
    const a2 = (await add(A, { amount: '11.00', day: '2026-03-06', kind: 'expense', category: 'Tools' })).json.entry;
    await send(A, 'DELETE', `/api/finance/entries/${a2.id}`);
    await send(A, 'PUT', '/api/finance/settings', { currency: 'GBP' });
    const b1 = (await add(B, { amount: '5.00', day: '2026-03-07' })).json.entry;
    const snapshot = () => JSON.stringify(tables.cv_finance_entries.filter((r) => r.org_id === A.id));
    const before = snapshot();

    // read: month, deleted list, year, export
    const month = (await get(B, '/api/finance?month=2026-03&deleted=1')).json;
    assert.deepEqual([month.currency, month.totals, month.entries.map((e) => e.id), month.deleted], ['USD', { income: '5.00', expense: '0.00', net: '5.00' }, [b1.id], []]);
    const year = (await get(B, '/api/finance/year?year=2026')).json;
    assert.deepEqual([year.currency, year.totals], ['USD', { income: '5.00', expense: '0.00', net: '5.00' }]);
    const csv = await callRaw('/api/finance/export?from=2000-01-01&to=2100-12-31', B.headers);
    assert.equal(readCsv(csv.body).length, 2, 'header + B\'s single entry');
    for (const text of [JSON.stringify(month), JSON.stringify(year), csv.body]) {
      for (const secret of ['777', 'Alpha', 'alpha private note', a1.id, a2.id, chA.id, teamA.id, 'GBP']) assert.ok(!text.includes(secret), `B saw "${secret}"`);
    }

    // change / delete / restore by id: A's entries do not exist for B
    for (const id of [a1.id, a2.id]) {
      for (const [method, url, body] of [
        ['PATCH', `/api/finance/entries/${id}`, { amount: '1.00', note: 'hacked' }],
        ['DELETE', `/api/finance/entries/${id}`, undefined],
        ['POST', `/api/finance/entries/${id}/restore`, undefined],
      ]) {
        const r = await send(B, method, url, body);
        assert.deepEqual([r.status, r.json], [404, { error: 'not_found' }], `${method} ${url}`);
      }
    }
    assert.equal(snapshot(), before, 'A\'s rows are byte for byte what they were');

    // naming the workspace is refused before the module runs
    assert.equal((await get(B, `/api/finance?month=2026-03&org_id=${A.id}`)).status, 400);
    assert.deepEqual((await send(B, 'PATCH', `/api/finance/entries/${a1.id}`, { note: 'x', org_id: A.id })).json, { error: 'org_id_not_allowed' });
    assert.deepEqual((await add(B, { org_id: A.id })).json, { error: 'org_id_not_allowed' });

    // settings: B's change makes B's row, A keeps GBP
    assert.equal((await send(B, 'PUT', '/api/finance/settings', { currency: 'EUR' })).status, 200);
    assert.deepEqual(tables.cv_settings.filter((s) => s.k === 'finance').map((s) => [s.org_id, s.v.currency]).sort(), [[A.id, 'GBP'], [B.id, 'EUR']].sort());
    assert.equal((await get(A, '/api/finance?month=2026-03')).json.currency, 'GBP');
    assert.equal((await get(B, '/api/finance?month=2026-03')).json.currency, 'EUR');

    // A still sees exactly its own book; B's activity rows are B's
    const mine = (await get(A, '/api/finance?month=2026-03&deleted=1')).json;
    assert.deepEqual([mine.totals, mine.entries.map((e) => e.id), mine.deleted.map((e) => e.id)], [{ income: '777.77', expense: '0.00', net: '777.77' }, [a1.id], [a2.id]]);
    assert.ok(tables.cv_activity.filter((x) => x.key_id === B.adminKey.id).every((x) => x.org_id === B.id));
    // through the module directly, as workspace B
    await B.run(async () => {
      await assert.rejects(fin.updateEntry(a1.id, { note: 'x' }), (e) => e instanceof HttpError && e.status === 404);
      await assert.rejects(fin.deleteEntry(a1.id, { key: B.adminKey }), (e) => e instanceof HttpError && e.status === 404);
      await assert.rejects(fin.restoreEntry(a2.id), (e) => e instanceof HttpError && e.status === 404);
      assert.equal(await fin.getCurrency(), 'EUR');
      assert.equal((await fin.exportCsv('2026-01-01', '2026-12-31')).count, 1);
    });
    assert.equal(snapshot(), before);
  });

  test('a suspended workspace and a signed-out caller get nothing', async () => {
    await add(B, { amount: '5.00' });
    assert.equal((await call(handleRequest, { url: '/api/finance?month=2026-03' })).status, 401);
    assert.equal((await call(handleRequest, { method: 'POST', url: '/api/finance/entries', body: { kind: 'income', amount: '1', day: '2026-03-10', category: 'Other' } })).status, 401);
    assert.equal((await call(handleRequest, { method: 'POST', url: '/api/finance/entries', body: { kind: 'income', amount: '1', day: '2026-03-10', category: 'Other' }, headers: { ...A.headers, origin: 'https://evil.example' } })).status, 403);
    B.org.status = 'suspended';
    orgs.invalidateOrg(B.id);
    assert.deepEqual((await get(B, '/api/finance?month=2026-03')).json, { error: 'workspace_suspended' });
    assert.equal((await callRaw('/api/finance/export?from=2026-03-01&to=2026-03-31', B.headers)).status, 403);
  });

  test('team keys: 403 on every finance route, whatever their permissions', async () => {
    const team = A.addTeam('Blue');
    const id = (await add(A, { teamId: team.id })).json.entry.id;
    const member = A.addKey({ role: 'team', team_id: team.id, perms: { reveal: true, edit: true, add: true, delete: true, finance: true, admin: true } });
    const before = JSON.stringify(tables.cv_finance_entries);
    const acts = tables.cv_activity.length;
    for (const [method, url, body] of [
      ['GET', '/api/finance', undefined],
      ['GET', '/api/finance?month=2026-03&deleted=1', undefined],
      ['GET', '/api/finance/year?year=2026', undefined],
      ['GET', '/api/finance/export?from=2026-03-01&to=2026-03-31', undefined],
      ['POST', '/api/finance/entries', { kind: 'income', amount: '1.00', day: '2026-03-10', category: 'Other' }],
      ['PATCH', `/api/finance/entries/${id}`, { note: 'team was here' }],
      ['DELETE', `/api/finance/entries/${id}`, undefined],
      ['POST', `/api/finance/entries/${id}/restore`, undefined],
      ['PUT', '/api/finance/settings', { currency: 'EUR' }],
      ['GET', '/api/finance/anything-else', undefined],
    ]) {
      const r = await send(member, method, url, body);
      assert.deepEqual([r.status, r.json], [403, { error: 'admin_only' }], `${method} ${url}`);
    }
    assert.equal(JSON.stringify(tables.cv_finance_entries), before);
    assert.equal(tables.cv_activity.length, acts);
    assert.deepEqual(tables.cv_settings.filter((s) => s.k === 'finance' && s.org_id === A.id).map((s) => s.v), [{ currency: 'USD' }]);
    // the admin of the same workspace still gets an unknown finance path as 404
    assert.equal((await get(A, '/api/finance/anything-else')).status, 404);
    assert.equal((await send(A, 'PUT', '/api/finance/entries', {})).status, 404);
  });
});
