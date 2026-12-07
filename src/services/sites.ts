// Web hosting helpers: the plan list, and reading a user's PUBLIC GitHub
// repos with the token they got from "Continue with GitHub".
//
// Only public repos are supported on purpose: Heroku builds from a
// tarball URL, and a private repo would need the user's token embedded
// in that URL. We never ask for the `repo` scope or store their token.

import config from '../config';

export interface SitePlan {
  id: 'starter' | 'pro1' | 'pro2';
  name: string;
  available: boolean;
  usd: number; // price for the whole purchase
  coins: number; // JC charged now (0 for the free month)
  months: number;
  blurb: string;
}

/** Plan list shown like a compute-plan list. `freeEligible` = this account hasn't used its free month. */
export function getPlans(freeEligible = true): SitePlan[] {
  const s = config.sites;
  return [
    {
      id: 'starter',
      name: 'Starter',
      available: freeEligible,
      usd: 0,
      coins: 0,
      months: 1,
      blurb: freeEligible
        ? `First ${s.freeDays} days free for new GitHub accounts, then upgrade to Pro to keep it online`
        : 'Free month already used on this account',
    },
    { id: 'pro1', name: 'Pro · 1 month', available: true, usd: s.proUsd, coins: s.proCoins, months: 1, blurb: `${s.proCoins} hosting coins — renews monthly` },
    { id: 'pro2', name: 'Pro · 2 months', available: true, usd: s.proUsd * 2, coins: s.proCoins * 2, months: 2, blurb: `${s.proCoins * 2} hosting coins — 2 months up front, then monthly` },
  ];
}

export function findPlan(id: string): SitePlan | undefined {
  return getPlans(true).find((p) => p.id === id);
}

export interface GithubRepo {
  name: string;
  owner: string;
  fullName: string;
  branch: string;
  description: string | null;
  pushedAt: string | null;
  hasAppJson?: boolean;
  templates?: { node: string; static: string };
}

function ghHeaders(token: string): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'User-Agent': config.branding.siteName,
  };
}

const appJsonCache = new Map<string, { at: number; ok: boolean }>();
const APP_JSON_TTL_MS = 10 * 60 * 1000;

/** Does this public repo have an app.json at the root of the branch? */
export async function repoHasAppJson(owner: string, repo: string, branch: string): Promise<boolean> {
  const key = `${owner}/${repo}@${branch}`.toLowerCase();
  const hit = appJsonCache.get(key);
  if (hit && Date.now() - hit.at < APP_JSON_TTL_MS) return hit.ok;
  let ok = false;
  try {
    const res = await fetch(`https://raw.githubusercontent.com/${owner}/${repo}/${branch}/app.json`, {
      signal: AbortSignal.timeout(4000),
    });
    ok = res.ok;
  } catch {
    ok = false;
  }
  appJsonCache.set(key, { at: Date.now(), ok });
  return ok;
}

/** Drop the cached app.json answer (used by "Check again" after the user adds the file). */
export function forgetAppJson(owner: string, repo: string, branch: string): void {
  appJsonCache.delete(`${owner}/${repo}@${branch}`.toLowerCase());
}

/**
 * The app.json we ask people to add when their repo has none. Heroku reads
 * it to build the site. No PORT variable: the host sets PORT itself, the
 * site just has to listen on process.env.PORT.
 */
export function appJsonTemplate(owner: string, repo: string, description: string | null, kind: 'node' | 'static'): string {
  const buildpack = kind === 'static'
    ? 'https://github.com/heroku/heroku-buildpack-static'
    : 'https://github.com/heroku/heroku-buildpack-nodejs';
  return JSON.stringify(
    {
      name: repo,
      description: description || `${repo} website`,
      repository: `https://github.com/${owner}/${repo}`,
      keywords: [kind === 'static' ? 'static' : 'node', 'website'],
      success_url: '/',
      buildpacks: [{ url: buildpack }],
      env: {},
    },
    null,
    2
  );
}

export const STATIC_JSON_TEMPLATE = JSON.stringify({ root: '.', clean_urls: true }, null, 2);

/** The user's own public, non-archived repos (most recently pushed first), each flagged for app.json. */
export async function listPublicRepos(token: string): Promise<GithubRepo[]> {
  const res = await fetch(
    'https://api.github.com/user/repos?visibility=public&affiliation=owner&sort=pushed&per_page=40',
    { headers: ghHeaders(token), signal: AbortSignal.timeout(8000) }
  );
  if (!res.ok) throw new Error(`GitHub returned ${res.status}`);
  const data = (await res.json()) as any[];
  const repos: GithubRepo[] = data
    .filter((r) => !r.archived && !r.private)
    .map((r) => ({
      name: String(r.name),
      owner: String(r.owner?.login || ''),
      fullName: String(r.full_name),
      branch: String(r.default_branch || 'main'),
      description: r.description ? String(r.description) : null,
      pushedAt: r.pushed_at ? String(r.pushed_at) : null,
    }));
  await Promise.all(repos.map(async (r) => {
    r.hasAppJson = await repoHasAppJson(r.owner, r.name, r.branch);
    if (!r.hasAppJson) {
      r.templates = {
        node: appJsonTemplate(r.owner, r.name, r.description, 'node'),
        static: appJsonTemplate(r.owner, r.name, r.description, 'static'),
      };
    }
  }));
  return repos;
}

/** Re-checks with GitHub that this repo is public and belongs to the signed-in GitHub user. Never trust the form. */
export async function verifyOwnedPublicRepo(
  token: string,
  login: string,
  owner: string,
  repo: string
): Promise<{ ok: true; branch: string } | { ok: false; message: string }> {
  try {
    const res = await fetch(`https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`, {
      headers: ghHeaders(token),
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return { ok: false, message: "We couldn't find that repository on your GitHub." };
    const r: any = await res.json();
    if (r.private) return { ok: false, message: 'Only public repositories can be hosted for now.' };
    if (String(r.owner?.login || '').toLowerCase() !== login.toLowerCase()) {
      return { ok: false, message: 'You can only host repositories owned by your own GitHub account.' };
    }
    return { ok: true, branch: String(r.default_branch || 'main') };
  } catch {
    return { ok: false, message: "GitHub didn't respond — please try again." };
  }
}

export function tarballUrl(owner: string, repo: string, branch: string): string {
  return `https://github.com/${owner}/${repo}/tarball/${branch}`;
}
