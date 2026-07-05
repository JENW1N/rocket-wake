// Rocket Wake — shared rigid-body physics (DESIGN.md §2).
// Bodies are plain serializable objects; math is three.js. Deterministic (no wall
// clock, no Math.random) and allocation-free in steady state: every hot function
// works out of module-scope temporaries, and the contact objects returned by the
// collide* functions are REUSED on the next call to the same function — copy the
// fields out if you need to keep them across calls.

import { Vector3, Quaternion } from 'three';
import { ARENA, BALL, DT } from './constants.js';

function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }

const _NO_OPTS = Object.freeze({}); // shared default: keeps hot paths allocation-free

// ---------------------------------------------------------------------------
// Body factory
// ---------------------------------------------------------------------------

// inertiaDiag: body-space diagonal inertia tensor, as {x,y,z} or [x,y,z].
export function makeBody(mass, inertiaDiag) {
  const ix = Array.isArray(inertiaDiag) ? inertiaDiag[0] : inertiaDiag.x;
  const iy = Array.isArray(inertiaDiag) ? inertiaDiag[1] : inertiaDiag.y;
  const iz = Array.isArray(inertiaDiag) ? inertiaDiag[2] : inertiaDiag.z;
  return {
    pos: { x: 0, y: 0, z: 0 },
    vel: { x: 0, y: 0, z: 0 },
    quat: { x: 0, y: 0, z: 0, w: 1 },
    angVel: { x: 0, y: 0, z: 0 },        // world space, rad/s
    mass,
    invMass: mass > 0 ? 1 / mass : 0,
    inertia: { x: ix, y: iy, z: iz },
    invInertia: {
      x: ix > 0 ? 1 / ix : 0,
      y: iy > 0 ? 1 / iy : 0,
      z: iz > 0 ? 1 / iz : 0
    }
  };
}

// ---------------------------------------------------------------------------
// Integrator
// ---------------------------------------------------------------------------

// Symplectic Euler: forces have already been folded into vel/angVel by the caller,
// so this advances pos from vel and quat from angVel, then renormalizes the quat.
// Quaternion derivative: q̇ = ½·(ω_world as pure quat) ⊗ q.
export function integrateBody(body, dt) {
  const p = body.pos, v = body.vel;
  p.x += v.x * dt; p.y += v.y * dt; p.z += v.z * dt;

  const q = body.quat, w = body.angVel;
  const hx = w.x * 0.5 * dt, hy = w.y * 0.5 * dt, hz = w.z * 0.5 * dt;
  const qx = q.x, qy = q.y, qz = q.z, qw = q.w;
  q.x += hx * qw + hy * qz - hz * qy;
  q.y += hy * qw + hz * qx - hx * qz;
  q.z += hz * qw + hx * qy - hy * qx;
  q.w += -hx * qx - hy * qy - hz * qz;

  const len = Math.sqrt(q.x * q.x + q.y * q.y + q.z * q.z + q.w * q.w);
  if (len > 1e-12) {
    const inv = 1 / len;
    q.x *= inv; q.y *= inv; q.z *= inv; q.w *= inv;
  } else {
    q.x = 0; q.y = 0; q.z = 0; q.w = 1;
  }
  return body;
}

// ---------------------------------------------------------------------------
// Impulses & transforms
// ---------------------------------------------------------------------------

const _aiT = new Vector3();
const _aiQ = new Quaternion();

// World-space impulse (N·s) applied at a world-space point. Angular response goes
// through the body-space diagonal inertia: rotate torque into body frame, scale by
// invInertia, rotate back (equivalent to the world-space inertia tensor R·I⁻¹·Rᵀ).
export function applyImpulse(body, impulse, point) {
  const im = body.invMass;
  if (im === 0) return body; // static body
  body.vel.x += impulse.x * im;
  body.vel.y += impulse.y * im;
  body.vel.z += impulse.z * im;

  const rx = point.x - body.pos.x;
  const ry = point.y - body.pos.y;
  const rz = point.z - body.pos.z;
  _aiT.set(
    ry * impulse.z - rz * impulse.y,
    rz * impulse.x - rx * impulse.z,
    rx * impulse.y - ry * impulse.x
  );
  const q = body.quat;
  _aiQ.set(q.x, q.y, q.z, q.w);
  _aiT.applyQuaternion(_aiQ.conjugate());   // world → body
  _aiT.x *= body.invInertia.x;
  _aiT.y *= body.invInertia.y;
  _aiT.z *= body.invInertia.z;
  _aiT.applyQuaternion(_aiQ.conjugate());   // back to q: body → world
  body.angVel.x += _aiT.x;
  body.angVel.y += _aiT.y;
  body.angVel.z += _aiT.z;
  return body;
}

const _xfQ = new Quaternion();

// Body-local point → world. out must be a Vector3; returns out.
export function localToWorld(body, localVec, out) {
  const q = body.quat;
  _xfQ.set(q.x, q.y, q.z, q.w);
  out.set(localVec.x, localVec.y, localVec.z).applyQuaternion(_xfQ);
  out.x += body.pos.x;
  out.y += body.pos.y;
  out.z += body.pos.z;
  return out;
}

// World direction → body-local (rotation only, no translation). Returns out.
export function worldDirToLocal(body, worldVec, out) {
  const q = body.quat;
  _xfQ.set(q.x, q.y, q.z, q.w).conjugate();
  out.set(worldVec.x, worldVec.y, worldVec.z).applyQuaternion(_xfQ);
  return out;
}

// Rotation-matrix columns straight from the quaternion (cheaper than 3× applyQuaternion).
function _setAxesFromQuat(q, right, up, forward) {
  const x = q.x, y = q.y, z = q.z, w = q.w;
  const x2 = x + x, y2 = y + y, z2 = z + z;
  const xx = x * x2, xy = x * y2, xz = x * z2;
  const yy = y * y2, yz = y * z2, zz = z * z2;
  const wx = w * x2, wy = w * y2, wz = w * z2;
  right.set(1 - (yy + zz), xy + wz, xz - wy);
  up.set(xy - wz, 1 - (xx + zz), yz + wx);
  forward.set(xz + wy, yz - wx, 1 - (xx + yy));
}

const _axesOut = { forward: new Vector3(), up: new Vector3(), right: new Vector3() };

// World-space unit axes; forward = body-local +Z, up = +Y, right = +X.
// Default `out` is a shared module object — valid until the next bodyAxes call.
export function bodyAxes(body, out = _axesOut) {
  _setAxesFromQuat(body.quat, out.right, out.up, out.forward);
  return out;
}

export function clampSpeed(body, maxLinear, maxAngular) {
  const v = body.vel;
  if (maxLinear > 0) {
    const v2 = v.x * v.x + v.y * v.y + v.z * v.z;
    if (v2 > maxLinear * maxLinear) {
      const s = maxLinear / Math.sqrt(v2);
      v.x *= s; v.y *= s; v.z *= s;
    }
  }
  const w = body.angVel;
  if (maxAngular > 0) {
    const w2 = w.x * w.x + w.y * w.y + w.z * w.z;
    if (w2 > maxAngular * maxAngular) {
      const s = maxAngular / Math.sqrt(w2);
      w.x *= s; w.y *= s; w.z *= s;
    }
  }
  return body;
}

// ---------------------------------------------------------------------------
// Contact impulse helpers
// ---------------------------------------------------------------------------

const _kV = new Vector3();
const _kQ = new Quaternion();

// Angular part of the effective-mass denominator: n · ((I⁻¹(r × n)) × r).
function _angK(body, rx, ry, rz, nx, ny, nz) {
  _kV.set(ry * nz - rz * ny, rz * nx - rx * nz, rx * ny - ry * nx); // r × n
  const q = body.quat;
  _kQ.set(q.x, q.y, q.z, q.w);
  _kV.applyQuaternion(_kQ.conjugate());
  _kV.x *= body.invInertia.x;
  _kV.y *= body.invInertia.y;
  _kV.z *= body.invInertia.z;
  _kV.applyQuaternion(_kQ.conjugate());
  return (_kV.y * rz - _kV.z * ry) * nx
       + (_kV.z * rx - _kV.x * rz) * ny
       + (_kV.x * ry - _kV.y * rx) * nz;
}

const _ciImp = new Vector3();
const _ciPt = new Vector3();

// Normal impulse between two bodies at world point p with normal n (A → B).
// scaleB multiplies only B's share of the impulse (BALL.hitElasticity game feel —
// intentionally non-conservative). Returns the impulse magnitude j (0 if separating).
function _contactImpulse(bodyA, bodyB, nx, ny, nz, px, py, pz, restitution, scaleB) {
  const rAx = px - bodyA.pos.x, rAy = py - bodyA.pos.y, rAz = pz - bodyA.pos.z;
  const rBx = px - bodyB.pos.x, rBy = py - bodyB.pos.y, rBz = pz - bodyB.pos.z;
  const wA = bodyA.angVel, wB = bodyB.angVel;
  // vRel = (vB + ωB×rB) − (vA + ωA×rA)
  const vrx = bodyB.vel.x + (wB.y * rBz - wB.z * rBy) - bodyA.vel.x - (wA.y * rAz - wA.z * rAy);
  const vry = bodyB.vel.y + (wB.z * rBx - wB.x * rBz) - bodyA.vel.y - (wA.z * rAx - wA.x * rAz);
  const vrz = bodyB.vel.z + (wB.x * rBy - wB.y * rBx) - bodyA.vel.z - (wA.x * rAy - wA.y * rAx);
  const vn = vrx * nx + vry * ny + vrz * nz;
  if (vn >= 0) return 0; // already separating

  const K = bodyA.invMass + bodyB.invMass
    + _angK(bodyA, rAx, rAy, rAz, nx, ny, nz)
    + _angK(bodyB, rBx, rBy, rBz, nx, ny, nz);
  if (K <= 1e-12) return 0;

  const j = -(1 + restitution) * vn / K;
  _ciPt.set(px, py, pz);
  _ciImp.set(nx * j * scaleB, ny * j * scaleB, nz * j * scaleB);
  applyImpulse(bodyB, _ciImp, _ciPt);
  _ciImp.set(-nx * j, -ny * j, -nz * j);
  applyImpulse(bodyA, _ciImp, _ciPt);
  return j;
}

// ---------------------------------------------------------------------------
// OBB ↔ sphere (boat ↔ ball)
// ---------------------------------------------------------------------------

const _osQ = new Quaternion();
const _osLp = new Vector3();
const _osN = new Vector3();
const _osCp = new Vector3();
const _sphereOut = { normal: new Vector3(), depth: 0, point: new Vector3() };

// V3 CCD (John round 2 — "boats noclip through the ball"): fixed substep count so
// fast hulls test the narrow phase 4× across the tick instead of once at the end.
// Deterministic by construction — no adaptive stepping, no randomness.
const CCD_SUBSTEPS = 4;

// OBB↔sphere narrow phase at EXPLICIT world positions, so the CCD sweep can probe
// rewound mid-tick configurations without touching the bodies. Boat orientation is
// always the current quat (the sweep is positional-only, per the V3 contract).
// On hit: returns penetration depth ≥ 0 and fills _osN (world normal, boat → ball)
// and _osCp (deepest OBB surface point, world). Returns -1 when separated.
function _obbSphereTest(boatBody, hx, hy, hz, bpx, bpy, bpz, spx, spy, spz, ballRadius) {
  const q = boatBody.quat;
  _osQ.set(q.x, q.y, q.z, q.w);
  _osLp.set(spx - bpx, spy - bpy, spz - bpz)
    .applyQuaternion(_osQ.conjugate()); // _osQ is now q⁻¹

  let cx = clamp(_osLp.x, -hx, hx);
  let cy = clamp(_osLp.y, -hy, hy);
  let cz = clamp(_osLp.z, -hz, hz);
  const dx = _osLp.x - cx, dy = _osLp.y - cy, dz = _osLp.z - cz;
  const d2 = dx * dx + dy * dy + dz * dz;

  let depth, nx, ny, nz;
  if (d2 > 1e-12) {
    // Ball center outside the box.
    if (d2 >= ballRadius * ballRadius) return -1;
    const d = Math.sqrt(d2);
    depth = ballRadius - d;
    const inv = 1 / d;
    nx = dx * inv; ny = dy * inv; nz = dz * inv;
  } else {
    // Center inside the box: push out through the nearest face.
    const fx = hx - Math.abs(_osLp.x);
    const fy = hy - Math.abs(_osLp.y);
    const fz = hz - Math.abs(_osLp.z);
    if (fx <= fy && fx <= fz) {
      nx = _osLp.x >= 0 ? 1 : -1; ny = 0; nz = 0;
      depth = ballRadius + fx; cx = nx * hx;
    } else if (fy <= fz) {
      nx = 0; ny = _osLp.y >= 0 ? 1 : -1; nz = 0;
      depth = ballRadius + fy; cy = ny * hy;
    } else {
      nx = 0; ny = 0; nz = _osLp.z >= 0 ? 1 : -1;
      depth = ballRadius + fz; cz = nz * hz;
    }
  }

  _osQ.conjugate(); // back to boat orientation
  _osN.set(nx, ny, nz).applyQuaternion(_osQ);
  _osCp.set(cx, cy, cz).applyQuaternion(_osQ);
  _osCp.x += bpx;
  _osCp.y += bpy;
  _osCp.z += bpz;
  return depth;
}

// halfExtents: boat-local half sizes {x,y,z}. Returns null or the (reused) contact
// { normal, depth, point } — normal points boat → ball, point is the deepest surface
// point on the OBB, all world space. Resolves both bodies unless opts.resolve === false.
//
// V3 CCD: when the boat↔ball relative speed exceeds ccdMinSpeed, the narrow phase
// sweeps CCD_SUBSTEPS positional substeps across the last tick (earliest first) and
// resolves at the FIRST touching configuration — a hull can no longer cross the ball
// (or reach its far side, flipping the push-out normal) between two 60 Hz tests.
//
// V3 spin: contact friction from the tangential slip at the contact point spins the
// ball up (hollow-sphere inertia via ballBody.invInertia) and drags it along the
// swipe — a side swipe leaves visible sidespin for Magnus to curve.
//
// opts: { resolve, restitution=BALL.restitution, hitElasticity=BALL.hitElasticity,
//         carryFactor=BALL.carryFactor, loftCarry=BALL.loftCarry,
//         spinPickup=BALL.spinPickup, maxSpin=BALL.maxSpin,
//         ccdMinSpeed=BALL.ccdMinSpeed, dt=DT }.
//
// V4 ball modes: a resolved mode-params object (ballSim getBallParams(mode) —
// frozen { ...BALL, ...BALL_MODES[mode] }) can be passed DIRECTLY as opts: every
// tunable above is read via `opts.X ?? BALL.X`, extra keys are ignored, and the
// absent `resolve` key means "resolve" (only an explicit false skips it). Defaults
// remain the BALL base (beach) for backward compat when opts are omitted.
export function collideOBBSphere(boatBody, halfExtents, ballBody, ballRadius, opts = _NO_OPTS, fresh = true) {
  const hx = halfExtents.x, hy = halfExtents.y, hz = halfExtents.z;
  const bp = boatBody.pos, sp = ballBody.pos;
  const bv = boatBody.vel, sv = ballBody.vel;

  let depth;
  let back = 0; // seconds to rewind to the first-touch substep (0 ⇒ discrete path)
  const rvx = sv.x - bv.x, rvy = sv.y - bv.y, rvz = sv.z - bv.z;
  const ccdMin = opts.ccdMinSpeed ?? BALL.ccdMinSpeed;
  if (rvx * rvx + rvy * rvy + rvz * rvz > ccdMin * ccdMin) {
    // Swept: probe fractions 1/4, 2/4, 3/4, 4/4 of the tick (rewinding both bodies
    // along their own velocities reconstructs the RELATIVE configuration exactly —
    // symplectic Euler advanced pos with the post-force velocity). k = CCD_SUBSTEPS
    // is the current configuration, so the discrete result is the fallback.
    const dt = opts.dt ?? DT;
    depth = -1;
    for (let k = 1; k <= CCD_SUBSTEPS; k++) {
      const rb = (dt * (CCD_SUBSTEPS - k)) / CCD_SUBSTEPS;
      depth = _obbSphereTest(boatBody, hx, hy, hz,
        bp.x - bv.x * rb, bp.y - bv.y * rb, bp.z - bv.z * rb,
        sp.x - sv.x * rb, sp.y - sv.y * rb, sp.z - sv.z * rb, ballRadius);
      if (depth >= 0) { back = rb; break; }
    }
  } else {
    depth = _obbSphereTest(boatBody, hx, hy, hz,
      bp.x, bp.y, bp.z, sp.x, sp.y, sp.z, ballRadius);
  }
  if (depth < 0) return null;

  _sphereOut.normal.copy(_osN);
  _sphereOut.depth = depth;
  _sphereOut.point.copy(_osCp);

  if (opts.resolve !== false) {
    // Boat↔ball contact uses its OWN restitution — the wall bounciness made
    // every touch a launch (RL car-ball contact is barely elastic).
    const e = opts.touchRestitution ?? BALL.touchRestitution;
    const elast = opts.hitElasticity ?? BALL.hitElasticity;
    const carry = opts.carryFactor ?? BALL.carryFactor;
    const loft = opts.loftCarry ?? BALL.loftCarry;

    // CCD hit: rewind both bodies to the first-touch configuration, resolve there,
    // then re-advance the remainder of the tick with the post-impulse velocities
    // (they separate, so the re-advance cannot re-penetrate).
    if (back > 0) {
      bp.x -= bv.x * back; bp.y -= bv.y * back; bp.z -= bv.z * back;
      sp.x -= sv.x * back; sp.y -= sv.y * back; sp.z -= sv.z * back;
    }

    // Positional split, weighted by inverse mass.
    const wSum = boatBody.invMass + ballBody.invMass;
    if (wSum > 0) {
      const sA = depth * boatBody.invMass / wSum;
      const sB = depth * ballBody.invMass / wSum;
      boatBody.pos.x -= _osN.x * sA; boatBody.pos.y -= _osN.y * sA; boatBody.pos.z -= _osN.z * sA;
      ballBody.pos.x += _osN.x * sB; ballBody.pos.y += _osN.y * sB; ballBody.pos.z += _osN.z * sB;
    }

    // V7.4 RL-canon touch model (research: smish.dev ball_simulation_3 +
    // RLUtilities). Two parts, exactly like Rocket League:
    //   1) the ENGINE contact is (near-)inelastic — soccer touchRestitution
    //      ≈ 0, so the ball never bounces off the hull on its own;
    //   2) a BALL-ONLY extra impulse m·|Δv|·s(|Δv|)·n̂ supplies the launch,
    //      where n̂ is boat→ball with its VERTICAL flattened ×0.35 and the
    //      forward component reduced ×0.35. Soft rolling touches push the
    //      ball flat and gently (dribbles stay seated); fast closing hits
    //      still explode off the hull. Newton's 3rd law is intentionally
    //      violated (the boat feels nothing) — that's canon.
    const _apx = sv.x - bv.x, _apy = sv.y - bv.y, _apz = sv.z - bv.z;
    const approach = -(_apx * _osN.x + _apy * _osN.y + _apz * _osN.z);
    let powerT = (approach - 3) / (14 - 3);   // deck-grip fade only (below)
    if (powerT < 0) powerT = 0; else if (powerT > 1) powerT = 1;
    powerT = powerT * powerT * (3 - 2 * powerT);   // smoothstep

    const j = _contactImpulse(
      boatBody, ballBody,
      _osN.x, _osN.y, _osN.z,
      _osCp.x, _osCp.y, _osCp.z,
      e, elast
    );
    if (j > 0) {
      // V3 spin pickup (John round 2: "no spin off side hits"): Coulomb friction at
      // the contact, from the tangential slip of the ball surface vs the boat
      // surface. Applied to the BALL only (applyImpulse at the contact point, so the
      // hollow-sphere invInertia shapes the ω response) — the boat's handling stays
      // undisturbed by ball scrapes, the same asymmetry as hitElasticity/carry.
      const mu = opts.spinPickup ?? BALL.spinPickup;
      if (mu > 0) {
        const wA = boatBody.angVel, wB = ballBody.angVel;
        const rAx = _osCp.x - bp.x, rAy = _osCp.y - bp.y, rAz = _osCp.z - bp.z;
        const rBx = _osCp.x - sp.x, rBy = _osCp.y - sp.y, rBz = _osCp.z - sp.z;
        // Surface-point relative velocity ball − boat (post normal impulse: the
        // normal part is already resolved, what remains on the tangent is slip).
        const vrx = sv.x + (wB.y * rBz - wB.z * rBy) - bv.x - (wA.y * rAz - wA.z * rAy);
        const vry = sv.y + (wB.z * rBx - wB.x * rBz) - bv.y - (wA.z * rAx - wA.x * rAz);
        const vrz = sv.z + (wB.x * rBy - wB.y * rBx) - bv.z - (wA.x * rAy - wA.y * rAx);
        const vn = vrx * _osN.x + vry * _osN.y + vrz * _osN.z;
        const vtx = vrx - vn * _osN.x;
        const vty = vry - vn * _osN.y;
        const vtz = vrz - vn * _osN.z;
        const slip2 = vtx * vtx + vty * vty + vtz * vtz;
        if (slip2 > 1e-12) {
          const slip = Math.sqrt(slip2);
          const inv = 1 / slip;
          const tx = vtx * inv, ty = vty * inv, tz = vtz * inv;
          // Full-stick impulse against the ball-side effective mass along t̂ (for a
          // hollow sphere kt = invMass·(1 + 3/2) ⇒ j_t = 0.4·m·slip), Coulomb-capped
          // by spinPickup · normal impulse — grazes with no bite pick up no spin.
          const kt = ballBody.invMass + _angK(ballBody, rBx, rBy, rBz, tx, ty, tz);
          const jt = Math.min(slip / kt, mu * j);
          _ciImp.set(-tx * jt, -ty * jt, -tz * jt);
          _ciPt.set(_osCp.x, _osCp.y, _osCp.z);
          applyImpulse(ballBody, _ciImp, _ciPt); // tangential kick + spin together
          const wMax = opts.maxSpin ?? BALL.maxSpin;
          const w2 = wB.x * wB.x + wB.y * wB.y + wB.z * wB.z;
          if (w2 > wMax * wMax) {
            const s = wMax / Math.sqrt(w2);
            wB.x *= s; wB.y *= s; wB.z *= s;
          }
        }
      }
      // Psyonix-style extra impulse (V7.4): ball-only, flattened, speed-scaled.
      // RL's s(|Δv|) table converted from uu/s to m/s (÷50):
      // 0–10 → 0.65, 46 → 0.55, 92 → 0.30.
      // Fresh contacts only (RL fires this on contact-added, NOT every tick of
      // a continuous touch — continuous application ejects a riding ball).
      let psy = fresh ? (opts.psyonix ?? BALL.psyonix) : 0;
      // Deck cushion: a slow-to-medium landing on TOP of the hull is a catch,
      // not a shot — soften the pop so the deck actually receives it. Fast
      // closings (flicks, power hits) keep the full launch.
      if (psy > 0 && _osN.y > 0.6) {
        const dvm = Math.sqrt(_apx * _apx + _apy * _apy + _apz * _apz);
        if (dvm < 12) {
          const t = Math.max(0, (dvm - 6) / 6); // <6 m/s: a pure catch, zero pop
          psy *= t * t;                         // 6→12 m/s: ramp to full flick power
        }
      }
      if (psy > 0) {
        const dvMag = Math.sqrt(_apx * _apx + _apy * _apy + _apz * _apz);
        if (dvMag > 0.05) {
          let sc;
          if (dvMag <= 10) sc = 0.65;
          else if (dvMag <= 46) sc = 0.65 - 0.10 * ((dvMag - 10) / 36);
          else if (dvMag <= 92) sc = 0.55 - 0.25 * ((dvMag - 46) / 46);
          else sc = 0.30;
          const q = boatBody.quat; // boat forward axis (+z) in world space
          const fx = 2 * (q.x * q.z + q.w * q.y);
          const fy = 2 * (q.y * q.z - q.w * q.x);
          const fz = 1 - 2 * (q.x * q.x + q.y * q.y);
          let nx = sp.x - bp.x;
          let ny = (sp.y - bp.y) * 0.35;
          let nz = sp.z - bp.z;
          const fd = (nx * fx + ny * fy + nz * fz) * 0.35;
          nx -= fd * fx; ny -= fd * fy; nz -= fd * fz;
          const nl = Math.sqrt(nx * nx + ny * ny + nz * nz);
          if (nl > 1e-6) {
            const k = (dvMag * sc * psy) / nl;
            ballBody.vel.x += nx * k;
            ballBody.vel.y += ny * k;
            ballBody.vel.z += nz * k;
          }
        }
      }
    }

    // V7.3 deck ride (John: "catch the ball on my boat and dribble it"): a soft
    // TOP-side contact grips — the ball's horizontal velocity blends toward the
    // hull's each contact tick, so it rides the deck instead of the boat sliding
    // out from underneath. Fades with powerT: real hits stay pure impulse physics.
    const grip = (opts.deckGrip ?? BALL.deckGrip) * (1 - powerT);
    if (grip > 0 && _osN.y > 0.35) {
      ballBody.vel.x += (boatBody.vel.x - ballBody.vel.x) * grip;
      ballBody.vel.z += (boatBody.vel.z - ballBody.vel.z) * grip;
    }

    if (back > 0) {
      bp.x += bv.x * back; bp.y += bv.y * back; bp.z += bv.z * back;
      sp.x += sv.x * back; sp.y += sv.y * back; sp.z += sv.z * back;
    }
  }
  return _sphereOut;
}

// ---------------------------------------------------------------------------
// OBB ↔ OBB (boat ↔ boat) — SAT on the 15 candidate axes
// ---------------------------------------------------------------------------

const _oaX = new Vector3(), _oaY = new Vector3(), _oaZ = new Vector3();
const _obX = new Vector3(), _obY = new Vector3(), _obZ = new Vector3();
const _aAxes = [_oaX, _oaY, _oaZ];
const _bAxes = [_obX, _obY, _obZ];
const _oD = new Vector3();
const _cpA = new Vector3(), _cpB = new Vector3();
const _cpQ = new Quaternion();
const _obbOut = { normal: new Vector3(), depth: 0, point: new Vector3() };

let _hax = 0, _hay = 0, _haz = 0, _hbx = 0, _hby = 0, _hbz = 0;
let _satMinPen = 0, _satNx = 0, _satNy = 0, _satNz = 0;

// Edge-edge axes must beat a face axis by this margin to be chosen — standard SAT
// robustness trick that avoids jittery edge normals on near-face contacts.
const EDGE_AXIS_BIAS = 1e-3;

// Projects both boxes onto the (possibly unnormalized cross-product) axis.
// Returns false on a separating axis; updates the min-penetration record otherwise.
function _satAxis(x, y, z, isEdge) {
  const l2 = x * x + y * y + z * z;
  if (l2 < 1e-8) return true; // near-parallel edges: degenerate cross, skip
  const inv = 1 / Math.sqrt(l2);
  const nx = x * inv, ny = y * inv, nz = z * inv;
  const ra = _hax * Math.abs(nx * _oaX.x + ny * _oaX.y + nz * _oaX.z)
           + _hay * Math.abs(nx * _oaY.x + ny * _oaY.y + nz * _oaY.z)
           + _haz * Math.abs(nx * _oaZ.x + ny * _oaZ.y + nz * _oaZ.z);
  const rb = _hbx * Math.abs(nx * _obX.x + ny * _obX.y + nz * _obX.z)
           + _hby * Math.abs(nx * _obY.x + ny * _obY.y + nz * _obY.z)
           + _hbz * Math.abs(nx * _obZ.x + ny * _obZ.y + nz * _obZ.z);
  const dist = nx * _oD.x + ny * _oD.y + nz * _oD.z;
  const pen = ra + rb - Math.abs(dist);
  if (pen < 0) return false;
  const eff = isEdge ? pen + EDGE_AXIS_BIAS : pen;
  if (eff < _satMinPen) {
    _satMinPen = pen;
    const s = dist < 0 ? -1 : 1; // orient A → B
    _satNx = nx * s; _satNy = ny * s; _satNz = nz * s;
  }
  return true;
}

// Closest point on a body's OBB to world point (px,py,pz) → out (world).
function _closestOnOBB(body, hx, hy, hz, px, py, pz, out) {
  const q = body.quat;
  _cpQ.set(q.x, q.y, q.z, q.w);
  out.set(px - body.pos.x, py - body.pos.y, pz - body.pos.z)
    .applyQuaternion(_cpQ.conjugate());
  out.x = clamp(out.x, -hx, hx);
  out.y = clamp(out.y, -hy, hy);
  out.z = clamp(out.z, -hz, hz);
  out.applyQuaternion(_cpQ.conjugate());
  out.x += body.pos.x;
  out.y += body.pos.y;
  out.z += body.pos.z;
  return out;
}

// halfA/halfB: body-local half sizes {x,y,z}. Returns null or the (reused) contact
// { normal, depth, point } with normal pointing A → B (world space). Resolves with a
// positional split (inverse-mass weighted) plus a restitution impulse at an
// approximate contact point — robust boat bumping, not stacking physics.
// opts: { resolve, restitution=ARENA.wallRestitution }.
export function collideOBBOBB(bodyA, halfA, bodyB, halfB, opts = _NO_OPTS) {
  _setAxesFromQuat(bodyA.quat, _oaX, _oaY, _oaZ);
  _setAxesFromQuat(bodyB.quat, _obX, _obY, _obZ);
  _oD.set(
    bodyB.pos.x - bodyA.pos.x,
    bodyB.pos.y - bodyA.pos.y,
    bodyB.pos.z - bodyA.pos.z
  );
  _hax = halfA.x; _hay = halfA.y; _haz = halfA.z;
  _hbx = halfB.x; _hby = halfB.y; _hbz = halfB.z;
  _satMinPen = Infinity;

  for (let i = 0; i < 3; i++) {
    const a = _aAxes[i];
    if (!_satAxis(a.x, a.y, a.z, false)) return null;
  }
  for (let j = 0; j < 3; j++) {
    const b = _bAxes[j];
    if (!_satAxis(b.x, b.y, b.z, false)) return null;
  }
  for (let i = 0; i < 3; i++) {
    const a = _aAxes[i];
    for (let j = 0; j < 3; j++) {
      const b = _bAxes[j];
      if (!_satAxis(
        a.y * b.z - a.z * b.y,
        a.z * b.x - a.x * b.z,
        a.x * b.y - a.y * b.x,
        true
      )) return null;
    }
  }

  const depth = _satMinPen;
  const nx = _satNx, ny = _satNy, nz = _satNz;

  // Approximate contact point: midpoint of the two center-to-hull closest points.
  _closestOnOBB(bodyA, _hax, _hay, _haz, bodyB.pos.x, bodyB.pos.y, bodyB.pos.z, _cpA);
  _closestOnOBB(bodyB, _hbx, _hby, _hbz, bodyA.pos.x, bodyA.pos.y, bodyA.pos.z, _cpB);
  const px = (_cpA.x + _cpB.x) * 0.5;
  const py = (_cpA.y + _cpB.y) * 0.5;
  const pz = (_cpA.z + _cpB.z) * 0.5;

  _obbOut.normal.set(nx, ny, nz);
  _obbOut.depth = depth;
  _obbOut.point.set(px, py, pz);

  if (opts.resolve !== false) {
    const wSum = bodyA.invMass + bodyB.invMass;
    if (wSum > 0) {
      const sA = depth * bodyA.invMass / wSum;
      const sB = depth * bodyB.invMass / wSum;
      bodyA.pos.x -= nx * sA; bodyA.pos.y -= ny * sA; bodyA.pos.z -= nz * sA;
      bodyB.pos.x += nx * sB; bodyB.pos.y += ny * sB; bodyB.pos.z += nz * sB;
    }
    const e = opts.restitution ?? ARENA.wallRestitution;
    _contactImpulse(bodyA, bodyB, nx, ny, nz, px, py, pz, e, 1);
  }
  return _obbOut;
}

// ---------------------------------------------------------------------------
// Arena (analytic, static) — walls, goal mouths + cavities, posts, ceiling,
// quarter-cylinder corner ramps. NO floor: the water is the floor.
// ---------------------------------------------------------------------------

// Geometry conventions (all derived from ARENA — see constants.js):
// - Walls are infinite vertical planes bounded above by the ceiling plane; they
//   extend below the waterline (underwater positions are legal transients).
// - The goal mouth is a hole in each end wall spanning |x| < goal.width/2 and
//   y < goal.height, open all the way down (no sill — the water is the floor).
// - The goal cavity is the box behind the line: z ∈ [halfLength, halfLength+depth]
//   (mirrored on −z), same cross-section as the mouth.
// - Posts are the two vertical mouth edges (x = ±width/2, z = ±halfLength, y ≤ height)
//   and the crossbar the horizontal one — zero-thickness segments; the collider's own
//   radius rounds them (clamped-point distance checks per the design contract).
// - Corner ramps: concave quarter-cylinders of radius cornerRadius around vertical
//   axes at (±(halfWidth−R), ±(halfLength−R)); they fully replace the walls inside
//   their quadrant footprint.

const _arenaOut = { normal: new Vector3(), depth: 0, surface: '' };

let _bestDepth = 0, _bestNx = 0, _bestNy = 0, _bestNz = 0;
let _bestSurface = null;

function _consider(nx, ny, nz, depth, surface) {
  if (depth > _bestDepth) {
    _bestDepth = depth;
    _bestNx = nx; _bestNy = ny; _bestNz = nz;
    _bestSurface = surface;
  }
}

// One end wall (szn = +1 for z = +halfLength, −1 for z = −halfLength).
function _endWall(px, py, pz, r, szn) {
  const hl = ARENA.halfLength;
  const gw = ARENA.goal.width * 0.5;
  const gh = ARENA.goal.height;
  const gd = ARENA.goal.depth;
  const zOut = pz * szn;                 // distance along the outward axis
  const insideMouth = Math.abs(px) < gw && py < gh;

  const pen = zOut + r - hl;
  if (pen > 0) {
    if (zOut <= hl) {
      // Center still on the field side: solid wall unless over the mouth opening.
      if (!insideMouth) _consider(0, 0, -szn, pen, 'wall');
    } else if (insideMouth) {
      // Center inside the goal cavity.
      const backPen = zOut + r - (hl + gd);
      if (backPen > 0) _consider(0, 0, -szn, backPen, 'goalBack');
      const sidePen = Math.abs(px) + r - gw;
      if (sidePen > 0) _consider(px >= 0 ? -1 : 1, 0, 0, sidePen, 'wall');
      const roofPen = py + r - gh;
      if (roofPen > 0) _consider(0, -1, 0, roofPen, 'ceiling');
    } else {
      // Tunneled past the wall outside the mouth cross-section: push back hard.
      _consider(0, 0, -szn, pen, 'wall');
    }
  }

  // Goal frame: posts + crossbar as rounded edges (sphere vs segment).
  const zp = szn * hl;
  const dzp = pz - zp;
  const dzp2 = dzp * dzp;
  if (dzp2 < r * r) {
    const r2 = r * r;
    // Two posts at x = ±gw, y ≤ gh (they run down past the waterline with the mouth).
    for (let s = -1; s <= 1; s += 2) {
      const dxp = px - s * gw;
      const dyp = py - Math.min(py, gh); // 0 when below the crossbar
      const d2 = dxp * dxp + dyp * dyp + dzp2;
      if (d2 < r2 && d2 > 1e-12) {
        const d = Math.sqrt(d2);
        _consider(dxp / d, dyp / d, dzp / d, r - d, 'post');
      }
    }
    // Crossbar at y = gh, x ∈ [−gw, gw].
    const dxc = px - clamp(px, -gw, gw); // 0 when between the posts
    const dyc = py - gh;
    const d2c = dxc * dxc + dyc * dyc + dzp2;
    if (d2c < r2 && d2c > 1e-12) {
      const d = Math.sqrt(d2c);
      _consider(dxc / d, dyc / d, dzp / d, r - d, 'post');
    }
  }
}

// Sphere proxy (center = body.pos, radius = collisionRadius) vs the arena shell.
// Resolves position fully out of the deepest contact and reflects the normal
// velocity component with opts.restitution (default ARENA.wallRestitution), then
// returns the (reused) { normal, depth, surface } — or null when clear.
// surface ∈ 'wall' | 'ceiling' | 'corner' | 'goalBack' | 'post'.
// opts: { resolve, restitution }.
export function collideArena(body, collisionRadius, opts = _NO_OPTS) {
  const r = collisionRadius;
  const px = body.pos.x, py = body.pos.y, pz = body.pos.z;
  const hw = ARENA.halfWidth, hl = ARENA.halfLength;
  const cornerX = hw - ARENA.cornerRadius;
  const cornerZ = hl - ARENA.cornerRadius;

  _bestDepth = 0;
  _bestSurface = null;

  // Ceiling plane.
  const cpen = py + r - ARENA.ceiling;
  if (cpen > 0) _consider(0, -1, 0, cpen, 'ceiling');

  // Side walls (flat span only — the corner ramps own |z| > cornerZ).
  if (Math.abs(pz) <= cornerZ) {
    const pen = Math.abs(px) + r - hw;
    if (pen > 0) _consider(px >= 0 ? -1 : 1, 0, 0, pen, 'wall');
  }

  // End walls + goals (flat span only — |x| ≤ cornerX; goals sit well inside it).
  if (Math.abs(px) <= cornerX) {
    _endWall(px, py, pz, r, 1);
    _endWall(px, py, pz, r, -1);
  }

  // Corner ramps: concave quarter-cylinders in the four wall-wall corner zones.
  if (Math.abs(px) > cornerX && Math.abs(pz) > cornerZ) {
    const ax = px >= 0 ? cornerX : -cornerX;
    const az = pz >= 0 ? cornerZ : -cornerZ;
    const dx = px - ax, dz = pz - az;
    const d2 = dx * dx + dz * dz;
    if (d2 > 1e-12) {
      const d = Math.sqrt(d2);
      const pen = d + r - ARENA.cornerRadius;
      if (pen > 0) _consider(-dx / d, 0, -dz / d, pen, 'corner');
    }
  }

  if (_bestSurface === null) return null;

  if (opts.resolve !== false) {
    body.pos.x += _bestNx * _bestDepth;
    body.pos.y += _bestNy * _bestDepth;
    body.pos.z += _bestNz * _bestDepth;
    const v = body.vel;
    const vn = v.x * _bestNx + v.y * _bestNy + v.z * _bestNz;
    if (vn < 0) {
      const e = opts.restitution ?? ARENA.wallRestitution;
      const s = -(1 + e) * vn;
      v.x += s * _bestNx;
      v.y += s * _bestNy;
      v.z += s * _bestNz;
    }
  }

  _arenaOut.normal.set(_bestNx, _bestNy, _bestNz);
  _arenaOut.depth = _bestDepth;
  _arenaOut.surface = _bestSurface;
  return _arenaOut;
}
