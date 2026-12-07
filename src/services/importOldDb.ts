import { Pool } from 'pg';
import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import type { Response } from 'express';
import * as db from '../db';
import { buildPoolConfig } from './dbConnect';

// ─────────────────────────────────────────────────────────────────────────────
// Data migration: copy everything from an OLD database (a live Postgres URL, or
// a JSON backup file) into the database this app runs on (Railway Postgres, or the SQLite fallback).
//
// Design goals
//  * SAFE ON A NON-EMPTY DATABASE. The admin account is created on first boot,
//    so the target is never empty. This is a MERGE, not a blind copy:
//      - accounts are matched by e-mail (an existing account is kept as-is),
//      - every other row keeps its old ID when that ID is free, otherwise it
//        gets a fresh one, and every foreign key is remapped accordingly,
//      - rows that already exist (same payment reference, same bot slug, ...)
//        are recognised and skipped, so running it twice never duplicates.
//  * ALL OR NOTHING. The whole merge is one transaction.
//  * REAL PREVIEW. "Preview" runs the exact same code and then rolls back, so
//    the numbers shown are exactly what "Import" will do.
//  * Never modifies or deletes anything in the old database.
//  * Login sessions are not copied (everyone just logs in again).
// ─────────────────────────────────────────────────────────────────────────────

type Row = Record<string, any>;

interface TableDef {
  name: string;
  order: string;                       // column to page through the source by
  identity?: boolean;                  // has `id INTEGER GENERATED ALWAYS AS IDENTITY`
  fks?: Record<string, string>;        // column -> parent table (remapped on insert)
  selfFks?: string[];                  // columns pointing at the same table (patched after)
  dedupe?: string[];                   // columns that identify "the same row" already present
  ci?: boolean;                        // dedupe columns compared case-insensitively
  upsert?: boolean;                    // key/value table: imported value wins
}

// Parents before children.
const TABLES: TableDef[] = [
  { name: 'users', order: 'id', identity: true, selfFks: ['referred_by'], dedupe: ['email'], ci: true },
  { name: 'settings', order: 'key', upsert: true },
  { name: 'heroku_accounts', order: 'id', identity: true, dedupe: ['api_key'] },
  { name: 'bot_requests', order: 'id', identity: true, fks: { user_id: 'users' }, dedupe: ['user_id', 'owner', 'repo', 'created_at'] },
  { name: 'bots', order: 'id', identity: true, fks: { dev_user_id: 'users', request_id: 'bot_requests' }, dedupe: ['slug'] },
  { name: 'deployments', order: 'id', identity: true, fks: { user_id: 'users', heroku_account_id: 'heroku_accounts' }, dedupe: ['user_id', 'app_name', 'created_at'] },
  { name: 'payments', order: 'id', identity: true, fks: { user_id: 'users' }, dedupe: ['reference'] },
  { name: 'support_tickets', order: 'id', identity: true, fks: { user_id: 'users' }, dedupe: ['user_id', 'subject', 'created_at'] },
  { name: 'support_messages', order: 'id', identity: true, fks: { ticket_id: 'support_tickets' }, dedupe: ['ticket_id', 'created_at', 'body'] },
  { name: 'user_avatars', order: 'user_id', fks: { user_id: 'users' } },
  { name: 'community_messages', order: 'id', identity: true, fks: { user_id: 'users' }, selfFks: ['reply_to_id'], dedupe: ['user_id', 'created_at', 'body'] },
  { name: 'sites', order: 'id', identity: true, fks: { user_id: 'users', heroku_account_id: 'heroku_accounts' }, dedupe: ['user_id', 'app_name', 'created_at'] },
  { name: 'site_trials', order: 'github_login', fks: { user_id: 'users' } },
  { name: 'game_runs', order: 'id', identity: true, fks: { user_id: 'users' }, dedupe: ['token'] },
  { name: 'bot_images', order: 'request_id', fks: { request_id: 'bot_requests' } },
];

const q = (name: string) => `"${name.replace(/"/g, '""')}"`;
const PAGE = 200;

// ── Sources ──────────────────────────────────────────────────────────────────

export interface Source {
  label: string;
  columns(table: string): Promise<string[]>;
  count(table: string): Promise<number>;
  page(table: string, order: string, offset: number, limit: number): Promise<Row[]>;
  close(): Promise<void>;
}

export function dbSource(url: string, label: string): Source {
  const pool = new Pool(buildPoolConfig(url, { max: 2 }));
  pool.on('error', () => {});
  return {
    label,
    async columns(table) {
      const { rows } = await pool.query(
        `SELECT column_name FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = $1 ORDER BY ordinal_position`,
        [table]
      );
      return rows.map((r) => r.column_name);
    },
    async count(table) {
      const { rows } = await pool.query(`SELECT COUNT(*)::int AS n FROM ${q(table)}`);
      return rows[0].n;
    },
    async page(table, order, offset, limit) {
      const { rows } = await pool.query(
        `SELECT * FROM ${q(table)} ORDER BY ${q(order)} LIMIT ${limit} OFFSET ${offset}`
      );
      return rows;
    },
    async close() {
      await pool.end().catch(() => {});
    },
  };
}

interface BackupFile {
  format: 'jexhost-backup';
  version: number;
  exportedAt: string;
  tables: Record<string, { columns: string[]; rows: Row[] }>;
}

export function fileSource(buf: Buffer, label: string): Source {
  let parsed: BackupFile;
  try {
    parsed = JSON.parse(buf.toString('utf8'), (_k, v) =>
      v && typeof v === 'object' && typeof v.$b64 === 'string' ? Buffer.from(v.$b64, 'base64') : v
    );
  } catch {
    throw new Error('That file is not valid JSON — upload a backup made by the Download backup button.');
  }
  if (!parsed || parsed.format !== 'jexhost-backup' || !parsed.tables) {
    throw new Error('That file is not a JexHost backup (missing the jexhost-backup header).');
  }
  return {
    label,
    async columns(t) { return parsed.tables[t]?.columns || []; },
    async count(t) { return parsed.tables[t]?.rows.length || 0; },
    async page(t, order, offset, limit) {
      const rows = (parsed.tables[t]?.rows || []).slice();
      rows.sort((a, b) => (a[order] > b[order] ? 1 : a[order] < b[order] ? -1 : 0));
      return rows.slice(offset, offset + limit);
    },
    async close() {},
  };
}

// ── Backup download (the same JSON the file source reads) ────────────────────

export async function streamBackup(res: Response): Promise<void> {
  res.write(`{"format":"jexhost-backup","version":1,"exportedAt":${JSON.stringify(new Date().toISOString())},"tables":{`);
  const replacer = (_k: string, v: any) =>
    v && v.type === 'Buffer' && Array.isArray(v.data) ? { $b64: Buffer.from(v.data).toString('base64') } : v;
  let first = true;
  for (const t of TABLES) {
    const cols = await targetColumns(t.name);
    if (!cols.length) continue;
    res.write(`${first ? '' : ','}${JSON.stringify(t.name)}:{"columns":${JSON.stringify(cols)},"rows":[`);
    first = false;
    let offset = 0;
    let firstRow = true;
    for (;;) {
      const { rows } = await db.pool.query(
        `SELECT * FROM ${q(t.name)} ORDER BY ${q(t.order)} LIMIT ${PAGE} OFFSET ${offset}`
      );
      if (!rows.length) break;
      for (const r of rows) {
        res.write(`${firstRow ? '' : ','}${JSON.stringify(r, replacer)}`);
        firstRow = false;
      }
      offset += rows.length;
    }
    res.write(']}');
  }
  res.write('}}');
  res.end();
}

// ── Merge engine ─────────────────────────────────────────────────────────────

type Exec = { query: (t: string, p?: unknown[]) => Promise<{ rows: Row[] }> };

async function targetColumns(table: string, exec: Exec = db.pool): Promise<string[]> {
  if (db.isPostgres) {
    const { rows } = await exec.query(
      `SELECT column_name FROM information_schema.columns
       WHERE table_schema = current_schema() AND table_name = $1 ORDER BY ordinal_position`,
      [table]
    );
    return rows.map((r) => r.column_name);
  }
  const { rows } = await exec.query(`PRAGMA table_info(${q(table)})`);
  return rows.map((r) => r.name);
}

// Columns the NEW schema says are NOT NULL, split by whether they have a default.
// Old databases came from older schema versions, so a value can be NULL there
// where the new table refuses it (e.g. users.password_hash for Google/GitHub
// sign-ups). Those get the column default, or a safe placeholder.
async function notNullColumns(
  table: string,
  exec: Exec = db.pool
): Promise<{ withDefault: Set<string>; noDefault: Set<string> }> {
  const withDefault = new Set<string>();
  const noDefault = new Set<string>();
  if (db.isPostgres) {
    const { rows } = await exec.query(
      `SELECT column_name, column_default, is_identity FROM information_schema.columns
       WHERE table_schema = current_schema() AND table_name = $1 AND is_nullable = 'NO'`,
      [table]
    );
    for (const r of rows) (r.column_default !== null || r.is_identity === 'YES' ? withDefault : noDefault).add(r.column_name);
    return { withDefault, noDefault };
  }
  const { rows } = await exec.query(`PRAGMA table_info(${q(table)})`);
  for (const r of rows) {
    if (!r.notnull || r.pk) continue; // nullable, or the auto-numbered key
    (r.dflt_value !== null && r.dflt_value !== undefined ? withDefault : noDefault).add(r.name);
  }
  return { withDefault, noDefault };
}

export interface TableResult {
  table: string;
  source: number;    // rows in the old database
  added: number;     // new rows written
  matched: number;   // already present (same account / reference / slug ...) -> kept as is
  updated: number;   // key/value rows overwritten with the imported value
  orphaned: number;  // skipped: belongs to a user/record that is not in the old data
  renumbered: number;// added, but with a new ID because the old one was taken
}

export interface Progress {
  table: string;
  done: number;
  total: number;
}

export interface MergeOutput {
  tables: TableResult[];
  ignoredColumns: Record<string, string[]>;
  dryRun: boolean;
}

export async function runMerge(
  src: Source,
  opts: { dryRun: boolean; onProgress?: (p: Progress) => void }
): Promise<MergeOutput> {
  const client = await db.pool.connect();
  const idMap: Record<string, Map<number, number>> = {};
  const results: TableResult[] = [];
  const ignoredColumns: Record<string, string[]> = {};

  try {
    await client.query('BEGIN');

    for (const def of TABLES) {
      const srcCols = await src.columns(def.name);
      if (!srcCols.length) continue; // table doesn't exist in the old data
      const dstCols = await targetColumns(def.name, client); // inside the transaction: must use `client`, not `pool`
      const srcSet = new Set(srcCols);
      const cols = dstCols.filter((c) => srcSet.has(c));
      const dstSet = new Set(dstCols);
      const ignored = srcCols.filter((c) => !dstSet.has(c));
      if (ignored.length) ignoredColumns[def.name] = ignored;

      const nn = await notNullColumns(def.name, client);
      const total = await src.count(def.name);
      const res: TableResult = { table: def.name, source: total, added: 0, matched: 0, updated: 0, orphaned: 0, renumbered: 0 };
      results.push(res);
      idMap[def.name] = new Map();
      if (!total || !cols.length) continue;

      const fks = def.fks || {};
      const selfFks = new Set(def.selfFks || []);
      const hasId = !!def.identity && cols.includes('id');
      const dedupe = (def.dedupe || []).filter((c) => cols.includes(c));
      const dedupeUsable = dedupe.length === (def.dedupe || []).length && dedupe.length > 0;
      const patches: Array<{ newId: number; col: string; oldRef: number }> = [];

      // IDs already taken in the target, so an imported row can keep its ID when free.
      const taken = new Set<number>();
      if (hasId) {
        const { rows } = await client.query(`SELECT id FROM ${q(def.name)}`);
        rows.forEach((r) => taken.add(r.id));
      }

      let done = 0;
      for (let offset = 0; offset < total; offset += PAGE) {
        const rows = await src.page(def.name, def.order, offset, PAGE);
        if (!rows.length) break;

        for (const row of rows) {
          done++;
          const oldId = hasId ? Number(row.id) : NaN;
          const values: Row = { ...row };

          // 1) remap foreign keys through the maps built from parent tables
          let orphan = false;
          for (const [col, parent] of Object.entries(fks)) {
            if (!cols.includes(col)) continue;
            const v = values[col];
            if (v === null || v === undefined) continue;
            const mapped = idMap[parent]?.get(Number(v));
            if (mapped === undefined) {
              // a nullable pointer (dev_user_id, heroku_account_id...) just becomes NULL;
              // a required owner that is missing means the row can't be attached to anyone
              if (col === 'user_id' || col === 'ticket_id' || (col === 'request_id' && def.name === 'bot_images')) orphan = true;
              else values[col] = null;
            } else values[col] = mapped;
          }
          if (orphan) { res.orphaned++; continue; }

          // 2) already there? (same e-mail / reference / slug / app+owner+time ...)
          if (dedupeUsable) {
            const conds = dedupe.map((c, i) =>
              def.ci ? `lower(${q(c)}) = lower($${i + 1})` : `${q(c)} ${db.isPostgres ? 'IS NOT DISTINCT FROM' : 'IS'} $${i + 1}`
            );
            const { rows: hit } = await client.query(
              `SELECT ${hasId ? 'id' : '1 AS id'} FROM ${q(def.name)} WHERE ${conds.join(' AND ')} LIMIT 1`,
              dedupe.map((c) => values[c])
            );
            if (hit.length) {
              res.matched++;
              if (hasId) idMap[def.name].set(oldId, hit[0].id);
              continue;
            }
          }

          // 3) users: keep unique handles unique
          if (def.name === 'users') {
            if (values.username) {
              const { rows: t } = await client.query(`SELECT 1 FROM users WHERE username = $1`, [values.username]);
              if (t.length) values.username = `${String(values.username).slice(0, 15)}_${crypto.randomBytes(2).toString('hex')}`;
            }
            if (values.referral_code) {
              const { rows: t } = await client.query(`SELECT 1 FROM users WHERE referral_code = $1`, [values.referral_code]);
              if (t.length) values.referral_code = crypto.randomBytes(4).toString('hex');
            }
          }

          // 4) insert
          // NULL where the new schema forbids it: use the default, or a placeholder
          if (def.name === 'users' && cols.includes('password_hash') && !values.password_hash) {
            // same approach as Google/GitHub sign-up: a hash nobody knows the password for
            values.password_hash = await bcrypt.hash(crypto.randomBytes(32).toString('hex'), 10);
          }
          const useId = hasId && !taken.has(oldId);
          const insCols = cols.filter(
            (c) =>
              !selfFks.has(c) &&
              (c !== 'id' || useId) &&
              !((values[c] === null || values[c] === undefined) && nn.withDefault.has(c))
          );
          const params = insCols.map((c) => values[c]);
          const ph = insCols.map((_c, i) => `$${i + 1}`);
          const pkCol = hasId ? 'id' : def.order;
          let sql = `INSERT INTO ${q(def.name)} (${insCols.map(q).join(', ')})${db.isPostgres && useId ? ' OVERRIDING SYSTEM VALUE' : ''} VALUES (${ph.join(', ')})`;
          let existed = false;
          if (def.upsert) {
            const { rows: had } = await client.query(`SELECT 1 FROM ${q(def.name)} WHERE ${q(def.order)} = $1`, [values[def.order]]);
            existed = had.length > 0;
            const upd = insCols.filter((c) => c !== def.order).map((c) => `${q(c)} = excluded.${q(c)}`).join(', ');
            sql += ` ON CONFLICT (${q(def.order)}) DO UPDATE SET ${upd} RETURNING ${q(def.order)} AS pk`;
          } else {
            sql += ` ON CONFLICT DO NOTHING RETURNING ${q(pkCol)} AS pk`;
          }
          const ins = await client.query(sql, params);
          if (!ins.rows.length) { res.matched++; continue; } // lost to some other unique rule: treat as present
          if (def.upsert) { existed ? res.updated++ : res.added++; }
          else res.added++;

          if (hasId) {
            const newId = ins.rows[0].pk as number;
            taken.add(newId);
            idMap[def.name].set(oldId, newId);
            if (newId !== oldId) res.renumbered++;
            for (const col of selfFks) {
              if (values[col] !== null && values[col] !== undefined) patches.push({ newId, col, oldRef: Number(values[col]) });
            }
          }
        }
        opts.onProgress?.({ table: def.name, done, total });
      }

      // self-references (referred_by, reply_to_id) once every row of the table exists
      for (const p of patches) {
        const target = idMap[def.name].get(p.oldRef);
        if (target !== undefined) {
          await client.query(`UPDATE ${q(def.name)} SET ${q(p.col)} = $1 WHERE id = $2`, [target, p.newId]);
        }
      }
    }

    if (!opts.dryRun) {
      // Postgres: explicit IDs don't advance the identity sequences, so move them
      // past the imported rows (otherwise the next signup/deploy would reuse an ID).
      // (SQLite's AUTOINCREMENT keeps its counter ahead on its own.)
      if (db.isPostgres) {
        for (const def of TABLES) {
          if (def.identity) {
            await client.query(
              `SELECT setval(pg_get_serial_sequence($1, 'id'), COALESCE((SELECT MAX(id) FROM ${q(def.name)}), 0) + 1, false)`,
              [`public.${q(def.name)}`]
            );
          }
        }
      }
      await client.query('COMMIT');
    } else {
      await client.query('ROLLBACK');
    }
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }

  return { tables: results, ignoredColumns, dryRun: opts.dryRun };
}

// ── Background job (one at a time, polled by the admin page) ────────────────

export interface Job {
  id: string;
  kind: 'preview' | 'import';
  source: string;
  status: 'running' | 'done' | 'error';
  startedAt: number;
  finishedAt?: number;
  progress?: Progress;
  output?: MergeOutput;
  error?: string;
}

let current: Job | null = null;

export function getJob(): Job | null {
  return current;
}

export function startJob(
  src: Source,
  kind: 'preview' | 'import',
  after?: () => Promise<void>
): Job {
  if (current && current.status === 'running') throw new Error('Another import is already running — wait for it to finish.');
  const job: Job = { id: crypto.randomBytes(6).toString('hex'), kind, source: src.label, status: 'running', startedAt: Date.now() };
  current = job;
  (async () => {
    try {
      // fail fast with a readable message if the old database is unreachable
      await src.count('users');
      job.output = await runMerge(src, { dryRun: kind === 'preview', onProgress: (p) => { job.progress = p; } });
      if (kind === 'import' && after) await after();
      job.status = 'done';
    } catch (err: any) {
      console.error(`[import] ${kind} failed:`, err);
      let msg = err?.message || 'Import failed.';
      if (/quota/i.test(msg)) {
        msg += ' — that is Neon refusing the connection because the old project is over its plan limit. ' +
               'Either wait for the quota to reset / upgrade that Neon project for a moment, or use a backup file instead.';
      }
      job.error = msg;
      job.status = 'error';
    } finally {
      job.finishedAt = Date.now();
      await src.close();
    }
  })();
  return job;
}
