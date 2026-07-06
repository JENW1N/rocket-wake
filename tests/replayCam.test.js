// tests/replayCam.test.js — V9.6 replay ending: the lens pulls BACK and UP to
// frame the goal mouth (no more scorer pan). Drives createReplay in Node with
// synthetic snapshots and a stub camera; deterministic, no DOM.
import { describe, it, expect } from 'vitest';
import { Vector3 } from 'three';
import { createReplay } from '../client/src/replay.js';
import { ARENA, TICK_RATE } from '../shared/constants.js';

function snap(tick, ballZ, ballVz) {
  return {
    tick,
    state: {
      phase: 'play',
      boats: [{
        id: 1,
        pos: { x: 0, y: 0.5, z: ballZ - 6 },
        quat: { x: 0, y: 0, z: 0, w: 1 },
        vel: { x: 0, y: 0, z: ballVz },
        angVel: { x: 0, y: 0, z: 0 },
        boost: 50, flags: 1
      }],
      ball: {
        pos: { x: 0, y: 2, z: ballZ },
        vel: { x: 0, y: 0, z: ballVz },
        spin: { x: 0, y: 0, z: 0 }
      }
    }
  };
}

describe('V9.6 replay zoom-out ending', () => {
  it('pulls back and up after the goal, eyes on the goal mouth', () => {
    const replay = createReplay({});
    // 6s of buffered play: ball cruising toward orange's net at +z
    const SNAPS = 6 * 30;
    for (let i = 0; i < SNAPS; i++) {
      const t = i / 30;
      replay.onSnapshot(snap(i * 2, -40 + t * 19, 19));
    }
    const goalZ = ARENA.halfLength;
    replay.onEvent({ kind: 'goal', team: 'blue', scorer: 1, pos: { x: 0, y: 2, z: goalZ } });

    const cam = {
      position: new Vector3(),
      _look: new Vector3(),
      lookAt(v) { this._look.copy(v); },
      updateMatrixWorld() {}
    };
    // entry delay (2.4s) then the replay owns the camera
    let owned = false;
    for (let i = 0; i < 30 && !owned; i++) owned = replay.update(0.1, cam);
    expect(owned).toBe(true);

    // Ride the replay to its natural end, keeping the last in-flight camera.
    const last = { pos: new Vector3(), look: new Vector3() };
    for (let i = 0; i < 2000 && replay.active; i++) {
      replay.update(0.02, cam);
      if (replay.active) { last.pos.copy(cam.position); last.look.copy(cam._look); }
    }
    // Ending contract (V9.6): pulled back off the goal plane, elevated, and the
    // eyes are on the goal end — the old scorer pan parked ~8m off the boat
    // mid-field and would fail all three.
    expect(goalZ - last.pos.z).toBeGreaterThan(25);
    expect(last.pos.y).toBeGreaterThan(3.5);
    expect(last.pos.y).toBeLessThan(12);
    expect(last.look.z).toBeGreaterThan(goalZ - 8);
    expect(Math.abs(last.look.x)).toBeLessThan(4);
  });
});
