// tests/padnav.test.js — V9.4 controller menu navigation.
//
// pickNext is pure geometry (rects in, winner out) — pinned here. The DOM
// driver is covered by the playwright synthetic-pad e2e; the InputManager
// capture handoff is pinned in the second block.
import { describe, it, expect } from 'vitest';
import { pickNext } from '../client/src/ui/padnav.js';
import { InputManager } from '../client/src/input.js';

const R = (x, y, w = 100, h = 40) => ({ x, y, width: w, height: h });
const C = (name, rect) => ({ el: name, rect });

describe('padnav.pickNext', () => {
  it('moves down a vertical rail in order', () => {
    const rail = [C('garage', R(0, 60)), C('shop', R(0, 120)), C('options', R(0, 300))];
    expect(pickNext(R(0, 0), rail, 'down')?.el).toBe('garage');
    expect(pickNext(R(0, 60), rail, 'down')?.el).toBe('shop');
    expect(pickNext(R(0, 300), rail, 'down')).toBe(null); // bottom: no wrap
    expect(pickNext(R(0, 120), rail, 'up')?.el).toBe('garage');
  });

  it('prefers aligned candidates over nearer diagonal ones', () => {
    const cands = [
      C('aligned', R(300, 0)),      // straight right, further
      C('diag', R(160, 90))          // closer, but well below the row
    ];
    expect(pickNext(R(0, 0), cands, 'right')?.el).toBe('aligned');
  });

  it('never picks a candidate on the wrong side', () => {
    const cands = [C('left-of-us', R(-200, 0)), C('above', R(0, -100))];
    expect(pickNext(R(0, 0), cands, 'right')).toBe(null);
    expect(pickNext(R(0, 0), cands, 'down')).toBe(null);
    expect(pickNext(R(0, 0), cands, 'left')?.el).toBe('left-of-us');
    expect(pickNext(R(0, 0), cands, 'up')?.el).toBe('above');
  });

  it('grid navigation stays in the row/column', () => {
    // 2×3 wall of tiles
    const g = (name, col, row) => C(name, R(col * 220, row * 140, 200, 120));
    const wall = [g('1v1', 0, 0), g('2v2', 1, 0), g('3v3', 2, 0), g('free', 0, 1), g('priv', 1, 1)];
    expect(pickNext(wall[0].rect, wall.filter((c) => c !== wall[0]), 'right')?.el).toBe('2v2');
    expect(pickNext(wall[1].rect, wall.filter((c) => c !== wall[1]), 'down')?.el).toBe('priv');
    expect(pickNext(wall[4].rect, wall.filter((c) => c !== wall[4]), 'up')?.el).toBe('2v2');
    expect(pickNext(wall[3].rect, wall.filter((c) => c !== wall[3]), 'right')?.el).toBe('priv');
  });
});

describe('padUiCapture (menus own the controller)', () => {
  function rig() {
    const pad = {
      connected: true, mapping: 'standard', id: 'Fake', axes: [0, 0, 0, 0],
      buttons: Array.from({ length: 17 }, () => ({ pressed: false, value: 0 }))
    };
    const im = new InputManager(null);
    im._pollPad = () => pad;
    return { pad, im };
  }
  const press = (pad, i, v = 1) => { pad.buttons[i].pressed = v > 0; pad.buttons[i].value = v; };
  const release = (pad, i) => { pad.buttons[i].pressed = false; pad.buttons[i].value = 0; };

  it('captured pad stops driving gameplay; keyboard is untouched', () => {
    const { pad, im } = rig();
    press(pad, 7, 1);
    expect(im.sample().throttle).toBe(1);
    im.setPadUiCapture(true);
    expect(im.sample().throttle).toBe(0);
    expect(im.sample().jumpPressed).toBe(false);
  });

  it('release hands back with held buttons suppressed until re-pressed', () => {
    const { pad, im } = rig();
    im.setPadUiCapture(true);
    press(pad, 0);                     // A held while menus own the pad
    im.sample();
    im.setPadUiCapture(false);         // menu closes with A still down
    expect(im.sample().jump).toBe(false);
    expect(im.sample().jumpPressed).toBe(false);
    release(pad, 0);
    im.sample();
    press(pad, 0);
    expect(im.sample().jumpPressed).toBe(true); // fresh press after handoff
  });

  it('pad rebind capture still completes while UI capture is on', () => {
    const { pad, im } = rig();
    im.setPadUiCapture(true);
    let got = null;
    im.listenForPadRebind('boost', (i) => { got = i; });
    press(pad, 5);
    im.sample();
    expect(got).toBe(5);
    expect(im.getPadBindings().boost).toBe(5);
  });
});
