// Channel Review: the three Gemini calls (spec section 2). Raw fetch, JSON mode, no SDK.
// One retry on network / timeout / unreadable JSON. HTTP 429 throws code 'quota' at once (no 40 s wait: serverless),
// 402 (prepaid credits used up) code 'billing', other HTTP errors code 'http' (no retry, like the Python).
// The key goes in the x-goog-api-key header (not the URL, so it never lands in a log) and is never echoed.
import { factsParts, channelParts, thumbsParts } from './review-rubric.js';

const BASE = 'https://generativelanguage.googleapis.com/v1beta';
export const DEFAULT_MODEL = 'gemini-3.8-flash';

const fail = (message, code, status) => Object.assign(new Error(message), { code, status });

/** Reply text -> first {...} block (``` fences stripped). null when there is none. Throws on bad JSON. */
export function parseJsonReply(text) {
  const t = String(text || '').replace(/```(?:json)?/gi, '');
  const m = t.match(/\{[\s\S]*\}/);
  return m ? JSON.parse(m[0]) : null;
}

/** One generateContent call -> parsed JSON (or null if the reply holds none). onUsage(totalTokens) is optional. */
// 2026-12-10: `attempts` (default 2). The auto review runner passes 1, so a timeout ends at timeoutMs, not at twice that.
export async function geminiJson({ key, model = DEFAULT_MODEL, parts, timeoutMs = 300e3, onUsage, attempts = 2 }) {
  if (!key) throw fail('No Gemini key.', 'nokey');
  const body = JSON.stringify({ contents: [{ role: 'user', parts }], generationConfig: { responseMimeType: 'application/json' } });
  let last;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    let res, raw;
    try {
      res = await fetch(`${BASE}/models/${encodeURIComponent(model)}:generateContent`, {
        method: 'POST', headers: { 'x-goog-api-key': key, 'content-type': 'application/json' }, body, signal: AbortSignal.timeout(timeoutMs),
      });
      raw = await res.text();
    } catch (e) {
      last = fail(`Gemini request failed: ${String(e && e.message || e).slice(0, 200)}`, e && e.name === 'TimeoutError' ? 'timeout' : 'network');
      continue;
    }
    if (res.status === 429) throw fail('Gemini quota reached (HTTP 429). Try again later.', 'quota', 429);
    if (res.status === 402) throw fail("Gemini prepaid credits are used up (HTTP 402). Top up the key's project in AI Studio.", 'billing', 402);
    if (!res.ok) throw fail(`Gemini HTTP ${res.status}: ${raw.slice(0, 300)}`, 'http', res.status);
    try {
      const data = JSON.parse(raw);
      if (onUsage) onUsage((data.usageMetadata && data.usageMetadata.totalTokenCount) || 0);
      const text = (data.candidates || []).flatMap((c) => (c.content && c.content.parts) || []).map((p) => p.text || '').join('');
      return parseJsonReply(text);
    } catch (e) {
      last = fail(`Gemini reply unreadable: ${String(e.message).slice(0, 200)}`, 'badjson');
    }
  }
  throw last;
}

/** Call A: watch one video -> its fact sheet with id and title set. Throws on failure (caller stores {_error, id, title}). */
export async function watchVideo({ key, model = DEFAULT_MODEL, video, timeoutMs, onUsage, attempts }) {
  const f = await geminiJson({ key, model, parts: factsParts(video), timeoutMs, onUsage, attempts });
  if (!f || typeof f !== 'object' || Array.isArray(f)) throw fail('no JSON returned', 'nojson');
  // 2026-12-09: keys starting with "_" are ours (_error, _pending); the model (steered by the video) may not set them.
  const clean = Object.fromEntries(Object.entries(f).filter(([k]) => !k.startsWith('_')));
  return { ...clean, id: video.id, title: video.title };
}

/** Call B: overlaps, template, About kind, summary and QA. channel.description = About text (undefined if not read).
 *  Returns {} when the reply is not an object; HTTP / quota errors throw. */
export async function compareChannel({ key, model = DEFAULT_MODEL, channel, videos, facts, timeoutMs, onUsage, attempts }) {
  const parts = channelParts({ about: channel && channel.description, facts, videos });
  const r = await geminiJson({ key, model, parts, timeoutMs, onUsage, attempts });
  return r && typeof r === 'object' && !Array.isArray(r) && !('_error' in r) ? r : {};
}

/** Call C: thumbnails of the watched sample, fetched here as inline jpegs (failures skipped). {} when none loaded. */
export async function readThumbs({ key, model = DEFAULT_MODEL, sample, timeoutMs, onUsage, attempts }) {
  const images = (await Promise.all((sample || []).map(async (v) => {
    try {
      const r = await fetch(`https://i.ytimg.com/vi/${encodeURIComponent(v.id)}/mqdefault.jpg`, { headers: { 'user-agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(20e3) });
      if (!r.ok) return null;
      return { id: v.id, data: Buffer.from(await r.arrayBuffer()).toString('base64') };
    } catch {
      return null;
    }
  }))).filter(Boolean);
  if (!images.length) return {};
  const r = await geminiJson({ key, model, parts: thumbsParts(images), timeoutMs, onUsage, attempts });
  return r && typeof r === 'object' && !Array.isArray(r) && !('_error' in r) ? r : {};
}
