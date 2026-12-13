/* Gmail Pool (#/gmails, #/gmails/<id> opens the drawer). Sleek pass: one muted lead line, a quiet segmented control,
   a centred 640px column of 40px rows (actions on hover), ONE orange button, ~440px dialogs and a right-side drawer.
   Admin tabs: Pool · With teams · Kept · Wasted · Requests (+ Not secured / Suggestions when they have items).
   Team tabs:  Ready · In use · Kept · Wasted (+ Not secured / Suggestions when they have items) and "Request Gmails".
   Data: GET /api/gmails (+ /api/gmail-requests, /api/alerts, /api/teams). Classes prefixed cv-gm-. */
(function () {
  'use strict';
  const CV = window.CV = window.CV || {};
  CV.pages = CV.pages || {};

  (function () {
    if (document.querySelector('link[data-cv-css="gmails"]')) return;
    const l = document.createElement('link');
    l.rel = 'stylesheet'; l.href = 'css/pages/gmails.css'; l.setAttribute('data-cv-css', 'gmails');
    document.head.appendChild(l);
  })();

  const enc = encodeURIComponent;
  const num = v => Number(v) || 0;
  const isCancel = e => e && e.code === 'cancelled';
  const G = id => '/api/gmails/' + enc(id);
  const PAGE = 100;
  const TEAM_COLORS = ['#C2552F', '#4FA3A5', '#8E7CC3', '#C77D9B', '#E5A445', '#5DBB77'];
  function hashColor(s) { let x = 0; String(s || '').split('').forEach(ch => { x = (x * 31 + ch.charCodeAt(0)) >>> 0; }); return TEAM_COLORS[x % TEAM_COLORS.length]; }
  const STATUS = { free: ['In pool', 'none'], assigned: ['Ready', 'info'], in_use: ['In use', 'success'], kept: ['Kept', 'violet'], wasted: ['Wasted', 'danger'], retired: ['Retired', 'none'] };
  const ACTIVE = { assigned: 1, in_use: 1, kept: 1 };
  const WASTE_CHIPS = ['Disabled', 'Phone verify', 'No views', 'Other'];
  const KEEP_CHIPS = ['Getting views', 'Monetized', 'Good niche', 'Other'];
  const SUGGEST = { gmail_drop_suggest: 1, gmail_keep_suggest: 1 };
  const teamColors = new Map();

  const statusLabel = s => (STATUS[s] || [s || 'Unknown'])[0];
  const shortTeam = n => String(n || '').replace(/^team\s+/i, '');
  const teamColor = (id, name) => teamColors.get(id) || hashColor(name || id);

  /* ---------- floating menu (one at a time; same pattern as Channels) ---------- */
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
    let left = Math.max(8, Math.min(r.right - mw, window.innerWidth - mw - 8));
    let top = r.bottom + 6; if (top + mh > window.innerHeight - 8) top = Math.max(8, r.top - mh - 6);
    menuEl.style.left = left + 'px'; menuEl.style.top = top + 'px';
  }
  function outside(e) { if (menuEl && !menuEl.contains(e.target) && !(menuAnchor && menuAnchor.contains(e.target))) closeMenu(); }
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
  function popMenu(anchor, items) {
    const ui = CV.ui, h = ui.h;
    const m = h('div', { class: 'cv-menu cv-gm-menu', role: 'menu' });
    items.filter(Boolean).forEach(it => {
      if (it.head) { m.appendChild(h('div', { class: 'cv-gm-menu-head', text: it.head })); return; }
      const b = h('button', { type: 'button', class: 'cv-menu-item' + (it.danger ? ' is-danger' : ''), role: 'menuitem', disabled: it.disabled || null, html: ui.icon(it.icon || 'arrowRight') + ui.esc(it.label) });
      b.addEventListener('click', e => { e.stopPropagation(); closeMenu(); it.onClick(anchor); });
      m.appendChild(b);
    });
    if (!m.childNodes.length) return;
    popFloat(anchor, m);
  }

  /* ---------- quick copy ---------- */
  const agoWords = t => CV.ui.timeAgo(t).replace(/^(\d+)(mo|m|h|d|y) ago$/, (_, n, u) => n + ' ' + { m: 'minute', h: 'hour', d: 'day', mo: 'month', y: 'year' }[u] + (n === '1' ? '' : 's') + ' ago');
  async function run(btn, fn) {
    try { await CV.ui.busy(btn, fn); } catch (e) { if (!isCancel(e)) CV.ui.toast(e.message || 'Something went wrong', 'error'); }
  }
  function copyEmail(g) { return CV.ui.copyText(g.email, { label: 'Email copied' }).then(ok => { if (ok) CV.api.gmails.copied(g.id, 'email'); }); }
  async function copyPassword(g) {
    const v = await CV.api.gmails.reveal(g.id, 'password');
    if (!v) { CV.ui.toast('No password saved', 'warn'); return; }
    if (await CV.ui.copyText(v, { label: 'Password copied' })) CV.api.gmails.copied(g.id, 'password');
  }
  async function copy2fa(g) {
    const r = await CV.api.gmails.totp(g.id);
    if (!r || !r.code) { CV.ui.toast('No 2FA key saved', 'warn'); return; }
    if (await CV.ui.copyText(String(r.code), { label: '2FA code copied (' + Math.max(0, Math.round(num(r.remaining))) + 's left)' })) CV.api.gmails.copied(g.id, 'totp');
  }

  /* ---------- secured badge ---------- */
  function secParts(g) {
    const s = g.security || {};
    const left = [!s.password && 'password', !s.twofa && '2FA', !s.codes && 'backup codes'].filter(Boolean);
    return { n: 3 - left.length, left, recovery: !!s.recovery };
  }
  function secBadge(g) {
    const ui = CV.ui, h = ui.h;
    if (!ACTIVE[g.status]) return null;
    const p = secParts(g);
    if (g.secured) return h('span', { class: 'cv-gm-sec is-on', role: 'img', title: 'Secured' + (g.secured_at ? ' ' + ui.timeAgo(g.secured_at) : '') + (p.recovery ? ' · recovery changed too' : ''), 'aria-label': 'Secured', html: ui.icon('shieldCheck') });
    return h('span', { class: 'cv-gm-sec is-part', role: 'img', title: 'Not secured · still change: ' + p.left.join(', '), 'aria-label': 'Not secured, ' + p.n + ' of 3 changed', html: ui.icon('shield') + '<span>' + p.n + ' of 3</span>' });
  }

  /* ======================================================================
     Shared actions (rows, drawer, suggestions)
     ====================================================================== */
  async function setStatus(g, status, reason, extra) {
    return CV.api.post(G(g.id) + '/status', Object.assign({ status }, reason ? { reason } : {}, extra || {}));
  }
  /** Keep / Waste dialog with reason chips. Resolves true when saved. */
  function reasonDialog(g, kind, done) {
    const ui = CV.ui, h = ui.h;
    const keep = kind === 'keep';
    const chips = keep ? KEEP_CHIPS : WASTE_CHIPS;
    let pick = chips[0];
    const other = h('input', { class: 'cv-input', type: 'text', placeholder: keep ? 'Why keep it?' : 'What went wrong?', maxlength: '120', hidden: true, 'aria-label': 'Reason' });
    const row = h('div', { class: 'cv-gm-chips', role: 'radiogroup', 'aria-label': 'Reason' });
    function draw() {
      row.replaceChildren(...chips.map(c => {
        const b = h('button', { type: 'button', class: 'cv-gm-chip' + (pick === c ? ' is-on' : ''), role: 'radio', 'aria-checked': String(pick === c), text: c });
        b.addEventListener('click', () => { pick = c; other.hidden = c !== 'Other'; if (c === 'Other') other.focus(); draw(); });
        return b;
      }));
    }
    draw();
    const m = ui.modal({
      title: keep ? 'Keep this Gmail' : 'Waste this Gmail', size: 'sm',
      body: h('div', { class: 'cv-stack cv-gm-dlg' },
        !keep && g.channel_id ? h('p', { class: 'cv-gm-dlg-warn', html: ui.icon('alert', { size: 14 }) + ui.esc('This Gmail still runs ' + (g.channel_title || 'a channel') + '. Waste only if the channel is dead.') }) : null,
        h('p', { class: 'cv-gm-dlg-lead', text: g.email + (keep ? ' stays with the team. Pick a reason.' : (g.status === 'free' ? ' leaves the pool.' : ' leaves the team\'s list.') + ' Admin can restore it later.') }),
        row, other),
      actions: [
        { label: 'Cancel', kind: 'ghost' },
        { label: keep ? 'Keep' : 'Waste', kind: keep ? 'primary' : 'danger', onClick: async () => {
          const reason = pick === 'Other' ? (other.value.trim() || 'Other') : pick;
          await setStatus(g, keep ? 'kept' : 'wasted', reason);
          ui.toast(keep ? 'Kept · ' + g.email : 'Moved to Wasted · ' + g.email, 'success');
          if (done) done();
        } },
      ],
    });
    m.el.classList.add('cv-gm-modal');
  }
  /** "Used for channel…" picker: links the Gmail to one of its team's channels. */
  async function linkDialog(g, done) {
    const ui = CV.ui, h = ui.h, api = CV.api;
    const search = h('input', { class: 'cv-input', type: 'search', placeholder: 'Search channels', autocomplete: 'off', 'aria-label': 'Search channels' });
    const list = h('div', { class: 'cv-gm-picklist', role: 'listbox', 'aria-label': 'Channels' }, ui.skeleton('list', 4));
    let channels = [];
    const m = ui.modal({
      title: 'Used for which channel?', size: 'sm',
      body: h('div', { class: 'cv-stack cv-gm-dlg' }, h('p', { class: 'cv-gm-dlg-lead', text: 'Pick the channel made on ' + g.email + (g.status === 'kept' ? '. It stays Kept.' : '. It moves to In use.') }), search, list),
      actions: [{ label: 'Cancel', kind: 'ghost' }],
    });
    m.el.classList.add('cv-gm-modal');
    async function choose(c, btn) {
      try {
        await ui.busy(btn, async () => {
          const r = await api.patch(G(g.id), { channel_id: c.id });
          if (r && r.status && r.status !== 'in_use' && g.status === 'assigned') await setStatus(g, 'in_use');
        });
        ui.toast(g.email + ' linked to ' + c.title, 'success');
        m.close();
        if (done) done();
      } catch (e) { ui.toast(e.message, 'error'); }
    }
    function draw() {
      const q = search.value.trim().toLowerCase();
      const rows = channels.filter(c => !q || (c.title + ' ' + (c.handle || '')).toLowerCase().includes(q)).slice(0, 60);
      if (!rows.length) { list.replaceChildren(h('div', { class: 'cv-gm-pick-empty', text: channels.length ? 'No channel matches.' : 'No channels in this team yet. Add the channel first.' })); return; }
      list.replaceChildren(...rows.map(c => {
        const b = h('button', { type: 'button', class: 'cv-gm-pick' + (c.id === g.channel_id ? ' is-on' : ''), role: 'option', 'aria-selected': String(c.id === g.channel_id) },
          ui.avatar(c.avatar, c.title, 24), h('span', { class: 'cv-gm-pick-t', text: c.title }), h('span', { class: 'cv-gm-pick-s', text: c.handle || '' }));
        b.addEventListener('click', () => choose(c, b));
        return b;
      }));
    }
    search.addEventListener('input', ui.debounce(draw, 150));
    try {
      const r = await api.get('/api/channels', g.team_id && CV.isAdmin() ? { team: g.team_id } : null);
      channels = api.list(r, 'channels').filter(c => !g.team_id || !c.team_id || c.team_id === g.team_id);
      draw();
    } catch (e) { list.replaceChildren(ui.errorState(e)); }
  }
  /** Admin: give N free Gmails (or the given ids) to a team. */
  async function assignDialog(opts, done) {
    const ui = CV.ui, h = ui.h, api = CV.api;
    opts = opts || {};
    let teams = opts.teams || [];
    if (!teams.length) { try { teams = api.list(await api.get('/api/teams'), 'teams'); } catch (e) { teams = []; } }
    if (!teams.length) { ui.toast('Make a team first (Teams page).', 'warn'); return; }
    const ids = opts.ids || null;
    const teamSel = h('select', { class: 'cv-select', 'aria-label': 'Team' }, teams.map(t => h('option', { value: t.id, text: ui.teamLabel(t.name) })));
    if (opts.team && teams.some(t => t.id === opts.team)) teamSel.value = opts.team;
    const free = opts.free;
    const count = h('input', { class: 'cv-input cv-num', type: 'number', min: '1', max: '200', step: '1', value: String(opts.count || 10), inputmode: 'numeric', 'aria-label': 'How many' });
    const hint = h('span', { class: 'cv-hint', text: free != null ? ui.fmtInt(free) + ' free in the pool · oldest go first' : 'Oldest free Gmails go first' });
    const err = h('div', { class: 'cv-error-text', role: 'alert', hidden: true });
    const body = h('div', { class: 'cv-stack cv-gm-dlg' },
      h('p', { class: 'cv-gm-dlg-lead', text: ids ? 'Give ' + ids.length + ' selected Gmail' + (ids.length === 1 ? '' : 's') + ' to a team.' : 'Pick a team and how many free Gmails it gets.' }),
      h('label', { class: 'cv-field' }, h('span', { class: 'cv-label', text: 'Team' }), teamSel),
      ids ? null : h('label', { class: 'cv-field' }, h('span', { class: 'cv-label', text: 'How many' }), count, hint),
      err);
    const m = ui.modal({
      title: ids ? 'Move to team' : 'Assign to team', size: 'sm', body,
      actions: [{ label: 'Cancel', kind: 'ghost' }, { label: ids ? 'Move' : 'Assign', kind: 'primary', onClick: async () => {
        err.hidden = true;
        const t = teams.find(x => x.id === teamSel.value);
        if (ids) {
          await api.post('/api/gmails/bulk', { ids, action: 'move', team_id: teamSel.value });
          ui.toast(ids.length + ' Gmail' + (ids.length === 1 ? '' : 's') + ' moved to ' + ui.teamLabel(t && t.name), 'success');
        } else {
          const n = Math.round(Number(count.value));
          if (!(n >= 1 && n <= 200)) { err.hidden = false; err.textContent = 'Choose 1 to 200.'; count.classList.add('is-invalid'); return false; }
          const r = await api.post('/api/gmails/assign', { team_id: teamSel.value, count: n });
          const got = Array.isArray(r && r.assigned) ? r.assigned.length : num(r && r.assigned);
          const short = num(r && r.short);
          ui.toast(got + ' Gmail' + (got === 1 ? '' : 's') + ' assigned to ' + ui.teamLabel(t && t.name) + (short ? ' · pool was ' + short + ' short' : ''), short ? 'warn' : 'success');
        }
        if (done) done();
      } }],
    });
    m.el.classList.add('cv-gm-modal');
  }
  /** Team: ask the admin for N Gmails. */
  function requestDialog(done) {
    const ui = CV.ui, h = ui.h;
    const count = h('input', { class: 'cv-input cv-num', type: 'number', min: '1', max: '50', step: '1', value: '10', inputmode: 'numeric', 'aria-label': 'How many' });
    const note = h('textarea', { class: 'cv-textarea', rows: '3', maxlength: '300', placeholder: 'Optional · e.g. new niche, 10 channels this week' });
    const err = h('div', { class: 'cv-error-text', role: 'alert', hidden: true });
    const m = ui.modal({
      title: 'Request Gmails', size: 'sm',
      body: h('div', { class: 'cv-stack cv-gm-dlg' },
        h('p', { class: 'cv-gm-dlg-lead', text: 'Your admin approves it and the Gmails show up under Ready.' }),
        h('label', { class: 'cv-field' }, h('span', { class: 'cv-label', text: 'How many' }), count, h('span', { class: 'cv-hint', text: '1 to 50' })),
        h('label', { class: 'cv-field' }, h('span', { class: 'cv-label', text: 'Note' }), note), err),
      actions: [{ label: 'Cancel', kind: 'ghost' }, { label: 'Send request', kind: 'primary', onClick: async () => {
        const n = Math.round(Number(count.value));
        if (!(n >= 1 && n <= 50)) { err.hidden = false; err.textContent = 'Ask for 1 to 50 Gmails.'; count.classList.add('is-invalid'); return false; }
        await CV.api.post('/api/gmail-requests', { count: n, note: note.value.trim() });
        ui.toast('Request sent for ' + n + ' Gmail' + (n === 1 ? '' : 's'), 'success');
        if (done) done();
      } }],
    });
    m.el.classList.add('cv-gm-modal');
  }
  /** Edit logins (secrets). Only filled fields are sent; the old values go to History. */
  function editLoginsDialog(g, vault, done) {
    const ui = CV.ui, h = ui.h;
    const inp = (ph, type, cls) => h('input', { class: 'cv-input' + (cls ? ' ' + cls : ''), type: type || 'text', placeholder: ph, autocomplete: 'off', spellcheck: 'false' });
    const pw = inp('New password', 'text');
    const tk = inp('New 2FA setup key', 'text', 'cv-mono');
    const codes = h('textarea', { class: 'cv-textarea cv-mono', rows: '3', spellcheck: 'false', placeholder: 'New backup codes · one per line, "4077 2301" pairs or "* " bullets work' });
    const remail = inp('Recovery email', 'email');
    const rphone = inp('Recovery phone', 'tel');
    const codesHint = h('span', { class: 'cv-hint', text: 'Replaces all codes.' });
    codes.addEventListener('input', () => { const n = parseCodes(codes.value).length; codesHint.textContent = n ? n + ' code' + (n === 1 ? '' : 's') + ' found · replaces all codes' : 'Replaces all codes.'; });
    const err = h('div', { class: 'cv-error-text', role: 'alert', hidden: true });
    const f = (label, el, hint) => h('label', { class: 'cv-field' }, h('span', { class: 'cv-label', text: label }), el, hint || null);
    const m = ui.modal({
      title: 'Update logins', size: 'sm',
      body: h('div', { class: 'cv-stack cv-gm-dlg' },
        h('p', { class: 'cv-gm-dlg-lead', text: 'Change them in Google first, then save the new ones here. Leave a box empty to keep it.' }),
        f('Password', pw), f('2FA key', tk), f('Backup codes', codes, codesHint), f('Recovery email', remail), f('Recovery phone', rphone), err),
      actions: [{ label: 'Cancel', kind: 'ghost' }, { label: 'Save', kind: 'primary', onClick: async () => {
        err.hidden = true;
        const s = {};
        if (pw.value) s.password = pw.value;
        const k = tk.value.replace(/[\s-]+/g, '').toUpperCase();
        if (k) { if (!/^[A-Z2-7]{16,64}=*$/.test(k)) { err.hidden = false; err.textContent = 'That 2FA key is not valid (letters A–Z and digits 2–7, 16+ long).'; return false; } s.totp_secret = k; }
        if (codes.value.trim()) { const list = parseCodes(codes.value); if (!list.length) { err.hidden = false; err.textContent = 'No backup codes found in that text.'; return false; } s.backup_codes = list.map(code => ({ code, used: false })); }
        if (remail.value.trim()) s.recovery_email = remail.value.trim();
        if (rphone.value.trim()) s.recovery_phone = rphone.value.trim();
        if (!Object.keys(s).length) { err.hidden = false; err.textContent = 'Nothing to save yet.'; return false; }
        const r = await CV.api.patch(G(g.id), { secrets: s });
        ui.toast(r && r.secured && !g.secured ? 'Saved · this Gmail is now secured' : 'Logins saved', 'success');
        if (done) done();
      } }],
    });
    m.el.classList.add('cv-gm-modal');
  }
  // Same rules as the channel vault: one code per line/comma, strips "* " bullets, Google's "4077 2301" stays ONE code.
  function parseCodes(text) {
    const out = [];
    String(text || '').split(/[\n\r,;|]+/).forEach(line => {
      const p = line.replace(/^\s*(?:[-*•·]+|\d{1,2}[.)])\s+/, '').trim();
      if (!p) return;
      const toks = p.split(/\s+/);
      if (toks.every(t => /^\d{4}$/.test(t))) { for (let i = 0; i < toks.length; i += 2) out.push(toks[i + 1] ? toks[i] + ' ' + toks[i + 1] : toks[i]); }
      else toks.forEach(t => { if (t) out.push(t); });
    });
    return out.filter(c => c.replace(/\s/g, '').length >= 4).slice(0, 50);
  }

  /** Menu items for one Gmail (rows "⋯" and the drawer "⋯"). */
  function actionItems(g, ctx) {
    const admin = CV.isAdmin(), canEdit = CV.can('edit'), ui = CV.ui;
    const done = () => ctx.changed();
    const status = (s, msg, extra) => async () => {
      try { await setStatus(g, s, null, extra); ui.toast(msg, 'success'); done(); } catch (e) { ui.toast(e.message, 'error'); }
    };
    const bulk = (action, msg, confirm) => async () => {
      if (confirm && !(await ui.confirm(confirm))) return;
      try { await CV.api.post('/api/gmails/bulk', { ids: [g.id], action }); ui.toast(msg, 'success'); done(); } catch (e) { ui.toast(e.message, 'error'); }
    };
    const items = [];
    const live = g.status === 'assigned' || g.status === 'in_use';
    if ((admin || canEdit) && (live || g.status === 'kept')) items.push({ label: g.channel_id ? 'Change linked channel…' : 'Used for channel…', icon: 'channels', onClick: () => linkDialog(g, done) });
    if ((admin || canEdit) && live) items.push({ label: 'Keep…', icon: 'star', onClick: () => reasonDialog(g, 'keep', done) });
    if (!admin && canEdit && live && !g.channel_id) items.push({ label: 'Give back to pool', icon: 'chevronLeft', onClick: async () => { if (await ui.confirm({ title: 'Give back to pool?', message: g.email + ' goes back to the admin pool. You will not see it any more.', confirmLabel: 'Give back' })) await status('free', g.email + ' given back to the pool')(); } });
    if ((admin || canEdit) && (live || g.status === 'kept' || (admin && g.status === 'free'))) items.push({ label: 'Waste…', icon: 'x', onClick: () => reasonDialog(g, 'waste', done) });
    if (admin) {
      if (g.status === 'free') items.push({ label: 'Assign to team…', icon: 'users', onClick: () => assignDialog({ ids: [g.id], teams: ctx.teams }, done) });
      if (live || g.status === 'kept') items.push({ label: 'Move to team…', icon: 'users', onClick: () => assignDialog({ ids: [g.id], teams: ctx.teams, team: g.team_id }, done) });
      if (live) items.push({ label: 'Unassign (back to pool)', icon: 'chevronLeft', onClick: status('free', g.email + ' is back in the pool') });
      if (g.status === 'wasted' || g.status === 'retired') items.push({ label: 'Restore to pool', icon: 'refresh', onClick: status('free', g.email + ' restored to the pool') });
      if (g.status === 'wasted' && g.team_id) items.push({ label: 'Restore to ' + ui.teamLabel(g.team_name || 'team'), icon: 'refresh', onClick: status('assigned', g.email + ' is back with ' + ui.teamLabel(g.team_name || 'the team')) });
      if (g.status !== 'retired') items.push({ label: 'Retire', icon: 'lock', onClick: bulk('retire', g.email + ' retired', { title: 'Retire this Gmail?', message: g.email + ' leaves the pool for good. It stays in history.', confirmLabel: 'Retire' }) });
      if (g.status === 'free' || g.status === 'wasted' || g.status === 'retired') items.push({ label: 'Delete', icon: 'trash', danger: true, onClick: bulk('delete', g.email + ' deleted', { title: 'Delete this Gmail?', message: g.email + ' and its saved logins are removed. This cannot be undone.', confirmLabel: 'Delete', danger: true }) });
    }
    return items;
  }

  /* ======================================================================
     Gmail drawer (right side, 440px)
     ====================================================================== */
  let drawer = null;
  function closeDrawer(leaving) { if (drawer) drawer.close(leaving); }
  function openDrawer(id, ctx) {
    const ui = CV.ui, h = ui.h, api = CV.api;
    ctx = ctx || { changed() {}, teams: [] };
    closeDrawer();
    const prevFocus = document.activeElement;
    const admin = CV.isAdmin(), canEdit = CV.can('edit'), canReveal = CV.can('reveal'), can2fa = CV.can('copy2fa');
    let alive = true, g = null, vault = {};
    const cleanups = [];
    const scrim = h('div', { class: 'cv-gm-scrim' });
    const titleEl = h('h2', { class: 'cv-gm-dr-title', text: 'Gmail' });
    const subEl = h('p', { class: 'cv-gm-dr-sub' });
    const moreBtn = h('button', { type: 'button', class: 'cv-icon-btn cv-gm-dr-btn', title: 'More', 'aria-label': 'More actions', 'aria-haspopup': 'menu', 'aria-expanded': 'false', html: ui.icon('more'), hidden: true });
    const closeBtn = h('button', { type: 'button', class: 'cv-icon-btn cv-gm-dr-btn', title: 'Close', 'aria-label': 'Close', html: ui.icon('x') });
    const body = h('div', { class: 'cv-gm-dr-body' }, ui.skeleton('list', 6));
    const sec = Number(CV.session && CV.session.settings && CV.session.settings.clipboardClearSec) || 0;
    const panel = h('aside', { class: 'cv-gm-drawer', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Gmail details', tabindex: '-1' },
      h('div', { class: 'cv-gm-dr-head' }, h('div', { class: 'cv-gm-dr-ttl' }, titleEl, subEl), moreBtn, closeBtn),
      body,
      h('div', { class: 'cv-gm-dr-foot', html: ui.icon('lock', { size: 13 }) + ui.esc('Every reveal and copy is logged' + (sec > 0 ? ' · clipboard clears in ' + sec + 's' : '')) }));
    function onKey(e) {
      if (document.querySelector('.cv-overlay')) return;   // a dialog on top handles its own keys
      if (e.key === 'Escape') { if (menuEl) return; e.preventDefault(); e.stopPropagation(); close(); return; }
      if (e.key === 'Tab') {
        const f = Array.from(panel.querySelectorAll('a[href],button:not([disabled]),input,textarea,select,summary')).filter(x => x.offsetParent);
        if (!f.length) return;
        if (e.shiftKey && (document.activeElement === f[0] || document.activeElement === panel)) { e.preventDefault(); f[f.length - 1].focus(); }
        else if (!e.shiftKey && document.activeElement === f[f.length - 1]) { e.preventDefault(); f[0].focus(); }
      }
    }
    function close(leaving) {
      if (!alive) return;
      alive = false; drawer = null;
      cleanups.forEach(fn => { try { fn(); } catch (e) { /* ignore */ } });
      document.removeEventListener('keydown', onKey, true);
      closeMenu();
      scrim.remove(); panel.remove();
      document.body.classList.remove('cv-gm-noscroll');
      if (!leaving && /^#\/gmails\/(?!import)/.test(location.hash)) { try { history.replaceState(null, '', '#/gmails'); } catch (e) { /* ignore */ } }
      if (!leaving && prevFocus && prevFocus.isConnected) prevFocus.focus({ preventScroll: true });
    }
    drawer = { close, id };
    scrim.addEventListener('click', () => close());
    closeBtn.addEventListener('click', () => close());
    moreBtn.addEventListener('click', e => { e.stopPropagation(); if (g) popMenu(moreBtn, actionItems(g, { teams: ctx.teams, changed: changed })); });
    document.addEventListener('keydown', onKey, true);
    document.body.append(scrim, panel);
    document.body.classList.add('cv-gm-noscroll');
    requestAnimationFrame(() => { scrim.classList.add('is-open'); panel.classList.add('is-open'); panel.focus({ preventScroll: true }); });

    function changed() { ctx.changed(); load(); }

    async function load() {
      try {
        const r = await api.get(G(id));
        if (!alive) return;
        g = (r && r.gmail) || r || {};
        vault = g.vault || {};
        draw();
      } catch (e) {
        if (!alive) return;
        body.replaceChildren(e.status === 404 ? ui.empty({ icon: 'mail', title: 'Gmail not found', text: 'It may have been deleted or moved to another team.', compact: true }) : ui.errorState(e, load));
      }
    }

    /* ----- pieces ----- */
    const vrow = (ic, label, val) => h('div', { class: 'cv-gm-vrow' }, h('span', { class: 'cv-gm-vlabel', html: ui.icon(ic) + '<span>' + ui.esc(label) + '</span>' }), h('div', { class: 'cv-gm-vval' }, val));
    const emptyVal = text => h('div', { class: 'cv-gm-field' }, h('span', { class: 'cv-gm-fval is-empty', text }));
    function secretVal(field, label, has, mask) {
      if (!has) return emptyVal('Not set');
      if (!canReveal) return h('div', { class: 'cv-gm-field is-locked', title: 'Your key cannot reveal this' }, h('span', { class: 'cv-gm-fval is-dots', text: mask || '••••••••••' }), h('span', { class: 'cv-gm-lock', html: ui.icon('lock', { size: 14 }) }));
      const m = ui.maskedField({ label, mask: mask || undefined, reveal: () => api.gmails.reveal(g.id, field) });
      m.classList.add('cv-gm-masked');
      const cp = m.querySelector('.cv-masked .cv-btn:not(.cv-btn-icon)');
      if (cp) cp.addEventListener('click', () => setTimeout(() => api.gmails.copied(g.id, field), 0));
      return m;
    }
    function checklist() {
      const s = g.security || {};
      const item = (on, text) => h('li', { class: on ? 'is-on' : '' }, h('span', { class: 'cv-gm-ck', html: ui.icon(on ? 'check' : 'x', { size: 13 }) }), h('span', { text }));
      const head = g.secured
        ? h('div', { class: 'cv-gm-secure-head is-on', html: ui.icon('shieldCheck', { size: 15 }) + '<span>Secured</span>' + (g.secured_at ? '<span class="cv-gm-secure-when">' + ui.esc(ui.timeAgo(g.secured_at)) + '</span>' : '') })
        : h('div', { class: 'cv-gm-secure-head', html: ui.icon('shield', { size: 15 }) + '<span>Not secured · ' + secParts(g).n + ' of 3</span>' });
      return h('section', { class: 'cv-gm-secure' + (g.secured ? ' is-on' : '') }, head,
        h('ul', { class: 'cv-gm-checks' }, item(s.password, 'Password changed'), item(s.twofa, '2FA changed'), item(s.codes, 'Backup codes changed'),
          h('li', { class: 'cv-gm-bonus' + (s.recovery ? ' is-on' : '') }, h('span', { class: 'cv-gm-ck', html: ui.icon(s.recovery ? 'check' : 'info', { size: 13 }) }), h('span', { text: s.recovery ? 'Recovery changed too' : 'Recovery not changed (bonus)' }))),
        g.secured ? null : h('div', { class: 'cv-gm-secure-hint' }, h('span', { text: 'Change these in Google, then update them here.' }),
          canEdit ? h('button', { type: 'button', class: 'cv-link', text: 'Update logins', onClick: () => editLoginsDialog(g, vault, changed) }) : null));
    }
    function twoFa() {
      const has = vault.has_2fa != null ? !!vault.has_2fa : !!g.has_2fa;
      if (!has) return h('section', { class: 'cv-gm-2fa is-off' }, h('div', { class: 'cv-gm-2fa-label', html: ui.icon('shield', { size: 14 }) + '2FA' }), h('div', { class: 'cv-gm-2fa-msg', text: 'No 2FA key saved for this Gmail.' }));
      const label = h('div', { class: 'cv-gm-2fa-label', html: ui.icon('shieldCheck', { size: 14 }) + '2FA code' });
      if (!can2fa) return h('section', { class: 'cv-gm-2fa' }, label, h('div', { class: 'cv-gm-2fa-msg', text: 'Your key cannot view 2FA codes. Ask an admin.' }));
      const codeEl = h('button', { type: 'button', class: 'cv-gm-totp-code', title: 'Copy code', 'aria-label': 'Copy 2FA code', text: '··· ···' });
      const ring = ui.countdownRing(30, 30, 40);
      const copyBtn = ui.button('Copy', { icon: 'copy', size: 'sm', cls: 'cv-gm-totp-copy' });
      const note = h('div', { class: 'cv-gm-totp-note', 'aria-live': 'polite' });
      let code = null, until = 0, loading = false, failing = false;
      const fmt = c => String(c).replace(/^(\d{3})(\d{3})$/, '$1 $2');
      async function fetchCode() {
        if (loading || !alive) return;
        loading = true;
        try {
          const r = await api.gmails.totp(g.id);
          if (!alive) return;
          code = String(r.code); until = Date.now() + (Number(r.remaining) || 30) * 1000; failing = false;
          codeEl.textContent = fmt(code); codeEl.classList.remove('is-error'); note.textContent = '';
        } catch (e) {
          if (!alive) return;
          failing = true; code = null; codeEl.textContent = 'No code'; codeEl.classList.add('is-error');
          note.textContent = isCancel(e) ? 'Key not confirmed.' : (e.message || 'Could not load the code.'); ring.set(0);
        } finally { loading = false; tick(); }
      }
      function tick() {
        if (!alive || failing || !code) return;
        const rem = (until - Date.now()) / 1000;
        ring.set(rem);
        codeEl.classList.toggle('is-expiring', rem <= 5);
        if (rem <= 0.3) { code = null; codeEl.textContent = '··· ···'; fetchCode(); }
      }
      async function doCopy() {
        if (!code) { if (!loading) fetchCode(); return; }
        if (await ui.copyText(code, { label: '2FA code copied' })) api.gmails.copied(g.id, 'totp');
      }
      codeEl.addEventListener('click', doCopy);
      copyBtn.addEventListener('click', doCopy);
      const timer = setInterval(tick, 1000);
      cleanups.push(() => clearInterval(timer));
      fetchCode();
      return h('section', { class: 'cv-gm-2fa' }, label, h('div', { class: 'cv-gm-totp' }, codeEl, ring, copyBtn), note);
    }
    function backup() {
      const total = num(vault.backup_total), left0 = num(vault.backup_left != null ? vault.backup_left : g.backup_left);
      const title = h('span', { class: 'cv-gm-bk-title' });
      const actions = h('div', { class: 'cv-gm-bk-actions' });
      const grid = h('div', { class: 'cv-gm-codes', hidden: true });
      const hint = h('div', { class: 'cv-gm-codes-hint' });
      let codes = null, marking = false, hideT = null;
      cleanups.push(() => clearTimeout(hideT));
      const leftN = () => (codes ? codes.filter(c => !c.used).length : left0);
      function armHide() { clearTimeout(hideT); hideT = setTimeout(() => { if (alive && codes) { codes = null; marking = false; draw2(); } }, 60000); }
      async function markUsed(i, btn) {
        const c = codes[i];
        if (!(await ui.confirm({ title: 'Mark code used?', message: c.code + ' will be crossed out and should not be used again.', confirmLabel: 'Mark used' }))) return;
        await run(btn, async () => {
          const next = codes.map((x, j) => ({ code: x.code, used: j === i ? true : !!x.used }));
          await api.patch(G(g.id), { secrets: { backup_codes: next } });
          codes = next; vault.backup_left = leftN();
          ui.toast('Code marked used · ' + leftN() + ' left', 'success');
        });
        draw2();
      }
      function draw2() {
        const n = leftN(), any = total || n || (codes && codes.length);
        title.replaceChildren(h('span', { text: 'Backup codes' }), h('span', { class: 'cv-gm-bk-left' + (any && n <= 2 ? ' is-low' : ''), text: any ? ' · ' + n + ' left' : ' · none saved' }));
        grid.hidden = !codes; grid.classList.toggle('is-marking', marking); grid.replaceChildren();
        if (codes) codes.forEach((c, i) => {
          const b = h('button', { type: 'button', class: 'cv-gm-code' + (c.used ? ' is-used' : ''), text: c.code, title: c.used ? 'Already used' : marking ? 'Mark this code used' : 'Copy code' });
          b.addEventListener('click', () => {
            if (c.used) { ui.toast('This code was already used', 'warn'); return; }
            if (marking) markUsed(i, b);
            else ui.copyText(c.code, { label: 'Backup code copied' }).then(ok => { if (ok) api.gmails.copied(g.id, 'backup_code'); });
          });
          grid.appendChild(b);
        });
        actions.replaceChildren(); hint.textContent = '';
        if (!codes) {
          if (any) {
            if (canReveal) {
              const rb = ui.button('Reveal', { icon: 'eye', size: 'sm' });
              rb.addEventListener('click', () => run(rb, async () => {
                const v = await api.gmails.reveal(g.id, 'backup_codes');
                if (!alive) return;
                codes = (Array.isArray(v) ? v : []).map(c => (typeof c === 'string' ? { code: c, used: false } : { code: c.code, used: !!c.used }));
                armHide(); draw2();
              }));
              actions.appendChild(rb);
            } else actions.appendChild(h('span', { class: 'cv-gm-lock', title: 'Your key cannot reveal backup codes', html: ui.icon('lock', { size: 14 }) }));
          } else if (canEdit) actions.appendChild(ui.button('Add codes', { icon: 'plus', size: 'sm', onClick: () => editLoginsDialog(g, vault, changed) }));
        } else {
          if (canEdit && codes.some(c => !c.used)) actions.appendChild(ui.button(marking ? 'Done' : 'Mark used', { icon: 'check', size: 'sm', kind: marking ? 'outline' : 'ghost', onClick: () => { marking = !marking; armHide(); draw2(); } }));
          actions.appendChild(ui.button('Hide', { icon: 'eyeOff', size: 'sm', onClick: () => { clearTimeout(hideT); codes = null; marking = false; draw2(); } }));
          hint.textContent = marking ? 'Tap a code to mark it used.' : 'Tap a code to copy it. Codes hide again after 60s.';
        }
      }
      draw2();
      return h('section', { class: 'cv-gm-vsec cv-gm-bk' }, h('div', { class: 'cv-gm-vrow' }, h('span', { class: 'cv-gm-vlabel', html: ui.icon('hash') }, title), actions), grid, hint);
    }
    function linked() {
      let val;
      if (g.channel_id) {
        val = h('div', { class: 'cv-gm-field' },
          h('a', { class: 'cv-gm-chlink', href: '#/channels/' + enc(g.channel_id) + '/overview', onClick: () => close(true) },
            g.channel_avatar ? ui.avatar(g.channel_avatar, g.channel_title, 20) : null, h('span', { text: g.channel_title || 'Open channel' })),
          g.rank ? h('span', { class: 'cv-gm-rank cv-num', title: 'Rank in your channels' + (g.rankScore != null ? ' · score ' + g.rankScore : ''), text: '#' + g.rank }) : null,
          (canEdit || admin) && (g.status === 'assigned' || g.status === 'in_use' || g.status === 'kept') ? h('button', { type: 'button', class: 'cv-link cv-gm-small', text: 'Change', onClick: () => linkDialog(g, changed) }) : null);
      } else {
        val = h('div', { class: 'cv-gm-field' }, h('span', { class: 'cv-gm-fval is-empty', text: 'Not linked' }),
          (canEdit || admin) && (g.status === 'assigned' || g.status === 'in_use' || g.status === 'kept') ? h('button', { type: 'button', class: 'cv-link cv-gm-small', text: 'Used for channel…', onClick: () => linkDialog(g, changed) }) : null);
      }
      return vrow('channels', 'Channel', val);
    }
    function notes() {
      const ta = h('textarea', { class: 'cv-textarea cv-gm-notes', rows: '3', maxlength: '5000', placeholder: canEdit ? 'Anything the team should know: phone asked, seller, quirks…' : 'No notes.', readonly: canEdit ? null : true, 'aria-label': 'Notes' });
      ta.value = g.notes || '';
      const state = h('span', { class: 'cv-gm-save', 'aria-live': 'polite', text: canEdit ? 'Saves automatically' : 'Your key cannot edit notes' });
      let last = g.notes || '', seq = 0;
      async function save() {
        const v = ta.value;
        if (v === last) return;
        const my = ++seq;
        state.className = 'cv-gm-save is-saving'; state.textContent = 'Saving…';
        try {
          await api.patch(G(g.id), { notes: v });
          last = v; g.notes = v;
          if (my === seq && alive) { state.className = 'cv-gm-save is-saved'; state.innerHTML = ui.icon('check', { size: 13 }) + 'Saved'; }
        } catch (e) {
          if (my !== seq || !alive) return;
          state.className = 'cv-gm-save is-error'; state.textContent = 'Not saved: ' + e.message;
        }
      }
      if (canEdit) {
        const deb = ui.debounce(save, 900);
        ta.addEventListener('input', () => { state.className = 'cv-gm-save'; state.textContent = 'Editing…'; deb(); });
        ta.addEventListener('blur', save);
        cleanups.push(() => { if (ta.value !== last) api.patch(G(g.id), { notes: ta.value }).catch(() => ui.toast('Notes were not saved', 'error')); });
      }
      return h('section', { class: 'cv-gm-notes-wrap' }, h('div', { class: 'cv-gm-label', text: 'Notes' }), ta, state);
    }
    function decision() {
      const live = g.status === 'assigned' || g.status === 'in_use';
      const parts = [];
      if (g.status === 'kept') parts.push(h('p', { class: 'cv-gm-decided', html: ui.icon('star', { size: 14 }) + ui.esc('Kept' + (g.good_reason ? ' · ' + g.good_reason : '') + (g.decided_at ? ' · ' + ui.timeAgo(g.decided_at) : '')) }));
      if (g.status === 'wasted') parts.push(h('p', { class: 'cv-gm-decided is-waste', html: ui.icon('x', { size: 14 }) + ui.esc('Wasted' + (g.waste_reason ? ' · ' + g.waste_reason : '') + (g.decided_at ? ' · ' + ui.timeAgo(g.decided_at) : '')) }));
      const btns = [];
      if ((canEdit || admin) && live) {
        btns.push(ui.button('Keep', { icon: 'star', size: 'sm', kind: 'outline', onClick: () => reasonDialog(g, 'keep', changed) }));
        btns.push(ui.button('Waste', { icon: 'x', size: 'sm', kind: 'ghost', onClick: () => reasonDialog(g, 'waste', changed) }));
      }
      if (admin && (g.status === 'wasted' || g.status === 'retired')) {
        btns.push(ui.button('Restore to pool', { icon: 'refresh', size: 'sm', kind: 'outline', onClick: async (e) => { await run(e.currentTarget, async () => { await setStatus(g, 'free'); ui.toast('Restored to the pool', 'success'); changed(); }); } }));
      }
      if (admin && g.status === 'free') btns.push(ui.button('Assign to team…', { icon: 'users', size: 'sm', kind: 'outline', onClick: () => assignDialog({ ids: [g.id], teams: ctx.teams }, changed) }));
      if (admin && g.status === 'free') btns.push(ui.button('Waste', { icon: 'x', size: 'sm', kind: 'ghost', onClick: () => reasonDialog(g, 'waste', changed) }));
      if (btns.length) parts.push(h('div', { class: 'cv-gm-decide' }, btns));
      return parts.length ? h('section', { class: 'cv-gm-decision' }, parts) : null;
    }
    function history() {
      if (!admin) return null;
      const box = h('div', { class: 'cv-gm-hist' });
      const det = h('details', { class: 'cv-gm-histwrap' }, h('summary', { class: 'cv-gm-hist-sum', html: ui.icon('clock', { size: 14 }) + '<span>History</span><span class="cv-gm-hist-hint">old logins · admin only</span>' + ui.icon('chevronDown', { cls: 'cv-gm-chev' }) }), box);
      let loaded = false;
      det.addEventListener('toggle', async () => {
        if (!det.open || loaded) return;
        loaded = true;
        box.replaceChildren(ui.skeleton('list', 2));
        try {
          const [r, canRestore] = await Promise.all([api.get(G(g.id) + '/history'),
            api.get(G(g.id) + '/secret-history').then(() => true, () => false)]);
          if (!alive) return;
          const list = api.list(r, 'history');
          if (!list.length) { box.replaceChildren(h('p', { class: 'cv-gm-hist-empty', text: 'No login changes yet. When someone saves a new password, 2FA or codes, the old value shows here.' })); return; }
          box.replaceChildren(...list.map(x => {
            const old = x.old || {};
            const rows = Object.keys(old).map(k => {
              let v = old[k];
              if (Array.isArray(v)) v = v.map(c => (typeof c === 'string' ? c : c.code)).join(', ');
              const label = { password: 'Password', totp_secret: '2FA key', backup_codes: 'Backup codes', recovery_email: 'Recovery email', recovery_phone: 'Recovery phone' }[k] || k;
              const m = ui.maskedField({ label, value: v == null || v === '' ? '(empty)' : String(v), copy: false });
              m.classList.add('cv-gm-masked', 'cv-gm-oldval');
              return h('div', { class: 'cv-gm-hist-old' }, h('span', { class: 'cv-gm-hist-k', text: label }), m);
            });
            const what = (x.fields || Object.keys(old)).map(f => ({ password: 'password', totp_secret: '2FA', backup_codes: 'backup codes', recovery_email: 'recovery email', recovery_phone: 'recovery phone' }[f] || f));
            const restore = canRestore && x.id != null && !old.error ? ui.button('Restore', { icon: 'undo', kind: 'ghost', size: 'sm', cls: 'cv-gm-hist-restore' }) : null;
            if (restore) restore.addEventListener('click', async () => {
              const ok = await ui.confirm({ title: 'Restore this version?', message: 'Put back the ' + what.join('/') + ' from ' + agoWords(x.at) + '? The current one is kept as a version.', confirmLabel: 'Restore' });
              if (!ok) return;
              await run(restore, async () => {
                await api.post(G(g.id) + '/secret-history/' + encodeURIComponent(x.id) + '/restore');
                ui.toast('Earlier version restored', 'success');
                changed();
              });
            });
            return h('div', { class: 'cv-gm-hist-row' },
              h('div', { class: 'cv-gm-hist-top' }, h('strong', { text: what.join(', ') + ' changed' }),
                h('span', { class: 'cv-gm-hist-meta', text: (x.key_name || 'Someone') + ' · ' + ui.timeAgo(x.at) }), restore),
              rows);
          }));
        } catch (e) { loaded = false; box.replaceChildren(ui.errorState(e)); }
      });
      return det;
    }

    function draw() {
      const s = STATUS[g.status] || [g.status, 'none'];
      titleEl.textContent = g.email || 'Gmail';
      subEl.replaceChildren(h('span', { class: 'cv-gm-sdot is-' + s[1] }), h('span', { text: [s[0], g.team_name ? ui.teamLabel(g.team_name) : null, g.batch].filter(Boolean).join(' · ') }));
      moreBtn.hidden = !actionItems(g, ctx).length;
      const login = h('section', { class: 'cv-gm-vsec' },
        vrow('mail', 'Email', h('div', { class: 'cv-gm-field' }, h('span', { class: 'cv-gm-fval', text: g.email }),
          h('button', { type: 'button', class: 'cv-btn cv-btn-sm cv-btn-ghost cv-btn-icon', title: 'Copy email', 'aria-label': 'Copy email', html: ui.icon('copy'), onClick: () => copyEmail(g) }))),
        vrow('key', 'Password', secretVal('password', 'Password', vault.has_password !== false)),
        vrow('mail', 'Recovery email', secretVal('recovery_email', 'Recovery email', !!vault.recovery_email_hint, vault.recovery_email_hint)),
        vrow('phone', 'Recovery phone', secretVal('recovery_phone', 'Recovery phone', !!vault.recovery_phone_hint, vault.recovery_phone_hint)),
        linked());
      body.replaceChildren(...[
        ACTIVE[g.status] ? checklist() : null,
        twoFa(), login, backup(),
        canEdit ? h('div', { class: 'cv-gm-editrow' }, h('button', { type: 'button', class: 'cv-link', text: 'Update logins', onClick: () => editLoginsDialog(g, vault, changed) })) : null,
        decision(), notes(), history(),
      ].filter(Boolean));
    }
    load();
    return drawer;
  }

  /* ======================================================================
     Page
     ====================================================================== */
  async function render(el, params) {
    const ui = CV.ui, h = ui.h, api = CV.api;
    const admin = CV.isAdmin();
    const canEdit = CV.can('edit');
    const query = (params && params.query) || {};
    const TABS = admin
      ? [['pool', 'Pool', [{ status: 'free' }]], ['teams', 'With teams', [{ status: 'assigned,in_use' }]], ['unsecured', 'Not secured', [{ status: 'assigned,in_use,kept', secured: 'false' }]], ['kept', 'Kept', [{ status: 'kept' }]], ['wasted', 'Wasted', [{ status: 'wasted' }]], ['suggest', 'Suggestions', null], ['requests', 'Requests', null]]
      : [['ready', 'Ready', [{ status: 'assigned' }]], ['inuse', 'In use', [{ status: 'in_use' }]], ['unsecured', 'Not secured', [{ status: 'assigned,in_use,kept', secured: 'false' }]], ['kept', 'Kept', [{ status: 'kept' }]], ['wasted', 'Wasted', [{ status: 'wasted' }]], ['suggest', 'Suggestions', null]];
    const tabKeys = TABS.map(t => t[0]);
    const st = {
      tab: tabKeys.includes(query.tab) ? query.tab : tabKeys[0],   // the URL names the tab (#/gmails?tab=requests)
      q: query.q || '', team: admin ? (query.team || '') : '', batch: '',
      rows: [], cursors: [], counts: null, batches: [], teams: [], selected: new Set(),
      requests: [], alerts: [], loading: true, error: null,
    };
    if (!tabKeys.includes(st.tab)) st.tab = tabKeys[0];
    let alive = true;
    CV.onLeave(() => { alive = false; closeMenu(); closeDrawer(true); });

    const lead = h('p', { class: 'cv-lead cv-gm-lead', text: 'Loading your Gmails…' });
    const seg = h('div', { class: 'cv-seg cv-gm-seg', role: 'tablist', 'aria-label': 'Gmail lists' });
    const search = h('input', { class: 'cv-input', type: 'search', placeholder: 'Search any Gmail', 'aria-label': 'Search all Gmails', autocomplete: 'off', spellcheck: 'false', value: st.q });
    search.addEventListener('input', ui.debounce(() => { st.q = search.value.trim(); loadList(); }, 300));
    search.addEventListener('keydown', e => { if (e.key === 'Escape' && search.value) { e.stopPropagation(); search.value = ''; st.q = ''; loadList(); } });
    const searchBox = h('label', { class: 'cv-input-group cv-gm-search' }, ui.iconEl('search'), search);
    const filterN = h('span', { class: 'cv-gm-filter-n cv-num', hidden: true });
    const filterBtn = admin ? h('button', { type: 'button', class: 'cv-icon-btn cv-gm-iconbtn', title: 'Filter', 'aria-label': 'Filter by team or batch', 'aria-haspopup': 'dialog', 'aria-expanded': 'false', html: ui.icon('filter') }, filterN) : null;
    if (filterBtn) filterBtn.addEventListener('click', e => { e.stopPropagation(); popFloat(filterBtn, filterPanel(), 'select'); });
    const moreBtn = h('button', { type: 'button', class: 'cv-icon-btn cv-gm-iconbtn', title: 'More', 'aria-label': 'More actions', 'aria-haspopup': 'menu', 'aria-expanded': 'false', html: ui.icon('more') });
    moreBtn.addEventListener('click', e => {
      e.stopPropagation();
      popMenu(moreBtn, [
        admin ? { label: 'Import Gmails', icon: 'upload', onClick: () => CV.go('/gmails/import') } : null,
        { label: 'Export CSV', icon: 'download', onClick: exportCsv },
      ]);
    });
    const primaryHost = h('span', { class: 'cv-gm-primary' });
    const tools = h('div', { class: 'cv-gm-tools' }, searchBox, filterBtn, h('span', { class: 'cv-spacer' }), moreBtn, primaryHost);
    const banner = h('div', { class: 'cv-gm-banner', hidden: true, role: 'status' });
    const body = h('div', { class: 'cv-gm-body' });
    const moreWrap = h('div', { class: 'cv-gm-showmore' });
    const bulkBar = h('div', { class: 'cv-gm-bulk', role: 'region', 'aria-label': 'Selected Gmails', hidden: true });
    // Banner: three sticky notes with live counts (admin: whole pool, team: their own Gmails)
    const heroEl = ui.banner({ tone: 'aurora', sans: true, title: 'Keep the good ones.', sub: 'Drop the rest. Every Gmail, one place.' });
    el.classList.add('cv-gm-page');
    el.replaceChildren(h('h1', { class: 'cv-sr-only', text: 'Gmails' }), heroEl, lead, h('div', { class: 'cv-gm-col' }, h('div', { class: 'cv-gm-segwrap' }, seg), tools, banner, body, moreWrap), bulkBar);

    const ctx = { teams: st.teams, changed: () => { refreshAll(); } };

    /* ----- data ----- */
    function tabDef() { return TABS.find(t => t[0] === st.tab); }
    async function loadMeta() {
      const [tm, rq, al] = await Promise.all([
        admin ? api.get('/api/teams').catch(() => null) : Promise.resolve(null),
        api.get('/api/gmail-requests').catch(() => null),
        api.get('/api/alerts').catch(() => null),
      ]);
      if (tm) { st.teams = api.list(tm, 'teams'); ctx.teams = st.teams; st.teams.forEach(t => { if (t.id) teamColors.set(t.id, t.color || hashColor(t.name)); }); }
      st.requests = rq ? api.list(rq, 'requests') : [];
      if (rq && rq.free != null && st.counts) st.counts.free = rq.free;
      st.alerts = al ? api.list(al, 'alerts').filter(a => SUGGEST[a.kind]) : [];
      st.alertsLoaded = !!al;
    }
    function baseQuery() { const q = { limit: PAGE }; if (st.q) q.q = st.q; if (st.team) q.team = st.team; if (st.batch) q.batch = st.batch; if (st.retry && st.tab === 'wasted') q.retry = '1'; return q; }
    /** Wasted long enough to try again (server setting gmailRules.retryAfterDays, default 60). */
    const retryDays = () => num(st.counts && st.counts.retryAfterDays) || 60;
    const isRested = g => g.status === 'wasted' && g.decided_at && (Date.now() - Date.parse(g.decided_at)) >= retryDays() * 86400000;
    async function retryGmail(g) {
      const to = g.team_id ? 'assigned' : 'free';
      await setStatus(g, to);
      ui.toast(g.email + (to === 'assigned' ? ' is back with ' + ui.teamLabel(g.team_name || 'the team') + ' · try it again' : ' is back in the pool'), 'success');
      refreshAll();
    }
    let loadSeq = 0;
    async function loadList() {
      const def = tabDef();
      const my = ++loadSeq;
      st.selected.clear();
      // Typing in Search looks through EVERY Gmail you can see (all tabs, wasted too); each result carries a status
      // label so a wasted one is clearly marked Wasted. Tabs themselves still only list their own.
      const queries = st.q ? [{}] : def[2];
      if (!queries) {      // requests / suggestions come from loadMeta (+ counts from a light gmails call)
        if (!st.counts) { try { const r = await api.get('/api/gmails', { limit: 1 }); st.counts = r.counts || null; } catch (e) { /* lead stays generic */ } }
        if (my !== loadSeq || !alive) return;
        draw(); return;
      }
      st.loading = true; st.error = null; draw();
      try {
        const res = await Promise.all(queries.map(qq => api.get('/api/gmails', Object.assign(baseQuery(), qq))));
        if (my !== loadSeq || !alive) return;
        st.rows = []; st.cursors = [];
        res.forEach((r, i) => { st.rows.push(...api.list(r, 'gmails')); st.cursors.push(r && r.next ? { q: queries[i], next: r.next } : null); if (r && r.counts) st.counts = r.counts; if (r && Array.isArray(r.batches)) st.batches = r.batches; });
        sortRows();
      } catch (e) { if (my !== loadSeq || !alive) return; st.error = e; }
      st.loading = false;
      draw();
    }
    async function loadMore(btn) {
      const todo = st.cursors.map((c, i) => [c, i]).filter(x => x[0]);
      await run(btn, async () => {
        const res = await Promise.all(todo.map(([c]) => api.get('/api/gmails', Object.assign(baseQuery(), c.q, { before: c.next }))));
        res.forEach((r, k) => { const i = todo[k][1]; st.rows.push(...api.list(r, 'gmails')); st.cursors[i] = r && r.next ? { q: st.cursors[i].q, next: r.next } : null; });
        const seen = new Set(); st.rows = st.rows.filter(g => (seen.has(g.id) ? false : seen.add(g.id)));
        sortRows();
      });
      draw();
    }
    function sortRows() {
      const t = g => g.decided_at || g.used_at || g.assigned_at || g.created_at || '';
      const byRank = st.tab === 'kept' || st.tab === 'inuse';
      st.rows.sort((a, b) => (byRank ? (a.rank || 1e9) - (b.rank || 1e9) : 0) || String(t(b)).localeCompare(String(t(a))));
    }
    async function refreshAll() {
      try { await loadMeta(); } catch (e) { /* optional */ }
      if (!alive) return;
      await loadList();
      if (CV.refreshGmailBadge) CV.refreshGmailBadge();
      if (CV.refreshBadges) CV.refreshBadges();
    }

    /* ----- lead + tabs + primary ----- */
    const pendingReqs = () => st.requests.filter(r => r.status === 'pending');
    function leadText() {
      const c = st.counts;
      if (!c) return admin ? 'Your Gmail pool.' : 'Gmails your admin gave your team.';
      if (admin) {
        const total = num(c.free) + num(c.assigned) + num(c.in_use) + num(c.kept) + num(c.wasted);
        if (!total) return 'No Gmails yet. Import a list to fill the pool.';
        return ui.fmtInt(num(c.free)) + ' free · ' + ui.fmtInt(num(c.assigned) + num(c.in_use)) + ' with teams · ' + ui.fmtInt(num(c.kept)) + ' kept · ' + ui.fmtInt(num(c.wasted)) + ' wasted';
      }
      const r = num(c.assigned), u = num(c.in_use);
      if (!r && !u && !num(c.kept)) return 'No Gmails yet. Request some from your admin.';
      return ui.fmtInt(r) + ' Gmail' + (r === 1 ? '' : 's') + ' ready · ' + ui.fmtInt(u) + ' in use';
    }
    function tabCount(k) {
      const c = st.counts || {};
      if (k === 'requests') return pendingReqs().length;
      if (k === 'suggest') return st.alerts.length;
      if (k === 'unsecured') return num(c.unsecured);
      return null;
    }
    function drawSeg() {
      seg.replaceChildren(...TABS.filter(([k]) => {
        if (k === 'suggest' || k === 'unsecured') return tabCount(k) > 0 || st.tab === k;   // quiet: only when there is something
        return true;
      }).map(([k, label]) => {
        const n = tabCount(k);
        const b = h('button', { type: 'button', role: 'tab', class: st.tab === k ? 'is-active' : '', 'aria-selected': String(st.tab === k) }, h('span', { text: label }), n ? h('span', { class: 'cv-gm-segn cv-num' + (k === 'unsecured' ? ' is-warn' : ''), text: String(n) }) : null);
        b.addEventListener('click', () => { if (st.tab === k) return; st.tab = k; st.rows = []; st.cursors = []; try { history.replaceState(null, '', '#/gmails' + (k === tabKeys[0] ? '' : '?tab=' + k)); } catch (e) { /* ignore */ } loadList(); });
        return b;
      }));
    }
    function drawPrimary() {
      let btn = null;
      if (admin && (st.tab === 'pool' || st.tab === 'teams')) btn = ui.button('Assign to team', { icon: 'users', kind: 'primary', onClick: () => assignDialog({ teams: st.teams, free: st.counts && st.counts.free, team: st.team }, ctx.changed) });
      if (!admin) btn = ui.button('Request Gmails', { icon: 'plus', kind: 'primary', onClick: () => requestDialog(ctx.changed) });
      primaryHost.replaceChildren(...(btn ? [btn] : []));
    }
    function drawBanner() {
      if (admin) { banner.hidden = true; return; }
      const p = pendingReqs()[0];
      const last = st.requests.find(r => r.status !== 'pending' && r.status !== 'cancelled' && r.decided_at && Date.now() - Date.parse(r.decided_at) < 3 * 86400000);
      if (!p && !last) { banner.hidden = true; banner.replaceChildren(); return; }
      banner.hidden = false;
      if (p) {
        const cancel = h('button', { type: 'button', class: 'cv-link cv-gm-banner-act', text: 'Cancel' });
        cancel.addEventListener('click', async () => {
          if (!(await ui.confirm({ title: 'Cancel this request?', message: 'Your request for ' + p.count + ' Gmails will be withdrawn.', confirmLabel: 'Cancel request', cancelLabel: 'Keep it' }))) return;
          try { await api.post('/api/gmail-requests/' + enc(p.id) + '/cancel'); ui.toast('Request cancelled', 'success'); refreshAll(); } catch (e) { ui.toast(e.message, 'error'); }
        });
        banner.className = 'cv-gm-banner';
        banner.replaceChildren(h('span', { class: 'cv-gm-banner-dot' }), h('span', { text: 'Request for ' + p.count + ' · pending' + (p.created_at ? ' · ' + ui.timeAgo(p.created_at) : '') }), h('span', { class: 'cv-spacer' }), cancel);
      } else {
        const txt = last.status === 'rejected' ? 'Request for ' + last.count + ' was declined' + (last.reject_reason ? ': ' + last.reject_reason : '') : 'Request for ' + last.count + ' approved · ' + num(last.assigned) + ' added to Ready';
        banner.className = 'cv-gm-banner is-' + (last.status === 'rejected' ? 'no' : 'ok');
        banner.replaceChildren(h('span', { class: 'cv-gm-banner-dot' }), h('span', { text: txt }));
      }
    }
    function filterPanel() {
      const sel = (label, opts, val, on) => {
        const s = h('select', { class: 'cv-select' }, opts.map(([v, l]) => h('option', { value: v, text: l })));
        s.value = val;
        s.addEventListener('change', () => { on(s.value); drawFilterN(); loadList(); });
        return h('label', { class: 'cv-field' }, h('span', { class: 'cv-label', text: label }), s);
      };
      const batches = Array.from(new Set(st.batches.concat(st.rows.map(g => g.batch)).filter(Boolean))).sort();
      const reset = h('button', { type: 'button', class: 'cv-link cv-gm-filter-reset', text: 'Reset filters' });
      reset.addEventListener('click', () => { closeMenu(); st.team = ''; st.batch = ''; drawFilterN(); loadList(); });
      return h('div', { class: 'cv-menu cv-gm-menu cv-gm-filter', role: 'dialog', 'aria-label': 'Filter Gmails' },
        sel('Team', [['', 'All teams']].concat(st.teams.map(t => [t.id, ui.teamLabel(t.name)])), st.team, v => { st.team = v; }),
        sel('Batch', [['', 'All batches']].concat(batches.map(b => [b, b])), st.batch, v => { st.batch = v; }),
        h('div', { class: 'cv-gm-filter-foot' }, reset));
    }
    function drawFilterN() {
      if (!filterBtn) return;
      const n = (st.team ? 1 : 0) + (st.batch ? 1 : 0);
      filterN.hidden = !n; filterN.textContent = String(n); filterBtn.classList.toggle('is-on', n > 0);
    }

    /** Sticky notes: kept · in use · to drop (drop suggestions when we have them, else wasted). */
    let notesKey = '';
    function drawHeroNotes() {
      const c = st.counts;
      if (!c) { if (notesKey) { notesKey = ''; heroEl.setArt(null); } return; }
      const drop = st.alertsLoaded ? st.alerts.filter(a => a.kind === 'gmail_drop_suggest').length : num(c.wasted);
      const vals = [['kept', num(c.kept), 'is-yellow'], ['in use', num(c.in_use), 'is-peach'], ['to drop', drop, 'is-mint']];
      const key = vals.map(v => v[1]).join('|');
      if (key === notesKey) return;
      notesKey = key;
      heroEl.setArt(h('div', { class: 'cv-bn-notes', role: 'img', 'aria-label': vals.map(v => ui.fmtInt(v[1]) + ' ' + v[0]).join(', ') },
        ...vals.map(([k, n, cls]) => h('div', { class: 'cv-bn-note ' + cls, 'aria-hidden': 'true' },
          h('span', { class: 'cv-bn-note-k', text: k }),
          h('span', { class: 'cv-bn-note-n cv-num', text: n > 9999 ? ui.fmtNum(n) : ui.fmtInt(n) })))));
    }

    /* ----- draw ----- */
    function draw() {
      if (!alive) return;
      lead.textContent = leadText();
      drawHeroNotes();
      drawSeg(); drawPrimary(); drawBanner(); drawFilterN();
      const listTab = !!tabDef()[2];
      searchBox.hidden = !listTab; if (filterBtn) filterBtn.hidden = !listTab;
      moreWrap.replaceChildren();
      if (st.tab === 'requests') { body.replaceChildren(requestsView()); drawBulk(); return; }
      if (st.tab === 'suggest') { body.replaceChildren(suggestView()); drawBulk(); return; }
      if (st.loading && !st.rows.length) { body.replaceChildren(h('div', { class: 'cv-gm-list', 'aria-busy': 'true' }, ui.skeleton('list', 8))); drawBulk(); return; }
      if (st.error) { body.replaceChildren(h('div', { class: 'cv-gm-list cv-gm-list-empty' }, ui.errorState(st.error, loadList))); drawBulk(); return; }
      if (!st.rows.length) { body.replaceChildren(h('div', { class: 'cv-gm-list cv-gm-list-empty' }, emptyView())); drawBulk(); return; }
      const canSel = admin || canEdit;   // team keys with edit can bulk Waste / Keep / Give back
      const lst = h('div', { class: 'cv-gm-list' + (canSel ? ' can-sel' : '') + (st.selected.size ? ' has-sel' : '') + (admin ? '' : ' is-team'), role: 'list', 'aria-label': 'Gmails' });
      st.rows.forEach(g => lst.appendChild(row(g, canSel)));
      if (canSel) {
        const all = h('input', { type: 'checkbox', class: 'cv-gm-allcb', 'aria-label': 'Select all' });
        all.checked = st.rows.length > 0 && st.rows.every(g => st.selected.has(g.id));
        all.addEventListener('change', () => { st.rows.forEach(g => all.checked ? st.selected.add(g.id) : st.selected.delete(g.id)); syncSel(); });
        lst.prepend(h('label', { class: 'cv-gm-selall' }, all, h('span', { text: 'Select all ' + st.rows.length })));
      }
      // Wasted tab: one quiet toggle to see only the Gmails that rested long enough to retry.
      const nRetry = num(st.counts && st.counts.retry);
      const retryBar = st.tab === 'wasted' && !st.q && (nRetry > 0 || st.retry)
        ? h('div', { class: 'cv-gm-retrybar' },
          h('button', { type: 'button', class: 'cv-gm-retrytoggle' + (st.retry ? ' is-on' : ''), text: st.retry ? 'Showing ' + nRetry + ' ready to retry · show all' : nRetry + ' rested ' + retryDays() + '+ days · ready to retry ›',
            onClick: () => { st.retry = !st.retry; loadList(); } }))
        : null;
      body.replaceChildren(...[retryBar, lst].filter(Boolean));
      if (st.cursors.some(Boolean)) {
        const total = st.counts ? (tabDef()[2] || []).reduce((s, q) => s + (q.secured ? num(st.counts.unsecured) : num(st.counts[q.status])), 0) : 0;
        const b = ui.button('Show more', { kind: 'ghost', icon: 'chevronDown' });
        b.addEventListener('click', () => loadMore(b));
        moreWrap.replaceChildren(h('span', { class: 'cv-gm-showmore-info', text: 'Showing ' + st.rows.length + (total > st.rows.length && !st.q && !st.team && !st.batch ? ' of ' + ui.fmtInt(total) : '') }), b);
      }
      drawBulk();
    }
    function emptyView() {
      if (st.q || st.team || st.batch) return ui.empty({ icon: 'search', title: 'Nothing matches', text: 'Try another search or clear the filters.', compact: true, action: { label: 'Clear', icon: 'x', onClick: () => { st.q = ''; st.team = ''; st.batch = ''; search.value = ''; loadList(); } } });
      const E = {
        pool: ['The pool is empty', 'Import a list of Gmails. They wait here until you give them to a team.', { label: 'Import Gmails', icon: 'upload', href: '#/gmails/import' }],
        teams: ['No Gmails with teams', 'Assign free Gmails to a team, or approve a request.', null],
        ready: ['No Gmails ready', 'Ask your admin for more. They show up here when approved.', { label: 'Request Gmails', icon: 'plus', onClick: () => requestDialog(ctx.changed) }],
        inuse: ['Nothing in use yet', 'Open a Ready Gmail and choose "Used for channel…" once you make a channel on it.', null],
        unsecured: ['All secured', 'Every Gmail has a new password, 2FA and backup codes.', null],
        kept: ['No kept Gmails yet', 'Gmails whose channels get views end up here.', null],
        wasted: ['Nothing wasted', 'Dead or disabled Gmails land here with a reason.', null],
      }[st.tab] || ['Nothing here', '', null];
      return ui.empty({ icon: st.tab === 'unsecured' ? 'shieldCheck' : 'mail', title: E[0], text: E[1], compact: true, action: E[2] });
    }

    function qa(ic, label, fn) {
      const b = h('button', { type: 'button', class: 'cv-gm-qa', title: label, 'aria-label': label, html: ui.icon(ic) });
      b.addEventListener('click', e => { e.stopPropagation(); fn(b); });
      return b;
    }
    function row(g, canSel) {
      const s = STATUS[g.status] || [g.status, 'none'];
      const cb = canSel ? h('input', { type: 'checkbox', class: 'cv-gm-cb', 'aria-label': 'Select ' + g.email }) : null;
      if (cb) {
        cb.checked = st.selected.has(g.id);
        cb.addEventListener('click', e => e.stopPropagation());
        cb.addEventListener('change', () => { if (cb.checked) st.selected.add(g.id); else st.selected.delete(g.id); syncSel(); });
      }
      const lead0 = h('span', { class: 'cv-gm-lead0' }, h('span', { class: 'cv-gm-sdot is-' + s[1], role: 'img', title: s[0], 'aria-label': 'Status: ' + s[0] }), cb);
      let sub = '';
      if (g.status === 'wasted') sub = g.waste_reason || '';
      else if (g.status === 'kept') sub = g.channel_title || g.good_reason || '';
      else if (g.status === 'in_use') sub = g.channel_title || 'No channel linked';
      else if (g.status === 'free' || g.status === 'retired') sub = g.batch || '';
      else sub = g.batch || '';
      if (st.q && admin && g.team_name) sub = shortTeam(g.team_name) + (sub ? ' · ' + sub : '');
      if (isRested(g)) sub = 'Rested ' + Math.floor((Date.now() - Date.parse(g.decided_at)) / 86400000) + ' days · ready to retry' + (sub ? ' · ' + sub : '');
      // Search spans all tabs: a coloured status label on every result (Wasted, In use, Kept, Pool…).
      const stChip = st.q ? h('span', { class: 'cv-gm-stchip is-' + g.status, text: s[0] }) : null;
      const name = h('div', { class: 'cv-gm-name' }, h('span', { class: 'cv-gm-email', text: g.email }), stChip, sub ? h('span', { class: 'cv-gm-sub', text: sub }) : null);
      let mid;
      if (admin) mid = g.team_id ? h('span', { class: 'cv-gm-team', html: ui.teamDot(teamColor(g.team_id, g.team_name)) + '<span>' + ui.esc(shortTeam(g.team_name || 'Team')) + '</span>' }) : h('span', { class: 'cv-gm-team is-none', text: g.status === 'free' ? '' : '—' });
      else mid = null;   // team keys: no team column (rows use the room for the email)
      const when = g.decided_at || g.used_at || g.assigned_at || g.created_at;
      const facts = h('span', { class: 'cv-gm-facts' },
        g.rank ? h('span', { class: 'cv-gm-rank cv-num', title: 'Channel rank' + (g.rankScore != null ? ' · score ' + g.rankScore : ''), text: '#' + g.rank }) : null,
        secBadge(g),
        isRested(g) ? h('button', { type: 'button', class: 'cv-gm-retry', title: 'Rested ' + retryDays() + '+ days. Give it another try.', text: 'Retry', onClick: e => { e.stopPropagation(); run(e.currentTarget, () => retryGmail(g)); } }) : null,
        h('span', { class: 'cv-gm-age', title: ui.fmtDateTime ? ui.fmtDateTime(when) : '', text: when ? ui.timeAgo(when) : '' }));
      const acts = h('span', { class: 'cv-gm-acts' },
        qa('mail', 'Copy email', b => run(b, () => copyEmail(g))),
        CV.can('reveal') && g.status !== 'retired' ? qa('key', 'Copy password', b => run(b, () => copyPassword(g))) : null,
        CV.can('copy2fa') && g.has_2fa && g.status !== 'retired' ? qa('shield', 'Copy 2FA code', b => run(b, () => copy2fa(g))) : null,
        admin && g.status === 'wasted' ? qa('refresh', 'Restore to pool', b => run(b, async () => { await setStatus(g, 'free'); ui.toast(g.email + ' restored to the pool', 'success'); refreshAll(); })) : null,
        actionItems(g, ctx).length ? qa('more', 'More', b => popMenu(b, actionItems(g, ctx))) : null);
      const r = h('div', { class: 'cv-gm-row' + (st.selected.has(g.id) ? ' is-selected' : ''), role: 'listitem', 'data-id': g.id, tabindex: '0' }, lead0, name, mid, h('span', { class: 'cv-gm-trail' }, facts, acts));
      r.addEventListener('click', e => { if (e.target.closest('a,button,input')) return; openDrawer(g.id, ctx); });
      r.addEventListener('keydown', e => { if (e.key === 'Enter' && e.target === r) openDrawer(g.id, ctx); });
      return r;
    }
    function syncSel() {
      const lst = body.querySelector('.cv-gm-list'); if (lst) lst.classList.toggle('has-sel', st.selected.size > 0);
      body.querySelectorAll('[data-id]').forEach(r => { const on = st.selected.has(r.getAttribute('data-id')); r.classList.toggle('is-selected', on); const c = r.querySelector('.cv-gm-cb'); if (c) c.checked = on; });
      const ac = body.querySelector('.cv-gm-allcb'); if (ac) ac.checked = st.rows.length > 0 && st.rows.every(g => st.selected.has(g.id));
      drawBulk();
    }
    function drawBulk() {
      const ids = Array.from(st.selected);
      if (!ids.length || !(admin || canEdit)) { bulkBar.hidden = true; bulkBar.replaceChildren(); return; }
      bulkBar.hidden = false;
      const doBulk = async (btn, action, q, extra) => {
        if (q && !(await ui.confirm(q))) return;
        await run(btn, async () => {
          const r = await api.post('/api/gmails/bulk', Object.assign({ ids, action }, extra || {}));
          const n = r && r.updated != null ? num(r.updated) : ids.length, sk = r && r.skipped ? num(r.skipped) : 0;
          ui.toast(n + ' Gmail' + (n === 1 ? '' : 's') + ' updated' + (sk ? ' · ' + sk + ' skipped' : ''), sk && !n ? 'warn' : 'success');
          st.selected.clear(); refreshAll();
        });
      };
      const moveBtn = ui.button(st.tab === 'pool' ? 'Assign' : 'Move', { icon: 'users', kind: 'ghost', size: 'sm', onClick: () => assignDialog({ ids, teams: st.teams }, () => { st.selected.clear(); refreshAll(); }) });
      const wasteBtn = st.tab !== 'wasted' ? ui.button('Waste', { icon: 'x', kind: 'ghost', size: 'sm' }) : null;
      // Warn before wasting Gmails that still run a channel.
      const linkedN = st.rows.filter(g => st.selected.has(g.id) && g.channel_id).length;
      const wasteQ = linkedN ? { title: 'Waste ' + ids.length + ' Gmail' + (ids.length === 1 ? '' : 's') + '?', message: linkedN + ' of them still run a channel. Waste only if that channel is dead.', confirmLabel: 'Waste', danger: true } : null;
      if (wasteBtn) wasteBtn.addEventListener('click', () => popMenu(wasteBtn, [{ head: 'Waste ' + ids.length + ' · reason' }].concat(WASTE_CHIPS.map(r => ({ label: r, icon: 'x', onClick: () => doBulk(wasteBtn, 'waste', wasteQ, { reason: r }) })))));
      if (!admin) {
        const keepB = st.tab !== 'kept' && st.tab !== 'wasted' ? ui.button('Keep', { icon: 'star', kind: 'ghost', size: 'sm', onClick: e => doBulk(e.currentTarget, 'keep') }) : null;
        const backB = st.tab !== 'kept' && st.tab !== 'wasted' ? ui.button('Give back', { icon: 'chevronLeft', kind: 'ghost', size: 'sm', onClick: e => doBulk(e.currentTarget, 'unassign', { title: 'Give back to pool?', message: 'Unused Gmails go back to the admin pool. Gmails with a channel stay with you.', confirmLabel: 'Give back' }) }) : null;
        const clearT = h('button', { type: 'button', class: 'cv-icon-btn cv-gm-bulk-x', title: 'Clear selection', 'aria-label': 'Clear selection', html: ui.icon('x') });
        clearT.addEventListener('click', () => { st.selected.clear(); syncSel(); });
        bulkBar.replaceChildren(...[h('span', { class: 'cv-gm-bulk-count', text: ids.length + ' selected' }), h('span', { class: 'cv-gm-bulk-sep' }), wasteBtn, keepB, backB, clearT].filter(Boolean));
        return;
      }
      const moreB = ui.button('More', { icon: 'more', kind: 'ghost', size: 'sm' });
      moreB.addEventListener('click', () => popMenu(moreB, [
        st.tab !== 'pool' ? { label: 'Unassign (back to pool)', icon: 'refresh', onClick: () => doBulk(moreB, 'unassign', { title: 'Back to the pool?', message: ids.length + ' Gmails go back to the free pool.', confirmLabel: 'Unassign' }) } : null,
        st.tab !== 'kept' && st.tab !== 'pool' ? { label: 'Keep', icon: 'star', onClick: () => doBulk(moreB, 'keep') } : null,
        { label: 'Retire', icon: 'lock', onClick: () => doBulk(moreB, 'retire', { title: 'Retire ' + ids.length + ' Gmails?', message: 'They leave the pool for good and stay in history.', confirmLabel: 'Retire' }) },
        { label: 'Delete', icon: 'trash', danger: true, onClick: () => doBulk(moreB, 'delete', { title: 'Delete ' + ids.length + ' Gmails?', message: 'Their saved logins are removed. This cannot be undone.', confirmLabel: 'Delete', danger: true }) },
      ]));
      const clear = h('button', { type: 'button', class: 'cv-icon-btn cv-gm-bulk-x', title: 'Clear selection', 'aria-label': 'Clear selection', html: ui.icon('x') });
      clear.addEventListener('click', () => { st.selected.clear(); syncSel(); });
      const allOn = st.rows.every(g => st.selected.has(g.id));
      const selAll = allOn ? null : ui.button('Select all ' + st.rows.length, { kind: 'ghost', size: 'sm', onClick: () => { st.rows.forEach(g => st.selected.add(g.id)); syncSel(); } });
      bulkBar.replaceChildren(...[h('span', { class: 'cv-gm-bulk-count', text: ids.length + ' selected' }), selAll, h('span', { class: 'cv-gm-bulk-sep' }), moveBtn, wasteBtn, moreB, clear].filter(Boolean));
    }

    /* ----- requests (admin) ----- */
    function requestsView() {
      const pend = pendingReqs(), done = st.requests.filter(r => r.status !== 'pending').slice(0, 15);
      const wrap = h('div', { class: 'cv-gm-reqs' });
      const listP = h('div', { class: 'cv-gm-list', role: 'list', 'aria-label': 'Pending requests' });
      if (!pend.length) listP.appendChild(h('div', { class: 'cv-gm-list-empty' }, ui.empty({ icon: 'check', title: 'No pending requests', text: 'When a team asks for Gmails, it shows up here.', compact: true })));
      pend.forEach(r => {
        const approve = ui.button('Approve', { icon: 'check', size: 'sm', kind: 'outline' });
        const reject = ui.button('Reject', { size: 'sm', kind: 'ghost' });
        approve.addEventListener('click', () => approveDialog(r));
        reject.addEventListener('click', async () => {
          const reason = await ui.prompt({ title: 'Reject request', message: ui.teamLabel(r.team_name) + ' asked for ' + r.count + ' Gmails. Tell them why (optional).', label: 'Reason', placeholder: 'e.g. Use the ones you have first', confirmLabel: 'Reject' });
          if (reason === null && !(await ui.confirm({ title: 'Reject without a reason?', message: 'The team only sees that it was declined.', confirmLabel: 'Reject', danger: true }))) return;
          await run(reject, async () => { await api.post('/api/gmail-requests/' + enc(r.id) + '/reject', { reason: reason || '' }); ui.toast('Request rejected', 'success'); refreshAll(); });
        });
        listP.appendChild(h('div', { class: 'cv-gm-row cv-gm-req', role: 'listitem' },
          h('span', { class: 'cv-gm-lead0', html: ui.teamDot(teamColor(r.team_id, r.team_name)) }),
          h('div', { class: 'cv-gm-name' }, h('span', { class: 'cv-gm-email', text: ui.teamLabel(r.team_name) + ' · ' + r.count + ' Gmail' + (r.count === 1 ? '' : 's') }),
            h('span', { class: 'cv-gm-sub', text: [r.note, r.requested_by_name, ui.timeAgo(r.created_at)].filter(Boolean).join(' · ') })),
          h('span', { class: 'cv-gm-reqacts' }, reject, approve)));
      });
      wrap.appendChild(listP);
      if (done.length) {
        wrap.appendChild(h('div', { class: 'cv-gm-label cv-gm-earlier', text: 'Earlier' }));
        const listD = h('div', { class: 'cv-gm-list', role: 'list', 'aria-label': 'Earlier requests' });
        done.forEach(r => {
          const what = r.status === 'approved' ? 'Approved · ' + num(r.assigned) + ' given' : r.status === 'partial' ? 'Partly · ' + num(r.assigned) + ' of ' + r.count : r.status === 'rejected' ? 'Rejected' + (r.reject_reason ? ' · ' + r.reject_reason : '') : 'Cancelled';
          listD.appendChild(h('div', { class: 'cv-gm-row cv-gm-req is-done', role: 'listitem' },
            h('span', { class: 'cv-gm-lead0', html: ui.teamDot(teamColor(r.team_id, r.team_name)) }),
            h('div', { class: 'cv-gm-name' }, h('span', { class: 'cv-gm-email', text: ui.teamLabel(r.team_name) + ' · ' + r.count }), h('span', { class: 'cv-gm-sub', text: what })),
            h('span', { class: 'cv-gm-age', text: ui.timeAgo(r.decided_at || r.created_at) })));
        });
        wrap.appendChild(listD);
      }
      return wrap;
    }
    function approveDialog(r) {
      const free = st.counts ? num(st.counts.free) : null;
      const count = h('input', { class: 'cv-input cv-num', type: 'number', min: '1', max: '50', value: String(Math.min(50, num(r.count) || 1)), inputmode: 'numeric', 'aria-label': 'How many to give' });
      const m = ui.modal({
        title: 'Approve request', size: 'sm',
        body: h('div', { class: 'cv-stack cv-gm-dlg' },
          h('p', { class: 'cv-gm-dlg-lead', text: ui.teamLabel(r.team_name) + ' asked for ' + r.count + (r.note ? ' · "' + r.note + '"' : '') + '.' }),
          h('label', { class: 'cv-field' }, h('span', { class: 'cv-label', text: 'Give' }), count,
            h('span', { class: 'cv-hint', text: free != null ? ui.fmtInt(free) + ' free in the pool' + (free < r.count ? ' · they get what is left' : '') + ' · oldest go first' : 'Oldest free Gmails go first' }))),
        actions: [{ label: 'Cancel', kind: 'ghost' }, { label: 'Approve', kind: 'primary', onClick: async () => {
          const n = Math.round(Number(count.value));
          if (!(n >= 1 && n <= 50)) { count.classList.add('is-invalid'); return false; }
          const out = await api.post('/api/gmail-requests/' + enc(r.id) + '/approve', { count: n });
          const got = Array.isArray(out && out.assigned) ? out.assigned.length : out && out.assigned != null ? num(out.assigned) : n;
          ui.toast(got + ' Gmail' + (got === 1 ? '' : 's') + ' given to ' + ui.teamLabel(r.team_name) + (got < n ? ' · pool ran short' : ''), got < n ? 'warn' : 'success');
          refreshAll();
        } }],
      });
      m.el.classList.add('cv-gm-modal');
    }

    /* ----- suggestions (drop / keep) ----- */
    function suggestView() {
      const items = st.alerts.slice().sort((a, b) => (a.kind === b.kind ? 0 : a.kind === 'gmail_drop_suggest' ? -1 : 1) || String(b.created_at).localeCompare(String(a.created_at)));
      if (!items.length) return h('div', { class: 'cv-gm-list cv-gm-list-empty' }, ui.empty({ icon: 'check', title: 'No suggestions', text: 'When a channel stays quiet after ' + 10 + ' videos (or takes off), it shows up here.', compact: true }));
      const lst = h('div', { class: 'cv-gm-list', role: 'list', 'aria-label': 'Suggestions' });
      items.forEach(a => {
        const drop = a.kind === 'gmail_drop_suggest';
        const gid = a.gmail_id || (a.data && a.data.gmail_id) || null;
        const handle = () => api.post('/api/alerts/' + enc(a.id) + '/handle').catch(() => null);
        const done = msg => { ui.toast(msg, 'success'); st.alerts = st.alerts.filter(x => x.id !== a.id); refreshAll(); };
        const dropBtn = ui.button(drop ? 'Drop' : 'Drop', { size: 'sm', kind: drop ? 'outline' : 'ghost' });
        const keepBtn = ui.button('Keep', { size: 'sm', kind: drop ? 'ghost' : 'outline' });
        const tryBtn = h('button', { type: 'button', class: 'cv-link cv-gm-try', text: 'Keep trying' });
        const editable = admin || canEdit;
        dropBtn.disabled = keepBtn.disabled = tryBtn.disabled = !editable;
        dropBtn.addEventListener('click', () => run(dropBtn, async () => {
          if (gid) { await api.post(G(gid) + '/status', { status: 'wasted', reason: 'No views (auto rule)' }); await handle(); done('Gmail dropped · moved to Wasted'); }
          else {
            if (!(await ui.confirm({ title: 'Drop this channel?', message: (a.channel_title || 'This channel') + ' has no Gmail in the pool. It will be marked Paused.', confirmLabel: 'Mark paused' }))) return;
            await api.patch('/api/channels/' + enc(a.channel_id), { status: 'paused' }); await handle(); done('Channel marked paused');
          }
        }));
        keepBtn.addEventListener('click', () => run(keepBtn, async () => {
          if (gid) await api.post(G(gid) + '/status', { status: 'kept', reason: 'Getting views (auto rule)' });
          await handle(); done(gid ? 'Gmail kept' : 'Channel kept');
        }));
        tryBtn.addEventListener('click', () => run(tryBtn, async () => { await handle(); done('OK · we will check again after the next refresh'); }));
        const title = a.gmail_email || a.channel_title || 'Channel';
        const r = h('div', { class: 'cv-gm-row cv-gm-sug' + (drop ? ' is-drop' : ' is-keep'), role: 'listitem' },
          h('span', { class: 'cv-gm-lead0' }, h('span', { class: 'cv-gm-sdot is-' + (drop ? 'warn' : 'success') })),
          h('div', { class: 'cv-gm-name' },
            h('span', { class: 'cv-gm-email', text: title }),
            h('span', { class: 'cv-gm-sub', text: (a.gmail_email && a.channel_title ? a.channel_title + ' · ' : '') + (a.message || (drop ? 'Few views — drop?' : 'Getting views — keep?')) })),
          h('span', { class: 'cv-gm-sugacts' }, tryBtn, keepBtn, dropBtn));
        if (gid) r.addEventListener('click', e => { if (e.target.closest('a,button')) return; openDrawer(gid, ctx); });
        lst.appendChild(r);
      });
      return lst;
    }

    /* ----- export ----- */
    function exportCsv() {
      const rows = st.rows;
      if (!rows.length) { ui.toast('Nothing to export in this list', 'warn'); return; }
      const cols = [['email', 'Email'], ['status', 'Status'], ['team_name', 'Team'], ['batch', 'Batch'], ['channel_title', 'Channel'], ['secured', 'Secured'], ['has_2fa', '2FA'], ['backup_left', 'Backup codes left'], ['waste_reason', 'Waste reason'], ['good_reason', 'Keep reason'], ['assigned_at', 'Assigned'], ['created_at', 'Added']];
      const cell = ui.csvCell;   // 2026-12-09: defuses spreadsheet formulas
      const csv = [cols.map(c => c[1]).join(',')].concat(rows.map(g => cols.map(([k]) => cell(k === 'status' ? statusLabel(g.status) : (k === 'has_2fa' || k === 'secured') ? (g[k] ? 'yes' : 'no') : g[k])).join(','))).join('\r\n');
      const a = h('a', { href: URL.createObjectURL(new Blob(['﻿' + csv], { type: 'text/csv;charset=utf-8' })), download: 'gmails-' + st.tab + '-' + new Date().toISOString().slice(0, 10) + '.csv' });
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 2000);
      ui.toast('Exported ' + rows.length + ' Gmail' + (rows.length === 1 ? '' : 's') + ' (no passwords)', 'success');
    }

    /* ----- first load ----- */
    draw();
    try { await loadMeta(); } catch (e) { /* meta is optional */ }
    if (!alive) return;
    await loadList();
    if (params && params.id && alive) openDrawer(params.id, ctx);
  }

  CV.pages['gmails'] = { title: 'Gmails', render };
  CV.gmails = { openDrawer, parseCodes, secBadge };
})();
