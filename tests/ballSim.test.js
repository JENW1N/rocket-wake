// Rocket Wake V2 — beach-ball contract tests (DESIGN-V2 §3).
// Locks the V2 canon: never-submerge hard clamp + overdamped pop, airborne gravity
// scale, crest skimming, boat-hit loft, and wake splash injection. Everything runs
// through the real step functions with env.t derived from tick counters — no wall
// clock anywhere.

import { describe, it, expect } from 'vitest';
import { DT, TICK_RATE, GRAVITY, BALL, BOATS, WAKE } from '../shared/constants.js';
import { createWaveField } from '../shared/waves.js';
import { createBallState, stepBall } from '../shared/ballSim.js';
import { makeBody, collideOBBSphere } from '../shared/physics.js';

const calm = createWaveField(42, 0);   // intensity 0 ⇒ surface ≡ 0
const swell = createWaveField(7, 1);   // real ambient waves for the wavy variant

const env = (waves, tick, wake = null) => ({ waves, wake, t: tick / TICK_RATE });

// Depth floor under the never-submerge rule, for a given local surface height.
const clampY = (surfaceY) => surfaceY - BALL.maxSubmergeFrac * BALL.radius;

// Rest equilibrium on calm water: buoyFactor·g·frac = g ⇒ frac = 1/buoyFactor,
// and frac = (r − y)/2r ⇒ y = r·(1 − 2/buoyFactor). Only holds if FULL gravity
// applies in the water column (the V2 gravityScale is airborne-only) — so the
// rest-bobbing test below doubles as the in-water-gravity lock.
const EQ_Y = BALL.radius * (1 - 2 / BALL.buoyFactor);

// Settle a ball on the given water until it floats quietly; returns the tick count used.
function settle(ball, waves, seconds = 4) {
  const ticks = Math.round(seconds * TICK_RATE);
  for (let i = 0; i < ticks; i++) stepBall(ball, env(waves, i), DT);
  return ticks;
}

describe('ballSim V2: never-submerge', () => {
  it('holds the depth clamp under a forced -30 m/s spike on calm water, then resurfaces', () => {
    const ball = createBallState();
    let tick = settle(ball, calm);
    ball.vel.y = -30; // violent dunk, injected straight into the floating state

    const bound = clampY(0); // calm surface is y = 0 everywhere
    let minY = Infinity;
    let resurfaced = false;
    const ticks = 5 * TICK_RATE;
    for (let i = 0; i < ticks; i++, tick++) {
      stepBall(ball, env(calm, tick), DT);
      minY = Math.min(minY, ball.pos.y);
      // The contract bound, checked after EVERY clamp step:
      expect(ball.pos.y).toBeGreaterThanOrEqual(bound - 1e-6);
      if (i > 10 && ball.pos.y > 0) resurfaced = true;
    }

    expect(minY).toBeLessThanOrEqual(bound + 1e-9); // the clamp actually engaged
    expect(resurfaced).toBe(true);                   // …and the ball popped back up
    expect(Math.abs(ball.vel.y)).toBeLessThan(1.5);  // no lingering pop oscillation
    expect(Math.abs(ball.pos.y - EQ_Y)).toBeLessThan(0.3);
  });

  it('holds the clamp against the moving wave surface too', () => {
    const ball = createBallState();
    let tick = settle(ball, swell);
    ball.vel.y = -30;

    let engaged = false;
    let resurfaced = false;
    const ticks = 5 * TICK_RATE;
    for (let i = 0; i < ticks; i++, tick++) {
      const t = tick / TICK_RATE;
      stepBall(ball, env(swell, tick), DT);
      // Same surface sample the sim used this tick (same x, z, t ⇒ identical floats).
      const surf = swell.height(ball.pos.x, ball.pos.z, t);
      expect(ball.pos.y).toBeGreaterThanOrEqual(clampY(surf) - 1e-6);
      if (ball.pos.y <= clampY(surf) + 1e-9) engaged = true;
      if (i > 10 && ball.pos.y > surf) resurfaced = true;
    }
    expect(engaged).toBe(true);
    expect(resurfaced).toBe(true);
  });
});

describe('ballSim V2: airborne gravity scale', () => {
  it('applies GRAVITY·gravityScale while airborne', () => {
    const ball = createBallState();
    ball.pos.y = 20; // far above water, zero velocity ⇒ no drag/magnus terms
    stepBall(ball, env(calm, 0), DT);
    expect(ball.vel.y).toBeCloseTo(-GRAVITY * BALL.gravityScale * DT, 12);
  });
});

describe('ballSim V2: crest skim', () => {
  // Runs the ball until its bottom first touches the surface; returns velocities
  // around the crossing tick plus the position at the crossing.
  function impact(vel) {
    const ball = createBallState();
    ball.pos.x = 0; ball.pos.y = 2.5; ball.pos.z = -30;
    ball.vel.x = vel.x; ball.vel.y = vel.y; ball.vel.z = vel.z;
    let prevVy = ball.vel.y;
    for (let i = 0; i < 2 * TICK_RATE; i++) {
      stepBall(ball, env(calm, i), DT);
      if (ball.pos.y - BALL.radius <= 1e-9) {
        return { vyBefore: prevVy, vyAfter: ball.vel.y, y: ball.pos.y, ball, tick: i };
      }
      prevVy = ball.vel.y;
    }
    throw new Error('ball never reached the water');
  }

  it('shallow + fast impact reflects off the surface with skimRestitution', () => {
    const hit = impact({ x: 0, y: -2, z: 24 }); // ~5° incidence at ~24 m/s
    expect(hit.vyAfter).toBeGreaterThan(0);                    // skipped, not dug in
    expect(hit.y).toBeCloseTo(BALL.radius, 6);                 // set back onto the surface
    expect(hit.vyAfter).toBeLessThan(-hit.vyBefore);           // no energy gain
    expect(hit.vyAfter).toBeGreaterThan(-hit.vyBefore * 0.3);  // meaningful skip (e ≈ 0.55)
    // Horizontal motion survives the skim (air drag bleeds some speed pre-impact,
    // but the skim response itself must not touch the tangential component).
    expect(Math.abs(hit.ball.vel.z)).toBeGreaterThan(15);
  });

  it('steep impact does not skim — it digs in and buoyancy takes over', () => {
    const hit = impact({ x: 0, y: -14, z: 2 }); // fast but ~82° incidence
    expect(hit.vyAfter).toBeLessThan(0);
    // Keep stepping: it should actually penetrate rather than sit on the surface.
    let minY = hit.ball.pos.y;
    for (let i = hit.tick + 1; i < hit.tick + TICK_RATE; i++) {
      stepBall(hit.ball, env(calm, i), DT);
      minY = Math.min(minY, hit.ball.pos.y);
    }
    expect(minY).toBeLessThan(BALL.radius - 0.5);
    expect(minY).toBeGreaterThanOrEqual(clampY(0) - 1e-6); // still never submerged
  });

  it('slow shallow impact does not skim', () => {
    const hit = impact({ x: 0, y: -2, z: 8 }); // shallow but ~8 m/s < 12
    expect(hit.vyAfter).toBeLessThan(0);
  });
});

describe('ballSim V2: rest bobbing stays calm', () => {
  it('settles to the full-gravity equilibrium with no pop oscillation', () => {
    const ball = createBallState(); // spawn drop at 3.2 m — the standard entry
    const ticks = 12 * TICK_RATE;
    const watchFrom = 8 * TICK_RATE;
    let maxDev = 0;
    let maxVy = 0;
    let minY = Infinity;
    for (let i = 0; i < ticks; i++) {
      stepBall(ball, env(calm, i), DT);
      if (i >= watchFrom) {
        maxDev = Math.max(maxDev, Math.abs(ball.pos.y - EQ_Y));
        maxVy = Math.max(maxVy, Math.abs(ball.vel.y));
      }
      if (i >= 3 * TICK_RATE) minY = Math.min(minY, ball.pos.y);
    }
    expect(maxDev).toBeLessThan(0.12);  // parked at equilibrium (locks in-water full G)
    expect(maxVy).toBeLessThan(0.6);    // no residual pop energy
    // After settling, the ball never gets anywhere near the clamp depth — the
    // never-submerge pop cannot be the thing holding it up at rest.
    expect(minY).toBeGreaterThan(clampY(0) + 0.3);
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
    ball.pos.y = 6; // impact at ≈ √(2·g·scale·3.9) ≈ 8.6 m/s > threshold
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
    // amount = injectBallPerSpeed · impact speed; the sim reflects/damps within the
    // impact tick, so compare against the pre-tick downward speed with slack.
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
    expect(lateCalls).toBe(0); // splash on entry only — rest bobbing is silent
  });

  it('keeps working when env.wake has no inject() (pre-V2 wake field)', () => {
    const legacyWake = { sample: () => 0 }; // deposit-only field, no inject
    const ball = createBallState();
    ball.pos.y = 6;
    for (let i = 0; i < 2 * TICK_RATE; i++) stepBall(ball, env(calm, i, legacyWake), DT);
    expect(Number.isFinite(ball.pos.y)).toBe(true);
    expect(ball.pos.y).toBeGreaterThanOrEqual(clampY(0) - 1e-6);
  });
});

describe('physics V2: boat-hit loft', () => {
  const stats = BOATS.speedboat;
  const HALF = { x: stats.hitbox[1] / 2, y: stats.hitbox[2] / 2, z: stats.hitbox[0] / 2 };
  const BALL_I = (2 / 3) * BALL.mass * BALL.radius * BALL.radius;

  // Boat driving +z into a resting ball dead ahead (contact normal exactly +z, so
  // the pre-V2 response has ZERO vertical component — any vel.y is pure V2 loft).
  function hit(boatSpeed, opts) {
    const boat = makeBody(stats.mass, {
      x: (stats.mass / 12) * (stats.hitbox[2] ** 2 + stats.hitbox[0] ** 2),
      y: (stats.mass / 12) * (stats.hitbox[1] ** 2 + stats.hitbox[0] ** 2),
      z: (stats.mass / 12) * (stats.hitbox[1] ** 2 + stats.hitbox[2] ** 2)
    });
    boat.vel.z = boatSpeed;
    const ball = makeBody(BALL.mass, { x: BALL_I, y: BALL_I, z: BALL_I });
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
});
