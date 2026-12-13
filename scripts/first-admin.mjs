// Installer helper, LOCAL ONLY (never deployed, never called by the app). System mode.
// The command-line twin of the first-run page: creates THE workspace of this install and its owner account.
//
//   node scripts/first-admin.mjs --env <env file> --workspace "<name>" --name "<your name>" --email <e-mail>
//   node scripts/first-admin.mjs --env <env file> --owner <e-mail>
//
// First form: works only while the database has no workspace (exactly like POST /api/auth/setup). The password
// is asked for on the terminal (or read from the first line of standard input); it is never an argument, so it
// does not land in the shell history. Prints the recovery code ONCE: store it, it is not shown again.
// Second form: names an existing admin account as the owner of its workspace (for a workspace whose owner is gone).
//
// The env file needs SUPABASE_URL, SUPABASE_KEY (anon / publishable), DB_APP_SECRET, MASTER_KEY, KEY_PEPPER and
// SESSION_SECRET: the SAME values as the deployment (a different KEY_PEPPER would make the recovery code useless).
// Exit code: 0 done, 1 refused or failed, 2 could not run (usage, missing env).
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { loadEnv } from '../lib/env.js';

const USAGE = 'usage: node scripts/first-admin.mjs --env <env file> --workspace "<name>" --name "<your name>" --email <e-mail>\n       node scripts/first-admin.mjs --env <env file> --owner <e-mail>';
function stop(code, message) {
  (code === 0 ? console.log : console.error)(message);
  process.exit(code);
}
const argv = process.argv.slice(2);
const opt = {};
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--help' || a === '-h') stop(0, USAGE);
  else if (['--env', '--workspace', '--name', '--email', '--owner'].includes(a) && argv[i + 1] !== undefined) opt[a.slice(2)] = argv[++i];
  else stop(2, `first-admin: unknown or incomplete option ${a}\n${USAGE}`);
}
if (!opt.env) stop(2, USAGE);
if (process.env.VERCEL) stop(2, 'first-admin: this is a local script, it does not run on the server.');
const envFile = path.resolve(process.cwd(), opt.env);
if (!fs.existsSync(envFile)) stop(2, 'first-admin: no such env file. Nothing was done.');
loadEnv(envFile, { override: true }); // the file decides which database is used, whatever the shell has exported
const { configErrors } = await import('../lib/env.js');
const missing = configErrors().filter((e) => !e.startsWith('CRON_SECRET'));
if (missing.length) stop(2, `first-admin: the env file is not complete. ${missing.join(' ')} Nothing was done.`);

const account = await import('../lib/account.js');
const reason = (e) => (e?.payload?.error ? `${e.payload.error}${e.payload.field ? ` (${e.payload.field})` : ''}${e.payload.reason ? `: ${e.payload.reason}` : ''}` : `${e?.status || ''} ${e?.code || e?.name || 'error'}`.trim());

if (opt.owner) {
  const r = await account.setOwnerByEmail(opt.owner).catch((e) => ({ ok: false, reason: reason(e) }));
  if (!r.ok) stop(1, `first-admin: not done (${r.reason}). The account must exist, be an active admin and have no expiry.`);
  stop(0, `first-admin: ${r.name} is now the owner of the workspace.`);
}

if (!opt.workspace || !opt.name || !opt.email) stop(2, USAGE);

/** One line from the terminal (or from standard input when it is piped). */
function ask(question) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdin.isTTY ? process.stderr : undefined, terminal: false });
    if (process.stdin.isTTY) process.stderr.write(question);
    rl.once('line', (line) => {
      resolve(line); // before close(): closing emits 'close', which answers '' for an input that ended without a line
      rl.close();
    });
    rl.once('close', () => resolve(''));
  });
}
const password = (await ask(`Password for ${opt.email} (at least ${account.PW_MIN} characters; it is shown as you type): `)).replace(/\r$/, '');
if (!password) stop(2, 'first-admin: no password given. Nothing was done.');

let made;
try {
  made = await account.createFirstWorkspace({ workspace: opt.workspace, name: opt.name, email: opt.email, password });
} catch (e) {
  if (e?.status === 404) stop(1, 'first-admin: this database already has a workspace. Nothing was done. (Team members join with an invite link from Settings > Invites.)');
  stop(1, `first-admin: not done (${reason(e)}).`);
}
console.log(`first-admin: workspace "${made.org.name}" created, owner ${made.account.email_lc}.`);
console.log('Recovery code (shown ONCE; with it a forgotten password can be reset; store it somewhere safe):');
console.log(made.recoveryCode);
console.log('Now remove SETUP_TOKEN from the environment variables of your deployment and redeploy: it is not needed any more.');
