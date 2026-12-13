/* App shell: session boot, hash router, rail, phone bar, theme, idle auto-lock, signed-out pages.
   Global: window.CV = { pages, api, ui, session, account, go(path), route, lock(reason), refreshBadges(), isAdmin(),
   can(perm), onLeave(fn), settingsTabs, overviewSlots, mock } */
(function () {
  'use strict';
  const CV = window.CV = window.CV || {};
  CV.pages = CV.pages || {};
  const ui = CV.ui, api = CV.api, h = ui.h, icon = ui.icon;
  const BRAND = Object.assign({ name: '', short: '', tagline: '', logo: '', supportEmail: '', legalEntity: '' }, window.BRAND || {});   // every text comes from public/brand.js
  CV.brand = BRAND;

  CV.session = null;
  CV.account = null;          // GET /api/account: {hasAccount, name, email, role, teamId, workspace:{id,name,plan}, hasRecovery, passwordChangedAt, recoveryChangedAt, isOwner}
  CV.route = null;
  let leaveFns = [];
  let renderSeq = 0;
  let shell = null;           // {app, rail, pageHost, badge, ...}
  let badgeTimer = null;
  let view = 'boot';          // 'boot' | 'login' | 'public' | 'app' | 'blocked'

  /* ---------- helpers ---------- */
  CV.isAdmin = () => !!(CV.session && CV.session.key && CV.session.key.role === 'admin');
  CV.can = perm => CV.isAdmin() || !!(CV.session && CV.session.key && CV.session.key.perms && CV.session.key.perms[perm]);
  CV.onLeave = fn => { if (typeof fn === 'function') leaveFns.push(fn); };
  CV.go = path => {
    path = String(path || '/overview');
    if (path[0] === '#') path = path.slice(1);
    if (path[0] !== '/') path = '/' + path;
    if (location.hash === '#' + path) route(); else location.hash = path;
  };
  CV.reload = () => render();
  const authed = () => !!(CV.session && CV.session.authed);

  /* ---------- theme ---------- */
  function theme() { return document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark'; }
  function setTheme(t) {
    document.documentElement.setAttribute('data-theme', t);
    try { localStorage.setItem('cv.theme', t); } catch (e) { /* ignore */ }
    document.querySelectorAll('[data-cv-theme-btn]').forEach(b => { b.innerHTML = icon(t === 'light' ? 'moon' : 'sun'); b.setAttribute('aria-label', t === 'light' ? 'Switch to dark theme' : 'Switch to light theme'); b.title = b.getAttribute('aria-label'); });
  }
  CV.toggleTheme = () => setTheme(theme() === 'light' ? 'dark' : 'light');
  function themeButton() {
    const b = h('button', { type: 'button', class: 'cv-icon-btn cv-theme-btn', 'data-cv-theme-btn': '', onClick: CV.toggleTheme });
    b.innerHTML = icon(theme() === 'light' ? 'moon' : 'sun');
    b.setAttribute('aria-label', theme() === 'light' ? 'Switch to dark theme' : 'Switch to light theme'); b.title = b.getAttribute('aria-label');
    return b;
  }
  CV.themeButton = themeButton;

  /* ---------- routes ----------
     A page is one file that sets CV.pages[key] = { title, render(el, params) }. Who may open it is decided here:
     ADMIN_PAGES = admins only · GATED = an extra condition · PUBLIC = shown without a session (signed-out frame). */
  const ADMIN_PAGES = new Set(['teams', 'team', 'keys', 'activity', 'import', 'gmail-import', 'finance']);
  const table = o => Object.assign(Object.create(null), o);   // no inherited names: '#/constructor' is just an unknown page
  const GATED = table({});
  const PUBLIC = table({ setup: 'Set up', join: 'Join your team', reset: 'Reset your password' });
  const TITLES = table({ overview: 'Overview', channels: 'Channels', channel: 'Channel', gmails: 'Gmails', 'gmail-import': 'Import Gmails', finance: 'Finances', research: 'Research', review: 'Review', alerts: 'Alerts', insights: 'Insights', teams: 'Teams', team: 'Team', keys: 'People & keys', activity: 'Activity', import: 'Import', settings: 'Settings' });
  function parseHash() {
    let raw = location.hash.replace(/^#/, '') || '/overview';
    if (raw[0] !== '/') raw = '/' + raw;
    const qi = raw.indexOf('?');
    const path = qi >= 0 ? raw.slice(0, qi) : raw;
    const query = {};
    if (qi >= 0) new URLSearchParams(raw.slice(qi + 1)).forEach((v, k) => { query[k] = v; });
    const seg = path.split('/').filter(Boolean).map(s => { try { return decodeURIComponent(s); } catch (e) { return s; } });
    let key = seg[0] || 'overview';
    const params = { path, query, segments: seg };
    if (key === 'channels' && seg[1]) { key = 'channel'; params.id = seg[1]; params.tab = seg[2] || 'vault'; }
    else if (key === 'teams' && seg[1]) { key = 'team'; params.id = seg[1]; }
    else if (key === 'gmails' && seg[1] === 'import') key = 'gmail-import';
    else if (key === 'settings') params.tab = seg[1] || null;          // #/settings/<tabId>
    else if (seg[1]) params.id = seg[1];
    return { key, params, section: seg[0] || 'overview' };
  }

  /* ---------- one-time links: #/join/<token>, #/reset/<token> ----------
     The token is read from the hash, kept in memory only and removed from the address bar at once (so it is not
     in the history, a screenshot of the bar or a copied link). The page gets it as params.token. */
  const linkTokens = {};
  function takeLinkToken() {
    const m = /^#\/(join|reset)\/([^/?#]+)/.exec(location.hash || '');
    if (!m) return;
    let t = m[2];
    try { t = decodeURIComponent(t); } catch (e) { /* keep */ }
    if (/^[A-Za-z0-9_-]{8,200}$/.test(t)) linkTokens[m[1]] = t;
    try { history.replaceState(null, '', location.pathname + location.search + '#/' + m[1]); } catch (e) { /* ignore */ }
  }
  const publicKey = () => { const k = parseHash().key; return Object.prototype.hasOwnProperty.call(PUBLIC, k) ? k : null; };

  /* ---------- rail ---------- */
  // Sleek rail: three quiet groups, no section labels (a little air separates them). Team members see the first group only.
  // admin:true = admins only · when() = an extra condition (checked when the rail is built, after CV.account is known).
  const NAV = [
    { items: [
      { key: 'overview', label: 'Overview', icon: 'home', href: '#/overview' },
      { key: 'channels', label: 'Channels', icon: 'channels', href: '#/channels' },
      { key: 'gmails', label: 'Gmails', icon: 'mail', href: '#/gmails', gbadge: true },
      { key: 'finance', label: 'Finances', icon: 'wallet', href: '#/finance', admin: true },
      { key: 'research', label: 'Research', icon: 'trending', href: '#/research' },
      { key: 'review', label: 'Review', icon: 'shield', href: '#/review' },
      { key: 'alerts', label: 'Alerts', icon: 'bell', href: '#/alerts', badge: true },
    ] },
    { admin: true, items: [
      { key: 'teams', label: 'Teams', icon: 'users', href: '#/teams' },
      { key: 'keys', label: 'People & keys', icon: 'key', href: '#/keys' },
      { key: 'activity', label: 'Activity', icon: 'activity', href: '#/activity' },
    ] },
  ];
  // Settings sits at the rail bottom, above the account. Everybody who has at least one tab sees it.
  const SETTINGS_ITEM = { key: 'settings', label: 'Settings', icon: 'settings', href: '#/settings' };
  const hasSettings = () => CV.isAdmin() || (CV.settingsTabs ? CV.settingsTabs.list().some(t => !t.adminOnly) : false);
  function railItem(it) {
    const a = h('a', { class: 'cv-rail-item', href: it.href, 'data-nav': it.key, title: it.label },
      ui.iconEl(it.icon), h('span', { class: 'cv-rail-label', text: it.label }));
    if (it.badge) { const b = h('span', { class: 'cv-rail-badge', hidden: true, 'aria-label': 'open alerts' }); a.appendChild(b); a._badge = b; }
    if (it.gbadge) { const b = h('span', { class: 'cv-rail-badge', hidden: true, 'aria-label': CV.isAdmin() ? 'pending Gmail requests' : 'Gmails ready to use' }); a.appendChild(b); a._gbadge = b; }
    return a;
  }
  const KBD = navigator.platform && /Mac/.test(navigator.platform) ? '⌘K' : 'Ctrl K';

  /* ---------- account menu (rail bottom; opens upward) ---------- */
  function accountBlock() {
    const k = CV.session.key || {};
    const acc = CV.account || {};
    const admin = CV.isAdmin();
    const roleText = admin ? 'Admin' : ui.teamLabel(k.team_name) || 'Team';
    const name = acc.name || k.name || 'Signed in';
    const where = acc.workspace && acc.workspace.name ? acc.workspace.name : '';
    const userBtn = h('button', { type: 'button', class: 'cv-user-btn', 'aria-haspopup': 'menu', 'aria-expanded': 'false', title: name + ' · ' + roleText },
      ui.avatar(k.picture || null, name || 'User', 26, { cls: 'cv-user-avatar' }),
      h('span', { class: 'cv-user-meta' }, h('span', { class: 'cv-user-name', text: name }), h('span', { class: 'cv-user-role', text: roleText })));
    const wrap = h('div', { class: 'cv-user' }, userBtn);
    let menu = null;
    function closeMenu() { if (menu) { menu.remove(); menu = null; userBtn.setAttribute('aria-expanded', 'false'); document.removeEventListener('mousedown', outside, true); document.removeEventListener('keydown', esc, true); } }
    function outside(e) { if (!wrap.contains(e.target)) closeMenu(); }
    function esc(e) { if (e.key === 'Escape') { closeMenu(); userBtn.focus(); } }
    userBtn.addEventListener('click', () => {
      if (menu) return closeMenu();
      const line = acc.email ? acc.email + (where ? ' · ' + where : '') : (admin ? 'Admin · all teams' : roleText + (k.perms ? ' · ' + Object.keys(k.perms).filter(p => k.perms[p]).join(', ') : ''));
      menu = h('div', { class: 'cv-menu cv-menu-up', role: 'menu' },
        h('div', { class: 'cv-menu-head' }, h('strong', null, name, ' ', h('span', { class: 'cv-role-chip' + (admin ? '' : ' is-team'), text: roleText })), h('span', { text: line })),
        hasSettings() ? h('a', { class: 'cv-menu-item', role: 'menuitem', href: '#/settings', onClick: closeMenu }, ui.iconEl('settings'), 'Settings') : null,
        h('button', { type: 'button', class: 'cv-menu-item', role: 'menuitem', onClick: () => { closeMenu(); showHelp(); } }, ui.iconEl('help'), 'Keyboard shortcuts'),
        h('button', { type: 'button', class: 'cv-menu-item is-danger', role: 'menuitem', onClick: () => { closeMenu(); logout(); } }, ui.iconEl('logout'), 'Lock & log out'));
      wrap.appendChild(menu); userBtn.setAttribute('aria-expanded', 'true');
      document.addEventListener('mousedown', outside, true); document.addEventListener('keydown', esc, true);
      const first = menu.querySelector('.cv-menu-item'); if (first) first.focus();
    });
    return wrap;
  }

  function buildRail() {
    const admin = CV.isAdmin();
    const nav = h('nav', { class: 'cv-rail-nav', 'aria-label': 'Main' });
    let badge = null, gbadge = null;
    let first = true;
    NAV.forEach(sec => {
      if (sec.admin && !admin) return;
      if (!first) nav.appendChild(h('div', { class: 'cv-rail-gap', 'aria-hidden': 'true' }));
      first = false;
      sec.items.forEach(it => {
        if (it.admin && !admin) return;
        if (it.when && !it.when()) return;
        const el = railItem(it); if (el._badge) badge = el._badge; if (el._gbadge) gbadge = el._gbadge; nav.appendChild(el);
      });
    });
    // No top bar: search sits at the rail top, theme + account at the rail bottom.
    const search = h('button', { type: 'button', class: 'cv-rail-search', 'aria-label': 'Search channels (' + KBD + ')', title: 'Search (' + KBD + ')', onClick: () => { closeRail(); if (CV.palette) CV.palette.open(); } },
      ui.iconEl('search'), h('span', { class: 'cv-rail-label', text: 'Search' }), h('span', { class: 'cv-kbd', text: KBD }));
    const bottom = h('div', { class: 'cv-rail-bottom' },
      hasSettings() ? railItem(SETTINGS_ITEM) : null,
      h('div', { class: 'cv-rail-foot' }, accountBlock(), themeButton()));
    const rail = h('aside', { class: 'cv-rail', id: 'cv-rail', 'aria-label': 'Navigation' },
      h('a', { class: 'cv-rail-brand' + (BRAND.wordmark ? ' has-wm' : ''), href: '#/overview', 'aria-label': BRAND.name + ' home' },
        h('span', { class: 'cv-rail-logo' }, ui.brandMark(BRAND.wordmark ? 40 : 34)),
        h('span', { class: 'cv-rail-brandtext' }, h('div', { class: 'cv-rail-name' }, ui.wordmark(BRAND.name)))),
      search, nav, bottom);
    rail.addEventListener('click', e => { if (e.target.closest('a.cv-rail-item, a.cv-rail-brand')) closeRail(); });
    return { rail, badge, gbadge };
  }
  function openRail() { if (!shell) return; shell.app.classList.add('is-rail-open'); shell.scrim.hidden = false; const f = shell.rail.querySelector('.cv-rail-item'); if (f) f.focus(); }
  function closeRail() { if (!shell) return; shell.app.classList.remove('is-rail-open'); shell.scrim.hidden = true; }

  /* ---------- phone bar (only shown below 761px: the rail is off-canvas there) ---------- */
  function buildTopbar() {
    const menuBtn = h('button', { type: 'button', class: 'cv-icon-btn cv-topbar-menu', 'aria-label': 'Open menu', 'aria-controls': 'cv-rail', html: icon('menu'), onClick: openRail });
    const search = h('button', { type: 'button', class: 'cv-search-pill', 'aria-label': 'Search channels', onClick: () => CV.palette && CV.palette.open() },
      ui.iconEl('search'), h('span', { class: 'cv-search-pill-text', text: 'Search channels, Gmail…' }));
    return h('header', { class: 'cv-topbar' }, menuBtn, ui.brandMark(26, 'cv-topbar-logo'), search);
  }

  /* ---------- shell ---------- */
  function mountShell() {
    const root = document.getElementById('app');
    const r = buildRail();
    const pageHost = h('main', { class: 'cv-page', id: 'cv-page', tabindex: '-1' });
    const scrim = h('div', { class: 'cv-rail-scrim', hidden: true, onClick: closeRail });
    const app = h('div', { class: 'cv-app' }, r.rail, scrim, h('div', { class: 'cv-main' }, buildTopbar(), pageHost));
    root.replaceChildren(app);
    shell = { app, rail: r.rail, scrim, pageHost, badge: r.badge, gbadge: r.gbadge };
    view = 'app';
    document.title = BRAND.name + ' · ' + BRAND.tagline;
    if (CV.assistant) CV.assistant.mount();   // the floating assistant: on with the shell, off in clearApp()
  }
  function setActive(section) {
    if (!shell) return;
    shell.rail.querySelectorAll('[data-nav]').forEach(a => {
      const on = a.dataset.nav === section;
      a.classList.toggle('is-active', on);
      if (on) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
    });
  }
  CV.refreshBadges = async function (count) {
    if (!shell || !shell.badge) return;
    try {
      if (count == null) {
        const o = await api.get('/api/alerts');
        const list = api.list(o, 'alerts');
        count = o && typeof o.total === 'number' ? o.total : list.length;
      }
      shell.badge.textContent = count > 99 ? '99+' : String(count);
      shell.badge.hidden = !count;
    } catch (e) { /* badge is optional */ }
  };

  /** Gmails rail badge: admin = pending requests, team = assigned and not used yet. Pass the overview `gmails` object to skip the fetch. */
  CV.refreshGmailBadge = async function (gm) {
    if (!shell || !shell.gbadge) return;
    try {
      if (gm == null) { const o = await api.get('/api/overview'); gm = (o && o.gmails) || {}; }
      let n = typeof gm === 'number' ? gm : CV.isAdmin() ? Number(gm.pendingRequests) || 0 : Number(gm.assigned) || 0;
      shell.gbadge.textContent = n > 99 ? '99+' : String(n);
      shell.gbadge.hidden = !n;
    } catch (e) { /* badge is optional */ }
  };

  /* ---------- NexLev connect: the server sends the browser back to #/research?nexlev=<code> or #/settings?nexlev=<code>.
     One toast for both pages; the code is a fixed word from this table (text from the link is never shown). ---------- */
  const NEXLEV_MSG = {
    ok: ['NexLev connected', 'success'],
    denied: ['NexLev was not allowed', 'error'],
    limit: ['This workspace already has its maximum of NexLev accounts. Disconnect one first.', 'warn'],
    expired: ['That took too long, or the link was used already. Try again.', 'error'],
    session: ['Use the same browser that pressed Connect, signed in as an admin.', 'error'],
    admin: ['Only an admin can connect NexLev.', 'warn'],
    unavailable: ['NexLev connect is not set up on this server.', 'warn'],
    workspace: ['This workspace is suspended.', 'error'],
    bad: ['NexLev connect failed. Try again.', 'error'],
    failed: ['NexLev connect failed. Try again.', 'error'],
  };
  function nexlevReturn(r) {
    const code = r.params.query && r.params.query.nexlev;
    if (code == null) return;
    const m = Object.prototype.hasOwnProperty.call(NEXLEV_MSG, code) ? NEXLEV_MSG[code] : NEXLEV_MSG.failed;
    ui.toast(m[0], { type: m[1], timeout: 7000 });
    const q = new URLSearchParams(); Object.keys(r.params.query).forEach(k => { if (k !== 'nexlev') q.set(k, r.params.query[k]); });
    delete r.params.query.nexlev;
    try { history.replaceState(null, '', location.pathname + location.search + '#' + r.params.path + (q.toString() ? '?' + q.toString() : '')); } catch (e) { /* ignore */ }
  }

  /* ---------- render ---------- */
  function runLeave() { const fns = leaveFns; leaveFns = []; fns.forEach(f => { try { f(); } catch (e) { console.error(e); } }); }
  function comingSoon(key) {
    return h('div', { class: 'cv-card cv-soon' }, ui.empty({ icon: 'sparkle', title: (TITLES[key] || 'This page') + ' is coming soon', text: 'This screen is being built. Everything else keeps working.', action: { label: 'Back to overview', href: '#/overview', icon: 'home' } }));
  }
  async function render() {
    if (!authed() || view === 'blocked') return;
    if (!shell) mountShell();
    const r = parseHash();
    if (r.key === 'mock' || r.key === 'login' || PUBLIC[r.key]) return CV.go('/overview');
    if (r.key === 'insights') { history.replaceState(null, '', '#/overview'); return render(); }   // Insights is folded into Overview
    runLeave();
    const seq = ++renderSeq;
    CV.route = r;
    setActive(r.section);
    closeRail();
    const el = h('section', { class: 'cv-page-inner', 'data-page': r.key });
    shell.pageHost.replaceChildren(el);
    shell.pageHost.style.animation = 'none'; void shell.pageHost.offsetWidth; shell.pageHost.style.animation = '';
    window.scrollTo(0, 0);
    const page = Object.prototype.hasOwnProperty.call(CV.pages, r.key) ? CV.pages[r.key] : null;
    document.title = ((page && page.title) || TITLES[r.key] || 'Not found') + ' · ' + BRAND.name;
    nexlevReturn(r);
    if ((ADMIN_PAGES.has(r.key) && !CV.isAdmin()) || (GATED[r.key] && !GATED[r.key]())) {
      el.appendChild(h('div', { class: 'cv-card cv-soon' }, ui.empty({ icon: 'lock', title: GATED[r.key] && CV.isAdmin() ? 'Not for this account' : 'Admins only', text: GATED[r.key] && CV.isAdmin() ? 'This page is not part of your workspace.' : 'You can only see your team\'s channels.', action: { label: 'Back to overview', href: '#/overview', icon: 'home' } })));
      return;
    }
    if (!page || typeof page.render !== 'function') {
      el.appendChild(TITLES[r.key] ? comingSoon(r.key) : h('div', { class: 'cv-card cv-soon' }, ui.empty({ icon: 'search', title: 'Page not found', text: 'That link does not go anywhere.', action: { label: 'Back to overview', href: '#/overview', icon: 'home' } })));
      return;
    }
    try {
      const out = page.render(el, r.params);
      if (out && typeof out.then === 'function') await out;
    } catch (e) {
      if (seq !== renderSeq) return;
      console.error('[CV] page error', r.key, e);
      if (e && e.status === 401) return;
      el.replaceChildren(h('div', { class: 'cv-card' }, ui.errorState(e, () => render())));
    }
  }

  /* ---------- signed-out views: sign-in, the public pages, the blocked-workspace notice ---------- */
  function clearApp() {
    runLeave();
    shell = null;
    if (CV.celebrate) CV.celebrate.close(); // the card must not sit on top of a signed-out screen
    clearInterval(badgeTimer);
    if (CV.palette && CV.palette.close) CV.palette.close();
    if (CV.assistant) CV.assistant.unmount();
    document.querySelectorAll('.cv-overlay').forEach(o => o.remove());
    document.body.classList.remove('cv-noscroll');
    const el = h('div', { class: 'cv-login-host' });
    document.getElementById('app').replaceChildren(el);
    return el;
  }
  function showLogin(message) {
    const el = clearApp();
    view = 'login';
    document.title = 'Sign in · ' + BRAND.name;
    const page = CV.pages.login;
    if (page && page.render) page.render(el, { message, onSuccess: onLoggedIn });
    else el.appendChild(ui.errorState('The sign-in screen failed to load. Refresh the page.'));
  }
  CV.showLogin = showLogin;

  /** A public page (PUBLIC above): rendered without the shell, with or without a session.
      params = { kind, token (from the link, or null), query, signedIn, onSuccess(), goLogin(message), clearToken() }. */
  function showPublic(key) {
    const el = clearApp();
    view = 'public';
    document.title = PUBLIC[key] + ' · ' + BRAND.name;
    const page = CV.pages[key];
    const params = {
      kind: key, token: linkTokens[key] || null, query: parseHash().params.query, signedIn: authed(),
      /** After a route that set the session cookie (first-run setup, join): read the session and open the app. */
      onSuccess: () => { delete linkTokens[key]; try { history.replaceState(null, '', location.pathname + location.search + '#/overview'); } catch (e) { /* ignore */ } return boot(); },
      /** Back to the sign-in page (after a reset, or "I already have an account"). */
      goLogin: message => { delete linkTokens[key]; try { history.replaceState(null, '', location.pathname + location.search + '#/login'); } catch (e) { /* ignore */ } if (authed()) return CV.lock('logout'); showLogin(message || ''); },
      clearToken: () => { delete linkTokens[key]; },
    };
    if (!page || typeof page.render !== 'function') { el.appendChild(ui.authCard({ sub: PUBLIC[key], body: h('p', { class: 'cv-lg-note', text: 'This page failed to load. Refresh the page.' }) })); return; }
    try {
      const out = page.render(el, params);
      if (out && typeof out.then === 'function') out.catch(e => { console.error('[CV] page error', key, e); });
    } catch (e) { console.error('[CV] page error', key, e); el.replaceChildren(ui.authCard({ sub: PUBLIC[key], body: h('p', { class: 'cv-lg-note', text: 'Something went wrong. Refresh the page.' }) })); }
  }

  /** 403 workspace_suspended / workspace_deleted from any signed-in call (api.js): one full-page notice. */
  CV.workspaceBlocked = function (code) {
    if (view === 'blocked') return;
    stopIdle();
    const el = clearApp();
    view = 'blocked';
    const deleted = code === 'workspace_deleted';
    document.title = (deleted ? 'Workspace deleted' : 'Workspace suspended') + ' · ' + BRAND.name;
    const mail = String(BRAND.supportEmail || '');
    const out = h('button', { type: 'button', class: 'cv-lg-btn', text: 'Sign out' });
    out.addEventListener('click', async () => {
      out.classList.add('is-loading'); out.disabled = true;
      try { await api.post('/api/logout', {}, { noAuthRedirect: true, noBlockNotice: true }); } catch (e) { /* signed out locally anyway */ }
      api._totpKey = null; CV.session = { authed: false }; CV.account = null;
      showLogin('Signed out.');
    });
    el.appendChild(ui.authCard({
      wide: true,
      body: [
        h('h2', { class: 'cv-lg-title', text: deleted ? 'This workspace was deleted' : 'This workspace is suspended' }),
        h('p', { class: 'cv-lg-note', text: deleted
          ? 'One of its admins closed it. For a few days it can still be brought back. After that its data is removed for good.'
          : 'Nobody can sign in or use it until it is switched on again. Nothing was deleted.' }),
        mail ? h('p', { class: 'cv-lg-note' }, 'Questions? Write to ', h('a', { href: 'mailto:' + encodeURIComponent(mail).replace(/%40/g, '@'), text: mail }), '.') : null,
        h('div', { class: 'cv-lg-actions' }, out),
      ],
    }));
  };

  /** 402 license_required from any call (api.js): one full-page notice with the key page link. */
  CV.licenseBlocked = function (data) {
    if (view === 'license') return;
    stopIdle();
    const el = clearApp();
    view = 'license';
    document.title = 'License key needed · ' + BRAND.name;
    const page = /^https:\/\/[\w.-]+$/.test(String(data && data.keyPage || '')) ? data.keyPage : '';
    el.appendChild(ui.authCard({
      wide: true,
      body: [
        h('h2', { class: 'cv-lg-title', text: 'License key needed' }),
        h('p', { class: 'cv-lg-note', text: String(data && data.message || 'This Dex needs a license key.') }),
        page ? h('p', { class: 'cv-lg-note' }, 'Get your key at ', h('a', { href: page, target: '_blank', rel: 'noopener', text: page.replace(/^https:\/\//, '') }),
          ' with your course Gmail. Then give it to Claude: it goes into DEX_LICENSE_KEY (in .env and on Vercel), and the site is deployed again.') : null,
      ],
    }));
  };

  let locking = false;
  CV.lock = async function (reason) {
    if (locking) return; locking = true;
    stopIdle();
    api._totpKey = null;   // the confirmed key / password must not outlive a lock (any reason)
    if (reason !== 'expired') { try { await api.post('/api/logout', {}, { noAuthRedirect: true, noBlockNotice: true }); } catch (e) { /* ignore */ } }
    CV.session = { authed: false };
    CV.account = null;
    locking = false;
    showLogin(reason === 'idle' ? 'Locked after ' + idleMinutes() + ' min idle. Sign in to continue.' : reason === 'expired' ? 'Your session ended. Sign in again.' : reason === 'logout' ? 'Locked. See you soon.' : '');
  };
  function logout() { CV.lock('logout'); }
  CV.logout = logout;
  /** Called by the sign-in page with the session, or with nothing (then the session is read again). */
  async function onLoggedIn(sess) {
    CV.session = Object.assign({ authed: true }, sess || {});
    if (!CV.session.key) return boot();          // server returned a bare {ok}; re-read the session
    await loadAccount();
    if (view === 'blocked') return;
    startApp();
  }
  /** GET /api/account -> CV.account. An older server or an access-key session still gets a filled object. */
  async function loadAccount() {
    const k = (CV.session && CV.session.key) || {};
    let a = null;
    try { a = await api.get('/api/account', null, { noAuthRedirect: true }); } catch (e) { a = null; }
    CV.account = Object.assign({ hasAccount: false, name: k.name || '', email: null, role: k.role || 'team', teamId: k.team_id || null, workspace: null, hasRecovery: false, passwordChangedAt: null, recoveryChangedAt: null, isOwner: false }, a && typeof a === 'object' ? a : {});
    return CV.account;
  }
  CV.refreshAccount = loadAccount;   // after a page changed the name, the password or the recovery code
  function startApp() {
    shell = null;
    mountShell();
    if (!location.hash || location.hash === '#' || location.hash === '#/' || /^#\/(login|setup|join|reset)(\?|\/|$)/.test(location.hash)) history.replaceState(null, '', location.pathname + location.search + '#/overview');
    render();
    if (CV.celebrate) CV.celebrate.check(); // confetti for newly monetized channels (shows nothing when there are none)
    CV.refreshBadges();
    CV.refreshGmailBadge();
    clearInterval(badgeTimer);
    badgeTimer = setInterval(() => { if (view === 'app') { CV.refreshBadges(); CV.refreshGmailBadge(); } }, 120000);
    startIdle();
  }

  /* ---------- idle auto-lock ---------- */
  let idleTimer = null, lastAct = Date.now(), idleOn = false;
  const idleMinutes = () => Number(CV.session && CV.session.settings && CV.session.settings.autoLockMin) || 0;
  function bump() { lastAct = Date.now(); }
  function checkIdle() {
    const m = idleMinutes();
    if (!m || !authed()) return;
    if (Date.now() - lastAct >= m * 60000) CV.lock('idle');
  }
  function startIdle() {
    stopIdle();
    if (!idleMinutes()) return;
    lastAct = Date.now(); idleOn = true;
    ['mousemove', 'mousedown', 'keydown', 'scroll', 'touchstart', 'wheel'].forEach(ev => window.addEventListener(ev, bump, { passive: true, capture: true }));
    idleTimer = setInterval(checkIdle, 15000);
    document.addEventListener('visibilitychange', checkIdle);
  }
  function stopIdle() {
    if (!idleOn) return; idleOn = false;
    clearInterval(idleTimer);
    ['mousemove', 'mousedown', 'keydown', 'scroll', 'touchstart', 'wheel'].forEach(ev => window.removeEventListener(ev, bump, { capture: true }));
    document.removeEventListener('visibilitychange', checkIdle);
  }
  CV.restartIdle = startIdle;   // call after settings change

  /* ---------- help (keyboard shortcuts, account menu) ---------- */
  function helpBody() {
    const rows = [['Ctrl K', 'Search channels & actions'], ['↑ ↓', 'Move in the search list'], ['Enter', 'Open the selected item'], ['Ctrl C', 'Copy 2FA code of the selected channel'], ['Esc', 'Close a dialog or the search']];
    const t = h('div', { class: 'cv-list' });
    rows.forEach(r => t.appendChild(h('div', { class: 'cv-list-row' }, h('span', { class: 'cv-kbd', text: r[0] }), h('span', { class: 'cv-list-main', text: r[1] }))));
    const lock = idleMinutes();
    return h('div', { class: 'cv-stack' }, h('h3', { class: 'cv-card-title', style: { fontSize: '17px' }, text: 'Keyboard' }), t,
      h('p', { class: 'cv-muted', text: (lock ? 'The vault locks itself after ' + lock + ' min without activity. ' : '') + 'A sign-in lasts 7 days. Forgot your password? Use your recovery code on the sign-in page, or ask an admin for a reset link.' }));
  }
  function showHelp() {
    ui.modal({ title: 'Help', size: 'md', body: helpBody(), actions: [{ label: 'Close', kind: 'primary' }] });
  }
  CV.showHelp = showHelp;

  /* ---------- global keys ---------- */
  document.addEventListener('keydown', e => {
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && (e.key === 'k' || e.key === 'K')) {
      if (!authed() || view !== 'app') return;
      e.preventDefault();
      if (CV.palette) CV.palette.toggle();
    } else if (e.key === 'Escape' && shell && shell.app.classList.contains('is-rail-open')) closeRail();
  });

  /** Decide what the current hash shows. */
  function route() {
    takeLinkToken();
    if (view === 'blocked' || view === 'license' || view === 'boot') return;
    const pub = publicKey();
    if (pub && (linkTokens[pub] || !authed())) return showPublic(pub);
    if (authed()) return render();
    if (view !== 'login') showLogin();
  }
  window.addEventListener('hashchange', route);

  /* ---------- boot ---------- */
  async function boot() {
    takeLinkToken();
    let s;
    try { s = await api.get('/api/session', null, { noAuthRedirect: true }); }
    catch (e) {
      if (e.code === 'workspace_suspended' || e.code === 'workspace_deleted' || e.status === 402) return;   // the notice is on screen (CV.workspaceBlocked / CV.licenseBlocked)
      if (e.status === 401) s = { authed: false };
      else {
        const root = document.getElementById('app');
        root.replaceChildren(h('div', { class: 'cv-login' }, h('div', { class: 'cv-login-card' }, ui.errorState(e, boot))));
        return;
      }
    }
    CV.session = s || { authed: false };
    const pub = publicKey();
    if (pub && (linkTokens[pub] || !authed())) { if (authed()) await loadAccount(); if (view !== 'blocked') showPublic(pub); return; }
    if (!authed()) {
      // A fresh install (the database has no workspace yet) opens on the first-run setup page instead of sign-in.
      let cfg = null;
      try { cfg = await api.get('/api/auth/config', null, { noAuthRedirect: true }); } catch (e) { cfg = null; }
      if (cfg && cfg.setup === true) {
        try { history.replaceState(null, '', location.pathname + location.search + '#/setup'); } catch (e) { /* ignore */ }
        return showPublic('setup');
      }
      return showLogin();
    }
    await loadAccount();
    if (view === 'blocked') return;
    startApp();
  }
  if (api.mock && !api.demo) { // the recording demo site shows no MOCK badge
    // Small banner so nobody mistakes the mock for real data.
    const tag = h('div', { style: { position: 'fixed', left: '50%', bottom: '10px', transform: 'translateX(-50%)', zIndex: 400, font: '700 11px var(--cv-font-num)', letterSpacing: '.1em', padding: '4px 10px', borderRadius: '99px', background: 'var(--cv-warn-bg)', color: 'var(--cv-warn)', border: '1px solid var(--cv-warn-border)', pointerEvents: 'none' }, text: 'MOCK DATA · ' + String(api.mockRole).toUpperCase() });
    document.body.appendChild(tag);
    // ?mock=join | reset open that page with a made-up link token, as a real link would. ?mock=setup = a fresh install.
    const demoLink = { join: 'cvm_', reset: 'cvr_' }[api.mockRole];
    if (demoLink && !publicKey()) { try { history.replaceState(null, '', location.pathname + location.search + '#/' + api.mockRole + '/' + demoLink + 'DEMO'.repeat(10) + 'abc'); } catch (e) { /* ignore */ } }
  }
  boot();
})();
