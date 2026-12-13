// YouTube channel scraping (normalizeYouTubeUrl, fetchHtml,
// resolveYouTube, viewsToNumber, recentVideos). No API key, no yt-dlp (must run on Vercel).
// Rule: always ?hl=en&gl=US, and the sub count comes from the channel header
// ("content":"N subscribers") — "subscriberCountText" simpleText belongs to *featured* channels.

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';
const TIMEOUT_MS = 15000;

const pick = (html, re) => {
  const m = re.exec(html);
  return m ? m[1] : null;
};

export const decodeEntities = (s) =>
  !s
    ? s
    : s
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/\\u0026/g, '&')
        .replace(/\\"/g, '"');

export function normalizeYouTubeUrl(raw) {
  let u = String(raw || '').trim();
  if (!u) return null;
  if (!/^https?:\/\//i.test(u)) u = u.startsWith('@') ? `https://www.youtube.com/${u}` : `https://${u}`;
  try {
    const url = new URL(u);
    if (!/(^|\.)youtube\.com$/.test(url.hostname) && url.hostname !== 'youtu.be') return null;
    return url;
  } catch {
    return null;
  }
}

export class ChannelGone extends Error {}

// What YouTube shows (HTTP 200) for a terminated / deleted channel instead of a channel page.
const GONE_TEXT = /This account has been terminated|This channel does not exist|This channel was removed because/i;
export const pageSaysGone = (html) => GONE_TEXT.test(String(html || ''));

/** True when a refresh error means the channel itself is gone (404, ChannelGone, termination page). */
export function isGoneError(e) {
  return e instanceof ChannelGone || e?.status === 404 || GONE_TEXT.test(String(e?.message || ''));
}

const isChannelId = (u) => /\/channel\/UC[\w-]{20,}/.test(String(u));

export async function fetchHtml(url) {
  // Without hl/gl YouTube serves the caller's locale, which breaks every "N subscribers" match.
  const u = new URL(url);
  u.searchParams.set('hl', 'en');
  u.searchParams.set('gl', 'US');
  const r = await fetch(u, {
    headers: { 'User-Agent': UA, 'Accept-Language': 'en-US,en;q=0.9' },
    redirect: 'follow',
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (r.status === 404) {
    if (isChannelId(u)) throw new ChannelGone('YouTube no longer has this channel.');
    const e = new Error('YouTube returned 404 for that link — check the handle.');
    e.status = 404; // refresh treats a 404 on a saved channel link as "gone" (ban detection, handler.js)
    throw e;
  }
  if (!r.ok) {
    const e = new Error(`YouTube returned ${r.status}`);
    e.status = r.status; // 2026-12-09: a refresh batch stops after three 429s in a row
    throw e;
  }
  return r.text();
}

/** "1.2K views" -> 1200, "147,303,219,007" -> 147303219007. */
export function viewsToNumber(text) {
  const m = /([\d.,]+)\s*([KMB])?/i.exec(text || '');
  if (!m) return 0;
  const n = parseFloat(m[1].replace(/,/g, '')) || 0;
  return Math.round(n * ({ k: 1e3, m: 1e6, b: 1e9 }[(m[2] || '').toLowerCase()] || 1));
}

const UNIT_MS = {
  second: 1e3,
  minute: 60e3,
  hour: 3600e3,
  day: 86400e3,
  week: 7 * 86400e3,
  month: 30 * 86400e3,
  year: 365 * 86400e3,
};

/** "3 days ago" / "3d ago" / "Streamed 2 weeks ago" -> approximate ISO date. */
export function agoToDate(text, now = Date.now()) {
  const s = String(text || '').toLowerCase();
  let m = /(\d+)\s*(second|minute|hour|day|week|month|year)s?\s+ago/.exec(s);
  if (!m) {
    const short = /(\d+)\s*(s|min|m|h|d|w|mo|y)\s+ago/.exec(s);
    if (short) {
      const map = { s: 'second', min: 'minute', m: 'minute', h: 'hour', d: 'day', w: 'week', mo: 'month', y: 'year' };
      m = [short[0], short[1], map[short[2]]];
    }
  }
  if (!m) return null;
  return new Date(now - Number(m[1]) * UNIT_MS[m[2]]).toISOString();
}

/** Base channel URL (strip /about, /videos, /featured …, and query). */
function channelBase(url) {
  const u = new URL(url);
  const parts = u.pathname.split('/').filter(Boolean);
  let keep = 1;
  if (parts[0] && ['channel', 'c', 'user'].includes(parts[0])) keep = 2;
  return `https://www.youtube.com/${parts.slice(0, keep).join('/')}`;
}

/** Refresh by the permanent channel id when we have it: a saved @handle link dies when the owner renames
 *  the handle, and that 404 used to end in a wrong auto-ban (2026-12-09). */
export const scrapeUrl = (row) => (row?.yt_id ? `https://www.youtube.com/channel/${row.yt_id}` : row?.url);

/* ---------- RSS feed: exact publish times of the newest ~15 uploads (2026-12-09) ----------
 * The page only says "2 weeks ago"; a date rebuilt from that is up to a month off and slides every day. */

/** Feed XML -> [{id, title, published, views, short}] (newest first), or null when it is not a feed. */
export function parseFeed(xml) {
  const txt = String(xml || '');
  if (!/<feed[\s>]/.test(txt)) return null;
  const out = [];
  for (const b of txt.split('<entry>').slice(1)) {
    const id = pick(b, /<yt:videoId>([\w-]{11})<\/yt:videoId>/);
    const t = Date.parse(pick(b, /<published>([^<]+)<\/published>/) || '');
    if (!id || !Number.isFinite(t)) continue;
    const views = pick(b, /<media:statistics views="(\d+)"/);
    out.push({
      id,
      title: decodeEntities(pick(b, /<title>([^<]*)<\/title>/) || ''),
      published: new Date(t).toISOString(),
      views: views == null ? null : Number(views),
      short: /<link[^>]+href="[^"]*\/shorts\//.test(b),
    });
  }
  return out.sort((a, b) => (a.published < b.published ? 1 : -1));
}

/** Newest uploads from the public feed, or null on any failure (it throws stray 404/500s for live channels,
 *  so a failure here must never count as "channel gone"). */
export async function feed(yt_id) {
  if (!/^UC[\w-]{20,}$/.test(String(yt_id || ''))) return null;
  try {
    const r = await fetch(`https://www.youtube.com/feeds/videos.xml?channel_id=${yt_id}`, {
      headers: { 'User-Agent': UA },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    return r.ok ? parseFeed(await r.text()) : null;
  } catch {
    return null;
  }
}

/** Put the feed's exact publish time on the scraped videos it knows (views / length stay from the scrape). */
export function exactDates(list, feedList) {
  if (!list || !feedList || !feedList.length) return list;
  const at = new Map(feedList.map((e) => [e.id, e.published]));
  return list.map((v) => (at.has(v.id) ? { ...v, published: at.get(v.id), exact: true } : v));
}

/** Carry stored publish dates over a fresh scan: an exact (feed) date is never replaced by a guess, and of two
 *  guesses the EARLIER wins (each is only "published no later than this", so the earlier one is tighter). */
export function keepDates(fresh, old) {
  const prev = new Map((old || []).filter((v) => v && v.id && v.published).map((v) => [v.id, v]));
  return (fresh || []).map((v) => {
    const o = prev.get(v.id);
    if (!o || v.exact) return v;
    if (o.exact) return { ...v, published: o.published, exact: true };
    return !v.published || Date.parse(o.published) < Date.parse(v.published) ? { ...v, published: o.published } : v;
  });
}

/** Newest uploads from the /videos tab (served newest first). null = the page could not be read
 *  (so the caller keeps what it has); [] = it loaded and has no video cards. */
export async function recent(channelUrl, limit = 6) {
  if (!channelUrl) return [];
  try {
    const html = await fetchHtml(`${channelBase(channelUrl)}/videos`);
    const out = [];
    const seen = new Set();
    for (const block of html.split('"lockupViewModel":').slice(1)) {
      const id = pick(block, /\/vi\/([\w-]{11})\//);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const viewsText =
        pick(block, /"text":\{"content":"([^"]+)"\},"accessibilityLabel":"[^"]*views?"/) ||
        pick(block, /"content":"([\d.,]+[KMB]? views?)"/) ||
        '';
      const ago =
        pick(block, /"accessibilityLabel":"([^"]{1,40} ago)"/) || pick(block, /"content":"([^"]{2,30} ago)"/) || '';
      out.push({
        id,
        title: decodeEntities(pick(block, /"title":\{"content":"((?:[^"\\]|\\.)+)"/)) || '',
        thumb: `https://i.ytimg.com/vi/${id}/mqdefault.jpg`,
        views: viewsToNumber(viewsText),
        published: agoToDate(ago),
      });
      if (out.length >= limit) break;
    }
    return out;
  } catch {
    return null; // 2026-12-09: was [], which wiped the stored list + last upload on any timeout / 429
  }
}

async function oembedChannel(videoUrl) {
  try {
    const r = await fetch(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(videoUrl)}`, {
      headers: { 'User-Agent': UA },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!r.ok) return null;
    const o = await r.json();
    return o.author_url || null;
  } catch {
    return null;
  }
}

/**
 * resolve(url) -> {yt_id, handle, title, avatar, banner, subs, views, videos, url, recent}
 * Uses the /about page: it carries the channel header (subs, video count), og tags and the
 * about view model (exact total views + channelId).
 */
export async function resolve(rawUrl, { recentLimit = 6 } = {}) {
  const url = normalizeYouTubeUrl(rawUrl);
  if (!url) throw new Error('Give a valid YouTube channel link.');

  let channelUrl = url.toString();
  const isVideo = url.hostname === 'youtu.be' || url.pathname === '/watch' || url.pathname.startsWith('/shorts/');
  if (isVideo) {
    const author = await oembedChannel(channelUrl);
    if (!author) throw new Error('Could not find the channel for that video link.');
    channelUrl = author;
  }

  const base = channelBase(channelUrl);
  let html;
  try {
    html = await fetchHtml(`${base}/about`);
  } catch (e) {
    if (e instanceof ChannelGone) throw e;
    // /c/Name and /user/Name are legacy forms; retry the modern @handle before giving up.
    const last = base.split('/').pop();
    if (last && !last.startsWith('@') && !last.startsWith('UC')) html = await fetchHtml(`https://www.youtube.com/@${last}/about`);
    else throw e;
  }

  const title = decodeEntities(pick(html, /<meta property="og:title" content="([^"]+)"/));
  if (!title) {
    if (pageSaysGone(html)) throw new ChannelGone('YouTube says this channel is gone or terminated.');
    throw new Error('Could not read channel info from that link.');
  }
  const yt_id =
    pick(html, /"externalId":"(UC[\w-]{22})"/) ||
    pick(html, /itemprop="identifier" content="(UC[\w-]{22})"/) ||
    pick(html, /"channelId":"(UC[\w-]{22})"/);
  const canonical = pick(html, /<link rel="canonical" href="([^"]+)"/);
  const handle =
    pick(html, /"canonicalBaseUrl":"\/(@[^"]+)"/) ||
    pick(html, /"canonicalChannelUrl":"https?:\/\/www\.youtube\.com\/(@[^"]+)"/) ||
    (/\/(@[\w.-]+)/.exec(url.pathname)?.[1] ?? null);

  const anchored = handle
    ? new RegExp(`${handle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[^"]*?([\\d.,]+[KMB]?)[^"\\d]{0,4}subscribers`)
    : null;
  const subsText =
    pick(html, /"content":"([\d.,]+[KMB]?) subscribers?"/) ||
    (anchored && pick(html, anchored)) ||
    pick(html, /"aboutChannelViewModel":\{[^]*?"subscriberCountText":"([\d.,]+[KMB]?) subscribers?"/) ||
    null;
  const viewsText = pick(html, /"viewCountText":"([\d,]+) views?"/);
  const videosText =
    pick(html, /"videoCountText":"([\d,]+) videos?"/) || pick(html, /"content":"([\d.,]+[KMB]?) videos?"/);

  // A channel with 0 subscribers / 0 views shows no count at all on YouTube (only "N videos" / "No views").
  // When the header itself parsed (title + video count), a missing count therefore means 0, not "unknown".
  // 2026-12-09: a channel with nothing public shows neither count nor "No videos", only this line. Use the
  // explicit marker (not the about block, which every channel has) so a renamed count field never writes zeros.
  const emptyChannel = /This channel doesn(?:'|’|\\u0027|\\u2019|&#39;)t have any content/.test(html);
  const headerOk = Boolean(videosText) || /"content":"No videos"/.test(html) || emptyChannel;
  const [scraped, rss] = await Promise.all([recent(base, recentLimit), yt_id ? feed(yt_id) : null]);
  let recentList = exactDates(scraped, rss);
  // No cards although the feed lists long videos = the /videos markup changed, not an empty channel.
  if (recentList && !recentList.length && rss && rss.some((e) => !e.short)) recentList = null;
  return {
    yt_id: yt_id || null,
    handle: handle ? decodeURIComponent(handle) : null,
    title,
    avatar: pick(html, /<meta property="og:image" content="([^"]+)"/),
    banner: decodeEntities(pick(html, /"imageBannerViewModel":\{"image":\{"sources":\[\{"url":"([^"]+)"/)),
    subs: subsText ? viewsToNumber(subsText) : headerOk ? 0 : null,
    views: viewsText ? viewsToNumber(viewsText) : headerOk ? 0 : null,
    videos: videosText ? viewsToNumber(videosText) : headerOk ? 0 : null,
    url: handle ? `https://www.youtube.com/${handle}` : canonical || base,
    about: aboutText(html), // null = not read, '' = About is empty (Channel review)
    recent: recentList,
    feed_ok: Boolean(rss),
    last_upload: rss && rss.length ? rss[0].published : null, // exact, Shorts included
  };
}

/** Channel About text from a channel page, or null when it cannot be read. */
export function aboutText(html) {
  const m = /"channelMetadataRenderer":\{"title":"(?:[^"\\]|\\.)*","description":"((?:[^"\\]|\\.)*)"/.exec(String(html || ''));
  if (!m) return null;
  try { return JSON.parse('"' + m[1] + '"'); } catch { return null; }
}

/* ---------- full upload list (Research: competitor study) ---------- */

/** "12:34" / "1:02:03" -> seconds. */
export function durToSec(text) {
  if (text == null || String(text).trim() === '') return null; // no badge (premiere / live) = unknown, not 0
  const p = String(text || '').split(':').map(Number);
  if (!p.length || p.some((n) => !Number.isFinite(n))) return null;
  return p.reduce((a, n) => a * 60 + n, 0);
}

/** Parse every video card in a /videos page or a browse-continuation response. */
export function parseVideoCards(txt, now = Date.now()) {
  const out = [];
  for (const b of String(txt || '').split('"lockupViewModel":').slice(1)) {
    const id = pick(b, /\/vi\/([\w-]{11})\//);
    if (!id) continue;
    const title = decodeEntities(pick(b, /"title":\{"content":"((?:[^"\\]|\\.)+)"/) || '').replace(/\\(["\\/])/g, '$1');
    if (!title) continue;
    const viewsText =
      pick(b, /"text":\{"content":"([^"]+)"\},"accessibilityLabel":"[^"]*views?"/) ||
      pick(b, /"content":"([\d.,]+[KMB]?) views?"/) ||
      (/"content":"No views"/.test(b) ? '0' : '');
    const ago = pick(b, /"accessibilityLabel":"([^"]{1,40} ago)"/) || pick(b, /"content":"([^"]{2,30} ago)"/) || '';
    out.push({
      id,
      title,
      views: viewsText === '' ? null : viewsToNumber(viewsText),
      published: agoToDate(ago, now),
      dur: durToSec(pick(b, /"thumbnailBadgeViewModel":\{"text":"([\d:]+)"/)),
    });
  }
  return out;
}

/**
 * Newest uploads of a channel, up to `max` (the /videos tab + "load more" continuations).
 * -> [{id, title, views, published, dur}]. Throws on a dead link so the caller can show it.
 */
export async function channelVideos(channelUrl, { max = 120 } = {}) {
  const html = await fetchHtml(`${channelBase(channelUrl)}/videos`);
  const seen = new Set();
  const out = [];
  const add = (list) => {
    for (const v of list) if (!seen.has(v.id) && out.length < max) (seen.add(v.id), out.push(v));
  };
  add(parseVideoCards(html));
  const key = pick(html, /"INNERTUBE_API_KEY":"([^"]+)"/);
  const ver = pick(html, /"INNERTUBE_CLIENT_VERSION":"([^"]+)"/);
  const nextToken = (t) => [...String(t).matchAll(/"continuationCommand":\{"token":"([^"]+)"/g)].map((m) => m[1]).sort((a, b) => b.length - a.length)[0];
  let tok = nextToken(html);
  for (let page = 0; tok && key && ver && out.length < max && page < 8; page++) {
    const r = await fetch(`https://www.youtube.com/youtubei/v1/browse?key=${encodeURIComponent(key)}&prettyPrint=false`, {
      method: 'POST',
      headers: { 'User-Agent': UA, 'Content-Type': 'application/json' },
      body: JSON.stringify({ context: { client: { clientName: 'WEB', clientVersion: ver, hl: 'en', gl: 'US' } }, continuation: tok }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!r.ok) break;
    const t = await r.text();
    const before = out.length;
    add(parseVideoCards(t));
    if (out.length === before) break;
    tok = nextToken(t);
  }
  return out;
}
