// client/src/localplay.js — V9.8 ZERO-LAG freeplay (John: "entirely client
// sided … so it feels perfect").
//
// Freeplay no longer joins a server room at all. The browser runs the REAL
// authoritative engine — server/game/Simulation imports only shared/ physics
// and three, so it bundles clean — and main.js feeds its snapshots/events into
// the exact same predictor/event pipeline a server room uses. Because the
// local "server" ticks in the same process as the input sampler, prediction
// reconciles against truth that is never late and never wrong: input→photon
// latency is one frame, all water/ball/goal behavior stays canon, and nothing
// downstream (HUD, effects, explosions, wake) knows the difference.
//
// The conductor contract mirrors the wire shapes exactly:
//   const lp = createLocalPlay({ name, boat, style });
//   lp.welcome                    → a MSG.WELCOME-shaped object (once, at start)
//   lp.step(input, seq)           → advances one 60 Hz tick
//   lp.snapshot()                 → MSG.SNAP-shaped (call at 30 Hz — every 2nd tick)
//   lp.drainEvents()              → MSG.EVENT-shaped array (freeplayGoal etc.)
//   lp.id / lp.tickCount / lp.destroy()

import { Simulation } from '../../server/game/simulation.js';
import { WAVES } from '../../shared/constants.js';

export function createLocalPlay({ name = 'Captain', boat = 'jetski', style = null } = {}) {
  // A fresh random seed per session keeps freeplay water varied; determinism
  // only matters between two ends of a wire, and here both ends are us.
  const waveSeed = (Math.random() * 0xffffffff) >>> 0 || WAVES.defaultSeed;
  const sim = new Simulation({ waveSeed, matchSettings: {} });
  const id = sim.addBoat({ playerId: 'local-1', name, type: boat, team: 'blue' });

  const welcome = {
    t: 'welcome',
    id,
    host: true,
    playlist: 'freeplay',
    waveSeed, // top-level, like the server's welcome (prediction reads w.waveSeed)
    settings: { ballMode: sim.ballMode },
    lobby: { phase: 'play', players: [{ id, name, team: 'blue', boat, style }] }
  };

  let destroyed = false;
  return {
    id,
    welcome,
    get tickCount() { return sim.tickCount; },
    setInput(input, seq) {
      if (!destroyed) sim.setInput(id, input, seq);
    },
    step() {
      if (!destroyed) sim.tick();
    },
    snapshot() {
      return destroyed ? null : sim.snapshot(id);
    },
    drainEvents() {
      return destroyed ? [] : sim.drainEvents();
    },
    destroy() {
      destroyed = true;
    }
  };
}
