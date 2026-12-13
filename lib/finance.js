// Finances: the workspace's money book. Contract: SECURITY.md,
// Tables: cv_finance_entries (schema.sql), cv_finance_people, cv_finance_clients,
// cv_finance_repeats; settings in cv_settings k = 'finance'.
//
// Everything here runs inside the workspace context (the route module calls it from route(ctx)): no query names
// org_id, lib/db.js pins every call to the caller's workspace.
//
// Money: integer minor units (hundredths) everywhere, never floats; the API reads and writes decimal strings
// ("1250.00"). A workspace has a main currency and, if it wants, a second one with ONE saved rate. Every entry
// keeps its own currency, the rate of the moment it was saved and its value in the main currency (amount_main):
// totals add up amount_main, so changing the saved rate later never moves an old month. Showing the totals in the
// second currency (`show=second`) is presentation only: the main totals divided by today's saved rate.
import { db, enc, DbError } from './db.js';
import { HttpError } from './http-error.js';
import { isUuid } from './auth.js';
import { assertBelow, LimitError } from './limits.js';
import { ilikeValue } from './channels-extra.js';

export const KINDS = ['income', 'expense'];
export const STATUSES = ['paid', 'pending'];
/** Suggestions for the "what for" chips. The field is free text; a suggestion typed in another case keeps its spelling. */
export const CATEGORY_SUGGESTIONS = Object.freeze({
  income: Object.freeze(['AdSense', 'Sponsorship', 'Client payment', 'Channel sale', 'Other']),
  expense: Object.freeze(['Tools & subscriptions', 'Accounts', 'Office & internet', 'Other']),
  team: Object.freeze(['Editor', 'Voice artist', 'Writer', 'Thumbnail designer', 'Manager']),
});
/** Categories the first version suggested: still spelled the same way when typed in another case. */
const OLDER_CATEGORIES = ['Editors', 'Voiceover', 'Tools'];
export const MAX_CATEGORY = 40;
export const MAX_NOTE = 300;
export const MAX_NAME = 60;
export const MAX_ROLE = 40;
export const MAX_LIST = 500; // entries in one month answer
export const MAX_DELETED_LIST = 100;
export const PAGE_DEFAULT = 50;
export const PAGE_MAX = 200;
/** Fixed caps per workspace (the entries cap is the workspace limit `financeEntries` of lib/limits.js). */
export const MAX_PEOPLE = 200;
export const MAX_CLIENTS = 200;
export const MAX_REPEATS = 200;
/** A repeat that nobody opened for a long time catches up at most this many months. */
export const REPEAT_CATCH_UP_MONTHS = 12;
/** Largest single amount, in the entry's currency and in the main currency: 1,000,000,000.00.
 *  With 20,000 live entries a sum stays far below 2^53 minor units. */
export const MAX_CENTS = 100_000_000_000;
const MIN_YEAR = 2000;
const MAX_YEAR = 2100;
const ENTRY_FIELDS = ['kind', 'amount', 'currency', 'rate', 'day', 'category', 'channelId', 'teamId', 'personId', 'clientId', 'status', 'dueDate', 'note', 'repeat'];
const REPEAT_FIELDS = ['kind', 'amount', 'currency', 'category', 'channelId', 'personId', 'clientId', 'note', 'dayOfMonth', 'pending', 'active'];
const SETTINGS_FIELDS = ['currency', 'second', 'rate', 'ratePer'];

const bad = (code, extra) => {
  throw new HttpError(400, code, extra);
};

/* ---------- money: integer minor units ---------- */

/** A client amount ("12.5", "12.50", 12.5) -> integer minor units. Throws 400 bad_amount / amount_not_positive / amount_too_large. */
export function parseAmount(v) {
  let s;
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) bad('bad_amount');
    s = String(v); // 0.1 + 0.2 prints as 0.30000000000000004 and is refused below: no silent rounding
  } else if (typeof v === 'string') s = v.trim();
  else bad('bad_amount');
  const m = /^(\d{1,13})(?:\.(\d{1,2}))?$/.exec(s);
  if (!m) bad('bad_amount');
  const cents = Number(m[1]) * 100 + Number((m[2] || '').padEnd(2, '0'));
  if (cents <= 0) bad('amount_not_positive');
  if (cents > MAX_CENTS) bad('amount_too_large', { max: formatCents(MAX_CENTS) });
  return cents;
}

/** A stored amount (PostgREST sends numeric(14,2) as a JSON number, the test database as the string we wrote) -> minor units. */
export function centsOf(v) {
  const n = Math.round(Number(v) * 100);
  return Number.isSafeInteger(n) ? n : 0;
}

/** Integer minor units -> "1250.00" / "-30.50". */
export function formatCents(cents) {
  const n = Math.round(Number(cents) || 0);
  const abs = Math.abs(n);
  return `${n < 0 ? '-' : ''}${Math.trunc(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}

/* ---------- rates: exact integer maths (BigInt), half up ---------- */

const RATE_DEC = 6; // the saved rate: up to six decimals
const RATE_ONE = 10n ** 6n;
const STORED_DEC = 10; // an entry's own rate (main units per 1 unit of its currency): numeric(20,10)
const STORED_ONE = 10n ** 10n;
export const MAX_RATE = 1_000_000;

const divRound = (a, b) => (a + b / 2n) / b; // a >= 0, b > 0

/** "280", "278.5", 0.0036 -> the rate in millionths (BigInt). Throws 400 bad_rate. */
export function parseRate(v) {
  let s;
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) bad('bad_rate');
    s = String(v);
  } else if (typeof v === 'string') s = v.trim();
  else bad('bad_rate');
  const m = /^(\d{1,7})(?:\.(\d{1,6}))?$/.exec(s);
  if (!m) bad('bad_rate');
  const micro = BigInt(m[1]) * RATE_ONE + BigInt((m[2] || '').padEnd(RATE_DEC, '0'));
  if (micro <= 0n || micro > BigInt(MAX_RATE) * RATE_ONE) bad('bad_rate');
  return micro;
}

/** A scaled BigInt -> a plain decimal string without trailing zeros ("280", "0.003571"). */
function formatScaled(n, dec) {
  const s = n.toString().padStart(dec + 1, '0');
  const frac = s.slice(-dec).replace(/0+$/, '');
  return frac ? `${s.slice(0, -dec)}.${frac}` : s.slice(0, -dec);
}
export const formatRate = (micro) => formatScaled(micro, RATE_DEC);

/** A stored entry rate (a JSON number or a string) -> ten-decimal BigInt; anything unusable counts as 1. */
function storedRate(v) {
  const n = Number(v);
  if (!(n > 0) || !Number.isFinite(n)) return STORED_ONE;
  const m = /^(\d+)(?:\.(\d+))?$/.exec(typeof v === 'string' && /^\d+(\.\d+)?$/.test(v.trim()) ? v.trim() : n.toFixed(STORED_DEC));
  if (!m) return STORED_ONE;
  return BigInt(m[1]) * STORED_ONE + BigInt((m[2] || '').slice(0, STORED_DEC).padEnd(STORED_DEC, '0'));
}

/**
 * An amount in `currency` -> its value in the main currency and the entry's own rate.
 * `s` = the settings; `rateMicro` = a rate typed for this one entry (same direction as the saved one), else the saved rate.
 * -> { main: minor units, rate: "280" (main units per 1 unit of `currency`) }. Throws 400 currency_not_set.
 */
export function toMain(cents, currency, s, rateMicro = null) {
  if (currency === s.currency) return { main: cents, rate: '1' };
  const r = rateMicro ?? s.rateMicro;
  if (!s.second || currency !== s.second || !r) bad('currency_not_set');
  const c = BigInt(cents);
  if (s.ratePer === 'main') return { main: Number(divRound(c * RATE_ONE, r)), rate: formatScaled(divRound(STORED_ONE * RATE_ONE, r), STORED_DEC) };
  return { main: Number(divRound(c * r, RATE_ONE)), rate: formatScaled(r * (STORED_ONE / RATE_ONE), STORED_DEC) };
}

/** The value in the main currency of `cents` at an entry's OWN stored rate (an edit of the amount keeps the old rate). */
export function mainAtStoredRate(cents, rate) {
  return Number(divRound(BigInt(cents) * storedRate(rate), STORED_ONE));
}

/** Main-currency minor units -> the second currency at today's saved rate (presentation only). */
export function toSecond(mainCents, s) {
  if (!s.second || !s.rateMicro) return mainCents;
  const neg = mainCents < 0;
  const c = BigInt(Math.abs(mainCents));
  const v = s.ratePer === 'main' ? divRound(c * s.rateMicro, RATE_ONE) : divRound(c * RATE_ONE, s.rateMicro);
  return neg ? -Number(v) : Number(v);
}

/* ---------- dates ---------- */

const pad2 = (n) => String(n).padStart(2, '0');

/** 'YYYY-MM-DD' of a real calendar day between 2000 and 2100, else null. */
export function parseDay(v) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(typeof v === 'string' ? v.trim() : '');
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (y < MIN_YEAR || y > MAX_YEAR) return null;
  const t = new Date(Date.UTC(y, mo - 1, d));
  if (t.getUTCFullYear() !== y || t.getUTCMonth() !== mo - 1 || t.getUTCDate() !== d) return null;
  return `${m[1]}-${m[2]}-${m[3]}`;
}

/** 'YYYY-MM' -> { month, start, end (first day of the next month, exclusive), prev, next } or null. */
export function monthRange(v) {
  const m = /^(\d{4})-(\d{2})$/.exec(typeof v === 'string' ? v.trim() : '');
  if (!m) return null;
  const [y, mo] = [Number(m[1]), Number(m[2])];
  if (y < MIN_YEAR || y > MAX_YEAR || mo < 1 || mo > 12) return null;
  const next = mo === 12 ? `${y + 1}-01` : `${y}-${pad2(mo + 1)}`;
  const prev = mo === 1 ? `${y - 1}-12` : `${y}-${pad2(mo - 1)}`;
  return { month: `${m[1]}-${m[2]}`, start: `${m[1]}-${m[2]}-01`, end: `${next}-01`, prev, next };
}

/** The current month and day, UTC (calendar days are UTC days everywhere on the server). */
export const currentMonth = (now = Date.now()) => new Date(now).toISOString().slice(0, 7);
export const currentDay = (now = Date.now()) => new Date(now).toISOString().slice(0, 10);

const nextMonth = (m) => {
  const [y, mo] = [Number(m.slice(0, 4)), Number(m.slice(5, 7))];
  return mo === 12 ? `${y + 1}-01` : `${y}-${pad2(mo + 1)}`;
};
const prevMonth = (m) => {
  const [y, mo] = [Number(m.slice(0, 4)), Number(m.slice(5, 7))];
  return mo === 1 ? `${y - 1}-12` : `${y}-${pad2(mo - 1)}`;
};
const addMonths = (m, n) => {
  let out = m;
  for (let i = 0; i < Math.abs(n); i++) out = n < 0 ? prevMonth(out) : nextMonth(out);
  return out;
};

/** The day a repeat falls on in `month`: the 31st becomes the last day of a shorter month. */
export function repeatDay(month, dayOfMonth) {
  const [y, mo] = [Number(month.slice(0, 4)), Number(month.slice(5, 7))];
  const last = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  return `${month}-${pad2(Math.min(Math.max(1, Number(dayOfMonth) || 1), last))}`;
}

/* ---------- validation ---------- */

/** One line of text: control characters and runs of white space become one space. */
const oneLine = (v) => String(v).replace(/[\u0000-\u001f\u007f\s]+/g, ' ').trim();

function cleanCategory(v, kind) {
  if (typeof v !== 'string') bad('category_required');
  const c = oneLine(v);
  if (!c) bad('category_required');
  if (c.length > MAX_CATEGORY) bad('category_too_long', { max: MAX_CATEGORY });
  // "adsense" and "AdSense" are one category: a suggestion keeps its own spelling.
  const list = kind === 'income' ? CATEGORY_SUGGESTIONS.income : [...CATEGORY_SUGGESTIONS.expense, ...CATEGORY_SUGGESTIONS.team, ...OLDER_CATEGORIES];
  const known = list.find((s) => s.toLowerCase() === c.toLowerCase());
  return known || c;
}

function cleanNote(v) {
  if (v == null) return '';
  if (typeof v !== 'string') bad('bad_note');
  // line breaks stay, other control characters go
  const n = v.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, ' ').trim();
  if (n.length > MAX_NOTE) bad('note_too_long', { max: MAX_NOTE });
  return n;
}

function cleanName(v) {
  if (typeof v !== 'string') bad('name_required');
  const n = oneLine(v);
  if (!n) bad('name_required');
  if (n.length > MAX_NAME) bad('name_too_long', { max: MAX_NAME });
  return n;
}

/** null stays null; anything else must be a uuid. */
function cleanRef(v, code) {
  if (v === null || v === '') return null;
  if (typeof v !== 'string' || !isUuid(v)) bad(code);
  return v.toLowerCase();
}

/** ISO 4217: three letters that the runtime knows as a currency. -> the code in capitals, or throws 400 bad_currency. */
export function cleanCurrency(v) {
  const c = typeof v === 'string' ? v.trim().toUpperCase() : '';
  if (!/^[A-Z]{3}$/.test(c)) bad('bad_currency');
  let known = null;
  try {
    known = Intl.supportedValuesOf('currency');
  } catch {} // an old runtime without the list: the three-letter shape is the check
  if (known && !known.includes(c)) bad('bad_currency');
  return c;
}

function cleanDayOfMonth(v) {
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^\d{1,2}$/.test(v.trim()) ? Number(v) : NaN;
  if (!Number.isInteger(n) || n < 1 || n > 31) bad('bad_day_of_month');
  return n;
}

/**
 * The request body of POST (partial = false) or PATCH (partial = true) -> the validated fields, with database
 * column names (plus `rateMicro` and `repeat`, which are not columns). Only the fields the caller sent are in
 * the answer for a PATCH.
 * `currentKind`: the stored kind, so a PATCH of the category alone is spelled like that kind's suggestions.
 */
export function validateEntry(body, { partial = false, currentKind = null } = {}) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) bad('invalid_json');
  for (const k of Object.keys(body)) if (!ENTRY_FIELDS.includes(k) || (partial && k === 'repeat')) bad('unknown_field', { field: k });
  const has = (k) => body[k] !== undefined;
  const out = {};
  if (has('kind') || !partial) {
    if (!KINDS.includes(body.kind)) bad('bad_kind');
    out.kind = body.kind;
  }
  if (has('amount') || !partial) out.amount = formatCents(parseAmount(body.amount));
  if (has('currency') && body.currency !== null) out.currency = cleanCurrency(body.currency);
  if (has('rate') && body.rate !== null) out.rateMicro = parseRate(body.rate);
  if (has('day') || !partial) {
    const day = parseDay(body.day);
    if (!day) bad('bad_day');
    out.day = day;
  }
  if (has('category') || !partial) out.category = cleanCategory(body.category, out.kind || currentKind);
  if (has('channelId')) out.channel_id = cleanRef(body.channelId, 'bad_channel_id');
  if (has('teamId')) out.team_id = cleanRef(body.teamId, 'bad_team_id');
  if (has('personId')) out.person_id = cleanRef(body.personId, 'bad_person_id');
  if (has('clientId')) out.client_id = cleanRef(body.clientId, 'bad_client_id');
  if (has('status')) {
    if (!STATUSES.includes(body.status)) bad('bad_status');
    out.status = body.status;
  }
  if (has('dueDate')) {
    if (body.dueDate === null || body.dueDate === '') out.due_date = null;
    else {
      const due = parseDay(body.dueDate);
      if (!due) bad('bad_due_date');
      out.due_date = due;
    }
  }
  if (has('note') || !partial) out.note = cleanNote(body.note);
  if (has('repeat') && body.repeat !== null && body.repeat !== false) {
    const r = body.repeat;
    if (r === true) out.repeat = {};
    else if (r && typeof r === 'object' && !Array.isArray(r)) {
      for (const k of Object.keys(r)) if (k !== 'dayOfMonth') bad('unknown_field', { field: `repeat.${k}` });
      out.repeat = r.dayOfMonth === undefined || r.dayOfMonth === null ? {} : { day_of_month: cleanDayOfMonth(r.dayOfMonth) };
    } else bad('bad_repeat');
  }
  return out;
}

/* ---------- settings ---------- */

const isCode = (c) => typeof c === 'string' && /^[A-Z]{3}$/.test(c);

/**
 * The workspace's money settings. A workspace that never chose has `currency: null`: the page asks first.
 * -> { currency, second, rate ("280" | null), ratePer ('second': 1 second = rate main; 'main': 1 main = rate second),
 *      rateAt, rateMicro (BigInt | null, not for the client) }
 */
export async function getSettings() {
  const row = await db.one('cv_settings', 'select=v&k=eq.finance');
  const v = row?.v && typeof row.v === 'object' ? row.v : {};
  const currency = isCode(v.currency) ? v.currency : null;
  let second = currency && isCode(v.second) && v.second !== currency ? v.second : null;
  let rateMicro = null;
  if (second) {
    try {
      rateMicro = parseRate(String(v.rate));
    } catch {
      second = null; // a second currency without a usable rate does not exist
    }
  }
  return {
    currency,
    second,
    rate: rateMicro ? formatRate(rateMicro) : null,
    ratePer: second ? (v.ratePer === 'main' ? 'main' : 'second') : null,
    rateAt: second && typeof v.rateAt === 'string' ? v.rateAt : null,
    rateMicro,
  };
}

/** The settings as the API shows them. */
export const presentSettings = (s) => ({ currency: s.currency, second: s.second, rate: s.rate, ratePer: s.ratePer, rateAt: s.rateAt, needsSetup: !s.currency });

/** The main currency, or null when the workspace has not chosen one. */
export async function getCurrency() {
  return (await getSettings()).currency;
}

const USES = (cur) => `currency=eq.${enc(cur)}`;
async function currencyInUse(cur) {
  const [a, b, c] = await Promise.all([db.count('cv_finance_entries', USES(cur)), db.count('cv_finance_repeats', USES(cur)), db.count('cv_finance_people', `pay_currency=eq.${enc(cur)}`)]);
  return a + b + c > 0;
}

/**
 * PUT /api/finance/settings: any of { currency, second, rate, ratePer }.
 *  - currency (main): free to choose while nothing is saved. Later it can be changed only while every entry is in
 *    the main currency: then it is a new label (amounts are not converted). With entries in the second currency
 *    it answers 409 currency_in_use, because their stored values would lose their meaning.
 *  - second: another currency, or null for none. Needs a rate. Cannot be changed or removed while entries,
 *    repeats or people use it (409 currency_in_use).
 *  - rate + ratePer: the ONE saved rate. It is used for entries saved from now on; older entries keep theirs.
 * -> { settings, before, changed: [...] }
 */
export async function saveSettings(body, { now = Date.now() } = {}) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) bad('invalid_json');
  for (const k of Object.keys(body)) if (!SETTINGS_FIELDS.includes(k)) bad('unknown_field', { field: k });
  if (!Object.keys(body).length) bad('nothing_to_change');
  const before = await getSettings();
  const next = { currency: before.currency, second: before.second, rateMicro: before.rateMicro, ratePer: before.ratePer || 'second', rateAt: before.rateAt };
  if (body.currency !== undefined) next.currency = cleanCurrency(body.currency);
  if (!next.currency) bad('currency_required');
  if (body.second !== undefined) next.second = body.second === null || body.second === '' ? null : cleanCurrency(body.second);
  if (body.ratePer !== undefined && body.ratePer !== null) {
    if (body.ratePer !== 'second' && body.ratePer !== 'main') bad('bad_rate_per');
    next.ratePer = body.ratePer;
  }
  if (body.rate !== undefined && body.rate !== null) next.rateMicro = parseRate(body.rate);
  if (next.second && next.second === next.currency) bad('same_currency');
  if (next.second && !next.rateMicro) bad('rate_required');
  if (!next.second) {
    next.rateMicro = null;
    next.ratePer = null;
  }

  const changed = [];
  if (next.currency !== before.currency) changed.push('currency');
  if (next.second !== before.second) changed.push('second');
  if ((next.rateMicro ?? null) !== (before.rateMicro ?? null) || (next.second && next.ratePer !== before.ratePer)) changed.push('rate');
  if (!changed.length) return { settings: presentSettings(before), before: presentSettings(before), changed };

  // the second currency is leaving or changing: nothing may still be written in it
  if (changed.includes('second') && before.second && (await currencyInUse(before.second))) throw new HttpError(409, 'currency_in_use', { currency: before.second });
  if (changed.includes('currency') && before.currency) {
    // only a workspace whose book is all in the main currency can give it another label
    if (before.second && !changed.includes('second') && (await currencyInUse(before.second))) throw new HttpError(409, 'currency_in_use', { currency: before.second });
  }
  if (changed.includes('rate')) next.rateAt = new Date(now).toISOString();
  const v = { currency: next.currency };
  if (next.second) Object.assign(v, { second: next.second, rate: formatRate(next.rateMicro), ratePer: next.ratePer, rateAt: next.rateAt || new Date(now).toISOString() });
  await db.insert('cv_settings', { k: 'finance', v }, { upsert: true, onConflict: 'k', returning: false });
  if (changed.includes('currency') && before.currency) {
    // the new label on everything that carried the old one (amounts stay as they are)
    const patch = { currency: next.currency };
    await db.update('cv_finance_entries', USES(before.currency), patch);
    await db.update('cv_finance_repeats', USES(before.currency), patch);
    await db.update('cv_finance_people', `pay_currency=eq.${enc(before.currency)}`, { pay_currency: next.currency });
  }
  return { settings: presentSettings(await getSettings()), before: presentSettings(before), changed };
}

/* ---------- workspace lookups (all scoped by lib/db.js) ---------- */

/** The channel, only when it is in the caller's workspace. Another workspace's channel is simply "not found". */
async function ownChannel(id) {
  const row = await db.one('cv_channels', `select=id,title,team_id&id=eq.${enc(id)}`);
  if (!row) bad('channel_not_found');
  return row;
}

async function ownTeam(id) {
  const row = await db.one('cv_teams', `select=id,name&id=eq.${enc(id)}`);
  if (!row) bad('team_not_found');
  return row;
}

async function ownPerson(id) {
  const row = await db.one('cv_finance_people', `select=*&id=eq.${enc(id)}`);
  if (!row) bad('person_not_found');
  return row;
}

async function ownClient(id) {
  const row = await db.one('cv_finance_clients', `select=*&id=eq.${enc(id)}`);
  if (!row) bad('client_not_found');
  return row;
}

async function names() {
  const [channels, teams, people, clients] = await Promise.all([
    db.selectAll('cv_channels', 'select=id,title'),
    db.selectAll('cv_teams', 'select=id,name'),
    db.selectAll('cv_finance_people', 'select=*&order=name.asc'),
    db.selectAll('cv_finance_clients', 'select=*&order=name.asc'),
  ]);
  return {
    channels: new Map(channels.map((c) => [c.id, c.title || ''])),
    teams: new Map(teams.map((t) => [t.id, t.name || ''])),
    people: new Map(people.map((p) => [p.id, p.name || ''])),
    clients: new Map(clients.map((c) => [c.id, c.name || ''])),
    peopleRows: people,
    clientRows: clients,
  };
}

/* An entry written before the second finance version (or a test row without the new columns) is paid, in the main currency, rate 1. */
const statusOf = (row) => (row.status === 'pending' ? 'pending' : 'paid');
const mainOf = (row) => (row.amount_main == null ? centsOf(row.amount) : centsOf(row.amount_main));
const dayOf = (row) => String(row.day).slice(0, 10);
const dueOf = (row) => (row.due_date ? String(row.due_date).slice(0, 10) : null);

const present = (row, n, { currency = null, today = currentDay() } = {}) => {
  const status = statusOf(row);
  const due = dueOf(row);
  return {
    id: row.id,
    kind: row.kind,
    amount: formatCents(centsOf(row.amount)),
    currency: row.currency || currency,
    rate: formatScaled(storedRate(row.rate ?? 1), STORED_DEC),
    amountMain: formatCents(mainOf(row)),
    status,
    dueDate: due,
    overdue: status === 'pending' && Boolean(due) && due < today,
    day: dayOf(row),
    category: row.category,
    channelId: row.channel_id || null,
    channelTitle: row.channel_id ? n.channels.get(row.channel_id) ?? null : null,
    teamId: row.team_id || null,
    teamName: row.team_id ? n.teams.get(row.team_id) ?? null : null,
    personId: row.person_id || null,
    personName: row.person_id ? n.people.get(row.person_id) ?? null : null,
    clientId: row.client_id || null,
    clientName: row.client_id ? n.clients.get(row.client_id) ?? null : null,
    repeatId: row.repeat_id || null,
    repeatMonth: row.repeat_month || null,
    note: row.note || '',
    createdBy: row.created_by_name || null,
    createdAt: row.created_at || null,
    updatedAt: row.updated_at || null,
    deletedAt: row.deleted_at || null,
  };
};

/** One entry for the answer of a write. */
async function presentOne(row, opts = {}) {
  const [n, s] = await Promise.all([names(), getSettings()]);
  return present(row, n, { currency: s.currency, ...opts });
}

const presentPerson = (p) => ({ id: p.id, name: p.name, role: p.role || '', pay: p.pay == null ? null : formatCents(centsOf(p.pay)), payCurrency: p.pay == null ? null : p.pay_currency || null, archived: Boolean(p.archived_at) });
const presentClient = (c) => ({ id: c.id, name: c.name, archived: Boolean(c.archived_at) });

/* ---------- limits ---------- */

const LIVE = 'deleted_at=is.null';

/** At most `financeEntries` live entries per workspace (lib/limits.js: default 20,000, the workspace's own
 *  cv_orgs.limits may say otherwise). Throws LimitError 409 { error: 'limit_reached', limit: 'financeEntries', max }. */
export async function assertRoom() {
  await assertBelow('financeEntries', await db.count('cv_finance_entries', LIVE));
}

/** A fixed cap of this module: 409 { error: 'limit_reached', limit, max }. */
async function assertFixed(limit, max, table, filter = '') {
  if ((await db.count(table, filter)) >= max) throw new LimitError('limit_reached', { status: 409, limit, max });
}

/* ---------- repeats: entries that add themselves every month ---------- */

const isUniqueViolation = (e) => e instanceof DbError && e.code === '23505';

/** The months a repeat still owes, oldest first, up to `month` (and not further back than REPEAT_CATCH_UP_MONTHS). */
function owedMonths(r, month) {
  let from = r.last_generated_month ? nextMonth(r.last_generated_month) : r.start_month;
  const floor = addMonths(month, -(REPEAT_CATCH_UP_MONTHS - 1));
  if (from < floor) from = floor;
  const out = [];
  for (let m = from; m <= month && out.length < REPEAT_CATCH_UP_MONTHS; m = nextMonth(m)) out.push(m);
  return out;
}

/**
 * Adds the entries the workspace's active repeats owe up to today: one per repeat and month, on the repeat's day
 * (an entry appears on its day, not before). Safe to call as often as wanted and from several requests at once:
 * the pair (repeat, month) is unique in the database, a second insert is refused and counted as "already there".
 * Called when the month page is opened and by the daily job (inside the workspace context).
 * -> { created, skipped: 'no_currency' | 'limit' | undefined }
 */
export async function generateRepeats({ now = Date.now(), settings = null } = {}) {
  const today = currentDay(now);
  const month = today.slice(0, 7);
  const repeats = await db.selectAll('cv_finance_repeats', 'select=*&active=eq.true');
  // what is due: (repeat, month) pairs whose day has come
  const due = [];
  for (const r of repeats) {
    for (const m of owedMonths(r, month)) {
      const day = repeatDay(m, r.day_of_month);
      if (day > today) break;
      due.push({ r, m, day });
    }
  }
  if (!due.length) return { created: 0 };
  const s = settings || (await getSettings());
  if (!s.currency) return { created: 0, skipped: 'no_currency' };
  // the pairs that exist already (also deleted ones: a deleted month stays deleted)
  const ids = [...new Set(due.map((d) => d.r.id))];
  const months = [...new Set(due.map((d) => d.m))];
  const have = new Set();
  for (let i = 0; i < ids.length; i += 50) {
    const rows = await db.selectAll('cv_finance_entries', `select=repeat_id,repeat_month&repeat_id=in.(${ids.slice(i, i + 50).map(enc).join(',')})&repeat_month=in.(${months.map(enc).join(',')})`);
    for (const x of rows) have.add(`${x.repeat_id} ${x.repeat_month}`);
  }
  let live = await db.count('cv_finance_entries', LIVE);
  let created = 0;
  let skipped;
  const done = new Map(); // repeat id -> the last month that is settled
  for (const { r, m, day } of due) {
    if (!have.has(`${r.id} ${m}`)) {
      let conv;
      try {
        conv = toMain(centsOf(r.amount), r.currency, s);
        if (conv.main > MAX_CENTS) throw new Error('too large');
        await assertBelow('financeEntries', live);
      } catch (e) {
        if (e instanceof LimitError) {
          skipped = 'limit';
          break; // the book is full: nothing more today, the months stay owed
        }
        continue; // a repeat in a currency the workspace no longer has: left alone
      }
      try {
        await db.insert('cv_finance_entries', {
          kind: r.kind,
          amount: formatCents(centsOf(r.amount)),
          currency: r.currency,
          rate: conv.rate,
          amount_main: formatCents(conv.main),
          status: r.pending ? 'pending' : 'paid',
          due_date: r.pending ? day : null,
          day,
          category: r.category,
          channel_id: r.channel_id || null,
          team_id: null,
          person_id: r.person_id || null,
          client_id: r.client_id || null,
          repeat_id: r.id,
          repeat_month: m,
          note: r.note || '',
          created_by: null,
          created_by_name: 'Repeats every month',
        });
        created += 1;
        live += 1;
      } catch (e) {
        if (!isUniqueViolation(e)) throw e; // another request added it at the same moment: fine
      }
    }
    done.set(r.id, m);
  }
  for (const [id, m] of done) await db.update('cv_finance_repeats', `id=eq.${enc(id)}`, { last_generated_month: m });
  return skipped ? { created, skipped } : { created };
}

const presentRepeat = (r, n, s, today) => {
  const month = today.slice(0, 7);
  let next = null;
  if (r.active) {
    const owed = owedMonths(r, month).find((m) => repeatDay(m, r.day_of_month) > today);
    next = repeatDay(owed || nextMonth(r.last_generated_month && r.last_generated_month > month ? r.last_generated_month : month), r.day_of_month);
  }
  let main = null;
  try {
    main = s.currency ? toMain(centsOf(r.amount), r.currency, s).main : null;
  } catch {}
  return {
    id: r.id,
    kind: r.kind,
    amount: formatCents(centsOf(r.amount)),
    currency: r.currency,
    amountMain: main == null ? null : formatCents(main),
    category: r.category,
    channelId: r.channel_id || null,
    channelTitle: r.channel_id ? n.channels.get(r.channel_id) ?? null : null,
    personId: r.person_id || null,
    personName: r.person_id ? n.people.get(r.person_id) ?? null : null,
    clientId: r.client_id || null,
    clientName: r.client_id ? n.clients.get(r.client_id) ?? null : null,
    note: r.note || '',
    dayOfMonth: Number(r.day_of_month),
    pending: Boolean(r.pending),
    active: Boolean(r.active),
    lastMonth: r.last_generated_month || null,
    nextDay: next,
    label: r.note || (r.person_id ? n.people.get(r.person_id) : null) || r.category,
    createdAt: r.created_at || null,
  };
};

/** The repeats block of the home screen and of GET /api/finance/repeats. */
function repeatsSummary(rows, n, s, today, fmt) {
  const list = rows.map((r) => presentRepeat(r, n, s, today)).sort((a, b) => Number(b.active) - Number(a.active) || a.dayOfMonth - b.dayOfMonth || a.label.localeCompare(b.label));
  const active = list.filter((r) => r.active);
  const sum = (kind) => active.filter((r) => r.kind === kind && r.amountMain != null).reduce((t, r) => t + centsOf(r.amountMain), 0);
  const next = active.filter((r) => r.nextDay).sort((a, b) => (a.nextDay < b.nextDay ? -1 : a.nextDay > b.nextDay ? 1 : 0))[0] || null;
  return {
    list,
    block: {
      count: list.length,
      active: active.length,
      monthlyOut: fmt(sum('expense')),
      monthlyIn: fmt(sum('income')),
      next: next ? { id: next.id, label: next.label, kind: next.kind, amount: next.amount, currency: next.currency, day: next.nextDay } : null,
    },
  };
}

function validateRepeat(body, { partial = false, currentKind = null } = {}) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) bad('invalid_json');
  for (const k of Object.keys(body)) if (!REPEAT_FIELDS.includes(k)) bad('unknown_field', { field: k });
  const has = (k) => body[k] !== undefined;
  const out = {};
  if (has('kind') || !partial) {
    if (!KINDS.includes(body.kind)) bad('bad_kind');
    out.kind = body.kind;
  }
  if (has('amount') || !partial) out.amount = formatCents(parseAmount(body.amount));
  if (has('currency') && body.currency !== null) out.currency = cleanCurrency(body.currency);
  if (has('category') || !partial) out.category = cleanCategory(body.category, out.kind || currentKind);
  if (has('channelId')) out.channel_id = cleanRef(body.channelId, 'bad_channel_id');
  if (has('personId')) out.person_id = cleanRef(body.personId, 'bad_person_id');
  if (has('clientId')) out.client_id = cleanRef(body.clientId, 'bad_client_id');
  if (has('note') || !partial) out.note = cleanNote(body.note);
  if (has('dayOfMonth') || !partial) out.day_of_month = cleanDayOfMonth(body.dayOfMonth);
  for (const k of ['pending', 'active']) {
    if (!has(k)) continue;
    if (typeof body[k] !== 'boolean') bad(`bad_${k}`);
    out[k] = body[k];
  }
  return out;
}

async function checkRefs(f) {
  let channel = null;
  if (f.channel_id) channel = await ownChannel(f.channel_id);
  if (f.team_id) await ownTeam(f.team_id);
  if (f.person_id) await ownPerson(f.person_id);
  if (f.client_id) await ownClient(f.client_id);
  return { channel };
}

/** The currency a new entry or repeat is in: the one sent, else the main one. It must be one of the workspace's two. */
function pickCurrency(sent, s) {
  if (!s.currency) throw new HttpError(409, 'currency_required');
  const c = sent || s.currency;
  if (c !== s.currency && c !== s.second) bad('currency_not_set', { currency: c });
  return c;
}

async function findRepeat(id) {
  const row = isUuid(id) ? await db.one('cv_finance_repeats', `select=*&id=eq.${enc(id)}`) : null;
  if (!row) throw new HttpError(404, 'not_found');
  return row;
}

/** GET /api/finance/repeats */
export async function listRepeats({ now = Date.now(), show = 'main' } = {}) {
  const [rows, n, s] = await Promise.all([db.selectAll('cv_finance_repeats', 'select=*'), names(), getSettings()]);
  const fmt = shower(s, show);
  const { list, block } = repeatsSummary(rows, n, s, currentDay(now), fmt.money);
  return { repeats: list, ...block, shown: fmt.currency };
}

/** POST /api/finance/repeats: a repeat of its own (no entry with it). It starts with the current month. */
export async function createRepeat(body, { key = null, now = Date.now() } = {}) {
  const f = validateRepeat(body);
  const s = await getSettings();
  const currency = pickCurrency(f.currency, s);
  if (f.person_id && f.kind === 'income') bad('person_only_money_out');
  await checkRefs(f);
  await assertFixed('financeRepeats', MAX_REPEATS, 'cv_finance_repeats');
  const [row] = await db.insert('cv_finance_repeats', {
    kind: f.kind,
    amount: f.amount,
    currency,
    category: f.category,
    channel_id: f.channel_id || null,
    client_id: f.client_id || null,
    person_id: f.person_id || null,
    note: f.note,
    day_of_month: f.day_of_month,
    pending: f.pending ?? Boolean(f.person_id),
    active: f.active ?? true,
    start_month: currentMonth(now),
    last_generated_month: null,
    created_by_name: key?.name ? String(key.name).slice(0, 120) : null,
  });
  return { repeat: presentRepeat(row, await names(), s, currentDay(now)), row };
}

/**
 * PATCH /api/finance/repeats/:id: changes count for the months that are not added yet; entries that exist stay
 * as they are. `active: false` pauses it, `active: true` starts it again with the current month (the paused
 * months are not added afterwards).
 */
export async function updateRepeat(id, body, { now = Date.now() } = {}) {
  const old = await findRepeat(id);
  const f = validateRepeat(body, { partial: true, currentKind: old.kind });
  if (!Object.keys(f).length) bad('nothing_to_change');
  const s = await getSettings();
  if (f.currency) pickCurrency(f.currency, s);
  if (f.kind && f.kind !== old.kind && f.category === undefined) f.category = cleanCategory(old.category, f.kind);
  const kind = f.kind || old.kind;
  const person = f.person_id === undefined ? old.person_id : f.person_id;
  if (person && kind === 'income') bad('person_only_money_out');
  await checkRefs(f);
  const same = (k) => (k === 'amount' ? centsOf(old.amount) === centsOf(f.amount) : k === 'day_of_month' ? Number(old[k]) === f[k] : (old[k] ?? null) === (f[k] ?? null));
  const changed = Object.keys(f).filter((k) => !same(k));
  if (!changed.length) return { repeat: presentRepeat(old, await names(), s, currentDay(now)), row: old, changed };
  const patch = Object.fromEntries(changed.map((k) => [k, f[k]]));
  if (patch.active === true) {
    // started again: the months it slept through are not owed
    const before = prevMonth(currentMonth(now));
    if (!old.last_generated_month || old.last_generated_month < before) patch.last_generated_month = before;
  }
  patch.updated_at = new Date(now).toISOString();
  const [row] = await db.update('cv_finance_repeats', `id=eq.${enc(old.id)}`, patch);
  if (!row) throw new HttpError(404, 'not_found');
  return { repeat: presentRepeat(row, await names(), s, currentDay(now)), row, changed };
}

/** DELETE /api/finance/repeats/:id: stops it for good. The entries it added stay (without the link). */
export async function deleteRepeat(id, { now = Date.now() } = {}) {
  const old = await findRepeat(id);
  const [n, s] = await Promise.all([names(), getSettings()]);
  await db.update('cv_finance_entries', `repeat_id=eq.${enc(old.id)}`, { repeat_id: null, repeat_month: null });
  await db.remove('cv_finance_repeats', `id=eq.${enc(old.id)}`);
  return { repeat: presentRepeat(old, n, s, currentDay(now)), row: old };
}

/* ---------- people and clients ---------- */

async function nameFree(table, name, exceptId = null) {
  const rows = await db.selectAll(table, 'select=id,name&archived_at=is.null');
  if (rows.some((r) => r.id !== exceptId && String(r.name).toLowerCase() === name.toLowerCase())) throw new HttpError(409, 'name_taken');
}

function validatePerson(body, { partial = false } = {}) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) bad('invalid_json');
  for (const k of Object.keys(body)) if (!['name', 'role', 'pay', 'payCurrency'].includes(k)) bad('unknown_field', { field: k });
  const out = {};
  if (body.name !== undefined || !partial) out.name = cleanName(body.name);
  if (body.role !== undefined) {
    if (body.role !== null && typeof body.role !== 'string') bad('bad_role');
    const r = oneLine(body.role || '');
    if (r.length > MAX_ROLE) bad('role_too_long', { max: MAX_ROLE });
    out.role = r;
  }
  if (body.pay !== undefined) out.pay = body.pay === null || body.pay === '' ? null : formatCents(parseAmount(body.pay));
  if (body.payCurrency !== undefined) out.pay_currency = body.payCurrency === null || body.payCurrency === '' ? null : cleanCurrency(body.payCurrency);
  return out;
}

/** POST /api/finance/people */
export async function createPerson(body) {
  const f = validatePerson(body);
  const s = await getSettings();
  if (f.pay != null) f.pay_currency = pickCurrency(f.pay_currency, s);
  else f.pay_currency = null;
  await assertFixed('financePeople', MAX_PEOPLE, 'cv_finance_people', 'archived_at=is.null');
  await nameFree('cv_finance_people', f.name);
  const [row] = await db.insert('cv_finance_people', { name: f.name, role: f.role || '', pay: f.pay ?? null, pay_currency: f.pay_currency });
  return { person: presentPerson(row), row };
}

async function findRow(table, id) {
  const row = isUuid(id) ? await db.one(table, `select=*&id=eq.${enc(id)}`) : null;
  if (!row) throw new HttpError(404, 'not_found');
  return row;
}

/** PATCH /api/finance/people/:id */
export async function updatePerson(id, body) {
  const old = await findRow('cv_finance_people', id);
  const f = validatePerson(body, { partial: true });
  if (!Object.keys(f).length) bad('nothing_to_change');
  const s = await getSettings();
  const pay = f.pay === undefined ? old.pay : f.pay;
  if (pay == null) {
    if (old.pay_currency || f.pay_currency) f.pay_currency = null;
  } else if (f.pay_currency !== undefined || f.pay !== undefined) f.pay_currency = pickCurrency(f.pay_currency || old.pay_currency, s);
  if (f.name !== undefined && f.name.toLowerCase() !== String(old.name).toLowerCase()) await nameFree('cv_finance_people', f.name, old.id);
  const same = (k) => (k === 'pay' ? (old.pay == null ? null : centsOf(old.pay)) === (f.pay == null ? null : centsOf(f.pay)) : (old[k] ?? null) === (f[k] ?? null));
  const changed = Object.keys(f).filter((k) => !same(k));
  if (!changed.length) return { person: presentPerson(old), row: old, changed };
  const [row] = await db.update('cv_finance_people', `id=eq.${enc(old.id)}`, { ...Object.fromEntries(changed.map((k) => [k, f[k]])), updated_at: new Date().toISOString() });
  if (!row) throw new HttpError(404, 'not_found');
  return { person: presentPerson(row), row, changed };
}

/** DELETE: a person or client that entries or repeats point at is only hidden (the old entries keep the name);
 *  one that nothing points at is removed. -> { removed: 'deleted' | 'archived' } */
async function removeRef(table, col, id) {
  const old = await findRow(table, id);
  const [a, b] = await Promise.all([db.count('cv_finance_entries', `${col}=eq.${enc(old.id)}`), db.count('cv_finance_repeats', `${col}=eq.${enc(old.id)}`)]);
  if (a + b === 0) {
    await db.remove(table, `id=eq.${enc(old.id)}`);
    return { row: old, removed: 'deleted' };
  }
  if (old.archived_at) throw new HttpError(409, 'already_removed');
  // its repeats stop with it
  await db.update('cv_finance_repeats', `${col}=eq.${enc(old.id)}`, { active: false });
  const [row] = await db.update(table, `id=eq.${enc(old.id)}`, { archived_at: new Date().toISOString() });
  return { row: row || old, removed: 'archived' };
}

export async function deletePerson(id) {
  const { row, removed } = await removeRef('cv_finance_people', 'person_id', id);
  return { person: presentPerson(row), row, removed };
}

function validateClient(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) bad('invalid_json');
  for (const k of Object.keys(body)) if (k !== 'name') bad('unknown_field', { field: k });
  return { name: cleanName(body.name) };
}

/** POST /api/finance/clients */
export async function createClient(body) {
  const f = validateClient(body);
  await assertFixed('financeClients', MAX_CLIENTS, 'cv_finance_clients', 'archived_at=is.null');
  await nameFree('cv_finance_clients', f.name);
  const [row] = await db.insert('cv_finance_clients', { name: f.name });
  return { client: presentClient(row), row };
}

/** PATCH /api/finance/clients/:id */
export async function updateClient(id, body) {
  const old = await findRow('cv_finance_clients', id);
  const f = validateClient(body);
  if (f.name === old.name) return { client: presentClient(old), row: old, changed: [] };
  if (f.name.toLowerCase() !== String(old.name).toLowerCase()) await nameFree('cv_finance_clients', f.name, old.id);
  const [row] = await db.update('cv_finance_clients', `id=eq.${enc(old.id)}`, { name: f.name, updated_at: new Date().toISOString() });
  if (!row) throw new HttpError(404, 'not_found');
  return { client: presentClient(row), row, changed: ['name'] };
}

export async function deleteClient(id) {
  const { row, removed } = await removeRef('cv_finance_clients', 'client_id', id);
  return { client: presentClient(row), row, removed };
}

/* ---------- sums ---------- */

/** How money values are shown: in the main currency, or (show = 'second') divided by today's saved rate. */
function shower(s, show) {
  const second = show === 'second' && s.second && s.rateMicro;
  const conv = second ? (c) => toSecond(c, s) : (c) => c;
  return { currency: second ? s.second : s.currency, conv, money: (c) => formatCents(conv(c)), second: Boolean(second) };
}

const zero = () => ({ income: 0, expense: 0 });
const add = (t, row) => {
  if (row.kind === 'income') t.income += mainOf(row);
  else if (row.kind === 'expense') t.expense += mainOf(row);
};

function groupBy(rows, keyOf) {
  const m = new Map();
  for (const r of rows) {
    const k = keyOf(r);
    let t = m.get(k);
    if (!t) m.set(k, (t = zero()));
    add(t, r);
  }
  return m;
}

/** Largest net first, the "none" group last. */
const byNet = (a, b) => (a[0] === null) - (b[0] === null) || b[1].income - b[1].expense - (a[1].income - a[1].expense);

const inDays = (start, end) => `day=gte.${enc(start)}&day=lt.${enc(end)}`;

/** Rows for the two "where it came from / went" blocks: largest first, `pct` = share of the largest row. */
function shares(map, fmt) {
  const rows = [...map.values()].filter((r) => r.cents > 0).sort((a, b) => b.cents - a.cents || String(a.label).localeCompare(String(b.label)));
  const top = rows.length ? rows[0].cents : 0;
  return rows.map((r) => ({ type: r.type, id: r.id, label: r.label, total: fmt(r.cents), pct: top ? Math.max(1, Math.round((100 * r.cents) / top)) : 0, count: r.count }));
}
function bump(map, key, base, cents) {
  let r = map.get(key);
  if (!r) map.set(key, (r = { ...base, cents: 0, count: 0 }));
  r.cents += cents;
  r.count += 1;
}

/** "To receive" / "To pay": every open entry of the workspace, whatever its month. */
function pendingBlock(rows, kind, n, s, today, fmt) {
  const list = rows
    .filter((r) => r.kind === kind)
    .sort((a, b) => {
      const [x, y] = [dueOf(a) || '9999', dueOf(b) || '9999'];
      return x < y ? -1 : x > y ? 1 : dayOf(a) < dayOf(b) ? -1 : 1;
    });
  return {
    total: fmt(list.reduce((t, r) => t + mainOf(r), 0)),
    count: list.length,
    overdue: list.filter((r) => dueOf(r) && dueOf(r) < today).length,
    items: list.slice(0, 5).map((r) => present(r, n, { currency: s.currency, today })),
  };
}

/** The last things that were added, one per "what and for whom": the page offers them as "add again". */
function recentOf(rows, n) {
  const seen = new Set();
  const out = [];
  for (const r of rows) {
    const k = [r.kind, r.category, r.person_id || '', r.channel_id || '', r.client_id || '', r.note || ''].join('\n');
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({
      kind: r.kind,
      amount: formatCents(centsOf(r.amount)),
      currency: r.currency || null,
      category: r.category,
      channelId: r.channel_id || null,
      channelTitle: r.channel_id ? n.channels.get(r.channel_id) ?? null : null,
      personId: r.person_id || null,
      personName: r.person_id ? n.people.get(r.person_id) ?? null : null,
      clientId: r.client_id || null,
      clientName: r.client_id ? n.clients.get(r.client_id) ?? null : null,
      note: r.note || '',
      repeats: Boolean(r.repeat_id),
    });
    if (out.length >= 6) break;
  }
  return out;
}

/**
 * GET /api/finance?month=YYYY-MM[&show=second][&deleted=1]: the home screen. Adds the entries that repeats owe
 * first (generateRepeats), so opening the month is what makes them appear.
 */
export async function monthSummary(month, { withDeleted = false, show = 'main', now = Date.now() } = {}) {
  const range = monthRange(month);
  if (!range) bad('bad_month');
  const today = currentDay(now);
  const s = await getSettings();
  const generated = await generateRepeats({ now, settings: s });
  const prevRange = monthRange(range.prev);
  const [rows, prevRows, pendingRows, repeatRows, latest, liveCount, n, channelRows, deleted] = await Promise.all([
    db.selectAll('cv_finance_entries', `select=*&${LIVE}&${inDays(range.start, range.end)}&order=day.desc,created_at.desc`),
    prevRange ? db.selectAll('cv_finance_entries', `select=kind,amount,amount_main,status&${LIVE}&${inDays(prevRange.start, prevRange.end)}`) : [],
    db.selectAll('cv_finance_entries', `select=*&${LIVE}&status=eq.pending`),
    db.selectAll('cv_finance_repeats', 'select=*'),
    db.select('cv_finance_entries', `select=*&${LIVE}&order=created_at.desc&limit=40`),
    db.count('cv_finance_entries', LIVE),
    names(),
    db.selectAll('cv_channels', 'select=id,title&order=title.asc'),
    withDeleted
      ? db.select('cv_finance_entries', `select=*&deleted_at=not.is.null&${inDays(range.start, range.end)}&order=deleted_at.desc&limit=${MAX_DELETED_LIST}`)
      : null,
  ]);
  const fmt = shower(s, show);
  const money = (t) => ({ income: fmt.money(t.income), expense: fmt.money(t.expense), net: fmt.money(t.income - t.expense) });
  const opts = { currency: s.currency, today };
  const paid = rows.filter((r) => statusOf(r) === 'paid'); // only money that really moved is in a total
  const totals = zero();
  for (const r of paid) add(totals, r);
  const prev = zero();
  for (const r of prevRows) if (statusOf(r) === 'paid') add(prev, r);
  const net = totals.income - totals.expense;
  const prevNet = prev.income - prev.expense;
  const change = prevNet === 0 ? null : { pct: Math.round((100 * (net - prevNet)) / Math.abs(prevNet)), dir: net > prevNet ? 'up' : net < prevNet ? 'down' : 'same' };

  const cats = new Map(); // kind + category -> { kind, category, cents, count }
  const came = new Map();
  const went = new Map();
  const people = new Map();
  for (const r of paid) {
    const cents = mainOf(r);
    const k = `${r.kind}\n${r.category}`;
    let c = cats.get(k);
    if (!c) cats.set(k, (c = { kind: r.kind, category: r.category, cents: 0, count: 0 }));
    c.cents += cents;
    c.count += 1;
    if (r.kind === 'income') {
      if (r.channel_id) bump(came, `ch ${r.channel_id}`, { type: 'channel', id: r.channel_id, label: n.channels.get(r.channel_id) ?? null }, cents);
      else if (r.client_id) bump(came, `cl ${r.client_id}`, { type: 'client', id: r.client_id, label: n.clients.get(r.client_id) ?? null }, cents);
      else bump(came, `ca ${r.category}`, { type: 'category', id: null, label: r.category }, cents);
    } else if (r.person_id) {
      bump(went, 'team', { type: 'team', id: null, label: null }, cents);
      bump(people, r.person_id, { type: 'person', id: r.person_id, label: n.people.get(r.person_id) ?? null }, cents);
    } else bump(went, `ca ${r.category}`, { type: 'category', id: null, label: r.category }, cents);
  }
  const { block: repeats } = repeatsSummary(repeatRows, n, s, today, fmt.money);
  const other = s.second && s.rateMicro ? (fmt.second ? { currency: s.currency, net: formatCents(net) } : { currency: s.second, net: formatCents(toSecond(net, s)) }) : null;

  const out = {
    month: range.month,
    today,
    currency: s.currency,
    shown: fmt.currency,
    settings: presentSettings(s),
    isEmpty: liveCount === 0 && repeatRows.length === 0,
    totals: money(totals),
    prev: { month: range.prev, ...money(prev) },
    change,
    other,
    cameFrom: shares(came, fmt.money),
    wentTo: shares(went, fmt.money),
    byChannel: [...groupBy(paid, (r) => r.channel_id || null)].sort(byNet).map(([id, t]) => ({ channelId: id, title: id ? n.channels.get(id) ?? null : null, ...money(t) })),
    byClient: [...groupBy(paid.filter((r) => r.client_id), (r) => r.client_id)].sort(byNet).map(([id, t]) => ({ clientId: id, name: n.clients.get(id) ?? null, ...money(t) })),
    byTeam: [...groupBy(paid, (r) => r.team_id || null)].sort(byNet).map(([id, t]) => ({ teamId: id, name: id ? n.teams.get(id) ?? null : null, ...money(t) })),
    byPerson: shares(people, fmt.money).map((p) => ({ personId: p.id, name: p.label, total: p.total, count: p.count })),
    byCategory: [...cats.values()]
      .sort((a, b) => (a.kind === b.kind ? b.cents - a.cents : a.kind === 'income' ? -1 : 1))
      .map((c) => ({ kind: c.kind, category: c.category, total: fmt.money(c.cents), count: c.count })),
    pending: {
      receive: pendingBlock(pendingRows, 'income', n, s, today, fmt.money),
      pay: pendingBlock(pendingRows, 'expense', n, s, today, fmt.money),
    },
    repeats,
    repeatsAdded: generated.created,
    entries: rows.slice(0, MAX_LIST).map((r) => present(r, n, opts)),
    entryCount: rows.length,
    truncated: rows.length > MAX_LIST,
    recent: recentOf(latest, n),
    categories: CATEGORY_SUGGESTIONS,
    channels: channelRows.map((c) => ({ id: c.id, title: c.title || '' })),
    people: n.peopleRows.filter((p) => !p.archived_at).map(presentPerson),
    clients: n.clientRows.filter((c) => !c.archived_at).map(presentClient),
  };
  if (deleted) out.deleted = deleted.map((r) => present(r, n, opts));
  return out;
}

/** GET /api/finance/year?year=YYYY[&show=second]: twelve monthly totals (paid entries). */
export async function yearSummary(yearText, { show = 'main' } = {}) {
  const y = /^\d{4}$/.test(String(yearText || '')) ? Number(yearText) : NaN;
  if (!(y >= MIN_YEAR && y <= MAX_YEAR)) bad('bad_year');
  const [s, rows] = await Promise.all([
    getSettings(),
    db.selectAll('cv_finance_entries', `select=kind,amount,amount_main,status,day&${LIVE}&${inDays(`${y}-01-01`, `${y + 1}-01-01`)}`),
  ]);
  const fmt = shower(s, show);
  const money = (t) => ({ income: fmt.money(t.income), expense: fmt.money(t.expense), net: fmt.money(t.income - t.expense) });
  const months = Array.from({ length: 12 }, zero);
  const totals = zero();
  for (const r of rows) {
    const mo = Number(String(r.day).slice(5, 7));
    if (!(mo >= 1 && mo <= 12) || !String(r.day).startsWith(`${y}-`) || statusOf(r) !== 'paid') continue;
    add(months[mo - 1], r);
    add(totals, r);
  }
  return { year: y, currency: s.currency, shown: fmt.currency, settings: presentSettings(s), months: months.map((t, i) => ({ month: `${y}-${pad2(i + 1)}`, ...money(t) })), totals: money(totals) };
}

/**
 * GET /api/finance/entries: the "See all" list, newest day first, in pages.
 * Query: month=YYYY-MM | from= & to= (days, both included) | nothing (all time); type=in|out|team|pending;
 * status=paid|pending; channelId, clientId, personId (a uuid) or target=agency (no channel and no client);
 * q (text in the note or the category); page (1...), limit (1..200, default 50).
 */
export async function listEntries(query, { now = Date.now() } = {}) {
  const get = (k) => {
    const v = query?.get ? query.get(k) : query?.[k];
    return v == null ? '' : String(v).trim();
  };
  const f = [LIVE];
  if (get('month')) {
    const range = monthRange(get('month'));
    if (!range) bad('bad_month');
    f.push(inDays(range.start, range.end));
  } else {
    if (get('from')) {
      const from = parseDay(get('from'));
      if (!from) bad('bad_from');
      f.push(`day=gte.${enc(from)}`);
    }
    if (get('to')) {
      const to = parseDay(get('to'));
      if (!to) bad('bad_to');
      if (get('from') && get('from') > to) bad('bad_range');
      f.push(`day=lt.${enc(new Date(Date.parse(`${to}T00:00:00Z`) + 86400000).toISOString().slice(0, 10))}`);
    }
  }
  const type = get('type');
  if (type === 'in') f.push('kind=eq.income');
  else if (type === 'out') f.push('kind=eq.expense', 'person_id=is.null');
  else if (type === 'team') f.push('person_id=not.is.null');
  else if (type === 'pending') f.push('status=eq.pending');
  else if (type && type !== 'all') bad('bad_type');
  const status = get('status');
  if (status) {
    if (!STATUSES.includes(status)) bad('bad_status');
    if (status === 'pending') f.push('status=eq.pending');
    else f.push('status=neq.pending');
  }
  for (const [param, col, code] of [['channelId', 'channel_id', 'bad_channel_id'], ['clientId', 'client_id', 'bad_client_id'], ['personId', 'person_id', 'bad_person_id']]) {
    const v = get(param);
    if (!v) continue;
    if (!isUuid(v)) bad(code);
    f.push(`${col}=eq.${enc(v.toLowerCase())}`);
  }
  const target = get('target');
  if (target === 'agency') f.push('channel_id=is.null', 'client_id=is.null');
  else if (target) bad('bad_target');
  const q = get('q').slice(0, 80);
  if (q) {
    const v = ilikeValue(q);
    f.push(`or=${enc(`(note.ilike.${v},category.ilike.${v})`)}`);
  }
  const num = (k, def, max) => {
    const v = get(k);
    if (!v) return def;
    if (!/^\d{1,6}$/.test(v) || Number(v) < 1) bad(`bad_${k}`);
    return Math.min(max, Number(v));
  };
  const limit = num('limit', PAGE_DEFAULT, PAGE_MAX);
  const page = num('page', 1, 100000);
  const filter = f.join('&');
  const [total, rows, n, s] = await Promise.all([
    db.count('cv_finance_entries', filter),
    db.select('cv_finance_entries', `select=*&${filter}&order=day.desc,created_at.desc&limit=${limit}${page > 1 ? `&offset=${(page - 1) * limit}` : ''}`),
    names(),
    getSettings(),
  ]);
  const opts = { currency: s.currency, today: currentDay(now) };
  return { entries: rows.map((r) => present(r, n, opts)), total, page, pages: Math.max(1, Math.ceil(total / limit)), limit, currency: s.currency, settings: presentSettings(s) };
}

/* ---------- writes ---------- */

const who = (key) => (key?.name ? String(key.name).slice(0, 120) : null);

/**
 * POST /api/finance/entries. `key` = ctx.key. With `repeat` the entry is the first month of a new repeat.
 * -> { entry, row, channel, repeat (the new repeat's row or null) }
 */
export async function createEntry(body, { key, now = Date.now() } = {}) {
  const f = validateEntry(body);
  const s = await getSettings();
  const currency = pickCurrency(f.currency, s);
  const conv = toMain(centsOf(f.amount), currency, s, f.rateMicro);
  if (conv.main > MAX_CENTS) bad('amount_too_large', { max: formatCents(MAX_CENTS) });
  if (f.person_id && f.kind === 'income') bad('person_only_money_out');
  const { channel } = await checkRefs(f);
  // A channel's money belongs to its team unless the caller says otherwise (teamId: null = no team).
  if (f.team_id === undefined) f.team_id = channel?.team_id || null;
  const status = f.status || 'paid';
  await assertRoom();
  const month = f.day.slice(0, 7);
  let repeat = null;
  if (f.repeat) {
    await assertFixed('financeRepeats', MAX_REPEATS, 'cv_finance_repeats');
    [repeat] = await db.insert('cv_finance_repeats', {
      kind: f.kind,
      amount: f.amount,
      currency,
      category: f.category,
      channel_id: f.channel_id || null,
      client_id: f.client_id || null,
      person_id: f.person_id || null,
      note: f.note,
      day_of_month: f.repeat.day_of_month || Number(f.day.slice(8, 10)),
      pending: status === 'pending',
      active: true,
      start_month: month,
      last_generated_month: month, // this entry IS that month
      created_by_name: who(key),
    });
  }
  let row;
  try {
    [row] = await db.insert('cv_finance_entries', {
      kind: f.kind,
      amount: f.amount,
      currency,
      rate: conv.rate,
      amount_main: formatCents(conv.main),
      status,
      due_date: status === 'pending' ? f.due_date || null : null,
      day: f.day,
      category: f.category,
      channel_id: f.channel_id || null,
      team_id: f.team_id || null,
      person_id: f.person_id || null,
      client_id: f.client_id || null,
      repeat_id: repeat ? repeat.id : null,
      repeat_month: repeat ? month : null,
      note: f.note,
      created_by: key?.id || null,
      created_by_name: who(key),
    });
  } catch (e) {
    if (repeat) await db.remove('cv_finance_repeats', `id=eq.${enc(repeat.id)}`).catch(() => {}); // no repeat without its first entry
    throw e;
  }
  return { entry: await presentOne(row, { today: currentDay(now) }), row, channel, repeat };
}

async function findEntry(id) {
  const row = isUuid(id) ? await db.one('cv_finance_entries', `select=*&id=eq.${enc(id)}`) : null;
  if (!row) throw new HttpError(404, 'not_found'); // also another workspace's entry: it does not exist here
  return row;
}

/** Database column -> the API's field name (the `changed` list and the activity detail). */
const API_NAME = { channel_id: 'channelId', team_id: 'teamId', person_id: 'personId', client_id: 'clientId', due_date: 'dueDate', day_of_month: 'dayOfMonth', pay_currency: 'payCurrency' };
export const fieldName = (col) => API_NAME[col] || col;

/**
 * PATCH /api/finance/entries/:id -> { entry, row, changed: ['amount', ...] (column names) }.
 * An entry that a repeat added is edited alone: the repeat and its other months stay as they are.
 * A new amount keeps the entry's own rate; a new currency (or a `rate`) takes the saved rate (or that rate).
 */
export async function updateEntry(id, body, { now = Date.now() } = {}) {
  const old = await findEntry(id);
  if (old.deleted_at) throw new HttpError(409, 'entry_deleted');
  const f = validateEntry(body, { partial: true, currentKind: old.kind });
  if (!Object.keys(f).length) bad('nothing_to_change');
  // The kind changed and the category did not: respell the stored category for the new kind's suggestions.
  if (f.kind && f.kind !== old.kind && f.category === undefined) f.category = cleanCategory(old.category, f.kind);
  const kind = f.kind || old.kind;
  const person = f.person_id === undefined ? old.person_id : f.person_id;
  if (person && kind === 'income') bad('person_only_money_out');
  await checkRefs(f);
  const s = await getSettings();
  const oldCurrency = old.currency || s.currency;
  const rateMicro = f.rateMicro;
  delete f.rateMicro;
  if (f.currency) pickCurrency(f.currency, s);
  const same = (k) => (k === 'amount' ? centsOf(old.amount) === centsOf(f.amount) : k === 'day' ? dayOf(old) === f.day : k === 'due_date' ? dueOf(old) === f.due_date : k === 'currency' ? oldCurrency === f.currency : k === 'status' ? statusOf(old) === f.status : (old[k] ?? null) === (f[k] ?? null));
  const changed = Object.keys(f).filter((k) => !same(k));
  const patch = Object.fromEntries(changed.map((k) => [k, f[k]]));
  // the value in the main currency follows the amount, the currency and a rate typed for this entry
  const currency = f.currency || oldCurrency;
  const cents = centsOf(f.amount ?? old.amount);
  if (changed.includes('currency') || rateMicro) {
    const conv = toMain(cents, currency, s, rateMicro);
    if (storedRate(conv.rate) !== storedRate(old.rate ?? 1)) {
      patch.rate = conv.rate;
      if (!changed.includes('currency')) changed.push('rate');
    }
    patch.amount_main = formatCents(conv.main);
  } else if (changed.includes('amount')) patch.amount_main = formatCents(currency === s.currency ? cents : mainAtStoredRate(cents, old.rate ?? 1));
  if (patch.amount_main !== undefined && centsOf(patch.amount_main) > MAX_CENTS) bad('amount_too_large', { max: formatCents(MAX_CENTS) });
  if (!changed.length) return { entry: await presentOne(old, { today: currentDay(now) }), row: old, changed };
  patch.updated_at = new Date(now).toISOString();
  const [row] = await db.update('cv_finance_entries', `id=eq.${enc(old.id)}&${LIVE}`, patch);
  if (!row) throw new HttpError(409, 'entry_deleted'); // deleted between the read and the write
  return { entry: await presentOne(row, { today: currentDay(now) }), row, changed };
}

/** POST /api/finance/entries/:id/paid { day? }: "not paid yet" becomes paid, on `day` (today when left out). */
export async function markPaid(id, body = {}, { now = Date.now() } = {}) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) bad('invalid_json');
  for (const k of Object.keys(body)) if (k !== 'day') bad('unknown_field', { field: k });
  const old = await findEntry(id);
  if (old.deleted_at) throw new HttpError(409, 'entry_deleted');
  if (statusOf(old) !== 'pending') throw new HttpError(409, 'already_paid');
  let day = currentDay(now);
  if (body.day !== undefined && body.day !== null) {
    day = parseDay(body.day);
    if (!day) bad('bad_day');
  }
  const [row] = await db.update('cv_finance_entries', `id=eq.${enc(old.id)}&${LIVE}&status=eq.pending`, { status: 'paid', day, updated_at: new Date(now).toISOString() });
  if (!row) throw new HttpError(409, 'already_paid'); // somebody else was faster
  return { entry: await presentOne(row, { today: currentDay(now) }), row };
}

/** DELETE /api/finance/entries/:id (soft). An entry of a repeat is deleted alone and does not come back. */
export async function deleteEntry(id, { key }) {
  const old = await findEntry(id);
  if (old.deleted_at) throw new HttpError(409, 'already_deleted');
  const [row] = await db.update('cv_finance_entries', `id=eq.${enc(old.id)}&${LIVE}`, {
    deleted_at: new Date().toISOString(),
    deleted_by_name: who(key),
  });
  if (!row) throw new HttpError(409, 'already_deleted');
  return { entry: await presentOne(row), row };
}

/** POST /api/finance/entries/:id/restore */
export async function restoreEntry(id) {
  const old = await findEntry(id);
  if (!old.deleted_at) throw new HttpError(409, 'not_deleted');
  await assertRoom(); // a restored entry is a live entry again
  const [row] = await db.update('cv_finance_entries', `id=eq.${enc(old.id)}&deleted_at=not.is.null`, { deleted_at: null, deleted_by_name: null, updated_at: new Date().toISOString() });
  if (!row) throw new HttpError(409, 'not_deleted');
  return { entry: await presentOne(row), row };
}

/* ---------- CSV export ---------- */

/**
 * One CSV cell. A cell that a spreadsheet would run as a formula (it starts with = + - @, a tab or a carriage
 * return) gets a leading single quote; every cell is wrapped in double quotes with inner quotes doubled.
 */
export function csvCell(v) {
  let s = v == null ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
}

export const CSV_HEADER = ['Day', 'Kind', 'Category', 'Amount', 'Currency', 'Rate', 'Amount in main currency', 'Main currency', 'Status', 'Due', 'Channel', 'Client', 'Person', 'Team', 'Repeats', 'Note', 'Added by', 'Created at', 'Id'];

/** rows (database rows) -> the CSV text: UTF-8 BOM (Excel), CRLF lines. Amounts are plain decimals ("1250.00"). */
export function toCsv(rows, { currency, channels, teams, people = new Map(), clients = new Map() }) {
  const lines = [CSV_HEADER.map(csvCell).join(',')];
  for (const r of rows) {
    lines.push(
      [
        dayOf(r),
        r.kind,
        r.category,
        formatCents(centsOf(r.amount)),
        r.currency || currency || '',
        formatScaled(storedRate(r.rate ?? 1), STORED_DEC),
        formatCents(mainOf(r)),
        currency || '',
        statusOf(r) === 'pending' ? 'not paid yet' : 'paid',
        dueOf(r) || '',
        r.channel_id ? channels.get(r.channel_id) ?? '' : '',
        r.client_id ? clients.get(r.client_id) ?? '' : '',
        r.person_id ? people.get(r.person_id) ?? '' : '',
        r.team_id ? teams.get(r.team_id) ?? '' : '',
        r.repeat_id ? 'every month' : '',
        r.note || '',
        r.created_by_name || '',
        r.created_at || '',
        r.id,
      ]
        .map(csvCell)
        .join(','),
    );
  }
  return `﻿${lines.join('\r\n')}\r\n`;
}

/** GET /api/finance/export?from=YYYY-MM-DD&to=YYYY-MM-DD (both days included) -> { csv, count, from, to } */
export async function exportCsv(fromText, toText) {
  const from = parseDay(fromText);
  const to = parseDay(toText);
  if (!from) bad('bad_from');
  if (!to) bad('bad_to');
  if (from > to) bad('bad_range');
  const after = new Date(Date.parse(`${to}T00:00:00Z`) + 86400000).toISOString().slice(0, 10); // the day after `to`
  const [s, rows, n] = await Promise.all([
    getSettings(),
    db.selectAll('cv_finance_entries', `select=*&${LIVE}&${inDays(from, after)}&order=day.asc,created_at.asc`),
    names(),
  ]);
  return { csv: toCsv(rows, { currency: s.currency, ...n }), count: rows.length, from, to };
}
