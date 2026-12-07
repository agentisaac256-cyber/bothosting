// Powers the bell icon in the sidebar (GET /api/notifications) AND the
// matching email for each event (mailer.ts) — per this round's "don't
// change the database" there's still no notifications table, so the
// bell is computed fresh on every read while emails are fired once,
// proactively, from wherever the event actually happens:
//
//   - coins_awarded / coins_removed  <- an in-memory log (below), the
//     one event type with no existing DB trail. recordAdminCoinAdjustment
//     both logs it for the bell AND sends the email, since this is the
//     one type where "the event happening" and "reading it back" are
//     the same call site.
//   - payment_completed              <- bell: SELECT from the existing
//     `payments` table. Email: sent once from routes/payments.ts (the
//     webhook) and routes/admin.ts (manual approval) via
//     notifyPaymentCompleted, right when a payment flips to completed.
//   - bot_paused                     <- bell: SELECT from the existing
//     `deployments` table — billing.ts already writes status:'stopped'
//     + a "Paused —" failure_message when a renewal charge fails for
//     lack of coins. Email: notifyBotPaused, called from that same
//     spot in billing.ts.
//   - renewal_upcoming                <- bell: a live, forward-looking
//     check (db.listUpcomingRenewalsForUser) for deployments due soon.
//     Email: notifyRenewalUpcoming, called from billing.ts's sweep,
//     de-duped in-memory so it fires at most once/day per deployment.
//   - support_reply                  <- SELECT from the existing
//     `support_messages` table (db.listRecentAdminRepliesForUser).
//     No proactive email for this one — support.ts/admin.ts already
//     email on every reply independently of this file.
//   - low_balance                    <- not a historical event at all,
//     just a live check against the user's current coins vs. what
//     their next renewal will cost. No email (would fire every sweep
//     tick with no natural de-dup point) — the bell + dashboard is
//     considered enough for this one.
//
// Because none of this is a real table, bell `id`s are synthetic
// strings (e.g. `payment-123`) built from the source row's own id, and
// read/unread state lives client-side in localStorage
// (public/js/notifications.js) rather than on the server — see the
// comment on the Notification type in types.ts.

import * as db from '../db';
import * as settingsService from './settings';
import * as mailer from './mailer';
import config from '../config';
import type { User, Notification, Payment, Deployment, Site } from '../types';

const FEED_LIMIT = 20;
const ADMIN_LOG_LIMIT_PER_USER = 20;
const LOOKBACK_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const RENEWAL_WARN_HOURS = 3; // how far ahead "renews soon" starts showing

interface AdminAdjustmentEvent {
  id: string;
  amount: number;
  at: number;
}

// RAM-only, keyed by user id — resets on every restart/redeploy. That's
// a real tradeoff (an award notification made right before a restart
// won't survive it), flagged rather than hidden: everything else in
// this feed is derived from durable DB rows, only this one piece isn't.
const adminLog = new Map<number, AdminAdjustmentEvent[]>();
let seq = 0;

// Called from Admin -> add-coins. Logs the bell item AND fires the
// email — the one event type with no DB trail to read back later, so
// both have to happen right here at the moment it occurs.
export function recordAdminCoinAdjustment(user: User, amount: number): void {
  if (!amount) return;
  const list = adminLog.get(user.id) || [];
  seq += 1;
  list.unshift({ id: `admin-${user.id}-${seq}`, amount, at: Date.now() });
  adminLog.set(user.id, list.slice(0, ADMIN_LOG_LIMIT_PER_USER));

  const subject = amount > 0 ? `${amount} JC added to your balance` : `${Math.abs(amount)} JC removed from your balance`;
  const body = amount > 0
    ? `An admin credited your ${config.branding.siteName} account with ${amount} JC.`
    : `An admin adjusted your ${config.branding.siteName} account balance by ${amount} JC.`;
  sendAlert(user, subject, body).catch((err) => console.error('[notifications] admin-adjustment email failed:', err));
}

function dayKey(ts: number): string {
  return new Date(ts).toISOString().slice(0, 10); // YYYY-MM-DD (UTC)
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max).trim()}…` : text;
}

// ── Push-style emails (fired once, at the moment the event happens) ──
// Unlike the bell feed above, these don't get "computed on read" — an
// email has to be sent proactively. Each is fire-and-forget from its
// caller (mailer failures are logged, never block the action itself).

// Alert emails (site/bot/payment events) respect the user's "Email alerts"
// switch on their profile. Account emails (verification, password reset)
// don't go through here and always send.
function sendAlert(user: User, subject: string, text: string): Promise<unknown> {
  if (user.email_alerts === false || Number(user.email_alerts) === 0) return Promise.resolve();
  return mailer.sendNotification(user.email, subject, text);
}

export async function notifyPaymentCompleted(user: User, payment: Payment): Promise<void> {
  if (String(payment.reference).startsWith('JX-HC-')) {
    await sendAlert(user,
      `${payment.coins} hosting coins added`,
      `Your hosting-coin purchase of ${payment.coins} HC (ref ${payment.reference}) was completed. They're ready to use on Web Hosting.`
    );
    return;
  }
  await sendAlert(user,
    `${payment.coins} JC added to your balance`,
    `Your top-up of ${payment.coins} JC (${payment.amount_local && payment.currency ? `${Number(payment.amount_local).toLocaleString()} ${payment.currency}` : `${Number(payment.amount_ugx).toLocaleString()} UGX`}, ref ${payment.reference}) was completed successfully. Your coins are ready to use.`
  );
}

export async function notifyBotPaused(user: User, deployment: Deployment, message: string): Promise<void> {
  await sendAlert(user,
    `${deployment.app_name} was paused`,
    `${message}\n\nTop up and restart it any time from My Bots.`
  );
}

// De-dupes so the 30-min billing sweep doesn't re-send this every tick
// while the condition remains true — at most once per deployment per
// day. RAM-only like the admin log above, for the same reason (no DB
// table to track "already warned about this").
const renewalWarningsSent = new Set<string>();

export async function notifyRenewalUpcoming(user: User, deployment: Deployment, hoursUntil: number, cost: number, sufficient: boolean): Promise<void> {
  const key = `${deployment.id}:${dayKey(Date.now())}`;
  if (renewalWarningsSent.has(key)) return;
  renewalWarningsSent.add(key);
  // Simple unbounded-growth guard — this set only ever holds "today's"
  // entries in practice, but clear it out once it gets large just in case.
  if (renewalWarningsSent.size > 5000) renewalWarningsSent.clear();

  const when = hoursUntil <= 1 ? 'within the hour' : `in about ${Math.round(hoursUntil)}h`;
  const subject = sufficient
    ? `${deployment.app_name} renews ${when}`
    : `${deployment.app_name} renews ${when} — top up to avoid a pause`;
  const body = sufficient
    ? `Your bot ${deployment.app_name} is due for its ${cost} JC renewal ${when}. You're all set — this is just a heads up.`
    : `Your bot ${deployment.app_name} is due for its ${cost} JC renewal ${when}, but your balance is below that. Top up before then to keep it running — otherwise it'll be automatically paused.`;
  await sendAlert(user, subject, body);
}

// ── Web hosting ──────────────────────────────────────────
// These emails fire from the server watcher (services/siteDeploys.ts,
// billing.ts), once per event — the DB flags on `sites` do the de-duping.

export async function notifySiteLive(user: User, site: Site, url: string): Promise<void> {
  await sendAlert(user,
    `Your website ${site.app_name} is live`,
    `App deployed successfully ✅\n\nYour website is alive on ${url}`
  );
}

export async function notifySiteFailed(user: User, site: Site, message: string): Promise<void> {
  await sendAlert(user,
    `Deploying ${site.app_name} failed`,
    `The build for ${site.github_owner}/${site.github_repo} failed: ${message}\n\nNothing was charged — your coins or free month were given back. Open the build log on the site page to see what went wrong, fix the repo, and try again.`
  );
}

export async function notifySiteEnding(user: User, site: Site, hoursLeft: number, hostingCoins: number): Promise<void> {
  const when = hoursLeft <= 24 ? 'within a day' : `in about ${Math.round(hoursLeft / 24)} days`;
  const body = site.plan === 'starter'
    ? `The free month for ${site.app_name} ends ${when}. After that the site is paused (never deleted) until you upgrade to Pro — ${config.sites.proCoins} hosting coins (about $${config.sites.proUsd}) a month.`
    : hostingCoins >= config.sites.proCoins
      ? `${site.app_name} renews ${when} for ${config.sites.proCoins} hosting coins. You have enough — this is just a heads up.`
      : `${site.app_name} renews ${when} for ${config.sites.proCoins} hosting coins, but you only have ${hostingCoins}. Buy more on the Buy Coins page before then, or the site will be paused.`;
  await sendAlert(user, `${site.app_name}: ${site.plan === 'starter' ? 'free month ending' : 'renewal coming up'}`, body);
}

export async function notifySitePaused(user: User, site: Site, message: string): Promise<void> {
  await sendAlert(user, `${site.app_name} was paused`, `${message}\n\nNothing was deleted — open Web Hosting to upgrade or resume it.`);
}

export async function notifyHostingCoinsGranted(user: User, amount: number): Promise<void> {
  await sendAlert(user,
    amount > 0 ? `${amount} hosting coins added` : `${Math.abs(amount)} hosting coins removed`,
    amount > 0
      ? `An admin credited your account with ${amount} hosting coins (HC). Use them on Web Hosting.`
      : `An admin removed ${Math.abs(amount)} hosting coins (HC) from your account.`
  );
}

export async function getFeedForUser(user: User): Promise<Notification[]> {
  const since = Date.now() - LOOKBACK_MS;
  const items: Notification[] = [];

  for (const ev of adminLog.get(user.id) || []) {
    if (ev.at < since) continue;
    items.push(
      ev.amount > 0
        ? {
            id: ev.id,
            type: 'coins_awarded',
            title: `${ev.amount} JC added to your balance`,
            message: `An admin credited your account with ${ev.amount} JC.`,
            created_at: String(ev.at),
          }
        : {
            id: ev.id,
            type: 'coins_removed',
            title: `${Math.abs(ev.amount)} JC removed from your balance`,
            message: `An admin adjusted your account balance by ${ev.amount} JC.`,
            created_at: String(ev.at),
          }
    );
  }

  // Someone tagged you (@username) or replied to your message in Community
  try {
    const mentions = await db.listRecentCommunityMentionsFor(user.id, user.username || null, since);
    for (const m of mentions) {
      const what = m.body ? truncate(m.body, 120) : m.media_type === 'image' ? '📷 Photo' : m.media_type === 'video' ? '🎬 Video' : m.media_type === 'audio' ? '🎤 Voice note' : '';
      items.push({
        id: `mention-${m.id}`,
        type: 'community_mention',
        title: m.is_reply ? `${m.from_name} replied to you in Community` : `${m.from_name} tagged you in Community`,
        message: what,
        created_at: m.created_at,
      });
    }
  } catch (err) {
    console.error('[notifications] community mentions failed:', err);
  }

  const s = settingsService.get();
  const [payments, paused, replies, stats, upcoming] = await Promise.all([
    db.listRecentCompletedPaymentsForUser(user.id, since),
    db.listRecentAutoPausedDeploymentsForUser(user.id, since),
    db.listRecentAdminRepliesForUser(user.id, since),
    db.getDeploymentStatsForUser(user.id),
    db.listUpcomingRenewalsForUser(user.id, s.renewalPeriodHours, RENEWAL_WARN_HOURS),
  ]);

  for (const p of payments) {
    items.push({
      id: `payment-${p.id}`,
      type: 'payment_completed',
      title: `${p.coins} JC added to your balance`,
      message: `Your top-up of ${p.coins} JC was completed successfully.`,
      created_at: p.updated_at,
    });
  }

  for (const d of paused) {
    items.push({
      id: `pause-${d.id}`,
      type: 'bot_paused',
      title: `${d.app_name} was paused`,
      message: d.failure_message || 'This bot was paused because your JC balance ran out.',
      created_at: d.updated_at,
    });
  }

  for (const m of replies) {
    items.push({
      id: `reply-${m.id}`,
      type: 'support_reply',
      title: `New reply on "${m.ticket_subject}"`,
      message: truncate(m.body, 140),
      created_at: m.created_at,
    });
  }

  const renewalCost = user.plan === 'premium' ? s.premiumRenewalCostCoins : s.renewalCostCoins;
  for (const d of upcoming) {
    const hoursLeft = Math.max(0, (s.renewalPeriodHours * 60 * 60 * 1000 - (Date.now() - Number(d.last_charged_at))) / (60 * 60 * 1000));
    const enough = user.coins >= renewalCost;
    items.push({
      // Dated so it re-surfaces once a day while still in the warning
      // window, rather than only once ever.
      id: `renew-${d.id}-${dayKey(Date.now())}`,
      type: 'renewal_upcoming',
      title: enough ? `${d.app_name} renews soon` : `${d.app_name} renews soon — top up`,
      message: enough
        ? `Renews for ${renewalCost} JC in about ${Math.round(hoursLeft)}h.`
        : `Renews for ${renewalCost} JC in about ${Math.round(hoursLeft)}h — you don't have enough JC yet.`,
      created_at: String(Date.now()),
    });
  }

  // Live, not historical — only worth surfacing when there's actually a
  // running bot whose next renewal could fail.
  const threshold = renewalCost;
  if (stats.active > 0 && user.coins < threshold) {
    const now = Date.now();
    items.push({
      // Dated so the warning re-surfaces once a day if still true,
      // instead of either nagging every poll or vanishing forever the
      // moment it's dismissed once client-side.
      id: `low-balance-${dayKey(now)}`,
      type: 'low_balance',
      title: 'Your JC balance is running low',
      message: `You have ${user.coins} JC left — your next bot renewal costs ${threshold} JC. Top up to keep your bots running.`,
      created_at: String(now),
    });
  }

  // Web hosting events, read straight off the user's `sites` rows.
  for (const st of await db.listSitesForUser(user.id)) {
    const updated = Number(st.updated_at);
    if (st.status === 'succeeded' && st.live_at && Number(st.live_at) > since) {
      items.push({ id: `site-live-${st.id}`, type: 'site_live', title: `${st.app_name} is live`, message: `App deployed successfully ✅ — ${st.heroku_app_url || 'open Web Hosting'}`, created_at: String(st.live_at) });
    }
    if (st.status === 'failed' && updated > since) {
      items.push({ id: `site-failed-${st.id}`, type: 'site_failed', title: `${st.app_name} failed to deploy`, message: truncate(st.failure_message || 'The build failed.', 140), created_at: String(updated) });
    }
    if (st.status === 'stopped' && st.failure_message && st.failure_message !== 'Stopped by you.' && updated > since) {
      items.push({ id: `site-paused-${st.id}`, type: 'site_paused', title: `${st.app_name} was paused`, message: truncate(st.failure_message, 140), created_at: String(updated) });
    }
    if (st.status === 'succeeded' && st.paid_until && Number(st.paid_until) > Date.now() && Number(st.paid_until) - Date.now() < 72 * 3600_000) {
      const daysLeft = Math.max(1, Math.round((Number(st.paid_until) - Date.now()) / 86400_000));
      items.push({
        id: `site-ending-${st.id}-${dayKey(Date.now())}`,
        type: 'site_ending',
        title: st.plan === 'starter' ? `${st.app_name}: free month ending` : `${st.app_name} renews soon`,
        message: st.plan === 'starter' ? `About ${daysLeft} day${daysLeft === 1 ? '' : 's'} left — upgrade to Pro to keep it online.` : `Renews for ${config.sites.proCoins} hosting coins in about ${daysLeft} day${daysLeft === 1 ? '' : 's'}.`,
        created_at: String(Date.now()),
      });
    }
  }

  items.sort((a, b) => Number(b.created_at) - Number(a.created_at));
  return items.slice(0, FEED_LIMIT);
}
