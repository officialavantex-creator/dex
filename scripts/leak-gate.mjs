// Leak gate: fails (exit 1) when anything that identifies the people who made this software, a real account or a
// secret is in the package. The ONE exception is the author credit, on three exact lines (CREDIT below).
// Walks every file except .git and node_modules: file NAMES always, file CONTENTS for text files.
// The forbidden words are stored base64-encoded so this file does not contain them itself.
// Usage: node scripts/leak-gate.mjs [dir] [--strict]      (npm run gate)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ARGS = process.argv.slice(2);
const STRICT = ARGS.includes('--strict');
const ROOT = path.resolve(ARGS.find((a) => !a.startsWith('--')) || path.join(path.dirname(fileURLToPath(import.meta.url)), '..'));
const SKIP_DIRS = new Set(['.git', 'node_modules']);
const BINARY_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.woff', '.woff2', '.ttf', '.otf', '.pdf', '.zip', '.gz', '.mp4', '.mp3', '.webm']);
const d = (b64) => Buffer.from(b64, 'base64').toString('utf8');

// [label, base64 of a regular expression source]. All are matched case-insensitively.
const ENCODED = [
  // brand-1: the product's PREVIOUS name (the product has been renamed); brand-1-logo: its logo file names.
  ['brand-1', 'YXZhbnRleA=='],
  ['brand-1-logo', 'YXZhbnRleFtcdy4tXSpcLihwbmd8c3ZnfGljb3xqcGU/Z3x3ZWJwKQ=='],
  ['brand-2', 'XGJhcmlzZVxi'],
  ['brand-3', 'dmlkc3Bhcms='],
  ['brand-4', 'bmljaGUtY29yZQ=='],
  ['brand-5', 'YXJpc2UtKHZhdWx0fGRlbW8p'],
  ['brand-6', 'dmF1bHQtZGVtby1hcHA='],
  ['brand-7', 'emlsbG93'],
  ['person-1', 'dXNhbWE='],
  ['person-2', 'XGJ6aWFcYg=='],
  ['person-3', 'YWpheg=='],
  ['person-4', 'YmlsYWw='],
  ['person-5', 'bXViZWVu'],
  ['person-6', 'c2hhaGVlcg=='],
  ['person-7', 'XGJ6YWluXGI='],
  ['person-8', 'YmpheQ=='],
  ['person-9', 'emlhY2h1aGFu'],
  ['place-1', 'aGFzaWxwdXI='],
  ['place-2', 'a2FyYWNoaQ=='],
  ['place-3', 'cGFraXN0YW4='],
  ['place-4', 'XGJwa3RcYg=='],
  ['language-1', 'XGJ1cmR1XGI='],
  ['language-2', 'XGIobmFoaXxrcm5hfGtybnl8a3Jkb3xrcmR5bnxrcm98d2FseXxhcG55fGhhaW58a2FhbXxqYXdhYnxzYXdhbHxzYWt0YXxsaXllKVxi'],
  // An ISO currency LIST legitimately holds every code, this one too, and passes. What fails is an ASSUMPTION:
  // a default / fallback currency, a hardcoded currency field or fallback value, an amount written with the code.
  ['currency-1', 'XGIoZGVmYXVsdHxmYWxsYmFja3xiYXNlfGhvbWV8bG9jYWx8YXNzdW1cdyopW1x3IC46JyI9XC1cW1xdXXswLDMwfVxicGtyXGJ8XGJjdXJyZW5jeVx3KlsnIl0/XHMqKDp8PT09P3w9fFx8XHx8XD9cPylccypbJyJgXXBrclxifChcfFx8fFw/XD8pXHMqWyciYF1wa3JcYnxcYnBrclxzP1xkfFxkXHM/cGtyXGI='],
  ['currency-2', 'XGJyc1wuP1xzP1xk'],
  ['currency-3', 'cnVwZWU='],
  // a hardcoded currency symbol glued to an amount ('<symbol> ' + n, a template, the sign before digits)
  ['currency-4', 'WyciYF0ocnNcLj984oKoKVxzP1snImBdXHMqXCt8WyciYD5dKHJzXC4/fOKCqClccz9cJFx7fOKCqFxzP1xk'],
  ['local-path', 'W2Etel06W1xcL10rY2xhdWRlW1xcL10='],
  // internal project names and ids, other brands and channels, phone numbers
  ['project-1', 'dmF1bHQtc2Fhcw=='],
  ['project-2', 'Y2hhbm5lbC12YXVsdA=='],
  ['project-3', 'cHJqX2ZBZzcwN281c3lGOWl1b0hEOHBITTlhN0dQeHI='],
  ['project-4', 'dGVhbV9vZERWZkh3UmFLMXMxaDhCelNSQU4wWnQ='],
  ['brand-8', 'bmV4b3Jh'],
  ['brand-9', 'ZHJlYW1saXQ='],
  ['brand-10', 'bGl6Z2xvd3M='],
  ['brand-11', 'cm9vdGVkW1xzLV0/aG9tZXN0ZWFk'],
  ['brand-12', 'bm9ydGhzdGFyZ3VpZGVz'],
  ['brand-13', 'aGVsbG9jYWxp'],
  ['brand-14', 'bGVkZ2Vyd2VsbA=='],
  ['brand-15', 'dml4aW9u'],
  ['brand-16', 'Zmh1W1xzLV0/ZGd5'],
  ['brand-17', 'bXktbmljaGVz'],
  ['phone-1', 'XCs5Mltccy1dP1xk'],
  ['phone-2', 'KD88IVtcZC5dKTAzXGR7Mn1bXHMtXT9cZHs3fSg/IVxkKQ=='],
];
const FORBIDDEN = ENCODED.map(([label, b64]) => ({ label, re: new RegExp(d(b64), 'i') }));

// Shapes of secrets and real account ids (not words, so they are written in clear).
const SHAPES = [
  { label: 'supabase-project-ref', re: /\b[a-z0-9]{20}\.supabase\.(co|in|com)\b/i },
  { label: 'google-oauth-client-id', re: /\d+-[a-z0-9]+\.apps\.googleusercontent\.com/i },
  { label: 'jwt', re: /eyJ[A-Za-z0-9_-]{20,}\./ },
  { label: 'supabase-secret-key', re: new RegExp('sb_' + 'secret_', 'i') },
];
// A YouTube channel id (UC + 22 chars) must be an obvious fake: it has to contain TEST or DEMO.
const UC_ID = /(?<![A-Za-z0-9_-])UC[A-Za-z0-9_-]{22}(?![A-Za-z0-9_-])/g;
const fakeUc = (id) => /TEST|DEMO/.test(id);

// The author credit: the only place the two credit words may stand. file -> the exact line (after trimming white
// space and one trailing comma), allowed ONCE in that file. Anywhere else, or written differently, it is a problem.
const CREDIT = {
  LICENSE: d('Q29weXJpZ2h0IChjKSAyMDI2IEF2YW50ZXggYnkgVXNhbWE='),
  'README.md': d('TWFkZSBieSBBdmFudGV4IGJ5IFVzYW1h'),
  'package.json': d('ImF1dGhvciI6ICJBdmFudGV4IGJ5IFVzYW1hIg=='),
};
const creditUsed = new Set();
/** Is this line the credit line of this file (first time only)? */
function isCredit(file, line) {
  const want = CREDIT[file];
  if (!want || creditUsed.has(file)) return false;
  if (line.trim().replace(/,$/, '') !== want) return false;
  creditUsed.add(file);
  return true;
}

// The installer's own env file: a `.env` at the TOP of the folder that .gitignore AND .vercelignore both keep out of
// Git and out of a deploy. scripts/setup.mjs writes the secrets of an install there, so a working copy has one.
// It is not read and not reported. Any other env file (.env.local, a .env in a sub-folder, a .env the ignore
// files do not cover) is a problem, and with --strict (the check before the folder is shared, zipped or
// published) the top-level .env is one too.
function localEnvAllowed() {
  if (STRICT) return false;
  const ignores = (f) => {
    try {
      return fs.readFileSync(path.join(ROOT, f), 'utf8').split(/\r?\n/).map((l) => l.trim()).includes('.env');
    } catch {
      return false;
    }
  };
  return ignores('.gitignore') && ignores('.vercelignore');
}
let localEnvSeen = false;

const problems = [];
const rel = (p) => path.relative(ROOT, p).split(path.sep).join('/');

function checkText(where, text, lineNo) {
  for (const f of FORBIDDEN) if (f.re.test(text)) problems.push(`${where}${lineNo ? ':' + lineNo : ''}  [${f.label}]`);
  for (const s of SHAPES) if (s.re.test(text)) problems.push(`${where}${lineNo ? ':' + lineNo : ''}  [${s.label}]`);
  for (const m of text.matchAll(UC_ID)) if (!fakeUc(m[0])) problems.push(`${where}${lineNo ? ':' + lineNo : ''}  [youtube-channel-id without TEST/DEMO]`);
}

function looksBinary(buf) {
  const n = Math.min(buf.length, 4096);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

function walk(dir) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.isDirectory() && SKIP_DIRS.has(ent.name)) continue;
    const full = path.join(dir, ent.name);
    const name = rel(full);
    checkText(name + ' (name)', ent.name, 0);
    if (ent.isDirectory()) { walk(full); continue; }
    if (!ent.isFile()) continue;
    // any .env file other than .env.example (the installer's own top-level .env: see localEnvAllowed)
    if (name === '.env' && localEnvAllowed()) {
      localEnvSeen = true;
      continue;
    }
    if (/^\.env(\..*)?$/i.test(ent.name) && ent.name !== '.env.example') {
      problems.push(`${name}  [env file in the repo]`);
      continue; // never read: its lines would be printed as problems
    }
    if (BINARY_EXT.has(path.extname(ent.name).toLowerCase())) continue; // binary: name only
    const buf = fs.readFileSync(full);
    if (looksBinary(buf)) continue;
    const lines = buf.toString('utf8').split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) if (!isCredit(name, lines[i])) checkText(name, lines[i], i + 1);
  }
}

walk(ROOT);
if (problems.length) {
  console.error(`leak-gate: ${problems.length} problem(s)`);
  for (const p of problems) console.error('  ' + p);
  process.exit(1);
}
console.log(`leak-gate: clean${localEnvSeen ? ' (your local .env was not read: never share, zip or commit it)' : ''}`);
