/* Finances (#/finance, admin only; rail item "Finances"). The agency's money book: one big profit number, where the
   money came from and went, what is not paid yet, what repeats every month.
   · mock: js/mock/finance.js · styles: css/pages/finance.css (linked in index.html).
     GET  /api/finance?month&show&deleted      the home screen          GET /api/finance/year?year&show
     GET  /api/finance/entries?...             the "See all" list       POST /api/finance/entries   PATCH|DELETE .../:id
     POST /api/finance/entries/:id/paid        POST .../:id/restore     GET|POST /api/finance/repeats   PATCH|DELETE .../:id
     POST|PATCH|DELETE /api/finance/people, /api/finance/clients        PUT /api/finance/settings   GET /api/finance/export
   Money is a decimal string with two decimals. The page never adds amounts up: every sum comes from the server, and
   the screen is loaded again after each write. The currencies and the rate come from the workspace's settings.
   Deep links: #/finance?month=2026-11, #/finance?view=year&year=2026, #/finance?view=all. */
(function () {
  'use strict';
  const CV = window.CV = window.CV || {};
  CV.pages = CV.pages || {};

  const MINUS = '−';
  const MIN_MONTH = '2000-01';
  const PAGE = 50;
  /* Codes offered as one-tap choices when a workspace picks its currencies (any ISO code can be typed). */
  const OFFER = ['USD', 'EUR', 'GBP', 'CAD', 'AUD', 'JPY', 'INR', 'BRL', 'MXN'];

  /* ---------- sentences for this page's error codes (kept here: other pages use some of the same words) ---------- */
  const MSG = {
    admin_only: 'Only admins can see the finances.',
    bad_month: 'Pick a month.',
    bad_year: 'Pick a year between 2000 and 2100.',
    bad_kind: 'Pick Money in or Money out.',
    bad_amount: 'Type the amount with digits only, like 1250 or 99.50.',
    amount_not_positive: 'The amount must be more than 0.',
    amount_too_large: d => 'That amount is too large. The most is ' + (d.max || '1000000000.00') + '.',
    bad_day: 'Pick a real date.',
    bad_due_date: 'Pick a real date for "due on".',
    bad_status: 'Pick Paid or Not paid yet.',
    category_required: 'Pick what it was for.',
    category_too_long: d => 'That is too long. Use at most ' + (d.max || 40) + ' characters.',
    bad_note: 'The note must be plain text.',
    note_too_long: d => 'The note can have at most ' + (d.max || 300) + ' characters.',
    bad_channel_id: 'That channel cannot be used. Pick another one.',
    channel_not_found: 'That channel is not in this workspace any more. Pick another one.',
    bad_team_id: 'That team cannot be used.',
    team_not_found: 'That team is not in this workspace any more.',
    bad_person_id: 'That person cannot be used. Pick another one.',
    person_not_found: 'That person is not in your list any more. Pick another one.',
    bad_client_id: 'That client cannot be used. Pick another one.',
    client_not_found: 'That client is not in your list any more. Pick another one.',
    person_only_money_out: 'A team member can only be picked for money that goes out.',
    unknown_field: d => 'The server did not accept the field "' + (d.field || '?') + '".',
    org_id_not_allowed: 'This could not be sent. Load the page again.',
    invalid_json: 'This could not be sent. Try again.',
    body_too_large: 'That is too much text. Make the note shorter.',
    nothing_to_change: 'Nothing was changed.',
    not_found: 'This does not exist any more. Load the page again.',
    entry_deleted: 'This entry was deleted. Bring it back first.',
    already_deleted: 'This entry is already deleted.',
    not_deleted: 'This entry is not deleted.',
    already_paid: 'This entry is already paid.',
    already_removed: 'This is already removed.',
    bad_currency: 'That is not a currency code. Use three letters, like USD.',
    currency_required: 'Pick the money you count in first.',
    currency_not_set: 'That currency is not one of your two. Change it in the money settings.',
    currency_in_use: d => 'You have entries in ' + (d.currency || 'that currency') + ', so it cannot be changed or removed.',
    same_currency: 'The second currency must be a different one.',
    rate_required: 'Type the rate between your two currencies.',
    bad_rate: 'Type the rate as a number, like 280 or 278.5.',
    bad_rate_per: 'The rate could not be saved. Try again.',
    bad_repeat: 'The repeat could not be saved. Try again.',
    bad_day_of_month: 'Pick a day between 1 and 31.',
    name_required: 'Type a name.',
    name_too_long: d => 'The name can have at most ' + (d.max || 60) + ' characters.',
    name_taken: 'That name is already in your list.',
    role_too_long: d => 'The role can have at most ' + (d.max || 40) + ' characters.',
    bad_from: 'Pick a start date.',
    bad_to: 'Pick an end date.',
    bad_range: 'The start date is after the end date.',
  };
  const LIMIT_WORD = { financePeople: 'team members', financeClients: 'clients', financeRepeats: 'repeating entries' };
  /** Put this page's sentence on an error (limit_reached for entries and the shared codes keep the sentence of js/api.js). */
  function nice(e) {
    if (e && e.code === 'limit_reached' && e.data && LIMIT_WORD[e.data.limit]) {
      e.message = 'You have reached the limit of ' + e.data.max + ' ' + LIMIT_WORD[e.data.limit] + '. Remove one you no longer need first.';
      e.hint = null;
    } else if (e && e.code && Object.prototype.hasOwnProperty.call(MSG, e.code)) {
      const m = MSG[e.code];
      e.message = typeof m === 'function' ? m(e.data || {}) : m;
    }
    return e;
  }

  /* ---------- dates ---------- */
  const pad = n => String(n).padStart(2, '0');
  const nowMonth = () => new Date().toISOString().slice(0, 7);          // "this month" is the UTC month
  const todayStr = () => new Date().toISOString().slice(0, 10);
  function shiftMonth(m, by) {
    const d = new Date(Date.UTC(Number(m.slice(0, 4)), Number(m.slice(5, 7)) - 1 + by, 1));
    return d.toISOString().slice(0, 7);
  }
  const maxMonth = () => shiftMonth(nowMonth(), 1);
  const lastDayOf = m => m + '-' + pad(new Date(Date.UTC(Number(m.slice(0, 4)), Number(m.slice(5, 7)), 0)).getUTCDate());
  const isMonth = m => /^\d{4}-(0[1-9]|1[0-2])$/.test(String(m || ''));
  const isDay = d => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(d || ''))) return false;
    const t = new Date(d + 'T00:00:00Z');
    return !isNaN(t) && t.toISOString().slice(0, 10) === d && d >= '2000-01-01' && d <= '2100-12-31';
  };
  const utc = (s, opts) => new Date(s + (s.length === 7 ? '-01' : '') + 'T00:00:00Z').toLocaleDateString('en-US', Object.assign({ timeZone: 'UTC' }, opts));
  const monthLong = m => utc(m, { month: 'long', year: 'numeric' });
  const monthName = m => utc(m, { month: 'long' });
  const monthShort = m => utc(m, { month: 'short' });
  const dayShort = d => (isDay(d) ? utc(d, { month: 'short', day: 'numeric' }) : String(d || ''));
  const dayNice = d => (d === todayStr() ? 'Today, ' + dayShort(d) : dayShort(d) + (d.slice(0, 4) !== todayStr().slice(0, 4) ? ', ' + d.slice(0, 4) : ''));
  const nth = n => n + (n % 10 === 1 && n !== 11 ? 'st' : n % 10 === 2 && n !== 12 ? 'nd' : n % 10 === 3 && n !== 13 ? 'rd' : 'th');

  /* ---------- money (display only, Intl.NumberFormat) ---------- */
  const formats = {};
  function formatter(currency, digits) {
    const key = currency + digits;
    if (formats[key]) return formats[key];
    const base = { style: 'currency', currency, minimumFractionDigits: digits, maximumFractionDigits: digits };
    let f;
    try { f = new Intl.NumberFormat('en-US', Object.assign({ currencyDisplay: 'narrowSymbol' }, base)); }
    catch (e) {
      try { f = new Intl.NumberFormat('en-US', base); }
      catch (e2) { f = { format: n => String(currency || '') + ' ' + Number(n).toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits }) }; }
    }
    return (formats[key] = f);
  }
  /** "1250.00" + a currency code -> the text. No cents when there are none; sign: 'in' (+), 'out' (−), or the value's own. */
  function cash(x, currency, sign) {
    const n = Number(x) || 0;
    if (!currency) return (n < 0 ? MINUS : '') + Math.abs(n).toLocaleString('en-US');
    const text = formatter(currency, Number.isInteger(n) ? 0 : 2).format(Math.abs(n)).replace(/ /g, ' ');
    return (sign === 'in' ? '+' : sign === 'out' ? MINUS : n < 0 ? MINUS : '') + text;
  }
  /** What the person typed -> "300.05" (two decimals exactly) or null. "1,200" is read as 1200; "12,5" is refused. */
  function cleanAmount(raw) {
    let s = String(raw || '').trim().replace(/\s+/g, '');
    if (/^\d{1,3}(,\d{3})+(\.\d{1,2})?$/.test(s)) s = s.replace(/,/g, '');
    if (!/^\d{1,10}(\.\d{1,2})?$/.test(s)) return null;
    const p = s.split('.');
    return String(Number(p[0])) + '.' + ((p[1] || '') + '00').slice(0, 2);
  }
  /** The saved rate in words: one unit of one currency = so many of the other. */
  function rateText(s) {
    if (!s || !s.second || !s.rate) return '';
    return s.ratePer === 'main' ? cash(1, s.currency) + ' = ' + cash(s.rate, s.second) : cash(1, s.second) + ' = ' + cash(s.rate, s.currency);
  }
  /** An amount in one of the two currencies -> about how much that is in the main one (shown while typing; the server decides). */
  function aboutMain(amount, currency, s) {
    const n = Number(amount), r = Number(s.rate);
    if (!(n > 0) || !(r > 0) || currency === s.currency) return null;
    return Math.round((s.ratePer === 'main' ? n / r : n * r) * 100) / 100;
  }

  /* ---------- small builders ---------- */
  /** el.replaceChildren without the trap: a null child would be printed as the word "null". Arrays are flattened. */
  const setKids = (el, ...kids) => el.replaceChildren(...kids.flat(2).filter(k => k != null && k !== false));
  const NS = 'http://www.w3.org/2000/svg';
  const DRAW = {
    repeat: ['m17 2 4 4-4 4', 'M3 11v-1a4 4 0 0 1 4-4h14', 'm7 22-4-4 4-4', 'M21 13v1a4 4 0 0 1-4 4H3'],
    hour: ['M5 22h14', 'M5 2h14', 'M17 22v-4.2a2 2 0 0 0-.6-1.4L12 12l-4.4 4.4a2 2 0 0 0-.6 1.4V22', 'M7 2v4.2a2 2 0 0 0 .6 1.4L12 12l4.4-4.4a2 2 0 0 0 .6-1.4V2'],
    user: ['M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2', 'M12 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8z'],
  };
  /** An icon: the three this page draws itself, any other from CV.ui. */
  function ico(name) {
    if (!DRAW[name]) return CV.ui.iconEl(name);
    const s = document.createElementNS(NS, 'svg');
    s.setAttribute('class', 'cv-ico');
    s.setAttribute('viewBox', '0 0 24 24');
    s.setAttribute('fill', 'none');
    s.setAttribute('stroke', 'currentColor');
    s.setAttribute('stroke-width', '2');
    s.setAttribute('stroke-linecap', 'round');
    s.setAttribute('stroke-linejoin', 'round');
    s.setAttribute('aria-hidden', 'true');
    DRAW[name].forEach(d => { const p = document.createElementNS(NS, 'path'); p.setAttribute('d', d); s.appendChild(p); });
    return s;
  }
  const badge = (name, tone) => CV.ui.h('span', { class: 'cv-fin-ico is-' + tone, 'aria-hidden': 'true' }, ico(name));

  /** Segmented control from the app's cv-seg. opts: [[value, label]] -> element with .set(value) */
  function seg(opts, value, onChange, label) {
    const h = CV.ui.h;
    const el = h('div', { class: 'cv-seg', role: 'group', 'aria-label': label || null });
    const btns = opts.map(o => {
      const b = h('button', { type: 'button', text: o[1], 'aria-pressed': String(o[0] === value), class: o[0] === value ? 'is-active' : null });
      b.addEventListener('click', () => { if (el.value === o[0]) return; el.set(o[0]); onChange(o[0]); });
      el.appendChild(b);
      return b;
    });
    el.value = value;
    el.set = v => { el.value = v; btns.forEach((b, i) => { const on = opts[i][0] === v; b.classList.toggle('is-active', on); b.setAttribute('aria-pressed', String(on)); }); };
    return el;
  }
  /** A row of pick-one chips. items: [{ value, label, add? }] -> element with .value, .set(v) */
  function picks(items, value, onPick, label) {
    const h = CV.ui.h;
    const el = h('div', { class: 'cv-fin-picks', role: 'group', 'aria-label': label || null });
    el.value = value;
    const paint = () => {
      setKids(el, ...items.map(it => {
        const on = !it.add && it.value === el.value;
        return h('button', { type: 'button', class: 'cv-fin-pick' + (on ? ' is-on' : '') + (it.add ? ' is-add' : ''), 'aria-pressed': it.add ? null : String(on), onClick: () => { if (it.add) return it.add(); el.value = it.value; paint(); onPick(it.value); } },
          on ? ico('check') : it.add ? ico('plus') : null, it.label);
      }));
    };
    el.set = v => { el.value = v; paint(); };
    el.items = list => { items = list; paint(); };
    paint();
    return el;
  }
  const field = (label, control, hint) => CV.ui.h('div', { class: 'cv-fin-field' }, label ? CV.ui.h('div', { class: 'cv-fin-q', text: label }) : null, control, hint ? CV.ui.h('div', { class: 'cv-fin-hint', text: hint }) : null);
  function switchRow(icon, title, hint, checked, onChange) {
    const h = CV.ui.h;
    const input = h('input', { type: 'checkbox', 'aria-label': title });
    input.checked = !!checked;
    const hintEl = h('span', { class: 'cv-fin-toggle-hint', text: hint });
    const row = h('label', { class: 'cv-fin-toggle' + (checked ? ' is-on' : '') }, ico(icon), h('span', { class: 'cv-fin-toggle-text' }, h('b', { text: title }), hintEl), h('span', { class: 'cv-switch' }, input, h('span')));
    input.addEventListener('change', () => { row.classList.toggle('is-on', input.checked); onChange(input.checked); });
    row.input = input;
    row.hint = t => { hintEl.textContent = t; };
    return row;
  }
  /** Save a blob as a file (the export). */
  function saveBlob(blob, name) {
    const url = URL.createObjectURL(blob);
    const a = CV.ui.h('a', { href: url, download: name, hidden: true });
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  }

  /* what an entry is, in the page's four plain words */
  const typeOf = e => (e.status === 'pending' ? 'pending' : e.personId ? 'team' : e.kind === 'income' ? 'in' : 'out');
  const TYPE = {
    in: { title: 'Money in', sub: 'AdSense, client, sponsor', icon: 'arrowDown', tone: 'in' },
    out: { title: 'Money out', sub: 'Tools, accounts, other costs', icon: 'arrowUp', tone: 'out' },
    team: { title: 'Pay team', sub: 'Editor, voice artist, writer', icon: 'user', tone: 'team' },
    pending: { title: 'Not paid yet', sub: 'Someone owes you, or you owe', icon: 'hour', tone: 'wait' },
  };
  const titleOf = e => e.note || e.personName || e.category;
  const targetOf = e => (e.channelTitle ? e.channelTitle : e.clientName ? 'Client: ' + e.clientName : 'Whole agency');

  /* ====================================================================== page ====================================================================== */
  async function render(el, params) {
    const ui = CV.ui, h = ui.h, api = CV.api;
    if (CV.isAdmin && !CV.isAdmin()) {
      el.appendChild(h('div', { class: 'cv-card cv-soon' }, ui.empty({ icon: 'lock', title: 'Admins only', text: 'You can only see your team\'s channels.', action: { label: 'Back to overview', href: '#/overview', icon: 'home' } })));
      return;
    }

    const q = (params && params.query) || {};
    const st = {
      view: q.view === 'year' ? 'year' : q.view === 'all' ? 'all' : 'month',
      month: isMonth(q.month) && q.month >= MIN_MONTH && q.month <= maxMonth() ? q.month : nowMonth(),
      year: 0, show: 'main',
      data: null,                  // the last GET /api/finance answer (also holds the pickers)
      list: { type: 'all', scope: 'month', target: '', person: '', q: '', page: 1 },
    };
    st.year = /^\d{4}$/.test(String(q.year || '')) && Number(q.year) >= 2000 && Number(q.year) <= Number(maxMonth().slice(0, 4)) ? Number(q.year) : Number(st.month.slice(0, 4));
    let loadNo = 0;
    const S = () => (st.data && st.data.settings) || { currency: null, second: null, rate: null, ratePer: null, needsSetup: true };
    /** money in the currency the totals are shown in */
    const shown = (x, sign) => cash(x, st.data && st.data.shown, sign);

    /* ---------- frame: toolbar + body ---------- */
    const prevBtn = h('button', { type: 'button', class: 'cv-fin-nav', 'aria-label': 'Earlier', title: 'Earlier' }, ui.iconEl('chevronLeft'));
    const nextBtn = h('button', { type: 'button', class: 'cv-fin-nav', 'aria-label': 'Later', title: 'Later' }, ui.iconEl('chevronRight'));
    const periodEl = h('div', { class: 'cv-fin-period', 'aria-live': 'polite' });
    const switcher = h('div', { class: 'cv-fin-switch' }, prevBtn, periodEl, nextBtn);
    const viewSeg = seg([['month', 'Month'], ['year', 'Year']], st.view === 'year' ? 'year' : 'month', v => { st.view = v; if (v === 'year') st.year = Number(st.month.slice(0, 4)); load(); }, 'Month or year');
    const curHost = h('div', { class: 'cv-fin-curhost' });
    const rateBtn = h('button', { type: 'button', class: 'cv-fin-rate', title: 'Currencies and rate', onClick: () => openSettings() });
    const exportBtn = ui.button('Export', { icon: 'download', onClick: () => ui.busy(exportBtn, doExport) });
    const bar = h('div', { class: 'cv-fin-bar' }, h('div', { class: 'cv-fin-bar-left' }, switcher, viewSeg), h('div', { class: 'cv-fin-bar-right' }, curHost, rateBtn, exportBtn));
    const body = h('div', { class: 'cv-fin-body' });
    const fab = h('button', { type: 'button', class: 'cv-btn cv-btn-primary cv-fin-fab', onClick: () => openAdd() }, ui.iconEl('plus'), 'Add entry');
    el.append(h('div', { class: 'cv-fin' }, bar, body, fab));

    prevBtn.addEventListener('click', () => step(-1));
    nextBtn.addEventListener('click', () => step(1));
    function step(by) {
      if (st.view === 'year') {
        const y = st.year + by;
        if (y < 2000 || y > Number(maxMonth().slice(0, 4))) return;
        st.year = y;
      } else {
        const m = shiftMonth(st.month, by);
        if (m < MIN_MONTH || m > maxMonth()) return;
        st.month = m; st.list.page = 1;
      }
      load();
    }
    function paintBar() {
      if (st.view === 'year') {
        periodEl.textContent = String(st.year);
        prevBtn.disabled = st.year <= 2000;
        nextBtn.disabled = st.year >= Number(maxMonth().slice(0, 4));
      } else {
        periodEl.textContent = monthLong(st.month);
        prevBtn.disabled = st.month <= MIN_MONTH;
        nextBtn.disabled = st.month >= maxMonth();
      }
      viewSeg.set(st.view === 'year' ? 'year' : 'month');
      const s = S();
      const ready = !s.needsSetup;
      rateBtn.hidden = exportBtn.hidden = !ready;
      fab.hidden = !ready;
      setKids(curHost);
      if (!ready) return;
      if (s.second) {
        curHost.appendChild(seg([['main', s.currency], ['second', s.second]], st.show, v => { st.show = v; load(); }, 'Show totals in'));
        setKids(rateBtn, h('span', { text: 'Rate' }), h('b', { text: rateText(s) }));
      } else {
        st.show = 'main';
        setKids(rateBtn, h('span', { text: 'Money' }), h('b', { text: s.currency }));
      }
    }

    /* ---------- loading ---------- */
    const showQ = () => (st.show === 'second' ? { show: 'second' } : {});
    async function load(quiet) {
      const no = ++loadNo;
      paintBar();
      if (!quiet) setKids(body, h('div', { class: 'cv-fin-skel' }, ui.skeleton('card', 3)));
      try {
        // the month answer carries the settings and the pickers: every view reads it first
        const d = await api.get('/api/finance', Object.assign({ month: st.month }, showQ()));
        if (no !== loadNo || !body.isConnected) return null;
        st.data = d;
        if (d.repeatsAdded) ui.toast(d.repeatsAdded === 1 ? '1 repeating entry was added for this month.' : d.repeatsAdded + ' repeating entries were added.', 'info');
        paintBar();
        if (d.settings.needsSetup) paintSetup();
        else if (st.view === 'year') {
          const y = await api.get('/api/finance/year', Object.assign({ year: st.year }, showQ()));
          if (no !== loadNo || !body.isConnected) return null;
          paintYear(y);
        } else if (st.view === 'all') await paintAll(no);
        else if (d.isEmpty) paintEmpty();
        else paintMonth(d);
        return d;
      } catch (e) {
        if (no !== loadNo || !body.isConnected) return null;
        setKids(body, h('div', { class: 'cv-card' }, ui.errorState(nice(e), () => load())));
        return null;
      }
    }

    /* ---------- pieces of the home screen ---------- */
    function hero(label, totals, change, other, versus) {
      const inN = Number(totals.income) || 0, outN = Number(totals.expense) || 0, top = Math.max(inN, outN, 1);
      const w = n => Math.max(n > 0 ? 2 : 0, Math.round(100 * n / top)) + '%';
      const sub = h('div', { class: 'cv-fin-hero-sub' });
      if (change) {
        sub.appendChild(h('span', { class: 'cv-fin-hero-chip is-' + change.dir }, ui.iconEl(change.dir === 'down' ? 'arrowDown' : 'arrowUp'), Math.abs(change.pct) + '% vs ' + versus));
      }
      if (other) sub.appendChild(h('span', { text: 'about ' + cash(Math.round(Number(other.net)), other.currency) }));
      return h('section', { class: 'cv-fin-hero' },
        h('div', { class: 'cv-fin-hero-main' },
          h('div', { class: 'cv-fin-hero-label', text: label }),
          h('div', { class: 'cv-fin-hero-big', text: shown(totals.net) }),
          sub),
        h('div', { class: 'cv-fin-io' },
          h('div', {}, h('div', { class: 'cv-fin-io-top' }, h('span', { text: 'Money in' }), h('span', { text: shown(totals.income) })), h('div', { class: 'cv-fin-io-track is-in' }, h('i', { style: { width: w(inN) } }))),
          h('div', {}, h('div', { class: 'cv-fin-io-top' }, h('span', { text: 'Money out' }), h('span', { text: shown(totals.expense) })), h('div', { class: 'cv-fin-io-track is-out' }, h('i', { style: { width: w(outN) } })))));
    }
    const quickAdd = () => h('div', { class: 'cv-fin-quick' }, ['in', 'out', 'team', 'pending'].map(t =>
      h('button', { type: 'button', class: 'cv-fin-quick-btn', onClick: () => openAdd({ type: t }) }, badge(TYPE[t].icon, TYPE[t].tone),
        h('span', { class: 'cv-fin-quick-text' }, h('b', { text: TYPE[t].title }), h('small', { text: t === 'in' ? 'AdSense, client, sponsor' : t === 'out' ? 'Tools, accounts, other' : t === 'team' ? 'Editor, voice, writer' : 'To receive or to pay' })))));
    function breakdown(title, small, rows, tone, labelOf) {
      const card = h('section', { class: 'cv-card cv-fin-card cv-fin-bd-card is-' + tone }, h('h2', { class: 'cv-fin-card-title' }, title, h('small', { text: small })));
      if (!rows.length) card.appendChild(h('div', { class: 'cv-fin-none', text: tone === 'in' ? 'No money came in this month yet.' : 'Nothing went out this month yet.' }));
      rows.slice(0, 6).forEach(r => card.appendChild(h('div', { class: 'cv-fin-bd-row' },
        h('span', { class: 'cv-fin-bd-name', text: labelOf(r), title: labelOf(r) }),
        h('div', { class: 'cv-fin-bd-track' }, h('i', { style: { width: r.pct + '%' } })),
        h('span', { class: 'cv-fin-bd-val', text: shown(r.total) }))));
      if (rows.length > 6) card.appendChild(h('div', { class: 'cv-fin-none', text: '+ ' + (rows.length - 6) + ' smaller ones. See all for the full list.' }));
      return card;
    }
    const itemLine = e => (e.personName || e.clientName || e.note || e.category) + ' ' + cash(e.amount, e.currency) + (e.dueDate ? ' due ' + dayShort(e.dueDate) : '');
    function miniCard(kind, icon, label, total, text, onClick, extra) {
      return h('button', { type: 'button', class: 'cv-card cv-fin-mini is-' + kind, onClick },
        h('span', { class: 'cv-fin-mini-label' }, ico(icon), label, extra || null),
        h('span', { class: 'cv-fin-mini-num', text: total }),
        h('span', { class: 'cv-fin-mini-text', text }));
    }
    function pendingCard(kind, block) {
      const receive = kind === 'receive';
      const lines = block.items.slice(0, 2).map(itemLine);
      const text = !block.count ? (receive ? 'Nobody owes you anything.' : 'You owe nothing.') : lines.join(' · ') + (block.count > 2 ? ', +' + (block.count - 2) + ' more' : '');
      const late = block.overdue ? h('span', { class: 'cv-chip cv-chip-danger cv-fin-late', text: block.overdue + ' overdue' }) : null;
      return miniCard(kind, receive ? 'arrowDown' : 'arrowUp', receive ? 'To receive' : 'To pay', shown(block.total), text, () => openList({ type: 'pending', scope: 'all' }), late);
    }
    function repeatsCard(r) {
      const text = !r.count ? 'Salaries and tool bills can add themselves each month.'
        : r.active + (r.active === 1 ? ' fixed cost' : ' fixed costs') + (r.next ? ' · next: ' + r.next.label + ' ' + cash(r.next.amount, r.next.currency) + ' on ' + dayShort(r.next.day) : '') + (r.count > r.active ? ' · ' + (r.count - r.active) + ' paused' : '');
      return miniCard('repeat', 'repeat', 'Repeats every month', shown(r.monthlyOut), text, () => openRepeats());
    }

    /** One entry as a row (home "Latest entries", the See all list, the deleted list). */
    function entryRow(e, opts) {
      opts = opts || {};
      const t = typeOf(e), T = TYPE[t === 'pending' ? (e.personId ? 'team' : e.kind === 'income' ? 'in' : 'out') : t];
      const main = st.data && st.data.currency;
      const bits = [dayNice(e.day).replace(/^Today, .*/, 'Today'), targetOf(e)];
      if (titleOf(e) !== e.category) bits.push(e.category);
      if (e.repeatId) bits.push('repeats');
      const side = h('span', { class: 'cv-fin-row-side' },
        h('b', { class: 'cv-fin-row-amt is-' + (e.kind === 'income' ? 'in' : 'out'), text: cash(e.amount, e.currency, e.kind === 'income' ? 'in' : 'out') }),
        e.currency !== main ? h('small', { text: cash(e.amountMain, main) }) : null);
      const chip = e.status === 'pending'
        ? h('span', { class: 'cv-chip ' + (e.overdue ? 'cv-chip-danger' : e.kind === 'income' ? 'cv-chip-info' : 'cv-chip-warn') + ' cv-fin-row-chip', text: (e.kind === 'income' ? 'To receive' : 'To pay') + (e.dueDate ? ' · ' + dayShort(e.dueDate) : '') + (e.overdue ? ' · overdue' : '') })
        : null;
      const open = h('button', { type: 'button', class: 'cv-fin-row-main', title: 'Open this entry', onClick: () => (opts.deleted ? null : openEdit(e)) },
        badge(e.status === 'pending' ? 'hour' : T.icon, e.status === 'pending' ? 'wait' : T.tone),
        h('span', { class: 'cv-fin-row-text' }, h('b', { text: titleOf(e) }), h('small', { text: bits.join(' · ') })),
        chip, side);
      const row = h('div', { class: 'cv-fin-row' }, open);
      if (opts.deleted) {
        const btn = ui.button('Bring back', { size: 'sm', icon: 'undo', onClick: () => ui.busy(btn, async () => { try { await api.post('/api/finance/entries/' + encodeURIComponent(e.id) + '/restore'); ui.toast('The entry is back.', 'success'); opts.after(); } catch (err) { ui.toast(nice(err)); } }) });
        row.appendChild(btn);
      } else if (e.status === 'pending') {
        const btn = ui.button(e.kind === 'income' ? 'Got it' : 'Paid', { size: 'sm', icon: 'check', onClick: () => ui.busy(btn, () => markPaid(e)) });
        btn.title = 'Mark as paid today';
        row.appendChild(btn);
      }
      return row;
    }
    async function markPaid(e) {
      try {
        await api.post('/api/finance/entries/' + encodeURIComponent(e.id) + '/paid', {});
        ui.toast(e.kind === 'income' ? 'Marked as received.' : 'Marked as paid.', 'success');
        await load(true);
      } catch (err) { ui.toast(nice(err)); }
    }

    /* ---------- home: one month ---------- */
    function paintMonth(d) {
      const thisOne = d.month === nowMonth();
      const latest = h('section', { class: 'cv-card cv-fin-card cv-fin-latest' },
        h('div', { class: 'cv-fin-card-head' }, h('h2', { class: 'cv-fin-card-title' }, 'Latest entries', h('small', { text: d.entryCount + (d.entryCount === 1 ? ' entry' : ' entries') + ' in ' + monthName(d.month) })),
          h('button', { type: 'button', class: 'cv-fin-link', text: 'See all', onClick: () => openList({ type: 'all', scope: 'month' }) })),
        d.entries.length ? h('div', { class: 'cv-fin-rows' }, d.entries.slice(0, 5).map(e => entryRow(e))) : h('div', { class: 'cv-fin-none', text: 'Nothing was added in ' + monthName(d.month) + '.' }));
      const profitRows = d.byChannel.filter(r => r.channelId).map(r => ({ name: r.title || 'A channel', net: r.net }))
        .concat(d.byClient.map(r => ({ name: 'Client: ' + (r.name || '?'), net: r.net })))
        .concat(d.byChannel.filter(r => !r.channelId).map(r => ({ name: 'Whole agency (no channel)', net: r.net, quiet: true })));
      const profit = h('section', { class: 'cv-card cv-fin-card cv-fin-profit' },
        h('div', { class: 'cv-fin-card-head' }, h('h2', { class: 'cv-fin-card-title' }, 'Profit per channel and client', h('small', { text: 'Money in minus money out' })),
          h('button', { type: 'button', class: 'cv-fin-link', text: 'Team and clients', onClick: () => openPeople() })),
        profitRows.length ? h('div', { class: 'cv-fin-profit-rows' }, profitRows.map(r => h('div', { class: 'cv-fin-profit-row' + (r.quiet ? ' is-quiet' : '') }, h('span', { text: r.name }), h('b', { class: Number(r.net) < 0 ? 'is-out' : 'is-in', text: (Number(r.net) > 0 ? '+' : '') + shown(r.net) }))))
          : h('div', { class: 'cv-fin-none', text: 'Pick a channel or a client when you add an entry to see its profit here.' }));
      setKids(body, 
        hero(thisOne ? 'Agency profit this month' : 'Agency profit in ' + monthLong(d.month), d.totals, d.change, d.other, monthName(d.prev.month)),
        quickAdd(),
        h('div', { class: 'cv-fin-two' },
          breakdown('Where it came from', 'Money in', d.cameFrom, 'in', r => (r.type === 'client' ? 'Client: ' + (r.label || '?') : r.label || 'A channel')),
          breakdown('Where it went', 'Money out', d.wentTo, 'out', r => (r.type === 'team' ? 'Team payouts' : r.label))),
        h('div', { class: 'cv-fin-three' }, pendingCard('receive', d.pending.receive), pendingCard('pay', d.pending.pay), repeatsCard(d.repeats)),
        latest, profit);
    }

    /* ---------- a workspace that has not chosen its money yet ---------- */
    function paintSetup() {
      let main = '', second = '';
      const err = h('div', { class: 'cv-fin-err', role: 'alert', hidden: true });
      const otherMain = h('input', { class: 'cv-input cv-fin-code', maxlength: '3', placeholder: 'Other code', 'aria-label': 'Another currency code', autocomplete: 'off' });
      const rate = h('input', { class: 'cv-input cv-fin-rate-input', inputmode: 'decimal', placeholder: 'e.g. 280', 'aria-label': 'Rate', autocomplete: 'off' });
      const rateRow = h('div', { class: 'cv-fin-rate-row' });
      const secondHost = h('div', {});
      const paintSecond = () => {
        const list = [{ value: '', label: 'No, only one' }].concat(OFFER.filter(c => c !== main).slice(0, 5).map(c => ({ value: c, label: c })));
        setKids(secondHost, picks(list, second, v => { second = v; paintRate(); }, 'Second currency'));
      };
      const paintRate = () => {
        rateRow.hidden = !second || !main;
        if (!rateRow.hidden) setKids(rateRow, h('span', { text: '1 ' + second + ' =' }), rate, h('span', { text: main }));
      };
      const mainPicks = picks(OFFER.slice(0, 6).map(c => ({ value: c, label: c })), '', v => { main = v; otherMain.value = ''; if (second === main) second = ''; paintSecond(); paintRate(); }, 'Main currency');
      otherMain.addEventListener('input', () => { const c = otherMain.value.trim().toUpperCase(); if (c.length === 3) { main = c; mainPicks.set(''); if (second === main) second = ''; paintSecond(); paintRate(); } });
      const start = ui.button('Start', { kind: 'primary', icon: 'check', onClick: () => ui.busy(start, async () => {
        err.hidden = true;
        if (!main) { err.textContent = 'Pick the money you count in.'; err.hidden = false; return; }
        const bodyOut = { currency: main };
        if (second) { bodyOut.second = second; bodyOut.rate = rate.value.trim(); bodyOut.ratePer = 'second'; }
        try { await api.put('/api/finance/settings', bodyOut); await load(); }
        catch (e) { err.textContent = nice(e).message; err.hidden = false; }
      }) });
      paintSecond(); paintRate();
      setKids(body, h('section', { class: 'cv-card cv-fin-first' },
        h('div', { class: 'cv-fin-first-head' }, badge('wallet', 'acc'), h('div', {}, h('h2', { class: 'cv-fin-first-title', text: 'Set up your money book' }), h('p', { class: 'cv-fin-first-text', text: 'Two quick questions, then you can add your first entry.' }))),
        field('Which money do you count in?', h('div', { class: 'cv-fin-inline' }, mainPicks, otherMain), 'Your totals are shown in this currency.'),
        field('Do you also get paid or pay in another currency?', secondHost, 'For example AdSense that arrives in dollars. You can add or change this later.'),
        rateRow, err, h('div', { class: 'cv-fin-first-actions' }, start)));
    }

    /* ---------- a workspace with a currency and nothing else ---------- */
    function paintEmpty() {
      const starters = [
        ['Add a subscription', 'A tool you pay every month', 'repeat', { type: 'out', category: 'Tools & subscriptions', repeat: true }],
        ['Add a team member\'s pay', 'An editor, voice artist or writer', 'user', { type: 'team', repeat: true }],
        ['Add this month\'s AdSense', 'What a channel earned', 'arrowDown', { type: 'in', category: 'AdSense' }],
      ];
      setKids(body, 
        h('section', { class: 'cv-card cv-fin-first' },
          h('div', { class: 'cv-fin-first-head' }, badge('wallet', 'acc'), h('div', {}, h('h2', { class: 'cv-fin-first-title', text: 'Start your money book' }),
            h('p', { class: 'cv-fin-first-text', text: 'Add what comes in and what goes out. You will see your profit, who still owes you and what you pay every month.' }))),
          h('div', { class: 'cv-fin-starters' }, starters.map(s => h('button', { type: 'button', class: 'cv-fin-starter', onClick: () => openAdd(s[3]) }, badge(s[2], 'acc'), h('span', {}, h('b', { text: s[0] }), h('small', { text: s[1] })), ui.iconEl('chevronRight'))))),
        h('div', { class: 'cv-fin-or', text: 'or pick what happened' }),
        quickAdd());
    }

    /* ---------- year ---------- */
    function paintYear(y) {
      const top = Math.max(1, ...y.months.map(m => Math.max(Number(m.income), Number(m.expense))));
      const hgt = v => Math.max(Number(v) > 0 ? 2 : 0, Math.round(100 * Number(v) / top)) + '%';
      const go = m => { st.view = 'month'; st.month = m; load(); };
      const chart = h('div', { class: 'cv-fin-year-chart' }, y.months.map(m => h('button', { type: 'button', class: 'cv-fin-year-col', title: monthLong(m.month) + ': in ' + shown(m.income) + ', out ' + shown(m.expense), onClick: () => go(m.month) },
        h('span', { class: 'cv-fin-year-bars' }, h('i', { class: 'is-in', style: { height: hgt(m.income) } }), h('i', { class: 'is-out', style: { height: hgt(m.expense) } })),
        h('small', { text: monthShort(m.month) }))));
      const table = h('div', { class: 'cv-fin-year-table' },
        h('div', { class: 'cv-fin-year-row is-head' }, h('span', { text: 'Month' }), h('span', { text: 'Money in' }), h('span', { text: 'Money out' }), h('span', { text: 'Profit' })),
        y.months.map(m => h('button', { type: 'button', class: 'cv-fin-year-row', onClick: () => go(m.month) },
          h('span', { text: monthName(m.month) }), h('span', { text: shown(m.income) }), h('span', { text: shown(m.expense) }), h('b', { class: Number(m.net) < 0 ? 'is-out' : Number(m.net) > 0 ? 'is-in' : null, text: shown(m.net) }))),
        h('div', { class: 'cv-fin-year-row is-total' }, h('span', { text: 'Whole year' }), h('span', { text: shown(y.totals.income) }), h('span', { text: shown(y.totals.expense) }), h('b', { text: shown(y.totals.net) })));
      setKids(body, 
        hero('Agency profit in ' + y.year, y.totals, null, null, ''),
        h('section', { class: 'cv-card cv-fin-card' }, h('div', { class: 'cv-fin-card-head' }, h('h2', { class: 'cv-fin-card-title' }, 'Month by month', h('small', { text: 'Tap a month to open it' })),
          h('div', { class: 'cv-fin-legend' }, h('span', { class: 'is-in', text: 'Money in' }), h('span', { class: 'is-out', text: 'Money out' }))), chart, table));
    }

    /* ---------- see all ---------- */
    function openList(preset) {
      Object.assign(st.list, { type: 'all', scope: 'month', target: '', person: '', q: '', page: 1 }, preset || {});
      st.view = 'all';
      load();
    }
    async function paintAll(no) {
      const L = st.list, d = st.data;
      const query = { limit: PAGE, page: L.page };
      if (L.scope === 'month') query.month = st.month;
      if (L.type !== 'all') query.type = L.type;
      if (L.target === 'agency') query.target = 'agency';
      else if (L.target.indexOf('ch:') === 0) query.channelId = L.target.slice(3);
      else if (L.target.indexOf('cl:') === 0) query.clientId = L.target.slice(3);
      if (L.person) query.personId = L.person;
      if (L.q) query.q = L.q;
      const res = await api.get('/api/finance/entries', query);
      if (no !== loadNo || !body.isConnected) return;
      const again = patch => { Object.assign(L, { page: 1 }, patch); load(true); };
      const back = h('button', { type: 'button', class: 'cv-fin-link cv-fin-back', onClick: () => { st.view = 'month'; load(); } }, ui.iconEl('chevronLeft'), 'Back to ' + monthName(st.month));
      const types = picks([['all', 'All'], ['in', 'Money in'], ['out', 'Money out'], ['team', 'Team'], ['pending', 'Not paid yet']].map(x => ({ value: x[0], label: x[1] })), L.type, v => again({ type: v }), 'Kind of entry');
      const scope = seg([['month', monthName(st.month)], ['all', 'All time']], L.scope, v => again({ scope: v }), 'Which time');
      const target = h('select', { class: 'cv-select cv-fin-filter', 'aria-label': 'For' },
        h('option', { value: '', text: 'Everything' }), h('option', { value: 'agency', text: 'Whole agency' }),
        d.channels.map(c => h('option', { value: 'ch:' + c.id, text: c.title })), d.clients.map(c => h('option', { value: 'cl:' + c.id, text: 'Client: ' + c.name })));
      target.value = L.target;
      target.addEventListener('change', () => again({ target: target.value }));
      const person = h('select', { class: 'cv-select cv-fin-filter', 'aria-label': 'Team member' }, h('option', { value: '', text: 'Everyone' }), d.people.map(p => h('option', { value: p.id, text: p.name })));
      person.value = L.person;
      person.addEventListener('change', () => again({ person: person.value }));
      const search = h('input', { class: 'cv-input cv-fin-search', type: 'search', placeholder: 'Search notes', 'aria-label': 'Search notes', value: L.q });
      let timer = 0;
      search.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(() => { if (search.isConnected) again({ q: search.value.trim() }); }, 350); });
      const first = (res.page - 1) * res.limit;
      const foot = h('div', { class: 'cv-fin-pager' },
        h('span', { class: 'cv-fin-count', text: res.total ? (first + 1) + '–' + (first + res.entries.length) + ' of ' + res.total : '' }),
        res.page > 1 ? ui.button('Newer', { size: 'sm', onClick: () => { L.page -= 1; load(true); } }) : null,
        res.page < res.pages ? ui.button('Older', { size: 'sm', onClick: () => { L.page += 1; load(true); } }) : null,
        h('span', { class: 'cv-fin-spacer' }),
        L.scope === 'month' ? h('button', { type: 'button', class: 'cv-fin-link', text: 'Deleted entries', onClick: () => openDeleted() }) : null);
      const list = res.entries.length ? h('div', { class: 'cv-fin-rows' }, res.entries.map(e => entryRow(e)))
        : h('div', { class: 'cv-fin-none cv-fin-none-big', text: L.type === 'pending' ? 'Nothing is waiting to be paid.' : 'No entries match.' });
      const hadFocus = document.activeElement && document.activeElement.classList.contains('cv-fin-search');
      setKids(body, 
        h('div', { class: 'cv-fin-all-head' }, back, h('h2', { class: 'cv-fin-all-title', text: 'All entries' }), h('span', { class: 'cv-fin-spacer' }), ui.button('Add entry', { kind: 'primary', icon: 'plus', onClick: () => openAdd() })),
        h('section', { class: 'cv-card cv-fin-card cv-fin-all' }, h('div', { class: 'cv-fin-filters' }, types, h('div', { class: 'cv-fin-filters-row' }, scope, target, person, search)), list, foot));
      if (hadFocus) { search.focus(); search.setSelectionRange(search.value.length, search.value.length); }
    }

    async function openDeleted() {
      const host = h('div', { class: 'cv-fin-rows' }, ui.skeleton('card', 1));
      const m = ui.modal({ title: 'Deleted entries of ' + monthLong(st.month), body: host, actions: [{ label: 'Close' }] });
      m.el.classList.add('cv-fin-dialog');
      const fill = async () => {
        try {
          const d = await api.get('/api/finance', { month: st.month, deleted: 1 });
          const rows = (d.deleted || []).map(e => entryRow(e, { deleted: true, after: () => { fill(); load(true); } }));
          setKids(host, ...(rows.length ? rows : [h('div', { class: 'cv-fin-none', text: 'Nothing was deleted in this month.' })]));
        } catch (e) { setKids(host, ui.errorState(nice(e), fill)); }
      };
      fill();
    }

    /* ---------- export ---------- */
    async function doExport() {
      const from = st.view === 'year' ? st.year + '-01-01' : st.month + '-01';
      const to = st.view === 'year' ? st.year + '-12-31' : lastDayOf(st.month);
      const name = 'finance-' + from + '_' + to + '.csv';
      try {
        if (CV.mock && CV.mock.on) {
          const res = await api.get('/api/finance/export', { from, to });
          saveBlob(new Blob([res.csv], { type: 'text/csv;charset=utf-8' }), res.filename || name);
        } else {
          const res = await fetch('/api/finance/export?from=' + encodeURIComponent(from) + '&to=' + encodeURIComponent(to), { credentials: 'same-origin', cache: 'no-store' });
          if (!res.ok) {
            let data = {};
            try { data = await res.json(); } catch (e) { /* not JSON */ }
            const err = new Error('The export did not work. Try again.');
            err.status = res.status; err.code = data.error; err.data = data;
            throw err;
          }
          saveBlob(await res.blob(), name);
        }
        ui.toast('Saved ' + name, 'success');
      } catch (e) { ui.toast(nice(e)); }
    }

    /* ====================================================================== the entry form ====================================================================== */
    /**
     * The form of the add sheet (step 2) and of the edit dialog.
     * o: { type: 'in' | 'out' | 'team' | 'pending', entry (edit), preset: { category, repeat, amount, currency, channelId, clientId, personId, note } }
     * -> { node, read() -> the request body or null (the problem is shown), repeatOn() }
     */
    function entryForm(o) {
      const d = st.data, s = S(), e = o.entry || null, pre = o.preset || {};
      const f = {
        kind: e ? e.kind : o.type === 'in' ? 'income' : o.type === 'pending' ? (pre.kind || 'income') : 'expense',
        currency: (e && e.currency) || pre.currency || s.currency,
        category: e ? e.category : pre.category || '',
        person: e ? e.personId : pre.personId || null,
        target: e ? (e.channelId ? 'ch:' + e.channelId : e.clientId ? 'cl:' + e.clientId : '') : pre.channelId ? 'ch:' + pre.channelId : pre.clientId ? 'cl:' + pre.clientId : '',
        pending: e ? e.status === 'pending' : o.type === 'pending',
        repeat: !e && !!pre.repeat,
        day: e ? e.day : todayStr(),
        due: e ? e.dueDate || '' : '',
      };
      const err = h('div', { class: 'cv-fin-err', role: 'alert', hidden: true });
      const fail = (text, focusEl) => { err.textContent = text; err.hidden = false; if (focusEl && focusEl.focus) focusEl.focus(); return null; };

      /* amount + currency */
      const sign = h('span', { class: 'cv-fin-amt-sign' });
      const amount = h('input', { class: 'cv-fin-amt-input', inputmode: 'decimal', autocomplete: 'off', placeholder: '0', 'aria-label': 'Amount', value: e ? String(Number(e.amount)) : pre.amount ? String(Number(pre.amount)) : '' });
      const counts = h('div', { class: 'cv-fin-counts' });
      const paintCounts = () => {
        sign.textContent = f.kind === 'income' ? '+' : MINUS;
        sign.className = 'cv-fin-amt-sign is-' + (f.kind === 'income' ? 'in' : 'out');
        setKids(counts);
        if (!s.second) return;
        if (f.currency === s.currency) { counts.appendChild(h('span', { class: 'cv-muted', text: 'Paid in ' + s.second + ' instead? Tap ' + s.second + '.' })); return; }
        const typed = cleanAmount(amount.value);
        const about = typed ? aboutMain(typed, f.currency, s) : null;
        if (e && e.currency === f.currency) counts.appendChild(h('span', {}, 'Counts as ', h('b', { text: cash(typed ? Math.round(Number(typed) * Number(e.rate) * 100) / 100 : e.amountMain, s.currency) }), ' at the rate it was saved with'));
        else counts.appendChild(h('span', {}, 'Counts as ', h('b', { text: about == null ? cash(0, s.currency) : cash(about, s.currency) }), ' at ' + rateText(s)));
        if (!e) counts.appendChild(h('button', { type: 'button', class: 'cv-fin-link', text: 'Change rate', onClick: () => openSettings(() => paintCounts()) }));
      };
      amount.addEventListener('input', () => { err.hidden = true; paintCounts(); });
      const curSeg = s.second ? seg([[s.currency, s.currency], [s.second, s.second]], f.currency, v => { f.currency = v; paintCounts(); }, 'Currency') : h('span', { class: 'cv-fin-cur-one', text: s.currency });
      const amountBox = h('div', { class: 'cv-fin-amt' }, h('div', { class: 'cv-fin-amt-top' }, h('label', { class: 'cv-fin-amt-num' }, sign, amount), curSeg), counts);

      /* who (pay team; optional for "I owe someone") */
      const whoHost = h('div', {});
      const paintWho = () => {
        const showWho = o.type === 'team' || (f.kind === 'expense' && (o.type === 'pending' || f.person));
        setKids(whoHost);
        if (!showWho) { if (f.kind === 'income') f.person = null; return; }
        const list = d.people.slice();
        if (e && e.personId && !list.some(p => p.id === e.personId)) list.push({ id: e.personId, name: e.personName || 'Removed person', role: '' });
        const items = list.map(p => ({ value: p.id, label: p.name }));
        if (o.type !== 'team') items.unshift({ value: null, label: 'Nobody from the team' });
        items.push({ label: 'New person', add: () => newPerson() });
        whoHost.appendChild(field(o.type === 'team' ? 'Who?' : 'Who do you owe? (optional)', picks(items, f.person, v => {
          f.person = v;
          const p = d.people.find(x => x.id === v);
          if (p && p.role && !f.category) { f.category = p.role; paintWhat(); }
          if (p && p.pay && !amount.value) { amount.value = String(Number(p.pay)); if (p.payCurrency && (p.payCurrency === s.currency || p.payCurrency === s.second)) { f.currency = p.payCurrency; if (curSeg.set) curSeg.set(f.currency); } paintCounts(); }
          paintWhat();
        }, 'Team member')));
      };
      function newPerson() {
        const name = h('input', { class: 'cv-input', placeholder: 'Name, e.g. Editor A', maxlength: '60', 'aria-label': 'Name' });
        const role = h('select', { class: 'cv-select', 'aria-label': 'Role' }, d.categories.team.map(r => h('option', { value: r, text: r })));
        const add = ui.button('Add', { kind: 'primary', size: 'sm', onClick: () => ui.busy(add, async () => {
          try {
            const res = await api.post('/api/finance/people', { name: name.value, role: role.value });
            d.people.push(res.person);
            f.person = res.person.id;
            if (!f.category) f.category = res.person.role;
            err.hidden = true;
            paintWho(); paintWhat();
          } catch (ex) { fail(nice(ex).message, name); }
        }) });
        setKids(whoHost, field('New team member', h('div', { class: 'cv-fin-inline' }, name, role, add, ui.button('Cancel', { kind: 'ghost', size: 'sm', onClick: paintWho }))));
        name.focus();
      }

      /* what for */
      const whatHost = h('div', {});
      const custom = h('input', { class: 'cv-input', placeholder: 'Type what it was for', maxlength: '40', 'aria-label': 'What it was for' });
      custom.addEventListener('input', () => { f.category = custom.value.trim(); });
      const paintWhat = () => {
        const base = f.kind === 'income' ? d.categories.income : (o.type === 'team' || f.person) ? d.categories.team : d.categories.expense;
        const list = base.slice();
        // the ones this workspace used lately come first after the suggestions
        d.recent.forEach(r => { if (r.kind === f.kind && !!r.personId === !!((o.type === 'team') || f.person) && !list.includes(r.category) && list.length < 8) list.push(r.category); });
        const known = list.includes(f.category);
        const items = list.map(c => ({ value: c, label: c }));
        items.push({ value: '\n', label: 'Something else' });
        const row = picks(items, known ? f.category : f.category || custom.isConnected ? '\n' : '', v => {
          if (v === '\n') { f.category = custom.value.trim(); paintWhat(); custom.focus(); } else { f.category = v; custom.value = ''; paintWhat(); }
          err.hidden = true;
        }, 'What for');
        const other = !known && (row.value === '\n');
        if (other && !custom.value) custom.value = f.category;
        setKids(whatHost, field('What for?', row), other ? custom : null);
      };
      const note = h('input', { class: 'cv-input', maxlength: '300', 'aria-label': 'Note', placeholder: f.kind === 'income' ? 'Note (optional), e.g. November payout' : o.type === 'team' ? 'Note (optional), e.g. 8 videos' : 'Name (optional), e.g. the tool or shop', value: e ? e.note : pre.note || '' });

      /* for which channel / client */
      const forHost = h('div', {});
      let moreOpen = false;
      const paintFor = () => {
        const chosen = f.target.indexOf('ch:') === 0 ? f.target.slice(3) : null;
        const lately = d.cameFrom.filter(r => r.type === 'channel').map(r => r.id);
        const sorted = d.channels.slice().sort((a, b) => (lately.indexOf(a.id) < 0 ? 99 : lately.indexOf(a.id)) - (lately.indexOf(b.id) < 0 ? 99 : lately.indexOf(b.id)));
        let chans = sorted.slice(0, 3);
        const picked = chosen ? d.channels.find(c => c.id === chosen) || (e && e.channelId === chosen ? { id: chosen, title: e.channelTitle || 'Removed channel' } : null) : null;
        if (picked && !chans.some(c => c.id === picked.id)) chans = chans.slice(0, 2).concat([picked]);
        const items = [{ value: '', label: 'Whole agency' }].concat(chans.map(c => ({ value: 'ch:' + c.id, label: c.title })));
        if (d.channels.length > chans.length) items.push({ label: 'More', add: () => { moreOpen = !moreOpen; paintFor(); } });
        const clientList = d.clients.slice();
        if (e && e.clientId && !clientList.some(c => c.id === e.clientId)) clientList.push({ id: e.clientId, name: e.clientName || 'Removed client' });
        clientList.forEach(c => items.push({ value: 'cl:' + c.id, label: 'Client: ' + c.name }));
        items.push({ label: 'New client', add: () => newClient() });
        const row = picks(items, f.target, v => { f.target = v; moreOpen = false; paintFor(); }, 'For');
        let more = null;
        if (moreOpen) {
          more = h('select', { class: 'cv-select', 'aria-label': 'All channels' }, h('option', { value: '', text: 'Pick a channel' }), d.channels.map(c => h('option', { value: 'ch:' + c.id, text: c.title })));
          more.addEventListener('change', () => { if (more.value) { f.target = more.value; moreOpen = false; paintFor(); } });
        }
        setKids(forHost, field('For which channel or client?', row), more);
      };
      function newClient() {
        const name = h('input', { class: 'cv-input', placeholder: 'Client name', maxlength: '60', 'aria-label': 'Client name' });
        const add = ui.button('Add', { kind: 'primary', size: 'sm', onClick: () => ui.busy(add, async () => {
          try {
            const res = await api.post('/api/finance/clients', { name: name.value });
            d.clients.push(res.client);
            f.target = 'cl:' + res.client.id;
            err.hidden = true;
            paintFor();
          } catch (ex) { fail(nice(ex).message, name); }
        }) });
        setKids(forHost, field('New client', h('div', { class: 'cv-fin-inline' }, name, add, ui.button('Cancel', { kind: 'ghost', size: 'sm', onClick: paintFor }))));
        name.focus();
      }

      /* switches: repeat, not paid yet (+ due date), the date */
      const dayInput = h('input', { class: 'cv-input', type: 'date', value: f.day, min: '2000-01-01', max: '2100-12-31', 'aria-label': 'Date' });
      const dueInput = h('input', { class: 'cv-input', type: 'date', value: f.due, min: '2000-01-01', max: '2100-12-31', 'aria-label': 'Due on' });
      const dueRow = field('Due on (optional)', dueInput, 'You get a red "overdue" mark after this day.');
      const repeatHint = () => 'Adds itself on the ' + nth(Number((dayInput.value || f.day).slice(8, 10))) + ' of each month. Stop any time.';
      const repeatRow = e ? null : switchRow('repeat', 'Repeat every month', repeatHint(), f.repeat, v => { f.repeat = v; });
      const pendingRow = o.type === 'pending' && !e ? null : switchRow('hour', 'Not paid yet', 'Stays out of your profit until it is paid.', f.pending, v => { f.pending = v; dueRow.hidden = !v; });
      dueRow.hidden = !f.pending;
      const dateBtn = h('button', { type: 'button', class: 'cv-fin-date' }, ui.iconEl('calendar'), h('span', { class: 'cv-fin-toggle-text' }, h('b', { text: dayNice(f.day) }), h('span', { class: 'cv-fin-toggle-hint', text: 'Tap to change the date' })), ui.iconEl('chevronRight'));
      const dateWrap = h('div', { class: 'cv-fin-date-wrap' }, dateBtn);
      dateBtn.addEventListener('click', () => { setKids(dateWrap, field('Date', dayInput)); dayInput.focus(); if (dayInput.showPicker) try { dayInput.showPicker(); } catch (ex) { /* not allowed here */ } });
      dayInput.addEventListener('change', () => { if (repeatRow) repeatRow.hint(repeatHint()); });

      /* "someone owes me / I owe someone" for Not paid yet */
      const dirSeg = o.type === 'pending' && !e ? seg([['income', 'Someone owes me'], ['expense', 'I owe someone']], f.kind, v => { f.kind = v; if (v === 'income') f.person = null; f.category = ''; paintCounts(); paintWho(); paintWhat(); }, 'Which way') : null;

      paintCounts(); paintWho(); paintWhat(); paintFor();
      const node = h('div', { class: 'cv-fin-form' }, dirSeg, amountBox, whoHost, whatHost, note, forHost, repeatRow, pendingRow, dueRow, dateWrap, err);

      function read() {
        err.hidden = true;
        const amt = cleanAmount(amount.value);
        if (!amt) return fail(amount.value.trim() ? MSG.bad_amount : 'Type the amount first.', amount);
        if (Number(amt) <= 0) return fail(MSG.amount_not_positive, amount);
        if (o.type === 'team' && !f.person) return fail('Pick who you paid, or add a new person.');
        const cat = (f.category || '').trim() || (f.person ? ((d.people.find(p => p.id === f.person) || {}).role || 'Team pay') : '');
        if (!cat) return fail(MSG.category_required);
        const day = dayInput.value || f.day;
        if (!isDay(day)) return fail(MSG.bad_day, dayInput);
        if (f.pending && dueInput.value && !isDay(dueInput.value)) return fail(MSG.bad_due_date, dueInput);
        const out = {
          kind: f.kind, amount: amt, currency: f.currency, day, category: cat, note: note.value.trim(),
          channelId: f.target.indexOf('ch:') === 0 ? f.target.slice(3) : null,
          clientId: f.target.indexOf('cl:') === 0 ? f.target.slice(3) : null,
          personId: f.kind === 'expense' ? f.person || null : null,
          status: f.pending ? 'pending' : 'paid',
          dueDate: f.pending && dueInput.value ? dueInput.value : null,
        };
        if (!e && f.repeat) out.repeat = true;
        return out;
      }
      return { node, read, fail, repeatOn: () => f.repeat };
    }

    /* ---------- add: pick what happened -> amount and what for -> saved ---------- */
    function openAdd(preset) {
      if (S().needsSetup) return;
      const host = h('div', { class: 'cv-fin-sheet-body' });
      const m = ui.modal({ title: 'Add entry', body: host });
      m.el.classList.add('cv-fin-sheet');
      const titleEl = m.el.querySelector('.cv-modal-title');
      const backBtn = h('button', { type: 'button', class: 'cv-icon-btn cv-fin-sheet-back', 'aria-label': 'Back', hidden: true }, ui.iconEl('chevronLeft'));
      titleEl.parentNode.insertBefore(backBtn, titleEl);
      let changed = false;
      const done = () => { m.close(); };
      const head = (title, back) => { titleEl.textContent = title; backBtn.hidden = !back; backBtn.onclick = back || null; };

      function step1() {
        head('Add entry', null);
        const d = st.data;
        const again = d.recent.slice(0, 4);
        setKids(host, 
          h('div', { class: 'cv-fin-choices' }, ['in', 'out', 'team', 'pending'].map(t => h('button', { type: 'button', class: 'cv-fin-choice', onClick: () => step2(Object.assign({}, preset || {}, { type: t })) }, badge(TYPE[t].icon, TYPE[t].tone),
            h('span', { class: 'cv-fin-choice-text' }, h('b', { text: TYPE[t].title }), h('small', { text: TYPE[t].sub })), ui.iconEl('chevronRight')))),
          again.length ? h('div', { class: 'cv-fin-again' }, h('div', { class: 'cv-fin-q', text: 'Add again with one tap' }),
            h('div', { class: 'cv-fin-picks' }, again.map(r => h('button', { type: 'button', class: 'cv-fin-pick', onClick: () => step2({ type: r.personId ? 'team' : r.kind === 'income' ? 'in' : 'out', category: r.category, amount: r.amount, currency: r.currency, channelId: r.channelId, clientId: r.clientId, personId: r.personId, note: r.note, repeat: false }) },
              ico('repeat'), (r.note || r.personName || r.category) + ' · ' + cash(r.amount, r.currency)))),
            h('p', { class: 'cv-fin-hint', text: 'Your last entries wait here, so repeat ones take 2 taps.' })) : null);
      }

      function step2(p) {
        head(TYPE[p.type].title, preset && preset.type ? null : step1);
        const form = entryForm({ type: p.type, preset: p });
        const save = h('button', { type: 'button', class: 'cv-btn cv-btn-primary cv-btn-lg cv-btn-block cv-fin-save' }, ui.iconEl('check'), 'Save');
        save.addEventListener('click', () => ui.busy(save, async () => {
          const bodyOut = form.read();
          if (!bodyOut) return;
          try {
            const res = await api.post('/api/finance/entries', bodyOut);
            changed = true;
            const fresh = await load(true);
            step3(res.entry, p, fresh);
          } catch (e) { form.fail(nice(e).message); }
        }));
        setKids(host, form.node, save);
        const first = host.querySelector('.cv-fin-amt-input');
        if (first) first.focus();
      }

      function step3(e, p, fresh) {
        head('', null);
        const s = S();
        const line = (k, v) => h('div', { class: 'cv-fin-saved-row' }, h('span', {}, k), h('b', {}, v));
        const rows = [line('Amount', cash(e.amount, e.currency))];
        if (e.currency !== s.currency) rows.push(line('Counts as', cash(e.amountMain, s.currency) + ' (' + rateText(s) + ')'));
        rows.push(line('For', targetOf(e) + ' · ' + e.category));
        if (e.personName) rows.push(line('Paid to', e.personName));
        if (e.status === 'pending') rows.push(line(e.kind === 'income' ? 'To receive' : 'To pay', e.dueDate ? 'Due ' + dayShort(e.dueDate) : 'No due date'));
        if (e.repeatId) rows.push(line(h('span', { class: 'cv-fin-inline-ico' }, ico('repeat'), 'Repeats'), 'Every month on the ' + nth(Number(e.day.slice(8, 10)))));
        const undo = h('button', { type: 'button', class: 'cv-fin-link cv-fin-undo', text: 'Made a mistake? Undo' });
        undo.addEventListener('click', () => ui.busy(undo, async () => {
          try {
            await api.del('/api/finance/entries/' + encodeURIComponent(e.id));
            if (e.repeatId) await api.del('/api/finance/repeats/' + encodeURIComponent(e.repeatId));
            ui.toast('Removed.', 'success');
            await load(true);
            step2(p);
          } catch (ex) { ui.toast(nice(ex)); }
        }));
        setKids(host, 
          h('div', { class: 'cv-fin-saved' }, h('span', { class: 'cv-fin-saved-ok' }, ui.iconEl('check')), h('h3', { class: 'cv-fin-saved-title', text: 'Saved' }),
            h('p', { class: 'cv-fin-saved-sub', text: TYPE[typeOf(e)].title + ' · ' + titleOf(e) })),
          h('div', { class: 'cv-fin-saved-box' }, rows),
          fresh ? h('div', { class: 'cv-fin-saved-profit' }, h('span', { text: 'Agency profit ' + (fresh.month === nowMonth() ? 'this month' : 'in ' + monthName(fresh.month)) }), h('b', { text: cash(fresh.totals.net, fresh.shown) })) : null,
          undo,
          h('button', { type: 'button', class: 'cv-btn cv-btn-lg cv-btn-block', onClick: () => (preset && preset.type ? step2(Object.assign({}, preset)) : step1()) }, ui.iconEl('plus'), 'Add another'),
          h('button', { type: 'button', class: 'cv-btn cv-btn-primary cv-btn-lg cv-btn-block', text: 'Done', onClick: done }));
      }

      if (preset && preset.type) step2(Object.assign({}, preset)); else step1();
      return { changed: () => changed };
    }

    /* ---------- edit one entry ---------- */
    function openEdit(e) {
      const form = entryForm({ type: typeOf(e) === 'pending' ? (e.personId ? 'team' : e.kind === 'income' ? 'in' : 'out') : typeOf(e), entry: e });
      const info = e.repeatId ? h('p', { class: 'cv-fin-hint cv-fin-inline-ico' }, ico('repeat'), 'This entry was added by a repeat. Changes here are for this month only.') : null;
      const actions = [
        { label: 'Delete', kind: 'danger', icon: 'trash', onClick: async close => {
          try {
            await api.del('/api/finance/entries/' + encodeURIComponent(e.id));
            close();
            ui.toast('Entry deleted.', { type: 'success', action: { label: 'Undo', onClick: async () => { try { await api.post('/api/finance/entries/' + encodeURIComponent(e.id) + '/restore'); ui.toast('The entry is back.', 'success'); load(true); } catch (ex) { ui.toast(nice(ex)); } } } });
            load(true);
          } catch (ex) { form.fail(nice(ex).message); }
          return false;
        } },
      ];
      if (e.status === 'pending') actions.push({ label: e.kind === 'income' ? 'Got the money' : 'Mark as paid', icon: 'check', onClick: async close => { close(); await markPaid(e); return false; } });
      actions.push({ label: 'Save', kind: 'primary', onClick: async close => {
        const bodyOut = form.read();
        if (!bodyOut) return false;
        try {
          const res = await api.patch('/api/finance/entries/' + encodeURIComponent(e.id), bodyOut);
          close();
          ui.toast(res.changed && res.changed.length ? 'Saved.' : 'Nothing was changed.', res.changed && res.changed.length ? 'success' : 'info');
          load(true);
        } catch (ex) { form.fail(nice(ex).message); }
        return false;
      } });
      const m = ui.modal({ title: 'Change entry', body: h('div', {}, info, form.node), actions });
      m.el.classList.add('cv-fin-sheet');
    }

    /* ---------- currencies and rate ---------- */
    function openSettings(after) {
      const s = S();
      const err = h('div', { class: 'cv-fin-err', role: 'alert', hidden: true });
      const options = (cur, none) => (none ? [h('option', { value: '', text: 'None' })] : []).concat(OFFER.concat(cur && !OFFER.includes(cur) ? [cur] : []).map(c => h('option', { value: c, text: c })), [h('option', { value: '?', text: 'Another one…' })]);
      const main = h('select', { class: 'cv-select', 'aria-label': 'Main currency' }, options(s.currency, false));
      const second = h('select', { class: 'cv-select', 'aria-label': 'Second currency' }, options(s.second, true));
      main.value = s.currency; second.value = s.second || '';
      const typed = which => h('input', { class: 'cv-input cv-fin-code', maxlength: '3', placeholder: 'Code', 'aria-label': which + ' currency code', hidden: true, autocomplete: 'off' });
      const mainOther = typed('Main'), secondOther = typed('Second');
      const codeOf = (sel, other) => (sel.value === '?' ? other.value.trim().toUpperCase() : sel.value);
      let per = s.ratePer || 'second';
      const rate = h('input', { class: 'cv-input cv-fin-rate-input', inputmode: 'decimal', 'aria-label': 'Rate', autocomplete: 'off', value: s.rate || '' });
      const rateRow = h('div', { class: 'cv-fin-rate-row' });
      const swap = h('button', { type: 'button', class: 'cv-fin-link', text: 'Turn it around', onClick: () => { per = per === 'second' ? 'main' : 'second'; rate.value = ''; paint(); rate.focus(); } });
      const paint = () => {
        mainOther.hidden = main.value !== '?'; secondOther.hidden = second.value !== '?';
        const a = codeOf(main, mainOther) || '…', b = codeOf(second, secondOther);
        rateBox.hidden = !b;
        setKids(rateRow, h('span', { text: '1 ' + (per === 'second' ? b : a) + ' =' }), rate, h('span', { text: per === 'second' ? a : b }));
      };
      const rateBox = field('Today\'s rate', h('div', {}, rateRow, swap), 'Used for entries you add from now on. Entries you already saved keep the rate of their day, so old months never change.');
      [main, second, mainOther, secondOther].forEach(x => x.addEventListener('input', paint));
      paint();
      const m = ui.modal({
        title: 'Currencies and rate',
        body: h('div', { class: 'cv-fin-form' },
          field('The money you count in', h('div', { class: 'cv-fin-inline' }, main, mainOther), 'Your totals are shown in this currency.'),
          field('A second currency (optional)', h('div', { class: 'cv-fin-inline' }, second, secondOther), 'For money that arrives or leaves in another currency.'),
          rateBox, err),
        actions: [{ label: 'Cancel' }, { label: 'Save', kind: 'primary', onClick: async close => {
          err.hidden = true;
          const b = codeOf(second, secondOther);
          const out = { currency: codeOf(main, mainOther), second: b || null };
          if (b) { out.rate = rate.value.trim().replace(/,/g, ''); out.ratePer = per; }
          try {
            const res = await api.put('/api/finance/settings', out);
            close();
            if (st.data) st.data.settings = res;
            ui.toast('Saved.', 'success');
            if (after) { paintBar(); after(); } else load(true);
          } catch (e) { err.textContent = nice(e).message; err.hidden = false; }
          return false;
        } }],
      });
      m.el.classList.add('cv-fin-dialog');
    }

    /* ---------- repeats ---------- */
    function openRepeats() {
      let dirty = false;
      const host = h('div', { class: 'cv-fin-rep' }, ui.skeleton('card', 1));
      const m = ui.modal({ title: 'Repeats every month', body: host, actions: [
        { label: 'Add a repeat', icon: 'plus', onClick: close => { close(); openAdd({ repeat: true }); return false; } },
        { label: 'Done', kind: 'primary' }],
        onClose: () => { if (dirty) load(true); } });   // the home screen shows the repeats total
      m.el.classList.add('cv-fin-dialog');
      const fill = async () => {
        try {
          const r = await api.get('/api/finance/repeats', showQ());
          if (!host.isConnected) return;
          const rows = r.repeats.map(x => {
            const sw = h('input', { type: 'checkbox', 'aria-label': (x.active ? 'Pause ' : 'Start ') + x.label });
            sw.checked = x.active;
            sw.addEventListener('change', async () => {
              sw.disabled = true;
              try { await api.patch('/api/finance/repeats/' + encodeURIComponent(x.id), { active: sw.checked }); dirty = true; ui.toast(sw.checked ? 'Started again from this month.' : 'Paused. Nothing is added until you start it again.', 'success'); }
              catch (e) { ui.toast(nice(e)); }
              fill();
            });
            const who = x.channelTitle || (x.clientName ? 'Client: ' + x.clientName : 'Whole agency');
            return h('div', { class: 'cv-fin-rep-row' + (x.active ? '' : ' is-off') },
              badge(x.personId ? 'user' : x.kind === 'income' ? 'arrowDown' : 'arrowUp', x.personId ? 'team' : x.kind === 'income' ? 'in' : 'out'),
              h('span', { class: 'cv-fin-row-text' }, h('b', { text: x.label }), h('small', { text: nth(x.dayOfMonth) + ' of each month · ' + who + (x.pending ? ' · arrives as "to pay"' : '') + (x.active ? '' : ' · paused') })),
              h('b', { class: 'cv-fin-row-amt', text: cash(x.amount, x.currency) }),
              h('span', { class: 'cv-switch', title: x.active ? 'Pause' : 'Start again' }, sw, h('span')),
              h('button', { type: 'button', class: 'cv-icon-btn', 'aria-label': 'Change ' + x.label, title: 'Change', onClick: () => editRepeat(x) }, ui.iconEl('edit')),
              h('button', { type: 'button', class: 'cv-icon-btn', 'aria-label': 'Stop ' + x.label, title: 'Stop for good', onClick: async () => {
                const ok = await ui.confirm({ title: 'Stop "' + x.label + '"?', message: 'It will not be added any more. The entries it already added stay.', confirmLabel: 'Stop it', danger: true });
                if (!ok) return;
                try { await api.del('/api/finance/repeats/' + encodeURIComponent(x.id)); dirty = true; ui.toast('Stopped.', 'success'); } catch (e) { ui.toast(nice(e)); }
                fill();
              } }, ui.iconEl('trash')));
          });
          setKids(host, 
            h('p', { class: 'cv-fin-hint', text: r.count ? cash(r.monthlyOut, r.shown) + ' goes out every month' + (Number(r.monthlyIn) > 0 ? ', ' + cash(r.monthlyIn, r.shown) + ' comes in' : '') + '. Each one adds itself on its day.' : 'Nothing repeats yet. Add a salary or a tool bill once and it adds itself every month.' }),
            ...rows);
        } catch (e) { setKids(host, ui.errorState(nice(e), fill)); }
      };
      function editRepeat(x) {
        const err = h('div', { class: 'cv-fin-err', role: 'alert', hidden: true });
        const amount = h('input', { class: 'cv-input', inputmode: 'decimal', value: String(Number(x.amount)), 'aria-label': 'Amount' });
        const day = h('input', { class: 'cv-input', inputmode: 'numeric', maxlength: '2', value: String(x.dayOfMonth), 'aria-label': 'Day of the month' });
        const note = h('input', { class: 'cv-input', maxlength: '300', value: x.note, 'aria-label': 'Name or note', placeholder: 'Name or note' });
        ui.modal({ title: 'Change "' + x.label + '"', body: h('div', { class: 'cv-fin-form' },
          field('Amount (' + x.currency + ')', amount), field('Day of the month', day, 'A day a month does not have (like the 31st) becomes its last day.'), field('Name or note', note),
          h('p', { class: 'cv-fin-hint', text: 'Changes count from the next time it is added. Entries that exist stay as they are.' }), err),
        actions: [{ label: 'Cancel' }, { label: 'Save', kind: 'primary', onClick: async close => {
          const amt = cleanAmount(amount.value);
          if (!amt) { err.textContent = MSG.bad_amount; err.hidden = false; return false; }
          try { await api.patch('/api/finance/repeats/' + encodeURIComponent(x.id), { amount: amt, dayOfMonth: Number(day.value), note: note.value.trim() }); close(); dirty = true; ui.toast('Saved.', 'success'); fill(); }
          catch (e) { err.textContent = nice(e).message; err.hidden = false; }
          return false;
        } }] }).el.classList.add('cv-fin-dialog');
      }
      fill();
    }

    /* ---------- team members and clients ---------- */
    function openPeople() {
      const host = h('div', { class: 'cv-fin-rep' });
      let dirty = false;
      const section = (title, list, path, key, emptyText, placeholder) => {
        const name = h('input', { class: 'cv-input', placeholder, maxlength: '60', 'aria-label': placeholder });
        const add = ui.button('Add', { size: 'sm', icon: 'plus', onClick: () => ui.busy(add, async () => {
          try { const res = await api.post('/api/finance/' + path, { name: name.value }); list.push(res[key]); dirty = true; paint(); }
          catch (e) { ui.toast(nice(e)); }
        }) });
        return h('div', { class: 'cv-fin-people' }, h('div', { class: 'cv-fin-q', text: title }),
          list.length ? list.map(x => h('div', { class: 'cv-fin-rep-row' },
            badge(key === 'person' ? 'user' : 'users', key === 'person' ? 'team' : 'acc'),
            h('span', { class: 'cv-fin-row-text' }, h('b', { text: x.name }), h('small', { text: key === 'person' ? (x.role || 'Team member') + (x.pay ? ' · usually ' + cash(x.pay, x.payCurrency) + ' a month' : '') : 'Client' })),
            h('button', { type: 'button', class: 'cv-icon-btn', 'aria-label': 'Rename ' + x.name, title: 'Rename', onClick: async () => {
              const v = await ui.prompt({ title: 'Rename', label: 'Name', value: x.name });
              if (v == null || v === x.name) return;
              try { const res = await api.patch('/api/finance/' + path + '/' + encodeURIComponent(x.id), { name: v }); Object.assign(x, res[key]); dirty = true; paint(); } catch (e) { ui.toast(nice(e)); }
            } }, ui.iconEl('edit')),
            h('button', { type: 'button', class: 'cv-icon-btn', 'aria-label': 'Remove ' + x.name, title: 'Remove', onClick: async () => {
              const ok = await ui.confirm({ title: 'Remove ' + x.name + '?', message: 'Old entries keep the name. ' + (key === 'person' ? 'Repeating pay for this person stops.' : 'Repeating entries for this client stop.'), confirmLabel: 'Remove', danger: true });
              if (!ok) return;
              try { await api.del('/api/finance/' + path + '/' + encodeURIComponent(x.id)); list.splice(list.indexOf(x), 1); dirty = true; paint(); } catch (e) { ui.toast(nice(e)); }
            } }, ui.iconEl('trash')))) : h('div', { class: 'cv-fin-none', text: emptyText }),
          h('div', { class: 'cv-fin-inline' }, name, add));
      };
      const paint = () => setKids(host, 
        section('Team members you pay', st.data.people, 'people', 'person', 'Nobody yet. Add your editors, voice artists and writers.', 'New team member'),
        section('Clients', st.data.clients, 'clients', 'client', 'No clients yet. Add one if you make videos for other people.', 'New client'));
      paint();
      const m = ui.modal({ title: 'Team and clients', body: host, actions: [{ label: 'Done', kind: 'primary' }], onClose: () => { if (dirty) load(true); } });
      m.el.classList.add('cv-fin-dialog');
    }

    await load();
  }

  CV.pages.finance = { title: 'Finances', render };
})();
