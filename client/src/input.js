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
const DEADZONE = 0.12; // gamepad sticks + trigger noise floor (DESIGN §9)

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

// Standard-mapping gamepad indices: A jump, B slide, X boost, Y ballcam,
// LB/RB air roll, LT/RT analog reverse/throttle, Back scoreboard, Start menu.
const PB = { A: 0, B: 1, X: 2, Y: 3, LB: 4, RB: 5, LT: 6, RT: 7, BACK: 8, START: 9 };

function clamp1(v) { return v < -1 ? -1 : v > 1 ? 1 : v; }

function deadzone(v) {
  const a = Math.abs(v);
  if (a < DEADZONE) return 0;
  return Math.sign(v) * (a - DEADZONE) / (1 - DEADZONE);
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

export class InputManager {
  constructor(target = (typeof window !== 'undefined' ? window : null)) {
    this.bindings = loadBindings();
    this._codeToActions = new Map();
    this._rebuildCodeMap();

    this._downCodes = new Set();      // KeyboardEvent.code values currently held
    this._latch = { jump: false, ballcam: false, menu: false };   // keydown edges, cleared per sample
    this._padPrev = { jump: false, ballcam: false, menu: false }; // gamepad edge memory
    this._rebind = null;              // { action, cb } while capturing a rebind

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

  getBindings() {
    const out = {};
    for (const a of INPUT_ACTIONS) out[a] = this.bindings[a].slice();
    return out;
  }

  resetBindings() {
    this.bindings = copyDefaults();
    this._rebuildCodeMap();
    this._persist();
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
    // Alt-tab safety: no stuck keys, no stale edges.
    this._downCodes.clear();
    this._latch.jump = this._latch.ballcam = this._latch.menu = false;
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

    const pad = this._pollPad();
    let padJump = false, padBallcam = false, padMenu = false;
    if (pad) {
      const ax = pad.axes;
      steer += deadzone(ax[0] || 0);
      pitch += deadzone(ax[1] || 0); // stick up (−1) = nose down, matches W
      throttle += deadzone(btnVal(pad, PB.RT)) - deadzone(btnVal(pad, PB.LT));
      padJump = btnDown(pad, PB.A);
      if (btnDown(pad, PB.B)) slide = true;
      if (btnDown(pad, PB.X)) boost = true;
      padBallcam = btnDown(pad, PB.Y);
      if (btnDown(pad, PB.LB)) roll -= 1;
      if (btnDown(pad, PB.RB)) roll += 1;
      if (btnDown(pad, PB.BACK)) sbHeld = true;
      padMenu = btnDown(pad, PB.START);
      if (padJump) jumpHeld = true;
      jumpPressed = jumpPressed || (padJump && !this._padPrev.jump);
      ballcamPressed = ballcamPressed || (padBallcam && !this._padPrev.ballcam);
      menuPressed = menuPressed || (padMenu && !this._padPrev.menu);
    }
    this._padPrev.jump = padJump;
    this._padPrev.ballcam = padBallcam;
    this._padPrev.menu = padMenu;
    this._latch.jump = this._latch.ballcam = this._latch.menu = false;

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
