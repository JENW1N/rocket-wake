// Boat wake field — V2: a true 2D wave-equation ripple solver (DESIGN-V2 §4).
//
// The classic two-buffer scheme next = (l+r+u+d)/2 − prev is the special case
// C = c·dt/dx = 1/√2 of the general damped leapfrog
//   next = damp · ( 2·cur − prev + C²·∇²cur )
// so we scale the laplacian term by the TRUE Courant number derived from
// WAKE.waveSpeed (CFL-asserted at module init). Ripples genuinely travel at
// waveSpeed, REFLECT off the arena walls and goal-cavity outlines (Neumann
// boundary mask precomputed from ARENA — outside-wall ghosts mirror their inner
// neighbor), interfere and disperse.
//
// Damping is VELOCITY-proportional (h_tt = c²∇²h − 2σ·h_t with σ = ln2 /
// WAKE.dampingHalfLife, discretized centrally): the recurrence's conjugate root
// pair has |γ|² = (1−σΔt)/(1+σΔt) for EVERY wave mode, so amplitude halves in
// dampingHalfLife while propagation speed stays c. (Multiplying the whole RHS
// by a decay factor instead — the classic cheap form — opens a Klein-Gordon
// mass gap ω₀ = √(1−d)/Δt that visibly slows long ripples; measured ~26% under
// waveSpeed, which would fail this module's own propagation contract.) The one
// mode velocity damping cannot touch is k = 0: all-positive stern deposits
// would slowly raise the mean water level forever, so the spatial mean (an
// exact k = 0 projection, invisible to every traveling mode) leaks out with the
// same half-life.
//
// The solver domain EXTENDS behind both end walls to cover the goal cavities
// (|x| < goal.width/2, halfLength ≤ |z| < halfLength + goal.depth), so wakes
// roll in through the mouth, bounce off the cavity back/side walls and roll
// back out. The public `data` buffer stays exactly gridW×gridH over the arena
// footprint with a stable identity — the client uploads it as a DataTexture —
// and is republished from the live buffer at the end of every step().
//
// Wake is PHYSICAL: total water height = waves.height(x,z,t) + wake.sample(x,z);
// buoyancy samples the sum on both ends, so server and client must run identical
// injection rules. Nothing here reads wall clocks or Math.random; time only ever
// enters via dt, loops run in fixed order, and step() allocates nothing.

import { Vector3, Quaternion } from 'three';
import { ARENA, DT, WAKE, BOATS } from './constants.js';

// ---------------------------------------------------------------------------
// Module-init grid derivation + CFL assertions (identical on server and client).
// ---------------------------------------------------------------------------

const W = WAKE.gridW;
const H = WAKE.gridH;
const CELL_X = (2 * ARENA.halfWidth) / W;   // derived from ARENA so the mapping
const CELL_Z = (2 * ARENA.halfLength) / H;  // stays exact under grid retunes

const CFL = (WAKE.waveSpeed * DT) / Math.min(CELL_X, CELL_Z);
if (!(CFL < 0.7)) {
  throw new Error(
    `shared/wake.js: CFL violated — waveSpeed·DT/cellSize = ${CFL.toFixed(3)}, must be < 0.7`
  );
}
// Von Neumann bound for the anisotropic 2D form: (c·dt)²·(1/dx² + 1/dz²) ≤ 1.
const CFL_2D = WAKE.waveSpeed * DT * Math.sqrt(1 / (CELL_X * CELL_X) + 1 / (CELL_Z * CELL_Z));
if (!(CFL_2D < 1)) {
  throw new Error(`shared/wake.js: 2D stability bound violated (${CFL_2D.toFixed(3)} ≥ 1)`);
}

// Goal cavities: extra solver rows behind each end wall (goal.depth is an exact
// multiple of the cell size with current constants; round defensively otherwise).
const CAVITY_ROWS = Math.max(0, Math.round(ARENA.goal.depth / CELL_Z));
const EXT_H = H + 2 * CAVITY_ROWS;
const Z_ORIGIN = -ARENA.halfLength - CAVITY_ROWS * CELL_Z; // z of the extended grid's low edge
const CELLS = W * EXT_H;
const ARENA_OFFSET = CAVITY_ROWS * W; // first cell of the arena window inside the extended grid

// Values below this flush to exact 0: kills float32 denormal churn and keeps
// long-settled regions bitwise-stable. 1 nm of water is far below anything
// buoyancy or the shader can perceive.
const FLUSH = 1e-9;

// Kelvin-V geometry: each side lobe sits WAKE.vHalfAngleDeg off the (backward)
// velocity axis at lateral offset width·lobeSideFrac, i.e. this far behind per
// meter of side offset.
const LOBE_BACK_PER_SIDE = 1 / Math.tan((WAKE.vHalfAngleDeg * Math.PI) / 180);

// V3 (John: boats must "actually move the water as they drive"):
//
// KELVIN_GAIN — the V2 depositRate was tuned when the field was a decay+diffuse
// blur; the V2.5 wave equation RADIATES that energy away as fast as it lands
// (a moving stamp leaves ≈ amount·radius/speed behind — ~6 cm at any speed,
// then dispersion halves it again), which is exactly why John couldn't see the
// trail. The wave-equation solver is correct; the deposit magnitude compensates
// for radiation so a 15 m/s cruise reads from the chase camera. Not a retune of
// WAKE.depositRate (imported, untouched) — a solver-side compensation factor.
const KELVIN_GAIN = 4.0;
// Hull-displacement dipole activation band: below HULL_MIN_SPEED a bobbing or
// drifting hull deposits nothing (idle water stays glassy); the dipole fades in
// linearly over HULL_FADE_SPEED so there is no pop at the threshold. This is
// deliberately far below WAKE.depositMinSpeed — displacement is what makes slow
// driving part the water before the Kelvin V even starts.
const HULL_MIN_SPEED = 1.2;   // m/s
const HULL_FADE_SPEED = 2.4;  // m/s of fade-in above HULL_MIN_SPEED
// Dipole placement in units of the boat's deposit radius: mound centered this
// far past the bow tip, trough this far past the stern. Mound and trough use
// the SAME radius so their area imbalance is exactly bowPush − sternTrough
// (net positive displacement left in the trail; the k=0 mean leak absorbs it).
const BOW_AHEAD_FRAC = 0.5;
const STERN_BEHIND_FRAC = 0.6;

// ---------------------------------------------------------------------------
// Boundary mask + neighbor tables (shared, read-only — one build per process).
// MASK: 1 = water cell, 0 = solid (outside walls / behind cavity outline).
// N?[k] holds the index of the neighbor in each direction, or k itself when the
// neighbor is solid/off-grid: the ghost mirrors the inner neighbor (Neumann),
// which is exactly what makes the walls reflective.
// ---------------------------------------------------------------------------

const MASK = new Float32Array(CELLS);
{
  const hw = ARENA.halfWidth;
  const hl = ARENA.halfLength;
  const cr = ARENA.cornerRadius;
  const mouth = ARENA.goal.width * 0.5;
  for (let j = 0; j < EXT_H; j++) {
    const z = Z_ORIGIN + (j + 0.5) * CELL_Z;
    const az = Math.abs(z);
    for (let i = 0; i < W; i++) {
      const x = -hw + (i + 0.5) * CELL_X;
      const ax = Math.abs(x);
      let wet;
      if (az < hl) {
        // Inside the arena; carve the rounded wall-wall corners (quarter-cylinder
        // ramps in collideArena — the waterline outline is a quarter circle).
        wet = ax < hw;
        if (wet && ax > hw - cr && az > hl - cr) {
          const dx = ax - (hw - cr);
          const dz = az - (hl - cr);
          wet = dx * dx + dz * dz <= cr * cr;
        }
      } else {
        // Behind an end wall: water only inside the goal cavity outline.
        wet = ax < mouth;
      }
      MASK[j * W + i] = wet ? 1 : 0;
    }
  }
}

const NL = new Int32Array(CELLS);
const NR = new Int32Array(CELLS);
const NU = new Int32Array(CELLS);
const ND = new Int32Array(CELLS);
let wetCells = 0;
for (let j = 0; j < EXT_H; j++) {
  for (let i = 0; i < W; i++) {
    const k = j * W + i;
    if (MASK[k] === 0) {
      NL[k] = k; NR[k] = k; NU[k] = k; ND[k] = k;
      continue;
    }
    wetCells++;
    NL[k] = i > 0 && MASK[k - 1] !== 0 ? k - 1 : k;
    NR[k] = i < W - 1 && MASK[k + 1] !== 0 ? k + 1 : k;
    NU[k] = j > 0 && MASK[k - W] !== 0 ? k - W : k;
    ND[k] = j < EXT_H - 1 && MASK[k + W] !== 0 ? k + W : k;
  }
}
const INV_WET = 1 / wetCells;
const SIGMA = Math.LN2 / WAKE.dampingHalfLife; // velocity-damping rate (1/s)

const _q = new Quaternion();
const _fwd = new Vector3();

export class WakeField {
  constructor() {
    this.gridW = W;
    this.gridH = H;
    // Public arena-footprint window (row-major, z-major rows: index = j·gridW + i).
    // Identity is stable — the client wraps this exact buffer in a DataTexture.
    this.data = new Float32Array(W * H);
    // Two-buffer leapfrog state over the EXTENDED domain (arena + goal cavities).
    const a = new Float32Array(CELLS);
    const b = new Float32Array(CELLS);
    this._cur = a;
    this._prev = b;
    // Persistent arena-window views (one per buffer) so publishing to `data`
    // after a step is a single allocation-free memcpy whichever buffer is live.
    this._curWin = a.subarray(ARENA_OFFSET, ARENA_OFFSET + W * H);
    this._prevWin = b.subarray(ARENA_OFFSET, ARENA_OFFSET + W * H);
    this._halfW = ARENA.halfWidth;
    this._invCellX = 1 / CELL_X;
    this._invCellZ = 1 / CELL_Z;
    this._mean = 0; // spatial mean over wet cells, refreshed every sub-step
  }

  clear() {
    this._cur.fill(0);
    this._prev.fill(0);
    this.data.fill(0);
    this._mean = 0;
  }

  // --- V4 replay support: complete solver-state capture ---------------------
  // The ENTIRE evolving state of the solver is the two leapfrog sheets over the
  // extended domain plus the k = 0 mean accumulator — everything else (mask,
  // neighbor tables, cell metrics) is immutable module data shared by every
  // instance. snapshotInto/restoreFrom copy exactly that, so a restored field
  // re-steps bit-identically to the original from the captured moment. `data`
  // is derived (the arena window republished after every step) and is rebuilt
  // on restore. No behavior change to the solver; no allocation here — buffers
  // come from makeSnapshotBuffer(), allocated once by the caller.

  static makeSnapshotBuffer() {
    return { cur: new Float32Array(CELLS), prev: new Float32Array(CELLS), mean: 0 };
  }

  snapshotInto(target) {
    if (target.cur.length !== CELLS || target.prev.length !== CELLS) {
      throw new Error('wake.snapshotInto: size mismatch — use WakeField.makeSnapshotBuffer()');
    }
    target.cur.set(this._cur);
    target.prev.set(this._prev);
    target.mean = this._mean;
    return target;
  }

  restoreFrom(source) {
    if (source.cur.length !== CELLS || source.prev.length !== CELLS) {
      throw new Error('wake.restoreFrom: size mismatch — use WakeField.makeSnapshotBuffer()');
    }
    this._cur.set(source.cur);
    this._prev.set(source.prev);
    this._mean = source.mean;
    this.data.set(this._curWin); // republish the arena window from the restored sheet
    return this;
  }

  // Height injection: stamp a cosine-falloff bump (full `amount` at the center,
  // 0 at `radius`) into BOTH leapfrog sheets — a pure displacement with zero
  // initial field velocity, the classic pebble-drop initial condition. A one-
  // sheet stamp would be a velocity impulse instead, and the 2D wave equation
  // answers those with a heavy ringing tail at the source; the displacement
  // form radiates a clean expanding ring. Cells clamp to ±WAKE.maxHeight so
  // stacked injections saturate instead of exploding; solid cells never accept
  // energy.
  inject(x, z, amount, radius) {
    if (!(radius > 0) || amount === 0) return;
    if (!Number.isFinite(x) || !Number.isFinite(z) || !Number.isFinite(amount)) return;
    const cur = this._cur;
    const prev = this._prev;
    const gx = (x + this._halfW) * this._invCellX - 0.5;
    const gz = (z - Z_ORIGIN) * this._invCellZ - 0.5;
    const ri = radius * this._invCellX;
    const rj = radius * this._invCellZ;
    const i0 = Math.max(0, Math.ceil(gx - ri));
    const i1 = Math.min(W - 1, Math.floor(gx + ri));
    const j0 = Math.max(0, Math.ceil(gz - rj));
    const j1 = Math.min(EXT_H - 1, Math.floor(gz + rj));
    const invR = 1 / radius;
    const max = WAKE.maxHeight;
    for (let j = j0; j <= j1; j++) {
      const dz = (j - gz) * CELL_Z;
      const base = j * W;
      for (let i = i0; i <= i1; i++) {
        const k = base + i;
        if (MASK[k] === 0) continue;
        const dx = (i - gx) * CELL_X;
        const r = Math.sqrt(dx * dx + dz * dz) * invR;
        if (r >= 1) continue;
        const bump = amount * 0.5 * (1 + Math.cos(Math.PI * r));
        let v = cur[k] + bump;
        if (v > max) v = max;
        else if (v < -max) v = -max;
        cur[k] = v;
        let p = prev[k] + bump;
        if (p > max) p = max;
        else if (p < -max) p = -max;
        prev[k] = p;
      }
    }
  }

  // Pre-V2 name kept as a straight alias — every legacy call site is an inject.
  deposit(x, z, amount, radius) {
    this.inject(x, z, amount, radius);
  }

  // Bilinear height off the live sheet (goal cavities included); fades across the
  // half-cell margin and is 0 outside the extended grid / behind solid cells.
  sample(x, z) {
    const gx = (x + this._halfW) * this._invCellX - 0.5;
    const gz = (z - Z_ORIGIN) * this._invCellZ - 0.5;
    if (gx <= -1 || gx >= W || gz <= -1 || gz >= EXT_H) return 0;
    const i0 = Math.floor(gx), j0 = Math.floor(gz);
    const i1 = i0 + 1, j1 = j0 + 1;
    const fx = gx - i0, fz = gz - j0;
    const d = this._cur;
    const in0 = i0 >= 0, in1 = i1 < W, jn0 = j0 >= 0, jn1 = j1 < EXT_H;
    const h00 = in0 && jn0 ? d[j0 * W + i0] : 0;
    const h10 = in1 && jn0 ? d[j0 * W + i1] : 0;
    const h01 = in0 && jn1 ? d[j1 * W + i0] : 0;
    const h11 = in1 && jn1 ? d[j1 * W + i1] : 0;
    return (h00 * (1 - fx) + h10 * fx) * (1 - fz) + (h01 * (1 - fx) + h11 * fx) * fz;
  }

  // Analytic gradient of the bilinear surface: out2 = [dH/dx, dH/dz]. Zero outside.
  gradient(x, z, out2 = [0, 0]) {
    const gx = (x + this._halfW) * this._invCellX - 0.5;
    const gz = (z - Z_ORIGIN) * this._invCellZ - 0.5;
    if (gx <= -1 || gx >= W || gz <= -1 || gz >= EXT_H) {
      out2[0] = 0; out2[1] = 0;
      return out2;
    }
    const i0 = Math.floor(gx), j0 = Math.floor(gz);
    const i1 = i0 + 1, j1 = j0 + 1;
    const fx = gx - i0, fz = gz - j0;
    const d = this._cur;
    const in0 = i0 >= 0, in1 = i1 < W, jn0 = j0 >= 0, jn1 = j1 < EXT_H;
    const h00 = in0 && jn0 ? d[j0 * W + i0] : 0;
    const h10 = in1 && jn0 ? d[j0 * W + i1] : 0;
    const h01 = in0 && jn1 ? d[j1 * W + i0] : 0;
    const h11 = in1 && jn1 ? d[j1 * W + i1] : 0;
    out2[0] = ((h10 - h00) * (1 - fz) + (h11 - h01) * fz) * this._invCellX;
    out2[1] = ((h01 - h00) * (1 - fx) + (h11 - h10) * fx) * this._invCellZ;
    return out2;
  }

  // Advance the wave equation. The solver step is the fixed sim tick DT; larger
  // dt (client frame stall) subdivides into equal sub-steps so the Courant number
  // never exceeds the asserted bound. Zero allocation: the previous sheet is
  // overwritten in place as the next one, then the references swap.
  step(dt) {
    if (!(dt > 0)) return;
    const n = dt > DT * 1.000001 ? Math.ceil(dt / DT - 1e-9) : 1;
    const h = dt / n;
    // Central discretization of −2σ·h_t: next·(1+σh) = 2·cur − prev·(1−σh) + lap.
    const sh = SIGMA * h;
    const A = 1 / (1 + sh);
    const B = 1 - sh;
    const cx = WAKE.waveSpeed * h * this._invCellX;
    const cz = WAKE.waveSpeed * h * this._invCellZ;
    const kx = cx * cx;
    const kz = cz * cz;
    // k = 0 leak: drain the (traveling-mode-invisible) spatial mean with the
    // same half-life, using the mean measured on the previous sub-step.
    const dcLeak = 1 - Math.pow(2, -h / WAKE.dampingHalfLife);
    for (let s = 0; s < n; s++) this._substep(A, B, kx, kz, dcLeak);
    this.data.set(this._curWin); // republish the arena window for the DataTexture
  }

  _substep(A, B, kx, kz, dcLeak) {
    const cur = this._cur;
    const prev = this._prev;
    const next = prev; // prev[k] is read before next[k] is written at the same k
    const dc = this._mean * dcLeak;
    let sum = 0;
    for (let k = 0; k < CELLS; k++) {
      const c = cur[k];
      let v = MASK[k] * (A * (
        2 * c - B * prev[k]
        + kx * (cur[NL[k]] + cur[NR[k]] - 2 * c)
        + kz * (cur[NU[k]] + cur[ND[k]] - 2 * c)
      ) - dc);
      if (!(v > FLUSH || v < -FLUSH)) v = 0;
      next[k] = v;
      sum += v;
    }
    this._mean = sum * INV_WET;
    this._prev = cur;
    this._cur = next;
    const w = this._prevWin;
    this._prevWin = this._curWin;
    this._curWin = w;
  }

  // Boat → water coupling, only while riding the water. Two mechanisms (V3):
  //
  // (1) HULL DISPLACEMENT (V3 §1 — WAKE.bowPush / WAKE.sternTrough): a moving
  //     pressure dipole. The hull shoulders water up into a positive mound just
  //     ahead of the bow and drags a matching trough just behind the stern —
  //     both ∝ distance advanced this step (coef·speed·dt), seated on the HULL
  //     axis (the hull parts water even when drifting sideways off the velocity
  //     axis). Active from HULL_MIN_SPEED so plain driving visibly moves water
  //     long before the Kelvin V engages; the dipole travels with the boat and,
  //     above waveSpeed, continuously sheds its own bow-wave pattern.
  //
  // (2) KELVIN-V STERN INJECTION ∝ speed (V2 §4, magnitude ×KELVIN_GAIN in V3):
  //     two lobes offset ±width·lobeSideFrac laterally, seated vHalfAngleDeg
  //     off the backward VELOCITY axis, plus centerFrac turbulence straight
  //     behind the stern. The moving injections at boat speed > waveSpeed then
  //     paint the familiar V interference pattern on their own — that part is
  //     real wave physics.
  //
  // Deterministic: fixed-order injections, no randomness, no allocation. All
  // amounts pass through inject(), which clamps cells to ±WAKE.maxHeight.
  depositBoatWake(boatState, dt) {
    if (boatState.surface !== 'water') return;
    const body = boatState.body;
    const v = body.vel;
    const speed = Math.sqrt(v.x * v.x + v.y * v.y + v.z * v.z);
    const vh = Math.sqrt(v.x * v.x + v.z * v.z); // horizontal advance rate
    if (vh <= HULL_MIN_SPEED && speed <= WAKE.depositMinSpeed) return;
    const stats = BOATS[boatState.type];
    _q.set(body.quat.x, body.quat.y, body.quat.z, body.quat.w);
    _fwd.set(0, 0, 1).applyQuaternion(_q);
    const halfLen = stats.hitbox[0] * 0.5;
    const radius = stats.hitbox[1] * WAKE.radiusScale;
    // Per-hull wake character (John): jetski 0.55 < pontoon 0.85 < speedboat 1.15 < yacht 1.5.
    const wf = stats.wakeFactor || 1;

    // --- (1) hull displacement dipole, along the horizontal hull axis ---
    // Scaled by the HORIZONTAL advance (vh, not 3D speed): a hull heaving in
    // place displaces nothing fore/aft — landings get their own ring injection.
    let fx = _fwd.x;
    let fz = _fwd.z;
    const fh = Math.sqrt(fx * fx + fz * fz);
    if (vh > HULL_MIN_SPEED && fh > 1e-6) {
      fx /= fh;
      fz /= fh;
      const ramp = Math.min((vh - HULL_MIN_SPEED) / HULL_FADE_SPEED, 1);
      const adv = vh * dt * ramp; // meters advanced this step (fade-ramped)
      const bowOff = halfLen + radius * BOW_AHEAD_FRAC;
      const aftOff = halfLen + radius * STERN_BEHIND_FRAC;
      this.inject(body.pos.x + fx * bowOff, body.pos.z + fz * bowOff, WAKE.bowPush * adv * wf, radius);
      this.inject(body.pos.x - fx * aftOff, body.pos.z - fz * aftOff, -WAKE.sternTrough * adv * wf, radius);
    }

    // --- (2) Kelvin V + stern churn (gates identical to V2) ---
    if (speed <= WAKE.depositMinSpeed) return;
    if (vh < 1e-6) return;
    const sternX = body.pos.x - _fwd.x * halfLen;
    const sternZ = body.pos.z - _fwd.z * halfLen;
    const bx = -v.x / vh;                       // backward along the velocity axis
    const bz = -v.z / vh;
    const side = stats.hitbox[1] * WAKE.lobeSideFrac;
    const lx = sternX + bx * (side * LOBE_BACK_PER_SIDE); // lobe row anchor
    const lz = sternZ + bz * (side * LOBE_BACK_PER_SIDE);
    const px = -bz;                             // lateral unit vector
    const pz = bx;
    const total = KELVIN_GAIN * WAKE.depositRate * speed * dt * wf;
    const lobe = total / (2 + WAKE.centerFrac); // 2 lobes + centerFrac·lobe = total
    this.inject(lx + px * side, lz + pz * side, lobe, radius);
    this.inject(lx - px * side, lz - pz * side, lobe, radius);
    this.inject(sternX, sternZ, lobe * WAKE.centerFrac, radius);
  }
}
