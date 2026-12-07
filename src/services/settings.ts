// Coin-economy numbers live in config.ts/.env as defaults, but an admin
// can override any of them from Admin -> Settings without a redeploy.
// Overrides are stored in the `settings` table; this module loads them
// once at boot into an in-memory cache (so every request reads a plain
// object, no DB round-trip) and refreshes the cache whenever an admin
// saves a change.

import config from '../config';
import type { CoinSettings } from '../types';
import type * as dbModule from '../db';

type FieldName = keyof CoinSettings;

const FIELDS: Record<FieldName, { section: 'coins'; key: keyof typeof config.coins; parse: (v: unknown) => number }> = {
  starterCoins: { section: 'coins', key: 'starterCoins', parse: Number },
  starterCoinsExpiryDays: { section: 'coins', key: 'starterCoinsExpiryDays', parse: Number },
  referralBonusCoins: { section: 'coins', key: 'referralBonusCoins', parse: Number },
  deployCostCoins: { section: 'coins', key: 'deployCostCoins', parse: Number },
  renewalCostCoins: { section: 'coins', key: 'renewalCostCoins', parse: Number },
  renewalPeriodHours: { section: 'coins', key: 'renewalPeriodHours', parse: Number },
  smallPackageExpiryDays: { section: 'coins', key: 'smallPackageExpiryDays', parse: Number },
  largePackageExpiryDays: { section: 'coins', key: 'largePackageExpiryDays', parse: Number },
  maxBotsPerUser: { section: 'coins', key: 'maxBotsPerUser', parse: Number },
  dailyClaimCoins: { section: 'coins', key: 'dailyClaimCoins', parse: Number },
  dailyClaimPeriodHours: { section: 'coins', key: 'dailyClaimPeriodHours', parse: Number },
  premiumRenewalCostCoins: { section: 'coins', key: 'premiumRenewalCostCoins', parse: Number },
  premiumBonusSlots: { section: 'coins', key: 'premiumBonusSlots', parse: Number },
  premiumFreeBots: { section: 'coins', key: 'premiumFreeBots', parse: Number },
};

let cache: CoinSettings | null = null;

function defaults(): CoinSettings {
  const out = {} as CoinSettings;
  for (const name of Object.keys(FIELDS) as FieldName[]) {
    const field = FIELDS[name];
    out[name] = config[field.section][field.key] as number;
  }
  return out;
}

export async function init(db: typeof dbModule): Promise<CoinSettings> {
  const stored = await db.getAllSettings();
  const merged = defaults();
  for (const name of Object.keys(FIELDS) as FieldName[]) {
    const field = FIELDS[name];
    if (stored[name] !== undefined && stored[name] !== '') {
      const parsed = field.parse(stored[name]);
      if (Number.isFinite(parsed)) merged[name] = parsed;
    }
  }
  cache = merged;
  return cache;
}

// Synchronous — safe to call from anywhere, always returns the
// currently-active values (defaults until init() has run once, which
// server.ts does before app.listen()).
export function get(): CoinSettings {
  return cache || defaults();
}

// `updates` is a plain object of { fieldName: newValue }. Only known
// fields are accepted; anything else is silently ignored rather than
// letting a stray form field write an arbitrary settings row.
export async function update(db: typeof dbModule, updates: Record<string, unknown>): Promise<CoinSettings> {
  const toSave: Record<string, number> = {};
  const next = { ...get() };
  for (const [name, raw] of Object.entries(updates)) {
    const field = FIELDS[name as FieldName];
    if (!field) continue;
    const parsed = field.parse(raw);
    if (!Number.isFinite(parsed) || parsed < 0) continue;
    toSave[name] = parsed;
    (next as any)[name] = parsed;
  }
  await db.setSettings(toSave);
  cache = next;
  return cache;
}

export function fieldNames(): FieldName[] {
  return Object.keys(FIELDS) as FieldName[];
}
