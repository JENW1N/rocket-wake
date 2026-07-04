// Rocket Wake — buoyancy contract tests (DESIGN.md §10).
// Everything runs on calm water (wave intensity 0 ⇒ height ≡ 0) through the real
// step functions, with env.t derived from the tick counter — never wall clock.

import { describe, it, expect } from 'vitest';
import { DT, TICK_RATE, BOATS, BALL } from '../shared/constants.js';
import { createWaveField } from '../shared/waves.js';
import { createBoatState, stepBoat } from '../shared/boatSim.js';
import { createBallState, stepBall } from '../shared/ballSim.js';

const calm = createWaveField(42, 0); // intensity 0: flat water, any seed

const neutral = Object.freeze({
  throttle: 0, steer: 0, pitch: 0, yaw: 0, roll: 0,
  boost: false, jump: false, slide: false, jumpPressed: false
});

// Open-water tests: walls are irrelevant, so arena collision is switched off to
// keep each case a pure buoyancy experiment.
const env = (tick) => ({ waves: calm, wake: null, t: tick / TICK_RATE, arena: false });

// COM height at which a level hull's buoy points sit exactly at design draft:
// point world y = comY + localY = −draft  ⇒  comY = −localY − draft.
// (All six buoyPoints share one y per boat — see shared/constants.js.)
function equilibriumY(type) {
  const b = BOATS[type];
  return -b.buoyPoints[0][1] - b.draft;
}

// Rotate a body-local vector by the body quaternion (v' = v + 2q_v×(q_v×v + w·v)).
function applyQuat(q, v) {
  const tx = 2 * (q.y * v.z - q.z * v.y);
  const ty = 2 * (q.z * v.x - q.x * v.z);
  const tz = 2 * (q.x * v.y - q.y * v.x);
  return {
    x: v.x + q.w * tx + (q.y * tz - q.z * ty),
    y: v.y + q.w * ty + (q.z * tx - q.x * tz),
    z: v.z + q.w * tz + (q.x * ty - q.y * tx)
  };
}

// Tilt of body-up from world-up, degrees.
function tiltDeg(q) {
  const upY = 1 - 2 * (q.x * q.x + q.z * q.z);
  return (Math.acos(Math.min(1, Math.max(-1, upY))) * 180) / Math.PI;
}

describe('buoyancy: hull settling', () => {
  it('boat dropped from 2 m settles at equilibrium within 5 s, oscillation decaying', () => {
    const type = 'speedboat';
    const st = createBoatState(type, { x: 0, y: 2, z: 0 }, 0, 0);
    const yEq = equilibriumY(type);
    const ticks = 5 * TICK_RATE;
    const y = new Float64Array(ticks);
    let splash = -1; // first tick the hull registers water contact
    for (let i = 0; i < ticks; i++) {
      stepBoat(st, neutral, env(i), DT);
      y[i] = st.body.pos.y;
      if (splash < 0 && st.waterContact) splash = i;
    }

    expect(splash).toBeGreaterThanOrEqual(0);
    expect(Math.abs(y[ticks - 1] - yEq)).toBeLessThan(0.15);

    // Decay: peak |y − eq| during the first second after splash vs the last second.
    let firstPeak = 0;
    for (let i = splash; i < Math.min(splash + TICK_RATE, ticks); i++) {
      firstPeak = Math.max(firstPeak, Math.abs(y[i] - yEq));
    }
    let lastPeak = 0;
    for (let i = ticks - TICK_RATE; i < ticks; i++) {
      lastPeak = Math.max(lastPeak, Math.abs(y[i] - yEq));
    }
    expect(lastPeak).toBeLessThan(0.15);
    expect(lastPeak).toBeLessThan(firstPeak * 0.5);
  });

  it('yacht at rest floats within 0.2 of its design draft', () => {
    const type = 'yacht';
    const stats = BOATS[type];
    // Released a little high so the measured draft is earned, not seeded.
    const st = createBoatState(type, { x: 0, y: equilibriumY(type) + 0.5, z: 0 }, 0, 0);
    const ticks = 6 * TICK_RATE;
    let draftSum = 0;
    let n = 0;
    for (let i = 0; i < ticks; i++) {
      stepBoat(st, neutral, env(i), DT);
      if (i >= ticks - TICK_RATE) {
        // Measured draft = mean submersion across ALL hull sample points (V2: six).
        let d = 0;
        for (const p of stats.buoyPoints) {
          const w = applyQuat(st.body.quat, { x: p[0], y: p[1], z: p[2] });
          d += 0 - (st.body.pos.y + w.y); // calm water surface is y = 0
        }
        draftSum += d / stats.buoyPoints.length;
        n++;
      }
    }
    expect(Math.abs(draftSum / n - stats.draft)).toBeLessThan(0.2);
  });
});

describe('buoyancy: righting moment', () => {
  it('boat rolled 25° rights itself to < 5° within 4 s', () => {
    const type = 'speedboat';
    const st = createBoatState(type, { x: 0, y: equilibriumY(type), z: 0 }, 0, 0);
    const roll = (25 * Math.PI) / 180; // roll about body forward (+Z, yaw = 0)
    st.body.quat.z = Math.sin(roll / 2);
    st.body.quat.w = Math.cos(roll / 2);
    expect(tiltDeg(st.body.quat)).toBeCloseTo(25, 1); // guard the setup

    const ticks = 4 * TICK_RATE;
    let lastHalfSecondMax = 0;
    for (let i = 0; i < ticks; i++) {
      stepBoat(st, neutral, env(i), DT);
      if (i >= ticks - TICK_RATE / 2) {
        lastHalfSecondMax = Math.max(lastHalfSecondMax, tiltDeg(st.body.quat));
      }
    }
    // Upright at the deadline and staying there — not just swinging through zero.
    expect(tiltDeg(st.body.quat)).toBeLessThan(5);
    expect(lastHalfSecondMax).toBeLessThan(5);
  });
});

describe('buoyancy: planing lift', () => {
  // Pin the hull level at a fixed horizontal speed each tick and let only the
  // vertical dynamics respond — isolates the buoyancy planing response from
  // throttle/drag tuning, per the "robust, not brittle" contract note.
  function rideHeight(speed) {
    const type = 'speedboat';
    const st = createBoatState(type, { x: 0, y: equilibriumY(type), z: 0 }, 0, 0);
    const b = st.body;
    const ticks = 4 * TICK_RATE;
    let sum = 0;
    let n = 0;
    for (let i = 0; i < ticks; i++) {
      b.quat.x = 0; b.quat.y = 0; b.quat.z = 0; b.quat.w = 1; // level attitude
      b.angVel.x = 0; b.angVel.y = 0; b.angVel.z = 0;
      b.vel.x = 0; b.vel.z = speed;                            // sustained forward speed
      b.pos.x = 0; b.pos.z = 0;                                // calm water: position-free
      stepBoat(st, neutral, env(i), DT);
      if (i >= ticks - TICK_RATE) { // average y over the final second
        sum += b.pos.y;
        n++;
      }
    }
    return sum / n;
  }

  it('ride height at a sustained 25 m/s is higher than at 5 m/s', () => {
    const slow = rideHeight(5);
    const fast = rideHeight(25);
    expect(fast).toBeGreaterThan(slow + 0.05);
  });
});

describe('buoyancy: beach ball', () => {
  it('ball bobs on calm water — never sinks, never flies off, comes to rest', () => {
    const ball = createBallState();
    const ticks = 10 * TICK_RATE;
    let minY = Infinity;
    let maxAfterSettle = -Infinity;
    for (let i = 0; i < ticks; i++) {
      stepBall(ball, { waves: calm, wake: null, t: i / TICK_RATE }, DT);
      minY = Math.min(minY, ball.pos.y);
      if (i >= 3 * TICK_RATE) maxAfterSettle = Math.max(maxAfterSettle, ball.pos.y);
    }
    expect(minY).toBeGreaterThan(-2 * BALL.radius); // never dunked below 2 radii
    expect(maxAfterSettle).toBeLessThan(3);          // no energy gain / launching
    expect(Math.abs(ball.vel.y)).toBeLessThan(1);    // bobbing has died down
  });
});
