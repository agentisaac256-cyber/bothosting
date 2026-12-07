// "Deploy any bot": a user pastes the URL of a PUBLIC GitHub repository and we
// deploy it. This module only parses + checks the URL and reads a few facts
// from GitHub; nothing here touches coins or Heroku.
//
// Safety notes
//  * Only github.com repositories are accepted, and every request goes to a
//    fixed GitHub host (api.github.com / raw.githubusercontent.com) with the
//    owner/repo re-validated, so a pasted URL can't make the server fetch
//    arbitrary addresses.
//  * The repo must be public (a private repo 404s), reasonably small, and look
//    like a deployable app (package.json / app.json / Procfile / ...).

export interface ParsedRepo { owner: string; repo: string; branch: string | null }

export interface RepoInfo {
  owner: string;
  repo: string;
  branch: string;
  name: string;
  description: string | null;
  logo: string | null;
  sizeKb: number | null;
  appJson: Record<string, any> | null;
}

export class RepoError extends Error {}

const OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const REPO_RE = /^[A-Za-z0-9._-]{1,100}$/;
const MAX_SIZE_KB = 300 * 1024; // Heroku's compiled slug limit is 500MB; leave room for node_modules

export const ENABLED = !/^(0|false|off|no)$/i.test(process.env.ALLOW_CUSTOM_REPOS || 'true');

export function parseRepoInput(input: unknown): ParsedRepo {
  let text = String(input || '').trim();
  if (!text) throw new RepoError('Paste the GitHub link of the bot you want to deploy.');
  if (text.length > 300) throw new RepoError('That link is too long.');

  text = text.replace(/^git\+/, '').replace(/^git@github\.com:/i, 'https://github.com/');
  // "owner/repo" shorthand
  if (/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(text)) text = `https://github.com/${text}`;
  if (!/^https?:\/\//i.test(text)) text = `https://${text}`;

  let url: URL;
  try { url = new URL(text); } catch { throw new RepoError("That doesn't look like a valid link."); }
  if (!/^(www\.)?github\.com$/i.test(url.hostname)) {
    throw new RepoError('Only GitHub repositories are supported — paste a link like https://github.com/owner/repo');
  }

  const parts = url.pathname.split('/').filter(Boolean);
  if (parts.length < 2) throw new RepoError('Paste the full repository link: https://github.com/owner/repo');
  const owner = parts[0];
  const repo = parts[1].replace(/\.git$/i, '');
  if (!OWNER_RE.test(owner) || !REPO_RE.test(repo) || repo === '.' || repo === '..') {
    throw new RepoError("That doesn't look like a valid repository link.");
  }

  let branch: string | null = null;
  if (parts[2] === 'tree' && parts[3]) {
    const b = decodeURIComponent(parts.slice(3).join('/'));
    if (/^[A-Za-z0-9._\/-]{1,100}$/.test(b) && !b.includes('..')) branch = b;
  }
  return { owner, repo, branch };
}

function ghHeaders(): Record<string, string> {
  const h: Record<string, string> = { 'User-Agent': 'jex-platform', Accept: 'application/vnd.github+json' };
  if (process.env.GITHUB_API_TOKEN) h.Authorization = `Bearer ${process.env.GITHUB_API_TOKEN}`;
  return h;
}

async function rawText(owner: string, repo: string, branch: string, file: string): Promise<string | null> {
  try {
    const res = await fetch(
      `https://raw.githubusercontent.com/${owner}/${repo}/${encodeURI(branch)}/${file}`,
      { signal: AbortSignal.timeout(6000) }
    );
    if (!res.ok) return null;
    return (await res.text()).slice(0, 200_000);
  } catch {
    return null;
  }
}

export async function inspectRepo(parsed: ParsedRepo): Promise<RepoInfo> {
  let owner = parsed.owner;
  let repo = parsed.repo;
  let branch = parsed.branch;
  let description: string | null = null;
  let sizeKb: number | null = null;
  let apiOk = false;

  try {
    const res = await fetch(`https://api.github.com/repos/${owner}/${repo}`, {
      headers: ghHeaders(),
      signal: AbortSignal.timeout(8000),
    });
    if (res.status === 404) {
      throw new RepoError("We couldn't find that repository. Check the link — and it must be PUBLIC (private repos can't be deployed).");
    }
    if (res.ok) {
      const data: any = await res.json();
      if (data.private) throw new RepoError('That repository is private — only public repositories can be deployed.');
      if (data.disabled) throw new RepoError('That repository is disabled on GitHub.');
      owner = data.owner?.login || owner;
      repo = data.name || repo;
      branch = branch || data.default_branch || 'main';
      description = data.description || null;
      sizeKb = typeof data.size === 'number' ? data.size : null;
      apiOk = true;
    }
    // 403/429 = GitHub's unauthenticated rate limit: fall back to raw checks below
  } catch (err) {
    if (err instanceof RepoError) throw err;
    // network hiccup talking to the API: fall back to raw checks
  }

  if (sizeKb !== null && sizeKb > MAX_SIZE_KB) {
    throw new RepoError(`That repository is too large to deploy (${Math.round(sizeKb / 1024)}MB).`);
  }

  // Without the API we don't know the default branch: try the usual two.
  const branches = branch ? [branch] : ['main', 'master'];
  let chosen: string | null = null;
  let appJsonText: string | null = null;
  let hasEntry = false;
  for (const b of branches) {
    const [pkg, app, procfile, req, docker] = await Promise.all([
      rawText(owner, repo, b, 'package.json'),
      rawText(owner, repo, b, 'app.json'),
      rawText(owner, repo, b, 'Procfile'),
      rawText(owner, repo, b, 'requirements.txt'),
      rawText(owner, repo, b, 'Dockerfile'),
    ]);
    if (pkg !== null || app !== null || procfile !== null || req !== null || docker !== null) {
      chosen = b;
      appJsonText = app;
      hasEntry = true;
      break;
    }
  }

  if (!hasEntry) {
    throw new RepoError(
      apiOk
        ? "That repository doesn't look like a deployable app — we couldn't find a package.json, app.json or Procfile at its top level."
        : "We couldn't read that repository. Check the link, make sure it's public and has a package.json or app.json at its top level."
    );
  }

  let appJson: Record<string, any> | null = null;
  if (appJsonText) {
    try { appJson = JSON.parse(appJsonText); } catch { appJson = null; }
  }
  const logo = String(appJson?.logo || appJson?.icon || '').trim();
  const name = String(appJson?.name || repo).replace(/[<>]/g, '').trim().slice(0, 60) || repo;

  return {
    owner,
    repo,
    branch: chosen as string,
    name,
    description: (description || (appJson?.description ? String(appJson.description) : null))?.replace(/[<>]/g, '').slice(0, 140) || null,
    logo: /^https?:\/\//i.test(logo) ? logo : null,
    sizeKb,
    appJson,
  };
}

// Heroku app.json env -> the form fields the deploy page renders.
// Entries Heroku generates itself (generator: "secret") are left out.
export function envFromAppJson(appJson: Record<string, any> | null): Record<string, { description?: string; value?: string; required?: boolean }> {
  const out: Record<string, { description?: string; value?: string; required?: boolean }> = {};
  const env = appJson && typeof appJson.env === 'object' ? appJson.env : {};
  for (const [key, def] of Object.entries<any>(env)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(key)) continue;
    if (typeof def === 'string') { out[key] = { value: def, required: false }; continue; }
    if (!def || typeof def !== 'object' || def.generator) continue;
    out[key] = {
      description: def.description ? String(def.description).slice(0, 300) : '',
      value: def.value !== undefined && def.value !== null ? String(def.value) : '',
      required: def.required === true || (def.required === undefined && def.value === undefined),
    };
  }
  return out;
}
