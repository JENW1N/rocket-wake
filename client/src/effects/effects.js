// Rocket Wake — effects facade (DESIGN.md §9).
// createEffects(scene, quality) → { update(dt, renderStates, boatVisuals), onEvent(evt),
// goalExplosion(pos, colorHex) }. Two pooled particle systems back everything:
// 'foam' (alpha-blended spray/splash/rings) and 'glow' (additive flames/streaks/bursts).
// Steady-state zero allocation: all spawn options, vectors and per-boat scratch live at
// module scope or in a small per-boat tracker created once when a boat first appears.

import { Quaternion, Vector3 } from 'three';
import { ParticleSystem } from './particles.js';
import { TEAM_COLORS } from '../../../shared/constants.js';
import { BOAT_FLAGS } from '../../../shared/protocol.js';

// --- visual-only tuning (gameplay numbers stay in shared/constants.js) -----
const SPRAY_MIN_SPEED = 12;    // horizontal m/s before the bow throws spray (§9)
const SPLASH_MIN_IMPACT = 3;   // downward m/s before an air→water landing splashes
const GOAL_SHAKE = 1.0;        // camera-shake magnitude returned to the caller
const FOAM_COLOR = 0xeef6fb;   // near-white sea foam
const STREAK_COLOR = 0xcfe8ff; // supersonic speed lines
const OWN_ID = '__own';        // tracker key when the predicted own state carries no id
const TRACKER_TTL = 600;       // frames a boat may vanish before its tracker is purged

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
  alpha: 1, gravityMul: 1, drag: 0, dieBelowWater: false
};

function resetOpts() {
  O.count = 0;
  O.vel.x = 0; O.vel.y = 0; O.vel.z = 0;
  O.velJitter = 0; O.posJitter = 0;
  O.radial = 0; O.radialFlat = false;
  O.life = 1; O.lifeJitter = 0;
  O.size = 0.3; O.sizeJitter = 0; O.grow = 0;
  O.color = 0xffffff; O.colorJitter = 0; O.alpha = 1;
  O.gravityMul = 1; O.drag = 0; O.dieBelowWater = false;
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

export function createEffects(scene, quality) {
  const mult = particleMultiplier(quality);
  // Foam carries the bulk (spray + splashes + goal water); glow is flames/streaks.
  const foam = new ParticleSystem(scene, {
    capacity: Math.round(4096 * mult), blending: 'alpha', seed: 0xf0a301
  });
  const glow = new ParticleSystem(scene, {
    capacity: Math.round(2048 * mult), blending: 'additive', seed: 0x610a37
  });

  // Per-boat scratch: previous-frame water contact + vertical velocity (landing
  // detection), fractional-emission accumulators, alternating spray side.
  const trackers = new Map();
  let frame = 0;

  function getTracker(id) {
    let tr = trackers.get(id);
    if (!tr) {
      tr = {
        seen: false, onWater: false, velY: 0, side: 1, lastSeen: 0,
        spray: 0, boost: 0, heat: 0, streak: 0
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
  function goalExplosion(pos, colorHex) {
    let px = 0, py = 2, pz = 0;
    if (Array.isArray(pos)) { px = pos[0] ?? 0; py = pos[1] ?? 2; pz = pos[2] ?? 0; }
    else if (pos) { px = pos.x ?? 0; py = pos.y ?? 2; pz = pos.z ?? 0; }
    const cMult = Math.max(0.4, Math.min(1.2, mult)); // burst stays in the 200–400 band

    // 1) radial foam ring racing outward across the water
    resetOpts();
    O.count = Math.round(140 * cMult);
    O.radialFlat = true; O.radial = 12;
    O.vel.y = 2.2;
    _velJit.x = 1.5; _velJit.y = 2.5; _velJit.z = 1.5;
    O.velJitter = _velJit;
    O.posJitter = 1.0;
    O.life = 1.5; O.lifeJitter = 0.5;
    O.size = 0.7; O.sizeJitter = 0.3; O.grow = 2.0;
    O.color = FOAM_COLOR; O.alpha = 0.9;
    O.gravityMul = 0.55; O.drag = 1.1;
    _tmp.set(px, 0.4, pz);
    foam.spawn(_tmp, O);

    // 2) vertical spray column
    resetOpts();
    O.count = Math.round(110 * cMult);
    O.vel.y = 15;
    _velJit.x = 2.6; _velJit.y = 6; _velJit.z = 2.6;
    O.velJitter = _velJit;
    _posJit.x = 1.2; _posJit.y = 0.4; _posJit.z = 1.2;
    O.posJitter = _posJit;
    O.life = 1.3; O.lifeJitter = 0.4;
    O.size = 0.55; O.sizeJitter = 0.3; O.grow = 0.9;
    O.color = FOAM_COLOR; O.alpha = 0.95;
    O.gravityMul = 1; O.drag = 0.5;
    O.dieBelowWater = true;
    _tmp.set(px, 0.6, pz);
    foam.spawn(_tmp, O);

    // 3) team-colored burst: violent launch into heavy drag so the motes hang
    //    mid-air and drift — the slow-mo feel without touching the clock
    resetOpts();
    O.count = Math.round(130 * cMult);
    O.radial = 15;
    O.life = 1.0; O.lifeJitter = 0.4;
    O.size = 0.55; O.sizeJitter = 0.2; O.grow = 1.3;
    O.color = (typeof colorHex === 'number' ? colorHex : 0xffffff);
    O.colorJitter = 0.25; O.alpha = 0.9;
    O.gravityMul = 0.12; O.drag = 3.2;
    _tmp.set(px, Math.max(py, 2), pz);
    glow.spawn(_tmp, O);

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
    if (evt.kind === 'goal') {
      const color = evt.team === 'blue' ? TEAM_COLORS.default.blue
        : evt.team === 'orange' ? TEAM_COLORS.default.orange
        : 0xffffff;
      return goalExplosion(evt.pos, color);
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
    if (renderStates) {
      if (renderStates.own) processBoat(dt, renderStates.own, boatVisuals, true, OWN_ID);
      const remotes = renderStates.remotes;
      if (Array.isArray(remotes)) {
        for (let i = 0; i < remotes.length; i++) {
          processBoat(dt, remotes[i], boatVisuals, false, -100 - i);
        }
      }
    }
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

  return { update, onEvent, goalExplosion, setPixelScale, systems: { foam, glow } };
}
