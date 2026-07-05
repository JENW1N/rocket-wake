// Rocket Wake — ball mesh (DESIGN.md §9, DESIGN-V2 §3 visual pass, V4 modes).
// Mode-aware skin (shared/constants.js BALL_MODES):
//  - beach:  6-gore beach ball — procedural CanvasTexture (6 clean saturated
//            gores + white caps + subtle vinyl weld seams), soft vinyl
//            clearcoat.
//  - soccer: adidas Trionda homage (FIFA World Cup 26) — red/green/blue
//            "la ola" wave panels sweeping a white base, thin gold trophy
//            linework, tri-color triangle motifs at panel centers, debossed
//            micro-speckle; glossier thermally-bonded-shell finish.
// createBallMesh(mode?) picks the skin at build time; the returned group's
// setMode(mode) swaps it live (the conductor calls it when host settings
// change). Textures build lazily on first use and are cached per mode — a
// mode flip or a second ball (replay scene) never redraws a canvas.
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
import { BALL, BALL_MODES, DEFAULT_BALL_MODE, WATER } from '../../../shared/constants.js';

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
const IMPACT_DV = 9.5; // V7.6.1 (John: skips read laggy): shallow water skims land
// a ~6 m/s velocity kink — squashing on each one strobed the ball's shape at skip
// frequency. Only REAL hits (hull touches, hard landings) deform the ball now.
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

// FIFA World Cup 26 "Trionda" homage (V4 soccer mode): four thermally-bonded
// panels read as three flowing "la ola" wave ribbons — RED, GREEN, BLUE, one
// per host nation — sweeping across a WHITE base, converging in small
// tri-color triangle motifs at the panel centers, with thin GOLD linework as
// a trophy homage and a faint debossed micro-texture. Bold clean shapes
// first: it must read "World Cup ball" from gameplay distance, and the wave
// asymmetry keeps spin visible. Every wave uses an INTEGER cycle count across
// the canvas so the equirect wrap seam at x=0/W is invisible.
function makeTriondaTexture() {
  const canvas = document.createElement('canvas');
  canvas.width = 1024;
  canvas.height = 512;
  const ctx = canvas.getContext('2d');
  const W = canvas.width;
  const H = canvas.height;

  const RED = '#e23a2e';
  const GREEN = '#00a05a';
  const BLUE = '#2456d6';
  const GOLD = '#c9a13b';
  const WHITE = '#fbfaf6';
  const SEAM = 'rgba(0,0,0,0.16)'; // slightly darker bonded-seam curves

  ctx.fillStyle = WHITE;
  ctx.fillRect(0, 0, W, H);

  const waveY = (x, y0, amp, cycles, phase) =>
    y0 + amp * Math.sin((x / W) * Math.PI * 2 * cycles + phase);

  const strokeWave = (y0, amp, cycles, phase, style, width) => {
    ctx.beginPath();
    ctx.moveTo(0, waveY(0, y0, amp, cycles, phase));
    for (let x = 8; x <= W; x += 8) ctx.lineTo(x, waveY(x, y0, amp, cycles, phase));
    ctx.strokeStyle = style;
    ctx.lineWidth = width;
    ctx.stroke();
  };

  // Faint debossed panel joins wandering the white base toward the poles
  // (the pole bands themselves stay clean white — equirect pinch smears them).
  strokeWave(96, 22, 3, 1.4, 'rgba(0,0,0,0.10)', 2.5);
  strokeWave(416, 22, 3, 4.6, 'rgba(0,0,0,0.10)', 2.5);

  // Wave ribbons: sinusoidal centerline, half-width itself waving (organic
  // panel swell). Draw order is the weave: wide green mid-band first, red and
  // blue sweep over it where their phases cross.
  const ribbons = [
    { y0: 256, amp: 50, cycles: 2, phase: 2.4, hw: 44, hwVar: 14, hwCycles: 3, hwPhase: 0.8, color: GREEN },
    { y0: 158, amp: 40, cycles: 2, phase: 0.3, hw: 38, hwVar: 12, hwCycles: 3, hwPhase: 2.0, color: RED },
    { y0: 354, amp: 40, cycles: 2, phase: 4.5, hw: 38, hwVar: 12, hwCycles: 3, hwPhase: 4.1, color: BLUE }
  ];
  const edgeY = (r, x, side) =>
    waveY(x, r.y0, r.amp, r.cycles, r.phase) +
    side * (r.hw + r.hwVar * Math.sin((x / W) * Math.PI * 2 * r.hwCycles + r.hwPhase));
  const strokeEdge = (r, side, off, style, width) => {
    ctx.beginPath();
    ctx.moveTo(0, edgeY(r, 0, side) + off);
    for (let x = 8; x <= W; x += 8) ctx.lineTo(x, edgeY(r, x, side) + off);
    ctx.strokeStyle = style;
    ctx.lineWidth = width;
    ctx.stroke();
  };
  for (const r of ribbons) {
    ctx.beginPath();
    ctx.moveTo(0, edgeY(r, 0, -1));
    for (let x = 8; x <= W; x += 8) ctx.lineTo(x, edgeY(r, x, -1));
    for (let x = W; x >= 0; x -= 8) ctx.lineTo(x, edgeY(r, x, 1));
    ctx.closePath();
    ctx.fillStyle = r.color;
    ctx.fill();
    // slightly darker seam curve along each bonded edge (debossed)
    strokeEdge(r, -1, 0, SEAM, 3);
    strokeEdge(r, 1, 0, SEAM, 3);
    // thin gold trophy accent hugging the lower edge
    strokeEdge(r, 1, 7, GOLD, 3);
  }

  // Tri-color triangle motifs at the four panel centers — the three host
  // colors converging, gold-outlined, on a small white roundel so the motif
  // reads on any background.
  const motifY = [200, 322, 196, 322];
  const motifCols = [RED, GREEN, BLUE];
  for (let i = 0; i < 4; i++) {
    const cx = W * (0.125 + 0.25 * i);
    const cy = motifY[i];
    const rot = i * 0.7; // varied spin per motif — reinforces rotation readability
    const R = 22;
    ctx.beginPath();
    ctx.arc(cx, cy, R + 5, 0, Math.PI * 2);
    ctx.fillStyle = WHITE;
    ctx.fill();
    const px = [];
    const py = [];
    for (let k = 0; k < 3; k++) {
      const a = rot + (k * 2 * Math.PI) / 3;
      px.push(cx + R * Math.sin(a));
      py.push(cy - R * Math.cos(a));
    }
    for (let k = 0; k < 3; k++) {
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.lineTo(px[k], py[k]);
      ctx.lineTo(px[(k + 1) % 3], py[(k + 1) % 3]);
      ctx.closePath();
      ctx.fillStyle = motifCols[k];
      ctx.fill();
    }
    ctx.beginPath();
    ctx.moveTo(px[0], py[0]);
    ctx.lineTo(px[1], py[1]);
    ctx.lineTo(px[2], py[2]);
    ctx.closePath();
    ctx.strokeStyle = GOLD;
    ctx.lineWidth = 2.5;
    ctx.stroke();
  }

  // Debossed micro-texture: faint speckle from a tiny seeded LCG (client
  // visual, but deterministic anyway — every load renders the identical
  // ball). Kept out of the pole bands.
  let seed = 0x51ab;
  const rand = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
  for (let i = 0; i < 2600; i++) {
    const x = rand() * W;
    const y = 56 + rand() * (H - 112);
    const s = rand() < 0.5 ? 1 : 2;
    ctx.fillStyle = i % 2 ? 'rgba(0,0,0,0.045)' : 'rgba(255,255,255,0.06)';
    ctx.fillRect(x | 0, y | 0, s, s);
  }

  const tex = new CanvasTexture(canvas);
  tex.colorSpace = SRGBColorSpace;
  tex.anisotropy = 8;
  return tex;
}

// ---- mode plumbing ---------------------------------------------------------
// Textures build lazily (document access stays inside functions — this module
// must import cleanly in plain Node) and cache per mode for the session.
const TEXTURE_BUILDERS = { beach: makeGoreTexture, soccer: makeTriondaTexture };
const _modeTextures = {};

function getModeTexture(mode) {
  let tex = _modeTextures[mode];
  if (!tex) {
    tex = TEXTURE_BUILDERS[mode]();
    _modeTextures[mode] = tex;
  }
  return tex;
}

// Per-mode material response: the beach ball is soft vinyl, the Trionda a
// glossier thermally-bonded shell. Both keep clearcoat AND sheen non-zero so
// a mode swap only updates scalar uniforms — never a shader recompile (the
// wet-sheen onBeforeCompile program is shared by both looks).
// Surface micro-detail (John: 'give the ball some texture so it doesn't feel
// like plastic'): one shared tileable canvas — dimple/grain speckle + faint
// panel-seam scratches — used as BOTH bump and roughness map, so the surface
// catches light unevenly like a real scuffed match ball.
let _detailTex = null;
function getSurfaceDetailTexture() {
  if (_detailTex || typeof document === 'undefined') return _detailTex;
  const cv = document.createElement('canvas');
  cv.width = 256; cv.height = 256;
  const cx = cv.getContext('2d');
  cx.fillStyle = '#8f8f8f';
  cx.fillRect(0, 0, 256, 256);
  let seed = 1337;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  for (let i = 0; i < 2600; i++) {   // grain speckle
    const g = 110 + Math.floor(rnd() * 90);
    cx.fillStyle = `rgb(${g},${g},${g})`;
    cx.fillRect(rnd() * 256, rnd() * 256, 1 + rnd() * 2, 1 + rnd() * 2);
  }
  for (let i = 0; i < 26; i++) {     // faint scuffs
    const g = 120 + Math.floor(rnd() * 50);
    cx.strokeStyle = `rgba(${g},${g},${g},0.5)`;
    cx.lineWidth = 0.8 + rnd() * 1.4;
    cx.beginPath();
    const x = rnd() * 256, y = rnd() * 256;
    cx.moveTo(x, y);
    cx.quadraticCurveTo(x + (rnd() - 0.5) * 60, y + (rnd() - 0.5) * 60, x + (rnd() - 0.5) * 90, y + (rnd() - 0.5) * 90);
    cx.stroke();
  }
  _detailTex = new CanvasTexture(cv);
  _detailTex.wrapS = _detailTex.wrapT = 1000; // RepeatWrapping
  _detailTex.repeat.set(3, 2);
  return _detailTex;
}

const MODE_LOOK = {
  beach: { roughness: 0.45, clearcoat: 0.55, clearcoatRoughness: 0.32, sheen: 0.35 },
  soccer: { roughness: 0.34, clearcoat: 0.7, clearcoatRoughness: 0.2, sheen: 0.12 }
};

// Unknown/absent modes coerce to DEFAULT_BALL_MODE (a mode must exist in BOTH
// BALL_MODES and this file's skin tables to be renderable).
function normalizeMode(mode) {
  return BALL_MODES[mode] && TEXTURE_BUILDERS[mode] && MODE_LOOK[mode] ? mode : DEFAULT_BALL_MODE;
}

export function createBallMesh(mode = DEFAULT_BALL_MODE) {
  let curMode = normalizeMode(mode);
  // Shared uniform handles — bound into the compiled program in
  // onBeforeCompile, driven from update(). Works no matter when the material
  // actually compiles.
  const wetUniforms = {
    uWetness: { value: 0 },
    uWaterY: { value: WATER.level }
  };

  const look0 = MODE_LOOK[curMode];
  const material = new MeshPhysicalMaterial({
    map: getModeTexture(curMode),
    bumpMap: getSurfaceDetailTexture(),
    bumpScale: 0.6,
    roughnessMap: getSurfaceDetailTexture(),
    roughness: look0.roughness + 0.18, // roughnessMap multiplies — keep the range alive
    metalness: 0,
    clearcoat: look0.clearcoat, // slight clearcoat — sporting gloss, not showroom lacquer
    clearcoatRoughness: look0.clearcoatRoughness,
    sheen: look0.sheen,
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

  // Live mode swap (conductor calls this when host MATCH SETTINGS change).
  // Texture + material response only: squash/spin/wet state carries straight
  // across and the update() contract below is untouched.
  root.setMode = function setMode(next) {
    const m = normalizeMode(next);
    if (m === curMode) return root;
    curMode = m;
    const look = MODE_LOOK[m];
    material.map = getModeTexture(m); // both maps defined ⇒ no recompile
    material.roughness = look.roughness;
    material.clearcoat = look.clearcoat;
    material.clearcoatRoughness = look.clearcoatRoughness;
    material.sheen = look.sheen;
    return root;
  };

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
