// Rocket Wake — beach ball mesh (DESIGN.md §9).
// 6-gore beach ball: procedural CanvasTexture (white + 3 saturated panels),
// clearcoat vinyl with a slight sheen. update(state) applies the networked
// position and integrates the world-space spin into visible rotation.
// No document/window access at module scope — the canvas is created lazily
// inside createBallMesh so this file imports cleanly in plain Node.

import {
  CanvasTexture, Mesh, MeshPhysicalMaterial, Quaternion, SphereGeometry,
  SRGBColorSpace, Vector3
} from 'three';
import { BALL } from '../../../shared/constants.js';

// per-frame temps (update runs every rAF — never allocate there)
const _spinAxis = new Vector3();
const _dq = new Quaternion();

function makeGoreTexture() {
  const canvas = document.createElement('canvas');
  canvas.width = 1024;
  canvas.height = 512;
  const ctx = canvas.getContext('2d');

  // Equirect mapping: vertical stripes become gores on the sphere.
  const gores = ['#ffffff', '#ff4040', '#ffffff', '#2b6fff', '#ffffff', '#ffc31f'];
  const w = canvas.width / 6;
  for (let i = 0; i < 6; i++) {
    ctx.fillStyle = gores[i];
    ctx.fillRect(Math.floor(i * w), 0, Math.ceil(w) + 1, canvas.height);
  }
  // welded seams between gores
  ctx.fillStyle = 'rgba(0,0,0,0.16)';
  for (let i = 0; i < 6; i++) ctx.fillRect(Math.floor(i * w) - 1, 0, 3, canvas.height);
  ctx.fillRect(canvas.width - 2, 0, 2, canvas.height);
  // white pole caps (full-width bands in equirect space) + cap seam rings
  ctx.fillStyle = '#f6f4ee';
  ctx.fillRect(0, 0, canvas.width, 26);
  ctx.fillRect(0, canvas.height - 26, canvas.width, 26);
  ctx.fillStyle = 'rgba(0,0,0,0.10)';
  ctx.fillRect(0, 24, canvas.width, 3);
  ctx.fillRect(0, canvas.height - 27, canvas.width, 3);

  const tex = new CanvasTexture(canvas);
  tex.colorSpace = SRGBColorSpace;
  tex.anisotropy = 4;
  return tex;
}

export function createBallMesh() {
  const mesh = new Mesh(
    new SphereGeometry(BALL.radius, 48, 32),
    new MeshPhysicalMaterial({
      map: makeGoreTexture(),
      roughness: 0.5,
      metalness: 0,
      clearcoat: 0.85,
      clearcoatRoughness: 0.3,
      sheen: 0.5,
      sheenRoughness: 0.6,
      sheenColor: 0xffffff
    })
  );
  mesh.name = 'ball';
  mesh.castShadow = true;
  mesh.receiveShadow = true;

  // state: { pos: {x,y,z}, spin: {x,y,z} } (world-space rad/s, per protocol).
  // dt is the render-frame delta; defaults to one 60 Hz tick when omitted.
  mesh.update = function update(state, dt = 1 / 60) {
    const p = state.pos;
    mesh.position.set(p.x, p.y, p.z);
    const s = state.spin;
    if (s) {
      const w = Math.hypot(s.x, s.y, s.z);
      if (w > 1e-5) {
        _spinAxis.set(s.x / w, s.y / w, s.z / w);
        _dq.setFromAxisAngle(_spinAxis, w * dt);
        mesh.quaternion.premultiply(_dq); // spin is world-space ⇒ premultiply
      }
    }
    return mesh;
  };

  return mesh;
}
