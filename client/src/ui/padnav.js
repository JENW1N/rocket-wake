// client/src/ui/padnav.js — V9.4 controller MENU navigation (John: "essential").
//
// D-pad / left stick move a visible focus ring between interactive elements of
// the topmost UI layer; A activates, B backs out, START is surfaced to main.js
// (options toggle). Menu buttons use FIXED console conventions (A=0, B=1,
// START=9, D-pad 12-15) — gameplay rebinds never apply to menus, same as RL.
//
// While a layer is active, main.js flips InputManager.padUiCapture so the pad
// stops driving the boat; the handoff back suppresses still-held buttons.
// Layers are resolved fresh every frame: first { resolve() } to return an
// element wins, focusables are collected live from the DOM (visible + enabled),
// so screens/popovers/modals need no registration beyond their layer.
//
// Ring visibility follows input mode: any pad input shows it, mouse movement
// hides it (RL-style device switching). No DOM access at module top level.

const INTERACTIVE = 'button, input, select, .rw-gcard-cell, [data-padnav]';
const STICK_ON = 0.55;   // stick engages a direction…
const STICK_OFF = 0.35;  // …and releases with hysteresis
const REPEAT_DELAY_MS = 340;
const REPEAT_MS = 150;
const BTN = { A: 0, B: 1, START: 9, UP: 12, DOWN: 13, LEFT: 14, RIGHT: 15 };
const DIRS = { up: [0, -1], down: [0, 1], left: [-1, 0], right: [1, 0] };

// Geometric next-focus pick — exported pure for tests. Candidates strictly on
// the `dir` side of `from`'s center win by primary distance plus a stiff
// penalty for orthogonal misalignment (keeps columns feeling like columns).
export function pickNext(from, candidates, dir) {
  const [dx, dy] = DIRS[dir];
  const fx = from.x + from.width / 2;
  const fy = from.y + from.height / 2;
  let best = null;
  let bestScore = Infinity;
  for (const c of candidates) {
    const r = c.rect;
    const cx = r.x + r.width / 2;
    const cy = r.y + r.height / 2;
    const px = cx - fx;
    const py = cy - fy;
    const primary = px * dx + py * dy;      // distance along the direction
    if (primary < 1) continue;              // not on that side
    const ortho = Math.abs(px * dy) + Math.abs(py * dx);
    const score = primary + ortho * 2.5;
    if (score < bestScore) { bestScore = score; best = c; }
  }
  return best;
}

function isShown(el) {
  return !!el && el.getClientRects().length > 0;
}

export function createPadNav({ root, layers = [], onStart, suspended = () => false } = {}) {
  if (!root) throw new Error('createPadNav: root element required');
  const doc = root.ownerDocument;
  const win = doc.defaultView;

  const ring = doc.createElement('div');
  ring.className = 'rw-padfocus rw-hidden';
  root.appendChild(ring);

  let focused = null;          // Element under the ring
  let layerEl = null;          // active layer element (focus scope)
  let mouseMode = true;        // mouse hides the ring until pad input returns
  let stickDir = null;         // engaged stick direction (hysteresis)
  let heldDir = null;          // direction being auto-repeated
  let heldSince = 0;
  let lastRepeat = 0;
  const prev = { a: false, b: false, start: false, up: false, down: false, left: false, right: false };

  let lastMouse = null;
  const onMouseMove = (e) => {
    if (lastMouse && Math.abs(e.clientX - lastMouse.x) + Math.abs(e.clientY - lastMouse.y) < 8) return;
    lastMouse = { x: e.clientX, y: e.clientY };
    mouseMode = true;
    renderRing();
  };
  win.addEventListener('mousemove', onMouseMove, { passive: true });

  function pollPad() {
    const pads = win.navigator?.getGamepads?.();
    if (!pads) return null;
    for (let i = 0; i < pads.length; i++) {
      const p = pads[i];
      if (p && p.connected) return p;
    }
    return null;
  }

  function focusables() {
    if (!layerEl) return [];
    const out = [];
    for (const el of layerEl.querySelectorAll(INTERACTIVE)) {
      if (el.disabled || !isShown(el)) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width < 2 || rect.height < 2) continue;
      out.push({ el, rect });
    }
    return out;
  }

  function setFocus(el) {
    focused = el;
    if (el) el.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    renderRing();
  }

  function renderRing() {
    if (mouseMode || !focused || !isShown(focused)) {
      ring.classList.add('rw-hidden');
      return;
    }
    const r = focused.getBoundingClientRect();
    ring.classList.remove('rw-hidden');
    ring.style.left = (r.x - 4) + 'px';
    ring.style.top = (r.y - 4) + 'px';
    ring.style.width = (r.width + 8) + 'px';
    ring.style.height = (r.height + 8) + 'px';
  }

  function move(dir) {
    const list = focusables();
    if (!list.length) { setFocus(null); return; }
    if (!focused || !isShown(focused)) {
      setFocus(list[0].el);
      return;
    }
    // Left/right on a slider ADJUST it instead of leaving (RL settings feel).
    if (focused.tagName === 'INPUT' && focused.type === 'range' && (dir === 'left' || dir === 'right')) {
      if (dir === 'left') focused.stepDown(); else focused.stepUp();
      focused.dispatchEvent(new win.Event('input', { bubbles: true }));
      renderRing();
      return;
    }
    if (focused.tagName === 'SELECT' && (dir === 'left' || dir === 'right')) {
      const n = focused.selectedIndex + (dir === 'right' ? 1 : -1);
      if (n >= 0 && n < focused.options.length) {
        focused.selectedIndex = n;
        focused.dispatchEvent(new win.Event('change', { bubbles: true }));
      }
      return;
    }
    const next = pickNext(focused.getBoundingClientRect(), list.filter((c) => c.el !== focused), dir);
    if (next) setFocus(next.el);
  }

  function activate() {
    if (!focused || !isShown(focused)) return;
    const a = doc.activeElement;
    if (a && a !== focused && (a.tagName === 'INPUT' || a.tagName === 'TEXTAREA')) a.blur();
    if (focused.tagName === 'INPUT' && (focused.type === 'text' || focused.type === 'password')) {
      focused.focus();   // A on a text field hands off to the keyboard
      return;
    }
    focused.click();
  }

  function back(layer) {
    const a = doc.activeElement;
    if (a && (a.tagName === 'INPUT' || a.tagName === 'TEXTAREA') && a.type !== 'range') {
      a.blur();          // first B backs out of typing
      return;
    }
    layer.back?.(layerEl);
  }

  // ---- per-frame driver (main.js render loop) — returns "layer active?" ----
  function update(nowMs) {
    let active = null;
    let activeEl = null;
    for (const L of layers) {
      const el = L.resolve();
      if (el) { active = L; activeEl = el; break; }
    }
    if (!active) {
      layerEl = null;
      setFocusNull();
      return false;
    }
    if (activeEl !== layerEl) {
      layerEl = activeEl;
      focused = null; // fresh layer, fresh default focus on next move
      renderRing();
    }

    const pad = pollPad();
    if (!pad) return false;
    if (suspended()) return true; // pad rebind capture owns the pad; stay captured

    // --- read fixed menu buttons -------------------------------------------
    const down = (i) => !!(pad.buttons[i] && pad.buttons[i].pressed);
    const a = down(BTN.A);
    const b = down(BTN.B);
    const start = down(BTN.START);
    const dpad = {
      up: down(BTN.UP), down: down(BTN.DOWN), left: down(BTN.LEFT), right: down(BTN.RIGHT)
    };
    // left stick with hysteresis → one direction at a time
    const ax = pad.axes[0] || 0;
    const ay = pad.axes[1] || 0;
    let sd = stickDir;
    const mag = Math.max(Math.abs(ax), Math.abs(ay));
    if (sd && mag < STICK_OFF) sd = null;
    if (!sd && mag > STICK_ON) {
      sd = Math.abs(ax) > Math.abs(ay) ? (ax > 0 ? 'right' : 'left') : (ay > 0 ? 'down' : 'up');
    }
    const stickChanged = sd !== stickDir;
    stickDir = sd;

    let dir = null;
    for (const d of ['up', 'down', 'left', 'right']) {
      if (dpad[d] && !prev[d]) dir = d;              // d-pad edge
    }
    if (!dir && stickChanged && sd) dir = sd;        // stick engage edge

    // auto-repeat whichever direction is physically held
    const heldNow = dpad.up ? 'up' : dpad.down ? 'down' : dpad.left ? 'left' : dpad.right ? 'right' : sd;
    if (heldNow !== heldDir) {
      heldDir = heldNow;
      heldSince = nowMs;
      lastRepeat = nowMs;
    } else if (heldDir && !dir && nowMs - heldSince > REPEAT_DELAY_MS && nowMs - lastRepeat > REPEAT_MS) {
      dir = heldDir;
      lastRepeat = nowMs;
    }

    if (dir) {
      mouseMode = false;
      move(dir);
    }
    if (a && !prev.a) { mouseMode = false; if (!focused) move('down'); else activate(); }
    if (b && !prev.b) { mouseMode = false; back(active); }
    if (start && !prev.start) onStart?.();

    prev.a = a; prev.b = b; prev.start = start;
    prev.up = dpad.up; prev.down = dpad.down; prev.left = dpad.left; prev.right = dpad.right;

    if (!mouseMode) renderRing(); // tracks moving layouts (scroll, live rerenders)
    return true;
  }

  function setFocusNull() {
    if (focused !== null) {
      focused = null;
      renderRing();
    } else {
      ring.classList.add('rw-hidden');
    }
  }

  return {
    update,
    destroy() {
      win.removeEventListener('mousemove', onMouseMove);
      ring.remove();
    }
  };
}
