// Channel Review rubric: port of a reference implementation in Python (watch mode only). Pure, no I/O.
// Same facts in -> same score.json / evidence.json out as the Python
// (parity fixtures in test/fixtures/review). Deliberate differences: Python's True/False/None in text are
// written yes/no/unknown, and non-numeric footage values count as missing (Python crashed on "40%").

export const QS = ['What is this channel about?', 'What are the titles of the last five videos published to this channel?',
  'What is the viewer interaction score for this channel?', 'What are the most common subjects or themes of videos on this channel?',
  'Are videos published to this channel kid-friendly?', 'Are advertisements displayed with videos of this channel?',
  'Do videos of this channel include profanity?'];
export const WATCHED = ['frames+audio', 'frames', 'audio'];
export const ADDED_VALUE = { none: 0.0, light: 0.4, substantial: 0.75 }; // how much original commentary offsets reused footage
export const PRESENCE_BONUS = 0.15; // creator on camera or human voice
export const TIERS = [['Low', 'Approve', 0.93], ['Elevated', 'Approve', 0.70], ['High', 'Apply label', 0.75], ['Severe', 'Prohibit', 0.90]];
export const LEVELS = ['Low', 'Moderate', 'High', 'Very high'];

/* ---------- prompts (verbatim from the Python) ---------- */
export const FACTS_PROMPT = `Watch this YouTube video (frames and audio). Report FACTS ONLY. Do not judge whether it is acceptable, original or monetizable.
Reply with one JSON object and nothing else:
{"access":"frames+audio"|"audio"|"frames"|"none",
 "duration_seconds":int,
 "subject":string (max 25 words: what the video actually covers),
 "central_points":[3 to 5 short strings],
 "voice":"human"|"synthetic"|"mixed"|"none"|"unknown" (the channel's OWN narrator or presenter only; ignore people speaking inside third-party clips; "mixed" only if the channel's own narration is partly human and partly synthetic),
 "voice_evidence":string (the specific audio cues: breaths, stumbles, mispronunciations, uniform pacing),
 "on_camera":boolean (a person from the channel visibly presenting),
 "presence_evidence":string,
 "footage":{"third_party":int,"stills":int,"stock":int,"ai_generated":int,"graphics":int,"original":int} (percent of runtime, summing to about 100; third_party = other people's broadcast, interview, podcast, film, game or creator footage; graphics = text cards and motion graphics made for this video; original = footage or screen recordings made by the channel),
 "third_party_sources":[names of the outlets or shows whose footage appears],
 "commentary":"none"|"light"|"substantial" (how much of the narration is the channel's own analysis, argument, sourcing or opinion rather than describing or re-telling the footage),
 "commentary_evidence":[two short verbatim quotes that show it, or empty],
 "cold_open_seconds":int (seconds from the start until the video first states its subject, shows a title card, or begins its first section),
 "section_count":int (number of distinct sections or beats),
 "sources_cited":int (distinct sources named in narration or shown on screen),
 "thesis":string (the video's central claim in one sentence, or "none" if it only retells events),
 "thesis_specific":boolean (true only if that claim would become false or meaningless with the names and dates swapped for another subject),
 "coupling":"argument"|"mixed"|"wallpaper" (argument = the visuals show the specific thing the narration is analysing; wallpaper = generic footage under narration),
 "ai_persona":boolean (an AI-generated persona that presents itself as a human expert or host),
 "sensitive_topic":boolean (health, legal, finance or politics advice),
 "narrative_arc":"clear"|"partial"|"none" (does the video build one coherent storyline or argument from start to end, or is it unrelated clips stitched together),
 "shock_reliance":"none"|"some"|"heavy" (disturbing, shocking or distressing material used as the main draw rather than in service of a story),
 "emotional_manipulation":"none"|"some"|"heavy" (formulaic outrage, pity or distress bait; exaggerated suffering staged to hold attention),
 "manipulation_evidence":string (what specifically, with a timestamp, or "none"),
 "title_delivered":"yes"|"partly"|"no" (does the video actually deliver what the title given above promises),
 "title_evidence":string (max 25 words),
 "deceptive_imagery":boolean (realistic visuals or narration presenting something false as real, e.g. a fake death or disaster),
 "intro":string (what happens in the first 15 seconds),
 "outro":string (what happens in the last 20 seconds),
 "graphics_package":string (recurring look of titles, lower thirds, cards),
 "repeated_lines":[verbatim self-introduction or promotional lines, max 25 words each],
 "pitch_seconds":int (seconds spent promoting a community, course, product or channel),
 "ai_statements":string (anything said or shown about AI being used to make this video, or "none"),
 "profanity":boolean}
If you could not access frames or audio, set access accordingly and use "unknown" or empty values. Never guess.`;

export const THUMBS_PROMPT = 'These are thumbnails from one YouTube channel, each preceded by its ID. Report FACTS ONLY as one JSON object: ' +
  '{"thumbs":[{"id":string,"type":"face"|"chart"|"action"|"text"|"collage"|"other","text":string (words on the thumbnail)}],' +
  '"distinct_types":int,"same_layout":boolean (true if most share one layout: same placement of face, text and colours),"notes":string (max 30 words)}';

const SLIM = ['id', 'title', 'subject', 'thesis', 'central_points', 'intro', 'outro', 'graphics_package', 'repeated_lines', 'voice', 'on_camera', 'profanity', 'ai_statements'];

/** Call A parts for one video {id, title}. */
export function factsParts(video) {
  return [{ file_data: { file_uri: 'https://www.youtube.com/watch?v=' + video.id } }, { text: 'Video title: ' + video.title + '\n\n' + FACTS_PROMPT }];
}

/** Call B prompt text. about = channel About text (undefined if not read), facts = all fact sheets, videos = merged list. */
export function CHANNEL_PROMPT({ about, facts, videos }) {
  const good = prepFacts(facts).filter((f) => WATCHED.includes(f.access));
  const slim = good.map((f) => Object.fromEntries(SLIM.map((k) => [k, f[k] === undefined ? null : f[k]])));
  const meta = sortDesc(normVideos(videos), (v) => v.publishedAt).map((v) => ({ id: v.id, title: v.title, published: v.publishedAt, views: v.views }));
  return "These are facts extracted from videos of one YouTube channel, plus the channel's video list. Report FACTS ONLY, no judgement of acceptability. " +
    "Voice: terse, factual, counts first; refer to videos by their id exactly as given; never write 'you' or 'we'.\n" +
    'Reply with one JSON object:\n' +
    '{"overlaps":[{"ids":[two ids],"shared":string (the same central content, walkthrough or example in both; format elements like intro, outro, graphics do NOT count),"share_percent":int (rough share of the shorter video)}],' +
    '"template":{"same_structure":boolean,"same_graphics":boolean,"same_voice":boolean,"notes":string},' +
    '"transplantable":[ids of videos whose thesis would fit another video in this list unchanged],' +
    '"about_kind":"thesis"|"topic"|"empty" (the channel\'s About text: thesis = states a method or argument that makes each video different; topic = only names a subject; empty = blank or links only),' +
    '"about_reason":string (max 20 words),' +
    '"summary":string (2 to 4 sentences describing the channel),' +
    '"qa":[7 objects {"q","a"} answering in order: ' + pyDumps(QS) + ' ; where the answer needs internal platform data, say it is not available in this session and give the public figures available]}\n\n' +
    'CHANNEL ABOUT TEXT: ' + pyDumps(cut(about == null ? '' : str(about), 1500)) + '\n\n' +
    'VIDEO FACTS: ' + pyDumps(slim, false) + '\n\nVIDEO LIST: ' + pyDumps(meta, false);
}
export const channelParts = (input) => [{ text: CHANNEL_PROMPT(input) }];

/** Call C parts. images = [{id, data: base64 jpeg}] (already fetched, failures left out). */
export function thumbsParts(images) {
  const parts = [];
  for (const im of images) parts.push({ text: 'ID: ' + im.id }, { inline_data: { mime_type: 'image/jpeg', data: im.data } });
  parts.push({ text: THUMBS_PROMPT });
  return parts;
}

/* ---------- Python-faithful helpers ---------- */
/** Python round(x, d): half-to-even on the exact binary value (round(12.5) = 12, round(0.125, 2) = 0.12). */
export function pyRound(x, d = 0) {
  if (typeof x !== 'number' || !Number.isFinite(x)) return x;
  const a = Math.abs(x);
  const s = a.toFixed(100); // exact decimal expansion for sane magnitudes
  const [ip, fp] = s.split('.');
  let r;
  if (/^50*$/.test(fp.slice(d))) { // exact tie -> even
    const kept = ip + fp.slice(0, d);
    r = Number(d ? ip + '.' + fp.slice(0, d) : ip) + (Number(kept[kept.length - 1]) % 2 ? 10 ** -d : 0);
    r = Number(r.toFixed(d));
  } else r = Number(a.toFixed(d));
  return x < 0 && r !== 0 ? -r : r;
}
const pyFixed = (x, d) => pyRound(x, d).toFixed(d); // Python f"{x:.2f}"
const pct = (x) => `${pyRound(100 * x)}%`;
const pyFloat = (x) => (Number.isInteger(x) ? x.toFixed(1) : String(x)); // Python str() of a float: 0.0, not 0

/** Python json.dumps (", " / ": " separators; ascii = ensure_ascii). */
export function pyDumps(v, ascii = true) {
  const enc = (x) => {
    if (x === null || x === undefined) return 'null';
    if (typeof x === 'string') {
      const s = JSON.stringify(x);
      return ascii ? s.replace(/[\u007f-￿]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')) : s;
    }
    if (typeof x === 'number') return Number.isFinite(x) ? String(x) : x > 0 ? 'Infinity' : x < 0 ? '-Infinity' : 'NaN';
    if (typeof x === 'boolean') return String(x);
    if (Array.isArray(x)) return '[' + x.map(enc).join(', ') + ']';
    return '{' + Object.entries(x).filter(([, y]) => y !== undefined).map(([k, y]) => enc(k) + ': ' + enc(y)).join(', ') + '}';
  };
  return enc(v);
}

const isObj = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);
const truthy = (x) => !!x && !(Array.isArray(x) && !x.length) && !(isObj(x) && !Object.keys(x).length);
const cut = (s, n) => Array.from(s).slice(0, n).join(''); // Python slices code points
const say = (x) => (x === true ? 'yes' : x === false ? 'no' : x == null ? 'unknown' : String(x)); // a value shown in text
const str = (x) => (x == null ? '' : say(x)); // free text; missing -> ''
const count = (arr, fn) => arr.reduce((n, x) => n + (fn(x) ? 1 : 0), 0);
const sum = (arr) => arr.reduce((a, b) => a + b, 0);
const sortDesc = (arr, key) => arr.map((v, i) => [v, i]).sort((a, b) => {
  const ka = key(a[0]), kb = key(b[0]);
  return ka < kb ? 1 : ka > kb ? -1 : a[1] - b[1];
}).map((x) => x[0]); // Python sorted(..., reverse=True): stable
const cmpStr = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
/** Python int(x or 0) on a footage share; anything non-numeric counts as missing (0). */
function intOf(x) {
  if (x === true) return 1;
  if (typeof x === 'number') return Number.isFinite(x) ? Math.trunc(x) : 0;
  if (typeof x === 'string' && /^\s*[-+]?\d+\s*$/.test(x)) return parseInt(x, 10);
  return 0;
}
const clampPct = (x) => Math.max(0, Math.min(100, intOf(x))) / 100;
const foot = (f) => (isObj(f.footage) ? f.footage : {});
/** "40", "40%", 40.0 -> 40; anything unreadable -> 0 */
const whole = (x) => { const m = String(x == null ? '' : x).match(/\d+/); return m ? parseInt(m[0], 10) : 0; };
/** Valid ISO date in the first 10 chars -> {s, d (days since epoch)} or null. */
function day(s) {
  const m = /^(\d{4})-(\d\d)-(\d\d)$/.exec(String(s ?? '').slice(0, 10));
  if (!m || +m[1] < 1) return null;
  const t = new Date(0);
  t.setUTCFullYear(+m[1], +m[2] - 1, +m[3]);
  if (t.getUTCFullYear() !== +m[1] || t.getUTCMonth() !== +m[2] - 1 || t.getUTCDate() !== +m[3]) return null;
  return { s: m[0], d: Math.round(t.getTime() / 86400e3) };
}

/** Feed entries -> the shape the rubric reads. publishedFull keeps the time (for the rigid-clock check). */
function normVideos(videos) {
  return (videos || []).filter((v) => isObj(v) && v.id && v.title).map((v) => {
    const full = String(v.publishedFull || v.publishedAt || '');
    return { id: String(v.id), title: String(v.title).trim(), publishedAt: String(v.publishedAt || full).slice(0, 10), publishedFull: full,
      description: cut(String(v.description || ''), 600), views: Number.isFinite(+v.views) ? Math.trunc(+v.views) : 0 };
  });
}

/** Merge the popular and recent feeds like the Python: popular order first, recent overwrites, new recent appended. */
export function mergeFeeds(popular, recent) {
  const m = new Map();
  for (const v of [...(popular || []), ...(recent || [])]) m.set(v.id, v);
  return [...m.values()];
}

/** Sample to watch: ceil(n/2) most viewed, then the newest not already chosen (spec 1.6). */
export function pick(videos, n) {
  const chosen = [], seen = new Set();
  const add = (v) => { if (!seen.has(v.id) && chosen.length < n) { seen.add(v.id); chosen.push(v); } };
  const byViews = videos.map((v, i) => [v, i]).sort((a, b) => (b[0].views - a[0].views) || (a[1] - b[1])).map((x) => x[0]);
  const newest = sortDesc(videos, (v) => v.publishedAt);
  for (let i = 0; i < n; i++) if (i < byViews.length && i < Math.floor((n + 1) / 2)) add(byViews[i]);
  for (const v of newest) add(v);
  for (const v of byViews) add(v);
  return chosen;
}

/** Copies of the fact sheets; a synthetic narrator over clips of real people speaking is still a synthetic narrator. */
export function prepFacts(facts) {
  return (facts || []).filter(isObj).map((f0) => {
    const f = { ...f0 };
    if (WATCHED.includes(f.access) && f.voice === 'mixed') {
      const ev = String(f.voice_evidence ?? '').toLowerCase();
      if (/synthetic|text-to-speech|artificial|ai voice|tts/.test(ev) && /clip|interview|archiv|press|broadcast|soundbite|sound bite/.test(ev)) f.voice = 'synthetic';
    }
    return f;
  });
}

/** Fixed rubric over the watched fact sheets (spec 5.1). null when none was watched. */
export function score(facts) {
  const ok = prepFacts(facts).filter((f) => WATCHED.includes(f.access));
  if (!ok.length) return null;
  const per = ok.map((f) => {
    const tp = clampPct(foot(f).third_party);
    let av = typeof f.commentary === 'string' && Object.hasOwn(ADDED_VALUE, f.commentary) ? ADDED_VALUE[f.commentary] : 0.0;
    if (truthy(f.on_camera) || f.voice === 'human') av = Math.min(1.0, av + PRESENCE_BONUS);
    return { id: f.id, third_party: tp, added_value: av, reuse: pyRound(tp * (1 - av), 3) };
  });
  const n = ok.length;
  return { per_video: per, reused: pyRound(sum(per.map((p) => p.reuse)) / n, 3), mean_third_party: pyRound(sum(per.map((p) => p.third_party)) / n, 3),
    synthetic: pyRound(count(ok, (f) => f.voice === 'synthetic') / n, 2), faceless: pyRound(count(ok, (f) => !truthy(f.on_camera)) / n, 2), n };
}

export function tierFor(s, repetition) {
  if (s.reused >= 0.70 || repetition >= 0.60) return 3;
  if (s.reused >= 0.45 || repetition >= 0.30) return 2;
  const automatedLook = s.synthetic >= 0.8 && s.faceless >= 0.8 && s.mean_third_party >= 0.60;
  if (s.reused >= 0.20 || repetition >= 0.10 || automatedLook) return 1;
  return 0;
}

/** Coefficient of variation. Below 0.20 the episodes are 'flat' on this measure (our threshold). */
export function flatness(values) {
  const vals = values.map((v) => (v === true ? 1 : v)).filter((v) => typeof v === 'number' && v > 0);
  if (vals.length < 3) return null;
  const mean = sum(vals) / vals.length;
  return pyRound((sum(vals.map((v) => (v - mean) ** 2)) / vals.length) ** 0.5 / mean, 2);
}

const STOP = new Set(['the', 'and', 'for', 'with', 'this', 'that', 'from', 'your', 'you', 'how', 'what', 'why', 'are', 'was', 'has', 'just', 'his', 'her', 'its', 'not']);
const NEED_WATCH = 'Not checked. Needs the videos watched: a script or a listing does not show what is on screen or whose voice it is.';
const ADD_KEY = 'Run the review again with a Gemini key so the videos are watched.';
const footPct = (x) => (typeof x === 'number' || (typeof x === 'string' && /^\s*[-+]?\d+\s*$/.test(x)) ? Math.max(0, Math.min(100, intOf(x))) : null);

/**
 * Watch-mode review -> { score (score.json), evidence (evidence.json + compact `facts` for the UI table) }.
 * channel = {id, title, handle?, description? (undefined = About not read), subscribers?, views?, videoCount?, created?, ...}
 * videos  = merged feed list (mergeFeeds); recent = the channel feed (<= 15, for upload pacing; default = newest 15 of videos)
 * facts   = fact sheets in sample order (failures {_error, id, title}); chan = Call B JSON or null; thumbs = Call C JSON or null.
 */
export function buildReview({ channel, videos, recent, popularCount, facts, chan, thumbs, reader, depth = 'watched', now = new Date() }) {
  if (depth !== 'watched') throw new Error('Only watch mode is supported.');
  const ch = isObj(channel) ? channel : {};
  const cid = String(ch.id || '');
  const title = ch.title == null ? '' : String(ch.title);
  const extra = Object.fromEntries(Object.entries(ch).filter(([k, v]) => k !== 'id' && k !== 'title' && v !== undefined));
  videos = normVideos(videos);
  if (!videos.length) throw new Error('No public videos found in the channel\'s feeds.');
  recent = recent ? normVideos(recent) : sortDesc(videos.filter((v) => day(v.publishedAt)), (v) => v.publishedAt).slice(0, 15);
  facts = prepFacts(facts);
  chan = isObj(chan) && !('_error' in chan) ? chan : {};
  const th = isObj(thumbs) && !('_error' in thumbs) ? thumbs : {};
  reader = String(reader || 'gemini');
  const s = score(facts);
  if (!s) throw new Error('Gemini could not access any of the sampled videos.');
  const good = facts.filter((f) => WATCHED.includes(f.access));
  const goodIds = good.map((f) => f.id);
  const watched = true, did = 'watched';
  const ng = good.length || 1;
  const aboutKnown = typeof extra.description === 'string';

  const overlaps = [];
  for (const o of good.length && Array.isArray(chan.overlaps) ? chan.overlaps : []) {
    if (isObj(o) && Array.isArray(o.ids) && whole(o.share_percent) >= 30) overlaps.push({ ids: o.ids.map((i) => String(i)), shared: str(o.shared), share_percent: whole(o.share_percent) });
  }
  const inOverlap = new Set(overlaps.flatMap((o) => o.ids));
  const repetition = new Set(goodIds.filter((i) => inOverlap.has(i))).size / ng;
  let t = tierFor(s, repetition);
  let label = t < 2 ? 'No policy label' : (s.reused >= repetition ? 'Reused content' : 'Inauthentic content: repetitive or mass-produced');
  const syntheticCh = s.synthetic >= 0.5 && s.faceless >= 0.5;

  // upload rhythm (S-CTS: upload pacing; SAFE: synchronized timestamps, burst publishing)
  const dates = recent.map((v) => day(v.publishedAt)).filter(Boolean).sort((a, b) => a.d - b.d);
  const gaps = dates.slice(1).map((b, i) => b.d - dates[i].d);
  const perDay = new Map();
  for (const x of dates) perDay.set(x.d, (perDay.get(x.d) || 0) + 1);
  const burst = perDay.size ? Math.max(...perDay.values()) : 0;
  const mins = [];
  for (const v of recent) {
    const m = /^\d{4}-\d\d-\d\dT(\d\d):(\d\d)/.exec(v.publishedFull || '');
    if (m) mins.push(parseInt(m[1], 10) * 60 + parseInt(m[2], 10));
  }
  let rigid = false;
  if (mins.length >= 6) {
    const meanM = sum(mins) / mins.length;
    rigid = (sum(mins.map((x) => (x - meanM) ** 2)) / mins.length) ** 0.5 <= 15;
  }
  // title wording: share of titles that have a near-twin
  const tok = videos.map((v) => new Set((v.title.toLowerCase().match(/[a-z0-9$]{3,}/g) || []).filter((w) => !STOP.has(w))));
  const twin = new Set();
  for (let i = 0; i < tok.length; i++) {
    for (let j = i + 1; j < tok.length; j++) {
      const union = new Set([...tok[i], ...tok[j]]);
      const both = [...tok[i]].filter((w) => tok[j].has(w)).length;
      if (union.size && both / union.size >= 0.5) { twin.add(i); twin.add(j); }
    }
  }
  const templShare = twin.size / videos.length;
  const twinTitles = [...twin].sort((a, b) => a - b).map((i) => videos[i].title).slice(0, 4);
  const by = new Map(good.map((f) => [f.id, f]));
  const perLines = s.per_video.map((p) => `${p.id}: ${pct(p.third_party)} third-party footage, commentary ${say(by.get(p.id).commentary)}, voice ${say(by.get(p.id).voice)}`);
  const sources = [...new Set(good.flatMap((f) => (Array.isArray(f.third_party_sources) ? f.third_party_sources : []).filter((x) => typeof x === 'string')))].sort(cmpStr).slice(0, 12);
  const tmpl = isObj(chan.template) ? chan.template : {};

  const pacing = { name: 'Upload pacing', tag: 'Design', status: burst >= 3 ? 'attention' : 'clear',
    reason: gaps.length ? `${dates.length} recent uploads, ${dates[0].s} to ${dates[dates.length - 1].s}. Mean gap ${pyFixed(sum(gaps) / gaps.length, 1)} days. Most uploads in one day: ${burst}.` : 'Too few dated uploads to measure.',
    evidence: [], videoIds: [],
    action: burst < 3 ? 'No action needed.' : 'Several uploads on the same day reads as automated publishing. Spread them out.',
    source: "Upload pace is a feature in Google's S-CTS paper (non-human, high-frequency publishing)." };
  const shared = { name: 'Shared central content between videos', tag: 'Inferred', label: 'Inauthentic content: repetitive or mass-produced',
    status: overlaps.length ? 'attention' : 'clear',
    reason: overlaps.length ? `${overlaps.length} pairs share 30% or more of their central content.` : `No pair among the ${good.length} videos ${did} shares central content.`,
    evidence: overlaps.map((o) => `${o.ids.join(' / ')}: ${o.shared} (about ${o.share_percent}%)`).slice(0, 8),
    videoIds: [...inOverlap].filter((i) => by.has(i)).sort(cmpStr).slice(0, 8),
    action: overlaps.length ? 'Where two videos cover the same thing, retitle one around what is new in it and cut the repeated part to a short recap.' : 'Nothing to change. Each video has its own subject.',
    source: 'Policy separates a recurring format with different substance from the same substance re-published.' };
  const checks = [
    { name: 'Third-party footage and added commentary', tag: 'Inferred', label: 'Reused content',
      status: s.mean_third_party >= 0.5 ? 'attention' : 'clear',
      reason: `Mean third-party footage ${pct(s.mean_third_party)} across ${s.n} videos watched. Reuse score ${pyFixed(s.reused, 2)} after commentary and presence are counted.`,
      evidence: [...perLines, ...(sources.length ? [`Sources seen: ${sources.join(', ')}`] : [])],
      videoIds: s.per_video.map((p) => p.id),
      action: "Most of the screen time is other people's footage. The commentary is what makes it yours, so make it unmistakable: open each video with your own take, put your sourcing on screen, and add original material (your own graphics, data, voice or face) to raise the share that is not someone else's footage.",
      source: "Policy: other people's material needs added commentary or value. Weights are this simulation's own." },
    { name: 'Narration voice and on-camera presence', tag: 'Inferred',
      status: s.synthetic >= 0.5 ? 'manual' : 'clear',
      label: s.synthetic >= 0.5 ? 'Altered or synthetic content disclosure' : 'Recurring format (permitted)',
      reason: `Synthetic narration in ${pct(s.synthetic)} of videos watched. No presenter on camera in ${pct(s.faceless)}. Disclosure setting not visible.`,
      evidence: good.map((f) => `${f.id}: ${say(f.voice)} — ${cut(str(f.voice_evidence), 200)}`).slice(0, 6),
      videoIds: good.filter((f) => f.voice === 'synthetic').map((f) => f.id).slice(0, 8),
      action: 'An AI voice is allowed. Check the altered or synthetic content setting in YouTube Studio for these uploads, and consider a human voice or on-camera segments: this rubric counts either as added value.',
      source: "YouTube's disclosure rules; the S-CTS paper lists synthetic text-to-speech narration as a screened category." },
    shared,
    { name: 'Format and graphics package', tag: 'Inferred', label: 'Recurring format (permitted)', status: 'clear',
      reason: `Same structure: ${say(tmpl.same_structure)}. Same graphics package: ${say(tmpl.same_graphics)}. Same voice: ${say(tmpl.same_voice)}. ${cut(str(tmpl.notes), 300)}`,
      evidence: [], videoIds: [],
      action: "A consistent format is fine as long as each video's substance differs.",
      source: 'Policy permits a recurring format where the substance differs.' },
    pacing,
    { name: 'Videos not watched', tag: 'Inferred', status: 'skipped',
      reason: `${videos.length - good.length} of ${videos.length} listed videos not watched. Only the channel's recent and most-viewed lists were available.`,
      evidence: facts.filter((f) => !WATCHED.includes(f.access)).map((f) => `${f.id}: ${truthy(f._error) ? str(f._error) : say(f.access)}`).slice(0, 5), videoIds: [],
      action: 'Run again with a larger --videos value to cover more of the channel.', source: "A real review samples the channel's main videos." },
  ];
  for (const c of checks) c.sourceIds = c.status === 'attention' || c.status === 'clear' ? ['reader'] : [];

  // ---- the five labels a reviewer picks from, each scored from the facts
  const cols = { opening: good.map((f) => f.cold_open_seconds), sections: good.map((f) => f.section_count),
    runtime: good.map((f) => f.duration_seconds), sources: good.map((f) => f.sources_cited) };
  const flat = Object.fromEntries(Object.entries(cols).map(([k, v]) => [k, flatness(v)]));
  const flatCols = Object.keys(flat).filter((k) => flat[k] !== null && flat[k] < 0.20);
  const transplant = new Set((Array.isArray(chan.transplantable) ? chan.transplantable : []).filter((i) => typeof i === 'string' && by.has(i)));
  const thesisStr = (f) => ('thesis' in f ? (f.thesis === null ? 'none' : String(f.thesis)) : 'none'); // watch: missing thesis counts as generic
  const genericIds = good.filter((f) => f.thesis_specific === false || thesisStr(f).toLowerCase() === 'none' || transplant.has(f.id)).map((f) => f.id);
  const genericShare = genericIds.length / ng;
  const wallpaper = good.filter((f) => f.coupling === 'wallpaper').map((f) => f.id);
  const sameThumbs = truthy(th.same_layout) || th.distinct_types === 1 || th.distinct_types === true;
  const meanAi = sum(good.map((f) => Math.max(0, Math.min(100, intOf(foot(f).ai_generated))))) / ng / 100;
  const aiMade = watched && meanAi >= 0.70 && s.synthetic >= 0.80 && s.faceless >= 0.80;
  const listingSignals = sameThumbs || templShare >= 0.30 || burst >= 3 || rigid;
  let repStatus;
  if (good.length && (repetition >= 0.30 || (flatCols.length >= 3 && genericShare >= 0.5))) repStatus = 'flag';
  else if ((good.length && (repetition >= 0.10 || flatCols.length >= 2 || genericShare >= 0.30)) || aiMade || listingSignals) repStatus = 'watch';
  else repStatus = good.length ? 'clear' : 'nodata';
  const reuseStatus = s.reused >= 0.45 ? 'flag' : (s.reused >= 0.20 || s.mean_third_party >= 0.60) ? 'watch' : 'clear';
  const persona = good.filter((f) => truthy(f.ai_persona) && truthy(f.sensitive_topic)).map((f) => f.id);
  // "Unsatisfying or off-putting", measured against the definition on YouTube's policy page
  const ids = (fn) => good.filter(fn).map((f) => f.id);
  const noArc = ids((f) => f.narrative_arc === 'none');
  const shock = ids((f) => f.shock_reliance === 'heavy');
  const manip = ids((f) => f.emotional_manipulation === 'heavy');
  const decept = ids((f) => f.deceptive_imagery === true);
  const undelivered = ids((f) => f.title_delivered === 'no');
  const soft = ids((f) => f.shock_reliance === 'some' || f.emotional_manipulation === 'some' || f.narrative_arc === 'partial' || f.title_delivered === 'partly');
  const offSet = new Set([...noArc, ...shock, ...manip, ...decept, ...undelivered]);
  const offIds = [...offSet].sort((a, b) => goodIds.indexOf(a) - goodIds.indexOf(b));
  const offShare = offIds.length / ng;
  const offStatus = !good.length ? 'nodata' : (offShare >= 0.5 || decept.length >= 2) ? 'flag'
    : (offShare >= 0.2 || decept.length || soft.length / ng >= 0.5) ? 'watch' : 'clear';

  const repParts = [];
  if (good.length) repParts.push(`${flatCols.length} of 4 structure measures flat across episodes. ${genericIds.length} of ${good.length} episodes carry a thesis that would fit another episode. ${overlaps.length} pairs share central content.`);
  else repParts.push('No scripts read and no video watched: structure, thesis and shared content between episodes were not checked.');
  repParts.push(truthy(th) ? `Thumbnails share one layout: ${sameThumbs ? 'yes' : 'no'}.` : 'Thumbnails not viewed.');
  repParts.push(`AI-generated visuals ${pct(meanAi)} of runtime on average` + (aiMade ? ', with AI narration and nobody on camera.' : '.'));
  repParts.push(`Titles with a near-twin: ${pct(templShare)}. Upload timing: ${rigid ? 'same clock time every upload' : 'varied'}; most uploads in one day: ${burst}.`);
  const nSubst = count(good, (f) => f.commentary === 'substantial');
  const violations = [
    { label: 'Generic or repetitive', status: repStatus,
      finding: repParts.join(' '),
      evidence: [
        ...(good.length ? [`Flat measures: ${flatCols.length ? flatCols.join(', ') : 'none'} (variation: ` + Object.entries(flat).filter(([, v]) => v !== null).map(([k, v]) => `${k} ${pyFloat(v)}`).join(', ') + ')'] : []),
        ...(genericIds.length ? [`Thesis not specific to its subject: ${genericIds.join(' ')}`] : []),
        ...(twinTitles.length ? ['Near-twin titles: ' + twinTitles.join(' / ')] : []),
        ...overlaps.map((o) => `${o.ids.join(' / ')}: ${o.shared}`).slice(0, 4),
        ...(truthy(th) ? [`Thumbnails: ${say(th.distinct_types)} types. ${str(th.notes)}`] : []),
      ],
      videoIds: genericIds.slice(0, 6),
      fix: 'Change the structure, not the paint. Give each episode a claim that only works for that subject, and let the claim set the opening length, the number of sections and the runtime. Vary thumbnail type (chart, face, action, text), not just the picture.' },
    { label: 'Reused content', status: reuseStatus,
      finding: `Mean third-party footage ${pct(s.mean_third_party)}. Commentary substantial in ${nSubst} of ${good.length}. Visuals are wallpaper under narration in ${wallpaper.length} of ${good.length}.`,
      evidence: [...perLines.slice(0, 8), ...(sources.length ? [`Sources seen: ${sources.join(', ')}`] : [])],
      videoIds: s.per_video.map((p, i) => [p, i]).sort((a, b) => (b[0].reuse - a[0].reuse) || (a[1] - b[1])).map((x) => x[0].id).slice(0, 6),
      fix: 'Keep proof of where footage came from, and make the picture carry the argument: show the specific chart, document or moment being analysed, not general footage under the voice. Raise the share that is your own (graphics, data, voice, face).' },
    { label: 'Unsatisfying or off-putting', status: offStatus,
      finding: good.length ? `No clear narrative arc in ${noArc.length} of ${good.length}. Shock used as the main draw in ${shock.length}. Emotional-manipulation formula in ${manip.length}. ` +
        `Deceptive imagery in ${decept.length}. ` + `Title not delivered in ${undelivered.length}.` : 'Not checked. Needs scripts read or the videos watched.',
      evidence: good.length ? (good.filter((f) => offSet.has(f.id)).map((f) => `${f.id}: ${cut(str(truthy(f.manipulation_evidence) ? f.manipulation_evidence : truthy(f.title_evidence) ? f.title_evidence : ''), 220)}`).slice(0, 6)) : [], // empty -> "checked" line below
      videoIds: offIds.slice(0, 6),
      fix: offIds.length || !good.length ? 'Build each video around one storyline that pays off what the title promises. Do not lean on shock, staged distress or outrage to hold attention, and never show something false as real.' : `Nothing to change. Every episode ${did} has a storyline and delivers its title.` },
    { label: 'AI persona on a sensitive topic', status: persona.length ? 'flag' : 'clear',
      finding: persona.length ? `${persona.length} episodes present a synthetic host on a sensitive topic.` : `No synthetic on-screen host on a sensitive topic in ${good.length} episodes watched.`,
      evidence: [], videoIds: persona.slice(0, 6), fix: persona.length ? 'Do not front health, election, finance or tragedy topics with a synthetic presenter.' : 'Nothing to change.' },
    { label: 'Related channel', status: 'unseen',
      finding: 'Decided from links between channels: same owner, same network, same tool, same upload rhythm, same internet provider. Not visible from outside.',
      evidence: [], videoIds: [],
      fix: 'Draw your own map: every channel you run, its tools, its network, when it posts. Ask your network in writing for its count of demonetizations in the last 90 days (the cap is under 30). One small channel that is hit can take connected channels with it.' },
  ];
  if (good.length && !violations[2].evidence.length) {
    violations[2].evidence = [`Checked against YouTube's definition: emotionally manipulative formulas, shock for views, no narrative arc, deceptive imagery. ${good.length} of ${good.length} episodes clear.`];
  }
  const statuses = violations.slice(0, 4).map((v) => v.status);
  const worst = statuses.includes('flag') ? 'flag' : statuses.includes('watch') ? 'watch' : 'clear';
  t = Math.max(t, worst === 'flag' ? 2 : worst === 'watch' ? 1 : 0);
  const [tier, action, conf] = TIERS[t];
  label = t < 2 ? 'No policy label' : reuseStatus === 'flag' ? 'Reused content' : repStatus === 'flag' ? 'Generic or repetitive'
    : offStatus === 'flag' ? 'Unsatisfying or off-putting' : persona.length ? 'AI persona on a sensitive topic' : label;
  const unchecked = violations.slice(0, 4).filter((v) => v.status === 'nodata').map((v) => v.label);
  const incomplete = unchecked.length > 0 && t === 0;

  // ---- plain-language note: chance of getting hit
  const like = action === 'Approve' ? pyRound(100 * (1 - conf)) : pyRound(100 * conf);
  const level = incomplete ? 'Incomplete' : LEVELS[t];
  const names = { flag: 'flagged', watch: 'borderline' };
  const raised = violations.filter((v) => names[v.status]).map((v) => `${v.label} is ${names[v.status]}`);
  if (aiMade) raised.push(`visuals and voice are AI-made throughout (${pct(meanAi)} AI imagery, nobody on camera)`);
  else if (s.synthetic >= 0.8 && s.faceless >= 0.8) raised.push('AI narration with nobody on camera');
  if (sameThumbs) raised.push('thumbnails share one layout');
  if (templShare >= 0.30) raised.push(`${pct(templShare)} of titles have a near-twin`);
  if (burst >= 3) raised.push(`${burst} uploads on one day`);
  if (rigid) raised.push('uploads land at the same clock time every time');
  if (aboutKnown && !extra.description.trim()) raised.push('the About text is empty');
  const lowered = [];
  if (good.length && !overlaps.length) lowered.push('no two episodes share their central content');
  if (good.length && genericShare <= 0.2) lowered.push('each episode has a thesis that only fits its own subject');
  if (nSubst / ng >= 0.7) lowered.push('substantial original commentary');
  if (s.faceless <= 0.2) lowered.push('a real presenter on camera');
  if (offStatus === 'clear') lowered.push('clear storylines that deliver their titles');
  const how = `${good.length} videos watched by ${reader}`;
  const hitNote = { level, percent: incomplete ? null : like, raised, lowered,
    unseen: 'Not counted: links to other channels (owner, network, tool, upload rhythm). If a connected channel is hit, this number does not protect you.',
    basis: `From ${how} and a fixed rubric. The rubric's thresholds are this simulation's own; YouTube publishes none, so read this as a risk level, not a measured probability.` };
  const nul = (x) => (x === undefined ? null : x);
  const structure = good.map((f) => ({ id: f.id, opening: nul(f.cold_open_seconds), sections: nul(f.section_count), runtime: nul(f.duration_seconds),
    sources: nul(f.sources_cited), specific: !genericIds.includes(f.id), coupling: nul(f.coupling), thesis: cut(str(f.thesis), 220) }));
  let top = videos[0];
  for (const v of videos) if (v.views > top.views) top = v;
  const newest3 = sortDesc(videos, (v) => v.publishedAt).slice(0, 3).map((v) => v.id);
  const thumbTypes = {};
  for (const x of Array.isArray(th.thumbs) ? th.thumbs : []) if (isObj(x) && typeof x.id === 'string') thumbTypes[x.id] = nul(x.type);
  const exhibit = { about: aboutKnown ? extra.description : 'About text not read in this run.',
    aboutKind: aboutKnown ? (truthy(chan.about_kind) ? chan.about_kind : extra.description.trim() ? 'topic' : 'empty') : 'unread',
    aboutReason: aboutKnown ? cut(str(chan.about_reason), 200) : '', mostViewed: top.id, mostViewedWatched: by.has(top.id),
    newest: newest3, thumbTypes, flat, flatCols };
  const qa = (Array.isArray(chan.qa) ? chan.qa : []).filter((x) => isObj(x) && typeof x.q === 'string' && typeof x.a === 'string' && x.a.trim())
    .slice(0, 7).map((x, i) => ({ ...x, q: QS[i] }));
  const channelOut = { title: title || 'Channel', id: cid, visibility: 'Public', ...extra };
  const source = { id: 'reader', title: `Video analysis by ${reader}`, observed: `Frames and audio of ${good.length} videos.`, url: `https://www.youtube.com/channel/${cid}` };
  const actionReason = ['Third-party material is limited or carries substantial original commentary, and videos do not repeat each other.',
    'No single finding supports a label, but the combination (synthetic voice, no presenter, majority third-party footage) is the profile a human reviewer is asked to look at.',
    "A substantial share of what was watched is other people's material without enough added value, or the same content repeated.",
    "Most of what was watched is other people's material without added value, or the same content re-published."][t];
  const screening = { label,
    labelReason: `Risk tier ${tier}. Reuse score ${pyFixed(s.reused, 2)} (third-party footage ${pct(s.mean_third_party)}, offset by commentary and presence). Repetition ${pct(repetition)} of watched videos.`,
    action, actionReason, confidence: incomplete ? 0.5 : conf,
    confidenceReason: `Fixed by the rubric for tier ${tier}, from ${good.length} videos watched with frames and audio. Not a measured probability.`,
    classification: syntheticCh ? 'Synthetic' : 'Authentic' };
  const evidence = {
    mode: 'link', channel: channelOut,
    reviewMode: { depth: 'watched', reader, unchecked },
    videos: videos.map((v) => ({ id: v.id, title: v.title, url: 'https://www.youtube.com/watch?v=' + v.id, publishedAt: v.publishedAt, views: v.views,
      thumbnail: `https://i.ytimg.com/vi/${v.id}/mqdefault.jpg`,
      inspected: ['title', 'description', ...(by.has(v.id) ? ['thumbnail', 'transcript'] : [])] })),
    playlists: [{ title: 'Uploads', url: `https://www.youtube.com/playlist?list=UU${cid.slice(2)}`, note: 'system playlist' },
      { title: 'Popular videos', url: `https://www.youtube.com/playlist?list=UULP${cid.slice(2)}`, note: 'system playlist, all-time most viewed',
        ...(Number.isInteger(popularCount) ? { videoCount: popularCount } : {}) }],
    linkReview: {
      channelUrl: `https://www.youtube.com/channel/${cid}`, reviewedOn: new Date(now).toISOString().slice(0, 10),
      coverage: `${videos.length} videos listed from the channel's recent and most-viewed feeds. ${good.length} watched in full by ${reader} (frames and audio). Risk tier: ${tier}. Rubric numbers are this simulation's own.`,
      sources: [source],
      suggestedLabels: t < 2 ? [] : [{ label, reason: `Risk tier ${tier} under the fixed rubric.` }],
      screening,
      assistant: { summary: cut(truthy(chan.summary) ? str(chan.summary) : `${title}: ${good.length} videos ${did}.`, 900),
        qa: qa.length ? qa : [{ q: QS[0], a: 'Not available in this session.' }], external: [] },
    },
    checks, violations, structure, exhibit, hitNote,
    facts: good.map((f) => ({ id: f.id, voice: nul(f.voice), on_camera: typeof f.on_camera === 'boolean' ? f.on_camera : null,
      footage: { third_party: footPct(foot(f).third_party), ai_generated: footPct(foot(f).ai_generated) }, commentary: nul(f.commentary) })),
    warnings: ["Rubric thresholds are this simulation's own; no source publishes real ones.", "Footage shares are the model's estimates.", 'Watch-time share unavailable.'],
    assessment: null,
  };
  const scoreOut = { level, depth: 'watched', unchecked, tier, action, label, repetition, ...s };
  return { score: scoreOut, evidence };
}
