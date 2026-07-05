// Rocket Wake V3 — beach-ball contract tests (DESIGN-V2 §3 + John's fix round 2:
// "the ball should never submerge… it should stay above the water at all times
// unless a boat lands on top of it, then at most it should bobble down like 1/3 in",
// "it should visibly spin if I hit it on the right side or the left side", and
// "sometimes the boat noclips through the ball — double check collisions").
// Locks the V3 canon: ride-on-top float equilibrium at restFloatFrac·r, the
// absolute maxPressFrac·r press floor, springy surface bounces, crest skimming
// (unchanged), boat-hit loft, side-swipe spin pickup + Magnus curve, and swept
// (CCD) boat↔ball collision. Everything runs through the real step functions with
// env.t derived from tick counters — no wall clock anywhere.
//
// V4 ball modes: DEFAULT_BALL_MODE is now 'soccer', so every V3 suite below pins
// createBallState('beach') explicitly — the assertions lock BALL (the beach BASE)
// values, which are now mode-dependent defaults. The V3 behavior itself is
// unchanged; only the state creation names its mode. The V4 suites at the bottom
// cover the soccer mode (heavier arc, bouncier walls, higher spin pickup),
// param resolution/caching, and per-mode determinism.

import { describe, it, expect } from 'vitest';
import {
  DT, TICK_RATE, GRAVITY, BALL, BALL_MODES, DEFAULT_BALL_MODE, BOATS, WAKE
} from '../shared/constants.js';
import { createWaveField } from '../shared/waves.js';
import { createBallState, stepBall, resolveBallMode, getBallParams } from '../shared/ballSim.js';
import { makeBody, collideOBBSphere } from '../shared/physics.js';

const calm = createWaveField(42, 0);   // intensity 0 ⇒ surface ≡ 0
const swell = createWaveField(7, 1);   // real ambient waves for the wavy variants

const env = (waves, tick, wake = null) => ({ waves, wake, t: tick / TICK_RATE });

// V3 heights, as center offsets above the local water surface.
const FLOAT_OFF = BALL.restFloatFrac * BALL.radius; // free-float equilibrium center
const PRESS_OFF = BALL.maxPressFrac * BALL.radius;  // absolute press floor (⅓ ball)
const floatY = (surfaceY) => surfaceY + FLOAT_OFF;
const pressY = (surfaceY) => surfaceY + PRESS_OFF;

// Settle a ball on the given water until it floats quietly; returns the tick count used.
function settle(ball, waves, seconds = 4) {
  const ticks = Math.round(seconds * TICK_RATE);
  for (let i = 0; i < ticks; i++) stepBall(ball, env(waves, i), DT);
  return ticks;
}

describe('ballSim V3: rides ON TOP of the water', () => {
  it('free-floats with its center at restFloatFrac·radius above calm water, no jitter', () => {
    const ball = createBallState('beach'); // spawn drop at 3.2 m — the standard entry
    let tick = settle(ball, calm, 6);
    let maxDev = 0;
    let maxVy = 0;
    for (let i = 0; i < 2 * TICK_RATE; i++, tick++) {
      stepBall(ball, env(calm, tick), DT);
      maxDev = Math.max(maxDev, Math.abs(ball.pos.y - floatY(0)));
      maxVy = Math.max(maxVy, Math.abs(ball.vel.y));
    }
    // John's contract: rest float height ≈ restFloatFrac·r within a tenth of a radius.
    expect(maxDev).toBeLessThan(0.1 * BALL.radius);
    // …and the overdamped spring means genuinely parked, not micro-bouncing.
    expect(maxVy).toBeLessThan(0.1);
  });

  it('tracks a moving swell at the same ride height, never near the press floor', () => {
    const ball = createBallState('beach');
    let tick = settle(ball, swell, 6);
    let maxDev = 0;
    for (let i = 0; i < 6 * TICK_RATE; i++, tick++) {
      const t = tick / TICK_RATE;
      stepBall(ball, env(swell, tick), DT);
      // Same surface sample the sim used this tick (same x, z, t ⇒ identical floats).
      const surf = swell.height(ball.pos.x, ball.pos.z, t);
      maxDev = Math.max(maxDev, Math.abs(ball.pos.y - floatY(surf)));
      expect(ball.pos.y).toBeGreaterThan(pressY(surf) + 0.3);
    }
    expect(maxDev).toBeLessThan(0.3); // spring bandwidth ≫ swell frequency
  });
});

describe('ballSim V3: never submerge', () => {
  it('holds the press floor under a forced -40 m/s spike, then resurfaces smoothly', () => {
    const ball = createBallState('beach');
    let tick = settle(ball, calm);
    ball.vel.y = -40; // violent spike, injected straight into the floating state

    const ticks = 5 * TICK_RATE;
    for (let i = 0; i < ticks; i++, tick++) {
      stepBall(ball, env(calm, tick), DT);
      // The V3 contract bound, checked after EVERY step: center never below
      // surface + maxPressFrac·r under ANY force.
      expect(ball.pos.y).toBeGreaterThanOrEqual(pressY(0) - 1e-6);
    }
    // Popped back out and re-parked at the ride height with no lingering bounce.
    expect(Math.abs(ball.pos.y - floatY(0))).toBeLessThan(0.1 * BALL.radius);
    expect(Math.abs(ball.vel.y)).toBeLessThan(0.5);
  });

  it('holds the press floor against the moving wave surface too', () => {
    const ball = createBallState('beach');
    let tick = settle(ball, swell);
    ball.vel.y = -40;
    for (let i = 0; i < 5 * TICK_RATE; i++, tick++) {
      const t = tick / TICK_RATE;
      stepBall(ball, env(swell, tick), DT);
      const surf = swell.height(ball.pos.x, ball.pos.z, t);
      expect(ball.pos.y).toBeGreaterThanOrEqual(pressY(surf) - 1e-6);
    }
  });

  it('boat-press analog: forced below the floor, it clamps and pops back out smoothly', () => {
    const ball = createBallState('beach');
    let tick = settle(ball, calm);
    // A hull positional push can place the center arbitrarily deep pre-step;
    // the step must restore the floor immediately.
    ball.pos.y = pressY(0) - 0.5;
    ball.vel.y = 0;

    stepBall(ball, env(calm, tick), DT);
    tick++;
    expect(ball.pos.y).toBeGreaterThanOrEqual(pressY(0) - 1e-6); // clamp engaged NOW

    let maxY = -Infinity;
    for (let i = 0; i < 2 * TICK_RATE; i++, tick++) {
      stepBall(ball, env(calm, tick), DT);
      expect(ball.pos.y).toBeGreaterThanOrEqual(pressY(0) - 1e-6);
      maxY = Math.max(maxY, ball.pos.y);
    }
    // Smooth pop: overdamped return to the ride height with NO overshoot hop.
    expect(maxY).toBeLessThanOrEqual(floatY(0) + 0.02);
    expect(Math.abs(ball.pos.y - floatY(0))).toBeLessThan(0.05);
  });
});

describe('ballSim V3: springy surface bounce', () => {
  it('a dropped beach ball bounces off the water a couple of times, then settles', () => {
    const ball = createBallState('beach');
    ball.pos.y = 6;
    const bounces = [];
    let prevVy = 0;
    for (let i = 0; i < 6 * TICK_RATE; i++) {
      prevVy = ball.vel.y;
      stepBall(ball, env(calm, i), DT);
      expect(ball.pos.y).toBeGreaterThanOrEqual(pressY(0) - 1e-6);
      if (prevVy < -2 && ball.vel.y > 0.3) {
        bounces.push({ ratio: ball.vel.y / -prevVy, y: ball.pos.y, vy: ball.vel.y });
      }
    }
    expect(bounces.length).toBeGreaterThanOrEqual(2); // "bounces a couple times"
    for (const b of bounces) {
      // Surface restitution ≈ 0.45 (measured against the pre-step fall speed),
      // strictly lossy — and the rebound leaves FROM the surface ride height,
      // the signature of a surface bounce rather than a dig-in-and-pop.
      expect(b.ratio).toBeGreaterThan(0.35);
      expect(b.ratio).toBeLessThan(0.55);
      // V7.6 sub-tick reflection: the rebound leaves FROM the ride height and
      // carries for the tick remainder — at the plane, plus at most vy·DT.
      expect(b.y).toBeGreaterThanOrEqual(floatY(0) - 1e-6);
      expect(b.y).toBeLessThanOrEqual(floatY(0) + b.vy * DT + 1e-6);
    }
    // …and after the bounces die out it parks at the float height.
    expect(Math.abs(ball.pos.y - floatY(0))).toBeLessThan(0.1 * BALL.radius);
  });

  it('gentle arrivals do not bounce — the float spring catches them without overshoot', () => {
    const ball = createBallState('beach');
    ball.pos.y = floatY(0) + 0.15; // impact ≈ 1.7 m/s < the 2 m/s bounce gate
    ball.vel.y = 0;
    let maxYAfterContact = -Infinity;
    let touched = false;
    for (let i = 0; i < 3 * TICK_RATE; i++) {
      stepBall(ball, env(calm, i), DT);
      if (ball.pos.y < floatY(0)) touched = true;
      if (touched) maxYAfterContact = Math.max(maxYAfterContact, ball.pos.y);
    }
    expect(touched).toBe(true);
    expect(maxYAfterContact).toBeLessThanOrEqual(floatY(0) + 0.02); // no rebound hop
    expect(Math.abs(ball.pos.y - floatY(0))).toBeLessThan(0.05);
  });
});

describe('ballSim V2: airborne gravity scale (unchanged)', () => {
  it('applies GRAVITY·gravityScale while airborne', () => {
    const ball = createBallState('beach');
    ball.pos.y = 20; // far above water, zero velocity ⇒ no drag/magnus terms
    stepBall(ball, env(calm, 0), DT);
    expect(ball.vel.y).toBeCloseTo(-GRAVITY * BALL.gravityScale * DT, 12);
  });
});

describe('ballSim V2: crest skim (rule unchanged)', () => {
  // Runs the ball until the water responds (vertical velocity flips upward, or the
  // spring makes contact); returns velocities around that tick plus the position.
  function impact(vel) {
    const ball = createBallState('beach');
    ball.pos.x = 0; ball.pos.y = 2.5; ball.pos.z = -30;
    ball.vel.x = vel.x; ball.vel.y = vel.y; ball.vel.z = vel.z;
    let prevVy = ball.vel.y;
    for (let i = 0; i < 2 * TICK_RATE; i++) {
      stepBall(ball, env(calm, i), DT);
      if (prevVy < 0 && (ball.vel.y >= 0 || ball.pos.y <= floatY(0) + 1e-9)) {
        return { vyBefore: prevVy, vyAfter: ball.vel.y, y: ball.pos.y, ball, tick: i };
      }
      prevVy = ball.vel.y;
    }
    throw new Error('ball never reached the water');
  }

  it('shallow + fast impact skips off the surface with skimRestitution', () => {
    const hit = impact({ x: 0, y: -2, z: 24 }); // ~5° incidence at ~24 m/s
    expect(hit.vyAfter).toBeGreaterThan(0);                    // skipped, not caught
    expect(hit.y).toBeGreaterThanOrEqual(BALL.radius - 1e-6);        // V7.6: on the surface…
    expect(hit.y).toBeLessThanOrEqual(BALL.radius + hit.vyAfter * DT + 1e-6); // …plus the sub-tick carry
    expect(hit.vyAfter).toBeLessThan(-hit.vyBefore);           // no energy gain
    expect(hit.vyAfter).toBeGreaterThan(-hit.vyBefore * 0.3);  // meaningful skip (e ≈ 0.55)
    // Horizontal motion survives the skim (air drag bleeds some speed pre-impact,
    // but the skim response itself must not touch the tangential component).
    expect(Math.abs(hit.ball.vel.z)).toBeGreaterThan(15);
  });

  it('steep impact does not skim — it takes the springy surface bounce instead', () => {
    const hit = impact({ x: 0, y: -14, z: 2 }); // fast but ~82° incidence
    expect(hit.vyAfter).toBeGreaterThan(0);
    expect(hit.y).toBeGreaterThanOrEqual(floatY(0) - 1e-6);          // V7.6 sub-tick carry
    expect(hit.y).toBeLessThanOrEqual(floatY(0) + hit.vyAfter * DT + 1e-6);
    expect(hit.vyAfter).toBeLessThan(-hit.vyBefore * 0.55); // 0.45 surface e, not 0.55 skim
  });

  it('slow shallow impact does not skim — bounce height marks it as a surface bounce', () => {
    const hit = impact({ x: 0, y: -2, z: 8 }); // shallow but ~9 m/s < the 12 m/s skim gate
    expect(hit.y).toBeGreaterThanOrEqual(floatY(0) - 1e-6);          // V7.6 sub-tick carry
    expect(hit.y).toBeLessThanOrEqual(floatY(0) + hit.vyAfter * DT + 1e-6);
    expect(hit.vyAfter).toBeLessThan(-hit.vyBefore * 0.55);
  });
});

describe('ballSim V2: wake splash injection', () => {
  function recordingWake() {
    const calls = [];
    return { calls, sample: () => 0, inject: (x, z, amount, radius) => calls.push({ x, z, amount, radius }) };
  }

  it('injects one ring ∝ vertical impact speed on a hard water impact', () => {
    const wake = recordingWake();
    const ball = createBallState('beach');
    ball.pos.y = 6; // first surface contact at ≈ 8 m/s — well over the threshold
    let vyPrev = 0;
    let impactSpeed = 0;
    for (let i = 0; i < 2 * TICK_RATE; i++) {
      vyPrev = ball.vel.y;
      stepBall(ball, env(calm, i, wake), DT);
      if (impactSpeed === 0 && wake.calls.length > 0) impactSpeed = -vyPrev;
    }
    expect(wake.calls.length).toBeGreaterThanOrEqual(1);
    const first = wake.calls[0];
    expect(first.radius).toBeCloseTo(1.5 * BALL.radius, 9);
    expect(first.x).toBeCloseTo(0, 6);
    expect(first.z).toBeCloseTo(0, 6);
    // amount = injectBallPerSpeed · impact speed; the sim bounces within the impact
    // tick, so compare against the pre-tick downward speed with slack.
    expect(first.amount).toBeGreaterThan(WAKE.injectBallPerSpeed * 2);
    expect(first.amount).toBeLessThanOrEqual(WAKE.injectBallPerSpeed * (impactSpeed + 1));
    expect(first.amount).toBeGreaterThanOrEqual(WAKE.injectBallPerSpeed * (impactSpeed - 1));
  });

  it('does not inject during quiet floating', () => {
    const wake = recordingWake();
    const ball = createBallState('beach');
    const ticks = 10 * TICK_RATE;
    let lateCalls = 0;
    for (let i = 0; i < ticks; i++) {
      const before = wake.calls.length;
      stepBall(ball, env(calm, i, wake), DT);
      if (i >= 2 * TICK_RATE && wake.calls.length > before) lateCalls++;
    }
    expect(lateCalls).toBe(0); // splash on entry bounces only — resting ride is silent
  });

  it('keeps working when env.wake has no inject() (pre-V2 wake field)', () => {
    const legacyWake = { sample: () => 0 }; // deposit-only field, no inject
    const ball = createBallState('beach');
    ball.pos.y = 6;
    for (let i = 0; i < 2 * TICK_RATE; i++) stepBall(ball, env(calm, i, legacyWake), DT);
    expect(Number.isFinite(ball.pos.y)).toBe(true);
    expect(ball.pos.y).toBeGreaterThanOrEqual(pressY(0) - 1e-6);
  });
});

// Shared rig for the boat↔ball physics suites below.
const BALL_I = (2 / 3) * BALL.mass * BALL.radius * BALL.radius; // hollow sphere

function boatBody(stats) {
  return makeBody(stats.mass, {
    x: (stats.mass / 12) * (stats.hitbox[2] ** 2 + stats.hitbox[0] ** 2),
    y: (stats.mass / 12) * (stats.hitbox[1] ** 2 + stats.hitbox[0] ** 2),
    z: (stats.mass / 12) * (stats.hitbox[1] ** 2 + stats.hitbox[2] ** 2)
  });
}
function ballBody() {
  return makeBody(BALL.mass, { x: BALL_I, y: BALL_I, z: BALL_I });
}
function halfOf(stats) {
  return { x: stats.hitbox[1] / 2, y: stats.hitbox[2] / 2, z: stats.hitbox[0] / 2 };
}

describe('physics V7.4: RL-canon touch (psyonix-style ball impulse)', () => {
  const stats = BOATS.speedboat;
  const HALF = halfOf(stats);

  // Boat driving +z into a resting ball ahead; dy raises the ball so the hull
  // strikes BELOW its center (the floating ball's normal situation).
  function hit(boatSpeed, dy = 0, opts) {
    const boat = boatBody(stats);
    boat.vel.z = boatSpeed;
    const ball = ballBody();
    ball.pos.y = dy;
    ball.pos.z = HALF.z + BALL.radius - 0.2; // 0.2 m penetration
    const contact = opts === undefined
      ? collideOBBSphere(boat, HALF, ball, BALL.radius)
      : collideOBBSphere(boat, HALF, ball, BALL.radius, opts);
    return { contact, ball };
  }

  it('dead-center hit drives flat; a hit below the ball center lofts it (geometry, not script)', () => {
    const flat = hit(20, 0);
    expect(flat.contact).not.toBeNull();
    expect(Math.abs(flat.ball.vel.y)).toBeLessThan(0.5);  // no scripted vertical add
    expect(flat.ball.vel.z).toBeGreaterThan(10);          // driven hard downfield
    const lofted = hit(20, HALF.y + 0.55);                // hull catches it under the waistline
    expect(lofted.contact).not.toBeNull();
    expect(lofted.ball.vel.y).toBeGreaterThan(2);         // launched — RL-style geometric loft
    expect(lofted.ball.vel.y).toBeLessThan(lofted.ball.vel.z); // vertical flattened ×0.35: pop, not moonshot
  });

  it('pop scales with closing speed (the s(|Δv|) table)', () => {
    const hard = hit(20, HALF.y + 0.55);
    const soft = hit(8, HALF.y + 0.55);
    expect(hard.ball.vel.y).toBeGreaterThan(soft.ball.vel.y);
    expect(hard.ball.vel.z).toBeGreaterThan(soft.ball.vel.z);
  });

  it('head-on center hit picks up no spin (no slip ⇒ no friction)', () => {
    const { ball } = hit(20);
    expect(Math.hypot(ball.angVel.x, ball.angVel.y, ball.angVel.z)).toBeLessThan(1e-9);
  });
});

describe('physics V3: side-swipe spin pickup', () => {
  const stats = BOATS.speedboat;
  const HALF = halfOf(stats);

  // Ball floating just off the boat's RIGHT (+x) flank, boat swiping past along +z
  // while leaning into it — the tangential slip at the contact is the swipe itself.
  function swipe(swipeSpeed, leanSpeed, opts) {
    const boat = boatBody(stats);
    boat.vel.x = leanSpeed;
    boat.vel.z = swipeSpeed;
    const ball = ballBody();
    ball.pos.x = HALF.x + BALL.radius - 0.2; // 0.2 m penetration on the flank
    const contact = opts === undefined
      ? collideOBBSphere(boat, HALF, ball, BALL.radius)
      : collideOBBSphere(boat, HALF, ball, BALL.radius, opts);
    return { contact, ball };
  }

  it('a side swipe leaves visible sidespin — several rad/s about the vertical', () => {
    const { contact, ball } = swipe(24, 6);
    expect(contact).not.toBeNull();
    const spinMag = Math.hypot(ball.angVel.x, ball.angVel.y, ball.angVel.z);
    expect(spinMag).toBeGreaterThan(3);                    // John: VISIBLE spin
    expect(spinMag).toBeLessThanOrEqual(BALL.maxSpin + 1e-9);
    // Lateral swipe about a vertical-plane contact ⇒ the spin axis is vertical
    // (sidespin), which is exactly what Magnus turns into a curving shot.
    expect(Math.abs(ball.angVel.y)).toBeGreaterThan(spinMag * 0.99);
    // …and the matching tangential kick drags the ball along the swipe direction.
    expect(ball.vel.z).toBeGreaterThan(5);
  });

  it('spinPickup opts override disables it (pre-V3 response recovered)', () => {
    const { ball } = swipe(24, 6, { spinPickup: 0 });
    expect(Math.hypot(ball.angVel.x, ball.angVel.y, ball.angVel.z)).toBeLessThan(1e-9);
  });

  it('extreme swipes clamp at BALL.maxSpin', () => {
    const { ball } = swipe(46, 20);
    const spinMag = Math.hypot(ball.angVel.x, ball.angVel.y, ball.angVel.z);
    expect(spinMag).toBeLessThanOrEqual(BALL.maxSpin + 1e-9);
    expect(spinMag).toBeGreaterThan(BALL.maxSpin - 0.05); // actually hit the ceiling
  });

  it('the imparted sidespin makes the ball curve over the following second (Magnus)', () => {
    const { ball } = swipe(24, 6);
    const launch = (withSpin) => ({
      mode: 'beach', // this suite locks the V3 (beach-base) response — pin the mode
      pos: { x: 0, y: 12, z: 0 }, // high enough to stay airborne for the whole second
      vel: { x: ball.vel.x, y: ball.vel.y, z: ball.vel.z },
      spin: withSpin
        ? { x: ball.angVel.x, y: ball.angVel.y, z: ball.angVel.z }
        : { x: 0, y: 0, z: 0 }
    });
    const spun = launch(true);
    const straight = launch(false);
    for (let i = 0; i < TICK_RATE; i++) {
      stepBall(spun, env(calm, i), DT);
      stepBall(straight, env(calm, i), DT);
    }
    const lateral = Math.hypot(spun.pos.x - straight.pos.x, spun.pos.z - straight.pos.z);
    expect(lateral).toBeGreaterThan(2); // an unmistakable curve, not a subtle drift
    expect(spun.pos.y).toBeGreaterThan(floatY(0)); // both stayed airborne — pure Magnus
  });
});

describe('physics V3: swept collision (CCD) — hulls cannot noclip the ball', () => {
  const stats = BOATS.jetski; // thinnest hull = the worst tunneling candidate
  const HALF = halfOf(stats);
  const CLOSING = 40; // m/s — the contract closing speed
  const PHASES = 8;   // sub-tick phase offsets spanning one full 40 m/s tick step

  // Boat charges +z at the resting ball (server ordering: boat integrates, then the
  // pair collides, then the ball integrates). Returns first-contact depth + outcome.
  function charge(phaseFrac, opts) {
    const boat = boatBody(stats);
    const ball = ballBody();
    ball.pos.x = 0.3; // slightly off-axis: baits wrong-side push-outs on deep clips
    boat.pos.z = -8 - phaseFrac * CLOSING * DT;
    let firstDepth = -1;
    let hits = 0;
    for (let t = 0; t < 40; t++) {
      boat.vel.x = 0; boat.vel.y = 0; boat.vel.z = CLOSING; // driver holds the line
      boat.pos.z += boat.vel.z * DT;
      const c = opts === undefined
        ? collideOBBSphere(boat, HALF, ball, BALL.radius)
        : collideOBBSphere(boat, HALF, ball, BALL.radius, opts);
      if (c) {
        hits++;
        if (firstDepth < 0) firstDepth = c.depth;
      }
      ball.pos.x += ball.vel.x * DT;
      ball.pos.y += ball.vel.y * DT;
      ball.pos.z += ball.vel.z * DT;
    }
    return { hits, firstDepth, ball };
  }

  it('40 m/s closing speed never tunnels at any sub-tick phase', () => {
    for (let k = 0; k < PHASES; k++) {
      const { hits, firstDepth, ball } = charge(k / PHASES);
      expect(hits, `phase ${k}: contact missed`).toBeGreaterThanOrEqual(1);
      // First contact is caught within one SUBSTEP of travel (40·DT/4 ≈ 0.17 m),
      // never a full-tick 0.67 m clip — the hull can't reach the ball's far side.
      expect(firstDepth, `phase ${k}: first contact too deep`).toBeLessThan(0.2);
      // And the ball is launched AWAY down the charge line, never left behind.
      expect(ball.vel.z, `phase ${k}: ball not launched`).toBeGreaterThan(10);
      expect(ball.pos.z, `phase ${k}: ball ended up behind the hull`).toBeGreaterThan(0.5);
    }
  });

  it('without the sweep, some phase clips a multiple deeper (the mechanism matters)', () => {
    let worst = 0;
    for (let k = 0; k < PHASES; k++) {
      const { firstDepth } = charge(k / PHASES, { ccdMinSpeed: 1e9 }); // sweep disabled
      worst = Math.max(worst, firstDepth);
    }
    expect(worst).toBeGreaterThan(0.3); // discrete-only: deep mid-hull clip exists
  });

  it('slow approaches keep the plain discrete path (below ccdMinSpeed)', () => {
    const boat = boatBody(stats);
    boat.vel.z = 5; // well under BALL.ccdMinSpeed
    const ball = ballBody();
    ball.pos.z = HALF.z + BALL.radius - 0.1;
    const c = collideOBBSphere(boat, HALF, ball, BALL.radius);
    expect(c).not.toBeNull();
    expect(c.depth).toBeCloseTo(0.1, 6); // resolved exactly at the current overlap
    expect(ball.vel.z).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// V4 — ball modes (John: "default ball should feel like the Rocket League ball;
// beach ball stays as a selectable classic mode"). BALL is the beach BASE;
// effective params = { ...BALL, ...BALL_MODES[mode] }, resolved once per mode.
// ---------------------------------------------------------------------------

describe('ballSim V4: mode resolution & param cache', () => {
  it('createBallState resolves and stores a wire-safe mode string', () => {
    expect(createBallState().mode).toBe(DEFAULT_BALL_MODE);
    expect(DEFAULT_BALL_MODE).toBe('soccer'); // John: RL feel is the default
    expect(createBallState('beach').mode).toBe('beach');
    expect(createBallState('soccer').mode).toBe('soccer');
    expect(createBallState('not-a-mode').mode).toBe(DEFAULT_BALL_MODE);
    expect(resolveBallMode(undefined)).toBe(DEFAULT_BALL_MODE);
    expect(resolveBallMode(42)).toBe(DEFAULT_BALL_MODE);
  });

  it('getBallParams returns ONE frozen cached object per mode — never per call', () => {
    for (const mode of Object.keys(BALL_MODES)) {
      const p = getBallParams(mode);
      expect(getBallParams(mode)).toBe(p);       // identity: module-level cache
      expect(Object.isFrozen(p)).toBe(true);
      // Hitbox fairness: radius/mass always from BALL, whatever the mode.
      expect(p.radius).toBe(BALL.radius);
      expect(p.mass).toBe(BALL.mass);
    }
    expect(getBallParams('garbage')).toBe(getBallParams(DEFAULT_BALL_MODE));
  });

  it('beach resolves to the BALL base values (classic mode is untouched)', () => {
    const p = getBallParams('beach');
    for (const k of ['gravityScale', 'dragQuad', 'magnus', 'spinDamp', 'spinPickup',
      'restitution', 'hitElasticity', 'carryFactor', 'loftCarry', 'buoyDamp',
      'restFloatFrac', 'maxPressFrac', 'skimRestitution', 'maxSpeed', 'maxSpin',
      'ccdMinSpeed']) {
      expect(p[k], k).toBe(BALL[k]);
    }
  });

  it('soccer overlays its deltas on the BALL base', () => {
    const p = getBallParams('soccer');
    for (const [k, v] of Object.entries(BALL_MODES.soccer)) {
      if (k === 'label') continue;
      expect(p[k], k).toBe(v);
    }
  });
});

describe('ballSim V4: soccer mode — Rocket League feel', () => {
  it('pulls a heavier arc: soccer gravity per tick matches its gravityScale', () => {
    const ball = createBallState('soccer');
    ball.pos.y = 20; // far above water, zero velocity ⇒ no drag/magnus terms
    stepBall(ball, env(calm, 0), DT);
    expect(ball.vel.y).toBeCloseTo(-GRAVITY * BALL_MODES.soccer.gravityScale * DT, 12);
  });

  it('falls faster than the beach ball from the same launch', () => {
    const soc = createBallState('soccer');
    const bea = createBallState('beach');
    soc.pos.y = bea.pos.y = 20;
    for (let i = 0; i < 45; i++) { // 0.75 s of free fall, both stay airborne
      stepBall(soc, env(calm, i), DT);
      stepBall(bea, env(calm, i), DT);
    }
    expect(soc.pos.y).toBeLessThan(bea.pos.y - 0.5);
    expect(bea.pos.y).toBeGreaterThan(floatY(0) + 5); // sanity: still in the air
  });

  it('legacy states without a mode field step with the default (soccer) params', () => {
    const legacy = {
      pos: { x: 0, y: 20, z: 0 },
      vel: { x: 0, y: 0, z: 0 },
      spin: { x: 0, y: 0, z: 0 }
    };
    stepBall(legacy, env(calm, 0), DT);
    expect(legacy.vel.y)
      .toBeCloseTo(-GRAVITY * getBallParams(DEFAULT_BALL_MODE).gravityScale * DT, 12);
  });

  // Fires the ball at the +x side wall well above the water; returns the speed
  // into the bounce tick and the rebound speed out of it.
  function wallRebound(mode) {
    const ball = createBallState(mode);
    ball.pos.x = 36; ball.pos.y = 12; ball.pos.z = 0;
    ball.vel.x = 25;
    let prevVx = ball.vel.x;
    for (let i = 0; i < TICK_RATE; i++) {
      prevVx = ball.vel.x;
      stepBall(ball, env(calm, i), DT);
      if (ball.vel.x < 0) return { ratio: -ball.vel.x / prevVx };
    }
    throw new Error('ball never hit the wall');
  }

  it('bounces harder off walls (restitution 0.8 vs beach 0.72)', () => {
    const soc = wallRebound('soccer');
    const bea = wallRebound('beach');
    // One tick of drag rides inside the measured ratio (≈2% beach, ≈1% soccer),
    // so compare against each mode's restitution with slack — and to each other.
    expect(bea.ratio).toBeGreaterThan(BALL.restitution - 0.05);
    expect(bea.ratio).toBeLessThan(BALL.restitution + 0.01);
    expect(soc.ratio).toBeGreaterThan(BALL_MODES.soccer.restitution - 0.05);
    expect(soc.ratio).toBeLessThan(BALL_MODES.soccer.restitution + 0.01);
    expect(soc.ratio).toBeGreaterThan(bea.ratio + 0.05);
  });

  // Boat-swipe rig (same geometry as the V3 side-swipe suite) with explicit
  // mode params as the collideOBBSphere opts — exactly how the server passes them.
  const stats = BOATS.speedboat;
  const HALF = halfOf(stats);
  function swipeWith(opts) {
    const boat = boatBody(stats);
    boat.vel.x = 6;
    boat.vel.z = 24;
    const ball = ballBody();
    ball.pos.x = HALF.x + BALL.radius - 0.2;
    const contact = collideOBBSphere(boat, HALF, ball, BALL.radius, opts);
    expect(contact).not.toBeNull();
    return ball;
  }

  it('picks up more spin from the same side swipe (spinPickup 0.75 vs 0.6)', () => {
    const soc = swipeWith(getBallParams('soccer'));
    const bea = swipeWith(getBallParams('beach'));
    const socSpin = Math.hypot(soc.angVel.x, soc.angVel.y, soc.angVel.z);
    const beaSpin = Math.hypot(bea.angVel.x, bea.angVel.y, bea.angVel.z);
    expect(beaSpin).toBeGreaterThan(3); // the V3 "visible spin" bar still holds
    expect(socSpin).toBeGreaterThan(beaSpin * 1.1);
    expect(socSpin).toBeLessThanOrEqual(BALL_MODES.soccer.maxSpin + 1e-9);
  });

  it('beach params passed explicitly reproduce the default-opts response exactly', () => {
    const withParams = swipeWith(getBallParams('beach'));
    const withDefaults = swipeWith(undefined); // collideOBBSphere BALL fallbacks
    for (const k of ['x', 'y', 'z']) {
      expect(withParams.vel[k]).toBe(withDefaults.vel[k]);
      expect(withParams.angVel[k]).toBe(withDefaults.angVel[k]);
    }
  });
});

describe('ballSim V4: determinism per mode', () => {
  // Samples a 5 s trajectory over real swell (position + velocity every 10 ticks).
  function trajectory(mode) {
    const ball = createBallState(mode);
    ball.vel.x = 7; ball.vel.y = 2; ball.vel.z = -5;
    ball.spin.y = 3;
    const out = [];
    for (let i = 0; i < 5 * TICK_RATE; i++) {
      stepBall(ball, env(swell, i), DT);
      if (i % 10 === 0) {
        out.push(ball.pos.x, ball.pos.y, ball.pos.z, ball.vel.x, ball.vel.y, ball.vel.z);
      }
    }
    return out;
  }

  it('same mode + same inputs ⇒ bit-identical trajectories', () => {
    expect(trajectory('soccer')).toEqual(trajectory('soccer'));
    expect(trajectory('beach')).toEqual(trajectory('beach'));
  });

  it('the mode actually changes the trajectory (soccer ≠ beach)', () => {
    expect(trajectory('soccer')).not.toEqual(trajectory('beach'));
  });
});

// --- Dribble fix (John): soft touches cushion, they do not launch -------------
import { collideOBBSphere as _dribbleCollide, makeBody as _dribbleBody } from '../shared/physics.js';
import { BALL as _DB } from '../shared/constants.js';

describe('dribble touches', () => {
  it('a slow push (4 m/s) leaves the ball near boat speed — no launch', () => {
    const boat = _dribbleBody(150, { x: 40, y: 45, z: 20 });
    boat.pos.y = 1; boat.vel.z = 4;
    const ball = _dribbleBody(_DB.mass, { x: 1, y: 1, z: 1 });
    ball.pos.y = 1.4; ball.pos.z = 1.7 + _DB.radius; ball.vel.z = 3.4; // riding just ahead
    _dribbleCollide(boat, { x: 0.75, y: 0.55, z: 1.8 }, ball, _DB.radius, { dt: 1 / 60 });
    const sp = Math.hypot(ball.vel.x, ball.vel.y, ball.vel.z);
    expect(sp).toBeLessThan(7);            // cushioned, dribbleable
    expect(ball.vel.y).toBeLessThan(1.5);  // no phantom loft on a soft touch
  });

  it('a fast hit (20 m/s closing) still gets the full powered launch', () => {
    const boat = _dribbleBody(150, { x: 40, y: 45, z: 20 });
    boat.pos.y = 1; boat.vel.z = 20;
    const ball = _dribbleBody(_DB.mass, { x: 1, y: 1, z: 1 });
    ball.pos.y = 1.4; ball.pos.z = 1.7 + _DB.radius; ball.vel.z = 0;
    _dribbleCollide(boat, { x: 0.75, y: 0.55, z: 1.8 }, ball, _DB.radius, { dt: 1 / 60 });
    const sp = Math.hypot(ball.vel.x, ball.vel.y, ball.vel.z);
    expect(sp).toBeGreaterThan(24);        // carry + elasticity + loft all engaged
  });
});

describe('spin in water (V4, John)', () => {
  it('a floating ball keeps most of its spin over 2 s and drifts from sidespin', () => {
    const st = createBallState('soccer');
    st.pos.y = 0.72 * 2.1;            // resting on the soccer float line
    st.spin.y = 4; st.spin.x = 3;     // vertical spin + roll spin (roll paddles along z)
    const z0 = st.pos.z;
    for (let i = 0; i < 120; i++) stepBall(st, env(calm, i), 1 / 60);
    const keep = Math.hypot(st.spin.x, st.spin.y, st.spin.z) / 5;
    expect(keep).toBeGreaterThan(0.6);              // water didn't kill it
    expect(Math.abs(st.pos.z - z0)).toBeGreaterThan(0.05);   // the roll spin swims it
  });
});
