// Routes: per-workspace money pages (Finances).
// Contract: SECURITY.md section 5 ("Extension API"). Return true when the request was answered, else false.
//
// Every route here is admin only and runs inside the workspace context the handler set (runAsOrg(ctx.key.org_id)):
// nothing reads a workspace from the request, lib/db.js pins every call. Activity rows never carry an amount.
import { HttpError } from '../http-error.js';
import { SECURITY_HEADERS } from '../headers.js';
import {
  monthSummary,
  yearSummary,
  listEntries,
  createEntry,
  updateEntry,
  markPaid,
  deleteEntry,
  restoreEntry,
  exportCsv,
  saveSettings,
  currentMonth,
  fieldName,
  listRepeats,
  createRepeat,
  updateRepeat,
  deleteRepeat,
  createPerson,
  updatePerson,
  deletePerson,
  createClient,
  updateClient,
  deleteClient,
} from '../finance.js';

const BODY_MAX = 4096;

/** The activity row's channel / team columns for an entry (no amount anywhere). */
const where = (entry) => ({
  channel: entry.channelId ? { id: entry.channelId, title: entry.channelTitle || null } : null,
  team_id: entry.teamId || null,
});
const what = (entry) => `${entry.kind} · ${entry.category} · ${entry.day}`;
const whatRepeat = (r) => `${r.kind} · ${r.category} · day ${r.dayOfMonth} of every month`;
const names = (cols) => cols.map(fieldName).join(', ');
const show = (ctx) => (ctx.query.get('show') === 'second' ? 'second' : 'main');

/** Before authentication: Finances has no public route. */
export async function publicRoute(_ctx) {
  return false;
}

/** After authentication, inside the workspace context (runAsOrg(ctx.key.org_id)). */
export async function route(ctx) {
  const p = ctx?.parts;
  if (!Array.isArray(p) || p[0] !== 'finance') return false;
  if (!ctx.isAdmin) throw new HttpError(403, 'admin_only'); // team keys never see money, whatever the path
  const m = ctx.method;
  const json = () => ctx.readJson(BODY_MAX);

  if (p.length === 1 && m === 'GET') {
    const month = ctx.query.get('month') || currentMonth();
    const out = await monthSummary(month, { withDeleted: ctx.query.get('deleted') === '1', show: show(ctx) });
    if (out.repeatsAdded) await ctx.log('finance_repeats_run', `${out.repeatsAdded} ${out.repeatsAdded === 1 ? 'entry' : 'entries'} added by repeats`);
    return ctx.send(200, out);
  }

  if (p.length === 2 && p[1] === 'year' && m === 'GET') {
    return ctx.send(200, await yearSummary(ctx.query.get('year') || String(new Date().getUTCFullYear()), { show: show(ctx) }));
  }

  /* ---- entries ---- */
  if (p.length === 2 && p[1] === 'entries' && m === 'GET') return ctx.send(200, await listEntries(ctx.query));

  if (p.length === 2 && p[1] === 'entries' && m === 'POST') {
    const { entry, repeat } = await createEntry(await json(), { key: ctx.key });
    await ctx.log('finance_add', `${what(entry)}${entry.status === 'pending' ? ' · not paid yet' : ''}${repeat ? ' · repeats every month' : ''}`, where(entry));
    return ctx.send(201, { entry });
  }

  if (p.length === 3 && p[1] === 'entries' && m === 'PATCH') {
    const { entry, changed } = await updateEntry(p[2], await json());
    if (changed.length) await ctx.log('finance_edit', `${what(entry)} · changed: ${names(changed)}`, where(entry));
    return ctx.send(200, { entry, changed: changed.map(fieldName) });
  }

  if (p.length === 3 && p[1] === 'entries' && m === 'DELETE') {
    const { entry } = await deleteEntry(p[2], { key: ctx.key });
    await ctx.log('finance_delete', what(entry), where(entry));
    return ctx.send(200, { ok: true, entry });
  }

  if (p.length === 4 && p[1] === 'entries' && p[3] === 'restore' && m === 'POST') {
    const { entry } = await restoreEntry(p[2]);
    await ctx.log('finance_restore', what(entry), where(entry));
    return ctx.send(200, { ok: true, entry });
  }

  if (p.length === 4 && p[1] === 'entries' && p[3] === 'paid' && m === 'POST') {
    const { entry } = await markPaid(p[2], await json());
    await ctx.log('finance_paid', what(entry), where(entry));
    return ctx.send(200, { ok: true, entry });
  }

  /* ---- repeats ---- */
  if (p.length === 2 && p[1] === 'repeats' && m === 'GET') return ctx.send(200, await listRepeats({ show: show(ctx) }));

  if (p.length === 2 && p[1] === 'repeats' && m === 'POST') {
    const { repeat } = await createRepeat(await json(), { key: ctx.key });
    await ctx.log('finance_repeat_add', whatRepeat(repeat));
    return ctx.send(201, { repeat });
  }

  if (p.length === 3 && p[1] === 'repeats' && m === 'PATCH') {
    const { repeat, changed } = await updateRepeat(p[2], await json());
    if (changed.length) {
      const only = changed.length === 1 && changed[0] === 'active';
      await ctx.log(only ? (repeat.active ? 'finance_repeat_resume' : 'finance_repeat_pause') : 'finance_repeat_edit', only ? whatRepeat(repeat) : `${whatRepeat(repeat)} · changed: ${names(changed)}`);
    }
    return ctx.send(200, { repeat, changed: changed.map(fieldName) });
  }

  if (p.length === 3 && p[1] === 'repeats' && m === 'DELETE') {
    const { repeat } = await deleteRepeat(p[2]);
    await ctx.log('finance_repeat_stop', whatRepeat(repeat));
    return ctx.send(200, { ok: true, repeat });
  }

  /* ---- people and clients ---- */
  if (p.length === 2 && p[1] === 'people' && m === 'POST') {
    const { person } = await createPerson(await json());
    await ctx.log('finance_person_add', person.name);
    return ctx.send(201, { person });
  }

  if (p.length === 3 && p[1] === 'people' && m === 'PATCH') {
    const { person, changed } = await updatePerson(p[2], await json());
    if (changed.length) await ctx.log('finance_person_edit', `${person.name} · changed: ${names(changed)}`);
    return ctx.send(200, { person, changed: changed.map(fieldName) });
  }

  if (p.length === 3 && p[1] === 'people' && m === 'DELETE') {
    const { person, removed } = await deletePerson(p[2]);
    await ctx.log('finance_person_remove', person.name);
    return ctx.send(200, { ok: true, person, removed });
  }

  if (p.length === 2 && p[1] === 'clients' && m === 'POST') {
    const { client } = await createClient(await json());
    await ctx.log('finance_client_add', client.name);
    return ctx.send(201, { client });
  }

  if (p.length === 3 && p[1] === 'clients' && m === 'PATCH') {
    const { client, changed } = await updateClient(p[2], await json());
    if (changed.length) await ctx.log('finance_client_edit', client.name);
    return ctx.send(200, { client, changed });
  }

  if (p.length === 3 && p[1] === 'clients' && m === 'DELETE') {
    const { client, removed } = await deleteClient(p[2]);
    await ctx.log('finance_client_remove', client.name);
    return ctx.send(200, { ok: true, client, removed });
  }

  /* ---- settings, export ---- */
  if (p.length === 2 && p[1] === 'settings' && m === 'PUT') {
    const { settings, before, changed } = await saveSettings(await json());
    if (changed.length) {
      // currency codes only: the rate is a number of the workspace's money and stays out of the log
      const parts = [];
      if (changed.includes('currency')) parts.push(`currency ${before.currency || 'none'} -> ${settings.currency}`);
      if (changed.includes('second')) parts.push(`second currency ${before.second || 'none'} -> ${settings.second || 'none'}`);
      if (changed.includes('rate') && !changed.includes('second')) parts.push('rate changed');
      await ctx.log('finance_settings', parts.join(' · '));
    }
    return ctx.send(200, settings);
  }

  if (p.length === 2 && p[1] === 'export' && m === 'GET') {
    const { csv, count, from, to } = await exportCsv(ctx.query.get('from'), ctx.query.get('to'));
    await ctx.log('finance_export', `${from}..${to} · ${count} entries`);
    ctx.res.writeHead(200, {
      ...SECURITY_HEADERS,
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="finance-${from}_${to}.csv"`,
      'Content-Length': Buffer.byteLength(csv),
      'Cache-Control': 'no-store',
    });
    ctx.res.end(csv);
    return true;
  }

  return false; // unknown /api/finance/... -> the handler's 404
}
