// PostgreSQL first (Railway Postgres: set DATABASE_URL = ${{Postgres.DATABASE_URL}}),
// with the SQLite file (sql.js, see sqlite.ts) kept as a fallback for when no
// DATABASE_URL exists. The queries below are written in PostgreSQL's dialect;
// sqlite.ts translates the few Postgres-only bits for the fallback, so every
// function here and every call site elsewhere is the same on both engines.
//
// How we connect to Postgres (SSL on/off, pool size) lives in
// services/dbConnect.ts, shared with the import tool.
//
// Schema note: this file creates/alters the SAME tables as before — users,
// deployments, heroku_accounts, settings, payments, support tickets/messages,
// bot_requests, bots, sites, game_runs ... On an existing Railway Postgres it
// only adds what is missing (CREATE IF NOT EXISTS / ADD COLUMN), your rows stay.

import crypto from 'crypto';
import { Pool, types as pgTypes } from 'pg';
import config from './config';
import { buildPoolConfig, describeTarget } from './services/dbConnect';
import { openDatabase, SqliteDb, type QueryResult, type Client } from './sqlite';
import type {
  User,
  UserWithCounts,
  Deployment,
  DeploymentWithUser,
  DeploymentStats,
  DeploymentStatusCounts,
  UserStatusCounts,
  HerokuAccount,
  HerokuAccountWithUsage,
  HerokuPoolStats,
  Payment,
  PaymentWithUser,
  SupportTicket,
  SupportTicketWithUser,
  SupportMessage,
  BotRequest,
  BotRequestWithUser,
  Bot,
  Site,
  SiteStats,
} from './types';

export const engine: 'postgres' | 'sqlite' = config.database.engine;
export const isPostgres = engine === 'postgres';

// pg returns BIGINT (timestamps in ms, counts) as strings by default; every
// value here fits in a JS number, and the SQLite engine already returns numbers,
// so make both engines behave the same.
if (isPostgres) pgTypes.setTypeParser(20, (v: string) => Number(v));

let pgPool: Pool | null = null;
if (isPostgres) {
  console.log(`[db] PostgreSQL: connecting to ${describeTarget(config.database.url)}`);
  pgPool = new Pool(buildPoolConfig(config.database.url));
  // A dropped idle connection (database restart/redeploy) emits 'error' on the
  // pool; unhandled it would crash the process. Handled, pg reconnects on the next query.
  pgPool.on('error', (err) => {
    console.error('[db] idle client error (will reconnect on next query):', err.message);
  });
} else {
  console.warn(
    '[db] DATABASE_URL is not set, so the SQLite fallback is used. On Railway: jexhost -> Variables -> ' +
    'New Variable -> DATABASE_URL = ${{Postgres.DATABASE_URL}} (use your Postgres service\'s real name).'
  );
}

let impl: SqliteDb | null = null;
let opening: Promise<SqliteDb> | null = null;

function open(): Promise<SqliteDb> {
  if (!opening) {
    const file = config.database.path;
    console.log(`[db] SQLite file: ${file}`);
    if (!config.database.persistent) {
      console.warn(
        '[db] WARNING: no Railway Volume is attached, so this file is erased on every redeploy. ' +
        'Use Postgres (DATABASE_URL) or attach a Volume (mount path /data).'
      );
    }
    opening = openDatabase(file).then((d) => (impl = d));
  }
  return opening;
}

// One facade for both engines, so the rest of the file (and every other module) is engine-agnostic.
export const pool = {
  async query(text: string, params?: unknown[]): Promise<QueryResult> {
    if (pgPool) return (await pgPool.query(text, params as any[])) as unknown as QueryResult;
    return (await open()).query(text, params);
  },
  async connect(): Promise<Client> {
    if (pgPool) return (await pgPool.connect()) as unknown as Client;
    return (await open()).connect();
  },
  async end(): Promise<void> {
    if (pgPool) { await pgPool.end(); return; }
    if (impl) await impl.end();
  },
  async flush(): Promise<void> { if (!pgPool && impl) await impl.flush(); },
  async exportFile(): Promise<Uint8Array> {
    if (pgPool) throw new Error('The database is PostgreSQL (no file to download) — use the JSON backup instead.');
    return (await open()).exportFile();
  },
  // SQLite: size of the file loaded at boot (0 = brand new). Postgres: -1 (n/a).
  async loadedBytes(): Promise<number> { return pgPool ? -1 : (await open()).loadedBytes; },
  on(event: string, fn: (...a: any[]) => void) { if (pgPool) pgPool.on(event as any, fn as any); return pool; },
};

// Kept for the callers in server.ts: opening a local file rarely fails, but a
// transient problem (volume still mounting) is retried instead of crashing.
export async function initWithRetry(attempts = 6): Promise<void> {
  let lastErr: any;
  for (let i = 1; i <= attempts; i++) {
    try {
      await init();
      return;
    } catch (err: any) {
      lastErr = err;
      // Wrong credentials / over-quota will not fix themselves in a few seconds.
      if (/malformed|not a database|SQL logic error|password authentication failed|quota/i.test(err.message || '')) break;
      const wait = Math.min(2000 * i, 10_000);
      console.warn(`[db] init attempt ${i}/${attempts} failed (${err.message}) — retrying in ${wait / 1000}s`);
      await new Promise((r) => setTimeout(r, wait));
    }
  }
  throw lastErr;
}

function generateReferralCode(): string {
  return crypto.randomBytes(4).toString('hex'); // 8 hex chars
}

function sanitizeUsername(raw: unknown): string {
  const base = String(raw || '')
    .split('@')[0]
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, '');
  const trimmed = base.slice(0, 20);
  return trimmed.length >= 3 ? trimmed : (trimmed + 'user').slice(0, 20);
}

async function generateUniqueUsername(seed: string): Promise<string> {
  const base = sanitizeUsername(seed);
  let candidate = base;
  let attempt = 0;
  while (true) {
    const { rows } = await pool.query(`SELECT 1 FROM users WHERE username = $1`, [candidate]);
    if (!rows.length) return candidate;
    attempt += 1;
    const suffix = String(attempt);
    candidate = base.slice(0, 20 - suffix.length) + suffix;
  }
}

async function ensureColumn(table: string, column: string, definition: string): Promise<void> {
  let exists: boolean;
  if (isPostgres) {
    const { rows } = await pool.query(
      `SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1 AND column_name = $2`,
      [table, column]
    );
    exists = rows.length > 0;
  } else {
    const { rows } = await pool.query(`PRAGMA table_info(${table})`);
    exists = rows.some((r) => r.name === column);
  }
  if (!exists) {
    await pool.query(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

export async function init(): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id                INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      email             TEXT UNIQUE NOT NULL,
      password_hash     TEXT NOT NULL,
      verified          INTEGER NOT NULL DEFAULT 0,
      otp_code          TEXT,
      otp_expires_at    BIGINT,
      otp_last_sent_at  BIGINT,
      plan              TEXT NOT NULL DEFAULT 'none',
      created_at        BIGINT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS deployments (
      id                   INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      user_id              INTEGER NOT NULL REFERENCES users(id),
      bot_slug             TEXT NOT NULL,
      app_name             TEXT NOT NULL,
      heroku_app_setup_id  TEXT,
      status               TEXT NOT NULL DEFAULT 'pending',
      heroku_app_url       TEXT,
      failure_message      TEXT,
      created_at           BIGINT NOT NULL,
      updated_at           BIGINT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS heroku_accounts (
      id          INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      label       TEXT NOT NULL,
      api_key     TEXT NOT NULL,
      max_apps    INTEGER NOT NULL DEFAULT 10,
      is_active   INTEGER NOT NULL DEFAULT 1,
      created_at  BIGINT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS settings (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS payments (
      id                   INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      user_id              INTEGER NOT NULL REFERENCES users(id),
      reference            TEXT UNIQUE NOT NULL,
      marz_uuid            TEXT,
      coins                INTEGER NOT NULL,
      amount_ugx           INTEGER NOT NULL,
      phone_number         TEXT,
      status               TEXT NOT NULL DEFAULT 'pending',
      provider             TEXT,
      provider_txn_id      TEXT,
      failure_message      TEXT,
      created_at           BIGINT NOT NULL,
      updated_at           BIGINT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS support_tickets (
      id          INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      user_id     INTEGER NOT NULL REFERENCES users(id),
      subject     TEXT NOT NULL,
      status      TEXT NOT NULL DEFAULT 'open',
      created_at  BIGINT NOT NULL,
      updated_at  BIGINT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS support_messages (
      id            INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      ticket_id     INTEGER NOT NULL REFERENCES support_tickets(id),
      is_admin      INTEGER NOT NULL DEFAULT 0,
      author_email  TEXT,
      body          TEXT NOT NULL,
      created_at    BIGINT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS bot_requests (
      id                   INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      user_id              INTEGER NOT NULL REFERENCES users(id),
      name                 TEXT NOT NULL,
      owner                TEXT NOT NULL,
      repo                 TEXT NOT NULL,
      branch               TEXT NOT NULL DEFAULT 'main',
      tagline              TEXT,
      documentation_link   TEXT,
      session_helper_url   TEXT,
      cost_coins           INTEGER NOT NULL DEFAULT 10,
      status               TEXT NOT NULL DEFAULT 'pending',
      review_note          TEXT,
      slug                 TEXT,
      created_at           BIGINT NOT NULL,
      updated_at           BIGINT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS bots (
      id                   INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      slug                 TEXT UNIQUE NOT NULL,
      name                 TEXT NOT NULL,
      tagline              TEXT,
      owner                TEXT NOT NULL,
      repo                 TEXT NOT NULL,
      branch               TEXT NOT NULL DEFAULT 'main',
      initial              TEXT NOT NULL,
      accent               TEXT NOT NULL DEFAULT 'blue',
      css_class            TEXT NOT NULL DEFAULT 'b1',
      cost_coins           INTEGER NOT NULL DEFAULT 10,
      session_helper_url   TEXT,
      dev_user_id          INTEGER REFERENCES users(id),
      request_id           INTEGER REFERENCES bot_requests(id),
      created_at           BIGINT NOT NULL
    );

    -- Kept separate from users on purpose: getUserById does
    -- SELECT * FROM users and runs on every authenticated request
    -- (see middleware/auth.ts). If the image bytes lived on that
    -- row, every page load would pull up to 1.5MB out of Postgres
    -- just to render a session. This table is only ever touched by
    -- the dedicated GET /avatar/:userId route below.
    CREATE TABLE IF NOT EXISTS user_avatars (
      user_id     INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      image_data  BYTEA NOT NULL,
      mime_type   TEXT NOT NULL,
      updated_at  BIGINT NOT NULL
    );

    -- Community chat: one global room. Kept deliberately simple —
    -- no channels/threads, just an append-only log with soft delete
    -- for admin moderation.
    CREATE TABLE IF NOT EXISTS community_messages (
      id          INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      body        TEXT NOT NULL,
      created_at  BIGINT NOT NULL,
      deleted_at  BIGINT
    );
  `);

  await ensureColumn('community_messages', 'reply_to_id', 'INTEGER');
  await ensureColumn('community_messages', 'edited_at', 'BIGINT');
  // Photos / video / voice notes shared in the chat (file lives on the volume, see routes/community.ts)
  await ensureColumn('community_messages', 'media_name', 'TEXT');
  await ensureColumn('community_messages', 'media_type', 'TEXT');
  await ensureColumn('users', 'coins', 'INTEGER NOT NULL DEFAULT 0');
  await ensureColumn('users', 'coins_expire_at', 'BIGINT');
  await ensureColumn('users', 'premium_until', 'BIGINT');
  await ensureColumn('payments', 'amount_kes', 'INTEGER');
  await ensureColumn('payments', 'paystack_ref', 'TEXT');
  await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_payments_paystack_ref ON payments (paystack_ref) WHERE paystack_ref IS NOT NULL`);
  await ensureColumn('users', 'email_alerts', 'BOOLEAN NOT NULL DEFAULT TRUE');
  await ensureColumn('users', 'is_admin', 'INTEGER NOT NULL DEFAULT 0');
  await ensureColumn('users', 'is_banned', 'INTEGER NOT NULL DEFAULT 0');
  await ensureColumn('users', 'referral_code', 'TEXT');
  await ensureColumn('users', 'referred_by', 'INTEGER');
  await ensureColumn('users', 'referral_rewarded_at', 'BIGINT');
  await ensureColumn('users', 'referral_coins_earned', 'INTEGER NOT NULL DEFAULT 0');
  await ensureColumn('users', 'last_claim_at', 'BIGINT');
  await ensureColumn('users', 'username', 'TEXT');
  await ensureColumn('users', 'avatar_updated_at', 'BIGINT');
  // Admin-granted blue check. Separate from `verified`, which only means
  // "confirmed their email" and is true for practically everyone.
  await ensureColumn('users', 'badge_verified', 'INTEGER NOT NULL DEFAULT 0');
  await ensureColumn('deployments', 'coins_charged', 'INTEGER NOT NULL DEFAULT 0');
  await ensureColumn('deployments', 'last_charged_at', 'BIGINT');
  await ensureColumn('deployments', 'heroku_account_id', 'INTEGER');
  await pool.query(`
    CREATE TABLE IF NOT EXISTS sites (
      id                   INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      user_id              INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      github_owner         TEXT NOT NULL,
      github_repo          TEXT NOT NULL,
      branch               TEXT NOT NULL DEFAULT 'main',
      app_name             TEXT NOT NULL,
      plan                 TEXT NOT NULL DEFAULT 'starter',
      heroku_app_setup_id  TEXT,
      heroku_account_id    INTEGER,
      heroku_app_url       TEXT,
      status               TEXT NOT NULL DEFAULT 'pending',
      failure_message      TEXT,
      paid_until           BIGINT,
      created_at           BIGINT NOT NULL,
      updated_at           BIGINT NOT NULL
    )
  `);
  await ensureColumn('sites', 'coins_charged', 'INTEGER NOT NULL DEFAULT 0');
  await ensureColumn('sites', 'hosting_coins_charged', 'INTEGER NOT NULL DEFAULT 0');
  await ensureColumn('sites', 'live_at', 'BIGINT');
  await ensureColumn('sites', 'expiry_warned_at', 'BIGINT');
  // "Pro coins": a separate balance an admin can grant, spendable only on Web hosting.
  await ensureColumn('users', 'hosting_coins', 'INTEGER NOT NULL DEFAULT 0');
  // One free month per GitHub account AND per platform account. Rows
  // outlive the site on purpose, so deleting a site can't re-arm it.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS site_trials (
      github_login TEXT PRIMARY KEY,
      user_id      INTEGER NOT NULL UNIQUE,
      created_at   BIGINT NOT NULL
    )
  `);
  await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_sites_app_name_active ON sites (LOWER(app_name)) WHERE status <> 'failed'`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS game_runs (
      id           INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      token        TEXT NOT NULL UNIQUE,
      started_at   BIGINT NOT NULL,
      finished_at  BIGINT,
      won          INTEGER NOT NULL DEFAULT 0,
      time_ms      INTEGER,
      reward       INTEGER NOT NULL DEFAULT 0
    )
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_game_runs_user ON game_runs (user_id, started_at)`);
  await ensureColumn('bots', 'banned', 'INTEGER NOT NULL DEFAULT 0');
  await ensureColumn('bots', 'available', 'INTEGER NOT NULL DEFAULT 1');
  await ensureColumn('bots', 'image_url', 'TEXT');
  // Bots a user deployed straight from a public GitHub URL. Hidden from the
  // public catalog (so the catalog stays curated) but deployable by slug.
  await ensureColumn('payments', 'country', 'TEXT');
  await ensureColumn('payments', 'currency', 'TEXT');
  await ensureColumn('payments', 'amount_local', 'INTEGER');
  await ensureColumn('bots', 'custom', 'BOOLEAN NOT NULL DEFAULT FALSE');
  await ensureColumn('bots', 'custom_by', 'INTEGER');
  await ensureColumn('bot_requests', 'image_url', 'TEXT');
  // Logo uploaded with a bot request. Own table for the same reason as
  // user_avatars: never drag image bytes through the normal row reads.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS bot_images (
      request_id  INTEGER PRIMARY KEY REFERENCES bot_requests(id) ON DELETE CASCADE,
      image_data  BYTEA NOT NULL,
      mime_type   TEXT NOT NULL,
      updated_at  BIGINT NOT NULL
    )
  `);

  await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_users_referral_code ON users(referral_code)`);
  await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username ON users(username)`);
  // One live app per name, case-insensitive. 'failed' rows are excluded
  // because a failed deploy gives its name back. If old data already has
  // duplicates this can't be built — warn loudly instead of crashing boot
  // (list them with: npx tsx scripts/find-duplicate-app-names.ts).
  try {
    await pool.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_deployments_app_name_active
       ON deployments (LOWER(app_name)) WHERE status <> 'failed'`
    );
  } catch (err: any) {
    if (err && err.code === '23505') {
      const dupes = await findDuplicateAppNames();
      console.warn(
        `[db] Could not create unique index on deployments.app_name — ${dupes.length} duplicate name(s) exist: ` +
          dupes.map((d) => d.name).join(', ') +
          '. Run scripts/find-duplicate-app-names.ts, resolve them, then restart.'
      );
    } else {
      throw err;
    }
  }
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_deployments_user_id ON deployments(user_id)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_deployments_bot_slug_status ON deployments(bot_slug, status)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_payments_user_id ON payments(user_id)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_payments_status ON payments(status)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_support_tickets_user_id ON support_tickets(user_id)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_support_tickets_status ON support_tickets(status)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_support_messages_ticket_id ON support_messages(ticket_id)`);

  const { rows: missingCode } = await pool.query(`SELECT id FROM users WHERE referral_code IS NULL`);
  for (const row of missingCode) {
    await pool.query(`UPDATE users SET referral_code = $1 WHERE id = $2`, [generateReferralCode(), row.id]);
  }

  const { rows: missingUsername } = await pool.query(`SELECT id, email FROM users WHERE username IS NULL`);
  for (const row of missingUsername) {
    const username = await generateUniqueUsername(row.email);
    await pool.query(`UPDATE users SET username = $1 WHERE id = $2`, [username, row.id]);
  }

  // Say plainly what we are running on, so a wiped database is obvious in the logs.
  const users = Number((await pool.query(`SELECT COUNT(*) AS n FROM users`)).rows[0].n);
  if (isPostgres) {
    console.log(`[db] PostgreSQL ready (${describeTarget(config.database.url)}) - ${users} user(s)`);
  } else {
    const loaded = await pool.loadedBytes();
    console.log(
      loaded > 0
        ? `[db] loaded ${config.database.path} (${(loaded / 1024).toFixed(0)} KB) - ${users} user(s)`
        : `[db] NEW EMPTY database created at ${config.database.path}${config.database.persistent ? '' : ' - and NO Volume is attached, so it will be erased again on the next deploy'}`
    );
  }
}

// ── Users ───────────────────────────────────────────────

export async function createUser({
  email,
  passwordHash,
  startingCoins = 0,
  referredBy = null,
}: {
  email: string;
  passwordHash: string;
  startingCoins?: number;
  referredBy?: number | null;
}): Promise<User> {
  const username = await generateUniqueUsername(email);
  const { rows } = await pool.query(
    `INSERT INTO users (email, password_hash, coins, referral_code, referred_by, username, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
    [email.toLowerCase().trim(), passwordHash, startingCoins, generateReferralCode(), referredBy, username, Date.now()]
  );
  const user = await getUserById(rows[0].id);
  return user as User;
}

export async function getUserById(id: number): Promise<User | null> {
  const { rows } = await pool.query(`SELECT * FROM users WHERE id = $1`, [id]);
  return rows[0] || null;
}

export async function getUserByEmail(email: string): Promise<User | null> {
  const { rows } = await pool.query(`SELECT * FROM users WHERE email = $1`, [email.toLowerCase().trim()]);
  return rows[0] || null;
}

export async function getUserByUsername(username: string): Promise<User | null> {
  const { rows } = await pool.query(`SELECT * FROM users WHERE username = $1`, [String(username || '').toLowerCase().trim()]);
  return rows[0] || null;
}

export async function getUserByReferralCode(code: string): Promise<User | null> {
  const { rows } = await pool.query(`SELECT * FROM users WHERE referral_code = $1`, [code]);
  return rows[0] || null;
}

export async function updateUsername(userId: number, username: string): Promise<User> {
  const clean = sanitizeUsername(username);
  if (clean !== String(username || '').toLowerCase().trim()) {
    const err = new Error('Username must be 3-20 characters: lowercase letters, numbers, and underscores only.');
    (err as any).code = 'INVALID_USERNAME';
    throw err;
  }
  const existing = await getUserByUsername(clean);
  if (existing && existing.id !== userId) {
    const err = new Error('That username is already taken.');
    (err as any).code = 'USERNAME_TAKEN';
    throw err;
  }
  await pool.query(`UPDATE users SET username = $1 WHERE id = $2`, [clean, userId]);
  const user = await getUserById(userId);
  return user as User;
}

export async function setOtp(userId: number, { code, expiresAt }: { code: string; expiresAt: number }): Promise<void> {
  await pool.query(
    `UPDATE users SET otp_code = $1, otp_expires_at = $2, otp_last_sent_at = $3 WHERE id = $4`,
    [code, expiresAt, Date.now(), userId]
  );
}

export async function clearOtp(userId: number): Promise<void> {
  await pool.query(`UPDATE users SET otp_code = NULL, otp_expires_at = NULL WHERE id = $1`, [userId]);
}

export async function markVerified(userId: number): Promise<void> {
  await pool.query(`UPDATE users SET verified = 1 WHERE id = $1`, [userId]);
}

export async function setPlan(userId: number, plan: string): Promise<void> {
  await pool.query(`UPDATE users SET plan = $1 WHERE id = $2`, [plan, userId]);
}

export async function setBadgeVerified(userId: number, on: boolean): Promise<void> {
  await pool.query(`UPDATE users SET badge_verified = $1 WHERE id = $2`, [on ? 1 : 0, userId]);
}

export async function setAdmin(userId: number, isAdmin: boolean): Promise<void> {
  await pool.query(`UPDATE users SET is_admin = $1 WHERE id = $2`, [isAdmin ? 1 : 0, userId]);
}

export async function setBanned(userId: number, banned: boolean): Promise<void> {
  await pool.query(`UPDATE users SET is_banned = $1 WHERE id = $2`, [banned ? 1 : 0, userId]);
}

export async function updatePassword(userId: number, passwordHash: string): Promise<void> {
  await pool.query(`UPDATE users SET password_hash = $1 WHERE id = $2`, [passwordHash, userId]);
}

// ── Profile picture ─────────────────────────────────────
// Deliberately its own table/queries (see the user_avatars comment in
// init() above) — nothing in this section is ever pulled in by the
// normal per-request user lookup. Only GET /avatar/:userId reads
// image_data; everywhere else just reads users.avatar_updated_at,
// which is cheap and already comes back on the plain user row.

export async function setUserAvatar(userId: number, imageData: Buffer, mimeType: string): Promise<void> {
  const now = Date.now();
  await pool.query(
    `INSERT INTO user_avatars (user_id, image_data, mime_type, updated_at) VALUES ($1, $2, $3, $4)
     ON CONFLICT (user_id) DO UPDATE SET image_data = EXCLUDED.image_data, mime_type = EXCLUDED.mime_type, updated_at = EXCLUDED.updated_at`,
    [userId, imageData, mimeType, now]
  );
  await pool.query(`UPDATE users SET avatar_updated_at = $1 WHERE id = $2`, [now, userId]);
}

export async function getUserAvatar(userId: number): Promise<{ imageData: Buffer; mimeType: string } | null> {
  const { rows } = await pool.query(
    `SELECT image_data, mime_type FROM user_avatars WHERE user_id = $1`,
    [userId]
  );
  if (!rows[0]) return null;
  return { imageData: rows[0].image_data, mimeType: rows[0].mime_type };
}

export async function deleteUserAvatar(userId: number): Promise<void> {
  await pool.query(`DELETE FROM user_avatars WHERE user_id = $1`, [userId]);
  await pool.query(`UPDATE users SET avatar_updated_at = NULL WHERE id = $1`, [userId]);
}

// ── Community chat (single global room) ─────────────────
export interface CommunityMessage {
  id: number;
  user_id: number;
  body: string;
  created_at: string;
  edited_at: string | null;
  username: string | null;
  email: string;
  avatar_updated_at: string | null;
  is_admin: number; // 0 | 1, matches User.is_admin
  verified: number; // 0 | 1 — shows the blue check: admin-granted badge, or an admin
  reply_to_id: number | null;
  reply_username: string | null;
  reply_body: string | null;
  media_name: string | null;       // stored file name, served from /community/media/<name>
  media_type: string | null;       // 'image' | 'video' | 'audio'
  reply_media_type: string | null; // what the quoted message carried, if anything
}

const COMMUNITY_SELECT = `
  SELECT m.id, m.user_id, m.body, m.created_at, m.edited_at, m.reply_to_id,
         m.media_name, m.media_type, r.media_type AS reply_media_type,
         u.username, u.email, u.avatar_updated_at, u.is_admin,
         (u.badge_verified = 1 OR u.is_admin = 1)::int AS verified,
         COALESCE(ru.username, split_part(ru.email, '@', 1)) AS reply_username,
         r.body AS reply_body
  FROM community_messages m
  JOIN users u ON u.id = m.user_id
  LEFT JOIN community_messages r ON r.id = m.reply_to_id AND r.deleted_at IS NULL
  LEFT JOIN users ru ON ru.id = r.user_id
  WHERE m.deleted_at IS NULL`;

export async function getCommunityMessage(id: number): Promise<CommunityMessage | null> {
  const { rows } = await pool.query(`${COMMUNITY_SELECT} AND m.id = $1`, [id]);
  return rows[0] || null;
}

export async function postCommunityMessage(
  userId: number,
  body: string,
  replyToId: number | null = null,
  media: { name: string; type: string } | null = null
): Promise<CommunityMessage> {
  const { rows } = await pool.query(
    `INSERT INTO community_messages (user_id, body, created_at, reply_to_id, media_name, media_type) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
    [userId, body, Date.now(), replyToId, media ? media.name : null, media ? media.type : null]
  );
  return (await getCommunityMessage(rows[0].id)) as CommunityMessage;
}

// The author's latest live message, used to swallow accidental double-sends.
export async function getLastCommunityMessageByUser(userId: number): Promise<CommunityMessage | null> {
  const { rows } = await pool.query(
    `${COMMUNITY_SELECT} AND m.user_id = $1 ORDER BY m.id DESC LIMIT 1`,
    [userId]
  );
  return rows[0] || null;
}

// Most recent `limit` messages, returned oldest-first (ready to render top-to-bottom).
// The page polls this and reconciles by id, so edits and deletes show up too.
export async function listCommunityMessages(limit = 100): Promise<CommunityMessage[]> {
  const { rows } = await pool.query(
    `${COMMUNITY_SELECT} ORDER BY m.id DESC LIMIT $1`,
    [limit]
  );
  return rows.reverse();
}

export async function editCommunityMessage(id: number, body: string): Promise<CommunityMessage | null> {
  await pool.query(`UPDATE community_messages SET body = $1, edited_at = $2 WHERE id = $3`, [body, Date.now(), id]);
  return getCommunityMessage(id);
}

// Soft delete — the author or an admin (see routes/community.ts).
export async function deleteCommunityMessage(id: number): Promise<void> {
  await pool.query(`UPDATE community_messages SET deleted_at = $1 WHERE id = $2`, [Date.now(), id]);
}

export async function countReferrals(userId: number): Promise<number> {
  const { rows } = await pool.query(`SELECT COUNT(*) AS n FROM users WHERE referred_by = $1`, [userId]);
  return parseInt(rows[0].n, 10);
}

export async function addCoins(userId: number, amount: number): Promise<User> {
  await pool.query(`UPDATE users SET coins = coins + $1 WHERE id = $2`, [amount, userId]);
  const user = await getUserById(userId);
  return user as User;
}

export async function addCoinsWithExpiry(userId: number, amount: number, expiryDays: number): Promise<User> {
  const newExpiry = Date.now() + expiryDays * 24 * 60 * 60 * 1000;
  await pool.query(
    `UPDATE users
     SET coins = coins + $1,
         coins_expire_at = GREATEST(COALESCE(coins_expire_at, 0), $2)
     WHERE id = $3`,
    [amount, newExpiry, userId]
  );
  const user = await getUserById(userId);
  return user as User;
}

export async function deductCoinsIfSufficient(userId: number, amount: number): Promise<boolean> {
  const { rows } = await pool.query(
    `UPDATE users SET coins = coins - $1 WHERE id = $2 AND coins >= $1 RETURNING id`,
    [amount, userId]
  );
  return rows.length > 0;
}

export async function expireStaleCoins(): Promise<number> {
  const { rows } = await pool.query(
    `UPDATE users
     SET coins = 0
     WHERE coins_expire_at IS NOT NULL AND coins_expire_at < $1 AND coins > 0
     RETURNING id`,
    [Date.now()]
  );
  return rows.length;
}

export async function rewardReferrerIfDue(newUser: User, bonusCoins: number): Promise<void> {
  if (!newUser.referred_by || newUser.referral_rewarded_at) return;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `UPDATE users SET coins = coins + $1, referral_coins_earned = referral_coins_earned + $1 WHERE id = $2`,
      [bonusCoins, newUser.referred_by]
    );
    await client.query(`UPDATE users SET coins = coins + $1 WHERE id = $2`, [bonusCoins, newUser.id]);
    await client.query(`UPDATE users SET referral_rewarded_at = $1 WHERE id = $2`, [Date.now(), newUser.id]);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

export async function claimDailyCoins(userId: number, amount: number, periodHours = 24): Promise<boolean> {
  const cutoff = Date.now() - periodHours * 60 * 60 * 1000;
  const { rows } = await pool.query(
    `UPDATE users
     SET coins = coins + $1, last_claim_at = $2
     WHERE id = $3 AND (last_claim_at IS NULL OR last_claim_at <= $4)
     RETURNING id`,
    [amount, Date.now(), userId, cutoff]
  );
  return rows.length > 0;
}

export function nextClaimAt(user: User, periodHours = 24): number | null {
  if (!user.last_claim_at) return null;
  const next = Number(user.last_claim_at) + periodHours * 60 * 60 * 1000;
  return next > Date.now() ? next : null;
}

// ── Deployments ─────────────────────────────────────────

export async function createDeployment({
  userId,
  botSlug,
  appName,
  herokuAppSetupId,
  coinsCharged = 0,
  herokuAccountId = null,
}: {
  userId: number;
  botSlug: string;
  appName: string;
  herokuAppSetupId?: string | null;
  coinsCharged?: number;
  herokuAccountId?: number | null;
}): Promise<Deployment> {
  const now = Date.now();
  const { rows } = await pool.query(
    `INSERT INTO deployments (user_id, bot_slug, app_name, heroku_app_setup_id, coins_charged, last_charged_at, heroku_account_id, status, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending', $6, $6) RETURNING id`,
    [userId, botSlug, appName, herokuAppSetupId || null, coinsCharged, now, herokuAccountId]
  );
  const deployment = await getDeploymentById(rows[0].id);
  return deployment as Deployment;
}

export function isUniqueViolation(err: unknown): boolean {
  return Boolean(err && (err as any).code === '23505');
}

/** True if a non-failed deployment already uses this name (case-insensitive). */
export async function isAppNameTaken(name: string): Promise<boolean> {
  const { rows } = await pool.query(
    `SELECT 1 FROM deployments WHERE LOWER(app_name) = LOWER($1) AND status <> 'failed'
     UNION ALL
     SELECT 1 FROM sites WHERE LOWER(app_name) = LOWER($1) AND status <> 'failed' LIMIT 1`,
    [name]
  );
  return rows.length > 0;
}

/** Fills in the Heroku app-setup id once Heroku has accepted the deploy. */
export async function attachAppSetup(id: number, herokuAppSetupId: string, appName: string): Promise<void> {
  await pool.query(
    `UPDATE deployments SET heroku_app_setup_id = $1, app_name = $2, updated_at = $3 WHERE id = $4`,
    [herokuAppSetupId, appName, Date.now(), id]
  );
}

/** Names used by more than one non-failed deployment — for cleanup. */
export async function findDuplicateAppNames(): Promise<{ name: string; count: number; ids: number[] }[]> {
  const { rows } = await pool.query(`
    SELECT LOWER(app_name) AS name, COUNT(*) AS count, ${isPostgres ? 'STRING_AGG(id::text, \',\')' : 'GROUP_CONCAT(id)'} AS ids
    FROM deployments
    WHERE status <> 'failed'
    GROUP BY LOWER(app_name)
    HAVING COUNT(*) > 1
    ORDER BY name
  `);
  return rows.map((r) => ({
    name: r.name,
    count: Number(r.count),
    ids: String(r.ids).split(',').map(Number).sort((a, b) => a - b),
  }));
}

export async function getDeploymentById(id: number | string): Promise<Deployment | null> {
  const { rows } = await pool.query(`SELECT * FROM deployments WHERE id = $1`, [id]);
  return rows[0] || null;
}

export async function updateDeploymentStatus(
  id: number,
  { status, herokuAppUrl, failureMessage }: { status: string; herokuAppUrl?: string | null; failureMessage?: string | null }
): Promise<void> {
  await pool.query(
    `UPDATE deployments
     SET status = $1, heroku_app_url = $2, failure_message = $3, updated_at = $4
     WHERE id = $5`,
    [status, herokuAppUrl || null, failureMessage || null, Date.now(), id]
  );
}

export async function touchDeploymentCharged(id: number): Promise<void> {
  await pool.query(`UPDATE deployments SET last_charged_at = $1, updated_at = $1 WHERE id = $2`, [Date.now(), id]);
}

export async function deleteDeployment(id: number): Promise<void> {
  await pool.query(`DELETE FROM deployments WHERE id = $1`, [id]);
}

export async function listDeploymentsForUser(userId: number, limit = 50): Promise<Deployment[]> {
  const { rows } = await pool.query(
    `SELECT * FROM deployments WHERE user_id = $1 ORDER BY created_at DESC LIMIT $2`,
    [userId, limit]
  );
  return rows;
}

export async function getDeploymentStatsForUser(userId: number): Promise<DeploymentStats> {
  const { rows } = await pool.query(
    `SELECT status, COUNT(*) AS n FROM deployments WHERE user_id = $1 GROUP BY status`,
    [userId]
  );
  const stats: DeploymentStats = { total: 0, active: 0, inactive: 0, pending: 0 };
  for (const row of rows) {
    const n = parseInt(row.n, 10);
    stats.total += n;
    if (row.status === 'succeeded') stats.active += n;
    else if (row.status === 'failed' || row.status === 'stopped') stats.inactive += n;
    else stats.pending += n;
  }
  return stats;
}

export async function countActiveDeploymentsForBot(botSlug: string): Promise<number> {
  const { rows } = await pool.query(
    `SELECT COUNT(*) AS n FROM deployments WHERE bot_slug = $1 AND status = 'succeeded'`,
    [botSlug]
  );
  return parseInt(rows[0].n, 10);
}

/** Is this deployment one of the owner's `limit` oldest running bots? (Those are the ones a package month covers.) */
export async function isAmongOldestRunning(userId: number, deploymentId: number, limit: number): Promise<boolean> {
  const { rows } = await pool.query(
    `SELECT id FROM deployments WHERE user_id = $1 AND status = 'succeeded' ORDER BY created_at ASC, id ASC LIMIT $2`,
    [userId, limit]
  );
  return rows.some((r: any) => r.id === deploymentId);
}

export function hasPackageMonth(user: Pick<User, 'premium_until'>): boolean {
  return !!user.premium_until && Number(user.premium_until) > Date.now();
}

export async function getDeploymentsDueForRenewal(periodHours: number): Promise<Deployment[]> {
  const { rows } = await pool.query(
    `SELECT * FROM deployments
     WHERE status = 'succeeded' AND $1 - last_charged_at >= $2`,
    [Date.now(), periodHours * 60 * 60 * 1000]
  );
  return rows;
}

// Deployments NOT YET overdue, but due within the next `warnWithinHours`
// — the forward-looking counterpart to getDeploymentsDueForRenewal
// above, used to warn a user (bell + email) before a renewal charge is
// actually attempted, rather than only after it fails. Global (every
// user) — services/billing.ts's sweep uses this one for the proactive
// email check.
export async function getDeploymentsRenewingSoon(periodHours: number, warnWithinHours: number): Promise<Deployment[]> {
  const periodMs = periodHours * 60 * 60 * 1000;
  const warnWithinMs = warnWithinHours * 60 * 60 * 1000;
  const { rows } = await pool.query(
    `SELECT * FROM deployments
     WHERE status = 'succeeded'
       AND $1 - last_charged_at >= $2
       AND $1 - last_charged_at < $3`,
    [Date.now(), periodMs - warnWithinMs, periodMs]
  );
  return rows;
}

// Same window as above, scoped to one user — services/notifications.ts
// uses this one for the live "renews soon" bell item.
export async function listUpcomingRenewalsForUser(userId: number, periodHours: number, warnWithinHours: number): Promise<Deployment[]> {
  const periodMs = periodHours * 60 * 60 * 1000;
  const warnWithinMs = warnWithinHours * 60 * 60 * 1000;
  const { rows } = await pool.query(
    `SELECT * FROM deployments
     WHERE user_id = $1 AND status = 'succeeded'
       AND $2 - last_charged_at >= $3
       AND $2 - last_charged_at < $4`,
    [userId, Date.now(), periodMs - warnWithinMs, periodMs]
  );
  return rows;
}

export async function getSiteStats(): Promise<SiteStats> {
  const [{ rows: userRows }, { rows: deployRows }, { rows: totalDeployRows }, { rows: coinRows }] = await Promise.all([
    pool.query(`SELECT COUNT(*) AS n FROM users`),
    pool.query(`SELECT COUNT(*) AS n FROM deployments WHERE status = 'succeeded'`),
    pool.query(`SELECT COUNT(*) AS n FROM deployments`),
    pool.query(`SELECT COALESCE(SUM(coins), 0) AS n FROM users`),
  ]);
  return {
    users: parseInt(userRows[0].n, 10),
    activeDeployments: parseInt(deployRows[0].n, 10),
    totalDeployments: parseInt(totalDeployRows[0].n, 10),
    coinsInCirculation: parseInt(coinRows[0].n, 10),
  };
}

// ── Admin: user list ────────────────────────────────────

export async function countAllUsers(search = ''): Promise<number> {
  const { rows } = await pool.query(
    `SELECT COUNT(*) AS n FROM users WHERE email ILIKE $1`,
    [`%${search.trim()}%`]
  );
  return parseInt(rows[0].n, 10);
}

export async function listUsers({ search = '', limit = 25, offset = 0 }: { search?: string; limit?: number; offset?: number } = {}): Promise<UserWithCounts[]> {
  const { rows } = await pool.query(
    `SELECT u.*,
       (SELECT COUNT(*) FROM users r WHERE r.referred_by = u.id) AS referral_count,
       (SELECT COUNT(*) FROM deployments d WHERE d.user_id = u.id) AS deploy_count,
       (SELECT COUNT(*) FROM deployments d WHERE d.user_id = u.id AND d.status = 'succeeded') AS active_deploy_count
     FROM users u
     WHERE u.email ILIKE $1
     ORDER BY u.created_at DESC
     LIMIT $2 OFFSET $3`,
    [`%${search.trim()}%`, limit, offset]
  );
  return rows;
}

// ── Admin: deployment list (every deployment platform-wide) ─────

export async function countAllDeployments({ search = '', status = '' }: { search?: string; status?: string } = {}): Promise<number> {
  const { rows } = await pool.query(
    `SELECT COUNT(*) AS n
     FROM deployments d JOIN users u ON u.id = d.user_id
     WHERE (d.app_name ILIKE $1 OR u.email ILIKE $1 OR d.bot_slug ILIKE $1)
       AND ($2 = '' OR d.status = $2)`,
    [`%${search.trim()}%`, status]
  );
  return parseInt(rows[0].n, 10);
}

export async function listAllDeployments({
  search = '',
  status = '',
  limit = 25,
  offset = 0,
}: { search?: string; status?: string; limit?: number; offset?: number } = {}): Promise<DeploymentWithUser[]> {
  const { rows } = await pool.query(
    `SELECT d.*, u.email AS user_email, u.username AS user_username, u.avatar_updated_at AS user_avatar_updated_at
     FROM deployments d JOIN users u ON u.id = d.user_id
     WHERE (d.app_name ILIKE $1 OR u.email ILIKE $1 OR d.bot_slug ILIKE $1)
       AND ($2 = '' OR d.status = $2)
     ORDER BY d.created_at DESC
     LIMIT $3 OFFSET $4`,
    [`%${search.trim()}%`, status, limit, offset]
  );
  return rows;
}

export async function getDeploymentStatusCounts(): Promise<DeploymentStatusCounts> {
  const { rows } = await pool.query(`SELECT status, COUNT(*) AS n FROM deployments GROUP BY status`);
  const counts: DeploymentStatusCounts = { pending: 0, succeeded: 0, failed: 0, stopped: 0 };
  for (const row of rows) (counts as any)[row.status] = parseInt(row.n, 10);
  return counts;
}

export async function getUserStatusCounts(): Promise<UserStatusCounts> {
  const { rows } = await pool.query(`
    SELECT
      COUNT(*) AS total,
      COUNT(*) FILTER (WHERE is_admin = 1) AS admins,
      COUNT(*) FILTER (WHERE plan = 'premium') AS premium,
      COUNT(*) FILTER (WHERE is_banned = 1) AS banned
    FROM users
  `);
  const row = rows[0];
  return {
    total: parseInt(row.total, 10),
    admins: parseInt(row.admins, 10),
    premium: parseInt(row.premium, 10),
    banned: parseInt(row.banned, 10),
  };
}

// ── Payments (MarzPay coin top-ups) ─────────────────────

export async function createPayment({
  userId,
  reference,
  coins,
  amountUgx,
  phoneNumber,
  country,
  currency,
  amountLocal,
}: {
  userId: number;
  reference: string;
  coins: number;
  amountUgx: number;
  phoneNumber?: string | null;
  country?: string | null;
  currency?: string | null;
  amountLocal?: number | null;
}): Promise<Payment> {
  const now = Date.now();
  const { rows } = await pool.query(
    `INSERT INTO payments (user_id, reference, coins, amount_ugx, phone_number, status, created_at, updated_at, country, currency, amount_local)
     VALUES ($1, $2, $3, $4, $5, 'pending', $6, $6, $7, $8, $9) RETURNING id`,
    [userId, reference, coins, amountUgx, phoneNumber || null, now, country || null, currency || null, amountLocal ?? null]
  );
  const payment = await getPaymentById(rows[0].id);
  return payment as Payment;
}

export async function getPaymentById(id: number | string): Promise<Payment | null> {
  const { rows } = await pool.query(`SELECT * FROM payments WHERE id = $1`, [id]);
  return rows[0] || null;
}

export async function setPaymentPaystack(id: number, paystackRef: string, amountKes: number): Promise<void> {
  await pool.query(
    `UPDATE payments SET paystack_ref = $1, amount_kes = $2, provider = 'paystack', updated_at = $3 WHERE id = $4`,
    [paystackRef, amountKes, Date.now(), id]
  );
}

export async function getPaymentByPaystackRef(ref: string): Promise<Payment | null> {
  const { rows } = await pool.query(`SELECT * FROM payments WHERE paystack_ref = $1`, [ref]);
  return rows[0] || null;
}

export async function getPaymentByReference(reference: string): Promise<Payment | null> {
  const { rows } = await pool.query(`SELECT * FROM payments WHERE reference = $1`, [reference]);
  return rows[0] || null;
}

export async function updatePaymentStatus(
  id: number,
  { status, marzUuid, provider, providerTxnId, failureMessage }: {
    status: string;
    marzUuid?: string | null;
    provider?: string | null;
    providerTxnId?: string | null;
    failureMessage?: string | null;
  }
): Promise<void> {
  await pool.query(
    `UPDATE payments
     SET status = $1,
         marz_uuid = COALESCE($2, marz_uuid),
         provider = COALESCE($3, provider),
         provider_txn_id = COALESCE($4, provider_txn_id),
         failure_message = COALESCE($5, failure_message),
         updated_at = $6
     WHERE id = $7`,
    [status, marzUuid || null, provider || null, providerTxnId || null, failureMessage || null, Date.now(), id]
  );
}

export interface CompletePaymentResult {
  ok: boolean;
  reason?: 'not_found' | 'already_completed' | 'already_failed';
  payment?: Payment;
}

export async function completePaymentAndCredit(reference: string): Promise<CompletePaymentResult> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `SELECT * FROM payments WHERE reference = $1 FOR UPDATE`,
      [reference]
    );
    const payment = rows[0];
    if (!payment) {
      await client.query('ROLLBACK');
      return { ok: false, reason: 'not_found' };
    }
    if (payment.status === 'completed') {
      await client.query('ROLLBACK');
      return { ok: false, reason: 'already_completed', payment };
    }
    if (payment.status === 'failed') {
      await client.query('ROLLBACK');
      return { ok: false, reason: 'already_failed', payment };
    }

    await client.query(
      `UPDATE payments SET status = 'completed', updated_at = $1 WHERE id = $2`,
      [Date.now(), payment.id]
    );
    if (String(payment.reference).startsWith('JX-HC-')) {
      // Hosting coins: a separate wallet, only spent on Web hosting, never expire.
      await client.query(`UPDATE users SET hosting_coins = hosting_coins + $1 WHERE id = $2`, [payment.coins, payment.user_id]);
    } else {
      // A bot-coin package: the coins last packagePremiumDays, and for that
      // month the buyer's first few bots renew without any coin deduction.
      const until = Date.now() + config.coins.packagePremiumDays * 24 * 60 * 60 * 1000;
      await client.query(
        `UPDATE users SET coins = coins + $1,
           coins_expire_at = GREATEST(COALESCE(coins_expire_at, 0), $2),
           premium_until = GREATEST(COALESCE(premium_until, 0), $2)
         WHERE id = $3`,
        [payment.coins, until, payment.user_id]
      );
    }
    await client.query('COMMIT');
    return { ok: true, payment };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

export async function listPaymentsForUser(userId: number, limit = 20): Promise<Payment[]> {
  const { rows } = await pool.query(
    `SELECT * FROM payments WHERE user_id = $1 ORDER BY created_at DESC LIMIT $2`,
    [userId, limit]
  );
  return rows;
}

// ── Admin: payments across every user (Admin -> Payments) ───────

export async function countAllPayments({ status = '' }: { status?: string } = {}): Promise<number> {
  const { rows } = await pool.query(
    `SELECT COUNT(*) AS n FROM payments WHERE ($1 = '' OR status = $1)`,
    [status]
  );
  return parseInt(rows[0].n, 10);
}

export async function listAllPayments({
  status = '', limit = 25, offset = 0,
}: { status?: string; limit?: number; offset?: number } = {}): Promise<PaymentWithUser[]> {
  const { rows } = await pool.query(
    `SELECT p.*, u.email AS user_email
     FROM payments p JOIN users u ON u.id = p.user_id
     WHERE ($1 = '' OR p.status = $1)
     ORDER BY p.created_at DESC
     LIMIT $2 OFFSET $3`,
    [status, limit, offset]
  );
  return rows;
}

// ── Support tickets ──────────────────────────────────────

export async function createTicket({
  userId,
  authorEmail,
  subject,
  body,
}: { userId: number; authorEmail: string; subject: string; body: string }): Promise<SupportTicketWithUser> {
  const now = Date.now();
  const { rows } = await pool.query(
    `INSERT INTO support_tickets (user_id, subject, status, created_at, updated_at)
     VALUES ($1, $2, 'open', $3, $3) RETURNING id`,
    [userId, subject, now]
  );
  const ticketId = rows[0].id;
  await pool.query(
    `INSERT INTO support_messages (ticket_id, is_admin, author_email, body, created_at)
     VALUES ($1, 0, $2, $3, $4)`,
    [ticketId, authorEmail, body, now]
  );
  const ticket = await getTicketById(ticketId);
  return ticket as SupportTicketWithUser;
}

export async function getTicketById(id: number | string): Promise<SupportTicketWithUser | null> {
  const { rows } = await pool.query(
    `SELECT t.*, u.email AS user_email
     FROM support_tickets t JOIN users u ON u.id = t.user_id
     WHERE t.id = $1`,
    [id]
  );
  return rows[0] || null;
}

export async function listTicketsForUser(userId: number): Promise<SupportTicket[]> {
  const { rows } = await pool.query(
    `SELECT * FROM support_tickets WHERE user_id = $1 ORDER BY updated_at DESC`,
    [userId]
  );
  return rows;
}

export async function listAllTickets({
  status = '',
  search = '',
  limit = 25,
  offset = 0,
}: { status?: string; search?: string; limit?: number; offset?: number } = {}): Promise<SupportTicketWithUser[]> {
  const conditions: string[] = [];
  const params: any[] = [];
  if (status) {
    params.push(status);
    conditions.push(`t.status = $${params.length}`);
  }
  if (search) {
    params.push(`%${search.trim()}%`);
    conditions.push(`(u.email ILIKE $${params.length} OR t.subject ILIKE $${params.length})`);
  }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  params.push(limit, offset);
  const { rows } = await pool.query(
    `SELECT t.*, u.email AS user_email
     FROM support_tickets t JOIN users u ON u.id = t.user_id
     ${where}
     ORDER BY t.updated_at DESC
     LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params
  );
  return rows;
}

export async function countAllTickets({ status = '', search = '' }: { status?: string; search?: string } = {}): Promise<number> {
  const conditions: string[] = [];
  const params: any[] = [];
  if (status) {
    params.push(status);
    conditions.push(`t.status = $${params.length}`);
  }
  if (search) {
    params.push(`%${search.trim()}%`);
    conditions.push(`(u.email ILIKE $${params.length} OR t.subject ILIKE $${params.length})`);
  }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const { rows } = await pool.query(
    `SELECT COUNT(*) AS n FROM support_tickets t JOIN users u ON u.id = t.user_id ${where}`,
    params
  );
  return Number(rows[0].n);
}

export async function getMessagesForTicket(ticketId: number): Promise<SupportMessage[]> {
  const { rows } = await pool.query(
    `SELECT * FROM support_messages WHERE ticket_id = $1 ORDER BY created_at ASC`,
    [ticketId]
  );
  return rows;
}

export async function addTicketMessage({
  ticketId,
  isAdmin,
  authorEmail,
  body,
}: { ticketId: number; isAdmin: boolean; authorEmail: string; body: string }): Promise<void> {
  const now = Date.now();
  await pool.query(
    `INSERT INTO support_messages (ticket_id, is_admin, author_email, body, created_at)
     VALUES ($1, $2, $3, $4, $5)`,
    [ticketId, isAdmin ? 1 : 0, authorEmail, body, now]
  );
  if (isAdmin) {
    await pool.query(`UPDATE support_tickets SET updated_at = $1 WHERE id = $2`, [now, ticketId]);
  } else {
    await pool.query(`UPDATE support_tickets SET updated_at = $1, status = 'open' WHERE id = $2`, [now, ticketId]);
  }
}

export async function setTicketStatus(ticketId: number, status: string): Promise<void> {
  await pool.query(
    `UPDATE support_tickets SET status = $1, updated_at = $2 WHERE id = $3`,
    [status, Date.now(), ticketId]
  );
}

export async function close(): Promise<void> {
  await pool.end();
}
process.once('SIGINT', () => close().finally(() => process.exit(0)));
process.once('SIGTERM', () => close().finally(() => process.exit(0)));

// ── Heroku account pool ──────────────────────────────────

export async function listHerokuAccounts(): Promise<HerokuAccountWithUsage[]> {
  const { rows } = await pool.query(`
    SELECT a.*,
      ((SELECT COUNT(*) FROM deployments d WHERE d.heroku_account_id = a.id AND d.status != 'failed') + (SELECT COUNT(*) FROM sites s WHERE s.heroku_account_id = a.id AND s.status != 'failed')) AS used_count
    FROM heroku_accounts a
    ORDER BY a.created_at DESC
  `);
  return rows;
}

export async function getHerokuAccountById(id: number | string): Promise<HerokuAccount | null> {
  const { rows } = await pool.query(`SELECT * FROM heroku_accounts WHERE id = $1`, [id]);
  return rows[0] || null;
}

export async function createHerokuAccount({ label, apiKey, maxApps }: { label: string; apiKey: string; maxApps: number }): Promise<HerokuAccount> {
  const { rows } = await pool.query(
    `INSERT INTO heroku_accounts (label, api_key, max_apps, is_active, created_at)
     VALUES ($1, $2, $3, 1, $4) RETURNING *`,
    [label, apiKey, maxApps, Date.now()]
  );
  return rows[0];
}

export async function updateHerokuAccount(
  id: number,
  { label, apiKey, maxApps, isActive }: { label: string; apiKey?: string | null; maxApps: number; isActive: boolean }
): Promise<HerokuAccount | null> {
  const { rows } = await pool.query(
    `UPDATE heroku_accounts
     SET label = $1, api_key = COALESCE($2, api_key), max_apps = $3, is_active = $4
     WHERE id = $5 RETURNING *`,
    [label, apiKey || null, maxApps, isActive ? 1 : 0, id]
  );
  return rows[0] || null;
}

export async function deleteHerokuAccount(id: number): Promise<void> {
  await pool.query(`DELETE FROM heroku_accounts WHERE id = $1`, [id]);
}

export async function pickAvailableHerokuAccount(): Promise<HerokuAccountWithUsage | null> {
  const { rows } = await pool.query(`
    SELECT a.*,
      ((SELECT COUNT(*) FROM deployments d WHERE d.heroku_account_id = a.id AND d.status != 'failed') + (SELECT COUNT(*) FROM sites s WHERE s.heroku_account_id = a.id AND s.status != 'failed')) AS used_count
    FROM heroku_accounts a
    WHERE a.is_active = 1
    ORDER BY (a.max_apps - (SELECT COUNT(*) FROM deployments d WHERE d.heroku_account_id = a.id AND d.status != 'failed') - (SELECT COUNT(*) FROM sites s WHERE s.heroku_account_id = a.id AND s.status != 'failed')) DESC
    LIMIT 1
  `);
  const candidate = rows[0];
  if (candidate && Number(candidate.used_count) < candidate.max_apps) return candidate;
  return null;
}

export async function resolveHerokuApiKey(deployment: Deployment): Promise<string | null> {
  if (deployment.heroku_account_id) {
    const account = await getHerokuAccountById(deployment.heroku_account_id);
    if (account) return account.api_key;
  }
  return config.heroku.apiKey || null;
}

export async function getHerokuPoolStats(): Promise<HerokuPoolStats> {
  const accounts = await listHerokuAccounts();
  const activeAccounts = accounts.filter((a) => a.is_active);
  const totalCapacity = activeAccounts.reduce((sum, a) => sum + a.max_apps, 0);
  const totalUsed = accounts.reduce((sum, a) => sum + Number(a.used_count), 0);
  return {
    accounts,
    activeAccountCount: activeAccounts.length,
    totalCapacity,
    totalUsed,
    availableCapacity: Math.max(0, totalCapacity - totalUsed),
  };
}

export async function resolveHerokuApiKeyById(accountId: number | null): Promise<string | null> {
  if (accountId) {
    const account = await getHerokuAccountById(accountId);
    if (account) return account.api_key;
  }
  return config.heroku.apiKey || null;
}

// ── Sites (Web hosting) ─────────────────────────────────────────

export async function createSite({
  userId, githubOwner, githubRepo, branch, appName, plan, herokuAccountId, coinsCharged, hostingCoinsCharged = 0,
}: {
  userId: number; githubOwner: string; githubRepo: string; branch: string; appName: string; plan: string; herokuAccountId: number | null;
  coinsCharged: number; hostingCoinsCharged?: number;
}): Promise<Site> {
  const now = Date.now();
  const { rows } = await pool.query(
    `INSERT INTO sites (user_id, github_owner, github_repo, branch, app_name, plan, heroku_account_id, coins_charged, hosting_coins_charged, status, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $10, 'pending', $9, $9) RETURNING *`,
    [userId, githubOwner, githubRepo, branch, appName, plan, herokuAccountId, coinsCharged, now, hostingCoinsCharged]
  );
  return rows[0];
}

/** Atomically claims the free month. False if this GitHub account OR this user already used it. */
export async function claimFreeTrial(userId: number, githubLogin: string): Promise<boolean> {
  const { rowCount } = await pool.query(
    `INSERT INTO site_trials (github_login, user_id, created_at) VALUES (LOWER($1), $2, $3) ON CONFLICT DO NOTHING`,
    [githubLogin, userId, Date.now()]
  );
  return (rowCount ?? 0) > 0;
}

/** Gives the free month back (the site never went live). */
export async function releaseFreeTrial(userId: number): Promise<void> {
  await pool.query(`DELETE FROM site_trials WHERE user_id = $1`, [userId]);
}

export async function hasUsedFreeTrial(userId: number, githubLogin: string): Promise<boolean> {
  const { rows } = await pool.query(
    `SELECT 1 FROM site_trials WHERE user_id = $1 OR github_login = LOWER($2) LIMIT 1`,
    [userId, githubLogin]
  );
  return rows.length > 0;
}

/** Moves a site to Pro and sets how long it's paid for. Pass coinsCharged = the amount just paid. */
export async function upgradeSiteToPro(id: number, paidUntil: number, coinsCharged: number, hostingCoinsCharged = 0): Promise<void> {
  await pool.query(
    `UPDATE sites SET plan = 'pro', paid_until = $1, coins_charged = $2, hosting_coins_charged = $3, expiry_warned_at = NULL, updated_at = $4 WHERE id = $5`,
    [paidUntil, coinsCharged, hostingCoinsCharged, Date.now(), id]
  );
}

export async function clearSiteCoinsCharged(id: number): Promise<void> {
  await pool.query(`UPDATE sites SET coins_charged = 0, hosting_coins_charged = 0, updated_at = $1 WHERE id = $2`, [Date.now(), id]);
}

// ── Pro coins (Web hosting balance) ─────────────────────────────

/** Admin grant/removal. Never goes below zero. */
export async function addHostingCoins(userId: number, amount: number): Promise<void> {
  await pool.query(`UPDATE users SET hosting_coins = GREATEST(0, hosting_coins + $1) WHERE id = $2`, [amount, userId]);
}

/**
 * Pays for hosting from the HOSTING wallet only (bot coins/JC are a
 * separate wallet). One atomic statement so two requests can't both pass
 * the balance check. Returns what was taken (fromJc is always 0 now, kept
 * so refunds keep one shape), or null if the wallet can't cover it.
 */
export async function spendForHosting(userId: number, amount: number): Promise<{ fromHosting: number; fromJc: number } | null> {
  const { rows } = await pool.query(
    `UPDATE users SET hosting_coins = hosting_coins - $2::int
     WHERE id = $1 AND hosting_coins >= $2::int
     RETURNING $2::int AS from_hosting`,
    [userId, amount]
  );
  if (!rows.length) return null;
  const fromHosting = Number(rows[0].from_hosting);
  return { fromHosting, fromJc: amount - fromHosting };
}

/** Gives back exactly what spendForHosting took, to the balances it came from. */
export async function refundForHosting(userId: number, fromHosting: number, fromJc: number): Promise<void> {
  await pool.query(`UPDATE users SET hosting_coins = hosting_coins + $1, coins = coins + $2 WHERE id = $3`, [fromHosting, fromJc, userId]);
}

export async function getSiteById(id: number | string): Promise<Site | null> {
  const { rows } = await pool.query(`SELECT * FROM sites WHERE id = $1`, [id]);
  return rows[0] || null;
}

export async function listSitesForUser(userId: number): Promise<Site[]> {
  const { rows } = await pool.query(`SELECT * FROM sites WHERE user_id = $1 ORDER BY created_at DESC`, [userId]);
  return rows;
}

export async function countLiveSitesForUser(userId: number): Promise<number> {
  const { rows } = await pool.query(`SELECT COUNT(*) AS n FROM sites WHERE user_id = $1 AND status <> 'failed'`, [userId]);
  return parseInt(rows[0].n, 10);
}

export async function attachSiteSetup(id: number, setupId: string, appName: string): Promise<void> {
  await pool.query(`UPDATE sites SET heroku_app_setup_id = $1, app_name = $2, updated_at = $3 WHERE id = $4`, [setupId, appName, Date.now(), id]);
}

export async function updateSiteStatus(
  id: number,
  { status, url, failureMessage, paidUntil }: { status: string; url?: string | null; failureMessage?: string | null; paidUntil?: number | null }
): Promise<void> {
  await pool.query(
    `UPDATE sites SET status = $1, heroku_app_url = COALESCE($2, heroku_app_url), failure_message = $3,
       paid_until = COALESCE($4, paid_until),
       expiry_warned_at = CASE WHEN $4::bigint IS NOT NULL THEN NULL ELSE expiry_warned_at END,
       updated_at = $5 WHERE id = $6`,
    [status, url || null, failureMessage || null, paidUntil ?? null, Date.now(), id]
  );
}

const SITE_FLAGS = ['live_at', 'expiry_warned_at'] as const;

/** Sets (or clears, with null) one of the "already told the user" timestamps. */
export async function setSiteFlag(id: number, flag: (typeof SITE_FLAGS)[number], value: number | null): Promise<void> {
  if (!SITE_FLAGS.includes(flag)) throw new Error('bad flag');
  await pool.query(`UPDATE sites SET ${flag} = $1 WHERE id = $2`, [value, id]);
}

/** Builds that were started recently and haven't finished — the watcher finalises these even if the user closed the page. */
export async function listPendingSites(maxAgeMs: number): Promise<Site[]> {
  const { rows } = await pool.query(
    `SELECT * FROM sites WHERE status = 'pending' AND heroku_app_setup_id IS NOT NULL AND created_at > $1`,
    [Date.now() - maxAgeMs]
  );
  return rows;
}

/** Live sites whose paid period ends within `withinMs` and haven't been warned yet. */
export async function listSitesNeedingExpiryWarning(withinMs: number): Promise<Site[]> {
  const now = Date.now();
  const { rows } = await pool.query(
    `SELECT * FROM sites WHERE status = 'succeeded' AND paid_until IS NOT NULL AND paid_until > $1 AND paid_until <= $2 AND expiry_warned_at IS NULL`,
    [now, now + withinMs]
  );
  return rows;
}

export async function setSiteUrl(id: number, url: string): Promise<void> {
  await pool.query(`UPDATE sites SET heroku_app_url = $1, updated_at = $2 WHERE id = $3`, [url, Date.now(), id]);
}

export async function deleteSite(id: number): Promise<void> {
  await pool.query(`DELETE FROM sites WHERE id = $1`, [id]);
}

/** Running sites whose paid period (free month or a paid one) has ended. */
export async function listSitesDueForRenewal(now: number): Promise<Site[]> {
  const { rows } = await pool.query(`SELECT * FROM sites WHERE status = 'succeeded' AND paid_until IS NOT NULL AND paid_until <= $1`, [now]);
  return rows;
}

// ── Car game ────────────────────────────────────────────────────

export interface GameRun { id: number; user_id: number; token: string; started_at: string; finished_at: string | null; won: number; time_ms: number | null; reward: number }

export async function createGameRun(userId: number, token: string): Promise<void> {
  await pool.query(`INSERT INTO game_runs (user_id, token, started_at) VALUES ($1, $2, $3)`, [userId, token, Date.now()]);
}

export async function getLastGameStart(userId: number): Promise<number> {
  const { rows } = await pool.query(`SELECT MAX(started_at) AS t FROM game_runs WHERE user_id = $1`, [userId]);
  return rows[0].t ? Number(rows[0].t) : 0;
}

/** Closes a run exactly once (the WHERE finished_at IS NULL is the single-use guard). */
export async function closeGameRun(token: string, userId: number): Promise<GameRun | null> {
  const { rows } = await pool.query(
    `UPDATE game_runs SET finished_at = $1 WHERE token = $2 AND user_id = $3 AND finished_at IS NULL RETURNING *`,
    [Date.now(), token, userId]
  );
  return rows[0] || null;
}

export async function recordGameWin(id: number, timeMs: number, reward: number): Promise<void> {
  await pool.query(`UPDATE game_runs SET won = 1, time_ms = $1, reward = $2 WHERE id = $3`, [timeMs, reward, id]);
}

/** Paid wins in the last 24h — what the daily cap counts. */
export async function countPaidGameWinsSince(userId: number, since: number): Promise<number> {
  const { rows } = await pool.query(`SELECT COUNT(*) AS n FROM game_runs WHERE user_id = $1 AND won = 1 AND reward > 0 AND finished_at > $2`, [userId, since]);
  return parseInt(rows[0].n, 10);
}

export async function listGameWinsForUser(userId: number, limit = 10): Promise<{ finished_at: string; time_ms: number; reward: number }[]> {
  const { rows } = await pool.query(
    `SELECT finished_at, time_ms, reward FROM game_runs WHERE user_id = $1 AND won = 1 ORDER BY finished_at DESC LIMIT $2`,
    [userId, limit]
  );
  return rows;
}

export async function setEmailAlerts(userId: number, on: boolean): Promise<void> {
  await pool.query(`UPDATE users SET email_alerts = $1 WHERE id = $2`, [on, userId]);
}

export async function getBestGameTime(userId: number): Promise<number | null> {
  const { rows } = await pool.query(`SELECT MIN(time_ms) AS t FROM game_runs WHERE user_id = $1 AND won = 1`, [userId]);
  return rows[0].t ? Number(rows[0].t) : null;
}

export async function gameLeaderboard(since: number, limit = 5): Promise<{ name: string; best: number; userId: number }[]> {
  const { rows } = await pool.query(
    `SELECT u.id, u.username, u.email, MIN(g.time_ms) AS best
     FROM game_runs g JOIN users u ON u.id = g.user_id
     WHERE g.won = 1 AND g.finished_at > $1
     GROUP BY u.id, u.username, u.email ORDER BY best ASC LIMIT $2`,
    [since, limit]
  );
  return rows.map((r: any) => ({ userId: r.id, best: Number(r.best), name: r.username || String(r.email).split('@')[0] }));
}

// ── Bot requests (community devs asking to add their bot) ───────

export async function createBotRequest({
  userId, name, owner, repo, branch, tagline, documentationLink, sessionHelperUrl, costCoins, imageUrl,
}: {
  userId: number; name: string; owner: string; repo: string; branch?: string;
  tagline?: string | null; documentationLink?: string | null; sessionHelperUrl?: string | null; costCoins: number;
  imageUrl?: string | null;
}): Promise<BotRequest> {
  const now = Date.now();
  const { rows } = await pool.query(
    `INSERT INTO bot_requests
      (user_id, name, owner, repo, branch, tagline, documentation_link, session_helper_url, cost_coins, image_url, status, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $11, 'pending', $10, $10) RETURNING id`,
    [userId, name, owner, repo, branch || 'main', tagline || null, documentationLink || null, sessionHelperUrl || null, costCoins, now, imageUrl || null]
  );
  const request = await getBotRequestById(rows[0].id);
  return request as BotRequest;
}

export async function getBotRequestById(id: number | string): Promise<BotRequest | null> {
  const { rows } = await pool.query(`SELECT * FROM bot_requests WHERE id = $1`, [id]);
  return rows[0] || null;
}

// Stores an uploaded logo for a request and points the request's
// image_url at the public /bot-image/:id route (the ?v= busts caches).
export async function setBotRequestImage(requestId: number, imageData: Buffer, mimeType: string): Promise<string> {
  const now = Date.now();
  await pool.query(
    `INSERT INTO bot_images (request_id, image_data, mime_type, updated_at) VALUES ($1, $2, $3, $4)
     ON CONFLICT (request_id) DO UPDATE SET image_data = EXCLUDED.image_data, mime_type = EXCLUDED.mime_type, updated_at = EXCLUDED.updated_at`,
    [requestId, imageData, mimeType, now]
  );
  const url = `/bot-image/${requestId}?v=${now}`;
  await pool.query(`UPDATE bot_requests SET image_url = $1 WHERE id = $2`, [url, requestId]);
  return url;
}

export async function getBotRequestImage(requestId: number): Promise<{ imageData: Buffer; mimeType: string } | null> {
  const { rows } = await pool.query(`SELECT image_data, mime_type FROM bot_images WHERE request_id = $1`, [requestId]);
  return rows[0] ? { imageData: rows[0].image_data, mimeType: rows[0].mime_type } : null;
}

export async function findActiveBotRequestByRepo(owner: string, repo: string): Promise<BotRequest | null> {
  const { rows } = await pool.query(
    `SELECT * FROM bot_requests WHERE LOWER(owner) = LOWER($1) AND LOWER(repo) = LOWER($2) AND status IN ('pending', 'approved')`,
    [owner, repo]
  );
  return rows[0] || null;
}

export async function listBotRequestsForUser(userId: number): Promise<BotRequest[]> {
  const { rows } = await pool.query(
    `SELECT * FROM bot_requests WHERE user_id = $1 ORDER BY created_at DESC`,
    [userId]
  );
  return rows;
}

export async function countBotRequests({ status = '' }: { status?: string } = {}): Promise<number> {
  const { rows } = await pool.query(
    `SELECT COUNT(*) AS n FROM bot_requests WHERE ($1 = '' OR status = $1)`,
    [status]
  );
  return parseInt(rows[0].n, 10);
}

export async function listBotRequests({
  status = '', limit = 25, offset = 0,
}: { status?: string; limit?: number; offset?: number } = {}): Promise<BotRequestWithUser[]> {
  const { rows } = await pool.query(
    `SELECT br.*, u.email AS user_email, u.username AS user_username
     FROM bot_requests br JOIN users u ON u.id = br.user_id
     WHERE ($1 = '' OR br.status = $1)
     ORDER BY br.created_at DESC
     LIMIT $2 OFFSET $3`,
    [status, limit, offset]
  );
  return rows;
}

export async function updateBotRequestStatus(
  id: number,
  { status, reviewNote, slug }: { status: string; reviewNote?: string | null; slug?: string | null }
): Promise<BotRequest | null> {
  await pool.query(
    `UPDATE bot_requests SET status = $1, review_note = $2, slug = COALESCE($3, slug), updated_at = $4 WHERE id = $5`,
    [status, reviewNote || null, slug || null, Date.now(), id]
  );
  return getBotRequestById(id);
}

// If this request was approved, a `bots` row may point back at it
// (bots.request_id) — delete that first so removing the request here
// doesn't hit a foreign-key error, and so this stays the mirror image
// of deleteBot below (delete either side, both get cleaned up).
export async function deleteBotRequest(id: number): Promise<void> {
  await pool.query(`DELETE FROM bots WHERE request_id = $1`, [id]);
  await pool.query(`DELETE FROM bot_requests WHERE id = $1`, [id]);
}

// ── Community bots (approved requests, merged into the deploy catalog) ──

export async function createBot({
  slug, name, tagline, owner, repo, branch, initial, accent, cssClass, costCoins, sessionHelperUrl, devUserId, requestId, imageUrl,
}: {
  slug: string; name: string; tagline?: string | null; owner: string; repo: string; branch?: string;
  initial: string; accent: string; cssClass: string; costCoins: number; sessionHelperUrl?: string | null;
  devUserId: number; requestId: number; imageUrl?: string | null;
}): Promise<any> {
  const { rows } = await pool.query(
    `INSERT INTO bots (slug, name, tagline, owner, repo, branch, initial, accent, css_class, cost_coins, session_helper_url, dev_user_id, request_id, created_at, image_url)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15) RETURNING *`,
    [slug, name, tagline || null, owner, repo, branch || 'main', initial, accent, cssClass, costCoins, sessionHelperUrl || null, devUserId, requestId, Date.now(), imageUrl || null]
  );
  return rows[0];
}

function botRowSelect(): string {
  return `SELECT id, slug, name, tagline, owner, repo, branch, initial, accent,
           css_class AS "cssClass", cost_coins AS "costCoins", session_helper_url AS "sessionHelperUrl",
           image_url AS "imageUrl", banned::boolean AS "banned", available::boolean AS "available",
           custom::boolean AS "custom", created_at AS "createdAt"
    FROM bots`;
}

export async function setBotImageUrl(id: number, imageUrl: string): Promise<void> {
  await pool.query(`UPDATE bots SET image_url = $1 WHERE id = $2`, [imageUrl, id]);
}

// Public catalog: curated bots only (custom-URL bots are not listed).
export async function listCommunityBots(): Promise<Bot[]> {
  const { rows } = await pool.query(`${botRowSelect()} WHERE custom = FALSE ORDER BY created_at DESC`);
  return rows;
}

// Everything, including bots deployed from a pasted GitHub URL — for admin
// screens and for resolving a deployment's bot name.
export async function listAllBots(): Promise<Bot[]> {
  const { rows } = await pool.query(`${botRowSelect()} ORDER BY created_at DESC`);
  return rows;
}

export async function findBotByRepo(owner: string, repo: string): Promise<Bot | null> {
  const { rows } = await pool.query(
    `${botRowSelect()} WHERE LOWER(owner) = LOWER($1) AND LOWER(repo) = LOWER($2) ORDER BY custom ASC, id ASC LIMIT 1`,
    [owner, repo]
  );
  return rows[0] || null;
}

export async function createCustomBot({
  slug, name, tagline, owner, repo, branch, initial, costCoins, imageUrl, userId,
}: {
  slug: string; name: string; tagline?: string | null; owner: string; repo: string; branch: string;
  initial: string; costCoins: number; imageUrl?: string | null; userId: number;
}): Promise<Bot> {
  const { rows } = await pool.query(
    `INSERT INTO bots (slug, name, tagline, owner, repo, branch, initial, accent, css_class, cost_coins, created_at, image_url, custom, custom_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'blue', 'b1', $8, $9, $10, TRUE, $11) RETURNING id`,
    [slug, name, tagline || null, owner, repo, branch, initial, costCoins, Date.now(), imageUrl || null, userId]
  );
  return (await getBotById(rows[0].id)) as Bot;
}

export async function getCommunityBotBySlug(slug: string): Promise<Bot | null> {
  const { rows } = await pool.query(`${botRowSelect()} WHERE slug = $1`, [slug]);
  return rows[0] || null;
}

export async function getBotById(id: number | string): Promise<Bot | null> {
  const { rows } = await pool.query(`${botRowSelect()} WHERE id = $1`, [id]);
  return rows[0] || null;
}

// Deletes the catalog row. If this bot came from an approved request
// (bots.request_id), that request is flipped to 'rejected' with an
// explanatory note in the same breath — otherwise the repo would stay
// permanently blocked from being requested again (findActiveBotRequestByRepo
// and the catalog-membership check in routes/botRequests.ts both treat
// an 'approved' request as still active, even after the bot itself is
// gone). The `AND status = 'approved'` guard just avoids clobbering a
// request some other admin action has already moved on since.
export async function deleteBot(id: number): Promise<void> {
  const { rows } = await pool.query(`SELECT request_id FROM bots WHERE id = $1`, [id]);
  const requestId = rows[0]?.request_id;
  await pool.query(`DELETE FROM bots WHERE id = $1`, [id]);
  if (requestId) {
    await pool.query(
      `UPDATE bot_requests SET status = 'rejected', review_note = $1, updated_at = $2 WHERE id = $3 AND status = 'approved'`,
      ['Removed from the catalog by an admin — this repository can be submitted again.', Date.now(), requestId]
    );
  }
}

export async function setBotBanned(id: number, banned: boolean): Promise<boolean> {
  const { rows } = await pool.query(
    `UPDATE bots SET banned = $1 WHERE id = $2 RETURNING id`,
    [banned ? 1 : 0, id]
  );
  return rows.length > 0;
}

export async function setBotAvailability(id: number, available: boolean): Promise<boolean> {
  const { rows } = await pool.query(
    `UPDATE bots SET available = $1 WHERE id = $2 RETURNING id`,
    [available ? 1 : 0, id]
  );
  return rows.length > 0;
}

// ── Live-editable settings (admin) ──────────────────────

export async function getAllSettings(): Promise<Record<string, string>> {
  const { rows } = await pool.query(`SELECT key, value FROM settings`);
  const out: Record<string, string> = {};
  for (const row of rows) out[row.key] = row.value;
  return out;
}

export async function setSettings(pairs: Record<string, unknown>): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const [key, value] of Object.entries(pairs)) {
      await client.query(
        `INSERT INTO settings (key, value) VALUES ($1, $2)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
        [key, String(value)]
      );
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

// ── Notification feed helpers (read-only) ────────────────
// No new table, no new column — these just SELECT from the same
// payments / deployments / support_messages tables everything above
// already uses, so services/notifications.ts can build the bell
// dropdown out of things that actually happened without logging a
// separate event anywhere.

export async function listRecentCompletedPaymentsForUser(userId: number, sinceMs: number, limit = 10): Promise<Payment[]> {
  const { rows } = await pool.query(
    `SELECT * FROM payments WHERE user_id = $1 AND status = 'completed' AND updated_at >= $2
     ORDER BY updated_at DESC LIMIT $3`,
    [userId, sinceMs, limit]
  );
  return rows;
}

// "Paused —" is the exact prefix services/billing.ts already writes to
// failure_message when a renewal charge fails for lack of coins (see
// chargeOrStop) — matching on it is how we tell "you stopped this
// yourself" apart from "you ran out of coins" without adding a column.
export async function listRecentAutoPausedDeploymentsForUser(userId: number, sinceMs: number, limit = 10): Promise<Deployment[]> {
  const { rows } = await pool.query(
    `SELECT * FROM deployments
     WHERE user_id = $1 AND status = 'stopped' AND updated_at >= $2 AND failure_message LIKE 'Paused —%'
     ORDER BY updated_at DESC LIMIT $3`,
    [userId, sinceMs, limit]
  );
  return rows;
}

export interface AdminReplyRow extends SupportMessage {
  ticket_subject: string;
}

export async function listRecentAdminRepliesForUser(userId: number, sinceMs: number, limit = 10): Promise<AdminReplyRow[]> {
  const { rows } = await pool.query(
    `SELECT m.*, t.subject AS ticket_subject
     FROM support_messages m
     JOIN support_tickets t ON t.id = m.ticket_id
     WHERE t.user_id = $1 AND m.is_admin = 1 AND m.created_at >= $2
     ORDER BY m.created_at DESC LIMIT $3`,
    [userId, sinceMs, limit]
  );
  return rows;
}


// ── Community: tagging ──────────────────────────────────────

/** Usernames starting with `prefix`, for the @ suggestions in the chat box. */
export async function searchUsernames(prefix: string, limit = 8): Promise<string[]> {
  const clean = String(prefix || '').toLowerCase().replace(/[^a-z0-9_]/g, '').slice(0, 20);
  const { rows } = await pool.query(
    `SELECT username FROM users WHERE username IS NOT NULL AND username LIKE $1 ORDER BY username LIMIT $2`,
    [`${clean}%`, limit]
  );
  return rows.map((r) => r.username as string);
}

export interface CommunityMention {
  id: number;
  body: string;
  created_at: string;
  from_name: string;
  is_reply: number; // 1 = a reply to one of your messages, 0 = an @mention
  media_type: string | null;
}

/** Recent messages that reply to you or @mention you (for the notification bell). */
export async function listRecentCommunityMentionsFor(
  userId: number,
  username: string | null,
  since: number
): Promise<CommunityMention[]> {
  const { rows } = await pool.query(
    `SELECT m.id, m.body, m.created_at, m.media_type,
            COALESCE(u.username, split_part(u.email, '@', 1)) AS from_name,
            (r.user_id = $1)::int AS is_reply
     FROM community_messages m
     JOIN users u ON u.id = m.user_id
     LEFT JOIN community_messages r ON r.id = m.reply_to_id
     WHERE m.deleted_at IS NULL AND m.created_at > $2 AND m.user_id <> $1
       AND (r.user_id = $1 OR ($3::text IS NOT NULL AND LOWER(m.body) LIKE $3::text))
     ORDER BY m.id DESC LIMIT 20`,
    [userId, since, username ? `%@${username.toLowerCase()}%` : null]
  );
  if (!username) return rows;
  const re = new RegExp(`(^|[^a-z0-9_])@${username.toLowerCase()}(?![a-z0-9_])`);
  // LIKE is only a pre-filter ("@bobby" also matches "@bob"): keep real mentions and replies
  return rows.filter((r) => r.is_reply || re.test(String(r.body).toLowerCase()));
}


/** Facts the admin page shows so a wiped database is obvious, not a mystery. */
export async function databaseInfo(): Promise<{ engine: string; path: string; persistent: boolean; loadedBytes: number; users: number; bots: number; payments: number }> {
  const count = async (t: string) => Number((await pool.query(`SELECT COUNT(*) AS n FROM ${t}`)).rows[0].n);
  return {
    engine,
    path: isPostgres ? describeTarget(config.database.url) : config.database.path,
    persistent: config.database.persistent,
    loadedBytes: await pool.loadedBytes(),
    users: await count('users'),
    bots: await count('bots'),
    payments: await count('payments'),
  };
}
