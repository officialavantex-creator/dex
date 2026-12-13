/* Ctrl K command palette.
   CV.palette.open(query?) / close() / toggle(). Searches channels (title, handle, Gmail hint, team, niche) + pages;
   quick actions for the highlighted channel: copy 2FA code, copy password, open vault, open on YouTube. */
(function () {
  'use strict';
  const CV = window.CV = window.CV || {};
  const ui = CV.ui, api = CV.api, h = ui.h, icon = ui.icon;

  let cache = null, cacheAt = 0;
  let overlay = null, input = null, listEl = null, prevFocus = null;
  let rows = [], active = 0, activeKey = null;
  let matches = [], pageMatches = [], current = null, loadErr = null;

  async function channels() {
    if (cache && Date.now() - cacheAt < 60000) return cache;
    const r = await api.get('/api/channels');
    cache = api.list(r, 'channels'); cacheAt = Date.now();
    return cache;
  }
  CV.paletteInvalidate = () => { cache = null; };

  function pages() {
    // Same pages and same rules as the rail (app.js NAV): admin pages for admins, Settings for whoever has a tab.
    const p = [['Overview', '#/overview', 'home'], ['Channels', '#/channels', 'channels'], ['Gmails', '#/gmails', 'mail'],
      ['Research', '#/research', 'trending'], ['Review', '#/review', 'shield'], ['Alerts', '#/alerts', 'bell']];
    if (CV.isAdmin()) p.push(['Teams', '#/teams', 'users'], ['People & keys', '#/keys', 'key'], ['Activity', '#/activity', 'activity'], ['Import', '#/import', 'import'], ['Finances', '#/finance', 'wallet']);
    if (CV.isAdmin() || (CV.settingsTabs && CV.settingsTabs.list().some(t => !t.adminOnly))) p.push(['Settings', '#/settings', 'settings']);
    return p;
  }
  function score(c, q) {
    if (!q) return 1;
    const t = (c.title || '').toLowerCase();
    if (t.startsWith(q)) return 100;
    if (t.split(/\s+/).some(w => w.startsWith(q))) return 80;
    if (t.includes(q)) return 60;
    return [c.handle, c.gmail_hint, c.team_name, c.niche].join(' ').toLowerCase().includes(q) ? 30 : 0;
  }
  /* 2026-12-09: the cached list only has the masked Gmail hint, so a pasted full address never matched.
     Ask the server (same q search as the Channels page, 3+ characters) when there is an @ or nothing matched here. */
  const needsServer = (q, localCount) => q.length >= 3 && (q.includes('@') || !localCount);
  function mergeHits(local, remote, max) {
    const seen = new Set(local.map(c => c.id));
    return local.concat((remote || []).filter(c => c && !seen.has(c.id))).slice(0, max);
  }
  let remote = { q: null, list: [] }, remoteTimer = null, remoteSeq = 0;
  function askServer(q) {
    clearTimeout(remoteTimer);
    const my = ++remoteSeq;
    remoteTimer = setTimeout(async () => {
      try {
        const r = await api.get('/api/channels', { q });
        if (my !== remoteSeq || !overlay) return;
        remote = { q, list: api.list(r, 'channels') };
        update();
      } catch (e) { /* the local matches stay */ }
    }, 250);
  }
  const leadIcon = name => h('span', { class: 'cv-pal-icon', html: icon(name) });

  /* ---------- open / close ---------- */
  function open(q) {
    if (overlay) { input.focus(); return; }
    if (!CV.session || !CV.session.authed) return;
    prevFocus = document.activeElement;
    input = h('input', { class: 'cv-palette-input', type: 'text', placeholder: 'Search channels, Gmail, teams…', 'aria-label': 'Search', autocomplete: 'off', spellcheck: 'false', role: 'combobox', 'aria-expanded': 'true', 'aria-controls': 'cv-pal-list', 'aria-autocomplete': 'list' });
    const clear = h('button', { type: 'button', class: 'cv-palette-clear', 'aria-label': 'Clear search', html: icon('x'), onClick: () => { input.value = ''; input.focus(); update(); } });
    listEl = h('div', { class: 'cv-palette-list', id: 'cv-pal-list', role: 'listbox' });
    const foot = h('div', { class: 'cv-palette-foot' },
      h('span', { class: 'cv-kbd', text: 'Enter' }), 'open', '·', h('span', { class: 'cv-kbd', text: 'Ctrl C' }), 'copy', '·', h('span', { class: 'cv-kbd', text: 'Esc' }), 'close');
    const box = h('div', { class: 'cv-palette', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Search' },
      h('div', { class: 'cv-palette-search' }, ui.iconEl('search'), input, clear), listEl, foot);
    overlay = h('div', { class: 'cv-palette-overlay' }, box);
    overlay.addEventListener('mousedown', e => { if (e.target === overlay) close(); });
    input.addEventListener('input', ui.debounce(update, 60));
    input.addEventListener('keydown', onKey);
    box.addEventListener('keydown', e => { if (e.key === 'Tab') { e.preventDefault(); input.focus(); } });
    document.body.appendChild(overlay);
    document.body.classList.add('cv-noscroll');
    input.value = q || '';
    input.focus();
    activeKey = null; current = null; loadErr = null;
    listEl.appendChild(h('div', { class: 'cv-palette-empty' }, ui.skeleton('list', 3)));
    channels().then(update).catch(e => { loadErr = e; update(); });
  }
  function close() {
    if (!overlay) return;
    overlay.remove(); overlay = null; rows = []; current = null; clearTimeout(remoteTimer); remoteSeq++;
    if (!document.querySelector('.cv-overlay')) document.body.classList.remove('cv-noscroll');
    if (prevFocus && prevFocus.isConnected) try { prevFocus.focus(); } catch (e) { /* ignore */ }
  }
  function toggle() { if (overlay) close(); else open(); }

  /* ---------- model ---------- */
  function update() {
    if (!overlay) return;
    const q = input.value.trim().toLowerCase();
    const all = cache || [];
    matches = all.map(c => [score(c, q), c]).filter(x => x[0] > 0)
      .sort((a, b) => b[0] - a[0] || (b[1].subs || 0) - (a[1].subs || 0)).slice(0, q ? 6 : 5).map(x => x[1]);
    if (remote.q === q) matches = mergeHits(matches, remote.list, 6);
    else if (needsServer(q, matches.length)) askServer(q);
    else { clearTimeout(remoteTimer); remoteSeq++; }
    pageMatches = pages().filter(p => !q || p[0].toLowerCase().includes(q));
    if (!(current && matches.some(c => c.id === current.id))) current = matches[0] || null;
    activeKey = current ? 'ch:' + current.id : null;
    draw();
  }

  /* ---------- view ---------- */
  function section(label) { listEl.appendChild(h('div', { class: 'cv-palette-section', text: label })); }
  function addRow(o) {
    const i = rows.length;
    const el = h('div', { class: 'cv-pal-row', role: 'option', id: 'cv-pal-' + i, 'aria-selected': 'false' },
      o.lead, h('div', { class: 'cv-pal-main' }, h('div', { class: 'cv-pal-title', text: o.title }), o.sub ? h('div', { class: 'cv-pal-sub', text: o.sub }) : null),
      h('span', { class: 'cv-pal-end' }, o.end || null));
    el.addEventListener('mousemove', () => { if (active !== i) setActive(i, true); });
    el.addEventListener('click', () => run(o));
    listEl.appendChild(el);
    o.el = el; rows.push(o);
  }
  function draw() {
    const q = input.value.trim();
    listEl.replaceChildren(); rows = [];
    if (loadErr) { listEl.appendChild(h('div', { class: 'cv-palette-empty', text: loadErr.message })); }
    if (matches.length) {
      section(q ? 'Channels' : 'Top channels');
      matches.forEach(c => addRow({ key: 'ch:' + c.id, kind: 'channel', channel: c, title: c.title || c.handle || 'Untitled', sub: [ui.teamLabel(c.team_name), c.gmail_hint].filter(Boolean).join(' · '), lead: ui.avatar(c.avatar, c.title, 34, { square: true }), end: h('span', { class: 'cv-kbd cv-pal-enter', html: icon('enter', { size: 14 }) }) }));
    }
    if (current) {
      const c = current, t = c.title || 'channel';
      section('Quick actions');
      if (c.has_2fa && CV.can('copy2fa')) {
        const badge = h('span', { class: 'cv-pal-code', text: '··· ···' });
        // 2026-12-09: no fetch here. Just opening the palette or moving over rows used to log "viewed the 2FA code"
        // and eat the reveal limit; the code is asked for only on Enter / click / Ctrl+C (run()).
        addRow({ key: 'totp', kind: 'act', act: 'totp', channel: c, title: 'Copy 2FA code - ' + t, lead: leadIcon('shieldCheck'), end: badge });
      }
      if (CV.can('reveal')) addRow({ key: 'pw', kind: 'act', act: 'password', channel: c, title: 'Copy password - ' + t, lead: leadIcon('key'), end: ui.iconEl('copy') });
      addRow({ key: 'vault', kind: 'act', act: 'vault', channel: c, title: 'Open vault - ' + t, lead: leadIcon('vault'), end: ui.iconEl('external') });
      if (ui.ytUrl(c)) addRow({ key: 'yt', kind: 'act', act: 'youtube', channel: c, title: 'Open on YouTube', lead: leadIcon('channels'), end: ui.iconEl('external') });
    }
    if (pageMatches.length && (q || !matches.length)) {
      section('Pages');
      pageMatches.slice(0, 5).forEach(p => addRow({ key: 'pg:' + p[1], kind: 'page', title: 'Go to ' + p[0], href: p[1], lead: leadIcon(p[2]) }));
    }
    if (!rows.length && !loadErr) listEl.appendChild(h('div', { class: 'cv-palette-empty', text: (cache && cache.length) ? 'Nothing matches “' + q + '”.' : 'No channels in your vault yet.' }));
    const idx = rows.findIndex(r => r.key === activeKey);
    setActive(idx < 0 ? 0 : idx, false, true);
  }
  function setActive(i, fromMouse, noRedraw) {
    if (!rows.length) { active = 0; input.removeAttribute('aria-activedescendant'); return; }
    active = Math.max(0, Math.min(rows.length - 1, i));
    const r = rows[active];
    activeKey = r.key;
    if (!noRedraw && r.kind === 'channel' && (!current || current.id !== r.channel.id)) { current = r.channel; draw(); return; }
    rows.forEach((x, j) => { x.el.classList.toggle('is-active', j === active); x.el.setAttribute('aria-selected', j === active ? 'true' : 'false'); });
    input.setAttribute('aria-activedescendant', r.el.id);
    if (!fromMouse) r.el.scrollIntoView({ block: 'nearest' });
  }

  /* ---------- keys + actions ---------- */
  function onKey(e) {
    if (e.key === 'ArrowDown') { e.preventDefault(); setActive(active + 1 >= rows.length ? 0 : active + 1); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setActive(active - 1 < 0 ? rows.length - 1 : active - 1); }
    else if (e.key === 'Enter') { e.preventDefault(); if (rows[active]) run(rows[active]); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); }
    else if ((e.ctrlKey || e.metaKey) && (e.key === 'c' || e.key === 'C')) {
      if (input.selectionStart !== input.selectionEnd) return;      // let normal copy of selected text work
      const r = rows[active]; if (!r || !r.channel) return;
      e.preventDefault();
      const c = r.channel;
      if (r.kind === 'act' && (r.act === 'totp' || r.act === 'password')) run(r);
      else if (c.has_2fa && CV.can('copy2fa')) run({ kind: 'act', act: 'totp', channel: c });
      else if (CV.can('reveal')) run({ kind: 'act', act: 'password', channel: c });
      else ui.toast('Nothing to copy for this channel', 'warn');
    }
  }
  async function run(r) {
    if (r.kind === 'page') { close(); CV.go(r.href); return; }
    const c = r.channel; if (!c) return;
    if (r.kind === 'channel') { close(); CV.go('/channels/' + encodeURIComponent(c.id) + '/overview'); return; }
    try {
      if (r.act === 'totp') {
        const code = (await api.totp(c.id)).code;   // never cached: a live code must not survive close / lock
        close(); await ui.copyText(code, { field: 'totp', channelId: c.id, label: '2FA code for ' + c.title + ' copied' });
      } else if (r.act === 'password') {
        close();   // close first so a "confirm your key" prompt is not hidden behind the palette
        const v = await api.reveal(c.id, 'password');
        await ui.copyText(v, { field: 'password', channelId: c.id, label: 'Password for ' + c.title + ' copied' });
      } else if (r.act === 'vault') { close(); CV.go('/channels/' + encodeURIComponent(c.id) + '/vault'); }
      else if (r.act === 'youtube') { close(); window.open(ui.ytUrl(c), '_blank', 'noopener,noreferrer'); }
    } catch (e) { if (e.code !== 'cancelled') ui.toast(e.message, 'error'); }
  }

  CV.palette = { open, close, toggle, _test: { pages, needsServer, mergeHits } };
})();
