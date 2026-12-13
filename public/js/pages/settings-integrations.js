/* Settings tab "Integrations" (#/settings/integrations).
   (GET /api/integrations; admins edit, team members read a reduced summary)
   mock: js/mock/integrations.js · styles: css/pages/integrations.css (prefix cv-ig-).
   Keys are write-only here: a typed key goes into one POST body and the box is emptied; the page only ever
   shows the last 4 characters the server sends back. Nothing is built as markup from server text. */
(function () {
  'use strict';
  const CV = window.CV = window.CV || {};

  // Sentences for this page's error codes; the server's own `message` wins when it sent one.
  const own = fallback => d => (d && typeof d.message === 'string' && d.message) || fallback;
  CV.api.messages({
    bad_key: own('That does not look like an API key.'),
    wrong_provider: own('This key belongs to the other provider.'),
    bad_provider: own('Unknown provider.'),
    key_refused: own('The provider refused this key. Nothing was saved.'),
    duplicate_key: own('This key is already saved.'),
    ai_key_cap: own('Too many keys were tried today. Try again tomorrow.'),
    ai_key_test_cap: own('Too many key tests today. Try again tomorrow.'),
    body_too_large: 'That is too long for an API key.',
  });

  const KEY_STATUS = { ok: ['Working', 'success'], quota: ['Quota reached', 'warn'], billing: ['Billing problem', 'warn'], invalid: ['Invalid', 'danger'] };
  const NX_STATUS = { ok: ['Connected', 'success'], resting: ['Weekly limit', 'warn'], revoked: ['Connect again', 'danger'] };
  const PROVIDERS = {
    gemini: {
      title: 'Gemini API keys', icon: 'key', primary: true, optional: false, placeholder: 'e.g. Backup 2',
      usedFor: 'Channel review.', without: 'reviews are off, everything else works.',
      empty: 'No Gemini key yet. Channel reviews are off.',
      foot: 'If one key hits its quota, the next working key is used.',
    },
    claude: {
      title: 'Claude API key', icon: 'sparkle', primary: false, optional: true, placeholder: 'e.g. Research key',
      usedFor: 'research briefs and title checks.', without: 'those two are off, everything else works.',
      empty: 'No Claude key yet. Briefs and title checks are off.',
      foot: '',
    },
  };

  CV.settingsTabs.register({
    id: 'integrations', label: 'Integrations', icon: 'layers', adminOnly: false, order: 20,
    async render(container) {
      const ui = CV.ui, h = ui.h;
      const num = v => { const n = Number(v); return isFinite(n) && n > 0 ? n : 0; };
      const dot = tone => h('span', { class: 'cv-dot' + (tone ? ' cv-dot-' + tone : '') });
      const chip = (text, tone, withDot) => h('span', { class: 'cv-chip' + (tone ? ' cv-chip-' + tone : '') }, withDot ? dot(tone) : null, text);
      const statusChip = (map, status) => { const m = map[status] || [String(status || 'Unknown'), '']; return chip(m[0], m[1], true); };

      /** "Used for: ... Without it: ..." The server's longer sentences are the tooltip. */
      function usedLine(usedFor, without, block) {
        const tip = block && typeof block.used_for === 'string' ? block.used_for + (typeof block.without_it === 'string' ? ' ' + block.without_it : '') : null;
        return h('p', { class: 'cv-st-sub cv-ig-used', title: tip },
          h('b', { text: 'Used for: ' }), usedFor, without ? ' ' : null, without ? h('b', { text: 'Without it: ' }) : null, without || null);
      }
      function head(icon, title, chips, sub) {
        return h('header', { class: 'cv-st-head' },
          h('span', { class: 'cv-st-ico' }, ui.iconEl(icon)),
          h('div', { class: 'cv-ig-headtext' },
            h('div', { class: 'cv-ig-titlerow' }, h('h3', { class: 'cv-st-title', text: title }), chips),
            sub));
      }
      const blank = text => h('div', { class: 'cv-ig-blank', text });

      async function draw(first) {
        if (first) container.replaceChildren(ui.skeleton('card', 3));
        let d;
        try { d = await CV.api.get('/api/integrations'); }
        catch (e) {
          if (container.isConnected) container.replaceChildren(h('div', { class: 'cv-card' }, ui.errorState(e, () => draw(true))));
          return;
        }
        if (!container.isConnected) return;                       // the person already went elsewhere
        const canEdit = !!d.canEdit;
        const ai = d.aiKeys || {};
        const aiUsed = num(ai.used), aiMax = num(ai.max);
        const aiFull = aiMax > 0 && aiUsed >= aiMax;

        /* ---------- one AI key row ---------- */
        function keyRow(k) {
          const last4 = typeof k.last4 === 'string' ? k.last4 : '';
          const cells = [
            h('div', { class: 'cv-ig-c-label', text: k.label || 'Key', title: k.label || null }),
            canEdit ? h('div', { class: 'cv-ig-c-key cv-mono', text: '••••' + last4, 'aria-label': 'ends in ' + last4 }) : null,
            h('div', { class: 'cv-ig-c-status' }, statusChip(KEY_STATUS, k.status)),
          ];
          if (canEdit) {
            const testBtn = ui.button('Test', { size: 'sm' });
            testBtn.addEventListener('click', () => ui.busy(testBtn, async () => {
              try {
                const res = await CV.api.post('/api/ai-keys/' + encodeURIComponent(k.id) + '/test', {});
                const st = res && res.key && res.key.status;
                ui.toast((res && res.message) || 'Tested.', st === 'ok' ? 'success' : st === 'invalid' ? 'error' : 'warn');
                await draw();
              } catch (e) { ui.toast(e); if (e && e.code === 'not_found') await draw(); }
            }));
            const delBtn = ui.button('Remove', { size: 'sm', kind: 'danger' });
            delBtn.addEventListener('click', async () => {
              const yes = await ui.confirm({ title: 'Remove this key?', message: '"' + (k.label || 'Key') + '" (ends in ' + last4 + ') is deleted from this workspace. This cannot be undone.', confirmLabel: 'Remove', danger: true });
              if (!yes) return;
              await ui.busy(delBtn, async () => {
                try { await CV.api.del('/api/ai-keys/' + encodeURIComponent(k.id)); ui.toast('Key removed.', 'success'); }
                catch (e) { ui.toast(e); }
                await draw();
              });
            });
            cells.push(
              h('div', { class: 'cv-ig-c-used', text: k.usedAt ? ui.timeAgo(k.usedAt) : 'Never', title: k.usedAt ? ui.fmtDateTime(k.usedAt) : null }),
              h('div', { class: 'cv-ig-c-act' }, testBtn, delBtn));
          }
          return h('div', { class: 'cv-ig-row', role: 'row' }, cells,
            canEdit && k.statusNote && k.status !== 'ok' ? h('div', { class: 'cv-ig-rownote is-' + (KEY_STATUS[k.status] || ['', 'warn'])[1] }, ui.iconEl('alert'), h('span', { text: k.statusNote })) : null);
        }

        /* ---------- Gemini / Claude card ---------- */
        function keyCard(provider) {
          const P = PROVIDERS[provider];
          const block = d[provider] || {};
          const keys = Array.isArray(block.keys) ? block.keys : [];
          const working = num(block.working);
          const chips = [
            keys.length ? chip(working + ' of ' + keys.length + ' working', working ? 'success' : 'danger', true) : chip('Not set', '', false),
            P.optional ? chip('Optional', '', false) : null,
          ];
          const card = h('section', { class: 'cv-st-card cv-ig-card' + (canEdit ? '' : ' is-read') }, head(P.icon, P.title, chips, usedLine(P.usedFor, P.without, block)));

          if (keys.length) {
            card.appendChild(h('div', { class: 'cv-ig-list', role: 'table' },
              h('div', { class: 'cv-ig-row cv-ig-row-head', role: 'row' },
                h('div', { text: 'Label' }), canEdit ? h('div', { text: 'Key' }) : null, h('div', { text: 'Status' }),
                canEdit ? h('div', { text: 'Last used' }) : null, canEdit ? h('div') : null),
              keys.map(keyRow)));
          } else {
            card.appendChild(blank(P.empty));
          }
          if (!canEdit) return card;

          if (aiFull) {
            card.appendChild(h('div', { class: 'cv-ig-foot' },
              h('span', { class: 'cv-ig-count' }, h('b', { text: aiUsed + ' of ' + aiMax }), ' AI keys'),
              h('span', { text: 'This workspace is at its limit. Remove a key to add another.' }),
              h('a', { class: 'cv-link', href: '#/settings/usage', text: 'Open Usage' })));
            return card;
          }

          const labelInput = h('input', { class: 'cv-input', type: 'text', name: provider + '-key-label', maxlength: '40', placeholder: P.placeholder, autocomplete: 'off', spellcheck: 'false' });
          const pw = ui.passwordField({ label: 'API key', name: provider + '-api-key', autocomplete: 'off', placeholder: 'Paste API key' });
          const addBtn = h('button', { type: 'submit', class: 'cv-btn' + (P.primary ? ' cv-btn-primary' : '') }, ui.iconEl('plus'), 'Add key');
          const form = h('form', { class: 'cv-ig-add', novalidate: true, autocomplete: 'off' },
            h('label', { class: 'cv-field cv-ig-add-label' }, h('span', { class: 'cv-label', text: 'Label' }), labelInput),
            h('div', { class: 'cv-ig-add-key' }, pw),
            addBtn);
          form.addEventListener('submit', ev => {
            ev.preventDefault();
            if (addBtn.disabled) return;
            const typed = pw.value().trim();
            if (!typed) { pw.setError('Paste the key first.'); pw.focus(); return; }
            pw.setError('');
            ui.busy(addBtn, async () => {
              try {
                const res = await CV.api.post('/api/ai-keys', { provider, key: typed, label: labelInput.value.trim() || undefined });
                pw.input.value = ''; pw.input.type = 'password';              // the key is gone from the page
                const st = res && res.key && res.key.status;
                ui.toast((res && res.message) || 'Key saved.', st && st !== 'ok' ? 'warn' : 'success');
                await draw();
              } catch (e) {
                const code = e && e.code;
                if (code === 'bad_key' || code === 'wrong_provider' || code === 'key_refused' || code === 'duplicate_key' || code === 'body_too_large') { pw.setError(e.message); pw.focus(); }
                else {
                  ui.toast(e);                                                 // limit_reached comes with its "Open Usage" button
                  if (code === 'limit_reached') { pw.input.value = ''; await draw(); }
                }
              }
            });
          });
          card.appendChild(form);
          card.appendChild(h('div', { class: 'cv-ig-foot' },
            h('span', { class: 'cv-ig-count' }, h('b', { text: aiUsed + ' of ' + aiMax }), ' AI keys'),
            h('span', { text: 'After saving, only the last 4 characters are shown.' + (P.foot ? ' ' + P.foot : '') })));
          return card;
        }

        /* ---------- NexLev card ---------- */
        function nexlevCard() {
          const nx = d.nexlev || {};
          const accounts = Array.isArray(nx.accounts) ? nx.accounts : [];
          const max = num(nx.max);
          const live = accounts.filter(a => a.status !== 'revoked').length;
          const chips = [
            accounts.length ? chip(live ? 'Connected' : 'Connect again', live ? 'success' : 'danger', true) : chip('Not connected', '', false),
            accounts.length ? chip(num(nx.weekLeft) + ' calls left this week', '', false) : null,
          ];
          const card = h('section', { class: 'cv-st-card cv-ig-card' + (canEdit ? '' : ' is-read') },
            head('trending', 'NexLev', chips, usedLine('monetization checks and research extras.', 'those are off, everything else works.', nx)));

          // The connect link: only the server's own path, as a plain link (the server answers with a redirect).
          const url = canEdit && typeof nx.connectUrl === 'string' && /^\/api\/nexlev\/connect(\?[\w=&-]*)?$/.test(nx.connectUrl) ? nx.connectUrl : null;
          const needsRepair = accounts.some(a => a.status === 'revoked');
          const room = !max || accounts.length < max;
          let connect = null, reason = null;
          if (!canEdit) reason = accounts.length ? null : 'Only an admin can connect NexLev.';
          else if (!url) reason = nx.connectUrlAvailable === false ? 'NexLev connect is not set up on this server.' : 'NexLev connect is not available right now.';
          else if (!room && !needsRepair) reason = 'All ' + max + ' NexLev accounts are in use. Disconnect one to add another.';
          else {
            connect = h('a', { class: 'cv-btn' + (accounts.length ? '' : ' cv-btn-primary'), href: url, rel: 'noopener noreferrer' },
              ui.iconEl('external'), accounts.length ? (room ? 'Connect another' : 'Connect again') : 'Connect NexLev');
          }

          if (!accounts.length) {
            card.appendChild(h('div', { class: 'cv-ig-connect' },
              h('div', { class: 'cv-ig-connect-text' },
                h('div', { class: 'cv-ig-connect-title', text: 'NexLev is not connected' }),
                h('div', { class: 'cv-ig-connect-sub', text: reason || 'You sign in at NexLev and press Allow. No password is stored here.' })),
              connect));
            return card;
          }

          card.appendChild(h('div', { class: 'cv-ig-accounts' }, accounts.map(a => {
            const used = num(a.weekUsed), wmax = num(a.weekMax);
            const pct = wmax ? Math.min(100, Math.round(100 * used / wmax)) : 0;
            const name = a.name || 'NexLev account';
            const initials = name.split(/\s+/).map(w => w.charAt(0)).join('').slice(0, 2).toUpperCase();
            let side = null;
            if (a.status === 'resting' && a.limitUntil) side = 'Limit until ' + ui.fmtDateTime(a.limitUntil);
            else if (a.statusNote) side = a.statusNote;
            let disc = null;
            if (canEdit && a.id) {
              disc = ui.button('Disconnect', { size: 'sm', kind: 'danger' });
              disc.addEventListener('click', async () => {
                const yes = await ui.confirm({ title: 'Disconnect NexLev?', message: '"' + name + '" is removed from this workspace. You can connect it again later.', confirmLabel: 'Disconnect', danger: true });
                if (!yes) return;
                await ui.busy(disc, async () => {
                  try { await CV.api.del('/api/nexlev/accounts/' + encodeURIComponent(a.id)); ui.toast('NexLev disconnected.', 'success'); }
                  catch (e) { ui.toast(e); }
                  await draw();
                });
              });
            }
            return h('div', { class: 'cv-ig-acc' },
              h('div', { class: 'cv-ig-acc-top' },
                h('span', { class: 'cv-ig-acc-av', 'aria-hidden': 'true', text: initials || 'N' }),
                h('div', { class: 'cv-ig-acc-text' },
                  h('div', { class: 'cv-ig-acc-name' }, h('span', { text: name }), statusChip(NX_STATUS, a.status)),
                  h('div', { class: 'cv-ig-acc-sub', text: [a.emailMasked, a.connectedAt ? 'connected ' + ui.fmtDate(a.connectedAt) : null].filter(Boolean).join(' · ') })),
                disc),
              h('div', { class: 'cv-ig-acc-use' },
                h('span', { class: 'cv-ig-acc-num' }, h('b', { text: used + ' of ' + wmax }), ' calls this week'),
                side ? h('span', { class: 'cv-ig-acc-side' + (a.status === 'ok' ? '' : ' is-' + (NX_STATUS[a.status] || ['', 'warn'])[1]), text: side }) : null),
              h('div', { class: 'cv-meter-track cv-ig-bar' + (pct >= 100 ? ' is-full' : ''), role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': String(wmax), 'aria-valuenow': String(used), 'aria-label': 'NexLev calls this week' },
                h('span', { class: 'cv-meter-fill', style: { width: pct + '%' } })));
          })));

          if (canEdit) {
            card.appendChild(h('div', { class: 'cv-ig-foot' },
              h('span', { class: 'cv-ig-count' }, h('b', { text: accounts.length + ' of ' + max }), ' accounts'),
              h('span', { text: reason || (needsRepair ? 'Press Connect and pick the same NexLev account to repair it.' : 'Each account has 50 calls a week.') }),
              connect));
          }
          return card;
        }

        container.replaceChildren(
          h('div', { class: 'cv-st-msg is-info cv-ig-note' }, ui.iconEl('lock'),
            h('span', { text: 'Your keys are stored encrypted and used only for your workspace.' + (canEdit ? '' : ' Only an admin can change them.') })),
          keyCard('gemini'), keyCard('claude'), nexlevCard());
      }

      await draw(true);
    },
  });
})();
