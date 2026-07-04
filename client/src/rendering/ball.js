// Rocket Wake — beach ball mesh (DESIGN.md §9, DESIGN-V2 §3 visual pass).
// 6-gore beach ball: procedural CanvasTexture (6 clean saturated gores + white
// caps + subtle vinyl weld seams), slight clearcoat vinyl.
// V2 additions:
//  - squash-and-stretch: impacts detected from frame-to-frame velocity
//    discontinuity (|dv| > ~6 m/s) squash the ball 1.25x along the impact
//    normal, recovering in BALL.squashTime with a slight overshoot. Scale
//    only, never permanent — the transform snaps back to exactly identity.
//  - wet sheen: faint darker band + specular (roughness-drop) boost near the
//    waterline while floating, mixed by world-y in onBeforeCompile.
// Structure: the returned object is a Group (name 'ball', same .update API).
// Squash lives on the group (world-oriented axis + scale) while the sphere
// inside carries the gore spin — a lone Mesh can't hold a world-fixed squash
// axis and a spinning texture at once (three applies scale in local space).
// No document/window access at module scope — the canvas is created lazily
// inside createBallMesh so this file imports cleanly in plain Node.

import {
  CanvasTexture, Group, Mesh, MeshPhysicalMaterial, Quaternion, SphereGeometry,
  SRGBColorSpace, Vector3
} from 'three';
import { BALL, WATER } from '../../../shared/constants.js';

// ---- per-frame scratch (update runs every rAF — never allocate there).
// Pure scratch only: overwritten before use within a single update call, so
// safe even if a second ball (e.g. a replay scene) exists.
const _spinAxis = new Vector3();
const _dq = new Quaternion();
const _vNow = new Vector3();
const _dv = new Vector3();
const _UP = new Vector3(0, 1, 0);

// ---- squash-and-stretch tuning (derived from shared constants, V2 §3) ----
const SQUASH_DELTA = 0.2;                        // 1 − 0.2 = 0.8 along ⇒ 1.25x squash
const SQUASH_OMEGA = Math.PI / BALL.squashTime;  // negative (stretch) lobe peaks at t = squashTime
const SQUASH_DECAY = 1.2 / BALL.squashTime;      // envelope ≈ 0.30 at t = squashTime ⇒ ~6% overshoot
const SQUASH_MIN_ENV = 0.03;                     // below this the wobble is invisible — snap to identity
const SQUASH_RETRIGGER_T = 0.05;                 // ignore new impacts for the first 50 ms of a squash
const IMPACT_DV = 6;                             // m/s velocity discontinuity that counts as an impact
const TELEPORT_DIST = 6;                         // m per frame ⇒ kickoff/goal reset, not motion

// ---- wet sheen tuning ----
const WET_RAMP_DEPTH = 0.35 * BALL.radius;       // bottom this deep ⇒ fully wet
const WET_RISE_RATE = 10;                        // per second entering water
const WET_DRY_RATE = 1.4;                        // per second drying off after leaving

const WET_VERT_PARS = /* glsl */ '\nvarying float vWorldY;\n';
const WET_VERT_MAIN = /* glsl */ `
  vWorldY = ( modelMatrix * vec4( transformed, 1.0 ) ).y;`;
const WET_FRAG_PARS = /* glsl */ `
varying float vWorldY;
uniform float uWetness;
uniform float uWaterY;
`;
// Darker film below the surface + a tighter band hugging the waterline.
const WET_FRAG_DIFFUSE = /* glsl */ `
  float rwWetBelow = 1.0 - smoothstep( uWaterY + 0.05, uWaterY + 0.45, vWorldY );
  float rwWetBand  = 1.0 - smoothstep( 0.0, 0.55, abs( vWorldY - uWaterY ) );
  float rwWetMask  = uWetness * min( 1.0, max( rwWetBelow * 0.75, rwWetBand ) );
  diffuseColor.rgb *= 1.0 - 0.16 * rwWetMask;`;
// Wet vinyl ⇒ tight specular highlights: pull roughness down inside the mask.
const WET_FRAG_ROUGH = /* glsl */ `
  roughnessFactor = mix( roughnessFactor, 0.1, 0.85 * rwWetMask );`;

function makeGoreTexture() {
  const canvas = document.createElement('canvas');
  canvas.width = 1024;
  canvas.height = 512;
  const ctx = canvas.getContext('2d');
  const W = canvas.width;
  const H = canvas.height;

  // Equirect mapping: vertical stripes become gores on the sphere.
  // V2: 6 clean SATURATED gores (classic red/amber/blue x2) — high contrast so
  // the spin reads from across the arena.
  const gores = ['#ff2e1f', '#ffc400', '#1668ff', '#ff2e1f', '#ffc400', '#1668ff'];
  const w = W / 6;
  for (let i = 0; i < 6; i++) {
    ctx.fillStyle = gores[i];
    ctx.fillRect(Math.floor(i * w), 0, Math.ceil(w) + 1, H);
  }

  // Subtle vinyl depth: each gore darkens a touch toward its welded edges.
  for (let i = 0; i < 6; i++) {
    const x0 = i * w;
    const g = ctx.createLinearGradient(x0, 0, x0 + w, 0);
    g.addColorStop(0, 'rgba(0,0,0,0.08)');
    g.addColorStop(0.2, 'rgba(0,0,0,0)');
    g.addColorStop(0.8, 'rgba(0,0,0,0)');
    g.addColorStop(1, 'rgba(0,0,0,0.08)');
    ctx.fillStyle = g;
    ctx.fillRect(Math.floor(x0), 0, Math.ceil(w) + 1, H);
  }

  // Vinyl weld seams between gores: thin dark weld + faint highlight bead on
  // each side (kept subtle — they should read only up close).
  for (let i = 0; i < 6; i++) {
    const x = Math.round(i * w);
    ctx.fillStyle = 'rgba(255,255,255,0.28)';
    ctx.fillRect(x - 3, 0, 2, H);
    ctx.fillRect(x + 1, 0, 2, H);
    ctx.fillStyle = 'rgba(0,0,0,0.30)';
    ctx.fillRect(x - 1, 0, 2, H);
  }
  // wrap seam at the right edge (same weld as x=0)
  ctx.fillStyle = 'rgba(255,255,255,0.28)';
  ctx.fillRect(W - 3, 0, 2, H);
  ctx.fillStyle = 'rgba(0,0,0,0.30)';
  ctx.fillRect(W - 1, 0, 1, H);

  // White pole caps (full-width bands in equirect space) + cap weld rings.
  const cap = 30;
  ctx.fillStyle = '#f7f5ef';
  ctx.fillRect(0, 0, W, cap);
  ctx.fillRect(0, H - cap, W, cap);
  ctx.fillStyle = 'rgba(0,0,0,0.22)';
  ctx.fillRect(0, cap - 2, W, 3);
  ctx.fillRect(0, H - cap - 1, W, 3);
  ctx.fillStyle = 'rgba(255,255,255,0.30)';
  ctx.fillRect(0, cap + 1, W, 2);
  ctx.fillRect(0, H - cap - 3, W, 2);

  // Tiny inflation valve on an amber gore near the top cap — pure vinyl flair.
  const vx = Math.round(1.5 * w);
  const vy = 92;
  ctx.beginPath();
  ctx.arc(vx, vy, 11, 0, Math.PI * 2);
  ctx.fillStyle = 'rgba(250,248,240,0.9)';
  ctx.fill();
  ctx.lineWidth = 3;
  ctx.strokeStyle = 'rgba(0,0,0,0.32)';
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(vx, vy, 4, 0, Math.PI * 2);
  ctx.fillStyle = 'rgba(0,0,0,0.20)';
  ctx.fill();

  const tex = new CanvasTexture(canvas);
  tex.colorSpace = SRGBColorSpace;
  tex.anisotropy = 8;
  return tex;
}

export function createBallMesh() {
  // Shared uniform handles — bound into the compiled program in
  // onBeforeCompile, driven from update(). Works no matter when the material
  // actually compiles.
  const wetUniforms = {
    uWetness: { value: 0 },
    uWaterY: { value: WATER.level }
  };

  const material = new MeshPhysicalMaterial({
    map: makeGoreTexture(),
    roughness: 0.45,
    metalness: 0,
    clearcoat: 0.55,          // slight clearcoat — vinyl, not showroom lacquer
    clearcoatRoughness: 0.32,
    sheen: 0.35,
    sheenRoughness: 0.6,
    sheenColor: 0xffffff
  });
  material.onBeforeCompile = (shader) => {
    shader.uniforms.uWetness = wetUniforms.uWetness;
    shader.uniforms.uWaterY = wetUniforms.uWaterY;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>' + WET_VERT_PARS)
      .replace('#include <begin_vertex>', '#include <begin_vertex>' + WET_VERT_MAIN);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>' + WET_FRAG_PARS)
      .replace('#include <map_fragment>', '#include <map_fragment>' + WET_FRAG_DIFFUSE)
      .replace('#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>' + WET_FRAG_ROUGH);
  };
  material.customProgramCacheKey = () => 'rw-ball-wet-v2';

  const sphere = new Mesh(new SphereGeometry(BALL.radius, 48, 32), material);
  sphere.name = 'ball-sphere';
  sphere.castShadow = true;
  sphere.receiveShadow = true;

  // Root carries position + world-oriented squash (quaternion aims local Y
  // along the impact normal, scale squashes that local Y). The sphere inside
  // carries the accumulated gore spin, counter-rotated by the root's
  // orientation so the spin stays world-correct during a squash.
  const root = new Group();
  root.name = 'ball';
  root.add(sphere);

  // ---- per-instance state (closure — a second ball must not share these) --
  const prevPos = new Vector3();
  const prevVel = new Vector3();
  const spinQ = new Quaternion();   // accumulated world-space spin
  let havePrev = false;             // prevPos valid
  let haveVel = false;              // prevVel valid (⇒ dv is meaningful)
  let squashActive = false;
  let squashT = 0;
  let squashAmp = 0;
  let wet = 0;

  // state: { pos: {x,y,z}, vel?: {x,y,z}, spin: {x,y,z} } (world units/rad/s,
  // per protocol — prediction/replay render states carry vel; if absent it is
  // derived from position deltas). dt is the render-frame delta; defaults to
  // one 60 Hz tick when omitted.
  root.update = function update(state, dt = 1 / 60) {
    const p = state.pos;

    // -- teleport guard: kickoff/goal resets snap the ball across the arena;
    //    that discontinuity is not an impact and must not squash.
    let teleported = false;
    if (havePrev) {
      const dx = p.x - prevPos.x;
      const dy = p.y - prevPos.y;
      const dz = p.z - prevPos.z;
      if (dx * dx + dy * dy + dz * dz > TELEPORT_DIST * TELEPORT_DIST) {
        teleported = true;
        haveVel = false;
      }
    }

    // -- velocity this frame: prefer the wire/interpolated velocity, fall
    //    back to a position-delta estimate.
    let velValid = false;
    const sv = state.vel;
    if (sv) {
      _vNow.set(sv.x, sv.y, sv.z);
      velValid = true;
    } else if (havePrev && !teleported && dt > 1e-4) {
      const idt = 1 / dt;
      _vNow.set((p.x - prevPos.x) * idt, (p.y - prevPos.y) * idt, (p.z - prevPos.z) * idt);
      velValid = true;
    }

    // -- impact detection: frame-to-frame velocity discontinuity.
    if (velValid && haveVel && !teleported) {
      _dv.subVectors(_vNow, prevVel);
      const m = _dv.length();
      if (m > IMPACT_DV && (!squashActive || squashT > SQUASH_RETRIGGER_T)) {
        squashActive = true;
        squashT = 0;
        // harder hits squash fully; threshold-grazing ones still visibly pop
        squashAmp = Math.min(1, 0.7 + 0.3 * (m - IMPACT_DV) / 12);
        _dv.multiplyScalar(1 / m); // impact normal = direction of the impulse
        root.quaternion.setFromUnitVectors(_UP, _dv);
      }
    }
    if (velValid) {
      prevVel.copy(_vNow);
      haveVel = true;
    }
    prevPos.set(p.x, p.y, p.z);
    havePrev = true;

    root.position.set(p.x, p.y, p.z);

    // -- squash envelope: decaying cosine — full squash at t=0, zero at
    //    squashTime/2, slight stretch overshoot peaking at squashTime, then
    //    dies out. Analytic in t ⇒ stable for any frame dt, and it always
    //    ends by snapping the transform back to exact identity.
    if (squashActive) {
      squashT += dt;
      const env = squashAmp * Math.exp(-SQUASH_DECAY * squashT);
      if (env < SQUASH_MIN_ENV) {
        squashActive = false;
        root.quaternion.set(0, 0, 0, 1);
        root.scale.set(1, 1, 1);
      } else {
        const q = env * Math.cos(SQUASH_OMEGA * squashT);
        const along = 1 - SQUASH_DELTA * q;       // 0.8 (squash) … ~1.06 (overshoot)
        const perp = 1 / Math.sqrt(along);        // volume-preserving bulge
        root.scale.set(perp, along, perp);
      }
    }

    // -- gore spin: integrate world-space spin, then express it in the
    //    root's (squash-oriented) frame on the inner sphere.
    const s = state.spin;
    if (s) {
      const w = Math.hypot(s.x, s.y, s.z);
      if (w > 1e-5) {
        _spinAxis.set(s.x / w, s.y / w, s.z / w);
        _dq.setFromAxisAngle(_spinAxis, w * dt);
        spinQ.premultiply(_dq); // spin is world-space ⇒ premultiply
        spinQ.normalize();
      }
    }
    if (squashActive) {
      // world = rootQ * innerQ ⇒ innerQ = rootQ⁻¹ * spinQ
      sphere.quaternion.copy(root.quaternion).invert().multiply(spinQ);
    } else {
      sphere.quaternion.copy(spinQ);
    }

    // -- wet sheen: wetness rises fast while the hull of the ball sits in
    //    the water, dries off slowly once airborne. Mixed by world-y in the
    //    shader (ambient swell is calm — the flat waterline is close enough).
    const depth = (WATER.level + BALL.radius) - p.y; // how deep the bottom sits
    const target = depth <= 0 ? 0 : Math.min(1, depth / WET_RAMP_DEPTH);
    if (target > wet) wet = Math.min(target, wet + WET_RISE_RATE * dt);
    else wet = Math.max(target, wet - WET_DRY_RATE * dt);
    wetUniforms.uWetness.value = wet;

    return root;
  };

  return root;
}
