// server/net/accounts.js — self-hosted account store (DESIGN-V5 §3).
//
// Names + scrypt-hashed passwords, per-playlist Elo (K=32, team-average, start
// 1000) and W/L, persisted as one JSON file at server/data/accounts.json (dir is
// gitignored, created on demand, written atomically via tmp+rename). Session
// tokens are in-memory only — a server restart signs everyone out, which is fine
// for a friends server. NO email, NO OAuth. Server-side module: wall clocks and
// crypto randomness are fine here (the determinism rule covers shared/ only).

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { PLAYLISTS } from '../../shared/protocol.js';
import { SHOP } from '../../shared/shop.js';
import { openAccountDb, makeUpsert, makeDelete, rowToRecord, migrateJsonIfPresent } from './store.js';

const scrypt = promisify(crypto.scrypt);

const DATA_DIR = process.env.RW_DATA_DIR ||
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'data');
const DEFAULT_FILE = path.join(DATA_DIR, 'accounts.json');   // legacy V5 store (migrated)
const DEFAULT_DB = path.join(DATA_DIR, 'rocketwake.db');     // V8 SQLite store

const SCRYPT_KEYLEN = 32;
const SALT_BYTES = 16;
const TOKEN_BYTES = 24;

export const START_MMR = 1000;
export const ELO_K = 32;

const NAME_MIN = 2;
const NAME_MAX = 20;
const PASS_MIN = 4;
const PASS_MAX = 128;

// Mirrors rooms.js name hygiene: strip control chars, trim, cap length.
function cleanAccountName(raw) {
  if (typeof raw !== 'string') return null;
  // eslint-disable-next-line no-control-regex
  const s = raw.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, NAME_MAX);
  return s.length >= NAME_MIN ? s : null;
}

function freshStats() {
  return { mmr: START_MMR, wins: 0, losses: 0 };
}

// Lifetime stats — saved for signed-in captains (V8, John: "stats save on a
// Google login"). Casual and ranked both count.
function freshLifetime() {
  return { matches: 0, wins: 0, losses: 0, goals: 0, demos: 0, xp: 0 };
}

export class AccountStore {
  // dbPath: null → memory-only (tests, ':memory:'); undefined → data/rocketwake.db.
  // V8: SQLite is the durable copy (store.js); the in-memory Map stays the read
  // path, exactly like the V5 JSON design. accounts.json auto-migrates once.
  constructor({ filePath = DEFAULT_FILE, dbPath } = {}) {
    // V5 tests pass filePath:null for a memory-only store — preserve that
    // contract: no explicit dbPath + null filePath ⇒ no persistence at all.
    if (dbPath === undefined) dbPath = filePath === null ? null : DEFAULT_DB;
    this.accounts = new Map();   // key (lowercased name) → record
    this._tokens = new Map();    // session token → key
    this._db = null;
    this._upsert = null;
    if (dbPath !== null) {
      this._db = openAccountDb(dbPath);
      this._upsert = makeUpsert(this._db);
      this._deleteRow = makeDelete(this._db);
      const migrated = migrateJsonIfPresent(this._db, filePath);
      if (migrated > 0) console.log(`[accounts] migrated ${migrated} account(s) from accounts.json → SQLite`);
      this._load();
    }
  }

  // --- persistence -----------------------------------------------------------

  _load() {
    for (const row of this._db.prepare('SELECT * FROM accounts').all()) {
      const rec = rowToRecord(row);
      if (!rec.stats || typeof rec.stats.matches !== 'number') rec.stats = { ...freshLifetime(), ...rec.stats };
      this.accounts.set(row.key, rec);
    }
  }

  // Write one record through to SQLite (V5 wrote the whole file; V8 writes rows).
  _saveOne(key) {
    if (!this._upsert) return;
    const rec = this.accounts.get(key);
    if (rec) this._upsert(key, rec);
  }

  _save() {
    if (!this._upsert) return;
    for (const [key, rec] of this.accounts) this._upsert(key, rec);
  }

  // --- register / sign-in ------------------------------------------------------

  // → { ok: true, account } | { ok: false, reason }
  async register(name, pass) {
    const display = cleanAccountName(name);
    if (!display) return { ok: false, reason: `name must be ${NAME_MIN}–${NAME_MAX} characters` };
    if (typeof pass !== 'string' || pass.length < PASS_MIN || pass.length > PASS_MAX) {
      return { ok: false, reason: `password must be ${PASS_MIN}–${PASS_MAX} characters` };
    }
    const key = display.toLowerCase();
    if (this.accounts.has(key)) return { ok: false, reason: 'name already taken' };

    const salt = crypto.randomBytes(SALT_BYTES);
    const hash = await scrypt(pass, salt, SCRYPT_KEYLEN);
    // Re-check after the await: two concurrent registers must not both win.
    if (this.accounts.has(key)) return { ok: false, reason: 'name already taken' };
    const account = {
      name: display,
      salt: salt.toString('hex'),
      hash: hash.toString('hex'),
      googleSub: null,
      createdAt: Date.now(),
      playlists: {},
      friends: [],      // mutual, account keys (V6 §3)
      pendingIn: [],    // friend requests TO this account, account keys
      stats: freshLifetime(),
      wallet: 0,
      inventory: []
    };
    this.accounts.set(key, account);
    this._saveOne(key);
    return { ok: true, account };
  }

  // → { ok: true, account } | { ok: false, reason } — one vague reason for both
  // unknown-name and wrong-password (no account enumeration).
  async signIn(name, pass) {
    const display = cleanAccountName(name);
    const key = display ? display.toLowerCase() : '';
    const account = this.accounts.get(key);
    if (!account || typeof pass !== 'string' || pass.length > PASS_MAX) {
      return { ok: false, reason: 'wrong name or password' };
    }
    const hash = await scrypt(pass, Buffer.from(account.salt, 'hex'), SCRYPT_KEYLEN);
    const stored = Buffer.from(account.hash, 'hex');
    if (hash.length !== stored.length || !crypto.timingSafeEqual(hash, stored)) {
      return { ok: false, reason: 'wrong name or password' };
    }
    return { ok: true, account };
  }

  // --- session tokens (in-memory) ----------------------------------------------

  issueToken(account) {
    const token = crypto.randomBytes(TOKEN_BYTES).toString('base64url');
    this._tokens.set(token, account.name.toLowerCase());
    return token;
  }

  resolveToken(token) {
    if (typeof token !== 'string') return null;
    const key = this._tokens.get(token);
    return key ? this.accounts.get(key) ?? null : null;
  }

  byKey(key) {
    return this.accounts.get(key) ?? null;
  }

  keyOf(account) {
    return account.name.toLowerCase();
  }

  // V9.7 (John): one rename per week; names globally unique CASE-INSENSITIVELY
  // (jefF can never join Jeff — the lowercase key is the namespace). Friend
  // graphs and login tokens reference keys, so a key change repoints them all.
  rename(account, newName, now = Date.now()) {
    const display = cleanAccountName(newName);
    if (!display) return { ok: false, reason: `name must be ${NAME_MIN}–${NAME_MAX} characters — letters, numbers, _` };
    if (display === account.name) return { ok: false, reason: 'that is already your name' };
    const oldKey = this.keyOf(account);
    const newKey = display.toLowerCase();
    if (newKey !== oldKey && this.accounts.has(newKey)) return { ok: false, reason: 'name already taken' };
    const last = account.renamedAt ?? 0;
    const COOLDOWN = 7 * 24 * 3600 * 1000;
    if (now - last < COOLDOWN) {
      const days = Math.max(1, Math.ceil((COOLDOWN - (now - last)) / 86400000));
      return { ok: false, reason: `next name change in ${days} day${days === 1 ? '' : 's'}` };
    }
    account.name = display;
    account.renamedAt = now;
    if (newKey !== oldKey) {
      this.accounts.delete(oldKey);
      this.accounts.set(newKey, account);
      for (const [k, a] of this.accounts) {
        let touched = false;
        const fi = a.friends ? a.friends.indexOf(oldKey) : -1;
        if (fi >= 0) { a.friends[fi] = newKey; touched = true; }
        const pi = a.pendingIn ? a.pendingIn.indexOf(oldKey) : -1;
        if (pi >= 0) { a.pendingIn[pi] = newKey; touched = true; }
        if (touched) this._saveOne(k);
      }
      for (const [tok, k] of this._tokens) {
        if (k === oldKey) this._tokens.set(tok, newKey);
      }
      if (this._deleteRow) this._deleteRow(oldKey);
    }
    this._saveOne(newKey);
    return { ok: true, account };
  }

  // --- ratings -----------------------------------------------------------------

  getRating(account, playlist) {
    return account.playlists[playlist]?.mmr ?? START_MMR;
  }

  // Public profile (never leaks salt/hash): name + per-playlist {mmr, wins, losses}.
  profileOf(account) {
    const playlists = {};
    for (const [pl, s] of Object.entries(account.playlists)) {
      playlists[pl] = { mmr: s.mmr, wins: s.wins, losses: s.losses };
    }
    return {
      name: account.name,
      playlists,
      style: account.style ?? null,
      est: account.createdAt ? new Date(account.createdAt).getFullYear() : null, // V9.1 Est. tag
      stats: { ...freshLifetime(), ...(account.stats ?? {}) },
      wallet: account.wallet ?? 0,
      inventory: Array.isArray(account.inventory) ? account.inventory : [],
      google: !!account.googleSub
    };
  }

  // --- Google identities (V8 phase 2) -----------------------------------------

  byGoogleSub(sub) {
    if (typeof sub !== 'string' || !sub) return null;
    for (const rec of this.accounts.values()) if (rec.googleSub === sub) return rec;
    return null;
  }

  // Find-or-create for a verified Google identity. V9: with exact=true the
  // caller supplies the CLAIMED captain name (username flow) and a collision is
  // an error; legacy mode dedupes from the Google profile name.
  googleSignIn(sub, suggestedName, { exact = false } = {}) {
    const existing = this.byGoogleSub(sub);
    if (existing) return { ok: true, account: existing, created: false };
    let base = cleanAccountName(suggestedName) ?? 'Captain';
    let display = base;
    if (exact) {
      if (this.accounts.has(display.toLowerCase())) return { ok: false, reason: 'name already taken' };
    } else {
      for (let i = 2; this.accounts.has(display.toLowerCase()); i++) {
        display = `${base} ${i}`.slice(0, NAME_MAX);
        if (i > 999) return { ok: false, reason: 'could not allocate a name' };
      }
    }
    const key = display.toLowerCase();
    const account = {
      name: display,
      salt: null,
      hash: null,
      googleSub: sub,
      createdAt: Date.now(),
      playlists: {},
      friends: [],
      pendingIn: [],
      stats: freshLifetime(),
      wallet: 0,
      inventory: []
    };
    this.accounts.set(key, account);
    this._saveOne(key);
    return { ok: true, account, created: true };
  }

  // --- lifetime stats + wallet (V8 phase 1/3) -----------------------------------

  // deltas: { matches?, wins?, losses?, goals?, demos?, doubloons? }
  creditMatch(account, deltas) {
    const st = account.stats ?? (account.stats = freshLifetime());
    for (const k of ['matches', 'wins', 'losses', 'goals', 'demos', 'xp']) {
      if (typeof deltas[k] === 'number') st[k] = (st[k] ?? 0) + deltas[k];
    }
    if (typeof deltas.doubloons === 'number') {
      account.wallet = Math.max(0, (account.wallet ?? 0) + Math.round(deltas.doubloons));
    }
    this._saveOne(this.keyOf(account));
  }

  // Server-authoritative purchase. → { ok, wallet?, inventory?, reason? }
  buyItem(account, itemId) {
    const item = SHOP.items[itemId];
    if (!item) return { ok: false, reason: 'no such item' };
    const inv = Array.isArray(account.inventory) ? account.inventory : (account.inventory = []);
    if (inv.includes(itemId)) return { ok: false, reason: 'already owned' };
    const wallet = account.wallet ?? 0;
    if (wallet < item.price) return { ok: false, reason: 'not enough doubloons' };
    account.wallet = wallet - item.price;
    inv.push(itemId);
    this._saveOne(this.keyOf(account));
    return { ok: true, wallet: account.wallet, inventory: inv.slice() };
  }

  // --- friends (DESIGN-V6 §3) — mutual, by exact display name ---------------------

  // → { ok, accepted?, targetKey?, reason? }. Requesting someone who already
  // requested YOU auto-accepts (mutual intent needs no second round-trip).
  requestFriend(account, targetName) {
    const display = cleanAccountName(targetName);
    const targetKey = display ? display.toLowerCase() : '';
    const me = this.keyOf(account);
    if (!targetKey || targetKey === me) return { ok: false, reason: 'pick another captain' };
    const target = this.accounts.get(targetKey);
    if (!target) return { ok: false, reason: 'no captain by that name' };
    if (account.friends.includes(targetKey)) return { ok: false, reason: 'already friends' };
    if (target.pendingIn.includes(me)) return { ok: false, reason: 'request already sent' };
    if (account.pendingIn.includes(targetKey)) {
      this._befriend(me, targetKey);
      return { ok: true, accepted: true, targetKey };
    }
    target.pendingIn.push(me);
    this._saveOne(targetKey);
    return { ok: true, accepted: false, targetKey };
  }

  // → { ok, targetKey?, reason? } — fromName must be a pending request.
  acceptFriend(account, fromName) {
    const display = cleanAccountName(fromName);
    const fromKey = display ? display.toLowerCase() : '';
    const me = this.keyOf(account);
    if (!account.pendingIn.includes(fromKey)) return { ok: false, reason: 'no pending request from them' };
    if (!this.accounts.has(fromKey)) {
      account.pendingIn = account.pendingIn.filter((k) => k !== fromKey);
      this._saveOne(me);
      return { ok: false, reason: 'no captain by that name' };
    }
    this._befriend(me, fromKey);
    return { ok: true, targetKey: fromKey };
  }

  // → { ok, targetKey } — removes friendship AND any pendings, both directions.
  removeFriend(account, name) {
    const display = cleanAccountName(name);
    const targetKey = display ? display.toLowerCase() : '';
    const me = this.keyOf(account);
    const target = this.accounts.get(targetKey);
    account.friends = account.friends.filter((k) => k !== targetKey);
    account.pendingIn = account.pendingIn.filter((k) => k !== targetKey);
    if (target) {
      target.friends = target.friends.filter((k) => k !== me);
      target.pendingIn = target.pendingIn.filter((k) => k !== me);
    }
    this._save();
    return { ok: true, targetKey };
  }

  _befriend(a, b) {
    const A = this.accounts.get(a);
    const B = this.accounts.get(b);
    if (!A || !B) return;
    if (!A.friends.includes(b)) A.friends.push(b);
    if (!B.friends.includes(a)) B.friends.push(a);
    A.pendingIn = A.pendingIn.filter((k) => k !== b);
    B.pendingIn = B.pendingIn.filter((k) => k !== a);
    this._save();
  }

  friendsOf(account) { return account.friends ?? []; }
  pendingOf(account) { return account.pendingIn ?? []; }

  // Team-average Elo, K=32 (DESIGN-V5 §3): every member of a team gets the same
  // delta, computed from the difference of team-average MMRs. winner is
  // 'blue' | 'orange' | null (draw). blueKeys/orangeKeys are account keys; either
  // side empty → no-op (ranked never seats guests, so this only guards misuse).
  // → { blueDelta, orangeDelta } | null
  applyRankedResult({ playlist, blueKeys, orangeKeys, winner }) {
    if (!PLAYLISTS[playlist]?.ranked) return null;
    const blue = blueKeys.map((k) => this.accounts.get(k)).filter(Boolean);
    const orange = orangeKeys.map((k) => this.accounts.get(k)).filter(Boolean);
    if (blue.length === 0 || orange.length === 0) return null;

    const avg = (team) => team.reduce((s, a) => s + this.getRating(a, playlist), 0) / team.length;
    const expBlue = 1 / (1 + Math.pow(10, (avg(orange) - avg(blue)) / 400));
    const scoreBlue = winner === 'blue' ? 1 : winner === 'orange' ? 0 : 0.5;
    const blueDelta = Math.round(ELO_K * (scoreBlue - expBlue));
    const orangeDelta = Math.round(ELO_K * ((1 - scoreBlue) - (1 - expBlue)));

    const apply = (team, delta, won) => {
      for (const a of team) {
        const s = a.playlists[playlist] ?? (a.playlists[playlist] = freshStats());
        s.mmr += delta;
        if (won === true) s.wins += 1;
        else if (won === false) s.losses += 1;   // draws touch neither counter
      }
    };
    apply(blue, blueDelta, winner === null ? null : winner === 'blue');
    apply(orange, orangeDelta, winner === null ? null : winner === 'orange');
    this._save();
    return { blueDelta, orangeDelta };
  }
}
