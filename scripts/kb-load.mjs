// Installer helper, LOCAL ONLY (never deployed, never called by the app). System mode.
// Loads YOUR OWN notes for the assistant into cv_kb_chunks (schema.sql) with REPLACE semantics:
// every row that is there goes, then the file's chunks are inserted in batches of 200.
//
//   node scripts/kb-load.mjs --env <env file> --file <chunks.jsonl>
//
// The package ships with an EMPTY knowledge base: without notes the assistant answers from general knowledge
// and says it has no custom notes. Everybody of the workspace who may use the assistant gets answers built from
// these notes, so put nothing private in them.
//
// The file (chunks.jsonl): one JSON object per line, { "title": "...", "tags": ["..."], "text": "..." } and optionally
// "id" (a whole number; without it the line number is the id). Empty lines are skipped.
// The whole file is checked BEFORE anything is deleted: a bad line stops the run with nothing changed.
// The delete and the inserts are separate requests (not one transaction): if an insert fails the table holds
// the batches before it, and the run says so. Run it again with a good file.
//
// Needs SUPABASE_URL, SUPABASE_KEY (anon/publishable), DB_APP_SECRET in the env file.
// Prints counts only: never a title, a text or a key.
// Exit code: 0 done, 1 failed, 2 could not run (usage, missing env, bad file).
import fs from 'node:fs';
import path from 'node:path';
import { loadEnv } from '../lib/env.js';

const USAGE = 'usage: node scripts/kb-load.mjs --env <path to an env file> --file <path to chunks.jsonl>';
const BATCH = 200;
const TITLE_MAX = 300;
const TEXT_MAX = 20000;

function stop(code, message) {
  (code === 0 ? console.log : console.error)(message);
  process.exit(code);
}

const argv = process.argv.slice(2);
const opt = {};
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--help' || a === '-h') stop(0, USAGE);
  else if ((a === '--env' || a === '--file') && argv[i + 1]) opt[a.slice(2)] = path.resolve(process.cwd(), argv[++i]);
  else stop(2, `kb-load: unknown or incomplete option ${a}\n${USAGE}`);
}
if (!opt.env || !opt.file) stop(2, USAGE);
if (process.env.VERCEL) stop(2, 'kb-load: this is a local script, it does not run on the server.');
for (const k of ['env', 'file']) if (!fs.existsSync(opt[k])) stop(2, `kb-load: no such file: --${k}. Nothing was done.`);

// override: the file decides which database is loaded, whatever the shell has exported
loadEnv(opt.env, { override: true });
const need = ['SUPABASE_URL', 'SUPABASE_KEY', 'DB_APP_SECRET'].filter((k) => !process.env[k]);
if (need.length) stop(2, `kb-load: ${need.join(', ')} missing in the env file. Nothing was done.`);

/* ---------- read and check the whole file first ---------- */

const rows = [];
const ids = new Set();
const lines = fs.readFileSync(opt.file, 'utf8').replace(/^﻿/, '').split(/\r?\n/);
lines.forEach((line, i) => {
  if (!line.trim()) return;
  const bad = (why) => stop(2, `kb-load: line ${i + 1}: ${why}. Nothing was done.`);
  let o;
  try {
    o = JSON.parse(line);
  } catch {
    bad('not JSON');
  }
  if (!o || typeof o !== 'object' || Array.isArray(o)) bad('not an object');
  const text = typeof o.text === 'string' ? o.text.trim() : '';
  if (!text) bad('no text');
  if (text.length > TEXT_MAX) bad(`text longer than ${TEXT_MAX} characters`);
  const title = o.title == null ? '' : String(o.title).trim();
  if (title.length > TITLE_MAX) bad(`title longer than ${TITLE_MAX} characters`);
  const tags = o.tags == null ? [] : o.tags;
  if (!Array.isArray(tags) || tags.some((t) => typeof t !== 'string')) bad('tags must be a list of strings');
  const id = o.id == null ? i + 1 : o.id;
  if (!Number.isSafeInteger(id) || id < 1) bad('id must be a whole number from 1');
  if (ids.has(id)) bad('this id is used twice');
  ids.add(id);
  rows.push({ id, title, tags: tags.map((t) => t.trim().slice(0, 60)).filter(Boolean).slice(0, 30), text });
});
if (!rows.length) stop(2, 'kb-load: the file holds no chunk. Nothing was done.');

/* ---------- replace ---------- */

const { db } = await import('../lib/db.js');
const { runAsSystem } = await import('../lib/tenant.js');

let removed = 0;
let inserted = 0;
try {
  // SYSTEM: installer script; cv_kb_chunks is a global table (the install's notes, no workspace data)
  await runAsSystem(async () => {
    removed = (await db.remove('cv_kb_chunks', 'id=not.is.null&select=id')).length;
    for (let i = 0; i < rows.length; i += BATCH) {
      const batch = rows.slice(i, i + BATCH);
      await db.insert('cv_kb_chunks', batch, { returning: false });
      inserted += batch.length;
    }
  });
} catch (e) {
  // the database's words can name columns; a status and a code are enough here
  stop(1, `kb-load: FAILED after ${removed} removed, ${inserted} of ${rows.length} inserted (${e?.status || ''} ${e?.code || e?.name || 'error'}). The table is incomplete: fix the cause and run it again.`);
}
// SYSTEM: installer script; the count after the load
const now = await runAsSystem(() => db.count('cv_kb_chunks')).catch(() => null);
console.log(`kb-load: ${removed} removed, ${inserted} inserted, ${now ?? '?'} chunks in the table now.`);
