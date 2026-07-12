// Rocket Wake — client settings store + Esc pause menu (DESIGN.md §9 settings.js).
//
// `settings` is a reactive store persisted to localStorage "rw.settings".
// The store is import-safe in plain Node (all localStorage/document access is
// guarded or deferred); DOM work happens only inside createPauseMenu()/applyTheme().
//
// V5 quality surface (DESIGN-V5 §1) — the exact keys the main.js governor reads:
//   'quality'    ∈ 'auto' | 'low' | 'med' | 'high' (QUALITY_OPTIONS). DEFAULT
//                'auto': the rolling-frame-time governor picks the tier freely
//                (including the internal 'potato' floor, which is never a
//                settings value). An explicit low/med/high PINS the ceiling —
//                the governor may step DOWN from it under load but never above.
//   'fpsReadout' boolean — HUD frame-rate + active-tier readout toggle.
// Both persist in localStorage "rw.settings" and fire subscribe(key, value).

import { TEAM_COLORS, AUDIO } from '../../../shared/constants.js';
import { padButtonName } from '../input.js';

const STORAGE_KEY = 'rw.settings';

export const QUALITY_LEVELS = Object.freeze(['low', 'med', 'high']); // renderer tiers (pinnable)
export const QUALITY_OPTIONS = Object.freeze(['auto', ...QUALITY_LEVELS]); // settings values
export const FOV_MIN = 60;
export const FOV_MAX = 110;
export const WAVE_DETAIL_MAX = 2;

export const SETTINGS_DEFAULTS = Object.freeze({
  quality: 'auto',      // 'auto' | 'low' | 'med' | 'high' (V5: auto-governor is the default)
  fov: 75,              // degrees, FOV_MIN..FOV_MAX
  cameraShake: true,
  waveDetail: 1,        // VISUAL wave detail scale 0..2 — never physics (that's the lobby host setting)
  colorblind: false,    // blue/orange → cyan/magenta (TEAM_COLORS.colorblind)
  name: '',
  pingGraph: false,
  fpsReadout: false,    // V5: HUD FPS + quality-tier readout
  padDeadzone: 0.12,    // V9.3: controller stick/trigger deadzone (input.js)
  // V2 — audio.js reads these (AUDIO constants are the factory defaults)
  'audio.master': AUDIO.master,
  'audio.sfx': AUDIO.sfx,
  'audio.crowd': AUDIO.crowd,
  // V2 — replay.js consults this before taking over the camera on goals
  'replay.enabled': true
});

function clampNum(v, lo, hi, fallback) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : fallback;
}

function sanitize(key, value) {
  switch (key) {
    case 'quality':
      return QUALITY_OPTIONS.includes(value) ? value : SETTINGS_DEFAULTS.quality;
    case 'fov':
      return Math.round(clampNum(value, FOV_MIN, FOV_MAX, SETTINGS_DEFAULTS.fov));
    case 'waveDetail':
      return clampNum(value, 0, WAVE_DETAIL_MAX, SETTINGS_DEFAULTS.waveDetail);
    case 'padDeadzone':
      return clampNum(value, 0.02, 0.4, SETTINGS_DEFAULTS.padDeadzone);
    case 'cameraShake':
    case 'colorblind':
    case 'pingGraph':
    case 'fpsReadout':
    case 'replay.enabled':
      return !!value;
    case 'audio.master':
    case 'audio.sfx':
    case 'audio.crowd':
      return clampNum(value, 0, 1, SETTINGS_DEFAULTS[key]);
    case 'name':
      return String(value ?? '').slice(0, 24);
    default:
      return value;
  }
}

function storageRead() {
  try {
    if (typeof localStorage === 'undefined') return null;
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null; // corrupt JSON / private-mode / Node — fall back to defaults
  }
}

function storageWrite(values) {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(STORAGE_KEY, JSON.stringify(values));
  } catch {
    /* quota / private mode: settings simply don't persist */
  }
}

function createStore() {
  const values = { ...SETTINGS_DEFAULTS };
  const persisted = storageRead();
  if (persisted && typeof persisted === 'object') {
    for (const key of Object.keys(SETTINGS_DEFAULTS)) {
      if (key in persisted) values[key] = sanitize(key, persisted[key]);
    }
  }
  const subscribers = new Set();

  return {
    get(key) {
      return values[key];
    },
    getAll() {
      return { ...values };
    },
    /** Set one key; sanitized, persisted, subscribers notified (key, value, all). */
    set(key, value) {
      if (!(key in SETTINGS_DEFAULTS)) return;
      const v = sanitize(key, value);
      if (values[key] === v) return;
      values[key] = v;
      storageWrite(values);
      for (const fn of subscribers) fn(key, v, values);
    },
    /** subscribe(fn) → unsubscribe. fn(key, value, allValues) on every change. */
    subscribe(fn) {
      subscribers.add(fn);
      return () => subscribers.delete(fn);
    },
    reset() {
      for (const key of Object.keys(SETTINGS_DEFAULTS)) this.set(key, SETTINGS_DEFAULTS[key]);
    }
  };
}

export const settings = createStore();

function hexCss(n) {
  return '#' + (n >>> 0).toString(16).padStart(6, '0');
}

/**
 * Push the active team palette into CSS custom properties + a root class.
 * Team color hex values live ONLY in shared/constants.js (TEAM_COLORS); the
 * stylesheet consumes `--rw-team-blue` / `--rw-team-orange` and never hardcodes
 * them, so colorblind mode is exactly this one var swap. Called by both the
 * lobby and the pause menu at creation and on every `colorblind` change.
 */
export function applyTheme(doc) {
  const d = doc ?? (typeof document === 'undefined' ? null : document);
  if (!d) return;
  const colorblind = settings.get('colorblind');
  const palette = colorblind ? TEAM_COLORS.colorblind : TEAM_COLORS.default;
  const rootEl = d.documentElement;
  rootEl.style.setProperty('--rw-team-blue', hexCss(palette.blue));
  rootEl.style.setProperty('--rw-team-orange', hexCss(palette.orange));
  rootEl.classList.toggle('rw-colorblind', colorblind); // hook for material swaps elsewhere
}

// ---------------------------------------------------------------------------
// Pause menu
// ---------------------------------------------------------------------------

const QUALITY_LABELS = { auto: 'Auto (recommended)', low: 'Low', med: 'Medium', high: 'High' };

const ACTION_LABELS = {
  throttle: 'Throttle / pitch down',
  forward: 'Throttle / pitch down',
  reverse: 'Reverse / pitch up',
  back: 'Reverse / pitch up',
  steerLeft: 'Steer left / yaw left',
  left: 'Steer left / yaw left',
  steerRight: 'Steer right / yaw right',
  right: 'Steer right / yaw right',
  jump: 'Jump / dodge',
  boost: 'Boost',
  slide: 'Powerslide',
  slideAlt: 'Powerslide (alt)',
  airRollLeft: 'Air roll left',
  airRollRight: 'Air roll right',
  ballcam: 'Ball cam',
  scoreboard: 'Scoreboard',
  menu: 'Menu'
};

const KEY_NAMES = {
  Space: 'Space', Escape: 'Esc', Tab: 'Tab', Enter: 'Enter', Backspace: 'Bksp',
  ShiftLeft: 'L Shift', ShiftRight: 'R Shift',
  ControlLeft: 'L Ctrl', ControlRight: 'R Ctrl',
  AltLeft: 'L Alt', AltRight: 'R Alt', CapsLock: 'Caps',
  ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→',
  Backquote: '`', Minus: '-', Equal: '=', BracketLeft: '[', BracketRight: ']',
  Semicolon: ';', Quote: "'", Comma: ',', Period: '.', Slash: '/', Backslash: '\\'
};

function formatKey(code) {
  if (code == null || code === '') return '—';
  const c = String(code);
  if (c.startsWith('Key') && c.length === 4) return c.slice(3);
  if (c.startsWith('Digit') && c.length === 6) return c.slice(5);
  return KEY_NAMES[c] ?? c;
}

function actionLabel(action) {
  if (ACTION_LABELS[action]) return ACTION_LABELS[action];
  // prettify unknown camelCase action ids from the InputManager
  const words = String(action).replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function readBindings(inputManager) {
  if (!inputManager) return null;
  if (typeof inputManager.getBindings === 'function') return inputManager.getBindings();
  if (inputManager.bindings && typeof inputManager.bindings === 'object') return inputManager.bindings;
  return null;
}

/**
 * createPauseMenu({ root, inputManager, onResume, onLeave })
 *   → { el, open(), close(), toggle(), get isOpen, destroy() }
 *
 * root: the #ui overlay element. inputManager: client/src/input.js InputManager
 * (rebind rows call inputManager.listenForRebind(action, done) — done receives
 * the new key code, or null on cancel; a returned Promise is honored too).
 * Esc handling lives in main.js (InputManager `menuPressed`) — it calls toggle().
 */
export function createPauseMenu({ root, inputManager, onResume, onLeave } = {}) {
  if (!root) throw new Error('createPauseMenu: root element required');
  const doc = root.ownerDocument;

  const el = (tag, cls, text) => {
    const node = doc.createElement(tag);
    if (cls) node.className = cls;
    if (text != null) node.textContent = text;
    return node;
  };

  const overlay = el('div', 'rw-pause rw-hidden');
  const panel = el('div', 'rw-panel rw-pause-panel');
  panel.tabIndex = -1;
  overlay.appendChild(panel);

  const head = el('header', 'rw-pause-head');
  const title = el('h2', 'rw-title', 'Paused');
  head.appendChild(title);
  head.appendChild(el('div', 'rw-crest'));
  panel.appendChild(head);

  // V9.9 (John): actions live at the TOP — leaving a match never means scrolling.
  const actionRow = el('div', 'rw-pause-actions');
  panel.appendChild(actionRow);

  // V9.9 (John): settings organized into tabs.
  const tabBar = el('div', 'rw-ptabs');
  panel.appendChild(tabBar);
  const panes = {};
  const tabBtns = {};
  for (const [key, label] of [
    ['graphics', 'GRAPHICS'], ['interface', 'INTERFACE'],
    ['sound', 'SOUND'], ['controls', 'CONTROLS']
  ]) {
    const b = el('button', 'rw-ptab', label);
    b.type = 'button';
    b.addEventListener('click', () => selectTab(key));
    tabBar.appendChild(b);
    tabBtns[key] = b;
    panes[key] = el('div', 'rw-ppane rw-hidden');
    panel.appendChild(panes[key]);
  }
  function selectTab(key) {
    for (const k of Object.keys(panes)) {
      panes[k].classList.toggle('rw-hidden', k !== key);
      tabBtns[k].classList.toggle('rw-on', k === key);
    }
  }
  selectTab('graphics');

  const row = (labelText, control, hint) => {
    const r = el('div', 'rw-row');
    const lab = el('label', 'rw-row-label', labelText);
    if (hint) lab.appendChild(el('span', 'rw-hint', hint));
    r.appendChild(lab);
    r.appendChild(control);
    return r;
  };

  // --- settings controls (V9.9: rows land in their tab panes) --------------

  const qualitySelect = el('select', 'rw-select');
  for (const q of QUALITY_OPTIONS) {
    const opt = el('option', null, QUALITY_LABELS[q]);
    opt.value = q;
    qualitySelect.appendChild(opt);
  }
  qualitySelect.addEventListener('change', () => settings.set('quality', qualitySelect.value));
  panes.graphics.appendChild(row('Quality preset', qualitySelect, 'auto adapts to your frame rate'));

  const fovWrap = el('div', 'rw-sliderwrap');
  const fovSlider = el('input', 'rw-range');
  fovSlider.type = 'range';
  fovSlider.min = String(FOV_MIN);
  fovSlider.max = String(FOV_MAX);
  fovSlider.step = '1';
  const fovOut = el('output', 'rw-readout');
  fovSlider.addEventListener('input', () => settings.set('fov', fovSlider.value));
  fovWrap.append(fovSlider, fovOut);
  panes.graphics.appendChild(row('Field of view', fovWrap));

  const makeToggle = (key) => {
    const t = el('input', 'rw-toggle');
    t.type = 'checkbox';
    t.addEventListener('change', () => settings.set(key, t.checked));
    return t;
  };
  const shakeToggle = makeToggle('cameraShake');
  panes.graphics.appendChild(row('Camera shake', shakeToggle));
  const colorblindToggle = makeToggle('colorblind');
  panes.interface.appendChild(row('Colorblind palette', colorblindToggle, 'cyan / magenta teams'));
  const pingToggle = makeToggle('pingGraph');
  panes.interface.appendChild(row('Ping graph', pingToggle));
  const fpsToggle = makeToggle('fpsReadout');
  panes.interface.appendChild(row('FPS readout', fpsToggle, 'frame rate + active quality tier'));
  const replayToggle = makeToggle('replay.enabled');
  panes.interface.appendChild(row('Goal replays', replayToggle, 'cinematic replay after every goal'));

  const waveWrap = el('div', 'rw-sliderwrap');
  const waveSlider = el('input', 'rw-range');
  waveSlider.type = 'range';
  waveSlider.min = '0';
  waveSlider.max = String(WAVE_DETAIL_MAX);
  waveSlider.step = '0.1';
  const waveOut = el('output', 'rw-readout');
  waveSlider.addEventListener('input', () => settings.set('waveDetail', waveSlider.value));
  waveWrap.append(waveSlider, waveOut);
  panes.graphics.appendChild(row('Wave visual detail', waveWrap, 'visual only — never physics'));

  // V9.3: controller deadzone — stick-drift insurance, RL has the same dial
  const dzWrap = el('div', 'rw-sliderwrap');
  const dzSlider = el('input', 'rw-range');
  dzSlider.type = 'range';
  dzSlider.min = '0.02';
  dzSlider.max = '0.4';
  dzSlider.step = '0.01';
  const dzOut = el('output', 'rw-readout');
  dzSlider.addEventListener('input', () => settings.set('padDeadzone', dzSlider.value));
  dzWrap.append(dzSlider, dzOut);
  panes.controls.appendChild(row('Controller deadzone', dzWrap, 'raise it if your boat drifts on its own'));


  // --- audio ---------------------------------------------------------------
  const audioSection = el('section', 'rw-section');
  const audioSliders = {}; // key -> { slider, out }
  const makeVolume = (key, labelText, hint) => {
    const wrap = el('div', 'rw-sliderwrap');
    const slider = el('input', 'rw-range');
    slider.type = 'range';
    slider.min = '0';
    slider.max = '1';
    slider.step = '0.05';
    const out = el('output', 'rw-readout');
    slider.addEventListener('input', () => settings.set(key, slider.value));
    wrap.append(slider, out);
    audioSection.appendChild(row(labelText, wrap, hint));
    audioSliders[key] = { slider, out };
  };
  makeVolume('audio.master', 'Master volume');
  makeVolume('audio.sfx', 'Effects', 'engine · splashes · ball · boost');
  makeVolume('audio.crowd', 'Crowd');
  panes.sound.appendChild(audioSection);

  // --- key rebinding ------------------------------------------------------
  const bindsSection = el('section', 'rw-section');
  const bindsHead = el('div', 'rw-section-head');
  bindsHead.appendChild(el('h3', 'rw-section-title', 'Controls'));
  if (inputManager && typeof inputManager.resetBindings === 'function') {
    const resetBtn = el('button', 'rw-btn rw-btn-ghost rw-btn-small', 'Reset');
    resetBtn.type = 'button';
    resetBtn.addEventListener('click', () => {
      inputManager.resetBindings();
      renderBindings();
    });
    bindsHead.appendChild(resetBtn);
  }
  bindsSection.appendChild(bindsHead);
  // V9.3: live controller status — id when one is connected, a nudge when not
  const padStatus = el('p', 'rw-hint rw-padstatus', '');
  bindsSection.appendChild(padStatus);
  function renderPadStatus() {
    const info = typeof inputManager?.getPadInfo === 'function' ? inputManager.getPadInfo() : null;
    if (info) {
      // Chrome ids look like 'Xbox Wireless Controller (STANDARD GAMEPAD Vendor: …)' —
      // the parenthetical is noise; keep the human half.
      const name = String(info.id).split('(')[0].trim().slice(0, 48) || 'gamepad';
      const extra = info.mapping === 'standard' ? '' : ' — non-standard layout, rebind buttons below';
      padStatus.textContent = `controller: ${name}${extra}`;
    } else {
      padStatus.textContent = 'no controller detected — connect one and press any button';
    }
  }
  const winTarget = doc.defaultView;
  const onPadHotplug = () => renderPadStatus();
  winTarget?.addEventListener('gamepadconnected', onPadHotplug);
  winTarget?.addEventListener('gamepaddisconnected', onPadHotplug);
  const bindsList = el('div', 'rw-bindlist');
  bindsSection.appendChild(bindsList);
  panes.controls.appendChild(bindsSection);

  let listeningAction = null;
  let cancelActive = null; // disarms the InputManager capture + restores the row

  const formatKeyList = (codes) =>
    Array.isArray(codes) ? codes.map(formatKey).join(' · ') : formatKey(codes);

  function renderBindings() {
    if (cancelActive) cancelActive();
    bindsList.textContent = '';
    listeningAction = null;
    renderPadStatus();
    const bindings = readBindings(inputManager);
    if (!bindings) {
      bindsList.appendChild(el('p', 'rw-hint', 'Controls unavailable — input manager not connected.'));
      return;
    }
    const padBinds = typeof inputManager?.getPadBindings === 'function'
      ? inputManager.getPadBindings() : null;
    if (padBinds) {
      bindsList.classList.add('rw-haspad');
      const head = el('div', 'rw-bindrow rw-bindcols');
      head.append(
        el('span', 'rw-bindlabel', ''),
        el('span', 'rw-bindcol', 'KEYBOARD'),
        el('span', 'rw-bindcol', 'CONTROLLER')
      );
      bindsList.appendChild(head);
    }
    for (const action of Object.keys(bindings)) {
      const r = el('div', 'rw-bindrow');
      r.appendChild(el('span', 'rw-bindlabel', actionLabel(action)));
      const keyBtn = el('button', 'rw-key', formatKeyList(bindings[action]));
      keyBtn.type = 'button';
      keyBtn.addEventListener('click', () => beginRebind(action, keyBtn));
      r.appendChild(keyBtn);
      if (padBinds) {
        if (action in padBinds) {
          const padBtn = el('button', 'rw-key rw-padkey', padButtonName(padBinds[action]));
          padBtn.type = 'button';
          padBtn.addEventListener('click', () => beginPadRebind(action, padBtn));
          r.appendChild(padBtn);
        } else {
          // steer left/right ride the left stick — fixed, not a button
          const fixed = el('button', 'rw-key rw-padkey rw-padfixed', 'STICK');
          fixed.type = 'button';
          fixed.disabled = true;
          fixed.title = 'left stick — not rebindable';
          r.appendChild(fixed);
        }
      }
      bindsList.appendChild(r);
    }
  }

  // Pad twin of beginRebind: arm InputManager's capture; the next fresh button
  // press on the controller lands as the new binding. Second click cancels.
  function beginPadRebind(action, padBtn) {
    if (listeningAction === 'pad:' + action) {
      if (cancelActive) cancelActive();
      return;
    }
    if (listeningAction !== null || typeof inputManager?.listenForPadRebind !== 'function') return;
    if (!inputManager.getPadInfo?.()) {
      renderPadStatus(); // 'no controller detected…' — don't arm a capture nothing can finish
      return;
    }
    listeningAction = 'pad:' + action;
    padBtn.classList.add('rw-listening');
    padBtn.textContent = 'press…'; // fits the 130px cell

    let settled = false;
    const finish = (idx) => {
      if (settled) return;
      settled = true;
      listeningAction = null;
      cancelActive = null;
      padBtn.classList.remove('rw-listening');
      const binds = inputManager.getPadBindings();
      padBtn.textContent = padButtonName(idx ?? binds[action]);
    };
    const stop = inputManager.listenForPadRebind(action, finish);
    cancelActive = () => {
      stop();
      finish(null);
    };
  }

  function beginRebind(action, keyBtn) {
    if (listeningAction === action) {
      // second click cancels
      if (cancelActive) cancelActive();
      return;
    }
    if (listeningAction !== null || typeof inputManager?.listenForRebind !== 'function') return;
    listeningAction = action;
    keyBtn.classList.add('rw-listening');
    keyBtn.textContent = 'press a key…';

    let settled = false;
    let stopCapture = null; // canceller returned by listenForRebind
    const finish = (code) => {
      if (settled) return;
      settled = true;
      listeningAction = null;
      cancelActive = null;
      keyBtn.classList.remove('rw-listening');
      const bindings = readBindings(inputManager);
      keyBtn.textContent = code != null ? formatKey(code) : formatKeyList(bindings?.[action]);
    };
    // An abandoned capture must never outlive the menu: close()/renderBindings()
    // call this so the next gameplay keypress can't be swallowed and silently
    // persisted as a new binding.
    cancelActive = () => {
      if (typeof stopCapture === 'function') stopCapture();
      else if (typeof inputManager.cancelRebind === 'function') inputManager.cancelRebind();
      finish(null);
    };
    try {
      const res = inputManager.listenForRebind(action, finish);
      if (typeof res === 'function') stopCapture = res;
      else if (res && typeof res.then === 'function') res.then(finish, () => finish(null));
    } catch {
      finish(null);
    }
  }

  // --- actions (top row — V9.9) ---------------------------------------------
  const resumeBtn = el('button', 'rw-btn rw-btn-primary', 'Resume');
  resumeBtn.type = 'button';
  resumeBtn.addEventListener('click', () => {
    close();
    onResume?.();
  });
  const leaveBtn = el('button', 'rw-btn rw-btn-danger', 'Leave match');
  leaveBtn.type = 'button';
  leaveBtn.addEventListener('click', () => {
    close();
    onLeave?.();
  });
  actionRow.append(resumeBtn, leaveBtn);

  // V9.2 (John): "leave match" on the MAIN MENU is dumb — this is an options
  // screen there, not a pause. main.js flips this on every mode change.
  let inMatch = true;
  function setInMatch(v) {
    inMatch = !!v;
    leaveBtn.classList.toggle('rw-hidden', !inMatch);
    title.textContent = inMatch ? 'Paused' : 'Options';
    resumeBtn.textContent = inMatch ? 'Resume' : 'Done';
  }

  // --- store <-> control sync ----------------------------------------------
  function syncControls() {
    if (doc.activeElement !== qualitySelect) qualitySelect.value = settings.get('quality');
    const fov = settings.get('fov');
    if (doc.activeElement !== fovSlider) fovSlider.value = String(fov);
    fovOut.textContent = `${fov}°`;
    shakeToggle.checked = settings.get('cameraShake');
    colorblindToggle.checked = settings.get('colorblind');
    pingToggle.checked = settings.get('pingGraph');
    fpsToggle.checked = settings.get('fpsReadout');
    replayToggle.checked = settings.get('replay.enabled');
    const wd = settings.get('waveDetail');
    if (doc.activeElement !== waveSlider) waveSlider.value = String(wd);
    waveOut.textContent = `${Number(wd).toFixed(1)}×`;
    const dz = settings.get('padDeadzone');
    if (doc.activeElement !== dzSlider) dzSlider.value = String(dz);
    dzOut.textContent = Number(dz).toFixed(2);
    for (const key of Object.keys(audioSliders)) {
      const { slider, out } = audioSliders[key];
      const v = Number(settings.get(key));
      if (doc.activeElement !== slider) slider.value = String(v);
      out.textContent = `${Math.round(v * 100)}%`;
    }
  }

  const unsubscribe = settings.subscribe((key) => {
    syncControls();
    if (key === 'colorblind') applyTheme(doc);
  });

  applyTheme(doc);
  syncControls();
  renderBindings();
  root.appendChild(overlay);

  let openState = false;

  function open() {
    if (openState) return;
    openState = true;
    syncControls();
    renderBindings(); // bindings may have changed since last open
    overlay.classList.remove('rw-hidden');
    panel.focus({ preventScroll: true });
  }

  function close() {
    if (!openState) return;
    openState = false;
    if (cancelActive) cancelActive(); // never leave a key capture armed in gameplay
    overlay.classList.add('rw-hidden');
  }

  return {
    el: overlay,
    open,
    close,
    setInMatch,
    toggle() {
      if (openState) close();
      else open();
    },
    get isOpen() {
      return openState;
    },
    destroy() {
      if (cancelActive) cancelActive();
      unsubscribe();
      winTarget?.removeEventListener('gamepadconnected', onPadHotplug);
      winTarget?.removeEventListener('gamepaddisconnected', onPadHotplug);
      overlay.remove();
    }
  };
}
