// 4-point hull buoyancy + planing lift + water drag — DESIGN.md §4.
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

export function applyBuoyancy(body, boatStats, waves, wake, t, dt) {
  const mass = boatStats.mass;
  const draft = boatStats.draft;
  // Per-point spring stiffness derived so 4·k·draft = mass·GRAVITY: the hull reaches
  // equilibrium exactly at its design draft no matter how mass/draft are retuned.
  const k = (mass * GRAVITY) / (4 * draft);
  // Per-point damper against the quarter-mass each point carries.
  const c = 2 * Math.sqrt((k * mass) / 4) * BUOY.dampingRatio;

  const pts = boatStats.buoyPoints;
  let submerged = 0;
  let contacts = 0;
  let depthSum = 0;

  for (let i = 0; i < 4; i++) {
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
      submerged++;
      depthSum += d;
      // Vertical velocity of the hull point: vel.y + (ω × r)·ŷ — damping acts on the
      // point, not the COM, so rolling/pitching through water is damped too.
      const rx = _pt.x - body.pos.x;
      const rz = _pt.z - body.pos.z;
      const vyPt = body.vel.y + (body.angVel.z * rx - body.angVel.x * rz);
      const fy = k * d - c * vyPt;
      _imp.set(0, fy * dt, 0);
      // Applied AT the point: off-center submersion torques the hull, which is what
      // rights a rolled boat and tilts it with the wave slope.
      applyImpulse(body, _imp, _pt);
    }
  }

  // Smooth 0..1 water engagement: total submerged depth relative to design draft
  // (1 at/below equilibrium draft, →0 as the hull lifts clear). Used as the
  // "submerged fraction" for planing/drag — continuous, unlike the 0..4 point count,
  // so forces don't step discontinuously as points break the surface.
  const engagement = depthSum >= 4 * draft ? 1 : depthSum / (4 * draft);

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
      applyImpulse(body, _imp, _com); // world up, through COM — no trim torque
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
