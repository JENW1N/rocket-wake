// Rocket Wake — shared beach-ball simulation (DESIGN.md §6).
// Deterministic: time is env.t (sim seconds), no wall clock, no Math.random.
// Runs every tick on the server and every predicted tick on the client — zero
// per-call allocation; all temporaries live at module scope.

import { Vector3 } from 'three';
import { GRAVITY, BALL, ARENA } from './constants.js';
import { collideArena } from './physics.js';

const _spin = new Vector3();
const _vel = new Vector3();
const _magnus = new Vector3();
const _vPre = new Vector3();
const _n = new Vector3();
const _vt = new Vector3();
const _slip = new Vector3();
const _tan = new Vector3();
const _axis = new Vector3();

// Beach ball is hollow: I = (2/3)·m·r². Used for the scratch body handed to
// collideArena and for the wall-friction spin-pickup math below.
const BALL_INERTIA = (2 / 3) * BALL.mass * BALL.radius * BALL.radius;

// Coulomb cap on wall-contact friction. Deliberately local: it is a response-shape
// parameter of the ball's own bounce model (no shared constant exists for it), and
// the cap is what keeps grazing/wave-pressed wall contacts from leeching tangential
// speed every tick — friction vanishes as the normal impulse vanishes.
const WALL_FRICTION = 0.4;

// Scratch physics body (per shared/physics.js body shape) reused for collideArena.
// Ball state itself stays minimal/plain ({ pos, vel, spin }) per the contract.
const _body = {
  pos: { x: 0, y: 0, z: 0 },
  vel: { x: 0, y: 0, z: 0 },
  quat: { x: 0, y: 0, z: 0, w: 1 },
  angVel: { x: 0, y: 0, z: 0 },
  mass: BALL.mass,
  invMass: 1 / BALL.mass,
  inertia: { x: BALL_INERTIA, y: BALL_INERTIA, z: BALL_INERTIA },
  invInertia: { x: 1 / BALL_INERTIA, y: 1 / BALL_INERTIA, z: 1 / BALL_INERTIA }
};

export function createBallState() {
  return {
    pos: { x: 0, y: BALL.spawnHeight, z: 0 },
    vel: { x: 0, y: 0, z: 0 },
    spin: { x: 0, y: 0, z: 0 }
  };
}

// env: { waves, wake, t }. Mutates state in place and returns it.
export function stepBall(state, env, dt) {
  const p = state.pos;
  const v = state.vel;
  const s = state.spin;

  // --- accelerations ---
  let ax = 0;
  let ay = -GRAVITY;
  let az = 0;

  // Partial buoyancy: submerged fraction approximated linearly from how far the
  // total water surface (waves + wake) sits above the bottom of the ball, over one
  // diameter (contract-sanctioned approximation of the true spherical-cap volume).
  const waterY =
    env.waves.height(p.x, p.z, env.t) + (env.wake ? env.wake.sample(p.x, p.z) : 0);
  let frac = (waterY - (p.y - BALL.radius)) / (2 * BALL.radius);
  if (frac > 0) {
    if (frac > 1) frac = 1;
    // BALL.buoyFactor · m·g · frac (÷ m) up, plus vertical bob damping in water.
    ay += BALL.buoyFactor * GRAVITY * frac;
    ay -= BALL.buoyDamp * v.y * frac;
  }

  // Quadratic drag (single air/water coefficient — tuned high for a big light ball).
  const speed = Math.hypot(v.x, v.y, v.z);
  if (speed > 1e-9) {
    const q = BALL.dragQuad * speed;
    ax -= q * v.x;
    ay -= q * v.y;
    az -= q * v.z;
  }

  // Magnus lift: BALL.magnus · (spin × vel). Perpendicular to velocity, so it curves
  // the path without adding energy — glancing hits arc.
  _spin.set(s.x, s.y, s.z);
  _vel.set(v.x, v.y, v.z);
  _magnus.crossVectors(_spin, _vel).multiplyScalar(BALL.magnus);
  ax += _magnus.x;
  ay += _magnus.y;
  az += _magnus.z;

  // Symplectic Euler, matching shared/physics.js integrateBody.
  v.x += ax * dt;
  v.y += ay * dt;
  v.z += az * dt;
  p.x += v.x * dt;
  p.y += v.y * dt;
  p.z += v.z * dt;

  // Spin decay (exponential — stable for any dt).
  const sd = Math.exp(-BALL.spinDamp * dt);
  s.x *= sd;
  s.y *= sd;
  s.z *= sd;

  // --- arena collision (walls/ceiling/corners/goal cavities; water is the floor) ---
  _vPre.set(v.x, v.y, v.z);
  const b = _body;
  b.pos.x = p.x; b.pos.y = p.y; b.pos.z = p.z;
  b.vel.x = v.x; b.vel.y = v.y; b.vel.z = v.z;
  b.angVel.x = s.x; b.angVel.y = s.y; b.angVel.z = s.z;
  b.quat.x = 0; b.quat.y = 0; b.quat.z = 0; b.quat.w = 1;

  const contact = collideArena(b, BALL.radius);

  // Keep physics' positional resolution; the ball owns its velocity/spin response
  // (collideArena's internal bounce impulse is boat-tuned, so we rebuild the response
  // from the pre-contact velocity with BALL.restitution + friction spin pickup).
  p.x = b.pos.x; p.y = b.pos.y; p.z = b.pos.z;

  if (contact) {
    _n.set(contact.normal.x, contact.normal.y, contact.normal.z);
    const vn = _vPre.dot(_n);
    if (vn < 0) {
      // Split into normal + tangential parts; reflect the normal part.
      _vt.copy(_vPre).addScaledVector(_n, -vn);
      const bounce = -BALL.restitution * vn;
      v.x = _vt.x + _n.x * bounce;
      v.y = _vt.y + _n.y * bounce;
      v.z = _vt.z + _n.z * bounce;

      // Tangential friction → spin pickup. Surface slip at the contact point
      // (r_vec = −r·n): slip = v_t − r·(ω × n), already tangential.
      _spin.set(s.x, s.y, s.z);
      _slip.copy(_vt).addScaledVector(_axis.crossVectors(_spin, _n), -BALL.radius);
      const slipLen = _slip.length();
      if (slipLen > 1e-6) {
        // No-slip capture impulse for a hollow sphere: solving
        // Δslip = −(1 + m·r²/I)·j_t with m·r²/I = 3/2 gives j_t = 0.4·|slip|
        // (velocity units — impulse per unit mass), Coulomb-capped by μ·j_n.
        const jn = -(1 + BALL.restitution) * vn;
        const jt = Math.min(0.4 * slipLen, WALL_FRICTION * jn);
        if (jt > 0) {
          _tan.copy(_slip).multiplyScalar(1 / slipLen);
          v.x -= _tan.x * jt;
          v.y -= _tan.y * jt;
          v.z -= _tan.z * jt;
          // Δω = (3·j_t / 2r)·(n × t̂): the ball rolls up along the surface it scraped.
          _axis.crossVectors(_n, _tan).multiplyScalar((1.5 * jt) / BALL.radius);
          s.x += _axis.x;
          s.y += _axis.y;
          s.z += _axis.z;
        }
      }
    }
  }

  // --- clamps ---
  const sp2 = v.x * v.x + v.y * v.y + v.z * v.z;
  if (sp2 > BALL.maxSpeed * BALL.maxSpeed) {
    const k = BALL.maxSpeed / Math.sqrt(sp2);
    v.x *= k; v.y *= k; v.z *= k;
  }
  const sn2 = s.x * s.x + s.y * s.y + s.z * s.z;
  if (sn2 > BALL.maxSpin * BALL.maxSpin) {
    const k = BALL.maxSpin / Math.sqrt(sn2);
    s.x *= k; s.y *= k; s.z *= k;
  }

  return state;
}

// Returns the team that SCORED, or null. Blue defends z = −halfLength, so a ball
// fully past that plane (center beyond the line by one radius, inside the mouth)
// is an orange goal — and vice versa.
export function checkGoal(state) {
  const p = state.pos;
  if (Math.abs(p.x) > ARENA.goal.width / 2 || p.y > ARENA.goal.height) return null;
  if (p.z <= -(ARENA.halfLength + BALL.radius)) return 'orange';
  if (p.z >= ARENA.halfLength + BALL.radius) return 'blue';
  return null;
}
