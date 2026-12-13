// Installer helper, LOCAL ONLY: copies the variables of your env file into your Vercel project, one by one,
// through the Vercel CLI (`npx vercel env add`). Values go from the file to the CLI's standard input: they are
// never printed, never put on a command line (so they are not in the shell history or the process list).
//
//   node scripts/vercel-env.mjs --env .env [--target production] [--only NAME,NAME] [--dry-run]
//
// Before: `npx vercel login` and `npx vercel link` in this folder (your own account, your own project).
// A variable that already exists in the project is replaced (removed, then added). Empty lines of the file and
// the local-only variables (PORT, HOST, BACKUP_DIR) are skipped. --dry-run lists the names and does nothing.
// Exit code: 0 done, 1 a variable could not be set, 2 could not run.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const USAGE = 'usage: node scripts/vercel-env.mjs --env <env file> [--target production|preview|development] [--only NAME,NAME] [--dry-run]';
const LOCAL_ONLY = new Set(['PORT', 'HOST', 'BACKUP_DIR', 'VERCEL', 'NODE_ENV']);
const argv = process.argv.slice(2);
const opt = { target: 'production', dry: false, only: null };
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--dry-run') opt.dry = true;
  else if (a === '--env' && argv[i + 1]) opt.env = path.resolve(process.cwd(), argv[++i]);
  else if (a === '--target' && /^(production|preview|development)$/.test(argv[i + 1] || '')) opt.target = argv[++i];
  else if (a === '--only' && argv[i + 1]) opt.only = new Set(argv[++i].split(',').map((s) => s.trim()).filter(Boolean));
  else {
    (a === '--help' || a === '-h' ? console.log : console.error)(USAGE);
    process.exit(a === '--help' || a === '-h' ? 0 : 2);
  }
}
if (!opt.env) {
  console.error(USAGE);
  process.exit(2);
}
let text;
try {
  text = fs.readFileSync(opt.env, 'utf8');
} catch {
  console.error('vercel-env: no such env file. Nothing was done.');
  process.exit(2);
}

const vars = [];
for (const raw of text.replace(/^﻿/, '').split(/\r?\n/)) {
  const line = raw.trim();
  const eq = line.indexOf('=');
  if (!line || line.startsWith('#') || eq < 1) continue;
  const name = line.slice(0, eq).trim();
  const value = line.slice(eq + 1).trim().replace(/^(['"])(.*)\1$/, '$2');
  if (!/^[A-Z][A-Z0-9_]*$/.test(name) || LOCAL_ONLY.has(name) || !value) continue;
  if (opt.only && !opt.only.has(name)) continue;
  vars.push([name, value]);
}
if (!vars.length) {
  console.error('vercel-env: the file holds no variable to set. Nothing was done.');
  process.exit(2);
}
if (new RegExp('service_role|sb_' + 'secret_', 'i').test(vars.find(([n]) => n === 'SUPABASE_KEY')?.[1] || '')) {
  console.error('vercel-env: SUPABASE_KEY looks like a secret / service_role key. This app needs the publishable (anon) key only. Nothing was done.');
  process.exit(2);
}
if (opt.dry) {
  console.log(`vercel-env: would set ${vars.length} variable(s) for "${opt.target}": ${vars.map(([n]) => n).join(', ')}`);
  process.exit(0);
}

const shell = process.platform === 'win32'; // npx is npx.cmd on Windows
const vercel = (args, input) => spawnSync('npx', ['--yes', 'vercel', ...args], { input, shell, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
let failed = 0;
for (const [name, value] of vars) {
  vercel(['env', 'rm', name, opt.target, '--yes']); // not there yet: that is fine
  const r = vercel(['env', 'add', name, opt.target], value);
  if (r.status === 0) console.log(`  set   ${name}`);
  else {
    failed++;
    // the CLI's own words, never the value
    const why = String(r.stderr || r.stdout || '').split(/\r?\n/).filter(Boolean).slice(-2).join(' ').split(value).join('***').slice(0, 200);
    console.error(`  FAIL  ${name}: ${why || 'the Vercel CLI gave no reason (are you logged in and linked? npx vercel login, npx vercel link)'}`);
  }
}
console.log(`vercel-env: ${vars.length - failed} of ${vars.length} set for "${opt.target}". Deploy again for them to take effect.`);
process.exit(failed ? 1 : 0);
