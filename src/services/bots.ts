import path from 'path';
import fs from 'fs';
import config from '../config';
import { DATA_DIR } from '../paths';
import * as db from '../db';
import type { Bot } from '../types';
import { envFromAppJson } from './customRepo';
import * as settings from './settings';

// The deploy catalog lives entirely in the `bots` DB table — no bundled
// data/bots.json. Every bot (including the original flagship four) is
// added the same way: submitted via Request a Bot, approved from
// Admin -> Bot Requests.
// A bot's own stored price can never be HIGHER than the platform deploy price
// (Admin -> Settings). Old bots were saved with a fixed price, so without this
// lowering the platform price would not change what they cost.
function capped(bot: Bot): Bot {
  const cap = settings.get().deployCostCoins;
  return bot.costCoins > cap ? { ...bot, costCoins: cap } : bot;
}

export async function listBots(): Promise<Bot[]> {
  return (await db.listCommunityBots()).map(capped);
}

// Catalog + bots deployed from a pasted GitHub URL (admin screens, and
// resolving the bot behind a deployment).
export async function listAllBots(): Promise<Bot[]> {
  return (await db.listAllBots()).map(capped);
}

// Catalog image: the bot's own logo, read from its repo's app.json
// ("logo" or "icon") — the same source Malvin Host uses. Found URLs are
// saved on the bot row so GitHub is only hit once per bot; bots with no
// logo are re-checked at most once an hour. Never throws.
const imageCheckedAt = new Map<number, number>();
const IMAGE_RECHECK_MS = 60 * 60 * 1000;

async function fetchLogoFromRepo(bot: Bot): Promise<string | null> {
  const branches = Array.from(new Set([bot.branch, 'main', 'master'].filter(Boolean)));
  for (const branch of branches) {
    try {
      const res = await fetch(
        `https://raw.githubusercontent.com/${bot.owner}/${bot.repo}/${branch}/app.json`,
        { signal: AbortSignal.timeout(4000) }
      );
      if (!res.ok) continue;
      const appJson = (await res.json()) as { logo?: string; icon?: string };
      const url = String(appJson.logo || appJson.icon || '').trim();
      return /^https?:\/\//i.test(url) ? url : null;
    } catch {
      // try the next branch
    }
  }
  return null;
}

export async function listBotsWithImages(): Promise<Bot[]> {
  const bots = await listBots();
  const now = Date.now();
  await Promise.all(
    bots.map(async (bot) => {
      if (bot.imageUrl) return;
      const last = imageCheckedAt.get(bot.id) || 0;
      if (now - last < IMAGE_RECHECK_MS) return;
      imageCheckedAt.set(bot.id, now);
      const url = await fetchLogoFromRepo(bot);
      if (url) {
        bot.imageUrl = url;
        try { await db.setBotImageUrl(bot.id, url); } catch { /* best effort */ }
      }
    })
  );
  return bots;
}

export function getRepoUrl(bot: Bot): string {
  return `https://github.com/${bot.owner}/${bot.repo}`;
}

export async function getBotBySlug(slug: string): Promise<Bot | null> {
  const bot = await db.getCommunityBotBySlug(slug);
  return bot ? capped(bot) : null;
}

function slugify(name: string): string {
  return (
    String(name || '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'bot'
  );
}

// Guarantees a slug that's unique across the catalog — appending -2,
// -3, etc. on collision.
export async function generateUniqueSlug(name: string): Promise<string> {
  const existing = await db.listAllBots();
  const taken = new Set(existing.map((b) => b.slug));
  const base = slugify(name);
  let candidate = base;
  let n = 2;
  while (taken.has(candidate)) {
    candidate = `${base}-${n}`;
    n += 1;
  }
  return candidate;
}

// Each bot can declare its own pairing site in its jexhost.json entry;
// bots that leave it blank fall back to the shared one in config.
export function getSessionHelperUrl(bot: Bot): string {
  return bot.sessionHelperUrl || config.sessionHelperUrl || '';
}

// Every bot's env-var manifest lives in jexhost.json at the root of its
// repo — the same file that identifies/verifies ownership when the bot
// is first requested (see routes/botRequests.ts). This is the platform's
// own manifest and is unrelated to Heroku's app.json: Heroku's
// /app-setups API reads app.json straight out of the repo's tarball on
// its own (see services/heroku.ts) — that's Heroku's requirement on the
// bot repo itself, not something this file controls.
function rawManifestUrl(bot: Bot): string {
  return `https://raw.githubusercontent.com/${bot.owner}/${bot.repo}/${bot.branch}/jexhost.json`;
}

export function tarballUrl(bot: Bot): string {
  return `https://github.com/${bot.owner}/${bot.repo}/tarball/${bot.branch}`;
}

function cachedManifestPath(bot: Bot): string {
  return path.join(DATA_DIR, 'manifest-cache', `${bot.slug}.json`);
}

interface ManifestEnvDef {
  description?: string;
  value?: string;
  required?: boolean;
}

export interface BotManifest {
  env?: Record<string, ManifestEnvDef>;
  [key: string]: unknown;
}

export interface EnvField {
  key: string;
  description: string;
  default: string;
  required: boolean;
}

/**
 * Fetch a bot's manifest straight from GitHub so the deploy form always
 * reflects whatever the repo currently declares. Falls back to a bundled
 * cache copy (data/manifest-cache/<slug>.json) if the live fetch fails
 * for any reason — offline dev, GitHub rate limits, etc. Most bots have
 * no bundled cache (they're not known until a request is approved), so
 * a failed live fetch for one just surfaces an empty env list rather
 * than throwing.
 */
export async function getManifest(bot: Bot): Promise<{ manifest: BotManifest; source: 'live' | 'cache' | 'unavailable' }> {
  try {
    const res = await fetch(rawManifestUrl(bot), { signal: AbortSignal.timeout(6000) });
    if (res.ok) {
      const manifest = (await res.json()) as BotManifest;
      return { manifest, source: 'live' };
    }
  } catch {
    // fall through to cache
  }
  // A bot pasted by URL has no jexhost.json: use the env block from its
  // Heroku app.json, which is what Heroku itself will ask for anyway.
  if (bot.custom) {
    try {
      const res = await fetch(
        `https://raw.githubusercontent.com/${bot.owner}/${bot.repo}/${bot.branch}/app.json`,
        { signal: AbortSignal.timeout(6000) }
      );
      if (res.ok) {
        const appJson = (await res.json()) as Record<string, any>;
        return { manifest: { env: envFromAppJson(appJson) }, source: 'live' };
      }
    } catch {
      // no usable app.json — the form just shows the extra-variables box
    }
    return { manifest: { env: {} }, source: 'unavailable' };
  }
  const cachePath = cachedManifestPath(bot);
  if (fs.existsSync(cachePath)) {
    const cached = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    return { manifest: cached, source: 'cache' };
  }
  return { manifest: { env: {} }, source: 'unavailable' };
}

/**
 * Normalize jexhost.json's `env` block into a flat array the view can loop
 * over. SESSION_ID is always guaranteed to be present (and required)
 * regardless of how the manifest itself flags it, since the deploy form
 * always needs it.
 */
export function buildEnvFields(manifest: BotManifest, opts: { forceSession?: boolean } = {}): EnvField[] {
  const forceSession = opts.forceSession !== false;
  const declared = manifest.env || {};
  const fields: EnvField[] = Object.entries(declared).map(([key, def]) => ({
    key,
    description: def.description || '',
    default: def.value || '',
    required: forceSession && key === 'SESSION_ID' ? true : Boolean(def.required),
  }));

  if (forceSession && !fields.some((f) => f.key === 'SESSION_ID')) {
    fields.unshift({
      key: 'SESSION_ID',
      description: 'The paired WhatsApp session string for this bot.',
      default: '',
      required: true,
    });
  }

  return fields;
}
