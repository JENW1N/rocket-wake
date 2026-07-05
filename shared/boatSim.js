// Rocket Wake — shared/boatSim.js
// The Rocket League movement state machine adapted to boats (DESIGN.md §5).
// Runs identically on the authoritative server and in client prediction replay:
// bit-deterministic given (state, input, env) — no randomness, no wall clock, no
// object-key iteration in the step path. State is a plain JSON-safe object; all
// vector math goes through module-scope three.js temps so stepBoat never allocates.

import { Vector3, Quaternion } from 'three';
import { GRAVITY, BOATS, MOVE } from './constants.js';
import { makeBody, integrateBody, collideArena } from './physics.js';
import { applyBuoyancy, applyUprightAssist } from './buoyancy.js';

// Sphere radius for arena contact (walls/ceiling/corners): half the largest hitbox
// extent. Precomputed once at module init (identical on both ends).
const COLLISION_RADIUS = {};
for (const type of Object.keys(BOATS)) {
  const h = BOATS[type].hitbox;
  COLLISION_RADIUS[type] = Math.max(h[0], h[1], h[2]) * 0.5;
}

// The contract asks for a "tiny torque" on stalls without naming a constant — derive
// it from dodgeAngVel so it tracks any future dodge retuning.
const STALL_ANGVEL = MOVE.dodgeAngVel * 0.1;
const EPS = 1e-9;
const IDLE_INPUT = 0.05; // below this an axis counts as "no input" for air ang. damping

// ---------------------------------------------------------------------------
// RL DODGE CANON (V5 §2) — researched 2026-07-04. Sources:
//  [1] samuelpmish/RLUtilities, src/simulation/car.cc (Car::air_dodge) — the
//      community-standard reimplementation of the game's dodge step.
//  [2] ZealanL/RocketSim, src/RLConst.h + src/Sim/Car/Car.cpp — constants and
//      update order recovered from the actual game (FLIP_* family).
//  [3] samuelpmish/RLUtilities, src/mechanics/dodge.cc — torque/damp timing.
//  [4] RLBot wiki (github.com/RLBot/RLBot/wiki/Jumping-Physics) — jump/dodge
//      framework; Dignitas "Half Flips: Where, When, and How" + speed-flip
//      guides — technique-level cancel semantics.
// The rules, verbatim from [1]/[2] (RL units: uu/s, CAR_MAX_SPEED = 2300):
//  • Direction: dodge_dir = normalize(vec2(−pitch, yaw)); after normalization
//    any component with |c| < 0.1 snaps to 0 [1]. RocketSim folds roll into the
//    side component (yaw + roll) [2]; we keep roll as a pure air-roll axis
//    because our stall canon (roll held against the dodge side) depends on it.
//  • Impulse: dv = 500 · dodge_dir, applied in the ground plane ONLY (no world
//    vz from the impulse itself). With s = |forward speed| / 2300:
//      backward_dodge = |vf| < 100 ? dir_fwd < 0 : (dir_fwd ≥ 0) != (vf > 0)
//      if backward_dodge: dv_fwd *= (16/15) · (1 + 1.5·s)   [1]  — i.e. dodges
//        AGAINST the current motion get up to 2.5× (RocketSim
//        FLIP_BACKWARD_IMPULSE_MAX_SPEED_SCALE = 2.5, ..._SCALE_X = 16/15 [2]);
//      dv_side *= (1 + 0.9·s) ALWAYS (FLIP_SIDE_..._SCALE = 1.9 at max [2]);
//      dodges WITH the motion get no speed bonus (FLIP_FORWARD_..._SCALE = 1).
//    (DESIGN-V5's "(1 + 0.9·forwardFrac) on forward dodges" guess is thereby
//    corrected: the 0.9 curve belongs to the SIDE component.)
//  • Vertical velocity: NOT zeroed at dodge start. While the flip torque phase
//    runs (0.65 s), vz *= (1 − 0.35)^(120·dt) per tick when
//      elapsed ≥ 0.15 && (vz < 0 || elapsed < 0.21)                        [2]
//    — upward vz is ~99.6% gone by 0.21 s; downward vz keeps being damped for
//    the whole phase, so flipping visibly slows a fall.
//  • Torque: flip torque = (dir_side·260 about fwd, dir_fwd·224 about right)
//    for FLIP_TORQUE_TIME = 0.65 s [2][3] — pitch flips at 224, rolls at 260,
//    so a 45° stick spins about an axis atan2(260, 224) ≈ 49.3° off body-right.
//    Our adaptation keeps the instant-spin model (angVel set to dodgeAngVel on
//    the weighted axis; dodgeDuration = 0.65 s already matches the RL phase).
//  • Pitch lock: pitch input applies no torque during the flip ([1] rpy[1]=0;
//    [2] FLIP_PITCHLOCK_TIME = 1 s) — it only acts as the flip cancel. Our lock
//    lasts the dodge itself (0.65 s); RL's extra ~0.35 s tail is dropped so the
//    replicated state shape stays unchanged.
//  • Flip cancel: pitch opposing the flip's pitch torque scales AWAY only the
//    pitch component (pitchScale = 1 − |pitch| [2]); side/roll spin continues.
//    Back-dodge → cancel → air-roll 180° = half-flip; diagonal dodge + instant
//    cancel + roll = speed flip [4].
// OUR anchors stay the tuning knobs: MOVE.dodgeImpulse ↔ 500 uu/s,
// MOVE.backDodgeMul ↔ 16/15, MOVE.dodgeAngVel/dodgeDuration ↔ torque phase,
// MOVE.maxSpeed ↔ 2300. The constants below carry only the canon RATIOS.
// ---------------------------------------------------------------------------
const DODGE_DIR_SNAP = 0.1;                        // [1] post-normalize component snap
const DODGE_TORQUE_PITCH = 224;                    // [2] FLIP_TORQUE_Y (ratio only)
const DODGE_TORQUE_ROLL = 260;                     // [2] FLIP_TORQUE_X (ratio only)
const DODGE_SIDE_SPEED_SCALE = 0.9;                // [1][2] side: ×(1 + 0.9·s)
const DODGE_BACK_SPEED_SCALE = 1.5;                // [1][2] anti-velocity: ×(1 + 1.5·s)
const DODGE_LOW_SPEED = MOVE.maxSpeed * (100 / 2300); // [1] |vf| < 100 uu/s intent rule
const DODGE_Z_DAMP = 0.35;                         // [2] FLIP_Z_DAMP_120 (per 120 Hz tick)
const FLIP_CANCEL_KEEP = 0.45;  // V7.5: pitch ω kept per 60 Hz tick under full cancel stick
const FLIP_RETORQUE = 20;       // V7.5: s⁻¹ pull back to the flip target when the cancel releases
const DODGE_Z_DAMP_START = 0.15;                   // [2] FLIP_Z_DAMP_START (s into dodge)
const DODGE_Z_DAMP_END = 0.21;                     // [2] FLIP_Z_DAMP_END (upward-kill end)

// Car-like reverse steering (V2 §1): local forward velocity at/below
// −REVERSE_STEER_SPEED fully flips the effective steer sign (back up like a car, not a
// tank); the flip ramps in linearly across [−REVERSE_STEER_SPEED, 0] so the yaw rate
// is continuous and never flaps as vF crosses zero.
const REVERSE_STEER_SPEED = 0.5; // m/s

// Rotation conventions (right-handed; body forward = +Z, up = +Y; note +X is the PORT
// side — facing +Z with +Y up, the pilot's right hand points toward −X):
// ω along body +X pitches the nose DOWN, so pitch input +1 (nose-up, S key) maps to a
// torque of −pitch·airTorque about +X; roll input +1 (roll-right, E key) is +roll about
// +fwd: positive rotation about +Z tips the masthead toward −X = starboard = SCREEN
// RIGHT from the chase cam (verified empirically — the −roll form rolled left).
// STEERING CANON (V2 §1): steer/yaw +1 (D key / stick right) turns the nose toward
// SCREEN RIGHT for the chase camera = CLOCKWISE seen from above = NEGATIVE rotation
// about +up (+Z sweeps toward −X; cross(fwdBefore, fwdAfter).y < 0). This applies to
// the surface (water/wall) yaw rate, the air yaw torque, and the side-dodge direction.
// These signs match client/input.js A=−1/D=+1 — server and client share this exact
// code, so prediction agrees.

const _q = new Quaternion();
const _fwd = new Vector3();
const _up = new Vector3();
const _right = new Vector3();
const _n = new Vector3();
const _t1 = new Vector3();
const _t2 = new Vector3();

function loadAxes(body) {
  const q = body.quat;
  _q.set(q.x, q.y, q.z, q.w);
  _fwd.set(0, 0, 1).applyQuaternion(_q);
  _up.set(0, 1, 0).applyQuaternion(_q);
  _right.set(1, 0, 0).applyQuaternion(_q);
}

// Air angular damping on one body axis when there is no input on it. The dodge axis
// is exempt while a dodge is active — the flip spin must survive the full duration.
function dampIdleAxis(w, axis, inputVal, kd, dodge) {
  if (Math.abs(inputVal) > IDLE_INPUT) return;
  if (dodge.active) {
    const a = dodge.axis;
    if (Math.abs(axis.x * a.x + axis.y * a.y + axis.z * a.z) > 0.5) return;
  }
  const wa = w.x * axis.x + w.y * axis.y + w.z * axis.z;
  w.x -= axis.x * wa * kd;
  w.y -= axis.y * wa * kd;
  w.z -= axis.z * wa * kd;
}

export function createBoatState(type, pos, yawRad, team) {
  const stats = BOATS[type];
  const L = stats.hitbox[0]; // full extents: length(z), width(x), height(y)
  const W = stats.hitbox[1];
  const H = stats.hitbox[2];
  const m = stats.mass;
  const body = makeBody(m, {
    x: (m / 12) * (H * H + L * L),
    y: (m / 12) * (W * W + L * L),
    z: (m / 12) * (W * W + H * H)
  });
  body.pos.x = pos.x; body.pos.y = pos.y; body.pos.z = pos.z;
  const half = yawRad * 0.5;
  body.quat.x = 0; body.quat.y = Math.sin(half); body.quat.z = 0; body.quat.w = Math.cos(half);
  return {
    type, team, body,
    boost: MOVE.boostStart,
    onSurface: false,
    surface: 'air',
    surfaceNormal: { x: 0, y: 1, z: 0 },
    hasJump: true,
    hasFlip: false,
    flipTimer: 0,
    dodge: { active: false, timer: 0, axis: { x: 0, y: 0, z: 0 }, isStall: false },
    jumpHeld: false,
    supersonic: false,
    demolished: false,
    boosting: false,
    // Bookkeeping (JSON-safe, replayed with the rest of the state):
    contactTicks: 0,     // consecutive ticks touching a surface (grace debounce)
    detachTicks: 0,      // post-jump ticks during which surface recapture is suppressed
    jumpHoldTimer: 0,    // remaining hold-force window after a first jump
    jumpBufferTicks: 0,  // ticks a jump edge-press stays live (touchdown buffering)
    waterContact: false, // previous tick's buoyancy onWater
    waterNormal: { x: 0, y: 1, z: 0 },
    wallContact: { has: false, kind: '', nx: 0, ny: 1, nz: 0 } // previous tick's arena hit
  };
}

export function stepBoat(state, input, env, dt) {
  if (state.demolished) return state;
  const body = state.body;
  const stats = BOATS[state.type];
  const dodge = state.dodge;
  // Coerce analog inputs so a missing field can never inject NaN into the state.
  const inThrottle = input.throttle || 0;
  const inSteer = input.steer || 0;
  const inPitch = input.pitch || 0;
  const inYaw = input.yaw || 0;
  const inRoll = input.roll || 0;

  // ---- 1. timers ------------------------------------------------------------
  if (state.detachTicks > 0) state.detachTicks -= 1;
  if (state.jumpHoldTimer > 0) {
    // The hold window survives only while the button stays down (RL rule).
    state.jumpHoldTimer = input.jump ? Math.max(0, state.jumpHoldTimer - dt) : 0;
  }
  if (dodge.active) {
    dodge.timer -= dt;
    if (dodge.timer <= EPS) { dodge.timer = 0; dodge.active = false; dodge.isStall = false; }
  }
  if (!state.onSurface && state.flipTimer > 0) {
    state.flipTimer -= dt; // rule 5: ticks down only while airborne
    if (state.flipTimer <= EPS) { state.flipTimer = 0; state.hasFlip = false; } // flip lost unused
  }

  // ---- 2. surface detect (previous-tick contacts stored in state) ------------
  const wc = state.wallContact;
  const speed0 = Math.hypot(body.vel.x, body.vel.y, body.vel.z);
  const wasOnSurface = state.onSurface;
  let surface = 'air';
  let touching = false;
  if (state.detachTicks === 0) { // jumpDetachTicks: no recapture right after a jump
    if (state.waterContact) {
      touching = true;
      surface = 'water';
      state.surfaceNormal.x = state.waterNormal.x;
      state.surfaceNormal.y = state.waterNormal.y;
      state.surfaceNormal.z = state.waterNormal.z;
    } else if (wc.has) {
      touching = true; // a touch resets jumps even when too slow to attach (rule 1)
      // Attach needs speed (rule 9) and an attachable surface: the goal posts /
      // crossbar are zero-thickness edges — grazing them must bounce, not stick.
      if (wc.kind !== 'post' && speed0 >= MOVE.wallDriveMinSpeed) {
        surface = wc.kind;
        state.surfaceNormal.x = wc.nx;
        state.surfaceNormal.y = wc.ny;
        state.surfaceNormal.z = wc.nz;
      }
    }
  }
  state.surface = surface;
  state.onSurface = surface !== 'air';
  const prevContactTicks = state.contactTicks;
  // Left a surface without jumping (drove off a crest, slid off a wall): flip window
  // opens (rule 2). Keyed on the ATTACHMENT transition, not on contact end — dropping
  // below wallDriveMinSpeed passes through a one-tick "touching but unattached" state
  // where wc.has is still true, and the window must open there or the fall-off-the-
  // wall/ceiling dodge is lost. Gated on grace-level contact so a one-tick buoyancy
  // blip near a crest can't keep refreshing the window mid-air.
  const peeledOff = wasOnSurface && !state.onSurface &&
    state.detachTicks === 0 && prevContactTicks >= MOVE.surfaceGraceTicks;
  // V7.5 (John: stationary backflips died): a hull RISING away from the surface
  // — the jump climb itself, or a wave-top kiss with the nose held high — is not
  // a landing. Grace contact only accumulates when the boat isn't separating, so
  // a phantom two-tick kiss can't hand the jump back and swallow the dodge as a
  // second first-jump.
  const _sn = state.surfaceNormal;
  const separating = body.vel.x * _sn.x + body.vel.y * _sn.y + body.vel.z * _sn.z > 1.0;
  if (touching && !separating) {
    state.contactTicks += 1;
    if (state.contactTicks >= MOVE.surfaceGraceTicks) {
      state.hasJump = true;
      if (!peeledOff) {
        state.hasFlip = false;
        state.flipTimer = 0;
        // V7.5 (John: stationary backflips died): a spinning hull clipping a
        // wave top mid-flip must not eat the dodge — only a SEATED landing
        // (sustained contact) ends the flip phase early.
        if (!dodge.active || state.contactTicks >= MOVE.surfaceGraceTicks * 3) {
          dodge.active = false; dodge.timer = 0; dodge.isStall = false;
        }
      }
    }
  } else {
    state.contactTicks = 0;
  }
  if (peeledOff) {
    state.hasFlip = true;
    state.flipTimer = MOVE.flipWindow;
  }

  // ---- 3. jump / dodge --------------------------------------------------------
  loadAxes(body);

  // Edge-press buffering: a press keeps trying for surfaceGraceTicks extra ticks,
  // so a jump pressed on the landing-detect tick (hasJump not yet restored by the
  // grace) fires the moment it is, instead of being silently eaten. Consumed by
  // whichever branch fires; expires otherwise — never a stored third jump.
  if (input.jumpPressed) {
    state.jumpBufferTicks = MOVE.surfaceGraceTicks + 1;
  } else if (state.jumpBufferTicks > 0) {
    state.jumpBufferTicks -= 1;
  }

  if (state.jumpBufferTicks > 0) {
    if (state.onSurface && state.hasJump) {
      state.jumpBufferTicks = 0;
      // First jump: only ever from a surface, impulse along its normal.
      const n = state.surfaceNormal;
      const j = stats.jumpImpulse;
      body.vel.x += n.x * j; body.vel.y += n.y * j; body.vel.z += n.z * j;
      state.hasJump = false;
      state.jumpHoldTimer = MOVE.jumpHoldTime;
      state.detachTicks = MOVE.jumpDetachTicks; // buoyancy spring must not recapture
      state.hasFlip = true;
      state.flipTimer = MOVE.flipWindow;
      state.onSurface = false;
      state.surface = 'air';
      state.contactTicks = 0;
    } else if (!state.onSurface && state.hasFlip && state.flipTimer > 0) {
      state.jumpBufferTicks = 0;
      const side = Math.abs(inYaw) >= Math.abs(inSteer) ? inYaw : inSteer;
      const stickMag = Math.abs(inPitch) + Math.abs(inYaw) + Math.abs(inRoll) + Math.abs(inSteer);
      const dirMag = Math.hypot(side, inPitch);
      if (stickMag < MOVE.dodgeDeadzone || dirMag < EPS) {
        // Neutral double jump: impulse along body up, momentum otherwise preserved.
        // (dirMag guard: roll-only input has no dodge direction — treated as neutral.)
        body.vel.x += _up.x * MOVE.doubleJumpImpulse;
        body.vel.y += _up.y * MOVE.doubleJumpImpulse;
        body.vel.z += _up.z * MOVE.doubleJumpImpulse;
        state.hasFlip = false;
        state.flipTimer = 0;
      } else if (
        Math.abs(inPitch) < MOVE.dodgeDeadzone &&
        inRoll * side < 0 &&
        Math.abs(inRoll) >= MOVE.dodgeDeadzone &&
        Math.abs(side) >= MOVE.dodgeDeadzone
      ) {
        // Stall: air-roll held against the dodge direction cancels the flip —
        // consumes it, no impulse, just a tiny yaw kick.
        const sk = -side * STALL_ANGVEL;
        body.angVel.x += _up.x * sk;
        body.angVel.y += _up.y * sk;
        body.angVel.z += _up.z * sk;
        dodge.active = true; dodge.isStall = true; dodge.timer = MOVE.dodgeDuration;
        dodge.axis.x = _up.x; dodge.axis.y = _up.y; dodge.axis.z = _up.z;
        state.hasFlip = false;
        state.flipTimer = 0;
      } else {
        // Dodge/flip — RL canon, see the DODGE CANON block above. Local stick
        // direction: dz=+1 is a front flip (pitch pushed forward = −1); dx from
        // yaw|steer, NEGATED per the steering canon: side +1 dodges toward the
        // pilot's right = body −X, the same side steer/yaw +1 turns toward.
        const inv = 1 / dirMag;
        let dx = -side * inv;
        let dz = -inPitch * inv;
        // Canon [1]: post-normalize components under 0.1 snap to zero — a near-
        // cardinal stick gives an exactly cardinal dodge. (dirMag ≥ deadzone
        // keeps the dominant component ≥ 0.7, so both can never snap.)
        if (Math.abs(dx) < DODGE_DIR_SNAP) dx = 0;
        if (Math.abs(dz) < DODGE_DIR_SNAP) dz = 0;
        // Flip axis = up × dir, TORQUE-RATIO weighted: RL pitches at 224 and
        // rolls at 260 [2], so a 45° stick flips about ≈49.3° off body-right —
        // diagonal flips are first-class combined pitch+roll rotations.
        let axP = dz * DODGE_TORQUE_PITCH;  // spin about body right (pitch part)
        let axR = -dx * DODGE_TORQUE_ROLL;  // spin about body fwd  (roll part)
        const axM = Math.hypot(axP, axR);
        axP /= axM; axR /= axM;
        dodge.axis.x = _right.x * axP + _fwd.x * axR;
        dodge.axis.y = _right.y * axP + _fwd.y * axR;
        dodge.axis.z = _right.z * axP + _fwd.z * axR;
        // Canon impulse [1][2]: car-frame components, speed-scaled, then applied
        // in the horizontal plane only. vel.y is NOT zeroed here — the canon vz
        // damp window (below, after the cancel block) handles vertical kill.
        const vFwd = body.vel.x * _fwd.x + body.vel.y * _fwd.y + body.vel.z * _fwd.z;
        const sRatio = Math.min(1, Math.abs(vFwd) / MOVE.maxSpeed);
        // "backward" = dodging AGAINST the current motion (stick-back when near
        // rest): that is the dodge that earns the big anti-velocity multiplier.
        const backDodge = Math.abs(vFwd) < DODGE_LOW_SPEED
          ? dz < 0
          : (dz >= 0) !== (vFwd > 0);
        let iFwd = dz * MOVE.dodgeImpulse;
        if (backDodge) iFwd *= MOVE.backDodgeMul * (1 + DODGE_BACK_SPEED_SCALE * sRatio);
        const iSide = dx * MOVE.dodgeImpulse * (1 + DODGE_SIDE_SPEED_SCALE * sRatio);
        // Project through the body axes to world, keep the horizontal part, and
        // restore the canon magnitude (for an upright boat this is exactly the
        // yaw-plane impulse RL applies; tilted hulls keep the projected heading).
        const wx = _right.x * iSide + _fwd.x * iFwd;
        const wz = _right.z * iSide + _fwd.z * iFwd;
        const wl = Math.hypot(wx, wz);
        if (wl > 1e-6) {
          const mag = Math.hypot(iSide, iFwd);
          body.vel.x += (wx / wl) * mag;
          body.vel.z += (wz / wl) * mag;
        }
        body.angVel.x = dodge.axis.x * MOVE.dodgeAngVel;
        body.angVel.y = dodge.axis.y * MOVE.dodgeAngVel;
        body.angVel.z = dodge.axis.z * MOVE.dodgeAngVel;
        dodge.active = true; dodge.isStall = false; dodge.timer = MOVE.dodgeDuration;
        state.hasFlip = false;
        state.flipTimer = 0;
      }
    }
    // else: nothing available — there is never a third jump.
  }

  // First-jump hold force: extra shove along the launch normal while held.
  if (state.jumpHoldTimer > 0 && input.jump) {
    const n = state.surfaceNormal;
    const a = MOVE.jumpHoldAccel * dt;
    body.vel.x += n.x * a; body.vel.y += n.y * a; body.vel.z += n.z * a;
  }

  // Flip cancel V7.5 (John: "stagger, not lock") — the flip's pitch spin is
  // TORQUE-DRIVEN for the whole 0.65 s phase, like RL:
  //   • opposing pitch input damps the pitch component fast but FINITELY
  //     (≈ halves per 60 Hz tick at full stick — a visible 3–4 tick stagger);
  //   • release the cancel inside the phase and the flip torque pulls the spin
  //     back toward the flip target — RL's cancel/resume, the thing that makes
  //     half-flips, stalls and speed flips controllable.
  // Only the PITCH component is touched: a diagonal flip's roll part spins on.
  if (dodge.active && !dodge.isStall) {
    const targetR = (dodge.axis.x * _right.x + dodge.axis.y * _right.y + dodge.axis.z * _right.z) * MOVE.dodgeAngVel;
    if (Math.abs(targetR) > EPS) {
      const wr = body.angVel.x * _right.x + body.angVel.y * _right.y + body.angVel.z * _right.z;
      const cancel = targetR >= 0 ? inPitch : -inPitch; // > 0 ⇔ input opposes the flip's pitch
      let wrNew;
      if (cancel > 0) {
        wrNew = wr * Math.pow(FLIP_CANCEL_KEEP, dt * 60 * Math.min(1, cancel));
      } else {
        wrNew = wr + (targetR - wr) * Math.min(1, dt * FLIP_RETORQUE);
      }
      const dw = wrNew - wr;
      body.angVel.x += _right.x * dw;
      body.angVel.y += _right.y * dw;
      body.angVel.z += _right.z * dw;
    }
  }

  // RL canon vz rule [2] (RocketSim Car.cpp): a dodge does NOT zero vertical
  // velocity at start. While the flip torque phase runs, vz is exponentially
  // damped — 0.35 per 120 Hz tick — for UPWARD vz only inside the
  // [0.15, 0.21] s window (~99.6% of it gone by 0.21 s), and for DOWNWARD vz
  // through the whole phase, so flipping visibly slows a fall. Stalls are
  // exempt (stall canon: momentum fully preserved). If dodgeDuration is ever
  // retuned below the window the damp simply truncates with the phase.
  if (dodge.active && !dodge.isStall) {
    const elapsed = MOVE.dodgeDuration - dodge.timer;
    if (elapsed >= DODGE_Z_DAMP_START &&
        (body.vel.y < 0 || elapsed < DODGE_Z_DAMP_END)) {
      body.vel.y *= Math.pow(1 - DODGE_Z_DAMP, dt * 120);
    }
  }

  // ---- 4. drive / air forces ----------------------------------------------------
  if (state.onSurface) {
    _n.set(state.surfaceNormal.x, state.surfaceNormal.y, state.surfaceNormal.z);
    // Drive direction: body forward projected onto the surface (wave) plane.
    _t1.copy(_fwd).addScaledVector(_n, -_fwd.dot(_n));
    const fl = _t1.length();
    if (fl > 1e-4) {
      _t1.multiplyScalar(1 / fl);
      const vF = body.vel.x * _t1.x + body.vel.y * _t1.y + body.vel.z * _t1.z;
      // Throttle caps at the boat's own maxSpeed; boost may push past (to MOVE.maxSpeed).
      // V7.5 RL-canon taper: RL's throttle force decays to ~zero approaching top
      // speed (boost is the only way to gain up there) — full shove below 65% of
      // maxSpeed, fading linearly to nothing at 100%. This is what makes the
      // speed flip WORTH doing: its dodge impulse lands where throttle can't push.
      if ((inThrottle > 0 && vF < stats.maxSpeed) ||
          (inThrottle < 0 && vF > -stats.reverseSpeed)) {
        let taper = 1;
        if (inThrottle > 0 && vF > 0) {
          taper = Math.min(1, Math.max(0, (1 - vF / stats.maxSpeed) / 0.35));
        }
        const a = inThrottle * stats.throttleAccel * taper * dt;
        body.vel.x += _t1.x * a; body.vel.y += _t1.y * a; body.vel.z += _t1.z * a;
      }
      // Steering SETS the yaw rate about the surface normal, blended by speed.
      // Canon (V2 §1): steer +1 = clockwise from above = NEGATIVE rotation about the
      // normal. Reversing flips the sign car-style, ramped over the deadband so the
      // rate is continuous through vF = 0 (no flapping).
      const blend = Math.min(1, Math.abs(vF) / stats.maxSpeed);
      const rate = stats.turnRate + (stats.turnRateHighSpeed - stats.turnRate) * blend;
      const steerDir = vF >= 0 ? 1
        : vF <= -REVERSE_STEER_SPEED ? -1
        : 1 + (2 / REVERSE_STEER_SPEED) * vF;
      const wWant = -inSteer * steerDir * rate;
      const wHave = body.angVel.x * _n.x + body.angVel.y * _n.y + body.angVel.z * _n.z;
      const dw = wWant - wHave;
      body.angVel.x += _n.x * dw; body.angVel.y += _n.y * dw; body.angVel.z += _n.z * dw;
      // Lateral grip: exponentially kill sideways velocity in the surface plane;
      // powerslide swaps in the loose slideGrip for drifts.
      _t2.copy(_n).cross(_t1);
      const grip = input.slide ? MOVE.slideGrip : stats.grip;
      const vLat = body.vel.x * _t2.x + body.vel.y * _t2.y + body.vel.z * _t2.z;
      const kill = vLat * (1 - Math.exp(-grip * dt));
      body.vel.x -= _t2.x * kill; body.vel.y -= _t2.y * kill; body.vel.z -= _t2.z * kill;
    }
    if (state.surface !== 'water') {
      // Attached contact is sticky: kill any separating normal velocity (the
      // "suspension" holds the hull on) so the restitution kick from the arena
      // resolver can't peel the boat off between ticks.
      const vSep = body.vel.x * _n.x + body.vel.y * _n.y + body.vel.z * _n.z;
      if (vSep > 0) {
        body.vel.x -= _n.x * vSep;
        body.vel.y -= _n.y * vSep;
        body.vel.z -= _n.z * vSep;
      }
      // Wall/ceiling: gravity is replaced by stick acceleration INTO the surface...
      const s = MOVE.stickAccel * dt;
      body.vel.x -= _n.x * s; body.vel.y -= _n.y * s; body.vel.z -= _n.z * s;
      // ...and a spring torque aligns body-up to the surface normal.
      _t2.copy(_up).cross(_n);
      const at = MOVE.alignTorque * dt;
      body.angVel.x += _t2.x * at; body.angVel.y += _t2.y * at; body.angVel.z += _t2.z * at;
      // Damp the wobble ⊥ to the normal so the alignment spring settles (steering
      // about the normal is preserved).
      const wn = body.angVel.x * _n.x + body.angVel.y * _n.y + body.angVel.z * _n.z;
      const kd = 1 - Math.exp(-MOVE.angDamp * dt);
      body.angVel.x -= (body.angVel.x - _n.x * wn) * kd;
      body.angVel.y -= (body.angVel.y - _n.y * wn) * kd;
      body.angVel.z -= (body.angVel.z - _n.z * wn) * kd;
    }
  } else {
    // Air control (rule 6): body-axis torques, suppressed along the dodge axis.
    // Yaw sign per the steering canon: +1 = clockwise from above (−rotation about up).
    // RL canon pitch lock [1][2]: while a (non-stall) flip runs, pitch input
    // applies NO torque — it only works as the flip cancel above. Yaw and roll
    // stay live (that is how the half-flip's air-roll 180° happens mid-dodge).
    const pitchLocked = dodge.active && !dodge.isStall;
    const tp = pitchLocked ? 0 : -inPitch * stats.airTorque.pitch;
    const ty = -inYaw * stats.airTorque.yaw;
    const tr = inRoll * stats.airTorque.roll;
    let ax = _right.x * tp + _up.x * ty + _fwd.x * tr;
    let ay = _right.y * tp + _up.y * ty + _fwd.y * tr;
    let az = _right.z * tp + _up.z * ty + _fwd.z * tr;
    if (dodge.active) {
      const A = dodge.axis;
      const d = ax * A.x + ay * A.y + az * A.z;
      ax -= A.x * d; ay -= A.y * d; az -= A.z * d;
    }
    body.angVel.x += ax * dt; body.angVel.y += ay * dt; body.angVel.z += az * dt;
    const kd = 1 - Math.exp(-MOVE.angDamp * dt);
    dampIdleAxis(body.angVel, _right, inPitch, kd, dodge);
    dampIdleAxis(body.angVel, _up, inYaw, kd, dodge);
    dampIdleAxis(body.angVel, _fwd, inRoll, kd, dodge);
  }

  // ---- 5. boost (works airborne — that's how aerials happen) ---------------------
  if (input.boost && state.boost > 0) {
    state.boosting = true;
    const a = stats.boostAccel * dt;
    body.vel.x += _fwd.x * a; body.vel.y += _fwd.y * a; body.vel.z += _fwd.z * a;
    state.boost = Math.max(0, state.boost - MOVE.boostConsumption * dt);
  } else {
    state.boosting = false;
    state.boost = Math.min(MOVE.boostMax, state.boost + MOVE.boostRegen * dt);
  }

  // ---- 6. buoyancy (skipped during jump detach so the spring can't recapture) ----
  if (state.detachTicks > 0) {
    state.waterContact = false;
  } else {
    const buoy = applyBuoyancy(body, stats, env.waves, env.wake, env.t, dt);
    state.waterContact = !!buoy.onWater;
    if (buoy.onWater) {
      state.waterNormal.x = buoy.waterNormal.x;
      state.waterNormal.y = buoy.waterNormal.y;
      state.waterNormal.z = buoy.waterNormal.z;
    }
    // V3 bottom-heavy self-righting (John: an upside-down boat "will begin auto
    // correcting itself upright"). WATER ONLY: gated on actual submerged hull
    // points — not buoy.onWater (a capsized hull can float with < 2 points in
    // the contact band and still needs righting) and not state.surface (airborne
    // hulls have submerged === 0, so aerials are untouched). Wall/ceiling
    // attachment is excluded: wall driving aligns body-up to the wall normal via
    // MOVE.alignTorque, and the world-up assist must never fight that spring.
    if (buoy.submerged > 0 && state.surface !== 'wall' && state.surface !== 'ceiling') {
      applyUprightAssist(body, stats, dt);
    }
  }

  // ---- 7. gravity (replaced by stickAccel while wall/ceiling-attached) -----------
  if (state.surface !== 'wall' && state.surface !== 'ceiling') {
    body.vel.y -= GRAVITY * dt;
  }

  // ---- 8. integrate ---------------------------------------------------------------
  integrateBody(body, dt);

  // ---- 9. arena collision — record the contact for next tick's surface detect -----
  if (env.arena !== false) {
    const hit = collideArena(body, COLLISION_RADIUS[state.type]);
    if (hit) {
      wc.has = true;
      // wall | corner | goalBack drive like walls; posts count as a touch (jump
      // reset) but are never attachable — surface detect skips them next tick.
      wc.kind = hit.surface === 'ceiling' ? 'ceiling'
        : hit.surface === 'post' ? 'post'
        : 'wall';
      wc.nx = hit.normal.x; wc.ny = hit.normal.y; wc.nz = hit.normal.z;
    } else {
      wc.has = false;
    }
  } else {
    wc.has = false;
  }

  // ---- 10. clamps + supersonic hysteresis ------------------------------------------
  const v = body.vel;
  let sp = Math.hypot(v.x, v.y, v.z);
  if (sp > MOVE.maxSpeed) {
    const s = MOVE.maxSpeed / sp;
    v.x *= s; v.y *= s; v.z *= s;
    sp = MOVE.maxSpeed;
  }
  const w = body.angVel;
  if (dodge.active) {
    // dodgeAngVel exceeds maxAngVel by design: exempt the dodge-axis spin from the
    // normal cap and clamp only the off-axis component.
    const A = dodge.axis;
    const wa = w.x * A.x + w.y * A.y + w.z * A.z;
    let px = w.x - A.x * wa;
    let py = w.y - A.y * wa;
    let pz = w.z - A.z * wa;
    const pm = Math.hypot(px, py, pz);
    if (pm > MOVE.maxAngVel) {
      const s = MOVE.maxAngVel / pm;
      px *= s; py *= s; pz *= s;
    }
    const waC = Math.max(-MOVE.dodgeAngVel, Math.min(MOVE.dodgeAngVel, wa));
    w.x = px + A.x * waC; w.y = py + A.y * waC; w.z = pz + A.z * waC;
  } else {
    const wm = Math.hypot(w.x, w.y, w.z);
    if (wm > MOVE.maxAngVel) {
      const s = MOVE.maxAngVel / wm;
      w.x *= s; w.y *= s; w.z *= s;
    }
  }
  if (state.supersonic) {
    if (sp < MOVE.supersonicSpeed - MOVE.supersonicHysteresis) state.supersonic = false;
  } else if (sp >= MOVE.supersonicSpeed) {
    state.supersonic = true;
  }
  state.jumpHeld = !!input.jump;
  return state;
}
