// Availability check for a new app name: format -> our DB -> Heroku.
//
// The DB is authoritative (and backed by a unique index, see db.init()).
// Heroku is a best-effort second opinion: app names are global across ALL
// Heroku accounts, so a name can be free in our DB and still be taken by
// someone else's app. If Heroku can't be reached we don't block the user
// — the deploy itself will be rejected by Heroku and refunded.

import * as db from '../db';
import config from '../config';
import * as heroku from './heroku';
import { validateAppName, NAME_TAKEN_MESSAGE } from './appNameRules';

export type NameCheck =
  | { available: true; verifiedOnHeroku: boolean }
  | { available: false; reason: 'invalid' | 'taken'; message: string };

/** Same key the deploy route would use, so the check sees the same Heroku view. */
export async function resolveCheckApiKey(): Promise<string | null> {
  const account = await db.pickAvailableHerokuAccount();
  return account ? account.api_key : config.heroku.apiKey || null;
}

export async function checkAppNameAvailable(name: string, apiKey?: string | null): Promise<NameCheck> {
  const format = validateAppName(name);
  if (!format.valid) return { available: false, reason: 'invalid', message: format.message };

  if (await db.isAppNameTaken(name)) {
    return { available: false, reason: 'taken', message: NAME_TAKEN_MESSAGE };
  }

  const key = apiKey === undefined ? await resolveCheckApiKey() : apiKey;
  if (!key) return { available: true, verifiedOnHeroku: false };

  const onHeroku = await heroku.appNameStatus(key, name);
  if (onHeroku === 'taken') return { available: false, reason: 'taken', message: NAME_TAKEN_MESSAGE };
  return { available: true, verifiedOnHeroku: onHeroku === 'free' };
}
