// Central config.
//
// Secrets (API keys, passwords, OAuth secrets, DB passwords, etc.) must
// NOT be committed here — GitHub secret scanning will block the push.
// Leave the DEFAULTS entries for secrets blank (''). Set the real values
// as Environment Variables in Railway / Render / your host, or in a local
// .env file (which is gitignored).
//
// The pick() helper already prefers process.env, then DEFAULTS, then a
// hard fallback. Non-secret defaults (coin amounts, branding, ports,
// public URLs) stay in this file so the app runs with sensible defaults
// out of the box.
//
// Note on naming: HEROKU_API_KEY is the real Heroku Platform API key used
// under the hood. The product UI never says "Heroku"; it stays branded
// jex-platform / Jexploit.

import type { CoinPackage } from './types';

const env = process.env;

// ── Primary values (edit these directly) ─────────────────
const DEFAULTS: Record<string, string | number | boolean> = {
  PORT: 3000,
  BASE_URL: 'https://hostnest.kevintech.space',
  SESSION_SECRET: '',

  SITE_NAME: 'Jexploit platform',
  TEAM_NAME: 'Kevin Tech',

  HEROKU_API_KEY: '',

  SMTP_HOST: 'smtp.gmail.com',
  SMTP_PORT: 587,
  SMTP_SECURE: false,
  SMTP_USER: 'mxdevzw@gmail.com',
  SMTP_PASS: '',
  SMTP_FROM: '"Jexploit platform" <mxdevzw@gmail.com>',

  // Brevo transactional email HTTP API — primary mail path. Unlike SMTP,
  // this goes out over plain HTTPS (port 443), which free-tier hosts
  // like Render allow (they block outbound SMTP ports 25/465/587).
  // Get a key from Brevo → Settings → SMTP & API → API Keys.
  // Leave blank to fall back to SMTP above (only works on hosts that
  // don't block SMTP ports), then to console-logging in dev.
  BREVO_API_KEY: '',
  BREVO_SENDER_EMAIL: 'devkelvin903@gmail.com',
  BREVO_SENDER_NAME: 'Jexploit platform',

  ADMIN_EMAIL: 'devkelvin903@gmail.com',
  ADMIN_PASSWORD: '',

  GOOGLE_CLIENT_ID: '',
  GOOGLE_CLIENT_SECRET: '',

  GITHUB_CLIENT_ID: 'Ov23liO5JIX05eQTqjXb',
  GITHUB_CLIENT_SECRET: '',

  // ── Coin economy (JC = Jexploit Coins) ──────────────────
  STARTER_COINS: 4,
  STARTER_COINS_EXPIRY_DAYS: 30,     // the free signup grant expires after this many days if unused
  REFERRAL_BONUS_COINS: 2,           // paid to BOTH the referrer and the new user
  DEPLOY_COST_COINS: 2,             // flat cost to deploy any bot (also mirrored per-bot in the bots table)
  RENEWAL_COST_COINS: 2,            // charged every RENEWAL_PERIOD_HOURS to keep a deployed bot running
  RENEWAL_PERIOD_HOURS: 24,
  SMALL_PACKAGE_EXPIRY_DAYS: 30,     // 100 / 200 / 500 JC purchases
  LARGE_PACKAGE_EXPIRY_DAYS: 60,     // 700 / 900 JC purchases
  MAX_BOTS_PER_USER: 50,
  DAILY_CLAIM_COINS: 2,              // free coins from the dashboard "Daily coins" button
  DAILY_CLAIM_PERIOD_HOURS: 24,
  PREMIUM_RENEWAL_COST_COINS: 1,     // discounted renewal rate for plan = 'premium'
  PREMIUM_BONUS_SLOTS: 10,           // extra bot slots on top of MAX_BOTS_PER_USER for premium

  PAYMENT_METHOD_LABEL: 'MiniPay',
  PAYMENT_NUMBER: '+256742932677',
  MINIPAY_PLAY_STORE_URL: 'https://play.google.com/store/apps/details?id=com.opera.minipay',

  SUPPORT_EMAIL: 'techkevin93@gmail.com',
  WHATSAPP_SUPPORT_URL: 'https://whatsapp.com/channel/0029VbDgozMG3R3qDeaUv91B',
  TUTORIAL_URL: 'https://youtube.com/@kelvindev-f1x?si=twHVU-yKVa0eXtm3',

  // ── MarzPay (https://wallet.wearemarz.com) — mobile money top-ups.
  // Get API key + secret from your MarzPay dashboard → API Keys.
  // Leave blank to fall back to the manual flow above.
  MARZPAY_API_KEY: '',
  MARZPAY_API_SECRET: '',
  MARZPAY_WEBHOOK_SECRET: '', // optional — only if you enable webhook signing
  MARZPAY_COUNTRY: 'UG',
  // Buyers see MiniPay (manual, admin-reviewed) instead while this is true.
  // Flip to false to bring the live mobile-money prompt flow back.
  MARZPAY_UNDER_MAINTENANCE: true,

  // Fallback pairing site for bots that don't set their own
  // session-helper-url in jexhost.json.
  SESSION_HELPER_URL: 'https://jexploit-pair.kevintech.space',

  // AI platform assistant — proxies to https://api.malvin.gleeze.com/api/ai/gemini.
  // Left blank on purpose; add the real key here directly (same pattern as
  // every other credential in this file).
  ASSISTANT_API_KEY: '',

  // DATABASE_URL is deliberately NOT hardcoded any more: set it as a Railway
  // variable (${{Postgres.DATABASE_URL}}). It is read from the environment
  // first, below, so a stale value here can never override it.

  // Old Neon projects — only used as pick-lists by Admin > Import Data (the
  // page shows host/db only, never the password). Blank these once you've
  // imported and no longer need Neon. You can also paste any URL on the page.
  OLD_DATABASE_URL: '',
  OLD_DATABASE_URL_2: '',
};

// value = DEFAULTS entry if set, else process.env, else hardFallback
function pick(key: string, hardFallback = ''): string {
  const def = DEFAULTS[key];
  if (def !== undefined && def !== '') return String(def);
  const fromEnv = env[key];
  if (fromEnv !== undefined && fromEnv !== '') return fromEnv;
  return hardFallback;
}

function bool(value: unknown): boolean {
  if (typeof value === 'boolean') return value;
  return value === 'true' || value === '1';
}

function num(value: unknown, fallback: number): number {
  if (value === '' || value === undefined || value === null) return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

const config = {
  server: {
    // The host (Railway/Render/Heroku) injects PORT; it must win over the hardcoded 3000
    port: num(env.PORT || pick('PORT'), 3000),
    baseUrl: pick('BASE_URL', 'http://localhost:3000'),
    nodeEnv: env.NODE_ENV || 'development', // deployment-context only — stays env-driven
    sessionSecret: pick('SESSION_SECRET', 'dev-secret-change-me'),
  },

  branding: {
    siteName: pick('SITE_NAME', 'Bot Deploy'),
    teamName: pick('TEAM_NAME') || pick('SITE_NAME', 'Bot Deploy'),
  },

  heroku: {
    apiKey: pick('HEROKU_API_KEY'),
  },

  smtp: {
    host: pick('SMTP_HOST'),
    port: num(pick('SMTP_PORT'), 587),
    secure: bool(pick('SMTP_SECURE')),
    user: pick('SMTP_USER'),
    pass: pick('SMTP_PASS'),
    from: pick('SMTP_FROM'),
  },

  brevo: {
    apiKey: pick('BREVO_API_KEY'),
    senderEmail: pick('BREVO_SENDER_EMAIL'),
    senderName: pick('BREVO_SENDER_NAME', 'Jexploit platform'),
  },

  admin: {
    email: pick('ADMIN_EMAIL'),
    password: pick('ADMIN_PASSWORD'),
  },

  google: {
    clientId: pick('GOOGLE_CLIENT_ID'),
    clientSecret: pick('GOOGLE_CLIENT_SECRET'),
  },

  coins: {
    starterCoins: num(pick('STARTER_COINS'), 4),
    starterCoinsExpiryDays: num(pick('STARTER_COINS_EXPIRY_DAYS'), 30),
    referralBonusCoins: num(pick('REFERRAL_BONUS_COINS'), 2),
    deployCostCoins: num(pick('DEPLOY_COST_COINS'), 2),
    renewalCostCoins: num(pick('RENEWAL_COST_COINS'), 2),
    renewalPeriodHours: num(pick('RENEWAL_PERIOD_HOURS'), 24),
    smallPackageExpiryDays: num(pick('SMALL_PACKAGE_EXPIRY_DAYS'), 30),
    largePackageExpiryDays: num(pick('LARGE_PACKAGE_EXPIRY_DAYS'), 30),
    maxBotsPerUser: num(pick('MAX_BOTS_PER_USER'), 50),
    // Matches renewalCostCoins on purpose: claiming once every period
    // exactly pays for one running bot, so a daily claimer's bot never
    // stops for lack of coins.
    dailyClaimCoins: num(pick('DAILY_CLAIM_COINS'), 2),
    dailyClaimPeriodHours: num(pick('DAILY_CLAIM_PERIOD_HOURS'), 24),
    premiumRenewalCostCoins: num(pick('PREMIUM_RENEWAL_COST_COINS'), 1),
    premiumBonusSlots: num(pick('PREMIUM_BONUS_SLOTS'), 10),
    // Buying any coin package gives a "Package month": for packagePremiumDays
    // the buyer's first premiumFreeBots bots renew with NO coin deduction.
    premiumFreeBots: num(pick('PREMIUM_FREE_BOTS'), 3),
    packagePremiumDays: num(pick('PACKAGE_PREMIUM_DAYS'), 30),
  },

  // Web hosting (sites deployed from a user's own public GitHub repo).
  //  - Starter: the first month is free, once per GitHub account (and per
  //    platform account). It does NOT renew — when it ends the site is
  //    paused until the owner upgrades to Pro.
  //  - Pro: proCoins JC per period (50 JC ≈ $5 / month); 2 months can be
  //    prepaid for 2x (100 JC ≈ $10). Renews monthly from the JC balance.
  sites: {
    freeDays: num(pick('SITE_FREE_DAYS'), 30),
    periodDays: num(pick('SITE_PERIOD_DAYS'), 30),
    proCoins: num(pick('SITE_PRO_COINS'), 50),
    proUsd: num(pick('SITE_PRO_USD'), 5),
    maxPerUser: num(pick('SITE_MAX_PER_USER'), 3),
    usdToUgx: num(pick('SITE_USD_TO_UGX'), 3865),
  },

  // Paystack — M-Pesa and cards for Kenya. Same two Paystack endpoints the
  // Nexus checkout uses: POST /transaction/initialize and GET /transaction/verify/:ref.
  // Keys are set below, in this file.
  paystack: {
    // Kept in this file on purpose (no Render settings needed). An environment
    // variable with the same name, if you ever set one, still wins.
    secretKey: pick('PAYSTACK_SECRET_KEY'),
    publicKey: pick('PAYSTACK_PUBLIC_KEY'),
    currency: 'KES',
    usdToKes: num(pick('PAYSTACK_USD_TO_KES'), 129),
  },

  // Car game ("Play & Earn"): a win pays winCoins JC, at most dailyWinCap
  // paid wins per rolling 24h. The race can't honestly be finished faster
  // than minSeconds, so anything quicker is rejected server-side.
  game: {
    winCoins: num(pick('GAME_WIN_COINS'), 5),
    dailyWinCap: num(pick('GAME_DAILY_WIN_CAP'), 4),
    minSeconds: num(pick('GAME_MIN_SECONDS'), 40),
    startCooldownSec: num(pick('GAME_START_COOLDOWN_SEC'), 15),
    goalMeters: 2000,
  },

  payments: {
    methodLabel: pick('PAYMENT_METHOD_LABEL', 'Mobile Money'),
    number: pick('PAYMENT_NUMBER'),
    supportEmail: pick('SUPPORT_EMAIL', 'support@example.com'),
    whatsappSupportUrl: pick('WHATSAPP_SUPPORT_URL'),
    minipay: {
      label: pick('PAYMENT_METHOD_LABEL', 'MiniPay'),
      number: pick('PAYMENT_NUMBER'),
      playStoreUrl: pick('MINIPAY_PLAY_STORE_URL'),
      // Same number as `number` above, in wa.me's digits-only format
      // (no "+", no spaces) — used to build the "send us your payment
      // proof" WhatsApp link on the payment status page.
      whatsappNumber: pick('PAYMENT_NUMBER').replace(/[^\d]/g, ''),
    },
  },

  // MarzPay automatic coin top-ups. Falls back to the manual flow above
  // when not configured, and is hidden behind an "Under Maintenance"
  // panel whenever underMaintenance is true (see MARZPAY_UNDER_MAINTENANCE).
  marzpay: {
    apiKey: pick('MARZPAY_API_KEY'),
    apiSecret: pick('MARZPAY_API_SECRET'),
    webhookSecret: pick('MARZPAY_WEBHOOK_SECRET'),
    country: pick('MARZPAY_COUNTRY', 'UG'),
    underMaintenance: bool(pick('MARZPAY_UNDER_MAINTENANCE')),
  },

  // Coin packages — USD is the price shown to buyers (matches the
  // deploy-platform.cypherx.store reference), UGX is what MarzPay/MiniPay
  // actually move, since that's what Uganda mobile money transacts in.
  // amountUgx is converted from usd at ~3865 UGX/$1 (Sep 2026 mid-market
  // rate — re-check periodically, this drifts) — keep the two in sync if
  // usd ever changes.
  coinPackages: [
    { coins: 100, usd: 1, amountUgx: 3900, label: '100 JC' },
    { coins: 220, usd: 2, amountUgx: 7700, label: '220 JC', note: '+10% bonus' },
    { coins: 600, usd: 5, amountUgx: 19300, label: '600 JC', note: '+20% bonus', popular: true },
    { coins: 1300, usd: 10, amountUgx: 38700, label: '1300 JC', note: '+30% bonus' },
    { coins: 3000, usd: 20, amountUgx: 77300, label: '3000 JC', note: '+50% bonus' },
  ] as CoinPackage[],

  tutorialUrl: pick('TUTORIAL_URL'),
  sessionHelperUrl: pick('SESSION_HELPER_URL'),

  assistant: {
    apiKey: pick('ASSISTANT_API_KEY'),
  },

  oauth: {
    google: {
      clientId: pick('GOOGLE_CLIENT_ID'),
      clientSecret: pick('GOOGLE_CLIENT_SECRET'),
      enabled: Boolean(pick('GOOGLE_CLIENT_ID') && pick('GOOGLE_CLIENT_SECRET')),
    },
    github: {
      clientId: pick('GITHUB_CLIENT_ID'),
      clientSecret: pick('GITHUB_CLIENT_SECRET'),
      enabled: Boolean(pick('GITHUB_CLIENT_ID') && pick('GITHUB_CLIENT_SECRET')),
    },
  },

  database: {
    // Which database the app RUNS on:
    //   DATABASE_URL set (Railway: ${{Postgres.DATABASE_URL}})  -> PostgreSQL
    //   no DATABASE_URL (or DATABASE_ENGINE=sqlite)             -> SQLite file
    // Postgres is the default on Railway: the data lives in the Postgres
    // service, so redeploying the app can never wipe it.
    url: env.DATABASE_ENGINE === 'sqlite' ? '' : (env.DATABASE_URL || ''),
    engine: (env.DATABASE_ENGINE === 'sqlite' || !env.DATABASE_URL ? 'sqlite' : 'postgres') as 'postgres' | 'sqlite',

    // SQLite fallback only (used when there is no DATABASE_URL).
    path: (() => {
      if (env.DATABASE_PATH) return env.DATABASE_PATH;
      if (env.RAILWAY_VOLUME_MOUNT_PATH) return `${env.RAILWAY_VOLUME_MOUNT_PATH.replace(/\/$/, '')}/jexhost.db`;
      return './data/jexhost.db';
    })(),
    // Postgres is always persistent; a SQLite file is only if a Volume/path is set
    persistent: (env.DATABASE_ENGINE !== 'sqlite' && Boolean(env.DATABASE_URL)) ||
      Boolean(env.DATABASE_PATH || env.RAILWAY_VOLUME_MOUNT_PATH) ||
      !(env.RAILWAY_ENVIRONMENT || env.RENDER || env.DYNO),
    // Other Postgres databases Admin > Import Data can read from (old Neon
    // projects, or any URL pasted on the page). The database the app runs on
    // is never listed as a source.
    oldUrls: [
      env.OLD_DATABASE_URL || pick('OLD_DATABASE_URL'),
      env.OLD_DATABASE_URL_2 || pick('OLD_DATABASE_URL_2'),
      ...(env.DATABASE_ENGINE === 'sqlite' || !env.DATABASE_URL ? [env.DATABASE_URL] : []),
    ].filter((u, i, all): u is string => Boolean(u) && all.indexOf(u) === i),
  },
};

export default config;
