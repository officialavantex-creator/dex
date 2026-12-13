/* Activity log (#/activity, admin only). Sleek pass: timeline only, filters behind one button.
   GET /api/activity?team=&action=&before=&limit=50 -> {items:[{id,at,key_id,key_name,team_id,team_name?,action,channel_id,channel_title,ip,city,ua,detail}],
                                                     next|nextBefore, summary:{revealsToday,activeKeys,blockedToday, cities?}}
   `action` on the server is a prefix match (reveal -> reveal_*), so several chips are filtered client-side. */
(function () {
  'use strict';
  const CV = window.CV = window.CV || {};
  CV.pages = CV.pages || {};

  function ensureCss() {
    if (document.querySelector('link[data-cv-css="activity"]')) return;
    const l = document.createElement('link');
    l.rel = 'stylesheet'; l.href = 'css/pages/activity.css'; l.setAttribute('data-cv-css', 'activity');
    document.head.appendChild(l);
  }

  /* Action groups -> chips. When one chip is alone the API filters: `server` = an action prefix, `group` = a named server-side set.
     2026-12-09: the 'reveal'/'copy'/'delete' prefixes were narrower than the chip tests (no 2FA views, no Gmail-pool rows). */
  const GROUPS = [
    { key: 'reveals', label: 'Reveals', tone: 'accent', test: a => /^(gmail_)?reveal_/.test(a) || a === 'view_2fa' || a === 'view_gmail_2fa', server: null, group: 'reveals' },
    { key: 'copies', label: 'Copies', tone: 'teal', test: a => /^(gmail_)?copy_/.test(a), server: null, group: 'copies' },
    { key: 'edits', label: 'Edits', tone: 'violet', test: a => /^(edit|add|create|channel_add|backup_used|refresh|alert_handle|bulk|import|settings|team_)/.test(a) && !/^refresh_(batch|failed)$/.test(a), server: null },
    { key: 'logins', label: 'Logins', tone: 'success', test: a => /^log(in|out)/.test(a), server: null },
    { key: 'keys', label: 'Keys', tone: 'amber', test: a => /^key_/.test(a), server: 'key' },
    { key: 'deletes', label: 'Deletes', tone: 'danger', test: a => /delete/.test(a), server: null, group: 'deletes' },
  ];
  const groupOf = a => GROUPS.find(g => g.test(a)) || null;
  /** Server filter for the chosen chips: only a lone chip can be filtered by the API. */
  function serverFilter(keys) {
    if (keys.size !== 1) return { action: '', group: '' };
    const g = GROUPS.find(x => keys.has(x.key));
    return { action: (g && g.server) || '', group: (g && g.group) || '' };
  }
  const isFail = a => a === 'login_failed' || a === 'login_blocked';

  const FIELD = { password: 'the password', recovery_email: 'the recovery email', recovery_phone: 'the recovery phone', backup_codes: 'the backup codes', other: 'other logins', gmail: 'the Gmail', totp: 'the 2FA code', '2fa': 'the 2FA code', url: 'the link', handle: 'the handle' };

  /* Readable sentence (HTML) for one log row. */
  function sentence(it, teamName) {
    const ui = CV.ui, esc = ui.esc;
    const a = String(it.action || '');
    const who = isFail(a)
      ? '<b>' + esc(it.key_name || 'Someone') + '</b>'
      : '<b>' + esc(it.key_name || 'Unknown key') + '</b>' + (teamName ? ' <span class="cv-ac-team">— ' + esc(ui.teamLabel(teamName)) + '</span>' : '');
    const ch = it.channel_title || (it.channel_id ? 'a channel' : '');
    const chHtml = ch ? (it.channel_id ? '<a class="cv-ac-ch" href="#/channels/' + encodeURIComponent(it.channel_id) + '/overview">' + esc(ch) + '</a>' : '<b>' + esc(ch) + '</b>') : '';
    const of = ch ? ' of ' + chHtml : '';
    const det = it.detail ? esc(it.detail) : '';
    let m;
    if ((m = /^reveal_(.+)$/.exec(a))) return who + ' revealed ' + (FIELD[m[1]] || esc(m[1].replace(/_/g, ' '))) + of;
    if ((m = /^copy_(.+)$/.exec(a))) return who + ' copied ' + (FIELD[m[1]] || esc(m[1].replace(/_/g, ' '))) + of;
    switch (a) {
      case 'view_2fa': return who + ' viewed the 2FA code' + of;
      case 'login': return who + ' unlocked the vault';
      case 'logout': return who + ' locked the vault';
      case 'login_failed': return who + ' tried a wrong key' + (it.ip ? ' from <span class="cv-mono">' + esc(it.ip) + '</span>' : '');
      case 'login_blocked': return who + ' was blocked after too many wrong keys' + (it.ip ? ' (<span class="cv-mono">' + esc(it.ip) + '</span>)' : '');
      case 'edit': return who + ' edited ' + (det || 'details') + (ch ? ' on ' + chHtml : '');
      case 'add': case 'create': case 'channel_add': return who + ' added ' + (chHtml || 'a channel');
      case 'delete': return who + ' deleted ' + (chHtml || 'a channel');
      case 'backup_used': return who + ' marked a backup code used' + (ch ? ' on ' + chHtml : '');
      case 'refresh': return who + ' refreshed stats' + of;
      case 'refresh_failed': return 'Stats refresh failed' + (ch ? ' for ' + chHtml : '') + (det ? ' — ' + det : '');
      case 'refresh_batch': return who + ' refreshed a batch of channels' + (det ? ' (' + det + ')' : '');
      case 'alert_handle': return who + ' handled an alert' + (ch ? ' on ' + chHtml : '');
      case 'bulk': return who + ' ran a bulk change' + (det ? ' (' + det + ')' : '');
      case 'key_create': return who + ' created key ' + (det ? '<b>' + det + '</b>' : '');
      case 'key_revoke': return who + ' revoked key ' + (det ? '<b>' + det + '</b>' : '');
      case 'import': return who + ' imported channels' + (det ? ' (' + det + ')' : '');
      case 'secret_restore': return who + ' put back an earlier password/2FA' + of;
      case 'gmail_secret_restore': return who + ' put back earlier Gmail logins' + (det ? ' (' + det + ')' : '');
      case 'auto_monetized': return 'Ads started showing on ' + (chHtml || 'a channel') + ' · marked monetized'; // 2026-12-10
      case 'auto_demonetized': return 'Ads stopped showing on ' + (chHtml || 'a channel') + (det ? ' (' + det + ')' : '');
      case 'waste': return who + ' moved ' + (chHtml || 'a channel') + ' to waste' + (det ? ' ("' + det + '")' : ''); // 2026-12-10
      case 'unwaste': return who + ' brought ' + (chHtml || 'a channel') + ' back from waste';
      case 'auto_banned': return 'YouTube says ' + (chHtml || 'a channel') + ' is gone · marked banned';
      case 'backup_export': return who + ' downloaded a full backup';
      case 'export': return who + ' downloaded an encrypted backup' + (det ? ' (' + det + ')' : '');
      case 'owner_transferred': return who + ' handed over ownership of the workspace' + (det ? ' (' + det + ')' : '');   // 2026-12-12
      case 'security_weakened': return who + ' lowered a security setting' + (det ? ' (' + det + ')' : '');
      case 'password_check_failed': return who + ' typed a wrong password on a confirmation';
      case 'settings': case 'settings_change': return who + ' changed settings' + (det ? ' (' + det + ')' : '');
      default:
        if (/^team_/.test(a)) return who + ' ' + esc(a.replace(/_/g, ' ').replace(/^team /, 'team: ')) + (det ? ' (' + det + ')' : '');
        return who + ' — ' + esc(a.replace(/_/g, ' ')) + (det ? ' (' + det + ')' : '') + of;
    }
  }

  function device(ua) {
    ua = String(ua || '');
    if (!ua) return '';
    const b = /Edg\//.test(ua) ? 'Edge' : /OPR\//.test(ua) ? 'Opera' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : '';
    const os = /iPhone|iPad/.test(ua) ? 'iPhone' : /Android/.test(ua) ? 'Android' : /Windows/.test(ua) ? 'Windows' : /Mac OS X/.test(ua) ? 'Mac' : /Linux/.test(ua) ? 'Linux' : '';
    return b || os ? [b, os].filter(Boolean).join(' · ') : ua.slice(0, 24);
  }
  const mobile = ua => /iPhone|Android|Mobile/.test(String(ua || ''));

  function dayKey(t) { const d = new Date(t); return d.getFullYear() + '-' + d.getMonth() + '-' + d.getDate(); }
  function dayLabel(t) {
    const now = new Date(), y = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
    if (dayKey(t) === dayKey(now)) return 'Today';
    if (dayKey(t) === dayKey(y)) return 'Yesterday';
    return new Date(t).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'short', year: new Date(t).getFullYear() === now.getFullYear() ? undefined : 'numeric' });
  }
  const timeLabel = t => new Date(t).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' });
  const localMidnight = s => { const p = String(s).split('-').map(Number); return new Date(p[0], p[1] - 1, p[2]).getTime(); };

  CV.pages['activity'] = {
    _test: { GROUPS, groupOf, serverFilter },
    title: 'Activity',
    async render(el, params) {
      ensureCss();
      const ui = CV.ui, api = CV.api, h = ui.h;
      if (!CV.isAdmin()) { el.appendChild(h('div', { class: 'cv-card' }, ui.empty({ icon: 'lock', title: 'Admins only', text: 'Only admin keys can see the activity log.' }))); return; }
      const query = (params && params.query) || {};

      const st = {
        team: query.team ? String(query.team) : '', channel: query.channel ? String(query.channel) : '', channelTitle: '', groups: new Set(GROUPS.map(g => g.key)), from: '', to: '',
        items: [], next: null, summary: null, loading: false, error: null, teams: [], teamMap: {}, seq: 0,
      };

      /* ---- header: title, one muted summary line, one "Filter" button ---- */
      const filterBtn = h('button', { type: 'button', class: 'cv-btn cv-btn-outline cv-ac-filterbtn', 'aria-haspopup': 'dialog', 'aria-expanded': 'false' });
      const filterWrap = h('div', { class: 'cv-ac-filterwrap' }, filterBtn);
      const subEl = h('p', { class: 'cv-lead cv-ac-lead', text: 'Every reveal, copy and change — who, what, when.' });
      const header = h('div', { class: 'cv-ac-top' }, subEl, filterWrap);
      const active = h('div', { class: 'cv-ac-active', hidden: true });
      el.append(header, active);

      /* ---- filter popover (built once, shown on demand) ---- */
      const teamSel = h('select', { class: 'cv-select', 'aria-label': 'Team' }, h('option', { value: '', text: 'All teams' }));
      teamSel.addEventListener('change', () => { st.team = teamSel.value; syncFilterUi(); reload(); });
      const chipBox = h('div', { class: 'cv-ac-chips', role: 'group', 'aria-label': 'Action' });
      GROUPS.forEach(g => {
        const b = h('button', { type: 'button', class: 'cv-ac-chip is-on', 'aria-pressed': 'true', html: '<span class="cv-ac-dot cv-ac-tone-' + g.tone + '"></span>' + ui.esc(g.label) });
        b.addEventListener('click', () => {
          if (st.groups.has(g.key)) st.groups.delete(g.key); else st.groups.add(g.key);
          if (!st.groups.size) GROUPS.forEach(x => st.groups.add(x.key));           // none = all
          syncFilterUi(); reload();
        });
        b.dataset.g = g.key;
        chipBox.appendChild(b);
      });
      const fromIn = h('input', { type: 'date', class: 'cv-input cv-ac-date', 'aria-label': 'From date' });
      const toIn = h('input', { type: 'date', class: 'cv-input cv-ac-date', 'aria-label': 'To date' });
      const today = new Date(); const iso = d => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
      fromIn.max = toIn.max = iso(today);
      const todayIso = iso(today);
      // Calm-up: open on Today (unless a channel or dates are asked for). "Clear" shows every day.
      if (!st.channel) { st.from = query.from ? String(query.from) : todayIso; fromIn.value = st.from; }
      const onlyToday = () => st.from === todayIso && !st.to;
      const onDates = () => {
        st.from = fromIn.value; st.to = toIn.value;
        if (st.from && st.to && st.from > st.to) { const t = st.from; st.from = st.to; st.to = t; fromIn.value = st.from; toIn.value = st.to; }
        syncFilterUi(); reload();
      };
      fromIn.addEventListener('change', onDates); toIn.addEventListener('change', onDates);
      const clearBtn = h('button', { type: 'button', class: 'cv-link', text: 'Clear all', onClick: () => clearAll() });
      const pop = h('div', { class: 'cv-ac-pop', role: 'dialog', 'aria-label': 'Filter activity', hidden: true },
        h('div', { class: 'cv-ac-pop-sec' }, h('span', { class: 'cv-label', text: 'Team' }), teamSel),
        h('div', { class: 'cv-ac-pop-sec' }, h('span', { class: 'cv-label', text: 'Action' }), chipBox),
        h('div', { class: 'cv-ac-pop-sec' }, h('span', { class: 'cv-label', text: 'Dates' }), h('div', { class: 'cv-ac-dates' }, fromIn, h('span', { class: 'cv-dim', text: '–' }), toIn)),
        h('div', { class: 'cv-ac-pop-foot' }, clearBtn, h('span', { class: 'cv-spacer' }), h('button', { type: 'button', class: 'cv-btn cv-btn-sm', text: 'Done', onClick: () => closePop() })));
      filterWrap.appendChild(pop);
      function onDoc(e) { if (!filterWrap.contains(e.target)) closePop(); }
      function onKey(e) { if (e.key === 'Escape') { e.stopPropagation(); closePop(); filterBtn.focus(); } }
      function openPop() {
        pop.hidden = false; filterBtn.setAttribute('aria-expanded', 'true');
        document.addEventListener('mousedown', onDoc, true); document.addEventListener('keydown', onKey, true);
      }
      function closePop() {
        if (pop.hidden) return;
        pop.hidden = true; filterBtn.setAttribute('aria-expanded', 'false');
        document.removeEventListener('mousedown', onDoc, true); document.removeEventListener('keydown', onKey, true);
      }
      filterBtn.addEventListener('click', () => { if (pop.hidden) openPop(); else closePop(); });
      CV.onLeave(closePop);

      function filterCount() { return (st.team ? 1 : 0) + (st.channel ? 1 : 0) + (st.groups.size !== GROUPS.length ? 1 : 0) + (st.from || st.to ? 1 : 0); }
      function syncFilterUi() {
        chipBox.querySelectorAll('.cv-ac-chip').forEach(b => { const on = st.groups.has(b.dataset.g); b.classList.toggle('is-on', on); b.setAttribute('aria-pressed', on ? 'true' : 'false'); });
        teamSel.value = st.team;
        const n = filterCount();
        filterBtn.innerHTML = ui.icon('filter') + 'Filter' + (n ? ' <span class="cv-ac-fcount">' + n + '</span>' : '');
        clearBtn.hidden = !n;
        // one quiet line saying what is filtered, with a clear link
        const parts = [];
        if (st.team) parts.push(ui.teamLabel((st.teamMap[st.team] && st.teamMap[st.team].name) || 'team'));
        if (st.groups.size !== GROUPS.length) parts.push(GROUPS.filter(g => st.groups.has(g.key)).map(g => g.label).join(', '));
        if (onlyToday()) parts.push('today');
        else if (st.from || st.to) parts.push((st.from || '…') + ' – ' + (st.to || 'today'));
        active.hidden = !parts.length && !st.channel;
        active.replaceChildren(...[
          st.channel ? h('span', { class: 'cv-ac-chanchip' }, h('span', { class: 'cv-ellipsis', text: 'Channel: ' + (st.channelTitle || 'one channel') }),
            h('button', { type: 'button', 'aria-label': 'Remove channel filter', title: 'Show all channels', html: ui.icon('x', { size: 12 }), onClick: () => {
              st.channel = ''; st.channelTitle = '';
              try { history.replaceState(null, '', location.pathname + location.search + '#/activity' + (st.team ? '?team=' + encodeURIComponent(st.team) : '')); } catch (e) { /* ignore */ }
              syncFilterUi(); reload();
            } })) : null,
          parts.length ? h('span', { text: 'Showing ' + parts.join(' · ') }) : null,
          parts.length ? h('button', { type: 'button', class: 'cv-link', text: 'Clear', onClick: clearAll }) : null].filter(Boolean));
      }

      /* ---- timeline ---- */
      const timeline = h('div', { class: 'cv-ac-timeline', 'aria-live': 'polite' });
      const moreBtn = ui.button('Load older', { kind: 'ghost', icon: 'chevronDown' });
      moreBtn.hidden = true;
      moreBtn.addEventListener('click', () => ui.busy(moreBtn, () => load(false)));
      el.appendChild(h('section', { class: 'cv-ac-main' }, timeline, h('div', { class: 'cv-ac-more' }, moreBtn)));

      /* ---- teams (names + filter) ---- */
      api.get('/api/teams').then(r => {
        st.teams = api.list(r, 'teams');
        st.teams.forEach(t => { st.teamMap[t.id] = t; teamSel.appendChild(h('option', { value: t.id, text: ui.teamLabel(t.name) })); });
        syncFilterUi();
        if (st.items.length) draw();
      }).catch(() => { /* names fall back to team_name on rows */ });

      function visible(it) {
        if (st.groups.size !== GROUPS.length) { const g = groupOf(it.action); if (!g || !st.groups.has(g.key)) return false; }
        const t = Date.parse(it.at);
        if (st.from && t < localMidnight(st.from)) return false;
        return true;
      }
      function pastFrom() {
        if (!st.from || !st.items.length) return false;
        return Date.parse(st.items[st.items.length - 1].at) < localMidnight(st.from);
      }

      async function load(reset) {
        const seq = reset ? ++st.seq : st.seq;
        let before = reset ? (st.to ? new Date(localMidnight(st.to) + 86400000).toISOString() : '') : st.next;
        if (reset) { st.items = []; st.next = null; st.error = null; }
        st.loading = true;
        if (reset) drawLoading();
        try {
          // Fetch a page; when filtering client-side keep pulling (max 4 pages) until something shows.
          for (let round = 0; round < 4; round++) {
            const sf = serverFilter(st.groups);
            const r = await api.get('/api/activity', { team: st.team, channel: st.channel, action: sf.action, group: sf.group, before: before || '', limit: 50 });
            if (seq !== st.seq || !el.isConnected) return;
            let items = api.list(r, 'items');
            if (st.channel) items = items.filter(it => String(it.channel_id) === st.channel);   // in case the server ignores channel=
            st.items = st.items.concat(items);
            if (st.channel && !st.channelTitle) { const hit = items.find(it => it.channel_title); if (hit) { st.channelTitle = hit.channel_title; syncFilterUi(); } }
            st.next = (r && (r.next || r.nextBefore)) || (items.length === 50 ? items[items.length - 1].at : null);
            if (r && r.summary) st.summary = r.summary;
            before = st.next;
            const shown = st.items.filter(visible).length;
            if (!st.next || pastFrom() || shown >= 15 || reset === false) break;
          }
        } catch (e) {
          if (seq !== st.seq || !el.isConnected) return;
          if (reset) st.error = e; else ui.toast(e.message, 'error');
        } finally { st.loading = false; }
        draw();
      }
      const reload = () => load(true);

      function drawLoading() {
        timeline.replaceChildren(h('div', { class: 'cv-card' }, ui.skeleton('list', 8)));
        moreBtn.hidden = true;
      }

      function drawSummary() {
        const s = st.summary || {};
        const parts = [];
        if (s.revealsToday != null) parts.push(ui.fmtInt(s.revealsToday) + (s.revealsToday === 1 ? ' reveal' : ' reveals') + ' today');
        if (s.activeKeys != null) parts.push(ui.fmtInt(s.activeKeys) + ' active keys');
        if (s.blockedToday != null) parts.push(s.blockedToday ? ui.fmtInt(s.blockedToday) + ' blocked today' : 'no lockouts today');
        if (subEl) subEl.textContent = parts.length ? parts.join(' · ') : 'Every reveal, copy and change — who, what, when.';
      }

      function draw() {
        drawSummary();
        if (st.error) { timeline.replaceChildren(h('div', { class: 'cv-card' }, ui.errorState(st.error, reload))); moreBtn.hidden = true; return; }
        const rows = st.items.filter(visible);
        moreBtn.hidden = !st.next || pastFrom();
        if (!rows.length && onlyToday() && filterCount() === 1) {
          timeline.replaceChildren(h('div', { class: 'cv-card' }, ui.empty({
            icon: 'activity', title: 'Quiet day so far', text: 'Nothing logged today.',
            action: { label: 'Show earlier days', icon: 'clock', onClick: clearAll },
          })));
          return;
        }
        if (!rows.length) {
          const filtered = filterCount() > 0;
          timeline.replaceChildren(h('div', { class: 'cv-card' }, ui.empty({
            icon: 'activity', title: filtered ? 'Nothing matches these filters' : 'No activity yet',
            text: filtered ? (st.next ? 'Nothing in the loaded entries. Load older to look further back.' : 'Try another team, action or date.') : 'Unlocks, reveals, copies and edits show up here the moment they happen.',
            action: filtered ? { label: 'Clear filters', icon: 'x', onClick: clearAll } : null,
          })));
          return;
        }
        const frag = document.createDocumentFragment();
        let curDay = null, list = null, last = null;
        // Calm-up: consecutive rows with the same actor + action + channel fold into one row "×N".
        const same = (a, b) => a && b && (a.key_id || a.key_name || '') === (b.key_id || b.key_name || '') && a.action === b.action && (a.channel_id || '') === (b.channel_id || '');
        rows.forEach(it => {
          const t = Date.parse(it.at);
          const dk = isFinite(t) ? dayKey(t) : 'x';
          if (dk !== curDay) {
            curDay = dk; last = null;
            frag.appendChild(h('h2', { class: 'cv-ac-day', text: isFinite(t) ? dayLabel(t) : 'Unknown date' }));
            list = h('ol', { class: 'cv-ac-list cv-card' });
            frag.appendChild(list);
          }
          if (last && same(last.it, it)) {
            last.n++;
            last.badge.textContent = '×' + last.n;
            last.badge.hidden = false;
            last.badge.title = last.n + ' times, first at ' + (isFinite(t) ? timeLabel(t) : '—');
            return;
          }
          const r = row(it, t);
          last = { it, n: 1, badge: r.querySelector('.cv-ac-times') };
          list.appendChild(r);
        });
        timeline.replaceChildren(frag);
      }

      function row(it, t) {
        const g = groupOf(it.action);
        const fail = isFail(it.action);
        const team = (st.teamMap[it.team_id] && st.teamMap[it.team_id].name) || it.team_name || '';
        const where = it.city || (it.ip ? it.ip : '');
        const dev = device(it.ua);
        return h('li', { class: 'cv-ac-row' + (fail ? ' is-fail' : '') },
          h('span', { class: 'cv-ac-dot cv-ac-tone-' + (fail ? 'rose' : (g ? g.tone : 'muted')), title: g ? g.label : it.action }),
          h('div', { class: 'cv-ac-text', html: sentence(it, st.team ? '' : team) }),
          h('span', { class: 'cv-ac-times cv-num', hidden: true }),
          h('span', { class: 'cv-ac-meta', title: [it.ip, dev, it.ua].filter(Boolean).join('\n') || null },
            h('time', { class: 'cv-num', datetime: it.at || '', title: isFinite(t) ? new Date(t).toLocaleString() : '', text: isFinite(t) ? timeLabel(t) : '—' }),
            where ? h('span', { class: 'cv-ac-where', html: (mobile(it.ua) ? ui.icon('phone', { size: 12 }) : '') + '<span class="cv-ellipsis">' + ui.esc(where) + '</span>' }) : null));
      }

      function clearAll() {
        st.team = '';
        GROUPS.forEach(g => st.groups.add(g.key));
        fromIn.value = toIn.value = ''; st.from = st.to = '';
        syncFilterUi();
        reload();
      }

      if (st.channel) {
        api.get('/api/channels/' + encodeURIComponent(st.channel)).then(r => {
          const c = (r && (r.channel || r)) || {};
          if (c.title && el.isConnected && st.channel) { st.channelTitle = c.title; syncFilterUi(); }
        }).catch(() => { /* title falls back to the log rows */ });
      }
      syncFilterUi();
      await load(true);
    },
  };
})();
