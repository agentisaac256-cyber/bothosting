// Minimal GitHub OAuth (authorization code flow) — same shape as
// googleAuth.ts: isConfigured(), buildAuthorizeUrl(ref), readState(state),
// exchangeCodeForProfile(code). No passport dependency.

import crypto from 'crypto';
import config from '../config';

const AUTH_URL = 'https://github.com/login/oauth/authorize';
const TOKEN_URL = 'https://github.com/login/oauth/access_token';
const USER_URL = 'https://api.github.com/user';
const EMAILS_URL = 'https://api.github.com/user/emails';

const clientId = config.oauth.github.clientId;
const clientSecret = config.oauth.github.clientSecret;
const redirectUri = `${config.server.baseUrl}/auth/github/callback`;

const STATE_SECRET = config.server.sessionSecret;

function sign(payload: string): string {
  return crypto.createHmac('sha256', STATE_SECRET).update(payload).digest('hex');
}

export function isConfigured(): boolean {
  return config.oauth.github.enabled;
}

export function buildAuthorizeUrl(ref: string, purpose = ''): string {
  const payload = JSON.stringify({ ref: ref || '', purpose, nonce: crypto.randomBytes(16).toString('hex') });
  const state = `${Buffer.from(payload).toString('base64url')}.${sign(payload)}`;

  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    scope: 'read:user user:email',
    state,
    allow_signup: 'true',
  });
  return `${AUTH_URL}?${params.toString()}`;
}

export function readState(state: unknown): { ref: string; purpose: string } {
  try {
    const [encoded, sig] = String(state || '').split('.');
    const payload = Buffer.from(encoded, 'base64url').toString('utf8');
    if (!sig || sign(payload) !== sig) return { ref: '', purpose: '' };
    const data = JSON.parse(payload);
    return { ref: data.ref || '', purpose: data.purpose || '' };
  } catch {
    return { ref: '', purpose: '' };
  }
}

interface GithubEmail {
  email: string;
  primary: boolean;
  verified: boolean;
}

// Also returns the access token + login so Web hosting can list the
// user's public repos. The token is only ever kept in their server-side
// session, never in the database. requireEmail=false is for a
// logged-in user just connecting GitHub (no account is being created).
export async function exchangeCodeForProfile(
  code: string,
  requireEmail = true
): Promise<{ email: string; token: string; login: string }> {
  const tokenRes = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      code,
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: redirectUri,
    }),
  });
  if (!tokenRes.ok) throw new Error(`GitHub token exchange failed (${tokenRes.status})`);
  const tokenData: any = await tokenRes.json();
  if (!tokenData.access_token) throw new Error(tokenData.error_description || 'GitHub did not return an access token.');

  const authHeaders = {
    Authorization: `Bearer ${tokenData.access_token}`,
    Accept: 'application/vnd.github+json',
    'User-Agent': config.branding.siteName,
  };

  const userRes = await fetch(USER_URL, { headers: authHeaders });
  if (!userRes.ok) throw new Error(`GitHub profile fetch failed (${userRes.status})`);
  const user = (await userRes.json()) as { email?: string | null; login?: string };

  // GitHub only returns `email` on the user object if it's public;
  // most accounts keep it private, so fall back to the emails endpoint
  // and pick the primary, verified address.
  let email: string | null = user.email || null;
  if (!email) {
    const emailsRes = await fetch(EMAILS_URL, { headers: authHeaders });
    if (emailsRes.ok) {
      const emails = (await emailsRes.json()) as GithubEmail[];
      const primary = emails.find((e) => e.primary && e.verified) || emails.find((e) => e.verified);
      email = primary ? primary.email : null;
    }
  }

  if (!email && requireEmail) throw new Error('Your GitHub account has no public or verified email to sign up with.');
  return { email: String(email || '').toLowerCase(), token: String(tokenData.access_token), login: String(user.login || '') };
}
