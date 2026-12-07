// Everything that moves a hosted site forward on the server, so it
// doesn't depend on the user keeping a browser tab open:
//   - finalizePendingSite: asks Heroku how the build went, flips the site
//     to live/failed, refunds on failure, and tells the owner (bell + email);
//   - the watcher in billing.ts calls it on a timer.

import * as db from '../db';
import config from '../config';
import * as heroku from './heroku';
import * as notifications from './notifications';
import type { Site } from '../types';

const DAY_MS = 24 * 3600_000;

/**
 * A site that went live without its URL being saved (older deploys, or a
 * Heroku hiccup) gets it filled in here. Returns the site with its URL.
 */
export async function ensureSiteUrl(site: Site): Promise<Site> {
  if (site.status !== 'succeeded' || site.heroku_app_url) return site;
  try {
    const apiKey = await db.resolveHerokuApiKeyById(site.heroku_account_id);
    const url = await heroku.getAppWebUrl(apiKey as string, site.app_name);
    if (url) {
      await db.setSiteUrl(site.id, url);
      return { ...site, heroku_app_url: url };
    }
  } catch {
    // try again next time the page loads
  }
  return site;
}

/** Returns the Heroku build id (so the page can stream its log) or null. */
export async function finalizePendingSite(site: Site): Promise<string | null> {
  if (site.status !== 'pending' || !site.heroku_app_setup_id) return null;
  let buildId: string | null = null;
  try {
    const apiKey = await db.resolveHerokuApiKeyById(site.heroku_account_id);
    const setup = await heroku.getAppSetup(apiKey as string, site.heroku_app_setup_id);
    buildId = setup.build?.id || null;
    const owner = await db.getUserById(site.user_id);

    if (setup.status === 'succeeded') {
      const months = site.plan === 'starter' ? 0 : Math.max(1, Math.round(site.coins_charged / config.sites.proCoins));
      const days = site.plan === 'starter' ? config.sites.freeDays : months * config.sites.periodDays;
      // The app-setup response only has the app's id + name, so ask Heroku for the real URL.
      const apiKeyForUrl = apiKey as string;
      const url = setup.app?.web_url || (await heroku.getAppWebUrl(apiKeyForUrl, setup.app?.name || site.app_name).catch(() => null));
      await db.updateSiteStatus(site.id, { status: 'succeeded', url, paidUntil: Date.now() + days * DAY_MS }); // clock starts when it goes live
      await db.setSiteFlag(site.id, 'live_at', Date.now());
      if (owner) notifications.notifySiteLive(owner, site, url || '').catch((e) => console.error('[sites] live email failed:', e));
    } else if (setup.status === 'failed' || setup.build?.status === 'failed') {
      // Nothing live came out of it — give back the coins / the free month.
      if (site.coins_charged > 0) {
        await db.refundForHosting(site.user_id, site.hosting_coins_charged, site.coins_charged - site.hosting_coins_charged);
        await db.clearSiteCoinsCharged(site.id);
      }
      if (site.plan === 'starter') await db.releaseFreeTrial(site.user_id);
      const message = setup.failure_message || 'The build failed.';
      await db.updateSiteStatus(site.id, { status: 'failed', failureMessage: message });
      if (owner) notifications.notifySiteFailed(owner, site, message).catch((e) => console.error('[sites] failed email failed:', e));
    }
  } catch {
    // transient — try again on the next poll / watcher tick
  }
  return buildId;
}
