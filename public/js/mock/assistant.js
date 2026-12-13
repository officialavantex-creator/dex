/* Mock routes for the assistant widget (lib/routes/, part 1). The widget is js/assistant.js.
   Switches (query, mock mode only; several with a comma, e.g. ?mock&as=own,history):
     &as=nokey     GET /api/assistant answers available:false, reason "no_key" (the "needs a Claude key" card)
     &as=off       GET /api/assistant answers available:false, reason "off"
     &as=error     GET /api/assistant answers 500 (error card with "Try again"; the second try works)
     &as=limit     the person's count for today is already at the maximum (limit card with "try again in ...")
     &as=wslimit   POST /api/assistant/ask answers 429 limit_reached, limit "assistantWorkspacePerDay"
     &as=fail      the FIRST question answers 502 ai_failed, "Try again" then works
     &as=failall   every question answers 502 ai_failed
     &as=refused   every question answers 409 claude_key_refused
     &as=own       source "own" (the workspace's own key) instead of the included AI
     &as=history   an earlier thread exists: it is shown again when the panel opens
     &as=slow      answers take 4 s (typing indicator)
   A word inside a typed question does the same for that one question:
     TIMEOUTNOW -> 504 ai_timeout · EMPTYNOW -> 502 ai_empty · CUTNOW -> an answer with truncated: true ·
     FAILNOW -> 502 ai_failed · LIMITNOW -> 429 limit_reached (assistantPerDay) · NOKEYNOW -> 409 no_claude_key
     REFUSEDNOW -> 409 claude_key_refused · OFFNOW -> 409 assistant_off · RATENOW -> 429 rate_limited
     THREADNOW -> 400 bad_thread · MARKUP -> an answer that contains tags (they must show as characters)
   Everything here is made up. State lives in memory: a reload starts again. */
(function () {
  'use strict';
  const M = window.CV && window.CV.mock;
  if (!M || !M.on) return;

  let qs; try { qs = new URLSearchParams(location.search); } catch (e) { qs = new URLSearchParams(''); }
  const AS = String(qs.get('as') || '').split(',');
  const on = k => AS.indexOf(k) >= 0;

  const MAX = 40;
  const NOTICE = 'Beta. Chats are saved to improve the assistant. Never share passwords.';
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  let used = on('limit') ? MAX : 3;
  let statusFails = on('error') ? 1 : 0;
  let askFails = on('fail') ? 1 : 0;
  let seq = 100, threadSeq = 0;
  const threads = {};          // threadId -> [{id, at, question, answer, ok}]
  let lastThread = null;

  const newThread = () => '0de30000-0000-4000-8000-' + String(++threadSeq).padStart(12, '0');
  const untilMidnight = () => { const n = new Date(); return Math.ceil((Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), n.getUTCDate() + 1) - n.getTime()) / 1000); };
  const redact = t => String(t).replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, '[redacted]').replace(/(password\s*(is|:)?\s*)\S+/gi, '$1[redacted]');
  const wait = (ms, v) => new Promise(r => setTimeout(() => r(v), ms));

  const ANSWERS = [
    [/niche/i, 'Start from three checks, in this order:\n\n1. Demand: are small channels (under 20K subscribers) getting videos past 100K views in the last 90 days?\n2. Supply: can you make 30 videos without running out of topics?\n3. Money: is the audience old enough to earn a fair RPM?\n\nA niche that passes all three beats a "low competition" niche nobody watches.'],
    [/title|thumbnail|click/i, 'A title and thumbnail work as **one** message, not two.\n\n- The thumbnail shows the moment, the title says why it matters.\n- Keep the title under 55 characters so it is not cut off on phones.\n- Use 3 to 4 words on the thumbnail at most, in one high-contrast colour.\n- Test against the best video in your niche: would you click yours first?\n\nChange only one of the two when a video underperforms, so you learn which one was the problem.'],
    [/upload|often|schedule/i, 'For a new channel, consistency matters more than volume.\n\n- Long videos: 2 to 3 a week is enough for the first 60 days.\n- Shorts: 1 a day, if they are cut from the long videos.\n\nPick a pace you can hold for three months. A channel that posts 12 good videos learns faster than one that posts 40 rushed ones.'],
    [/hook|first 30|intro/i, 'A simple hook that works in most niches:\n\n1. Open with the result or the question, in one sentence.\n2. Give one reason to believe you (a number, a clip, a name).\n3. Say what the viewer gets by staying.\n\nCut everything else from the first 30 seconds: no greeting, no logo, no "in this video".'],
  ];
  function answerFor(q, turn) {
    if (/MARKUP/.test(q)) return 'This line has tags that must stay characters: <b>not bold</b> <img src=x onerror=alert(1)> <script>alert(2)</script>\n- a list item with <i>tags</i>\n- and **one bold word**';
    const hit = ANSWERS.find(a => a[0].test(q));
    if (hit) return hit[1];
    return 'Here is how I would look at it' + (turn > 1 ? ', building on what we said before' : '') + ':\n\n- Write down the one result you want from the next 10 videos.\n- Pick the single step that blocks it right now.\n- Give that step one week, then look at the numbers again.\n\nTell me your niche and I can make this more specific.';
  }

  if (on('history')) {
    const id = newThread();
    threads[id] = [
      { id: ++seq, at: M.iso ? M.iso(Date.now() - 3600000 * 5) : new Date(Date.now() - 3600000 * 5).toISOString(), question: 'How often should a new channel upload?', answer: ANSWERS[2][1], ok: true },
      { id: ++seq, at: new Date(Date.now() - 3600000 * 5 + 90000).toISOString(), question: 'And what about the first 30 seconds?', answer: ANSWERS[3][1], ok: true },
    ];
    lastThread = id;
  }

  M.register('GET', '/api/assistant', () => {
    if (statusFails > 0) { statusFails--; return M.err(500, 'server_error'); }
    if (on('nokey')) return { available: false, reason: 'no_key', usedToday: used, maxToday: MAX, notice: NOTICE };
    if (on('off')) return { available: false, reason: 'off', usedToday: used, maxToday: MAX, notice: NOTICE };
    return { available: true, source: 'own', usedToday: used, maxToday: MAX, notice: NOTICE };
  });

  M.register('POST', '/api/assistant/ask', req => {
    const b = req.body && typeof req.body === 'object' ? req.body : {};
    const q = typeof b.question === 'string' ? b.question.trim() : '';
    if (!q || q.length > 1500) return M.err(400, 'bad_question', { max: 1500 });
    if (b.threadId != null && !UUID.test(String(b.threadId))) return M.err(400, 'bad_thread');
    if (/THREADNOW/.test(q)) return M.err(400, 'bad_thread');
    if (on('off') || /OFFNOW/.test(q)) return M.err(409, 'assistant_off');
    if (on('nokey') || /NOKEYNOW/.test(q)) return M.err(409, 'no_claude_key', { message: 'No Claude key is saved for this workspace.' });
    if (/RATENOW/.test(q)) return M.err(429, 'rate_limited', { limit: 'apiPerMin', max: 300, retryAfterSec: 20 });
    if (used >= MAX || /LIMITNOW/.test(q)) return M.err(429, 'limit_reached', { limit: 'assistantPerDay', max: MAX, retryAfterSec: untilMidnight() });
    if (on('wslimit')) return M.err(429, 'limit_reached', { limit: 'assistantWorkspacePerDay', max: 200, retryAfterSec: untilMidnight() });
    used++;                                                   // a question counts even when the AI then fails
    if (on('refused') || /REFUSEDNOW/.test(q)) return wait(500, M.err(409, 'claude_key_refused', { message: 'Claude refused the saved key.' }));
    if (/TIMEOUTNOW/.test(q)) return wait(900, M.err(504, 'ai_timeout', { message: 'The assistant took too long to answer. Try again in a moment.' }));
    if (/EMPTYNOW/.test(q)) return wait(700, M.err(502, 'ai_empty', { message: 'No answer came back. Try again.' }));
    if (on('failall') || askFails > 0 || /FAILNOW/.test(q)) { if (askFails > 0) askFails--; return wait(700, M.err(502, 'ai_failed')); }
    const tid = b.threadId && threads[b.threadId] ? String(b.threadId) : newThread();
    const list = threads[tid] = threads[tid] || [];
    const answer = answerFor(q, list.length + 1);
    list.push({ id: ++seq, at: new Date().toISOString(), question: redact(q), answer, ok: true });
    lastThread = tid;
    return wait(on('slow') ? 4000 : 650, Object.assign({ answer, threadId: tid, usedToday: used, maxToday: MAX }, /CUTNOW/.test(q) ? { truncated: true } : {}));
  });

  M.register('GET', '/api/assistant/history', req => {
    const asked = req.query.get('threadId');
    if (asked && !UUID.test(asked)) return M.err(400, 'bad_thread');
    const tid = asked || lastThread;
    if (!tid) return { threadId: null, messages: [] };
    return { threadId: tid, messages: M.clone((threads[tid] || []).slice(-50)) };
  });
})();
