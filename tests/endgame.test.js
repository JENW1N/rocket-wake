// tests/endgame.test.js — V9.5 match ending: stats tracking, podium phases,
// the 45s board timer, and podium input restriction (jump yes, drive no).
import { describe, it, expect } from 'vitest';
import { MatchStats, goalBound, POINTS } from '../server/game/stats.js';
import { Match, PODIUM_SECONDS, STATS_SECONDS } from '../server/game/match.js';
import { Simulation } from '../server/game/simulation.js';
import { TICK_RATE, ARENA } from '../shared/constants.js';
import { censor } from '../shared/profanity.js';

const B = (id, team) => ({ id, team, name: id, bot: false });

describe('goalBound', () => {
  it('flags a straight drive at the mouth and rejects wide/slow balls', () => {
    // orange attacks −z: ball at midfield flying at blue's net
    expect(goalBound({ x: 0, y: 1, z: 0 }, { x: 0, y: 2, z: -40 }, -1)).toBe(true);
    expect(goalBound({ x: 0, y: 1, z: 0 }, { x: 0, y: 2, z: 40 }, -1)).toBe(false);  // wrong way
    expect(goalBound({ x: 0, y: 1, z: 0 }, { x: 30, y: 2, z: -40 }, -1)).toBe(false); // sails wide
    expect(goalBound({ x: 0, y: 1, z: 0 }, { x: 0, y: 2, z: -10 }, -1)).toBe(false);  // too slow (>3s)
    expect(goalBound({ x: 0, y: 1, z: 0 }, { x: 0, y: 60, z: -40 }, -1)).toBe(false); // over the bar
  });
});

describe('MatchStats', () => {
  it('counts shots, saves, goals, assists, demos into an RL-canon score', () => {
    const st = new MatchStats();
    const shooter = B('o1', 'orange');
    const keeper = B('b1', 'blue');
    const passer = B('o2', 'orange');

    // orange pass → shot on blue's net
    st.touch(passer, { pos: { x: 0, y: 1, z: 10 }, vel: { x: 20, y: 0, z: 0 } }, 100);
    st.touch(shooter, { pos: { x: 0, y: 1, z: 0 }, vel: { x: 0, y: 2, z: -40 } }, 160);
    // keeper deflects it away — save
    st.touch(keeper, { pos: { x: 0, y: 1, z: -60 }, vel: { x: 30, y: 4, z: 5 } }, 200);
    // second shot goes in
    st.touch(shooter, { pos: { x: 2, y: 1, z: -20 }, vel: { x: 0, y: 1, z: -45 } }, 260);
    st.goal('o1', 'orange', 280);
    st.demo('o1');

    const rows = Object.fromEntries(st.table([shooter, keeper, passer]).map((r) => [r.id, r]));
    expect(rows.o1.shots).toBe(2);
    expect(rows.o1.goals).toBe(1);
    expect(rows.o1.demos).toBe(1);
    expect(rows.b1.saves).toBe(1);
    expect(rows.o2.assists).toBe(1); // touched within the assist window before the goal
    expect(rows.o1.score).toBe(POINTS.goal + 2 * POINTS.shot + POINTS.demo);
    expect(rows.b1.score).toBe(POINTS.save);
  });

  it('assists expire outside the 5s window; own-side board sorts blue first', () => {
    const st = new MatchStats();
    const a = B('o1', 'orange'), mate = B('o2', 'orange'), b1 = B('b1', 'blue');
    st.touch(mate, { pos: { x: 0, y: 1, z: 0 }, vel: { x: 5, y: 0, z: 0 } }, 0);
    st.touch(a, { pos: { x: 0, y: 1, z: 0 }, vel: { x: 0, y: 1, z: -45 } }, 6 * TICK_RATE);
    st.goal('o1', 'orange', 6 * TICK_RATE + 10);
    const rows = st.table([a, mate, b1]);
    expect(rows[0].team).toBe('blue'); // board order: blue column first
    const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
    expect(byId.o2.assists).toBe(0);
  });

  it('touch debounce keeps a dribble from farming touches', () => {
    const st = new MatchStats();
    const d = B('o1', 'orange');
    for (let t = 0; t < 60; t += 2) {
      st.touch(d, { pos: { x: 0, y: 1, z: 0 }, vel: { x: 0, y: 0, z: 0 } }, t);
    }
    expect(st.table([d])[0].touches).toBe(4); // 60 ticks / 15-tick debounce
  });
});

describe('Match podium timeline', () => {
  it("walks over→stats→endTimeout with John's timings", () => {
    const events = [];
    const m = new Match({ lengthSeconds: 1, onEvent: (e) => events.push(e), onKickoffReset: () => {} });
    m.start();
    m.score.blue = 1; // not a draw — a 0-0 buzzer goes to overtime instead of 'over'
    for (let i = 0; i < 4 * TICK_RATE; i++) m.tick(true); // countdown + 1s clock → over
    expect(m.phase).toBe('over');
    expect(m.podiumActive).toBe(true);
    expect(m.ballRemoved).toBe(true);
    expect(m.gatesMovement).toBe(false); // podium is NOT frozen seating
    for (let i = 0; i < PODIUM_SECONDS * TICK_RATE; i++) m.tick(true);
    expect(m.phase).toBe('stats');
    const statsEvt = events.find((e) => e.kind === 'stats');
    expect(statsEvt?.seconds).toBe(STATS_SECONDS);
    for (let i = 0; i < STATS_SECONDS * TICK_RATE; i++) m.tick(true);
    expect(events.filter((e) => e.kind === 'endTimeout').length).toBe(1);
    for (let i = 0; i < 120; i++) m.tick(true); // idles, no repeat event
    expect(events.filter((e) => e.kind === 'endTimeout').length).toBe(1);
  });
});

describe('Simulation podium behavior', () => {
  function endedSim() {
    const sim = new Simulation({ waveSeed: 7, matchSettings: { matchLength: 1 } });
    sim.addBoat({ playerId: 'p1', name: 'P1', team: 'blue' });
    sim.addBoat({ playerId: 'p2', name: 'P2', team: 'orange' });
    sim.startMatch();
    sim.match.score.blue = 1; // avoid the 0-0 overtime branch (public state, DESIGN §10)
    for (let i = 0; i < 5 * TICK_RATE; i++) sim.tick(); // through countdown + 1s + into over
    expect(sim.match.phase).toBe('over');
    return sim;
  }

  it('stamps the stat table onto the matchEnd event', () => {
    const sim = endedSim();
    const end = sim.events.find((e) => e.kind === 'matchEnd');
    expect(end).toBeTruthy();
    expect(Array.isArray(end.stats)).toBe(true);
    expect(end.stats.length).toBe(2);
    for (const row of end.stats) {
      expect(row).toHaveProperty('touches');
      expect(row).toHaveProperty('score');
    }
  });

  it('podium: throttle cannot move the boat, jump still fires', () => {
    const sim = endedSim();
    const boat = sim.getBoat('p1');
    const seat = { ...boat.state.body.pos };
    sim.setInput('p1', {
      throttle: 1, steer: 1, pitch: 0, yaw: 0, roll: 0,
      boost: true, jump: false, slide: false, jumpPressed: false
    }, 1);
    for (let i = 0; i < 2 * TICK_RATE; i++) sim.tick();
    expect(Math.abs(boat.state.body.pos.x - seat.x)).toBeLessThan(0.01);
    expect(Math.abs(boat.state.body.pos.z - seat.z)).toBeLessThan(0.01);

    sim.setInput('p1', {
      throttle: 0, steer: 0, pitch: 0, yaw: 0, roll: 0,
      boost: false, jump: true, slide: false, jumpPressed: true
    }, 2);
    let rose = false;
    const y0 = boat.state.body.pos.y;
    for (let i = 0; i < TICK_RATE; i++) {
      sim.tick();
      if (boat.state.body.pos.y > y0 + 0.5) { rose = true; break; }
    }
    expect(rose).toBe(true); // celebration jump works on the podium
  });
});

describe('chat censor', () => {
  it('stars profanity, leaves civilian words alone', () => {
    expect(censor('what the fuck')).toBe('what the f***');
    expect(censor('sh1t happens')).toBe('s*** happens');
    expect(censor('great assist, classy save')).toBe('great assist, classy save');
    expect(censor('fuuuuck this')).toBe('f****** this');
  });
});
