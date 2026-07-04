// Boat wake heightfield — DESIGN.md §3.
// A WAKE.gridW × WAKE.gridH Float32Array mapped over the arena footprint
// (x ∈ [−halfWidth, halfWidth], z ∈ [−halfLength, halfLength]). Wake is PHYSICAL:
// total water height = waves.height(x,z,t) + wake.sample(x,z), and buoyancy samples
// that sum — so server and client must run identical deposit/decay rules. Nothing in
// here reads wall clocks or Math.random; time only ever enters via dt.

import { Vector3, Quaternion } from 'three';
import { ARENA, WAKE, BOATS } from './constants.js';

const _q = new Quaternion();
const _fwd = new Vector3();

export class WakeField {
  constructor() {
    this.gridW = WAKE.gridW;
    this.gridH = WAKE.gridH;
    // Row-major, z-major rows: index = j * gridW + i (i↔x, j↔z). The client uploads
    // this exact buffer as a DataTexture, so the reference must stay stable — step()
    // therefore diffuses in place with rolling row buffers instead of double-buffering.
    this.data = new Float32Array(this.gridW * this.gridH);
    this._halfW = ARENA.halfWidth;
    this._halfL = ARENA.halfLength;
    // Node (i, j) sits at the cell CENTER: x = −halfW + (i + 0.5)·cellX. Derived from
    // ARENA so the mapping stays exact even if grid resolution is retuned.
    this._cellX = (2 * ARENA.halfWidth) / this.gridW;
    this._cellZ = (2 * ARENA.halfLength) / this.gridH;
    this._invCellX = 1 / this._cellX;
    this._invCellZ = 1 / this._cellZ;
    this._rowPrev = new Float32Array(this.gridW);
    this._rowCur = new Float32Array(this.gridW);
  }

  clear() {
    this.data.fill(0);
  }

  // Stamp a smooth cosine-falloff bump: full `amount` at the center, 0 at `radius`.
  // Cell values clamp to WAKE.maxHeight so stacked wakes saturate instead of exploding.
  deposit(x, z, amount, radius) {
    if (amount === 0 || !(radius > 0)) return;
    const W = this.gridW, H = this.gridH, d = this.data;
    const gx = (x + this._halfW) * this._invCellX - 0.5;
    const gz = (z + this._halfL) * this._invCellZ - 0.5;
    const i0 = Math.max(0, Math.ceil(gx - radius * this._invCellX));
    const i1 = Math.min(W - 1, Math.floor(gx + radius * this._invCellX));
    const j0 = Math.max(0, Math.ceil(gz - radius * this._invCellZ));
    const j1 = Math.min(H - 1, Math.floor(gz + radius * this._invCellZ));
    const invR = 1 / radius;
    const max = WAKE.maxHeight;
    for (let j = j0; j <= j1; j++) {
      const dz = (j - gz) * this._cellZ;
      const base = j * W;
      for (let i = i0; i <= i1; i++) {
        const dx = (i - gx) * this._cellX;
        const r = Math.sqrt(dx * dx + dz * dz) * invR;
        if (r >= 1) continue;
        const v = d[base + i] + amount * 0.5 * (1 + Math.cos(Math.PI * r));
        d[base + i] = v > max ? max : v;
      }
    }
  }

  // Bilinear height; fades to 0 across the half-cell margin and is 0 outside the grid.
  sample(x, z) {
    const W = this.gridW, H = this.gridH;
    const gx = (x + this._halfW) * this._invCellX - 0.5;
    const gz = (z + this._halfL) * this._invCellZ - 0.5;
    if (gx <= -1 || gx >= W || gz <= -1 || gz >= H) return 0;
    const i0 = Math.floor(gx), j0 = Math.floor(gz);
    const i1 = i0 + 1, j1 = j0 + 1;
    const fx = gx - i0, fz = gz - j0;
    const d = this.data;
    const in0 = i0 >= 0, in1 = i1 < W, jn0 = j0 >= 0, jn1 = j1 < H;
    const h00 = in0 && jn0 ? d[j0 * W + i0] : 0;
    const h10 = in1 && jn0 ? d[j0 * W + i1] : 0;
    const h01 = in0 && jn1 ? d[j1 * W + i0] : 0;
    const h11 = in1 && jn1 ? d[j1 * W + i1] : 0;
    return (h00 * (1 - fx) + h10 * fx) * (1 - fz) + (h01 * (1 - fx) + h11 * fx) * fz;
  }

  // Analytic gradient of the bilinear surface: out2 = [dH/dx, dH/dz]. Zero outside.
  gradient(x, z, out2 = [0, 0]) {
    const W = this.gridW, H = this.gridH;
    const gx = (x + this._halfW) * this._invCellX - 0.5;
    const gz = (z + this._halfL) * this._invCellZ - 0.5;
    if (gx <= -1 || gx >= W || gz <= -1 || gz >= H) {
      out2[0] = 0; out2[1] = 0;
      return out2;
    }
    const i0 = Math.floor(gx), j0 = Math.floor(gz);
    const i1 = i0 + 1, j1 = j0 + 1;
    const fx = gx - i0, fz = gz - j0;
    const d = this.data;
    const in0 = i0 >= 0, in1 = i1 < W, jn0 = j0 >= 0, jn1 = j1 < H;
    const h00 = in0 && jn0 ? d[j0 * W + i0] : 0;
    const h10 = in1 && jn0 ? d[j0 * W + i1] : 0;
    const h01 = in0 && jn1 ? d[j1 * W + i0] : 0;
    const h11 = in1 && jn1 ? d[j1 * W + i1] : 0;
    out2[0] = ((h10 - h00) * (1 - fz) + (h11 - h01) * fz) * this._invCellX;
    out2[1] = ((h01 - h00) * (1 - fx) + (h11 - h10) * fx) * this._invCellZ;
    return out2;
  }

  // Exponential decay (WAKE.decayTau) + one 4-neighbor diffusion pass (WAKE.diffusion),
  // fused into a single in-place sweep. Rolling row buffers hold the OLD values of rows
  // j−1 and j while row j is overwritten (row j+1 in `data` is still old) — zero per-call
  // allocation and `data` keeps its identity for the client's DataTexture. Boundaries are
  // no-flux (edge cells see themselves as the outside neighbor) so wake doesn't drain at
  // the walls. Tiny values flush to 0 to avoid denormal churn.
  step(dt) {
    const W = this.gridW, H = this.gridH, d = this.data;
    const decay = Math.exp(-dt / WAKE.decayTau);
    const k = WAKE.diffusion * 0.25;
    let prev = this._rowPrev; // old row j−1
    let cur = this._rowCur;   // old row j
    for (let i = 0; i < W; i++) prev[i] = d[i]; // j=0's "up" neighbor = itself (no-flux)
    for (let j = 0; j < H; j++) {
      const base = j * W;
      for (let i = 0; i < W; i++) cur[i] = d[base + i];
      const lastRow = j === H - 1;
      for (let i = 0; i < W; i++) {
        const h = cur[i];
        const left = i > 0 ? cur[i - 1] : h;
        const right = i < W - 1 ? cur[i + 1] : h;
        const up = prev[i];
        const down = lastRow ? h : d[base + W + i];
        const n = (h + k * (left + right + up + down - 4 * h)) * decay;
        d[base + i] = n < 1e-7 ? 0 : n;
      }
      const t = prev; prev = cur; cur = t;
    }
  }

  // Deposit behind the stern ∝ speed, only while riding the water (DESIGN §3).
  // stern = pos − forward · hitbox[0]/2, forward = boat local +Z rotated by its quat.
  depositBoatWake(boatState, dt) {
    if (boatState.surface !== 'water') return;
    const body = boatState.body;
    const v = body.vel;
    const speed = Math.sqrt(v.x * v.x + v.y * v.y + v.z * v.z);
    if (speed <= WAKE.depositMinSpeed) return;
    const stats = BOATS[boatState.type];
    _q.set(body.quat.x, body.quat.y, body.quat.z, body.quat.w);
    _fwd.set(0, 0, 1).applyQuaternion(_q);
    const halfLen = stats.hitbox[0] * 0.5;
    this.deposit(
      body.pos.x - _fwd.x * halfLen,
      body.pos.z - _fwd.z * halfLen,
      WAKE.depositRate * speed * dt,
      stats.hitbox[1] * WAKE.radiusScale
    );
  }
}
