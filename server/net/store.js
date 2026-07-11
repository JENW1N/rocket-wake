// server/net/store.js — SQLite persistence for AccountStore (V8 phase 1).
//
// One table, hot fields as columns, nested structures as JSON columns. WAL mode
// for durability + concurrent reads; every mutation is a single prepared-statement
// upsert. First boot with an empty DB migrates server/data/accounts.json (the V5
// JSON store) in one transaction and renames it aside.
//
// The store keeps AccountStore's in-memory Map as the source of truth for reads;
// SQLite is the durable copy (same pattern as the old JSON file, better writes).

import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

export function openAccountDb(dbPath) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  db.exec(`
    CREATE TABLE IF NOT EXISTS accounts (
      key        TEXT PRIMARY KEY,   -- lowercased display name (friend-graph key)
      name       TEXT NOT NULL,
      salt       TEXT,               -- NULL for Google-only accounts
      hash       TEXT,
      google_sub TEXT UNIQUE,        -- Google account id (NULL for password accounts)
      created_at INTEGER NOT NULL DEFAULT 0,
      playlists  TEXT NOT NULL DEFAULT '{}',   -- per-playlist {mmr,wins,losses}
      style      TEXT,                          -- equipped style pack
      friends    TEXT NOT NULL DEFAULT '[]',
      pending_in TEXT NOT NULL DEFAULT '[]',
      stats      TEXT NOT NULL DEFAULT '{}',   -- lifetime {matches,wins,losses,goals,demos}
      wallet     INTEGER NOT NULL DEFAULT 0,   -- doubloons
      inventory  TEXT NOT NULL DEFAULT '[]'    -- owned shop item ids
    );
    CREATE INDEX IF NOT EXISTS idx_accounts_google ON accounts(google_sub);
  `);
  return db;
}

const J = (v, fb) => { try { return JSON.parse(v); } catch { return fb; } };

export function rowToRecord(row) {
  return {
    name: row.name,
    salt: row.salt ?? null,
    hash: row.hash ?? null,
    googleSub: row.google_sub ?? null,
    createdAt: row.created_at ?? 0,
    playlists: J(row.playlists, {}),
    style: row.style ? J(row.style, null) : null,
    friends: J(row.friends, []),
    pendingIn: J(row.pending_in, []),
    stats: J(row.stats, {}),
    wallet: row.wallet ?? 0,
    inventory: J(row.inventory, [])
  };
}

export function makeUpsert(db) {
  const stmt = db.prepare(`
    INSERT INTO accounts (key, name, salt, hash, google_sub, created_at,
                          playlists, style, friends, pending_in, stats, wallet, inventory)
    VALUES (@key, @name, @salt, @hash, @google_sub, @created_at,
            @playlists, @style, @friends, @pending_in, @stats, @wallet, @inventory)
    ON CONFLICT(key) DO UPDATE SET
      name = excluded.name, salt = excluded.salt, hash = excluded.hash,
      google_sub = excluded.google_sub, created_at = excluded.created_at,
      playlists = excluded.playlists, style = excluded.style,
      friends = excluded.friends, pending_in = excluded.pending_in,
      stats = excluded.stats, wallet = excluded.wallet, inventory = excluded.inventory
  `);
  return (key, rec) => stmt.run({
    key,
    name: rec.name,
    salt: rec.salt ?? null,
    hash: rec.hash ?? null,
    google_sub: rec.googleSub ?? null,
    created_at: rec.createdAt ?? 0,
    playlists: JSON.stringify(rec.playlists ?? {}),
    style: rec.style ? JSON.stringify(rec.style) : null,
    friends: JSON.stringify(rec.friends ?? []),
    pending_in: JSON.stringify(rec.pendingIn ?? []),
    stats: JSON.stringify(rec.stats ?? {}),
    wallet: rec.wallet ?? 0,
    inventory: JSON.stringify(rec.inventory ?? [])
  });
}

// V9.7 renames move an account to a new key — the old row must go.
export function makeDelete(db) {
  const stmt = db.prepare('DELETE FROM accounts WHERE key = ?');
  return (key) => stmt.run(key);
}

// One-time import of the V5 JSON store into an EMPTY db. Renames the JSON file
// to .migrated on success so it never double-imports.
export function migrateJsonIfPresent(db, jsonPath) {
  const count = db.prepare('SELECT COUNT(*) AS n FROM accounts').get().n;
  if (count > 0 || !jsonPath || !fs.existsSync(jsonPath)) return 0;
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
  } catch {
    return 0; // unreadable legacy file: leave it alone, start fresh
  }
  const upsert = makeUpsert(db);
  let n = 0;
  const tx = db.transaction(() => {
    for (const [key, rec] of Object.entries(raw.accounts ?? {})) {
      if (!rec || typeof rec.name !== 'string') continue;
      upsert(key, {
        name: rec.name,
        salt: rec.salt ?? null,
        hash: rec.hash ?? null,
        googleSub: null,
        createdAt: rec.createdAt ?? 0,
        playlists: rec.playlists ?? {},
        style: rec.style ?? null,
        friends: rec.friends ?? [],
        pendingIn: rec.pendingIn ?? [],
        stats: {},
        wallet: 0,
        inventory: []
      });
      n++;
    }
  });
  tx();
  try { fs.renameSync(jsonPath, `${jsonPath}.migrated`); } catch { /* advisory */ }
  return n;
}
