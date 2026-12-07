import session from 'express-session';
import { openDatabase } from '../sqlite';

// Anything with a pg-style query(): the SQLite file below, or the Postgres pool.
type Runner = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> };

// Login sessions. On Postgres they live in the app_sessions table (so logins survive
// redeploys); on the SQLite fallback, in their OWN small SQLite file next to the main database.
// Sessions change on nearly every request; keeping them out of the main file
// means those writes never force a re-save of the (much larger) main database.
const DAY = 24 * 60 * 60 * 1000;

export class DbSessionStore extends session.Store {
  private ready: Promise<Runner>;
  private lastTouch = new Map<string, number>();

  /** `source` is a SQLite file path, or an existing Postgres pool. */
  constructor(source: string | Runner) {
    super();
    const open: Promise<Runner> = typeof source === 'string' ? openDatabase(source) : Promise.resolve(source);
    this.ready = open.then(async (db) => {
      await db.query(
        `CREATE TABLE IF NOT EXISTS app_sessions (sid TEXT PRIMARY KEY, sess TEXT NOT NULL, expire BIGINT NOT NULL)`
      );
      await db.query(`CREATE INDEX IF NOT EXISTS idx_app_sessions_expire ON app_sessions(expire)`);
      return db;
    });
    const timer = setInterval(() => {
      this.ready
        .then((db) => db.query(`DELETE FROM app_sessions WHERE expire <= $1`, [Date.now()]))
        .catch(() => {});
    }, 15 * 60 * 1000);
    timer.unref();
  }

  private expiry(sess: session.SessionData): number {
    const e = sess?.cookie?.expires;
    return e ? new Date(e).getTime() : Date.now() + DAY;
  }

  get(sid: string, cb: (err?: any, sess?: session.SessionData | null) => void): void {
    this.ready
      .then((db) => db.query(`SELECT sess FROM app_sessions WHERE sid = $1 AND expire > $2`, [sid, Date.now()]))
      .then(({ rows }) => cb(null, rows.length ? JSON.parse(rows[0].sess) : null))
      .catch((err) => cb(err));
  }

  set(sid: string, sess: session.SessionData, cb?: (err?: any) => void): void {
    this.ready
      .then((db) =>
        db.query(
          `INSERT INTO app_sessions (sid, sess, expire) VALUES ($1, $2, $3)
           ON CONFLICT (sid) DO UPDATE SET sess = EXCLUDED.sess, expire = EXCLUDED.expire`,
          [sid, JSON.stringify(sess), this.expiry(sess)]
        )
      )
      .then(() => cb?.())
      .catch((err) => cb?.(err));
  }

  destroy(sid: string, cb?: (err?: any) => void): void {
    this.lastTouch.delete(sid);
    this.ready
      .then((db) => db.query(`DELETE FROM app_sessions WHERE sid = $1`, [sid]))
      .then(() => cb?.())
      .catch((err) => cb?.(err));
  }

  // Called on requests that didn't change the session: extend its life, but at
  // most every 10 minutes per session so browsing doesn't cause constant writes.
  touch(sid: string, sess: session.SessionData, cb?: (err?: any) => void): void {
    const last = this.lastTouch.get(sid) || 0;
    if (Date.now() - last < 10 * 60 * 1000) return void cb?.();
    this.lastTouch.set(sid, Date.now());
    this.ready
      .then((db) => db.query(`UPDATE app_sessions SET expire = $1 WHERE sid = $2`, [this.expiry(sess), sid]))
      .then(() => cb?.())
      .catch((err) => cb?.(err));
  }
}

/** Kept so older imports keep working. */
export { DbSessionStore as SqliteSessionStore };
