// Rocket Wake — golden-hour sky, V2 (DESIGN-V2 §10).
// Procedural FBM cloud deck on the dome (broken cumulus band near the horizon
// with sun-facing silver linings + warm underlit bases, thin cirrus above,
// independent slow drift), aerial perspective (warm haze toward the sun
// azimuth, cool blue-grey away — less washed-out horizon than v1), crisp HDR
// sun disc + subtle glare sprite, PMREM environment re-baked at a slow cadence
// so reflections track the drifting clouds (never per frame). Light rig API is
// unchanged: { sunDir, sunLight, update }. No DOM access; safe to import in
// plain Node.

import {
  AdditiveBlending,
  BackSide,
  Color,
  DataTexture,
  DirectionalLight,
  Fog,
  HemisphereLight,
  LinearFilter,
  Mesh,
  PMREMGenerator,
  Scene,
  ShaderMaterial,
  SphereGeometry,
  Sprite,
  SpriteMaterial,
  Vector3
} from 'three';
import { ARENA } from '../../../shared/constants.js';

const SUN_ELEVATION = (35 * Math.PI) / 180; // late afternoon
const SUN_AZIMUTH = -2.35;                  // rad — sun over the (-x, -z) corner, raking light
const SUN_DISTANCE = 230;                   // directional light position along sunDir
const DOME_RADIUS = 900;
const GLARE_DISTANCE = 780;   // glare sprite: inside the dome, far past gameplay geometry
const ENV_REBAKE_SECONDS = 24; // clouds drift slowly; reflections follow at this cadence

// Fog tint is shared between scene.fog and the dome's waterline color so the
// fogged horizon ring (water.js mirrors scene.fog every frame) melts into the
// dome with no seam. Linear working-space values.
const FOG_R = 0.74;
const FOG_G = 0.55;
const FOG_B = 0.40;

// Shared GLSL: hash/value-noise helpers + the sky gradient. water.js splices
// this into its fragment shader so the fresnel-reflection fallback and the
// horizon fade match the dome exactly. Keep it self-contained (no defines) —
// it compiles inside shaders that know nothing about the cloud octave count.
// Colors are linear-sRGB (working color space).
export const SKY_SHADER_LIB = /* glsl */ `
float rwHash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);
}
float rwNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(rwHash(i), rwHash(i + vec2(1.0, 0.0)), u.x),
    mix(rwHash(i + vec2(0.0, 1.0)), rwHash(i + vec2(1.0, 1.0)), u.x),
    u.y
  );
}
vec3 rwSkyColor(vec3 dir, vec3 sunDir) {
  float h = clamp(dir.y, -1.0, 1.0);
  // Azimuthal alignment with the sun (-1 away … +1 toward), zenith-safe.
  float fl = length(dir.xz);
  float az = fl > 1e-4 ? dot(dir.xz / fl, normalize(sunDir.xz)) : 0.0;
  vec3 zenith = vec3(0.055, 0.160, 0.335);
  vec3 mid    = vec3(0.235, 0.400, 0.575);
  // Aerial perspective: warm haze wedge toward the sun, cool blue-grey away.
  vec3 hazeWarm = vec3(1.000, 0.640, 0.310);
  vec3 hazeCool = vec3(0.440, 0.520, 0.650);
  vec3 horizon = mix(hazeCool, hazeWarm, smoothstep(-0.35, 0.85, az));
  // Converge on the flat fog tint exactly at the waterline (the water ring is
  // 100% scene.fog color where it meets the dome — this kills the seam).
  horizon = mix(vec3(${FOG_R}, ${FOG_G}, ${FOG_B}), horizon, smoothstep(0.0, 0.05, h));
  vec3 col = mix(mid, zenith, smoothstep(0.10, 0.70, h));
  // V2: tighter horizon band than v1 — the pale wash hugs the waterline
  // instead of bleaching the first 20 degrees of sky.
  col = mix(horizon, col, smoothstep(-0.01, 0.16, h));
  float sunAmt = max(dot(dir, sunDir), 0.0);
  // Broad low-altitude forward scattering + tight warm glow around the disc.
  col += vec3(1.00, 0.52, 0.20) * pow(sunAmt, 3.0) * 0.10 * (1.0 - smoothstep(0.0, 0.55, h));
  col += vec3(1.00, 0.55, 0.22) * pow(sunAmt, 8.0) * 0.30;
  col += vec3(1.00, 0.76, 0.46) * pow(sunAmt, 64.0) * 0.55;
  // Below the horizon: deep sea haze (keeps PMREM sensible for down-facing rays).
  col = mix(col, vec3(0.095, 0.150, 0.185), smoothstep(-0.02, -0.30, h));
  return col;
}
`;

const DOME_VERTEX = /* glsl */ `
varying vec3 vDir;
void main() {
  vDir = position;
  vec4 clipPos = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  // Pin the dome to the far plane so it renders behind everything regardless of
  // the camera's far distance (same trick as three's cube background).
  clipPos.z = clipPos.w;
  gl_Position = clipPos;
}
`;

const DOME_FRAGMENT = /* glsl */ `
uniform vec3 uSunDir;
uniform float uTime;
varying vec3 vDir;
${SKY_SHADER_LIB}

#ifndef CLOUD_OCTAVES
#define CLOUD_OCTAVES 4
#endif

// Rotated-lacunarity FBM for the cumulus deck (quality scales the octaves).
float rwFbm(vec2 p) {
  float s = 0.0;
  float a = 0.55;
  for (int i = 0; i < CLOUD_OCTAVES; i++) {
    s += a * rwNoise(p);
    p = mat2(1.62, 1.18, -1.18, 1.62) * p + vec2(9.7, 3.1); // rotate + scale 2
    a *= 0.5;
  }
  return s;
}

void main() {
  vec3 dir = normalize(vDir);
  vec3 sunDir = normalize(uSunDir);
  vec3 col = rwSkyColor(dir, sunDir);
  float cosSun = dot(dir, sunDir);
  float sunAmt = max(cosSun, 0.0);

  // Crisp HDR sun disc — deliberately bright so the PMREM env carries real glints.
  float disc = smoothstep(0.99940, 0.99985, cosSun);
  col += vec3(1.00, 0.86, 0.62) * disc * 24.0;

  // --- Broken cumulus band near the horizon (drawn after the disc: occludes it) ---
  float cumBand = smoothstep(0.015, 0.085, dir.y) * (1.0 - smoothstep(0.30, 0.55, dir.y));
  if (cumBand > 0.003) {
    vec2 cuv = dir.xz / (dir.y + 0.14) * 0.55;
    vec2 drift = vec2(uTime * 0.0040, uTime * -0.0014); // slow, independent of cirrus
    float d = rwFbm(cuv + drift);
    float cov = smoothstep(0.47, 0.78, d);
    // Keep a break right around the disc so the water's sun glints stay alive.
    cov *= 1.0 - 0.8 * smoothstep(0.960, 0.998, cosSun);
    cov *= cumBand;
    if (cov > 0.002) {
      // Density falling off toward the sun ⇒ sun-facing rim ⇒ lit.
      vec2 sunPlan = normalize(sunDir.xz);
      float dSun = rwFbm(cuv + drift + sunPlan * 0.16);
      float lit = clamp((d - dSun) * 4.5 + 0.30, 0.0, 1.0);
      // Warm underlit bases — stronger the lower the sun sits (elevation aware).
      float under = clamp(1.35 - 1.4 * sunDir.y, 0.0, 1.0);
      vec3 shadowCol = vec3(0.400, 0.365, 0.420);           // mauve-grey core
      vec3 baseCol = mix(shadowCol, vec3(0.980, 0.640, 0.440), under);
      vec3 litCol = vec3(1.22, 1.05, 0.88);                 // cream tops (mild HDR)
      vec3 cloudCol = mix(baseCol, litCol, lit);
      // Silver lining: thin sun-facing edges flare where coverage is marginal.
      float edge = cov * (1.0 - cov) * 4.0;
      cloudCol += vec3(1.30, 1.05, 0.80) * edge * pow(sunAmt, 10.0) * 1.4;
      col = mix(col, cloudCol, min(cov * 0.94, 0.94));
    }
  }

  // --- Thin cirrus, higher band, its own slower drift the opposite way ---
  float cirBand = smoothstep(0.16, 0.34, dir.y) * (1.0 - smoothstep(0.72, 0.95, dir.y));
  if (cirBand > 0.002) {
    vec2 iuv = dir.xz / (dir.y + 0.35);
    float n = rwNoise(iuv * vec2(0.70, 2.60) + vec2(-uTime * 0.0016, uTime * 0.0006) + 37.0);
    n += 0.55 * rwNoise(iuv * vec2(1.70, 5.40) + vec2(uTime * 0.0011, uTime * 0.0014));
    float ci = smoothstep(0.88, 1.32, n) * cirBand;
    vec3 cirCol = mix(vec3(0.86, 0.74, 0.68), vec3(1.25, 1.00, 0.80), pow(sunAmt, 4.0));
    col = mix(col, cirCol, min(ci * 0.45, 0.5));
  }

  gl_FragColor = vec4(col, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

function cloudOctaves(quality) {
  const key = String(quality ?? 'med').toLowerCase();
  if (key === 'low' || key === '0') return 3;
  if (key === 'high' || key === '2') return 5;
  return 4;
}

// Procedural glare sprite: tight warm core + wide halo + horizontal streak.
// DataTexture (not canvas) so the module stays DOM-free.
function buildGlareTexture() {
  const size = 64;
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const u = ((x + 0.5) / size) * 2 - 1;
      const v = ((y + 0.5) / size) * 2 - 1;
      const r2 = u * u + v * v;
      const core = Math.exp(-r2 * 14.0);
      const halo = Math.exp(-r2 * 2.4) * 0.5;
      const streak = Math.exp(-v * v * 180.0) * Math.exp(-r2 * 3.0) * 0.35;
      const s = Math.min(core + halo + streak, 1);
      const i = (y * size + x) * 4;
      data[i] = Math.round(255 * s);
      data[i + 1] = Math.round(255 * s * 0.86);
      data[i + 2] = Math.round(255 * s * 0.62);
      data[i + 3] = Math.round(255 * s);
    }
  }
  const tex = new DataTexture(data, size, size);
  tex.magFilter = LinearFilter;
  tex.minFilter = LinearFilter;
  tex.needsUpdate = true;
  return tex;
}

export function createSky(renderer, scene, quality, opts = {}) {
  // V6 §1: the menu's golden-sunset scene reuses this sky with a lower sun.
  const elev = typeof opts.sunElevationDeg === 'number' ? (opts.sunElevationDeg * Math.PI) / 180 : SUN_ELEVATION;
  const azim = typeof opts.sunAzimuthRad === 'number' ? opts.sunAzimuthRad : SUN_AZIMUTH;
  const sunDir = new Vector3(
    Math.cos(elev) * Math.cos(azim),
    Math.sin(elev),
    Math.cos(elev) * Math.sin(azim)
  ).normalize();

  const uniforms = {
    uSunDir: { value: sunDir },
    uTime: { value: 0 }
  };

  const domeGeometry = new SphereGeometry(DOME_RADIUS, 48, 24);
  const domeMaterial = new ShaderMaterial({
    vertexShader: DOME_VERTEX,
    fragmentShader: DOME_FRAGMENT,
    defines: { CLOUD_OCTAVES: cloudOctaves(quality) },
    uniforms,
    side: BackSide,
    depthWrite: false
  });

  // Environment bake: a mesh can only have one parent, so the capture scene
  // keeps its own throwaway mesh sharing geometry + material with the dome.
  // The generator stays alive for the slow re-bake cadence (clouds drift, and
  // glassy V2 water shows a frozen reflection otherwise). fromScene disables
  // tone mapping internally, matching the v1 bake exactly.
  const pmrem = new PMREMGenerator(renderer);
  const envScene = new Scene();
  envScene.add(new Mesh(domeGeometry, domeMaterial));
  let envRT = pmrem.fromScene(envScene, 0.04, 0.1, DOME_RADIUS * 1.3);
  scene.environment = envRT.texture;
  let lastBakeT = 0;
  // The old RT is retired for one update so every material (water rebinds in
  // its onBeforeRender) has moved to the new texture before we free the GPU RT.
  let retiredRT = null;

  const dome = new Mesh(domeGeometry, domeMaterial);
  dome.name = 'skyDome';
  dome.frustumCulled = false; // depth is pinned to far plane; never cull
  scene.add(dome);

  // Subtle glare sprite riding the sun direction. Additive, depth-tested (so
  // the stadium/boats occlude it), fog off (it sits beyond the fog far plane's
  // heavy blend and must not dim).
  const glareTexture = buildGlareTexture();
  const glareMaterial = new SpriteMaterial({
    map: glareTexture,
    blending: AdditiveBlending,
    transparent: true,
    depthWrite: false,
    opacity: 0.4,
    fog: false
  });
  const glare = new Sprite(glareMaterial);
  glare.name = 'sunGlare';
  glare.position.copy(sunDir).multiplyScalar(GLARE_DISTANCE);
  glare.scale.set(120, 120, 1);
  scene.add(glare);

  // Sun — warm key light with a shadow frustum fit to the whole arena volume.
  const sunLight = new DirectionalLight(0xffd2a1, 2.8);
  sunLight.position.copy(sunDir).multiplyScalar(SUN_DISTANCE);
  sunLight.castShadow = true;
  sunLight.shadow.mapSize.set(2048, 2048);
  const arenaRadius = Math.hypot(ARENA.halfWidth, ARENA.halfLength, ARENA.ceiling);
  const shadowCam = sunLight.shadow.camera;
  shadowCam.left = -(arenaRadius + 10);
  shadowCam.right = arenaRadius + 10;
  shadowCam.top = arenaRadius + 10;
  shadowCam.bottom = -(arenaRadius + 10);
  shadowCam.near = SUN_DISTANCE - (arenaRadius + 30);
  shadowCam.far = SUN_DISTANCE + (arenaRadius + 30);
  shadowCam.updateProjectionMatrix();
  sunLight.shadow.bias = -0.0003;
  sunLight.shadow.normalBias = 0.8;
  sunLight.target.position.set(0, 0, 0);
  scene.add(sunLight);
  scene.add(sunLight.target);

  // Cool-blue sky fill over deep-teal water bounce.
  const hemiLight = new HemisphereLight(0xc6d3e6, 0x10424e, 0.55);
  scene.add(hemiLight);

  // V2 aerial perspective: the directional warm/cool haze lives in the dome
  // gradient (rwSkyColor); scene.fog stays a flat THREE.Fog because water.js
  // mirrors it 1:1 — but retuned deeper + pushed out so mid-distance water
  // keeps its color (John: v1 horizon too pale). Color must equal the dome's
  // waterline tint above.
  scene.fog = new Fog(new Color().setRGB(FOG_R, FOG_G, FOG_B), 330, 860);

  function update(t) {
    uniforms.uTime.value = t;
    if (retiredRT) {
      retiredRT.dispose();
      retiredRT = null;
    }
    // Re-bake the env at a slow cadence so reflections track cloud drift.
    // abs() keeps this sane if the time base resets (rejoin).
    if (Math.abs(t - lastBakeT) >= ENV_REBAKE_SECONDS) {
      lastBakeT = t;
      const rt = pmrem.fromScene(envScene, 0.04, 0.1, DOME_RADIUS * 1.3);
      retiredRT = envRT;
      envRT = rt;
      scene.environment = rt.texture;
    }
  }

  function dispose() {
    scene.remove(dome, glare, sunLight, sunLight.target, hemiLight);
    if (scene.environment === envRT.texture) scene.environment = null;
    envRT.dispose();
    if (retiredRT) {
      retiredRT.dispose();
      retiredRT = null;
    }
    pmrem.dispose();
    domeGeometry.dispose();
    domeMaterial.dispose();
    glareMaterial.dispose();
    glareTexture.dispose();
    sunLight.dispose();
    hemiLight.dispose();
  }

  return { sunDir, sunLight, hemiLight, dome, update, dispose };
}
