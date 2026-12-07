import express, { type Request, type Response } from 'express';
import * as db from '../db';
import config from '../config';
import * as settings from '../services/settings';
import * as marzpay from '../services/marzpay';
import * as marzCountries from '../services/marzCountries';
import * as paystack from '../services/paystack';
import { requireAuth } from '../middleware/auth';
import { getLevel } from '../services/levels';
import type { User } from '../types';

const router = express.Router();

function slotLimitFor(user: User | undefined): number {
  const s = settings.get();
  return s.maxBotsPerUser + (user && user.plan === 'premium' ? s.premiumBonusSlots : 0);
}

function flash(req: Request, type: 'success' | 'error', message: string): void {
  req.session.flash = { type, message };
}

type Handler = (req: Request, res: Response) => Promise<unknown>;

function safe(fallbackPath: string, handler: Handler) {
  return async (req: Request, res: Response) => {
    try {
      await handler(req, res);
    } catch (err) {
      console.error(`[dashboard] ${req.method} ${req.path} failed:`, err);
      flash(req, 'error', 'Something went wrong on our end — please try again.');
      res.redirect(fallbackPath);
    }
  };
}

router.get('/dashboard', requireAuth, safe('/login', async (req, res) => {
  const user = req.user as User;
  const s = settings.get();
  const deployments = await db.listDeploymentsForUser(user.id);
  const stats = await db.getDeploymentStatsForUser(user.id);
  const referralCount = await db.countReferrals(user.id);
  const referralLink = `${config.server.baseUrl}/register?ref=${user.referral_code}`;
  const level = getLevel({ activeDeployments: stats.active, referralCount });
  const claimWaitUntil = db.nextClaimAt(user, s.dailyClaimPeriodHours);

  const [payments, tickets] = await Promise.all([
    db.listPaymentsForUser(user.id, 20),
    db.listTicketsForUser(user.id),
  ]);
  const pendingPayments = payments.filter((p) => p.status === 'pending');
  const completedPayments = payments.filter((p) => p.status === 'completed');
  const openTickets = tickets.filter((t) => t.status === 'open');
  const renewalCost = user.plan === 'premium' ? s.premiumRenewalCostCoins : s.renewalCostCoins;

  // A short, real list of things actually worth this user's attention
  // right now — every item below maps to a genuine condition, nothing
  // invented just to fill space.
  const needsAttention: { icon: string; text: string; href: string }[] = [];
  if (pendingPayments.length) {
    needsAttention.push({
      icon: 'payment',
      text: `${pendingPayments.length} payment${pendingPayments.length === 1 ? '' : 's'} awaiting confirmation`,
      href: `/topup/status/${pendingPayments[0].id}`,
    });
  }
  if (stats.active > 0 && user.coins < renewalCost) {
    needsAttention.push({ icon: 'coins', text: 'Your JC balance is running low', href: '/topup' });
  }
  if (stats.inactive > 0) {
    needsAttention.push({
      icon: 'bot',
      text: `${stats.inactive} bot${stats.inactive === 1 ? '' : 's'} stopped`,
      href: '/my-bots',
    });
  }
  if (openTickets.length) {
    needsAttention.push({
      icon: 'ticket',
      text: `${openTickets.length} open support ticket${openTickets.length === 1 ? '' : 's'}`,
      href: '/support',
    });
  }

  res.render('dashboard', {
    title: 'Dashboard',
    deployments: deployments.slice(0, 5),
    stats,
    slotsUsed: stats.active + stats.pending,
    slotsTotal: slotLimitFor(user),
    referralCount,
    referralLink,
    referralBonus: s.referralBonusCoins,
    level,
    dailyClaimCoins: s.dailyClaimCoins,
    claimWaitUntil, // null = can claim now; timestamp = must wait until then
    paymentsTotal: payments.length,
    paymentsCompleted: completedPayments.length,
    paymentsPending: pendingPayments.length,
    openTicketsCount: openTickets.length,
    renewalCost,
    needsAttention,
    sites: (await db.listSitesForUser(user.id)).slice(0, 5),
    siteCount: (await db.countLiveSitesForUser(user.id)),
    packageUntil: db.hasPackageMonth(user) ? Number(user.premium_until) : null,
    freeBots: s.premiumFreeBots,
    deployCost: s.deployCostCoins,
    renewalHours: s.renewalPeriodHours,
    hosting: { freeDays: config.sites.freeDays, proCoins: config.sites.proCoins, proUsd: config.sites.proUsd },
  });
}));

// ── Activity: one timeline of everything the user did / that happened ──
router.get('/activity', requireAuth, safe('/dashboard', async (req, res) => {
  const user = req.user as User;
  const [deployments, payments, sites, wins] = await Promise.all([
    db.listDeploymentsForUser(user.id),
    db.listPaymentsForUser(user.id, 25),
    db.listSitesForUser(user.id),
    db.listGameWinsForUser(user.id, 10),
  ]);
  type Ev = { ts: number; kind: string; title: string; detail: string; href: string };
  const events: Ev[] = [];
  for (const d of deployments) {
    events.push({ ts: Number(d.created_at), kind: 'bot', title: `Deployed ${d.app_name}`, detail: `${d.bot_slug} · ${d.status}`, href: '/my-bots' });
  }
  for (const p of payments) {
    const hosting = String(p.reference).startsWith('JX-HC-');
    events.push({ ts: Number(p.created_at), kind: 'coins', title: hosting ? `Hosting coins purchase · ${p.coins} HC` : `Coin purchase · ${p.coins} JC`, detail: String(p.status), href: '/topup' });
  }
  for (const s of sites) {
    events.push({ ts: Number(s.created_at), kind: 'site', title: `Started hosting ${s.app_name}`, detail: `${s.github_owner}/${s.github_repo}`, href: `/web-hosting/site/${s.id}` });
    if (s.live_at) events.push({ ts: Number(s.live_at), kind: 'site', title: `${s.app_name} went live`, detail: s.heroku_app_url || '', href: `/web-hosting/site/${s.id}` });
  }
  for (const w of wins) {
    events.push({ ts: Number(w.finished_at), kind: 'game', title: w.reward > 0 ? `Won the race · +${w.reward} JC` : 'Won the race', detail: `${(w.time_ms / 1000).toFixed(1)}s`, href: '/game' });
  }
  events.sort((a, b) => b.ts - a.ts);
  res.render('activity', { title: 'Activity', events: events.slice(0, 40) });
}));

// ── Public status page: real checks, no marketing ──
let statusCache: { at: number; data: any } | null = null;
router.get('/status', async (_req: Request, res: Response) => {
  if (!statusCache || Date.now() - statusCache.at > 60_000) {
    const checks: { name: string; ok: boolean | null; note: string }[] = [];
    let counts = { users: 0, activeDeployments: 0 };
    try { counts = await db.getSiteStats(); checks.push({ name: 'Platform & database', ok: true, note: 'Responding' }); }
    catch { checks.push({ name: 'Platform & database', ok: false, note: 'Not responding' }); }
    try {
      const r = await fetch('https://status.heroku.com/api/v4/current-status', { signal: AbortSignal.timeout(4000) });
      const j: any = await r.json();
      const systems: { system: string; status: string }[] = j.status || [];
      const bad = systems.filter((s) => s.status !== 'green');
      checks.push({ name: 'Hosting provider (Heroku)', ok: bad.length === 0, note: bad.length ? `Issue reported: ${bad.map((b) => b.system).join(', ')}` : 'All systems green' });
    } catch {
      checks.push({ name: 'Hosting provider (Heroku)', ok: null, note: 'Could not check right now' });
    }
    statusCache = { at: Date.now(), data: { checks, counts, checkedAt: Date.now() } };
  }
  res.render('status', { title: 'Status', ...statusCache.data });
});

// "Start hosting": one place to choose between a bot and a website.
router.get('/host', requireAuth, (req: Request, res: Response) => {
  const s = settings.get();
  res.render('host', {
    title: 'Start hosting',
    deployCost: s.deployCostCoins,
    renewalCost: s.renewalCostCoins,
    renewalHours: s.renewalPeriodHours,
    claimCoins: s.dailyClaimCoins,
    freeBots: s.premiumFreeBots,
    packageDays: config.coins.packagePremiumDays,
    hosting: { freeDays: config.sites.freeDays, proCoins: config.sites.proCoins, proUsd: config.sites.proUsd },
  });
});

router.post('/dashboard/claim', requireAuth, safe('/dashboard', async (req, res) => {
  const user = req.user as User;
  const s = settings.get();
  const claimed = await db.claimDailyCoins(user.id, s.dailyClaimCoins, s.dailyClaimPeriodHours);
  if (claimed) {
    flash(req, 'success', `+${s.dailyClaimCoins} JC claimed! Come back in ${s.dailyClaimPeriodHours}h for more.`);
  } else {
    flash(req, 'error', "You've already claimed today — come back later.");
  }
  res.redirect('/dashboard');
}));

router.get('/topup', requireAuth, (req: Request, res: Response) => {
  const s = settings.get();
  res.render('topup', {
    title: 'Buy Coins',
    marzConfigured: marzpay.isConfigured(),
    marzUnderMaintenance: config.marzpay.underMaintenance,
    marz: marzCountries.pageData(config.coinPackages),
    packages: config.coinPackages,
    minipay: config.payments.minipay,
    supportEmail: config.payments.supportEmail,
    smallExpiryDays: s.smallPackageExpiryDays,
    largeExpiryDays: s.largePackageExpiryDays,
    deployCost: s.deployCostCoins,
    renewalCost: s.renewalCostCoins,
    renewalHours: s.renewalPeriodHours,
    claimCoins: s.dailyClaimCoins,
    freeBots: s.premiumFreeBots,
    packageDays: config.coins.packagePremiumDays,
    hostingPlans: [
      { id: 'pro1', coins: config.sites.proCoins, usd: config.sites.proUsd, label: '1 month', kes: paystack.kesForUsd(config.sites.proUsd) },
      { id: 'pro2', coins: config.sites.proCoins * 2, usd: config.sites.proUsd * 2, label: '2 months', kes: paystack.kesForUsd(config.sites.proUsd * 2) },
    ],
    paystackReady: paystack.isConfigured(),
    kesFor: Object.fromEntries(config.coinPackages.map((p) => [p.coins, paystack.kesForUsd(p.usd)])),
  });
});

export default router;
