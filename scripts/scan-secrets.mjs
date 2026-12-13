// Secret scanner: fails (exit 1) when something with the SHAPE of a secret or of a real account is in the package.
// The leak gate (scripts/leak-gate.mjs) looks for names; this looks for keys, tokens and hosts.
// Usage: node scripts/scan-secrets.mjs [dir] [--strict]      (npm run scan)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ARGS = process.argv.slice(2);
const STRICT = ARGS.includes('--strict');
const ROOT = path.resolve(ARGS.find((a) => !a.startsWith('--')) || path.join(path.dirname(fileURLToPath(import.meta.url)), '..'));
const SKIP_DIRS = new Set(['.git', 'node_modules']);
const BINARY_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.woff', '.woff2', '.ttf', '.otf', '.pdf', '.zip', '.gz', '.mp4', '.mp3', '.webm']);

// Placeholder hosts a document may name.
const PLACEHOLDER_HOST = /^(your-[a-z0-9-]+|example[a-z0-9-]*|my-app|app|<[^>]*>|\*)\.(vercel\.app|supabase\.co)$/i;

// The tests need things that LOOK like keys (to prove they are redacted, refused, never sent). Inside test/ a
// key-shaped hit is allowed when it is an obvious fixture: it carries one of these marker words.
const FIXTURE = /FAKE|TEST|DEMO|ALPHA|BRAVO|OWN|PASTED|NEVER|refused|not-real|1234|abcDEF/i;
const fixture = (m, file) => file.startsWith('test/') && FIXTURE.test(m);

/** [label, regular expression (global), optional (match, file) => true when the hit is allowed] */
const RULES = [
  ['google-api-key', /AIza[0-9A-Za-z_-]{30,}/g, fixture],
  ['google-ai-key', /(?<![A-Za-z0-9])AQ\.[A-Za-z0-9_-]{20,}/g],
  ['anthropic-key', /sk-ant-[A-Za-z0-9_-]{10,}/g, fixture],
  ['api-key-sk', /(?<![A-Za-z0-9_-])sk-[A-Za-z0-9_-]{20,}/g, fixture],
  ['jwt', /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g, fixture],
  ['supabase-key', /sb_(secret|publishable)_[A-Za-z0-9_-]{8,}/g],
  ['supabase-project-host', /(?<![a-z0-9-])[a-z0-9]{20}\.supabase\.(co|in|com)\b/gi],
  // dex-keys.vercel.app is the public license key server (lib/license.js), named on purpose.
  ['vercel-host', /(?<![a-z0-9.-])[a-z0-9<*][a-z0-9-]*>?\.vercel\.app\b/gi, (m) => PLACEHOLDER_HOST.test(m) || /^dex-keys\.vercel\.app$/i.test(m)],
  ['private-key-block', /-----BEGIN [A-Z ]*PRIVATE KEY-----/g],
  ['vercel-token-or-id', /\b(prj|team|dpl)_[A-Za-z0-9]{20,}\b/g],
];
// Long random-looking literals in quotes (a pasted key). Test files are full of made-up ones and are skipped for
// this rule only; a few files hold long constants on purpose and are named here.
const LITERAL_HEX = /(['"`])[A-Fa-f0-9]{32,}\1/g;
const LITERAL_B64 = /(['"`])[A-Za-z0-9+/_-]{40,}={0,2}\1/g;
const LITERAL_SKIP = [/^test\//, /^scripts\/leak-gate\.mjs$/, /^scripts\/scan-secrets\.mjs$/, /^public\/mock-data\//];
/** A literal counts only when it looks random: digits AND both cases (base64), or digits AND letters (hex). */
const randomLooking = (s, hex) => (hex ? /\d/.test(s) && /[a-f]/i.test(s) && new Set(s).size >= 10 : /\d/.test(s) && /[a-z]/.test(s) && /[A-Z]/.test(s) && new Set(s).size >= 20 && !isAlphabet(s));
/** A character-set constant ('0123…XYZabc…') is not a secret: most neighbours follow each other in the alphabet. */
function isAlphabet(s) {
  let run = 0;
  for (let i = 1; i < s.length; i++) if (s.charCodeAt(i) - s.charCodeAt(i - 1) === 1) run++;
  return run > s.length * 0.6;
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

function scanLine(file, line, n) {
  for (const [label, re, allowed] of RULES) {
    re.lastIndex = 0;
    for (const m of line.matchAll(re)) if (!(allowed && allowed(m[0], file))) problems.push(`${file}:${n}  [${label}]`);
  }
  if (LITERAL_SKIP.some((re) => re.test(file))) return;
  for (const m of line.matchAll(LITERAL_HEX)) if (randomLooking(m[0].slice(1, -1), true)) problems.push(`${file}:${n}  [long hex literal]`);
  for (const m of line.matchAll(LITERAL_B64)) {
    const s = m[0].slice(1, -1);
    if (/^sha(256|384|512)-/.test(s)) continue; // a Content-Security-Policy hash of a public script
    if (/^[A-Fa-f0-9]+$/.test(s)) continue; // counted as hex above
    if (randomLooking(s.replace(/=+$/, ''), false)) problems.push(`${file}:${n}  [long base64 literal]`);
  }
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
    if (ent.isDirectory()) { walk(full); continue; }
    if (!ent.isFile()) continue;
    if (name === '.env' && localEnvAllowed()) { localEnvSeen = true; continue; }
    if (/^\.env(\..*)?$/i.test(ent.name) && ent.name !== '.env.example') { problems.push(`${name}  [env file in the package]`); continue; }
    if (/\.(pem|key|p12|pfx)$/i.test(ent.name)) problems.push(`${name}  [key file]`);
    if (BINARY_EXT.has(path.extname(ent.name).toLowerCase())) continue;
    const buf = fs.readFileSync(full);
    if (looksBinary(buf)) continue;
    const lines = buf.toString('utf8').split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) scanLine(name, lines[i], i + 1);
  }
}

walk(ROOT);
if (problems.length) {
  console.error(`scan-secrets: ${problems.length} problem(s)`);
  for (const p of problems) console.error('  ' + p);
  process.exit(1);
}
console.log(`scan-secrets: clean${localEnvSeen ? ' (your local .env was not read: never share, zip or commit it)' : ''}`);
