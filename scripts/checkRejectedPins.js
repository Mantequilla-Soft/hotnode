/**
 * Show what the daily cleanup would do with pins the migrator rejected:
 * for each one, what the live 3speak player plays for its post and whether
 * it would be unpinned or kept, and why. Changes nothing unless --apply.
 *
 *   node scripts/checkRejectedPins.js            # dry run (read-only)
 *   sudo -u ipfs node scripts/checkRejectedPins.js --apply   # unpin now
 *
 * --apply needs the service user (it owns the database) and does exactly what
 * the 2 AM cleanup does (CleanupWorker.unpinDeadRejectedContent).
 */
const { getDatabase } = require('../utils/database');
const { getCleanupWorker } = require('../workers/cleanupWorker');
const { getMongoDBClient } = require('../utils/mongo');

async function main() {
  const apply = process.argv.includes('--apply');
  const db = getDatabase();
  await db.connect();
  const worker = getCleanupWorker();
  worker.db = db;

  const r = await worker.unpinDeadRejectedContent({ dryRun: !apply });
  const gb = (b) => (b / 1e9).toFixed(2);
  for (const d of r.decisions) {
    const who = d.owner ? `${d.owner}/${d.permlink}` : '(no post found)';
    console.log(`${d.unpin ? (apply ? 'UNPINNED' : 'UNPIN   ') : 'KEEP    '} ${d.cid} ${who.padEnd(32)} ${gb(d.bytes).padStart(6)} GB  ${d.code}: ${d.reason}`);
  }
  console.log(`\n${apply ? 'Unpinned' : 'Would unpin'} ${r.unpinned} (${gb(r.bytesFreed)} GB), kept ${r.kept}, errors ${r.errors.length}`);
  for (const e of r.errors) console.log(`  error: ${e}`);

  await db.close();
  await getMongoDBClient().disconnect().catch(() => {});
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
