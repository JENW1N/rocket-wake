// Thin server ball entity: shared ballSim state + last-touch bookkeeping so goals
// can be attributed to a scorer (last toucher on the scoring team).

import { createBallState } from '../../shared/ballSim.js';

export class Ball {
  constructor() {
    this.state = createBallState();
    this.lastTouch = { blue: null, orange: null }; // boatId of each team's last toucher
    this.lastToucherId = null;
    this.lastToucherTeam = null;
    this.lastTouchTick = -1;
  }

  // Called by Simulation whenever collideOBBSphere reports a boat↔ball contact.
  recordTouch(boat, tick) {
    this.lastTouch[boat.team] = boat.id;
    this.lastToucherId = boat.id;
    this.lastToucherTeam = boat.team;
    this.lastTouchTick = tick;
  }

  // Scorer attribution: last toucher on the SCORING team (null → unattributed, e.g.
  // an own goal where the scoring team never touched the ball).
  scorerFor(team) { return this.lastTouch[team]; }

  // Center respawn (kickoffs and warmup goals): fresh state at {0, spawnHeight, 0},
  // zero vel/spin per the ballSim contract; touch history wiped.
  reset() {
    this.state = createBallState();
    this.lastTouch.blue = null;
    this.lastTouch.orange = null;
    this.lastToucherId = null;
    this.lastToucherTeam = null;
    this.lastTouchTick = -1;
  }
}
