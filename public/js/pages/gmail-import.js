/* Import Gmails (#/gmails/import, admin only). Same wizard look as the channel import (reuses css/pages/import.css, cv-im-*):
   1) Source: paste or upload .txt/.csv + optional batch label.  2) Review: column fix (when the data has columns),
   flagged rows, Import in chunks of 300.  3) Result: created · skipped (already in pool) · errors.
   Smart parser: email, password, 2FA key (base32 16-64), backup codes ("4077 2301" pairs, 8-digit codes, "* " bullets),
   recovery email (2nd email), phone. Separators : | , ; tab, a CSV header, or one account per block of lines.
   Part 1 (parser) is exposed as CV.gmailParser for tests. POST /api/gmails/import {rows, batch} -> {created, skipped:[emails], errors}. */
(function () {
  'use strict';
  const root = typeof window !== 'undefined' ? window : globalThis;
  const CV = root.CV = root.CV || {};
  CV.pages = CV.pages || {};

  /* ------------------------------------------------------------------ */
  /* Part 1 — parser                                                     */
  /* ------------------------------------------------------------------ */
  const FIELDS = [
    { key: 'email', label: 'Email' }, { key: 'password', label: 'Password' }, { key: 'totp_secret', label: '2FA key' },
    { key: 'backup_codes', label: 'Backup codes' }, { key: 'recovery_email', label: 'Recovery email' }, { key: 'recovery_phone', label: 'Recovery phone' },
    { key: 'notes', label: 'Notes' }, { key: 'ignore', label: 'Ignore' },
  ];
  const MULTI = { backup_codes: 1, notes: 1, ignore: 1 };
  const RE_EMAIL = /^[^\s@:|,;]+@[^\s@:|,;]+\.[a-z]{2,}$/i;
  const RE_EMAIL_IN = /[^\s@:|,;"'<>]+@[^\s@:|,;"'<>]+\.[a-z]{2,}/i;
  const BULLET = /^\s*(?:[-*•·]+|\d{1,2}[.)])\s+/;
  const cleanB32 = v => String(v || '').replace(/[\s-]/g, '').toUpperCase();
  function isB32(v) {
    const raw = String(v || '').trim();
    if (/[^A-Za-z2-7\s=-]/.test(raw)) return false;
    if (/[a-z]/.test(raw) && /[A-Z]/.test(raw)) return false;          // mixed case = a password, not a key
    const s = cleanB32(raw);
    return s.length >= 16 && s.length <= 64 && /^[A-Z2-7]+=*$/.test(s) && /[A-Z]/.test(s);
  }
  const isBackup = v => /^\d{4}\s?\d{4}(?:[\s,;/]+\d{4}\s?\d{4})*$/.test(String(v || '').trim());
  const isPhone = v => { v = String(v || '').trim(); return /^\+?[\d\s().-]{7,20}$/.test(v) && !isBackup(v) && (v[0] === '+' || v.replace(/\D/g, '').length >= 10); };
  // One code per line/comma; strips bullets; Google's "4077 2301" stays ONE code.
  function parseCodes(text) {
    const out = [];
    String(text || '').split(/[\n\r,;|]+/).forEach(line => {
      const p = line.replace(BULLET, '').trim();
      if (!p) return;
      const toks = p.split(/\s+/);
      if (toks.every(t => /^\d{4}$/.test(t))) { for (let i = 0; i < toks.length; i += 2) out.push(toks[i + 1] ? toks[i] + ' ' + toks[i + 1] : toks[i]); }
      else toks.forEach(t => { if (/^\d{6,10}$/.test(t)) out.push(t); });
    });
    return out.slice(0, 50);
  }
  const LABELS = [
    [/^(?:recovery|rec|backup|secondary|alt(?:ernate)?)\s*(?:e-?mail|mail)$/i, 'recovery_email'],
    [/^(?:recovery\s*)?(?:phone|mobile|number|cell|whatsapp)(?:\s*number)?$/i, 'recovery_phone'],
    [/^(?:backup|recovery)?\s*codes?$|^backup(?:\s*codes?)?$/i, 'backup_codes'],
    [/^(?:2fa|2-?step|totp|otp|mfa|authenticator|auth)(?:\s*(?:key|secret|code|seed))?$|^secret(?:\s*key)?$/i, 'totp_secret'],
    [/^(?:pass(?:word)?|pwd|pw)$/i, 'password'],
    [/^(?:e-?mail|g-?mail|mail|login|user(?:name)?|account)$/i, 'email'],
    [/^(?:recovery)$/i, 'recovery_any'],
    [/^(?:notes?|comments?|remarks?|info)$/i, 'notes'],
  ];
  function labelOf(line) {
    const m = /^([A-Za-z0-9][A-Za-z0-9 \-]{0,24})\s*[:=]\s*(.*)$/.exec(line) || /^([A-Za-z0-9][A-Za-z0-9 ]{0,24}?)\s+[–-]\s+(.*)$/.exec(line);
    if (!m) return null;
    const lab = m[1].trim();
    for (const [re, f] of LABELS) if (re.test(lab)) return { field: f, value: m[2].trim() };
    return null;
  }
  function blank() { return { email: '', password: '', totp_secret: '', backup_codes: [], recovery_email: '', recovery_phone: '', notes: '' }; }
  function put(d, f, v) {
    v = String(v || '').trim();
    if (!v) return;
    if (f === 'backup_codes') { d.backup_codes.push(...parseCodes(v)); return; }
    if (f === 'notes') { d.notes = d.notes ? d.notes + ' · ' + v : v; return; }
    if (f === 'recovery_any') { put(d, RE_EMAIL.test(v) ? 'recovery_email' : 'recovery_phone', v); return; }
    if (f === 'email') { if (!d.email) d.email = v; else if (!d.recovery_email) d.recovery_email = v; else put(d, 'notes', v); return; }
    if (f === 'totp_secret') { d.totp_secret = d.totp_secret || v; return; }
    if (f === 'recovery_email' && !RE_EMAIL.test(v) && isPhone(v)) f = 'recovery_phone';
    if (!d[f]) d[f] = v; else put(d, 'notes', v);
  }
  /** Guess one loose token by its content. */
  function putToken(d, t) {
    t = String(t || '').trim();
    if (!t) return;
    if (RE_EMAIL.test(t)) return put(d, 'email', t);
    if (isBackup(t)) return put(d, 'backup_codes', t);
    if (isB32(t) && !d.totp_secret) return put(d, 'totp_secret', t);
    if (isPhone(t) && !d.recovery_phone) return put(d, 'recovery_phone', t);
    if (!d.password && !/\s/.test(t)) return put(d, 'password', t);
    if (!d.password && t.length <= 64) return put(d, 'password', t);
    return put(d, 'notes', t);
  }
  function splitTokens(line) {
    // separators : | , ; tab — ":" never inside "://"
    return line.split(/\s*(?:\t|\||;|,|:(?!\/\/))\s*/).map(s => s.trim()).filter(Boolean);
  }
  /** Smart mode: one record per line, or per block of lines (blank-line separated, or a new email starts a new block). */
  function smartParse(text) {
    const lines = String(text || '').replace(/^﻿/, '').replace(/\r\n?/g, '\n').split('\n');
    const recs = [];
    let cur = null, section = null;
    const start = n => { cur = { row: n, data: blank() }; recs.push(cur); section = null; };
    const nonEmpty = lines.map((l, i) => ({ l: l.trim(), i })).filter(x => x.l);
    nonEmpty.forEach((x, k) => {
      const line = x.l.replace(BULLET, '').trim();
      const lineNo = x.i + 1;
      const prevBlank = x.i > 0 && !lines[x.i - 1].trim();
      const lab = labelOf(line);
      const tokens = lab ? null : splitTokens(line);
      const emailHere = lab ? lab.field === 'email' && RE_EMAIL_IN.test(lab.value) : tokens.some(t => RE_EMAIL.test(t)) || RE_EMAIL.test(line);
      // a new account starts at a line with a primary email
      if (!cur) start(lineNo);
      else if (emailHere && cur.data.email) {
        const oneLine = tokens && tokens.length > 1;                         // "email:pass:…" on one line
        let next = nonEmpty[k + 1] ? nonEmpty[k + 1].l.replace(BULLET, '').trim() : '';
        const nextIsPw = next && !labelOf(next) && !RE_EMAIL_IN.test(next) && !isBackup(next) && !isB32(next) && !isPhone(next);
        if (prevBlank || oneLine || (lab && lab.field === 'email') || (cur.data.password && nextIsPw)) start(lineNo);
      } else if (prevBlank && cur.data.email && (emailHere || RE_EMAIL_IN.test(line))) start(lineNo);
      const d = cur.data;
      if (lab) {
        if (lab.field === 'backup_codes' && !lab.value) { section = 'backup_codes'; return; }
        section = lab.field === 'backup_codes' ? 'backup_codes' : null;
        put(d, lab.field, lab.value);
        return;
      }
      if (/^(?:backup|recovery)?\s*codes?\s*:?$/i.test(line)) { section = 'backup_codes'; return; }
      if (section === 'backup_codes' && /^[\d\s,;/]+$/.test(line)) { put(d, 'backup_codes', line); return; }
      section = null;
      if (tokens.length === 1 || isBackup(line)) putToken(d, line);
      else tokens.forEach(t => putToken(d, t));
    });
    return recs;
  }
  /** Columns: share-based kind per column. */
  function colKind(values) {
    const v = values.filter(s => s !== '').slice(0, 60);
    if (!v.length) return null;
    const share = fn => v.filter(fn).length / v.length;
    if (share(s => RE_EMAIL.test(s)) >= 0.6) return 'email';
    if (share(isBackup) >= 0.6 || share(s => /^\d{6,10}$/.test(s)) >= 0.8) return 'backup_codes';
    if (share(isB32) >= 0.6) return 'totp_secret';
    if (share(isPhone) >= 0.6) return 'recovery_phone';
    if (share(s => !/\s/.test(s) && s.length >= 2 && s.length <= 64) >= 0.8) return 'token';
    return null;
  }
  function headerField(hd) {
    const l = labelOf(String(hd || '') + ':');
    if (l) return l.field === 'recovery_any' ? 'recovery_email' : l.field;
    hd = String(hd || '').toLowerCase();
    if (/backup|codes/.test(hd)) return 'backup_codes';
    if (/recover|secondary/.test(hd) && /mail/.test(hd)) return 'recovery_email';
    if (/phone|mobile|number/.test(hd)) return 'recovery_phone';
    if (/2fa|totp|otp|secret|auth/.test(hd)) return 'totp_secret';
    if (/pass|pwd/.test(hd)) return 'password';
    if (/mail|login|user|account/.test(hd)) return 'email';
    if (/note|comment|remark/.test(hd)) return 'notes';
    return null;
  }
  function guessColumns(parsed) {
    const n = parsed.headers.length, map = new Array(n), used = {};
    const take = (i, f) => { if (!f || (!MULTI[f] && used[f])) return false; map[i] = f; used[f] = true; return true; };
    if (parsed.hasHeader) for (let i = 0; i < n; i++) take(i, headerField(parsed.headers[i]));
    const kinds = [];
    for (let i = 0; i < n; i++) kinds.push(colKind(parsed.rows.map(r => r[i] || '')));
    for (let i = 0; i < n; i++) {
      if (map[i]) continue;
      const k = kinds[i];
      if (k === 'email') { if (!take(i, 'email')) take(i, 'recovery_email'); }
      else if (k && k !== 'token') take(i, k);
    }
    const ei = map.indexOf('email');
    if (ei >= 0 && ei + 1 < n && !map[ei + 1] && (kinds[ei + 1] === 'token' || kinds[ei + 1] == null)) take(ei + 1, 'password');   // right after the email = password
    for (let i = 0; i < n; i++) if (!map[i] && kinds[i] === 'token' && !used.password && used.email) take(i, 'password');
    for (let i = 0; i < n; i++) if (!map[i]) map[i] = 'ignore';
    return map;
  }
  function buildFromColumns(parsed, map) {
    return parsed.rows.map((r, idx) => {
      const d = blank();
      map.forEach((f, i) => { if (f && f !== 'ignore') put(d, f, r[i] || ''); });
      return { row: parsed.rowNumbers[idx], data: d };
    });
  }
  /** Decide the mode: 'columns' when every account is one row with the same separator (or a CSV header), else 'smart'. */
  function detect(text, parse) {
    const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n').map(l => l.trim()).filter(Boolean);
    if (!lines.length) return { mode: 'smart', parsed: null };
    const parsed = parse ? parse(text) : null;
    const withEmail = lines.filter(l => RE_EMAIL_IN.test(l)).length;
    const perLine = withEmail / lines.length >= 0.7 || (parsed && parsed.hasHeader && withEmail / Math.max(1, lines.length - 1) >= 0.8);
    const cols = parsed && parsed.delimiter && parsed.headers.length >= 2 && perLine;
    return { mode: cols ? 'columns' : 'smart', parsed };
  }
  function validate(recs, existing) {
    const seen = {};
    recs.forEach(r => {
      const d = r.data, flags = [];
      d.email = String(d.email || '').trim().toLowerCase();
      if (!d.email) flags.push({ level: 'error', kind: 'no_email', text: 'No email' });
      else if (!RE_EMAIL.test(d.email)) flags.push({ level: 'error', kind: 'bad_email', text: 'Email looks wrong' });
      if (d.totp_secret) {
        const c = cleanB32(d.totp_secret);
        if (/^[A-Z2-7]{16,64}=*$/.test(c)) d.totp_secret = c; else flags.push({ level: 'error', kind: 'bad_2fa', text: 'Invalid 2FA key' });
      }
      if (d.email && RE_EMAIL.test(d.email)) {
        if (existing && existing[d.email]) flags.push({ level: 'fill', kind: 'dup_pool', text: 'Already in pool · fills empty fields' });
        else if (seen[d.email]) flags.push({ level: 'dup', kind: 'dup_file', text: 'Twice in this list (row ' + seen[d.email] + ')' });
        else seen[d.email] = r.row;
      }
      if (!d.password) flags.push({ level: 'warn', kind: 'no_pw', text: 'No password' });
      r.flags = flags;
    });
    return recs;
  }
  CV.gmailParser = { FIELDS, smartParse, guessColumns, buildFromColumns, detect, validate, parseCodes, isB32, isBackup, isPhone };

  /* ------------------------------------------------------------------ */
  /* Part 2 — page                                                       */
  /* ------------------------------------------------------------------ */
  if (typeof document === 'undefined') return;
  function ensureCss() {
    [['import', 'css/pages/import.css'], ['gmails', 'css/pages/gmails.css']].forEach(([k, href]) => {
      if (document.querySelector('link[data-cv-css="' + k + '"]')) return;
      const l = document.createElement('link'); l.rel = 'stylesheet'; l.href = href; l.setAttribute('data-cv-css', k);
      document.head.appendChild(l);
    });
  }
  const CHUNK = 300, MAX_FILE = 5 * 1024 * 1024;
  const FILL_LABEL = { password: 'password', totp_secret: '2FA', backup_codes: 'backup codes', recovery_email: 'recovery email', recovery_phone: 'recovery phone' };
  const DELIM_NAMES = { ',': 'comma', '\t': 'tab', '|': 'pipe', ':': 'colon', ';': 'semicolon' };
  const FIELD_LABEL = {}; FIELDS.forEach(f => { FIELD_LABEL[f.key] = f.label; });
  const SECRET = { password: 1, totp_secret: 1, backup_codes: 1, recovery_phone: 1 };
  const maskVal = v => { v = String(v || ''); return v ? '•'.repeat(Math.min(9, Math.max(6, v.length))) : ''; };
  const maskEmail = e => { e = String(e || ''); const at = e.indexOf('@'); return at < 1 ? e : e.slice(0, Math.min(5, at)) + '•••' + e.slice(at); };

  CV.pages['gmail-import'] = {
    title: 'Import Gmails',
    async render(el) {
      ensureCss();
      const ui = CV.ui, api = CV.api, h = ui.h;
      if (!CV.isAdmin()) { el.appendChild(h('div', { class: 'cv-card' }, ui.empty({ icon: 'lock', title: 'Admins only', text: 'Only admin keys can import Gmails.' }))); return; }
      const P = CV.importParser;
      const st = { step: 1, mode: 'paste', text: '', fileName: '', batch: '', delim: 'auto', header: 'auto', read: 'auto',
        det: null, parsed: null, map: [], recs: [], existing: null, filter: 'all', showN: 100, peek: {}, busy: false, stop: false, result: null };
      const head = h('div', { class: 'cv-im-head' });
      const body = h('div', { class: 'cv-im-body' });
      el.append(head, body);
      function onBeforeUnload(e) { if (st.busy || (st.recs.length && !st.result)) { e.preventDefault(); e.returnValue = ''; } }
      window.addEventListener('beforeunload', onBeforeUnload);
      CV.onLeave(() => { st.stop = true; window.removeEventListener('beforeunload', onBeforeUnload); });

      /* ----- parsing ----- */
      function parseCols() {
        if (!P) return null;
        return P.parse(st.text, { delimiter: st.delim, header: st.header === 'auto' ? undefined : st.header === 'yes' });
      }
      function reparse(keepMap) {
        if (!st.text.trim()) { st.det = null; st.parsed = null; st.recs = []; st.map = []; return; }
        st.det = detect(st.text, () => parseCols());
        const mode = st.read === 'auto' ? st.det.mode : st.read;
        st.parsed = mode === 'columns' ? (st.det.parsed || parseCols()) : null;
        if (st.parsed && !(st.parsed.delimiter && st.parsed.headers.length >= 2)) st.parsed = null;
        if (st.parsed) { if (!keepMap || st.map.length !== st.parsed.headers.length) st.map = guessColumns(st.parsed); st.recs = buildFromColumns(st.parsed, st.map); }
        else { st.map = []; st.recs = smartParse(st.text); }
        validate(st.recs, st.existing);
      }
      function counts() {
        const c = { total: st.recs.length, ready: 0, dup: 0, bad: 0, fill: 0 };
        st.recs.forEach(r => { if (r.flags.some(f => f.level === 'error')) c.bad++; else if (r.flags.some(f => f.level === 'dup')) c.dup++; else if (r.flags.some(f => f.level === 'fill')) c.fill++; else c.ready++; });
        return c;
      }
      const importable = r => !r.flags.some(f => f.level === 'error' || f.level === 'dup');
      async function loadExisting() {
        if (st.existing) return;
        try {
          const r = await api.get('/api/gmails', { limit: 5000 });
          const ex = {}; api.list(r, 'gmails').forEach(g => { if (g.email) ex[String(g.email).toLowerCase()] = 1; });
          st.existing = ex;
        } catch (e) { st.existing = {}; /* the server still skips duplicates */ }
      }

      /* ----- head ----- */
      function stepper() {
        const steps = ['Paste or upload', 'Review'];
        return h('ol', { class: 'cv-im-stepper', 'aria-label': 'Import steps' }, steps.map((s, i) => {
          const n = i + 1, state = n < st.step ? 'is-done' : n === st.step ? 'is-current' : '';
          const dot = h('span', { class: 'cv-im-step-dot', html: n < st.step ? ui.icon('check', { size: 15, stroke: 2.6 }) : String(n) });
          const lab = h('span', { class: 'cv-im-step-label', text: s });
          const inner = n < st.step && !st.busy ? h('button', { type: 'button', class: 'cv-im-step-btn', onClick: () => go(n) }, dot, lab) : h('span', { class: 'cv-im-step-btn' }, dot, lab);
          return h('li', { class: 'cv-im-step ' + state, 'aria-current': n === st.step ? 'step' : null }, inner);
        }));
      }
      function drawHead() {
        const c = st.step === 2 ? counts() : null;
        const text = st.result ? 'Import finished. Every Gmail is encrypted and waits in the pool as free.'
          : st.step === 1 ? 'Paste the list from your seller, or upload a .txt or .csv. Nothing leaves this browser until you press Import.'
          : c.total + (c.total === 1 ? ' Gmail' : ' Gmails') + ' found' + (c.bad + c.dup ? ' — ' + (c.bad + c.dup) + ' need a look' : '') + '. Fix a column if a guess is wrong.';
        head.replaceChildren(
          h('a', { class: 'cv-im-back', href: '#/gmails', html: ui.icon('chevronLeft', { size: 14 }) + 'Gmails' }),
          h('p', { class: 'cv-lead cv-im-lead', text }),
          st.result ? null : stepper());
      }
      async function go(n) {
        st.step = n;
        if (n === 2) { draw(); await loadExisting(); if (!el.isConnected || st.step !== 2) return; validate(st.recs, st.existing); }
        draw();
      }
      function draw() { drawHead(); if (st.result) drawResult(); else if (st.step === 1) drawSource(); else drawReview(); }

      /* ----- step 1: source ----- */
      let detectBox = null, nextBtn = null;
      function drawSource() {
        const seg = h('div', { class: 'cv-seg cv-im-modes', role: 'tablist' });
        [['paste', 'Paste text', 'edit'], ['file', 'Upload file', 'upload']].forEach(m => {
          seg.appendChild(h('button', { type: 'button', role: 'tab', 'aria-selected': String(st.mode === m[0]), class: st.mode === m[0] ? 'is-active' : '', html: ui.icon(m[2], { size: 15 }) + ui.esc(m[1]), onClick: () => { st.mode = m[0]; drawSource(); } }));
        });
        let pane;
        if (st.mode === 'paste') {
          const ta = h('textarea', { class: 'cv-textarea cv-im-paste', spellcheck: 'false', autocomplete: 'off', 'aria-label': 'Paste your Gmails',
            placeholder: 'Paste Gmails here, e.g.\n\nfirst.sample1234@gmail.com:Pa55word:JBSWY3DPEHPK3PXP\nsecond.sample5678@gmail.com | hunter22 | 4077 2301 5512 8890\n\nor blocks:\nthird.sample@gmail.com\nPassword: Xy!92kd\nBackup codes:\n* 4077 2301\n* 5512 8890' });
          ta.value = st.fileName ? '' : st.text;
          ta.addEventListener('input', ui.debounce(() => { st.text = ta.value; st.fileName = ''; reparse(); drawDetect(); }, 250));
          pane = h('div', { class: 'cv-field' }, ta);
        } else {
          const inp = h('input', { type: 'file', accept: '.csv,.txt,.tsv,text/csv,text/plain', class: 'cv-sr-only', id: 'cv-gi-file' });
          const drop = h('label', { class: 'cv-im-drop', for: 'cv-gi-file' },
            h('span', { class: 'cv-im-drop-icon', html: ui.icon('upload', { size: 26 }) }),
            h('b', { text: st.fileName || 'Drop a .txt or .csv file here' }),
            h('span', { class: 'cv-dim', text: st.fileName ? 'Choose another file to replace it' : 'or click to choose · read inside your browser only · max 5 MB' }), inp);
          inp.addEventListener('change', () => { if (inp.files[0]) readFile(inp.files[0]); });
          ['dragenter', 'dragover'].forEach(ev => drop.addEventListener(ev, e => { e.preventDefault(); drop.classList.add('is-over'); }));
          ['dragleave', 'drop'].forEach(ev => drop.addEventListener(ev, e => { e.preventDefault(); drop.classList.remove('is-over'); }));
          drop.addEventListener('drop', e => { const f = e.dataTransfer && e.dataTransfer.files[0]; if (f) readFile(f); });
          pane = drop;
        }
        const batchIn = h('input', { class: 'cv-input', type: 'text', maxlength: '60', placeholder: 'e.g. Seller A · ' + new Date().toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }), value: st.batch, 'aria-label': 'Batch label' });
        batchIn.addEventListener('input', () => { st.batch = batchIn.value; });
        detectBox = h('div', { class: 'cv-im-detect' });
        const left = h('section', { class: 'cv-im-src' }, seg, pane,
          h('label', { class: 'cv-field cv-gi-batch' }, h('span', { class: 'cv-label', text: 'Batch label (optional)' }), batchIn, h('span', { class: 'cv-hint', text: 'Shown on every Gmail from this list, so you can tell sellers apart.' })),
          detectBox);
        const right = h('details', { class: 'cv-im-help' },
          h('summary', { text: 'Formats that work' }),
          h('p', { class: 'cv-muted', text: 'Any order. Separators : | , ; tab are detected, and so is a header row. Backup codes may be "4077 2301" pairs, 8-digit codes or "* " bullets.' }),
          h('pre', { class: 'cv-im-sample', text: 'name@gmail.com:password:JBSWY3DPEHPK3PXP\nname2@gmail.com|password|4077 2301 5512 8890|rec@outlook.com' }),
          h('pre', { class: 'cv-im-sample', text: 'Email,Password,2FA,Backup codes,Recovery\nx@gmail.com,pw,JBSW…,"4077 2301 5512 8890",y@outlook.com' }),
          h('pre', { class: 'cv-im-sample', text: 'x@gmail.com\nPassword: pw123\n2FA: abcd efgh ijkl mnop\nBackup codes:\n* 4077 2301\n* 5512 8890\nRecovery: y@outlook.com' }),
          h('p', { class: 'cv-im-lock', html: ui.icon('lock', { size: 15 }) + 'Stays in this browser until you press Import. Encrypted the moment it is imported.' }));
        nextBtn = ui.button('Continue', { kind: 'primary', icon: 'arrowRight' });
        nextBtn.addEventListener('click', () => { if (st.recs.length) go(2); });
        const clear = st.text ? ui.button('Clear', { kind: 'ghost', onClick: () => { st.text = ''; st.fileName = ''; st.delim = 'auto'; st.header = 'auto'; st.read = 'auto'; reparse(); drawSource(); } }) : null;
        body.replaceChildren(left, right, h('div', { class: 'cv-im-foot' }, h('span', { class: 'cv-im-lock', html: ui.icon('lock', { size: 13 }) + 'Encrypted the moment they are imported.' }), h('span', { class: 'cv-spacer' }), clear, nextBtn));
        drawDetect();
      }
      function readFile(f) {
        if (f.size > MAX_FILE) { ui.toast('File is larger than 5 MB. Split it into smaller files.', 'error'); return; }
        if (!/\.(csv|txt|tsv)$/i.test(f.name) && f.type && !/^text\//.test(f.type)) { ui.toast('Choose a .txt or .csv file.', 'error'); return; }
        const fr = new FileReader();
        fr.onload = () => { st.text = String(fr.result || ''); st.fileName = f.name; st.delim = 'auto'; reparse(); if (el.isConnected) drawSource(); };
        fr.onerror = () => ui.toast('Could not read that file.', 'error');
        fr.readAsText(f);
      }
      function drawDetect() {
        if (!detectBox) return;
        if (nextBtn) nextBtn.disabled = !st.recs.length;
        if (!st.recs.length) {
          detectBox.replaceChildren(h('p', { class: 'cv-dim cv-im-nodata', html: ui.icon('info', { size: 15 }) + (st.text.trim() ? 'No Gmails found in this data.' : 'Add some data to see what we detect.') }));
          return;
        }
        const c = counts();
        const withPw = st.recs.filter(r => r.data.password).length, with2 = st.recs.filter(r => r.data.totp_secret).length, withCodes = st.recs.filter(r => r.data.backup_codes.length).length;
        const how = st.parsed ? 'columns split by ' + (DELIM_NAMES[st.parsed.delimiter] || 'separator') + (st.parsed.hasHeader ? ' · header row' : '') : 'one account per line or block';
        detectBox.replaceChildren(h('div', { class: 'cv-im-detect-top' },
          h('span', { class: 'cv-im-found', html: ui.icon('check', { size: 13 }) + ui.esc(ui.fmtInt(c.total) + (c.total === 1 ? ' Gmail' : ' Gmails') + ' · ' + how + (st.fileName ? ' · ' + st.fileName : '')) })),
          h('p', { class: 'cv-hint', text: withPw + ' with password · ' + with2 + ' with 2FA · ' + withCodes + ' with backup codes' }));
      }

      /* ----- step 2: review ----- */
      function modeLine() {
        const read = h('select', { class: 'cv-select', 'aria-label': 'Read the data as' },
          [['auto', 'Read as: auto (' + (st.det && st.det.mode === 'columns' ? 'columns' : 'smart') + ')'], ['columns', 'Columns (one account per row)'], ['smart', 'Smart (lines and blocks)']].map(o => h('option', { value: o[0], text: o[1], selected: st.read === o[0] ? true : null })));
        read.addEventListener('change', () => { st.read = read.value; reparse(); drawHead(); drawReview(); });
        const kids = [read];
        if (st.parsed) {
          const d = h('select', { class: 'cv-select', 'aria-label': 'Separator' }, [['auto', 'Separator: auto'], [':', 'Colon'], ['|', 'Pipe'], [',', 'Comma'], [';', 'Semicolon'], ['\t', 'Tab']].map(o => h('option', { value: o[0], text: o[1], selected: st.delim === o[0] ? true : null })));
          d.addEventListener('change', () => { st.delim = d.value; reparse(); drawHead(); drawReview(); });
          const hd = h('select', { class: 'cv-select', 'aria-label': 'Header row' }, [['auto', 'Header: auto'], ['yes', 'First row is a header'], ['no', 'No header']].map(o => h('option', { value: o[0], text: o[1], selected: st.header === o[0] ? true : null })));
          hd.addEventListener('change', () => { st.header = hd.value; reparse(); drawHead(); drawReview(); });
          kids.push(d, hd);
        }
        return h('div', { class: 'cv-gi-modeline' }, kids);
      }
      function columnFix() {
        if (!st.parsed) return null;
        const p = st.parsed;
        const rows = p.headers.map((hd, i) => {
          let sample = '';
          for (let k = 0; k < p.rows.length && !sample; k++) sample = p.rows[k][i] || '';
          const f = st.map[i];
          const sel = h('select', { class: 'cv-select', 'aria-label': 'Field for ' + hd }, FIELDS.map(x => h('option', { value: x.key, text: x.label, selected: x.key === f ? true : null })));
          sel.addEventListener('change', () => {
            const nf = sel.value;
            if (!MULTI[nf]) st.map = st.map.map((m, j) => (j !== i && m === nf ? 'ignore' : m));
            st.map[i] = nf;
            st.recs = buildFromColumns(st.parsed, st.map); validate(st.recs, st.existing);
            drawHead(); drawReview();
          });
          const shown = SECRET[f] ? maskVal(sample) : sample;
          return h('div', { class: 'cv-im-mrow' + (f === 'ignore' ? ' is-ignored' : '') },
            h('div', { class: 'cv-im-col' }, h('span', { class: 'cv-im-col-name cv-ellipsis', text: hd }), h('span', { class: 'cv-im-col-sample cv-ellipsis', text: shown || '(empty)' })), sel);
        });
        const warn = !st.map.includes('email') ? h('div', { class: 'cv-im-warn', html: ui.icon('alert', { size: 16 }) + 'No column is matched to <b>Email</b>. Every Gmail needs one.' }) : null;
        const det = h('details', { class: 'cv-im-peek', open: st.colsOpen || !st.map.includes('email') ? true : null },
          h('summary', { text: 'Columns (' + p.headers.length + ') · fix a guess' }), warn, h('div', { class: 'cv-card cv-im-mlist' }, rows));
        det.addEventListener('toggle', () => { st.colsOpen = det.open; });
        return det;
      }
      function drawReview() {
        if (!st.existing) { body.replaceChildren(h('div', { class: 'cv-card cv-im-rv-card' }, ui.skeleton('list', 6))); return; }
        const c = counts();
        const summary = h('p', { class: 'cv-im-summary', text: ui.fmtInt(c.ready) + ' new · ' + (c.fill ? ui.fmtInt(c.fill) + ' already in pool (only their empty codes / 2FA / password get filled) · ' : '') + ui.fmtInt(c.dup) + ' repeated (skipped) · ' + ui.fmtInt(c.bad) + ' need fixing' });
        const fseg = h('div', { class: 'cv-seg' });
        [['all', 'All'], ['look', 'Need a look (' + (c.bad + c.dup) + ')'], ['ready', 'Ready']].forEach(o => {
          fseg.appendChild(h('button', { type: 'button', class: st.filter === o[0] ? 'is-active' : '', text: o[1], onClick: () => { st.filter = o[0]; st.showN = 100; drawReview(); } }));
        });
        const list = st.recs.filter(r => { const fl = r.flags.some(f => f.level === 'error' || f.level === 'dup'); return st.filter === 'all' ? true : st.filter === 'look' ? fl : !fl; });
        const tbody = h('tbody');
        list.slice(0, st.showN).forEach(r => tbody.appendChild(reviewRow(r)));
        const table = h('div', { class: 'cv-table-wrap' }, h('table', { class: 'cv-table cv-im-rtable cv-gi-table' },
          h('thead', null, h('tr', null, ['#', 'Email', 'Password', '2FA', 'Backup', 'Recovery', ''].map(t => h('th', { text: t })))), tbody));
        const more = list.length > st.showN ? ui.button('Show more (' + ui.fmtInt(list.length - st.showN) + ' hidden)', { kind: 'ghost', size: 'sm', onClick: () => { st.showN += 200; drawReview(); } }) : null;
        const card = h('section', { class: 'cv-card cv-card-flush cv-im-rv-card' },
          h('div', { class: 'cv-im-rv-tools' }, fseg),
          list.length ? table : ui.empty({ compact: true, icon: 'check', title: st.filter === 'look' ? 'Nothing needs a look' : 'No rows here', text: st.filter === 'look' ? 'Every Gmail is ready.' : 'Switch the filter to see other rows.' }),
          more ? h('div', { class: 'cv-im-more' }, more) : null);
        progressBox = h('div', { class: 'cv-im-progress', hidden: true });
        const n = st.recs.filter(importable).length;
        const imp = ui.button(n ? 'Import ' + ui.fmtInt(n) + (n === 1 ? ' Gmail' : ' Gmails') : 'Nothing to import', { kind: 'primary', icon: 'upload' });
        imp.disabled = !n;
        imp.addEventListener('click', runImport);
        body.replaceChildren(modeLine(), columnFix() || '', summary, card,
          h('div', { class: 'cv-im-foot-wrap' }, progressBox, h('div', { class: 'cv-im-foot' },
            h('span', { class: 'cv-im-lock', html: ui.icon('lock', { size: 13 }) + (st.batch ? 'Batch: ' + ui.esc(st.batch) : 'No batch label') }), h('span', { class: 'cv-spacer' }),
            ui.button('Back', { kind: 'ghost', onClick: () => go(1) }), imp)));
      }
      let progressBox = null;
      function reviewRow(r) {
        const d = r.data;
        const errs = r.flags.filter(f => f.level === 'error'), dup = r.flags.find(f => f.level === 'dup'), fillF = r.flags.find(f => f.level === 'fill');
        const fix = (field, ph) => {
          const i = h('input', { class: 'cv-input cv-im-fix', value: d[field] || '', placeholder: ph, 'aria-label': ph + ' for row ' + r.row, spellcheck: 'false' });
          i.addEventListener('change', () => { d[field] = i.value.trim(); validate(st.recs, st.existing); drawHead(); drawReview(); });
          return i;
        };
        const emailErr = r.flags.find(f => f.kind === 'no_email' || f.kind === 'bad_email');
        const tfaErr = r.flags.find(f => f.kind === 'bad_2fa');
        let pw = h('span', { class: 'cv-dim', text: '—' });
        if (d.password) {
          const shown = !!st.peek[r.row];
          pw = h('span', { class: 'cv-im-pw' }, h('span', { class: shown ? 'cv-mono' : 'cv-im-dots', text: shown ? d.password : maskVal(d.password) }),
            h('button', { type: 'button', class: 'cv-im-eye', 'aria-label': shown ? 'Hide password' : 'Show password', html: ui.icon(shown ? 'eyeOff' : 'eye', { size: 15 }), onClick: () => { st.peek[r.row] = !shown; drawReview(); } }));
        }
        const status = errs.length ? h('span', { class: 'cv-chip cv-chip-danger cv-gi-flag', text: errs.map(e => e.text).join(' · ') })
          : dup ? h('span', { class: 'cv-chip cv-chip-warn cv-gi-flag', title: 'Skipped', text: dup.text })
          : fillF ? h('span', { class: 'cv-chip cv-gi-flag', title: 'Existing values are never changed', text: fillF.text })
          : h('span', { class: 'cv-chip cv-chip-success cv-gi-flag', html: ui.icon('check', { size: 12 }) + 'Ready' });
        const rec = [d.recovery_email ? maskEmail(d.recovery_email) : null, d.recovery_phone ? d.recovery_phone.slice(0, 4) + '•••' : null].filter(Boolean).join(' · ');
        return h('tr', { class: errs.length ? 'is-bad' : dup ? 'is-dup' : '' },
          h('td', { class: 'cv-dim cv-num', text: String(r.row) }),
          h('td', { class: 'cv-ellipsis' }, emailErr ? fix('email', 'Type the email') : h('span', { text: d.email })),
          h('td', null, pw),
          h('td', null, tfaErr ? fix('totp_secret', 'Fix 2FA key') : d.totp_secret ? h('span', { class: 'cv-im-stored', html: ui.icon('key', { size: 13 }) + 'key' }) : h('span', { class: 'cv-dim', text: '—' })),
          h('td', { class: 'cv-gi-codes', text: d.backup_codes.length ? d.backup_codes.length + ' codes' : '—' }),
          h('td', { class: 'cv-ellipsis cv-gi-codes', text: rec || '—' }),
          h('td', null, status));
      }
      function setProgress(done, total, label) {
        progressBox.hidden = false;
        const pct = total ? Math.min(100, Math.round(done / total * 100)) : 0;
        progressBox.replaceChildren(h('div', { class: 'cv-im-progress-top' }, h('b', { text: label }), h('span', { class: 'cv-num cv-muted', text: pct + '%' })),
          h('div', { class: 'cv-im-bar', role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': String(pct) }, h('i', { style: { width: pct + '%' } })));
      }
      function payload(d) {
        const o = { email: d.email };
        ['password', 'totp_secret', 'recovery_email', 'recovery_phone', 'notes'].forEach(k => { if (d[k]) o[k] = d[k]; });
        if (d.backup_codes.length) o.backup_codes = d.backup_codes.slice();
        return o;
      }
      async function runImport() {
        const rows = st.recs.filter(importable);
        if (!rows.length || st.busy) return;
        st.busy = true; st.stop = false;
        el.querySelectorAll('.cv-im-foot button, .cv-im-rv-card input, .cv-im-rv-card button, .cv-gi-modeline select, .cv-im-mlist select').forEach(b => { b.disabled = true; });
        const res = { created: 0, filled: [], skipped: st.recs.filter(r => !r.flags.some(f => f.level === 'error') && r.flags.some(f => f.level === 'dup')).map(r => r.data.email), errors: [], notSent: st.recs.filter(r => r.flags.some(f => f.level === 'error')), stopped: false };
        for (let i = 0; i < rows.length; i += CHUNK) {
          if (st.stop || !el.isConnected) { res.stopped = true; break; }
          const chunk = rows.slice(i, i + CHUNK);
          setProgress(i, rows.length, 'Importing ' + ui.fmtInt(Math.min(i + chunk.length, rows.length)) + ' of ' + ui.fmtInt(rows.length) + '…');
          try {
            const reqBody = { rows: chunk.map(r => payload(r.data)), batch: st.batch.trim() || null };
            const out = (await api.post('/api/gmails/import', reqBody)) || {};
            res.created += num(out.created);
            if (Array.isArray(out.skipped)) res.skipped.push(...out.skipped); else if (out.skipped) res.skipped.push(...Array(num(out.skipped)).fill('(duplicate)'));
            if (Array.isArray(out.filled)) res.filled.push(...out.filled);
            (out.errors || []).forEach(e => { const rec = chunk[Number(e.row)]; res.errors.push({ row: rec ? rec.row : (e.row != null ? e.row : '?'), error: e.error || 'Failed' }); });
          } catch (e) {
            chunk.forEach(r => res.errors.push({ row: r.row, error: e.message }));
            if (e.status === 401 || e.status === 403) { res.stopped = i + CHUNK < rows.length; break; }
          }
        }
        st.busy = false; st.result = res;
        if (CV.refreshGmailBadge) CV.refreshGmailBadge();
        if (el.isConnected) draw();
        ui.toast(res.created + (res.created === 1 ? ' Gmail' : ' Gmails') + ' added to the pool' + (res.filled.length ? ' · ' + res.filled.length + ' filled' : ''), res.errors.length ? 'warn' : 'success');
      }
      const num = v => Number(v) || 0;

      /* ----- result ----- */
      function drawResult() {
        const r = st.result;
        const nErr = r.errors.length + r.notSent.length;
        const done = h('div', { class: 'cv-im-done' },
          h('div', { class: 'cv-im-done-num cv-num', text: ui.fmtInt(r.created) }),
          h('div', { class: 'cv-im-done-text', text: (r.created === 1 ? 'Gmail added to the pool' : 'Gmails added to the pool') + (st.batch ? ' · ' + st.batch : '') + ' · ' + ui.fmtInt((r.filled || []).length) + ' already in pool got their empty fields filled · ' + ui.fmtInt(r.skipped.length) + ' skipped · ' + ui.fmtInt(nErr) + (nErr === 1 ? ' error' : ' errors') }));
        const fillCard = (r.filled || []).length ? ui.card({ title: 'Filled · already in the pool', subtitle: 'Only empty fields were filled; nothing that was there changed.', body: h('ul', { class: 'cv-gi-skipped' }, r.filled.slice(0, 300).map(f => h('li', { text: (f.email || f) + (f.fields ? ' · ' + f.fields.map(x => FILL_LABEL[x] || x).join(', ') : '') }))) }) : null;
        const skipCard = r.skipped.length ? ui.card({ title: 'Skipped · nothing new to add', subtitle: 'Repeated in the list, or already in the pool with nothing empty to fill.', body: h('ul', { class: 'cv-gi-skipped' }, r.skipped.slice(0, 300).map(e => h('li', { text: e }))) }) : null;
        const errList = r.errors.concat(r.notSent.map(n => ({ row: n.row, error: 'Not sent: ' + n.flags.filter(f => f.level === 'error').map(f => f.text).join(', ') }))).sort((a, b) => (Number(a.row) || 0) - (Number(b.row) || 0));
        const errCard = errList.length ? ui.card({ title: 'Rows that were not imported', subtitle: 'Row numbers match your source data.', cls: 'cv-im-errs', body: h('ul', { class: 'cv-im-errlist' }, errList.slice(0, 300).map(e => h('li', null, h('span', { class: 'cv-chip cv-num', text: 'Row ' + e.row }), h('span', { text: e.error })))) }) : null;
        const stopped = r.stopped ? h('div', { class: 'cv-im-warn', html: ui.icon('alert', { size: 16 }) + 'The import stopped before every row was sent.' }) : null;
        body.replaceChildren(...[stopped, done, fillCard, skipCard, errCard,
          h('div', { class: 'cv-im-foot' }, h('span', { class: 'cv-spacer' }),
            ui.button('Import more', { kind: 'ghost', onClick: () => { Object.assign(st, { step: 1, text: '', fileName: '', recs: [], parsed: null, det: null, map: [], result: null, peek: {}, filter: 'all', existing: null, read: 'auto', delim: 'auto', header: 'auto' }); draw(); } }),
            ui.button('Open the pool', { kind: 'primary', icon: 'arrowRight', href: '#/gmails' }))].filter(Boolean));
      }

      draw();
    },
  };
})();
