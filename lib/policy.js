// YouTube policy watch: the six official pages
// are read once a day (cron /api/cron/policy). The first read is the baseline. When the article text really changes,
// the old text is kept, changed_at is set and a short summary is made from the diff (diffSummary: no AI call, the
// cron is global and never uses a workspace's AI key). The table cv_policy_pages is global: public text, one copy.
// Honesty rule: the fixed rubric (lib/review-rubric.js) never changes by itself. A change is SHOWN: on the Review
// page, and as a "Policy update" note on every review made in the 30 days after it (evidence.policyNotes).
import crypto from 'node:crypto';
import { db as realDb, enc } from './db.js';

export const POLICY_PAGES = [
  { url: 'https://support.google.com/youtube/answer/1311392', title: 'Channel monetization policies' },
  { url: 'https://support.google.com/youtube/answer/72851', title: 'YouTube Partner Program overview' },
  { url: 'https://support.google.com/youtube/answer/9564590', title: 'Partner Program appeals' },
  { url: 'https://support.google.com/youtube/answer/2801973', title: 'Spam, deceptive practices and scams' },
  { url: 'https://support.google.com/youtube/answer/6162278', title: 'Advertiser-friendly content guidelines' },
  { url: 'https://support.google.com/youtube/answer/14328491', title: 'Altered or synthetic content disclosure' },
];
export const TRIVIAL_CHARS = 40; // a smaller difference is boilerplate (a date, a counter), not a policy change
export const NOTE_DAYS = 30;
const MIN_ARTICLE = 400; // less text than this = a consent wall or an error page, not the article
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const DAY = 86400e3;

const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', hellip: '…', copy: '©', reg: '®', trade: '™' };
const unent = (s) => s
  .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16) || 32))
  .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d) || 32))
  .replace(/&([a-z]+);/gi, (m, n) => ENT[n.toLowerCase()] ?? m);

/** Whitespace made boring: one space inside a line, no empty lines, no invisible characters. */
export function normalise(text) {
  return String(text || '')
    .replace(/[​-‍⁠﻿­]/g, '')
    .split(/\r?\n/)
    .map((l) => l.replace(/[\s ]+/g, ' ').trim())
    .filter(Boolean)
    .join('\n');
}

/** Help-centre HTML -> the article as text: headings as "# ...", one paragraph / list item per line. */
export function extractArticle(html) {
  let s = String(html || '');
  s = s.replace(/<!--[\s\S]*?-->/g, ' ').replace(/<(script|style|noscript|svg|template|iframe|head)\b[\s\S]*?<\/\1\s*>/gi, ' ');
  // the article container of support.google.com, else the usual landmarks
  const starts = [/<(?:div|section)[^>]*class="[^"]*\barticle-container\b/i, /<article\b/i, /<div[^>]*class="[^"]*\bcc\b[^"]*"/i, /<main\b/i, /<body\b/i];
  for (const re of starts) {
    const m = re.exec(s);
    if (m) { s = s.slice(m.index); break; }
  }
  // what follows the article: survey, related links, footer
  const ends = [/<[^>]*class="[^"]*\b(?:article-survey|helpfulness|related-content|sibling-nav|footer)\b/i, /<footer\b/i, /<\/article\s*>/i, /<\/main\s*>/i];
  let cut = s.length;
  for (const re of ends) {
    const m = re.exec(s);
    if (m && m.index > MIN_ARTICLE && m.index < cut) cut = m.index;
  }
  s = s.slice(0, cut);
  s = s.replace(/<(nav|header|form|button|select|aside)\b[\s\S]*?<\/\1\s*>/gi, ' ');
  s = s
    .replace(/<h[1-6]\b[^>]*>/gi, '\n# ')
    .replace(/<\/h[1-6]\s*>/gi, '\n')
    .replace(/<li\b[^>]*>/gi, '\n- ')
    .replace(/<(?:br|\/p|\/div|\/li|\/tr|\/ul|\/ol|\/table|\/section|p|div|tr|ul|ol|table|section)\b[^>]*>/gi, '\n')
    .replace(/<\/t[dh]\s*>/gi, ' | ')
    .replace(/<[^>]+>/g, '');
  return normalise(unent(s)).split('\n').filter((l) => !/^[-#|\s]*$/.test(l)).join('\n');
}

export const hashText = (text) => crypto.createHash('sha256').update(String(text)).digest('hex');

/** Lines only in `a` and only in `b` (multiset), in order. */
export function lineDiff(a, b) {
  const count = (t) => { const m = new Map(); for (const l of String(t || '').split('\n')) m.set(l, (m.get(l) || 0) + 1); return m; };
  const only = (t, other) => { const m = count(other); return String(t || '').split('\n').filter((l) => { const n = m.get(l) || 0; if (n) { m.set(l, n - 1); return false; } return true; }); };
  return { removed: only(a, b), added: only(b, a) };
}

/** How many characters really differ. Lines that pair up 1:1 count only the part between their common start and end. */
export function diffSize(a, b) {
  const { removed, added } = lineDiff(a, b);
  const len = (xs) => xs.reduce((n, l) => n + l.length, 0);
  if (removed.length !== added.length) return Math.max(len(removed), len(added));
  let n = 0;
  removed.forEach((x, i) => {
    const y = added[i];
    let p = 0;
    while (p < x.length && p < y.length && x[p] === y[p]) p++;
    let q = 0;
    while (q < x.length - p && q < y.length - p && x[x.length - 1 - q] === y[y.length - 1 - q]) q++;
    n += Math.max(x.length, y.length) - p - q;
  });
  return n;
}

/** What one fresh read means for the stored row. Pure. -> {kind: baseline|same|trivial|changed, patch} */
export function decide(old, text, now = Date.now()) {
  const at = new Date(now).toISOString();
  const hash = hashText(text);
  if (!old || !old.hash) return { kind: 'baseline', patch: { hash, text, checked_at: at, changed_at: null, prev_text: null, summary: null, error: null } };
  if (old.hash === hash) return { kind: 'same', patch: { checked_at: at, error: null } };
  // The stored text stays the yardstick for a trivial difference, so many small edits still add up to a change.
  if (diffSize(old.text || '', text) < TRIVIAL_CHARS) return { kind: 'trivial', patch: { checked_at: at, error: null } };
  return { kind: 'changed', patch: { hash, text, checked_at: at, changed_at: at, prev_text: old.text || '', summary: null, error: null } };
}

/** One page -> its article text. Throws when the page did not give an article. */
export async function fetchPage(url, { timeoutMs = 30000 } = {}) {
  const r = await fetch(`${url}?hl=en`, { headers: { 'User-Agent': UA, 'Accept-Language': 'en-US,en;q=0.9', Accept: 'text/html' }, redirect: 'follow', signal: AbortSignal.timeout(timeoutMs) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const text = extractArticle(await r.text());
  if (text.length < MIN_ARTICLE) throw new Error('no article text on the page');
  return text;
}

/** What changed, in three plain lines, made from the diff itself: no AI call. The policy cron is global (one run
 *  for every workspace) and the deployment has no AI key of its own (SECURITY.md rule 8), so it never spends a
 *  customer's key on this. The pages are public YouTube text: nothing of a workspace is in here. */
export function diffSummary({ prev, text }) {
  const { removed, added } = lineDiff(prev, text);
  if (!removed.length && !added.length) return null;
  const n = (k, what) => `${k} line${k === 1 ? '' : 's'} ${what}`;
  const quote = (l) => { const t = String(l).replace(/^[-#\s]+/, '').trim(); return t.length > 160 ? t.slice(0, 159).trimEnd() + '…' : t; };
  const longest = (xs) => [...xs].sort((x, y) => y.length - x.length)[0];
  const out = [`- ${n(added.length, 'added')}, ${n(removed.length, 'removed')}. Open the page to read the new text.`];
  if (added.length) out.push(`- New: "${quote(longest(added))}"`);
  if (removed.length) out.push(`- Removed: "${quote(longest(removed))}"`);
  return out.join('\n').slice(0, 1500);
}

/** The daily check. One page failing keeps its old row and only notes the error. */
export async function checkPolicies({ db = realDb, now = Date.now(), fetchPage: get = fetchPage, summarise = diffSummary } = {}) {
  const rows = await db.select('cv_policy_pages', 'select=*');
  const byUrl = new Map(rows.map((r) => [r.url, r]));
  const out = { checked: 0, baseline: 0, changed: 0, failed: 0, titles: [] };
  await Promise.all(POLICY_PAGES.map(async (p) => {
    const old = byUrl.get(p.url) || null;
    let text;
    try { text = await get(p.url); } catch (e) {
      out.failed++;
      const error = String(e?.message || e).slice(0, 200);
      // 2026-12-10: checked_at is NOT moved, so the page still says when the page was last really read
      if (old) await db.update('cv_policy_pages', { url: p.url }, { error }).catch(() => {});
      else await db.insert('cv_policy_pages', [{ url: p.url, title: p.title, error }], { upsert: true, onConflict: 'url', returning: false }).catch(() => {});
      return;
    }
    const d = decide(old, text, now);
    out.checked++;
    if (d.kind === 'baseline') out.baseline++;
    if (d.kind === 'changed') {
      out.changed++;
      out.titles.push(p.title);
      try { d.patch.summary = (await summarise({ title: p.title, prev: old.text || '', text })) || null; } catch { d.patch.summary = null; }
    }
    // 2026-12-10: a failed write of one page is counted, not thrown: the other pages and the activity line still happen
    try {
      if (old) await db.update('cv_policy_pages', { url: p.url }, { title: p.title, ...d.patch });
      else await db.insert('cv_policy_pages', [{ url: p.url, title: p.title, ...d.patch }], { upsert: true, onConflict: 'url', returning: false });
    } catch (e) {
      console.error('[policy] not saved:', p.title, e?.message);
      out.checked--; out.failed++;
      if (d.kind === 'baseline') out.baseline--;
      if (d.kind === 'changed') { out.changed--; out.titles = out.titles.filter((t) => t !== p.title); }
    }
  }));
  return out;
}

/** What the page shows: always all six pages, in the fixed order, without the stored article text. */
export async function policyList({ db = realDb } = {}) {
  let rows = [];
  try { rows = await db.select('cv_policy_pages', 'select=url,title,checked_at,changed_at,summary'); } catch { rows = []; }
  const byUrl = new Map(rows.map((r) => [r.url, r]));
  return POLICY_PAGES.map((p) => {
    const r = byUrl.get(p.url) || {};
    return { url: p.url, title: p.title, checked_at: r.checked_at || null, changed_at: r.changed_at || null, summary: r.summary || null };
  });
}

/** "Policy update" notes for a new review: pages that changed in the last 30 days. */
export function policyNotes(pages, now = Date.now()) {
  return (pages || [])
    .filter((p) => p.changed_at && now - Date.parse(p.changed_at) < NOTE_DAYS * DAY && now >= Date.parse(p.changed_at))
    .map((p) => ({ title: p.title, changed_at: p.changed_at, summary: p.summary || 'The page changed. Open it to read the new text.' }));
}
