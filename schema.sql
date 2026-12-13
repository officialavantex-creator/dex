-- schema.sql — the whole database of this app, from zero. Run it ONCE in the SQL editor of a NEW, EMPTY
-- Supabase project (Dashboard > SQL Editor > New query > paste the file > Run). It is safe to run again: every
-- statement is "create if not exists", "create or replace", "add column if not exists" or drop-then-create, so
-- an update of the app = run the new schema.sql again. It deletes no workspace data.
--
-- THE MODEL (who can see what is decided by Postgres, not by the app's query strings):
--   * The server talks to the database's REST API (PostgREST) as role `anon`, with the project's publishable
--     (anon) key. It never holds the service_role key, and this file grants nothing to any other role.
--   * Every table has row-level security ON. Without the app's secret every policy is false: the anon key
--     alone reads zero rows and writes nothing.
--   * Every request carries the header `x-cv-secret` (the app's DB_APP_SECRET; this database stores only its
--     sha256, in cv_private.app_secret) and EITHER `x-cv-org: <workspace uuid>` (workspace mode) OR
--     `x-cv-mode: system` (system mode).
--   * Tenant tables (cv_private.make_tenant): policy `org_id = ctx_org()` for read AND write; org_id defaults to
--     ctx_org() and references cv_orgs ON DELETE CASCADE (erasing a workspace erases everything of it).
--   * Global tables (cv_private.make_global): system mode only. One of them (cv_policy_pages: public YouTube
--     text) may also be read in workspace mode.
--   * System mode is used by the app only for: sign-in lookups, the first-run setup, joining by invite, password
--     resets, the scheduled jobs (which then work inside one workspace at a time), and the global tables.
--   * Functions the app may call through the API are in schema public, SECURITY INVOKER (row-level security
--     still applies), with execute granted to anon only: cv_rate_hit, cv_login_hit, cv_kb_search. Helper
--     functions live in schema cv_private, which the API does not expose.
--
-- AFTER RUNNING THIS FILE, store the hash of your DB_APP_SECRET (scripts/setup.mjs prints the exact statement):
--   insert into cv_private.app_secret (id, sha256_hex) values (1, '<sha256 hex of DB_APP_SECRET>')
--     on conflict (id) do update set sha256_hex = excluded.sha256_hex, rotated_at = now();
-- Until that row exists nothing can be read or written. Then prove the isolation on YOUR database:
--   node scripts/live-isolation.mjs --env .env

-- =====================================================================================================
-- 1. Core: the security helpers, workspaces, teams, keys, sessions, channels, Gmail pool, research, reviews
-- =====================================================================================================

create schema if not exists cv_private;
revoke all on schema cv_private from public;
grant usage on schema cv_private to anon;

create table if not exists cv_private.app_secret (
  id int primary key default 1 check (id = 1),
  sha256_hex text not null,
  rotated_at timestamptz not null default now()
);
revoke all on cv_private.app_secret from public, anon, authenticated;

create or replace function cv_private.hdr(name text) returns text
language sql stable set search_path = '' as $$
  select coalesce(nullif(current_setting('request.headers', true), '')::json ->> name, '');
$$;

create or replace function cv_private.ctx_ok() returns boolean
language sql stable security definer set search_path = '' as $$
  select coalesce(
    (select s.sha256_hex from cv_private.app_secret s where s.id = 1)
      = encode(sha256(convert_to(cv_private.hdr('x-cv-secret'), 'UTF8')), 'hex')
    and length(cv_private.hdr('x-cv-secret')) >= 32,
    false);
$$;

create or replace function cv_private.ctx_org() returns uuid
language sql stable security definer set search_path = '' as $$
  select case
    when cv_private.ctx_ok()
     and cv_private.hdr('x-cv-mode') <> 'system'
     and cv_private.hdr('x-cv-org') ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
    then cv_private.hdr('x-cv-org')::uuid end;
$$;

create or replace function cv_private.ctx_system() returns boolean
language sql stable security definer set search_path = '' as $$
  select cv_private.ctx_ok() and cv_private.hdr('x-cv-mode') = 'system' and cv_private.hdr('x-cv-org') = '';
$$;

revoke all on function cv_private.hdr(text), cv_private.ctx_ok(), cv_private.ctx_org(), cv_private.ctx_system() from public;
grant execute on function cv_private.hdr(text), cv_private.ctx_ok(), cv_private.ctx_org(), cv_private.ctx_system() to anon;

-- Turns a table with an org_id column into a tenant table.
create or replace function cv_private.make_tenant(tbl regclass) returns void
language plpgsql set search_path = '' as $$
begin
  execute format('alter table %s enable row level security', tbl);
  execute format('revoke all on %s from public, anon, authenticated', tbl);
  execute format('grant select, insert, update, delete on %s to anon', tbl);
  execute format('drop policy if exists cv_tenant on %s', tbl);
  execute format('create policy cv_tenant on %s for all to anon using (org_id = (select cv_private.ctx_org())) with check (org_id = (select cv_private.ctx_org()))', tbl);
  execute format('drop policy if exists cv_system on %s', tbl);
  execute format('create policy cv_system on %s for all to anon using ((select cv_private.ctx_system())) with check ((select cv_private.ctx_system()))', tbl);
  execute format('create index if not exists %I on %s (org_id)', replace(tbl::text, 'public.', '') || '_org', tbl);
end $$;

-- Global table: only system mode may read or write. `shared_read` lets any workspace read (public data only).
create or replace function cv_private.make_global(tbl regclass, shared_read boolean default false) returns void
language plpgsql set search_path = '' as $$
begin
  execute format('alter table %s enable row level security', tbl);
  execute format('revoke all on %s from public, anon, authenticated', tbl);
  execute format('grant select, insert, update, delete on %s to anon', tbl);
  execute format('drop policy if exists cv_system on %s', tbl);
  execute format('create policy cv_system on %s for all to anon using ((select cv_private.ctx_system())) with check ((select cv_private.ctx_system()))', tbl);
  execute format('drop policy if exists cv_read on %s', tbl);
  if shared_read then
    execute format('create policy cv_read on %s for select to anon using ((select cv_private.ctx_ok()))', tbl);
  end if;
end $$;
revoke all on function cv_private.make_tenant(regclass), cv_private.make_global(regclass, boolean) from public, anon, authenticated;

-- ---------------------------------------------------------------- workspaces
create table if not exists public.cv_orgs (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  status text not null default 'active' check (status in ('active', 'suspended', 'deleted')),
  plan text not null default 'pilot',
  limits jsonb not null default '{}'::jsonb,
  note text,
  created_at timestamptz not null default now(),
  suspended_at timestamptz,
  deleted_at timestamptz
);
select cv_private.make_global('public.cv_orgs');

-- ---------------------------------------------------------------- teams, keys, sessions
create table if not exists public.cv_teams (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null default cv_private.ctx_org() references public.cv_orgs(id) on delete cascade,
  name text not null,
  color text not null default '#64748B',
  lead text,
  created_at timestamptz not null default now(),
  sheet_file_id text,
  unique (org_id, name)
);

create table if not exists public.cv_keys (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null default cv_private.ctx_org() references public.cv_orgs(id) on delete cascade,
  name text not null,
  role text not null check (role in ('admin', 'team')),
  team_id uuid references public.cv_teams(id) on delete set null,
  key_hash text not null unique,
  key_last4 text not null,
  perms jsonb not null default '{"add": true, "edit": true, "delete": false, "reveal": true, "copy2fa": true}'::jsonb,
  expires_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz not null default now(),
  last_used_at timestamptz,
  last_used_ip text,
  last_used_city text,
  check (role = 'admin' or team_id is not null)
);

create table if not exists public.cv_sessions (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null default cv_private.ctx_org() references public.cv_orgs(id) on delete cascade,
  key_id uuid not null references public.cv_keys(id) on delete cascade,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  revoked_at timestamptz,
  ip text,
  ua text
);
create index if not exists cv_sessions_key on public.cv_sessions (key_id);

-- ---------------------------------------------------------------- gmails + channels
create table if not exists public.cv_gmails (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null default cv_private.ctx_org() references public.cv_orgs(id) on delete cascade,
  status text not null default 'free' check (status in ('free', 'assigned', 'in_use', 'kept', 'wasted', 'retired')),
  team_id uuid references public.cv_teams(id) on delete set null,
  channel_id uuid,
  email text not null,
  email_hint text,
  secrets text,
  has_2fa boolean not null default false,
  backup_left integer not null default 0,
  batch text,
  source text,
  notes text not null default '',
  waste_reason text,
  good_reason text,
  assigned_at timestamptz,
  used_at timestamptz,
  decided_at timestamptz,
  created_by uuid references public.cv_keys(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  orig_hashes jsonb not null default '{}'::jsonb,
  pw_changed boolean not null default false,
  totp_changed boolean not null default false,
  codes_changed boolean not null default false,
  recovery_changed boolean not null default false,
  secured_at timestamptz,
  sheet_ref jsonb,
  unique (org_id, email)
);
create index if not exists cv_gmails_team on public.cv_gmails (org_id, team_id, status);
create index if not exists cv_gmails_status on public.cv_gmails (org_id, status, created_at);

create table if not exists public.cv_channels (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null default cv_private.ctx_org() references public.cv_orgs(id) on delete cascade,
  team_id uuid references public.cv_teams(id) on delete set null,
  url text not null,
  yt_id text,
  handle text,
  title text not null default '',
  avatar text,
  banner text,
  niche text,
  status text not null default 'active' check (status in ('active', 'monetized', 'strike', 'sold', 'banned', 'paused')),
  subs bigint,
  views bigint,
  videos integer,
  last_upload_at timestamptz,
  recent jsonb not null default '[]'::jsonb,
  notes text not null default '',
  secrets text,
  gmail_hint text,
  has_2fa boolean not null default false,
  backup_left integer not null default 0,
  secrets_changed_at timestamptz,
  refreshed_at timestamptz,
  created_by uuid references public.cv_keys(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  gmail_id uuid references public.cv_gmails(id) on delete set null,
  archived_at timestamptz,
  archived_by uuid references public.cv_keys(id) on delete set null,
  archive_reason text,
  gmail_lc text,
  secrets_changed_by uuid references public.cv_keys(id) on delete set null,
  last_access_at timestamptz,
  last_access_by uuid references public.cv_keys(id) on delete set null,
  last_access_city text,
  sheet_ref jsonb,
  mon_state text check (mon_state in ('on', 'off')),
  mon_ads integer,
  mon_checked integer,
  mon_checked_at timestamptz,
  mon_since timestamptz,
  mon_off_streak integer not null default 0,
  mon_off_at timestamptz,
  mon_auto_at timestamptz,
  mon_src text,
  mon_nx_at timestamptz,
  review_level text,
  review_flag text,
  review_at timestamptz,
  wasted_at timestamptz,
  wasted_by uuid,
  wasted_by_name text,
  waste_reason text,
  unique (org_id, yt_id)
);
create index if not exists cv_channels_team on public.cv_channels (org_id, team_id);
create index if not exists cv_channels_archived on public.cv_channels (org_id, archived_at);
create index if not exists cv_channels_gmail_lc on public.cv_channels (org_id, gmail_lc);
do $$ begin
  alter table public.cv_gmails add constraint cv_gmails_channel_id_fkey foreign key (channel_id) references public.cv_channels(id) on delete set null;
exception when duplicate_object then null; end $$;

create table if not exists public.cv_channel_secret_history (
  id bigint generated by default as identity primary key,
  org_id uuid not null default cv_private.ctx_org() references public.cv_orgs(id) on delete cascade,
  channel_id uuid not null references public.cv_channels(id) on delete cascade,
  at timestamptz not null default now(),
  key_id uuid,
  key_name text,
  fields text[] not null default '{}',
  old_secrets text not null,
  restored_at timestamptz,
  restored_by uuid
);
create index if not exists cv_channel_secret_history_ch_idx on public.cv_channel_secret_history (channel_id, at desc);

create table if not exists public.cv_stats (
  org_id uuid not null default cv_private.ctx_org() references public.cv_orgs(id) on delete cascade,
  channel_id uuid not null references public.cv_channels(id) on delete cascade,
  day date not null,
  subs bigint,
  views bigint,
  videos integer,
  primary key (org_id, channel_id, day)
);
create index if not exists cv_stats_channel on public.cv_stats (channel_id, day);

create table if not exists public.cv_gmail_history (
  id bigint generated by default as identity primary key,
  org_id uuid not null default cv_private.ctx_org() references public.cv_orgs(id) on delete cascade,
  gmail_id uuid not null references public.cv_gmails(id) on delete cascade,
  at timestamptz not null default now(),
  key_id uuid references public.cv_keys(id) on delete set null,
  key_name text,
  fields text[] not null default '{}',
  old_secrets text
);
create index if not exists cv_gmail_history_g on public.cv_gmail_history (gmail_id, at desc);

create table if not exists public.cv_gmail_requests (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null default cv_private.ctx_org() references public.cv_orgs(id) on delete cascade,
  team_id uuid not null references public.cv_teams(id) on delete cascade,
  count integer not null check (count >= 1 and count <= 50),
  note text not null default '',
  status text not null default 'pending' check (status in ('pending', 'approved', 'partial', 'rejected', 'cancelled')),
  requested_by uuid references public.cv_keys(id) on delete set null,
  requested_by_name text,
  decided_by uuid references public.cv_keys(id) on delete set null,
  decided_by_name text,
  decided_at timestamptz,
  assigned integer not null default 0,
  reject_reason text,
  created_at timestamptz not null default now()
);
create index if not exists cv_gmail_requests_s on public.cv_gmail_requests (org_id, status, created_at);

create table if not exists public.cv_alerts (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null default cv_private.ctx_org() references public.cv_orgs(id) on delete cascade,
  channel_id uuid not null references public.cv_channels(id) on delete cascade,
  kind text not null,
  severity text not null default 'warn' check (severity in ('info', 'warn', 'danger')),
  message text not null,
  created_at timestamptz not null default now(),
  handled_at timestamptz,
  unique (channel_id, kind, handled_at)
);

create table if not exists public.cv_settings (
  org_id uuid not null default cv_private.ctx_org() references public.cv_orgs(id) on delete cascade,
  k text not null,
  v jsonb not null,
  primary key (org_id, k)
);

create table if not exists public.cv_activity (
  id bigint generated by default as identity primary key,
  org_id uuid not null default cv_private.ctx_org() references public.cv_orgs(id) on delete cascade,
  at timestamptz not null default now(),
  key_id uuid references public.cv_keys(id) on delete set null,
  key_name text,
  team_id uuid,
  action text not null,
  channel_id uuid,
  channel_title text,
  ip text,
  city text,
  ua text,
  detail text
);
create index if not exists cv_activity_at on public.cv_activity (org_id, at desc);
create index if not exists cv_activity_ip_action on public.cv_activity (ip, action, at desc);

create table if not exists public.cv_celebrate_seen (
  org_id uuid not null default cv_private.ctx_org() references public.cv_orgs(id) on delete cascade,
  key_id uuid not null references public.cv_keys(id) on delete cascade,
  channel_id uuid not null references public.cv_channels(id) on delete cascade,
  at timestamptz not null default now(),
  primary key (org_id, key_id, channel_id)
);

-- ---------------------------------------------------------------- research
create table if not exists public.cv_competitors (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null default cv_private.ctx_org() references public.cv_orgs(id) on delete cascade,
  niche text not null,
  url text not null,
  yt_id text,
  handle text,
  title text,
  avatar text,
  subs bigint,
  videos jsonb not null default '[]'::jsonb,
  refreshed_at timestamptz,
  error text,
  added_by text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index if not exists cv_competitors_niche_yt on public.cv_competitors (org_id, lower(niche), yt_id);

create table if not exists public.cv_research (
  org_id uuid not null default cv_private.ctx_org() references public.cv_orgs(id) on delete cascade,
  niche text not null,
  stats jsonb,
  brief jsonb,
  brief_at timestamptz,
  brief_error text,
  updated_at timestamptz not null default now(),
  label text,
  own_niches text[] not null default '{}',
  compare jsonb,
  plan jsonb,
  plan_at timestamptz,
  plan_error text,
  suggest jsonb,
  hooks jsonb,
  money jsonb,
  radar jsonb,
  topics jsonb,
  primary key (org_id, niche)
);

create table if not exists public.cv_research_own (
  org_id uuid not null default cv_private.ctx_org() references public.cv_orgs(id) on delete cascade,
  channel_id uuid not null references public.cv_channels(id) on delete cascade,
  videos jsonb not null default '[]'::jsonb,
  refreshed_at timestamptz,
  error text,
  primary key (org_id, channel_id)
);

create table if not exists public.cv_research_used (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null default cv_private.ctx_org() references public.cv_orgs(id) on delete cascade,
  niche text not null,
  title text not null,
  source text not null default 'copy',
  team_id uuid,
  by_name text,
  created_at timestamptz not null default now(),
  kind text,
  ref text,
  match jsonb
);
create unique index if not exists cv_research_used_uniq on public.cv_research_used
  (org_id, niche, lower(title), coalesce(team_id, '00000000-0000-0000-0000-000000000000'::uuid));
create index if not exists cv_research_used_niche on public.cv_research_used (org_id, niche, created_at desc);

-- ---------------------------------------------------------------- reviews
create table if not exists public.cv_reviews (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null default cv_private.ctx_org() references public.cv_orgs(id) on delete cascade,
  ref text not null,
  cid text,
  title text,
  team_id uuid,
  status text not null default 'running',
  channel jsonb,
  videos jsonb,
  popular_count integer,
  sample jsonb,
  evidence jsonb,
  level text,
  percent integer,
  error text,
  by_key uuid,
  by_name text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  auto boolean not null default false,
  channel_id uuid references public.cv_channels(id) on delete set null,
  auto_tries integer not null default 0,
  auto_day text
);
create index if not exists cv_reviews_created on public.cv_reviews (org_id, created_at desc);
create index if not exists cv_reviews_channel_idx on public.cv_reviews (channel_id, created_at desc);

create table if not exists public.cv_review_facts (
  org_id uuid not null default cv_private.ctx_org() references public.cv_orgs(id) on delete cascade,
  review_id uuid not null references public.cv_reviews(id) on delete cascade,
  vid text not null,
  fact jsonb not null,
  ok boolean not null default true,
  created_at timestamptz not null default now(),
  primary key (org_id, review_id, vid)
);

-- ---------------------------------------------------------------- integrations (each workspace's own keys)
create table if not exists public.cv_ai_keys (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null default cv_private.ctx_org() references public.cv_orgs(id) on delete cascade,
  provider text not null default 'gemini',
  label text,
  enc text not null,
  last4 text not null,
  status text not null default 'ok' check (status in ('ok', 'billing', 'quota', 'invalid')),
  status_at timestamptz,
  status_note text,
  used_at timestamptz,
  uses integer not null default 0,
  created_by uuid,
  created_at timestamptz default now()
);

create table if not exists public.cv_nexlev_accounts (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null default cv_private.ctx_org() references public.cv_orgs(id) on delete cascade,
  key_id uuid,
  team_id uuid,
  name text,
  email text,
  tokens text not null,
  expires_at timestamptz,
  used jsonb not null default '[]'::jsonb,
  limit_until timestamptz,
  status text not null default 'ok',
  error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  tool_limits jsonb not null default '{}'::jsonb,
  client_origin text
);

create table if not exists public.cv_nexlev_pending (
  state text primary key,
  org_id uuid not null default cv_private.ctx_org() references public.cv_orgs(id) on delete cascade,
  verifier text not null,
  key_id uuid,
  origin text not null,
  created_at timestamptz not null default now()
);

-- One NexLev OAuth client per app origin (deployment-wide, holds no customer data).
create table if not exists public.cv_nexlev_clients (
  origin text primary key,
  client_id text not null,
  client_secret text,
  created_at timestamptz not null default now()
);

-- Public YouTube policy pages (same for every workspace): any workspace reads, only system writes.
create table if not exists public.cv_policy_pages (
  url text primary key,
  title text,
  hash text,
  text text,
  checked_at timestamptz,
  changed_at timestamptz,
  prev_text text,
  summary text,
  error text
);

-- ---------------------------------------------------------------- RLS on everything
do $$
declare t text;
begin
  foreach t in array array[
    'cv_teams','cv_keys','cv_sessions','cv_gmails','cv_channels','cv_channel_secret_history',
    'cv_stats','cv_gmail_history','cv_gmail_requests','cv_alerts','cv_settings','cv_activity','cv_celebrate_seen',
    'cv_competitors','cv_research','cv_research_own','cv_research_used','cv_reviews','cv_review_facts',
    'cv_ai_keys','cv_nexlev_accounts','cv_nexlev_pending'
  ] loop
    perform cv_private.make_tenant(('public.' || t)::regclass);
  end loop;
end $$;
select cv_private.make_global('public.cv_nexlev_clients');
select cv_private.make_global('public.cv_policy_pages', true);

-- identity columns: anon needs the sequences
grant usage, select on all sequences in schema public to anon;

-- =====================================================================================================
-- 2. Sign-in attempts
-- =====================================================================================================

create table if not exists public.cv_login_attempts (
  id bigint generated by default as identity primary key,
  ip text,
  ident text,
  ok boolean not null default false,
  at timestamptz not null default now()
);
create index if not exists cv_login_attempts_ip_at on public.cv_login_attempts (ip, at desc);
create index if not exists cv_login_attempts_at on public.cv_login_attempts (at);
select cv_private.make_global('public.cv_login_attempts');

-- identity column: anon needs the sequence
grant usage, select on all sequences in schema public to anon;

-- =====================================================================================================
-- 3. Accounts (e-mail + password), one-time links, the first-run setup slot
-- =====================================================================================================

create table if not exists public.cv_accounts (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.cv_orgs(id) on delete cascade,
  -- the cv_keys row this person acts as (role, team, perms live there). Its key_hash is random filler
  -- ('account:<hex>'): no raw access key exists for it.
  key_id uuid not null references public.cv_keys(id) on delete cascade,
  email_lc text not null check (email_lc = lower(email_lc) and char_length(email_lc) between 3 and 190),
  name text not null check (char_length(name) between 1 and 60),
  pw_hash text not null,
  recovery_hash text,
  created_at timestamptz not null default now(),
  last_login_at timestamptz,
  disabled_at timestamptz,
  pw_changed_at timestamptz,
  constraint cv_accounts_email_lc_key unique (email_lc),
  constraint cv_accounts_key_id_key unique (key_id)
);
create index if not exists cv_accounts_org on public.cv_accounts (org_id);
select cv_private.make_global('public.cv_accounts');

-- One-time links. kind: 'member' = may join org_id with role / team_id / perms, 'reset' = may set a new password
-- for account_id (made by a workspace admin). Both belong to a workspace.
create table if not exists public.cv_invites (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('member', 'reset')),
  token_hash text not null,
  org_id uuid not null references public.cv_orgs(id) on delete cascade,
  team_id uuid references public.cv_teams(id) on delete cascade,
  role text check (role in ('admin', 'team')),
  perms jsonb not null default '{}'::jsonb,
  email_lc text check (email_lc is null or email_lc = lower(email_lc)),
  account_id uuid references public.cv_accounts(id) on delete cascade,
  note text,
  created_by uuid references public.cv_keys(id) on delete cascade,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  used_at timestamptz,
  used_by uuid references public.cv_accounts(id) on delete set null,
  constraint cv_invites_token_hash_key unique (token_hash),
  constraint cv_invites_member check (kind <> 'member' or (role is not null and created_by is not null and (role = 'admin' or team_id is not null))),
  constraint cv_invites_reset check (kind <> 'reset' or (account_id is not null and created_by is not null)),
  constraint cv_invites_life check (expires_at <= created_at + interval '31 days')
);
create index if not exists cv_invites_org on public.cv_invites (org_id, kind, created_at desc);
create index if not exists cv_invites_account on public.cv_invites (account_id);
create index if not exists cv_invites_expires on public.cv_invites (expires_at);
select cv_private.make_global('public.cv_invites');

-- The per-e-mail lockout counts failed attempts by what was tried (an earlier section indexes ip and at only).
create index if not exists cv_login_attempts_ident_at on public.cv_login_attempts (ident, at desc);

-- ---------------------------------------------------------------- first-run setup
-- The slot of the first-run setup (lib/account.js claimSetup): at most ONE row, id = 1. The primary key is what
-- makes two setups at the same moment impossible: the second insert fails. org_id names the workspace the setup
-- made; the row goes with that workspace (on delete cascade), so an install whose workspace was erased can be
-- set up again. GLOBAL: system mode only.
create table if not exists public.cv_setup (
  id int primary key default 1 check (id = 1),
  org_id uuid references public.cv_orgs(id) on delete cascade,
  at timestamptz not null default now()
);
select cv_private.make_global('public.cv_setup');

-- =====================================================================================================
-- 4. Finances
-- =====================================================================================================

create table if not exists public.cv_finance_entries (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null default cv_private.ctx_org() references public.cv_orgs(id) on delete cascade,
  kind text not null check (kind in ('income', 'expense')),
  amount numeric(14,2) not null check (amount > 0),
  day date not null,
  category text not null check (char_length(category) between 1 and 40),
  channel_id uuid references public.cv_channels(id) on delete set null,
  team_id uuid references public.cv_teams(id) on delete set null,
  note text not null default '' check (char_length(note) <= 300),
  created_by uuid references public.cv_keys(id) on delete set null,
  created_by_name text,
  created_at timestamptz not null default now(),
  updated_at timestamptz,
  deleted_at timestamptz,
  deleted_by_name text
);

-- month / year / export reads: live entries of one workspace by day
create index if not exists cv_finance_entries_day on public.cv_finance_entries (org_id, day desc, created_at desc) where deleted_at is null;
-- the "recently deleted" list
create index if not exists cv_finance_entries_deleted on public.cv_finance_entries (org_id, deleted_at desc) where deleted_at is not null;
-- foreign keys (on delete set null scans these)
create index if not exists cv_finance_entries_channel on public.cv_finance_entries (channel_id) where channel_id is not null;
create index if not exists cv_finance_entries_team on public.cv_finance_entries (team_id) where team_id is not null;

select cv_private.make_tenant('public.cv_finance_entries');   -- RLS + grants + org index

-- Second lock behind the app's own check (lib/finance.js ownChannel / ownTeam): an entry can only point at a
-- channel or a team of its OWN workspace. A plain foreign key would accept any id that exists, and foreign keys
-- are checked without row-level security, so without this a forged id could tie an entry to another
-- workspace's channel. SECURITY INVOKER on purpose: in workspace mode row-level security already hides every
-- other workspace's channels and teams from the lookup; in system mode the org_id comparison does the work.
-- (When a channel or team is deleted, its ON DELETE SET NULL runs this trigger too, as the table's owner: the
-- column that is being emptied is null by then and the other one still points at a row of the same workspace.)
create or replace function cv_private.finance_entry_same_org() returns trigger
language plpgsql set search_path = '' as $$
begin
  if new.channel_id is not null and not exists (
    select 1 from public.cv_channels c where c.id = new.channel_id and c.org_id = new.org_id
  ) then
    raise exception 'cv_finance_entries: channel is not in this workspace' using errcode = '23503';
  end if;
  if new.team_id is not null and not exists (
    select 1 from public.cv_teams t where t.id = new.team_id and t.org_id = new.org_id
  ) then
    raise exception 'cv_finance_entries: team is not in this workspace' using errcode = '23503';
  end if;
  return new;
end $$;

-- A trigger function is never called by name; nobody needs EXECUTE on it (new functions get it for PUBLIC).
revoke all on function cv_private.finance_entry_same_org() from public, anon, authenticated;

drop trigger if exists cv_finance_entries_same_org on public.cv_finance_entries;
create trigger cv_finance_entries_same_org
  before insert or update of channel_id, team_id, org_id on public.cv_finance_entries
  for each row execute function cv_private.finance_entry_same_org();

-- =====================================================================================================
-- 5. Per-workspace counters (limits)
-- =====================================================================================================

-- ---------------------------------------------------------------- counters
-- One row per workspace, bucket and time window. Buckets (lib/limits.js):
--   'm:...'  short windows: request rate per key / per address / per workspace (1 minute), password re-checks
--   'd:...'  one UTC day: spend caps (ytFetchPerDay, reviewsPerDay, ...), workspace exports
-- It holds numbers only. No customer content, no address in clear (addresses are hashed by the app).
create table if not exists public.cv_rate (
  org_id uuid not null default cv_private.ctx_org() references public.cv_orgs(id) on delete cascade,
  bucket text not null check (length(bucket) between 1 and 120),
  win timestamptz not null,
  n integer not null default 0 check (n >= 0),
  primary key (org_id, bucket, win)
);
create index if not exists cv_rate_win on public.cv_rate (win);
select cv_private.make_tenant('public.cv_rate');

-- Adds p_n to the caller's counter and returns the new value, in one statement (two requests at the same moment
-- can never both read the old number). SECURITY INVOKER: row-level security applies, so it can only touch the
-- calling workspace; org_id comes from the column default (the x-cv-org header checked by cv_private.ctx_org()).
-- In system mode there is no workspace: the insert fails on the NOT NULL column, by design.
-- A negative p_n gives back what a refused request took (never below zero).
-- It also drops the same bucket's old windows, so a busy bucket never keeps more than a few rows.
create or replace function public.cv_rate_hit(p_bucket text, p_win timestamptz, p_n integer)
returns integer
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_n integer;
begin
  if p_bucket is null or length(p_bucket) < 1 or length(p_bucket) > 120 then
    raise exception 'cv_rate_hit: bad bucket' using errcode = '22023';
  end if;
  if p_win is null or p_n is null or p_n < -100000 or p_n > 100000 then
    raise exception 'cv_rate_hit: bad window or amount' using errcode = '22023';
  end if;

  insert into public.cv_rate as r (bucket, win, n)
  values (p_bucket, p_win, greatest(p_n, 0))
  on conflict (org_id, bucket, win)
  do update set n = greatest(0, least(r.n + p_n, 2000000000))
  returning r.n into v_n;

  delete from public.cv_rate o
  where o.org_id = (select cv_private.ctx_org())
    and o.bucket = p_bucket
    and o.win < p_win - (case when p_bucket like 'm:%' then interval '15 minutes' else interval '3 days' end);

  return v_n;
end $$;

revoke all on function public.cv_rate_hit(text, timestamptz, integer) from public, authenticated;
grant execute on function public.cv_rate_hit(text, timestamptz, integer) to anon;

-- identity column: anon needs the sequence
grant usage, select on all sequences in schema public to anon;

-- =====================================================================================================
-- 6. The workspace owner, atomic sign-in counters
-- =====================================================================================================

-- ---------------------------------------------------------------- the owner of a workspace
-- The cv_keys row of the person the workspace belongs to. Written once at the first-run setup and changed only by the
-- owner's own "transfer ownership" (lib/owner.js). It is never derived from "the oldest admin that is still
-- active": revoking or expiring a key can therefore not make somebody else the owner.
-- cv_orgs is a GLOBAL table: the app reads and writes this column in system mode only.
-- on delete set null: a workspace whose owner key row is gone has NO owner (nobody inherits it).
alter table public.cv_orgs add column if not exists owner_key_id uuid references public.cv_keys(id) on delete set null;

-- Backfill for workspaces made before this file: the earliest admin key that has an account.
-- Only rows without an owner are touched, so running the file again changes nothing.
update public.cv_orgs o
set owner_key_id = (
  select k.id
  from public.cv_keys k
  join public.cv_accounts a on a.key_id = k.id and a.org_id = k.org_id
  where k.org_id = o.id and k.role = 'admin'
  order by k.created_at asc, k.id asc
  limit 1
)
where o.owner_key_id is null;

-- ---------------------------------------------------------------- accounts: known addresses, recovery code age
-- known_ips: keyed hashes (HMAC with the deployment's pepper and the account id) of the last few addresses this
-- account signed in from. Never an address in clear. A correct password from one of them is not held back by
-- failed attempts that came from other addresses (lib/account.js).
alter table public.cv_accounts add column if not exists known_ips jsonb not null default '[]'::jsonb;
alter table public.cv_accounts add column if not exists recovery_changed_at timestamptz;

-- ---------------------------------------------------------------- sign-in counters (before anybody is signed in)
-- One row per bucket and time window. GLOBAL: a failed sign-in has no workspace. Buckets hold keyed hashes only
-- ('pe:<hash of e-mail + address>', 'em:<hash of e-mail>', 'ip:<hash of address>', ...): no e-mail, no address.
create table if not exists public.cv_login_hits (
  bucket text not null check (length(bucket) between 1 and 120),
  win timestamptz not null,
  n integer not null default 0 check (n >= 0),
  primary key (bucket, win)
);
create index if not exists cv_login_hits_win on public.cv_login_hits (win);
select cv_private.make_global('public.cv_login_hits');

-- Adds p_n to a sign-in counter and returns the new value, in ONE statement: N requests at the same moment get
-- N different numbers, so a limit checked against the answer cannot be passed by a parallel burst.
-- SECURITY INVOKER: row-level security applies. cv_login_hits is a global table, so the call works in system
-- mode only (x-cv-mode: system + the app secret); from a workspace, or without the secret, the insert is refused.
-- A negative p_n gives back what a successful sign-in reserved (never below zero).
-- It also drops the same bucket's old windows, so a busy bucket never keeps more than a few rows.
create or replace function public.cv_login_hit(p_bucket text, p_win timestamptz, p_n integer)
returns integer
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_n integer;
begin
  if p_bucket is null or length(p_bucket) < 1 or length(p_bucket) > 120 then
    raise exception 'cv_login_hit: bad bucket' using errcode = '22023';
  end if;
  if p_win is null or p_n is null or p_n < -100 or p_n > 100 then
    raise exception 'cv_login_hit: bad window or amount' using errcode = '22023';
  end if;

  insert into public.cv_login_hits as h (bucket, win, n)
  values (p_bucket, p_win, greatest(p_n, 0))
  on conflict (bucket, win)
  do update set n = greatest(0, least(h.n + p_n, 2000000000))
  returning h.n into v_n;

  delete from public.cv_login_hits o
  where o.bucket = p_bucket
    and o.win < p_win - interval '2 days';

  return v_n;
end $$;

revoke all on function public.cv_login_hit(text, timestamptz, integer) from public, authenticated;
grant execute on function public.cv_login_hit(text, timestamptz, integer) to anon;

-- ---------------------------------------------------------------- sign-in attempts: hashes only
-- cv_login_attempts.ip and .ident now hold keyed hashes (lib/auth.js). Rows written before this file carry an
-- address or an e-mail in clear; they are of no use after a day anyway, so they go now.
-- (A hash is hex, or a short class word followed by ':' and hex: it has no '.', no '@' and no second ':'.)
delete from public.cv_login_attempts
where ip ~ '[.:]' or ident like '%@%' or ident ~ '^email:[^:]*[^0-9a-f:]';

-- =====================================================================================================
-- 7. The assistant: notes (knowledge base) and chat messages
-- =====================================================================================================

-- ---------------------------------------------------------------- the notes (knowledge base)
-- One row per chunk of the install's own notes (empty until scripts/kb-load.mjs loads some). They hold NO workspace data.
-- GLOBAL and NOT shared-read: a workspace cannot read, list or change them through the API. Only the app, in
-- system mode, looks chunks up for an answer (cv_kb_search below) and only the loader writes them.
-- id is given by the loader (the position of the chunk in its file), not generated.
create table if not exists public.cv_kb_chunks (
  id bigint primary key,
  title text not null default '' check (length(title) <= 300),
  tags text[] not null default '{}',
  text text not null check (length(text) between 1 and 20000),
  fts tsvector generated always as (to_tsvector('simple', coalesce(title, '') || ' ' || coalesce(text, ''))) stored
);
create index if not exists cv_kb_chunks_fts on public.cv_kb_chunks using gin (fts);
select cv_private.make_global('public.cv_kb_chunks');
revoke truncate on public.cv_kb_chunks from anon;

-- The chunks that match a search text, best first, at most 8. SECURITY INVOKER: row-level security applies to
-- the caller, and cv_kb_chunks has a system-mode policy only, so a workspace caller (and a caller without the
-- secret) gets NO rows. The app calls it inside a system-mode block (lib/assistant.js).
-- websearch_to_tsquery never raises on user text ("quoted phrase", or, -word are understood, the rest is words).
create or replace function public.cv_kb_search(p_q text, p_n integer)
returns table (id bigint, title text, text text, rank real)
language sql
stable
security invoker
set search_path = ''
as $$
  select c.id, c.title, c.text, ts_rank(c.fts, q.tsq) as rank
  from public.cv_kb_chunks c
  cross join (select websearch_to_tsquery('simple', left(coalesce(p_q, ''), 400)) as tsq) q
  where c.fts @@ q.tsq
  order by 4 desc, 1 asc
  limit greatest(1, least(coalesce(p_n, 6), 8));
$$;

revoke all on function public.cv_kb_search(text, integer) from public, authenticated;
grant execute on function public.cv_kb_search(text, integer) to anon;

-- ---------------------------------------------------------------- chat messages
-- One row per question and its answer. TENANT: a workspace reads and writes only its own rows; the app shows a
-- person only the rows of their own key (lib/assistant.js). The question is redacted by the app before it is
-- stored. key_name is kept so the row still says who asked after the key is gone (key_id has no foreign key).
-- chunk_ids: which notes were given to the model. usage: the provider's token counts.
-- Rows older than CHAT_LOG_DAYS (default 365) are deleted by the daily housekeeping cron.
create table if not exists public.cv_chat_msgs (
  id bigint generated by default as identity primary key,
  org_id uuid not null default cv_private.ctx_org() references public.cv_orgs(id) on delete cascade,
  key_id uuid,
  key_name text,
  thread_id uuid not null,
  at timestamptz not null default now(),
  question text not null check (length(question) <= 4000),
  answer text,
  chunk_ids bigint[] not null default '{}',
  usage jsonb,
  ms integer check (ms is null or ms >= 0),
  ok boolean not null default false,
  source text check (source is null or source in ('own')),
  model text
);
create index if not exists cv_chat_msgs_thread on public.cv_chat_msgs (org_id, key_id, thread_id, at desc);
create index if not exists cv_chat_msgs_org_at on public.cv_chat_msgs (org_id, at desc);
create index if not exists cv_chat_msgs_at on public.cv_chat_msgs (at desc);
select cv_private.make_tenant('public.cv_chat_msgs');

-- identity column: anon needs the sequence
grant usage, select on all sequences in schema public to anon;

-- =====================================================================================================
-- 8. Finances 2: currencies, people, clients, repeating entries
-- =====================================================================================================

-- ---------- people the agency pays (editors, voice artists, writers) ----------
create table if not exists public.cv_finance_people (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null default cv_private.ctx_org() references public.cv_orgs(id) on delete cascade,
  name text not null check (char_length(name) between 1 and 60),
  role text not null default '' check (char_length(role) <= 40),
  pay numeric(14,2) check (pay is null or pay > 0),
  pay_currency text check (pay_currency is null or pay_currency ~ '^[A-Z]{3}$'),
  created_at timestamptz not null default now(),
  updated_at timestamptz,
  archived_at timestamptz
);
-- one live person per name in a workspace (the app answers 409 name_taken before this is reached)
create unique index if not exists cv_finance_people_name on public.cv_finance_people (org_id, lower(name)) where archived_at is null;
select cv_private.make_tenant('public.cv_finance_people');   -- RLS + grants + org index

-- ---------- clients the agency works for ----------
create table if not exists public.cv_finance_clients (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null default cv_private.ctx_org() references public.cv_orgs(id) on delete cascade,
  name text not null check (char_length(name) between 1 and 60),
  created_at timestamptz not null default now(),
  updated_at timestamptz,
  archived_at timestamptz
);
create unique index if not exists cv_finance_clients_name on public.cv_finance_clients (org_id, lower(name)) where archived_at is null;
select cv_private.make_tenant('public.cv_finance_clients');   -- RLS + grants + org index

-- ---------- repeats: a saved entry that adds itself every month ----------
create table if not exists public.cv_finance_repeats (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null default cv_private.ctx_org() references public.cv_orgs(id) on delete cascade,
  kind text not null check (kind in ('income', 'expense')),
  amount numeric(14,2) not null check (amount > 0),
  currency text not null check (currency ~ '^[A-Z]{3}$'),
  category text not null check (char_length(category) between 1 and 40),
  channel_id uuid references public.cv_channels(id) on delete set null,
  client_id uuid references public.cv_finance_clients(id) on delete set null,
  person_id uuid references public.cv_finance_people(id) on delete set null,
  note text not null default '' check (char_length(note) <= 300),
  day_of_month smallint not null check (day_of_month between 1 and 31),
  pending boolean not null default false,
  active boolean not null default true,
  start_month text not null check (start_month ~ '^[0-9]{4}-[0-9]{2}$'),
  last_generated_month text check (last_generated_month is null or last_generated_month ~ '^[0-9]{4}-[0-9]{2}$'),
  created_by_name text,
  created_at timestamptz not null default now(),
  updated_at timestamptz
);
create index if not exists cv_finance_repeats_channel on public.cv_finance_repeats (channel_id) where channel_id is not null;
create index if not exists cv_finance_repeats_client on public.cv_finance_repeats (client_id) where client_id is not null;
create index if not exists cv_finance_repeats_person on public.cv_finance_repeats (person_id) where person_id is not null;
select cv_private.make_tenant('public.cv_finance_repeats');   -- RLS + grants + org index

-- ---------- entries: the new columns ----------
alter table public.cv_finance_entries add column if not exists currency text;
alter table public.cv_finance_entries add column if not exists rate numeric(20,10) not null default 1;
alter table public.cv_finance_entries add column if not exists amount_main numeric(14,2);
alter table public.cv_finance_entries add column if not exists status text not null default 'paid';
alter table public.cv_finance_entries add column if not exists due_date date;
alter table public.cv_finance_entries add column if not exists person_id uuid references public.cv_finance_people(id) on delete set null;
alter table public.cv_finance_entries add column if not exists client_id uuid references public.cv_finance_clients(id) on delete set null;
alter table public.cv_finance_entries add column if not exists repeat_id uuid references public.cv_finance_repeats(id) on delete set null;
alter table public.cv_finance_entries add column if not exists repeat_month text;

-- Entries written before this file: paid, in the workspace's own currency (the one it chose, or the label the
-- old page showed when it never chose), rate 1. A workspace that has entries and never chose gets that label
-- saved as its setting, so nothing it sees changes.
insert into public.cv_settings (org_id, k, v)
  select distinct e.org_id, 'finance', jsonb_build_object('currency', 'USD')
  from public.cv_finance_entries e
  where not exists (select 1 from public.cv_settings s where s.org_id = e.org_id and s.k = 'finance')
  on conflict do nothing;
update public.cv_finance_entries e
  set currency = coalesce((select s.v->>'currency' from public.cv_settings s where s.org_id = e.org_id and s.k = 'finance' and (s.v->>'currency') ~ '^[A-Z]{3}$'), 'USD')
  where e.currency is null;
update public.cv_finance_entries set amount_main = amount where amount_main is null;

do $$ begin
  alter table public.cv_finance_entries add constraint cv_finance_entries_currency_ck check (currency ~ '^[A-Z]{3}$');
exception when duplicate_object then null; end $$;
do $$ begin
  alter table public.cv_finance_entries add constraint cv_finance_entries_rate_ck check (rate > 0);
exception when duplicate_object then null; end $$;
do $$ begin
  alter table public.cv_finance_entries add constraint cv_finance_entries_main_ck check (amount_main >= 0);
exception when duplicate_object then null; end $$;
do $$ begin
  alter table public.cv_finance_entries add constraint cv_finance_entries_status_ck check (status in ('paid', 'pending'));
exception when duplicate_object then null; end $$;
do $$ begin
  alter table public.cv_finance_entries add constraint cv_finance_entries_repeat_month_ck check (repeat_month is null or repeat_month ~ '^[0-9]{4}-[0-9]{2}$');
exception when duplicate_object then null; end $$;

-- A repeat makes at most ONE entry per month, whatever happens at the same moment (two open pages, the page and
-- the daily job): the second insert is refused here and the app treats that as "already there". A deleted entry
-- keeps its place, so deleting one month's entry does not bring it back.
create unique index if not exists cv_finance_entries_repeat_month on public.cv_finance_entries (org_id, repeat_id, repeat_month) where repeat_id is not null;
-- the "to receive / to pay" cards
create index if not exists cv_finance_entries_pending on public.cv_finance_entries (org_id, due_date) where status = 'pending' and deleted_at is null;
-- foreign keys (on delete set null scans these)
create index if not exists cv_finance_entries_person on public.cv_finance_entries (person_id) where person_id is not null;
create index if not exists cv_finance_entries_client on public.cv_finance_entries (client_id) where client_id is not null;

-- Second lock behind the app's own checks (lib/finance.js ownChannel / ownTeam / ownPerson / ownClient /
-- ownRepeat): an entry can only point at rows of its OWN workspace. Replaces the function of an earlier section
-- (same name, more columns). SECURITY INVOKER on purpose, as there. It also fills the two columns an older
-- version of the app does not send (currency, amount_main), so the two can be made NOT NULL below without a
-- moment in which the old code cannot save.
create or replace function cv_private.finance_entry_same_org() returns trigger
language plpgsql set search_path = '' as $$
begin
  if new.channel_id is not null and not exists (
    select 1 from public.cv_channels c where c.id = new.channel_id and c.org_id = new.org_id
  ) then
    raise exception 'cv_finance_entries: channel is not in this workspace' using errcode = '23503';
  end if;
  if new.team_id is not null and not exists (
    select 1 from public.cv_teams t where t.id = new.team_id and t.org_id = new.org_id
  ) then
    raise exception 'cv_finance_entries: team is not in this workspace' using errcode = '23503';
  end if;
  if new.person_id is not null and not exists (
    select 1 from public.cv_finance_people p where p.id = new.person_id and p.org_id = new.org_id
  ) then
    raise exception 'cv_finance_entries: person is not in this workspace' using errcode = '23503';
  end if;
  if new.client_id is not null and not exists (
    select 1 from public.cv_finance_clients k where k.id = new.client_id and k.org_id = new.org_id
  ) then
    raise exception 'cv_finance_entries: client is not in this workspace' using errcode = '23503';
  end if;
  if new.repeat_id is not null and not exists (
    select 1 from public.cv_finance_repeats r where r.id = new.repeat_id and r.org_id = new.org_id
  ) then
    raise exception 'cv_finance_entries: repeat is not in this workspace' using errcode = '23503';
  end if;
  if new.currency is null then
    new.currency := coalesce((select s.v->>'currency' from public.cv_settings s where s.org_id = new.org_id and s.k = 'finance' and (s.v->>'currency') ~ '^[A-Z]{3}$'), 'USD');
  end if;
  if new.amount_main is null then
    new.amount_main := round(new.amount * new.rate, 2);
  end if;
  return new;
end $$;

revoke all on function cv_private.finance_entry_same_org() from public, anon, authenticated;

drop trigger if exists cv_finance_entries_same_org on public.cv_finance_entries;
create trigger cv_finance_entries_same_org
  before insert or update on public.cv_finance_entries
  for each row execute function cv_private.finance_entry_same_org();

alter table public.cv_finance_entries alter column currency set not null;
alter table public.cv_finance_entries alter column amount_main set not null;

-- The same lock for a repeat: its channel, client and person are rows of its own workspace.
create or replace function cv_private.finance_repeat_same_org() returns trigger
language plpgsql set search_path = '' as $$
begin
  if new.channel_id is not null and not exists (
    select 1 from public.cv_channels c where c.id = new.channel_id and c.org_id = new.org_id
  ) then
    raise exception 'cv_finance_repeats: channel is not in this workspace' using errcode = '23503';
  end if;
  if new.client_id is not null and not exists (
    select 1 from public.cv_finance_clients k where k.id = new.client_id and k.org_id = new.org_id
  ) then
    raise exception 'cv_finance_repeats: client is not in this workspace' using errcode = '23503';
  end if;
  if new.person_id is not null and not exists (
    select 1 from public.cv_finance_people p where p.id = new.person_id and p.org_id = new.org_id
  ) then
    raise exception 'cv_finance_repeats: person is not in this workspace' using errcode = '23503';
  end if;
  return new;
end $$;

revoke all on function cv_private.finance_repeat_same_org() from public, anon, authenticated;

drop trigger if exists cv_finance_repeats_same_org on public.cv_finance_repeats;
create trigger cv_finance_repeats_same_org
  before insert or update on public.cv_finance_repeats
  for each row execute function cv_private.finance_repeat_same_org();

-- PostgREST caches the schema: tell it about the new tables and functions now (a no-op where nobody listens).
notify pgrst, 'reload schema';
