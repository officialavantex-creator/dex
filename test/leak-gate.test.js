// The leak gate (scripts/leak-gate.mjs) must pass on this repo, and must really catch what it claims to catch.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const GATE = path.join(ROOT, 'scripts', 'leak-gate.mjs');
const run = (dir) => spawnSync(process.execPath, dir ? [GATE, dir] : [GATE], { cwd: ROOT, encoding: 'utf8' });
const d = (b64) => Buffer.from(b64, 'base64').toString('utf8'); // planted words are built at run time, never written here
const CODE = d('UEtS'); // the currency code the gate watches
const PRODUCT = 'Dex'; // the product's own name: allowed
const OLD_PRODUCT = d('QXZhbnRlWA=='); // the name it had before: forbidden again
const SYM = d('UnM='); // and its usual symbol

describe('leak gate', () => {
  test('the repo is clean (exit 0)', () => {
    const r = run();
    assert.equal(r.status, 0, r.stderr || r.stdout);
    assert.match(r.stdout, /leak-gate: clean/);
  });

  // The demo's sample files live in public/mock-data/ because .gitignore ignores every folder named `data`.
  // They must be committed (the demo needs them) and the gate must read them like any other file.
  test('public/mock-data is tracked by git (not ignored) and scanned by the gate', () => {
    const files = fs.readdirSync(path.join(ROOT, 'public', 'mock-data')).filter((f) => f.endsWith('.json'));
    assert.ok(files.length >= 1, 'public/mock-data holds the sample files');
    const ignore = fs.readFileSync(path.join(ROOT, '.gitignore'), 'utf8').split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
    assert.ok(ignore.includes('data/'), 'local run data stays ignored');
    assert.ok(ignore.includes('!public/mock-data/'), '.gitignore keeps public/mock-data');
    assert.ok(!ignore.some((l) => !l.startsWith('!') && /mock-data|^public\/?$|^\*\.json$/.test(l)), 'no rule ignores it');
    const git = spawnSync('git', ['check-ignore', '-q', ...files.map((f) => `public/mock-data/${f}`)], { cwd: ROOT, encoding: 'utf8' });
    if (!git.error && git.status !== 128) assert.equal(git.status, 1, 'git check-ignore: a sample file is ignored'); // 1 = none is ignored
    // a leak planted in <dir>/public/mock-data/ is reported with file and line
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-mock-'));
    try {
      const sub = path.join(dir, 'public', 'mock-data');
      fs.mkdirSync(sub, { recursive: true });
      fs.writeFileSync(path.join(sub, 'sample.json'), `{\n  "by": "${d('dXNhbWE=')}"\n}\n`);
      const r = run(dir);
      assert.equal(r.status, 1, r.stdout);
      assert.match(r.stderr, /public\/mock-data\/sample\.json:2 /);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    const src = fs.readFileSync(GATE, 'utf8');
    assert.match(src, /SKIP_DIRS = new Set\(\['\.git', 'node_modules'\]\)/, 'the gate skips .git and node_modules only');
  });

  test('the gate file itself holds no forbidden word in clear text', () => {
    const src = fs.readFileSync(GATE, 'utf8');
    const list = [...src.matchAll(/\['[a-z0-9-]+', '([A-Za-z0-9+/=]+)'\]/g)].map((m) => d(m[1]));
    assert.ok(list.length >= 25, 'encoded list found: ' + list.length);
    // the product's own name is not on the list; its previous name and that name's logo files are; every private item still is
    assert.ok(!list.some((p) => new RegExp(p, 'i').test(PRODUCT)), 'the gate forbids the product name');
    assert.ok(!list.some((p) => new RegExp(p, 'i').test(`img/${PRODUCT.toLowerCase()}_wordmark_dark-text.svg`)), 'the gate forbids the product\'s logo files');
    assert.ok(list.some((p) => new RegExp(p, 'i').test(OLD_PRODUCT)), 'the previous product name is no longer forbidden');
    assert.ok(list.some((p) => new RegExp(p, 'i').test(`img/${OLD_PRODUCT.toLowerCase()}_mark_192.png`)), 'the previous logo file names are no longer forbidden');
    assert.ok(!src.toLowerCase().includes(OLD_PRODUCT.toLowerCase()), 'the previous name is readable in the gate');
    for (const b64 of ['QXJpc2U=', 'YXJpc2UtdmF1bHQ=', 'dmlkc3Bhcms=', 'dXNhbWE=', 'aGFzaWxwdXI=', 'bmljaGUtY29yZQ==']) assert.ok(list.some((p) => new RegExp(p, 'i').test(d(b64))), 'a private item is no longer forbidden');
    const labels = [...src.matchAll(/\['([a-z0-9-]+)', '[A-Za-z0-9+/=]+'\]/g)].map((m) => m[1]);
    assert.ok(!labels.some((l) => l.startsWith('ledger')), 'the ledger-words rule is gone: it matched inside ordinary first names');
    assert.deepEqual(labels.filter((l) => l.startsWith('currency')), ['currency-1', 'currency-2', 'currency-3', 'currency-4']);
    for (const p of list) {
      const plain = p.replace(/\\b/g, '');
      if (/^[a-z-]{4,}$/i.test(plain)) assert.ok(!src.toLowerCase().includes(plain.toLowerCase()), 'a forbidden word is readable in the gate');
    }
  });

  test('planted leaks are found, with file and line (exit 1)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-'));
    try {
      const fakeRef = 'abcdefghij0123456789';
      const plant = {
        'a.js': `// line one\nconst owner = '${d('dXNhbWE=')}';\n`, // a person
        'b.md': `brand ${d('dmlkc3Bhcms=')} here\n`, // another product of the old owner
        'b2.md': `the old name ${d('QXJpc2U=')} vault\n`, // the product's OLD name
        'b3.js': `const host = '${d('YXJpc2UtdmF1bHQ=')}.example.app';\n`, // an old host name
        'product.md': `${PRODUCT} is the product. See img/${PRODUCT.toLowerCase()}_wordmark_dark-text.svg and img/${PRODUCT.toLowerCase()}_icon_192.png.\n`, // the product's own name and logo files: allowed
        'old-product.md': `line one\nwelcome to ${OLD_PRODUCT}\n`, // the product's PREVIOUS name
        'old-logo.html': `<img src="img/${OLD_PRODUCT.toLowerCase()}_logo_128.png">\n`, // a logo file of the previous brand
        'c.txt': `price ${d('UnMgNTAw')}\n`, // a currency amount
        'd.js': `const zone = '${d('QXNpYS9LYXJhY2hp')}';\n`, // a time zone
        'e.env.txt': `URL=https://${fakeRef}.supabase.co\n`,
        'f.js': `const id = '123456789012-${'a'.repeat(12)}.apps.googleusercontent.com';\n`,
        'g.js': `const t = '${'ey' + 'J' + 'a'.repeat(24)}.x.y';\n`,
        'h.js': `const k = '${'sb_' + 'secret_'}abc';\n`,
        'i.js': `const ch = 'UC${'x'.repeat(22)}';\n`, // a channel id that is not marked as a fake
        'ok.js': `const ch = 'UCTEST${'x'.repeat(18)}'; const other = 'UCDEMO${'y'.repeat(18)}';\n`, // allowed
        // currency: a plain list of ISO codes is product content and passes; an ASSUMPTION fails
        'iso.js': `export const CURRENCIES = ['USD', 'EUR', 'GBP', '${CODE}', 'INR', 'AED'];\nconst table = [\n  { code: '${CODE}', symbol: '${SYM}' },\n  '${CODE}',\n];\n// <option value="${CODE}">${CODE}</option>\n`, // allowed
        'names.js': `const people = ['${d('TGVuYQ==')} Whitfield', '${d('RGVuYQ==')} Park'];\n`, // ordinary first names: allowed
        'j.js': `const DEFAULT_CURRENCY = '${CODE}';\n`, // a default currency
        'k.js': `const row = { amount: 5, currency: '${CODE}' };\nconst c = cur || '${CODE}';\n`, // a hardcoded currency field, a fallback value
        'l.md': `total 1,200 ${CODE}\n${CODE} 500 per month\n`, // amounts written with the code
        'm.js': `const label = '${SYM} ' + amount;\nconst t = \`${SYM} \${amount}\`;\n`, // a hardcoded symbol glued to an amount
        '.env': 'SECRET=1\n',
        '.env.example': 'SECRET=\n', // allowed
      };
      for (const [name, text] of Object.entries(plant)) fs.writeFileSync(path.join(dir, name), text);
      fs.writeFileSync(path.join(dir, `${d('ZXhwbG9yZXBha2lzdGFu')}.png`), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0])); // binary: caught by NAME
      fs.mkdirSync(path.join(dir, 'node_modules'));
      fs.writeFileSync(path.join(dir, 'node_modules', 'x.js'), d('dXNhbWE=')); // skipped folder
      const r = run(dir);
      assert.equal(r.status, 1, r.stdout);
      const out = r.stderr;
      assert.match(out, /a\.js:2 /);
      assert.match(out, /b\.md:1 /);
      assert.match(out, /b2\.md:1 /);
      assert.match(out, /b3\.js:1 /);
      assert.ok(!/(^|\s)product\.md/m.test(out), `the product's own name and logo file names pass: ${out}`);
      assert.match(out, /old-product\.md:2 .*brand-1/);
      assert.match(out, /old-logo\.html:1 .*brand-1-logo/);
      assert.match(out, /c\.txt:1 /);
      assert.match(out, /d\.js:1 /);
      assert.match(out, /e\.env\.txt:1 .*supabase-project-ref/);
      assert.match(out, /f\.js:1 .*google-oauth-client-id/);
      assert.match(out, /g\.js:1 .*jwt/);
      assert.match(out, /h\.js:1 .*supabase-secret-key/);
      assert.match(out, /i\.js:1 .*youtube-channel-id/);
      assert.match(out, /\.env {2}\[env file/);
      assert.match(out, /\.png \(name\)/);
      assert.ok(!/iso\.js/.test(out), `a list of ISO currency codes passes: ${out}`);
      assert.ok(!/names\.js/.test(out), `ordinary first names pass: ${out}`);
      assert.match(out, /j\.js:1 .*currency-1/);
      assert.match(out, /k\.js:1 .*currency-1/);
      assert.match(out, /k\.js:2 .*currency-1/);
      assert.match(out, /l\.md:1 .*currency-1/);
      assert.match(out, /l\.md:2 .*currency-1/);
      assert.match(out, /m\.js:1 .*currency-4/);
      assert.match(out, /m\.js:2 .*currency-4/);
      assert.match(out, /c\.txt:1 .*currency-2/);
      assert.ok(!/ok\.js/.test(out), 'TEST / DEMO channel ids pass');
      assert.ok(!/\.env\.example/.test(out), '.env.example is allowed');
      assert.ok(!/node_modules/.test(out), 'node_modules is skipped');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// The author credit, the installer's own env file, and the secret scanner (scripts/scan-secrets.mjs).
describe('leak gate: the self-host package', () => {
  const SCAN = path.join(ROOT, 'scripts', 'scan-secrets.mjs');
  const gate = (dir, ...flags) => spawnSync(process.execPath, [GATE, dir, ...flags], { cwd: ROOT, encoding: 'utf8' });
  const scan = (dir, ...flags) => spawnSync(process.execPath, dir ? [SCAN, dir, ...flags] : [SCAN], { cwd: ROOT, encoding: 'utf8' });
  const CREDIT = `${OLD_PRODUCT.slice(0, 5)}${OLD_PRODUCT.slice(5).toLowerCase()} by ${d('VXNhbWE=')}`; // the credit words, built at run time
  const tmp = (files) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-pkg-'));
    for (const [name, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
      fs.writeFileSync(path.join(dir, name), text);
    }
    return dir;
  };

  test('the credit stands on exactly three lines of the package, and nowhere else', () => {
    const lines = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8').split(/\r?\n/);
    assert.deepEqual(lines('LICENSE').filter((l) => l.includes(CREDIT)), [`Copyright (c) 2026 ${CREDIT}`]);
    assert.deepEqual(lines('README.md').filter((l) => l.includes(CREDIT)), [`Made by ${CREDIT}`]);
    assert.deepEqual(lines('package.json').filter((l) => l.includes(CREDIT)).map((l) => l.trim()), [`"author": "${CREDIT}",`]);
    assert.equal(JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).author, CREDIT);
    // every other text file is free of the word (the gate run above proves it; this counts)
    const word = CREDIT.split(' ')[0].toLowerCase();
    let hits = 0;
    const walk = (dir) => {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        if (ent.name === '.git' || ent.name === 'node_modules') continue;
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) walk(full);
        else if (/\.(m?js|json|md|html|css|sql|txt|svg)$|^LICENSE$|^\.[a-z.]+$/.test(ent.name)) hits += fs.readFileSync(full, 'utf8').toLowerCase().split(word).length - 1;
      }
    };
    walk(ROOT);
    assert.equal(hits, 3, 'the credit word appears three times in the whole package');
  });

  test('the credit is allowed by file AND exact line, once: anywhere else, or written differently, it fails', () => {
    const ok = tmp({ LICENSE: `MIT License\n\nCopyright (c) 2026 ${CREDIT}\n`, 'README.md': `# App\n\nMade by ${CREDIT}\n`, 'package.json': `{\n  "name": "x",\n  "author": "${CREDIT}",\n  "license": "MIT"\n}\n` });
    const bad = tmp({
      LICENSE: `Copyright (c) 2026 ${CREDIT}\nCopyright (c) 2026 ${CREDIT}\n`, // a second time
      'README.md': `Made by ${CREDIT} and friends\n`, // not the exact line
      'package.json': `{ "author": "${CREDIT}", "name": "x" }\n`, // not on a line of its own
      'docs/about.md': `Made by ${CREDIT}\n`, // the right line in another file
      'public/index.html': `<p>${CREDIT}</p>\n`,
      'sub/LICENSE': `Copyright (c) 2026 ${CREDIT}\n`, // the right file name in another folder
    });
    try {
      const good = gate(ok);
      assert.equal(good.status, 0, good.stderr);
      const r = gate(bad);
      assert.equal(r.status, 1);
      for (const where of [/^ {2}LICENSE:2 /m, /^ {2}README\.md:1 /m, /^ {2}package\.json:1 /m, /docs\/about\.md:1 /, /public\/index\.html:1 /, /sub\/LICENSE:1 /]) assert.match(r.stderr, where);
      assert.ok(!/^ {2}LICENSE:1 /m.test(r.stderr), 'the first, exact line of LICENSE is the allowed one');
    } finally {
      fs.rmSync(ok, { recursive: true, force: true });
      fs.rmSync(bad, { recursive: true, force: true });
    }
  });

  test('the installer\'s own .env: skipped only at the top, only when both ignore files cover it, never with --strict', () => {
    const ignores = { '.gitignore': '.env\n.env.*\n!.env.example\n', '.vercelignore': '.env\n.env.*\n' };
    const covered = tmp({ ...ignores, '.env': `OWNER=${d('dXNhbWE=')}\nKEY=x\n`, 'a.js': 'export const a = 1;\n' });
    const uncovered = tmp({ '.gitignore': '.env\n', '.env': 'KEY=x\n' }); // .vercelignore does not cover it: it would be deployed
    const elsewhere = tmp({ ...ignores, '.env.local': 'KEY=x\n', 'sub/.env': 'KEY=x\n', '.env.production': 'KEY=x\n' });
    try {
      for (const run of [gate, scan]) {
        const r = run(covered);
        assert.equal(r.status, 0, r.stderr);
        assert.match(r.stdout, /clean \(your local \.env was not read/);
        const strict = run(covered, '--strict');
        assert.equal(strict.status, 1, 'the check before the folder is shared refuses it');
        assert.match(strict.stderr, /^ {2}\.env {2}\[env file/m);
        assert.ok(!/OWNER|:1 /.test(strict.stderr), 'and still does not read it');
        assert.equal(run(uncovered).status, 1);
        const e = run(elsewhere);
        assert.equal(e.status, 1);
        for (const f of [/\.env\.local {2}\[env file/, /sub\/\.env {2}\[env file/, /\.env\.production {2}\[env file/]) assert.match(e.stderr, f);
      }
    } finally {
      for (const dir of [covered, uncovered, elsewhere]) fs.rmSync(dir, { recursive: true, force: true });
    }
    for (const f of ['.gitignore', '.vercelignore']) assert.ok(fs.readFileSync(path.join(ROOT, f), 'utf8').split(/\r?\n/).includes('.env'), f);
  });

  test('the secret scanner: the package is clean, and every shape it names is caught', () => {
    const clean = scan();
    assert.equal(clean.status, 0, clean.stderr || clean.stdout);
    assert.match(clean.stdout, /scan-secrets: clean/);
    const rnd = (n, set) => Array.from({ length: n }, (_, i) => set[(i * 7 + 3) % set.length]).join('');
    const B62 = 'q8ZxW2nLp0VbK5sYc7RmD1tGh4JfA9eUo3TiN6';
    const HEX = '0123456789abcdef';
    const dir = tmp({
      'a.js': `const k = '${'AIza'}${rnd(35, B62)}';\n`,
      'b.js': `const k = '${'AQ.'}${rnd(40, B62)}';\n`,
      'c.js': `const k = "${'sk-'}${rnd(40, B62)}";\n`,
      'd.js': `const k = "${'sk-ant-'}${rnd(40, B62)}";\n`,
      'e.js': `const t = "${'eyJ'}${rnd(20, B62)}.${rnd(30, B62)}.${rnd(20, B62)}";\n`,
      'f.js': `const k = "${'sb_' + 'publishable_'}${rnd(30, B62)}";\n`,
      'g.md': `https://${rnd(20, 'abcdefghijklmnopqrstuvwxyz')}.supabase.co\n`,
      'h.md': `Open https://acme-channels-9x2.${'vercel'}.app and sign in.\n`,
      'i.txt': `${'-----BEGIN'} RSA PRIVATE KEY-----\n`,
      'j.js': `const hex = '${rnd(64, HEX)}';\n`,
      'k.js': `const b64 = '${rnd(44, B62)}=';\n`,
      'l.js': `const p = "${'prj_'}${rnd(28, B62)}";\n`,
      'server.pem': 'x\n',
      '.env.production': 'A=1\n',
      // allowed: placeholders, a CSP hash, an alphabet constant, a short word, fixtures inside test/
      'ok.md': 'https://your-app.vercel.app https://your-project-ref.supabase.co https://<project-ref>.supabase.co\n',
      'ok.js': `const csp = 'sha256-${rnd(43, B62)}='; const A = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'; const s = 'sk-short';\n`,
      'test/x.test.js': `const fake = '${'sk-ant-'}FAKE-TEST-KEY-not-real-0001'; const h = '${rnd(64, HEX)}';\n`,
    });
    try {
      const r = scan(dir);
      assert.equal(r.status, 1, r.stdout);
      const out = r.stderr;
      const hit = (file, label) => out.split(/\r?\n/).some((l) => l.includes(`${file}:1 `) && l.includes(`[${label}]`));
      for (const [file, label] of [['a.js', 'google-api-key'], ['b.js', 'google-ai-key'], ['c.js', 'api-key-sk'], ['d.js', 'anthropic-key'], ['e.js', 'jwt'], ['f.js', 'supabase-key'], ['g.md', 'supabase-project-host'], ['h.md', 'vercel-host'], ['i.txt', 'private-key-block'], ['j.js', 'long hex literal'], ['k.js', 'long base64 literal'], ['l.js', 'vercel-token-or-id']])
        assert.ok(hit(file, label), `${file}: ${label}\n${out}`);
      assert.match(out, /server\.pem {2}\[key file\]/);
      assert.match(out, /\.env\.production {2}\[env file/);
      assert.ok(!/ok\.(md|js)/.test(out), `placeholders, a CSP hash and an alphabet pass: ${out}`);
      assert.ok(!/test\/x\.test\.js/.test(out), `obvious fixtures inside test/ pass: ${out}`);
      // the same fixture outside test/ does not
      fs.writeFileSync(path.join(dir, 'lib.js'), `const fake = '${'sk-ant-'}FAKE-TEST-KEY-not-real-0001';\n`);
      assert.match(scan(dir).stderr, /lib\.js:1 +\[anthropic-key\]/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    assert.equal(pkg.scripts['check:release'], 'node scripts/leak-gate.mjs --strict && node scripts/scan-secrets.mjs --strict && node --test test/');
  });
});
