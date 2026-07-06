// tests/sim.test.js — DESIGN.md §10: headless Simulation integration tests.
//
// Constructs the authoritative server Simulation (waveSeed 1337), fills a 3v3
// hard-bot match, and verifies over 3600 ticks (60 s):
//   • no NaN/Infinity ever enters a boat body field or the ball state,
//   • the ball never leaves the arena (goal cavities included),
//   • at least one boat↔ball touch happens (Ball.lastTouchTick),
//   • a goal leads to a kickoff with the ball centered and every boat on its
//     MATCH.kickoffSpots position (±0.5 m),
//   • boost pad 0 pickup clears its padMask bit and refills boost,
//   • snapshot(forPlayerId) round-trips through decodeBoat/decodeBall NaN-free
//     and echoes the newest simulated input seq as ack.

import { describe, it, expect } from 'vitest';
import { Simulation } from '../server/game/simulation.js';
import { ARENA, BALL, MATCH, MOVE } from '../shared/constants.js';
import { decodeBoat, decodeBall } from '../shared/protocol.js';

const WAVE_SEED = 1337;

// Ball legal region (per task spec): goal cavities extend past the end walls.
const BALL_MAX_X = ARENA.halfWidth + 1;
const BALL_MAX_Z = ARENA.halfLength + ARENA.goal.depth + 1;
const BALL_MIN_Y = -15;
const BALL_MAX_Y = ARENA.ceiling + 2;

const NEUTRAL_INPUT = Object.freeze({
  throttle: 0, steer: 0, pitch: 0, yaw: 0, roll: 0,
  boost: false, jump: false, slide: false, jumpPressed: false
});

function make3v3(skill = 'hard') {
  const sim = new Simulation({ waveSeed: WAVE_SEED, matchSettings: { botSkill: skill } });
  const types = ['jetski', 'speedboat', 'pontoon'];
  const ids = [];
  for (let i = 0; i < 3; i++) {
    ids.push(sim.addBoat({ name: `Blue${i}`, type: types[i], team: 'blue', bot: true }));
  }
  for (let i = 0; i < 3; i++) {
    ids.push(sim.addBoat({ name: `Orange${i}`, type: types[i], team: 'orange', bot: true }));
  }
  return { sim, ids };
}

// Collects human-readable violations instead of asserting per-field (3600-tick
// loops would otherwise run tens of thousands of expect() calls).
function collectNaN(sim, tick, out) {
  for (const boat of sim.boats.values()) {
    const b = boat.state.body;
    for (const field of ['pos', 'vel', 'quat', 'angVel']) {
      const o = b[field];
      for (const k of Object.keys(o)) {
        if (!Number.isFinite(o[k])) {
          out.push(`tick ${tick}: boat ${boat.id} body.${field}.${k} = ${o[k]}`);
        }
      }
    }
    if (!Number.isFinite(boat.state.boost)) {
      out.push(`tick ${tick}: boat ${boat.id} boost = ${boat.state.boost}`);
    }
  }
  const ball = sim.ball.state;
  for (const field of ['pos', 'vel', 'spin']) {
    const o = ball[field];
    for (const k of Object.keys(o)) {
      if (!Number.isFinite(o[k])) {
        out.push(`tick ${tick}: ball ${field}.${k} = ${o[k]}`);
      }
    }
  }
}

function collectBallBounds(sim, tick, out) {
  const p = sim.ball.state.pos;
  if (!(Math.abs(p.x) <= BALL_MAX_X)) out.push(`tick ${tick}: ball x=${p.x} out of ±${BALL_MAX_X}`);
  if (!(Math.abs(p.z) <= BALL_MAX_Z)) out.push(`tick ${tick}: ball z=${p.z} out of ±${BALL_MAX_Z}`);
  if (!(p.y >= BALL_MIN_Y && p.y <= BALL_MAX_Y)) {
    out.push(`tick ${tick}: ball y=${p.y} out of [${BALL_MIN_Y}, ${BALL_MAX_Y}]`);
  }
}

// Expected kickoff XZ for a team of `n`, index `i` (blue spots are authored;
// orange mirrors z — matches simulation.js spotPosition).
function expectedSpot(team, n, i) {
  const [x, z] = MATCH.kickoffSpots[n][i];
  return team === 'orange' ? { x, z: -z } : { x, z };
}

describe('Simulation (headless 3v3, waveSeed 1337)', () => {
  it('runs 3600 ticks with no NaN, ball in bounds, and at least one ball touch', () => {
    const { sim } = make3v3('hard');
    expect(sim.startMatch()).toBe(true);

    const violations = [];
    for (let i = 0; i < 3600; i++) {
      sim.tick();
      collectBallBounds(sim, sim.tickCount, violations);
      if (sim.tickCount % 60 === 0) collectNaN(sim, sim.tickCount, violations);
      if (violations.length > 25) break; // enough evidence; don't drown the report
    }
    collectNaN(sim, sim.tickCount, violations);

    expect(violations, violations.slice(0, 25).join('\n')).toEqual([]);
    expect(sim.tickCount).toBe(3600);
    // At least one boat↔ball touch (Ball exposes last-touch for scorer attribution).
    expect(sim.ball.lastTouchTick).toBeGreaterThanOrEqual(0);
    expect(sim.ball.lastToucherId).not.toBeNull();
  });

  it('after a goal, the next kickoff centers the ball and re-seats all boats on kickoff spots', () => {
    const { sim } = make3v3('hard');
    sim.startMatch();

    // Get through the opening countdown into live play.
    let guard = 0;
    while (sim.match.phase !== 'play' && guard++ < 1200) sim.tick();
    expect(sim.match.phase).toBe('play');

    // Force a deterministic goal via PUBLIC state (DESIGN §10 sanctions this when
    // no natural goal occurs): place the ball inside blue's goal mouth just past
    // the goal line (z = −(halfLength + 0.5), inside the cavity, |x| = 0 well
    // within the 18 m mouth, y below the 7 m crossbar) moving inward at 25 m/s.
    // checkGoal fires once the center passes z = −(halfLength + BALL.radius).
    const bs = sim.ball.state;
    bs.pos.x = 0; bs.pos.y = 1.5; bs.pos.z = -(ARENA.halfLength + 0.5);
    bs.vel.x = 0; bs.vel.y = 0; bs.vel.z = -25;
    bs.spin.x = 0; bs.spin.y = 0; bs.spin.z = 0;

    let goalEvt = null;
    for (let i = 0; i < 60 && !goalEvt; i++) {
      sim.tick();
      goalEvt = sim.events.find((e) => e.kind === 'goal');
    }
    expect(goalEvt, 'forced ball into blue goal but no goal event fired').toBeTruthy();
    expect(goalEvt.team).toBe('orange'); // blue's net conceded ⇒ orange scored
    expect(sim.match.score.orange).toBe(1);

    // Goal freeze (MATCH.goalResetSeconds) then the kickoff reset begins.
    guard = 0;
    const freezeBudget = MATCH.goalResetSeconds * 60 + 300;
    while (sim.match.phase !== 'countdown' && guard++ < freezeBudget) sim.tick();
    expect(sim.match.phase).toBe('countdown');

    // Ball back at center spawn (Ball.reset() swaps in a fresh state object).
    const ball = sim.ball.state;
    expect(ball.pos.x).toBeCloseTo(0, 6);
    expect(ball.pos.z).toBeCloseTo(0, 6);
    expect(ball.pos.y).toBeCloseTo(BALL.spawnHeight, 6);
    expect(Math.hypot(ball.vel.x, ball.vel.y, ball.vel.z)).toBeCloseTo(0, 6);

    // Every boat on its team's kickoff spot (insertion order, ±0.5 m).
    const byTeam = { blue: [], orange: [] };
    for (const b of sim.boats.values()) byTeam[b.team].push(b);
    for (const team of ['blue', 'orange']) {
      const members = byTeam[team];
      expect(members.length).toBe(3);
      members.forEach((boat, i) => {
        const want = expectedSpot(team, members.length, i);
        const p = boat.state.body.pos;
        expect(Math.abs(p.x - want.x), `${team}[${i}] x: ${p.x} vs ${want.x}`).toBeLessThanOrEqual(0.5);
        expect(Math.abs(p.z - want.z), `${team}[${i}] z: ${p.z} vs ${want.z}`).toBeLessThanOrEqual(0.5);
      });
    }
  });

  it('driving over boost pad 0 clears its padMask bit and refills boost', () => {
    const sim = new Simulation({ waveSeed: WAVE_SEED });
    const id = sim.addBoat({ playerId: 'driver', name: 'Driver', type: 'jetski', team: 'blue' });
    const boat = sim.getBoat(id);

    // Park 8 m short of pad 0 facing it (yaw 0 = +z) and hold full throttle.
    // Lobby warmup phase runs full physics, so the boat genuinely drives over it.
    const [padX, padZ] = MOVE.pads[0];
    boat.respawn({ x: padX, y: 0, z: padZ - 8 }, 0);
    expect(sim.padMask & 1, 'pad 0 should start available').toBe(1);
    const startBoost = boat.state.boost; // MOVE.boostStart

    sim.setInput(id, { ...NEUTRAL_INPUT, throttle: 1 }, 1);
    let pickupTick = -1;
    for (let i = 0; i < 240 && pickupTick < 0; i++) {
      sim.tick();
      if ((sim.padMask & 1) === 0) pickupTick = sim.tickCount;
    }

    expect(pickupTick, 'boat never collected pad 0 within 4 s of driving').toBeGreaterThan(0);
    expect(sim.padMask & 1).toBe(0);
    // Pad 0 is a big pad (+100): boost pins to max — passive regen alone could
    // only have reached ~50 in 4 s, so this proves the pad credited the boat.
    expect(boat.state.boost).toBe(MOVE.boostMax);
    expect(boat.state.boost).toBeGreaterThan(startBoost);
  });

  it('snapshot(forPlayerId) round-trips through decodeBoat/decodeBall and acks the stored seq', () => {
    const sim = new Simulation({ waveSeed: WAVE_SEED });
    const pid = sim.addBoat({ playerId: 'human-1', name: 'Human', type: 'yacht', team: 'blue' });
    sim.addBoat({ name: 'Bot', type: 'pontoon', team: 'orange', bot: true });

    sim.setInput(pid, { ...NEUTRAL_INPUT, throttle: 1, boost: true }, 7);
    sim.tick(); // input seq 7 is simulated this tick → becomes the snapshot ack

    const snap = sim.snapshot(pid);
    expect(snap.t).toBe('snap');
    expect(snap.tick).toBe(1);
    expect(snap.ack).toBe(7);

    expect(snap.state.boats.length).toBe(2);
    for (const arr of snap.state.boats) {
      const d = decodeBoat(arr);
      for (const field of ['pos', 'quat', 'vel', 'angVel']) {
        for (const k of Object.keys(d[field])) {
          expect(Number.isFinite(d[field][k]), `decoded boat ${d.id} ${field}.${k}`).toBe(true);
        }
      }
      expect(Number.isFinite(d.boost)).toBe(true);
      expect(Number.isInteger(d.flags)).toBe(true);
    }

    // Decoded own boat matches live state within the wire's 3-decimal rounding.
    const own = decodeBoat(snap.state.boats.find((a) => a[0] === pid));
    const p = sim.getBoat(pid).state.body.pos;
    expect(own.pos.x).toBeCloseTo(p.x, 3);
    expect(own.pos.y).toBeCloseTo(p.y, 3);
    expect(own.pos.z).toBeCloseTo(p.z, 3);

    const ball = decodeBall(snap.state.ball);
    for (const field of ['pos', 'vel', 'spin']) {
      for (const k of Object.keys(ball[field])) {
        expect(Number.isFinite(ball[field][k]), `decoded ball ${field}.${k}`).toBe(true);
      }
    }
    expect(ball.pos.y).toBeCloseTo(BALL.spawnHeight, 1); // ball barely moves in one tick

    // Unknown players get ack 0, never a crash.
    expect(sim.snapshot('nobody').ack).toBe(0);
  });
});
