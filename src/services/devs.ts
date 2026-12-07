// Devs/Team page content — editable from Admin -> Devs without touching
// code. Stored as one JSON blob in the existing `settings` table (key
// `devsConfig`), the same key/value store services/settings.ts uses for
// the coin-economy numbers. config/devs.json is only a one-time seed for
// a fresh install; once an admin saves an edit, the DB row is the source
// of truth (writing straight to the JSON file wouldn't survive a restart
// on hosts with an ephemeral filesystem — the same reason the bot catalog
// moved into the DB).

import fs from 'fs';
import path from 'path';
import { CONFIG_DIR } from '../paths';
import type { DevEntry } from '../types';
import type * as dbModule from '../db';

const SETTINGS_KEY = 'devsConfig';
const SEED_PATH = path.join(CONFIG_DIR, 'devs.json');

let cache: DevEntry[] | null = null;

function seedDefaults(): DevEntry[] {
  try {
    return JSON.parse(fs.readFileSync(SEED_PATH, 'utf8'));
  } catch {
    return [];
  }
}

export async function init(db: typeof dbModule): Promise<DevEntry[]> {
  const stored = await db.getAllSettings();
  if (stored[SETTINGS_KEY]) {
    try {
      cache = JSON.parse(stored[SETTINGS_KEY]);
      return cache as DevEntry[];
    } catch {
      // fall through to seed if the stored value is somehow malformed
    }
  }
  cache = seedDefaults();
  return cache;
}

// Synchronous — safe to call from anywhere, always returns the
// currently-active list (the seed file's contents until init() has run
// once, which server.ts does before app.listen()).
export function get(): DevEntry[] {
  return cache || seedDefaults();
}

export async function update(db: typeof dbModule, list: DevEntry[]): Promise<DevEntry[]> {
  await db.setSettings({ [SETTINGS_KEY]: JSON.stringify(list) });
  cache = list;
  return cache;
}
