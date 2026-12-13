# Security

How this software protects what is stored in it, what it relies on, and what it does not do. It describes the
code in this package; whoever runs an install is responsible for the accounts (Supabase, Vercel) it runs on.

## The model in short

- **One install = one agency.** The install has one workspace. The data model still gives every row a workspace
  id and the database enforces it, so a mistake in the app cannot mix rows, and the isolation can be proven.
- **The database decides who sees what.** Every table has row-level security. The server talks to Supabase's
  REST API as the low-privilege role `anon`, with the project's publishable key. It never holds the
  `service_role` key, the database password, or any other key that skips row-level security.
- **A secret opens the door, a workspace id picks the rows.** Every request of the server carries the header
  `x-cv-secret` (`DB_APP_SECRET`; the database stores only its sha256) and either `x-cv-org: <workspace id>` or
  `x-cv-mode: system`. Without the right secret every policy is false: the publishable key alone reads and
  writes nothing.
- **Tenant tables** (channels, logins, teams, keys, sessions, activity, finance, chats, ...): readable and
  writable only with `org_id = the workspace of the request`. `org_id` defaults to that workspace and references
  `cv_orgs` with `ON DELETE CASCADE`.
- **Global tables** (`cv_orgs`, `cv_accounts`, `cv_invites`, `cv_setup`, the sign-in counters, the assistant's
  notes, the public YouTube policy pages): system mode only.
- **System mode** is used by the server only for: sign-in lookups, the first-run setup, joining by invite,
  password resets, the scheduled jobs (which then work inside one workspace at a time) and the global tables.
  Every such call in the code carries a `// SYSTEM: <reason>` comment.
- **A second, independent filter in the app.** `lib/db.js` is the single place requests to the database are
  built. In workspace mode it adds the workspace filter to every read, update and delete, stamps every inserted
  row, and refuses (throws) a request that names another workspace, touches a global table, or has no context
  at all. `lib/tenant.js` holds the context (AsyncLocalStorage) and the table lists.
- **Functions the server may call** through the API are `cv_rate_hit`, `cv_login_hit` and `cv_kb_search`:
  `SECURITY INVOKER` (row-level security still applies), executable by `anon` only. Helper functions live in the
  schema `cv_private`, which the API does not expose.

`schema.sql` is the whole database; its header repeats this model. `scripts/live-isolation.mjs` attacks a real
database to prove it (no secret, a wrong secret, the other workspace, a forged workspace id, every table, every
function) and `test/` holds the same rules as unit tests (`tenancy`, `db-tenancy`, `sweep-tenancy`, `schema`).

## Encryption

- Stored logins (passwords, 2FA seeds, backup codes, recovery details), the workspace's AI keys and its NexLev
  tokens are encrypted **at rest** with AES-256-GCM (`lib/crypto.js`).
- The key is per workspace: `HKDF(MASTER_KEY, workspace id)`, and the workspace id is bound into every value as
  additional authenticated data. A value copied into another workspace, or another install, cannot be opened.
- `MASTER_KEY` is one 32-byte key in the server's environment. **There is one master key per install.** It cannot
  be rotated in place: there is no re-encryption tool. Losing it loses every stored login.
- This is **not end-to-end encryption.** The server decrypts a secret when a signed-in person with the right
  permission asks for it. Whoever controls the server's environment (the Vercel project) can decrypt everything
  in the database. A database dump alone, without `MASTER_KEY`, does not reveal the stored logins.
- Transport: HTTPS (the hosting platform's certificate); `Strict-Transport-Security` is sent.

## Accounts, sessions, limits

- Passwords: scrypt (N = 32768, r = 8, p = 1), 10 to 200 characters, NFKC-normalised, not equal to the e-mail,
  name or workspace name.
- Access keys, one-time links (invite, reset) and recovery codes are 256 random bits; only an
  HMAC-SHA256 with `KEY_PEPPER` is stored.
- Session cookie: `HttpOnly`, `SameSite=Strict`, `Secure` over HTTPS, signed with `SESSION_SECRET`; the session
  row can be revoked. Signing out, a password change and a reset end sessions.
- State-changing requests must carry a same-origin `Origin` / `Referer`.
- Sign-in limits are atomic counters in the database, reserved before the secret is checked: per e-mail and
  address, per e-mail, per address. One-time links, recovery codes and the first-run setup have their own.
  Counters and the sign-in record hold keyed hashes, never an e-mail or an address in clear.
- "Type your password again" for the dangerous actions (export, close the workspace, shorten the log).
- Per-workspace limits and rate limits (`lib/limits.js`).
- A content security policy without inline scripts (one hashed boot script), `X-Frame-Options: DENY`,
  `Referrer-Policy: no-referrer`.

## First-run setup

`POST /api/auth/setup` creates the workspace and its owner. It works only while the database holds no workspace,
only with the installer's `SETUP_TOKEN` (required, at least 24 characters, compared in constant time), and is
rate-limited. Two setups at the same moment cannot both succeed: a one-row table (`cv_setup`, primary key) is
the lock. Once a workspace exists the route answers 404. Remove `SETUP_TOKEN` after the setup. There is no route
that creates a second workspace; team members join through invite links made by an admin.

## What the software does not send anywhere

There is no telemetry, no analytics, no page-view counter and no "phone home". The server makes outbound calls
only to: your Supabase project; public YouTube pages (channel numbers, policy pages); and, only with the keys
your admin added in Settings, Google (Gemini), Anthropic (Claude) and NexLev. The assistant sends the question,
the matching notes of your own knowledge base and the person's own earlier turns; nothing else of the workspace.

## Known gaps (read before you rely on it)

- **No MFA** for the app's own accounts. A password (plus the session cookie) is the only factor.
- **Not end-to-end encrypted**, and **a single master key** per install without rotation (see above).
- **Whoever administers the hosting account can read everything.** Protect the Vercel and Supabase accounts with
  their own two-factor sign-in.
- **`DB_APP_SECRET` is as powerful as a database password** for the app's tables: together with the project URL
  it reads and changes every row (stored logins stay encrypted). Rotating it needs one SQL statement and a
  deploy (`SETUP-FOR-CLAUDE.md`).
- **No e-mail is sent.** Invite and reset links are shown to an admin, who passes them on; a forgotten password
  needs the recovery code or a reset link from an admin. An owner who loses both needs the installer
  (`scripts/first-admin.mjs --owner`, or a new account).
- **The activity log is the workspace's own table.** An admin with database access can change it. There is no
  separate, append-only audit trail.
- **Backups are your job.** `npm run backup` exists; nothing runs it for you.
- **The legal pages are templates**, not legal advice.
- **AI features send data to the provider whose key you added.** A channel review sends public channel details;
  an assistant question is sent as typed, after secret-shaped text is redacted.
- **No independent security audit** of this package has been published. The tests and the isolation script are
  the evidence it ships with.

## Reporting a problem

This is community software without a support desk. If you find a weakness, tell the person who gave you the
package, and fix or mitigate it in your own install first: you run it, you hold the data.

## The secrets, at a glance

| Variable | What it protects | If it leaks | If it is lost or changed |
|---|---|---|---|
| `MASTER_KEY` | the encryption of stored logins | with the database: every stored login | every stored login is unreadable for good |
| `DB_APP_SECRET` | the door of the database | every row readable and writable (logins still encrypted) | set a new one and store its hash |
| `KEY_PEPPER` | hashes of access keys, links, recovery codes | offline guessing gets easier (the values are 256-bit random) | all keys, links and recovery codes stop working |
| `SESSION_SECRET` | session cookies | forged cookies still need a live session id | everybody is signed out |
| `CRON_SECRET` | who may start the scheduled jobs | somebody can start them | set a new one |
| `SETUP_TOKEN` | the first-run setup | nothing, once a workspace exists | not needed after the setup |
| `SUPABASE_KEY` (publishable) | nothing by itself | nothing by itself | the app cannot reach the database |

## License key check

Dex checks its license key (`DEX_LICENSE_KEY`) with https://dex-keys.vercel.app at most every few hours. It sends
only the key, a one-way hash of the Supabase project address and the site's host name. No accounts, channels,
logins or other data ever leave your install. If the key server is down, Dex keeps working.
