// Rocket Wake — client-side prediction & interpolation (DESIGN.md §9 prediction.js).
//
// Own boat: replay-based reconciliation. Every predicted tick stores
// { seq, input, stateSnapshotAfter } in a ring buffer; on each server snap we restore
// the full local state snapshot at the acked seq (timers/dodge state the wire doesn't
// carry), overwrite the body + boost with the authoritative values, then re-run
// stepBoat — the *same* function the server runs — for every unacked input against the
// local waves + wake. The difference between what we were displaying and the corrected
// result is folded into a smoothing offset that decays ~90% per 100 ms (instant snap
// when > 3 m), so corrections are invisible instead of teleports.
//
// Remote boats: snapshots buffered by tick and sampled interpDelayMs in the past
// (lerp pos / slerp quat), extrapolating up to 100 ms when the buffer runs dry.
//
// Ball (V4 — John: "the ball physics are still kinda wack … i keep noclipping
// through it"): PREDICTED, Rocket League style, not interpolated. The own boat
// renders at server-now while the old ball rendered interpDelayMs in the PAST, so
// at 20+ m/s closing speed the hull visually drove through a ball that had already
// moved on. Now the freshest snapshot's ball is stepped forward to server-now with
// the SAME shared stepBall the server runs (local waves + wake — that determinism
// is why ballSim lives in shared/), colliding each predicted tick against the own
// predicted hull only (remote boats render in the past; the server owns those
// touches), with snapshot corrections folded into the same decaying-offset
// smoothing the own boat uses. Frozen phases pin to the server ball verbatim, and
// a stale snapshot buffer (> ~200 ms) falls back to the old interpolated path.
// V4 ball modes: the predicted ball steps with the EFFECTIVE params for the
// room's ball mode (frozen { ...BALL, ...BALL_MODES[mode] } from ballSim's
// getBallParams cache), resolved once per mode change from the settings.ballMode
// the server broadcasts in welcome/lobby — stepBall reads the mode stamped on
// the ball state, exactly like the server sim; predicting soccer physics with
// beach-ball numbers would rubber-band every touch.
//
// Client-only module, but nothing here reads wall clocks: time comes in as arguments,
// so replays stay bit-identical with the server sim.

import { Vector3, Quaternion } from 'three';
import {
  NET, TICK_RATE, DT, MATCH, BALL, DEFAULT_BALL_MODE, BOATS, WAVES
} from '../../shared/constants.js';
import { createWaveField } from '../../shared/waves.js';
import { WakeField } from '../../shared/wake.js';
import { decodeBoat, decodeBall, BOAT_FLAGS, r3 } from '../../shared/protocol.js';
import { createBoatState, stepBoat } from '../../shared/boatSim.js';
import { createBallState, stepBall, resolveBallMode, getBallParams } from '../../shared/ballSim.js';
import { collideOBBSphere } from '../../shared/physics.js';

const INPUT_CAP = 128; // ≥ 2 s of unacked input at 60 Hz; beyond that replay is hopeless anyway
const MAX_BOATS = MATCH.maxPerTeam * 2;
const SNAP_CAP = NET.snapshotBufferSize;
const INTERP_DELAY_S = NET.interpDelayMs / 1000;
const MAX_EXTRAP_S = 0.1;
const SNAP_ERROR_SQ = 3 * 3; // hard-snap threshold (meters²)
// A snapshot tick this far below the newest one isn't reordering — the server's tick
// epoch reset (process restart). Resync instead of dropping snaps for minutes.
const EPOCH_RESET_TICKS = 2 * TICK_RATE;
const OFFSET_RETAIN = 0.1; // fraction of the smoothing offset surviving…
const OFFSET_WINDOW_S = 0.1; // …after this many seconds
// V4 predicted ball: forward-prediction cap in ticks (~200 ms). A base snapshot
// older than this (network hiccup) falls back to the interpolated ball.
const MAX_BALL_PRED_TICKS = Math.round(0.2 * TICK_RATE);
const EMPTY_ARR = [];

const _v1 = new Vector3();
const _q1 = new Quaternion();
const _q2 = new Quaternion();
const _prevPos = new Vector3();
const _prevQuat = new Quaternion();
const _errPos = new Vector3();
const _prevBall = new Vector3();
const _IDENTITY = new Quaternion();

// Predicted-ball physics adapters (V4). collideOBBSphere wants full bodies:
// _predBallBody ALIASES the predictor's persistent ball state each call, so the
// impulses physics applies (vel kick, spin pickup) write straight through — the
// exact trick server/game/simulation.js uses, with the same hollow-sphere inertia
// I = (2/3)·m·r². _hitBoat is a throwaway per-tick clone of the own hull:
// collideOBBSphere resolves BOTH bodies, and the hull's share must never disturb
// the replay-owned own-boat state (server snapshots already carry the boat's
// share of every real touch) — while the impulse math still sees the true
// mass/inertia ratio, so the ball's response matches the server's bit for bit
// when the inputs agree.
const BALL_INERTIA = (2 / 3) * BALL.mass * BALL.radius * BALL.radius;
const _predBallBody = {
  pos: null, vel: null, angVel: null,
  quat: { x: 0, y: 0, z: 0, w: 1 },
  mass: BALL.mass, invMass: 1 / BALL.mass,
  inertia: { x: BALL_INERTIA, y: BALL_INERTIA, z: BALL_INERTIA },
  invInertia: { x: 1 / BALL_INERTIA, y: 1 / BALL_INERTIA, z: 1 / BALL_INERTIA }
};
const _hitBoat = {
  pos: { x: 0, y: 0, z: 0 },
  vel: { x: 0, y: 0, z: 0 },
  quat: { x: 0, y: 0, z: 0, w: 1 },
  angVel: { x: 0, y: 0, z: 0 },
  mass: 0, invMass: 0,
  inertia: { x: 0, y: 0, z: 0 },
  invInertia: { x: 0, y: 0, z: 0 }
};

// Deep field-copy that preserves object identity in dst (nested objects are written
// into, never replaced) — allocation only the first time a slot is populated, so
// ring-buffer snapshots are allocation-free in steady state. Handles any extra fields
// boatSim keeps in its state without this file needing to know them.
function copyState(src, dst) {
  for (const k in src) {
    const v = src[k];
    if (v !== null && typeof v === 'object') {
      let d = dst[k];
      if (d === null || typeof d !== 'object') {
        d = Array.isArray(v) ? [] : {};
        dst[k] = d;
      }
      copyState(v, d);
    } else {
      dst[k] = v;
    }
  }
  return dst;
}

function makeDecodedBoat() {
  return {
    id: -1,
    pos: { x: 0, y: 0, z: 0 },
    quat: { x: 0, y: 0, z: 0, w: 1 },
    vel: { x: 0, y: 0, z: 0 },
    angVel: { x: 0, y: 0, z: 0 },
    boost: 0,
    flags: 0
  };
}

function makeSlot() {
  const boats = [];
  for (let i = 0; i < MAX_BOATS; i++) boats.push(makeDecodedBoat());
  return {
    tick: -1,
    time: 0,
    boats,
    boatCount: 0,
    ball: {
      pos: { x: 0, y: BALL.spawnHeight, z: 0 },
      vel: { x: 0, y: 0, z: 0 },
      spin: { x: 0, y: 0, z: 0 }
    },
    hasBall: false,
    padMask: 0,
    phase: '',
    count: 0,
    clock: 0,
    score0: 0,
    score1: 0
  };
}

function findBoat(slot, id) {
  const boats = slot.boats;
  for (let i = 0; i < slot.boatCount; i++) {
    if (boats[i].id === id) return boats[i];
  }
  return null;
}

// Server-authoritative overwrite of everything a snapshot carries for a boat body.
// Quat renormalized: wire values are rounded to 3 decimals.
function setBody(body, d) {
  body.pos.x = d.pos.x; body.pos.y = d.pos.y; body.pos.z = d.pos.z;
  body.vel.x = d.vel.x; body.vel.y = d.vel.y; body.vel.z = d.vel.z;
  body.angVel.x = d.angVel.x; body.angVel.y = d.angVel.y; body.angVel.z = d.angVel.z;
  const qx = d.quat.x, qy = d.quat.y, qz = d.quat.z, qw = d.quat.w;
  const len = Math.sqrt(qx * qx + qy * qy + qz * qz + qw * qw);
  const inv = len > 1e-8 ? 1 / len : 1;
  body.quat.x = qx * inv; body.quat.y = qy * inv; body.quat.z = qz * inv; body.quat.w = qw * inv;
}

// Server-authoritative overwrite of a { pos, vel, spin } ball state (V4).
function setBall(dst, src) {
  dst.pos.x = src.pos.x; dst.pos.y = src.pos.y; dst.pos.z = src.pos.z;
  dst.vel.x = src.vel.x; dst.vel.y = src.vel.y; dst.vel.z = src.vel.z;
  dst.spin.x = src.spin.x; dst.spin.y = src.spin.y; dst.spin.z = src.spin.z;
}

// Fold the wire flag bits back into the sim state after a server overwrite so
// hasFlip/surface drift can't accumulate (e.g. server ate a jump the client granted).
// dodge axis/timer aren't on the wire, so an active local dodge is kept unless the
// server says the dodge ended.
function applyFlags(state, flags) {
  state.demolished = (flags & BOAT_FLAGS.DEMOLISHED) !== 0;
  state.supersonic = (flags & BOAT_FLAGS.SUPERSONIC) !== 0;
  state.hasFlip = (flags & BOAT_FLAGS.HAS_FLIP) !== 0;
  state.jumpHeld = (flags & BOAT_FLAGS.JUMP_HELD) !== 0;
  if ((flags & BOAT_FLAGS.DODGING) === 0 && state.dodge && state.dodge.active) {
    state.dodge.active = false;
    state.dodge.timer = 0;
  }
  if ((flags & BOAT_FLAGS.ON_WATER) !== 0) {
    state.surface = 'water';
    state.onSurface = true;
  } else if ((flags & BOAT_FLAGS.ON_WALL) !== 0) {
    // The wire can't distinguish wall from ceiling — keep the local guess if it's one of them.
    if (state.surface !== 'wall' && state.surface !== 'ceiling') state.surface = 'wall';
    state.onSurface = true;
  } else {
    state.surface = 'air';
    state.onSurface = false;
  }
}

function flagsFor(state) {
  let f = 0;
  if (state.surface === 'water') f |= BOAT_FLAGS.ON_WATER;
  if (state.surface === 'wall' || state.surface === 'ceiling') f |= BOAT_FLAGS.ON_WALL;
  if (state.supersonic) f |= BOAT_FLAGS.SUPERSONIC;
  if (state.hasFlip) f |= BOAT_FLAGS.HAS_FLIP;
  if (state.dodge && state.dodge.active) f |= BOAT_FLAGS.DODGING;
  if (state.boosting) f |= BOAT_FLAGS.BOOSTING;
  if (state.jumpHeld) f |= BOAT_FLAGS.JUMP_HELD;
  if (state.demolished) f |= BOAT_FLAGS.DEMOLISHED;
  return f;
}

// Exported (V2 §7): replay.js interpolates its snapshot ring with the same math.
export function lerp3(out, a, b, s) {
  out.set(a.x + (b.x - a.x) * s, a.y + (b.y - a.y) * s, a.z + (b.z - a.z) * s);
}

function clamp1(n) {
  return n < -1 ? -1 : n > 1 ? 1 : n;
}

export class Predictor {
  constructor(net) {
    this.net = net;
    this.wake = new WakeField(); // local, non-networked; fed below from rendered boats
    this._waveSeed = WAVES.defaultSeed;
    this._waveIntensity = 1;
    this.waves = createWaveField(this._waveSeed, this._waveIntensity);
    this._env = { waves: this.waves, wake: this.wake, t: 0, arena: true };

    // predicted ball (V4): persistent sim state stepped to server-now by _ballStep.
    this._ballSim = createBallState();
    this._ballSimTick = -1;  // tick _ballSim corresponds to (-1 = unseeded)
    this._ballBaseTick = -1; // snapshot tick the current prediction chain grew from
    this._ballOff = new Vector3(); // reconciliation smoothing offset (render-only)
    this._ownHalf = { x: 0, y: 0, z: 0 }; // own hull half extents (filled by setOwnBoat)
    // Sample-only wake facade for reconcile re-steps: those ticks already ran once
    // with the real env, and stepBall's splash injection would double-ring the
    // local wake if re-run with it (stepBall stays silent-but-correct when
    // env.wake lacks inject — the guard exists for exactly this).
    this._ballEnvQuiet = {
      waves: this.waves,
      wake: { sample: (x, z) => this.wake.sample(x, z) },
      t: 0,
      arena: true
    };

    // Ball mode (V4): resolved ONLY in _applyBallMode (once per mode change) —
    // the per-tick hot path reads one persistent frozen params object (shared
    // getBallParams cache — the very object the server passes around), zero
    // allocation, same convention as before.
    this._ballMode = null;
    this._ballParams = null;
    this._applyBallMode(DEFAULT_BALL_MODE);

    // own boat
    this._own = null;
    this._ownId = null;
    this._offPos = new Vector3();
    this._offQuat = new Quaternion();
    this._hasPredicted = false;
    this._frozen = false;

    // input ring buffer: { seq, tick, input, state (snapshot AFTER applying input) }
    this._seq = -1;
    this._entries = [];
    for (let i = 0; i < INPUT_CAP; i++) {
      this._entries.push({
        seq: -1,
        tick: 0,
        hasState: false,
        state: {},
        input: {
          throttle: 0, steer: 0, pitch: 0, yaw: 0, roll: 0,
          boost: false, jump: false, jumpPressed: false, slide: false
        }
      });
    }
    this._latest = null;
    this._sampleOut = { input: null, seq: 0, tick: 0 };

    // snapshot interpolation buffer
    this._slots = [];
    for (let i = 0; i < SNAP_CAP; i++) this._slots.push(makeSlot());
    this._slotHead = 0; // next write index
    this._slotCount = 0;
    this._lastSnapTick = -1;

    // remote render pool + reusable render result
    this._meta = new Map(); // playerId → { type, team } from lobby messages
    this._remotePool = new Map();
    this._poolList = [];
    this._remotes = [];
    this._ownRender = {
      id: null, type: '', team: 0,
      pos: new Vector3(), quat: new Quaternion(), vel: new Vector3(),
      boost: 0, supersonic: false, surface: 'air', flags: 0, state: null
    };
    this._ballRender = {
      pos: new Vector3(0, BALL.spawnHeight, 0),
      vel: new Vector3(),
      spin: new Vector3()
    };
    this._result = {
      own: null,
      remotes: this._remotes,
      ball: this._ballRender,
      padMask: 0,
      hud: { boost: 0, flags: 0, score: [0, 0], clock: 0, phase: '', count: 0, padMask: 0, ping: 0 }
    };

    if (net && typeof net.on === 'function') {
      net.on('welcome', (w) => {
        this._applyWaves(w.waveSeed, w.settings ? w.settings.waveIntensity : undefined);
        this._applyBallMode(w.settings ? w.settings.ballMode : undefined);
        if (w.lobby && Array.isArray(w.lobby.players)) this._applyPlayers(w.lobby.players);
      });
      net.on('lobby', (l) => {
        if (Array.isArray(l.players)) this._applyPlayers(l.players);
        if (l.settings) {
          this._applyWaves(undefined, l.settings.waveIntensity);
          this._applyBallMode(l.settings.ballMode);
        }
      });
      // Tick-guarded, so an additional manual onSnapshot() wiring in main.js is harmless.
      net.on('snap', (s) => this.onSnapshot(s));
    }
  }

  setOwnBoat(id, type, team) {
    this._ownId = id;
    this._own = { id, type, team, state: createBoatState(type, { x: 0, y: 0, z: 0 }, 0, team) };
    // Hitbox is FULL extents [length(z), width(x), height(y)] — same mapping as
    // server/game/boat.js halfExtents.
    const hb = (BOATS[type] || BOATS.jetski).hitbox;
    this._ownHalf.x = hb[1] / 2;
    this._ownHalf.y = hb[2] / 2;
    this._ownHalf.z = hb[0] / 2;
    this._ownRender.id = id;
    this._ownRender.type = type;
    this._ownRender.team = team;
    this._ownRender.state = this._own.state;
    this._offPos.set(0, 0, 0);
    this._offQuat.identity();
    this._hasPredicted = false;
    this._clearInputs();
  }

  // Record the current input in the ring buffer under a fresh seq. Returns a reused
  // { input, seq, tick } object for net.sendInput(...).
  sampleInput(inputMgr, tick) {
    const raw = inputMgr.sample();
    const seq = ++this._seq;
    const e = this._entries[seq % INPUT_CAP];
    const inp = e.input;
    // Quantize analog axes exactly like packInput (r3 ∘ clamp1) so prediction and
    // the server step IDENTICAL floats — gamepad values near branch thresholds
    // (dodge deadzone, stall test) must round the same way on both ends.
    inp.throttle = r3(clamp1(raw.throttle || 0));
    inp.steer = r3(clamp1(raw.steer || 0));
    inp.pitch = r3(clamp1(raw.pitch || 0));
    inp.yaw = r3(clamp1(raw.yaw || 0));
    inp.roll = r3(clamp1(raw.roll || 0));
    inp.boost = !!raw.boost;
    inp.jump = !!raw.jump;
    inp.jumpPressed = !!raw.jumpPressed;
    inp.slide = !!raw.slide;
    e.seq = seq;
    e.tick = tick | 0;
    e.hasState = false;
    this._latest = e;
    const out = this._sampleOut;
    out.input = inp;
    out.seq = seq;
    out.tick = e.tick;
    return out;
  }

  // One fixed 60 Hz step of local simulation with the freshest sampled input.
  predictTick(dt) {
    const own = this._own;
    // Phase gate: countdown/goal freeze mirrors simulation.js — the server isn't
    // stepping boats either, so predicting here only manufactures rubber-banding.
    if (own && this._latest && !this._frozen && !own.state.demolished) {
      const e = this._latest;
      this._env.t = e.tick / TICK_RATE; // sim time = tick/TICK_RATE, never wall clock
      stepBoat(own.state, e.input, this._env, dt);
      copyState(own.state, e.state);
      e.hasState = true;
      this.wake.depositBoatWake(own.state, dt);
    }
    // Remote wakes from the last interpolated render states (same deposit rules as
    // the server, so the local field is visually indistinguishable).
    const remotes = this._remotes;
    for (let i = 0; i < remotes.length; i++) {
      this.wake.depositBoatWake(remotes[i].wakeState, dt);
    }
    this.wake.step(dt);
    // Reconciliation smoothing offsets (own boat + predicted ball): ~90% gone per 100 ms.
    const f = Math.pow(OFFSET_RETAIN, dt / OFFSET_WINDOW_S);
    this._offPos.multiplyScalar(f);
    this._offQuat.slerp(_IDENTITY, 1 - f);
    this._ballOff.multiplyScalar(f);
  }

  onSnapshot(snap) {
    if (!snap || !snap.state || typeof snap.tick !== 'number') return;
    const tick = snap.tick | 0;
    if (tick <= this._lastSnapTick) {
      // Small regression: duplicate / stale — drop. Large regression: the server's
      // tick epoch restarted (process restart) — resync buffers to the new epoch
      // instead of silently dropping every snapshot until it catches up.
      if (tick > this._lastSnapTick - EPOCH_RESET_TICKS) return;
      this._slotHead = 0;
      this._slotCount = 0;
      this._hasPredicted = false;
      this._offPos.set(0, 0, 0);
      this._offQuat.identity();
      this._clearInputs();
      this._ballSimTick = -1;
      this._ballBaseTick = -1;
      this._ballOff.set(0, 0, 0);
    }
    this._lastSnapTick = tick;
    const st = snap.state;

    // --- buffer for remote/ball interpolation ---
    const slot = this._slots[this._slotHead];
    this._slotHead = (this._slotHead + 1) % SNAP_CAP;
    if (this._slotCount < SNAP_CAP) this._slotCount++;
    slot.tick = tick;
    slot.time = tick / TICK_RATE;
    const boats = Array.isArray(st.boats) ? st.boats : EMPTY_ARR;
    slot.boatCount = Math.min(boats.length, MAX_BOATS);
    for (let i = 0; i < slot.boatCount; i++) decodeBoat(boats[i], slot.boats[i]);
    slot.hasBall = Array.isArray(st.ball);
    if (slot.hasBall) decodeBall(st.ball, slot.ball);
    slot.padMask = st.pads | 0;
    slot.phase = typeof st.phase === 'string' ? st.phase : 'play';
    slot.count = typeof st.count === 'number' ? st.count : 0;
    slot.clock = typeof st.clock === 'number' ? st.clock : 0;
    if (Array.isArray(st.score)) {
      slot.score0 = st.score[0] | 0;
      slot.score1 = st.score[1] | 0;
    }

    // Mirror Match.gatesMovement exactly ('countdown' | 'over') — the server
    // isn't stepping boats in those, so predicting rubber-bands. 'goal' is a
    // celebration (V7.3): boats predict as normal, only the BALL is out of play.
    const frozen = slot.phase === 'countdown' || slot.phase === 'over';
    this._frozen = frozen;
    this._ballDead = slot.phase === 'goal';

    // Own boat FIRST, ball second: the ball's re-predicted ticks collide against
    // the own hull, so it must see the freshly corrected boat state.
    this._reconcileOwn(slot, frozen, snap);
    this._reconcileBall(slot, frozen || this._ballDead);
  }

  // Own-boat rewind/replay/error-fold (extracted verbatim from onSnapshot so the
  // ball reconcile can run after it regardless of the early-outs below).
  _reconcileOwn(slot, frozen, snap) {
    const own = this._own;
    if (!own) return;
    const d = findBoat(slot, this._ownId);
    if (!d) return;
    const state = own.state;
    const body = state.body;

    if (frozen || (d.flags & BOAT_FLAGS.DEMOLISHED) !== 0) {
      // Pin to server state exactly: kickoff/goal resets teleport the boat and the
      // server ignores movement inputs, so buffered inputs are meaningless now.
      // Demolished is the same deal — the wreck is frozen until the server revives it.
      setBody(body, d);
      state.boost = d.boost;
      applyFlags(state, d.flags);
      this._offPos.set(0, 0, 0);
      this._offQuat.identity();
      this._hasPredicted = false;
      this._clearInputs();
      return;
    }

    // What we were displaying before the rewind (prediction + smoothing offset).
    const hadDisplay = this._hasPredicted;
    _prevPos.set(
      body.pos.x + this._offPos.x,
      body.pos.y + this._offPos.y,
      body.pos.z + this._offPos.z
    );
    _q1.set(body.quat.x, body.quat.y, body.quat.z, body.quat.w);
    _prevQuat.copy(this._offQuat).multiply(_q1);

    // Rewind: restore the full local snapshot taken right after the acked input —
    // it carries the timers/dodge/jump bookkeeping the wire doesn't.
    const ack = typeof snap.ack === 'number' ? snap.ack | 0 : -1;
    if (ack >= 0) {
      const base = this._entries[ack % INPUT_CAP];
      if (base.seq === ack && base.hasState) copyState(base.state, state);
    }
    setBody(body, d);
    state.boost = d.boost; // server-side: pad pickups the client can't predict
    applyFlags(state, d.flags);

    // Replay every unacked input through the shared sim against local waves + wake.
    const env = this._env;
    for (let s = ack + 1; s <= this._seq; s++) {
      const e = this._entries[s % INPUT_CAP];
      if (e.seq !== s) break; // gap: cleared or overwritten by ring wrap
      env.t = e.tick / TICK_RATE;
      stepBoat(state, e.input, env, DT);
      copyState(state, e.state); // refresh snapshotAfter for future rewinds
      e.hasState = true;
    }

    // Fold the correction into the smoothing offset so the rendered boat glides to
    // the fixed trajectory instead of teleporting.
    if (hadDisplay) {
      _errPos.set(
        _prevPos.x - body.pos.x,
        _prevPos.y - body.pos.y,
        _prevPos.z - body.pos.z
      );
      if (_errPos.lengthSq() > SNAP_ERROR_SQ) {
        this._offPos.set(0, 0, 0);
        this._offQuat.identity();
      } else {
        this._offPos.copy(_errPos);
        _q1.set(body.quat.x, body.quat.y, body.quat.z, body.quat.w).invert();
        this._offQuat.copy(_prevQuat).multiply(_q1); // displayed = off * predicted
      }
    } else {
      this._offPos.set(0, 0, 0);
      this._offQuat.identity();
    }
    this._hasPredicted = true;
  }

  // Predicted-ball reconciliation — the own-boat pattern applied to the ball:
  // reseed from the snapshot's authoritative ball, re-step to the tick the
  // prediction had reached (quiet wake env: those ticks already splashed once),
  // then fold displayed − re-predicted into the decaying render offset so
  // corrections glide instead of popping. Frozen phases pin verbatim: kickoff and
  // goal resets teleport the ball and the server isn't stepping it.
  _reconcileBall(slot, frozen) {
    if (!slot.hasBall) return; // no ball on this snap: keep the current base
    const sim = this._ballSim;
    const off = this._ballOff;
    if (frozen) {
      setBall(sim, slot.ball);
      this._ballSimTick = slot.tick;
      this._ballBaseTick = slot.tick;
      off.set(0, 0, 0);
      return;
    }
    const prevTick = this._ballSimTick;
    const hadBall = prevTick >= 0;
    if (hadBall) {
      // What we were displaying (tick-aligned; renderStates' sub-tick linear
      // extrapolation cancels out of the before/after difference).
      _prevBall.set(sim.pos.x + off.x, sim.pos.y + off.y, sim.pos.z + off.z);
    }
    setBall(sim, slot.ball);
    this._ballSimTick = slot.tick;
    this._ballBaseTick = slot.tick;
    if (hadBall && prevTick >= slot.tick && prevTick - slot.tick <= MAX_BALL_PRED_TICKS) {
      while (this._ballSimTick < prevTick) this._ballStep(this._ballEnvQuiet);
      _errPos.set(
        _prevBall.x - sim.pos.x,
        _prevBall.y - sim.pos.y,
        _prevBall.z - sim.pos.z
      );
      if (_errPos.lengthSq() > SNAP_ERROR_SQ) off.set(0, 0, 0);
      else off.copy(_errPos);
    } else {
      // Fresh base, epoch reset, or a stale gap: nothing comparable to smooth from.
      off.set(0, 0, 0);
    }
  }

  // One predicted 60 Hz ball tick at sim tick _ballSimTick, mirroring the server's
  // per-tick order (simulation.js): boat↔ball narrow phase first, then stepBall
  // (arena collision + never-submerge clamp live inside it). Only the OWN hull
  // collides, and against its CURRENT predicted body — that is exactly what is on
  // screen, so the rendered hull and rendered ball touch the same frame they touch
  // physically (the whole point of the V4 fix). Remote boats render interpDelayMs
  // in the past; deflecting the server-now ball off past hulls would fight the
  // server's authority on those touches, so they are deliberately skipped.
  _ballStep(env) {
    env.t = this._ballSimTick * DT; // sim time of THIS tick — never wall clock
    const own = this._own;
    if (own && this._hasPredicted) {
      const src = own.state.body;
      const hb = _hitBoat;
      hb.pos.x = src.pos.x; hb.pos.y = src.pos.y; hb.pos.z = src.pos.z;
      hb.vel.x = src.vel.x; hb.vel.y = src.vel.y; hb.vel.z = src.vel.z;
      hb.angVel.x = src.angVel.x; hb.angVel.y = src.angVel.y; hb.angVel.z = src.angVel.z;
      hb.quat.x = src.quat.x; hb.quat.y = src.quat.y; hb.quat.z = src.quat.z; hb.quat.w = src.quat.w;
      hb.mass = src.mass; hb.invMass = src.invMass;
      hb.inertia.x = src.inertia.x; hb.inertia.y = src.inertia.y; hb.inertia.z = src.inertia.z;
      hb.invInertia.x = src.invInertia.x; hb.invInertia.y = src.invInertia.y; hb.invInertia.z = src.invInertia.z;
      const sim = this._ballSim;
      _predBallBody.pos = sim.pos;
      _predBallBody.vel = sim.vel;
      _predBallBody.angVel = sim.spin;
      // Mode params double as collide opts (physics.js contract; absent
      // `resolve` means resolve) — the same frozen object simulation.js passes,
      // so touch tuning matches the server bit for bit. Radius/mass are
      // mode-invariant (constants contract): the adapter bodies never change.
      const fresh = this._ballSimTick - (this._ownBallContactTick ?? -9) > 1;
      if (collideOBBSphere(hb, this._ownHalf, _predBallBody, BALL.radius, this._ballParams, fresh)) {
        this._ownBallContactTick = this._ballSimTick;
      }
    }
    stepBall(this._ballSim, env, DT); // params resolve from the mode stamped on the state
    this._ballSimTick++;
  }

  // Interpolated/predicted render states at the given (estimated) server time.
  // Returns one reused structure — consume it before the next call.
  renderStates(nowServerTime, ownFrac = 0) {
    // ownFrac: seconds since the last own predict tick (main's accumulator
    // remainder, 0..DT) — the ball extrapolates its remainder; without the same
    // treatment the own hull strobes on the 60 Hz grid (John's 'boat jitter').
    if (!(ownFrac >= 0)) ownFrac = 0; else if (ownFrac > DT) ownFrac = DT;
    const res = this._result;
    const hud = res.hud;

    // own boat: predicted state + decaying smoothing offset
    if (this._own) {
      const or = this._ownRender;
      const state = this._own.state;
      const body = state.body;
      or.pos.set(
        body.pos.x + body.vel.x * ownFrac + this._offPos.x,
        body.pos.y + body.vel.y * ownFrac + this._offPos.y,
        body.pos.z + body.vel.z * ownFrac + this._offPos.z
      );
      or.quat.set(body.quat.x, body.quat.y, body.quat.z, body.quat.w).premultiply(this._offQuat);
      or.vel.set(body.vel.x, body.vel.y, body.vel.z);
      or.boost = state.boost;
      or.supersonic = !!state.supersonic;
      or.surface = state.surface;
      or.flags = flagsFor(state);
      res.own = or;
    } else {
      res.own = null;
    }

    const remotes = this._remotes;
    remotes.length = 0;
    const pool = this._poolList;
    for (let i = 0; i < pool.length; i++) pool[i].active = false;

    if (this._slotCount > 0) {
      const rt = nowServerTime - INTERP_DELAY_S;
      const newestIdx = (this._slotHead - 1 + SNAP_CAP) % SNAP_CAP;
      const newest = this._slots[newestIdx];

      // Bracket rt: a = newest slot with time ≤ rt, b = the one after it.
      let a = null, b = null;
      let idx = newestIdx;
      for (let k = 0; k < this._slotCount; k++) {
        const s = this._slots[idx];
        if (s.time <= rt) { a = s; break; }
        b = s;
        idx = (idx - 1 + SNAP_CAP) % SNAP_CAP;
      }
      if (!a) { a = b; b = null; } // rt precedes the whole buffer → hold the oldest

      let s = 0, g = 0;
      if (b) {
        const span = b.time - a.time;
        s = span > 1e-6 ? (rt - a.time) / span : 1;
        if (s < 0) s = 0; else if (s > 1) s = 1;
      } else {
        g = rt - a.time; // buffer ran dry → extrapolate, capped
        if (g < 0) g = 0; else if (g > MAX_EXTRAP_S) g = MAX_EXTRAP_S;
      }

      // Remotes: roster comes from the newest snap (who exists right now).
      for (let i = 0; i < newest.boatCount; i++) {
        const nb = newest.boats[i];
        if (nb.id === this._ownId) continue;
        const r = this._getRemote(nb.id);
        const da = findBoat(a, nb.id);
        const db = b ? findBoat(b, nb.id) : null;
        if (da && db) {
          lerp3(r.pos, da.pos, db.pos, s);
          lerp3(r.vel, da.vel, db.vel, s);
          _q1.set(da.quat.x, da.quat.y, da.quat.z, da.quat.w);
          _q2.set(db.quat.x, db.quat.y, db.quat.z, db.quat.w);
          r.quat.copy(_q1.slerp(_q2, s));
          r.boost = db.boost;
          r.flags = db.flags;
        } else {
          const src = da || db || nb; // late joiner may miss older slots
          const ex = src === da && !b ? g : 0;
          r.pos.set(
            src.pos.x + src.vel.x * ex,
            src.pos.y + src.vel.y * ex,
            src.pos.z + src.vel.z * ex
          );
          r.vel.set(src.vel.x, src.vel.y, src.vel.z);
          _q1.set(src.quat.x, src.quat.y, src.quat.z, src.quat.w);
          if (ex > 0) {
            const wx = src.angVel.x, wy = src.angVel.y, wz = src.angVel.z;
            const wm = Math.sqrt(wx * wx + wy * wy + wz * wz);
            if (wm > 1e-4) {
              _v1.set(wx / wm, wy / wm, wz / wm);
              _q2.setFromAxisAngle(_v1, wm * ex);
              _q1.premultiply(_q2); // angVel is world-space
            }
          }
          r.quat.copy(_q1);
          r.boost = src.boost;
          r.flags = src.flags;
        }
        r.active = true;
        r.wakeState.surface = (r.flags & BOAT_FLAGS.ON_WATER) !== 0 ? 'water' : 'air';
        remotes.push(r);
      }

      // Ball (V4): predicted to server-now — _reconcileBall seeded the persistent
      // sim from the freshest snapshot; step it the rest of the way here, then
      // render sim + decaying correction offset. Sub-tick remainder rides a linear
      // extrapolation so the ball doesn't strobe on the 60 Hz tick grid under a
      // ≠60 Hz rAF. Frozen phases pin to the newest server ball verbatim (the
      // boats are pinned too — resets teleport everything at once); a base older
      // than MAX_BALL_PRED_TICKS falls back to the interpolated path below.
      const br = this._ballRender;
      let ballSet = false;
      if (this._frozen || this._ballDead) {
        if (newest.hasBall) {
          const nb = newest.ball;
          br.pos.set(nb.pos.x, nb.pos.y, nb.pos.z);
          br.vel.set(nb.vel.x, nb.vel.y, nb.vel.z);
          br.spin.set(nb.spin.x, nb.spin.y, nb.spin.z);
          ballSet = true;
        }
      } else if (this._ballBaseTick >= 0) {
        const target = Math.floor(nowServerTime * TICK_RATE);
        if (target - this._ballBaseTick <= MAX_BALL_PRED_TICKS) {
          while (this._ballSimTick < target) this._ballStep(this._env);
          const sim = this._ballSim;
          const off = this._ballOff;
          let frac = nowServerTime - this._ballSimTick * DT;
          if (frac < 0) frac = 0; else if (frac > DT) frac = DT;
          br.pos.set(
            sim.pos.x + sim.vel.x * frac + off.x,
            sim.pos.y + sim.vel.y * frac + off.y,
            sim.pos.z + sim.vel.z * frac + off.z
          );
          br.vel.set(sim.vel.x, sim.vel.y, sim.vel.z);
          br.spin.set(sim.spin.x, sim.spin.y, sim.spin.z);
          ballSet = true;
        }
      }
      if (!ballSet) {
        // Fallback: hermite between bracketing snaps (pos + vel on the wire ⇒
        // real tangents), extrapolating ≤ MAX_EXTRAP_S when the buffer runs dry.
        const ba = a.hasBall ? a.ball : null;
        const bb = b && b.hasBall ? b.ball : null;
        if (ba && bb) {
          const span = b.time - a.time;
          const s2 = s * s, s3 = s2 * s;
          const h00 = 2 * s3 - 3 * s2 + 1;
          const h10 = s3 - 2 * s2 + s;
          const h01 = -2 * s3 + 3 * s2;
          const h11 = s3 - s2;
          br.pos.set(
            h00 * ba.pos.x + h10 * span * ba.vel.x + h01 * bb.pos.x + h11 * span * bb.vel.x,
            h00 * ba.pos.y + h10 * span * ba.vel.y + h01 * bb.pos.y + h11 * span * bb.vel.y,
            h00 * ba.pos.z + h10 * span * ba.vel.z + h01 * bb.pos.z + h11 * span * bb.vel.z
          );
          lerp3(br.vel, ba.vel, bb.vel, s);
          lerp3(br.spin, ba.spin, bb.spin, s);
        } else if (ba || bb) {
          const src = ba || bb;
          const ex = src === ba && !b ? g : 0;
          br.pos.set(src.pos.x + src.vel.x * ex, src.pos.y + src.vel.y * ex, src.pos.z + src.vel.z * ex);
          br.vel.set(src.vel.x, src.vel.y, src.vel.z);
          br.spin.set(src.spin.x, src.spin.y, src.spin.z);
        }
      }

      res.padMask = newest.padMask;
      hud.padMask = newest.padMask;
      hud.phase = newest.phase;
      hud.count = newest.count;
      hud.clock = newest.clock;
      hud.score[0] = newest.score0;
      hud.score[1] = newest.score1;
    }

    hud.ping = this.net && typeof this.net.rttMs === 'number' ? this.net.rttMs : 0;
    hud.boost = res.own ? res.own.boost : 0;
    hud.flags = res.own ? res.own.flags : 0;
    return res;
  }

  // --- internals ---------------------------------------------------------

  _applyWaves(seed, intensity) {
    if (seed === undefined || seed === null) seed = this._waveSeed;
    if (intensity === undefined || intensity === null) intensity = this._waveIntensity;
    if (seed === this._waveSeed && intensity === this._waveIntensity && this.waves) return;
    this._waveSeed = seed;
    this._waveIntensity = intensity;
    this.waves = createWaveField(seed, intensity);
    this._env.waves = this.waves;
    this._ballEnvQuiet.waves = this.waves;
  }

  // V4 ball modes: stamp the mode on the predicted ball state (stepBall
  // resolves its params from state.mode — the server sim does the identical
  // stamp) and hold the frozen shared params object for collideOBBSphere.
  // Unknown/absent modes (older server, mid-rollout echo) coerce to
  // DEFAULT_BALL_MODE via resolveBallMode — the same default and the same
  // resolution rooms.js applies, so prediction and server step the same
  // numbers.
  _applyBallMode(mode) {
    mode = resolveBallMode(mode);
    if (mode === this._ballMode) return;
    this._ballMode = mode;
    this._ballParams = getBallParams(mode);
    this._ballSim.mode = mode;
  }

  _applyPlayers(players) {
    for (let i = 0; i < players.length; i++) {
      const p = players[i];
      if (!p || p.id === undefined || p.id === null) continue;
      let m = this._meta.get(p.id);
      if (!m) {
        m = { type: 'jetski', team: 0 };
        this._meta.set(p.id, m);
      }
      if (p.boat) m.type = p.boat;
      if (p.team !== undefined) m.team = p.team;
      const r = this._remotePool.get(p.id);
      if (r) {
        r.type = m.type;
        r.team = m.team;
        r.wakeState.type = m.type;
      }
    }
  }

  _getRemote(id) {
    let r = this._remotePool.get(id);
    if (!r) {
      r = {
        id,
        type: 'jetski',
        team: 0,
        pos: new Vector3(),
        quat: new Quaternion(),
        vel: new Vector3(),
        boost: 0,
        flags: 0,
        active: false,
        wakeState: null
      };
      // depositBoatWake reads body.{pos,vel,quat} + surface + type; the Vector3s /
      // Quaternion above expose x,y,z(,w), so the render vectors double as the body.
      r.wakeState = { type: r.type, surface: 'air', body: { pos: r.pos, vel: r.vel, quat: r.quat } };
      const m = this._meta.get(id);
      if (m) {
        r.type = m.type;
        r.team = m.team;
        r.wakeState.type = m.type;
      }
      this._remotePool.set(id, r);
      this._poolList.push(r);
    }
    return r;
  }

  _clearInputs() {
    const entries = this._entries;
    for (let i = 0; i < INPUT_CAP; i++) {
      entries[i].seq = -1;
      entries[i].hasState = false;
    }
    this._latest = null; // NOTE: _seq keeps counting — the server dedups by seq
  }
}

// ---------------------------------------------------------------------------
// V2 §7 additive exports — replay.js re-runs buffered snapshots with the SAME
// interpolation math renderStates uses (lerp3 above; the quat slerp and ball
// hermite are mirrored here verbatim so there is one codepath, zero drift).
// Module-scope temps: callers consume `out` before the next call, same
// convention as the rest of this file. Nothing above this line changed.
// ---------------------------------------------------------------------------

const _sqA = new Quaternion();
const _sqB = new Quaternion();

/** Slerp plain {x,y,z,w} quats a→b by s into `out` (a THREE.Quaternion). */
export function slerpQuat(out, a, b, s) {
  _sqA.set(a.x, a.y, a.z, a.w);
  _sqB.set(b.x, b.y, b.z, b.w);
  return out.copy(_sqA.slerp(_sqB, s));
}

/**
 * Cubic hermite pa→pb with wire velocities as tangents over `span` seconds,
 * sampled at s ∈ [0,1] into `out` (a Vector3) — exactly the ball-path basis
 * used in renderStates.
 */
export function hermite3(out, pa, va, pb, vb, span, s) {
  const s2 = s * s, s3 = s2 * s;
  const h00 = 2 * s3 - 3 * s2 + 1;
  const h10 = s3 - 2 * s2 + s;
  const h01 = -2 * s3 + 3 * s2;
  const h11 = s3 - s2;
  out.set(
    h00 * pa.x + h10 * span * va.x + h01 * pb.x + h11 * span * vb.x,
    h00 * pa.y + h10 * span * va.y + h01 * pb.y + h11 * span * vb.y,
    h00 * pa.z + h10 * span * va.z + h01 * pb.z + h11 * span * vb.z
  );
  return out;
}
