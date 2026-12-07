import test from 'node:test';
import assert from 'node:assert/strict';
import { computeRuntime, formatDuration } from '../src/services/runtime.ts';

const H = 3600_000;
const base = { now: 1_000_000_000, coins: 0, coinsExpireAt: null, cost: 10, periodHours: 24, runningCount: 1 };

test('paid time left in the current period', () => {
  const r = computeRuntime({ ...base, lastChargedAt: base.now - 1 * H });
  assert.equal(r.msLeftInPeriod, 23 * H);
  assert.equal(r.extraPeriods, 0);
  assert.equal(r.totalMsLeft, 23 * H);
  assert.equal(r.canCoverNextRenewal, false);
});

test('each cost-worth of coins adds one more period', () => {
  const r = computeRuntime({ ...base, coins: 35, lastChargedAt: base.now - 2 * H });
  assert.equal(r.extraPeriods, 3);
  assert.equal(r.totalMsLeft, 22 * H + 3 * 24 * H);
});

test('coins are shared across running bots', () => {
  const r = computeRuntime({ ...base, coins: 40, runningCount: 2, lastChargedAt: base.now });
  assert.equal(r.extraPeriods, 2);
});

test('overdue never goes negative', () => {
  const r = computeRuntime({ ...base, coins: 0, lastChargedAt: base.now - 100 * H });
  assert.equal(r.msLeftInPeriod, 0);
  assert.equal(r.totalMsLeft, 0);
});

test('coin expiry caps the extra time', () => {
  // renews in 24h, coins expire 30h from now -> only the first renewal is payable
  const r = computeRuntime({ ...base, coins: 1000, lastChargedAt: base.now, coinsExpireAt: base.now + 30 * H });
  assert.equal(r.extraPeriods, 1);
});

test('formatDuration', () => {
  assert.equal(formatDuration(0), '0m');
  assert.equal(formatDuration(90_000), '1m');
  assert.equal(formatDuration(23 * H + 55 * 60_000), '23h 55m');
  assert.equal(formatDuration(26 * H), '1d 2h');
  assert.equal(formatDuration(48 * H), '2d');
});
