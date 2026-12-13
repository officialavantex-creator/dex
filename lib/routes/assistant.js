// Routes: the assistant (lib/assistant.js). Any signed-in key, admin or team:
//   GET  /api/assistant                    can it be used now, and the caller's own count for today
//   POST /api/assistant/ask                { question, threadId? } -> { answer, threadId, usedToday, maxToday }
//   GET  /api/assistant/history?threadId=  the caller's OWN messages of one thread (or of the most recent one)
// Return true when the request was answered, else false.
import { status, ask, history } from '../assistant.js';

/** Before authentication: nothing here is public. */
export async function publicRoute(_ctx) {
  return false;
}

/** After authentication, inside the workspace context (runAsOrg(ctx.key.org_id)). */
export async function route(ctx) {
  const p = ctx?.parts;
  if (!Array.isArray(p) || p[0] !== 'assistant') return false;
  if (ctx.method === 'GET' && p.length === 1) return ctx.send(200, await status(ctx));
  if (ctx.method === 'POST' && p.length === 2 && p[1] === 'ask') return ctx.send(200, await ask(ctx, await ctx.readJson(8192)));
  if (ctx.method === 'GET' && p.length === 2 && p[1] === 'history') return ctx.send(200, await history(ctx, ctx.query?.get('threadId')));
  return false;
}
