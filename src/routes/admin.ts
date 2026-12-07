import express, { type Request, type Response } from 'express';
import * as db from '../db';
import config from '../config';
import * as settings from '../services/settings';
import * as heroku from '../services/heroku';
import * as mailer from '../services/mailer';
import * as botsService from '../services/bots';
import * as devsService from '../services/devs';
import * as notifications from '../services/notifications';
import * as importOldDb from '../services/importOldDb';
import { describeTarget } from '../services/dbConnect';
import multer from 'multer';
import { requireAuth, requireAdmin } from '../middleware/auth';
import { getLevel } from '../services/levels';
import type { User, DevEntry } from '../types';

const router = express.Router();

const USERS_PER_PAGE = 25;
const TICKETS_PER_PAGE = 25;
const DEPLOYMENTS_PER_PAGE = 25;
const BOT_REQUESTS_PER_PAGE = 25;
const PAYMENTS_PER_PAGE = 25;
const ACCENTS = ['coral', 'teal', 'blue', 'gold'];
const CSS_CLASSES = ['b1', 'b2', 'b3', 'b4'];

// Same check as botRequests.ts does at submission time. Re-checked here
// because a repo can lose its app.json (or never have had a valid one,
// if the request predates that check) between request and approval —
// this is the last gate before a bot goes live in the catalog and real
// users start spending coins deploying it.
async function repoHasAppJson(owner: string, repo: string, branch: string): Promise<boolean> {
  try {
    const res = await fetch(
      `https://raw.githubusercontent.com/${owner}/${repo}/${branch}/app.json`,
      { signal: AbortSignal.timeout(8000) }
    );
    if (!res.ok) return false;
    await res.json();
    return true;
  } catch {
    return false;
  }
}

router.use('/admin', requireAuth, requireAdmin);

function flash(req: Request, type: 'success' | 'error', message: string): void {
  req.session.flash = { type, message };
}

type Handler = (req: Request, res: Response) => Promise<unknown>;

function safe(fallbackPath: string | ((req: Request) => string), handler: Handler) {
  return async (req: Request, res: Response) => {
    try {
      await handler(req, res);
    } catch (err) {
      console.error(`[admin] ${req.method} ${req.path} failed:`, err);
      flash(req, 'error', 'Something went wrong on our end — please try again.');
      res.redirect(typeof fallbackPath === 'function' ? fallbackPath(req) : fallbackPath);
    }
  };
}

router.get('/admin', safe('/dashboard', async (req, res) => {
  let lookup: any = null;
  const email = String(req.query.email || '').trim();
  if (email) {
    const found = await db.getUserByEmail(email);
    if (found) {
      const referralCount = await db.countReferrals(found.id);
      const deployStats = await db.getDeploymentStatsForUser(found.id);
      lookup = {
        ...found,
        referralCount,
        deployStats,
        level: getLevel({ activeDeployments: deployStats.active, referralCount }),
      };
    }
  }
  res.render('admin', { title: 'Admin', searchedEmail: email, lookup });
}));

router.post('/admin/add-coins', safe('/admin', async (req, res) => {
  const email = String(req.body.email || '').trim();
  const amount = parseInt(req.body.amount, 10);
  const expiry = String(req.body.expiry || 'none'); // 'none' | 'small' | 'large'

  if (!email || !Number.isFinite(amount) || amount === 0) {
    flash(req, 'error', 'Enter a valid email and a non-zero coin amount.');
    return res.redirect(`/admin?email=${encodeURIComponent(email)}`);
  }

  const user = await db.getUserByEmail(email);
  if (!user) {
    flash(req, 'error', 'No user with that email.');
    return res.redirect('/admin');
  }

  if (amount > 0 && expiry === 'small') {
    await db.addCoinsWithExpiry(user.id, amount, settings.get().smallPackageExpiryDays);
  } else if (amount > 0 && expiry === 'large') {
    await db.addCoinsWithExpiry(user.id, amount, settings.get().largePackageExpiryDays);
  } else {
    await db.addCoins(user.id, amount);
  }
  // Surfaced in the user's notification bell next time they load a page
  // (see services/notifications.ts) — RAM-only, no DB row for this one.
  notifications.recordAdminCoinAdjustment(user, amount);

  flash(req, 'success', `${amount > 0 ? 'Added' : 'Removed'} ${Math.abs(amount)} JC ${amount > 0 ? 'to' : 'from'} ${email}.`);
  res.redirect(`/admin?email=${encodeURIComponent(email)}`);
}));

// "Pro coins": a separate balance for Web hosting only (never expires).
// Spent before JC when someone buys or renews a Pro site.
router.post('/admin/add-hosting-coins', safe('/admin', async (req, res) => {
  const email = String(req.body.email || '').trim();
  const amount = parseInt(req.body.amount, 10);
  if (!email || !Number.isFinite(amount) || amount === 0) {
    flash(req, 'error', 'Enter a valid email and a non-zero amount.');
    return res.redirect(`/admin?email=${encodeURIComponent(email)}`);
  }
  const user = await db.getUserByEmail(email);
  if (!user) {
    flash(req, 'error', 'No user with that email.');
    return res.redirect('/admin');
  }
  await db.addHostingCoins(user.id, amount);
  notifications.notifyHostingCoinsGranted(user, amount).catch((e) => console.error('[admin] hosting coins email failed:', e));
  flash(req, 'success', `${amount > 0 ? 'Gave' : 'Removed'} ${Math.abs(amount)} Pro coins ${amount > 0 ? 'to' : 'from'} ${email}.`);
  res.redirect(`/admin?email=${encodeURIComponent(email)}`);
}));

// Promote a normal user to admin, or demote an admin back to a normal
// user. A safety rail stops the last admin account from demoting itself
// with nobody left to reverse it.
router.post('/admin/set-role', safe('/admin', async (req, res) => {
  const actingAdmin = req.user as User;
  const email = String(req.body.email || '').trim();
  const makeAdmin = req.body.role === 'admin';

  const user = await db.getUserByEmail(email);
  if (!user) {
    flash(req, 'error', 'No user with that email.');
    return res.redirect('/admin');
  }

  if (!makeAdmin && user.id === actingAdmin.id) {
    flash(req, 'error', "You can't demote your own account.");
    return res.redirect(`/admin?email=${encodeURIComponent(email)}`);
  }

  await db.setAdmin(user.id, makeAdmin);
  flash(req, 'success', `${email} is now ${makeAdmin ? 'an admin' : 'a normal user'}.`);
  res.redirect(req.body.from === 'users' ? '/admin/users' : `/admin?email=${encodeURIComponent(email)}`);
}));

router.post('/admin/set-ban', safe('/admin', async (req, res) => {
  const actingAdmin = req.user as User;
  const email = String(req.body.email || '').trim();
  const banned = req.body.banned === 'true';

  const user = await db.getUserByEmail(email);
  if (!user) {
    flash(req, 'error', 'No user with that email.');
    return res.redirect('/admin');
  }

  if (banned && user.id === actingAdmin.id) {
    flash(req, 'error', "You can't ban your own account.");
    return res.redirect(`/admin?email=${encodeURIComponent(email)}`);
  }
  if (banned && user.is_admin) {
    flash(req, 'error', 'Demote this admin before banning them.');
    return res.redirect(req.body.from === 'users' ? '/admin/users' : `/admin?email=${encodeURIComponent(email)}`);
  }

  await db.setBanned(user.id, banned);
  flash(req, banned ? 'error' : 'success', `${email} has been ${banned ? 'banned' : 'unbanned'}.`);
  res.redirect(req.body.from === 'users' ? '/admin/users' : `/admin?email=${encodeURIComponent(email)}`);
}));

// Toggle premium plan — reuses the existing (previously unused) `plan`
// column rather than adding a new one.
router.post('/admin/set-plan', safe('/admin', async (req, res) => {
  const email = String(req.body.email || '').trim();
  const plan = req.body.plan === 'premium' ? 'premium' : 'none';

  const user = await db.getUserByEmail(email);
  if (!user) {
    flash(req, 'error', 'No user with that email.');
    return res.redirect('/admin');
  }

  await db.setPlan(user.id, plan);
  flash(req, 'success', `${email} is now on the ${plan === 'premium' ? 'Premium' : 'standard'} plan.`);
  res.redirect(req.body.from === 'users' ? '/admin/users' : `/admin?email=${encodeURIComponent(email)}`);
}));

// Blue check in community chat. Deliberately manual: only people an admin
// has chosen to vouch for get one.
router.post('/admin/set-badge', safe('/admin', async (req, res) => {
  const email = String(req.body.email || '').trim();
  const on = req.body.badge === 'true';

  const user = await db.getUserByEmail(email);
  if (!user) {
    flash(req, 'error', 'No user with that email.');
    return res.redirect('/admin');
  }

  await db.setBadgeVerified(user.id, on);
  flash(req, 'success', `${email} ${on ? 'now has' : 'no longer has'} the verified badge.`);
  res.redirect(req.body.from === 'users' ? '/admin/users' : `/admin?email=${encodeURIComponent(email)}`);
}));

router.get('/admin/users', safe('/dashboard', async (req, res) => {
  const search = String(req.query.q || '').trim();
  const page = Math.max(1, parseInt(String(req.query.page || ''), 10) || 1);
  const offset = (page - 1) * USERS_PER_PAGE;

  const [users, total, statusCounts] = await Promise.all([
    db.listUsers({ search, limit: USERS_PER_PAGE, offset }),
    db.countAllUsers(search),
    db.getUserStatusCounts(),
  ]);

  res.render('admin-users', {
    title: 'All Users',
    users,
    search,
    page,
    totalPages: Math.max(1, Math.ceil(total / USERS_PER_PAGE)),
    total,
    statusCounts,
  });
}));

// ── Deployments (every bot deployed platform-wide) ───────

router.get('/admin/deployments', safe('/dashboard', async (req, res) => {
  const search = String(req.query.q || '').trim();
  const status = String(req.query.status || '').trim();
  const page = Math.max(1, parseInt(String(req.query.page || ''), 10) || 1);
  const offset = (page - 1) * DEPLOYMENTS_PER_PAGE;

  const [deployments, total, statusCounts] = await Promise.all([
    db.listAllDeployments({ search, status, limit: DEPLOYMENTS_PER_PAGE, offset }),
    db.countAllDeployments({ search, status }),
    db.getDeploymentStatusCounts(),
  ]);

  res.render('admin-deployments', {
    title: 'Deployments',
    deployments,
    search,
    status,
    page,
    totalPages: Math.max(1, Math.ceil(total / DEPLOYMENTS_PER_PAGE)),
    total,
    statusCounts,
  });
}));

router.post('/admin/deployments/:id/stop', safe('/admin/deployments', async (req, res) => {
  const deployment = await db.getDeploymentById(req.params.id);
  if (!deployment) {
    flash(req, 'error', 'That deployment no longer exists.');
    return res.redirect('/admin/deployments');
  }
  try {
    const apiKey = await db.resolveHerokuApiKey(deployment);
    await heroku.scaleWebDyno(apiKey as string, deployment.app_name, 0);
    await db.updateDeploymentStatus(deployment.id, { status: 'stopped', herokuAppUrl: deployment.heroku_app_url });
    flash(req, 'success', `${deployment.app_name} stopped.`);
  } catch (err: any) {
    flash(req, 'error', `Could not stop on Heroku: ${err.message}`);
  }
  res.redirect('/admin/deployments');
}));

router.post('/admin/deployments/:id/resume', safe('/admin/deployments', async (req, res) => {
  const deployment = await db.getDeploymentById(req.params.id);
  if (!deployment) {
    flash(req, 'error', 'That deployment no longer exists.');
    return res.redirect('/admin/deployments');
  }
  try {
    const apiKey = await db.resolveHerokuApiKey(deployment);
    await heroku.scaleWebDyno(apiKey as string, deployment.app_name, 1);
    await db.updateDeploymentStatus(deployment.id, { status: 'succeeded', herokuAppUrl: deployment.heroku_app_url });
    await db.touchDeploymentCharged(deployment.id);
    flash(req, 'success', `${deployment.app_name} is starting back up.`);
  } catch (err: any) {
    flash(req, 'error', `Could not resume on Heroku: ${err.message}`);
  }
  res.redirect('/admin/deployments');
}));

router.post('/admin/deployments/:id/delete', safe('/admin/deployments', async (req, res) => {
  const deployment = await db.getDeploymentById(req.params.id);
  if (!deployment) {
    flash(req, 'error', 'That deployment no longer exists.');
    return res.redirect('/admin/deployments');
  }
  try {
    const apiKey = await db.resolveHerokuApiKey(deployment);
    if (apiKey) await heroku.deleteApp(apiKey, deployment.app_name);
  } catch (err: any) {
    if (err.status !== 404) {
      flash(req, 'error', `Could not delete on Heroku: ${err.message}`);
      return res.redirect('/admin/deployments');
    }
  }
  await db.deleteDeployment(deployment.id);
  flash(req, 'success', `${deployment.app_name} deleted.`);
  res.redirect('/admin/deployments');
}));

// ── Payments (MarzPay automatic + manual MiniPay top-ups) ────
// MarzPay ones complete themselves via the webhook — what actually
// needs a human is the manual MiniPay flow (routes/payments.ts's
// /topup/minipay), which creates a 'pending' row with no way to verify
// itself. Reuses completePaymentAndCredit — the same atomic
// mark-completed-and-credit-once used by the webhook — so a payment
// can never be double-credited regardless of which path approves it.

router.get('/admin/payments', safe('/dashboard', async (req, res) => {
  const status = String(req.query.status || '').trim();
  const page = Math.max(1, parseInt(String(req.query.page || ''), 10) || 1);
  const offset = (page - 1) * PAYMENTS_PER_PAGE;

  const [payments, total, pendingCount] = await Promise.all([
    db.listAllPayments({ status, limit: PAYMENTS_PER_PAGE, offset }),
    db.countAllPayments({ status }),
    db.countAllPayments({ status: 'pending' }),
  ]);

  res.render('admin-payments', {
    title: 'Payments',
    payments,
    status,
    page,
    totalPages: Math.max(1, Math.ceil(total / PAYMENTS_PER_PAGE)),
    total,
    pendingCount,
  });
}));

router.post('/admin/payments/:id/approve', safe('/admin/payments', async (req, res) => {
  const payment = await db.getPaymentById(req.params.id);
  if (!payment) {
    flash(req, 'error', 'Payment not found.');
    return res.redirect('/admin/payments');
  }
  const result = await db.completePaymentAndCredit(payment.reference);
  if (!result.ok) {
    flash(req, 'error', `Could not approve — ${result.reason?.replace('_', ' ') || 'unknown error'}.`);
    return res.redirect('/admin/payments');
  }
  const buyer = await db.getUserById(payment.user_id);
  if (buyer) {
    notifications.notifyPaymentCompleted(buyer, payment).catch((err) => console.error('[admin] payment-completed email failed:', err));
  }
  flash(req, 'success', `Approved — ${payment.coins} JC credited.`);
  res.redirect('/admin/payments');
}));

router.post('/admin/payments/:id/reject', safe('/admin/payments', async (req, res) => {
  const payment = await db.getPaymentById(req.params.id);
  if (!payment || payment.status !== 'pending') {
    flash(req, 'error', 'That payment is no longer pending.');
    return res.redirect('/admin/payments');
  }
  const note = String(req.body.reason || '').trim() || 'Payment could not be verified.';
  await db.updatePaymentStatus(payment.id, { status: 'failed', failureMessage: note });
  flash(req, 'success', `Payment ${payment.reference} rejected.`);
  res.redirect('/admin/payments');
}));

// ── Heroku account pool ──────────────────────────────────

router.get('/admin/heroku', safe('/dashboard', async (req, res) => {
  const pool = await db.getHerokuPoolStats();
  res.render('admin-heroku', { title: 'Heroku Accounts', ...pool });
}));

router.post('/admin/heroku', safe('/admin/heroku', async (req, res) => {
  const label = String(req.body.label || '').trim();
  const apiKey = String(req.body.api_key || '').trim();
  const maxApps = Math.max(1, parseInt(req.body.max_apps, 10) || 10);

  if (!label || !apiKey) {
    flash(req, 'error', 'Give the account a label and its API key.');
    return res.redirect('/admin/heroku');
  }

  await db.createHerokuAccount({ label, apiKey, maxApps });
  flash(req, 'success', `Added "${label}" to the Heroku pool.`);
  res.redirect('/admin/heroku');
}));

router.post('/admin/heroku/:id/update', safe('/admin/heroku', async (req, res) => {
  const existing = await db.getHerokuAccountById(req.params.id);
  if (!existing) {
    flash(req, 'error', 'That account no longer exists.');
    return res.redirect('/admin/heroku');
  }
  const label = String(req.body.label || existing.label).trim();
  const apiKey = String(req.body.api_key || '').trim(); // blank = keep existing
  const maxApps = Math.max(1, parseInt(req.body.max_apps, 10) || existing.max_apps);
  const isActive = req.body.is_active === 'on';

  await db.updateHerokuAccount(existing.id, { label, apiKey, maxApps, isActive });
  flash(req, 'success', `Updated "${label}".`);
  res.redirect('/admin/heroku');
}));

router.post('/admin/heroku/:id/delete', safe('/admin/heroku', async (req, res) => {
  const existing = await db.getHerokuAccountById(req.params.id);
  if (existing) {
    await db.deleteHerokuAccount(existing.id);
    flash(req, 'success', `Removed "${existing.label}" from the pool.`);
  }
  res.redirect('/admin/heroku');
}));

router.post('/admin/heroku/:id/validate', safe('/admin/heroku', async (req, res) => {
  const existing = await db.getHerokuAccountById(req.params.id);
  if (!existing) {
    flash(req, 'error', 'That account no longer exists.');
    return res.redirect('/admin/heroku');
  }
  const result = await heroku.verifyApiKey(existing.api_key);
  if (result.valid) {
    flash(req, 'success', `"${existing.label}" is valid — authenticated as ${result.email}.`);
  } else {
    flash(req, 'error', `"${existing.label}" failed validation: ${result.error}`);
  }
  res.redirect('/admin/heroku');
}));

// ── Bot requests (community devs asking to add their bot) ────

router.get('/admin/bot-requests', safe('/dashboard', async (req, res) => {
  const status = String(req.query.status || '').trim();
  const page = Math.max(1, parseInt(String(req.query.page || ''), 10) || 1);
  const offset = (page - 1) * BOT_REQUESTS_PER_PAGE;

  const [requests, total, pendingCount] = await Promise.all([
    db.listBotRequests({ status, limit: BOT_REQUESTS_PER_PAGE, offset }),
    db.countBotRequests({ status }),
    db.countBotRequests({ status: 'pending' }),
  ]);

  res.render('admin-bot-requests', {
    title: 'Bot Requests',
    requests,
    status,
    page,
    totalPages: Math.max(1, Math.ceil(total / BOT_REQUESTS_PER_PAGE)),
    total,
    pendingCount,
  });
}));

router.post('/admin/bot-requests/:id/approve', safe('/admin/bot-requests', async (req, res) => {
  const request = await db.getBotRequestById(req.params.id);
  if (!request || request.status !== 'pending') {
    flash(req, 'error', 'That request is no longer pending.');
    return res.redirect('/admin/bot-requests');
  }

  const hasAppJson = await repoHasAppJson(request.owner, request.repo, request.branch);
  if (!hasAppJson) {
    flash(req, 'error', `Can't approve "${request.name}" — ${request.owner}/${request.repo} has no app.json on branch "${request.branch}". That's what Heroku reads to build it; without it every deploy will fail after coins are already charged. Ask the developer to add one, then re-check.`);
    return res.redirect('/admin/bot-requests');
  }

  const costCoins = Math.min(500, Math.max(1, parseInt(req.body.costCoins, 10) || request.cost_coins));
  const slug = await botsService.generateUniqueSlug(request.name);
  const catalogSize = (await botsService.listBots()).length;

  await db.createBot({
    slug,
    name: request.name,
    tagline: request.tagline,
    owner: request.owner,
    repo: request.repo,
    branch: request.branch,
    initial: request.name.trim().charAt(0).toUpperCase() || 'B',
    accent: ACCENTS[catalogSize % ACCENTS.length],
    cssClass: CSS_CLASSES[catalogSize % CSS_CLASSES.length],
    costCoins,
    sessionHelperUrl: request.session_helper_url,
    devUserId: request.user_id,
    requestId: request.id,
    imageUrl: request.image_url,
  });

  await db.updateBotRequestStatus(request.id, { status: 'approved', slug });
  flash(req, 'success', `"${request.name}" approved and added to the deploy catalog.`);
  res.redirect('/admin/bot-requests');
}));

router.post('/admin/bot-requests/:id/reject', safe('/admin/bot-requests', async (req, res) => {
  const request = await db.getBotRequestById(req.params.id);
  if (!request || request.status !== 'pending') {
    flash(req, 'error', 'That request is no longer pending.');
    return res.redirect('/admin/bot-requests');
  }
  const note = String(req.body.reviewNote || '').trim() || 'No reason given.';
  await db.updateBotRequestStatus(request.id, { status: 'rejected', reviewNote: note });
  flash(req, 'success', `"${request.name}" rejected.`);
  res.redirect('/admin/bot-requests');
}));

router.post('/admin/bot-requests/:id/delete', safe('/admin/bot-requests', async (req, res) => {
  const request = await db.getBotRequestById(req.params.id);
  if (!request) {
    flash(req, 'error', 'Request not found.');
    return res.redirect('/admin/bot-requests');
  }
  const wasApproved = request.status === 'approved';
  await db.deleteBotRequest(request.id);
  flash(req, 'success', `Request for "${request.name}" deleted${wasApproved ? ' — it has also been removed from the deploy catalog' : ''}. ${request.owner}/${request.repo} can be requested again any time.`);
  res.redirect('/admin/bot-requests');
}));

// ── Bot catalog management (ban / unban / availability / delete) ────

router.get('/admin/bots', safe('/dashboard', async (req, res) => {
  const bots = await db.listAllBots();
  res.render('admin-bots', { title: 'Manage Bots', bots });
}));

router.post('/admin/bots/:id/ban', safe('/admin/bots', async (req, res) => {
  const bot = await db.getBotById(req.params.id);
  if (!bot) {
    flash(req, 'error', 'Bot not found.');
    return res.redirect('/admin/bots');
  }
  await db.setBotBanned(bot.id, true);
  flash(req, 'success', `"${bot.name}" banned — it's now shown as unavailable to users.`);
  res.redirect('/admin/bots');
}));

router.post('/admin/bots/:id/unban', safe('/admin/bots', async (req, res) => {
  const bot = await db.getBotById(req.params.id);
  if (!bot) {
    flash(req, 'error', 'Bot not found.');
    return res.redirect('/admin/bots');
  }
  await db.setBotBanned(bot.id, false);
  flash(req, 'success', `"${bot.name}" unbanned.`);
  res.redirect('/admin/bots');
}));

router.post('/admin/bots/:id/availability', safe('/admin/bots', async (req, res) => {
  const bot = await db.getBotById(req.params.id);
  if (!bot) {
    flash(req, 'error', 'Bot not found.');
    return res.redirect('/admin/bots');
  }
  const available = req.body.available === '1';
  await db.setBotAvailability(bot.id, available);
  flash(req, 'success', `"${bot.name}" marked ${available ? 'available' : 'unavailable'}.`);
  res.redirect('/admin/bots');
}));

router.post('/admin/bots/:id/delete', safe('/admin/bots', async (req, res) => {
  const bot = await db.getBotById(req.params.id);
  if (!bot) {
    flash(req, 'error', 'Bot not found.');
    return res.redirect('/admin/bots');
  }
  await db.deleteBot(bot.id);
  flash(req, 'success', `"${bot.name}" deleted from the catalog — existing deployments of it are untouched, and ${bot.owner}/${bot.repo} can be requested again.`);
  res.redirect('/admin/bots');
}));

// ── Devs / Team page content ─────────────────────────────

router.get('/admin/devs', safe('/dashboard', async (req, res) => {
  res.render('admin-devs', { title: 'Devs Page', devs: devsService.get() });
}));

router.post('/admin/devs', safe('/admin/devs', async (req, res) => {
  const raw = req.body.devs || {};
  const list: DevEntry[] = Object.values(raw)
    .map((d: any) => ({
      name: String(d.name || '').trim(),
      role: String(d.role || '').trim(),
      bio: String(d.bio || '').trim(),
      avatarUrl: String(d.avatarUrl || '').trim(),
      badge: String(d.badge || '').trim(),
      github: String(d.github || '').trim(),
      whatsapp: String(d.whatsapp || '').trim(),
      youtube: String(d.youtube || '').trim(),
      whatsappChannel: String(d.whatsappChannel || '').trim(),
      telegram: String(d.telegram || '').trim(),
    }))
    .filter((d) => d.name);

  await devsService.update(db, list);
  flash(req, 'success', 'Devs page updated.');
  res.redirect('/admin/devs');
}));

// ── Coin-economy settings ────────────────────────────────

router.get('/admin/settings', safe('/dashboard', async (req, res) => {
  res.render('admin-settings', { title: 'Settings', values: settings.get() });
}));

router.post('/admin/settings', safe('/admin/settings', async (req, res) => {
  await settings.update(db, req.body);
  flash(req, 'success', 'Settings saved — changes are live immediately, no restart needed.');
  res.redirect('/admin/settings');
}));

// ── Support tickets ───────────────────────────────────────

router.get('/admin/support', safe('/dashboard', async (req, res) => {
  const status = String(req.query.status || '').trim();
  const search = String(req.query.q || '').trim();
  const page = Math.max(1, parseInt(String(req.query.page || ''), 10) || 1);
  const offset = (page - 1) * TICKETS_PER_PAGE;

  const [tickets, total] = await Promise.all([
    db.listAllTickets({ status, search, limit: TICKETS_PER_PAGE, offset }),
    db.countAllTickets({ status, search }),
  ]);

  res.render('admin-support', {
    title: 'Support Tickets',
    tickets,
    total,
    status,
    search,
    page,
    totalPages: Math.max(1, Math.ceil(total / TICKETS_PER_PAGE)),
  });
}));

router.get('/admin/support/:id', safe('/admin/support', async (req, res) => {
  const ticket = await db.getTicketById(req.params.id);
  if (!ticket) {
    flash(req, 'error', 'Ticket not found.');
    return res.redirect('/admin/support');
  }
  const messages = await db.getMessagesForTicket(ticket.id);
  res.render('support-ticket', { title: `Ticket #${ticket.id}`, ticket, messages, isAdminView: true });
}));

router.post('/admin/support/:id/reply', safe((req) => `/admin/support/${req.params.id}`, async (req, res) => {
  const admin = req.user as User;
  const ticket = await db.getTicketById(req.params.id);
  if (!ticket) {
    flash(req, 'error', 'Ticket not found.');
    return res.redirect('/admin/support');
  }
  const body = String(req.body.body || '').trim().slice(0, 5000);
  if (!body) {
    flash(req, 'error', 'Message cannot be empty.');
    return res.redirect(`/admin/support/${ticket.id}`);
  }
  await db.addTicketMessage({ ticketId: ticket.id, isAdmin: true, authorEmail: admin.email, body });
  // No extra notification bookkeeping needed here — this reply already
  // lands in support_messages with is_admin=1, which is exactly what
  // db.listRecentAdminRepliesForUser (see services/notifications.ts)
  // reads to build the user's "support_reply" bell item.

  mailer.sendNotification(
    ticket.user_email,
    `Re: ${ticket.subject} (Ticket #${ticket.id})`,
    `${body}\n\n— ${config.branding.siteName} Support`
  ).catch((err) => console.error('[admin] notify user failed:', err));

  flash(req, 'success', 'Reply sent.');
  res.redirect(`/admin/support/${ticket.id}`);
}));

router.post('/admin/support/:id/status', safe((req) => `/admin/support/${req.params.id}`, async (req, res) => {
  const ticket = await db.getTicketById(req.params.id);
  if (!ticket) {
    flash(req, 'error', 'Ticket not found.');
    return res.redirect('/admin/support');
  }
  const status = req.body.status === 'closed' ? 'closed' : 'open';
  await db.setTicketStatus(ticket.id, status);
  flash(req, 'success', `Ticket marked ${status}.`);
  res.redirect(`/admin/support/${ticket.id}`);
}));

// ── Import from old database / backup file ──────────────────────
// A MERGE into the live database (see services/importOldDb.ts): safe to run
// on a database that already has the admin account, safe to run twice.
// Preview = the exact same merge, rolled back, so its numbers are exact.
// The work runs as a background job; the page polls /status for progress.

const backupUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 200 * 1024 * 1024 },
});

router.get('/admin/import-old-db', safe('/admin', async (req, res) => {
  res.render('admin-import-old-db', {
    title: 'Import Data',
    target: db.isPostgres ? describeTarget(config.database.url) : config.database.path,
    persistent: config.database.persistent,
    dbInfo: await db.databaseInfo(),
    saved: config.database.oldUrls.map((u, i) => ({ value: `saved:${i}`, label: describeTarget(u) })),
    job: importOldDb.getJob(),
  });
}));

router.get('/admin/import-old-db/status', (_req: Request, res: Response) => {
  res.json({ job: importOldDb.getJob() });
});

router.get('/admin/backup/database-file', async (_req: Request, res: Response) => {
  if (db.isPostgres) return res.status(400).send('The database is PostgreSQL — use "Download backup (JSON)" instead.');
  try {
    const data = await db.pool.exportFile();
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="jexhost-${new Date().toISOString().slice(0, 10)}.sqlite"`);
    res.end(Buffer.from(data));
  } catch (err) {
    console.error('[admin] database file download failed:', err);
    res.status(500).send('Download failed — check the server logs.');
  }
});

router.get('/admin/backup/download', async (req: Request, res: Response) => {
  try {
    const stamp = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="jexhost-backup-${stamp}.json"`);
    await importOldDb.streamBackup(res);
  } catch (err) {
    console.error('[admin] backup download failed:', err);
    if (!res.headersSent) res.status(500).send('Backup failed — check the server logs.');
    else res.destroy();
  }
});

router.post('/admin/import-old-db/start', (req: Request, res: Response) => {
  backupUpload.single('backup')(req as any, res as any, async (uploadErr: any) => {
    try {
      if (uploadErr) {
        return res.status(400).json({
          error: uploadErr.code === 'LIMIT_FILE_SIZE' ? 'That backup file is over 200MB.' : 'Could not read the uploaded file.',
        });
      }
      const kind = req.body.kind === 'import' ? 'import' : 'preview';
      if (kind === 'import' && String(req.body.confirm || '').trim() !== 'IMPORT') {
        return res.status(400).json({ error: 'Type IMPORT to confirm.' });
      }

      const sourceKind = String(req.body.source || '');
      let src: importOldDb.Source;

      if (sourceKind === 'file') {
        const file = (req as any).file as { buffer: Buffer; originalname: string } | undefined;
        if (!file) return res.status(400).json({ error: 'Choose a backup file first.' });
        src = importOldDb.fileSource(file.buffer, `file: ${file.originalname}`);
      } else {
        let url = '';
        if (sourceKind.startsWith('saved:')) {
          url = config.database.oldUrls[Number(sourceKind.slice(6))] || '';
        } else if (sourceKind === 'custom') {
          url = String(req.body.url || '').trim();
        }
        if (!/^postgres(ql)?:\/\//i.test(url)) {
          return res.status(400).json({ error: 'Enter a Postgres connection URL starting with postgresql://' });
        }
        src = importOldDb.dbSource(url, describeTarget(url));
      }

      const after = async () => {
        // the merge wrote straight to the tables; reload the in-memory copies
        await settings.init(db).catch(() => {});
        await devsService.init(db).catch(() => {});
      };
      const job = importOldDb.startJob(src, kind, after);
      res.json({ job });
    } catch (err: any) {
      res.status(400).json({ error: err.message || 'Could not start.' });
    }
  });
});

export default router;
