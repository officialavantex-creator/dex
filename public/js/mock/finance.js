/* Mock routes for Finances (lib/routes/): the home summary, the year, the "See all" list, entries
   (add, edit, paid, delete, restore), repeats, people, clients, settings and the export. Everything is made up.
   Money is kept in whole minor units and answered as a decimal string with two decimals; each entry keeps its
   own currency, rate and value in the main currency, like the server.
   Test states (the query of the page address, mock mode only):
     ?mock&fin=empty   a new workspace: no currency chosen yet, no entries
     ?mock&fin=fresh   the currency is chosen, nothing else (the three starter suggestions)
     ?mock&fin=one     one currency only (no second currency, no rate)
     ?mock&fin=limit   adding an entry / restoring answers 409 limit_reached
     ?mock&fin=error   GET /api/finance answers 500
   A typed name with the word "full" answers the people / clients cap; a note with "refuse" answers 400 bad_note.
   The export route answers { csv, filename } here (a mock cannot send a file); the page turns it into a download. */
(function () {
  'use strict';
  const M = window.CV && window.CV.mock;
  if (!M || !M.on) return;

  let MODE = '';
  try { MODE = new URLSearchParams(location.search).get('fin') || ''; } catch (e) { /* ignore */ }

  const CATS = {
    income: ['AdSense', 'Sponsorship', 'Client payment', 'Channel sale', 'Other'],
    expense: ['Tools & subscriptions', 'Accounts', 'Office & internet', 'Other'],
    team: ['Editor', 'Voice artist', 'Writer', 'Thumbnail designer', 'Manager'],
  };
  const MAX_CENTS = 100000000000;   // 1000000000.00
  const LIMIT = 20000, CAP = 200;
  /* The demo workspace's own choice of currencies (a workspace picks them in the page; nothing is assumed). */
  const DEMO = ['INR', 'USD', '84'];
  const settings = MODE === 'empty' ? { currency: null, second: null, rate: null, ratePer: null, rateAt: null }
    : (MODE === 'fresh' || MODE === 'one') ? { currency: DEMO[0], second: null, rate: null, ratePer: null, rateAt: null }
      : { currency: DEMO[0], second: DEMO[1], rate: DEMO[2], ratePer: 'second', rateAt: new Date(Date.now() - 3 * 86400000).toISOString() };
  let seq = 0;
  const entries = [];   // { id, kind, cents, currency, rate, main, status, due, day, category, channelId, personId, clientId, repeatId, repeatMonth, note, createdBy, createdAt, updatedAt, deletedAt }
  const people = [];    // { id, name, role, pay (cents | null), payCurrency, archived }
  const clients = [];   // { id, name, archived }
  const repeats = [];   // { id, kind, cents, currency, category, channelId, personId, clientId, note, dayOfMonth, pending, active, startMonth, lastMonth }

  const pad = n => String(n).padStart(2, '0');
  const money = c => (c < 0 ? '-' : '') + Math.floor(Math.abs(c) / 100) + '.' + pad(Math.abs(c) % 100);
  const today = () => new Date().toISOString().slice(0, 10);
  const thisMonth = () => today().slice(0, 7);
  const shiftMonth = (m, by) => { const d = new Date(m + '-01T00:00:00Z'); d.setUTCMonth(d.getUTCMonth() + by); return d.toISOString().slice(0, 7); };
  const lastDay = m => new Date(Date.UTC(Number(m.slice(0, 4)), Number(m.slice(5, 7)), 0)).getUTCDate();
  const dayIn = (m, d) => m + '-' + pad(Math.min(Math.max(1, d), lastDay(m)));
  const newId = p => p + '_demo_' + String(++seq).padStart(4, '0');

  const channels = () => (M.data.channels || []).filter(c => !c.wasted_at && !c.archived_at);
  const channelOf = id => channels().find(c => c.id === id) || null;
  const personOf = id => people.find(p => p.id === id) || null;
  const clientOf = id => clients.find(c => c.id === id) || null;

  /* ---------- conversions (the same rules as lib/finance.js) ---------- */
  const rateNum = () => Number(settings.rate) || 0;
  function toMain(cents, currency, rate) {
    if (currency === settings.currency) return { main: cents, rate: '1' };
    const r = rate || rateNum();
    if (!settings.second || currency !== settings.second || !r) return null;
    if (settings.ratePer === 'main') return { main: Math.round(cents / r), rate: String(Number((1 / r).toFixed(10))) };
    return { main: Math.round(cents * r), rate: String(r) };
  }
  const toSecond = c => { const r = rateNum(); if (!settings.second || !r) return c; return settings.ratePer === 'main' ? Math.round(c * r) : Math.round(c / r); };
  const shower = q => {
    const second = q.get('show') === 'second' && settings.second && rateNum();
    return { currency: second ? settings.second : settings.currency, second: !!second, money: c => money(second ? toSecond(c) : c) };
  };
  const pubSettings = () => ({ currency: settings.currency, second: settings.second, rate: settings.rate, ratePer: settings.ratePer, rateAt: settings.rateAt, needsSetup: !settings.currency });

  function out(e) {
    const c = e.channelId ? channelOf(e.channelId) : null, p = e.personId ? personOf(e.personId) : null, k = e.clientId ? clientOf(e.clientId) : null;
    return {
      id: e.id, kind: e.kind, amount: money(e.cents), currency: e.currency, rate: e.rate, amountMain: money(e.main),
      status: e.status, dueDate: e.due || null, overdue: e.status === 'pending' && !!e.due && e.due < today(),
      day: e.day, category: e.category, channelId: c ? c.id : null, channelTitle: c ? c.title : null, teamId: null, teamName: null,
      personId: p ? p.id : null, personName: p ? p.name : null, clientId: k ? k.id : null, clientName: k ? k.name : null,
      repeatId: e.repeatId || null, repeatMonth: e.repeatMonth || null, note: e.note || '',
      createdBy: e.createdBy, createdAt: e.createdAt, updatedAt: e.updatedAt || null, deletedAt: e.deletedAt || null,
    };
  }
  const outPerson = p => ({ id: p.id, name: p.name, role: p.role || '', pay: p.pay == null ? null : money(p.pay), payCurrency: p.pay == null ? null : p.payCurrency, archived: !!p.archived });
  const outClient = c => ({ id: c.id, name: c.name, archived: !!c.archived });

  /* ---------- demo data ---------- */
  function put(o) {
    const conv = toMain(o.cents, o.currency || settings.currency) || { main: o.cents, rate: '1' };
    const e = Object.assign({
      id: newId('fe'), currency: settings.currency, rate: conv.rate, main: conv.main, status: 'paid', due: null, channelId: null, personId: null, clientId: null,
      repeatId: null, repeatMonth: null, note: '', createdBy: 'Alex Morgan', createdAt: o.day + 'T09:00:00.000Z', updatedAt: null, deletedAt: null,
    }, o);
    entries.push(e);
    return e;
  }
  function seed() {
    const ch = channels().map(c => c.id);
    const [c0, c1, c2] = [ch[0] || null, ch[1] || ch[0] || null, ch[2] || ch[0] || null];
    const [MAIN, SEC] = [settings.currency, settings.second || settings.currency];
    const two = !!settings.second;
    const usd = n => (two ? { cents: n * 100, currency: SEC } : { cents: n * 8400, currency: MAIN });   // one-currency mode: the same value in the main one
    const P = (name, role, pay) => { const p = { id: newId('fp'), name, role, pay: pay ? pay * 100 : null, payCurrency: pay ? MAIN : null, archived: false }; people.push(p); return p; };
    const edA = P('Editor A', 'Editor', 120000), edB = P('Editor B', 'Editor', 95000), edC = P('Editor C', 'Editor', null), voice = P('Voice artist', 'Voice artist', null), writer = P('Script writer', 'Writer', null);
    const north = { id: newId('fc'), name: 'Northpeak Media', archived: false }; clients.push(north);
    const cur = thisMonth(), now = today(), dNow = Number(now.slice(8, 10));
    const at = (m, d) => (m === cur ? dayIn(m, Math.min(d, dNow)) : dayIn(m, d));
    const R = (o, dayOfMonth) => { const r = Object.assign({ id: newId('fr'), currency: MAIN, channelId: null, personId: null, clientId: null, note: '', pending: false, active: true, startMonth: shiftMonth(cur, -13), lastMonth: cur }, o, { dayOfMonth }); repeats.push(r); return r; };
    const rEdA = R({ kind: 'expense', cents: 12000000, category: 'Editor', personId: edA.id, channelId: c0 }, 5);
    const rEdB = R({ kind: 'expense', cents: 9500000, category: 'Editor', personId: edB.id, channelId: c1 }, 9);
    const rEleven = R(Object.assign({ kind: 'expense', category: 'Tools & subscriptions', note: 'ElevenLabs' }, usd(99)), 14);
    const rEnvato = R(Object.assign({ kind: 'expense', category: 'Tools & subscriptions', note: 'Envato' }, usd(33)), 3);
    const rChat = R(Object.assign({ kind: 'expense', category: 'Tools & subscriptions', note: 'ChatGPT' }, usd(20)), 7);
    const rCanva = R(Object.assign({ kind: 'expense', category: 'Tools & subscriptions', note: 'Canva' }, usd(13)), 8);
    const rVid = R(Object.assign({ kind: 'expense', category: 'Tools & subscriptions', note: 'VidIQ' }, usd(15)), 10);
    const rNet = R({ kind: 'expense', cents: 1800000, category: 'Office & internet', note: 'Office internet' }, 2);
    const rep = (r, m) => ({ repeatId: r.id, repeatMonth: m, createdBy: 'Repeats every month' });

    for (let i = 0; i < 14; i++) {
      const m = shiftMonth(cur, -i);
      const f = i === 0 ? 1 : i === 1 ? 0.8768 : Math.max(0.35, 0.86 - i * 0.04);   // older months are a little smaller
      const inc = (n, o) => put(Object.assign({ kind: 'income', category: 'AdSense', note: 'Payout' }, usd(Math.round(n * f)), o));
      inc(2490, { day: at(m, 11), channelId: c0 });
      inc(1620, { day: at(m, 11), channelId: c1 });
      inc(980, { day: at(m, 10), channelId: c2 });
      put(Object.assign({ kind: 'income', category: 'Client payment', clientId: north.id, note: 'Monthly retainer', day: at(m, 6) }, usd(600)));
      put(Object.assign({ kind: 'expense', cents: 12000000, category: 'Editor', personId: edA.id, channelId: c0, day: at(m, 5) }, rep(rEdA, m)));
      put(Object.assign({ kind: 'expense', cents: 9500000, category: 'Editor', personId: edB.id, channelId: c1, day: at(m, 9) }, rep(rEdB, m)));
      put({ kind: 'expense', cents: 6000000, category: 'Voice artist', personId: voice.id, channelId: c2, day: at(m, 8) });
      put({ kind: 'expense', cents: 7500000, category: 'Writer', personId: writer.id, day: at(m, 7) });
      put(Object.assign({ kind: 'expense', category: 'Tools & subscriptions', note: 'ElevenLabs', day: at(m, 14) }, usd(99), rep(rEleven, m)));
      put(Object.assign({ kind: 'expense', category: 'Tools & subscriptions', note: 'Envato', day: at(m, 3) }, usd(33), rep(rEnvato, m)));
      put(Object.assign({ kind: 'expense', category: 'Tools & subscriptions', note: 'ChatGPT', day: at(m, 7) }, usd(20), rep(rChat, m)));
      put(Object.assign({ kind: 'expense', category: 'Tools & subscriptions', note: 'Canva', day: at(m, 8) }, usd(13), rep(rCanva, m)));
      put(Object.assign({ kind: 'expense', category: 'Tools & subscriptions', note: 'VidIQ', day: at(m, 10) }, usd(15), rep(rVid, m)));
      put({ kind: 'expense', cents: 2400000, category: 'Accounts', note: 'Aged channel accounts', day: at(m, 4) });
      put(Object.assign({ kind: 'expense', cents: 1800000, category: 'Office & internet', note: 'Office internet', day: at(m, 2) }, rep(rNet, m)));
    }
    // not paid yet
    put(Object.assign({ kind: 'income', category: 'Client payment', clientId: north.id, note: 'Next retainer', status: 'pending', due: dayIn(cur, 20), day: at(cur, 12) }, usd(600)));
    put(Object.assign({ kind: 'income', category: 'Sponsorship', note: 'Sponsor read', channelId: c1, status: 'pending', due: dayIn(cur, 22), day: at(cur, 9) }, usd(410)));
    put({ kind: 'expense', cents: 4000000, category: 'Editor', personId: edC.id, channelId: c1, note: '8 videos', status: 'pending', due: dayIn(cur, 15), day: at(cur, 10) });
    put({ kind: 'expense', cents: 1500000, category: 'Voice artist', personId: voice.id, status: 'pending', due: null, day: at(cur, 11) });
    // one deleted entry for the "recently deleted" list
    put({ kind: 'expense', cents: 250000, category: 'Other', note: 'Entered twice', day: at(cur, 3), deletedAt: new Date().toISOString() });
  }
  if (MODE !== 'empty' && MODE !== 'fresh') seed();

  /* ---------- repeats ---------- */
  function generate() {
    if (!settings.currency) return 0;
    const now = today(), cur = now.slice(0, 7);
    let made = 0;
    repeats.filter(r => r.active).forEach(r => {
      let m = r.lastMonth ? shiftMonth(r.lastMonth, 1) : r.startMonth;
      const floor = shiftMonth(cur, -11);
      if (m < floor) m = floor;
      for (; m <= cur; m = shiftMonth(m, 1)) {
        const day = dayIn(m, r.dayOfMonth);
        if (day > now) break;
        if (!entries.some(e => e.repeatId === r.id && e.repeatMonth === m)) {
          put({ kind: r.kind, cents: r.cents, currency: r.currency, category: r.category, channelId: r.channelId, personId: r.personId, clientId: r.clientId, note: r.note,
            status: r.pending ? 'pending' : 'paid', due: r.pending ? day : null, day, repeatId: r.id, repeatMonth: m, createdBy: 'Repeats every month', createdAt: new Date().toISOString() });
          made++;
        }
        r.lastMonth = m;
      }
    });
    return made;
  }
  function outRepeat(r) {
    const now = today(), cur = now.slice(0, 7);
    let next = null;
    if (r.active) {
      const m = (!r.lastMonth || r.lastMonth < cur) && dayIn(cur, r.dayOfMonth) > now ? cur : shiftMonth(r.lastMonth && r.lastMonth > cur ? r.lastMonth : cur, 1);
      next = dayIn(m, r.dayOfMonth);
    }
    const conv = settings.currency ? toMain(r.cents, r.currency) : null;
    const c = r.channelId ? channelOf(r.channelId) : null, p = r.personId ? personOf(r.personId) : null, k = r.clientId ? clientOf(r.clientId) : null;
    return {
      id: r.id, kind: r.kind, amount: money(r.cents), currency: r.currency, amountMain: conv ? money(conv.main) : null, category: r.category,
      channelId: c ? c.id : null, channelTitle: c ? c.title : null, personId: p ? p.id : null, personName: p ? p.name : null, clientId: k ? k.id : null, clientName: k ? k.name : null,
      note: r.note || '', dayOfMonth: r.dayOfMonth, pending: !!r.pending, active: !!r.active, lastMonth: r.lastMonth || null, nextDay: next,
      label: r.note || (p ? p.name : '') || r.category, createdAt: null,
    };
  }
  function repeatsBlock(fmt) {
    const list = repeats.map(outRepeat).sort((a, b) => Number(b.active) - Number(a.active) || a.dayOfMonth - b.dayOfMonth || a.label.localeCompare(b.label));
    const active = list.filter(r => r.active);
    const sum = kind => active.filter(r => r.kind === kind && r.amountMain != null).reduce((t, r) => t + Math.round(Number(r.amountMain) * 100), 0);
    const next = active.filter(r => r.nextDay).sort((a, b) => (a.nextDay < b.nextDay ? -1 : a.nextDay > b.nextDay ? 1 : 0))[0] || null;
    return { list, block: { count: list.length, active: active.length, monthlyOut: fmt(sum('expense')), monthlyIn: fmt(sum('income')),
      next: next ? { id: next.id, label: next.label, kind: next.kind, amount: next.amount, currency: next.currency, day: next.nextDay } : null } };
  }

  /* ---------- sums ---------- */
  const isMonth = m => /^\d{4}-(0[1-9]|1[0-2])$/.test(m || '') && m >= '2000-01' && m <= '2100-12';
  const isDay = d => /^\d{4}-\d{2}-\d{2}$/.test(d || '') && !isNaN(new Date(d + 'T00:00:00Z')) && new Date(d + 'T00:00:00Z').toISOString().slice(0, 10) === d && d >= '2000-01-01' && d <= '2100-12-31';
  const live = () => entries.filter(e => !e.deletedAt);
  const inMonth = m => live().filter(e => e.day.slice(0, 7) === m);
  const byDayDesc = (a, b) => (a.day < b.day ? 1 : a.day > b.day ? -1 : (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
  function sums(list) {
    const t = { income: 0, expense: 0 };
    list.forEach(e => { t[e.kind] += e.main; });
    return t;
  }
  const totalsOf = (t, fmt) => ({ income: fmt(t.income), expense: fmt(t.expense), net: fmt(t.income - t.expense) });
  function shares(map, fmt) {
    const rows = Object.keys(map).map(k => map[k]).filter(r => r.cents > 0).sort((a, b) => b.cents - a.cents);
    const top = rows.length ? rows[0].cents : 0;
    return rows.map(r => ({ type: r.type, id: r.id, label: r.label, total: fmt(r.cents), pct: top ? Math.max(1, Math.round(100 * r.cents / top)) : 0, count: r.count }));
  }
  function bump(map, key, base, cents) { const r = map[key] || (map[key] = Object.assign({ cents: 0, count: 0 }, base)); r.cents += cents; r.count++; }
  function pendingBlock(kind, fmt) {
    const list = live().filter(e => e.status === 'pending' && e.kind === kind).sort((a, b) => ((a.due || '9999') < (b.due || '9999') ? -1 : (a.due || '9999') > (b.due || '9999') ? 1 : 0));
    return { total: fmt(list.reduce((t, e) => t + e.main, 0)), count: list.length, overdue: list.filter(e => e.due && e.due < today()).length, items: list.slice(0, 5).map(out) };
  }
  function recent() {
    const seen = {}, res = [];
    live().slice().sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1)).some(e => {
      const k = [e.kind, e.category, e.personId, e.channelId, e.clientId, e.note].join('|');
      if (seen[k]) return false;
      seen[k] = 1;
      const o = out(e);
      res.push({ kind: o.kind, amount: o.amount, currency: o.currency, category: o.category, channelId: o.channelId, channelTitle: o.channelTitle, personId: o.personId, personName: o.personName,
        clientId: o.clientId, clientName: o.clientName, note: o.note, repeats: !!o.repeatId });
      return res.length >= 6;
    });
    return res;
  }

  M.register('GET', '/api/finance', req => {
    if (MODE === 'error') return M.err(500, 'server_error');
    const month = req.query.get('month') || thisMonth();
    if (!isMonth(month)) return M.err(400, 'bad_month');
    const added = generate();
    const fmt = shower(req.query);
    const all = inMonth(month).sort(byDayDesc), paid = all.filter(e => e.status === 'paid');
    const prevMonth = shiftMonth(month, -1);
    const t = sums(paid), p = sums(inMonth(prevMonth).filter(e => e.status === 'paid'));
    const net = t.income - t.expense, prevNet = p.income - p.expense;
    const came = {}, went = {}, ppl = {}, chan = {}, cli = {}, cats = {};
    paid.forEach(e => {
      const ck = e.kind + '\n' + e.category;
      const c = cats[ck] || (cats[ck] = { kind: e.kind, category: e.category, cents: 0, count: 0 });
      c.cents += e.main; c.count++;
      const g = chan[e.channelId || ''] || (chan[e.channelId || ''] = { id: e.channelId || null, income: 0, expense: 0 });
      g[e.kind] += e.main;
      if (e.clientId) { const q = cli[e.clientId] || (cli[e.clientId] = { id: e.clientId, income: 0, expense: 0 }); q[e.kind] += e.main; }
      if (e.kind === 'income') {
        if (e.channelId) bump(came, 'ch' + e.channelId, { type: 'channel', id: e.channelId, label: (channelOf(e.channelId) || {}).title || null }, e.main);
        else if (e.clientId) bump(came, 'cl' + e.clientId, { type: 'client', id: e.clientId, label: (clientOf(e.clientId) || {}).name || null }, e.main);
        else bump(came, 'ca' + e.category, { type: 'category', id: null, label: e.category }, e.main);
      } else if (e.personId) {
        bump(went, 'team', { type: 'team', id: null, label: null }, e.main);
        bump(ppl, e.personId, { type: 'person', id: e.personId, label: (personOf(e.personId) || {}).name || null }, e.main);
      } else bump(went, 'ca' + e.category, { type: 'category', id: null, label: e.category }, e.main);
    });
    const groups = (map, f) => Object.keys(map).map(k => map[k]).sort((a, b) => (a.id === null) - (b.id === null) || (b.income - b.expense) - (a.income - a.expense)).map(f);
    const res = {
      month, today: today(), currency: settings.currency, shown: fmt.currency, settings: pubSettings(),
      isEmpty: live().length === 0 && repeats.length === 0,
      totals: totalsOf(t, fmt.money), prev: Object.assign({ month: prevMonth }, totalsOf(p, fmt.money)),
      change: prevNet === 0 ? null : { pct: Math.round(100 * (net - prevNet) / Math.abs(prevNet)), dir: net > prevNet ? 'up' : net < prevNet ? 'down' : 'same' },
      other: settings.second && rateNum() ? (fmt.second ? { currency: settings.currency, net: money(net) } : { currency: settings.second, net: money(toSecond(net)) }) : null,
      cameFrom: shares(came, fmt.money), wentTo: shares(went, fmt.money),
      byChannel: groups(chan, g => Object.assign({ channelId: g.id, title: g.id ? (channelOf(g.id) || {}).title || null : null }, totalsOf(g, fmt.money))),
      byClient: groups(cli, g => Object.assign({ clientId: g.id, name: (clientOf(g.id) || {}).name || null }, totalsOf(g, fmt.money))),
      byTeam: [],
      byPerson: shares(ppl, fmt.money).map(x => ({ personId: x.id, name: x.label, total: x.total, count: x.count })),
      byCategory: Object.keys(cats).map(k => cats[k]).sort((a, b) => (a.kind === b.kind ? b.cents - a.cents : a.kind === 'income' ? -1 : 1)).map(c => ({ kind: c.kind, category: c.category, total: fmt.money(c.cents), count: c.count })),
      pending: { receive: pendingBlock('income', fmt.money), pay: pendingBlock('expense', fmt.money) },
      repeats: repeatsBlock(fmt.money).block, repeatsAdded: added,
      entries: all.slice(0, 500).map(out), entryCount: all.length, truncated: all.length > 500,
      recent: recent(), categories: M.clone(CATS),
      channels: channels().map(c => ({ id: c.id, title: c.title })).sort((a, b) => a.title.localeCompare(b.title)),
      people: people.filter(x => !x.archived).map(outPerson), clients: clients.filter(x => !x.archived).map(outClient),
    };
    if (req.query.get('deleted') === '1') {
      res.deleted = entries.filter(e => e.deletedAt && e.day.slice(0, 7) === month).sort((a, b) => (a.deletedAt < b.deletedAt ? 1 : -1)).slice(0, 100).map(out);
    }
    return res;
  });

  M.register('GET', '/api/finance/year', req => {
    const y = req.query.get('year') || String(new Date().getUTCFullYear());
    if (!/^\d{4}$/.test(y) || Number(y) < 2000 || Number(y) > 2100) return M.err(400, 'bad_year');
    const fmt = shower(req.query);
    const months = [], tot = { income: 0, expense: 0 };
    for (let i = 1; i <= 12; i++) {
      const m = y + '-' + pad(i), t = sums(inMonth(m).filter(e => e.status === 'paid'));
      tot.income += t.income; tot.expense += t.expense;
      months.push(Object.assign({ month: m }, totalsOf(t, fmt.money)));
    }
    return { year: Number(y), currency: settings.currency, shown: fmt.currency, settings: pubSettings(), months, totals: totalsOf(tot, fmt.money) };
  });

  M.register('GET', '/api/finance/entries', req => {
    const q = req.query, g = k => (q.get(k) || '').trim();
    let list = live();
    if (g('month')) { if (!isMonth(g('month'))) return M.err(400, 'bad_month'); list = list.filter(e => e.day.slice(0, 7) === g('month')); }
    else {
      if (g('from')) { if (!isDay(g('from'))) return M.err(400, 'bad_from'); list = list.filter(e => e.day >= g('from')); }
      if (g('to')) { if (!isDay(g('to'))) return M.err(400, 'bad_to'); if (g('from') && g('from') > g('to')) return M.err(400, 'bad_range'); list = list.filter(e => e.day <= g('to')); }
    }
    const type = g('type');
    if (type === 'in') list = list.filter(e => e.kind === 'income');
    else if (type === 'out') list = list.filter(e => e.kind === 'expense' && !e.personId);
    else if (type === 'team') list = list.filter(e => !!e.personId);
    else if (type === 'pending') list = list.filter(e => e.status === 'pending');
    else if (type && type !== 'all') return M.err(400, 'bad_type');
    if (g('status')) { if (g('status') !== 'paid' && g('status') !== 'pending') return M.err(400, 'bad_status'); list = list.filter(e => e.status === g('status')); }
    if (g('channelId')) list = list.filter(e => e.channelId === g('channelId'));
    if (g('clientId')) list = list.filter(e => e.clientId === g('clientId'));
    if (g('personId')) list = list.filter(e => e.personId === g('personId'));
    if (g('target') === 'agency') list = list.filter(e => !e.channelId && !e.clientId);
    else if (g('target')) return M.err(400, 'bad_target');
    const text = g('q').toLowerCase();
    if (text) list = list.filter(e => (e.note || '').toLowerCase().includes(text) || e.category.toLowerCase().includes(text));
    const limit = Math.min(200, Math.max(1, Number(g('limit')) || 50)), page = Math.max(1, Number(g('page')) || 1);
    list.sort(byDayDesc);
    return { entries: list.slice((page - 1) * limit, page * limit).map(out), total: list.length, page, pages: Math.max(1, Math.ceil(list.length / limit)), limit, currency: settings.currency, settings: pubSettings() };
  });

  /* ---------- validation ---------- */
  function cents(v) {
    const s = typeof v === 'number' ? String(v) : (typeof v === 'string' ? v.trim() : '');
    const m = /^(\d{1,13})(?:\.(\d{1,2}))?$/.exec(s);
    if (!m) return M.err(400, 'bad_amount');
    const c = Number(m[1]) * 100 + Number(((m[2] || '') + '00').slice(0, 2));
    if (c <= 0) return M.err(400, 'amount_not_positive');
    if (c > MAX_CENTS) return M.err(400, 'amount_too_large', { max: money(MAX_CENTS) });
    return c;
  }
  const isErr = x => Array.isArray(x);
  function category(v, kind) {
    const c = typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '';
    if (!c) return M.err(400, 'category_required');
    if (c.length > 40) return M.err(400, 'category_too_long', { max: 40 });
    const list = kind === 'income' ? CATS.income : CATS.expense.concat(CATS.team);
    return list.find(s => s.toLowerCase() === c.toLowerCase()) || c;
  }
  function refs(b, f) {
    if (b.channelId !== undefined) { if (b.channelId && !channelOf(b.channelId)) return M.err(400, 'channel_not_found'); f.channelId = b.channelId || null; }
    if (b.personId !== undefined) { if (b.personId && !personOf(b.personId)) return M.err(400, 'person_not_found'); f.personId = b.personId || null; }
    if (b.clientId !== undefined) { if (b.clientId && !clientOf(b.clientId)) return M.err(400, 'client_not_found'); f.clientId = b.clientId || null; }
    return null;
  }
  function currencyOf(v) {
    if (!settings.currency) return M.err(409, 'currency_required');
    const c = v ? String(v).toUpperCase() : settings.currency;
    if (!/^[A-Z]{3}$/.test(c)) return M.err(400, 'bad_currency');
    if (c !== settings.currency && c !== settings.second) return M.err(400, 'currency_not_set', { currency: c });
    return c;
  }
  /** Body -> the cleaned fields (only those sent when partial), or an M.err answer. */
  function clean(b, partial, old) {
    b = b || {};
    const f = {};
    if (!partial || b.kind !== undefined) { if (b.kind !== 'income' && b.kind !== 'expense') return M.err(400, 'bad_kind'); f.kind = b.kind; }
    if (!partial || b.amount !== undefined) { const c = cents(b.amount); if (isErr(c)) return c; f.cents = c; }
    if (!partial || b.currency != null) { const c = currencyOf(b.currency); if (isErr(c)) return c; f.currency = c; }
    if (b.rate != null) { const r = Number(b.rate); if (!(r > 0) || r > 1000000) return M.err(400, 'bad_rate'); f.rateTyped = r; }
    if (!partial || b.day !== undefined) { if (!isDay(String(b.day || ''))) return M.err(400, 'bad_day'); f.day = b.day; }
    if (!partial || b.category !== undefined) { const c = category(b.category, f.kind || (old && old.kind)); if (isErr(c)) return c; f.category = c; }
    const bad = refs(b, f);
    if (bad) return bad;
    if (b.status !== undefined) { if (b.status !== 'paid' && b.status !== 'pending') return M.err(400, 'bad_status'); f.status = b.status; }
    if (b.dueDate !== undefined) { if (b.dueDate && !isDay(b.dueDate)) return M.err(400, 'bad_due_date'); f.due = b.dueDate || null; }
    if (!partial || b.note !== undefined) {
      const n = b.note == null ? '' : String(b.note).trim();
      if (/refuse/i.test(n)) return M.err(400, 'bad_note');
      if (n.length > 300) return M.err(400, 'note_too_long', { max: 300 });
      f.note = n;
    }
    const kind = f.kind || (old && old.kind), person = f.personId !== undefined ? f.personId : (old && old.personId);
    if (person && kind === 'income') return M.err(400, 'person_only_money_out');
    return f;
  }
  const find = id => entries.find(e => e.id === id) || null;
  const what = e => e.kind + ' · ' + e.category + ' · ' + e.day;
  const logE = (action, e, extra) => { const c = e.channelId ? channelOf(e.channelId) : null; M.log(action, c ? c.title : null, what(e) + (extra || '')); };

  M.register('POST', '/api/finance/entries', req => {
    const b = req.body || {};
    const f = clean(b, false);
    if (isErr(f)) return f;
    if (MODE === 'limit' || live().length >= LIMIT) return M.err(409, 'limit_reached', { limit: 'financeEntries', max: LIMIT });
    const conv = toMain(f.cents, f.currency, f.rateTyped);
    if (!conv) return M.err(400, 'currency_not_set');
    if (conv.main > MAX_CENTS) return M.err(400, 'amount_too_large', { max: money(MAX_CENTS) });
    const status = f.status || 'paid', month = f.day.slice(0, 7);
    let rp = null;
    if (b.repeat) {
      if (repeats.length >= CAP) return M.err(409, 'limit_reached', { limit: 'financeRepeats', max: CAP });
      const d = b.repeat && b.repeat.dayOfMonth ? Number(b.repeat.dayOfMonth) : Number(f.day.slice(8, 10));
      if (!(d >= 1 && d <= 31)) return M.err(400, 'bad_day_of_month');
      rp = { id: newId('fr'), kind: f.kind, cents: f.cents, currency: f.currency, category: f.category, channelId: f.channelId || null, personId: f.personId || null, clientId: f.clientId || null,
        note: f.note, dayOfMonth: d, pending: status === 'pending', active: true, startMonth: month, lastMonth: month };
      repeats.push(rp);
    }
    const e = put({ kind: f.kind, cents: f.cents, currency: f.currency, rate: conv.rate, main: conv.main, status, due: status === 'pending' ? f.due || null : null, day: f.day, category: f.category,
      channelId: f.channelId || null, personId: f.personId || null, clientId: f.clientId || null, repeatId: rp ? rp.id : null, repeatMonth: rp ? month : null, note: f.note,
      createdBy: M.me().name, createdAt: new Date().toISOString() });
    logE('finance_add', e, (status === 'pending' ? ' · not paid yet' : '') + (rp ? ' · repeats every month' : ''));
    return [201, { entry: out(e) }];
  });

  M.register('PATCH', '/api/finance/entries/:id', req => {
    const e = find(req.params.id);
    if (!e) return M.err(404, 'not_found');
    if (e.deletedAt) return M.err(409, 'entry_deleted');
    if (!Object.keys(req.body || {}).length) return M.err(400, 'nothing_to_change');
    const f = clean(req.body, true, e);
    if (isErr(f)) return f;
    const typed = f.rateTyped; delete f.rateTyped;
    const API = { cents: 'amount', channelId: 'channelId', personId: 'personId', clientId: 'clientId', due: 'dueDate' };
    const changed = Object.keys(f).filter(k => (e[k] == null ? null : e[k]) !== (f[k] == null ? null : f[k]));
    const currency = f.currency || e.currency, c = f.cents != null ? f.cents : e.cents;
    if (changed.includes('currency') || typed) {
      const conv = toMain(c, currency, typed);
      if (!conv) return M.err(400, 'currency_not_set');
      if (conv.rate !== e.rate && !changed.includes('currency')) changed.push('rate');
      f.rate = conv.rate; f.main = conv.main;
    } else if (changed.includes('cents')) f.main = currency === settings.currency ? c : Math.round(c * Number(e.rate));
    if (changed.length) {
      Object.assign(e, f);
      e.updatedAt = new Date().toISOString();
      logE('finance_edit', e, ' · changed: ' + changed.map(k => API[k] || k).join(', '));
    }
    return { entry: out(e), changed: changed.map(k => API[k] || k) };
  });

  M.register('POST', '/api/finance/entries/:id/paid', req => {
    const e = find(req.params.id);
    if (!e) return M.err(404, 'not_found');
    if (e.deletedAt) return M.err(409, 'entry_deleted');
    if (e.status !== 'pending') return M.err(409, 'already_paid');
    const day = (req.body || {}).day;
    if (day != null && !isDay(day)) return M.err(400, 'bad_day');
    e.status = 'paid'; e.day = day || today(); e.updatedAt = new Date().toISOString();
    logE('finance_paid', e);
    return { ok: true, entry: out(e) };
  });

  M.register('DELETE', '/api/finance/entries/:id', req => {
    const e = find(req.params.id);
    if (!e) return M.err(404, 'not_found');
    if (e.deletedAt) return M.err(409, 'already_deleted');
    e.deletedAt = new Date().toISOString();
    logE('finance_delete', e);
    return { ok: true, entry: out(e) };
  });

  M.register('POST', '/api/finance/entries/:id/restore', req => {
    const e = find(req.params.id);
    if (!e) return M.err(404, 'not_found');
    if (!e.deletedAt) return M.err(409, 'not_deleted');
    if (MODE === 'limit' || live().length >= LIMIT) return M.err(409, 'limit_reached', { limit: 'financeEntries', max: LIMIT });
    e.deletedAt = null;
    e.updatedAt = new Date().toISOString();
    logE('finance_restore', e);
    return { ok: true, entry: out(e) };
  });

  /* ---------- repeats ---------- */
  M.register('GET', '/api/finance/repeats', req => {
    const fmt = shower(req.query), r = repeatsBlock(fmt.money);
    return Object.assign({ repeats: r.list, shown: fmt.currency }, r.block);
  });
  function cleanRepeat(b, partial, old) {
    const f = {};
    if (!partial || b.kind !== undefined) { if (b.kind !== 'income' && b.kind !== 'expense') return M.err(400, 'bad_kind'); f.kind = b.kind; }
    if (!partial || b.amount !== undefined) { const c = cents(b.amount); if (isErr(c)) return c; f.cents = c; }
    if (!partial || b.currency != null) { const c = currencyOf(b.currency); if (isErr(c)) return c; f.currency = c; }
    if (!partial || b.category !== undefined) { const c = category(b.category, f.kind || (old && old.kind)); if (isErr(c)) return c; f.category = c; }
    const bad = refs(b, f);
    if (bad) return bad;
    if (!partial || b.note !== undefined) f.note = b.note == null ? '' : String(b.note).trim().slice(0, 300);
    if (!partial || b.dayOfMonth !== undefined) { const d = Number(b.dayOfMonth); if (!Number.isInteger(d) || d < 1 || d > 31) return M.err(400, 'bad_day_of_month'); f.dayOfMonth = d; }
    if (b.pending !== undefined) f.pending = !!b.pending;
    if (b.active !== undefined) f.active = !!b.active;
    return f;
  }
  const whatR = r => r.kind + ' · ' + r.category + ' · day ' + r.dayOfMonth + ' of every month';
  M.register('POST', '/api/finance/repeats', req => {
    const f = cleanRepeat(req.body || {}, false);
    if (isErr(f)) return f;
    if (repeats.length >= CAP) return M.err(409, 'limit_reached', { limit: 'financeRepeats', max: CAP });
    const r = Object.assign({ id: newId('fr'), channelId: null, personId: null, clientId: null, pending: !!f.personId, active: true, startMonth: thisMonth(), lastMonth: null }, f);
    repeats.push(r);
    M.log('finance_repeat_add', null, whatR(r));
    return [201, { repeat: outRepeat(r) }];
  });
  M.register('PATCH', '/api/finance/repeats/:id', req => {
    const r = repeats.find(x => x.id === req.params.id);
    if (!r) return M.err(404, 'not_found');
    if (!Object.keys(req.body || {}).length) return M.err(400, 'nothing_to_change');
    const f = cleanRepeat(req.body, true, r);
    if (isErr(f)) return f;
    const API = { cents: 'amount' };
    const changed = Object.keys(f).filter(k => (r[k] == null ? null : r[k]) !== (f[k] == null ? null : f[k]));
    if (changed.length) {
      if (f.active === true && changed.includes('active')) { const before = shiftMonth(thisMonth(), -1); if (!r.lastMonth || r.lastMonth < before) r.lastMonth = before; }
      Object.assign(r, f);
      const only = changed.length === 1 && changed[0] === 'active';
      M.log(only ? (r.active ? 'finance_repeat_resume' : 'finance_repeat_pause') : 'finance_repeat_edit', null, whatR(r));
    }
    return { repeat: outRepeat(r), changed: changed.map(k => API[k] || k) };
  });
  M.register('DELETE', '/api/finance/repeats/:id', req => {
    const i = repeats.findIndex(x => x.id === req.params.id);
    if (i < 0) return M.err(404, 'not_found');
    const r = repeats[i], o = outRepeat(r);
    entries.forEach(e => { if (e.repeatId === r.id) { e.repeatId = null; e.repeatMonth = null; } });
    repeats.splice(i, 1);
    M.log('finance_repeat_stop', null, whatR(r));
    return { ok: true, repeat: o };
  });

  /* ---------- people and clients ---------- */
  function nameOf(v, list, except) {
    const n = typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '';
    if (!n) return M.err(400, 'name_required');
    if (n.length > 60) return M.err(400, 'name_too_long', { max: 60 });
    if (list.some(x => x !== except && !x.archived && x.name.toLowerCase() === n.toLowerCase())) return M.err(409, 'name_taken');
    return n;
  }
  function crud(path, list, key, limit, used, make, patch, outOne) {
    M.register('POST', '/api/finance/' + path, req => {
      const b = req.body || {};
      const n = nameOf(b.name, list);
      if (isErr(n)) return n;
      if (/\bfull\b/i.test(n) || list.filter(x => !x.archived).length >= CAP) return M.err(409, 'limit_reached', { limit, max: CAP });
      const row = make(n, b);
      if (isErr(row)) return row;
      list.push(row);
      M.log('finance_' + key + '_add', null, row.name);
      return [201, { [key]: outOne(row) }];
    });
    M.register('PATCH', '/api/finance/' + path + '/:id', req => {
      const row = list.find(x => x.id === req.params.id);
      if (!row) return M.err(404, 'not_found');
      const b = req.body || {};
      if (!Object.keys(b).length) return M.err(400, 'nothing_to_change');
      if (b.name !== undefined) { const n = nameOf(b.name, list, row); if (isErr(n)) return n; row.name = n; }
      const bad = patch(row, b);
      if (bad) return bad;
      M.log('finance_' + key + '_edit', null, row.name);
      return { [key]: outOne(row), changed: Object.keys(b) };
    });
    M.register('DELETE', '/api/finance/' + path + '/:id', req => {
      const i = list.findIndex(x => x.id === req.params.id);
      if (i < 0) return M.err(404, 'not_found');
      const row = list[i];
      let removed = 'deleted';
      if (used(row.id)) {
        if (row.archived) return M.err(409, 'already_removed');
        row.archived = true; removed = 'archived';
        repeats.forEach(r => { if (r[key + 'Id'] === row.id) r.active = false; });
      } else list.splice(i, 1);
      M.log('finance_' + key + '_remove', null, row.name);
      return { ok: true, [key]: outOne(row), removed };
    });
  }
  function pay(row, b) {
    if (b.role !== undefined) { const r = String(b.role || '').trim(); if (r.length > 40) return M.err(400, 'role_too_long', { max: 40 }); row.role = r; }
    if (b.pay !== undefined) {
      if (b.pay === null || b.pay === '') { row.pay = null; row.payCurrency = null; }
      else {
        const c = cents(b.pay); if (isErr(c)) return c;
        const cur = currencyOf(b.payCurrency || row.payCurrency); if (isErr(cur)) return cur;
        row.pay = c; row.payCurrency = cur;
      }
    }
    return null;
  }
  crud('people', people, 'person', 'financePeople', id => entries.some(e => e.personId === id) || repeats.some(r => r.personId === id),
    (name, b) => { const row = { id: newId('fp'), name, role: '', pay: null, payCurrency: null, archived: false }; const bad = pay(row, b); return bad || row; }, pay, outPerson);
  crud('clients', clients, 'client', 'financeClients', id => entries.some(e => e.clientId === id) || repeats.some(r => r.clientId === id),
    name => ({ id: newId('fc'), name, archived: false }), () => null, outClient);

  /* ---------- settings ---------- */
  M.register('PUT', '/api/finance/settings', req => {
    const b = req.body || {};
    const code = v => { const c = typeof v === 'string' ? v.trim().toUpperCase() : ''; return /^[A-Z]{3}$/.test(c) && c !== 'ZZZ' ? c : null; };
    if (!Object.keys(b).length) return M.err(400, 'nothing_to_change');
    const next = Object.assign({}, settings);
    if (b.currency !== undefined) { next.currency = code(b.currency); if (!next.currency) return M.err(400, 'bad_currency'); }
    if (!next.currency) return M.err(400, 'currency_required');
    if (b.second !== undefined) { if (b.second === null || b.second === '') next.second = null; else { next.second = code(b.second); if (!next.second) return M.err(400, 'bad_currency'); } }
    if (b.ratePer != null) { if (b.ratePer !== 'second' && b.ratePer !== 'main') return M.err(400, 'bad_rate_per'); next.ratePer = b.ratePer; }
    if (b.rate != null) { const s = String(b.rate).trim(); if (!/^\d{1,7}(\.\d{1,6})?$/.test(s) || !(Number(s) > 0) || Number(s) > 1000000) return M.err(400, 'bad_rate'); next.rate = String(Number(s)); }
    if (next.second && next.second === next.currency) return M.err(400, 'same_currency');
    if (next.second && !next.rate) return M.err(400, 'rate_required');
    if (!next.second) { next.rate = null; next.ratePer = null; next.rateAt = null; } else if (!next.ratePer) next.ratePer = 'second';
    const uses = cur => entries.some(e => e.currency === cur) || repeats.some(r => r.currency === cur) || people.some(p => p.payCurrency === cur);
    if (next.second !== settings.second && settings.second && uses(settings.second)) return M.err(409, 'currency_in_use', { currency: settings.second });
    if (next.currency !== settings.currency && settings.currency && settings.second && next.second === settings.second && uses(settings.second)) return M.err(409, 'currency_in_use', { currency: settings.second });
    if (next.currency !== settings.currency && settings.currency) {
      entries.forEach(e => { if (e.currency === settings.currency) e.currency = next.currency; });
      repeats.forEach(r => { if (r.currency === settings.currency) r.currency = next.currency; });
      people.forEach(p => { if (p.payCurrency === settings.currency) p.payCurrency = next.currency; });
    }
    if (next.rate !== settings.rate || next.ratePer !== settings.ratePer) next.rateAt = next.second ? new Date().toISOString() : null;
    const changed = ['currency', 'second', 'rate', 'ratePer'].some(k => next[k] !== settings[k]);
    Object.assign(settings, next);
    if (changed) M.log('finance_settings', null, 'money settings changed');
    return pubSettings();
  });

  /* ---------- export ---------- */
  M.register('GET', '/api/finance/export', req => {
    const from = req.query.get('from') || '', to = req.query.get('to') || '';
    if (!isDay(from)) return M.err(400, 'bad_from');
    if (!isDay(to)) return M.err(400, 'bad_to');
    if (from > to) return M.err(400, 'bad_range');
    const cell = v => { let s = v == null ? '' : String(v); if (/^[=+\-@\t\r]/.test(s)) s = '\'' + s; return '"' + s.replace(/"/g, '""') + '"'; };
    const rows = live().filter(e => e.day >= from && e.day <= to).sort((a, b) => -byDayDesc(a, b));
    const lines = [['Day', 'Kind', 'Category', 'Amount', 'Currency', 'Rate', 'Amount in main currency', 'Main currency', 'Status', 'Due', 'Channel', 'Client', 'Person', 'Team', 'Repeats', 'Note', 'Added by', 'Created at', 'Id'].map(cell).join(',')];
    rows.forEach(e => {
      const o = out(e);
      lines.push([o.day, o.kind, o.category, o.amount, o.currency, o.rate, o.amountMain, settings.currency, o.status === 'pending' ? 'not paid yet' : 'paid', o.dueDate || '', o.channelTitle || '', o.clientName || '',
        o.personName || '', '', o.repeatId ? 'every month' : '', o.note, o.createdBy || '', o.createdAt || '', o.id].map(cell).join(','));
    });
    M.log('finance_export', null, from + '..' + to + ' · ' + rows.length + ' entries');
    return { csv: '﻿' + lines.join('\r\n') + '\r\n', filename: 'finance-' + from + '_' + to + '.csv' };
  });
})();
