// Finances 2 (lib/finance.js, lib/routes/finance.js, schema.sql):
// two currencies with a saved rate, "not paid yet", people / clients, repeats every month, the home summary,
// the "See all" list, caps, CSV, and the tenancy attacks for every id type. The clock is pinned: no test
// depends on the day it runs.
import { describe, test, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import { setTestEnv, mockDb, call, makeOrg } from './helpers.js';

setTestEnv();
const { db, DbError } = await import('../lib/db.js');
const auth = await import('../lib/auth.js');
const orgs = await import('../lib/orgs.js');
const { handleRequest, invalidateSettings } = await import('../lib/handler.js');
const fin = await import('../lib/finance.js');

const NOW = Date.parse('2026-12-12T10:00:00Z'); // "today" of every test: Saturday 12 December 2026
const at = (day) => Date.parse(`${day}T10:00:00Z`);
const [MAIN, SECOND] = ['MXN', 'USD']; // the two currencies of workspace Alpha (its own choice, saved in its settings)

async function callRaw(url, headers) {
  const req = Readable.from([]);
  Object.assign(req, { method: 'GET', url, headers: { host: 'localhost', ...headers }, socket: { remoteAddress: '127.0.0.1' } });
  const res = { statusCode: 0, headers: {}, body: '', headersSent: false, writeHead(code, h) { this.statusCode = code; this.headers = { ...this.headers, ...h }; this.headersSent = true; }, setHeader(k, v) { this.headers[k] = v; }, end(b) { if (b) this.body += b; } };
  await handleRequest(req, res);
  return { status: res.statusCode, headers: res.headers, body: res.body };
}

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

describe('finances 2', () => {
  let tables;
  let A;
  let B;
  let refused; // inserts the database's unique index refused
  const get = (who, url) => call(handleRequest, { url, headers: who.headers });
  const send = (who, method, url, body) => call(handleRequest, { method, url, body, headers: who.headers });
  const post = (who, path, body) => send(who, 'POST', `/api/finance/${path}`, body);
  const add = (who, body) => post(who, 'entries', { kind: 'income', amount: '10.00', day: '2026-12-10', category: 'AdSense', ...body });
  const entries = (org) => (tables.cv_finance_entries || []).filter((r) => r.org_id === org.id);
  const live = (org) => entries(org).filter((r) => !r.deleted_at);
  const addChannel = (org, title, team_id = null) => {
    const row = { id: crypto.randomUUID(), org_id: org.id, title, team_id, url: `https://www.youtube.com/@${title.replace(/\W/g, '')}`, status: 'active' };
    (tables.cv_channels ||= []).push(row);
    return row;
  };
  const setup = async (who = A, body = { currency: MAIN, second: SECOND, rate: '280' }) => {
    const r = await send(who, 'PUT', '/api/finance/settings', body);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return r.json;
  };
  const person = async (who, name, extra = {}) => (await post(who, 'people', { name, ...extra })).json.person;
  const client = async (who, name) => (await post(who, 'clients', { name })).json.client;
  const month = async (who, q = '') => (await get(who, `/api/finance?month=2026-12${q}`)).json;

  /** Moves the pinned clock to 10:00 UTC of `day`; the sessions of the test (one hour long) are made again. */
  const jump = (day) => {
    mock.timers.setTime(at(day));
    auth.invalidateSession();
    for (const o of [A, B]) o.headers = { cookie: o.session(o.adminKey) };
  };

  beforeEach(() => {
    mock.timers.enable({ apis: ['Date'], now: NOW });
    auth.invalidateKey();
    auth.invalidateSession();
    orgs.invalidateOrg();
    invalidateSettings();
    tables = mockDb(db, {});
    // The real database has a unique index on (org_id, repeat_id, repeat_month). The in-memory
    // one gets the same rule here, answering like PostgREST does (409, code 23505).
    refused = 0;
    const insert = db.insert;
    db.insert = async (name, rows, opts) => {
      if (name === 'cv_finance_entries') {
        for (const r of [].concat(rows)) {
          if (r.repeat_id && (tables.cv_finance_entries || []).some((x) => x.repeat_id === r.repeat_id && x.repeat_month === r.repeat_month)) {
            refused += 1;
            throw new DbError(409, { code: '23505', message: 'duplicate key value violates unique constraint "cv_finance_entries_repeat_month"' });
          }
        }
      }
      return insert(name, rows, opts);
    };
    A = makeOrg(tables, 'Alpha');
    B = makeOrg(tables, 'Bravo');
  });
  afterEach(() => mock.timers.reset());

  /* ---------- money maths ---------- */

  test('rates: exact integer maths in both directions, half up, no float anywhere', () => {
    const code = (fn) => {
      try {
        fn();
        return 'ok';
      } catch (e) {
        return e.code;
      }
    };
    assert.equal(fin.parseRate('280'), 280_000_000n);
    assert.equal(fin.parseRate(278.5), 278_500_000n);
    assert.equal(fin.parseRate(' 0.003571 '), 3571n);
    assert.equal(fin.formatRate(fin.parseRate('280.500000')), '280.5');
    for (const v of ['', '0', '0.0000001', '-1', '1e3', '1,5', '1000000.000001', '12345678', null, {}, NaN, Infinity]) assert.equal(code(() => fin.parseRate(v)), 'bad_rate', String(v));
    assert.equal(code(() => fin.parseRate('1000000')), 'ok');

    const perSecond = { currency: MAIN, second: SECOND, ratePer: 'second', rateMicro: fin.parseRate('280') }; // 1 second = 280 main
    assert.deepEqual(fin.toMain(9900, SECOND, perSecond), { main: 2_772_000, rate: '280' });
    assert.deepEqual(fin.toMain(9900, MAIN, perSecond), { main: 9900, rate: '1' });
    assert.deepEqual(fin.toMain(1, SECOND, { ...perSecond, rateMicro: fin.parseRate('0.5') }), { main: 1, rate: '0.5' }, '0.5 of a minor unit rounds up');
    assert.deepEqual(fin.toMain(1, SECOND, { ...perSecond, rateMicro: fin.parseRate('0.49') }), { main: 0, rate: '0.49' });
    assert.deepEqual(fin.toMain(333, SECOND, perSecond, fin.parseRate('278.55')), { main: 92_757, rate: '278.55' }, 'a rate typed for one entry wins over the saved one');
    assert.equal(fin.toSecond(115_080_000, perSecond), 411_000, 'main -> second for the display switch');
    assert.equal(fin.toSecond(-115_080_000, perSecond), -411_000);
    assert.equal(fin.toSecond(140, perSecond), 1, '0.5 rounds up');
    assert.equal(fin.toSecond(139, perSecond), 0);

    const perMain = { currency: SECOND, second: MAIN, ratePer: 'main', rateMicro: fin.parseRate('280') }; // 1 main = 280 second
    assert.deepEqual(fin.toMain(2_800_000, MAIN, perMain), { main: 10_000, rate: '0.0035714286' });
    assert.equal(fin.toSecond(10_000, perMain), 2_800_000);
    assert.equal(fin.mainAtStoredRate(2_800_000, '0.0035714286'), 10_000, 'an edit of the amount uses the entry\'s own rate');
    assert.equal(fin.mainAtStoredRate(9900, 280), 2_772_000, 'PostgREST sends the stored rate as a number');
    assert.equal(fin.mainAtStoredRate(500, undefined), 500, 'no stored rate = 1');

    for (const [cur, s] of [['EUR', perSecond], [SECOND, { ...perSecond, second: null }], [SECOND, { ...perSecond, rateMicro: null }]]) assert.equal(code(() => fin.toMain(100, cur, s)), 'currency_not_set');
    // the largest amount at the largest rate still converts exactly (BigInt, no 2^53 problem)
    assert.equal(fin.toMain(fin.MAX_CENTS, SECOND, { ...perSecond, rateMicro: fin.parseRate('1000000') }).main, 1e17);
  });

  /* ---------- first use and settings ---------- */

  test('a new workspace has no currency: the page is told to ask, nothing can be saved before', async () => {
    const m = await month(A);
    assert.deepEqual([m.currency, m.shown, m.settings, m.isEmpty], [null, null, { currency: null, second: null, rate: null, ratePer: null, rateAt: null, needsSetup: true }, true]);
    assert.deepEqual(m.totals, { income: '0.00', expense: '0.00', net: '0.00' });
    const r = await add(A, {});
    assert.deepEqual([r.status, r.json], [409, { error: 'currency_required' }]);
    assert.deepEqual([(await post(A, 'repeats', { kind: 'expense', amount: '5', category: 'Tools', dayOfMonth: 3 })).json.error], ['currency_required']);
    assert.deepEqual((await send(A, 'PUT', '/api/finance/settings', { second: SECOND, rate: '280' })).json, { error: 'currency_required' });
    const s = await setup(A, { currency: MAIN.toLowerCase() });
    assert.deepEqual(s, { currency: MAIN, second: null, rate: null, ratePer: null, rateAt: null, needsSetup: false });
    assert.equal((await add(A, {})).status, 201);
    assert.equal((await month(A)).isEmpty, false);
  });

  test('settings: second currency needs a rate, the rate is one saved number, every refusal has its code', async () => {
    const put = (body) => send(A, 'PUT', '/api/finance/settings', body);
    await setup(A, { currency: MAIN });
    for (const [body, code] of [
      [{ second: MAIN }, 'same_currency'],
      [{ second: SECOND }, 'rate_required'],
      [{ second: SECOND, rate: '0' }, 'bad_rate'],
      [{ second: SECOND, rate: '280', ratePer: 'usd' }, 'bad_rate_per'],
      [{ second: 'XYZ', rate: '280' }, 'bad_currency'],
      [{ rateAt: 'x' }, 'unknown_field'],
      [{}, 'nothing_to_change'],
    ]) assert.equal((await put(body)).json.error, code, JSON.stringify(body));
    const s = (await put({ second: SECOND, rate: 280 })).json;
    assert.deepEqual(s, { currency: MAIN, second: SECOND, rate: '280', ratePer: 'second', rateAt: new Date(NOW).toISOString(), needsSetup: false });
    assert.deepEqual(tables.cv_settings.filter((x) => x.k === 'finance').map((x) => [x.org_id, x.v]), [[A.id, { currency: MAIN, second: SECOND, rate: '280', ratePer: 'second', rateAt: new Date(NOW).toISOString() }]]);
    // the activity row names the currencies, never the rate
    const act = tables.cv_activity.filter((a) => a.action === 'finance_settings').map((a) => a.detail);
    assert.deepEqual(act, [`currency none -> ${MAIN}`, `second currency none -> ${SECOND}`]);
    assert.equal((await put({ rate: '285.5' })).json.rate, '285.5');
    assert.equal(tables.cv_activity.at(-1).detail, 'rate changed');
    assert.ok(!JSON.stringify(tables.cv_activity).includes('285'));
    assert.equal((await put({ rate: '285.5' })).status, 200);
    assert.equal(tables.cv_activity.filter((a) => a.action === 'finance_settings').length, 3, 'no change, no row');

    // while an entry is written in the second currency it can neither go nor change, and the main one cannot change
    const e = (await add(A, { amount: '99', currency: SECOND })).json.entry;
    for (const body of [{ second: null }, { second: 'EUR' }, { currency: 'EUR' }]) {
      const r = await put(body);
      assert.deepEqual([r.status, r.json], [409, { error: 'currency_in_use', currency: SECOND }], JSON.stringify(body));
    }
    // ... a deleted entry still counts (it can be restored)
    await send(A, 'DELETE', `/api/finance/entries/${e.id}`);
    assert.equal((await put({ second: null })).status, 409);
    tables.cv_finance_entries.length = 0;
    // everything in the main currency: a new main currency is a new label, amounts stay
    await add(A, { amount: '500' });
    const rp = (await post(A, 'repeats', { kind: 'expense', amount: '5', category: 'Tools', dayOfMonth: 28 })).json.repeat;
    const p = await person(A, 'Editor A', { pay: '100' });
    assert.equal(p.payCurrency, MAIN);
    assert.deepEqual((await put({ currency: 'EUR', second: null })).json.currency, 'EUR');
    assert.deepEqual(live(A).map((r) => [r.currency, r.amount, r.amount_main]), [['EUR', '500.00', '500.00']]);
    assert.equal(tables.cv_finance_repeats.find((r) => r.id === rp.id).currency, 'EUR');
    assert.equal(tables.cv_finance_people.find((r) => r.id === p.id).pay_currency, 'EUR');
  });

  /* ---------- two currencies ---------- */

  test('each entry keeps its own currency and the rate of the day it was saved: old months never change', async () => {
    await setup();
    const usd = (await add(A, { kind: 'expense', amount: '99', currency: SECOND, category: 'tools & subscriptions', day: '2026-11-14' })).json.entry;
    assert.deepEqual([usd.amount, usd.currency, usd.rate, usd.amountMain, usd.category], ['99.00', SECOND, '280', '27720.00', 'Tools & subscriptions']);
    const pkr = (await add(A, { amount: '100000', day: '2026-11-15' })).json.entry;
    assert.deepEqual([pkr.currency, pkr.rate, pkr.amountMain], [MAIN, '1', '100000.00']);
    const before = (await get(A, '/api/finance?month=2026-11')).json;
    assert.deepEqual(before.totals, { income: '100000.00', expense: '27720.00', net: '72280.00' });

    await setup(A, { rate: '300' }); // the rate moves
    const after = (await get(A, '/api/finance?month=2026-11')).json;
    assert.deepEqual(after.totals, before.totals, 'November is exactly what it was');
    assert.deepEqual(after.entries.find((e) => e.id === usd.id).amountMain, '27720.00');
    const dec = (await add(A, { kind: 'expense', amount: '99', currency: SECOND, category: 'Tools', day: '2026-12-01' })).json.entry;
    assert.deepEqual([dec.rate, dec.amountMain], ['300', '29700.00'], 'a new entry takes the new rate');

    // the display switch: the same totals divided by TODAY's rate; stored values untouched
    const shown = (await get(A, '/api/finance?month=2026-11&show=second')).json;
    assert.deepEqual([shown.currency, shown.shown], [MAIN, SECOND]);
    assert.deepEqual(shown.totals, { income: '333.33', expense: '92.40', net: '240.93' });
    assert.deepEqual(shown.other, { currency: MAIN, net: '72280.00' });
    assert.deepEqual(after.other, { currency: SECOND, net: '240.93' });
    assert.deepEqual(shown.entries.find((e) => e.id === usd.id).amountMain, '27720.00', 'entries stay as stored');
    assert.equal(JSON.stringify(live(A)), JSON.stringify(live(A)));
    const year = (await get(A, '/api/finance/year?year=2026&show=second')).json;
    assert.deepEqual([year.shown, year.months[10], year.totals], [SECOND, { month: '2026-11', income: '333.33', expense: '92.40', net: '240.93' }, { income: '333.33', expense: '191.40', net: '141.93' }]);

    // edits: a new amount keeps the entry's own rate; a rate typed for the entry replaces it; a new currency re-rates
    const patch = (id, body) => send(A, 'PATCH', `/api/finance/entries/${id}`, body);
    let r = (await patch(usd.id, { amount: '100' })).json;
    assert.deepEqual([r.changed, r.entry.rate, r.entry.amountMain], [['amount'], '280', '28000.00']);
    r = (await patch(usd.id, { rate: '279.5' })).json;
    assert.deepEqual([r.changed, r.entry.rate, r.entry.amountMain], [['rate'], '279.5', '27950.00']);
    r = (await patch(usd.id, { rate: '279.5' })).json;
    assert.deepEqual(r.changed, []);
    r = (await patch(usd.id, { currency: MAIN })).json;
    assert.deepEqual([r.changed, r.entry.currency, r.entry.rate, r.entry.amountMain], [['currency'], MAIN, '1', '100.00']);
    r = (await patch(usd.id, { currency: SECOND, amount: '2' })).json;
    assert.deepEqual([r.changed.sort(), r.entry.rate, r.entry.amountMain], [['amount', 'currency'], '300', '600.00']);
    assert.equal((await patch(usd.id, { currency: 'EUR' })).json.error, 'currency_not_set');
    // a rate typed with a new entry
    const own = (await add(A, { amount: '10', currency: SECOND, rate: '281.25' })).json.entry;
    assert.deepEqual([own.rate, own.amountMain], ['281.25', '2812.50']);
    assert.equal((await add(A, { amount: '10', currency: SECOND, rate: 'x' })).json.error, 'bad_rate');
    // too large once converted
    assert.deepEqual((await add(A, { amount: '1000000000', currency: SECOND })).json, { error: 'amount_too_large', max: '1000000000.00' });
  });

  test('a rate saved the other way round ("1 main = N second") converts by division', async () => {
    await setup(A, { currency: SECOND, second: MAIN, rate: '280', ratePer: 'main' });
    const e = (await add(A, { amount: '28000', currency: MAIN })).json.entry;
    assert.deepEqual([e.rate, e.amountMain], ['0.0035714286', '100.00']);
    const m = await month(A, '&show=second');
    assert.deepEqual([m.shown, m.totals.income], [MAIN, '28000.00']);
    assert.equal((await send(A, 'PATCH', `/api/finance/entries/${e.id}`, { amount: '56000' })).json.entry.amountMain, '200.00');
  });

  /* ---------- not paid yet ---------- */

  test('not paid yet: outside every total, on the two cards with overdue counts, paid with one call', async () => {
    await setup();
    const northpeak = await client(A, 'Northpeak Media');
    const editor = await person(A, 'Editor C', { role: 'Editor' });
    await add(A, { amount: '1000' }); // paid
    const due = (await add(A, { amount: '600', currency: SECOND, category: 'Client payment', clientId: northpeak.id, status: 'pending', dueDate: '2026-12-20' })).json.entry;
    const late = (await add(A, { amount: '410', currency: SECOND, category: 'Sponsorship', status: 'pending', dueDate: '2026-12-01', day: '2026-11-20' })).json.entry;
    const pay = (await add(A, { kind: 'expense', amount: '40000', category: 'Editor', personId: editor.id, status: 'pending', dueDate: '2026-12-12' })).json.entry;
    const open = (await add(A, { kind: 'expense', amount: '15000', category: 'Voice artist', status: 'pending' })).json.entry;
    assert.deepEqual([due.status, due.dueDate, due.overdue, late.overdue, pay.overdue, open.dueDate], ['pending', '2026-12-20', false, true, false, null], 'due today is not overdue');
    // a due date on a paid entry is dropped
    assert.equal((await add(A, { amount: '1', dueDate: '2026-12-30' })).json.entry.dueDate, null);

    const m = await month(A);
    assert.deepEqual(m.totals, { income: '1001.00', expense: '0.00', net: '1001.00' }, 'only money that moved');
    assert.deepEqual([m.pending.receive.total, m.pending.receive.count, m.pending.receive.overdue], ['282800.00', 2, 1], 'November\'s open entry is on the card too');
    assert.deepEqual(m.pending.receive.items.map((e) => e.id), [late.id, due.id], 'soonest due first');
    assert.deepEqual([m.pending.pay.total, m.pending.pay.count, m.pending.pay.overdue], ['55000.00', 2, 0]);
    assert.deepEqual(m.pending.pay.items.map((e) => [e.personName, e.dueDate]), [['Editor C', '2026-12-12'], [null, null]], 'no due date goes last');
    assert.deepEqual((await month(A, '&show=second')).pending.receive.total, '1010.00');
    assert.equal(m.cameFrom.some((r) => r.type === 'client'), false, 'not in a breakdown either');

    // tomorrow the editor's pay is overdue
    jump('2026-12-13');
    assert.equal((await month(A)).pending.pay.overdue, 1);

    // one call makes it paid: today by default, or on the day given
    const paid = await post(A, `entries/${due.id}/paid`, {});
    assert.deepEqual([paid.status, paid.json.entry.status, paid.json.entry.day, paid.json.entry.overdue], [200, 'paid', '2026-12-13', false]);
    const paid2 = (await post(A, `entries/${late.id}/paid`, { day: '2026-12-02' })).json.entry;
    assert.deepEqual([paid2.status, paid2.day, paid2.amountMain], ['paid', '2026-12-02', '114800.00'], 'the value keeps the rate of the day it was written');
    const again = await post(A, `entries/${due.id}/paid`, {});
    assert.deepEqual([again.status, again.json], [409, { error: 'already_paid' }]);
    assert.equal((await post(A, `entries/${pay.id}/paid`, { day: '2026-13-01' })).json.error, 'bad_day');
    assert.equal((await post(A, `entries/${pay.id}/paid`, { amount: '1' })).json.error, 'unknown_field');
    assert.equal((await post(A, `entries/${crypto.randomUUID()}/paid`, {})).status, 404);
    await send(A, 'DELETE', `/api/finance/entries/${open.id}`);
    assert.deepEqual((await post(A, `entries/${open.id}/paid`, {})).json, { error: 'entry_deleted' });
    const m2 = await month(A);
    assert.deepEqual(m2.totals, { income: '283801.00', expense: '0.00', net: '283801.00' });
    assert.deepEqual([m2.pending.receive.count, m2.pending.pay.count, m2.pending.pay.total], [0, 1, '40000.00']);
    assert.deepEqual(m2.cameFrom.find((r) => r.type === 'client'), { type: 'client', id: northpeak.id, label: 'Northpeak Media', total: '168000.00', pct: 100, count: 1 });
    // an edit can put it back to "not paid yet"
    const back = (await send(A, 'PATCH', `/api/finance/entries/${due.id}`, { status: 'pending', dueDate: '2026-12-31' })).json;
    assert.deepEqual([back.changed.sort(), back.entry.status, back.entry.dueDate], [['dueDate', 'status'], 'pending', '2026-12-31']);
    assert.deepEqual(tables.cv_activity.filter((a) => a.action === 'finance_paid').map((a) => a.detail), ['income · Client payment · 2026-12-13', 'income · Sponsorship · 2026-12-02']);
  });

  /* ---------- repeats ---------- */

  test('repeat every month: one entry per month on its day, never twice, month ends respected', async () => {
    await setup();
    const made = await add(A, { kind: 'expense', amount: '99', currency: SECOND, category: 'Tools & subscriptions', note: 'ElevenLabs', day: '2026-12-12', repeat: true });
    assert.equal(made.status, 201);
    const first = made.json.entry;
    const rp = tables.cv_finance_repeats[0];
    assert.deepEqual([first.repeatId, first.repeatMonth, rp.day_of_month, rp.start_month, rp.last_generated_month, rp.active, rp.pending], [rp.id, '2026-12', 12, '2026-12', '2026-12', true, false]);
    const gen = (day) => A.run(() => fin.generateRepeats({ now: at(day) }));
    const days = () => entries(A).filter((e) => e.repeat_id === rp.id).map((e) => e.day).sort();

    assert.deepEqual(await gen('2026-12-31'), { created: 0 }, 'December exists already');
    assert.deepEqual(await gen('2027-01-11'), { created: 0 }, 'not before its day');
    assert.deepEqual(await gen('2027-01-12'), { created: 1 });
    assert.deepEqual(await gen('2027-01-12'), { created: 0 }, 'asked again: nothing');
    assert.deepEqual(await gen('2027-01-31'), { created: 0 });
    assert.deepEqual(days(), ['2026-12-12', '2027-01-12']);
    const jan = entries(A).find((e) => e.repeat_month === '2027-01');
    assert.deepEqual([jan.kind, jan.amount, jan.currency, jan.rate, jan.amount_main, jan.status, jan.category, jan.note, jan.created_by_name], ['expense', '99.00', SECOND, '280', '27720.00', 'paid', 'Tools & subscriptions', 'ElevenLabs', 'Repeats every month']);

    // two requests at the same moment (two open pages, the page and the daily job): still one entry
    const both = await Promise.all([gen('2027-02-12'), gen('2027-02-12'), gen('2027-02-12')]);
    assert.equal(both.reduce((n, r) => n + r.created, 0), 1);
    assert.ok(refused >= 1, 'the unique index refused the second insert and that was taken as "already there"');
    assert.deepEqual(days(), ['2026-12-12', '2027-01-12', '2027-02-12']);
    // the marker was lost (a crash between the insert and the update): the entry is found, not added again
    rp.last_generated_month = '2026-12';
    assert.deepEqual(await gen('2027-02-20'), { created: 0 });
    assert.equal(rp.last_generated_month, '2027-02');

    // nobody opened the app for three months: the months in between are added on their days
    assert.deepEqual(await gen('2027-05-11'), { created: 2 });
    assert.deepEqual(days().slice(-2), ['2027-03-12', '2027-04-12']);
    assert.deepEqual(await gen('2027-05-12'), { created: 1 });
    // ... but never more than a year back
    assert.deepEqual(await gen('2029-01-01'), { created: 11 });
    assert.deepEqual([days().at(-11), days().at(-1), days().includes('2027-06-12'), days().includes('2028-01-12')], ['2028-02-12', '2028-12-12', false, false]);
  });

  test('repeats: the 31st in short months, the rate of the day, a year boundary', async () => {
    await setup();
    await add(A, { kind: 'expense', amount: '10', currency: SECOND, category: 'Tools', day: '2027-12-31', repeat: true });
    const rp = tables.cv_finance_repeats[0];
    assert.equal(rp.day_of_month, 31);
    assert.equal(fin.repeatDay('2028-02', 31), '2028-02-29');
    assert.equal(fin.repeatDay('2027-02', 31), '2027-02-28');
    assert.equal(fin.repeatDay('2027-04', 31), '2027-04-30');
    assert.equal(fin.repeatDay('2027-01', 31), '2027-01-31');
    const gen = (day) => A.run(() => fin.generateRepeats({ now: at(day) }));
    assert.deepEqual(await gen('2028-01-30'), { created: 0 });
    assert.deepEqual(await gen('2028-01-31'), { created: 1 });
    await setup(A, { rate: '300' });
    assert.deepEqual(await gen('2028-02-28'), { created: 0 }, '2028 is a leap year: the 29th');
    assert.deepEqual(await gen('2028-02-29'), { created: 1 });
    assert.deepEqual(await gen('2028-04-30'), { created: 2 });
    assert.deepEqual(entries(A).map((e) => [e.day, e.rate, e.amount_main]), [['2027-12-31', '280', '2800.00'], ['2028-01-31', '280', '2800.00'], ['2028-02-29', '300', '3000.00'], ['2028-03-31', '300', '3000.00'], ['2028-04-30', '300', '3000.00']]);
  });

  test('repeats: an edit counts for future months only; a made entry is edited and deleted alone; pause, resume, stop', async () => {
    await setup();
    const editor = await person(A, 'Editor A', { role: 'Editor', pay: '120000' });
    assert.equal((await add(A, { kind: 'expense', amount: '120000', category: 'Editor', personId: editor.id, day: '2026-12-05', status: 'pending', dueDate: '2026-12-05', repeat: { dayOfMonth: 5 } })).status, 201);
    const rp = tables.cv_finance_repeats[0];
    assert.deepEqual([rp.pending, rp.person_id, rp.day_of_month], [true, editor.id, 5]);
    const gen = (day) => A.run(() => fin.generateRepeats({ now: at(day) }));
    const patch = (body) => send(A, 'PATCH', `/api/finance/repeats/${rp.id}`, body);
    await gen('2027-01-05');
    const jan = entries(A).find((e) => e.repeat_month === '2027-01');
    assert.deepEqual([jan.status, jan.due_date, jan.person_id], ['pending', '2027-01-05', editor.id], 'team pay arrives as "to pay"');

    // the pay goes up: December and January stay, February is new
    const up = await patch({ amount: '130000', note: 'raise' });
    assert.deepEqual([up.status, up.json.changed.sort(), up.json.repeat.amount], [200, ['amount', 'note'], '130000.00']);
    await gen('2027-02-05');
    assert.deepEqual(entries(A).map((e) => [e.repeat_month, e.amount]), [['2026-12', '120000.00'], ['2027-01', '120000.00'], ['2027-02', '130000.00']]);

    // one month is edited and one deleted, alone
    const feb = entries(A).find((e) => e.repeat_month === '2027-02');
    assert.equal((await send(A, 'PATCH', `/api/finance/entries/${feb.id}`, { amount: '125000' })).json.entry.amount, '125000.00');
    assert.equal((await send(A, 'DELETE', `/api/finance/entries/${jan.id}`)).status, 200);
    assert.equal(tables.cv_finance_repeats[0].amount, '130000.00');
    assert.deepEqual(await gen('2027-02-20'), { created: 0 }, 'the deleted month does not come back, the edited one is not overwritten');
    assert.deepEqual(entries(A).map((e) => [e.repeat_month, e.amount, Boolean(e.deleted_at)]), [['2026-12', '120000.00', false], ['2027-01', '120000.00', true], ['2027-02', '125000.00', false]]);

    // paused: nothing is added; started again: the paused months are not added afterwards
    assert.deepEqual((await patch({ active: false })).json.changed, ['active']);
    assert.deepEqual(await gen('2027-04-20'), { created: 0 });
    jump('2027-05-02');
    assert.equal((await patch({ active: true })).json.repeat.active, true);
    assert.equal(tables.cv_finance_repeats[0].last_generated_month, '2027-04');
    assert.deepEqual(await gen('2027-05-04'), { created: 0 });
    assert.deepEqual(await gen('2027-05-05'), { created: 1 });
    assert.deepEqual(entries(A).map((e) => e.repeat_month), ['2026-12', '2027-01', '2027-02', '2027-05']);

    // refusals
    for (const [body, code] of [[{}, 'nothing_to_change'], [{ dayOfMonth: 0 }, 'bad_day_of_month'], [{ active: 'yes' }, 'bad_active'], [{ kind: 'income' }, 'person_only_money_out'], [{ lastMonth: '2020-01' }, 'unknown_field'], [{ currency: 'EUR' }, 'currency_not_set'], [{ amount: '0' }, 'amount_not_positive']]) {
      assert.equal((await patch(body)).json.error, code, JSON.stringify(body));
    }
    // stopped for good: its entries stay, without the link
    const stop = await send(A, 'DELETE', `/api/finance/repeats/${rp.id}`);
    assert.deepEqual([stop.status, stop.json.ok, tables.cv_finance_repeats.length], [200, true, 0]);
    assert.deepEqual(entries(A).map((e) => [e.repeat_id, e.repeat_month]), [[null, null], [null, null], [null, null], [null, null]]);
    assert.deepEqual(await gen('2027-08-20'), { created: 0 });
    assert.equal((await send(A, 'DELETE', `/api/finance/repeats/${rp.id}`)).status, 404);
    assert.deepEqual(tables.cv_activity.filter((a) => a.action.startsWith('finance_repeat')).map((a) => a.action), ['finance_repeat_edit', 'finance_repeat_pause', 'finance_repeat_resume', 'finance_repeat_stop']);
  });

  test('repeats: opening the month adds what is due (and says so in the activity, without amounts)', async () => {
    await setup();
    // a repeat of its own, made on the 12th for the 5th: this month's entry is due at once
    const r = await post(A, 'repeats', { kind: 'expense', amount: '4500', category: 'Office & internet', note: 'Internet', dayOfMonth: 5 });
    assert.deepEqual([r.status, r.json.repeat.dayOfMonth, r.json.repeat.active, r.json.repeat.pending, r.json.repeat.nextDay, r.json.repeat.label], [201, 5, true, false, '2027-01-05', 'Internet']);
    await post(A, 'repeats', { kind: 'expense', amount: '13', currency: SECOND, category: 'Tools & subscriptions', note: 'Canva', dayOfMonth: 20 });
    await post(A, 'repeats', { kind: 'income', amount: '600', currency: SECOND, category: 'Client payment', dayOfMonth: 25, active: false });
    assert.equal(live(A).length, 0);
    const m = await month(A);
    assert.deepEqual([m.repeatsAdded, m.entryCount, m.totals.expense], [1, 1, '4500.00']);
    assert.deepEqual(m.entries.map((e) => [e.day, e.note, e.repeatMonth, e.createdBy]), [['2026-12-05', 'Internet', '2026-12', 'Repeats every month']]);
    assert.deepEqual(m.repeats, { count: 3, active: 2, monthlyOut: '8140.00', monthlyIn: '0.00', next: { id: tables.cv_finance_repeats[1].id, label: 'Canva', kind: 'expense', amount: '13.00', currency: SECOND, day: '2026-12-20' } });
    assert.equal((await month(A)).repeatsAdded, 0);
    assert.equal((await get(A, '/api/finance?month=2026-11')).json.repeatsAdded, 0);
    const act = tables.cv_activity.filter((a) => a.action === 'finance_repeats_run');
    assert.deepEqual(act.map((a) => a.detail), ['1 entry added by repeats']);
    const list = (await get(A, '/api/finance/repeats')).json;
    assert.deepEqual(list.repeats.map((x) => [x.label, x.active, x.nextDay, x.amountMain]), [['Internet', true, '2027-01-05', '4500.00'], ['Canva', true, '2026-12-20', '3640.00'], ['Client payment', false, null, '168000.00']]);
    assert.deepEqual([list.count, list.active, list.monthlyOut], [3, 2, '8140.00']);
    jump('2026-12-20');
    assert.equal((await month(A)).repeatsAdded, 1);
    assert.ok(!/4500|8140|3640|\b13\b/.test(JSON.stringify(tables.cv_activity.filter((a) => a.action.startsWith('finance')))), 'no amount in the activity');
    // validation of a new repeat
    for (const [body, code] of [[{ kind: 'x' }, 'bad_kind'], [{ amount: '1.999' }, 'bad_amount'], [{ category: '' }, 'category_required'], [{ dayOfMonth: 32 }, 'bad_day_of_month'], [{ dayOfMonth: undefined }, 'bad_day_of_month'], [{ pending: 1 }, 'bad_pending'], [{ day: '2026-12-01' }, 'unknown_field'], [{ kind: 'income', personId: (await person(A, 'Writer')).id }, 'person_only_money_out']]) {
      assert.equal((await post(A, 'repeats', { kind: 'expense', amount: '5', category: 'Tools', dayOfMonth: 3, ...body })).json.error, code, JSON.stringify(body));
    }
  });

  /* ---------- the home summary ---------- */

  test('home: profit, change vs last month, where it came from and went, profit per channel and client, pickers', async () => {
    await setup();
    const blue = A.addTeam('Blue');
    const calm = addChannel(A, 'Calm Rivers', blue.id);
    const urban = addChannel(A, 'Urban Myths TV');
    const northpeak = await client(A, 'Northpeak Media');
    const [edA, edB] = [await person(A, 'Editor A', { role: 'Editor', pay: '120000' }), await person(A, 'Editor B')];
    for (const body of [
      { amount: '2490', currency: SECOND, channelId: calm.id }, // 697,200
      { amount: '1620', currency: SECOND, channelId: urban.id }, // 453,600
      { amount: '600', currency: SECOND, category: 'Client payment', clientId: northpeak.id }, // 168,000
      { amount: '5000', category: 'Channel sale' },
      { kind: 'expense', amount: '120000', category: 'Editor', personId: edA.id, channelId: calm.id },
      { kind: 'expense', amount: '95000', category: 'Editor', personId: edB.id, channelId: urban.id },
      { kind: 'expense', amount: '180', currency: SECOND, category: 'Tools & subscriptions' }, // 50,400
      { kind: 'expense', amount: '24000', category: 'Accounts' },
      { kind: 'expense', amount: '30000', category: 'Editor', clientId: northpeak.id, personId: edA.id },
      { amount: '100000', day: '2026-11-10' }, // last month: profit 100,000 - 20,000
      { kind: 'expense', amount: '20000', category: 'Accounts', day: '2026-11-11' },
      { amount: '999999', status: 'pending' },
    ]) assert.equal((await add(A, body)).status, 201, JSON.stringify(body));
    const m = await month(A);
    assert.deepEqual(m.totals, { income: '1323800.00', expense: '319400.00', net: '1004400.00' });
    assert.deepEqual(m.prev, { month: '2026-11', income: '100000.00', expense: '20000.00', net: '80000.00' });
    assert.deepEqual(m.change, { pct: 1156, dir: 'up' });
    assert.deepEqual(m.other, { currency: SECOND, net: '3587.14' });
    assert.deepEqual(m.cameFrom.map((r) => [r.type, r.label, r.total, r.pct]), [['channel', 'Calm Rivers', '697200.00', 100], ['channel', 'Urban Myths TV', '453600.00', 65], ['client', 'Northpeak Media', '168000.00', 24], ['category', 'Channel sale', '5000.00', 1]]);
    assert.deepEqual(m.wentTo.map((r) => [r.type, r.label, r.total, r.pct, r.count]), [['team', null, '245000.00', 100, 3], ['category', 'Tools & subscriptions', '50400.00', 21, 1], ['category', 'Accounts', '24000.00', 10, 1]]);
    assert.deepEqual(m.byChannel.map((r) => [r.title, r.income, r.expense, r.net]), [['Calm Rivers', '697200.00', '120000.00', '577200.00'], ['Urban Myths TV', '453600.00', '95000.00', '358600.00'], [null, '173000.00', '104400.00', '68600.00']]);
    assert.deepEqual(m.byClient, [{ clientId: northpeak.id, name: 'Northpeak Media', income: '168000.00', expense: '30000.00', net: '138000.00' }]);
    assert.deepEqual(m.byPerson, [{ personId: edA.id, name: 'Editor A', total: '150000.00', count: 2 }, { personId: edB.id, name: 'Editor B', total: '95000.00', count: 1 }]);
    assert.deepEqual(m.byTeam.map((r) => [r.name, r.net]), [['Blue', '577200.00'], [null, '427200.00']], 'a channel\'s money still belongs to its team');
    // the parts add up to the total, to the minor unit
    const sum = (rows, k) => rows.reduce((n, r) => n + fin.centsOf(r[k]), 0);
    assert.equal(sum(m.cameFrom, 'total'), fin.centsOf(m.totals.income));
    assert.equal(sum(m.wentTo, 'total'), fin.centsOf(m.totals.expense));
    assert.equal(sum(m.byChannel, 'net'), fin.centsOf(m.totals.net));
    // pickers and "add again"
    assert.deepEqual(m.channels, [{ id: calm.id, title: 'Calm Rivers' }, { id: urban.id, title: 'Urban Myths TV' }]);
    assert.deepEqual(m.people, [{ id: edA.id, name: 'Editor A', role: 'Editor', pay: '120000.00', payCurrency: MAIN, archived: false }, { id: edB.id, name: 'Editor B', role: '', pay: null, payCurrency: null, archived: false }]);
    assert.deepEqual(m.clients, [{ id: northpeak.id, name: 'Northpeak Media', archived: false }]);
    assert.ok(m.recent.length >= 1 && m.recent.length <= 6);
    assert.deepEqual(Object.keys(m.recent[0]).sort(), ['amount', 'category', 'channelId', 'channelTitle', 'clientId', 'clientName', 'currency', 'kind', 'note', 'personId', 'personName', 'repeats']);
    assert.equal(new Set(m.recent.map((r) => [r.kind, r.category, r.personId, r.channelId, r.clientId, r.note].join('|'))).size, m.recent.length, 'each "what and for whom" once');
    assert.equal(m.today, '2026-12-12');
    // down, same and "nothing to compare with"
    assert.deepEqual((await get(A, '/api/finance?month=2026-11')).json.change, null);
    assert.deepEqual((await get(A, '/api/finance?month=2027-01')).json.change, { pct: -100, dir: 'down' });
    // a loss this month after a loss last month
    await add(A, { kind: 'expense', amount: '10', category: 'Other', day: '2027-02-01' });
    await add(A, { kind: 'expense', amount: '5', category: 'Other', day: '2027-03-01' });
    assert.deepEqual((await get(A, '/api/finance?month=2027-03')).json.change, { pct: 50, dir: 'up' });
    // the year: paid entries only
    const y = (await get(A, '/api/finance/year?year=2026')).json;
    assert.deepEqual([y.months[11], y.totals], [{ month: '2026-12', income: '1323800.00', expense: '319400.00', net: '1004400.00' }, { income: '1423800.00', expense: '339400.00', net: '1084400.00' }]);
  });

  /* ---------- see all ---------- */

  test('see all: filters by type, status, target and text; pages; bad filters refused', async () => {
    await setup();
    const calm = addChannel(A, 'Calm Rivers');
    const np = await client(A, 'Northpeak Media');
    const ed = await person(A, 'Editor A');
    const ids = {};
    for (const [k, body] of Object.entries({
      adsense: { amount: '100', channelId: calm.id, day: '2026-12-01', note: 'November payout' },
      client: { amount: '200', clientId: np.id, category: 'Client payment', day: '2026-12-02' },
      tool: { kind: 'expense', amount: '30', category: 'Tools & subscriptions', note: 'ElevenLabs 100%_plan', day: '2026-12-03' },
      team: { kind: 'expense', amount: '40', category: 'Editor', personId: ed.id, channelId: calm.id, day: '2026-12-04' },
      owed: { amount: '50', status: 'pending', dueDate: '2026-12-30', category: 'Sponsorship', day: '2026-12-05' },
      old: { amount: '60', day: '2026-10-05' },
    })) ids[k] = (await add(A, body)).json.entry.id;
    const gone = (await add(A, { amount: '70' })).json.entry.id;
    await send(A, 'DELETE', `/api/finance/entries/${gone}`);
    const name = (id) => Object.keys(ids).find((k) => ids[k] === id);
    const list = async (q) => {
      const r = await get(A, `/api/finance/entries${q}`);
      assert.equal(r.status, 200, q + JSON.stringify(r.json));
      return r.json.entries.map((e) => name(e.id));
    };
    assert.deepEqual(await list(''), ['owed', 'team', 'tool', 'client', 'adsense', 'old'], 'all time, newest day first, deleted ones left out');
    assert.deepEqual(await list('?month=2026-12&type=in'), ['owed', 'client', 'adsense']);
    assert.deepEqual(await list('?type=out'), ['tool'], 'money out that is not a person');
    assert.deepEqual(await list('?type=team'), ['team']);
    assert.deepEqual(await list('?type=pending'), ['owed']);
    assert.deepEqual(await list('?status=paid&month=2026-12'), ['team', 'tool', 'client', 'adsense']);
    assert.deepEqual(await list('?status=pending'), ['owed']);
    assert.deepEqual(await list(`?channelId=${calm.id}`), ['team', 'adsense']);
    assert.deepEqual(await list(`?clientId=${np.id}`), ['client']);
    assert.deepEqual(await list(`?personId=${ed.id}`), ['team']);
    assert.deepEqual(await list('?target=agency&month=2026-12'), ['owed', 'tool']);
    assert.deepEqual(await list('?q=elevenlabs'), ['tool']);
    assert.deepEqual(await list('?q=SPONSOR'), ['owed'], 'the category is searched too');
    assert.deepEqual(await list('?q=100%25_plan'), ['tool'], '% and _ are plain characters');
    assert.deepEqual(await list('?q=%25'), ['tool']);
    assert.deepEqual(await list('?from=2026-12-02&to=2026-12-04'), ['team', 'tool', 'client'], 'both days included');
    assert.deepEqual(await list('?to=2026-10-05'), ['old']);
    // paging
    const p1 = (await get(A, '/api/finance/entries?limit=4')).json;
    assert.deepEqual([p1.total, p1.page, p1.pages, p1.limit, p1.entries.length, p1.currency], [6, 1, 2, 4, 4, MAIN]);
    const p2 = (await get(A, '/api/finance/entries?limit=4&page=2')).json;
    assert.deepEqual([p2.page, p2.entries.map((e) => name(e.id))], [2, ['adsense', 'old']]);
    assert.deepEqual((await get(A, '/api/finance/entries?limit=4&page=9')).json.entries, []);
    assert.equal((await get(A, '/api/finance/entries?limit=5000')).json.limit, 200);
    for (const [q, code] of [['?month=2026-13', 'bad_month'], ['?from=x', 'bad_from'], ['?to=2026-02-31', 'bad_to'], ['?from=2026-12-05&to=2026-12-01', 'bad_range'], ['?type=money', 'bad_type'], ['?status=open', 'bad_status'], ['?channelId=1', 'bad_channel_id'], ['?clientId=x', 'bad_client_id'], ['?personId=x', 'bad_person_id'], ['?target=channel', 'bad_target'], ['?page=0', 'bad_page'], ['?limit=-1', 'bad_limit']]) {
      const r = await get(A, `/api/finance/entries${q}`);
      assert.deepEqual([r.status, r.json.error], [400, code], q);
    }
  });

  /* ---------- people and clients ---------- */

  test('people and clients: added inline, one name once, hidden when used, removed when not', async () => {
    await setup();
    const p = await post(A, 'people', { name: '  Editor   A ', role: 'Editor', pay: '120000' });
    assert.deepEqual([p.status, p.json.person], [201, { id: p.json.person.id, name: 'Editor A', role: 'Editor', pay: '120000.00', payCurrency: MAIN, archived: false }]);
    assert.deepEqual((await post(A, 'people', { name: 'editor a' })).json, { error: 'name_taken' });
    for (const [body, code] of [[{}, 'name_required'], [{ name: ' ' }, 'name_required'], [{ name: 'x'.repeat(61) }, 'name_too_long'], [{ name: 'X', role: 'r'.repeat(41) }, 'role_too_long'], [{ name: 'X', pay: '-5' }, 'bad_amount'], [{ name: 'X', pay: '5', payCurrency: 'EUR' }, 'currency_not_set'], [{ name: 'X', team: 1 }, 'unknown_field']]) {
      assert.equal((await post(A, 'people', body)).json.error, code, JSON.stringify(body));
    }
    const id = p.json.person.id;
    const edit = await send(A, 'PATCH', `/api/finance/people/${id}`, { name: 'Editor Ay', pay: '100', payCurrency: SECOND });
    assert.deepEqual([edit.json.changed.sort(), edit.json.person.pay, edit.json.person.payCurrency], [['name', 'pay', 'payCurrency'], '100.00', SECOND]);
    assert.deepEqual((await send(A, 'PATCH', `/api/finance/people/${id}`, { pay: null })).json.person.payCurrency, null);
    assert.equal((await send(A, 'PATCH', `/api/finance/people/${id}`, {})).json.error, 'nothing_to_change');
    const c = await post(A, 'clients', { name: 'Northpeak Media' });
    assert.equal(c.status, 201);
    assert.deepEqual((await post(A, 'clients', { name: 'NORTHPEAK MEDIA' })).json, { error: 'name_taken' });
    assert.equal((await send(A, 'PATCH', `/api/finance/clients/${c.json.client.id}`, { name: 'Northpeak' })).json.client.name, 'Northpeak');
    // the same name in another workspace is nobody's business
    await setup(B, { currency: 'EUR' });
    assert.equal((await post(B, 'people', { name: 'Editor Ay' })).status, 201);

    // unused: really removed
    const spare = await person(A, 'Spare');
    assert.deepEqual((await send(A, 'DELETE', `/api/finance/people/${spare.id}`)).json.removed, 'deleted');
    assert.equal(tables.cv_finance_people.some((r) => r.id === spare.id), false);
    // used by an entry and a repeat: hidden, the entry keeps the name, the repeat stops
    await add(A, { kind: 'expense', amount: '5', category: 'Editor', personId: id, day: '2026-12-01', repeat: true });
    const del = await send(A, 'DELETE', `/api/finance/people/${id}`);
    assert.deepEqual([del.status, del.json.removed, del.json.person.archived], [200, 'archived', true]);
    const m = await month(A);
    assert.deepEqual([m.people, m.entries[0].personName, tables.cv_finance_repeats[0].active], [[], 'Editor Ay', false]);
    assert.deepEqual((await send(A, 'DELETE', `/api/finance/people/${id}`)).json, { error: 'already_removed' });
    assert.equal((await post(A, 'people', { name: 'Editor Ay' })).status, 201, 'the name is free again');
    assert.equal((await send(A, 'DELETE', `/api/finance/clients/${c.json.client.id}`)).json.removed, 'deleted');
    assert.equal((await send(A, 'DELETE', `/api/finance/clients/${crypto.randomUUID()}`)).status, 404);
    assert.deepEqual(tables.cv_activity.filter((a) => /finance_(person|client)/.test(a.action) && a.org_id === A.id).map((a) => a.action), ['finance_person_add', 'finance_person_edit', 'finance_person_edit', 'finance_client_add', 'finance_client_edit', 'finance_person_add', 'finance_person_remove', 'finance_person_remove', 'finance_person_add', 'finance_client_remove']);
  });

  /* ---------- caps ---------- */

  test('caps: 200 people, 200 clients, 200 repeats, the entry limit also stops repeats; each with a clear answer', async () => {
    await setup();
    const fill = (table, n, row) => {
      const list = (tables[table] ||= []);
      for (let i = 0; i < n; i++) list.push({ id: crypto.randomUUID(), org_id: A.id, ...row(i) });
    };
    fill('cv_finance_people', 199, (i) => ({ name: `P${i}`, role: '', archived_at: null }));
    fill('cv_finance_people', 5, (i) => ({ name: `Old${i}`, role: '', archived_at: '2026-01-01T00:00:00Z' })); // hidden ones do not count
    assert.equal((await post(A, 'people', { name: 'Last' })).status, 201);
    const full = await post(A, 'people', { name: 'One more' });
    assert.deepEqual([full.status, full.json], [409, { error: 'limit_reached', limit: 'financePeople', max: 200 }]);
    fill('cv_finance_clients', 200, (i) => ({ name: `C${i}`, archived_at: null }));
    assert.deepEqual((await post(A, 'clients', { name: 'One more' })).json, { error: 'limit_reached', limit: 'financeClients', max: 200 });
    fill('cv_finance_repeats', 200, (i) => ({ kind: 'expense', amount: '1.00', currency: MAIN, category: 'Tools', day_of_month: 28, active: false, pending: false, start_month: '2026-12', last_generated_month: null, note: `r${i}` }));
    const r1 = await post(A, 'repeats', { kind: 'expense', amount: '5', category: 'Tools', dayOfMonth: 3 });
    assert.deepEqual([r1.status, r1.json], [409, { error: 'limit_reached', limit: 'financeRepeats', max: 200 }]);
    const r2 = await add(A, { repeat: true });
    assert.deepEqual([r2.status, r2.json, live(A).length], [409, { error: 'limit_reached', limit: 'financeRepeats', max: 200 }, 0], 'no entry without its repeat');
    assert.equal((await add(A, {})).status, 201, 'a plain entry is still fine');
    // B is not affected by A's full lists
    await setup(B, { currency: 'EUR' });
    assert.equal((await post(B, 'people', { name: 'Free' })).status, 201);

    // the entry limit: repeats stop quietly at the cap and the months stay owed
    const C = makeOrg(tables, 'Charlie', { limits: { financeEntries: 3 } });
    await setup(C, { currency: 'EUR' });
    for (const d of [1, 2, 3, 4]) assert.equal((await post(C, 'repeats', { kind: 'expense', amount: '5', category: 'Tools', dayOfMonth: d })).status, 201);
    const m = (await get(C, '/api/finance?month=2026-12')).json;
    assert.deepEqual([m.repeatsAdded, m.entryCount], [3, 3]);
    assert.deepEqual((await add(C, {})).json, { error: 'limit_reached', limit: 'financeEntries', max: 3 });
    assert.equal(tables.cv_finance_repeats.filter((r) => r.org_id === C.id && r.last_generated_month === null).length, 1, 'the fourth is still owed');
    await send(C, 'DELETE', `/api/finance/entries/${m.entries[0].id}`);
    assert.equal((await get(C, '/api/finance?month=2026-12')).json.repeatsAdded, 1, 'room again: it arrives');
  });

  /* ---------- CSV ---------- */

  test('export: the new columns, and names that look like formulas are defused', async () => {
    await setup();
    const p = await person(A, '=HYPERLINK("http://x")');
    const c = await client(A, '+Client, "Inc"');
    await add(A, { kind: 'expense', amount: '99', currency: SECOND, category: '@tools', personId: p.id, day: '2026-12-01', note: '-1+1', repeat: true });
    await add(A, { amount: '600', currency: SECOND, clientId: c.id, category: 'Client payment', status: 'pending', dueDate: '2026-12-20', day: '2026-12-02' });
    const r = await callRaw('/api/finance/export?from=2026-12-01&to=2026-12-31', A.headers);
    assert.equal(r.status, 200);
    const rows = readCsv(r.body);
    assert.deepEqual(rows[0], ['Day', 'Kind', 'Category', 'Amount', 'Currency', 'Rate', 'Amount in main currency', 'Main currency', 'Status', 'Due', 'Channel', 'Client', 'Person', 'Team', 'Repeats', 'Note', 'Added by', 'Created at', 'Id']);
    assert.deepEqual(rows[1].slice(0, 17), ['2026-12-01', 'expense', "'@tools", '99.00', SECOND, '280', '27720.00', MAIN, 'paid', '', '', '', "'=HYPERLINK(\"http://x\")", '', 'every month', "'-1+1", 'Alpha admin']);
    assert.deepEqual(rows[2].slice(0, 17), ['2026-12-02', 'income', 'Client payment', '600.00', SECOND, '280', '168000.00', MAIN, 'not paid yet', '2026-12-20', '', "'+Client, \"Inc\"", '', '', '', '', 'Alpha admin']);
    for (const row of rows) for (const cell of row) assert.ok(!/^[=+\-@\t\r]/.test(cell), `a cell starts a formula: ${cell}`);
    assert.equal(fin.csvCell('\t=1'), '"\'\t=1"');
  });

  /* ---------- old entries ---------- */

  test('entries written before this release: paid, main currency, rate 1, and they keep working', async () => {
    await setup(A, { currency: 'USD' });
    // rows exactly as the first version stored them (no currency, rate, amount_main, status, ...)
    const old = (extra) => ({ id: crypto.randomUUID(), org_id: A.id, note: '', created_by_name: 'Alpha admin', created_at: '2026-06-01T00:00:00Z', ...extra });
    (tables.cv_finance_entries ||= []).push(
      old({ kind: 'income', amount: 1250.3, day: '2026-12-05', category: 'AdSense' }), // PostgREST sends numeric as a number
      old({ kind: 'expense', amount: '370.04', day: '2026-12-06', category: 'Editors' }),
    );
    const m = await month(A);
    assert.deepEqual(m.totals, { income: '1250.30', expense: '370.04', net: '880.26' });
    assert.deepEqual(m.entries.map((e) => [e.amount, e.currency, e.rate, e.amountMain, e.status, e.dueDate, e.personId, e.repeatId]), [['370.04', 'USD', '1', '370.04', 'paid', null, null, null], ['1250.30', 'USD', '1', '1250.30', 'paid', null, null, null]]);
    assert.deepEqual([m.pending.receive.count, m.pending.pay.count, m.isEmpty], [0, 0, false]);
    assert.deepEqual((await get(A, '/api/finance/year?year=2026')).json.totals, { income: '1250.30', expense: '370.04', net: '880.26' });
    assert.deepEqual((await get(A, '/api/finance/entries?status=paid')).json.total, 2);
    // an edit of an old entry writes the new columns
    const id = m.entries[0].id;
    const r = (await send(A, 'PATCH', `/api/finance/entries/${id}`, { amount: '400' })).json;
    assert.deepEqual([r.changed, r.entry.amountMain, tables.cv_finance_entries.find((e) => e.id === id).amount_main], [['amount'], '400.00', '400.00']);
    assert.equal((await post(A, `entries/${id}/paid`, {})).json.error, 'already_paid');
    // with a second currency added later the old entries are still main-currency entries
    await setup(A, { second: 'EUR', rate: '1.1' });
    assert.equal((await month(A)).totals.net, '850.30');
    const csv = readCsv((await callRaw('/api/finance/export?from=2026-12-01&to=2026-12-31', A.headers)).body);
    assert.deepEqual(csv[1].slice(3, 9), ['1250.30', 'USD', '1', '1250.30', 'USD', 'paid']);
  });

  /* ---------- tenancy ---------- */

  test('ids of another workspace are refused exactly like ids that do not exist: channel, team, person, client, repeat, entry', async () => {
    await setup();
    await setup(B, { currency: 'EUR', second: 'USD', rate: '1.1' });
    const bChannel = addChannel(B, 'Bravo channel');
    const bTeam = B.addTeam('Bravo team');
    const bPerson = await person(B, 'Bravo editor');
    const bClient = await client(B, 'Bravo client');
    const bEntry = (await add(B, { amount: '77', personId: undefined, clientId: bClient.id, repeat: true })).json.entry;
    const bRepeat = tables.cv_finance_repeats.find((r) => r.org_id === B.id);
    const snapshot = () => JSON.stringify([tables.cv_finance_entries.filter((r) => r.org_id === B.id), tables.cv_finance_repeats.filter((r) => r.org_id === B.id), tables.cv_finance_people.filter((r) => r.org_id === B.id), tables.cv_finance_clients.filter((r) => r.org_id === B.id)]);
    const before = snapshot();
    const mine = (await add(A, { amount: '5' })).json.entry;
    const myRepeat = (await post(A, 'repeats', { kind: 'expense', amount: '5', category: 'Tools', dayOfMonth: 28 })).json.repeat;
    const ghost = crypto.randomUUID();

    // new entry, edit of an entry, new repeat, edit of a repeat: each id type, foreign vs unknown
    for (const [field, foreign, code] of [['channelId', bChannel.id, 'channel_not_found'], ['teamId', bTeam.id, 'team_not_found'], ['personId', bPerson.id, 'person_not_found'], ['clientId', bClient.id, 'client_not_found']]) {
      const kind = field === 'personId' ? 'expense' : 'income';
      for (const id of [foreign, ghost]) {
        const tag = `${field} ${id === ghost ? 'unknown' : 'foreign'}`;
        const a = await add(A, { kind, [field]: id });
        assert.deepEqual([a.status, a.json], [400, { error: code }], `POST entry ${tag}`);
        const b = await send(A, 'PATCH', `/api/finance/entries/${mine.id}`, { kind, [field]: id });
        assert.deepEqual([b.status, b.json], [400, { error: code }], `PATCH entry ${tag}`);
        if (field === 'teamId') continue; // a repeat has no team
        const c = await post(A, 'repeats', { kind: 'expense', amount: '5', category: 'Tools', dayOfMonth: 3, [field]: id });
        assert.deepEqual([c.status, c.json], [400, { error: code }], `POST repeat ${tag}`);
        const d = await send(A, 'PATCH', `/api/finance/repeats/${myRepeat.id}`, { [field]: id });
        assert.deepEqual([d.status, d.json], [400, { error: code }], `PATCH repeat ${tag}`);
      }
    }
    // B's rows by their id: 404, the same as an id nobody has
    for (const id of [null, ghost]) {
      const pick = (own) => id || own;
      for (const [method, url, body] of [
        ['PATCH', `/api/finance/entries/${pick(bEntry.id)}`, { note: 'x' }],
        ['DELETE', `/api/finance/entries/${pick(bEntry.id)}`],
        ['POST', `/api/finance/entries/${pick(bEntry.id)}/restore`],
        ['POST', `/api/finance/entries/${pick(bEntry.id)}/paid`, {}],
        ['PATCH', `/api/finance/repeats/${pick(bRepeat.id)}`, { active: false }],
        ['DELETE', `/api/finance/repeats/${pick(bRepeat.id)}`],
        ['PATCH', `/api/finance/people/${pick(bPerson.id)}`, { name: 'Mine now' }],
        ['DELETE', `/api/finance/people/${pick(bPerson.id)}`],
        ['PATCH', `/api/finance/clients/${pick(bClient.id)}`, { name: 'Mine now' }],
        ['DELETE', `/api/finance/clients/${pick(bClient.id)}`],
      ]) {
        const r = await send(A, method, url, body);
        assert.deepEqual([r.status, r.json], [404, { error: 'not_found' }], `${method} ${url} ${id ? 'unknown' : 'foreign'}`);
      }
    }
    assert.equal(snapshot(), before, 'nothing of B changed');
    // reading: A's answers hold nothing of B, also when A asks with B's ids
    const text = JSON.stringify([await month(A), (await get(A, '/api/finance/repeats')).json, (await get(A, '/api/finance/year?year=2026')).json, (await get(A, '/api/finance/entries')).json, (await callRaw('/api/finance/export?from=2026-01-01&to=2026-12-31', A.headers)).body]);
    for (const leak of ['Bravo', bEntry.id, bRepeat.id, bPerson.id, bClient.id, bChannel.id, '77.00', 'EUR']) assert.ok(!text.includes(leak), `A sees ${leak}`);
    for (const q of [`personId=${bPerson.id}`, `clientId=${bClient.id}`, `channelId=${bChannel.id}`]) assert.deepEqual((await get(A, `/api/finance/entries?${q}`)).json.total, 0, q);
    // A's repeats never write into B, B's never into A
    await A.run(() => fin.generateRepeats({ now: at('2027-01-28') }));
    await B.run(() => fin.generateRepeats({ now: at('2027-01-28') }));
    assert.deepEqual(tables.cv_finance_entries.filter((e) => e.repeat_month === '2027-01').map((e) => [e.org_id, e.repeat_id]).sort(), [[A.id, myRepeat.id], [B.id, bRepeat.id]].sort());
    // settings are per workspace
    assert.deepEqual([(await month(A)).settings.currency, (await month(B)).settings.currency], [MAIN, 'EUR']);
    // a workspace in the body or the query is refused before anything else
    assert.equal((await post(A, 'people', { name: 'X', org_id: B.id })).json.error, 'org_id_not_allowed');
    assert.equal((await get(A, `/api/finance/entries?org_id=${B.id}`)).json.error, 'org_id_not_allowed');
  });

  test('team keys: 403 on every new finance route, whatever their permissions; nothing is read or written', async () => {
    await setup();
    const p = await person(A, 'Editor A');
    const c = await client(A, 'Northpeak');
    const e = (await add(A, { status: 'pending', repeat: true })).json.entry;
    const rp = tables.cv_finance_repeats[0];
    const member = A.addKey({ role: 'team', team_id: A.addTeam('Blue').id, perms: { reveal: true, copy2fa: true, add: true, edit: true, delete: true } });
    const before = JSON.stringify([tables.cv_finance_entries, tables.cv_finance_repeats, tables.cv_finance_people, tables.cv_finance_clients, tables.cv_settings]);
    const acts = tables.cv_activity.length;
    for (const [method, url, body] of [
      ['GET', '/api/finance?show=second'],
      ['GET', '/api/finance/entries?type=team'],
      ['GET', '/api/finance/repeats'],
      ['POST', `/api/finance/entries/${e.id}/paid`, {}],
      ['POST', '/api/finance/repeats', { kind: 'expense', amount: '5', category: 'Tools', dayOfMonth: 3 }],
      ['PATCH', `/api/finance/repeats/${rp.id}`, { active: false }],
      ['DELETE', `/api/finance/repeats/${rp.id}`],
      ['POST', '/api/finance/people', { name: 'Me' }],
      ['PATCH', `/api/finance/people/${p.id}`, { pay: '999999' }],
      ['DELETE', `/api/finance/people/${p.id}`],
      ['POST', '/api/finance/clients', { name: 'Mine' }],
      ['PATCH', `/api/finance/clients/${c.id}`, { name: 'Mine' }],
      ['DELETE', `/api/finance/clients/${c.id}`],
      ['PUT', '/api/finance/settings', { rate: '1' }],
    ]) {
      const r = await send(member, method, url, body);
      assert.deepEqual([r.status, r.json], [403, { error: 'admin_only' }], `${method} ${url}`);
    }
    assert.equal(JSON.stringify([tables.cv_finance_entries, tables.cv_finance_repeats, tables.cv_finance_people, tables.cv_finance_clients, tables.cv_settings]), before);
    assert.equal(tables.cv_activity.length, acts);
  });

  test('activity: every new write leaves a row, and none carries an amount or a rate', async () => {
    await setup(A, { currency: MAIN, second: SECOND, rate: '287.31' });
    const p = await person(A, 'Editor A', { pay: '123456.78' });
    const e = (await add(A, { kind: 'expense', amount: '98765.43', category: 'Editor', personId: p.id, status: 'pending', dueDate: '2026-12-20', repeat: true })).json.entry;
    await send(A, 'PATCH', `/api/finance/entries/${e.id}`, { amount: '87654.32', currency: SECOND });
    await post(A, `entries/${e.id}/paid`, {});
    await send(A, 'PATCH', `/api/finance/repeats/${tables.cv_finance_repeats[0].id}`, { amount: '76543.21' });
    await send(A, 'PATCH', `/api/finance/people/${p.id}`, { pay: '65432.10' });
    const rows = tables.cv_activity.filter((a) => a.org_id === A.id && a.action.startsWith('finance'));
    assert.deepEqual(rows.map((a) => a.action), ['finance_settings', 'finance_person_add', 'finance_add', 'finance_edit', 'finance_paid', 'finance_repeat_edit', 'finance_person_edit']);
    assert.deepEqual(rows.map((a) => a.detail).slice(2, 6), [
      'expense · Editor · 2026-12-10 · not paid yet · repeats every month',
      'expense · Editor · 2026-12-10 · changed: amount, currency',
      'expense · Editor · 2026-12-12',
      'expense · Editor · day 10 of every month · changed: amount',
    ]);
    const text = JSON.stringify(rows);
    for (const n of ['123456', '98765', '87654', '76543', '65432', '287.31', '287']) assert.ok(!text.includes(n), `the activity holds ${n}`);
  });
});
