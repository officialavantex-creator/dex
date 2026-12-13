/* Assistant: a floating button (bottom right) that opens a chat panel, on every signed-in page except the Console.
   · mock: js/mock/assistant.js · styles: css/assistant.css (prefix cv-as-).
     GET  /api/assistant                      -> { available, reason?, source?, until?, usedToday, maxToday, notice }
     POST /api/assistant/ask {question, threadId?} -> { answer, threadId, usedToday, maxToday }
     GET  /api/assistant/history              -> { threadId, messages: [{id, at, question, answer, ok}] }: the person's
                                                 own most recent thread, read once after a reload
   app.js calls CV.assistant.mount() when the shell is drawn and CV.assistant.unmount() when it is taken away.
   RULES: an answer is TEXT. It is split into paragraphs and simple lists and drawn with text nodes only; nothing
   the model or a person wrote is ever parsed as markup. The thread lives in memory only: no storage, no address. */
(function () {
  'use strict';
  const CV = window.CV = window.CV || {};
  const MAX_LEN = 1500, COUNTER_FROM = 1300;
  const NOTICE = 'Chats may be reviewed to improve the assistant. Do not paste passwords or codes.';
  const NO_KEY = 'The assistant needs a Claude key. Ask your workspace admin to add one in Settings > Integrations.';
  const EXAMPLES = [
    'How do I pick a niche for a faceless channel?',
    'What makes a title and thumbnail get clicks?',
    'How often should a new channel upload?',
    'How do I write a hook for the first 30 seconds?',
  ];
  const NS = 'http://www.w3.org/2000/svg';

  CV.api.messages({
    assistant_off: 'The assistant is switched off.',
    bad_question: d => 'Write a question of up to ' + ((d && d.max) || MAX_LEN) + ' characters.',
    bad_thread: 'This conversation could not be continued. Send the question again.',
  });
  /** The AI did not answer (lib/routes/): the text of the red bubble. ai_failed keeps its general text in
      CV.api (Research uses that code too), so the assistant's own words are picked here. */
  const AI_FAIL = {
    ai_timeout: () => 'The assistant took too long. Try again.',
    ai_empty: d => (d && typeof d.message === 'string' && d.message) || 'No answer came back. Try again.',
    ai_failed: d => (d && typeof d.message === 'string' && d.message) || 'The assistant could not answer. Try again.',
  };
  /** Refusals that come AFTER the server took the question from today's allowance (lib/assistant.js ask). */
  const COUNTED = { ai_failed: 1, ai_timeout: 1, ai_empty: 1, claude_key_refused: 1 };
  const LIMIT_WHO = { assistantPerDay: 'Your limit', assistantWorkspacePerDay: 'The workspace limit' };

  let dom = null;            // the mounted nodes, or null
  let S = fresh();           // everything the panel knows; dropped on unmount
  function fresh() { return { open: false, status: null, statusErr: null, loading: false, threadId: null, msgs: [], pending: false, seq: 0, limitUntil: 0, limitMax: null, limitKind: '', timer: null }; }

  const ui = () => CV.ui;
  const h = (...a) => CV.ui.h(...a);
  function svg(paths, cls) {
    const s = document.createElementNS(NS, 'svg');
    s.setAttribute('viewBox', '0 0 24 24'); s.setAttribute('aria-hidden', 'true'); s.setAttribute('focusable', 'false');
    if (cls) s.setAttribute('class', cls);
    paths.forEach(d => { const p = document.createElementNS(NS, 'path'); p.setAttribute('d', d); s.appendChild(p); });
    return s;
  }
  /** One SVG node. `a` is its attributes, `kids` its child nodes. */
  function sv(tag, a, kids) {
    const n = document.createElementNS(NS, tag);
    Object.keys(a || {}).forEach(k => n.setAttribute(k, String(a[k])));
    (kids || []).forEach(k => n.appendChild(k));
    return n;
  }
  const box = (x, y, w, ht, rx) => sv('rect', rx ? { x, y, width: w, height: ht, rx } : { x, y, width: w, height: ht });
  /** The pixel smile: two steps down on each side and a flat bottom. `u` is the pixel size, `x`/`y` the top left corner, `w` the full width. */
  const smile = (x, y, w, u) => [box(x, y, u, u), box(x + w - u, y, u, u), box(x + u, y + u, u, u), box(x + w - 2 * u, y + u, u, u), box(x + 2 * u, y + 2 * u, w - 4 * u, u)];
  /** The face on the round button: two tall eyes (they blink and follow the pointer) over the pixel smile. */
  function faceIcon() {
    return sv('svg', { viewBox: '0 0 13 9', 'aria-hidden': 'true', focusable: 'false', class: 'cv-as-face' }, [
      sv('g', { class: 'cv-as-eyes' }, [box(3, 1, 1.4, 2.6, 0.3), box(8.6, 1, 1.4, 2.6, 0.3)]),
      sv('g', {}, smile(1, 5, 11, 1.2)),
    ]);
  }
  /** The avatar in the panel header: a small screen with two antennae and the same face on it. */
  function screenIcon() {
    return sv('svg', { viewBox: '0 0 32 32', 'aria-hidden': 'true', focusable: 'false', class: 'cv-as-screen' }, [
      sv('path', { class: 'cv-as-screen-line', d: 'M11 3.5 15 8.5M21 3.5 17 8.5' }),
      sv('circle', { class: 'cv-as-screen-body', cx: 11, cy: 3.5, r: 1.6 }),
      sv('circle', { class: 'cv-as-screen-body', cx: 21, cy: 3.5, r: 1.6 }),
      sv('rect', { class: 'cv-as-screen-body', x: 3, y: 8.5, width: 26, height: 19, rx: 4.5 }),
      sv('rect', { class: 'cv-as-screen-glass', x: 6, y: 11.5, width: 20, height: 13, rx: 2.5 }),
      sv('g', { class: 'cv-as-screen-face' }, [box(11, 14, 2, 3.4, 0.4), box(19, 14, 2, 3.4, 0.4)].concat(smile(9.6, 19.2, 12.8, 1.6))),
    ]);
  }
  /** The eyes on the button look toward the pointer. */
  function look(e) {
    if (!dom || !dom.eyes) return;
    const r = dom.face.getBoundingClientRect();
    const dx = e.clientX - (r.left + r.width / 2), dy = e.clientY - (r.top + r.height / 2);
    const d = Math.hypot(dx, dy) || 1, m = Math.min(1, d / 300);
    dom.eyes.setAttribute('transform', 'translate(' + (dx / d * 1.1 * m).toFixed(2) + ' ' + (dy / d * 0.8 * m).toFixed(2) + ')');
  }
  const ICON_SEND = ['M3.4 20.4 21 12 3.4 3.6l-.01 6.53L15 12 3.39 13.87z'];

  /* ---------- answer text -> paragraphs and lists (text nodes only) ---------- */
  /** `**word**` becomes <strong> with a text node inside; everything else stays the characters it is. */
  function inline(parent, text) {
    const parts = String(text).split(/\*\*([^*\n]+)\*\*/);
    parts.forEach((p, i) => { if (!p) return; parent.appendChild(i % 2 ? h('strong', { text: p }) : document.createTextNode(p)); });
    return parent;
  }
  function richText(text) {
    const out = document.createDocumentFragment();
    const lines = String(text == null ? '' : text).replace(/\r\n?/g, '\n').split('\n');
    let para = null, list = null, kind = '';
    const endPara = () => { para = null; };
    const endList = () => { list = null; kind = ''; };
    lines.forEach(raw => {
      const line = raw.trim();
      if (!line) { endPara(); endList(); return; }
      const b = /^[-*•]\s+(.*)$/.exec(line), n = /^(\d{1,3})[.)]\s+(.*)$/.exec(line), head = /^#{1,6}\s+(.*)$/.exec(line);
      if (b || n) {
        endPara();
        const want = b ? 'ul' : 'ol';
        if (!list || kind !== want) { list = h(want, { class: 'cv-as-list' }); if (n) list.setAttribute('start', String(Number(n[1]))); kind = want; out.appendChild(list); }
        list.appendChild(inline(h('li'), b ? b[1] : n[2]));
        return;
      }
      endList();
      if (head) { endPara(); out.appendChild(h('p', { class: 'cv-as-p' }, h('strong', { text: head[1].replace(/\*\*/g, '') }))); return; }
      if (!para) { para = h('p', { class: 'cv-as-p' }); out.appendChild(para); }
      else para.appendChild(h('br'));
      inline(para, line);
    });
    return out;
  }

  /* ---------- small helpers ---------- */
  function waitText(sec) {
    sec = Math.max(0, Math.round(Number(sec) || 0));
    if (sec < 60) return sec + ' s';
    const m = Math.ceil(sec / 60);
    if (m < 60) return m + ' min';
    const hr = Math.floor(m / 60), rest = m % 60;
    return hr + ' h' + (rest ? ' ' + rest + ' min' : '');
  }
  const str = v => (typeof v === 'string' ? v : '');
  const count = v => (v != null && isFinite(Number(v)) && Number(v) >= 0 ? Math.floor(Number(v)) : null);
  function takeCounts(d) {
    if (!d || typeof d !== 'object' || !S.status) return;
    const u = count(d.usedToday), m = count(d.maxToday);
    if (u != null) S.status.usedToday = u;
    if (m != null) S.status.maxToday = m;
  }
  /** History answer -> [{role, text}]. Reads the usual shapes one field at a time; anything else gives []. */
  function turnsOf(d) {
    const list = d && (Array.isArray(d.messages) ? d.messages : Array.isArray(d.turns) ? d.turns : Array.isArray(d.rows) ? d.rows : null);
    const out = [];
    (list || []).forEach(m => {
      if (!m || typeof m !== 'object') return;
      if (typeof m.question === 'string' || typeof m.answer === 'string') {
        if (str(m.question)) out.push({ role: 'me', text: m.question });
        if (str(m.answer)) out.push({ role: 'bot', text: m.answer });
        return;
      }
      const text = str(m.text) || str(m.content);
      if (text) out.push({ role: m.role === 'user' ? 'me' : 'bot', text });
    });
    return out;
  }

  /* ---------- drawing ---------- */
  function bubble(m) {
    if (m.role === 'me') return h('div', { class: 'cv-as-msg is-me', text: m.text });
    return h('div', { class: 'cv-as-msg is-bot' }, richText(m.text));
  }
  function card(o) {
    return h('div', { class: 'cv-as-card' + (o.tone ? ' is-' + o.tone : ''), role: o.tone === 'danger' ? 'alert' : 'status' },
      h('span', { class: 'cv-as-card-ico' }, ui().iconEl(o.icon || 'info', { size: 16 })),
      h('div', { class: 'cv-as-card-main' },
        o.title ? h('div', { class: 'cv-as-card-title', text: o.title }) : null,
        h('div', { class: 'cv-as-card-text', text: o.text }),
        o.action || null));
  }
  const adminLink = () => (CV.isAdmin && CV.isAdmin() ? h('a', { class: 'cv-as-link', href: '#/settings/integrations', text: 'Open Integrations' }) : null);
  function limitText() {
    const left = Math.max(0, Math.ceil((S.limitUntil - Date.now()) / 1000));
    const max = S.limitMax != null ? S.limitMax : (S.status && count(S.status.maxToday));
    return (LIMIT_WHO[S.limitKind] || 'The limit') + (max ? ' of ' + max + ' questions' : '') + ' for today is used up. ' + (S.limitUntil > 0 ? 'Try again in ' + waitText(left) + '.' : 'Try again tomorrow.');
  }
  const limited = () => S.limitUntil > Date.now() || S.limitUntil === -1;
  const usable = () => !!(S.status && S.status.available !== false) && !S.statusErr;

  function draw() {
    if (!dom) return;
    const log = dom.log;
    const kids = [];
    let state = 'chat';
    if (S.loading && !S.status) { state = 'loading'; kids.push(h('div', { class: 'cv-as-msg is-bot is-typing', 'aria-label': 'Loading' }, h('i'), h('i'), h('i'))); }
    else if (S.statusErr) {
      state = 'error';
      kids.push(card({ tone: 'danger', icon: 'alert', title: 'The assistant did not answer', text: S.statusErr.message || 'Something went wrong.',
        action: h('button', { type: 'button', class: 'cv-as-btn', text: 'Try again', onClick: () => loadStatus(true) }) }));
    } else if (S.status && S.status.available === false) {
      state = 'off';
      const off = S.status.reason === 'off';
      kids.push(card({ icon: 'key', title: off ? 'The assistant is switched off' : 'Almost ready',
        text: off ? 'The assistant is switched off for this workspace.' : NO_KEY, action: off ? null : adminLink() }));
    } else {
      if (!S.msgs.length) {
        kids.push(h('div', { class: 'cv-as-hello' },
          h('div', { class: 'cv-as-hello-title', text: 'Hi' + (CV.account && str(CV.account.name) ? ' ' + CV.account.name.split(' ')[0] : '') + ', what are you working on?' }),
          h('div', { class: 'cv-as-hello-text', text: 'Ask anything about YouTube automation: niches, titles, scripts, uploads.' })));
        kids.push(h('div', { class: 'cv-as-examples', role: 'group', 'aria-label': 'Example questions' },
          EXAMPLES.map(q => h('button', { type: 'button', class: 'cv-as-example', text: q, disabled: S.pending || limited() ? '' : null, onClick: () => send(q) }))));
      }
      S.msgs.forEach(m => {
        if (m.role === 'error') {
          kids.push(card({ tone: 'danger', icon: 'alert', text: m.text,
            action: m.link ? adminLink() : h('button', { type: 'button', class: 'cv-as-btn', text: 'Try again', onClick: () => retry(m) }) }));
        } else kids.push(bubble(m));
      });
      if (S.pending) kids.push(h('div', { class: 'cv-as-msg is-bot is-typing', role: 'status', 'aria-label': 'The assistant is writing' }, h('i'), h('i'), h('i')));
      if (limited()) { dom.limit = card({ tone: 'warn', icon: 'clock', title: 'Limit reached', text: limitText() }); kids.push(dom.limit); }
    }
    log.replaceChildren(...kids);
    log.scrollTop = log.scrollHeight;

    const can = state === 'chat' && usable();
    dom.form.hidden = !can;
    dom.notice.hidden = !can;
    dom.input.disabled = !can || limited();
    dom.newBtn.hidden = !(can && (S.msgs.length || S.threadId));
    drawMeta();
    syncSend();
  }
  function drawMeta() {
    if (!dom) return;
    const st = S.status || {};
    const u = count(st.usedToday), m = count(st.maxToday);
    dom.left.textContent = usable() && u != null && m ? Math.max(0, m - u) + ' of ' + m + ' left today' : '';
    dom.left.title = u != null && m ? u + ' of ' + m + ' used today' : '';
    dom.notice.textContent = str(st.notice).trim() || NOTICE;
  }
  function syncSend() {
    if (!dom) return;
    const n = dom.input.value.length;
    dom.counter.hidden = n < COUNTER_FROM;
    dom.counter.textContent = n + ' / ' + MAX_LEN;
    dom.counter.classList.toggle('is-full', n >= MAX_LEN);
    dom.sendBtn.disabled = S.pending || limited() || !dom.input.value.trim() || dom.input.disabled;
  }
  function grow() {
    if (!dom) return;
    dom.input.style.height = 'auto';
    dom.input.style.height = Math.min(120, dom.input.scrollHeight) + 'px';
  }

  /* ---------- requests ---------- */
  async function loadStatus(focus) {
    if (S.loading) return;
    const my = S;
    S.loading = true; S.statusErr = null; S.status = null; draw();
    try {
      const d = await CV.api.get('/api/assistant');
      if (my !== S) return;
      S.status = {
        available: !(d && d.available === false), reason: str(d && d.reason), source: str(d && d.source), until: d && d.until,
        usedToday: count(d && d.usedToday), maxToday: count(d && d.maxToday), notice: str(d && d.notice),
      };
      const u = S.status.usedToday, m = S.status.maxToday;
      if (S.status.available && u != null && m && u >= m) startLimit(untilUtcMidnight(), m, 'assistantPerDay');
      if (S.status.available && !S.msgs.length && !S.threadId) {
        try {
          const hst = await CV.api.get('/api/assistant/history');
          if (my !== S) return;
          const turns = turnsOf(hst), tid = hst && str(hst.threadId);
          if (tid && turns.length && !S.msgs.length && !S.threadId) { S.msgs = turns; S.threadId = tid; }
        } catch (e) { /* no history: a new thread starts */ }
      }
    } catch (e) {
      if (my !== S) return;
      if (e && e.status === 401) { S.loading = false; return; }
      S.statusErr = e || new Error('Something went wrong.');
    }
    S.loading = false;
    draw();
    if (focus && S.open && dom && !dom.form.hidden) dom.input.focus();
  }
  /** The daily counts start again when the UTC day ends. */
  const untilUtcMidnight = () => { const now = new Date(); return Math.max(1, Math.ceil((Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1) - now.getTime()) / 1000)); };
  function startLimit(sec, max, kind) {
    S.limitUntil = sec ? Date.now() + sec * 1000 : -1;
    S.limitMax = max != null ? max : null;
    S.limitKind = kind || '';
    clearInterval(S.timer);
    if (!sec) return;
    S.timer = setInterval(() => {
      if (S.limitUntil <= Date.now()) { clearInterval(S.timer); S.timer = null; S.limitUntil = 0; draw(); return; }
      if (dom && dom.limit && dom.limit.isConnected) { const t = dom.limit.querySelector('.cv-as-card-text'); if (t) t.textContent = limitText(); }
    }, 1000);
  }
  function send(text) {
    const q = String(text == null ? (dom ? dom.input.value : '') : text).trim().slice(0, MAX_LEN);
    if (!q || S.pending || limited() || !usable()) return;
    if (dom && text == null) { dom.input.value = ''; grow(); }
    S.msgs = S.msgs.filter(m => m.role !== 'error');
    S.msgs.push({ role: 'me', text: q });
    ask(q);
  }
  function retry(m) {
    if (S.pending) return;
    S.msgs = S.msgs.filter(x => x !== m);
    if (m.question) ask(m.question); else draw();
  }
  async function ask(q) {
    const my = S, n = ++S.seq;
    S.pending = true; draw();
    let res = null, err = null;
    try { res = await CV.api.post('/api/assistant/ask', S.threadId ? { question: q, threadId: S.threadId } : { question: q }); }
    catch (e) { err = e || new Error('Something went wrong.'); }
    if (my !== S || n !== S.seq) return;          // signed out, or "New chat" was pressed meanwhile
    S.pending = false;
    if (res) {
      if (str(res.threadId)) S.threadId = res.threadId;
      takeCounts(res);
      // truncated: true = the model stopped at its allowance; the answer already ends with the server's note
      S.msgs.push({ role: 'bot', text: str(res.answer) || 'No answer came back. Try again.' });
    } else if (err.status === 401) { return; }
    else if (err.code === 'no_claude_key' || err.code === 'assistant_off') {
      S.msgs.pop();
      if (S.status) { S.status.available = false; S.status.reason = err.code === 'assistant_off' ? 'off' : 'no_key'; }
    } else if (err.code === 'limit_reached') {
      const d = err.data || {};
      S.msgs.pop();
      if (dom && !dom.input.value) { dom.input.value = q; grow(); }      // the question is not lost
      if (d.limit === 'assistantPerDay' && S.status && count(d.max) != null) { S.status.maxToday = count(d.max); S.status.usedToday = count(d.max); }
      startLimit(count(d.retryAfterSec) || 0, count(d.max), str(d.limit));
    } else {
      if (err.code === 'bad_thread') S.threadId = null;
      if (COUNTED[err.code] && S.status && S.status.usedToday != null) {                               // a failed call still counts
        S.status.usedToday = S.status.maxToday != null ? Math.min(S.status.maxToday, S.status.usedToday + 1) : S.status.usedToday + 1;
      }
      const refused = err.code === 'claude_key_refused';
      const text = AI_FAIL[err.code] ? AI_FAIL[err.code](err.data) : err.message;
      S.msgs.push({ role: 'error', question: q, link: refused, text: text || 'Something went wrong. Try again.' });
    }
    draw();
    if (S.open && dom && !dom.input.disabled) dom.input.focus();
  }
  function newChat() {
    S.seq++; S.pending = false; S.threadId = null; S.msgs = [];
    draw();
    if (dom) dom.input.focus();
  }

  /* ---------- open / close ---------- */
  function setOpen(on) {
    if (!dom || S.open === on) return;
    S.open = on;
    dom.panel.hidden = !on;
    dom.toggle.setAttribute('aria-expanded', String(on));
    dom.toggle.setAttribute('aria-label', on ? 'Close the assistant' : 'Open the assistant');
    dom.root.classList.toggle('is-open', on);
    if (on) {
      if (!S.status && !S.loading) loadStatus(true); else draw();
      requestAnimationFrame(() => { if (!dom || !S.open) return; (dom.form.hidden ? dom.closeBtn : dom.input).focus(); });
    } else if (dom.panel.contains(document.activeElement) || document.activeElement === document.body) dom.toggle.focus();
  }
  function onKey(e) {
    if (!dom || !S.open) return;
    if (document.querySelector('.cv-overlay, .cv-palette-overlay')) return;      // a dialog on top owns the keyboard
    const inside = dom.panel.contains(document.activeElement);
    if (e.key === 'Escape' && (inside || document.activeElement === document.body || document.activeElement === dom.toggle)) { e.preventDefault(); setOpen(false); return; }
    if (e.key === 'Tab' && inside) {
      const f = Array.from(dom.panel.querySelectorAll('a[href],button:not([disabled]),textarea:not([disabled])')).filter(x => x.offsetParent);
      if (!f.length) return;
      if (e.shiftKey && document.activeElement === f[0]) { e.preventDefault(); f[f.length - 1].focus(); }
      else if (!e.shiftKey && document.activeElement === f[f.length - 1]) { e.preventDefault(); f[0].focus(); }
    }
  }
  function sync() {
    if (!dom) return;
    const hide = false;
    if (hide && S.open) setOpen(false);
    dom.root.hidden = hide;
    document.body.classList.toggle('cv-as-on', !hide);
  }

  function mount() {
    if (dom || !CV.ui || !document.body) return;
    const name = ((CV.brand && CV.brand.name) || '') + ' Assistant';
    const toggle = h('button', { type: 'button', class: 'cv-as-toggle', 'aria-label': 'Open the assistant', 'aria-expanded': 'false', 'aria-controls': 'cv-as-panel', title: name.trim() },
      h('span', { class: 'cv-as-toggle-face' }, faceIcon()));   // the face stays while the panel is open; the panel has its own Close
    const newBtn = h('button', { type: 'button', class: 'cv-as-hbtn cv-as-new', title: 'New chat', 'aria-label': 'New chat', hidden: true }, ui().iconEl('plus', { size: 15 }), h('span', { text: 'New chat' }));
    const closeBtn = h('button', { type: 'button', class: 'cv-as-hbtn', title: 'Close', 'aria-label': 'Close' }, ui().iconEl('x', { size: 15 }));
    const log = h('div', { class: 'cv-as-log', role: 'log', 'aria-live': 'polite', 'aria-label': 'Conversation', tabindex: '-1' });
    const input = h('textarea', { class: 'cv-as-input', rows: '1', maxlength: String(MAX_LEN), placeholder: 'Ask a question', 'aria-label': 'Your question', autocomplete: 'off', enterkeyhint: 'send' });
    const sendBtn = h('button', { type: 'submit', class: 'cv-as-send', title: 'Send', 'aria-label': 'Send', disabled: '' }, svg(ICON_SEND));
    const counter = h('span', { class: 'cv-as-counter cv-num', hidden: true, 'aria-live': 'polite' });
    const left = h('span', { class: 'cv-as-left cv-num' });
    const notice = h('p', { class: 'cv-as-notice', text: NOTICE });
    const form = h('form', { class: 'cv-as-form', novalidate: '' }, h('div', { class: 'cv-as-row' }, input, sendBtn), h('div', { class: 'cv-as-meta' }, left, counter));
    const panel = h('section', { class: 'cv-as-panel', id: 'cv-as-panel', role: 'dialog', 'aria-label': name.trim(), hidden: true },
      h('header', { class: 'cv-as-head' },
        h('span', { class: 'cv-as-av' }, screenIcon()),
        h('div', { class: 'cv-as-who' }, h('strong', { class: 'cv-as-name', text: name.trim() }), h('small', { class: 'cv-as-sub', text: 'YouTube automation help' })),
        newBtn, closeBtn),
      log, form, notice);
    /* the panel keeps the light look in both themes: the light tokens apply inside this element */
    const root = h('div', { class: 'cv-as', 'data-theme': 'light' }, panel, toggle);

    toggle.addEventListener('click', () => setOpen(!S.open));
    closeBtn.addEventListener('click', () => setOpen(false));
    newBtn.addEventListener('click', newChat);
    form.addEventListener('submit', e => { e.preventDefault(); send(); });
    input.addEventListener('input', () => { grow(); syncSend(); });
    input.addEventListener('keydown', e => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); } });
    document.addEventListener('keydown', onKey);
    window.addEventListener('hashchange', sync);

    dom = { root, toggle, panel, log, form, input, sendBtn, counter, left, notice, newBtn, closeBtn, limit: null,
      face: toggle.querySelector('.cv-as-toggle-face'), eyes: toggle.querySelector('.cv-as-eyes') };
    if (!window.matchMedia || !window.matchMedia('(hover: none)').matches) window.addEventListener('mousemove', look, { passive: true });
    document.body.appendChild(root);
    sync();
    draw();
  }
  function unmount() {
    if (!dom) return;
    clearInterval(S.timer);
    document.removeEventListener('keydown', onKey);
    window.removeEventListener('hashchange', sync);
    window.removeEventListener('mousemove', look);
    document.body.classList.remove('cv-as-on');
    dom.log.replaceChildren(); dom.input.value = '';
    dom.root.remove();
    dom = null;
    S = fresh();                                   // the next person starts with nothing of this one
  }

  CV.assistant = { mount, unmount, sync, open: () => setOpen(true), close: () => setOpen(false) };
})();
