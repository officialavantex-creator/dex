// Tiny .env loader (local only; Vercel injects env vars itself). Never overrides real env, unless the caller
// names a file on purpose and says so ({ override: true }: scripts/live-isolation.mjs --env <path>).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

export function loadEnv(file = path.join(ROOT, '.env'), { override = false } = {}) {
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return false;
  }
  for (const raw of text.replace(/^﻿/, '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 1) continue;
    const k = line.slice(0, eq).trim();
    let v = line.slice(eq + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (override || process.env[k] === undefined) process.env[k] = v;
  }
  return true;
}

// SUPABASE_KEY is the project's anon/publishable key (never service_role). DB_APP_SECRET is what makes Postgres
// answer at all (schema.sql: cv_private.app_secret holds its sha256); 32 characters or more.
const REQUIRED = ['SUPABASE_URL', 'SUPABASE_KEY', 'DB_APP_SECRET', 'MASTER_KEY', 'KEY_PEPPER', 'SESSION_SECRET', 'CRON_SECRET'];

/** Lists missing/invalid env vars (names only, never values). */
export function configErrors() {
  const out = [];
  for (const k of REQUIRED) if (!process.env[k]) out.push(`${k} missing.`);
  if (process.env.DB_APP_SECRET && process.env.DB_APP_SECRET.length < 32) out.push('DB_APP_SECRET must be at least 32 characters.');
  if (process.env.MASTER_KEY) {
    let len = 0;
    try {
      len = Buffer.from(process.env.MASTER_KEY, 'base64').length;
    } catch {}
    if (len !== 32) out.push('MASTER_KEY must be 32 bytes, base64.');
  }
  return out;
}
