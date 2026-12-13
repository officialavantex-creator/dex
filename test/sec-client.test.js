// 2026-12-09 security audit, areas "xss" + "secrets": CSV formulas, key cleared on lock, palette never asks for a
// 2FA code by itself, no link text in toasts, COOP header, no private names in the public bundle.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const { SECURITY_HEADERS } = await import('../lib/headers.js');
const src = (f) => fs.readFileSync(path.join(ROOT, 'public', 'js', f), 'utf8');

function loadUi() {
  const noop = () => {};
  const node = () => ({ setAttribute: noop, appendChild: noop, addEventListener: noop, classList: { add: noop, remove: noop, toggle: noop }, style: {} });
  const window = { CV: {}, addEventListener: noop, removeEventListener: noop };
  const document = { hidden: false, addEventListener: noop, removeEventListener: noop, querySelector: () => null, querySelectorAll: () => [], createElement: node, head: node(), body: node() };
  const sandbox = { window, document, console, URL, URLSearchParams, setTimeout, clearTimeout, setInterval, clearInterval, Promise, Date, Math, JSON, navigator: { platform: 'Win32', userAgent: 'node' }, location: { search: '', hash: '' } };
  Object.assign(window, { document, navigator: sandbox.navigator, location: sandbox.location });
  vm.createContext(sandbox);
  vm.runInContext(src('ui.js'), sandbox, { filename: 'ui.js' });
  return window.CV.ui;
}

describe('CSV export cells', () => {
  const { csvCell } = loadUi();
  test('a formula becomes text', () => {
    assert.equal(csvCell('=HYPERLINK("x")'), '"\'=HYPERLINK(""x"")"');
    for (const v of ['+1', '-1', '@a', '\tx', '\rx']) assert.equal(csvCell(v).replace(/^"/, '')[0], "'", JSON.stringify(v));
  });
  test('numbers, plain text, quoting and empty values stay as they were', () => {
    assert.equal(csvCell(123), '123');
    assert.equal(csvCell(-5), '-5');
    assert.equal(csvCell('a,b'), '"a,b"');
    assert.equal(csvCell('plain'), 'plain');
    assert.equal(csvCell(null), '');
    assert.equal(csvCell(undefined), '');
  });
  test('both exports use the shared helper', () => {
    for (const f of ['pages/channels.js', 'pages/gmails.js']) assert.match(src(f), /const cell = ui\.csvCell;/, f);
  });
});

describe('lock and palette', () => {
  test('CV.lock clears the confirmed access key before anything else can fail', () => {
    const app = src('app.js');
    const body = app.slice(app.indexOf('CV.lock = async function'), app.indexOf('function logout()'));
    assert.match(body, /api\._totpKey = null;/);
    assert.ok(body.indexOf('_totpKey = null') < body.indexOf('await '), 'cleared before the first await');
  });
  test('the palette asks for a 2FA code only when the row is run', () => {
    const p = src('palette.js');
    assert.equal(p.split('api.totp(').length - 1, 1);
    const run = p.slice(p.indexOf('async function run('));
    assert.ok(run.includes('api.totp('));
    assert.doesNotMatch(p, /loadCode|codeVal/);
  });
  test('the NexLev toast never shows text from the link', () => {
    assert.doesNotMatch(src('pages/research.js'), /\+ q\.nexlev/);
  });
});

describe('headers and public files', () => {
  test('Cross-Origin-Opener-Policy is same-origin', () => {
    assert.equal(SECURITY_HEADERS['Cross-Origin-Opener-Policy'], 'same-origin');
  });
  test('no partner name and no developer notes in public/', () => {
    assert.equal(fs.existsSync(path.join(ROOT, 'public', 'README-frontend.md')), false);
    const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
    for (const f of walk(path.join(ROOT, 'public')).filter((x) => /\.(js|html|md|json|css)$/.test(x)))
      assert.doesNotMatch(fs.readFileSync(f, 'utf8'), /\bZia\b/, f);
  });
});
