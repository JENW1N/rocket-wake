// Match state machine: lobby → countdown(3s) → play → goal(celebration, free drive,
// ball removed) → countdown → …
// → overtime (golden goal, clock −1, entered via a fresh kickoff countdown) → over.
//
// V9.5 (John): 'over' is the PODIUM — winners are re-seated and celebrated for
// PODIUM_SECONDS (jump/boost/spin allowed, no driving; Simulation enforces),
// then 'stats' shows the RLCS-style board for STATS_SECONDS, then the room gets
// one 'endTimeout' event (private rooms rebuild to lobby; queue clients leave).
// The clock is counted in TICKS and only runs during regulation 'play'. Events surface
// through the onEvent callback (Simulation wraps them into protocol messages); kickoff
// placement is delegated to the onKickoffReset callback so Match stays entity-free.

import { MATCH, TICK_RATE } from '../../shared/constants.js';

const COUNTDOWN_TICKS = Math.round(MATCH.countdownSeconds * TICK_RATE);
const GOAL_FREEZE_TICKS = Math.round(MATCH.goalResetSeconds * TICK_RATE);
export const PODIUM_SECONDS = 9;
export const STATS_SECONDS = 45;
const PODIUM_TICKS = PODIUM_SECONDS * TICK_RATE;
const STATS_TICKS = STATS_SECONDS * TICK_RATE;

export class Match {
  constructor({ lengthSeconds = MATCH.lengthSeconds, onEvent = null, onKickoffReset = null } = {}) {
    this.phase = 'lobby';          // 'lobby' | 'countdown' | 'play' | 'goal' | 'over' | 'stats'
    this.winner = null;            // set at _end: 'blue' | 'orange' | null (draw)
    this.overtime = false;
    this.score = { blue: 0, orange: 0 };
    this._lengthTicks = Math.round(lengthSeconds * TICK_RATE);
    this.clockTicks = this._lengthTicks;
    this.phaseTimer = 0;           // ticks remaining in countdown / goal freeze
    this.onEvent = onEvent;
    this.onKickoffReset = onKickoffReset;
    this._endAfterGoal = false;    // set for golden goals: goal freeze → over, not countdown
  }

  // Countdown and post-match freeze the simulation. The goal celebration does
  // NOT (V7.3, John): boats keep driving — the ball is removed instead.
  get gatesMovement() {
    return this.phase === 'countdown';
  }

  // V9.5 podium/stats: boats may jump/boost/spin in place but never drive.
  get podiumActive() {
    return this.phase === 'over' || this.phase === 'stats';
  }

  // V7.3: during the goal celebration the ball is out of play entirely.
  get ballRemoved() {
    return this.phase === 'goal' || this.podiumActive; // no ball on the podium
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
  tick(ballOnWater = true) {
    switch (this.phase) {
      case 'countdown':
        if (--this.phaseTimer <= 0) {
          this.phase = 'play';
          this._emit({ kind: 'kickoff' });
        }
        break;
      case 'play':
        if (!this.overtime && this.clockTicks > 0) {
          if (--this.clockTicks < 0) this.clockTicks = 0;
        }
        // RL canon (V7.3, John): at 0:00 the match keeps running while the ball
        // is off the water — it ends the moment the ball touches down (or a
        // horn goal resolves it in goalScored).
        if (!this.overtime && this.clockTicks <= 0 && ballOnWater) {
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
      case 'over': // podium celebration → the stats board
        if (--this.phaseTimer <= 0) {
          this.phase = 'stats';
          this.phaseTimer = STATS_TICKS;
          this._emit({ kind: 'stats', seconds: STATS_SECONDS });
        }
        break;
      case 'stats': // 45s board → everyone goes home
        if (this.phaseTimer > 0 && --this.phaseTimer <= 0) {
          this._emit({ kind: 'endTimeout' });
        }
        break;
      // 'lobby' idles until start() / room teardown.
    }
  }

  // Called by Simulation when checkGoal fires outside warmup.
  // team = team that SCORED ('blue'|'orange'); scorer = boatId or null; pos = plain {x,y,z}.
  goalScored(team, scorer, pos) {
    if (this.phase !== 'play') return;
    this.score[team]++;
    this._emit({ kind: 'goal', team, scorer, pos });
    this._endAfterGoal = this.overtime; // golden goal ends after the celebration
    if (!this.overtime && this.clockTicks <= 0) {
      // Horn goal (scored during the 0:00 air stoppage): a walk-off winner ends
      // after the celebration; an equalizer sends the kickoff into overtime.
      if (this.score.blue === this.score.orange) this.overtime = true;
      else this._endAfterGoal = true;
    }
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
    this.phaseTimer = PODIUM_TICKS;
    const { blue, orange } = this.score;
    this.winner = blue === orange ? null : (blue > orange ? 'blue' : 'orange');
    this._emit({ kind: 'matchEnd', score: [blue, orange], winner: this.winner });
  }

  _emit(evt) { if (this.onEvent) this.onEvent(evt); }
}
