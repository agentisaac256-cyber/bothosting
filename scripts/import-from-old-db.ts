/**
 * CLI twin of Admin > Import Data (same merge engine, so they can't drift).
 *
 *   OLD_DATABASE_URL="postgresql://..." npx tsx scripts/import-from-old-db.ts --dry-run
 *   OLD_DATABASE_URL="postgresql://..." npx tsx scripts/import-from-old-db.ts
 *   npx tsx scripts/import-from-old-db.ts --file backup.json
 *
 * Needs DATABASE_URL (the NEW database) in the environment.
 */
import fs from 'fs';
import config from '../src/config';
import * as db from '../src/db';
import * as importOldDb from '../src/services/importOldDb';

const fileIdx = process.argv.indexOf('--file');
const DRY_RUN = process.argv.includes('--dry-run');

async function main(): Promise<void> {
  await db.initWithRetry();
  let src: importOldDb.Source;
  if (fileIdx > -1) {
    src = importOldDb.fileSource(fs.readFileSync(process.argv[fileIdx + 1]), 'file');
  } else {
    const url = process.env.OLD_DATABASE_URL || config.database.oldUrls[0];
    if (!url) { console.error('Set OLD_DATABASE_URL or pass --file backup.json'); process.exit(1); }
    src = importOldDb.dbSource(url, 'old database');
  }
  try {
    const out = await importOldDb.runMerge(src, { dryRun: DRY_RUN, onProgress: (p) => process.stdout.write(`\r${p.table} ${p.done}/${p.total}      `) });
    console.log(DRY_RUN ? '\n\nDRY RUN (rolled back):' : '\n\nImported:');
    console.table(out.tables);
  } catch (err: any) {
    console.error('\nFailed:', err.message);
    process.exitCode = 1;
  } finally {
    await src.close();
    await db.pool.end();
  }
}
main();
