// Rocket Wake — water surface (DESIGN §9 water.js).
// Custom ShaderMaterial: vertex runs the EXACT Gerstner sum from shared/waves.js
// (uniform vec4 pairs from waves.uniformsArray()) with full horizontal Q
// displacement, plus the wake heightfield from a float DataTexture, plus the
// analytic normal from the same partial derivatives. Fragment: deep/shallow
// ramp, fresnel-weighted PMREM env reflection (scene.environment from sky.js,
// bound lazily via onBeforeRender), Blinn sun specular, jacobian/wake foam,
// and two scrolling procedural noise octaves for detail normals.
// A cheap rectangular-ring mesh extends the same swell to the horizon.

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
  RedFormat,
  ShaderMaterial,
  Vector2,
  Vector3
} from 'three';
import { ARENA, WAKE } from '../../../shared/constants.js';
import { SKY_SHADER_LIB } from './sky.js';

const WATER_MARGIN = 24;      // inner mesh extends this far beyond the arena walls
const RING_OUTER_HALF = 1000; // outer ring half-extent (fully fogged well before this)
const RING_BANDS = 26;        // geometric distance bands in the ring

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
varying float vWakeH;

void main() {
  vec3 rest = (modelMatrix * vec4(position, 1.0)).xyz;
  vec2 p0 = rest.xz;

  float att = 1.0;
#ifdef RING
  // Fade the swell toward the horizon so huge outer quads don't alias.
  att = 1.0 - smoothstep(140.0, 460.0, length(p0));
#endif

  vec3 disp = vec3(0.0);
  vec3 tx = vec3(1.0, 0.0, 0.0); // d(surface)/d(rest.x)
  vec3 tz = vec3(0.0, 0.0, 1.0); // d(surface)/d(rest.z)

  for (int i = 0; i < WAVE_COUNT; i++) {
    vec4 A = uWaves[2 * i];
    vec4 B = uWaves[2 * i + 1];
    vec2 D = A.xy;
    float amp = A.z * att;
    float k = A.w;
    // Matches shared/waves.js displace(): theta = k*dot(D,p0) - omega*t + phase.
    float theta = k * dot(D, p0) - B.x * uTime + B.y;
    float s = sin(theta);
    float c = cos(theta);
    float qa = B.z * amp; // q * amp — horizontal Q displacement scale
    disp.xz -= qa * D * s;
    disp.y += amp * c;
    float qakc = qa * k * c;
    float aks = amp * k * s;
    tx.x -= qakc * D.x * D.x;
    tx.z -= qakc * D.x * D.y;
    tx.y -= aks * D.x;
    tz.x -= qakc * D.x * D.y;
    tz.z -= qakc * D.y * D.y;
    tz.y -= aks * D.y;
  }

  // Horizontal jacobian of the Gerstner map: pinches (< 1) where crests bunch.
  vJacobian = tx.x * tz.z - tx.z * tz.x;
  vWaveY = disp.y;

  float wakeH = 0.0;
#ifndef RING
  // Wake grid is cell-centered over the arena footprint (see shared/wake.js),
  // which is exactly the GPU texel-center convention: a direct UV map samples
  // the same bilinear surface the physics does. Mask fades to 0 at the walls
  // so ClampToEdge can't smear wake outside the arena.
  vec2 wuv = (p0 + uWakeHalf) / (2.0 * uWakeHalf);
  vec2 rim = abs(p0) - (uWakeHalf - vec2(2.5));
  float mask = (1.0 - smoothstep(0.0, 2.5, rim.x)) * (1.0 - smoothstep(0.0, 2.5, rim.y));
  if (mask > 0.001) {
    wakeH = texture2D(uWakeTex, wuv).r * mask;
    float hxp = texture2D(uWakeTex, wuv + vec2(uWakeTexel.x, 0.0)).r;
    float hxm = texture2D(uWakeTex, wuv - vec2(uWakeTexel.x, 0.0)).r;
    float hzp = texture2D(uWakeTex, wuv + vec2(0.0, uWakeTexel.y)).r;
    float hzm = texture2D(uWakeTex, wuv - vec2(0.0, uWakeTexel.y)).r;
    disp.y += wakeH;
    tx.y += mask * (hxp - hxm) / (2.0 * uWakeCell.x);
    tz.y += mask * (hzp - hzm) / (2.0 * uWakeCell.y);
  }
#endif
  vWakeH = wakeH;

  vec3 wp = rest + disp;
  vWorldPos = wp;
  vNormal = cross(tz, tx); // +Y-oriented; normalized in the fragment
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

#ifdef ENVMAP_TYPE_CUBE_UV
uniform sampler2D uEnvMap;
#endif
#include <cube_uv_reflection_fragment>

varying vec3 vWorldPos;
varying vec3 vNormal;
varying float vJacobian;
varying float vWaveY;
varying float vWakeH;

${SKY_SHADER_LIB}

// Two scrolling value-noise octaves — cheap animated surface detail, no textures.
float rwDetail(vec2 p) {
  float n = rwNoise(p * 0.42 + vec2(uTime * 0.55, uTime * 0.31));
  n += 0.5 * rwNoise(p * 1.63 + vec2(-uTime * 0.47, uTime * 0.62));
  return n;
}

void main() {
  vec3 N = normalize(vNormal);
  vec3 V = normalize(cameraPosition - vWorldPos);
  vec3 L = normalize(uSunDir);
  float dist = length(vWorldPos - cameraPosition);

  // Detail normals: finite-difference gradient of the scrolling noise, faded
  // with distance to keep the horizon from shimmering (no mips on procedurals).
  float e = 0.35;
  float n0 = rwDetail(vWorldPos.xz);
  vec2 dn = vec2(
    rwDetail(vWorldPos.xz + vec2(e, 0.0)) - n0,
    rwDetail(vWorldPos.xz + vec2(0.0, e)) - n0
  ) * (0.055 / e) * (1.0 - smoothstep(120.0, 320.0, dist));
  N = normalize(vec3(N.x - dn.x, N.y, N.z - dn.y));

  float NdV = clamp(dot(N, V), 0.0, 1.0);

  // Deep/shallow ramp by wave height + view angle: crests read brighter,
  // grazing views read deep and glassy.
  float hgt = clamp(vWaveY / max(uAmpSum, 1e-3) * 0.5 + 0.5, 0.0, 1.0);
  float rampT = clamp(hgt * 0.55 + (1.0 - NdV) * 0.15, 0.0, 1.0);
  vec3 water = mix(uDeepColor, uShallowColor, rampT);
  // Sun bleeding through crests when looking into the light (cheap subsurface).
  water += uShallowColor * (pow(max(dot(V, -L), 0.0), 3.0) * hgt * 0.4);
  // Churned water lightens even below the foam threshold.
  water = mix(water, uShallowColor, clamp(vWakeH * 0.8, 0.0, 0.35));

  // Fresnel-weighted environment reflection: PMREM env from sky.js when bound,
  // otherwise the analytic sky gradient (identical palette).
  float fresnel = 0.02 + 0.98 * pow(1.0 - NdV, 5.0);
  vec3 R = reflect(-V, N);
#ifdef ENVMAP_TYPE_CUBE_UV
  vec3 refl = textureCubeUV(uEnvMap, R, 0.15).rgb;
#else
  vec3 refl = rwSkyColor(normalize(R), L);
#endif

  // Foam: wake above 0.12 m (spec threshold) or Gerstner jacobian pinch.
  float crest = smoothstep(0.88, 0.60, vJacobian);
  float wakeFoam = smoothstep(0.12, 0.30, vWakeH);
  float foam = clamp(crest * 0.85 + wakeFoam, 0.0, 1.0);
  float breakup = rwNoise(vWorldPos.xz * 2.3 + vec2(uTime * 0.8, -uTime * 0.6));
  breakup += 0.5 * rwNoise(vWorldPos.xz * 5.1 - vec2(uTime * 0.5, uTime * 0.9));
  foam *= smoothstep(0.25, 0.95, breakup * 0.8 + foam * 0.35);

  vec3 col = mix(water, refl, fresnel * (1.0 - 0.85 * foam));

  // Blinn sun specular: tight hot core + broad warm glitter path.
  vec3 H = normalize(L + V);
  float NdH = max(dot(N, H), 0.0);
  col += vec3(1.0, 0.80, 0.52) * (pow(NdH, 240.0) * 2.4 + pow(NdH, 48.0) * 0.22) * (1.0 - foam);

  // Foam is bright and slightly warm, shaped by sun exposure.
  col = mix(col, uFoamColor * (0.75 + 0.25 * max(dot(N, L), 0.0)), foam);

  // Horizon fade mirrors scene.fog so the ring melts into the sky dome.
  col = mix(col, uFogColor, smoothstep(uFogNear, uFogFar, dist));

  gl_FragColor = vec4(col, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

function waterSegments(quality) {
  if (typeof quality === 'number' && quality > 8) return Math.round(quality);
  const key = String(quality ?? 'medium').toLowerCase();
  if (key === 'low' || key === '0') return 96;
  if (key === 'high' || key === '2') return 224;
  return 160; // 'medium' / 'med' / '1' / unknown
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

export function createWater(waves, quality) {
  const waveArray = waves.uniformsArray();
  const waveCount = waveArray.length / 8;
  const ampSum = waves.components.reduce((s, c) => s + c.amp, 0);
  const seg = waterSegments(quality);

  const innerHx = ARENA.halfWidth + WATER_MARGIN;
  const innerHz = ARENA.halfLength + WATER_MARGIN;

  // Wake heightfield texture — refilled from wakeField.data every frame.
  const wakeData = new Float32Array(WAKE.gridW * WAKE.gridH);
  const wakeTex = new DataTexture(wakeData, WAKE.gridW, WAKE.gridH, RedFormat, FloatType);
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
    uDeepColor: { value: new Color(0x06333e) },
    uShallowColor: { value: new Color(0x1e7f86) },
    uFoamColor: { value: new Color(0xfff4e0) },
    uFogColor: { value: new Color().setRGB(0.82, 0.62, 0.43) },
    uFogNear: { value: 260 },
    uFogFar: { value: 840 },
    uAmpSum: { value: ampSum }
  };

  const defines = { WAVE_COUNT: waveCount, WAVE_VEC4S: waveCount * 2 };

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

  const geometry = new PlaneGeometry(innerHx * 2, innerHz * 2, seg, seg);
  geometry.rotateX(-Math.PI / 2);
  const mesh = new Mesh(geometry, material);
  mesh.name = 'water';
  mesh.frustumCulled = false; // displaced in the shader; bbox would be stale

  const ringGeometry = buildRingGeometry(innerHx, innerHz, seg, seg, RING_OUTER_HALF, RING_BANDS);
  const ring = new Mesh(ringGeometry, ringMaterial);
  ring.name = 'waterHorizon';
  ring.frustumCulled = false;
  // Child of the main mesh: scene.add(water.mesh) alone brings the horizon too.
  mesh.add(ring);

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

  function update(t, wakeField, sunDir) {
    shared.uTime.value = t;
    if (sunDir) shared.uSunDir.value.copy(sunDir);
    if (wakeField && wakeField.data && wakeField.data.length === wakeData.length) {
      wakeData.set(wakeField.data);
      wakeTex.needsUpdate = true;
    }
  }

  function dispose() {
    geometry.dispose();
    ringGeometry.dispose();
    material.dispose();
    ringMaterial.dispose();
    wakeTex.dispose();
  }

  return { mesh, extraMeshes: [ring], update, dispose };
}
