// AI keys: the workspace brings its OWN keys (added by an admin in Settings > Integrations). There is no built-in
// key and no env fallback: a workspace without a key simply has that feature off.
// Table cv_ai_keys (tenant table, column `provider`): 'gemini' (Google) and 'anthropic' (Claude). The key is stored
// AES-256-GCM encrypted with the WORKSPACE's key (lib/crypto.js encrypt/decrypt, workspace id bound as AAD), so a row
// copied into another workspace cannot be opened there. The plain key is never stored, logged or returned: routes
// give label + last4 + status only.
//   geminiPool()        usable Gemini keys of the current workspace, in the order they are tried: status ok (least
//                       recently used first), then 'quota' older than 1 h and 'billing' older than 6 h (tried again).
//   withGemini(fn)      runs fn(key, leftMs); billing / quota / key refused -> that key is marked and the next one is
//                       tried. Any other error (timeout, network, bad JSON, HTTP 5xx) is thrown as is: an outage must
//                       not burn every key.   withClaude(fn) is the same for Claude keys.
//   anthropicKey()      the workspace's first working Claude key (plain string, for the caller's own request) or null.
//   geminiStatus() / anthropicStatus()   {ok, code, reason, keys, live} without any call to the provider.
//   probePool()         one tiny call per key until one answers (the Review preflight).
//   GET /api/ai-keys[?provider=], POST /api/ai-keys {key, label?, provider?}, POST /api/ai-keys/:id/test,
//   DELETE /api/ai-keys/:id (admin). Details: lib/routes/.
// Module state: only orgCache('ai-keys') (one Map per workspace) holds decrypted keys. Nothing here is shared
// between workspaces.
import { db, enc } from './db.js';
import { encrypt, decrypt, safeEqual } from './crypto.js';
import { HttpError } from './http-error.js';
import { json, readBody, log } from './handler.js';
import { isAdmin, isUuid } from './auth.js';
import { orgCache, dropOrgCache, currentOrg, requireOrg, TenantError } from './tenant.js';
import { limitsFor, assertBelow } from './limits.js';
import { getOrg } from './orgs.js';

const fail = (status, error, message) => { throw new HttpError(status, { error, message }); };
const str = (v, n) => String(v ?? '').trim().slice(0, n);
const nowIso = () => new Date().toISOString();
export const REVIEW_MODEL = () => process.env.REVIEW_MODEL || 'gemini-3.8-flash';
/** The model the Claude key test calls: the cheapest one (one output token). */
export const CLAUDE_TEST_MODEL = () => process.env.CLAUDE_TEST_MODEL || 'claude-haiku-5-5';

const T = 'cv_ai_keys';
export const ADDS_PER_DAY = 40; // per workspace, refused tries included: each try is a call to the provider
export const TESTS_PER_DAY = 200; // per workspace
export const PROBE_MS = 10000; // add / test: one call, 10 s
const CACHE_MS = 60e3;
const RETRY_MS = { quota: 3600e3, billing: 6 * 3600e3 }; // an 'invalid' key is only tried again by its Test button

/** provider id (the cv_ai_keys.provider value) -> what the texts call it. */
export const PROVIDERS = {
  gemini: { title: 'Gemini', maker: 'Google' },
  anthropic: { title: 'Claude', maker: 'Anthropic' },
};
/** 'gemini' | 'anthropic' ('claude' is accepted as a second name for 'anthropic'); nothing given = 'gemini'; unknown = null. */
export function providerOf(v) {
  if (v == null || v === '') return 'gemini';
  const s = String(v).trim().toLowerCase();
  if (s === 'claude') return 'anthropic';
  return Object.hasOwn(PROVIDERS, s) ? s : null;
}

// status_note (stored on the row, short) and the sentence the Test / Add answer carries (`message`).
const NOTE = {
  gemini: { billing: 'Credits are used up (HTTP 402).', quota: 'Quota reached (HTTP 429).', invalid: 'Google refused this key.' },
  anthropic: { billing: 'The credit balance is used up.', quota: 'Rate or spend limit reached (HTTP 429).', invalid: 'Anthropic refused this key.' },
};
const SAY = {
  gemini: {
    ok: 'Google accepted this key. It is ready to use.',
    billing: 'Google says this key has no credits left. Add credits or billing in Google AI Studio, then press Test again.',
    quota: 'This key is over its quota for now. It is tried again by itself in about an hour.',
    invalid: 'Google refused this key. Check that it was copied in full and is still switched on.',
  },
  anthropic: {
    ok: 'Anthropic accepted this key. It is ready to use.',
    billing: 'Anthropic says the credit balance of this account is used up. Add credits in the Anthropic Console, then press Test again.',
    quota: 'This key hit its rate or spend limit for now. It is tried again by itself in about an hour.',
    invalid: 'Anthropic refused this key. Check that it was copied in full and was not deleted.',
  },
};
const UNREADABLE = 'This key can not be read any more. Remove it and add it again.';
export const statusMessage = (provider, status) => SAY[provider]?.[status] || '';
export const PAUSE = { billing: 'Gemini credits are used up', quota: 'Gemini quota is used up for now', key: 'the Gemini key was refused', missing: 'the Gemini key is not set' };
const pauseText = (provider, code) => {
  if (provider === 'gemini') return PAUSE[code] || null;
  const t = PROVIDERS[provider].title;
  return { billing: `${t} credits are used up`, quota: `${t} quota is used up for now`, key: `the ${t} key was refused`, missing: `the ${t} key is not set` }[code] || null;
};

const PUBLIC = ['id', 'provider', 'label', 'last4', 'status', 'status_at', 'status_note', 'used_at', 'uses', 'created_at'];
const pub = (r) => Object.fromEntries(PUBLIC.map((k) => [k, r[k] ?? null]));
// decrypt() needs the workspace context and fails for a blob of another workspace (AAD): such a row has no key.
const unseal = (r) => { try { return String(decrypt(r.enc).k || '') || null; } catch (e) { if (e instanceof TenantError) throw e; return null; } };

/** The cap of saved AI keys for the current workspace, Gemini and Claude keys counted together
 *  (cv_orgs.limits.aiKeys, else the default; the same count lib/limits.js shows on the Usage card). */
export async function maxAiKeys() {
  return limitsFor(await getOrg(requireOrg())).aiKeys;
}

/* ---------- the remembered "Gemini off" state (one cv_settings row per workspace, shared with lib/review.js) ---------- */

const STATE_K = 'review_state'; // {gemini: {ok, code, reason, at}}
export async function getReviewState() {
  try { return (await db.one('cv_settings', `select=k,v&k=eq.${STATE_K}`))?.v || {}; } catch (e) { if (e instanceof TenantError) throw e; return {}; }
}
export async function setReviewState(patch) {
  try {
    const old = await db.one('cv_settings', `select=k,v&k=eq.${STATE_K}`);
    const v = { ...(old?.v || {}), ...patch };
    if (old) await db.update('cv_settings', { k: STATE_K }, { v });
    else await db.insert('cv_settings', [{ k: STATE_K, v }], { returning: false });
  } catch (e) {
    if (e instanceof TenantError) throw e;
    console.error('[review] state not saved:', e.message);
  }
}
/** A Gemini key was added / removed / tested: forget "Gemini off", the next dashboard asks the pool again. */
const forgetOff = (provider) => (provider === 'gemini' ? setReviewState({ gemini: null }) : null);

/* ---------- the pool (per workspace) ---------- */

// provider -> {at, p: Promise<rows>} for the CURRENT workspace; rows carry the decrypted key and stay inside this
// module. orgCache throws without a workspace context (and in system mode): there is no pool outside a workspace.
const cache = () => orgCache('ai-keys');
let lastTouch = 0; // a counter only (spreads calls that start together), no customer data
/** Forget the cached pool: of the current workspace, of `orgId`, or (no workspace context and no id) of all. */
export function invalidateAiKeys(orgId = currentOrg()) { dropOrgCache('ai-keys', orgId); }

const listQuery = (provider) => `select=*&provider=eq.${enc(provider)}&order=created_at.asc`;

function rows(provider = 'gemini') {
  const org = requireOrg();
  const c = cache();
  const hit = c.get(provider);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.p;
  const mine = { at: Date.now() };
  mine.p = db.select(T, listQuery(provider))
    // lib/db.js pins the read to this workspace and the database's row-level security does it again; a row that
    // still names another workspace is dropped here (third check) and its blob would not open anyway (fourth).
    .then((list) => list.filter((r) => !r.org_id || String(r.org_id).toLowerCase() === org).map((r) => ({ ...pub(r), key: unseal(r), lru: Date.parse(r.used_at) || 0 })))
    .catch((e) => {
      if (c.get(provider) === mine) c.delete(provider); // not remembered: the next call asks again
      if (e instanceof TenantError) throw e;
      console.error('[ai-keys] keys not read:', e.message);
      return [];
    });
  c.set(provider, mine);
  return mine.p;
}
const retryDue = (r, now) => Boolean(RETRY_MS[r.status]) && now - (Date.parse(r.status_at) || 0) > RETRY_MS[r.status];

// Not async on purpose: withKey orders and takes its first key in one go, so calls started together spread out.
function order(list, now = Date.now()) {
  const all = list.filter((r) => r.key);
  return [
    ...all.filter((r) => r.status === 'ok').sort((a, b) => a.lru - b.lru),
    ...all.filter((r) => retryDue(r, now)).sort((a, b) => (Date.parse(a.status_at) || 0) - (Date.parse(b.status_at) || 0)),
  ];
}

/** Usable Gemini keys of the current workspace in the order they are tried. Items: {id, key, label, status}.
 *  Internal use only (plain keys). */
export async function geminiPool(now = Date.now()) {
  return order(await rows('gemini'), now);
}

/** Counts without any paid call: {total, saved, env, live} (live = saved keys with status ok). `env` is always
 *  false (there is no env key any more); the field stays for the callers that read it. */
export async function poolState(provider = 'gemini') {
  const all = await rows(provider);
  return { total: all.length, saved: all.length, env: false, live: all.filter((r) => r.key && r.status === 'ok').length };
}

/** Why nothing works -> {ok:false, code, reason?}. `reason` (how many keys and why) only when there is more than one key. */
async function deadState(provider = 'gemini') {
  const all = await rows(provider);
  const n = { billing: 0, quota: 0, invalid: 0 };
  for (const r of all) n[!r.key || !(r.status in n) ? 'invalid' : r.status]++;
  const total = all.length;
  if (!total) return { ok: false, code: 'missing' };
  const code = n.quota ? 'quota' : n.billing ? 'billing' : 'key';
  if (total === 1) return { ok: false, code };
  const parts = [n.billing && `${n.billing} out of credits`, n.quota && `${n.quota} over quota`, n.invalid && `${n.invalid} refused`].filter(Boolean);
  return { ok: false, code, reason: `none of the ${total} ${PROVIDERS[provider].title} keys works right now (${parts.join(', ')})` };
}

/** One provider of the current workspace, without any call to it:
 *  {provider, ok, code: null|'missing'|'billing'|'quota'|'key', reason: text|null, keys, live}. */
export async function providerStatus(provider) {
  const all = await rows(provider);
  const live = all.filter((r) => r.key && r.status === 'ok').length;
  if (order(all).length) return { provider, ok: true, code: null, reason: null, keys: all.length, live };
  const d = await deadState(provider);
  return { provider, ok: false, code: d.code, reason: d.reason || pauseText(provider, d.code), keys: all.length, live };
}
export const geminiStatus = () => providerStatus('gemini');
export const anthropicStatus = () => providerStatus('anthropic');

async function mark(k, status, note = null) {
  const at = nowIso();
  Object.assign(k, { status, status_at: at, status_note: note });
  try { await db.update(T, { id: k.id }, { status, status_at: at, status_note: note }); } catch (e) {
    if (e instanceof TenantError) throw e;
    console.error('[ai-keys] status not saved:', e.message);
  }
}
function touch(k) { lastTouch = Math.max(Date.now(), lastTouch + 1); k.lru = lastTouch; }
function stamp(k) {
  k.uses = Number(k.uses || 0) + 1;
  k.used_at = nowIso();
  const patch = { used_at: k.used_at, uses: k.uses };
  if (k.status !== 'ok') { Object.assign(k, { status: 'ok', status_note: null, status_at: k.used_at }); Object.assign(patch, { status: 'ok', status_note: null, status_at: k.used_at }); }
  Promise.resolve().then(() => db.update(T, { id: k.id }, patch)).catch(() => {}); // fire and forget: never fails the call
}

// A 400 / 403 from a real call can be about the VIDEO (private, removed), not the key: only texts that name the key count.
const KEY_TEXT = /api[ _]key|API_KEY_|SERVICE_DISABLED|has not been used in project|CONSUMER_(?:SUSPENDED|INVALID)|reported as leaked/i;
/** Error of a Gemini call -> 'billing' | 'quota' | 'invalid' (this key is the problem) or null (not the key's fault). */
export function keyFault(e) {
  if (e?.code === 'billing' || e?.code === 'quota') return e.code;
  if (e?.code === 'http' && (e.status === 401 || ((e.status === 400 || e.status === 403) && KEY_TEXT.test(String(e.message || ''))))) return 'invalid';
  return null;
}
const CLAUDE_BILLING_TEXT = /credit balance|billing/i;
/** Error of a Claude call (an Error with `.status`, the HTTP status, and Anthropic's text in `.message`)
 *  -> 'billing' | 'quota' | 'invalid' or null (not the key's fault: 5xx, 529, timeout, a bad request of ours). */
export function claudeFault(e) {
  if (e?.code === 'billing' || e?.code === 'quota' || e?.code === 'invalid') return e.code;
  const s = Number(e?.status);
  if (s === 401 || s === 403) return 'invalid';
  if (s === 402) return 'billing';
  if (s === 429) return 'quota';
  if (s === 400 && CLAUDE_BILLING_TEXT.test(String(e?.message || ''))) return 'billing';
  return null;
}

/** Should the provider ever echo the key in an error text, it is cut out before the error travels on (the text
 *  is stored on the review and shown to the page). */
function scrub(e, key) {
  try { if (key && typeof e?.message === 'string' && e.message.includes(key)) e.message = e.message.split(key).join('[key]'); } catch { /* frozen error */ }
  return e;
}

async function withKey(provider, faultOf, fn, { timeoutBudgetMs } = {}) {
  const t0 = Date.now();
  const pool = order(await rows(provider));
  let last = null;
  for (const k of pool) {
    const leftMs = timeoutBudgetMs ? timeoutBudgetMs - (Date.now() - t0) : undefined;
    if (last && leftMs !== undefined && leftMs < 5000) throw last; // no time for another key (the rest stays untried)
    touch(k);
    try {
      const out = await fn(k.key, leftMs);
      stamp(k);
      return out;
    } catch (e) {
      scrub(e, k.key);
      const why = faultOf(e);
      if (!why) throw e;
      await mark(k, why, NOTE[provider][why]);
      last = e;
    }
  }
  const dead = await deadState(provider);
  if (last) throw Object.assign(last, { exhausted: true, dead });
  const code = dead.code === 'key' ? 'nokey' : dead.code;
  throw Object.assign(new Error(`No usable ${PROVIDERS[provider].title} key: ${dead.reason || pauseText(provider, dead.code) || 'none is set'}.`), { code, exhausted: true, dead });
}

/**
 * Run fn(key, leftMs) on the first Gemini key of the current workspace that is not refused. leftMs = what is left
 * of timeoutBudgetMs (undefined without a budget). Throws the last key error when every key was refused
 * (e.exhausted, e.dead = {code, reason}); with no key at all: e.code 'missing'.
 */
export const withGemini = (fn, opts) => withKey('gemini', keyFault, fn, opts);
/** The same for the workspace's Claude keys. fn throws an Error with `.status` (HTTP) for claudeFault(). */
export const withClaude = (fn, opts) => withKey('anthropic', claudeFault, fn, opts);

/** The current workspace's first working Claude key (plain string) or null. Never an env key. The caller makes
 *  its own request with it; use withClaude(fn) instead when a refused key should hand over to the next one. */
export async function anthropicKey() {
  const k = order(await rows('anthropic'))[0];
  if (!k) return null;
  touch(k);
  return k.key;
}

/* ---------- the test call: ONE minimal real request per key ---------- */

async function probeGemini(key, timeoutMs) {
  let r;
  try {
    r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${REVIEW_MODEL()}:generateContent`, {
      method: 'POST', headers: { 'x-goog-api-key': key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ contents: [{ parts: [{ text: 'Hi' }] }], generationConfig: { maxOutputTokens: 1 } }), signal: AbortSignal.timeout(timeoutMs),
    });
  } catch { return { ok: true, unsure: true }; } // let the real calls decide
  if (r.status === 402) return { ok: false, code: 'billing' };
  if (r.status === 429) return { ok: false, code: 'quota' };
  if (r.status === 401 || r.status === 403) return { ok: false, code: 'key' };
  // A 400 only counts against the key when Google's text names the key (it can also be a refused region or
  // request), and a 5xx is Google's outage: neither may mark a key 'invalid' or save it as 'ok'.
  if (r.status === 400) {
    let text = '';
    try { text = (await r.text()).slice(0, 2000); } catch { /* no body */ }
    return KEY_TEXT.test(text) ? { ok: false, code: 'key' } : { ok: true, unsure: true };
  }
  if (r.status >= 500) return { ok: true, unsure: true };
  return { ok: true };
}

async function probeClaude(key, timeoutMs) {
  let r;
  try {
    r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST', headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({ model: CLAUDE_TEST_MODEL(), max_tokens: 1, messages: [{ role: 'user', content: 'Hi' }] }), signal: AbortSignal.timeout(timeoutMs),
    });
  } catch { return { ok: true, unsure: true }; }
  if (r.status === 401 || r.status === 403) return { ok: false, code: 'key' }; // authentication_error / permission_error
  if (r.status === 402) return { ok: false, code: 'billing' }; // billing_error
  if (r.status === 429) return { ok: false, code: 'quota' }; // rate_limit_error (also a monthly spend cap)
  if (r.status === 400) {
    // "Your credit balance is too low ..." arrives as invalid_request_error; any other 400 is our request, not the key
    let text = '';
    try { text = (await r.text()).slice(0, 2000); } catch { /* no body */ }
    return CLAUDE_BILLING_TEXT.test(text) ? { ok: false, code: 'billing' } : { ok: true, unsure: true };
  }
  if (r.status === 404) return { ok: true }; // the key was accepted; only the test model is not open to this account
  if (!r.ok) return { ok: true, unsure: true }; // 5xx, 529 overloaded: Anthropic's side
  return { ok: true };
}

/** One tiny call -> {ok} | {ok:false, code: billing|quota|key}. A network blip / outage = {ok:true, unsure:true}. */
export async function probeKey(key, { provider = 'gemini', timeoutMs = PROBE_MS } = {}) {
  return provider === 'anthropic' ? probeClaude(key, timeoutMs) : probeGemini(key, timeoutMs);
}
const sharesPiece = (label, key, n = 6) => { for (let i = 0; i + n <= key.length; i++) if (label.includes(key.slice(i, i + n))) return true; return false; };
const statusOf = (p) => (p.ok ? 'ok' : p.code === 'key' ? 'invalid' : p.code);

/** Preflight: ok as soon as ANY key answers; else {ok:false, code: billing|quota|key|missing, reason?}. */
export async function probePool({ timeoutMs = 30000, provider = 'gemini' } = {}) {
  for (const k of order(await rows(provider))) {
    const p = await probeKey(k.key, { provider, timeoutMs });
    if (p.ok) {
      if (!p.unsure && k.status !== 'ok') await mark(k, 'ok');
      return p.unsure ? { ok: true, unsure: true } : { ok: true };
    }
    await mark(k, statusOf(p), NOTE[provider][statusOf(p)]);
  }
  return deadState(provider);
}

/* ---------- add / test / remove ---------- */

const allRows = (provider) => db.select(T, listQuery(provider));

/** Length and characters, before anything is stored or sent. The key itself is never put into the error. */
function checkFormat(provider, k) {
  if (provider === 'anthropic') {
    if (/^AIza/.test(k)) fail(400, 'wrong_provider', 'This looks like a Google (Gemini) key. Add it under Gemini.');
    if (/^sk-ant-admin/i.test(k)) fail(400, 'bad_key', 'This is an Anthropic Admin key. Use a normal API key (it starts with "sk-ant-api").');
    if (!/^sk-ant-[A-Za-z0-9_-]{20,300}$/.test(k)) fail(400, 'bad_key', 'That does not look like a Claude API key (it starts with "sk-ant-", letters, digits, - and _ only, no spaces).');
    return;
  }
  if (/^sk-ant-/i.test(k)) fail(400, 'wrong_provider', 'This looks like a Claude (Anthropic) key. Add it under Claude.');
  if (!/^[A-Za-z0-9_.-]{20,200}$/.test(k)) fail(400, 'bad_key', 'That does not look like a Gemini API key (20 to 200 letters, digits, - _ . and no spaces).');
}

/** Tests the key with the provider (one call, 10 s), then saves it (ok / billing / quota). Refused or malformed ->
 *  HttpError, nothing saved. -> the public row (label, last4, status; never the key). */
export async function addAiKey({ key, label, provider: prov, createdBy = null } = {}) {
  requireOrg(); // a key belongs to a workspace: never in system mode
  const provider = providerOf(prov);
  if (!provider) fail(400, 'bad_provider', 'Provider must be "gemini" or "claude".');
  const { title, maker } = PROVIDERS[provider];
  const k = typeof key === 'string' ? key.trim() : '';
  if (!k) fail(400, 'bad_key', 'Paste the API key.');
  checkFormat(provider, k);
  const have = await allRows(provider);
  // the cap counts every saved key of the workspace, of both providers (lib/limits.js: LimitError 409 limit_reached)
  await assertBelow('aiKeys', await db.count(T));
  for (const r of have) {
    const old = unseal(r);
    if (old && safeEqual(old, k)) fail(409, 'duplicate_key', `This key is already saved${r.label ? ` as "${r.label}"` : ''}.`);
  }
  const p = await probeKey(k, { provider, timeoutMs: PROBE_MS });
  if (p.unsure) fail(502, 'provider_unreachable', `Could not reach ${maker} to test this key. Try again.`);
  if (p.code === 'key') fail(400, 'key_refused', `${maker} refused this key.`);
  let name = str(label, 40);
  // a key (or a piece of it) pasted into the label box is never kept: the label is shown, logged and backed up in plain,
  // and e.g. "key: <first 35 characters>" + last4 would rebuild the key (any shared 6 characters)
  if (name && (k.includes(name) || name.includes(k) || sharesPiece(name, k))) name = '';
  if (!name) {
    const taken = new Set(have.map((r) => r.label));
    let n = have.length + 1;
    while (taken.has(`${title} ${n}`)) n++;
    name = `${title} ${n}`;
  }
  const status = statusOf(p);
  const [row] = await db.insert(T, [{
    provider, label: name, enc: encrypt({ k }), last4: k.slice(-4), status, status_at: nowIso(), status_note: NOTE[provider][status] || null,
    uses: 0, created_by: isUuid(createdBy) ? createdBy : null,
  }]);
  invalidateAiKeys();
  await forgetOff(provider);
  return pub(row);
}

/** Ask the provider again (one call, 10 s) and store the answer. A network failure changes nothing (502). */
export async function testAiKey(id) {
  requireOrg();
  const row = isUuid(id) ? await db.one(T, `select=*&id=eq.${enc(id)}`) : null;
  const provider = row ? providerOf(row.provider) : null;
  if (!row || !provider) fail(404, 'not_found');
  const k = unseal(row);
  let status = 'invalid', note = UNREADABLE;
  if (k) {
    const p = await probeKey(k, { provider, timeoutMs: PROBE_MS });
    if (p.unsure) fail(502, 'provider_unreachable', `Could not reach ${PROVIDERS[provider].maker} to test this key. Try again.`);
    status = statusOf(p);
    note = NOTE[provider][status] || null;
  }
  const [saved] = await db.update(T, { id: row.id }, { status, status_at: nowIso(), status_note: note });
  invalidateAiKeys();
  if (status === 'ok') await forgetOff(provider);
  return pub(saved || { ...row, status, status_note: note });
}

export async function removeAiKey(id) {
  requireOrg();
  const [gone] = isUuid(id) ? await db.remove(T, { id }) : [];
  if (!gone) fail(404, 'not_found');
  invalidateAiKeys();
  await forgetOff(providerOf(gone.provider));
  return pub(gone);
}

/** The keys of one provider for the Settings page, read fresh: admin = id, label, last4, status ...; a team
 *  member = label and status only. Never the key. */
export async function listAiKeys(provider, { admin = false } = {}) {
  requireOrg();
  const list = await allRows(provider);
  if (!admin) return list.map((r) => ({ label: r.label ?? null, status: r.status }));
  return list.map((r) => ({ id: r.id, label: r.label ?? null, last4: r.last4, status: r.status, statusNote: r.status_note ?? null, statusAt: r.status_at ?? null, usedAt: r.used_at ?? null, uses: Number(r.uses) || 0 }));
}

const tagOf = (r) => `${r.label || 'key'} (…${r.last4})`;
const messageOf = (row) => (row.status === 'invalid' && row.status_note === UNREADABLE ? UNREADABLE : statusMessage(row.provider, row.status));
const dayAgo = () => new Date(Date.now() - 86400e3).toISOString();

export async function routeAiKeysApi(ctx, method, r) {
  const is = (m, ...segs) => method === m && r.length === segs.length + 1 && segs.every((s, i) => s === '*' || s === r[i + 1]);
  if (!isAdmin(ctx.key)) fail(403, 'admin_only');

  // GET /api/ai-keys[?provider=gemini|claude|all] -> labels, last 4 characters and status; never the key.
  // Without ?provider it lists the Gemini keys (what the first version of this route did).
  if (is('GET')) {
    const want = ctx.query?.get?.('provider');
    const provider = want === 'all' ? 'all' : providerOf(want);
    if (!provider) fail(400, 'bad_provider', 'Provider must be "gemini", "claude" or "all".');
    const list = provider === 'all' ? [...(await allRows('gemini')), ...(await allRows('anthropic'))] : await allRows(provider);
    return json(ctx.res, 200, { keys: list.map(pub), max: await maxAiKeys(), used: await db.count(T), env: false });
  }

  // POST /api/ai-keys {key, label?, provider?}
  if (is('POST')) {
    const body = await readBody(ctx.req, 2048);
    // counts tries of the whole workspace, also the refused ones ('ai_key_add_refused'): each try is a call to the provider
    const tries = await db.count('cv_activity', `action=like.ai_key_add*&at=gte.${enc(dayAgo())}`);
    if (tries >= ADDS_PER_DAY) fail(429, 'ai_key_cap', `${tries} keys were added in the last 24 hours. Try again tomorrow.`);
    let row;
    try { row = await addAiKey({ key: body.key, label: body.label, provider: body.provider, createdBy: ctx.key.id }); } catch (e) {
      if (e?.payload?.error === 'key_refused') await log(ctx, 'ai_key_add_refused', { detail: `${PROVIDERS[providerOf(body.provider)].maker} refused the key` });
      throw e;
    }
    await log(ctx, 'ai_key_add', { detail: `${tagOf(row)}: ${row.status}` });
    return json(ctx.res, 201, { key: row, message: messageOf(row) });
  }

  // POST /api/ai-keys/:id/test
  if (is('POST', '*', 'test')) {
    const tests = await db.count('cv_activity', `action=eq.ai_key_test&at=gte.${enc(dayAgo())}`);
    if (tests >= TESTS_PER_DAY) fail(429, 'ai_key_test_cap', `${tests} key tests in the last 24 hours. Try again tomorrow.`);
    const row = await testAiKey(r[1]);
    await log(ctx, 'ai_key_test', { detail: `${tagOf(row)}: ${row.status}` });
    return json(ctx.res, 200, { key: row, message: messageOf(row) });
  }

  // DELETE /api/ai-keys/:id
  if (is('DELETE', '*')) {
    const gone = await removeAiKey(r[1]);
    await log(ctx, 'ai_key_remove', { detail: tagOf(gone) });
    return json(ctx.res, 200, { ok: true });
  }

  fail(404, 'not_found');
}
