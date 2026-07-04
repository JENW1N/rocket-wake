// Deterministic Gerstner wave field — shared verbatim by server physics and client
// (JS for gameplay queries, uniformsArray() for the water vertex shader).
// NO Math.random / Date.now anywhere in here: same seed ⇒ identical field on every machine.

import { WAVES } from './constants.js';

// Tiny fast seeded PRNG (public-domain mulberry32). Exported for AI noise etc.
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * createWaveField(seed, intensity) → deterministic wave field.
 * intensity scales amplitudes (match setting, 0..2; affects PHYSICS — must match server/client).
 *
 * Physics note: height(x,z,t) evaluates the Gerstner vertical sum at the query point,
 * ignoring horizontal displacement. The render shader displaces vertices fully; with
 * steepness ≤ 0.35 the visual/physical mismatch is centimeters — acceptable by design.
 */
export function createWaveField(seed = WAVES.defaultSeed, intensity = 1) {
  const rnd = mulberry32(seed);
  const primary = rnd() * Math.PI * 2;
  const components = [];
  const _g2 = [0, 0];

  for (let i = 0; i < WAVES.componentCount; i++) {
    const wavelength = WAVES.wavelengths[i] * (0.9 + rnd() * 0.2);
    const amplitude = WAVES.amplitudes[i] * intensity;
    const angle = primary + (rnd() - 0.5) * WAVES.directionSpread * (i === 0 ? 0.25 : 1);
    const k = (2 * Math.PI) / wavelength;               // angular wavenumber
    const omega = Math.sqrt(WAVES.gravity * k);          // deep-water dispersion
    const phase = rnd() * Math.PI * 2;
    // Per-component steepness Q, normalized so the sum never self-intersects.
    const q = amplitude > 0
      ? Math.min(WAVES.steepness, WAVES.steepness / (k * amplitude * WAVES.componentCount))
      : 0;
    components.push({ dx: Math.cos(angle), dz: Math.sin(angle), amp: amplitude, k, omega, phase, q });
  }

  function height(x, z, t) {
    let y = 0;
    for (let i = 0; i < components.length; i++) {
      const c = components[i];
      y += c.amp * Math.cos(c.k * (c.dx * x + c.dz * z) - c.omega * t + c.phase);
    }
    return y;
  }

  // Analytic surface gradient [dy/dx, dy/dz] (same simplification as height()).
  function gradient(x, z, t, out = [0, 0]) {
    let gx = 0, gz = 0;
    for (let i = 0; i < components.length; i++) {
      const c = components[i];
      const s = c.amp * c.k * Math.sin(c.k * (c.dx * x + c.dz * z) - c.omega * t + c.phase);
      gx -= s * c.dx;
      gz -= s * c.dz;
    }
    out[0] = gx; out[1] = gz;
    return out;
  }

  // Surface normal (unnormalized y=1 form normalized here). out is a {x,y,z}-like target.
  function normal(x, z, t, out = { x: 0, y: 1, z: 0 }) {
    const g = gradient(x, z, t, _g2);
    const invLen = 1 / Math.hypot(g[0], 1, g[1]);
    out.x = -g[0] * invLen; out.y = invLen; out.z = -g[1] * invLen;
    return out;
  }

  // Full Gerstner displacement of a rest-position vertex (render-side ground truth).
  function displace(x0, z0, t, out = { x: 0, y: 0, z: 0 }) {
    let dx = 0, dy = 0, dz = 0;
    for (let i = 0; i < components.length; i++) {
      const c = components[i];
      const theta = c.k * (c.dx * x0 + c.dz * z0) - c.omega * t + c.phase;
      const qa = (c.q / c.k) * (c.amp * c.k); // = q * amp
      dx -= qa * c.dx * Math.sin(theta);
      dz -= qa * c.dz * Math.sin(theta);
      dy += c.amp * Math.cos(theta);
    }
    out.x = x0 + dx; out.y = dy; out.z = z0 + dz;
    return out;
  }

  // Shader uniform block: one vec4 pair per component:
  // [dx, dz, amp, k] and [omega, phase, q, 0]
  function uniformsArray() {
    const arr = new Float32Array(components.length * 8);
    components.forEach((c, i) => {
      arr.set([c.dx, c.dz, c.amp, c.k, c.omega, c.phase, c.q, 0], i * 8);
    });
    return arr;
  }

  return { seed, intensity, components, height, gradient, normal, displace, uniformsArray };
}
