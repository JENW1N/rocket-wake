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

import { describe, it, expect } from 'vitest';
import { DT, TICK_RATE, GRAVITY, BALL, BOATS, WAKE } from '../shared/constants.js';
import { createWaveField } from '../shared/waves.js';
import { createBallState, stepBall } from '../shared/ballSim.js';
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
    const ball = createBallState(); // spawn drop at 3.2 m — the standard entry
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
    const ball = createBallState();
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
    const ball = createBallState();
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
    const ball = createBallState();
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
    const ball = createBallState();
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
    const ball = createBallState();
    ball.pos.y = 6;
    const bounces = [];
    let prevVy = 0;
    for (let i = 0; i < 6 * TICK_RATE; i++) {
      prevVy = ball.vel.y;
      stepBall(ball, env(calm, i), DT);
      expect(ball.pos.y).toBeGreaterThanOrEqual(pressY(0) - 1e-6);
      if (prevVy < -2 && ball.vel.y > 0.3) {
        bounces.push({ ratio: ball.vel.y / -prevVy, y: ball.pos.y });
      }
    }
    expect(bounces.length).toBeGreaterThanOrEqual(2); // "bounces a couple times"
    for (const b of bounces) {
      // Surface restitution ≈ 0.45 (measured against the pre-step fall speed),
      // strictly lossy — and the rebound leaves FROM the surface ride height,
      // the signature of a surface bounce rather than a dig-in-and-pop.
      expect(b.ratio).toBeGreaterThan(0.35);
      expect(b.ratio).toBeLessThan(0.55);
      expect(b.y).toBeCloseTo(floatY(0), 6);
    }
    // …and after the bounces die out it parks at the float height.
    expect(Math.abs(ball.pos.y - floatY(0))).toBeLessThan(0.1 * BALL.radius);
  });

  it('gentle arrivals do not bounce — the float spring catches them without overshoot', () => {
    const ball = createBallState();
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
    const ball = createBallState();
    ball.pos.y = 20; // far above water, zero velocity ⇒ no drag/magnus terms
    stepBall(ball, env(calm, 0), DT);
    expect(ball.vel.y).toBeCloseTo(-GRAVITY * BALL.gravityScale * DT, 12);
  });
});

describe('ballSim V2: crest skim (rule unchanged)', () => {
  // Runs the ball until the water responds (vertical velocity flips upward, or the
  // spring makes contact); returns velocities around that tick plus the position.
  function impact(vel) {
    const ball = createBallState();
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
    expect(hit.y).toBeCloseTo(BALL.radius, 6);                 // set back ONTO the surface
    expect(hit.vyAfter).toBeLessThan(-hit.vyBefore);           // no energy gain
    expect(hit.vyAfter).toBeGreaterThan(-hit.vyBefore * 0.3);  // meaningful skip (e ≈ 0.55)
    // Horizontal motion survives the skim (air drag bleeds some speed pre-impact,
    // but the skim response itself must not touch the tangential component).
    expect(Math.abs(hit.ball.vel.z)).toBeGreaterThan(15);
  });

  it('steep impact does not skim — it takes the springy surface bounce instead', () => {
    const hit = impact({ x: 0, y: -14, z: 2 }); // fast but ~82° incidence
    expect(hit.vyAfter).toBeGreaterThan(0);
    expect(hit.y).toBeCloseTo(floatY(0), 6);      // bounce signature: parked at floatY
    expect(hit.vyAfter).toBeLessThan(-hit.vyBefore * 0.55); // 0.45 surface e, not 0.55 skim
  });

  it('slow shallow impact does not skim — bounce height marks it as a surface bounce', () => {
    const hit = impact({ x: 0, y: -2, z: 8 }); // shallow but ~9 m/s < the 12 m/s skim gate
    expect(hit.y).toBeCloseTo(floatY(0), 6);   // caught at the surface, never set to r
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
    const ball = createBallState();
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
    const ball = createBallState();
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
    const ball = createBallState();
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

describe('physics V2: boat-hit loft', () => {
  const stats = BOATS.speedboat;
  const HALF = halfOf(stats);

  // Boat driving +z into a resting ball dead ahead (contact normal exactly +z, so
  // the pre-V2 response has ZERO vertical component — any vel.y is pure V2 loft).
  function hit(boatSpeed, opts) {
    const boat = boatBody(stats);
    boat.vel.z = boatSpeed;
    const ball = ballBody();
    ball.pos.z = HALF.z + BALL.radius - 0.2; // 0.2 m penetration, centers aligned
    const contact = opts === undefined
      ? collideOBBSphere(boat, HALF, ball, BALL.radius)
      : collideOBBSphere(boat, HALF, ball, BALL.radius, opts);
    return { contact, ball };
  }

  it('gains an upward component vs the pre-V2 formula (loftCarry = 0)', () => {
    const v2 = hit(20);
    const pre = hit(20, { loftCarry: 0 }); // exactly the pre-V2 response
    expect(v2.contact).not.toBeNull();
    expect(pre.contact).not.toBeNull();
    expect(pre.ball.vel.y).toBeCloseTo(0, 9);       // head-on hit: no vertical, pre-V2
    expect(v2.ball.vel.y).toBeGreaterThan(5);       // V2: launched skyward
    // Loft is a pure vertical add — the planar response is untouched.
    expect(v2.ball.vel.x).toBeCloseTo(pre.ball.vel.x, 9);
    expect(v2.ball.vel.z).toBeCloseTo(pre.ball.vel.z, 9);
  });

  it('scales with impulse magnitude', () => {
    const hard = hit(20);
    const soft = hit(8);
    expect(hard.ball.vel.y).toBeGreaterThan(soft.ball.vel.y);
    expect(soft.ball.vel.y).toBeGreaterThan(0);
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
