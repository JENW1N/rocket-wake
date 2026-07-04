// tests/waves.test.js — DESIGN.md §10 contract tests for shared/waves.js.
// All sample points/times are seeded via mulberry32 (never Math.random) so any
// failure reproduces bit-identically on every machine.

import { describe, it, expect } from 'vitest';
import { createWaveField, mulberry32 } from '../shared/waves.js';
import { WAVES } from '../shared/constants.js';

const N_POINTS = 100;
const SAMPLE_SEED = 0xC0FFEE; // fixed seed for the sample-point stream

// Deterministic (x, z, t) samples spanning the arena footprint and a 2-minute window.
function samplePoints(seed = SAMPLE_SEED, n = N_POINTS) {
  const rnd = mulberry32(seed);
  const pts = [];
  for (let i = 0; i < n; i++) {
    pts.push({
      x: (rnd() - 0.5) * 120, // ±60 m — covers arena width and beyond
      z: (rnd() - 0.5) * 160, // ±80 m — covers arena length and beyond
      t: rnd() * 120          // 0..120 s of sim time
    });
  }
  return pts;
}

describe('createWaveField determinism', () => {
  it('two instances with the same seed agree exactly at 100 pseudo-random points/times', () => {
    const a = createWaveField(WAVES.defaultSeed, 1);
    const b = createWaveField(WAVES.defaultSeed, 1);
    for (const { x, z, t } of samplePoints()) {
      // toBe: bit-exact equality — both instances must run identical FP ops.
      expect(b.height(x, z, t)).toBe(a.height(x, z, t));
      const ga = a.gradient(x, z, t, [0, 0]);
      const gb = b.gradient(x, z, t, [0, 0]);
      expect(gb[0]).toBe(ga[0]);
      expect(gb[1]).toBe(ga[1]);
    }
    // Component tables must match exactly too (they feed the shader uniforms).
    expect(b.uniformsArray()).toEqual(a.uniformsArray());
  });

  it('different seeds produce different fields', () => {
    const a = createWaveField(1337, 1);
    const b = createWaveField(7331, 1);
    let differing = 0;
    for (const { x, z, t } of samplePoints()) {
      if (a.height(x, z, t) !== b.height(x, z, t)) differing++;
    }
    // Different seeds ⇒ different directions/phases ⇒ essentially every sample differs.
    expect(differing).toBeGreaterThan(N_POINTS * 0.9);
  });
});

describe('height bounds', () => {
  const ampSum = WAVES.amplitudes.reduce((s, a) => s + a, 0);

  for (const intensity of [0.5, 1, 2]) {
    it(`heights are finite and |h| <= sum(amplitudes)*intensity at intensity ${intensity}`, () => {
      const field = createWaveField(WAVES.defaultSeed, intensity);
      const bound = ampSum * intensity + 1e-9; // epsilon for FP summation order only
      for (const { x, z, t } of samplePoints()) {
        const h = field.height(x, z, t);
        expect(Number.isFinite(h)).toBe(true);
        expect(Math.abs(h)).toBeLessThanOrEqual(bound);
      }
    });
  }

  it('intensity 0 gives perfectly flat water', () => {
    const field = createWaveField(WAVES.defaultSeed, 0);
    for (const { x, z, t } of samplePoints()) {
      expect(field.height(x, z, t)).toBe(0);
      const g = field.gradient(x, z, t, [0, 0]);
      expect(g[0]).toBe(0);
      expect(g[1]).toBe(0);
    }
    // Every amplitude uniform must be exactly 0 as well (flat shader water).
    const u = field.uniformsArray();
    for (let i = 0; i < WAVES.componentCount; i++) {
      expect(u[i * 8 + 2]).toBe(0); // amp slot
    }
  });
});

describe('gradient', () => {
  it('matches central-difference numeric differentiation within 1e-3', () => {
    const field = createWaveField(WAVES.defaultSeed, 1);
    const eps = 1e-3;
    for (const { x, z, t } of samplePoints()) {
      const [gx, gz] = field.gradient(x, z, t, [0, 0]);
      const ngx = (field.height(x + eps, z, t) - field.height(x - eps, z, t)) / (2 * eps);
      const ngz = (field.height(x, z + eps, t) - field.height(x, z - eps, t)) / (2 * eps);
      expect(Math.abs(gx - ngx)).toBeLessThan(1e-3);
      expect(Math.abs(gz - ngz)).toBeLessThan(1e-3);
    }
  });
});

describe('uniformsArray', () => {
  it('lays out 8 floats per component: [dx, dz, amp, k] [omega, phase, q, 0], matching components', () => {
    const field = createWaveField(WAVES.defaultSeed, 1);
    const u = field.uniformsArray();

    expect(u).toBeInstanceOf(Float32Array);
    expect(field.components.length).toBe(WAVES.componentCount);
    expect(u.length).toBe(field.components.length * 8);

    field.components.forEach((c, i) => {
      const o = i * 8;
      // Float32Array storage rounds to single precision — compare via fround.
      expect(u[o + 0]).toBe(Math.fround(c.dx));
      expect(u[o + 1]).toBe(Math.fround(c.dz));
      expect(u[o + 2]).toBe(Math.fround(c.amp));
      expect(u[o + 3]).toBe(Math.fround(c.k));
      expect(u[o + 4]).toBe(Math.fround(c.omega));
      expect(u[o + 5]).toBe(Math.fround(c.phase));
      expect(u[o + 6]).toBe(Math.fround(c.q));
      expect(u[o + 7]).toBe(0); // padding slot
    });
  });
});
