// tests/gamepad.test.js — V9.3 controller support (client/src/input.js).
//
// InputManager is DOM-guarded (target null → no listeners), so it runs in Node;
// the pad is faked by overriding _pollPad. These tests pin the RL-canon default
// mapping, analog trigger/stick flow, edge detection, rebind capture semantics,
// and stored-binding sanitizing.
import { describe, it, expect } from 'vitest';
import { InputManager, PAD_ACTIONS, padButtonName } from '../client/src/input.js';

function fakePad() {
  return {
    connected: true,
    mapping: 'standard',
    id: 'Fake Pad (STANDARD GAMEPAD Vendor: beef Product: cafe)',
    axes: [0, 0, 0, 0],
    buttons: Array.from({ length: 17 }, () => ({ pressed: false, value: 0 }))
  };
}
function press(pad, i, value = 1) {
  pad.buttons[i].pressed = value > 0;
  pad.buttons[i].value = value;
}
function release(pad, i) {
  pad.buttons[i].pressed = false;
  pad.buttons[i].value = 0;
}
function rig() {
  const pad = fakePad();
  const im = new InputManager(null);
  im._pollPad = () => pad;
  return { pad, im };
}

describe('V9.3 controller', () => {
  it('defaults follow RL canon: A jump, B boost, X slide, Y ballcam, RT/LT drive', () => {
    const { pad, im } = rig();
    press(pad, 0);            // A
    press(pad, 1);            // B
    press(pad, 2);            // X
    press(pad, 7, 1);         // RT
    let o = im.sample();
    expect(o.jump).toBe(true);
    expect(o.jumpPressed).toBe(true);
    expect(o.boost).toBe(true);   // B = boost (RL), NOT slide
    expect(o.slide).toBe(true);   // X = slide (RL), NOT boost
    expect(o.throttle).toBe(1);

    o = im.sample();              // still held → no fresh jump edge
    expect(o.jump).toBe(true);
    expect(o.jumpPressed).toBe(false);

    release(pad, 7);
    press(pad, 6, 1);             // LT = reverse
    press(pad, 3);                // Y = ballcam
    press(pad, 4);                // LB = air roll left
    o = im.sample();
    expect(o.throttle).toBe(-1);
    expect(o.ballcamPressed).toBe(true);
    expect(o.roll).toBe(-1);
  });

  it('applies the deadzone to sticks and honors setDeadzone', () => {
    const { pad, im } = rig();
    pad.axes[0] = 0.05;
    expect(im.sample().steer).toBe(0);         // below default 0.12 floor
    pad.axes[0] = 0.5;
    const mid = im.sample().steer;
    expect(mid).toBeGreaterThan(0.4);          // rescaled, not clipped
    expect(mid).toBeLessThan(0.5);
    im.setDeadzone(0.6);                        // clamped to 0.4 max
    pad.axes[0] = 0.35;
    expect(im.sample().steer).toBe(0);
    im.setDeadzone('garbage');                  // ignored
    pad.axes[0] = 0.35;
    expect(im.sample().steer).toBe(0);
  });

  it('analog trigger values pass through partially squeezed', () => {
    const { pad, im } = rig();
    press(pad, 7, 0.6); // RT half-ish squeeze
    const t = im.sample().throttle;
    expect(t).toBeGreaterThan(0.5);
    expect(t).toBeLessThan(0.6);
  });

  it('rebind capture: fresh press binds, held-at-arm press does not', () => {
    const { pad, im } = rig();
    press(pad, 5); // RB already held when capture arms
    let got = null;
    im.listenForPadRebind('boost', (i) => { got = i; });
    im.sample();
    expect(got).toBe(null);                    // held button ignored
    release(pad, 5);
    im.sample();
    press(pad, 5);
    im.sample();
    expect(got).toBe(5);                       // released → repressed = fresh
    expect(im.getPadBindings().boost).toBe(5);
    release(pad, 5);
    im.sample();
    press(pad, 5);
    expect(im.sample().boost).toBe(true);      // new binding live
    press(pad, 1);
    expect(im.sample().boost).toBe(true);      // old B still boosts nothing? B unbound from boost:
    release(pad, 5);
    expect(im.sample().boost).toBe(false);     // B alone no longer boosts
  });

  it('capture swallows the pad: no action fires from the binding press', () => {
    const { pad, im } = rig();
    im.listenForPadRebind('scoreboard', () => {});
    press(pad, 9); // START — would normally latch menuPressed
    const o = im.sample();
    expect(o.menuPressed).toBe(false);
    expect(im.getPadBindings().scoreboard).toBe(9);
    // the still-held button must not fire a stale menu edge next frame either
    expect(im.sample().menuPressed).toBe(false);
  });

  it('cancelling a capture restores normal input', () => {
    const { pad, im } = rig();
    const stop = im.listenForPadRebind('jump', () => {});
    stop();
    press(pad, 0);
    expect(im.sample().jumpPressed).toBe(true);
    expect(im.getPadBindings().jump).toBe(0);
  });

  it('setPadBinding rejects junk; reset restores RL canon', () => {
    const { im } = rig();
    im.setPadBinding('boost', 14);
    im.setPadBinding('boost', -1);
    im.setPadBinding('boost', 3.5);
    im.setPadBinding('boost', 99);
    im.setPadBinding('notAnAction', 2);
    expect(im.getPadBindings().boost).toBe(14); // only the valid write landed
    im.resetBindings();
    expect(im.getPadBindings()).toEqual({
      forward: 7, reverse: 6, jump: 0, boost: 1, slide: 2,
      ballcam: 3, airRollLeft: 4, airRollRight: 5, scoreboard: 8, menu: 9
    });
  });

  it('stored pad bindings are sanitized on load', () => {
    const store = new Map();
    globalThis.localStorage = {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k)
    };
    try {
      store.set('rw.padBindings', JSON.stringify({ boost: 5, jump: 'A', slide: -2, menu: 999 }));
      const im = new InputManager(null);
      const b = im.getPadBindings();
      expect(b.boost).toBe(5);   // valid override kept
      expect(b.jump).toBe(0);    // junk → defaults
      expect(b.slide).toBe(2);
      expect(b.menu).toBe(9);
      store.set('rw.padBindings', '{not json');
      const im2 = new InputManager(null);
      expect(im2.getPadBindings().boost).toBe(1); // corrupt → full defaults
    } finally {
      delete globalThis.localStorage;
    }
  });

  it('post-rebind: the still-held bound button stays inert until released', () => {
    const { pad, im } = rig();
    im.listenForPadRebind('boost', () => {});
    press(pad, 5);                              // RB — lands as the new boost
    im.sample();
    expect(im.getPadBindings().boost).toBe(5);
    expect(im.sample().boost).toBe(false);      // still held → suppressed
    expect(im.sample().boost).toBe(false);
    release(pad, 5);
    im.sample();
    press(pad, 5);
    expect(im.sample().boost).toBe(true);       // fresh press → live
  });

  it('window blur freezes the pad out until refocus', () => {
    const { pad, im } = rig();
    press(pad, 7, 1);                            // RT held
    expect(im.sample().throttle).toBe(1);
    im._handleBlur();                            // alt-tab with the trigger down
    expect(im.sample().throttle).toBe(0);        // frozen snapshot must not drive
    im._onFocus?.();                             // no target in Node — call the flag reset directly
    im._padBlurred = false;
    press(pad, 7, 1);
    expect(im.sample().throttle).toBe(1);
  });

  it('Escape cancels a pad capture without binding or firing menu', () => {
    const { im } = rig();
    let got = 'unset';
    im.listenForPadRebind('boost', (i) => { got = i; });
    const e = {
      code: 'Escape', target: null, repeat: false,
      preventDefault() { this.pd = true; },
      stopPropagation() { this.sp = true; }
    };
    im._handleKeyDown(e);
    expect(got).toBe(null);                      // cb told the UI to restore the cell
    expect(e.pd).toBe(true);                     // swallowed — no menu toggle
    expect(im.sample().menuPressed).toBe(false);
    expect(im.getPadBindings().boost).toBe(1);   // unchanged
  });

  it('a different pad appearing mid-capture needs a fresh press on IT', () => {
    const padA = fakePad();
    const padB = fakePad();
    padB.index = 1;
    padB.id = 'Second Pad';
    const im = new InputManager(null);
    let active = padA;
    im._pollPad = () => active;
    let got = null;
    im.listenForPadRebind('boost', (i) => { got = i; });
    press(padB, 6);                              // held on the OTHER pad already
    active = padB;                               // pad A vanishes, B takes over
    im.sample();                                 // reseed frame — held LT must NOT bind
    expect(got).toBe(null);
    im.sample();
    expect(got).toBe(null);                      // still held, still seen
    release(padB, 6);
    im.sample();
    press(padB, 6);
    im.sample();
    expect(got).toBe(6);                         // fresh press on B binds
  });

  it('names standard-mapping buttons, falls back for exotics', () => {
    expect(padButtonName(0)).toBe('A');
    expect(padButtonName(7)).toBe('RT');
    expect(padButtonName(9)).toBe('START');
    expect(padButtonName(24)).toBe('BTN 24');
    expect(PAD_ACTIONS).toContain('boost');
    expect(PAD_ACTIONS).not.toContain('left'); // steer is the stick, not a button
  });
});
