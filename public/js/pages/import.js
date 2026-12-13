/* Import page (sleek pass: one calm column, wizard kept) (admin only).
   Classes prefixed cv-im-.
   Part 1: pure parser (no DOM) — exposed as CV.importParser so it can be unit-tested in node.
   Part 2: the 3-step wizard page (Source → Match columns → Review). */
(function () {
  'use strict';
  var root = typeof window !== 'undefined' ? window : globalThis;
  var CV = root.CV = root.CV || {};
  CV.pages = CV.pages || {};

  /* ------------------------------------------------------------------ */
  /* Part 1 — parser                                                     */
  /* ------------------------------------------------------------------ */

  var DELIMS = [',', '\t', '|', ';', ':'];
  var STATUSES = ['active', 'monetized', 'strike', 'sold', 'banned', 'paused'];

  var FIELDS = [
    { key: 'url', label: 'Channel URL' },
    { key: 'gmail', label: 'Gmail' },
    { key: 'password', label: 'Password' },
    { key: 'totp_secret', label: '2FA key' },
    { key: 'backup_codes', label: 'Backup codes' },
    { key: 'recovery_email', label: 'Recovery email' },
    { key: 'recovery_phone', label: 'Recovery phone' },
    { key: 'team', label: 'Team' },
    { key: 'niche', label: 'Niche' },
    { key: 'status', label: 'Status' },
    { key: 'notes', label: 'Notes' },
    { key: 'ignore', label: 'Ignore' }
  ];

  var RE_EMAIL = /^[^\s@:|,;]+@[^\s@:|,;]+\.[a-z]{2,}$/i;
  var RE_YT = /(^|\/\/|\.)(youtube\.com|youtu\.be)\b|^@[\w.\-]{3,}$|^UC[\w-]{22}$/i;
  var RE_URLISH = /^(https?:\/\/|www\.)/i;
  var RE_BACKUP = /^\d{4}\s?\d{4}([\s,;\/]+\d{4}\s?\d{4})*$/;
  var RE_PHONE = /^\+?[\d\s().\-]{7,18}$/;

  function cleanBase32(v) { return String(v || '').replace(/[\s-]/g, '').toUpperCase(); }
  function isBase32Secret(v, min, max) {
    var s = cleanBase32(v);
    return s.length >= (min || 16) && s.length <= (max || 32) && /^[A-Z2-7]+=*$/.test(s);
  }

  // Split a line into fields with quote support. For ':' the "://" of URLs is never a delimiter.
  function splitLine(line, d) {
    var out = [], cur = '', q = false, i, c;
    for (i = 0; i < line.length; i++) {
      c = line[i];
      if (q) {
        if (c === '"') { if (line[i + 1] === '"') { cur += '"'; i++; } else q = false; }
        else cur += c;
      } else if (c === '"' && cur.trim() === '') { q = true; cur = ''; }
      else if (c === d && !(d === ':' && line.substr(i, 3) === '://')) { out.push(cur); cur = ''; }
      else cur += c;
    }
    out.push(cur);
    return out;
  }

  // Full-text records: respects quoted fields that span lines.
  function splitRecords(text, d) {
    var rows = [], line = '', q = false, i, c;
    for (i = 0; i < text.length; i++) {
      c = text[i];
      if (c === '"') {
        // a quote only opens at the start of a field
        if (!q) { var prev = line.replace(/[ \t]+$/, '').slice(-1); if (line === '' || prev === d || (d === '\t' && /\t$/.test(line))) q = true; }
        else if (text[i + 1] === '"') { line += '""'; i++; continue; }
        else q = false;
        line += c;
      } else if (c === '\n' && !q) { rows.push(line); line = ''; }
      else line += c;
    }
    rows.push(line);
    return rows.map(function (l) { return splitLine(l, d).map(function (s) { return s.trim(); }); })
      .filter(function (r) { return r.some(function (s) { return s !== ''; }); });
  }

  function detectDelimiter(lines) {
    var sample = lines.slice(0, 40), best = null, bestScore = 0;
    DELIMS.forEach(function (d, prio) {
      var counts = sample.map(function (l) { return splitLine(l, d).length; });
      var freq = {}, mode = 1, modeN = 0;
      counts.forEach(function (n) { freq[n] = (freq[n] || 0) + 1; });
      Object.keys(freq).forEach(function (k) {
        var n = +k;
        if (n > 1 && (freq[k] > modeN || (freq[k] === modeN && n > mode))) { mode = n; modeN = freq[k]; }
      });
      if (mode < 2) return;
      var consistency = modeN / sample.length;              // 0..1
      var score = consistency * 100 + Math.min(mode, 12) - prio * 0.3;
      if (score > bestScore) { bestScore = score; best = d; }
    });
    return best; // null = single column
  }

  var HEADER_WORDS = /^(#|no\.?|sr\.?|s\.?no|id|name|title|channel( name| link| url)?|link|url|youtube|yt|e-?mail|g-?mail|mail|login|user(name)?|account|pass(word)?|pwd|2fa.*|totp.*|otp.*|secret|auth.*|backup.*|codes?|recovery.*|phone|mobile|number|team|group|niche|category|status|state|notes?|comments?|remarks?)$/i;

  function looksLikeData(cell) {
    return RE_EMAIL.test(cell) || RE_YT.test(cell) || RE_URLISH.test(cell) || /\d{4,}/.test(cell) || isBase32Secret(cell, 16, 64);
  }

  function detectHeader(rows) {
    if (rows.length < 1) return false;
    var first = rows[0].filter(Boolean);
    if (!first.length) return false;
    if (first.some(looksLikeData)) return false;
    var words = first.filter(function (c) { return HEADER_WORDS.test(c.replace(/[_\-\s]+/g, ' ').trim()) || /mail|pass|link|url|2fa|backup|recovery|phone|team|niche|status|note/i.test(c); }).length;
    if (words >= Math.max(1, Math.ceil(first.length / 3))) return true;
    // no keywords: header if the next row carries data and this one does not
    return rows.length > 1 && rows[1].some(looksLikeData);
  }

  // opts: {delimiter: 'auto'|'none'|one of DELIMS, header: true|false|undefined(auto)}
  function parse(text, opts) {
    opts = opts || {};
    text = String(text || '').replace(/^﻿/, '').replace(/\r\n?/g, '\n');
    var lines = text.split('\n').filter(function (l) { return l.trim() !== ''; });
    if (!lines.length) return { delimiter: null, hasHeader: false, headers: [], rows: [], rowNumbers: [] };
    var d = opts.delimiter && opts.delimiter !== 'auto' ? (opts.delimiter === 'none' ? null : opts.delimiter) : detectDelimiter(lines);
    var rows = d ? splitRecords(text, d) : lines.map(function (l) { return [l.trim()]; });
    var width = rows.reduce(function (m, r) { return Math.max(m, r.length); }, 0);
    rows = rows.map(function (r) { while (r.length < width) r.push(''); return r; });
    var hasHeader = typeof opts.header === 'boolean' ? opts.header : detectHeader(rows);
    var headers = hasHeader ? rows[0].map(function (h, i) { return h || ('Column ' + (i + 1)); })
      : rows[0].map(function (_, i) { return 'Column ' + (i + 1); });
    var body = hasHeader ? rows.slice(1) : rows;
    var rowNumbers = body.map(function (_, i) { return i + (hasHeader ? 2 : 1); }); // 1-based line in the source
    return { delimiter: d, hasHeader: hasHeader, headers: headers, rows: body, rowNumbers: rowNumbers };
  }

  function guessByHeader(h) {
    h = String(h || '').toLowerCase().replace(/[_\-]+/g, ' ').trim();
    if (!h || /^column \d+$/.test(h)) return null;
    if (/backup|codes?$|recovery code/.test(h)) return 'backup_codes';
    if (/recover|secondary|alt/.test(h) && /mail/.test(h)) return 'recovery_email';
    if (/phone|mobile|cell|number|whatsapp/.test(h)) return 'recovery_phone';
    if (/2fa|2 ?step|totp|otp|authenticator|auth key|secret/.test(h)) return 'totp_secret';
    if (/pass|pwd/.test(h)) return 'password';
    if (/mail|login|user ?name|account/.test(h)) return 'gmail';
    if (/channel|url|link|youtube|^yt\b|handle/.test(h)) return 'url';
    if (/team|group|owner/.test(h)) return 'team';
    if (/niche|category|topic/.test(h)) return 'niche';
    if (/status|state/.test(h)) return 'status';
    if (/note|comment|remark|info/.test(h)) return 'notes';
    return null;
  }

  function contentKind(values) {
    var v = values.filter(function (s) { return s !== ''; }).slice(0, 50);
    if (!v.length) return null;
    function share(fn) { return v.filter(fn).length / v.length; }
    if (share(function (s) { return RE_YT.test(s); }) >= 0.6) return 'url';
    if (share(function (s) { return RE_EMAIL.test(s); }) >= 0.6) return 'email';
    if (share(function (s) { return isBase32Secret(s, 16, 32); }) >= 0.6) return 'totp_secret';
    if (share(function (s) { return RE_BACKUP.test(s); }) >= 0.6) return 'backup_codes';
    if (share(function (s) { return RE_PHONE.test(s) && /\d{7,}/.test(s.replace(/\D/g, '')); }) >= 0.6) return 'recovery_phone';
    if (share(function (s) { return STATUSES.indexOf(s.toLowerCase()) >= 0; }) >= 0.6) return 'status';
    if (share(function (s) { return !/\s/.test(s) && s.length >= 4 && s.length <= 64; }) >= 0.8) return 'token';
    return null;
  }

  // -> array of field keys, one per column
  function guessMapping(parsed) {
    var n = parsed.headers.length, map = new Array(n), used = {};
    function take(i, f) { if (f && f !== 'ignore' && f !== 'notes' && used[f]) return false; map[i] = f; used[f] = true; return true; }
    var cols = [];
    for (var i = 0; i < n; i++) cols.push(parsed.rows.map(function (r) { return r[i] || ''; }));
    // 1) header names (only when there is a header row)
    if (parsed.hasHeader) for (i = 0; i < n; i++) { var g = guessByHeader(parsed.headers[i]); if (g) take(i, g); }
    // 2) content
    var kinds = cols.map(contentKind);
    for (i = 0; i < n; i++) {
      if (map[i]) continue;
      var k = kinds[i];
      if (k === 'email') { if (!take(i, 'gmail')) take(i, 'recovery_email'); }
      else if (k && k !== 'token') take(i, k);
    }
    // 3) a plain token right after the Gmail column is almost always the password
    for (i = 0; i < n; i++) {
      if (map[i] || used.password) continue;
      if (kinds[i] === 'token' && i > 0 && map[i - 1] === 'gmail') take(i, 'password');
    }
    for (i = 0; i < n; i++) if (!map[i] && kinds[i] === 'token' && !used.password && used.gmail) take(i, 'password');
    for (i = 0; i < n; i++) if (!map[i]) map[i] = 'ignore';
    return map;
  }

  function normalizeUrl(u) {
    u = String(u || '').trim();
    if (!u) return '';
    if (/^@[\w.\-]+$/.test(u)) return 'https://www.youtube.com/' + u;
    if (/^UC[\w-]{22}$/.test(u)) return 'https://www.youtube.com/channel/' + u;
    if (/^(www\.|m\.)?(youtube\.com|youtu\.be)\//i.test(u)) return 'https://' + u.replace(/^m\./i, 'www.');
    return u.replace(/^http:\/\//i, 'https://').replace(/\/\/m\.youtube/i, '//www.youtube');
  }
  function urlKey(u) {
    return normalizeUrl(u).toLowerCase().replace(/^https?:\/\/(www\.)?/, '').replace(/[?#].*$/, '').replace(/\/(featured|videos|about|shorts|streams)?\/?$/, '');
  }
  function handleOf(u) { var m = /\/(@[\w.\-]+)/.exec(normalizeUrl(u)); return m ? m[1].toLowerCase() : ''; }

  // mapping + parsed -> records [{row, data:{...}}]
  function buildRecords(parsed, mapping) {
    return parsed.rows.map(function (r, idx) {
      var data = {};
      mapping.forEach(function (f, i) {
        var v = (r[i] || '').trim();
        if (!f || f === 'ignore' || !v) return;
        if (f === 'notes' && data.notes) data.notes += ' · ' + v;
        else if (!data[f]) data[f] = v;
      });
      if (data.url) data.url = normalizeUrl(data.url);
      if (data.totp_secret) data.totp_secret = cleanBase32(data.totp_secret);
      if (data.status) { var s = data.status.toLowerCase(); data.status = STATUSES.indexOf(s) >= 0 ? s : ''; if (!data.status) delete data.status; }
      return { row: parsed.rowNumbers[idx], data: data };
    });
  }

  // records -> adds .flags [{kind, level:'error'|'dup'|'warn', text}] ; existing = {urls:Set-like obj, handles:obj}
  function validate(records, existing) {
    existing = existing || { urls: {}, handles: {} };
    var seen = {};
    records.forEach(function (rec) {
      var d = rec.data, flags = [];
      if (!d.url) flags.push({ kind: 'link_missing', level: 'error', text: 'Link missing' });
      else if (!RE_YT.test(d.url)) flags.push({ kind: 'link_bad', level: 'error', text: 'Not a YouTube link' });
      if (d.totp_secret && !isBase32Secret(d.totp_secret, 16, 64)) flags.push({ kind: 'bad_2fa', level: 'error', text: 'Invalid 2FA key' });
      if (d.gmail && !RE_EMAIL.test(d.gmail)) flags.push({ kind: 'bad_email', level: 'warn', text: 'Gmail looks odd' });
      if (d.url) {
        var k = urlKey(d.url), h = handleOf(d.url);
        if (existing.urls[k] || (h && existing.handles[h])) flags.push({ kind: 'dup_vault', level: 'dup', text: 'Duplicate – already in vault' });
        else if (seen[k]) flags.push({ kind: 'dup_file', level: 'dup', text: 'Duplicate in file (row ' + seen[k] + ')' });
        else seen[k] = rec.row;
      }
      rec.flags = flags;
    });
    return records;
  }

  CV.importParser = {
    FIELDS: FIELDS, parse: parse, guessMapping: guessMapping, buildRecords: buildRecords, validate: validate,
    detectDelimiter: detectDelimiter, normalizeUrl: normalizeUrl, urlKey: urlKey, handleOf: handleOf,
    isBase32Secret: isBase32Secret, splitLine: splitLine
  };

  /* ------------------------------------------------------------------ */
  /* Part 2 — page                                                       */
  /* ------------------------------------------------------------------ */
  if (typeof document === 'undefined') return; // node unit tests stop here

  function ensureCss() {
    if (document.querySelector('link[data-cv-css="import"]')) return;
    var l = document.createElement('link');
    l.rel = 'stylesheet'; l.href = 'css/pages/import.css'; l.setAttribute('data-cv-css', 'import');
    document.head.appendChild(l);
  }

  var CHUNK = 300;
  var MAX_FILE = 5 * 1024 * 1024;
  var SECRET_FIELDS = { password: 1, totp_secret: 1, backup_codes: 1, recovery_phone: 1, recovery_email: 1 };
  var DELIM_NAMES = { ',': 'comma', '\t': 'tab', '|': 'pipe', ':': 'colon', ';': 'semicolon' };
  var FIELD_LABEL = {};
  FIELDS.forEach(function (f) { FIELD_LABEL[f.key] = f.label; });

  function maskEmail(e) {
    e = String(e || ''); var at = e.indexOf('@');
    if (at < 1) return e ? e.slice(0, 2) + '•••••' : '';
    return e.slice(0, Math.min(5, at)) + '•••••' + e.slice(at);
  }
  function maskVal(v) { v = String(v || ''); return v ? '•'.repeat(Math.min(9, Math.max(6, v.length))) : ''; }

  CV.pages['import'] = {
    title: 'Import',
    render: function (el) {
      ensureCss();
      var ui = CV.ui, api = CV.api, h = ui.h;
      if (!CV.isAdmin()) { el.appendChild(h('div', { class: 'cv-card' }, ui.empty({ icon: 'lock', title: 'Admins only', text: 'Only admin keys can import channels.' }))); return; }

      var st = {
        step: 1, mode: 'paste', text: '', fileName: '',
        delim: 'auto', header: 'auto',
        parsed: null, mapping: [], records: [], existing: null,
        skipDup: true, update: false, filter: 'all', showN: 100, peek: {},
        busy: false, stop: false, result: null, sentRows: [],
      };

      var head = h('div', { class: 'cv-im-head' });
      var body = h('div', { class: 'cv-im-body' });
      el.appendChild(head); el.appendChild(body);

      // Warn before closing the tab while an import / refresh runs or data is loaded but not imported.
      function onBeforeUnload(e) { if (st.busy || (st.parsed && st.parsed.rows.length && !st.result)) { e.preventDefault(); e.returnValue = ''; } }
      window.addEventListener('beforeunload', onBeforeUnload);
      CV.onLeave(function () { st.stop = true; window.removeEventListener('beforeunload', onBeforeUnload); });

      /* ---------------- shared bits ---------------- */
      function reparse() {
        st.parsed = st.text.trim() ? parse(st.text, { delimiter: st.delim, header: st.header === 'auto' ? undefined : st.header === 'yes' }) : null;
        st.mapping = st.parsed ? guessMapping(st.parsed) : [];
      }
      function rebuild() {
        st.records = st.parsed ? validate(buildRecords(st.parsed, st.mapping), st.existing || undefined) : [];
      }
      function counts() {
        var c = { total: st.records.length, ready: 0, dup: 0, bad: 0 };
        st.records.forEach(function (r) {
          var err = r.flags.some(function (f) { return f.level === 'error'; });
          var dup = r.flags.some(function (f) { return f.level === 'dup'; });
          if (err) c.bad++; else if (dup) c.dup++; else c.ready++;
        });
        c.toImport = c.ready + (st.update || !st.skipDup ? c.dup : 0);
        return c;
      }
      function importable(r) {
        if (r.flags.some(function (f) { return f.level === 'error'; })) return false;
        if (st.skipDup && !st.update && r.flags.some(function (f) { return f.level === 'dup'; })) return false;
        return true;
      }
      function loadExisting() {
        if (st.existing) return Promise.resolve();
        return api.get('/api/channels', { limit: 5000 }).then(function (r) {
          var ex = { urls: {}, handles: {} };
          api.list(r, 'channels').forEach(function (c) {
            var u = c.url || ui.ytUrl(c);
            if (u) ex.urls[urlKey(u)] = 1;
            if (c.handle) ex.handles[(c.handle[0] === '@' ? c.handle : '@' + c.handle).toLowerCase()] = 1;
          });
          st.existing = ex;
        }).catch(function () { st.existing = { urls: {}, handles: {} }; /* server still checks duplicates */ });
      }

      function stepper() {
        var steps = ['Source', 'Match columns', 'Review'];
        return h('ol', { class: 'cv-im-stepper', 'aria-label': 'Import steps' }, steps.map(function (s, i) {
          var n = i + 1, state = n < st.step ? 'is-done' : n === st.step ? 'is-current' : '';
          var canGo = n < st.step && !st.busy && !st.result;
          var dot = h('span', { class: 'cv-im-step-dot', html: n < st.step ? ui.icon('check', { size: 15, stroke: 2.6 }) : String(n) });
          var lab = h('span', { class: 'cv-im-step-label', text: s });
          var inner = canGo ? h('button', { type: 'button', class: 'cv-im-step-btn', onClick: function () { go(n); } }, dot, lab) : h('span', { class: 'cv-im-step-btn' }, dot, lab);
          return h('li', { class: 'cv-im-step ' + state, 'aria-current': n === st.step ? 'step' : null }, inner);
        }));
      }

      function drawHead() {
        var titles = { 1: 'Import channels', 2: 'Match your columns', 3: null };
        var c = st.step === 3 ? counts() : null;
        var title = st.result ? 'Import finished' : st.step === 3
          ? (c.total + (c.total === 1 ? ' row' : ' rows') + ' ready' + (c.bad + c.dup ? ' — ' + (c.bad + c.dup) + ' need a look' : ''))
          : titles[st.step];
        var sub = st.result ? 'Here is what happened. YouTube names, avatars and stats fill in on the next refresh.'
          : st.step === 1 ? 'Bring in many channels at once. Nothing leaves this browser until you press Import.'
          : st.step === 2 ? 'Check that each column goes to the right field.'
          : 'Fix the flagged rows, or import the ready ones.';
        head.replaceChildren(
          h('a', { class: 'cv-im-back', href: '#/channels', html: ui.icon('chevronLeft', { size: 14 }) + 'Channels' }),
          h('p', { class: 'cv-lead cv-im-lead', text: (st.result ? 'Import finished. ' : '') + sub }),
          st.result ? null : stepper());
      }

      function go(n) {
        if (n === 3) {
          // make sure the existing-channel list is in before flags are drawn
          st.step = 3; draw();
          loadExisting().then(function () { if (!el.isConnected || st.step !== 3) return; rebuild(); draw(); });
          return;
        }
        st.step = n; draw();
      }
      function draw() { drawHead(); if (st.result) drawResult(); else if (st.step === 1) drawSource(); else if (st.step === 2) drawMatch(); else drawReview(); window.scrollTo(0, 0); }

      /* ---------------- step 1: source ---------------- */
      function drawSource() {
        var seg = h('div', { class: 'cv-seg cv-im-modes', role: 'tablist' });
        [['paste', 'Paste text', 'edit'], ['file', 'Upload file', 'upload']].forEach(function (m) {
          seg.appendChild(h('button', { type: 'button', role: 'tab', 'aria-selected': st.mode === m[0] ? 'true' : 'false', class: st.mode === m[0] ? 'is-active' : '', html: ui.icon(m[2], { size: 15 }) + ui.esc(m[1]), onClick: function () { st.mode = m[0]; drawSource(); } }));
        });

        var pane;
        if (st.mode === 'paste') {
          var ta = h('textarea', { class: 'cv-textarea cv-im-paste', spellcheck: 'false', autocomplete: 'off', 'aria-label': 'Paste your data',
            placeholder: 'Paste rows here, e.g.\n\nChannel link,Gmail,Password,2FA key,Team\nhttps://youtube.com/@calmrivers,calm.rivers@gmail.com,••••••,JBSW Y3DP …,Falcon\n\nor one account per line:  email:password:2fa' });
          ta.value = st.fileName ? '' : st.text;
          ta.addEventListener('input', ui.debounce(function () { st.text = ta.value; st.fileName = ''; reparse(); drawDetect(); }, 250));
          pane = h('div', { class: 'cv-field' }, ta);
        } else {
          var inp = h('input', { type: 'file', accept: '.csv,.txt,.tsv,text/csv,text/plain', class: 'cv-sr-only', id: 'cv-im-file' });
          var drop = h('label', { class: 'cv-im-drop', for: 'cv-im-file' },
            h('span', { class: 'cv-im-drop-icon', html: ui.icon('upload', { size: 26 }) }),
            h('b', { text: st.fileName ? st.fileName : 'Drop a .csv or .txt file here' }),
            h('span', { class: 'cv-dim', text: st.fileName ? 'Choose another file to replace it' : 'or click to choose · read inside your browser only · max 5 MB' }), inp);
          inp.addEventListener('change', function () { if (inp.files[0]) readFile(inp.files[0]); });
          ['dragenter', 'dragover'].forEach(function (ev) { drop.addEventListener(ev, function (e) { e.preventDefault(); drop.classList.add('is-over'); }); });
          ['dragleave', 'drop'].forEach(function (ev) { drop.addEventListener(ev, function (e) { e.preventDefault(); drop.classList.remove('is-over'); }); });
          drop.addEventListener('drop', function (e) { var f = e.dataTransfer && e.dataTransfer.files[0]; if (f) readFile(f); });
          pane = drop;
        }

        detectBox = h('div', { class: 'cv-im-detect' });
        var left = h('section', { class: 'cv-im-src' }, seg, pane, detectBox);
        var right = h('details', { class: 'cv-im-help' },
          h('summary', { text: 'Formats that work' }),
          h('p', { class: 'cv-muted', text: 'Any order of columns. Separators , tab | : ; are detected, and so is a header row.' }),
          h('pre', { class: 'cv-im-sample', text: 'calm.rivers@gmail.com:Pa55word:JBSWY3DPEHPK3PXP\nnight.owl@gmail.com:hunter22:KRSXG5CTMVRXEZLU' }),
          h('pre', { class: 'cv-im-sample', text: '@calmrivers | calm.rivers@gmail.com | Pa55word | Falcon' }),
          h('pre', { class: 'cv-im-sample', text: 'Channel,Gmail,Password,2FA,Backup codes,Team\nhttps://youtube.com/@x,x@gmail.com,pw,JBSW…,"1234 5678 2345 6789",Falcon' }),
          h('p', { class: 'cv-im-lock', html: ui.icon('lock', { size: 15 }) + 'Your data stays in this browser until you press Import. Secrets are encrypted the moment they are imported.' }));
        body.replaceChildren(left, right, footer());
        drawDetect();
      }
      var detectBox = null, nextBtn = null;

      function readFile(f) {
        if (f.size > MAX_FILE) { ui.toast('File is larger than 5 MB. Split it into smaller files.', 'error'); return; }
        if (!/\.(csv|txt|tsv)$/i.test(f.name) && f.type && !/^text\//.test(f.type)) { ui.toast('Choose a .csv or .txt file.', 'error'); return; }
        var fr = new FileReader();
        fr.onload = function () { st.text = String(fr.result || ''); st.fileName = f.name; reparse(); if (el.isConnected) drawSource(); };
        fr.onerror = function () { ui.toast('Could not read that file.', 'error'); };
        fr.readAsText(f);
      }

      function drawDetect() {
        if (!detectBox) return;
        var p = st.parsed;
        if (nextBtn) nextBtn.disabled = !(p && p.rows.length);
        if (!p || !p.rows.length) {
          detectBox.replaceChildren(h('p', { class: 'cv-dim cv-im-nodata', html: ui.icon('info', { size: 15 }) + (st.text.trim() ? 'No rows found in this data.' : 'Add some data to see what we detect.') }));
          return;
        }
        var dSel = h('select', { class: 'cv-select cv-im-mini', 'aria-label': 'Separator' },
          [['auto', 'Auto (' + (p.delimiter ? DELIM_NAMES[p.delimiter] : 'one column') + ')'], [',', 'Comma'], ['\t', 'Tab'], ['|', 'Pipe'], [':', 'Colon'], [';', 'Semicolon'], ['none', 'No separator']].map(function (o) {
            return h('option', { value: o[0], text: o[1], selected: st.delim === o[0] ? true : null });
          }));
        dSel.addEventListener('change', function () { st.delim = dSel.value; reparse(); drawDetect(); });
        var hSel = h('select', { class: 'cv-select cv-im-mini', 'aria-label': 'Header row' },
          [['auto', 'Header: auto (' + (p.hasHeader ? 'yes' : 'no') + ')'], ['yes', 'First row is a header'], ['no', 'No header row']].map(function (o) {
            return h('option', { value: o[0], text: o[1], selected: st.header === o[0] ? true : null });
          }));
        hSel.addEventListener('change', function () { st.header = hSel.value; reparse(); drawDetect(); });

        var tbl = h('table', { class: 'cv-table cv-im-raw' },
          h('thead', null, h('tr', null, h('th', { text: '#' }), p.headers.map(function (x) { return h('th', { text: x }); }))),
          h('tbody', null, p.rows.slice(0, 5).map(function (r, i) {
            return h('tr', null, h('td', { class: 'cv-dim cv-num', text: String(p.rowNumbers[i]) }), r.map(function (c, j) {
              var f = st.mapping[j];
              return h('td', { class: 'cv-ellipsis', text: SECRET_FIELDS[f] && f !== 'recovery_email' ? maskVal(c) : c });
            }));
          })));
        detectBox.replaceChildren(
          h('div', { class: 'cv-im-detect-top' },
            h('span', { class: 'cv-im-found', html: ui.icon('check', { size: 13 }) + ui.esc(ui.fmtInt(p.rows.length) + (p.rows.length === 1 ? ' row' : ' rows') + ' · ' + p.headers.length + (p.headers.length === 1 ? ' column' : ' columns') + (st.fileName ? ' · ' + st.fileName : '')) }),
            h('span', { class: 'cv-spacer' }), dSel, hSel),
          h('details', { class: 'cv-im-peek' }, h('summary', { text: 'Preview first rows' }),
            h('div', { class: 'cv-table-wrap cv-im-raw-wrap' }, tbl),
            h('p', { class: 'cv-hint', text: 'Secrets are hidden.' })));
      }

      /* ---------------- step 2: match columns ---------------- */
      var previewBox = null;
      function drawMatch() {
        var p = st.parsed;
        rebuild();
        var used = {};
        st.mapping.forEach(function (f) { if (f !== 'ignore' && f !== 'notes') used[f] = (used[f] || 0) + 1; });
        var rows = p.headers.map(function (hd, i) {
          var sample = '';
          for (var k = 0; k < p.rows.length && !sample; k++) sample = p.rows[k][i] || '';
          var f = st.mapping[i];
          var sel = h('select', { class: 'cv-select', 'aria-label': 'Field for ' + hd }, FIELDS.map(function (x) {
            return h('option', { value: x.key, text: x.label, selected: x.key === f ? true : null });
          }));
          sel.addEventListener('change', function () {
            var nf = sel.value;
            // one column per field (Notes may take several): free the other column
            if (nf !== 'ignore' && nf !== 'notes') st.mapping = st.mapping.map(function (m, j) { return j !== i && m === nf ? 'ignore' : m; });
            st.mapping[i] = nf; drawMatch();
          });
          var shown = SECRET_FIELDS[f] && f !== 'recovery_email' ? maskVal(sample) : sample;
          return h('div', { class: 'cv-im-mrow' + (f === 'ignore' ? ' is-ignored' : '') },
            h('div', { class: 'cv-im-col' }, h('span', { class: 'cv-im-col-name cv-ellipsis', text: hd }), h('span', { class: 'cv-im-col-sample cv-ellipsis', text: shown || '(empty)' })),
            sel);
        });
        var warn = !used.url ? h('div', { class: 'cv-im-warn', html: ui.icon('alert', { size: 16 }) + 'No column is matched to <b>Channel URL</b>. Every row needs a channel link.' }) : null;
        previewBox = h('p', { class: 'cv-im-summary' });
        var left = h('section', { class: 'cv-im-match' }, previewBox, warn, h('div', { class: 'cv-card cv-im-mlist' }, rows));
        body.replaceChildren(left, footer());
        drawPreview();
      }
      function drawPreview() {
        var c = counts();
        var look = c.bad + c.dup;
        previewBox.innerHTML = ui.esc(ui.fmtInt(c.total)) + ' ' + (c.total === 1 ? 'row' : 'rows') + ' found' +
          (look ? ' · <span class="cv-im-look">' + look + ' need a look</span>' : ' · all look fine') + '. Guessed from the header names and values.';
      }

      /* ---------------- step 3: review ---------------- */
      function drawReview() {
        if (!st.existing) { body.replaceChildren(h('div', { class: 'cv-card cv-im-rv-card' }, ui.skeleton('list', 6))); return; }
        var c = counts();
        var tiles = h('p', { class: 'cv-im-summary', text: ui.fmtInt(c.ready) + ' ready · ' + ui.fmtInt(c.dup) + ' duplicate' + (c.dup ? (st.update ? ' (will update)' : st.skipDup ? ' (skipped)' : ' (sent)') : '') + ' · ' + ui.fmtInt(c.bad) + ' need fixing · ' + ui.fmtInt(c.total) + ' total' });

        var fseg = h('div', { class: 'cv-seg' });
        [['all', 'All rows'], ['look', 'Need a look (' + (c.bad + c.dup) + ')'], ['ready', 'Ready']].forEach(function (o) {
          fseg.appendChild(h('button', { type: 'button', class: st.filter === o[0] ? 'is-active' : '', text: o[1], onClick: function () { st.filter = o[0]; st.showN = 100; drawReview(); } }));
        });
        var list = st.records.filter(function (r) {
          var flagged = r.flags.some(function (f) { return f.level === 'error' || f.level === 'dup'; });
          return st.filter === 'all' ? true : st.filter === 'look' ? flagged : !flagged;
        });
        var tbody = h('tbody');
        list.slice(0, st.showN).forEach(function (r) { tbody.appendChild(reviewRow(r)); });
        var table = h('div', { class: 'cv-table-wrap' }, h('table', { class: 'cv-table cv-im-rtable' },
          h('thead', null, h('tr', null, ['#', 'Channel (YouTube)', 'Gmail', 'Password', '2FA key', 'Team', 'Status'].map(function (t) { return h('th', { text: t }); }))), tbody));
        var more = list.length > st.showN ? ui.button('Show ' + Math.min(200, list.length - st.showN) + ' more (' + ui.fmtInt(list.length - st.showN) + ' hidden)', { kind: 'ghost', size: 'sm', onClick: function () { st.showN += 200; drawReview(); } }) : null;
        var tableCard = h('section', { class: 'cv-card cv-card-flush cv-im-rv-card' },
          h('div', { class: 'cv-im-rv-tools' }, fseg, h('span', { class: 'cv-spacer' }), h('span', { class: 'cv-hint', text: 'Type in a flagged box to fix it.' })),
          list.length ? table : ui.empty({ compact: true, icon: 'check', title: st.filter === 'look' ? 'Nothing needs a look' : 'No rows here', text: st.filter === 'look' ? 'Every row is ready.' : 'Switch the filter to see other rows.' }),
          more ? h('div', { class: 'cv-im-more' }, more) : null);
        body.replaceChildren(tiles, tableCard, footer());
      }

      function reviewRow(r) {
        var d = r.data;
        var errs = r.flags.filter(function (f) { return f.level === 'error'; });
        var dup = r.flags.find(function (f) { return f.level === 'dup'; });
        var linkErr = r.flags.find(function (f) { return f.kind === 'link_missing' || f.kind === 'link_bad'; });
        var tfaErr = r.flags.find(function (f) { return f.kind === 'bad_2fa'; });
        function fixInput(field, ph) {
          var i = h('input', { class: 'cv-input cv-im-fix', value: d[field] || '', placeholder: ph, 'aria-label': ph + ' for row ' + r.row, spellcheck: 'false' });
          i.addEventListener('change', function () {
            var v = i.value.trim();
            if (field === 'url') d.url = v ? normalizeUrl(v) : ''; else d.totp_secret = v ? v.replace(/[\s-]/g, '').toUpperCase() : '';
            if (!d[field]) delete d[field];
            validate(st.records, st.existing); drawHead(); drawReview();
          });
          return i;
        }
        var chCell = linkErr ? fixInput('url', 'Paste channel link') : h('div', { class: 'cv-im-ch' }, h('span', { html: ui.icon('yt') }),
          h('a', { class: 'cv-ellipsis', href: d.url, target: '_blank', rel: 'noopener noreferrer', text: (handleOf(d.url) || d.url.replace(/^https?:\/\/(www\.)?/, '')) }));
        var pwCell;
        if (d.password) {
          var shown = !!st.peek[r.row];
          pwCell = h('span', { class: 'cv-im-pw' }, h('span', { class: shown ? 'cv-mono' : 'cv-im-dots', text: shown ? d.password : maskVal(d.password) }),
            h('button', { type: 'button', class: 'cv-im-eye', 'aria-label': shown ? 'Hide password' : 'Show password', html: ui.icon(shown ? 'eyeOff' : 'eye', { size: 15 }), onClick: function () { st.peek[r.row] = !shown; drawReview(); } }));
        } else pwCell = h('span', { class: 'cv-dim', text: '—' });
        var tfaCell = tfaErr ? fixInput('totp_secret', 'Fix 2FA key') : d.totp_secret ? h('span', { class: 'cv-im-stored', html: ui.icon('key', { size: 14 }) + 'stored' }) : h('span', { class: 'cv-dim', text: '—' });
        var status;
        if (errs.length) status = h('span', { class: 'cv-chip cv-chip-danger', html: ui.icon('x', { size: 13 }) + ui.esc(errs.map(function (e) { return e.text; }).join(' · ')) });
        else if (dup) status = h('span', { class: 'cv-chip cv-chip-warn', title: st.update ? 'Already exists: its non-empty fields update that channel' : st.skipDup ? 'Skipped (Skip duplicates is on)' : 'Will be sent; the server rejects real duplicates', html: ui.icon('alert', { size: 13 }) + ui.esc(dup.text) });
        else status = h('span', { class: 'cv-chip cv-chip-success', html: ui.icon('check', { size: 13 }) + 'Ready' });
        var warn = r.flags.find(function (f) { return f.level === 'warn'; });
        return h('tr', { class: errs.length ? 'is-bad' : dup ? 'is-dup' : '' },
          h('td', { class: 'cv-dim cv-num', text: String(r.row) }),
          h('td', { class: 'cv-im-chcell' }, chCell),
          h('td', { class: 'cv-ellipsis', title: warn ? warn.text : null, text: d.gmail ? maskEmail(d.gmail) : '—' }),
          h('td', null, pwCell), h('td', null, tfaCell),
          h('td', null, d.team ? h('span', { class: 'cv-im-team', text: d.team }) : h('span', { class: 'cv-dim', text: '—' })),
          h('td', null, status));
      }

      /* ---------------- footer (per step) ---------------- */
      function footer() {
        var lock = h('span', { class: 'cv-im-lock', html: ui.icon('lock', { size: 13 }) + 'Encrypted the moment they are imported.' });
        if (st.step === 1) {
          nextBtn = ui.button('Continue', { kind: 'primary', icon: 'arrowRight' });
          nextBtn.disabled = !(st.parsed && st.parsed.rows.length);
          nextBtn.addEventListener('click', function () { if (st.parsed && st.parsed.rows.length) go(2); });
          var clear = st.text ? ui.button('Clear', { kind: 'ghost', onClick: function () { st.text = ''; st.fileName = ''; st.parsed = null; st.mapping = []; st.delim = 'auto'; st.header = 'auto'; drawSource(); } }) : null;
          return h('div', { class: 'cv-im-foot' }, lock, h('span', { class: 'cv-spacer' }), clear, nextBtn);
        }
        if (st.step === 2) {
          return h('div', { class: 'cv-im-foot' }, lock, h('span', { class: 'cv-spacer' }),
            ui.button('Back', { kind: 'ghost', onClick: function () { go(1); } }),
            ui.button('Continue', { kind: 'primary', icon: 'arrowRight', onClick: function () { go(3); } }));
        }
        var c = counts();
        var sw = h('input', { type: 'checkbox', checked: st.skipDup ? true : null });
        sw.addEventListener('change', function () { st.skipDup = sw.checked; drawHead(); drawReview(); });
        // mode:'update' → rows whose channel already exists merge their non-empty logins/team/niche/status/notes into it
        var up = h('input', { type: 'checkbox', checked: st.update ? true : null });
        up.addEventListener('change', function () { st.update = up.checked; drawHead(); drawReview(); });
        var imp = ui.button(c.toImport ? 'Import ' + ui.fmtInt(c.toImport) + (c.toImport === 1 ? ' channel' : ' channels') : 'Nothing to import', { kind: 'primary', icon: 'upload' });
        imp.disabled = !c.toImport || !st.existing;
        imp.addEventListener('click', function () { runImport(); });
        progressBox = h('div', { class: 'cv-im-progress', hidden: true });
        return h('div', { class: 'cv-im-foot-wrap' },
          progressBox,
          h('div', { class: 'cv-im-foot' },
            h('label', { class: 'cv-im-skip', title: 'Fill in new passwords, 2FA keys, backup codes, team or status for channels you already have' }, h('span', { class: 'cv-switch' }, up, h('span')), 'Update channels that already exist'),
            st.update ? null : h('label', { class: 'cv-im-skip' }, h('span', { class: 'cv-switch' }, sw, h('span')), 'Skip duplicates'),
            h('span', { class: 'cv-im-sep' }), lock, h('span', { class: 'cv-spacer' }),
            ui.button('Back', { kind: 'ghost', onClick: function () { go(2); } }), imp));
      }
      var progressBox = null;

      function setProgress(box, done, total, label, onStop) {
        box.hidden = false;
        var pct = total ? Math.min(100, Math.round(done / total * 100)) : 0;
        box.replaceChildren(
          h('div', { class: 'cv-im-progress-top' }, h('b', { text: label }), h('span', { class: 'cv-num cv-muted', text: pct + '%' }),
            onStop ? h('span', { class: 'cv-spacer' }) : null, onStop ? ui.button('Stop', { kind: 'ghost', size: 'sm', icon: 'x', onClick: onStop }) : null),
          h('div', { class: 'cv-im-bar', role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': String(pct) }, h('i', { style: { width: pct + '%' } })));
      }

      /* ---------------- import ---------------- */
      function payload(d) {
        var o = {};
        ['url', 'gmail', 'password', 'totp_secret', 'backup_codes', 'recovery_email', 'recovery_phone', 'team', 'niche', 'status', 'notes'].forEach(function (k) { if (d[k]) o[k] = d[k]; });
        return o;
      }
      function runImport() {
        var rows = st.records.filter(importable);
        if (!rows.length || st.busy) return;
        var skippedLocal = st.records.filter(function (r) { return !r.flags.some(function (f) { return f.level === 'error'; }) && !importable(r); }).length;
        var notSent = st.records.filter(function (r) { return r.flags.some(function (f) { return f.level === 'error'; }); });
        st.busy = true; st.stop = false;
        el.querySelectorAll('.cv-im-foot button, .cv-im-foot input, .cv-im-rv-card input, .cv-im-rv-card button').forEach(function (b) { b.disabled = true; });
        var res = { created: 0, updated: 0, skipped: skippedLocal, errors: [], notSent: notSent, stopped: false, total: rows.length };
        var i = 0;
        function next() {
          if (st.stop || !el.isConnected) { res.stopped = i < rows.length; return finish(); }
          if (i >= rows.length) return finish();
          var chunk = rows.slice(i, i + CHUNK);
          setProgress(progressBox, i, rows.length, 'Importing ' + ui.fmtInt(Math.min(i + chunk.length, rows.length)) + ' of ' + ui.fmtInt(rows.length) + '…', null);
          return api.post('/api/import', { rows: chunk.map(function (r) { return payload(r.data); }), skipDuplicates: st.skipDup, mode: st.update ? 'update' : 'skip' }).then(function (out) {
            out = out || {};
            res.created += Number(out.created) || 0;
            res.updated += Number(out.updated) || 0;
            res.skipped += Number(out.skipped) || 0;
            (out.errors || []).forEach(function (e) {
              var idx = Number(e.row);
              var rec = isFinite(idx) && chunk[idx] ? chunk[idx] : null;          // server row = index inside the chunk
              res.errors.push({ row: rec ? rec.row : (e.row != null ? e.row : '?'), error: e.error || 'Failed' });
            });
            i += chunk.length;
            return next();
          }).catch(function (e) {
            chunk.forEach(function (r) { res.errors.push({ row: r.row, error: e.message }); });
            i += chunk.length;
            if (e.status === 401 || e.status === 403) { res.stopped = i < rows.length; return finish(); }
            return next();
          });
        }
        function finish() {
          st.busy = false; st.result = res;
          if (CV.paletteInvalidate) CV.paletteInvalidate();
          if (el.isConnected) draw();
          ui.toast(res.created + (res.created === 1 ? ' channel' : ' channels') + ' imported' + (res.updated ? ' · ' + res.updated + ' updated' : ''), res.errors.length ? 'warn' : 'success');
        }
        next();
      }

      /* ---------------- result + refresh ---------------- */
      function drawResult() {
        var r = st.result;
        var nErr = r.errors.length + r.notSent.length;
        var tiles = h('div', { class: 'cv-im-done' },
          h('div', { class: 'cv-im-done-num cv-num', text: ui.fmtInt(r.created) }),
          h('div', { class: 'cv-im-done-text', text: (r.created === 1 ? 'channel created' : 'channels created') + (r.updated || st.update ? ' · ' + ui.fmtInt(r.updated || 0) + ' updated' : '') + ' · ' + ui.fmtInt(r.skipped) + (st.update ? ' skipped (unchanged or duplicate)' : ' skipped as duplicates') + ' · ' + ui.fmtInt(nErr) + (nErr === 1 ? ' error' : ' errors') }));
        var errList = r.errors.concat(r.notSent.map(function (n) { return { row: n.row, error: 'Not sent: ' + n.flags.filter(function (f) { return f.level === 'error'; }).map(function (f) { return f.text; }).join(', ') }; }))
          .sort(function (a, b) { return (Number(a.row) || 0) - (Number(b.row) || 0); });
        var errCard = errList.length ? ui.card({
          title: 'Rows that were not imported', subtitle: 'Row numbers match your source data.', cls: 'cv-im-errs',
          body: h('ul', { class: 'cv-im-errlist' }, errList.slice(0, 300).map(function (e) { return h('li', null, h('span', { class: 'cv-chip cv-num', text: 'Row ' + e.row }), h('span', { text: e.error })); })),
        }) : null;
        var stopped = r.stopped ? h('div', { class: 'cv-im-warn', html: ui.icon('alert', { size: 16 }) + 'The import stopped before every row was sent.' }) : null;

        var refreshBox = h('div', { class: 'cv-im-progress', hidden: true });
        var refreshBtn = ui.button('Refresh stats now', { kind: 'outline', icon: 'refresh', size: 'sm' });
        refreshBtn.hidden = !r.created;
        refreshBtn.addEventListener('click', function () { runRefresh(refreshBtn, refreshBox); });
        var refreshCard = h('section', { class: 'cv-card cv-im-refresh' },
          h('div', { class: 'cv-row cv-row-wrap' },
            h('div', { class: 'cv-stack', style: { gap: '4px', flex: '1', minWidth: '240px' } },
              h('h3', { class: 'cv-card-title', text: 'Fetch YouTube names, avatars and stats' }),
              h('p', { class: 'cv-muted', text: r.created ? 'New channels show only their link until a refresh runs. The nightly job does it too; this runs it now, 8 channels at a time.' : 'Nothing new was created, so there is nothing to refresh.' })),
            refreshBtn),
          refreshBox);
        body.replaceChildren(stopped || '', tiles, refreshCard, errCard || '',
          h('div', { class: 'cv-im-foot' }, h('span', { class: 'cv-spacer' }),
            ui.button('Import more', { kind: 'ghost', onClick: resetAll }),
            ui.button('Open channels', { kind: 'primary', icon: 'arrowRight', href: '#/channels' })));
      }

      function runRefresh(btn, box) {
        if (st.busy) return;
        var target = st.result.created, done = 0, failed = 0, seen = {};
        st.busy = true; st.stop = false; btn.disabled = true;
        var stop = function () { st.stop = true; };
        setProgress(box, 0, target, 'Refreshing 0 of ' + ui.fmtInt(target) + '…', stop);
        function round() {
          if (st.stop || !el.isConnected) return end('Stopped');
          api.post('/api/refresh-batch').then(function (out) {
            out = out || {};
            var items = Array.isArray(out.items) ? out.items : [];
            var fresh = items.filter(function (it) { return it && it.id && !seen[it.id]; });
            items.forEach(function (it) { if (it && it.id) seen[it.id] = 1; });
            var n = items.length ? fresh.length : (Number(out.refreshed) || 0) + (Number(out.failed) || 0);
            done += n;
            failed += items.length ? fresh.filter(function (it) { return !it.ok; }).length : (Number(out.failed) || 0);
            var looped = items.length && !fresh.length;
            if (!n || looped || done >= target || out.remaining === 0) return end('Done');
            setProgress(box, done, target, 'Refreshing ' + ui.fmtInt(Math.min(done, target)) + ' of ' + ui.fmtInt(target) + '…', stop);
            round();
          }).catch(function (e) { ui.toast(e.message, 'error'); end('Stopped'); });
        }
        function end(how) {
          st.busy = false; btn.disabled = false;
          if (!el.isConnected) return;
          setProgress(box, how === 'Done' ? target : done, target, how === 'Done'
            ? 'Refresh finished — ' + ui.fmtInt(Math.min(done, target)) + ' refreshed' + (failed ? ', ' + failed + ' failed (will retry tonight)' : '')
            : 'Stopped after ' + ui.fmtInt(done) + ' channels', null);
          btn.querySelector('svg') && (btn.lastChild.textContent = how === 'Done' ? 'Refresh again' : 'Continue refresh');
          if (CV.paletteInvalidate) CV.paletteInvalidate();
        }
        round();
      }

      function resetAll() {
        st.step = 1; st.text = ''; st.fileName = ''; st.parsed = null; st.mapping = []; st.records = [];
        st.result = null; st.peek = {}; st.filter = 'all'; st.showN = 100; st.existing = null; st.delim = 'auto'; st.header = 'auto';
        draw();
      }

      draw();
    }
  };
})();
