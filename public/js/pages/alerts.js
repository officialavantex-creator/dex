/* Alerts page (#/alerts). Sleek pass: one calm list.
   GET /api/alerts -> {alerts:[{id, channel_id, kind, severity, message, created_at, channel_title, channel_avatar, team_name}], total}
   POST /api/alerts/:id/handle (edit perm). Alert rules live in Settings → Alerts (#/settings?tab=alerts). */
(function () {
  'use strict';
  const CV = window.CV = window.CV || {};
  CV.pages = CV.pages || {};

  function ensureCss() {
    if (document.querySelector('link[data-cv-css="alerts"]')) return;
    const l = document.createElement('link');
    l.rel = 'stylesheet'; l.href = 'css/pages/alerts.css'; l.setAttribute('data-cv-css', 'alerts');
    document.head.appendChild(l);
  }

  /* Filter groups: kind -> segment. Kinds outside these show under All only. */
  const GROUPS = [
    { key: 'all', label: 'All', kinds: null },
    { key: 'security', label: 'Security', kinds: ['twofa_off', 'strike', 'terminated'] },
    { key: 'growth', label: 'Growth', kinds: ['sub_drop', 'demonetized', 'review_risk'] }, // 2026-12-10: + lost monetization, + review risk
    { key: 'uploads', label: 'Uploads', kinds: ['no_upload'] },
  ];
  function groupOf(kind) {
    for (let i = 1; i < GROUPS.length; i++) if (GROUPS[i].kinds.indexOf(kind) >= 0) return GROUPS[i].key;
    return 'other';
  }

  function daysIn(msg) { const m = /(\d+)\s*days?/i.exec(msg || ''); return m ? +m[1] : null; }
  function pctIn(msg) { const m = /(\d+(?:\.\d+)?)\s*%/.exec(msg || ''); return m ? +m[1] : null; }
  const KIND = {
    strike: a => 'Strike on the channel',
    twofa_off: a => '2FA turned off',
    sub_drop: a => { const p = pctIn(a.message); return p != null ? 'Subscribers down ' + p + '% in 7 days' : 'Subscriber drop'; },
    no_upload: a => { const d = daysIn(a.message); return d != null ? 'No upload in ' + d + ' days' : 'No recent upload'; },
    backup_low: a => { const m = /only\s+(\d+)/i.exec(a.message || ''); return 'Backup codes running low' + (m ? ' (' + m[1] + ' left)' : ''); },
    fetch_failed: a => 'YouTube refresh failing',
    terminated: a => 'Channel gone on YouTube',
    demonetized: a => a.message || 'Ads stopped showing on its newest videos', // 2026-12-10: the dates matter, show the text itself
    review_risk: a => a.message || 'High risk in the monetization review', // 2026-12-10: level + label are the message
  };
  const lineOf = a => (KIND[a.kind] ? KIND[a.kind](a) : (a.message || String(a.kind || 'Alert').replace(/_/g, ' ')));
  const SEV = s => (s === 'danger' || s === 'warn' || s === 'info' ? s : 'info');
  /* Calm-up: 2+ info alerts of one kind fold into one line ("12 channels low on backup codes"). */
  const FOLD = {
    backup_low: 'low on backup codes', no_upload: 'with no recent upload', sub_drop: 'losing subscribers', twofa_off: 'with 2FA off',
    fetch_failed: 'failing to refresh', terminated: 'gone on YouTube', strike: 'with a strike', demonetized: 'that lost monetization', review_risk: 'at risk in the monetization review',
    gmail_keep_suggest: 'with a Gmail to keep', gmail_drop_suggest: 'with a Gmail to drop',
  };
  const foldLine = (kind, n) => (FOLD[kind] ? n + ' channels ' + FOLD[kind] : n + ' alerts · ' + String(kind || 'alert').replace(/_/g, ' '));

  /* Gmail-pool alerts computed on the fly by the server (ids like "gmail_request:<id>"): they are not stored,
     cannot be "handled" and clear by themselves. They link to the place where they get fixed instead. */
  const VIRTUAL = { gmail_pool_low: 1, gmail_request: 1, gmail_unsecured: 1, gmail_retry_ready: 1 };
  const isVirtual = a => !!(a && (a.virtual || VIRTUAL[a.kind] || String(a.id || '').indexOf(':') > 0 || a.id === 'gmail_pool_low'));
  function alertTarget(a) {
    if (a.kind === 'gmail_request') return { href: '#/gmails?tab=requests', label: 'Requests' };
    if (a.kind === 'gmail_pool_low') return { href: '#/gmails/import', label: 'Import' };
    if (a.kind === 'gmail_retry_ready') return { href: '#/gmails?tab=wasted', label: 'Open Wasted' };
    if (a.kind === 'gmail_unsecured') return { href: '#/gmails?tab=unsecured', label: 'Not secured' };
    if ((a.kind === 'gmail_drop_suggest' || a.kind === 'gmail_keep_suggest') && !a.channel_id) return { href: '#/gmails?tab=suggest', label: 'Suggestions' };
    if (a.channel_id) return { href: '#/channels/' + encodeURIComponent(a.channel_id) + '/overview', label: 'Open' };
    return { href: '#/alerts', label: 'Alerts' };
  }
  const titleOf = a => a.channel_title || (a.kind === 'gmail_request' ? (a.team_name ? CV.ui.teamLabel(a.team_name) : 'Gmail request')
    : a.kind === 'gmail_pool_low' ? 'Gmail pool' : a.kind === 'gmail_retry_ready' ? 'Wasted Gmails' : a.kind === 'gmail_unsecured' ? (a.email_hint || a.gmail_email || (a.count ? 'Gmails' : 'Gmail')) : 'Untitled channel');
  CV.alertInfo = { isVirtual, target: alertTarget, title: titleOf };

  CV.pages['alerts'] = {
    title: 'Alerts',
    render(el, params) {
      ensureCss();
      const ui = CV.ui, api = CV.api, h = ui.h;
      const query = (params && params.query) || {};
      let filter = GROUPS.some(g => g.key === query.f) ? query.f : 'all';
      let alerts = [];

      el.classList.add('cv-al-page');
      const sub = h('p', { class: 'cv-lead cv-al-lead', text: 'Things that need a human.' });
      const seg = h('div', { class: 'cv-seg cv-al-seg', role: 'tablist', 'aria-label': 'Filter alerts' });
      const listBox = h('div', { class: 'cv-al-listwrap', 'aria-live': 'polite' });
      const foot = h('p', { class: 'cv-al-foot' });
      // Banner: a thin heartbeat line; the second line flips to "Nothing is broken." at zero alerts
      const pulse = ui.frag('<svg class="cv-bn-pulse" viewBox="0 0 260 84" fill="none" aria-hidden="true">' +
        '<path d="M0 46H78l8-10 8 10h12l9-34 13 62 10-44 7 16h30l6-7 6 7H260" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>' +
        '<circle cx="232" cy="46" r="3" fill="currentColor"/></svg>');
      const heroEl = ui.banner({ tone: 'teal', italic: 'Fix it', sub: 'before it breaks.', bold: 'breaks', art: pulse });
      el.append(heroEl,
        h('div', { class: 'cv-al-top' }, sub, seg),
        listBox, foot);

      if (CV.isAdmin()) foot.innerHTML = ui.icon('settings', { size: 14 }) + '<span>Choose what creates an alert in <a class="cv-link" href="#/settings?tab=alerts">Settings → Alerts</a>.</span>';
      else foot.innerHTML = ui.icon('info', { size: 14 }) + '<span>New alerts show up after each daily refresh.</span>';

      /* ---------- segmented filter ---------- */
      function counts() {
        const c = { all: alerts.length, security: 0, growth: 0, uploads: 0, other: 0 };
        alerts.forEach(a => { c[groupOf(a.kind)]++; });
        return c;
      }
      function drawSeg() {
        const c = counts();
        seg.replaceChildren(...GROUPS.map(g => {
          const on = filter === g.key;
          return h('button', {
            type: 'button', role: 'tab', class: on ? 'is-active' : '', 'aria-selected': on ? 'true' : 'false',
            html: ui.esc(g.label) + (c[g.key] ? ' <span class="cv-al-segn">' + c[g.key] + '</span>' : ''),
            onClick: () => { if (filter === g.key) return; filter = g.key; syncHash(); drawSeg(); drawList(); },
          });
        }));
        const n = alerts.length;
        sub.textContent = n ? (n === 1 ? 'One thing needs a human.' : n + ' things need a human.') : 'Nothing needs a human right now.';
        if (n) heroEl.setSub('before it breaks.', 'breaks'); else heroEl.setSub('Nothing is broken.', 'broken');
      }
      function syncHash() {
        const want = '#/alerts' + (filter === 'all' ? '' : '?f=' + filter);
        if (location.hash !== want) { try { history.replaceState(null, '', location.pathname + location.search + want); } catch (e) { /* ignore */ } }
      }

      /* ---------- list ---------- */
      function visible() {
        if (filter === 'all') return alerts;
        return alerts.filter(a => groupOf(a.kind) === filter);
      }
      function drawList() {
        const items = visible();
        if (!alerts.length) {
          listBox.replaceChildren(h('div', { class: 'cv-card cv-al-clear' },
            h('div', { class: 'cv-al-clear-badge', html: ui.icon('shieldCheck', { size: 26 }) }),
            h('h2', { class: 'cv-al-clear-title', text: 'All clear' }),
            h('p', { class: 'cv-al-clear-text', text: 'No channel needs a human right now.' })));
          return;
        }
        if (!items.length) {
          const g = GROUPS.find(x => x.key === filter);
          listBox.replaceChildren(h('div', { class: 'cv-card' }, ui.empty({
            icon: 'check', compact: true, title: 'Nothing under ' + (g ? g.label : 'this filter'),
            action: { label: 'Show all', onClick: () => { filter = 'all'; syncHash(); drawSeg(); drawList(); } },
          })));
          return;
        }
        const list = h('div', { class: 'cv-card cv-al-list' });
        const byKind = {};
        const foldable = a => SEV(a.severity) === 'info' && a.channel_id && !isVirtual(a);
        items.forEach(a => { if (foldable(a)) (byKind[a.kind] = byKind[a.kind] || []).push(a); });
        const placed = {};
        items.forEach(a => {
          const grp = foldable(a) ? byKind[a.kind] : null;
          if (!grp || grp.length < 2) { list.appendChild(alertRow(a)); return; }
          if (placed[a.kind]) return;
          placed[a.kind] = true;
          list.appendChild(groupRow(a.kind, grp));
        });
        listBox.replaceChildren(list);
      }

      function groupRow(kind, grp) {
        const kids = h('div', { class: 'cv-al-kids', hidden: true });
        const chev = h('span', { class: 'cv-al-chev', html: ui.icon('chevronRight', { size: 14 }) });
        const row = h('div', { class: 'cv-al-row cv-al-group is-info', role: 'button', tabindex: '0', 'aria-expanded': 'false', 'data-kind': kind },
          h('span', { class: 'cv-al-dot' }),
          h('span', { class: 'cv-al-msg cv-al-gline', text: foldLine(kind, grp.length) }),
          chev);
        let filled = false;
        function toggle() {
          const open = kids.hidden;
          if (open && !filled) { filled = true; grp.forEach(a => kids.appendChild(alertRow(a))); }
          kids.hidden = !open;
          row.setAttribute('aria-expanded', open ? 'true' : 'false');
          row.classList.toggle('is-open', open);
        }
        row.addEventListener('click', toggle);
        row.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); } });
        return h('div', { class: 'cv-al-fold' }, row, kids);
      }

      function openChannel(a) { location.hash = alertTarget(a).href; }

      function alertRow(a) {
        const sev = SEV(a.severity);
        const title = titleOf(a);
        const virtual = isVirtual(a);
        const team = a.team_name && CV.isAdmin() ? ui.teamLabel(a.team_name) : '';
        const end = h('span', { class: 'cv-al-end' },
          h('time', { class: 'cv-al-time', datetime: a.created_at || '', title: a.created_at ? ui.fmtDateTime(a.created_at) : null, text: a.created_at ? ui.timeAgo(a.created_at) : '' }));
        const row = h('div', { class: 'cv-al-row is-' + sev, role: 'link', tabindex: '0', 'data-id': a.id, 'data-kind': a.kind, title: 'Open ' + title + (team ? ' · ' + team : '') },
          h('span', { class: 'cv-al-dot', title: sev === 'danger' ? 'Urgent' : sev === 'warn' ? 'Warning' : 'Info' }),
          ui.avatar(a.channel_avatar || a.picture, title, 24),
          h('span', { class: 'cv-al-name cv-ellipsis', text: title }),
          a.kind === 'demonetized' ? h('span', { class: 'cv-chip cv-chip-danger cv-al-chip', text: 'Demonetized' }) : null,
          h('span', { class: 'cv-al-msg', title: a.message || null, text: lineOf(a) }),
          end);
        if (a.kind === 'demonetized' && !virtual) {
          // 2026-12-10: "Run review" opens the Review page with this channel filled in (#/review?c=<link>).
          const ref = a.channel_url || a.channel_handle || '';
          end.appendChild(h('a', { class: 'cv-al-done cv-al-act', href: '#/review' + (ref ? '?c=' + encodeURIComponent(ref) : ''), title: 'Review this channel', text: 'Run review' }));
        }
        // 2026-12-10: review risk -> the Review page (Needs fixing has the report).
        if (a.kind === 'review_risk' && !virtual) end.appendChild(h('a', { class: 'cv-al-done cv-al-act', href: '#/review', title: 'Open the Review page', text: 'Open review' }));
        if (virtual) {
          // Not stored: no "Handled" (it clears itself) — link to where it gets fixed.
          const t = alertTarget(a);
          end.appendChild(h('a', { class: 'cv-al-done', href: t.href, title: 'Clears by itself once fixed', html: ui.esc(t.label) + ' ' + ui.icon('chevronRight', { size: 13 }) }));
        } else if (CV.can('edit')) {
          const done = h('button', { type: 'button', class: 'cv-al-done', title: 'Mark handled', html: ui.icon('check', { size: 13 }) + 'Handled' });
          done.addEventListener('click', e => { e.stopPropagation(); markHandled(a, row, done); });
          end.appendChild(done);
        }
        row.addEventListener('click', e => { if (e.target.closest('button,a')) return; openChannel(a); });
        row.addEventListener('keydown', e => { if (e.target === row && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); openChannel(a); } });
        return row;
      }

      async function markHandled(a, row, btn) {
        try {
          await ui.busy(btn, () => api.post('/api/alerts/' + encodeURIComponent(a.id) + '/handle'));
        } catch (e) {
          if (e && e.status === 404) { /* already handled elsewhere: drop it */ }
          else { ui.toast(e.message || 'Could not mark as handled.', 'error'); return; }
        }
        alerts = alerts.filter(x => x.id !== a.id);
        drawSeg();
        if (CV.refreshBadges) CV.refreshBadges(alerts.length);
        ui.toast('Marked handled · ' + (a.channel_title || 'channel'), 'success');
        const inFold = !!row.closest('.cv-al-fold');
        removeRow(row, () => { if (!visible().length || inFold) drawList(); });
      }
      function removeRow(row, after) {
        const reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        if (reduce || !row.isConnected) { row.remove(); after(); return; }
        row.style.maxHeight = row.offsetHeight + 'px';
        void row.offsetHeight;
        row.classList.add('is-leaving');
        let finished = false;
        const fin = () => { if (finished) return; finished = true; row.remove(); after(); };
        row.addEventListener('transitionend', e => { if (e.propertyName === 'max-height') fin(); });
        setTimeout(fin, 600);
      }

      /* ---------- load ---------- */
      async function load() {
        seg.replaceChildren();
        listBox.replaceChildren(h('div', { class: 'cv-card' }, ui.skeleton('list', 5)));
        let resp;
        try { resp = await api.get('/api/alerts'); }
        catch (e) {
          if (e && e.status === 401) return;
          if (!el.isConnected) return;
          listBox.replaceChildren(h('div', { class: 'cv-card' }, ui.errorState(e, load)));
          return;
        }
        if (!el.isConnected) return;
        alerts = api.list(resp, 'alerts').filter(a => a && a.id != null);
        drawSeg(); drawList();
        if (CV.refreshBadges) CV.refreshBadges(alerts.length);
      }
      load();
    },
  };
})();
