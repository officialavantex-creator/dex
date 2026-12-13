// Dump every table in BACKUP_TABLES (lib/backup.js) to <BACKUP_DIR>/<slug>-<time>.json and keep the newest 12
// <slug>-*.json files there (older ones in THAT folder only are deleted).
// Secrets stay AES-encrypted (MASTER_KEY needed to read them). Usage: node scripts/backup.mjs
// BACKUP_DIR defaults to ./data/backups (data/ is git-ignored).
import fs from 'node:fs';
import path from 'node:path';
import { loadEnv, ROOT } from '../lib/env.js';

loadEnv();
const { dumpTables, pruneBackups, BACKUP_KEEP } = await import('../lib/backup.js');
const { brandFileSlug } = await import('../lib/brand.js');
if (!process.env.SUPABASE_URL || !process.env.SUPABASE_KEY || !process.env.DB_APP_SECRET) {
  console.error('SUPABASE_URL / SUPABASE_KEY / DB_APP_SECRET missing (.env)');
  process.exit(1);
}
const { runAsSystem } = await import('../lib/tenant.js');
// SYSTEM: the installer's full backup covers the whole database (secrets stay encrypted, each with its workspace's key)
const out = await runAsSystem(() => dumpTables());
for (const [t, n] of Object.entries(out.counts)) console.log(t, n);
if (out.errors) console.error('failed tables:', Object.keys(out.errors).join(', '));

const dir = process.env.BACKUP_DIR || path.join(ROOT, 'data', 'backups');
fs.mkdirSync(dir, { recursive: true });
const file = path.join(dir, `${brandFileSlug()}-${out.at.replace(/[:.]/g, '-')}.json`);
fs.writeFileSync(file, JSON.stringify(out));
console.log('saved', file);
// Prune only after a complete dump, so a broken run never eats good backups.
if (!out.errors) {
  const gone = pruneBackups(dir, BACKUP_KEEP);
  if (gone.length) console.log('removed old:', gone.join(', '));
}
if (out.errors) process.exit(2);
