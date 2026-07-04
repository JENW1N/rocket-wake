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
// HUD hooks: hud.showReplay(info) / hud.hideReplay() are called when provided,
// else safely no-opped (`hudHooksAvailable` tells the conductor which).
// settings 'replay.enabled' is respected at trigger time AND mid-replay.
// No DOM at module top level; import-safe in plain Node. Zero allocation
// during playback.

import { Vector3, Quaternion } from 'three';
import { ARENA, BALL, MATCH, REPLAY, SNAPSHOT_RATE, TICK_RATE } from '../../shared/constants.js';
import { decodeBoat, decodeBall } from '../../shared/protocol.js';
import { lerp3, slerpQuat, hermite3 } from './prediction.js';
import { settings } from './ui/settings.js';

const CAP = Math.max(4, Math.ceil(REPLAY.bufferSeconds * SNAPSHOT_RATE));
const MAX_BOATS = MATCH.maxPerTeam * 2;
const POST_GOAL_S = 1.0; // timeline runs this far past the goal moment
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

// Module-scope temporaries — playback allocates nothing.
const _orbitPos = new Vector3();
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

export function createReplay({ hud } = {}) {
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

  // --- goal trigger --------------------------------------------------------------
  function onEvent(evt) {
    if (!evt) return;
    if (active && (evt.kind === 'kickoff' || evt.kind === 'matchEnd')) {
      exitRequested = true;
      return;
    }
    if (evt.kind !== 'goal') return;
    if (!settings.get('replay.enabled')) return;
    if (count < 2) return; // nothing meaningful buffered (joined seconds ago)

    // The goal event lands right after the goal-tick snapshot: the newest
    // buffered slot IS the goal moment (±one snapshot interval).
    const newest = slots[(head - 1 + CAP) % CAP];
    const oldest = slots[(head - count + CAP) % CAP];
    goalTime = newest.time;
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

    active = true;
    exitRequested = false;
    firstFrame = true;
    if (hudShow) hudShow(info); // letterbox + REPLAY badge + scorer
  }

  function deactivate() {
    active = false;
    exitRequested = false;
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
    if (!active) return false;
    if (!settings.get('replay.enabled')) exitRequested = true; // toggled off mid-replay
    if (exitRequested) {
      deactivate();
      return false;
    }
    elapsedReal += dt;
    playhead += dt * REPLAY.playbackRate;
    if (playhead >= endTime) {
      deactivate(); // timeline finished before the countdown — release cleanly
      return false;
    }
    sampleFrame(playhead);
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
    /** False ⇒ hud lacks showReplay/hideReplay; conductor must letterbox itself. */
    hudHooksAvailable: !!(hudShow && hudHide)
  };
}
