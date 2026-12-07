import express, { type Request, type Response } from 'express';
import * as db from '../db';
import * as botsService from '../services/bots';
import * as heroku from '../services/heroku';
import * as settings from '../services/settings';
import { computeRuntime, formatDuration } from '../services/runtime';
import { requireAuth } from '../middleware/auth';
import type { User, Deployment } from '../types';

const router = express.Router();

function flash(req: Request, type: 'success' | 'error', message: string): void {
  req.session.flash = { type, message };
}

type Handler = (req: Request, res: Response) => Promise<unknown>;

// Same Express-4 safety net as auth.ts — an unexpected failure here
// (a Heroku hiccup, a DB blip) shows a real message instead of hanging.
function safe(fallbackPath: string | ((req: Request) => string), handler: Handler) {
  return async (req: Request, res: Response) => {
    try {
      await handler(req, res);
    } catch (err) {
      console.error(`[my-bots] ${req.method} ${req.path} failed:`, err);
      flash(req, 'error', 'Something went wrong on our end — please try again.');
      res.redirect(typeof fallbackPath === 'function' ? fallbackPath(req) : fallbackPath);
    }
  };
}

async function loadOwnedDeployment(req: Request, res: Response): Promise<Deployment | null> {
  const user = req.user as User;
  const deployment = await db.getDeploymentById(req.params.id);
  if (!deployment || deployment.user_id !== user.id) {
    res.status(404).render('404', { title: 'Not found' });
    return null;
  }
  return deployment;
}

router.get('/my-bots', requireAuth, safe('/dashboard', async (req, res) => {
  const user = req.user as User;
  const deployments = await db.listDeploymentsForUser(user.id);
  const bots = await botsService.listAllBots();
  const s = settings.get();
  const cost = user.plan === 'premium' ? s.premiumRenewalCostCoins : s.renewalCostCoins;
  const now = Date.now();
  const running = deployments.filter((d) => d.status === 'succeeded');
  const expiresAt = user.coins_expire_at ? Number(user.coins_expire_at) : null;

  // Package month: while it lasts, the owner's first few running bots renew
  // with no coin deduction (see services/billing.ts).
  const packageMonth = db.hasPackageMonth(user);
  const premiumUntil = packageMonth ? Number(user.premium_until) : null;
  const freeIds = new Set(
    packageMonth
      ? running
          .slice()
          .sort((a, b) => Number(a.created_at) - Number(b.created_at) || a.id - b.id)
          .slice(0, s.premiumFreeBots)
          .map((d) => d.id)
      : []
  );

  const withBotInfo = deployments.map((d) => {
    const freeRide = freeIds.has(d.id);
    let runtime = d.status === 'succeeded'
      ? computeRuntime({
          lastChargedAt: Number(d.last_charged_at || d.created_at),
          now,
          coins: user.coins,
          coinsExpireAt: expiresAt,
          cost,
          periodHours: s.renewalPeriodHours,
          runningCount: running.length,
        })
      : null;
    if (runtime && freeRide && premiumUntil) {
      // Covered until the package month ends instead of by the coin balance.
      const periodMs = s.renewalPeriodHours * 3600_000;
      const extra = Math.max(0, Math.floor((premiumUntil - runtime.renewsAt) / periodMs));
      runtime = { ...runtime, extraPeriods: extra, totalMsLeft: runtime.msLeftInPeriod + extra * periodMs, canCoverNextRenewal: true };
    }
    return {
      ...d,
      freeRide,
      bot: bots.find((b) => b.slug === d.bot_slug) || null,
      runtime,
      renewsAt: runtime ? runtime.renewsAt : null,
      periodLeftLabel: runtime ? formatDuration(runtime.msLeftInPeriod) : null,
      totalLeftLabel: runtime ? formatDuration(runtime.totalMsLeft) : null,
    };
  });

  // Whole-account view: every running bot burns `cost` per period from
  // the one shared balance.
  const paying = withBotInfo.filter((d) => d.runtime && !d.freeRide);
  const dailyBurn = paying.length * ((cost * 24) / Math.max(1, s.renewalPeriodHours));
  const runwayMs = paying.length && cost > 0
    ? Math.min(...paying.map((d) => (d.runtime as any).totalMsLeft))
    : null;

  res.render('my-bots', {
    title: 'My Bots',
    deployments: withBotInfo,
    summary: {
      running: running.length,
      total: deployments.length,
      cost,
      periodHours: s.renewalPeriodHours,
      dailyBurn: Math.round(dailyBurn * 10) / 10,
      runwayLabel: runwayMs === null ? null : formatDuration(runwayMs),
      lowRunway: runwayMs !== null && runwayMs < 24 * 3600_000,
      packageUntil: premiumUntil,
      freeBots: s.premiumFreeBots,
      claimCoins: s.dailyClaimCoins,
    },
  });
}));

// ── Logs ──────────────────────────────────────────────────
// A snapshot of the bot's recent runtime output (Heroku log session,
// tail:false). The page polls the .json twin for a "live" feel. A tiny
// per-user throttle keeps polling from hammering Heroku's API.
const lastLogFetch = new Map<number, number>();
const LOG_MIN_GAP_MS = 2500;

async function fetchLogs(deployment: Deployment, lines: number): Promise<string> {
  const apiKey = await db.resolveHerokuApiKey(deployment);
  if (!apiKey) throw new Error('No Heroku key for this app.');
  const session = await heroku.createLogSession(apiKey, deployment.app_name, { lines, tail: false });
  const res = await fetch(session.logplex_url, { signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error(`Log fetch failed (${res.status})`);
  return (await res.text()).trim();
}

const LOGGABLE = ['succeeded', 'stopped'];

router.get('/my-bots/:id/logs', requireAuth, safe('/my-bots', async (req, res) => {
  const deployment = await loadOwnedDeployment(req, res);
  if (!deployment) return;
  if (!LOGGABLE.includes(deployment.status)) {
    flash(req, 'error', 'Logs are available once the bot has been deployed.');
    return res.redirect('/my-bots');
  }
  res.render('bot-logs', { title: `Logs — ${deployment.app_name}`, deployment });
}));

router.get('/my-bots/:id/logs.json', requireAuth, async (req: Request, res: Response) => {
  try {
    const user = req.user as User;
    const deployment = await db.getDeploymentById(req.params.id);
    if (!deployment || deployment.user_id !== user.id || !LOGGABLE.includes(deployment.status)) {
      return res.status(404).json({ error: 'Not found' });
    }
    const last = lastLogFetch.get(user.id) || 0;
    if (Date.now() - last < LOG_MIN_GAP_MS) return res.status(429).json({ error: 'Slow down a little.' });
    lastLogFetch.set(user.id, Date.now());

    const lines = Math.min(500, Math.max(20, parseInt(String(req.query.lines || ''), 10) || 150));
    const text = await fetchLogs(deployment, lines);
    res.json({ logs: text, fetchedAt: Date.now() });
  } catch (err: any) {
    console.error('[my-bots] logs failed:', err.message);
    res.status(502).json({ error: 'Could not load logs right now — the app may still be starting.' });
  }
});

// ── Environment variables ─────────────────────────────────
// Only the variables the bot's own jexhost.json declares (plus
// SESSION_ID) are shown or editable. The app lives in the platform's
// Heroku account, so addon credentials and anything else Heroku adds
// to it must never be exposed to a user.
async function declaredEnvKeys(deployment: Deployment): Promise<{ key: string; description: string; required: boolean }[]> {
  const bot = await botsService.getBotBySlug(deployment.bot_slug);
  if (!bot) return [{ key: 'SESSION_ID', description: 'The paired WhatsApp session string.', required: true }];
  const { manifest } = await botsService.getManifest(bot);
  return botsService.buildEnvFields(manifest, { forceSession: !bot.custom }).map((f) => ({ key: f.key, description: f.description, required: f.required }));
}

router.get('/my-bots/:id/env', requireAuth, safe('/my-bots', async (req, res) => {
  const deployment = await loadOwnedDeployment(req, res);
  if (!deployment) return;
  if (!LOGGABLE.includes(deployment.status)) {
    flash(req, 'error', 'Environment variables can be edited once the bot has been deployed.');
    return res.redirect('/my-bots');
  }
  const apiKey = await db.resolveHerokuApiKey(deployment);
  const [declared, current] = await Promise.all([
    declaredEnvKeys(deployment),
    apiKey ? heroku.getConfigVars(apiKey, deployment.app_name).catch(() => ({} as Record<string, string>)) : Promise.resolve({} as Record<string, string>),
  ]);
  const fields = declared.map((f) => ({ ...f, value: current[f.key] ?? '' }));
  res.render('bot-env', { title: `Environment — ${deployment.app_name}`, deployment, fields });
}));

router.post('/my-bots/:id/env', requireAuth, safe((req) => `/my-bots/${req.params.id}/env`, async (req, res) => {
  const deployment = await loadOwnedDeployment(req, res);
  if (!deployment) return;
  const declared = await declaredEnvKeys(deployment);
  const apiKey = await db.resolveHerokuApiKey(deployment);
  if (!apiKey) {
    flash(req, 'error', 'No Heroku key is available for this app right now.');
    return res.redirect(`/my-bots/${deployment.id}/env`);
  }
  const current = await heroku.getConfigVars(apiKey, deployment.app_name);

  // Only keys the manifest declares, only values that actually changed,
  // and a required key can't be blanked out.
  const updates: Record<string, string> = {};
  for (const f of declared) {
    const raw = req.body[`env_${f.key}`];
    if (typeof raw !== 'string') continue;
    const value = raw.trim();
    if (value === (current[f.key] ?? '')) continue;
    if (!value && f.required) {
      flash(req, 'error', `${f.key} is required and can't be empty.`);
      return res.redirect(`/my-bots/${deployment.id}/env`);
    }
    if (value.length > 4000) {
      flash(req, 'error', `${f.key} is too long.`);
      return res.redirect(`/my-bots/${deployment.id}/env`);
    }
    updates[f.key] = value;
  }
  if (!Object.keys(updates).length) {
    flash(req, 'success', 'Nothing changed.');
    return res.redirect(`/my-bots/${deployment.id}/env`);
  }
  await heroku.updateConfigVars(apiKey, deployment.app_name, updates);
  flash(req, 'success', `Saved ${Object.keys(updates).length} variable${Object.keys(updates).length === 1 ? '' : 's'} — the bot restarts automatically to apply them.`);
  res.redirect('/my-bots');
}));

router.post('/my-bots/:id/restart', requireAuth, safe('/my-bots', async (req, res) => {
  const deployment = await loadOwnedDeployment(req, res);
  if (!deployment) return;

  const apiKey = await db.resolveHerokuApiKey(deployment);
  await heroku.restartApp(apiKey as string, deployment.app_name);
  flash(req, 'success', `${deployment.app_name} is restarting.`);
  res.redirect('/my-bots');
}));

// Rebuilds from the latest code in the bot's repo — config vars
// (including SESSION_ID) are left exactly as they are.
router.post('/my-bots/:id/redeploy', requireAuth, safe('/my-bots', async (req, res) => {
  const deployment = await loadOwnedDeployment(req, res);
  if (!deployment) return;

  const bot = await botsService.getBotBySlug(deployment.bot_slug);
  if (!bot) {
    flash(req, 'error', "This bot is no longer in the catalog, so it can't be rebuilt automatically.");
    return res.redirect('/my-bots');
  }
  const apiKey = await db.resolveHerokuApiKey(deployment);
  await heroku.createBuild(apiKey as string, deployment.app_name, botsService.tarballUrl(bot));
  flash(req, 'success', `Rebuilding ${deployment.app_name} from the latest code.`);
  res.redirect('/my-bots');
}));

router.post('/my-bots/:id/stop', requireAuth, safe('/my-bots', async (req, res) => {
  const deployment = await loadOwnedDeployment(req, res);
  if (!deployment) return;

  const apiKey = await db.resolveHerokuApiKey(deployment);
  if (apiKey) {
    await heroku.scaleWebDyno(apiKey, deployment.app_name, 0);
  }
  await db.updateDeploymentStatus(deployment.id, {
    status: 'stopped',
    failureMessage: 'Stopped by you.',
  });
  flash(req, 'success', `${deployment.app_name} stopped.`);
  res.redirect('/my-bots');
}));

router.post('/my-bots/:id/resume', requireAuth, safe('/my-bots', async (req, res) => {
  const deployment = await loadOwnedDeployment(req, res);
  if (!deployment) return;

  const apiKey = await db.resolveHerokuApiKey(deployment);
  await heroku.scaleWebDyno(apiKey as string, deployment.app_name, 1);
  await db.updateDeploymentStatus(deployment.id, { status: 'succeeded', herokuAppUrl: deployment.heroku_app_url });
  await db.touchDeploymentCharged(deployment.id); // renewal clock restarts from now
  flash(req, 'success', `${deployment.app_name} is starting back up.`);
  res.redirect('/my-bots');
}));

router.post('/my-bots/:id/delete', requireAuth, safe('/my-bots', async (req, res) => {
  const deployment = await loadOwnedDeployment(req, res);
  if (!deployment) return;

  const apiKey = await db.resolveHerokuApiKey(deployment);
  if (apiKey) {
    try {
      await heroku.deleteApp(apiKey, deployment.app_name);
    } catch (err: any) {
      // If it's already gone on Heroku's side, don't block deleting our
      // own record — anything else, surface it and stop.
      if (err.status !== 404) {
        flash(req, 'error', `Could not delete on Heroku: ${err.message}`);
        return res.redirect('/my-bots');
      }
    }
  }
  await db.deleteDeployment(deployment.id);
  flash(req, 'success', `${deployment.app_name} deleted.`);
  res.redirect('/my-bots');
}));

export default router;
