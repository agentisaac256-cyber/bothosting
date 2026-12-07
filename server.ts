import dotenv from 'dotenv';
dotenv.config();

import http from 'http';
import express, { type Request, type Response, type NextFunction, type RequestHandler } from 'express';
import session from 'express-session';
import path from 'path';
import { DbSessionStore } from './src/services/sessionStore';

import config from './src/config';
import * as db from './src/db';
import { VIEWS_DIR, PUBLIC_DIR } from './src/paths';
import { seedAdmin } from './src/services/seedAdmin';
import * as billing from './src/services/billing';
import * as settings from './src/services/settings';
import authRoutes from './src/routes/auth';
import dashboardRoutes from './src/routes/dashboard';
import deployRoutes from './src/routes/deploy';
import myBotsRoutes from './src/routes/myBots';
import sitesRoutes from './src/routes/sites';
import gameRoutes from './src/routes/game';
import botRequestsRoutes from './src/routes/botRequests';
import accountRoutes from './src/routes/account';
import adminRoutes from './src/routes/admin';
import paymentsRoutes from './src/routes/payments';
import supportRoutes from './src/routes/support';
import notificationsRoutes from './src/routes/notifications';
import communityRoutes from './src/routes/community';
import assistantRoutes from './src/routes/assistant';
import * as botsService from './src/services/bots';
import * as devsService from './src/services/devs';


const app = express();
const server = http.createServer(app);

// Last-resort net: logs anything that still slips past the try/catch
// wrapping in the route files, so a silent hang always leaves a trace
// in the server logs instead of vanishing with no evidence.
process.on('unhandledRejection', (err: unknown) => {
  console.error('[unhandled rejection]', err);
});

// Render (and most PaaS) sit behind a reverse proxy that sets
// X-Forwarded-For. Without this, express-rate-limit can't reliably
// identify individual clients and throws on every request.
app.set('trust proxy', 1);

app.set('view engine', 'ejs');
app.set('views', VIEWS_DIR);

app.use(express.urlencoded({ extended: true }));
// rawBody is kept for /webhooks/* so signed webhooks (Paystack) can be verified against the exact bytes sent.
app.use(express.json({ verify: (req: any, _res, buf) => { if (String(req.url).startsWith('/webhooks/')) req.rawBody = buf; } }));
app.use(express.static(PUBLIC_DIR));

app.use(
  // express-session bundles its own nested copy of the Express types,
  // which npm can resolve to a slightly different version than the
  // top-level @types/express this file uses — TS then sees two
  // "different" RequestHandler shapes and won't allow a direct cast
  // between them. Routing through `unknown` first is the standard way
  // around that; it's a types-only workaround, not a runtime concern.
  session({
    // Postgres: an app_sessions table in the same database. SQLite fallback: a small file next to it.
    store: new DbSessionStore(
      db.isPostgres ? db.pool : path.join(path.dirname(path.resolve(config.database.path)), 'sessions.db')
    ),
    secret: config.server.sessionSecret,
    resave: false,
    saveUninitialized: false,
    cookie: {
      httpOnly: true,
      maxAge: 7 * 24 * 60 * 60 * 1000, // 7 days
      secure: config.server.nodeEnv === 'production',
    },
  }) as unknown as RequestHandler
);

// Consume the one-shot flash message set by routes via req.session.flash,
// and expose a few globals every view can use without each route having
// to pass them individually.
app.use((req: Request, res: Response, next: NextFunction) => {
  res.locals.flash = req.session.flash || null;
  res.locals.siteName = config.branding.siteName;
  res.locals.dbWarning = !db.isPostgres && !config.database.persistent; // red banner for admins only on the SQLite fallback without a Volume
  res.locals.teamName = config.branding.teamName;
  res.locals.currentPath = req.path;
  res.locals.whatsappSupportUrl = config.payments.whatsappSupportUrl;
  res.locals.tutorialUrl = config.tutorialUrl;
  delete req.session.flash;
  next();
});

app.get('/', async (req: Request, res: Response, next: NextFunction) => {
  if (req.session.userId) return res.redirect('/dashboard');
  try {
    const [stats, rawBots] = await Promise.all([
      db.getSiteStats(),
      botsService.listBotsWithImages(),
    ]);
    const bots = await Promise.all(
      rawBots.map(async (bot) => ({
        ...bot,
        deployCount: await db.countActiveDeploymentsForBot(bot.slug),
        repoUrl: botsService.getRepoUrl(bot),
        pairUrl: botsService.getSessionHelperUrl(bot),
      }))
    );
    res.render('home', {
      title: 'Host WhatsApp bots & websites',
      stats,
      bots,
      settings: settings.get(),
      packages: config.coinPackages,
      packageDays: config.coins.packagePremiumDays,
      hosting: { freeDays: config.sites.freeDays, proCoins: config.sites.proCoins, proUsd: config.sites.proUsd },
      supportEmail: config.payments.supportEmail,
    });
  } catch (err) {
    next(err);
  }
});

app.get('/terms', (req: Request, res: Response) => {
  res.render('legal', {
    title: 'Terms of Service',
    heading: 'Terms of Service',
    updated: 'September 2026',
    bodyView: 'terms-body',
    supportEmail: config.payments.supportEmail,
  });
});

app.get('/privacy', (req: Request, res: Response) => {
  res.render('legal', {
    title: 'Privacy Policy',
    heading: 'Privacy Policy',
    updated: 'September 2026',
    bodyView: 'privacy-body',
    supportEmail: config.payments.supportEmail,
  });
});

app.get('/developers', (req: Request, res: Response) => {
  res.render('developers', {
    title: 'Meet the Developers',
    devs: devsService.get(),
  });
});

app.get('/docs', (req: Request, res: Response) => {
  res.render('docs', {
    title: 'API Docs',
    baseUrl: config.server.baseUrl,
  });
});

app.use(authRoutes);
app.use(dashboardRoutes);
app.use(deployRoutes);
app.use(myBotsRoutes);
app.use(sitesRoutes);
app.use(gameRoutes);
app.use(botRequestsRoutes);
app.use(accountRoutes);
app.use(adminRoutes);
app.use(paymentsRoutes);
app.use(supportRoutes);
app.use(notificationsRoutes);
app.use(communityRoutes);
app.use(assistantRoutes);

app.use((req: Request, res: Response) => res.status(404).render('404', { title: 'Not found' }));

app.use((err: Error, req: Request, res: Response, next: NextFunction) => {
  console.error(err);
  res.status(500).render('500', { title: 'Something went wrong' });
});

const PORT = config.server.port;

async function start(): Promise<void> {
  try {
    await db.initWithRetry(); // creates/migrates schema (retries while the DB service is still starting)
  } catch (err: any) {
    console.error('[db] failed to initialize schema — check the DATABASE_URL variable:', err.message);
    process.exit(1);
  }

  try {
    await settings.init(db); // load admin-overridable coin settings into memory
  } catch (err: any) {
    console.error('[settings] failed to load — falling back to config.ts/.env defaults:', err.message);
  }

  try {
    await devsService.init(db); // load Devs page content into memory
  } catch (err: any) {
    console.error('[devs] failed to load — falling back to config/devs.json:', err.message);
  }

  try {
    await seedAdmin();
  } catch (err) {
    console.error('[admin] seed failed:', err);
  }

  billing.start(); // periodic renewal charges + coin-expiry sweep

  if (config.marzpay.apiKey && !config.marzpay.webhookSecret) {
    console.warn(
      '[marzpay] WARNING: MarzPay is configured but MARZPAY_WEBHOOK_SECRET is not set — ' +
      'incoming payment webhooks are NOT signature-verified. Enable webhook signing in your ' +
      'MarzPay dashboard and set MARZPAY_WEBHOOK_SECRET to close this gap before accepting real payments.'
    );
  }

  if (!config.brevo.apiKey && config.smtp.host) {
    console.warn(
      '[mailer] WARNING: no BREVO_API_KEY set — falling back to SMTP (' + config.smtp.host + '). ' +
      "Render's free tier blocks outbound SMTP ports (25/465/587), so emails will silently " +
      'time out there. Set BREVO_API_KEY (Brevo → Settings → SMTP & API → API Keys) to send ' +
      "over HTTPS instead, or upgrade off the free tier if you're staying on SMTP."
    );
  }

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`${config.branding.siteName} running on ${config.server.baseUrl} (port ${PORT})`);
  });
}

start();
