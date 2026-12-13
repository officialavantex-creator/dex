/* Mock routes for Settings > Integrations (lib/routes/). Made-up data only; state lives in memory.
   A route registered here wins over the built-in one in js/api.js (/api/ai-keys, /api/nexlev/accounts).

   Screens:  /?mock#/settings/integrations                 every key status, one Claude key, two NexLev accounts
             /?mock&ig=empty#/settings/integrations        nothing saved, NexLev not connected
             /?mock&ig=nourl#/settings/integrations        nothing saved, the server has no connect link
             /?mock&ig=full#/settings/integrations         the AI key cap and the NexLev cap are reached
             /?mock&ig=error#/settings/integrations        the summary call fails
             /?mock=team#/settings/integrations            team member: read only, reduced
   Typed keys (Add key), by a word inside the key:  REFUSED = key_refused · OFFLINE = provider_unreachable ·
             BILLING / QUOTA = saved with that status · TRYCAP = ai_key_cap · a key that ends like a saved one = duplicate_key.
             A key starting with sk-ant- in the Gemini box (or without it in the Claude box) = wrong_provider.
   Test:     a "Billing problem" key answers provider_unreachable, a "Quota reached" key works again, an "Invalid"
             key stays invalid; the 9th test after a reload answers ai_key_test_cap. */
(function () {
  'use strict';
  const M = window.CV && window.CV.mock;
  if (!M || !M.on) return;

  let mode = '';
  try { const q = new URLSearchParams(location.search); mode = q.get('ig') || ''; } catch (e) { /* ignore */ }

  const TEXT = {
    gemini: ['Channel reviews: Gemini watches a channel\'s videos and reads its thumbnails.', 'Everything else works; channel reviews (by hand and automatic) stay off until a working Gemini key is added.'],
    claude: ['Research: Claude writes the niche brief and checks a title before you publish.', 'Everything else works; Research still shows its numbers and lists, only the written brief and the title check are off.'],
    nexlev: ['Research: finding similar channels, the hooks of their hits and niche RPM; and a second opinion on whether a channel\'s ads are on.', 'Everything else works; competitors can still be added by hand and the ads check keeps using the watch pages.'],
  };
  const NOTE = {
    billing: 'Credits are used up. Add credits at the provider, then press Test.',
    quota: 'Quota reached. It is tried again by itself in about an hour.',
    invalid: 'The provider refused this key. Check it, or remove it.',
  };
  const NAME = { gemini: 'Google', anthropic: 'Anthropic' };
  const ago = h => new Date(Date.now() - h * 3600000).toISOString();
  const wait = ms => new Promise(r => setTimeout(r, ms));
  let seq = 100, addTries = 0, tests = 0;

  const key = (provider, label, last4, status, usedH, uses) => ({
    id: 'aik_demo_' + (++seq), provider, label, last4, status, status_note: NOTE[status] || null,
    status_at: ago(2), used_at: usedH == null ? null : ago(usedH), uses: uses || 0, created_at: ago(700),
  });
  let KEYS = [];
  let NEXLEV = [];
  let AI_MAX = 10;
  const NX_MAX = 3;

  if (mode !== 'empty' && mode !== 'nourl') {
    KEYS = [
      key('gemini', 'Main key', 'k7Qa', 'ok', 0.05, 412),
      key('gemini', 'Backup 1', '9fK3', 'quota', 3, 96),
      key('gemini', 'Old project', '77qe', 'billing', 120, 31),
      key('gemini', 'Test key', 'x0Zd', 'invalid', null, 0),
      key('anthropic', 'Research key', 'Qm4t', 'ok', 20, 58),
    ];
    NEXLEV = [
      { id: 'nx_demo_1', name: 'Alex Morgan', emailMasked: 'alex.m****@example.com', status: 'ok', statusNote: null, weekUsed: 31, weekMax: 50, limitUntil: null, connectedAt: ago(240) },
      { id: 'nx_demo_2', name: 'Jordan Reyes', emailMasked: 'jord****@example.com', status: 'resting', statusNote: 'Weekly limit reached.', weekUsed: 50, weekMax: 50, limitUntil: new Date(Date.now() + 52 * 3600000).toISOString(), connectedAt: ago(500) },
    ];
  }
  if (mode === 'full') {
    AI_MAX = KEYS.length;
    NEXLEV.push({ id: 'nx_demo_3', name: 'Priya Nolan', emailMasked: 'priy****@example.com', status: 'revoked', statusNote: 'Please connect again', weekUsed: 4, weekMax: 50, limitUntil: null, connectedAt: ago(900) });
  }

  const isProv = p => k => (p === 'gemini' ? k.provider === 'gemini' : k.provider === 'anthropic');
  const sumKey = admin => k => (admin
    ? { id: k.id, label: k.label, last4: k.last4, status: k.status, statusNote: k.status_note, statusAt: k.status_at, usedAt: k.used_at, uses: k.uses }
    : { label: k.label, status: k.status });
  const block = (p, admin) => {
    const list = KEYS.filter(isProv(p));
    return { keys: list.map(sumKey(admin)), max: AI_MAX, working: list.filter(k => k.status === 'ok').length, used_for: TEXT[p][0], without_it: TEXT[p][1] };
  };

  M.register('GET', '/api/integrations', req => {
    if (mode === 'error') return M.err(500, 'server_error');
    const admin = req.isAdmin();
    const live = NEXLEV.filter(a => a.status !== 'revoked');
    const hasUrl = mode !== 'nourl';
    return {
      canEdit: admin,
      aiKeys: { used: KEYS.length, max: AI_MAX },
      gemini: block('gemini', admin),
      claude: block('claude', admin),
      nexlev: {
        accounts: NEXLEV.map(a => (admin ? M.clone(a) : { name: a.name, status: a.status, weekUsed: a.weekUsed, weekMax: a.weekMax })),
        max: NX_MAX, weekLeft: live.reduce((n, a) => n + Math.max(0, a.weekMax - a.weekUsed), 0),
        connectUrlAvailable: hasUrl, connectUrl: admin && hasUrl ? '/api/nexlev/connect?from=settings' : null,
        used_for: TEXT.nexlev[0], without_it: TEXT.nexlev[1],
      },
    };
  });

  M.register('GET', '/api/ai-keys', req => {
    if (!req.isAdmin()) return M.err(403, 'admin_only');
    const p = req.query.get('provider') || 'gemini';
    const list = p === 'all' ? KEYS : KEYS.filter(isProv(p === 'claude' || p === 'anthropic' ? 'claude' : 'gemini'));
    return { keys: M.clone(list), max: AI_MAX, used: KEYS.length, env: false };
  });

  M.register('POST', '/api/ai-keys', async req => {
    if (!req.isAdmin()) return M.err(403, 'admin_only');
    const b = req.body || {};
    const raw = String(b.provider || 'gemini');
    if (!/^(gemini|claude|anthropic)$/.test(raw)) return M.err(400, 'bad_provider', { message: 'Unknown provider.' });
    const provider = raw === 'gemini' ? 'gemini' : 'anthropic';
    const k = String(b.key || '').trim();
    const looksClaude = /^sk-ant-/.test(k);
    if (KEYS.length >= AI_MAX) return M.err(409, 'limit_reached', { limit: 'aiKeys', max: AI_MAX });
    if (++addTries > 40 || /TRYCAP/.test(k)) return M.err(429, 'ai_key_cap', { message: 'Too many keys were tried in this workspace today. Try again tomorrow.' });
    if (provider === 'gemini' && looksClaude) return M.err(400, 'wrong_provider', { message: 'This looks like a Claude key. Add it under "Claude API key".' });
    if (provider === 'anthropic' && !looksClaude && /^AIza/.test(k)) return M.err(400, 'wrong_provider', { message: 'This looks like a Gemini key. Add it under "Gemini API keys".' });
    const ok = provider === 'gemini' ? /^[A-Za-z0-9\-_.]{20,200}$/.test(k) : /^sk-ant-[A-Za-z0-9\-_]{20,300}$/.test(k);
    if (!ok) return M.err(400, 'bad_key', { message: provider === 'gemini' ? 'That does not look like a Gemini API key (20 to 200 letters, digits, - _ . and no spaces).' : 'That does not look like a Claude API key. It starts with sk-ant-.' });
    const last4 = k.slice(-4);
    const same = KEYS.find(x => x.provider === provider && x.last4 === last4);
    if (same) return M.err(409, 'duplicate_key', { message: 'This key is already saved as "' + same.label + '".' });
    await wait(700);
    if (/OFFLINE/.test(k)) return M.err(502, 'provider_unreachable', { message: 'Could not reach ' + NAME[provider] + ' to test this key. Try again.' });
    if (/REFUSED/.test(k)) return M.err(400, 'key_refused', { message: NAME[provider] + ' refused this key.' });
    const status = /BILLING/.test(k) ? 'billing' : /QUOTA/.test(k) ? 'quota' : 'ok';
    let label = String(b.label || '').trim().slice(0, 40);
    if (!label || label.indexOf(last4) >= 0) {
      const base = provider === 'gemini' ? 'Gemini ' : 'Claude ';
      let n = 1;
      while (KEYS.some(x => x.label === base + n)) n++;
      label = base + n;
    }
    const row = key(provider, label, last4, status, null, 0);
    row.created_at = row.status_at = new Date().toISOString();
    KEYS.push(row);
    M.log('ai_key_add', null, label + ' (…' + last4 + '): ' + status);
    const message = status === 'ok' ? NAME[provider] + ' accepted this key. It is ready to use.'
      : status === 'billing' ? 'Saved, but this key has no credits left. Add credits at ' + NAME[provider] + '.'
        : 'Saved, but this key is at its quota right now. It is tried again by itself.';
    return [201, { key: M.clone(row), message }];
  });

  M.register('POST', '/api/ai-keys/:id/test', async req => {
    if (!req.isAdmin()) return M.err(403, 'admin_only');
    const row = KEYS.find(x => x.id === req.params.id);
    if (!row) return M.err(404, 'not_found');
    if (++tests > 8) return M.err(429, 'ai_key_test_cap', { message: 'Too many key tests in this workspace today. Try again tomorrow.' });
    await wait(700);
    const who = NAME[row.provider];
    if (row.status === 'billing') return M.err(502, 'provider_unreachable', { message: 'Could not reach ' + who + ' to test this key. Try again.' });
    let message = who + ' accepted this key. It is ready to use.';
    if (row.status === 'invalid') message = who + ' refused this key.';
    else { row.status = 'ok'; row.status_note = null; }
    row.status_at = new Date().toISOString();
    return { key: M.clone(row), message };
  });

  M.register('DELETE', '/api/ai-keys/:id', req => {
    if (!req.isAdmin()) return M.err(403, 'admin_only');
    const i = KEYS.findIndex(x => x.id === req.params.id);
    if (i < 0) return M.err(404, 'not_found');
    const gone = KEYS.splice(i, 1)[0];
    M.log('ai_key_remove', null, gone.label + ' (…' + gone.last4 + ')');
    return { ok: true };
  });

  M.register('DELETE', '/api/nexlev/accounts/:id', req => {
    if (!req.isAdmin()) return M.err(403, 'admin_only');
    const i = NEXLEV.findIndex(x => x.id === req.params.id);
    if (i < 0) return M.err(404, 'not_found');
    NEXLEV.splice(i, 1);
    return { ok: true };
  });
})();
