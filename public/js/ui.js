/* UI kit. Everything hangs off CV.ui. No framework, no dependencies.
   Functions that build DOM return an Element; chart helpers that are pure SVG strings say so. */
(function () {
  'use strict';
  const CV = window.CV = window.CV || {};
  CV.pages = CV.pages || {};

  /* ---------- tiny DOM helpers ---------- */
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function append(el, kids) {
    kids.forEach(k => {
      if (k == null || k === false) return;
      if (Array.isArray(k)) return append(el, k);
      el.appendChild(k instanceof Node ? k : document.createTextNode(String(k)));
    });
  }
  /** h('div', {class, text, html, onClick, style:{}, dataset:{}, ...attrs}, ...children) */
  function h(tag, props, ...kids) {
    const el = document.createElement(tag);
    if (props) {
      Object.keys(props).forEach(k => {
        const v = props[k];
        if (v == null || v === false) return;
        if (k === 'class' || k === 'className') el.className = v;
        else if (k === 'text') el.textContent = v;
        else if (k === 'html') el.innerHTML = v;
        else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
        else if (k === 'dataset') Object.assign(el.dataset, v);
        else if (k.slice(0, 2) === 'on' && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
        else el.setAttribute(k, v === true ? '' : v);
      });
    }
    append(el, kids);
    return el;
  }
  const frag = html => { const t = document.createElement('template'); t.innerHTML = html.trim(); return t.content.firstElementChild; };
  const debounce = (fn, ms) => { let t; return function () { clearTimeout(t); const a = arguments; t = setTimeout(() => fn.apply(this, a), ms); }; };

  /* ---------- icons (24x24 stroke) ---------- */
  const P = {
    home: '<path d="M3 10.5 12 3l9 7.5"/><path d="M5 9.5V21h14V9.5"/><path d="M10 21v-6h4v6"/>',
    channels: '<rect x="2.5" y="5" width="19" height="14" rx="3"/><path d="m10 9 5 3-5 3z"/>',
    bell: '<path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/>',
    insights: '<path d="M5 20v-5"/><path d="M10 20v-9"/><path d="M15 20V7"/><path d="M20 20V3"/>',
    users: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>',
    key: '<circle cx="7.5" cy="15.5" r="5.5"/><path d="m21 2-9.6 9.6"/><path d="m15.5 7.5 3 3L22 7l-3-3"/>',
    activity: '<path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l4 2"/>',
    upload: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="m17 8-5-5-5 5"/><path d="M12 3v12"/>',
    download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="m7 10 5 5 5-5"/><path d="M12 15V3"/>',
    import: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="m7 10 5 5 5-5"/><path d="M12 15V3"/>',
    book: '<path d="M2 4h6a4 4 0 0 1 4 4v13a3 3 0 0 0-3-3H2z"/><path d="M22 4h-6a4 4 0 0 0-4 4v13a3 3 0 0 1 3-3h7z"/>',
    settings: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>',
    help: '<circle cx="12" cy="12" r="10"/><path d="M9.1 9a3 3 0 0 1 5.8 1c0 2-3 3-3 3"/><path d="M12 17h.01"/>',
    search: '<circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3"/>',
    sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/>',
    moon: '<path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/>',
    eye: '<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/>',
    eyeOff: '<path d="M9.88 9.88a3 3 0 1 0 4.24 4.24"/><path d="M10.73 5.08A10.43 10.43 0 0 1 12 5c7 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68"/><path d="M6.61 6.61A13.53 13.53 0 0 0 2 12s3 7 10 7a9.74 9.74 0 0 0 5.39-1.61"/><path d="m2 2 20 20"/>',
    userPlus: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M19 8v6M22 11h-6"/>',
    alert: '<path d="m10.29 3.86-8.2 14.2A2 2 0 0 0 3.8 21h16.4a2 2 0 0 0 1.71-2.94l-8.2-14.2a2 2 0 0 0-3.42 0Z"/><path d="M12 9v4M12 17h.01"/>',
    layers: '<path d="m12 2 10 5-10 5L2 7z"/><path d="m2 17 10 5 10-5"/><path d="m2 12 10 5 10-5"/>',
    mail: '<rect x="2" y="4" width="20" height="16" rx="2"/><path d="m22 7-10 6L2 7"/>',
    copy: '<rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
    lock: '<rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>',
    unlock: '<rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 7.9-1"/>',
    shield: '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z"/>',
    shieldCheck: '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z"/><path d="m9 12 2 2 4-4"/>',
    star: '<path d="m12 2 3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01z"/>',
    calendar: '<rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/>',
    check: '<path d="M20 6 9 17l-5-5"/>',
    x: '<path d="M18 6 6 18M6 6l12 12"/>',
    chevronDown: '<path d="m6 9 6 6 6-6"/>',
    chevronRight: '<path d="m9 18 6-6-6-6"/>',
    chevronLeft: '<path d="m15 18-6-6 6-6"/>',
    arrowRight: '<path d="M5 12h14M13 5l7 7-7 7"/>',
    arrowUp: '<path d="M12 19V5M5 12l7-7 7 7"/>',
    arrowDown: '<path d="M12 5v14M19 12l-7 7-7-7"/>',
    logout: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="m16 17 5-5-5-5"/><path d="M21 12H9"/>',
    menu: '<path d="M4 6h16M4 12h16M4 18h16"/>',
    external: '<path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>',
    refresh: '<path d="M21 12a9 9 0 0 1-15.5 6.2L3 16"/><path d="M3 12a9 9 0 0 1 15.5-6.2L21 8"/><path d="M21 3v5h-5M3 21v-5h5"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    trash: '<path d="M3 6h18M8 6V4h8v2M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/>',
    edit: '<path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/>',
    filter: '<path d="M22 3H2l8 9.46V19l4 2v-8.54z"/>',
    info: '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4M12 8h.01"/>',
    trending: '<path d="m22 7-8.5 8.5-5-5L2 17"/><path d="M16 7h6v6"/>',
    clock: '<circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/>',
    globe: '<circle cx="12" cy="12" r="10"/><path d="M2 12h20M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/>',
    grid: '<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/>',
    list: '<path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/>',
    more: '<circle cx="12" cy="5" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="12" cy="19" r="1"/>',
    enter: '<path d="M9 10 4 15l5 5"/><path d="M20 4v7a4 4 0 0 1-4 4H4"/>',
    vault: '<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="12" cy="12" r="4"/><path d="M12 8v1M12 15v1M8 12h1M15 12h1"/>',
    eyeView: '<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/>',
    phone: '<rect x="6" y="2" width="12" height="20" rx="2"/><path d="M11 18h2"/>',
    hash: '<path d="M4 9h16M4 15h16M10 3 8 21M16 3l-2 18"/>',
    sparkle: '<path d="M12 3l1.9 5.8L20 11l-6.1 2.2L12 19l-1.9-5.8L4 11l6.1-2.2z"/>',
    archive: '<rect x="2" y="3" width="20" height="5" rx="1"/><path d="M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8"/><path d="M10 12h4"/>',
    undo: '<path d="M9 14 4 9l5-5"/><path d="M4 9h11a5 5 0 0 1 0 10h-3"/>',
    wallet: '<path d="M19 7V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-3"/><path d="M3 5a2 2 0 0 0 2 2h14a2 2 0 0 1 2 2v3"/><path d="M21 12h-4a2 2 0 0 0 0 4h4z"/>',
    coins: '<circle cx="8" cy="8" r="6"/><path d="M18.09 10.37A6 6 0 1 1 10.34 18"/><path d="M7 6h1v4"/><path d="m16.71 13.88.7.71-2.82 2.82"/>',
    pie: '<path d="M21.21 15.89A10 10 0 1 1 8 2.83"/><path d="M22 12A10 10 0 0 0 12 2v10z"/>',
  };
  P.youtube = P.channels; P.alerts = P.bell; P.teams = P.users; P.keys = P.key; P.guide = P.book; P.overview = P.home;
  function icon(name, opts) {
    opts = opts || {};
    if (name === 'yt') {
      return '<svg class="cv-yt' + (opts.cls ? ' ' + opts.cls : '') + '" viewBox="0 0 24 24" aria-hidden="true"><rect x="1.5" y="5" width="21" height="14" rx="4" fill="#FF0000"/><path d="m10 9 5.2 3-5.2 3z" fill="#fff"/></svg>';
    }
    const s = opts.size ? ' width="' + opts.size + '" height="' + opts.size + '" style="width:' + opts.size + 'px;height:' + opts.size + 'px"' : '';
    return '<svg class="cv-ico' + (opts.cls ? ' ' + opts.cls : '') + '"' + s + ' viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="' + (opts.stroke || 1.8) + '" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + (P[name] || P.info) + '</svg>';
  }
  const iconEl = (name, opts) => frag(icon(name, opts));

  /* ---------- formatting ---------- */
  function fmtNum(n, digits) {
    n = Number(n);
    if (!isFinite(n)) return '—';
    const a = Math.abs(n), d = digits == null ? 1 : digits;
    const f = (v, s) => { let t = v.toFixed(v >= 100 ? 0 : d); if (t.indexOf('.') >= 0) t = t.replace(/\.0+$/, ''); return t + s; };
    if (a >= 1e9) return (n < 0 ? '-' : '') + f(a / 1e9, 'B');
    if (a >= 1e6) return (n < 0 ? '-' : '') + f(a / 1e6, 'M');
    if (a >= 1e4) return (n < 0 ? '-' : '') + f(a / 1e3, 'K');
    return Math.round(n).toLocaleString('en-US');
  }
  const fmtInt = n => (isFinite(Number(n)) ? Math.round(Number(n)).toLocaleString('en-US') : '—');
  function fmtPct(n, opts) {
    n = Number(n); if (!isFinite(n)) return '—';
    const sign = opts && opts.sign && n > 0 ? '+' : '';
    return sign + (Math.abs(n) >= 10 ? n.toFixed(0) : n.toFixed(1)).replace(/\.0$/, '') + '%';
  }
  function timeAgo(d) {
    if (!d) return 'never';
    const t = typeof d === 'number' ? d : Date.parse(d);
    if (!isFinite(t)) return '—';
    const s = Math.round((Date.now() - t) / 1000);
    if (s < 0) { const f = -s; if (f < 3600) return 'in ' + Math.max(1, Math.round(f / 60)) + 'm'; if (f < 86400) return 'in ' + Math.round(f / 3600) + 'h'; return 'in ' + Math.round(f / 86400) + 'd'; }
    if (s < 45) return 'just now';
    if (s < 3600) return Math.max(1, Math.round(s / 60)) + 'm ago';
    if (s < 86400) return Math.round(s / 3600) + 'h ago';
    if (s < 86400 * 30) return Math.round(s / 86400) + 'd ago';
    if (s < 86400 * 365) return Math.round(s / (86400 * 30)) + 'mo ago';
    return Math.round(s / (86400 * 365)) + 'y ago';
  }
  function fmtDate(d, opts) {
    const t = typeof d === 'number' ? d : Date.parse(d);
    if (!isFinite(t)) return '—';
    return new Date(t).toLocaleDateString('en-GB', Object.assign({ day: 'numeric', month: 'short', year: 'numeric' }, opts || {}));
  }
  const fmtDateTime = d => { const t = Date.parse(d); return isFinite(t) ? new Date(t).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '—'; };
  const teamLabel = name => (!name ? '' : (/^team\b/i.test(name) ? name : 'Team ' + name));

  /* ---------- avatar ---------- */
  const AV_COLORS = [['#C2552F', '#E58A5E'], ['#2F7F86', '#5FB3B0'], ['#7A4E9A', '#B68BD6'], ['#9A3F5E', '#D5809F'], ['#7E5A22', '#D9A55A'], ['#3F6A3A', '#86B86E']];
  function initials(name) { return String(name || '?').split(/[\s&@._-]+/).filter(Boolean).slice(0, 2).map(x => x[0]).join('').toUpperCase() || '?'; }
  function initialsAvatar(name) {
    const c = AV_COLORS[(String(name || '').split('').reduce((s, ch) => s + ch.charCodeAt(0), 0)) % AV_COLORS.length];
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96" viewBox="0 0 96 96"><defs><linearGradient id="a" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="' + c[1] + '"/><stop offset="1" stop-color="' + c[0] + '"/></linearGradient></defs><rect width="96" height="96" fill="url(#a)"/><text x="48" y="61" font-family="Georgia,serif" font-size="38" font-weight="700" fill="#FFF5EC" text-anchor="middle">' + esc(initials(name)) + '</text></svg>';
    return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
  }
  /** <img> that falls back to an initials avatar if src is empty or fails. size in px; opts {square, cls, alt} */
  function avatar(src, name, size, opts) {
    opts = opts || {};
    const img = h('img', { class: 'cv-avatar' + (opts.square ? ' cv-avatar-sq' : '') + (opts.cls ? ' ' + opts.cls : ''), alt: opts.alt != null ? opts.alt : '', loading: 'lazy', decoding: 'async', referrerpolicy: 'no-referrer', src: src || initialsAvatar(name) });
    if (size) { img.style.width = size + 'px'; img.style.height = size + 'px'; }
    img.addEventListener('error', () => { if (!img.dataset.fb) { img.dataset.fb = '1'; img.src = initialsAvatar(name); } }, { once: false });
    return img;
  }

  /* ---------- toast ---------- */
  let toastBox;
  /** toast(text, 'success'|'error'|'warn'|'info' | {type, timeout, action:{label, onClick}}) -> {close}.
      toast(err): an Error from CV.api is shown as an error; its hint (err.hint = {label, href}) becomes the button. */
  function toast(msg, opts) {
    opts = typeof opts === 'string' ? { type: opts } : (opts || {});
    if (msg && typeof msg === 'object') {
      const e = msg;
      if (e.code === 'cancelled') return { close() {} };
      msg = e.message || 'Something went wrong';
      opts = Object.assign({ type: 'error' }, opts);
      if (e.hint && e.hint.href && !opts.action) opts.action = { label: e.hint.label, onClick: () => { location.hash = e.hint.href; } };
    }
    const type = opts.type || 'info';
    if (!toastBox || !toastBox.isConnected) { toastBox = h('div', { class: 'cv-toasts', role: 'status', 'aria-live': 'polite' }); document.body.appendChild(toastBox); }
    const ic = { success: 'check', error: 'alert', warn: 'alert', info: 'info' }[type] || 'info';
    const close = () => { if (!el.isConnected) return; el.classList.add('is-leaving'); setTimeout(() => el.remove(), 180); };
    const el = h('div', { class: 'cv-toast is-' + type, role: type === 'error' ? 'alert' : 'status' },
      iconEl(ic), h('div', { class: 'cv-toast-msg', text: msg }),
      opts.action ? h('button', { class: 'cv-btn cv-btn-sm cv-btn-ghost', type: 'button', text: opts.action.label, onClick: () => { opts.action.onClick(); close(); } }) : null,
      h('button', { class: 'cv-toast-close', type: 'button', 'aria-label': 'Dismiss', html: icon('x', { size: 15 }), onClick: close }));
    toastBox.appendChild(el);
    while (toastBox.children.length > 4) toastBox.firstChild.remove();
    setTimeout(close, opts.timeout || (type === 'error' ? 6000 : 3200));
    return { close };
  }

  /* ---------- modal (focus trap + Esc) ---------- */
  const FOCUSABLE = 'a[href],button:not([disabled]),input:not([disabled]):not([type=hidden]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';
  const openModals = [];
  function trapFocus(container, e) {
    const f = Array.from(container.querySelectorAll(FOCUSABLE)).filter(x => x.offsetParent !== null || x === document.activeElement);
    if (!f.length) { e.preventDefault(); return; }
    const first = f[0], last = f[f.length - 1];
    if (e.shiftKey && (document.activeElement === first || !container.contains(document.activeElement))) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && (document.activeElement === last || !container.contains(document.activeElement))) { e.preventDefault(); first.focus(); }
  }
  /** modal({title, body: Node|string(html), actions:[{label, kind:'primary'|'ghost'|'danger', icon, onClick(close, btn) -> false keeps open | Promise}], size:'sm'|'md'|'lg'|'xl', dismissible=true, onClose}) -> {el, body, close} */
  function modal(o) {
    o = o || {};
    const prev = document.activeElement;
    const titleId = 'cvm' + Math.random().toString(36).slice(2, 8);
    const body = h('div', { class: 'cv-modal-body' });
    if (o.body instanceof Node) body.appendChild(o.body); else if (o.body != null) body.innerHTML = o.body;
    const foot = h('div', { class: 'cv-modal-foot' });
    let closed = false;
    function close(result) {
      if (closed) return; closed = true;
      overlay.remove(); document.removeEventListener('keydown', onKey, true);
      openModals.splice(openModals.indexOf(api), 1);
      if (!openModals.length) document.body.classList.remove('cv-noscroll');
      if (prev && prev.focus && prev.isConnected) try { prev.focus(); } catch (e) { /* ignore */ }
      if (o.onClose) o.onClose(result);
    }
    (o.actions || []).forEach(a => {
      const btn = h('button', { type: 'button', class: 'cv-btn ' + (a.kind === 'primary' ? 'cv-btn-primary' : a.kind === 'danger' ? 'cv-btn-danger' : a.kind === 'ghost' ? 'cv-btn-ghost' : ''), html: (a.icon ? icon(a.icon) : '') + esc(a.label) });
      btn.addEventListener('click', async () => {
        if (!a.onClick) return close(a.value);
        try {
          const r = a.onClick(close, btn);
          if (r && typeof r.then === 'function') {
            btn.classList.add('is-loading');
            const v = await r;
            btn.classList.remove('is-loading');
            if (v !== false) close(a.value);
          } else if (r !== false) close(a.value);
        } catch (e) { btn.classList.remove('is-loading'); toast(e.message || 'Something went wrong', 'error'); }
      });
      foot.appendChild(btn);
    });
    const dlg = h('div', { class: 'cv-modal' + (o.size && o.size !== 'md' ? ' cv-modal-' + o.size : ''), role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': titleId },
      h('div', { class: 'cv-modal-head' },
        h('h2', { class: 'cv-modal-title', id: titleId, text: o.title || '' }),
        o.dismissible === false ? null : h('button', { type: 'button', class: 'cv-icon-btn cv-modal-close', 'aria-label': 'Close', html: icon('x'), onClick: () => close() })),
      body, (o.actions && o.actions.length) ? foot : null);
    const overlay = h('div', { class: 'cv-overlay' }, dlg);
    overlay.addEventListener('mousedown', e => { if (e.target === overlay && o.dismissible !== false) close(); });
    function onKey(e) {
      if (openModals[openModals.length - 1] !== api) return;
      if (e.key === 'Escape' && o.dismissible !== false) { e.preventDefault(); e.stopPropagation(); close(); }
      else if (e.key === 'Tab') trapFocus(dlg, e);
    }
    document.addEventListener('keydown', onKey, true);
    document.body.appendChild(overlay);
    document.body.classList.add('cv-noscroll');
    const api = { el: dlg, body, foot, close };
    openModals.push(api);
    setTimeout(() => {
      const auto = dlg.querySelector('[autofocus]') || body.querySelector('input,select,textarea') || foot.querySelector('.cv-btn-primary') || dlg.querySelector(FOCUSABLE);
      if (auto) auto.focus();
    }, 20);
    return api;
  }
  /** confirm({title, message, confirmLabel, danger}) -> Promise<boolean> */
  function confirm(o) {
    o = typeof o === 'string' ? { message: o } : (o || {});
    return new Promise(resolve => {
      let done = false;
      modal({
        title: o.title || 'Are you sure?', size: 'sm',
        body: h('p', { class: 'cv-muted', text: o.message || '' }),
        actions: [
          { label: o.cancelLabel || 'Cancel', kind: 'ghost', onClick: () => { done = true; resolve(false); } },
          { label: o.confirmLabel || 'Confirm', kind: o.danger ? 'danger' : 'primary', onClick: () => { done = true; resolve(true); } },
        ],
        onClose: () => { if (!done) resolve(false); },
      });
    });
  }
  /** prompt({title, message, label, type, placeholder, value, confirmLabel, trim}) -> Promise<string|null>. trim:false keeps spaces (passwords). */
  function prompt(o) {
    o = o || {};
    return new Promise(resolve => {
      let done = false;
      const input = h('input', { class: 'cv-input', type: o.type || 'text', placeholder: o.placeholder || '', value: o.value || '', autocomplete: 'off', spellcheck: 'false' });
      const read = () => (o.trim === false ? input.value : input.value.trim()) || null;
      const body = h('div', { class: 'cv-stack' }, o.message ? h('p', { class: 'cv-muted', text: o.message }) : null, h('label', { class: 'cv-field' }, o.label ? h('span', { class: 'cv-label', text: o.label }) : null, input));
      const m = modal({
        title: o.title || 'Enter a value', size: 'sm', body,
        actions: [
          { label: 'Cancel', kind: 'ghost', onClick: () => { done = true; resolve(null); } },
          { label: o.confirmLabel || 'OK', kind: 'primary', onClick: () => { done = true; resolve(read()); } },
        ],
        onClose: () => { if (!done) resolve(null); },
      });
      input.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); done = true; resolve(read()); m.close(); } });
    });
  }

  /* ---------- clipboard with auto-clear ---------- */
  let clearTimer = null, lastCopied = null;
  async function writeClip(text) {
    try { await navigator.clipboard.writeText(text); return true; }
    catch (e) {
      const ta = h('textarea', { style: { position: 'fixed', top: '-1000px', opacity: '0' } }); ta.value = text;
      document.body.appendChild(ta); ta.select();
      let ok = false; try { ok = document.execCommand('copy'); } catch (e2) { ok = false; }
      ta.remove(); return ok;
    }
  }
  async function clearClip() {
    if (lastCopied == null) return;
    const ours = lastCopied;
    try {
      const cur = await navigator.clipboard.readText();
      if (cur !== ours) { lastCopied = null; return; }  // user copied something else since; leave it alone
    } catch (e) { /* no read permission: clear anyway (security first) */ }
    if (!document.hasFocus()) { window.addEventListener('focus', clearClip, { once: true }); return; }
    if (await writeClip(' ')) lastCopied = null;
  }
  /** copyText(text, {field, channelId, label, silent}) -> Promise<boolean>. Logs POST /api/channels/:id/copied when channelId is given. */
  async function copyText(text, opts) {
    opts = opts || {};
    if (text == null || text === '') { toast('Nothing to copy', 'warn'); return false; }
    const ok = await writeClip(String(text));
    if (!ok) { toast('Could not copy. Select and copy it by hand.', 'error'); return false; }
    const sec = Number((CV.session && CV.session.settings && CV.session.settings.clipboardClearSec)) || 0;
    lastCopied = String(text);
    clearTimeout(clearTimer);
    if (sec > 0) clearTimer = setTimeout(clearClip, sec * 1000);
    if (opts.channelId && CV.api) CV.api.copied(opts.channelId, opts.field || 'value');
    if (!opts.silent) toast((opts.label || 'Copied') + (sec > 0 ? ' · clears in ' + sec + 's' : ''), 'success');
    return true;
  }

  /* ---------- masked secret field ---------- */
  /** maskedField({label, value, reveal: async()=>string, channelId, field, copy=true, mask='••••••••••'}) -> Element.
      If value is given it is shown masked and revealed locally; otherwise reveal() is called (e.g. CV.api.reveal). */
  function maskedField(o) {
    o = o || {};
    let value = o.value != null ? String(o.value) : null, shown = false;
    const mask = o.mask || '••••••••••••';
    const valEl = h('span', { class: 'cv-masked-value is-hidden', text: mask });
    const eye = h('button', { type: 'button', class: 'cv-btn cv-btn-sm cv-btn-ghost cv-btn-icon', 'aria-label': 'Show', title: 'Show', html: icon('eye') });
    const cp = o.copy === false ? null : h('button', { type: 'button', class: 'cv-btn cv-btn-sm', html: icon('copy') + 'Copy' });
    async function ensure() {
      if (value != null) return value;
      if (!o.reveal) return null;
      value = await o.reveal();
      if (value != null && typeof value !== 'string') value = JSON.stringify(value);
      return value;
    }
    function hideTimer() { clearTimeout(wrap._t); wrap._t = setTimeout(() => { if (shown) toggle(false); }, 30000); }
    async function toggle(force) {
      const next = force != null ? force : !shown;
      if (next) {
        eye.classList.add('is-loading');
        try { await ensure(); } catch (e) { eye.classList.remove('is-loading'); if (e.code !== 'cancelled') toast(e.message, 'error'); return; }
        eye.classList.remove('is-loading');
        valEl.textContent = value || '—'; valEl.classList.remove('is-hidden'); shown = true; hideTimer();
      } else { valEl.textContent = mask; valEl.classList.add('is-hidden'); shown = false; }
      eye.innerHTML = icon(shown ? 'eyeOff' : 'eye'); eye.setAttribute('aria-label', shown ? 'Hide' : 'Show'); eye.title = shown ? 'Hide' : 'Show';
    }
    eye.addEventListener('click', () => toggle());
    if (cp) cp.addEventListener('click', async () => {
      cp.classList.add('is-loading');
      try { const v = await ensure(); cp.classList.remove('is-loading'); await copyText(v, { field: o.field, channelId: o.channelId, label: (o.label || 'Value') + ' copied' }); }
      catch (e) { cp.classList.remove('is-loading'); if (e.code !== 'cancelled') toast(e.message, 'error'); }
    });
    const wrap = h('div', { class: 'cv-masked-wrap' },
      o.label ? h('span', { class: 'cv-masked-label', text: o.label }) : null,
      h('div', { class: 'cv-masked' }, valEl, o.reveal || value != null ? eye : null, cp));
    wrap.reveal = () => toggle(true); wrap.hide = () => toggle(false);
    return wrap;
  }

  /* ---------- countdown ring ---------- */
  /** countdownRing(remaining, period=30, size=34) -> Element with .set(remaining) */
  function countdownRing(remaining, period, size) {
    period = period || 30; size = size || 34;
    const r = (size - 5) / 2, c = 2 * Math.PI * r;
    const el = frag('<span class="cv-ring" style="width:' + size + 'px;height:' + size + 'px" role="timer"><svg width="' + size + '" height="' + size + '"><circle class="cv-ring-track" cx="' + size / 2 + '" cy="' + size / 2 + '" r="' + r + '" fill="none" stroke-width="3"/><circle class="cv-ring-bar" cx="' + size / 2 + '" cy="' + size / 2 + '" r="' + r + '" fill="none" stroke-width="3" stroke-linecap="round" stroke-dasharray="' + c + '"/></svg><span class="cv-ring-text"></span></span>');
    const bar = el.querySelector('.cv-ring-bar'), txt = el.querySelector('.cv-ring-text');
    el.set = function (rem) {
      rem = Math.max(0, Math.round(rem));
      bar.style.strokeDashoffset = String(c * (1 - rem / period));
      txt.textContent = rem + 's';
      el.classList.toggle('is-low', rem <= 5);
      el.setAttribute('aria-label', rem + ' seconds left');
    };
    el.set(remaining == null ? period : remaining);
    return el;
  }

  /** Should an expired 2FA code renew by itself? Not in a hidden tab, and at most 4 times (~2 min) since the user last touched it.
      2026-12-09: idle tabs renewed forever and each renewal was logged as a 2FA view. */
  function totpShouldRenew(o) {
    o = o || {};
    return !o.hidden && (Number(o.autoRenewals) || 0) < (o.max == null ? 4 : o.max);
  }

  /** totpLive(channelId, {size, copy=true, label}) -> Element showing the live 2FA code + ring. Click copies. Stops when removed from the DOM. */
  function totpLive(channelId, o) {
    o = o || {};
    const codeBtn = h('button', { type: 'button', class: 'cv-code', title: 'Copy 2FA code', 'aria-label': 'Copy 2FA code', text: '··· ···' });
    const ring = countdownRing(30, 30, o.size || 36);
    const el = h('span', { class: 'cv-totp' }, codeBtn, ring);
    let code = null, until = 0, timer = null, failing = false, renewals = 0, paused = false;
    function pause() { paused = true; code = null; codeBtn.textContent = 'Tap to show'; codeBtn.title = 'Show 2FA code'; codeBtn.classList.remove('is-expiring'); ring.set(0); }
    function onVis() {
      if (!el.isConnected) { if (el._seen) document.removeEventListener('visibilitychange', onVis); return; }
      if (!document.hidden && paused && totpShouldRenew({ hidden: false, autoRenewals: renewals })) { paused = false; load().then(tick); }
    }
    async function load() {
      try {
        const r = await CV.api.totp(channelId);
        code = r.code; until = Date.now() + (Number(r.remaining) || 30) * 1000; failing = false;
        codeBtn.textContent = String(code).replace(/^(\d{3})(\d{3})$/, '$1 $2'); codeBtn.title = 'Copy 2FA code';
      } catch (e) {
        failing = true; codeBtn.textContent = 'No code'; codeBtn.title = e.message; ring.set(0);
      }
    }
    function tick() {
      if (!el.isConnected) { if (el._seen) { clearInterval(timer); document.removeEventListener('visibilitychange', onVis); return; } return; }
      el._seen = true;
      if (failing || paused) return;
      const rem = (until - Date.now()) / 1000;
      ring.set(rem);
      codeBtn.classList.toggle('is-expiring', rem <= 5);
      if (rem <= 0.3) {
        if (!totpShouldRenew({ hidden: document.hidden, autoRenewals: renewals })) return pause();
        renewals++; until = Date.now() + 30000; load();
      }
    }
    codeBtn.addEventListener('click', () => {
      renewals = 0;
      if (paused) { paused = false; codeBtn.textContent = '··· ···'; load().then(tick); return; }
      if (code) copyText(code, { field: 'totp', channelId, label: '2FA code copied' });
    });
    document.addEventListener('visibilitychange', onVis);
    load().then(tick);
    timer = setInterval(tick, 1000);
    el.stop = () => { clearInterval(timer); document.removeEventListener('visibilitychange', onVis); };
    return el;
  }

  /* ---------- charts ---------- */
  let gid = 0;
  /** sparkline(values, {width=120, height=34, color, fill=true}) -> SVG string */
  function sparkline(values, o) {
    o = o || {};
    const w = o.width || 120, ht = o.height || 34, pad = 2;
    const v = (values || []).map(Number).filter(isFinite);
    if (v.length < 2) return '<svg class="cv-spark" width="' + w + '" height="' + ht + '"></svg>';
    const min = Math.min.apply(null, v), max = Math.max.apply(null, v), rng = max - min || 1;
    const pts = v.map((y, i) => [pad + i * (w - pad * 2) / (v.length - 1), pad + (ht - pad * 2) * (1 - (y - min) / rng)]);
    const color = o.color || (v[v.length - 1] >= v[0] ? 'var(--cv-success)' : 'var(--cv-danger)');
    const line = pts.map((p, i) => (i ? 'L' : 'M') + p[0].toFixed(1) + ' ' + p[1].toFixed(1)).join('');
    const id = 'cvsp' + (++gid);
    const area = o.fill === false ? '' : '<defs><linearGradient id="' + id + '" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="' + color + '" stop-opacity=".28"/><stop offset="1" stop-color="' + color + '" stop-opacity="0"/></linearGradient></defs><path d="' + line + 'L' + pts[pts.length - 1][0].toFixed(1) + ' ' + ht + 'L' + pts[0][0].toFixed(1) + ' ' + ht + 'Z" fill="url(#' + id + ')"/>';
    return '<svg class="cv-spark" width="' + w + '" height="' + ht + '" viewBox="0 0 ' + w + ' ' + ht + '" aria-hidden="true">' + area + '<path d="' + line + '" fill="none" stroke="' + color + '" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  }

  /** Calls draw(width) now and whenever the element width changes. */
  function responsive(el, draw) {
    let lastW = 0;
    const run = () => { const w = Math.floor(el.clientWidth); if (w > 0 && w !== lastW) { lastW = w; draw(w); } };
    if ('ResizeObserver' in window) { const ro = new ResizeObserver(() => requestAnimationFrame(run)); ro.observe(el); }
    else window.addEventListener('resize', debounce(run, 120));
    requestAnimationFrame(run);
  }

  /** areaChart({series:[{name, color, values[]}], labels[], height=220, format=fmtNum, stacked=false}) -> Element with hover tooltip */
  function areaChart(o) {
    o = o || {};
    const series = (o.series || []).filter(s => s && s.values && s.values.length);
    const labels = o.labels || (series[0] ? series[0].values.map((_, i) => String(i + 1)) : []);
    const fmt = o.format || fmtNum, H = o.height || 220;
    const wrap = h('div', { class: 'cv-chart', style: { height: H + 'px' } });
    if (!series.length) { wrap.appendChild(empty({ icon: 'insights', title: 'No data yet', text: o.emptyText || 'Numbers appear after the first refresh.', compact: true })); wrap.style.height = 'auto'; return wrap; }
    const tip = h('div', { class: 'cv-tooltip', style: { opacity: '0' } });
    wrap.appendChild(tip);
    responsive(wrap, W => {
      const padL = 46, padR = 12, padT = 12, padB = 26, iw = W - padL - padR, ih = H - padT - padB, n = labels.length;
      const all = []; series.forEach(s => s.values.forEach(v => all.push(Number(v) || 0)));
      let max = Math.max.apply(null, all.concat([0])), min = o.zero === false ? Math.min.apply(null, all) : 0;
      if (max === min) max = min + 1;
      const nice = Math.pow(10, Math.floor(Math.log10(max - min))); max = Math.ceil(max / nice) * nice;
      const x = i => padL + (n <= 1 ? iw / 2 : i * iw / (n - 1));
      const y = v => padT + ih * (1 - (v - min) / (max - min));
      let svg = '<svg width="' + W + '" height="' + H + '" role="img" aria-label="' + esc(o.label || 'chart') + '">';
      for (let g = 0; g <= 4; g++) { const gv = min + (max - min) * g / 4, gy = y(gv); svg += '<line class="cv-chart-grid" x1="' + padL + '" x2="' + (W - padR) + '" y1="' + gy + '" y2="' + gy + '"/><text class="cv-chart-axis" x="' + (padL - 8) + '" y="' + (gy + 4) + '" text-anchor="end">' + esc(fmt(gv)) + '</text>'; }
      const step = Math.max(1, Math.ceil(n / Math.max(2, Math.floor(iw / 70))));
      labels.forEach((l, i) => { if (i % step === 0 || i === n - 1) svg += '<text class="cv-chart-axis" x="' + x(i) + '" y="' + (H - 6) + '" text-anchor="' + (i === 0 ? 'start' : i === n - 1 ? 'end' : 'middle') + '">' + esc(l) + '</text>'; });
      series.forEach(s => {
        const id = 'cvar' + (++gid), col = s.color || 'var(--cv-accent-bright)';
        const pts = s.values.map((v, i) => [x(i), y(Number(v) || 0)]);
        const line = pts.map((p, i) => (i ? 'L' : 'M') + p[0].toFixed(1) + ' ' + p[1].toFixed(1)).join('');
        svg += '<defs><linearGradient id="' + id + '" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="' + col + '" stop-opacity="' + (series.length > 1 ? .16 : .32) + '"/><stop offset="1" stop-color="' + col + '" stop-opacity="0"/></linearGradient></defs>';
        svg += '<path d="' + line + 'L' + pts[pts.length - 1][0] + ' ' + (padT + ih) + 'L' + pts[0][0] + ' ' + (padT + ih) + 'Z" fill="url(#' + id + ')"/>';
        svg += '<path d="' + line + '" fill="none" stroke="' + col + '" stroke-width="2.2" stroke-linejoin="round" stroke-linecap="round"/>';
      });
      svg += '<line class="cv-chart-cursor" x1="0" x2="0" y1="' + padT + '" y2="' + (padT + ih) + '" style="opacity:0"/>';
      series.forEach((s, si) => { svg += '<circle data-s="' + si + '" r="4.5" fill="' + (s.color || 'var(--cv-accent-bright)') + '" stroke="var(--cv-card)" stroke-width="2" style="opacity:0"/>'; });
      svg += '<rect x="' + padL + '" y="' + padT + '" width="' + iw + '" height="' + ih + '" fill="transparent" class="cv-chart-hit"/></svg>';
      Array.from(wrap.querySelectorAll('svg')).forEach(s => s.remove());
      wrap.insertAdjacentHTML('afterbegin', svg);
      const root = wrap.querySelector('svg'), cursor = root.querySelector('.cv-chart-cursor'), dots = root.querySelectorAll('circle[data-s]'), hit = root.querySelector('.cv-chart-hit');
      function show(i) {
        cursor.setAttribute('x1', x(i)); cursor.setAttribute('x2', x(i)); cursor.style.opacity = '1';
        dots.forEach(d => { const s = series[+d.dataset.s]; d.setAttribute('cx', x(i)); d.setAttribute('cy', y(Number(s.values[i]) || 0)); d.style.opacity = '1'; });
        tip.innerHTML = '<strong>' + esc(labels[i]) + '</strong>' + series.map(s => '<div class="cv-tooltip-row"><i style="background:' + (s.color || 'var(--cv-accent-bright)') + '"></i>' + (series.length > 1 ? esc(s.name) + ': ' : '') + '<b>' + esc(fmt(s.values[i])) + '</b></div>').join('');
        const top = Math.min.apply(null, series.map(s => y(Number(s.values[i]) || 0)));
        tip.style.left = Math.min(Math.max(x(i), 70), W - 70) + 'px'; tip.style.top = top + 'px'; tip.style.opacity = '1';
      }
      function hide() { cursor.style.opacity = '0'; dots.forEach(d => { d.style.opacity = '0'; }); tip.style.opacity = '0'; }
      hit.addEventListener('mousemove', e => { const r = root.getBoundingClientRect(); const px = e.clientX - r.left; const i = Math.round((px - padL) / (iw / Math.max(1, n - 1))); show(Math.max(0, Math.min(n - 1, i))); });
      hit.addEventListener('mouseleave', hide);
      hit.addEventListener('touchstart', e => { const r = root.getBoundingClientRect(); const px = e.touches[0].clientX - r.left; show(Math.max(0, Math.min(n - 1, Math.round((px - padL) / (iw / Math.max(1, n - 1)))))); }, { passive: true });
    });
    if (series.length > 1 && o.legend !== false) {
      const lg = h('div', { class: 'cv-legend', style: { marginTop: '10px' } });
      series.forEach(s => lg.appendChild(h('span', null, h('i', { style: { background: s.color } }), s.name)));
      const outer = h('div', null, wrap, lg); return outer;
    }
    return wrap;
  }

  /** donut({segments:[{label, value, color}], size=150, thickness=18, center:{value, label}, legend=true, format}) -> Element */
  function donut(o) {
    o = o || {};
    const segs = (o.segments || []).filter(s => Number(s.value) > 0);
    const size = o.size || 150, th = o.thickness || 18, r = (size - th) / 2, c = 2 * Math.PI * r;
    const total = segs.reduce((s, x) => s + Number(x.value), 0);
    const fmt = o.format || fmtInt;
    let off = 0, circles = '<circle cx="' + size / 2 + '" cy="' + size / 2 + '" r="' + r + '" fill="none" stroke="var(--cv-meter-track)" stroke-width="' + th + '"/>';
    segs.forEach((s, i) => {
      const len = total ? c * Number(s.value) / total : 0, gap = segs.length > 1 ? Math.min(3, len / 3) : 0;
      circles += '<circle data-i="' + i + '" cx="' + size / 2 + '" cy="' + size / 2 + '" r="' + r + '" fill="none" stroke="' + s.color + '" stroke-width="' + th + '" stroke-dasharray="' + Math.max(0, len - gap) + ' ' + (c - Math.max(0, len - gap)) + '" stroke-dashoffset="' + (-off) + '"><title>' + esc(s.label + ': ' + fmt(s.value)) + '</title></circle>';
      off += len;
    });
    const center = o.center || { value: fmt(total), label: 'total' };
    const svgBox = frag('<div class="cv-donut-svg" style="width:' + size + 'px;height:' + size + 'px"><svg width="' + size + '" height="' + size + '" role="img" aria-label="' + esc(o.label || 'donut chart') + '">' + circles + '</svg><div class="cv-donut-center"><b>' + esc(center.value) + '</b><span>' + esc(center.label || '') + '</span></div></div>');
    const el = h('div', { class: 'cv-donut' }, svgBox);
    if (o.legend !== false) {
      const lg = h('div', { class: 'cv-donut-legend' });
      segs.forEach((s, i) => {
        const row = h('div', null, h('i', { style: { background: s.color } }), h('span', { text: s.label }), h('em', { text: fmt(s.value) + (total ? ' · ' + Math.round(s.value / total * 100) + '%' : '') }));
        row.addEventListener('mouseenter', () => svgBox.querySelectorAll('circle[data-i]').forEach(ci => { ci.style.opacity = ci.dataset.i === String(i) ? '1' : '.35'; }));
        row.addEventListener('mouseleave', () => svgBox.querySelectorAll('circle[data-i]').forEach(ci => { ci.style.opacity = '1'; }));
        lg.appendChild(row);
      });
      el.appendChild(lg);
    }
    return el;
  }

  /** bar({items:[{label, value, color, href}], format=fmtNum, max}) -> Element (horizontal bars) */
  function bar(o) {
    o = o || {};
    const items = o.items || [], fmt = o.format || fmtNum;
    const max = o.max || Math.max.apply(null, items.map(i => Number(i.value) || 0).concat([1]));
    const el = h('div', { class: 'cv-bars' });
    if (!items.length) { el.appendChild(empty({ icon: 'insights', title: 'No data yet', compact: true })); return el; }
    items.forEach(it => {
      const fill = h('div', { class: 'cv-bar-fill', style: { width: '0%' } });
      if (it.color) fill.style.background = it.color;
      const lbl = it.href ? h('a', { class: 'cv-bar-label', href: it.href, text: it.label }) : h('span', { class: 'cv-bar-label', text: it.label, title: it.label });
      el.appendChild(h('div', { class: 'cv-bar-row' }, lbl, h('div', { class: 'cv-bar-track' }, fill), h('span', { class: 'cv-bar-val', text: fmt(it.value) })));
      requestAnimationFrame(() => requestAnimationFrame(() => { fill.style.width = Math.max(1.5, (Number(it.value) || 0) / max * 100) + '%'; }));
    });
    return el;
  }

  /** meter(pct 0-100) -> Element (small inline progress bar with % label) */
  function meter(pct, o) {
    pct = Math.max(0, Math.min(100, Number(pct) || 0));
    return h('div', { class: 'cv-meter', role: 'meter', 'aria-valuenow': String(Math.round(pct)), 'aria-valuemin': '0', 'aria-valuemax': '100' },
      h('div', { class: 'cv-meter-track' }, h('span', { class: 'cv-meter-fill', style: { width: pct + '%', background: (o && o.color) || '' } })),
      h('span', { class: 'cv-meter-val', text: Math.round(pct) + '%' }));
  }

  /** heatmap(days, {weeks=26, label}) -> Element. days: [{day|date:'YYYY-MM-DD', count}] | {date: count} | number[] (oldest first, ends today) */
  function heatmap(days, o) {
    o = o || {};
    const weeks = o.weeks || 26;
    const map = new Map();
    if (Array.isArray(days)) {
      if (days.length && typeof days[0] === 'number') { days.forEach((c, i) => { const d = new Date(); d.setDate(d.getDate() - (days.length - 1 - i)); map.set(d.toISOString().slice(0, 10), c); }); }
      else days.forEach(x => { if (x) map.set(String(x.day || x.date).slice(0, 10), Number(x.count != null ? x.count : x.uploads) || 0); });
    } else if (days && typeof days === 'object') Object.keys(days).forEach(k => map.set(k.slice(0, 10), Number(days[k]) || 0));
    const today = new Date(); today.setHours(12, 0, 0, 0);
    const mondayOffset = (today.getDay() + 6) % 7;            // rows Mon..Sun
    const start = new Date(today); start.setDate(today.getDate() - mondayOffset - (weeks - 1) * 7);
    const vals = Array.from(map.values()).filter(v => v > 0).sort((a, b) => a - b);
    const q = p => (vals.length ? vals[Math.min(vals.length - 1, Math.floor(vals.length * p))] : 1);
    const t1 = q(.25), t2 = q(.5), t3 = q(.75);
    const level = v => (!v ? 0 : v <= t1 ? 1 : v <= t2 ? 2 : v <= t3 ? 3 : 4);
    const el = h('div', { class: 'cv-heatmap cv-chart' });
    const tip = h('div', { class: 'cv-tooltip', style: { opacity: '0' } });
    el.appendChild(tip);
    const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
    responsive(el, W => {
      const labW = 38, gap = 3, topH = 20;
      const cw = Math.max(6, Math.min(44, (W - labW) / weeks - gap));
      const ch = Math.min(17, Math.max(9, cw));
      const Hh = topH + 7 * (ch + gap);
      let svg = '<svg width="' + W + '" height="' + Hh + '" role="img" aria-label="' + esc(o.label || 'Uploads per day') + '">';
      DAYS.forEach((d, r) => { svg += '<text class="cv-chart-axis" x="0" y="' + (topH + r * (ch + gap) + ch * .78) + '">' + d + '</text>'; });
      let lastMonth = -1;
      for (let w = 0; w < weeks; w++) {
        const x = labW + w * (cw + gap);
        for (let r = 0; r < 7; r++) {
          const d = new Date(start); d.setDate(start.getDate() + w * 7 + r);
          if (d > today) continue;
          if (r === 0 && d.getMonth() !== lastMonth) { lastMonth = d.getMonth(); if (w < weeks - 1 && (w > 0 || d.getDate() <= 17)) svg += '<text class="cv-chart-axis" x="' + x + '" y="12">' + d.toLocaleString('en', { month: 'short' }) + '</text>'; }
          const key = d.toISOString().slice(0, 10), v = map.get(key) || 0;
          svg += '<rect data-d="' + key + '" data-v="' + v + '" x="' + x.toFixed(1) + '" y="' + (topH + r * (ch + gap)) + '" width="' + cw.toFixed(1) + '" height="' + ch + '" rx="3" fill="var(--cv-heat-' + level(v) + ')"/>';
        }
      }
      svg += '</svg>';
      Array.from(el.querySelectorAll('svg')).forEach(s => s.remove());
      el.insertAdjacentHTML('afterbegin', svg);
      const root = el.querySelector('svg');
      root.addEventListener('mousemove', e => {
        const t = e.target.closest('rect[data-d]'); if (!t) { tip.style.opacity = '0'; return; }
        const r = root.getBoundingClientRect(), b = t.getBoundingClientRect();
        tip.innerHTML = '<strong>' + esc(fmtDate(t.dataset.d + 'T12:00:00', { weekday: 'short', day: 'numeric', month: 'short' })) + '</strong><div class="cv-tooltip-row"><b>' + t.dataset.v + '</b>&nbsp;upload' + (t.dataset.v === '1' ? '' : 's') + '</div>';
        tip.style.left = Math.min(Math.max(b.left - r.left + b.width / 2, 60), W - 60) + 'px'; tip.style.top = (b.top - r.top) + 'px'; tip.style.opacity = '1';
      });
      root.addEventListener('mouseleave', () => { tip.style.opacity = '0'; });
    });
    return el;
  }
  /** Legend element "Fewer uploads ▢▢▢▢▢ More uploads" */
  function heatLegend() {
    const el = h('div', { class: 'cv-heat-legend' }, h('span', { text: 'Fewer uploads' }));
    for (let i = 0; i <= 4; i++) el.appendChild(h('i', { style: { background: 'var(--cv-heat-' + i + ')' } }));
    el.appendChild(h('span', { text: 'More uploads' }));
    return el;
  }

  /* ---------- states ---------- */
  /** skeleton(kind | {lines, height, tiles, rows}) -> Element. kinds: 'page','tiles','list','card','chart' */
  function skeleton(kind, n) {
    const sk = (cls, style) => h('span', { class: 'cv-skel ' + (cls || ''), style: style || null });
    if (kind === 'tiles') { const g = h('div', { class: 'cv-tiles' + (n === 4 ? ' cv-cols-4' : '') }); for (let i = 0; i < (n || 6); i++) g.appendChild(sk('cv-skel-tile')); return g; }
    if (kind === 'list') { const c = h('div', { class: 'cv-stack', style: { gap: '10px' } }); for (let i = 0; i < (n || 5); i++) c.appendChild(sk('cv-skel-row')); return c; }
    if (kind === 'chart') return sk('', { height: (n || 200) + 'px' });
    if (kind === 'card') { const c = h('div', { class: 'cv-card' }, sk('cv-skel-line', { width: '40%', height: '20px' })); for (let i = 0; i < (n || 4); i++) c.appendChild(sk('cv-skel-row')); return c; }
    // 'page'
    return h('div', { class: 'cv-stack', 'aria-busy': 'true', 'aria-label': 'Loading' },
      sk('cv-skel-line', { width: '260px', height: '34px' }), sk('cv-skel-line', { width: '360px' }),
      sk('cv-skel-hero', { marginTop: '8px' }), skeleton('tiles', n || 6),
      h('div', { class: 'cv-grid cv-cols-3' }, skeleton('card', 4), skeleton('card', 4), skeleton('card', 4)));
  }
  /** empty({icon, title, text, action:{label, onClick|href, icon}, compact}) -> Element */
  function empty(o) {
    o = o || {};
    let act = null;
    if (o.action) {
      act = o.action.href ? h('a', { class: 'cv-btn cv-btn-primary', href: o.action.href, html: (o.action.icon ? icon(o.action.icon) : '') + esc(o.action.label) })
        : h('button', { type: 'button', class: 'cv-btn cv-btn-primary', html: (o.action.icon ? icon(o.action.icon) : '') + esc(o.action.label), onClick: o.action.onClick });
    }
    return h('div', { class: 'cv-state' + (o.compact ? ' cv-state-compact' : '') },
      h('div', { class: 'cv-state-icon', html: icon(o.icon || 'sparkle') }),
      h('div', { class: 'cv-state-title', text: o.title || 'Nothing here yet' }),
      o.text ? h('div', { class: 'cv-state-text', text: o.text }) : null, act);
  }
  /** errorState(err|string, retry?) -> Element */
  function errorState(err, retry) {
    const msg = typeof err === 'string' ? err : (err && err.message) || 'Something went wrong.';
    const el = h('div', { class: 'cv-state cv-state-error', role: 'alert' },
      h('div', { class: 'cv-state-icon', html: icon('alert') }),
      h('div', { class: 'cv-state-title', text: err && err.status === 403 ? 'No access' : 'Could not load this' }),
      h('div', { class: 'cv-state-text', text: msg }),
      err && err.hint && err.hint.href ? h('a', { class: 'cv-btn cv-btn-primary', href: err.hint.href, text: err.hint.label }) : null,
      retry ? h('button', { type: 'button', class: 'cv-btn', html: icon('refresh') + 'Try again', onClick: retry }) : null);
    return el;
  }

  /* ---------- small building blocks ---------- */
  /** pageHeader({title, subtitle, actions:[Node]}) -> Element */
  function pageHeader(o) {
    return h('header', { class: 'cv-page-head' },
      h('div', { class: 'cv-page-head-text' }, h('h1', { class: 'cv-page-title', text: o.title || '' }), o.subtitle ? h('p', { class: 'cv-page-sub', text: o.subtitle }) : null),
      o.actions && o.actions.length ? h('div', { class: 'cv-page-actions' }, o.actions) : null);
  }
  /** card({title, subtitle, icon, link:{label, href|onClick}, actions:[Node], body: Node|Node[], cls}) -> Element */
  function card(o) {
    o = o || {};
    let link = null;
    if (o.link) link = o.link.href ? h('a', { class: 'cv-link', href: o.link.href, html: esc(o.link.label) + icon('arrowRight') }) : h('button', { type: 'button', class: 'cv-link', html: esc(o.link.label) + icon('arrowRight'), onClick: o.link.onClick });
    const head = (o.title || link || o.actions) ? h('div', { class: 'cv-card-head' },
      h('div', { class: 'cv-card-head-text' }, o.title ? h('h3', { class: 'cv-card-title', html: (o.icon ? icon(o.icon) : '') + esc(o.title) }) : null, o.subtitle ? h('p', { class: 'cv-card-sub', text: o.subtitle }) : null),
      link || (o.actions ? h('div', { class: 'cv-row' }, o.actions) : null)) : null;
    const body = h('div', { class: 'cv-card-body' }, o.body || null);
    const el = h('section', { class: 'cv-card' + (o.cls ? ' ' + o.cls : '') }, head, body);
    el.body = body;
    return el;
  }
  /** tile({label, value, icon, color, foot, href, large}) -> Element. color = any CSS color/var for the left edge. */
  function tile(o) {
    const tag = o.href ? 'a' : 'div';
    const el = h(tag, { class: 'cv-tile' + (o.large ? ' cv-tile-lg' : ''), href: o.href || null, style: { '--edge': o.color || 'var(--cv-accent)' } },
      h('div', { class: 'cv-tile-top' }, h('span', { class: 'cv-tile-label', html: (o.large && o.icon ? icon(o.icon, { size: 17 }) + ' ' : '') + esc(o.label) }), !o.large && o.icon ? h('span', { class: 'cv-tile-icon', html: icon(o.icon) }) : null),
      h('div', { class: 'cv-tile-value', text: o.value == null ? '—' : String(o.value) }),
      o.foot ? h('div', { class: 'cv-tile-foot', html: o.foot }) : null);
    el.style.setProperty('--edge', o.color || 'var(--cv-accent)');
    return el;
  }
  const STATUS = { active: ['Active', 'success'], monetized: ['Monetized', 'accent'], strike: ['Strike', 'danger'], sold: ['Sold', 'violet'], banned: ['Banned', 'danger'], paused: ['Paused', 'warn'] };
  /** statusChip('monetized') -> HTML string */
  function statusChip(s) { const m = STATUS[s] || [s || 'Unknown', '']; return '<span class="cv-chip' + (m[1] ? ' cv-chip-' + m[1] : '') + '">' + esc(m[0]) + '</span>'; }
  /* Monetization pill (2026-12-10, automatic ads check): one rule for the list, the channel page and "Needs you".
     lost = status monetized but no ads on two different days; on = ads seen; manual = marked monetized by a person,
     not confirmed by a check; ready = active with 1,000+ subscribers and no ads. */
  function monInfo(c) {
    c = c || {};
    if (c.status === 'monetized' && c.mon_state === 'off' && Number(c.mon_off_streak || 0) >= 2) return { key: 'lost', label: 'Demonetized', extra: '', tone: 'danger' };
    if (c.mon_state === 'on') return { key: 'on', label: 'Monetized', extra: 'auto', tone: 'success' };
    if (c.status === 'monetized') return { key: 'manual', label: 'Monetized', extra: '', tone: 'success' };
    if (c.status === 'active' && (Number(c.subs) || 0) >= 1000) return { key: 'ready', label: 'Ready', extra: 'not monetized', tone: 'warn' };
    return { key: 'none', label: 'Not yet', extra: '', tone: '' };
  }
  /** monChip(channel) -> HTML string. The part after the dot sits in .cv-mon-x so narrow layouts can drop it. */
  function monChip(c) {
    const m = monInfo(c);
    return '<span class="cv-chip cv-mon-chip' + (m.tone ? ' cv-chip-' + m.tone : '') + '">' + esc(m.label) + (m.extra ? '<span class="cv-mon-x">&nbsp;· ' + esc(m.extra) + '</span>' : '') + '</span>';
  }
  const SEV = { danger: 'danger', warn: 'warn', info: 'info' };
  /** severity dot HTML */
  const sevDot = s => '<span class="cv-dot cv-dot-' + (SEV[s] || 'info') + '"></span>';
  const teamDot = color => '<span class="cv-team-dot" style="background:' + esc(color || 'var(--cv-muted)') + '"></span>';
  /** button(label, {icon, kind:'primary'|'ghost'|'danger'|'outline', size:'sm'|'lg', onClick, href, title}) -> Element */
  function button(label, o) {
    o = o || {};
    const cls = 'cv-btn' + (o.kind ? ' cv-btn-' + o.kind : '') + (o.size ? ' cv-btn-' + o.size : '') + (!label ? ' cv-btn-icon' : '') + (o.cls ? ' ' + o.cls : '');
    const html = (o.icon ? icon(o.icon) : '') + esc(label || '');
    if (o.href) return h('a', { class: cls, href: o.href, html, title: o.title || null, target: o.target || null, rel: o.target ? 'noopener noreferrer' : null });
    return h('button', { type: 'button', class: cls, html, title: o.title || null, 'aria-label': !label ? (o.title || null) : null, onClick: o.onClick || null, disabled: o.disabled || null });
  }
  /** Run an async action with a loading state on a button. */
  async function busy(btn, fn) {
    if (btn) { btn.classList.add('is-loading'); btn.disabled = true; }
    try { return await fn(); }
    finally { if (btn) { btn.classList.remove('is-loading'); btn.disabled = false; } }
  }
  /** The brand's text logo. With BRAND.wordmark (public/brand.js) it is the owner's real logo picture, one file
      for a dark theme and one for a light theme, shown as they are; any other name is plain text. */
  function wordmark(name, cls) {
    const n = String(name || '');
    const W = window.BRAND && window.BRAND.wordmark;
    if (W && W.dark && W.light && n === window.BRAND.name) {
      return h('span', { class: 'cv-wm cv-wm-img' + (cls ? ' ' + cls : ''), role: 'img', 'aria-label': n },
        h('img', { class: 'cv-wm-dark', src: W.dark, alt: '', draggable: 'false' }),
        h('img', { class: 'cv-wm-light', src: W.light, alt: '', draggable: 'false' }));
    }
    return h('span', { class: 'cv-wm' + (cls ? ' ' + cls : ''), text: n });
  }
  /** Placeholder brand mark: a rounded square in the theme's orange gradient with a plain ring. Drawn inline so it
      follows the theme tokens (css/theme.css: .cv-mark-*). A brand with its own picture sets BRAND.logoImage. */
  let markSeq = 0;
  function brandMark(size, cls) {
    const B = window.BRAND || {};
    const px = String(size || 34);
    if (B.logoImage) return h('img', { class: 'cv-mark' + (cls ? ' ' + cls : ''), src: B.logoImage, alt: '', width: px, height: px, draggable: 'false' });
    const NS = 'http://www.w3.org/2000/svg';
    const mk = (tag, attrs) => { const el = document.createElementNS(NS, tag); Object.keys(attrs).forEach(k => el.setAttribute(k, attrs[k])); return el; };
    const id = 'cv-mark-g' + (++markSeq);
    const svg = mk('svg', { class: 'cv-mark' + (cls ? ' ' + cls : ''), viewBox: '0 0 64 64', width: px, height: px, 'aria-hidden': 'true', focusable: 'false' });
    const grad = mk('linearGradient', { id, x1: '0', y1: '0', x2: '1', y2: '1' });
    grad.append(mk('stop', { class: 'cv-mark-stop-a', offset: '0', 'stop-color': '#FD7517' }), mk('stop', { class: 'cv-mark-stop-b', offset: '1', 'stop-color': '#FB3D06' }));
    const defs = mk('defs', {}); defs.append(grad);
    svg.append(defs,
      mk('rect', { width: '64', height: '64', rx: '16', fill: 'url(#' + id + ')' }),
      mk('circle', { class: 'cv-mark-ink', cx: '32', cy: '32', r: '13' }),
      mk('circle', { class: 'cv-mark-dot', cx: '32', cy: '32', r: '4' }));
    return svg;
  }
  /** Page banner.
      banner({tone:'dusk'|'aurora'|'teal'|'terracotta', italic, title, sub, bold, art: Node, sans}) -> <section.cv-banner>
      Line 1 = italic serif part (shown first) + plain part. Line 2 = sub, with the word `bold` in bold.
      sans:true -> bold sans title (no italic). The element gets setSub(sub, bold) and setArt(node|null) for live updates. */
  function banner(o) {
    o = o || {};
    const tone = /^(dusk|aurora|teal|terracotta)$/.test(o.tone || '') ? o.tone : 'terracotta';
    const title = h('h2', { class: 'cv-banner-title' },
      o.italic ? h('em', { text: o.italic }) : null,
      o.italic && o.title ? ' ' : null,
      o.title || null);
    const sub = h('p', { class: 'cv-banner-sub' });
    const art = h('div', { class: 'cv-banner-art' });
    const el = h('section', { class: 'cv-banner cv-banner--' + tone + (o.sans ? ' cv-banner--sans' : '') },
      h('div', { class: 'cv-banner-body' }, title, sub), art);
    el.setSub = (s, b) => {
      s = s == null ? '' : String(s);
      sub.replaceChildren();
      sub.hidden = !s && !b;
      const i = b ? s.indexOf(b) : -1;
      if (b && i >= 0) sub.append(s.slice(0, i), h('b', { text: b }), s.slice(i + b.length));
      else { sub.append(s); if (b) sub.append(s ? ' ' : '', h('b', { text: b })); }
    };
    el.setArt = node => { art.replaceChildren(...(node ? [node] : [])); art.hidden = !node; };
    el.setSub(o.sub, o.bold);
    el.setArt(o.art || null);
    return el;
  }

  /* ---------- shared pieces for the account / workspace pages ---------- */

  /** http(s) only. Anything else (javascript:, data:, a bare word) -> null. */
  function safeUrl(url) {
    try { const u = new URL(String(url || ''), location.href); return u.protocol === 'https:' || u.protocol === 'http:' ? u.href : null; }
    catch (e) { return null; }
  }
  /** A link to an address somebody typed or a server sent: http(s) only, new tab, rel="noopener noreferrer".
      A refused address is shown as plain text, never as a link. */
  function extLink(url, text, props) {
    const href = safeUrl(url);
    const label = text == null || text === '' ? String(url || '') : String(text);
    if (!href) return h('span', Object.assign({}, props || {}, { text: label }));
    return h('a', Object.assign({}, props || {}, { href, target: '_blank', rel: 'noopener noreferrer', text: label }));
  }

  /** A titled card with an empty state: what a page or tab shows before it is built. */
  function stub(title, text) {
    return card({ title, body: empty({ icon: 'sparkle', title: title + ' is being built', text: text || 'This part is not ready yet. Everything else keeps working.', compact: true }) });
  }

  /** Named, ordered lists other files plug into: CV.settingsTabs, CV.overviewSlots.
      register({id, order, render(container, ctx), ...}) · list() sorted by order · get(id). The same id replaces. */
  function registry(kind) {
    const items = [];
    return {
      register(def) {
        if (!def || !/^[a-z][a-z0-9-]*$/.test(String(def.id || '')) || typeof def.render !== 'function') { console.error('[CV] bad ' + kind, def); return; }
        const d = Object.assign({ order: 100 }, def, { _n: items.length });
        const i = items.findIndex(x => x.id === d.id);
        if (i >= 0) { d._n = items[i]._n; items[i] = d; } else items.push(d);
      },
      list() { return items.slice().sort((a, b) => (Number(a.order) - Number(b.order)) || (a._n - b._n)); },
      get(id) { return items.find(x => x.id === id) || null; },
    };
  }
  CV.settingsTabs = CV.settingsTabs || registry('settings tab');
  CV.overviewSlots = CV.overviewSlots || registry('overview slot');

  /** The signed-out frame (sign-in, setup, join, reset, notices): dim grainy gradient + dark glass card with the
      brand on top. authCard({sub, body: Node|Node[], wide}) -> Element with .setSub(text) and .stack (the card).
      Inside it use the sign-in classes: form.cv-lg-form, .cv-lg-field (> input), button.cv-lg-btn, .cv-lg-msg. */
  function authCard(o) {
    o = o || {};
    const B = CV.brand || window.BRAND || {};
    const sub = h('p', { class: 'cv-lg-sub', text: o.sub || '' });
    sub.hidden = !o.sub;
    const stack = h('main', { class: 'cv-lg-stack' + (o.wide ? ' is-wide' : '') },
      h('div', { class: 'cv-lg-brand' }, B.wordmark ? null : brandMark(46), h('h1', { class: 'cv-lg-word' }, wordmark(B.name))),
      sub, o.body || null);
    const el = h('div', { class: 'cv-lg' }, stack,
      h('footer', { class: 'cv-lg-foot' },
        h('span', { text: B.tagline || B.name || '' }),
        h('span', { class: 'cv-lg-legal' }, h('a', { href: 'privacy.html', text: 'Privacy' }), ' · ', h('a', { href: 'terms.html', text: 'Terms' }))));
    el.stack = stack;
    el.setSub = t => { sub.textContent = t || ''; sub.hidden = !t; };
    return el;
  }

  /** Password strength: a hint, not a rule (the server decides: lib/routes/).
      -> {score 0..4, label, ok, problem}. `avoid` = e-mail, name, workspace name: a password equal to one is refused. */
  function passwordStrength(pw, o) {
    o = o || {};
    const min = Number(o.min) || 10, max = Number(o.max) || 200;
    pw = String(pw || '');
    const same = (o.avoid || []).some(v => v && String(v).trim().replace(/\s+/g, ' ').toLowerCase() === pw.trim().replace(/\s+/g, ' ').toLowerCase());
    if (!pw) return { score: 0, label: 'At least ' + min + ' characters', ok: false, problem: 'empty' };
    if (same) return { score: 1, label: 'Not your e-mail, name or workspace name', ok: false, problem: 'same' };
    if (pw.length < min) return { score: 1, label: (min - pw.length) + ' more character' + (min - pw.length === 1 ? '' : 's'), ok: false, problem: 'too_short' };
    if (pw.length > max) return { score: 1, label: 'Too long (max ' + max + ')', ok: false, problem: 'too_long' };
    const kinds = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter(r => r.test(pw)).length;
    const repeats = /^(.)\1+$/.test(pw) || /^(..?.?)\1+$/.test(pw);
    let score = 2;
    if (!repeats && (pw.length >= 14 || kinds >= 3)) score = 3;
    if (!repeats && pw.length >= 16 && kinds >= 3 || pw.length >= 22 && !repeats) score = 4;
    return { score, label: ['', '', 'OK · longer is stronger', 'Good', 'Strong'][score], ok: true, problem: null };
  }
  /** A password box with show/hide and (strength:true) a strength hint.
      passwordField({label, name, placeholder, autocomplete:'new-password'|'current-password', strength, min, max,
        avoid: () => [email, name, workspace], auth: true (the dark sign-in look), onInput}) -> Element with
        .input, .value(), .check() -> passwordStrength result, .setError(text|''), .focus().
      The value stays in the input only: never copy it into storage, a URL or a log. */
  let pwSeq = 0;
  function passwordField(o) {
    o = o || {};
    const id = 'cv-pw' + (++pwSeq);
    const input = h('input', { id, type: 'password', name: o.name || 'password', class: o.auth ? null : 'cv-input', placeholder: o.placeholder || (o.auth ? (o.label || 'Password') : ''), autocomplete: o.autocomplete || 'current-password', autocapitalize: 'off', spellcheck: 'false', 'aria-label': o.label || 'Password', maxlength: '1000' });
    const eye = h('button', { type: 'button', class: o.auth ? 'cv-lg-eye' : 'cv-icon-btn cv-pw-eye', 'aria-label': 'Show password', title: 'Show password', html: icon('eye') });
    eye.addEventListener('click', () => {
      const show = input.type === 'password';
      input.type = show ? 'text' : 'password';
      eye.innerHTML = icon(show ? 'eyeOff' : 'eye');
      eye.setAttribute('aria-label', show ? 'Hide password' : 'Show password'); eye.title = eye.getAttribute('aria-label');
      input.focus();
    });
    const box = h('div', { class: o.auth ? 'cv-lg-field' : 'cv-pw-box' }, input, eye);
    const bars = h('span', { class: 'cv-pw-bars', 'aria-hidden': 'true' }, h('i'), h('i'), h('i'), h('i'));
    const hintText = h('span', { class: 'cv-pw-hinttext' });
    const hint = h('div', { class: 'cv-pw-hint', 'aria-live': 'polite' }, bars, hintText);
    const errEl = h('div', { class: 'cv-pw-err', role: 'alert' });
    errEl.hidden = true;
    const el = h('div', { class: 'cv-pw' + (o.auth ? ' is-auth' : '') },
      o.label && !o.auth ? h('label', { class: 'cv-label', for: id, text: o.label }) : null, box, o.strength ? hint : null, errEl);
    const check = () => passwordStrength(input.value, { min: o.min, max: o.max, avoid: typeof o.avoid === 'function' ? o.avoid() : o.avoid });
    function paint() {
      if (!o.strength) return;
      const s = check();
      hint.dataset.score = String(input.value ? s.score : 0);
      hintText.textContent = s.label;
    }
    input.addEventListener('input', () => { el.setError(''); paint(); if (o.onInput) o.onInput(input.value); });
    el.input = input;
    el.value = () => input.value;
    el.check = check;
    el.focus = () => input.focus();
    el.setError = t => { errEl.textContent = t || ''; errEl.hidden = !t; box.classList.toggle('is-invalid', !!t); if (!o.auth) input.classList.toggle('is-invalid', !!t); };
    el.refresh = paint;
    paint();
    return el;
  }

  /** Show a secret ONCE (recovery code, invite link, reset link): the value, a Copy button, an optional note and an
      "I saved it" box that unlocks Continue. Cannot be closed any other way. The value is not kept anywhere.
      showOnce({title, label, value, note, confirmLabel, checkLabel}) -> Promise<void> (resolves on Continue). */
  function showOnce(o) {
    o = o || {};
    const value = String(o.value == null ? '' : o.value);
    return new Promise(resolve => {
      const out = h('textarea', { class: 'cv-once-value', readonly: true, rows: value.length > 60 ? '3' : '1', spellcheck: 'false', 'aria-label': o.label || 'Secret' });
      out.value = value;
      out.addEventListener('focus', () => out.select());
      const copyBtn = button('Copy', { icon: 'copy', size: 'sm' });
      copyBtn.addEventListener('click', async () => { if (await copyText(value, { label: (o.label || 'Value') + ' copied' })) { copyBtn.classList.add('is-done'); } });
      const tick = h('input', { type: 'checkbox' });
      const body = h('div', { class: 'cv-stack cv-once' },
        o.note ? h('p', { class: 'cv-muted', text: o.note }) : null,
        h('div', { class: 'cv-field' }, o.label ? h('span', { class: 'cv-label', text: o.label }) : null, h('div', { class: 'cv-once-row' }, out, copyBtn)),
        h('p', { class: 'cv-once-warn', html: icon('alert', { size: 14 }) }, 'It is shown only this once. It cannot be shown again.'),
        h('label', { class: 'cv-check cv-once-check' }, tick, h('span', { text: o.checkLabel || 'I saved it' })));
      const m = modal({
        title: o.title || 'Save this now', size: 'md', dismissible: false, body,
        actions: [{ label: o.confirmLabel || 'Continue', kind: 'primary', onClick: () => { if (!tick.checked) return false; out.value = ''; resolve(); } }],
      });
      const go = m.foot.querySelector('.cv-btn-primary');
      go.disabled = true;
      tick.addEventListener('change', () => { go.disabled = !tick.checked; });
    });
  }

  /** A dialog that asks for the ACCOUNT PASSWORD again, then runs `run(password)` (the "type your password again"
      routes: exports, backup, weaker settings, make owner, closing the workspace).
      askPassword({title, intro: Node[], fields: Node[], confirmLabel, danger, icon, check() -> false keeps it open,
        run(password) -> any, onError(err) -> true when the page showed it itself}) -> Promise<what run answered | null (closed)>.
      Refusals stay inside the dialog: wrong_password / bad_password / password_required under the box,
      password_login_required, too_many_attempts / locked (with the server's wait), try_again and the rest as a line.
      The password is read at submit time, sent by `run` in a request body only, and the box is emptied afterwards. */
  const KEY_ONLY_TEXT = 'You are signed in with an access key. This needs a sign-in with e-mail and password.';
  function askPassword(o) {
    o = o || {};
    return new Promise(resolve => {
      let result = null;
      const pw = passwordField({ label: 'Your password', name: 'current-password', autocomplete: 'current-password' });
      const msg = h('div', { class: 'cv-ws-callout is-danger', role: 'alert', hidden: true });
      const say = text => { msg.replaceChildren(iconEl('alert', { size: 15 }), h('span', { text: text || '' })); msg.hidden = !text; };
      // the hidden name box tells a password manager which account the password belongs to
      const who = h('input', { type: 'text', name: 'username', autocomplete: 'username', value: (CV.account && CV.account.email) || '', readonly: true, hidden: true, tabindex: '-1', 'aria-hidden': 'true' });
      const body = h('form', { class: 'cv-stack cv-ws-dialog', novalidate: true }, who, o.intro || null, o.fields || null, pw, msg);
      const first = body.querySelector('input:not([hidden])');
      body.addEventListener('submit', e => e.preventDefault());
      pw.input.addEventListener('input', () => say(''));
      const m = modal({
        title: o.title || 'Confirm it is you', size: 'sm', body,
        actions: [
          { label: 'Cancel', kind: 'ghost' },
          {
            label: o.confirmLabel || 'Confirm', kind: o.danger ? 'danger' : 'primary', icon: o.icon,
            onClick: async () => {
              say('');
              if (o.check && o.check() === false) return false;
              if (!pw.value()) { pw.setError('Type your password.'); pw.focus(); return false; }
              try {
                result = await o.run(pw.value());
                if (result == null) result = true;
                pw.input.value = '';
                return true;
              } catch (e) {
                const code = e && e.code;
                if (code === 'wrong_password' || code === 'bad_password') { pw.input.value = ''; pw.setError(e.message); pw.focus(); }
                else if (code === 'password_required') { pw.setError(e.message); pw.focus(); }
                else if (code === 'password_login_required') say(o.keyOnlyText || KEY_ONLY_TEXT);
                else if (code === 'too_many_attempts' || code === 'locked') { pw.input.value = ''; say(e.message); }
                else if (o.onError && o.onError(e) === true) { /* shown next to its field */ }
                else say((e && e.message) || 'That did not work. Try again.');
                return false;
              }
            },
          },
        ],
        onClose: () => { pw.input.value = ''; resolve(result); },
      });
      pw.input.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); const b = m.foot.querySelector('.cv-btn-primary, .cv-btn-danger'); if (b) b.click(); } });
      // The dialog would focus its first input, the hidden name box. Focused here instead of with the autofocus
      // attribute: Chrome logs "Autofocus processing was blocked" when something else already has the focus.
      setTimeout(() => { if (first && first.isConnected) first.focus(); }, 40);
    });
  }

  /** YouTube link for a channel row */
  function ytUrl(c) { if (!c) return null; if (c.url) return c.url; if (c.handle) return 'https://www.youtube.com/' + (c.handle[0] === '@' ? c.handle : '@' + c.handle); if (c.yt_id) return 'https://www.youtube.com/channel/' + c.yt_id; return null; }

  /** One CSV cell. 2026-12-09: a text cell that starts with = + - @ (tab, CR) gets a leading ' so Excel / Sheets
   *  show it as text and never run it as a formula. Numbers stay numbers. */
  function csvCell(v) {
    if (v == null) return '';
    if (typeof v === 'number' && isFinite(v)) return String(v);
    let s = String(v);
    if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
    return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }

  CV.ui = {
    h, esc, frag, debounce, icon, iconEl, csvCell,
    fmtNum, fmtInt, fmtPct, timeAgo, fmtDate, fmtDateTime, teamLabel,
    initials, initialsAvatar, avatar,
    toast, modal, confirm, prompt, copyText, maskedField, countdownRing, totpLive, totpShouldRenew,
    sparkline, areaChart, donut, bar, meter, heatmap, heatLegend, responsive,
    skeleton, empty, errorState, pageHeader, card, tile, statusChip, monInfo, monChip, sevDot, teamDot, button, busy, ytUrl, banner, wordmark, brandMark,
    safeUrl, extLink, stub, authCard, passwordStrength, passwordField, showOnce, askPassword,
    STATUS,
  };
})();
