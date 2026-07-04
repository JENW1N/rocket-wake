// Match state machine: lobby → countdown(3s) → play → goal(3.5s freeze) → countdown → …
// → overtime (golden goal, clock −1, entered via a fresh kickoff countdown) → over.
// The clock is counted in TICKS and only runs during regulation 'play'. Events surface
// through the onEvent callback (Simulation wraps them into protocol messages); kickoff
// placement is delegated to the onKickoffReset callback so Match stays entity-free.

import { MATCH, TICK_RATE } from '../../shared/constants.js';

const COUNTDOWN_TICKS = Math.round(MATCH.countdownSeconds * TICK_RATE);
const GOAL_FREEZE_TICKS = Math.round(MATCH.goalResetSeconds * TICK_RATE);

export class Match {
  constructor({ lengthSeconds = MATCH.lengthSeconds, onEvent = null, onKickoffReset = null } = {}) {
    this.phase = 'lobby';          // 'lobby' | 'countdown' | 'play' | 'goal' | 'over'
    this.overtime = false;
    this.score = { blue: 0, orange: 0 };
    this._lengthTicks = Math.round(lengthSeconds * TICK_RATE);
    this.clockTicks = this._lengthTicks;
    this.phaseTimer = 0;           // ticks remaining in countdown / goal freeze
    this.onEvent = onEvent;
    this.onKickoffReset = onKickoffReset;
    this._endAfterGoal = false;    // set for golden goals: goal freeze → over, not countdown
  }

  // Countdown, goal celebration and post-match all freeze the simulation.
  get gatesMovement() {
    return this.phase === 'countdown' || this.phase === 'goal' || this.phase === 'over';
  }

  // Snapshot phase enum has no 'lobby' — warmup free play is presented as 'play'.
  get snapPhase() { return this.phase === 'lobby' ? 'play' : this.phase; }

  // Seconds remaining for the HUD; −1 flags overtime (golden goal, no clock).
  get clockDisplay() {
    if (this.phase === 'lobby') return Math.ceil(this._lengthTicks / TICK_RATE);
    return this.overtime ? -1 : Math.ceil(this.clockTicks / TICK_RATE);
  }

  get countdownRemaining() { return Math.ceil(this.phaseTimer / TICK_RATE); }

  // Host pressed START: leave warmup and run the opening kickoff.
  start() {
    if (this.phase !== 'lobby') return false;
    this._beginCountdown();
    return true;
  }

  // One 60 Hz step. Call before physics each tick (phase gating reads the result).
  tick() {
    switch (this.phase) {
      case 'countdown':
        if (--this.phaseTimer <= 0) {
          this.phase = 'play';
          this._emit({ kind: 'kickoff' });
        }
        break;
      case 'play':
        if (!this.overtime && --this.clockTicks <= 0) {
          this.clockTicks = 0;
          if (this.score.blue === this.score.orange) {
            this.overtime = true;      // tied at zero: golden goal, opened by a kickoff
            this._beginCountdown();
          } else {
            this._end();
          }
        }
        break;
      case 'goal':
        if (--this.phaseTimer <= 0) {
          if (this._endAfterGoal) this._end();
          else this._beginCountdown();
        }
        break;
      // 'lobby' and 'over' idle until start() / room teardown.
    }
  }

  // Called by Simulation when checkGoal fires outside warmup.
  // team = team that SCORED ('blue'|'orange'); scorer = boatId or null; pos = plain {x,y,z}.
  goalScored(team, scorer, pos) {
    if (this.phase !== 'play') return;
    this.score[team]++;
    this._emit({ kind: 'goal', team, scorer, pos });
    this._endAfterGoal = this.overtime;
    this.phase = 'goal';
    this.phaseTimer = GOAL_FREEZE_TICKS;
  }

  _beginCountdown() {
    this.phase = 'countdown';
    this.phaseTimer = COUNTDOWN_TICKS;
    if (this.onKickoffReset) this.onKickoffReset();
  }

  _end() {
    this.phase = 'over';
    const { blue, orange } = this.score;
    const winner = blue === orange ? null : (blue > orange ? 'blue' : 'orange');
    this._emit({ kind: 'matchEnd', score: [blue, orange], winner });
  }

  _emit(evt) { if (this.onEvent) this.onEvent(evt); }
}
