// Rocket Wake — keyboard + gamepad input. Rebindable, edge-detected, blur-safe.
//
// sample() returns the DESIGN.md §5 input object:
//   { throttle, steer, pitch, yaw, roll ∈ [−1,1], boost, jump, slide, jumpPressed }
// plus UI-only fields consumed by main.js (never sent to the server):
//   { ballcamPressed, menuPressed, scoreboardHeld, scoreboard }
//
// W/S always report throttle AND pitch, A/D always report steer AND yaw — the sim
// decides which to use per surface (send both). Sign convention (RL-faithful):
// W / stick-up ⇒ pitch −1 (nose down), S / stick-down ⇒ pitch +1 (nose up).
//
// No DOM/window access at module top level; listeners attach in the constructor.

const STORAGE_KEY = 'rw.bindings';
const PAD_STORAGE_KEY = 'rw.padBindings';
const DEADZONE = 0.12; // default stick/trigger noise floor (DESIGN §9; Options slider)
const DEADZONE_MIN = 0.02;
const DEADZONE_MAX = 0.4;

export const INPUT_ACTIONS = Object.freeze([
  'forward', 'reverse', 'left', 'right', 'jump', 'boost', 'slide',
  'airRollLeft', 'airRollRight', 'ballcam', 'scoreboard', 'menu'
]);

const DEFAULT_BINDINGS = Object.freeze({
  forward:      Object.freeze(['KeyW']),
  reverse:      Object.freeze(['KeyS']),
  left:         Object.freeze(['KeyA']),
  right:        Object.freeze(['KeyD']),
  jump:         Object.freeze(['Space']),
  boost:        Object.freeze(['ShiftLeft']),
  slide:        Object.freeze(['ControlLeft', 'KeyC']),
  airRollLeft:  Object.freeze(['KeyQ']),
  airRollRight: Object.freeze(['KeyE']),
  ballcam:      Object.freeze(['KeyR']),
  scoreboard:   Object.freeze(['Tab']),
  menu:         Object.freeze(['Escape'])
});

// V9.3 (John): controller buttons are REBINDABLE, same as keys. Defaults are
// Rocket League's controller canon. Steer/pitch live on the left stick (fixed);
// everything else is a button index into the standard-mapping layout, and a
// rebind can point at ANY reported button — which is also the escape hatch for
// non-standard-mapping pads.
export const PAD_ACTIONS = Object.freeze([
  'forward', 'reverse', 'jump', 'boost', 'slide',
  'airRollLeft', 'airRollRight', 'ballcam', 'scoreboard', 'menu'
]);
const DEFAULT_PAD_BINDINGS = Object.freeze({
  forward: 7,       // RT / R2 — analog throttle
  reverse: 6,       // LT / L2 — analog reverse/brake
  jump: 0,          // A / Cross
  boost: 1,         // B / Circle
  slide: 2,         // X / Square
  ballcam: 3,       // Y / Triangle
  airRollLeft: 4,   // LB / L1
  airRollRight: 5,  // RB / R1
  scoreboard: 8,    // Back / Select
  menu: 9           // Start / Options
});
export const PAD_BUTTON_NAMES = Object.freeze([
  'A', 'B', 'X', 'Y', 'LB', 'RB', 'LT', 'RT', 'BACK', 'START',
  'L3', 'R3', 'D-UP', 'D-DOWN', 'D-LEFT', 'D-RIGHT', 'GUIDE'
]);
export function padButtonName(i) {
  return PAD_BUTTON_NAMES[i] ?? ('BTN ' + i);
}
const PAD_MAX_BUTTONS = 32; // sanity cap for exotic pads

function clamp1(v) { return v < -1 ? -1 : v > 1 ? 1 : v; }

function applyDeadzone(v, dz) {
  const a = Math.abs(v);
  if (a < dz) return 0;
  return Math.sign(v) * (a - dz) / (1 - dz);
}

function btnDown(pad, i) {
  const b = pad.buttons[i];
  return !!(b && b.pressed);
}

function btnVal(pad, i) {
  const b = pad.buttons[i];
  if (!b) return 0;
  return typeof b.value === 'number' ? b.value : (b.pressed ? 1 : 0);
}

function isEditable(t) {
  return !!t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' ||
                 t.tagName === 'SELECT' || t.isContentEditable === true);
}

function copyDefaults() {
  const b = {};
  for (const a of INPUT_ACTIONS) b[a] = DEFAULT_BINDINGS[a].slice();
  return b;
}

function normalizeCodes(v) {
  if (typeof v === 'string' && v) return [v];
  if (Array.isArray(v) && v.length && v.every((c) => typeof c === 'string' && c)) return v.slice();
  return null;
}

function loadBindings() {
  const b = copyDefaults();
  try {
    const ls = typeof localStorage !== 'undefined' ? localStorage : null;
    const raw = ls && ls.getItem(STORAGE_KEY);
    if (raw) {
      const saved = JSON.parse(raw);
      if (saved && typeof saved === 'object') {
        for (const a of INPUT_ACTIONS) {
          const codes = normalizeCodes(saved[a]);
          if (codes) b[a] = codes;
        }
      }
    }
  } catch { /* unavailable or corrupt storage → defaults */ }
  return b;
}

function padIdentity(pad) {
  return (pad.index ?? 0) + '|' + (pad.id ?? '');
}

function heldButtons(pad) {
  const held = new Set();
  const n = Math.min(pad.buttons.length, PAD_MAX_BUTTONS);
  for (let i = 0; i < n; i++) {
    if (btnDown(pad, i) || btnVal(pad, i) > 0.5) held.add(i);
  }
  return held;
}

function copyPadDefaults() {
  return { ...DEFAULT_PAD_BINDINGS };
}

function loadPadBindings() {
  const b = copyPadDefaults();
  try {
    const ls = typeof localStorage !== 'undefined' ? localStorage : null;
    const raw = ls && ls.getItem(PAD_STORAGE_KEY);
    if (raw) {
      const saved = JSON.parse(raw);
      if (saved && typeof saved === 'object') {
        for (const a of PAD_ACTIONS) {
          const v = saved[a];
          if (Number.isInteger(v) && v >= 0 && v < PAD_MAX_BUTTONS) b[a] = v;
        }
      }
    }
  } catch { /* unavailable or corrupt storage → RL-canon defaults */ }
  return b;
}

export class InputManager {
  constructor(target = (typeof window !== 'undefined' ? window : null)) {
    this.bindings = loadBindings();
    this._codeToActions = new Map();
    this._rebuildCodeMap();

    this._downCodes = new Set();      // KeyboardEvent.code values currently held
    this._latch = { jump: false, ballcam: false, menu: false };   // keydown edges, cleared per sample
    this._padPrev = { jump: false, ballcam: false, menu: false }; // gamepad edge memory
    this._rebind = null;              // { action, cb } while capturing a KEY rebind
    this.padBindings = loadPadBindings();
    this._padRebind = null;           // { action, cb, seen, padKey } while capturing a PAD rebind
    this._padSuppress = new Set();    // buttons inert until released (post-rebind swallow)
    this._padBlurred = false;         // unfocused: browsers freeze the pad snapshot — ignore it
    this.padUiCapture = false;        // V9.4: padnav owns the controller (menus) — gameplay ignores it
    this._touch = null;               // V9.8: mobile joystick/buttons state (ui/touch.js)
    this._touchPrev = { jump: false };
    this._deadzone = DEADZONE;
    this.onPadChange = null;          // (padInfo|null) → main.js toast on connect/disconnect

    // Reused every sample() — hot path, no per-call allocation.
    this._out = {
      throttle: 0, steer: 0, pitch: 0, yaw: 0, roll: 0,
      boost: false, jump: false, slide: false, jumpPressed: false,
      ballcamPressed: false, menuPressed: false, scoreboardHeld: false, scoreboard: false
    };

    this._target = target;
    this._onKeyDown = this._handleKeyDown.bind(this);
    this._onKeyUp = this._handleKeyUp.bind(this);
    this._onBlur = this._handleBlur.bind(this);
    if (target) {
      // Capture phase so rebind interception beats any UI listener.
      target.addEventListener('keydown', this._onKeyDown, true);
      target.addEventListener('keyup', this._onKeyUp, true);
      target.addEventListener('blur', this._onBlur);
      this._onFocus = () => { this._padBlurred = false; };
      target.addEventListener('focus', this._onFocus);
      // V6 (John): mouse buttons are bindable — Mouse1/Mouse2/Mouse3 behave as
      // key codes. UI clicks never reach gameplay (guarded in the handler), and
      // the context menu is suppressed only while Mouse2 is actually bound.
      this._onMouseDown = (e) => this._handleMouse(e, true);
      this._onMouseUp = (e) => this._handleMouse(e, false);
      this._onCtx = (e) => {
        if (this._codeToActions.has('Mouse2') || this._rebind) e.preventDefault();
      };
      target.addEventListener('mousedown', this._onMouseDown, true);
      target.addEventListener('mouseup', this._onMouseUp, true);
      target.addEventListener('contextmenu', this._onCtx);
      // V9.3: surface controller hotplug to the UI (chip toast + options status)
      this._onPadConn = (e) => {
        if (!this.onPadChange) return;
        this.onPadChange(this.getPadInfo(), {
          connected: e?.type === 'gamepadconnected',
          id: e?.gamepad?.id ?? null
        });
      };
      target.addEventListener('gamepadconnected', this._onPadConn);
      target.addEventListener('gamepaddisconnected', this._onPadConn);
    }
  }

  destroy() {
    const t = this._target;
    if (t) {
      t.removeEventListener('keydown', this._onKeyDown, true);
      t.removeEventListener('keyup', this._onKeyUp, true);
      if (this._onMouseDown) {
        t.removeEventListener('mousedown', this._onMouseDown, true);
        t.removeEventListener('mouseup', this._onMouseUp, true);
        t.removeEventListener('contextmenu', this._onCtx);
      }
      t.removeEventListener('blur', this._onBlur);
      if (this._onFocus) t.removeEventListener('focus', this._onFocus);
      if (this._onPadConn) {
        t.removeEventListener('gamepadconnected', this._onPadConn);
        t.removeEventListener('gamepaddisconnected', this._onPadConn);
      }
    }
    this._target = null;
  }

  // ---- rebinding -----------------------------------------------------------

  // Capture the NEXT keydown as the new (sole) binding for `action`.
  // Escape cancels (cb receives null). Returns a function that cancels listening.
  listenForRebind(action, cb) {
    this._rebind = { action, cb };
    return () => { if (this._rebind && this._rebind.cb === cb) this._rebind = null; };
  }

  setBinding(action, codes) {
    if (!Object.prototype.hasOwnProperty.call(DEFAULT_BINDINGS, action)) return;
    const arr = normalizeCodes(codes);
    if (!arr) return;
    this.bindings[action] = arr;
    this._rebuildCodeMap();
    this._persist();
  }

  // ---- V9.3 controller rebinding ------------------------------------------

  // Capture the NEXT fresh pad button press as the binding for `action`.
  // Buttons already held when capture arms don't count until released first.
  // Returns a canceller. The captured press is swallowed (fires no action).
  listenForPadRebind(action, cb) {
    if (!PAD_ACTIONS.includes(action)) return () => {};
    const pad = this._pollPad();
    this._padRebind = {
      action, cb,
      padKey: pad ? padIdentity(pad) : null,
      seen: pad ? heldButtons(pad) : new Set()
    };
    return () => { if (this._padRebind && this._padRebind.cb === cb) this._padRebind = null; };
  }

  setPadBinding(action, index) {
    if (!PAD_ACTIONS.includes(action)) return;
    if (!Number.isInteger(index) || index < 0 || index >= PAD_MAX_BUTTONS) return;
    this.padBindings[action] = index;
    this._persistPad();
  }

  getPadBindings() {
    return { ...this.padBindings };
  }

  getPadInfo() {
    const p = this._pollPad();
    return p ? { id: p.id, mapping: p.mapping } : null;
  }

  // V9.4: menu navigation owns the pad while a UI layer is up. On release,
  // everything still held goes inert until released — the A that clicked
  // RESUME must not jump the boat.
  setPadUiCapture(v) {
    const on = !!v;
    if (on === this.padUiCapture) return;
    this.padUiCapture = on;
    if (!on) {
      const pad = this._padBlurred ? null : this._pollPad();
      this._padSuppress = pad ? heldButtons(pad) : new Set();
      this._padPrev.jump = this._padPrev.ballcam = this._padPrev.menu = true;
    }
  }

  isPadCapturing() {
    return !!this._padRebind;
  }

  setDeadzone(v) {
    const n = Number(v);
    if (!Number.isFinite(n)) return;
    this._deadzone = Math.min(DEADZONE_MAX, Math.max(DEADZONE_MIN, n));
  }

  _persistPad() {
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(PAD_STORAGE_KEY, JSON.stringify(this.padBindings));
      }
    } catch { /* private mode / quota */ }
  }

  // V9.8: mobile controls — ui/touch.js hands us its live state object once.
  attachTouch(touchState) {
    this._touch = touchState;
  }

  // Suppression-aware button reads (post-rebind swallow) — no closures in the
  // 60Hz sample() path.
  _padDown(pad, i) {
    return !this._padSuppress.has(i) && btnDown(pad, i);
  }

  _padVal(pad, i) {
    return this._padSuppress.has(i) ? 0 : btnVal(pad, i);
  }

  _capturePadRebind(pad) {
    const cap = this._padRebind;
    // A different pad than the one capture armed on (hotplug, fallback swap,
    // or Chrome exposing a pad only after its wake-up press): reseed the
    // held-set from THIS pad and require a fresh press on it.
    const key = padIdentity(pad);
    if (cap.padKey !== key) {
      cap.padKey = key;
      cap.seen = heldButtons(pad);
      return;
    }
    const n = Math.min(pad.buttons.length, PAD_MAX_BUTTONS);
    for (let i = 0; i < n; i++) {
      const down = btnDown(pad, i) || btnVal(pad, i) > 0.5;
      if (!down) { cap.seen.delete(i); continue; }
      if (cap.seen.has(i)) continue;
      this._padRebind = null;
      this.setPadBinding(cap.action, i);
      // Everything held right now stays INERT until released — the keyboard
      // rebind has the same rule (a swallowed keydown never enters _downCodes).
      this._padSuppress = heldButtons(pad);
      this._padPrev.jump = this._padPrev.ballcam = this._padPrev.menu = true;
      if (cap.cb) cap.cb(i);
      return;
    }
  }

  getBindings() {
    const out = {};
    for (const a of INPUT_ACTIONS) out[a] = this.bindings[a].slice();
    return out;
  }

  resetBindings() {
    this.bindings = copyDefaults();
    this.padBindings = copyPadDefaults();
    this._rebuildCodeMap();
    this._persist();
    this._persistPad();
  }

  _persist() {
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(this.bindings));
      }
    } catch { /* private mode / quota — bindings still live for this session */ }
  }

  _rebuildCodeMap() {
    this._codeToActions.clear();
    for (const a of INPUT_ACTIONS) {
      const codes = this.bindings[a];
      for (let i = 0; i < codes.length; i++) {
        let list = this._codeToActions.get(codes[i]);
        if (!list) { list = []; this._codeToActions.set(codes[i], list); }
        list.push(a);
      }
    }
  }

  // ---- event handlers ------------------------------------------------------

  _handleKeyDown(e) {
    const code = e.code;
    if (!code) return;
    // V9.1 chat: keystrokes aimed at a form field never drive the boat.
    const t = e.target;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA')) return;

    if (this._rebind) {
      e.preventDefault();
      e.stopPropagation();
      const { action, cb } = this._rebind;
      this._rebind = null;
      if (code === 'Escape') { if (cb) cb(null); return; }
      this.setBinding(action, code);
      if (cb) cb(code);
      return;
    }

    // V9.3: Escape backs out of a PAD capture too — without this it falls
    // through to the menu binding and slams the whole options screen shut.
    if (this._padRebind && code === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      const cap = this._padRebind;
      this._padRebind = null;
      if (cap.cb) cap.cb(null);
      return;
    }

    if (isEditable(e.target)) return; // don't eat typing in lobby/settings fields

    const actions = this._codeToActions.get(code);
    if (!actions) return;
    e.preventDefault(); // Tab focus-cycling, Space scroll, etc.
    if (e.repeat) return;

    const fresh = !this._downCodes.has(code);
    this._downCodes.add(code);
    if (!fresh) return;
    for (let i = 0; i < actions.length; i++) {
      const a = actions[i];
      if (a === 'jump') this._latch.jump = true;
      else if (a === 'ballcam') this._latch.ballcam = true;
      else if (a === 'menu') this._latch.menu = true;
    }
  }

  _handleMouse(e, down) {
    const code = 'Mouse' + (e.button + 1);   // 0→Mouse1 (left), 1→Mouse2? no: standardize below
    // DOM: button 0 = left, 1 = middle, 2 = right. Display codes: Mouse1 left,
    // Mouse2 right, Mouse3 middle (gamer convention).
    const mapped = e.button === 0 ? 'Mouse1' : e.button === 2 ? 'Mouse2' : e.button === 1 ? 'Mouse3' : code;
    if (down && this._rebind) {
      const { action, cb } = this._rebind;
      this._rebind = null;
      e.preventDefault();
      this.setBinding(action, mapped);
      if (cb) cb(mapped);
      return;
    }
    // Clicks on the UI layer stay UI clicks — only canvas/world input drives boats.
    if (e.target && e.target.closest && e.target.closest('#ui')) return;
    const actions = this._codeToActions.get(mapped);
    if (!actions) return;
    e.preventDefault();
    if (down) {
      const fresh = !this._downCodes.has(mapped);
      this._downCodes.add(mapped);
      if (!fresh) return;
      for (let i = 0; i < actions.length; i++) {
        const a = actions[i];
        if (a === 'jump') this._latch.jump = true;
        else if (a === 'ballcam') this._latch.ballcam = true;
        else if (a === 'menu') this._latch.menu = true;
      }
    } else {
      this._downCodes.delete(mapped);
    }
  }

  _handleKeyUp(e) {
    const t = e.target;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA')) return;
    const code = e.code;
    if (!code) return;
    // Always release, even if focus moved to an editable mid-hold.
    if (this._downCodes.delete(code) && !isEditable(e.target)) e.preventDefault();
  }

  _handleBlur() {
    // Alt-tab safety: no stuck keys, no stale edges. The PAD needs it too:
    // unfocused documents get a frozen getGamepads() snapshot, so a trigger
    // held at blur would drive the boat forever. Ignore the pad until refocus.
    this._downCodes.clear();
    this._latch.jump = this._latch.ballcam = this._latch.menu = false;
    this._padBlurred = true;
    this._padPrev.jump = this._padPrev.ballcam = this._padPrev.menu = false;
  }

  _isDown(action) {
    const codes = this.bindings[action];
    for (let i = 0; i < codes.length; i++) {
      if (this._downCodes.has(codes[i])) return true;
    }
    return false;
  }

  _pollPad() {
    const nav = typeof navigator !== 'undefined' ? navigator : null;
    if (!nav || typeof nav.getGamepads !== 'function') return null;
    const pads = nav.getGamepads();
    if (!pads) return null;
    let fallback = null;
    for (let i = 0; i < pads.length; i++) {
      const p = pads[i];
      if (!p || !p.connected) continue;
      if (p.mapping === 'standard') return p;
      if (!fallback) fallback = p;
    }
    return fallback;
  }

  // ---- per-tick sampling ---------------------------------------------------

  sample() {
    const o = this._out;

    const kf = this._isDown('forward') ? 1 : 0;
    const kr = this._isDown('reverse') ? 1 : 0;
    let throttle = kf - kr;
    let steer = (this._isDown('right') ? 1 : 0) - (this._isDown('left') ? 1 : 0);
    let pitch = kr - kf; // W ⇒ nose down (−), S ⇒ nose up (+)
    let roll = (this._isDown('airRollRight') ? 1 : 0) - (this._isDown('airRollLeft') ? 1 : 0);
    let jumpHeld = this._isDown('jump');
    let boost = this._isDown('boost');
    let slide = this._isDown('slide');
    let sbHeld = this._isDown('scoreboard');
    let jumpPressed = this._latch.jump;
    let ballcamPressed = this._latch.ballcam;
    let menuPressed = this._latch.menu;

    const pad = this._padBlurred ? null : this._pollPad();
    let padJump = false, padBallcam = false, padMenu = false;
    if (pad && this._padRebind) {
      // Rebind capture owns the pad this frame: the press being bound must not
      // fire whatever it used to (or is about to) mean. Edge memory keeps
      // ticking below so no stale edge fires when capture ends.
      this._capturePadRebind(pad);
      padJump = this._padPrev.jump;
      padBallcam = this._padPrev.ballcam;
      padMenu = this._padPrev.menu;
    } else if (pad && !this.padUiCapture) {
      // Post-rebind swallow: buttons in _padSuppress stay inert until released.
      const sup = this._padSuppress;
      if (sup.size) {
        for (const i of sup) {
          if (!(btnDown(pad, i) || btnVal(pad, i) > 0.5)) sup.delete(i);
        }
      }
      const pb = this.padBindings;
      const dz = this._deadzone;
      const ax = pad.axes;
      steer += applyDeadzone(ax[0] || 0, dz);
      pitch += applyDeadzone(ax[1] || 0, dz); // stick up (−1) = nose down, matches W
      throttle += applyDeadzone(this._padVal(pad, pb.forward), dz) - applyDeadzone(this._padVal(pad, pb.reverse), dz);
      padJump = this._padDown(pad, pb.jump);
      if (this._padDown(pad, pb.slide)) slide = true;
      if (this._padDown(pad, pb.boost)) boost = true;
      padBallcam = this._padDown(pad, pb.ballcam);
      if (this._padDown(pad, pb.airRollLeft)) roll -= 1;
      if (this._padDown(pad, pb.airRollRight)) roll += 1;
      if (this._padDown(pad, pb.scoreboard)) sbHeld = true;
      padMenu = this._padDown(pad, pb.menu);
      if (padJump) jumpHeld = true;
      jumpPressed = jumpPressed || (padJump && !this._padPrev.jump);
      ballcamPressed = ballcamPressed || (padBallcam && !this._padPrev.ballcam);
      menuPressed = menuPressed || (padMenu && !this._padPrev.menu);
    }
    this._padPrev.jump = padJump;
    this._padPrev.ballcam = padBallcam;
    this._padPrev.menu = padMenu;
    this._latch.jump = this._latch.ballcam = this._latch.menu = false;

    // V9.8 touch (mobile): ONE general stick — up=throttle, down=reverse,
    // sides=steer; the same axes ride pitch/yaw so the air just works (the sim
    // picks per surface, exactly like W/S/A/D). Near-full deflection auto-
    // powerslides (Sideswipe-style assist; there is no third button).
    const ts = this._touch;
    if (ts) {
      if (ts.active) {
        steer += ts.x;
        throttle += -ts.y;
        pitch += ts.y; // stick up ⇒ nose down, matching W
        if (Math.abs(ts.x) > 0.9) slide = true;
      }
      if (ts.jump) jumpHeld = true;
      jumpPressed = jumpPressed || (ts.jump && !this._touchPrev.jump);
      this._touchPrev.jump = ts.jump;
      if (ts.boost) boost = true;
      if (ts.ballcamTap) { ballcamPressed = true; ts.ballcamTap = false; }
    }

    o.throttle = clamp1(throttle);
    o.steer = clamp1(steer);
    o.pitch = clamp1(pitch);
    o.yaw = o.steer; // A/D + stick-X double as yaw airborne; sim picks (§5)
    o.roll = clamp1(roll);
    o.boost = boost;
    o.jump = jumpHeld;
    o.slide = slide;
    o.jumpPressed = jumpPressed;
    o.ballcamPressed = ballcamPressed;
    o.menuPressed = menuPressed;
    o.scoreboardHeld = sbHeld;
    o.scoreboard = sbHeld;
    return o;
  }
}
