/* Channel review (#/review, #/review/<id>): the "Channel Review Simulator", inside the tool.
   Gemini watches 8 videos (half most viewed, half newest), a fixed rubric (lib/review-rubric.js) turns the facts into
   the five labels a YouTube reviewer picks from and a risk level. Simulation only: not YouTube, not a prediction.
   #/review is a dashboard that is never empty:
   stat tiles, Needs fixing, Auto review queue, YouTube policy watch, the manual bar (optional), Past reviews.
   #/review/<id> is the report, as before. */
(function () {
  'use strict';
  const CV = window.CV = window.CV || {};
  CV.pages = CV.pages || {};

  function assetVersion() {
    const tags = document.querySelectorAll('script[src*="?v="]');
    for (let i = 0; i < tags.length; i++) {
      const m = /[?&]v=([^&#]+)/.exec(tags[i].getAttribute('src') || '');
      if (m) return decodeURIComponent(m[1]);
    }
    return String(Math.floor(Date.now() / 86400000));
  }
  function ensureCss() {
    if (document.querySelector('link[data-cv-rv-css]')) return;
    const l = document.createElement('link');
    l.rel = 'stylesheet'; l.href = 'css/pages/review.css?v=' + encodeURIComponent(assetVersion()); l.setAttribute('data-cv-rv-css', '1');
    document.head.appendChild(l);
  }

  const BANNER = 'Simulation based on public research and Google patents. Not affiliated with YouTube. Cannot predict real monetization decisions.';
  const STATUS = { flag: ['Flagged', 'is-bad'], watch: ['Borderline', 'is-warn'], clear: ['Not flagged', 'is-ok'], nodata: ['Not checked', 'is-mute'], unseen: ['Only YouTube can see', 'is-mute'], none: ['No test', 'is-mute'] };
  const levelTone = (lv) => (!lv || lv === 'Incomplete' ? 'is-warn' : /high/i.test(lv) ? 'is-bad' : lv === 'Moderate' ? 'is-warn' : 'is-ok');
  const isYt = (id) => /^[\w-]{11}$/.test(id || '');
  const thumbUrl = (id) => (isYt(id) ? 'https://i.ytimg.com/vi/' + id + '/mqdefault.jpg' : null);
  const watchUrl = (id) => (isYt(id) ? 'https://www.youtube.com/watch?v=' + id : null);
  const mmss = (s) => (s == null ? '—' : Math.floor(s / 60) + ':' + String(Math.round(s % 60)).padStart(2, '0'));
  const pct = (x) => (x == null ? '—' : Math.round(x) + '%');
  const ago = (iso) => { const d = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 86400e3)); return d === 0 ? 'today' : d === 1 ? 'yesterday' : d + ' days ago'; };
  const cap = (t) => t.charAt(0).toUpperCase() + t.slice(1);
  const plural = (n, one, many) => n + ' ' + (n === 1 ? one : many);

  /* The auto review runs at 21:00 and 21:30 UTC (vercel.json); times are shown in the viewer's own time zone.
     night 0 = the next run ("Next run, 2:00 am"), 1 = "Tomorrow", later = the date of that run. */
  function whenLabel(at, night) {
    const t = Date.parse(at);
    if (!isFinite(t)) return '';
    if (night === 1) return 'Tomorrow';
    if (night > 1) return new Date(t).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' }).replace(',', '');
    return 'Next run, ' + new Date(t).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }).toLowerCase();
  }

  /* YouTube policy text, shortened. */
  const JUDGES = ['Main theme', 'Most-viewed videos', 'Newest videos', 'Biggest watch time', 'Titles, thumbnails, descriptions', 'About section'];
  const CHECKS = [
    ['Different substance', 'Tells apart from the last ten videos.'],
    ['Own contribution', 'Most of it made or transformed by us.'],
    ['Delivered promise', 'Gives what title and thumbnail promise.'],
    ['Honest synthetic use', 'Realistic AI media is disclosed.'],
    ['Not a template machine', 'No skeleton shared across videos or channels.'],
  ];
  const RUBRIC_LINE = 'The rubric is fixed. When a page changes, we show you what changed.';
  const recentChange = (p) => p.changed_at && Date.now() - Date.parse(p.changed_at) < 30 * 86400e3;
  /** "- a\n- b" (Claude's three bullets) -> ['a', 'b']; plain text -> one item. */
  const bulletsOf = (t) => String(t || '').split(/\r?\n/).map(l => l.replace(/^\s*[-•*]\s*/, '').trim()).filter(Boolean);

  /** What one watch call ended as. 2026-12-09: the server's reason ("Gemini credits are used up") was thrown away. */
  function watchOutcome(x, e) {
    if (x && x.ok) return { state: 'done', reason: '', billing: false };
    const reason = String((x && x.error) || (e && e.message) || 'Could not watch');
    return { state: 'failed', reason, billing: /credits are used up|gemini_billing/i.test(reason) };
  }

  CV.pages.review = {
    title: 'Review',
    _test: { watchOutcome, whenLabel, bulletsOf },
    async render(el, params) {
      const ui = CV.ui, h = ui.h, api = CV.api;
      ensureCss();
      const id = params.id || null;
      const root = h('div', { class: 'cv-rv' }, ui.skeleton('list', 3));
      el.appendChild(root);

      let list;
      try { list = await api.get('/api/review'); } catch (e) { root.replaceChildren(ui.errorState(e, () => CV.pages.review.render(el.replaceChildren() || el, params))); return; }
      const reviews = list.reviews || [];

      /* ---------- manual bar (optional since 2026-12-10: the auto review does the regular work) ---------- */
      const input = h('input', { class: 'cv-input cv-rv-in', type: 'text', placeholder: 'Paste a channel link or @handle', autocomplete: 'off', spellcheck: 'false', 'aria-label': 'Channel link or @handle' });
      // 2026-12-10: #/review?c=<link or @handle> fills the box (the "Run review" button on a demonetized alert).
      if (!id && params.query && params.query.c) input.value = String(params.query.c).slice(0, 200);
      const pick = (list.ours || []).length ? h('select', { class: 'cv-input cv-rv-pick', 'aria-label': 'Our channels', onChange: (e) => { if (e.target.value) input.value = e.target.value; } },
        h('option', { value: '', text: 'Our channels' }), (list.ours || []).map(c => h('option', { value: c.url, text: c.title }))) : null;
      const runBtn = h('button', { type: 'button', class: 'cv-btn cv-btn-primary', text: 'Run review' });
      const run = h('section', { class: 'cv-rv-card cv-rv-run' },
        h('div', { class: 'cv-rv-head' }, h('h3', { text: 'Review any channel now' }), h('small', { text: 'Optional · takes about 4 minutes' })),
        h('div', { class: 'cv-rv-runrow' }, input, pick, runBtn));
      input.addEventListener('keydown', (e) => { if (e.key === 'Enter') start(); });
      runBtn.addEventListener('click', start);

      /* ---------- past reviews ---------- */
      const PAST_SHOWN = 8;
      const pastItem = (r) => h('a', { class: 'cv-rv-pastitem' + (r.id === id ? ' is-on' : ''), href: '#/review/' + r.id },
        h('span', { class: 'cv-rv-pill ' + (r.status === 'done' ? levelTone(r.level) : 'is-mute'), text: r.status === 'done' ? (r.level || '—') : r.status === 'failed' ? 'Failed' : 'Running' }),
        h('span', { class: 'cv-rv-pastt', text: r.title || r.ref }),
        h('span', { class: 'cv-rv-src', text: r.auto ? 'Auto' : 'Manual' }),
        h('small', { text: cap(ago(r.created_at)) }));
      let past = null;
      if (reviews.length) {
        const pl = h('div', { class: 'cv-rv-pastlist' }, reviews.slice(0, PAST_SHOWN).map(pastItem));
        const more = reviews.length > PAST_SHOWN ? h('button', { type: 'button', class: 'cv-btn cv-btn-sm cv-rv-more', text: 'Show all ' + reviews.length, onClick: () => { pl.replaceChildren(...reviews.map(pastItem)); more.remove(); } }) : null;
        past = h('section', { class: 'cv-rv-card cv-rv-past' },
          h('div', { class: 'cv-rv-head' }, h('h3', { text: 'Past reviews' }), h('small', { text: String(list.total || reviews.length) })), pl, more);
      }

      const body = h('div', { class: 'cv-rv-body' });
      // Same banner as Channels / Alerts
      const art = ui.frag('<svg class="cv-bn-pulse" viewBox="0 0 260 84" fill="none" aria-hidden="true">' +
        [0, 1, 2, 3, 4, 5].map(i => '<rect x="' + (i * 30) + '" y="' + (26 + (i % 2) * 8) + '" width="24" height="16" rx="3" stroke="currentColor" stroke-width="1.6" opacity="' + (0.35 + i * 0.1).toFixed(2) + '"/>').join('') +
        '<path d="M222 14l22 8v18c0 14-9 24-22 30-13-6-22-16-22-30V22z" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/>' +
        '<path d="M212 42l7 7 13-15" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>');
      const hero = ui.banner({ tone: 'aurora', italic: 'Review it', sub: 'before YouTube does.', bold: 'YouTube', art });
      const lead = h('p', { class: 'cv-rv-lead', text: BANNER });
      if (id) root.replaceChildren(...[hero, lead, run, body, past].filter(Boolean));
      else root.replaceChildren(...[hero, lead, ...dashboard(), run, body, past].filter(Boolean));

      /* ---------- the dashboard (2026-12-10) ---------- */
      function policyModal(p) {
        const items = bulletsOf(p.summary);
        ui.modal({
          title: p.title, size: 'sm',
          body: h('div', { class: 'cv-rv-pm' },
            h('p', { class: 'cv-rv-note', text: 'Changed ' + ago(p.changed_at) + '. ' + RUBRIC_LINE }),
            items.length ? h('ul', { class: 'cv-rv-ul' }, items.map(t => h('li', { text: t }))) : h('p', { text: 'The page changed, but no summary was written. Open the page to read the new text.' }),
            h('a', { class: 'cv-rv-link', href: p.url, target: '_blank', rel: 'noopener noreferrer', text: 'Open the official page' })),
          actions: [{ label: 'Close', kind: 'ghost', onClick: (close) => close() }],
        });
      }

      function dashboard() {
        const st = list.stats || {}, risk = st.risk || {}, next = st.next || {};
        const gem = list.gemini || { ok: true };
        const fix = list.needsFixing || [], queue = list.queue || [], policy = list.policy || [];
        const tile = (k, v, sub, cls) => h('div', { class: 'cv-rv-stat' + (cls ? ' ' + cls : '') }, h('span', { class: 'k', text: k }), v, h('span', { class: 's' }, sub));
        const val = (t, small) => h('span', { class: 'v' }, document.createTextNode(String(t)), small ? h('small', { text: small }) : null);

        const riskParts = [[risk.veryHigh, 'very high'], [risk.high, 'high'], [risk.moderate, 'moderate']].filter(x => x[0]).map(x => x[0] + ' ' + x[1]);
        const manual = (st.weekDone || 0) - (st.weekAuto || 0);
        const nextOn = next.state === 'on';
        const stats = h('div', { class: 'cv-rv-stats' },
          tile('Channels watched', val(st.watched || 0), st.watched ? (st.monetized || 0) + ' monetized · ' + (st.subs1000 || 0) + ' with 1,000+ subscribers' : 'No monetized or 1,000+ subscriber channel yet'),
          tile('At risk', val(st.atRisk || 0), riskParts.length ? riskParts.join(' · ') : 'No channel needs fixing', st.atRisk ? 'is-bad' : ''),
          tile('Reviewed this week', val(st.weekDone || 0, 'of ' + (st.watched || 0)), !st.weekDone ? 'None yet' : manual <= 0 ? 'All automatic' : (st.weekAuto || 0) + ' automatic · ' + manual + ' manual'),
          tile('Next auto review', val(nextOn ? whenLabel(next.at, next.night) : next.state === 'paused' ? 'Paused' : 'Nothing due'),
            [h('i', { class: 'cv-rv-dot' + (nextOn ? '' : ' is-off') }), document.createTextNode(nextOn ? 'Auto review is on' + (next.channel ? ' · ' + next.channel : '') : String(next.reason || '').replace(/^Auto reviews are paused: /, '').replace(/^./, c => c.toUpperCase()))], 'is-next'));

        const needs = h('section', { class: 'cv-rv-card cv-rv-needs' },
          h('div', { class: 'cv-rv-head' }, h('h3', { text: 'Needs fixing' }), fix.length ? h('small', { text: plural(fix.length, 'channel', 'channels') + ' · worst first' }) : null),
          fix.length ? h('div', { class: 'cv-rv-fixlist' }, fix.map((x, i) => h('div', { class: 'cv-rv-fixrow' },
            ui.avatar(x.avatar, x.title, 34),
            h('span', { class: 'cv-rv-name' }, h('b', { text: x.title }), h('small', { text: (x.team ? ui.teamLabel(x.team) + ' · ' : '') + 'reviewed ' + ago(x.reviewed_at) })),
            h('span', { class: 'cv-rv-pill ' + levelTone(x.level), text: x.level }),
            h('span', { class: 'cv-rv-flag', text: x.flagged || 'No single label' }),
            h('span', { class: 'cv-rv-fixline', title: x.fix || null }, x.fix ? h('b', { text: 'Fix' }) : null, document.createTextNode(x.fix || '')),
            h('a', { class: 'cv-btn cv-btn-sm cv-rv-open' + (i === 0 ? ' cv-btn-primary' : ''), href: '#/review/' + x.id, text: 'Open report' }))))
            : h('p', { class: 'cv-rv-none', text: 'Nothing needs fixing yet.' }));

        const qcard = h('section', { class: 'cv-rv-card cv-rv-queue' },
          h('div', { class: 'cv-rv-head' }, h('h3', { text: 'Auto review queue' }), h('small', { text: (list.perNight || 2) + ' channels a night' })),
          queue.length ? h('div', { class: 'cv-rv-qlist' }, queue.map(q => h('div', { class: 'cv-rv-qrow' },
            ui.avatar(q.avatar, q.title, 28),
            h('b', { text: q.title }),
            h('span', { class: 'cv-rv-pill ' + (q.tag === 'monetized' ? 'is-ok' : 'is-mute'), text: q.tag === 'monetized' ? 'Monetized' : '1,000+ subs' }),
            h('span', { class: 'cv-rv-when' + (gem.ok && q.night === 0 ? ' is-now' : ''), text: gem.ok ? whenLabel(q.at, q.night) : 'Waiting' }))))
            : h('p', { class: 'cv-rv-none', text: st.watched ? 'No channel is waiting. Every watched channel was reviewed in the last 7 days.' : 'No monetized or 1,000+ subscriber channel yet.' }),
          h('div', { class: 'cv-rv-qfoot' },
            gem.ok ? null : h('p', { class: 'cv-rv-paused', text: gem.reason || 'Auto reviews are paused.' }),
            h('p', { text: 'Every monetized channel and every channel with 1,000+ subscribers is reviewed once a week. Nobody has to press anything.' })));

        const changed = policy.filter(recentChange);
        const pcard = h('section', { class: 'cv-rv-card cv-rv-policy' },
          h('div', { class: 'cv-rv-head' }, h('h3', { text: 'YouTube policy watch' }), h('small', { text: policy.length + ' official pages · checked daily' })),
          changed.map(p => h('div', { class: 'cv-rv-chg' },
            h('span', {}, h('b', { text: p.title }), document.createTextNode(' changed ' + ago(p.changed_at) + '. New reviews carry a note about it.')),
            h('button', { type: 'button', class: 'cv-btn cv-btn-sm', text: 'See what changed', onClick: () => policyModal(p) }))),
          h('div', { class: 'cv-rv-plist' }, policy.map(p => h('div', { class: 'cv-rv-prow' + (recentChange(p) ? ' is-chg' : '') },
            h('a', { class: 't', href: p.url, target: '_blank', rel: 'noopener noreferrer', text: p.title }),
            recentChange(p) ? h('button', { type: 'button', class: 'cv-rv-pill is-warn cv-rv-chgpill', text: 'Changed ' + ago(p.changed_at), title: 'See what changed', onClick: () => policyModal(p) }) : h('span'),
            h('small', { text: p.checked_at ? 'Checked ' + ago(p.checked_at) : 'Not checked yet' })))),
          h('p', { class: 'cv-rv-note', text: RUBRIC_LINE }),
          h('p', { class: 'cv-rv-sub', text: 'What YouTube judges' }),
          h('div', { class: 'cv-rv-judge' }, JUDGES.map((t, i) => h('span', {}, h('i', { text: String(i + 1) }), document.createTextNode(t)))),
          h('p', { class: 'cv-rv-sub', text: 'The five checks every video must pass' }),
          h('ol', { class: 'cv-rv-checks' }, CHECKS.map(c => h('li', {}, h('span', {}, h('b', { text: c[0] }), document.createTextNode(c[1]))))));

        return [stats, needs, h('div', { class: 'cv-rv-two' }, qcard, pcard)];
      }

      if (id) {
        body.appendChild(ui.skeleton('list', 3));
        try {
          const r = await api.get('/api/review/' + encodeURIComponent(id));
          if (r.status === 'done' && r.evidence) body.replaceChildren(...result(r));
          else if (r.status === 'failed') body.replaceChildren(h('section', { class: 'cv-rv-card' }, h('p', { class: 'cv-rv-err', text: r.error || 'This review failed.' })));
          else if (r.auto) body.replaceChildren(h('section', { class: 'cv-rv-card' }, h('p', { class: 'cv-rv-note', text: 'This automatic review is still running. It continues on its own in the next nightly run.' }))); // 2026-12-10
          else { input.value = r.ref || ''; resume(r); }
        } catch (e) { body.replaceChildren(ui.errorState(e)); }
      }

      /* ---------- running a review ---------- */
      async function start() {
        const ref = input.value.trim();
        if (!ref) { input.focus(); return; }
        runBtn.disabled = true;
        body.replaceChildren(progressCard('Finding the channel…', []));
        try {
          const r = await api.post('/api/review/start', { channel: ref });
          history.replaceState(null, '', '#/review/' + r.id);
          await resume(r);
        } catch (e) { body.replaceChildren(h('section', { class: 'cv-rv-card' }, h('p', { class: 'cv-rv-err', text: (e && e.message) || 'Could not start the review.' }))); }
        runBtn.disabled = false;
      }

      async function resume(r) {
        const sample = r.sample || [];
        const state = {};
        sample.forEach(v => { state[v.id] = r.done && r.done[v.id] ? (r.done[v.id] === 'ok' ? 'done' : 'failed') : 'wait'; });
        const why = {};
        let stop = null;   // credits used up: do not burn the remaining videos
        // 2026-12-09: a review takes minutes; when the user has moved to another page, keep working but leave their page alone
        const draw = (msg) => { if (el.isConnected) body.replaceChildren(progressCard(msg, sample, state, r.channel, why)); };
        const left = sample.filter(v => state[v.id] === 'wait');
        let n = sample.length - left.length;
        draw('Watching videos · ' + n + ' of ' + sample.length);
        let i = 0;
        async function worker() {
          while (i < left.length && !stop) {
            const v = left[i++];
            state[v.id] = 'busy'; draw('Watching videos · ' + n + ' of ' + sample.length);
            let o;
            try { o = watchOutcome(await api.post('/api/review/' + r.id + '/watch', { video: v.id })); }
            catch (e) { o = watchOutcome(null, e); }
            state[v.id] = o.state;
            if (o.reason) why[v.id] = o.reason;
            if (o.billing) stop = o.reason;
            n++; draw(stop || 'Watching videos · ' + n + ' of ' + sample.length);
          }
        }
        await Promise.all([worker(), worker(), worker()]);
        draw('Comparing videos and scoring…');
        try {
          const f = await api.post('/api/review/' + r.id + '/finish', {});
          if (!el.isConnected) {
            ui.toast('Review ready', { type: 'success', timeout: 12000, action: { label: 'Open', onClick: () => { location.hash = '#/review/' + r.id; } } });
            return f;
          }
          location.hash = '#/review/' + r.id; // re-render with the list updated
          if (location.hash === '#/review/' + r.id) CV.pages.review.render(el.replaceChildren() || el, { id: r.id, query: {} });
          return f;
        } catch (e) {
          const m = (e && e.message) || 'Scoring failed.';
          if (!el.isConnected) { ui.toast('Review failed: ' + m, { type: 'error', action: { label: 'Open', onClick: () => { location.hash = '#/review/' + r.id; } } }); return; }
          body.replaceChildren(h('section', { class: 'cv-rv-card' }, h('p', { class: 'cv-rv-err', text: m })));
        }
      }

      function progressCard(msg, sample, state, ch, why) {
        return h('section', { class: 'cv-rv-card cv-rv-prog' },
          h('div', { class: 'cv-rv-head' }, h('h3', { text: ch && ch.title ? ch.title : 'Starting' }), h('small', { class: 'cv-rv-spin', text: msg })),
          sample.length ? h('div', { class: 'cv-rv-pgrid' }, sample.map(v => {
            const s = (state || {})[v.id] || 'wait';
            return h('div', { class: 'cv-rv-pv is-' + s, title: (s === 'failed' && why && why[v.id]) || null },
              thumb(v.id, v.title),
              h('span', { class: 'cv-rv-pvt', text: v.title }),
              h('small', { text: s === 'done' ? 'Watched' : s === 'busy' ? 'Watching…' : s === 'failed' ? 'Could not watch' : 'Waiting' }));
          })) : null);
      }

      function thumb(vid, title) {
        const u = thumbUrl(vid);
        return u ? h('img', { class: 'cv-rv-th', src: u, alt: '', loading: 'lazy' }) : h('div', { class: 'cv-rv-th is-ph', text: (title || '?').slice(0, 1) });
      }

      /* ---------- the result ---------- */
      function result(r) {
        const ev = r.evidence;
        const vids = {}; (ev.videos || []).forEach(v => { vids[v.id] = v; });
        const facts = {}; (ev.facts || []).forEach(f => { facts[f.id] = f; });
        const title = (vid) => (vids[vid] && vids[vid].title) || vid;
        const chip = (vid) => { const u = watchUrl(vid); return h(u ? 'a' : 'span', { class: 'cv-rv-chip', href: u, target: u ? '_blank' : null, rel: 'noopener' }, thumb(vid, title(vid)), h('span', { text: title(vid) })); };
        const hn = ev.hitNote || {};
        const ch = ev.channel || {};
        const out = [];

        // 0. Policy update notes (2026-12-10): official pages that changed shortly before this review. The rubric did not change.
        if ((ev.policyNotes || []).length) {
          out.push(h('section', { class: 'cv-rv-card cv-rv-pnote' },
            h('div', { class: 'cv-rv-head' }, h('h3', { text: 'Policy update' }), h('small', { text: 'The rubric is fixed. Read these next to the result.' })),
            ev.policyNotes.map(n => h('div', { class: 'cv-rv-pn' },
              h('b', { text: n.title + ' · changed ' + ago(n.changed_at) }),
              h('ul', { class: 'cv-rv-ul' }, bulletsOf(n.summary).map(t => h('li', { text: t })))))));
        }

        // 1. Chance of getting hit
        const lv = hn.level || '—';
        const pin = hn.percent == null ? null : h('i', { class: 'cv-rv-pin', style: 'left:' + Math.max(2, Math.min(98, hn.percent)) + '%' });
        out.push(h('section', { class: 'cv-rv-card cv-rv-hit ' + levelTone(lv) },
          h('div', { class: 'cv-rv-hitl' },
            h('small', { class: 'cv-rv-k', text: 'Chance of getting hit' }),
            h('div', { class: 'cv-rv-lv' }, h('b', { text: lv === 'Incomplete' ? 'Incomplete' : lv + ' risk' }), hn.percent != null ? h('span', { text: 'about ' + hn.percent + '%' }) : h('span', { text: 'not scored' })),
            h('div', { class: 'cv-rv-zone' }, h('span', { class: 'z-ok', text: 'auto approve' }), h('span', { class: 'z-mid', text: 'human review' }), h('span', { class: 'z-bad', text: 'auto label' }), pin),
            h('p', { class: 'cv-rv-ch' }, ch.title ? h('b', { text: ch.title }) : null, document.createTextNode(' · ' + ((ev.reviewMode || {}).depth === 'watched' ? (ev.facts || []).length + ' videos watched' : 'listing only') + ' · ' + new Date(r.created_at).toLocaleDateString()))),
          h('div', { class: 'cv-rv-why' },
            h('div', {}, h('h4', { class: 'is-bad', text: 'What raises it' }), bullets(hn.raised)),
            h('div', {}, h('h4', { class: 'is-ok', text: 'What lowers it' }), bullets(hn.lowered))),
          h('p', { class: 'cv-rv-fine', text: (hn.unseen || '') + ' ' + (hn.basis || '') })));

        // 2. The five labels
        const viol = ev.violations || [];
        const nFlag = viol.filter(v => v.status === 'flag').length, nWatch = viol.filter(v => v.status === 'watch').length;
        out.push(h('section', { class: 'cv-rv-card' },
          h('div', { class: 'cv-rv-head' }, h('h3', { text: 'The five labels a reviewer picks from' }), h('small', { text: nFlag + ' flagged · ' + nWatch + ' borderline' })),
          viol.map((v, i) => {
            const st = STATUS[v.status] || STATUS.none;
            return h('details', { class: 'cv-rv-lab', open: i < 2 && (v.status === 'flag' || v.status === 'watch') ? '' : null },
              h('summary', {}, h('span', { class: 'cv-rv-pill ' + st[1], text: st[0] }), h('b', { text: v.label }), h('span', { class: 'cv-rv-one', text: (v.finding || '').split('. ')[0] })),
              h('div', { class: 'cv-rv-labbody' },
                h('p', { text: v.finding }),
                (v.evidence || []).length ? h('ul', { class: 'cv-rv-evid' }, v.evidence.map(t => h('li', { text: t }))) : null,
                (v.videoIds || []).length ? h('div', { class: 'cv-rv-chips' }, v.videoIds.slice(0, 5).map(chip)) : null,
                v.fix ? h('div', { class: 'cv-rv-fix' }, h('b', { text: 'How to fix' }), h('span', { text: v.fix })) : null));
          })));

        // 3. What a reviewer sees in five minutes
        const ex = ev.exhibit || {};
        if (ex.mostViewed || (ex.newest || []).length) {
          const ak = { thesis: ['States a thesis', 'is-ok'], topic: ['Topic only', 'is-warn'], empty: ['Empty', 'is-warn'] }[ex.aboutKind] || ['Not read', 'is-mute'];
          const types = new Set((ex.newest || []).map(x => (ex.thumbTypes || {})[x]).filter(Boolean));
          out.push(h('section', { class: 'cv-rv-card' },
            h('div', { class: 'cv-rv-head' }, h('h3', { text: 'What a reviewer sees in five minutes' }), h('small', { text: 'no playback' })),
            h('div', { class: 'cv-rv-five' },
              h('div', { class: 'cv-rv-box' }, h('div', { class: 'cv-rv-boxh' }, h('b', { text: 'About' }), h('span', { class: 'cv-rv-pill ' + ak[1], text: ak[0] })),
                h('p', { text: ex.about || '—' }), ex.aboutReason ? h('small', { text: ex.aboutReason }) : null),
              ex.mostViewed ? h('div', { class: 'cv-rv-box' }, h('div', { class: 'cv-rv-boxh' }, h('b', { text: 'Most viewed' })), chip(ex.mostViewed)) : null,
              h('div', { class: 'cv-rv-box is-wide' }, h('div', { class: 'cv-rv-boxh' }, h('b', { text: 'Newest uploads, side by side' }),
                h('span', { class: 'cv-rv-pill ' + (types.size > 1 ? 'is-ok' : 'is-warn'), text: types.size + ' thumbnail type' + (types.size === 1 ? '' : 's') })),
                h('div', { class: 'cv-rv-row3' }, (ex.newest || []).map(chip))))));
        }

        // 4. How alike the episodes are
        const st = ev.structure || [];
        if (st.length) {
          const flat = new Set(ex.flatCols || []);
          const th = (k, t) => h('th', {}, t, flat.has(k) ? h('span', { class: 'cv-rv-flat', text: 'flat' }) : null);
          const pic = { argument: 'Yes', wallpaper: 'No', mixed: 'Partly' };
          out.push(h('section', { class: 'cv-rv-card' },
            h('div', { class: 'cv-rv-head' }, h('h3', { text: 'How alike the episodes are' }), h('small', { text: flat.size + ' of 4 measures flat · ' + st.filter(x => !x.specific).length + ' of ' + st.length + ' with a thesis that fits another episode' })),
            h('div', { class: 'cv-rv-tablewrap' }, h('table', { class: 'cv-rv-table' },
              h('thead', {}, h('tr', {}, h('th', { text: 'Episode' }), th('opening', 'Opening'), th('sections', 'Sections'), th('runtime', 'Runtime'), th('sources', 'Sources'),
                h('th', { text: 'Own thesis' }), h('th', { text: 'Picture shows it' }), h('th', { text: 'Reused' }), h('th', { text: 'AI visuals' }), h('th', { text: 'Voice' }))),
              h('tbody', {}, st.map(x => {
                const f = facts[x.id] || {}, ft = f.footage || {};
                return h('tr', {},
                  h('td', { class: 'cv-rv-ep' }, chip(x.id)),
                  h('td', { text: x.opening == null ? '—' : x.opening + 's' }), h('td', { text: x.sections == null ? '—' : String(x.sections) }),
                  h('td', { text: mmss(x.runtime) }), h('td', { text: x.sources == null ? '—' : String(x.sources) }),
                  h('td', { class: x.specific ? 'is-ok' : 'is-bad', text: x.specific ? 'Yes' : 'No' }),
                  h('td', { class: x.coupling === 'wallpaper' ? 'is-bad' : x.coupling === 'argument' ? 'is-ok' : '', text: pic[x.coupling] || '—' }),
                  h('td', { class: (ft.third_party || 0) >= 50 ? 'is-bad' : '', text: pct(ft.third_party) }),
                  h('td', { class: (ft.ai_generated || 0) >= 50 ? 'is-bad' : '', text: pct(ft.ai_generated) }),
                  h('td', { text: (f.voice || '—') + (f.on_camera ? ' · on camera' : '') }));
              })))),
            h('div', { class: 'cv-rv-fix' }, h('b', { text: 'How to fix' }), h('span', { text: 'Three tests before publishing. Transplant: move the main explanation into another episode; if it still works, rewrite it. Swap: change the names and dates; if the argument survives, it is not about this subject. Coupling: the picture should show the thing the narration is analysing.' }))));
        }

        out.push(h('p', { class: 'cv-rv-fine cv-rv-foot', text: 'Links between channels (same owner, network, tool) are never visible from outside. ' + BANNER }));
        return out;
      }

      function bullets(items) {
        return (items || []).length ? h('ul', { class: 'cv-rv-ul' }, items.map(t => h('li', { text: t }))) : h('p', { class: 'cv-rv-none', text: 'Nothing found.' });
      }
    },
  };
})();
