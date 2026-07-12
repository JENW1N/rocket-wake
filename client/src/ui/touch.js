// client/src/ui/touch.js — V9.8 mobile controls (John: Sideswipe-easy).
//
// ONE general joystick on the left half: push up = throttle, pull down =
// reverse, sides = steer — and because the input contract sends throttle AND
// pitch (steer AND yaw) together with the sim picking per surface, the same
// stick automatically becomes pitch/yaw in the air. Right half: two big
// angled buttons — JUMP and BOOST — nothing else. Double-tap anywhere on the
// right half toggles ball-cam. Powerslide auto-applies at near-full stick
// deflection (assist; no third button).
//
// The joystick is DYNAMIC: it anchors where the thumb lands (no fixed base to
// hunt for), caps at JOY_RADIUS px, and hides on release. Multi-touch safe:
// the stick tracks its own pointerId; buttons track theirs.
//
// InputManager merges this as a third source (after keyboard+pad):
//   input.attachTouch(touch.state)
// state: { active, x, y ∈ [-1,1], jump, boost, ballcamTap (edge, consumed) }.
// Only mounted when the device reports coarse pointers (isTouchDevice()).

export function isTouchDevice(win = typeof window !== 'undefined' ? window : null) {
  if (!win) return false;
  return (win.navigator.maxTouchPoints ?? 0) > 0 &&
    win.matchMedia && win.matchMedia('(pointer: coarse)').matches;
}

const JOY_RADIUS = 58;      // px of full deflection
const JOY_DEAD = 0.14;      // center dead zone (fraction of radius)
const DOUBLE_TAP_MS = 280;

const CSS = `
.rw-touch { position: absolute; inset: 0; pointer-events: none; z-index: 20; }
#rw-hud.rw-hidden ~ .rw-touch, .rw-touch.rw-hidden { display: none; }
.rw-touch-zone { position: absolute; top: 0; bottom: 0; pointer-events: auto; touch-action: none; }
.rw-touch-left { left: 0; width: 50%; }
.rw-touch-right { right: 0; width: 50%; }
.rw-joy {
  position: absolute; width: ${JOY_RADIUS * 2 + 34}px; height: ${JOY_RADIUS * 2 + 34}px;
  margin: ${-(JOY_RADIUS + 17)}px 0 0 ${-(JOY_RADIUS + 17)}px;
  border-radius: 50%; display: none; pointer-events: none;
  background: radial-gradient(circle, rgba(8, 24, 38, 0.14) 55%, rgba(127, 231, 255, 0.10) 100%);
  box-shadow: inset 0 0 0 2px rgba(127, 231, 255, 0.28);
}
.rw-joy.on { display: block; }
.rw-joy-nub {
  position: absolute; left: 50%; top: 50%; width: 54px; height: 54px;
  margin: -27px 0 0 -27px; border-radius: 50%;
  background: radial-gradient(circle at 35% 30%, rgba(190, 240, 255, 0.95), rgba(0, 170, 220, 0.85));
  box-shadow: 0 3px 12px rgba(0, 0, 0, 0.4), inset 0 0 0 2px rgba(255, 255, 255, 0.5);
}
.rw-tbtn {
  position: absolute; pointer-events: auto; touch-action: none; user-select: none;
  display: grid; place-items: center;
  font: 900 italic 15px -apple-system, 'Segoe UI', Roboto, sans-serif; letter-spacing: 2px;
  color: #eaf6ff; text-shadow: 0 1px 2px rgba(0, 0, 0, 0.6);
  background: linear-gradient(165deg, rgba(16, 42, 62, 0.62), rgba(5, 16, 27, 0.7));
  clip-path: polygon(0 16px, 16px 0, 100% 0, 100% calc(100% - 16px), calc(100% - 16px) 100%, 0 100%);
  box-shadow: inset 0 0 0 2px rgba(127, 231, 255, 0.35);
}
.rw-tbtn:active, .rw-tbtn.down { background: linear-gradient(165deg, rgba(0, 170, 220, 0.55), rgba(8, 60, 88, 0.7)); }
.rw-tbtn-jump { right: 26px; bottom: 34px; width: 108px; height: 108px; font-size: 17px; }
.rw-tbtn-boost {
  right: 152px; bottom: 92px; width: 88px; height: 88px;
  box-shadow: inset 0 0 0 2px rgba(255, 159, 82, 0.5);
  color: #ffd9b0;
}
.rw-tbtn-boost:active, .rw-tbtn-boost.down { background: linear-gradient(165deg, rgba(255, 122, 34, 0.5), rgba(120, 50, 8, 0.65)); }
.rw-tbtn-pause {
  left: 12px; top: 10px; width: 52px; height: 42px;
  display: flex; align-items: center; justify-content: center; gap: 6px;
}
.rw-tbtn-pause i {
  width: 6px; height: 18px; background: #eaf6ff; display: block;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.5);
}
@media (min-width: 900px) and (pointer: fine) { .rw-touch { display: none; } }
`;

export function createTouchControls({ root, onPause } = {}) {
  if (!root) throw new Error('createTouchControls: root element required');
  const doc = root.ownerDocument;
  if (!doc.getElementById('rw-touch-style')) {
    const st = doc.createElement('style');
    st.id = 'rw-touch-style';
    st.textContent = CSS;
    doc.head.appendChild(st);
  }
  const el = (tag, cls, parent, text) => {
    const n = doc.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    parent.appendChild(n);
    return n;
  };

  const wrap = el('div', 'rw-touch rw-hidden', root);
  const left = el('div', 'rw-touch-zone rw-touch-left', wrap);
  const right = el('div', 'rw-touch-zone rw-touch-right', wrap);
  const joy = el('div', 'rw-joy', wrap);
  const nub = el('div', 'rw-joy-nub', joy);
  const btnJump = el('div', 'rw-tbtn rw-tbtn-jump', right, 'JUMP');
  const btnBoost = el('div', 'rw-tbtn rw-tbtn-boost', right, 'BOOST');
  // V9.9 (John): mobile finally gets a pause — two-bar chip, top-left corner.
  const btnPause = el('div', 'rw-tbtn rw-tbtn-pause', wrap);
  el('i', '', btnPause);
  el('i', '', btnPause);
  btnPause.addEventListener('pointerdown', (e) => {
    e.stopPropagation();
    onPause?.();
  });

  const state = { active: false, x: 0, y: 0, jump: false, boost: false, ballcamTap: false };

  // ---- dynamic joystick ------------------------------------------------------
  let joyId = null;
  let ax = 0, ay = 0; // anchor
  function setStick(cx, cy) {
    let dx = cx - ax, dy = cy - ay;
    const len = Math.hypot(dx, dy);
    if (len > JOY_RADIUS) { dx *= JOY_RADIUS / len; dy *= JOY_RADIUS / len; }
    nub.style.transform = `translate(${dx}px, ${dy}px)`;
    let nx = dx / JOY_RADIUS, ny = dy / JOY_RADIUS;
    const mag = Math.hypot(nx, ny);
    if (mag < JOY_DEAD) { nx = 0; ny = 0; }
    else {
      const scale = (mag - JOY_DEAD) / (1 - JOY_DEAD) / mag;
      nx *= scale; ny *= scale;
    }
    state.x = nx;
    state.y = ny;
  }
  left.addEventListener('pointerdown', (e) => {
    if (joyId !== null) return;
    joyId = e.pointerId;
    ax = e.clientX; ay = e.clientY;
    joy.style.left = ax + 'px';
    joy.style.top = ay + 'px';
    joy.classList.add('on');
    setStick(e.clientX, e.clientY);
    try { left.setPointerCapture(e.pointerId); } catch { /* synthetic/stale pointer */ }
    state.active = true;
  });
  left.addEventListener('pointermove', (e) => {
    if (e.pointerId === joyId) setStick(e.clientX, e.clientY);
  });
  const joyEnd = (e) => {
    if (e.pointerId !== joyId) return;
    joyId = null;
    joy.classList.remove('on');
    nub.style.transform = '';
    state.x = 0; state.y = 0; state.active = false;
  };
  left.addEventListener('pointerup', joyEnd);
  left.addEventListener('pointercancel', joyEnd);

  // ---- buttons ----------------------------------------------------------------
  function bindButton(btn, key) {
    let pid = null;
    btn.addEventListener('pointerdown', (e) => {
      pid = e.pointerId;
      state[key] = true;
      btn.classList.add('down');
      try { btn.setPointerCapture(e.pointerId); } catch { /* synthetic/stale pointer */ }
      e.stopPropagation();
    });
    const up = (e) => {
      if (e.pointerId !== pid) return;
      pid = null;
      state[key] = false;
      btn.classList.remove('down');
    };
    btn.addEventListener('pointerup', up);
    btn.addEventListener('pointercancel', up);
  }
  bindButton(btnJump, 'jump');
  bindButton(btnBoost, 'boost');

  // ---- double-tap right zone = ball-cam ---------------------------------------
  let lastTap = 0;
  right.addEventListener('pointerdown', (e) => {
    if (e.target === btnJump || e.target === btnBoost) return;
    const now = performance.now();
    if (now - lastTap < DOUBLE_TAP_MS) state.ballcamTap = true;
    lastTap = now;
  });

  return {
    state,
    setVisible(v) { wrap.classList.toggle('rw-hidden', !v); },
    destroy() { wrap.remove(); }
  };
}
