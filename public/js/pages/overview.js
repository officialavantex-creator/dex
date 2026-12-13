/* Overview page (sleek pass): no H1. A muted lead sentence, one hero, then one content block.
   Admin: lead, hero sentence (max 2 pills), 4 tiles, "Needs you" list (max 5, centred 520px column), slim Teams strip + fastest-growing line.
   Team key: lead, hero, 3 tiles, Quick vault list (max 5 favourites, live 2FA, copy actions on hover).
   Data: GET /api/overview (+ /api/channels for team). Insights was folded in here; #/insights redirects to #/overview. */
(function () {
  'use strict';
  const CV = window.CV = window.CV || {};
  CV.pages = CV.pages || {};

  function greeting() { const hr = new Date().getHours(); return hr < 5 ? 'Good evening' : hr < 12 ? 'Good morning' : hr < 17 ? 'Good afternoon' : 'Good evening'; }
  function firstName(n) { return String(n || '').replace(/\(.*?\)/g, '').trim().split(/\s+/)[0] || 'there'; }
  const num = v => (typeof v === 'number' && isFinite(v) ? v : Number(v) || 0);
  function kindLabel(k) { return { terminated: 'Channel gone on YouTube', no_upload: 'No recent upload', sub_drop: 'Subscriber drop', twofa_off: '2FA is off', strike: 'Strike', backup_low: 'Few backup codes left', fetch_failed: 'YouTube refresh failing', review_risk: 'Review risk' }[k] || 'Alert'; }

  function lead(text) { return CV.ui.h('p', { class: 'cv-lead', text }); }
  /** Greeting + one quiet "Updated 2h ago" (2026-12-09: nothing said how old the YouTube numbers are). */
  function leadFresh(text, o) {
    const ui = CV.ui, el = lead(text), at = o && o.refreshedAt && o.refreshedAt.newest;
    if (at) el.appendChild(ui.h('span', { class: 'cv-page-sub', style: { marginLeft: '10px' }, title: 'YouTube numbers last read ' + ui.fmtDateTime(at), text: 'Updated ' + ui.timeAgo(at) }));
    return el;
  }
  /** 2026-12-09: the "28 days" numbers are a rolling window, not the calendar month, and shorter while history is. */
  function windowWords(o) {
    const d = o.windowDays == null ? 28 : num(o.windowDays);
    return d >= 28 ? 'in the last 28 days' : d > 0 ? 'since tracking began (' + d + (d === 1 ? ' day)' : ' days)') : 'since tracking began';
  }
  function greet() { return CV.ui.h('h1', { class: 'cv-greet', text: greeting() + ', ' + firstName((CV.session.key || {}).name) + '.' }); }
  function hero(title, sub, pills, cls) {
    const h = CV.ui.h;
    const list = (pills || []).filter(Boolean).slice(0, 2);
    return h('section', { class: 'cv-hero' + (cls ? ' ' + cls : '') },
      h('div', { class: 'cv-hero-body' }, h('h1', { class: 'cv-hero-title', text: title }), sub ? h('p', { class: 'cv-hero-sub', text: sub }) : null),
      list.length ? h('div', { class: 'cv-hero-pills' }, list) : null);
  }
  /** pill(icon, boldPart, rest, href) -> hero stat pill; the number is bold, the words are quiet. */
  function pill(ic, bold, rest, href) {
    const ui = CV.ui;
    return ui.h(href ? 'a' : 'span', { class: 'cv-hero-pill', href: href || null, html: ui.icon(ic) + (bold ? '<b>' + ui.esc(bold) + '</b> ' : '') + ui.esc(rest || '') });
  }
  function sectionLabel(text, link) {
    const ui = CV.ui, h = ui.h;
    let a = null;
    if (link) a = link.href ? h('a', { class: 'cv-link', href: link.href, text: link.label + ' ›' }) : h('button', { type: 'button', class: 'cv-link', text: link.label + ' ›', onClick: link.onClick });
    return h('div', { class: 'cv-section-label' }, h('span', { text }), a);
  }

  /* ---------- Gmail pool + ranking: one or two quiet lines under the tiles ---------- */
  function gmailLines(o) {
    const ui = CV.ui, h = ui.h, admin = CV.isAdmin();
    const g = o.gmails || null, sug = o.suggestions || {};
    const top = CV.api.list(o.topRanked, 'channels').slice(0, 3);
    const link = (href, bold, rest, cls) => h('a', { href, class: cls || null, html: (bold != null ? '<b>' + ui.esc(bold) + '</b> ' : '') + ui.esc(rest) + ' ›' });
    const l1 = h('div', { class: 'cv-ov-gm' });
    if (g) {
      if (admin) {
        const reqs = num(g.pendingRequests);
        l1.appendChild(link('#/gmails', ui.fmtInt(num(g.free)), 'free Gmails', num(g.free) < 5 ? 'is-warn' : null));
        if (reqs) l1.appendChild(link('#/gmails?tab=requests', String(reqs), reqs === 1 ? 'request' : 'requests'));
      } else {
        const ready = num(g.assigned);
        l1.appendChild(link('#/gmails', ui.fmtInt(ready), ready === 1 ? 'Gmail ready' : 'Gmails ready'));
        const p = g.pendingRequest;
        if (p && (p.count || p === true)) l1.appendChild(h('a', { href: '#/gmails', text: 'Request' + (p.count ? ' for ' + p.count : '') + ' pending ›' }));
      }
      const uns = num(g.unsecured);
      if (uns) l1.appendChild(link('#/gmails?tab=unsecured', String(uns), (uns === 1 ? 'Gmail' : 'Gmails') + ' not secured', 'is-warn'));
    }
    const drop = num(sug.drop);
    if (drop) l1.appendChild(link('#/gmails?tab=suggest', String(drop), (drop === 1 ? 'Gmail' : 'Gmails') + ' to drop', 'is-warn'));
    const wrap = h('div', { class: 'cv-ov-gmwrap' });
    if (l1.childNodes.length) wrap.appendChild(l1);
    if (top.length) {
      const l2 = h('div', { class: 'cv-ov-gm' }, h('span', { class: 'cv-ov-top' }, 'Top: ', ...top.map((c, i) => [i ? ' · ' : '', h('a', { href: '#/channels/' + encodeURIComponent(c.id) + '/overview', html: '<b>#' + ui.esc(String(c.rank || i + 1)) + '</b> ' + ui.esc(c.title || 'Channel') })]).flat()), h('a', { href: '#/channels', text: '›', 'aria-label': 'All channels' }));
      wrap.appendChild(l2);
    }
    // v1.3: quiet channels (no upload past the no-upload alert threshold); hidden when the field is missing or 0.
    const nu = o.noUpload;
    if (nu && num(nu.count) > 0) {
      const n = num(nu.count);
      wrap.appendChild(h('div', { class: 'cv-ov-gm' }, link('#/alerts?f=uploads', String(n), (n === 1 ? 'channel' : 'channels') + ' no upload in ' + num(nu.days) + '+ days')));
    }
    return wrap.childNodes.length ? wrap : null;
  }

  /* ---------- admin ---------- */
  function needsYou(alerts) {
    const ui = CV.ui, h = ui.h;
    const list = h('div', { class: 'cv-list cv-list-box' });
    if (!alerts.length) list.appendChild(h('div', { class: 'cv-list-empty', text: 'All clear. Nothing needs you right now.' }));
    alerts.slice(0, 5).forEach(a => {
      // Gmail-pool alerts (requests, pool low, not secured) have no channel: link to where they get fixed.
      const href = CV.alertInfo ? CV.alertInfo.target(a).href : a.channel_id ? '#/channels/' + encodeURIComponent(a.channel_id) + '/overview' : '#/alerts';
      list.appendChild(h('a', { class: 'cv-list-row', href },
        h('span', { html: ui.sevDot(a.severity) }),
        h('div', { class: 'cv-list-main' },
          h('div', { class: 'cv-list-title', text: a.message || kindLabel(a.kind) }),
          h('div', { class: 'cv-list-sub', text: [a.channel_title || a.email_hint || a.gmail_email, a.team_name ? ui.teamLabel(a.team_name) : ''].filter(Boolean).join(' · ') || kindLabel(a.kind) })),
        h('span', { class: 'cv-list-meta', text: ui.timeAgo(a.created_at) })));
    });
    return h('section', { class: 'cv-col' }, sectionLabel('Needs you', alerts.length ? { label: 'See all', href: '#/alerts' } : null), list);
  }

  /* ---------- team leaderboard: who is going up today / this week / this month ---------- */
  const BOARD_TABS = [['day', 'Today'], ['week', 'This week'], ['month', 'This month']];
  function boardKey() { return 'cv.ov.board'; }
  function teamBoard(board) {
    const ui = CV.ui, h = ui.h;
    if (!board || !BOARD_TABS.some(([p]) => (board[p] || []).length)) return null;
    let cur = 'week';
    try { const s = localStorage.getItem(boardKey()); if (s && board[s]) cur = s; } catch (e) { /* ignore */ }
    const seg = h('div', { class: 'cv-seg cv-ov-board-seg', role: 'tablist', 'aria-label': 'Leaderboard period' });
    const list = h('div', { class: 'cv-list cv-list-box cv-ov-board' });
    const btns = BOARD_TABS.map(([p, label]) => {
      const b = h('button', { type: 'button', role: 'tab', text: label });
      b.addEventListener('click', () => { cur = p; try { localStorage.setItem(boardKey(), p); } catch (e) { /* ignore */ } draw(); });
      seg.appendChild(b);
      return [p, b];
    });
    function draw() {
      btns.forEach(([p, b]) => { b.classList.toggle('is-active', p === cur); b.setAttribute('aria-selected', String(p === cur)); });
      const rows = (board[cur] || []).slice(0, 8);
      list.replaceChildren();
      if (!rows.length) { list.appendChild(h('div', { class: 'cv-list-empty', text: 'No numbers for this period yet.' })); return; }
      const top = num(rows[0].views) || 1;
      rows.forEach((t, i) => {
        const v = num(t.views), s = num(t.subs), up = num(t.uploads);
        list.appendChild(h('a', { class: 'cv-list-row cv-ov-board-row' + (i === 0 && v > 0 ? ' is-first' : ''), href: '#/teams/' + encodeURIComponent(t.id) },
          h('span', { class: 'cv-ov-board-pos cv-num', text: '#' + (i + 1) }),
          h('div', { class: 'cv-list-main' },
            h('div', { class: 'cv-list-title', html: ui.teamDot(t.color) + ui.esc(String(t.name || '').replace(/^team\s+/i, '')) }),
            h('div', { class: 'cv-ov-board-bar' }, h('span', { style: { width: Math.max(2, Math.round((v / top) * 100)) + '%' } }))),
          h('div', { class: 'cv-ov-board-nums' },
            h('b', { class: 'cv-num', text: '+' + ui.fmtNum(v) + ' views' }),
            h('span', { class: 'cv-num', text: (s >= 0 ? '+' : '') + ui.fmtNum(s) + ' subs · ' + ui.fmtInt(up) + (up === 1 ? ' upload' : ' uploads') }))));
      });
    }
    draw();
    return h('section', { class: 'cv-col cv-ov-board-wrap' },
      h('div', { class: 'cv-section-label' }, h('span', { text: 'Top teams' }), seg),
      list);
  }

  /* ---------- admin (clean pass) ----------
     Small greeting, one terracotta hero ("114 channels" + one rotating fact + top-channel bubbles),
     then two quiet columns: Needs you (3 grouped problems) and Top teams this week (top 3). */
  const teamName = n => String(n || '').replace(/^team\s+/i, '');

  /** Rotating hero facts, skipping anything empty. Each: {text, href}. */
  function heroFacts(o) {
    const ui = CV.ui, out = [];
    const v28 = num(o.views28), subs = num(o.subsDelta28), mon = num(o.monetized);
    const tc = o.topChannel || {}, tb = o.teamBoard || {};
    const chHref = c => '#/channels/' + encodeURIComponent(c.id) + '/overview';
    // Per day = the server's figure over the days really covered (demo data has none: old / 28).
    const perDay = o.viewsPerDay == null ? Math.round(v28 / 28) : num(o.viewsPerDay), win = windowWords(o);
    if (v28 > 0) out.push({ text: ui.fmtNum(v28) + ' views ' + win + (perDay > 0 ? ', about ' + ui.fmtNum(perDay) + ' a day.' : '.'), href: '#/channels' });
    if (subs > 0) out.push({ text: 'You got ' + ui.fmtInt(subs) + ' new subscribers ' + win + '.', href: '#/channels?sort=subs' });
    if (tc.week && num(tc.week.views) > 0) out.push({ text: tc.week.title + ' is this week\'s top channel, +' + ui.fmtNum(tc.week.views) + ' views.', href: chHref(tc.week) });
    const team = !CV.isAdmin();
    if (team && num(o.uploadsWeek) > 0) out.push({ text: 'Your team uploaded ' + ui.fmtInt(num(o.uploadsWeek)) + (num(o.uploadsWeek) === 1 ? ' video' : ' videos') + ' this week.', href: '#/channels?sort=recent' });
    const tw = team ? null : (tb.week || [])[0];
    if (tw && num(tw.views) > 0) out.push({ text: 'Team ' + teamName(tw.name) + ' is winning this week, +' + ui.fmtNum(tw.views) + ' views.', href: '#/teams/' + encodeURIComponent(tw.id) });
    if (tc.month && num(tc.month.views) > 0 && (!tc.week || tc.month.id !== tc.week.id)) out.push({ text: tc.month.title + ' leads the month with +' + ui.fmtNum(tc.month.views) + ' views.', href: chHref(tc.month) });
    const tm = team ? null : (tb.month || [])[0];
    if (tm && num(tm.views) > 0 && (!tw || tm.id !== tw.id)) out.push({ text: 'Team ' + teamName(tm.name) + ' leads the month, +' + ui.fmtNum(tm.views) + ' views.', href: '#/teams/' + encodeURIComponent(tm.id) });
    if (mon > 0) out.push({ text: ui.fmtInt(mon) + (mon === 1 ? ' channel is' : ' channels are') + ' monetized.', href: '#/channels?status=monetized' });
    if (!out.length) out.push({ text: 'Every login, 2FA key and backup code, locked in one place.', href: null });
    return out;
  }

  function cleanHero(el, o, prefix) {
    const ui = CV.ui, h = ui.h;
    const channels = num(o.channels);
    const facts = heroFacts(o);
    const fact = h('a', { class: 'cv-ovx-fact' });
    let i = 0;
    const show = () => { const f = facts[i % facts.length]; fact.textContent = f.text; if (f.href) fact.setAttribute('href', f.href); else fact.removeAttribute('href'); };
    show();
    const heroEl = h('section', { class: 'cv-ovx-hero' },
      h('div', { class: 'cv-ovx-hero-body' },
        h('div', { class: 'cv-ovx-title' }, prefix ? h('span', { class: 'cv-ovx-prefix', text: prefix + ' · ' }) : null,
          h('span', { class: 'cv-ovx-num', text: channels ? ui.fmtInt(channels) : 'No' }), ' ', h('span', { text: channels === 1 ? 'channel' : 'channels' })),
        fact),
      h('div', { class: 'cv-ovx-bubbles' }, ...CV.api.list(o.topRanked, 'channels').slice(0, 5).map(c =>
        h('a', { class: 'cv-ovx-bubble', href: '#/channels/' + encodeURIComponent(c.id) + '/overview', title: (c.rank ? '#' + c.rank + ' ' : '') + (c.title || '') },
          ui.avatar(c.avatar, c.title, 44)))));
    if (facts.length > 1) {
      // Rotate every 4.5 s with a fade; pause while hovered; stop once the page is gone.
      let paused = false;
      heroEl.addEventListener('mouseenter', () => { paused = true; });
      heroEl.addEventListener('mouseleave', () => { paused = false; });
      const reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      const timer = setInterval(() => {
        if (!heroEl.isConnected) return clearInterval(timer);
        if (paused || document.hidden) return;
        if (reduce) { i++; show(); return; }
        fact.classList.add('is-out');
        setTimeout(() => { i++; show(); fact.classList.remove('is-out'); }, 280);
      }, 4500);
    }
    el.appendChild(heroEl);
  }

  /** "Needs you": problems grouped by kind, most serious first, top 3. */
  function needGroups(o) {
    const k = o.alertKinds || {}, g = o.gmails || {}, sug = o.suggestions || {}, nu = o.noUpload || {};
    const n = x => num(x);
    const pl = (c, one, many) => n(c) + ' ' + (n(c) === 1 ? one : many);
    const mon = o.mon || {}; // 2026-12-10: automatic monetization check
    return [
      { c: mon.lost, sev: 'danger', text: pl(mon.lost, 'channel', 'channels') + ' lost monetization', href: '#/alerts?f=growth', meta: mon.lostAt ? CV.ui.timeAgo(mon.lostAt) : '' },
      { c: mon.week, sev: 'ok', text: pl(mon.week, 'channel', 'channels') + ' monetized this week', href: '#/channels?status=monetized', meta: 'new' },
      { c: k.terminated, sev: 'danger', text: pl(k.terminated, 'channel gone on YouTube', 'channels gone on YouTube'), href: '#/alerts' },
      { c: k.strike, sev: 'danger', text: pl(k.strike, 'channel with a strike', 'channels with a strike'), href: '#/alerts' },
      { c: k.twofa_off, sev: 'danger', text: pl(k.twofa_off, 'channel without a 2-step key', 'channels without a 2-step key'), href: '#/alerts' },
      { c: g.unsecured, sev: 'warn', text: pl(g.unsecured, 'Gmail not secured', 'Gmails not secured'), href: '#/gmails?tab=unsecured' },
      { c: mon.ready, sev: 'warn', text: pl(mon.ready, 'channel', 'channels') + ' crossed 1,000 subscribers, not monetized yet', href: '#/channels?status=ready' },
      { c: nu.count, sev: 'warn', text: pl(nu.count, 'channel', 'channels') + ' quiet for ' + (n(nu.days) === 7 ? 'a week' : n(nu.days) + '+ days'), href: '#/alerts?f=uploads' }, // 2026-12-09: the same list the count comes from
      { c: n(k.gmail_request), sev: 'warn', text: pl(n(k.gmail_request), 'request waiting', 'requests waiting'), href: '#/gmails?tab=requests' },
      // 2026-12-10: admin only (the server sends o.waste to admins). Low priority: below every danger / warn row.
      ...(CV.isAdmin() && o.waste ? [{ waste: true, c: o.waste.week, sev: 'warn', text: pl(o.waste.week, 'channel', 'channels') + ' moved to waste this week', href: '#/channels?waste=1',
        meta: (o.waste.teams || []).slice(0, 3).map(t => teamName(t.name) + ' ' + n(t.count)).join(' · ') }] : []),
      { c: k.gmail_retry_ready ? n((o.gmails && o.gmails.retry) || 0) || 1 : 0, sev: 'ok', text: 'Wasted Gmails ready to retry', href: '#/gmails?tab=wasted' },
      { c: k.backup_low, sev: 'info', text: pl(k.backup_low, 'channel low on backup codes', 'channels low on backup codes'), href: '#/alerts' },
      { c: sug.drop, sev: 'info', text: pl(sug.drop, 'Gmail to drop', 'Gmails to drop'), href: '#/gmails?tab=suggest' },
      { c: k.fetch_failed, sev: 'info', text: pl(k.fetch_failed, 'channel not refreshing', 'channels not refreshing'), href: '#/alerts' },
      // Team keys: their Gmail pool state (admins see requests via the request alerts above).
      ...(CV.isAdmin() ? [] : [
        { c: g.pendingRequest && (g.pendingRequest.count || g.pendingRequest === true) ? 1 : 0, sev: 'info',
          text: 'Request for ' + (g.pendingRequest && g.pendingRequest.count ? n(g.pendingRequest.count) + ' Gmails' : 'Gmails') + ' pending', href: '#/gmails' },
        { c: g.assigned, sev: 'ok', text: pl(g.assigned, 'Gmail ready to use', 'Gmails ready to use'), href: '#/gmails' },
      ]),
    ].filter(x => n(x.c) > 0);
  }

  function cleanCols(el, o) {
    const ui = CV.ui, h = ui.h;
    const needs = needGroups(o);
    const nl = h('div', { class: 'cv-ovx-card' });
    if (!needs.length) nl.appendChild(h('div', { class: 'cv-ovx-empty', text: 'All clear. Nothing needs you right now.' }));
    // 2026-12-10: top 3 as before; the waste row keeps its low place but is never cut off (the admin must
    // keep seeing what the teams parked), so it is added as a last line when it falls outside the 3.
    const shown = needs.slice(0, 3);
    const wasteRow = needs.find(x => x.waste);
    if (wasteRow && !shown.includes(wasteRow)) shown.push(wasteRow);
    shown.forEach(x => nl.appendChild(h('a', { class: 'cv-ovx-row', href: x.href },
      h('span', { class: 'cv-ovx-dot is-' + x.sev }), h('span', { class: 'cv-ovx-txt', text: x.text }), x.meta ? h('span', { class: 'cv-ovx-meta', text: x.meta }) : null, h('span', { class: 'cv-ovx-go', text: '›' }))));
    const week = ((o.teamBoard || {}).week || []).slice(0, 3);
    const tl = h('div', { class: 'cv-ovx-card' });
    if (!week.length) tl.appendChild(h('div', { class: 'cv-ovx-empty', text: 'No team numbers yet.' }));
    week.forEach((t, i) => tl.appendChild(h('a', { class: 'cv-ovx-row', href: '#/teams/' + encodeURIComponent(t.id) },
      h('span', { class: 'cv-ovx-pos' + (i === 0 ? ' is-first' : ''), text: String(i + 1) }),
      h('span', { class: 'cv-ovx-txt', text: teamName(t.name) }),
      h('span', { class: 'cv-ovx-val cv-num', text: '+' + ui.fmtNum(num(t.views)) }))));
    el.appendChild(h('div', { class: 'cv-ovx-cols' },
      h('section', null, sectionLabel('Needs you', needs.length > shown.length ? { label: 'See all', href: '#/alerts' } : null), nl),
      h('section', null, sectionLabel('Top teams · this week', { label: 'All', href: '#/teams' }), tl)));
  }

  /* ---------- Uploads panel ("Activity" look): heatmap left, team share of uploads right ---------- */
  const SHARE_COLORS = ['var(--cv-series-1, var(--cv-accent))', 'var(--cv-series-2, #6FB3AC)', 'var(--cv-series-3, #D9A86A)', 'var(--cv-series-4, #8DBF8E)', 'var(--cv-series-5, #9A8FC7)'];
  /** opts (Team detail page): {who: 'Attiq', shareCap: 'Channels · this month'} replace the "Your team" wording. */
  function uploadsPanel(el, o, mode, opts) {
    opts = opts || {};
    const ui = CV.ui, h = ui.h;
    // Last 12 weeks only: older days only know each channel's latest 30 videos, so they'd look emptier than they were.
    const HEAT_DAYS = 182; // 6 months
    const days = (Array.isArray(o.heatmap) ? o.heatmap : []).slice(-HEAT_DAYS);
    if (!days.length) return;
    // Columns = weeks (Sun..Sat rows, GitHub style, so the Mon/Wed/Fri labels sit on rows 2/4/6), oldest left.
    // Pad the first week so rows line up with weekdays.
    const dow = d => new Date(d + 'T00:00:00Z').getUTCDay(); // Sun = 0
    const cells = [];
    for (let i = 0; i < dow(days[0].day); i++) cells.push(null);
    days.forEach(d => cells.push(d));
    const max = Math.max(1, ...days.map(d => num(d.count)));
    const level = c => (c <= 0 ? 0 : Math.min(4, Math.ceil((c / max) * 4)));
    const weeks = Math.ceil(cells.length / 7);
    const grid = h('div', { class: 'cv-ovu-grid', style: { gridTemplateColumns: 'repeat(' + weeks + ', minmax(0, 24px))' } });
    for (let r = 0; r < 7; r++) {
      for (let w = 0; w < weeks; w++) {
        const d = cells[w * 7 + r];
        grid.appendChild(d ? h('i', { class: 'cv-ovu-cell is-l' + level(num(d.count)), title: d.day + ' · ' + num(d.count) + (num(d.count) === 1 ? ' upload' : ' uploads') }) : h('i', { class: 'cv-ovu-cell is-none' }));
      }
    }
    const months = h('div', { class: 'cv-ovu-months', style: { gridTemplateColumns: 'repeat(' + weeks + ', minmax(0, 24px))' } });
    // Label the week where each month starts; if two labels would sit closer than 3 columns
    // (a partial first month), keep only the later one, so no "MayJun".
    const labels = [];
    let prevM = '';
    for (let w = 0; w < weeks; w++) {
      const first = cells.slice(w * 7, w * 7 + 7).find(Boolean);
      const m = first ? new Date(first.day + 'T00:00:00Z').toLocaleString('en-US', { month: 'short', timeZone: 'UTC' }) : '';
      if (m && m !== prevM) {
        if (labels.length && w - labels[labels.length - 1].w < 3) labels.pop();
        labels.push({ w, m });
      }
      if (m) prevM = m;
    }
    const at = new Map(labels.map(l => [l.w, l.m]));
    for (let w = 0; w < weeks; w++) months.appendChild(h('span', { text: at.get(w) || '' }));
    const active = days.filter(d => num(d.count) > 0).length;
    const weeksShown = Math.round(days.length / 7);
    const left = h('div', { class: 'cv-ovu-left' },
      h('div', { class: 'cv-ovu-cap', text: 'Uploads · last 6 months' }),
      h('div', { class: 'cv-ovu-title', text: (opts.who ? opts.who + ' uploaded on ' : mode === 'team' ? 'Your team uploaded on ' : 'Your teams uploaded on ') + active + ' of ' + days.length + ' days' }),
      h('div', { class: 'cv-ovu-heat' },
        h('div', { class: 'cv-ovu-days' }, ...['', 'Mon', '', 'Wed', '', 'Fri', ''].map(t => h('span', { text: t }))),
        h('div', { class: 'cv-ovu-gridwrap' }, grid, months)));

    // Right: who uploads most this month. Admin: share per team. Team key: share per channel of their team.
    const team = mode === 'team';
    const items = team
      ? (o.channelUploads || []).map(c => ({ name: c.title || 'Channel', n: num(c.uploads), href: '#/channels/' + encodeURIComponent(c.id) + '/vault' }))
      : ((o.teamBoard || {}).month || []).map(t => ({ name: teamName(t.name), n: num(t.uploads), href: '#/teams/' + encodeURIComponent(t.id) }));
    const list = items.filter(x => x.n > 0).sort((a, b) => b.n - a.n);
    const total = list.reduce((s, x) => s + x.n, 0);
    const right = h('div', { class: 'cv-ovu-right' + (team ? ' is-team' : '') }, h('div', { class: 'cv-ovu-cap', text: opts.shareCap || (team ? 'Your channels · this month' : 'Who uploads most · this month') }));
    if (!total) right.appendChild(h('div', { class: 'cv-ovx-empty', text: 'No uploads seen yet this month.' }));
    else {
      const rest = list.slice(4).reduce((s, x) => s + x.n, 0);
      const rows = list.slice(0, 4);
      if (rest) rows.push({ name: 'Others', n: rest, other: true });
      const most = Math.max(...rows.map(r => r.n), 1);
      rows.forEach((r, i) => {
        const pct = Math.round((r.n / total) * 100);
        const len = Math.round((r.n / most) * 100); // bar length relative to the biggest row
        right.appendChild(h(r.href ? 'a' : 'div', { class: 'cv-ovu-share' + (r.other ? ' is-other' : ''), href: r.href || null },
          h('span', { class: 'cv-ovu-name', text: r.name }),
          h('span', { class: 'cv-ovu-track' }, h('span', { class: 'cv-ovu-fill', style: { width: Math.max(3, len) + '%', background: SHARE_COLORS[i % SHARE_COLORS.length] } })),
          h('span', { class: 'cv-ovu-pct cv-num', html: '<b>' + pct + '%</b> · ' + ui.fmtInt(r.n) })));
      });
    }
    el.appendChild(h('section', { class: 'cv-ovu' }, left, right));
  }

  /** Slots at the top of the admin Overview: other files plug in with
      CV.overviewSlots.register({ id, order, render(container, ctx) }). A slot that renders nothing takes no room;
      a slot that throws is removed and does not break the page. */
  function renderSlots(el, o) {
    const list = CV.overviewSlots ? CV.overviewSlots.list() : [];
    if (!list.length) return;
    const h = CV.ui.h;
    const host = h('div', { class: 'cv-ov-slots' });
    el.appendChild(host);
    const ctx = { overview: o, account: CV.account, session: CV.session, isAdmin: true, refresh: () => CV.reload() };
    list.forEach(s => {
      const box = h('div', { class: 'cv-ov-slot', 'data-slot': s.id });
      host.appendChild(box);
      const fail = e => { console.error('[CV] overview slot error', s.id, e); box.remove(); };
      try { const out = s.render(box, ctx); if (out && typeof out.then === 'function') out.catch(fail); } catch (e) { fail(e); }
    });
  }
  function renderAdmin(el, o) {
    el.appendChild(leadFresh(greeting() + ', ' + firstName((CV.session.key || {}).name) + '.', o));
    renderSlots(el, o);
    cleanHero(el, o);
    cleanCols(el, o);
    uploadsPanel(el, o);
  }

  /* ---------- team ---------- */
  function favKey() { return 'cv.fav.' + ((CV.session.key && CV.session.key.id) || 'me'); }
  function loadFavs() { try { const v = JSON.parse(localStorage.getItem(favKey()) || 'null'); return Array.isArray(v) ? v : null; } catch (e) { return null; } }
  function saveFavs(ids) { try { localStorage.setItem(favKey(), JSON.stringify(ids)); } catch (e) { /* ignore */ } }

  const gmailCache = new Map();
  async function gmailOf(id) {
    if (gmailCache.has(id)) return gmailCache.get(id);
    const d = await CV.api.get('/api/channels/' + encodeURIComponent(id));
    const g = (d.vault && d.vault.gmail) || d.gmail || null;
    gmailCache.set(id, g);
    return g;
  }

  function quickVault(channels, onManage) {
    const ui = CV.ui, h = ui.h;
    const favs = loadFavs();
    const sorted = channels.slice().sort((a, b) => num(b.subs) - num(a.subs));
    const shown = (favs ? favs.map(id => channels.find(c => c.id === id)).filter(Boolean) : sorted).slice(0, 5);
    const list = h('div', { class: 'cv-list cv-list-box cv-ov-qv' });
    if (!channels.length) list.appendChild(h('div', { class: 'cv-list-empty', text: 'No channels yet. Channels your team adds show up here.' }));
    else if (!shown.length) list.appendChild(h('div', { class: 'cv-list-empty' }, 'No favourites yet. ', h('button', { type: 'button', class: 'cv-link', text: 'Choose favourites ›', onClick: onManage })));
    shown.forEach(c => {
      const gm = ui.button('', { icon: 'mail', size: 'sm', kind: 'ghost', title: 'Copy Gmail' });
      gm.addEventListener('click', () => ui.busy(gm, async () => {
        try { const g = await gmailOf(c.id); if (!g) return ui.toast('No Gmail saved for ' + c.title, 'warn'); await ui.copyText(g, { field: 'gmail', channelId: c.id, label: 'Gmail copied' }); }
        catch (e) { ui.toast(e.message, 'error'); }
      }));
      const canReveal = CV.can('reveal');
      const pw = ui.button('', { icon: 'key', size: 'sm', kind: 'ghost', disabled: !canReveal, title: canReveal ? 'Copy password' : 'Your key cannot reveal passwords' });
      pw.addEventListener('click', () => ui.busy(pw, async () => {
        try { const v = await CV.api.reveal(c.id, 'password'); await ui.copyText(v, { field: 'password', channelId: c.id, label: 'Password copied' }); }
        catch (e) { if (e.code !== 'cancelled') ui.toast(e.message, 'error'); }
      }));
      let code;
      if (!c.has_2fa) code = h('span', { class: 'cv-chip cv-chip-danger', html: ui.icon('alert') + '2FA off' });
      else if (!CV.can('copy2fa')) code = h('span', { class: 'cv-chip', html: ui.icon('lock') + 'No 2FA access' });
      else code = ui.totpLive(c.id);
      list.appendChild(h('div', { class: 'cv-list-row' },
        ui.avatar(c.avatar, c.title, 28, { cls: 'cv-qv-thumb' }),
        h('a', { class: 'cv-list-main', href: '#/channels/' + encodeURIComponent(c.id) + '/vault', style: { textDecoration: 'none', color: 'inherit' } },
          h('div', { class: 'cv-list-title', text: c.title }), h('div', { class: 'cv-list-sub', text: ui.fmtNum(c.subs) + ' subscribers' })),
        h('div', { class: 'cv-list-actions' }, gm, pw),
        h('div', { class: 'cv-qv-code' }, code)));
    });
    return h('section', { class: 'cv-col' }, sectionLabel('Quick vault', channels.length ? { label: 'Manage', onClick: onManage } : null), list);
  }

  function manageFavs(channels) {
    const ui = CV.ui, h = ui.h;
    const cur = new Set(loadFavs() || channels.slice().sort((a, b) => num(b.subs) - num(a.subs)).slice(0, 5).map(c => c.id));
    const filter = h('input', { class: 'cv-input', type: 'search', placeholder: 'Filter channels…', 'aria-label': 'Filter channels' });
    const list = h('div', { class: 'cv-list', style: { maxHeight: '50vh', overflowY: 'auto', marginTop: '10px' } });
    function draw() {
      const q = filter.value.trim().toLowerCase();
      list.replaceChildren();
      channels.filter(c => !q || (c.title || '').toLowerCase().includes(q)).forEach(c => {
        const cb = h('input', { type: 'checkbox', checked: cur.has(c.id) || null });
        cb.addEventListener('change', () => { if (cb.checked) cur.add(c.id); else cur.delete(c.id); });
        list.appendChild(h('label', { class: 'cv-list-row cv-check', style: { cursor: 'pointer' } }, cb, ui.avatar(c.avatar, c.title, 26), h('span', { class: 'cv-list-main' }, h('span', { class: 'cv-list-title', text: c.title }), h('span', { class: 'cv-list-sub', text: ' ' + ui.fmtNum(c.subs) + ' subs' }))));
      });
    }
    filter.addEventListener('input', draw);
    draw();
    ui.modal({
      title: 'Favourites', size: 'md', body: h('div', null, h('p', { class: 'cv-hint', style: { marginBottom: '10px' }, text: 'The first 5 show on your Overview.' }), filter, list),
      actions: [{ label: 'Cancel', kind: 'ghost' }, { label: 'Save', kind: 'primary', onClick: () => { saveFavs(channels.filter(c => cur.has(c.id)).map(c => c.id)); ui.toast('Favourites saved', 'success'); CV.reload(); } }],
    });
  }

  function renderTeam(el, o, chRes) {
    const ui = CV.ui, h = ui.h;
    const k = CV.session.key || {};
    const team = o.team || { name: k.team_name, color: null };
    const tLabel = ui.teamLabel(team.name || k.team_name);
    const channels = num(o.channels);
    // Clean pass (same look as the admin Overview): greeting, team hero, Needs you + Quick vault, Uploads.
    void channels;
    el.appendChild(leadFresh(greeting() + ', ' + firstName(k.name) + '.', o));
    cleanHero(el, o, tLabel);

    const needs = needGroups(o);
    const nl = h('div', { class: 'cv-ovx-card' });
    if (!needs.length) nl.appendChild(h('div', { class: 'cv-ovx-empty', text: 'All clear. Nothing needs you right now.' }));
    needs.slice(0, 4).forEach(x => nl.appendChild(h('a', { class: 'cv-ovx-row', href: x.href },
      h('span', { class: 'cv-ovx-dot is-' + x.sev }), h('span', { class: 'cv-ovx-txt', text: x.text }), x.meta ? h('span', { class: 'cv-ovx-meta', text: x.meta }) : null, h('span', { class: 'cv-ovx-go', text: '›' }))));
    let qv;
    if (chRes instanceof Error) qv = h('section', null, sectionLabel('Quick vault'), ui.card({ body: ui.errorState(chRes, () => CV.reload()) }));
    else { const list = CV.api.list(chRes, 'channels'); qv = quickVault(list, () => manageFavs(list)); qv.classList.remove('cv-col'); }
    el.appendChild(h('div', { class: 'cv-ovx-cols is-team' },
      h('section', null, sectionLabel('Needs you', needs.length > 4 ? { label: 'See all', href: '#/alerts' } : null), nl),
      qv));
    uploadsPanel(el, o, 'team');
  }

  // Shared with the Team detail page (team.js, loaded after this file): same rows, dots and uploads panel.
  CV.ovKit = { needGroups, uploadsPanel, sectionLabel, teamName };

  CV.pages.overview = {
    title: 'Overview',
    async render(el) {
      const ui = CV.ui;
      const team = !CV.isAdmin();
      el.appendChild(ui.skeleton('page', team ? 3 : 4));
      let o, ch;
      try {
        const reqs = [CV.api.get('/api/overview')];
        if (team) reqs.push(CV.api.get('/api/channels').catch(e => e));
        [o, ch] = await Promise.all(reqs);
      } catch (e) {
        if (e.status === 401) return;
        el.replaceChildren(lead('Overview'), ui.card({ body: ui.errorState(e, () => CV.reload()) }));
        return;
      }
      if (!el.isConnected) return;
      el.replaceChildren();
      o = o || {};
      if (typeof o.needsAttention === 'number') CV.refreshBadges(o.needsAttention);
      if (o.gmails && CV.refreshGmailBadge) CV.refreshGmailBadge(o.gmails);
      if (team) renderTeam(el, o, ch); else renderAdmin(el, o);
    },
  };
})();
