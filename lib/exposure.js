// Offboarding (v1.3): "What did they open?" — every channel / Gmail a key revealed or copied in the last N days,
// and whether its secrets were changed since. Built only from cv_activity (names + times, never values).
import { db, enc } from './db.js';
import { isAdmin, isUuid } from './auth.js';
import { HttpError, json } from './handler.js';

const DAY = 86400000;
const fail = (status, error, extra = {}) => {
  throw new HttpError(status, { error, ...extra });
};

// Real action names written by handler.js / gmails.js.
const isGmailReveal = (a) => a.startsWith('gmail_reveal_') || a === 'view_gmail_2fa';
const isGmailCopy = (a) => a.startsWith('gmail_copy_');
const isChannelReveal = (a) => a.startsWith('reveal_') || a === 'view_2fa';
const isChannelCopy = (a) => a.startsWith('copy_');
const EXPOSURE_OR =
  'or=(action.like.reveal_*,action.eq.view_2fa,action.like.copy_*,action.like.gmail_reveal_*,action.eq.view_gmail_2fa,action.like.gmail_copy_*)';
const GMAIL_TAG = /^gmail:([0-9a-fA-F-]{36})(?:\s+(\S+))?/;

/** Pure: activity rows -> { channels: Map(id -> agg), gmails: Map(id -> agg) }. */
export function aggregateExposure(rows) {
  const channels = new Map();
  const gmails = new Map();
  const bump = (map, id, init, a) => {
    const x = map.get(id) || { ...init, reveals: 0, copies: 0, last_at: null };
    if (a.reveal) x.reveals++;
    else x.copies++;
    if (!x.last_at || String(a.at) > String(x.last_at)) x.last_at = a.at;
    map.set(id, x);
  };
  for (const r of rows || []) {
    const action = String(r.action || '');
    if (isGmailReveal(action) || isGmailCopy(action)) {
      const m = GMAIL_TAG.exec(r.detail || '');
      if (m) bump(gmails, m[1], { id: m[1], hint: m[2] || null }, { reveal: isGmailReveal(action), at: r.at });
    } else if ((isChannelReveal(action) || isChannelCopy(action)) && r.channel_id) {
      bump(channels, r.channel_id, { id: r.channel_id, title: r.channel_title || '' }, { reveal: isChannelReveal(action), at: r.at });
    }
  }
  return { channels, gmails };
}

const after = (a, b) => Boolean(a && b && new Date(a).getTime() > new Date(b).getTime());
const byNeed = (a, b) => Number(a.changed_after) - Number(b.changed_after) || String(b.last_at).localeCompare(String(a.last_at));

async function selectIn(table, cols, col, ids, extra = '') {
  const out = [];
  for (let i = 0; i < ids.length; i += 100) {
    const part = ids.slice(i, i + 100);
    out.push(...(await db.select(table, `select=${cols}&${col}=in.(${part.map(enc).join(',')})${extra}`)));
  }
  return out;
}

/** GET /api/keys/:id/exposure?days=30 (admin). */
export async function routeKeyExposure(ctx, id, params) {
  if (!isAdmin(ctx.key)) fail(403, 'admin_only');
  if (!isUuid(id)) fail(404, 'not_found');
  const key = await db.one('cv_keys', `select=id,name&id=eq.${enc(id)}`);
  if (!key) fail(404, 'not_found');
  const days = Math.min(365, Math.max(1, Math.floor(Number(params?.get?.('days')) || 30)));
  const since = new Date(Date.now() - days * DAY).toISOString();
  const rows = await db.selectAll(
    'cv_activity',
    `select=action,channel_id,channel_title,detail,at&key_id=eq.${enc(id)}&at=gte.${enc(since)}&${EXPOSURE_OR}&order=at.desc`,
    20000,
  );
  const agg = aggregateExposure(rows);

  const chIds = [...agg.channels.keys()];
  const [chRows, teams] = await Promise.all([
    chIds.length ? selectIn('cv_channels', 'id,title,team_id,secrets_changed_at', 'id', chIds) : [],
    db.select('cv_teams', 'select=id,name'),
  ]);
  const teamName = new Map(teams.map((t) => [t.id, t.name]));
  const chById = new Map(chRows.map((c) => [c.id, c]));
  // Deleted channels are left out: there is no vault left to change.
  const channels = [...agg.channels.values()]
    .filter((x) => chById.has(x.id))
    .map((x) => {
      const c = chById.get(x.id);
      return {
        id: x.id,
        title: c.title || x.title,
        team_name: teamName.get(c.team_id) || null,
        reveals: x.reveals,
        copies: x.copies,
        last_at: x.last_at,
        changed_after: after(c.secrets_changed_at, x.last_at),
      };
    })
    .sort(byNeed);

  const gIds = [...agg.gmails.keys()];
  const [gRows, hist] = gIds.length
    ? await Promise.all([
        selectIn('cv_gmails', 'id,email_hint', 'id', gIds),
        selectIn('cv_gmail_history', 'gmail_id,at', 'gmail_id', gIds, `&at=gte.${enc(since)}`),
      ])
    : [[], []];
  const gById = new Map(gRows.map((g) => [g.id, g]));
  const lastChange = new Map();
  for (const h of hist) if (!lastChange.has(h.gmail_id) || String(h.at) > String(lastChange.get(h.gmail_id))) lastChange.set(h.gmail_id, h.at);
  const gmails = [...agg.gmails.values()]
    .filter((x) => gById.has(x.id))
    .map((x) => ({
      id: x.id,
      email_hint: gById.get(x.id).email_hint || x.hint,
      reveals: x.reveals,
      copies: x.copies,
      last_at: x.last_at,
      changed_after: after(lastChange.get(x.id), x.last_at),
    }))
    .sort(byNeed);

  return json(ctx.res, 200, { days, key: { id: key.id, name: key.name }, channels, gmails });
}
