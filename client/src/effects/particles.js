// Rocket Wake — pooled point-sprite particle system (DESIGN.md §9).
// One instance = one THREE.Points draw call over preallocated typed-array buffers.
// spawn() writes into a ring (oldest particles are silently overwritten — the pool
// never grows), update(dt) integrates gravity/drag on the CPU straight into the
// attribute arrays with zero per-frame allocation. Two blending variants:
//   'alpha'    — foam, spray, splashes (normal blending, white-ish sprites)
//   'additive' — boost flames, heat streaks, speed lines, goal bursts
// Randomness is mulberry32-seeded (project rule: no Math.random), which also makes
// the visuals reproducible frame-for-frame given identical call sequences.
//
// V5 quality tiers (DESIGN-V5 §1): setParticleQuality(tier) is the module-wide
// governor knob — 'potato' runs every system at 0.25× (spawn counts scaled
// per call, allocation-free; pool capacities scaled at construction, so
// systems rebuilt after a tier change also shrink their buffers). low/med/
// high stay at 1× — their budgets already come from the caller's capacity
// (effects.js particleMultiplier). A finite positive number pins an explicit
// multiplier.

import {
  AdditiveBlending,
  BufferAttribute,
  BufferGeometry,
  CanvasTexture,
  Color,
  DataTexture,
  DynamicDrawUsage,
  LinearFilter,
  NormalBlending,
  Points,
  RGBAFormat,
  ShaderMaterial,
  UnsignedByteType,
  Vector3
} from 'three';
import { mulberry32 } from '../../../shared/waves.js';
import { GRAVITY, WATER } from '../../../shared/constants.js';

const FLAG_DIE_BELOW_WATER = 1;
const FLAG_POP = 2; // lingering surface bubble: holds alpha, then swells + vanishes

// Fraction of a pop-particle's life spent bursting (the "pop" itself).
const POP_FRAC = 0.12;
const INV_POP_FRAC = 1 / POP_FRAC;

// Default sun matches sky.js (elevation 35°, azimuth −2.35 rad) so spray reads
// sun-lit even before the caller wires setSunDir.
const DEFAULT_SUN = new Vector3(-0.5752, 0.5736, -0.5831).normalize();

// Spray that dips this far under the mean water line is considered "absorbed".
const WATER_KILL_Y = WATER.level - 0.05;

// --- V5 tier scale (module-wide; see header) --------------------------------
const TIER_PARTICLE_SCALE = { potato: 0.25, low: 1, med: 1, medium: 1, high: 1 };
let qualityScale = 1;

/** Governor knob: 'potato'|'low'|'med'|'high' (or a raw multiplier > 0). */
export function setParticleQuality(tier) {
  if (typeof tier === 'number' && Number.isFinite(tier) && tier > 0) {
    qualityScale = Math.min(tier, 4);
    return;
  }
  qualityScale = TIER_PARTICLE_SCALE[String(tier).toLowerCase()] ?? 1;
}

// --- soft circular sprite, shared by every system --------------------------
// CanvasTexture in the browser; procedural DataTexture with the same falloff when
// there is no DOM (headless smoke tests can still construct systems).
let sharedSprite = null;

function getSprite() {
  if (sharedSprite) return sharedSprite;
  const size = 64;
  let tex;
  if (typeof document !== 'undefined') {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = size;
    const ctx = canvas.getContext('2d');
    const g = ctx.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
    g.addColorStop(0.0, 'rgba(255,255,255,1)');
    g.addColorStop(0.3, 'rgba(255,255,255,0.8)');
    g.addColorStop(0.7, 'rgba(255,255,255,0.22)');
    g.addColorStop(1.0, 'rgba(255,255,255,0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, size, size);
    tex = new CanvasTexture(canvas);
  } else {
    const data = new Uint8Array(size * size * 4);
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const dx = (x + 0.5) / size - 0.5;
        const dy = (y + 0.5) / size - 0.5;
        const d = Math.min(1, Math.hypot(dx, dy) * 2);
        const a = (1 - d) * (1 - d) * (1 + 2 * d); // smoothstep(1−d): soft center, feathered edge
        const o = (y * size + x) * 4;
        data[o] = data[o + 1] = data[o + 2] = 255;
        data[o + 3] = Math.round(255 * a);
      }
    }
    tex = new DataTexture(data, size, size, RGBAFormat, UnsignedByteType);
    tex.needsUpdate = true;
  }
  tex.minFilter = LinearFilter;
  tex.magFilter = LinearFilter;
  sharedSprite = tex;
  return tex;
}

// --- shaders ---------------------------------------------------------------
// Perspective size attenuation: pixel size = world size · uScale / view depth.
// uScale defaults to a plausible constant; setPixelScale(canvasHeight) refines it.

const VERT = /* glsl */ `
attribute float aSize;
attribute vec4 aColor;
uniform float uScale;
uniform vec3 uSunDir;
varying vec4 vColor;
varying vec3 vSun;
void main() {
  vColor = aColor;
  vSun = (viewMatrix * vec4(uSunDir, 0.0)).xyz; // sun in view space for screen-space rim
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  float ps = aSize * (uScale / max(0.1, -mv.z));
  gl_PointSize = clamp(ps, 0.0, 256.0);
  gl_Position = projectionMatrix * mv;
}
`;

const FRAG = /* glsl */ `
uniform sampler2D uMap;
uniform vec3 uSunColor;
uniform float uSunRim;
varying vec4 vColor;
varying vec3 vSun;
void main() {
  float a = vColor.a * texture2D(uMap, gl_PointCoord).a;
  if (a < 0.004) discard;
  vec3 rgb = vColor.rgb;
  // V2 §10: sun-facing rim tint — warm the sprite edge that faces the sun in
  // screen space. Cheap "lit spray" without normals; uSunRim = 0 disables (glow).
  vec2 pc = vec2(gl_PointCoord.x - 0.5, 0.5 - gl_PointCoord.y); // y-up
  float pr = length(pc);
  float sl = length(vSun.xy);
  if (uSunRim > 0.0 && sl > 1e-4 && pr > 1e-4) {
    float facing = max(dot(pc / pr, vSun.xy / sl), 0.0);
    float rim = smoothstep(0.18, 0.5, pr) * facing * facing;
    rgb += uSunColor * (uSunRim * rim);
  }
  gl_FragColor = vec4(rgb, a);
  // Match every other material when rendering straight to the canvas (LOW preset:
  // no composer): ACES tone map + linear→sRGB. Both chunks compile to no-ops when
  // the target is the composer's linear render target, so MED/HIGH are unchanged.
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

/**
 * Pooled particle system.
 *
 * spawn(origin, opts) — origin: {x,y,z} (or Vector3). opts:
 *   count            particles to emit (clamped to capacity)
 *   vel              base velocity {x,y,z} (e.g. inherited boat velocity)
 *   velJitter        uniform ± jitter: scalar or per-axis {x,y,z}
 *   radial           extra speed in a random direction (isotropic burst)
 *   radialFlat       restrict `radial` to the horizontal plane (foam rings)
 *   posJitter        spawn position ± jitter: scalar or per-axis {x,y,z}
 *   life, lifeJitter seconds
 *   size, sizeJitter world-space sprite diameter (m)
 *   grow             size change per second of age (may be negative; clamped ≥ 0)
 *   color            0xRRGGBB
 *   colorJitter      per-particle brightness jitter fraction
 *   alpha            initial opacity (fades out over life)
 *   gravityMul       × world GRAVITY (0 = none, negative = buoyant heat)
 *   drag             linear drag coefficient (1/s)
 *   dieBelowWater    kill the particle when it sinks past the mean water line
 *   pop              lingering-bubble mode: alpha holds through life, then the
 *                    sprite swells ~1.7× and vanishes over the last 12% (a pop)
 *
 * Constructor opts additionally take `sunRim` (0..1, default 0): strength of the
 * screen-space sun-facing rim tint (foam/spray systems set it; additive systems
 * leave it 0). setSunDir(x, y, z) feeds the world-space sun direction.
 */
export class ParticleSystem {
  constructor(scene, { capacity = 2048, blending = 'alpha', seed = 0x5eed, sunRim = 0 } = {}) {
    // V5: pool size follows the module tier scale (potato 0.25×) so systems
    // rebuilt after a governor step also shed buffer + vertex-stage cost.
    const cap = Math.max(64, Math.round((capacity | 0) * Math.min(qualityScale, 1)));
    this.capacity = cap;
    this.alive = 0;
    this._head = 0;
    this._rnd = mulberry32(seed >>> 0);

    // GPU-visible attributes (position doubles as the CPU position store).
    this._positions = new Float32Array(cap * 3);
    this._colors = new Float32Array(cap * 4);
    this._sizes = new Float32Array(cap);
    // CPU-only per-particle state.
    this._vel = new Float32Array(cap * 3);
    this._life = new Float32Array(cap);      // seconds remaining; ≤0 = dead
    this._lifeTotal = new Float32Array(cap);
    this._invLife = new Float32Array(cap);
    this._baseAlpha = new Float32Array(cap);
    this._baseSize = new Float32Array(cap);
    this._grow = new Float32Array(cap);
    this._grav = new Float32Array(cap);      // m/s², pre-multiplied by GRAVITY
    this._drag = new Float32Array(cap);      // 1/s
    this._flags = new Uint8Array(cap);

    const geom = new BufferGeometry();
    this._posAttr = new BufferAttribute(this._positions, 3).setUsage(DynamicDrawUsage);
    this._colAttr = new BufferAttribute(this._colors, 4).setUsage(DynamicDrawUsage);
    this._sizeAttr = new BufferAttribute(this._sizes, 1).setUsage(DynamicDrawUsage);
    geom.setAttribute('position', this._posAttr);
    geom.setAttribute('aColor', this._colAttr);
    geom.setAttribute('aSize', this._sizeAttr);
    this._geometry = geom;

    this._material = new ShaderMaterial({
      uniforms: {
        uMap: { value: getSprite() },
        uScale: { value: 300 },
        uSunDir: { value: DEFAULT_SUN.clone() },
        uSunColor: { value: new Color(1.0, 0.78, 0.5) }, // golden-hour warm
        uSunRim: { value: Math.max(0, Math.min(1, sunRim)) }
      },
      vertexShader: VERT,
      fragmentShader: FRAG,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      blending: blending === 'additive' ? AdditiveBlending : NormalBlending
    });

    this.points = new Points(geom, this._material);
    this.points.frustumCulled = false; // ring buffer spans the arena; skip bounds churn
    this.points.renderOrder = blending === 'additive' ? 11 : 10; // after water/foam pass
    this._scene = scene;
    scene.add(this.points);
  }

  // Calibrate perspective point size to the actual canvas height and camera FOV.
  // Pixel size of a world diameter s at view depth d is s·h/(2·tan(fov/2))/d, so
  // uScale = h/(2·tan(fov/2)); without a fov the old 0.5·h (≈90°) stands in.
  setPixelScale(canvasHeightPx, fovDeg) {
    this._material.uniforms.uScale.value =
      typeof fovDeg === 'number' && fovDeg > 0
        ? canvasHeightPx / (2 * Math.tan(fovDeg * Math.PI / 360))
        : canvasHeightPx * 0.5;
  }

  // World-space sun direction for the rim tint (numbers, allocation-free).
  setSunDir(x, y, z) {
    const v = this._material.uniforms.uSunDir.value;
    v.set(x, y, z);
    if (v.lengthSq() > 1e-8) v.normalize();
    else v.copy(DEFAULT_SUN);
  }

  spawn(origin, o) {
    const cap = this.capacity;
    let count = (o.count ?? 1) | 0;
    if (count <= 0) return 0;
    // V5 tier scale: potato emits 0.25× per call (ceil keeps 1-particle cues).
    if (qualityScale < 1) count = Math.ceil(count * qualityScale);
    if (count > cap) count = cap;

    const rnd = this._rnd;
    const hex = (o.color ?? 0xffffff) | 0;
    const baseR = ((hex >> 16) & 255) / 255;
    const baseG = ((hex >> 8) & 255) / 255;
    const baseB = (hex & 255) / 255;
    const colorJitter = o.colorJitter ?? 0;
    const alpha = o.alpha ?? 1;
    const life = o.life ?? 1;
    const lifeJitter = o.lifeJitter ?? 0;
    const size = o.size ?? 0.3;
    const sizeJitter = o.sizeJitter ?? 0;
    const grow = o.grow ?? 0;
    const grav = GRAVITY * (o.gravityMul ?? 1);
    const drag = o.drag ?? 0;
    const flags = (o.dieBelowWater ? FLAG_DIE_BELOW_WATER : 0) | (o.pop ? FLAG_POP : 0);

    const bvx = o.vel ? (o.vel.x ?? 0) : 0;
    const bvy = o.vel ? (o.vel.y ?? 0) : 0;
    const bvz = o.vel ? (o.vel.z ?? 0) : 0;

    let vjx = 0, vjy = 0, vjz = 0;
    const vj = o.velJitter;
    if (typeof vj === 'number') { vjx = vjy = vjz = vj; }
    else if (vj) { vjx = vj.x ?? 0; vjy = vj.y ?? 0; vjz = vj.z ?? 0; }

    let pjx = 0, pjy = 0, pjz = 0;
    const pj = o.posJitter;
    if (typeof pj === 'number') { pjx = pjy = pjz = pj; }
    else if (pj) { pjx = pj.x ?? 0; pjy = pj.y ?? 0; pjz = pj.z ?? 0; }

    const radial = o.radial ?? 0;
    const flat = !!o.radialFlat;

    const ox = origin.x ?? 0;
    const oy = origin.y ?? 0;
    const oz = origin.z ?? 0;

    const pos = this._positions;
    const col = this._colors;
    const sizes = this._sizes;
    const vel = this._vel;

    for (let n = 0; n < count; n++) {
      const i = this._head;
      this._head = i + 1 === cap ? 0 : i + 1;
      const i3 = i * 3;
      const i4 = i * 4;

      pos[i3] = ox + (rnd() * 2 - 1) * pjx;
      pos[i3 + 1] = oy + (rnd() * 2 - 1) * pjy;
      pos[i3 + 2] = oz + (rnd() * 2 - 1) * pjz;

      let vx = bvx + (rnd() * 2 - 1) * vjx;
      let vy = bvy + (rnd() * 2 - 1) * vjy;
      let vz = bvz + (rnd() * 2 - 1) * vjz;
      if (radial > 0) {
        const speed = radial * (0.55 + 0.45 * rnd());
        if (flat) {
          const a = rnd() * Math.PI * 2;
          vx += Math.cos(a) * speed;
          vz += Math.sin(a) * speed;
        } else {
          const u = rnd() * 2 - 1; // uniform direction on the sphere
          const a = rnd() * Math.PI * 2;
          const s = Math.sqrt(Math.max(0, 1 - u * u));
          vx += s * Math.cos(a) * speed;
          vy += u * speed;
          vz += s * Math.sin(a) * speed;
        }
      }
      vel[i3] = vx;
      vel[i3 + 1] = vy;
      vel[i3 + 2] = vz;

      const lt = Math.max(0.05, life + (rnd() * 2 - 1) * lifeJitter);
      this._life[i] = lt;
      this._lifeTotal[i] = lt;
      this._invLife[i] = 1 / lt;

      const sz = Math.max(0.02, size + (rnd() * 2 - 1) * sizeJitter);
      this._baseSize[i] = sz;
      sizes[i] = sz;
      this._grow[i] = grow;
      this._baseAlpha[i] = alpha;
      this._grav[i] = grav;
      this._drag[i] = drag;
      this._flags[i] = flags;

      let cm = 1 + (rnd() * 2 - 1) * colorJitter;
      if (cm < 0) cm = 0;
      col[i4] = baseR * cm;
      col[i4 + 1] = baseG * cm;
      col[i4 + 2] = baseB * cm;
      col[i4 + 3] = alpha;
    }

    this._posAttr.needsUpdate = true;
    this._colAttr.needsUpdate = true;
    this._sizeAttr.needsUpdate = true;
    return count;
  }

  update(dt) {
    if (!(dt > 0)) return;
    if (dt > 0.1) dt = 0.1; // tab-refocus guard: never integrate a huge step

    const cap = this.capacity;
    const pos = this._positions;
    const col = this._colors;
    const sizes = this._sizes;
    const vel = this._vel;
    const life = this._life;
    const lifeTotal = this._lifeTotal;
    const invLife = this._invLife;
    const baseAlpha = this._baseAlpha;
    const baseSize = this._baseSize;
    const grow = this._grow;
    const grav = this._grav;
    const drag = this._drag;
    const flags = this._flags;
    let alive = 0;

    for (let i = 0; i < cap; i++) {
      let l = life[i];
      if (l <= 0) continue;
      l -= dt;
      if (l <= 0) {
        life[i] = 0;
        sizes[i] = 0;
        col[i * 4 + 3] = 0;
        continue;
      }
      const i3 = i * 3;
      const i4 = i * 4;

      let vy = vel[i3 + 1] - grav[i] * dt;
      const inv = 1 / (1 + drag[i] * dt); // implicit drag: unconditionally stable
      const vx = vel[i3] * inv;
      vy *= inv;
      const vz = vel[i3 + 2] * inv;
      vel[i3] = vx;
      vel[i3 + 1] = vy;
      vel[i3 + 2] = vz;

      pos[i3] += vx * dt;
      const py = pos[i3 + 1] + vy * dt;
      pos[i3 + 1] = py;
      pos[i3 + 2] += vz * dt;

      if ((flags[i] & FLAG_DIE_BELOW_WATER) !== 0 && py < WATER_KILL_Y) {
        life[i] = 0;
        sizes[i] = 0;
        col[i4 + 3] = 0;
        continue;
      }

      life[i] = l;
      const t = l * invLife[i];        // 1 → 0 over the particle's life
      let s = baseSize[i] + grow[i] * (lifeTotal[i] - l);
      if (s < 0) s = 0;
      if ((flags[i] & FLAG_POP) !== 0) {
        // Bubble: hold (gently dimming) until the last POP_FRAC of life, then
        // swell and vanish fast — reads as a surface bubble popping.
        if (t > POP_FRAC) {
          col[i4 + 3] = baseAlpha[i] * (0.45 + 0.55 * t);
        } else {
          const k = t * INV_POP_FRAC;  // 1 → 0 through the pop
          col[i4 + 3] = baseAlpha[i] * 0.45 * k;
          s *= 1 + (1 - k) * 0.7;
        }
      } else {
        col[i4 + 3] = baseAlpha[i] * t * (2 - t); // ease-out fade
      }
      sizes[i] = s;
      alive++;
    }

    this.alive = alive;
    this._posAttr.needsUpdate = true;
    this._colAttr.needsUpdate = true;
    this._sizeAttr.needsUpdate = true;
  }

  dispose() {
    this._scene.remove(this.points);
    this._geometry.dispose();
    this._material.dispose(); // sprite texture is shared — intentionally not disposed
  }
}
