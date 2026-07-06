// Server-authoritative 60 Hz simulation orchestrator. All physics lives in shared/;
// this file owns entity lifecycles, tick ordering, boost pads and snapshot assembly.
//
// tick() order (DESIGN §8): match phase update → phase gate (countdown/goal/over freeze)
// → bot inputs → stepBoat all → boat-boat OBB pairs → boat-ball OBB-sphere (touch
// tracking) → wake deposit + step → stepBall → checkGoal → boost pads. Passive boost
// regen lives inside stepBoat (boatSim contract); only pad pickups happen here.

import { ARENA, DT, TICK_RATE, MATCH, MOVE, BALL, DEMO, WAKE, WAVES } from '../../shared/constants.js';
import { createWaveField } from '../../shared/waves.js';
import { WakeField } from '../../shared/wake.js';
import { stepBoat } from '../../shared/boatSim.js';
import { stepBall, checkGoal, resolveBallMode, getBallParams } from '../../shared/ballSim.js';
import { collideOBBOBB, collideOBBSphere } from '../../shared/physics.js';
import { encodeBoat, encodeBall, MSG } from '../../shared/protocol.js';
import { botInput } from './ai.js';
import { Boat } from './boat.js';
import { Ball } from './ball.js';
import { Match } from './match.js';
import { MatchStats } from './stats.js';

// collideOBBSphere wants a full physics body, but ball state is minimal
// { pos, vel, spin } (ballSim contract). This reusable adapter ALIASES the live
// state objects each tick, so impulses physics applies (vel kick, spin pickup
// from off-center touches → Magnus curl) write straight through to ball state.
// Hollow sphere inertia I = (2/3)·m·r²; identity quat is exact for a sphere.
const BALL_I = (2 / 3) * BALL.mass * BALL.radius * BALL.radius;
const _ballBody = {
  pos: null, vel: null, angVel: null,
  quat: { x: 0, y: 0, z: 0, w: 1 },
  mass: BALL.mass, invMass: 1 / BALL.mass,
  inertia: { x: BALL_I, y: BALL_I, z: BALL_I },
  invInertia: { x: 1 / BALL_I, y: 1 / BALL_I, z: 1 / BALL_I }
};

// Pads float at the water surface; a boat collects one when its center is within
// padRadius horizontally AND within this band of the local surface height (blocks
// pickups while flying high over a ring, tolerates wave/wake bobbing + hull height).
const PAD_VERTICAL_BAND = 2.5;

const PAD_COUNT_MASK = (1 << MOVE.pads.length) - 1;

// Frozen-phase seating input: everything off, hands off the wheel.
const SEAT_INPUT = Object.freeze({
  throttle: 0, steer: 0, pitch: 0, yaw: 0, roll: 0,
  boost: false, jump: false, slide: false, jumpPressed: false
});

// V9.5 podium input: jump/boost/spin celebrate, driving is off. Reused scratch.
const _PODIUM_INPUT = {
  throttle: 0, steer: 0, pitch: 0, yaw: 0, roll: 0,
  boost: false, jump: false, slide: false, jumpPressed: false
};

// V7.2 demolitions: contact test runs without resolving so a demo hit explodes
// the victim instead of bumping it; non-demo contacts resolve normally after.
const _NO_RESOLVE = { resolve: false };
const DEMO_MIN_SPEED_SQ = DEMO.minSpeed * DEMO.minSpeed;
const DEMO_RESPAWN_TICKS = Math.round(DEMO.respawnSeconds * TICK_RATE);

// V2 §4 "everything injects" — surface-transition gates. Planing hulls flicker
// on/off the contact band with near-zero vertical speed; only real launches
// (jump impulse ≈ 8 m/s up, crest launches) and real landings should ring the
// water, so both transitions carry a small vertical-speed threshold (m/s).
const TAKEOFF_MIN_VY = 1.5;   // upward, measured after the step (jump impulse applied)
const LAND_MIN_IMPACT = 1.5;  // downward, measured before the step (pre-splashdown)

function teamKey(team) {
  return team === 'orange' || team === 1 ? 'orange' : 'blue';
}

// Kickoff spots are authored for blue (defends z<0); orange mirrors z and faces −z.
function spotPosition(team, spot) {
  const mirror = team === 'orange';
  return {
    pos: { x: spot[0], y: 0, z: mirror ? -spot[1] : spot[1] },
    yaw: mirror ? Math.PI - spot[2] : spot[2]
  };
}

export class Simulation {
  constructor({ waveSeed, waveIntensity, matchSettings, startTick } = {}) {
    this.settings = matchSettings ?? {};
    this.waveSeed = waveSeed ?? WAVES.defaultSeed;
    this.waves = createWaveField(this.waveSeed, waveIntensity ?? this.settings.waveIntensity ?? 1);
    this.wake = new WakeField();

    // V4 ball mode (matchSettings.ballMode, default DEFAULT_BALL_MODE via
    // resolveBallMode). The frozen resolved params double as the collideOBBSphere
    // opts every tick (physics.js reads its tunables via `opts.X ?? BALL.X`, and a
    // missing `resolve` key means resolve) — the hot loop never allocates opts.
    this.ballMode = resolveBallMode(this.settings.ballMode);
    this._ballParams = getBallParams(this.ballMode);
    this.ball = new Ball();
    this.ball.state.mode = this.ballMode; // Ball entity is mode-agnostic; the sim stamps it
    this.botSkill = this.settings.botSkill ?? 'medium';

    this.events = []; // drained by the caller (room) after each broadcast
    this.stats = new MatchStats(); // V9.5: per-player table for the end board
    this.match = new Match({
      lengthSeconds: this.settings.matchLength ?? MATCH.lengthSeconds,
      onEvent: (evt) => {
        // The end board rides the matchEnd event — every client gets the table.
        if (evt.kind === 'matchEnd') {
          evt.stats = this.stats.table(this._boatList);
          this._setupPodium(evt.winner);
        }
        // V9.6 (John): the goal splash shows WHEN and HOW HARD. Ball velocity
        // is still the impact velocity here (goalScored fires inside checkGoal's
        // tick, before any reset touches the state).
        if (evt.kind === 'goal') {
          const v = this.ball.state.vel;
          evt.speed = Math.round(Math.sqrt(v.x * v.x + v.y * v.y + v.z * v.z));
          evt.clock = this.match.clockDisplay;
        }
        this.events.push({ t: MSG.EVENT, ...evt });
      },
      onKickoffReset: () => this.resetKickoff()
    });

    this.boats = new Map();   // boatId → Boat entity
    this._boatList = [];      // insertion-ordered dense array for the hot loops
    this._nextAutoId = 1;     // fallback ids when the caller supplies no playerId
    this._botOrdinal = 1;     // per-bot counter → deterministic mulberry32 seeds

    this._pads = MOVE.pads.map(([x, z, big]) => ({
      x, z, big: !!big,
      amount: big ? MOVE.padBigAmount : MOVE.padSmallAmount,
      respawnTicks: Math.round((big ? MOVE.padBigRespawn : MOVE.padSmallRespawn) * TICK_RATE),
      active: true,
      timer: 0
    }));
    this.padMask = PAD_COUNT_MASK; // bit i set ⇔ pad i available

    // startTick lets a room carry its tick counter across sim rebuilds (rematch,
    // wave-intensity change) so snapshot ticks / pong sim time never go backwards —
    // clients guard on monotonic ticks and would drop every snap of a new epoch.
    this._tickCount = Number.isFinite(startTick) && startTick > 0 ? Math.floor(startTick) : 0;
    this._env = { waves: this.waves, wake: this.wake, t: 0, arena: true };
  }

  get tickCount() { return this._tickCount; }
  get simTime() { return this._tickCount * DT; }

  // Spawns at a kickoff spot chosen by current team occupancy (full kickoff reset
  // re-seats everyone when the match actually starts). Returns the boatId.
  addBoat({ playerId, name, type = 'jetski', team, bot = false }) {
    const tk = teamKey(team);
    const id = playerId ?? `${bot ? 'bot' : 'boat'}-${this._nextAutoId++}`;
    if (this.boats.has(id)) this.removeBoat(id);

    let teamCount = 0;
    for (const b of this._boatList) if (b.team === tk) teamCount++;
    const spots = MATCH.kickoffSpots[Math.min(3, teamCount + 1)];
    const { pos, yaw } = spotPosition(tk, spots[Math.min(teamCount, spots.length - 1)]);

    // Deterministic per-bot seed: waveSeed × a running bot ordinal (add order is
    // room-controlled and identical across runs of the headless harness).
    const botSeed = bot ? (this.waveSeed ^ Math.imul(this._botOrdinal++, 0x9e3779b9)) >>> 0 : 0;

    const boat = new Boat({ id, name, type, team: tk, bot, botSeed, pos, yaw });
    this.boats.set(id, boat);
    this._boatList.push(boat);
    return id;
  }

  removeBoat(boatId) {
    const boat = this.boats.get(boatId);
    if (!boat) return false;
    this.boats.delete(boatId);
    this._boatList = this._boatList.filter((b) => b !== boat);
    return true;
  }

  getBoat(boatId) { return this.boats.get(boatId); }

  // Host pressed START (room calls this): lobby warmup → opening kickoff countdown.
  startMatch() { return this.match.start(); }

  // Latest-wins input store; Boat handles seq dedup/ordering and field sanitising.
  setInput(boatId, decodedInput, seq) {
    const boat = this.boats.get(boatId);
    if (boat && decodedInput) boat.setInput(decodedInput, seq);
  }

  // RL-canon 0:00 stoppage input: is the ball touching the water right now?
  _ballOnWater() {
    const b = this.ball.state;
    const surf = this.waves.height(b.pos.x, b.pos.z, this._env.t) +
      (this.wake ? this.wake.sample(b.pos.x, b.pos.z) : 0);
    return b.pos.y - BALL.radius <= surf + 0.1;
  }

  // Countdown / post-match: boats are pinned in place but ride the swell (V7.3,
  // John: no hulls phased into the water at kickoff). One neutral-input shared
  // step gives real buoyancy bob/roll; x/z and heading stay locked to the spot.
  _seatFrozenBoats() {
    const boats = this._boatList;
    for (let i = 0; i < boats.length; i++) {
      const b = boats[i];
      const st = b.state;
      if (st.demolished) continue;
      const px = st.body.pos.x, pz = st.body.pos.z;
      stepBoat(st, SEAT_INPUT, this._env, DT);
      st.body.pos.x = px;
      st.body.pos.z = pz;
      st.body.vel.x = 0;
      st.body.vel.z = 0;
      st.body.angVel.y = 0; // heading stays on the kickoff line
    }
  }

  tick() {
    this._env.t = this._tickCount * DT; // sim seconds for THIS step — never wall clock
    this.match.tick(this._ballOnWater()); // may flip phases / trigger kickoff reset

    if (this.match.podiumActive) {
      // V9.5 podium/stats: celebrate in place — jump, boost, spin; never drive.
      this._podiumStep();
      this.wake.step(DT);
      this._tickCount++;
      return;
    }
    if (this.match.gatesMovement) {
      // Countdown: no driving. Boats still ride the swell (above); wake keeps
      // decaying so water settles — the client steps its wake every frame
      // regardless of phase, so both fields stay in agreement.
      this._seatFrozenBoats();
      this.wake.step(DT);
      this._tickCount++;
      return;
    }
    // V7.3: during the goal celebration boats drive on but the ball is out of
    // play — no touches, no ball step, no goal checks until the kickoff reset.
    const ballInPlay = !this.match.ballRemoved;

    const boats = this._boatList;
    const tick = this._tickCount;

    // 0. Demo revives (kickoff resets revive everyone earlier via respawn()).
    for (let i = 0; i < boats.length; i++) {
      const b = boats[i];
      if (b.state.demolished && tick >= b.demoUntilTick) this._respawnFromDemo(b);
    }

    // 1. Bot inputs — all computed BEFORE any boat steps so bots read a coherent
    // world state regardless of insertion order. Copied into the boat's own input
    // object (ai.js may legally reuse one scratch object across calls).
    for (let i = 0; i < boats.length; i++) {
      const b = boats[i];
      if (!b.bot || b.state.demolished) continue;
      const inp = botInput(this, b.state, this.ball.state, this.botSkill, tick);
      if (inp) b.applyInput(inp);
    }

    // 2. Boat physics (shared step: drive/jump/dodge/boost/buoyancy/arena).
    // Surface transitions detected across the step feed the wake field (V2 §4):
    // water→air rings the take-off point, air→water splashes ∝ impact speed.
    // Ball water impacts are ballSim's own job — not duplicated here.
    for (let i = 0; i < boats.length; i++) {
      const b = boats[i];
      const st = b.state;
      if (st.demolished) continue;
      const prevSurface = st.surface;
      const vyBefore = st.body.vel.y; // impact speed BEFORE buoyancy absorbs it
      stepBoat(st, b.input, this._env, DT);
      b.markProcessed();  // snapshot ack = newest seq that has actually simulated
      b.consumeEdges();   // jumpPressed fires at most once per client packet
      const ringRadius = b.halfExtents.x * 2 * WAKE.radiusScale; // hull width scaled
      if (prevSurface === 'water' && st.surface === 'air' && st.body.vel.y > TAKEOFF_MIN_VY) {
        this.wake.inject(st.body.pos.x, st.body.pos.z, WAKE.injectJumpRing, ringRadius);
      } else if (prevSurface !== 'water' && st.surface === 'water' && vyBefore < -LAND_MIN_IMPACT) {
        this.wake.inject(st.body.pos.x, st.body.pos.z,
          WAKE.injectLandPerSpeed * -vyBefore, ringRadius);
      }
    }

    // 3. Boat↔boat contacts. Cross-team supersonic contact DEMOLISHES the victim
    // (RL rule, DEMO constants) — no bump resolve on a demo hit, the victim just
    // explodes. Everything else resolves as before. Head-on double-supersonic
    // demolishes both. Teammates only ever bump.
    for (let i = 0; i < boats.length; i++) {
      const a = boats[i];
      if (a.state.demolished) continue;
      for (let j = i + 1; j < boats.length; j++) {
        const c = boats[j];
        if (c.state.demolished) continue;
        const hit = collideOBBOBB(a.state.body, a.halfExtents, c.state.body, c.halfExtents, _NO_RESOLVE);
        if (!hit) continue;
        let demoC = false, demoA = false;
        if (a.team !== c.team) {
          demoC = this._isDemoHit(a.state.body, c.state.body);
          demoA = this._isDemoHit(c.state.body, a.state.body);
        }
        if (demoC) this._demolish(c, a);
        if (demoA) this._demolish(a, c);
        if (!demoC && !demoA) {
          collideOBBOBB(a.state.body, a.halfExtents, c.state.body, c.halfExtents);
        }
      }
    }

    // 4. Boat↔ball touches (resolves impulse + RL carry inside physics).
    const ballState = this.ball.state;
    if (ballInPlay) {
      _ballBody.pos = ballState.pos;     // re-aliased every tick: ball.reset()
      _ballBody.vel = ballState.vel;     // swaps in a fresh state object
      _ballBody.angVel = ballState.spin;
      for (let i = 0; i < boats.length; i++) {
        const b = boats[i];
        if (b.state.demolished) continue;
        const fresh = tick - (b.ballContactTick ?? -9) > 1; // new touch, not a held one
        const hit = collideOBBSphere(b.state.body, b.halfExtents, _ballBody, BALL.radius, this._ballParams, fresh);
        if (hit) {
          const wasFresh = fresh;
          b.ballContactTick = tick;
          this.ball.recordTouch(b, tick);
          if (wasFresh && this.match.phase === 'play') this.stats.touch(b, ballState, tick);
        }
      }
    }

    // 5. Wake: deposit behind every stern, then decay+diffuse once.
    for (let i = 0; i < boats.length; i++) {
      if (!boats[i].state.demolished) this.wake.depositBoatWake(boats[i].state, DT);
    }
    this.wake.step(DT);

    // 6. Ball physics.
    if (ballInPlay) stepBall(ballState, this._env, DT);

    // 7. Goals. Warmup (lobby) goals only re-center the ball — no score, no event.
    const scored = ballInPlay ? checkGoal(ballState) : null;
    if (scored) {
      // V2 §4 goal shockwave: a big ring expanding from the scored goal's mouth
      // ('orange' scored ⇒ ball crossed blue's line at z = −halfLength). Fired for
      // warmup goals too — the water always reacts, and it is equally deterministic.
      this.wake.inject(
        0,
        scored === 'orange' ? -ARENA.halfLength : ARENA.halfLength,
        WAKE.injectGoal,
        ARENA.goal.width * 0.5
      );
      if (this.match.phase === 'lobby') {
        // Warmup/freeplay goals: no score, no banner — but the explosion still
        // fires client-side (V7.3: freeplay is the solo practice mode).
        const p = ballState.pos;
        this.events.push({
          t: MSG.EVENT, kind: 'freeplayGoal', team: scored,
          scorer: this.ball.scorerFor(scored), pos: { x: p.x, y: p.y, z: p.z }
        });
        this._resetBall();
      } else {
        const p = ballState.pos;
        this.stats.goal(this.ball.scorerFor(scored), scored, this._tickCount);
        this.match.goalScored(scored, this.ball.scorerFor(scored), { x: p.x, y: p.y, z: p.z });
      }
    }

    // 8. Boost pads (regen already applied inside stepBoat).
    this._updatePads();

    this._tickCount++;
  }

  // attacker body → victim body: supersonic AND closing on the victim.
  _isDemoHit(attacker, victim) {
    const v = attacker.vel;
    if (v.x * v.x + v.y * v.y + v.z * v.z < DEMO_MIN_SPEED_SQ) return false;
    const dx = victim.pos.x - attacker.pos.x;
    const dy = victim.pos.y - attacker.pos.y;
    const dz = victim.pos.z - attacker.pos.z;
    return v.x * dx + v.y * dy + v.z * dz > 0;
  }

  _demolish(victim, attacker) {
    if (this.match.phase === 'play') this.stats.demo(attacker.id);
    victim.demolish(this._tickCount + DEMO_RESPAWN_TICKS);
    const p = victim.state.body.pos;
    // the water erupts where the hull came apart
    this.wake.inject(p.x, p.z, WAKE.injectLandPerSpeed * 10,
      victim.halfExtents.x * 2 * WAKE.radiusScale);
    this.events.push({
      t: MSG.EVENT, kind: 'demo', tick: this._tickCount,
      victim: victim.id, attacker: attacker.id,
      victimTeam: victim.team,
      pos: { x: p.x, y: p.y, z: p.z }
    });
  }

  // V9.5: podium seating — everyone back on kickoff spots (winners face center,
  // the podium camera sits across from them; losers end up behind the lens).
  // Each boat remembers its seat so celebration jumps/flips can't translate it.
  _setupPodium(winner) {
    this._placeTeam('blue');
    this._placeTeam('orange');
    for (const b of this._boatList) {
      if (b.state.demolished) b.respawn(b.state.body.pos, 0); // nobody sits out the podium
      b.podiumSeat = { x: b.state.body.pos.x, z: b.state.body.pos.z };
    }
    this._resetBall(); // parked + hidden (ballRemoved covers the podium)
  }

  _podiumStep() {
    const boats = this._boatList;
    const pf = _PODIUM_INPUT;
    for (let i = 0; i < boats.length; i++) {
      const b = boats[i];
      const st = b.state;
      const seat = b.podiumSeat ?? (b.podiumSeat = { x: st.body.pos.x, z: st.body.pos.z });
      const inp = b.input;
      pf.pitch = inp.pitch;
      pf.yaw = inp.yaw;
      pf.roll = inp.roll;
      pf.boost = inp.boost;
      pf.jump = inp.jump;
      pf.jumpPressed = inp.jumpPressed;
      stepBoat(st, pf, this._env, DT);
      b.markProcessed();
      b.consumeEdges();
      st.body.pos.x = seat.x;   // celebrate IN PLACE
      st.body.pos.z = seat.z;
      st.body.vel.x = 0;
      st.body.vel.z = 0;
    }
  }

  // Revive on the team back line, at the spot farther from the ball (deterministic).
  _respawnFromDemo(boat) {
    const spots = DEMO.respawnSpots;
    const bp = this.ball.state.pos;
    let best = 0, bestD = -1;
    for (let i = 0; i < spots.length; i++) {
      const { pos } = spotPosition(boat.team, spots[i]);
      const dx = pos.x - bp.x, dz = pos.z - bp.z;
      const d = dx * dx + dz * dz;
      if (d > bestD) { bestD = d; best = i; }
    }
    const { pos, yaw } = spotPosition(boat.team, spots[best]);
    boat.respawn(pos, yaw);
  }

  _updatePads() {
    const pads = this._pads;
    const boats = this._boatList;
    const r2 = MOVE.padRadius * MOVE.padRadius;
    let mask = 0;
    for (let i = 0; i < pads.length; i++) {
      const pad = pads[i];
      if (!pad.active && --pad.timer <= 0) pad.active = true;
      if (pad.active) {
        let padY = null; // surface height computed lazily, once per pad per tick
        for (let j = 0; j < boats.length; j++) {
          if (boats[j].state.demolished) continue;
          const p = boats[j].state.body.pos;
          const dx = p.x - pad.x;
          const dz = p.z - pad.z;
          if (dx * dx + dz * dz > r2) continue;
          if (padY === null) {
            padY = this.waves.height(pad.x, pad.z, this._env.t) + this.wake.sample(pad.x, pad.z);
          }
          if (Math.abs(p.y - padY) > PAD_VERTICAL_BAND) continue;
          const st = boats[j].state;
          st.boost = Math.min(MOVE.boostMax, st.boost + pad.amount);
          pad.active = false;
          pad.timer = pad.respawnTicks;
          break;
        }
      }
      if (pad.active) mask |= 1 << i;
    }
    this.padMask = mask;
  }

  // Rebuild everything at kickoff: boats on MATCH.kickoffSpots (blue as authored,
  // orange z-mirrored facing center), fresh centered ball, all pads restored.
  // The wake field is deliberately NOT cleared: clients accumulate their own wake
  // from rendered states and never reset it, so letting the server's decay naturally
  // keeps both fields (and thus prediction) in agreement through kickoffs.
  resetKickoff() {
    this._placeTeam('blue');
    this._placeTeam('orange');
    this._resetBall();
    for (const pad of this._pads) {
      pad.active = true;
      pad.timer = 0;
    }
    this.padMask = PAD_COUNT_MASK;
  }

  // Every ball respawn goes through here: Ball.reset() swaps in a fresh
  // default-mode state, so the match's ball mode is re-stamped — kickoff resets
  // and warmup-goal recenters preserve the mode for the whole match.
  _resetBall() {
    this.ball.reset();
    this.ball.state.mode = this.ballMode;
  }

  _placeTeam(team) {
    const members = this._boatList.filter((b) => b.team === team);
    if (members.length === 0) return;
    const spots = MATCH.kickoffSpots[Math.min(3, members.length)];
    for (let i = 0; i < members.length; i++) {
      const { pos, yaw } = spotPosition(team, spots[Math.min(i, spots.length - 1)]);
      pos.y = this.waves.height(pos.x, pos.z, this._env.t); // start ON the swell
      members[i].respawn(pos, yaw);
    }
  }

  // §7 snap payload. ack = newest input seq simulated for THAT player's boat.
  snapshot(forPlayerId) {
    const m = this.match;
    const list = this._boatList;
    const boats = new Array(list.length);
    for (let i = 0; i < list.length; i++) boats[i] = encodeBoat(list[i].state, list[i].id);

    const state = {
      boats,
      ball: encodeBall(this.ball.state),
      pads: this.padMask,
      score: [m.score.blue, m.score.orange],
      clock: m.clockDisplay,
      phase: m.snapPhase
    };
    if (m.phase === 'countdown') state.count = m.countdownRemaining;

    const own = forPlayerId != null ? this.boats.get(forPlayerId) : undefined;
    return { t: MSG.SNAP, tick: this._tickCount, ack: own ? own.ackSeq : 0, state };
  }

  // Convenience for callers that prefer take-and-clear over mutating .events.
  drainEvents() {
    if (this.events.length === 0) return this.events;
    const out = this.events.slice();
    this.events.length = 0;
    return out;
  }
}
