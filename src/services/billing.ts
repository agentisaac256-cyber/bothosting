// Two periodic jobs, run on a plain setInterval inside this process —
// no external job queue needed at this scale.
//
//  1. Renewal sweep: every deployed bot costs `renewalCostCoins` JC per
//     `renewalPeriodHours` to stay running. Whenever a deployment falls
//     due, this tries to deduct that from the owner's balance. If they
//     can't cover it, the app is scaled to zero dynos (stopped, not
//     deleted) and marked 'stopped' so the dashboard reflects it.
//  2. Coin-expiry sweep: zeroes out any balance whose coins_expire_at
//     has passed.
//  3. Upcoming-renewal sweep: a forward-looking pass (RENEWAL_WARN_HOURS
//     ahead) that emails a heads-up before a charge is even attempted —
//     the bell's live "renews soon" item (services/notifications.ts)
//     covers the same window on read, this is just the proactive email.
//
// This is the highest-stakes background job in the app — it moves real
// JC and can stop a user's live bot — so every deployment is handled in
// its own try/catch: one bad row logs an error and moves on instead of
// aborting the whole sweep, and the interval callback itself is wrapped
// so a thrown error can never crash the server process.
//
// Note for services/notifications.ts: this file doesn't need to log
// anything for the "bot paused — ran out of coins" BELL notification.
// The updateDeploymentStatus call below already writes status:
// 'stopped' with a failure_message starting "Paused —", and the bell
// feed reads exactly that (db.listRecentAutoPausedDeploymentsForUser) —
// see the comment above that function in db.ts. The EMAIL for that
// same event does need an explicit send, since (unlike the bell) an
// email can't be "computed on next read" — see notifyBotPaused below.

import * as db from '../db';
import * as heroku from './heroku';
import * as settings from './settings';
import * as notifications from './notifications';
import * as siteDeploys from './siteDeploys';
import config from '../config';
import type { Deployment, Site } from '../types';

const SWEEP_INTERVAL_MS = 30 * 60 * 1000; // every 30 minutes
const RENEWAL_WARN_HOURS = 3; // matches notifications.ts's RENEWAL_WARN_HOURS

async function chargeOrStop(deployment: Deployment): Promise<void> {
  const s = settings.get();
  const owner = await db.getUserById(deployment.user_id);
  // Package month: someone who bought coins recently has their first few
  // bots renew with no deduction until the month ends.
  if (owner && db.hasPackageMonth(owner) && (await db.isAmongOldestRunning(owner.id, deployment.id, s.premiumFreeBots))) {
    await db.touchDeploymentCharged(deployment.id);
    return;
  }
  const cost = owner && owner.plan === 'premium' ? s.premiumRenewalCostCoins : s.renewalCostCoins;
  const charged = await db.deductCoinsIfSufficient(deployment.user_id, cost);

  if (charged) {
    await db.touchDeploymentCharged(deployment.id);
    return;
  }

  // Couldn't collect the renewal — pause the app rather than leaving it
  // running unpaid. Nothing is deleted; the user can top up and restart
  // it themselves from "My Bots".
  const apiKey = await db.resolveHerokuApiKey(deployment);
  if (apiKey) {
    try {
      await heroku.scaleWebDyno(apiKey, deployment.app_name, 0);
    } catch (err: any) {
      console.error(`[billing] failed to stop ${deployment.app_name} on Heroku:`, err.message);
      // Still mark it stopped in our own records even if the Heroku
      // call failed — better to under-bill than to keep charging for
      // an app we can no longer confirm the state of.
    }
  }
  const failureMessage = `Paused — not enough JC for the ${cost} JC / ${s.renewalPeriodHours}h renewal. Top up and restart it from My Bots.`;
  await db.updateDeploymentStatus(deployment.id, { status: 'stopped', failureMessage });

  if (owner) {
    notifications.notifyBotPaused(owner, deployment, failureMessage).catch((err) => console.error('[billing] pause email failed:', err));
  }
}

async function runRenewalSweep(): Promise<void> {
  const due = await db.getDeploymentsDueForRenewal(settings.get().renewalPeriodHours);
  for (const deployment of due) {
    try {
      await chargeOrStop(deployment);
    } catch (err) {
      console.error(`[billing] renewal charge failed for deployment ${deployment.id}:`, err);
    }
  }
  if (due.length) console.log(`[billing] renewal sweep processed ${due.length} deployment(s)`);
}

// Web hosting: a site is paid up until sites.paid_until.
//  - Starter (free month): never renews. When it ends the site is paused
//    until the owner upgrades to Pro.
//  - Pro: takes proCoins from the owner's JC for the next period; if they
//    can't cover it the site is paused.
// Paused sites are never deleted.
async function renewOrStopSite(site: Site): Promise<void> {
  const { proCoins, periodDays } = config.sites;
  if (site.plan !== 'starter') {
    const charged = await db.spendForHosting(site.user_id, proCoins); // Pro coins first, then JC
    if (charged) {
      await db.updateSiteStatus(site.id, { status: 'succeeded', paidUntil: Date.now() + periodDays * 24 * 3600_000 });
      await db.upgradeSiteToPro(site.id, Date.now() + periodDays * 24 * 3600_000, proCoins, charged.fromHosting);
      return;
    }
  }
  const apiKey = await db.resolveHerokuApiKeyById(site.heroku_account_id);
  if (apiKey) {
    try {
      await heroku.scaleWebDyno(apiKey, site.app_name, 0);
    } catch (err: any) {
      console.error(`[billing] failed to stop site ${site.app_name} on Heroku:`, err.message);
    }
  }
  const message = site.plan === 'starter'
    ? 'Your free month has ended. Upgrade to Pro to bring it back online.'
    : `Paused — not enough hosting coins for the ${proCoins} HC monthly renewal. Buy more and resume it from Web Hosting.`;
  await db.updateSiteStatus(site.id, { status: 'stopped', failureMessage: message });
  const owner = await db.getUserById(site.user_id);
  if (owner) notifications.notifySitePaused(owner, site, message).catch((err) => console.error('[billing] site pause email failed:', err));
}

// Heads-up emails ~3 days before a site's free month ends / a Pro renewal
// is due. The DB flag (expiry_warned_at) keeps it to once per period.
async function runSiteExpiryWarnings(): Promise<void> {
  try {
    const sites = await db.listSitesNeedingExpiryWarning(72 * 3600_000);
    for (const site of sites) {
      try {
        const owner = await db.getUserById(site.user_id);
        if (!owner) continue;
        const hoursLeft = (Number(site.paid_until) - Date.now()) / 3600_000;
        await db.setSiteFlag(site.id, 'expiry_warned_at', Date.now());
        await notifications.notifySiteEnding(owner, site, hoursLeft, owner.hosting_coins);
      } catch (err) {
        console.error(`[billing] expiry warning failed for site ${site.id}:`, err);
      }
    }
  } catch (err) {
    console.error('[billing] site expiry warnings failed:', err);
  }
}

// Fast loop: finishes deploys the user walked away from, so the live/failed
// result (and its email) never depends on a browser tab staying open.
async function runSiteWatcher(): Promise<void> {
  try {
    for (const site of await db.listPendingSites(45 * 60_000)) await siteDeploys.finalizePendingSite(site);
  } catch (err) {
    console.error('[billing] site watcher failed:', err);
  }
}

async function runSiteRenewalSweep(): Promise<void> {
  const due = await db.listSitesDueForRenewal(Date.now());
  for (const site of due) {
    try {
      await renewOrStopSite(site);
    } catch (err) {
      console.error(`[billing] site renewal failed for site ${site.id}:`, err);
    }
  }
  if (due.length) console.log(`[billing] site renewal sweep processed ${due.length} site(s)`);
}

async function runExpirySweep(): Promise<void> {
  try {
    const count = await db.expireStaleCoins();
    if (count) console.log(`[billing] expired JC balance for ${count} account(s)`);
  } catch (err) {
    console.error('[billing] coin-expiry sweep failed:', err);
  }
}

async function runUpcomingRenewalWarnings(): Promise<void> {
  try {
    const s = settings.get();
    const soon = await db.getDeploymentsRenewingSoon(s.renewalPeriodHours, RENEWAL_WARN_HOURS);
    for (const deployment of soon) {
      try {
        const owner = await db.getUserById(deployment.user_id);
        if (!owner) continue;
        if (db.hasPackageMonth(owner) && (await db.isAmongOldestRunning(owner.id, deployment.id, s.premiumFreeBots))) continue; // free this month
        const cost = owner.plan === 'premium' ? s.premiumRenewalCostCoins : s.renewalCostCoins;
        const hoursUntil = (s.renewalPeriodHours * 60 * 60 * 1000 - (Date.now() - Number(deployment.last_charged_at))) / (60 * 60 * 1000);
        await notifications.notifyRenewalUpcoming(owner, deployment, hoursUntil, cost, owner.coins >= cost);
      } catch (err) {
        console.error(`[billing] renewal warning failed for deployment ${deployment.id}:`, err);
      }
    }
  } catch (err) {
    console.error('[billing] upcoming-renewal sweep failed:', err);
  }
}

let handle: ReturnType<typeof setInterval> | null = null;
let siteHandle: ReturnType<typeof setInterval> | null = null;

function start(): void {
  if (handle) return; // already running
  const tick = () => {
    runRenewalSweep().catch((err) => console.error('[billing] renewal sweep crashed:', err));
    runSiteRenewalSweep().catch((err) => console.error('[billing] site renewal sweep crashed:', err));
    runSiteExpiryWarnings();
    runExpirySweep().catch((err) => console.error('[billing] expiry sweep crashed:', err));
    runUpcomingRenewalWarnings().catch((err) => console.error('[billing] upcoming-renewal sweep crashed:', err));
  };
  // Give the server a minute to finish booting before the first sweep.
  setTimeout(tick, 60 * 1000);
  handle = setInterval(tick, SWEEP_INTERVAL_MS);
  setTimeout(() => { siteHandle = setInterval(() => { runSiteWatcher(); }, 20 * 1000); }, 30 * 1000);
}

function stop(): void {
  if (siteHandle) clearInterval(siteHandle);
  if (handle) clearInterval(handle);
  handle = null;
  siteHandle = null;
}

export { start, stop, runRenewalSweep, runSiteRenewalSweep, runExpirySweep, runUpcomingRenewalWarnings };
