// Clean product base: the owner-only modules are gone (files, routes, UI wiring), the brand comes from one place,
// and days are UTC days. A regression here means something of the old single-agency tool came back.
import { describe, test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTestEnv, mockDb, call } from './helpers.js';

setTestEnv();
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const { db } = await import('../lib/db.js');
const auth = await import('../lib/auth.js');
const H = await import('../lib/handler.js');
const { BRAND, brandFileSlug } = await import('../lib/brand.js');
const { BACKUP_TABLES, BACKUP_EXCLUDED } = await import('../lib/backup.js');
const { handleRequest, invalidateSettings } = H;
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const exists = (p) => fs.existsSync(path.join(ROOT, p));
// The brand's logo files: sha256 of the owner's originals, copied byte for byte (never redrawn or recoloured).
const LOGO_SHA256 = {
  'dex_app_icon_1024.png': 'f460c2a4c0257eb42dca257af902e8e022a2d80922f80229b0f548767b640570',
  'dex_icon_16.png': '40619e44283872587a5f52625507e06e44607b6106fb3f7090959b59962c0ffb',
  'dex_icon_180.png': '9ea3e4fa90b762d593d4352912e7babb17e9e7d3e161eb53ac46c08fc675892f',
  'dex_icon_192.png': '809fbc3efd2b631c6865c6c1dc5c14ff3f84ee327269d80e9d1498d9f245a280',
  'dex_icon_32.png': 'cdf1a91790f80732819cf771905f45a2852da77e243e2ec2e30fdafc91b5e0fc',
  'dex_icon_512.png': '777f190852c97e72651eda441f0531852837f8d6793aaa54999e4ab3baa47e3c',
  'dex_icon_64.png': '6f3f19aa301c18ada59bcf8c21ce5afe54034176ed1c4dc40aae5552d5817cce',
  'dex_logo_transparent.png': '23e9491c60584130079c005c272973133575019e85ae3f3d7cc69460a980057c',
  // the ring logo for a light theme: the owner asked for the letters in #16100E, the ring and the alpha are the original's
  'dex_logo_transparent_light.png': '5ad4c320a6ee9e6b388847f6fa5576b3d015845d9dfde1e7c4403f964a45d06a',
  'dex_wordmark.svg': 'd5556607b58c866b691b65d36c53945de012deb3d3c24c492073f37794bbe645',
  'dex_wordmark_dark-text.svg': '972373266a9247384292b0a567b2f3eadf75d8e4de462c73fabc3169fcfccc6f',
  'favicon.ico': '09d79342be0edf69ed8df222831c265e9e0de1703a6eaf76d2e1a6d1a896189a'
};

const K_ADMIN = 'dddddddd-0000-4000-8000-0000000000ad';
let tables;
function seed() {
  auth.invalidateKey();
  auth.invalidateSession();
  invalidateSettings();
  tables = mockDb(db, {
    cv_settings: [], cv_teams: [], cv_channels: [], cv_stats: [], cv_alerts: [], cv_sessions: [], cv_activity: [], cv_gmails: [],
    cv_gmail_history: [], cv_gmail_requests: [], cv_channel_secret_history: [],
    cv_keys: [{ id: K_ADMIN, name: 'admin', role: 'admin', team_id: null, key_hash: 'x4', perms: {} }],
  });
}
function admin() {
  const sid = crypto.randomUUID();
  const exp = Math.floor(Date.now() / 1000) + 3600;
  tables.cv_sessions.push({ id: sid, key_id: K_ADMIN, expires_at: new Date(exp * 1000).toISOString(), revoked_at: null });
  return { cookie: `cv_s=${auth.signCookie(sid, exp)}` };
}

describe('removed modules stay removed', () => {
  beforeEach(seed);

  test('their files are gone', () => {
    for (const f of [
      'lib/chat.js', 'lib/sheets.js', 'lib/money.js', 'lib/google.js', 'lib/members.js',
      'public/js/chat.js', 'public/css/chat.css', 'public/js/pages/money.js', 'public/css/pages/money.css', 'public/css/' + ['avan', 'tex'].join('') + '.css',
      'public/manifest.webmanifest', 'test/e2e', 'scripts/create-admin-key.js',
    ]) assert.equal(exists(f), false, f);
    // scripts/: the installer's tools only. first-admin.mjs creates the first workspace through lib/account.js; it is
    // not the removed create-admin-key.js (that one made a raw admin key).
    assert.deepEqual(fs.readdirSync(path.join(ROOT, 'scripts')).sort(), ['backup.mjs', 'first-admin.mjs', 'kb-load.mjs', 'leak-gate.mjs', 'live-isolation.mjs', 'scan-secrets.mjs', 'setup.mjs', 'vercel-env.mjs']);
    assert.ok(!/newRawKey|key_hash|db\.insert\('cv_keys'/.test(read('scripts/first-admin.mjs')), 'first-admin.mjs makes no access key');
  });

  test('their routes answer 404 to a signed-in admin, and 401 without a session', async () => {
    const h = admin();
    const routes = [
      ['GET', '/api/money/summary'], ['POST', '/api/money/tx'], ['GET', '/api/money/ledger'],
      ['POST', '/api/chat/ask'], ['GET', '/api/chat/history'],
      ['GET', '/api/members'], ['POST', '/api/members/x/approve'],
      ['GET', '/api/auth/google/start'], ['GET', '/api/auth/google/callback?code=x&state=y'],
      ['POST', '/api/sheets/pull'], ['GET', '/api/sheets/reader-check'], ['POST', '/api/gmails/from-sheet'],
    ];
    for (const [method, url] of routes) {
      const r = await call(handleRequest, { method, url, body: method === 'GET' ? undefined : {}, headers: h });
      assert.equal(r.status, 404, `${method} ${url}`);
      const anon = await call(handleRequest, { method, url, body: method === 'GET' ? undefined : {} });
      assert.equal(anon.status, 401, `anon ${method} ${url}`);
    }
  });

  test('the Sheets route no longer skips the same-origin check', async () => {
    const r = await call(handleRequest, { method: 'POST', url: '/api/sheets/pull', body: {}, headers: { origin: 'https://evil.example' } });
    assert.equal(r.status, 403);
    assert.equal(r.json.error, 'bad_origin');
  });

  test('the session says nothing about Google; a key session is "key"', async () => {
    const anon = await call(handleRequest, { url: '/api/session' });
    assert.deepEqual(anon.json, { authed: false });
    const s = await call(handleRequest, { url: '/api/session', headers: admin() });
    assert.equal(s.json.authed, true);
    assert.equal(s.json.key.via, 'key');
    assert.ok(!('googleEnabled' in s.json));
  });

  test('a Gmail import ignores a cost: nothing but the Gmails is written', async () => {
    const r = await call(handleRequest, { method: 'POST', url: '/api/gmails/import', headers: admin(), body: { rows: [{ email: 'one@gmail.com', password: 'p' }], cost_total: 500, cost_qty: 1, cost_note: 'x' } });
    assert.equal(r.status, 200);
    assert.equal(r.json.created, 1);
    assert.ok(!('cost_tx_id' in r.json));
    assert.deepEqual(Object.keys(tables).filter((t) => /money|sheet/.test(t)), []);
  });

  test('server code, pages and backup lists do not name the removed modules', () => {
    const libs = fs.readdirSync(path.join(ROOT, 'lib')).filter((f) => f.endsWith('.js'));
    for (const f of libs) {
      const src = read('lib/' + f);
      assert.ok(!/from '\.\/(chat|sheets|money|google|members)\.js'/.test(src), f + ' imports a removed module');
      // (cv_kb_chunks, cv_kb_search and cv_chat_msgs belong to the assistant, lib/assistant.js. The old lib/chat.js
      // and /api/chat/* stay removed.)
      assert.ok(!/cv_(sheet_outbox|money_\w+|members)\b/.test(src), f + ' names a removed table');
      assert.ok(!/SHEET_READER_URL|SHEETS_[A-Z_]+|GOOGLE_CLIENT_(ID|SECRET)|ALLOWED_ORIGINS/.test(src), f + ' reads a removed env var');
    }
    for (const t of [...BACKUP_TABLES, ...BACKUP_EXCLUDED]) assert.ok(!/money|sheet/.test(t), t);
    const html = read('public/index.html');
    assert.ok(!/chat\.(js|css)|money\.js|manifest\.webmanifest/.test(html));
    // the only pictures the page head names are the brand's own favicon and touch icon
    assert.deepEqual([...html.matchAll(/(?:src|href)="(img\/[^"?]+)/g)].map((m) => m[1]).sort(), ['img/dex_icon_180.png', 'img/favicon.ico']);
    for (const m of html.matchAll(/(?:src|href)="((?:js|css|img)\/[^"?]+)/g)) assert.ok(exists('public/' + m[1]), m[1] + ' is linked but missing');
    const app = read('public/js/app.js');
    // The new per-workspace Finances page (lib/finance.js, /api/finance) is a feature of this product; what must
    // not come back is the old owner-only money module: its route, its page file, its member badge, the chat.
    assert.ok(!/'#\/money'|pages\/money|api\/money|refreshMemberBadge|CV\.chat/.test(app));
    assert.ok(!/google/i.test(read('public/js/pages/login.js')));
    const env = read('.env.example');
    assert.ok(!/GOOGLE_|SHEETS?_/.test(env));
    for (const k of ['SUPABASE_URL', 'SUPABASE_KEY', 'DB_APP_SECRET', 'MASTER_KEY', 'KEY_PEPPER', 'SESSION_SECRET', 'CRON_SECRET', 'BRAND_NAME', 'BRAND_SLUG', 'APP_ORIGIN', 'SETUP_TOKEN'])
      assert.ok(env.includes('\n' + k), k + ' missing in .env.example');
    assert.match(env, /NEVER the service_role[^\n]*\r?\nSUPABASE_KEY=\r?\n/);
    assert.ok(!/SIGNUP_MODE|VENDOR_|TRAFFIC_|AI_LOG_/.test(env), 'no variable of a removed feature');
    const vercel = JSON.parse(read('vercel.json'));
    assert.equal(vercel.redirects, undefined);
    assert.equal(vercel.regions, undefined, 'no region is pinned: the installer picks the one next to their database');
    assert.ok(vercel.crons.length && vercel.headers.length && vercel.functions);
    const pkg = JSON.parse(read('package.json'));
    assert.deepEqual([pkg.name, pkg.version, pkg.license], ['dex', '1.0.0', 'SEE LICENSE IN LICENSE']);
    assert.equal(pkg.scripts.gate, 'node scripts/leak-gate.mjs');
    assert.equal(pkg.scripts.scan, 'node scripts/scan-secrets.mjs');
    assert.equal(pkg.scripts.check, 'node scripts/leak-gate.mjs && node scripts/scan-secrets.mjs && node --test test/');
    assert.deepEqual(pkg.dependencies || {}, {});
    assert.deepEqual(pkg.devDependencies || {}, {});
  });
});

describe('brand comes from one place', () => {
  beforeEach(seed);

  test('server: lib/brand.js, the product name as default', () => {
    assert.equal(BRAND.name, process.env.BRAND_NAME || 'Dex');
    assert.equal(BRAND.slug, process.env.BRAND_SLUG || 'dex');
    assert.match(brandFileSlug(), /^[a-z0-9-]+$/);
    assert.match(read('lib/nexlev.js'), /client_name: BRAND\.name/);
  });

  test('browser: public/brand.js holds the name and the logo files; pages read window.BRAND', () => {
    const win = { BRAND: null };
    new Function('window', 'document', read('public/brand.js'))(win, { title: '', querySelector: () => null });
    assert.equal(win.BRAND.name, 'Dex');
    assert.equal(win.BRAND.short, 'DX');
    assert.equal(win.BRAND.tagline, 'Every channel. One vault.');
    assert.equal(win.BRAND.supportEmail, 'support@example.com', 'still a placeholder');
    assert.equal(win.BRAND.legalEntity, 'Your Company Ltd', 'still a placeholder');
    assert.ok(win.BRAND.tagline);
    // the real logo: files of the brand only, every one present, none of the old name, and byte-identical to the
    // owner's originals (sha256 of the files as they were copied: a redrawn or recoloured logo fails here)
    const file = (p) => p.replace(/\?.*$/, '');
    const named = [win.BRAND.logo, win.BRAND.logoImage, win.BRAND.legalLogo, win.BRAND.wordmark.dark, win.BRAND.wordmark.light, win.BRAND.wordmark.plain].map(file);
    assert.deepEqual(named, ['img/dex_icon_192.png', 'img/dex_icon_192.png', 'img/dex_icon_192.png', 'img/dex_logo_transparent.png', 'img/dex_logo_transparent_light.png', 'img/dex_wordmark.svg']);
    for (const f of named) assert.ok(exists('public/' + f), f);
    const imgs = fs.readdirSync(path.join(ROOT, 'public', 'img')).filter((f) => !fs.statSync(path.join(ROOT, 'public', 'img', f)).isDirectory()).sort();
    assert.deepEqual(imgs, Object.keys(LOGO_SHA256).sort(), 'public/img holds the brand logo files and nothing else (no placeholder mark, no file of the old name)');
    // the pages point at them: favicon and the 180px touch icon, on the app page and on every legal page
    for (const f of ['public/index.html', 'public/privacy.html', 'public/terms.html', 'public/security.html', 'public/acceptable-use.html']) {
      assert.match(read(f), /<link rel="icon" href="img\/favicon\.ico\?v=\d+" sizes="any">\s*<link rel="apple-touch-icon" href="img\/dex_icon_180\.png\?v=\d+">/, f);
      if (f !== 'public/index.html') assert.match(read(f), /<img data-brand-logo src="img\/dex_icon_192\.png\?v=\d+" alt="" width="40" height="40">/, f);
    }
    // the full logo keeps its 3:2 ratio in the rail (never stretched) and the app icon is not cut to a circle
    assert.match(read('public/css/app.css'), /\.cv-rail-name \.cv-wm-img \.cv-wm-dark \{ height: 100px; width: 150px; /);
    // the light rail shows the ring logo in the very same box as the dark rail (the menu does not move between themes)
    assert.match(read('public/css/app.css'), /\.cv-rail-name \.cv-wm-img \.cv-wm-light, \.cv-rail-name \.cv-wm-img \.cv-wm-dark \{ height: 100px; width: 150px; max-width: none; margin: -22px 0 -28px -14px; \}/);
    assert.match(read('public/css/app.css'), /img\.cv-mark \{ border-radius: 0; object-fit: contain; \}/);
    for (const [f, sum] of Object.entries(LOGO_SHA256)) assert.equal(crypto.createHash('sha256').update(fs.readFileSync(path.join(ROOT, 'public', 'img', f))).digest('hex'), sum, f + ' is not the original file');
    // white text logo on a dark theme, dark text logo on a light theme; always white on the (dark) sign-in card
    const css = read('public/css/app.css') + read('public/css/theme.css');
    assert.match(css, /\.cv-wm-img \.cv-wm-light \{ display: none; \}/);
    assert.match(css, /:root\[data-theme="light"\] \.cv-wm-img \.cv-wm-dark \{ display: none; \}/);
    assert.match(css, /html \.cv-lg-word \.cv-wm-img \.cv-wm-dark \{ display: block !important; \}/);
    assert.match(read('public/js/ui.js'), /class: 'cv-wm-dark', src: W\.dark/);
    // nothing else repeats the name
    for (const f of ['public/index.html', 'public/privacy.html', 'public/terms.html', 'public/js/api.js', 'public/js/pages/research.js', 'public/js/pages/settings.js', 'public/js/legal.js'])
      assert.ok(!read(f).includes(win.BRAND.name), f + ' hardcodes the brand name');
    for (const f of ['public/privacy.html', 'public/terms.html']) {
      const html = read(f);
      assert.match(html, /<script src="brand\.js"><\/script>\s*<script src="js\/legal\.js"><\/script>/);
      assert.match(html, /data-brand="name"/);
      assert.ok(!/<script>/.test(html), 'no inline script (CSP)');
    }
  });

  test('GET /api/manifest: public, named from the server brand, the brand\'s own icons', async () => {
    const r = await call(handleRequest, { url: '/api/manifest' });
    assert.equal(r.status, 200);
    assert.match(r.headers['Content-Type'], /^application\/manifest\+json/);
    assert.equal(r.json.name, BRAND.name);
    assert.deepEqual(r.json.icons.map((i) => [i.src.replace(/\?.*$/, ''), i.sizes, i.type, i.purpose]), [['/img/dex_icon_192.png', '192x192', 'image/png', 'any'], ['/img/dex_icon_512.png', '512x512', 'image/png', 'any'], ['/img/dex_icon_512.png', '512x512', 'image/png', 'maskable']]);
    for (const i of r.json.icons) assert.ok(exists('public' + i.src.replace(/\?.*$/, '')), i.src);
    // the images are deployed and the page may show them
    assert.ok(!/(^|\n)\s*(public\/?|img\/?|\*\.png|\*\.ico)\s*(\n|$)/.test(read('.vercelignore')), '.vercelignore does not exclude the images');
    const vercel = JSON.parse(read('vercel.json'));
    const csp = JSON.stringify(vercel).match(/img-src ([^;]+);/)[1];
    assert.match(csp, /'self'/, 'the CSP lets the page show its own images');
    assert.equal(r.headers['X-Content-Type-Options'], 'nosniff');
  });

  // The product keeps its original look (owner's decision): fonts and colours are NOT pinned here. What this
  // protects: the theme lives in public/css/theme.css, loaded after every other local stylesheet, and no
  // stylesheet is named after (or names) the brand of the old single-agency tool.
  test('the theme: public/css/theme.css, loaded last; no stylesheet carries the old brand', () => {
    assert.ok(exists('public/css/theme.css'));
    assert.match(read('public/css/theme.css'), /--cv-[a-z0-9-]+\s*:/, 'theme.css sets the design tokens');
    const local = [...read('public/index.html').matchAll(/<link[^>]+rel="stylesheet"[^>]+href="(css\/[^"?]+)/g)].map((m) => m[1]);
    assert.ok(local.includes('css/tokens.css'), 'tokens.css is linked');
    assert.equal(local.at(-1), 'css/theme.css', 'theme.css is the last local stylesheet');
    assert.equal(local.filter((f) => f === 'css/theme.css').length, 1);
    const oldBrands = [['arz', 'kar'], ['vid', 'spark'], ['ari', 'se_'], ['ari', 'se-']].map((p) => p.join('')); // built at run time (leak gate); the product's own name is not an old brand
    const named = new RegExp(oldBrands.join('|'), 'i');
    const css = ['public/css', 'public/css/pages'].flatMap((d) => fs.readdirSync(path.join(ROOT, d)).filter((f) => f.endsWith('.css')).map((f) => d + '/' + f));
    assert.ok(css.length >= 5);
    for (const f of css) {
      assert.ok(!named.test(f), f + ' is named after an old brand');
      assert.ok(!named.test(read(f)), f + ' names an old brand');
      assert.ok(!/\/(chat|money)\.css$/.test(f), f + ' belongs to a removed module');
    }
  });
});

describe('time: UTC days on the server', () => {
  test('one day helper, no fixed offset', () => {
    assert.equal(typeof H.utcDay, 'function');
    assert.equal(H.utcDay(0, Date.parse('2026-06-01T23:59:59Z')), '2026-06-01');
    assert.equal(H.utcDay(0, Date.parse('2026-06-02T00:00:00Z')), '2026-06-02');
    for (const f of ['lib/handler.js', 'lib/monetize.js', 'lib/review-auto.js', 'lib/review.js'])
      assert.ok(!/5 \* 3600e3|OFFSET_MS|timeZone: '(?!UTC')[A-Z]/.test(read(f)), f + ' still shifts the clock');
    assert.ok(!/timeZone: ?['"A-Z]/.test(read('public/js/pages/review.js')), 'the browser uses its own time zone');
  });
});

describe('appOrigin: where an OAuth redirect may point', () => {
  const req = (host, extra = {}) => ({ headers: { host, ...extra } });
  test('APP_ORIGIN wins; without it only a local host is accepted; a Host header is never trusted for a public origin', () => {
    assert.equal(auth.appOrigin(req('evil.example'), { APP_ORIGIN: 'https://app.example.com/' }), 'https://app.example.com');
    assert.equal(auth.appOrigin(req('localhost:5180'), {}), 'http://localhost:5180');
    assert.equal(auth.appOrigin(req('127.0.0.1:5180'), {}), 'http://127.0.0.1:5180');
    assert.equal(auth.appOrigin(req('evil.example'), {}), null);
    assert.equal(auth.appOrigin(req('localhost.evil.example'), {}), null);
    assert.equal(auth.appOrigin(req('localhost:5180', { 'x-forwarded-host': 'evil.example' }), {}), 'http://localhost:5180');
    assert.equal(auth.appOrigin(req('app.example.com'), { APP_ORIGIN: 'javascript:alert(1)' }), null);
    assert.equal(auth.appOrigin(req('app.example.com'), { APP_ORIGIN: 'http://app.example.com' }), null, 'plain http only for local hosts');
    assert.equal(auth.appOrigin(req('x'), { APP_ORIGIN: 'https://app.example.com/path' }), null);
  });
});
