// Rocket Wake — arena dressing + floating FIFA bowl (DESIGN.md §9, DESIGN-V2 §5).
//
// createArena(quality = 'med') → { group, update, setTeamColors, setQuality }
//
//   setQuality(tier) — V5 governor knob ('potato'|'low'|'med'|'high'): rebuilds
//     ONLY the instanced egg crowd at CROWD.counts[tier] (potato 1200). Every
//     other arena piece is tier-independent, so a tier step never re-runs the
//     full stadium build. Unknown tiers fall back to 'med' (same rule as
//     construction). Also exposed as group.userData.setQuality.
//
//   update(t, padMask, mood, waves, wake)
//     t       — seconds (server-estimated world time; only deltas are used internally)
//     padMask — bit i (1 << i) SET ⇒ pad i available; cleared ⇒ consumed (dimmed).
//               null/undefined lights everything (lobby warmup).
//     mood    — OPTIONAL, null-safe. { excite: 0..1, team: 'blue'|0|'orange'|1|null,
//               wave: 0..1, score: [blue, orange] (or {blue, orange}), clock: secs (−1 = OT) }
//               • excite/team → crowd eruption (team banks jump; null team = everyone)
//               • wave        → traveling stadium-wave pulse around the bowl
//               • score/clock → jumbotrons (canvas redrawn ONLY when displayed values change)
//     waves   — OPTIONAL shared wave field ({ height, gradient }); when present the bowl
//               rides the water (3-probe roll/pitch/heave) and pads/buoys bob + tilt to the
//               real surface. When absent — legacy (t, padMask) call — everything falls
//               back to the v1 sinusoidal idle motion. Fully backward compatible.
//     wake    — OPTIONAL WakeField ({ sample, gradient }); adds boat-wake motion to
//               pads/buoys on top of the ambient swell.
//
//   setTeamColors(blueHex, orangeHex) — also exposed as group.userData.setTeamColors so the
//     colorblind swap can reach goal trim, team flags, pennants, crowd banks and the
//     jumbotron palette without holding the arena handle.
//
// Stadium+crowd draw calls (V3, merged geometry per material): concrete structure,
// seat banks, hull shell, roof (incl. jumbotron housings), steel (rails/posts/columns/
// trusses/ribs/stringers), railing glass, LED ad ribbon, section plates, 2 screens,
// poles, floodlight frames, lamps, glow sprites, flags, pennants, crowd = 17 (≤ ~20 budget).

import {
  AdditiveBlending, BoxGeometry, BufferAttribute, BufferGeometry, CanvasTexture, Color,
  CylinderGeometry, DoubleSide, Group, InstancedBufferAttribute, InstancedMesh,
  LineBasicMaterial, LineSegments, Matrix4, Mesh, MeshBasicMaterial, MeshLambertMaterial,
  MeshPhysicalMaterial, MeshStandardMaterial, OctahedronGeometry, PlaneGeometry, Quaternion,
  RepeatWrapping, ShaderMaterial, SphereGeometry, SRGBColorSpace, TorusGeometry, Vector2, Vector3,
  Vector4
} from 'three';
import { ARENA, CROWD, MOVE, STADIUM, TEAM_COLORS, WATER } from '../../../shared/constants.js';
import { mulberry32 } from '../../../shared/waves.js';

// per-frame temps — update() must not allocate
const _m4 = new Matrix4(); // buoys only — rotation part stays identity, translation written raw
const _trs = new Matrix4(); // build-time instance compose scratch
const _tp = new Vector3();
const _tq = new Quaternion();
const _ts = new Vector3(1, 1, 1);
const _color = new Color();
const _q1 = new Quaternion();
const _q2 = new Quaternion();
const _up = new Vector3(0, 1, 0);
const _yAxis = new Vector3(0, 1, 0);
const _nrm = new Vector3();
const _g2 = [0, 0];
const _g2b = [0, 0];
const _rp = { x: 0, z: 0 };

const DEG = Math.PI / 180;
const TAU = Math.PI * 2;

// ---------------------------------------------------------------------------
// bowl ring path: "elliptical-rect" superellipse around the arena, resampled to
// uniform arc length so tiers/seats/flags space evenly through the corner sections

const RING_SEGS = 160;

function buildRingTable() {
  const M = 1536;
  const e = 2 / 3.4; // superellipse exponent — rounded-rectangle FIFA footprint
  const px = new Float64Array(M);
  const pz = new Float64Array(M);
  for (let i = 0; i < M; i++) {
    const u = (i / M) * TAU;
    const c = Math.cos(u), s = Math.sin(u);
    px[i] = STADIUM.innerRx * Math.sign(c) * Math.pow(Math.abs(c), e);
    pz[i] = STADIUM.innerRz * Math.sign(s) * Math.pow(Math.abs(s), e);
  }
  const cum = new Float64Array(M + 1);
  for (let i = 1; i <= M; i++) {
    const a = i - 1, b = i % M;
    cum[i] = cum[i - 1] + Math.hypot(px[b] - px[a], pz[b] - pz[a]);
  }
  const total = cum[M];
  const x = new Float32Array(RING_SEGS), z = new Float32Array(RING_SEGS);
  const nx = new Float32Array(RING_SEGS), nz = new Float32Array(RING_SEGS);
  let seg = 0;
  for (let k = 0; k < RING_SEGS; k++) {
    const target = (total * k) / RING_SEGS;
    while (seg < M - 1 && cum[seg + 1] < target) seg++;
    const l0 = cum[seg], l1 = cum[seg + 1];
    const w = l1 > l0 ? (target - l0) / (l1 - l0) : 0;
    const a = seg, b = (seg + 1) % M;
    x[k] = px[a] + (px[b] - px[a]) * w;
    z[k] = pz[a] + (pz[b] - pz[a]) * w;
  }
  for (let k = 0; k < RING_SEGS; k++) {
    const p = (k + RING_SEGS - 1) % RING_SEGS, q = (k + 1) % RING_SEGS;
    let ox = z[q] - z[p], oz = -(x[q] - x[p]); // perpendicular of the tangent…
    if (ox * x[k] + oz * z[k] < 0) { ox = -ox; oz = -oz; } // …oriented outward
    const il = 1 / Math.hypot(ox, oz);
    nx[k] = ox * il; nz[k] = oz * il;
  }
  return { x, z, nx, nz, total };
}

const RING = buildRingTable();

// point at perimeter fraction f (0..1), offset outward by `off` meters
function ringPoint(f, off, out) {
  const u = ((f % 1) + 1) % 1 * RING_SEGS;
  const i = Math.floor(u) % RING_SEGS;
  const j = (i + 1) % RING_SEGS;
  const w = u - Math.floor(u);
  out.x = RING.x[i] + (RING.x[j] - RING.x[i]) * w + (RING.nx[i] + (RING.nx[j] - RING.nx[i]) * w) * off;
  out.z = RING.z[i] + (RING.z[j] - RING.z[i]) * w + (RING.nz[i] + (RING.nz[j] - RING.nz[i]) * w) * off;
  return out;
}

// ---------------------------------------------------------------------------
// tiny geometry accumulator: quads with explicit normals (winding auto-fixed to
// match), single-channel vertex shade → one merged BufferGeometry per material

class GeoAcc {
  constructor() {
    this.pos = []; this.nrm = []; this.col = []; this.uvs = []; this.idx = []; this.v = 0;
    // V3 state: tint multiplies shade per channel; tag/mul are recorded per vertex so
    // setTeamColors can recolor team-tinted seat banks; uv rect feeds textured quads.
    this.tr = 1; this.tg = 1; this.tb = 1;
    this.tag = 255; this.mul = 1;
    this.tags = []; this.muls = [];
    this.u0 = 0; this.v0 = 0; this.u1 = 1; this.v1 = 1;
  }

  setTint(r, g, b) { this.tr = r; this.tg = g; this.tb = b; return this; }
  clearTint() { this.tr = this.tg = this.tb = 1; this.tag = 255; this.mul = 1; return this; }
  setUV(u0, v0, u1, v1) { this.u0 = u0; this.v0 = v0; this.u1 = u1; this.v1 = v1; return this; }

  quad(ax, ay, az, bx, by, bz, cx, cy, cz, dx, dy, dz, nX, nY, nZ, shade) {
    const abx = bx - ax, aby = by - ay, abz = bz - az;
    const adx = dx - ax, ady = dy - ay, adz = dz - az;
    const gx = aby * adz - abz * ady, gy = abz * adx - abx * adz, gz = abx * ady - aby * adx;
    let flip = false;
    if (gx * nX + gy * nY + gz * nZ < 0) { // flip winding so front face matches the normal
      flip = true;
      let t;
      t = bx; bx = dx; dx = t; t = by; by = dy; dy = t; t = bz; bz = dz; dz = t;
    }
    this.pos.push(ax, ay, az, bx, by, bz, cx, cy, cz, dx, dy, dz);
    for (let k = 0; k < 4; k++) {
      this.nrm.push(nX, nY, nZ);
      this.col.push(shade * this.tr, shade * this.tg, shade * this.tb);
      this.tags.push(this.tag);
      this.muls.push(shade * this.mul);
    }
    // a keeps (u0,v0), c keeps (u1,v1); b/d swap with the winding fix so u still
    // tracks the ring direction and v the vertical — ribbon text stays readable.
    if (flip) this.uvs.push(this.u0, this.v0, this.u0, this.v1, this.u1, this.v1, this.u1, this.v0);
    else this.uvs.push(this.u0, this.v0, this.u1, this.v0, this.u1, this.v1, this.u0, this.v1);
    const v = this.v;
    this.idx.push(v, v + 1, v + 2, v, v + 2, v + 3);
    this.v += 4;
  }

  box(cx, cy, cz, w, h, d, shade) {
    const x0 = cx - w / 2, x1 = cx + w / 2, y0 = cy - h / 2, y1 = cy + h / 2, z0 = cz - d / 2, z1 = cz + d / 2;
    this.quad(x1, y0, z0, x1, y1, z0, x1, y1, z1, x1, y0, z1, 1, 0, 0, shade);
    this.quad(x0, y0, z0, x0, y1, z0, x0, y1, z1, x0, y0, z1, -1, 0, 0, shade);
    this.quad(x0, y1, z0, x1, y1, z0, x1, y1, z1, x0, y1, z1, 0, 1, 0, shade);
    this.quad(x0, y0, z0, x1, y0, z0, x1, y0, z1, x0, y0, z1, 0, -1, 0, shade);
    this.quad(x0, y0, z1, x1, y0, z1, x1, y1, z1, x0, y1, z1, 0, 0, 1, shade);
    this.quad(x0, y0, z0, x1, y0, z0, x1, y1, z0, x0, y1, z0, 0, 0, -1, shade);
  }

  build() {
    const geo = new BufferGeometry();
    geo.setAttribute('position', new BufferAttribute(new Float32Array(this.pos), 3));
    geo.setAttribute('normal', new BufferAttribute(new Float32Array(this.nrm), 3));
    geo.setAttribute('color', new BufferAttribute(new Float32Array(this.col), 3));
    geo.setAttribute('uv', new BufferAttribute(new Float32Array(this.uvs), 2));
    geo.setIndex(this.v > 65535 ? new BufferAttribute(new Uint32Array(this.idx), 1)
      : new BufferAttribute(new Uint16Array(this.idx), 1));
    return geo;
  }
}

// oriented box: center c, half extents (hw across, hh up-ish, hl along axis w) —
// used for railing posts, roof ribs/trusses, raked handrails, columns
const _bu = new Vector3(), _bv = new Vector3(), _bw = new Vector3();
function obox(acc, cx, cy, cz, hw, hh, hl, wx, wy, wz, shade) {
  _bw.set(wx, wy, wz).normalize();
  if (Math.abs(_bw.y) > 0.98) _bu.set(1, 0, 0);
  else _bu.set(0, 1, 0).cross(_bw).normalize();
  _bv.copy(_bw).cross(_bu).normalize();
  const u = _bu, v = _bv, w = _bw;
  const face = (nx, ny, nz, px, py, pz, a1x, a1y, a1z, a2x, a2y, a2z) => {
    acc.quad(
      px + a1x + a2x, py + a1y + a2y, pz + a1z + a2z,
      px + a1x - a2x, py + a1y - a2y, pz + a1z - a2z,
      px - a1x - a2x, py - a1y - a2y, pz - a1z - a2z,
      px - a1x + a2x, py - a1y + a2y, pz - a1z + a2z,
      nx, ny, nz, shade);
  };
  const uw = { x: u.x * hw, y: u.y * hw, z: u.z * hw };
  const vh = { x: v.x * hh, y: v.y * hh, z: v.z * hh };
  const wl = { x: w.x * hl, y: w.y * hl, z: w.z * hl };
  face(u.x, u.y, u.z, cx + uw.x, cy + uw.y, cz + uw.z, vh.x, vh.y, vh.z, wl.x, wl.y, wl.z);
  face(-u.x, -u.y, -u.z, cx - uw.x, cy - uw.y, cz - uw.z, vh.x, vh.y, vh.z, wl.x, wl.y, wl.z);
  face(v.x, v.y, v.z, cx + vh.x, cy + vh.y, cz + vh.z, uw.x, uw.y, uw.z, wl.x, wl.y, wl.z);
  face(-v.x, -v.y, -v.z, cx - vh.x, cy - vh.y, cz - vh.z, uw.x, uw.y, uw.z, wl.x, wl.y, wl.z);
  face(w.x, w.y, w.z, cx + wl.x, cy + wl.y, cz + wl.z, uw.x, uw.y, uw.z, vh.x, vh.y, vh.z);
  face(-w.x, -w.y, -w.z, cx - wl.x, cy - wl.y, cz - wl.z, uw.x, uw.y, uw.z, vh.x, vh.y, vh.z);
}

// Ring band between edge0 (off0, y0) and edge1 (off1, y1), swept around the bowl.
// Normal rule: in the (radial, vertical) plane the band normal is (−dY, dOff) — order the
// edges so that points the way you want (up for treads, inward for risers/fascias,
// outward for outer shells; see call sites).
function bandSeg(acc, i, off0, y0, off1, y1, shade) {
  const dOff = off1 - off0, dY = y1 - y0;
  const inv = 1 / Math.hypot(dOff, dY);
  const nR = -dY * inv, nY = dOff * inv;
  const j = (i + 1) % RING_SEGS;
  const xi = RING.x[i], zi = RING.z[i], xj = RING.x[j], zj = RING.z[j];
  const nxi = RING.nx[i], nzi = RING.nz[i], nxj = RING.nx[j], nzj = RING.nz[j];
  const mx = (nxi + nxj) * 0.5, mz = (nzi + nzj) * 0.5;
  let wx = nR * mx, wy = nY, wz = nR * mz;
  const il = 1 / Math.hypot(wx, wy, wz);
  wx *= il; wy *= il; wz *= il;
  acc.quad(
    xi + nxi * off0, y0, zi + nzi * off0,
    xj + nxj * off0, y0, zj + nzj * off0,
    xj + nxj * off1, y1, zj + nzj * off1,
    xi + nxi * off1, y1, zi + nzi * off1,
    wx, wy, wz, shade
  );
}

function ringBand(acc, off0, y0, off1, y1, shade) {
  for (let i = 0; i < RING_SEGS; i++) bandSeg(acc, i, off0, y0, off1, y1, shade);
}

// vertical quad at ring vertex i spanning off0..off1 / y0..y1, facing the ring
// tangent (dir = ±1) — vomitory jambs and stair-gap cheeks
function jambSeg(acc, i, off0, off1, y0, y1, dir, shade) {
  const x = RING.x[i], z = RING.z[i], nx = RING.nx[i], nz = RING.nz[i];
  acc.quad(
    x + nx * off0, y0, z + nz * off0,
    x + nx * off1, y0, z + nz * off1,
    x + nx * off1, y1, z + nz * off1,
    x + nx * off0, y1, z + nz * off0,
    -dir * nz, 0, dir * nx, shade
  );
}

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
// glass walls: hexfield (V7, John's pick) — additive fresnel body with a hex-cell
// lattice: luminous seams at grazing angles, slow per-cell twinkle, a shimmer band
// sweeping the perimeter, and impact flares (expanding rings fed by wallImpact).

const WALL_IMPACT_SLOTS = 6;

// plain fresnel glass for the stadium balcony railing — the hex lattice is a
// field-wall identity; up on the rail it would read as noise
function makeRailGlassMaterial() {
  return new ShaderMaterial({
    uniforms: { uColor: { value: new Color(0x8fdcff) } },
    vertexShader: /* glsl */ `
      varying vec3 vNormalW;
      varying vec3 vPosW;
      void main() {
        vNormalW = normalize(mat3(modelMatrix) * normal);
        vec4 wp = modelMatrix * vec4(position, 1.0);
        vPosW = wp.xyz;
        gl_Position = projectionMatrix * viewMatrix * wp;
      }`,
    fragmentShader: /* glsl */ `
      uniform vec3 uColor;
      varying vec3 vNormalW;
      varying vec3 vPosW;
      void main() {
        vec3 V = normalize(cameraPosition - vPosW);
        vec3 N = normalize(vNormalW);
        float fres = pow(1.0 - abs(dot(N, V)), 4.0);
        gl_FragColor = vec4(uColor * (fres * 0.45 + 0.005), 1.0);
      }`,
    transparent: true,
    blending: AdditiveBlending,
    depthWrite: false,
    side: DoubleSide
  });
}

function makeHexfieldMaterial(sharedU) {
  const impacts = [];
  for (let i = 0; i < WALL_IMPACT_SLOTS; i++) impacts.push(new Vector4(0, 0, 0, -100));
  return new ShaderMaterial({
    uniforms: {
      uColor: { value: new Color(0x8fdcff) },
      uTime: sharedU.uTime,
      uImpacts: { value: impacts }
    },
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
      uniform float uTime;
      uniform vec4 uImpacts[${WALL_IMPACT_SLOTS}];
      varying vec3 vNormalW;
      varying vec3 vPosW;
      varying vec2 vUv;

      float hexDist(vec2 p) {
        p = abs(p);
        return max(dot(p, vec2(0.8660254, 0.5)), p.x);
      }
      void main() {
        vec3 V = normalize(cameraPosition - vPosW);
        vec3 N = normalize(vNormalW);
        float fres = pow(1.0 - abs(dot(N, V)), 4.0);

        // hex lattice in wall space: x+z walks every wall (axis panels and the
        // corner shells), y is height; 2.6 m cells, rows offset for honeycomb
        vec2 huv = vec2(vPosW.x + vPosW.z, vPosW.y * 1.1547) / 2.6;
        vec2 rr = vec2(1.0, 1.7320508);
        vec2 ha = mod(huv, rr) - rr * 0.5;
        vec2 hb = mod(huv - rr * 0.5, rr) - rr * 0.5;
        vec2 gv = dot(ha, ha) < dot(hb, hb) ? ha : hb;
        float edgeD = 0.5 - hexDist(gv);               // 0 at seams
        vec2 cellId = huv - gv;
        float hash = fract(sin(dot(cellId, vec2(127.1, 311.7))) * 43758.5453);

        float seam = smoothstep(0.075, 0.0, edgeD);
        float tw = 0.78 + 0.22 * sin(uTime * 0.8 + hash * 6.2832);          // cell twinkle
        float band = pow(0.5 + 0.5 * sin((vPosW.x + vPosW.z) * 0.045 - uTime * 0.5 + hash * 0.6), 18.0);

        // impact flares — expanding ring lights the lattice around the hit
        float imp = 0.0;
        for (int i = 0; i < ${WALL_IMPACT_SLOTS}; i++) {
          float age = uTime - uImpacts[i].w;
          float live = step(0.0, age) * step(age, 1.1);
          float d = distance(vPosW, uImpacts[i].xyz);
          float ring = smoothstep(2.6, 0.0, abs(d - age * 15.0));
          imp += ring * live * (1.0 - age * 0.9);
        }

        float edgeTop = smoothstep(0.86, 1.0, vUv.y) * 0.08;  // faint lit top edge
        float seamGlow = seam * (0.07 + fres * 0.68) * tw;
        float sheen = band * (0.05 + fres * 0.22);
        vec3 col = uColor * (fres * 0.34 + seamGlow + sheen + edgeTop + 0.004)
                 + uColor * imp * (seam * 1.7 + 0.10);
        gl_FragColor = vec4(col, 1.0);
      }`,
    transparent: true,
    blending: AdditiveBlending,
    depthWrite: false,
    side: DoubleSide
  });
}

function buildGlassWalls(group, sharedU) {
  const glass = makeHexfieldMaterial(sharedU);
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
  // slim mullions so the glass reads as panels — one InstancedMesh (V5 §1
  // stray merge: was 30 separate meshes sharing one geo+mat = 30 draw calls)
  const mullionMat = new MeshStandardMaterial({ color: 0x4a545e, metalness: 0.7, roughness: 0.4 });
  const mullionGeo = new BoxGeometry(0.14, ch, 0.14);
  const spots = [];
  for (let z = -(hl - r); z <= hl - r + 0.01; z += 13) {
    spots.push([hw, z], [-hw, z]);
  }
  for (const x of [gw / 2, 20.5, hw - r]) {
    for (const xs of [1, -1]) {
      spots.push([xs * x, hl], [xs * x, -hl]);
    }
  }
  const mullions = new InstancedMesh(mullionGeo, mullionMat, spots.length);
  mullions.frustumCulled = false; // instances ring the whole arena
  for (let i = 0; i < spots.length; i++) {
    _trs.compose(_tp.set(spots[i][0], ch / 2, spots[i][1]), _tq.identity(), _ts.set(1, 1, 1));
    mullions.setMatrixAt(i, _trs);
  }
  group.add(mullions);

  // round-robin impact writer for the shimmer flares
  let slot = 0;
  return {
    impact(x, y, z) {
      const v = glass.uniforms.uImpacts.value[slot];
      v.set(x, y, z, sharedU.uTime.value);
      slot = (slot + 1) % WALL_IMPACT_SLOTS;
    }
  };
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

function buildGoal(group, zSign, teamColorHex, trimRegistry, teamKey) {
  const gw = ARENA.goal.width, gh = ARENA.goal.height, gd = ARENA.goal.depth;
  const hl = ARENA.halfLength;
  // V7 REGATTA (John's pick from the 8-design goal lab): round nautical posts
  // and crossbar in gloss white, team keel-light trim just inside the mouth,
  // and a floating boom the net tail rides on. Colorblind trim swap still
  // works because it retargets the trim MATERIAL.
  const frameMat = new MeshPhysicalMaterial({ color: 0xeef0f2, clearcoat: 0.8, clearcoatRoughness: 0.2, roughness: 0.45, metalness: 0.1 });
  const trimMat = new MeshStandardMaterial({ color: teamColorHex, emissive: teamColorHex, emissiveIntensity: 2.2, roughness: 0.4, vertexColors: true });
  trimRegistry[teamKey] = trimMat; // colorblind swap hook

  const g = new Group();
  // round posts (submerged base → just past the crossbar top), bar ends poke
  // beyond the posts like boom fittings
  const postH = gh + 1.75;
  for (const s of [1, -1]) {
    const post = new Mesh(new CylinderGeometry(0.62, 0.62, postH, 20), frameMat);
    post.position.set(s * (gw / 2 + 0.62), postH / 2 - 0.6, zSign * (hl + 0.35));
    g.add(post);
  }
  const bar = new Mesh(new CylinderGeometry(0.55, 0.55, gw + 2.5, 20), frameMat);
  bar.rotation.z = Math.PI / 2;
  bar.position.set(0, gh + 0.55, zSign * (hl + 0.35));
  g.add(bar);
  const boom = new Mesh(new CylinderGeometry(0.5, 0.5, gw + 1.2, 16), frameMat);
  boom.rotation.z = Math.PI / 2;
  boom.position.set(0, 0.1, zSign * (hl + gd - 0.35));
  g.add(boom);
  // glowing team keel-light trim just inside the mouth
  const trim = new GeoAcc();
  for (const s of [1, -1]) trim.box(s * (gw / 2 + 0.02), gh / 2, zSign * (hl + 0.05), 0.12, gh, 0.12, 1);
  trim.box(0, gh - 0.06, zSign * (hl + 0.05), gw + 0.2, 0.12, 0.12, 1);
  g.add(new Mesh(trim.build(), trimMat));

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
// boost pads: floating emissive rings at MOVE.pads — bob on waves+wake, tilt to
// the surface normal, spin, respawn glow pulse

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
    pads.push({
      group: pad, mat, x, z,
      glow: big ? 2.4 : 1.8, spin: big ? 0.7 : 1.1, phase: i * 1.9, baseY: 0.55, pulse: 0
    });
  }
  return pads;
}

// ---------------------------------------------------------------------------
// jumbotrons: one shared CanvasTexture (score + clock), redrawn ONLY when the
// displayed values (or the team palette) change

function makeJumbotron(palette) {
  const hasDom = typeof document !== 'undefined';
  const mat = new MeshBasicMaterial({ color: 0xffffff, toneMapped: false });
  let ctx = null;
  let tex = null;
  if (hasDom) {
    const canvas = document.createElement('canvas');
    canvas.width = 512;
    canvas.height = 192;
    ctx = canvas.getContext('2d');
    tex = new CanvasTexture(canvas);
    tex.colorSpace = SRGBColorSpace;
    mat.map = tex;
  } else {
    mat.color.setHex(0x0a1016); // headless smoke-import fallback — never rendered
  }

  const css = (hex) => '#' + (hex >>> 0).toString(16).padStart(6, '0');
  let lastB = -1, lastO = -1, lastCs = -2, lastOt = false, hasScore = false;

  function paint(branded) {
    if (!ctx) return;
    const w = 512, h = 192;
    ctx.fillStyle = '#04070c';
    ctx.fillRect(0, 0, w, h);
    ctx.fillStyle = css(palette.blue);
    ctx.fillRect(0, 0, 12, h);
    ctx.fillStyle = css(palette.orange);
    ctx.fillRect(w - 12, 0, 12, h);
    ctx.strokeStyle = '#16222f';
    ctx.lineWidth = 4;
    ctx.strokeRect(2, 2, w - 4, h - 4);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'alphabetic';
    if (branded) {
      ctx.fillStyle = '#7fc8f0';
      ctx.font = 'bold 58px "Arial Black", Arial, sans-serif';
      ctx.fillText('ROCKET', w / 2, 84);
      ctx.fillText('WAKE', w / 2, 150);
      return;
    }
    ctx.font = 'bold 24px Arial, sans-serif';
    ctx.fillStyle = css(palette.blue);
    ctx.fillText('BLUE', 100, 46);
    ctx.fillStyle = css(palette.orange);
    ctx.fillText('ORANGE', 412, 46);
    ctx.fillStyle = '#ffffff';
    ctx.font = 'bold 96px "Arial Black", Arial, sans-serif';
    ctx.fillText(String(lastB), 100, 150);
    ctx.fillText(String(lastO), 412, 150);
    ctx.fillStyle = '#ffd75a';
    ctx.font = 'bold 52px "Arial Black", Arial, sans-serif';
    if (lastOt) {
      ctx.fillText('OT', w / 2, 128);
    } else {
      const m = Math.floor(lastCs / 60), s = lastCs % 60;
      ctx.fillText(m + ':' + (s < 10 ? '0' : '') + s, w / 2, 128);
    }
    ctx.fillStyle = '#3d5a75';
    ctx.font = 'bold 15px Arial, sans-serif';
    ctx.fillText('R O C K E T   W A K E', w / 2, 180);
  }

  paint(true); // idle branding until the first score/clock arrives
  if (tex) tex.needsUpdate = true;

  return {
    mat,
    // numeric compare first — zero allocations unless the displayed value changed
    set(score, clock) {
      let b = hasScore ? lastB : 0, o = hasScore ? lastO : 0;
      if (score != null) {
        const sb = score[0] != null ? score[0] : score.blue;
        const so = score[1] != null ? score[1] : score.orange;
        if (sb != null) b = sb | 0;
        if (so != null) o = so | 0;
      }
      let cs = lastCs, ot = lastOt;
      if (clock != null && Number.isFinite(clock)) {
        ot = clock < 0;
        cs = ot ? -1 : Math.max(0, Math.ceil(clock));
      } else if (!hasScore) {
        cs = 0; ot = false;
      }
      if (hasScore && b === lastB && o === lastO && cs === lastCs && ot === lastOt) return;
      hasScore = true;
      lastB = b; lastO = o; lastCs = cs; lastOt = ot;
      paint(false);
      if (tex) tex.needsUpdate = true;
    },
    refresh() { // palette swap — repaint whatever is currently displayed
      paint(!hasScore);
      if (tex) tex.needsUpdate = true;
    }
  };
}

// ---------------------------------------------------------------------------
// the floating FIFA bowl: merged tiers + hull + roof, instanced crowd/masts/flags

const NEUTRAL_EGGS = [0xdcd6ca, 0x9aa2ab, 0xead9b0, 0x7d8790, 0xcbb9a2, 0x556066];

// V3 stadium sections: 20 seat blocks (7 ring segments each) split by aisle stairs
// on every 8th segment. Raked rows inside each tier.
const AISLE = 8;
const SEAT_ROWS = 3;
const ROW_DEPTH = 1.2;             // m per seat row (walkway = tierDepth − 3·rowDepth)
const ROW_RISE = 0.85;             // rake per row; fascia = tierRise − 2·rowRise = 1.5
const SEAT_GREY_MIX = new Color(0x676d75); // team seat tint = lerp(teamColor, this, 0.38)

// procedural LED ad ribbon — brand marks scroll around the tier-1/2 balustrade
const RIBBON_BRANDS = [
  ['ROCKET WAKE', '#5ac8ff', '#0a2a44'],
  ['WAVE BLASTER', '#ffb04a', '#331c08'],
  ['SEA BREEZE', '#7dffc9', '#07301f'],
  ['ARC MARINE', '#e8f2ff', '#1a2430']
];

function makeRibbonScreen() {
  const mat = new MeshBasicMaterial({ color: 0x0a1420, toneMapped: false });
  if (typeof document === 'undefined') return { mat, tex: null }; // headless smoke import
  const canvas = document.createElement('canvas');
  canvas.width = 4096;
  canvas.height = 128;
  const ctx = canvas.getContext('2d');
  const cell = 1024;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  for (let b = 0; b < RIBBON_BRANDS.length; b++) {
    const [name, fg, bg] = RIBBON_BRANDS[b];
    const x0 = b * cell;
    const grad = ctx.createLinearGradient(0, 0, 0, 128);
    grad.addColorStop(0, '#060d16');
    grad.addColorStop(0.5, bg);
    grad.addColorStop(1, '#04080e');
    ctx.fillStyle = grad;
    ctx.fillRect(x0, 0, cell, 128);
    ctx.fillStyle = fg;
    ctx.font = 'bold 64px "Arial Black", Arial, sans-serif';
    ctx.fillText(name, x0 + cell / 2, 58);
    ctx.globalAlpha = 0.55;
    ctx.fillRect(x0 + cell / 2 - 190, 100, 380, 5);   // accent underline
    ctx.globalAlpha = 0.8;
    ctx.save();
    ctx.translate(x0 + 26, 64);
    ctx.rotate(Math.PI / 4);
    ctx.fillRect(-9, -9, 18, 18);                     // separator diamond
    ctx.restore();
    ctx.globalAlpha = 1;
  }
  ctx.fillStyle = 'rgba(0,0,0,0.28)';                 // LED scanlines
  for (let y = 0; y < 128; y += 4) ctx.fillRect(0, y, 4096, 1);
  const tex = new CanvasTexture(canvas);
  tex.colorSpace = SRGBColorSpace;
  tex.wrapS = RepeatWrapping;
  mat.map = tex;
  mat.color.setHex(0xffffff);
  return { mat, tex };
}

// section number plates: one shared atlas, 2 rows (tier-2 = 1xx, tier-3 = 2xx) × 20 cells
function makePlateAtlas() {
  const mat = new MeshBasicMaterial({ color: 0x22282f, toneMapped: false });
  if (typeof document === 'undefined') return { mat };
  const canvas = document.createElement('canvas');
  canvas.width = 2048;
  canvas.height = 128;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#1b2129';
  ctx.fillRect(0, 0, 2048, 128);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  const cw = 2048 / 20;
  for (let row = 0; row < 2; row++) {
    for (let b = 0; b < 20; b++) {
      const x = b * cw, y = row * 64;
      ctx.strokeStyle = '#39424d';
      ctx.lineWidth = 3;
      ctx.strokeRect(x + 4, y + 4, cw - 8, 56);
      ctx.fillStyle = '#dfe6ee';
      ctx.font = 'bold 38px Arial, sans-serif';
      ctx.fillText(String((row === 0 ? 101 : 201) + b), x + cw / 2, y + 33);
    }
  }
  const tex = new CanvasTexture(canvas);
  tex.colorSpace = SRGBColorSpace;
  mat.map = tex;
  mat.color.setHex(0xffffff);
  return { mat };
}

// soft radial glow sprite for the floodlight clusters (additive, canvas gradient)
function makeGlowMaterial() {
  const mat = new MeshBasicMaterial({
    color: 0xfff2cf, transparent: true, opacity: 0.5,
    blending: AdditiveBlending, depthWrite: false, side: DoubleSide, toneMapped: false
  });
  if (typeof document === 'undefined') { mat.opacity = 0.15; return mat; }
  const canvas = document.createElement('canvas');
  canvas.width = 128;
  canvas.height = 128;
  const ctx = canvas.getContext('2d');
  const g = ctx.createRadialGradient(64, 64, 2, 64, 64, 64);
  g.addColorStop(0, 'rgba(255,246,220,0.9)');
  g.addColorStop(0.3, 'rgba(255,240,198,0.28)');
  g.addColorStop(1, 'rgba(255,240,198,0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 128, 128);
  const tex = new CanvasTexture(canvas);
  tex.colorSpace = SRGBColorSpace;
  mat.map = tex;
  return mat;
}

function buildBowl(quality, palette, sharedU, crowdU, registries) {
  const bowl = new Group();
  bowl.name = 'stadiumBowl';

  const d = STADIUM.tierDepth;
  const rise = STADIUM.tierRise;
  const baseY = STADIUM.baseHeight;
  const standsOut = STADIUM.tiers * d;              // 18
  // Roof rides the TOP tier (V9.5 nosebleeds raised the bowl): same 3.6 m
  // clearance over the last row the 4-tier stadium had.
  const S = RING_SEGS;
  const walk = d - SEAT_ROWS * ROW_DEPTH;           // 0.9 m walkway at each tier front
  const topRowY = baseY + (STADIUM.tiers - 1) * rise + (SEAT_ROWS - 1) * ROW_RISE;
  const roofBotY = topRowY + 3.6, roofTopY = roofBotY + 0.9, roofIn = 10, roofOut = 19.5;
  const rng = mulberry32(0x5EA7 ^ 0xC0FFEE);        // one deterministic stream for the build

  // --- section blocks: two-tone team banks behind the goals, greys + the odd
  // muted-teal accent on the sides; per-block tone jitter kills the plastic look
  const blocks = S / AISLE;                         // 20
  const blockKind = new Uint8Array(blocks);         // 0 blue, 1 orange, 2 grey, 3 accent
  const blockTone = new Float32Array(blocks);
  for (let b = 0; b < blocks; b++) {
    ringPoint((b * AISLE + 4.5) / S, d * 2, _rp);
    const zLim = STADIUM.innerRz + d * 2;
    const bank = _rp.z < -0.62 * zLim ? 0 : _rp.z > 0.62 * zLim ? 1 : 2;
    blockKind[b] = bank === 2 && b % 5 === 2 ? 3 : bank;
    blockTone[b] = (b % 2 ? 0.72 : 1.0) * (0.95 + rng() * 0.1); // deep / medium alternation
  }
  const applySeatTint = (acc, b, elemShade, segNoise) => {
    const kind = blockKind[b];
    const m = blockTone[b] * elemShade * segNoise;
    if (kind < 2) {
      acc.tag = kind; // recolorable by setTeamColors
      _color.setHex(kind === 0 ? palette.blue : palette.orange).lerp(SEAT_GREY_MIX, 0.38);
    } else {
      acc.tag = 255;
      _color.setHex(kind === 3 ? 0x4f7280 : 0x7a808a);
    }
    acc.mul = m;
    acc.setTint(_color.r * m, _color.g * m, _color.b * m);
  };

  const concrete = new GeoAcc(); // structural: facade, walkways, stairs, fascias, back wall
  const seats = new GeoAcc();    // tinted seat rows per block
  const steel = new GeoAcc();    // railings, posts, stringers, columns, trusses, ribs
  const glassAcc = new GeoAcc(); // thin railing glass (fresnel)

  // --- water facade: wall + recessed dark reveal + protruding crown (real depth) ---
  ringBand(concrete, 0, 1.0, 0, baseY - 0.45, 0.88);                 // main wall (inward)
  ringBand(concrete, 0, baseY - 0.45, 0.28, baseY - 0.45, 0.5);      // reveal sill (up)
  ringBand(concrete, 0.28, baseY - 0.45, 0.28, baseY - 0.18, 0.13);  // recessed shadow band
  ringBand(concrete, 0.28, baseY - 0.18, -0.18, baseY - 0.18, 0.22); // crown soffit (down)
  ringBand(concrete, -0.18, baseY - 0.18, -0.18, baseY, 0.95);       // crown lip face
  ringBand(concrete, -0.18, baseY, 0, baseY, 0.95);                  // crown top (up)

  // --- tiers: front walkway + 3 raked seat rows per block + aisle stairs ---
  for (let k = 0; k < STADIUM.tiers; k++) {
    const yT = baseY + k * rise, offT = k * d;
    ringBand(concrete, offT, yT, offT + walk, yT, 0.9);              // walkway (up)
    for (let j = 0; j < SEAT_ROWS; j++) {
      const yR = yT + j * ROW_RISE;
      const offR = offT + walk + j * ROW_DEPTH;
      for (let i = 0; i < S; i++) {
        if (i % AISLE === 0) continue;                               // aisle gap
        const b = (i / AISLE) | 0;
        const segNoise = 0.95 + rng() * 0.1;                         // per-seat-run color noise
        applySeatTint(seats, b, 0.97, segNoise);
        bandSeg(seats, i, offR, yR, offR + ROW_DEPTH, yR, 1);        // seat tread (up)
        if (j > 0) {
          applySeatTint(seats, b, 0.62, segNoise);
          bandSeg(seats, i, offR, yR - ROW_RISE, offR, yR, 1);       // row riser (inward, darker)
        }
      }
    }
    seats.clearTint();

    // aisle stairs (through the fascia to the next tier; top tier stops at its back row)
    const stepD = (d - walk) / 8;
    const nSteps = k < STADIUM.tiers - 1 ? 8 : 4;
    const stepR = k < STADIUM.tiers - 1 ? rise / 8 : ((SEAT_ROWS - 1) * ROW_RISE) / 4;
    const runD = nSteps * stepD, runR = nSteps * stepR;
    for (let i = 0; i < S; i += AISLE) {
      for (let s = 0; s < nSteps; s++) {
        const o0 = offT + walk + s * stepD, y0 = yT + s * stepR;
        bandSeg(concrete, i, o0, y0, o0, y0 + stepR, 0.68);               // step riser (inward)
        bandSeg(concrete, i, o0, y0 + stepR, o0 + stepD, y0 + stepR, 0.93); // step tread (up)
      }
      if (nSteps < 8) { // top-tier landing back to the wall
        bandSeg(concrete, i, offT + walk + runD, yT + runR, standsOut, yT + runR, 0.85);
      }
      // steel stair stringers at both aisle edges + raked center handrail
      for (const e of [i, (i + 1) % S]) {
        const px = RING.x[e] + RING.nx[e] * (offT + walk + runD / 2);
        const pz = RING.z[e] + RING.nz[e] * (offT + walk + runD / 2);
        const len = Math.hypot(runD, runR);
        obox(steel, px, yT + runR / 2 + 0.12, pz, 0.045, 0.2, len / 2,
          RING.nx[e] * runD, runR, RING.nz[e] * runD, 0.45);
      }
      ringPoint((i + 0.5) / S, offT + walk + runD / 2, _rp);
      obox(steel, _rp.x, yT + runR / 2 + 0.62, _rp.z, 0.03, 0.03, Math.hypot(runD, runR) / 2,
        RING.nx[i] * runD, runR, RING.nz[i] * runD, 0.75);
    }
  }

  // --- tier fascias: recessed shadow base, vomitory tunnels, overhang lip + dark soffit ---
  for (let kB = 1; kB <= STADIUM.tiers - 1; kB++) {
    const F = kB * d;
    const yB = baseY + (kB - 1) * rise + (SEAT_ROWS - 1) * ROW_RISE;
    const yTp = baseY + kB * rise;
    for (let i = 0; i < S; i++) {
      if (i % AISLE !== 0) {
        const vom = kB > 1 && i % AISLE === 4 && (((i / AISLE) | 0) % 2 === kB % 2);
        if (vom) {
          // vomitory: dark recessed tunnel with real jambs + floor
          bandSeg(concrete, i, F + 1.4, yB, F + 1.4, yTp - 0.35, 0.05);       // back panel
          bandSeg(concrete, i, F, yB, F + 1.4, yB, 0.18);                     // floor (up)
          jambSeg(concrete, i, F, F + 1.4, yB, yTp - 0.35, 1, 0.12);
          jambSeg(concrete, (i + 1) % S, F, F + 1.4, yB, yTp - 0.35, -1, 0.12);
        } else {
          bandSeg(concrete, i, F, yB, F + 0.3, yB, 0.35);                     // recess sill (up)
          bandSeg(concrete, i, F + 0.3, yB, F + 0.3, yB + 0.28, 0.12);        // shadow band (recessed)
          bandSeg(concrete, i, F + 0.3, yB + 0.28, F, yB + 0.28, 0.3);        // recess head (down)
          bandSeg(concrete, i, F, yB + 0.28, F, yTp - 0.35, kB === 1 ? 0.3 : 0.78); // fascia face
        }
      }
      // overhang lip + soffit run the full ring except across the stair gaps
      if (i % AISLE !== 0) {
        bandSeg(concrete, i, F - 0.3, yTp - 0.35, F - 0.3, yTp, 0.95);        // lip face
        bandSeg(concrete, i, F, yTp - 0.35, F - 0.3, yTp - 0.35, 0.16);       // soffit (down)
        bandSeg(concrete, i, F - 0.3, yTp, F, yTp, 0.9);                      // lip top (up)
      }
    }
  }

  // --- back wall with two recessed reveal strips (cheap self-shadow depth) ---
  // Heights ride topRowY (V9.5 nosebleeds): same 1.2/1.45/2.5/2.75 m offsets
  // the 4-tier bowl used above its last row.
  const rv1 = topRowY + 1.2, rv2 = rv1 + 0.25, rv3 = topRowY + 2.5, rv4 = rv3 + 0.25;
  ringBand(concrete, standsOut, topRowY, standsOut, rv1, 0.8);
  ringBand(concrete, standsOut, rv1, standsOut + 0.25, rv1, 0.4);
  ringBand(concrete, standsOut + 0.25, rv1, standsOut + 0.25, rv2, 0.12);
  ringBand(concrete, standsOut + 0.25, rv2, standsOut, rv2, 0.3);
  ringBand(concrete, standsOut, rv2, standsOut, rv3, 0.8);
  ringBand(concrete, standsOut, rv3, standsOut + 0.25, rv3, 0.4);
  ringBand(concrete, standsOut + 0.25, rv3, standsOut + 0.25, rv4, 0.12);
  ringBand(concrete, standsOut + 0.25, rv4, standsOut, rv4, 0.3);
  ringBand(concrete, standsOut, roofBotY - 0.85, standsOut, roofBotY, 0.8);

  // --- perimeter railings with thin glass (facade crown + tier-3/4 balconies) ---
  const railRing = (off, y0, skipAisles) => {
    for (let i = 0; i < S; i++) {
      if (skipAisles && i % AISLE === 0) continue;
      bandSeg(glassAcc, i, off, y0 + 0.05, off, y0 + 0.75, 1);
      bandSeg(steel, i, off - 0.05, y0 + 0.78, off + 0.05, y0 + 0.78, 0.85); // cap rail (up)
      if (i % 2 === 0) {
        const x = RING.x[i] + RING.nx[i] * off, z = RING.z[i] + RING.nz[i] * off;
        obox(steel, x, y0 + 0.4, z, 0.035, 0.4, 0.035, 0, 1, 0, 0.7);
      }
    }
  };
  railRing(-0.12, baseY, false);
  railRing(2 * d - 0.3, baseY + 2 * rise, true);
  railRing(3 * d - 0.3, baseY + 3 * rise, true);

  const concreteMesh = new Mesh(concrete.build(), new MeshStandardMaterial({
    color: 0xb4bac2, roughness: 0.97, metalness: 0.0, vertexColors: true, side: DoubleSide
  }));
  const seatGeo = seats.build();
  const seatMesh = new Mesh(seatGeo, new MeshStandardMaterial({
    color: 0xffffff, roughness: 0.8, metalness: 0.02, vertexColors: true, side: DoubleSide
  }));
  bowl.add(concreteMesh, seatMesh);
  registries.seats = { geo: seatGeo, tag: Uint8Array.from(seats.tags), mul: Float32Array.from(seats.muls) };

  // --- floating hull ring + outer shell (dark) ---
  const hull = new GeoAcc();
  ringBand(hull, -3, -1.6, -3, 1.0, 0.9);           // inner wall (inward, moat side)
  ringBand(hull, -3, 1.0, 0, 1.0, 1.0);             // walkway deck (up)
  ringBand(hull, standsOut + 2, 1.0, standsOut + 2, -1.6, 0.85); // outer wall (outward)
  ringBand(hull, standsOut + 0.6, roofBotY, standsOut + 2, 1.0, 0.7); // sloped outer shell (outward)
  const hullMesh = new Mesh(hull.build(), new MeshStandardMaterial({
    color: 0x2b3138, roughness: 0.55, metalness: 0.55, vertexColors: true, side: DoubleSide
  }));
  bowl.add(hullMesh);

  // --- roof ring (+ jumbotron housings merged in), underside dark = shadowed soffit ---
  const roof = new GeoAcc();
  ringBand(roof, roofOut, roofBotY, roofIn, roofBotY, 0.5);   // underside (down, in shadow)
  ringBand(roof, roofIn, roofTopY, roofOut, roofTopY, 1.0);   // top (up)
  ringBand(roof, roofIn, roofBotY - 0.5, roofIn, roofTopY, 0.92); // inner fascia / lip (inward)
  ringBand(roof, roofOut, roofTopY, roofOut, roofBotY, 0.85); // outer edge band (outward)
  const jumboZ = STADIUM.innerRz + 13;
  for (const zs of [1, -1]) roof.box(0, 21.9, zs * jumboZ, 17.5, 7.5, 1.5, 0.16);
  const roofMesh = new Mesh(roof.build(), new MeshStandardMaterial({
    color: 0xdfe3e8, roughness: 0.6, metalness: 0.3, vertexColors: true, side: DoubleSide
  }));
  bowl.add(roofMesh);

  // --- structure: roof columns at every aisle, raking trusses, radial roof ribs,
  // corbel brackets under each tier lip — all merged into the one steel mesh ---
  for (let i = 0; i < S; i += AISLE) {
    const f = i / S;
    ringPoint(f, standsOut - 0.4, _rp);
    obox(steel, _rp.x, (topRowY + roofBotY) / 2, _rp.z, 0.3, 0.3, (roofBotY - topRowY) / 2,
      0, 1, 0, 0.55); // column
    ringPoint(f, standsOut - 0.6, _rp);
    const x0 = _rp.x, z0 = _rp.z, sy0 = topRowY + 0.7;
    ringPoint(f, roofIn + 0.5, _rp);
    const x1 = _rp.x, z1 = _rp.z, sy1 = roofBotY - 0.1;
    const slen = Math.hypot(x1 - x0, sy1 - sy0, z1 - z0);
    obox(steel, (x0 + x1) / 2, (sy0 + sy1) / 2, (z0 + z1) / 2, 0.12, 0.12, slen / 2,
      x1 - x0, sy1 - sy0, z1 - z0, 0.6); // raking truss under the roof overhang
  }
  for (let i = 2; i < S; i += 4) {
    ringPoint(i / S, (roofIn + roofOut) / 2, _rp);
    obox(steel, _rp.x, roofBotY - 0.16, _rp.z, 0.09, 0.16, (roofOut - roofIn) / 2,
      RING.nx[i], 0, RING.nz[i], 0.65); // roof rib
  }
  for (let kB = 1; kB <= STADIUM.tiers - 1; kB++) {
    const yTp = baseY + kB * rise;
    for (let i = 2; i < S; i += 4) {
      ringPoint(i / S, kB * d - 0.15, _rp);
      obox(steel, _rp.x, yTp - 0.52, _rp.z, 0.06, 0.16, 0.2, RING.nx[i], 0, RING.nz[i], 0.5);
    }
  }

  // --- LED ad ribbon: continuous balustrade board around the tier-1/2 boundary ---
  const ribbonOff = d - 0.28;
  const ribY0 = baseY + rise - 0.15, ribY1 = baseY + rise + 0.55;
  const ribbonAcc = new GeoAcc();
  const REP = Math.max(1, Math.round(RING.total / ((4096 / 128) * (ribY1 - ribY0))));
  for (let i = 0; i < S; i++) {
    ribbonAcc.setUV((i / S) * REP, 0, ((i + 1) / S) * REP, 1);
    bandSeg(ribbonAcc, i, ribbonOff, ribY0, ribbonOff, ribY1, 1);
    bandSeg(steel, i, ribbonOff - 0.05, ribY1 + 0.03, ribbonOff + 0.08, ribY1 + 0.03, 0.8);
    bandSeg(steel, i, ribbonOff, ribY0 - 0.12, ribbonOff, ribY0, 0.4);
  }
  const ribbon = makeRibbonScreen();
  const ribbonMesh = new Mesh(ribbonAcc.build(), ribbon.mat);
  bowl.add(ribbonMesh);
  registries.ribbonTex = ribbon.tex;

  // --- section number plates on the tier-3/4 fascias ---
  const plateAcc = new GeoAcc();
  for (let kB = 2; kB <= 3; kB++) {
    const F = kB * d - 0.08;
    const yB = baseY + (kB - 1) * rise + (SEAT_ROWS - 1) * ROW_RISE;
    const yC = (yB + 0.28 + baseY + kB * rise - 0.35) / 2;
    for (let b = 0; b < blocks; b++) {
      const i = b * AISLE + 2;
      ringPoint((i + 0.5) / S, F, _rp);
      const tx = -RING.nz[i], tz = RING.nx[i]; // viewer-right tangent
      plateAcc.setUV(b / blocks, kB === 2 ? 0.5 : 0, (b + 1) / blocks, kB === 2 ? 1 : 0.5);
      plateAcc.quad(
        _rp.x - tx * 0.44, yC - 0.275, _rp.z - tz * 0.44,
        _rp.x + tx * 0.44, yC - 0.275, _rp.z + tz * 0.44,
        _rp.x + tx * 0.44, yC + 0.275, _rp.z + tz * 0.44,
        _rp.x - tx * 0.44, yC + 0.275, _rp.z - tz * 0.44,
        -RING.nx[i], 0, -RING.nz[i], 1);
    }
  }
  const plateMesh = new Mesh(plateAcc.build(), makePlateAtlas().mat);
  bowl.add(plateMesh);

  const steelMesh = new Mesh(steel.build(), new MeshStandardMaterial({
    color: 0x353b44, roughness: 0.5, metalness: 0.65, vertexColors: true
  }));
  const railGlassMesh = new Mesh(glassAcc.build(), makeRailGlassMaterial());
  bowl.add(steelMesh, railGlassMesh);

  // --- jumbotron screens (one shared canvas texture, two meshes) ---
  const jumbo = makeJumbotron(palette);
  const screenGeo = new PlaneGeometry(16, 6);
  for (const zs of [1, -1]) {
    const screen = new Mesh(screenGeo, jumbo.mat);
    screen.position.set(0, 21.9, zs * (jumboZ - 0.85));
    screen.rotation.y = zs > 0 ? Math.PI : 0;
    bowl.add(screen);
  }

  // --- light masts: instanced poles (masts + flagpoles share the mesh) -------
  const mastFracs = [];
  for (let k = 0; k < 8; k++) mastFracs.push(1 / 16 + k / 8);
  const flagFracs = [];
  for (let k = 0; k < 16; k++) flagFracs.push(k / 16 + 1 / 32);

  const poleGeo = new CylinderGeometry(1, 1, 1, 8);
  poleGeo.translate(0, 0.5, 0); // base at y=0 so per-instance y-scale = height
  const poleMat = new MeshStandardMaterial({ color: 0x2c3138, roughness: 0.55, metalness: 0.6 });
  const poles = new InstancedMesh(poleGeo, poleMat, mastFracs.length + flagFracs.length);
  poles.frustumCulled = false;

  // floodlight clusters: truss frame + 2×4 lamp grid + soft glow sprite per mast
  const headAcc = new GeoAcc();
  headAcc.box(0, 0.55, 0, 3.9, 0.3, 0.55, 0.9);
  headAcc.box(0, -0.75, 0, 3.9, 0.3, 0.55, 0.9);
  headAcc.box(-1.8, -0.1, 0, 0.3, 1.6, 0.55, 0.9);
  headAcc.box(1.8, -0.1, 0, 0.3, 1.6, 0.55, 0.9);
  headAcc.box(0, -0.1, -0.12, 0.22, 1.6, 0.3, 0.65);
  const heads = new InstancedMesh(headAcc.build(), new MeshStandardMaterial({
    color: 0x3a4047, roughness: 0.55, metalness: 0.6, vertexColors: true
  }), mastFracs.length);
  heads.frustumCulled = false;
  const lampAcc = new GeoAcc();
  for (let r = 0; r < 2; r++) {
    for (let c = 0; c < 4; c++) {
      lampAcc.box(-1.29 + c * 0.86, 0.33 - r * 0.86, 0.2, 0.66, 0.6, 0.24, 1);
    }
  }
  const lamps = new InstancedMesh(lampAcc.build(),
    new MeshStandardMaterial({ color: 0x111111, emissive: 0xfff1cf, emissiveIntensity: 2.2 }),
    mastFracs.length);
  lamps.frustumCulled = false;
  const glows = new InstancedMesh(new PlaneGeometry(7.5, 4.5), makeGlowMaterial(), mastFracs.length);
  glows.frustumCulled = false;
  glows.renderOrder = 4;

  let pi = 0;
  for (let k = 0; k < mastFracs.length; k++) {
    ringPoint(mastFracs[k], 19.2, _rp);
    const yaw = Math.atan2(-_rp.x, -_rp.z); // face the field
    _tq.setFromAxisAngle(_yAxis, yaw);
    _trs.compose(_tp.set(_rp.x, 0.9, _rp.z), _tq, _ts.set(0.42, 26, 0.42));
    poles.setMatrixAt(pi++, _trs);
    // cluster at the pole top, nudged toward the field
    const il = 1 / Math.hypot(_rp.x, _rp.z);
    const dx = -_rp.x * il, dz = -_rp.z * il;
    _trs.compose(_tp.set(_rp.x + dx * 1.1, 25.7, _rp.z + dz * 1.1), _tq, _ts.set(1, 1, 1));
    heads.setMatrixAt(k, _trs);
    lamps.setMatrixAt(k, _trs);
    _trs.compose(_tp.set(_rp.x + dx * 2.0, 25.6, _rp.z + dz * 2.0), _tq, _ts.set(1, 1, 1));
    glows.setMatrixAt(k, _trs);
  }

  // --- team flags on the roof edge (instanced, vertex-sin wave) --------------
  const flagGeo = new PlaneGeometry(1.7, 1.0, 8, 3);
  flagGeo.translate(0.85, -0.5, 0); // anchor = top-left corner at the pole
  {
    const p = flagGeo.attributes.position;
    const w = new Float32Array(p.count);
    for (let i = 0; i < p.count; i++) w[i] = p.getX(i) / 1.7; // 0 at pole → 1 at free end
    flagGeo.setAttribute('aWeight', new BufferAttribute(w, 1));
  }
  const flagPhase = new Float32Array(flagFracs.length);
  const flags = new InstancedMesh(flagGeo, makeClothMaterial(sharedU, 'flags'), flagFracs.length);
  flags.frustumCulled = false;
  const flagKind = new Uint8Array(flagFracs.length); // 0 blue, 1 orange, 2 neutral
  for (let k = 0; k < flagFracs.length; k++) {
    ringPoint(flagFracs[k], 11, _rp);
    // flagpole
    _tq.identity();
    _trs.compose(_tp.set(_rp.x, roofTopY, _rp.z), _tq, _ts.set(0.05, 2.4, 0.05));
    poles.setMatrixAt(pi++, _trs);
    // flag: consistent wind direction with a little per-flag jitter
    const windYaw = 0.7 + (rng() - 0.5) * 0.5;
    _tq.setFromAxisAngle(_yAxis, windYaw);
    _trs.compose(_tp.set(_rp.x, roofTopY + 2.3, _rp.z), _tq, _ts.set(1, 1, 1));
    flags.setMatrixAt(k, _trs);
    flagPhase[k] = rng();
    flagKind[k] = (k % 4 === 3) ? 2 : (k % 2 ? 1 : 0);
    flags.setColorAt(k, eggColor(_color, flagKind[k], 1, palette, 0));
  }
  flagGeo.setAttribute('aPhase', new InstancedBufferAttribute(flagPhase, 1));
  flags.instanceColor.needsUpdate = true;

  // --- pennant bunting strings hanging in front of the roof lip -------------
  const penGeo = new BufferGeometry();
  penGeo.setAttribute('position', new BufferAttribute(new Float32Array([
    -0.17, 0, 0, 0.17, 0, 0, 0, -0.5, 0
  ]), 3));
  penGeo.setAttribute('normal', new BufferAttribute(new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]), 3));
  penGeo.setAttribute('aWeight', new BufferAttribute(new Float32Array([0, 0, 1]), 1)); // apex swings
  penGeo.setIndex([0, 1, 2]);
  const PEN_PER_SPAN = 8;
  const penCount = flagFracs.length * PEN_PER_SPAN;
  const penPhase = new Float32Array(penCount);
  const pennants = new InstancedMesh(penGeo, makeClothMaterial(sharedU, 'pennants'), penCount);
  pennants.frustumCulled = false;
  const penKind = new Uint8Array(penCount);
  const PEN_CYCLE = [0, 2, 1, 2];
  let pk = 0;
  for (let s = 0; s < flagFracs.length; s++) {
    const f0 = flagFracs[s];
    const f1 = flagFracs[(s + 1) % flagFracs.length] + (s === flagFracs.length - 1 ? 1 : 0);
    for (let m = 0; m < PEN_PER_SPAN; m++) {
      const u = (m + 0.5) / PEN_PER_SPAN;
      ringPoint(f0 + (f1 - f0) * u, 9.6, _rp);
      const sag = 0.55 * Math.sin(Math.PI * u);
      const yaw = Math.atan2(-_rp.x, -_rp.z); // face the field
      _tq.setFromAxisAngle(_yAxis, yaw);
      _trs.compose(_tp.set(_rp.x, roofTopY - 0.55 - sag, _rp.z), _tq, _ts.set(1, 1, 1));
      pennants.setMatrixAt(pk, _trs);
      penPhase[pk] = rng();
      penKind[pk] = PEN_CYCLE[pk % 4];
      pennants.setColorAt(pk, eggColor(_color, penKind[pk], 1, palette, 0));
      pk++;
    }
  }
  penGeo.setAttribute('aPhase', new InstancedBufferAttribute(penPhase, 1));
  pennants.instanceColor.needsUpdate = true;

  bowl.add(poles, heads, lamps, glows, flags, pennants);

  // --- the egg crowd ---------------------------------------------------------
  const crowd = buildCrowd(quality, palette, crowdU, registries);
  bowl.add(crowd.mesh);

  // --- sign fans (V9.5, John: "fans holding signs") ---------------------------
  // One InstancedMesh of held-up placards scattered through the tiers; a small
  // canvas atlas supplies 5 messages, per-instance cell via aSignCell. +1 draw.
  bowl.add(buildSigns(rng));

  bowl.traverse((o) => { o.castShadow = false; o.receiveShadow = false; });

  registries.flags = { mesh: flags, kind: flagKind };
  registries.pennants = { mesh: pennants, kind: penKind };
  registries.jumbo = jumbo;
  return { bowl, jumbo, crowd };
}

// V9.5 sign fans: painted placards on sticks, held above the crowd.
const SIGN_LINES = [
  ['ROCKET WAKE', '#0b2338', '#7fe7ff'],
  ['GO BLUE!', '#123a7a', '#eaf6ff'],
  ['GO ORANGE!', '#7a3a08', '#ffe9d2'],
  ['SPLASH ZONE', '#0b3828', '#8de3b8'],
  ["WAKE 'EM UP", '#3a0b2e', '#ffc9d8']
];

function buildSigns(rng) {
  const cells = SIGN_LINES.length;
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 64 * cells;
  const cx = canvas.getContext('2d');
  for (let i = 0; i < cells; i++) {
    const [text, bg, fg] = SIGN_LINES[i];
    cx.fillStyle = bg;
    cx.fillRect(0, i * 64, 256, 64);
    cx.strokeStyle = 'rgba(255,255,255,.5)';
    cx.lineWidth = 3;
    cx.strokeRect(4, i * 64 + 4, 248, 56);
    cx.fillStyle = fg;
    cx.font = '900 italic 30px -apple-system, Arial, sans-serif';
    cx.textAlign = 'center';
    cx.textBaseline = 'middle';
    cx.fillText(text, 128, i * 64 + 33);
  }
  const tex = new CanvasTexture(canvas);
  tex.anisotropy = 2;

  const COUNT = 30;
  const geo = new PlaneGeometry(1.7, 1.05).toNonIndexed();
  // squeeze each quad's V range into one atlas cell; aSignCell picks the cell
  const uv = geo.getAttribute('uv');
  for (let i = 0; i < uv.count; i++) uv.setY(i, uv.getY(i) / cells);
  const cell = new Float32Array(COUNT);
  const mat = new MeshBasicMaterial({ map: tex, side: DoubleSide });
  mat.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nattribute float aSignCell;')
      .replace('#include <uv_vertex>', '#include <uv_vertex>\nvMapUv.y += aSignCell;');
  };
  const signs = new InstancedMesh(geo, mat, COUNT);
  const m4 = new Matrix4();
  const q = new Quaternion();
  const up = new Vector3(0, 1, 0);
  const sc = new Vector3(1, 1, 1);
  const pos = new Vector3();
  for (let i = 0; i < COUNT; i++) {
    const tier = (rng() * STADIUM.tiers) | 0;
    const row = (rng() * SEAT_ROWS) | 0;
    const off = tier * STADIUM.tierDepth + (STADIUM.tierDepth - SEAT_ROWS * ROW_DEPTH) + row * ROW_DEPTH;
    ringPoint(rng(), off, _rp);
    pos.set(_rp.x, STADIUM.baseHeight + tier * STADIUM.tierRise + row * ROW_RISE + 1.35, _rp.z);
    // face the field with a lazy tilt — hand-held, not billboarded
    q.setFromAxisAngle(up, Math.atan2(_rp.x, _rp.z) + Math.PI + (rng() - 0.5) * 0.5);
    sc.setScalar(0.85 + rng() * 0.4);
    m4.compose(pos, q, sc);
    signs.setMatrixAt(i, m4);
    cell[i] = ((rng() * cells) | 0) / cells;
  }
  geo.setAttribute('aSignCell', new InstancedBufferAttribute(cell, 1));
  signs.instanceMatrix.needsUpdate = true;
  return signs;
}

// kind: 0 blue, 1 orange, 2 neutral, 3 rainbow. varr scales brightness; rSeed picks hues.
function eggColor(out, kind, varr, palette, rSeed) {
  if (kind === 0) out.setHex(palette.blue);
  else if (kind === 1) out.setHex(palette.orange);
  else if (kind === 2) out.setHex(NEUTRAL_EGGS[(rSeed * NEUTRAL_EGGS.length) | 0] || NEUTRAL_EGGS[0]);
  else out.setHSL(rSeed, 0.8, 0.55);
  out.r *= varr; out.g *= varr; out.b *= varr;
  return out;
}

// cloth vertex-sin material (flags/pennants) — waves by per-vertex aWeight,
// phased per instance by aPhase, clocked by the shared uTime uniform
function makeClothMaterial(sharedU, tag) {
  const mat = new MeshLambertMaterial({ color: 0xffffff, side: DoubleSide });
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uTime = sharedU.uTime;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>
attribute float aWeight;
attribute float aPhase;
uniform float uTime;`)
      .replace('#include <begin_vertex>', `#include <begin_vertex>
{
  float ph = aPhase * 6.2831853;
  transformed.z += (sin(uTime * 2.7 + ph + aWeight * 6.0) * 0.16
                  + sin(uTime * 4.1 + ph * 1.7 + aWeight * 9.0) * 0.05) * aWeight;
  transformed.y += sin(uTime * 3.3 + ph + aWeight * 7.0) * 0.05 * aWeight;
}`);
  };
  mat.customProgramCacheKey = () => 'rw-cloth-' + tag;
  return mat;
}

// InstancedMesh egg spectators seated on the tier steps. Animation runs entirely
// in the vertex shader (idle bob, team-masked eruption jumps, traveling wave).
function buildCrowd(quality, palette, crowdU, registries) {
  const target = CROWD.counts[quality] != null ? CROWD.counts[quality] : CROWD.counts.med;
  const rng = mulberry32(0xE66 ^ (target | 0));
  const d = STADIUM.tierDepth;
  const walk = d - SEAT_ROWS * ROW_DEPTH;

  // spacing chosen so the seat walk lands on the requested head count;
  // ×(1 − 1/AISLE) compensates for the eggs skipped on the aisle-stair segments
  let totalLen = 0;
  for (let k = 0; k < STADIUM.tiers; k++) {
    for (let j = 0; j < SEAT_ROWS; j++) {
      totalLen += RING.total + TAU * (k * d + walk + j * ROW_DEPTH + ROW_DEPTH / 2);
    }
  }
  const spacing = (totalLen * (1 - 1 / AISLE)) / target;

  const seats = []; // flat records: x,y,z, yaw, scale, kind, varr, phase, angle, rSeed
  for (let k = 0; k < STADIUM.tiers; k++) {
    for (let j = 0; j < SEAT_ROWS; j++) {
      const y = STADIUM.baseHeight + k * STADIUM.tierRise + j * ROW_RISE + 0.02;
      const off = k * d + walk + j * ROW_DEPTH + ROW_DEPTH / 2;
      const count = Math.max(8, Math.round((RING.total + TAU * off) / spacing));
      for (let m = 0; m < count; m++) {
        const fRaw = (m + 0.5 + (rng() - 0.5) * 0.5) / count;
        const f = ((fRaw % 1) + 1) % 1;
        if (Math.floor(f * RING_SEGS) % AISLE === 0) continue; // aisle stairs stay clear
        ringPoint(f, off + (rng() - 0.5) * 0.5, _rp);
        const zLim = STADIUM.innerRz + off;
        const bank = _rp.z < -0.62 * zLim ? 0 : _rp.z > 0.62 * zLim ? 1 : -1;
        let kind;
        const rr = rng();
        if (rr < CROWD.rainbowFrac) kind = 3;
        else if (bank >= 0) kind = bank;
        else kind = rng() < CROWD.neutralFrac ? 2 : (rng() < 0.5 ? 0 : 1);
        seats.push({
          x: _rp.x, y, z: _rp.z,
          yaw: rng() * TAU,
          s: 0.8 + rng() * 0.4,
          kind,
          varr: 0.7 + rng() * 0.45,
          phase: rng(),
          angle: f * TAU,
          rSeed: rng()
        });
      }
    }
  }
  const n = seats.length;

  const eggGeo = new SphereGeometry(1, 6, 4);
  eggGeo.scale(0.19, CROWD.eggHeight / 2, 0.19);
  eggGeo.translate(0, CROWD.eggHeight / 2, 0); // origin at the seat so bob/jump reads planted

  const mat = new MeshLambertMaterial({ color: 0xffffff });
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uTime = crowdU.uTime;
    shader.uniforms.uExcite = crowdU.uExcite;
    shader.uniforms.uExciteTeamMask = crowdU.uExciteTeamMask;
    shader.uniforms.uWavePhase = crowdU.uWavePhase;
    shader.uniforms.uWaveAmp = crowdU.uWaveAmp;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>
attribute vec3 aCrowd; // x: random phase, y: team (0 blue, 0.5 neutral, 1 orange), z: bowl angle
uniform float uTime;
uniform float uExcite;
uniform vec2 uExciteTeamMask;
uniform float uWavePhase;
uniform float uWaveAmp;`)
      .replace('#include <begin_vertex>', `#include <begin_vertex>
{
  float ph = aCrowd.x * 6.2831853;
  float teamW = mix(uExciteTeamMask.x, uExciteTeamMask.y, aCrowd.y);
  // idle breathing — squash/stretch from the seat, desynced per egg
  transformed.y *= 1.0 + 0.05 * sin(uTime * (1.4 + aCrowd.x) + ph);
  // eruption hops, gated by team mask
  float hop = abs(sin(uTime * (5.0 + aCrowd.x * 1.7) + ph)) * 0.55 * uExcite * teamW;
  // traveling stadium wave — gaussian pulse sweeping the bowl angle
  float dA = mod(aCrowd.z - uWavePhase + 3.14159265, 6.2831853) - 3.14159265;
  float wav = exp(-dA * dA * 14.0) * uWaveAmp * (0.9 + 0.4 * aCrowd.x);
  transformed.y += hop + wav;
}`);
  };
  mat.customProgramCacheKey = () => 'rw-crowd';

  const mesh = new InstancedMesh(eggGeo, mat, n);
  mesh.frustumCulled = false;
  const aCrowd = new Float32Array(n * 3);
  const eggKind = new Uint8Array(n);
  const eggVar = new Float32Array(n);
  const eggSeed = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const s = seats[i];
    _tq.setFromAxisAngle(_yAxis, s.yaw);
    _trs.compose(_tp.set(s.x, s.y, s.z), _tq, _ts.set(s.s, s.s, s.s));
    mesh.setMatrixAt(i, _trs);
    mesh.setColorAt(i, eggColor(_color, s.kind, s.varr, palette, s.rSeed));
    aCrowd[i * 3] = s.phase;
    aCrowd[i * 3 + 1] = s.kind === 0 ? 0 : s.kind === 1 ? 1 : 0.5;
    aCrowd[i * 3 + 2] = s.angle;
    eggKind[i] = s.kind;
    eggVar[i] = s.varr;
    eggSeed[i] = s.rSeed;
  }
  eggGeo.setAttribute('aCrowd', new InstancedBufferAttribute(aCrowd, 3));
  mesh.instanceColor.needsUpdate = true;

  registries.crowd = { mesh, kind: eggKind, varr: eggVar, seed: eggSeed, count: n };
  return { mesh, count: n };
}

// ---------------------------------------------------------------------------

export function createArena(quality = 'med') {
  const group = new Group();
  group.name = 'arena';

  const palette = { blue: TEAM_COLORS.default.blue, orange: TEAM_COLORS.default.orange };
  const registries = { goalTrims: {} };

  const { buoys, pts: buoyPts, n: buoyCount } = buildBuoys(group);
  // crowd/cloth/glass animation clock — shared object, written once per frame
  const sharedU = { uTime: { value: 0 } };
  const glassCtl = buildGlassWalls(group, sharedU);
  group.userData.wallImpact = (x, y, z) => glassCtl.impact(x, y, z);
  buildGoal(group, -1, palette.blue, registries.goalTrims, 'blue');   // blue defends z = −halfLength
  buildGoal(group, 1, palette.orange, registries.goalTrims, 'orange');
  const pads = buildPads(group);

  const crowdU = {
    uTime: sharedU.uTime,
    uExcite: { value: 0 },
    uExciteTeamMask: { value: new Vector2(1, 1) },
    uWavePhase: { value: 0 },
    uWaveAmp: { value: 0 }
  };

  const { bowl, jumbo } = buildBowl(quality, palette, sharedU, crowdU, registries);
  group.add(bowl);

  // --- V5 crowd-only tier swap ----------------------------------------------
  let crowdTier = CROWD.counts[quality] != null ? quality : 'med';
  function setQuality(tier) {
    const key = CROWD.counts[tier] != null ? tier : 'med';
    if (key === crowdTier) return;
    crowdTier = key;
    const old = registries.crowd.mesh;
    bowl.remove(old);
    old.geometry.dispose();
    old.material.dispose();
    old.dispose(); // InstancedMesh: frees instanceMatrix/instanceColor GPU copies
    const crowd = buildCrowd(key, palette, crowdU, registries); // re-registers registries.crowd
    crowd.mesh.castShadow = false;
    crowd.mesh.receiveShadow = false;
    bowl.add(crowd.mesh);
  }
  group.userData.setQuality = setQuality;

  // --- team-color / colorblind hook ----------------------------------------
  function setTeamColors(blueHex, orangeHex) {
    palette.blue = blueHex;
    palette.orange = orangeHex;
    for (const key of ['blue', 'orange']) {
      const m = registries.goalTrims[key];
      if (m) { m.color.setHex(palette[key]); m.emissive.setHex(palette[key]); }
    }
    for (const reg of [registries.flags, registries.pennants]) {
      for (let i = 0; i < reg.kind.length; i++) {
        if (reg.kind[i] > 1) continue;
        reg.mesh.setColorAt(i, eggColor(_color, reg.kind[i], 1, palette, 0));
      }
      reg.mesh.instanceColor.needsUpdate = true;
    }
    const c = registries.crowd;
    for (let i = 0; i < c.count; i++) {
      if (c.kind[i] > 1) continue; // neutrals & rainbow eggs keep their outfits
      c.mesh.setColorAt(i, eggColor(_color, c.kind[i], c.varr[i], palette, c.seed[i]));
    }
    c.mesh.instanceColor.needsUpdate = true;
    const sr = registries.seats; // team-tinted seat banks follow the palette too
    const colAttr = sr.geo.attributes.color;
    for (let i = 0; i < sr.tag.length; i++) {
      if (sr.tag[i] > 1) continue;
      _color.setHex(sr.tag[i] === 0 ? palette.blue : palette.orange)
        .lerp(SEAT_GREY_MIX, 0.38).multiplyScalar(sr.mul[i]);
      colAttr.setXYZ(i, _color.r, _color.g, _color.b);
    }
    colAttr.needsUpdate = true;
    jumbo.refresh();
  }
  group.userData.setTeamColors = setTeamColors;

  // --- per-frame state -------------------------------------------------------
  const swayRad = STADIUM.swayDeg * DEG;
  let lastT = null;
  let prevMask = 0xffffffff;
  let excite = 0, waveAmp = 0, wavePhase = 0;
  let swayX = 0, swayZ = 0, swayY = 0;

  function update(t, padMask, mood, waves, wake) {
    const dt = lastT === null ? 0 : Math.min(Math.max(t - lastT, 0), 0.1);
    lastT = t;
    const mask = padMask == null ? 0xffffffff : padMask;

    // --- boost pads: ride the surface, tilt to its normal, spin, pulse on respawn
    for (let i = 0; i < pads.length; i++) {
      const p = pads[i];
      const was = (prevMask >>> i) & 1;
      const is = (mask >>> i) & 1;
      if (is && !was) p.pulse = 1;
      p.pulse *= Math.exp(-3.0 * dt);
      p.mat.emissiveIntensity = is ? p.glow * (1 + 2.2 * p.pulse) : 0.12;
      p.group.scale.setScalar(is ? 1 + 0.2 * p.pulse : 0.92);

      let h, gx, gz;
      if (waves) {
        h = waves.height(p.x, p.z, t);
        waves.gradient(p.x, p.z, t, _g2);
        gx = _g2[0]; gz = _g2[1];
        if (wake) {
          h += wake.sample(p.x, p.z);
          wake.gradient(p.x, p.z, _g2b);
          gx += _g2b[0]; gz += _g2b[1];
        }
      } else {
        h = 0.15 * Math.sin(t * 1.25 + p.phase);
        gx = -0.09 * Math.sin(t * 0.9 + p.phase);
        gz = -0.09 * Math.cos(t * 0.8 + p.phase);
      }
      p.group.position.y = p.baseY + h;
      _nrm.set(-gx, 1, -gz).normalize();
      _q1.setFromUnitVectors(_up, _nrm);
      _q2.setFromAxisAngle(_yAxis, t * p.spin + p.phase);
      p.group.quaternion.copy(_q1).multiply(_q2);
    }
    prevMask = mask;

    // --- buoys ride the real water when the field is supplied
    for (let i = 0; i < buoyCount; i++) {
      const bx = buoyPts[i][0], bz = buoyPts[i][1];
      let y = WATER.level + 0.04;
      if (waves) {
        y += waves.height(bx, bz, t) + 0.05 * Math.sin(t * 1.3 + i * 1.7);
        if (wake) y += wake.sample(bx, bz);
      } else {
        y += 0.10 * Math.sin(t * 1.15 + i * 1.7);
      }
      // _m4's rotation part is never touched — write translation directly
      _m4.elements[12] = bx;
      _m4.elements[13] = y;
      _m4.elements[14] = bz;
      buoys.setMatrixAt(i, _m4);
    }
    buoys.instanceMatrix.needsUpdate = true;

    // --- the bowl floats: 3 wave probes → roll/pitch/heave within STADIUM caps
    let tHeave, tRotX, tRotZ;
    if (waves) {
      const hA = waves.height(0, -0.8 * STADIUM.innerRz, t);
      const hB = waves.height(0.75 * STADIUM.innerRx, 0.55 * STADIUM.innerRz, t);
      const hC = waves.height(-0.75 * STADIUM.innerRx, 0.55 * STADIUM.innerRz, t);
      const avg = (hA + hB + hC) / 3;
      tHeave = Math.max(-STADIUM.heaveAmp, Math.min(STADIUM.heaveAmp, avg * 0.9));
      const slopeZ = ((hB + hC) * 0.5 - hA) / (1.35 * STADIUM.innerRz);
      const slopeX = (hB - hC) / (1.5 * STADIUM.innerRx);
      tRotX = Math.max(-swayRad, Math.min(swayRad, -slopeZ * 2.5)); // +z up ⇒ tip back
      tRotZ = Math.max(-swayRad, Math.min(swayRad, slopeX * 2.5));  // +x up ⇒ roll right
    } else {
      const w = TAU / STADIUM.swayPeriod;
      tHeave = STADIUM.heaveAmp * 0.6 * Math.sin(w * t);
      tRotX = swayRad * 0.8 * Math.sin(w * t * 0.9 + 1.3);
      tRotZ = swayRad * 0.8 * Math.cos(w * t);
    }
    const sk = 1 - Math.exp(-1.8 * dt);
    swayY += (tHeave - swayY) * sk;
    swayX += (tRotX - swayX) * sk;
    swayZ += (tRotZ - swayZ) * sk;
    bowl.position.y = swayY;
    bowl.rotation.x = swayX;
    bowl.rotation.z = swayZ;

    // --- LED ad ribbon scroll (texture offset only — no repaint, no allocation)
    if (registries.ribbonTex) registries.ribbonTex.offset.x = -((t * 0.014) % 1);

    // --- crowd mood: eruption, team mask, traveling stadium wave, clocks
    sharedU.uTime.value = t;
    const m = mood || null;
    const targetExcite = m && m.excite != null ? Math.max(0, Math.min(1, m.excite)) : 0;
    excite += (targetExcite - excite) * (1 - Math.exp(-6 * dt));
    crowdU.uExcite.value = excite;

    const team = m ? m.team : null;
    const tb = (team === 'orange' || team === 1) ? 0.15 : 1;
    const to = (team === 'blue' || team === 0) ? 0.15 : 1;
    const maskV = crowdU.uExciteTeamMask.value;
    maskV.x += (tb - maskV.x) * (1 - Math.exp(-6 * dt));
    maskV.y += (to - maskV.y) * (1 - Math.exp(-6 * dt));

    const targetWave = m && m.wave != null ? Math.max(0, Math.min(1, m.wave)) : 0;
    waveAmp += (targetWave - waveAmp) * (1 - Math.exp(-3 * dt));
    crowdU.uWaveAmp.value = waveAmp;
    if (waveAmp > 0.001) {
      wavePhase = (wavePhase + dt * 1.15) % TAU;
      crowdU.uWavePhase.value = wavePhase;
    }

    if (m && (m.score != null || m.clock != null)) jumbo.set(m.score, m.clock);
  }

  return { group, update, setTeamColors, setQuality, wallImpact: group.userData.wallImpact };
}
