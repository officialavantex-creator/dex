/* Mock routes for a workspace's own usage and lifecycle (lib/routes/ sections 1.4 and 3) and for the
   "Team invites" tab (lib/routes/: /api/invites, /api/accounts, reset links).
   Counts come from the built-in demo data. All people and addresses are made up; tokens contain DEMO.
   Switches for screenshots and checks (query, mock mode only):
     &fail=keylogin   every password-checked route answers 403 password_login_required (an access-key session)
     &fail=exports    the export answers 429 limit_reached (3 a day used up)
     &fail=invites    GET /api/invites answers 500
     &fail=firstadmin a reset link for another admin answers 403 first_admin_only
     &fail=noteligible  make-owner answers 409 not_eligible (key_expires) · &fail=ownerchanged  409 owner_changed
     &owner=other     you are not the owner (Jo Bennett is): no "Make owner", delete answers 403 owner_only
     &owner=none      the workspace has no owner (js/api.js holds these two switches)
     &empty           no pending links, only your own account
   Passwords in the dialogs: "wrong" = 403 wrong_password (make-owner: 403 bad_password), "locked" = 429
   too_many_attempts with retryAfterSec (make-owner: 429 locked), "busy" = 503 try_again, anything else passes. */
(function () {
  'use strict';
  const M = window.CV && window.CV.mock;
  if (!M || !M.on) return;

  let qs; try { qs = new URLSearchParams(location.search); } catch (e) { qs = new URLSearchParams(''); }
  const FAIL = String(qs.get('fail') || '').split(',');
  const fail = k => FAIL.indexOf(k) >= 0;
  const EMPTY = qs.has('empty');
  const DAY = 86400000;
  const at = ms => new Date(Date.now() + ms).toISOString();

  const LIMITS = { channels: 300, teams: 30, keys: 40, gmails: 3000, aiKeys: 10, nexlevAccounts: 3, ytFetchPerDay: 3000, reviewsPerDay: 10, titleChecksPerDay: 100, aiCallsPerDay: 60, assistantPerDay: 40, assistantWorkspacePerDay: 200, apiPerMin: 240 };
  const row = (used, max) => ({ used, max, left: Math.max(0, max - used) });

  M.register('GET', '/api/limits', req => {
    if (!req.isAdmin()) return M.err(403, 'forbidden');
    const d = M.data, now = new Date();
    const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));
    return {
      plan: 'pilot', day: now.toISOString().slice(0, 10), resetsAt: next.toISOString(),
      counts: {
        channels: row(d.channels.length, LIMITS.channels), teams: row(d.teams.length, LIMITS.teams), keys: row(d.keys.length, LIMITS.keys),
        gmails: row(d.gmails.length, LIMITS.gmails), aiKeys: row(1, LIMITS.aiKeys), nexlevAccounts: row(1, LIMITS.nexlevAccounts),
      },
      today: { ytFetchPerDay: row(140, LIMITS.ytFetchPerDay), reviewsPerDay: row(6, LIMITS.reviewsPerDay), titleChecksPerDay: row(9, LIMITS.titleChecksPerDay), aiCallsPerDay: row(14, LIMITS.aiCallsPerDay), assistantWorkspacePerDay: row(31, LIMITS.assistantWorkspacePerDay) },
      perMinute: { apiPerMin: LIMITS.apiPerMin, perAddress: LIMITS.apiPerMin * 2, workspace: LIMITS.apiPerMin * 5 },
      limits: Object.assign({}, LIMITS),
    };
  });

  /* ---------- lifecycle: export, retention, delete ---------- */
  const WS = { id: 'ws_demo_0001', name: 'Northlight Media', plan: 'pilot' };
  let retention = 180, exportsToday = 0;

  /** The checks every lifecycle change runs first (lib/routes/ section 3). Null = passed. */
  function gate(req) {
    if (!req.isAdmin()) return M.err(403, 'forbidden');
    if (fail('keylogin')) return M.err(403, 'password_login_required');
    const pw = req.body && req.body.password;
    if (typeof pw !== 'string' || !pw) return M.err(400, 'password_required');
    if (/busy/i.test(pw)) return M.err(503, 'try_again');
    if (/locked/i.test(pw)) return M.err(429, 'too_many_attempts', { limit: 'passwordTries', max: 5, retryAfterSec: 540 });
    if (/wrong/i.test(pw)) { M.log('password_check_failed', null, ''); return M.err(403, 'wrong_password'); }
    return null;
  }

  M.register('GET', '/api/workspace/retention', req => (req.isAdmin() ? { days: retention, default: 180, min: 30, max: 730 } : M.err(403, 'forbidden')));

  M.register('PUT', '/api/workspace/retention', req => {
    const no = gate(req); if (no) return no;
    const days = Number(req.body.days);
    if (!Number.isInteger(days) || days < 30 || days > 730) return M.err(400, 'bad_days');
    retention = days;
    M.log('retention_change', null, days + ' days');
    return { days: retention, default: 180, min: 30, max: 730 };
  });

  M.register('POST', '/api/workspace/export', req => {
    const no = gate(req); if (no) return no;
    // one counter of 3 a day together with the backup and the older export (js/api.js takeExport)
    const full = typeof M.takeExport === 'function' ? M.takeExport() : (fail('exports') || exportsToday++ >= 3 ? M.err(429, 'limit_reached', { limit: 'exports', max: 3, retryAfterSec: 3600 }) : null);
    if (full) return full;
    M.log('workspace_export', null, '');
    const d = M.data;
    return {
      app: 'demo', kind: 'workspace-export', version: 1, exported_at: at(0),
      warning: 'This file holds passwords, 2FA secrets and backup codes in plain text. Keep it somewhere safe.',
      workspace: Object.assign({ created_at: at(-210 * DAY) }, WS),
      counts: { cv_channels: d.channels.length, cv_teams: d.teams.length, cv_gmails: d.gmails.length },
      tables: {
        cv_teams: d.teams.map(t => ({ id: t.id, name: t.name })),
        cv_channels: d.channels.slice(0, 3).map(c => ({ id: c.id, title: c.title, secrets: { gmail: 'demo-login@example.com', password: 'DEMO-not-a-real-password' } })),
      },
    };
  });

  M.register('POST', '/api/workspace/delete', req => {
    const no = gate(req); if (no) return no;
    if (String(req.body.confirmName || '') !== WS.name) return M.err(400, 'name_mismatch');
    if (M.state.ownerKeyId && !M.isOwner()) return M.err(403, 'owner_only');       // even with the right password
    M.log('workspace_delete', null, '');
    M.signOut();
    return { ok: true, status: 'deleted', deleted_at: at(0), purge_at: at(7 * DAY), restore: 'installer_only' };
  });

  /* ---------- team invites, people, reset links ---------- */
  const PERMS = ['reveal', 'copy2fa', 'add', 'edit', 'delete'];
  const B62 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let seq = 100;
  const uid = p => p + '_demo_' + (++seq);
  /** A made-up token: prefix + DEMO + filler, 43 characters after the prefix. Never a real one. */
  const token = prefix => { let s = 'DEMO'; while (s.length < 43) s += B62[Math.floor(Math.random() * B62.length)]; return prefix + s; };
  const teamOf = id => (M.data.teams || []).find(t => t.id === id) || null;
  const noPerms = () => ({ reveal: false, copy2fa: false, add: false, edit: false, delete: false });

  let invites = EMPTY ? [] : [
    { id: 'inv_demo_01', role: 'team', teamId: 't_falcon', teamName: 'Falcon', perms: { reveal: true, copy2fa: true, add: false, edit: false, delete: false }, email: 'riley@example.com', note: 'New editor', createdBy: 'Alex Morgan', createdAt: at(-2 * DAY), expiresAt: at(5 * DAY) },
    { id: 'inv_demo_02', role: 'team', teamId: 't_orion', teamName: 'Orion', perms: { reveal: true, copy2fa: true, add: true, edit: true, delete: false }, email: null, note: '', createdBy: 'Alex Morgan', createdAt: at(-6 * DAY), expiresAt: at(0.6 * DAY) },
    { id: 'inv_demo_03', role: 'admin', teamId: null, teamName: null, perms: noPerms(), email: null, note: 'Second admin', createdBy: 'Alex Morgan', createdAt: at(-1 * DAY), expiresAt: at(13 * DAY) },
  ];
  let resets = EMPTY ? [] : [
    { id: 'rst_demo_01', keyId: 'k_falcon_zoe', name: 'Zoe Hart', email: 'zoe@example.com', createdBy: 'Alex Morgan', createdAt: at(-0.2 * DAY), expiresAt: at(0.8 * DAY) },
  ];
  const ALL_ACCOUNTS = [
    { keyId: 'k_admin_alex', name: 'Alex Morgan', email: 'alex@example.com', role: 'admin', teamId: null, teamName: null, status: 'active', isYou: true, firstAdmin: true, canReset: false, createdAt: at(-210 * DAY), lastLoginAt: at(-0.01 * DAY) },
    { keyId: 'k_admin_jo', name: 'Jo Bennett', email: 'jo@example.com', role: 'admin', teamId: null, teamName: null, status: 'active', isYou: false, firstAdmin: false, canReset: true, createdAt: at(-120 * DAY), lastLoginAt: at(-3 * DAY) },
    { keyId: 'k_falcon_sam', name: 'Sam Carter', email: 'sam@example.com', role: 'team', teamId: 't_falcon', teamName: 'Falcon', status: 'active', isYou: false, firstAdmin: false, canReset: true, createdAt: at(-90 * DAY), lastLoginAt: at(-0.3 * DAY) },
    { keyId: 'k_falcon_zoe', name: 'Zoe Hart', email: 'zoe@example.com', role: 'team', teamId: 't_falcon', teamName: 'Falcon', status: 'active', isYou: false, firstAdmin: false, canReset: true, createdAt: at(-60 * DAY), lastLoginAt: null },
    { keyId: 'k_orion_maya', name: 'Maya Brooks', email: 'maya@example.com', role: 'team', teamId: 't_orion', teamName: 'Orion', status: 'active', isYou: false, firstAdmin: false, canReset: true, createdAt: at(-75 * DAY), lastLoginAt: at(-9 * DAY) },
    { keyId: 'k_lyra_felix', name: 'Felix Grant', email: 'felix@example.com', role: 'team', teamId: 't_lyra', teamName: 'Lyra', status: 'revoked', isYou: false, firstAdmin: false, canReset: false, createdAt: at(-150 * DAY), lastLoginAt: at(-44 * DAY) },
  ];
  const accounts = EMPTY ? ALL_ACCOUNTS.slice(0, 1) : ALL_ACCOUNTS;
  /* The owner is a stored fact (js/api.js state.ownerKeyId: the built-in key ids k_admin / k_admin2 are Alex / Jo here). */
  const ownerAcct = () => ({ k_admin: 'k_admin_alex', k_admin2: 'k_admin_jo' }[M.state.ownerKeyId] || null);
  const listAccounts = () => {
    const owner = ownerAcct(), mine = M.isOwner();
    return accounts.map(a => Object.assign({}, a, {
      firstAdmin: a.keyId === owner, owner: a.keyId === owner,
      canMakeOwner: mine && !a.isYou && a.role === 'admin' && a.status === 'active',
      canReset: a.canReset && a.keyId !== owner && (a.role !== 'admin' || mine),
    }));
  };
  const ADMIN = () => M.err(403, 'admin_only');

  M.register('GET', '/api/invites', req => {
    if (!req.isAdmin()) return ADMIN();
    if (fail('invites')) return M.err(500, 'server_error');
    return { invites: M.clone(invites), resets: M.clone(resets) };
  });

  M.register('POST', '/api/invites', req => {
    if (!req.isAdmin()) return ADMIN();
    const b = req.body || {};
    if (b.role !== 'team' && b.role !== 'admin') return M.err(400, 'invalid_role', { field: 'role' });
    const days = b.days == null ? 7 : Number(b.days);
    if (!Number.isInteger(days) || days < 1 || days > 30) return M.err(400, 'invalid_days', { field: 'days', min: 1, max: 30 });
    const email = b.email ? String(b.email).trim().toLowerCase() : null;
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return M.err(400, 'invalid_email', { field: 'email' });
    const note = String(b.note || '').slice(0, 200);
    // Made-up rules so the refusals can be seen: a note with "grant" = cannot_grant, with "full" = too_many_invites.
    if (/\bgrant\b/i.test(note)) return M.err(403, 'cannot_grant', { field: b.role === 'admin' ? 'role' : 'delete' });
    if (/\bfull\b/i.test(note) || invites.length + resets.length >= 100) return M.err(409, 'too_many_invites', { max: 100 });
    let team = null; const perms = noPerms();
    if (b.role === 'team') {
      team = teamOf(b.teamId);
      if (!team) return M.err(400, 'team_required', { field: 'teamId' });
      PERMS.forEach(p => { perms[p] = !!(b.perms && b.perms[p] === true); });
    }
    const inv = { id: uid('inv'), role: b.role, teamId: team ? team.id : null, teamName: team ? team.name : null, perms, email, note, createdBy: 'Alex Morgan', createdAt: at(0), expiresAt: at(days * DAY) };
    invites.unshift(inv);
    M.log('invite_created', null, b.role + (team ? ' · ' + team.name : '') + ' · ' + days + 'd');
    const t = token('cvm_');
    return [201, { ok: true, token: t, link: location.origin + '/#/join/' + t, invite: M.clone(inv) }];
  });

  M.register('DELETE', '/api/invites/:id', req => {
    if (!req.isAdmin()) return ADMIN();
    const id = req.params.id;
    const a = invites.length + resets.length;
    const wasReset = resets.some(x => x.id === id);
    invites = invites.filter(x => x.id !== id); resets = resets.filter(x => x.id !== id);
    if (invites.length + resets.length === a) return M.err(404, 'not_found');
    M.log('invite_deleted', null, wasReset ? 'reset link' : 'invite');
    return { ok: true };
  });

  M.register('GET', '/api/accounts', req => (req.isAdmin() ? { accounts: listAccounts() } : ADMIN()));

  M.register('POST', '/api/accounts/:keyId/make-owner', req => {
    if (!req.isAdmin()) return ADMIN();
    if (!M.isOwner()) return M.err(403, 'owner_only');
    const p = accounts.find(x => x.keyId === req.params.keyId);
    if (p && p.isYou) return M.err(400, 'own_account');
    const pw = req.body && req.body.password;
    if (typeof pw === 'string' && /busy/i.test(pw)) return M.err(503, 'try_again');
    if (typeof pw === 'string' && /locked/i.test(pw)) return M.err(429, 'locked', { limit: 'passwordTries', max: 5, retryAfterSec: 540 });
    if (typeof pw !== 'string' || !pw || /wrong/i.test(pw)) { M.log('password_check_failed', null, 'make-owner'); return M.err(403, 'bad_password', { field: 'current' }); }
    if (!p) return M.err(404, 'not_found');
    if (p.role !== 'admin') return M.err(409, 'not_eligible', { reason: 'not_admin' });
    if (p.status !== 'active') return M.err(409, 'not_eligible', { reason: 'not_active' });
    if (fail('noteligible')) return M.err(409, 'not_eligible', { reason: 'key_expires' });
    if (fail('ownerchanged')) return M.err(409, 'owner_changed');
    M.state.ownerKeyId = p.keyId === 'k_admin_jo' ? 'k_admin2' : p.keyId;
    resets = resets.filter(x => x.keyId !== p.keyId);
    M.log('owner_transferred', null, 'ownership handed to ' + p.name);
    return { ok: true, owner: { keyId: p.keyId, name: p.name } };
  });

  M.register('POST', '/api/accounts/:keyId/reset-link', req => {
    if (!req.isAdmin()) return ADMIN();
    const p = accounts.find(x => x.keyId === req.params.keyId);
    if (!p || p.status !== 'active') return M.err(404, 'not_found');
    if (p.isYou) return M.err(400, 'own_account');
    if (p.keyId === ownerAcct() || (p.role === 'admin' && (fail('firstadmin') || !M.isOwner()))) return M.err(403, 'first_admin_only');
    resets = resets.filter(x => x.keyId !== p.keyId);
    resets.unshift({ id: uid('rst'), keyId: p.keyId, name: p.name, email: p.email, createdBy: 'Alex Morgan', createdAt: at(0), expiresAt: at(DAY) });
    M.log('reset_link_created', null, p.name);
    const t = token('cvr_');
    return [201, { ok: true, token: t, link: location.origin + '/#/reset/' + t, expiresAt: at(DAY) }];
  });
})();
