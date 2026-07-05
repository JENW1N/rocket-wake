// Rocket Wake — account DB backup (safe while the server runs: SQLite online
// backup API). Keeps the last 14 snapshots.
//   node scripts/backup.mjs [dataDir]        (default: env RW_DATA_DIR or server/data)
// Cron it daily on the VPS:  0 5 * * * cd /app && node scripts/backup.mjs

import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

const dataDir = process.argv[2] || process.env.RW_DATA_DIR ||
  path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', 'server', 'data');
const dbPath = path.join(dataDir, 'rocketwake.db');
if (!fs.existsSync(dbPath)) {
  console.error(`no db at ${dbPath} — nothing to back up`);
  process.exit(1);
}
const backupDir = path.join(dataDir, 'backups');
fs.mkdirSync(backupDir, { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const dest = path.join(backupDir, `rocketwake-${stamp}.db`);

const db = new Database(dbPath, { readonly: true });
await db.backup(dest);
db.close();
console.log(`backed up → ${dest}`);

const keep = 14;
const old = fs.readdirSync(backupDir).filter((f) => f.endsWith('.db')).sort().slice(0, -keep);
for (const f of old) fs.unlinkSync(path.join(backupDir, f));
if (old.length) console.log(`pruned ${old.length} old snapshot(s)`);
