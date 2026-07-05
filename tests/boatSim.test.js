// tests/boatSim.test.js — DESIGN.md §5 movement state machine, checklist item by item (§10),
// plus the DESIGN-V2 §1 steering canon.
//
// Sign conventions under test come straight from shared/boatSim.js's documented frame:
// forward = body +Z, up = +Y (+X is the PORT side — facing +Z, the pilot's right is −X).
// STEERING CANON (V2 §1): steer/yaw +1 (D key) = CLOCKWISE seen from above = negative
// rotation about +up (+Z sweeps toward −X; cross(fwd0, fwd1).y < 0), on surfaces AND in
// the air. Reversing past −0.5 m/s flips the effective steer sign (car-like backing up).
// "Dodge right" (side +1) must kick along body −X — the side steer +1 turns toward.
//
// Stable-surface items run on CALM water (intensity 0 ⇒ height ≡ 0, normal ≡ +Y).
// The determinism replay runs with waves ON — createWaveField(42, 1) — plus a live
// WakeField on each independent run, per the contract.

import { describe, it, expect } from 'vitest';
import { createBoatState, stepBoat } from '../shared/boatSim.js';
import { createWaveField } from '../shared/waves.js';
import { WakeField } from '../shared/wake.js';
import { DT, GRAVITY, MOVE, BOATS, ARENA } from '../shared/constants.js';

const JET = BOATS.jetski;
// Flip window in ticks, derived — never hardcoded (90 at current tuning).
const WINDOW_TICKS = Math.round(MOVE.flipWindow / DT);

const IN = (o = {}) => ({
  throttle: 0, steer: 0, pitch: 0, yaw: 0, roll: 0,
  boost: false, jump: false, slide: false, jumpPressed: false, ...o
});

// Tiny env per the contract: { waves, wake, t, arena } — t is sim seconds, advanced
// by the step helpers below, never wall clock.
function makeEnv(intensity = 0, seed = 42) {
  return { waves: createWaveField(seed, intensity), wake: new WakeField(), t: 0, arena: true };
}

function step(st, env, input = IN()) {
  stepBoat(st, input, env, DT);
  env.t += DT;
  return st;
}

function run(st, env, n, inputFn = () => IN()) {
  for (let i = 0; i < n; i++) step(st, env, inputFn(i));
  return st;
}

// Boat spawned at its exact buoyancy equilibrium (hull-point depth == design draft)
// on calm water, then settled until it is quietly surface-borne. Optional z/x spawn
// offsets give technique tests run-up room clear of the walls and goal mouth.
function settledOnWater(env, type = 'jetski', z = 0, x = 0) {
  const s = BOATS[type];
  const st = createBoatState(type, { x, y: -s.buoyPoints[0][1] - s.draft, z }, 0, 0);
  run(st, env, 240);
  expect(st.onSurface).toBe(true);
  expect(st.surface).toBe('water');
  expect(Math.abs(st.body.vel.y)).toBeLessThan(0.02); // genuinely settled
  return st;
}

// World forward (body +Z) straight from the state quaternion — no three.js needed.
function fwdOf(st) {
  const q = st.body.quat;
  return {
    x: 2 * (q.x * q.z + q.w * q.y),
    y: 2 * (q.y * q.z - q.w * q.x),
    z: 1 - 2 * (q.x * q.x + q.y * q.y)
  };
}
// cross(a, b).y — the canon's turn-direction probe: < 0 ⇔ b is clockwise of a from above.
const crossY = (a, b) => a.z * b.x - a.x * b.z;

// Airborne rig: high above the water so neither buoyancy nor the arena shell touches it.
function airborneState({ y = 15, withFlip = false, hasJump = false } = {}) {
  const st = createBoatState('jetski', { x: 0, y, z: 0 }, 0, 0);
  st.hasJump = hasJump;
  if (withFlip) { st.hasFlip = true; st.flipTimer = MOVE.flipWindow; }
  return st;
}

// Step airborne while pinning altitude/vertical velocity so flip-window timing can be
// measured over spans longer than a ballistic arc. Touches only pos.y / vel.y — the
// state machine itself is never poked.
function coastAloft(st, env, n) {
  for (let i = 0; i < n; i++) {
    step(st, env);
    st.body.pos.y = 15;
    st.body.vel.y = 0;
  }
  return st;
}

// ---------------------------------------------------------------------------
// §5.2 — first jump
// ---------------------------------------------------------------------------

describe('first jump', () => {
  it('fires from a surface: impulse along the surface normal, opens the flip window', () => {
    const env = makeEnv(0);
    const st = settledOnWater(env);
    const v0y = st.body.vel.y;
    step(st, env, IN({ jump: true, jumpPressed: true }));
    // Calm-water normal is exactly +Y: Δv = jumpImpulse + one tick of hold force − gravity.
    const expected = JET.jumpImpulse + (MOVE.jumpHoldAccel - GRAVITY) * DT;
    expect(st.body.vel.y - v0y).toBeCloseTo(expected, 2);
    expect(st.hasJump).toBe(false);
    expect(st.hasFlip).toBe(true);
    expect(st.flipTimer).toBe(MOVE.flipWindow);
    expect(st.onSurface).toBe(false);
    expect(st.surface).toBe('air');
  });

  it('airborne jumpPressed with hasJump but no surface does nothing', () => {
    const env = makeEnv(0);
    const st = airborneState({ hasJump: true });
    step(st, env, IN({ jump: true, jumpPressed: true }));
    expect(st.body.vel.x).toBe(0);
    expect(st.body.vel.z).toBe(0);
    expect(st.body.vel.y).toBeCloseTo(-GRAVITY * DT, 9); // gravity only — no impulse
    expect(st.hasJump).toBe(true);                        // and the jump was NOT consumed
    expect(st.hasFlip).toBe(false);
    expect(st.dodge.active).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// §5.5 — flip window expires at exactly MOVE.flipWindow of airborne time
// ---------------------------------------------------------------------------

describe('flip window', () => {
  it(`is still open after ${WINDOW_TICKS - 1} airborne ticks and usable on tick ${WINDOW_TICKS - 1}`, () => {
    const env = makeEnv(0);
    const st = airborneState({ withFlip: true });
    coastAloft(st, env, WINDOW_TICKS - 1);
    expect(st.hasFlip).toBe(true);
    expect(st.flipTimer).toBeGreaterThan(0);

    // A fresh boat pressed ON airborne tick WINDOW_TICKS−1 still gets the double jump
    // (the timer decrements at the top of the step, so this is the last usable tick).
    const st2 = airborneState({ withFlip: true });
    const env2 = makeEnv(0);
    coastAloft(st2, env2, WINDOW_TICKS - 2);
    step(st2, env2, IN({ jump: true, jumpPressed: true }));
    expect(st2.body.vel.y).toBeCloseTo(MOVE.doubleJumpImpulse - GRAVITY * DT, 9);
    expect(st2.hasFlip).toBe(false);
  });

  it(`is gone after ${WINDOW_TICKS + 3} airborne ticks — a press does nothing`, () => {
    const env = makeEnv(0);
    const st = airborneState({ withFlip: true });
    coastAloft(st, env, WINDOW_TICKS + 3);
    expect(st.hasFlip).toBe(false);
    expect(st.flipTimer).toBe(0);
    step(st, env, IN({ jump: true, jumpPressed: true }));
    expect(st.body.vel.x).toBe(0);
    expect(st.body.vel.z).toBe(0);
    expect(st.body.vel.y).toBeCloseTo(-GRAVITY * DT, 9);
    expect(st.dodge.active).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// §5.1 + §5.9 — wall touch mid-air restores the jump; jumping off restores the flip
// ---------------------------------------------------------------------------

describe('wall touch', () => {
  it('restores the jump after grace contact; jumping off the wall reopens the flip window', () => {
    const env = makeEnv(0);
    const st = airborneState({ y: 12 });          // flip and jump both spent mid-air
    st.hasFlip = false;
    st.flipTimer = 0;
    st.body.pos.x = ARENA.halfWidth - 1.5;        // gliding into the +x wall...
    st.body.vel.x = 6;
    st.body.vel.z = 20;                            // ...fast enough along it to attach (≥ wallDriveMinSpeed)

    let attachedAt = -1;
    for (let i = 0; i < 40 && attachedAt < 0; i++) {
      step(st, env);
      if (st.surface === 'wall' && st.hasJump) attachedAt = i;
    }
    expect(attachedAt).toBeGreaterThanOrEqual(0);  // touch + grace ⇒ hasJump restored
    expect(st.onSurface).toBe(true);

    const vx0 = st.body.vel.x;
    step(st, env, IN({ jump: true, jumpPressed: true }));
    // First jump along the wall normal (−x): a real kick off the wall.
    expect(st.body.vel.x).toBeLessThan(vx0 - 0.8 * JET.jumpImpulse);
    expect(st.hasFlip).toBe(true);                 // flip restored by the wall touch cycle
    expect(st.flipTimer).toBe(MOVE.flipWindow);
    expect(st.hasJump).toBe(false);
    expect(st.surface).toBe('air');
  });
});

// ---------------------------------------------------------------------------
// §5.3 — double jump / dodge / stall
// ---------------------------------------------------------------------------

describe('double jump', () => {
  it('neutral press adds body-up impulse and preserves momentum (vertical NOT zeroed)', () => {
    const env = makeEnv(0);
    const st = airborneState({ withFlip: true });
    st.body.vel.x = 3; st.body.vel.y = -2; st.body.vel.z = 5;
    step(st, env, IN({ jump: true, jumpPressed: true }));
    expect(st.body.vel.x).toBeCloseTo(3, 12);      // horizontal untouched
    expect(st.body.vel.z).toBeCloseTo(5, 12);
    // −2 kept (not zeroed), + impulse along body up (+Y here), − one tick of gravity.
    expect(st.body.vel.y).toBeCloseTo(-2 + MOVE.doubleJumpImpulse - GRAVITY * DT, 9);
    expect(st.hasFlip).toBe(false);
    expect(st.flipTimer).toBe(0);
    expect(st.dodge.active).toBe(false);           // a double jump is not a dodge
  });
});

describe('dodges', () => {
  // INTENTIONAL canon change (V5 §2): the old assertion "dodge zeroes vz" is NOT
  // the RL rule. Researched rule (RocketSim Car.cpp FLIP_Z_DAMP_*, RLUtilities
  // dodge.cc z_damping): vz is untouched at dodge start; during the flip it is
  // damped ×(1−0.35) per 120 Hz tick — upward vz only inside the [0.15, 0.21] s
  // window, downward vz through the whole 0.65 s phase (flips slow a fall).
  it('directional dodge keeps vz at start; the canon damp window then kills it', () => {
    const env = makeEnv(0);
    const st = airborneState({ withFlip: true });
    st.body.vel.y = 7; st.body.vel.z = 12;
    step(st, env, IN({ jump: true, jumpPressed: true, pitch: -1 })); // front dodge
    // No instant zero (FLIP_Z_DAMP_START = 0.15 s): vy just loses one gravity tick.
    expect(st.body.vel.y).toBeCloseTo(7 - GRAVITY * DT, 9);
    // Forward dodge WITH the motion gets no speed bonus (RocketSim
    // FLIP_FORWARD_IMPULSE_MAX_SPEED_SCALE = 1): impulse is the flat base.
    expect(st.body.vel.z).toBeCloseTo(12 + MOVE.dodgeImpulse, 9);
    expect(st.body.vel.x).toBeCloseTo(0, 9);
    expect(st.dodge.active).toBe(true);
    expect(st.dodge.isStall).toBe(false);
    expect(st.hasFlip).toBe(false);
    // Front somersault: spin about body right at the dodge rate.
    expect(st.body.angVel.x).toBeCloseTo(MOVE.dodgeAngVel, 6);

    // Ballistic until the damp window opens at 0.15 s (ticks 1..8 after the dodge).
    run(st, env, 8);
    expect(st.body.vel.y).toBeCloseTo(7 - 9 * GRAVITY * DT, 6);
    // Window [0.15, 0.21) s: ×0.4225 per 60 Hz tick — upward vz ~99.6% gone.
    run(st, env, 5);
    expect(Math.abs(st.body.vel.y)).toBeLessThan(0.5);
    // Downward vz keeps being damped for the rest of the phase: the fall stays
    // arrested while the flip spins (canon "flips slow your fall").
    run(st, env, 20);
    expect(st.dodge.active).toBe(true);
    expect(Math.abs(st.body.vel.y)).toBeLessThan(0.5);
    // Phase over (0.65 s = dodgeDuration): gravity owns the boat again.
    run(st, env, 15);
    expect(st.dodge.active).toBe(false);
    expect(st.body.vel.y).toBeLessThan(-1);
  });

  it('side dodge kicks toward the dodge side — the side steer/yaw +1 turns toward (−X)', () => {
    // Convention anchor (V2 canon): yaw +1 airborne is CLOCKWISE from above, i.e.
    // NEGATIVE rotation about +up (+Z → −X). A steer +1 dodge kicks the same way.
    const env = makeEnv(0);
    const spin = airborneState({});
    step(spin, env, IN({ yaw: 1 }));
    expect(spin.body.angVel.y).toBeLessThan(0);

    const right = airborneState({ withFlip: true });
    step(right, makeEnv(0), IN({ jump: true, jumpPressed: true, steer: 1 }));
    expect(right.body.vel.x).toBeCloseTo(-MOVE.dodgeImpulse, 9);  // pilot's right = body −X
    expect(Math.abs(right.body.vel.z)).toBeLessThan(1e-9);
    // Canon: the impulse is horizontal-only and vz is untouched at dodge start —
    // vy was 0, so only the gravity tick shows.
    expect(right.body.vel.y).toBeCloseTo(-GRAVITY * DT, 9);
    // Barrel roll toward the dodge side: axis = +forward for a right dodge (+Y tips to −X).
    expect(right.body.angVel.z).toBeCloseTo(MOVE.dodgeAngVel, 6);

    const left = airborneState({ withFlip: true });
    step(left, makeEnv(0), IN({ jump: true, jumpPressed: true, yaw: -1 }));
    expect(left.body.vel.x).toBeCloseTo(MOVE.dodgeImpulse, 9);
    expect(left.body.angVel.z).toBeCloseTo(-MOVE.dodgeAngVel, 6);
  });

  it('backflip gets the backDodgeMul impulse boost', () => {
    const env = makeEnv(0);
    const st = airborneState({ withFlip: true });
    step(st, env, IN({ jump: true, jumpPressed: true, pitch: 1 })); // nose-up = back dodge
    expect(st.body.vel.z).toBeCloseTo(-MOVE.dodgeImpulse * MOVE.backDodgeMul, 9);
    expect(st.body.angVel.x).toBeCloseTo(-MOVE.dodgeAngVel, 6);     // reverse somersault
  });

  it('stall (air-roll against the dodge direction) consumes the flip with no impulse', () => {
    const env = makeEnv(0);
    const st = airborneState({ withFlip: true });
    st.body.vel.x = 2; st.body.vel.y = 3; st.body.vel.z = 4;
    step(st, env, IN({ jump: true, jumpPressed: true, yaw: 1, roll: -1 })); // dodge-right + air-roll-left
    expect(st.body.vel.x).toBeCloseTo(2, 12);                 // no linear impulse at all
    expect(st.body.vel.z).toBeCloseTo(4, 12);
    expect(st.body.vel.y).toBeCloseTo(3 - GRAVITY * DT, 9);   // vertical NOT zeroed either
    expect(st.hasFlip).toBe(false);                           // but the flip is spent
    expect(st.dodge.active).toBe(true);
    expect(st.dodge.isStall).toBe(true);
    const w = st.body.angVel;
    // "Tiny torque": nowhere near a real flip spin.
    expect(Math.hypot(w.x, w.y, w.z)).toBeLessThan(MOVE.dodgeAngVel * 0.25);
  });
});

// ---------------------------------------------------------------------------
// §5.3 — no third jump, ever
// ---------------------------------------------------------------------------

describe('no third jump', () => {
  it('after jump + double jump, further presses change nothing', () => {
    const env = makeEnv(0);
    const st = settledOnWater(env);
    step(st, env, IN({ jump: true, jumpPressed: true }));       // 1st: off the water
    run(st, env, 30);                                           // rise well clear
    expect(st.onSurface).toBe(false);
    step(st, env, IN({ jump: true, jumpPressed: true }));       // 2nd: double jump
    expect(st.hasFlip).toBe(false);
    run(st, env, 5);
    const v0 = { x: st.body.vel.x, y: st.body.vel.y, z: st.body.vel.z };
    step(st, env, IN({ jump: true, jumpPressed: true }));       // 3rd press: must be inert
    expect(st.body.vel.x).toBeCloseTo(v0.x, 12);
    expect(st.body.vel.z).toBeCloseTo(v0.z, 12);
    expect(st.body.vel.y).toBeCloseTo(v0.y - GRAVITY * DT, 9);  // gravity only
    expect(st.hasJump).toBe(false);
    expect(st.hasFlip).toBe(false);
    expect(st.dodge.active).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// §5.4 — flip cancel
// ---------------------------------------------------------------------------

describe('flip cancel', () => {
  it('V7.5: opposite pitch STAGGERS the pitch spin down (no one-tick lock), and it resumes on release', () => {
    const env = makeEnv(0);
    const st = airborneState({ withFlip: true });
    step(st, env, IN({ jump: true, jumpPressed: true, pitch: -1 })); // front dodge
    expect(st.body.angVel.x).toBeCloseTo(MOVE.dodgeAngVel, 6);
    step(st, env, IN({ pitch: 1 }));                     // cancel tick 1
    const after1 = Math.abs(st.body.angVel.x);
    expect(after1).toBeGreaterThan(1);                   // NOT an instant lock…
    expect(after1).toBeLessThan(MOVE.dodgeAngVel * 0.6); // …but clearly braking
    for (let i = 0; i < 7; i++) step(st, env, IN({ pitch: 1 }));
    expect(Math.abs(st.body.angVel.x)).toBeLessThan(0.1); // dead after ~8 ticks
    expect(st.dodge.active).toBe(true);                   // dodge itself continues
    // RELEASE inside the phase: the flip torque pulls the spin back (RL resume).
    for (let i = 0; i < 8; i++) step(st, env, IN());
    expect(st.body.angVel.x).toBeGreaterThan(MOVE.dodgeAngVel * 0.8);

    // Control: with no cancel input the dodge spin survives untouched.
    const env2 = makeEnv(0);
    const st2 = airborneState({ withFlip: true });
    step(st2, env2, IN({ jump: true, jumpPressed: true, pitch: -1 }));
    step(st2, env2, IN());
    expect(st2.body.angVel.x).toBeCloseTo(MOVE.dodgeAngVel, 6);
  });
});

// ---------------------------------------------------------------------------
// DESIGN-V5 §2 — RL dodge canon, technique by technique. Researched rules from
// samuelpmish/RLUtilities (src/simulation/car.cc) and ZealanL/RocketSim
// (src/RLConst.h, src/Sim/Car/Car.cpp); see the DODGE CANON block in boatSim.js.
// ---------------------------------------------------------------------------

// World body-up / body-right from the state quaternion (rotation-matrix columns).
function upOf(st) {
  const q = st.body.quat;
  return {
    x: 2 * (q.x * q.y - q.w * q.z),
    y: 1 - 2 * (q.x * q.x + q.z * q.z),
    z: 2 * (q.y * q.z + q.w * q.x)
  };
}
function rightOf(st) {
  const q = st.body.quat;
  return {
    x: 1 - 2 * (q.y * q.y + q.z * q.z),
    y: 2 * (q.x * q.y + q.w * q.z),
    z: 2 * (q.x * q.z - q.w * q.y)
  };
}
const dot3 = (a, b) => a.x * b.x + a.y * b.y + a.z * b.z;

// Canon flip-axis tilt: RL pitches at 224 and rolls at 260 (FLIP_TORQUE_Y/X),
// so an exactly-45° stick flips about atan2(260, 224) ≈ 49.27° off body-right.
const DIAG_AXIS_RAD = Math.atan2(260, 224);

// Air-roll-to-upright controller (deterministic bang-bang with stopping-distance
// braking) — the scripted stand-in for a player holding air-roll to recover.
// Returns the roll input for this tick.
function rollUpright(st) {
  const f = fwdOf(st);
  const u = upOf(st);
  const w = st.body.angVel;
  const uy = u.y;
  const spinF = dot3(w, f); // roll rate about body forward
  if (uy > 0.996 && Math.abs(spinF) < 0.4) return 0; // settled
  const angleToGo = Math.acos(Math.max(-1, Math.min(1, uy)));
  const stopDist = (spinF * spinF) / (2 * 12); // brake margin under jetski roll torque 15
  if (stopDist >= angleToGo) return spinF > 0 ? -1 : 1; // brake before overshooting
  // d(u·Y)/dθ for roll +1 is (f×u)·Y: roll toward upright; kick through the
  // gradient-dead inverted point in a fixed (deterministic) direction.
  const grad = f.z * u.x - f.x * u.z; // (f×u)·Y
  if (Math.abs(grad) < 0.02) return 1;
  return grad > 0 ? 1 : -1;
}

describe('diagonal dodge (RL canon)', () => {
  it('45° stick: diagonal impulse at 45°, flip axis torque-tilted ≈49.3° (within 45°±5°)', () => {
    const env = makeEnv(0);
    const st = airborneState({ withFlip: true });
    // Stick 45° front-right: pitch forward + yaw right, equal magnitude.
    step(st, env, IN({ jump: true, jumpPressed: true, pitch: -1, yaw: 1 }));
    expect(st.dodge.active).toBe(true);
    // Impulse: normalized stick → equal forward/side components, full magnitude,
    // horizontal-only (side +1 kicks −X per the steering canon).
    const c = MOVE.dodgeImpulse * Math.SQRT1_2;
    expect(st.body.vel.z).toBeCloseTo(c, 6);
    expect(st.body.vel.x).toBeCloseTo(-c, 6);
    expect(Math.hypot(st.body.vel.x, st.body.vel.z)).toBeCloseTo(MOVE.dodgeImpulse, 6);
    expect(st.body.vel.y).toBeCloseTo(-GRAVITY * DT, 9); // no vertical impulse
    // Flip axis combines pitch (body right, +X here) and roll (body fwd, +Z)
    // weighted 224:260 — atan2(260,224) = 49.27°, inside the spec's 45°±5°.
    const a = st.dodge.axis;
    const axisDeg = Math.atan2(a.z, a.x) * 180 / Math.PI;
    expect(axisDeg).toBeGreaterThan(40);
    expect(axisDeg).toBeLessThan(50);
    expect(axisDeg).toBeCloseTo(DIAG_AXIS_RAD * 180 / Math.PI, 3);
    // ...and the spin is genuinely combined pitch+roll at the dodge rate.
    expect(st.body.angVel.x).toBeGreaterThan(0);
    expect(st.body.angVel.z).toBeGreaterThan(0);
    expect(Math.hypot(st.body.angVel.x, st.body.angVel.z)).toBeCloseTo(MOVE.dodgeAngVel, 6);
  });

  it('near-cardinal stick snaps: side components < 0.1 after normalize are dropped', () => {
    // RLUtilities car.cc: if (fabs(dodge_dir[i]) < 0.1) dodge_dir[i] = 0 — and
    // the direction is NOT renormalized, so the impulse shortens slightly.
    const env = makeEnv(0);
    const st = airborneState({ withFlip: true });
    step(st, env, IN({ jump: true, jumpPressed: true, pitch: -1, yaw: 0.1 }));
    const dz = 1 / Math.hypot(1, 0.1); // surviving forward component ≈ 0.995
    expect(st.body.vel.x).toBeCloseTo(0, 12);                      // side snapped off
    expect(st.body.vel.z).toBeCloseTo(MOVE.dodgeImpulse * dz, 6);  // un-renormalized
    expect(st.body.angVel.x).toBeCloseTo(MOVE.dodgeAngVel, 6);     // pure front flip
    expect(Math.abs(st.body.angVel.z)).toBeLessThan(1e-9);
  });
});

describe('dodge impulse speed curve (RL canon)', () => {
  // RLUtilities car.cc / RocketSim Car.cpp, s = |forward speed| / max:
  //   with-motion forward:  ×1                      (FORWARD_..._SCALE = 1.0)
  //   side (always):        ×(1 + 0.9·s)            (SIDE_..._SCALE    = 1.9)
  //   against motion:       ×backDodgeMul·(1+1.5·s) (BACKWARD_..._SCALE = 2.5,
  //                          our backDodgeMul stands in for RL's 16/15)
  const SPEED = 20;
  const S = SPEED / MOVE.maxSpeed;
  const rig = (vz) => {
    const st = airborneState({ withFlip: true });
    st.body.vel.z = vz;
    return st;
  };

  it('forward dodge WITH the motion gains nothing with speed (scale 1.0)', () => {
    const still = rig(0);
    step(still, makeEnv(0), IN({ jump: true, jumpPressed: true, pitch: -1 }));
    const moving = rig(SPEED);
    step(moving, makeEnv(0), IN({ jump: true, jumpPressed: true, pitch: -1 }));
    expect(still.body.vel.z).toBeCloseTo(MOVE.dodgeImpulse, 9);
    expect(moving.body.vel.z - SPEED).toBeCloseTo(MOVE.dodgeImpulse, 9); // same gain
  });

  it('side dodge at speed gains the ×(1 + 0.9·s) side curve', () => {
    const st = rig(SPEED);
    step(st, makeEnv(0), IN({ jump: true, jumpPressed: true, steer: 1 }));
    expect(st.body.vel.x).toBeCloseTo(-MOVE.dodgeImpulse * (1 + 0.9 * S), 6);
    expect(st.body.vel.z).toBeCloseTo(SPEED, 6); // forward untouched by a pure side dodge
  });

  it('back dodge against the motion gains ×backDodgeMul·(1 + 1.5·s) — the half-flip brake', () => {
    const st = rig(SPEED);
    step(st, makeEnv(0), IN({ jump: true, jumpPressed: true, pitch: 1 }));
    const kick = MOVE.dodgeImpulse * MOVE.backDodgeMul * (1 + 1.5 * S);
    expect(st.body.vel.z).toBeCloseTo(SPEED - kick, 6);
  });

  it('forward dodge while REVERSING gets the same anti-velocity bonus (canon: the rule is against-motion, not stick-back)', () => {
    const st = rig(-SPEED);
    step(st, makeEnv(0), IN({ jump: true, jumpPressed: true, pitch: -1 }));
    const kick = MOVE.dodgeImpulse * MOVE.backDodgeMul * (1 + 1.5 * S);
    expect(st.body.vel.z).toBeCloseTo(-SPEED + kick, 6);
  });
});

describe('flip cancel — pitch only (RL canon)', () => {
  it('cancelling a diagonal flip kills the pitch spin, the roll/side spin continues', () => {
    const env = makeEnv(0);
    const st = airborneState({ withFlip: true });
    // Diagonal via steer (steer carries no air torque, so the spin is purely
    // the flip's own — same dodge side semantics as yaw per the steering canon).
    step(st, env, IN({ jump: true, jumpPressed: true, pitch: -1, steer: 1 }));
    const rollSpin0 = st.body.angVel.z; // roll part (about body fwd = +Z here)
    expect(st.body.angVel.x).toBeGreaterThan(1);
    expect(rollSpin0).toBeGreaterThan(1);
    for (let i = 0; i < 8; i++) step(st, env, IN({ pitch: 1 })); // hold the cancel (V7.5: staggered)
    // Pitch component dead, roll component alive — asserted about the BODY axes
    // (the frame the canon rule speaks in; the hull rotated meanwhile).
    const w = st.body.angVel;
    expect(Math.abs(dot3(w, rightOf(st)))).toBeLessThan(0.1);           // pitch rate gone
    expect(dot3(w, fwdOf(st))).toBeCloseTo(rollSpin0, 1);               // roll spins on
    expect(st.dodge.active).toBe(true); // the dodge itself continues
  });
});

describe('half-flip (RL canon technique)', () => {
  it('back-dodge → cancel near 180° → air-roll 180° ends forward-facing (≤25°) and upright', () => {
    const env = makeEnv(0);
    const st = airborneState({ withFlip: true });
    // Phase machine mirroring the player inputs (Dignitas half-flip guide):
    // back dodge, let it pitch ~180°, cancel hard, then air-roll to upright.
    let cancelTicks = 0;
    for (let i = 0; i < 180; i++) {
      let input;
      if (i === 0) {
        input = IN({ jump: true, jumpPressed: true, pitch: 1 }); // back dodge
      } else if (cancelTicks === 0 && fwdOf(st).z > -0.88) {
        input = IN(); // ride the backflip to ~28° short of 180° — the V7.5
        // staggered cancel needs lead time, exactly like RL players give it
      } else if (cancelTicks < 8) {
        cancelTicks += 1;
        input = IN({ pitch: -1 }); // flip cancel held: staggered brake
      } else {
        // V7.5: the cancel must stay HELD while the dodge phase lives, or the
        // flip torque resumes — exactly how RL players ride a half-flip (stick
        // held back while air-rolling).
        input = IN({ pitch: st.dodge.active ? -1 : 0, roll: rollUpright(st) });
      }
      step(st, env, input);
      st.body.pos.y = 15; st.body.vel.y = 0; // pinned aloft (see coastAloft)
    }
    const f = fwdOf(st);
    const u = upOf(st);
    const cos25 = Math.cos(25 * Math.PI / 180);
    // Forward-facing for a half-flip = facing the back-dodge travel direction
    // (−Z from a +Z start): the boat turned 180° using half a flip.
    expect(f.z).toBeLessThan(-cos25);
    expect(u.y).toBeGreaterThan(cos25);
    // And it braked/reversed hard along −Z (the back dodge impulse did land).
    expect(st.body.vel.z).toBeLessThan(-MOVE.dodgeImpulse * 0.8);
  });
});

describe('speed flip (RL canon technique)', () => {
  const clamp1 = (v) => Math.max(-1, Math.min(1, v));

  // Post-dodge recovery a player performs on the sticks: brake the residual roll
  // spin, then level roll AND pitch back to planing trim for a clean touchdown.
  // (Pitch input is canon-locked while the flip runs, so the pitch term only
  // bites once the dodge's torque phase ends — exactly like RL.)
  function trim(st) {
    const f = fwdOf(st);
    const u = upOf(st);
    const w = st.body.angVel;
    const spinF = dot3(w, fwdOf(st));
    const noseDownRate = dot3(w, rightOf(st));
    const rollErr = f.z * u.x - f.x * u.z; // (f×u)·Y: + ⇔ roll +1 rights the boat
    return {
      roll: clamp1(4 * rollErr - 0.6 * spinF),
      pitch: clamp1(6 * (0.05 - f.y) + 2.5 * noseDownRate)
    };
  }

  // Diagonal front dodge + instant cancel + roll/pitch recovery, boosting through —
  // must out-run the boost-only control over the same 2 s window, staying low.
  // Course: x=−15 lane (clear of the goal mouth), z from −58 (fits the arena).
  function windowRun(doFlip) {
    const env = makeEnv(0);
    const st = settledOnWater(env, 'jetski', -58, -15);
    // Identical run-up past the throttle cap — the speed-flip regime (an RL
    // speed flip is a from-speed/kickoff technique, not a standstill one).
    run(st, env, 55, () => IN({ throttle: 1, boost: true }));
    const z0 = st.body.pos.z;
    const y0 = st.body.pos.y;
    let maxY = -Infinity;
    for (let i = 0; i < 120; i++) {
      const base = { throttle: 1, boost: true };
      let input;
      if (!doFlip) {
        input = IN(base);
      } else if (i === 0) {
        input = IN({ ...base, jump: true, jumpPressed: true });
      } else if (i === 3) {
        // The speed-flip stick: mostly forward, just enough side (0.3) that the
        // cancelled flip leaves a roll to unwind instead of a nose-plant.
        input = IN({ ...base, jump: true, jumpPressed: true, pitch: -1, yaw: 0.3 });
      } else if (i > 3 && i <= 8) {
        // Instant flip cancel + immediate roll brake.
        const t = trim(st);
        input = IN({ ...base, pitch: 1, roll: t.roll });
      } else if (i > 8) {
        input = IN({ ...base, pitch: trim(st).pitch, roll: trim(st).roll });
      } else {
        input = IN(base);
      }
      step(st, env, input);
      if (st.body.pos.y > maxY) maxY = st.body.pos.y;
    }
    return { gain: st.body.pos.z - z0, rise: maxY - y0, drop: y0 - st.body.pos.y };
  }

  it('beats the boost-only run over 2 s with height loss < 1 m', () => {
    const flip = windowRun(true);
    const drive = windowRun(false);
    expect(flip.gain).toBeGreaterThan(drive.gain);   // net faster than boost-only (~+9 m)
    expect(flip.drop).toBeLessThan(1);               // height loss < 1 m (back on the water)
    expect(flip.rise).toBeLessThan(3);               // stays low — a flip, not an aerial
  });
});

describe('tornado spin (RL canon)', () => {
  it('2 s of air-roll + pitch reaches ≥0.9·maxAngVel on a combined roll+pitch axis and holds it', () => {
    const env = makeEnv(0);
    const st = airborneState({});
    const probe = [];
    for (let i = 0; i < 120; i++) {
      step(st, env, IN({ roll: 1, pitch: -1 })); // corkscrew: air-roll + pitch held
      st.body.pos.y = 15; st.body.vel.y = 0;     // pinned aloft
      if (i === 59 || i === 119) {
        const f = fwdOf(st);
        const u = upOf(st);
        const r = { x: u.y * f.z - u.z * f.y, y: u.z * f.x - u.x * f.z, z: u.x * f.y - u.y * f.x }; // up×fwd = right
        const w = st.body.angVel;
        probe.push({
          mag: Math.hypot(w.x, w.y, w.z),
          pitchPart: Math.abs(dot3(w, r)),
          rollPart: Math.abs(dot3(w, f))
        });
      }
    }
    for (const p of probe) {
      expect(p.mag).toBeGreaterThanOrEqual(0.9 * MOVE.maxAngVel); // at and holding the cap
      expect(p.pitchPart).toBeGreaterThan(0.25 * p.mag);          // genuinely combined axis:
      expect(p.rollPart).toBeGreaterThan(0.25 * p.mag);           // roll AND pitch stacked
    }
  });
});

// ---------------------------------------------------------------------------
// §5.7 — boost is an aerial thrust along body forward + supersonic hysteresis
// ---------------------------------------------------------------------------

describe('boost', () => {
  it('accelerates along body forward while airborne (nose-up aerial climbs)', () => {
    const env = makeEnv(0);
    const st = airborneState({});
    // Pitch the hull 90° nose-up: body forward = world +Y.
    st.body.quat.x = -Math.SQRT1_2; st.body.quat.w = Math.SQRT1_2;
    const b0 = st.boost;
    run(st, env, 30, () => IN({ boost: true }));
    // Thrust beats gravity along +Y; nothing leaks into the old forward (+Z).
    expect(st.body.vel.y).toBeCloseTo(30 * (JET.boostAccel - GRAVITY) * DT, 4);
    expect(Math.abs(st.body.vel.z)).toBeLessThan(1e-6);
    expect(st.boost).toBeCloseTo(b0 - 30 * MOVE.boostConsumption * DT, 6);
    expect(st.boosting).toBe(true);
  });
});

describe('supersonic flag', () => {
  it('latches with hysteresis: on ≥ supersonicSpeed, off only below speed − hysteresis', () => {
    const env = makeEnv(0);
    const st = airborneState({});
    const put = (vx) => {
      st.body.pos.x = 0; st.body.pos.y = 15; st.body.pos.z = 0;
      st.body.vel.x = vx; st.body.vel.y = 0; st.body.vel.z = 0;
    };
    put(MOVE.supersonicSpeed - 1);                                   // fast but sub-threshold
    step(st, env);
    expect(st.supersonic).toBe(false);                               // never latched on
    put(MOVE.supersonicSpeed + 1);
    step(st, env);
    expect(st.supersonic).toBe(true);                                // latched
    put(MOVE.supersonicSpeed - 1);                                   // inside the hysteresis band
    step(st, env);
    expect(st.supersonic).toBe(true);                                // stays latched
    put(MOVE.supersonicSpeed - MOVE.supersonicHysteresis - 0.5);     // below the release point
    step(st, env);
    expect(st.supersonic).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// DESIGN-V2 §1 — steering canon: steer +1 = clockwise from above, car-like reverse
// ---------------------------------------------------------------------------

describe('steering canon (V2 §1)', () => {
  it('forward drive, steer +1 turns CLOCKWISE from above: cross(fwd0, fwd1).y < 0', () => {
    const env = makeEnv(0);
    const st = settledOnWater(env, 'jetski', -55);   // run-up room before the far wall
    let sp = 0;
    for (let i = 0; i < 600 && sp < 15; i++) {       // the §1 probe speed: ~15 m/s
      step(st, env, IN({ throttle: 1 }));
      sp = Math.hypot(st.body.vel.x, st.body.vel.z);
    }
    expect(sp).toBeGreaterThanOrEqual(15);
    const f0 = fwdOf(st);
    run(st, env, 60, () => IN({ throttle: 1, steer: 1 }));  // 1 s of D
    const f1 = fwdOf(st);
    expect(crossY(f0, f1)).toBeLessThan(-0.1);       // nose swung +Z → −X (screen right)
  });

  it('reversing, steer +1 turns COUNTERCLOCKWISE — effective steer flips like a car', () => {
    const env = makeEnv(0);
    const st = settledOnWater(env);
    run(st, env, 180, () => IN({ throttle: -1 }));   // back up well past the −0.5 m/s deadband
    const f0 = fwdOf(st);
    const vF = st.body.vel.x * f0.x + st.body.vel.z * f0.z;
    expect(vF).toBeLessThan(-0.5);                   // genuinely reversing
    run(st, env, 60, () => IN({ throttle: -1, steer: 1 }));
    const f1 = fwdOf(st);
    expect(crossY(f0, f1)).toBeGreaterThan(0.1);     // heading change is CCW while backing
  });

  it('air yaw +1 follows the same convention: negative rotation about +up', () => {
    const env = makeEnv(0);
    const st = airborneState({});
    const f0 = fwdOf(st);
    run(st, env, 30, () => IN({ yaw: 1 }));
    expect(st.body.angVel.y).toBeLessThan(0);        // clockwise spin from above
    const f1 = fwdOf(st);
    expect(crossY(f0, f1)).toBeLessThan(0);          // and the heading actually moved that way
  });

  it('air roll +1 (E, roll-right) tips the masthead toward −X: screen right from chase cam', () => {
    const env = makeEnv(0);
    const st = airborneState({});
    run(st, env, 30, () => IN({ roll: 1 }));
    const q = st.body.quat;
    const upX = 2 * (q.x * q.y - q.w * q.z);           // world-x component of body up
    expect(upX).toBeLessThan(-0.05);                    // tipped to starboard (−X) = rolls right
  });

  it('side dodge kicks toward the side steer +1 turns toward (canon-consistent)', () => {
    // Facing +Z, steer +1 turns the nose toward −X; a steer +1 dodge must kick −X too.
    const st = airborneState({ withFlip: true });
    step(st, makeEnv(0), IN({ jump: true, jumpPressed: true, steer: 1 }));
    expect(st.body.vel.x).toBeLessThan(0);
    expect(Math.abs(st.body.vel.x)).toBeCloseTo(MOVE.dodgeImpulse, 9);
  });
});

// ---------------------------------------------------------------------------
// §5 footer — bit-determinism: two independent 600-tick scripted replays
// ---------------------------------------------------------------------------

describe('determinism', () => {
  // Scripted session exercising the whole machine: driving, powerslides, boost,
  // first jumps, a front dodge, a side dodge, and air-roll — waves ON.
  const press = new Set([120, 152, 300, 330, 480]);
  const script = (tick) => IN({
    throttle: 1,
    steer: Math.floor(tick / 40) % 2 === 0 ? 0.7 : -0.7,
    pitch: tick >= 152 && tick < 168 ? -1 : tick >= 168 && tick < 176 ? 1 : 0,
    yaw: tick >= 330 && tick < 345 ? 1 : 0,
    roll: tick >= 500 && tick < 520 ? -1 : 0,
    boost: tick % 90 < 25,
    slide: tick % 200 < 18,
    jump: press.has(tick) || tick === 121 || tick === 122,
    jumpPressed: press.has(tick)
  });

  function replay() {
    const waves = createWaveField(42, 1);       // waves ON, fixed seed
    const wake = new WakeField();
    const st = createBoatState('speedboat', { x: -6, y: 0.2, z: -12 }, 0.5, 0);
    const env = { waves, wake, t: 0, arena: true };
    for (let tick = 0; tick < 600; tick++) {
      env.t = tick * DT;                        // sim time = tick / TICK_RATE, never wall clock
      stepBoat(st, script(tick), env, DT);
      wake.depositBoatWake(st, DT);
      wake.step(DT);
    }
    return { st, wake };
  }

  it('two independent replays produce EXACTLY equal serialized state', () => {
    const a = replay();
    const b = replay();
    const ja = JSON.stringify(a.st);
    expect(ja).toBe(JSON.stringify(b.st));
    // The wake field the boat fed must be bit-identical too.
    expect(a.wake.data.length).toBe(b.wake.data.length);
    for (let i = 0; i < a.wake.data.length; i++) {
      if (a.wake.data[i] !== b.wake.data[i]) {
        throw new Error(`wake diverged at cell ${i}: ${a.wake.data[i]} vs ${b.wake.data[i]}`);
      }
    }
    // Sanity: the replay stayed finite and in-bounds (JSON.stringify turns NaN into null).
    expect(ja).not.toContain('null');
    expect(Math.abs(a.st.body.pos.x)).toBeLessThanOrEqual(ARENA.halfWidth);
    expect(Math.abs(a.st.body.pos.z)).toBeLessThanOrEqual(ARENA.halfLength + ARENA.goal.depth);
  });
});
