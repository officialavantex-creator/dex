/* Settings (#/settings, #/settings/<tabId>): a TAB HOST. Every tab is registered by its own file:
     CV.settingsTabs.register({ id, label, icon?, adminOnly, order, render(container, ctx) })
   This file owns the host and the tab "General" (admin only): the workspace's own settings in four groups
   (Security · Alerts · Gmail rules · Backup & look), each a few cards with an icon header; numbers have − / +
   steppers; Gmail rules read as sentences. Toggles and numbers save at once, with a small "Saved" toast.
   GET /api/settings -> {security:{autoLockMin,askKeyBeforeReveal,clipboardClearSec}, alerts:{noUploadDays,subDropPct,twoFaOff,strike}}
   PUT /api/settings {security?|alerts?|gmailRules?, password?} -> same shape. A change that WEAKENS protection
   (askKeyBeforeReveal off, auto-lock off or longer, more wrong tries) needs the account password in the same
   request: the page asks for it (CV.ui.askPassword) and puts the old value back when the person cancels or is
   refused (owner_only, password_login_required, too_many_attempts).
   POST /api/admin/backup {password} -> full backup file, secrets still encrypted (falls back to the older
   POST /api/export; 404 on both = not built yet; 3 downloads a day). autoLockMin 0 = auto-lock off.
   Deep links: #/settings/general?tab=alerts opens that group (the older #/settings?tab=alerts still works). */
(function () {
  'use strict';
  const CV = window.CV = window.CV || {};
  CV.pages = CV.pages || {};

  function ensureCss() {
    if (document.querySelector('link[data-cv-css="settings"]')) return;
    const l = document.createElement('link');
    const m = /[?&]v=([^&#]+)/.exec((document.querySelector('script[src*="?v="]') || {}).src || '');
    l.rel = 'stylesheet'; l.href = 'css/pages/settings.css' + (m ? '?v=' + m[1] : ''); l.setAttribute('data-cv-css', 'settings');
    document.head.appendChild(l);
  }

  // General: one group at a time. #/settings/general?tab=alerts opens that group.
  const TABS = [['security', 'Security', 'lock'], ['alerts', 'Alerts', 'bell'], ['gmailRules', 'Gmail rules', 'mail'], ['backup', 'Backup & look', 'download']];
  const DEF = {
    security: { autoLockMin: 15, askKeyBeforeReveal: false, clipboardClearSec: 30 },
    alerts: { noUploadDays: 14, subDropPct: 5, twoFaOff: true, strike: true, demonetized: true },
    gmailRules: { minVideos: 10, dropMaxSubs: 100, dropMaxBestViews: 1000, dropMaxAvgViews: 100, keepMinSubs: 1000, keepMinBestViews: 10000, secureWithinHours: 48, enabled: true },
  };
  /* Numeric limits match the server's clamps. `off` = value that means "switched off" (shown as a switch). */
  const NUM = {
    autoLockMin: { min: 1, max: 1440, off: 0 }, clipboardClearSec: { min: 5, max: 600, off: 0 },
    noUploadDays: { min: 1, max: 365 }, subDropPct: { min: 1, max: 100, off: 0 },
    minVideos: { min: 1, max: 500 }, dropMaxSubs: { min: 1, max: 1000000 }, dropMaxBestViews: { min: 1, max: 100000000 }, dropMaxAvgViews: { min: 1, max: 100000000 },
    keepMinSubs: { min: 1, max: 100000000 }, keepMinBestViews: { min: 1, max: 1000000000 }, secureWithinHours: { min: 1, max: 720 },
  };
  const theme = () => (document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark');
  /** Which security settings a change makes weaker (the server's rule, lib/handler.js weakerSecurity). [] = none. */
  function weakerSecurity(cur, next) {
    const out = [];
    const looser = (a, b) => a !== b && a !== 0 && (b === 0 || b > a);   // 0 = off: nothing is looser than off
    if (cur.askKeyBeforeReveal === true && next.askKeyBeforeReveal !== true) out.push('"Ask again before reveal" is switched off');
    const a = Number(cur.autoLockMin) || 0, b = Number(next.autoLockMin) || 0;
    if (looser(a, b)) out.push(b === 0 ? 'Auto-lock is switched off' : 'Auto-lock waits longer (' + a + ' → ' + b + ' min)');
    if (Number(next.maxWrongTries) > Number(cur.maxWrongTries)) out.push('More wrong tries are allowed (' + cur.maxWrongTries + ' → ' + next.maxWrongTries + ')');
    return out;
  }
  const KEY_ONLY = 'You are signed in with an access key. Making security weaker and downloading a backup need a sign-in with e-mail and password.';

  /* ---------- the host ---------- */
  CV.pages['settings'] = {
    title: 'Settings',
    async render(el, params) {
      ensureCss();
      const ui = CV.ui, h = ui.h;
      params = params || {};
      const admin = CV.isAdmin();
      const tabs = CV.settingsTabs.list().filter(t => !t.adminOnly || admin);
      if (!tabs.length) { el.appendChild(h('div', { class: 'cv-card' }, ui.empty({ icon: 'lock', title: 'Admins only', text: 'Only admins can change settings.' }))); return; }
      // #/settings/<tabId>. An unknown or admin-only id opens the first tab the person may see.
      const want = params.tab || (params.query && TABS.some(t => t[0] === params.query.tab) ? 'general' : null);
      const cur = tabs.find(t => t.id === want) || tabs[0];
      const nav = h('nav', { class: 'cv-tabs cv-st-tabs', 'aria-label': 'Settings' }, tabs.map(t => h('a', {
        class: 'cv-tab' + (t.id === cur.id ? ' is-active' : ''), href: '#/settings/' + t.id, 'aria-current': t.id === cur.id ? 'page' : null,
      }, t.icon ? ui.iconEl(t.icon) : null, h('span', { text: t.label }))));
      const panel = h('div', { class: 'cv-st-tabpanel', 'data-tab': cur.id });
      el.appendChild(h('div', { class: 'cv-st-host' }, tabs.length > 1 ? nav : null, panel));
      const ctx = {
        tab: cur.id, isAdmin: admin, account: CV.account, session: CV.session, query: params.query || {},
        /** Open another tab: ctx.go('usage'). */
        go: id => CV.go('/settings/' + id),
      };
      try {
        const out = cur.render(panel, ctx);
        if (out && typeof out.then === 'function') await out;
      } catch (e) {
        console.error('[CV] settings tab error', cur.id, e);
        if (e && e.status === 401) return;
        panel.replaceChildren(h('div', { class: 'cv-card' }, ui.errorState(e, () => CV.reload())));
      }
    },
  };

  /* ---------- tab "General" (the workspace's own settings) ---------- */
  CV.settingsTabs.register({
    id: 'general', label: 'General', icon: 'settings', adminOnly: true, order: 0,
    async render(el, ctx) {
      const ui = CV.ui, api = CV.api, h = ui.h;
      const q = (ctx && ctx.query) || {};
      const st = { cur: null, saved: null, error: null, lastOn: {}, tab: TABS.some(t => t[0] === q.tab) ? q.tab : (q.tab === 'appearance' ? 'backup' : 'security') };
      const timers = {}, seqs = {};

      el.appendChild(h('p', { class: 'cv-lead cv-st-lead', text: 'How the vault behaves for every key. Changes save at once.' }));
      const panel = h('div', { class: 'cv-st-panel' });
      el.appendChild(panel);
      CV.onLeave(() => { Object.keys(timers).forEach(k => { if (timers[k]) { clearTimeout(timers[k]); flush(k); } }); });

      /* ---------- instant save (debounced per section) ---------- */
      function queueSave(sec, delay) {
        clearTimeout(timers[sec]);
        timers[sec] = setTimeout(() => flush(sec), delay == null ? 0 : delay);
      }
      function saved(sec, out) {
        if (out && out[sec]) Object.assign(st.cur[sec], out[sec]);
        st.saved[sec] = Object.assign({}, st.cur[sec]);
        if (sec === 'security' && CV.session) {
          CV.session.settings = Object.assign({}, CV.session.settings || {}, st.cur.security);
          if (CV.restartIdle) CV.restartIdle();
        }
        ui.toast('Saved', { type: 'success', timeout: 1500 });
      }
      /** Put the last saved values back on screen (a refused or cancelled change). */
      function revert(sec) {
        st.cur[sec] = Object.assign({}, st.saved[sec]);
        if (el.isConnected) drawPanel();
      }
      let asking = false;
      /** A weaker security setting: ask for the password, send it in the same PUT. Cancel = the old value comes back. */
      async function confirmWeaker(what) {
        if (asking) return;
        asking = true;
        const body = () => ({ security: Object.assign({}, st.cur.security) });
        const out = await ui.askPassword({
          title: 'Make security weaker?', confirmLabel: 'Save', keyOnlyText: KEY_ONLY,
          intro: [
            h('p', { class: 'cv-muted', text: 'Type your password to save this change:' }),
            h('ul', { class: 'cv-st-weaker' }, what.map(t => h('li', { text: t }))),
            h('p', { class: 'cv-muted', text: 'It is written to the activity log.' }),
          ],
          run: password => api.put('/api/settings', Object.assign(body(), { password })),
        });
        asking = false;
        if (out && typeof out === 'object') saved('security', out);
        else revert('security');
      }
      async function flush(sec) {
        timers[sec] = null;
        const seq = seqs[sec] = (seqs[sec] || 0) + 1;
        const body = { [sec]: Object.assign({}, st.cur[sec]) };
        if (sec === 'security') {
          const what = weakerSecurity(st.saved.security, st.cur.security);
          // Switching "ask again" off is for the owner alone: the server refuses anybody else before it looks at a
          // password, so that request goes out without asking for one and its refusal is shown.
          const ownerOnly = st.saved.security.askKeyBeforeReveal === true && st.cur.security.askKeyBeforeReveal !== true && !(CV.account && CV.account.isOwner === true);
          if (what.length && !el.isConnected) { st.cur.security = Object.assign({}, st.saved.security); return; }   // the person left: nothing weaker is saved unasked
          if (what.length && !ownerOnly) return confirmWeaker(what);
        }
        try {
          const out = await api.put('/api/settings', body);
          if (seq !== seqs[sec]) return;
          saved(sec, out);
        } catch (e) {
          if (seq !== seqs[sec]) return;
          if (sec === 'security' && e.code === 'password_required') {
            const what = weakerSecurity(st.saved.security, st.cur.security);
            return confirmWeaker(what.length ? what : ['A security setting is made weaker']);
          }
          if (sec === 'security' && (e.code === 'owner_only' || e.code === 'password_login_required' || e.code === 'wrong_password' || e.code === 'too_many_attempts')) {
            revert('security');
            ui.toast(e.code === 'owner_only' ? 'Only the owner of this workspace can switch this off.' : e.code === 'password_login_required' ? KEY_ONLY : e.message, { type: 'warn' });
            return;
          }
          ui.toast(e.message || 'Couldn\'t save it', { type: 'error', action: { label: 'Retry', onClick: () => flush(sec) } });
        }
      }

      /* ---------- row builders ---------- */
      const stepFor = v => (v >= 100000 ? 10000 : v >= 10000 ? 1000 : v >= 1000 ? 100 : v >= 100 ? 10 : 1);
      function numInput(sec, key, unit) {
        const lim = NUM[key];
        const v = st.cur[sec][key];
        const inp = h('input', { type: 'number', class: 'cv-st-num', min: String(lim.min), max: String(lim.max), step: '1', inputmode: 'numeric', value: String(v === lim.off ? st.lastOn[key] || DEF[sec][key] || lim.min : v), 'aria-label': unit });
        const set = n => {
          n = Math.round(n);
          const ok = Number.isFinite(n) && n >= lim.min && n <= lim.max;
          inp.classList.toggle('is-invalid', !ok);
          wrap.classList.toggle('is-invalid', !ok);
          if (!ok) { clearTimeout(timers[sec]); return; }
          if (st.cur[sec][key] === n) return;
          st.cur[sec][key] = n;
          queueSave(sec, 700);
        };
        inp.addEventListener('input', () => { if (inp.value === '') { wrap.classList.add('is-invalid'); return; } set(Number(inp.value)); });
        inp.addEventListener('blur', () => { if (wrap.classList.contains('is-invalid')) { inp.value = String(st.cur[sec][key] || DEF[sec][key]); inp.classList.remove('is-invalid'); wrap.classList.remove('is-invalid'); } });
        const bump = d => { const cur = Number(inp.value) || 0; const n = Math.min(lim.max, Math.max(lim.min, cur + d * stepFor(d > 0 ? cur : Math.max(lim.min, cur - 1)))); inp.value = String(n); set(n); };
        const wrap = h('span', { class: 'cv-st-step' },
          h('button', { type: 'button', class: 'cv-st-stepbtn', 'aria-label': 'Less', text: '−', onClick: () => bump(-1) }),
          inp,
          h('span', { class: 'cv-st-unit', text: unit }),
          h('button', { type: 'button', class: 'cv-st-stepbtn', 'aria-label': 'More', text: '+', onClick: () => bump(1) }));
        return wrap;
      }
      function switchEl(on, label, onChange) {
        const input = h('input', { type: 'checkbox', checked: on ? true : null, 'aria-label': label });
        input.addEventListener('change', () => onChange(input.checked));
        return h('label', { class: 'cv-switch' }, input, h('span'));
      }
      function row(title, hint, controls, opts) {
        return h('div', { class: 'cv-st-row' + (opts && opts.off ? ' is-off' : '') },
          h('div', { class: 'cv-st-row-text' }, h('div', { class: 'cv-st-row-title', text: title }), hint ? h('div', { class: 'cv-st-row-hint', text: hint }) : null),
          h('div', { class: 'cv-st-row-ctl' }, controls));
      }
      /** One section card: icon tile + title + one line, then its rows. */
      function card(icon, title, sub, rows, cls) {
        return h('section', { class: 'cv-st-card' + (cls ? ' ' + cls : '') },
          h('header', { class: 'cv-st-head' },
            h('span', { class: 'cv-st-ico', html: ui.icon(icon, { size: 17 }) }),
            h('div', null, h('h3', { class: 'cv-st-title', text: title }), sub ? h('p', { class: 'cv-st-sub', text: sub }) : null)),
          h('div', { class: 'cv-st-rows' }, rows));
      }

      /* ---------- tabs ---------- */
      function drawSecurity() {
        const s = st.cur.security;
        const clipOn = s.clipboardClearSec !== 0;
        const lockOn = s.autoLockMin !== 0;
        return [
          card('lock', 'Sign-in', 'How long a sign-in stays open.', [
            row('Auto-lock', lockOn ? 'Lock the vault after this long with no activity' : 'Off · a sign-in lasts 7 days',
              [lockOn ? numInput('security', 'autoLockMin', 'min') : null,
                switchEl(lockOn, 'Auto-lock', v => {
                  if (!v) { st.lastOn.autoLockMin = s.autoLockMin; s.autoLockMin = 0; }
                  else s.autoLockMin = st.lastOn.autoLockMin || 15;
                  queueSave('security'); drawPanel();
                })], { off: !lockOn }),
          ]),
          card('eye', 'Secrets', 'Passwords, backup codes and copied values.', [
            row('Ask again before reveal', s.askKeyBeforeReveal ? 'Asks for the password (or the access key) again before a secret opens' + (CV.account && CV.account.isOwner === true ? '' : ' · only the owner can switch it off') : 'Off · secrets open with one click',
              switchEl(s.askKeyBeforeReveal, 'Ask again before reveal', v => { s.askKeyBeforeReveal = v; queueSave('security'); drawPanel(); }), { off: !s.askKeyBeforeReveal }),
            row('Clear clipboard', clipOn ? 'Copied secrets are wiped after this long' : 'Off · copied secrets stay on the clipboard',
              [clipOn ? numInput('security', 'clipboardClearSec', 'sec') : null,
                switchEl(clipOn, 'Clear clipboard', v => {
                  if (!v) { st.lastOn.clipboardClearSec = s.clipboardClearSec; s.clipboardClearSec = 0; }
                  else s.clipboardClearSec = st.lastOn.clipboardClearSec || 30;
                  queueSave('security'); drawPanel();
                })], { off: !clipOn }),
          ]),
        ];
      }

      function drawAlerts() {
        const a = st.cur.alerts;
        const dropOn = a.subDropPct !== 0;
        return [
          card('bell', 'Channel alerts', 'What shows up on the Alerts page.', [
            row('No upload', 'Warn when a channel goes quiet this long', numInput('alerts', 'noUploadDays', 'days')),
            row('Subscriber drop', dropOn ? 'Subscribers fall this much in 7 days' : 'Off · drops are not flagged',
              [dropOn ? numInput('alerts', 'subDropPct', '%') : null,
                switchEl(dropOn, 'Subscriber drop alert', v => {
                  if (!v) { st.lastOn.subDropPct = a.subDropPct; a.subDropPct = 0; }
                  else a.subDropPct = st.lastOn.subDropPct || 5;
                  queueSave('alerts'); drawPanel();
                })], { off: !dropOn }),
          ]),
          card('alert', 'Urgent', 'Shown in red at the top of Alerts.', [
            row('2FA switched off', 'A channel has no 2FA key', switchEl(a.twoFaOff, '2FA off alert', v => { a.twoFaOff = v; queueSave('alerts'); drawPanel(); }), { off: !a.twoFaOff }),
            row('Strike on a channel', 'A channel gets a strike', switchEl(a.strike, 'Strike alert', v => { a.strike = v; queueSave('alerts'); drawPanel(); }), { off: !a.strike }),
            row('Monetization lost', 'Ads stop showing on a monetized channel', switchEl(a.demonetized !== false, 'Lost monetization alert', v => { a.demonetized = v; queueSave('alerts'); drawPanel(); }), { off: a.demonetized === false }), // 2026-12-10
          ]),
          h('p', { class: 'cv-st-note', html: ui.icon('info', { size: 13 }) + 'Low backup codes and failing refreshes are always tracked.' }),
        ];
      }

      /** "Drop when …" / "Keep when …" written as a sentence with the numbers inside it. */
      function sentence(parts) { return h('div', { class: 'cv-st-sentence' }, parts); }
      function drawGmailRules() {
        const r = st.cur.gmailRules;
        const on = r.enabled !== false;
        const off = on ? '' : ' is-off';
        return [
          card('sparkle', 'Drop or keep suggestions', on ? 'After each refresh the app suggests what to do with a Gmail’s channel.' : 'Off · no Drop / Keep suggestions.', [
            row('Suggest automatically', null, switchEl(on, 'Suggest automatically', v => { r.enabled = v; queueSave('gmailRules'); drawPanel(); })),
            row('Judge a channel after', 'Fewer videos than this: no suggestion yet', numInput('gmailRules', 'minVideos', 'videos'), { off: !on }),
          ]),
          h('div', { class: 'cv-st-rules' + off },
            h('section', { class: 'cv-st-rule is-drop' },
              h('div', { class: 'cv-st-rule-head' }, h('span', { class: 'cv-st-dot' }), 'Suggest Drop when'),
              sentence(['Subscribers are under', numInput('gmailRules', 'dropMaxSubs', 'subs')]),
              sentence(['and the best video is under', numInput('gmailRules', 'dropMaxBestViews', 'views')]),
              sentence(['or videos average under', numInput('gmailRules', 'dropMaxAvgViews', 'views')])),
            h('section', { class: 'cv-st-rule is-keep' },
              h('div', { class: 'cv-st-rule-head' }, h('span', { class: 'cv-st-dot' }), 'Suggest Keep when'),
              sentence(['Subscribers reach', numInput('gmailRules', 'keepMinSubs', 'subs')]),
              sentence(['or one video reaches', numInput('gmailRules', 'keepMinBestViews', 'views')]))),
          card('shieldCheck', 'Securing a Gmail', 'After a team gets a Gmail from the pool.', [
            row('Secure within', 'Warn when it still has the seller’s password, 2FA or codes', numInput('gmailRules', 'secureWithinHours', 'hours')),
          ]),
        ];
      }

      function seg(label, options, current, onPick) {
        const s = h('div', { class: 'cv-seg', role: 'group', 'aria-label': label });
        options.forEach(([v, l]) => {
          s.appendChild(h('button', { type: 'button', class: current === v ? 'is-active' : '', 'aria-pressed': current === v ? 'true' : 'false', text: l, onClick: () => onPick(v) }));
        });
        return s;
      }
      function drawBackup() {
        const msg = h('div', { class: 'cv-st-msg', hidden: true });
        const dl = ui.button('Download backup', { kind: 'primary', icon: 'download', size: 'sm' });
        dl.addEventListener('click', () => ui.busy(dl, () => downloadBackup(msg)));
        return [
          card('download', 'Backup', 'One file with every channel, Gmail, team and setting.', [
            row('Encryption', 'AES-256-GCM · the master key stays on the server', h('span', { class: 'cv-st-ok', html: ui.icon('shieldCheck', { size: 15 }) + 'Active' })),
            row('Full backup', 'Passwords and codes stay locked inside the file. Asks for your password. 3 downloads a day.', dl),
          ]),
          msg,
          card('sun', 'Look', 'Each person picks their own.', [
            row('Theme', null, seg('Theme', [['dark', 'Dark'], ['light', 'Light']], theme(), v => { if (theme() !== v && CV.toggleTheme) CV.toggleTheme(); drawPanel(); })),
          ]),
        ];
      }
      /** <brand>-backup-<date>.json, from public/brand.js. */
      const backupName = (stamp) => (String((CV.brand && CV.brand.name) || 'vault').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'vault') + '-backup-' + stamp + '.json';
      /** POST {password} (the account password again; 3 downloads a day for the backup and both exports together).
          The dialog shows password_required, wrong_password, password_login_required, too_many_attempts and
          limit_reached itself; the file goes to the browser's download and is not kept by this page. */
      async function downloadBackup(msg) {
        msg.hidden = true; msg.className = 'cv-st-msg';
        const note = (cls, ico, kids) => { msg.hidden = false; msg.classList.add(cls); msg.replaceChildren(ui.iconEl(ico, { size: 15 }), h('span', null, kids)); };
        const stamp = new Date().toISOString().slice(0, 10);
        let soon = false;
        const done = await ui.askPassword({
          title: 'Download backup', confirmLabel: 'Download file', icon: 'download', keyOnlyText: KEY_ONLY,
          intro: [h('p', { class: 'cv-muted', text: 'One file with every channel, Gmail, team and setting. Passwords and codes stay locked inside it. Type your password to download it.' })],
          async run(password) {
            let data;
            try { data = await api.post('/api/admin/backup', { password }); }
            catch (e) {
              if (e.status !== 404) throw e;
              try { data = await api.post('/api/export', { password }); }
              catch (e2) { if (e2.status === 404) { soon = true; return false; } throw e2; }
            }
            const size = saveBlob(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }), backupName(stamp));
            data = null;
            return { size };
          },
        });
        if (soon) return note('is-info', 'info', ['Backup download is ', h('b', { text: 'coming soon' }), ' on this server.']);
        if (!done || !done.size) return;
        note('is-ok', 'check', ['Saved ', h('b', { text: backupName(stamp) }), ' (' + ui.fmtNum(done.size / 1024) + ' KB).']);
        ui.toast('Backup downloaded', 'success');
      }
      function saveBlob(blob, name) {
        const url = URL.createObjectURL(blob);
        const a = h('a', { href: url, download: name, style: { display: 'none' } });
        document.body.appendChild(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 4000);
        return blob.size;
      }


      function drawPanel() {
        const y = window.scrollY;
        const nav = seg('General settings', TABS.map(t => [t[0], t[1]]), st.tab, v => {
          st.tab = v; try { history.replaceState(null, '', location.pathname + location.search + '#/settings/general?tab=' + v); } catch (e) { /* ignore */ } drawPanel();
        });
        nav.classList.add('cv-st-subtabs');
        let body;
        if (st.tab === 'backup') body = drawBackup();
        else if (st.error) body = [h('div', { class: 'cv-card' }, ui.errorState(st.error, load))];
        else if (!st.cur) body = [ui.skeleton('card', 3)];
        else body = st.tab === 'alerts' ? drawAlerts() : st.tab === 'gmailRules' ? drawGmailRules() : drawSecurity();
        panel.replaceChildren(nav, h('div', { class: 'cv-st-body' }, body.filter(Boolean)));
        window.scrollTo(0, y);
      }

      function normalize(r) {
        r = r || {};
        return { security: Object.assign({}, DEF.security, r.security || {}), alerts: Object.assign({}, DEF.alerts, r.alerts || {}), gmailRules: Object.assign({}, DEF.gmailRules, r.gmailRules || {}) };
      }
      async function load() {
        st.error = null; st.cur = null; drawPanel();
        try {
          const r = await api.get('/api/settings');
          if (!el.isConnected) return;
          st.cur = normalize(r);
          st.saved = normalize(r);
        } catch (e) {
          if (!el.isConnected) return;
          st.error = e;
        }
        drawPanel();
      }
      await load();
    },
  });
})();
