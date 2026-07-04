// server/net/rooms.js — the single Room for this server (friends over Tailscale).
//
// Owns the Simulation, all player sessions (keyed by ws), the lobby settings, and
// the reconnect machinery. This file is the trust boundary: every client-supplied
// value is validated/clamped here (protocol.js unpackInput does the float work),
// and input messages are rate-limited per client before they reach the sim.

import crypto from 'node:crypto';
import { AI, BALL_MODES, BOATS, DEFAULT_BALL_MODE, MATCH, NET, TICK_RATE, WAVES } from '../../shared/constants.js';
import { MSG, r3, safeParse, unpackInput } from '../../shared/protocol.js';
import { Simulation } from '../game/simulation.js';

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
  constructor({ waveSeed = WAVES.defaultSeed } = {}) {
    this.waveSeed = waveSeed >>> 0;
    this.settings = {
      teamSize: 2,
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

    this.sim = this._buildSim();
  }

  // --- wiring ----------------------------------------------------------------

  handleConnection(ws) {
    ws.on('message', (data, isBinary) => this._onMessage(ws, data, isBinary));
    ws.on('close', () => this._onClose(ws));
    ws.on('error', () => { try { ws.close(); } catch { /* already dead */ } });
    ws.on('pong', (data) => this._onWsPong(ws, data));
  }

  // One 60 Hz step; called by the index.js loop. Drains sim events and broadcasts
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
        if (e.kind === 'matchEnd') this._scheduleLobbyReturn();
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

  _onMessage(ws, data, isBinary) {
    if (isBinary || data.length > MAX_MSG_BYTES) return;
    const msg = safeParse(data.toString());
    if (!msg) return;

    // Ping is transport-ish: answer even before hello so RTT works during the lobby load.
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
    if (!p) {
      if (msg.t === MSG.HELLO) this._onHello(ws, msg);
      return; // everything else requires a session
    }
    switch (msg.t) {
      case MSG.INPUT: this._onInput(p, msg); break;
      case MSG.CONFIG: this._onConfig(p, msg); break;
      case MSG.START: this._onStart(p); break;
      // duplicate hello on a live session is ignored
    }
  }

  // --- hello / join / reconnect -------------------------------------------------

  _onHello(ws, msg) {
    const token = typeof msg.token === 'string' ? msg.token : null;
    const pending = token ? this.byToken.get(token) : null;
    if (pending) {
      if (pending.connected) {
        // Takeover: the client reconnected before the server noticed the old
        // socket die (half-open TCP survives until the heartbeat reaps it). The
        // token proves identity — drop the zombie socket and hand over the seat,
        // instead of seating a duplicate or bouncing them with 'room full'.
        const oldWs = pending.ws;
        pending.connected = false;
        pending.ws = null;
        if (oldWs) {
          this.byWs.delete(oldWs); // its eventual 'close' event finds no session
          try { oldWs.terminate(); } catch { /* already dead */ }
        }
      }
      this._reclaim(ws, pending, msg);
      return;
    }

    // Fresh join. Reject when both teams are full of humans (incl. reconnect-pending).
    const { teamSize } = this.settings;
    if (this._humanCount('blue') >= teamSize && this._humanCount('orange') >= teamSize) {
      try { ws.close(4000, 'room full'); } catch { /* ignore */ }
      return;
    }

    const id = this.nextId++;
    const p = {
      id,
      joinOrder: this.joinCounter++,
      token: crypto.randomUUID(),
      name: cleanName(msg.name, `Captain ${id}`),
      boat: validBoatType(msg.boat) ?? 'jetski',
      team: this._balancedTeam(),
      boatId: undefined,
      host: false,
      connected: true,
      ws,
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

  _onClose(ws) {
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

  _expirePlayer(p) {
    if (p.connected) return;      // reclaimed while the timeout was in flight
    this.sim.removeBoat(p.boatId);
    this.players.delete(p.id);
    this.byToken.delete(p.token);
    this._syncBots();
    this.broadcastLobby();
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

  _onWsPong(ws, data) {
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
