/* People & keys (#/keys). Admin only. One calm list of access keys + modals.
   GET  /api/keys -> {keys:[{id, name, role, team_id, team_name, key_last4, perms, created_at, expires_at, revoked_at, last_used_at, last_used_city, status}]}
   GET  /api/teams (team select + colours)
   POST /api/keys {name, role, team_id, perms, expiresDays} -> {key: <raw, shown once>, row}
   POST /api/keys/:id/revoke
   Optional query: #/keys?team=<id> opens the "New key" modal with that team picked.
   The raw key lives only inside the "Key ready" modal and is wiped when it closes. */
(function () {
  'use strict';
  const CV = window.CV = window.CV || {};
  CV.pages = CV.pages || {};

  function css() {
    if (document.querySelector('link[data-cv-css="keys"]')) return;
    const l = document.createElement('link');
    l.rel = 'stylesheet'; l.href = 'css/pages/keys.css'; l.setAttribute('data-cv-css', 'keys');
    document.head.appendChild(l);
  }

  const PERMS = [
    { k: 'reveal', icon: 'eye', label: 'Can reveal passwords', help: 'Passwords, recovery info and backup codes.' },
    { k: 'copy2fa', icon: 'copy', label: 'Can copy 2FA', help: 'Copy live 2FA codes from the vault.' },
    { k: 'add', icon: 'plus', label: 'Can add channels', help: 'Add new channels to this team.' },
    { k: 'edit', icon: 'edit', label: 'Can edit channels', help: 'Notes, status, logins and backup codes.' },
    { k: 'delete', icon: 'trash', label: 'Can delete channels', help: 'Remove channels from the vault.' },
  ];
  const DEFAULT_PERMS = { reveal: false, copy2fa: true, add: false, edit: false, delete: false };
  const ALL_PERMS = { reveal: true, copy2fa: true, add: true, edit: true, delete: true };
  const EXPIRY = [{ v: '', label: 'Never' }, { v: '7', label: '7 days' }, { v: '30', label: '30 days' }, { v: '90', label: '90 days' }];

  const statusOf = k => k.status || (k.revoked_at ? 'revoked' : (k.expires_at && Date.parse(k.expires_at) < Date.now() ? 'expired' : 'active'));
  const isToday = d => { const t = Date.parse(d); if (!isFinite(t)) return false; const a = new Date(t), b = new Date(); return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate(); };
  const preview = k => (k.role === 'admin' ? 'cv_ad_' : 'cv_tm_') + '••••' + (k.key_last4 || '????');

  /** Plain clipboard copy (no auto-clear for keys). */
  async function plainCopy(text, fallbackNode) {
    try { if (navigator.clipboard && window.isSecureContext) { await navigator.clipboard.writeText(text); return true; } } catch (e) { /* fall through */ }
    try {
      const ta = document.createElement('textarea');
      ta.value = text; ta.setAttribute('readonly', ''); ta.style.position = 'fixed'; ta.style.opacity = '0';
      (fallbackNode || document.body).appendChild(ta); ta.select();
      const ok = document.execCommand('copy'); ta.value = ''; ta.remove(); return ok;
    } catch (e) { return false; }
  }

  async function render(el, params) {
    css();
    const ui = CV.ui, h = ui.h;
    if (CV.isAdmin && !CV.isAdmin()) {
      el.appendChild(h('div', { class: 'cv-card' }, ui.empty({ icon: 'lock', title: 'Admins only', text: 'Your key can only see your team\'s channels.', action: { label: 'Back to overview', href: '#/overview', icon: 'home' } })));
      return;
    }
    let alive = true;
    if (CV.onLeave) CV.onLeave(() => { alive = false; });
    const query = (params && params.query) || {};
    const myId = CV.session && CV.session.key && CV.session.key.id;
    const st = { keys: [], teams: [], teamsError: null, filter: 'active' };

    const newBtn = ui.button('New key', { kind: 'primary', icon: 'plus', onClick: () => openNew() });
    const seg = h('div', { class: 'cv-seg cv-ky-seg', role: 'tablist', 'aria-label': 'Filter keys' });
    // The banner now carries "Give a key. Take it back." so the Keys lead keeps only the numbers.
    const subEl = h('p', { class: 'cv-lead cv-ky-lead', text: 'Loading keys…' });
    const keyTxt = h('span', { class: 'cv-bn-keytxt', text: 'cv_tm_••••7Q2' });
    const heroEl = ui.banner({ tone: 'dusk', italic: 'Give a key.', sub: 'Take it back.', bold: 'back',
      art: h('div', { class: 'cv-bn-keytag', 'aria-hidden': 'true' }, h('span', { class: 'cv-bn-keyring' }), keyTxt) });
    const header = subEl;
    const tools = h('div', { class: 'cv-ky-tools' }, seg, h('span', { class: 'cv-spacer' }), newBtn);
    const listHost = h('div', { class: 'cv-ky-listhost' });
    const foot = h('p', { class: 'cv-ky-foot', html: ui.icon('lock', { size: 13 }) + '<span>A key is shown once. We keep only a hash and its last 4 letters.</span>' });
    el.append(heroEl, h('div', { class: 'cv-ky-view' }, header, tools, listHost, foot));

    /* ---------------- data ---------------- */
    async function load() {
      seg.replaceChildren();
      listHost.replaceChildren(h('div', { class: 'cv-card', 'aria-busy': 'true', 'aria-label': 'Loading' }, ui.skeleton('list', 6)));
      let keysR, teamsR;
      try {
        [keysR, teamsR] = await Promise.all([CV.api.get('/api/keys'), CV.api.get('/api/teams').catch(e => ({ __error: e }))]);
      } catch (e) {
        if (!alive || e.status === 401) return;
        listHost.replaceChildren(h('div', { class: 'cv-card' }, ui.errorState(e, load)));
        return;
      }
      if (!alive) return;
      st.keys = CV.api.list(keysR, 'keys');
      st.teamsError = teamsR && teamsR.__error ? teamsR.__error : null;
      st.teams = st.teamsError ? [] : CV.api.list(teamsR, 'teams').slice().sort((a, b) => String(a.name).localeCompare(String(b.name)));
      drawAll();
      if (query.team && !load.opened) { load.opened = true; openNew(); }
    }
    const teamById = id => st.teams.find(t => String(t.id) === String(id));
    function drawAll() { drawSummary(); drawSeg(); drawList(); }

    /* ---------------- summary line + filter ---------------- */
    function drawSummary() {
      const own = st.keys;
      const active = own.filter(k => statusOf(k) === 'active').length;
      const dead = own.length - active;
      const today = own.filter(k => isToday(k.last_used_at)).length;
      if (subEl) subEl.textContent = own.length ? [active + ' active', dead ? dead + ' revoked' : null, today ? today + ' used today' : null].filter(Boolean).join(' · ') + '.' : 'No keys yet.';
      // Banner key tag: last 4 of the newest active team key
      const newest = own.filter(k => statusOf(k) === 'active' && k.role !== 'admin' && k.key_last4)
        .sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')))[0];
      keyTxt.textContent = 'cv_tm_••••' + (newest ? newest.key_last4 : '7Q2');
    }
    function drawSeg() {
      seg.replaceChildren(...[['active', 'Active'], ['revoked', 'Revoked'], ['all', 'All']].map(([k, label]) => {
        const b = h('button', { type: 'button', role: 'tab', class: st.filter === k ? 'is-active' : '', 'aria-selected': String(st.filter === k), title: k === 'revoked' ? 'Revoked or expired keys' : null, text: label });
        b.addEventListener('click', () => { if (st.filter === k) return; st.filter = k; drawSeg(); drawList(); });
        return b;
      }));
    }

    /* ---------------- list ---------------- */
    function drawList() {
      const rows = st.keys.filter(k => {
        const s = statusOf(k);
        if (st.filter === 'active' && s !== 'active') return false;
        if (st.filter === 'revoked' && s === 'active') return false;
        return true;
      }).sort((a, b) => (statusOf(a) === 'active' ? 0 : 1) - (statusOf(b) === 'active' ? 0 : 1) || (a.role === 'admin' ? 0 : 1) - (b.role === 'admin' ? 0 : 1) || String(b.created_at || '').localeCompare(String(a.created_at || '')));
      if (!rows.length) {
        listHost.replaceChildren(h('div', { class: 'cv-card' }, !st.keys.length
          ? ui.empty({ icon: 'key', title: 'No keys yet', text: 'Make the first key. It is shown once — then only its last 4 letters.', action: { label: 'New key', icon: 'plus', onClick: () => openNew() } })
          : ui.empty({ icon: 'key', compact: true, title: st.filter === 'active' ? 'No active keys' : 'No revoked or expired keys' })));
        return;
      }
      const list = h('div', { class: 'cv-card cv-ky-list' });
      rows.forEach(k => list.appendChild(keyRow(k)));
      listHost.replaceChildren(list);
    }

    function keyRow(k) {
      const s = statusOf(k);
      const live = s === 'active';
      const team = k.team_id ? teamById(k.team_id) : null;
      const own = myId && k.id === myId;
      const teamName = k.role === 'admin' ? 'All teams' : (k.team_name || (team && team.name) || '');
      const teamNode = team && k.role !== 'admin'
        ? h('a', { class: 'cv-ky-team', href: '#/teams/' + encodeURIComponent(team.id), html: ui.teamDot(team.color) + ui.esc(ui.teamLabel(team.name)) })
        : h('span', { class: 'cv-ky-team', text: k.role === 'admin' || !teamName ? (teamName || 'No team') : ui.teamLabel(teamName) });
      let used = k.last_used_at ? ui.timeAgo(k.last_used_at) + (k.last_used_city ? ' · ' + k.last_used_city : '') : 'Never used';
      if (!live) used = (s === 'expired' ? 'Expired ' + (k.expires_at ? ui.timeAgo(k.expires_at) : '') : 'Revoked ' + (k.revoked_at ? ui.timeAgo(k.revoked_at) : '')).trim();
      let action = null, edit = null;
      const seen = ui.button('', { icon: 'eye', kind: 'ghost', size: 'sm', cls: 'cv-ky-edit', title: 'What did they open?' });
      seen.addEventListener('click', () => openExposure(k.id, k.name || 'This key'));
      if (live) {
        edit = ui.button('Edit', { kind: 'ghost', size: 'sm', cls: 'cv-ky-edit', title: 'Change name, ' + (k.role === 'admin' ? '' : 'team, permissions, ') + 'expiry' });
        edit.addEventListener('click', () => openNew(k));
      }
      if (own) action = h('span', { class: 'cv-ky-me', html: ui.icon('check', { size: 13 }) + 'This device' });
      else if (live) {
        action = ui.button('Revoke', { kind: 'danger', size: 'sm', cls: 'cv-ky-revoke', title: 'Stop this key now' });
        action.addEventListener('click', () => revoke(k, action));
      }
      const expires = live && k.expires_at ? 'Expires ' + ui.fmtDate(k.expires_at) : (live ? 'Never expires' : '');
      return h('div', { class: 'cv-ky-row' + (live ? '' : ' is-dead') + (own ? ' is-me' : ''), title: preview(k) + (expires ? ' · ' + expires : '') },
        h('span', { class: 'cv-ky-icon', html: ui.icon(k.role === 'admin' ? 'shieldCheck' : 'key', { size: 13 }) }),
        h('span', { class: 'cv-ky-name cv-ellipsis', text: k.name || 'Unnamed key' }),
        h('span', { class: 'cv-role-chip' + (k.role === 'admin' ? '' : ' is-team'), text: k.role === 'admin' ? 'Admin' : 'Team' }),
        h('span', { class: 'cv-ky-sub' }, teamNode),
        h('span', { class: 'cv-ky-end' }, h('span', { class: 'cv-ky-used', text: used }), seen, edit, action));
    }

    async function revoke(k, btn) {
      const ok = await confirmWithExposure({ title: 'Revoke “' + (k.name || 'key') + '”?', message: 'Whoever holds this key is signed out within seconds and cannot get back in with it. This cannot be undone — you can make a new key any time.', confirmLabel: 'Revoke key' }, k.id, k.name || 'This key');
      if (!ok) return;
      try {
        const r = await ui.busy(btn, () => CV.api.post('/api/keys/' + encodeURIComponent(k.id) + '/revoke'));
        const upd = r && (r.row || r.key || r);
        if (upd && typeof upd === 'object' && upd.id === k.id) Object.assign(k, upd);
        k.revoked_at = k.revoked_at || new Date().toISOString(); k.status = 'revoked';
        ui.toast('“' + (k.name || 'Key') + '” revoked — it stops working now', 'success');
        if (alive) drawAll();
      } catch (e) { if (!ownerRefusal(e)) ui.toast(e.message || 'Could not revoke the key', 'error'); }
    }
    /** The owner's key (lib/routes/): 409 owner_must_transfer = you own the workspace and would
        leave it without an owner; 403 owner_only = somebody else's owner key. -> true when it was shown. */
    const OWNER_TEXT = {
      owner_must_transfer: 'You own this workspace, so your key cannot be revoked or given an end date. First hand the workspace to another admin: Settings > Team invites > Make owner.',
      owner_only: 'This is the key of the workspace owner. Only the owner of the workspace can change or revoke it.',
    };
    function ownerRefusal(e) {
      const text = e && OWNER_TEXT[e.code];
      if (!text) return false;
      ui.toast(text, e.code === 'owner_must_transfer'
        ? { type: 'warn', timeout: 9000, action: { label: 'Open Team invites', onClick: () => CV.go('/settings/invites') } }
        : { type: 'warn', timeout: 7000 });
      return true;
    }

    /* ---------------- Offboarding: "What did they open?" (v1.3, GET /api/keys/:id/exposure) ---------------- */
    const EXPO_DAYS = 30;
    function fetchExposure(keyId) {
      return CV.api.get('/api/keys/' + encodeURIComponent(keyId) + '/exposure', { days: EXPO_DAYS });
    }
    function exposureLine(name, d) {
      const ch = Array.isArray(d.channels) ? d.channels : [], gm = Array.isArray(d.gmails) ? d.gmails : [];
      const days = d.days || EXPO_DAYS;
      if (!ch.length && !gm.length) return name + ' opened nothing in ' + days + ' days.';
      const opened = [ch.length ? ch.length + (ch.length === 1 ? ' channel' : ' channels') : null, gm.length ? gm.length + (gm.length === 1 ? ' Gmail' : ' Gmails') : null].filter(Boolean).join(' and ');
      const need = ch.concat(gm).filter(x => !x.changed_after).length;
      return name + ' opened ' + opened + ' in ' + days + ' days' + (need ? ' · ' + need + ' still need a new password' : ' · all changed since');
    }
    async function openExposure(keyId, name) {
      if (!keyId) return;
      const body = h('div', { class: 'cv-ky-expo' }, ui.skeleton('list', 4));
      const m = ui.modal({ title: 'What did they open?', size: 'md', body, actions: [{ label: 'Close', kind: 'ghost' }] });
      let d;
      try { d = await fetchExposure(keyId); }
      catch (e) {
        body.replaceChildren(e.status === 404 ? ui.empty({ icon: 'clock', compact: true, title: 'Not available yet', text: 'This list needs the latest server update.' }) : ui.errorState(e));
        return;
      }
      if (!m.el.isConnected) return;
      const ch = (Array.isArray(d.channels) ? d.channels : []).slice().sort((a, b) => (a.changed_after ? 1 : 0) - (b.changed_after ? 1 : 0) || String(b.last_at || '').localeCompare(String(a.last_at || '')));
      const gm = (Array.isArray(d.gmails) ? d.gmails : []).slice().sort((a, b) => (a.changed_after ? 1 : 0) - (b.changed_after ? 1 : 0));
      const row = (href, title, sub, x) => h('a', { class: 'cv-ky-xrow', href },
        h('span', { class: 'cv-ky-xdot' + (x.changed_after ? ' is-ok' : ''), title: x.changed_after ? 'Changed since' : 'Still the same password' }),
        h('span', { class: 'cv-ky-xmain' }, h('span', { class: 'cv-ky-xname cv-ellipsis', text: title }), h('span', { class: 'cv-ky-xsub cv-ellipsis', text: sub })),
        h('span', { class: 'cv-ky-xend', text: x.changed_after ? 'Changed' : 'Change it' }));
      const count = x => [x.reveals ? x.reveals + (x.reveals === 1 ? ' reveal' : ' reveals') : null, x.copies ? x.copies + (x.copies === 1 ? ' copy' : ' copies') : null, x.last_at ? ui.timeAgo(x.last_at) : null].filter(Boolean).join(' · ');
      const parts = [h('p', { class: 'cv-ky-xlead', text: exposureLine(name, d) })];
      if (ch.length) parts.push(h('div', { class: 'cv-ky-xlist' }, ...ch.map(x => row('#/channels/' + encodeURIComponent(x.id) + '/vault', x.title || 'Untitled channel', [x.team_name ? ui.teamLabel(x.team_name) : null, count(x)].filter(Boolean).join(' · '), x))));
      if (gm.length) parts.push(h('div', { class: 'cv-ky-xttl', text: 'Gmails' }), h('div', { class: 'cv-ky-xlist' }, ...gm.map(x => row('#/gmails/' + encodeURIComponent(x.id), x.email_hint || 'Gmail', count(x), x))));
      body.replaceChildren(...parts);
      body.querySelectorAll('a.cv-ky-xrow').forEach(a => a.addEventListener('click', () => m.close()));
    }
    /** Revoke / remove confirm that also shows the one-line exposure summary + a link to the list. */
    function confirmWithExposure(o, keyId, name) {
      return new Promise(resolve => {
        let done = false;
        const line = h('p', { class: 'cv-ky-xconf', hidden: true });
        ui.modal({
          title: o.title, size: 'sm',
          body: h('div', null, h('p', { class: 'cv-muted', text: o.message }), line),
          actions: [
            { label: 'Cancel', kind: 'ghost', onClick: () => { done = true; resolve(false); } },
            { label: o.confirmLabel, kind: 'danger', onClick: () => { done = true; resolve(true); } },
          ],
          onClose: () => { if (!done) resolve(false); },
        });
        if (!keyId) return;
        fetchExposure(keyId).then(d => {
          line.replaceChildren(h('span', { text: exposureLine(name, d) + ' ' }),
            h('button', { type: 'button', class: 'cv-link', text: 'See list', onClick: () => openExposure(keyId, name) }));
          line.hidden = false;
        }).catch(() => { /* route missing or failed: plain confirm */ });
      });
    }

    /* ---------------- "New key" modal ---------------- */
    async function reloadTeams() {
      try { st.teams = CV.api.list(await CV.api.get('/api/teams'), 'teams').slice().sort((a, b) => String(a.name).localeCompare(String(b.name))); st.teamsError = null; }
      catch (e) { st.teamsError = e; ui.toast(e.message || 'Could not load teams', 'error'); }
    }
    /* openNew() = "New key"; openNew(k) = "Edit key": same dialog, prefilled, role fixed, saves with PATCH. */
    function openNew(editKey) {
      const ed = editKey && editKey.id ? editKey : null;
      const form = ed
        ? { role: ed.role === 'admin' ? 'admin' : 'team', team: ed.team_id ? String(ed.team_id) : '', perms: Object.assign({}, DEFAULT_PERMS, ed.perms || {}), expiry: ed.expires_at ? 'keep' : '', name: ed.name || '' }
        : { role: 'team', team: query.team && teamById(query.team) ? String(query.team) : '', perms: Object.assign({}, DEFAULT_PERMS), expiry: '', name: '' };
      const ownEdit = !!(ed && myId && ed.id === myId);
      const box = h('div', { class: 'cv-stack cv-ky-form' });
      const err = h('div', { class: 'cv-error-text', role: 'alert', hidden: true });
      let nameIn = null, teamSel = null;
      function paint() {
        nameIn = h('input', { class: 'cv-input', type: 'text', maxlength: '60', autocomplete: 'off', value: form.name, placeholder: form.role === 'admin' ? 'e.g. Ali - Admin' : 'e.g. Falcon - New editor', 'aria-label': 'Key name' });
        nameIn.addEventListener('input', () => { form.name = nameIn.value; nameIn.classList.remove('is-invalid'); err.hidden = true; });
        const roleSeg = h('div', { class: 'cv-seg', role: 'radiogroup', 'aria-label': 'Role' });
        [['team', 'Team'], ['admin', 'Admin']].forEach(([v, label]) => {
          const b = h('button', { type: 'button', role: 'radio', 'aria-checked': String(form.role === v), class: form.role === v ? 'is-active' : '', text: label });
          b.addEventListener('click', () => { if (form.role === v) return; form.role = v; err.hidden = true; paint(); });
          roleSeg.appendChild(b);
        });
        const parts = [
          h('label', { class: 'cv-field' }, h('span', { class: 'cv-label', text: 'Name' }), nameIn),
          ed ? h('div', { class: 'cv-field' }, h('span', { class: 'cv-label', text: 'Role' }),
            h('span', { class: 'cv-ky-rolefix' }, h('span', { class: 'cv-role-chip' + (form.role === 'admin' ? '' : ' is-team'), text: form.role === 'admin' ? 'Admin' : 'Team' }), h('span', { class: 'cv-hint', text: 'The role cannot change. Make a new key instead.' })))
            : h('div', { class: 'cv-field' }, h('span', { class: 'cv-label', text: 'Role' }), roleSeg),
        ];
        teamSel = null;
        if (form.role === 'team') {
          teamSel = h('select', { class: 'cv-select', 'aria-label': 'Team', disabled: st.teams.length ? null : true },
            h('option', { value: '', text: st.teamsError ? 'Could not load teams' : (st.teams.length ? 'Select team' : 'No teams yet') }),
            st.teams.map(t => h('option', { value: t.id, text: ui.teamLabel(t.name) })));
          teamSel.value = form.team;
          teamSel.addEventListener('change', () => { form.team = teamSel.value; teamSel.classList.remove('is-invalid'); err.hidden = true; });
          parts.push(h('label', { class: 'cv-field' }, h('span', { class: 'cv-label', text: 'Team' }), teamSel,
            st.teamsError ? h('button', { type: 'button', class: 'cv-link cv-ky-small', text: 'Retry loading teams', onClick: () => reloadTeams().then(paint) })
              : (!st.teams.length ? h('a', { class: 'cv-link cv-ky-small', href: '#/teams', text: 'Make a team first' }) : null)));
          const permBox = h('div', { class: 'cv-ky-perms' });
          PERMS.forEach(p => {
            const inp = h('input', { type: 'checkbox', 'aria-label': p.label, disabled: ownEdit ? true : null });
            inp.checked = !!form.perms[p.k];
            inp.addEventListener('change', () => { form.perms[p.k] = inp.checked; });
            permBox.appendChild(h('label', { class: 'cv-ky-permrow' },
              h('span', { class: 'cv-ky-permtext' }, h('span', { class: 'cv-ky-permlabel', text: p.label }), h('span', { class: 'cv-ky-permhelp', text: p.help })),
              h('span', { class: 'cv-switch' }, inp, h('span'))));
          });
          parts.push(h('div', { class: 'cv-field' }, h('span', { class: 'cv-label', text: 'Permissions' }), permBox));
        } else {
          parts.push(h('p', { class: 'cv-ky-adminnote', html: ui.icon('shield', { size: 16 }) + '<span>Admin keys open <b>every team</b> and can do everything — reveal, add, delete, make and revoke keys.</span>' }));
        }
        // Edit: "Keep" the current expiry, or set a new one counted from today ("Never" clears it).
        const expOpts = (ed && ed.expires_at ? [{ v: 'keep', label: 'Keep · ' + ui.fmtDate(ed.expires_at) }] : []).concat(EXPIRY.map(x => ed && x.v ? { v: x.v, label: x.label + ' from today' } : x));
        const expSel = h('select', { class: 'cv-select', 'aria-label': 'Expiry' }, expOpts.map(x => h('option', { value: x.v, text: x.label })));
        expSel.value = form.expiry;
        expSel.addEventListener('change', () => { form.expiry = expSel.value; });
        parts.push(h('label', { class: 'cv-field' }, h('span', { class: 'cv-label', text: 'Expires' }), expSel), err);
        box.replaceChildren(...parts);
      }
      paint();
      const m = ui.modal({
        title: ed ? 'Edit key' : 'New key', size: 'sm', body: box,
        actions: [
          { label: 'Cancel', kind: 'ghost' },
          ed ? { label: 'Save', kind: 'primary', onClick: () => saveEdit(ed, form, nameIn, teamSel, err) }
            : { label: 'Generate key', kind: 'primary', icon: 'key', onClick: () => create(form, nameIn, teamSel, err) },
        ],
      });
      m.el.classList.add('cv-ky-newmodal');
      setTimeout(() => { try { nameIn.focus(); } catch (e) { /* ignore */ } }, 40);
    }

    /* PATCH /api/keys/:id {name?, perms?, team_id?, expiresDays?} -> {row, changed}. Resolves true to close. */
    const KEY_ERRORS = { cannot_change_role: 'The role cannot change. Make a new key instead.', cannot_edit_own_perms: 'You cannot change the permissions of the key you are using.', expiry_in_past: 'That expiry is in the past. Revoke the key instead.', admin_key_has_no_team: 'Admin keys open every team.' };
    async function saveEdit(k, form, nameIn, teamSel, err) {
      const name = form.name.trim().replace(/\s+/g, ' ');
      const fail = (msg, input) => { err.textContent = msg; err.hidden = false; if (input) { input.classList.add('is-invalid'); input.focus(); } return false; };
      if (!name) return fail('Give the key a name.', nameIn);
      if (form.role === 'team' && !form.team) return fail('Pick the team this key opens.', teamSel);
      const body = {};
      if (name !== (k.name || '')) body.name = name;
      if (form.role === 'team') {
        if (form.team !== String(k.team_id || '')) body.team_id = form.team;
        const before = Object.assign({}, DEFAULT_PERMS, k.perms || {});
        if (!(myId && k.id === myId) && PERMS.some(p => !!form.perms[p.k] !== !!before[p.k])) body.perms = Object.assign({}, form.perms);
      }
      if (form.expiry !== 'keep') {
        if (form.expiry) body.expiresDays = Number(form.expiry);
        else if (k.expires_at) body.expiresDays = 0;   // Never
      }
      if (!Object.keys(body).length) { ui.toast('Nothing changed', 'info'); return true; }
      let res;
      try { res = await CV.api.patch('/api/keys/' + encodeURIComponent(k.id), body); }
      catch (e) { if (e.status === 401) return true; return fail(OWNER_TEXT[e.code] || KEY_ERRORS[e.code || e.message] || e.message || 'Could not save the key.'); }
      const row = res && (res.row || res.key);
      if (row && typeof row === 'object') {
        Object.assign(k, row);
        if (row.team_id && teamById(row.team_id)) k.team_name = teamById(row.team_id).name;
      }
      ui.toast('“' + (k.name || 'Key') + '” saved', 'success');
      if (alive) drawAll();
      return true;
    }

    /* Resolves true to close the "New key" modal, false to keep it open. */
    async function create(form, nameIn, teamSel, err) {
      const name = form.name.trim().replace(/\s+/g, ' ');
      const fail = (msg, input) => { err.textContent = msg; err.hidden = false; if (input) { input.classList.add('is-invalid'); input.focus(); } return false; };
      if (!name) return fail('Give the key a name, e.g. “Ali - Admin” or “Falcon - Editor”.', nameIn);
      if (form.role === 'team' && !form.team) return fail('Pick the team this key opens.', teamSel);
      const body = {
        name, role: form.role,
        team_id: form.role === 'team' ? form.team : null,
        perms: form.role === 'admin' ? Object.assign({}, ALL_PERMS) : Object.assign({}, form.perms),
        expiresDays: form.expiry ? Number(form.expiry) : null,
      };
      if (form.role === 'admin') {
        const ok = await ui.confirm({ title: 'Make an admin key?', message: '“' + name + '” will see every team\'s channels and secrets, and can make or revoke keys.', confirmLabel: 'Make admin key' });
        if (!ok) return false;
      }
      let res;
      try { res = await CV.api.post('/api/keys', body); }
      catch (e) { if (e.status === 401) return true; return fail(e.message || 'Could not create the key.'); }
      const raw = res && typeof res.key === 'string' ? res.key : null;
      const row = (res && res.row) || null;
      if (res) delete res.key;
      if (row) {
        row.status = row.status || 'active';
        if (!row.team_name && row.team_id && teamById(row.team_id)) row.team_name = teamById(row.team_id).name;
        st.keys.unshift(row);
      }
      if (alive) { st.filter = st.filter === 'revoked' ? 'active' : st.filter; drawAll(); }
      setTimeout(() => {
        if (raw) showKey(raw, row || Object.assign({}, body)); else ui.toast('Key created, but the server did not return it. Revoke it and try again.', 'error');
      }, 0);
      return true;
    }

    /* ---------------- "Key ready" modal (shown once) ---------------- */
    function showKey(rawKey, row) {
      let raw = rawKey;
      let copied = false;
      const team = row.team_id ? teamById(row.team_id) : null;
      const teamName = row.role === 'admin' ? null : ui.teamLabel(row.team_name || (team && team.name) || 'team');
      const code = h('code', { class: 'cv-ky-raw', text: raw, tabindex: '0', 'aria-label': 'New access key' });
      const copyBtn = ui.button('Copy key', { kind: 'primary', icon: 'copy', cls: 'cv-ky-copy' });
      copyBtn.addEventListener('click', async () => {
        if (!raw) return;
        const ok = await plainCopy(raw, copyBtn.parentNode);
        if (ok) {
          copied = true;
          copyBtn.innerHTML = ui.icon('check') + 'Copied';
          ui.toast('Key copied', 'success');
          clearTimeout(copyBtn._t);
          copyBtn._t = setTimeout(() => { if (copyBtn.isConnected) copyBtn.innerHTML = ui.icon('copy') + 'Copy key'; }, 2200);
        } else {
          ui.toast('Could not copy. Select the key and copy it by hand.', 'error');
          try { const r = document.createRange(); r.selectNodeContents(code); const s = window.getSelection(); s.removeAllRanges(); s.addRange(r); } catch (e) { /* ignore */ }
        }
      });
      const p = row.role === 'admin' ? ALL_PERMS : (row.perms || {});
      let expText = 'Never';
      if (row.expires_at) expText = ui.fmtDate(row.expires_at) + ' (' + ui.timeAgo(row.expires_at) + ')';
      else if (row.expiresDays) expText = row.expiresDays + ' days';
      const yes = v => h('span', { class: v ? 'cv-ky-yes' : 'cv-ky-no', text: v ? 'yes' : 'no' });
      const sumRow = (ic, label, val) => h('div', { class: 'cv-ky-sumrow' }, h('span', { class: 'cv-ky-sumlabel', html: ui.icon(ic, { size: 17 }) + ui.esc(label) }), h('span', { class: 'cv-ky-sumval' }, val));
      const summary = h('div', { class: 'cv-ky-summary' },
        sumRow('key', 'Name', document.createTextNode(row.name || '')),
        sumRow('users', 'Role', document.createTextNode(row.role === 'admin' ? 'Admin' : 'Team')),
        sumRow('layers', 'Team', document.createTextNode(row.role === 'admin' ? 'All teams' : teamName)),
        sumRow('calendar', 'Expires', document.createTextNode(expText)),
        row.role === 'admin' ? sumRow('shieldCheck', 'Permissions', document.createTextNode('Everything')) : PERMS.map(x => sumRow(x.icon, x.label, yes(p[x.k]))));
      const body = h('div', { class: 'cv-ky-readybody' },
        h('div', { class: 'cv-ky-keyrow' }, code, copyBtn),
        h('div', { class: 'cv-ky-warnbox', role: 'note', html: ui.icon('alert', { size: 18 }) + '<span><b>This key is shown only once.</b> Copy it now and send it privately — it cannot be seen again.</span>' }),
        summary);
      const m = ui.modal({
        title: row.role === 'admin' ? 'Admin key ready' : 'Key ready for ' + teamName,
        size: 'md', dismissible: false, body,
        actions: [{
          label: 'Done', kind: 'primary',
          onClick: async () => {
            if (copied) return true;
            return ui.confirm({ title: 'Close without copying?', message: 'You have not copied the key. Once closed it cannot be shown again — you would need to make a new one.', confirmLabel: 'Close anyway', cancelLabel: 'Go back', danger: true });
          },
        }],
        onClose: () => { raw = null; code.textContent = ''; },
      });
      m.el.classList.add('cv-ky-ready');
      const head = m.el.querySelector('.cv-modal-head');
      if (head) head.insertBefore(h('span', { class: 'cv-ky-readyicon', html: ui.icon('key', { size: 30 }) }), head.firstChild);
      setTimeout(() => { try { copyBtn.focus(); } catch (e) { /* ignore */ } }, 40);
    }

    await load();
  }

  CV.pages.keys = { title: 'People & keys', render };
})();
