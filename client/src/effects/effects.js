// Rocket Wake — effects facade (DESIGN.md §9 + DESIGN-V2.md §4/§10).
// createEffects(scene, quality, opts?) → { update(dt, renderStates, boatVisuals),
// onEvent(evt), goalExplosion(pos, colorHex), splashAt(pos, intensity), setSunDir(dir),
// setPixelScale(h, fov) }. Two pooled particle systems back everything:
// 'foam' (alpha-blended spray/splash/rings/bubbles, sun-rim tinted) and 'glow'
// (additive flames/streaks/bursts). V2 adds: rooster-tail stern spray >20 m/s,
// landing splash crown ∝ impact, lingering popping foam bubbles after big splashes,
// wall-splash bursts via splashAt, and an expanding goal shockwave foam ring synced
// to the wake-field physics ring (same origin, WAKE.waveSpeed front, dampingHalfLife
// fade). Steady-state zero allocation: all spawn options, vectors, ring slots and
// per-boat scratch live at module scope or in structures created once.

import { Quaternion, Vector3 } from 'three';
import { ParticleSystem } from './particles.js';
import { ARENA, TEAM_COLORS, WAKE } from '../../../shared/constants.js';
import { BOAT_FLAGS } from '../../../shared/protocol.js';
import { mulberry32 } from '../../../shared/waves.js';

// --- visual-only tuning (gameplay numbers stay in shared/constants.js) -----
const SPRAY_MIN_SPEED = 12;    // horizontal m/s before the bow throws spray (§9)
const ROOSTER_MIN_SPEED = 20;  // horizontal m/s before the stern throws a rooster tail (V2 §4)
const SPLASH_MIN_IMPACT = 3;   // downward m/s before an air→water landing splashes
const BUBBLE_MIN_IMPACT = 7;   // downward m/s before a landing leaves lingering bubbles
const GOAL_SHAKE = 1.0;        // camera-shake magnitude returned to the caller
const FOAM_COLOR = 0xeef6fb;   // near-white sea foam
const BUBBLE_COLOR = 0xe4f2fa; // lingering surface bubbles, a touch cooler
const STREAK_COLOR = 0xcfe8ff; // supersonic speed lines
const OWN_ID = '__own';        // tracker key when the predicted own state carries no id
const TRACKER_TTL = 600;       // frames a boat may vanish before its tracker is purged
const TWO_PI = Math.PI * 2;

// Goal shockwave ring: visual front synced to the physics ring the sim injects at
// the goal mouth (server/game/simulation.js: inject(0, ±halfLength, injectGoal,
// goal.width/2)). Radius = r0 + WAKE.waveSpeed·age; amplitude halves every
// WAKE.dampingHalfLife seconds, same as the wave-equation field.
const RING_SLOTS = 3;          // concurrent shockwaves (goals can't overlap faster)
const RING_LIFE = 4.2;         // s — front has crossed most of the arena and faded
const RING_R0 = ARENA.goal.width * 0.5;

const PRESET_MULT = { low: 0.4, med: 1, medium: 1, high: 1.6 };

// Accepts a preset name ('LOW'|'MED'|'HIGH'), a raw multiplier number, or a settings
// object carrying one of those under common keys — main.js owns the presets, we only
// need the particle multiplier out of them.
function particleMultiplier(quality) {
  if (typeof quality === 'number' && Number.isFinite(quality) && quality > 0) return quality;
  if (typeof quality === 'string') return PRESET_MULT[quality.toLowerCase()] ?? 1;
  if (quality && typeof quality === 'object') {
    const q = quality.particleMul ?? quality.particles ?? quality.particleMultiplier;
    if (typeof q === 'number' && Number.isFinite(q) && q > 0) return q;
    const name = quality.preset ?? quality.name;
    if (typeof name === 'string') return PRESET_MULT[name.toLowerCase()] ?? 1;
  }
  return 1;
}

function mixHex(a, b, t) {
  const ar = (a >> 16) & 255, ag = (a >> 8) & 255, ab = a & 255;
  const br = (b >> 16) & 255, bg = (b >> 8) & 255, bb = b & 255;
  return (((ar + (br - ar) * t) | 0) << 16) |
         (((ag + (bg - ag) * t) | 0) << 8) |
         ((ab + (bb - ab) * t) | 0);
}

// --- module-scope scratch (hot path: no per-frame allocation) ---------------
const _q = new Quaternion();
const _pos = new Vector3();
const _fwd = new Vector3();
const _right = new Vector3();
const _anchor = new Vector3();
const _tmp = new Vector3();
const _velJit = { x: 0, y: 0, z: 0 };
const _posJit = { x: 0, y: 0, z: 0 };

// Reused spawn-options object; resetOpts() restores every field the particle system
// reads, so a call site only sets what it cares about.
const O = {
  count: 0, vel: { x: 0, y: 0, z: 0 }, velJitter: 0, posJitter: 0,
  radial: 0, radialFlat: false, life: 1, lifeJitter: 0,
  size: 0.3, sizeJitter: 0, grow: 0, color: 0xffffff, colorJitter: 0,
  alpha: 1, gravityMul: 1, drag: 0, dieBelowWater: false, pop: false
};

function resetOpts() {
  O.count = 0;
  O.vel.x = 0; O.vel.y = 0; O.vel.z = 0;
  O.velJitter = 0; O.posJitter = 0;
  O.radial = 0; O.radialFlat = false;
  O.life = 1; O.lifeJitter = 0;
  O.size = 0.3; O.sizeJitter = 0; O.grow = 0;
  O.color = 0xffffff; O.colorJitter = 0; O.alpha = 1;
  O.gravityMul = 1; O.drag = 0; O.dieBelowWater = false; O.pop = false;
}

// Normalized boat view, reused for every boat every frame. Accepts either a decoded
// snapshot boat ({pos,quat,vel,flags}) or the predicted own boatSim state
// ({body:{pos,quat,vel}, surface, boosting, supersonic}) — prediction.js is free to
// hand us either shape.
const _bs = {
  id: 0, px: 0, py: 0, pz: 0, qx: 0, qy: 0, qz: 0, qw: 1,
  vx: 0, vy: 0, vz: 0, onWater: false, boosting: false, supersonic: false, team: null
};

function readBoat(src, fallbackId) {
  const body = src.body;
  const p = body ? body.pos : src.pos;
  const q = body ? body.quat : src.quat;
  if (!p || !q) return null;
  const v = body ? body.vel : src.vel;
  _bs.px = p.x; _bs.py = p.y; _bs.pz = p.z;
  _bs.qx = q.x; _bs.qy = q.y; _bs.qz = q.z; _bs.qw = q.w;
  if (v) { _bs.vx = v.x; _bs.vy = v.y; _bs.vz = v.z; }
  else { _bs.vx = 0; _bs.vy = 0; _bs.vz = 0; }
  if (typeof src.flags === 'number') {
    _bs.onWater = (src.flags & BOAT_FLAGS.ON_WATER) !== 0;
    _bs.boosting = (src.flags & BOAT_FLAGS.BOOSTING) !== 0;
    _bs.supersonic = (src.flags & BOAT_FLAGS.SUPERSONIC) !== 0;
  } else {
    _bs.onWater = src.surface === 'water' || src.onWater === true;
    _bs.boosting = src.boosting === true;
    _bs.supersonic = src.supersonic === true;
  }
  _bs.team = src.team ?? null;
  _bs.id = src.id ?? fallbackId;
  return _bs;
}

// boatVisuals: Map or plain object keyed by boat id → THREE.Group from boats.js
// (own boat may instead live under an 'own' key).
function resolveVisual(visuals, id, isOwn) {
  if (!visuals) return null;
  if (typeof visuals.get === 'function') {
    const g = visuals.get(id);
    if (g) return g;
    return isOwn ? (visuals.get('own') ?? null) : null;
  }
  const g = visuals[id];
  if (g) return g;
  return isOwn && visuals.own ? visuals.own : null;
}

export function createEffects(scene, quality, opts) {
  const mult = particleMultiplier(quality);
  // Foam carries the bulk (spray + splashes + rings + bubbles); glow is flames/streaks.
  // Foam gets the sun-facing rim tint (V2 §10); additive glow is self-lit.
  const foam = new ParticleSystem(scene, {
    capacity: Math.round(4096 * mult), blending: 'alpha', seed: 0xf0a301, sunRim: 0.85
  });
  const glow = new ParticleSystem(scene, {
    capacity: Math.round(2048 * mult), blending: 'additive', seed: 0x610a37
  });

  // Effect-level randomness (ring/crown angles) — mulberry32, project rule.
  const rng = mulberry32(0xeffec75);

  // Preallocated goal-shockwave ring slots (V2 §4) — zero steady-state allocation.
  const rings = [];
  for (let i = 0; i < RING_SLOTS; i++) rings.push({ active: false, x: 0, z: 0, age: 0, acc: 0 });

  // Per-boat scratch: previous-frame water contact + vertical velocity (landing
  // detection), fractional-emission accumulators, alternating spray side.
  const trackers = new Map();
  let frame = 0;

  function getTracker(id) {
    let tr = trackers.get(id);
    if (!tr) {
      tr = {
        seen: false, onWater: false, velY: 0, side: 1, lastSeen: 0,
        spray: 0, rooster: 0, boost: 0, heat: 0, streak: 0
      };
      trackers.set(id, tr);
    }
    return tr;
  }

  function purgeTrackers() {
    for (const [id, tr] of trackers) {
      if (frame - tr.lastSeen > TRACKER_TTL) trackers.delete(id);
    }
  }

  // Fractional-rate emitter: accumulates rate·dt, returns the whole particles due.
  function emit(tr, key, rate, dt) {
    tr[key] += rate * dt;
    const n = tr[key] | 0;
    tr[key] -= n;
    return n;
  }

  function teamColorOf(bs, group) {
    // V6 §2: a garage trail color, when set on the visual group, wins over team
    // tint for boost/spray trails (readability keeps team hulls, trails are flair).
    if (group && group.userData && typeof group.userData.trailColor === 'number') {
      return group.userData.trailColor;
    }
    const ud = group ? group.userData : null;
    if (ud) {
      if (typeof ud.teamColor === 'number') return ud.teamColor;
      if (typeof ud.teamColorHex === 'number') return ud.teamColorHex;
    }
    if (bs.team === 0 || bs.team === 'blue') return TEAM_COLORS.default.blue;
    if (bs.team === 1 || bs.team === 'orange') return TEAM_COLORS.default.orange;
    return 0xbfe6ff; // neutral energy tint when team is unknowable
  }

  // World-space anchor into _anchor. Requires _q/_pos already set for this boat.
  // boats.js contracts userData.stern; a bow anchor is derived by mirroring it
  // through the origin (boat forward = local +Z) when no explicit bow exists.
  function anchorWorld(group, name, zSign) {
    const ud = group ? group.userData : null;
    const a = ud ? ud[name] : null;
    if (a) {
      _anchor.set(a.x ?? 0, a.y ?? 0, a.z ?? 0);
    } else if (name === 'bow' && ud && ud.stern) {
      const s = ud.stern;
      _anchor.set(0, s.y ?? 0, Math.abs(s.z ?? 1.7));
    } else {
      _anchor.set(0, 0.1, 1.7 * zSign); // generic hull end
    }
    return _anchor.applyQuaternion(_q).add(_pos);
  }

  // Lingering foam bubbles after big splashes (V2 §10): a handful of slow-fade
  // surface sprites that pop (particles.js FLAG_POP). Pooled with all other foam.
  function spawnBubbles(x, z, n) {
    if (!(n > 0)) return;
    resetOpts();
    O.count = Math.min(n | 0, 24);
    _posJit.x = 1.3; _posJit.y = 0.04; _posJit.z = 1.3;
    O.posJitter = _posJit;
    O.life = 2.4; O.lifeJitter = 1.1;
    O.size = 0.16; O.sizeJitter = 0.07; O.grow = 0.03;
    O.color = BUBBLE_COLOR; O.alpha = 0.5;
    O.gravityMul = 0; O.drag = 0;
    O.pop = true;
    _tmp.set(x, 0.09, z);
    foam.spawn(_tmp, O);
  }

  function landingSplash(bs, impact) {
    const count = Math.max(6, Math.min(110, Math.round((8 + impact * 6) * mult)));
    resetOpts();
    O.count = count;
    O.radialFlat = true;
    O.radial = 2 + impact * 0.3;
    O.vel.x = bs.vx * 0.25;
    O.vel.y = 1.5 + impact * 0.35;
    O.vel.z = bs.vz * 0.25;
    _velJit.x = 0.8; _velJit.y = 1.4; _velJit.z = 0.8;
    O.velJitter = _velJit;
    O.posJitter = 0.8;
    O.life = 0.7; O.lifeJitter = 0.35;
    O.size = 0.42; O.sizeJitter = 0.22; O.grow = 1.2;
    O.color = FOAM_COLOR; O.alpha = 0.9;
    O.gravityMul = 0.85; O.drag = 0.9;
    O.dieBelowWater = true;
    _tmp.set(bs.px, Math.min(bs.py, 0.35), bs.pz);
    foam.spawn(_tmp, O);

    // Worthington crown (V2 §4/§10): a ring of droplets kicked up around the hull
    // rim, height and count scaled by impact speed. Per-droplet spawn calls stay
    // allocation-free (shared O + _tmp); landings are events, not steady state.
    const crownN = Math.max(4, Math.min(48, Math.round((5 + impact * 2.4) * mult)));
    const crownR = 1.1 + impact * 0.05;
    resetOpts();
    O.count = 1;
    O.life = 0.55 + Math.min(impact, 20) * 0.015; O.lifeJitter = 0.2;
    O.size = 0.3; O.sizeJitter = 0.12; O.grow = 0.9;
    O.color = FOAM_COLOR; O.alpha = 0.95;
    O.gravityMul = 1; O.drag = 0.6;
    O.dieBelowWater = true;
    const py = Math.min(bs.py, 0.3);
    for (let i = 0; i < crownN; i++) {
      const a = rng() * TWO_PI;
      const cx = Math.cos(a), sz = Math.sin(a);
      O.vel.x = bs.vx * 0.2 + cx * (1.2 + impact * 0.18);
      O.vel.y = 3.0 + impact * 0.55 + (rng() - 0.5) * 1.5;
      O.vel.z = bs.vz * 0.2 + sz * (1.2 + impact * 0.18);
      _tmp.set(bs.px + cx * crownR, py, bs.pz + sz * crownR);
      foam.spawn(_tmp, O);
    }

    if (impact > BUBBLE_MIN_IMPACT) {
      spawnBubbles(bs.px, bs.pz, Math.round(Math.min(impact * 0.8, 14) * Math.min(mult, 1.4)));
    }
  }

  // Public wall-splash burst (V2 §5): the conductor (main.js) samples wall probes
  // and fires this where wave crests slap the glass. pos: {x,y,z} | Vector3 |
  // [x,y,z]; intensity ~0..2 scales count, throw and bubble count.
  function splashAt(pos, intensity) {
    let px = 0, py = 0, pz = 0;
    if (Array.isArray(pos)) { px = pos[0] ?? 0; py = pos[1] ?? 0; pz = pos[2] ?? 0; }
    else if (pos) { px = pos.x ?? 0; py = pos.y ?? 0; pz = pos.z ?? 0; }
    let k = typeof intensity === 'number' && Number.isFinite(intensity) ? intensity : 1;
    if (k < 0.15) k = 0.15; else if (k > 2.5) k = 2.5;

    resetOpts();
    O.count = Math.max(4, Math.round((10 + 34 * k) * mult));
    O.radialFlat = true; O.radial = 1.8 + 3.2 * k;
    O.vel.y = 2.2 + 3.4 * k;
    _velJit.x = 0.9; _velJit.y = 1.6; _velJit.z = 0.9;
    O.velJitter = _velJit;
    O.posJitter = 0.5;
    O.life = 0.6 + 0.15 * k; O.lifeJitter = 0.25;
    O.size = 0.38; O.sizeJitter = 0.18; O.grow = 1.3;
    O.color = FOAM_COLOR; O.alpha = 0.9;
    O.gravityMul = 0.9; O.drag = 0.8;
    O.dieBelowWater = true;
    _tmp.set(px, Math.max(py, 0.18), pz);
    foam.spawn(_tmp, O);

    if (k > 0.6) spawnBubbles(px, pz, Math.round((3 + 6 * k) * Math.min(mult, 1.4)));
  }

  // --- goal shockwave ring (V2 §4): foam front synced to the physics ring ----
  function startShockwave(x, z) {
    let slot = rings[0];
    for (let i = 0; i < rings.length; i++) {
      const rg = rings[i];
      if (!rg.active) { slot = rg; break; }
      if (rg.age > slot.age) slot = rg; // all busy: recycle the oldest
    }
    slot.active = true; slot.x = x; slot.z = z; slot.age = 0; slot.acc = 0;
  }

  function updateRings(dt) {
    for (let s = 0; s < rings.length; s++) {
      const rg = rings[s];
      if (!rg.active) continue;
      rg.age += dt;
      if (rg.age >= RING_LIFE) { rg.active = false; continue; }
      const r = RING_R0 + WAKE.waveSpeed * rg.age;             // physics front
      const amp = Math.pow(0.5, rg.age / WAKE.dampingHalfLife); // physics fade
      const rate = Math.min(240, 2.0 * TWO_PI * r) * amp * mult;
      rg.acc += rate * dt;
      let n = rg.acc | 0;
      rg.acc -= n;
      if (n <= 0) continue;
      resetOpts();
      O.count = 1;
      O.life = 0.75; O.lifeJitter = 0.3;
      O.size = 0.5 + r * 0.008; O.sizeJitter = 0.2; O.grow = 1.6;
      O.color = FOAM_COLOR; O.alpha = 0.28 + 0.55 * amp;
      O.gravityMul = 0.3; O.drag = 1.4;
      O.posJitter = 0.35;
      const upV = 0.7 + 1.5 * amp;
      for (; n > 0; n--) {
        const a = rng() * TWO_PI;
        const cx = Math.cos(a), sz = Math.sin(a);
        const px = rg.x + cx * r, pz = rg.z + sz * r;
        // Clip to water the ring can actually reach: the arena, plus the goal
        // cavity behind the mouth (the physics field reflects at these walls).
        const inArena = Math.abs(px) < ARENA.halfWidth - 0.4 && Math.abs(pz) < ARENA.halfLength - 0.4;
        const inGoal = Math.abs(px) < ARENA.goal.width * 0.5 - 0.3 &&
          Math.abs(pz) < ARENA.halfLength + ARENA.goal.depth - 0.4;
        if (!inArena && !inGoal) continue;
        O.vel.x = cx * 1.5; O.vel.y = upV; O.vel.z = sz * 1.5;
        _tmp.set(px, 0.12, pz);
        foam.spawn(_tmp, O);
      }
    }
  }

  function processBoat(dt, src, visuals, isOwn, fallbackId) {
    const bs = readBoat(src, fallbackId);
    if (!bs) return;
    const group = resolveVisual(visuals, bs.id, isOwn);
    const tr = getTracker(bs.id);
    tr.lastSeen = frame;

    _q.set(bs.qx, bs.qy, bs.qz, bs.qw);
    _pos.set(bs.px, bs.py, bs.pz);
    _fwd.set(0, 0, 1).applyQuaternion(_q);
    _right.set(1, 0, 0).applyQuaternion(_q);
    const speedH = Math.hypot(bs.vx, bs.vz);

    // -- landing splash: air → water transition, sized by downward impact speed.
    // tr.velY is last frame's vertical velocity — buoyancy has usually already
    // eaten most of it by the frame the ON_WATER flag flips, so the pre-impact
    // value is the honest one.
    if (tr.seen && bs.onWater && !tr.onWater) {
      const impact = -tr.velY;
      if (impact > SPLASH_MIN_IMPACT) landingSplash(bs, impact);
    }
    tr.seen = true;

    // -- bow spray while planing fast on water
    if (bs.onWater && speedH > SPRAY_MIN_SPEED) {
      const rate = Math.min(150, 24 + (speedH - SPRAY_MIN_SPEED) * 7) * mult;
      const n = emit(tr, 'spray', rate, dt);
      if (n > 0) {
        tr.side = -tr.side; // alternate port/starboard jets off the bow chine
        anchorWorld(group, 'bow', 1);
        _anchor.y -= 0.15; // spray sheds from the waterline, not the deck
        const lat = (1.1 + speedH * 0.05) * tr.side;
        resetOpts();
        O.count = n;
        O.vel.x = bs.vx * 0.72 + _right.x * lat;
        O.vel.y = bs.vy * 0.3 + 2.2 + speedH * 0.05;
        O.vel.z = bs.vz * 0.72 + _right.z * lat;
        _velJit.x = 2.0; _velJit.y = 1.4; _velJit.z = 2.0;
        O.velJitter = _velJit;
        O.posJitter = 0.3;
        O.life = 0.55; O.lifeJitter = 0.3;
        O.size = 0.3; O.sizeJitter = 0.14; O.grow = 0.8;
        O.color = FOAM_COLOR; O.alpha = 0.8;
        O.gravityMul = 0.5; O.drag = 1.5;
        O.dieBelowWater = true;
        foam.spawn(_anchor, O);
      }
    }

    // -- rooster tail (V2 §4): tall stern plume above ~20 m/s. Velocity-inherited
    // so it trails the boat, full gravity so it arcs back to the water; foam's
    // sun-rim shader gives it the golden-hour glint.
    if (bs.onWater && speedH > ROOSTER_MIN_SPEED) {
      const over = speedH - ROOSTER_MIN_SPEED;
      const rate = Math.min(140, 26 + over * 7) * mult;
      const n = emit(tr, 'rooster', rate, dt);
      if (n > 0) {
        anchorWorld(group, 'stern', -1);
        _anchor.y -= 0.2; // plume roots at the waterline behind the transom
        resetOpts();
        O.count = n;
        O.vel.x = bs.vx * 0.5 - _fwd.x * (2.0 + over * 0.10);
        O.vel.y = bs.vy * 0.4 + 5.0 + over * 0.42;
        O.vel.z = bs.vz * 0.5 - _fwd.z * (2.0 + over * 0.10);
        _velJit.x = 0.8; _velJit.y = 1.6; _velJit.z = 0.8;
        O.velJitter = _velJit;
        O.posJitter = 0.18;
        O.life = 0.85; O.lifeJitter = 0.3;
        O.size = 0.36; O.sizeJitter = 0.16; O.grow = 1.1;
        O.color = FOAM_COLOR; O.alpha = 0.8;
        O.gravityMul = 0.95; O.drag = 0.4;
        O.dieBelowWater = true;
        foam.spawn(_anchor, O);
      }
    }

    // -- boost flame + heat streak from the stern while flag bit 32 is set
    if (bs.boosting) {
      const teamCol = teamColorOf(bs, group);
      const n = emit(tr, 'boost', 120 * mult, dt);
      const m = emit(tr, 'heat', 45 * mult, dt);
      if (n > 0 || m > 0) anchorWorld(group, 'stern', -1);
      if (n > 0) {
        resetOpts();
        O.count = n;
        O.vel.x = bs.vx * 0.5 - _fwd.x * 7.5;
        O.vel.y = bs.vy * 0.5 - _fwd.y * 7.5 + 0.4;
        O.vel.z = bs.vz * 0.5 - _fwd.z * 7.5;
        O.velJitter = 0.9;
        O.posJitter = 0.12;
        O.life = 0.17; O.lifeJitter = 0.08;
        O.size = 0.52; O.sizeJitter = 0.18; O.grow = -1.2; // flame tapers as it cools
        O.color = mixHex(teamCol, 0xffffff, 0.55);         // team-tinted hot core
        O.alpha = 0.95; O.gravityMul = 0; O.drag = 2.5;
        glow.spawn(_anchor, O);
      }
      if (m > 0) {
        resetOpts();
        O.count = m;
        O.vel.x = bs.vx * 0.85 - _fwd.x * 2.0;
        O.vel.y = bs.vy * 0.85 - _fwd.y * 2.0;
        O.vel.z = bs.vz * 0.85 - _fwd.z * 2.0;
        O.velJitter = 0.5;
        O.posJitter = 0.18;
        O.life = 0.5; O.lifeJitter = 0.2;
        O.size = 0.65; O.sizeJitter = 0.2; O.grow = 1.6;
        O.color = mixHex(teamCol, 0xfff3e0, 0.8);
        O.alpha = 0.15;
        O.gravityMul = -0.12; // heat rises
        O.drag = 1.2;
        glow.spawn(_anchor, O);
      }
    }

    // -- supersonic speed lines: near-stationary motes shed around the hull
    if (bs.supersonic) {
      const n = emit(tr, 'streak', 55 * mult, dt);
      if (n > 0) {
        resetOpts();
        O.count = n;
        O.vel.x = bs.vx * 0.06;
        O.vel.y = bs.vy * 0.06;
        O.vel.z = bs.vz * 0.06;
        O.velJitter = 0.35;
        _posJit.x = 1.4; _posJit.y = 0.8; _posJit.z = 1.4;
        O.posJitter = _posJit;
        O.life = 0.3; O.lifeJitter = 0.12;
        O.size = 0.32; O.sizeJitter = 0.1; O.grow = 0.5;
        O.color = STREAK_COLOR; O.alpha = 0.32;
        O.gravityMul = 0; O.drag = 0;
        glow.spawn(_pos, O);
      }
    }

    tr.onWater = bs.onWater;
    tr.velY = bs.vy;
  }

  // pos: {x,y,z}, Vector3, or [x,y,z]. Returns the camera-shake magnitude.
  // Explosion variants (garage goal-explosion items): flash / fireball / sparks
  // palettes per style. Index or name accepted.
  // V7.3 (John: "real explosion like bomb style, make them all unique") — each
  // variant is its own build, not a palette swap:
  //   0 CLASSIC — depth charge: double thump, billowing fireball, black smoke, ember rain
  //   1 FROST   — glacier break: ice shatter, hanging crystal twinkle, frost mist
  //   2 VOLT    — thunderclap: strobing flashes, radiating bolts, arc clusters, ion glow
  const GX_PALETTES = [
    { flash: 0xfff3d0, fire: 0xff8a2d, spark: 0xffd24d, extra: 0x2a2f33 }, // classic (extra = smoke)
    { flash: 0xeaffff, fire: 0x9fdfff, spark: 0xbfefff, extra: 0xcfe9f5 }, // frost   (extra = mist)
    { flash: 0xfff7d0, fire: 0x8a6cff, spark: 0xffe14d, extra: 0xb98cff }  // volt    (extra = ion glow)
  ];

  // Delayed sub-detonations (multi-stage bombs). Drained in update().
  const gxDelayed = [];
  let gxClock = 0;
  function gxLater(delay, fn) { gxDelayed.push({ at: gxClock + delay, fn }); }

  function goalExplosion(pos, colorHex, variant) {
    const v = typeof variant === 'number' ? variant : 0;
    const gxp = GX_PALETTES[v] ?? GX_PALETTES[0];
    let px = 0, py = 2, pz = 0;
    if (Array.isArray(pos)) { px = pos[0] ?? 0; py = pos[1] ?? 2; pz = pos[2] ?? 0; }
    else if (pos) { px = pos.x ?? 0; py = pos.y ?? 2; pz = pos.z ?? 0; }
    const cMult = Math.max(0.4, Math.min(1.2, mult));
    // V7.6 fill-rate: big soft sprites cost size², not count — scale the LARGE
    // layers down below high so a blast can't spike weaker GPUs.
    const gMult = mult >= 1.2 ? 1 : mult >= 1 ? 0.85 : 0.7;
    const ey = Math.max(py, 1.2);   // the ACTUAL entry height — top-corner goals explode top-corner

    // -- shared water response: foam ring race + spray column + bubbles ----------
    resetOpts();
    O.count = Math.round(150 * cMult);
    O.radialFlat = true; O.radial = 14;
    O.vel.y = 2.4;
    _velJit.x = 1.6; _velJit.y = 2.6; _velJit.z = 1.6;
    O.velJitter = _velJit;
    O.posJitter = 1.0;
    O.life = 1.6; O.lifeJitter = 0.5;
    O.size = 0.75; O.sizeJitter = 0.3; O.grow = 2.1;
    O.color = FOAM_COLOR; O.alpha = 0.9;
    O.gravityMul = 0.55; O.drag = 1.1;
    _tmp.set(px, 0.4, pz);
    foam.spawn(_tmp, O);

    resetOpts();
    O.count = Math.round(120 * cMult);
    O.vel.y = 17;
    _velJit.x = 2.8; _velJit.y = 6.5; _velJit.z = 2.8;
    O.velJitter = _velJit;
    _posJit.x = 1.2; _posJit.y = 0.4; _posJit.z = 1.2;
    O.posJitter = _posJit;
    O.life = 1.35; O.lifeJitter = 0.4;
    O.size = 0.6; O.sizeJitter = 0.3; O.grow = 0.9;
    O.color = FOAM_COLOR; O.alpha = 0.95;
    O.gravityMul = 1; O.drag = 0.5;
    O.dieBelowWater = true;
    _tmp.set(px, 0.6, pz);
    foam.spawn(_tmp, O);

    spawnBubbles(px, pz, Math.round(14 * cMult));

    // -- shared: team-colored motes hang in the blast -----------------------------
    resetOpts();
    O.count = Math.round(120 * cMult);
    O.radial = 15;
    O.life = 1.0; O.lifeJitter = 0.4;
    O.size = 0.55; O.sizeJitter = 0.2; O.grow = 1.3;
    O.color = (typeof colorHex === 'number' ? colorHex : 0xffffff);
    O.colorJitter = 0.25; O.alpha = 0.9;
    O.gravityMul = 0.12; O.drag = 3.2;
    _tmp.set(px, Math.max(py, 2), pz);
    glow.spawn(_tmp, O);

    // instant white-hot flash at the entry point (all variants open on this)
    const flash = (x, y, z, size, count) => {
      resetOpts();
      O.count = Math.round(count * cMult);
      O.radial = 4;
      O.life = 0.15; O.lifeJitter = 0.05;
      O.size = size; O.sizeJitter = size * 0.35; O.grow = 10;
      O.color = gxp.flash; O.alpha = 1;
      O.gravityMul = 0; O.drag = 2;
      _tmp.set(x, y, z);
      glow.spawn(_tmp, O);
    };
    flash(px, ey, pz, 3.8, 38);

    if (v === 1) {
      // ---- FROST: GLACIER BREAK -------------------------------------------------
      // shatter — fast crystal shards thrown hard, falling like hail
      resetOpts();
      O.count = Math.round(200 * cMult);
      O.radial = 38;
      O.life = 1.0; O.lifeJitter = 0.4;
      O.size = 0.22; O.sizeJitter = 0.12; O.grow = 0.2;
      O.color = gxp.fire; O.colorJitter = 0.15; O.alpha = 1;
      O.gravityMul = 1.3; O.drag = 0.7;
      O.dieBelowWater = true;
      _tmp.set(px, ey, pz);
      glow.spawn(_tmp, O);
      // hanging crystal twinkle — the air freezes and glitters in place
      resetOpts();
      O.count = Math.round(140 * cMult);
      O.radial = 11;
      O.life = 2.0; O.lifeJitter = 0.7;
      O.size = 0.3; O.sizeJitter = 0.18; O.grow = 0.12;
      O.color = gxp.spark; O.alpha = 0.95;
      O.gravityMul = 0.02; O.drag = 4.2;
      _tmp.set(px, ey, pz);
      glow.spawn(_tmp, O);
      // frost mist rolling out low over the water
      resetOpts();
      O.count = Math.round(90 * cMult);
      O.radialFlat = true; O.radial = 8;
      O.life = 2.2; O.lifeJitter = 0.6;
      O.size = 1.5 * gMult; O.sizeJitter = 0.6; O.grow = 2.6 * gMult;
      O.color = gxp.extra; O.alpha = 0.5;
      O.gravityMul = 0.02; O.drag = 2.2;
      _tmp.set(px, 0.7, pz);
      foam.spawn(_tmp, O);
      // secondary crack — the sheet gives way a beat later
      gxLater(0.18, () => {
        flash(px, ey, pz, 1.6, 14);
        resetOpts();
        O.count = Math.round(70 * cMult);
        O.radial = 20;
        O.life = 0.8; O.lifeJitter = 0.3;
        O.size = 0.2; O.sizeJitter = 0.1; O.grow = 0.2;
        O.color = gxp.spark; O.alpha = 1;
        O.gravityMul = 1.2; O.drag = 0.8;
        O.dieBelowWater = true;
        _tmp.set(px, ey, pz);
        glow.spawn(_tmp, O);
      });
    } else if (v === 2) {
      // ---- VOLT: THUNDERCLAP ------------------------------------------------------
      // radiating bolts — violent short-lived streaks straight out of the strike
      const bolts = () => {
        resetOpts();
        O.count = Math.round(150 * cMult);
        O.radial = 72;
        O.life = 0.14; O.lifeJitter = 0.06;
        O.size = 0.18; O.sizeJitter = 0.08; O.grow = 0.4;
        O.color = gxp.fire; O.colorJitter = 0.2; O.alpha = 1;
        O.gravityMul = 0; O.drag = 0.2;
        _tmp.set(px, ey, pz);
        glow.spawn(_tmp, O);
      };
      bolts();
      // ion afterglow — violet charge hanging in the air
      resetOpts();
      O.count = Math.round(120 * cMult);
      O.radial = 14;
      O.life = 1.4; O.lifeJitter = 0.5;
      O.size = 0.7 * gMult; O.sizeJitter = 0.3; O.grow = 1.8 * gMult;
      O.color = gxp.extra; O.colorJitter = 0.2; O.alpha = 0.85;
      O.gravityMul = -0.05; O.drag = 3.5;
      _tmp.set(px, ey, pz);
      glow.spawn(_tmp, O);
      // spark rain
      resetOpts();
      O.count = Math.round(80 * cMult);
      O.radial = 24;
      O.life = 0.9; O.lifeJitter = 0.35;
      O.size = 0.24; O.sizeJitter = 0.1; O.grow = 0.3;
      O.color = gxp.spark; O.alpha = 1;
      O.gravityMul = 2.0; O.drag = 0.8;
      O.dieBelowWater = true;
      _tmp.set(px, ey, pz);
      glow.spawn(_tmp, O);
      // strobe: the sky slams twice more, with arc clusters biting around the strike
      gxLater(0.09, () => { flash(px, ey, pz, 2.2, 20); bolts(); });
      gxLater(0.22, () => {
        flash(px, ey, pz, 1.5, 12);
        for (let k = 0; k < 3; k++) {
          const ax = px + (Math.random() - 0.5) * 7;
          const az = pz + (Math.random() - 0.5) * 7;
          const ay = ey + (Math.random() - 0.5) * 3;
          flash(ax, Math.max(1, ay), az, 1.0, 8);
        }
      });
    } else {
      // ---- CLASSIC: DEPTH CHARGE ---------------------------------------------------
      // tight hot core, then the billowing fireball
      resetOpts();
      O.count = Math.round(60 * cMult);
      O.radial = 7;
      O.life = 0.35; O.lifeJitter = 0.1;
      O.size = 2.0 * gMult; O.sizeJitter = 0.7; O.grow = 7.0 * gMult;
      O.color = 0xffc76a; O.alpha = 1;
      O.gravityMul = -0.1; O.drag = 2.8;
      _tmp.set(px, ey, pz);
      glow.spawn(_tmp, O);
      resetOpts();
      O.count = Math.round(210 * cMult);
      O.radial = 21;
      O.life = 0.6; O.lifeJitter = 0.22;
      O.size = 1.5 * gMult; O.sizeJitter = 0.6; O.grow = 4.8 * gMult;
      O.color = gxp.fire; O.colorJitter = 0.3; O.alpha = 0.95;
      O.gravityMul = -0.15; O.drag = 3.4;
      _tmp.set(px, ey, pz);
      glow.spawn(_tmp, O);
      // black smoke boiling up after the fire (alpha pool — additive can't go dark)
      resetOpts();
      O.count = Math.round(150 * cMult);
      O.radial = 7;
      O.vel.y = 6.5;
      _velJit.x = 2.2; _velJit.y = 3.0; _velJit.z = 2.2;
      O.velJitter = _velJit;
      O.life = 2.3; O.lifeJitter = 0.8;
      O.size = 2.0 * gMult; O.sizeJitter = 0.9; O.grow = 3.4 * gMult;
      O.color = gxp.extra; O.alpha = 0.62;
      O.gravityMul = -0.22; O.drag = 1.9;
      _tmp.set(px, ey + 0.5, pz);
      foam.spawn(_tmp, O);
      // ember rain — glowing debris arcs out and falls sizzling
      resetOpts();
      O.count = Math.round(130 * cMult);
      O.radial = 34;
      O.life = 1.1; O.lifeJitter = 0.45;
      O.size = 0.3; O.sizeJitter = 0.15; O.grow = 0.3;
      O.color = gxp.spark; O.colorJitter = 0.25; O.alpha = 1;
      O.gravityMul = 1.7; O.drag = 0.85;
      O.dieBelowWater = true;
      _tmp.set(px, ey, pz);
      glow.spawn(_tmp, O);
      // the second thump — pressure wave re-fires a beat later, then embers spray
      gxLater(0.14, () => {
        flash(px, ey, pz, 2.0, 18);
        resetOpts();
        O.count = Math.round(80 * cMult);
        O.radial = 22;
        O.life = 0.5; O.lifeJitter = 0.15;
        O.size = 0.9; O.sizeJitter = 0.4; O.grow = 2.6;
        O.color = gxp.fire; O.colorJitter = 0.25; O.alpha = 0.9;
        O.gravityMul = -0.1; O.drag = 2.6;
        _tmp.set(px, ey, pz);
        glow.spawn(_tmp, O);
      });
      gxLater(0.3, () => {
        resetOpts();
        O.count = Math.round(50 * cMult);
        O.radial = 18;
        O.life = 0.9; O.lifeJitter = 0.3;
        O.size = 0.26; O.sizeJitter = 0.12; O.grow = 0.3;
        O.color = gxp.spark; O.alpha = 1;
        O.gravityMul = 1.8; O.drag = 0.9;
        O.dieBelowWater = true;
        _tmp.set(px, ey, pz);
        glow.spawn(_tmp, O);
      });
    }

    return GOAL_SHAKE;
  }

  function kickoffRipple() {
    resetOpts();
    O.count = Math.max(12, Math.round(36 * mult));
    O.radialFlat = true; O.radial = 3.5;
    O.vel.y = 0.7;
    O.posJitter = 0.6;
    O.life = 1.1; O.lifeJitter = 0.3;
    O.size = 0.5; O.sizeJitter = 0.2; O.grow = 1.6;
    O.color = FOAM_COLOR; O.alpha = 0.32;
    O.gravityMul = 0.25; O.drag = 1.6;
    _tmp.set(0, 0.25, 0);
    foam.spawn(_tmp, O);
  }

  // Server event (protocol §7). Returns the camera-shake magnitude (0 when none).
  function onEvent(evt) {
    if (!evt) return 0;
    if (evt.kind === 'demo' && evt.pos) {
      // V7.2: the victim detonates with their own equipped explosion, colored by
      // their team; reuses the goal-explosion pipeline at the death point.
      const color = evt.victimTeam === 'orange' ? TEAM_COLORS.default.orange : TEAM_COLORS.default.blue;
      goalExplosion(evt.pos, color, evt.gx ?? 0);
      splashAt(evt.pos, 1.6);
      return 0.5; // camera shake magnitude
    }
    if (evt.kind === 'goal' || evt.kind === 'freeplayGoal') {
      const color = evt.team === 'blue' ? TEAM_COLORS.default.blue
        : evt.team === 'orange' ? TEAM_COLORS.default.orange
        : 0xffffff;
      // Shockwave ring from the scored goal's mouth — same origin the simulation
      // injects into the wake field ('orange' scored ⇒ blue's line at −halfLength).
      let mouthZ;
      if (evt.team === 'orange') mouthZ = -ARENA.halfLength;
      else if (evt.team === 'blue') mouthZ = ARENA.halfLength;
      else {
        const pz = Array.isArray(evt.pos) ? (evt.pos[2] ?? 0) : evt.pos ? (evt.pos.z ?? 0) : 0;
        mouthZ = pz < 0 ? -ARENA.halfLength : ARENA.halfLength;
      }
      startShockwave(0, mouthZ);
      return goalExplosion(evt.pos, color, typeof evt.gx === 'number' ? evt.gx : 0);
    }
    if (evt.kind === 'kickoff') kickoffRipple();
    return 0;
  }

  // renderStates: prediction.js shape { own, remotes: [...] } (ball/pads ignored here).
  // boatVisuals: id → THREE.Group (for bow/stern anchors + team color); optional —
  // effects degrade to hitbox-scale fallback anchors when a group is missing.
  function update(dt, renderStates, boatVisuals) {
    if (!(dt > 0)) return;
    frame++;
    gxClock += dt;
    for (let i = gxDelayed.length - 1; i >= 0; i--) {
      if (gxDelayed[i].at <= gxClock) {
        const d = gxDelayed[i];
        gxDelayed.splice(i, 1);
        d.fn();
      }
    }
    if (renderStates) {
      if (renderStates.own) processBoat(dt, renderStates.own, boatVisuals, true, OWN_ID);
      const remotes = renderStates.remotes;
      if (Array.isArray(remotes)) {
        for (let i = 0; i < remotes.length; i++) {
          processBoat(dt, remotes[i], boatVisuals, false, -100 - i);
        }
      }
    }
    updateRings(dt);
    if (frame % TRACKER_TTL === 0) purgeTrackers();
    foam.update(dt);
    glow.update(dt);
  }

  // Optional helper for main.js: calibrate sprite sizes to the canvas height and
  // camera FOV (world-space sprite sizes must track the projection).
  function setPixelScale(canvasHeightPx, fovDeg) {
    foam.setPixelScale(canvasHeightPx, fovDeg);
    glow.setPixelScale(canvasHeightPx, fovDeg);
  }

  // World-space sun direction for the spray rim tint (V2 §10). Call once with
  // sky.sunDir (or pass opts.sunDir to createEffects). Vector3 | {x,y,z} | [x,y,z].
  function setSunDir(dir) {
    if (!dir) return;
    let x, y, z;
    if (Array.isArray(dir)) { x = dir[0] ?? 0; y = dir[1] ?? 1; z = dir[2] ?? 0; }
    else { x = dir.x ?? 0; y = dir.y ?? 1; z = dir.z ?? 0; }
    foam.setSunDir(x, y, z);
    glow.setSunDir(x, y, z); // harmless (rim strength 0); keeps systems in lockstep
  }

  if (opts && opts.sunDir) setSunDir(opts.sunDir);

  return {
    update, onEvent, goalExplosion, splashAt, setSunDir, setPixelScale,
    systems: { foam, glow }
  };
}
