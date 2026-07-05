// Thin server boat entity: shared boatSim state + the per-player input buffer
// (latest-wins with seq ordering) and per-bot deterministic RNG. No physics here.

import { Vector3 } from 'three';
import { BOATS } from '../../shared/constants.js';
import { createBoatState } from '../../shared/boatSim.js';
import { mulberry32 } from '../../shared/waves.js';

const num = (v) => (Number.isFinite(v) ? v : 0);

export class Boat {
  constructor({ id, name, type, team, bot = false, botSeed = 0, pos, yaw }) {
    this.id = id;
    this.name = name;
    this.type = type;
    this.team = team;              // 'blue' | 'orange'
    this.bot = bot;
    this.botSeed = botSeed >>> 0;  // deterministic per-bot seed (ai.js noise)
    this.botRng = bot ? mulberry32(this.botSeed) : null;

    // hitbox is FULL extents [length(z), width(x), height(y)] → half extents in xyz.
    const hb = BOATS[type].hitbox;
    this.halfExtents = new Vector3(hb[1] / 2, hb[2] / 2, hb[0] / 2);

    this.state = createBoatState(type, pos, yaw, team);
    if (bot) this.state.botSeed = this.botSeed; // ai.js sees only (sim, state) — expose seed there too

    // Stable identity: inputs are always COPIED into this object (decoders and bots
    // may reuse scratch objects; storing references would alias across boats/ticks).
    this.input = {
      throttle: 0, steer: 0, pitch: 0, yaw: 0, roll: 0,
      boost: false, jump: false, slide: false, jumpPressed: false
    };
    this.inputSeq = 0;   // newest seq received from the client
    this.ackSeq = 0;     // newest seq actually applied in a tick (snapshot ack)
    this.demoUntilTick = 0; // >0 while demolished — sim revives at this tick
  }

  // Demolition (DEMO): boat freezes at the death point, leaves every hot loop
  // (physics/ball/wake/pads/bots) via state.demolished, revives at untilTick.
  demolish(untilTick) {
    this.demoUntilTick = untilTick;
    this.state.demolished = true;
    const v = this.state.body.vel;
    v.x = 0; v.y = 0; v.z = 0;
    const w = this.state.body.angVel;
    w.x = 0; w.y = 0; w.z = 0;
  }

  // Store the latest input; stale/duplicate seqs are dropped (out-of-order UDP-ish WS bursts).
  setInput(input, seq) {
    if (typeof seq === 'number') {
      if (seq <= this.inputSeq) return false;
      this.inputSeq = seq;
    }
    this.applyInput(input);
    return true;
  }

  applyInput(src) {
    const d = this.input;
    d.throttle = num(src.throttle);
    d.steer = num(src.steer);
    d.pitch = num(src.pitch);
    d.yaw = num(src.yaw);
    d.roll = num(src.roll);
    d.boost = !!src.boost;
    d.jump = !!src.jump;
    d.slide = !!src.slide;
    d.jumpPressed = !!src.jumpPressed;
  }

  markProcessed() { this.ackSeq = this.inputSeq; }

  // jumpPressed is edge-triggered: consume it after one simulated tick so a stalled
  // input stream can't re-fire jumps/dodges every tick until the next packet lands.
  consumeEdges() { this.input.jumpPressed = false; }

  // Kickoff rebuild: fresh shared state at the given spot (zero velocities, flags reset,
  // boost back to MOVE.boostStart per the boatSim contract). Entity identity persists.
  respawn(pos, yaw) {
    this.state = createBoatState(this.type, pos, yaw, this.team);
    if (this.bot) this.state.botSeed = this.botSeed;
    this.input.jumpPressed = false; // stale edges never survive a reset
    this.demoUntilTick = 0;         // kickoff resets revive the demolished
  }
}
