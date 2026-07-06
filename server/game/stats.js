// server/game/stats.js — V9.5 per-player match stats (John: RLCS-canon end board).
//
// Tracks GOALS / ASSISTS / SAVES / SHOTS / DEMOS / BALL TOUCHES per boat, plus an
// RL-style SCORE built from canon point values. Fed by Simulation at the exact
// hooks the events already flow through (fresh ball touches, goalScored,
// _demolish) — only during real 'play', never in warmup or celebrations.
//
// Shot/save detection is projectile geometry: after a touch, the ball is
// "goal-bound" toward an end wall when its straight-line + gravity path crosses
// that goal plane inside the mouth within SHOT_HORIZON seconds. A goal-bound
// touch registers a SHOT for the toucher and arms a pending shot at the
// defending net; a later defending-team touch that leaves the ball no longer
// goal-bound is that defender's SAVE. Assists are the RL rule simplified: the
// scorer's teammate whose pass (their last touch) came within ASSIST_WINDOW of
// the goal. Deterministic — pure functions of sim state and tick numbers.

import { ARENA, GRAVITY, TICK_RATE } from '../../shared/constants.js';

// RL-canon point values (Rocket League scoring table).
export const POINTS = Object.freeze({
  goal: 100, assist: 50, save: 50, shot: 20, demo: 25
});

const SHOT_HORIZON_S = 3;      // goal-bound = reaches the plane within this
const SHOT_MARGIN = 1.5;       // meters of slack around the mouth (near-misses read as shots)
const PENDING_SHOT_TICKS = 3 * TICK_RATE;
const ASSIST_WINDOW_TICKS = 5 * TICK_RATE;
const TOUCH_DEBOUNCE_TICKS = 15;   // dribble carries aren't 60 touches/second
const SHOT_DEBOUNCE_TICKS = 45;    // one shot per meaningful strike

// Does the ball's current flight cross the z = sign·halfLength goal plane
// inside the mouth within the horizon? (sign −1 = blue's net, +1 = orange's.)
export function goalBound(pos, vel, sign) {
  const plane = sign * ARENA.halfLength;
  const dz = plane - pos.z;
  if (vel.z * sign <= 0.5) return false;          // not moving at that wall (or barely)
  const t = dz / vel.z;
  if (t <= 0 || t > SHOT_HORIZON_S) return false;
  const x = pos.x + vel.x * t;
  if (Math.abs(x) > ARENA.goal.width / 2 + SHOT_MARGIN) return false;
  // Height at the plane under ball gravity. The WATER is the floor: a ball that
  // would dip "below zero" skims the surface and arrives LOW — that's a shot,
  // not a miss. Only a ball still above the bar at the plane is rejected.
  const y = pos.y + vel.y * t - 0.5 * GRAVITY * t * t;
  return y < ARENA.goal.height + SHOT_MARGIN;
}

function freshRow() {
  return { touches: 0, goals: 0, assists: 0, saves: 0, shots: 0, demos: 0 };
}

export class MatchStats {
  constructor() {
    this.rows = new Map();            // boatId → counters
    this._lastTouchTick = new Map();  // boatId → tick of last COUNTED touch
    this._lastShotTick = new Map();   // boatId → tick of last registered shot
    // Per-team history of the two most recent distinct touchers: [{id, tick}, …]
    this._touchHist = { blue: [], orange: [] };
    // One armed shot per net. Keyed by the SIGN of the net being attacked.
    this._pending = { '-1': null, '1': null };
  }

  _row(id) {
    let r = this.rows.get(id);
    if (!r) { r = freshRow(); this.rows.set(id, r); }
    return r;
  }

  // Fresh boat↔ball contact during 'play'. ballState is the post-impulse state.
  touch(boat, ballState, tick) {
    const id = boat.id;
    const last = this._lastTouchTick.get(id) ?? -1e9;
    if (tick - last >= TOUCH_DEBOUNCE_TICKS) {
      this._row(id).touches++;
      this._lastTouchTick.set(id, tick);
    }

    // Team touch history (assists): newest-first, distinct ids, keep two.
    const hist = this._touchHist[boat.team];
    if (hist.length && hist[0].id === id) {
      hist[0].tick = tick;
    } else {
      hist.unshift({ id, tick });
      if (hist.length > 2) hist.length = 2;
    }

    // Attack direction: blue defends −z, so blue SHOOTS at +1; orange at −1.
    const attackSign = boat.team === 'blue' ? 1 : -1;
    const ownSign = -attackSign;

    // SAVE: an armed opponent shot at our net that this touch defused.
    const threat = this._pending[String(ownSign)];
    if (threat && threat.team !== boat.team) {
      if (tick <= threat.until && !goalBound(ballState.pos, ballState.vel, ownSign)) {
        this._row(id).saves++;
        this._pending[String(ownSign)] = null;
      } else if (tick > threat.until) {
        this._pending[String(ownSign)] = null; // stale threat expired unplayed
      }
    }

    // SHOT: this touch sent the ball at the opponent's mouth.
    if (goalBound(ballState.pos, ballState.vel, attackSign)) {
      const lastShot = this._lastShotTick.get(id) ?? -1e9;
      if (tick - lastShot >= SHOT_DEBOUNCE_TICKS) {
        this._row(id).shots++;
        this._lastShotTick.set(id, tick);
      }
      this._pending[String(attackSign)] = { team: boat.team, by: id, until: tick + PENDING_SHOT_TICKS };
    } else if (threat && threat.team === boat.team) {
      // Our own armed shot got touched by us again (dribble) — keep it armed.
    }
  }

  // Goal for `team`, attributed to scorer (may be null on own goals).
  goal(scorerId, team, tick) {
    this._pending['-1'] = null;
    this._pending['1'] = null;
    if (scorerId == null) return;
    this._row(scorerId).goals++;
    const hist = this._touchHist[team];
    // Assister: the OTHER most-recent teammate toucher, close enough to the goal.
    const mate = hist.find((h) => h.id !== scorerId);
    if (mate && tick - mate.tick <= ASSIST_WINDOW_TICKS) {
      this._row(mate.id).assists++;
    }
    this._touchHist.blue.length = 0;
    this._touchHist.orange.length = 0;
  }

  demo(attackerId) {
    this._row(attackerId).demos++;
  }

  scoreOf(r) {
    return r.goals * POINTS.goal + r.assists * POINTS.assist + r.saves * POINTS.save +
      r.shots * POINTS.shot + r.demos * POINTS.demo;
  }

  // Full table for the end board. boats: iterable of { id, name, team, bot }.
  table(boats) {
    const out = [];
    for (const b of boats) {
      const r = this.rows.get(b.id) ?? freshRow();
      out.push({
        id: b.id, name: b.name, team: b.team, bot: !!b.bot,
        goals: r.goals, assists: r.assists, saves: r.saves,
        shots: r.shots, demos: r.demos, touches: r.touches,
        score: this.scoreOf(r)
      });
    }
    // Blue first, then orange; each side by score descending (board order).
    out.sort((a, b) => (a.team === b.team ? b.score - a.score : a.team === 'blue' ? -1 : 1));
    return out;
  }
}
