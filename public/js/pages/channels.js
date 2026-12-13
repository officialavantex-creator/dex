/* Channels page (#/channels): calm rows, search + one Filter popover, hover quick-copy, a selection bar that only
   shows while rows are selected, and the "Add a channel" modal.
   Data: GET /api/channels (+ /api/alerts for "Needs attention", + /api/teams for admins). */
(function () {
  'use strict';
  const CV = window.CV = window.CV || {};
  CV.pages = CV.pages || {};

  // Page CSS, injected once.
  (function () {
    if (document.querySelector('link[data-cv-css="channels"]')) return;
    const l = document.createElement('link');
    l.rel = 'stylesheet'; l.href = 'css/pages/channels.css'; l.setAttribute('data-cv-css', 'channels');
    document.head.appendChild(l);
  })();

  const PAGE_SIZE = 50;
  const STATUSES = ['active', 'monetized', 'paused', 'strike', 'sold', 'banned'];
  const SORTS = [['views28', 'Views (28 days)'], ['rank', 'Rank'], ['subs', 'Subscribers'], ['title', 'Name'], ['recent', 'Last upload'], ['created', 'Newest']];
  const TEAM_COLORS = ['#C2552F', '#4FA3A5', '#8E7CC3', '#C77D9B', '#E5A445', '#5DBB77'];

  // Filters survive leaving and coming back to the page (not a reload).
  const memo = { status: '', team: '', niche: '', sort: 'rank', q: '' };

  const num = v => Number(v) || 0;
  const enc = encodeURIComponent;
  const chPath = (id, tab) => '/channels/' + enc(id) + '/' + (tab || 'overview');
  function hashColor(s) { let x = 0; String(s || '').split('').forEach(ch => { x = (x * 31 + ch.charCodeAt(0)) >>> 0; }); return TEAM_COLORS[x % TEAM_COLORS.length]; }
  const isCancel = e => e && e.code === 'cancelled';
  /** replaceChildren that skips null/false kids (native one would print "null"). */
  const put = (el, ...kids) => el.replaceChildren(...kids.filter(k => k != null && k !== false));

  /* ---------- floating menu / popover (one at a time) ---------- */
  let menuEl = null, menuAnchor = null;
  function closeMenu() {
    if (!menuEl) return;
    menuEl.remove(); menuEl = null;
    if (menuAnchor) menuAnchor.setAttribute('aria-expanded', 'false');
    menuAnchor = null;
    document.removeEventListener('mousedown', outside, true);
    document.removeEventListener('keydown', menuKey, true);
    window.removeEventListener('scroll', placeMenu, true);
    window.removeEventListener('resize', closeMenu);
  }
  function placeMenu() {
    if (!menuEl || !menuAnchor) return;
    if (!menuAnchor.isConnected) { closeMenu(); return; }
    const r = menuAnchor.getBoundingClientRect(), mw = menuEl.offsetWidth, mh = menuEl.offsetHeight;
    if (r.bottom < 0 || r.top > window.innerHeight) { closeMenu(); return; }
    let left = Math.min(r.right - mw, window.innerWidth - mw - 8); left = Math.max(8, left);
    let top = r.bottom + 6; if (top + mh > window.innerHeight - 8) top = Math.max(8, r.top - mh - 6);
    menuEl.style.left = left + 'px'; menuEl.style.top = top + 'px';
  }
  function outside(e) { if (menuEl && !menuEl.contains(e.target) && e.target !== menuAnchor && !(menuAnchor && menuAnchor.contains(e.target))) closeMenu(); }
  function menuKey(e) {
    if (!menuEl) return;
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); const a = menuAnchor; closeMenu(); if (a) a.focus(); return; }
    if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && menuEl.getAttribute('role') === 'menu') {
      e.preventDefault();
      const items = Array.from(menuEl.querySelectorAll('.cv-menu-item:not([disabled])'));
      const i = items.indexOf(document.activeElement);
      const next = items[(i + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length];
      if (next) next.focus();
    }
  }
  /** Shows `node` floating under `anchor` (toggles when the same anchor is clicked again). */
  function popFloat(anchor, node, focusSel) {
    if (menuEl && menuAnchor === anchor) { closeMenu(); return; }
    closeMenu();
    document.body.appendChild(node);
    menuEl = node; menuAnchor = anchor; anchor.setAttribute('aria-expanded', 'true');
    placeMenu();
    setTimeout(() => { const f = node.querySelector(focusSel || '.cv-menu-item:not([disabled])'); if (f) f.focus({ preventScroll: true }); }, 0);
    document.addEventListener('mousedown', outside, true);
    document.addEventListener('keydown', menuKey, true);
    window.addEventListener('scroll', placeMenu, true);
    window.addEventListener('resize', closeMenu);
  }
  /** items: [{label, icon, onClick(anchor), danger, disabled, title}] | {head} | null */
  function popMenu(anchor, items) {
    const ui = CV.ui, h = ui.h;
    const m = h('div', { class: 'cv-menu cv-ch-menu', role: 'menu' });
    items.filter(Boolean).forEach(it => {
      if (it.head) { m.appendChild(h('div', { class: 'cv-ch-menu-head', text: it.head })); return; }
      const b = h('button', { type: 'button', class: 'cv-menu-item' + (it.danger ? ' is-danger' : ''), role: 'menuitem', title: it.title || null, disabled: it.disabled || null, html: ui.icon(it.icon || 'arrowRight') + ui.esc(it.label) });
      b.addEventListener('click', e => { e.stopPropagation(); closeMenu(); it.onClick(anchor); });
      m.appendChild(b);
    });
    popFloat(anchor, m);
  }

  /* ---------- quick copy actions ---------- */
  const gmailCache = new Map();
  async function getGmail(c) {
    if (gmailCache.has(c.id)) return gmailCache.get(c.id);
    const r = await CV.api.get('/api/channels/' + enc(c.id));
    const ch = (r && r.channel) || r || {};
    const g = (ch.vault && ch.vault.gmail) || (r && r.vault && r.vault.gmail) || '';
    gmailCache.set(c.id, g);
    return g;
  }
  async function run(btn, fn) {
    const ui = CV.ui;
    try { await ui.busy(btn, fn); }
    catch (e) { if (!isCancel(e)) ui.toast(e.message || 'Something went wrong', 'error'); }
  }
  const copyGmail = (c, btn) => run(btn, async () => {
    const g = await getGmail(c);
    if (!g) { CV.ui.toast('No Gmail saved for ' + c.title, 'warn'); return; }
    await CV.ui.copyText(g, { field: 'gmail', channelId: c.id, label: 'Gmail copied' });
  });
  const copy2fa = (c, btn) => run(btn, async () => {
    const r = await CV.api.totp(c.id);
    if (!r || !r.code) { CV.ui.toast('No 2FA key saved for ' + c.title, 'warn'); return; }
    await CV.ui.copyText(r.code, { field: 'totp', channelId: c.id, label: '2FA code copied (' + Math.max(0, Math.round(num(r.remaining))) + 's left)' });
  });

  /* ---------- waste (2026-12-10) ----------
     A team parks a channel it is not working on: it leaves lists, alerts and rankings, nothing is deleted.
     Shared with the channel page (CV.channelWaste). All text goes in through textContent. */
  const WASTE_REASON_MAX = 200;
  function wasteDialog(c, onDone) {
    const ui = CV.ui, h = ui.h;
    const input = h('input', { class: 'cv-input cv-ch-waste-why', type: 'text', maxlength: String(WASTE_REASON_MAX), placeholder: 'Why? (optional) e.g. niche not working', 'aria-label': 'Why? (optional)', autocomplete: 'off' });
    const go = async () => {
      await CV.api.post('/api/channels/' + enc(c.id) + '/waste', { reason: input.value.trim().slice(0, WASTE_REASON_MAX) });
      ui.toast((c.title || 'Channel') + ' moved to waste', 'success');
      if (CV.paletteInvalidate) CV.paletteInvalidate();
      if (CV.refreshBadges) CV.refreshBadges();
      if (onDone) await onDone();
    };
    const m = ui.modal({
      title: 'Move to waste?', size: 'sm',
      body: h('div', { class: 'cv-stack cv-ch-waste-dlg' },
        h('p', { class: 'cv-muted', text: (c.title || 'This channel') + ' leaves your lists, alerts and rankings. Logins stay saved. You can bring it back any time.' }),
        input),
      actions: [
        { label: 'Cancel', kind: 'ghost' },
        { label: 'Move to waste', kind: 'primary', onClick: go },
      ],
    });
    input.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); const b = m.foot.querySelector('.cv-btn-primary'); if (b) b.click(); } });
    return m;
  }
  const bringBack = (c, btn, onDone) => run(btn, async () => {
    await CV.api.post('/api/channels/' + enc(c.id) + '/unwaste');
    CV.ui.toast((c.title || 'Channel') + ' is back in your lists', 'success');
    if (CV.paletteInvalidate) CV.paletteInvalidate();
    if (CV.refreshBadges) CV.refreshBadges();
    if (onDone) await onDone();
  });
  CV.channelWaste = { dialog: wasteDialog, bringBack };

  /* ======================================================================
     Page
     ====================================================================== */
  async function render(el, params) {
    const ui = CV.ui, h = ui.h, api = CV.api;
    const admin = CV.isAdmin();
    const canAdd = CV.can('add'), canEdit = CV.can('edit');
    const canBulk = admin || canEdit;
    const query = (params && params.query) || {};
    const st = Object.assign({}, memo, { limit: PAGE_SIZE, selected: new Set() });
    // Deep links: #/channels?status=monetized|sold|attention|<status>&team=<id>&niche=<n>&q=<text>  (legacy: ?seg=)
    const qs = query.status || query.seg;
    if (qs) st.status = (qs === 'attention' || qs === 'ready' || STATUSES.includes(qs)) ? qs : ''; // ready (2026-12-10) = 1,000+ subscribers, not monetized
    if (query.team != null) st.team = query.team;
    if (query.niche != null) st.niche = query.niche;
    if (query.q != null) st.q = query.q;
    // 2026-12-09: ?sort= links (Overview, team page) were ignored; 'views' is the old name of views28.
    const qsort = query.sort === 'views' ? 'views28' : query.sort;
    if (qsort && SORTS.some(s => s[0] === qsort)) st.sort = qsort;
    if (!admin) st.team = '';
    // #/channels?archived=1 → the Archived view (sold / banned / disabled channels, out of every list and total)
    st.archived = query.archived === '1';
    // 2026-12-10: #/channels?waste=1 → the Waste tab (channels a team parked; anyone can bring theirs back)
    st.waste = !st.archived && query.waste === '1';
    const plain = !st.archived && !st.waste; // the normal list
    const viewQ = st.archived ? { archived: 1 } : st.waste ? { waste: 1 } : null;
    let channels = [], teams = [], attention = null;
    let tabN = { active: null, waste: null };
    // Server-side search hits (matches the FULL Gmail, which the list only has masked): ids for st.q
    let hits = null, hitsFor = '';
    const colors = new Map();

    CV.onLeave(() => { closeMenu(); Object.assign(memo, { status: st.status, team: st.team, niche: st.niche, sort: st.sort, q: st.q }); });

    /* ----- lead sentence + toolbar (no page title: the rail names the page) ----- */
    const countEl = h('p', { class: 'cv-lead cv-ch-lead', text: 'Loading your channels…' });
    const search = h('input', { class: 'cv-input', type: 'search', placeholder: 'Search', 'aria-label': 'Search channels by name, @handle or Gmail', autocomplete: 'off', spellcheck: 'false', value: st.q });
    search.addEventListener('input', ui.debounce(() => { st.q = search.value.trim(); st.limit = PAGE_SIZE; draw(); searchServer(); }, 250));
    search.addEventListener('keydown', e => { if (e.key === 'Escape' && search.value) { e.stopPropagation(); search.value = ''; st.q = ''; st.limit = PAGE_SIZE; hits = null; hitsFor = ''; draw(); } });
    const searchBox = h('label', { class: 'cv-input-group cv-ch-search' }, ui.iconEl('search'), search);

    const filterN = h('span', { class: 'cv-ch-filter-n cv-num', hidden: true });
    const filterBtn = h('button', { type: 'button', class: 'cv-icon-btn cv-ch-filterbtn', title: 'Filter and sort', 'aria-label': 'Filter and sort', 'aria-haspopup': 'dialog', 'aria-expanded': 'false', html: ui.icon('filter') }, filterN);
    filterBtn.addEventListener('click', e => { e.stopPropagation(); popFloat(filterBtn, filterPanel(), 'select'); });

    const moreBtn = h('button', { type: 'button', class: 'cv-icon-btn cv-ch-morebtn', title: 'More', 'aria-label': 'More actions', 'aria-haspopup': 'menu', 'aria-expanded': 'false', html: ui.icon('more') });
    moreBtn.addEventListener('click', e => {
      e.stopPropagation();
      const n = st.selected.size;
      popMenu(moreBtn, [
        admin && plain ? { label: 'Import channels', icon: 'upload', onClick: () => CV.go('/import') } : null,
        { label: n ? 'Export ' + n + ' selected (CSV)' : 'Export CSV', icon: 'download', title: 'Download as CSV (no passwords)', onClick: () => exportCsv(n ? Array.from(st.selected) : currentList().map(c => c.id)) },
        st.archived ? { label: 'Active channels', icon: 'channels', onClick: () => CV.go('/channels') } : { label: 'Archived', icon: 'archive', title: 'Sold, banned or disabled channels', onClick: () => CV.go('/channels?archived=1') },
      ]);
    });
    const addBtn = canAdd && plain ? ui.button('Add channel', { icon: 'plus', kind: 'primary', onClick: () => openAddModal() }) : null;

    const tools = h('div', { class: 'cv-ch-tools' }, searchBox, st.waste ? null : filterBtn, h('span', { class: 'cv-spacer' }), moreBtn, addBtn);
    // Two pill tabs above the list (not on the Archived view, which keeps its own link in the ⋯ menu).
    const tabs = st.archived ? null : h('div', { class: 'cv-ch-tabs', role: 'tablist', 'aria-label': 'Channel lists' });
    function drawTabs() {
      if (!tabs) return;
      const tab = (label, n, on, href) => h('a', { class: 'cv-ch-tab' + (on ? ' is-on' : ''), href, role: 'tab', 'aria-selected': on ? 'true' : 'false', text: label + (n == null ? '' : ' · ' + ui.fmtInt(n)) });
      put(tabs, tab('Active', tabN.active, !st.waste, '#/channels'), tab('Waste', tabN.waste, st.waste, '#/channels?waste=1'));
    }
    drawTabs();

    const activeBar = h('div', { class: 'cv-ch-active', hidden: true });
    const body = h('div', { class: 'cv-ch-body' });
    const moreWrap = h('div', { class: 'cv-ch-showmore' });
    const bulk = h('div', { class: 'cv-ch-bulk', role: 'region', 'aria-label': 'Selected channels', hidden: true });

    // Banner (main list only, not the Archived view)
    const bannerEl = !plain ? null : ui.banner({ tone: 'dusk', italic: 'Every channel.', sub: 'One vault.', bold: 'vault' });

    el.classList.add('cv-ch-page');
    put(el, h('h1', { class: 'cv-sr-only', text: 'Channels' }), bannerEl, countEl, h('div', { class: 'cv-ch-col' }, tabs, tools, activeBar, body, moreWrap), bulk);
    body.appendChild(h('div', { class: 'cv-ch-list', 'aria-busy': 'true' }, ui.skeleton('list', 8)));

    /* ----- data ----- */
    async function load() {
      const [chR, alR, tmR] = await Promise.all([
        api.get('/api/channels', viewQ),
        !plain ? Promise.resolve(null) : api.get('/api/alerts').catch(() => null),
        admin ? api.get('/api/teams').catch(() => null) : Promise.resolve(null),
      ]);
      channels = api.list(chR, 'channels');
      tabN = { active: chR && chR.activeCount != null ? chR.activeCount : (st.waste ? null : channels.length), waste: chR && chR.wasteCount != null ? chR.wasteCount : (st.waste ? channels.length : null) };
      drawTabs();
      attention = alR ? new Set(api.list(alR, 'alerts').map(a => a.channel_id)) : null;
      teams = tmR ? api.list(tmR, 'teams') : [];
      colors.clear();
      teams.forEach(t => { if (t.id) colors.set(t.id, t.color || hashColor(t.name)); });
      st.selected.forEach(id => { if (!channels.some(c => c.id === id)) st.selected.delete(id); });
      validateFilters();
      drawBannerArt();
      if (st.q) searchServer(true);
    }
    /** Banner art: 3 overlapping avatars (best-ranked with a picture first) + "+N" for the rest. */
    function drawBannerArt() {
      if (!bannerEl) return;
      if (!channels.length) { bannerEl.setArt(null); return; }
      const ranked = channels.slice().sort(SORTERS.rank);
      const pick = ranked.filter(c => c.avatar).concat(ranked.filter(c => !c.avatar)).slice(0, 3);
      const rest = channels.length - pick.length;
      bannerEl.setArt(h('div', { class: 'cv-bn-avs', 'aria-hidden': 'true' },
        ...pick.map(c => h('span', { class: 'cv-bn-av', title: c.title || '' }, ui.avatar(c.avatar, c.title, 52))),
        rest > 0 ? h('span', { class: 'cv-bn-av' }, h('span', { class: 'cv-bn-more cv-num', text: '+' + (rest > 999 ? ui.fmtNum(rest) : rest) })) : null));
    }
    /** Ask the server too: it matches title, handle, niche and the full Gmail. Results merge with the local match. */
    let searchSeq = 0;
    async function searchServer(force) {
      const q = st.q;
      if (!q || q.length < 3) { hits = null; hitsFor = ''; return; }
      if (!force && q === hitsFor) return;
      const my = ++searchSeq;
      try {
        const r = await api.get('/api/channels', Object.assign({ q }, viewQ || {}));
        if (my !== searchSeq || !el.isConnected || st.q !== q) return;
        const rows = api.list(r, 'channels');
        rows.forEach(c => { if (!channels.some(x => x.id === c.id)) channels.push(c); });
        hits = new Set(rows.map(c => c.id)); hitsFor = q;
        draw();
      } catch (e) { /* local match still works */ }
    }
    async function reload() {
      try { await load(); if (el.isConnected) draw(); }
      catch (e) { if (el.isConnected && e.status !== 401) ui.toast(e.message, 'error'); }
    }

    function teamList() {
      let list = teams.map(t => ({ id: t.id, name: t.name }));
      if (!list.length) { const m = new Map(); channels.forEach(c => { if (c.team_id) m.set(c.team_id, c.team_name || 'Team'); }); list = Array.from(m, ([id, name]) => ({ id, name })); }
      return list.sort((a, b) => String(a.name).localeCompare(String(b.name)));
    }
    const nicheList = () => Array.from(new Set(channels.map(c => c.niche).filter(Boolean))).sort((a, b) => a.localeCompare(b));
    function validateFilters() {
      if (st.team && !teamList().some(t => t.id === st.team)) st.team = '';
      if (st.niche && !nicheList().includes(st.niche)) st.niche = '';
    }
    const teamName = id => { const t = teamList().find(x => x.id === id); return t ? ui.teamLabel(t.name) : 'Team'; };
    const statusLabel = s => s === 'attention' ? 'Needs attention' : s === 'ready' ? 'Ready to monetize' : ((ui.STATUS[s] || [s])[0]);

    /* ----- filtering ----- */
    const needsAttention = c => c.status === 'strike' || c.status === 'banned' ||
      (attention ? attention.has(c.id) : (!c.has_2fa || (num(c.backup_total) > 0 && num(c.backup_left) <= 2)));
    function baseList() {
      let l = channels;
      if (st.team) l = l.filter(c => c.team_id === st.team);
      if (st.niche) l = l.filter(c => (c.niche || '') === st.niche);
      if (st.q) {
        const q = st.q.toLowerCase().replace(/^@/, '');
        const srv = hits && hitsFor === st.q ? hits : null;
        l = l.filter(c => (srv && srv.has(c.id)) || [c.title, c.handle, c.gmail_hint, c.niche, c.team_name].join(' ').toLowerCase().includes(q));
      }
      return l;
    }
    function statusList(l, k) {
      if (!k) return l;
      if (k === 'attention') return l.filter(needsAttention);
      if (k === 'ready') return l.filter(c => ui.monInfo(c).key === 'ready');
      return l.filter(c => c.status === k);
    }
    const byStr = (a, b, k) => String(b[k] || '').localeCompare(String(a[k] || ''));
    const SORTERS = {
      views28: (a, b) => num(b.views28) - num(a.views28) || num(b.subs) - num(a.subs),
      rank: (a, b) => (num(a.rank) || 1e9) - (num(b.rank) || 1e9) || num(b.views28) - num(a.views28),
      subs: (a, b) => num(b.subs) - num(a.subs),
      title: (a, b) => String(a.title || '').localeCompare(String(b.title || '')),
      recent: (a, b) => byStr(a, b, 'last_upload_at'),
      created: (a, b) => byStr(a, b, 'created_at'),
    };
    const currentList = () => st.waste
      ? baseList().slice().sort((a, b) => byStr(a, b, 'wasted_at')) // newest move first; the status / sort filters belong to the Active tab
      : statusList(baseList(), st.status).slice().sort(SORTERS[st.sort] || SORTERS.views28);

    /* ----- filter popover ----- */
    function filterPanel() {
      const base = baseList();
      const sel = (label, opts, val, on) => {
        const s = h('select', { class: 'cv-select' }, opts.map(([v, l]) => h('option', { value: v, text: l })));
        s.value = val;
        s.addEventListener('change', () => { on(s.value); st.limit = PAGE_SIZE; draw(); });
        return h('label', { class: 'cv-field' }, h('span', { class: 'cv-label', text: label }), s);
      };
      const statusOpts = [['', 'Any status (' + base.length + ')'], ['attention', 'Needs attention (' + statusList(base, 'attention').length + ')'], ['ready', 'Ready to monetize (' + statusList(base, 'ready').length + ')']]
        .concat(STATUSES.map(s => [s, statusLabel(s) + ' (' + statusList(base, s).length + ')']));
      const reset = h('button', { type: 'button', class: 'cv-link cv-ch-filter-reset', text: 'Reset filters' });
      reset.addEventListener('click', () => { closeMenu(); clearFilters(); });
      return h('div', { class: 'cv-menu cv-ch-menu cv-ch-filter', role: 'dialog', 'aria-label': 'Filter channels' },
        sel('Status', statusOpts, st.status, v => { st.status = v; }),
        admin ? sel('Team', [['', 'All teams']].concat(teamList().map(t => [t.id, ui.teamLabel(t.name)])), st.team, v => { st.team = v; }) : null,
        sel('Niche', [['', 'All niches']].concat(nicheList().map(n => [n, n])), st.niche, v => { st.niche = v; }),
        sel('Sort by', SORTS, st.sort, v => { st.sort = v; }),
        h('div', { class: 'cv-ch-filter-foot' }, reset));
    }
    function drawActive() {
      if (st.waste) { activeBar.hidden = true; return; }
      const chips = [];
      const chip = (label, clear) => {
        const b = h('button', { type: 'button', class: 'cv-ch-fchip', title: 'Remove filter', html: ui.esc(label) + ui.icon('x', { size: 13 }) });
        b.addEventListener('click', () => { clear(); st.limit = PAGE_SIZE; draw(); });
        chips.push(b);
      };
      if (st.status) chip(statusLabel(st.status), () => { st.status = ''; });
      if (st.team) chip(teamName(st.team), () => { st.team = ''; });
      if (st.niche) chip(st.niche, () => { st.niche = ''; });
      filterN.hidden = !chips.length; filterN.textContent = String(chips.length);
      filterBtn.classList.toggle('is-on', chips.length > 0);
      activeBar.hidden = !chips.length;
      if (chips.length > 1) { const c = h('button', { type: 'button', class: 'cv-link cv-ch-fclear', text: 'Clear all' }); c.addEventListener('click', clearFilters); chips.push(c); }
      activeBar.replaceChildren(...chips);
    }

    function leadText() {
      const n = channels.length;
      if (st.archived) return n ? ui.fmtInt(n) + ' archived channel' + (n === 1 ? '' : 's') + ' · out of every list and total.' : 'No archived channels.';
      if (st.waste) return n ? ui.fmtInt(n) + ' channel' + (n === 1 ? '' : 's') + ' in waste · out of lists, alerts and rankings. Nothing is deleted.' : 'Channels you are not working on right now go here.';
      if (!n) return admin ? 'No channels yet. Add one to get started.' : 'Your team has no channels yet.';
      const nc = ui.fmtInt(n) + ' channel' + (n === 1 ? '' : 's');
      const nt = new Set(channels.map(c => c.team_id).filter(Boolean)).size;
      const sess = (CV.session && CV.session.key) || {};
      if (!admin) return nc + ' in ' + (ui.teamLabel(sess.team_name) || 'your team') + '.';
      return nc + (nt > 1 ? ' across ' + nt + ' teams.' : '.');
    }

    /* ----- draw ----- */
    let visible = [];
    function draw() {
      if (menuAnchor !== filterBtn) closeMenu();
      drawActive();
      countEl.textContent = leadText();
      const list = currentList();
      visible = list.slice(0, st.limit);

      if (!channels.length) { body.replaceChildren(firstRunEmpty()); moreWrap.replaceChildren(); drawBulk(); return; }
      if (!list.length) {
        body.replaceChildren(h('div', { class: 'cv-ch-list cv-ch-list-empty' }, ui.empty({ icon: 'search', title: 'No channels match', text: 'Try another search or clear the filters.', compact: true, action: { label: 'Clear filters', icon: 'x', onClick: clearFilters } })));
        moreWrap.replaceChildren(); drawBulk(); return;
      }
      body.replaceChildren(listView(visible));
      if (list.length > visible.length) {
        const b = ui.button('Show more', { kind: 'ghost', icon: 'chevronDown', onClick: () => { st.limit += PAGE_SIZE; draw(); } });
        put(moreWrap, h('span', { class: 'cv-ch-showmore-info', text: 'Showing ' + visible.length + ' of ' + ui.fmtInt(list.length) }), b);
      } else moreWrap.replaceChildren();
      drawBulk();
    }
    function clearFilters() {
      st.status = ''; st.team = ''; st.niche = ''; st.q = ''; st.limit = PAGE_SIZE;
      search.value = '';
      draw();
    }
    function firstRunEmpty() {
      if (st.waste) return h('div', { class: 'cv-ch-list cv-ch-list-empty' }, ui.empty({ icon: 'archive', title: 'Nothing in waste.', text: 'Use ⋯ on a channel, then "Move to waste", for channels you are not working on right now.', compact: true, action: { label: 'Back to channels', icon: 'channels', onClick: () => CV.go('/channels') } }));
      if (st.archived) return h('div', { class: 'cv-ch-list cv-ch-list-empty' }, ui.empty({ icon: 'archive', title: 'Nothing archived', text: 'Sold, banned or disabled channels go here when you archive them from the channel page.', compact: true, action: { label: 'Back to channels', icon: 'channels', onClick: () => CV.go('/channels') } }));
      const box = ui.empty({ icon: 'channels', title: 'No channels yet', text: canAdd ? 'Add your first channel. Paste its YouTube link and save its logins in the vault.' : 'Your team has no channels yet. Ask an admin or a teammate with "add" access to add one.', action: canAdd ? { label: 'Add your first channel', icon: 'plus', onClick: () => openAddModal() } : null });
      if (admin) box.appendChild(ui.button('Import a list', { icon: 'upload', href: '#/import', cls: 'cv-ch-empty-import' }));
      return h('div', { class: 'cv-ch-list cv-ch-list-empty' }, box);
    }

    /* ----- selection ----- */
    function toggleSel(id, on) { if (on) st.selected.add(id); else st.selected.delete(id); }
    function selectBox(c) {
      const cb = h('input', { type: 'checkbox', class: 'cv-ch-cb', 'aria-label': 'Select ' + (c.title || 'channel') });
      cb.checked = st.selected.has(c.id);
      cb.addEventListener('click', e => e.stopPropagation());
      cb.addEventListener('change', () => { toggleSel(c.id, cb.checked); syncSel(); });
      return cb;
    }
    function syncSel() {
      const lst = body.querySelector('.cv-ch-list');
      if (lst) lst.classList.toggle('has-sel', st.selected.size > 0);
      body.querySelectorAll('[data-id]').forEach(r => { const on = st.selected.has(r.getAttribute('data-id')); r.classList.toggle('is-selected', on); const cb = r.querySelector('.cv-ch-cb'); if (cb) cb.checked = on; });
      drawBulk();
    }

    /* ----- calm rows ----- */
    function iconBtn(ic, label, fn) {
      const b = h('button', { type: 'button', class: 'cv-ch-qa', title: label, 'aria-label': label, html: ui.icon(ic) });
      b.addEventListener('click', e => { e.stopPropagation(); fn(b); });
      return b;
    }
    /** Waste tab row: avatar, title, who moved it when and why, "In waste" pill, Bring back. */
    function wasteRow(c) {
      const meta = ['Moved by ' + (c.wasted_by_name || 'someone'), c.wasted_at ? ui.timeAgo(c.wasted_at) : null, c.waste_reason ? '"' + c.waste_reason + '"' : null].filter(Boolean).join(' · ');
      const back = h('button', { type: 'button', class: 'cv-ch-back', text: 'Bring back' });
      back.addEventListener('click', e => { e.stopPropagation(); bringBack(c, back, reload); });
      const r = h('div', { class: 'cv-ch-row is-waste', role: 'listitem', 'data-id': c.id },
        h('span', { class: 'cv-ch-av' }, ui.avatar(c.avatar, c.title, 34)),
        h('div', { class: 'cv-ch-wname' },
          h('a', { class: 'cv-ch-link', href: '#' + chPath(c.id, 'vault'), text: c.title || 'Untitled channel' }),
          h('span', { class: 'cv-ch-wmeta', title: (c.wasted_at ? ui.fmtDateTime(c.wasted_at) : '') + (admin && c.team_name ? ' · ' + c.team_name : ''), text: meta })),
        h('span', { class: 'cv-ch-wpill', text: 'In waste' }),
        back);
      r.addEventListener('click', e => { if (e.target.closest('a,button,input')) return; CV.go(chPath(c.id, 'vault')); });
      return r;
    }
    /** Row ⋯ menu: Open channel / Refresh / Move to waste. */
    function rowMenu(c, btn) {
      popMenu(btn, [
        { label: 'Open channel', icon: 'arrowRight', onClick: () => CV.go(chPath(c.id, 'vault')) },
        canEdit ? { label: 'Refresh', icon: 'refresh', onClick: () => run(btn, async () => { await api.post('/api/channels/' + enc(c.id) + '/refresh'); ui.toast((c.title || 'Channel') + ' refreshed', 'success'); await reload(); }) } : null,
        { label: 'Move to waste', icon: 'archive', title: 'For a channel you are not working on right now', onClick: () => wasteDialog(c, reload) },
      ]);
    }
    function row(c) {
      if (st.waste) return wasteRow(c);
      const s = ui.STATUS[c.status] || [c.status || 'Unknown', ''];
      const att = needsAttention(c) && c.status !== 'strike' && c.status !== 'banned';
      const stTitle = s[0] + (att ? ' · needs attention' : '');
      const col = colors.get(c.team_id) || c.team_color || hashColor(c.team_name);
      const av = h('span', { class: 'cv-ch-av' }, ui.avatar(c.avatar, c.title, 26), canBulk ? selectBox(c) : null);
      // trailing facts at rest; on hover they are replaced by 2 quiet icon buttons
      const facts = h('span', { class: 'cv-ch-facts' },
        c.rank ? h('span', { class: 'cv-ch-rank cv-num', title: 'Rank #' + c.rank + (c.rankScore != null ? ' · score ' + c.rankScore : ''), text: '#' + c.rank }) : null,
        h('span', { class: 'cv-ch-subs cv-num', title: ui.fmtInt(c.subs) + ' subscribers', text: ui.fmtNum(c.subs) }),
        h('span', { class: 'cv-ch-sdot is-' + (s[1] || 'none') + (att ? ' is-att' : ''), role: 'img', title: stTitle, 'aria-label': 'Status: ' + stTitle }),
        h('span', { class: 'cv-ch-lock' + (c.has_2fa ? ' is-on' : ''), role: 'img', title: c.has_2fa ? '2FA on' : '2FA off', 'aria-label': c.has_2fa ? '2FA on' : '2FA off', html: ui.icon(c.has_2fa ? 'lock' : 'unlock') }));
      // 2026-12-10: monetization pill from the automatic ads check, right end of the name column (no new column).
      const mi = ui.monInfo(c);
      const monTip = c.mon_checked_at ? (c.mon_src === 'nexlev' ? 'Source: NexLev' : 'Ads on ' + (num(c.mon_ads)) + ' of ' + (num(c.mon_checked)) + ' newest videos') + ' · checked ' + ui.timeAgo(c.mon_checked_at) : 'Not checked yet';
      const monEl = st.archived ? null : h('span', { class: 'cv-ch-mon is-' + mi.key, title: monTip,
        html: ui.monChip(c) + '<span class="cv-ch-monago">' + (c.mon_checked_at ? ui.esc(ui.timeAgo(c.mon_checked_at)) : '') + '</span>' });
      const acts = h('span', { class: 'cv-ch-acts' },
        ui.ytUrl(c) ? iconBtn('external', 'Open on YouTube', () => window.open(ui.ytUrl(c), '_blank', 'noopener,noreferrer')) : null,
        iconBtn('mail', 'Copy Gmail', b => copyGmail(c, b)),
        CV.can('copy2fa') && c.has_2fa ? iconBtn('shield', 'Copy 2FA code', b => copy2fa(c, b)) : null);
      if (!st.archived) {
        const mb = iconBtn('more', 'More', b => rowMenu(c, b));
        mb.classList.add('cv-ch-rowmore'); mb.setAttribute('aria-haspopup', 'menu'); mb.setAttribute('aria-expanded', 'false');
        acts.appendChild(mb);
      }
      if (st.archived) {
        // Archived rows: why + when at rest; hover → Unarchive / (admin) Delete forever.
        facts.replaceChildren(
          c.archive_reason ? h('span', { class: 'cv-ch-areason', text: c.archive_reason }) : null,
          h('span', { class: 'cv-ch-ago', title: c.archived_at ? ui.fmtDateTime(c.archived_at) : null, text: c.archived_at ? ui.timeAgo(c.archived_at) : '' }));
        acts.replaceChildren(...[
          CV.can('delete') ? iconBtn('undo', 'Unarchive', b => run(b, async () => { await api.post('/api/channels/' + enc(c.id) + '/unarchive'); ui.toast((c.title || 'Channel') + ' is back in the list', 'success'); if (CV.paletteInvalidate) CV.paletteInvalidate(); await reload(); })) : null,
          admin && CV.channelArchive ? iconBtn('trash', 'Delete forever', () => CV.channelArchive.deleteForeverDialog(c, () => reload())) : null,
        ].filter(Boolean));
      }
      const r = h('div', { class: 'cv-ch-row' + (st.selected.has(c.id) ? ' is-selected' : '') + (st.archived ? ' is-archived' : ''), role: 'listitem', 'data-id': c.id },
        st.archived ? h('span', { class: 'cv-ch-av' }, ui.avatar(c.avatar, c.title, 26)) : av,
        h('div', { class: 'cv-ch-name' },
          h('a', { class: 'cv-ch-link', href: '#' + chPath(c.id, 'vault'), text: c.title || 'Untitled channel' }),
          c.handle
            ? (ui.ytUrl(c)
              ? h('a', { class: 'cv-ch-handle is-yt', href: ui.ytUrl(c), target: '_blank', rel: 'noopener noreferrer', title: 'Open on YouTube', text: c.handle })
              : h('span', { class: 'cv-ch-handle', text: c.handle }))
            : null,
          monEl),
        c.team_name
          ? h('span', { class: 'cv-ch-team', html: ui.teamDot(col) + '<span>' + ui.esc(String(c.team_name).replace(/^team\s+/i, '')) + '</span>' })
          : h('span', { class: 'cv-ch-team is-none', text: 'No team' }),
        h('span', { class: 'cv-ch-trail' }, facts, acts));
      r.addEventListener('click', e => { if (e.target.closest('a,button,input')) return; CV.go(chPath(c.id, 'vault')); });
      return r;
    }
    function listView(rows) {
      const lst = h('div', { class: 'cv-ch-list' + (st.waste ? ' is-waste' : '') + (st.selected.size ? ' has-sel' : '') + (canBulk && !st.waste ? ' can-sel' : ''), role: 'list', 'aria-label': 'Channels' });
      rows.forEach(c => lst.appendChild(row(c)));
      return lst;
    }

    /* ----- selection bar (only while rows are selected) ----- */
    function drawBulk() {
      const ids = Array.from(st.selected);
      if (!ids.length) { bulk.hidden = true; bulk.replaceChildren(); return; }
      bulk.hidden = false;
      const many = n => n + ' channel' + (n > 1 ? 's' : '');
      const moveBtn = admin ? ui.button('Move', { icon: 'users', kind: 'ghost', size: 'sm', onClick: () => popMenu(moveBtn, [{ head: 'Move ' + ids.length + ' to…' }].concat(teams.map(t => ({ label: ui.teamLabel(t.name), icon: 'users', onClick: () => doBulk(moveBtn, { action: 'move', team_id: t.id }, 'Move ' + many(ids.length) + ' to ' + ui.teamLabel(t.name) + '?') }))).concat(teams.length ? [] : [{ label: 'No teams yet', icon: 'info', disabled: true, onClick: () => {} }])) }) : null;
      const statusBtn = canEdit ? ui.button('Status', { icon: 'edit', kind: 'ghost', size: 'sm', onClick: () => popMenu(statusBtn, [{ head: 'Set status for ' + ids.length }].concat(STATUSES.map(s => ({ label: statusLabel(s), icon: 'check', onClick: () => doBulk(statusBtn, { action: 'status', status: s }, 'Set ' + many(ids.length) + ' to "' + statusLabel(s) + '"?') })))) }) : null;
      for (const b of [moveBtn, statusBtn]) if (b) { b.setAttribute('aria-haspopup', 'menu'); b.setAttribute('aria-expanded', 'false'); }
      const allIds = visible.map(c => c.id);
      const allOn = allIds.every(id => st.selected.has(id));
      const selAll = allOn ? null : ui.button('Select all ' + allIds.length, { kind: 'ghost', size: 'sm', onClick: () => { allIds.forEach(id => st.selected.add(id)); syncSel(); } });
      const clear = h('button', { type: 'button', class: 'cv-icon-btn cv-ch-bulk-x', title: 'Clear selection', 'aria-label': 'Clear selection', html: ui.icon('x') });
      clear.addEventListener('click', () => { st.selected.clear(); syncSel(); });
      put(bulk, h('span', { class: 'cv-ch-bulk-count', text: ids.length + ' selected' }), selAll, h('span', { class: 'cv-ch-bulk-sep' }), moveBtn, statusBtn, clear);
    }
    async function doBulk(btn, payload, question) {
      const ids = Array.from(st.selected);
      if (!(await ui.confirm({ title: 'Change ' + ids.length + ' channel' + (ids.length > 1 ? 's' : ''), message: question, confirmLabel: 'Apply' }))) return;
      try {
        const r = await ui.busy(btn, () => api.post('/api/channels/bulk', Object.assign({ ids }, payload)));
        const n = r && (r.updated != null) ? (Array.isArray(r.updated) ? r.updated.length : r.updated) : ids.length;
        ui.toast(n + ' channel' + (n === 1 ? '' : 's') + ' updated', 'success');
        st.selected.clear();
        await reload();
        if (CV.refreshBadges) CV.refreshBadges();
      } catch (e) { ui.toast(e.message, 'error'); }
    }
    function exportCsv(ids) {
      const set = new Set(ids);
      const rows = channels.filter(c => set.has(c.id));
      if (!rows.length) { ui.toast('Nothing to export', 'warn'); return; }
      const cols = [['title', 'Title'], ['handle', 'Handle'], ['url', 'YouTube'], ['team_name', 'Team'], ['niche', 'Niche'], ['status', 'Status'], ['subs', 'Subscribers'], ['views28', 'Views 28d'], ['last_upload_at', 'Last upload'], ['gmail_hint', 'Gmail (masked)'], ['has_2fa', '2FA'], ['backup_left', 'Backup codes left']];
      const cell = ui.csvCell;   // 2026-12-09: defuses spreadsheet formulas
      const csv = [cols.map(c => c[1]).join(',')].concat(rows.map(c => cols.map(([k]) => cell(k === 'url' ? ui.ytUrl(c) : k === 'has_2fa' ? (c.has_2fa ? 'on' : 'off') : c[k])).join(','))).join('\r\n');
      const a = h('a', { href: URL.createObjectURL(new Blob(['﻿' + csv], { type: 'text/csv;charset=utf-8' })), download: 'channels-' + new Date().toISOString().slice(0, 10) + '.csv' });
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 2000);
      ui.toast('Exported ' + rows.length + ' channel' + (rows.length === 1 ? '' : 's') + ' (no secrets)', 'success');
    }

    /* ----- add modal hook ----- */
    function openAddModal() {
      openAdd({ teams, niches: nicheList(), defaultTeam: st.team });
    }

    /* ----- first load ----- */
    try {
      await load();
    } catch (e) {
      if (!el.isConnected || e.status === 401) return;
      body.replaceChildren(h('div', { class: 'cv-ch-list cv-ch-list-empty' }, ui.errorState(e, () => CV.reload())));
      countEl.textContent = 'Your channels could not be loaded.';
      return;
    }
    if (!el.isConnected) return;
    draw();
    if (query.add === '1' && canAdd) openAddModal();
  }

  /* ======================================================================
     Add channel modal: link + preview first; logins tucked in "Login details".
     ====================================================================== */
  const B32 = /^[A-Z2-7]+=*$/;
  function normB32(s) { return String(s || '').replace(/[\s-]+/g, '').toUpperCase(); }
  // One code per line/comma; strips bullets/numbering ("* ", "- ", "1. "); Google's "4077 2301" stays ONE code.
  function parseCodes(text) {
    const out = [];
    String(text || '').split(/[\n\r,;|]+/).forEach(line => {
      const p = line.replace(/^\s*(?:[-*•·]+|\d{1,2}[.)])\s+/, '').trim();
      if (!p) return;
      const toks = p.split(/\s+/);
      if (toks.every(t => /^\d{4}$/.test(t))) {
        for (let i = 0; i < toks.length; i += 2) out.push(toks[i + 1] ? toks[i] + ' ' + toks[i + 1] : toks[i]);
      } else toks.forEach(t => { if (t) out.push(t); });
    });
    return out.filter(c => c.replace(/\s/g, '').length >= 4).slice(0, 50);
  }

  async function openAdd(opts) {
    const ui = CV.ui, h = ui.h, api = CV.api;
    opts = opts || {};
    if (!CV.can('add')) { ui.toast('Your key cannot add channels.', 'error'); return; }
    const admin = CV.isAdmin();
    let teams = opts.teams || [];
    if (admin && !teams.length) { try { teams = api.list(await api.get('/api/teams'), 'teams'); } catch (e) { teams = []; } }

    const field = (label, input, o) => {
      o = o || {};
      return h('label', { class: 'cv-field' + (o.cls ? ' ' + o.cls : '') },
        h('span', { class: 'cv-label', html: ui.esc(label) + (o.req ? ' <span class="cv-ch-req">*</span>' : '') }), input, o.extra || null);
    };
    const group = (ic, input, extra) => h('div', { class: 'cv-input-group' + (extra ? ' cv-ch-has-btn' : '') }, ui.iconEl(ic), input, extra || null);

    // link + preview
    const urlIn = h('input', { class: 'cv-input cv-ch-url', type: 'text', inputmode: 'url', placeholder: 'youtube.com/@channel or @handle', autocomplete: 'off', spellcheck: 'false', autofocus: true, 'aria-label': 'YouTube link' });
    const prev = h('div', { class: 'cv-ch-prev', hidden: true, 'aria-live': 'polite' });

    // team / niche / status
    const sess = (CV.session && CV.session.key) || {};
    let teamSel;
    if (admin) {
      teamSel = h('select', { class: 'cv-select' }, h('option', { value: '', text: teams.length ? 'Choose a team' : 'No team' }), teams.map(t => h('option', { value: t.id, text: ui.teamLabel(t.name) })));
      teamSel.value = opts.defaultTeam && teams.some(t => t.id === opts.defaultTeam) ? opts.defaultTeam : (teams[0] ? teams[0].id : '');
    } else {
      teamSel = h('select', { class: 'cv-select', disabled: true, title: 'Team keys always add to their own team' }, h('option', { value: sess.team_id || '', text: ui.teamLabel(sess.team_name) || 'Your team' }));
    }
    const listId = 'cvChNiches' + Math.random().toString(36).slice(2, 7);
    const nicheIn = h('input', { class: 'cv-input', type: 'text', placeholder: 'e.g. True Crime', list: listId, autocomplete: 'off', maxlength: '80' });
    const nicheList = h('datalist', { id: listId }, (opts.niches || []).map(n => h('option', { value: n })));
    const statusSel = h('select', { class: 'cv-select' }, STATUSES.map(s => h('option', { value: s, text: ui.STATUS[s][0] })));
    statusSel.value = 'active';

    // login details (vault)
    const gmailIn = h('input', { class: 'cv-input', type: 'email', placeholder: 'name@gmail.com', autocomplete: 'off', spellcheck: 'false' });
    const pwIn = h('input', { class: 'cv-input', type: 'password', placeholder: 'Account password', autocomplete: 'new-password', spellcheck: 'false' });
    const eye = h('button', { type: 'button', class: 'cv-icon-btn cv-ch-eye', 'aria-label': 'Show password', title: 'Show password', html: ui.icon('eye') });
    eye.addEventListener('click', () => {
      const show = pwIn.type === 'password';
      pwIn.type = show ? 'text' : 'password';
      eye.innerHTML = ui.icon(show ? 'eyeOff' : 'eye');
      eye.setAttribute('aria-label', show ? 'Hide password' : 'Show password'); eye.title = eye.getAttribute('aria-label');
    });
    const totpIn = h('input', { class: 'cv-input cv-mono', type: 'text', placeholder: 'JBSW Y3DP EHPK 3PXP', autocomplete: 'off', spellcheck: 'false' });
    const totpMsg = h('span', { class: 'cv-hint', text: 'The setup key from Google (letters A–Z and digits 2–7).' });
    const codesIn = h('textarea', { class: 'cv-textarea cv-mono', rows: '3', placeholder: 'One code per line (spaces or commas also work)', spellcheck: 'false' });
    const codesMsg = h('span', { class: 'cv-hint', text: 'Unused backup codes. Each one works once.' });
    const errBox = h('div', { class: 'cv-ch-formerr', role: 'alert', hidden: true });

    function checkTotp() {
      const v = normB32(totpIn.value);
      totpIn.classList.remove('is-invalid');
      totpMsg.className = 'cv-hint';
      if (!v) { totpMsg.textContent = 'The setup key from Google (letters A–Z and digits 2–7).'; return true; }
      if (!B32.test(v) || v.replace(/=+$/, '').length < 16) {
        totpIn.classList.add('is-invalid'); totpMsg.className = 'cv-error-text';
        totpMsg.textContent = !B32.test(v) ? 'Not a valid 2FA key. Use only letters A–Z and digits 2–7.' : 'Too short for a 2FA key (at least 16 characters).';
        return false;
      }
      totpMsg.className = 'cv-hint cv-ch-ok'; totpMsg.innerHTML = ui.icon('check') + 'Key format looks right (' + v.replace(/=+$/, '').length + ' characters)';
      return true;
    }
    totpIn.addEventListener('input', checkTotp);
    codesIn.addEventListener('input', () => { const n = parseCodes(codesIn.value).length; codesMsg.textContent = n ? n + ' code' + (n === 1 ? '' : 's') + ' found' : 'Unused backup codes. Each one works once.'; });
    gmailIn.addEventListener('input', () => gmailIn.classList.remove('is-invalid'));

    // "Use a Gmail from my pool": assigned / in-use Gmails of the team fill the login and link it (gmail_id).
    let poolGmail = null;
    const poolSel = h('select', { class: 'cv-select', 'aria-label': 'Use a Gmail from my pool' }, h('option', { value: '', text: 'Type the logins myself' }));
    const poolNote = h('span', { class: 'cv-gm-poolnote', text: 'Password, 2FA and backup codes are copied from the pool. Every copy is logged.', hidden: true });
    const poolBox = h('label', { class: 'cv-field cv-gm-poolpick', hidden: true }, h('span', { class: 'cv-label', text: 'Use a Gmail from my pool' }), poolSel, poolNote);
    let poolList = [];
    async function loadPool() {
      const team = admin ? teamSel.value : '';
      poolBox.hidden = true;
      if (admin && !team) return;
      try {
        const q = team ? { team, limit: 200 } : { limit: 200 };
        const [a, u] = await Promise.all([api.get('/api/gmails', Object.assign({ status: 'assigned' }, q)), api.get('/api/gmails', Object.assign({ status: 'in_use' }, q)).catch(() => null)]);
        poolList = api.list(a, 'gmails').concat(u ? api.list(u, 'gmails').filter(g => !g.channel_id) : []).filter(g => !team || g.team_id === team);
      } catch (e) { poolList = []; }
      poolSel.replaceChildren(h('option', { value: '', text: 'Type the logins myself' }), ...poolList.map(g => h('option', { value: g.id, text: g.email + (g.status === 'in_use' ? ' · in use' : '') + (g.secured ? ' · secured' : '') })));
      if (poolGmail && !poolList.some(g => g.id === poolGmail.id)) setPool(null);
      poolBox.hidden = !poolList.length;
    }
    function setPool(g) {
      poolGmail = g || null;
      poolSel.value = g ? g.id : '';
      poolNote.hidden = !g;
      [pwIn, totpIn, codesIn, gmailIn].forEach(i => { i.disabled = !!g; });
      if (g) { gmailIn.value = g.email; pwIn.value = ''; totpIn.value = ''; codesIn.value = ''; checkTotp(); }
      else if (gmailIn.value && poolList.some(x => x.email === gmailIn.value)) gmailIn.value = '';
    }
    poolSel.addEventListener('change', () => setPool(poolList.find(g => g.id === poolSel.value)));
    if (admin) teamSel.addEventListener('change', loadPool);
    loadPool();

    const login = h('details', { class: 'cv-ch-login' },
      h('summary', { class: 'cv-ch-login-sum', html: ui.icon('lock') + '<span class="cv-ch-login-t">Login details</span><span class="cv-ch-login-hint">Gmail, password, 2FA · optional, encrypted</span>' + ui.icon('chevronDown', { cls: 'cv-ch-login-chev' }) }),
      h('div', { class: 'cv-stack cv-ch-login-body' },
        field('Gmail', group('mail', gmailIn)),
        field('Password', group('lock', pwIn, eye)),
        field('2FA key', group('key', totpIn), { extra: totpMsg }),
        field('Backup codes', codesIn, { extra: codesMsg })));

    const bodyEl = h('div', { class: 'cv-stack cv-ch-add' },
      h('p', { class: 'cv-ch-add-lead', text: 'Paste the channel link. We fetch the name, avatar and numbers for you.' }),
      group('external', urlIn),
      prev,
      h('div', { class: 'cv-ch-grid2' },
        field('Team', teamSel, { req: admin && teams.length > 0 }),
        field('Status', statusSel)),
      field('Niche', h('div', null, nicheIn, nicheList)),
      poolBox,
      login,
      errBox);

    // ----- live preview -----
    let seq = 0, lastUrl = '';
    function showPrev(node) { prev.hidden = !node; prev.replaceChildren(...(node ? [node] : [])); }
    async function preview() {
      const url = urlIn.value.trim();
      if (url === lastUrl) return;
      lastUrl = url;
      const my = ++seq;
      urlIn.classList.remove('is-invalid');
      if (url.length < 3) { showPrev(null); return; }
      showPrev(h('div', { class: 'cv-ch-prev-card is-loading' }, h('span', { class: 'cv-skel cv-skel-circle cv-ch-prev-skav' }), h('div', { class: 'cv-stack', style: { gap: '8px', flex: '1' } }, h('span', { class: 'cv-skel cv-skel-line', style: { width: '50%' } }), h('span', { class: 'cv-skel cv-skel-line', style: { width: '70%' } })), h('span', { class: 'cv-sr-only', text: 'Looking up the channel…' })));
      try {
        const r = await api.post('/api/channels/preview', { url });
        if (my !== seq) return;
        const m = (r && r.channel) || r || {};
        const bits = [m.subs != null ? ui.fmtNum(m.subs) + ' subscribers' : null, m.videos != null ? ui.fmtInt(m.videos) + ' videos' : null].filter(Boolean).join(' · ');
        let status;
        if (r.duplicate) {
          status = typeof r.duplicate === 'string'
            ? h('span', { class: 'cv-ch-prev-dup', html: ui.icon('alert') + 'Already in the vault · ' }, h('a', { href: '#' + chPath(r.duplicate), class: 'cv-link', text: 'Open it', onClick: () => m_.close() }))
            : h('span', { class: 'cv-ch-prev-dup', html: ui.icon('alert') + 'Already in the vault (another team has it)' });
        } else status = h('span', { class: 'cv-ch-prev-ok', html: ui.icon('check') + 'Found on YouTube' });
        showPrev(h('div', { class: 'cv-ch-prev-card' },
          ui.avatar(m.avatar, m.title, 56),
          h('div', { class: 'cv-ch-prev-text' },
            h('div', { class: 'cv-ch-prev-title', text: m.title || 'Untitled channel' }),
            h('div', { class: 'cv-ch-prev-sub', text: [m.handle, bits].filter(Boolean).join(' · ') }),
            status)));
      } catch (e) {
        if (my !== seq) return;
        showPrev(h('div', { class: 'cv-ch-prev-card is-error' }, h('span', { class: 'cv-ch-prev-erricon', html: ui.icon('alert') }),
          h('div', { class: 'cv-ch-prev-text' }, h('div', { class: 'cv-ch-prev-title', text: 'Channel not found' }), h('div', { class: 'cv-ch-prev-sub', text: e.message || 'Check the link and try again.' }))));
      }
    }
    const debPrev = ui.debounce(preview, 600);
    urlIn.addEventListener('input', debPrev);
    urlIn.addEventListener('paste', () => setTimeout(preview, 0));
    urlIn.addEventListener('blur', () => setTimeout(preview, 0));
    urlIn.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); preview(); } });

    function fail(msg, focusEl, linkId) {
      errBox.hidden = false;
      put(errBox, ui.iconEl('alert'), h('span', { text: msg }), linkId ? h('a', { class: 'cv-link', href: '#' + chPath(linkId), text: 'Open the existing channel', onClick: () => m_.close() }) : null);
      if (focusEl) { if (login.contains(focusEl)) login.open = true; focusEl.focus(); }
      return false;
    }

    async function save() {
      errBox.hidden = true;
      const url = urlIn.value.trim();
      if (!url) { urlIn.classList.add('is-invalid'); return fail('Paste the channel\'s YouTube link first.', urlIn); }
      if (admin && teams.length && !teamSel.value) return fail('Choose a team for this channel.', teamSel);
      const gmail = gmailIn.value.trim();
      if (gmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(gmail)) { gmailIn.classList.add('is-invalid'); return fail('That Gmail address does not look right.', gmailIn); }
      if (!checkTotp()) return fail('Fix the 2FA key or leave it empty.', totpIn);
      const secrets = {};
      if (gmail && !poolGmail) secrets.gmail = gmail;
      if (pwIn.value) secrets.password = pwIn.value;
      const tk = normB32(totpIn.value); if (tk) secrets.totp_secret = tk;
      const codes = parseCodes(codesIn.value); if (codes.length) secrets.backup_codes = codes.map(code => ({ code, used: false }));
      const payload = { url, niche: nicheIn.value.trim(), status: statusSel.value, secrets };
      if (admin) payload.team_id = teamSel.value || null;
      if (poolGmail) payload.gmail_id = poolGmail.id;
      try {
        const r = await api.post('/api/channels', payload);
        const ch = (r && r.channel) || r || {};
        ui.toast((ch.title || 'Channel') + ' added to the vault', 'success');
        m_.close();
        if (CV.paletteInvalidate) CV.paletteInvalidate();
        if (ch.id) CV.go(chPath(ch.id)); else CV.reload();
        return true;
      } catch (e) {
        if (e.status === 409) {
          const id = e.data && e.data.id;
          return fail('This channel is already in the vault.', null, typeof id === 'string' ? id : null);
        }
        if (e.status === 401) { m_.close(); return true; }
        return fail(e.message || 'Could not save the channel.');
      }
    }

    const m_ = ui.modal({
      title: 'Add a channel', size: 'sm', body: bodyEl,
      actions: [
        { label: 'Cancel', kind: 'ghost' },
        { label: 'Save channel', kind: 'primary', onClick: () => save().then(() => false) },
      ],
    });
    m_.el.classList.add('cv-ch-addmodal');
    if (typeof CV.onLeave === 'function') CV.onLeave(() => { try { m_.close(); } catch (e) { /* already closed */ } });
  }

  CV.pages['channels'] = { title: 'Channels', render, openAdd };
})();
