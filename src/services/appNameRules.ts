// Pure format rules for app names — no DB/config/network imports on
// purpose, so this file can be unit-tested on its own and shared by the
// route, the check-name endpoint and anything else that needs it.
//
// Heroku's own rules: starts with a letter, lowercase letters/numbers/
// dashes only, 3-30 characters. We additionally forbid a trailing dash.

export const APP_NAME_MIN = 3;
export const APP_NAME_MAX = 30;
export const APP_NAME_RE = /^[a-z][a-z0-9-]{1,28}[a-z0-9]$/;

export type NameValidation = { valid: true } | { valid: false; message: string };

/** Trim + lowercase whatever the client sent. */
export function normalizeAppName(raw: unknown): string {
  return String(raw ?? '').trim().toLowerCase();
}

export function validateAppName(name: string): NameValidation {
  if (!name) return { valid: false, message: 'Enter an app name.' };
  if (name.length < APP_NAME_MIN) {
    return { valid: false, message: `App name must be at least ${APP_NAME_MIN} characters.` };
  }
  if (name.length > APP_NAME_MAX) {
    return { valid: false, message: `App name can be at most ${APP_NAME_MAX} characters.` };
  }
  if (!/^[a-z]/i.test(name)) {
    return { valid: false, message: 'App name must start with a letter.' };
  }
  if (!/^[a-z0-9-]+$/.test(name)) {
    return { valid: false, message: 'Use lowercase letters, numbers and dashes only.' };
  }
  if (name.endsWith('-')) {
    return { valid: false, message: 'App name cannot end with a dash.' };
  }
  // Defensive: should be unreachable if the checks above are right.
  if (!APP_NAME_RE.test(name)) {
    return { valid: false, message: 'App name must be 3-30 characters: lowercase letters, numbers and dashes, starting with a letter.' };
  }
  return { valid: true };
}

export const NAME_TAKEN_MESSAGE = 'That name is already taken, please choose another.';
