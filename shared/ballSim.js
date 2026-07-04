// Rocket Wake — shared beach-ball simulation (DESIGN.md §6).
// Deterministic: time is env.t (sim seconds), no wall clock, no Math.random.
// Runs every tick on the server and every predicted tick on the client — zero
// per-call allocation; all temporaries live at module scope.

import { Vector3 } from 'three';
import { GRAVITY, BALL, ARENA, WAKE } from './constants.js';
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

// V2 water-response shape parameters (DESIGN-V2 §3). Local like WALL_FRICTION —
// the tunable feel lives in BALL.* constants; these fix the response curve:
const SKIM_MIN_SPEED = 12;                            // m/s — slower impacts just plop in
const SKIM_MAX_SIN = Math.sin((20 * Math.PI) / 180);  // incidence < ~20° counts as a skim
// Never-submerge rebound keeps ≤35% of the downward spike: strictly no energy gain,
// each successive clamp contact decays hard (overdamped envelope, no sustained
// oscillation), yet a violent dunk still pops back with splash-worthy speed.
const SUBMERGE_POP = 0.35;
const IMPACT_INJECT_MIN = 2;                          // m/s — wake splash threshold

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

  // Total water surface (waves + wake) at the current position. Also decides
  // airborne vs in-water for the V2 gravity scale and the impact detection below.
  const waterY =
    env.waves.height(p.x, p.z, env.t) + (env.wake ? env.wake.sample(p.x, p.z) : 0);
  // Partial buoyancy: submerged fraction approximated linearly from how far the
  // total water surface sits above the bottom of the ball, over one diameter
  // (contract-sanctioned approximation of the true spherical-cap volume).
  let frac = (waterY - (p.y - BALL.radius)) / (2 * BALL.radius);
  const wasAirborne = frac <= 0;

  // --- accelerations ---
  // V2: floaty hang time while airborne; full gravity inside the water column
  // (buoyancy tuning below assumes it).
  let ax = 0;
  let ay = wasAirborne ? -GRAVITY * BALL.gravityScale : -GRAVITY;
  let az = 0;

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

  // --- V2 water response: crest skim, never-submerge clamp, wake splash (§3) ---
  // Resample the surface at the post-integration position (same tick time — the
  // pre-step sample above was taken at the old position).
  const waterY1 =
    env.waves.height(p.x, p.z, env.t) + (env.wake ? env.wake.sample(p.x, p.z) : 0);
  let splash = 0; // strongest downward impact speed this tick → wake injection

  if (wasAirborne && v.y < 0 && p.y - BALL.radius <= waterY1) {
    // Airborne → water crossing happened during this tick.
    const down = -v.y;
    const sp = Math.hypot(v.x, v.y, v.z);
    splash = down;
    if (sp > SKIM_MIN_SPEED && down < sp * SKIM_MAX_SIN) {
      // Crest skim: shallow and fast ⇒ skip off the surface instead of digging
      // in. Vertical component reflects with skimRestitution (< 1: energy lost),
      // and the ball is set back onto the surface so it never bites the water.
      v.y = down * BALL.skimRestitution;
      p.y = waterY1 + BALL.radius;
    }
    // Steep or slow entries fall through: buoyancy swallows them next ticks.
  }

  // NEVER-SUBMERGE: hard depth clamp + overdamped upward pop. Rest bobbing
  // equilibrium (frac = 1/buoyFactor ⇒ center ≈ 0.09·r ABOVE the surface) sits far
  // above this depth, so the clamp only ever engages on violent dunks — no jitter
  // or pop oscillation at rest, and SUBMERGE_POP < 1 means no energy gain ever.
  const minY = waterY1 - BALL.maxSubmergeFrac * BALL.radius;
  if (p.y < minY) {
    p.y = minY;
    if (v.y < 0) {
      if (-v.y > splash) splash = -v.y;
      v.y = -v.y * SUBMERGE_POP;
    }
  }

  // Splash ring ∝ vertical impact speed. Guarded: the V2 wave-equation wake field
  // lands separately — stay silent (but correct) while env.wake lacks inject().
  if (splash > IMPACT_INJECT_MIN && env.wake && env.wake.inject) {
    env.wake.inject(p.x, p.z, WAKE.injectBallPerSpeed * splash, 1.5 * BALL.radius);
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
