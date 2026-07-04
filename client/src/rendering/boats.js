// Rocket Wake — procedural boat meshes (DESIGN.md §9).
//
// Fairness contract: every boat's visual silhouette fits EXACTLY inside
// BOATS[type].hitbox ([length z, width x, height y], FULL extents, origin at the
// hitbox center, +Z forward, +Y up). The extreme details are deliberately placed
// ON the box faces: rub rails / pontoon tubes touch ±width/2, bow tip and stern
// (or outboard cowl) touch ±length/2, keel touches −height/2 and the tallest
// fitting (grips / windshield / bimini / radar arch) touches +height/2.
//
// Team color appears only as accent stripes (rub rail, deck stripe, fascia) plus
// one tinted region (seat / cowl / canvas / roof) — hull bases stay cream,
// graphite and brushed metal so the fleet reads nautical.

import {
  BoxGeometry, BufferAttribute, BufferGeometry, CapsuleGeometry, CatmullRomCurve3,
  Color, CylinderGeometry, DoubleSide, ExtrudeGeometry, Group, Mesh,
  MeshPhysicalMaterial, Shape, TorusGeometry, TubeGeometry, Vector3
} from 'three';
import { BOATS } from '../../../shared/constants.js';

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

  const waterlineY = -dims.hH + def.draft; // local y of the design waterline
  g.userData.nameAnchor = new Vector3(0, dims.hH + 0.85, 0);
  g.userData.stern = new Vector3(0, waterlineY, -dims.hL);
  g.userData.bow = new Vector3(0, waterlineY, dims.hL);
  g.userData.teamColor = teamColorHex; // effects.js tint source (colorblind palette rides along)

  g.traverse((o) => {
    if (o.isMesh) {
      const opaque = o.material.transparent !== true;
      o.castShadow = opaque;
      o.receiveShadow = opaque;
    }
  });
  return g;
}
