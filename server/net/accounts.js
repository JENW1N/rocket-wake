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

const scrypt = promisify(crypto.scrypt);

const DEFAULT_FILE = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)), '..', 'data', 'accounts.json'
);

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

export class AccountStore {
  // filePath: null → memory-only (tests); undefined → server/data/accounts.json.
  constructor({ filePath = DEFAULT_FILE } = {}) {
    this.filePath = filePath;
    this.accounts = new Map();   // key (lowercased name) → record
    this._tokens = new Map();    // session token → key
    this._load();
  }

  // --- persistence -----------------------------------------------------------

  _load() {
    if (!this.filePath || !fs.existsSync(this.filePath)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      for (const [key, rec] of Object.entries(raw.accounts ?? {})) {
        if (rec && typeof rec.name === 'string' && typeof rec.salt === 'string' &&
            typeof rec.hash === 'string') {
          this.accounts.set(key, {
            name: rec.name,
            salt: rec.salt,
            hash: rec.hash,
            createdAt: rec.createdAt ?? 0,
            playlists: rec.playlists && typeof rec.playlists === 'object' ? rec.playlists : {},
            style: rec.style && typeof rec.style === 'object' ? rec.style : null,
            friends: Array.isArray(rec.friends) ? rec.friends.filter((k) => typeof k === 'string') : [],
            pendingIn: Array.isArray(rec.pendingIn) ? rec.pendingIn.filter((k) => typeof k === 'string') : []
          });
        }
      }
    } catch (e) {
      // Never clobber a file we couldn't read — move it aside and start empty.
      const bad = `${this.filePath}.corrupt-${Date.now()}`;
      try { fs.renameSync(this.filePath, bad); } catch { /* keep going */ }
      console.error(`[accounts] failed to parse ${this.filePath} (${e.message}); moved to ${bad}`);
    }
  }

  _save() {
    if (!this.filePath) return;
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    const out = { version: 1, accounts: {} };
    for (const [key, rec] of this.accounts) out.accounts[key] = rec;
    const tmp = `${this.filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(out, null, 2));
    fs.renameSync(tmp, this.filePath);   // atomic on the same filesystem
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
      createdAt: Date.now(),
      playlists: {},
      friends: [],      // mutual, account keys (V6 §3)
      pendingIn: []     // friend requests TO this account, account keys
    };
    this.accounts.set(key, account);
    this._save();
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
    return { name: account.name, playlists, style: account.style ?? null };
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
    this._save();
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
      this._save();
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
