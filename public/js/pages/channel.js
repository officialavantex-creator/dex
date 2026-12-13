/* Channel detail page (#/channels/<id>/<tab>), page key 'channel'. Sleek pass.
   Tabs: vault (default) · overview · notes. `history` opens the History drawer over Vault, `uploads` folds into Overview. Classes prefixed cv-cd-. */
(function () {
  'use strict';
  const CV = window.CV = window.CV || {};
  CV.pages = CV.pages || {};

  const TABS = [['vault', 'Vault'], ['overview', 'Overview'], ['notes', 'Notes']];
  const DEFAULT_TAB = 'vault';
  const CACHE_MS = 60000;
  const cache = {};               // id -> {data, at}
  let alertSettings = null;       // {noUploadDays,...}
  let teamsCache = null;

  const enc = encodeURIComponent;
  const ui = () => CV.ui;
  const can = p => (typeof CV.can === 'function' ? CV.can(p) : false);
  const isAdmin = () => (typeof CV.isAdmin === 'function' ? CV.isAdmin() : false);

  function ensureCss() {
    if (document.querySelector('link[data-cv-cd-css]')) return;
    const l = document.createElement('link');
    l.rel = 'stylesheet'; l.href = 'css/pages/channel.css?v=' + enc(assetVersion()); l.setAttribute('data-cv-cd-css', '1');
    document.head.appendChild(l);
  }
  /** Same cache-buster index.html puts on its asset URLs (…?v=20261124c); fallback = today's date. */
  function assetVersion() {
    const tags = document.querySelectorAll('script[src*="?v="]');
    for (let i = 0; i < tags.length; i++) {
      const m = /[?&]v=([^&#]+)/.exec(tags[i].getAttribute('src') || tags[i].getAttribute('href') || '');
      if (m) return decodeURIComponent(m[1]);
    }
    return String(Math.floor(Date.now() / 86400000));
  }

  /* ---------- data ---------- */
  async function loadChannel(id, force) {
    const c = cache[id];
    if (!force && c && Date.now() - c.at < CACHE_MS) return c.data;
    let d = await CV.api.get('/api/channels/' + enc(id));
    if (d && d.channel && typeof d.channel === 'object') d = Object.assign({}, d.channel, { stats: d.stats || [], recent: d.recent || [], alerts: d.alerts || [], vault: d.vault || {}, audit: d.audit || null, pool_gmail: d.gmail || null });
    cache[id] = { data: d, at: Date.now() };
    return d;
  }
  function loadAlertSettings() {
    if (alertSettings) return Promise.resolve(alertSettings);
    return CV.api.get('/api/settings', null, { noAuthRedirect: true })
      .then(s => { alertSettings = (s && s.alerts) || {}; return alertSettings; })
      .catch(() => { alertSettings = {}; return alertSettings; });
  }
  async function loadTeams() {
    if (teamsCache) return teamsCache;
    teamsCache = CV.api.list(await CV.api.get('/api/teams'), 'teams');
    return teamsCache;
  }
  const chUrl = id => '/api/channels/' + enc(id);
  const vault = ch => ch.vault || {};

  async function reloadData(ctx) {
    delete cache[ctx.id];
    const d = await loadChannel(ctx.id, true);
    if (!ctx.alive) return;
    ctx.ch = d;
    paint(ctx);
  }

  /* ---------- small helpers ---------- */
  function deltaHtml(pct) {
    if (pct == null || !isFinite(pct)) return '';
    const up = pct >= 0;
    return '<span class="cv-delta ' + (up ? 'is-up' : 'is-down') + '">' + ui().icon(up ? 'trending' : 'arrowDown', { size: 13 }) + ui().fmtPct(pct, { sign: true }) + '</span>';
  }
  function sortedStats(ch) {
    return (ch.stats || []).slice().sort((a, b) => String(a.day).localeCompare(String(b.day)));
  }
  function videoUrl(v) {
    if (v.url) return v.url;
    if (v.id) return 'https://www.youtube.com/watch?v=' + enc(v.id);
    return ui().ytUrl(null);
  }
  const hasNum = v => v != null && v !== '' && isFinite(Number(v));
  function codeText(c) { return typeof c === 'string' ? c : (c && c.code) || ''; }
  function normCodes(arr) { return (Array.isArray(arr) ? arr : []).map(c => ({ code: codeText(c), used: !!(c && c.used) })); }
  function parseCodes(text) {
    const out = [];
    // One code per line/comma; strips bullets/numbering ("* ", "- ", "1. "); Google's "4077 2301" stays ONE code.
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
  function cleanTotp(s) { return String(s || '').replace(/[\s-]/g, '').toUpperCase(); }
  const validTotp = s => /^[A-Z2-7]+=*$/.test(s) && s.replace(/=+$/, '').length >= 16;
  const validEmail = s => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s);

  function field(label, input, hint) {
    const { h } = ui();
    return h('label', { class: 'cv-field' }, h('span', { class: 'cv-label', text: label }), input, hint ? h('span', { class: 'cv-hint', text: hint }) : null);
  }

  /* ---------- floating "⋯" menu ---------- */
  let menuEl = null, menuAnchor = null;
  function closeMenu() {
    if (!menuEl) return;
    menuEl.remove(); menuEl = null;
    if (menuAnchor) menuAnchor.setAttribute('aria-expanded', 'false');
    menuAnchor = null;
    document.removeEventListener('mousedown', menuOutside, true);
    document.removeEventListener('keydown', menuKey, true);
    window.removeEventListener('resize', closeMenu);
    window.removeEventListener('scroll', closeMenu, true);
  }
  function menuOutside(e) { if (menuEl && !menuEl.contains(e.target) && !(menuAnchor && menuAnchor.contains(e.target))) closeMenu(); }
  function menuKey(e) {
    if (!menuEl) return;
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); const a = menuAnchor; closeMenu(); if (a) a.focus(); return; }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const items = Array.from(menuEl.querySelectorAll('.cv-menu-item'));
      const i = items.indexOf(document.activeElement);
      const next = items[(i + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length];
      if (next) next.focus();
    }
  }
  function popMenu(anchor, items) {
    const U = ui(), h = U.h;
    if (menuEl && menuAnchor === anchor) { closeMenu(); return; }
    closeMenu();
    const m = h('div', { class: 'cv-menu cv-cd-menu', role: 'menu' });
    items.filter(Boolean).forEach(it => {
      if (it.sep) { m.appendChild(h('div', { class: 'cv-cd-menu-sep', role: 'separator' })); return; }
      const b = h('button', { type: 'button', class: 'cv-menu-item' + (it.danger ? ' is-danger' : ''), role: 'menuitem', html: U.icon(it.icon) + U.esc(it.label) });
      b.addEventListener('click', e => { e.stopPropagation(); closeMenu(); it.onClick(anchor); });
      m.appendChild(b);
    });
    document.body.appendChild(m);
    menuEl = m; menuAnchor = anchor; anchor.setAttribute('aria-expanded', 'true');
    const r = anchor.getBoundingClientRect();
    let left = Math.max(8, Math.min(r.right - m.offsetWidth, window.innerWidth - m.offsetWidth - 8));
    let top = r.bottom + 6; if (top + m.offsetHeight > window.innerHeight - 8) top = Math.max(8, r.top - m.offsetHeight - 6);
    m.style.left = left + 'px'; m.style.top = top + 'px';
    setTimeout(() => { const f = m.querySelector('.cv-menu-item'); if (f) f.focus({ preventScroll: true }); }, 0);
    document.addEventListener('mousedown', menuOutside, true);
    document.addEventListener('keydown', menuKey, true);
    window.addEventListener('resize', closeMenu);
    window.addEventListener('scroll', closeMenu, true);
  }

  /* ---------- page entry ---------- */
  async function render(el, params) {
    ensureCss();
    const { h } = ui();
    const id = params && params.id;
    const raw = params && params.tab;
    // no tab / history → Vault (+ History drawer for history); uploads → overview
    const tab = TABS.some(t => t[0] === raw) ? raw : raw === 'uploads' ? 'overview' : DEFAULT_TAB;
    const ctx = { el, id, tab, alive: true, cleanups: [], viewCleanups: [], openHistoryOnLoad: raw === 'history' };
    CV.onLeave(() => {
      ctx.alive = false;
      closeMenu();
      ctx.viewCleanups.concat(ctx.cleanups).forEach(f => { try { f(); } catch (e) { /* ignore */ } });
      ctx.viewCleanups = []; ctx.cleanups = [];
    });
    el.classList.add('cv-cd');
    const fresh = cache[id] && Date.now() - cache[id].at < CACHE_MS;
    if (!fresh) el.replaceChildren(skeletonView());
    let data;
    try {
      [data] = await Promise.all([loadChannel(id), tab !== 'notes' ? loadAlertSettings() : null]);
    } catch (e) {
      if (!ctx.alive) return;
      if (e && e.status === 401) return;
      if (e && e.status === 404) { el.replaceChildren(notFound()); return; }
      el.replaceChildren(h('div', { class: 'cv-card' }, ui().errorState(e, () => { delete cache[id]; CV.reload(); })));
      return;
    }
    if (!ctx.alive) return;
    ctx.ch = data;
    paint(ctx);
    if (ctx.openHistoryOnLoad) openHistory(ctx, true);
  }

  function skeletonView() {
    const { h } = ui();
    const sk = (cls, style) => h('span', { class: 'cv-skel ' + (cls || ''), style: style || null });
    return h('div', { class: 'cv-stack cv-cd-col', 'aria-busy': 'true', 'aria-label': 'Loading channel' },
      sk('cv-skel-line', { width: '90px' }),
      h('div', { class: 'cv-cd-skel-hero' }, sk('cv-skel-circle', { width: '72px', height: '72px' }),
        h('div', { class: 'cv-stack', style: { flex: '1' } }, sk('cv-skel-line', { width: '260px', height: '28px' }), sk('cv-skel-line', { width: '200px' }))),
      sk('cv-skel-line', { width: '240px', height: '30px' }),
      h('div', { class: 'cv-cd-vgrid' }, sk('cv-skel-line', { height: '220px' }), sk('cv-skel-line', { height: '220px' })));
  }
  function notFound() {
    const { h } = ui();
    return h('div', { class: 'cv-card' }, ui().empty({ icon: 'search', title: 'Channel not found or not in your team', text: 'It may have been deleted, or it belongs to another team.', action: { label: 'Back to channels', href: '#/channels', icon: 'channels' } }));
  }

  function paint(ctx) {
    ctx.viewCleanups.forEach(f => { try { f(); } catch (e) { /* ignore */ } });
    ctx.viewCleanups = [];
    const { h } = ui();
    const ch = ctx.ch;
    document.title = (ch.title || 'Channel') + ' · ' + ((CV.brand && CV.brand.name) || 'Vault');
    ctx.headEl = header(ctx);
    const body = h('div', { class: 'cv-cd-body cv-cd-body-' + ctx.tab });
    // On the Vault tab the audit line sits right under the logins card (vaultTab places it).
    ctx.el.replaceChildren(h('div', { class: 'cv-cd-col' }, leadLine(ctx), archivedBanner(ctx), wasteBanner(ctx), ctx.headEl, tabsNav(ctx), body, ctx.tab === 'vault' ? null : auditLine(ctx)));
    const views = { overview: overviewTab, vault: vaultTab, notes: notesTab };
    try { views[ctx.tab](ctx, body); } catch (e) { console.error('[CV channel]', e); body.replaceChildren(ui().errorState(e, () => paint(ctx))); }
  }
  function repaintHead(ctx) {
    if (!ctx.alive || !ctx.headEl) return;
    const nh = header(ctx);
    ctx.headEl.replaceWith(nh); ctx.headEl = nh;
  }

  /* ---------- lead sentence + header (no breadcrumbs: one muted line, then the identity) ---------- */
  function leadLine(ctx) {
    const U = ui(), h = U.h, ch = ctx.ch;
    const tail = ch.refreshed_at ? ' · refreshed ' + U.timeAgo(ch.refreshed_at) + ' from YouTube.' : '.';
    // The quiet "⋯" actions menu sits just above the hero, top-right.
    const more = h('button', { type: 'button', class: 'cv-icon-btn cv-cd-more', title: 'More', 'aria-label': 'More actions', 'aria-haspopup': 'menu', 'aria-expanded': 'false', html: U.icon('more') });
    more.addEventListener('click', e => { e.stopPropagation(); popMenu(more, menuItems(ctx)); });
    return h('div', { class: 'cv-cd-leadrow' },
      h('p', { class: 'cv-lead cv-cd-lead' },
        h('a', { class: 'cv-cd-back', href: '#/channels', html: U.icon('chevronLeft', { size: 14 }) + 'All channels' }),
        h('span', { text: tail })),
      more);
  }

  /** "2d ago" → "2 d ago" (hero pill). */
  const agoSpaced = t => ui().timeAgo(t).replace(/^(\d+)\s*([a-z]+) ago$/, '$1 $2 ago');
  /** views gained in 28 days: the API's views28, else computed from the daily stats. */
  function views28Of(ch) {
    if (hasNum(ch.views28)) return Number(ch.views28);
    const st = sortedStats(ch), last = st[st.length - 1], b28 = rowBack(st, 28);
    return last && b28 ? Math.max(0, last.views - b28.views) : null;
  }
  /** Latest stats row on/before n days before the newest one. 2026-12-09: was "n rows back", so one missed day shifted the window. */
  function rowBack(st, n) {
    const last = st[st.length - 1];
    if (!last) return null;
    const cut = new Date(Date.parse(String(last.day).slice(0, 10) + 'T00:00:00Z') - n * 86400000).toISOString().slice(0, 10);
    let hit = null;
    for (const r of st) if (String(r.day).slice(0, 10) <= cut) hit = r;
    return hit;
  }
  const STATUS_DOT = { success: 'var(--cv-success)', accent: 'var(--cv-accent)', danger: 'var(--cv-danger)', violet: 'var(--cv-violet)', warn: 'var(--cv-warn)' };

  /* ---------- HERO: banner card · avatar · title · meta · floating stat pills ---------- */
  function header(ctx) {
    const U = ui(), h = U.h, ch = ctx.ch;
    const hero = h('section', { class: 'cv-cd-hero' + (ch.banner ? ' has-banner' : ''), 'aria-label': 'Channel' });
    if (ch.banner) {
      const img = h('img', { class: 'cv-cd-hero-img', src: ch.banner, alt: '', decoding: 'async', referrerpolicy: 'no-referrer' });
      img.addEventListener('error', () => { img.remove(); hero.classList.remove('has-banner'); });
      hero.appendChild(img);
    }
    hero.appendChild(h('div', { class: 'cv-cd-hero-shade' }));

    const av = h('div', { class: 'cv-cd-hero-av' }, U.avatar(ch.avatar, ch.title, 72, { alt: '' }));
    const meta = h('div', { class: 'cv-cd-hero-meta' });
    const dot = () => h('span', { class: 'cv-cd-hero-sep', text: '·' });
    if (ch.handle) meta.append(h('span', { class: 'cv-cd-hero-handle', text: ch.handle }), dot());
    if (ch.niche) meta.append(h('span', { text: ch.niche }), dot());
    meta.append(teamChip(ctx), dot(), statusChipEl(ctx));

    const rTotal = ch.rankTotal != null ? ch.rankTotal : ch.rank_total != null ? ch.rank_total : ch.rankOf;
    const yt = U.ytUrl(ch);
    const line3 = h('div', { class: 'cv-cd-hero-line' },
      hasNum(ch.rank) && Number(ch.rank) > 0 ? h('span', { class: 'cv-cd-hero-rank', title: 'Rank among your channels', text: '#' + ch.rank + (hasNum(rTotal) ? ' of ' + U.fmtInt(rTotal) : '') }) : null,
      yt ? h('a', { class: 'cv-cd-hero-yt', href: yt, target: '_blank', rel: 'noopener noreferrer', html: 'Open on YouTube ' + U.icon('chevronRight', { size: 13 }) }) : null);

    const ident = h('div', { class: 'cv-cd-ident' },
      h('h1', { class: 'cv-cd-name', text: ch.title || 'Untitled channel' }), meta, line3.childNodes.length ? line3 : null);

    // Three floating pills (staircase): subscribers · views in 28 d · last upload.
    const pills = h('div', { class: 'cv-cd-pills' });
    const pill = (iconName, num, label, title) => pills.appendChild(h('div', { class: 'cv-cd-pill', title: title || null },
      h('span', { class: 'cv-cd-pill-ico', html: U.icon(iconName, { size: 13 }) }),
      h('span', { class: 'cv-cd-pill-num cv-num', text: num }),
      h('span', { class: 'cv-cd-pill-lbl', text: label })));
    if (hasNum(ch.subs)) pill('users', U.fmtNum(ch.subs), 'subscribers');
    const v28 = views28Of(ch);
    if (v28 != null) pill('eye', '+' + U.fmtNum(v28), 'views · 28 d', 'Views gained in the last 28 days');
    if (ch.last_upload_at && isFinite(Date.parse(ch.last_upload_at))) pill('upload', agoSpaced(ch.last_upload_at), 'last upload', U.fmtDateTime(ch.last_upload_at));

    hero.appendChild(h('div', { class: 'cv-cd-hero-main' }, av, ident));
    if (pills.childNodes.length) hero.appendChild(pills);
    return hero;
  }

  function menuItems(ctx) {
    const U = ui(), ch = ctx.ch;
    const yt = U.ytUrl(ch);
    const archived = !!ch.archived_at;
    return [
      yt ? { label: 'Open on YouTube', icon: 'external', onClick: () => window.open(yt, '_blank', 'noopener,noreferrer') } : null,
      can('edit') && !archived ? { label: 'Refresh from YouTube', icon: 'refresh', onClick: a => doRefresh(ctx, a) } : null,
      can('edit') ? { label: 'Edit details', icon: 'edit', onClick: () => editDetailsModal(ctx) } : null,
      can('edit') ? { label: 'Edit logins', icon: 'key', onClick: () => editVaultModal(ctx) } : null,
      isAdmin() ? { label: 'History', icon: 'activity', onClick: () => openHistory(ctx) } : null,
      // 2026-12-10: any key may park its own team's channel (no permission flag); nothing is deleted.
      !archived && !ch.wasted_at && CV.channelWaste ? { label: 'Move to waste', icon: 'archive', onClick: () => CV.channelWaste.dialog(ch, () => { delete cache[ctx.id]; return ctx.alive ? reloadData(ctx) : null; }) } : null,
      !archived && ch.wasted_at && CV.channelWaste ? { label: 'Bring back', icon: 'undo', onClick: a => CV.channelWaste.bringBack(ch, a, () => { delete cache[ctx.id]; return ctx.alive ? reloadData(ctx) : null; }) } : null,
      can('delete') ? { sep: true } : null,
      // Archive replaces Delete; "Delete forever" only for an archived channel (admin).
      can('delete') && !archived ? { label: 'Archive', icon: 'archive', onClick: () => archiveDialog(ctx) } : null,
      can('delete') && archived ? { label: 'Unarchive', icon: 'undo', onClick: a => doUnarchive(ctx, a) } : null,
      isAdmin() && archived ? { label: 'Delete forever', icon: 'trash', danger: true, onClick: () => deleteForeverDialog(ctx.ch, () => { delete cache[ctx.id]; CV.go('/channels?archived=1'); }) } : null,
    ];
  }

  /* ---------- archive (v1.1) ---------- */
  const ARCHIVE_REASONS = ['Sold', 'Banned', 'Disabled', 'Other'];
  function archiveDialog(ctx) {
    const U = ui(), h = U.h, ch = ctx.ch;
    let pick = '';
    const other = h('input', { class: 'cv-input', type: 'text', maxlength: '300', placeholder: 'What happened?', hidden: true, 'aria-label': 'Reason' });
    const chips = h('div', { class: 'cv-cd-reasons', role: 'radiogroup', 'aria-label': 'Reason' });
    ARCHIVE_REASONS.forEach(r => {
      const b = h('button', { type: 'button', class: 'cv-chip cv-cd-reason', role: 'radio', 'aria-checked': 'false', text: r });
      b.addEventListener('click', () => {
        pick = r;
        chips.querySelectorAll('button').forEach(x => { const on = x === b; x.classList.toggle('is-on', on); x.setAttribute('aria-checked', String(on)); });
        other.hidden = r !== 'Other'; if (r === 'Other') other.focus();
      });
      chips.appendChild(b);
    });
    U.modal({
      title: 'Archive this channel?', size: 'sm',
      body: h('div', { class: 'cv-stack' },
        h('p', { class: 'cv-muted', text: '"' + (ch.title || 'This channel') + '" leaves the lists, totals and alerts. Its vault stays safe and you can unarchive it any time.' }),
        h('div', { class: 'cv-field' }, h('span', { class: 'cv-label', text: 'Why?' }), chips), other),
      actions: [{ label: 'Cancel', kind: 'ghost' }, { label: 'Archive', kind: 'primary', onClick: async () => {
        const reason = pick === 'Other' ? (other.value.trim() || 'Other') : pick;
        await CV.api.post(chUrl(ctx.id) + '/archive', reason ? { reason } : {});
        delete cache[ctx.id];
        if (CV.paletteInvalidate) CV.paletteInvalidate();
        if (CV.refreshBadges) CV.refreshBadges();
        U.toast('Channel archived', { type: 'success', timeout: 6000, action: { label: 'Undo', onClick: () => CV.api.post(chUrl(ctx.id) + '/unarchive').then(() => { delete cache[ctx.id]; if (CV.paletteInvalidate) CV.paletteInvalidate(); U.toast('Channel is back', 'success'); if (ctx.alive) reloadData(ctx); }).catch(e => U.toast(e.message, 'error')) } });
        await reloadData(ctx);
      } }],
    });
  }
  async function doUnarchive(ctx, btn) {
    const U = ui();
    await U.busy(btn, async () => {
      try {
        await CV.api.post(chUrl(ctx.id) + '/unarchive');
        delete cache[ctx.id];
        if (CV.paletteInvalidate) CV.paletteInvalidate();
        U.toast('Channel unarchived', 'success');
        await reloadData(ctx);
      } catch (e) { U.toast(e.message, 'error'); }
    });
  }
  /** Admin "Delete forever" of an archived channel: type the channel name to confirm. Shared with the Channels page. */
  function deleteForeverDialog(ch, after) {
    const U = ui(), h = U.h;
    const name = String(ch.title || '').trim() || 'delete';
    const input = h('input', { class: 'cv-input', type: 'text', autocomplete: 'off', spellcheck: 'false', placeholder: name, 'aria-label': 'Type the channel name' });
    const m = U.modal({
      title: 'Delete forever?', size: 'sm',
      body: h('div', { class: 'cv-stack' },
        h('p', { class: 'cv-muted', text: 'This removes "' + name + '" and its vault (Gmail, password, 2FA, backup codes) for everyone. It cannot be undone.' }),
        h('label', { class: 'cv-field' }, h('span', { class: 'cv-label', text: 'Type the channel name to confirm' }), input)),
      actions: [{ label: 'Cancel', kind: 'ghost' }, { label: 'Delete forever', kind: 'danger', onClick: async () => {
        if (input.value.trim().toLowerCase() !== name.toLowerCase()) { input.classList.add('is-invalid'); input.focus(); return false; }
        await CV.api.del(chUrl(ch.id));
        if (CV.paletteInvalidate) CV.paletteInvalidate();
        U.toast('Channel deleted forever', 'success');
        if (after) after();
      } }],
    });
    const del = m.foot.querySelector('.cv-btn-danger');
    const sync = () => { if (del) del.disabled = input.value.trim().toLowerCase() !== name.toLowerCase(); input.classList.remove('is-invalid'); };
    input.addEventListener('input', sync); sync();
    return m;
  }
  CV.channelArchive = { deleteForeverDialog };

  function archivedBanner(ctx) {
    const U = ui(), h = U.h, ch = ctx.ch;
    if (!ch.archived_at) return null;
    const a = ch.audit || {};
    const bits = ['Archived ' + U.timeAgo(ch.archived_at)];
    if (a.archived_by_name) bits.push('by ' + a.archived_by_name);
    const txt = bits.join(' ') + (ch.archive_reason ? ' · ' + ch.archive_reason : '') + '. Hidden from lists, totals and alerts.';
    const box = h('div', { class: 'cv-cd-archived', role: 'status' },
      h('span', { class: 'cv-cd-archived-ico', html: U.icon('archive', { size: 16 }) }),
      h('span', { class: 'cv-cd-archived-text', text: txt }));
    if (can('delete')) {
      const b = U.button('Unarchive', { icon: 'undo', kind: 'ghost', size: 'sm' });
      b.addEventListener('click', () => doUnarchive(ctx, b));
      box.appendChild(b);
    }
    return box;
  }

  /** 2026-12-10: quiet "In waste" chip + Bring back. The page stays fully usable (logins readable as before). */
  function wasteBanner(ctx) {
    const U = ui(), h = U.h, ch = ctx.ch;
    if (!ch.wasted_at || ch.archived_at) return null;
    const txt = ['Moved by ' + (ch.wasted_by_name || 'someone'), U.timeAgo(ch.wasted_at), ch.waste_reason ? '"' + ch.waste_reason + '"' : null].filter(Boolean).join(' · ') + '. Out of lists, alerts and rankings.';
    const box = h('div', { class: 'cv-cd-archived cv-cd-waste', role: 'status' },
      h('span', { class: 'cv-cd-waste-chip', text: 'In waste' }),
      h('span', { class: 'cv-cd-archived-text', text: txt }));
    if (CV.channelWaste) {
      const b = U.button('Bring back', { icon: 'undo', kind: 'ghost', size: 'sm' });
      b.addEventListener('click', () => CV.channelWaste.bringBack(ch, b, () => { delete cache[ctx.id]; return ctx.alive ? reloadData(ctx) : null; }));
      box.appendChild(b);
    }
    return box;
  }

  /** One muted line: who added it, who changed the logins, who last opened them (and where). */
  function auditLine(ctx) {
    const U = ui(), h = U.h, a = ctx.ch.audit;
    if (!a) return null;
    const parts = [];
    const who = (label, name, at, extra) => {
      if (!at && !name) return;
      parts.push(label + (name ? ' by ' + name : '') + (extra || '') + (at ? ' · ' + U.timeAgo(at) : ''));
    };
    who('Added', a.added_by_name, a.added_at);
    who('Logins changed', a.secrets_changed_by_name, a.secrets_changed_at);
    who('Last opened', a.last_access_by_name, a.last_access_at, a.last_access_city ? ' in ' + a.last_access_city : '');
    if (!parts.length) return null;
    return h('p', { class: 'cv-cd-audit', text: parts.join(' · ') });
  }
  function doRefresh(ctx, btn) {
    const U = ui();
    return U.busy(btn, async () => {
      try {
        await CV.api.post(chUrl(ctx.id) + '/refresh');
        U.toast('Channel refreshed from YouTube', 'success');
        await reloadData(ctx);
      } catch (e) { U.toast(e.message, 'error'); }
    });
  }

  /** Quiet inline "chip" in the hero meta line; a button (inline select) when the key may change it. */
  function chipButton(ctx, kind, cls, label, editable, title, dotColor) {
    const U = ui(), h = U.h;
    const kids = [dotColor ? h('span', { class: 'cv-cd-sdot', style: { background: dotColor }, 'aria-hidden': 'true' }) : null, h('span', { text: label })];
    if (!editable) return h('span', { class: 'cv-cd-chip ' + cls }, ...kids);
    const b = h('button', { type: 'button', class: 'cv-cd-chip cv-cd-chipbtn ' + cls, title: title, 'aria-label': title + ' (now ' + label + ')' }, ...kids);
    b.addEventListener('click', () => inlineEdit(ctx, b, kind));
    return b;
  }
  function teamChip(ctx) {
    const ch = ctx.ch;
    return chipButton(ctx, 'team', 'cv-cd-chip-team', ch.team_name ? ui().teamLabel(ch.team_name) : 'No team', isAdmin() && can('edit'), 'Change team');
  }
  function statusChipEl(ctx) {
    const st = ui().STATUS[ctx.ch.status] || [ctx.ch.status || 'Unknown', ''];
    return chipButton(ctx, 'status', 'cv-cd-chip-status', st[0], can('edit'), 'Change status', STATUS_DOT[st[1]] || 'var(--cv-dim)');
  }

  async function inlineEdit(ctx, chip, kind) {
    const U = ui(), h = U.h, ch = ctx.ch;
    let editor;
    if (kind === 'status') {
      editor = h('select', { class: 'cv-select cv-cd-inline', 'aria-label': 'Status' },
        Object.keys(U.STATUS).map(k => h('option', { value: k, text: U.STATUS[k][0], selected: k === ch.status ? true : null })));
    } else if (kind === 'team') {
      let teams;
      chip.classList.add('is-loading'); chip.disabled = true;
      try { teams = await loadTeams(); } catch (e) { U.toast(e.message, 'error'); chip.classList.remove('is-loading'); chip.disabled = false; return; }
      if (!ctx.alive || !chip.isConnected) return;
      editor = h('select', { class: 'cv-select cv-cd-inline', 'aria-label': 'Team' },
        teams.map(t => h('option', { value: t.id, text: t.name, selected: t.id === ch.team_id ? true : null })));
    } else {
      editor = h('input', { class: 'cv-input cv-cd-inline', 'aria-label': 'Niche', placeholder: 'e.g. Nature', maxlength: '40', value: ch.niche || '' });
    }
    chip.replaceWith(editor);
    editor.focus();
    if (editor.select && kind === 'niche') editor.select();
    let done = false;
    const finish = async save => {
      if (done) return; done = true;
      const v = String(editor.value || '').trim();
      const key = kind === 'team' ? 'team_id' : kind;
      const cur = String(ch[key] || '');
      if (!save || v === cur || (kind !== 'niche' && !v)) { repaintHead(ctx); return; }
      editor.disabled = true;
      try {
        const body = {}; body[key] = v;
        const r = await CV.api.patch(chUrl(ctx.id), body);
        ch[key] = v;
        if (kind === 'team') {
          const t = (teamsCache || []).find(x => x.id === v);
          ch.team_name = (r && r.team_name) || (t && t.name) || ch.team_name;
        }
        U.toast(kind === 'team' ? 'Moved to ' + U.teamLabel(ch.team_name) : (kind === 'status' ? 'Status updated' : 'Niche updated'), 'success');
      } catch (e) { U.toast(e.message, 'error'); }
      repaintHead(ctx);
    };
    if (editor.tagName === 'SELECT') editor.addEventListener('change', () => finish(true));
    editor.addEventListener('keydown', e => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finish(false); }
      else if (e.key === 'Enter') { e.preventDefault(); finish(true); }
    });
    editor.addEventListener('blur', () => finish(editor.tagName !== 'SELECT'));
  }

  /** "⋯ → Edit details": team (admin), niche, status in one small modal. */
  async function editDetailsModal(ctx) {
    const U = ui(), h = U.h, ch = ctx.ch;
    let teams = [];
    if (isAdmin()) { try { teams = await loadTeams(); } catch (e) { teams = []; } }
    if (!ctx.alive) return;
    const teamSel = teams.length ? h('select', { class: 'cv-select' }, teams.map(t => h('option', { value: t.id, text: U.teamLabel(t.name) }))) : null;
    if (teamSel) teamSel.value = ch.team_id || '';
    const niche = h('input', { class: 'cv-input', maxlength: '40', placeholder: 'e.g. Nature', value: ch.niche || '' });
    const status = h('select', { class: 'cv-select' }, Object.keys(U.STATUS).map(k => h('option', { value: k, text: U.STATUS[k][0] })));
    status.value = ch.status || 'active';
    U.modal({
      title: 'Edit details', size: 'sm',
      body: h('div', { class: 'cv-stack' }, teamSel ? field('Team', teamSel) : null, field('Niche', niche), field('Status', status)),
      actions: [{ label: 'Cancel', kind: 'ghost' }, {
        label: 'Save', kind: 'primary', icon: 'check', onClick: async () => {
          const body = {};
          if (teamSel && teamSel.value && teamSel.value !== (ch.team_id || '')) body.team_id = teamSel.value;
          if (niche.value.trim() !== (ch.niche || '')) body.niche = niche.value.trim();
          if (status.value !== ch.status) body.status = status.value;
          if (!Object.keys(body).length) { U.toast('Nothing changed', 'info'); return; }
          const r = await CV.api.patch(chUrl(ctx.id), body);
          Object.assign(ch, body);
          if (body.team_id) { const t = teams.find(x => x.id === body.team_id); ch.team_name = (r && r.team_name) || (t && t.name) || ch.team_name; }
          U.toast('Channel updated', 'success');
          if (CV.paletteInvalidate) CV.paletteInvalidate();
          repaintHead(ctx);
        },
      }],
    });
  }

  function tabsNav(ctx) {
    const U = ui(), h = U.h;
    const nav = h('nav', { class: 'cv-tabs cv-cd-tabs', role: 'tablist', 'aria-label': 'Channel sections' });
    TABS.forEach(t => {
      const active = t[0] === ctx.tab;
      nav.appendChild(h('a', { class: 'cv-tab' + (active ? ' is-active' : ''), role: 'tab', 'aria-selected': active ? 'true' : 'false', href: '#/channels/' + enc(ctx.id) + '/' + t[0], text: t[1] }));
    });
    // Quiet "History ›" at the row's right end — same rule as the ⋯ menu (admins).
    const hist = isAdmin() ? h('button', { type: 'button', class: 'cv-cd-histlink', html: 'History ' + U.icon('chevronRight', { size: 13 }) }) : null;
    if (hist) hist.addEventListener('click', () => openHistory(ctx));
    return h('div', { class: 'cv-cd-tabrow' }, nav, hist);
  }

  /* ======================================================================
     OVERVIEW: 3 big numbers · one health line · latest uploads
     ====================================================================== */
  function overviewTab(ctx, body) {
    const U = ui(), h = U.h, ch = ctx.ch;
    const st = sortedStats(ch);
    const last = st[st.length - 1];
    const back = n => rowBack(st, n);

    const s7 = back(7);
    const subsPct = s7 && s7.subs ? ((Number(ch.subs) - s7.subs) / s7.subs) * 100 : null;
    let views28 = hasNum(ch.views28) ? Number(ch.views28) : null;
    const b28 = back(28);
    if (views28 == null && last && b28) views28 = Math.max(0, last.views - b28.views);
    // 2026-12-09: the server counts uploads from the daily history (uploads28). The list sent here holds 6
    // videos, so the old count could never pass 6. uploadsDays < 28 = history is shorter: say so.
    const shortDays = hasNum(ch.uploadsDays) && Number(ch.uploadsDays) < 28 ? Number(ch.uploadsDays) : 0;
    const inDays = shortDays ? shortDays + (shortDays === 1 ? ' day' : ' days') : '28 days';
    let up28 = null;
    if (hasNum(ch.uploads28)) up28 = Number(ch.uploads28);
    else if (last && b28 && hasNum(last.videos) && hasNum(b28.videos)) up28 = Math.max(0, last.videos - b28.videos);
    else if (Array.isArray(ch.recent)) up28 = ch.recent.filter(v => Date.now() - Date.parse(v.published) < 28 * 86400000).length;

    const stat = (label, value, foot) => h('div', { class: 'cv-cd-stat' },
      h('div', { class: 'cv-cd-stat-label', text: label }),
      h('div', { class: 'cv-cd-stat-num cv-num', text: value }),
      h('div', { class: 'cv-cd-stat-foot', html: foot || '&nbsp;' }));
    const stats = h('div', { class: 'cv-cd-stats' },
      stat('Subscribers', hasNum(ch.subs) ? U.fmtNum(ch.subs) : '—', subsPct != null ? deltaHtml(subsPct) + ' this week' : ''),
      stat('Views', hasNum(ch.views) ? U.fmtNum(ch.views) : '—', views28 != null ? U.esc(U.fmtNum(views28)) + ' in the last ' + inDays : ''),
      stat('Videos', hasNum(ch.videos) ? U.fmtInt(ch.videos) : '—', up28 != null ? U.fmtInt(up28) + ' uploaded in ' + inDays : ''));

    // Rank line (Gmail pool addendum): "Rank #3 of 42 · score 81", or "too new" under 3 videos.
    let rankLine = null;
    const rTotal = ch.rankTotal != null ? ch.rankTotal : ch.rank_total != null ? ch.rank_total : ch.rankOf;
    if (hasNum(ch.rank) && Number(ch.rank) > 0) {
      rankLine = h('div', { class: 'cv-cd-rank', title: 'Views per video, views in 28 days, subscribers and growth' },
        h('span', { html: U.icon('trending', { size: 14 }) }),
        h('span', { html: 'Rank <b>#' + U.esc(String(ch.rank)) + '</b>' + (hasNum(rTotal) ? ' of ' + U.esc(U.fmtInt(rTotal)) : '') + (hasNum(ch.rankScore) ? ' · score ' + U.esc(String(Math.round(ch.rankScore))) : '') }));
    } else if (ch.rank === null && hasNum(ch.videos) && Number(ch.videos) < 3) {
      rankLine = h('div', { class: 'cv-cd-rank', html: U.icon('trending', { size: 14 }) + 'Not ranked yet · too new' });
    }

    body.replaceChildren(...[stats, rankLine, healthLine(ctx), uploadsSection(ctx)].filter(Boolean));
  }

  function healthLine(ctx) {
    const U = ui(), h = U.h, ch = ctx.ch, v = vault(ch);
    const days = Number(alertSettings && alertSettings.noUploadDays) || 14;
    const has2fa = v.has_2fa != null ? !!v.has_2fa : !!ch.has_2fa;
    const total = Number(v.backup_total) || 0;
    const left = Number(v.backup_left != null ? v.backup_left : ch.backup_left) || 0;
    const lastUp = Date.parse(ch.last_upload_at);
    const items = [
      [has2fa ? 'ok' : 'bad', has2fa ? '2FA on' : '2FA off'],
      [total === 0 && !left ? 'bad' : left > 2 ? 'ok' : left > 0 ? 'warn' : 'bad', total === 0 && !left ? 'no backup codes' : left + ' backup code' + (left === 1 ? '' : 's')],
      [!isFinite(lastUp) ? 'bad' : Date.now() - lastUp <= days * 86400000 ? 'ok' : 'warn', isFinite(lastUp) ? 'uploaded ' + U.timeAgo(ch.last_upload_at) : 'no uploads yet'],
    ];
    if (!v.recovery_email_hint && !v.recovery_phone_hint && v.recovery_email_hint !== undefined) items.push(['warn', 'no recovery set']);
    if (ch.status === 'strike') items.push(['bad', 'strike on channel']);
    if (ch.status === 'banned') items.push(['bad', 'channel banned']);
    const worst = items.some(i => i[0] === 'bad') ? 'bad' : items.some(i => i[0] === 'warn') ? 'warn' : 'ok';
    const line = h('div', { class: 'cv-cd-health is-' + worst, role: 'note', 'aria-label': 'Health' },
      h('span', { class: 'cv-cd-health-ico', html: U.icon(worst === 'ok' ? 'shieldCheck' : 'shield', { size: 16 }) }));
    items.forEach((it, i) => {
      if (i) line.appendChild(h('span', { class: 'cv-cd-health-sep', text: '·' }));
      line.appendChild(h('span', { class: 'cv-cd-hi is-' + it[0], text: it[1] }));
    });
    const n = Array.isArray(ch.alerts) ? ch.alerts.length : 0;
    if (n) {
      line.appendChild(h('span', { class: 'cv-cd-health-sep', text: '·' }));
      line.appendChild(h('a', { class: 'cv-cd-hi is-warn cv-cd-hi-link', href: '#/alerts', text: n + ' open alert' + (n === 1 ? '' : 's') }));
    }
    return line;
  }

  function uploadsSection(ctx) {
    const U = ui(), h = U.h, ch = ctx.ch;
    const vids = (Array.isArray(ch.recent) ? ch.recent : []).slice(0, 4);
    const yt = U.ytUrl(ch);
    const head = h('div', { class: 'cv-cd-sec-head' },
      h('h2', { class: 'cv-cd-sec-title', text: 'Latest uploads' }),
      yt && vids.length ? h('a', { class: 'cv-link cv-cd-sec-link', href: yt, target: '_blank', rel: 'noopener noreferrer', text: 'All on YouTube' }) : null);
    if (!vids.length) {
      const emptyEl = U.empty({ icon: 'channels', title: 'No uploads found yet', text: 'Recent videos show up after the next refresh from YouTube.', compact: true,
        action: can('edit') ? { label: 'Refresh now', icon: 'refresh', onClick: (e) => doRefresh(ctx, e.currentTarget) } : null });
      return h('section', { class: 'cv-cd-sec' }, head, emptyEl);
    }
    const grid = h('div', { class: 'cv-cd-thumbs' });
    vids.forEach(v => {
      grid.appendChild(h('a', { class: 'cv-cd-vid', href: videoUrl(v), target: '_blank', rel: 'noopener noreferrer', title: v.title || 'Open on YouTube' },
        h('span', { class: 'cv-cd-thumb' }, v.thumb ? h('img', { src: v.thumb, alt: '', loading: 'lazy', referrerpolicy: 'no-referrer' }) : null, v.duration ? h('span', { class: 'cv-cd-dur', text: v.duration }) : null),
        h('span', { class: 'cv-cd-vtitle', text: v.title || 'Untitled video' }),
        h('span', { class: 'cv-cd-vmeta', text: [v.views != null ? U.fmtNum(v.views) + ' views' : null, v.published ? U.timeAgo(v.published) : null].filter(Boolean).join(' · ') })));
    });
    return h('section', { class: 'cv-cd-sec' }, head, grid);
  }

  /* ======================================================================
     VAULT (default tab), two columns:
       left  = one logins card: Gmail · Password · 2-step code · Backup codes · Recovery · Other logins, then the audit line
       right = Health ring card + Latest uploads (3 thumbs)
     ====================================================================== */
  function vaultTab(ctx, body) {
    const U = ui(), h = U.h;
    const sec = Number(CV.session && CV.session.settings && CV.session.settings.clipboardClearSec) || 0;
    const card = h('section', { class: 'cv-cd-vcard', 'aria-label': 'Logins' },
      gmailRow(ctx), passwordRow(ctx), twoFaRow(ctx), backupRow(ctx), ...recoveryRows(ctx), ...otherRows(ctx));
    const note = h('div', { class: 'cv-cd-vnote' },
      h('span', { html: U.icon('lock', { size: 13 }) + U.esc('Every reveal and copy is logged · ' + (sec > 0 ? 'clipboard clears in ' + sec + 's' : 'clipboard is not cleared automatically')) }),
      can('edit') ? h('button', { type: 'button', class: 'cv-link cv-cd-vnote-link', text: 'Edit logins', onClick: () => editVaultModal(ctx) }) : null);
    body.replaceChildren(h('div', { class: 'cv-cd-vgrid' },
      h('div', { class: 'cv-cd-vleft' }, card, auditLine(ctx), note),
      h('div', { class: 'cv-cd-vright' }, healthCard(ctx), monCard(ctx), latestCard(ctx))));
  }

  /** One row of the logins card: label | value | small outline buttons (+ an optional full-width part below). */
  function vline(label, valueEl, actions, opts) {
    const h = ui().h;
    opts = opts || {};
    const acts = Array.isArray(actions) ? actions.filter(Boolean) : actions ? [actions] : [];
    return h('div', { class: 'cv-cd-vline' + (opts.cls ? ' ' + opts.cls : '') },
      h('span', { class: 'cv-cd-vline-label', text: label }),
      h('div', { class: 'cv-cd-vline-val' }, valueEl),
      h('div', { class: 'cv-cd-vline-acts' }, ...acts),
      opts.below ? h('div', { class: 'cv-cd-vline-below' }, opts.below) : null);
  }
  const sbtn = (label, o) => ui().button(label, Object.assign({ size: 'sm', kind: 'outline', cls: 'cv-cd-sbtn' }, o || {}));
  const valText = (text, cls) => ui().h('span', { class: 'cv-cd-fval' + (cls ? ' ' + cls : ''), text });
  const lockIcon = () => ui().h('span', { class: 'cv-cd-lock', title: 'Your key cannot reveal this', html: ui().icon('lock', { size: 14 }) });

  function gmailRow(ctx) {
    const U = ui(), g = vault(ctx.ch).gmail || '';
    return vline('Gmail', valText(g || 'Not saved', g ? '' : 'is-empty'),
      g ? sbtn('Copy', { onClick: () => U.copyText(g, { field: 'gmail', channelId: ctx.id, label: 'Gmail copied' }) }) : null);
  }
  function passwordRow(ctx) {
    const v = vault(ctx.ch);
    return secretLine(ctx, 'Password', 'password', { missing: v.has_password === false, missingText: 'No password saved' });
  }

  /** Masked secret: •••• + Show + Copy. Reveal goes through CV.api.reveal (logged; may ask for the key). Hides again after 30 s. */
  function secretLine(ctx, label, fieldName, opts) {
    const U = ui();
    opts = opts || {};
    if (opts.missing) return vline(label, valText(opts.missingText || 'Not saved', 'is-empty'), opts.missingActions || null);
    const mask = opts.mask || '••••••••••';
    const val = valText(mask, opts.mask ? 'is-hint' : 'is-dots');
    if (!can('reveal')) return vline(label, val, lockIcon(), { cls: 'is-locked' });
    let value = null, shown = false, t = null;
    ctx.viewCleanups.push(() => clearTimeout(t));
    async function ensure() {
      if (value == null) { const r = await CV.api.reveal(ctx.id, fieldName); value = r == null ? '' : typeof r === 'string' ? r : JSON.stringify(r); }
      return value;
    }
    const show = sbtn('Show', { title: 'Show ' + label.toLowerCase() });
    function set(on) {
      shown = on;
      val.textContent = on ? (value || '—') : mask;
      val.classList.toggle('is-shown', on);
      show.textContent = on ? 'Hide' : 'Show';
      clearTimeout(t);
      if (on) t = setTimeout(() => { if (ctx.alive) set(false); }, 30000);
    }
    show.addEventListener('click', () => {
      if (shown) { set(false); return; }
      U.busy(show, async () => {
        try { await ensure(); if (ctx.alive) set(true); } catch (e) { if (e.code !== 'cancelled') U.toast(e.message, 'error'); }
      });
    });
    const acts = [show];
    if (opts.copy !== false) {
      const cp = sbtn('Copy', { title: 'Copy ' + label.toLowerCase() });
      cp.addEventListener('click', () => U.busy(cp, async () => {
        try { const x = await ensure(); await U.copyText(x, { field: fieldName, channelId: ctx.id, label: label + ' copied' }); }
        catch (e) { if (e.code !== 'cancelled') U.toast(e.message, 'error'); }
      }));
      acts.push(cp);
    }
    return vline(label, val, acts);
  }

  /** Live 2-step code: big spaced digits + small countdown ring + Copy. */
  function twoFaRow(ctx) {
    const U = ui(), h = U.h, ch = ctx.ch, v = vault(ch);
    const has2fa = v.has_2fa != null ? !!v.has_2fa : !!ch.has_2fa;
    const label = '2-step code';
    if (!has2fa) {
      return vline(label, valText('Not set', 'is-empty is-warn'),
        can('edit') ? sbtn('Add', { title: 'Add the authenticator key', onClick: () => add2faModal(ctx) }) : null, { cls: 'is-off' });
    }
    const change = can('edit') ? h('button', { type: 'button', class: 'cv-cd-minilink', text: 'Change key', onClick: () => add2faModal(ctx, true) }) : null;
    if (!can('copy2fa')) return vline(label, valText('On · your key cannot view codes', 'is-empty'), change);

    const codeEl = h('button', { type: 'button', class: 'cv-cd-totp-code', title: 'Copy code', 'aria-label': 'Copy 2FA code', text: '··· ···' });
    const ring = U.countdownRing(30, 30, 30);
    const copyBtn = sbtn('Copy', { title: 'Copy 2FA code' });
    const note = h('div', { class: 'cv-cd-totp-note', 'aria-live': 'polite' });
    let code = null, until = 0, loading = false, failing = false;
    // 2026-12-09: an idle or hidden tab renewed the code forever and every renewal was logged as "viewed the 2FA code".
    let renewals = 0, paused = false;
    const fmt = c => String(c).replace(/^(\d{3})(\d{3})$/, '$1 $2');
    function pause() {
      paused = true; code = null; codeEl.textContent = 'Tap to show code'; codeEl.classList.remove('is-expiring');
      ring.set(0); copyBtn.textContent = 'Show';
    }
    async function fetchCode() {
      if (loading || !ctx.alive) return;
      loading = true;
      try {
        const r = await CV.api.totp(ctx.id);
        if (!ctx.alive) return;
        code = String(r.code); until = Date.now() + (Number(r.remaining) || 30) * 1000; failing = false;
        codeEl.textContent = fmt(code); codeEl.classList.remove('is-error'); note.textContent = ''; copyBtn.textContent = 'Copy';
      } catch (e) {
        if (!ctx.alive) return;
        failing = true; code = null; codeEl.textContent = 'No code'; codeEl.classList.add('is-error');
        note.textContent = e.message || 'Could not load the code.'; ring.set(0); copyBtn.textContent = 'Retry';
      } finally { loading = false; tick(); }
    }
    function tick() {
      if (!ctx.alive) return;
      if (failing || !code) return;
      const rem = (until - Date.now()) / 1000;
      ring.set(rem);
      codeEl.classList.toggle('is-expiring', rem <= 5);
      if (rem <= 0.3) {
        if (!U.totpShouldRenew({ hidden: document.hidden, autoRenewals: renewals })) return pause();
        renewals++; code = null; codeEl.textContent = '··· ···'; fetchCode();
      }
    }
    function doCopy() {
      renewals = 0;
      if (!code) { paused = false; if (!loading) fetchCode(); return; }
      U.copyText(code, { field: 'totp', channelId: ctx.id, label: '2FA code copied' });
    }
    codeEl.addEventListener('click', doCopy);
    copyBtn.addEventListener('click', doCopy);
    const timer = setInterval(tick, 1000);
    ctx.viewCleanups.push(() => clearInterval(timer));
    // back on the tab: show the code again once, unless the 2-minute cap already asked for a tap
    const onVis = () => { if (!document.hidden && paused && ctx.alive && U.totpShouldRenew({ hidden: false, autoRenewals: renewals })) { paused = false; fetchCode(); } };
    document.addEventListener('visibilitychange', onVis);
    ctx.viewCleanups.push(() => document.removeEventListener('visibilitychange', onVis));
    fetchCode();
    return vline(label, h('div', { class: 'cv-cd-totp' }, codeEl, ring), [copyBtn, change], { cls: 'cv-cd-vline-2fa', below: note });
  }

  /** Backup codes: "N of M left" + Use next (copy the next unused code, then offer to cross it out) + List (reveal grid). */
  function backupRow(ctx) {
    const U = ui(), h = U.h, ch = ctx.ch, v = vault(ch);
    const total = Number(v.backup_total) || 0;
    const val = h('span', { class: 'cv-cd-fval' });
    const acts = h('div', { class: 'cv-cd-backup-actions' });
    const grid = h('div', { class: 'cv-cd-codes', hidden: true });
    const hint = h('div', { class: 'cv-cd-codes-hint' });
    let codes = null, shown = false, markMode = false, hideTimer = null;
    ctx.viewCleanups.push(() => clearTimeout(hideTimer));

    function leftCount() { return codes ? codes.filter(c => !c.used).length : Number(v.backup_left != null ? v.backup_left : ch.backup_left) || 0; }
    function setVal() {
      const n = leftCount(), m = (codes && codes.length) || total, any = m || n;
      val.textContent = !any ? 'None saved' : m ? n + ' of ' + m + ' left' : n + ' left';
      val.classList.toggle('is-empty', !any);
      val.classList.toggle('is-low', !!any && n <= 2);
    }
    function drawGrid() {
      grid.replaceChildren();
      grid.hidden = !(codes && shown);
      grid.classList.toggle('is-marking', markMode);
      if (grid.hidden) return;
      codes.forEach((c, i) => {
        const b = h('button', { type: 'button', class: 'cv-cd-code' + (c.used ? ' is-used' : ''), text: c.code,
          title: c.used ? 'Already used' : markMode ? 'Mark this code used' : 'Copy code', 'aria-label': (c.used ? 'Used code ' : 'Code ') + c.code });
        b.addEventListener('click', () => {
          if (c.used) { U.toast('This code was already used', 'warn'); return; }
          if (markMode) markUsed(i, b); else U.copyText(c.code, { field: 'backup_code', channelId: ctx.id, label: 'Backup code copied' });
        });
        grid.appendChild(b);
      });
    }
    async function loadCodes() {
      if (!codes) codes = normCodes(await CV.api.reveal(ctx.id, 'backup_codes'));
      return codes;
    }
    async function markUsed(i, btn, message) {
      const c = codes[i];
      const ok = await U.confirm({ title: 'Mark code used?', message: message || c.code + ' will be crossed out and should not be used again.', confirmLabel: 'Mark used' });
      if (!ok || !codes) return;
      await U.busy(btn, async () => {
        try {
          const r = await CV.api.post(chUrl(ctx.id) + '/backup-used', { index: i });
          c.used = true;
          const left = r && isFinite(Number(r.backup_left)) ? Number(r.backup_left) : codes.filter(x => !x.used).length;
          if (ch.vault) ch.vault.backup_left = left;
          ch.backup_left = left;
          U.toast('Code marked used · ' + left + ' left', 'success');
        } catch (e) { U.toast(e.message, 'error'); }
      });
      if (ctx.alive) draw();
    }
    async function useNext(btn) {
      let idx = -1;
      await U.busy(btn, async () => {
        try {
          await loadCodes();
          if (!ctx.alive) return;
          idx = codes.findIndex(c => !c.used);
          if (idx < 0) { U.toast('No unused backup codes left', 'warn'); return; }
          await U.copyText(codes[idx].code, { field: 'backup_code', channelId: ctx.id, label: 'Next backup code copied' });
        } catch (e) { idx = -1; if (e.code !== 'cancelled') U.toast(e.message, 'error'); }
      });
      if (!ctx.alive) return;
      if (idx >= 0 && can('edit')) await markUsed(idx, btn, codes[idx].code + ' was copied. Cross it out so nobody uses it again?');
      if (!shown) codes = null;     // Use next never leaves the full list in memory
      if (ctx.alive) draw();
    }
    function armHide() {
      clearTimeout(hideTimer);
      hideTimer = setTimeout(() => { if (ctx.alive && shown) hideList(); }, 60000);
    }
    function hideList() { clearTimeout(hideTimer); codes = null; shown = false; markMode = false; draw(); }
    function draw() {
      setVal(); drawGrid();
      acts.replaceChildren();
      hint.textContent = '';
      const any = total || leftCount() || (codes && codes.length);
      if (!shown) {
        if (any) {
          if (can('reveal')) {
            if (leftCount() > 0) { const nb = sbtn('Use next', { title: 'Copy the next unused code' }); nb.addEventListener('click', () => useNext(nb)); acts.appendChild(nb); }
            const lb = sbtn('List', { title: 'Show all backup codes' });
            lb.addEventListener('click', () => U.busy(lb, async () => {
              try { await loadCodes(); if (!ctx.alive) return; shown = true; armHide(); draw(); }
              catch (e) { if (e.code !== 'cancelled') U.toast(e.message, 'error'); }
            }));
            acts.appendChild(lb);
          } else acts.appendChild(h('span', { class: 'cv-cd-lock', title: 'Your key cannot reveal backup codes', html: U.icon('lock', { size: 14 }) }));
        } else if (can('edit')) acts.appendChild(sbtn('Add', { title: 'Add backup codes', onClick: () => replaceCodesModal(ctx) }));
      } else {
        if (can('edit') && codes.some(c => !c.used)) {
          acts.appendChild(sbtn(markMode ? 'Done' : 'Mark used', { onClick: () => { markMode = !markMode; armHide(); draw(); } }));
        }
        if (can('edit')) acts.appendChild(sbtn('Edit', { title: 'Replace all backup codes', onClick: () => replaceCodesModal(ctx) }));
        acts.appendChild(sbtn('Hide', { onClick: hideList }));
        hint.textContent = markMode ? 'Tap a code to mark it used.' : 'Tap a code to copy it. Codes hide again after 60s.';
      }
    }
    draw();
    return vline('Backup codes', val, acts, { cls: 'cv-cd-backup', below: h('div', null, grid, hint) });
  }

  /** Recovery email / phone (masked hints + Show); one "Not set" row when neither is saved. */
  function recoveryRows(ctx) {
    const v = vault(ctx.ch);
    const rows = [];
    if (v.recovery_email_hint) rows.push(secretLine(ctx, 'Recovery email', 'recovery_email', { mask: v.recovery_email_hint }));
    if (v.recovery_phone_hint) rows.push(secretLine(ctx, 'Recovery phone', 'recovery_phone', { mask: v.recovery_phone_hint }));
    if (!rows.length) rows.push(vline('Recovery', valText('Not set', 'is-empty'), can('edit') ? sbtn('Add', { title: 'Add recovery email or phone', onClick: () => editVaultModal(ctx) }) : null));
    return rows;
  }

  /** Other logins (AdSense, Facebook page…): Show opens user + password underneath. */
  function otherRows(ctx) {
    const U = ui(), h = U.h, v = vault(ctx.ch);
    const labels = Array.isArray(v.other_labels) ? v.other_labels : [];
    return labels.map((label, i) => {
      const detail = h('div', { class: 'cv-cd-other-detail', hidden: true });
      let act;
      if (can('reveal')) {
        act = sbtn('Show', { title: 'Show ' + (label || 'login') });
        act.addEventListener('click', () => U.busy(act, async () => {
          if (!detail.hidden) { detail.hidden = true; act.textContent = 'Show'; return; }
          try {
            if (!ctx.other) ctx.other = await CV.api.reveal(ctx.id, 'other');
            if (!ctx.alive) return;
            const all = Array.isArray(ctx.other) ? ctx.other : [];
            const item = all.find(o => o && o.label === label) || all[i];
            detail.replaceChildren();
            if (!item) detail.appendChild(h('div', { class: 'cv-muted', text: 'Nothing saved for this login.' }));
            else {
              const user = item.user || '';
              detail.appendChild(h('div', { class: 'cv-cd-other-line' }, h('span', { class: 'cv-cd-other-k', text: 'User' }), valText(user || 'Not saved', user ? '' : 'is-empty'),
                user ? sbtn('Copy', { onClick: () => U.copyText(user, { field: 'other_user', channelId: ctx.id, label: label + ' user copied' }) }) : null));
              if (item.password) {
                const m = U.maskedField({ label: label + ' password', value: item.password, channelId: ctx.id, field: 'other_password' });
                m.classList.add('cv-cd-masked');
                detail.appendChild(h('div', { class: 'cv-cd-other-line' }, h('span', { class: 'cv-cd-other-k', text: 'Password' }), m));
              } else detail.appendChild(h('div', { class: 'cv-cd-other-line' }, h('span', { class: 'cv-cd-other-k', text: 'Password' }), valText('No password', 'is-empty')));
            }
            detail.hidden = false; act.textContent = 'Hide';
          } catch (e) { if (e.code !== 'cancelled') U.toast(e.message, 'error'); }
        }));
      } else act = lockIcon();
      return vline(label || 'Login', valText('Other login', 'is-empty'), act, { cls: 'cv-cd-other', below: detail });
    });
  }

  /* ---------- right column: Health ring + Latest uploads ---------- */
  function healthCard(ctx) {
    const U = ui(), h = U.h, ch = ctx.ch, v = vault(ch);
    const has2fa = v.has_2fa != null ? !!v.has_2fa : !!ch.has_2fa;
    const left = Number(v.backup_left != null ? v.backup_left : ch.backup_left) || 0;
    const items = [];
    items.push([has2fa, has2fa ? '2FA key saved' : '2FA key not saved']);
    items.push([left >= 3, left >= 3 ? left + ' backup codes left' : (left ? 'Only ' + left + ' backup code' + (left === 1 ? '' : 's') + ' left' : 'No backup codes left')]);
    const pg = ch.pool_gmail;
    const linked = !!(ch.gmail_id || pg);
    if (pg && typeof pg.secured === 'boolean') items.push([linked && pg.secured, !linked ? 'Gmail not linked' : pg.secured ? 'Gmail linked & secured' : 'Gmail linked, not secured']);
    else items.push([linked, linked ? 'Gmail linked' : 'Gmail not linked']);
    const lastUp = Date.parse(ch.last_upload_at);
    const days = Number(alertSettings && alertSettings.noUploadDays) || 14;
    if (isFinite(lastUp)) {
      const fresh = Date.now() - lastUp <= days * 86400000;
      items.push([fresh, fresh ? 'Uploaded in the last ' + days + ' days' : 'No upload in ' + days + ' days']);
    } else items.push([false, 'No uploads yet']);
    const ok = items.filter(i => i[0]).length;
    const pct = Math.round((ok / items.length) * 100);

    const size = 64, r = 27, c = 2 * Math.PI * r;
    const ring = h('div', { class: 'cv-cd-hring' + (pct === 100 ? ' is-full' : ''), role: 'img', 'aria-label': 'Health ' + pct + '%',
      html: '<svg width="' + size + '" height="' + size + '" viewBox="0 0 ' + size + ' ' + size + '" aria-hidden="true">' +
        '<circle class="cv-cd-hring-track" cx="32" cy="32" r="' + r + '" fill="none" stroke-width="5"/>' +
        '<circle class="cv-cd-hring-bar" cx="32" cy="32" r="' + r + '" fill="none" stroke-width="5" stroke-linecap="round" stroke-dasharray="' + c.toFixed(2) + '" stroke-dashoffset="' + (c * (1 - pct / 100)).toFixed(2) + '"/></svg>' +
        '<span class="cv-cd-hring-num">' + pct + '<small>%</small></span>' });
    const list = h('ul', { class: 'cv-cd-hlist' }, items.map(it => h('li', { class: it[0] ? 'is-ok' : 'is-bad' },
      h('span', { class: 'cv-cd-hmark', 'aria-hidden': 'true', text: it[0] ? '✓' : '!' }),
      h('span', { text: it[1] }))));
    const n = Array.isArray(ch.alerts) ? ch.alerts.length : 0;
    return h('section', { class: 'cv-cd-side cv-cd-healthcard', 'aria-label': 'Health' },
      h('div', { class: 'cv-cd-side-title', text: 'Health' }),
      h('div', { class: 'cv-cd-hbody' }, ring, list),
      n ? h('a', { class: 'cv-cd-halerts', href: '#/alerts', html: U.esc(n + ' open alert' + (n === 1 ? '' : 's')) + ' ' + U.icon('chevronRight', { size: 13 }) }) : null);
  }

  /* Monetization (2026-12-10): what the automatic ads check saw on the newest videos. */
  function monCard(ctx) {
    const U = ui(), h = U.h, ch = ctx.ch;
    const line = (k, v) => h('div', { class: 'cv-cd-monline' }, h('span', { text: k }), h('b', { class: 'cv-num', text: v }));
    const at = Date.parse(ch.mon_checked_at);
    let when = 'Not checked yet';
    if (isFinite(at)) {
      const d = new Date(at), same = d.toDateString() === new Date().toDateString();
      when = same ? 'Today, ' + d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }).toLowerCase() : U.fmtDateTime(ch.mon_checked_at);
    }
    return h('section', { class: 'cv-cd-side cv-cd-moncard', 'aria-label': 'Monetization' },
      h('div', { class: 'cv-cd-monhead' }, h('div', { class: 'cv-cd-side-title', text: 'Monetization' }), h('span', { html: U.monChip(ch) })),
      // 2026-12-10: a NexLev answer has no "x of y" (no watch pages were read): name the source instead.
      ch.mon_src === 'nexlev' ? line('Source', 'NexLev') : line('Ads on newest videos', isFinite(at) ? (Number(ch.mon_ads) || 0) + ' of ' + (Number(ch.mon_checked) || 0) : '—'),
      line(ch.mon_state === 'off' ? 'No ads since' : 'Monetized since', ch.mon_state && ch.mon_since ? U.fmtDate(ch.mon_since) : '—'),
      line('Last checked', when));
  }

  function latestCard(ctx) {
    const U = ui(), h = U.h, ch = ctx.ch;
    const vids = (Array.isArray(ch.recent) ? ch.recent : []).slice(0, 3);
    const short = t => U.timeAgo(t).replace(/^(\d+)\s*([a-z]+) ago$/, '$1 $2');
    const head = h('div', { class: 'cv-cd-side-title', text: 'Latest uploads' });
    if (!vids.length) {
      return h('section', { class: 'cv-cd-side' }, head,
        h('p', { class: 'cv-cd-side-empty', text: 'No uploads found yet. They show up after the next refresh from YouTube.' }));
    }
    const grid = h('div', { class: 'cv-cd-mini-thumbs' });
    vids.forEach(v => {
      const href = v.id ? 'https://www.youtube.com/watch?v=' + enc(v.id) : videoUrl(v);
      grid.appendChild(h('a', { class: 'cv-cd-mini', href, target: '_blank', rel: 'noopener noreferrer', title: v.title || 'Open on YouTube' },
        h('span', { class: 'cv-cd-mini-thumb' }, v.thumb ? h('img', { src: v.thumb, alt: '', loading: 'lazy', referrerpolicy: 'no-referrer' }) : null),
        h('span', { class: 'cv-cd-mini-meta', text: [v.views != null ? U.fmtNum(v.views) : null, v.published ? short(v.published) : null].filter(Boolean).join(' · ') })));
    });
    return h('section', { class: 'cv-cd-side' }, head, grid);
  }

  /* ---------- vault edit modals ---------- */
  async function saveSecrets(ctx, secrets, msg) {
    await CV.api.patch(chUrl(ctx.id), { secrets });
    ctx.other = null;
    ui().toast(msg || 'Vault updated', 'success');
    reloadData(ctx).catch(e => ui().toast(e.message, 'error'));
  }

  function add2faModal(ctx, replacing) {
    const U = ui(), h = U.h;
    const input = h('input', { class: 'cv-input cv-mono', placeholder: 'e.g. JBSW Y3DP EHPK 3PXP', autocomplete: 'off', spellcheck: 'false', autocapitalize: 'off' });
    const err = h('div', { class: 'cv-error-text', hidden: true });
    const bodyEl = h('div', { class: 'cv-stack' },
      h('p', { class: 'cv-muted', text: replacing ? 'Paste the new authenticator key. The old one stops working here as soon as you save.' : 'Paste the authenticator (TOTP) key from the Google account security page. It is stored encrypted.' }),
      field('Authenticator key', input, 'Letters A-Z and digits 2-7. Spaces are fine.'), err);
    U.modal({
      title: replacing ? 'Change 2FA key' : 'Add 2FA key', body: bodyEl, size: 'sm',
      actions: [{ label: 'Cancel', kind: 'ghost' }, {
        label: 'Save key', kind: 'primary', icon: 'shieldCheck', onClick: async () => {
          const k = cleanTotp(input.value);
          if (!validTotp(k)) { err.textContent = 'That does not look like an authenticator key.'; err.hidden = false; input.classList.add('is-invalid'); input.focus(); return false; }
          await saveSecrets(ctx, { totp_secret: k }, '2FA key saved');
        },
      }],
    });
  }

  function replaceCodesModal(ctx) {
    const U = ui(), h = U.h;
    const ta = h('textarea', { class: 'cv-textarea cv-mono', rows: '6', placeholder: '1234 5678\n2345 6789\n…', spellcheck: 'false' });
    const count = h('span', { class: 'cv-hint', text: '0 codes found' });
    ta.addEventListener('input', () => { const n = parseCodes(ta.value).length; count.textContent = n + ' code' + (n === 1 ? '' : 's') + ' found'; });
    const bodyEl = h('div', { class: 'cv-stack' },
      h('p', { class: 'cv-muted', text: 'Paste the new backup codes. They replace all current codes (used ones too).' }),
      field('Backup codes', ta), count);
    U.modal({
      title: 'Replace backup codes', body: bodyEl, size: 'sm',
      actions: [{ label: 'Cancel', kind: 'ghost' }, {
        label: 'Replace codes', kind: 'primary', icon: 'refresh', onClick: async () => {
          const codes = parseCodes(ta.value);
          if (!codes.length) { ta.classList.add('is-invalid'); U.toast('Paste at least one code', 'warn'); return false; }
          await saveSecrets(ctx, { backup_codes: codes.map(code => ({ code, used: false })) }, codes.length + ' backup codes saved');
        },
      }],
    });
  }

  function editVaultModal(ctx) {
    const U = ui(), h = U.h, v = vault(ctx.ch);
    const has2fa = v.has_2fa != null ? !!v.has_2fa : !!ctx.ch.has_2fa;
    const inp = (o) => h('input', Object.assign({ class: 'cv-input', autocomplete: 'off', spellcheck: 'false' }, o));
    const gmail = inp({ type: 'email', value: v.gmail || '', placeholder: 'name@gmail.com' });
    const pass = inp({ type: 'password', placeholder: 'Leave empty to keep the current password', autocomplete: 'new-password' });
    const eye = h('button', { type: 'button', class: 'cv-btn cv-btn-ghost cv-btn-icon', 'aria-label': 'Show password', title: 'Show password', html: U.icon('eye') });
    eye.addEventListener('click', () => { const show = pass.type === 'password'; pass.type = show ? 'text' : 'password'; eye.innerHTML = U.icon(show ? 'eyeOff' : 'eye'); });
    const recE = inp({ type: 'email', placeholder: v.recovery_email_hint ? 'Now: ' + v.recovery_email_hint + ' (empty = keep)' : 'recovery@example.com' });
    const recP = inp({ type: 'tel', placeholder: v.recovery_phone_hint ? 'Now: ' + v.recovery_phone_hint + ' (empty = keep)' : '+1 555 010 0000' });
    const totp = inp({ class: 'cv-input cv-mono', placeholder: has2fa ? 'Leave empty to keep the current key' : 'Paste the authenticator key' });
    const remove2fa = h('input', { type: 'checkbox' });
    const codes = h('textarea', { class: 'cv-textarea cv-mono', rows: '4', placeholder: 'Leave empty to keep the current codes', spellcheck: 'false' });
    const err = h('div', { class: 'cv-error-text', hidden: true });
    const bodyEl = h('div', { class: 'cv-stack cv-cd-editform' },
      h('p', { class: 'cv-muted', text: 'Only the fields you change are saved. Old values are never shown here.' }),
      h('div', { class: 'cv-grid cv-cols-2' },
        field('Gmail', gmail),
        field('Password', h('div', { class: 'cv-input-group cv-cd-passgroup' }, pass, eye))),
      h('div', { class: 'cv-grid cv-cols-2' }, field('Recovery email', recE), field('Recovery phone', recP)),
      field('2FA key', totp, 'Letters A-Z and digits 2-7. Spaces are fine.'),
      has2fa ? h('label', { class: 'cv-check' }, remove2fa, h('span', { text: 'Remove 2FA key (turns off live codes here)' })) : null,
      field('Backup codes', codes, 'Replaces all current codes. One per line, or separated by commas.'),
      err);
    const fail = (msg, el) => { err.textContent = msg; err.hidden = false; if (el) { el.classList.add('is-invalid'); el.focus(); } return false; };
    U.modal({
      title: 'Edit logins', body: bodyEl, size: 'lg',
      actions: [{ label: 'Cancel', kind: 'ghost' }, {
        label: 'Save changes', kind: 'primary', icon: 'check', onClick: async () => {
          err.hidden = true;
          bodyEl.querySelectorAll('.is-invalid').forEach(x => x.classList.remove('is-invalid'));
          const s = {};
          const g = gmail.value.trim();
          if (g !== (v.gmail || '')) { if (!validEmail(g)) return fail('Enter a valid Gmail address.', gmail); s.gmail = g; }
          if (pass.value) s.password = pass.value;
          const re = recE.value.trim();
          if (re) { if (!validEmail(re)) return fail('Enter a valid recovery email.', recE); s.recovery_email = re; }
          const rp = recP.value.trim();
          if (rp) { if (!/^[+\d][\d\s()-]{5,}$/.test(rp)) return fail('Enter a valid phone number.', recP); s.recovery_phone = rp; }
          if (remove2fa.checked) s.totp_secret = '';
          else if (totp.value.trim()) { const k = cleanTotp(totp.value); if (!validTotp(k)) return fail('That does not look like an authenticator key.', totp); s.totp_secret = k; }
          if (codes.value.trim()) { const list = parseCodes(codes.value); if (!list.length) return fail('No backup codes found in that text.', codes); s.backup_codes = list.map(code => ({ code, used: false })); }
          if (!Object.keys(s).length) { U.toast('Nothing changed', 'info'); return false; }
          await saveSecrets(ctx, s, 'Vault updated');
        },
      }],
    });
  }

  /* ======================================================================
     NOTES
     ====================================================================== */
  function notesTab(ctx, body) {
    const U = ui(), h = U.h, ch = ctx.ch;
    const editable = can('edit');
    const ta = h('textarea', { class: 'cv-textarea cv-cd-notes', rows: '14', maxlength: '20000', placeholder: editable ? 'Anything the team should know: upload plan, who manages it, sponsor deals, quirks…' : 'No notes yet.', readonly: editable ? null : true, 'aria-label': 'Channel notes' });
    ta.value = ch.notes || '';
    const state = h('span', { class: 'cv-cd-savestate', 'aria-live': 'polite' });
    const counter = h('span', { class: 'cv-hint' });
    let lastSaved = ch.notes || '', seq = 0;
    const setState = (cls, html) => { state.className = 'cv-cd-savestate' + (cls ? ' is-' + cls : ''); state.innerHTML = html; };
    const updCount = () => { counter.textContent = U.fmtInt(ta.value.length) + ' characters'; };
    async function save() {
      const val = ta.value;
      if (val === lastSaved) return;
      const my = ++seq;
      setState('saving', 'Saving…');
      try {
        await CV.api.patch(chUrl(ctx.id), { notes: val });
        lastSaved = val; ch.notes = val;
        if (my === seq && ctx.alive) setState('saved', U.icon('check', { size: 14 }) + 'Saved');
      } catch (e) {
        if (my !== seq || !ctx.alive) return;
        setState('error', U.icon('alert', { size: 14 }) + U.esc('Not saved: ' + e.message) + ' ');
        state.appendChild(h('button', { type: 'button', class: 'cv-link', text: 'Retry', onClick: () => save() }));
      }
    }
    const debounced = U.debounce(save, 900);
    if (editable) {
      ta.addEventListener('input', () => { updCount(); setState('', 'Editing…'); debounced(); });
      ta.addEventListener('blur', () => save());
      ctx.viewCleanups.push(() => {
        const val = ta.value;
        if (val === lastSaved) return;
        lastSaved = val; seq++;
        CV.api.patch(chUrl(ctx.id), { notes: val }).then(() => { ch.notes = val; }).catch(() => U.toast('Notes were not saved', 'error'));
      });
      setState('', ch.notes ? 'All changes saved' : 'Saves automatically · shared with everyone who can see this channel');
    } else setState('', U.icon('lock', { size: 14 }) + 'Your key cannot edit notes');
    updCount();
    body.replaceChildren(h('div', { class: 'cv-cd-notes-wrap' }, ta, h('div', { class: 'cv-cd-notes-foot' }, state, counter)));
  }

  /* ======================================================================
     HISTORY (drawer: "⋯ → History" or #/channels/<id>/history)
     ====================================================================== */
  const ACTION_LABELS = {
    add: 'Added channel', edit: 'Edited', delete: 'Deleted channel', refresh: 'Refreshed from YouTube', view_2fa: 'Viewed 2FA code',
    reveal_password: 'Revealed password', reveal_recovery_email: 'Revealed recovery email', reveal_recovery_phone: 'Revealed recovery phone',
    reveal_backup_codes: 'Revealed backup codes', reveal_other: 'Revealed other logins', copy_gmail: 'Copied Gmail', copy_password: 'Copied password',
    copy_totp: 'Copied 2FA code', copy_backup_code: 'Copied backup code', backup_used: 'Marked backup code used', alert_handle: 'Handled alert',
  };
  function actionLabel(a) {
    if (ACTION_LABELS[a]) return ACTION_LABELS[a];
    const s = String(a || 'action').replace(/_/g, ' ');
    return s.charAt(0).toUpperCase() + s.slice(1);
  }
  function actionIcon(a) {
    a = String(a || '');
    if (/^reveal_/.test(a)) return 'eye';
    if (/^copy_/.test(a)) return 'copy';
    if (/2fa|totp/.test(a)) return 'shield';
    if (a === 'edit') return 'edit';
    if (a === 'delete') return 'trash';
    if (a === 'refresh') return 'refresh';
    if (a === 'add') return 'plus';
    return 'activity';
  }

  function openHistory(ctx, fromRoute) {
    const U = ui(), h = U.h;
    if (ctx.drawer || !ctx.alive) return;
    const prevFocus = document.activeElement;
    const scrim = h('div', { class: 'cv-cd-scrim' });
    const closeBtn = h('button', { type: 'button', class: 'cv-icon-btn cv-cd-drawer-x', title: 'Close', 'aria-label': 'Close history', html: U.icon('x') });
    const content = h('div', { class: 'cv-cd-drawer-body' });
    const panel = h('aside', { class: 'cv-cd-drawer', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'History', tabindex: '-1' },
      h('div', { class: 'cv-cd-drawer-head' },
        h('div', { class: 'cv-cd-drawer-ttl' }, h('h2', { class: 'cv-cd-drawer-title', text: 'History' }), h('p', { class: 'cv-cd-drawer-sub', text: ctx.ch.title || '' })),
        closeBtn),
      content,
      isAdmin() ? h('div', { class: 'cv-cd-drawer-foot' }, h('a', { class: 'cv-link', href: '#/activity', text: 'Full activity log' })) : null);
    function onKey(e) {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); return; }
      if (e.key === 'Tab') {
        const f = Array.from(panel.querySelectorAll('a[href],button:not([disabled])')).filter(x => x.offsetParent);
        if (!f.length) return;
        if (e.shiftKey && (document.activeElement === f[0] || document.activeElement === panel)) { e.preventDefault(); f[f.length - 1].focus(); }
        else if (!e.shiftKey && document.activeElement === f[f.length - 1]) { e.preventDefault(); f[0].focus(); }
      }
    }
    function close(leaving) {
      if (!ctx.drawer) return;
      ctx.drawer = null;
      document.removeEventListener('keydown', onKey, true);
      scrim.remove(); panel.remove();
      if (leaving) return;
      if (fromRoute && /\/history$/.test(location.hash)) { try { history.replaceState(null, '', '#/channels/' + enc(ctx.id) + '/' + ctx.tab); } catch (e) { /* ignore */ } }
      if (prevFocus && prevFocus.isConnected) prevFocus.focus({ preventScroll: true });
    }
    ctx.drawer = { close };
    ctx.cleanups.push(() => close(true));
    scrim.addEventListener('click', () => close());
    closeBtn.addEventListener('click', () => close());
    document.addEventListener('keydown', onKey, true);
    document.body.append(scrim, panel);
    requestAnimationFrame(() => { scrim.classList.add('is-open'); panel.classList.add('is-open'); panel.focus({ preventScroll: true }); });
    historyInto(ctx, content);
  }

  function historyInto(ctx, box) {
    const U = ui(), h = U.h;
    if (!isAdmin()) {
      box.replaceChildren(U.empty({ icon: 'activity', title: 'History is for admins', text: 'Admins can see full history in Activity. Every reveal and copy you make is still logged.', compact: true }));
      return;
    }
    const versions = h('div', { class: 'cv-cd-vers', hidden: true });
    const list = h('div', { class: 'cv-cd-hist' });
    const more = h('div', { class: 'cv-cd-hist-more' });
    box.replaceChildren(versions, list, more);
    versionsInto(ctx, versions);
    list.appendChild(U.skeleton('list', 6));
    let before = null, shown = 0;

    async function page(rounds) {
      let found = 0, next = before;
      for (let r = 0; r < rounds; r++) {
        const resp = await CV.api.get('/api/activity', { channel: ctx.id, before: next || undefined, limit: 100 });
        const items = CV.api.list(resp, 'items').filter(x => x && x.channel_id === ctx.id);
        items.forEach(addRow); found += items.length;
        next = resp ? (resp.next || resp.nextBefore || null) : null;
        if (!next || found >= 20) break;
      }
      before = next;
      return found;
    }
    function addRow(x) {
      shown++;
      const where = [x.city, x.ip].filter(Boolean).join(' · ');
      list.appendChild(h('div', { class: 'cv-cd-hrow2' },
        h('span', { class: 'cv-cd-hist-ico', html: U.icon(actionIcon(x.action)) }),
        h('div', { class: 'cv-cd-hist-main' },
          h('div', { class: 'cv-cd-hist-title', text: actionLabel(x.action) + (x.detail ? ' · ' + x.detail : '') }),
          h('div', { class: 'cv-cd-hist-sub', text: (x.key_name || 'Unknown key') + (x.team_name ? ' · ' + U.teamLabel(x.team_name) : '') + (where ? ' · ' + where : '') })),
        h('span', { class: 'cv-cd-hist-time', title: U.fmtDateTime(x.at), text: U.timeAgo(x.at) })));
    }
    function drawMore() {
      more.replaceChildren();
      if (!before) return;
      const b = U.button('Load older', { icon: 'chevronDown', kind: 'ghost', size: 'sm' });
      b.addEventListener('click', () => U.busy(b, async () => {
        try { await page(5); if (ctx.alive) drawMore(); } catch (e) { U.toast(e.message, 'error'); }
      }));
      more.appendChild(b);
    }
    (async () => {
      try {
        list.replaceChildren();
        await page(5);
        if (!ctx.alive) return;
        if (!shown && !before) list.appendChild(U.empty({ icon: 'activity', title: 'No activity yet', text: 'Reveals, copies and edits on this channel will show here.', compact: true }));
        else if (!shown) list.appendChild(h('div', { class: 'cv-muted cv-cd-hist-none', text: 'No recent activity for this channel. Load older entries below.' }));
        drawMore();
      } catch (e) {
        if (!ctx.alive) return;
        list.replaceChildren(U.errorState(e, () => historyInto(ctx, box)));
      }
    })();
  }

  /* ---------- Earlier versions (v1.3 undo for secrets; admin). Hidden when the route is missing or empty. ---------- */
  const FIELD_LABELS = { password: 'Password', totp_secret: '2FA key', backup_codes: 'Backup codes', recovery_email: 'Recovery email', recovery_phone: 'Recovery phone', gmail: 'Gmail', other: 'Other logins' };
  function fieldLabel(f) { return FIELD_LABELS[f] || String(f || '').replace(/_/g, ' '); }
  function versionsInto(ctx, box) {
    const U = ui(), h = U.h;
    const url = '/api/channels/' + enc(ctx.id) + '/secret-history';
    (async () => {
      let items;
      try { items = CV.api.list(await CV.api.get(url), 'items'); } catch (e) { box.hidden = true; return; }
      if (!ctx.alive || !box.isConnected) return;
      if (!items.length) { box.hidden = true; return; }
      box.replaceChildren(h('div', { class: 'cv-cd-vers-ttl', text: 'Earlier versions' }), ...items.map(x => {
        const fields = (x.fields && x.fields.length ? x.fields : ['secrets']).map(fieldLabel);
        const sub = (x.key_name || 'Unknown key') + ' · ' + U.timeAgo(x.at) + (x.restored_at ? ' · put back ' + U.timeAgo(x.restored_at) : '');
        const btn = U.button('Restore', { icon: 'undo', kind: 'ghost', size: 'sm' });
        btn.addEventListener('click', async () => {
          const what = fields.map(f => (f === '2FA key' ? '2FA' : f.toLowerCase())).join('/');
          const ok = await U.confirm({ title: 'Restore this version?', message: 'Put back the ' + what + ' from ' + agoWords(x.at) + '? The current one is kept as a version.', confirmLabel: 'Restore' });
          if (!ok) return;
          await U.busy(btn, async () => {
            try {
              await CV.api.post(url + '/' + enc(x.id) + '/restore');
              U.toast('Earlier version restored', 'success');
              delete cache[ctx.id];
              if (ctx.alive) { await reloadData(ctx).catch(() => null); versionsInto(ctx, box); }
            } catch (e) { U.toast(e.status === 404 ? 'Restore is not available yet.' : e.message, 'error'); }
          });
        });
        return h('div', { class: 'cv-cd-hrow2' },
          h('span', { class: 'cv-cd-hist-ico', html: U.icon('undo') }),
          h('div', { class: 'cv-cd-hist-main' },
            h('div', { class: 'cv-cd-hist-title', text: fields.join(', ') }),
            h('div', { class: 'cv-cd-hist-sub', title: U.fmtDateTime(x.at), text: sub })),
          btn);
      }));
      box.hidden = false;
    })();
  }

  const agoWords = t => CV.ui.timeAgo(t).replace(/^(\d+)(mo|m|h|d|y) ago$/, (_, n, u) => n + ' ' + { m: 'minute', h: 'hour', d: 'day', mo: 'month', y: 'year' }[u] + (n === '1' ? '' : 's') + ' ago');
  CV.pages.channel = { title: 'Channel', render };
})();
