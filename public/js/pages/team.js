/* Team detail (#/teams/<id>, page key 'team'). Admin only. Sleek pass:
   quiet row (back · Activity · "⋯") → terracotta hero (serif "Team X", meta, rotating fact, top-5 bubbles,
   staircase pills) → Needs you | Top channels this week → tabs Channels / Keys (unchanged) → uploads panel.
   Hero/columns/uploads reuse the Overview pieces (CV.ovKit from overview.js) and its cv-ovx-/cv-ovu- styles.
   Reads: GET /api/teams (find the team), GET /api/channels?team=<id>, GET /api/keys,
          GET /api/overview?team=<id> (admin-only scoping; optional — the page still works if it fails)
   Writes: PATCH /api/teams/:id, DELETE /api/teams/:id (only with 0 channels), POST /api/keys/:id/revoke,
           POST /api/channels/bulk {ids, action:'move', team_id}
   Uses CV.tmKit from teams.js (loaded first by index.html). */
(function () {
  'use strict';
  const CV = window.CV = window.CV || {};
  CV.pages = CV.pages || {};

  const keyStatus = k => k.status || (k.revoked_at ? 'revoked' : (k.expires_at && Date.parse(k.expires_at) < Date.now() ? 'expired' : 'active'));
  const STATUS_DOT = { active: 'success', monetized: 'success', growing: 'success', paused: 'warn', review: 'warn', limited: 'warn', strike: 'danger', banned: 'danger', suspended: 'danger' };

  function denied(el) {
    const ui = CV.ui;
    el.appendChild(ui.h('div', { class: 'cv-card' }, ui.empty({ icon: 'lock', title: 'Admins only', text: 'Your key can only see your team\'s channels.', action: { label: 'Back to overview', href: '#/overview', icon: 'home' } })));
  }

  /** Small "⋯" dropdown using the shared .cv-menu styles. items: [{label, icon, danger, onClick}] */
  function moreMenu(items) {
    const ui = CV.ui, h = ui.h;
    const wrap = h('div', { class: 'cv-tm-more' });
    const btn = h('button', { type: 'button', class: 'cv-icon-btn cv-tm-morebtn', title: 'More', 'aria-label': 'More actions', 'aria-haspopup': 'menu', 'aria-expanded': 'false', html: ui.icon('more') });
    let menu = null;
    function close() {
      if (!menu) return;
      menu.remove(); menu = null; btn.setAttribute('aria-expanded', 'false');
      document.removeEventListener('mousedown', onDoc, true); document.removeEventListener('keydown', onKey, true);
    }
    function onDoc(e) { if (!wrap.contains(e.target)) close(); }
    function onKey(e) { if (e.key === 'Escape') { e.stopPropagation(); close(); btn.focus(); } }
    btn.addEventListener('click', () => {
      if (menu) return close();
      menu = h('div', { class: 'cv-menu', role: 'menu' }, items.map(it => h('button', {
        type: 'button', role: 'menuitem', class: 'cv-menu-item' + (it.danger ? ' is-danger' : ''), html: ui.icon(it.icon) + ui.esc(it.label),
        onClick: () => { close(); it.onClick(); },
      })));
      wrap.appendChild(menu); btn.setAttribute('aria-expanded', 'true');
      document.addEventListener('mousedown', onDoc, true); document.addEventListener('keydown', onKey, true);
      const first = menu.querySelector('button'); if (first) first.focus();
    });
    if (CV.onLeave) CV.onLeave(close);
    wrap.appendChild(btn);
    return wrap;
  }

  async function render(el, params) {
    const kit = CV.tmKit;
    const ui = CV.ui, h = ui.h;
    if (kit) kit.css();
    if (CV.isAdmin && !CV.isAdmin()) return denied(el);
    const id = params && params.id;
    let alive = true;
    if (CV.onLeave) CV.onLeave(() => { alive = false; });

    const st = { team: null, teams: [], channels: [], keys: [], keysError: null, ov: null, ovError: null, tab: params && params.query && params.query.tab === 'keys' ? 'keys' : 'channels' };

    // Quiet row above the hero (like the channel page): back link left, Activity + "⋯" right (filled in draw()).
    const acts = h('div', { class: 'cv-td-acts' });
    const back = h('div', { class: 'cv-td-leadrow' },
      h('a', { class: 'cv-td-back', href: '#/teams', html: ui.icon('chevronLeft', { size: 14 }) + 'All teams' }), acts);
    const root = h('div', { class: 'cv-tm-detail cv-td' });
    el.append(back, root);
    root.replaceChildren(h('div', { class: 'cv-stack', 'aria-busy': 'true', 'aria-label': 'Loading team' },
      h('span', { class: 'cv-skel', style: { display: 'block', width: '100%', height: '150px', borderRadius: '16px' } }), ui.skeleton('card', 5)));

    async function loadAll() {
      const [teamsR, chR, keysR, ovR] = await Promise.all([
        CV.api.get('/api/teams'),
        CV.api.get('/api/channels', { team: id }),
        CV.api.get('/api/keys').catch(e => ({ __error: e })),
        // Admin-only ?team=: Overview numbers for this team + its rank among all teams. Optional: the page works without it.
        CV.api.get('/api/overview', { team: id }).catch(e => ({ __error: e })),
      ]);
      st.teams = CV.api.list(teamsR, 'teams');
      st.team = st.teams.find(t => String(t.id) === String(id)) || null;
      st.channels = CV.api.list(chR, 'channels').filter(c => !c.team_id || String(c.team_id) === String(id));
      st.keysError = keysR && keysR.__error ? keysR.__error : null;
      st.keys = st.keysError ? [] : CV.api.list(keysR, 'keys').filter(k => String(k.team_id) === String(id));
      st.ovError = ovR && ovR.__error ? ovR.__error : null;
      st.ov = st.ovError ? null : (ovR || {});
    }

    async function boot() {
      try { await loadAll(); }
      catch (e) {
        if (!alive || e.status === 401) return;
        root.replaceChildren(h('div', { class: 'cv-card' }, ui.errorState(e, () => { root.replaceChildren(ui.skeleton('card', 5)); boot(); })));
        return;
      }
      if (!alive) return;
      if (!st.team) {
        root.replaceChildren(h('div', { class: 'cv-card' }, ui.empty({ icon: 'users', title: 'Team not found', text: 'It may have been deleted. Pick a team from the list.', action: { label: 'All teams', href: '#/teams', icon: 'users' } })));
        return;
      }
      draw();
    }

    // ---------- drawing ----------
    let tabHost;
    function draw() {
      const t = st.team;
      document.title = ui.teamLabel(t.name) + ' · ' + ((window.BRAND && window.BRAND.name) || 'Vault');
      const activeKeys = st.keys.filter(k => keyStatus(k) === 'active');

      acts.replaceChildren(
        h('a', { class: 'cv-icon-btn cv-td-actbtn', href: '#/activity?team=' + encodeURIComponent(t.id), title: 'Activity', 'aria-label': 'Activity', html: ui.icon('activity') }),
        moreMenu([
          { label: 'Edit team', icon: 'edit', onClick: editTeam },
          { label: 'Move channels…', icon: 'layers', onClick: openMove },
          { label: 'Delete team', icon: 'trash', danger: true, onClick: deleteTeam },
        ]));

      const tabs = h('div', { class: 'cv-tabs cv-tm-tabs', role: 'tablist' });
      [['channels', 'Channels', st.channels.length], ['keys', 'Keys', st.keysError ? null : activeKeys.length]].forEach(([k, label, n]) => {
        const b = h('button', { type: 'button', class: 'cv-tab' + (st.tab === k ? ' is-active' : ''), role: 'tab', 'aria-selected': String(st.tab === k), html: ui.esc(label) + (n != null ? ' <span class="cv-tm-tabcount">' + n + '</span>' : '') });
        b.addEventListener('click', () => { st.tab = k; tabs.querySelectorAll('.cv-tab').forEach(x => { x.classList.remove('is-active'); x.setAttribute('aria-selected', 'false'); }); b.classList.add('is-active'); b.setAttribute('aria-selected', 'true'); drawTab(); });
        tabs.appendChild(b);
      });

      tabHost = h('div', { class: 'cv-tm-tabbody', role: 'tabpanel' });
      const uploads = h('div', { class: 'cv-td-uploads' });
      const ok = CV.ovKit && st.ov;
      if (ok) CV.ovKit.uploadsPanel(uploads, st.ov, 'team', { who: shortName(t.name), shareCap: 'Channels · this month' });
      root.replaceChildren(hero(activeKeys), columns(), h('div', { class: 'cv-td-tabrow' }, tabs), tabHost, uploads.childNodes.length ? uploads : '');
      drawTab();
    }

    // ---------- HERO (Overview terracotta + channel-page pills) ----------
    const n0 = v => (typeof v === 'number' && isFinite(v) ? v : Number(v) || 0);
    const shortName = n => String(n || '').replace(/^team\s+/i, '') || 'This team';
    const plural = (n, one, many) => ui.fmtInt(n) + ' ' + (n === 1 ? one : many);
    const boardRow = p => (((st.ov || {}).teamBoard || {})[p] || []).find(x => String(x.id) === String(st.team.id)) || null;
    const chHref = c => '#/channels/' + encodeURIComponent(c.id) + '/overview';
    const teamQ = (extra) => '#/channels?team=' + encodeURIComponent(st.team.id) + (extra ? '&' + extra : '');

    /** Rotating facts, skipping anything empty. Each {text, href}. */
    function heroFacts() {
      const o = st.ov || {}, out = [];
      const vw = n0(o.viewsWeek), rank = (o.teamRank || {}).week, tc = (o.topChannel || {}).week, month = boardRow('month');
      if (vw > 0) out.push({ text: '+' + ui.fmtNum(vw) + ' views this week across ' + plural(st.channels.length, 'channel', 'channels') + '.', href: teamQ('sort=views') });
      if (rank && rank.rank) out.push({ text: '#' + rank.rank + ' of ' + rank.of + ' teams this week' + (rank.rank === 1 ? ', in the lead.' : '.'), href: '#/overview' });
      if (tc && n0(tc.views) > 0) out.push({ text: (tc.title || 'A channel') + ' is this week\'s top channel, +' + ui.fmtNum(n0(tc.views)) + ' views.', href: chHref(tc) });
      if (month && n0(month.uploads) > 0) out.push({ text: plural(n0(month.uploads), 'video', 'videos') + ' uploaded this month.', href: teamQ('sort=recent') });
      if (n0(o.subsDelta28) > 0) out.push({ text: plural(n0(o.subsDelta28), 'new subscriber', 'new subscribers') + ' this month.', href: teamQ('sort=subs') });
      if (!out.length) out.push({ text: 'Who looks after these channels, and who holds their keys.', href: null });
      return out;
    }

    function hero(activeKeys) {
      const t = st.team, o = st.ov || {};
      const color = kit ? kit.safeColor(t.color) : (t.color || '#E0703F');
      const meta = [
        plural(st.channels.length, 'channel', 'channels'),
        st.keysError ? null : plural(activeKeys.length, 'key', 'keys'),
        t.lead ? 'Lead ' + t.lead : null,
      ].filter(Boolean);
      const facts = heroFacts();
      let i = 0;
      const fact = h('a', { class: 'cv-ovx-fact cv-td-fact', 'aria-live': 'polite' });
      const show = () => { const f = facts[i % facts.length]; fact.textContent = f.text; if (f.href) fact.setAttribute('href', f.href); else fact.removeAttribute('href'); };
      show();

      // Top 5 channels as glassy zig-zag bubbles: the team's ranked list, else by subscribers.
      const ranked = CV.api.list(o.topRanked, 'channels');
      const top = (ranked.length ? ranked : st.channels.slice().sort((a, b) => n0(b.subs) - n0(a.subs))).slice(0, 5);
      const bubbles = top.length ? h('div', { class: 'cv-ovx-bubbles cv-td-bubbles' }, ...top.map(c =>
        h('a', { class: 'cv-ovx-bubble', href: chHref(c), title: (c.rank ? '#' + c.rank + ' ' : '') + (c.title || '') },
          ui.avatar(c.avatar, c.title, 40)))) : null;

      // Staircase pills: subscribers · views this week · uploads this month.
      const pills = h('div', { class: 'cv-td-pills' });
      const pill = (ic, num, label, title) => pills.appendChild(h('div', { class: 'cv-td-pill', title: title || null },
        h('span', { class: 'cv-td-pill-ico', html: ui.icon(ic, { size: 13 }) }),
        h('span', { class: 'cv-td-pill-num cv-num', text: num }),
        h('span', { class: 'cv-td-pill-lbl', text: label })));
      const subs = o.subs != null ? n0(o.subs) : st.channels.reduce((s, c) => s + n0(c.subs), 0);
      pill('users', ui.fmtNum(subs), 'subscribers');
      if (st.ov) pill('eye', '+' + ui.fmtNum(n0(o.viewsWeek)), 'views · this week', 'Views gained in the last 7 days');
      const month = boardRow('month');
      if (st.ov) pill('upload', ui.fmtInt(month ? n0(month.uploads) : 0), 'uploads · this month', 'Videos uploaded in the last 30 days');

      const heroEl = h('section', { class: 'cv-ovx-hero cv-td-hero', 'aria-label': ui.teamLabel(t.name) },
        h('div', { class: 'cv-ovx-hero-body cv-td-body' },
          h('h1', { class: 'cv-td-name', text: ui.teamLabel(t.name) }),
          h('div', { class: 'cv-td-meta' }, h('span', { class: 'cv-td-dot', style: { background: color } }), h('span', { text: meta.join(' · ') })),
          fact),
        bubbles, pills);
      if (facts.length > 1) {
        // Same rhythm as the Overview hero: every 4.5 s with a fade; pause while hovered / focused; stop once gone.
        let paused = false;
        heroEl.addEventListener('mouseenter', () => { paused = true; });
        heroEl.addEventListener('mouseleave', () => { paused = false; });
        heroEl.addEventListener('focusin', () => { paused = true; });
        heroEl.addEventListener('focusout', () => { paused = false; });
        const reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        const timer = setInterval(() => {
          if (!heroEl.isConnected || !alive) return clearInterval(timer);
          if (paused || document.hidden) return;
          if (reduce) { i++; show(); return; }
          fact.classList.add('is-out');
          setTimeout(() => { i++; show(); fact.classList.remove('is-out'); }, 280);
        }, 4500);
      }
      return heroEl;
    }

    // ---------- two columns: Needs you · Top channels this week ----------
    function columns() {
      const kitO = CV.ovKit;
      const sl = (text, link) => (kitO ? kitO.sectionLabel(text, link) : h('div', { class: 'cv-section-label' }, h('span', { text })));
      const o = st.ov;
      const nl = h('div', { class: 'cv-ovx-card' });
      const tl = h('div', { class: 'cv-ovx-card' });
      let needs = [];
      if (!o) {
        const retry = h('button', { type: 'button', class: 'cv-link', text: 'Try again', onClick: () => refresh() });
        nl.appendChild(h('div', { class: 'cv-ovx-empty' }, 'Could not load this team\'s numbers. ', retry));
        tl.appendChild(h('div', { class: 'cv-ovx-empty', text: 'No numbers yet.' }));
      } else {
        // Same grouped rows as the Overview; channel links narrowed to this team.
        const CH = '#/channels?';
        needs = (kitO ? kitO.needGroups(o) : []).map(x => Object.assign({}, x, { href: x.href.indexOf(CH) === 0 ? teamQ(x.href.slice(CH.length)) : x.href }));
        if (!needs.length) nl.appendChild(h('div', { class: 'cv-ovx-empty', text: 'All clear. Nothing needs you here.' }));
        needs.slice(0, 4).forEach(x => nl.appendChild(h('a', { class: 'cv-ovx-row', href: x.href },
          h('span', { class: 'cv-ovx-dot is-' + x.sev }), h('span', { class: 'cv-ovx-txt', text: x.text }), h('span', { class: 'cv-ovx-go', text: '›' }))));
        const week = (Array.isArray(o.topWeek) ? o.topWeek : []).slice(0, 5);
        if (!week.length) tl.appendChild(h('div', { class: 'cv-ovx-empty', text: 'No views gained this week yet.' }));
        week.forEach((c, i) => tl.appendChild(h('a', { class: 'cv-ovx-row cv-td-toprow', href: '#/channels/' + encodeURIComponent(c.id) + '/vault', title: 'Open ' + (c.title || 'channel') + ' in the vault' },
          h('span', { class: 'cv-ovx-pos' + (i === 0 ? ' is-first' : ''), text: String(i + 1) }),
          ui.avatar(c.avatar, c.title, 24),
          h('span', { class: 'cv-ovx-txt', text: c.title || 'Channel' }),
          h('span', { class: 'cv-ovx-val cv-num', text: '+' + ui.fmtNum(n0(c.views)) }))));
      }
      return h('div', { class: 'cv-ovx-cols cv-td-cols' },
        h('section', null, sl('Needs you', needs.length > 4 ? { label: 'See all', href: '#/alerts' } : null), nl),
        h('section', null, sl('Top channels · this week', { label: 'All', href: teamQ('sort=views') }), tl));
    }

    function drawTab() {
      if (!tabHost) return;
      tabHost.replaceChildren(st.tab === 'keys' ? keysTab() : channelsTab());
    }

    // ---------- Channels tab ----------
    function channelsTab() {
      const t = st.team;
      if (!st.channels.length) {
        return h('div', { class: 'cv-card' }, ui.empty({ icon: 'channels', title: 'No channels in this team', text: 'Add a channel and pick ' + ui.teamLabel(t.name) + ', or move channels here from another team.', action: { label: 'Go to channels', href: '#/channels', icon: 'channels' } }));
      }
      const list = h('div', { class: 'cv-card cv-tm-list' });
      st.channels.forEach(c => {
        const href = '#/channels/' + encodeURIComponent(c.id);
        const tone = STATUS_DOT[String(c.status || '').toLowerCase()] || 'info';
        list.appendChild(h('a', { class: 'cv-tm-row', href },
          ui.avatar(c.avatar, c.title, 24),
          h('span', { class: 'cv-tm-row-title cv-ellipsis', title: [c.handle, c.last_upload_at ? 'uploaded ' + ui.timeAgo(c.last_upload_at) : null].filter(Boolean).join(' · ') || null, text: c.title || c.handle || 'Untitled channel' }),
          h('span', { class: 'cv-tm-row-num cv-num', text: ui.fmtNum(c.subs) }),
          h('span', { class: 'cv-dot cv-dot-' + tone + ' cv-tm-row-dot', title: c.status ? String(c.status) : 'Status unknown' })));
      });
      const more = h('div', { class: 'cv-tm-listfoot' },
        h('a', { class: 'cv-link', href: '#/channels?team=' + encodeURIComponent(t.id), html: 'Open in Channels' + ui.icon('arrowRight', { size: 14 }) }));
      return h('div', null, list, more);
    }

    // ---------- Keys tab ----------
    function keysTab() {
      const t = st.team;
      const newKeyHref = '#/keys?team=' + encodeURIComponent(t.id);
      if (st.keysError) return h('div', { class: 'cv-card' }, ui.errorState(st.keysError, () => refresh()));
      if (!st.keys.length) {
        return h('div', { class: 'cv-card' }, ui.empty({ icon: 'key', title: 'No keys for this team', text: 'Make a team key so people can open ' + ui.teamLabel(t.name) + '\'s channels.', action: { label: 'New team key', href: newKeyHref, icon: 'plus' } }));
      }
      const me = CV.session && CV.session.key && CV.session.key.id;
      const rows = st.keys.slice().sort((a, b) => (keyStatus(a) === 'active' ? 0 : 1) - (keyStatus(b) === 'active' ? 0 : 1) || String(b.created_at || '').localeCompare(String(a.created_at || '')));
      const list = h('div', { class: 'cv-card cv-tm-list' });
      rows.forEach(k => {
        const s = keyStatus(k);
        const live = s === 'active';
        const used = k.last_used_at ? ui.timeAgo(k.last_used_at) + (k.last_used_city ? ' · ' + k.last_used_city : '') : 'Never used';
        let act;
        if (!live) act = h('span', { class: 'cv-tm-row-state', text: s === 'expired' ? 'Expired' : 'Revoked' });
        else if (k.id === me) act = h('span', { class: 'cv-tm-row-state', text: 'This device' });
        else act = ui.button('Revoke', { kind: 'danger', size: 'sm', cls: 'cv-tm-revoke', onClick: e => revoke(k, e.currentTarget) });
        list.appendChild(h('div', { class: 'cv-tm-row cv-tm-keyrow' + (live ? '' : ' is-dead') },
          h('span', { class: 'cv-tm-keyicon', html: ui.icon('key', { size: 13 }) }),
          h('span', { class: 'cv-tm-row-title cv-ellipsis', text: k.name || 'Unnamed key' }),
          h('span', { class: 'cv-tm-row-end' }, h('span', { class: 'cv-tm-row-fact', text: used }), act)));
      });
      const foot = h('div', { class: 'cv-tm-listfoot' }, h('a', { class: 'cv-link', href: newKeyHref, html: ui.icon('plus', { size: 14 }) + 'New team key' }));
      return h('div', null, list, foot);
    }
    async function revoke(k, btn) {
      const ok = await ui.confirm({ title: 'Revoke “' + (k.name || 'key') + '”?', message: 'Whoever holds this key loses access within seconds. This cannot be undone — you can make a new key later.', confirmLabel: 'Revoke key', danger: true });
      if (!ok) return;
      try {
        await ui.busy(btn, () => CV.api.post('/api/keys/' + encodeURIComponent(k.id) + '/revoke'));
        k.revoked_at = new Date().toISOString(); k.status = 'revoked';
        ui.toast('“' + (k.name || 'Key') + '” revoked', 'success');
        if (alive) draw();
      } catch (e) { ui.toast(e.message || 'Could not revoke the key', 'error'); }
    }

    // ---------- Move channels (modal) ----------
    function openMove() {
      const t = st.team;
      if (!st.channels.length) { ui.toast('This team has no channels to move', 'info'); return; }
      const others = st.teams.filter(x => String(x.id) !== String(t.id));
      if (!others.length) {
        ui.modal({ title: 'No other team yet', size: 'sm', body: h('p', { class: 'cv-muted', html: 'Make another team first on the <a class="cv-link" href="#/teams">Teams</a> page.' }), actions: [{ label: 'OK', kind: 'primary' }] });
        return;
      }
      const picked = new Set();
      const search = h('input', { class: 'cv-input', type: 'search', placeholder: 'Search this team\'s channels', 'aria-label': 'Search channels' });
      const list = h('div', { class: 'cv-tm-picklist' });
      const count = h('span', { class: 'cv-muted' });
      const sel = h('select', { class: 'cv-select', 'aria-label': 'Move to team' },
        h('option', { value: '', text: 'Pick a team…' }), others.map(o => h('option', { value: o.id, text: ui.teamLabel(o.name) })));
      const err = h('div', { class: 'cv-error-text', role: 'alert', hidden: true });
      function paint() {
        const q = search.value.trim().toLowerCase();
        list.replaceChildren();
        const rows = st.channels.filter(c => !q || ((c.title || '') + ' ' + (c.handle || '') + ' ' + (c.niche || '')).toLowerCase().includes(q));
        if (!rows.length) list.appendChild(h('div', { class: 'cv-hint', style: { padding: '12px 4px' }, text: 'No channel matches “' + search.value.trim() + '”.' }));
        rows.forEach(c => {
          const box = h('input', { type: 'checkbox' }); box.checked = picked.has(c.id);
          box.addEventListener('change', () => { if (box.checked) picked.add(c.id); else picked.delete(c.id); count.textContent = picked.size + ' selected'; err.hidden = true; });
          list.appendChild(h('label', { class: 'cv-tm-pickrow' }, box, ui.avatar(c.avatar, c.title, 28),
            h('span', { class: 'cv-list-main' }, h('span', { class: 'cv-list-title', text: c.title || c.handle || 'Channel' }), h('span', { class: 'cv-list-sub', text: ui.fmtNum(c.subs) + ' subs' }))));
        });
        count.textContent = picked.size + ' selected';
      }
      search.addEventListener('input', paint);
      sel.addEventListener('change', () => { err.hidden = true; });
      paint();
      ui.modal({
        title: 'Move channels', size: 'sm',
        body: h('div', { class: 'cv-stack' },
          h('p', { class: 'cv-muted cv-tm-movesub', text: 'Their keys in ' + ui.teamLabel(t.name) + ' lose access at once.' }),
          search,
          h('div', { class: 'cv-row', style: { justifyContent: 'space-between' } }, count,
            h('span', { class: 'cv-row' },
              h('button', { type: 'button', class: 'cv-link', text: 'All', onClick: () => { st.channels.forEach(c => picked.add(c.id)); paint(); } }),
              h('button', { type: 'button', class: 'cv-link', text: 'None', onClick: () => { picked.clear(); paint(); } }))),
          list,
          h('label', { class: 'cv-field' }, h('span', { class: 'cv-label', text: 'Move to' }), sel),
          err),
        actions: [
          { label: 'Cancel', kind: 'ghost' },
          {
            label: 'Move', kind: 'primary', icon: 'arrowRight',
            onClick: async () => {
              const ids = Array.from(picked);
              const target = others.find(o => String(o.id) === String(sel.value));
              if (!ids.length || !target) { err.textContent = !ids.length ? 'Tick at least one channel.' : 'Pick the team to move them to.'; err.hidden = false; return false; }
              try {
                const r = await CV.api.post('/api/channels/bulk', { ids, action: 'move', team_id: target.id });
                const n = r && r.updated != null ? r.updated : ids.length;
                ui.toast(n + ' channel' + (n === 1 ? '' : 's') + ' moved to ' + ui.teamLabel(target.name), 'success');
                if (CV.paletteInvalidate) CV.paletteInvalidate();
                refresh();
                return true;
              } catch (e) { err.textContent = e.message || 'Could not move the channels'; err.hidden = false; return false; }
            },
          },
        ],
      });
    }

    // ---------- edit / delete ----------
    async function editTeam() {
      const t = await kit.openTeamForm({ team: st.team });
      if (!t) return;
      ui.toast('Team saved', 'success');
      await refresh();
    }
    async function deleteTeam() {
      const t = st.team;
      if (st.channels.length) {
        ui.modal({ title: 'Move the channels first', size: 'sm', body: h('p', { class: 'cv-muted', text: ui.teamLabel(t.name) + ' still has ' + st.channels.length + ' channel' + (st.channels.length === 1 ? '' : 's') + '. Move them to another team, then delete the team.' }),
          actions: [{ label: 'Cancel', kind: 'ghost' }, { label: 'Move channels', kind: 'primary', onClick: () => { setTimeout(openMove, 0); return true; } }] });
        return;
      }
      const live = st.keys.filter(k => keyStatus(k) === 'active').length;
      const ok = await ui.confirm({ title: 'Delete ' + ui.teamLabel(t.name) + '?', message: 'The team is removed for good.' + (live ? ' Its ' + live + ' active key' + (live === 1 ? '' : 's') + ' will no longer see any channels — revoke them too.' : ''), confirmLabel: 'Delete team', danger: true });
      if (!ok) return;
      try {
        await CV.api.del('/api/teams/' + encodeURIComponent(t.id));
        ui.toast(ui.teamLabel(t.name) + ' deleted', 'success');
        CV.go('/teams');
      } catch (e) { ui.toast(e.status === 409 ? 'Move this team\'s channels first.' : (e.message || 'Could not delete the team'), 'error'); }
    }

    async function refresh() {
      try { await loadAll(); }
      catch (e) { if (e.status !== 401) ui.toast(e.message || 'Could not reload the team', 'error'); return; }
      if (!alive) return;
      if (!st.team) { CV.go('/teams'); return; }
      draw();
    }

    await boot();
  }

  CV.pages.team = { title: 'Team', render };
})();
