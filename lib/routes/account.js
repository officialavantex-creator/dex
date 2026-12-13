// Routes: first-run setup, sign-in by e-mail, member invites, password reset, the caller's own account.
// Return true when the request was answered, else false.
//
// This file only reads the request and writes the answer; the rules live in lib/account.js. No route reads a
// workspace from the request: before sign-in it comes from the account / invite row the secret proves, after
// sign-in from ctx.key (the handler already runs route() inside runAsOrg(ctx.key.org_id)).
import * as account from '../account.js';
import { appOrigin } from '../auth.js';

const BODY_MAX = 8192;

/** The JSON body as a plain object (an array or a bare value counts as empty). */
async function bodyOf(ctx) {
  const b = await ctx.readJson(BODY_MAX);
  return b && typeof b === 'object' && !Array.isArray(b) ? b : {};
}

const whoOf = (ctx) => ({ ip: ctx.ip || '', city: ctx.city || '', ua: ctx.ua || '' });
const workspaceOut = (org) => ({ id: org.id, name: org.name, plan: org.plan || null });
const signedIn = (r) => ({ account: { name: r.account.name, email: r.account.email_lc, role: r.key.role }, workspace: workspaceOut(r.org) });

/** Before authentication. No context is set here: lib/account.js opens each one itself (runAsSystem / runAsOrg). */
export async function publicRoute(ctx) {
  const path = ctx?.path;
  if (typeof path !== 'string' || !path.startsWith('/api/auth/')) return false;
  if (ctx.method === 'GET' && path === '/api/auth/config') return ctx.send(200, await account.authConfig());
  if (ctx.method !== 'POST') return false;
  const who = whoOf(ctx);

  // First-run setup of a fresh install: 404 once the database has a workspace (lib/account.js setup).
  if (path === '/api/auth/setup') {
    const r = await account.setup(who, await bodyOf(ctx));
    ctx.setCookie(r.cookie);
    return ctx.send(201, { ok: true, recoveryCode: r.recoveryCode, ...signedIn(r) });
  }
  if (path === '/api/auth/login') {
    const r = await account.login(who, await bodyOf(ctx));
    ctx.setCookie(r.cookie);
    return ctx.send(200, { ok: true, ...signedIn(r) });
  }
  if (path === '/api/auth/join-info') return ctx.send(200, await account.linkInfo(who, await bodyOf(ctx)));
  if (path === '/api/auth/join') {
    const r = await account.join(who, await bodyOf(ctx));
    ctx.setCookie(r.cookie);
    return ctx.send(201, { ok: true, recoveryCode: r.recoveryCode, ...signedIn(r) });
  }
  if (path === '/api/auth/reset') {
    const r = await account.resetWithCode(who, await bodyOf(ctx));
    return ctx.send(200, { ok: true, recoveryCode: r.recoveryCode });
  }
  if (path === '/api/auth/reset-token') {
    const r = await account.resetWithToken(who, await bodyOf(ctx));
    return ctx.send(200, { ok: true, recoveryCode: r.recoveryCode });
  }
  return false;
}

/** After authentication, inside the workspace context (runAsOrg(ctx.key.org_id)). */
export async function route(ctx) {
  const parts = ctx?.parts;
  if (!Array.isArray(parts) || !ctx.key) return false;
  const [a, b, c] = parts;
  const n = parts.length;
  const m = ctx.method;

  if (a === 'account') {
    if (m === 'GET' && n === 1) return ctx.send(200, await account.profile(ctx.key, ctx.org));
    if (m === 'POST' && n === 2 && b === 'password') {
      const r = await account.changePassword(ctx.key, ctx.org, whoOf(ctx), await bodyOf(ctx));
      await ctx.log('password_changed', 'recovery code replaced, other sessions and reset links ended');
      return ctx.send(200, { ok: true, recoveryCode: r.recoveryCode });
    }
    if (m === 'POST' && n === 2 && b === 'recovery') {
      const r = await account.rotateRecovery(ctx.key, whoOf(ctx), await bodyOf(ctx));
      await ctx.log('recovery_rotated');
      return ctx.send(200, { ok: true, recoveryCode: r.recoveryCode });
    }
    return false;
  }

  if (a === 'invites') {
    if (m === 'GET' && n === 1) return ctx.send(200, await account.listInvites(ctx.key));
    if (m === 'POST' && n === 1) {
      const r = await account.createMemberInvite(ctx.key, await bodyOf(ctx));
      await ctx.log('invite_created', `${r.invite.role}${r.team ? ` · ${r.team.name}` : ''} · ${r.days}d`, { team_id: r.team?.id || null });
      return ctx.send(201, { ok: true, token: r.token, link: account.linkFor(appOrigin(ctx.req), 'member', r.token), invite: r.invite });
    }
    if (m === 'DELETE' && n === 2) {
      const gone = await account.deleteInvite(ctx.key, b);
      await ctx.log('invite_deleted', gone.kind === 'reset' ? 'reset link' : String(gone.role || ''));
      return ctx.send(200, { ok: true });
    }
    return false;
  }

  if (a === 'accounts') {
    if (m === 'GET' && n === 1) return ctx.send(200, await account.listAccounts(ctx.key));
    if (m === 'POST' && n === 3 && c === 'make-owner') {
      const r = await account.transferOwnership(ctx.key, whoOf(ctx), b, await bodyOf(ctx));
      return ctx.send(200, { ok: true, owner: r.owner });
    }
    if (m === 'POST' && n === 3 && c === 'reset-link') {
      const r = await account.createResetLink(ctx.key, b);
      await ctx.log('reset_link_created', r.target.name);
      return ctx.send(201, { ok: true, token: r.token, link: account.linkFor(appOrigin(ctx.req), 'reset', r.token), expiresAt: r.expiresAt });
    }
    return false;
  }

  if (a === 'onboarding' && m === 'GET' && n === 1) return ctx.send(200, await account.onboarding(ctx.key));
  return false;
}
