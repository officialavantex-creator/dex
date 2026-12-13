# Dex (self-host edition)

Dex is a private vault and dashboard for a team that runs YouTube channels. You install it once, for your own
agency, on your own Supabase (database) and Vercel (hosting) accounts. Nobody else has access to your copy.

Made by Avantex by Usama

## What it does

- **Channels**: every channel of your agency in one list, with its team, status, notes and public numbers.
- **Vault**: the login of each channel and Gmail (password, 2FA seed, backup codes), encrypted in the database.
  People see only what their role allows, and every view and copy is written to an activity log.
- **Gmail pool**: a stock of Gmail logins that teams can request and admins hand out.
- **Teams and people**: admins and team members, member invite links, permissions per person, access keys.
- **Alerts**: no upload for N days, subscriber drops, 2FA off, strikes, monetization lost.
- **Research and Review**: competitor tracking, briefs and channel reviews, with your own AI keys.
- **Finances**: an income and expense book per workspace, with people, clients and repeating entries.
- **Assistant**: a small chat that answers questions about running channels. It ships with an empty knowledge
  base; you can load your own notes.
- **Export and backup**: download everything, close the workspace, set how long the activity log is kept.

There is one workspace per install (your agency). There is no operator behind it, no tracking and no
included AI key: the Gemini and Claude keys and the NexLev connection are the ones your admin adds in
Settings > Integrations.

## Setting it up: what YOU do (Claude does the rest)

You do not need to know any code. Claude Code does all the technical work. You only do these few clicks:

1. **Get your license key** at [dex-keys.vercel.app](https://dex-keys.vercel.app): type the Gmail you joined the
   course with and copy the key. One key = one Dex.
2. **Sign up** (free) at [supabase.com](https://supabase.com) and [vercel.com](https://vercel.com).
3. **Download this repo** (green "Code" button, then "Download ZIP"), unzip it, and open the folder in **Claude Code**.
4. **Type this to Claude:** `Read SETUP-FOR-CLAUDE.md and set this up with me.`
5. **Do what Claude asks.** Claude tells you each click, one at a time. It will ask you to:
   - create a new project in Supabase,
   - paste a piece of text it gives you into the Supabase **SQL Editor** and press **Run** (twice),
   - copy your project's address and its "publishable" key from Supabase, and give it your license key,
   - sign in to Vercel when the window opens, so Claude can put the site online.
6. **Make your account.** Claude gives you your site's link. Open it and type your own name, e-mail and
   password. Save the recovery code it shows. Done.

About 10 to 15 minutes. Claude never types your passwords: you sign in and choose your password yourself.
Your data stays in your own Supabase account. Nobody else, including the makers of Dex, can see it. (The license
check sends only your key, a one-way code made from your project address, and your site's name.)

## What you need

- A computer with **Node.js 18 or newer** (nothing to `npm install`: the app has no dependencies).
- A **Supabase** account (the free plan is enough to start).
- A **Vercel** account (Hobby works for a non-commercial test; Vercel asks for the Pro plan for business use).
- About 10 minutes, and ideally **Claude Code** to do the typing for you.

## Setup in 10 minutes (overview)

The full step-by-step guide, with every command for Windows and macOS/Linux, is
[`SETUP-FOR-CLAUDE.md`](SETUP-FOR-CLAUDE.md). Open this folder in Claude Code and say:
"Read SETUP-FOR-CLAUDE.md and set this up with me." In short:

1. Create a new Supabase project. Run `schema.sql` in its SQL editor.
2. Run `node scripts/setup.mjs`. It makes your secrets, writes them to `.env` and prints one SQL statement. Paste
   that statement into the SQL editor.
3. Put your Supabase project URL and publishable (anon) key into `.env`.
4. Create a Vercel project from this folder, add the variables of `.env` to it, deploy.
5. Set `APP_ORIGIN` to the address Vercel gave you and deploy again.
6. Open the site. It shows **Set up Dex**: type your `SETUP_TOKEN`, a workspace name, your name, e-mail and
   password. Save the recovery code it shows.
7. Remove `SETUP_TOKEN` from Vercel, then run `node scripts/live-isolation.mjs --env .env` and `npm run check`.

## Make it yours (rename, rebrand)

- `public/brand.js`: the name, short name, tagline, logo files, your support e-mail and your company name. The
  whole browser side reads it, including the legal pages.
- `lib/brand.js` (or the variables `BRAND_NAME` / `BRAND_SLUG`): the name the server uses (app manifest, file
  names of exports). Keep it the same as `public/brand.js`.
- Logo files: replace the pictures in `public/img/` (`dex_icon_16/32/64/180/192/512.png`, `dex_app_icon_1024.png`,
  `dex_logo_transparent.png`, `dex_logo_transparent_light.png`, `dex_wordmark.svg`, `favicon.ico`) with yours,
  keeping the file names, or point `public/brand.js` at new names. `test/clean-base.test.js` holds the checksums
  of the original pictures: update or remove that check when you change them.
- `public/privacy.html`, `terms.html`, `acceptable-use.html`, `security.html` are **templates**. Fill in the
  `[bracketed]` parts and have them reviewed before you rely on them.

## Everyday commands

| Command | What it does |
|---|---|
| `npm run check` | Leak gate + secret scan + the whole test suite. Run it before every deploy. |
| `npm run isolation -- --env .env` | Attacks your real database to prove that row-level security works. |
| `npm run backup` | Writes a full backup to `data/backups/` (secrets stay encrypted). |
| `npm start` | Runs the app on your own computer (`http://127.0.0.1:5180`) against your database. |
| `node scripts/kb-load.mjs --env .env --file chunks.jsonl` | Loads your own notes for the assistant. |

## Update later

Replace the code with the new version (keep your `.env`, `public/brand.js` and your logo files), run the new
`schema.sql` in the SQL editor again (it is safe to re-run), run `npm run check`, deploy, then run the
isolation script once more. Details: `SETUP-FOR-CLAUDE.md`, "Updating".

## Security in one paragraph

Stored logins are encrypted at rest with a key derived from your `MASTER_KEY`. This is not end-to-end
encryption: whoever controls your Vercel project can decrypt them. Never lose `MASTER_KEY` (keep a copy
offline) and never commit `.env`. The app's own accounts have no MFA yet. Read [`SECURITY.md`](SECURITY.md).

## Licence

For Emerge X course students with their own license key. One copy per key, for your own agency. Do not share it,
publish it or remove the license check. See [`LICENSE`](LICENSE). The software comes without warranty of any kind.
