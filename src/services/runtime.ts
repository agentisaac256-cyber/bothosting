// How long will a deployed bot stay alive on the user's current JC?
//
// A running bot is charged `cost` JC every `periodHours`. It's already
// paid up until last_charged_at + period (the "this period" part), and
// after that every further period needs `cost` JC from the shared
// balance. Coins are one pool across all of a user's running bots, so
// the balance is divided by the number of running bots — otherwise two
// bots would each claim the same coins. Coins that expire before a
// renewal can't be counted, so the extra time is capped at the expiry.
//
// Pure on purpose (no DB, no clock reads) so it's easy to test.

export interface RuntimeInput {
  lastChargedAt: number; // ms epoch of the last charge (or deploy)
  now: number;
  coins: number;
  coinsExpireAt: number | null;
  cost: number; // JC per period for this user
  periodHours: number;
  runningCount: number; // user's running bots, including this one
}

export interface RuntimeInfo {
  renewsAt: number;
  msLeftInPeriod: number; // paid-for time remaining
  extraPeriods: number; // further renewals the balance can cover
  totalMsLeft: number; // paid time + covered renewals
  canCoverNextRenewal: boolean;
  dailyBurn: number; // JC/day this one bot costs
}

export function computeRuntime(i: RuntimeInput): RuntimeInfo {
  const periodMs = Math.max(1, i.periodHours) * 3600_000;
  const renewsAt = i.lastChargedAt + periodMs;
  const msLeftInPeriod = Math.max(0, renewsAt - i.now);
  const cost = Math.max(0, i.cost);
  const share = Math.max(1, i.runningCount);

  let extraPeriods = cost === 0 ? 0 : Math.floor(Math.max(0, i.coins) / (cost * share));
  if (i.coinsExpireAt !== null && Number.isFinite(i.coinsExpireAt)) {
    // Only renewals that happen before the coins expire can be paid.
    const usableMs = Math.max(0, i.coinsExpireAt - renewsAt);
    extraPeriods = Math.min(extraPeriods, Math.floor(usableMs / periodMs) + (i.coinsExpireAt > renewsAt ? 1 : 0));
  }

  return {
    renewsAt,
    msLeftInPeriod,
    extraPeriods,
    totalMsLeft: msLeftInPeriod + extraPeriods * periodMs,
    canCoverNextRenewal: extraPeriods > 0,
    dailyBurn: (cost * 24) / Math.max(1, i.periodHours),
  };
}

/** 93_600_000 -> "1d 2h", 3_600_000*5.5 -> "5h 30m", 90_000 -> "1m" */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0m';
  const totalMin = Math.floor(ms / 60_000);
  const d = Math.floor(totalMin / 1440);
  const h = Math.floor((totalMin % 1440) / 60);
  const m = totalMin % 60;
  if (d > 0) return h > 0 ? `${d}d ${h}h` : `${d}d`;
  if (h > 0) return `${h}h ${m}m`;
  return `${Math.max(1, m)}m`;
}
