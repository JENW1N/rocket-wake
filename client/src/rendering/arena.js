// Rocket Wake — arena dressing (DESIGN.md §9).
// createArena() → { group, update(t, padMask) }. Everything procedural:
//  - buoy-rope perimeter at the waterline (instanced bobbing buoys + sagging rope)
//  - tall glass wall panels: additive fresnel shader — edge glow only, never occludes
//  - goal structures per ARENA.goal: thick frame, emissive team trim, sagging line net
//  - floating boost rings at MOVE.pads (spin/bob, dimmed while consumed)
//  - bleacher barges + light towers outside the walls for depth
//
// padMask convention: bit i (1 << i) SET ⇒ pad i is available; cleared ⇒ consumed
// (dimmed). A null/undefined padMask lights everything (lobby warmup).

import {
  AdditiveBlending, BoxGeometry, BufferAttribute, BufferGeometry, Color,
  CylinderGeometry, DoubleSide, Group, InstancedMesh, LineBasicMaterial,
  LineSegments, Matrix4, Mesh, MeshPhysicalMaterial, MeshStandardMaterial,
  OctahedronGeometry, PlaneGeometry, ShaderMaterial, SphereGeometry, TorusGeometry
} from 'three';
import { ARENA, MOVE, TEAM_COLORS, WATER } from '../../../shared/constants.js';

// per-frame temps — update() must not allocate
const _m4 = new Matrix4(); // stays identity except translation
const _color = new Color();

// ---------------------------------------------------------------------------
// buoy-rope perimeter: rounded-rect walk matching the arena's corner ramps,
// with gaps across both goal mouths

function buildBuoyPath() {
  const hw = ARENA.halfWidth - 0.9;
  const hl = ARENA.halfLength - 0.9;
  const r = ARENA.cornerRadius;
  const ge = ARENA.goal.width / 2 + 0.6; // keep the rope clear of the goal mouth
  const sx = hw - r, sz = hl - r;        // corner arc centers
  const spacing = 2.6;

  const pts = [];            // [x, z] buoy anchors, ordered walk
  const gapAfter = new Set(); // rope skips the span after these indices

  const line = (x0, z0, x1, z1, includeStart) => {
    const len = Math.hypot(x1 - x0, z1 - z0);
    const n = Math.max(1, Math.round(len / spacing));
    for (let k = includeStart ? 0 : 1; k <= n; k++) {
      pts.push([x0 + ((x1 - x0) * k) / n, z0 + ((z1 - z0) * k) / n]);
    }
  };
  const arc = (cx, cz, a0, a1) => {
    const len = Math.abs(a1 - a0) * r;
    const n = Math.max(2, Math.round(len / spacing));
    for (let k = 1; k <= n; k++) {
      const a = a0 + ((a1 - a0) * k) / n;
      pts.push([cx + r * Math.cos(a), cz + r * Math.sin(a)]);
    }
  };
  const gap = () => gapAfter.add(pts.length - 1);

  line(ge, -hl, sx, -hl, true);
  arc(sx, -sz, -Math.PI / 2, 0);
  line(hw, -sz, hw, sz, false);
  arc(sx, sz, 0, Math.PI / 2);
  line(sx, hl, ge, hl, false);
  gap(); // orange goal mouth
  line(-ge, hl, -sx, hl, true);
  arc(-sx, sz, Math.PI / 2, Math.PI);
  line(-hw, sz, -hw, -sz, false);
  arc(-sx, -sz, Math.PI, Math.PI * 1.5);
  line(-sx, -hl, -ge, -hl, false);
  gap(); // blue goal mouth (loop does not close across it)
  return { pts, gapAfter };
}

function buildBuoys(group) {
  const { pts, gapAfter } = buildBuoyPath();
  const n = pts.length;

  const buoys = new InstancedMesh(
    new SphereGeometry(0.3, 10, 8),
    new MeshPhysicalMaterial({ color: 0xffffff, roughness: 0.45, clearcoat: 0.7, clearcoatRoughness: 0.3 }),
    n
  );
  buoys.frustumCulled = false; // instances span the whole arena
  buoys.castShadow = false;
  buoys.receiveShadow = false;
  for (let i = 0; i < n; i++) {
    _m4.setPosition(pts[i][0], WATER.level, pts[i][1]);
    buoys.setMatrixAt(i, _m4);
    buoys.setColorAt(i, _color.setHex(i % 2 ? 0xe84a35 : 0xf2f2ee));
  }
  buoys.instanceColor.needsUpdate = true;
  group.add(buoys);

  // rope: two straight segments per span with a sagging midpoint
  const ropePos = [];
  const ropeY = WATER.level - 0.02;
  for (let i = 0; i < n - 1; i++) {
    if (gapAfter.has(i)) continue;
    const [x0, z0] = pts[i];
    const [x1, z1] = pts[i + 1];
    const mx = (x0 + x1) / 2, mz = (z0 + z1) / 2;
    ropePos.push(x0, ropeY, z0, mx, ropeY - 0.16, mz);
    ropePos.push(mx, ropeY - 0.16, mz, x1, ropeY, z1);
  }
  const ropeGeo = new BufferGeometry();
  ropeGeo.setAttribute('position', new BufferAttribute(new Float32Array(ropePos), 3));
  const rope = new LineSegments(ropeGeo, new LineBasicMaterial({ color: 0x3a3f45, transparent: true, opacity: 0.7 }));
  rope.frustumCulled = false;
  group.add(rope);

  return { buoys, pts, n };
}

// ---------------------------------------------------------------------------
// glass walls: additive fresnel — bright only at grazing angles/edges, so the
// panels read as glass without ever occluding play

function makeFresnelMaterial() {
  return new ShaderMaterial({
    uniforms: { uColor: { value: new Color(0x7fd4ff) } },
    vertexShader: /* glsl */ `
      varying vec3 vNormalW;
      varying vec3 vPosW;
      varying vec2 vUv;
      void main() {
        vNormalW = normalize(mat3(modelMatrix) * normal);
        vec4 wp = modelMatrix * vec4(position, 1.0);
        vPosW = wp.xyz;
        vUv = uv;
        gl_Position = projectionMatrix * viewMatrix * wp;
      }`,
    fragmentShader: /* glsl */ `
      uniform vec3 uColor;
      varying vec3 vNormalW;
      varying vec3 vPosW;
      varying vec2 vUv;
      void main() {
        vec3 V = normalize(cameraPosition - vPosW);
        float fres = pow(1.0 - abs(dot(normalize(vNormalW), V)), 3.0);
        float edge = smoothstep(0.86, 1.0, vUv.y) * 0.10;  // faint lit top edge
        gl_FragColor = vec4(uColor * (fres * 0.35 + edge + 0.012), 1.0);
      }`,
    transparent: true,
    blending: AdditiveBlending,
    depthWrite: false,
    side: DoubleSide
  });
}

function buildGlassWalls(group) {
  const glass = makeFresnelMaterial();
  const hw = ARENA.halfWidth, hl = ARENA.halfLength, ch = ARENA.ceiling, r = ARENA.cornerRadius;
  const gw = ARENA.goal.width, gh = ARENA.goal.height;

  const addPanel = (w, h, x, y, z, ry) => {
    const p = new Mesh(new PlaneGeometry(w, h), glass);
    p.position.set(x, y, z);
    p.rotation.y = ry;
    group.add(p);
  };
  // side walls (between the corner ramps)
  addPanel(2 * hl - 2 * r, ch, hw, ch / 2, 0, -Math.PI / 2);
  addPanel(2 * hl - 2 * r, ch, -hw, ch / 2, 0, Math.PI / 2);
  // end walls: sections beside each goal mouth + header above it
  for (const zs of [1, -1]) {
    const z = zs * hl;
    const secW = hw - r - gw / 2;
    addPanel(secW, ch, gw / 2 + secW / 2, ch / 2, z, zs > 0 ? Math.PI : 0);
    addPanel(secW, ch, -(gw / 2 + secW / 2), ch / 2, z, zs > 0 ? Math.PI : 0);
    addPanel(gw, ch - gh, 0, gh + (ch - gh) / 2, z, zs > 0 ? Math.PI : 0);
  }
  // quarter-cylinder shells over the rounded corner ramps
  const starts = [[1, 1, 0], [1, -1, Math.PI / 2], [-1, -1, Math.PI], [-1, 1, Math.PI * 1.5]];
  for (const [xs, zs, theta] of starts) {
    const shell = new Mesh(new CylinderGeometry(r, r, ch, 12, 1, true, theta, Math.PI / 2), glass);
    shell.position.set(xs * (hw - r), ch / 2, zs * (hl - r));
    group.add(shell);
  }
  // slim mullions so the glass reads as panels
  const mullionMat = new MeshStandardMaterial({ color: 0x4a545e, metalness: 0.7, roughness: 0.4 });
  const mullionGeo = new BoxGeometry(0.14, ch, 0.14);
  const addMullion = (x, z) => {
    const m = new Mesh(mullionGeo, mullionMat);
    m.position.set(x, ch / 2, z);
    group.add(m);
  };
  for (let z = -(hl - r); z <= hl - r + 0.01; z += 13) {
    addMullion(hw, z);
    addMullion(-hw, z);
  }
  for (const x of [gw / 2, 20.5, hw - r]) {
    for (const xs of [1, -1]) {
      addMullion(xs * x, hl);
      addMullion(xs * x, -hl);
    }
  }
}

// ---------------------------------------------------------------------------
// goals: frame + emissive team trim + procedural sagging net (LineSegments)

function buildNet(zSign) {
  const gw2 = ARENA.goal.width / 2 - 0.2;
  const gh = ARENA.goal.height;
  const gd = ARENA.goal.depth;
  const hl = ARENA.halfLength;
  const z0 = hl + 0.35;
  const zBack = hl + gd - 0.2;
  const P = 0.62; // droop exponent: taut at the crossbar, slack at the waterline
  const prof = (y) => z0 + (zBack - z0) * Math.pow(Math.max(0, 1 - y / gh), P);
  const yTop = (z) => gh * (1 - Math.pow((z - z0) / (zBack - z0), 1 / P));

  const pos = [];
  const seg = (x1, y1, z1, x2, y2, z2) => pos.push(x1, y1, z1, x2, y2, z2);

  const nx = 23, ny = 10, nzSide = 7, hseg = 12;
  // back/top surface — vertical strands following the droop profile
  for (let i = 0; i < nx; i++) {
    const x = -gw2 + (2 * gw2 * i) / (nx - 1);
    let py = gh, pz = prof(gh);
    for (let k = 1; k <= ny; k++) {
      const y = gh - (gh * k) / ny;
      const z = prof(y);
      seg(x, py, zSign * pz, x, y, zSign * z);
      py = y; pz = z;
    }
  }
  // horizontal strands with a little extra sag mid-span
  for (let k = 0; k <= ny; k++) {
    const y = gh - (gh * k) / ny;
    const zRow = prof(y);
    const sag = (x) => zRow + 0.12 * Math.sin((Math.PI * (x + gw2)) / (2 * gw2));
    let px = -gw2;
    for (let i = 1; i <= hseg; i++) {
      const x = -gw2 + (2 * gw2 * i) / hseg;
      seg(px, y, zSign * sag(px), x, y, zSign * sag(x));
      px = x;
    }
  }
  // side curtains: depth strands per level + verticals up to the droop edge
  for (const side of [1, -1]) {
    for (let k = 0; k <= ny; k++) {
      const y = gh - (gh * k) / ny;
      seg(side * gw2, y, zSign * z0, side * gw2, y, zSign * prof(y));
    }
    for (let j = 1; j <= nzSide; j++) {
      const z = z0 + ((zBack - z0) * j) / (nzSide + 1);
      seg(side * gw2, 0, zSign * z, side * gw2, yTop(z), zSign * z);
    }
  }

  const geo = new BufferGeometry();
  geo.setAttribute('position', new BufferAttribute(new Float32Array(pos), 3));
  return new LineSegments(geo, new LineBasicMaterial({ color: 0xf0f0f0, transparent: true, opacity: 0.4 }));
}

function buildGoal(group, zSign, teamColorHex) {
  const gw = ARENA.goal.width, gh = ARENA.goal.height, gd = ARENA.goal.depth;
  const hl = ARENA.halfLength;
  const frameMat = new MeshPhysicalMaterial({ color: 0xeef0f2, clearcoat: 0.8, clearcoatRoughness: 0.2, roughness: 0.45, metalness: 0.1 });
  const trimMat = new MeshStandardMaterial({ color: teamColorHex, emissive: teamColorHex, emissiveIntensity: 2.2, roughness: 0.4 });
  const backMat = new MeshStandardMaterial({ color: 0x878f98, metalness: 0.8, roughness: 0.45 });

  const g = new Group();
  // thick posts + crossbar (extend below the waterline)
  const postGeo = new BoxGeometry(0.5, 8.7, 0.6);
  for (const s of [1, -1]) {
    const post = new Mesh(postGeo, frameMat);
    post.position.set(s * (gw / 2 + 0.25), 2.95, zSign * (hl + 0.3));
    g.add(post);
  }
  const bar = new Mesh(new BoxGeometry(gw + 1, 0.6, 0.6), frameMat);
  bar.position.set(0, gh + 0.3, zSign * (hl + 0.3));
  g.add(bar);
  // glowing team trim just inside the mouth
  for (const s of [1, -1]) {
    const trim = new Mesh(new BoxGeometry(0.12, gh, 0.12), trimMat);
    trim.position.set(s * (gw / 2 + 0.02), gh / 2, zSign * (hl + 0.05));
    g.add(trim);
  }
  const topTrim = new Mesh(new BoxGeometry(gw + 0.2, 0.12, 0.12), trimMat);
  topTrim.position.set(0, gh - 0.06, zSign * (hl + 0.05));
  g.add(topTrim);
  // light rear frame holding the net
  for (const s of [1, -1]) {
    const bp = new Mesh(new BoxGeometry(0.25, 7.5, 0.25), backMat);
    bp.position.set(s * (gw / 2 + 0.15), 2.9, zSign * (hl + gd - 0.15));
    g.add(bp);
  }
  const bb = new Mesh(new BoxGeometry(gw + 0.6, 0.25, 0.25), backMat);
  bb.position.set(0, gh + 0.15, zSign * (hl + gd - 0.15));
  g.add(bb);

  g.traverse((o) => {
    if (o.isMesh) {
      o.castShadow = true;
      o.receiveShadow = true;
    }
  });
  const net = buildNet(zSign);
  net.frustumCulled = false;
  g.add(net);
  group.add(g);
}

// ---------------------------------------------------------------------------
// boost pads: floating emissive rings at MOVE.pads

function buildPads(group) {
  const pads = [];
  for (let i = 0; i < MOVE.pads.length; i++) {
    const [x, z, big] = MOVE.pads[i];
    const mat = new MeshStandardMaterial({
      color: 0x15130e,
      emissive: big ? 0xffb424 : 0x35d4ff,
      emissiveIntensity: big ? 2.4 : 1.8,
      roughness: 0.5
    });
    const pad = new Group();
    pad.position.set(x, 0.55, z);
    const ring = new Mesh(new TorusGeometry(big ? 1.9 : 1.15, big ? 0.16 : 0.11, 12, 40), mat);
    ring.rotation.x = Math.PI / 2; // lie flat on the water
    pad.add(ring);
    const core = new Mesh(new OctahedronGeometry(big ? 0.42 : 0.22, 0), mat);
    pad.add(core);
    group.add(pad);
    pads.push({ group: pad, mat, glow: big ? 2.4 : 1.8, spin: big ? 0.7 : 1.1, phase: i * 1.9, baseY: 0.55 });
  }
  return pads;
}

// ---------------------------------------------------------------------------
// backdrop: bleacher barges + light towers outside the walls

function buildBarge() {
  const b = new Group();
  const hullMat = new MeshStandardMaterial({ color: 0x4a5058, roughness: 0.7, metalness: 0.3 });
  const rowMats = [
    new MeshStandardMaterial({ color: 0xd8d3c6, roughness: 0.85 }),
    new MeshStandardMaterial({ color: 0x9aa3ad, roughness: 0.85 })
  ];
  const hull = new Mesh(new BoxGeometry(18, 1.6, 6), hullMat);
  hull.position.y = 0.25;
  b.add(hull);
  for (let k = 0; k < 5; k++) {
    const row = new Mesh(new BoxGeometry(17, 0.45, 1.05), rowMats[k % 2]);
    row.position.set(0, 1.25 + 0.52 * k, 1.9 - 0.95 * k); // ascending away from the field
    b.add(row);
  }
  const roof = new Mesh(new BoxGeometry(17.6, 0.12, 1.8), hullMat);
  roof.position.set(0, 4.5, -1.4);
  b.add(roof);
  for (const s of [1, -1]) {
    const post = new Mesh(new CylinderGeometry(0.08, 0.08, 3.3, 6), hullMat);
    post.position.set(s * 8.2, 2.85, -2.1);
    b.add(post);
  }
  b.traverse((o) => {
    if (o.isMesh) {
      o.castShadow = true;
      o.receiveShadow = true;
    }
  });
  return b;
}

function buildLightTower(x, z) {
  const t = new Group();
  t.position.set(x, 0, z);
  t.rotation.y = Math.atan2(-x, -z); // face the arena center
  const grey = new MeshStandardMaterial({ color: 0x3c4249, roughness: 0.6, metalness: 0.5 });
  const float_ = new Mesh(new CylinderGeometry(1.6, 1.8, 1.2, 12), grey);
  float_.position.y = 0.4;
  t.add(float_);
  const pole = new Mesh(new CylinderGeometry(0.28, 0.45, 26, 10), grey);
  pole.position.y = 13.6;
  t.add(pole);
  const head = new Mesh(new BoxGeometry(3.4, 1.1, 0.7), grey);
  head.position.y = 26.8;
  t.add(head);
  const lamp = new Mesh(
    new BoxGeometry(3.0, 0.8, 0.08),
    new MeshStandardMaterial({ color: 0x111111, emissive: 0xfff1cf, emissiveIntensity: 1.6 })
  );
  lamp.position.set(0, 26.8, 0.4);
  t.add(lamp);
  t.traverse((o) => {
    if (o.isMesh) {
      o.castShadow = true;
      o.receiveShadow = true;
    }
  });
  return t;
}

// ---------------------------------------------------------------------------

export function createArena() {
  const group = new Group();
  group.name = 'arena';

  const { buoys, pts: buoyPts, n: buoyCount } = buildBuoys(group);
  buildGlassWalls(group);
  buildGoal(group, -1, TEAM_COLORS.default.blue);   // blue defends z = −halfLength
  buildGoal(group, 1, TEAM_COLORS.default.orange);
  const pads = buildPads(group);

  const barges = [];
  const bargeSpots = [
    [ARENA.halfWidth + 14, -12, -Math.PI / 2],
    [-(ARENA.halfWidth + 14), 10, Math.PI / 2],
    [20, -(ARENA.halfLength + 14), 0],
    [-20, ARENA.halfLength + 14, Math.PI]
  ];
  for (const [x, z, ry] of bargeSpots) {
    const barge = buildBarge();
    barge.position.set(x, 0, z);
    barge.rotation.y = ry;
    group.add(barge);
    barges.push(barge);
  }
  for (const [xs, zs] of [[1, 1], [1, -1], [-1, 1], [-1, -1]]) {
    group.add(buildLightTower(xs * (ARENA.halfWidth + 7), zs * (ARENA.halfLength + 6)));
  }

  function update(t, padMask) {
    const mask = padMask == null ? 0xffffffff : padMask;
    for (let i = 0; i < pads.length; i++) {
      const p = pads[i];
      p.group.rotation.y = t * p.spin + p.phase;
      p.group.rotation.x = 0.10 * Math.sin(t * 0.9 + p.phase);
      p.group.rotation.z = 0.10 * Math.cos(t * 0.8 + p.phase);
      p.group.position.y = p.baseY + 0.15 * Math.sin(t * 1.25 + p.phase);
      p.mat.emissiveIntensity = ((mask >>> i) & 1) ? p.glow : 0.12;
    }
    for (let i = 0; i < buoyCount; i++) {
      // _m4's rotation part is never touched — write translation directly
      _m4.elements[12] = buoyPts[i][0];
      _m4.elements[13] = WATER.level + 0.04 + 0.10 * Math.sin(t * 1.15 + i * 1.7);
      _m4.elements[14] = buoyPts[i][1];
      buoys.setMatrixAt(i, _m4);
    }
    buoys.instanceMatrix.needsUpdate = true;
    for (let i = 0; i < barges.length; i++) {
      barges[i].position.y = 0.08 * Math.sin(t * 0.45 + i * 2.1);
      barges[i].rotation.x = 0.015 * Math.sin(t * 0.5 + i);
    }
  }

  return { group, update };
}
