// tests/wake.test.js — V2 wave-equation wake solver (DESIGN-V2 §4).
//
// Verifies the physical contract of shared/wake.js:
//   • an injected bump radiates outward at ~WAKE.waveSpeed (20% tolerance),
//   • walls are REFLECTIVE (Neumann): near-wall superposition beats free field
//     and the echo travels back through the interior,
//   • the boundary mask rejects solid cells but accepts the goal cavities,
//   • amplitude halves in ~WAKE.dampingHalfLife,
//   • two identical runs produce byte-identical grids (determinism),
//   • no NaN after 5000 steps of mulberry32-scripted injections,
//   • step() averages < 1 ms (number reported to the console).

import { describe, it, expect } from 'vitest';
import { performance } from 'node:perf_hooks';
import { WakeField } from '../shared/wake.js';
import { ARENA, DT, WAKE } from '../shared/constants.js';
import { mulberry32 } from '../shared/waves.js';

const stepSeconds = (wake, seconds) => {
  const n = Math.round(seconds / DT);
  for (let s = 0; s < n; s++) wake.step(DT);
};

describe('WakeField — 2D wave equation (V2 §4)', () => {
  it('a center injection propagates outward at ~waveSpeed (±20%)', () => {
    const wake = new WakeField();
    wake.inject(0, 0, 1, 2.5); // bump edge at r = 2.5

    // Ripple arrival time at two probe radii on the +x radial (z = 0). Arrival
    // = first crossing of 25% of that probe's own eventual maximum, which
    // normalizes away geometric spreading + damping. Walls are ≥ 40 m out, so
    // no reflection reaches either probe inside the 6 s window.
    const probes = [10, 24];
    const series = [[], []];
    const ticks = Math.round(6 / DT);
    for (let s = 0; s < ticks; s++) {
      wake.step(DT);
      for (let p = 0; p < probes.length; p++) {
        series[p].push(Math.abs(wake.sample(probes[p], 0)));
      }
    }
    const arrival = (arr) => {
      let max = 0;
      for (const v of arr) max = Math.max(max, v);
      expect(max).toBeGreaterThan(1e-4); // the ring genuinely reached the probe
      for (let i = 0; i < arr.length; i++) if (arr[i] >= 0.25 * max) return (i + 1) * DT;
      return Infinity;
    };
    const speed = (probes[1] - probes[0]) / (arrival(series[1]) - arrival(series[0]));
    expect(speed).toBeGreaterThan(WAKE.waveSpeed * 0.8);
    expect(speed).toBeLessThan(WAKE.waveSpeed * 1.2);
  });

  it('injection near a wall reflects a signal back toward the interior', () => {
    const wake = new WakeField();
    // Source 8 m off the −x wall (position derived from ARENA so field resizes
    // don't strand the probes in open water); two probes equidistant from the
    // source: one hugging the wall (incident + reflected superpose under
    // Neumann), one mirrored on the open-water side (incident only).
    const hw = ARENA.halfWidth;
    wake.inject(-(hw - 8), 0, 1, 2.5);
    let maxNear = 0;
    let maxFree = 0;
    const srcSeries = [0]; // |h| at the source point, index = tick
    const ticks = Math.round(3.0 / DT);
    for (let s = 1; s <= ticks; s++) {
      wake.step(DT);
      maxNear = Math.max(maxNear, Math.abs(wake.sample(-(hw - 0.5), 0)));
      maxFree = Math.max(maxFree, Math.abs(wake.sample(-(hw - 15.5), 0)));
      srcSeries.push(Math.abs(wake.sample(-(hw - 8), 0)));
    }

    // Reflective wall ⇒ constructive superposition at the wall. An absorbing or
    // draining boundary would leave maxNear ≈ maxFree; Neumann tends toward 2×.
    expect(maxFree).toBeGreaterThan(1e-4);
    expect(maxNear).toBeGreaterThan(maxFree * 1.4);

    // The echo also travels back INTO the interior: after the outgoing ring
    // leaves the source point (lull), the wall reflection passes back through
    // it around t = 2·8 m / waveSpeed ≈ 2.3 s.
    const windowMax = (t0, t1) => {
      let m = 0;
      for (let s = Math.round(t0 / DT); s <= Math.round(t1 / DT); s++) m = Math.max(m, srcSeries[s]);
      return m;
    };
    const lull = windowMax(1.2, 1.7);
    const echo = windowMax(1.9, 2.9);
    expect(echo).toBeGreaterThan(lull * 1.2);
    expect(echo).toBeGreaterThan(1e-4);
  });

  it('boundary mask: solid cells reject energy, goal cavities accept and return it', () => {
    const wake = new WakeField();

    // Behind the end wall but OUTSIDE the goal mouth: solid — nothing sticks.
    wake.inject(30, ARENA.halfLength + 2.5, 1, 2);
    expect(wake.sample(30, ARENA.halfLength + 2.5)).toBe(0);

    // Inside the orange goal cavity: water — the bump lands...
    wake.inject(0, ARENA.halfLength + 2.5, 1, 2);
    expect(wake.sample(0, ARENA.halfLength + 2.5)).toBeGreaterThan(0.5);

    // ...and its ripple rolls out through the mouth into the arena proper.
    stepSeconds(wake, 1.5);
    let interior = 0;
    for (let z = 50; z <= 58; z += 0.5) {
      interior = Math.max(interior, Math.abs(wake.sample(0, z)));
    }
    expect(interior).toBeGreaterThan(1e-4);
  });

  it('amplitude halves in ~dampingHalfLife (±20%)', () => {
    const wake = new WakeField();
    // Seed a zero-mean STANDING eigenmode of the Neumann grid: cos(πm(i+½)/W)
    // across x (m = 16 → λ = 10 m), uniform in z, zero initial velocity. A
    // standing wave has no geometric spreading, so its envelope decay is the
    // pure damping factor. Scattering off the goal-cavity outlines starts
    // 60 m from the probe row (z = 0) and cannot arrive before t ≈ 8.5 s.
    const W = wake.gridW;
    const rows = wake._cur.length / W;
    for (let j = 0; j < rows; j++) {
      for (let i = 0; i < W; i++) {
        const v = Math.cos((Math.PI * 16 * (i + 0.5)) / W);
        wake._cur[j * W + i] = v;
        wake._prev[j * W + i] = v;
      }
    }

    // Envelope from the |h| peak train at an antinode neighborhood.
    const amplitude = () => {
      let m = 0;
      for (let x = -5; x <= 5; x += 0.25) m = Math.max(m, Math.abs(wake.sample(x, 0)));
      return m;
    };
    const peaks = [];
    let h0 = amplitude();
    let h1 = h0;
    const ticks = Math.round(8 / DT);
    for (let s = 1; s <= ticks; s++) {
      wake.step(DT);
      const h = amplitude();
      if (s >= 2 && h1 >= h0 && h1 > h) peaks.push({ t: (s - 1) * DT, h: h1 });
      h0 = h1;
      h1 = h;
    }

    expect(peaks.length).toBeGreaterThan(4);
    const p1 = peaks[0];
    const p2 = peaks[peaks.length - 1];
    expect(p2.t - p1.t).toBeGreaterThan(2);
    const measuredHalfLife = ((p2.t - p1.t) * Math.LN2) / Math.log(p1.h / p2.h);
    expect(measuredHalfLife).toBeGreaterThan(WAKE.dampingHalfLife * 0.8);
    expect(measuredHalfLife).toBeLessThan(WAKE.dampingHalfLife * 1.2);
  });

  it('two identical runs produce byte-identical grids', () => {
    // Scripted mix of raw injections and Kelvin-V stern deposits from a fake
    // boat driving a circle — everything the real sim exercises per tick.
    const run = () => {
      const wake = new WakeField();
      const rnd = mulberry32(1234);
      const boat = {
        type: 'speedboat',
        surface: 'water',
        body: {
          pos: { x: 20, y: 0, z: 0 },
          vel: { x: 0, y: 0, z: 14 },
          quat: { x: 0, y: 0, z: 0, w: 1 }
        }
      };
      for (let s = 0; s < 600; s++) {
        if (s % 5 === 0) {
          wake.inject(rnd() * 70 - 35, rnd() * 110 - 55, 0.1 + rnd() * 1.2, 1 + rnd() * 3);
        }
        const a = s * 0.02;
        boat.body.pos.x = Math.cos(a) * 20;
        boat.body.pos.z = Math.sin(a) * 30;
        boat.body.vel.x = -Math.sin(a) * 14;
        boat.body.vel.z = Math.cos(a) * 14;
        wake.depositBoatWake(boat, DT);
        wake.step(DT);
      }
      return wake;
    };

    const a = run();
    const b = run();
    const bytesA = new Uint8Array(a.data.buffer, a.data.byteOffset, a.data.byteLength);
    const bytesB = new Uint8Array(b.data.buffer, b.data.byteOffset, b.data.byteLength);
    let firstDiff = -1;
    for (let i = 0; i < bytesA.length; i++) {
      if (bytesA[i] !== bytesB[i]) { firstDiff = i; break; }
    }
    expect(firstDiff, `grids diverge at byte ${firstDiff}`).toBe(-1);

    // Sanity: the run actually put energy in the field.
    let maxAbs = 0;
    for (let i = 0; i < a.data.length; i++) maxAbs = Math.max(maxAbs, Math.abs(a.data[i]));
    expect(maxAbs).toBeGreaterThan(0);
  });

  it('stays finite over 5000 steps of mulberry32-scripted injections', () => {
    const wake = new WakeField();
    const rnd = mulberry32(99);
    for (let s = 0; s < 5000; s++) {
      if (s % 3 === 0) {
        // Positions deliberately spill past every wall and into both cavities;
        // amounts include negatives.
        wake.inject(rnd() * 90 - 45, rnd() * 140 - 70, rnd() * 2.5 - 0.25, 0.5 + rnd() * 4.5);
      }
      wake.step(DT);
    }

    const d = wake.data;
    let notFinite = 0;
    let maxAbs = 0;
    for (let i = 0; i < d.length; i++) {
      if (!Number.isFinite(d[i])) notFinite++;
      else maxAbs = Math.max(maxAbs, Math.abs(d[i]));
    }
    expect(notFinite).toBe(0);
    expect(maxAbs).toBeLessThan(50); // saturated interference, yes — explosion, no

    // Queries stay finite everywhere too, goal cavities included.
    expect(Number.isFinite(wake.sample(0, ARENA.halfLength + 2))).toBe(true);
    const g = wake.gradient(3, -ARENA.halfLength - 1, [0, 0]);
    expect(Number.isFinite(g[0])).toBe(true);
    expect(Number.isFinite(g[1])).toBe(true);
  });

  it('step() costs < 1 ms on average over 1000 steps', () => {
    const wake = new WakeField();
    const rnd = mulberry32(5);
    // Warm-up: JIT the hot loop and fill the field with non-trivial content.
    for (let s = 0; s < 200; s++) {
      if (s % 4 === 0) wake.inject(rnd() * 70 - 35, rnd() * 110 - 55, 1, 3);
      wake.step(DT);
    }
    const t0 = performance.now();
    for (let s = 0; s < 1000; s++) wake.step(DT);
    const avgMs = (performance.now() - t0) / 1000;
    console.log(`[wake.test] step() average ${avgMs.toFixed(4)} ms over 1000 steps`);
    expect(avgMs).toBeLessThan(1);
  });
});
