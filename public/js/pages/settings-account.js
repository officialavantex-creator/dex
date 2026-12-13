/* Settings tab "Account" (#/settings/account): who you are, change password, new recovery code.
   (GET /api/account, POST /api/account/password, POST /api/account/recovery) · mock: js/mock/account.js
   (&acct=key = an access-key session) · styles: css/pages/auth.css (cv-au-).
   ctx = { tab, isAdmin, account (CV.account), session, query, go(tabId) }. Draws into `container` only.
   Passwords live in their input until the request is sent; the recovery code lives in one variable until
   CV.ui.showOnce resolves. Nothing here is stored, logged or put into the page afterwards. */
(function () {
  'use strict';
  const CV = window.CV = window.CV || {};

  /** "Try again in 9 min." from the server's retryAfterSec; without one no time is promised. */
  const againText = sec => { sec = Math.round(Number(sec)); if (!(sec > 0)) return 'Try again later.'; return 'Try again in ' + (sec < 5400 ? Math.max(1, Math.ceil(sec / 60)) + ' min' : Math.ceil(sec / 3600) + ' hours') + '.'; };
  /** Fixed sentences for the two routes of this tab. */
  function explain(err) {
    const d = (err && err.data) || {};
    switch (err && err.code) {
      case 'bad_password': return 'That password is not right.';
      case 'locked': case 'too_many_attempts': return 'Too many wrong tries. ' + againText(d.retryAfterSec);
      case 'try_again': return 'Please try again in a moment.';
      case 'no_account': return 'This sign-in has no password. Sign in with your e-mail to do this.';
      case 'weak_password': return (err && err.message) || 'Pick a stronger password.';
      default: return err && err.status ? 'Something went wrong. Try again.' : 'Could not reach the server. Try again.';
    }
  }

  CV.settingsTabs.register({
    id: 'account', label: 'Account', icon: 'lock', adminOnly: false, order: 10,
    async render(container, ctx) {
      const ui = CV.ui, h = ui.h;
      let a = (ctx && ctx.account) || CV.account;
      if (!a) { container.appendChild(ui.skeleton('card', 2)); a = await CV.refreshAccount(); if (!container.isConnected) return; }
      a = a || {};
      const redraw = async () => { await CV.refreshAccount(); if (container.isConnected) { container.replaceChildren(); draw(CV.account || a); } };

      const row = (title, hint, ctl) => h('div', { class: 'cv-st-row' },
        h('div', { class: 'cv-st-row-text' }, h('div', { class: 'cv-st-row-title', text: title }), hint ? h('div', { class: 'cv-st-row-hint', text: hint }) : null),
        h('div', { class: 'cv-st-row-ctl' }, ctl));
      const card = (icon, title, sub, rows) => h('section', { class: 'cv-st-card' },
        h('header', { class: 'cv-st-head' },
          h('span', { class: 'cv-st-ico' }, ui.iconEl(icon)),
          h('div', null, h('h3', { class: 'cv-st-title', text: title }), sub ? h('p', { class: 'cv-st-sub', text: sub }) : null)),
        h('div', { class: 'cv-st-rows' }, rows));
      const user = () => h('input', { type: 'text', name: 'username', autocomplete: 'username', value: a.email || '', readonly: true, hidden: true, tabindex: '-1', 'aria-hidden': 'true' });   // tells a password manager whose password this is
      const value = text => h('span', { class: 'cv-au-val', text: text || '—' });

      /* ---------- change password ---------- */
      function changePassword() {
        const cur = ui.passwordField({ label: 'Current password', name: 'current-password', autocomplete: 'current-password' });
        const next = ui.passwordField({
          label: 'New password', name: 'new-password', autocomplete: 'new-password', strength: true,
          avoid: () => [a.email, a.name, a.workspace && a.workspace.name],
        });
        const msg = h('div', { class: 'cv-au-formmsg', role: 'alert' });
        const form = h('form', { class: 'cv-stack cv-au-dialog', novalidate: true },
          h('p', { class: 'cv-muted', text: 'Your other devices are signed out and you get a new recovery code. This one stays signed in.' }), user(), cur, next, msg);
        const m = ui.modal({
          title: 'Change password', body: form,
          actions: [
            { label: 'Cancel', kind: 'ghost' },
            {
              label: 'Change password', kind: 'primary', onClick: async close => {
                msg.textContent = '';
                if (!cur.value()) { cur.setError('Type your current password.'); cur.focus(); return false; }
                const s = next.check();
                if (!s.ok) { next.setError(s.problem === 'empty' ? 'Pick a new password.' : s.label); next.focus(); return false; }
                if (next.value() === cur.value()) { next.setError('Pick a password you are not using now.'); next.focus(); return false; }
                let res;
                try { res = await CV.api.post('/api/account/password', { current: cur.value(), next: next.value() }); }
                catch (e) {
                  if (e.code === 'bad_password') { cur.setError(explain(e)); cur.input.select(); }
                  else if (e.code === 'weak_password') { next.setError(explain(e)); next.focus(); }
                  else msg.textContent = explain(e);
                  return false;
                }
                cur.input.value = ''; next.input.value = '';
                close();
                ui.toast('Password changed.', 'success');
                // The answer carries the NEW recovery code (the old one is dead): shown once, saved before going on.
                if (res && res.recoveryCode) {
                  await ui.showOnce({
                    title: 'Your new recovery code', label: 'Recovery code', value: res.recoveryCode,
                    note: 'Changing the password also replaced your recovery code. The old code no longer works. Keep this one somewhere safe.',
                    confirmLabel: 'Done', checkLabel: 'I saved it',
                  });
                }
                res = null;
                redraw();
                return true;
              },
            },
          ],
        });
        form.addEventListener('submit', e => { e.preventDefault(); const b = m && m.foot && m.foot.querySelector('.cv-btn-primary'); if (b) b.click(); });
        form.appendChild(h('button', { type: 'submit', hidden: true, tabindex: '-1', 'aria-hidden': 'true' }));   // Enter sends the form
        setTimeout(() => cur.focus(), 40);
      }

      /* ---------- new recovery code ---------- */
      function newRecovery() {
        const pw = ui.passwordField({ label: 'Your password', name: 'current-password', autocomplete: 'current-password' });
        const msg = h('div', { class: 'cv-au-formmsg', role: 'alert' });
        const form = h('form', { class: 'cv-stack cv-au-dialog', novalidate: true },
          h('p', { class: 'cv-muted', text: a.hasRecovery ? 'You get a new code. The old one stops working.' : 'You get a code that lets you set a new password if you forget yours.' }), user(), pw, msg);
        const m = ui.modal({
          title: 'New recovery code', body: form,
          actions: [
            { label: 'Cancel', kind: 'ghost' },
            {
              label: 'Make new code', kind: 'primary', onClick: async close => {
                msg.textContent = '';
                if (!pw.value()) { pw.setError('Type your password.'); pw.focus(); return false; }
                let res;
                try { res = await CV.api.post('/api/account/recovery', { password: pw.value() }); }
                catch (e) {
                  if (e.code === 'bad_password') { pw.setError(explain(e)); pw.input.select(); }
                  else msg.textContent = explain(e);
                  return false;
                }
                pw.input.value = '';
                close();
                await ui.showOnce({
                  title: 'Your new recovery code', label: 'Recovery code', value: res.recoveryCode,
                  note: 'Your old code no longer works. Keep this one somewhere safe.', confirmLabel: 'Done', checkLabel: 'I saved it',
                });
                res = null;
                redraw();
                return true;
              },
            },
          ],
        });
        form.addEventListener('submit', e => { e.preventDefault(); const b = m && m.foot && m.foot.querySelector('.cv-btn-primary'); if (b) b.click(); });
        form.appendChild(h('button', { type: 'submit', hidden: true, tabindex: '-1', 'aria-hidden': 'true' }));
        setTimeout(() => pw.focus(), 40);
      }

      function draw(acc) {
        a = acc || a;
        const ws = a.workspace || null;
        const roleChip = h('span', { class: 'cv-chip' + (a.role === 'admin' ? ' cv-chip-accent' : ''), text: a.role === 'admin' ? 'Admin' : 'Team member' });
        const teamName = (ctx && ctx.session && ctx.session.key && ctx.session.key.team_name) || '';

        const who = h('section', { class: 'cv-st-card cv-au-me' },
          h('div', { class: 'cv-au-me-top' },
            h('span', { class: 'cv-au-avatar', 'aria-hidden': 'true', text: ui.initials ? ui.initials(a.name || '?') : String(a.name || '?').slice(0, 1).toUpperCase() }),
            h('div', { class: 'cv-au-me-text' },
              h('div', { class: 'cv-au-me-name', text: a.name || 'You' }),
              h('div', { class: 'cv-au-me-mail', text: a.hasAccount ? (a.email || '') : 'Signed in with an access key' })),
            h('div', { class: 'cv-au-me-chips' }, roleChip, a.isOwner === true ? h('span', { class: 'cv-chip cv-chip-success', title: 'You own this workspace', text: 'Owner' }) : null)),
          h('div', { class: 'cv-st-rows' },
            row('Workspace', null, [value(ws && ws.name), ws && ws.plan ? h('span', { class: 'cv-chip', text: String(ws.plan) }) : null]),
            a.role !== 'admin' && teamName ? row('Team', null, value(teamName)) : null,
            a.hasAccount ? row('E-mail', 'You sign in with this address.', value(a.email)) : null));

        if (!a.hasAccount) {
          container.append(who, h('section', { class: 'cv-st-card cv-au-keynote' },
            h('header', { class: 'cv-st-head' },
              h('span', { class: 'cv-st-ico' }, ui.iconEl('key')),
              h('div', null,
                h('h3', { class: 'cv-st-title', text: 'No password on this sign-in' }),
                h('p', { class: 'cv-st-sub', text: 'You came in with an access key, so there is no password or recovery code to manage here.' }))),
            h('div', { class: 'cv-st-rows' },
              row('Want an e-mail sign-in?', a.role === 'admin' ? 'Make an invite link and open it yourself.' : 'Ask an admin for an invite link.',
                a.role === 'admin' ? ui.button('Team invites', { size: 'sm', href: '#/settings/invites' }) : null))));
          return;
        }

        const changed = a.passwordChangedAt ? 'Changed ' + ui.timeAgo(a.passwordChangedAt) : 'Never changed';
        const security = card('lock', 'Sign-in', 'Your password and the code that rescues it.', [
          row('Password', changed, ui.button('Change password', { size: 'sm', icon: 'lock', onClick: changePassword })),
          row('Recovery code', 'Sets a new password if you forget yours. Shown only once. ' + (a.recoveryChangedAt
            ? 'Last replaced ' + ui.fmtDate(a.recoveryChangedAt) + ' (' + ui.timeAgo(a.recoveryChangedAt) + '). Not you? Change your password now.'
            : 'Never replaced since the account was made.'), [
            h('span', { class: 'cv-chip ' + (a.hasRecovery ? 'cv-chip-success' : 'cv-chip-warn'), text: a.hasRecovery ? 'Active' : 'Not set' }),
            ui.button('New code', { size: 'sm', icon: 'refresh', onClick: newRecovery }),
          ]),
        ]);
        container.append(who, security);
      }

      container.replaceChildren();
      draw(a);
    },
  });
})();
