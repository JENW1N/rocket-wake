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

// Water-response shape parameters (DESIGN-V2 §3 + V3 fix round). Local like
// WALL_FRICTION — the tunable feel lives in BALL.* constants; these fix the curve:
const SKIM_MIN_SPEED = 12;                            // m/s — slower impacts just plop on
const SKIM_MAX_SIN = Math.sin((20 * Math.PI) / 180);  // incidence < ~20° counts as a skim
const IMPACT_INJECT_MIN = 2;                          // m/s — wake splash threshold
// V3 (John round 2: "it's a beach ball, it should stay above the water"): the ball
// RIDES the surface. Free-float equilibrium is center = surface + restFloatFrac·r,
// held by a strong overdamped spring while in surface contact (replaces the old
// submerged-column buoyancy entirely — the ball never has a water column above it).
const SURFACE_RESTITUTION = 0.45;  // springy surface bounce — a dropped ball skips twice
const BOUNCE_MIN_SPEED = 2;        // m/s — gentler arrivals hand straight to the spring
const FLOAT_SPRING = 240;          // s⁻² — ride-height spring stiffness (per unit mass)
const FLOAT_DAMP = 34;             // s⁻¹ — ≥ 2·√FLOAT_SPRING ⇒ overdamped (ζ ≈ 1.1):
// discrete check at 60 Hz: z² − (2 − C·dt)·z + (1 − C·dt + K·dt²) has real roots
// 0.83/0.60 ∈ (0,1) — monotone settle, no rest jitter, ~0.1 s time constant.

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

  // Total water surface (waves + wake) at the current position. The V3 contact
  // line for the CENTER is floatY = surface + restFloatFrac·r: above it the ball
  // is airborne (V2 gravity scale unchanged), at/below it the ball is riding the
  // surface on the float spring. wasAbove also gates the impact detection below.
  const waterY =
    env.waves.height(p.x, p.z, env.t) + (env.wake ? env.wake.sample(p.x, p.z) : 0);
  const floatY0 = waterY + BALL.restFloatFrac * BALL.radius;
  const wasAbove = p.y >= floatY0;

  // --- accelerations ---
  let ax = 0;
  let ay;
  let az = 0;
  if (wasAbove) {
    // V2: floaty hang time while airborne (a bounce parked exactly AT floatY counts
    // as airborne — >= — so the spring damper never eats a departing rebound).
    ay = -GRAVITY * BALL.gravityScale;
  } else {
    // Surface ride: strong overdamped spring toward floatY REPLACES gravity (the
    // spring is net buoyancy-minus-weight, zero at equilibrium — so the rest height
    // is exactly restFloatFrac·r with no sag and no bounce jitter, and a boat
    // pressing it down is shoved back up smoothly, hard, and without overshoot).
    ay = FLOAT_SPRING * (floatY0 - p.y) - FLOAT_DAMP * v.y;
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

  // --- V3 water response: crest skim, surface bounce, press clamp, splash ---
  // Resample the surface at the post-integration position (same tick time — the
  // pre-step sample above was taken at the old position).
  const waterY1 =
    env.waves.height(p.x, p.z, env.t) + (env.wake ? env.wake.sample(p.x, p.z) : 0);
  const floatY1 = waterY1 + BALL.restFloatFrac * BALL.radius;
  let splash = 0; // strongest downward impact speed this tick → wake injection

  if (wasAbove && v.y < 0 && p.y <= floatY1) {
    // Airborne → surface crossing happened during this tick.
    const down = -v.y;
    const sp = Math.hypot(v.x, v.y, v.z);
    splash = down;
    if (sp > SKIM_MIN_SPEED && down < sp * SKIM_MAX_SIN) {
      // Crest skim (V2 rule, unchanged): shallow and fast ⇒ skip off the surface.
      // Vertical component reflects with skimRestitution (< 1: energy lost), and
      // the ball is set back onto the surface so it never bites the water.
      v.y = down * BALL.skimRestitution;
      p.y = waterY1 + BALL.radius;
    } else if (down > BOUNCE_MIN_SPEED) {
      // Springy surface bounce (V3): a dropped beach ball BOUNCES off water a
      // couple of times before settling. Parked exactly at floatY — >= above
      // treats that as airborne, so the rebound leaves cleanly next tick.
      v.y = down * SURFACE_RESTITUTION;
      p.y = floatY1;
    }
    // Gentler arrivals fall through: the float spring catches them next ticks.
  }

  // NEVER-SUBMERGE (V3 absolute clamp): under ANY force the center stays at or
  // above surface + maxPressFrac·r — a boat landing on it presses it down at most
  // a third of the ball. v.y is only zeroed (never reflected): the float spring,
  // loaded by a full (restFloat − maxPress)·r of compression, pops it back out
  // smoothly with no rebound chatter against the hull above.
  const minY = waterY1 + BALL.maxPressFrac * BALL.radius;
  if (p.y < minY) {
    p.y = minY;
    if (v.y < 0) {
      if (-v.y > splash) splash = -v.y;
      v.y = 0;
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
