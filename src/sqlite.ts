// SQLite (via sql.js) behind a tiny `pg`-shaped interface.
//
// The whole app talks to the database through `pool.query(sql, params)` and
// `pool.connect()` (for transactions), written in PostgreSQL's dialect. Rather
// than touch ~180 queries, this module accepts that dialect, translates the few
// Postgres-only bits to SQLite, runs it, and hands back `{ rows, rowCount }`.
//
// How sql.js works, and what that means:
//  * The database lives IN MEMORY; the file on disk is a snapshot. After any
//    write we export the database and replace the file atomically (write to
//    .tmp, then rename), at most once per second. A crash can lose, at most,
//    the last second of writes; a normal stop (SIGTERM, which Heroku/Railway
//    send on every redeploy) flushes first.
//  * It is single-connection, so a "transaction" must not interleave with other
//    requests: pool.connect() takes an exclusive lock that pool.query() waits
//    for, and release() hands it back.
import fs from 'fs';
import path from 'path';

type Row = Record<string, any>;

// The low-level engine. Production uses sql.js; tests use node:sqlite.
export interface Engine {
  run(sql: string, params: Record<string, any>): { rows: Row[]; changes: number };
  exec(sql: string): void;
  export(): Uint8Array;
  close(): void;
}

export interface QueryResult { rows: any[]; rowCount: number } // any[] like pg: callers type the rows themselves

// ── Postgres -> SQLite translation ───────────────────────────────────────────

// Remove `-- comments` (outside string literals) so an apostrophe in a comment
// can't be mistaken for the start of a string.
function stripComments(sql: string): string {
  let out = '';
  let inStr = false;
  for (let i = 0; i < sql.length; i++) {
    const c = sql[i];
    if (inStr) {
      out += c;
      if (c === "'") {
        if (sql[i + 1] === "'") { out += "'"; i++; } else inStr = false;
      }
    } else if (c === "'") {
      inStr = true;
      out += c;
    } else if (c === '-' && sql[i + 1] === '-') {
      while (i < sql.length && sql[i] !== '\n') i++;
      out += '\n';
    } else {
      out += c;
    }
  }
  return out;
}

// True if the (comment-free) SQL holds more than one statement.
function hasMultipleStatements(sql: string): boolean {
  const bare = sql.replace(/'(?:[^']|'')*'/g, "''").trim().replace(/;+\s*$/, '');
  return bare.includes(';');
}

// Apply `fn` to the parts of the SQL that are not inside '...' string literals.
function outsideLiterals(sql: string, fn: (part: string) => string): string {
  return sql
    .split(/('(?:[^']|'')*')/)
    .map((part, i) => (i % 2 === 1 ? part : fn(part)))
    .join('');
}

export function translate(sql: string): { sql: string; boolCols: string[] } {
  const boolCols: string[] = [];
  const out = outsideLiterals(stripComments(sql), (s) => {
    s = s.replace(/\bINTEGER\s+GENERATED\s+ALWAYS\s+AS\s+IDENTITY\s+PRIMARY\s+KEY\b/gi, 'INTEGER PRIMARY KEY AUTOINCREMENT');
    s = s.replace(/\bBYTEA\b/gi, 'BLOB');
    // `expr::boolean AS "name"` -> remember `name` so results become true/false
    s = s.replace(/::\s*boolean\s+AS\s+"?(\w+)"?/gi, (_m, name) => { boolCols.push(name); return ` AS "${name}"`; });
    s = s.replace(/::\s*(?:boolean|bigint|integer|int|smallint|numeric|float|real|text|varchar(?:\(\d+\))?|double\s+precision)\b/gi, '');
    s = s.replace(/\bILIKE\b/gi, 'LIKE');
    s = s.replace(/\bGREATEST\s*\(/gi, 'MAX(');
    s = s.replace(/\bLEAST\s*\(/gi, 'MIN(');
    s = s.replace(/\bFOR\s+UPDATE\b/gi, '');
    return s;
  });
  return { sql: out, boolCols };
}

const READ_RE = /^\s*(select|pragma|with|explain)\b/i;
const isRead = (sql: string) => READ_RE.test(sql) && !/\breturning\b/i.test(sql);

function toBindings(params: unknown[] | undefined): Record<string, any> {
  const out: Record<string, any> = {};
  (params || []).forEach((v, i) => {
    let value: any = v;
    if (value === undefined) value = null;
    else if (typeof value === 'boolean') value = value ? 1 : 0;
    else if (typeof value === 'bigint') value = Number(value);
    else if (value instanceof Date) value = value.getTime();
    else if (Buffer.isBuffer(value)) value = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    out[`$${i + 1}`] = value;
  });
  return out;
}

function normaliseRow(row: Row, boolCols: string[]): Row {
  for (const key of Object.keys(row)) {
    const v = row[key];
    if (v instanceof Uint8Array && !Buffer.isBuffer(v)) row[key] = Buffer.from(v);
  }
  for (const name of boolCols) if (name in row && row[name] !== null) row[name] = Boolean(row[name]);
  return row;
}

// pg-style error codes, because the app checks e.g. err.code === '23505'
function wrapError(err: any): Error {
  const msg = String(err?.message || err);
  const e: any = err instanceof Error ? err : new Error(msg);
  if (/UNIQUE constraint failed|PRIMARY KEY/i.test(msg) && /constraint failed/i.test(msg)) e.code = '23505';
  else if (/FOREIGN KEY constraint failed/i.test(msg)) e.code = '23503';
  else if (/NOT NULL constraint failed/i.test(msg)) e.code = '23502';
  return e;
}

// ── The database ─────────────────────────────────────────────────────────────

export interface Client {
  query(text: string, params?: unknown[]): Promise<QueryResult>;
  release(): void;
}

export class SqliteDb {
  private tail: Promise<void> = Promise.resolve();
  private dirty = false;
  private timer: NodeJS.Timeout | null = null;
  private flushing: Promise<void> = Promise.resolve();
  private lastBackupAt = 0;
  private closed = false;

  constructor(private engine: Engine, private file: string | null) {}

  // ---- locking -------------------------------------------------------------
  private async acquire(): Promise<() => void> {
    let release!: () => void;
    const previous = this.tail;
    this.tail = new Promise<void>((r) => { release = r; });
    await previous;
    return release;
  }

  // ---- execution -----------------------------------------------------------
  private execNow(text: string, params?: unknown[]): QueryResult {
    const { sql, boolCols } = translate(text);
    let result;
    try {
      if (!(params && params.length) && hasMultipleStatements(sql)) {
        // a script of several statements (the schema setup): Postgres runs these in one query
        this.engine.exec(sql);
        this.markDirty();
        return { rows: [], rowCount: 0 };
      }
      result = this.engine.run(sql, toBindings(params));
    } catch (err) {
      throw wrapError(err);
    }
    const read = isRead(sql);
    if (!read) this.markDirty();
    const rows = result.rows.map((r) => normaliseRow(r, boolCols));
    return { rows, rowCount: read ? rows.length : result.changes };
  }

  async query(text: string, params?: unknown[]): Promise<QueryResult> {
    const release = await this.acquire();
    try {
      return this.execNow(text, params);
    } finally {
      release();
    }
  }

  async connect(): Promise<Client> {
    const release = await this.acquire();
    let done = false;
    return {
      query: async (text, params) => this.execNow(text, params),
      release: () => { if (!done) { done = true; release(); } },
    };
  }

  on(_event: string, _fn: (...a: any[]) => void): this { return this; }

  // ---- persistence ---------------------------------------------------------
  private markDirty(): void {
    this.dirty = true;
    if (!this.file || this.timer || this.closed) return;
    this.timer = setTimeout(() => { this.timer = null; this.flush().catch((e) => console.error('[db] save failed:', e.message)); }, 1000);
    this.timer.unref();
  }

  /** Write the database to disk now (no-op if nothing changed). */
  flush(): Promise<void> {
    this.flushing = this.flushing.then(async () => {
      if (!this.file || !this.dirty) return;
      const release = await this.acquire(); // never export in the middle of a transaction
      let data: Uint8Array;
      try {
        this.dirty = false;
        data = this.engine.export();
      } finally {
        release();
      }
      try {
        const tmp = `${this.file}.tmp`;
        fs.writeFileSync(tmp, data);
        // keep one safety copy of the previous good file, at most hourly
        if (fs.existsSync(this.file) && Date.now() - this.lastBackupAt > 3600_000) {
          try { fs.copyFileSync(this.file, `${this.file}.bak`); this.lastBackupAt = Date.now(); } catch {}
        }
        fs.renameSync(tmp, this.file);
      } catch (err) {
        this.dirty = true; // try again on the next write / shutdown
        throw err;
      }
    });
    return this.flushing;
  }

  /** The whole database as a SQLite file (for "download backup"). */
  async exportFile(): Promise<Uint8Array> {
    const release = await this.acquire();
    try { return this.engine.export(); } finally { release(); }
  }

  async end(): Promise<void> {
    this.closed = true;
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    await this.flush().catch(() => {});
    this.engine.close();
  }
}

// ── sql.js engine + opening a file ───────────────────────────────────────────

async function sqlJsEngine(bytes?: Uint8Array): Promise<Engine> {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const initSqlJs = require('sql.js');
  const SQL = await initSqlJs();
  const db = new SQL.Database(bytes);
  // db.export() closes and reopens the database, which resets pragmas AND drops
  // user-defined functions, so both are (re)applied after every export.
  const pragmas = () => {
    db.run('PRAGMA foreign_keys = ON');
    // Postgres' split_part(text, delimiter, n) — used to derive a display name from an e-mail
    db.create_function('split_part', (str: any, delim: any, n: any) => {
      if (str === null || str === undefined) return null;
      const i = Number(n);
      return i >= 1 ? String(str).split(String(delim))[i - 1] ?? '' : null;
    });
  };
  pragmas();
  return {
    run(sql, params) {
      const stmt = db.prepare(sql);
      try {
        if (Object.keys(params).length) stmt.bind(params);
        const rows: Row[] = [];
        while (stmt.step()) rows.push(stmt.getAsObject());
        return { rows, changes: db.getRowsModified() };
      } finally {
        stmt.free();
      }
    },
    exec(sql) { db.exec(sql); },
    export() { const data = db.export(); pragmas(); return data; },
    close() { db.close(); },
  };
}

export async function openDatabase(file: string): Promise<SqliteDb> {
  fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  let bytes: Uint8Array | undefined;
  if (fs.existsSync(file)) {
    bytes = new Uint8Array(fs.readFileSync(file));
    if (bytes.length === 0) bytes = undefined;
  }
  const db = new SqliteDb(await sqlJsEngine(bytes), file);
  openDbs.push(db);
  installShutdownHook();
  return db;
}

// Heroku/Railway stop a container with SIGTERM: save every open database
// before going away (one hook for all of them, so one can't cut off another).
const openDbs: SqliteDb[] = [];
let hooked = false;
function installShutdownHook(): void {
  if (hooked) return;
  hooked = true;
  let stopping = false;
  const stop = (sig: string) => {
    if (stopping) return;
    stopping = true;
    console.log(`[db] ${sig}: saving database...`);
    Promise.all(openDbs.map((d) => d.flush().catch((e) => console.error('[db] final save failed:', e.message))))
      .finally(() => process.exit(0));
    setTimeout(() => process.exit(0), 8000).unref();
  };
  process.once('SIGTERM', () => stop('SIGTERM'));
  process.once('SIGINT', () => stop('SIGINT'));
  process.on('beforeExit', () => { openDbs.forEach((d) => d.flush().catch(() => {})); });
}
