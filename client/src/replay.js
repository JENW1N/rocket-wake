// Rocket Wake — cinematic goal replays (DESIGN-V2 §7; wired by main.js).
//
// A ring buffer holds REPLAY.bufferSeconds of decoded snapshots at the 30 Hz
// snapshot rate — slots are preallocated and values are COPIED in; caller
// objects are never retained. On a goal event the buffered window
// [goalTime − leadInSeconds .. goalTime + 1 s] is re-run at REPLAY.playbackRate
// using the exact lerp/slerp/hermite math prediction uses (imported from
// prediction.js — one codepath, zero drift), under a cinematic camera: a slow
// orbit arc framing the ball-path midpoint that blends — smoothly, no cut —
// down to a low water-level angle for the final second before the ball crosses
// the line.
//
// update(dt, camera) returns true while the replay OWNS the camera; the
// conductor must then skip its chase cam and render boats + ball from
// `replay.frame` (reused structure: { time, boatCount, boats[], ball, hasBall })
// instead of the predictor's states. Exit is prompt: a countdown/kickoff/over
// snapshot phase (or kickoff/matchEnd event) releases the camera immediately
// even mid-timeline — MATCH.goalResetSeconds is only 7 s and rematch edge
// cases can shrink it further. Sparse buffers (late join) shorten the lead-in
// or skip the replay gracefully.
//
// V4 — TRUE water during replays (John: "the replay system doesnt show the
// true water formations at the time"). The live wake field keeps evolving under
// a replay, so rendering it would show present-time water. Instead the replay
// RE-SIMULATES the goal window: a second ring holds snapshots of the LIVE wake
// solver state (one per second, captured in onSnapshot via wake.snapshotInto —
// a pure read; the live field is never mutated here). On goal, the capture
// nearest before the timeline start is restored into a dedicated replay
// WakeField (constructed once), rolled forward to the timeline start, then
// advanced during playback in fixed DT sub-steps of SCALED sim time
// (dt·REPLAY.playbackRate — the water moves at replay speed) while the
// REPLAYED boat states deposit wakes (depositBoatWake stubs mirroring
// prediction.js's wakeState shape) and replayed ball water impacts inject
// splash rings (descent-speed sign change near the surface — the same
// magnitude rule as shared/ballSim.js). The conductor reads `wakeField`
// (null while inactive) and feeds it to water.update + arena.update in place
// of the live field while the replay owns the frame.
// Deps (all optional): { hud, wake: live WakeField to capture from,
// boatTypeFor(id) → BOATS key for deposit stats (falls back to 'speedboat') }.
// Without `wake` the water re-sim is dormant and `wakeField` stays null.
//
// HUD hooks: hud.showReplay(info) / hud.hideReplay() are called when provided,
// else safely no-opped (`hudHooksAvailable` tells the conductor which).
// settings 'replay.enabled' is respected at trigger time AND mid-replay.
// No DOM at module top level; import-safe in plain Node. Zero allocation
// during playback.

import { Vector3, Quaternion } from 'three';
import {
  ARENA, BALL, BOATS, DT, MATCH, REPLAY, SNAPSHOT_RATE, TICK_RATE, WAKE, WATER
} from '../../shared/constants.js';
import { decodeBoat, decodeBall, BOAT_FLAGS } from '../../shared/protocol.js';
import { WakeField } from '../../shared/wake.js';
import { lerp3, slerpQuat, hermite3 } from './prediction.js';
import { settings } from './ui/settings.js';

const CAP = Math.max(4, Math.ceil(REPLAY.bufferSeconds * SNAPSHOT_RATE));
const MAX_BOATS = MATCH.maxPerTeam * 2;
const POST_GOAL_S = REPLAY.postGoalSeconds ?? 1.0; // aftermath included (V4)
const MIN_LEAD_S = 0.4; // need at least this much buffered lead-in to bother
const PATH_SAMPLES = 16; // ball-path probe count for camera framing
// A tick this far below the newest is the server's tick epoch resetting
// (process restart), not reordering — mirror prediction.js's handling.
const EPOCH_RESET_TICKS = 2 * TICK_RATE;

// Cinematic camera tuning.
const ORBIT_RATE = 0.16; // rad/s of real time — slow arc
const ORBIT_R_MIN = 20;
const ORBIT_R_MAX = 62;
const POS_TAU = 0.45; // s, exponential position smoothing
const LOOK_TAU = 0.16; // s, look-target smoothing (tighter: ball stays framed)
const LOW_CAM_Y = 1.15; // final-second lens height — water level, spray in face
const LOW_CAM_BACKOFF = 15; // meters in front of the goal mouth
const LOW_BLEND_START = 0.7; // sim-seconds before the goal the low blend begins
const CAM_MIN_Y = 1.0; // never dunk the lens

const EXIT_PHASES = Object.freeze({ countdown: 1, kickoff: 1, over: 1 });
const EMPTY_ARR = [];

// Wake re-simulation (V4). Captures are 1/s of sim time; the ring spans the
// whole snapshot buffer plus one so a capture always precedes any valid
// timeline start (~10 buffers at REPLAY.bufferSeconds = 9).
const WAKE_SNAP_INTERVAL = 1; // seconds of sim time between live-field captures
const WAKE_SNAPS = Math.max(2, Math.ceil(REPLAY.bufferSeconds / WAKE_SNAP_INTERVAL) + 1);
// Catch-up bound per advanceWake call: the restore→start gap is at most one
// capture interval (+ snapshot jitter); 2× that in DT sub-steps is generous.
// If ever exhausted (pathological stall) the wake clock snaps forward instead
// of death-spiraling — the water holds for a beat rather than stalling frames.
const WAKE_CATCHUP_MAX_STEPS = Math.ceil((2 * WAKE_SNAP_INTERVAL) / DT);
// Replayed ball splash: same magnitude rule as shared/ballSim.js — which we
// cannot call here (the replay has buffered kinematics, not a sim state), so
// the trigger is approximated as "descent ended near the surface". The min
// mirrors ballSim's IMPACT_INJECT_MIN; radius/amount are the identical rule.
const BALL_IMPACT_MIN = 2; // m/s of downward speed — below this, no splash
const BALL_SPLASH_RADIUS = 1.5 * BALL.radius;
// "Near the surface": generous — waves (≤ ~0.4 m) + wake mounds (≤ maxHeight)
// under a floating ball put its center at most ~radius + maxHeight up.
const BALL_NEAR_SURFACE_Y = WATER.level + BALL.radius + WAKE.maxHeight;
// depositBoatWake needs BOATS stats; when the conductor supplies no type
// resolver (or an unknown id) fall back to the archetypal mid-wake hull.
const DEFAULT_WAKE_TYPE = 'speedboat';

// Module-scope temporaries — playback allocates nothing.
const _orbitPos = new Vector3();
const _scorerPos = new Vector3();
const _scorerCam = new Vector3();
const _lowPos = new Vector3();
const _lookOrbit = new Vector3();
const _posTarget = new Vector3();
const _lookTarget = new Vector3();

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function smoothstep(e0, e1, x) {
  const t = clamp((x - e0) / (e1 - e0), 0, 1);
  return t * t * (3 - 2 * t);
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
    phase: ''
  };
}

function makeFrameBoat() {
  return {
    id: -1,
    pos: new Vector3(),
    quat: new Quaternion(),
    vel: new Vector3(),
    boost: 0,
    flags: 0
  };
}

function findBoat(slot, id) {
  const boats = slot.boats;
  for (let i = 0; i < slot.boatCount; i++) {
    if (boats[i].id === id) return boats[i];
  }
  return null;
}

function copy3(dst, src) {
  dst.x = src.x || 0;
  dst.y = src.y || 0;
  dst.z = src.z || 0;
}

// Snapshot boats may arrive wire-form (arrays → decodeBoat) or already decoded
// (objects, e.g. a conductor forwarding its own interp slots) — copy either.
function copyDecodedBoat(dst, src) {
  dst.id = src.id;
  copy3(dst.pos, src.pos);
  dst.quat.x = src.quat.x; dst.quat.y = src.quat.y;
  dst.quat.z = src.quat.z; dst.quat.w = src.quat.w;
  if (src.vel) copy3(dst.vel, src.vel); else { dst.vel.x = 0; dst.vel.y = 0; dst.vel.z = 0; }
  if (src.angVel) copy3(dst.angVel, src.angVel);
  else { dst.angVel.x = 0; dst.angVel.y = 0; dst.angVel.z = 0; }
  dst.boost = src.boost || 0;
  dst.flags = src.flags | 0;
}

export function createReplay({ hud, wake, boatTypeFor, onGoalMoment } = {}) {
  // --- snapshot ring -------------------------------------------------------
  const slots = [];
  for (let i = 0; i < CAP; i++) slots.push(makeSlot());
  let head = 0; // next write index
  let count = 0;
  let lastTick = -1;

  // --- reused playback frame (the conductor renders from this) -------------
  const frame = {
    time: 0,
    boatCount: 0,
    boats: [],
    ball: {
      pos: new Vector3(0, BALL.spawnHeight, 0),
      vel: new Vector3(),
      spin: new Vector3()
    },
    hasBall: false
  };
  for (let i = 0; i < MAX_BOATS; i++) frame.boats.push(makeFrameBoat());

  // --- wake re-simulation state (V4) ----------------------------------------
  // All buffers allocated ONCE here; capture is a memcpy, playback is the same
  // allocation-free solver the live game runs. The live field is only ever
  // READ (snapshotInto) — deposits/steps touch replayWake exclusively, so when
  // the replay ends the live water is exactly what it would have been.
  const liveWake = wake && typeof wake.snapshotInto === 'function' ? wake : null;
  const wakeRing = [];
  let replayWake = null;
  const wakeStubs = []; // boatState-shaped deposit stubs aliasing frame.boats vectors
  if (liveWake) {
    for (let i = 0; i < WAKE_SNAPS; i++) {
      wakeRing.push({ time: -1, buf: WakeField.makeSnapshotBuffer() });
    }
    replayWake = new WakeField();
    for (let i = 0; i < MAX_BOATS; i++) {
      const fb = frame.boats[i];
      // Same shape prediction.js feeds depositBoatWake: body fields ARE the
      // frame boat's live vectors — sampleFrame mutates them, stubs need only
      // type + surface refreshed per sub-step.
      wakeStubs.push({
        type: DEFAULT_WAKE_TYPE,
        surface: 'air',
        body: { pos: fb.pos, quat: fb.quat, vel: fb.vel }
      });
    }
  }
  let wakeHead = 0; // next capture write index
  let wakeCapLastT = -Infinity; // sim time of the newest capture
  let wakeReplayOn = false; // a capture was restored for the active replay
  let wakeTime = 0; // replayWake's sim clock — trails playhead by < DT
  let ballDescVy = 0; // most negative buffered ball vy of the current descent
  let ballTracked = false;

  // --- playback state -------------------------------------------------------
  let active = false;
  let exitRequested = false;
  let firstFrame = false;
  let playhead = 0;
  let startTime = 0;
  let goalTime = 0;
  let endTime = 0;
  let elapsedReal = 0;

  // --- cinematography (computed once per goal) ------------------------------
  const pathMid = new Vector3();
  const goalPos = new Vector3();
  const camPos = new Vector3();
  const camLook = new Vector3();
  let orbitR = 30;
  let orbitH = 10;
  let az0 = 0;
  let orbitDir = 1;
  let lowSideX = 6;
  let goalSignZ = 1;

  const hudShow = hud && typeof hud.showReplay === 'function' ? hud.showReplay.bind(hud) : null;
  const hudHide = hud && typeof hud.hideReplay === 'function' ? hud.hideReplay.bind(hud) : null;
  const info = { kind: 'goal', team: '', scorer: null, scorerName: '', durationS: 0 };

  // --- ring writes -----------------------------------------------------------
  function onSnapshot(snap) {
    if (!snap || typeof snap !== 'object') return;
    // Accept the wire message ({ tick, state }) or an already-flattened decoded
    // snapshot ({ tick, boats, ball, phase }) — values are copied either way.
    const st = snap.state && typeof snap.state === 'object' ? snap.state : snap;
    const tick = (typeof snap.tick === 'number' ? snap.tick : st.tick) | 0;
    const phase = typeof st.phase === 'string' ? st.phase : '';

    // The server moved on to the next kickoff (or the match ended): release the
    // camera at the next update() even if the timeline hasn't finished.
    if (active && EXIT_PHASES[phase] === 1) exitRequested = true;

    if (tick <= lastTick) {
      if (tick > lastTick - EPOCH_RESET_TICKS) return; // duplicate / stale
      head = 0; // server tick epoch reset — restart the buffer at the new epoch
      count = 0;
      if (active) exitRequested = true; // buffered timeline is now meaningless
      if (liveWake) {
        // Wake captures carry the old epoch's timebase — invalidate them too.
        for (let i = 0; i < WAKE_SNAPS; i++) wakeRing[i].time = -1;
        wakeHead = 0;
        wakeCapLastT = -Infinity;
      }
    }
    lastTick = tick;

    const slot = slots[head];
    head = (head + 1) % CAP;
    if (count < CAP) count++;
    slot.tick = tick;
    slot.time = tick / TICK_RATE;
    slot.phase = phase;

    const boats = Array.isArray(st.boats) ? st.boats : EMPTY_ARR;
    const n = Math.min(boats.length, MAX_BOATS);
    let m = 0;
    for (let i = 0; i < n; i++) {
      const b = boats[i];
      if (Array.isArray(b)) decodeBoat(b, slot.boats[m++]);
      else if (b && b.pos && b.quat) copyDecodedBoat(slot.boats[m++], b);
    }
    slot.boatCount = m;

    const ball = st.ball;
    if (Array.isArray(ball)) {
      decodeBall(ball, slot.ball);
      slot.hasBall = true;
    } else if (ball && ball.pos) {
      copy3(slot.ball.pos, ball.pos);
      if (ball.vel) copy3(slot.ball.vel, ball.vel);
      else { slot.ball.vel.x = 0; slot.ball.vel.y = 0; slot.ball.vel.z = 0; }
      if (ball.spin) copy3(slot.ball.spin, ball.spin);
      else { slot.ball.spin.x = 0; slot.ball.spin.y = 0; slot.ball.spin.z = 0; }
      slot.hasBall = true;
    } else {
      slot.hasBall = false;
    }

    // Wake capture cadence rides the snapshot clock (same timebase as slot.time
    // and therefore the playhead): once per WAKE_SNAP_INTERVAL of sim time,
    // memcpy the live solver state into the ring. Pure read of the live field.
    if (liveWake && slot.time - wakeCapLastT >= WAKE_SNAP_INTERVAL - 1e-9) {
      const w = wakeRing[wakeHead];
      liveWake.snapshotInto(w.buf);
      w.time = slot.time;
      wakeHead = (wakeHead + 1) % WAKE_SNAPS;
      wakeCapLastT = slot.time;
    }
  }

  // --- timeline sampling ------------------------------------------------------
  // Fills `frame` at sim time t, clamped to the buffered range (no extrapolation:
  // a replay re-shows recorded truth). Same bracket walk as prediction's
  // renderStates; boats lerp/slerp, ball hermite — via the shared helpers.
  function sampleFrame(t) {
    if (count === 0) {
      frame.boatCount = 0;
      frame.hasBall = false;
      return;
    }
    let a = null;
    let b = null;
    let idx = (head - 1 + CAP) % CAP;
    for (let k = 0; k < count; k++) {
      const s = slots[idx];
      if (s.time <= t) { a = s; break; }
      b = s;
      idx = (idx - 1 + CAP) % CAP;
    }
    if (!a) { a = b; b = null; } // t precedes the whole buffer → hold the oldest

    let s = 0;
    if (b) {
      const span = b.time - a.time;
      s = span > 1e-6 ? (t - a.time) / span : 1;
      if (s < 0) s = 0; else if (s > 1) s = 1;
    }

    frame.time = t;
    let n = 0;
    for (let i = 0; i < a.boatCount; i++) {
      const da = a.boats[i];
      const fb = frame.boats[n];
      const db = b ? findBoat(b, da.id) : null;
      fb.id = da.id;
      if (db) {
        lerp3(fb.pos, da.pos, db.pos, s);
        lerp3(fb.vel, da.vel, db.vel, s);
        slerpQuat(fb.quat, da.quat, db.quat, s);
        fb.boost = db.boost;
        fb.flags = s < 0.5 ? da.flags : db.flags;
      } else {
        fb.pos.set(da.pos.x, da.pos.y, da.pos.z);
        fb.vel.set(da.vel.x, da.vel.y, da.vel.z);
        fb.quat.set(da.quat.x, da.quat.y, da.quat.z, da.quat.w);
        fb.boost = da.boost;
        fb.flags = da.flags;
      }
      n++;
    }
    frame.boatCount = n;

    const ba = a.hasBall ? a.ball : null;
    const bb = b && b.hasBall ? b.ball : null;
    if (ba && bb) {
      hermite3(frame.ball.pos, ba.pos, ba.vel, bb.pos, bb.vel, b.time - a.time, s);
      lerp3(frame.ball.vel, ba.vel, bb.vel, s);
      lerp3(frame.ball.spin, ba.spin, bb.spin, s);
      frame.hasBall = true;
    } else if (ba || bb) {
      const src = ba || bb;
      frame.ball.pos.set(src.pos.x, src.pos.y, src.pos.z);
      frame.ball.vel.set(src.vel.x, src.vel.y, src.vel.z);
      frame.ball.spin.set(src.spin.x, src.spin.y, src.spin.z);
      frame.hasBall = true;
    } else {
      frame.hasBall = false;
    }
  }

  // --- wake re-simulation (V4) ----------------------------------------------------
  // Inject one fixed sub-step's worth of water disturbance from the CURRENT
  // contents of `frame` (sampleFrame must have run for the matching time).
  // Mirrors what the live local field receives: depositBoatWake for every hull
  // (prediction.js) + ball splash rings (stepBall's injection rule). Order —
  // deposits, then step — matches predictor.predictTick.
  function depositReplayWake(h) {
    for (let i = 0; i < frame.boatCount; i++) {
      const fb = frame.boats[i];
      const stub = wakeStubs[i];
      if (boatTypeFor) {
        const bt = boatTypeFor(fb.id);
        stub.type = bt && BOATS[bt] ? bt : DEFAULT_WAKE_TYPE;
      }
      // ON_WATER flag is the server's own surface truth, buffered per snapshot
      // — the exact bit prediction.js uses for remote wakeState.surface.
      stub.surface = (fb.flags & BOAT_FLAGS.ON_WATER) !== 0 ? 'water' : 'air';
      replayWake.depositBoatWake(stub, h);
    }

    // Ball water impact, approximated from buffered kinematics: track the most
    // negative vy of a descent (30 Hz lerped velocities can halve the value at
    // the exact crossing sample, so the crossing pair alone under-reads), and
    // when vy swings non-negative near the surface, ring the water with the
    // full descent speed — amount/radius identical to shared/ballSim.js.
    if (frame.hasBall) {
      const vy = frame.ball.vel.y;
      if (!ballTracked) {
        ballTracked = true;
        ballDescVy = vy < 0 ? vy : 0;
      } else if (vy < 0) {
        if (vy < ballDescVy) ballDescVy = vy;
      } else {
        if (ballDescVy < -BALL_IMPACT_MIN && frame.ball.pos.y < BALL_NEAR_SURFACE_Y) {
          replayWake.inject(
            frame.ball.pos.x,
            frame.ball.pos.z,
            WAKE.injectBallPerSpeed * -ballDescVy,
            BALL_SPLASH_RADIUS
          );
        }
        ballDescVy = 0;
      }
    } else {
      ballTracked = false;
    }
  }

  // Advance replayWake's clock to sim time t in fixed DT sub-steps (CFL-exact,
  // deterministic — never a variable-length step). Playback calls this with the
  // playhead, which moves at dt·REPLAY.playbackRate: the water runs at replay
  // speed. Kinematics are sampled at each sub-step's own time; the caller
  // re-samples `frame` at the render playhead afterwards. If the restored
  // capture postdates t (freak sparse buffer), the field simply holds until the
  // playhead catches up.
  function advanceWake(t) {
    let guard = WAKE_CATCHUP_MAX_STEPS;
    while (t - wakeTime >= DT) {
      if (guard-- <= 0) {
        wakeTime = t; // hold the water rather than stall the frame (see const)
        break;
      }
      sampleFrame(wakeTime + DT);
      depositReplayWake(DT);
      replayWake.step(DT);
      wakeTime += DT;
    }
  }

  // --- goal trigger --------------------------------------------------------------
  function onEvent(evt) {
    if (!evt) return;
    if (evt.kind === 'kickoff' || evt.kind === 'matchEnd') {
      pendingEvt = null;
      if (active) exitRequested = true;
      if (!active) return;
      return;
    }
    if (evt.kind !== 'goal') return;
    if (!settings.get('replay.enabled')) return;
    if (count < 2) return; // nothing meaningful buffered (joined seconds ago)
    // Live beat first (John): the goal explosion plays in the world for
    // entryDelaySeconds, THEN the letterbox cut. The buffer keeps recording
    // through the delay, so the aftermath is IN the replay too.
    pendingEvt = evt;
    pendingDelay = REPLAY.entryDelaySeconds;
    // V9 (John: ball still in the net during replays): stamp the goal moment
    // NOW — by cut time the buffer has 1.3 s of aftermath and 'newest' would
    // put goalTime after the celebration started.
    pendingGoalTime = count > 0 ? slots[(head - 1 + CAP) % CAP].time : 0;
    return;
  }

  let pendingEvt = null;
  let pendingDelay = 0;
  let pendingGoalTime = 0;
  let goalEvt = null;     // V7.7: the buffered goal event — re-fires its explosion in-replay
  let goalFxFired = false;
  function startFromGoal(evt, goalMoment = 0) {

    // The goal event landed right after the goal-tick snapshot — goalMoment was
    // stamped at event arrival (V9). Fall back to newest only if it's missing.
    const newest = slots[(head - 1 + CAP) % CAP];
    const oldest = slots[(head - count + CAP) % CAP];
    goalEvt = evt;
    goalFxFired = false;
    goalTime = goalMoment > 0 ? goalMoment : newest.time;
    startTime = goalTime - REPLAY.leadInSeconds;
    if (startTime < oldest.time) startTime = oldest.time; // sparse buffer: shorter lead-in
    if (goalTime - startTime < MIN_LEAD_S) return; // too sparse to be worth a cinematic
    endTime = goalTime + POST_GOAL_S;
    playhead = startTime;
    elapsedReal = 0;

    // Which goal mouth: evt.team is the SCORING team — orange scores into blue's
    // net at z = −halfLength (DESIGN §6 checkGoal). evt.pos wins when present.
    goalSignZ = evt.team === 'orange' ? -1 : 1;
    if (evt.pos && typeof evt.pos.z === 'number') {
      goalPos.set(evt.pos.x || 0, typeof evt.pos.y === 'number' ? evt.pos.y : 2, evt.pos.z);
      goalSignZ = evt.pos.z < 0 ? -1 : 1;
    } else {
      goalPos.set(0, ARENA.goal.height * 0.4, goalSignZ * ARENA.halfLength);
    }

    // Frame the play: probe the buffered ball path, take its bounding-box center
    // as the orbit pivot and its spread as the orbit radius driver.
    let minX = Infinity, maxX = -Infinity;
    let minY = Infinity, maxY = -Infinity;
    let minZ = Infinity, maxZ = -Infinity;
    let found = 0;
    for (let k = 0; k < PATH_SAMPLES; k++) {
      const t = startTime + ((goalTime - startTime) * k) / (PATH_SAMPLES - 1);
      sampleFrame(t);
      if (!frame.hasBall) continue;
      const p = frame.ball.pos;
      if (p.x < minX) minX = p.x;
      if (p.x > maxX) maxX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.y > maxY) maxY = p.y;
      if (p.z < minZ) minZ = p.z;
      if (p.z > maxZ) maxZ = p.z;
      found++;
    }
    if (found > 0) {
      pathMid.set((minX + maxX) * 0.5, Math.max(1, (minY + maxY) * 0.5), (minZ + maxZ) * 0.5);
    } else {
      // No ball in the buffer at all (freak late join) — pivot between the goal
      // and midfield so the arc still shows the right end of the arena.
      pathMid.set(goalPos.x * 0.5, 2, goalPos.z * 0.6);
      minX = maxX = pathMid.x;
      minZ = maxZ = pathMid.z;
    }
    const spread = Math.max(maxX - minX, maxZ - minZ) * 0.5;
    orbitR = clamp(spread * 1.6 + 16, ORBIT_R_MIN, ORBIT_R_MAX);
    orbitH = clamp(7 + spread * 0.3, 7, 15);
    // Start the arc on the far side of the play from the goal (goal visible past
    // the ball), swinging toward field center; the final-second low lens offsets
    // to the emptier flank so the ball reads against the net.
    az0 = Math.atan2(pathMid.x - goalPos.x, pathMid.z - goalPos.z);
    orbitDir = pathMid.x > 1 ? -1 : 1;
    const bx = newest.hasBall ? newest.ball.pos.x : 0;
    lowSideX = bx >= 0 ? -6 : 6;

    info.team = typeof evt.team === 'string' ? evt.team : '';
    info.scorer = evt.scorer !== undefined ? evt.scorer : null;
    info.scorerName = typeof evt.scorerName === 'string' ? evt.scorerName : '';
    info.durationS = (endTime - startTime) / REPLAY.playbackRate;

    // Wake re-sim (V4): restore the capture nearest BEFORE the timeline start
    // (falling back to the oldest one — it can only postdate startTime on a
    // freak sparse buffer; advanceWake then holds until the playhead arrives),
    // and roll the water forward to startTime with replayed deposits so the
    // first replay frame already shows goal-time formations.
    wakeReplayOn = false;
    ballTracked = false;
    if (liveWake) {
      let pick = null;
      let oldestCap = null;
      for (let i = 0; i < WAKE_SNAPS; i++) {
        const w = wakeRing[i];
        if (w.time < 0) continue;
        if (!oldestCap || w.time < oldestCap.time) oldestCap = w;
        if (w.time <= startTime + 1e-9 && (!pick || w.time > pick.time)) pick = w;
      }
      if (!pick) pick = oldestCap;
      if (pick) {
        replayWake.restoreFrom(pick.buf);
        wakeTime = pick.time;
        wakeReplayOn = true;
        advanceWake(startTime); // ≤ one capture interval of fixed sub-steps
      }
    }

    active = true;
    exitRequested = false;
    firstFrame = true;
    if (hudShow) hudShow(info); // letterbox + REPLAY badge + scorer
  }

  function deactivate() {
    active = false;
    exitRequested = false;
    wakeReplayOn = false; // wakeField getter goes null; live water was never touched
    if (hudHide) hudHide();
  }

  // --- camera ---------------------------------------------------------------------
  function placeCamera(dt, camera) {
    const bp = frame.hasBall ? frame.ball.pos : pathMid;

    // Slow orbit arc around the ball-path midpoint.
    const az = az0 + ORBIT_RATE * elapsedReal * orbitDir;
    _orbitPos.set(
      pathMid.x + Math.sin(az) * orbitR,
      pathMid.y + orbitH,
      pathMid.z + Math.cos(az) * orbitR
    );
    if (_orbitPos.y < 3) _orbitPos.y = 3;
    // Look at the ball weighted toward the pivot so the framing stays wide.
    _lookOrbit.set(
      pathMid.x + (bp.x - pathMid.x) * 0.65,
      pathMid.y + (bp.y - pathMid.y) * 0.65,
      pathMid.z + (bp.z - pathMid.z) * 0.65
    );

    // Final second: glide down to a water-level lens in front of the goal mouth,
    // eyes locked on the ball. Smoothstep blend — no cut.
    const blend = smoothstep(goalTime - LOW_BLEND_START, goalTime, playhead);
    if (blend > 0) {
      const lx = clamp(bp.x * 0.5 + lowSideX, -(ARENA.halfWidth - 5), ARENA.halfWidth - 5);
      _lowPos.set(lx, LOW_CAM_Y, goalPos.z - goalSignZ * LOW_CAM_BACKOFF);
      _posTarget.lerpVectors(_orbitPos, _lowPos, blend);
      _lookTarget.lerpVectors(_lookOrbit, bp, blend);
    } else {
      _posTarget.copy(_orbitPos);
      _lookTarget.copy(_lookOrbit);
    }

    // THE MOMENT (V4, John): as the ball crosses, zoom to the one who scored —
    // tight slow orbit on the scorer's boat through the aftermath.
    const sb = smoothstep(goalTime + 0.05, goalTime + 0.55, playhead); // V9.5: cut to the scorer sooner
    if (sb > 0 && info.scorer != null) {
      let sbBoat = null;
      for (let i = 0; i < frame.boatCount; i++) {
        if (frame.boats[i].id === info.scorer) { sbBoat = frame.boats[i]; break; }
      }
      if (sbBoat) {
        const sa = elapsedReal * 0.45;
        _scorerPos.set(sbBoat.pos.x, sbBoat.pos.y, sbBoat.pos.z);
        _scorerCam.set(
          clamp(_scorerPos.x + Math.cos(sa) * 8.2, -(ARENA.halfWidth - 3), ARENA.halfWidth - 3),
          _scorerPos.y + 2.4,
          clamp(_scorerPos.z + Math.sin(sa) * 8.2, -(ARENA.halfLength - 3), ARENA.halfLength - 3)
        );
        _posTarget.lerp(_scorerCam, sb);
        _scorerPos.y += 0.8;
        _lookTarget.lerp(_scorerPos, sb);
      }
    }

    if (firstFrame) {
      // Entering the replay IS a cut (letterbox slams in with it) — snap once.
      firstFrame = false;
      camPos.copy(_posTarget);
      camLook.copy(_lookTarget);
    } else {
      camPos.lerp(_posTarget, 1 - Math.exp(-dt / POS_TAU));
      camLook.lerp(_lookTarget, 1 - Math.exp(-dt / LOOK_TAU));
    }
    if (camPos.y < CAM_MIN_Y) camPos.y = CAM_MIN_Y;

    camera.position.copy(camPos);
    camera.lookAt(camLook);
    camera.updateMatrixWorld();
  }

  // --- per-frame drive -----------------------------------------------------------
  // Returns true while the replay owns the camera (conductor skips chase cam).
  function update(dt, camera) {
    if (!active && pendingEvt) {
      pendingDelay -= dt;
      if (pendingDelay <= 0) {
        const evt = pendingEvt;
        pendingEvt = null;
        startFromGoal(evt, pendingGoalTime);
      }
    }
    if (!active) return false;
    if (!settings.get('replay.enabled')) exitRequested = true; // toggled off mid-replay
    if (exitRequested) {
      deactivate();
      return false;
    }
    elapsedReal += dt;
    // Speed ramp: near-realtime playback with a slow-mo kiss around the impact.
    const dGoal = Math.abs(playhead - goalTime);
    const slow = 1 - smoothstep(REPLAY.slowMoWindow, REPLAY.slowMoWindow * 2.2, dGoal);
    playhead += dt * (REPLAY.playbackRate + (REPLAY.slowMoRate - REPLAY.playbackRate) * slow);
    if (playhead >= endTime) {
      deactivate(); // timeline finished before the countdown — release cleanly
      return false;
    }
    // Advance the re-simulated water to the playhead (scaled sim time, fixed
    // DT sub-steps) BEFORE the render sample below refills `frame` for drawing.
    if (wakeReplayOn) advanceWake(playhead);
    sampleFrame(playhead);
    // V7.7 (John): from the goal moment on, the ball is GONE from the replay —
    // the detonation is the star of the aftermath, not a ball parked in the net.
    if (playhead >= goalTime) {
      frame.hasBall = false;
      if (!goalFxFired) {
        goalFxFired = true;
        if (onGoalMoment && goalEvt) onGoalMoment(goalEvt); // re-fires the explosion in-replay
      }
    }
    if (camera) placeCamera(dt, camera);
    return true;
  }

  return {
    onSnapshot,
    onEvent,
    update,
    get active() {
      return active;
    },
    /** Interpolated replay world state — valid while active; reused structure. */
    get frame() {
      return frame;
    },
    /**
     * Re-simulated goal-window water (a WakeField advanced at replay speed) —
     * non-null only while a replay with a restored capture is active. The
     * conductor feeds this to water.update + arena.update in place of the live
     * field so the replay shows the water AS IT WAS, not present-time.
     */
    get wakeField() {
      return active && wakeReplayOn ? replayWake : null;
    },
    /** False ⇒ hud lacks showReplay/hideReplay; conductor must letterbox itself. */
    hudHooksAvailable: !!(hudShow && hudHide)
  };
}
