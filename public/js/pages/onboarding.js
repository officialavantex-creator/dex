/* Onboarding checklist: a slot at the top of the admin Overview.
   API: GET /api/onboarding (admin) -> { steps: { channel, team, invite, gemini, nexlev }, done } (lib/routes/)
   · mock: js/mock/account.js (&ob=new | mid) · styles: css/pages/auth.css (cv-au-ob-).
   ctx = { overview, account, session, isAdmin, refresh() }. Draws into `container` only.
   Draws NOTHING when the three needed steps are done (the Gemini / NexLev step is optional) or when the person
   pressed "Hide checklist": an established workspace never sees it and the Overview keeps its place.
   Storage: one flag, localStorage "cv.ob.hide.<key id>" = "1" (which sign-in hid the card; nothing secret). */
(function () {
  'use strict';
  const CV = window.CV = window.CV || {};

  const flagKey = () => 'cv.ob.hide.' + ((CV.session && CV.session.key && CV.session.key.id) || 'me');
  const isHidden = () => { try { return localStorage.getItem(flagKey()) === '1'; } catch (e) { return false; } };
  const hide = () => { try { localStorage.setItem(flagKey(), '1'); } catch (e) { /* private mode: hidden until reload */ } };

  const STEPS = [
    { id: 'channel', label: 'Add your first channel', action: 'Add channel', href: '#/channels?add=1', done: s => !!s.channel },
    { id: 'team', label: 'Create a team', action: 'Create team', href: '#/teams', done: s => !!s.team },
    { id: 'invite', label: 'Invite a teammate', action: 'Invite', href: '#/settings/invites', done: s => !!s.invite },
    { id: 'ai', label: 'Connect Gemini or NexLev', action: 'Connect', href: '#/settings/integrations', optional: true, done: s => !!(s.gemini || s.nexlev) },
  ];

  CV.overviewSlots.register({
    id: 'onboarding', order: 10,
    async render(container /* , ctx */) {
      if (isHidden()) return;
      let o;
      try { o = await CV.api.get('/api/onboarding'); } catch (e) { return; }   // not an admin, or an older server: no card
      if (!o || o.done || !o.steps || !container.isConnected) return;
      const steps = o.steps;
      const needed = STEPS.filter(s => !s.optional);
      const doneN = needed.filter(s => s.done(steps)).length;
      if (doneN >= needed.length) return;                                      // only the optional step is left: no card

      const ui = CV.ui, h = ui.h;
      const pct = Math.round(100 * doneN / needed.length);
      const next = STEPS.find(s => !s.optional && !s.done(steps));
      const card = h('section', { class: 'cv-card cv-au-ob', 'aria-label': 'Get started' });
      const hideBtn = h('button', { type: 'button', class: 'cv-au-ob-hide', text: 'Hide checklist' });
      hideBtn.addEventListener('click', () => {
        hide();
        card.remove();
        ui.toast('Checklist hidden.', 'info');
      });

      const items = STEPS.map((s, i) => {
        const ok = s.done(steps);
        const mark = h('span', { class: 'cv-au-ob-mark', 'aria-hidden': 'true' }, ok ? ui.iconEl('check') : String(i + 1));
        const text = h('span', { class: 'cv-au-ob-text' },
          h('span', { class: 'cv-au-ob-label', text: s.label }),
          h('span', { class: 'cv-au-ob-sub' }, ok ? 'Done' : [h('span', { class: 'cv-au-ob-act', text: s.action }), s.optional ? h('span', { class: 'cv-au-ob-opt', text: 'Optional' }) : null]));
        if (ok) return h('div', { class: 'cv-au-ob-step is-done' }, mark, text);
        return h('a', { class: 'cv-au-ob-step' + (s === next ? ' is-next' : ''), href: s.href, 'aria-label': s.label + ': ' + s.action }, mark, text, h('span', { class: 'cv-au-ob-go', 'aria-hidden': 'true' }, ui.iconEl('arrowRight')));
      });

      card.append(
        h('div', { class: 'cv-au-ob-head' },
          h('h3', { class: 'cv-au-ob-title', text: 'Get started' }),
          h('span', { class: 'cv-au-ob-count' }, h('b', { text: String(doneN) }), ' of ' + needed.length + ' done'),
          h('span', { class: 'cv-au-ob-bar', role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': String(pct), 'aria-label': 'Setup progress' }, h('i', { style: { width: Math.max(4, pct) + '%' } })),
          hideBtn),
        h('div', { class: 'cv-au-ob-steps' }, items));
      container.appendChild(card);
    },
  });
})();
