// tests/demo.test.js — V7.2 demolitions (DEMO constants, RL rule).
//
// Supersonic cross-team contact demolishes the victim: demo event with victim/
// attacker/pos, DEMOLISHED snapshot flag, frozen wreck excluded from physics,
// deterministic revive on the team back line after DEMO.respawnSeconds.
// Teammates and sub-supersonic hits only ever bump.

import { describe, it, expect } from 'vitest';
import { Simulation } from '../server/game/simulation.js';
import { DEMO, TICK_RATE } from '../shared/constants.js';
import { decodeBoat, BOAT_FLAGS } from '../shared/protocol.js';

const WAVE_SEED = 1337;

// attacker 2 m behind the victim, closing at `speed` along +z (yaw 0 faces +z).
// Waves are seeded but boats sit at rest; contact happens within a few ticks.
function rig({ attackerTeam = 'blue', victimTeam = 'orange', speed = DEMO.minSpeed + 4 } = {}) {
  const sim = new Simulation({ waveSeed: WAVE_SEED });
  const aId = sim.addBoat({ playerId: 'attacker', name: 'A', type: 'jetski', team: attackerTeam });
  const vId = sim.addBoat({ playerId: 'victim', name: 'V', type: 'jetski', team: victimTeam });
  const attacker = sim.getBoat(aId);
  const victim = sim.getBoat(vId);
  attacker.respawn({ x: 0, y: 0.4, z: -2 }, 0);
  victim.respawn({ x: 0, y: 0.4, z: 2 }, 0);
  attacker.state.body.vel.z = speed;
  return { sim, attacker, victim, aId, vId };
}

function tickUntilDemo(sim, maxTicks = 20) {
  for (let i = 0; i < maxTicks; i++) {
    sim.tick();
    const evt = sim.events.find((e) => e.kind === 'demo');
    if (evt) return evt;
  }
  return null;
}

describe('demolitions (V7.2, DEMO)', () => {
  it('supersonic contact with an opponent demolishes them and emits the event', () => {
    const { sim, victim, aId, vId } = rig();
    const evt = tickUntilDemo(sim);
    expect(evt, 'no demo event within 20 ticks').toBeTruthy();
    expect(evt.victim).toBe(vId);
    expect(evt.attacker).toBe(aId);
    expect(evt.victimTeam).toBe('orange');
    expect(evt.pos && Number.isFinite(evt.pos.x)).toBe(true);
    expect(victim.state.demolished).toBe(true);

    // the wire carries it: victim's snapshot flags have DEMOLISHED set
    const snap = sim.snapshot();
    const row = snap.state.boats.map((r) => decodeBoat(r)).find((b) => b.id === vId);
    expect(row.flags & BOAT_FLAGS.DEMOLISHED).toBe(BOAT_FLAGS.DEMOLISHED);
  });

  it('teammates never demolish each other — supersonic contact only bumps', () => {
    const { sim, victim } = rig({ attackerTeam: 'blue', victimTeam: 'blue' });
    const evt = tickUntilDemo(sim);
    expect(evt).toBeNull();
    expect(victim.state.demolished).not.toBe(true);
    // the bump still resolved: the victim got shoved forward
    expect(victim.state.body.vel.z).toBeGreaterThan(0.5);
  });

  it('sub-supersonic contact bumps instead of demolishing', () => {
    const { sim, victim } = rig({ speed: DEMO.minSpeed - 8 });
    const evt = tickUntilDemo(sim);
    expect(evt).toBeNull();
    expect(victim.state.demolished).not.toBe(true);
    expect(victim.state.body.vel.z).toBeGreaterThan(0.5);
  });

  it('the wreck is frozen and out of play, then revives on the back line after respawnSeconds', () => {
    const { sim, victim } = rig();
    const evt = tickUntilDemo(sim);
    expect(evt).toBeTruthy();
    const deathPos = { ...victim.state.body.pos };
    const demoTick = evt.tick;

    // frozen mid-wait: same position, still flagged
    for (let i = 0; i < 30; i++) sim.tick();
    expect(victim.state.demolished).toBe(true);
    expect(victim.state.body.pos.x).toBe(deathPos.x);
    expect(victim.state.body.pos.z).toBe(deathPos.z);

    // run past the revive tick
    const reviveTick = demoTick + Math.round(DEMO.respawnSeconds * TICK_RATE);
    while (sim.tickCount <= reviveTick + 1) sim.tick();
    expect(victim.state.demolished).not.toBe(true);

    // back on the team back line: orange mirrors blue-authored z
    const zs = DEMO.respawnSpots.map((sp) => -sp[1]);
    const near = zs.some((z) => Math.abs(victim.state.body.pos.z - z) < 6);
    expect(near, `respawn z ${victim.state.body.pos.z} not near any of ${zs}`).toBe(true);
  });

  it('a head-on double-supersonic collision demolishes both boats', () => {
    const sim = new Simulation({ waveSeed: WAVE_SEED });
    const aId = sim.addBoat({ playerId: 'a', name: 'A', type: 'jetski', team: 'blue' });
    const bId = sim.addBoat({ playerId: 'b', name: 'B', type: 'jetski', team: 'orange' });
    const a = sim.getBoat(aId);
    const b = sim.getBoat(bId);
    a.respawn({ x: 0, y: 0.4, z: -2.5 }, 0);
    b.respawn({ x: 0, y: 0.4, z: 2.5 }, Math.PI);
    a.state.body.vel.z = DEMO.minSpeed + 4;
    b.state.body.vel.z = -(DEMO.minSpeed + 4);
    for (let i = 0; i < 20 && !(a.state.demolished && b.state.demolished); i++) sim.tick();
    expect(a.state.demolished).toBe(true);
    expect(b.state.demolished).toBe(true);
  });
});
