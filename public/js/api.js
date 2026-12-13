/* API client + mock backend.
   CV.api.get/post/patch/put/del(path, ...) -> Promise<data>. Errors throw Error {status, code, data, message, hint?}.
   401 (except the sign-in routes) -> CV.lock('expired') shows the sign-in view.
   403 workspace_suspended / workspace_deleted -> CV.workspaceBlocked(code) shows the full-page notice (app.js).
   Mock mode (localhost only): ?mock (admin), ?mock=team, ?mock=login,
   ?mock=setup (a fresh install: the first-run page), ?mock=join, ?mock=reset (signed out, on that page), ?mock=suspended; or #mock / #mock=team.
   Each feature ships its own mock routes in js/mock/<feature>.js through CV.mock.register (below). */
(function () {
  'use strict';
  const CV = window.CV = window.CV || {};
  CV.pages = CV.pages || {};

  // ---------- mock mode detection ----------
  let mockParam = null;
  try {
    const qs = new URLSearchParams(location.search);
    if (qs.has('mock')) mockParam = qs.get('mock') || 'admin';
    const hm = location.hash.match(/^#mock(?:=(\w+))?$/);
    if (hm) {
      mockParam = hm[1] || 'admin';
      try { sessionStorage.setItem('cv.mock', mockParam); } catch (e) { /* ignore */ }
      history.replaceState(null, '', location.pathname + location.search + '#/overview');
    }
    if (!mockParam) { try { mockParam = sessionStorage.getItem('cv.mock'); } catch (e) { /* ignore */ } }
  } catch (e) { /* ignore */ }
  // A static demo build (no backend, no real data) sets window.CV_DEMO = true before this file: always mock, admin unless ?mock=team.
  const DEMO = window.CV_DEMO === true;
  if (DEMO && !mockParam) mockParam = 'admin';
  // Mock mode is a local dev tool only: never on a real deployment (a #mock link must not drop people into a fake vault).
  if (!DEMO && !/^(localhost|127\.0\.0\.1)$/.test(location.hostname)) {
    mockParam = null;
    try { sessionStorage.removeItem('cv.mock'); } catch (e) { /* ignore */ }
  }
  const MOCK = !!mockParam;

  /** "Try again in 12 min." / "in 3 hours." from the server's retryAfterSec; without one: "Try again later." (no fixed time). */
  const again = d => {
    const sec = Number(d && (d.retryAfterSec || d.retryAfter));
    if (!(sec > 0)) return 'Try again later.';
    return 'Try again in ' + (sec < 5400 ? Math.max(1, Math.ceil(sec / 60)) + ' min' : Math.ceil(sec / 3600) + ' hours') + '.';
  };
  /** What a limit name counts, for "limit_reached" (lib/routes/, 1.1). */
  const LIMIT_LABEL = {
    channels: 'channels', teams: 'teams', keys: 'people and keys', gmails: 'Gmails', aiKeys: 'AI keys', nexlevAccounts: 'NexLev accounts',
    ytFetchPerDay: 'YouTube refreshes', reviewsPerDay: 'channel reviews', titleChecksPerDay: 'title checks', aiCallsPerDay: 'AI calls',
    financeEntries: 'finance entries', exports: 'exports', apiPerMin: 'requests a minute',
  };
  /** A value is a text or a function (data, status) -> text. Pages add their own with CV.api.messages({code: text}). */
  const FRIENDLY = {
    key_required: 'Confirm it is you to reveal this.',
    limit_reached: (d, status) => {
      const what = LIMIT_LABEL[d && d.limit] || (d && d.limit) || 'items';
      const max = d && d.max != null ? Number(d.max).toLocaleString('en-US') + ' ' : '';
      return (status === 429 ? 'Today\'s limit of ' + max + what + ' is used up. It starts again at 00:00 UTC.' : 'This workspace is at its limit of ' + max + what + '.') + ' See Settings > Usage.';
    },
    rate_limited: 'Too many requests. Wait a moment and try again.',
    no_claude_key: 'No Claude key is saved for this workspace. An admin can add one in Settings > Integrations.',
    claude_key_refused: 'Claude refused the saved key. An admin can check it in Settings > Integrations.',
    provider_unreachable: d => (d && typeof d.message === 'string' && d.message) || 'Could not reach the provider to test this key. Try again.',
    password_login_required: 'Sign in with your e-mail and password to do this. An access key is not enough.',
    locked: d => 'Too many tries. ' + again(d),
    try_again: 'Please try again in a moment.',
    owner_only: 'Only the owner of this workspace can do this.',
    owner_must_transfer: 'You own this workspace. Hand it to another admin first (Settings > Team invites > Make owner), then try again.',
    owner_changed: 'The owner of this workspace changed a moment ago. Reload the page and look again.',
    not_eligible: d => ({ not_admin: 'Only an admin can become the owner.', not_active: 'This person is not active any more.', key_expires: 'This person\'s access runs out on a date. Remove the expiry first.', no_account: 'This person signs in with an access key. The owner must sign in with e-mail and password.' }[d && d.reason] || 'This person cannot become the owner.'),
    bad_login: 'E-mail or password is not right.',
    bad_password: 'That password is not right.',
    wrong_password: 'That password is not right.',
    password_required: 'Type your password.',
    bad_reset: 'That did not work. Check the e-mail address and the recovery code.',
    weak_password: d => ({ too_short: 'Use at least ' + ((d && d.min) || 10) + ' characters.', too_long: 'That password is too long.', same_as_email: 'The password cannot be your e-mail address.', same_as_name: 'The password cannot be your name.', same_as_workspace: 'The password cannot be the workspace name.', same_as_current: 'Pick a password you are not using now.' }[d && d.reason] || 'Pick a stronger password.'),
    invalid_email: 'That e-mail address does not look right.',
    email_taken: 'An account with this e-mail address already exists.',
    invite_invalid: 'This link or e-mail cannot be used.',
    invite_required: 'You need an invite link to sign up.',
    workspace_required: 'Give the workspace a name (2 to 60 characters).',
    no_account: 'This sign-in has no e-mail account.',
    workspace_suspended: 'This workspace is suspended.',
    workspace_deleted: 'This workspace was deleted.',
    forbidden: 'Your key is not allowed to do that.',
    not_found: 'Not found (or not in your team).',
    unauthorized: 'Session ended. Unlock again.',
    admin_only: 'Admins only.',
    invalid_key: 'That key is not valid. Check it and try again.',
    too_many_attempts: d => 'Too many wrong tries. ' + again(d),
    duplicate: 'This channel is already in the vault.',
    invalid_url: 'Paste a YouTube channel link or @handle.',
    youtube_failed: 'Could not read that YouTube channel.',
    no_team: 'Your key has no team.',
    no_2fa: '2FA is not set up on this channel.',
    bad_totp_secret: 'The saved 2FA secret is not valid.',
    invalid_field: 'Unknown field.',
    invalid_status: 'Pick a valid status.',
    invalid_team: 'Pick a valid team.',
    invalid_index: 'That backup code does not exist.',
    name_required: 'Name is required.',
    team_required: 'Pick a team.',
    team_exists: 'A team with that name already exists.',
    team_has_channels: 'Move this team\'s channels first.',
    invalid_color: 'Pick a valid colour.',
    invalid_role: 'Pick a role.',
    invalid_expiry: 'Expiry must be 0–3650 days.',
    cannot_revoke_own_key: 'You cannot revoke the key you are using.',
    nothing_to_change: 'Nothing to save.',
    niche_required: 'Type a niche name first.',
    invalid_url: 'That is not a YouTube channel link.',
    channel_not_found: 'Could not open that channel on YouTube.',
    already_added: 'This channel is already in this niche.',
    too_many_competitors: 'Max 40 competitors per niche.',
    not_enough_data: 'Not enough videos yet. Add more competitors.',
    title_required: 'Type a full title first.',
    team_required: 'Pick a team first.',
    youtube_failed: 'YouTube did not answer. Try again in a minute.',
    ai_not_configured: 'No Claude key is saved for this workspace. An admin can add one in Settings > Integrations.',
    ai_unreachable: 'Could not reach Claude. Try again.',
    ai_failed: 'Claude could not finish. Try again in a minute.',
    ai_timeout: 'The assistant took too long. Try again.',
    ai_empty: d => (d && typeof d.message === 'string' && d.message) || 'No answer came back. Try again.',
    ai_refused: 'Claude declined this one. Try again.',
    ai_too_long: 'Claude ran out of room. Try again.',
    ai_bad_output: 'Claude gave a broken answer. Try again.',
    nexlev_not_connected: 'No NexLev account is connected. An admin can connect one in Settings > Integrations.',
    nexlev_out_of_calls: 'All NexLev accounts are out of free calls this week. Connect one more or wait.',
    nexlev_unreachable: 'NexLev did not answer. Try again in a minute.',
    nexlev_tool_failed: 'NexLev could not do it. Try again later.',
    nexlev_bad_answer: 'NexLev gave a broken answer. Try again.',
    nexlev_slow: 'NexLev is still searching. Press the button again in a few minutes (no extra cost).',
    nexlev_tool_limited: 'NexLev free plan: this search works once a day per account. Connect another account or try tomorrow.',
    nexlev_register_failed: 'Could not register this app with NexLev.',
    rows_required: 'No rows to import.',
    too_many_rows: 'Max 300 rows per import.',
    no_ids: 'Pick at least one channel.',
    refresh_failed: 'YouTube refresh failed.',
    database_error: 'Database error. Try again in a moment.',
    server_error: 'Server error. Try again in a moment.',
    bad_origin: 'Request blocked (wrong origin).',
  };
  function defaultMsg(status) {
    if (status === 0) return 'Network error. Check your connection.';
    if (status === 401) return FRIENDLY.unauthorized;
    if (status === 403) return FRIENDLY.forbidden;
    if (status === 404) return FRIENDLY.not_found;
    if (status === 409) return 'That already exists.';
    if (status === 429) return 'Too many tries. Wait a few minutes.';
    if (status >= 500) return 'Server error. Try again in a moment.';
    return 'Request failed (' + status + ').';
  }
  /** Where the person can fix it: ui.toast(err) and ui.errorState(err) turn this into a button. */
  const HINTS = {
    limit_reached: { label: 'Open Usage', href: '#/settings/usage' },
    no_claude_key: { label: 'Open Integrations', href: '#/settings/integrations' },
    claude_key_refused: { label: 'Open Integrations', href: '#/settings/integrations' },
    ai_not_configured: { label: 'Open Integrations', href: '#/settings/integrations' },
    nexlev_not_connected: { label: 'Open Integrations', href: '#/settings/integrations' },
  };
  function mkErr(status, data) {
    const raw = data && (data.message || data.error);
    const code = data && typeof data.error === 'string' && /^[a-z_]+$/.test(data.error) ? data.error : null;
    let msg = code && Object.prototype.hasOwnProperty.call(FRIENDLY, code) ? FRIENDLY[code] : null;
    if (typeof msg === 'function') { try { msg = msg(data || {}, status); } catch (e) { msg = null; } }
    msg = msg || raw || defaultMsg(status);
    const err = new Error(typeof msg === 'string' ? msg : defaultMsg(status));
    err.status = status; err.code = code; err.data = data;
    if (code && HINTS[code]) err.hint = HINTS[code];
    return err;
  }
  function handle(status, data, path, opts) {
    if (status >= 200 && status < 300) return data == null ? {} : data;
    const err = mkErr(status, data);
    if (status === 401) api._totpKey = null;
    if (status === 401 && !opts.noAuthRedirect && !/\/api\/(login|session|logout|auth\/[a-z-]+)$/.test(path)) {
      if (typeof CV.lock === 'function') CV.lock('expired');
    }
    // A suspended or deleted workspace answers this on every signed-in route: one full-page notice (app.js).
    if (status === 403 && (err.code === 'workspace_suspended' || err.code === 'workspace_deleted') && !opts.noBlockNotice && !/^\/api\/auth\//.test(path)) {
      if (typeof CV.workspaceBlocked === 'function') CV.workspaceBlocked(err.code);
    }
    // No valid license key (lib/license.js): every API call answers 402. One full-page notice (app.js).
    if (status === 402 && data && data.error === 'license_required') {
      if (typeof CV.licenseBlocked === 'function') CV.licenseBlocked(data);
    }
    throw err;
  }
  function withQuery(path, query) {
    if (!query) return path;
    const p = new URLSearchParams();
    Object.keys(query).forEach(k => { const v = query[k]; if (v !== undefined && v !== null && v !== '') p.set(k, v); });
    const s = p.toString();
    return s ? path + (path.includes('?') ? '&' : '?') + s : path;
  }

  async function request(method, path, body, opts) {
    opts = opts || {};
    if (MOCK) return mockRequest(method, path, body, opts);
    let res, data = null;
    try {
      res = await fetch(path, {
        method, credentials: 'same-origin', cache: 'no-store',
        headers: body !== undefined ? { 'Content-Type': 'application/json', 'Accept': 'application/json' } : { 'Accept': 'application/json' },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
    } catch (e) { throw mkErr(0, null); }
    const text = await res.text();
    if (text) { try { data = JSON.parse(text); } catch (e) { data = { error: text.slice(0, 200) }; } }
    if (res.status >= 200 && res.status < 300) data = adapt(method, path, data);
    else if (data && data.retryAfterSec != null && data.retryAfter == null) data.retryAfter = data.retryAfterSec;
    return handle(res.status, data, path, opts);
  }

  /* Real-backend response adapters: give pages one stable shape,
     while keeping every field the server sent. */
  const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  function adapt(method, path, d) {
    if (!d || typeof d !== 'object' || Array.isArray(d)) return d;
    const p = path.split('?')[0];
    // {channel:{...}, stats, recent, alerts, vault} / {channel, changed} -> flat channel with the extras on top
    if (/^\/api\/channels(\/[^/]+(\/refresh)?)?$/.test(p) && d.channel && typeof d.channel === 'object' && !Array.isArray(d.channel)) {
      return Object.assign({}, d.channel, d, { channel: d.channel });
    }
    if (/^\/api\/teams\/?[^/]*$/.test(p) && method !== 'GET' && d.team && typeof d.team === 'object') return Object.assign({}, d.team, d);
    if (/^\/api\/keys\/[^/]+\/revoke$/.test(p) && d.row && typeof d.row === 'object') return Object.assign({}, d.row, d);
    if (p === '/api/teams' && Array.isArray(d.teams)) d.teams.forEach(t => { if (t && t.members == null && t.keys != null) t.members = t.keys; });
    if (p === '/api/alerts' && Array.isArray(d.alerts) && d.total == null) d.total = d.alerts.length;
    if (p === '/api/activity' && d.nextBefore === undefined) d.nextBefore = d.next != null ? d.next : null;
    if (p === '/api/overview' && Array.isArray(d.topGrowing)) d.topGrowing.forEach(c => { if (c && c.growth == null && c.growthPct != null) c.growth = c.growthPct; });
    if (p === '/api/insights') {
      if (Array.isArray(d.months)) d.months = d.months.map(m => { const x = /^(\d{4})-(\d{2})$/.exec(String(m)); return x ? MON[Number(x[2]) - 1] : m; });
      if (d.avgSubsGrowth == null && d.avgSubsGrowthPct != null) d.avgSubsGrowth = d.avgSubsGrowthPct;
    }
    return d;
  }

  const api = {
    mock: MOCK,
    mockRole: MOCK ? mockParam : null,
    demo: DEMO,
    request,
    get: (path, query, opts) => request('GET', withQuery(path, query), undefined, opts),
    post: (path, body, opts) => request('POST', path, body === undefined ? {} : body, opts),
    patch: (path, body, opts) => request('PATCH', path, body || {}, opts),
    put: (path, body, opts) => request('PUT', path, body || {}, opts),
    del: (path, opts) => request('DELETE', path, undefined, opts),
    /** Pull an array out of a list response: accepts a bare array or {key:[...]} / {items} / {rows} / {data}. */
    list(resp, key) {
      if (Array.isArray(resp)) return resp;
      if (!resp || typeof resp !== 'object') return [];
      return resp[key] || resp.items || resp.rows || resp.data || [];
    },
    /** Add friendly texts for error codes of your own pages: CV.api.messages({ my_code: 'Text' | (data, status) => 'Text' }). */
    messages(map) { Object.keys(map || {}).forEach(k => { if (/^[a-z_]+$/.test(k)) FRIENDLY[k] = map[k]; }); },
    /** Reveal one secret field. Handles askKeyBeforeReveal (403 key_required) by asking again once. */
    async reveal(channelId, field) {
      return (await askAndPost('/api/channels/' + encodeURIComponent(channelId) + '/reveal', { field }, { what: 'secrets are', confirmLabel: 'Reveal' })).value;
    },
    /** Current 2FA code: {code, remaining}. */
    // With askKeyBeforeReveal on, the server also wants the proof for 2FA codes. The code refreshes every
    // 30 s, so the confirmed key / password is kept in memory only (never storage) until the page reloads or locks.
    totp(channelId) {
      return askAndPost('/api/channels/' + encodeURIComponent(channelId) + '/totp', {}, { what: '2FA codes are', confirmLabel: 'Show code', remember: true });
    },
    /** Tell the server something was copied (activity log). Never throws. */
    copied: (channelId, field) => api.post('/api/channels/' + encodeURIComponent(channelId) + '/copied', { field }).catch(() => null),
    /** Gmail pool: same reveal / 2FA / copied rules as channels (askKey prompt, confirmed key reused via _totpKey). */
    gmails: {
      url: id => '/api/gmails/' + encodeURIComponent(id),
      async reveal(id, field) {
        return (await askAndPost(api.gmails.url(id) + '/reveal', { field }, { what: 'secrets are', confirmLabel: 'Reveal' })).value;
      },
      totp(id) {
        return askAndPost(api.gmails.url(id) + '/totp', {}, { what: '2FA codes are', confirmLabel: 'Show code', remember: true });
      },
      copied: (id, field) => api.post('/api/gmails/' + encodeURIComponent(id) + '/copied', { field }).catch(() => null),
    },
  };
  CV.api = api;

  /** "Ask again before reveal": the server answers 403 key_required until the body carries proof that the person
   *  at the keyboard is the one who signed in. {ask:'password'} = an e-mail account: its password, sent as
   *  `password`. Otherwise an access-key session: that key, sent as `key`. A wrong one is answered with the same
   *  403 (asked again here, 3 times at most); 429 too_many_attempts ends it with its own message.
   *  The proof lives in memory only (api._totpKey = {field, value}, with o.remember; the name is from the time when
   *  only a key could be asked) and is dropped on lock, sign-out and any 401. */
  async function askAndPost(url, body, o) {
    let proof = o.remember ? api._totpKey || null : null;
    for (let tries = 0; ; tries++) {
      try {
        const r = await api.post(url, proof ? Object.assign({}, body, { [proof.field]: proof.value }) : body);
        if (o.remember && proof) api._totpKey = proof;
        return r;
      } catch (e) {
        if (e.code !== 'key_required' || !CV.ui) throw e;
        if (tries >= 3) { if (proof) e.message = 'That ' + proof.field + ' is not right.'; throw e; }
        if (o.remember) api._totpKey = null;
        const pw = !!(e.data && e.data.ask === 'password');
        const name = pw ? 'password' : 'key';
        const typed = await CV.ui.prompt({
          title: 'Confirm your ' + name,
          message: (proof ? 'That ' + name + ' is not right. ' : '') + 'Your admin asks for your ' + name + ' before ' + o.what + ' shown.',
          label: pw ? 'Password' : 'Access key', type: 'password', trim: !pw, confirmLabel: o.confirmLabel, placeholder: pw ? '' : 'cv_…',
        });
        if (!typed) { const c = new Error('Cancelled'); c.code = 'cancelled'; throw c; }
        proof = { field: name, value: typed };
      }
    }
  }

  /* ======================================================================
     MOCK REGISTRY: every feature ships its own mock routes (js/mock/<feature>.js), checked before the built-in ones.
       CV.mock.register('GET', '/api/finance/entries/:id', req => data | [status, data] | Promise, { public?: true })
       req = { method, path, params: {id}, match, query: URLSearchParams, body, state, me(), isAdmin() }
     Outside mock mode register() does nothing, so a mock file costs one function call.
     ====================================================================== */
  const mockRoutes = [];
  CV.mock = {
    on: MOCK,
    role: MOCK ? mockParam : null,
    register(method, pattern, handler, opts) {
      if (!MOCK || typeof handler !== 'function') return;
      const names = [];
      const re = pattern instanceof RegExp ? pattern : new RegExp('^' + String(pattern).replace(/:(\w+)/g, (m, n) => { names.push(n); return '([^/]+)'; }) + '$');
      mockRoutes.push({ method: String(method).toUpperCase(), re, names, fn: handler, public: !!(opts && opts.public) });
    },
    /** A refusal: return CV.mock.err(409, 'limit_reached', { limit: 'keys', max: 40 }). */
    err: (status, code, extra) => [status, Object.assign({ error: code }, extra || {})],
  };

  /* ======================================================================
     MOCK BACKEND (only used when MOCK is true)
     ====================================================================== */
  if (!MOCK) return;
  console.info('[CV] mock mode:', mockParam);
  // 2026-12-10: ?theme=light|dark, mock mode only (screenshots of both themes; the real app reads localStorage cv.theme).
  try { const th = new URLSearchParams(location.search).get('theme'); if (th === 'light' || th === 'dark') document.documentElement.setAttribute('data-theme', th); } catch (e) { /* ignore */ }

  // Deterministic PRNG so every reload shows the same fleet.
  let seed = 20261118;
  function rnd() { seed |= 0; seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }
  const ri = (a, b) => Math.floor(a + rnd() * (b - a + 1));
  const pick = arr => arr[Math.floor(rnd() * arr.length)];
  function hashStr(s) { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; }
  const DAY = 86400000;
  const now = Date.now();
  const iso = t => new Date(t).toISOString();
  const dayStr = t => new Date(t).toISOString().slice(0, 10);
  const B62 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const randKey = n => { let s = ''; for (let i = 0; i < n; i++) s += B62[Math.floor(Math.random() * 62)]; return s; };
  const clone = o => (o === undefined ? o : JSON.parse(JSON.stringify(o)));
  const slug = s => s.toLowerCase().replace(/&/g, 'and').replace(/[^a-z0-9]+/g, '');

  const PALETTES = [
    ['#2F7F86', '#A8D5C9', '#1E3B3F'], ['#4A3E78', '#E59A73', '#241B3A'], ['#8C5A2B', '#F2C27A', '#3A2412'],
    ['#2E5E3E', '#B7D69A', '#16301F'], ['#7A2E3A', '#F0A07A', '#3A141C'], ['#24456E', '#9EC3E6', '#122238'],
    ['#6A4A7E', '#F3B6A0', '#2E1E3A'], ['#7E3B1F', '#F5B26B', '#3A1A0C'],
  ];
  function sceneSvg(label, pal, w, h) {
    const [c1, c2, c3] = pal;
    const ini = label.split(/[\s&]+/).filter(Boolean).slice(0, 2).map(x => x[0]).join('').toUpperCase();
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${c1}"/><stop offset="1" stop-color="${c2}"/></linearGradient></defs><rect width="${w}" height="${h}" fill="url(#g)"/><circle cx="${w * .68}" cy="${h * .5}" r="${Math.min(w, h) * .16}" fill="#FFE9C9" opacity=".85"/><path d="M0 ${h * .78} L${w * .22} ${h * .52} L${w * .4} ${h * .7} L${w * .62} ${h * .44} L${w} ${h * .76} V${h} H0Z" fill="${c3}" opacity=".9"/><text x="${w / 2}" y="${h * .62}" font-family="Georgia,serif" font-size="${Math.min(w, h) * .34}" font-weight="700" fill="#FFF6EC" text-anchor="middle" opacity=".92">${ini}</text></svg>`;
    return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
  }
  function thumbSvg(title, pal) {
    const [c1, c2] = pal;
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180" viewBox="0 0 320 180"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${c1}"/><stop offset="1" stop-color="${c2}"/></linearGradient></defs><rect width="320" height="180" fill="url(#g)"/><rect x="0" y="120" width="320" height="60" fill="#000" opacity=".28"/><text x="16" y="158" font-family="Arial,sans-serif" font-size="20" font-weight="700" fill="#fff">${title.replace(/[<&>]/g, '').slice(0, 24)}</text><circle cx="160" cy="70" r="24" fill="#fff" opacity=".85"/><path d="M152 58 L172 70 L152 82Z" fill="${c1}"/></svg>`;
    return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
  }

  const TEAMS = [
    { id: 't_falcon', name: 'Falcon', color: '#E07A4F', lead: 'Sam Carter' },
    { id: 't_orion', name: 'Orion', color: '#4FA3A5', lead: 'Maya Brooks' },
    { id: 't_lyra', name: 'Lyra', color: '#C77D9B', lead: 'Felix Grant' },
    { id: 't_atlas', name: 'Atlas', color: '#8E7CC3', lead: 'Sara Lane' },
    { id: 't_nova', name: 'Nova', color: '#E5A445', lead: 'Henry Cole' },
  ].map((t, i) => Object.assign(t, { created_at: iso(now - (300 - i * 40) * DAY) }));
  const teamById = id => TEAMS.find(t => t.id === id);

  // Realistic (fictional) demo uploads: titles + thumbs from scripts/make-demo-thumbs.py
  const DEMO_VIDS = {"calmrivers":["10 Hours of Gentle River Sounds for Deep Sleep","Crystal Clear Mountain Stream in 4K","Rain on the River: 3 Hours to Relax","Hidden Waterfall Nobody Visits"],"urbanmythstv":["The Abandoned Hotel That Never Closed","5 City Legends That Turned Out True","Why Nobody Uses This Subway Station","The Night Bus That Was Never Found"],"quickrecipes":["Chicken Karahi in 20 Minutes","3 Ingredient Dessert Anyone Can Make","Crispy Fries Without a Fryer"],"travelnorth":["Driving the Highest Road in the World","Frozen Lake at -20 Degrees","I Spent 7 Days Alone in the Mountains","Northern Lights From a Tiny Cabin"],"silenttravel":["Walking Through Kyoto at Dawn (No Talking)","A Quiet Day in the Swiss Alps","Rainy Evening in Istanbul","Desert Silence: 24 Hours in Wadi Rum"],"modelrailtown":["My Model Railway Took 5 Years", "Building a Mountain Tunnel", "The Smallest Train Set Ever", "Night Lights on the Layout"],"calmoceansounds":["Ocean Waves for Sleep: 10 Hours","Tropical Beach at Sunset 4K","Gentle Waves on Rocks","Stormy Sea Sounds for Focus"],"sereneforests":["Misty Forest Walk: 4K Relaxation","Birdsong in the Morning Woods","Forest Rain for Deep Focus","Autumn Leaves Falling: 3 Hours"],"mindfulnights":["Fall Asleep in 10 Minutes","Night Rain and Soft Piano","Guided Breathing for Anxiety","Starry Night Sky: 8 Hours"],"peacefulhorizons":["Sunset Over the Ocean: 2 Hours","Golden Hour Meditation","Calm Morning Sunrise 4K","Soft Clouds Drifting by"],"guitarin10":["Your First Song in 10 Minutes", "3 Chords, 100 Songs", "Fingerstyle for Beginners", "Fix Buzzing Strings Fast"],"retrogameshelf":["The Rarest Cartridge I Own", "Fixing a Dead 90s Console", "10 Games Nobody Remembers", "Retro Haul: $50 Box"],"chesscorner":["The Fastest Checkmate in History", "5 Openings Every Beginner Needs", "How a 12-Year-Old Beat a Grandmaster", "Endgames Made Simple"],"streetfoodtrails":["$1 Street Food in Bangkok", "Best Noodles I Ever Ate", "Night Market Food Tour", "Making Dumplings With a Master"],"brickbuilders":["I Built a Whole City From Bricks", "Speed Build: Castle in 1 Hour", "The Rarest Brick Set Ever Made", "Building a Working Brick Train"],"bikefixgarage":["Fix a Flat Tire in 5 Minutes", "Restoring a 1980s Road Bike", "Gears Skipping? Do This", "The $20 Bike Upgrade"],"codeshorts":["Learn Python in 10 Minutes","Build a Website From Scratch","5 VS Code Tricks You Need","JavaScript Explained Simply"],"papercraftstudio":["Easy Origami Crane Step by Step", "Paper Flowers That Look Real", "10 Crafts From One Sheet", "Making a Paper Dragon"],"tinyaquarium":["Building a Tiny Fish Tank", "Shrimp Tank Setup for Beginners", "Why My Fish Keep Hiding", "Aquarium Plants That Never Die"],"coffeelab":["Perfect Latte Art at Home", "Cheap vs Expensive Coffee Beans", "Cold Brew in 3 Steps", "Why Your Espresso Tastes Bitter"],"sleeprain4k":["Heavy Rain on Window: 10 Hours","Thunderstorm Sounds for Sleep","Rain on a Tent in the Forest","Cozy Cabin Rain Night"],"dailystoicclips":["Marcus Aurelius: How to Stay Calm","Stop Caring What Others Think","The Stoic Morning Routine","Seneca on Time: Short Life"],"oceanlofinights":["Lofi Beats by the Ocean: Study Mix","Late Night Coding Lofi","Rainy Lofi for Focus","Chill Beats to Relax"],"puppyschool":["Teach Sit in 5 Minutes", "Stop Puppy Biting Fast", "First Week With a New Puppy", "Leash Walking Made Easy"],"boardgamenight":["Best Board Games for 2 Players", "How to Win at Every Card Game", "Our Top 10 Party Games", "The Game That Ended Friendships"]};
  const RAW = [
    ['Calm Rivers', 'Nature', 0, 'monetized', 1100000], ['Urban Myths TV', 'Mystery', 0, 'monetized', 780000],
    ['Slow Mornings', 'Lifestyle', 0, 'active', 640000], ['Quick Recipes', 'Food', 0, 'monetized', 423000],
    ['Travel North', 'Travel', 0, 'active', 265000], ['Explore Highlands', 'Travel', 1, 'monetized', 2840000],
    ['History in Minutes', 'History', 1, 'monetized', 3910000], ['Night Sky Daily', 'Science', 1, 'active', 1770000],
    ['Silent Travel', 'Travel', 1, 'monetized', 1240000], ['Model Rail Town', 'Hobby', 2, 'strike', 512000],
    ['Calm Ocean Sounds', 'Relaxation', 1, 'monetized', 958000], ['Serene Forests', 'Relaxation', 0, 'active', 188000],
    ['Mindful Nights', 'Relaxation', 2, 'monetized', 377000], ['Peaceful Horizons', 'Relaxation', 1, 'active', 96400],
    ['Guitar in 10', 'Music', 2, 'monetized', 1460000], ['Retro Game Shelf', 'Gaming', 3, 'monetized', 233000],
    ['Chess Corner', 'Games', 3, 'active', 145000], ['Street Food Trails', 'Food', 3, 'paused', 61200],
    ['Brick Builders', 'Hobby', 4, 'monetized', 2210000], ['Bike Fix Garage', 'DIY', 4, 'active', 84500],
    ['Code Shorts', 'Tech', 4, 'sold', 41800], ['Paper Craft Studio', 'Crafts', 2, 'active', 119000],
    ['Tiny Aquarium', 'Pets', 3, 'monetized', 690000], ['Coffee Lab', 'Food', 4, 'banned', 52300],
  ];
  const NO2FA = new Set([4, 13, 20]);
  const CHANNELS = RAW.map((r, i) => {
    const [title, niche, ti, status, subs] = r;
    const pal = PALETTES[i % PALETTES.length];
    const s = slug(title);
    const lastDays = i === 10 || i === 17 ? ri(18, 34) : ri(0, 9);
    const views = Math.round(subs * (60 + rnd() * 220));
    const growth = (rnd() * 9 - 1.2) / 100;
    const spark = []; let v = subs / (1 + growth);
    for (let d = 0; d < 14; d++) { v = v * (1 + growth / 14 + (rnd() - .45) * .004); spark.push(Math.round(v)); }
    spark[13] = subs;
    const has2 = !NO2FA.has(i);
    const backupTotal = has2 ? 10 : 0;
    const backupLeft = has2 ? (i % 7 === 2 ? ri(1, 2) : ri(4, 10)) : 0;
    return {
      id: 'ch_' + String(i + 1).padStart(2, '0'), yt_id: 'UC' + hashStr(title).toString(36).padEnd(8, 'x') + 'Kq' + i,
      handle: '@' + s, title, url: 'https://www.youtube.com/@' + s,
      // Fictional demo logos (public/img/demo); a channel without pictures gets a drawn placeholder.
      avatar: DEMO_VIDS[s] ? 'img/demo/' + s + '.png' : sceneSvg(title, pal, 96, 96), banner: DEMO_VIDS[s] ? 'img/demo/b/' + s + '.jpg' : sceneSvg(title, pal, 1200, 240),
      team_id: TEAMS[ti].id, team_name: TEAMS[ti].name, niche, status, subs, views, videos: ri(40, 900),
      last_upload_at: iso(now - lastDays * DAY - ri(1, 20) * 3600000), spark,
      views28: Math.round(views * (0.03 + rnd() * 0.05)), growth7: Math.round(growth * 1000) / 10,
      gmail: s + '.yt@gmail.com', gmail_hint: s.slice(0, 5) + '****@gmail.com', has_2fa: has2,
      backup_total: backupTotal, backup_left: backupLeft, notes: i === 9 ? 'Strike appeal sent 12 Nov. Do not upload until it clears.' : '',
      secrets_changed_at: iso(now - ri(5, 200) * DAY), refreshed_at: iso(now - ri(1, 20) * 3600000),
      created_by: 'Alex Morgan', created_at: iso(now - ri(30, 600) * DAY), updated_at: iso(now - ri(0, 30) * DAY),
      _pal: pal,
    };
  });

  // 2026-12-10: automatic monetization check (fictional numbers). Chess Corner and Guitar in 10 were just
  // monetized by the check (the celebration), Street Food Trails lost its ads (red pill + alert).
  CHANNELS.forEach((c, i) => {
    const on = c.status === 'monetized', seen = on || c.status === 'active';
    Object.assign(c, {
      mon_state: on ? 'on' : seen ? 'off' : null, mon_ads: seen ? (on ? 3 : 0) : null, mon_checked: seen ? 3 : null,
      mon_checked_at: seen ? iso(now - 2 * 3600000) : null, mon_since: seen ? iso(now - (20 + (i * 13) % 300) * DAY) : null,
      mon_off_streak: on || !seen ? 0 : 3, mon_auto_at: null,
      // 2026-12-10: where the answer came from. Every third checked channel was answered by NexLev (no "x of y").
      mon_src: seen ? (i % 3 === 2 ? 'nexlev' : 'watch') : null,
    });
    if (c.mon_src === 'nexlev') c.mon_ads = c.mon_checked = null;
  });
  const monCh = t => CHANNELS.find(c => c.title === t);
  ['Chess Corner', 'Guitar in 10'].forEach((t, i) => Object.assign(monCh(t), {
    status: 'monetized', mon_state: 'on', mon_ads: 3, mon_checked: 3, mon_src: 'watch', mon_checked_at: iso(now - 2 * 3600000), mon_off_streak: 0,
    mon_since: iso(now - (3 + i * 20) * 3600000), mon_auto_at: iso(now - (3 + i * 20) * 3600000),
  }));
  Object.assign(monCh('Street Food Trails'), {
    status: 'monetized', mon_state: 'off', mon_ads: 0, mon_checked: 3, mon_src: 'watch', mon_checked_at: iso(now - 2 * 3600000), mon_since: iso(now - DAY), mon_off_streak: 2,
  });

  const ALERTS = [];
  let alertSeq = 1;
  CHANNELS.forEach((c, i) => {
    const add = (kind, severity, message, hoursAgo) => ALERTS.push({ id: 'al_' + (alertSeq++), channel_id: c.id, kind, severity, message, created_at: iso(now - hoursAgo * 3600000), handled_at: null });
    if (!c.has_2fa) add('twofa_off', 'danger', '2FA is off on ' + c.title, ri(0, 3) + .25);
    if (c.status === 'strike') add('strike', 'danger', c.title + ' has a community strike', 5);
    if (now - Date.parse(c.last_upload_at) > 14 * DAY) add('no_upload', 'warn', 'No upload on ' + c.title + ' for ' + Math.round((now - Date.parse(c.last_upload_at)) / DAY) + ' days', ri(6, 30));
    if (c.has_2fa && c.backup_left <= 2) add('backup_low', 'info', 'Only ' + c.backup_left + ' backup codes left on ' + c.title, ri(2, 40));
    if (i === 9) add('terminated', 'danger', 'YouTube says this channel is gone or terminated.', 3);
    if (i === 6) add('sub_drop', 'warn', 'Subscribers dropped 6.2% in 7 days on ' + c.title, 0.7);
  });
  {
    const dm = t => new Date(t).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
    ALERTS.push({ id: 'al_' + (alertSeq++), channel_id: monCh('Street Food Trails').id, kind: 'demonetized', severity: 'danger',
      message: 'Ads stopped showing on its 3 newest videos. Checked twice: ' + dm(now - DAY) + ' and ' + dm(now) + '.', created_at: iso(now - 2 * 3600000), handled_at: null });
  }

  const SETTINGS = {
    security: { autoLockMin: 0, askKeyBeforeReveal: false, clipboardClearSec: 30, maxWrongTries: 5 },
    alerts: { noUploadDays: 14, subDropPct: 5, twoFaOff: true, strike: true, demonetized: true },
    gmailRules: { minVideos: 10, dropMaxSubs: 100, dropMaxBestViews: 1000, dropMaxAvgViews: 100, keepMinSubs: 1000, keepMinBestViews: 10000, secureWithinHours: 48, enabled: true },
  };
  const ALL_PERMS = { reveal: true, copy2fa: true, add: true, edit: true, delete: true };
  const KEYS = [
    { id: 'k_admin', name: 'Alex Morgan', role: 'admin', team_id: null, perms: ALL_PERMS, key_last4: 'Q7xa', created_days: 210, used_hours: 0.05, city: 'London' },
    { id: 'k_admin2', name: 'Jordan (ops)', role: 'admin', team_id: null, perms: ALL_PERMS, key_last4: 'mP2d', created_days: 120, used_hours: 30, city: 'London' },
    { id: 'k_falcon_sam', name: 'Sam Carter', role: 'team', team_id: 't_falcon', perms: { reveal: true, copy2fa: true, add: true, edit: true, delete: false }, key_last4: 'F4lc', created_days: 90, used_hours: 2, city: 'Toronto' },
    { id: 'k_falcon_zoe', name: 'Zoe Hart', role: 'team', team_id: 't_falcon', perms: { reveal: false, copy2fa: true, add: false, edit: false, delete: false }, key_last4: 'z9Rt', created_days: 60, used_hours: 20, city: 'Toronto' },
    { id: 'k_orion_maya', name: 'Maya Brooks', role: 'team', team_id: 't_orion', perms: { reveal: true, copy2fa: true, add: true, edit: true, delete: false }, key_last4: 'Or1n', created_days: 80, used_hours: 0.3, city: 'Berlin' },
    { id: 'k_orion_owen', name: 'Owen Reed', role: 'team', team_id: 't_orion', perms: { reveal: true, copy2fa: true, add: false, edit: false, delete: false }, key_last4: 'u8Kd', created_days: 44, used_hours: 6, city: 'Berlin' },
    { id: 'k_lyra_felix', name: 'Felix Grant', role: 'team', team_id: 't_lyra', perms: { reveal: true, copy2fa: true, add: true, edit: true, delete: true }, key_last4: 'Ly7a', created_days: 70, used_hours: 1, city: 'Austin' },
    { id: 'k_atlas_sara', name: 'Sara Lane', role: 'team', team_id: 't_atlas', perms: { reveal: true, copy2fa: true, add: true, edit: true, delete: false }, key_last4: 'At5s', created_days: 65, used_hours: 50, city: 'Sydney' },
    { id: 'k_nova_henry', name: 'Henry Cole', role: 'team', team_id: 't_nova', perms: { reveal: true, copy2fa: true, add: false, edit: true, delete: false }, key_last4: 'Nv3h', created_days: 50, used_hours: 9, city: 'London' },
    { id: 'k_old_intern', name: 'Intern (summer)', role: 'team', team_id: 't_nova', perms: { reveal: false, copy2fa: true, add: false, edit: false, delete: false }, key_last4: 'iN0x', created_days: 150, used_hours: 1900, city: 'London', revoked_days: 70 },
    { id: 'k_contract', name: 'Editor contract', role: 'team', team_id: 't_lyra', perms: { reveal: false, copy2fa: false, add: false, edit: false, delete: false }, key_last4: 'cT4e', created_days: 100, used_hours: 800, city: 'Dublin', expired_days: 10 },
  ].map(k => ({
    id: k.id, name: k.name, role: k.role, team_id: k.team_id, team_name: k.team_id ? teamById(k.team_id).name : null,
    key_last4: k.key_last4, perms: k.perms, created_at: iso(now - k.created_days * DAY),
    expires_at: k.expired_days ? iso(now - k.expired_days * DAY) : (k.role === 'team' ? iso(now + 90 * DAY) : null),
    revoked_at: k.revoked_days ? iso(now - k.revoked_days * DAY) : null,
    last_used_at: iso(now - k.used_hours * 3600000), last_used_ip: '203.0.113.' + ri(1, 254), last_used_city: k.city,
  }));
  const keyStatus = k => (k.revoked_at ? 'revoked' : (k.expires_at && Date.parse(k.expires_at) < Date.now() ? 'expired' : 'active'));

  const ACTIONS = ['login', 'reveal_password', 'view_2fa', 'copy_gmail', 'copy_password', 'copy_totp', 'edit', 'reveal_backup_codes', 'login_failed', 'add', 'refresh', 'key_create'];
  const ACTIVITY = [];
  for (let i = 0; i < 140; i++) {
    const k = pick(KEYS.filter(x => !x.revoked_at));
    const pool = k.team_id ? CHANNELS.filter(c => c.team_id === k.team_id) : CHANNELS;
    const ch = pick(pool);
    const action = i % 23 === 5 ? 'login_failed' : pick(ACTIONS);
    const noCh = /^login|key_create/.test(action);
    ACTIVITY.push({
      id: 'ac_' + (1000 - i), at: iso(now - (i * 37 + ri(1, 30)) * 60000 - (i > 60 ? DAY : 0)),
      key_id: action === 'login_failed' ? null : k.id, key_name: action === 'login_failed' ? 'Unknown key' : k.name,
      team_id: k.team_id, team_name: k.team_name, action,
      channel_id: noCh ? null : ch.id, channel_title: noCh ? null : ch.title,
      ip: '203.0.113.' + ri(1, 254), city: pick(['London', 'Toronto', 'Berlin', 'Sydney', 'Dubai']),
      ua: pick(['Chrome 131 · Windows', 'Safari · iPhone', 'Edge · Windows', 'Chrome · Android']),
      detail: action === 'edit' ? 'notes, status' : (action === 'key_create' ? 'team key for ' + (k.team_name || 'admin') : ''),
    });
  }
  ACTIVITY.sort((a, b) => b.at.localeCompare(a.at));

  // ---------- mock session state ----------
  const SESS = {
    admin: { id: 'k_admin', name: 'Alex Morgan', role: 'admin', team_id: null, team_name: null, perms: ALL_PERMS },
    team: { id: 'k_falcon_sam', name: 'Sam Carter', role: 'team', team_id: 't_falcon', team_name: 'Falcon', perms: KEYS[2].perms },
  };
  const state = {
    authed: !/^(login|setup|join|reset)$/.test(mockParam), who: mockParam === 'team' ? 'team' : 'admin', fails: 0, lockUntil: 0,
    setup: mockParam === 'setup',                                     // GET /api/auth/config answers setup: true (js/mock/account.js)
    blocked: mockParam === 'suspended' ? 'workspace_suspended' : null, // every signed-in route answers 403 with this code
  };
  const me = () => SESS[state.who];
  const isAdmin = () => me().role === 'admin';
  /* Mock switches shared by every password-checked route and the owner rules (lib/routes/):
       &owner=other   the signed-in admin is NOT the owner (the second admin is) · &owner=none  the workspace has no owner
       &acct=key      an access-key session · &fail=keylogin  the same for the password checks only
       &fail=exports  the three downloads answer 429 limit_reached (limit "exports")
     Typed into a password box: "wrong" = 403 wrong_password, "locked" = 429 too_many_attempts (retryAfterSec),
     "busy" = 503 try_again; anything else passes. */
  let mockQs; try { mockQs = new URLSearchParams(location.search); } catch (e) { mockQs = new URLSearchParams(''); }
  const mockFail = k => String(mockQs.get('fail') || '').split(',').indexOf(k) >= 0;
  state.ownerKeyId = mockQs.get('owner') === 'other' ? 'k_admin2' : mockQs.get('owner') === 'none' ? null : 'k_admin';
  state.exportsToday = 0;
  const isOwner = () => state.authed && state.ownerKeyId === me().id;
  /** The "type your password again" check (lib/routes/ section 3). Null = passed. */
  function pwGate(b) {
    if (mockFail('keylogin') || mockQs.get('acct') === 'key') return err(403, 'password_login_required');
    const pw = b && b.password;
    if (typeof pw !== 'string' || !pw) return err(400, 'password_required');
    if (/busy/i.test(pw)) return err(503, 'try_again');
    if (/locked/i.test(pw)) return err(429, 'too_many_attempts', { limit: 'passwordTries', max: 5, retryAfterSec: 540 });
    if (/wrong/i.test(pw)) { log('password_check_failed', null, 'account'); return err(403, 'wrong_password'); }
    return null;
  }
  /** One counter of 3 downloads a day for the backup, the older export and the workspace export. Null = one taken. */
  function takeExport() {
    if (mockFail('exports') || state.exportsToday >= 3) return err(429, 'limit_reached', { limit: 'exports', max: 3, retryAfterSec: 3600 });
    state.exportsToday++;
    return null;
  }
  const scopedAll = () => (isAdmin() ? CHANNELS : CHANNELS.filter(c => c.team_id === me().team_id));
  const scoped = () => scopedAll().filter(c => !c.archived_at && !c.wasted_at);   // archived / in waste (2026-12-10): out of every list, total, alert and rank
  const inScope = id => scopedAll().find(c => c.id === id);
  /** reveal / 2FA / copy stamp "last opened by" (the server throttles this to once per 5 min per key) */
  function touchAccess(c) { c.last_access_at = iso(Date.now()); c.last_access_by_name = me().name; c.last_access_city = 'London'; }
  const chTitle = id => (CHANNELS.find(c => c.id === id) || {}).title || '';

  function publicChannel(c) {
    const o = clone(c); delete o._pal; delete o.gmail; delete o.url; delete o.backup_total; delete o.growth7;
    o.team_name = (teamById(c.team_id) || {}).name || null;
    return o;
  }
  function openAlerts(scope) {
    const ids = new Set(scope.map(c => c.id));
    const sev = { danger: 0, warn: 1, info: 2 };
    return ALERTS.filter(a => !a.handled_at && ids.has(a.channel_id))
      .sort((a, b) => (sev[a.severity] - sev[b.severity]) || b.created_at.localeCompare(a.created_at))
      .map(a => { const c = CHANNELS.find(x => x.id === a.channel_id) || {}; return Object.assign({}, a, { channel_title: c.title, channel_avatar: c.avatar, channel_handle: c.handle, channel_url: c.handle, team_name: c.team_name }); });
  }
  function totpFor(id) {
    const t = Date.now() / 1000;
    const win = Math.floor(t / 30);
    return { code: String(hashStr(id + ':' + win) % 1000000).padStart(6, '0'), remaining: 30 - Math.floor(t % 30) };
  }
  function log(action, channel, detail) {
    const k = me();
    ACTIVITY.unshift({ id: 'ac_' + Date.now() + Math.floor(Math.random() * 99), at: iso(Date.now()), key_id: k.id, key_name: k.name, team_id: k.team_id, team_name: k.team_name, action, channel_id: channel ? channel.id : null, channel_title: channel ? channel.title : null, ip: '127.0.0.1', city: 'London', ua: 'Mock browser', detail: detail || '' });
  }
  function heatmapFor(scope) {
    const out = []; const base = scope.length / CHANNELS.length;
    for (let d = 181; d >= 0; d--) {
      const t = now - d * DAY; const wd = new Date(t).getDay();
      const h = hashStr('hm' + d);
      const season = 0.6 + 0.5 * Math.sin(d / 26);
      out.push({ day: dayStr(t), count: Math.round(((h % 9) + (wd === 0 || wd === 6 ? 0 : 3)) * season * base * 1.4) });
    }
    return out;
  }
  function err(status, error, extra) { return [status, Object.assign({ error }, extra || {})]; }
  /** askKeyBeforeReveal in the mock. The demo people are e-mail accounts, so the PASSWORD is asked
   *  (403 key_required {ask:'password'}); any text passes, "wrong" is refused, 5 refusals answer 429. */
  function askAgain(b) {
    if (!SETTINGS.security.askKeyBeforeReveal) return null;
    const typed = b && (b.password || b.key);
    if (typed && !/wrong/i.test(typed)) { state.pwFails = 0; return null; }
    if (typed && (state.pwFails = (state.pwFails || 0) + 1) >= 5) { state.pwFails = 0; return err(429, 'too_many_attempts', { retryAfterSec: 600 }); }
    return err(403, 'key_required', { ask: 'password' });
  }
  const ADMIN_ONLY = err(403, 'forbidden');

  // ---------- routes ----------
  const R = [];
  const on = (method, pattern, fn) => R.push({ method, re: new RegExp('^' + pattern.replace(/:(\w+)/g, '([^/]+)') + '$'), fn });

  on('GET', '/api/session', () => (state.authed ? { authed: true, key: clone(me()), settings: clone(SETTINGS.security) } : { authed: false }));
  on('POST', '/api/login', (m, q, b) => {
    const key = String((b && b.key) || '').trim();
    if (state.lockUntil > Date.now()) return err(429, 'too_many_attempts', { retryAfterSec: Math.ceil((state.lockUntil - Date.now()) / 1000) });
    if (key.length < 6 || /wrong/i.test(key)) {
      state.fails++;
      if (state.fails >= 5) { state.lockUntil = Date.now() + 10 * 60000; state.fails = 0; return err(429, 'too_many_attempts', { retryAfterSec: 600 }); }
      return err(401, 'That key is not valid.');
    }
    state.fails = 0; state.authed = true; state.who = /^cv_tm_/.test(key) || /team/i.test(key) ? 'team' : 'admin';
    log('login');
    return { authed: true, key: clone(me()), settings: clone(SETTINGS.security) };
  });
  on('POST', '/api/logout', () => { state.authed = false; return { ok: true }; });

  on('GET', '/api/overview', (m, q) => {
    // Admin-only ?team=<id> (Team detail page): numbers for that team only, leaderboard still every team + teamRank.
    const forTeam = isAdmin() && q && q.get('team') && teamById(q.get('team')) ? q.get('team') : null;
    const sc = forTeam ? scoped().filter(c => c.team_id === forTeam) : scoped();
    const stored = openAlerts(sc);
    const alerts = forTeam ? stored.slice() : stored.concat(gmVirtualAlerts());
    const wk = c => Math.round((c.views28 || 0) * (0.18 + (hashStr('wk' + c.id) % 20) / 100)); // views gained this week
    const live = CHANNELS.filter(c => !c.archived_at && !c.wasted_at);
    const boardFor = (days) => TEAMS.map(t => {
      const tc = live.filter(c => c.team_id === t.id);
      const f = days / 28;
      return { id: t.id, name: t.name, color: t.color, channels: tc.length, views: Math.round(tc.reduce((s, c) => s + (days === 7 ? wk(c) : (c.views28 || 0) * f), 0)), subs: Math.round(tc.reduce((s, c) => s + (c.subs || 0) * 0.0007 * days, 0)), uploads: tc.reduce((s, c) => s + Math.round(((hashStr(c.id) % 5) + 1) * days / 7), 0) };
    }).filter(t => t.channels).sort((a, b) => b.views - a.views);
    const board = { day: boardFor(1), week: boardFor(7), month: boardFor(30) };
    const weekList = sc.map(c => ({ id: c.id, title: c.title, avatar: c.avatar, handle: c.handle, subs: c.subs, views: wk(c) })).sort((a, b) => b.views - a.views);
    const monthTop = sc.slice().sort((a, b) => b.views28 - a.views28)[0];
    const sum = (arr, k) => arr.reduce((s, c) => s + (c[k] || 0), 0);
    const res = {
      channels: sc.length, subs: sum(sc, 'subs'), views28: sum(sc, 'views28'),
      monetized: sc.filter(c => c.status === 'monetized').length,
      needsAttention: alerts.length, uploadsWeek: sc.reduce((s, c) => s + (hashStr(c.id) % 5) + (c.status === 'paused' ? 0 : 1), 0),
      subsDelta28: Math.round(sum(sc, 'subs') * 0.021),
      openAlerts: alerts.slice(0, 5),
      topGrowing: sc.slice().sort((a, b) => b.growth7 - a.growth7).slice(0, 5).map(c => ({ id: c.id, title: c.title, avatar: c.avatar, subs: c.subs, growth: c.growth7, team_name: c.team_name })),
      heatmap: heatmapFor(sc),
    };
    const rk = ranks(sc);
    res.topRanked = sc.filter(c => rk[c.id].rank).sort((a, b) => rk[a.id].rank - rk[b.id].rank).slice(0, 5).map(c => ({ id: c.id, title: c.title, avatar: c.avatar, rank: rk[c.id].rank, rankScore: rk[c.id].rankScore, team_name: c.team_name }));
    res.suggestions = { drop: stored.filter(a => a.kind === 'gmail_drop_suggest').length, keep: stored.filter(a => a.kind === 'gmail_keep_suggest').length };
    res.gmails = forTeam ? { assigned: GMAILS.filter(g => g.team_id === forTeam && g.status === 'assigned').length, unsecured: GMAILS.filter(g => g.team_id === forTeam && GM_ACTIVE.has(g.status) && !g.secured).length, pendingRequest: null } : gmOverview();
    const nuDays = Number(SETTINGS.alerts.noUploadDays) || 14;
    res.noUpload = { days: nuDays, count: sc.filter(c => !c.archived_at && c.status !== 'banned' && c.status !== 'sold' && c.status !== 'paused' && c.last_upload_at && now - Date.parse(c.last_upload_at) > nuDays * DAY).length };
    res.mon = { // 2026-12-10: the three monetization rows of "Needs you"
      lost: stored.filter(a => a.kind === 'demonetized').length, lostAt: (stored.find(a => a.kind === 'demonetized') || {}).created_at || null,
      week: sc.filter(c => c.status === 'monetized' && c.mon_auto_at && now - Date.parse(c.mon_auto_at) < 7 * DAY).length,
      ready: sc.filter(c => c.status === 'active' && c.subs >= 1000 && c.mon_state !== 'on').length,
    };
    res.alertKinds = alerts.reduce((o, a) => ((o[a.kind] = (o[a.kind] || 0) + 1), o), {});
    res.teamBoard = board;
    res.topChannel = { week: weekList[0] ? clone(weekList[0]) : null, month: monthTop ? { id: monthTop.id, title: monthTop.title, avatar: monthTop.avatar, views: monthTop.views28 } : null };
    res.viewsWeek = weekList.reduce((s, c) => s + c.views, 0);
    res.topWeek = weekList.filter(c => c.views > 0).slice(0, 5);
    res.channelUploads = sc.map(c => ({ id: c.id, title: c.title, uploads: ((hashStr(c.id) % 5) + 1) * 4 - (c.status === 'paused' ? 4 : 0) })).filter(c => c.uploads > 0).sort((a, b) => b.uploads - a.uploads).slice(0, 8);
    if (forTeam) {
      res.teamRank = {};
      ['day', 'week', 'month'].forEach(p => { const i = board[p].findIndex(t => t.id === forTeam); res.teamRank[p] = i < 0 ? null : { rank: i + 1, of: board[p].length }; });
      return res;
    }
    if (isAdmin()) {
      // 2026-12-10: "N channels moved to waste this week" (admin's "Needs you")
      const wk7 = CHANNELS.filter(c => c.wasted_at && !c.archived_at && Date.now() - Date.parse(c.wasted_at) < 7 * DAY);
      const per = {}; wk7.forEach(c => { per[c.team_id] = (per[c.team_id] || 0) + 1; });
      res.waste = { week: wk7.length, teams: Object.keys(per).map(id => ({ id, name: (teamById(id) || {}).name || 'No team', count: per[id] })).sort((a, b) => b.count - a.count) };
      res.teamsCount = TEAMS.length;
      res.teams = TEAMS.map(t => {
        const tc = CHANNELS.filter(c => c.team_id === t.id && !c.wasted_at);
        return { id: t.id, name: t.name, color: t.color, lead: t.lead, members: KEYS.filter(k => k.team_id === t.id && keyStatus(k) === 'active').length, channels: tc.length, subs: sum(tc, 'subs'), views28: sum(tc, 'views28'), activity: 50 + (hashStr(t.id) % 45) };
      }).sort((a, b) => b.activity - a.activity);
    } else {
      const t = teamById(me().team_id);
      res.team = clone(t);
    }
    return res;
  });

  on('GET', '/api/channels', (m, q) => {
    const wasted = () => scopedAll().filter(c => c.wasted_at && !c.archived_at);
    const isWaste = q.get('waste') === '1';
    let list = (q.get('archived') === '1' ? scopedAll().filter(c => c.archived_at) : isWaste ? wasted() : scoped()).slice();
    const s = (q.get('q') || '').toLowerCase();
    if (s) list = list.filter(c => (c.title + ' ' + c.handle + ' ' + c.gmail_hint + ' ' + (c.gmail || '') + ' ' + c.niche + ' ' + c.team_name).toLowerCase().includes(s));
    if (q.get('team')) list = list.filter(c => c.team_id === q.get('team'));
    if (q.get('status')) list = list.filter(c => c.status === q.get('status'));
    if (q.get('niche')) list = list.filter(c => c.niche === q.get('niche'));
    const sort = q.get('sort') || 'subs';
    const sorters = { subs: (a, b) => b.subs - a.subs, views: (a, b) => b.views28 - a.views28, title: (a, b) => a.title.localeCompare(b.title), recent: (a, b) => b.last_upload_at.localeCompare(a.last_upload_at), added: (a, b) => b.created_at.localeCompare(a.created_at) };
    const rk = ranks(scoped());
    sorters.rank = (a, b) => ((rk[a.id] || {}).rank || 1e9) - ((rk[b.id] || {}).rank || 1e9);
    list.sort(isWaste && !q.get('sort') ? (a, b) => String(b.wasted_at).localeCompare(String(a.wasted_at)) : sorters[sort] || sorters.subs);
    return { channels: list.map(c => Object.assign(publicChannel(c), rk[c.id], { gmail_id: (GMAILS.find(g => g.channel_id === c.id && g.status !== 'free') || {}).id || null })), total: list.length,
      activeCount: scoped().length, wasteCount: wasted().length };
  });
  on('POST', '/api/channels/preview', (m, q, b) => {
    const url = String((b && b.url) || '');
    if (!/youtube\.com|youtu\.be|^@/.test(url)) return err(400, 'Paste a YouTube channel link or @handle.');
    const name = (url.match(/@([\w.-]+)/) || [, 'New Channel'])[1].replace(/[._-]/g, ' ');
    const title = name.replace(/\b\w/g, x => x.toUpperCase());
    return { yt_id: 'UCmock' + randKey(16), handle: '@' + slug(title), title, avatar: sceneSvg(title, PALETTES[3], 96, 96), banner: sceneSvg(title, PALETTES[3], 1200, 240), subs: 12400, views: 980000, videos: 64, url };
  });
  on('POST', '/api/channels/bulk', (m, q, b) => {
    const ids = (b && b.ids) || [];
    if (b.action === 'move' && !isAdmin()) return ADMIN_ONLY;
    let n = 0;
    ids.forEach(id => { const c = inScope(id); if (!c) return; n++; if (b.action === 'move' && b.team_id) { c.team_id = b.team_id; c.team_name = teamById(b.team_id).name; } if (b.action === 'status' && b.status) c.status = b.status; });
    return { updated: n };
  });
  on('POST', '/api/channels', (m, q, b) => {
    if (!me().perms.add) return ADMIN_ONLY;
    const url = String((b && b.url) || '');
    if (!url) return err(400, 'Channel link is required.');
    const dupe = CHANNELS.find(c => url.toLowerCase().includes(c.handle.slice(1)));
    if (dupe) return err(409, 'This channel is already in the vault.', { id: dupe.id });
    const title = ((url.match(/@([\w.-]+)/) || [, 'New Channel'])[1]).replace(/[._-]/g, ' ').replace(/\b\w/g, x => x.toUpperCase());
    const team_id = isAdmin() ? (b.team_id || TEAMS[0].id) : me().team_id;
    const sec = b.secrets || {};
    const c = {
      id: 'ch_' + randKey(6), yt_id: 'UCmock' + randKey(16), handle: '@' + slug(title), title, url,
      avatar: sceneSvg(title, PALETTES[5], 96, 96), banner: sceneSvg(title, PALETTES[5], 1200, 240),
      team_id, team_name: teamById(team_id).name, niche: b.niche || 'General', status: b.status || 'active',
      subs: 12400, views: 980000, videos: 64, last_upload_at: iso(now - 2 * DAY), spark: Array(14).fill(12400), views28: 41000, growth7: 0,
      gmail: sec.gmail || '', gmail_hint: sec.gmail ? sec.gmail.slice(0, 5) + '****@' + (sec.gmail.split('@')[1] || 'gmail.com') : '',
      has_2fa: !!sec.totp_secret, backup_total: (sec.backup_codes || []).length, backup_left: (sec.backup_codes || []).length,
      notes: b.notes || '', secrets_changed_at: iso(Date.now()), refreshed_at: iso(Date.now()), created_by: me().name, created_at: iso(Date.now()), updated_at: iso(Date.now()), _pal: PALETTES[5],
    };
    CHANNELS.unshift(c); log('add', c);
    if (b.gmail_id && !gmUseForChannel(b.gmail_id, c)) { CHANNELS.shift(); return err(400, 'That Gmail is not assigned to this team.'); }
    return [201, publicChannel(c)];
  });
  on('GET', '/api/channels/:id', (m) => {
    const c = inScope(m[1]); if (!c) return err(404, 'not_found');
    const o = publicChannel(c);
    const stats = []; let s = c.subs; let v = c.views * 0.82; let vid = c.videos - 14;
    for (let d = 89; d >= 0; d--) { s = c.subs / Math.pow(1 + c.growth7 / 100, d / 7) * (1 + (hashStr(c.id + d) % 100 - 50) / 200000); v += c.views28 / 28 * (0.6 + (hashStr('v' + c.id + d) % 80) / 100); if (d % 6 === 0) vid++; stats.push({ day: dayStr(now - d * DAY), subs: Math.round(d === 0 ? c.subs : s), views: Math.round(d === 0 ? c.views : v), videos: Math.min(vid, c.videos) }); }
    o.stats = stats;
    o.url = c.url;
    const dv = DEMO_VIDS[slug(c.title)];
    o.recent = dv ? dv.map((title, i) => ({ id: 'v' + hashStr(c.id + i).toString(36), title, thumb: 'img/demo/v/' + slug(c.title) + '-' + i + '.jpg', views: Math.round(c.views28 / (2.2 + i * 1.3)), published: iso(Date.parse(c.last_upload_at) - i * 3.5 * DAY) }))
      : [0, 1, 2, 3].map(i => { const t = ['Top 10 moments', 'Full story explained', "You won't believe this", 'Behind the scenes'][i]; return { id: 'v' + hashStr(c.id + i).toString(36), title: c.title + ' · ' + t, thumb: thumbSvg(t, PALETTES[(i + 2) % PALETTES.length]), views: Math.round(c.views28 / (3 + i * 1.7)), published: iso(Date.parse(c.last_upload_at) - i * 3.5 * DAY) }; });
    o.alerts = openAlerts([c]);
    const rk = ranks(scoped());
    o.audit = { added_by_name: c.created_by || null, added_at: c.created_at || null, secrets_changed_by_name: c.secrets_changed_by_name || null, secrets_changed_at: c.secrets_changed_at || null,
      last_access_by_name: c.last_access_by_name || null, last_access_at: c.last_access_at || null, last_access_city: c.last_access_city || null, archived_by_name: c.archived_by_name || null };
    Object.assign(o, rk[c.id] || { rank: null, rankScore: null }, { rankTotal: rk._total, rankOf: rk._total, gmail_id: (GMAILS.find(g => g.channel_id === c.id && g.status !== 'free') || {}).id || null });
    o.vault = { gmail: c.gmail, has_password: true, recovery_email_hint: 'rec****@outlook.com', recovery_phone_hint: '+1 5** *** **' + String(hashStr(c.id) % 90 + 10), has_2fa: c.has_2fa, backup_total: c.backup_total, backup_left: c.backup_left, other_labels: c.status === 'monetized' ? ['AdSense', 'Facebook page'] : ['Facebook page'] };
    return o;
  });
  on('PATCH', '/api/channels/:id', (m, q, b) => {
    const c = inScope(m[1]); if (!c) return err(404, 'not_found');
    if (!me().perms.edit) return ADMIN_ONLY;
    if (b.team_id && b.team_id !== c.team_id) { if (!isAdmin()) return ADMIN_ONLY; c.team_id = b.team_id; c.team_name = teamById(b.team_id).name; }
    if (b.gmail_id && !gmUseForChannel(b.gmail_id, c)) return err(400, 'That Gmail is not assigned to this team.');
    ['niche', 'status', 'notes'].forEach(k => { if (b[k] !== undefined) c[k] = b[k]; });
    if (b.secrets) {
      if (b.secrets.gmail) { c.gmail = b.secrets.gmail; c.gmail_hint = b.secrets.gmail.slice(0, 5) + '****@' + (b.secrets.gmail.split('@')[1] || ''); }
      if (b.secrets.totp_secret !== undefined) c.has_2fa = !!b.secrets.totp_secret;
      if (Array.isArray(b.secrets.backup_codes)) { c.backup_total = b.secrets.backup_codes.length; c.backup_left = b.secrets.backup_codes.filter(x => !x.used).length; }
      if (b.secrets.password || b.secrets.totp_secret !== undefined || Array.isArray(b.secrets.backup_codes)) { c.secrets_changed_at = iso(Date.now()); c.secrets_changed_by_name = me().name; }
    }
    c.updated_at = iso(Date.now());
    log('edit', c, Object.keys(b).concat(b.secrets ? Object.keys(b.secrets).map(k => 'secrets.' + k) : []).filter(k => k !== 'secrets').join(', '));
    return publicChannel(c);
  });
  on('DELETE', '/api/channels/:id', (m) => {
    const c = inScope(m[1]); if (!c) return err(404, 'not_found');
    if (!isAdmin()) return ADMIN_ONLY;
    if (!c.archived_at) return err(409, 'archive_first');
    CHANNELS.splice(CHANNELS.indexOf(c), 1); log('delete', c);
    return { ok: true };
  });
  const archOut = c => ({ id: c.id, title: c.title, team_id: c.team_id, archived_at: c.archived_at || null, archived_by: c.archived_by || null, archive_reason: c.archive_reason || null });
  on('POST', '/api/channels/:id/archive', (m, q, b) => {
    const c = inScope(m[1]); if (!c) return err(404, 'not_found');
    if (!me().perms.delete) return ADMIN_ONLY;
    if (c.archived_at) return err(409, 'already_archived');
    const reason = String((b && b.reason) || '').slice(0, 300);
    Object.assign(c, { archived_at: iso(Date.now()), archived_by: me().id, archived_by_name: me().name, archive_reason: reason || null });
    ALERTS.forEach(a => { if (a.channel_id === c.id && !a.handled_at) a.handled_at = iso(Date.now()); });
    log('archive', c, reason); return { channel: archOut(c) };
  });
  on('POST', '/api/channels/:id/unarchive', (m) => {
    const c = inScope(m[1]); if (!c) return err(404, 'not_found');
    if (!me().perms.delete) return ADMIN_ONLY;
    if (!c.archived_at) return err(409, 'not_archived');
    Object.assign(c, { archived_at: null, archived_by: null, archived_by_name: null, archive_reason: null });
    log('unarchive', c); return { channel: archOut(c) };
  });
  // 2026-12-10: waste / bring back. Any key, own scope, no permission flag; kept in memory like everything here.
  const wasteOut = c => ({ id: c.id, title: c.title, team_id: c.team_id, wasted_at: c.wasted_at || null, wasted_by: c.wasted_by || null, wasted_by_name: c.wasted_by_name || null, waste_reason: c.waste_reason || null });
  on('POST', '/api/channels/:id/waste', (m, q, b) => {
    const c = inScope(m[1]); if (!c) return err(404, 'not_found');
    if (c.archived_at) return err(409, 'archived');
    if (c.wasted_at) return err(409, 'already_wasted');
    const reason = String((b && b.reason) || '').trim().slice(0, 200);
    Object.assign(c, { wasted_at: iso(Date.now()), wasted_by: me().id, wasted_by_name: me().name, waste_reason: reason || null });
    ALERTS.forEach(a => { if (a.channel_id === c.id && !a.handled_at) a.handled_at = iso(Date.now()); });
    log('waste', c, reason); return { channel: wasteOut(c) };
  });
  on('POST', '/api/channels/:id/unwaste', (m) => {
    const c = inScope(m[1]); if (!c) return err(404, 'not_found');
    if (c.archived_at) return err(409, 'archived');
    if (!c.wasted_at) return err(409, 'not_wasted');
    const reason = c.waste_reason || '';
    Object.assign(c, { wasted_at: null, wasted_by: null, wasted_by_name: null, waste_reason: null });
    log('unwaste', c, reason); return { channel: wasteOut(c) };
  });
  on('POST', '/api/channels/:id/reveal', (m, q, b) => {
    const c = inScope(m[1]); if (!c) return err(404, 'not_found');
    if (!me().perms.reveal) return ADMIN_ONLY;
    const ask = askAgain(b); if (ask) return ask;
    const h = hashStr(c.id);
    const values = {
      password: 'Vt!' + h.toString(36).slice(0, 5) + '#' + (h % 97) + 'Qe',
      recovery_email: 'recovery.' + slug(c.title).slice(0, 8) + '@outlook.com',
      recovery_phone: '+1 55' + String(h % 100).padStart(2, '0') + ' ' + String(h % 10000000).padStart(7, '0'),
      backup_codes: Array.from({ length: c.backup_total }, (_, i) => ({ code: String(hashStr(c.id + 'b' + i) % 100000000).padStart(8, '0').replace(/(\d{4})(\d{4})/, '$1 $2'), used: i >= c.backup_left })),
      other: [{ label: 'Facebook page', user: slug(c.title) + '.fb@gmail.com', password: 'Fb!' + (h % 9999) + 'page' }].concat(c.status === 'monetized' ? [{ label: 'AdSense', user: c.gmail, password: 'Ad$' + (h % 99999) }] : []),
    };
    const field = b && b.field;
    if (!(field in values)) return err(400, 'Unknown field.');
    log('reveal_' + field, c); touchAccess(c);
    return { value: values[field] };
  });
  on('POST', '/api/channels/:id/totp', (m, q, b) => {
    { const ask = askAgain(b); if (ask) return ask; }
    const c = inScope(m[1]); if (!c) return err(404, 'not_found');
    if (!me().perms.copy2fa) return ADMIN_ONLY;
    if (!c.has_2fa) return err(400, '2FA is not set up on this channel.');
    touchAccess(c);
    return totpFor(c.id);
  });
  on('POST', '/api/channels/:id/copied', (m, q, b) => { const c = inScope(m[1]); if (!c) return err(404, 'not_found'); log('copy_' + ((b && b.field) || 'value'), c); touchAccess(c); return { ok: true }; });
  on('POST', '/api/channels/:id/backup-used', (m, q, b) => {
    const c = inScope(m[1]); if (!c) return err(404, 'not_found');
    if (!me().perms.edit) return ADMIN_ONLY;
    c.backup_left = Math.max(0, c.backup_left - 1); return { ok: true, backup_left: c.backup_left, index: b && b.index };
  });
  on('POST', '/api/channels/:id/refresh', (m) => {
    const c = inScope(m[1]); if (!c) return err(404, 'not_found');
    c.refreshed_at = iso(Date.now()); c.subs += ri(10, 900); log('refresh', c); return publicChannel(c);
  });

  // 2026-12-10: celebration. Once per page load; add ?nocelebrate to the address to skip it (screen recordings).
  let celebrated = false;
  on('GET', '/api/celebrate', () => {
    let skip = celebrated;
    try { if (new URLSearchParams(location.search).has('nocelebrate')) skip = true; } catch (e) { /* ignore */ }
    celebrated = true;
    if (skip) return { channels: [] };
    return { channels: scoped().filter(c => c.mon_auto_at).sort((a, b) => b.mon_auto_at.localeCompare(a.mon_auto_at)).slice(0, 10)
      .map(c => ({ id: c.id, title: c.title, avatar: c.avatar, team_name: c.team_name, subs: c.subs, at: c.mon_auto_at })) };
  });
  on('POST', '/api/celebrate/seen', () => { celebrated = true; return { ok: true }; });

  on('GET', '/api/alerts', (m, q) => { let a = openAlerts(scoped()).concat(gmVirtualAlerts()); if (q.get('kind')) a = a.filter(x => x.kind === q.get('kind')); return { alerts: a, total: a.length }; });
  on('POST', '/api/alerts/:id/handle', (m) => {
    const a = ALERTS.find(x => x.id === m[1]); if (!a || !inScope(a.channel_id)) return err(404, 'not_found');
    a.handled_at = iso(Date.now()); return { ok: true };
  });

  on('GET', '/api/insights', () => {
    const sc = scoped();
    const months = []; for (let i = 5; i >= 0; i--) { const d = new Date(); d.setDate(1); d.setMonth(d.getMonth() - i); months.push(d.toLocaleString('en', { month: 'short' })); }
    const teams = isAdmin() ? TEAMS : [teamById(me().team_id)];
    const series = teams.map(t => { const tc = sc.filter(c => c.team_id === t.id); const base = tc.reduce((s, c) => s + c.views28, 0); return { team_id: t.id, name: t.name, color: t.color, values: months.map((_, i) => Math.round(base * (0.62 + i * 0.07 + (hashStr(t.id + i) % 20) / 100))) }; });
    const statusCounts = {}; ['active', 'monetized', 'strike', 'sold', 'banned', 'paused'].forEach(s => { statusCounts[s] = sc.filter(c => c.status === s).length; });
    const niche = {}; sc.forEach(c => { niche[c.niche] = (niche[c.niche] || 0) + 1; });
    return {
      months, viewsByTeam: series, statusCounts,
      top5: sc.slice().sort((a, b) => b.views28 - a.views28).slice(0, 5).map(c => ({ id: c.id, title: c.title, avatar: c.avatar, team_name: c.team_name, views28: c.views28, subs: c.subs })),
      nicheMix: Object.keys(niche).map(k => ({ niche: k, count: niche[k] })).sort((a, b) => b.count - a.count),
      avgSubsGrowth: Math.round(sc.reduce((s, c) => s + c.growth7, 0) / Math.max(1, sc.length) * 10) / 10,
    };
  });

  on('GET', '/api/teams', () => {
    if (!isAdmin()) return ADMIN_ONLY;
    return { teams: TEAMS.map(t => { const tc = CHANNELS.filter(c => c.team_id === t.id && !c.wasted_at); return Object.assign(clone(t), { members: KEYS.filter(k => k.team_id === t.id && keyStatus(k) === 'active').length, channels: tc.length, subs: tc.reduce((s, c) => s + c.subs, 0), views28: tc.reduce((s, c) => s + c.views28, 0) }); }) };
  });
  on('POST', '/api/teams', (m, q, b) => {
    if (!isAdmin()) return ADMIN_ONLY;
    if (!b.name) return err(400, 'Team name is required.');
    if (TEAMS.some(t => t.name.toLowerCase() === b.name.toLowerCase())) return err(409, 'A team with that name exists.');
    const t = { id: 't_' + slug(b.name) + randKey(3), name: b.name, color: b.color || '#4FA3A5', lead: b.lead || '', created_at: iso(Date.now()) };
    TEAMS.push(t); return [201, t];
  });
  on('PATCH', '/api/teams/:id', (m, q, b) => { if (!isAdmin()) return ADMIN_ONLY; const t = teamById(m[1]); if (!t) return err(404, 'not_found'); ['name', 'color', 'lead'].forEach(k => { if (b[k] !== undefined) t[k] = b[k]; }); CHANNELS.forEach(c => { if (c.team_id === t.id) c.team_name = t.name; }); return t; });
  on('DELETE', '/api/teams/:id', (m) => {
    if (!isAdmin()) return ADMIN_ONLY; const t = teamById(m[1]); if (!t) return err(404, 'not_found');
    if (CHANNELS.some(c => c.team_id === t.id)) return err(409, 'Move this team\'s channels first.');
    TEAMS.splice(TEAMS.indexOf(t), 1); return { ok: true };
  });

  on('GET', '/api/keys', () => (isAdmin() ? { keys: KEYS.map(k => Object.assign(clone(k), { status: keyStatus(k) })) } : ADMIN_ONLY));
  on('POST', '/api/keys', (m, q, b) => {
    if (!isAdmin()) return ADMIN_ONLY;
    if (!b.name) return err(400, 'Name is required.');
    const role = b.role === 'admin' ? 'admin' : 'team';
    if (role === 'team' && !teamById(b.team_id)) return err(400, 'Pick a team.');
    const raw = (role === 'admin' ? 'cv_ad_' : 'cv_tm_') + randKey(24);
    const row = { id: 'k_' + randKey(6), name: b.name, role, team_id: role === 'team' ? b.team_id : null, team_name: role === 'team' ? teamById(b.team_id).name : null, key_last4: raw.slice(-4), perms: role === 'admin' ? ALL_PERMS : Object.assign({ reveal: false, copy2fa: true, add: false, edit: false, delete: false }, b.perms || {}), created_at: iso(Date.now()), expires_at: b.expiresDays ? iso(Date.now() + b.expiresDays * DAY) : null, revoked_at: null, last_used_at: null, last_used_ip: null, last_used_city: null };
    KEYS.unshift(row); log('key_create', null, row.name);
    return [201, { key: raw, row: Object.assign(clone(row), { status: 'active' }) }];
  });
  on('PATCH', '/api/keys/:id', (m, q, b) => {
    if (!isAdmin()) return ADMIN_ONLY; const k = KEYS.find(x => x.id === m[1]); if (!k) return err(404, 'not_found');
    b = b || {}; const changed = [];
    if (k.id === state.ownerKeyId && !isOwner()) return err(403, 'owner_only');
    if (k.id === state.ownerKeyId && (b.expiresDays !== undefined ? Number(b.expiresDays) > 0 : !!b.expires_at)) return err(409, 'owner_must_transfer');
    if (b.role !== undefined && b.role !== k.role) return err(400, 'cannot_change_role');
    if (b.perms !== undefined && k.id === me().id) return err(400, 'cannot_edit_own_perms');
    if (b.team_id !== undefined && k.role === 'admin') return err(400, 'admin_key_has_no_team');
    if (b.name !== undefined) { const nm = String(b.name).trim().slice(0, 60); if (!nm) return err(400, 'Name is required.'); if (nm !== k.name) { k.name = nm; changed.push('name'); } }
    if (b.team_id !== undefined && b.team_id !== k.team_id) { if (!teamById(b.team_id)) return err(400, 'invalid_team'); k.team_id = b.team_id; k.team_name = teamById(b.team_id).name; changed.push('team_id'); }
    if (b.perms !== undefined && k.role !== 'admin') { k.perms = Object.assign({}, k.perms, b.perms); changed.push('perms'); }
    if (b.expiresDays !== undefined || b.expires_at !== undefined) {
      const at = b.expiresDays !== undefined ? (Number(b.expiresDays) ? iso(Date.now() + Number(b.expiresDays) * DAY) : null) : b.expires_at;
      if (at && Date.parse(at) < Date.now()) return err(400, 'expiry_in_past');
      if (at !== k.expires_at) { k.expires_at = at; changed.push('expires_at'); }
    }
    if (changed.length) log('key_edit', null, k.name + ': ' + changed.join(','));
    return { row: Object.assign(clone(k), { status: keyStatus(k) }), changed };
  });
  on('POST', '/api/keys/:id/revoke', (m) => {
    if (!isAdmin()) return ADMIN_ONLY; const k = KEYS.find(x => x.id === m[1]); if (!k) return err(404, 'not_found');
    if (k.id === state.ownerKeyId && !isOwner()) return err(403, 'owner_only');
    if (k.id === state.ownerKeyId) return err(409, 'owner_must_transfer');
    if (k.id === me().id) return err(400, 'cannot_revoke_own_key');
    k.revoked_at = iso(Date.now()); log('key_revoke', null, k.name); return Object.assign(clone(k), { status: 'revoked' });
  });

  on('GET', '/api/activity', (m, q) => {
    if (!isAdmin()) return ADMIN_ONLY;
    let a = ACTIVITY.slice();
    if (q.get('team')) a = a.filter(x => x.team_id === q.get('team'));
    if (q.get('action')) a = a.filter(x => x.action === q.get('action') || x.action.startsWith(q.get('action')));
    const grp = { reveals: /^(gmail_)?reveal_|^view_(gmail_)?2fa$/, copies: /^(gmail_)?copy_/, deletes: /delete/ }[q.get('group')];
    if (grp) a = a.filter(x => grp.test(x.action));
    if (q.get('before')) a = a.filter(x => x.at < q.get('before'));
    const limit = Math.min(200, Number(q.get('limit')) || 50);
    const page = a.slice(0, limit);
    const today = dayStr(Date.now());
    return {
      items: page, nextBefore: a.length > limit ? page[page.length - 1].at : null,
      summary: { revealsToday: ACTIVITY.filter(x => x.at.startsWith(today) && /^(gmail_)?reveal_|^view_(gmail_)?2fa$/.test(x.action)).length, activeKeys: KEYS.filter(k => keyStatus(k) === 'active').length, blockedToday: ACTIVITY.filter(x => x.at.startsWith(today) && x.action === 'login_failed').length },
    };
  });

  on('POST', '/api/import', (m, q, b) => {
    if (!isAdmin()) return ADMIN_ONLY;
    const rows = (b && b.rows) || [];
    if (rows.length > 300) return err(400, 'Max 300 rows per import.');
    let created = 0, updated = 0, skipped = 0; const errors = [];
    const upd = b.mode === 'update';
    rows.forEach((r, i) => {
      if (!r.url) { errors.push({ row: i, error: 'Missing channel link' }); return; }
      const ex = CHANNELS.find(c => r.url.toLowerCase().includes(c.handle.slice(1)));
      if (ex) {
        if (upd) {
          const f = ['password', 'totp_secret', 'backup_codes', 'recovery_email', 'recovery_phone', 'notes', 'team', 'niche', 'status'].filter(k => r[k]);
          if (!f.length) { skipped++; return; }
          if (r.niche) ex.niche = r.niche; if (r.status) ex.status = r.status; if (r.notes) ex.notes = r.notes; if (r.totp_secret) ex.has_2fa = true;
          if (r.password || r.totp_secret || r.backup_codes) { ex.secrets_changed_at = iso(Date.now()); ex.secrets_changed_by_name = me().name; }
          updated++; log('edit', ex, f.join(',') + ' (import)'); return;
        }
        if (b.skipDuplicates !== false) { skipped++; return; } errors.push({ row: i, error: 'Duplicate channel' }); return;
      }
      created++;
    });
    return { created, updated, skipped, errors };
  });

  on('GET', '/api/settings', () => clone(SETTINGS));
  on('PUT', '/api/settings', (m, q, b) => {
    if (!isAdmin()) return ADMIN_ONLY;
    if (b.security) {
      // lib/routes/ + lib/handler.js weakerSecurity(): a change that weakens protection needs the password,
      // and switching askKeyBeforeReveal off is for the owner alone.
      const cur = SETTINGS.security, nx = Object.assign({}, cur, b.security);
      const looser = (x, y) => x !== y && x !== 0 && (y === 0 || y > x);
      const askOff = cur.askKeyBeforeReveal === true && nx.askKeyBeforeReveal !== true;
      const weaker = [];
      if (askOff) weaker.push('askKeyBeforeReveal on -> off');
      if (looser(Number(cur.autoLockMin) || 0, Number(nx.autoLockMin) || 0)) weaker.push('autoLockMin ' + cur.autoLockMin + ' -> ' + nx.autoLockMin);
      if (Number(nx.maxWrongTries) > Number(cur.maxWrongTries)) weaker.push('maxWrongTries ' + cur.maxWrongTries + ' -> ' + nx.maxWrongTries);
      if (weaker.length) {
        if (askOff && !isOwner()) return err(403, 'owner_only');
        const no = pwGate(b); if (no) return no;
        log('security_weakened', null, weaker.join('; '));
      }
    }
    if (b.security) Object.assign(SETTINGS.security, b.security);
    if (b.alerts) Object.assign(SETTINGS.alerts, b.alerts);
    if (b.gmailRules) Object.assign(SETTINGS.gmailRules, b.gmailRules);
    log('settings', null, Object.keys(b).join(', '));
    return clone(SETTINGS);
  });
  on('POST', '/api/refresh-batch', () => { if (!isAdmin()) return ADMIN_ONLY; CHANNELS.slice(0, 8).forEach(c => { c.refreshed_at = iso(Date.now()); }); return { refreshed: 8, failed: 0, remaining: Math.max(0, CHANNELS.length - 8) }; });

  /* ======================================================================
     Gmail pool (mock): pool, team assignment, requests, suggestions, ranking, secured flags
     ====================================================================== */
  const GM_FIRST = ['alex', 'bella', 'carl', 'dana', 'eli', 'faye', 'gus', 'hana', 'ivan', 'jade', 'kai', 'lana', 'milo', 'nora', 'omar', 'pia', 'quinn', 'rosa', 'sam', 'tess', 'uri', 'vera', 'wade', 'zoe'];
  const GM_LAST = ['adams', 'baker', 'clark', 'davis', 'evans', 'foster', 'green', 'hayes', 'irwin', 'jones', 'kelly', 'lewis'];
  const GM_BATCHES = [['Seller A · 18 Nov', 0], ['Seller B · 11 Nov', 7], ['Bulk 300 · 2 Nov', 16], ['Old stock · Oct', 35]];
  const GM_WASTE = ['Disabled', 'Phone verify', 'No views', 'Verify loop', 'Disabled', 'No views', 'No views (auto rule)'];
  const GM_KEEP = ['Getting views', 'Monetized', 'Getting views (auto rule)'];
  const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const b32of = s => { let h = hashStr(s), o = ''; for (let i = 0; i < 16; i++) { o += B32[h % 32]; h = Math.imul(h ^ (h >>> 13), 2654435761) >>> 0; } return o; };
  const gmHint = e => e.slice(0, 5) + '****@' + (e.split('@')[1] || 'gmail.com');
  const GMAILS = [], GM_SEC = {}, GM_ORIG = {}, GM_HISTORY = {}, SMALL_STATS = {};
  let gmSeq = 0;
  function gmCodes(seed, n, left) { return Array.from({ length: n }, (_, i) => ({ code: String(hashStr(seed + 'b' + i) % 100000000).padStart(8, '0').replace(/(\d{4})(\d{4})/, '$1 $2'), used: i >= left })); }
  function gmNew(status, team_id, extra) {
    const i = ++gmSeq, hh = hashStr('gm' + i);
    const email = GM_FIRST[hh % GM_FIRST.length] + '.' + GM_LAST[(hh >>> 5) % GM_LAST.length] + (1000 + hh % 9000) + '@gmail.com';
    const b = status === 'free' ? GM_BATCHES[i % 3] : GM_BATCHES[1 + (hh >>> 9) % 3];
    const created = now - (b[1] + (hh % 4)) * DAY - (hh % 20) * 3600000;
    const has2 = i % 9 !== 4;
    const left = has2 ? 10 : 0;
    const g = {
      id: 'gm_' + String(i).padStart(3, '0'), email, email_hint: gmHint(email), status, team_id: team_id || null, channel_id: null,
      has_2fa: has2, backup_left: left, batch: b[0], source: 'import', notes: '', waste_reason: null, good_reason: null,
      assigned_at: team_id ? iso(Math.min(now - 3 * 3600000, created + (1 + hh % 3) * DAY)) : null, used_at: null, decided_at: null,
      created_at: iso(created), updated_at: iso(created), secured: false, security: { password: false, twofa: false, codes: false, recovery: false }, secured_at: null,
    };
    Object.assign(g, extra || {});
    const sec = {
      password: 'Sl!' + hh.toString(36).slice(0, 6) + (hh % 89), totp_secret: has2 ? b32of(g.id) : '',
      backup_codes: gmCodes(g.id, left, left), recovery_email: GM_FIRST[(hh >>> 3) % GM_FIRST.length] + '.rec' + (hh % 97) + '@outlook.com',
      recovery_phone: hh % 3 ? '+1 55' + String(hh % 100).padStart(2, '0') + ' ' + String(hh % 10000000).padStart(7, '0') : '',
    };
    GM_SEC[g.id] = sec; GM_ORIG[g.id] = clone(sec);
    GMAILS.push(g); return g;
  }
  const codesKey = arr => (arr || []).map(c => (typeof c === 'string' ? c : c.code)).join('|');
  function gmSecure(g, who) {
    const s = GM_SEC[g.id], o = GM_ORIG[g.id];
    const was = g.secured;
    g.security = {
      password: !!s.password && s.password !== o.password,
      twofa: !!s.totp_secret && s.totp_secret !== o.totp_secret,
      codes: (s.backup_codes || []).length > 0 && codesKey(s.backup_codes) !== codesKey(o.backup_codes),
      recovery: (!!s.recovery_email || !!s.recovery_phone) && (s.recovery_email !== o.recovery_email || s.recovery_phone !== o.recovery_phone),
    };
    g.secured = g.security.password && g.security.twofa && g.security.codes;
    if (g.secured && !was) { g.secured_at = iso(Date.now()); if (who) log('gmail_secured', null, g.email); }
    if (!g.secured) g.secured_at = null;
    g.has_2fa = !!s.totp_secret; g.backup_left = (s.backup_codes || []).filter(c => !c.used).length;
  }
  /** Simulate the team changing some secrets (flags: p = password, t = 2FA, c = codes, r = recovery). */
  function gmChange(g, flags) {
    const s = GM_SEC[g.id];
    if (flags.includes('p')) s.password = 'Tm#' + hashStr(g.id + 'np').toString(36).slice(0, 7);
    if (flags.includes('t')) s.totp_secret = b32of(g.id + 'new');
    if (flags.includes('c')) s.backup_codes = gmCodes(g.id + 'new', 10, 8);
    if (flags.includes('r')) s.recovery_email = 'team.' + g.id + '@outlook.com';
    gmSecure(g);
    if (g.secured) g.secured_at = iso(Date.parse(g.assigned_at || g.created_at) + 20 * 3600000);
  }
  // Small new channels (low views) so the drop rule has something to suggest.
  function mkSmall(title, ti, subs, videos, avg, best) {
    const s = slug(title), pal = PALETTES[(ti + 3) % PALETTES.length];
    const c = {
      id: 'ch_s' + (CHANNELS.length + 1), yt_id: 'UCsmall' + hashStr(title).toString(36), handle: '@' + s, title, url: 'https://www.youtube.com/@' + s,
      avatar: 'img/demo/' + s + '.png', banner: DEMO_VIDS[s] ? 'img/demo/b/' + s + '.jpg' : sceneSvg(title, pal, 1200, 240), team_id: TEAMS[ti].id, team_name: TEAMS[ti].name,
      niche: 'Relaxation', status: 'active', subs, views: avg * videos, videos, last_upload_at: iso(now - 2 * DAY), spark: Array(14).fill(subs),
      views28: avg * 8, growth7: 0.4, gmail: '', gmail_hint: '', has_2fa: true, backup_total: 10, backup_left: 9, notes: '',
      secrets_changed_at: iso(now - 20 * DAY), refreshed_at: iso(now - 3 * 3600000), created_by: 'Alex Morgan', created_at: iso(now - 45 * DAY), updated_at: iso(now - DAY), _pal: pal,
    };
    SMALL_STATS[c.id] = { avgViews: avg, bestViews: best };
    CHANNELS.push(c); return c;
  }
  function chStats(c) {
    if (SMALL_STATS[c.id]) return SMALL_STATS[c.id];
    const h = hashStr(c.id + 'rk');
    const avg = Math.max(5, Math.round(c.views28 / (6 + h % 10)));
    return { avgViews: avg, bestViews: Math.round(avg * (2 + (h % 30) / 10)) };
  }
  /** rank map for a scope: id -> {rank, rankScore, avgViews, bestViews}; _total = ranked count */
  function ranks(scope) {
    const lg = v => Math.log10(1 + Math.max(0, v || 0));
    const rows = scope.filter(c => (c.videos || 0) >= 3).map(c => {
      const s = chStats(c);
      const raw = 0.40 * Math.min(1, lg(s.avgViews) / 5.5) + 0.25 * Math.min(1, lg(c.views28) / 7.5) + 0.20 * Math.min(1, lg(c.subs) / 6.8) + 0.15 * Math.max(0, Math.min(1, ((c.growth7 || 0) + 1) / 9));
      return { id: c.id, score: Math.round(raw * 100), s };
    }).sort((a, b) => b.score - a.score);
    const map = { _total: rows.length };
    rows.forEach((r, i) => { map[r.id] = { rank: i + 1, rankScore: r.score, avgViews: r.s.avgViews, bestViews: r.s.bestViews }; });
    scope.forEach(c => { if (!map[c.id]) map[c.id] = Object.assign({ rank: null, rankScore: null }, chStats(c)); });
    return map;
  }

  // ----- pool: 142 free · 38 with teams · 12 kept · 210 wasted · 3 retired -----
  for (let i = 0; i < 142; i++) gmNew('free');
  const teamChs = tid => CHANNELS.filter(c => c.team_id === tid);
  const WITH = { t_falcon: [8, 3], t_orion: [6, 4], t_lyra: [4, 3], t_atlas: [3, 3], t_nova: [2, 2] };
  const smallFor = {
    t_falcon: [mkSmall('Sleep Rain 4K', 0, 34, 12, 38, 410), mkSmall('Daily Stoic Clips', 0, 61, 14, 72, 880)],
    t_orion: [mkSmall('Ocean Lofi Nights', 1, 18, 11, 21, 240)], t_lyra: [mkSmall('Puppy School', 2, 92, 15, 55, 640)],
  };
  const noGmailSmall = mkSmall('Board Game Night', 3, 40, 10, 31, 300);
  const DROP = [], KEEP = [];
  Object.keys(WITH).forEach((tid, ti) => {
    const [nA, nU] = WITH[tid];
    for (let k = 0; k < nA; k++) {
      const g = gmNew('assigned', tid);
      if (k % 4 === 1) gmChange(g, 'p'); else if (k % 4 === 2) gmChange(g, 'pt');
      if (k === 0 && tid === 't_falcon') g.notes = 'Phone asked on first login — try again tomorrow.';
    }
    const smalls = smallFor[tid] || [];
    const big = teamChs(tid).filter(c => c.status !== 'monetized' && !SMALL_STATS[c.id]);
    for (let k = 0; k < nU; k++) {
      const ch = smalls[k] || (k === smalls.length ? big[0] : null);
      const g = gmNew('in_use', tid, { channel_id: ch ? ch.id : null });
      g.used_at = iso(Math.min(now - 3600000, Date.parse(g.assigned_at) + 2 * DAY));
      gmChange(g, k % 3 === 2 ? 'pc' : 'ptcr');
      if (ch && SMALL_STATS[ch.id]) DROP.push([g, ch]); else if (ch && (tid === 't_falcon' || tid === 't_orion')) KEEP.push([g, ch]);
    }
  });
  const monet = CHANNELS.filter(c => c.status === 'monetized');
  for (let i = 0; i < 12; i++) {
    const c = monet[i % monet.length];
    const g = gmNew('kept', c.team_id, { channel_id: c.id, good_reason: GM_KEEP[i % GM_KEEP.length] });
    g.used_at = iso(Date.parse(g.assigned_at) + DAY); g.decided_at = iso(Math.min(now - 3600000, Date.parse(g.used_at) + (12 + i) * DAY));
    gmChange(g, i === 5 ? 'pt' : 'ptcr');
  }
  for (let i = 0; i < 210; i++) {
    const tid = TEAMS[i % TEAMS.length].id;
    const g = gmNew('wasted', tid, { waste_reason: GM_WASTE[i % GM_WASTE.length] });
    g.decided_at = iso(Math.min(now - 3600000, Date.parse(g.assigned_at) + (1 + i % 9) * DAY));
    if (i % 3 === 0) gmChange(g, 'pt');
  }
  for (let i = 0; i < 3; i++) gmNew('retired', null, { waste_reason: 'Sold back to seller' });
  // edit history on a few Falcon Gmails
  GMAILS.filter(g => g.team_id === 't_falcon' && g.status === 'in_use').forEach((g, i) => {
    GM_HISTORY[g.id] = [
      { id: 'gh_' + g.id + '_1', at: iso(Date.parse(g.used_at) - 3 * 3600000), key_id: 'k_falcon_sam', key_name: 'Sam Carter', fields: ['password', 'totp_secret'], old: { password: GM_ORIG[g.id].password, totp_secret: GM_ORIG[g.id].totp_secret } },
      i === 0 ? { id: 'gh_' + g.id + '_2', at: iso(Date.parse(g.used_at) - 2 * 3600000), key_id: 'k_falcon_sam', key_name: 'Sam Carter', fields: ['backup_codes', 'recovery_email'], old: { backup_codes: GM_ORIG[g.id].backup_codes, recovery_email: GM_ORIG[g.id].recovery_email } } : null,
    ].filter(Boolean).reverse();
  });
  // suggestions (alerts) for linked channels + one channel without a Gmail
  const sugMsg = (c, s) => c.videos + ' videos, ' + c.subs + ' subs, best video ' + ui0(s.bestViews) + ' views';
  function ui0(n) { return Number(n).toLocaleString('en-US'); }
  DROP.forEach(([g, c], i) => ALERTS.push({ id: 'al_' + (alertSeq++), channel_id: c.id, gmail_id: g.id, gmail_email: g.email, kind: 'gmail_drop_suggest', severity: 'warn', message: sugMsg(c, SMALL_STATS[c.id]) + ' — drop this Gmail?', created_at: iso(now - (4 + i * 7) * 3600000), handled_at: null }));
  ALERTS.push({ id: 'al_' + (alertSeq++), channel_id: noGmailSmall.id, gmail_id: null, kind: 'gmail_drop_suggest', severity: 'warn', message: sugMsg(noGmailSmall, SMALL_STATS[noGmailSmall.id]) + ' — drop this channel?', created_at: iso(now - 30 * 3600000), handled_at: null });
  KEEP.forEach(([g, c], i) => { const s = chStats(c); ALERTS.push({ id: 'al_' + (alertSeq++), channel_id: c.id, gmail_id: g.id, gmail_email: g.email, kind: 'gmail_keep_suggest', severity: 'info', message: c.videos + ' videos, ' + ui0(c.subs) + ' subs, best video ' + ui0(s.bestViews) + ' views — keep this Gmail?', created_at: iso(now - (9 + i * 5) * 3600000), handled_at: null }); });
  // Virtual Gmail-pool alerts, computed per request like lib/gmails.js gmailAlerts(): not stored, cannot be handled.
  function gmVirtualAlerts() {
    const out = [], t = Date.now(), hrs = Number(SETTINGS.gmailRules && SETTINGS.gmailRules.secureWithinHours) || 48;
    if (isAdmin()) {
      const free = gmFreeCount();
      if (GMAILS.length && free < 10) out.push({ id: 'gmail_pool_low', kind: 'gmail_pool_low', severity: 'info', message: 'Gmail pool low: ' + free + ' free', created_at: iso(t), channel_id: null, virtual: true, free });
      GM_REQ.filter(r => r.status === 'pending').forEach(r => { const tm = teamById(r.team_id) || {}; out.push({ id: 'gmail_request:' + r.id, kind: 'gmail_request', severity: 'info', message: (tm.name || 'A team') + ' requests ' + r.count + ' Gmail' + (r.count === 1 ? '' : 's'), created_at: r.created_at, channel_id: null, virtual: true, request_id: r.id, team_id: r.team_id, team_name: tm.name || null, count: r.count, note: r.note || '' }); });
    }
    gmScope().filter(g => GM_ACTIVE.has(g.status) && !g.secured && g.assigned_at && t - Date.parse(g.assigned_at) > hrs * 3600000).slice(0, 300).forEach(g => {
      const age = t - Date.parse(g.assigned_at), h = Math.floor(age / 3600000);
      const ago = h < 48 ? h + ' hour' + (h === 1 ? '' : 's') : Math.floor(h / 24) + ' days';
      out.push({ id: 'gmail_unsecured:' + g.id, kind: 'gmail_unsecured', severity: 'warn', message: 'Not secured ' + ago + ' after assign: password ' + (g.security.password ? '✓' : '✗') + ' · 2FA ' + (g.security.twofa ? '✓' : '✗') + ' · codes ' + (g.security.codes ? '✓' : '✗'),
        created_at: iso(Date.parse(g.assigned_at) + hrs * 3600000), channel_id: g.channel_id || null, virtual: true, gmail_id: g.id, email_hint: g.email_hint || g.email, team_id: g.team_id, team_name: (teamById(g.team_id) || {}).name || null });
    });
    const sev = { danger: 0, warn: 1, info: 2 };
    return out.sort((a, b) => (sev[a.severity] - sev[b.severity]) || String(b.created_at).localeCompare(String(a.created_at)));
  }
  // A few archived channels (sold / banned) + "last opened" stamps for the audit line
  CHANNELS.filter(c => !GMAILS.some(g => g.channel_id === c.id) && !ALERTS.some(a => a.channel_id === c.id && /suggest/.test(a.kind))).slice(-2).forEach((c, i) => {
    Object.assign(c, { archived_at: iso(now - (3 + i * 9) * DAY), archived_by: 'k_admin', archived_by_name: 'Alex Morgan', archive_reason: i ? 'Banned' : 'Sold' });
  });
  // 2026-12-10: three fictional channels already in waste (Waste tab + the Overview row)
  [['Paper Craft Studio', 4, 217, 'Henry Cole', 2 / 24, 'niche not working'], ['Retro Game Shelf', 4, 94, 'Henry Cole', 3, ''], ['Tiny Aquarium', 3, 131, 'Sara Lane', 9, 'no time this month']].forEach(w => {
    const c = mkSmall(w[0], w[1], w[2], 9, 24, 180);
    Object.assign(c, { avatar: '', niche: 'Hobbies', last_upload_at: iso(now - (26 + w[4] * 5) * DAY), wasted_at: iso(now - w[4] * DAY), wasted_by: w[1] === 4 ? 'k_nova_henry' : 'k_atlas_sara', wasted_by_name: w[3], waste_reason: w[5] || null });
  });
  CHANNELS.slice(0, 12).forEach((c, i) => { c.last_access_at = iso(now - (2 + i * 5) * 3600000); c.last_access_by_name = ['Sam Carter', 'Nina Park', 'Alex Morgan'][i % 3]; c.last_access_city = ['London', 'Toronto', 'Berlin'][i % 3]; c.secrets_changed_by_name = ['Nina Park', 'Sam Carter'][i % 2]; });

  const GM_REQ = [
    { id: 'gr_1', team_id: 't_orion', count: 10, note: 'New calm-sleep niche, 10 channels this week', status: 'pending', requested_by: 'k_orion', requested_by_name: 'Maya Brooks', assigned: 0, created_at: iso(now - 3 * 3600000) },
    { id: 'gr_2', team_id: 't_falcon', count: 10, note: 'Shorts batch for December', status: 'pending', requested_by: 'k_falcon_sam', requested_by_name: 'Sam Carter', assigned: 0, created_at: iso(now - 26 * 3600000) },
    { id: 'gr_3', team_id: 't_lyra', count: 5, note: '', status: 'approved', requested_by_name: 'Felix Grant', decided_by_name: 'Alex Morgan', assigned: 5, decided_at: iso(now - 3 * DAY), created_at: iso(now - 4 * DAY) },
    { id: 'gr_4', team_id: 't_nova', count: 15, note: 'Two new niches', status: 'partial', requested_by_name: 'Henry Cole', decided_by_name: 'Alex Morgan', assigned: 9, decided_at: iso(now - 6 * DAY), created_at: iso(now - 7 * DAY) },
    { id: 'gr_5', team_id: 't_atlas', count: 20, note: '', status: 'rejected', requested_by_name: 'Sara Lane', decided_by_name: 'Alex Morgan', reject_reason: 'Use the 3 you have first', assigned: 0, decided_at: iso(now - 9 * DAY), created_at: iso(now - 10 * DAY) },
  ];
  const gmScope = () => (isAdmin() ? GMAILS : GMAILS.filter(g => g.team_id === me().team_id && g.status !== 'free' && g.status !== 'retired'));
  const gmFind = id => gmScope().find(g => g.id === id);
  const GM_ACTIVE = new Set(['assigned', 'in_use', 'kept']);
  function gmPublic(g, rk) {
    const o = clone(g);
    o.team_name = g.team_id ? (teamById(g.team_id) || {}).name || null : null;
    const c = g.channel_id ? CHANNELS.find(x => x.id === g.channel_id) : null;
    o.channel_title = c ? c.title : null; o.channel_avatar = c ? c.avatar : null; o.views28 = c ? c.views28 : null;
    const r = c && rk ? rk[c.id] : null;
    o.rank = r ? r.rank : null; o.rankScore = r ? r.rankScore : null;
    return o;
  }
  function gmLog(action, g, detail) { log(action, g && g.channel_id ? CHANNELS.find(c => c.id === g.channel_id) : null, (g ? g.email : '') + (detail ? ' · ' + detail : '')); }
  function gmClearSuggest(g) { ALERTS.forEach(a => { if (a.gmail_id === g.id && /^gmail_(drop|keep)_suggest$/.test(a.kind) && !a.handled_at) a.handled_at = iso(Date.now()); }); }
  function gmFreeCount() { return GMAILS.filter(g => g.status === 'free').length; }
  function gmAssignTo(tid, n) {
    const free = GMAILS.filter(g => g.status === 'free').sort((a, b) => a.created_at.localeCompare(b.created_at)).slice(0, n);
    free.forEach(g => { g.status = 'assigned'; g.team_id = tid; g.assigned_at = iso(Date.now()); g.updated_at = g.assigned_at; });
    return free;
  }
  function gmOverview() {
    if (isAdmin()) return { free: gmFreeCount(), pendingRequests: GM_REQ.filter(r => r.status === 'pending').length, unsecured: GMAILS.filter(g => GM_ACTIVE.has(g.status) && !g.secured).length };
    const mine = gmScope();
    const pend = GM_REQ.find(r => r.team_id === me().team_id && r.status === 'pending');
    return { assigned: mine.filter(g => g.status === 'assigned').length, inUse: mine.filter(g => g.status === 'in_use').length, unsecured: mine.filter(g => GM_ACTIVE.has(g.status) && !g.secured).length, pendingRequest: pend ? clone(pend) : null };
  }
  /** called by the channel create / patch mocks when a gmail_id is sent */
  function gmUseForChannel(gid, ch) {
    const g = GMAILS.find(x => x.id === gid);
    if (!g || g.team_id !== ch.team_id || !(g.status === 'assigned' || g.status === 'in_use')) return false;
    g.channel_id = ch.id; g.status = 'in_use'; g.used_at = iso(Date.now()); g.updated_at = g.used_at;
    if (!ch.gmail) { ch.gmail = g.email; ch.gmail_hint = gmHint(g.email); ch.has_2fa = !!GM_SEC[g.id].totp_secret; ch.backup_total = GM_SEC[g.id].backup_codes.length; ch.backup_left = g.backup_left; }
    return true;
  }
  const reqPublic = r => Object.assign(clone(r), { team_name: (teamById(r.team_id) || {}).name || null });

  on('GET', '/api/gmails', (m, q) => {
    let list = gmScope().slice();
    const counts = { free: 0, assigned: 0, in_use: 0, kept: 0, wasted: 0, retired: 0, unsecured: 0 };
    list.forEach(g => { counts[g.status]++; if (GM_ACTIVE.has(g.status) && !g.secured) counts.unsecured++; });
    const sts = String(q.get('status') || '').split(',').filter(Boolean);
    if (sts.length) list = list.filter(g => sts.includes(g.status));
    if (q.get('secured') === 'false') list = list.filter(g => GM_ACTIVE.has(g.status) && !g.secured);
    if (q.get('secured') === 'true') list = list.filter(g => g.secured);
    if (q.get('team') && isAdmin()) list = list.filter(g => g.team_id === q.get('team'));
    if (q.get('batch')) list = list.filter(g => g.batch === q.get('batch'));
    const s = String(q.get('q') || '').toLowerCase();
    if (s) list = list.filter(g => (g.email + ' ' + (g.batch || '') + ' ' + (g.notes || '')).toLowerCase().includes(s));
    const rk = ranks(scoped());
    const t = g => g.decided_at || g.used_at || g.assigned_at || g.created_at;
    const rankOf = g => (g.channel_id && rk[g.channel_id] && rk[g.channel_id].rank) || 1e9;
    const sort = q.get('sort') || (sts.length && sts.every(x => x === 'kept' || x === 'in_use') ? 'rank' : 'recent');
    list.sort(sort === 'rank' ? (a, b) => rankOf(a) - rankOf(b) || t(b).localeCompare(t(a)) : (a, b) => t(b).localeCompare(t(a)));
    const off = Number(String(q.get('before') || '').replace(/^o:/, '')) || 0;
    const limit = Math.min(5000, Number(q.get('limit')) || 100);
    const page = list.slice(off, off + limit);
    return { gmails: page.map(g => gmPublic(g, rk)), counts, total: list.length, batches: Array.from(new Set(gmScope().map(g => g.batch).filter(Boolean))), next: off + limit < list.length ? 'o:' + (off + limit) : null };
  });
  on('POST', '/api/gmails/import', (m, q, b) => {
    if (!isAdmin()) return ADMIN_ONLY;
    const rows = (b && b.rows) || [];
    if (rows.length > 300) return err(400, 'Max 300 rows per import.');
    const created = [], skipped = [], errors = [];
    rows.forEach((r, i) => {
      const e = String(r.email || '').trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(e)) { errors.push({ row: i, error: 'Email missing or invalid' }); return; }
      if (GMAILS.some(g => g.email === e)) { skipped.push(e); return; }
      const g = gmNew('free', null, { email: e, email_hint: gmHint(e), batch: b.batch || null, created_at: iso(Date.now()), updated_at: iso(Date.now()), notes: r.notes || '' });
      const codes = (Array.isArray(r.backup_codes) ? r.backup_codes : String(r.backup_codes || '').split(/[\n,;|]+/)).map(c => String(typeof c === 'string' ? c : c.code).trim()).filter(Boolean);
      GM_SEC[g.id] = { password: r.password || '', totp_secret: r.totp_secret || '', backup_codes: codes.map(code => ({ code, used: false })), recovery_email: r.recovery_email || '', recovery_phone: r.recovery_phone || '' };
      GM_ORIG[g.id] = clone(GM_SEC[g.id]);
      g.has_2fa = !!r.totp_secret; g.backup_left = codes.length;
      created.push(g.id);
    });
    if (created.length) log('gmail_import', null, created.length + ' Gmails' + (b.batch ? ' · ' + b.batch : ''));
    return { created: created.length, skipped, errors };
  });
  on('POST', '/api/gmails/assign', (m, q, b) => {
    if (!isAdmin()) return ADMIN_ONLY;
    const n = Math.max(1, Math.min(200, Number(b.count) || 0));
    if (!teamById(b.team_id)) return err(400, 'Choose a team.');
    const got = gmAssignTo(b.team_id, n);
    log('gmail_assign', null, got.length + ' to Team ' + teamById(b.team_id).name);
    return { assigned: got.map(g => g.id), short: n - got.length };
  });
  /* ---- Channel review (demo: one fictional chess channel, none of ours) ---- */
  let RV = null;
  const rvData = () => RV || (RV = fetch('mock-data/review-sample.json?v=2').then(r => r.json()));
  // 2026-12-10: the Review dashboard (stat tiles, needs fixing, auto queue, policy watch, past reviews). Fictional
  // data from mock-data/review-sample.json "dashboard"; days-ago numbers become dates here so the demo never looks stale.
  on('GET', '/api/review', async () => {
    const d = await rvData(), m = d.dashboard;
    const at = days => iso(now - days * DAY - 2 * 3600000);
    const ch = t => monCh(t) || {};
    const mine = t => isAdmin() || !ch(t).team_id || ch(t).team_id === me().team_id;
    const run0 = (() => { const n = new Date(); let t = Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), n.getUTCDate(), 21, 0); if (t <= Date.now()) t += DAY; return t; })();
    const fix = m.needsFixing.filter(x => mine(x.title)).map(x => ({ id: x.id, channel_id: ch(x.title).id || null, title: x.title, avatar: ch(x.title).avatar || '', team: ch(x.title).team_name || null, level: x.level, percent: x.percent, auto: true, reviewed_at: at(x.days), flagged: x.flagged, fix: x.fix }));
    const queue = m.queue.filter(x => mine(x.title)).map(x => ({ channel_id: ch(x.title).id || null, title: x.title, avatar: ch(x.title).avatar || '', tag: x.tag, night: x.night, at: iso(run0 + x.night * DAY) }));
    const reviews = m.reviews.filter(x => mine(x.title)).map(x => ({ id: x.id, ref: ch(x.title).handle || x.title, title: x.title, status: 'done', level: x.level, percent: x.percent, auto: x.auto, by_name: x.auto ? 'Auto' : 'Admin', created_at: at(x.days) }));
    const stats = isAdmin() ? Object.assign({}, m.stats) : { watched: queue.length + fix.length, monetized: queue.filter(q => q.tag === 'monetized').length + fix.length, subs1000: queue.filter(q => q.tag !== 'monetized').length, atRisk: fix.length,
      risk: { veryHigh: fix.filter(x => x.level === 'Very high').length, high: fix.filter(x => x.level === 'High').length, moderate: fix.filter(x => x.level === 'Moderate').length }, weekDone: reviews.filter(r => r.auto).length, weekAuto: reviews.filter(r => r.auto).length };
    stats.next = queue.length ? { state: 'on', at: queue[0].at, night: queue[0].night, channel: queue[0].title } : { state: 'empty', at: null, reason: 'Nothing is due.' };
    return { reviews, total: isAdmin() ? m.total : reviews.length, stats, needsFixing: fix, queue, perNight: 2, gemini: { ok: true, reason: '' },
      policy: m.policy.map(p => ({ url: p.url, title: p.title, checked_at: at(p.days), changed_at: p.changedDays != null ? at(p.changedDays) : null, summary: p.summary || null })),
      ours: ['Chess Corner', 'Coffee Lab', 'Guitar in 10', 'Brick Builders', 'Puppy School', 'Bike Fix Garage'].filter(mine).map(t => ({ title: t, url: '@' + slug(t) })) };
  });
  on('GET', '/api/review/:id', async () => { const d = await rvData(); return Object.assign({ ref: '@pocketchesslab' }, d); });
  on('POST', '/api/review/start', async () => {
    const d = await rvData(); await new Promise(r => setTimeout(r, 900));
    return { id: d.id, ref: '@pocketchesslab', channel: { title: d.evidence.channel.title }, sample: d.evidence.videos.map(v => ({ id: v.id, title: v.title })), done: {} };
  });
  on('POST', '/api/review/:id/watch', async () => { await new Promise(r => setTimeout(r, 700 + Math.random() * 1200)); return { ok: true }; });
  on('POST', '/api/review/:id/finish', async () => { await new Promise(r => setTimeout(r, 1200)); return { ok: true }; });
  /* ---- AI keys (2026-12-11, demo: three fictional Gemini keys; like the server, the key itself is never returned) ---- */
  const aiAt = h => new Date(Date.now() - h * 3600e3).toISOString();
  const AI_KEYS = [
    { id: 'aik_demo1', provider: 'gemini', label: 'Gemini 1', last4: 'k7Qa', status: 'ok', status_at: aiAt(30), status_note: null, used_at: aiAt(2), uses: 412, created_at: aiAt(240) },
    { id: 'aik_demo2', provider: 'gemini', label: 'Gemini 2', last4: 'm2Zx', status: 'billing', status_at: aiAt(5), status_note: 'Credits are used up (HTTP 402).', used_at: aiAt(5), uses: 388, created_at: aiAt(240) },
    { id: 'aik_demo3', provider: 'gemini', label: 'Gemini 3', last4: 'P9dw', status: 'ok', status_at: aiAt(30), status_note: null, used_at: aiAt(3), uses: 97, created_at: aiAt(72) },
  ];
  on('GET', '/api/ai-keys', () => (isAdmin() ? { keys: clone(AI_KEYS), env: false } : err(403, 'admin_only')));
  on('POST', '/api/ai-keys', async (m, q, b) => {
    if (!isAdmin()) return err(403, 'admin_only');
    const k = String((b || {}).key || '').trim();
    if (k.length < 20 || k.length > 200 || /\s/.test(k)) return err(400, 'bad_key', { message: 'That does not look like an API key (20 to 200 characters, no spaces).' });
    if (AI_KEYS.length >= 10) return err(400, 'too_many_keys', { message: 'At most 10 keys. Remove one first.' });
    if (AI_KEYS.some(x => x.last4 === k.slice(-4))) return err(409, 'duplicate_key', { message: 'This key is already saved.' });
    await new Promise(r => setTimeout(r, 900)); // the real server tests the key with Google first
    let n = AI_KEYS.length + 1;
    while (AI_KEYS.some(x => x.label === 'Gemini ' + n)) n++;
    const row = { id: 'aik_' + randKey(6), provider: 'gemini', label: String((b || {}).label || '').trim().slice(0, 40) || 'Gemini ' + n, last4: k.slice(-4), status: 'ok', status_at: new Date().toISOString(), status_note: null, used_at: null, uses: 0, created_at: new Date().toISOString() };
    AI_KEYS.push(row); log('ai_key_add', null, row.label + ' (…' + row.last4 + '): ok');
    return [201, { key: clone(row) }];
  });
  on('POST', '/api/ai-keys/:id/test', async m => {
    if (!isAdmin()) return err(403, 'admin_only');
    const row = AI_KEYS.find(x => x.id === m[1]); if (!row) return err(404, 'not_found');
    await new Promise(r => setTimeout(r, 900));
    if (row.status === 'ok') row.status_at = new Date().toISOString(); // a demo key out of credits stays out of credits
    return { key: clone(row) };
  });
  on('DELETE', '/api/ai-keys/:id', m => {
    if (!isAdmin()) return err(403, 'admin_only');
    const i = AI_KEYS.findIndex(x => x.id === m[1]); if (i < 0) return err(404, 'not_found');
    const [gone] = AI_KEYS.splice(i, 1); log('ai_key_remove', null, gone.label + ' (…' + gone.last4 + ')');
    return { ok: true };
  });
  /* ---- Research (demo: a made-up niche, classic cars; fictional channels, no real thumbnails) ---- */
  let RS = null;
  const rsData = () => RS || (RS = fetch('mock-data/research-sample.json?v=2').then(r => r.json()));
  on('GET', '/api/research', async () => {
    // &research=empty: a brand-new workspace (no niche, no competitors) -> the page shows its example preview
    if (mockQs.get('research') === 'empty') return { niches: [], ownNiches: [], ai: true, admin: CV.isAdmin ? CV.isAdmin() : true };
    const d = await rsData();
    return { niches: [{ key: d.key, label: d.label, competitors: d.competitors.length }, { key: 'chess', label: 'Chess', competitors: 6 }, { key: 'street food', label: 'Street food', competitors: 8 }], ownNiches: d.own_all, ai: true, admin: CV.isAdmin ? CV.isAdmin() : true };
  });
  on('GET', '/api/research/niche', async (m, q) => {
    const d = await rsData();
    if ((q.get('key') || '').toLowerCase() !== d.key) return { key: q.get('key'), label: q.get('key'), competitors: [], stats: null, brief: null, ai: true };
    const { check, ...rest } = d;
    const T0 = TEAMS[0] ? TEAMS[0].id : null, T1 = TEAMS[1] ? TEAMS[1].id : null;
    rest.compare = Object.assign({}, rest.compare, { channels: rest.compare.channels.map((c, i) => Object.assign({}, c, { team_id: i % 2 ? T1 : T0 })) });
    rest.compare.proven = { totals: { tracked: 5, hits: 2, flops: 1, waiting: 2 }, works: [], failed: [], tracked: [
      { id: 't1', source: 'assign', team_id: T0, title: 'We Bought the Cheapest Mustang We Could Find', channel: 'Garage Legends', days: 9, status: 'hit', score: 3.4 },
      { id: 't2', source: 'assign', team_id: T1, title: 'This Barn Hid a 1967 Corvette for 30 Years', channel: 'Piston Stories', days: 8, status: 'hit', score: 2.6 },
      { id: 't3', source: 'assign', team_id: T0, title: 'Top 10 Classic Car Facts', channel: 'Hubcap Hall', days: 12, status: 'flop', score: 0.3 },
      { id: 't4', source: 'assign', team_id: T1, title: 'Nobody Wants This $2,000 Beetle', channel: 'Vintage Wheels Daily', days: 3, status: 'waiting', score: null },
      { id: 't5', source: 'assign', team_id: T0, title: 'Junkyard Cadillac Comes Back to Life', status: 'not_uploaded', at: iso(Date.now() - 2 * 86400000) }] };
    const ov = (id, title, chTitle, days, views, score, extra) => Object.assign({ id, title, chTitle, days, views, score, noThumb: true, hue: (id.charCodeAt(id.length - 1) * 47) % 360, done: false, teams: [] }, extra || {});
    rest.radar = { at: iso(Date.now() - 6 * 3600000), normalRate: 12,
      score: { copies: 18, made: 11, hits: 7, flops: 4, waiting: 7, rate: 39, normalRate: 12, extraViews: 1900000, revenue: 4650 },
      outliers: [ov('dm0', 'This $900 Junkyard Porsche Still Runs', 'Old Iron Workshop', 1, 61000, 4.6, { early: true }),
        ov('dm1', 'We Found 40 Classic Cars Hidden in One Barn', 'Shed Find Stories', 2, 412000, 9.4),
        ov('dm2', 'The Cheapest V8 Muscle Car You Can Still Buy', 'Chrome and Canvas', 5, 286000, 6.1, { teams: T0 ? [T0] : [] }),
        ov('dm3', 'Abandoned 1950s Gas Station Full of Cars', 'Oakline Garage', 6, 198000, 5.3),
        ov('dm4', 'This Beetle Has a Porsche Engine Inside', 'Sunday Drive Memories', 9, 154000, 4.0, { done: true }),
        ov('dm5', 'Why Nobody Restores These Old Trucks Anymore', 'Oakline Garage', 11, 131000, 3.4)],
      topics: [{ name: 'Barn finds', match: ['barn find'], hits: 7, ours: 0, avg: 5.8, teams: [] },
        { name: 'Junkyard rescues', match: ['junkyard'], hits: 5, ours: 0, avg: 4.4, teams: T1 ? [T1] : [] },
        { name: 'Cheapest muscle cars', match: ['muscle car'], hits: 6, ours: 1, ourFlops: 1, avg: 3.9, teams: [] },
        { name: 'Engine swaps', match: ['engine swap'], hits: 4, ours: 0, avg: 3.2, teams: [] },
        { name: 'Forgotten car brands', match: ['forgotten'], hits: 3, ours: 0, avg: 2.9, teams: [] }],
      topicsAll: 11,
      formats: [{ template: 'We Found [N] [Cars] Hidden in [Place]', n: 10, hitRate: 70, lift: 5.3, recent: 5, trend: 2.5, ours: 0 },
        { template: 'This $[Price] [Car] Still Runs', n: 3, hitRate: 100, lift: 4.7, recent: 0, trend: null, ours: 0 },
        { template: 'Why Nobody [Verb] These [Cars] Anymore', n: 5, hitRate: 40, lift: 2.2, recent: 4, trend: 9, ours: 0 },
        { template: 'Top [N] [Adjective] Classic Cars', n: 7, hitRate: 43, lift: 1.9, recent: 3, trend: 1.1, ours: 42 }],
      ourHits: [{ id: 'dh1', title: 'Our $1,500 Mustang Project Is Done', chTitle: 'Garage Legends', ch: 'o1', team_id: T0, days: 5, views: 88000, score: 6.2, teams: [] },
        { id: 'dh2', title: 'The Car My Grandfather Never Sold', chTitle: 'Piston Stories', ch: 'o3', team_id: T1, days: 9, views: 61000, score: 4.8, teams: [] },
        { id: 'dh3', title: 'Driving a 1959 Cadillac for a Week', chTitle: 'Muscle Car Minute', ch: 'o4', team_id: T0, days: 12, views: 40000, score: 3.5, teams: [] }],
      slipping: [{ ch: 'o5', title: 'Retro Ride Review', team_id: T1, recent: 0.3, idle: null, spark: [1.1, 0.9, 1.2, 0.4, 0.3, 0.25] },
        { ch: 'o6', title: 'Hubcap Hall', team_id: T0, recent: 0.4, idle: null, spark: [0.8, 1, 0.7, 0.4, 0.35, 0.3] },
        { ch: 'o2', title: 'Vintage Wheels Daily', team_id: T1, recent: null, idle: 9, spark: [1, 0.9, 1.1, 1] }] };
    rest.openings = [{ id: 'dm1', title: 'We Found 40 Classic Cars Hidden in One Barn', chTitle: 'Shed Find Stories', score: 9.4, text: 'Behind this door are forty classic cars nobody has touched since 1982. The owner had one rule: we could only start one of them…' },
      { id: 'dm2', title: 'The Cheapest V8 Muscle Car You Can Still Buy', chTitle: 'Chrome and Canvas', score: 6.1, text: 'This V8 cost less than a new phone. The seller told us why, and it was not the reason we expected.' }];
    rest.hooks = null;
    return rest;
  });
  on('POST', '/api/research/brief', async () => { const d = await rsData(); await new Promise(r => setTimeout(r, 1800)); return { brief: d.brief, brief_at: iso(Date.now()) }; });
  on('POST', '/api/research/plan', async () => { const d = await rsData(); await new Promise(r => setTimeout(r, 1800)); return { plan: d.plan, plan_at: iso(Date.now()) }; });
  on('POST', '/api/research/own', async () => { const d = await rsData(); await new Promise(r => setTimeout(r, 1500)); return { own_niches: d.own_niches, compare: d.compare }; });
  on('POST', '/api/research/used', () => ({ ok: true }));
  on('POST', '/api/research/assign', async () => { await new Promise(r => setTimeout(r, 400)); return { ok: true }; });
  on('DELETE', '/api/research/assign/:id', () => ({ ok: true }));
  on('POST', '/api/research/topics', async () => { await new Promise(r => setTimeout(r, 1500)); return { topics: 11 }; });
  // demo NexLev: example accounts, hooks, RPM, suggestions (fictional)
  on('GET', '/api/nexlev/accounts', () => ({ totalAccounts: 3, totalLeft: 90, max: 3, accounts: [
    { id: 'n1', name: 'Alex Morgan', used: 12, limit: 50, status: 'ok', mine: true, created_at: iso(Date.now() - 2 * 86400000) },
    { id: 'n2', name: 'Jordan (ops)', used: 3, limit: 50, status: 'ok', created_at: iso(Date.now() - 3600000) },
    { id: 'n3', name: 'Maya Brooks', used: 45, limit: 50, status: 'ok', created_at: iso(Date.now() - 5 * 86400000) }] }));
  on('POST', '/api/research/find', async () => { await new Promise(r => setTimeout(r, 1500)); return { suggest: {} }; });
  on('POST', '/api/research/hooks', async () => { await new Promise(r => setTimeout(r, 1500)); return {}; });
  on('POST', '/api/research/check', async (m, q, b) => {
    const d = await rsData();
    if (!b.title || b.title.trim().length < 5) return [400, { error: 'title_required' }];
    await new Promise(r => setTimeout(r, 1200));
    return d.check;
  });
  on('POST', '/api/research/competitors', () => [400, { error: 'demo_readonly', message: 'This is a demo. Adding competitors works in the real app.' }]);
  on('DELETE', '/api/research/competitors/:id', () => [400, { error: 'demo_readonly', message: 'This is a demo.' }]);
  // Routes the real server has and the demo lacked.
  on('POST', '/api/research/competitors/:id/refresh', () => [400, { error: 'demo_readonly', message: 'This is a demo. Refreshing a competitor works in the real app.' }]);
  on('DELETE', '/api/review/:id', () => [400, { error: 'demo_readonly', message: 'This is a demo.' }]);
  on('DELETE', '/api/nexlev/accounts/:id', () => [400, { error: 'demo_readonly', message: 'This is a demo.' }]);
  // The two older downloads: POST {password}; a GET cannot carry a password (lib/routes/ section 3).
  const noGetDownload = () => (!isAdmin() ? ADMIN_ONLY : (mockFail('keylogin') || mockQs.get('acct') === 'key') ? err(403, 'password_login_required') : err(400, 'password_required'));
  on('GET', '/api/export', noGetDownload);
  on('POST', '/api/export', (m, q, b) => {
    if (!isAdmin()) return ADMIN_ONLY;
    const no = pwGate(b) || takeExport(); if (no) return no;
    log('export');
    return { app: 'demo', version: 1, at: new Date().toISOString(), demo: true, tables: {}, counts: {} };
  });
  on('POST', '/api/gmails/bulk', (m, q, b) => {
    const ids = (b && b.ids) || [], act = b.action;
    if (!isAdmin() && !(act === 'waste' || act === 'keep' || act === 'unassign')) return ADMIN_ONLY;
    if (!isAdmin() && !me().perms.edit) return ADMIN_ONLY;
    let n = 0;
    ids.forEach(id => {
      const g = gmFind(id); if (!g) return;
      if (act === 'unassign' && !isAdmin() && (g.channel_id || !['assigned', 'in_use'].includes(g.status))) return;
      n++;
      const at = iso(Date.now());
      if (act === 'waste') { g.status = 'wasted'; g.waste_reason = b.reason || 'Other'; g.decided_at = at; gmClearSuggest(g); }
      else if (act === 'keep') { g.status = 'kept'; g.good_reason = b.reason || null; g.decided_at = at; gmClearSuggest(g); }
      else if (act === 'unassign') { g.status = 'free'; g.team_id = null; g.channel_id = null; g.assigned_at = null; }
      else if (act === 'retire') g.status = 'retired';
      else if (act === 'delete') GMAILS.splice(GMAILS.indexOf(g), 1);
      else if (act === 'move' && teamById(b.team_id)) { g.team_id = b.team_id; if (g.status === 'free') { g.status = 'assigned'; g.assigned_at = at; } }
      g.updated_at = at;
    });
    log('gmail_status', null, act + ' · ' + n + ' Gmails');
    return { updated: n, skipped: ids.length - n };
  });
  on('GET', '/api/gmails/:id', (m) => {
    const g = gmFind(m[1]); if (!g) return err(404, 'not_found');
    const s = GM_SEC[g.id];
    const o = gmPublic(g, ranks(scoped()));
    o.vault = { has_password: !!s.password, has_2fa: !!s.totp_secret, backup_total: s.backup_codes.length, backup_left: s.backup_codes.filter(c => !c.used).length,
      recovery_email_hint: s.recovery_email ? gmHint(s.recovery_email) : null, recovery_phone_hint: s.recovery_phone ? s.recovery_phone.slice(0, 5) + ' *** **' + s.recovery_phone.slice(-2) : null };
    return o;
  });
  on('POST', '/api/gmails/:id/reveal', (m, q, b) => {
    const g = gmFind(m[1]); if (!g) return err(404, 'not_found');
    if (!me().perms.reveal) return ADMIN_ONLY;
    const ask = askAgain(b); if (ask) return ask;
    const s = GM_SEC[g.id], f = b && b.field;
    if (!['password', 'backup_codes', 'recovery_email', 'recovery_phone'].includes(f)) return err(400, 'Unknown field.');
    gmLog('gmail_reveal_' + f, g);
    return { value: clone(s[f]) };
  });
  on('POST', '/api/gmails/:id/totp', (m, q, b) => {
    { const ask = askAgain(b); if (ask) return ask; }
    const g = gmFind(m[1]); if (!g) return err(404, 'not_found');
    if (!me().perms.copy2fa) return ADMIN_ONLY;
    if (!GM_SEC[g.id].totp_secret) return err(400, '2FA is not set up on this Gmail.');
    return totpFor(g.id + GM_SEC[g.id].totp_secret);
  });
  on('POST', '/api/gmails/:id/copied', (m, q, b) => { const g = gmFind(m[1]); if (!g) return err(404, 'not_found'); gmLog('gmail_copy_' + ((b && b.field) || 'value'), g); return { ok: true }; });
  on('PATCH', '/api/gmails/:id', (m, q, b) => {
    const g = gmFind(m[1]); if (!g) return err(404, 'not_found');
    if (!me().perms.edit) return ADMIN_ONLY;
    if (b.secrets && typeof b.secrets === 'object') {
      const s = GM_SEC[g.id], fields = Object.keys(b.secrets).filter(k => k in s);
      if (fields.length) {
        const old = {}; fields.forEach(k => { old[k] = clone(s[k]); });
        (GM_HISTORY[g.id] = GM_HISTORY[g.id] || []).unshift({ id: 'gh_' + Date.now(), at: iso(Date.now()), key_id: me().id, key_name: me().name, fields, old });
        fields.forEach(k => { s[k] = k === 'backup_codes' ? (b.secrets[k] || []).map(c => (typeof c === 'string' ? { code: c, used: false } : { code: c.code, used: !!c.used })) : String(b.secrets[k] || ''); });
        gmSecure(g, true);
        gmLog('gmail_edit', g, fields.join(', '));
      }
    }
    if (b.notes !== undefined) g.notes = String(b.notes);
    if (b.channel_id !== undefined) {
      if (b.channel_id && !inScope(b.channel_id)) return err(400, 'That channel is not in your team.');
      g.channel_id = b.channel_id || null;
      if (g.channel_id && (g.status === 'assigned' || g.status === 'free')) { g.status = 'in_use'; g.used_at = iso(Date.now()); }
    }
    g.updated_at = iso(Date.now());
    return gmPublic(g, ranks(scoped()));
  });
  on('POST', '/api/gmails/:id/status', (m, q, b) => {
    const g = gmFind(m[1]); if (!g) return err(404, 'not_found');
    const st = b && b.status;
    if (!['kept', 'wasted', 'in_use', 'assigned', 'free', 'retired'].includes(st)) return err(400, 'Unknown status.');
    const giveBack = st === 'free' && ['assigned', 'in_use'].includes(g.status) && !g.channel_id;
    if (!isAdmin() && ((st === 'free' && !giveBack) || st === 'retired' || !me().perms.edit)) return ADMIN_ONLY;
    const at = iso(Date.now());
    g.status = st; g.updated_at = at;
    if (st === 'kept') { g.good_reason = b.reason || null; g.decided_at = at; }
    if (st === 'wasted') { g.waste_reason = b.reason || 'Other'; g.decided_at = at; }
    if (st === 'free') { g.team_id = null; g.channel_id = null; g.assigned_at = null; g.waste_reason = null; g.decided_at = null; }
    if (st === 'assigned') { g.waste_reason = null; g.decided_at = null; if (!g.team_id && b.team_id) g.team_id = b.team_id; g.assigned_at = g.assigned_at || at; }
    if (st === 'in_use') { g.used_at = g.used_at || at; g.waste_reason = null; }
    if (st === 'kept' || st === 'wasted') gmClearSuggest(g);
    gmLog('gmail_status', g, st + (b.reason ? ' · ' + b.reason : ''));
    return gmPublic(g, ranks(scoped()));
  });
  on('GET', '/api/gmails/:id/history', (m) => {
    if (!isAdmin()) return ADMIN_ONLY;
    const g = gmFind(m[1]); if (!g) return err(404, 'not_found');
    gmLog('gmail_history_view', g);
    return { history: clone(GM_HISTORY[g.id] || []) };
  });
  on('GET', '/api/gmail-requests', (m, q) => {
    let list = isAdmin() ? GM_REQ.slice() : GM_REQ.filter(r => r.team_id === me().team_id);
    if (q.get('status')) list = list.filter(r => r.status === q.get('status'));
    list.sort((a, b) => (a.status === 'pending' ? 0 : 1) - (b.status === 'pending' ? 0 : 1) || b.created_at.localeCompare(a.created_at));
    return { requests: list.map(reqPublic), free: isAdmin() ? gmFreeCount() : undefined };
  });
  on('POST', '/api/gmail-requests', (m, q, b) => {
    if (isAdmin()) return err(400, 'Admins assign Gmails directly.');
    const n = Number(b.count);
    if (!(n >= 1 && n <= 50)) return err(400, 'Ask for 1 to 50 Gmails.');
    const r = { id: 'gr_' + randKey(5), team_id: me().team_id, count: Math.round(n), note: String(b.note || '').slice(0, 300), status: 'pending', requested_by: me().id, requested_by_name: me().name, assigned: 0, created_at: iso(Date.now()) };
    GM_REQ.unshift(r); log('gmail_request', null, r.count + ' Gmails');
    return [201, reqPublic(r)];
  });
  on('POST', '/api/gmail-requests/:id/approve', (m, q, b) => {
    if (!isAdmin()) return ADMIN_ONLY;
    const r = GM_REQ.find(x => x.id === m[1]); if (!r) return err(404, 'not_found');
    if (r.status !== 'pending') return err(409, 'This request was already decided.');
    const n = Number(b && b.count) || r.count;
    if (!(Number.isInteger(n) && n >= 1 && n <= 50)) return err(400, 'invalid_count');
    const got = gmAssignTo(r.team_id, n);
    if (!got.length) return err(409, 'pool_empty');
    Object.assign(r, { status: got.length >= r.count ? 'approved' : 'partial', assigned: got.length, decided_by: me().id, decided_by_name: me().name, decided_at: iso(Date.now()) });
    log('gmail_approve', null, got.length + ' to Team ' + teamById(r.team_id).name);
    // same shape as the server: {request, assigned:[ids], short}
    return { request: reqPublic(r), assigned: got.map(g => (g && g.id) || g), short: Math.max(0, r.count - got.length) };
  });
  on('POST', '/api/gmail-requests/:id/reject', (m, q, b) => {
    if (!isAdmin()) return ADMIN_ONLY;
    const r = GM_REQ.find(x => x.id === m[1]); if (!r) return err(404, 'not_found');
    Object.assign(r, { status: 'rejected', reject_reason: (b && b.reason) || '', decided_by_name: me().name, decided_at: iso(Date.now()) });
    log('gmail_reject', null, 'Team ' + teamById(r.team_id).name);
    return reqPublic(r);
  });
  on('POST', '/api/gmail-requests/:id/cancel', (m) => {
    const r = GM_REQ.find(x => x.id === m[1] && (isAdmin() || x.team_id === me().team_id)); if (!r) return err(404, 'not_found');
    if (r.status !== 'pending') return err(409, 'Only pending requests can be cancelled.');
    r.status = 'cancelled'; r.decided_at = iso(Date.now());
    return reqPublic(r);
  });

  /* ---------- v1.3: secret history (undo), exposure (offboarding), full backup ---------- */
  const SECRET_HIST = {};
  function secretHist(c) {
    if (!SECRET_HIST[c.id]) {
      const h0 = hashStr(c.id);
      SECRET_HIST[c.id] = h0 % 3 === 0 ? [] : [
        { id: 'sh_' + c.id + '_2', at: iso(now - (2 + h0 % 4) * DAY), key_name: 'Sam Carter', fields: ['password', 'totp_secret'], restored_at: null },
        { id: 'sh_' + c.id + '_1', at: iso(now - (12 + h0 % 9) * DAY), key_name: 'Alex Morgan', fields: ['backup_codes'], restored_at: null },
      ];
    }
    return SECRET_HIST[c.id];
  }
  on('GET', '/api/channels/:id/secret-history', (m) => {
    if (!isAdmin()) return ADMIN_ONLY;
    const c = CHANNELS.find(x => x.id === m[1]); if (!c) return err(404, 'not_found');
    return { items: clone(secretHist(c)) };
  });
  on('POST', '/api/channels/:id/secret-history/:hid/restore', (m) => {
    if (!isAdmin()) return ADMIN_ONLY;
    const c = CHANNELS.find(x => x.id === m[1]); if (!c) return err(404, 'not_found');
    const list = secretHist(c), row = list.find(x => x.id === m[2]); if (!row) return err(404, 'not_found');
    row.restored_at = iso(Date.now());
    list.unshift({ id: 'sh_' + Date.now(), at: iso(Date.now()), key_name: me().name, fields: row.fields.slice(), restored_at: null });
    c.secrets_changed_at = iso(Date.now()); c.secrets_changed_by_name = me().name;
    log('secret_restore', c, row.fields.join(', '));
    return { ok: true };
  });
  on('GET', '/api/gmails/:id/secret-history', (m) => {
    if (!isAdmin()) return ADMIN_ONLY;
    const g = GMAILS.find(x => x.id === m[1]); if (!g) return err(404, 'not_found');
    return { items: (GM_HISTORY[g.id] || []).map(x => ({ id: x.id, at: x.at, key_name: x.key_name, fields: x.fields })) };
  });
  on('POST', '/api/gmails/:id/secret-history/:hid/restore', (m) => {
    if (!isAdmin()) return ADMIN_ONLY;
    const g = GMAILS.find(x => x.id === m[1]); if (!g) return err(404, 'not_found');
    const row = (GM_HISTORY[g.id] || []).find(x => x.id === m[2]); if (!row) return err(404, 'not_found');
    log('gmail_secret_restore', null, g.email);
    return { ok: true };
  });
  on('GET', '/api/keys/:id/exposure', (m, q) => {
    if (!isAdmin()) return ADMIN_ONLY;
    const k = KEYS.find(x => x.id === m[1]); if (!k) return err(404, 'not_found');
    const days = Number(q.get('days')) || 30;
    const pool = k.team_id ? CHANNELS.filter(c => c.team_id === k.team_id) : CHANNELS;
    const n = hashStr(k.id) % Math.max(1, Math.min(pool.length, 14));
    const channels = pool.slice(0, n).map((c, i) => {
      const last = now - ((hashStr(c.id + k.id) % (days * 24)) + 1) * 3600000;
      return { id: c.id, title: c.title, team_name: c.team_name, reveals: 1 + (hashStr(c.id) % 4), copies: hashStr(k.id + c.id) % 5, last_at: iso(last), changed_after: Date.parse(c.secrets_changed_at) > last };
    });
    const gmails = GMAILS.filter(g => g.team_id && g.team_id === k.team_id).slice(0, 2).map(g => ({ id: g.id, email_hint: g.email, reveals: 1, last_at: iso(now - 2 * DAY), changed_after: false }));
    return { days, key: { id: k.id, name: k.name }, channels, gmails };
  });
  on('GET', '/api/admin/backup', noGetDownload);
  on('POST', '/api/admin/backup', (m, q, b) => {
    if (!isAdmin()) return ADMIN_ONLY;
    const no = pwGate(b) || takeExport(); if (no) return no;
    log('backup_export');
    return { app: 'demo', at: iso(Date.now()), note: 'mock backup', tables: { cv_teams: clone(TEAMS), cv_channels: CHANNELS.map(c => ({ id: c.id, title: c.title, secrets: 'v1:mock' })) } };
  });

  // What the feature mocks (js/mock/*.js) may use besides register() and err().
  Object.assign(CV.mock, {
    state, me, isAdmin, log, clone, iso,
    /** Owner rules and the shared password check (see the switches next to isOwner above). */
    isOwner, pwGate, takeExport, fail: mockFail,
    /** Start a session in the mock, as after a sign-in route: CV.mock.signIn('admin' | 'team'). */
    signIn(who) { state.who = who === 'team' ? 'team' : 'admin'; state.authed = true; return clone(me()); },
    signOut() { state.authed = false; },
    /** Read-only view of the built-in demo data (for counts and names). */
    data: { teams: TEAMS, channels: CHANNELS, keys: KEYS, gmails: GMAILS, settings: SETTINGS },
  });

  async function mockRequest(method, path, body, opts) {
    await new Promise(r => setTimeout(r, 140 + Math.random() * 260));
    const u = new URL(path, location.origin);
    const own = mockRoutes.find(r => r.method === method && r.re.test(u.pathname));   // feature mocks win over built-in ones
    const route = own || R.find(r => r.method === method && r.re.test(u.pathname));
    const open = own ? own.public : /^\/api\/(session|login|logout)$/.test(u.pathname);
    let status = 200, data;
    if (!route) { status = 404; data = { error: 'No mock for ' + method + ' ' + u.pathname }; }
    else if (!state.authed && !open) { status = 401; data = { error: 'unauthorized' }; }
    else if (state.authed && state.blocked && !open) { status = 403; data = { error: state.blocked }; }
    else {
      try {
        let out;
        if (own) {
          const match = u.pathname.match(own.re), params = {};
          own.names.forEach((n, i) => { try { params[n] = decodeURIComponent(match[i + 1]); } catch (e) { params[n] = match[i + 1]; } });
          out = own.fn({ method, path: u.pathname, params, match, query: u.searchParams, body: clone(body) || {}, state, me, isAdmin });
        } else out = route.fn(u.pathname.match(route.re), u.searchParams, clone(body) || {});
        if (out && typeof out.then === 'function') out = await out;
        if (Array.isArray(out) && typeof out[0] === 'number' && out.length === 2) { status = out[0]; data = out[1]; } else data = out;
      } catch (e) { console.error('[CV mock]', e); status = 500; data = { error: 'Mock error: ' + e.message }; }
    }
    return handle(status, clone(data), u.pathname, opts);
  }
})();
