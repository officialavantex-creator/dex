/* Settings tab "Workspace" (#/settings/workspace). Admin only.
   section 3. Every change asks for the ACCOUNT PASSWORD again (sent in the body only).
     POST /api/workspace/export {password}                -> the workspace as one JSON file (secrets in clear, 3 a day)
     GET  /api/workspace/retention                        -> {days, default, min, max}
     PUT  /api/workspace/retention {password, days}       -> the same
     POST /api/workspace/delete {password, confirmName}   -> {ok, status:'deleted', deleted_at, purge_at, restore:'installer_only'}
                                                             OWNER ONLY (403 owner_only for every other admin; a workspace
                                                             without an owner: any admin with an account). The button is
                                                             off with one line of reason when GET /api/accounts names
                                                             somebody else as the owner; the server decides anyway.
   Mock: js/mock/workspace.js · styles: css/pages/workspace.css (cv-ws-).
   The password is read from CV.ui.passwordField at submit time and the box is emptied afterwards. The export is
   handed to the browser's download and is not kept, shown or logged by this page. */
(function () {
  'use strict';
  const CV = window.CV = window.CV || {};

  CV.api.messages({
    name_mismatch: 'That is not the name of this workspace.',
    bad_days: 'Pick 30 to 730 days.',
  });
  const KEY_ONLY = 'You are signed in with an access key. Exporting, changing the log time and closing the workspace need a sign-in with e-mail and password.';

  CV.settingsTabs.register({
    id: 'workspace', label: 'Workspace', icon: 'download', adminOnly: true, order: 40,
    async render(container, ctx) {
      const ui = CV.ui, h = ui.h, api = CV.api;
      const account = (ctx && ctx.account) || CV.account || {};
      const wsName = (account.workspace && account.workspace.name) || '';
      const keyOnly = account.hasAccount === false;

      const section = (icon, title, sub, rows, cls) => h('section', { class: 'cv-st-card' + (cls ? ' ' + cls : '') },
        h('header', { class: 'cv-st-head' },
          h('span', { class: 'cv-st-ico' }, ui.iconEl(icon, { size: 17 })),
          h('div', null, h('h3', { class: 'cv-st-title', text: title }), sub ? h('p', { class: 'cv-st-sub', text: sub }) : null)),
        h('div', { class: 'cv-st-rows' }, rows));
      const row = (title, hint, ctl) => h('div', { class: 'cv-st-row' },
        h('div', { class: 'cv-st-row-text' }, h('div', { class: 'cv-st-row-title', text: title }), hint ? h('div', { class: 'cv-st-row-hint', text: hint }) : null),
        h('div', { class: 'cv-st-row-ctl' }, ctl));
      const callout = (tone, icon, text) => h('div', { class: 'cv-ws-callout is-' + tone }, ui.iconEl(icon, { size: 15 }), h('span', { text }));

      /** The shared password dialog (CV.ui.askPassword) with this tab's sentence for an access-key session. */
      const withPassword = o => ui.askPassword(Object.assign({ keyOnlyText: KEY_ONLY }, o));

      /* ---------- export ---------- */
      function saveFile(data) {
        const day = new Date().toISOString().slice(0, 10);
        const safe = String(wsName || 'workspace').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'workspace';
        const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = h('a', { href: url, download: safe + '-export-' + day + '.json', hidden: true });
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 4000);
      }
      const exportBtn = ui.button('Export', { icon: 'download', disabled: keyOnly });
      exportBtn.addEventListener('click', async () => {
        const done = await withPassword({
          title: 'Export my data', confirmLabel: 'Download file', icon: 'download',
          intro: [
            h('p', { class: 'cv-muted', text: 'One JSON file with everything in this workspace: channels, Gmails, teams, people, activity.' }),
            callout('warn', 'alert', 'The file holds every login in plain text: passwords, 2FA secrets and backup codes. Keep it somewhere safe and never send it by chat or e-mail.'),
          ],
          async run(password) {
            let data = await api.post('/api/workspace/export', { password });
            saveFile(data);
            data = null;
            return true;
          },
        });
        if (done) ui.toast('Export downloaded. Keep the file safe.', 'success');
      });

      /* ---------- activity log retention ---------- */
      let ret = { days: 180, default: 180, min: 30, max: 730 }, retErr = null;
      container.replaceChildren(ui.skeleton('card', 2));
      try { ret = Object.assign(ret, await api.get('/api/workspace/retention')); }
      catch (e) { if (e.status === 401) return; retErr = e; }
      if (!container.isConnected) return;
      // Who owns this workspace (for the delete row only). Unknown = the button stays on and the server answers.
      let ownerName = null;
      const isOwner = account.isOwner === true;
      if (!isOwner && !keyOnly) {
        try {
          const people = api.list(await api.get('/api/accounts'), 'accounts');
          const o = people.find(p => p && (p.owner === true || p.firstAdmin === true) && p.isYou !== true);
          if (o) ownerName = String(o.name || o.email || 'somebody else');
        } catch (e) { if (e.status === 401) return; }
        if (!container.isConnected) return;
      }
      const notOwner = !isOwner && ownerName != null;

      const numIn = h('input', { class: 'cv-st-num', type: 'number', min: String(ret.min), max: String(ret.max), step: '1', value: String(ret.days), inputmode: 'numeric', 'aria-label': 'Days the activity log is kept' });
      const stepBox = h('span', { class: 'cv-st-step' });
      const saveBtn = ui.button('Save', { size: 'sm', kind: 'primary' });
      saveBtn.hidden = true;
      const readDays = () => { const n = Number(numIn.value); return Number.isInteger(n) && n >= ret.min && n <= ret.max ? n : null; };
      function paintRet() {
        const n = readDays();
        stepBox.classList.toggle('is-invalid', n == null);
        saveBtn.hidden = n == null || n === ret.days;
      }
      const bump = d => { const n = Number(numIn.value) || ret.days; numIn.value = String(Math.max(ret.min, Math.min(ret.max, n + d))); paintRet(); };
      stepBox.append(
        h('button', { type: 'button', class: 'cv-st-stepbtn', 'aria-label': '30 days less', text: '−', onClick: () => bump(-30) }),
        numIn, h('span', { class: 'cv-st-unit', text: 'days' }),
        h('button', { type: 'button', class: 'cv-st-stepbtn', 'aria-label': '30 days more', text: '+', onClick: () => bump(30) }));
      numIn.addEventListener('input', paintRet);
      numIn.disabled = keyOnly;
      saveBtn.addEventListener('click', async () => {
        const days = readDays();
        if (days == null) return;
        const shorter = days < ret.days;
        const res = await withPassword({
          title: 'Keep the activity log for ' + days + ' days?', confirmLabel: 'Save',
          intro: [h('p', { class: 'cv-muted', text: shorter
            ? 'Activity older than ' + days + ' days is removed for good at the next nightly clean-up.'
            : 'Activity is kept for ' + days + ' days, then removed.' })],
          run: password => api.put('/api/workspace/retention', { password, days }),
        });
        if (!res) return;
        ret = Object.assign(ret, res);
        numIn.value = String(ret.days);
        paintRet();
        ui.toast('Activity log is kept for ' + ret.days + ' days', 'success');
      });

      /* ---------- delete workspace ---------- */
      const delBtn = ui.button('Delete workspace', { kind: 'danger', icon: 'trash', disabled: keyOnly || notOwner });
      if (notOwner) delBtn.title = 'Only the owner can delete this workspace';
      delBtn.addEventListener('click', async () => {
        const nameIn = h('input', { class: 'cv-input', type: 'text', autocomplete: 'off', spellcheck: 'false', maxlength: '80', 'aria-label': 'Workspace name' });
        const nameErr = h('div', { class: 'cv-error-text', role: 'alert', hidden: true });
        const bad = text => { nameErr.textContent = text; nameErr.hidden = !text; nameIn.classList.toggle('is-invalid', !!text); };
        nameIn.addEventListener('input', () => bad(''));
        const quoted = h('b', { class: 'cv-ws-name', text: wsName });
        const res = await withPassword({
          title: 'Delete this workspace?', confirmLabel: 'Delete workspace', danger: true,
          intro: [
            callout('danger', 'alert', 'Everybody is signed out at once and nobody can sign in again. After 7 days all channels, logins, Gmails and activity are erased for good.'),
            h('p', { class: 'cv-muted', text: 'Within those 7 days only support can bring it back.' }),
          ],
          fields: [h('div', { class: 'cv-field' },
            h('span', { class: 'cv-label' }, 'Type the workspace name', wsName ? ' ' : null, wsName ? quoted : null, ' to confirm'),
            nameIn, nameErr)],
          check() {
            if (!nameIn.value.trim()) { bad('Type the workspace name.'); nameIn.focus(); return false; }
            if (wsName && nameIn.value.trim() !== wsName) { bad('That is not the name of this workspace.'); nameIn.focus(); return false; }
            return true;
          },
          onError(e) { if (e.code === 'name_mismatch') { bad(e.message); nameIn.focus(); return true; } return false; },
          run: password => api.post('/api/workspace/delete', { password, confirmName: nameIn.value.trim() }, { noAuthRedirect: true, noBlockNotice: true }),
        });
        if (!res) return;
        const when = res.purge_at ? ui.fmtDate(res.purge_at) : 'in 7 days';
        await new Promise(resolve => ui.modal({
          title: 'Workspace deleted', size: 'sm', dismissible: false,
          body: h('div', { class: 'cv-stack cv-ws-dialog' },
            h('div', { class: 'cv-ws-purge' }, h('span', { class: 'cv-ws-purge-lbl', text: 'Everything is erased on' }), h('span', { class: 'cv-ws-purge-date cv-num', text: when })),
            h('p', { class: 'cv-muted' }, 'Changed your mind? Write to support before that day',
              CV.brand && CV.brand.supportEmail ? ': ' + CV.brand.supportEmail : '', '.')),
          actions: [{ label: 'Sign out', kind: 'primary', onClick: () => { resolve(); } }],
          onClose: resolve,
        }));
        if (typeof CV.lock === 'function') CV.lock('expired');     // the server already ended every session
      });

      /* ---------- page ---------- */
      const retRow = retErr
        ? h('div', { class: 'cv-st-row' }, h('div', { class: 'cv-st-row-text' }, h('div', { class: 'cv-st-row-title', text: 'Keep activity for' }), h('div', { class: 'cv-st-row-hint', text: retErr.message || 'Could not load this.' })),
            h('div', { class: 'cv-st-row-ctl' }, ui.button('Try again', { size: 'sm', icon: 'refresh', onClick: () => ctx.go('workspace') })))
        : row('Keep activity for', ret.min + ' to ' + ret.max + ' days. Older lines are removed every night.', [saveBtn, stepBox]);

      container.replaceChildren(...[
        h('p', { class: 'cv-lead cv-st-lead', text: wsName ? wsName + ': your data, your rules.' : 'Your data, your rules.' }),
        keyOnly ? callout('info', 'info', KEY_ONLY) : null,
        section('download', 'Export my data', 'Take a full copy with you at any time.', [
          row('Download everything', 'One JSON file with all logins in plain text. Keep it safe. 3 exports a day.', exportBtn),
        ]),
        section('activity', 'Activity log retention', 'How long the log of who did what is kept.', [retRow]),
        h('div', { class: 'cv-ws-danger-sep' }, h('span', { text: 'Danger zone' })),
        section('alert', 'Delete workspace', 'Closes the workspace for everybody.', [
          row('Delete ' + (wsName || 'this workspace'), notOwner
            ? 'Only the owner of this workspace (' + ownerName + ') can delete it.'
            : 'Signs everybody out now. All data is erased after 7 days.' + (isOwner ? '' : ' Only the owner can do this.'), delBtn),
        ], 'cv-ws-danger')].filter(Boolean));
      paintRet();
    },
  });
})();
