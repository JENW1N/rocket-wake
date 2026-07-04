// N-point hull buoyancy + planing lift + water drag — DESIGN.md §4, V2 §2.
// V2: hulls carry SIX buoyPoints (4 offset corners + bow center + stern center).
// Spring/damper constants are derived from the point set itself, so equilibrium
// sits exactly at the design draft no matter how many points a hull defines.
// Runs every boat step on both ends (server sim + client prediction), so it is
// bit-deterministic and allocation-free: all temps and the result object are
// module-scope and reused. Callers must consume the returned result immediately.
// Gravity is NOT applied here — boatSim owns it.

import { Vector3, Quaternion } from 'three';
import { GRAVITY, BUOY } from './constants.js';
import { applyImpulse, localToWorld } from './physics.js';

const _local = new Vector3();
const _pt = new Vector3();
const _imp = new Vector3();
const _com = new Vector3();
const _q = new Quaternion();
const _fwd = new Vector3();
const _gWaves = [0, 0];
const _gWake = [0, 0];
const _result = { submerged: 0, onWater: false, waterNormal: new Vector3(0, 1, 0) };

// Batched spring/damper pass (see below): per-point force + application point,
// computed for every submerged point BEFORE any impulse lands. 8 slots cover
// the V2 six-point hulls; grown once (cold path) if a bigger set ever appears —
// typed-array overflow would otherwise drop writes silently and read back NaN.
let _fys = new Float64Array(8);
let _pxs = new Float64Array(8);
let _pys = new Float64Array(8);
let _pzs = new Float64Array(8);

// Per-point stiffness SHARES (normalized over the point set each call, so the
// TOTAL stiffness is always mass·GRAVITY/draft and equilibrium is exactly the
// design draft). Offset points (|x| > 0) carry more of the displacement than
// centerline bow/stern points, deliberately:
//
// Small-angle roll stability of a point-spring hull demands
//     Σ kᵢ·xᵢ²  >  mass·GRAVITY·h        (h = buoy-point depth below the COM)
// — the point-model metacentric criterion: the waterplane moment (left side)
// must beat the tipping moment of vertical spring forces whose application
// points swing sideways by h·θ when the hull rolls (right side).
// Centerline points have x = 0, so under UNIFORM shares k = m·g/(N·draft) the
// V2 six-point layout keeps only 2/3 of the four-point roll moment. For the
// narrow jetski that lands at 0.4219·m·g vs 0.42·m·g — neutrally stable — and
// in the discrete sim it slowly rolls over at rest and settles floating
// upside-down (empirically reproduced; the other three hulls are beamier and
// survive). Weighting corners 1.35 / centerline 0.3 restores the jetski margin
// to 1.36× (the pre-V2 four-point margin was 1.51×) while the bow/stern points
// still carry a tenth of the displacement for the crisper pitch/wave tracking
// V2 wants. Vertical totals (stiffness, damping, equilibrium) are unchanged.
// Verified at rest over 60 s for all four hulls: level to < 0.01°, floating at
// the design draft to 1e-4 m, calm and swell (intensity 0/1/2), no capsize.
const W_OFFSET = 1.35;     // buoy points with |x| > 0 (the four corners)
const W_CENTERLINE = 0.3;  // buoy points on the centerline (bow/stern, x = 0)

function pointWeight(p) { return p[0] === 0 ? W_CENTERLINE : W_OFFSET; }

export function applyBuoyancy(body, boatStats, waves, wake, t, dt) {
  const mass = boatStats.mass;
  const draft = boatStats.draft;
  const pts = boatStats.buoyPoints;
  const n = pts.length;

  // V3 ride height (John: "the boats need to be a bit higher in the water"):
  // the equilibrium submersion is the EFFECTIVE draft, draft·(1 − rideHeightBias)
  // — hulls float rideHeightBias·draft higher than the V2 neutral point. Done as
  // a target-depth shift: the springs are tuned to reach mass·GRAVITY at the
  // shallower effective draft, so the force stays continuous at the surface
  // (zero at d = 0 — no step bias that could jitter points crossing it).
  const draftEff = draft * (1 - BUOY.rideHeightBias);

  // Normalize shares so Σ kᵢ·draftEff = mass·GRAVITY exactly: the hull reaches
  // equilibrium at its effective draft no matter how mass/draft/points are retuned.
  // (For the standard V2 layout wSum == N, so the base stiffness is the contract
  // k = mass·GRAVITY/(N·draftEff) and the weights only redistribute it.)
  let wSum = 0;
  for (let i = 0; i < n; i++) wSum += pointWeight(pts[i]);
  const kBase = (mass * GRAVITY) / (wSum * draftEff);

  if (n > _fys.length) { // never with the shipped boats (n = 6) — cold safety path
    _fys = new Float64Array(n);
    _pxs = new Float64Array(n);
    _pys = new Float64Array(n);
    _pzs = new Float64Array(n);
  }

  let submerged = 0;
  let contacts = 0;
  let depthSum = 0;

  // Pass 1: evaluate every point's spring/damper force from the SAME pre-step
  // velocity state. (Applying impulses inside this loop would let later points'
  // dampers see velocity already boosted by earlier points' springs, which
  // biases the discrete rest fixed point a few mm below the design draft and
  // makes the result depend on point order. Batched, rest is Σk·d = m·g exactly
  // ⇒ hulls float at their design draft to the digit.)
  for (let i = 0; i < n; i++) {
    const p = pts[i];
    _local.set(p[0], p[1], p[2]);
    localToWorld(body, _local, _pt);
    const waterY = waves.height(_pt.x, _pt.z, t) + (wake ? wake.sample(_pt.x, _pt.z) : 0);
    const d = waterY - _pt.y; // depth below the local water surface (>0 ⇒ submerged)

    // Contact = point at the surface or below it (within the band above it). A briefly
    // deep-submerged hull is still water-borne — it must keep jump resets and water
    // handling, so contact is one-sided rather than |d| ≤ band.
    if (d >= -BUOY.contactBand) contacts++;

    if (d > 0) {
      depthSum += d;
      const w = pointWeight(p);
      const k = kBase * w;
      // Damper sized against this point's own mass share, same ratio everywhere.
      const c = 2 * Math.sqrt(k * mass * (w / wSum)) * BUOY.dampingRatio;
      // Vertical velocity of the hull point: vel.y + (ω × r)·ŷ — damping acts on the
      // point, not the COM, so rolling/pitching through water is damped too.
      const rx = _pt.x - body.pos.x;
      const rz = _pt.z - body.pos.z;
      const vyPt = body.vel.y + (body.angVel.z * rx - body.angVel.x * rz);
      _fys[submerged] = k * d - c * vyPt;
      _pxs[submerged] = _pt.x;
      _pys[submerged] = _pt.y;
      _pzs[submerged] = _pt.z;
      submerged++;
    }
  }

  // Pass 2: apply the batched impulses AT the points: off-center submersion
  // torques the hull, which is what rights a rolled boat and tilts it with the
  // wave slope.
  for (let i = 0; i < submerged; i++) {
    _imp.set(0, _fys[i] * dt, 0);
    _pt.set(_pxs[i], _pys[i], _pzs[i]);
    applyImpulse(body, _imp, _pt);
  }

  // Smooth 0..1 water engagement: total submerged depth relative to the effective
  // draft (1 at/below equilibrium draft, →0 as the hull lifts clear). Used as the
  // "submerged fraction" for planing/drag — continuous, unlike the 0..N point count,
  // so forces don't step discontinuously as points break the surface.
  const engagement = depthSum >= n * draftEff ? 1 : depthSum / (n * draftEff);

  if (engagement > 0) {
    _com.set(body.pos.x, body.pos.y, body.pos.z);

    // Planing lift: ∝ forward-speed², scaled by surface engagement, capped. Fast hulls
    // ride up out of the water (less engagement ⇒ less lift ⇒ self-limiting skim) and
    // launch off wave/wake crests.
    _q.set(body.quat.x, body.quat.y, body.quat.z, body.quat.w);
    _fwd.set(0, 0, 1).applyQuaternion(_q);
    const fwdSpeed = body.vel.x * _fwd.x + body.vel.y * _fwd.y + body.vel.z * _fwd.z;
    if (fwdSpeed > BUOY.planingMinSpeed) {
      let lift = BUOY.planingCoef * mass * fwdSpeed * fwdSpeed;
      const cap = BUOY.planingMaxLift * mass * GRAVITY;
      if (lift > cap) lift = cap;
      _imp.set(0, lift * engagement * dt, 0);
      // Real planing hulls generate lift FORWARD of the CG, so speed trims the
      // bow UP instead of letting it dig into its own bow wave (wide flat hulls
      // like the pontoon caught their nose without this). Self-limiting: as the
      // bow rises, engagement drops and the moment fades.
      const trimArm = boatStats.hitbox[0] * 0.12;
      _pt.set(_com.x + _fwd.x * trimArm, _com.y + _fwd.y * trimArm, _com.z + _fwd.z * trimArm);
      applyImpulse(body, _imp, _pt);
    }

    // Quadratic water drag: F = −dragQuad · engagement · |v| · v, through COM.
    // Lateral grip is boatSim's job, so this stays isotropic.
    const vx = body.vel.x, vy = body.vel.y, vz = body.vel.z;
    const sp = Math.sqrt(vx * vx + vy * vy + vz * vz);
    if (sp > 1e-6) {
      const f = BUOY.dragQuad * engagement * sp * dt;
      _imp.set(-vx * f, -vy * f, -vz * f);
      applyImpulse(body, _imp, _com);
    }

    // Angular damping while wet — exponential so it is unconditionally stable at any dt.
    const ad = Math.exp(-BUOY.angularDrag * engagement * dt);
    body.angVel.x *= ad;
    body.angVel.y *= ad;
    body.angVel.z *= ad;
  }

  // Normal of the TOTAL surface (waves + wake) under the hull center: buoyancy floats
  // on the sum, so surface alignment/driving must feel wake slopes too.
  waves.gradient(body.pos.x, body.pos.z, t, _gWaves);
  if (wake) wake.gradient(body.pos.x, body.pos.z, _gWake);
  else { _gWake[0] = 0; _gWake[1] = 0; }
  const gx = _gWaves[0] + _gWake[0];
  const gz = _gWaves[1] + _gWake[1];
  const inv = 1 / Math.sqrt(gx * gx + 1 + gz * gz);
  _result.waterNormal.set(-gx * inv, inv, -gz * inv);

  _result.submerged = submerged;
  _result.onWater = contacts >= 2;
  return _result;
}

// ---------------------------------------------------------------------------
// V3 bottom-heavy self-righting (John: "the boat is bottom heavy … if you flip
// upside down the boat by default will begin auto correcting itself upright so
// you're never upside down for long at all"). WATER ONLY — the caller (boatSim
// §6) gates on submerged buoy points > 0 (NOT the onWater flag: a capsized hull
// can ride with fewer than 2 points inside the contact band) and never while
// wall/ceiling-attached (wall driving has its own up-alignment spring which
// this must not fight). Airborne hulls have submerged === 0 ⇒ zero effect;
// aerial movement is untouched.
//
// Derivation — a damped alignment torque toward world +Y about the axis
//     ê = (up × ŷ)/|up × ŷ|      (the rotation that lifts body-up toward +Y):
//     τ = K·gain(c) − (K/UPRIGHT_RATE)·(ω·ê),   K = BUOY.uprightTorque·mass
// with c = bodyUp·worldUp. The damper turns the pair into a rate servo whose
// terminal righting rate is UPRIGHT_RATE·gain, so the hull arrives at the
// deadband with ~zero residual rate — no overshoot band, no metronoming.
//
//     gain(c) = min(1, (uprightDeadband − c)/UPRIGHT_FADE) + max(0, −c)
//
// reads: full strength across the whole capsized range, ramping STRONG (up to
// 2×, ~5.5 rad/s — the maxAngVel clamp) when actually inverted (c < 0), and
// fading to ZERO across the last UPRIGHT_FADE of cosine below the deadband
// (c ≥ uprightDeadband returns immediately), so normal wave rocking near level
// is untouched and buoyancy's own metacentric righting owns the last ~23°.
// Exactly inverted the cross product degenerates; the fallback axis is the
// hull's forward direction (a deterministic barrel-roll recovery — no
// randomness, replays bit-exact). Torque converts to Δω through the body-frame
// diagonal inertia (R·I⁻¹·Rᵀ, same transform as applyImpulse), keeping the
// response physical per hull. Upright-from-rest for a capsized hull lands
// around ~1–1.5 s for every shipped boat (probed; guarded by the tests).

// Terminal righting rate (rad/s) at gain 1 (anywhere in the capsized range).
// Discrete stability of the damper: (K/UPRIGHT_RATE)/I_roll·DT ≈ 0.32 for the
// jetski (the worst case) — comfortably below 1, monotone for every hull.
const UPRIGHT_RATE = 3.5;
// Cosine band below the deadband over which the assist fades to zero.
const UPRIGHT_FADE = 0.3;

const _uQ = new Quaternion();
const _uUp = new Vector3();
const _uT = new Vector3();

export function applyUprightAssist(body, boatStats, dt) {
  const q = body.quat;
  _uQ.set(q.x, q.y, q.z, q.w);
  _uUp.set(0, 1, 0).applyQuaternion(_uQ); // body up, world frame
  const c = _uUp.y;                       // cos(tilt) = bodyUp·worldUp
  if (c >= BUOY.uprightDeadband) return;  // level enough — rocking stays natural

  const gain = Math.min(1, (BUOY.uprightDeadband - c) / UPRIGHT_FADE) + Math.max(0, -c);

  // ê = up × ŷ = (−up.z, 0, up.x): horizontal by construction, |·| = sin(tilt).
  let ax = -_uUp.z;
  let az = _uUp.x;
  const s2 = ax * ax + az * az;
  if (s2 > 1e-8) {
    const inv = 1 / Math.sqrt(s2);
    ax *= inv; az *= inv;
  } else {
    // Exactly inverted: any horizontal axis rights it — roll about body forward.
    _uT.set(0, 0, 1).applyQuaternion(_uQ);
    const l = Math.sqrt(_uT.x * _uT.x + _uT.z * _uT.z);
    if (l > 1e-8) { ax = _uT.x / l; az = _uT.z / l; }
    else { ax = 1; az = 0; } // forward vertical too (impossible with up ≈ −ŷ): pick world +X
  }

  const K = BUOY.uprightTorque * boatStats.mass;
  const wE = body.angVel.x * ax + body.angVel.z * az; // tilt rate about ê (ê.y = 0)
  const tau = K * gain - (K / UPRIGHT_RATE) * wE;

  // World torque τ·ê → Δω through the body-frame diagonal inertia.
  _uT.set(ax * tau, 0, az * tau);
  _uT.applyQuaternion(_uQ.conjugate()); // world → body (_uQ becomes q⁻¹)
  _uT.x *= body.invInertia.x;
  _uT.y *= body.invInertia.y;
  _uT.z *= body.invInertia.z;
  _uT.applyQuaternion(_uQ.conjugate()); // body → world (_uQ back to q)
  body.angVel.x += _uT.x * dt;
  body.angVel.y += _uT.y * dt;
  body.angVel.z += _uT.z * dt;
}
