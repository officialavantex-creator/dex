// schema.sql against the code's table lists (lib/tenant.js, lib/backup.js, lib/lifecycle.js) and against the
// rules of its own header and of SECURITY.md. The SQL cannot be run here, so it is read: a table that nobody classified,
// a tenant table without row-level security or without the cascade, a function PostgREST could call that is not
// meant for it, a statement that would fail on a second run. Each of those fails a test below.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIR = ROOT;
const { TENANT_TABLES, GLOBAL_TABLES, SHARED_READ_TABLES, RPC_ALLOW, isTenantTable } = await import('../lib/tenant.js');
const { BACKUP_TABLES, GLOBAL_BACKUP_TABLES, BACKUP_EXCLUDED, ALL_TABLES } = await import('../lib/backup.js');
const { exportTables } = await import('../lib/lifecycle.js');

const FILES = ['schema.sql']; // ONE file creates the whole database
/** One file without its comments (a commented-out statement is not a statement). */
const sqlOf = (f) => fs.readFileSync(path.join(DIR, f), 'utf8').replace(/\r\n/g, '\n').replace(/--[^\n]*/g, '');
const ALL_SQL = FILES.map(sqlOf).join('\n');

/** Every `create table ... public.cv_x ( ... );` -> { name, file, body, ifNotExists }. */
function tablesOf(f) {
  const sql = sqlOf(f);
  const out = [];
  for (const m of sql.matchAll(/create\s+table\s+(if\s+not\s+exists\s+)?([a-z_]+)\.(cv_[a-z0-9_]+)\s*\(/g)) {
    // the body runs to the matching closing parenthesis
    let depth = 1;
    let i = m.index + m[0].length;
    for (; i < sql.length && depth > 0; i++) {
      if (sql[i] === '(') depth++;
      else if (sql[i] === ')') depth--;
    }
    out.push({ name: m[3], schema: m[2], file: f, ifNotExists: Boolean(m[1]), body: sql.slice(m.index + m[0].length, i - 1) });
  }
  return out;
}
const TABLES = FILES.flatMap(tablesOf);
const table = (name) => TABLES.find((t) => t.name === name);

/** Names handed to cv_private.make_tenant / make_global: single calls and the `foreach ... array[...]` loop. */
function madeBy(fn) {
  const names = new Map(); // table -> { file, sharedRead }
  for (const f of FILES) {
    const sql = sqlOf(f);
    for (const m of sql.matchAll(new RegExp(`(?:select|perform)\\s+cv_private\\.${fn}\\(\\s*'public\\.(cv_[a-z0-9_]+)'\\s*(?:,\\s*(true|false)\\s*)?\\)`, 'g'))) names.set(m[1], { file: f, sharedRead: m[2] === 'true' });
    for (const m of sql.matchAll(new RegExp(`foreach\\s+t\\s+in\\s+array\\s+array\\[([^\\]]*)\\]\\s*loop\\s+perform\\s+cv_private\\.${fn}\\(\\('public\\.'\\s*\\|\\|\\s*t\\)::regclass\\)`, 'g'))) {
      for (const n of m[1].matchAll(/'(cv_[a-z0-9_]+)'/g)) names.set(n[1], { file: f, sharedRead: false });
    }
  }
  return names;
}
const TENANT_MADE = madeBy('make_tenant');
const GLOBAL_MADE = madeBy('make_global');

describe('schema: every table is classified', () => {
  test('one file, schema.sql at the package root, and no fragments beside it', () => {
    assert.deepEqual(fs.readdirSync(ROOT).filter((f) => f.endsWith('.sql')), ['schema.sql']);
    assert.ok(!fs.existsSync(path.join(ROOT, 'db')), 'no db/ folder: schema.sql is the only schema');
    const head = fs.readFileSync(path.join(ROOT, 'schema.sql'), 'utf8').split('\n').slice(0, 40).join('\n');
    for (const must of ['safe to run again', 'role `anon`', 'service_role', 'x-cv-secret', 'row-level security', 'cv_private.app_secret', 'scripts/live-isolation.mjs']) assert.ok(head.includes(must), `the header comment explains the model: ${must}`);
    assert.ok(TABLES.length >= 30, `only ${TABLES.length} tables parsed`);
    assert.equal(new Set(TABLES.map((t) => t.name)).size, TABLES.length, 'a table is created twice');
    for (const t of TABLES) assert.equal(t.schema, 'public', `${t.name} is not in schema public`);
    // nothing but cv_ tables is created in public (the app's table-name rule, lib/tenant.js TABLE_RE)
    const anyTable = [...ALL_SQL.matchAll(/create\s+table\s+(?:if\s+not\s+exists\s+)?([a-z_.0-9]+)/g)].map((m) => m[1]);
    assert.deepEqual(anyTable.filter((n) => !/^public\.cv_[a-z0-9_]+$/.test(n)), ['cv_private.app_secret']);
  });

  test('each table of schema.sql is in TENANT_TABLES or GLOBAL_TABLES (lib/tenant.js), and each list entry is a table', () => {
    for (const t of TABLES) {
      const tenant = TENANT_TABLES.includes(t.name);
      const global = GLOBAL_TABLES.has(t.name);
      assert.ok(tenant || global, `${t.file}: ${t.name} is in neither TENANT_TABLES nor GLOBAL_TABLES (lib/tenant.js)`);
      assert.ok(!(tenant && global), `${t.name} is in both lists`);
      assert.equal(isTenantTable(t.name), tenant, t.name);
    }
    const names = new Set(TABLES.map((t) => t.name));
    for (const n of TENANT_TABLES) assert.ok(names.has(n), `TENANT_TABLES names ${n}, which no schema file creates`);
    for (const n of GLOBAL_TABLES) assert.ok(names.has(n), `GLOBAL_TABLES names ${n}, which no schema file creates`);
    assert.equal(new Set(TENANT_TABLES).size, TENANT_TABLES.length);
    for (const n of SHARED_READ_TABLES) assert.ok(GLOBAL_TABLES.has(n), `${n}: shared-read but not global`);
  });

  test('each table gets its row-level security from make_tenant / make_global, the one its class says, in its own file or a later one', () => {
    for (const t of TABLES) {
      const tenant = TENANT_TABLES.includes(t.name);
      const made = tenant ? TENANT_MADE.get(t.name) : GLOBAL_MADE.get(t.name);
      assert.ok(made, `${t.file}: ${t.name} has no cv_private.${tenant ? 'make_tenant' : 'make_global'}('public.${t.name}') call: it would have NO row-level security`);
      assert.ok(!(tenant ? GLOBAL_MADE : TENANT_MADE).has(t.name), `${t.name}: also handed to the other helper`);
      assert.equal(made.file, t.file, `${t.name}: created in ${t.file}, secured in ${made.file} (a run that stops in between leaves it open)`);
      assert.equal(made.sharedRead, SHARED_READ_TABLES.has(t.name), `${t.name}: shared_read in SQL and SHARED_READ_TABLES disagree`);
      // the call comes after the create table of the same file
      const sql = sqlOf(t.file);
      const created = sql.search(new RegExp(`create\\s+table\\s+if\\s+not\\s+exists\\s+public\\.${t.name}\\s*\\(`));
      const secured = Math.max(sql.lastIndexOf(`'public.${t.name}'`), sql.lastIndexOf(`'${t.name}'`));
      assert.ok(created >= 0 && secured > created, `${t.name}: secured before it exists`);
    }
    for (const n of [...TENANT_MADE.keys(), ...GLOBAL_MADE.keys()]) assert.ok(table(n), `a helper is called for ${n}, which is not created`);
  });

  test('a tenant table: org_id not null, defaulting to the request\'s workspace, referencing cv_orgs with ON DELETE CASCADE', () => {
    for (const name of TENANT_TABLES) {
      const cols = table(name).body.split('\n').map((l) => l.trim());
      const org = cols.filter((l) => /^org_id\s/.test(l));
      assert.equal(org.length, 1, `${name}: one org_id column`);
      assert.match(org[0], /^org_id uuid not null default cv_private\.ctx_org\(\) references public\.cv_orgs\(id\) on delete cascade,?$/, `${name}.org_id`);
    }
    // global tables that belong to one workspace go with it too
    assert.match(table('cv_accounts').body, /\n\s*org_id uuid not null references public\.cv_orgs\(id\) on delete cascade,/);
    assert.match(table('cv_invites').body, /\n\s*org_id uuid not null references public\.cv_orgs\(id\) on delete cascade,/);
    assert.match(table('cv_setup').body, /\n\s*org_id uuid references public\.cv_orgs\(id\) on delete cascade,/);
    for (const name of GLOBAL_TABLES) assert.ok(!/default cv_private\.ctx_org\(\)/.test(table(name).body), `${name}: a global table never takes its workspace from the request`);
  });

  test('upsert targets on tenant tables start with org_id (lib/db.js rewrites on_conflict=k to org_id,k)', () => {
    const keysOf = (name) => {
      const t = table(name);
      const sets = [...t.body.matchAll(/(?:primary key|unique)\s*\(([^)]+)\)/g)].map((m) => m[1].split(',').map((c) => c.trim()).join(','));
      for (const m of t.body.matchAll(/^\s*([a-z_0-9]+)\s[^\n]*?\b(?:primary key|unique)\b(?!\s*\()/gm)) sets.push(m[1]);
      return sets;
    };
    const used = new Map(); // table -> Set of onConflict strings in lib/
    const lib = path.join(ROOT, 'lib');
    for (const f of fs.readdirSync(lib, { recursive: true }).map(String).filter((n) => n.endsWith('.js'))) {
      const src = fs.readFileSync(path.join(lib, f), 'utf8');
      for (const m of src.matchAll(/db\.insert\(\s*'(cv_[a-z0-9_]+)'[\s\S]{0,400}?onConflict: '([^']+)'/g)) {
        if (!used.has(m[1])) used.set(m[1], new Set());
        used.get(m[1]).add(m[2]);
      }
    }
    assert.ok(used.size >= 5, `upsert scan found ${used.size} tables`);
    for (const [name, targets] of used) {
      for (const target of targets) {
        const want = isTenantTable(name) ? `org_id,${target}` : target;
        assert.ok(keysOf(name).includes(want), `${name}: on_conflict=${want} has no primary key / unique constraint (has: ${keysOf(name).join(' | ')})`);
      }
    }
    for (const name of TENANT_TABLES) {
      // a composite key of a tenant table always leads with the workspace
      for (const k of keysOf(name)) if (k.includes(',') && name !== 'cv_alerts') assert.ok(k.startsWith('org_id,'), `${name}: key (${k}) does not start with org_id`);
    }
  });
});

describe('schema: the owner, sign-in counters', () => {
  const sql = () => sqlOf('schema.sql');

  test('the owner is a stored column of cv_orgs, backfilled once from the earliest admin key that has an account', () => {
    assert.match(sql(), /alter table public\.cv_orgs add column if not exists owner_key_id uuid references public\.cv_keys\(id\) on delete set null;/);
    const backfill = /update public\.cv_orgs o\s+set owner_key_id = \(([\s\S]*?)\)\s+where o\.owner_key_id is null;/.exec(sql());
    assert.ok(backfill, 'the backfill touches only workspaces without an owner (safe to run again)');
    assert.match(backfill[1], /join public\.cv_accounts a on a\.key_id = k\.id and a\.org_id = k\.org_id/);
    assert.match(backfill[1], /where k\.org_id = o\.id and k\.role = 'admin'\s+order by k\.created_at asc, k\.id asc\s+limit 1/);
    // the code never works the owner out from key age or key status again
    for (const f of ['account.js', 'owner.js']) {
      const src = fs.readFileSync(path.join(ROOT, 'lib', f), 'utf8');
      assert.ok(!/role=eq\.admin&order=created_at\.asc/.test(src), `lib/${f} still derives a "first admin" from the oldest admin key`);
    }
    // cv_orgs is global: every read and write of the column is a commented system-mode call
    const owner = fs.readFileSync(path.join(ROOT, 'lib', 'owner.js'), 'utf8');
    const calls = [...owner.matchAll(/runAsSystem\(/g)].length;
    assert.ok(calls >= 3 && [...owner.matchAll(/\/\/ SYSTEM: /g)].length >= calls, 'each runAsSystem in lib/owner.js carries a // SYSTEM comment');
  });

  test('cv_login_hits: a global table of numbers, changed by one security-invoker function that the app may call', () => {
    assert.ok(GLOBAL_TABLES.has('cv_login_hits') && !TENANT_TABLES.includes('cv_login_hits'));
    assert.match(sql(), /create table if not exists public\.cv_login_hits \(\s+bucket text not null[^,]*,\s+win timestamptz not null,\s+n integer not null default 0 check \(n >= 0\),\s+primary key \(bucket, win\)\s+\);/);
    assert.match(sql(), /select cv_private\.make_global\('public\.cv_login_hits'\);/);
    assert.ok(RPC_ALLOW.has('cv_login_hit'));
    const fn = /create or replace function public\.cv_login_hit\(p_bucket text, p_win timestamptz, p_n integer\)([\s\S]*?)\$\$;?\s*\n\s*revoke/.exec(sql());
    assert.ok(fn, 'the function is there');
    assert.match(fn[1], /security invoker/);
    // one statement does the counting: insert ... on conflict do update ... returning (no read before the write)
    assert.match(fn[1], /insert into public\.cv_login_hits as h \(bucket, win, n\)\s+values \(p_bucket, p_win, greatest\(p_n, 0\)\)\s+on conflict \(bucket, win\)\s+do update set n = greatest\(0, least\(h\.n \+ p_n, 2000000000\)\)\s+returning h\.n into v_n;/);
    assert.ok(!/select\s+n\s+from public\.cv_login_hits/i.test(fn[1]), 'no read-then-write');
    assert.match(sql(), /revoke all on function public\.cv_login_hit\(text, timestamptz, integer\) from public, authenticated;\s+grant execute on function public\.cv_login_hit\(text, timestamptz, integer\) to anon;/);
  });

  test('sign-in attempts written before this file (addresses and e-mails in clear) are removed; accounts get the two new columns', () => {
    assert.match(sql(), /delete from public\.cv_login_attempts\s+where ip ~ '\[\.:\]' or ident like '%@%'/);
    assert.match(sql(), /alter table public\.cv_accounts add column if not exists known_ips jsonb not null default '\[\]'::jsonb;/);
    assert.match(sql(), /alter table public\.cv_accounts add column if not exists recovery_changed_at timestamptz;/);
    const authSrc = fs.readFileSync(path.join(ROOT, 'lib', 'auth.js'), 'utf8');
    assert.match(authSrc, /db\.insert\('cv_login_attempts', \{ ip: ipTag\(ip\), ident: identTag\(ident\)/, 'the app stores keyed hashes only');
  });
});

describe('schema: the assistant (notes and chat messages)', () => {
  const sql = () => sqlOf('schema.sql');

  test('cv_kb_chunks: a global table that is NOT shared-read, searched through one security-invoker function', () => {
    assert.ok(GLOBAL_TABLES.has('cv_kb_chunks') && !TENANT_TABLES.includes('cv_kb_chunks') && !SHARED_READ_TABLES.has('cv_kb_chunks'));
    assert.match(sql(), /select cv_private\.make_global\('public\.cv_kb_chunks'\);/, 'no second argument: a workspace cannot read the notes');
    const body = table('cv_kb_chunks').body;
    assert.match(body, /\n\s*id bigint primary key,/);
    assert.match(body, /\n\s*tags text\[\] not null default '\{\}',/);
    assert.match(body, /fts tsvector generated always as \(to_tsvector\('simple', coalesce\(title, ''\) \|\| ' ' \|\| coalesce\(text, ''\)\)\) stored/);
    assert.ok(!/org_id/.test(body), 'the notes belong to no workspace');
    assert.match(sql(), /create index if not exists cv_kb_chunks_fts on public\.cv_kb_chunks using gin \(fts\);/);
    assert.ok(RPC_ALLOW.has('cv_kb_search'));
    const fn = /create or replace function public\.cv_kb_search\(p_q text, p_n integer\)([\s\S]*?)\$\$;/.exec(sql());
    assert.ok(fn, 'the function is there');
    assert.match(fn[1], /returns table \(id bigint, title text, text text, rank real\)/);
    assert.match(fn[1], /security invoker/);
    assert.match(fn[1], /\bstable\b/, 'it reads only');
    assert.match(fn[1], /websearch_to_tsquery\('simple', left\(coalesce\(p_q, ''\), 400\)\)/);
    assert.match(fn[1], /limit greatest\(1, least\(coalesce\(p_n, 6\), 8\)\);/);
    assert.ok(!/\b(insert|update|delete)\b/.test(fn[1]), 'no write');
    assert.match(sql(), /revoke all on function public\.cv_kb_search\(text, integer\) from public, authenticated;\s+grant execute on function public\.cv_kb_search\(text, integer\) to anon;/);
    // the app calls it in system mode only, with the reason written down
    const src = fs.readFileSync(path.join(ROOT, 'lib', 'assistant.js'), 'utf8');
    assert.match(src, /\/\/ SYSTEM: cv_kb_chunks is a global table[^\n]*\n[^\n]*\n\s*lists = await runAsSystem\(\(\) => Promise\.all\(queries\.map\(\(q\) => db\.rpc\('cv_kb_search'/);
    assert.equal([...src.matchAll(/db\.rpc\(/g)].length, 1);
  });

  test('cv_chat_msgs: a tenant table with the documented columns; the file ends by telling PostgREST', () => {
    assert.ok(TENANT_TABLES.includes('cv_chat_msgs') && !GLOBAL_TABLES.has('cv_chat_msgs'));
    assert.match(sql(), /select cv_private\.make_tenant\('public\.cv_chat_msgs'\);/);
    const cols = table('cv_chat_msgs').body.split('\n').map((l) => l.trim().split(' ').slice(0, 2).join(' ').replace(/,$/, '')).filter(Boolean);
    assert.deepEqual(cols, ['id bigint', 'org_id uuid', 'key_id uuid', 'key_name text', 'thread_id uuid', 'at timestamptz', 'question text', 'answer text', 'chunk_ids bigint[]', 'usage jsonb', 'ms integer', 'ok boolean', 'source text', 'model text']);
    assert.match(table('cv_chat_msgs').body, /id bigint generated by default as identity primary key,/);
    assert.match(table('cv_chat_msgs').body, /source text check \(source is null or source in \('own'\)\),/);
    assert.match(sql().trim(), /notify pgrst, 'reload schema';$/);
    assert.equal([...sql().matchAll(/notify pgrst/g)].length, 1, 'PostgREST is told once, at the very end');
    assert.ok(BACKUP_TABLES.includes('cv_chat_msgs') && BACKUP_EXCLUDED.includes('cv_kb_chunks') && !GLOBAL_BACKUP_TABLES.includes('cv_kb_chunks'));
    assert.ok(exportTables().includes('cv_chat_msgs'), 'a workspace\'s export holds its own chats');
  });
});

describe('schema: the self-host edition', () => {
  test('first-run setup: cv_setup holds at most one row, global, and goes with the workspace it made', () => {
    assert.ok(GLOBAL_TABLES.has('cv_setup') && !TENANT_TABLES.includes('cv_setup') && !SHARED_READ_TABLES.has('cv_setup'));
    const body = table('cv_setup').body;
    assert.match(body, /\n\s*id int primary key default 1 check \(id = 1\),/, 'the primary key is what makes a second setup impossible');
    assert.match(sqlOf('schema.sql'), /select cv_private\.make_global\('public\.cv_setup'\);/);
    assert.ok(BACKUP_EXCLUDED.includes('cv_setup'));
  });

  test('one-time links always belong to a workspace: there is no link that creates a workspace', () => {
    const body = table('cv_invites').body;
    assert.match(body, /kind text not null check \(kind in \('member', 'reset'\)\),/);
    assert.ok(!/'workspace'/.test(body));
  });

  test('nothing of an operator console is in the schema: no such table, column, function or word', () => {
    const raw = fs.readFileSync(path.join(ROOT, 'schema.sql'), 'utf8');
    for (const word of ['vendor', 'operator', 'traffic', 'ai_log', 'is_vendor', 'cv_vendor_audit', 'cv_traffic', 'cv_ai_log']) assert.ok(!raw.toLowerCase().includes(word), `schema.sql still says "${word}"`);
    for (const t of TABLES) assert.ok(!/vendor|traffic|ai_log/.test(t.name), t.name);
    assert.ok(!/\bis_vendor\b/.test(table('cv_accounts').body));
  });
});

describe('schema: what the app\'s database role can reach', () => {
  const fnDefs = [...ALL_SQL.matchAll(/create\s+(or\s+replace\s+)?function\s+([a-z_]+)\.([a-z_0-9]+)\s*\(([^)]*)\)([\s\S]*?)\bas\s+\$\$/g)].map((m) => ({ replace: Boolean(m[1]), schema: m[2], name: m[3], args: m[4], head: m[5] }));

  test('functions: the only ones in public are those of RPC_ALLOW, security invoker, executable by anon and nobody else', () => {
    assert.ok(fnDefs.length >= 8, `only ${fnDefs.length} functions parsed`);
    const pub = fnDefs.filter((f) => f.schema === 'public');
    assert.deepEqual(pub.map((f) => f.name).sort(), [...RPC_ALLOW].sort(), 'PostgREST exposes every function of schema public: each one is in RPC_ALLOW, and each RPC_ALLOW name exists');
    for (const f of pub) {
      assert.match(f.head, /\bsecurity invoker\b/, `public.${f.name} must be SECURITY INVOKER (row-level security applies to the caller)`);
      assert.match(f.head, /set search_path = ''/, `public.${f.name}: search_path`);
      const sig = `public\\.${f.name}\\(([a-z ,]+)\\)`;
      assert.match(ALL_SQL, new RegExp(`revoke all on function ${sig} from public, authenticated;`), `public.${f.name}: revoke from public, authenticated`);
      assert.match(ALL_SQL, new RegExp(`grant execute on function ${sig} to anon;`), `public.${f.name}: grant to anon`);
    }
    for (const f of fnDefs) {
      assert.ok(f.replace, `${f.schema}.${f.name}: create OR REPLACE (the file must run twice)`);
      assert.match(f.head, /set search_path = ''/, `${f.schema}.${f.name}: search_path`);
      assert.ok(f.schema === 'public' || f.schema === 'cv_private', `${f.schema}.${f.name}`);
    }
    // security definer only where the secret table is read, never on something that takes a table name
    assert.deepEqual(fnDefs.filter((f) => /security definer/.test(f.head)).map((f) => f.name).sort(), ['ctx_ok', 'ctx_org', 'ctx_system']);
  });

  test('grants to anon: the four context helpers, the RPC functions, table rights through the two helpers, sequences; nothing else', () => {
    const grants = [...ALL_SQL.matchAll(/\bgrant\s+([^;]+?)\s+to\s+([a-z_, ]+);/g)].map((m) => `${m[1].replace(/\s+/g, ' ')} -> ${m[2].trim()}`);
    const expected = new Set([
      'usage on schema cv_private -> anon',
      'execute on function cv_private.hdr(text), cv_private.ctx_ok(), cv_private.ctx_org(), cv_private.ctx_system() -> anon',
      'usage, select on all sequences in schema public -> anon',
      ...[...RPC_ALLOW].map((f) => `execute on function public.${f}(${f === 'cv_kb_search' ? 'text, integer' : 'text, timestamptz, integer'}) -> anon`),
    ]);
    for (const g of grants) assert.ok(expected.has(g), `unexpected grant: ${g}`);
    for (const e of expected) assert.ok(grants.includes(e), `missing grant: ${e}`);
    // table rights are granted in exactly two places, both inside the helpers, both to anon only
    const inHelpers = [...ALL_SQL.matchAll(/execute format\('grant ([^']+)', tbl\)/g)].map((m) => m[1]);
    assert.deepEqual(inHelpers, ['select, insert, update, delete on %s to anon', 'select, insert, update, delete on %s to anon']);
    assert.ok(!/\bto\s+(authenticated|public|service_role)\b/.test(ALL_SQL.replace(/revoke[^;]+;/g, '')), 'no grant to any other role');
    // policies exist only for role anon, and only the helpers create them
    const policies = [...ALL_SQL.matchAll(/create policy (\w+) on ([^\s]+) for (\w+) to (\w+)/g)].map((m) => [m[1], m[2], m[3], m[4]].join(' '));
    assert.deepEqual(policies.sort(), ['cv_read %s select anon', 'cv_system %s all anon', 'cv_system %s all anon', 'cv_tenant %s all anon']);
    // helpers that take a table name, and the trigger function, are not callable by the app's role
    assert.match(ALL_SQL, /revoke all on function cv_private\.make_tenant\(regclass\), cv_private\.make_global\(regclass, boolean\) from public, anon, authenticated;/);
    assert.match(ALL_SQL, /revoke all on function cv_private\.finance_entry_same_org\(\) from public, anon, authenticated;/);
    assert.match(ALL_SQL, /revoke all on cv_private\.app_secret from public, anon, authenticated;/);
  });

  test('every file can be run again: if not exists, or replace, drop-then-create; nothing refers to a later file', () => {
    const seen = new Set(); // tables created so far, in file order
    for (const f of FILES) {
      const sql = sqlOf(f);
      for (const t of tablesOf(f)) assert.ok(t.ifNotExists, `${f}: create table ${t.name} without IF NOT EXISTS`);
      assert.ok(!/create\s+(unique\s+)?index\s+(?!if\s+not\s+exists)/.test(sql), `${f}: create index without IF NOT EXISTS`);
      assert.ok(!/create\s+function/.test(sql), `${f}: create function without OR REPLACE`);
      assert.ok(!/create\s+schema\s+(?!if\s+not\s+exists)/.test(sql), `${f}: create schema without IF NOT EXISTS`);
      for (const m of sql.matchAll(/create\s+trigger\s+(\w+)\s+[\s\S]*?\bon\s+(public\.cv_[a-z0-9_]+)/g)) {
        const drop = sql.indexOf(`drop trigger if exists ${m[1]} on ${m[2]};`);
        assert.ok(drop >= 0 && drop < m.index, `${f}: trigger ${m[1]} is not dropped first`);
      }
      for (const m of sql.matchAll(/alter\s+table\s+\S+\s+add\s+constraint/g)) {
        const block = sql.slice(sql.lastIndexOf('do $$', m.index), sql.indexOf('end $$', m.index));
        assert.match(block, /exception when duplicate_object then null/, `${f}: add constraint outside a duplicate_object block`);
      }
      for (const m of sql.matchAll(/create policy/g)) assert.ok(sql.lastIndexOf('drop policy if exists', m.index) >= 0, `${f}: create policy without a drop before it`);
      // a table may only reference tables of this file (anywhere in it for the deferred alter table) or an earlier one
      const here = new Set(tablesOf(f).map((t) => t.name));
      let before = new Set(seen);
      for (const t of tablesOf(f)) {
        for (const r of t.body.matchAll(/references\s+public\.(cv_[a-z0-9_]+)/g)) assert.ok(before.has(r[1]) || r[1] === t.name, `${f}: ${t.name} references ${r[1]}, which is created later`);
        before.add(t.name);
      }
      for (const r of sql.matchAll(/\b(?:on|from|into|update|references)\s+public\.(cv_[a-z0-9_]+)/g)) assert.ok(seen.has(r[1]) || here.has(r[1]), `${f}: uses public.${r[1]}, which no file up to this one creates`);
      for (const r of sql.matchAll(/cv_private\.([a-z_]+)\(/g)) {
        const defined = FILES.slice(0, FILES.indexOf(f) + 1).some((g) => new RegExp(`create or replace function cv_private\\.${r[1]}\\(`).test(sqlOf(g)));
        assert.ok(defined, `${f}: cv_private.${r[1]}() is not defined in this file or an earlier one`);
      }
      for (const n of here) seen.add(n);
    }
  });
});

describe('schema: backups and exports', () => {
  test('lib/backup.js names every table exactly once, and a workspace\'s own backup holds tenant tables only', () => {
    assert.deepEqual([...ALL_TABLES].sort(), TABLES.map((t) => t.name).sort(), 'ALL_TABLES (lib/backup.js) and schema.sql differ');
    for (const t of BACKUP_TABLES) assert.ok(TENANT_TABLES.includes(t) && !GLOBAL_TABLES.has(t), `${t}: a global table in a workspace's backup`);
    for (const t of GLOBAL_BACKUP_TABLES) assert.ok(GLOBAL_TABLES.has(t), t);
    // counters and short-lived secrets stay out of every backup; the money book is in
    for (const t of ['cv_rate', 'cv_sessions', 'cv_invites', 'cv_login_attempts', 'cv_nexlev_pending']) assert.ok(BACKUP_EXCLUDED.includes(t), t);
    assert.ok(BACKUP_TABLES.includes('cv_finance_entries'));
    // every tenant table is either backed up or left out on purpose
    for (const t of TENANT_TABLES) assert.ok(BACKUP_TABLES.includes(t) || BACKUP_EXCLUDED.includes(t), `${t}: neither backed up nor excluded`);
  });

  test('the workspace export (lib/lifecycle.js) reads tenant tables only, with the money book and without the counters', () => {
    const tables = exportTables();
    for (const t of tables) assert.ok(TENANT_TABLES.includes(t), `${t}: not a tenant table`);
    assert.ok(tables.includes('cv_finance_entries') && tables.includes('cv_channels') && tables.includes('cv_gmails'));
    for (const t of ['cv_rate', 'cv_sessions', 'cv_nexlev_pending']) assert.ok(!tables.includes(t), t);
    assert.equal(new Set(tables).size, tables.length);
  });
});

describe('scripts/live-isolation.mjs covers the final schema', () => {
  const src = fs.readFileSync(path.join(ROOT, 'scripts', 'live-isolation.mjs'), 'utf8');
  const block = (name) => {
    const start = src.indexOf(`const ${name} = {`);
    assert.ok(start >= 0, name);
    return src.slice(start, src.indexOf('\n};', start));
  };

  test('a seed row for every tenant table and a tagged row for every global table', () => {
    const seeds = [...block('SEEDS').matchAll(/^  (cv_[a-z0-9_]+): \(/gm)].map((m) => m[1]);
    assert.deepEqual([...seeds].sort(), [...TENANT_TABLES].sort(), 'SEEDS and TENANT_TABLES differ');
    const globals = [...block('GLOBAL_SEEDS').matchAll(/^  (cv_[a-z0-9_]+): /gm)].map((m) => m[1]);
    assert.deepEqual([...globals].sort(), [...GLOBAL_TABLES].sort(), 'GLOBAL_SEEDS and GLOBAL_TABLES differ');
    // a seed may only use rows seeded before it (foreign keys)
    const order = new Map(seeds.map((t, i) => [t, i]));
    for (const m of block('SEEDS').matchAll(/^  (cv_[a-z0-9_]+): \(x\) => \(\{(.*)\}\),$/gm)) {
      for (const dep of m[2].matchAll(/x\.(cv_[a-z0-9_]+)/g)) assert.ok(order.get(dep[1]) < order.get(m[1]), `${m[1]} is seeded before ${dep[1]}`);
    }
    // what the task of the script is, by its own words: every group of checks is there
    for (const group of ['closed door', 'B reads A', 'B changes A', 'global', 'mixed headers', 'lib/db.js as B', 'cv_rate_hit', 'cv_login_hit', 'cv_kb_search', 'finance trigger', 'crypto', 'cleanup']) assert.ok(src.includes(`'${group}'`), `no "${group}" checks`);
    assert.match(src, /for \(const fn of RPC_ALLOW\)/, 'every allowed function is tried without the secret');
    assert.match(src, /process\.exit\(n\('FAIL'\) \? 1 : 0\)/);
    // the clean-up is in a finally block: it runs when a check throws
    assert.match(src, /\} finally \{\s*\/\/ 11\. clean up[\s\S]*db\.remove\('cv_orgs', `id=in\./);
  });

  test('it cannot run with a privileged key, a missing file or missing variables: exit 2 before any request', async () => {
    const { spawnSync } = await import('node:child_process');
    const os = await import('node:os');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cv-iso-'));
    const run = (lines, args = null) => {
      const file = path.join(dir, `${Math.random().toString(36).slice(2)}.env`);
      if (lines) fs.writeFileSync(file, lines.join('\n'));
      // the child's environment has none of the variables: only the file counts
      const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(SUPABASE_|DB_APP_SECRET|MASTER_KEY|KEY_PEPPER|SESSION_SECRET|CRON_SECRET)/.test(k)));
      const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'live-isolation.mjs'), ...(args || ['--env', file])], { env, cwd: dir, encoding: 'utf8', timeout: 20000 });
      return { code: r.status, out: `${r.stdout}${r.stderr}` };
    };
    try {
      const jwt = (role) => ['eyJhbGciOiJIUzI1NiJ9', Buffer.from(JSON.stringify({ role })).toString('base64url'), 'sig'].join('.');
      const secret = 's'.repeat(40);
      // port 9 on localhost: if a request were ever made it would fail at once, and the exit code would not be 2
      const url = 'SUPABASE_URL=http://127.0.0.1:9';
      const missingFile = run(null, ['--env', path.join(dir, 'nope.env')]);
      assert.deepEqual([missingFile.code, /no such file/.test(missingFile.out)], [2, true], missingFile.out);
      const noDefault = run(null, []); // default ./.env, and the working directory has none
      assert.deepEqual([noDefault.code, /SUPABASE_URL, SUPABASE_KEY, DB_APP_SECRET missing/.test(noDefault.out)], [2, true], noDefault.out);
      const missingVar = run([url, `SUPABASE_KEY=${jwt('anon')}`]);
      assert.deepEqual([missingVar.code, /DB_APP_SECRET missing/.test(missingVar.out)], [2, true], missingVar.out);
      for (const key of [jwt('service_role'), jwt('supabase_admin'), 'sb_' + 'secret_abcdefghijklmnop']) {
        const r = run([url, `SUPABASE_KEY=${key}`, `DB_APP_SECRET=${secret}`]);
        assert.deepEqual([r.code, /must be the anon \/ publishable key/.test(r.out)], [2, true], r.out);
        assert.ok(!r.out.includes(key), 'the key is never printed');
      }
      const shortSecret = run([url, `SUPABASE_KEY=${jwt('anon')}`, 'DB_APP_SECRET=short']);
      assert.deepEqual([shortSecret.code, /at least 32 characters/.test(shortSecret.out)], [2, true], shortSecret.out);
      assert.equal(run(null, ['--nope']).code, 2);
      for (const r of [missingFile, noDefault, missingVar, shortSecret]) assert.match(r.out, /Nothing was done\./);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
