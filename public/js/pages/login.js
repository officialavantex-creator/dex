/* Sign-in view (no rail). Rendered by app.js with params {message, onSuccess(session)}.
   Two ways in: e-mail + password (POST /api/auth/login) and an access key (POST /api/login).
   The frame is CV.ui.authCard; styles live in css/pages/login.css (injected once below) and css/theme.css. */
(function () {
  'use strict';
  const CV = window.CV = window.CV || {};
  CV.pages = CV.pages || {};

  function ensureCss() {
    if (document.getElementById('cv-css-login')) return;
    const l = document.createElement('link');
    const m = /[?&]v=([^&#]+)/.exec((document.querySelector('script[src*="?v="]') || {}).src || '');
    l.id = 'cv-css-login'; l.rel = 'stylesheet'; l.href = 'css/pages/login.css' + (m ? '?v=' + m[1] : '');
    document.head.appendChild(l);
  }
  ensureCss(); // load early, before app.js renders the view

  CV.pages.login = {
    title: 'Sign in',
    render(el, params) {
      ensureCss();
      const ui = CV.ui, h = ui.h, icon = ui.icon, api = CV.api;
      params = params || {};
      let lockTimer = null;
      let mode = 'account';   // 'account' = e-mail + password · 'key' = access key

      /* ---------- e-mail + password ---------- */
      const email = h('input', { type: 'email', name: 'email', autocomplete: 'username', autocapitalize: 'off', spellcheck: 'false', placeholder: 'E-mail', 'aria-label': 'E-mail', maxlength: '190', required: true });
      const emailBox = h('div', { class: 'cv-lg-field' }, email);
      const pw = ui.passwordField({ auth: true, label: 'Password', autocomplete: 'current-password' });

      /* ---------- access key ---------- */
      const keyIn = h('input', { type: 'password', name: 'key', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false', placeholder: 'Access key', 'aria-label': 'Access key' });
      const eye = h('button', { type: 'button', class: 'cv-lg-eye', 'aria-label': 'Show key', title: 'Show key', html: icon('eye') });
      eye.addEventListener('click', () => {
        const show = keyIn.type === 'password';
        keyIn.type = show ? 'text' : 'password';
        eye.innerHTML = icon(show ? 'eyeOff' : 'eye');
        eye.setAttribute('aria-label', show ? 'Hide key' : 'Show key'); eye.title = eye.getAttribute('aria-label');
        keyIn.focus();
      });
      const keyBox = h('div', { class: 'cv-lg-field' }, keyIn, eye);
      // Paste: drop every space / newline a chat app or e-mail adds around the key.
      keyIn.addEventListener('paste', e => {
        const t = e.clipboardData && e.clipboardData.getData('text');
        if (t == null) return;
        e.preventDefault();
        const clean = t.replace(/\s+/g, '');
        const s = keyIn.selectionStart ?? keyIn.value.length, en = keyIn.selectionEnd ?? s;
        keyIn.value = keyIn.value.slice(0, s) + clean + keyIn.value.slice(en);
        const pos = s + clean.length;
        try { keyIn.setSelectionRange(pos, pos); } catch (e2) { /* ignore */ }
        keyIn.dispatchEvent(new Event('input', { bubbles: true }));
      });

      const msg = h('div', { class: 'cv-lg-msg', id: 'cv-login-msg', role: 'alert', 'aria-live': 'assertive' });
      const btn = h('button', { type: 'submit', class: 'cv-lg-btn', text: 'Sign in' });
      const fields = h('div', { class: 'cv-lg-fields' });
      const form = h('form', { class: 'cv-lg-form', novalidate: true }, fields, btn, msg);
      const swap = h('button', { type: 'button' });
      const forgot = h('a', { href: '#/reset', text: 'Forgot password?' });
      const links = h('div', { class: 'cv-lg-links' }, forgot, swap);
      const card = ui.authCard({ body: [form, links] });

      const boxes = () => [emailBox, pw.querySelector('.cv-lg-field'), keyBox];
      function say(text, kind) {
        msg.textContent = text || ''; msg.className = 'cv-lg-msg' + (kind ? ' is-' + kind : '');
        boxes().forEach(b => { if (b) b.classList.toggle('is-invalid', kind === 'error' && fields.contains(b)); });
      }
      const label = () => (mode === 'key' ? 'Unlock' : 'Sign in');
      function setMode(m) {
        mode = m === 'key' ? 'key' : 'account';
        fields.replaceChildren(...(mode === 'key' ? [keyBox] : [emailBox, pw]));
        card.setSub(mode === 'key' ? 'Enter your access key' : 'Sign in to your workspace');
        if (!btn.disabled) btn.textContent = label();
        swap.textContent = mode === 'key' ? 'Use e-mail and password' : 'Use an access key';
        forgot.hidden = mode === 'key';
        say('');
        setTimeout(() => (mode === 'key' ? keyIn : email).focus(), 30);
      }
      swap.addEventListener('click', () => setMode(mode === 'key' ? 'account' : 'key'));
      [email, pw.input, keyIn].forEach(i => i.addEventListener('input', () => { if (msg.classList.contains('is-error')) say(''); }));

      function lockFor(sec) {
        clearInterval(lockTimer);
        let left = Math.max(1, Math.round(sec));
        const all = [btn, email, pw.input, keyIn, eye];
        all.forEach(x => { x.disabled = true; });
        const tick = () => {
          if (!el.isConnected) return clearInterval(lockTimer);
          if (left <= 0) { clearInterval(lockTimer); all.forEach(x => { x.disabled = false; }); btn.textContent = label(); say('You can try again now.', 'info'); (mode === 'key' ? keyIn : pw.input).focus(); return; }
          const hh = Math.floor(left / 3600), m = Math.floor(left % 3600 / 60), s = left % 60;
          btn.textContent = 'Locked · ' + (hh ? hh + ':' + String(m).padStart(2, '0') : m) + ':' + String(s).padStart(2, '0');
          left--;
        };
        tick(); lockTimer = setInterval(tick, 1000);
      }

      form.addEventListener('submit', async e => {
        e.preventDefault();
        if (btn.disabled) return;
        let call;
        if (mode === 'key') {
          const key = keyIn.value.trim();
          if (!key) { say('Paste your access key first.', 'error'); keyIn.focus(); return; }
          call = () => api.post('/api/login', { key }, { noAuthRedirect: true });
        } else {
          const addr = email.value.trim(), pass = pw.value();
          if (!addr) { say('Type your e-mail address.', 'error'); email.focus(); return; }
          if (!pass) { say('Type your password.', 'error'); pw.focus(); return; }
          call = () => api.post('/api/auth/login', { email: addr, password: pass }, { noAuthRedirect: true });
        }
        say('');
        btn.classList.add('is-loading'); btn.disabled = true;
        try {
          const res = await call();
          keyIn.value = ''; pw.input.value = '';
          btn.classList.remove('is-loading');
          let sess = res && res.key ? res : null;
          if (!sess) { try { sess = await api.get('/api/session', null, { noAuthRedirect: true }); } catch (e2) { sess = null; } }
          if (!sess || sess.authed === false) { btn.disabled = false; say('Signed in, but the session did not stick. Are cookies blocked?', 'error'); return; }
          (params.onSuccess || (() => location.reload()))(Object.assign({ authed: true }, sess));
        } catch (err) {
          btn.classList.remove('is-loading'); btn.disabled = false;
          if (err.status === 429) {
            const sec = Number(err.data && (err.data.retryAfterSec || err.data.retryAfter || err.data.retry_after)) || 600;
            say('Too many wrong tries. Locked for ' + (sec < 5400 ? Math.ceil(sec / 60) + ' min' : Math.ceil(sec / 3600) + ' hours') + '.', 'warn');
            lockFor(sec);
          } else if (err.status === 401 || err.status === 403) {
            // a fixed sentence per code; text from the server is not shown here
            say(err.code === 'workspace_suspended' || err.code === 'workspace_deleted' || err.code === 'bad_login' ? err.message : mode === 'key' ? 'That key is not valid. Check it and try again.' : 'E-mail or password is not right.', 'error');
            (mode === 'key' ? keyIn : pw.input).select();
          } else say(err.message || 'Could not reach the server. Try again.', 'error');
        }
      });

      el.appendChild(card);
      setMode('account');
      if (params.message) say(params.message, 'info');
      if (api && api.mock) { keyIn.title = 'Mock mode: any key works (cv_tm_… = team). Type “wrong” to test errors.'; pw.input.title = 'Mock mode: any password works. Type “wrong” to test errors; an address with “team” signs in a team member.'; }
    },
  };
})();
