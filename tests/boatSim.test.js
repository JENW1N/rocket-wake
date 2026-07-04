// tests/boatSim.test.js — DESIGN.md §5 movement state machine, checklist item by item (§10).
//
// Sign conventions under test come straight from shared/boatSim.js's documented frame:
// forward = body +Z, up = +Y, right = +X; steer/yaw +1 = turn right (positive rotation
// about +up sweeps +Z toward +X). "Dodge right" must therefore kick along body +X.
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
// on calm water, then settled until it is quietly surface-borne.
function settledOnWater(env, type = 'jetski') {
  const s = BOATS[type];
  const st = createBoatState(type, { x: 0, y: -s.buoyPoints[0][1] - s.draft, z: 0 }, 0, 0);
  run(st, env, 240);
  expect(st.onSurface).toBe(true);
  expect(st.surface).toBe('water');
  expect(Math.abs(st.body.vel.y)).toBeLessThan(0.02); // genuinely settled
  return st;
}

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
  it('directional dodge ZEROES vertical velocity, then applies the horizontal impulse', () => {
    const env = makeEnv(0);
    const st = airborneState({ withFlip: true });
    st.body.vel.y = 7; st.body.vel.z = 12;
    step(st, env, IN({ jump: true, jumpPressed: true, pitch: -1 })); // front dodge
    expect(st.body.vel.y).toBeCloseTo(-GRAVITY * DT, 9);  // zeroed at dodge start, then gravity
    expect(st.body.vel.z).toBeCloseTo(12 + MOVE.dodgeImpulse, 9);
    expect(st.body.vel.x).toBeCloseTo(0, 9);
    expect(st.dodge.active).toBe(true);
    expect(st.dodge.isStall).toBe(false);
    expect(st.hasFlip).toBe(false);
    // Front somersault: spin about body right at the dodge rate.
    expect(st.body.angVel.x).toBeCloseTo(MOVE.dodgeAngVel, 6);
  });

  it('side dodge kicks toward the dodge side — +1 is the side yaw +1 turns toward', () => {
    // Convention anchor: yaw +1 airborne is positive rotation about +up (+Z → +X).
    const env = makeEnv(0);
    const spin = airborneState({});
    step(spin, env, IN({ yaw: 1 }));
    expect(spin.body.angVel.y).toBeGreaterThan(0);

    const right = airborneState({ withFlip: true });
    step(right, makeEnv(0), IN({ jump: true, jumpPressed: true, steer: 1 }));
    expect(right.body.vel.x).toBeCloseTo(MOVE.dodgeImpulse, 9);   // toward body +X = right
    expect(Math.abs(right.body.vel.z)).toBeLessThan(1e-9);
    expect(right.body.vel.y).toBeCloseTo(-GRAVITY * DT, 9);       // vertical zeroed here too
    // Barrel roll toward the dodge side: axis = −forward for a right dodge.
    expect(right.body.angVel.z).toBeCloseTo(-MOVE.dodgeAngVel, 6);

    const left = airborneState({ withFlip: true });
    step(left, makeEnv(0), IN({ jump: true, jumpPressed: true, yaw: -1 }));
    expect(left.body.vel.x).toBeCloseTo(-MOVE.dodgeImpulse, 9);
    expect(left.body.angVel.z).toBeCloseTo(MOVE.dodgeAngVel, 6);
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
  it('opposite pitch during a front dodge kills the pitch spin; neutral input keeps it', () => {
    const env = makeEnv(0);
    const st = airborneState({ withFlip: true });
    step(st, env, IN({ jump: true, jumpPressed: true, pitch: -1 })); // front dodge
    expect(st.body.angVel.x).toBeCloseTo(MOVE.dodgeAngVel, 6);
    step(st, env, IN({ pitch: 1 }));                                  // hold opposite pitch
    expect(Math.abs(st.body.angVel.x)).toBeLessThan(1e-6);            // pitch rate killed
    expect(st.dodge.active).toBe(true);                               // dodge itself continues

    // Control: with no cancel input the dodge spin survives untouched.
    const env2 = makeEnv(0);
    const st2 = airborneState({ withFlip: true });
    step(st2, env2, IN({ jump: true, jumpPressed: true, pitch: -1 }));
    step(st2, env2, IN());
    expect(st2.body.angVel.x).toBeCloseTo(MOVE.dodgeAngVel, 6);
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
