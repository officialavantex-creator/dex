/* First-run setup (#/setup) and join (#/join/<token>): public pages, shown without a session.
   mock: js/mock/account.js (open ?mock=setup or ?mock=join) · styles: css/pages/auth.css.
   params = { kind: 'setup'|'join', token, query, signedIn, onSuccess(), goLogin(message), clearToken() }.
   Setup: shown by app.js while the database has no workspace (GET /api/auth/config answers setup true). The
   installer types the server's SETUP_TOKEN, a workspace name and their own account; POST /api/auth/setup.
   params.token is the one-time token from the link. app.js already removed it from the address bar: it stays in a
   variable only, goes out in a POST body, and is never written to storage, a URL or the page.
   Also holds CV.authKit: the small helpers the reset page (js/pages/auth-reset.js) shares. */
(function () {
  'use strict';
  const CV = window.CV = window.CV || {};
  CV.pages = CV.pages || {};
  const NO_REDIRECT = { noAuthRedirect: true, noBlockNotice: true };
  const DEFAULT_CFG = { signupMode: 'closed', setup: false, passwordMin: 10, passwordMax: 200 };

  /* ---------- shared helpers for the signed-out pages ---------- */

  /** 900 -> "15 min", 86400 -> "24 hours". */
  function waitText(sec) {
    sec = Math.max(1, Math.round(Number(sec) || 600));
    if (sec < 5400) { const m = Math.max(1, Math.ceil(sec / 60)); return m + ' min'; }
    const hrs = Math.ceil(sec / 3600);
    return hrs + ' hours';
  }
  const retrySec = err => Number(err && err.data && (err.data.retryAfterSec || err.data.retryAfter)) || 600;

  /** One short sentence per error code of the public routes (lib/routes/). Fixed texts only: nothing the
      server wrote is shown. `where` = 'setup' | 'join' | 'reset' | 'reset-link'. */
  function explain(err, where) {
    const code = err && err.code, d = (err && err.data) || {};
    switch (code) {
      case 'locked': return 'Too many tries. Try again in ' + waitText(retrySec(err)) + '.';
      case 'bad_setup_token': return 'That setup token is not right. It is the SETUP_TOKEN value of your server.';
      case 'setup_token_missing': return 'SETUP_TOKEN is not set on the server. Add it to the environment variables, redeploy and try again.';
      case 'setup_in_progress': return 'Somebody else is setting this install up right now. Wait a moment and reload the page.';
      case 'not_found': return where === 'setup' ? 'This install is already set up. Sign in instead.' : 'Something went wrong. Try again.';
      // join: the server answers a dead link and an address that cannot be used with it in exactly the same way
      case 'invite_invalid': return where === 'join' ? 'This link or e-mail cannot be used.' : 'This invite is not valid any more. Ask for a new one.';
      case 'try_again': return 'Please try again in a moment.';
      case 'too_many_attempts': return 'Too many tries. Try again in ' + waitText(retrySec(err)) + '.';
      case 'workspace_required': return 'Give the workspace a name (2 to 60 characters).';
      case 'name_required': return 'Type your name (up to 60 characters).';
      case 'invalid_email': return 'That e-mail address does not look right.';
      case 'email_taken': return 'This e-mail address already has an account. Sign in instead.';
      case 'limit_reached': return 'This workspace is full' + (d.max ? ' (' + Number(d.max) + ' people)' : '') + '. Ask your admin to make room.';
      case 'bad_reset': return where === 'reset-link' ? 'This reset link is not valid any more. Ask your admin for a new one.' : 'That did not work. Check the e-mail address and the recovery code.';
      case 'weak_password': return (err && err.message) || 'Pick a stronger password.';   // built by api.js from `reason`
      case 'workspace_suspended': return 'This workspace is suspended.';
      case 'workspace_deleted': return 'This workspace was deleted.';
      case 'bad_origin': return 'Open this page from its normal address and try again.';
      case 'body_too_large': case 'invalid_json': return 'That did not go through. Shorten the text and try again.';
      case 'rate_limited': return 'Too many requests. Wait a moment and try again.';
      default: return err && err.status ? 'Something went wrong. Try again.' : 'Could not reach the server. Try again.';
    }
  }

  /** A text box in the sign-in look: { box, input }. */
  function field(props) {
    const h = CV.ui.h;
    const input = h('input', Object.assign({ type: 'text', autocapitalize: 'off', spellcheck: 'false' }, props, { 'aria-label': props.placeholder }));
    const box = h('div', { class: 'cv-lg-field' }, input);
    input.addEventListener('input', () => box.classList.remove('is-invalid'));
    return { box, input };
  }

  /** The line under the button. say(msg, 'text', 'error' | 'warn' | 'info') */
  function say(msg, text, kind) { msg.textContent = text || ''; msg.className = 'cv-lg-msg' + (kind ? ' is-' + kind : ''); }

  /** After 429: every control off, the button counts down, then everything comes back. */
  function lockFor(o) {
    let left = Math.max(1, Math.round(o.sec));
    const all = o.controls.filter(Boolean);
    all.forEach(x => { x.disabled = true; });
    o.btn.disabled = true;
    let timer = null;
    const tick = () => {
      if (!o.root.isConnected) return clearInterval(timer);
      if (left <= 0) {
        clearInterval(timer);
        all.forEach(x => { x.disabled = false; });
        o.btn.disabled = false; o.btn.textContent = o.label;
        say(o.msg, 'You can try again now.', 'info');
        return;
      }
      const hh = Math.floor(left / 3600), mm = Math.floor((left % 3600) / 60), ss = left % 60;
      o.btn.textContent = 'Try again in ' + (hh ? hh + ':' + String(mm).padStart(2, '0') : mm) + ':' + String(ss).padStart(2, '0');
      left--;
    };
    tick(); timer = setInterval(tick, 1000);
  }

  /** A full-card notice (dead link, no link): title + text + quiet links. Replaces what the card shows. */
  function notice(holder, o) {
    const h = CV.ui.h;
    holder.replaceChildren(...[
      h('div', { class: 'cv-au-ico' + (o.tone ? ' is-' + o.tone : '') }, CV.ui.iconEl(o.icon || 'alert')),
      h('h2', { class: 'cv-lg-title cv-au-title', text: o.title }),
      o.text ? h('p', { class: 'cv-lg-note cv-au-note', text: o.text }) : null,
      o.action ? h('div', { class: 'cv-lg-actions' }, h('button', { type: 'button', class: 'cv-lg-btn', text: o.action.label, onClick: o.action.onClick })) : null,
    ].filter(Boolean));
  }

  /** "Checking your link…" while the first requests run. */
  function waiting(holder, text) {
    holder.replaceChildren(CV.ui.h('p', { class: 'cv-lg-note cv-au-wait', role: 'status', text: text || 'One moment…' }));
  }

  /** The recovery code, shown once. The caller drops its own reference right after. */
  function showRecovery(code, first) {
    return CV.ui.showOnce({
      title: first ? 'Save your recovery code' : 'Your new recovery code',
      label: 'Recovery code',
      value: code,
      note: first ? 'If you forget your password, this code lets you set a new one. Keep it somewhere safe.' : 'Your old code no longer works. Keep this one somewhere safe.',
      confirmLabel: 'Continue',
      checkLabel: 'I saved it',
    });
  }

  async function loadConfig() {
    try { const c = await CV.api.get('/api/auth/config', null, NO_REDIRECT); return Object.assign({}, DEFAULT_CFG, c && typeof c === 'object' ? c : {}); }
    catch (e) { return Object.assign({}, DEFAULT_CFG); }
  }
  /** What a link is for. -> { info } | { dead: true } | { locked: err } | {} (could not ask: the form decides later). */
  async function linkInfo(token) {
    try { return { info: await CV.api.post('/api/auth/join-info', { token }, NO_REDIRECT) }; }
    catch (e) {
      if (e.code === 'invite_invalid' || e.status === 404) return { dead: true };
      if (e.status === 429) return { locked: e };
      return {};
    }
  }

  const signedInLine = params => (params.signedIn ? CV.ui.h('p', { class: 'cv-lg-note cv-au-signed', text: 'You are signed in on this device. Finishing here signs you in with the new account instead.' }) : null);

  /** The quiet link under the card: to the sign-in page, or (somebody is signed in) back into the app. */
  function backLink(params, text) {
    const a = CV.ui.h('a', { href: params.signedIn ? '#/overview' : '#/login', text: params.signedIn ? 'Back to the app' : text || 'Back to sign in' });
    a.addEventListener('click', e => {
      e.preventDefault();
      if (!params.signedIn) return params.goLogin('');
      params.clearToken();
      try { history.replaceState(null, '', location.pathname + location.search + '#/overview'); } catch (e2) { /* ignore */ }
      location.reload();
    });
    return a;
  }

  CV.authKit = { NO_REDIRECT, backLink, waitText, retrySec, explain, field, say, lockFor, notice, waiting, showRecovery, loadConfig, linkInfo };

  /* ---------- first-run setup: the workspace of this install and its owner ---------- */
  async function renderSetup(el, params) {
    const ui = CV.ui, h = ui.h;
    params = params || {};
    const brand = (window.BRAND && window.BRAND.name) || 'the app';
    const holder = h('div', { class: 'cv-au-holder' });
    const card = ui.authCard({ sub: 'Set up ' + brand, body: [holder] });
    el.replaceChildren(card);

    waiting(holder, 'One moment…');
    const cfg = await loadConfig();
    if (!el.isConnected) return;
    const done = () => notice(holder, {
      icon: 'check', tone: 'ok', title: 'This install is already set up',
      text: 'Sign in with your account. New people join with an invite link from an admin (Settings > Invites).',
      action: { label: 'Go to sign in', onClick: () => params.goLogin('') },
    });
    if (cfg.setup !== true) return done();

    const token = field({ type: 'text', name: 'setup-token', autocomplete: 'off', placeholder: 'Setup token', maxlength: '200' });
    const workspace = field({ name: 'organization', autocomplete: 'organization', autocapitalize: 'words', placeholder: 'Workspace name (your agency)', maxlength: '60' });
    const name = field({ name: 'name', autocomplete: 'name', autocapitalize: 'words', placeholder: 'Your name', maxlength: '60' });
    const email = field({ type: 'email', name: 'email', autocomplete: 'username', placeholder: 'E-mail', maxlength: '190' });
    const pw = ui.passwordField({
      auth: true, label: 'Password', name: 'new-password', autocomplete: 'new-password', strength: true,
      min: cfg.passwordMin, max: cfg.passwordMax, avoid: () => [email.input.value, name.input.value, workspace.input.value],
    });
    [email.input, name.input, workspace.input].forEach(i => i.addEventListener('input', () => { if (pw.refresh) pw.refresh(); }));

    const LABEL = 'Create workspace';
    const msg = h('div', { class: 'cv-lg-msg', role: 'alert', 'aria-live': 'assertive' });
    const btn = h('button', { type: 'submit', class: 'cv-lg-btn', text: LABEL });
    const intro = h('p', { class: 'cv-lg-note cv-au-note', text: 'First run. Create the workspace of this install and your owner account. The setup token is the SETUP_TOKEN value you set on the server.' });
    const fields = h('div', { class: 'cv-lg-fields' }, token.box, workspace.box, name.box, email.box, pw);
    const form = h('form', { class: 'cv-lg-form cv-au-form', novalidate: true }, fields, btn, msg);
    holder.replaceChildren(intro, form);
    const controls = [token.input, workspace.input, name.input, email.input, pw.input];
    controls.forEach(i => i.addEventListener('input', () => { if (msg.classList.contains('is-error')) say(msg, ''); }));
    setTimeout(() => token.input.focus(), 30);

    const fail = (f, text) => { say(msg, text, 'error'); if (f) { f.box.classList.add('is-invalid'); f.input.focus(); } };

    form.addEventListener('submit', async e => {
      e.preventDefault();
      if (btn.disabled) return;
      const code = token.input.value.trim();
      const ws = workspace.input.value.trim().replace(/\s+/g, ' '), who = name.input.value.trim().replace(/\s+/g, ' '), addr = email.input.value.trim();
      if (!code) return fail(token, 'Paste the setup token.');
      if (ws.length < 2) return fail(workspace, 'Give the workspace a name (2 to 60 characters).');
      if (!who) return fail(name, 'Type your name.');
      if (!/^\S+@\S+\.\S+$/.test(addr)) return fail(email, 'Type your e-mail address.');
      const s = pw.check();
      if (!s.ok) { pw.setError(s.problem === 'empty' ? 'Pick a password.' : s.label); pw.focus(); return; }
      say(msg, '');
      btn.classList.add('is-loading'); btn.disabled = true;
      let res;
      try { res = await CV.api.post('/api/auth/setup', { token: code, workspace: ws, name: who, email: addr, password: pw.value() }, NO_REDIRECT); }
      catch (err) {
        btn.classList.remove('is-loading'); btn.disabled = false;
        const text = explain(err, 'setup');
        if (err.status === 429) { say(msg, text, 'warn'); lockFor({ root: el, controls, btn, msg, label: LABEL, sec: retrySec(err) }); return; }
        if (err.code === 'weak_password') { pw.setError(text); pw.focus(); return; }
        if (err.status === 404) return done();
        const f = { bad_setup_token: token, workspace_required: workspace, name_required: name, invalid_email: email }[err.code];
        fail(f || null, text);
        return;
      }
      pw.input.value = ''; token.input.value = '';
      btn.classList.remove('is-loading');
      btn.textContent = 'Workspace created';
      if (res && res.recoveryCode) await showRecovery(res.recoveryCode, true);
      res = null;
      params.onSuccess();
    });
  }

  /* ---------- join: a member invite becomes an account in the inviting workspace ---------- */
  async function renderJoin(el, params, known) {
    const ui = CV.ui, h = ui.h;
    params = params || {};
    let token = params.token || null;
    const holder = h('div', { class: 'cv-au-holder' });
    const back = backLink(params);
    const card = ui.authCard({ sub: 'Join your team', body: [holder, h('div', { class: 'cv-lg-links' }, back)] });
    el.replaceChildren(card);

    if (!token) {
      notice(holder, { icon: 'mail', tone: 'info', title: 'Open your invite link', text: 'To join a workspace, open the link your admin sent you. It works once.' });
      return;
    }
    waiting(holder, 'Checking your invite…');
    const cfg = await loadConfig();
    const r = known || await linkInfo(token);
    if (!el.isConnected) return;
    if (r.info && r.info.kind === 'reset' && CV.pages.reset) return CV.pages.reset.render(el, params, r);
    const dead = () => { token = null; params.clearToken(); notice(holder, { title: 'This invite link is not valid any more', text: 'It was used already, or it ran out. Ask your admin for a new one.' }); };
    if (r.dead) return dead();
    if (r.locked) { notice(holder, { icon: 'lock', title: 'Too many tries', text: 'Try again in ' + waitText(retrySec(r.locked)) + '.' }); return; }
    const info = r.info || {};

    // Where the person is going: workspace name big, team / role as chips. All server text goes in as text.
    const chips = h('div', { class: 'cv-au-chips' },
      info.role === 'admin' ? h('span', { class: 'cv-au-chip', text: 'Admin' }) : null,
      info.team ? h('span', { class: 'cv-au-chip', text: 'Team ' + String(info.team) }) : null,
      info.expiresAt ? h('span', { class: 'cv-au-chip is-quiet', text: 'Link ends ' + ui.fmtDate(info.expiresAt) }) : null);
    const where = info.workspace ? h('div', { class: 'cv-au-where' },
      h('div', { class: 'cv-au-where-label', text: 'You are joining' }),
      h('div', { class: 'cv-au-where-name', text: String(info.workspace) }), chips) : null;
    if (info.workspace) card.setSub('');

    const name = field({ name: 'name', autocomplete: 'name', autocapitalize: 'words', placeholder: 'Your name', maxlength: '60' });
    const email = field({ type: 'email', name: 'email', autocomplete: 'username', placeholder: 'E-mail', maxlength: '190' });
    if (info.email) { email.input.value = String(info.email); email.input.readOnly = true; email.box.classList.add('cv-au-readonly'); email.input.title = 'This invite was made for this address.'; }
    const pw = ui.passwordField({
      auth: true, label: 'Password', name: 'new-password', autocomplete: 'new-password', strength: true,
      min: cfg.passwordMin, max: cfg.passwordMax, avoid: () => [email.input.value, name.input.value, info.workspace],
    });
    [email.input, name.input].forEach(i => i.addEventListener('input', () => { if (pw.refresh) pw.refresh(); }));
    const msg = h('div', { class: 'cv-lg-msg', role: 'alert', 'aria-live': 'assertive' });
    const btn = h('button', { type: 'submit', class: 'cv-lg-btn', text: 'Join' });
    const form = h('form', { class: 'cv-lg-form cv-au-form', novalidate: true }, h('div', { class: 'cv-lg-fields' }, name.box, email.box, pw), btn, msg);
    holder.replaceChildren(...[where, signedInLine(params), form].filter(Boolean));
    const controls = [name.input, email.input, pw.input];
    controls.forEach(i => i.addEventListener('input', () => { if (msg.classList.contains('is-error')) say(msg, ''); }));
    setTimeout(() => name.input.focus(), 30);
    const fail = (f, text) => { say(msg, text, 'error'); if (f) { f.box.classList.add('is-invalid'); f.input.focus(); } };

    form.addEventListener('submit', async e => {
      e.preventDefault();
      if (btn.disabled) return;
      const who = name.input.value.trim().replace(/\s+/g, ' '), addr = email.input.value.trim();
      if (!who) return fail(name, 'Type your name.');
      if (!/^\S+@\S+\.\S+$/.test(addr)) return fail(email, 'Type your e-mail address.');
      const s = pw.check();
      if (!s.ok) { pw.setError(s.problem === 'empty' ? 'Pick a password.' : s.label); pw.focus(); return; }
      say(msg, '');
      btn.classList.add('is-loading'); btn.disabled = true;
      let res;
      try { res = await CV.api.post('/api/auth/join', { token, name: who, email: addr, password: pw.value() }, NO_REDIRECT); }
      catch (err) {
        btn.classList.remove('is-loading'); btn.disabled = false;
        const text = explain(err, 'join');
        if (err.status === 429) { say(msg, text, 'warn'); lockFor({ root: el, controls, btn, msg, label: 'Join', sec: retrySec(err) }); return; }
        if (err.code === 'weak_password') { pw.setError(text); pw.focus(); return; }
        // invite_invalid here means "this link or this e-mail": the link may still work with another address,
        // so the form and the link stay (there is no email_taken on this route).
        fail({ name_required: name, invalid_email: email, invite_invalid: info.email ? null : email }[err.code] || null, text);
        return;
      }
      pw.input.value = '';
      token = null; params.clearToken();
      btn.classList.remove('is-loading');
      btn.textContent = 'Joined';
      if (res && res.recoveryCode) await showRecovery(res.recoveryCode, true);
      res = null;
      params.onSuccess();
    });
  }

  const guard = fn => function (el, params, known) {
    return fn(el, params, known).catch(e => {
      console.error('[CV] page error', e && e.message);
      el.replaceChildren(CV.ui.authCard({ sub: '', body: CV.ui.h('p', { class: 'cv-lg-note', text: 'Something went wrong. Refresh the page.' }) }));
    });
  };
  CV.pages.setup = { title: 'Set up', render: guard(renderSetup) };
  CV.pages.join = { title: 'Join your team', render: guard(renderJoin) };
})();
