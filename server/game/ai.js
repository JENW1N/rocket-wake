// server/game/ai.js — utility-role bot brain.
//
// Bots are honest: botInput() returns the exact §5 input shape a human client
// would send, and everything here is deterministic — randomness only via
// mulberry32 (seeded per boat), time only via the `tick` argument.
//
// Roles, re-evaluated every difficulty.reactionTicks (the reaction delay):
//   defend : ball moving fast toward our goal and no teammate is nearer our
//            goal → drive to a linear intercept point on the ball's path and
//            dodge-save when the arrival times line up.
//   attack : nearest teammate to the ball → drive to a point slightly behind
//            the ball on the ball→enemy-goal line so contact shoves it
//            goalward; boost when far and aligned; jump+dodge into the ball
//            when close, lined up, and closing.
//   rotate : everyone else → own back-post area (far post from the ball),
//            then hold station facing the play.

import { Vector3, Quaternion } from 'three';
import { AI, ARENA, BALL, BOATS, MOVE } from '../../shared/constants.js';
import { mulberry32 } from '../../shared/waves.js';

// --- per-boat memory ---------------------------------------------------------
// Keyed by the boat state object itself (WeakMap: entries die with the boat).
// Each brain gets its own mulberry32 stream, seeded from a module counter —
// boat creation order is deterministic in the sim, so runs replay identically.

const brains = new WeakMap();
let seedCounter = 1;

function getBrain(state) {
  let b = brains.get(state);
  if (b) return b;
  // Prefer the deterministic waveSeed-derived seed plumbed through boat.js
  // (state.botSeed): it survives respawns and repeats across sims in one process
  // (rematch, tests). The module counter is only a fallback for states that never
  // got one (e.g. a disconnected human's boat driven by a bot).
  const seed = state.botSeed !== undefined
    ? ((state.botSeed >>> 0) ^ 0x5f356495) >>> 0
    : (Math.imul(seedCounter++, 0x9e3779b1) ^ 0x5f356495) >>> 0;
  b = {
    rng: mulberry32(seed),
    nextThink: -1,          // tick of the next decision refresh
    role: 'attack',
    tx: 0, tz: 0,           // current drive target (world XZ)
    noiseX: 0, noiseZ: 0,   // aim noise applied to the target, refreshed per think
    allowBoost: true,       // boost budget roll for this think period
    dodgeArmed: false,      // dodgeSkill roll for this think period
    avoidBias: 0,           // steer bias to skirt big wakes while rotating
    jumpTick: -1,           // tick of first jump press (-1 = no sequence active)
    dodgeTick: -1,          // tick of second press (the dodge)
    cooldownUntil: 0,       // no new jump sequence before this tick
    input: {
      throttle: 0, steer: 0, pitch: 0, yaw: 0, roll: 0,
      boost: false, jump: false, slide: false, jumpPressed: false
    }
  };
  brains.set(state, b);
  return b;
}

// --- module-scope temps (botInput runs per bot per tick: zero alloc) ---------
const _quat = new Quaternion();
const _quatInv = new Quaternion();
const _fwd = new Vector3();
const _local = new Vector3();
const _stats = { mateCloserToBall: false, mateCloserToGoal: false };

function clamp1(v) { return Number.isFinite(v) ? (v < -1 ? -1 : v > 1 ? 1 : v) : 0; }
function clampRange(v, lo, hi) {
  return Number.isFinite(v) ? (v < lo ? lo : v > hi ? hi : v) : (lo + hi) * 0.5;
}

// Ball may arrive as shared ball state ({pos, vel, ...}), a raw physics body,
// or a thin server entity wrapping either. Resolve to something with pos+vel.
function resolveBall(b) {
  if (!b) return null;
  if (b.pos && b.vel) return b;
  if (b.body && b.body.pos && b.body.vel) return b.body;
  if (b.state) return resolveBall(b.state);
  return null;
}

// Scan teammates via sim.boats (Map or array of entities/states — accessed
// defensively; if the sim doesn't expose it, this bot just plays solo striker).
function scanTeam(sim, self, ballX, ballZ, ownGoalZ) {
  _stats.mateCloserToBall = false;
  _stats.mateCloserToGoal = false;
  const src = sim && sim.boats;
  if (!src) return _stats;
  const p = self.body.pos;
  const myBall = (p.x - ballX) * (p.x - ballX) + (p.z - ballZ) * (p.z - ballZ);
  const myGoal = p.x * p.x + (p.z - ownGoalZ) * (p.z - ownGoalZ);
  const it = typeof src.values === 'function' ? src.values() : src;
  for (const item of it) {
    const s = item && item.state && item.state.body ? item.state : item;
    if (!s || !s.body || s === self || s.team !== self.team) continue;
    const q = s.body.pos;
    const dBall = (q.x - ballX) * (q.x - ballX) + (q.z - ballZ) * (q.z - ballZ);
    const dGoal = q.x * q.x + (q.z - ownGoalZ) * (q.z - ownGoalZ);
    if (dBall < myBall - 1e-6) _stats.mateCloserToBall = true;
    if (dGoal < myGoal - 1e-6) _stats.mateCloserToGoal = true;
  }
  return _stats;
}

// Linear intercept: walk the ball's straight-line path and take the first
// point the bot can beat the ball to. Ignores gravity/bounces by design —
// the reaction-delay re-think corrects the estimate every few ticks anyway.
function interceptTarget(brain, state, ballP, ballV, ownGoalZ) {
  const p = state.body.pos;
  const stats = BOATS[state.type] || BOATS.jetski;
  const speedEst = Math.max(8, stats.maxSpeed * 0.85);
  for (let tau = 0.2; tau <= 2.6; tau += 0.2) {
    const px = ballP.x + ballV.x * tau;
    const pz = ballP.z + ballV.z * tau;
    if (Math.abs(px) > ARENA.halfWidth || Math.abs(pz) > ARENA.halfLength) break; // wall bounce — stop extrapolating
    const d = Math.hypot(px - p.x, pz - p.z);
    if (d / speedEst <= tau) { brain.tx = px; brain.tz = pz; return; }
  }
  // Can't beat the ball anywhere on its line: fall back to blocking the net.
  const halfMouth = ARENA.goal.width * 0.5 - 1;
  brain.tx = clampRange(ballP.x, -halfMouth, halfMouth);
  brain.tz = ownGoalZ - Math.sign(ownGoalZ) * 4;
}

// Decision refresh — runs every difficulty.reactionTicks (+ small jitter).
function think(brain, sim, state, ballP, ballV, diff, tick, ownGoalZ) {
  const rng = brain.rng;
  brain.nextThink = tick + Math.max(1, diff.reactionTicks | 0) + ((rng() * 3) | 0);

  const noiseMag = diff.aimNoise * 9; // easy ±~2.7 m, hard ±~0.45 m
  brain.noiseX = (rng() * 2 - 1) * noiseMag;
  brain.noiseZ = (rng() * 2 - 1) * noiseMag;
  brain.allowBoost = rng() < diff.boostUse;
  brain.dodgeArmed = rng() < diff.dodgeSkill;

  scanTeam(sim, state, ballP.x, ballP.z, ownGoalZ);

  // Threat check: ball heading for our goal line fast, arriving soon?
  const sgn = ownGoalZ > 0 ? 1 : -1;
  const vTowardOwn = ballV.z * sgn;
  let threat = false;
  if (vTowardOwn > 6) {
    const timeToLine = ((ownGoalZ - ballP.z) * sgn) / Math.max(vTowardOwn, 1e-3);
    threat = timeToLine < 3.2;
  }

  if (threat && !_stats.mateCloserToGoal) {
    brain.role = 'defend';
    interceptTarget(brain, state, ballP, ballV, ownGoalZ);
    brain.tx += brain.noiseX * 0.5;
    brain.tz += brain.noiseZ * 0.5;
  } else if (!_stats.mateCloserToBall) {
    brain.role = 'attack';
    // Point on the enemy-goal→ball line, extended slightly past the ball, so
    // driving through it sends the ball toward the enemy net.
    const stats = BOATS[state.type] || BOATS.jetski;
    let dx = ballP.x, dz = ballP.z + ownGoalZ; // ball − enemyGoal (enemyGoal = {0, −ownGoalZ})
    const len = Math.hypot(dx, dz);
    if (len > 1e-4) { dx /= len; dz /= len; } else { dx = 0; dz = sgn; }
    const standoff = BALL.radius + stats.hitbox[0] * 0.5 + 1.2;
    brain.tx = ballP.x + dx * standoff + brain.noiseX;
    brain.tz = ballP.z + dz * standoff + brain.noiseZ;
  } else {
    brain.role = 'rotate';
    // Back post = far post from the ball, ~11 m off our goal line.
    const side = ballP.x >= 0 ? -1 : 1;
    brain.tx = side * (ARENA.goal.width * 0.5 + 4) + brain.noiseX * 0.5;
    brain.tz = ownGoalZ - sgn * 11 + brain.noiseZ * 0.5;
  }

  // Wake sense: rotating/defending bots skirt big wakes instead of launching
  // off them (attackers take the launch). Defensive accessor — no-op if the
  // sim doesn't expose its wake field.
  brain.avoidBias = 0;
  if (brain.role !== 'attack' && sim && sim.wake && typeof sim.wake.sample === 'function') {
    const ax = state.body.pos.x + _fwd.x * 7;
    const az = state.body.pos.z + _fwd.z * 7;
    const h = sim.wake.sample(ax, az);
    if (Number.isFinite(h) && h > 0.45) brain.avoidBias = rng() < 0.5 ? -0.55 : 0.55;
  }

  brain.tx = clampRange(brain.tx, -(ARENA.halfWidth - 2), ARENA.halfWidth - 2);
  brain.tz = clampRange(brain.tz, -(ARENA.halfLength - 2), ARENA.halfLength - 2);
}

// --- the public entry --------------------------------------------------------

export function botInput(sim, boatState, ballState, difficulty, tick) {
  const brain = getBrain(boatState);
  const inp = brain.input;

  // Neutral defaults every tick; role logic layers on top.
  inp.throttle = 1; inp.steer = 0; inp.pitch = 0; inp.yaw = 0; inp.roll = 0;
  inp.boost = false; inp.jump = false; inp.slide = false; inp.jumpPressed = false;

  const diff = (typeof difficulty === 'string' ? AI[difficulty] : difficulty) || AI.medium;
  const now = Number.isFinite(tick) ? tick | 0 : ((sim && sim.tickCount) | 0);

  const body = boatState && boatState.body;
  const ball = resolveBall(ballState);
  if (!body || !body.pos || !body.quat || !ball) { inp.throttle = 0; return inp; }
  const pos = body.pos, vel = body.vel;
  const ballP = ball.pos, ballV = ball.vel;

  const ownGoalZ = (boatState.team === 1 || boatState.team === 'orange')
    ? ARENA.halfLength : -ARENA.halfLength;

  // World forward (local +Z). Needed by think() for wake lookahead too.
  _quat.set(body.quat.x, body.quat.y, body.quat.z, body.quat.w);
  _fwd.set(0, 0, 1).applyQuaternion(_quat);

  if (brain.nextThink < 0 || now >= brain.nextThink) {
    think(brain, sim, boatState, ballP, ballV, diff, now, ownGoalZ);
  }

  // Planar forward direction (for steering).
  let fx = _fwd.x, fz = _fwd.z;
  const fl = Math.hypot(fx, fz);
  if (fl > 1e-4) { fx /= fl; fz /= fl; } else { fx = 0; fz = 1; }

  // Signed angle boat-forward → drive target, measured in STEER space (V2 §1 canon:
  // steer +1 = clockwise from above, +Z toward −X). Positive = target on the
  // steer=+1 side, so inp.steer = k·angT turns toward the target with no sign flip.
  let dx = brain.tx - pos.x, dz = brain.tz - pos.z;
  const distT = Math.hypot(dx, dz);
  if (distT > 1e-4) { dx /= distT; dz /= distT; } else { dx = fx; dz = fz; }
  const angT = Math.atan2(fx * dz - fz * dx, fx * dx + fz * dz);

  // Same steer-space signed angle to the ball itself (dodge aim + facing the play).
  const bdx = ballP.x - pos.x, bdy = ballP.y - pos.y, bdz = ballP.z - pos.z;
  const ballDist = Math.max(Math.hypot(bdx, bdy, bdz), 1e-4);
  const ballDistXZ = Math.max(Math.hypot(bdx, bdz), 1e-4);
  const angBall = Math.atan2(
    fx * (bdz / ballDistXZ) - fz * (bdx / ballDistXZ),
    fx * (bdx / ballDistXZ) + fz * (bdz / ballDistXZ)
  );

  // Closing speed: relative velocity projected onto boat→ball.
  const closing = ((vel.x - ballV.x) * bdx + (vel.y - ballV.y) * bdy + (vel.z - ballV.z) * bdz) / ballDist;

  inp.steer = clamp1(angT * 2.2);
  inp.yaw = inp.steer;
  inp.slide = !!boatState.onSurface && Math.abs(angT) > 1.9; // powerslide the U-turn

  // Shot line: ball → enemy goal center (XZ, unit). Used to decide whether a
  // touch RIGHT NOW would send the ball goalward — contact direction is what
  // scores, not proximity.
  let shotX = -ballP.x, shotZ = -ownGoalZ - ballP.z;
  const shotLen = Math.hypot(shotX, shotZ);
  if (shotLen > 1e-4) { shotX /= shotLen; shotZ /= shotLen; }
  else { shotX = 0; shotZ = ownGoalZ > 0 ? -1 : 1; }
  const shotAlign = (bdx / ballDistXZ) * shotX + (bdz / ballDistXZ) * shotZ;
  const fwdAlign = fx * shotX + fz * shotZ;

  // Finishing: the standoff point is a STAGING target, not a shooting line.
  // Once the bot is on the far side of the ball (driving through it is goalward),
  // steer through the ball itself with a small lead so the touch aims at the net.
  if (brain.role === 'attack' && boatState.onSurface && shotAlign > 0.55 && ballDistXZ < 26) {
    const spd = Math.max(Math.hypot(vel.x, vel.z), 8);
    const tau = Math.min(0.5, ballDistXZ / spd);
    let lx = ballP.x + ballV.x * tau - pos.x;
    let lz = ballP.z + ballV.z * tau - pos.z;
    const ll = Math.hypot(lx, lz);
    if (ll > 1e-4) { lx /= ll; lz /= ll; } else { lx = fx; lz = fz; }
    const angShoot = Math.atan2(fx * lz - fz * lx, fx * lx + fz * lz);
    inp.steer = clamp1(angShoot * 2.6);
    inp.yaw = inp.steer;
    inp.slide = false;
    if (brain.allowBoost && boatState.boost > 6 && Math.abs(angShoot) < 0.15 && ballDistXZ > 6) {
      inp.boost = true; // committed shot run — close the gap hard
    }
  }

  if (brain.role === 'rotate' && distT < 6) {
    // Holding the back post: face the play, keep the throttle light.
    inp.steer = clamp1(angBall * 1.6);
    inp.yaw = inp.steer;
    inp.throttle = Math.abs(angBall) > 0.4 ? 0.3 : 0;
    inp.slide = false;
  }
  if (brain.avoidBias !== 0) inp.steer = clamp1(inp.steer + brain.avoidBias);

  // --- air control -----------------------------------------------------------
  const dodging = !!(boatState.dodge && boatState.dodge.active);
  if (!boatState.onSurface) {
    if (dodging) {
      inp.pitch = 0; inp.yaw = 0; inp.steer = 0; // let the flip play out
    } else {
      // Pitch the nose onto the ball (works with yaw for crude aerials and
      // clean nose-first wake landings). Pitch sign: +1 = nose UP (S key),
      // matching boatSim/input.js — ball above the nose needs positive pitch.
      _quatInv.copy(_quat).invert();
      _local.set(bdx / ballDist, bdy / ballDist, bdz / ballDist).applyQuaternion(_quatInv);
      const pitchErr = Math.atan2(_local.y, Math.max(_local.z, 0.15));
      inp.pitch = clamp1(pitchErr * 1.6);
    }
  }

  // --- boost ------------------------------------------------------------------
  const speed = Math.hypot(vel.x, vel.y, vel.z);
  if (brain.allowBoost && boatState.boost > 6 && speed < MOVE.maxSpeed - 1 && !dodging) {
    if (boatState.onSurface) {
      if (brain.role !== 'rotate' && distT > 16 && Math.abs(angT) < 0.18) inp.boost = true;
    } else if (diff.dodgeSkill >= 0.6 && ballP.y > 2.5) {
      // Aerial-lite: only burn boost airborne when the nose is on the ball.
      const dot = (_fwd.x * bdx + _fwd.y * bdy + _fwd.z * bdz) / ballDist;
      if (dot > 0.92) inp.boost = true;
    }
  }

  // --- jump + dodge sequence ---------------------------------------------------
  // Two-stage, tick-scheduled: first jump, then (after a skill-scaled delay)
  // a second press with forward pitch = front dodge into the ball. Used both
  // for attacking pokes and defensive saves; dodgeSkill gates arming and the
  // reaction-time of the second press.
  const stats = BOATS[boatState.type] || BOATS.jetski;
  if (
    brain.jumpTick < 0 && now >= brain.cooldownUntil && brain.dodgeArmed &&
    brain.role !== 'rotate' && !!boatState.onSurface &&
    ballDist < stats.hitbox[0] * 0.5 + BALL.radius + 4.5 &&
    closing > 3 && Math.abs(angBall) < 0.3 && bdy < 4.5 &&
    // Attackers only poke when the poke is goalward (defenders clear any way
    // they can) — un-aimed dodges are what bury the ball in corners.
    (brain.role !== 'attack' || fwdAlign > 0.25)
  ) {
    brain.jumpTick = now;
    brain.dodgeTick = now + 3 + Math.round((1 - diff.dodgeSkill) * 5);
    brain.cooldownUntil = now + 75;
  }

  if (brain.jumpTick >= 0) {
    if (now === brain.jumpTick) {
      inp.jump = true;
      inp.jumpPressed = true; // short hop — release immediately, no hold-force
      inp.slide = false;
    } else if (now >= brain.dodgeTick) {
      if (boatState.hasFlip) {
        inp.jump = true;
        inp.jumpPressed = true;
        inp.pitch = -1; // stick forward (W, pitch −1) = front dodge into the ball
        inp.yaw = 0;
        inp.roll = 0;
        inp.steer = clampRange(angBall, -0.5, 0.5); // slight diagonal toward the ball
      }
      brain.jumpTick = -1;
      brain.dodgeTick = -1;
    }
  }

  // --- final scrub: never emit NaN, everything clamped -------------------------
  inp.throttle = clamp1(inp.throttle);
  inp.steer = clamp1(inp.steer);
  inp.pitch = clamp1(inp.pitch);
  inp.yaw = clamp1(inp.yaw);
  inp.roll = clamp1(inp.roll);
  inp.boost = !!inp.boost;
  inp.jump = !!inp.jump;
  inp.slide = !!inp.slide;
  inp.jumpPressed = !!inp.jumpPressed;
  return inp;
}
