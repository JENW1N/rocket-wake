// server/net/rooms.js — Room (one live match/lobby) + RoomManager (DESIGN-V5 §3).
//
// V5 turns the old single-room server into a manager: sessions arrive at a menu
// scope (hello → session), then queue (casual/ranked FIFO matchmaking), start a
// freeplay room, or create/join a private room by 4-letter code. Each Room owns
// a Simulation, its player seats, lobby settings and reconnect machinery — the
// ENTIRE in-room message flow is the pre-V5 code, unchanged. The manager owns
// the sockets: it size-checks + parses every frame once, answers menu-scope
// messages itself, and hands in-room traffic to the session's Room. This file is
// the trust boundary: every client-supplied value is validated/clamped here
// (protocol.js unpackInput does the float work), inputs are rate-limited per
// client before they reach the sim, and auth attempts are rate-limited per
// session.

import crypto from 'node:crypto';
import { AI, BALL_MODES, BOATS, DEFAULT_BALL_MODE, DEFAULT_STYLE, MATCH, NET, STYLE, TICK_RATE, WAVES } from '../../shared/constants.js';
import { MSG, PLAYLISTS, r3, safeParse, unpackInput } from '../../shared/protocol.js';
import { SHOP, lockedIndex } from '../../shared/shop.js';
import { xpForMatch, levelFromXp } from '../../shared/levels.js';
import { combinedMmr, LEGEND_CUT, PLACEMENT_GAMES } from '../../shared/ranks.js';
import { censor } from '../../shared/profanity.js';
import { Simulation } from '../game/simulation.js';
import { AccountStore } from './accounts.js';

const MAX_MSG_BYTES = 4096;         // inputs are ~80 bytes; anything huge is garbage
const LOBBY_RETURN_MS = 10000;      // end-screen dwell before the room returns to lobby

// Server-measured per-player RTT (the client's own rttMs is client-side only; the
// scoreboard needs everyone's). A ws-level ping frame carrying its send timestamp is
// piggybacked on each app-level MSG.PING; the protocol-mandated pong echoes the exact
// payload, so a sample is only accepted when it matches the one probe in flight —
// unsolicited/forged pong frames and the index.js heartbeat's empty-payload pongs
// can't pollute the measurement.
const RTT_EMA = 0.3;                // smoothing toward new samples
const RTT_PROBE_MIN_MS = 900;       // min gap between probes (clients ping every 2 s)
const RTT_PROBE_STALE_MS = 10000;   // an unanswered probe is abandoned after this
const LOBBY_PING_REFRESH_TICKS = 2 * TICK_RATE; // ping-only lobby refresh cadence
const MAX_NAME_LEN = 20;
const BOT_SUFFIX = ' 🤖';
const BOT_NAMES = ['Bot Skipper', 'Bot Buoy', 'Bot Gull', 'Bot Anchor', 'Bot Drift', 'Bot Wake'];
const BOAT_TYPES = Object.keys(BOATS);
const TEAM_NAMES = ['blue', 'orange'];

// --- manager tuning (DESIGN-V5 §3) -------------------------------------------
const MAX_ROOMS = 16;               // sim cost ~0.14 ms/tick each; refuse beyond
const CASUAL_FILL_MS = 15000;       // casual queue: bot-fill remaining seats after this
const RANKED_WINDOW_BASE = 150;     // ±MMR at enqueue time…
const RANKED_WINDOW_STEP = 100;     // …expanding by this…
const RANKED_WINDOW_STEP_MS = 10000; // …every 10 s of waiting
const AUTH_RATE_LIMIT = 5;          // auth attempts per window per session ("5/min")
const AUTH_RATE_WINDOW_MS = 60000;
// Room codes: unambiguous alphabet (no I/L/O — 0/1 lookalikes), crypto random.
const ROOM_CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ';
const ROOM_CODE_LEN = 4;
const PARTY_MAX = 3;   // V6 §3 — a party fits one team (max team size)

function clampInt(v, lo, hi, fallback) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return fallback;
  return Math.min(hi, Math.max(lo, Math.round(v)));
}

function cleanName(raw, fallback) {
  if (typeof raw !== 'string') return fallback;
  // eslint-disable-next-line no-control-regex
  const s = raw.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, MAX_NAME_LEN);
  return s.length > 0 ? s : fallback;
}

// V8: Google Sign-In (feature-flagged by env). No client id → password flow
// only, exactly as before; with one, verified Google identities can sign in
// and NEW password registrations are retired (roadmap: Google-only signups).
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || null;
let _googleVerifier = null;
async function verifyGoogleToken(idToken) {
  if (!GOOGLE_CLIENT_ID) return null;
  if (!_googleVerifier) {
    const { OAuth2Client } = await import('google-auth-library');
    _googleVerifier = new OAuth2Client(GOOGLE_CLIENT_ID);
  }
  const ticket = await _googleVerifier.verifyIdToken({ idToken, audience: GOOGLE_CLIENT_ID });
  return ticket.getPayload(); // { sub, name, given_name, email, ... }
}

// V6 §2: style loadout — compact catalog indices, clamped here (trust boundary).
// V8: premium indices (SHOP) clamp to 0 unless the inventory owns them — the
// server is the trust boundary for equips, not the garage UI.
function sanitizeStyle(raw, inventory = []) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const idx = (v, n) => (Number.isInteger(v) && v >= 0 && v < n ? v : 0);
  const own = (kind, v) => (lockedIndex(kind, v, inventory) ? 0 : v);
  const teamPart = (part, team) => {
    const t = part && typeof part === 'object' ? part : {};
    return {
      pri: idx(t.pri, STYLE.teamPaints[team].length),
      acc: own('accent', idx(t.acc, STYLE.accents.length)),
      fin: idx(t.fin, STYLE.finishes.length),
      dec: idx(t.dec, STYLE.decals.length) // V10 Paint Kit (free set for now)
    };
  };
  return {
    blue: teamPart(src.blue, 'blue'),
    orange: teamPart(src.orange, 'orange'),
    r: own('trail', idx(src.r, STYLE.trails.length)),
    pen: own('pennant', idx(src.pen, STYLE.pennants.length)),
    eng: idx(src.eng, STYLE.engines.length),
    gx: idx(src.gx, STYLE.explosions.length),
    tag: idx(src.tag, STYLE.tags.length),
    ban: idx(src.ban, STYLE.banners.length),
    banc: own('accent', src.banc === undefined ? DEFAULT_STYLE.banc : idx(src.banc, STYLE.accents.length)), // banner tints share the accent catalog (incl. shop premium)
    bord: idx(src.bord, STYLE.borders.length)
  };
}

function validBoatType(v) {
  return typeof v === 'string' && Object.hasOwn(BOATS, v) ? v : null;
}

// --- Simulation contract adapters -------------------------------------------
// Simulation (server/game/simulation.js) is written to the DESIGN §8 interface.
// Two touch points are implicit in that contract; both are wrapped here so any
// interface drift is a one-line fix:

// Start the match (lobby → countdown). Simulation "builds the match", so either
// it re-exports a starter or exposes the Match instance.
export function startSimMatch(sim) {
  if (typeof sim.startMatch === 'function') return sim.startMatch();
  if (sim.match && typeof sim.match.start === 'function') return sim.match.start();
  throw new Error('Simulation exposes neither startMatch() nor match.start()');
}

// True match phase, including lobby warmup (snapshot phase maps lobby → play,
// so it cannot be used to gate host config messages).
function simPhase(sim) {
  if (sim.match && typeof sim.match.phase === 'string') return sim.match.phase;
  return typeof sim.phase === 'string' ? sim.phase : 'lobby';
}

// Boat entity lookup, tolerant of Map / array / plain-object storage.
function findBoatEntity(sim, boatId) {
  const boats = sim.boats;
  if (!boats) return null;
  if (typeof boats.get === 'function') return boats.get(boatId) ?? null;
  if (Array.isArray(boats)) {
    for (let i = 0; i < boats.length; i++) if (boats[i] && boats[i].id === boatId) return boats[i];
    return null;
  }
  return boats[boatId] ?? null;
}

// -----------------------------------------------------------------------------

export class Room {
  constructor({ waveSeed = WAVES.defaultSeed, id = 'room', playlist = 'private', code = null, teamSize = 2 } = {}) {
    this.id = id;                 // manager-assigned; rides matchFound as roomId
    this.playlist = playlist;     // 'private' | 'freeplay' | a PLAYLISTS key
    this.tallyGoals = new Map();  // V8: playerId → goals this match
    this.tallyDemos = new Map();  // V8: playerId → demolitions this match
    this.code = code;             // 4-letter join code (private rooms only)
    this.onEmpty = null;          // manager hook: last human seat gone → destroy
    this.onMatchEnd = null;       // manager hook: ranked Elo application

    this.waveSeed = waveSeed >>> 0;
    this.settings = {
      teamSize: clampInt(teamSize, 1, MATCH.maxPerTeam, 2),
      botsBlue: 0,
      botsOrange: 0,
      botSkill: 'medium',
      matchLength: MATCH.lengthSeconds,
      waveIntensity: 1,
      ballMode: DEFAULT_BALL_MODE
    };

    this.players = new Map();     // playerId → player record (connected + reconnect-pending humans)
    this.byWs = new Map();        // ws → player record
    this.byToken = new Map();     // reconnect token → player record
    this.bots = [];               // lobby-configured bots: { id, name, type, team, boatId }

    this.nextId = 1;
    this.joinCounter = 0;
    this.botNameCounter = 0;
    this._simDirty = false;       // matchLength/botSkill changed since sim construction
    this._lobbyReturnTimer = null; // pending post-match return to the lobby
    this._rttDirty = false;       // a displayed ping changed since the last lobby broadcast
    this._pingRefreshTicks = 0;   // cadence counter for ping-only lobby refreshes
    this._destroyed = false;

    this.sim = this._buildSim();
  }

  // One 60 Hz step; called by the manager's loop. Drains sim events and broadcasts
  // them as protocol event messages.
  tick() {
    this.sim.tick();
    const evts = this.sim.events;
    if (Array.isArray(evts) && evts.length > 0) {
      for (const e of evts.splice(0)) {
        if (!e || typeof e !== 'object') continue;
        // V8 lifetime stats: per-match tallies by player id (bots have no account
        // and simply never get credited).
        if (e.kind === 'goal' && e.scorer != null) {
          this.tallyGoals.set(e.scorer, (this.tallyGoals.get(e.scorer) ?? 0) + 1);
        } else if (e.kind === 'demo' && e.attacker != null) {
          this.tallyDemos.set(e.attacker, (this.tallyDemos.get(e.attacker) ?? 0) + 1);
        }
        this.broadcast(typeof e.t === 'string' ? e : { t: MSG.EVENT, ...e });
        // Match over: after the end screen has had its moment, return the room to
        // the lobby (fresh sim in warmup) so the host can start a rematch — the
        // lobby overlay is the only START sender, and it only shows in 'lobby'.
        if (e.kind === 'matchEnd') {
          if (this.onMatchEnd) this.onMatchEnd(e);
        }
        // V9.5: the sim's stats-board timer expired (podium 9s + board 45s).
        // Private rooms rebuild to the lobby for a rematch; queue-room clients
        // take the same event as their cue to leave (and empty rooms tear down).
        if (e.kind === 'endTimeout') {
          this._scheduleLobbyReturn(0);
        }
      }
    }
    // Ping freshness: lobby entries carry each human's server-measured rttMs.
    // Rebroadcast on a slow cadence, and only when a rounded value actually moved,
    // so the scoreboard stays live without spamming clients per measurement.
    if (++this._pingRefreshTicks >= LOBBY_PING_REFRESH_TICKS) {
      this._pingRefreshTicks = 0;
      if (this._rttDirty) this.broadcastLobby();
    }
  }

  // Per-client snapshots (each carries that client's own input ack).
  broadcastSnapshots() {
    for (const p of this.players.values()) {
      if (!p.connected || !p.ws || p.ws.readyState !== p.ws.OPEN) continue;
      const snap = this.sim.snapshot(p.id);
      if (!snap) continue;
      if (snap.t !== MSG.SNAP) snap.t = MSG.SNAP;
      p.ws.send(JSON.stringify(snap));
    }
  }

  broadcast(msgObj) {
    const payload = JSON.stringify(msgObj);
    for (const p of this.players.values()) {
      if (p.connected && p.ws && p.ws.readyState === p.ws.OPEN) p.ws.send(payload);
    }
  }

  // --- message routing ---------------------------------------------------------

  // In-room traffic, already size-checked and parsed by the manager. The flow is
  // the pre-V5 _onMessage body: PING answered with sim time (works even during
  // the lobby load), then everything else requires a seat.
  handleMessage(ws, msg) {
    if (msg.t === MSG.PING) {
      const cts = typeof msg.cts === 'number' && Number.isFinite(msg.cts) ? msg.cts : 0;
      if (ws.readyState === ws.OPEN) {
        ws.send(JSON.stringify({ t: MSG.PONG, cts, st: r3(this.sim.simTime) }));
      }
      const pinger = this.byWs.get(ws);
      if (pinger) this._probeRtt(pinger);   // ride the client's ping cadence
      return;
    }

    const p = this.byWs.get(ws);
    if (!p) return; // no seat on this socket (hello/menu traffic never lands here)
    switch (msg.t) {
      case MSG.INPUT: this._onInput(p, msg); break;
      case MSG.CONFIG: this._onConfig(p, msg); break;
      case MSG.START: this._onStart(p); break;
      case MSG.CHAT: this._onChat(p, msg); break;
      case 'debug': if (process.env.RW_DEBUG === '1') this._onDebug(p, msg); break;
      // duplicate hello on a live seat is ignored
    }
  }

  // --- join / reconnect -----------------------------------------------------------

  // Reconnect: does this room hold a seat for the token? Reclaims it when so.
  resumeToken(ws, token, msg) {
    const pending = this.byToken.get(token);
    if (!pending) return null;
    if (pending.connected) {
      // Takeover: the client reconnected before the server noticed the old
      // socket die (half-open TCP survives until the heartbeat reaps it). The
      // token proves identity — drop the zombie socket and hand over the seat,
      // instead of seating a duplicate or bouncing them with 'room full'.
      const oldWs = pending.ws;
      pending.connected = false;
      pending.ws = null;
      if (oldWs) {
        this.byWs.delete(oldWs); // its eventual 'close' event finds no seat
        try { oldWs.terminate(); } catch { /* already dead */ }
      }
    }
    this._reclaim(ws, pending, msg);
    return pending;
  }

  // Fresh seat (manager-directed: queue match, freeplay, private join). Returns
  // the player record, or null when the room can't take them — the manager
  // answers the client (the pre-V5 code closed the socket; menus get errors now).
  addPlayer(ws, { name, boat, team = null, style = null, inventory = [] } = {}) {
    const { teamSize } = this.settings;
    const forcedTeam = TEAM_NAMES.includes(team) ? team : null;
    if (forcedTeam) {
      if (this._humanCount(forcedTeam) >= teamSize) return null;
    } else if (this._humanCount('blue') >= teamSize && this._humanCount('orange') >= teamSize) {
      return null; // both teams full of humans (incl. reconnect-pending)
    }

    const id = this.nextId++;
    const p = {
      id,
      joinOrder: this.joinCounter++,
      token: crypto.randomUUID(),
      name: cleanName(name, `Captain ${id}`),
      boat: validBoatType(boat) ?? 'jetski',
      style: style ? sanitizeStyle(style, inventory) : { ...DEFAULT_STYLE },   // V6 §2
      inventory,            // V8: owned shop items (equips re-clamped in-room)
      team: forcedTeam ?? this._balancedTeam(),
      boatId: undefined,
      host: false,
      connected: true,
      ws,
      accountKey: null,     // signed-in account key (manager stamps it; ranked Elo)
      rlWindowEnd: 0,
      rlCount: 0,
      graceTimer: null,
      rttMs: null,          // EMA of server-measured ws-level RTT; null = no sample yet
      rttProbeAt: 0,        // Date.now() when the in-flight probe was sent
      rttPending: null      // exact payload the pong must echo; null = none in flight
    };
    this.players.set(id, p);
    this.byWs.set(ws, p);
    this.byToken.set(p.token, p);

    this._addToSim(p);
    this._migrateHost();          // first human in becomes host
    this._syncBots();             // a joining human may displace a fill bot
    this._send(p, this._welcomeMsg(p));
    this.broadcastLobby();
    return p;
  }

  _reclaim(ws, p, msg) {
    clearTimeout(p.graceTimer);
    p.graceTimer = null;
    p.connected = true;
    p.ws = ws;
    p.rlWindowEnd = 0;
    p.rlCount = 0;
    p.rttMs = null;         // new socket, possibly a new network path — measure afresh
    p.rttProbeAt = 0;
    p.rttPending = null;
    p.name = cleanName(msg.name, p.name);
    this.byWs.set(ws, p);

    this._setBotControlled(p, false);   // human retakes the wheel
    this._migrateHost();                // regains host only if nobody holds it
    this._send(p, this._welcomeMsg(p));
    this.broadcastLobby();
  }

  handleClose(ws) {
    const p = this.byWs.get(ws);
    this.byWs.delete(ws);
    if (!p || !p.connected) return;
    p.connected = false;
    p.ws = null;

    // Bot drives the boat during the reconnect grace window.
    this._setBotControlled(p, true);
    if (p.host) {
      p.host = false;
      this._migrateHost();
    }
    p.graceTimer = setTimeout(() => this._expirePlayer(p), NET.reconnectGraceSec * 1000);
    this.broadcastLobby();
  }

  // Deliberate exit (menu leaveRoom): no reconnect grace — free the seat now.
  removePlayer(ws) {
    const p = this.byWs.get(ws);
    if (!p) return false;
    this.byWs.delete(ws);
    clearTimeout(p.graceTimer);
    p.graceTimer = null;
    p.connected = false;
    p.ws = null;
    this.sim.removeBoat(p.boatId);
    this.players.delete(p.id);
    this.byToken.delete(p.token);
    if (p.host) {
      p.host = false;
      this._migrateHost();
    }
    this._syncBots();
    this.broadcastLobby();
    this._checkEmpty();
    return true;
  }

  _expirePlayer(p) {
    if (p.connected) return;      // reclaimed while the timeout was in flight
    this.sim.removeBoat(p.boatId);
    this.players.delete(p.id);
    this.byToken.delete(p.token);
    this._syncBots();
    this.broadcastLobby();
    this._checkEmpty();
  }

  // --- lifecycle (manager) -------------------------------------------------------

  get isEmpty() {
    return this.players.size === 0;
  }

  _checkEmpty() {
    if (this.players.size === 0 && !this._destroyed && this.onEmpty) this.onEmpty(this);
  }

  // Stop every timer this room owns. The manager calls this on empty/shutdown;
  // sockets are the manager's to close, never the room's.
  destroy() {
    this._destroyed = true;
    this._clearLobbyReturn();
    for (const p of this.players.values()) {
      clearTimeout(p.graceTimer);
      p.graceTimer = null;
    }
  }

  // --- input (hot path: no allocation beyond unpackInput's result) --------------

  _onInput(p, msg) {
    const now = Date.now();
    if (now >= p.rlWindowEnd) {   // rolling 1 s window
      p.rlWindowEnd = now + 1000;
      p.rlCount = 0;
    }
    if (++p.rlCount > NET.maxInputRate) return;   // flooding: drop silently

    const input = unpackInput(msg.u);             // clamps [−1,1], NaN-rejects → null
    if (!input) return;
    const seq = typeof msg.seq === 'number' && Number.isFinite(msg.seq) ? msg.seq : undefined;
    this.sim.setInput(p.boatId, input, seq);
  }

  // --- server-side RTT (ws-level ping/pong, one probe in flight per player) -----

  _probeRtt(p) {
    const now = Date.now();
    if (p.rttPending !== null && now - p.rttProbeAt < RTT_PROBE_STALE_MS) return;
    if (now - p.rttProbeAt < RTT_PROBE_MIN_MS) return;   // ping-spammers get no frame amplification
    const ws = p.ws;
    if (!ws || ws.readyState !== ws.OPEN || typeof ws.ping !== 'function') return;
    p.rttProbeAt = now;
    p.rttPending = String(now);
    try { ws.ping(p.rttPending); } catch { p.rttPending = null; }
  }

  handleWsPong(ws, data) {
    const p = this.byWs.get(ws);
    if (!p || p.rttPending === null) return;
    let payload = '';
    try { payload = data ? data.toString() : ''; } catch { return; }
    if (payload !== p.rttPending) return;   // heartbeat pong (empty) / stale / forged
    p.rttPending = null;
    const rtt = Date.now() - p.rttProbeAt;
    if (rtt < 0 || rtt > RTT_PROBE_STALE_MS) return;
    const prevShown = p.rttMs === null ? -1 : Math.round(p.rttMs);
    p.rttMs = p.rttMs === null ? rtt : p.rttMs + (rtt - p.rttMs) * RTT_EMA;
    if (Math.round(p.rttMs) !== prevShown) this._rttDirty = true;
  }

  // --- chat (V9.1) -------------------------------------------------------------------
  // Humans only by construction (bots have no sockets). 4 messages / 8 s per
  // seat; text stripped of control chars and capped — the client renders as
  // textContent so markup is inert anyway.
  // RW_DEBUG=1 only (test instances): fabricate a finished match so the podium
  // and stats board can be verified without playing five minutes.
  _onDebug(p, msg) {
    // kind 'goal': fling the ball into a net with the sender attributed as
    // scorer — exercises the REAL goal → celebration → replay pipeline.
    if (msg.kind === 'goal') {
      const sim = this.sim;
      if (sim.match.phase !== 'play') return;
      const boat = sim.getBoat(p.id) ?? sim._boatList[0];
      if (!boat) return;
      sim.ball.recordTouch(boat, sim.tickCount);
      const sign = boat.team === 'blue' ? 1 : -1; // shoot at the opponent's net
      const b = sim.ball.state;
      b.pos.x = 0; b.pos.y = 3; b.pos.z = sign * 62;
      b.vel.x = 0; b.vel.y = 1; b.vel.z = sign * 34;
      return;
    }
    if (msg.kind !== 'endMatch') return;
    const sim = this.sim;
    const m = sim.match;
    const want = Math.max(0, Math.min(6, msg.bots | 0));
    for (let i = 0; i < want; i++) {
      sim.addBoat({
        name: ['Tidebreaker', 'SaltyPete', 'HullPoint', 'BoomStick', 'DriftQueen', 'Squall'][i],
        type: ['speedboat', 'jetski', 'pontoon', 'yacht', 'speedboat', 'jetski'][i],
        team: i % 2 === 0 ? (p.team === 'blue' ? 'orange' : 'blue') : p.team,
        bot: true
      });
    }
    m.phase = 'play';
    m.score.blue = Array.isArray(msg.score) ? msg.score[0] | 0 : 4;
    m.score.orange = Array.isArray(msg.score) ? msg.score[1] | 0 : 1;
    // plausible varied rows so the board reads like a real game
    let k = 0;
    for (const b of sim._boatList) {
      const r = sim.stats._row(b.id);
      r.goals = [1, 2, 1, 0, 1, 0, 0][k % 7];
      r.assists = [0, 1, 3, 0, 0, 1, 0][k % 7];
      r.saves = [2, 2, 2, 3, 1, 2, 0][k % 7];
      r.shots = [3, 4, 5, 4, 4, 0, 1][k % 7];
      r.demos = [0, 1, 0, 0, 0, 0, 1][k % 7];
      r.touches = [45, 31, 61, 47, 33, 37, 20][k % 7];
      k++;
    }
    m._end();
  }

  _onChat(p, msg) {
    const now = Date.now();
    if (now > (p.chatWindowEnd ?? 0)) {
      p.chatWindowEnd = now + 8000;
      p.chatCount = 0;
    }
    if (++p.chatCount > 4) return;
    let text = typeof msg.text === 'string' ? msg.text : '';
    // eslint-disable-next-line no-control-regex
    text = text.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 120);
    if (!text) return;
    text = censor(text); // V9.5 (John): bad words never leave the server
    this.broadcast({ t: MSG.CHAT, from: p.id, name: p.name, team: p.team, text });
  }

  // --- lobby config ---------------------------------------------------------------

  _onConfig(p, msg) {
    if (msg.style && typeof msg.style === 'object') {
      p.style = sanitizeStyle(msg.style, p.inventory);
      this.broadcastLobby();
    }
    if (simPhase(this.sim) !== 'lobby') return;   // config is a lobby-warmup affair
    let changed = false;

    // Per-player choices (boat/team apply to the SENDER; any player may pick theirs).
    const boat = validBoatType(msg.boat);
    if (boat && boat !== p.boat) {
      p.boat = boat;
      this._respawnInSim(p);
      changed = true;
    }
    if (TEAM_NAMES.includes(msg.team) && msg.team !== p.team &&
        this._humanCount(msg.team) < this.settings.teamSize) {
      p.team = msg.team;
      this._respawnInSim(p);
      this._syncBots();
      changed = true;
    }

    // Room settings: host only, clamped.
    if (p.host) changed = this._applyHostSettings(msg) || changed;

    if (changed) this.broadcastLobby();
  }

  _applyHostSettings(msg) {
    const s = this.settings;
    let changed = false;

    if ('teamSize' in msg) {
      // Never shrink below the humans already seated on a team.
      const floor = Math.max(1, this._humanCount('blue'), this._humanCount('orange'));
      const v = clampInt(msg.teamSize, floor, MATCH.maxPerTeam, s.teamSize);
      if (v !== s.teamSize) { s.teamSize = v; changed = true; }
    }
    if ('botsBlue' in msg) {
      const v = clampInt(msg.botsBlue, 0, MATCH.maxPerTeam, s.botsBlue);
      if (v !== s.botsBlue) { s.botsBlue = v; changed = true; }
    }
    if ('botsOrange' in msg) {
      const v = clampInt(msg.botsOrange, 0, MATCH.maxPerTeam, s.botsOrange);
      if (v !== s.botsOrange) { s.botsOrange = v; changed = true; }
    }
    if ('botSkill' in msg && typeof msg.botSkill === 'string' &&
        Object.hasOwn(AI, msg.botSkill) && msg.botSkill !== s.botSkill) {
      s.botSkill = msg.botSkill;
      this._simDirty = true;      // applied at the next sim (re)build — match start
      changed = true;
    }
    if ('matchLength' in msg) {
      const v = clampInt(msg.matchLength, 30, 1200, s.matchLength);
      if (v !== s.matchLength) { s.matchLength = v; this._simDirty = true; changed = true; }
    }
    if ('waveIntensity' in msg && typeof msg.waveIntensity === 'number' &&
        Number.isFinite(msg.waveIntensity)) {
      const v = Math.min(2, Math.max(0, msg.waveIntensity));
      if (v !== s.waveIntensity) {
        s.waveIntensity = v;
        // Wave intensity is physics: rebuild NOW so warmup water matches what
        // clients predict against (they follow lobby settings immediately).
        this._rebuildSim();
        changed = true;
      }
    }
    if ('ballMode' in msg && typeof msg.ballMode === 'string' &&
        Object.hasOwn(BALL_MODES, msg.ballMode) && msg.ballMode !== s.ballMode) {
      s.ballMode = msg.ballMode;
      // Ball mode is physics too (waveIntensity precedent): rebuild NOW so the
      // warmup ball already plays the new mode, and the settings object riding
      // every welcome/lobby broadcast lets clients resolve the same mode.
      this._rebuildSim();
      changed = true;
    }
    if (changed) this._syncBots();
    return changed;
  }

  _onStart(p) {
    if (!p.host) return;
    const phase = simPhase(this.sim);
    if (phase === 'lobby') {
      if (this._simDirty) this._rebuildSim();
      startSimMatch(this.sim);
    } else if (phase === 'over' || phase === 'stats') {
      this._clearLobbyReturn();   // instant rematch beats the pending lobby return
      this._rebuildSim();         // rematch: fresh Match, same waveSeed
      startSimMatch(this.sim);
    } else {
      return;                     // countdown/play/goal: ignore
    }
    this.broadcastLobby();
  }

  // Queue rooms: seats were dealt by the manager; kick off without a host press.
  startMatch() {
    if (simPhase(this.sim) !== 'lobby') return;
    if (this._simDirty) this._rebuildSim();
    startSimMatch(this.sim);
    this.broadcastLobby();
  }

  _scheduleLobbyReturn(delayMs = LOBBY_RETURN_MS) {
    this._clearLobbyReturn();
    this._lobbyReturnTimer = setTimeout(() => {
      this._lobbyReturnTimer = null;
      const ph = simPhase(this.sim);
      if (ph !== 'over' && ph !== 'stats') return; // a rematch already started
      this._rebuildSim();
      this.broadcastLobby();
    }, delayMs);
  }

  _clearLobbyReturn() {
    if (this._lobbyReturnTimer !== null) {
      clearTimeout(this._lobbyReturnTimer);
      this._lobbyReturnTimer = null;
    }
  }

  // --- sim membership ---------------------------------------------------------

  _buildSim() {
    this._simDirty = false;
    return new Simulation({
      waveSeed: this.waveSeed,
      waveIntensity: this.settings.waveIntensity,
      matchSettings: {
        matchLength: this.settings.matchLength,
        botSkill: this.settings.botSkill,
        ballMode: this.settings.ballMode
      },
      // Carry the tick counter across rebuilds: snapshot ticks / pong sim time must
      // never regress or clients drop every snap until the new epoch catches up.
      startTick: this.sim ? this.sim.tickCount : 0
    });
  }

  // Fresh Simulation with current settings; every seated boat is re-added in join
  // order (kickoff placement is the sim's job). Used for wave-intensity changes,
  // stale match settings at start, and rematches.
  _rebuildSim() {
    this.sim = this._buildSim();
    const humans = [...this.players.values()].sort((a, b) => a.joinOrder - b.joinOrder);
    for (const p of humans) {
      this._addToSim(p);
      if (!p.connected) this._setBotControlled(p, true);
    }
    for (const b of this.bots) {
      b.boatId = this.sim.addBoat({ playerId: b.id, name: b.name, type: b.type, team: b.team, bot: true }) ?? b.id;
    }
  }

  _addToSim(p) {
    const returned = this.sim.addBoat({ playerId: p.id, name: p.name, type: p.boat, team: p.team, bot: false });
    const boatId = returned ?? p.id;
    const idChanged = p.boatId !== undefined && p.boatId !== boatId;
    p.boatId = boatId;
    // The welcome id keys the client's own boat in snapshots; if a rebuild handed
    // out a different id, re-welcome so prediction re-binds.
    if (idChanged && p.connected) this._send(p, this._welcomeMsg(p));
  }

  // Boat-type or team change during warmup: replace the sim boat in place.
  _respawnInSim(p) {
    this.sim.removeBoat(p.boatId);
    this._addToSim(p);
    if (!p.connected) this._setBotControlled(p, true);
  }

  _setBotControlled(p, isBot) {
    if (typeof this.sim.setBot === 'function') {
      this.sim.setBot(p.boatId, isBot);
    } else {
      const boat = findBoatEntity(this.sim, p.boatId);
      if (boat) boat.bot = isBot;
    }
    const boat = findBoatEntity(this.sim, p.boatId);
    if (boat && typeof boat.name === 'string') {
      boat.name = isBot ? p.name + BOT_SUFFIX : p.name;
    }
  }

  // Keep lobby-configured bots in step with settings: each team carries
  // min(bots setting, free seats) fill bots; humans displace them.
  _syncBots() {
    let changed = false;
    for (const team of TEAM_NAMES) {
      const setting = team === 'blue' ? this.settings.botsBlue : this.settings.botsOrange;
      const desired = Math.max(0, Math.min(setting, this.settings.teamSize - this._humanCount(team)));
      let current = this.bots.filter((b) => b.team === team).length;
      while (current < desired) { this._addBot(team); current++; changed = true; }
      while (current > desired) { this._removeBot(team); current--; changed = true; }
    }
    if (changed) this.broadcastLobby();
    return changed;
  }

  _addBot(team) {
    const id = this.nextId++;
    const bot = {
      id,
      name: BOT_NAMES[this.botNameCounter++ % BOT_NAMES.length],
      type: BOAT_TYPES[id % BOAT_TYPES.length],
      team,
      boatId: undefined
    };
    bot.boatId = this.sim.addBoat({ playerId: id, name: bot.name, type: bot.type, team, bot: true }) ?? id;
    this.bots.push(bot);
  }

  _removeBot(team) {
    for (let i = this.bots.length - 1; i >= 0; i--) {
      if (this.bots[i].team !== team) continue;
      this.sim.removeBoat(this.bots[i].boatId);
      this.bots.splice(i, 1);
      return;
    }
  }

  // --- host / teams -------------------------------------------------------------

  // Ensure exactly one CONNECTED human is host whenever any human is connected.
  _migrateHost() {
    let best = null;
    for (const p of this.players.values()) {
      if (!p.connected) continue;
      if (p.host) return;         // a connected host already exists — nothing to do
      if (!best || p.joinOrder < best.joinOrder) best = p;
    }
    if (best) best.host = true;
  }

  _humanCount(team) {
    let n = 0;
    for (const p of this.players.values()) if (p.team === team) n++;
    return n;
  }

  // Join balance: team with fewer humans, ties → blue, full team → the other.
  _balancedTeam() {
    const blue = this._humanCount('blue');
    const orange = this._humanCount('orange');
    const pick = orange < blue ? 'orange' : 'blue';
    return this._humanCount(pick) >= this.settings.teamSize
      ? (pick === 'blue' ? 'orange' : 'blue')
      : pick;
  }

  // --- outbound -------------------------------------------------------------------

  _welcomeMsg(p) {
    return {
      t: MSG.WELCOME,
      id: p.boatId,
      token: p.token,
      host: p.host,
      waveSeed: this.waveSeed,
      settings: this.settings,
      // V5: which room this is (menu bookkeeping; private lobbies show the code).
      roomId: this.id,
      playlist: this.playlist,
      code: this.code,
      lobby: this._lobbyPayload()
    };
  }

  _lobbyPayload() {
    const players = [];
    const humans = [...this.players.values()].sort((a, b) => a.joinOrder - b.joinOrder);
    for (const p of humans) {
      players.push({
        id: p.boatId,
        name: p.connected ? p.name : p.name + BOT_SUFFIX,
        boat: p.boat,
        team: p.team,
        lv: p.lv ?? null,
        est: p.est ?? null,
        bot: !p.connected,
        ready: p.connected,
        host: p.host,
        // Server-measured RTT (ms, rounded); null until the first sample lands or
        // while a bot drives the boat (disconnected humans have no live socket).
        ping: p.connected && p.rttMs !== null ? Math.round(p.rttMs) : null,
        style: p.style   // V6 §2 — clients render everyone's loadout
      });
    }
    for (const b of this.bots) {
      players.push({ id: b.boatId, name: b.name, boat: b.type, team: b.team, bot: true, ready: true, host: false, ping: null });
    }
    return { t: MSG.LOBBY, players, settings: this.settings, phase: simPhase(this.sim) };
  }

  broadcastLobby() {
    this._rttDirty = false;   // every lobby broadcast carries the freshest pings
    this.broadcast(this._lobbyPayload());
  }

  _send(p, msgObj) {
    if (p.ws && p.ws.readyState === p.ws.OPEN) p.ws.send(JSON.stringify(msgObj));
  }
}

// ===============================================================================
// RoomManager — sessions, matchmaking queues, room lifecycle (DESIGN-V5 §3).
//
// Owns every socket. A connection becomes a session on hello; the session lives
// at the menu until it enters a room (queue match, freeplay, private create/join,
// or token reconnect), and SURVIVES leaving one. The 60 Hz index.js loop calls
// tick() (all live sims + queue matchmaking) and broadcastSnapshots().
// ===============================================================================

export class RoomManager {
  // Injectables (tests): accounts (memory-only store), now (fake clock for queue
  // timers), makeSeed (fixed wave seeds). Defaults are the live server behavior.
  constructor({ maxRooms = MAX_ROOMS, accounts = null, now = Date.now, makeSeed = null } = {}) {
    this.maxRooms = maxRooms;
    this.accounts = accounts ?? new AccountStore();
    this.now = now;
    this.makeSeed = makeSeed ?? (() => crypto.randomBytes(4).readUInt32BE(0));

    this.rooms = new Map();       // roomId → Room
    this.roomsByCode = new Map(); // private code → Room
    this.sessions = new Map();    // ws → session
    this.totalConnects = 0;       // V8.1 admin: lifetime sockets this process
    this.peakCcu = 0;             // V8.1 admin: high-water concurrent sessions
    this.bootedAt = Date.now();
    // Queue entries are BLOCKS (V6 §3): { sessions: [session,…], at, mmr, count } —
    // a solo player is a block of 1, a party queues as one indivisible block that
    // always lands on the same team.
    this.queues = new Map();      // playlist → [block] FIFO
    for (const pl of Object.keys(PLAYLISTS)) this.queues.set(pl, []);
    this._nextRoomId = 1;
    // V6 §3 — parties + presence
    this.parties = new Map();        // partyId → { id, code, leader, members: [session] }
    this.partiesByCode = new Map();  // party code → party
    this._nextPartyId = 1;
    this.byAccountKey = new Map();   // account key → session (online index for presence/invites)
  }

  // --- wiring ----------------------------------------------------------------

  handleConnection(ws) {
    this.totalConnects += 1;
    if (this.sessions.size + 1 > this.peakCcu) this.peakCcu = this.sessions.size + 1;
    this.sessions.set(ws, {
      ws,
      hello: false,
      name: 'Captain',
      boat: 'jetski',
      account: null,          // AccountStore record when signed in
      room: null,             // Room while seated
      queued: null,           // playlist name while queued
      party: null,            // party record while in one (V6 §3)
      style: { ...DEFAULT_STYLE }, // V6 §2 loadout (validated indices)
      authTimes: []           // auth attempt timestamps (rate limit window)
    });
    ws.on('message', (data, isBinary) => this._onMessage(ws, data, isBinary));
    ws.on('close', () => this._onClose(ws));
    ws.on('error', () => { try { ws.close(); } catch { /* already dead */ } });
    ws.on('pong', (data) => {
      const s = this.sessions.get(ws);
      if (s && s.room) s.room.handleWsPong(ws, data);
    });
  }

  // One 60 Hz step: every live room's sim, then the matchmaker (bot-fill timers
  // and ranked window expansion are time-based, so they re-check each tick).
  tick() {
    for (const room of this.rooms.values()) room.tick();
    this._matchQueues();
  }

  broadcastSnapshots() {
    for (const room of this.rooms.values()) room.broadcastSnapshots();
  }

  // Stop every timer (rooms + queues die with their maps). index.js shutdown and
  // test teardown both call this; sockets are terminated by the caller.
  shutdown() {
    for (const room of this.rooms.values()) room.destroy();
    this.rooms.clear();
    this.roomsByCode.clear();
    for (const q of this.queues.values()) q.length = 0;
    this.sessions.clear();
  }

  // --- message routing ---------------------------------------------------------

  _onMessage(ws, data, isBinary) {
    if (isBinary || data.length > MAX_MSG_BYTES) return;
    const msg = safeParse(data.toString());
    if (!msg) return;
    const s = this.sessions.get(ws);
    if (!s) return;

    if (s.room) {
      switch (msg.t) {
        case MSG.LEAVE_ROOM: this._onLeaveRoom(ws, s); return;
        case MSG.AUTH: this._onAuth(ws, s, msg); return;   // sign-in works anywhere
        case MSG.GOOGLE: this._onGoogle(ws, s, msg); return;
        case MSG.CLAIM_NAME: this._onClaimName(ws, s, msg); return;
        case MSG.FRIEND_REQUEST: this._onFriendRequest(ws, s, msg); return; // friends work anywhere
        case MSG.FRIEND_ACCEPT: this._onFriendAccept(ws, s, msg); return;
        case MSG.FRIEND_REMOVE: this._onFriendRemove(ws, s, msg); return;
        case MSG.PARTY_LEAVE: this._partyLeave(s); return;
        case MSG.QUEUE:
        case MSG.DEQUEUE:
        case MSG.FREEPLAY:
        case MSG.PRIVATE_CREATE:
        case MSG.PRIVATE_JOIN:
        case MSG.PARTY_CREATE:
        case MSG.PARTY_JOIN:
        case MSG.PARTY_INVITE:
          this._sendErr(ws, msg.t, 'leave the room first');
          return;
        default:
          s.room.handleMessage(ws, msg);   // in-room flow, unchanged shapes
          return;
      }
    }

    switch (msg.t) {
      case MSG.PING: {
        // Menu scope has no sim clock; keep the client's RTT loop alive with st=0.
        const cts = typeof msg.cts === 'number' && Number.isFinite(msg.cts) ? msg.cts : 0;
        this._sendTo(ws, { t: MSG.PONG, cts, st: 0 });
        return;
      }
      case MSG.CONFIG:
        // Menu scope: the garage sends style AND boat picks outside any room
        // (V6 §2). The boat pick is what the queue seats you in (John: yacht in
        // the garage must be the yacht at kickoff).
        if (s.hello && msg.style && typeof msg.style === 'object') {
          s.style = sanitizeStyle(msg.style, s.account?.inventory ?? []);
          if (s.account) { s.account.style = s.style; this.accounts._save(); }
        }
        if (s.hello && validBoatType(msg.boat)) s.boat = msg.boat;
        return;
      case MSG.HELLO: this._onHello(ws, s, msg); return;
      case MSG.AUTH: this._onAuth(ws, s, msg); return;
      case MSG.GOOGLE: this._onGoogle(ws, s, msg); return;
      case MSG.CLAIM_NAME: this._onClaimName(ws, s, msg); return;
      case MSG.BUY: this._onBuy(ws, s, msg); return;
      case MSG.LEADERBOARD: this._onLeaderboard(ws); return;
      case MSG.RENAME: this._onRename(ws, s, msg); return;
      case MSG.QUEUE: if (s.hello) this._onQueue(ws, s, msg); return;
      case MSG.DEQUEUE: this._dequeue(s); return;
      case MSG.FREEPLAY: if (s.hello) this._onFreeplay(ws, s); return;
      case MSG.PRIVATE_CREATE: if (s.hello) this._onPrivateCreate(ws, s); return;
      case MSG.PRIVATE_JOIN: if (s.hello) this._onPrivateJoin(ws, s, msg); return;
      case MSG.FRIEND_REQUEST: if (s.hello) this._onFriendRequest(ws, s, msg); return;
      case MSG.FRIEND_ACCEPT: if (s.hello) this._onFriendAccept(ws, s, msg); return;
      case MSG.FRIEND_REMOVE: if (s.hello) this._onFriendRemove(ws, s, msg); return;
      case MSG.PARTY_CREATE: if (s.hello) this._onPartyCreate(ws, s); return;
      case MSG.PARTY_JOIN: if (s.hello) this._onPartyJoin(ws, s, msg); return;
      case MSG.PARTY_LEAVE: this._partyLeave(s); return;
      case MSG.PARTY_INVITE: if (s.hello) this._onPartyInvite(ws, s, msg); return;
      case MSG.LEAVE_ROOM: return;   // already at the menu
      // INPUT/CONFIG/START without a room: silently dropped (client race after leave)
    }
  }

  _onClose(ws) {
    const s = this.sessions.get(ws);
    this.sessions.delete(ws);
    if (!s) return;
    this._dequeue(s);
    this._partyLeave(s, { silent: true });
    if (s.account && this.byAccountKey.get(this.accounts.keyOf(s.account)) === s) {
      this.byAccountKey.delete(this.accounts.keyOf(s.account));
      this._notifyFriendsOf(s.account);   // friends see them go offline
    }
    if (s.room) s.room.handleClose(ws);   // reconnect grace starts inside the room
  }

  // --- hello / session -----------------------------------------------------------

  _onHello(ws, s, msg) {
    // Account restore rides every hello (client persists the auth token).
    if (typeof msg.auth === 'string') {
      const account = this.accounts.resolveToken(msg.auth);
      if (account) {
        s.account = account;
        this._cameOnline(s);
      }
    }

    // Room reconnect: a token names a seat in exactly one room. Same behavior as
    // the pre-V5 single room (reclaim, incl. zombie-socket takeover) — the manager
    // just finds which room holds it.
    if (typeof msg.token === 'string' && msg.token.length > 0) {
      for (const room of this.rooms.values()) {
        const p = room.resumeToken(ws, msg.token, msg);
        if (p) {
          s.hello = true;
          s.name = p.name;
          s.boat = p.boat;
          s.room = room;
          return;
        }
      }
      // Stale token (room died / seat expired): fall through to a menu session.
    }

    if (s.hello) return;   // duplicate hello on a live session is ignored
    s.hello = true;
    s.name = cleanName(msg.name, s.account ? s.account.name : 'Captain');
    s.boat = validBoatType(msg.boat) ?? 'jetski';
    // Style rides hello; a signed-in account's saved loadout wins over the wire copy.
    const inv0 = s.account?.inventory ?? [];
    s.style = s.account && s.account.style ? sanitizeStyle(s.account.style, inv0) : sanitizeStyle(msg.style, inv0);
    this._sendSession(ws, s);
  }

  _sendSession(ws, s) {
    this._sendTo(ws, {
      t: MSG.SESSION,
      name: s.name,
      guest: !s.account,
      profile: s.account ? this._profileWithLegend(s.account) : null,
      googleClientId: GOOGLE_CLIENT_ID   // null → client hides the Google button
    });
  }

  // --- auth ------------------------------------------------------------------------

  async _onAuth(ws, s, msg) {
    // Rate limit: AUTH_RATE_LIMIT attempts per rolling window per session
    // ("5/min/ip-ish" — sessions are 1:1 with sockets, close enough on a tailnet).
    const now = this.now();
    s.authTimes = s.authTimes.filter((t) => now - t < AUTH_RATE_WINDOW_MS);
    if (s.authTimes.length >= AUTH_RATE_LIMIT) {
      this._sendTo(ws, { t: MSG.AUTH_ERR, reason: 'too many attempts — wait a minute' });
      return;
    }
    s.authTimes.push(now);

    if (msg.register === true && GOOGLE_CLIENT_ID) {
      // Roadmap (V6 §7): registration is Google-only once Sign-In is configured.
      this._sendTo(ws, { t: MSG.AUTH_ERR, reason: 'new accounts sign up with Google now' });
      return;
    }
    const res = msg.register === true
      ? await this.accounts.register(msg.name, msg.pass)
      : await this.accounts.signIn(msg.name, msg.pass);
    if (!this.sessions.has(ws)) return;   // socket died while scrypt ran
    if (!res.ok) {
      this._sendTo(ws, { t: MSG.AUTH_ERR, reason: res.reason });
      return;
    }
    s.account = res.account;
    s.name = res.account.name;
    const token = this.accounts.issueToken(res.account);
    this._sendTo(ws, { t: MSG.AUTH_OK, token, profile: this._profileWithLegend(res.account) });
    this._cameOnline(s);
  }

  // V8: Google Sign-In — the client sends the GIS ID token, we verify signature
  // + audience server-side and find-or-create the account on the Google sub.
  async _onGoogle(ws, s, msg) {
    if (!GOOGLE_CLIENT_ID) {
      this._sendTo(ws, { t: MSG.AUTH_ERR, reason: 'Google Sign-In is not configured on this server' });
      return;
    }
    const now = this.now();
    s.authTimes = s.authTimes.filter((t) => now - t < AUTH_RATE_WINDOW_MS);
    if (s.authTimes.length >= AUTH_RATE_LIMIT) {
      this._sendTo(ws, { t: MSG.AUTH_ERR, reason: 'too many attempts — wait a minute' });
      return;
    }
    s.authTimes.push(now);
    let payload;
    try {
      payload = await verifyGoogleToken(msg.idToken);
    } catch {
      payload = null;
    }
    if (!this.sessions.has(ws)) return; // socket died during verification
    if (!payload || !payload.sub) {
      this._sendTo(ws, { t: MSG.AUTH_ERR, reason: 'Google sign-in failed — try again' });
      return;
    }
    const existing = this.accounts.byGoogleSub(payload.sub);
    if (!existing) {
      // V9: first sign-in claims a USERNAME (3–16, letters/digits/_ — the
      // friends graph runs on names, so they're chosen, not inherited).
      s.pendingGoogleSub = payload.sub;
      const raw = (payload.given_name || payload.name || 'Captain').replace(/[^A-Za-z0-9_]/g, '');
      this._sendTo(ws, { t: MSG.AUTH_NAME, suggest: raw.slice(0, 16) });
      return;
    }
    s.account = existing;
    s.name = existing.name;
    const token = this.accounts.issueToken(existing);
    this._sendTo(ws, { t: MSG.AUTH_OK, token, profile: this._profileWithLegend(existing) });
    this._cameOnline(s);
  }

  // V9: the username claim that completes a first Google sign-in.
  _onClaimName(ws, s, msg) {
    if (!s.pendingGoogleSub) {
      this._sendTo(ws, { t: MSG.AUTH_ERR, reason: 'sign in with Google first' });
      return;
    }
    const name = typeof msg.name === 'string' ? msg.name.trim() : '';
    if (!/^[A-Za-z0-9_]{3,16}$/.test(name)) {
      this._sendTo(ws, { t: MSG.AUTH_ERR, reason: '3–16 characters: letters, numbers, _' });
      return;
    }
    const res = this.accounts.googleSignIn(s.pendingGoogleSub, name, { exact: true });
    if (!res.ok) {
      this._sendTo(ws, { t: MSG.AUTH_ERR, reason: res.reason });
      return;
    }
    s.pendingGoogleSub = null;
    s.account = res.account;
    s.name = res.account.name;
    const token = this.accounts.issueToken(res.account);
    this._sendTo(ws, { t: MSG.AUTH_OK, token, profile: this._profileWithLegend(res.account) });
    this._cameOnline(s);
  }

  // V8 shop: server-authoritative purchase (menu scope, signed-in only).
  _onBuy(ws, s, msg) {
    if (!s.account) {
      this._sendTo(ws, { t: MSG.BUY_ERR, reason: 'sign in to buy items' });
      return;
    }
    const res = this.accounts.buyItem(s.account, typeof msg.item === 'string' ? msg.item : '');
    if (!res.ok) {
      this._sendTo(ws, { t: MSG.BUY_ERR, reason: res.reason });
      return;
    }
    this._sendTo(ws, {
      t: MSG.BUY_OK,
      item: msg.item,
      wallet: res.wallet,
      inventory: res.inventory,
      profile: this._profileWithLegend(s.account)
    });
  }

  // Signed-in session became addressable: index it, hand it its friends list,
  // and let its online friends see the presence flip.
  // V9: slow heartbeat so friends' match clocks don't go stale in open drawers.
  refreshFriendsPresence() {
    for (const s of this.byAccountKey.values()) {
      if (this.sessions.has(s.ws)) this._pushFriends(s);
    }
  }

  _cameOnline(s) {
    this.byAccountKey.set(this.accounts.keyOf(s.account), s);
    this._pushFriends(s);
    this._notifyFriendsOf(s.account);
  }

  // --- queueing ---------------------------------------------------------------------

  _onQueue(ws, s, msg) {
    const playlist = typeof msg.playlist === 'string' ? msg.playlist : '';
    const info = PLAYLISTS[playlist];
    if (!info) return this._sendErr(ws, MSG.QUEUE, 'unknown playlist');
    if (this.rooms.size >= this.maxRooms) return this._sendErr(ws, MSG.QUEUE, 'server full — try again soon');

    // Party queueing (V6 §3): the party queues as ONE block, leader-driven.
    const members = s.party ? s.party.members : [s];
    if (s.party && s.party.leader !== s) return this._sendErr(ws, MSG.QUEUE, 'only the party leader queues');
    if (members.length > info.teamSize) {
      return this._sendErr(ws, MSG.QUEUE, `party of ${members.length} doesn't fit ${info.teamSize}v${info.teamSize}`);
    }
    if (info.ranked && members.some((m) => !m.account)) {
      return this._sendErr(ws, MSG.QUEUE, s.party ? 'ranked needs the whole party signed in' : 'ranked requires sign-in');
    }
    if (members.some((m) => m.room)) return this._sendErr(ws, MSG.QUEUE, 'a party member is still in a room');

    for (const m of members) this._dequeue(m);   // switching playlists re-queues at the back
    const q = this.queues.get(playlist);
    const mmr = info.ranked
      ? members.reduce((sum, m) => sum + this.accounts.getRating(m.account, playlist), 0) / members.length
      : 0;
    q.push({ sessions: [...members], at: this.now(), mmr, count: members.length });
    for (const m of members) {
      m.queued = playlist;
      this._sendTo(m.ws, { t: MSG.QUEUED, playlist, pos: q.length });
    }
    this._presenceChanged(members);
    this._matchQueues();   // a full lobby matches on the spot, no tick wait
  }

  // Removes the whole BLOCK containing s (a party dequeues as a unit — one member
  // bailing or disconnecting pulls the party out; re-queueing is one click).
  _dequeue(s) {
    if (!s.queued) return;
    const q = this.queues.get(s.queued);
    if (q) {
      const i = q.findIndex((b) => b.sessions.includes(s));
      if (i >= 0) {
        for (const m of q[i].sessions) m.queued = null;
        this._presenceChanged(q[i].sessions);
        q.splice(i, 1);
        return;
      }
    }
    s.queued = null;
  }

  // Matchmaker. Casual: FIFO, full lobbies first, then a bot-fill room once the
  // head has waited CASUAL_FILL_MS. Ranked: FIFO head anchors; a candidate joins
  // when head and candidate sit inside EACH OTHER's window (±150 expanding
  // +100/10 s) — never bot-fills, never seats guests (enforced at queue time).
  _matchQueues() {
    const now = this.now();
    for (const [playlist, info] of Object.entries(PLAYLISTS)) {
      const q = this.queues.get(playlist);
      if (q.length === 0) continue;
      const need = info.teamSize * 2;

      if (!info.ranked) {
        // Full lobbies first: FIFO block accumulation with skip-over (a party of 3
        // can't split, so a later solo may fill ahead of it — documented unfairness,
        // bounded by CASUAL_FILL_MS).
        for (;;) {
          if (this.rooms.size >= this.maxRooms) break;
          const pick = this._pickBlocks(q, need, info.teamSize, null);
          if (!pick) break;
          for (const b of pick.blocks) q.splice(q.indexOf(b), 1);
          this._createQueueRoom(playlist, pick.blocks, pick.bins);
        }
        if (q.length > 0 && now - q[0].at >= CASUAL_FILL_MS && this.rooms.size < this.maxRooms) {
          // Partial + bot fill: seat every block that fits under-filled bins, FIFO.
          const bins = [[], []];
          const load = [0, 0];
          const taken = [];
          for (const b of q) {
            const bin = load[0] <= load[1]
              ? (load[0] + b.count <= info.teamSize ? 0 : load[1] + b.count <= info.teamSize ? 1 : -1)
              : (load[1] + b.count <= info.teamSize ? 1 : load[0] + b.count <= info.teamSize ? 0 : -1);
            if (bin < 0) continue;
            bins[bin].push(b);
            load[bin] += b.count;
            taken.push(b);
          }
          for (const b of taken) q.splice(q.indexOf(b), 1);
          if (taken.length > 0) this._createQueueRoom(playlist, taken, bins);
        }
      } else {
        // Re-anchor on the (new) head after each match until no match forms.
        for (;;) {
          if (this.rooms.size >= this.maxRooms) break;
          const head = q[0];
          if (!head) break;
          const headWin = this._rankedWindow(now, head);
          const inWindow = (b) => {
            const win = Math.min(headWin, this._rankedWindow(now, b));
            return Math.abs(b.mmr - head.mmr) <= win;
          };
          const pick = this._pickBlocks(q, need, info.teamSize, inWindow, head);
          if (!pick) break;
          for (const b of pick.blocks) q.splice(q.indexOf(b), 1);
          this._createQueueRoom(playlist, pick.blocks, pick.bins);
        }
      }
    }
  }

  // Accumulate FIFO blocks to EXACTLY `need` seats such that they two-bin into
  // teams of teamSize (parties indivisible). Returns { blocks, bins } | null.
  // mustInclude (ranked head) anchors the pick; filter gates candidates.
  _pickBlocks(q, need, teamSize, filter, mustInclude = null) {
    const chosen = [];
    let total = 0;
    for (const b of q) {
      if (filter && b !== mustInclude && !filter(b)) continue;
      if (total + b.count > need) continue;   // skip-over: smaller later blocks may fit
      chosen.push(b);
      total += b.count;
      if (total === need) {
        const bins = this._binBlocks(chosen, teamSize);
        if (bins) {
          if (mustInclude && !chosen.includes(mustInclude)) return null; // head must ride
          return { blocks: chosen, bins };
        }
        chosen.pop();   // unpackable combination (e.g. 2+2+2 into 3+3) — try others
        total -= b.count;
      }
    }
    return null;
  }

  // Best-fit-decreasing into two bins of exactly teamSize. Block sizes are 1..3
  // and bins ≤ 3 wide, where BFD is exact. → [[blocks…], [blocks…]] | null
  _binBlocks(blocks, teamSize) {
    const sorted = [...blocks].sort((a, b) => b.count - a.count);
    const bins = [[], []];
    const load = [0, 0];
    for (const b of sorted) {
      const fit0 = load[0] + b.count <= teamSize;
      const fit1 = load[1] + b.count <= teamSize;
      if (!fit0 && !fit1) return null;
      // Best fit: the bin with LESS remaining room that still fits.
      const bin = fit0 && fit1 ? (load[0] >= load[1] ? 0 : 1) : fit0 ? 0 : 1;
      bins[bin].push(b);
      load[bin] += b.count;
    }
    return load[0] === teamSize && load[1] === teamSize ? bins : null;
  }

  _rankedWindow(now, entry) {
    const steps = Math.floor(Math.max(0, now - entry.at) / RANKED_WINDOW_STEP_MS);
    return RANKED_WINDOW_BASE + RANKED_WINDOW_STEP * steps;
  }

  // Build a room from queue BLOCKS pre-split into team bins (V6 §3: parties stay
  // whole). bins[0] → blue, bins[1] → orange (ranked: bins are MMR-balanced only
  // as well as indivisible parties allow — documented). matchFound to everyone,
  // bot-fill leftover casual seats, then start — the match countdown IS the
  // matchFound countdown the clients display.
  _createQueueRoom(playlist, blocks, bins) {
    const info = PLAYLISTS[playlist];
    const room = this._createRoom({ playlist, teamSize: info.teamSize });

    const seats = [];
    for (let t = 0; t < 2; t++) {
      const team = t === 0 ? 'blue' : 'orange';
      for (const b of bins[t]) for (const m of b.sessions) seats.push({ s: m, team });
    }

    for (const { s } of seats) {
      s.queued = null;
      this._sendTo(s.ws, {
        t: MSG.MATCH_FOUND, roomId: room.id, playlist, countdown: MATCH.countdownSeconds
      });
    }
    for (const { s, team } of seats) {
      const p = room.addPlayer(s.ws, { name: s.name, boat: s.boat, team, style: s.style, inventory: s.account?.inventory ?? [] });
      if (!p) continue;   // can't happen (seats == capacity) — but never crash the loop
      p.accountKey = s.account ? this.accounts.keyOf(s.account) : null;
      if (s.account) { // V9.1: banner-tag data rides the roster
        p.lv = levelFromXp(s.account.stats?.xp ?? 0).level;
        p.est = s.account.createdAt ? new Date(s.account.createdAt).getFullYear() : null;
      }
      s.room = room;
    }
    this._presenceChanged(seats.map((x) => x.s));

    if (!info.ranked) {
      // Fill the seats the queue couldn't: medium bots (constructor default skill).
      room.settings.botsBlue = Math.max(0, info.teamSize - room._humanCount('blue'));
      room.settings.botsOrange = Math.max(0, info.teamSize - room._humanCount('orange'));
      room._syncBots();
    } else {
      // Elo roster is frozen at kickoff: leavers still get rated (leaving ranked
      // eats the loss), and a host rematch in this room re-rates the same roster.
      room.rankedTeams = { blue: [], orange: [] };
      for (const p of room.players.values()) {
        if (p.accountKey) room.rankedTeams[p.team].push(p.accountKey);
      }
    }

    room.startMatch();
    return room;
  }

  // --- freeplay / private rooms ------------------------------------------------------

  _onFreeplay(ws, s) {
    if (this.rooms.size >= this.maxRooms) return this._sendErr(ws, MSG.FREEPLAY, 'server full — try again soon');
    this._dequeue(s);
    const room = this._createRoom({ playlist: 'freeplay' });
    const p = room.addPlayer(ws, { name: s.name, boat: s.boat, style: s.style, inventory: s.account?.inventory ?? [] });
    p.accountKey = s.account ? this.accounts.keyOf(s.account) : null;
      if (s.account) { // V9.1: banner-tag data rides the roster
        p.lv = levelFromXp(s.account.stats?.xp ?? 0).level;
        p.est = s.account.createdAt ? new Date(s.account.createdAt).getFullYear() : null;
      }
    s.room = room;   // V7.3: instant solo practice — no lobby UI, no bots (private has those)
  }

  _onPrivateCreate(ws, s) {
    if (this.rooms.size >= this.maxRooms) return this._sendErr(ws, MSG.PRIVATE_CREATE, 'server full — try again soon');
    this._dequeue(s);
    const code = this._genCode();
    const room = this._createRoom({ playlist: 'private', code });
    this._sendTo(ws, { t: MSG.ROOM_CODE, code });   // before welcome: menu shows the code
    const p = room.addPlayer(ws, { name: s.name, boat: s.boat, style: s.style, inventory: s.account?.inventory ?? [] });
    p.accountKey = s.account ? this.accounts.keyOf(s.account) : null;
      if (s.account) { // V9.1: banner-tag data rides the roster
        p.lv = levelFromXp(s.account.stats?.xp ?? 0).level;
        p.est = s.account.createdAt ? new Date(s.account.createdAt).getFullYear() : null;
      }
    s.room = room;
  }

  _onPrivateJoin(ws, s, msg) {
    const code = typeof msg.code === 'string' ? msg.code.trim().toUpperCase() : '';
    const room = this.roomsByCode.get(code);
    if (!room) return this._sendErr(ws, MSG.PRIVATE_JOIN, 'no room with that code');
    this._dequeue(s);
    const p = room.addPlayer(ws, { name: s.name, boat: s.boat, style: s.style, inventory: s.account?.inventory ?? [] });
    if (!p) return this._sendErr(ws, MSG.PRIVATE_JOIN, 'room is full');
    p.accountKey = s.account ? this.accounts.keyOf(s.account) : null;
      if (s.account) { // V9.1: banner-tag data rides the roster
        p.lv = levelFromXp(s.account.stats?.xp ?? 0).level;
        p.est = s.account.createdAt ? new Date(s.account.createdAt).getFullYear() : null;
      }
    s.room = room;   // existing lobby flow takes over inside the room
  }

  _onLeaveRoom(ws, s) {
    const room = s.room;
    s.room = null;
    if (room) room.removePlayer(ws);   // may destroy the room via onEmpty
    this._sendSession(ws, s);          // menu ack — session persists
    if (s.party) this._pushPartyState(s.party);   // back at the menu: fleet re-forms
    this._presenceChanged([s]);
  }

  _genCode() {
    for (;;) {
      let code = '';
      for (let i = 0; i < ROOM_CODE_LEN; i++) {
        code += ROOM_CODE_ALPHABET[crypto.randomInt(ROOM_CODE_ALPHABET.length)];
      }
      if (!this.roomsByCode.has(code)) return code;
    }
  }

  // --- room lifecycle -----------------------------------------------------------------

  _createRoom({ playlist, teamSize = 2, code = null }) {
    const id = `r${this._nextRoomId++}`;
    const room = new Room({ id, playlist, code, teamSize, waveSeed: this.makeSeed() >>> 0 });
    room.onEmpty = () => this._destroyRoom(room);
    room.onMatchEnd = (e) => this._onMatchEnd(room, e);
    this.rooms.set(id, room);
    if (code) this.roomsByCode.set(code, room);
    return room;
  }

  _destroyRoom(room) {
    room.destroy();
    this.rooms.delete(room.id);
    if (room.code) this.roomsByCode.delete(room.code);
  }

  // --- V9.2 leaderboard (combined-Elo top 100, 30 s cache) -----------------------------

  _leaderboardRows() {
    const now = this.now();
    if (this._lbCache && now - this._lbCacheAt < 30000) return this._lbCache;
    const rows = [];
    for (const rec of this.accounts.accounts.values()) {
      // placements gate the board: no ranked playlist played out = not listed
      const placed = ['ranked-1', 'ranked-2', 'ranked-3'].some((pl) => {
        const st = rec.playlists?.[pl];
        return st && (st.wins ?? 0) + (st.losses ?? 0) >= PLACEMENT_GAMES;
      });
      if (!placed) continue;
      rows.push({
        name: rec.name,
        combined: combinedMmr(rec.playlists),
        lv: levelFromXp(rec.stats?.xp ?? 0).level,
        est: rec.createdAt ? new Date(rec.createdAt).getFullYear() : null,
        style: rec.style ?? null,
        playlists: {
          'ranked-1': rec.playlists?.['ranked-1'] ?? null,
          'ranked-2': rec.playlists?.['ranked-2'] ?? null,
          'ranked-3': rec.playlists?.['ranked-3'] ?? null
        }
      });
    }
    rows.sort((a, b) => b.combined - a.combined);
    this._lbCache = rows.slice(0, LEGEND_CUT);
    this._lbCacheAt = now;
    return this._lbCache;
  }

  // Combined-ladder position (1-based) or null when outside the top 100.
  legendRankOf(account) {
    const rows = this._leaderboardRows();
    const i = rows.findIndex((r) => r.name === account.name);
    return i >= 0 ? i + 1 : null;
  }

  // profile + the legend position stapled on (client renders Legend from it).
  _profileWithLegend(account) {
    const p = this.accounts.profileOf(account);
    p.legendRank = this.legendRankOf(account);
    return p;
  }

  // V9.7: account rename — weekly cooldown + global uniqueness in accounts.js.
  _onRename(ws, s, msg) {
    if (!s.account) return this._sendTo(ws, { t: 'renameErr', reason: 'sign in to change your name' });
    const res = this.accounts.rename(s.account, msg && msg.name);
    if (!res.ok) return this._sendTo(ws, { t: 'renameErr', reason: res.reason });
    s.name = res.account.name;
    this._lbCache = null; // leaderboard rows carry names
    this._sendTo(ws, { t: 'renameOk', profile: this._profileWithLegend(res.account) });
  }

  _onLeaderboard(ws) {
    this._sendTo(ws, { t: MSG.LEADERBOARD_DATA, rows: this._leaderboardRows() });
  }

  // --- V8.1 admin dashboard ------------------------------------------------------------

  adminStats() {
    const queues = {};
    for (const [pl, q] of this.queues) queues[pl] = q.reduce((n, block) => n + (block.members?.length ?? 1), 0);
    const rooms = [];
    for (const room of this.rooms.values()) {
      let humans = 0;
      for (const p of room.players.values()) if (p.connected) humans += 1;
      rooms.push({
        id: room.id,
        playlist: room.playlist,
        code: room.code ?? null,
        phase: simPhase(room.sim),
        humans,
        bots: room.bots ? room.bots.length : 0
      });
    }
    const ips = new Map();
    for (const [ws, sess] of this.sessions) {
      const ip = ws.rwIp ?? 'unknown';
      ips.set(ip, (ips.get(ip) ?? 0) + (sess ? 1 : 1));
    }
    // account aggregates from the in-memory map (the read source of truth)
    let accounts = 0, matches = 0, goals = 0, demos = 0, wins = 0, doubloons = 0;
    const captains = [];
    for (const rec of this.accounts.accounts.values()) {
      accounts += 1;
      const st = rec.stats ?? {};
      matches += st.matches ?? 0;
      goals += st.goals ?? 0;
      demos += st.demos ?? 0;
      wins += st.wins ?? 0;
      doubloons += rec.wallet ?? 0;
      captains.push({
        name: rec.name,
        matches: st.matches ?? 0,
        wins: st.wins ?? 0,
        goals: st.goals ?? 0,
        demos: st.demos ?? 0,
        google: !!rec.googleSub
      });
    }
    captains.sort((a, b) => (b.wins - a.wins) || (b.goals - a.goals));
    return {
      uptimeSec: Math.floor((Date.now() - this.bootedAt) / 1000),
      ccu: this.sessions.size,
      peakCcu: this.peakCcu,
      totalConnects: this.totalConnects,
      queues,
      rooms,
      ips: [...ips.entries()].map(([ip, n]) => ({ ip, sessions: n })),
      totals: { accounts, matches, wins, goals, demos, doubloons },
      topCaptains: captains.slice(0, 10)
    };
  }

  // --- ranked results --------------------------------------------------------------------

  _onMatchEnd(room, e) {
    // V8 lifetime stats + doubloons — every signed-in human finisher, both
    // playlists (John: stats save when you're on an account). Bots/guests skip.
    const winnerV8 = e.winner === 'blue' || e.winner === 'orange' ? e.winner : null;
    for (const p of room.players.values()) {
      if (!p.accountKey) continue;
      const account = this.accounts.byKey(p.accountKey);
      if (!account) continue;
      const goals = room.tallyGoals.get(p.id) ?? 0;
      const demos = room.tallyDemos.get(p.id) ?? 0;
      const won = winnerV8 === null ? null : p.team === winnerV8;
      this.accounts.creditMatch(account, {
        matches: 1,
        wins: won === true ? 1 : 0,
        losses: won === false ? 1 : 0,
        goals,
        demos,
        xp: xpForMatch({ won: won === true, goals, demos }), // V9 levels (RL curve in shared/levels.js)
        // V9 (John): doubloon EARNING is paused until the economy is final —
        // stats and XP still flow; the shop stays visible but nothing accrues.
        doubloons: 0
      });
      if (p.connected && p.ws) {
        this._sendTo(p.ws, {
          t: MSG.PROFILE,
          playlist: room.playlist,
          profile: this._profileWithLegend(account)
        });
      }
    }
    room.tallyGoals.clear();
    room.tallyDemos.clear();

    const teams = room.rankedTeams;
    if (!teams || !PLAYLISTS[room.playlist]?.ranked) return;
    const winner = e.winner === 'blue' || e.winner === 'orange' ? e.winner : null;
    const res = this.accounts.applyRankedResult({
      playlist: room.playlist,
      blueKeys: teams.blue,
      orangeKeys: teams.orange,
      winner
    });
    if (!res) return;
    // Profile pushes (mmr delta) to everyone still on a live socket in the room.
    for (const p of room.players.values()) {
      if (!p.accountKey || !p.connected || !p.ws) continue;
      const onBlue = teams.blue.includes(p.accountKey);
      if (!onBlue && !teams.orange.includes(p.accountKey)) continue;
      const account = this.accounts.byKey(p.accountKey);
      if (!account) continue;
      this._sendTo(p.ws, {
        t: MSG.PROFILE,
        playlist: room.playlist,
        profile: this._profileWithLegend(account),
        mmrDelta: onBlue ? res.blueDelta : res.orangeDelta
      });
    }
  }

  // --- friends (V6 §3) --------------------------------------------------------------------

  _onFriendRequest(ws, s, msg) {
    if (!s.account) return this._sendErr(ws, MSG.FRIEND_REQUEST, 'sign in to add friends');
    const res = this.accounts.requestFriend(s.account, msg.name);
    if (!res.ok) return this._sendErr(ws, MSG.FRIEND_REQUEST, res.reason);
    this._pushFriends(s);
    const other = this.byAccountKey.get(res.targetKey);
    if (other) this._pushFriends(other);
  }

  _onFriendAccept(ws, s, msg) {
    if (!s.account) return this._sendErr(ws, MSG.FRIEND_ACCEPT, 'sign in first');
    const res = this.accounts.acceptFriend(s.account, msg.name);
    if (!res.ok) return this._sendErr(ws, MSG.FRIEND_ACCEPT, res.reason);
    this._pushFriends(s);
    const other = this.byAccountKey.get(res.targetKey);
    if (other) this._pushFriends(other);
  }

  _onFriendRemove(ws, s, msg) {
    if (!s.account) return this._sendErr(ws, MSG.FRIEND_REMOVE, 'sign in first');
    const res = this.accounts.removeFriend(s.account, msg.name);
    this._pushFriends(s);
    const other = this.byAccountKey.get(res.targetKey);
    if (other) this._pushFriends(other);
  }

  _presenceOf(s) {
    return s.room ? 'match' : s.queued ? 'queue' : 'menu';
  }

  // FRIENDS push to one signed-in session: list + presence + pending requests.
  _pushFriends(s) {
    if (!s.account || !this.sessions.has(s.ws)) return;
    const friends = this.accounts.friendsOf(s.account).map((k) => {
      const acc = this.accounts.byKey(k);
      const online = this.byAccountKey.get(k);
      const row = { name: acc ? acc.name : k, presence: online ? this._presenceOf(online) : 'offline' };
      // V9 (John): in-game friends show WHAT they're in — 1v1/2v2/3v3 with the
      // clock, or "in training" for freeplay (no clock there).
      if (online && online.room) {
        const room = online.room;
        if (room.playlist === 'freeplay') {
          row.game = { training: true };
        } else {
          const ts = room.settings?.teamSize ?? 2;
          row.game = {
            type: `${ts}v${ts}`,
            clock: room.sim?.match ? room.sim.match.clockDisplay : null,
            phase: room.sim ? simPhase(room.sim) : null
          };
        }
      }
      return row;
    });
    const pending = this.accounts.pendingOf(s.account)
      .map((k) => this.accounts.byKey(k)?.name)
      .filter(Boolean);
    this._sendTo(s.ws, { t: MSG.FRIENDS, friends, pending });
  }

  // Presence of `account` changed: refresh every ONLINE friend's list.
  _notifyFriendsOf(account) {
    for (const k of this.accounts.friendsOf(account)) {
      const other = this.byAccountKey.get(k);
      if (other) this._pushFriends(other);
    }
  }

  // Sessions whose presence flipped (queue/room transitions): tell their friends.
  _presenceChanged(sessions) {
    for (const m of sessions) {
      if (m.account) this._notifyFriendsOf(m.account);
    }
  }

  // --- parties (V6 §3) ---------------------------------------------------------------------

  _onPartyCreate(ws, s) {
    if (s.party) return this._sendErr(ws, MSG.PARTY_CREATE, 'already in a party');
    const party = this._makeParty(s);
    this._pushPartyState(party);
  }

  _makeParty(leader) {
    let code;
    do {
      code = '';
      for (let i = 0; i < ROOM_CODE_LEN; i++) {
        code += ROOM_CODE_ALPHABET[crypto.randomInt(ROOM_CODE_ALPHABET.length)];
      }
    } while (this.partiesByCode.has(code));
    const party = { id: `p${this._nextPartyId++}`, code, leader, members: [leader] };
    this.parties.set(party.id, party);
    this.partiesByCode.set(code, party);
    leader.party = party;
    return party;
  }

  _onPartyJoin(ws, s, msg) {
    const code = typeof msg.code === 'string' ? msg.code.trim().toUpperCase() : '';
    const party = this.partiesByCode.get(code);
    if (!party) return this._sendErr(ws, MSG.PARTY_JOIN, 'no party with that code');
    if (party.members.includes(s)) return this._pushPartyState(party);
    if (party.members.length >= PARTY_MAX) return this._sendErr(ws, MSG.PARTY_JOIN, 'party is full');
    this._partyLeave(s, { silent: true });   // leaving any previous party implicitly
    this._dequeue(s);                        // can't ride two queues
    party.members.push(s);
    s.party = party;
    this._pushPartyState(party);
  }

  // Leader invites an ONLINE FRIEND by name; invite carries the code. No party
  // yet → creates one (RL behavior: inviting implicitly forms the party).
  _onPartyInvite(ws, s, msg) {
    if (!s.account) return this._sendErr(ws, MSG.PARTY_INVITE, 'sign in to invite friends');
    if (s.party && s.party.leader !== s) return this._sendErr(ws, MSG.PARTY_INVITE, 'only the leader invites');
    const name = typeof msg.name === 'string' ? msg.name : '';
    const targetKey = name.trim().toLowerCase();
    if (!this.accounts.friendsOf(s.account).includes(targetKey)) {
      return this._sendErr(ws, MSG.PARTY_INVITE, 'invite friends by name — add them first');
    }
    const target = this.byAccountKey.get(targetKey);
    if (!target) return this._sendErr(ws, MSG.PARTY_INVITE, 'they are offline');
    if ((s.party?.members.length ?? 1) >= PARTY_MAX) return this._sendErr(ws, MSG.PARTY_INVITE, 'party is full');
    const party = s.party ?? this._makeParty(s);
    if (!s.party) this._pushPartyState(party);
    this._sendTo(target.ws, { t: MSG.PARTY_INVITE, from: s.name, code: party.code });
  }

  // Removes s from its party (if any). Leader passes down; empty parties dissolve.
  // A queued party dequeues when anyone leaves. silent: no {gone} push (socket died).
  _partyLeave(s, { silent = false } = {}) {
    const party = s.party;
    if (!party) return;
    this._dequeue(s);   // pulls the whole party block if queued
    party.members = party.members.filter((m) => m !== s);
    s.party = null;
    if (!silent) this._sendTo(s.ws, { t: MSG.PARTY_STATE, gone: true });
    if (party.members.length === 0) {
      this.parties.delete(party.id);
      this.partiesByCode.delete(party.code);
      return;
    }
    if (party.leader === s) party.leader = party.members[0];
    this._pushPartyState(party);
  }

  _pushPartyState(party) {
    const state = {
      t: MSG.PARTY_STATE,
      id: party.id,
      code: party.code,
      leader: party.leader.name,
      members: party.members.map((m) => ({ name: m.name, authed: !!m.account, boat: m.boat }))
    };
    for (const m of party.members) this._sendTo(m.ws, state);
  }

  // --- outbound ----------------------------------------------------------------------------

  _sendErr(ws, forType, reason) {
    this._sendTo(ws, { t: MSG.ERROR, for: forType, reason });
  }

  _sendTo(ws, msgObj) {
    if (ws && ws.readyState === ws.OPEN) ws.send(JSON.stringify(msgObj));
  }
}
