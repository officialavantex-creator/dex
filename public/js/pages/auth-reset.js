/* Password reset (#/reset = with the recovery code, #/reset/<token> = with a reset link an admin made): a public
   page, shown without a session. (POST /api/auth/reset, POST /api/auth/reset-token,
   POST /api/auth/join-info) · mock: js/mock/account.js (open ?mock=reset, or ?mock=login#/reset) · styles: css/pages/auth.css.
   params = { kind: 'reset', token, query, signedIn, onSuccess(), goLogin(message), clearToken() }. Same token rules
   as js/pages/auth-setup.js (which also holds the shared helpers, CV.authKit). A reset does not sign in: the new
   recovery code is shown once, then the person goes to the sign-in page. */
(function () {
  'use strict';
  const CV = window.CV = window.CV || {};
  CV.pages = CV.pages || {};

  async function renderReset(el, params, known) {
    const ui = CV.ui, h = ui.h, K = CV.authKit;
    params = params || {};
    let token = params.token || null;
    const holder = h('div', { class: 'cv-au-holder' });
    const back = K.backLink(params);
    const card = ui.authCard({ sub: 'Set a new password', body: [holder, h('div', { class: 'cv-lg-links' }, back)] });
    el.replaceChildren(card);

    const useCode = () => renderReset(el, Object.assign({}, params, { token: null }));
    const deadLink = () => {
      token = null; params.clearToken();
      K.notice(holder, { title: 'This reset link is not valid any more', text: 'It was used already, or it ran out. Ask your admin for a new one, or use your recovery code.', action: { label: 'Use my recovery code', onClick: useCode } });
    };

    K.waiting(holder, token ? 'Checking your link…' : 'One moment…');
    const cfg = await K.loadConfig();
    if (token) {
      const r = known || await K.linkInfo(token);
      if (!el.isConnected) return;
      if (r.dead || (r.info && r.info.kind && r.info.kind !== 'reset')) return deadLink();
      if (r.locked) { K.notice(holder, { icon: 'lock', title: 'Too many tries', text: 'Try again in ' + K.waitText(K.retrySec(r.locked)) + '.' }); return; }
    }
    if (!el.isConnected) return;

    const email = K.field({ type: 'email', name: 'email', autocomplete: 'username', placeholder: 'E-mail', maxlength: '190' });
    const code = K.field({ name: 'recovery-code', autocomplete: 'off', placeholder: 'Recovery code (rc_…)', maxlength: '200' });
    const pw = ui.passwordField({
      auth: true, label: 'New password', name: 'new-password', autocomplete: 'new-password', strength: true,
      min: cfg.passwordMin, max: cfg.passwordMax, avoid: () => [email.input.value],
    });
    email.input.addEventListener('input', () => { if (pw.refresh) pw.refresh(); });
    const msg = h('div', { class: 'cv-lg-msg', role: 'alert', 'aria-live': 'assertive' });
    const label = 'Set new password';
    const btn = h('button', { type: 'submit', class: 'cv-lg-btn', text: label });
    const badge = token ? h('div', { class: 'cv-au-badge' }, ui.iconEl('check'), h('span', { text: 'Reset link accepted' })) : null;
    const form = h('form', { class: 'cv-lg-form cv-au-form', novalidate: true }, badge,
      h('div', { class: 'cv-lg-fields' }, token ? null : email.box, token ? null : code.box, pw), btn, msg);
    // with a reset link the address is not known here: an empty, hidden user box keeps password managers and the browser happy
    if (token) form.insertBefore(h('input', { type: 'text', name: 'username', autocomplete: 'username', hidden: true, tabindex: '-1', 'aria-hidden': 'true' }), form.firstChild);
    const help = token ? null : h('p', { class: 'cv-lg-note cv-au-help', text: 'No recovery code? Ask an admin of your workspace for a reset link.' });
    holder.replaceChildren(...[form, help].filter(Boolean));
    const controls = [email.input, code.input, pw.input];
    controls.forEach(i => i.addEventListener('input', () => { if (msg.classList.contains('is-error')) K.say(msg, ''); }));
    setTimeout(() => (token ? pw.input : email.input).focus(), 30);
    const fail = (f, text) => { K.say(msg, text, 'error'); if (f) { f.box.classList.add('is-invalid'); f.input.focus(); } };

    form.addEventListener('submit', async e => {
      e.preventDefault();
      if (btn.disabled) return;
      const addr = email.input.value.trim(), rc = code.input.value.replace(/\s+/g, '');
      if (!token) {
        if (!/^\S+@\S+\.\S+$/.test(addr)) return fail(email, 'Type your e-mail address.');
        if (!rc) return fail(code, 'Type your recovery code.');
      }
      const s = pw.check();
      if (!s.ok) { pw.setError(s.problem === 'empty' ? 'Pick a new password.' : s.label); pw.focus(); return; }
      K.say(msg, '');
      btn.classList.add('is-loading'); btn.disabled = true;
      let res;
      try {
        res = token
          ? await CV.api.post('/api/auth/reset-token', { token, newPassword: pw.value() }, K.NO_REDIRECT)
          : await CV.api.post('/api/auth/reset', { email: addr, recoveryCode: rc, newPassword: pw.value() }, K.NO_REDIRECT);
      } catch (err) {
        btn.classList.remove('is-loading'); btn.disabled = false;
        const text = K.explain(err, token ? 'reset-link' : 'reset');
        if (err.status === 429) { K.say(msg, text, 'warn'); K.lockFor({ root: el, controls, btn, msg, label, sec: K.retrySec(err) }); return; }
        if (err.code === 'weak_password') { pw.setError(text); pw.focus(); return; }
        if (err.code === 'bad_reset' && token) return deadLink();
        if (err.code === 'bad_reset') { email.box.classList.add('is-invalid'); code.box.classList.add('is-invalid'); K.say(msg, text, 'error'); code.input.select(); return; }
        fail(null, text);
        return;
      }
      pw.input.value = ''; code.input.value = '';
      token = null; params.clearToken();
      btn.classList.remove('is-loading');
      btn.textContent = 'Password changed';
      if (res && res.recoveryCode) await K.showRecovery(res.recoveryCode, false);
      res = null;
      params.goLogin('Password changed. Sign in with the new one.');
    });
  }

  CV.pages.reset = {
    title: 'Reset your password',
    render(el, params, known) {
      return renderReset(el, params, known).catch(e => {
        console.error('[CV] page error', e && e.message);
        el.replaceChildren(CV.ui.authCard({ sub: '', body: CV.ui.h('p', { class: 'cv-lg-note', text: 'Something went wrong. Refresh the page.' }) }));
      });
    },
  };
})();
