// Web hosting. A user continues with GitHub, picks one of their public
// repos (it must have an app.json — that's what Heroku reads to build
// it), names the site, and gets a live URL. Same Heroku pool as bots.
//
// Plans:
//   Starter — first month free, once per GitHub account. Does not renew:
//             after it the site is paused until the owner upgrades.
//   Pro     — config.sites.proCoins HOSTING coins per month (50 HC ≈ $5); 2
//             months can be prepaid (100 HC ≈ $10). Renews monthly.
// Hosting coins are their own wallet (bot coins / JC are separate).
// Not enough hosting coins? "Pay with MiniPay" opens the platform's normal manual
// MiniPay payment for exactly that amount; once approved the coins land
// in the balance and the plan can be bought.
// A site that can't be paid is paused, never deleted.

import express, { type Request, type Response } from 'express';
import crypto from 'crypto';
import { Readable } from 'stream';
import rateLimit from 'express-rate-limit';
import * as db from '../db';
import config from '../config';
import * as heroku from '../services/heroku';
import * as githubAuth from '../services/githubAuth';
import * as sitesService from '../services/sites';
import * as paystack from '../services/paystack';
import * as siteDeploys from '../services/siteDeploys';
import { checkAppNameAvailable } from '../services/appName';
import { normalizeAppName, validateAppName, NAME_TAKEN_MESSAGE } from '../services/appNameRules';
import { formatDuration } from '../services/runtime';
import { requireAuth } from '../middleware/auth';
import type { User, Site } from '../types';

const router = express.Router();
const DAY_MS = 24 * 3600_000;

const payLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 10, standardHeaders: true, legacyHeaders: false });

function flash(req: Request, type: 'success' | 'error', message: string): void {
  req.session.flash = { type, message };
}

type Handler = (req: Request, res: Response) => Promise<unknown>;

function safe(fallbackPath: string | ((req: Request) => string), handler: Handler) {
  return async (req: Request, res: Response) => {
    try {
      await handler(req, res);
    } catch (err) {
      console.error(`[web-hosting] ${req.method} ${req.path} failed:`, err);
      flash(req, 'error', 'Something went wrong on our end — please try again.');
      res.redirect(typeof fallbackPath === 'function' ? fallbackPath(req) : fallbackPath);
    }
  };
}

async function loadOwnedSite(req: Request, res: Response): Promise<Site | null> {
  const user = req.user as User;
  const site = await db.getSiteById(req.params.id);
  if (!site || site.user_id !== user.id) {
    res.status(404).render('404', { title: 'Not found' });
    return null;
  }
  return site;
}

function describeBilling(site: Site) {
  const paidUntil = site.paid_until ? Number(site.paid_until) : null;
  if (!paidUntil) return null;
  const left = Math.max(0, paidUntil - Date.now());
  return {
    paidUntil,
    leftLabel: formatDuration(left),
    isFree: site.plan === 'starter',
    expired: left === 0,
  };
}

/** The free month is for first-time GitHub accounts only. */
async function freeEligible(user: User, githubLogin: string): Promise<boolean> {
  if (!githubLogin) return !(await db.hasUsedFreeTrial(user.id, ''));
  return !(await db.hasUsedFreeTrial(user.id, githubLogin));
}

// ── Landing + my sites ───────────────────────────────────

router.get('/web-hosting', requireAuth, safe('/dashboard', async (req, res) => {
  const user = req.user as User;
  const githubLogin = req.session.githubToken ? req.session.githubLogin || '' : '';
  const rawSites = await Promise.all((await db.listSitesForUser(user.id)).map((s) => siteDeploys.ensureSiteUrl(s)));
  const sites = rawSites.map((s) => ({ ...s, billing: describeBilling(s) }));
  res.render('web-hosting', {
    title: 'Web Hosting',
    sites,
    plans: sitesService.getPlans(await freeEligible(user, githubLogin)),
    githubEnabled: githubAuth.isConfigured(),
    githubLogin,
    cfg: config.sites,
  });
}));

router.get('/web-hosting/connect', requireAuth, (req: Request, res: Response) => {
  if (!githubAuth.isConfigured()) {
    flash(req, 'error', 'GitHub sign-in is not set up yet.');
    return res.redirect('/web-hosting');
  }
  res.redirect(githubAuth.buildAuthorizeUrl('', 'sites'));
});

router.post('/web-hosting/disconnect', requireAuth, (req: Request, res: Response) => {
  delete req.session.githubToken;
  delete req.session.githubLogin;
  flash(req, 'success', 'GitHub disconnected.');
  res.redirect('/web-hosting');
});

// ── Pick a repo ──────────────────────────────────────────

router.get('/web-hosting/new', requireAuth, safe('/web-hosting', async (req, res) => {
  const user = req.user as User;
  const token = req.session.githubToken;
  if (!token) return res.redirect('/web-hosting/connect');
  const githubLogin = req.session.githubLogin || '';

  let repos: sitesService.GithubRepo[] = [];
  let loadError = '';
  try {
    repos = await sitesService.listPublicRepos(token);
  } catch (err: any) {
    console.error('[web-hosting] repo list failed:', err.message);
    loadError = 'Could not load your repositories from GitHub. Try reconnecting.';
  }
  res.render('web-hosting-new', {
    title: 'Host a site',
    repos,
    loadError,
    githubLogin,
    plans: sitesService.getPlans(await freeEligible(user, githubLogin)),
    cfg: config.sites,
    staticJson: sitesService.STATIC_JSON_TEMPLATE,
    paystackReady: paystack.isConfigured(),
  });
}));

// "Check again" after the user adds app.json to their repo.
router.post('/web-hosting/recheck', requireAuth, safe('/web-hosting/new', async (req, res) => {
  const owner = String(req.body.owner || '').trim();
  const repo = String(req.body.repo || '').trim();
  const token = req.session.githubToken;
  const login = req.session.githubLogin;
  if (!token || !login) return res.redirect('/web-hosting/connect');
  const verified = await sitesService.verifyOwnedPublicRepo(token, login, owner, repo);
  if (!verified.ok) {
    flash(req, 'error', verified.message);
    return res.redirect('/web-hosting/new');
  }
  sitesService.forgetAppJson(owner, repo, verified.branch);
  if (await sitesService.repoHasAppJson(owner, repo, verified.branch)) {
    flash(req, 'success', `Found app.json in ${owner}/${repo} — you can host it now.`);
  } else {
    flash(req, 'error', `Still no app.json at the root of ${owner}/${repo} (branch "${verified.branch}"). Commit it, wait a few seconds, and check again.`);
  }
  res.redirect(`/web-hosting/new#repo-${encodeURIComponent(repo)}`);
}));

router.post('/web-hosting/deploy', requireAuth, safe('/web-hosting/new', async (req, res) => {
  const user = req.user as User;
  const token = req.session.githubToken;
  const login = req.session.githubLogin;
  if (!token || !login) return res.redirect('/web-hosting/connect');

  const owner = String(req.body.owner || '').trim();
  const repo = String(req.body.repo || '').trim();
  const plan = sitesService.findPlan(String(req.body.plan || 'starter'));
  if (!plan) {
    flash(req, 'error', 'Pick a plan.');
    return res.redirect('/web-hosting/new');
  }
  if (!owner || !repo) {
    flash(req, 'error', 'Pick a repository first.');
    return res.redirect('/web-hosting/new');
  }

  if ((await db.countLiveSitesForUser(user.id)) >= config.sites.maxPerUser) {
    flash(req, 'error', `You can host up to ${config.sites.maxPerUser} sites. Delete one to add another.`);
    return res.redirect('/web-hosting');
  }

  const verified = await sitesService.verifyOwnedPublicRepo(token, login, owner, repo);
  if (!verified.ok) {
    flash(req, 'error', verified.message);
    return res.redirect('/web-hosting/new');
  }
  const branch = verified.branch;

  if (!(await sitesService.repoHasAppJson(owner, repo, branch))) {
    flash(req, 'error', `${owner}/${repo} needs an app.json at its root on "${branch}" first. Tap the repo in the list to get a ready-made one, add it on GitHub, then check again.`);
    return res.redirect(`/web-hosting/new#repo-${encodeURIComponent(repo)}`);
  }

  const appName = normalizeAppName(req.body.app_name);
  const format = validateAppName(appName);
  if (!format.valid) {
    flash(req, 'error', format.message);
    return res.redirect('/web-hosting/new');
  }

  const account = await db.pickAvailableHerokuAccount();
  const apiKey = account ? account.api_key : config.heroku.apiKey;
  if (!apiKey) {
    flash(req, 'error', 'Hosting is not connected to a deploy account yet — try again later.');
    return res.redirect('/web-hosting/new');
  }
  const nameCheck = await checkAppNameAvailable(appName, apiKey);
  if (!nameCheck.available) {
    flash(req, 'error', nameCheck.message);
    return res.redirect('/web-hosting/new');
  }

  // Take payment (or claim the free month) BEFORE touching Heroku, and
  // give it back on any failure below.
  const isFree = plan.id === 'starter';
  if (isFree) {
    if (!(await db.claimFreeTrial(user.id, login))) {
      flash(req, 'error', 'The free month has already been used on this account — choose a Pro plan.');
      return res.redirect('/web-hosting/new');
    }
  }
  // Paid from the hosting wallet; remember what was taken so a refund
  // goes back to it.
  const spent = isFree ? null : await db.spendForHosting(user.id, plan.coins);
  if (!isFree && !spent) {
    flash(req, 'error', `${plan.name} costs ${plan.coins} coins (about $${plan.usd}) — you have ${user.hosting_coins} hosting coins. Buy more with MiniPay below.`);
    return res.redirect('/web-hosting/new');
  }
  const undoPayment = async () => {
    if (isFree) await db.releaseFreeTrial(user.id);
    else if (spent) await db.refundForHosting(user.id, spent.fromHosting, spent.fromJc);
  };

  let site: Site;
  try {
    site = await db.createSite({
      userId: user.id, githubOwner: owner, githubRepo: repo, branch, appName, plan: isFree ? 'starter' : 'pro',
      herokuAccountId: account ? account.id : null, coinsCharged: plan.coins,
      hostingCoinsCharged: spent ? spent.fromHosting : 0,
    });
  } catch (err) {
    await undoPayment();
    if (db.isUniqueViolation(err)) {
      flash(req, 'error', NAME_TAKEN_MESSAGE);
      return res.redirect('/web-hosting/new');
    }
    throw err;
  }

  try {
    const setup = await heroku.createAppSetup(apiKey, {
      sourceBlobUrl: sitesService.tarballUrl(owner, repo, branch),
      appName,
      env: {},
    });
    await db.attachSiteSetup(site.id, setup.id, setup.app?.name || appName).catch((err) => {
      console.error(`[web-hosting] Heroku accepted app-setup ${setup.id} for site ${site.id} but saving it failed:`, err);
    });
  } catch (err: any) {
    await db.deleteSite(site.id);
    await undoPayment();
    flash(req, 'error', heroku.isNameTakenError(err) ? NAME_TAKEN_MESSAGE : `We couldn't start the deploy: ${err.message}`);
    return res.redirect('/web-hosting/new');
  }
  res.redirect(`/web-hosting/site/${site.id}`);
}));

// ── Pay for a plan with MiniPay ──────────────────────────
// Opens the platform's normal manual MiniPay payment for the plan's JC
// (priced at the plan's USD). An admin approves it, the coins arrive,
// and the user buys the plan with them.

router.post('/web-hosting/minipay', requireAuth, payLimiter, safe('/web-hosting', async (req, res) => {
  const user = req.user as User;
  const plan = sitesService.findPlan(String(req.body.plan || ''));
  if (!plan || plan.coins <= 0) {
    flash(req, 'error', 'Choose a Pro plan to pay for.');
    return res.redirect('/web-hosting');
  }
  const payment = await db.createPayment({
    userId: user.id,
    reference: `JX-HC-${crypto.randomBytes(3).toString('hex').toUpperCase()}`, // credits the HOSTING wallet when approved
    coins: plan.coins,
    amountUgx: Math.round(plan.usd * config.sites.usdToUgx),
  });
  await db.updatePaymentStatus(payment.id, { status: 'pending', provider: 'minipay-manual' });
  res.redirect(`/topup/status/${payment.id}`);
}));

// ── Status page + poll + deploy logs ─────────────────────

router.get('/web-hosting/site/:id', requireAuth, safe('/web-hosting', async (req, res) => {
  const loaded = await loadOwnedSite(req, res);
  if (!loaded) return;
  const site = await siteDeploys.ensureSiteUrl(loaded);
  res.render('web-hosting-site', { title: site.app_name, site, billing: describeBilling(site), cfg: config.sites });
}));

router.get('/api/web-hosting/site/:id', requireAuth, async (req: Request, res: Response) => {
  const user = req.user as User;
  const site = await db.getSiteById(req.params.id);
  if (!site || site.user_id !== user.id) return res.status(404).json({ error: 'Not found' });

  // The same finaliser the background watcher uses, so the result is
  // identical whether or not this page is open.
  const buildId = await siteDeploys.finalizePendingSite(site);
  const fresh = await siteDeploys.ensureSiteUrl((await db.getSiteById(site.id)) as Site);
  res.json({ status: fresh!.status, url: fresh!.heroku_app_url, failureMessage: fresh!.failure_message, buildId });
});

// Live build output (npm install, build errors…) piped straight to the
// browser, like the bot deploy page does.
router.get('/api/web-hosting/build-log/:id/:buildId', requireAuth, async (req: Request, res: Response) => {
  const user = req.user as User;
  const site = await db.getSiteById(req.params.id);
  if (!site || site.user_id !== user.id) return res.status(404).json({ error: 'Not found' });
  try {
    const apiKey = await db.resolveHerokuApiKeyById(site.heroku_account_id);
    if (!apiKey) throw new Error('No deploy account linked to this site');
    const build = await heroku.getBuild(apiKey, site.app_name, req.params.buildId);
    if (!build.output_stream_url) throw new Error('Build log is not available yet');
    const upstream = await fetch(build.output_stream_url);
    if (!upstream.body) throw new Error('No build log stream returned');
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    res.flushHeaders();
    Readable.fromWeb(upstream.body as any).pipe(res);
  } catch (err: any) {
    res.status(500).end(`\n[host] Couldn't load build output: ${err.message}\n`);
  }
});

// ── Runtime logs (errors from the site itself) ───────────

const lastLogFetch = new Map<number, number>();
const LOG_MIN_GAP_MS = 2500;
const LOGGABLE = ['succeeded', 'stopped'];

router.get('/web-hosting/site/:id/logs', requireAuth, safe('/web-hosting', async (req, res) => {
  const site = await loadOwnedSite(req, res);
  if (!site) return;
  if (!LOGGABLE.includes(site.status)) {
    flash(req, 'error', 'Logs are available once the site has been built.');
    return res.redirect(`/web-hosting/site/${site.id}`);
  }
  res.render('web-hosting-logs', { title: `Logs — ${site.app_name}`, site });
}));

router.get('/web-hosting/site/:id/logs.json', requireAuth, async (req: Request, res: Response) => {
  try {
    const user = req.user as User;
    const site = await db.getSiteById(req.params.id);
    if (!site || site.user_id !== user.id || !LOGGABLE.includes(site.status)) return res.status(404).json({ error: 'Not found' });
    if (Date.now() - (lastLogFetch.get(user.id) || 0) < LOG_MIN_GAP_MS) return res.status(429).json({ error: 'Slow down a little.' });
    lastLogFetch.set(user.id, Date.now());

    const apiKey = await db.resolveHerokuApiKeyById(site.heroku_account_id);
    if (!apiKey) throw new Error('No Heroku key for this site.');
    const lines = Math.min(500, Math.max(20, parseInt(String(req.query.lines || ''), 10) || 200));
    res.json({ logs: await heroku.fetchRecentLogs(apiKey, site.app_name, lines), fetchedAt: Date.now() });
  } catch (err: any) {
    console.error('[web-hosting] logs failed:', err.message);
    res.status(502).json({ error: 'Could not load logs right now — the site may still be starting.' });
  }
});

// ── Actions ──────────────────────────────────────────────

router.post('/web-hosting/site/:id/stop', requireAuth, safe('/web-hosting', async (req, res) => {
  const site = await loadOwnedSite(req, res);
  if (!site) return;
  const apiKey = await db.resolveHerokuApiKeyById(site.heroku_account_id);
  if (apiKey) await heroku.scaleWebDyno(apiKey, site.app_name, 0);
  await db.updateSiteStatus(site.id, { status: 'stopped', failureMessage: 'Stopped by you.' });
  flash(req, 'success', `${site.app_name} stopped.`);
  res.redirect('/web-hosting');
}));

router.post('/web-hosting/site/:id/resume', requireAuth, safe('/web-hosting', async (req, res) => {
  const user = req.user as User;
  const site = await loadOwnedSite(req, res);
  if (!site) return;

  const expired = !site.paid_until || Number(site.paid_until) <= Date.now();
  if (site.plan === 'starter' && expired) {
    flash(req, 'error', 'Your free month has ended — upgrade to Pro to bring this site back online.');
    return res.redirect('/web-hosting');
  }

  // A Pro site whose paid period ended while it was stopped starts a new month.
  let paidUntil = Number(site.paid_until || 0);
  let charged: { fromHosting: number; fromJc: number } | null = null;
  if (expired) {
    charged = await db.spendForHosting(user.id, config.sites.proCoins);
    if (!charged) {
      flash(req, 'error', `Resuming needs ${config.sites.proCoins} coins (about $${config.sites.proUsd}) for the next ${config.sites.periodDays} days — you have ${user.hosting_coins} hosting coins.`);
      return res.redirect('/web-hosting');
    }
    paidUntil = Date.now() + config.sites.periodDays * DAY_MS;
  }
  try {
    const apiKey = await db.resolveHerokuApiKeyById(site.heroku_account_id);
    await heroku.scaleWebDyno(apiKey as string, site.app_name, 1);
  } catch (err) {
    if (charged) await db.refundForHosting(user.id, charged.fromHosting, charged.fromJc);
    throw err;
  }
  await db.updateSiteStatus(site.id, { status: 'succeeded', paidUntil });
  if (charged) await db.upgradeSiteToPro(site.id, paidUntil, config.sites.proCoins, charged.fromHosting);
  flash(req, 'success', `${site.app_name} is starting back up.`);
  res.redirect('/web-hosting');
}));

// Starter -> Pro (or extend a Pro site). Charges JC, adds the months on
// top of whatever paid time is left, and brings a paused site back.
router.post('/web-hosting/site/:id/upgrade', requireAuth, safe('/web-hosting', async (req, res) => {
  const user = req.user as User;
  const site = await loadOwnedSite(req, res);
  if (!site) return;
  const plan = sitesService.findPlan(String(req.body.plan || ''));
  if (!plan || plan.coins <= 0) {
    flash(req, 'error', 'Choose a Pro plan.');
    return res.redirect('/web-hosting');
  }
  const spent = await db.spendForHosting(user.id, plan.coins);
  if (!spent) {
    flash(req, 'error', `${plan.name} costs ${plan.coins} coins (about $${plan.usd}) — you have ${user.hosting_coins} hosting coins. Buy more with MiniPay.`);
    return res.redirect('/web-hosting');
  }

  const now = Date.now();
  const remaining = Math.max(0, Number(site.paid_until || 0) - now);
  const paidUntil = now + remaining + plan.months * config.sites.periodDays * DAY_MS;
  try {
    if (site.status === 'stopped') {
      const apiKey = await db.resolveHerokuApiKeyById(site.heroku_account_id);
      await heroku.scaleWebDyno(apiKey as string, site.app_name, 1);
    }
  } catch (err) {
    await db.refundForHosting(user.id, spent.fromHosting, spent.fromJc);
    throw err;
  }
  await db.upgradeSiteToPro(site.id, paidUntil, plan.coins, spent.fromHosting);
  if (site.status === 'stopped') await db.updateSiteStatus(site.id, { status: 'succeeded' });
  flash(req, 'success', `${site.app_name} is on Pro for ${plan.months} more month${plan.months === 1 ? '' : 's'}.`);
  res.redirect('/web-hosting');
}));

router.post('/web-hosting/site/:id/redeploy', requireAuth, safe('/web-hosting', async (req, res) => {
  const site = await loadOwnedSite(req, res);
  if (!site) return;
  if (site.status !== 'succeeded') {
    flash(req, 'error', 'Only a running site can be rebuilt.');
    return res.redirect('/web-hosting');
  }
  const apiKey = await db.resolveHerokuApiKeyById(site.heroku_account_id);
  await heroku.createBuild(apiKey as string, site.app_name, sitesService.tarballUrl(site.github_owner, site.github_repo, site.branch));
  flash(req, 'success', `Rebuilding ${site.app_name} from the latest code on GitHub — watch it in Logs.`);
  res.redirect('/web-hosting');
}));

router.post('/web-hosting/site/:id/delete', requireAuth, safe('/web-hosting', async (req, res) => {
  const site = await loadOwnedSite(req, res);
  if (!site) return;
  const apiKey = await db.resolveHerokuApiKeyById(site.heroku_account_id);
  if (apiKey) {
    try {
      await heroku.deleteApp(apiKey, site.app_name);
    } catch (err: any) {
      if (err.status !== 404) {
        flash(req, 'error', `Could not delete the site: ${err.message}`);
        return res.redirect('/web-hosting');
      }
    }
  }
  await db.deleteSite(site.id);
  flash(req, 'success', `${site.app_name} deleted.`);
  res.redirect('/web-hosting');
}));

export default router;
