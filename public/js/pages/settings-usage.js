/* Settings tab "Usage" (#/settings/usage), admin only.
   section 1.4 (GET /api/limits) · mock: js/mock/workspace.js · styles: css/pages/integrations.css (cv-ig-u-).
   One row per limit with a bar. Numbers come from the server and are written as text. */
(function () {
  'use strict';
  const CV = window.CV = window.CV || {};

  const COUNTS = [
    ['channels', 'Channels'], ['teams', 'Teams'], ['keys', 'People and keys'], ['gmails', 'Gmails'],
    ['aiKeys', 'AI keys'], ['nexlevAccounts', 'NexLev accounts'], ['financeEntries', 'Finance entries'],
  ];
  const TODAY = [
    ['ytFetchPerDay', 'YouTube fetches'], ['reviewsPerDay', 'Channel reviews'], ['titleChecksPerDay', 'Title checks'], ['aiCallsPerDay', 'AI calls'],
    ['assistantWorkspacePerDay', 'Assistant questions, whole workspace'], ['assistantPerDay', 'Assistant questions, per person'],
  ];

  CV.settingsTabs.register({
    id: 'usage', label: 'Usage', icon: 'activity', adminOnly: true, order: 30,
    async render(container, ctx) {
      const ui = CV.ui, h = ui.h;
      container.replaceChildren(ui.skeleton('card', 2));
      let d;
      try { d = await CV.api.get('/api/limits'); }
      catch (e) {
        if (container.isConnected) container.replaceChildren(h('div', { class: 'cv-card' }, ui.errorState(e, () => ctx.go('usage'))));
        return;
      }
      if (!container.isConnected) return;                       // the person already went elsewhere

      const row = (c, label) => {
        const used = Math.max(0, Number(c.used) || 0), max = Math.max(0, Number(c.max) || 0);
        const pct = max ? Math.min(100, Math.round(100 * used / max)) : 0;
        const tone = max && used >= max ? ' is-full' : pct >= 80 ? ' is-near' : '';
        return h('div', { class: 'cv-st-row cv-ig-u-row' + tone },
          h('div', { class: 'cv-st-row-text' },
            h('div', { class: 'cv-st-row-title', text: label }),
            tone ? h('div', { class: 'cv-st-row-hint', text: tone === ' is-full' ? 'Limit reached' : 'Almost full' }) : null),
          h('div', { class: 'cv-ig-u-num' }, h('b', { text: ui.fmtInt(used) }), h('span', { text: ' of ' + ui.fmtInt(max) })),
          h('div', { class: 'cv-meter-track cv-ig-u-bar', role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': String(max), 'aria-valuenow': String(used), 'aria-label': label },
            h('span', { class: 'cv-meter-fill', style: { width: (used && pct < 2 ? 2 : pct) + '%' } })),
          h('div', { class: 'cv-ig-u-pct', text: pct + '%' }));
      };
      const rows = (list, src) => list.filter(p => src && src[p[0]] && src[p[0]].max != null).map(p => row(src[p[0]], p[1]));
      const section = (icon, title, sub, body) => h('section', { class: 'cv-st-card' },
        h('header', { class: 'cv-st-head' },
          h('span', { class: 'cv-st-ico' }, ui.iconEl(icon)),
          h('div', null, h('h3', { class: 'cv-st-title', text: title }), h('p', { class: 'cv-st-sub', text: sub }))),
        h('div', { class: 'cv-st-rows' }, body));

      const holds = rows(COUNTS, d.counts), today = rows(TODAY, d.today);
      /* The per-person assistant limit is counted per key, so the server sends no workspace total for it
         (lib/routes/, assistantPerDay): the row shows the number each person gets, without a bar. */
      const each = Number(d.limits && d.limits.assistantPerDay);
      if (!(d.today && d.today.assistantPerDay) && each > 0) today.push(h('div', { class: 'cv-st-row cv-ig-u-row' },
        h('div', { class: 'cv-st-row-text' },
          h('div', { class: 'cv-st-row-title', text: 'Assistant questions, per person' }),
          h('div', { class: 'cv-st-row-hint', text: 'Each person has their own count.' })),
        h('div', { class: 'cv-ig-u-num' }, h('b', { text: ui.fmtInt(each) }), h('span', { text: ' a day each' }))));
      let resets = 'Starts again at 00:00 UTC.';
      const t = Date.parse(d.resetsAt);
      if (isFinite(t) && t > Date.now()) resets = 'Starts again ' + ui.timeAgo(t) + ' (00:00 UTC).';

      const plan = typeof d.plan === 'string' && d.plan ? d.plan : 'standard';
      const mail = String((CV.brand || window.BRAND || {}).supportEmail || '');
      const mailOk = /^[^\s@<>"']+@[^\s@<>"']+\.[^\s@<>"']+$/.test(mail);

      container.replaceChildren(...[
        h('div', { class: 'cv-ig-u-plan' },
          h('span', { class: 'cv-ig-u-plan-label', text: 'Plan' }),
          h('span', { class: 'cv-ig-u-plan-name', text: plan })),
        holds.length ? section('vault', 'What this workspace holds', 'Saved right now.', holds) : null,
        today.length ? section('clock', 'Today', resets, today) : null,
        !holds.length && !today.length ? h('div', { class: 'cv-card' }, ui.empty({ icon: 'activity', title: 'No limits to show', text: 'This workspace has no limits set.' })) : null,
        h('p', { class: 'cv-ig-u-more' }, 'Need more? ',
          mailOk ? h('a', { class: 'cv-link', href: 'mailto:' + mail, text: 'Contact support' }) : 'Contact support',
          mailOk ? h('span', { class: 'cv-ig-u-mail', text: mail }) : null)].filter(Boolean));
    },
  });
})();
