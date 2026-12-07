/**
 * Lists app names used by more than one non-failed deployment. These block
 * the unique index on deployments.app_name (see db.init()), so resolve them
 * (delete or rename one side of each pair from Admin -> Deployments) and
 * restart the server.
 *
 *   npx tsx scripts/find-duplicate-app-names.ts
 *
 * Read-only — it never modifies anything.
 */

import * as db from '../src/db';

async function main(): Promise<void> {
  const dupes = await db.findDuplicateAppNames();
  if (dupes.length === 0) {
    console.log('No duplicate app names found.');
    return;
  }
  console.log(`${dupes.length} duplicate app name(s):\n`);
  for (const d of dupes) {
    console.log(`  ${d.name}  (${d.count} deployments, ids: ${d.ids.join(', ')})`);
  }
  console.log('\nKeep the deployment that is actually live on Heroku; remove or fail the others.');
  process.exitCode = 1;
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => process.exit());
