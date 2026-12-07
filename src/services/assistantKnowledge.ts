import config from '../config';
import * as settings from './settings';
import * as botsService from './bots';
import * as db from '../db';
import { getLevel } from './levels';
import type { User } from '../types';

// The assistant's "training" is this text, injected into every prompt.
// It's built at request time from the same live values the site itself
// uses (admin-editable coin settings, real packages, the actual bot
// catalog), so it can't drift out of date when an admin changes a price.
//
// Keep it compact: the upstream API takes the whole prompt in a GET URL,
// and long URLs get rejected by proxies (~8KB). Every line here costs
// URL budget — add facts sparingly.

export async function buildKnowledge(siteName: string): Promise<string> {
  const s = settings.get();

  let botLines = '';
  try {
    const bots = await botsService.listBots();
    botLines = bots
      .filter((b) => !b.banned && b.available)
      .slice(0, 12)
      .map((b) => `- ${b.name} (${b.costCoins} JC)${b.tagline ? ': ' + String(b.tagline).slice(0, 60) : ''}`)
      .join('\n');
  } catch {
    // Catalog lookup failing shouldn't take the assistant down with it.
  }

  const packages = config.coinPackages
    .map((p) => `${p.coins} JC = $${p.usd}`)
    .join(', ');

  return [
    `FACTS ABOUT ${siteName} (answer only from these; never invent prices, features or policies):`,
    `What it is: a platform where users deploy WhatsApp bots. Currency is JC (coins).`,
    `Coins: new accounts get ${s.starterCoins} JC (expires after ${s.starterCoinsExpiryDays} days if unused). Referral: both the referrer and the new user get ${s.referralBonusCoins} JC. Kenya: buyers can pay in KSh with M-Pesa or card (Paystack) on the Buy Coins page — coins are credited automatically once Paystack confirms. Other options: MiniPay (manual, admin-reviewed). Daily claim: ${s.dailyClaimCoins} JC every ${s.dailyClaimPeriodHours}h from the Dashboard — that equals one bot's renewal (${s.renewalCostCoins} JC), so claiming daily keeps one bot online for free.`,
    `Hosting coins (HC) are a separate wallet used only for Web Hosting. Websites get a free first month for new GitHub accounts; Pro costs ${config.sites.proCoins} HC (about $${config.sites.proUsd}) per month, or ${config.sites.proCoins * 2} HC (about $${config.sites.proUsd * 2}) for 2 months. Buy HC on the Buy Coins page (MiniPay).`,
    `Costs: deploying a bot costs ${s.deployCostCoins} JC. A running bot then costs ${s.renewalCostCoins} JC every ${s.renewalPeriodHours}h to stay running (premium users pay ${s.premiumRenewalCostCoins} JC). If coins run out the bot stops; add coins and resume it from My Bots.`,
    `Limits: up to ${s.maxBotsPerUser} bots per user (premium gets ${s.premiumBonusSlots} extra slots).`,
    `Buying coins: Buy Coins page, packages: ${packages}. Paid by mobile money (MiniPay). Some payments are confirmed manually and can take a while; if a payment is stuck, open a Support ticket. Every package starts a ${config.coins.packagePremiumDays}-day package month: the first ${s.premiumFreeBots} bots renew with no coin deduction, and the purchased coins last that long. Renew a package when the month ends.`,
    `Levels: Starter, Bronze (3 pts), Silver (10), Gold (25), Platinum (50). Points = active deployments x2 + referrals.`,
    `Deploying: Deploy Bot > pick a bot > choose an app name (lowercase letters, numbers, hyphens, 3-30 chars) > fill the fields (most bots need a SESSION_ID from the bot's pairing site, linked on the deploy page) > Deploy. Manage it from My Bots: open, restart, stop, resume, edit session ID, redeploy, delete. Never share a session ID with anyone or in Community chat.`,
    botLines ? `Available bots:\n${botLines}` : '',
    `Other pages: Request a Bot (ask for a new bot to be added), Community (one public chat room), My Profile (username, password, profile picture up to 1.5MB, referral link), Support (open a ticket; replies appear there and by email), Developers and API Docs.`,
    `Rules: keep answers short and practical. If you don't know something or it needs a human (payment disputes, account problems), say so and point to the Support page. Do not discuss admin tools or internal details. Reply in the user's language.`,
  ]
    .filter(Boolean)
    .join('\n');
}

function formatWait(ms: number): string {
  const totalMinutes = Math.max(1, Math.round(ms / 60000));
  const h = Math.floor(totalMinutes / 60);
  const m = totalMinutes % 60;
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

// Live facts about the person asking, so "how many coins do I have?" gets a
// real answer. Deliberately limited to balances/counts/bot names — no email,
// no env values, no session IDs — because this text is sent to the
// third-party AI API as part of the prompt. Anything computed (runway,
// cooldowns) is precomputed here rather than left for the model to work out.
export async function buildUserContext(user: User): Promise<string> {
  try {
    const s = settings.get();
    const [deployments, stats, referralCount, payments, tickets] = await Promise.all([
      db.listDeploymentsForUser(user.id),
      db.getDeploymentStatsForUser(user.id),
      db.countReferrals(user.id),
      db.listPaymentsForUser(user.id, 20),
      db.listTicketsForUser(user.id),
    ]);

    const now = Date.now();
    const premium = user.plan === 'premium';
    const renewalCost = premium ? s.premiumRenewalCostCoins : s.renewalCostCoins;
    const slotLimit = s.maxBotsPerUser + (premium ? s.premiumBonusSlots : 0);
    const level = getLevel({ activeDeployments: stats.active, referralCount });

    const lines: string[] = [
      `THIS USER'S ACCOUNT (live data; use it to answer questions about their own account. If something isn't listed here, tell them to check the Dashboard):`,
    ];

    let balance = `Balance: ${user.coins} JC`;
    const expiresAt = user.coins_expire_at ? Number(user.coins_expire_at) : 0;
    if (expiresAt > now && user.coins > 0) {
      balance += ` (these coins expire on ${new Date(expiresAt).toISOString().slice(0, 10)})`;
    }
    lines.push(balance);
    lines.push(`Plan: ${premium ? 'premium' : 'standard'}. Level: ${level.name}${level.next ? ` (${level.next.pointsNeeded} more points to ${level.next.name})` : ' (top level)'}.`);
    lines.push(`Bots: ${stats.total} total (${stats.active} running, ${stats.inactive} stopped or failed, ${stats.pending} pending). Slots used: ${stats.total}/${slotLimit}.`);

    if (stats.active > 0) {
      const perPeriod = stats.active * renewalCost;
      const periods = user.coins / perPeriod;
      const days = (periods * s.renewalPeriodHours) / 24;
      lines.push(`Running cost: ${stats.active} running bot(s) x ${renewalCost} JC per ${s.renewalPeriodHours}h = ${perPeriod} JC per ${s.renewalPeriodHours}h. At that rate the balance lasts about ${days >= 1 ? days.toFixed(1) + ' days' : Math.floor(periods * s.renewalPeriodHours) + ' hours'}.`);
    }

    const claimAt = db.nextClaimAt(user, s.dailyClaimPeriodHours);
    lines.push(`Daily claim (${s.dailyClaimCoins} JC): ${claimAt ? 'available in ' + formatWait(claimAt - now) : 'available now'}.`);
    lines.push(`Referrals: ${referralCount} referred, ${user.referral_coins_earned} JC earned from referrals. Their referral link is on the My Profile page.`);

    const pending = payments.filter((p) => p.status === 'pending').length;
    const openTickets = tickets.filter((t) => t.status === 'open').length;
    lines.push(`Pending payments: ${pending}. Open support tickets: ${openTickets}.`);

    const botList = deployments
      .slice(0, 6)
      .map((d) => `${d.app_name} (${d.bot_slug}, ${d.status === 'succeeded' ? 'running' : d.status})`)
      .join('; ');
    if (botList) lines.push(`Their bots: ${botList}${deployments.length > 6 ? `; +${deployments.length - 6} more` : ''}.`);

    return lines.join('\n');
  } catch (err) {
    console.error('[assistant] could not build user context:', err);
    return '';
  }
}
