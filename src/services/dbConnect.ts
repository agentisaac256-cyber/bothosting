import type { PoolConfig } from 'pg';

// One place that decides HOW we connect to Postgres, used by the app's own
// pool (db.ts) and by the import tool (importOldDb.ts), so they can't drift.
//
//  - Railway's private network (*.railway.internal) is already inside a
//    private network and does not speak TLS -> no SSL.
//  - localhost / bare docker hostnames -> no SSL.
//  - Anything else (Railway public proxy, Neon, Supabase...) -> SSL on,
//    without strict CA checking (those providers use their own CA chains).
//  - DATABASE_SSL=true|false forces it either way.
//
// We also strip sslmode / channel_binding from the URL ourselves. Newer `pg`
// versions print a scary warning about `sslmode=require` changing meaning
// (that's the "use libpqcompat=true&sslmode=require" noise in your logs) and
// we already decide SSL explicitly, so those params are redundant.

const STRIP_PARAMS = ['sslmode', 'channel_binding', 'ssl', 'sslcert', 'sslkey', 'sslrootcert', 'uselibpqcompat'];

function isPrivateHost(host: string): boolean {
  const h = host.toLowerCase();
  return (
    h === 'localhost' ||
    h === '127.0.0.1' ||
    h === '::1' ||
    h.endsWith('.railway.internal') ||
    !h.includes('.') // single-label names: docker-compose / internal service names
  );
}

export function parseTarget(rawUrl: string): { host: string; database: string } {
  try {
    const u = new URL(rawUrl);
    return { host: u.hostname.toLowerCase(), database: u.pathname.replace(/^\//, '') };
  } catch {
    return { host: '', database: '' };
  }
}

// Safe-to-display description (never includes user or password).
export function describeTarget(rawUrl: string): string {
  const t = parseTarget(rawUrl);
  return t.host ? `${t.host}/${t.database || '?'}` : 'invalid URL';
}

export function sameDatabase(a: string, b: string): boolean {
  const x = parseTarget(a);
  const y = parseTarget(b);
  return !!x.host && x.host === y.host && x.database === y.database;
}

export function buildPoolConfig(rawUrl: string, opts: { max?: number } = {}): PoolConfig {
  let connectionString = rawUrl;
  let host = '';
  let sslmode = '';
  try {
    const u = new URL(rawUrl);
    host = u.hostname;
    sslmode = (u.searchParams.get('sslmode') || '').toLowerCase();
    for (const key of STRIP_PARAMS) u.searchParams.delete(key);
    connectionString = u.toString();
  } catch {
    // not a parseable URL — hand it to pg untouched and let it report the error
  }

  const forced = (process.env.DATABASE_SSL || '').toLowerCase();
  let ssl: false | { rejectUnauthorized: false };
  if (forced === 'true' || forced === '1') ssl = { rejectUnauthorized: false };
  else if (forced === 'false' || forced === '0') ssl = false;
  else if (sslmode === 'disable') ssl = false;
  else if (isPrivateHost(host)) ssl = false;
  else ssl = { rejectUnauthorized: false };

  return {
    connectionString,
    ssl,
    max: opts.max ?? 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 15_000,
    keepAlive: true,
  };
}
