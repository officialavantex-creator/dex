/* Mock routes for accounts (lib/routes/). Loaded always; outside mock mode CV.mock.register does nothing.
   All people, addresses and names are made up. Tokens and codes in a mock answer contain DEMO.

   Switches (add to the address, next to ?mock…):
     ?mock=setup         a fresh install: GET /api/auth/config answers setup true, POST /api/auth/setup works
     &link=dead          the link of ?mock=join / reset is dead (404 invite_invalid)
     &link=admin         ?mock=join: an admin invite (no team) · &link=bound: an invite made for one address
     &ob=new | mid       GET /api/onboarding: nothing done yet / channel + team done (default: from the demo data)
     &acct=key           GET /api/account answers as an access-key session (hasAccount false)
   Typed values that make a route refuse (so every error text can be seen):
     password with "locked"   -> 429 locked (retryAfterSec: the rest of the quarter hour)
     password with "busy"     -> 503 try_again              e-mail starting "taken" on the join page -> 403 invite_invalid, like a dead link
     setup token with "bad"   -> 403 bad_setup_token        setup token with "unset" -> 503 setup_token_missing
     name "full" (join)       -> 409 limit_reached          recovery code with "wrong" (or not rc_…) -> 401 bad_reset
     new password with "expired" (reset link) -> 401 bad_reset
     current password with "wrong" (Settings > Account) -> 403 bad_password */
(function () {
  'use strict';
  const M = window.CV && window.CV.mock;
  if (!M || !M.on) return;

  const QS = new URLSearchParams(location.search);
  const sw = k => String(QS.get(k) || '').toLowerCase();
  const WORKSPACE = { id: 'ws_demo_0001', name: 'Northlight Media', plan: 'pilot' };
  const PEOPLE = {
    admin: { name: 'Alex Morgan', email: 'alex@example.com' },
    team: { name: 'Sam Carter', email: 'sam@example.com' },
  };
  const day = 86400000, MIN = 10, MAX = 200;
  const ACCT = { admin: { hasRecovery: true, changedAt: Date.now() - 40 * day, recoveryAt: Date.now() - 40 * day }, team: { hasRecovery: true, changedAt: Date.now() - 12 * day, recoveryAt: null } };
  let fresh = false;   // true after a mock setup: the onboarding card starts from zero

  const rnd = n => { let s = ''; const a = 'abcdefghjkmnpqrstuvwxyz23456789'; for (let i = 0; i < n; i++) s += a[Math.floor(Math.random() * a.length)]; return s; };
  const newCode = () => 'rc_DEMO' + rnd(8) + 'DEMO' + rnd(8);
  const norm = s => String(s || '').trim().replace(/\s+/g, ' ').toLowerCase();
  /** Windows are fixed quarter hours: the wait is what is left of this one (never a fixed 15 minutes). */
  const locked = () => M.err(429, 'locked', { retryAfterSec: Math.max(30, 900 - Math.floor(Date.now() / 1000) % 900) });
  const BUSY = () => M.err(503, 'try_again');
  const busy = (...v) => v.some(x => /busy/i.test(String(x || '')));

  /** The password rules of the server, in its order. -> an error answer, or null. */
  function weak(pw, o) {
    pw = String(pw || '');
    const bad = reason => M.err(400, 'weak_password', { field: 'password', reason, min: MIN, max: MAX });
    if (pw.length < MIN) return bad('too_short');
    if (pw.length > MAX) return bad('too_long');
    if (o.email && norm(pw) === norm(o.email)) return bad('same_as_email');
    if (o.name && norm(pw) === norm(o.name)) return bad('same_as_name');
    if (o.workspace && norm(pw) === norm(o.workspace)) return bad('same_as_workspace');
    return null;
  }
  const emailOk = e => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) && e.length <= 190;

  /* ---------- public routes ---------- */

  M.register('GET', '/api/auth/config', () => ({ signupMode: 'closed', setup: M.state.setup === true, brand: (window.BRAND && window.BRAND.name) || '', passwordMin: MIN, passwordMax: MAX }), { public: true });

  // Any address and password sign in. "wrong" in the password = 401, "locked" = 429, "suspended" = 403;
  // an address with "team" signs in the team member.
  M.register('POST', '/api/auth/login', req => {
    const email = String(req.body.email || '').trim().toLowerCase(), pw = String(req.body.password || '');
    if (/locked/i.test(pw)) return locked();
    if (busy(pw)) return BUSY();
    if (!email || !pw || /wrong/i.test(pw)) return M.err(401, 'bad_login');
    if (/suspended/i.test(pw)) return M.err(403, 'workspace_suspended');
    const who = /team/.test(email) ? 'team' : 'admin';
    const k = M.signIn(who);
    M.log('login', null, 'e-mail');
    return { ok: true, account: { name: PEOPLE[who].name, email: PEOPLE[who].email, role: k.role }, workspace: Object.assign({}, WORKSPACE) };
  }, { public: true });

  M.register('POST', '/api/auth/join-info', req => {
    const t = String(req.body.token || '');
    if (sw('link') === 'dead' || !/DEMO/.test(t)) return M.err(404, 'invite_invalid');
    const expiresAt = new Date(Date.now() + 5 * day).toISOString();
    if (/^cvr_/.test(t)) return { ok: true, kind: 'reset', expiresAt: new Date(Date.now() + day).toISOString() };
    const admin = sw('link') === 'admin';
    return { ok: true, kind: 'member', workspace: WORKSPACE.name, role: admin ? 'admin' : 'team', team: admin ? null : 'Falcon', email: sw('link') === 'bound' ? 'riley@example.com' : null, expiresAt };
  }, { public: true });

  // First-run setup: works once per page load (then 404, like a server whose database has its workspace).
  M.register('POST', '/api/auth/setup', req => {
    const b = req.body, token = String(b.token || ''), ws = String(b.workspace || '').trim(), name = String(b.name || '').trim(), email = String(b.email || '').trim().toLowerCase(), pw = String(b.password || '');
    if (/locked/i.test(pw)) return locked();
    if (busy(pw)) return BUSY();
    if (!M.state.setup) return M.err(404, 'not_found');
    if (/unset/i.test(token)) return M.err(503, 'setup_token_missing');
    if (!token || /bad|wrong/i.test(token)) return M.err(403, 'bad_setup_token', { field: 'token' });
    if (ws.length < 2 || ws.length > 60) return M.err(400, 'workspace_required', { field: 'workspace' });
    if (!name || name.length > 60) return M.err(400, 'name_required', { field: 'name' });
    if (!emailOk(email)) return M.err(400, 'invalid_email', { field: 'email' });
    const w = weak(pw, { email, name, workspace: ws });
    if (w) return w;
    PEOPLE.admin = { name, email }; WORKSPACE.name = ws; fresh = true;
    ACCT.admin = { hasRecovery: true, changedAt: Date.now() };
    M.state.setup = false;
    M.signIn('admin');
    M.log('setup', null, ws);
    return [201, { ok: true, recoveryCode: newCode(), account: { name, email, role: 'admin' }, workspace: Object.assign({}, WORKSPACE) }];
  }, { public: true });

  M.register('POST', '/api/auth/join', req => {
    const b = req.body, t = String(b.token || ''), name = String(b.name || '').trim(), email = String(b.email || '').trim().toLowerCase(), pw = String(b.password || '');
    if (/locked/i.test(pw)) return locked();
    if (busy(pw)) return BUSY();
    if (!/^cvm_.*DEMO/.test(t) || sw('link') === 'dead') return M.err(403, 'invite_invalid');
    if (!name || name.length > 60) return M.err(400, 'name_required', { field: 'name' });
    if (!emailOk(email)) return M.err(400, 'invalid_email', { field: 'email' });
    const w = weak(pw, { email, name, workspace: WORKSPACE.name });
    if (w) return w;
    if (norm(name) === 'full') return M.err(409, 'limit_reached', { limit: 'keys', max: 40 });
    // No email_taken on this route: an address that already has an account is answered exactly like a dead link.
    if (/^taken/.test(email)) return M.err(403, 'invite_invalid');
    const who = sw('link') === 'admin' ? 'admin' : 'team';
    PEOPLE[who] = { name, email };
    ACCT[who] = { hasRecovery: true, changedAt: Date.now() };
    M.signIn(who);
    M.log('invite_used', null, who === 'admin' ? 'joined as admin' : 'joined as team · Falcon');
    return [201, { ok: true, recoveryCode: newCode(), account: { name, email, role: who }, workspace: Object.assign({}, WORKSPACE) }];
  }, { public: true });

  M.register('POST', '/api/auth/reset', req => {
    const b = req.body, email = String(b.email || '').trim().toLowerCase(), code = String(b.recoveryCode || ''), pw = String(b.newPassword || '');
    if (/locked/i.test(code) || /locked/i.test(pw)) return locked();
    if (busy(code, pw)) return BUSY();
    if (pw.length < MIN) return M.err(400, 'weak_password', { field: 'password', reason: 'too_short', min: MIN, max: MAX });
    if (pw.length > MAX) return M.err(400, 'weak_password', { field: 'password', reason: 'too_long', min: MIN, max: MAX });
    if (!emailOk(email) || !/^rc_/.test(code) || /wrong/i.test(code)) return M.err(401, 'bad_reset');
    const w = weak(pw, { email });
    if (w) return w;
    return { ok: true, recoveryCode: newCode() };
  }, { public: true });

  M.register('POST', '/api/auth/reset-token', req => {
    const t = String(req.body.token || ''), pw = String(req.body.newPassword || '');
    if (/locked/i.test(pw)) return locked();
    if (busy(pw)) return BUSY();
    const w = weak(pw, {});
    if (w) return w;
    if (!/^cvr_.*DEMO/.test(t) || sw('link') === 'dead' || /expired/i.test(pw)) return M.err(401, 'bad_reset');
    return { ok: true, recoveryCode: newCode() };
  }, { public: true });

  /* ---------- signed-in routes ---------- */

  const keySession = () => sw('acct') === 'key';

  M.register('GET', '/api/account', req => {
    const k = req.me(), p = PEOPLE[req.state.who] || PEOPLE.admin, a = ACCT[req.state.who] || ACCT.admin;
    const base = { role: k.role, teamId: k.team_id || null, workspace: Object.assign({}, WORKSPACE) };
    if (keySession()) return Object.assign(base, { hasAccount: false, name: k.name, email: null, hasRecovery: false, passwordChangedAt: null, recoveryChangedAt: null, isOwner: false });
    return Object.assign(base, {
      hasAccount: true, name: p.name, email: p.email,
      hasRecovery: a.hasRecovery, passwordChangedAt: new Date(a.changedAt).toISOString(),
      recoveryChangedAt: a.recoveryAt ? new Date(a.recoveryAt).toISOString() : null,
      isOwner: typeof M.isOwner === 'function' ? M.isOwner() : k.role === 'admin',     // &owner=other | none (js/api.js)
    });
  });

  M.register('POST', '/api/account/password', req => {
    if (keySession()) return M.err(409, 'no_account');
    const cur = String(req.body.current || ''), next = String(req.body.next || '');
    const p = PEOPLE[req.state.who] || PEOPLE.admin;
    if (/locked/i.test(cur)) return M.err(429, 'locked', { limit: 'passwordTries', max: 5, retryAfterSec: 540 });
    if (busy(cur)) return BUSY();
    if (!cur || /wrong/i.test(cur)) return M.err(403, 'bad_password', { field: 'current' });
    const w = weak(next, { email: p.email, name: p.name, workspace: WORKSPACE.name });
    if (w) return w;
    if (next === cur) return M.err(400, 'weak_password', { field: 'password', reason: 'same_as_current', min: MIN, max: MAX });
    const acc = ACCT[req.state.who] || ACCT.admin;
    acc.changedAt = Date.now(); acc.recoveryAt = Date.now(); acc.hasRecovery = true;
    M.log('password_changed', null, 'recovery code replaced, other sessions and reset links ended');
    return { ok: true, recoveryCode: newCode() };
  });

  M.register('POST', '/api/account/recovery', req => {
    if (keySession()) return M.err(409, 'no_account');
    const pw = String(req.body.password || '');
    if (/locked/i.test(pw)) return M.err(429, 'locked', { limit: 'passwordTries', max: 5, retryAfterSec: 540 });
    if (busy(pw)) return BUSY();
    if (!pw || /wrong/i.test(pw)) return M.err(403, 'bad_password', { field: 'password' });
    (ACCT[req.state.who] || ACCT.admin).hasRecovery = true;
    (ACCT[req.state.who] || ACCT.admin).recoveryAt = Date.now();
    M.log('recovery_rotated', null, '');
    return { ok: true, recoveryCode: newCode() };
  });

  M.register('GET', '/api/onboarding', req => {
    if (!req.isAdmin()) return M.err(403, 'admin_only');
    const d = M.data, mode = fresh ? 'new' : sw('ob');
    const steps = mode === 'new' ? { channel: false, team: false, invite: false, gemini: false, nexlev: false }
      : mode === 'mid' ? { channel: true, team: true, invite: false, gemini: false, nexlev: false }
        : { channel: d.channels.length > 0, team: d.teams.length > 0, invite: d.keys.length > 1, gemini: true, nexlev: false };
    return { steps, done: Object.keys(steps).every(k => steps[k]) };
  });

  // The invite and people routes of Settings > Team invites (GET/POST/DELETE /api/invites, GET /api/accounts,
  // POST /api/accounts/:keyId/reset-link) are mocked in js/mock/workspace.js, next to that tab.
})();
