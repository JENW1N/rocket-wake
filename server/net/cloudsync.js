// server/net/cloudsync.js — V8.2: keep the SQLite account DB alive on hosts with
// EPHEMERAL deployment filesystems (Replit Reserved VM: every redeploy rebuilds
// the disk and would wipe accounts/stats/doubloons).
//
// Strategy: Replit Object Storage as the durable copy.
//   • boot: if the bucket has a snapshot and the local DB is missing, restore it
//   • runtime: consistent snapshot (SQLite online-backup API) uploaded every
//     SYNC_MINUTES and on SIGTERM/SIGINT (Replit sends SIGTERM on redeploy)
// Inert everywhere else: activates only when REPL_ID is present (or forced via
// RW_CLOUD_SYNC=1). A VPS with a real volume never loads the SDK at all.
//
// One-time setup on Replit: open the "Object Storage" tool in the workspace and
// create the default bucket. That's it.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const OBJECT_KEY = 'rocketwake.db';

export function cloudSyncActive() {
  return process.env.RW_CLOUD_SYNC === '1' || !!process.env.REPL_ID;
}

async function client() {
  const { Client } = await import('@replit/object-storage');
  return new Client();
}

// Restore the durable snapshot when the local disk has no DB (fresh deploy).
// An existing local DB always wins — never clobber live data with an old copy.
export async function restoreDbIfCloud(dbPath) {
  if (!cloudSyncActive()) return false;
  if (fs.existsSync(dbPath)) return false;
  try {
    const c = await client();
    const res = await c.downloadAsBytes(OBJECT_KEY);
    if (!res.ok || !res.value) {
      console.log('[cloudsync] no snapshot in object storage — starting fresh');
      return false;
    }
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const bytes = Array.isArray(res.value) ? res.value[0] : res.value;
    fs.writeFileSync(dbPath, Buffer.from(bytes));
    console.log(`[cloudsync] restored ${OBJECT_KEY} (${Buffer.from(bytes).length} bytes) from object storage`);
    return true;
  } catch (e) {
    console.error(`[cloudsync] restore failed (${e.message}) — starting fresh`);
    return false;
  }
}

// Consistent snapshot via the SQLite online-backup API (safe while the server
// writes), uploaded to the bucket. Returns true on success.
export async function snapshotToCloud(dbPath) {
  if (!fs.existsSync(dbPath)) return false;
  const tmp = path.join(os.tmpdir(), `rw-snap-${process.pid}.db`);
  try {
    const { default: Database } = await import('better-sqlite3');
    const db = new Database(dbPath, { readonly: true });
    await db.backup(tmp);
    db.close();
    const c = await client();
    const res = await c.uploadFromBytes(OBJECT_KEY, fs.readFileSync(tmp));
    if (!res.ok) throw new Error(res.error?.message ?? 'upload rejected');
    return true;
  } catch (e) {
    console.error(`[cloudsync] snapshot failed: ${e.message}`);
    return false;
  } finally {
    try { fs.unlinkSync(tmp); } catch { /* gone already */ }
  }
}

// Boot-time probe: prove the bucket actually accepts writes. A missing bucket
// used to fail QUIETLY every 5 minutes while each redeploy wiped the accounts
// DB (John: "levels dont save & names arent staying") — now it screams.
async function probeStore() {
  try {
    const c = await client();
    const res = await c.uploadFromText('rw-probe.txt', 'ok');
    if (!res.ok) throw new Error(res.error?.message ?? 'upload rejected');
    console.log('[cloudsync] object storage reachable — account DB is durable');
    return true;
  } catch (e) {
    console.error('='.repeat(72));
    console.error('[cloudsync] *** OBJECT STORAGE UNREACHABLE — ACCOUNTS WILL NOT SURVIVE');
    console.error('[cloudsync] *** A REDEPLOY. Player logins/levels are being LOST.');
    console.error('[cloudsync] *** Fix: open the "Object Storage" tool in the Replit');
    console.error('[cloudsync] *** workspace, create the default bucket, then Republish.');
    console.error(`[cloudsync] *** (${e.message})`);
    console.error('='.repeat(72));
    return false;
  }
}

// Periodic + shutdown sync. SIGTERM (redeploy) waits for the final upload.
export function startDbSync(dbPath, minutes = 5) {
  if (!cloudSyncActive()) return;
  probeStore(); // fire-and-forget: the banner is the point
  const timer = setInterval(async () => {
    const ok = await snapshotToCloud(dbPath);
    if (ok) console.log('[cloudsync] periodic snapshot uploaded');
  }, minutes * 60 * 1000);
  timer.unref();

  let exiting = false;
  const finalSync = (sig) => {
    if (exiting) return;
    exiting = true;
    console.log(`[cloudsync] ${sig} — uploading final snapshot…`);
    const bail = setTimeout(() => process.exit(0), 8000);
    snapshotToCloud(dbPath).then((ok) => {
      console.log(ok ? '[cloudsync] final snapshot saved' : '[cloudsync] final snapshot FAILED');
      clearTimeout(bail);
      process.exit(0);
    });
  };
  process.on('SIGTERM', () => finalSync('SIGTERM'));
  process.on('SIGINT', () => finalSync('SIGINT'));
  console.log(`[cloudsync] active — snapshots every ${minutes} min + on shutdown`);
}
