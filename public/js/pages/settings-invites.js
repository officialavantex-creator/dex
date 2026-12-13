/* Settings tab "Team invites" (#/settings/invites). Admin only.
  
     POST   /api/invites {role, teamId, perms, note, days, email} -> 201 {token, link, invite}   (link shown ONCE)
     GET    /api/invites -> {invites: [...], resets: [...]}
     DELETE /api/invites/:id
     GET    /api/accounts -> {accounts: [{keyId, name, email, role, teamName, status, isYou, firstAdmin, owner, canMakeOwner, canReset, lastLoginAt}]}
     POST   /api/accounts/:keyId/make-owner {password} -> {ok, owner: {keyId, name}}             (the owner only; asks the password)
     POST   /api/accounts/:keyId/reset-link -> 201 {token, link, expiresAt}                      (link shown ONCE)
   Mock: js/mock/workspace.js · styles: css/pages/workspace.css (cv-ws-).
   A link lives in one variable until CV.ui.showOnce resolves; it is never stored, logged or put into the page. */
(function () {
  'use strict';
  const CV = window.CV = window.CV || {};

  CV.api.messages({
    cannot_grant: d => (d && d.field === 'role' ? 'You cannot invite an admin.' : 'You cannot give a permission you do not have yourself.'),
    invalid_role: 'Pick team member or admin.',
    invalid_days: d => 'Pick ' + ((d && d.min) || 1) + ' to ' + ((d && d.max) || 30) + ' days.',
    too_many_invites: d => 'Too many open links (max ' + ((d && d.max) || 100) + '). Revoke some first.',
    own_account: 'This is your own account. Change your password in Settings > Account.',
    first_admin_only: 'Only the owner of this workspace can reset another admin. The owner\'s own password is reset with the recovery code.',
  });

  const PERMS = [
    { k: 'reveal', label: 'Reveal passwords' },
    { k: 'copy2fa', label: 'Copy 2FA codes' },
    { k: 'add', label: 'Add channels' },
    { k: 'edit', label: 'Edit channels' },
    { k: 'delete', label: 'Delete channels' },
  ];
  const DEFAULT_ON = { copy2fa: true };
  const STATUS = { active: ['Active', 'success'], revoked: ['Revoked', 'danger'], expired: ['Expired', 'warn'], disabled: ['Off', ''] };

  /** "in 5 days" / "in 14 hours" / "ended" for an expiry time. */
  function left(iso) {
    const ms = Date.parse(iso) - Date.now();
    if (!isFinite(ms)) return '';
    if (ms <= 0) return 'ended';
    const h = ms / 3600000;
    if (h < 1) return 'ends in ' + Math.max(1, Math.round(ms / 60000)) + ' min';
    if (h < 36) return 'ends in ' + Math.round(h) + ' h';
    return 'ends in ' + Math.round(h / 24) + ' days';
  }
  const soon = iso => { const ms = Date.parse(iso) - Date.now(); return isFinite(ms) && ms < 86400000; };
  /** The full link for a one-time token: the server's, or built here when the server has no APP_ORIGIN. */
  function linkOf(res, page) {
    if (res && typeof res.link === 'string' && res.link) return res.link;
    return location.origin + '/#/' + page + '/' + encodeURIComponent(String((res && res.token) || ''));
  }

  CV.settingsTabs.register({
    id: 'invites', label: 'Team invites', icon: 'users', adminOnly: true, order: 50,
    async render(container, ctx) {
      const ui = CV.ui, h = ui.h, api = CV.api;
      const chip = (text, tone) => h('span', { class: 'cv-chip' + (tone ? ' cv-chip-' + tone : ''), text });
      const section = (icon, title, sub, body, count) => h('section', { class: 'cv-st-card cv-ws-card' },
        h('header', { class: 'cv-st-head' },
          h('span', { class: 'cv-st-ico' }, ui.iconEl(icon, { size: 17 })),
          h('div', { class: 'cv-ws-headtext' }, h('h3', { class: 'cv-st-title', text: title }), sub ? h('p', { class: 'cv-st-sub', text: sub }) : null),
          count || null),
        body);

      container.replaceChildren(ui.skeleton('card', 3));
      let teams = [];
      try { teams = api.list(await api.get('/api/teams'), 'teams'); }
      catch (e) { if (e.status === 401) return; teams = []; }
      if (!container.isConnected) return;

      /* ---------- new invite ---------- */
      let role = 'team';
      const segTeam = h('button', { type: 'button', class: 'is-active', text: 'Team member', 'aria-pressed': 'true' });
      const segAdmin = h('button', { type: 'button', text: 'Admin', 'aria-pressed': 'false' });
      const teamSel = h('select', { class: 'cv-select', 'aria-label': 'Team' },
        h('option', { value: '', text: teams.length ? 'Pick a team' : 'No teams yet' }),
        teams.map(t => h('option', { value: String(t.id), text: ui.teamLabel ? ui.teamLabel(t.name) : String(t.name) })));
      const permBoxes = {};
      const permWrap = h('div', { class: 'cv-ws-perms' }, PERMS.map(p => {
        const allowed = !CV.can || CV.can(p.k);          // the server refuses more than the inviter has (cannot_grant)
        const box = h('input', { type: 'checkbox', disabled: allowed ? null : true });
        box.checked = allowed && !!DEFAULT_ON[p.k];
        permBoxes[p.k] = box;
        return h('label', { class: 'cv-check cv-ws-perm' + (allowed ? '' : ' is-off'), title: allowed ? null : 'You do not have this permission yourself.' }, box, h('span', { text: p.label }));
      }));
      const noteIn = h('input', { class: 'cv-input', type: 'text', maxlength: '200', placeholder: 'e.g. New editor', autocomplete: 'off' });
      const emailIn = h('input', { class: 'cv-input', type: 'email', maxlength: '190', placeholder: 'Optional', autocomplete: 'off', spellcheck: 'false' });
      const daysIn = h('input', { class: 'cv-input cv-ws-days', type: 'number', min: '1', max: '30', step: '1', value: '7', inputmode: 'numeric', 'aria-label': 'Days the link works' });
      const errEl = h('div', { class: 'cv-error-text', role: 'alert', hidden: true });
      const teamField = h('label', { class: 'cv-field' }, h('span', { class: 'cv-label', text: 'Team' }), teamSel);
      const permField = h('div', { class: 'cv-field cv-ws-span' }, h('span', { class: 'cv-label', text: 'Can do' }), permWrap);
      const adminNote = h('p', { class: 'cv-ws-inline cv-ws-span', hidden: true }, ui.iconEl('shield', { size: 14 }), 'An admin sees every team and can do everything.');
      const createBtn = ui.button('Create link', { kind: 'primary', icon: 'plus' });

      function setRole(r) {
        role = r;
        segTeam.classList.toggle('is-active', r === 'team'); segTeam.setAttribute('aria-pressed', String(r === 'team'));
        segAdmin.classList.toggle('is-active', r === 'admin'); segAdmin.setAttribute('aria-pressed', String(r === 'admin'));
        teamField.hidden = permField.hidden = r === 'admin';
        adminNote.hidden = r !== 'admin';
        showErr('');
      }
      function showErr(text, field) {
        errEl.textContent = text || ''; errEl.hidden = !text;
        [teamSel, daysIn, emailIn].forEach(x => x.classList.remove('is-invalid'));
        if (text && field) field.classList.add('is-invalid');
      }
      segTeam.addEventListener('click', () => setRole('team'));
      segAdmin.addEventListener('click', () => setRole('admin'));
      [teamSel, daysIn, emailIn, noteIn].forEach(x => x.addEventListener('input', () => showErr('')));

      async function create() {
        const days = Number(daysIn.value);
        if (role === 'team' && !teamSel.value) return showErr('Pick a team.', teamSel);
        if (!Number.isInteger(days) || days < 1 || days > 30) return showErr('Pick 1 to 30 days.', daysIn);
        const body = { role, note: noteIn.value.trim(), days };
        const email = emailIn.value.trim();
        if (email) body.email = email;
        if (role === 'team') {
          body.teamId = teamSel.value;
          body.perms = {};
          PERMS.forEach(p => { body.perms[p.k] = permBoxes[p.k].checked === true; });
        }
        let res;
        try { res = await api.post('/api/invites', body); }
        catch (e) {
          const f = e.data && e.data.field;
          showErr(e.message || 'Could not create the link.', f === 'teamId' ? teamSel : f === 'days' ? daysIn : f === 'email' ? emailIn : null);
          return;
        }
        const who = res && res.invite ? (res.invite.role === 'admin' ? 'an admin' : 'a member of ' + (res.invite.teamName || 'the team')) : 'a new person';
        await ui.showOnce({
          title: 'Invite link',
          label: 'Invite link',
          value: linkOf(res, 'join'),
          note: 'Send this link to ' + who + '. It works once. Whoever opens it first gets the account.',
          confirmLabel: 'Done',
          checkLabel: 'I copied it',
        });
        res = null;
        noteIn.value = ''; emailIn.value = '';
        ui.toast('Invite created', 'success');
        loadLists();
      }
      createBtn.addEventListener('click', () => ui.busy(createBtn, create));

      const form = h('div', { class: 'cv-ws-form' },
        h('div', { class: 'cv-field' }, h('span', { class: 'cv-label', text: 'Invite as' }), h('div', { class: 'cv-seg cv-ws-seg', role: 'group', 'aria-label': 'Role' }, segTeam, segAdmin)),
        teamField, adminNote, permField,
        h('label', { class: 'cv-field' }, h('span', { class: 'cv-label', text: 'Note' }), noteIn),
        h('label', { class: 'cv-field' }, h('span', { class: 'cv-label', text: 'Only for this e-mail' }), emailIn),
        h('div', { class: 'cv-ws-formfoot cv-ws-span' },
          h('label', { class: 'cv-ws-daysrow' }, h('span', { class: 'cv-label', text: 'Link works for' }), daysIn, h('span', { class: 'cv-label', text: 'days' })),
          errEl, createBtn));
      const newCard = section('plus', 'New invite link', 'No e-mail is sent. You get a link to pass on yourself.', form);

      /* ---------- lists ---------- */
      const pendingBody = h('div', { class: 'cv-ws-list' });
      const pendingCount = h('span', { class: 'cv-ws-count cv-num', text: '' });
      const peopleBody = h('div', { class: 'cv-ws-list' });
      const peopleCount = h('span', { class: 'cv-ws-count cv-num', text: '' });
      const pendingCard = section('mail', 'Open links', 'Not used yet. Revoke one to switch it off.', pendingBody, pendingCount);
      const peopleCard = section('users', 'People', 'Everybody who signs in with e-mail and password.', peopleBody, peopleCount);

      function permText(p) {
        const on = PERMS.filter(x => p && p[x.k] === true).map(x => x.label.split(' ')[0].toLowerCase());
        return on.length === PERMS.length ? 'all rights' : on.length ? on.join(', ') : 'view only';
      }
      function line(o) {
        return h('div', { class: 'cv-ws-item' },
          h('div', { class: 'cv-ws-item-main' },
            h('div', { class: 'cv-ws-item-title' }, h('span', { class: 'cv-ellipsis', text: o.title }), o.chips || null),
            o.sub ? h('div', { class: 'cv-ws-item-sub cv-ellipsis', text: o.sub }) : null),
          o.meta ? h('span', { class: 'cv-ws-item-meta' + (o.metaWarn ? ' is-warn' : ''), text: o.meta }) : null,
          o.action || null);
      }
      async function revoke(item, what, btn) {
        const ok = await ui.confirm({ title: 'Revoke this link?', message: what + ' stops working at once.', confirmLabel: 'Revoke', danger: true });
        if (!ok) return;
        await ui.busy(btn, async () => {
          try { await api.del('/api/invites/' + encodeURIComponent(item.id)); ui.toast('Link revoked', 'success'); }
          catch (e) { ui.toast(e.status === 404 ? 'That link was already used or revoked.' : e, e.status === 404 ? 'warn' : undefined); }
        });
        loadLists();
      }
      async function resetLink(p, btn) {
        const ok = await ui.confirm({
          title: 'Make a reset link?',
          message: p.name + ' can set a new password with it. It works once, for 24 hours. An older link for this person stops working.',
          confirmLabel: 'Make link',
        });
        if (!ok) return;
        let res = null;
        await ui.busy(btn, async () => {
          try { res = await api.post('/api/accounts/' + encodeURIComponent(p.keyId) + '/reset-link'); }
          catch (e) {
            if (e.code === 'not_found') ui.toast('This person is no longer active here.', 'warn');
            else if (e.code === 'no_account') ui.toast('This person signs in with an access key, not a password.', 'warn');
            else ui.toast(e);
          }
        });
        if (!res) return;
        await ui.showOnce({
          title: 'Reset link for ' + p.name,
          label: 'Reset link',
          value: linkOf(res, 'reset'),
          note: 'Send this link to ' + p.name + ' only. Whoever opens it can set the password of this account.',
          confirmLabel: 'Done',
          checkLabel: 'I copied it',
        });
        res = null;
        loadLists();
      }

      /** Hand the workspace to another admin: explained, confirmed with the caller's own password. */
      async function makeOwner(p) {
        const who = p.name || p.email || 'this person';
        const res = await ui.askPassword({
          title: 'Make ' + who + ' the owner?', confirmLabel: 'Make owner', danger: true,
          intro: [
            h('div', { class: 'cv-ws-callout is-warn' }, ui.iconEl('alert', { size: 15 }),
              h('span', { text: 'This hands the whole workspace to ' + who + '. From then on only they can delete the workspace, switch "Ask again before reveal" off, reset another admin\'s password and change or revoke the owner\'s access.' })),
            h('p', { class: 'cv-muted', text: 'You stay an admin. You cannot take it back yourself: only ' + who + ' can hand it on again. Type your password to confirm.' }),
          ],
          run: password => api.post('/api/accounts/' + encodeURIComponent(p.keyId) + '/make-owner', { password }),
          onError(e) {
            if (e.code === 'owner_changed' || e.code === 'owner_only') loadLists();   // the list on screen is out of date
            return false;                                                            // the sentence is shown in the dialog
          },
        });
        if (!res) return;
        ui.toast(((res.owner && res.owner.name) || who) + ' now owns this workspace', 'success');
        try { await CV.refreshAccount(); } catch (e) { /* the list below still shows it */ }
        loadLists();
      }

      function drawPending(d) {
        const inv = (d && d.invites) || [], rs = (d && d.resets) || [];
        pendingCount.textContent = inv.length + rs.length ? String(inv.length + rs.length) : '';
        if (!inv.length && !rs.length) {
          pendingBody.replaceChildren(ui.empty({ icon: 'mail', title: 'No open links', text: 'A new invite shows here until somebody uses it.', compact: true }));
          return;
        }
        const rows = [];
        inv.forEach(i => {
          const admin = i.role === 'admin';
          const btn = ui.button('Revoke', { size: 'sm', kind: 'ghost' });
          btn.addEventListener('click', () => revoke(i, 'The invite', btn));
          rows.push(line({
            title: i.note || (admin ? 'Admin invite' : 'Team invite'),
            chips: [chip(admin ? 'Admin' : (i.teamName || 'Team'), admin ? 'accent' : ''), i.email ? chip(i.email, 'info') : null],
            sub: (admin ? 'everything' : permText(i.perms)) + ' · by ' + (i.createdBy || 'an admin') + ' · ' + ui.timeAgo(i.createdAt),
            meta: left(i.expiresAt), metaWarn: soon(i.expiresAt), action: btn,
          }));
        });
        rs.forEach(r => {
          const btn = ui.button('Revoke', { size: 'sm', kind: 'ghost' });
          btn.addEventListener('click', () => revoke(r, 'The reset link', btn));
          rows.push(line({
            title: r.name || r.email || 'Reset link',
            chips: [chip('Password reset', 'warn')],
            sub: (r.email ? r.email + ' · ' : '') + 'by ' + (r.createdBy || 'an admin') + ' · ' + ui.timeAgo(r.createdAt),
            meta: left(r.expiresAt), metaWarn: soon(r.expiresAt), action: btn,
          }));
        });
        pendingBody.replaceChildren(...rows);
      }
      function drawPeople(list) {
        peopleCount.textContent = list.length ? String(list.length) : '';
        if (!list.length) {
          peopleBody.replaceChildren(ui.empty({ icon: 'users', title: 'Nobody yet', text: 'People show here after they used an invite link.', compact: true }));
          return;
        }
        peopleBody.replaceChildren(...list.map(p => {
          const st = STATUS[p.status] || [String(p.status || ''), ''];
          const isOwner = p.owner === true || p.firstAdmin === true;
          let action = null;
          if (p.isYou) action = h('span', { class: 'cv-ws-item-meta', text: 'You' });
          else {
            const acts = [];
            if (p.canMakeOwner === true && p.status === 'active') acts.push(ui.button('Make owner', { size: 'sm', icon: 'shield', title: 'Hand this workspace to ' + (p.name || 'this person'), onClick: () => makeOwner(p) }));
            if (p.canReset && p.status === 'active') {
              const rb = ui.button('Reset link', { size: 'sm', icon: 'key' });
              rb.addEventListener('click', () => resetLink(p, rb));
              acts.push(rb);
            }
            if (acts.length) action = h('span', { class: 'cv-ws-item-acts' }, acts);
          }
          return line({
            title: p.name || p.email || 'Person',
            chips: [chip(p.role === 'admin' ? 'Admin' : (p.teamName || 'Team'), p.role === 'admin' ? 'accent' : ''), isOwner ? chip('Owner', 'success') : null, p.status && p.status !== 'active' ? chip(st[0], st[1]) : null],
            sub: (p.email || 'no e-mail') + ' · ' + (p.lastLoginAt ? 'last sign-in ' + ui.timeAgo(p.lastLoginAt) : 'never signed in'),
            action,
          });
        }));
      }
      async function loadLists() {
        if (!container.isConnected) return;
        const [a, b] = await Promise.allSettled([api.get('/api/invites'), api.get('/api/accounts')]);
        if (!container.isConnected) return;
        if (a.status === 'fulfilled') drawPending(a.value);
        else { pendingCount.textContent = ''; pendingBody.replaceChildren(ui.errorState(a.reason, loadLists)); }
        if (b.status === 'fulfilled') drawPeople(api.list(b.value, 'accounts'));
        else { peopleCount.textContent = ''; peopleBody.replaceChildren(ui.errorState(b.reason, loadLists)); }
      }

      pendingBody.appendChild(ui.skeleton('list', 3));
      peopleBody.appendChild(ui.skeleton('list', 4));
      container.replaceChildren(
        h('p', { class: 'cv-lead cv-st-lead', text: 'Let people sign in with their own e-mail and password.' }),
        newCard, pendingCard, peopleCard);
      setRole('team');
      if (ctx && ctx.query && ctx.query.role === 'admin') setRole('admin');
      await loadLists();
    },
  });
})();
