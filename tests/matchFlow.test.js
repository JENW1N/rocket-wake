// tests/matchFlow.test.js — V7.3 match-flow rules (John):
//   • goal celebration does NOT freeze boats (only countdown/over gate movement),
//     and the ball is out of play for exactly the celebration phase
//   • at 0:00 the match keeps running while the ball is airborne (RL canon) and
//     ends the moment it touches water
//   • horn goals: walk-off winner ends after the celebration; an equalizer at the
//     horn sends the next kickoff into overtime

import { describe, it, expect } from 'vitest';
import { Match } from '../server/game/match.js';
import { MATCH, TICK_RATE } from '../shared/constants.js';

function playMatch() {
  const events = [];
  const m = new Match({ lengthSeconds: 10, onEvent: (e) => events.push(e), onKickoffReset: () => {} });
  m.start();
  for (let i = 0; i <= MATCH.countdownSeconds * TICK_RATE + 1 && m.phase !== 'play'; i++) m.tick(true);
  return { m, events };
}

function runOutClock(m) {
  // burn regulation with the ball airborne so the clock zeroes without ending
  for (let i = 0; i < 10 * TICK_RATE + 5; i++) m.tick(false);
}

describe('V7.3 match flow', () => {
  it('goal celebration: boats free, ball removed; countdown still gates', () => {
    const { m } = playMatch();
    m.goalScored('blue', 'p1', { x: 0, y: 1, z: 75 });
    expect(m.phase).toBe('goal');
    expect(m.gatesMovement).toBe(false);   // celebration = free driving
    expect(m.ballRemoved).toBe(true);      // …with the ball out of play
    for (let i = 0; i < MATCH.goalResetSeconds * TICK_RATE + 1; i++) m.tick(true);
    expect(m.phase).toBe('countdown');
    expect(m.gatesMovement).toBe(true);
    expect(m.ballRemoved).toBe(false);
  });

  it('0:00 with the ball in the air: play continues until it touches water', () => {
    const { m } = playMatch();
    m.goalScored('blue', 'p1', { x: 0, y: 1, z: 75 }); // 1–0 so zeroing must END, not OT
    while (m.phase !== 'play') m.tick(true);
    runOutClock(m);
    expect(m.clockDisplay).toBe(0);
    expect(m.phase).toBe('play');          // still going — ball never landed
    m.tick(false);
    expect(m.phase).toBe('play');
    m.tick(true);                          // touchdown
    expect(m.phase).toBe('over');
  });

  it('0:00 tied: touchdown sends it to an overtime kickoff, not over', () => {
    const { m } = playMatch();
    runOutClock(m);
    expect(m.phase).toBe('play');
    m.tick(true);
    expect(m.overtime).toBe(true);
    expect(m.phase).toBe('countdown');
  });

  it('walk-off horn goal ends after the celebration; horn equalizer forces overtime', () => {
    // walk-off: leading goal scored during the stoppage
    let { m } = playMatch();
    runOutClock(m);
    m.goalScored('blue', 'p1', { x: 0, y: 4, z: 75 });
    expect(m.phase).toBe('goal');
    for (let i = 0; i < MATCH.goalResetSeconds * TICK_RATE + 1; i++) m.tick(true);
    expect(m.phase).toBe('over');
    expect(m.score.blue).toBe(1);

    // equalizer: orange ties it at the horn → OT kickoff after the celebration
    ({ m } = playMatch());
    m.goalScored('blue', 'p1', { x: 0, y: 1, z: 75 });
    while (m.phase !== 'play') m.tick(true);
    runOutClock(m);
    m.goalScored('orange', 'p2', { x: 0, y: 4, z: -75 });
    expect(m.overtime).toBe(true);
    for (let i = 0; i < MATCH.goalResetSeconds * TICK_RATE + 1; i++) m.tick(true);
    expect(m.phase).toBe('countdown');     // overtime kickoff
    for (let i = 0; i <= MATCH.countdownSeconds * TICK_RATE + 1 && m.phase !== 'play'; i++) m.tick(true);
    m.goalScored('orange', 'p2', { x: 0, y: 1, z: -75 });   // golden goal
    for (let i = 0; i < MATCH.goalResetSeconds * TICK_RATE + 1; i++) m.tick(true);
    expect(m.phase).toBe('over');
  });
});
