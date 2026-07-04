// Rocket Wake — water surface (DESIGN §9 water.js, V2 §2+§4 client side).
// V2 surface unification: the vertex stage displaces PURE VERTICALLY —
// sum(amp·cos(k·(D·p) − ω·t + φ)) exactly as shared/waves.js height(), plus the
// wake heightfield — so the rendered surface IS the physics surface and hulls
// sit exactly on visible water. The horizontal Gerstner Q displacement is GONE
// from the vertex stage; q only feeds the crest-pinch jacobian that styles foam
// in the fragment. Wake texture is RG float (R = wake height, G = foam memory —
// a client-side per-texel churn value fed by wake height AND its temporal
// change, decaying slower than the ripple so foam outlives the bump). Fragment:
// deeper-teal calm-water ramp, fresnel PMREM reflection, tight Blinn sun core +
// micro-sparkle glints, streaky wake foam, animated wall-contact foam band
// (analytic distance to the ARENA wall planes / goal cavities / posts), reduced
// far-blend washout. A cheap rectangular-ring mesh extends the swell to the
// horizon (kept from v1).
//
// V5 quality tiers (DESIGN-V5 §1): segments potato 96 / low 128 / med 256 /
// high 352. At POTATO the materials compile with QUALITY_LOW, which skips the
// scrolling detail-noise octaves, the micro-sparkle glints, and ALL per-
// fragment wake-texture taps — the wake is sampled once per VERTEX instead
// (displacement + a vWakeRG varying that still feeds churn color + foam
// memory, so the trail survives at grid resolution). The returned handle
// gains setQuality(tier) for the main.js auto-quality governor: it swaps the
// plane/ring geometry density and toggles QUALITY_LOW without touching the
// wake texture, so foam-memory state carries across tier steps.

import {
  BufferAttribute,
  BufferGeometry,
  ClampToEdgeWrapping,
  Color,
  CubeUVReflectionMapping,
  DataTexture,
  FloatType,
  LinearFilter,
  Mesh,
  NearestFilter,
  PlaneGeometry,
  RGFormat,
  ShaderMaterial,
  Vector2,
  Vector3
} from 'three';
import { ARENA, WAKE } from '../../../shared/constants.js';
import { SKY_SHADER_LIB } from './sky.js';

const WATER_MARGIN = 24;      // inner mesh extends this far beyond the arena walls
const RING_OUTER_HALF = 1000; // outer ring half-extent (fully fogged well before this)
const RING_BANDS = 26;        // geometric distance bands in the ring

// Foam memory (G channel) — V3: this IS the churned trail, the single most
// important wake visual. Charged in update() from |wake height| AND |dH/dt| at
// WAKE.foamChargeRate (rate-integrated, saturates at 1), decays with
// WAKE.foamDecayTau (~4.5 s) — far slower than the 1.6 s ripple half-life, so
// every boat paints a thick white persistent streak that outlives its own
// waves, and a boost run leaves an unmissable churned V lingering for seconds.
// Local shaping constants (the rate/decay themselves come from WAKE):
const FOAM_HEIGHT_FLOOR = 0.09; // m of |wake height| before churn starts
const FOAM_RATE_WEIGHT = 0.22;  // weight of |dH/dt| (m/s) vs |height| (m) in the charge drive

// Analytic arena wall geometry baked into the fragment shader (plan-view SDF:
// rounded-corner walls ∪ goal cavities, plus goalpost columns at the mouths).
const ARENA_GLSL = /* glsl */ `
const float RW_HALF_W = ${ARENA.halfWidth.toFixed(2)};
const float RW_HALF_L = ${ARENA.halfLength.toFixed(2)};
const float RW_CORNER_R = ${ARENA.cornerRadius.toFixed(2)};
const float RW_GOAL_HW = ${(ARENA.goal.width / 2).toFixed(2)};
const float RW_GOAL_DEPTH = ${ARENA.goal.depth.toFixed(2)};
`;

const VERTEX_SHADER = /* glsl */ `
uniform vec4 uWaves[WAVE_VEC4S]; // per component: [dx,dz,amp,k] [omega,phase,q,0]
uniform float uTime;
#ifndef RING
uniform sampler2D uWakeTex;
uniform vec2 uWakeHalf;  // arena half extents (wake grid footprint)
uniform vec2 uWakeTexel; // 1 / (gridW, gridH)
uniform vec2 uWakeCell;  // meters per texel
#endif

varying vec3 vWorldPos;
varying vec3 vNormal;
varying float vJacobian;
varying float vWaveY;
#if defined(QUALITY_LOW) && !defined(RING)
varying vec2 vWakeRG; // potato: vertex-sampled wake (R height, G foam memory)
#endif

void main() {
  vec3 rest = (modelMatrix * vec4(position, 1.0)).xyz;
  vec2 p0 = rest.xz;

  float att = 1.0;
#ifdef RING
  // Fade the swell toward the horizon so huge outer quads don't alias.
  att = 1.0 - smoothstep(140.0, 460.0, length(p0));
#endif

  // V2: PURE VERTICAL displacement — y matches shared/waves.js height() exactly
  // (theta = k*dot(D,p0) - omega*t + phase; y = sum amp*cos(theta)). No
  // horizontal Q displacement: the rendered surface at (x,z) IS the physics
  // surface at (x,z).
  float y = 0.0;
  float gx = 0.0; // dY/dx
  float gz = 0.0; // dY/dz
  // Gerstner-map pinch jacobian, kept for crest FOAM STYLING only (q no longer
  // moves any vertex).
  float jxx = 1.0, jzz = 1.0, jxz = 0.0;

  for (int i = 0; i < WAVE_COUNT; i++) {
    vec4 A = uWaves[2 * i];
    vec4 B = uWaves[2 * i + 1];
    vec2 D = A.xy;
    float amp = A.z * att;
    float k = A.w;
    float theta = k * dot(D, p0) - B.x * uTime + B.y;
    float s = sin(theta);
    float c = cos(theta);
    y += amp * c;
    float aks = amp * k * s;
    gx -= aks * D.x;
    gz -= aks * D.y;
    float qakc = B.z * amp * k * c; // q·amp·k·cos — crest bookkeeping only
    jxx -= qakc * D.x * D.x;
    jzz -= qakc * D.y * D.y;
    jxz -= qakc * D.x * D.y;
  }

  vJacobian = jxx * jzz - jxz * jxz;
  vWaveY = y;

#ifndef RING
  // Wake grid is cell-centered over the arena footprint (see shared/wake.js),
  // which is exactly the GPU texel-center convention: a direct UV map samples
  // the same bilinear surface the physics does. Mask fades to 0 at the walls
  // so ClampToEdge can't smear wake outside the arena. The R channel is the
  // RAW solver height added at FULL amplitude (no scaling below), so the V3
  // hull-displacement dipole — bow mound + stern trough injected in
  // depositBoatWake — displaces the rendered surface 1:1: driving visibly
  // parts the water.
  vec2 wuv = (p0 + uWakeHalf) / (2.0 * uWakeHalf);
  vec2 rim = abs(p0) - (uWakeHalf - vec2(2.5));
  float mask = (1.0 - smoothstep(0.0, 2.5, rim.x)) * (1.0 - smoothstep(0.0, 2.5, rim.y));
#ifdef QUALITY_LOW
  vWakeRG = vec2(0.0);
#endif
  if (mask > 0.001) {
#ifdef QUALITY_LOW
    // Potato: the ONLY wake tap. Height displaces the vertex; both channels
    // ride a varying so the fragment stage stays wake-tap-free (V5 §1).
    vec2 wrg = texture2D(uWakeTex, wuv).rg * mask;
    vWakeRG = wrg;
    y += wrg.x;
#else
    // Displacement only — ripple NORMALS are computed per-fragment at full
    // solver resolution (the vertex grid is far coarser than the wake grid,
    // and vertex-level shading made moving ripples read as flat paint).
    y += texture2D(uWakeTex, wuv).r * mask;
#endif
  }
#endif

  vec3 wp = vec3(rest.x, rest.y + y, rest.z);
  vWorldPos = wp;
  vNormal = vec3(-gx, 1.0, -gz); // same form as shared/waves.js normal()
  gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
}
`;

const FRAGMENT_SHADER = /* glsl */ `
#include <common>

uniform vec3 uSunDir;
uniform vec3 uDeepColor;
uniform vec3 uShallowColor;
uniform vec3 uFoamColor;
uniform vec3 uFogColor;
uniform float uFogNear;
uniform float uFogFar;
uniform float uAmpSum;
uniform float uTime;
uniform float uWallFoam;
#ifndef RING
uniform sampler2D uWakeTex;
uniform vec2 uWakeHalf;
uniform vec2 uWakeTexel;
uniform vec2 uWakeCell;
#endif

#ifdef ENVMAP_TYPE_CUBE_UV
uniform sampler2D uEnvMap;
#endif
#include <cube_uv_reflection_fragment>

varying vec3 vWorldPos;
varying vec3 vNormal;
varying float vJacobian;
varying float vWaveY;
#if defined(QUALITY_LOW) && !defined(RING)
varying vec2 vWakeRG; // potato: vertex-sampled wake (R height, G foam memory)
#endif

${SKY_SHADER_LIB}

${ARENA_GLSL}

// Two scrolling value-noise octaves — cheap animated surface detail, no textures.
float rwDetail(vec2 p) {
  float n = rwNoise(p * 0.42 + vec2(uTime * 0.55, uTime * 0.31));
  n += 0.5 * rwNoise(p * 1.63 + vec2(-uTime * 0.47, uTime * 0.62));
  return n;
}

#ifndef RING
// Unsigned plan-view distance from p to the nearest wall surface: rounded-corner
// arena boundary ∪ goal cavity boxes (overlapped 1.5 m into the arena so the
// open goal mouth stays foam-free), plus the four goalpost columns.
float rwWallDist(vec2 p) {
  vec2 q = abs(p) - vec2(RW_HALF_W - RW_CORNER_R, RW_HALF_L - RW_CORNER_R);
  float sdArena = length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - RW_CORNER_R;
  vec2 c = vec2(p.x, abs(p.y) - (RW_HALF_L + (RW_GOAL_DEPTH - 1.5) * 0.5));
  vec2 qc = abs(c) - vec2(RW_GOAL_HW, (RW_GOAL_DEPTH + 1.5) * 0.5);
  float sdCav = length(max(qc, 0.0)) + min(max(qc.x, qc.y), 0.0);
  float sd = min(sdArena, sdCav);
  float dPost = length(vec2(abs(p.x) - RW_GOAL_HW, abs(p.y) - RW_HALF_L)) - 0.35;
  return min(abs(sd), abs(dPost));
}
#endif

void main() {
  vec3 N = normalize(vNormal);
  vec3 V = normalize(cameraPosition - vWorldPos);
  vec3 L = normalize(uSunDir);
  float dist = length(vWorldPos - cameraPosition);

#ifndef QUALITY_LOW
  // Detail normals: finite-difference gradient of the scrolling noise, faded
  // with distance to keep the horizon from shimmering (no mips on procedurals).
  // Skipped at potato (QUALITY_LOW) — 6 noise evaluations per fragment.
  float e = 0.35;
  float n0 = rwDetail(vWorldPos.xz);
  vec2 dn = vec2(
    rwDetail(vWorldPos.xz + vec2(e, 0.0)) - n0,
    rwDetail(vWorldPos.xz + vec2(0.0, e)) - n0
  ) * (0.055 / e) * (1.0 - smoothstep(120.0, 320.0, dist));
  N = normalize(vec3(N.x - dn.x, N.y, N.z - dn.y));
#endif

  // Per-pixel wake sample: R = height, G = foam memory (fed by height + its
  // temporal change in update(), decays slower than the ripple).
  float wakeH = 0.0;
  float foamMem = 0.0;
#ifndef RING
#ifdef QUALITY_LOW
  // Potato: zero fragment wake taps — reuse the vertex-stage sample. Churn
  // color + foam memory survive (grid-resolution); per-pixel ripple normals
  // are the sacrifice.
  wakeH = vWakeRG.x;
  foamMem = vWakeRG.y;
#else
  vec2 wuv = (vWorldPos.xz + uWakeHalf) / (2.0 * uWakeHalf);
  vec2 rim = abs(vWorldPos.xz) - (uWakeHalf - vec2(2.5));
  float wmask = (1.0 - smoothstep(0.0, 2.5, rim.x)) * (1.0 - smoothstep(0.0, 2.5, rim.y));
  if (wmask > 0.001) {
    vec2 wk = texture2D(uWakeTex, wuv).rg * wmask;
    wakeH = wk.r;
    foamMem = wk.g;
    // Ripple normals at SOLVER resolution — every expanding ring, wake V, and
    // interference pattern tilts the surface per-pixel and catches the sun.
    float rxp = texture2D(uWakeTex, wuv + vec2(uWakeTexel.x, 0.0)).r;
    float rxm = texture2D(uWakeTex, wuv - vec2(uWakeTexel.x, 0.0)).r;
    float rzp = texture2D(uWakeTex, wuv + vec2(0.0, uWakeTexel.y)).r;
    float rzm = texture2D(uWakeTex, wuv - vec2(0.0, uWakeTexel.y)).r;
    float gxw = wmask * (rxp - rxm) / (2.0 * uWakeCell.x);
    float gzw = wmask * (rzp - rzm) / (2.0 * uWakeCell.y);
    N = normalize(vec3(N.x - gxw * 1.25, N.y, N.z - gzw * 1.25));
  }
#endif
#endif

  float NdV = clamp(dot(N, V), 0.0, 1.0);

  // V2 calm-water retune: deeper teal base; crests read brighter, grazing
  // views read deep and glassy. Ramp is normalized to the (now low) swell sum.
  float hgt = clamp(vWaveY / max(uAmpSum, 1e-3) * 0.5 + 0.5, 0.0, 1.0);
  float rampT = clamp(hgt * 0.5 + (1.0 - NdV) * 0.13, 0.0, 1.0);
  vec3 water = mix(uDeepColor, uShallowColor, rampT);
  // Sun bleeding through crests when looking into the light (cheap subsurface).
  water += uShallowColor * (pow(max(dot(V, -L), 0.0), 3.0) * hgt * 0.3);
  // Churned water lightens even below the foam threshold; the foam MEMORY also
  // milks the water so the trail body reads between the white streaks (V3).
  water = mix(water, uShallowColor, clamp(abs(wakeH) * 0.55 + foamMem * 0.2, 0.0, 0.38));

  // Fresnel-weighted environment reflection: PMREM env from sky.js when bound,
  // otherwise the analytic sky gradient (identical palette).
  float fresnel = 0.02 + 0.98 * pow(1.0 - NdV, 5.0);
  vec3 R = reflect(-V, N);
#ifdef ENVMAP_TYPE_CUBE_UV
  vec3 refl = textureCubeUV(uEnvMap, R, 0.15).rgb;
#else
  vec3 refl = rwSkyColor(normalize(R), L);
#endif

  // --- Foam (V2 §4, V3 trail-first rework): three sources ---
  // Ambient foam (crest pinch + wall band) is assembled FIRST and torn by the
  // global breakup noise; the wake TRAIL is added AFTER at full strength — the
  // churned streak a boat paints must never be dimmed by ambient breakup.
  // 1) Gerstner crest pinch (q styles foam here even though it no longer moves
  //    vertices).
  float crest = smoothstep(0.88, 0.60, vJacobian);
  float foam = crest * 0.3;
#ifndef RING
  // 2) Wall-contact band: churned foam where the surface meets walls/goalposts,
  //    surging with the local water height, edge broken up by animated noise.
  float wallD = rwWallDist(vWorldPos.xz);
  float wchurn = rwNoise(vWorldPos.xz * 2.3 + vec2(uTime * 0.9, -uTime * 0.7));
  wchurn += 0.6 * rwNoise(vWorldPos.xz * 5.7 + vec2(-uTime * 1.3, uTime * 1.1));
  float band = 1.0 - smoothstep(0.1, 1.1 + wchurn * 0.6, wallD);
  float surge = 0.45 + 0.55 * clamp((vWaveY + wakeH) * 3.0 + 0.4, 0.0, 1.0);
  foam += uWallFoam * band * surge * smoothstep(0.3, 1.0, wchurn * 0.7 + band * 0.5);
#endif
  float breakup = rwNoise(vWorldPos.xz * 2.3 + vec2(uTime * 0.8, -uTime * 0.6));
  breakup += 0.5 * rwNoise(vWorldPos.xz * 5.1 - vec2(uTime * 0.5, uTime * 0.9));
  foam = clamp(foam, 0.0, 1.0);
  foam *= smoothstep(0.2, 0.9, breakup * 0.7 + foam * 0.5);
#ifndef RING
  // 3) Wake churn TRAIL (V3 — the star): a thick white body driven by the foam
  //    MEMORY (charged from |h| + |dH/dt| in update(), ~4.5 s decay) plus
  //    instant churn where the bump is right now. Two crossed elongated
  //    octaves tear it into direction-of-travel streaks, and a finer micro
  //    octave — elongated along whichever streak axis wins locally — pokes
  //    bubble-holes and filaments inside the foam body.
  float s1 = rwNoise(vWorldPos.xz * vec2(4.6, 1.3) + vec2(uTime * 0.34, -uTime * 0.11));
  float s2 = rwNoise(vWorldPos.xz * vec2(1.3, 4.6) + vec2(-uTime * 0.12, uTime * 0.37));
  float streak = max(s1, s2);
  vec2 mf = s1 > s2 ? vec2(9.5, 2.8) : vec2(2.8, 9.5);
  float micro = rwNoise(vWorldPos.xz * mf + vec2(uTime * 0.6, uTime * 0.18));
  float churnNow = smoothstep(0.05, 0.30, abs(wakeH));
  float trail = foamMem * (0.38 + 0.36 * streak) + churnNow * 0.24;
  trail *= 0.72 + 0.5 * micro;                 // streaky filaments + pinholes
  trail = clamp(trail, 0.0, 1.0);
  trail *= smoothstep(0.12, 0.5, trail);       // kill the dim haze, keep only the core body
  foam = clamp(foam + trail, 0.0, 1.0);
#endif

  vec3 col = mix(water, refl, fresnel * (1.0 - 0.85 * foam));

  // V2 sun: tight hot core (calm water = mirror-like path) + faint warm haze.
  vec3 H = normalize(L + V);
  float NdH = max(dot(N, H), 0.0);
  col += vec3(1.0, 0.80, 0.52) * (pow(NdH, 640.0) * 1.55 + pow(NdH, 96.0) * 0.07) * (1.0 - foam);
#ifndef QUALITY_LOW
  // Micro-sparkle glints: twinkling cells where the halfway vector aligns,
  // faded with distance so the horizon stays quiet. Skipped at potato.
  float glintN = rwNoise(vWorldPos.xz * 7.0 + vec2(uTime * 1.9, -uTime * 1.6));
  float glint = pow(NdH, 900.0) * smoothstep(0.78, 0.98, glintN) * 4.2;
  glint *= 1.0 - smoothstep(90.0, 260.0, dist);
  col += vec3(1.0, 0.86, 0.62) * glint * (1.0 - foam);
#endif

  // Foam is bright, churned, slightly warm — unmissable white (V2 §4).
  vec3 foamCol = uFoamColor * (0.66 + 0.22 * max(dot(N, L), 0.0));
  col = mix(col, foamCol, foam * 0.85);

  // Horizon fade mirrors scene.fog, but curved (pow) so mid-distance water keeps
  // its own color — V2: reduced far-blend washout. Still reaches 1 at uFogFar so
  // the ring melts cleanly into the sky dome.
  float fogAmt = smoothstep(uFogNear, uFogFar, dist);
  col = mix(col, uFogColor, pow(fogAmt, 1.6));

  gl_FragColor = vec4(col, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

function waterSegments(quality) {
  if (typeof quality === 'number' && quality > 8) return Math.round(quality);
  const key = String(quality ?? 'medium').toLowerCase();
  if (key === 'potato') return 96; // V5 governor floor tier
  if (key === 'low' || key === '0') return 128;
  if (key === 'high' || key === '2') return 352;
  return 256; // 'medium' / 'med' / '1' / unknown — dense enough that every solver ripple displaces real geometry
}

// Potato is the only tier that compiles the QUALITY_LOW shader variant.
function isPotatoTier(quality) {
  return String(quality ?? '').toLowerCase() === 'potato';
}

// Rectangular ring from the inner plane's edge out to the horizon. The innermost
// band's vertices coincide 1:1 with the plane's boundary vertices (same counts,
// same coordinates), so the same vertex displacement leaves no crack.
function buildRingGeometry(innerHx, innerHz, segX, segZ, outerHalf, bands) {
  const per = 2 * (segX + segZ);
  const px = new Float32Array(per);
  const pz = new Float32Array(per);
  let n = 0;
  for (let i = 0; i < segX; i++) { px[n] = -1 + (2 * i) / segX; pz[n] = -1; n++; } // z=-Hz, +x
  for (let j = 0; j < segZ; j++) { px[n] = 1; pz[n] = -1 + (2 * j) / segZ; n++; } // x=+Hx, +z
  for (let i = 0; i < segX; i++) { px[n] = 1 - (2 * i) / segX; pz[n] = 1; n++; }  // z=+Hz, -x
  for (let j = 0; j < segZ; j++) { px[n] = -1; pz[n] = 1 - (2 * j) / segZ; n++; } // x=-Hx, -z

  const positions = new Float32Array((bands + 1) * per * 3);
  let v = 0;
  for (let b = 0; b <= bands; b++) {
    const t = b / bands;
    // Geometric band spacing: dense near the arena, sparse at the horizon.
    const hx = innerHx * Math.pow(outerHalf / innerHx, t);
    const hz = innerHz * Math.pow(outerHalf / innerHz, t);
    for (let p = 0; p < per; p++) {
      positions[v++] = px[p] * hx;
      positions[v++] = 0;
      positions[v++] = pz[p] * hz;
    }
  }

  const indices = new Uint32Array(bands * per * 6);
  let ix = 0;
  for (let b = 0; b < bands; b++) {
    const row = b * per;
    const next = row + per;
    for (let p = 0; p < per; p++) {
      const p1 = (p + 1) % per;
      indices[ix++] = row + p;
      indices[ix++] = row + p1;
      indices[ix++] = next + p1;
      indices[ix++] = row + p;
      indices[ix++] = next + p1;
      indices[ix++] = next + p;
    }
  }

  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new BufferAttribute(positions, 3));
  geometry.setIndex(new BufferAttribute(indices, 1));
  return geometry;
}

export function createWater(waves, quality, opts = {}) {
  // V6 §1: the menu ocean has no arena — opts.wallFoam=false kills the wall band.
  const waveArray = waves.uniformsArray();
  const waveCount = waveArray.length / 8;
  const ampSum = waves.components.reduce((s, c) => s + c.amp, 0);
  const seg = waterSegments(quality);

  const innerHx = ARENA.halfWidth + WATER_MARGIN;
  const innerHz = ARENA.halfLength + WATER_MARGIN;

  // Wake texture — RG float, dims from WAKE constants (= WakeField grid):
  // R refilled from wakeField.data every frame, G is the client-side foam
  // memory (advanced in update() from wake height + its frame-to-frame change).
  const texN = WAKE.gridW * WAKE.gridH;
  const wakeData = new Float32Array(texN * 2);
  const prevWakeH = new Float32Array(texN);
  const wakeTex = new DataTexture(wakeData, WAKE.gridW, WAKE.gridH, RGFormat, FloatType);
  wakeTex.magFilter = LinearFilter;
  wakeTex.minFilter = LinearFilter;
  wakeTex.wrapS = ClampToEdgeWrapping;
  wakeTex.wrapT = ClampToEdgeWrapping;
  wakeTex.generateMipmaps = false;
  wakeTex.needsUpdate = true;

  // Uniform value holders shared between the inner and ring materials, so one
  // write in update()/onBeforeRender feeds both programs.
  const shared = {
    uWaves: { value: waveArray },
    uTime: { value: 0 },
    uSunDir: { value: new Vector3(-0.58, 0.57, -0.58).normalize() },
    uDeepColor: { value: new Color(0x03282f) },     // V2: deeper teal base
    uShallowColor: { value: new Color(0x136d72) },  // V2: tighter, less washed
    uFoamColor: { value: new Color(0xfff4e0) },
    uFogColor: { value: new Color().setRGB(0.82, 0.62, 0.43) },
    uFogNear: { value: 320 },
    uFogFar: { value: 960 },
    uAmpSum: { value: ampSum },
    uWallFoam: { value: opts.wallFoam === false ? 0 : 1 }
  };

  const defines = { WAVE_COUNT: waveCount, WAVE_VEC4S: waveCount * 2 };
  if (isPotatoTier(quality)) defines.QUALITY_LOW = '';

  const material = new ShaderMaterial({
    vertexShader: VERTEX_SHADER,
    fragmentShader: FRAGMENT_SHADER,
    defines: { ...defines },
    uniforms: {
      ...shared,
      uWakeTex: { value: wakeTex },
      uWakeHalf: { value: new Vector2(ARENA.halfWidth, ARENA.halfLength) },
      uWakeTexel: { value: new Vector2(1 / WAKE.gridW, 1 / WAKE.gridH) },
      uWakeCell: {
        value: new Vector2(
          (2 * ARENA.halfWidth) / WAKE.gridW,
          (2 * ARENA.halfLength) / WAKE.gridH
        )
      },
      uEnvMap: { value: null }
    }
  });

  const ringMaterial = new ShaderMaterial({
    vertexShader: VERTEX_SHADER,
    fragmentShader: FRAGMENT_SHADER,
    defines: { ...defines, RING: '' },
    uniforms: { ...shared }
  });

  let geometry = new PlaneGeometry(innerHx * 2, innerHz * 2, seg, seg);
  geometry.rotateX(-Math.PI / 2);
  const mesh = new Mesh(geometry, material);
  mesh.name = 'water';
  mesh.frustumCulled = false; // displaced in the shader; bbox would be stale

  let ringGeometry = buildRingGeometry(innerHx, innerHz, seg, seg, RING_OUTER_HALF, RING_BANDS);
  const ring = new Mesh(ringGeometry, ringMaterial);
  ring.name = 'waterHorizon';
  ring.frustumCulled = false;
  // Child of the main mesh: scene.add(water.mesh) alone brings the horizon too.
  mesh.add(ring);

  // V5 governor knob: retarget segment density + the QUALITY_LOW define
  // in place. The wake DataTexture (and its foam-memory state) is untouched,
  // so churned trails survive a tier step mid-match. Costs one geometry
  // rebuild + (only when crossing the potato boundary) one program compile —
  // tier steps are seconds apart, never per-frame.
  let currentSeg = seg;
  let currentPotato = isPotatoTier(quality);
  function setQuality(tier) {
    const nextSeg = waterSegments(tier);
    const nextPotato = isPotatoTier(tier);
    if (nextSeg !== currentSeg) {
      currentSeg = nextSeg;
      const oldGeo = geometry;
      const oldRing = ringGeometry;
      geometry = new PlaneGeometry(innerHx * 2, innerHz * 2, nextSeg, nextSeg);
      geometry.rotateX(-Math.PI / 2);
      ringGeometry = buildRingGeometry(innerHx, innerHz, nextSeg, nextSeg, RING_OUTER_HALF, RING_BANDS);
      mesh.geometry = geometry;
      ring.geometry = ringGeometry;
      oldGeo.dispose();
      oldRing.dispose();
    }
    if (nextPotato !== currentPotato) {
      currentPotato = nextPotato;
      if (nextPotato) {
        material.defines.QUALITY_LOW = '';
        ringMaterial.defines.QUALITY_LOW = '';
      } else {
        delete material.defines.QUALITY_LOW;
        delete ringMaterial.defines.QUALITY_LOW;
      }
      material.needsUpdate = true; // ENVMAP_* defines (bound below) are preserved
      ringMaterial.needsUpdate = true;
    }
  }

  // scene.environment (PMREM from sky.js) isn't reachable from createWater's
  // signature, so bind it on first render; also mirror scene.fog every frame.
  let boundEnv = null;
  let wakeFilterChecked = false;
  mesh.onBeforeRender = function (renderer, scene) {
    if (!wakeFilterChecked) {
      wakeFilterChecked = true;
      // WebGL2 core cannot LINEAR-filter 32F textures; without the extension the
      // sampler is incomplete and silently reads 0 — every wake trail vanishes.
      // Blocky-but-present beats invisible: fall back to nearest filtering.
      if (renderer.extensions && !renderer.extensions.has('OES_texture_float_linear')) {
        wakeTex.magFilter = NearestFilter;
        wakeTex.minFilter = NearestFilter;
        wakeTex.needsUpdate = true;
      }
    }
    const fog = scene.fog;
    if (fog && fog.isFog) {
      shared.uFogColor.value.copy(fog.color);
      shared.uFogNear.value = fog.near;
      shared.uFogFar.value = fog.far;
    }
    const env = scene.environment;
    if (env && env !== boundEnv && env.mapping === CubeUVReflectionMapping && env.image) {
      boundEnv = env;
      material.uniforms.uEnvMap.value = env;
      // Same CUBEUV define derivation three uses for built-in materials.
      const maxMip = Math.log2(env.image.height) - 2;
      material.defines.ENVMAP_TYPE_CUBE_UV = '';
      material.defines.CUBEUV_MAX_MIP = `${maxMip}.0`;
      material.defines.CUBEUV_TEXEL_WIDTH = 1 / (3 * Math.max(Math.pow(2, maxMip), 7 * 16));
      material.defines.CUBEUV_TEXEL_HEIGHT = 1 / env.image.height;
      material.needsUpdate = true;
    }
  };

  let lastT = 0;
  let primed = false;

  function update(t, wakeField, sunDir) {
    shared.uTime.value = t;
    if (sunDir) shared.uSunDir.value.copy(sunDir);
    if (wakeField && wakeField.data && wakeField.data.length === texN) {
      const src = wakeField.data;
      const dt = primed ? Math.min(Math.max(t - lastT, 0), 0.1) : 0;
      // Foam memory (V3): rate-integrated churn. The drive is |wake height|
      // above a small floor PLUS |dH/dt| (a fast pass swings the surface
      // + mound → − trough in a fraction of a second, so the rate term is what
      // slams the trail to full white behind a boost run); it charges the
      // texel at WAKE.foamChargeRate, saturates at 1, and decays with
      // WAKE.foamDecayTau — slower than the ripple, so the churned streak
      // outlives the waves that made it. Single fused pass, zero allocation.
      const decay = dt > 0 ? Math.exp(-dt / WAKE.foamDecayTau) : 1;
      const invDt = dt > 1e-4 ? 1 / dt : 0;
      const charge = WAKE.foamChargeRate * dt;
      for (let i = 0, j = 0; i < texN; i++, j += 2) {
        const h = src[i];
        const ah = h < 0 ? -h : h;
        const drive = (ah > FOAM_HEIGHT_FLOOR ? ah - FOAM_HEIGHT_FLOOR : 0)
          + Math.abs(h - prevWakeH[i]) * invDt * FOAM_RATE_WEIGHT;
        let f = wakeData[j + 1] * decay + drive * charge;
        if (f > 1) f = 1;
        wakeData[j] = h;
        wakeData[j + 1] = f;
        prevWakeH[i] = h;
      }
      primed = true;
      wakeTex.needsUpdate = true;
    }
    lastT = t;
  }

  function dispose() {
    geometry.dispose();
    ringGeometry.dispose();
    material.dispose();
    ringMaterial.dispose();
    wakeTex.dispose();
  }

  return { mesh, extraMeshes: [ring], update, setQuality, dispose };
}
