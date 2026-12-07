import express, { type Request, type Response, type NextFunction } from 'express';
import rateLimit from 'express-rate-limit';
import { Readable } from 'stream';
import * as db from '../db';
import config from '../config';
import * as botsService from '../services/bots';
import * as customRepo from '../services/customRepo';
import * as heroku from '../services/heroku';
import * as mailer from '../services/mailer';
import { requireAuth } from '../middleware/auth';
import * as settings from '../services/settings';
import { normalizeAppName, validateAppName, NAME_TAKEN_MESSAGE } from '../services/appNameRules';
import { checkAppNameAvailable, resolveCheckApiKey } from '../services/appName';
import type { User, BotWithActiveCount } from '../types';

const router = express.Router();

// Loose enough that a frustrated user reporting a couple of bots isn't
// blocked, tight enough that it's not a way to spam the support inbox.
const reportLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
});

// Live name check hits Heroku, so keep it from being used as a free proxy.
const checkNameLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 40,
  standardHeaders: true,
  legacyHeaders: false,
  message: { available: false, reason: 'rate_limited', message: 'Too many checks — slow down a moment.' },
});

// Pasting a repo link hits GitHub, so keep it from being a free proxy.
const customRepoLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 12,
  standardHeaders: true,
  legacyHeaders: false,
  message: 'Too many repository checks — please wait a few minutes and try again.',
});

const RESERVED_ENV = new Set(['PORT', 'DYNO', 'PATH', 'HOME', 'DATABASE_URL', 'NODE', 'LANG']);

// "KEY=value" per line (the extra-variables box on custom-URL deploys).
function parseExtraEnv(raw: unknown): { env: Record<string, string>; error?: string } {
  const env: Record<string, string> = {};
  const lines = String(raw || '').split(/\r?\n/);
  for (const line of lines) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const eq = t.indexOf('=');
    if (eq < 1) return { env, error: `Extra variables: "${t.slice(0, 40)}" must look like KEY=value.` };
    const key = t.slice(0, eq).trim();
    const value = t.slice(eq + 1).trim().replace(/^(["'])(.*)\1$/, '$2');
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(key)) return { env, error: `Extra variables: "${key.slice(0, 40)}" is not a valid variable name.` };
    if (RESERVED_ENV.has(key.toUpperCase())) return { env, error: `Extra variables: ${key} is set by the platform and can't be overridden.` };
    if (value.length > 2000) return { env, error: `Extra variables: the value for ${key} is too long.` };
    env[key] = value;
    if (Object.keys(env).length > 30) return { env, error: 'Extra variables: at most 30 allowed.' };
  }
  return { env };
}

function slotLimitFor(user: User | undefined): number {
  const s = settings.get();
  return s.maxBotsPerUser + (user && user.plan === 'premium' ? s.premiumBonusSlots : 0);
}

function flash(req: Request, type: 'success' | 'error', message: string): void {
  req.session.flash = { type, message };
}

type Handler = (req: Request, res: Response) => Promise<unknown>;

// Express 4 does NOT auto-catch a rejected promise inside an async
// route handler — without this, an unexpected failure just hangs the
// request with no response. See src/routes/auth.ts for the same helper.
function safe(fallbackPath: string | ((req: Request) => string), handler: Handler) {
  return async (req: Request, res: Response) => {
    try {
      await handler(req, res);
    } catch (err) {
      console.error(`[deploy] ${req.method} ${req.path} failed:`, err);
      flash(req, 'error', 'Something went wrong on our end — please try again.');
      res.redirect(typeof fallbackPath === 'function' ? fallbackPath(req) : fallbackPath);
    }
  };
}

// ── Step: pick a bot ─────────────────────────────────────

router.get('/deploy', requireAuth, safe('/dashboard', async (req, res) => {
  const allBots = await botsService.listBotsWithImages();
  const bots: BotWithActiveCount[] = await Promise.all(
    allBots.map(async (bot) => ({
      ...bot,
      activeCount: await db.countActiveDeploymentsForBot(bot.slug),
      repoUrl: botsService.getRepoUrl(bot),
      pairUrl: botsService.getSessionHelperUrl(bot),
    }))
  );
  res.render('deploy-picker', { title: 'Deploy a bot', bots });
}));

// Reports a listed bot for review — filed as a support ticket rather
// than its own table, so it shows up wherever admins already triage
// (/admin/support) instead of needing a whole new moderation screen.
router.post('/report-bot', requireAuth, reportLimiter, async (req: Request, res: Response) => {
  const user = req.user as User;
  const slug = String(req.body.slug || '').trim();
  const reason = String(req.body.reason || '').trim();
  const description = String(req.body.description || '').trim();

  if (!slug || !reason) {
    return res.status(400).json({ error: 'Missing bot or reason.' });
  }
  const bot = await botsService.getBotBySlug(slug);
  if (!bot) {
    return res.status(404).json({ error: 'Bot not found.' });
  }

  try {
    const ticket = await db.createTicket({
      userId: user.id,
      authorEmail: user.email,
      subject: `Bot report: ${bot.name}`,
      body: `Reason: ${reason}\n\n${description || '(no additional details provided)'}`,
    });

    if (config.payments.supportEmail) {
      mailer.sendNotification(
        config.payments.supportEmail,
        `Bot report — ${bot.name} (#${ticket.id})`,
        `Reported by: ${user.email}\nBot: ${bot.name} (${bot.slug})\nReason: ${reason}\n\n${description || '(no additional details provided)'}\n\nReview in the admin dashboard: /admin/support/${ticket.id}`
      ).catch((err) => console.error('[deploy] report notify email failed:', err));
    }

    res.json({ ok: true });
  } catch (err: any) {
    console.error('[deploy] report-bot failed:', err);
    res.status(500).json({ error: 'Could not submit that report — please try again.' });
  }
});

// Live availability check for the name field on the deploy form. Always
// 200 with a JSON verdict; the real enforcement is in POST /deploy/:slug.
router.get(
  '/api/apps/check-name',
  (req: Request, res: Response, next: NextFunction) => {
    // requireAuth would redirect to /login (HTML) — an API caller wants JSON.
    if (!req.session.userId) {
      return res.status(401).json({ available: false, reason: 'unauthorized', message: 'Please log in again.' });
    }
    next();
  },
  requireAuth,
  checkNameLimiter,
  async (req: Request, res: Response) => {
    try {
      const name = normalizeAppName(req.query.name);
      const result = await checkAppNameAvailable(name);
      res.json(result);
    } catch (err) {
      console.error('[deploy] check-name failed:', err);
      res.status(500).json({ available: false, reason: 'error', message: "Couldn't check that name right now." });
    }
  }
);

// ── Deploy ANY public GitHub repo ────────────────────────
// The user pastes a repository link; we validate it, remember it as a
// (hidden) bot row so the normal configure -> deploy -> status flow works
// unchanged, and send them to the configure page.
router.post('/deploy-from-url', requireAuth, customRepoLimiter, safe('/deploy', async (req, res) => {
  const user = req.user as User;
  if (!customRepo.ENABLED) {
    flash(req, 'error', 'Deploying from a GitHub link is switched off right now.');
    return res.redirect('/deploy');
  }

  let parsed;
  try {
    parsed = customRepo.parseRepoInput(req.body.repo_url);
  } catch (err: any) {
    flash(req, 'error', err.message);
    return res.redirect('/deploy');
  }

  let bot = await db.findBotByRepo(parsed.owner, parsed.repo); // already in the catalog / pasted before?
  if (!bot) {
    let info;
    try {
      info = await customRepo.inspectRepo(parsed);
    } catch (err: any) {
      if (err instanceof customRepo.RepoError) {
        flash(req, 'error', err.message);
        return res.redirect('/deploy');
      }
      throw err;
    }
    // inspect may have normalised the owner/repo casing — re-check for a duplicate
    bot = await db.findBotByRepo(info.owner, info.repo);
    if (!bot) {
      bot = await db.createCustomBot({
        slug: await botsService.generateUniqueSlug(info.repo),
        name: info.name,
        tagline: info.description,
        owner: info.owner,
        repo: info.repo,
        branch: info.branch,
        initial: (info.name.trim()[0] || 'B').toUpperCase(),
        costCoins: settings.get().deployCostCoins,
        imageUrl: info.logo,
        userId: user.id,
      });
      console.log(`[deploy] custom repo added: ${info.owner}/${info.repo}@${info.branch} by user ${user.id}`);
    }
  }

  if (bot.banned || !bot.available) {
    flash(req, 'error', bot.banned ? 'This bot has been banned and is not available to deploy.' : 'This bot is temporarily unavailable.');
    return res.redirect('/deploy');
  }
  res.redirect(`/deploy/${bot.slug}`);
}));

// ── Step: configure ──────────────────────────────────────

router.get('/deploy/:slug', requireAuth, safe('/deploy', async (req, res) => {
  const user = req.user as User;
  const bot = await botsService.getBotBySlug(req.params.slug);
  if (!bot) return res.status(404).render('404', { title: 'Not found' });
  if (bot.banned || !bot.available) {
    flash(req, 'error', bot.banned ? 'This bot has been banned and is not available to deploy.' : 'This bot is temporarily unavailable.');
    return res.redirect('/deploy');
  }

  const { manifest } = await botsService.getManifest(bot);
  const envFields = botsService.buildEnvFields(manifest, { forceSession: !bot.custom });

  res.render('deploy', {
    title: `Deploy ${bot.name}`,
    bot,
    manifest,
    envFields,
    canAfford: user.coins >= bot.costCoins,
    sessionHelperUrl: botsService.getSessionHelperUrl(bot),
  });
}));

// ── Step: submit ─────────────────────────────────────────

router.post('/deploy/:slug', requireAuth, safe((req) => `/deploy/${req.params.slug}`, async (req, res) => {
  const user = req.user as User;
  const bot = await botsService.getBotBySlug(req.params.slug);
  if (!bot) return res.status(404).render('404', { title: 'Not found' });
  if (bot.banned || !bot.available) {
    flash(req, 'error', bot.banned ? 'This bot has been banned and is not available to deploy.' : 'This bot is temporarily unavailable.');
    return res.redirect('/deploy');
  }

  const stats = await db.getDeploymentStatsForUser(user.id);
  const limit = slotLimitFor(user);
  if (stats.active + stats.pending >= limit) {
    flash(req, 'error', `You've used all ${limit} of your bot slots.`);
    return res.redirect(`/deploy/${bot.slug}`);
  }

  const appName = normalizeAppName(req.body.app_name);
  const format = validateAppName(appName);
  if (!format.valid) {
    flash(req, 'error', format.message);
    return res.redirect(`/deploy/${bot.slug}`);
  }

  const { manifest } = await botsService.getManifest(bot);
  const envFields = botsService.buildEnvFields(manifest, { forceSession: !bot.custom });

  const env: Record<string, string> = {};
  for (const field of envFields) {
    const value = String(req.body[`env_${field.key}`] || '').trim();
    if (field.required && !value) {
      flash(req, 'error', `${field.key} is required.`);
      return res.redirect(`/deploy/${bot.slug}`);
    }
    if (value) env[field.key] = value;
  }

  if (bot.custom) {
    const extra = parseExtraEnv(req.body.extra_env);
    if (extra.error) {
      flash(req, 'error', extra.error);
      return res.redirect(`/deploy/${bot.slug}`);
    }
    for (const [k, v] of Object.entries(extra.env)) if (!(k in env)) env[k] = v;
  }

  const account = await db.pickAvailableHerokuAccount();
  const apiKey = account ? account.api_key : config.heroku.apiKey;
  if (!apiKey) {
    flash(req, 'error', 'jex-platform is not connected to a deploy account yet — deploys are disabled for now.');
    return res.redirect(`/deploy/${bot.slug}`);
  }

  // Never trust the client's live check: re-validate and re-check the
  // name (our DB + Heroku) before any coins are touched.
  const nameCheck = await checkAppNameAvailable(appName, apiKey);
  if (!nameCheck.available) {
    flash(req, 'error', nameCheck.message);
    return res.redirect(`/deploy/${bot.slug}`);
  }

  // Reserve the coins before deploying so two simultaneous attempts
  // can't both pass the balance check and overdraw the account.
  const charged = await db.deductCoinsIfSufficient(user.id, bot.costCoins);
  if (!charged) {
    flash(req, 'error', `You need ${bot.costCoins} JC to deploy ${bot.name} — you have ${user.coins}.`);
    return res.redirect('/topup');
  }

  // Reserve the NAME next, before Heroku is called. The partial unique
  // index on LOWER(app_name) means if two users submit the same name at
  // once, exactly one INSERT wins and the other lands here.
  let deployment;
  try {
    deployment = await db.createDeployment({
      userId: user.id,
      botSlug: bot.slug,
      appName,
      herokuAppSetupId: null,
      coinsCharged: bot.costCoins,
      herokuAccountId: account ? account.id : null,
    });
  } catch (err) {
    await db.addCoins(user.id, bot.costCoins);
    if (db.isUniqueViolation(err)) {
      flash(req, 'error', NAME_TAKEN_MESSAGE);
      return res.redirect(`/deploy/${bot.slug}`);
    }
    throw err; // safe() turns this into the generic error flash
  }

  let setup: any;
  try {
    setup = await heroku.createAppSetup(apiKey, {
      sourceBlobUrl: botsService.tarballUrl(bot),
      appName,
      env,
    });
  } catch (err: any) {
    // Deploy never went through (or was rejected outright) — free the
    // reserved name and refund.
    await db.deleteDeployment(deployment.id);
    await db.addCoins(user.id, bot.costCoins);
    if (heroku.isNameTakenError(err)) {
      flash(req, 'error', NAME_TAKEN_MESSAGE);
    } else {
      flash(req, 'error', `jex-platform couldn't start the deploy: ${err.message}`);
    }
    return res.redirect(`/deploy/${bot.slug}`);
  }

  // Heroku accepted it. From here on we must NOT refund/delete — the app
  // exists. If recording the setup id fails, log enough to fix by hand.
  try {
    await db.attachAppSetup(deployment.id, setup.id, setup.app?.name || appName);
  } catch (err) {
    console.error(`[deploy] Heroku accepted app-setup ${setup.id} for deployment ${deployment.id} but saving it failed:`, err);
  }

  res.redirect(`/deploy/status/${deployment.id}`);
}));

// ── Step: status ─────────────────────────────────────────

router.get('/deploy/status/:id', requireAuth, safe('/dashboard', async (req, res) => {
  const user = req.user as User;
  const deployment = await db.getDeploymentById(req.params.id);
  if (!deployment || deployment.user_id !== user.id) {
    return res.status(404).render('404', { title: 'Not found' });
  }
  const bot = await botsService.getBotBySlug(deployment.bot_slug);
  res.render('deploy-status', {
    title: 'Deploying',
    deployment,
    bot,
  });
}));

// Lets a user push a fresh SESSION_ID to an already-deployed bot without
// paying for a new deploy — the platform just restarts the existing app
// with the updated config var.
router.post('/deploy/status/:id/redeploy', requireAuth, safe((req) => `/deploy/status/${req.params.id}`, async (req, res) => {
  const user = req.user as User;
  const deployment = await db.getDeploymentById(req.params.id);
  if (!deployment || deployment.user_id !== user.id) {
    return res.status(404).render('404', { title: 'Not found' });
  }
  if (deployment.status !== 'succeeded') {
    flash(req, 'error', 'You can only update the session ID on a running deployment.');
    return res.redirect(`/deploy/status/${deployment.id}`);
  }

  const sessionId = String(req.body.session_id || '').trim();
  if (!sessionId) {
    flash(req, 'error', 'Enter a session ID.');
    return res.redirect(`/deploy/status/${deployment.id}`);
  }

  try {
    const apiKey = await db.resolveHerokuApiKey(deployment);
    if (!apiKey) throw new Error('No deploy account linked to this app');
    await heroku.updateConfigVars(apiKey, deployment.app_name, { SESSION_ID: sessionId });
    flash(req, 'success', 'Session ID updated — the app is restarting with the new value now.');
  } catch (err: any) {
    flash(req, 'error', `jex-platform couldn't apply that update: ${err.message}`);
  }
  res.redirect(`/deploy/status/${deployment.id}`);
}));

// Polled by the client-side script on the status page.
router.get('/api/deploy/status/:id', requireAuth, async (req: Request, res: Response) => {
  const user = req.user as User;
  const deployment = await db.getDeploymentById(req.params.id);
  if (!deployment || deployment.user_id !== user.id) {
    return res.status(404).json({ error: 'Not found' });
  }

  let buildId: string | null = null;

  if (deployment.status === 'pending' && deployment.heroku_app_setup_id) {
    try {
      const apiKey = await db.resolveHerokuApiKey(deployment);
      const setup = await heroku.getAppSetup(apiKey as string, deployment.heroku_app_setup_id);
      const buildStatus = setup.build?.status; // 'pending' | 'succeeded' | 'failed'
      const setupStatus = setup.status; // 'pending' | 'succeeded' | 'failed'
      buildId = setup.build?.id || null;

      if (setupStatus === 'succeeded') {
        await db.updateDeploymentStatus(deployment.id, {
          status: 'succeeded',
          herokuAppUrl: setup.app?.web_url || null,
        });
        await db.touchDeploymentCharged(deployment.id); // renewal clock starts now
      } else if (setupStatus === 'failed' || buildStatus === 'failed') {
        // Refund on failure — the user didn't get a working bot out of it.
        await db.addCoins(deployment.user_id, deployment.coins_charged);
        await db.updateDeploymentStatus(deployment.id, {
          status: 'failed',
          failureMessage: setup.failure_message || 'The build failed.',
        });
      }
    } catch {
      // Transient API hiccup — leave status as pending, client will retry.
    }
  }

  const fresh = await db.getDeploymentById(deployment.id);
  res.json({
    status: fresh!.status,
    appName: fresh!.app_name,
    appUrl: fresh!.heroku_app_url,
    failureMessage: fresh!.failure_message,
    buildId,
  });
});

// Proxies Heroku's live build-output stream (the actual `npm install`/
// build log — build errors, not just the one-line failure summary)
// straight through to the browser as it's produced. The upstream URL
// is a one-shot plain-text stream that Heroku closes itself once the
// build finishes, so there's nothing to clean up here beyond piping.
router.get('/api/deploy/build-log/:id/:buildId', requireAuth, async (req: Request, res: Response) => {
  const user = req.user as User;
  const deployment = await db.getDeploymentById(req.params.id);
  if (!deployment || deployment.user_id !== user.id) {
    return res.status(404).json({ error: 'Not found' });
  }

  try {
    const apiKey = await db.resolveHerokuApiKey(deployment);
    if (!apiKey) throw new Error('No deploy account linked to this app');

    const build = await heroku.getBuild(apiKey, deployment.app_name, req.params.buildId);
    if (!build.output_stream_url) throw new Error('Build log is not available yet');

    const upstream = await fetch(build.output_stream_url);
    if (!upstream.body) throw new Error('Heroku did not return a build log stream');
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    res.flushHeaders();
    Readable.fromWeb(upstream.body as any).pipe(res);
  } catch (err: any) {
    res.status(500).end(`\n[jex-platform] Couldn't load build output: ${err.message}\n`);
  }
});

export default router;
