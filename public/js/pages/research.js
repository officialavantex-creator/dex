/* Research page (#/research?n=<niche>):
   scoreboard (does copying work) · title check bar · outliers this week · topics we are missing · our hits to repeat ·
   slipping channels · hit openings · copy tracker. Numbers: lib/radar.js (daily). Admin assigns to teams; a team takes tasks. */
(function () {
  'use strict';
  const CV = window.CV = window.CV || {};
  CV.pages = CV.pages || {};

  function assetVersion() {
    const tags = document.querySelectorAll('script[src*="?v="]'); // scripts only: the favicon link has its own ?v=
    for (let i = 0; i < tags.length; i++) {
      const m = /[?&]v=([^&#]+)/.exec(tags[i].getAttribute('src') || tags[i].getAttribute('href') || '');
      if (m) return decodeURIComponent(m[1]);
    }
    return String(Math.floor(Date.now() / 86400000));
  }
  function ensureCss() {
    if (document.querySelector('link[data-cv-rs-css]')) return;
    const l = document.createElement('link');
    l.rel = 'stylesheet'; l.href = 'css/pages/research.css?v=' + encodeURIComponent(assetVersion()); l.setAttribute('data-cv-rs-css', '1');
    document.head.appendChild(l);
  }

  const lift = x => (x == null ? '—' : (Math.round(x * 10) / 10) + 'x');
  const tone = x => (x == null ? '' : x >= 1.15 ? ' is-up' : x <= 0.85 ? ' is-down' : '');
  const nk = s => String(s || '').trim().toLowerCase().replace(/\s+/g, ' ');

  /* Example data for the preview a brand-new workspace sees (no niche yet). Everything here is made up:
     a fictional niche, fictional channels and videos, no thumbnails, no ids of real videos. Same shape as
     GET /api/research/niche, so the preview is drawn by the same code as the real page. */
  function sampleNiche() {
    const now = Date.now(), T1 = 'ex_t1', T2 = 'ex_t2';
    const ov = (id, title, chTitle, days, views, score, extra) => Object.assign({ id, title, chTitle, days, views, score, noThumb: true, hue: (id.charCodeAt(id.length - 1) * 47) % 360, done: false, teams: [] }, extra || {});
    return {
      key: 'classic cars', label: 'Classic cars', ai: false, own_niches: [], own_all: [],
      teamNames: { ex_t1: 'Falcon', ex_t2: 'Harbor' },
      competitors: ['Oakline Garage', 'Chrome and Canvas', 'Shed Find Stories', 'Old Iron Workshop', 'Sunday Drive Memories'].map((title, i) => ({ id: 'ex_c' + i, title, avatar: null, error: null })),
      stats: { totals: { scored: 488 } },
      compare: { proven: { tracked: [
        { id: 'ex_k1', source: 'assign', team_id: T1, title: 'We Bought the Cheapest Mustang We Could Find', channel: 'Garage Legends', days: 9, status: 'hit', score: 3.4 },
        { id: 'ex_k2', source: 'assign', team_id: T2, title: 'This Barn Hid a 1967 Corvette for 30 Years', channel: 'Piston Stories', days: 8, status: 'hit', score: 2.6 },
        { id: 'ex_k3', source: 'assign', team_id: T1, title: 'Top 10 Classic Car Facts', channel: 'Hubcap Hall', days: 12, status: 'flop', score: 0.3 },
        { id: 'ex_k4', source: 'assign', team_id: T2, title: 'Nobody Wants This $2,000 Beetle', channel: 'Vintage Wheels Daily', days: 3, status: 'waiting', score: null }] } },
      radar: {
        at: new Date(now - 6 * 3600000).toISOString(),
        score: { copies: 18, rate: 39, normalRate: 12, extraViews: 1900000, revenue: 4650 },
        outliers: [
          ov('ex_v0', 'This $900 Junkyard Porsche Still Runs', 'Old Iron Workshop', 1, 61000, 4.6, { early: true }),
          ov('ex_v1', 'We Found 40 Classic Cars Hidden in One Barn', 'Shed Find Stories', 2, 412000, 9.4),
          ov('ex_v2', 'The Cheapest V8 Muscle Car You Can Still Buy', 'Chrome and Canvas', 5, 286000, 6.1, { teams: [T1] }),
          ov('ex_v3', 'Abandoned 1950s Gas Station Full of Cars', 'Oakline Garage', 6, 198000, 5.3),
          ov('ex_v4', 'This Beetle Has a Porsche Engine Inside', 'Sunday Drive Memories', 9, 154000, 4.0, { done: true })],
        topics: [
          { name: 'Barn finds', hits: 7, ours: 0, avg: 5.8, teams: [] },
          { name: 'Junkyard rescues', hits: 5, ours: 0, avg: 4.4, teams: [] },
          { name: 'Cheapest muscle cars', hits: 6, ours: 1, ourFlops: 1, avg: 3.9, teams: [] },
          { name: 'Engine swaps', hits: 4, ours: 0, avg: 3.2, teams: [] },
          { name: 'Forgotten car brands', hits: 3, ours: 0, avg: 2.9, teams: [] }],
        topicsAll: 11,
        formats: [
          { template: 'We Found [N] [Cars] Hidden in [Place]', n: 10, hitRate: 70, lift: 5.3, recent: 5, trend: 2.5, ours: 0 },
          { template: 'This $[Price] [Car] Still Runs', n: 3, hitRate: 100, lift: 4.7, recent: 0, trend: null, ours: 0 },
          { template: 'Why Nobody [Verb] These [Cars] Anymore', n: 5, hitRate: 40, lift: 2.2, recent: 4, trend: 9, ours: 0 }],
        ourHits: [
          { id: 'ex_h1', title: 'Our $1,500 Mustang Project Is Done', chTitle: 'Garage Legends', team_id: T1, days: 5, score: 6.2, teams: [] },
          { id: 'ex_h2', title: 'The Car My Grandfather Never Sold', chTitle: 'Piston Stories', team_id: T2, days: 9, score: 4.8, teams: [] },
          { id: 'ex_h3', title: 'Driving a 1959 Cadillac for a Week', chTitle: 'Muscle Car Minute', team_id: T1, days: 12, score: 3.5, teams: [] }],
        slipping: [
          { title: 'Retro Ride Review', team_id: T2, recent: 0.3, idle: null, spark: [1.1, 0.9, 1.2, 0.4, 0.3, 0.25] },
          { title: 'Hubcap Hall', team_id: T1, recent: 0.4, idle: null, spark: [0.8, 1, 0.7, 0.4, 0.35, 0.3] },
          { title: 'Vintage Wheels Daily', team_id: T2, recent: null, idle: 9, spark: [1, 0.9, 1.1, 1] }],
      },
      openings: [
        { chTitle: 'Shed Find Stories', score: 9.4, text: 'Behind this door are forty classic cars nobody has touched since 1982. The owner had one rule: we could only start one of them…' },
        { chTitle: 'Chrome and Canvas', score: 6.1, text: 'This V8 cost less than a new phone. The seller told us why, and it was not the reason we expected.' }],
    };
  }
  // The preview never talks to the server: inside it every call is refused before it leaves the page.
  const refuse = () => Promise.reject(new Error('This is an example.'));
  const NO_API = { get: refuse, post: refuse, patch: refuse, put: refuse, del: refuse, list: () => [], mock: true };

  CV.pages.research = {
    title: 'Research',
    async render(el, params) {
      const ui = CV.ui, h = ui.h;
      let api = CV.api;   // swapped for NO_API while the example preview is drawn
      ensureCss();
      const rerender = q => CV.pages.research.render(el.replaceChildren() || el, { query: q || (params.query || {}) });
      const copy = (s, msg) => { (ui.copyText ? ui.copyText(s) : navigator.clipboard.writeText(s)); ui.toast(msg || 'Copied', 'success'); };
      // learning loop: every title the team takes from here is remembered, then matched to the upload (Proven for you)
      const track = (title, source) => { if (key) api.post('/api/research/used', { niche: key, title, source }).catch(() => {}); };
      const card = (cls, ...kids) => h('section', { class: 'cv-rs-card ' + (cls || '') }, ...kids);
      const head = (text, ...right) => h('div', { class: 'cv-rs-head' }, h('h3', { text }), ...right);

      const root = h('div', { class: 'cv-rs' }, ui.skeleton('list', 4));
      el.appendChild(root);
      let list;
      try { list = await api.get('/api/research'); } catch (e) { root.replaceChildren(ui.errorState(e, () => rerender())); return; }
      const admin = list.admin !== false && CV.isAdmin();
      const niches = list.niches || [];
      const want = nk(params.query && params.query.n);
      const cur = niches.find(n => n.key === want) || (!want && niches[0]) || null;

      /* ---------- top bar ---------- */
      // Niche tabs, always visible
      const tabs = h('nav', { class: 'cv-rs-tabs', 'aria-label': 'Niches' },
        niches.map(n => {
          const on = !!cur && n.key === cur.key;
          return h('a', { class: 'cv-rs-tab' + (on ? ' is-on' : ''), href: '#/research?n=' + encodeURIComponent(n.key), 'aria-current': on ? 'page' : null },
            h('span', { text: n.label }), h('small', { text: String(n.competitors) }));
        }),
        admin ? h('button', { type: 'button', class: 'cv-rs-tab is-add', html: ui.icon('plus', { size: 13 }) + '<span>New niche</span>', onClick: () => addDialog(null) }) : null);
      const top = h('div', { class: 'cv-rs-top' }, h('h1', { class: 'cv-rs-title', text: 'Research' }), tabs);

      /* ---------- add competitors ---------- */
      function addDialog(niche) {
        const nicheIn = h('input', { class: 'cv-input', type: 'text', placeholder: 'Tiny homes', maxlength: '60', list: 'cv-rs-niches', 'aria-label': 'Niche' });
        const dl = h('datalist', { id: 'cv-rs-niches' }, [...new Set(niches.map(n => n.label).concat(list.ownNiches || []))].map(v => h('option', { value: v })));
        const urls = h('textarea', { class: 'cv-input cv-rs-urls', rows: '4', placeholder: 'Channel links, one per line', 'aria-label': 'Channel links' });
        const note = h('p', { class: 'cv-rs-mute' });
        const m = ui.modal({
          title: niche ? 'Add competitors' : 'New niche', size: 'sm',
          body: h('div', { class: 'cv-stack' }, niche ? null : h('label', { class: 'cv-rs-lbl' }, 'Niche', nicheIn, dl), h('label', { class: 'cv-rs-lbl' }, 'Competitor channels', urls), note),
          actions: [
            { label: 'Cancel', kind: 'ghost' },
            { label: 'Add', kind: 'primary', onClick: async () => {
              const n = (niche || nicheIn.value).trim();
              const links = urls.value.split(/[\s,]+/).map(s => s.trim()).filter(Boolean).slice(0, 10);
              if (!n) { ui.toast('Type a niche first.', 'warn'); return false; }
              if (!links.length) { ui.toast('Paste a channel link.', 'warn'); return false; }
              let ok = 0; const bad = [];
              for (let i = 0; i < links.length; i++) {
                note.textContent = 'Reading ' + (i + 1) + ' of ' + links.length + '…';
                try { await CV.api.post('/api/research/competitors', { niche: n, url: links[i] }); ok++; }
                catch (e) { bad.push(e.message); }
              }
              if (ok) ui.toast(ok + ' added', 'success');
              if (bad.length) ui.toast(bad[0], 'error');
              if (!ok) { note.textContent = 'Nothing added.'; return false; }
              const target = '#/research?n=' + encodeURIComponent(nk(n));
              if (location.hash === target) rerender({ n: nk(n) }); else location.hash = target;
            } },
          ],
        });
        m.el.classList.add('cv-rs-modal');
        setTimeout(() => (niche ? urls : nicheIn).focus(), 30);
      }

      // A workspace without a niche: a short call to action, and under it the real dashboard drawn with example data.
      const preview = !cur && !want;
      const key = preview ? null : (cur ? cur.key : want);
      let d;
      if (preview) { d = sampleNiche(); api = NO_API; }
      else { try { d = await api.get('/api/research/niche', { key }); } catch (e) { root.replaceChildren(top, ui.errorState(e)); return; } }
      const st = d.stats, b = d.brief, cmp = d.compare, plan = d.plan;

      /* competitors strip */
      const strip = h('div', { class: 'cv-rs-strip' }, h('span', { class: 'cv-rs-mute', text: d.competitors.length + ' competitors' }),
        h('div', { class: 'cv-rs-faces' }, d.competitors.map(c => {
          const face = h('span', { class: 'cv-rs-face' + (c.error ? ' has-error' : ''), title: c.title + (c.error ? ' · could not read' : '') }, ui.avatar(c.avatar, c.title, 30));
          if (admin && !preview) {
            const x = h('button', { type: 'button', class: 'cv-rs-facex', 'aria-label': 'Remove ' + c.title, html: ui.icon('x', { size: 11 }) });
            x.addEventListener('click', async () => {
              if (!(await ui.confirm({ title: 'Remove ' + c.title + '?', message: 'It leaves this study.', confirmLabel: 'Remove', danger: true }))) return;
              try { await api.del('/api/research/competitors/' + c.id); rerender({ n: key }); } catch (e) { ui.toast(e.message, 'error'); }
            });
            face.appendChild(x);
          }
          return face;
        })),
        admin && !preview ? ui.button('Add', { icon: 'plus', kind: 'ghost', size: 'sm', onClick: () => addDialog(d.label) }) : null);
      if (!preview) top.appendChild(strip);


      const R = d.radar;
      if (!st || !st.totals || !st.totals.scored || !R) {
        root.replaceChildren(top, card('cv-rs-empty', ui.empty({ icon: 'clock', title: 'Not enough videos yet', text: admin ? 'Add more competitors.' : 'Check back tomorrow.' })));
        return;
      }

      /* ---------- teams (admin assigns to a team; a team member takes it for their own team) ---------- */
      // team names load once per visit; tags fill in when they arrive
      const teamNames = preview ? d.teamNames : (CV._rsTeams || {});
      const teamsReady = !preview && admin && !CV._rsTeams ? api.get('/api/teams').then(r => { api.list(r, 'teams').forEach(t => { teamNames[t.id] = t.name; }); CV._rsTeams = teamNames; }).catch(() => {}) : Promise.resolve();
      const myTeam = CV.session && CV.session.key && CV.session.key.team_id;
      const tname = id => { const sp = h('span', { text: teamNames[id] ? ui.teamLabel(teamNames[id]) : '' }); if (!teamNames[id]) teamsReady.then(() => { sp.textContent = teamNames[id] ? ui.teamLabel(teamNames[id]) : 'Team'; }); return sp; };
      const teamTag = id => (!admin ? h('span', { class: 'cv-rs-tm', text: id === myTeam ? 'Your team' : 'Taken' }) : h('span', { class: 'cv-rs-tm' }, tname(id)));
      const dot = () => h('span', { text: ' · ' });
      // assign: {kind, title, ref, match} -> one team. Returns a button (or the team tags when already taken)
      function assignCtl(task, teams) {
        teams = teams || [];
        if (!admin && teams.includes(myTeam)) return teamTag(myTeam);
        const wrap = h('span', { class: 'cv-rs-asg' }, ...(admin ? teams.map(teamTag) : []));
        const btn = ui.button(admin ? 'Assign' : 'Take it', { kind: 'ghost', size: 'sm' });
        btn.classList.add('cv-rs-asgbtn');
        btn.addEventListener('click', async () => {
          let team = null;
          if (admin) {
            await teamsReady;
            const ids = Object.keys(teamNames);
            if (!ids.length) { ui.toast('Make a team first (Teams page).', 'warn'); return; }
            team = await pickTeam(ids, task.title);
            if (!team) return;
          }
          try {
            await ui.busy(btn, () => api.post('/api/research/assign', Object.assign({ niche: key, team_id: team }, task)));
            ui.toast(admin ? 'Sent to ' + ui.teamLabel(teamNames[team] || 'team') : 'It is yours. ' + ((CV.brand && CV.brand.name) || 'The app') + ' checks it after upload.', 'success');
            rerender({ n: key });
          } catch (e) { ui.toast(e.message, 'error'); }
        });
        if (!admin && teams.length) wrap.appendChild(h('span', { class: 'cv-rs-tm is-dim', text: 'Taken' }));
        wrap.appendChild(btn);
        return wrap;
      }
      function pickTeam(ids, title) {
        return new Promise(res => {
          let done = false;
          const sel = h('select', { class: 'cv-select', 'aria-label': 'Team' }, ids.map(id => h('option', { value: id, text: ui.teamLabel(teamNames[id]) })));
          const m = ui.modal({
            title: 'Assign to a team', size: 'sm',
            body: h('div', { class: 'cv-stack' }, h('p', { class: 'cv-rs-mute', text: title }), sel),
            actions: [{ label: 'Cancel', kind: 'ghost', onClick: () => { done = true; res(null); } }, { label: 'Assign', kind: 'primary', onClick: () => { done = true; res(sel.value); } }],
          });
          const obs = new MutationObserver(() => { if (!document.body.contains(m.el)) { obs.disconnect(); if (!done) res(null); } });
          obs.observe(document.body, { childList: true, subtree: true });
        });
      }
      const x = n => (n == null ? '—' : (Math.round(n * 10) / 10) + '×');
      const thumb = v => h('a', { class: 'cv-rs-th', href: v.noThumb ? null : 'https://www.youtube.com/watch?v=' + v.id, target: '_blank', rel: 'noopener noreferrer', style: v.noThumb ? 'background:linear-gradient(135deg,hsl(' + (v.hue || 20) + ',35%,32%),hsl(' + (v.hue || 20) + ',45%,58%))' : null },
        v.noThumb ? null : h('img', { src: 'https://i.ytimg.com/vi/' + v.id + '/mqdefault.jpg', alt: '', loading: 'lazy' }));
      const ago = dd => (dd == null ? '' : dd === 0 ? 'today' : dd === 1 ? '1 day' : dd + ' days');

      /* ---------- 1. scoreboard: does copying from here work? ---------- */
      const S = R.score || {};
      const kpi = (big, small, extra) => h('div', { class: 'cv-rs-kpi' }, h('b', null, big, extra ? h('em', { text: extra }) : null), h('span', { text: small }));
      const score = h('div', { class: 'cv-rs-kpis' },
        kpi(String(S.copies || 0), 'topics copied · 30 days'),
        kpi(S.rate == null ? '—' : S.rate + '%', S.rate == null ? 'hit rate shows after 3 uploads' : 'of copies became hits', S.normalRate != null ? 'vs ' + S.normalRate + '% normal' : null),
        kpi(S.extraViews ? '+' + ui.fmtNum(S.extraViews) : '0', 'extra views from copies'),
        kpi(S.revenue != null ? '$' + ui.fmtInt(S.revenue) : '—', S.revenue != null ? 'est. revenue from copies' : 'revenue (needs niche RPM)'));

      /* ---------- title check: one bar ---------- */
      const tIn = h('input', { class: 'cv-rs-tin2', type: 'text', maxlength: '150', placeholder: 'Check a title before upload…', 'aria-label': 'Title to check' });
      const tBtn = ui.button('Check', { kind: 'primary', size: 'sm' });
      const tOut = h('div', { class: 'cv-rs-tout2' });
      async function runCheck() {
        const title = tIn.value.trim();
        if (preview) return;
        if (title.length < 5) { ui.toast('Type a full title first.', 'warn'); return; }
        try {
          const r = await ui.busy(tBtn, () => api.post('/api/research/check', { niche: key, title }));
          track(title, 'check');
          const sc = Math.max(1, Math.min(10, r.score));
          tOut.replaceChildren(
            h('div', { class: 'cv-rs-score' + (sc >= 7 ? ' is-up' : sc <= 4 ? ' is-down' : '') },
              h('div', { class: 'cv-rs-ring', style: '--p:' + sc * 10 }, h('b', { text: String(sc) }), h('small', { text: '/10' })),
              h('p', { text: r.verdict })),
            h('div', { class: 'cv-rs-betters' }, (r.better || []).slice(0, 5).map(s => {
              const b = h('button', { type: 'button', class: 'cv-rs-better', html: ui.icon('copy', { size: 13 }) + ui.esc(s) });
              b.addEventListener('click', () => { copy(s); track(s, 'copy'); });
              return b;
            })));
        } catch (e) { tOut.replaceChildren(h('p', { class: 'cv-rs-err', text: e.message })); }
      }
      tBtn.addEventListener('click', runCheck);
      tIn.addEventListener('keydown', e => { if (e.key === 'Enter') runCheck(); });
      const checker = h('div', null, h('div', { class: 'cv-rs-chk' }, ui.icon ? h('i', { class: 'cv-rs-chki', html: ui.icon('search', { size: 16 }) }) : null, tIn, tBtn), tOut);

      /* ---------- 2. outliers this week ---------- */
      const outs = R.outliers || [];
      const outCard = card('cv-rs-out', head('Outliers this week', h('span', { class: 'cv-rs-mute', text: 'competitors ≥ 3× their normal · last 14 days' }), h('span', { class: 'cv-rs-pill2', text: outs.length + ' found' })),
        outs.length ? h('div', { class: 'cv-rs-list' }, outs.map(v => h('div', { class: 'cv-rs-li' }, thumb(v),
          h('div', { class: 'cv-rs-lt' }, h('b', { title: v.title }, v.early ? h('em', { class: 'cv-rs-early', title: 'Caught early: far ahead of what this channel usually has at the same age', text: 'EARLY' }) : null, v.title), h('span', { text: v.chTitle + ' · ' + ago(v.days) + ' · ' + ui.fmtNum(v.views) + ' views' })),
          h('em', { class: 'cv-rs-mult', text: x(v.score) }),
          v.done ? h('span', { class: 'cv-rs-tm is-dim', text: 'Done by us' }) : assignCtl({ kind: 'outlier', title: v.title, ref: v.id }, v.teams)))) : h('p', { class: 'cv-rs-mute', text: 'Nothing above 3× in the last 14 days.' }));

      /* ---------- 3. topics we're missing ---------- */
      const tps = R.topics || [];
      const maxAvg = Math.max(1, ...tps.map(t => t.avg || 0));
      const topCard = card('cv-rs-tops', head('Topics we’re missing', h('span', { class: 'cv-rs-pill2', text: String(tps.length) }),
          admin ? (() => { const b = ui.button('', { icon: 'sparkle', kind: 'ghost', size: 'sm', title: 'Find topics again with Claude' }); b.addEventListener('click', async () => { ui.toast('Claude is sorting the hits… about a minute', 'info'); try { await ui.busy(b, () => api.post('/api/research/topics', { niche: key })); rerender({ n: key }); } catch (e) { ui.toast(e.message, 'error'); } }); if (!d.ai) b.disabled = true; return b; })() : null),
        tps.length ? h('div', { class: 'cv-rs-list' }, tps.map(t => h('div', { class: 'cv-rs-li is-topic' },
          h('div', { class: 'cv-rs-lt' }, h('b', { text: t.name }), h('span', { title: t.example ? 'Best: ' + t.example.title : null, text: t.hits + ' competitor hits · ' + (t.ours ? t.ours + ' ours' + (t.ourFlops ? ' (flop)' : '') : '0 ours') })),
          h('span', { class: 'cv-rs-bar' }, h('i', { style: 'width:' + Math.round((t.avg / maxAvg) * 100) + '%' })),
          h('em', { class: 'cv-rs-mult is-sm', text: x(t.avg) }),
          assignCtl({ kind: 'topic', title: t.name, ref: t.example ? t.example.id : null, match: t.match }, t.teams)))) : h('p', { class: 'cv-rs-mute', text: R.topicsAll ? 'We already cover every hit topic.' : admin ? 'Press ✦ to find the topics.' : 'Not ready yet.' }));

      /* ---------- title formats: skeletons that win, rising or not, do we use them ---------- */
      const fm = R.formats || [];
      const trendPill = f => f.recent === 0 ? h('span', { class: 'cv-rs-pill2', text: 'quiet' })
        : f.trend >= 9 ? h('span', { class: 'cv-rs-pill2 is-up', text: 'new' })
        : f.trend >= 1.5 ? h('span', { class: 'cv-rs-pill2 is-up', text: '↑ ' + x(f.trend) })
        : f.trend != null && f.trend < 0.7 ? h('span', { class: 'cv-rs-pill2 is-down', text: '↓ cooling' }) : null;
      const fmCard = card('cv-rs-fm', head('Title formats that win', h('span', { class: 'cv-rs-mute', text: 'vs the niche’s normal' })),
        fm.length ? h('div', { class: 'cv-rs-list' }, fm.map(f => {
          const cp = h('button', { type: 'button', class: 'cv-icon-btn', title: 'Copy format', 'aria-label': 'Copy format', html: ui.icon('copy', { size: 13 }) });
          cp.addEventListener('click', () => copy(f.template, 'Format copied'));
          return h('div', { class: 'cv-rs-li is-topic' },
            h('div', { class: 'cv-rs-lt' }, h('b', { class: 'cv-rs-fmt', text: f.template }),
              h('span', { title: f.example ? 'Best: ' + f.example.title : null, text: 'used ' + f.n + '× · ' + f.hitRate + '% hits · ' + (f.ours ? 'we used it ' + f.ours + '×' : 'we never used it') })),
            trendPill(f), h('em', { class: 'cv-rs-mult is-sm', text: x(f.lift) }), cp);
        })) : h('p', { class: 'cv-rs-mute', text: admin ? 'Press ✦ on “Topics” to find the formats.' : 'Not ready yet.' }));

      /* ---------- 4. our hits to repeat ---------- */
      const oh = R.ourHits || [];
      const ohCard = card('cv-rs-oh', head('Our hits to repeat'),
        oh.length ? h('div', { class: 'cv-rs-list' }, oh.map(v => h('div', { class: 'cv-rs-li' },
          h('div', { class: 'cv-rs-lt' }, h('b', { title: v.title, text: v.title }), h('span', null, v.chTitle || '', admin && v.team_id ? dot() : null, admin && v.team_id ? tname(v.team_id) : null, ' · ' + ago(v.days))),
          h('em', { class: 'cv-rs-mult is-sm', text: x(v.score) }),
          assignCtl({ kind: 'ours', title: v.title, ref: v.id }, v.teams)))) : h('p', { class: 'cv-rs-mute', text: 'No 2× video in the last 30 days.' }));

      /* ---------- 5. slipping channels ---------- */
      const sl = R.slipping || [];
      const spark = vals => h('span', { class: 'cv-rs-spark' }, (vals || []).slice(-8).map(v => h('i', { class: v < 0.5 ? 'is-lo' : '', style: 'height:' + Math.max(8, Math.round(Math.min(1.5, v) / 1.5 * 100)) + '%' })));
      const slCard = card('cv-rs-sl', head('Slipping', sl.length ? h('span', { class: 'cv-rs-pill2 is-down', text: sl.length + ' channel' + (sl.length === 1 ? '' : 's') }) : null),
        sl.length ? h('div', { class: 'cv-rs-list' }, sl.slice(0, 8).map(c => h('div', { class: 'cv-rs-li' },
          h('div', { class: 'cv-rs-lt' }, h('b', { text: c.title }), h('span', null, admin && c.team_id ? tname(c.team_id) : null, admin && c.team_id ? dot() : null, [c.recent != null ? 'last 5 at ' + x(c.recent) + ' normal' : null, c.idle ? 'no upload ' + c.idle + ' days' : null].filter(Boolean).join(' · '))),
          c.idle && c.recent == null ? h('span', { class: 'cv-rs-tm is-dim', text: 'idle' }) : spark(c.spark)))) : h('p', { class: 'cv-rs-mute', text: 'All channels are fine.' }),
        sl.length && tps.length ? h('p', { class: 'cv-rs-mute cv-rs-tip', text: 'Give them a topic from “Missing”.' }) : null);

      /* ---------- 6. hit openings (real first seconds) ---------- */
      const ops = d.openings || [];
      const opCard = card('cv-rs-op', head('Hit openings', h('em', { class: 'cv-rs-nx', text: 'NexLev' })),
        ops.length ? h('div', { class: 'cv-rs-ops' }, ops.slice(0, 3).map(o => {
          const b = h('button', { type: 'button', class: 'cv-rs-open', title: 'Copy' }, h('span', { text: '“' + o.text + '”' }), h('em', { text: (o.score != null ? x(o.score) + ' · ' : '') + (o.chTitle || '') }));
          b.addEventListener('click', () => copy(o.text));
          return b;
        })) : h('p', { class: 'cv-rs-mute', text: 'Updates every week from the biggest hits.' }));

      /* ---------- copy tracker ---------- */
      const tracked = ((cmp && cmp.proven && cmp.proven.tracked) || []).filter(t => t.source === 'assign');
      const ST = { hit: ['is-h', s => 'Hit ' + x(s)], flop: ['is-f', s => 'Flop ' + x(s)], normal: ['', s => 'Normal ' + x(s)], waiting: ['', () => 'Uploaded · waiting'], not_uploaded: ['', () => 'Not made yet'] };
      const cnt = st2 => tracked.filter(t => t.status === st2).length;
      const trk = h('details', { class: 'cv-rs-trkbox' },
        h('summary', null, h('b', { text: 'Copy tracker' }), h('span', { class: 'cv-rs-mute', text: 'every task → made? → hit or flop (checked 7 days after upload)' }),
          h('span', { class: 'cv-rs-sts' }, h('em', { class: 'cv-rs-st is-h', text: cnt('hit') + ' hits' }), h('em', { class: 'cv-rs-st is-f', text: cnt('flop') + ' flops' }), h('em', { class: 'cv-rs-st', text: (cnt('waiting') + cnt('not_uploaded')) + ' waiting' }))),
        tracked.length ? h('div', { class: 'cv-rs-trks' }, tracked.slice(0, 40).map(t => {
          const del = h('button', { type: 'button', class: 'cv-icon-btn cv-rs-trkx', title: 'Take back', 'aria-label': 'Take back', html: ui.icon('x', { size: 12 }) });
          del.addEventListener('click', async () => { try { await api.del('/api/research/assign/' + t.id); rerender({ n: key }); } catch (e) { ui.toast(e.message, 'error'); } });
          return h('div', { class: 'cv-rs-trk' },
            h('b', { text: t.used || t.title }),
            h('span', null, t.team_id ? (admin ? tname(t.team_id) : 'Your team') : null, t.team_id ? dot() : null, t.channel ? t.channel + (t.days != null ? ' · ' + t.days + ' days' : '') : 'given ' + ui.timeAgo(t.at)),
            h('em', { class: 'cv-rs-st ' + ST[t.status][0], text: ST[t.status][1](t.score) }),
            t.status === 'not_uploaded' ? del : null);
        })) : h('p', { class: 'cv-rs-mute', text: 'Assign an outlier or topic to a team. It shows here.' }));

      /* ---------- admin setup (folded): which of our niches, NexLev ---------- */
      function ownDialog() {
        const all = d.own_all || [];
        const on = new Set((d.own_niches && d.own_niches.length ? d.own_niches : d.own_suggest || []).map(nk));
        const boxes = all.map(n => { const cb = h('input', { type: 'checkbox', value: n }); cb.checked = on.has(nk(n)); return h('label', { class: 'cv-rs-ck' }, cb, n); });
        ui.modal({
          title: 'Which of your niches?', size: 'sm',
          body: all.length ? h('div', { class: 'cv-rs-cks' }, boxes) : h('p', { class: 'cv-rs-mute', text: 'Set a niche on your channels first (Channels page).' }),
          actions: [{ label: 'Cancel', kind: 'ghost' }, { label: 'Save', kind: 'primary', onClick: async () => {
            const own = boxes.map(l => l.querySelector('input')).filter(c => c.checked).map(c => c.value);
            ui.toast('Reading your channels… up to a minute', 'info');
            try { await api.post('/api/research/own', { niche: key, own, refresh: true }); rerender({ n: key }); } catch (e) { ui.toast(e.message, 'error'); return false; }
          } }],
        });
      }
      if (preview) {
        /* ---------- example preview: same cards as above, dimmed, not clickable, hidden from screen readers ---------- */
        const cta = card('cv-rs-cta',
          h('i', { class: 'cv-rs-cta-ico', html: ui.icon('search', { size: 18 }) }),
          h('div', { class: 'cv-rs-cta-t' },
            h('h2', { text: admin ? 'Add your competitors' : 'Nothing yet' }),
            h('p', { text: admin ? 'Paste 5 to 15 competitor channels. This page fills up within a minute.' : 'Your admin has not set up research for your niche.' })),
          admin ? ui.button('Add competitors', { kind: 'primary', icon: 'plus', onClick: () => addDialog(null) }) : null);
        trk.open = true;
        const body = h('div', { class: 'cv-rs cv-rs-ex-body', 'aria-hidden': 'true' },
          h('div', { class: 'cv-rs-top' }, h('span', { class: 'cv-rs-tab is-on' }, h('span', { text: d.label }), h('small', { text: String(d.competitors.length) })), strip),
          score, checker,
          h('div', { class: 'cv-rs-g2' }, outCard, topCard),
          h('div', { class: 'cv-rs-g2' }, fmCard, opCard),
          h('div', { class: 'cv-rs-g2 is-even' }, ohCard, slCard),
          trk);
        body.setAttribute('inert', '');
        // belt and braces for browsers without `inert`: nothing in the example reacts, takes focus or can be typed into
        ['click', 'dblclick', 'mousedown', 'keydown', 'input', 'submit', 'toggle'].forEach(t => body.addEventListener(t, e => { e.stopPropagation(); e.preventDefault(); }, true));
        body.querySelectorAll('a, button, input, select, textarea, summary').forEach(n => { n.tabIndex = -1; n.removeAttribute('href'); n.removeAttribute('title'); if (n.tagName === 'INPUT') n.readOnly = true; });
        root.replaceChildren(top, cta, h('section', { class: 'cv-rs-ex', 'aria-label': 'Example of this page' },
          h('div', { class: 'cv-rs-ex-head' },
            h('h3', { text: 'What you will see' }),
            h('span', { class: 'cv-rs-ex-pill', text: 'Example' }),
            h('p', { text: admin ? 'This is sample data. Add your competitors to see your own.' : 'This is sample data. Your own numbers show here once your admin adds competitors.' })),
          body));
        return;
      }

      const nxLine = h('span', { class: 'cv-rs-mute', text: 'NexLev…' });
      api.get('/api/nexlev/accounts').then(r => { nxLine.textContent = 'NexLev: ' + r.totalAccounts + ' account' + (r.totalAccounts === 1 ? '' : 's') + ' · ' + r.totalLeft + ' calls left this week'; }).catch(() => { nxLine.textContent = 'NexLev'; });
      const setup = h('div', { class: 'cv-rs-setup' },
        // Connecting is for admins only (the workspace has a small cap on NexLev accounts): a plain link, the server
        // redirects to NexLev and back to #/research?nexlev=<code> (the toast for that code is shown by app.js).
        admin ? h('a', { class: 'cv-rs-link', href: '/api/nexlev/connect', text: 'Connect NexLev',
          // in mock mode this link would be a 404 page that drops the viewer out of the app
          onClick: e => { if (api.mock) { e.preventDefault(); ui.toast('Demo: NexLev is not connected here', 'info'); } } }) : null,
        admin ? h('button', { type: 'button', class: 'cv-rs-link', text: (d.own_niches || []).length ? 'Our niches: ' + d.own_niches.join(', ') : 'Pick our niches', onClick: ownDialog }) : null,
        h('span', { class: 'cv-rs-mute cv-rs-upd', text: 'Scanned ' + ui.timeAgo(R.at) + ' · every day' }));

      root.replaceChildren(top, score, checker,
        h('div', { class: 'cv-rs-g2' }, outCard, topCard),
        h('div', { class: 'cv-rs-g2' }, fmCard, opCard),
        h('div', { class: 'cv-rs-g2 is-even' }, ohCard, slCard),
        trk, setup);
    },
  };
})();
