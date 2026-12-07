// Thin wrapper around Heroku's Platform API.
//
// We use the /app-setups endpoint — the same one behind every "Deploy to
// Heroku" button. Given a source tarball URL (the bot's repo) plus env
// var overrides (SESSION_ID, app name, etc.), Heroku itself reads the
// app.json baked into that tarball, provisions any addons/buildpacks it
// declares, creates the app, sets the config vars, and kicks off the
// build — so this file doesn't need to duplicate any of that logic.
//
// Deploys can be spread across several Heroku accounts (see the
// heroku_accounts table / admin "Heroku" page), so every function here
// takes the API key to use as an explicit first argument rather than
// reading one fixed key off config — callers resolve the right key per
// deployment via db.resolveHerokuApiKey().
//
// Docs: https://devcenter.heroku.com/articles/platform-api-reference#app-setup

import config from '../config';

const HEROKU_API = 'https://api.heroku.com';

interface HerokuError extends Error {
  status?: number;
  herokuBody?: unknown;
}

function assertConfigured(apiKey: string | null | undefined): asserts apiKey is string {
  if (!apiKey) {
    const err: any = new Error(
      'No Heroku API key available for this action. Add one from Admin → Heroku, or set HEROKU_API_KEY in .env.'
    );
    err.code = 'HEROKU_NOT_CONFIGURED';
    throw err;
  }
}

function headers(apiKey: string): Record<string, string> {
  return {
    Accept: 'application/vnd.heroku+json; version=3',
    Authorization: `Bearer ${apiKey}`,
    'Content-Type': 'application/json',
  };
}

async function herokuRequest(apiKey: string, pathname: string, options: any = {}): Promise<any> {
  const res = await fetch(`${HEROKU_API}${pathname}`, {
    ...options,
    headers: headers(apiKey),
  });
  const data: any = await res.json().catch(() => ({}));
  if (!res.ok) {
    const message = data.message || data.id || `Heroku API error (${res.status})`;
    const err: HerokuError = new Error(message);
    err.status = res.status;
    err.herokuBody = data;
    throw err;
  }
  return data;
}

/** Kick off a deploy. apiKey: the Heroku account to deploy under. sourceBlobUrl: tarball URL for the bot's repo/branch. appName: desired Heroku app name (Heroku rejects the request if it's already taken — see isNameTakenError()). env: key/value overrides, e.g. { SESSION_ID: '...' } */
export async function createAppSetup(
  apiKey: string,
  { sourceBlobUrl, appName, env }: { sourceBlobUrl: string; appName?: string; env: Record<string, string> }
): Promise<any> {
  assertConfigured(apiKey);
  const body: Record<string, unknown> = {
    source_blob: { url: sourceBlobUrl },
    overrides: { env },
  };
  if (appName) body.app = { name: appName };
  return herokuRequest(apiKey, '/app-setups', { method: 'POST', body: JSON.stringify(body) });
}

/**
 * Is this app name already in use on Heroku? Names are global across all
 * Heroku accounts, but an API key can only see its own apps, so:
 *   200 -> ours, taken
 *   403 -> exists but belongs to someone else, taken
 *   404 -> doesn't exist, free
 * Anything else (401, 429, 5xx, timeout, network) is 'unknown' — callers
 * should NOT treat that as taken or free.
 */
export async function appNameStatus(apiKey: string, name: string): Promise<'taken' | 'free' | 'unknown'> {
  try {
    const res = await fetch(`${HEROKU_API}/apps/${encodeURIComponent(name)}`, {
      headers: headers(apiKey),
      signal: AbortSignal.timeout(5000),
    });
    if (res.status === 200 || res.status === 403) return 'taken';
    if (res.status === 404) return 'free';
    return 'unknown';
  } catch {
    return 'unknown';
  }
}

/** True if an error thrown by createAppSetup() means "that app name is taken". */
export function isNameTakenError(err: any): boolean {
  if (!err || (err.status !== 422 && err.status !== 409)) return false;
  return /already\s+(been\s+)?taken|name is taken/i.test(String(err.message || ''));
}

/** Poll the status of a previously-created app setup. */
/** The app's real public URL (it has a random suffix, e.g. https://name-1e9cd33a97f1.herokuapp.com/). */
export async function getAppWebUrl(apiKey: string, appName: string): Promise<string | null> {
  assertConfigured(apiKey);
  const app = await herokuRequest(apiKey, `/apps/${appName}`);
  return app.web_url || null;
}

export async function getAppSetup(apiKey: string, appSetupId: string): Promise<any> {
  assertConfigured(apiKey);
  return herokuRequest(apiKey, `/app-setups/${appSetupId}`);
}

/**
 * Fetches a build's metadata, including `output_stream_url` — a
 * plain-text HTTP stream of the actual `npm install`/build output
 * (the same thing `heroku builds:output` shows), separate from the
 * app-setups status object which only ever gives a one-line summary.
 * The URL is only live while the build is running; once it finishes
 * the stream just ends.
 */
export async function getBuild(apiKey: string, appName: string, buildId: string): Promise<any> {
  assertConfigured(apiKey);
  return herokuRequest(apiKey, `/apps/${appName}/builds/${buildId}`);
}

/**
 * Update config vars on an app that's already deployed — e.g. a fresh
 * SESSION_ID after the old one expired. Heroku only touches the keys
 * you send here; every other existing config var on the app is left
 * alone. Setting a config var triggers a new release, which restarts
 * the app's dynos automatically — no separate restart call needed.
 */
export async function updateConfigVars(apiKey: string, appName: string, vars: Record<string, string>): Promise<any> {
  assertConfigured(apiKey);
  return herokuRequest(apiKey, `/apps/${appName}/config-vars`, {
    method: 'PATCH',
    body: JSON.stringify(vars),
  });
}

/** Reads an app's current config vars (key -> value). */
export async function getConfigVars(apiKey: string, appName: string): Promise<Record<string, string>> {
  assertConfigured(apiKey);
  return herokuRequest(apiKey, `/apps/${appName}/config-vars`);
}

/** Restarts every dyno on the app (kills them; the formation manager brings them straight back up). */
export async function restartApp(apiKey: string, appName: string): Promise<any> {
  assertConfigured(apiKey);
  return herokuRequest(apiKey, `/apps/${appName}/dynos`, { method: 'DELETE' });
}

/**
 * Scales the web dyno formation. quantity: 0 stops the app (dynos shut
 * down, nothing is deleted, no compute is billed while at 0), quantity: 1
 * resumes it. Used for the "Stop app" action and for the renewal-billing
 * sweep pausing an app that couldn't be charged.
 */
export async function scaleWebDyno(apiKey: string, appName: string, quantity: number): Promise<any> {
  assertConfigured(apiKey);
  return herokuRequest(apiKey, `/apps/${appName}/formation`, {
    method: 'PATCH',
    body: JSON.stringify({ updates: [{ type: 'web', quantity }] }),
  });
}

/** Permanently deletes the app. There's no undo on Heroku's side. */
export async function deleteApp(apiKey: string, appName: string): Promise<any> {
  assertConfigured(apiKey);
  return herokuRequest(apiKey, `/apps/${appName}`, { method: 'DELETE' });
}

/**
 * Rebuilds the app from the latest code at sourceBlobUrl, leaving all
 * existing config vars untouched — for pulling in an upstream fix to
 * the bot's code without re-entering SESSION_ID or anything else.
 */
export async function createBuild(apiKey: string, appName: string, sourceBlobUrl: string): Promise<any> {
  assertConfigured(apiKey);
  return herokuRequest(apiKey, `/apps/${appName}/builds`, {
    method: 'POST',
    body: JSON.stringify({ source_blob: { url: sourceBlobUrl } }),
  });
}

/**
 * Opens a Heroku log session for an app — the same primitive behind
 * `heroku logs`. With tail:true the returned logplex_url is a
 * text/event-stream you keep open for live logs; with tail:false it's
 * a one-shot snapshot of the last `lines` entries. Used for the "View
 * logs" page so users can see their bot's runtime output/errors
 * without needing Heroku CLI access.
 */
export async function createLogSession(
  apiKey: string,
  appName: string,
  { lines = 200, tail = false, dyno = 'web.1', source = 'app' }: { lines?: number; tail?: boolean; dyno?: string | null; source?: string | null } = {}
): Promise<any> {
  assertConfigured(apiKey);
  // null = don't filter on that field (e.g. source:null also returns
  // Heroku's own router lines — H10 "app crashed", R14 memory, etc.).
  const body: Record<string, unknown> = { lines, tail };
  if (dyno) body.dyno = dyno;
  if (source) body.source = source;
  return herokuRequest(apiKey, `/apps/${appName}/log-sessions`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

/** A snapshot of an app's recent log output as plain text (app output + Heroku router/dyno lines). */
export async function fetchRecentLogs(apiKey: string, appName: string, lines = 200): Promise<string> {
  const session = await createLogSession(apiKey, appName, { lines, tail: false, dyno: null, source: null });
  const res = await fetch(session.logplex_url, { signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error(`Log fetch failed (${res.status})`);
  return (await res.text()).trim();
}

/**
 * Checks that a key actually works, for the "Validate" button on the
 * admin Heroku page — hits the cheapest authenticated endpoint there
 * is (the account's own info) rather than anything that could create
 * or touch an app.
 */
export async function verifyApiKey(apiKey: string | null | undefined): Promise<{ valid: boolean; email?: string; error?: string }> {
  if (!apiKey) return { valid: false, error: 'No API key provided.' };
  try {
    const account = await herokuRequest(apiKey, '/account');
    return { valid: true, email: account.email };
  } catch (err: any) {
    return { valid: false, error: err.message };
  }
}

// True if there's at least a legacy fallback key in .env — accounts
// added from Admin → Heroku are checked separately (they're async,
// DB-backed), this only covers the single-key config path.
export function isConfigured(): boolean {
  return Boolean(config.heroku.apiKey);
}
