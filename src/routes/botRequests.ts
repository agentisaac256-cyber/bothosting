// Lets community developers ask to have their own WhatsApp bot added to
// the platform's deploy catalog. A repo proves ownership and supplies
// everything the platform needs — display info AND the env-var
// manifest — through a single `jexhost.json` file at its root. The
// entire catalog reads jexhost.json this way now (see rawManifestUrl in
// services/bots.ts) — Heroku's own app.json is a separate, unrelated
// requirement Heroku enforces on the bot's repo when deploying it.

import express, { type Request, type Response } from 'express';
import multer from 'multer';
import * as db from '../db';
import * as botsService from '../services/bots';
import { requireAuth } from '../middleware/auth';
import type { User } from '../types';

const router = express.Router();

function flash(req: Request, type: 'success' | 'error', message: string): void {
  req.session.flash = { type, message };
}

type Handler = (req: Request, res: Response) => Promise<unknown>;

function safe(fallbackPath: string | ((req: Request) => string), handler: Handler) {
  return async (req: Request, res: Response) => {
    try {
      await handler(req, res);
    } catch (err) {
      console.error(`[bot-requests] ${req.method} ${req.path} failed:`, err);
      flash(req, 'error', 'Something went wrong on our end — please try again.');
      res.redirect(typeof fallbackPath === 'function' ? fallbackPath(req) : fallbackPath);
    }
  };
}

// Bot logo: uploaded as a file (stored in our DB, like avatars) or given
// as an https image URL. Kept small — it's served on every catalog card.
const MAX_IMAGE_BYTES = 1024 * 1024;
const imageUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_IMAGE_BYTES },
  fileFilter: (_req, file, cb) => {
    if (['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(file.mimetype)) {
      cb(null, true);
    } else {
      cb(new Error('BAD_IMAGE_TYPE'));
    }
  },
});

// multer throws before our handler runs, so its errors are turned into
// a flash here instead of falling through to the generic 500 page.
function handleImageUpload(req: Request, res: Response, next: () => void): void {
  imageUpload.single('image')(req as any, res as any, (err: any) => {
    if (!err) return next();
    flash(req, 'error',
      err.code === 'LIMIT_FILE_SIZE' ? 'That image is over 1MB — use a smaller one.'
      : err.message === 'BAD_IMAGE_TYPE' ? 'The bot image must be a PNG, JPG, WebP or GIF.'
      : 'Could not read that image — please try again.');
    res.redirect('/request-bot');
  });
}

// The declared mimetype comes from the client, so check the real bytes.
function sniffImageMime(buf: Buffer): string | null {
  if (buf.length < 12) return null;
  if (buf[0] === 0x89 && buf.toString('ascii', 1, 4) === 'PNG') return 'image/png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.toString('ascii', 0, 4) === 'GIF8') return 'image/gif';
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

function cleanImageUrl(raw: unknown): string | null {
  const url = String(raw || '').trim();
  return /^https:\/\/[^\s]{4,500}$/i.test(url) ? url : null;
}

const REPO_RE = /^([a-zA-Z0-9-]+)\/([a-zA-Z0-9._-]+)$/;

async function fetchJson(url: string): Promise<any | null> {
  const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
  if (!res.ok) return null;
  try {
    return await res.json();
  } catch {
    return null; // malformed JSON — treated the same as "not found"
  }
}

router.get('/request-bot', requireAuth, safe('/dashboard', async (req, res) => {
  const user = req.user as User;
  const requests = await db.listBotRequestsForUser(user.id);
  res.render('request-bot', { title: 'Request a Bot', requests });
}));

router.post('/request-bot', requireAuth, handleImageUpload, safe('/request-bot', async (req, res) => {
  const user = req.user as User;
  const repoInput = String(req.body.repo || '').trim().replace(/^https?:\/\/(www\.)?github\.com\//i, '').replace(/\.git$/i, '').replace(/\/+$/, '');
  const branch = String(req.body.branch || 'main').trim() || 'main';
  const costCoins = Math.min(500, Math.max(1, parseInt(req.body.costCoins, 10) || 10));

  const match = repoInput.match(REPO_RE);
  if (!match) {
    flash(req, 'error', 'Enter the repo as owner/repository, e.g. yourname/your-bot.');
    return res.redirect('/request-bot');
  }
  const [, owner, repo] = match;

  const activeRequest = await db.findActiveBotRequestByRepo(owner, repo);
  if (activeRequest) {
    flash(req, 'error', 'That repository already has a pending or approved request.');
    return res.redirect('/request-bot');
  }

  const catalog = await botsService.listBots();
  const alreadyListed = catalog.some(
    (b) => b.owner.toLowerCase() === owner.toLowerCase() && b.repo.toLowerCase() === repo.toLowerCase()
  );
  if (alreadyListed) {
    flash(req, 'error', 'That repository is already on the platform.');
    return res.redirect('/request-bot');
  }

  const jexhost = await fetchJson(`https://raw.githubusercontent.com/${owner}/${repo}/${branch}/jexhost.json`);
  if (!jexhost) {
    flash(req, 'error', `Could not find a valid jexhost.json in ${owner}/${repo} on branch "${branch}".`);
    return res.redirect('/request-bot');
  }

  // jexhost.json (above) is our own manifest — display info + the env
  // vars the deploy form asks for. It has nothing to do with what
  // Heroku itself needs to actually build the app: Heroku's
  // /app-setups API reads app.json straight out of the repo's tarball,
  // so without one there too, every real deploy of this bot will fail
  // partway through the build with a cryptic "app.json not found"
  // instead of failing here, up front, with a message that says why.
  const appJson = await fetchJson(`https://raw.githubusercontent.com/${owner}/${repo}/${branch}/app.json`);
  if (!appJson) {
    flash(req, 'error', `${owner}/${repo} also needs an app.json at its root on branch "${branch}" — that's the file Heroku itself reads to build and deploy the app. jexhost.json alone isn't enough. See https://devcenter.heroku.com/articles/app-json-schema for the format.`);
    return res.redirect('/request-bot');
  }

  const ownerEmail = String(jexhost['owner-verification'] || '').toLowerCase().trim();
  if (!ownerEmail || ownerEmail !== user.email.toLowerCase()) {
    flash(req, 'error', 'The "owner-verification" email in jexhost.json must match your account email.');
    return res.redirect('/request-bot');
  }

  const name = String(jexhost['bot-name'] || '').trim();
  if (!name) {
    flash(req, 'error', 'jexhost.json is missing "bot-name".');
    return res.redirect('/request-bot');
  }

  // A logo is required: uploaded file wins, then a pasted https URL,
  // then a "logo"/"image" the repo's own jexhost.json already declares.
  const file = (req as any).file as { buffer: Buffer } | undefined;
  const uploadMime = file ? sniffImageMime(file.buffer) : null;
  if (file && !uploadMime) {
    flash(req, 'error', 'That file is not a valid PNG, JPG, WebP or GIF image.');
    return res.redirect('/request-bot');
  }
  const typedUrl = cleanImageUrl(req.body.imageUrl);
  if (!file && String(req.body.imageUrl || '').trim() && !typedUrl) {
    flash(req, 'error', 'The image link must be a direct https:// URL to a picture.');
    return res.redirect('/request-bot');
  }
  const imageUrl = typedUrl || cleanImageUrl(jexhost.logo) || cleanImageUrl(jexhost.image);
  if (!file && !imageUrl) {
    flash(req, 'error', 'Add an image for your bot — upload one or paste a direct image link. It is shown on your bot\'s card in the catalog.');
    return res.redirect('/request-bot');
  }

  const created = await db.createBotRequest({
    userId: user.id,
    name,
    owner,
    repo,
    branch,
    tagline: jexhost.tagline || null,
    documentationLink: jexhost['documentation-link'] || null,
    sessionHelperUrl: jexhost['session-helper-url'] || null,
    costCoins,
    imageUrl: file ? null : imageUrl,
  });
  if (file && uploadMime) {
    await db.setBotRequestImage(created.id, file.buffer, uploadMime);
  }

  flash(req, 'success', `Request for "${name}" submitted — you'll hear back once an admin reviews it.`);
  res.redirect('/request-bot');
}));

router.post('/request-bot/:id/cancel', requireAuth, safe('/request-bot', async (req, res) => {
  const user = req.user as User;
  const request = await db.getBotRequestById(req.params.id);
  if (!request || request.user_id !== user.id) {
    flash(req, 'error', 'Request not found.');
    return res.redirect('/request-bot');
  }
  if (request.status !== 'pending') {
    flash(req, 'error', 'Only pending requests can be withdrawn.');
    return res.redirect('/request-bot');
  }
  await db.deleteBotRequest(request.id);
  flash(req, 'success', 'Request withdrawn.');
  res.redirect('/request-bot');
}));

// Public (like avatars) — the catalog cards load it with a plain <img>.
router.get('/bot-image/:id', safe('/deploy', async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const image = Number.isFinite(id) ? await db.getBotRequestImage(id) : null;
  if (!image) {
    res.status(404).end();
    return;
  }
  res.set('Content-Type', image.mimeType);
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Cache-Control', 'public, max-age=86400');
  res.send(image.imageData);
}));

export default router;
