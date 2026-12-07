# jex-platform

A client portal for deploying **Vesper-Xmd**, **Jexploit Bot**, **Nexus-1MD**,
and **Malvin-XD** — users register, verify by email (or continue with
Google), land on a dashboard, pick a bot, fill in its config, and the
platform deploys it. Nothing in the product says "Heroku" anywhere —
that's the real infrastructure underneath (see "About the Heroku
naming" below), but it's branded jex-platform throughout.

## The JC economy

- **New signup**: `STARTER_COINS` (10 JC), valid for `STARTER_COINS_EXPIRY_DAYS`
  (30 days) — unused JC from this grant expires if it sits that long.
- **Deploying** any bot: flat `DEPLOY_COST_COINS` (10 JC), charged up
  front, refunded automatically if the build fails.
- **Staying deployed**: `RENEWAL_COST_COINS` (1 JC) every
  `RENEWAL_PERIOD_HOURS` (24h). A background sweep (`src/services/billing.js`)
  checks this every 30 minutes; if a renewal can't be collected, that
  app is scaled to zero dynos (stopped, not deleted) and marked
  `stopped` until the user tops up and hits "Resume" in My Bots.
- **Referrals**: `REFERRAL_BONUS_COINS` (5 JC) to the referrer once the
  invitee verifies their email.
- **Buying more**: 100 / 200 / 500 JC packages last `SMALL_PACKAGE_EXPIRY_DAYS`
  (30 days); 700 / 900 JC packages last `LARGE_PACKAGE_EXPIRY_DAYS` (60
  days). All of this is manual — there's no payment gateway, a user
  pays to `PAYMENT_NUMBER`, emails proof, and an admin credits their
  account from `/admin` (which lets you pick which expiry window
  applies to that credit).

**One simplification worth knowing about:** coin expiry is tracked as a
single `coins_expire_at` timestamp per user, not per individual
purchase. Buying a second package always extends that one date to
whichever is later — it doesn't track "these 500 JC expire on date A,
those 700 JC expire on date B" as separate entries. For how this
platform is used (buy occasionally, spend down before buying again)
that difference rarely matters; if you specifically need every
purchase to expire independently, that's a real but bigger rework (a
proper coin-ledger table) — say so and I'll build it.

## Earlier changes
  pairing-site link (`sessionHelperUrl` per bot; Vesper-Xmd and
  Jexploit Bot share the one in `config.js`)
- **My Bots** (`/my-bots`) — every deployment, each with a ⋮ menu:
  edit session ID, restart (kill + restart dynos, no rebuild), redeploy
  (rebuild from the bot's latest code, config untouched), stop/resume,
  delete (calls Heroku's delete, confirms first, cannot be undone)
- **My Coins** (`/my-coins`) — balance, expiry date, and a plain-language
  breakdown of deploy/renewal/referral costs
- **My Profile** (`/my-profile`) — username/email (read-only), JC
  balance, referral code, member-since, change password
- **Corner menu** — the sidebar is gone; every page now has a slim top
  bar with a ⋮ button top-right holding every destination (Dashboard,
  Deploy Bot, My Bots, My Coins, Buy Coins, My Profile, Support,
  Tutorial, Admin if applicable, Sign out)
- **New palette** — coral/teal on near-black, gradient CTAs, per-bot
  accent colors
- **Support & tutorial links** — `WHATSAPP_SUPPORT_URL` and `TUTORIAL_URL`
  in `config.js`, surfaced in the corner menu
- **Footer** — "Made with ♥ by Kevin Tech" (`TEAM_NAME` in `config.js`)
- Restored from an earlier round that hadn't made it into this zip:
  **Continue with Google** (`src/services/googleAuth.js`) and the
  Express-4 `safe()` error-handling wrapper on every route file (an
  unexpected failure now shows a real message instead of hanging)

## TypeScript rewrite + redesign
  route and service) is now TypeScript with real interfaces for every
  DB row (`src/types.ts`). `npm run build` compiles to `dist/`; `npm
  start` runs the compiled output; `npm run dev` runs it directly via
  `tsx` with no separate build step. One file was intentionally not
  carried over: `src/routes/oauth.js`, a second, unmounted OAuth
  attempt that imported a `passport` dependency that was never actually
  installed — dead code duplicating what `src/routes/auth.ts` already
  does for real.
- **Redesign** — the purple/violet accent is gone site-wide (including
  the one bot-catalog color slot that used the same hex, now blue) in
  favor of a neutral zinc palette with a single blue accent, plus a
  real light mode (toggle in the sidebar, next to the bell — persists
  in `localStorage`, respects OS preference on first visit).
- **Notifications** — a bell in the sidebar for coins awarded/removed,
  completed top-ups, a bot getting auto-paused for lack of JC, a
  low-balance warning, and support replies. This intentionally added
  no database table: every item except admin JC adjustments (which
  have no other trail — kept in an in-memory, RAM-only log that resets
  on restart) is computed on read from tables that already exist. See
  the comment at the top of `src/services/notifications.ts`.
- **Installable (PWA)** — an "Install app" button in the sidebar
  (native install prompt on Chrome/Edge/Android; step-by-step sheet on
  iOS Safari, which has no native prompt to hook), backed by
  `src/public/manifest.webmanifest` and `src/public/sw.js`. The service
  worker only caches static assets (css/js/images) — pages and `/api/*`
  always hit the network, since this is a live authenticated dashboard,
  not content that makes sense to serve offline.



`HEROKU_API_KEY` stays literal in `config.ts` because that's genuinely
what it is — a real Heroku account API key, and renaming the variable
wouldn't change anything a user sees. Everywhere a *user* would
encounter the word (buttons, page copy, flash messages, the deploy
form) now says "jex-platform" instead. `data/manifest-cache/` is empty
for now — it's a fallback cache for `jexhost.json` (one file per bot
slug) if a live GitHub fetch ever fails; the old `app.json` caches were
removed when every bot's manifest moved to `jexhost.json`.

## Latest pass

- **Notifications now also email** — every bell event (coins
  awarded/removed, a top-up completing, a bot auto-paused) sends a
  matching email via `mailer.ts`, plus a new proactive one: a
  **renewal-upcoming** warning (bell + email) that fires a few hours
  *before* a renewal charge is attempted, not just after it fails. See
  the top-of-file comment in `src/services/notifications.ts` for
  exactly which events email and which don't (support replies and low
  balance intentionally don't — they either already emailed elsewhere,
  or have no natural de-dup point for a recurring sweep).
- **MiniPay is now a tracked, step-by-step flow** — picking a package
  and MiniPay creates a real row in the existing `payments` table
  (`provider: 'minipay-manual'`, reused from the MarzPay flow — no new
  table), then hands off to `/topup/status/:id` with a 4-step progress
  indicator, a 30-minute session timer, and a "Send proof on WhatsApp"
  button that opens `wa.me/<PAYMENT_NUMBER>` with the reference,
  package, and amount pre-filled in the message. **Global Master Card
  is removed** — MiniPay is the only manual method now, and it shares
  the same UGX package tiers MarzPay already used (`config.coinPackages`)
  instead of the separate hardcoded USD grid the old page had.
- **Admin → Payments** (new page) — every payment, filterable by
  status, with Approve/Reject on pending ones. Approve calls the exact
  same `completePaymentAndCredit` the MarzPay webhook uses, so a
  payment can never be double-credited no matter which path approved
  it.
- **Dashboard** — a real (non-fake) "Workspace health" panel — bot
  uptime % and a "coin runway" % toward your next 3 renewals, both
  computed from data that already exists, nothing invented — plus a
  "Need attention" list (pending payments, low balance, stopped bots,
  open tickets — each only appears when actually true) and quick-action
  buttons, styled after a reference the person building this shared.
  One thing from that reference intentionally NOT built: a "daily
  streak" counter — that needs a history of claim dates, not just the
  latest one, and this round didn't add a table for it (same
  no-new-schema constraint as notifications).
- **Developers page reachable from the sidebar** — `/developers` was
  already public (no login required), just not linked anywhere once
  you *were* logged in; now it's in the sidebar nav for every user, not
  admin-only.
- **`/docs`** (new, public) — the `jexhost.json`/`app.json` format
  reference for anyone adding their own bot via Request a Bot, pulled
  out of this README into an actual page on the site.

## Setup

```bash
cd jex-platform
npm install
npm run build   # compiles src/**/*.ts + server.ts -> dist/
npm start        # node dist/server.js

# or, for local development (no separate build step):
npm run dev      # tsx watch server.ts
```


### Secrets (important for GitHub)

Real API keys, OAuth secrets, passwords and database passwords are **not**
stored in `src/config.ts` any more (GitHub secret scanning blocks pushes that
contain them). Set them as Environment Variables on Railway / Render, or in a
local `.env` file (gitignored). See `.env.example` for the full list.

If an older commit that still had the secrets is already on GitHub and push is
blocked, either allow the secret via the link GitHub shows, or rewrite history.

### Termux (Android)

```bash
# one-time setup
bash scripts/setup-termux.sh

# then develop as usual
npm run dev
```

The setup script installs Node/git, runs `npm install`, and creates a local `.env`
that defaults to the SQLite (sql.js) fallback — no Postgres or Volume required
for local testing on your phone.

### Easy GitHub upload of changed files (from Termux or any terminal)

```bash
bash scripts/upload-to-github.sh "describe the change"
```

This reads `UPLOAD-THESE-FILES.txt`, stages only the listed NEW/REPLACE files,
commits, and pushes to the current branch. Useful when you only changed a few
files and want a quick push without `git add .`.

Everything (Heroku key, Neon database, admin login, SMTP) is already in
`src/config.ts` from earlier rounds — it's the one file `.gitignore`
excludes, since it holds real credentials. New values worth knowing about:

- `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` — blank, so the Google
  button stays hidden until you add them (Google Cloud Console → OAuth
  client ID → Web application → redirect URI `BASE_URL + /auth/google/callback`)
- `WHATSAPP_SUPPORT_URL`, `TUTORIAL_URL` — already filled in with what
  you sent
- Coin/pricing numbers are all named constants in `config.ts` under
  the "Coin economy" section — change the numbers there, nothing else
  needs touching

## The renewal-billing job — please test this one specifically

`src/services/billing.ts` is the highest-stakes piece of this update —
it's the one background process that moves JC and can stop a live bot
without anyone clicking anything. It's defensive (each deployment is
handled in its own try/catch, so one bad row can't abort the sweep or
crash the server), but it's also the one part of this codebase I
genuinely cannot test end-to-end myself. Watch your server logs for
lines starting `[billing]` for the first few days, and if a bot gets
stopped unexpectedly, that's the first place to look.

## Project layout

```
server.ts                   entry point — session store, view engine, starts billing.ts
src/config.ts                all settings + real values in one place (gitignored)
src/types.ts                 shared interfaces for every DB row + Express/session augmentation
src/paths.ts                 resolves views/public/config/data paths for the compiled dist/ layout
src/db.ts                    Postgres (Neon) — schema, migrations, all queries
src/services/heroku.ts       Heroku Platform API (app-setups, config-vars, builds, dynos)
src/services/billing.ts      renewal-charge sweep + coin-expiry sweep (runs every 30 min)
src/services/googleAuth.ts   Google OAuth (Continue with Google)
src/services/githubAuth.ts   GitHub OAuth (Continue with GitHub)
src/services/notifications.ts  builds the bell feed from existing tables + one in-memory log
src/services/bots.ts         bot catalog (DB-backed) + live jexhost.json fetch/parse
src/services/mailer.ts       Brevo HTTP API / nodemailer, with a console-log dev fallback
src/services/otp.ts          6-digit code generation/expiry/cooldown
src/services/seedAdmin.ts    creates/promotes the admin account on boot
src/middleware/auth.ts       requireAuth, requireAdmin
src/routes/auth.ts           register, verify, login, logout, Google + GitHub OAuth
src/routes/dashboard.ts      dashboard, buy-coins page
src/routes/deploy.ts         bot picker, deploy form + trigger, status polling, session-ID update
src/routes/myBots.ts         My Bots list + restart/redeploy/stop/resume/delete
src/routes/account.ts        My Coins, My Profile, change password
src/routes/admin.ts          user lookup, add/remove JC, roles, bans, Heroku pool, bot catalog
src/routes/notifications.ts  GET /api/notifications — the bell dropdown's only endpoint
src/views/                   EJS templates
src/public/                  CSS + client-side JS + manifest.webmanifest + sw.js
config/devs.json             seed data for the Devs/Team page (editable live from Admin)
data/manifest-cache/         cached jexhost.json per bot, used if the live GitHub fetch fails
```

## Not built yet

- Real payment automation for MiniPay — MarzPay is automated when it's
  off maintenance; MiniPay is tracked (Admin → Payments) but still
  admin-reviewed rather than auto-verified
- Per-purchase coin expiry (see the JC economy note above)
- A community/chat tab
- Streaming the real Heroku build log (status page shows setup-level
  state, not raw build output)
- Push notifications that arrive while the app is fully closed — the
  bell (see "What's new" above) covers awarded/low-balance/paused/
  payment/support-reply alerts whenever you next open the app, plus an
  on-screen popup while a tab is open and you've allowed browser
  notifications; a closed-app push would need a `push_subscriptions`
  table and VAPID keys, which is a real but separate piece of work

## Database: SQLite file on a Railway Volume

The platform stores everything in ONE SQLite file (via `sql.js`), not Postgres.

1. Railway → your web service → **Settings → Volumes → Add Volume**, mount path `/data`.
   Railway then sets `RAILWAY_VOLUME_MOUNT_PATH` and the database lives at `/data/jexhost.db`
   (login sessions go in `/data/sessions.db`). Without a Volume the file is **erased on every redeploy**
   — the startup log and the Import page both warn you if that is the case.
   (To use another location, set `DATABASE_PATH`.)
2. Keep your existing `DATABASE_URL` variable (`${{Postgres.DATABASE_URL}}`) for now: the app no longer runs
   on it, but **Admin → Import Data** lists it as the first source to copy from.
3. Open **Admin → Import Data** → pick the Railway database → **Preview** → type `IMPORT` → **Run import**.
   The import merges (never deletes), is safe to re-run, and everyone logs in again afterwards.
4. Take backups from the same page: **Download database file** (the raw `.sqlite`) or **Download backup (JSON)**.
   After checking everything, you can delete the Postgres service and the `DATABASE_URL` variable.

How saving works: the database is held in memory and written to the file (atomically) within about a
second of any change, and again on shutdown. A hard crash can lose the last second of changes.

## Deploy any bot from a GitHub link

On **Deploy**, users can paste the link of any **public** GitHub repository and deploy it. The repo is
checked first (public, not huge, has a `package.json` / `app.json` / `Procfile`), then goes through the same
configure → pay → deploy flow as catalog bots. Such bots are hidden from the public catalog and show a
"Custom URL" tag in Admin → Bots, where you can ban them like any other bot.

Optional variables: `ALLOW_CUSTOM_REPOS=false` switches the feature off; `GITHUB_API_TOKEN` (a token with no
permissions is enough) raises GitHub's rate limit for repo checks.

## MarzPay (mobile money in 11 countries)

Uganda, Kenya, Rwanda, DR Congo, Zambia, Cameroon, Benin, Côte d'Ivoire, Gabon, Senegal and Sierra Leone.
On **Buy coins → MarzPay** the user picks a country, enters their mobile money number (checked per country),
sees the price in local currency and pays. Credentials are read from `MARZPAY_API_KEY` / `MARZPAY_API_SECRET`
(Railway Variables) or the defaults in `config.ts`. Exchange rates are approximate; override any of them with a
Railway variable such as `MARZPAY_USD_RATES={"KES":130,"XOF":575}`. Uganda keeps its fixed UGX price list.
Payments remember the country, currency and local amount actually charged.

## Community chat

Reply to a message (tap it → Reply), tag people with `@username` (suggestions appear as you type; tapping a
name inserts the tag), and share photos, videos and voice notes with the paperclip button. Tagged and replied-to
people get a bell notification. Shared files are stored next to the database on the Volume
(`uploads/community`) and checked by their real content, not their file name.
