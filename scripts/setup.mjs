// First step of an install, LOCAL ONLY: makes the secrets of YOUR deployment and writes them to an env file.
//
//   node scripts/setup.mjs [--env <file>] [--print]
//
// - Generates, on this computer, with the system's random generator: MASTER_KEY, KEY_PEPPER, SESSION_SECRET,
//   CRON_SECRET, DB_APP_SECRET and SETUP_TOKEN. Nothing is sent anywhere.
// - Writes them to the env file (default ./.env). A value that is ALREADY in the file is kept, never replaced:
//   running the script twice changes nothing (replacing MASTER_KEY would make every stored login unreadable).
// - Prints the ONE SQL statement that stores the sha256 of DB_APP_SECRET in the database (the hash only: the
//   database never holds the secret itself). Paste it into the Supabase SQL editor after schema.sql.
// - Never prints a secret, unless you ask with --print (to copy them into the Vercel dashboard by hand).
// Exit code: 0 done, 2 could not run.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const USAGE = 'usage: node scripts/setup.mjs [--env <path to the env file, default ./.env>] [--print]';
const argv = process.argv.slice(2);
let file = path.resolve(process.cwd(), '.env');
let print = false;
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--print') print = true;
  else if (argv[i] === '--env' && argv[i + 1]) file = path.resolve(process.cwd(), argv[++i]);
  else {
    (argv[i] === '--help' || argv[i] === '-h' ? console.log : console.error)(USAGE);
    process.exit(argv[i] === '--help' || argv[i] === '-h' ? 0 : 2);
  }
}

const url = (bytes) => crypto.randomBytes(bytes).toString('base64url');
/** name -> how a fresh value is made. MASTER_KEY must be exactly 32 bytes, standard base64 (lib/env.js). */
const SECRETS = {
  MASTER_KEY: () => crypto.randomBytes(32).toString('base64'),
  KEY_PEPPER: () => url(48),
  SESSION_SECRET: () => url(48),
  CRON_SECRET: () => url(32),
  DB_APP_SECRET: () => url(48),
  SETUP_TOKEN: () => url(32),
};
/** Lines the installer fills in by hand (no secret is made for them). */
const BLANKS = {
  SUPABASE_URL: '# Your Supabase project URL: Dashboard > Project Settings > API (https://<project-ref>.supabase.co)',
  SUPABASE_KEY: '# The publishable (anon) key of that project. NEVER the service_role / secret key.',
  APP_ORIGIN: '# The public https address of your deployment, no trailing slash. Set it after the first deploy.',
  DEX_LICENSE_KEY: '# Your license key (DEX-XXXX-XXXX-XXXX) from https://dex-keys.vercel.app, with your course Gmail.',
};

let text = '';
try {
  text = fs.readFileSync(file, 'utf8');
} catch {}
const have = new Map();
for (const raw of text.replace(/^﻿/, '').split(/\r?\n/)) {
  const line = raw.trim();
  const eq = line.indexOf('=');
  if (!line || line.startsWith('#') || eq < 1) continue;
  have.set(line.slice(0, eq).trim(), line.slice(eq + 1).trim().replace(/^(['"])(.*)\1$/, '$2'));
}

const made = [];
const kept = [];
const add = [];
if (!text) add.push('# Secrets of THIS install, made by scripts/setup.mjs. Never commit this file, never paste it into a chat.', '# Back MASTER_KEY up offline: without it every stored login is unreadable for good.', '');
for (const [k, comment] of Object.entries(BLANKS)) if (!have.has(k)) add.push(comment, `${k}=`);
for (const [k, make] of Object.entries(SECRETS)) {
  if (have.get(k)) {
    kept.push(k);
    continue;
  }
  const v = make();
  have.set(k, v);
  made.push(k);
  add.push(`${k}=${v}`);
}
if (add.length) {
  const body = (text && !text.endsWith('\n') ? text + '\n' : text) + add.join('\n') + '\n';
  fs.writeFileSync(file, body, { mode: 0o600 });
  try {
    fs.chmodSync(file, 0o600);
  } catch {}
}

const secret = have.get('DB_APP_SECRET');
if (!secret || secret.length < 32) {
  console.error('setup: DB_APP_SECRET in the env file is shorter than 32 characters. Remove that line and run this again.');
  process.exit(2);
}
const hash = crypto.createHash('sha256').update(secret, 'utf8').digest('hex');

console.log(`setup: env file ${file}`);
console.log(`  made now : ${made.length ? made.join(', ') : '(nothing: every secret was already there)'}`);
if (kept.length) console.log(`  kept     : ${kept.join(', ')}`);
const blank = Object.keys(BLANKS).filter((k) => !have.get(k));
if (blank.length) console.log(`  fill in  : ${blank.join(', ')}`);
console.log('');
console.log('Run this ONE statement in the Supabase SQL editor (after schema.sql). It stores the hash of DB_APP_SECRET, not the secret:');
console.log('');
console.log(`insert into cv_private.app_secret (id, sha256_hex) values (1, '${hash}') on conflict (id) do update set sha256_hex = excluded.sha256_hex, rotated_at = now();`);
console.log('');
if (print) {
  console.log('--print: the secrets, to copy into your host by hand. Clear your terminal afterwards.');
  for (const k of Object.keys(SECRETS)) console.log(`${k}=${have.get(k)}`);
} else {
  console.log('The secret values were NOT printed (they are in the env file). Use --print only if you must copy them by hand.');
}
