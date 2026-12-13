/* Teams list (#/teams). Admin only.
   GET  /api/teams -> {teams:[{id, name, color, lead, created_at, members (active member keys), channels, subs, views|views28}]}
   POST /api/teams {name, color, lead} -> team row (409 when the name exists)
   Also exposes CV.tmKit (shared with team.js): css(), COLORS, teamArt(color), gradient(color), emblem(team), teamForm(o), openTeamForm(o). */
(function () {
  'use strict';
  const CV = window.CV = window.CV || {};
  CV.pages = CV.pages || {};

  function css() {
    if (document.querySelector('link[data-cv-css="teams"]')) return;
    const l = document.createElement('link');
    l.rel = 'stylesheet'; l.href = 'css/pages/teams.css'; l.setAttribute('data-cv-css', 'teams');
    document.head.appendChild(l);
  }

  const COLORS = [
    { hex: '#E07A4F', name: 'Terracotta' }, { hex: '#4FA3A5', name: 'Teal' }, { hex: '#C77D9B', name: 'Rose' },
    { hex: '#8E7CC3', name: 'Violet' }, { hex: '#E5A445', name: 'Amber' }, { hex: '#6FA36B', name: 'Sage' },
    { hex: '#5B8FC9', name: 'Sky' }, { hex: '#A8826A', name: 'Clay' },
  ];

  /* ---------- colour helpers ---------- */
  function rgb(hex) {
    const m = String(hex || '').trim().match(/^#?([0-9a-f]{3}|[0-9a-f]{6})$/i);
    if (!m) return [224, 122, 79];
    let s = m[1]; if (s.length === 3) s = s.split('').map(c => c + c).join('');
    return [parseInt(s.slice(0, 2), 16), parseInt(s.slice(2, 4), 16), parseInt(s.slice(4, 6), 16)];
  }
  function mix(hex, other, t) {
    const a = rgb(hex), b = rgb(other);
    return '#' + a.map((v, i) => Math.round(v + (b[i] - v) * t).toString(16).padStart(2, '0')).join('');
  }
  const safeColor = c => (/^#[0-9a-f]{3,8}$/i.test(String(c || '')) ? c : '#E07A4F');
  /** Header gradient in the team colour (dark at the left, colour at the right). */
  function gradient(color) {
    const c = safeColor(color);
    return 'linear-gradient(108deg, ' + mix(c, '#1c1512', 0.62) + ' 0%, ' + mix(c, '#1c1512', 0.3) + ' 42%, ' + c + ' 78%, ' + mix(c, '#1c1512', 0.18) + ' 100%)';
  }
  /** Mountain-ridge art in shades of the team colour (pure SVG string, absolute fill). */
  function teamArt(color, cls) {
    const c = safeColor(color);
    const far = mix(c, '#1a120e', 0.45), near = mix(c, '#140d0a', 0.68), glow = mix(c, '#fff3e6', 0.55);
    return '<svg class="' + (cls || 'cv-tm-art') + '" viewBox="0 0 400 120" preserveAspectRatio="xMidYMax slice" aria-hidden="true">' +
      '<circle cx="300" cy="62" r="34" fill="' + glow + '" opacity=".22"/>' +
      '<path d="M0 120V78Q40 60 80 70T160 58Q200 40 240 60T320 48Q360 36 400 56V120Z" fill="' + far + '" opacity=".55"/>' +
      '<path d="M0 120V96Q60 80 120 92T240 86Q300 72 360 88T400 84V120Z" fill="' + near + '" opacity=".7"/></svg>';
  }
  const shortName = name => String(name || '').replace(/^team\s+/i, '') || 'Team';
  /** Round emblem with the team initial. */
  function emblem(team, size) {
    const ui = CV.ui;
    const c = safeColor(team && team.color);
    const el = ui.h('span', { class: 'cv-tm-emblem', text: shortName(team && team.name)[0].toUpperCase(), 'aria-hidden': 'true' });
    el.style.background = 'radial-gradient(circle at 35% 30%, ' + mix(c, '#ffffff', 0.25) + ', ' + mix(c, '#1a120e', 0.55) + ')';
    if (size) { el.style.width = size + 'px'; el.style.height = size + 'px'; el.style.fontSize = Math.round(size * 0.46) + 'px'; }
    return el;
  }

  /** Form body for create/edit team. Returns {el, read() -> {name,color,lead} | null (invalid)} */
  function teamForm(init) {
    const ui = CV.ui, h = ui.h;
    init = init || {};
    let color = safeColor(init.color || COLORS[0].hex);
    const nameIn = h('input', { class: 'cv-input', type: 'text', maxlength: '40', placeholder: 'e.g. Falcon', value: init.name || '', autocomplete: 'off', required: true });
    const leadIn = h('input', { class: 'cv-input', type: 'text', maxlength: '60', placeholder: 'e.g. Ali Raza', value: init.lead || '', autocomplete: 'off' });
    const err = h('div', { class: 'cv-error-text', role: 'alert', hidden: true });
    function paintPreview() { /* sleek pass: no decorative preview */ }
    const sw = h('div', { class: 'cv-tm-swatches', role: 'radiogroup', 'aria-label': 'Team colour' });
    const all = COLORS.slice();
    if (!all.some(c => c.hex.toLowerCase() === color.toLowerCase())) all.push({ hex: color, name: 'Current' });
    all.forEach(c => {
      const b = h('button', { type: 'button', class: 'cv-tm-swatch', role: 'radio', title: c.name, 'aria-label': c.name, 'aria-checked': String(c.hex.toLowerCase() === color.toLowerCase()) });
      b.style.background = c.hex;
      b.addEventListener('click', () => {
        color = c.hex;
        sw.querySelectorAll('.cv-tm-swatch').forEach(x => x.setAttribute('aria-checked', 'false'));
        b.setAttribute('aria-checked', 'true');
        paintPreview();
      });
      sw.appendChild(b);
    });
    nameIn.addEventListener('input', () => { nameIn.classList.remove('is-invalid'); err.hidden = true; paintPreview(); });
    paintPreview();
    const el = h('div', { class: 'cv-stack cv-tm-form' },
      h('label', { class: 'cv-field' }, h('span', { class: 'cv-label', text: 'Team name' }), nameIn),
      h('div', { class: 'cv-field' }, h('span', { class: 'cv-label', text: 'Colour' }), sw),
      h('label', { class: 'cv-field' }, h('span', { class: 'cv-label', text: 'Team lead' }), leadIn, h('span', { class: 'cv-hint', text: 'Shown on the team card. Optional.' })),
      err);
    return {
      el,
      showError(msg) { err.textContent = msg; err.hidden = false; },
      read() {
        const name = nameIn.value.trim().replace(/\s+/g, ' ');
        if (!name) { nameIn.classList.add('is-invalid'); err.textContent = 'Give the team a name.'; err.hidden = false; nameIn.focus(); return null; }
        return { name, color, lead: leadIn.value.trim() };
      },
    };
  }

  /** Open the create/edit modal. o: {team?} -> Promise<team row | null> */
  function openTeamForm(o) {
    o = o || {};
    const ui = CV.ui;
    const editing = !!o.team;
    const form = teamForm(o.team);
    return new Promise(resolve => {
      let result = null;
      ui.modal({
        title: editing ? 'Edit ' + ui.teamLabel(o.team.name) : 'New team', size: 'sm', body: form.el,
        actions: [
          { label: 'Cancel', kind: 'ghost' },
          {
            label: editing ? 'Save changes' : 'Create team', kind: 'primary', icon: editing ? 'check' : 'plus',
            onClick: async () => {
              const v = form.read();
              if (!v) return false;
              try {
                const res = editing ? await CV.api.patch('/api/teams/' + encodeURIComponent(o.team.id), v) : await CV.api.post('/api/teams', v);
                result = (res && (res.team || res.row)) || res || v;
                return true;
              } catch (e) {
                form.showError(e.status === 409 ? 'A team with that name already exists.' : (e.message || 'Could not save the team.'));
                return false;
              }
            },
          },
        ],
        onClose: () => resolve(result),
      });
    });
  }

  CV.tmKit = { css, COLORS, gradient, teamArt, emblem, teamForm, openTeamForm, safeColor, shortName, mix };

  /* ---------- page ---------- */
  /** Team card. wk = this week's board row {views, subs, uploads} (or null), rank = 1-based place this week,
   *  top = best views this week (bar length). Teams without channels render muted. */
  /** Team card (design 2): colour header in the team's colour with "#N this week", serif name and the
   *  team's top channel bubbles; body = views this week · uploads this week · subscribers. Empty teams muted. */
  function teamCard(t, wk, rank, chans) {
    const ui = CV.ui, h = ui.h;
    const members = t.members != null ? t.members : (t.member_keys != null ? t.member_keys : t.keys);
    const n = Number(members) || 0, ch = Number(t.channels) || 0;
    const v = wk ? Number(wk.views) || 0 : 0, up = wk ? Number(wk.uploads) || 0 : 0;
    const empty = ch === 0;
    const head = h('div', { class: 'cv-tm3-head', style: { background: gradient(t.color) } },
      h('div', { class: 'cv-tm3-headtext' },
        h('div', { class: 'cv-tm3-rank', text: empty ? 'No channels yet' : (v > 0 ? '#' + rank + ' this week' : 'Quiet this week') }),
        h('div', { class: 'cv-tm3-name cv-ellipsis', text: shortName(t.name) })),
      h('div', { class: 'cv-tm3-bubbles' }, ...(chans || []).slice(0, 3).map(c => h('span', { class: 'cv-tm3-bubble', title: c.title || '' }, ui.avatar(c.avatar, c.title, 26)))));
    const stat = (val, lbl) => h('div', { class: 'cv-tm3-stat' }, h('div', { class: 'cv-tm3-val cv-num', text: val }), h('div', { class: 'cv-tm3-lbl', text: lbl }));
    const card = h('a', { class: 'cv-tm3' + (empty ? ' is-empty' : '') + (rank === 1 && v > 0 ? ' is-first' : ''), href: '#/teams/' + encodeURIComponent(t.id), 'aria-label': ui.teamLabel(t.name) + ', open team' },
      head,
      h('div', { class: 'cv-tm3-body' },
        stat(empty ? '—' : '+' + ui.fmtNum(v), 'views · week'),
        stat(empty ? '—' : ui.fmtInt(up), 'uploads · week'),
        stat(ui.fmtNum(t.subs || 0), 'subscribers')),
      h('div', { class: 'cv-tm3-foot', text: ui.fmtInt(ch) + (ch === 1 ? ' channel' : ' channels') + ' · ' + n + (n === 1 ? ' key' : ' keys') + (t.lead ? ' · Lead ' + t.lead : '') }));
    return card;
  }

  async function render(el) {
    css();
    const ui = CV.ui, h = ui.h;
    if (CV.isAdmin && !CV.isAdmin()) {
      el.appendChild(h('div', { class: 'cv-card' }, ui.empty({ icon: 'lock', title: 'Admins only', text: 'Your key can only see your team\'s channels.', action: { label: 'Back to overview', href: '#/overview', icon: 'home' } })));
      return;
    }
    const newBtn = ui.button('New team', { kind: 'primary', icon: 'plus', onClick: () => createTeam() });
    const subEl = h('p', { class: 'cv-lead cv-tm-lead', text: 'Who looks after which channels.' });
    const header = h('div', { class: 'cv-tm-top' }, subEl, newBtn);
    // Banner: this week's top 3 teams on a podium (views gained this week, from the Overview board)
    const heroEl = ui.banner({ tone: 'terracotta', italic: 'Who\'s winning', sub: 'this week.', bold: 'week' });
    el.appendChild(heroEl);
    el.appendChild(header);
    const weekBoard = CV.api.get('/api/overview').then(o => ((o && o.teamBoard) || {}).week || null).catch(() => null);
    /** rows: [{id, name, v}] best first -> podium node (2nd · 1st · 3rd), or null when nothing gained */
    function podium(rows) {
      rows = rows.filter(t => Number(t.v) > 0).slice(0, 3);
      if (!rows.length) return null;
      const step = (t, place) => !t ? h('div', { class: 'cv-bn-step is-' + place, 'aria-hidden': 'true' }) :
        h('div', { class: 'cv-bn-step is-' + place },
          h('a', { class: 'cv-bn-step-name', href: '#/teams/' + encodeURIComponent(t.id), title: ui.teamLabel(t.name) + ' · +' + ui.fmtNum(t.v) + ' views', text: shortName(t.name) }),
          h('div', { class: 'cv-bn-block', text: String(place) }));
      return h('div', { class: 'cv-bn-podium' }, step(rows[1], 2), step(rows[0], 1), step(rows[2], 3));
    }
    async function drawPodium(teams) {
      let rows = null;
      const week = await weekBoard;
      if (!el.isConnected) return;
      if (week && week.length) rows = week.map(t => ({ id: t.id, name: t.name, v: Number(t.views) || 0 }));
      else if (teams.some(t => t.views28 != null)) rows = teams.map(t => ({ id: t.id, name: t.name, v: Number(t.views28) || 0 })).sort((a, b) => b.v - a.v);
      heroEl.setArt(rows ? podium(rows) : null);
    }
    const body = h('div', { class: 'cv-tm-body' });
    el.appendChild(body);

    async function createTeam() {
      const t = await openTeamForm();
      if (!t) return;
      ui.toast(ui.teamLabel(t.name) + ' created', 'success');
      if (t.id) CV.go('/teams/' + encodeURIComponent(t.id)); else load();
    }

    async function load() {
      const sk = h('div', { class: 'cv-tm-grid', 'aria-busy': 'true', 'aria-label': 'Loading teams' });
      for (let i = 0; i < 3; i++) sk.appendChild(h('span', { class: 'cv-skel cv-tm-card-skel' }));
      body.replaceChildren(sk);
      let teams;
      try { teams = CV.api.list(await CV.api.get('/api/teams'), 'teams'); }
      catch (e) { if (e.status === 401) return; body.replaceChildren(h('div', { class: 'cv-card' }, ui.errorState(e, load))); return; }
      if (!el.isConnected) return;
      drawPodium(teams);
      if (!teams.length) {
        body.replaceChildren(h('div', { class: 'cv-card' }, ui.empty({ icon: 'users', title: 'No teams yet', text: 'Make a team, then hand out team keys.', action: { label: 'New team', icon: 'plus', onClick: createTeam } })));
        return;
      }
      // Order = this week's views gained (same board as the Overview), teams without channels last.
      const week = (await weekBoard) || [];
      if (!el.isConnected) return;
      const wk = new Map(week.map(r => [r.id, r]));
      const wv = t => Number((wk.get(t.id) || {}).views) || 0;
      teams.sort((a, b) => ((Number(a.channels) || 0) === 0) - ((Number(b.channels) || 0) === 0) || wv(b) - wv(a) || (b.channels || 0) - (a.channels || 0) || String(a.name).localeCompare(String(b.name)));
      // Each team's top 3 channels (by subscribers) for the header bubbles.
      const byTeam = new Map();
      try {
        const chs = CV.api.list(await CV.api.get('/api/channels'), 'channels');
        chs.slice().sort((a, b) => (Number(b.subs) || 0) - (Number(a.subs) || 0)).forEach(c => {
          if (!c.team_id) return;
          const l = byTeam.get(c.team_id) || []; if (l.length < 3) l.push(c); byTeam.set(c.team_id, l);
        });
      } catch (e) { /* bubbles are optional */ }
      if (!el.isConnected) return;
      const tot = teams.reduce((s, t) => ({ ch: s.ch + (Number(t.channels) || 0), subs: s.subs + (Number(t.subs) || 0) }), { ch: 0, subs: 0 });
      if (subEl) subEl.textContent = teams.length + (teams.length === 1 ? ' team look' : ' teams look') + ' after ' + ui.fmtInt(tot.ch) + ' channels and ' + ui.fmtNum(tot.subs) + ' subscribers. Ranked by views this week.';
      const grid = h('div', { class: 'cv-tm3-grid' });
      teams.forEach((t, i) => grid.appendChild(teamCard(t, wk.get(t.id) || null, i + 1, byTeam.get(t.id))));
      body.replaceChildren(grid);
    }
    await load();
  }

  CV.pages.teams = { title: 'Teams', render };
})();
