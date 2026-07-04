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
import { AI, BALL_MODES, BOATS, DEFAULT_BALL_MODE, MATCH, NET, TICK_RATE, WAVES } from '../../shared/constants.js';
import { MSG, PLAYLISTS, r3, safeParse, unpackInput } from '../../shared/protocol.js';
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
        this.broadcast(typeof e.t === 'string' ? e : { t: MSG.EVENT, ...e });
        // Match over: after the end screen has had its moment, return the room to
        // the lobby (fresh sim in warmup) so the host can start a rematch — the
        // lobby overlay is the only START sender, and it only shows in 'lobby'.
        if (e.kind === 'matchEnd') {
          if (this.onMatchEnd) this.onMatchEnd(e);
          this._scheduleLobbyReturn();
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
  addPlayer(ws, { name, boat, team = null } = {}) {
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

  // --- lobby config ---------------------------------------------------------------

  _onConfig(p, msg) {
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
    } else if (phase === 'over') {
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

  _scheduleLobbyReturn() {
    this._clearLobbyReturn();
    this._lobbyReturnTimer = setTimeout(() => {
      this._lobbyReturnTimer = null;
      if (simPhase(this.sim) !== 'over') return; // a rematch already started
      this._rebuildSim();
      this.broadcastLobby();
    }, LOBBY_RETURN_MS);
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
        bot: !p.connected,
        ready: p.connected,
        host: p.host,
        // Server-measured RTT (ms, rounded); null until the first sample lands or
        // while a bot drives the boat (disconnected humans have no live socket).
        ping: p.connected && p.rttMs !== null ? Math.round(p.rttMs) : null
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
    this.queues = new Map();      // playlist → [{ session, at, mmr }] FIFO
    for (const pl of Object.keys(PLAYLISTS)) this.queues.set(pl, []);
    this._nextRoomId = 1;
  }

  // --- wiring ----------------------------------------------------------------

  handleConnection(ws) {
    this.sessions.set(ws, {
      ws,
      hello: false,
      name: 'Captain',
      boat: 'jetski',
      account: null,          // AccountStore record when signed in
      room: null,             // Room while seated
      queued: null,           // playlist name while queued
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
        case MSG.QUEUE:
        case MSG.DEQUEUE:
        case MSG.FREEPLAY:
        case MSG.PRIVATE_CREATE:
        case MSG.PRIVATE_JOIN:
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
      case MSG.HELLO: this._onHello(ws, s, msg); return;
      case MSG.AUTH: this._onAuth(ws, s, msg); return;
      case MSG.QUEUE: if (s.hello) this._onQueue(ws, s, msg); return;
      case MSG.DEQUEUE: this._dequeue(s); return;
      case MSG.FREEPLAY: if (s.hello) this._onFreeplay(ws, s); return;
      case MSG.PRIVATE_CREATE: if (s.hello) this._onPrivateCreate(ws, s); return;
      case MSG.PRIVATE_JOIN: if (s.hello) this._onPrivateJoin(ws, s, msg); return;
      case MSG.LEAVE_ROOM: return;   // already at the menu
      // INPUT/CONFIG/START without a room: silently dropped (client race after leave)
    }
  }

  _onClose(ws) {
    const s = this.sessions.get(ws);
    this.sessions.delete(ws);
    if (!s) return;
    this._dequeue(s);
    if (s.room) s.room.handleClose(ws);   // reconnect grace starts inside the room
  }

  // --- hello / session -----------------------------------------------------------

  _onHello(ws, s, msg) {
    // Account restore rides every hello (client persists the auth token).
    if (typeof msg.auth === 'string') {
      const account = this.accounts.resolveToken(msg.auth);
      if (account) s.account = account;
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
    this._sendSession(ws, s);
  }

  _sendSession(ws, s) {
    this._sendTo(ws, {
      t: MSG.SESSION,
      name: s.name,
      guest: !s.account,
      profile: s.account ? this.accounts.profileOf(s.account) : null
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
    this._sendTo(ws, { t: MSG.AUTH_OK, token, profile: this.accounts.profileOf(res.account) });
  }

  // --- queueing ---------------------------------------------------------------------

  _onQueue(ws, s, msg) {
    const playlist = typeof msg.playlist === 'string' ? msg.playlist : '';
    const info = PLAYLISTS[playlist];
    if (!info) return this._sendErr(ws, MSG.QUEUE, 'unknown playlist');
    if (info.ranked && !s.account) return this._sendErr(ws, MSG.QUEUE, 'ranked requires sign-in');
    if (this.rooms.size >= this.maxRooms) return this._sendErr(ws, MSG.QUEUE, 'server full — try again soon');

    this._dequeue(s);   // switching playlists re-queues at the back
    const q = this.queues.get(playlist);
    q.push({
      session: s,
      at: this.now(),
      mmr: info.ranked ? this.accounts.getRating(s.account, playlist) : 0
    });
    s.queued = playlist;
    this._sendTo(ws, { t: MSG.QUEUED, playlist, pos: q.length });
    this._matchQueues();   // a full lobby matches on the spot, no tick wait
  }

  _dequeue(s) {
    if (!s.queued) return;
    const q = this.queues.get(s.queued);
    if (q) {
      const i = q.findIndex((e) => e.session === s);
      if (i >= 0) q.splice(i, 1);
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
        while (q.length >= need && this.rooms.size < this.maxRooms) {
          this._createQueueRoom(playlist, q.splice(0, need));
        }
        if (q.length > 0 && now - q[0].at >= CASUAL_FILL_MS && this.rooms.size < this.maxRooms) {
          this._createQueueRoom(playlist, q.splice(0, need));   // partial + bot fill
        }
      } else {
        // Re-anchor on the (new) head after each match until no match forms.
        for (;;) {
          if (q.length < need || this.rooms.size >= this.maxRooms) break;
          const head = q[0];
          const headWin = this._rankedWindow(now, head);
          const picked = [head];
          for (let i = 1; i < q.length && picked.length < need; i++) {
            const e = q[i];
            const win = Math.min(headWin, this._rankedWindow(now, e));
            if (Math.abs(e.mmr - head.mmr) <= win) picked.push(e);
          }
          if (picked.length < need) break;
          for (const e of picked) q.splice(q.indexOf(e), 1);
          this._createQueueRoom(playlist, picked);
        }
      }
    }
  }

  _rankedWindow(now, entry) {
    const steps = Math.floor(Math.max(0, now - entry.at) / RANKED_WINDOW_STEP_MS);
    return RANKED_WINDOW_BASE + RANKED_WINDOW_STEP * steps;
  }

  // Build a room from queue entries: matchFound to everyone, seat them (ranked:
  // snake order by MMR so team averages balance; casual: alternating FIFO),
  // bot-fill leftover casual seats, then start — the match countdown IS the
  // matchFound countdown the clients display.
  _createQueueRoom(playlist, entries) {
    const info = PLAYLISTS[playlist];
    const room = this._createRoom({ playlist, teamSize: info.teamSize });

    let seats;
    if (info.ranked) {
      const sorted = [...entries].sort((a, b) => b.mmr - a.mmr);
      // Snake: B O | O B | B O … keeps the team-average MMRs close.
      seats = sorted.map((e, i) => ({ e, team: (i % 4 === 0 || i % 4 === 3) ? 'blue' : 'orange' }));
    } else {
      seats = entries.map((e, i) => ({ e, team: i % 2 === 0 ? 'blue' : 'orange' }));
    }

    for (const { e } of seats) {
      e.session.queued = null;
      this._sendTo(e.session.ws, {
        t: MSG.MATCH_FOUND, roomId: room.id, playlist, countdown: MATCH.countdownSeconds
      });
    }
    for (const { e, team } of seats) {
      const s = e.session;
      const p = room.addPlayer(s.ws, { name: s.name, boat: s.boat, team });
      if (!p) continue;   // can't happen (seats == capacity) — but never crash the loop
      p.accountKey = s.account ? this.accounts.keyOf(s.account) : null;
      s.room = room;
    }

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
    const p = room.addPlayer(ws, { name: s.name, boat: s.boat });
    p.accountKey = s.account ? this.accounts.keyOf(s.account) : null;
    s.room = room;   // solo host; bots addable via the existing lobby config
  }

  _onPrivateCreate(ws, s) {
    if (this.rooms.size >= this.maxRooms) return this._sendErr(ws, MSG.PRIVATE_CREATE, 'server full — try again soon');
    this._dequeue(s);
    const code = this._genCode();
    const room = this._createRoom({ playlist: 'private', code });
    this._sendTo(ws, { t: MSG.ROOM_CODE, code });   // before welcome: menu shows the code
    const p = room.addPlayer(ws, { name: s.name, boat: s.boat });
    p.accountKey = s.account ? this.accounts.keyOf(s.account) : null;
    s.room = room;
  }

  _onPrivateJoin(ws, s, msg) {
    const code = typeof msg.code === 'string' ? msg.code.trim().toUpperCase() : '';
    const room = this.roomsByCode.get(code);
    if (!room) return this._sendErr(ws, MSG.PRIVATE_JOIN, 'no room with that code');
    this._dequeue(s);
    const p = room.addPlayer(ws, { name: s.name, boat: s.boat });
    if (!p) return this._sendErr(ws, MSG.PRIVATE_JOIN, 'room is full');
    p.accountKey = s.account ? this.accounts.keyOf(s.account) : null;
    s.room = room;   // existing lobby flow takes over inside the room
  }

  _onLeaveRoom(ws, s) {
    const room = s.room;
    s.room = null;
    if (room) room.removePlayer(ws);   // may destroy the room via onEmpty
    this._sendSession(ws, s);          // menu ack — session persists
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

  // --- ranked results --------------------------------------------------------------------

  _onMatchEnd(room, e) {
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
        profile: this.accounts.profileOf(account),
        mmrDelta: onBlue ? res.blueDelta : res.orangeDelta
      });
    }
  }

  // --- outbound ----------------------------------------------------------------------------

  _sendErr(ws, forType, reason) {
    this._sendTo(ws, { t: MSG.ERROR, for: forType, reason });
  }

  _sendTo(ws, msgObj) {
    if (ws && ws.readyState === ws.OPEN) ws.send(JSON.stringify(msgObj));
  }
}
