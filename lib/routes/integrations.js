// Routes: each workspace's own AI keys and NexLev accounts (the Settings "Integrations" page).
// Contract: SECURITY.md section 5 ("Extension API"). Routes and JSON: lib/routes/.
//
// This module adds ONE route, the summary. Every change (add / test / remove a key, connect / disconnect NexLev)
// already has a route that lib/handler.js hands to lib/ai-keys.js and lib/nexlev.js:
//   POST /api/ai-keys {key, label?, provider?}   POST /api/ai-keys/:id/test   DELETE /api/ai-keys/:id
//   GET /api/nexlev/connect?from=settings        DELETE /api/nexlev/accounts/:id
import { listAiKeys, maxAiKeys } from '../ai-keys.js';
import { db } from '../db.js';
import { listNexlevAccounts, nexlevOrigin } from '../nexlev.js';

/** What each integration is for, and what still works without it (one sentence each; shown on the page). */
export const ABOUT = {
  gemini: {
    used_for: 'Channel reviews: Gemini watches a channel\'s videos and reads its thumbnails.',
    without_it: 'Everything else works; channel reviews (by hand and automatic) stay off until a working Gemini key is added.',
  },
  claude: {
    used_for: 'Research: Claude writes the niche brief and checks a title before you publish.',
    without_it: 'Everything else works; Research still shows its numbers and lists, only the written brief and the title check are off.',
  },
  nexlev: {
    used_for: 'Research: finding similar channels, the hooks of their hits and niche RPM; and a second opinion on whether a channel\'s ads are on.',
    without_it: 'Everything else works; competitors can still be added by hand and the ads check keeps using the watch pages.',
  },
};

async function summary(ctx) {
  const admin = ctx.isAdmin === true;
  const max = await maxAiKeys();
  const [gemini, claude, nx, used] = await Promise.all([listAiKeys('gemini', { admin }), listAiKeys('anthropic', { admin }), listNexlevAccounts({ admin }), db.count('cv_ai_keys')]);
  const working = (keys) => keys.filter((k) => k.status === 'ok').length;
  const connectUrlAvailable = Boolean(nexlevOrigin());
  return {
    canEdit: admin,
    aiKeys: { used, max }, // the cap counts Gemini and Claude keys together
    gemini: { keys: gemini, max, working: working(gemini), ...ABOUT.gemini },
    claude: { keys: claude, max, working: working(claude), ...ABOUT.claude },
    nexlev: {
      accounts: nx.accounts,
      max: nx.max,
      weekLeft: nx.weekLeft,
      connectUrlAvailable,
      connectUrl: admin && connectUrlAvailable ? '/api/nexlev/connect?from=settings' : null,
      ...ABOUT.nexlev,
    },
  };
}

/** Before authentication: nothing here (the NexLev callback is a built-in public route of lib/handler.js). */
export async function publicRoute(_ctx) {
  return false;
}

/** After authentication, inside the workspace context (runAsOrg(ctx.key.org_id)). */
export async function route(ctx) {
  if (ctx?.parts?.[0] !== 'integrations') return false;
  // GET /api/integrations -> one summary. Admin: ids, last 4 characters, masked e-mails. Team: names and status only.
  if (ctx.method === 'GET' && ctx.parts.length === 1) return ctx.send(200, await summary(ctx));
  return false;
}
