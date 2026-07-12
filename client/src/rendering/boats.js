// Rocket Wake — boat meshes (DESIGN.md §9 + DESIGN-V2 §6).
//
// V2: createBoatMesh still returns a Group SYNCHRONOUSLY containing the v1
// procedural boat, then swaps in the real GLB model (+ PBR texture set) once
// it has loaded — one GLTF parse + one texture set per type, ever (promise
// cache); every subsequent boat clones from the cache. In Node (tests /
// headless smoke imports) the loader never starts and the procedural boat
// simply stays — the module imports clean with no DOM.
//
// Fairness contract (unchanged): BOATS[type].hitbox ([length z, width x,
// height y], FULL extents, origin at the hitbox center, +Z forward, +Y up) is
// the physics truth. Real models are scaled UNIFORMLY so their length equals
// hitbox[0] exactly; width/height may differ slightly from the box — physics
// and hitboxes are untouched.
//
// Team identity on real models stays classy: a thin glowing rub-rail strip
// hugging each hull side + the team pennant. The model textures dominate.
//
// V5 (DESIGN-V5 §1):
//  • model.glb assets are meshopt-compressed (EXT_meshopt_compression +
//    KHR_mesh_quantization) — the decoder ships inside three
//    (three/addons/libs/meshopt_decoder.module.js), no external fetch.
//    Quantized attributes are converted to plain Float32 BEFORE any baking
//    math (toFloatAttributes): three's BufferAttribute.setXYZ renormalizes
//    writes into integer attributes, so applyMatrix4/scale on them would
//    CLAMP world-space meters into the int range and destroy the hull.
//  • setBoatQuality(tier) — governor knob. 'low'/'potato' bind ONLY the
//    512-px diffuse (<type>/diffuse-512.jpg): no normal/roughness/metalness
//    maps, one small texture upload. 'med'/'high' bind the full PBR set.
//    Texture sets are cached per profile; the shared per-type material is
//    retargeted in place, so already-spawned boats follow the tier switch.

import {
  ACESFilmicToneMapping, BoxGeometry, BufferAttribute, BufferGeometry,
  CanvasTexture, CapsuleGeometry, CatmullRomCurve3, ClampToEdgeWrapping, Color,
  CylinderGeometry, DirectionalLight, DoubleSide, ExtrudeGeometry, Group,
  HemisphereLight, Mesh, MeshPhysicalMaterial, MeshStandardMaterial,
  PerspectiveCamera, RepeatWrapping, Scene, Shape, SRGBColorSpace,
  TextureLoader, TorusGeometry, TubeGeometry, Vector3, WebGLRenderer
} from 'three';
import { BOATS, STYLE } from '../../../shared/constants.js';

// ---------------------------------------------------------------------------
// MODEL_TUNE — per-type orientation / waterline / scale correction. THE
// orchestrator screenshot pass edits ONLY these numbers, so keep this table
// first in the file and trivially editable.
//
//   yawOffset  radians about +Y, applied first, so the bow faces local +Z
//              (chase camera sits behind −Z). Current values are measured
//              best guesses: all four GLBs are Z-long; jetski/speedboat taper
//              (and carry their tall bits) toward +Z ⇒ bow already at +Z,
//              while pontoon (bimini) and yacht (arch + narrow end at −Z)
//              face backwards ⇒ half-turn.
//   yOffset    metres added after seating the keel on the hitbox floor
//              (−hitbox_height/2). Positive lifts the hull out of the water.
//              V3 ("boats need to be a bit higher in the water"): retuned so
//              the hull's design waterline (keel + draft, world metres after
//              the length-normalizing scale) sits at −draft·0.55 below the
//              group origin, i.e. keel at −1.55·draft:
//                  yOffset = hitbox[2]/2 − 1.55·draft
//              This is the VISUAL half; the physics half is BUOY.rideHeightBias
//              lifting the ride height by 0.15·draft (buoyancy equilibrium
//              submerges each buoy point by draft, so the local water plane
//              rides at buoyPoint.y + 0.85·draft). Both together put every
//              hull visibly ON the water instead of half-sunk in it.
//   extraScale multiplier on top of the length-normalizing uniform scale
//              (at 1.0 the model length == BOATS[type].hitbox[0] exactly).

export const MODEL_TUNE = {
  jetski:    { yawOffset: 0,       yOffset: 0.154,  extraScale: 1 }, // 0.65  − 1.55·0.32
  speedboat: { yawOffset: 0,       yOffset: -0.014, extraScale: 1 }, // 0.575 − 1.55·0.38
  pontoon:   { yawOffset: Math.PI, yOffset: -0.026, extraScale: 1 }, // 0.625 − 1.55·0.42
  yacht:     { yawOffset: Math.PI, yOffset: 0.1475, extraScale: 1 }  // 1.0   − 1.55·0.55
};

const MODEL_URL_BASE = '/models/'; // vite publicDir=assets ⇒ client/assets/models/* served here

const isBrowser = () =>
  typeof window !== 'undefined' && typeof document !== 'undefined';

// ---------------------------------------------------------------------------
// materials — one set per boat instance (team color baked in)

function makeMats(teamColorHex) {
  const team = new Color(teamColorHex);
  const white = new Color(0xffffff);
  const tintCol = team.clone().lerp(white, 0.28);                 // canvas / roof / cowl
  const vinylCol = team.clone().lerp(new Color(0x14161a), 0.45);  // seat vinyl
  return {
    // clearcoat gel-coat: mid roughness under a glossy clearcoat reads as metal-flake
    hull: new MeshPhysicalMaterial({ color: 0xf3efe4, clearcoat: 1, clearcoatRoughness: 0.16, roughness: 0.42, metalness: 0.05 }),
    graphite: new MeshPhysicalMaterial({ color: 0x33383e, clearcoat: 0.6, clearcoatRoughness: 0.3, roughness: 0.55, metalness: 0.2 }),
    deck: new MeshPhysicalMaterial({ color: 0xe6dfcd, clearcoat: 0.25, clearcoatRoughness: 0.5, roughness: 0.72, metalness: 0.02 }),
    accent: new MeshPhysicalMaterial({ color: team, clearcoat: 1, clearcoatRoughness: 0.12, roughness: 0.34, metalness: 0.1 }),
    flag: new MeshPhysicalMaterial({ color: team, clearcoat: 0.4, clearcoatRoughness: 0.4, roughness: 0.6, side: DoubleSide }),
    tint: new MeshPhysicalMaterial({ color: tintCol, clearcoat: 0.8, clearcoatRoughness: 0.25, roughness: 0.5, metalness: 0.04 }),
    vinyl: new MeshPhysicalMaterial({ color: vinylCol, roughness: 0.8, metalness: 0 }),
    metal: new MeshPhysicalMaterial({ color: 0xc9cfd6, metalness: 0.92, roughness: 0.36 }),
    glass: new MeshPhysicalMaterial({
      color: 0x9fc8dc, transparent: true, opacity: 0.38, roughness: 0.06, metalness: 0,
      clearcoat: 1, clearcoatRoughness: 0.05, side: DoubleSide, depthWrite: false
    }),
    // opaque near-black teal band: reads as tinted cabin glass without transparency sorting
    darkGlass: new MeshPhysicalMaterial({ color: 0x16282e, clearcoat: 1, clearcoatRoughness: 0.06, roughness: 0.1, metalness: 0.25 })
  };
}

// ---------------------------------------------------------------------------
// hull lofting — cross-section rings stitched into a watertight smooth hull

// stations: stern→bow, each { z, half: [[x,y],…] } with half[0] and half[last]
// on the centerline (x=0), ordered deck→keel. All halves must be equal length.
// bowTip: [x,y,z] apex closing the bow fan; stern is closed by a flat fan.
function loftHull(stations, bowTip) {
  const n = stations[0].half.length;
  const m = 2 * n - 2; // full ring point count (mirrored, centerline shared)
  const pos = [];
  const ringBase = [];
  for (const st of stations) {
    ringBase.push(pos.length / 3);
    for (let i = 0; i < n; i++) pos.push(st.half[i][0], st.half[i][1], st.z);
    for (let i = n - 2; i >= 1; i--) pos.push(-st.half[i][0], st.half[i][1], st.z);
  }
  const idx = [];
  for (let s = 0; s < stations.length - 1; s++) {
    const r0 = ringBase[s], r1 = ringBase[s + 1];
    for (let j = 0; j < m; j++) {
      const j1 = (j + 1) % m;
      idx.push(r0 + j, r1 + j1, r0 + j1);
      idx.push(r0 + j, r1 + j, r1 + j1);
    }
  }
  const bow = ringBase[ringBase.length - 1];
  const tip = pos.length / 3;
  pos.push(bowTip[0], bowTip[1], bowTip[2]);
  for (let j = 0; j < m; j++) idx.push(bow + (j + 1) % m, bow + j, tip);
  // flat transom fan to the first ring's centroid
  let cy = 0;
  for (let i = 0; i < n; i++) cy += stations[0].half[i][1];
  cy /= n;
  const sc = pos.length / 3;
  pos.push(0, cy, stations[0].z);
  const r0 = ringBase[0];
  for (let j = 0; j < m; j++) idx.push(r0 + j, r0 + (j + 1) % m, sc);
  const geo = new BufferGeometry();
  geo.setAttribute('position', new BufferAttribute(new Float32Array(pos), 3));
  geo.setIndex(idx);
  geo.computeVertexNormals(); // indexed + shared ring verts ⇒ smooth normals
  return geo;
}

// planing hull half-section with a hard-ish chine near the keel
function chineHalf(b, deckY, keelY, chineXF, chineYF, dropF) {
  const depth = deckY - keelY;
  const drop = dropF * depth;
  return [
    [0, deckY],
    [b * 0.90, deckY - drop * 0.35],
    [b, deckY - drop],                      // sheer — widest point, rub rail rides here
    [b * chineXF, keelY + chineYF * depth], // chine
    [0, keelY]
  ];
}

// displacement hull half-section, round bilge
function roundHalf(b, deckY, keelY) {
  const depth = deckY - keelY;
  return [
    [0, deckY],
    [b * 0.86, deckY - 0.06 * depth],
    [b, deckY - 0.22 * depth],
    [b * 0.74, keelY + 0.40 * depth],
    [b * 0.32, keelY + 0.10 * depth],
    [0, keelY]
  ];
}
const SHEER = 2; // index of the sheer point in both half-section builders

// ---------------------------------------------------------------------------
// small helpers

function put(parent, geo, mat, x = 0, y = 0, z = 0, rx = 0, ry = 0, rz = 0) {
  const mesh = new Mesh(geo, mat);
  mesh.position.set(x, y, z);
  if (rx) mesh.rotation.x = rx;
  if (ry) mesh.rotation.y = ry;
  if (rz) mesh.rotation.z = rz;
  parent.add(mesh);
  return mesh;
}

function roundedRectShape(w, h, r) {
  const s = new Shape();
  const x = -w / 2, y = -h / 2;
  s.moveTo(x + r, y);
  s.lineTo(x + w - r, y); s.quadraticCurveTo(x + w, y, x + w, y + r);
  s.lineTo(x + w, y + h - r); s.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  s.lineTo(x + r, y + h); s.quadraticCurveTo(x, y + h, x, y + h - r);
  s.lineTo(x, y + r); s.quadraticCurveTo(x, y, x + r, y);
  return s;
}

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// team rub rail: torus-section tube wrapped around the sheer line. Points are
// clamped (with a small spline-overshoot allowance) so the tube's outer surface
// lands on the hitbox planes without ever exceeding them. The transom crossing
// gets extra collinear control points — a flat span keeps the closed Catmull-Rom
// from ballooning past the stern.
function addRubRail(g, stations, bowY, dims, railR, mat) {
  const { hL, hW } = dims;
  const st0 = stations[0];
  const pts = [];
  for (const st of stations) pts.push(new Vector3(st.half[SHEER][0], st.half[SHEER][1], st.z));
  pts.push(new Vector3(0, bowY, hL - railR));
  for (let i = stations.length - 1; i >= 0; i--) {
    pts.push(new Vector3(-stations[i].half[SHEER][0], stations[i].half[SHEER][1], stations[i].z));
  }
  pts.push(new Vector3(-st0.half[SHEER][0] * 0.55, st0.half[SHEER][1], st0.z));
  pts.push(new Vector3(0, st0.half[SHEER][1], st0.z));
  pts.push(new Vector3(st0.half[SHEER][0] * 0.55, st0.half[SHEER][1], st0.z));
  const xLim = hW - railR - 0.008;
  const zLim = hL - railR - 0.035;
  for (const p of pts) {
    p.x = clamp(p.x, -xLim, xLim);
    p.z = clamp(p.z, -zLim, zLim);
  }
  const curve = new CatmullRomCurve3(pts, true, 'centripetal');
  put(g, new TubeGeometry(curve, 80, railR, 8, true), mat);
}

// open accent tube hugging the hull side below the sheer (spray-rail stripe)
function addSideStripe(g, stations, i0, i1, xScale, yDrop, r, mat) {
  for (const side of [1, -1]) {
    const pts = [];
    for (let i = i0; i <= i1; i++) {
      const st = stations[i];
      pts.push(new Vector3(side * st.half[SHEER][0] * xScale, st.half[SHEER][1] - yDrop, st.z));
    }
    pts[0].z += 3 * r; // keep the open tube's tilted end ring inside the transom plane
    const curve = new CatmullRomCurve3(pts, false, 'centripetal');
    put(g, new TubeGeometry(curve, 32, r, 6, false), mat);
  }
}

function addPennant(g, mats, x, baseY, z, topY) {
  const h = topY - baseY;
  put(g, new CylinderGeometry(0.012, 0.016, h, 6), mats.metal, x, baseY + h / 2, z);
  const flag = new BufferGeometry();
  flag.setAttribute('position', new BufferAttribute(new Float32Array([
    0, 0, 0, 0, -0.13, 0, 0, -0.065, -0.27
  ]), 3));
  flag.computeVertexNormals();
  put(g, flag, mats.flag, x + 0.02, topY, z);
}

function tubeAlong(points, r, closed = false, segs = 48) {
  return new TubeGeometry(new CatmullRomCurve3(points, closed, 'centripetal'), segs, r, 6, closed);
}
const v3 = (x, y, z) => new Vector3(x, y, z);

// ---------------------------------------------------------------------------
// jetski — chined hull, saddle seat, raked handlebar with grips at +H/2

function buildJetski(g, mats, dims) {
  const { hL, hW, hH } = dims;
  const railR = 0.035;
  const B = hW - railR;
  const S = (zF, bf, deckF, keelF) =>
    ({ z: zF * hL, half: chineHalf(B * bf, deckF * hH, keelF * hH, 0.86, 0.20, 0.16) });
  const stations = [
    S(-1.000, 0.82, -0.154, -0.800),
    S(-0.654, 0.96, -0.123, -0.954),
    S(-0.115, 1.00, -0.077, -1.000),  // keel touches −hH here
    S(0.462, 0.86, 0.000, -0.892),
    S(0.808, 0.52, 0.108, -0.554),
    S(0.969, 0.16, 0.169, -0.154)
  ];
  put(g, loftHull(stations, [0, 0.092 * hH, hL]), mats.hull);
  addRubRail(g, stations, 0.05 * hH, dims, railR, mats.accent);

  // saddle seat (team vinyl — the tinted region)
  const seat = new Mesh(
    new ExtrudeGeometry(roundedRectShape(0.36, 0.31, 0.07),
      { depth: 1.15, bevelEnabled: true, bevelThickness: 0.03, bevelSize: 0.03, bevelSegments: 2, curveSegments: 6 }),
    mats.vinyl
  );
  seat.position.set(0, 0.105, -0.925);
  g.add(seat);

  // handlebar column + T-bar; grip tops touch +hH exactly
  const barY = hH - 0.04;
  const colLen = Math.hypot(barY - 0.025 - 0.10, 0.315);
  put(g, new CylinderGeometry(0.035, 0.045, colLen, 8), mats.graphite,
    0, (0.10 + barY - 0.025) / 2, 0.7375, Math.atan2(0.315, barY - 0.025 - 0.10));
  put(g, new CylinderGeometry(0.025, 0.025, 0.38, 8), mats.metal, 0, barY, 0.90, 0, 0, Math.PI / 2);
  for (const s of [1, -1]) {
    put(g, new CapsuleGeometry(0.04, 0.10, 4, 8), mats.vinyl, s * 0.19, barY, 0.90, 0, 0, Math.PI / 2);
  }

  // painted deck stripe on the foredeck (follows the deck slope)
  put(g, new BoxGeometry(0.34, 0.012, 0.42), mats.accent, 0, 0.04, 0.78, -0.155);
  addPennant(g, mats, 0, 0.29, -0.92, 0.62);
}

// ---------------------------------------------------------------------------
// speedboat — deep-V hull, curved windshield, outboard motor at −L/2

function buildSpeedboat(g, mats, dims) {
  const { hL, hW, hH } = dims;
  const railR = 0.04;
  const B = hW - railR;
  const S = (zF, bf, deckF, keelF) =>
    ({ z: zF * hL, half: chineHalf(B * bf, deckF * hH, keelF * hH, 0.80, 0.30, 0.18) });
  const stations = [
    S(-0.844, 0.88, 0.035, -0.870),   // transom — outboard owns the space aft of this
    S(-0.556, 0.98, 0.052, -0.974),
    S(-0.111, 1.00, 0.070, -1.000),
    S(0.389, 0.88, 0.139, -0.870),
    S(0.750, 0.55, 0.243, -0.522),
    S(0.956, 0.16, 0.330, -0.104)
  ];
  put(g, loftHull(stations, [0, 0.278 * hH, hL]), mats.hull);
  addRubRail(g, stations, 0.24 * hH, dims, railR, mats.accent);
  addSideStripe(g, stations, 0, 4, 0.94, 0.16, 0.016, mats.accent);

  // curved raked windshield; the rim's front lip (the shell's highest point
  // once raked: half-height rise + the 0.341 z-bulge rotated upward) lands
  // exactly on +hH
  const rake = -0.3;
  const shellH = 0.42;
  const rise = (shellH / 2) * Math.cos(rake) + 0.341 * Math.sin(Math.abs(rake));
  const ws = new Group();
  ws.position.set(0, hH - rise, 0.55);
  ws.rotation.x = rake;
  const shell = new Mesh(new CylinderGeometry(0.62, 0.62, shellH, 24, 1, true, -0.9, 1.8), mats.glass);
  shell.scale.z = 0.55;
  ws.add(shell);
  const rimPts = [];
  for (let i = 0; i <= 12; i++) {
    const a = -0.9 + 1.8 * (i / 12);
    rimPts.push(v3(0.62 * Math.sin(a), shellH / 2 - 0.045, 0.341 * Math.cos(a)));
  }
  ws.add(new Mesh(tubeAlong(rimPts, 0.016), mats.metal));
  for (const s of [1, -1]) {
    put(ws, new CylinderGeometry(0.016, 0.016, shellH, 6), mats.metal, s * 0.486, 0, 0.212);
  }
  g.add(ws);

  // cockpit liner + two team-vinyl seats
  put(g, new BoxGeometry(1.15, 0.05, 1.35), mats.graphite, 0, 0.045, -0.30);
  for (const s of [1, -1]) {
    put(g, new BoxGeometry(0.42, 0.14, 0.44), mats.vinyl, s * 0.30, 0.10, -0.50);
    put(g, new BoxGeometry(0.42, 0.34, 0.09), mats.vinyl, s * 0.30, 0.28, -0.72, 0.15);
  }

  // outboard motor — cowl back face touches −hL exactly
  const cowl = new Mesh(
    new ExtrudeGeometry(roundedRectShape(0.36, 0.30, 0.08),
      { depth: 0.20, bevelEnabled: true, bevelThickness: 0.03, bevelSize: 0.03, bevelSegments: 2, curveSegments: 6 }),
    mats.tint
  );
  cowl.position.set(0, 0.30, -hL + 0.03);
  g.add(cowl);
  put(g, new BoxGeometry(0.10, 0.55, 0.14), mats.graphite, 0, -0.02, -hL + 0.18);
  put(g, new BoxGeometry(0.22, 0.02, 0.20), mats.graphite, 0, -0.20, -hL + 0.18);
  put(g, new BoxGeometry(0.035, 0.25, 0.16), mats.metal, 0, -0.36, -hL + 0.20);
  const prop = new Group();
  prop.position.set(0, -0.30, -hL + 0.10);
  prop.add(new Mesh(new CylinderGeometry(0.03, 0.03, 0.08, 8), mats.metal));
  prop.children[0].rotation.x = Math.PI / 2;
  for (let i = 0; i < 3; i++) {
    const blade = new Mesh(new BoxGeometry(0.016, 0.11, 0.05), mats.metal);
    blade.rotation.z = (i * 2 * Math.PI) / 3;
    blade.position.set(Math.sin(blade.rotation.z) * -0.055, Math.cos(blade.rotation.z) * 0.055, 0);
    prop.add(blade);
  }
  g.add(prop);

  put(g, new BoxGeometry(0.5, 0.012, 0.9), mats.accent, 0, 0.119, 1.0, -0.092);
  addPennant(g, mats, 0.55, 0.04, -1.40, 0.50);
}

// ---------------------------------------------------------------------------
// pontoon — twin aluminum tubes (outer faces at ±W/2), flat deck, rails, bimini

function buildPontoon(g, mats, dims) {
  const { hL, hW, hH } = dims;
  const r = 0.32;
  const cx = hW - r;          // tube outer face exactly at ±hW
  const cy = -hH + r;         // tube bottom exactly at −hH
  const tubeLen = 2 * hL - 2 * r;
  for (const s of [1, -1]) {
    put(g, new CapsuleGeometry(r, tubeLen, 6, 18), mats.metal, s * cx, cy, 0, Math.PI / 2);
    // lifting strake along each tube's inner waterline
    put(g, new BoxGeometry(0.03, 0.05, tubeLen * 0.86), mats.graphite, s * (cx - r * 0.92), cy - 0.05, 0);
  }

  // deck + wrap-around team fascia stripe
  put(g, new BoxGeometry(2.32, 0.09, 3.5), mats.deck, 0, 0.055, 0);
  for (const s of [1, -1]) {
    put(g, new BoxGeometry(0.02, 0.14, 3.5), mats.accent, s * 1.17, 0.03, 0);
    put(g, new BoxGeometry(2.36, 0.14, 0.02), mats.accent, 0, 0.03, s * 1.75);
  }

  // fence panels (bow + sides, stern open for boarding)
  for (const s of [1, -1]) {
    put(g, new BoxGeometry(0.03, 0.30, 1.4), mats.hull, s * 1.12, 0.25, 0.9);
    put(g, new BoxGeometry(0.03, 0.30, 1.4), mats.hull, s * 1.12, 0.25, -0.9);
  }
  put(g, new BoxGeometry(2.2, 0.30, 0.03), mats.hull, 0, 0.25, 1.72);

  // perimeter rail + stanchions
  const railPts = [
    v3(0, 0.44, 1.70), v3(0.9, 0.44, 1.62), v3(1.12, 0.44, 1.0), v3(1.12, 0.44, -1.0),
    v3(0.9, 0.44, -1.62), v3(0, 0.44, -1.70), v3(-0.9, 0.44, -1.62), v3(-1.12, 0.44, -1.0),
    v3(-1.12, 0.44, 1.0), v3(-0.9, 0.44, 1.62)
  ];
  put(g, tubeAlong(railPts, 0.022, true, 96), mats.metal);
  for (const [sx, sz] of [[0.9, 1.62], [1.12, 1.0], [1.12, -1.0], [0.9, -1.62]]) {
    for (const s of [1, -1]) {
      put(g, new CylinderGeometry(0.016, 0.016, 0.34, 6), mats.metal, s * sx, 0.27, sz);
    }
  }

  // bimini: two raked hoops + team canvas whose top touches +hH exactly
  for (const [zb, zt] of [[-1.42, -1.30], [-0.02, -0.12]]) {
    const zm = zb + 0.6 * (zt - zb);
    put(g, tubeAlong([
      v3(-1.0, 0.12, zb), v3(-0.96, 0.40, zm), v3(-0.62, 0.565, zt), v3(0, 0.585, zt),
      v3(0.62, 0.565, zt), v3(0.96, 0.40, zm), v3(1.0, 0.12, zb)
    ], 0.018, false, 40), mats.metal);
  }
  put(g, new BoxGeometry(1.5, 0.025, 1.30), mats.tint, 0, hH - 0.0125, -0.70);

  // helm console, wheel, captain's chair
  put(g, new BoxGeometry(0.34, 0.36, 0.26), mats.graphite, 0.55, 0.28, 0.18);
  put(g, new TorusGeometry(0.085, 0.012, 8, 20), mats.metal, 0.55, 0.47, 0.33, 1.1);
  put(g, new BoxGeometry(0.40, 0.30, 0.40), mats.vinyl, 0.55, 0.25, -0.28);
  put(g, new BoxGeometry(0.40, 0.28, 0.08), mats.vinyl, 0.55, 0.42, -0.46);

  // small outboard tucked behind the deck (stays inside −hL)
  const cowl = new Mesh(
    new ExtrudeGeometry(roundedRectShape(0.30, 0.26, 0.06),
      { depth: 0.18, bevelEnabled: true, bevelThickness: 0.025, bevelSize: 0.025, bevelSegments: 2, curveSegments: 6 }),
    mats.tint
  );
  cowl.position.set(0, 0.24, -1.855);
  g.add(cowl);
  put(g, new BoxGeometry(0.08, 0.40, 0.10), mats.graphite, 0, -0.05, -1.80);

  addPennant(g, mats, -0.95, 0.10, -1.55, 0.60);
}

// ---------------------------------------------------------------------------
// yacht — displacement hull, cabin with window band, bow rail, radar arch at +H/2

function buildYacht(g, mats, dims) {
  const { hL, hW, hH } = dims;
  const railR = 0.04;
  const B = hW - railR;
  const S = (zF, bf, deckF, keelF) =>
    ({ z: zF * hL, half: roundHalf(B * bf, deckF * hH, keelF * hH) });
  const stations = [
    S(-1.000, 0.70, 0.06, -0.60),
    S(-0.667, 0.94, 0.03, -0.90),
    S(-0.208, 1.00, 0.01, -1.00),
    S(0.292, 0.92, 0.08, -0.88),
    S(0.708, 0.58, 0.22, -0.50),
    S(0.950, 0.16, 0.36, -0.06)
  ];
  put(g, loftHull(stations, [0, 0.40 * hH, hL]), mats.hull);
  addRubRail(g, stations, 0.34 * hH, dims, railR, mats.accent);
  addSideStripe(g, stations, 0, 4, 0.95, 0.24, 0.02, mats.accent);

  // cabin: rounded plan extruded upward (shape y maps to −z after the rotation)
  const plan = new Shape();
  plan.moveTo(-0.60, 1.25);
  plan.lineTo(0.60, 1.25); plan.quadraticCurveTo(0.75, 1.25, 0.75, 1.05);
  plan.lineTo(0.75, -0.45); plan.quadraticCurveTo(0.75, -0.75, 0.52, -0.80);
  plan.lineTo(-0.52, -0.80); plan.quadraticCurveTo(-0.75, -0.75, -0.75, -0.45);
  plan.lineTo(-0.75, 1.05); plan.quadraticCurveTo(-0.75, 1.25, -0.60, 1.25);
  const cabin = new Mesh(
    new ExtrudeGeometry(plan, { depth: 0.60, bevelEnabled: true, bevelThickness: 0.03, bevelSize: 0.03, bevelSegments: 2, curveSegments: 8 }),
    mats.hull
  );
  cabin.rotation.x = -Math.PI / 2;
  cabin.position.y = 0.05;
  g.add(cabin);

  // tinted window band wrapping cabin sides + front
  for (const s of [1, -1]) {
    put(g, new BoxGeometry(0.02, 0.20, 1.70), mats.darkGlass, s * 0.79, 0.46, -0.20);
  }
  put(g, new BoxGeometry(1.10, 0.20, 0.02), mats.darkGlass, 0, 0.46, 0.845);

  // team-tinted roof + radar arch whose crown touches +hH exactly
  put(g, new BoxGeometry(1.44, 0.03, 1.96), mats.tint, 0, 0.695, -0.225);
  const archTop = hH - 0.018;
  put(g, tubeAlong([
    v3(-0.62, 0.71, -1.02), v3(-0.56, 0.90, -1.05), v3(-0.30, archTop - 0.014, -1.07),
    v3(0, archTop, -1.08), v3(0.30, archTop - 0.014, -1.07), v3(0.56, 0.90, -1.05), v3(0.62, 0.71, -1.02)
  ], 0.018, false, 40), mats.metal);

  // bow rail: stanchions + tube sweeping around the foredeck
  const railPts = [];
  for (const s of [1, -1]) {
    const side = [
      [0.90, 0.01, 0.40, 0.55],   // [x, baseY, stanchionH, z]
      [0.68, 0.13, 0.39, 1.35],
      [0.38, 0.22, 0.38, 1.95]
    ];
    for (const [x, by, h, z] of side) {
      put(g, new CylinderGeometry(0.013, 0.013, h, 6), mats.metal, s * x, by + h / 2, z);
    }
  }
  for (const [x, y, z] of [
    [0.90, 0.41, 0.55], [0.68, 0.52, 1.35], [0.38, 0.60, 1.95], [0, 0.70, 2.30],
    [-0.38, 0.60, 1.95], [-0.68, 0.52, 1.35], [-0.90, 0.41, 0.55]
  ]) railPts.push(v3(x, y, z));
  put(g, tubeAlong(railPts, 0.016, false, 56), mats.metal);

  // aft cockpit bench
  put(g, new BoxGeometry(1.30, 0.24, 0.50), mats.vinyl, 0, 0.15, -1.85);
  addPennant(g, mats, 0, 0.05, -2.10, 0.55);
}

// ---------------------------------------------------------------------------

const BUILDERS = {
  jetski: buildJetski,
  speedboat: buildSpeedboat,
  pontoon: buildPontoon,
  yacht: buildYacht
};

export function createBoatMesh(type, teamColorHex) {
  const def = BOATS[type];
  if (!def) throw new Error(`createBoatMesh: unknown boat type "${type}"`);
  const [L, W, H] = def.hitbox;
  const dims = { hL: L / 2, hW: W / 2, hH: H / 2 };
  const g = new Group();
  g.name = `boat-${type}`;
  BUILDERS[type](g, makeMats(teamColorHex), dims);
  // John: the procedural placeholder must NEVER flash before the real model —
  // it exists only as an anchor skeleton; keep it invisible, the GLB swap
  // reveals the actual hull the moment it's cached (instant after first load).
  for (const kid of g.children) kid.visible = false;

  const waterlineY = -dims.hH + def.draft; // local y of the design waterline
  g.userData.nameAnchor = new Vector3(0, dims.hH + 0.85, 0);
  g.userData.stern = new Vector3(0, waterlineY, -dims.hL);
  g.userData.bow = new Vector3(0, waterlineY, dims.hL);
  g.userData.teamColor = teamColorHex; // effects.js tint source (colorblind palette rides along)
  g.userData.boatType = type;          // V6 paint: grayscale-repaint texture lookup

  g.traverse((o) => {
    if (o.isMesh) {
      const opaque = o.material.transparent !== true;
      o.castShadow = opaque;
      o.receiveShadow = opaque;
    }
  });

  // V2: swap the procedural placeholder for the real GLB model when it lands.
  // Never in Node — relative-URL fetch has no meaning there and tests want
  // the deterministic procedural mesh anyway.
  if (isBrowser()) {
    ensureModel(type)
      .then((asset) => swapInModel(g, teamColorHex, dims, asset))
      .catch((err) => warnModelOnce(type, err));
  }
  return g;
}

// ---------------------------------------------------------------------------
// V2 real-model pipeline (DESIGN-V2 §6)
// ---------------------------------------------------------------------------

const modelCache = new Map();   // type -> Promise<{geometry, material, railGeoms, sternRailY}>
const warnedModels = new Set();

// --- V5 texture tiers -------------------------------------------------------
// 'full' = diffuse.jpg + normal/roughness/metallic; 'lite' = diffuse-512.jpg
// only. Sets are cached per (type, profile) so tier toggles never re-download.
const textureSetCache = new Map(); // `${type}:${profile}` -> Promise<textures>
let liteTextures = false;          // current profile flag
let texEpoch = 0;                  // stale-swap guard for rapid tier flips

/**
 * Governor knob ('potato'|'low'|'med'|'high'). LOW/potato rebind every cached
 * boat material to the 512 diffuse alone; MED/high restore the full PBR set.
 * Safe pre-load and in Node (no-ops); async rebinds are epoch-guarded.
 */
export function setBoatQuality(tier) {
  const t = String(tier).toLowerCase();
  const lite = t === 'low' || t === 'potato';
  if (lite === liteTextures) return;
  liteTextures = lite;
  const epoch = ++texEpoch;
  if (!isBrowser()) return;
  for (const [type, promise] of modelCache) {
    promise
      .then((asset) => loadTextureSet(type).then((textures) => {
        if (epoch === texEpoch) applyTextureSet(asset, textures);
      }))
      .catch(() => {}); // model never loaded — nothing to retexture
  }
}

function warnModelOnce(type, err) {
  if (warnedModels.has(type)) return;
  warnedModels.add(type);
  console.warn(`boats: keeping procedural ${type} — model load failed`, err);
}

// One load per type, ever. The promise itself is cached, so concurrent
// createBoatMesh calls share the in-flight load.
function ensureModel(type) {
  let p = modelCache.get(type);
  if (!p) {
    p = loadModel(type);
    p.catch(() => {}); // every consumer attaches its own catch; keep the cache slot quiet
    modelCache.set(type, p);
  }
  return p;
}

async function loadModel(type) {
  const def = BOATS[type];
  const [geometry, textures] = await Promise.all([
    loadModelGeometry(type, def),
    loadTextureSet(type)
  ]);
  const material = new MeshStandardMaterial({
    color: 0xffffff,
    envMapIntensity: 1.2 // scene.environment set by main.js
  });
  const { railGeoms, sternRailY } = extractRails(geometry, def.hitbox[0] / 2);
  const asset = { geometry, material, railGeoms, sternRailY };
  applyTextureSet(asset, textures);
  return asset;
}

// Bind a texture set onto the asset's shared material (initial load AND V5
// tier swaps). Wrap mode follows the UV source: authored TEXCOORD_0 is a
// [0,1] atlas (clamp — repeating would bleed opposite island edges into each
// other at the borders), while the box-projected fallback tiles in
// hull-metres. With maps present the scalars are multipliers (glTF
// convention) — keep them 1; without maps fall back to sane gel-coat values.
function applyTextureSet(asset, t) {
  const wrap = asset.geometry.userData.uvBoxProjected ? RepeatWrapping : ClampToEdgeWrapping;
  for (const tex of [t.map, t.normalMap, t.roughnessMap, t.metalnessMap]) {
    if (tex) { tex.wrapS = wrap; tex.wrapT = wrap; }
  }
  const m = asset.material;
  m.map = t.map || null;
  m.normalMap = t.normalMap || null;
  m.roughnessMap = t.roughnessMap || null;
  m.metalnessMap = t.metalnessMap || null;
  m.roughness = t.roughnessMap ? 1 : 0.48;
  m.metalness = t.metalnessMap ? 1 : 0.06;
  m.needsUpdate = true; // map slots changed null↔set ⇒ program recompile
}

// Load the GLB, bake node transforms, orient bow to +Z, scale so model length
// == hitbox length EXACTLY, seat the keel on the hitbox floor. All baked into
// the geometry once, so instances are plain clones with identity transforms.
async function loadModelGeometry(type, def) {
  // lazy: GLTFLoader + the meshopt decoder (both three/addons) only ever
  // touch the bundle in-browser. V5 GLBs require EXT_meshopt_compression.
  const [{ GLTFLoader }, { MeshoptDecoder }] = await Promise.all([
    import('three/addons/loaders/GLTFLoader.js'),
    import('three/addons/libs/meshopt_decoder.module.js')
  ]);
  const loader = new GLTFLoader();
  loader.setMeshoptDecoder(MeshoptDecoder);
  const gltf = await loader.loadAsync(`${MODEL_URL_BASE}${type}/model.glb`);
  gltf.scene.updateMatrixWorld(true);
  let source = null;
  gltf.scene.traverse((o) => { if (!source && o.isMesh) source = o; });
  if (!source) throw new Error(`model.glb for "${type}" contains no mesh`);

  const geo = source.geometry;
  // V5: KHR_mesh_quantization attributes arrive as normalized/integer
  // BufferAttributes. Convert to Float32 FIRST — setXYZ on an integer
  // attribute renormalizes (and clamps) writes, so the applyMatrix4/scale/
  // translate baking below would wreck the hull. get*() denormalizes, so
  // this read-out is exact; the node's dequant transform is part of
  // matrixWorld and is baked in the next line. No-op for float GLBs.
  toFloatAttributes(geo);
  geo.applyMatrix4(source.matrixWorld); // bake the node hierarchy transform

  const tune = MODEL_TUNE[type] || { yawOffset: 0, yOffset: 0, extraScale: 1 };
  if (tune.yawOffset) geo.rotateY(tune.yawOffset);
  geo.computeBoundingBox();
  let bb = geo.boundingBox;
  // long axis must be Z; if the model is X-long after the tuned yaw, quarter-turn it (+X → +Z)
  if (bb.max.x - bb.min.x > bb.max.z - bb.min.z) {
    geo.rotateY(-Math.PI / 2);
    geo.computeBoundingBox();
    bb = geo.boundingBox;
  }

  const s = (def.hitbox[0] / (bb.max.z - bb.min.z)) * (tune.extraScale || 1);
  geo.scale(s, s, s); // uniform — fairness, no squash
  geo.computeBoundingBox();
  bb = geo.boundingBox;
  geo.translate(
    -(bb.min.x + bb.max.x) / 2,
    -bb.min.y - def.hitbox[2] / 2 + (tune.yOffset || 0),
    -(bb.min.z + bb.max.z) / 2
  );
  geo.computeBoundingBox();

  // V3: the regenerated GLBs carry their authored TEXCOORD_0 (a UV atlas the
  // texture set was painted against) — use it untouched. Rotations/scales/
  // translations above never touch the uv attribute. Box projection survives
  // only as a loud last resort for a stripped/legacy GLB: it smears the atlas
  // into noise, so if this warning ever fires the asset itself needs fixing.
  if (geo.attributes.uv) {
    geo.userData.uvBoxProjected = false;
  } else {
    console.warn(`boats: model.glb for "${type}" has no TEXCOORD_0 — falling back to box-projected UVs (textures will look wrong)`);
    generateBoxUVs(geo, 1.25 / def.hitbox[0]);
    geo.userData.uvBoxProjected = true;
  }
  return geo;
}

// V5: lossless float promotion of quantized/normalized attributes (see call
// site in loadModelGeometry). One pass per attribute, load-time only.
function toFloatAttributes(geo) {
  for (const name of ['position', 'normal', 'uv']) {
    const a = geo.attributes[name];
    if (!a) continue;
    if (a.array instanceof Float32Array && !a.normalized) continue;
    const size = a.itemSize;
    const out = new Float32Array(a.count * size);
    for (let i = 0; i < a.count; i++) {
      out[i * size] = a.getX(i);
      if (size > 1) out[i * size + 1] = a.getY(i);
      if (size > 2) out[i * size + 2] = a.getZ(i);
    }
    geo.setAttribute(name, new BufferAttribute(out, size));
  }
}

// Per-vertex tri-planar projection: each vertex picks the plane of its
// dominant normal axis. Seams land where surfaces turn — invisible under
// detail-scale boat textures, and it gives normal/roughness maps real UVs.
// (three derives tangents in-shader from these UVs; no tangent attr needed.)
function generateBoxUVs(geo, uvScale) {
  const pos = geo.attributes.position;
  const nor = geo.attributes.normal;
  const uv = new Float32Array(pos.count * 2);
  for (let i = 0; i < pos.count; i++) {
    const ax = Math.abs(nor.getX(i));
    const ay = Math.abs(nor.getY(i));
    const az = Math.abs(nor.getZ(i));
    let u, v;
    if (ax >= ay && ax >= az) { u = pos.getZ(i); v = pos.getY(i); }
    else if (ay >= az)        { u = pos.getX(i); v = pos.getZ(i); }
    else                      { u = pos.getX(i); v = pos.getY(i); }
    uv[2 * i] = u * uvScale;
    uv[2 * i + 1] = v * uvScale;
  }
  geo.setAttribute('uv', new BufferAttribute(uv, 2));
}

// Resolve the texture set for the CURRENT profile (V5): cached per
// (type, profile) so governor tier flips never re-download anything.
function loadTextureSet(type) {
  const profile = liteTextures ? 'lite' : 'full';
  const key = `${type}:${profile}`;
  let p = textureSetCache.get(key);
  if (!p) {
    p = fetchTextureSet(type, profile);
    p.catch(() => {}); // consumers attach their own catch; keep the slot quiet
    textureSetCache.set(key, p);
  }
  return p;
}

async function fetchTextureSet(type, profile) {
  const loader = new TextureLoader();
  // individual texture 404s degrade gracefully instead of killing the model
  const grab = (name) => loader.loadAsync(`${MODEL_URL_BASE}${type}/${name}`).catch(() => null);
  let map, normalMap = null, roughnessMap = null, metalnessMap = null;
  if (profile === 'lite') {
    // LOW/potato: 512-px diffuse only (fall back to the full diffuse if the
    // small one is missing) — no normal/roughness/metalness maps at all.
    map = (await grab('diffuse-512.jpg')) || (await grab('diffuse.jpg'));
  } else {
    [map, normalMap, roughnessMap, metalnessMap] = await Promise.all([
      grab('diffuse.jpg'), grab('normal.png'), grab('roughness.png'), grab('metallic.png')
    ]);
  }
  if (map) map.colorSpace = SRGBColorSpace;
  for (const t of [map, normalMap, roughnessMap, metalnessMap]) {
    // glTF UV convention: v=0 is the TOP of the image and images upload
    // unflipped. These maps are applied to GLTF geometry whose TEXCOORD_0 was
    // converted from the source OBJ (v_gltf = 1 − v_obj), so flipY must be
    // false — the three.js default (true) reads the atlas upside-down. If a
    // future asset ever needs the opposite, flip via texture.repeat/offset
    // (repeat.y = −1, offset.y = 1), never by rewriting the geometry UVs.
    if (t) t.flipY = false;
  }
  return { map, normalMap, roughnessMap, metalnessMap };
}

// Trace the sheer line (deck edge at the hull's widest x) along z on the baked
// geometry and build one thin tube per side — the glowing team rub-rail.
// Cached per type alongside the geometry; only the trim MATERIAL is per boat.
function extractRails(geo, hL) {
  const pos = geo.attributes.position;
  const NB = 24;
  const z0 = -hL * 0.92;
  const z1 = hL * 0.80; // stop before the bow taper pinches the curve
  const step = (z1 - z0) / (NB - 1);
  const binX = new Float32Array(NB);
  const binY = new Float32Array(NB).fill(-Infinity);
  for (let i = 0; i < pos.count; i++) {
    const b = Math.round((pos.getZ(i) - z0) / step);
    if (b < 0 || b >= NB) continue;
    const ax = Math.abs(pos.getX(i));
    if (ax > binX[b]) binX[b] = ax;
  }
  // second pass: highest y among the near-widest vertices ⇒ the deck edge
  for (let i = 0; i < pos.count; i++) {
    const b = Math.round((pos.getZ(i) - z0) / step);
    if (b < 0 || b >= NB) continue;
    if (Math.abs(pos.getX(i)) >= binX[b] * 0.9) {
      const y = pos.getY(i);
      if (y > binY[b]) binY[b] = y;
    }
  }
  for (let b = 0; b < NB; b++) { // fill any empty bins from their neighbour
    if (binX[b] === 0 || binY[b] === -Infinity) {
      binX[b] = b > 0 ? binX[b - 1] : hL * 0.2;
      binY[b] = b > 0 ? binY[b - 1] : 0;
    }
  }
  const sx = new Float32Array(NB);
  const sy = new Float32Array(NB);
  for (let b = 0; b < NB; b++) { // 3-tap smooth kills vertex-sampling jitter
    const a = Math.max(0, b - 1), c = Math.min(NB - 1, b + 1);
    sx[b] = (binX[a] + binX[b] + binX[c]) / 3;
    sy[b] = (binY[a] + binY[b] + binY[c]) / 3;
  }
  const railR = 0.012 + hL * 0.006;
  const railGeoms = [];
  for (const side of [1, -1]) {
    const pts = [];
    for (let b = 0; b < NB; b++) {
      pts.push(new Vector3(side * (sx[b] + railR * 0.5), sy[b] - railR * 1.4, z0 + b * step));
    }
    railGeoms.push(new TubeGeometry(new CatmullRomCurve3(pts, false, 'centripetal'), 48, railR, 6, false));
  }
  return { railGeoms, sternRailY: sy[0] };
}

// Replace the procedural placeholder children with the real model. The group
// itself (and its userData anchors) is untouched, so main.js rigs, name tags
// and effects keep working mid-swap. Geometry + hull material + rail geometry
// are SHARED from the per-type cache; only the trim/pennant materials are
// per-instance (team color).
function swapInModel(group, teamColorHex, dims, asset) {
  if (group.userData.realModel) return;
  group.userData.realModel = true;

  // dispose the per-instance placeholder (geometries + its private material set)
  const oldKids = group.children.slice();
  const oldMats = new Set();
  for (let i = 0; i < oldKids.length; i++) {
    group.remove(oldKids[i]);
    oldKids[i].traverse((o) => {
      if (o.isMesh) {
        o.geometry.dispose();
        const m = o.material;
        if (Array.isArray(m)) { for (let k = 0; k < m.length; k++) oldMats.add(m[k]); }
        else if (m) oldMats.add(m);
      }
    });
  }
  oldMats.forEach((m) => m.dispose());

  const hull = new Mesh(asset.geometry, asset.material);
  hull.castShadow = true;
  hull.receiveShadow = true;
  group.add(hull);

  // team identity: thin glowing rub-rail strips hugging the hull sides
  const team = new Color(teamColorHex);
  const trimMat = new MeshStandardMaterial({
    color: team.clone().multiplyScalar(0.35),
    emissive: team,
    emissiveIntensity: 0.85, // subtle bloom pickup, not a light bar
    roughness: 0.35,
    metalness: 0.3
  });
  for (let i = 0; i < asset.railGeoms.length; i++) {
    group.add(new Mesh(asset.railGeoms[i], trimMat));
  }

  // the team pennant rides along on the real model too
  const pennantMats = {
    metal: new MeshStandardMaterial({ color: 0xc9cfd6, metalness: 0.92, roughness: 0.36 }),
    flag: new MeshStandardMaterial({ color: team, roughness: 0.6, side: DoubleSide })
  };
  const baseY = clamp(asset.sternRailY, -dims.hH * 0.3, dims.hH - 0.45);
  addPennant(group, pennantMats, 0, baseY, -dims.hL * 0.88, dims.hH - 0.05);

  // V6 §2 style handles: the hull material is SHARED per type — applyBoatStyle
  // clones it on first personalization. Trim/pennant mats are already private.
  group.userData.styleHandles = { hull, trimMat, flagMat: pennantMats.flag };
  if (group.userData.style) applyBoatStyle(group, group.userData.style, group.userData.styleOpts);
}

// --- V6 §2: garage style pack --------------------------------------------------
// applyBoatStyle(group, style, { inMatch }) — style = catalog indices (see shared
// STYLE). Hull paint MULTIPLIES the model texture (index 0 = factory white),
// finish drives roughness/metalness, pennant swaps to a procedural design flag,
// trail color rides userData for effects. inMatch keeps the rub-rail TRIM on the
// TEAM color (readability); the garage previews the personal trim.
// True repaints (John): factory paint (index 0) keeps the original livery map;
// any other primary swaps to a GRAYSCALE diffuse so the paint color reads TRUE
// (multiply over gray = solid color with all the texture detail preserved).
// --- V10 Paint Kit ----------------------------------------------------------
// paintkit.jpg = detail composite (grayscale where paint/accent multiply in,
// factory color elsewhere); masks.png R=paint G=accent (linear, not srgb).
// Decals are PROCEDURAL in object space — one definition fits every hull.
const _kitCache = new Map(); // type -> { kit: Texture, masks: Texture }
function kitFor(type) {
  if (typeof document === 'undefined') return null;
  let k = _kitCache.get(type);
  if (!k) {
    const kit = new TextureLoader().load(`/models/${type}/paintkit.jpg`);
    kit.colorSpace = SRGBColorSpace;
    kit.flipY = false;
    const masks = new TextureLoader().load(`/models/${type}/masks.png`);
    masks.flipY = false; // linear data — no colorSpace
    k = { kit, masks };
    _kitCache.set(type, k);
  }
  return k;
}

// Patch a hull material ONCE with the Paint Kit layers. Uniform objects live
// on material.userData.pk so style changes never recompile.
const PK_GLSL_PATTERN = `
float rwDecal(int id, vec3 p) {
  if (id == 1) return step(abs(p.x - 0.5), 0.09);                                   // center stripe
  if (id == 2) return step(abs(abs(p.x - 0.5) - 0.17), 0.05);                       // twin stripes
  if (id == 3) return step(0.72, fract((p.z * 2.6 + p.x * 0.9))) ;                  // rally slash
  if (id == 4) return smoothstep(0.52, 0.95, p.z);                                  // bow fade
  if (id == 5) { vec2 f = fract(vec2(p.z * 7.0, p.x * 5.0)) - 0.5; return step(length(f), 0.31); } // dot camo
  return 0.0;
}
`;
function attachPaintKit(mat, masksTex, hullBox) {
  if (mat.userData.pk) return mat.userData.pk;
  const size = new Vector3().subVectors(hullBox.max, hullBox.min);
  const pk = {
    uPKMasks: { value: masksTex },
    uPKPaint: { value: new Color(0xffffff) },
    uPKAccent: { value: new Color(0xffffff) },
    uPKDecal: { value: 0 },
    uPKDecalColor: { value: new Color(0xffffff) },
    uPKOn: { value: 0 },
    uPKMin: { value: hullBox.min.clone() },
    uPKInv: { value: new Vector3(1 / (size.x || 1), 1 / (size.y || 1), 1 / (size.z || 1)) }
  };
  mat.userData.pk = pk;
  mat.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, pk);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vPKObj;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvPKObj = position;');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>
varying vec3 vPKObj;
uniform sampler2D uPKMasks;
uniform vec3 uPKPaint;
uniform vec3 uPKAccent;
uniform int uPKDecal;
uniform vec3 uPKDecalColor;
uniform float uPKOn;
uniform vec3 uPKMin;
uniform vec3 uPKInv;
${PK_GLSL_PATTERN}`)
      .replace('#include <map_fragment>', `#include <map_fragment>
if (uPKOn > 0.5) {
  vec4 pkm = texture2D(uPKMasks, vMapUv);
  vec3 objn = clamp((vPKObj - uPKMin) * uPKInv, 0.0, 1.0);
  float dec = rwDecal(uPKDecal, objn);
  vec3 painted = diffuseColor.rgb * mix(uPKPaint, uPKDecalColor, dec);
  diffuseColor.rgb = mix(diffuseColor.rgb, painted, pkm.r);
  diffuseColor.rgb = mix(diffuseColor.rgb, diffuseColor.rgb * uPKAccent, pkm.g);
}`);
  };
  mat.needsUpdate = true;
  return pk;
}

const _grayMapCache = new Map(); // type -> Texture
function grayMapFor(type) {
  if (typeof document === 'undefined') return null;
  let t = _grayMapCache.get(type);
  if (!t) {
    t = new TextureLoader().load(`/models/${type}/diffuse-gray.jpg`);
    t.colorSpace = SRGBColorSpace;
    t.flipY = false;
    _grayMapCache.set(type, t);
  }
  return t;
}

const _pennantTexCache = new Map(); // `${design}:${color}` -> CanvasTexture

function drawPennantCanvas(designIdx, colorHex) {
  if (typeof document === 'undefined') return null;
  const design = STYLE.pennants[designIdx] ?? STYLE.pennants[0];
  const cv = document.createElement('canvas');
  cv.width = 96; cv.height = 64;
  const cx = cv.getContext('2d');
  const col = '#' + colorHex.toString(16).padStart(6, '0');
  cx.fillStyle = col; cx.fillRect(0, 0, 96, 64);
  cx.fillStyle = 'rgba(255,255,255,0.92)';
  cx.strokeStyle = 'rgba(255,255,255,0.92)';
  cx.lineWidth = 6;
  drawPennantDesign(cx, design, col);
  return cv;
}

function drawPennantDesign(cx, design, col) {
  switch (design) {
    case 'stripes':
      for (let i = 0; i < 3; i++) cx.fillRect(0, 6 + i * 20, 96, 8);
      break;
    case 'shark': // fin silhouette
      cx.beginPath(); cx.moveTo(18, 50); cx.quadraticCurveTo(46, 2, 58, 46); cx.closePath(); cx.fill();
      break;
    case 'wave':
      cx.beginPath(); cx.moveTo(0, 40);
      for (let x = 0; x <= 96; x += 8) cx.lineTo(x, 40 + Math.sin(x * 0.28) * 9);
      cx.stroke();
      break;
    case 'skull':
      cx.beginPath(); cx.arc(48, 26, 15, 0, Math.PI * 2); cx.fill();
      cx.fillRect(40, 38, 16, 9);
      cx.fillStyle = col;
      cx.beginPath(); cx.arc(42, 24, 4, 0, Math.PI * 2); cx.arc(54, 24, 4, 0, Math.PI * 2); cx.fill();
      break;
    case 'bolt':
      cx.beginPath(); cx.moveTo(52, 6); cx.lineTo(34, 36); cx.lineTo(47, 36);
      cx.lineTo(40, 58); cx.lineTo(64, 26); cx.lineTo(50, 26); cx.closePath(); cx.fill();
      break;
    case 'anchor':
      cx.beginPath(); cx.arc(48, 18, 7, 0, Math.PI * 2); cx.stroke();
      cx.fillRect(45, 24, 6, 26);
      cx.beginPath(); cx.arc(48, 46, 14, Math.PI * 0.15, Math.PI * 0.85); cx.stroke();
      break;
    // --- V8 premium designs (shop.js) --------------------------------------
    case 'kraken': // curling tentacles rising from the hoist
      for (let i = 0; i < 4; i++) {
        const x0 = 16 + i * 20;
        cx.beginPath();
        cx.moveTo(x0, 58);
        cx.quadraticCurveTo(x0 - 8, 34 - i * 3, x0 + 6, 22 - i * 2);
        cx.quadraticCurveTo(x0 + 14, 16 - i * 2, x0 + 8, 12 - i);
        cx.stroke();
      }
      cx.beginPath(); cx.arc(30, 14, 4, 0, Math.PI * 2); cx.arc(58, 10, 3, 0, Math.PI * 2); cx.fill();
      break;
    case 'compass': // rose with cardinal points
      cx.beginPath(); cx.arc(48, 32, 20, 0, Math.PI * 2); cx.stroke();
      cx.beginPath();
      cx.moveTo(48, 6);  cx.lineTo(54, 28); cx.lineTo(48, 32); cx.lineTo(42, 28); cx.closePath(); cx.fill();
      cx.beginPath();
      cx.moveTo(48, 58); cx.lineTo(42, 36); cx.lineTo(48, 32); cx.lineTo(54, 36); cx.closePath(); cx.fill();
      cx.fillRect(24, 30, 12, 4); cx.fillRect(60, 30, 12, 4);
      break;
    case 'chevrons': // raked racing chevrons
      for (let i = 0; i < 3; i++) {
        const x0 = 12 + i * 24;
        cx.beginPath();
        cx.moveTo(x0, 10); cx.lineTo(x0 + 14, 32); cx.lineTo(x0, 54);
        cx.lineTo(x0 + 8, 54); cx.lineTo(x0 + 22, 32); cx.lineTo(x0 + 8, 10);
        cx.closePath(); cx.fill();
      }
      break;
    case 'sunburst': // rays from the hoist corner
      for (let i = 0; i < 7; i++) {
        const a = -0.15 - (i / 6) * (Math.PI / 2 - 0.3);
        cx.beginPath();
        cx.moveTo(4, 60);
        cx.lineTo(4 + Math.cos(a) * 96, 60 + Math.sin(a) * 96);
        cx.stroke();
      }
      cx.beginPath(); cx.arc(4, 60, 12, 0, Math.PI * 2); cx.fill();
      break;
  }
}

// Garage item cards (RL browser): the flag design as a small transparent-bg dataURL.
export function getPennantThumbnail(designIdx, colorHex = 0x35c4e8) {
  const cv = drawPennantCanvas(designIdx, colorHex);
  return cv ? cv.toDataURL('image/png') : '';
}

function pennantTexture(designIdx, colorHex) {
  const design = STYLE.pennants[designIdx] ?? STYLE.pennants[0];
  const key = design + ':' + colorHex;
  let tex = _pennantTexCache.get(key);
  if (tex || typeof document === 'undefined') return tex ?? null;
  const cv = drawPennantCanvas(designIdx, colorHex);
  if (!cv) return null;
  tex = new CanvasTexture(cv);
  tex.colorSpace = SRGBColorSpace;
  _pennantTexCache.set(key, tex);
  return tex;
}

export function applyBoatStyle(group, style, opts = {}) {
  if (!group || !style || !style.blue) return;   // expects the sanitized V6 team shape
  const team = opts.team === 'orange' ? 'orange' : 'blue';
  const part = style[team];
  group.userData.style = style;
  group.userData.styleOpts = opts;
  const paint = STYLE.teamPaints[team][part.pri] ?? STYLE.teamPaints[team][0];
  const accent = STYLE.accents[part.acc] ?? 0xffffff;
  const trail = STYLE.trails[style.r] ?? 0xffffff;
  group.userData.trailColor = trail;   // effects tint source
  group.userData.engineVoice = STYLE.engines[style.eng] ?? 'sport';
  const h = group.userData.styleHandles;
  if (!h) return;   // placeholder still up — swapInModel re-applies from userData

  if (!group.userData.ownHullMat) {
    h.hull.material = h.hull.material.clone();
    group.userData.ownHullMat = true;
  }
  const hm = h.hull.material;
  if (!group.userData.factoryMap) group.userData.factoryMap = hm.map;
  // V10 Paint Kit: masks keep accents/seats/glass out of the paint; decals are
  // procedural in object space and recolor with the ACCENT slot (RL-style).
  const kit = kitFor(group.userData.boatType);
  const hullBox = group.userData.hullBox ||
    (group.userData.hullBox = (h.hull.geometry.boundingBox ??
      (h.hull.geometry.computeBoundingBox(), h.hull.geometry.boundingBox)).clone());
  if (kit) {
    const pk = attachPaintKit(hm, kit.masks, hullBox);
    const decal = part.dec | 0;
    if (part.pri === 0 && decal === 0) {
      hm.map = group.userData.factoryMap;   // untouched factory livery
      pk.uPKOn.value = 0;
    } else {
      hm.map = kit.kit;
      pk.uPKOn.value = 1;
      // factory pri (0) with a decal: body stays near-white so the decal pops
      pk.uPKPaint.value.setHex(part.pri === 0 ? 0xf2f5f7 : paint);
      pk.uPKAccent.value.setHex(accent);
      pk.uPKDecal.value = decal;
      pk.uPKDecalColor.value.setHex(accent);
    }
    hm.color.setHex(0xffffff); // all coloring happens in the kit layers now
  } else if (part.pri !== 0) {
    const gm = grayMapFor(group.userData.boatType); // node/test fallback path
    if (gm) hm.map = gm;
    hm.color.setHex(paint);
  }
  const finish = STYLE.finishes[part.fin] ?? 'gloss';
  if (finish === 'matte') { hm.roughness = 0.88; hm.metalness = 0.04; }
  else if (finish === 'flake') { hm.roughness = 0.34; hm.metalness = 0.65; }
  else { hm.roughness = 0.42; hm.metalness = 0.18; }
  hm.needsUpdate = true;

  // Accent: rub-rail trim + pennant. Team identity is guaranteed by the
  // team-locked PRIMARY grid (RL rule), so the accent is personal everywhere.
  const trim = new Color(accent);
  h.trimMat.color.copy(trim).multiplyScalar(0.35);
  h.trimMat.emissive.copy(trim);

  const tex = pennantTexture(style.pen, accent);
  if (tex) {
    h.flagMat.map = tex;
    h.flagMat.color.setHex(0xffffff);
    h.flagMat.needsUpdate = true;
  }
}

// ---------------------------------------------------------------------------
// lobby thumbnails (DESIGN-V2 §6/§9) — one offscreen render per type, cached
// ---------------------------------------------------------------------------

const thumbCache = new Map(); // type -> Promise<dataURL>
const THUMB_W = 256;
const THUMB_H = 160;
// 1×1 transparent PNG — non-browser callers get a valid (blank) <img> src
const THUMB_BLANK =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

export function getBoatThumbnail(type) {
  if (!BOATS[type]) {
    return Promise.reject(new Error(`getBoatThumbnail: unknown boat type "${type}"`));
  }
  let p = thumbCache.get(type);
  if (!p) {
    p = renderBoatThumbnail(type);
    p.catch(() => {}); // cached promise stays quiet; callers handle their copy
    thumbCache.set(type, p);
  }
  return p;
}

async function renderBoatThumbnail(type) {
  if (!isBrowser()) return THUMB_BLANK;

  const group = createBoatMesh(type, 0x53d6ff); // neutral aqua trim — lobby card tints itself
  try {
    // createBoatMesh registered its swap .then on the same cached promise
    // BEFORE this await, so the real hull is already in `group` when this
    // resolves; on failure we simply shoot the procedural placeholder.
    await ensureModel(type);
  } catch { /* placeholder thumbnail */ }

  const renderer = new WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true });
  try {
    renderer.setPixelRatio(1);
    renderer.setSize(THUMB_W, THUMB_H);
    renderer.toneMapping = ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.05;

    const scene = new Scene(); // background stays null ⇒ transparent card
    scene.add(group);
    const key = new DirectionalLight(0xfff1dc, 3.2); // warm key, golden-hour kin
    key.position.set(2.2, 3.1, 2.6);
    scene.add(key);
    const rim = new DirectionalLight(0x9cc8ff, 1.1);
    rim.position.set(-2.6, 1.4, -2.2);
    scene.add(rim);
    scene.add(new HemisphereLight(0xcfe4ff, 0x2c3238, 0.85));

    const [L, W, H] = BOATS[type].hitbox;
    const cam = new PerspectiveCamera(30, THUMB_W / THUMB_H, 0.05, 100);
    const radius = 0.5 * Math.hypot(L, W, H);
    const fovV = (cam.fov * Math.PI) / 180;
    const fovH = 2 * Math.atan(Math.tan(fovV / 2) * cam.aspect);
    const dist = (radius / Math.sin(Math.min(fovV, fovH) / 2)) * 1.04;
    cam.position.set(0.84, 0.5, 1.0).normalize().multiplyScalar(dist); // 3/4 hero, bow toward camera
    cam.lookAt(0, -H * 0.06, 0);

    renderer.render(scene, cam);
    return renderer.domElement.toDataURL('image/png');
  } finally {
    // context loss frees every GPU copy this throwaway renderer made; the
    // cached geometry/material stay valid CPU-side for the live renderer.
    renderer.dispose();
    renderer.forceContextLoss();
  }
}
