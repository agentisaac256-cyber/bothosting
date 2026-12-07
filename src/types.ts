// Central type definitions shared across the app. Nothing in here has
// any runtime behavior — it's the shape of every row this app reads
// from Postgres, plus the small amount of module augmentation Express
// needs to know about `req.user` and our custom session fields.
//
// A note on numeric fields: node-postgres returns INTEGER columns as
// JS `number`, but BIGINT columns come back as `string` (to avoid
// silent precision loss on very large values) — the original JS code
// already leaned on this (wrapping timestamps in `Number(...)` before
// doing math on them), so the types below follow the same split:
// timestamps and other BIGINT columns are `string`, everything else
// that's a Postgres INTEGER is `number`.

export interface User {
  id: number;
  email: string;
  password_hash: string;
  verified: number; // 0 | 1 — email confirmed (NOT the public blue check)
  badge_verified: number; // 0 | 1 — admin-granted blue check shown in community chat
  otp_code: string | null;
  otp_expires_at: string | null;
  otp_last_sent_at: string | null;
  plan: string; // 'none' | 'premium'
  created_at: string;
  coins: number;
  coins_expire_at: string | null;
  email_alerts: boolean; // false = skip non-essential emails (site/bot alerts); account emails still send
  premium_until: string | null; // set when a coin package is bought: free bot renewals until then
  hosting_coins: number; // "Pro coins" — only spendable on Web hosting, never expire
  is_admin: number; // 0 | 1
  is_banned: number; // 0 | 1
  referral_code: string;
  referred_by: number | null;
  referral_rewarded_at: string | null;
  referral_coins_earned: number;
  last_claim_at: string | null;
  username: string;
  avatar_updated_at: string | null;
}

export interface UserWithCounts extends User {
  referral_count: string;
  deploy_count: string;
  active_deploy_count: string;
}

export type DeploymentStatus = 'pending' | 'succeeded' | 'failed' | 'stopped';

export interface Deployment {
  id: number;
  user_id: number;
  bot_slug: string;
  app_name: string;
  heroku_app_setup_id: string | null;
  status: DeploymentStatus;
  heroku_app_url: string | null;
  failure_message: string | null;
  created_at: string;
  updated_at: string;
  coins_charged: number;
  last_charged_at: string | null;
  heroku_account_id: number | null;
}

export type SiteStatus = 'pending' | 'succeeded' | 'failed' | 'stopped';

// A website hosted from the user's own public GitHub repo (Web hosting).
export interface Site {
  id: number;
  user_id: number;
  github_owner: string;
  github_repo: string;
  branch: string;
  app_name: string;
  plan: string; // 'starter' | 'pro'
  coins_charged: number; // total JC-equivalent paid for the current term
  hosting_coins_charged: number; // how much of that came from Pro coins (the rest was JC)
  heroku_app_setup_id: string | null;
  heroku_account_id: number | null;
  heroku_app_url: string | null;
  live_at: string | null;
  expiry_warned_at: string | null;
  status: SiteStatus;
  failure_message: string | null;
  paid_until: string | null;
  created_at: string;
  updated_at: string;
}

export interface DeploymentWithUser extends Deployment {
  user_email: string;
  user_username: string;
  user_avatar_updated_at: string | null;
}

export interface HerokuAccount {
  id: number;
  label: string;
  api_key: string;
  max_apps: number;
  is_active: number; // 0 | 1
  created_at: string;
}

export interface HerokuAccountWithUsage extends HerokuAccount {
  used_count: string;
}

export interface HerokuPoolStats {
  accounts: HerokuAccountWithUsage[];
  activeAccountCount: number;
  totalCapacity: number;
  totalUsed: number;
  availableCapacity: number;
}

export type PaymentStatus = 'pending' | 'completed' | 'failed';

export interface Payment {
  amount_kes: number | null; // set for Paystack (Kenya) payments — what was actually charged
  paystack_ref: string | null; // Paystack's own transaction reference
  id: number;
  user_id: number;
  reference: string;
  marz_uuid: string | null;
  coins: number;
  amount_ugx: number;
  country?: string | null;
  currency?: string | null;
  amount_local?: number | null;
  phone_number: string | null;
  status: PaymentStatus;
  provider: string | null;
  provider_txn_id: string | null;
  failure_message: string | null;
  created_at: string;
  updated_at: string;
}

export interface PaymentWithUser extends Payment {
  user_email: string;
}

export type TicketStatus = 'open' | 'closed';

export interface SupportTicket {
  id: number;
  user_id: number;
  subject: string;
  status: TicketStatus;
  created_at: string;
  updated_at: string;
}

export interface SupportTicketWithUser extends SupportTicket {
  user_email: string;
}

export interface SupportMessage {
  id: number;
  ticket_id: number;
  is_admin: number; // 0 | 1
  author_email: string | null;
  body: string;
  created_at: string;
}

export type BotRequestStatus = 'pending' | 'approved' | 'rejected';

export interface BotRequest {
  id: number;
  user_id: number;
  name: string;
  owner: string;
  repo: string;
  branch: string;
  tagline: string | null;
  documentation_link: string | null;
  session_helper_url: string | null;
  cost_coins: number;
  status: BotRequestStatus;
  review_note: string | null;
  slug: string | null;
  image_url: string | null;
  created_at: string;
  updated_at: string;
}

export interface BotRequestWithUser extends BotRequest {
  user_email: string;
  user_username: string;
}

// Community bot — the shape botRowSelect() aliases straight to
// camelCase so views/services never translate it.
export interface Bot {
  id: number;
  slug: string;
  name: string;
  tagline: string | null;
  owner: string;
  repo: string;
  branch: string;
  initial: string;
  accent: string;
  cssClass: string;
  costCoins: number;
  sessionHelperUrl: string | null;
  imageUrl: string | null;
  banned: boolean;
  available: boolean;
  custom?: boolean; // deployed from a pasted GitHub URL, not in the public catalog
  createdAt: string;
}

export interface BotWithActiveCount extends Bot {
  activeCount: number;
  repoUrl?: string;
  pairUrl?: string;
}

export interface DeploymentStats {
  total: number;
  active: number;
  inactive: number;
  pending: number;
}

export interface SiteStats {
  users: number;
  activeDeployments: number;
  totalDeployments: number;
  coinsInCirculation: number;
}

export interface DeploymentStatusCounts {
  pending: number;
  succeeded: number;
  failed: number;
  stopped: number;
}

export interface UserStatusCounts {
  total: number;
  admins: number;
  premium: number;
  banned: number;
}

export interface Level {
  name: string;
  score: number;
  next: { name: string; pointsNeeded: number } | null;
}

// Devs / Team page entries (config/devs.json seed, editable from
// Admin -> Devs; see services/devs.ts).
export interface DevEntry {
  name: string;
  role: string;
  bio: string;
  avatarUrl: string;
  badge: string;
  github: string;
  whatsapp: string;
  youtube: string;
  whatsappChannel: string;
  telegram: string;
}

// Coin-economy numbers, live-overridable from Admin -> Settings.
// See services/settings.ts for the config.coins.* defaults these
// mirror.
export interface CoinSettings {
  starterCoins: number;
  starterCoinsExpiryDays: number;
  referralBonusCoins: number;
  deployCostCoins: number;
  renewalCostCoins: number;
  renewalPeriodHours: number;
  smallPackageExpiryDays: number;
  largePackageExpiryDays: number;
  maxBotsPerUser: number;
  dailyClaimCoins: number;
  dailyClaimPeriodHours: number;
  premiumRenewalCostCoins: number;
  premiumBonusSlots: number;
  premiumFreeBots: number;
}

// ── Notifications ────────────────────────────────────────
// In-app notification center: bell icon in the sidebar, polled from
// GET /api/notifications. Deliberately NOT a database table — per
// request, this round doesn't add any schema. Instead each item is
// computed on read from tables that already exist (payments,
// deployments, support_messages, users.coins) plus a small in-memory
// log for the one event type with no existing trail (an admin manually
// adjusting someone's coins — see services/notifications.ts). Because
// there's no DB row, `id` is a stable *synthetic* string (e.g.
// `payment-123`, `pause-456`) built from the source row's own id, and
// read/unread state is tracked client-side in localStorage rather than
// on the server.

export type NotificationType =
  | 'coins_awarded'
  | 'coins_removed'
  | 'payment_completed'
  | 'low_balance'
  | 'bot_paused'
  | 'renewal_upcoming'
  | 'support_reply'
  | 'site_live'
  | 'site_failed'
  | 'site_ending'
  | 'site_paused'
  | 'community_mention';

export interface Notification {
  id: string;
  type: NotificationType;
  title: string;
  message: string;
  created_at: string;
}

// A minimal MarzPay coin package, as declared in config.coinPackages.
export interface CoinPackage {
  coins: number;
  usd: number;
  amountUgx: number;
  label: string;
  popular?: boolean;
  note?: string;
}

// ── Express / session augmentation ───────────────────────
// Everything below is type-only — it teaches TypeScript about fields
// this app adds to Express's Request/session, it doesn't change
// runtime behavior at all.

declare module 'express-session' {
  interface SessionData {
    userId?: number;
    pendingEmail?: string;
    githubToken?: string;
    githubLogin?: string;
    flash?: { type: 'success' | 'error'; message: string };
  }
}

declare global {
  namespace Express {
    interface Request {
      /** Set by middleware/auth.ts's requireAuth once a session is confirmed valid. */
      user?: User;
    }
  }
}

// Referenced so this file is treated as a module (required for the
// `declare global` augmentation above to attach to the real Express
// namespace instead of creating an isolated one).
export {};
