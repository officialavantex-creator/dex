/* "N channels monetized!" celebration (2026-12-10).
   On app start (never on the login screen) GET /api/celebrate lists the channels the automatic check newly
   monetized that this key has not been shown yet. Nothing back = nothing shown. "Nice" closes the card and
   POSTs /api/celebrate/seen {ids}, so each key sees a channel once. No library: DOM confetti + CSS keyframes,
   gone by itself after ~4 s, skipped under prefers-reduced-motion. Styles: css/celebrate.css. */
(function () {
  'use strict';
  const CV = window.CV = window.CV || {};
  const COLORS = ['var(--cv-accent)', 'var(--cv-success)', 'var(--cv-warn)', 'var(--cv-danger)', 'var(--cv-teal)', 'var(--cv-violet)'];
  const CONFETTI_MS = 4200;
  let openEl = null;

  function confetti(layer) {
    const reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (reduce) return;
    const n = Math.max(40, Math.min(110, Math.round(window.innerWidth / 12)));
    const frag = document.createDocumentFragment();
    for (let i = 0; i < n; i++) {
      const b = document.createElement('i');
      const w = 6 + Math.random() * 6;
      b.className = 'cv-cel-bit' + (i % 5 === 0 ? ' is-round' : '');
      b.style.cssText = 'left:' + (Math.random() * 100).toFixed(2) + '%;width:' + w.toFixed(1) + 'px;height:' + (w * (0.5 + Math.random() * 1.1)).toFixed(1) + 'px;' +
        'background:' + COLORS[i % COLORS.length] + ';animation-delay:' + (Math.random() * 1.1).toFixed(2) + 's;animation-duration:' + (2.3 + Math.random() * 1.6).toFixed(2) + 's;' +
        '--dx:' + Math.round((Math.random() - 0.5) * 220) + 'px;--rot:' + Math.round(360 + Math.random() * 720) * (i % 2 ? 1 : -1) + 'deg';
      frag.appendChild(b);
    }
    layer.appendChild(frag);
    setTimeout(() => { layer.replaceChildren(); }, CONFETTI_MS + 1200); // longest piece: 1.1 s delay + 3.9 s fall
  }

  function close(ids) {
    if (!openEl) return;
    const el = openEl;
    openEl = null;
    document.removeEventListener('keydown', onKey, true);
    el.remove();
    // Seen is seen, however the card was closed. A failed POST only means it shows once more next time.
    if (ids && ids.length) CV.api.post('/api/celebrate/seen', { ids }).catch(() => {});
  }
  let onKey = () => {};

  /** show([{id,title,avatar,team_name,subs,at}]) */
  function show(list) {
    const ui = CV.ui, h = ui.h;
    if (openEl || !list || !list.length) return;
    const ids = list.map(c => c.id);
    const n = list.length;
    const layer = h('div', { class: 'cv-cel-sky', 'aria-hidden': 'true' });
    const nice = h('button', { type: 'button', class: 'cv-btn cv-btn-primary cv-cel-nice', text: 'Nice', onClick: () => close(ids) });
    const card = h('div', { class: 'cv-cel-card', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'cv-cel-title' },
      h('div', { class: 'cv-cel-emoji', 'aria-hidden': 'true', text: '🎉' }),
      h('h2', { class: 'cv-cel-title', id: 'cv-cel-title', text: n + (n === 1 ? ' channel' : ' channels') + ' monetized!' }),
      h('p', { class: 'cv-cel-sub', text: 'Ads started showing since your last visit.' }),
      h('div', { class: 'cv-cel-list' }, list.map(c => h('a', { class: 'cv-cel-row', href: '#/channels/' + encodeURIComponent(c.id) + '/overview', onClick: () => close(ids) },
        ui.avatar(c.avatar, c.title, 36),
        h('span', { class: 'cv-cel-who' },
          h('span', { class: 'cv-cel-name cv-ellipsis', text: c.title || 'Untitled channel' }),
          h('span', { class: 'cv-cel-meta', text: [c.team_name ? ui.teamLabel(c.team_name) : '', c.subs != null ? ui.fmtInt(c.subs) + ' subscribers' : ''].filter(Boolean).join(' · ') })),
        h('span', { class: 'cv-chip cv-chip-success', text: 'Monetized' })))),
      nice);
    openEl = h('div', { class: 'cv-cel' }, layer, card);
    onKey = e => { if (e.key === 'Escape') { e.preventDefault(); close(ids); } };
    document.addEventListener('keydown', onKey, true);
    document.body.appendChild(openEl);
    confetti(layer);
    try { nice.focus({ preventScroll: true }); } catch (e) { /* ignore */ }
  }

  /** Ask the server; quiet on every failure (an older server without the route, offline, 401). */
  async function check() {
    if (!CV.session || !CV.session.authed || openEl) return;
    let resp;
    try { resp = await CV.api.get('/api/celebrate'); } catch (e) { return; }
    if (!CV.session || !CV.session.authed) return; // locked / signed out meanwhile
    const list = CV.api.list(resp, 'channels').filter(c => c && c.id != null);
    if (list.length) show(list);
  }

  CV.celebrate = { check, show, close: () => close(null) };
})();
