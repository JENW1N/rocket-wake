// Rocket Wake — goal design lab (V7). Dev-only page: renders ONE of 8 goal
// design concepts on real engine water/sky so John can pick the winner from
// honest screenshots. ?d=0..7 selects the design, ?label=0 hides the caption.
// Not part of the game bundle — only reachable via /goal-lab.html.

import {
  AdditiveBlending, BoxGeometry, BufferAttribute, BufferGeometry, CapsuleGeometry,
  CatmullRomCurve3, Color, CylinderGeometry, DoubleSide, Group, LineBasicMaterial,
  LineSegments, Mesh, MeshBasicMaterial, MeshStandardMaterial, PerspectiveCamera,
  PlaneGeometry, Scene, ShaderMaterial, SphereGeometry, TorusGeometry, TubeGeometry,
  Vector3, WebGLRenderer
} from 'three';
import { ARENA, BALL, TEAM_COLORS } from '../../shared/constants.js';
import { createWaveField } from '../../shared/waves.js';
import { WakeField } from '../../shared/wake.js';
import { createSky } from './rendering/sky.js';
import { createWater } from './rendering/water.js';

const GW = ARENA.goal.width;        // 28
const GH = ARENA.goal.height;       // 10
const GD = ARENA.goal.depth;        // 7
const HW = GW / 2;
const TEAM = TEAM_COLORS.default.blue;

// ---------------------------------------------------------------------------
// shared bits

const white = (rough = 0.55) => new MeshStandardMaterial({ color: 0xf2f5f7, roughness: rough, metalness: 0.1 });
const teamGlow = (intensity = 1.6) => new MeshStandardMaterial({
  color: TEAM, emissive: TEAM, emissiveIntensity: intensity, roughness: 0.4, metalness: 0.2
});

// classic droop net: verticals follow a taut-top/slack-bottom profile, plus
// horizontal rings — same silhouette family as the in-game net
function droopNet(gw2, gh, gd, color = 0xe8f2f6, opacity = 0.75) {
  const P = 0.62;
  const z0 = 0.35, zBack = gd - 0.2;
  const prof = (y) => z0 + (zBack - z0) * Math.pow(Math.max(0, 1 - y / gh), P);
  const pos = [];
  const nx = 23, ny = 10;
  for (let i = 0; i < nx; i++) {
    const x = -gw2 + (2 * gw2 * i) / (nx - 1);
    let py = gh, pz = prof(gh);
    for (let k = 1; k <= ny; k++) {
      const y = gh - (gh * k) / ny;
      const z = prof(y);
      pos.push(x, py, pz, x, y, z);
      py = y; pz = z;
    }
  }
  for (let k = 0; k <= ny; k++) {
    const y = gh - (gh * k) / ny;
    const z = prof(y);
    for (let i = 0; i < nx - 1; i++) {
      const x0 = -gw2 + (2 * gw2 * i) / (nx - 1);
      const x1 = -gw2 + (2 * gw2 * (i + 1)) / (nx - 1);
      pos.push(x0, y, z, x1, y, z);
    }
  }
  const g = new BufferGeometry();
  g.setAttribute('position', new BufferAttribute(new Float32Array(pos), 3));
  const net = new LineSegments(g, new LineBasicMaterial({ color, transparent: true, opacity }));
  net.frustumCulled = false;
  return net;
}

function cyl(r0, r1, h, mat, x, y, z, rz = 0, rx = 0, seg = 18) {
  const m = new Mesh(new CylinderGeometry(r0, r1, h, seg), mat);
  m.position.set(x, y, z);
  m.rotation.z = rz;
  m.rotation.x = rx;
  return m;
}
function box(w, h, d, mat, x, y, z, ry = 0, rz = 0) {
  const m = new Mesh(new BoxGeometry(w, h, d), mat);
  m.position.set(x, y, z);
  m.rotation.y = ry;
  m.rotation.z = rz;
  return m;
}

// ---------------------------------------------------------------------------
// the 8 designs — each builds into a fresh group, mouth plane at z=0 (cavity +z)

const DESIGNS = [
  {
    name: 'REGATTA', blurb: 'evolved classic — nautical posts, team keel-light trim',
    build(g) {
      const post = white(0.45);
      g.add(cyl(0.62, 0.62, GH + 0.8, post, -HW, (GH + 0.8) / 2 - 0.4, 0));
      g.add(cyl(0.62, 0.62, GH + 0.8, post, HW, (GH + 0.8) / 2 - 0.4, 0));
      const bar = cyl(0.55, 0.55, GW + 1.2, post, 0, GH, 0, Math.PI / 2);
      g.add(bar);
      // team keel-light trim: thin emissive strips down the inner post faces + under the bar
      g.add(box(0.16, GH, 0.16, teamGlow(), -HW + 0.62, GH / 2, 0));
      g.add(box(0.16, GH, 0.16, teamGlow(), HW - 0.62, GH / 2, 0));
      g.add(box(GW - 1.6, 0.16, 0.16, teamGlow(), 0, GH - 0.62, 0));
      // floating boom base
      g.add(cyl(0.5, 0.5, GW + 1.2, white(0.7), 0, 0.1, GD - 0.4, Math.PI / 2));
      g.add(droopNet(HW - 0.2, GH, GD));
    }
  },
  {
    name: 'LIGHTHOUSE', blurb: 'twin striped light towers, live lamps over the mouth',
    build(g) {
      for (const s of [-1, 1]) {
        const x = s * (HW + 0.9);
        const bands = 6, h = (GH + 1.6) / bands;
        for (let i = 0; i < bands; i++) {
          const r0 = 1.55 - i * 0.11, r1 = 1.55 - (i + 1) * 0.11;
          const mat = i % 2 === 0 ? new MeshStandardMaterial({ color: TEAM, roughness: 0.5 }) : white(0.5);
          g.add(cyl(r1, r0, h, mat, x, h / 2 + i * h - 0.8, 0));
        }
        const top = GH + 0.8;
        const rail = new Mesh(new TorusGeometry(1.15, 0.07, 8, 24), white(0.4));
        rail.rotation.x = Math.PI / 2;
        rail.position.set(x, top + 0.25, 0);
        g.add(rail);
        g.add(cyl(0.78, 0.88, 1.5, new MeshStandardMaterial({
          color: 0xfff2c0, emissive: 0xffd977, emissiveIntensity: 2.4, roughness: 0.2
        }), x, top + 1.0, 0, 0, 0, 12));
        g.add(cyl(0.02, 1.05, 1.1, new MeshStandardMaterial({ color: 0x2d3742, roughness: 0.6 }), x, top + 2.3, 0, 0, 0, 12));
      }
      g.add(cyl(0.4, 0.4, GW + 1.8, white(0.45), 0, GH, 0, Math.PI / 2));
      g.add(droopNet(HW - 0.2, GH, GD));
    }
  },
  {
    name: 'HARBOR ARCH', blurb: 'suspension arch — cables drop to a floating boom',
    build(g) {
      const pts = [];
      for (let i = 0; i <= 32; i++) {
        const t = i / 32;
        const x = -HW - 1 + (GW + 2) * t;
        const y = -0.6 + (GH + 2.8) * Math.sin(Math.PI * t);
        pts.push(new Vector3(x, y, 0));
      }
      const arc = new CatmullRomCurve3(pts);
      g.add(new Mesh(new TubeGeometry(arc, 48, 0.55, 10), white(0.35)));
      const glowArc = new CatmullRomCurve3(pts.map(p => new Vector3(p.x, p.y - 0.72, p.z)));
      g.add(new Mesh(new TubeGeometry(glowArc, 48, 0.13, 8), teamGlow(2.0)));
      const boomMat = white(0.7);
      g.add(cyl(0.45, 0.45, GW + 2, boomMat, 0, 0.05, GD - 0.4, Math.PI / 2));
      const cableMat = new MeshStandardMaterial({ color: 0xb8c4cc, roughness: 0.4, metalness: 0.6 });
      for (let i = 1; i < 10; i++) {
        const t = i / 10;
        const x = -HW - 1 + (GW + 2) * t;
        const yTop = -0.6 + (GH + 2.8) * Math.sin(Math.PI * t) - 0.6;
        if (yTop < 1.2) continue;
        g.add(cyl(0.05, 0.05, yTop, cableMat, x, yTop / 2, 0));
      }
      g.add(droopNet(HW - 0.2, GH, GD, 0xdfeef4, 0.7));
    }
  },
  {
    name: 'HEX PORTAL', blurb: 'chunky hex ring — echoes the hexfield glass',
    build(g) {
      const steel = new MeshStandardMaterial({ color: 0x39434e, roughness: 0.45, metalness: 0.6 });
      const beam = (x0, y0, x1, y1) => {
        const dx = x1 - x0, dy = y1 - y0;
        const len = Math.hypot(dx, dy);
        g.add(box(0.7, len + 0.7, 0.9, steel, (x0 + x1) / 2, (y0 + y1) / 2, 0, 0, Math.atan2(dy, dx) - Math.PI / 2));
      };
      // faceted portal outline — flat top, angled shoulders, straight sides
      beam(-HW - 1.4, -0.8, -HW - 1.4, GH - 2.4);
      beam(HW + 1.4, -0.8, HW + 1.4, GH - 2.4);
      beam(-HW - 1.4, GH - 2.4, -HW + 3.4, GH + 1.1);
      beam(HW + 1.4, GH - 2.4, HW - 3.4, GH + 1.1);
      beam(-HW + 3.4, GH + 1.1, HW - 3.4, GH + 1.1);
      // hex nuts at every joint, alternating steel / emissive team
      const spots = [
        [-HW - 1.4, 0], [HW + 1.4, 0], [-HW - 1.4, GH - 2.4], [HW + 1.4, GH - 2.4],
        [-HW + 3.4, GH + 1.1], [HW - 3.4, GH + 1.1], [0, GH + 1.1]
      ];
      spots.forEach(([x, y], i) => {
        const nut = new Mesh(new CylinderGeometry(1.25, 1.25, 1.15, 6), i % 2 ? teamGlow(1.8) : steel);
        nut.rotation.x = Math.PI / 2;
        nut.position.set(x, Math.max(y, 0.65), 0);
        g.add(nut);
      });
      // hex-cell net: offset brick rows of hexagon outlines
      const pos = [];
      const hr = 0.95;
      for (let row = 0; row < 7; row++) {
        const y = 0.8 + row * hr * 1.5;
        if (y > GH - 0.3) break;
        const off = row % 2 ? hr * 0.866 : 0;
        for (let cx = -HW + 1 + off; cx < HW - 0.6; cx += hr * 1.732) {
          for (let k = 0; k < 6; k++) {
            const a0 = (Math.PI / 3) * k + Math.PI / 6, a1 = (Math.PI / 3) * (k + 1) + Math.PI / 6;
            const zN = GD - 2.2;
            pos.push(cx + hr * Math.cos(a0), y + hr * Math.sin(a0), zN,
                     cx + hr * Math.cos(a1), y + hr * Math.sin(a1), zN);
          }
        }
      }
      const ng = new BufferGeometry();
      ng.setAttribute('position', new BufferAttribute(new Float32Array(pos), 3));
      g.add(new LineSegments(ng, new LineBasicMaterial({ color: 0x9fdcff, transparent: true, opacity: 0.55 })));
    }
  },
  {
    name: 'SHIPWRECK', blurb: 'sail into the ribs of a sunken hull — lantern lit',
    build(g) {
      const wood = new MeshStandardMaterial({ color: 0x6b4a2f, roughness: 0.85, metalness: 0.02 });
      const ribs = 6;
      for (let i = 0; i < ribs; i++) {
        const z = 0.3 + (GD - 0.9) * (i / (ribs - 1));
        const h = GH + 1.8 - i * 0.55;
        const w = HW + 1.2 - i * 0.35;
        const pts = [];
        for (let k = 0; k <= 20; k++) {
          const t = k / 20;
          pts.push(new Vector3(-w + 2 * w * t, h * Math.sin(Math.PI * t) * 0.98 - 0.6, z));
        }
        const curve = new CatmullRomCurve3(pts);
        const rib = new Mesh(new TubeGeometry(curve, 24, 0.42 - i * 0.03, 8), wood);
        if (i === 2) rib.scale.y = 0.72; // one broken rib — it's a wreck
        g.add(rib);
      }
      // keel spine along the crowns
      const spine = [];
      for (let i = 0; i < ribs; i++) {
        const z = 0.3 + (GD - 0.9) * (i / (ribs - 1));
        const h = (GH + 1.8 - i * 0.55) * 0.98 - 0.6;
        spine.push(new Vector3(0, i === 2 ? h * 0.72 : h, z));
      }
      g.add(new Mesh(new TubeGeometry(new CatmullRomCurve3(spine), 16, 0.3, 8), wood));
      // hanging lantern glow deep inside
      g.add(cyl(0.05, 0.05, 2.2, wood, 0, GH - 1.4, GD - 1.6));
      const lamp = new Mesh(new SphereGeometry(0.55, 12, 10), new MeshStandardMaterial({
        color: 0xffd9a0, emissive: 0xff9c3f, emissiveIntensity: 2.6, roughness: 0.3
      }));
      lamp.position.set(0, GH - 2.6, GD - 1.6);
      g.add(lamp);
      g.add(droopNet(HW - 0.2, GH, GD, 0xcbb896, 0.55));
    }
  },
  {
    name: 'AIR GATE', blurb: 'giant inflatable race gate — fat vinyl pylons',
    build(g) {
      const vinyl = new MeshStandardMaterial({ color: TEAM, roughness: 0.32, metalness: 0 });
      const vinylW = new MeshStandardMaterial({ color: 0xf4f7f8, roughness: 0.32, metalness: 0 });
      for (const s of [-1, 1]) {
        const x = s * (HW + 1.1);
        const py = new Mesh(new CapsuleGeometry(1.7, GH - 0.4, 8, 18), vinyl);
        py.position.set(x, (GH - 0.4) / 2 + 1.0, 0);
        g.add(py);
        const float = new Mesh(new TorusGeometry(2.35, 0.75, 12, 24), vinylW);
        float.rotation.x = Math.PI / 2;
        float.position.set(x, 0.25, 0);
        g.add(float);
        // white racing chevron on each pylon
        g.add(box(0.5, 3.2, 0.35, vinylW, x, GH * 0.55, 1.62, 0, -s * 0.5));
      }
      const bar = new Mesh(new CapsuleGeometry(1.15, GW - 1.2, 8, 18), vinylW);
      bar.rotation.z = Math.PI / 2;
      bar.position.set(0, GH + 0.6, 0);
      g.add(bar);
      g.add(box(GW - 4, 0.34, 0.34, teamGlow(2.2), 0, GH - 0.15, 0));
      g.add(droopNet(HW - 0.2, GH - 0.6, GD, 0xeaf4f8, 0.7));
    }
  },
  {
    name: 'TURBINE', blurb: 'harbor-industrial truss + slow prop ring behind the net',
    build(g) {
      const steel = new MeshStandardMaterial({ color: 0x46525e, roughness: 0.4, metalness: 0.75 });
      const hazardY = new MeshStandardMaterial({ color: 0xffc428, roughness: 0.6 });
      const hazardK = new MeshStandardMaterial({ color: 0x20262c, roughness: 0.6 });
      const truss = (x) => {
        for (const [dx, dz] of [[-0.5, -0.5], [0.5, -0.5], [-0.5, 0.5], [0.5, 0.5]]) {
          g.add(cyl(0.14, 0.14, GH + 1.8, steel, x + dx, (GH + 1.8) / 2 - 0.6, dz, 0, 0, 8));
        }
        for (let y = 1; y < GH; y += 2.2) {
          g.add(box(1.25, 0.16, 0.16, steel, x, y, -0.5));
          g.add(box(1.25, 0.16, 0.16, steel, x, y, 0.5));
          g.add(box(0.16, 0.16, 1.25, steel, x - 0.5, y, 0));
          g.add(box(0.16, 0.16, 1.25, steel, x + 0.5, y, 0));
          g.add(box(1.55, 0.14, 0.14, steel, x, y + 1.1, -0.5, 0, 0.75));
        }
        // hazard collar at the waterline
        for (let i = 0; i < 6; i++) {
          g.add(box(1.6, 0.5, 1.6, i % 2 ? hazardK : hazardY, x, -0.25 + i * 0.5, 0));
        }
      };
      truss(-HW - 1);
      truss(HW + 1);
      g.add(box(GW + 3.2, 1.1, 1.1, steel, 0, GH + 0.7, 0));
      g.add(box(GW + 1, 0.22, 0.22, teamGlow(1.9), 0, GH + 0.05, 0));
      // the prop: big ring + 3 blades, set behind the net cavity (spins in update)
      const ringGrp = new Group();
      const ring = new Mesh(new TorusGeometry(GH * 0.52, 0.38, 10, 40), steel);
      ringGrp.add(ring);
      for (let k = 0; k < 3; k++) {
        const blade = box(GH * 0.46, 1.7, 0.22, new MeshStandardMaterial({
          color: 0x5a6875, roughness: 0.35, metalness: 0.8
        }), GH * 0.25, 0, 0, 0, 0);
        const holder = new Group();
        holder.rotation.z = (k / 3) * Math.PI * 2;
        holder.add(blade);
        ringGrp.add(holder);
      }
      ringGrp.position.set(0, GH * 0.55, GD + 0.9);
      g.add(ringGrp);
      g.userData.spin = ringGrp;
      g.add(droopNet(HW - 0.2, GH, GD, 0xd9e6ee, 0.6));
    }
  },
  {
    name: 'AURORA VEIL', blurb: 'slim masts, a living curtain of team light',
    build(g) {
      const carbon = new MeshStandardMaterial({ color: 0x1d242c, roughness: 0.3, metalness: 0.85 });
      g.add(cyl(0.32, 0.22, GH + 3.0, carbon, -HW, (GH + 3.0) / 2 - 0.7, 0));
      g.add(cyl(0.32, 0.22, GH + 3.0, carbon, HW, (GH + 3.0) / 2 - 0.7, 0));
      g.add(cyl(0.09, 0.09, GW, carbon, 0, GH + 2.0, 0, Math.PI / 2));
      const veil = new Mesh(new PlaneGeometry(GW - 0.6, GH + 1.6, 48, 24), new ShaderMaterial({
        uniforms: { uTime: { value: 0 }, uColor: { value: new Color(TEAM) } },
        vertexShader: `
          uniform float uTime;
          varying vec2 vUv;
          void main() {
            vUv = uv;
            vec3 p = position;
            p.z += sin(uv.x * 14.0 + uTime * 1.7) * 0.35 * (1.0 - uv.y);
            gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
          }`,
        fragmentShader: `
          uniform float uTime;
          uniform vec3 uColor;
          varying vec2 vUv;
          void main() {
            float rays = 0.5 + 0.5 * sin(vUv.x * 40.0 + sin(uTime * 0.9) * 3.0 + vUv.y * 6.0);
            rays = pow(rays, 3.0);
            float fadeTop = smoothstep(1.0, 0.55, vUv.y);
            float fadeBot = smoothstep(0.0, 0.22, vUv.y);
            float a = (0.10 + rays * 0.30) * fadeTop * fadeBot;
            gl_FragColor = vec4(uColor * (0.6 + rays), a);
          }`,
        transparent: true,
        blending: AdditiveBlending,
        depthWrite: false,
        side: DoubleSide
      }));
      veil.position.set(0, (GH + 1.6) / 2 - 0.3, 0.4);
      g.add(veil);
      g.userData.veil = veil;
      g.add(box(GW, 0.24, 0.24, teamGlow(2.4), 0, 0.12, 0));
      g.add(droopNet(HW - 0.2, GH, GD, 0xaad4ff, 0.35));
    }
  }
];

// ---------------------------------------------------------------------------
// scene boot

const params = new URLSearchParams(location.search);
const D = Math.min(7, Math.max(0, Number(params.get('d')) || 0));
const design = DESIGNS[D];

const renderer = new WebGLRenderer({ antialias: true });
renderer.setSize(innerWidth, innerHeight);
renderer.setPixelRatio(1);
document.body.appendChild(renderer.domElement);

const scene = new Scene();
const camera = new PerspectiveCamera(52, innerWidth / innerHeight, 0.1, 1200);
camera.position.set(-14, 5.2, -30);
camera.lookAt(0, GH * 0.42, 0);

const waves = createWaveField(7, 0.55);
const wake = new WakeField();
const sky = createSky(renderer, scene, 'high', {});
const water = createWater(waves, 'high', { wallFoam: false });
scene.add(water.mesh);

const g = new Group();
design.build(g);
scene.add(g);

// scale ball floating by the mouth
const ball = new Mesh(new SphereGeometry(BALL.radius, 24, 18), new MeshStandardMaterial({
  color: 0xf4f6f8, roughness: 0.42, metalness: 0.05
}));
const seams = new Mesh(new SphereGeometry(BALL.radius * 1.001, 8, 6), new MeshStandardMaterial({
  color: TEAM, wireframe: true, roughness: 0.6
}));
ball.add(seams);
ball.position.set(-8.5, BALL.radius * 0.55, -8.5);
scene.add(ball);

// caption chip (angled-cut identity)
if (params.get('label') !== '0') {
  const cap = document.createElement('div');
  cap.textContent = `${D + 1} · ${design.name} — ${design.blurb}`;
  cap.style.cssText = `position:fixed;left:24px;bottom:22px;padding:12px 26px 12px 18px;
    background:#0d1b26;color:#eaf6ff;font:700 22px/1.2 system-ui;letter-spacing:.06em;
    clip-path:polygon(0 0,100% 0,calc(100% - 16px) 100%,0 100%);border-left:5px solid #37d5f2`;
  document.body.appendChild(cap);
}

let last = performance.now() / 1000;
function frame() {
  const t = performance.now() / 1000;
  const dt = Math.min(t - last, 0.1);
  last = t;
  water.update(t, wake, sky.sunDir);
  sky.update?.(t);
  ball.position.y = BALL.radius * 0.55 + waves.height(ball.position.x, ball.position.z, t);
  ball.rotation.y = t * 0.15;
  if (g.userData.spin) g.userData.spin.rotation.z = t * 0.5;
  if (g.userData.veil) g.userData.veil.material.uniforms.uTime.value = t;
  renderer.render(scene, camera);
  requestAnimationFrame(frame);
}
frame();
window.__labReady = true;
