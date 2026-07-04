// Rocket Wake — ambient life (DESIGN-V2 §10, new in V2).
// Three cheap, fully procedural touches that make the golden hour breathe:
//   1. 4-6 gulls gliding lazy elliptical arcs high over the stadium (one
//      InstancedMesh; two-triangle wings flapped by a vertex-shader sin with a
//      glide/flap envelope; paths always outside the arena bowl airspace),
//   2. a faint mist bank ring far outside the bowl at water level (big soft
//      additive-lite alpha planes on a slowly rotating ring),
//   3. a handful of drifting sparkle motes in the golden light near the camera
//      (shader points, twinkling, wrapped around the camera as it moves).
// Zero assets, zero DOM at module top level, zero allocations per frame.
//
// API: createAmbient(scene, quality) -> { group, update(dt, t, camera), dispose() }

import {
  AdditiveBlending,
  BufferAttribute,
  BufferGeometry,
  DataTexture,
  DoubleSide,
  DynamicDrawUsage,
  Group,
  InstancedBufferAttribute,
  InstancedMesh,
  LinearFilter,
  Mesh,
  MeshBasicMaterial,
  MeshLambertMaterial,
  Object3D,
  PlaneGeometry,
  Points,
  ShaderMaterial,
  Vector3
} from 'three';
import { STADIUM } from '../../../shared/constants.js';

function counts(quality) {
  const key = String(quality ?? 'med').toLowerCase();
  if (key === 'low' || key === '0') return { gulls: 4, mist: 8, motes: 26 };
  if (key === 'high' || key === '2') return { gulls: 6, mist: 12, motes: 60 };
  return { gulls: 5, mist: 10, motes: 42 };
}

// Tiny local LCG — deterministic placement (visual only, never touches shared/).
function makeRng(seed) {
  let s = seed >>> 0;
  return function rng() {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

// ---------------------------------------------------------------- gulls ----

// Per-gull orbit parameters. Ellipse radii always exceed the stadium bowl's
// inner radii (58 x 78) and heights stay far above the arena ceiling (24 m),
// so the paths — radius wobble included — can never enter the bowl airspace.
const GULL_PATHS = [
  { rx: 76, rz: 96, h: 36, speed: 0.095, dir: 1, phase: 0.0, wob: 7, wobS: 0.11, hAmp: 2.6, hS: 0.13 },
  { rx: 88, rz: 108, h: 42, speed: 0.078, dir: -1, phase: 2.1, wob: 9, wobS: 0.09, hAmp: 3.2, hS: 0.10 },
  { rx: 70, rz: 118, h: 33, speed: 0.105, dir: 1, phase: 4.0, wob: 6, wobS: 0.13, hAmp: 2.2, hS: 0.16 },
  { rx: 96, rz: 92, h: 45, speed: 0.083, dir: -1, phase: 1.2, wob: 8, wobS: 0.10, hAmp: 2.9, hS: 0.11 },
  { rx: 82, rz: 124, h: 38, speed: 0.090, dir: 1, phase: 5.3, wob: 10, wobS: 0.08, hAmp: 3.5, hS: 0.09 },
  { rx: 102, rz: 102, h: 47, speed: 0.072, dir: -1, phase: 3.0, wob: 7, wobS: 0.12, hAmp: 2.4, hS: 0.14 }
];

// Smooth closed arc: ellipse orbit + slow radius/height wobble (C1-continuous,
// reads as a lazy spline). Pure function of t so pauses/rejoins stay coherent.
function gullPos(p, t, out) {
  const a = p.dir * p.speed * t + p.phase;
  const rx = p.rx + p.wob * Math.sin(t * p.wobS + p.phase * 2.7);
  const rz = p.rz + p.wob * Math.cos(t * p.wobS * 0.83 + p.phase * 1.9);
  out.set(
    Math.cos(a) * rx,
    p.h + p.hAmp * Math.sin(t * p.hS + p.phase * 3.3),
    Math.sin(a) * rz
  );
  return out;
}

// Gull: 2-tri dart body + one quad (2 tris) per wing, vertex-colored
// grey-white, aFlap weight drives the shader flap (0 body, ~1 at the tips).
function buildGullGeometry() {
  // [x, y, z, flapWeight, r, g, b] per vertex; triangles listed explicitly.
  const nose = [0, -0.01, 0.52, 0, 0.97, 0.97, 0.98];
  const tail = [0, 0.03, -0.5, 0, 0.90, 0.91, 0.93];
  const midL = [-0.1, -0.02, 0.02, 0, 0.96, 0.96, 0.97];
  const midR = [0.1, -0.02, 0.02, 0, 0.96, 0.96, 0.97];
  const rootFL = [-0.08, 0, 0.2, 0.07, 0.92, 0.93, 0.95];
  const rootBL = [-0.08, 0.01, -0.06, 0.07, 0.88, 0.9, 0.93];
  const tipFL = [-1.1, 0.05, -0.02, 1.0, 0.52, 0.55, 0.6];
  const tipBL = [-0.98, 0.06, -0.24, 0.89, 0.5, 0.53, 0.58];
  const rootFR = [0.08, 0, 0.2, 0.07, 0.92, 0.93, 0.95];
  const rootBR = [0.08, 0.01, -0.06, 0.07, 0.88, 0.9, 0.93];
  const tipFR = [1.1, 0.05, -0.02, 1.0, 0.52, 0.55, 0.6];
  const tipBR = [0.98, 0.06, -0.24, 0.89, 0.5, 0.53, 0.58];
  const tris = [
    nose, midL, tail, nose, tail, midR,                      // body
    rootFL, tipFL, rootBL, rootBL, tipFL, tipBL,             // left wing
    rootFR, rootBR, tipFR, rootBR, tipBR, tipFR              // right wing
  ];
  const n = tris.length;
  const pos = new Float32Array(n * 3);
  const col = new Float32Array(n * 3);
  const flap = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const v = tris[i];
    pos[i * 3] = v[0];
    pos[i * 3 + 1] = v[1];
    pos[i * 3 + 2] = v[2];
    flap[i] = v[3];
    col[i * 3] = v[4];
    col[i * 3 + 1] = v[5];
    col[i * 3 + 2] = v[6];
  }
  const geo = new BufferGeometry();
  geo.setAttribute('position', new BufferAttribute(pos, 3));
  geo.setAttribute('color', new BufferAttribute(col, 3));
  geo.setAttribute('aFlap', new BufferAttribute(flap, 1));
  geo.computeVertexNormals();
  return geo;
}

// ----------------------------------------------------------------- mist ----

// Soft mist blob: horizontal + vertical falloff shaped by a couple of sines,
// dense at the waterline, dissolving upward. DataTexture: no canvas, no DOM.
function buildMistTexture() {
  const w = 64;
  const h = 32;
  const data = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    const v = ((y + 0.5) / h) * 2 - 1; // -1 bottom (waterline) … +1 top
    for (let x = 0; x < w; x++) {
      const u = ((x + 0.5) / w) * 2 - 1;
      const horiz = Math.pow(Math.max(1 - u * u, 0), 1.5);
      let vert = Math.pow(Math.max(1 - (v * 0.5 + 0.5), 0), 1.2);
      // soften the very bottom edge (the water plane clips it anyway)
      const bt = Math.min(Math.max((v + 1) / 0.25, 0), 1);
      vert *= bt * bt * (3 - 2 * bt);
      let n = 0.62 + 0.26 * Math.sin(u * 7.1 + Math.sin(v * 5.1) * 1.7) + 0.12 * Math.sin(u * 13.7 - v * 5.2);
      n = Math.min(Math.max(n, 0), 1);
      const a = Math.min(horiz * vert * n, 1);
      const i = (y * w + x) * 4;
      data[i] = 255;
      data[i + 1] = 240;
      data[i + 2] = 224;
      data[i + 3] = Math.round(255 * a);
    }
  }
  const tex = new DataTexture(data, w, h);
  tex.magFilter = LinearFilter;
  tex.minFilter = LinearFilter;
  tex.needsUpdate = true;
  return tex;
}

// ---------------------------------------------------------------- motes ----

const MOTE_VERTEX = /* glsl */ `
attribute float aSeed;
uniform float uTime;
varying float vTw;
void main() {
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  float tw = 0.5 + 0.5 * sin(uTime * (0.9 + fract(aSeed * 7.31) * 1.6) + aSeed * 39.0);
  vTw = tw * tw;
  float px = (18.0 + 14.0 * fract(aSeed * 3.17)) / max(-mv.z, 1.5);
  gl_PointSize = min(px, 5.0);
  gl_Position = projectionMatrix * mv;
}
`;

const MOTE_FRAGMENT = /* glsl */ `
varying float vTw;
void main() {
  vec2 pc = gl_PointCoord * 2.0 - 1.0;
  float r2 = dot(pc, pc);
  if (r2 > 1.0) discard;
  float a = (1.0 - r2) * (1.0 - r2) * vTw;
  gl_FragColor = vec4(vec3(1.00, 0.85, 0.58) * (a * 0.30), 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

const MOTE_HALF = 16;               // wrap box half-extent around the camera (m)
const MOTE_RANGE = MOTE_HALF * 2;

// ------------------------------------------------------------- assembly ----

export function createAmbient(scene, quality) {
  const n = counts(quality);
  const rng = makeRng(0xa1b1e47);
  const group = new Group();
  group.name = 'ambient';

  // --- gulls ---
  const gullGeometry = buildGullGeometry();
  const gullTime = { value: 0 };
  const gullMaterial = new MeshLambertMaterial({ vertexColors: true, side: DoubleSide });
  gullMaterial.onBeforeCompile = (shader) => {
    shader.uniforms.uTime = gullTime;
    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        '#include <common>\nattribute float aFlap;\nattribute float aPhase;\nuniform float uTime;'
      )
      .replace(
        '#include <begin_vertex>',
        /* glsl */ `#include <begin_vertex>
        // Glide/flap envelope: long glides with bursts of flapping, offset per bird.
        float rwEnv = 0.14 + 0.86 * pow(0.5 + 0.5 * sin(uTime * 0.27 + aPhase * 7.0), 3.0);
        float rwFlap = sin(uTime * 7.5 + aPhase * 11.0) * rwEnv;
        transformed.y += rwFlap * aFlap * 0.55;
        transformed.z += abs(rwFlap) * aFlap * 0.06;`
      );
  };
  gullMaterial.customProgramCacheKey = () => 'rw-gulls';
  const gulls = new InstancedMesh(gullGeometry, gullMaterial, n.gulls);
  gulls.name = 'gulls';
  gulls.instanceMatrix.setUsage(DynamicDrawUsage);
  gulls.frustumCulled = false; // instances orbit a 250 m ring; skip stale bounds
  const gullPhases = new Float32Array(n.gulls);
  for (let i = 0; i < n.gulls; i++) gullPhases[i] = GULL_PATHS[i].phase;
  gullGeometry.setAttribute('aPhase', new InstancedBufferAttribute(gullPhases, 1));
  group.add(gulls);

  // --- mist bank ring ---
  const mistTexture = buildMistTexture();
  const mistMaterial = new MeshBasicMaterial({
    map: mistTexture,
    color: 0xffe2c2,
    transparent: true,
    opacity: 0.13,
    blending: AdditiveBlending, // additive-lite: faint warm haze, never muddy
    depthWrite: false,
    side: DoubleSide,
    fog: false
  });
  const mistGeometry = new PlaneGeometry(220, 30);
  const mistGroup = new Group();
  mistGroup.name = 'mistRing';
  const mistRx = STADIUM.innerRz * 4.3;  // ~335 m — far outside the floating bowl
  for (let i = 0; i < n.mist; i++) {
    const a = (i / n.mist) * Math.PI * 2 + (rng() - 0.5) * 0.3;
    const r = mistRx + (rng() - 0.5) * 70;
    const plane = new Mesh(mistGeometry, mistMaterial);
    plane.position.set(Math.cos(a) * r, 4.5, Math.sin(a) * r * 1.12);
    plane.scale.set(0.85 + rng() * 0.5, 0.75 + rng() * 0.45, 1);
    plane.lookAt(0, 4.5, 0);
    mistGroup.add(plane);
  }
  group.add(mistGroup);

  // --- sparkle motes ---
  const motePositions = new Float32Array(n.motes * 3);
  const moteVel = new Float32Array(n.motes * 3);
  const moteSeeds = new Float32Array(n.motes);
  for (let i = 0; i < n.motes; i++) {
    motePositions[i * 3] = (rng() - 0.5) * MOTE_RANGE;
    motePositions[i * 3 + 1] = 2 + rng() * 12;
    motePositions[i * 3 + 2] = (rng() - 0.5) * MOTE_RANGE;
    moteVel[i * 3] = (rng() - 0.5) * 0.24;
    moteVel[i * 3 + 1] = -0.015 + (rng() - 0.5) * 0.06;
    moteVel[i * 3 + 2] = (rng() - 0.5) * 0.24;
    moteSeeds[i] = rng() * 100;
  }
  const moteGeometry = new BufferGeometry();
  const motePosAttr = new BufferAttribute(motePositions, 3);
  motePosAttr.setUsage(DynamicDrawUsage);
  moteGeometry.setAttribute('position', motePosAttr);
  moteGeometry.setAttribute('aSeed', new BufferAttribute(moteSeeds, 1));
  const moteMaterial = new ShaderMaterial({
    vertexShader: MOTE_VERTEX,
    fragmentShader: MOTE_FRAGMENT,
    uniforms: { uTime: { value: 0 } },
    blending: AdditiveBlending,
    transparent: true,
    depthWrite: false
  });
  const motes = new Points(moteGeometry, moteMaterial);
  motes.name = 'sparkleMotes';
  motes.frustumCulled = false; // positions stream every frame; bounds go stale
  group.add(motes);

  scene.add(group);

  // Preallocated temps — update() allocates nothing.
  const dummy = new Object3D();
  dummy.rotation.order = 'YXZ';
  const tmpA = new Vector3();
  const tmpB = new Vector3();

  function update(dt, t, camera) {
    const step = dt > 0 ? Math.min(dt, 0.1) : 0;

    // Gulls: sample the arc now and slightly ahead → heading, pitch, bank.
    gullTime.value = t;
    for (let i = 0; i < n.gulls; i++) {
      const p = GULL_PATHS[i];
      gullPos(p, t, tmpA);
      gullPos(p, t + 0.06, tmpB);
      tmpB.sub(tmpA);
      const len = tmpB.length();
      const yaw = Math.atan2(tmpB.x, tmpB.z);
      const pitch = len > 1e-6 ? Math.asin(Math.max(-1, Math.min(1, tmpB.y / len))) : 0;
      // Bank into the turn (dir>0 orbits counterclockwise → roll left) + wobble.
      const bank = -p.dir * 0.3 + 0.1 * Math.sin(t * 0.5 + p.phase);
      dummy.position.copy(tmpA);
      dummy.rotation.set(-pitch, yaw, bank);
      dummy.updateMatrix();
      gulls.setMatrixAt(i, dummy.matrix);
    }
    gulls.instanceMatrix.needsUpdate = true;

    // Mist: the whole ring drifts slowly; opacity breathes a touch.
    mistGroup.rotation.y = t * 0.004;
    mistMaterial.opacity = 0.105 + 0.035 * (0.5 + 0.5 * Math.sin(t * 0.043));

    // Motes: drift, twinkle, wrap into a box that follows the camera.
    moteMaterial.uniforms.uTime.value = t;
    if (camera) {
      const cx = camera.position.x;
      const cy = camera.position.y;
      const cz = camera.position.z;
      const loY = Math.max(0.35, cy - MOTE_HALF * 0.5);
      for (let i = 0; i < n.motes; i++) {
        const j = i * 3;
        let x = motePositions[j] + moteVel[j] * step;
        let y = motePositions[j + 1] + moteVel[j + 1] * step;
        let z = motePositions[j + 2] + moteVel[j + 2] * step;
        x = cx - MOTE_HALF + (((x - cx + MOTE_HALF) % MOTE_RANGE) + MOTE_RANGE) % MOTE_RANGE;
        z = cz - MOTE_HALF + (((z - cz + MOTE_HALF) % MOTE_RANGE) + MOTE_RANGE) % MOTE_RANGE;
        y = loY + (((y - loY) % MOTE_HALF) + MOTE_HALF) % MOTE_HALF;
        motePositions[j] = x;
        motePositions[j + 1] = y;
        motePositions[j + 2] = z;
      }
      motePosAttr.needsUpdate = true;
    }
  }

  function dispose() {
    scene.remove(group);
    gullGeometry.dispose();
    gullMaterial.dispose();
    mistGeometry.dispose();
    mistMaterial.dispose();
    mistTexture.dispose();
    moteGeometry.dispose();
    moteMaterial.dispose();
  }

  return { group, update, dispose };
}
