// Rocket Wake — PRIVATE-ROOM lobby overlay (DESIGN.md §9 lobby.js; V5 §3 role).
//
// V5: no longer the landing page — menu.js owns first contact. This overlay is
// the room screen for PRIVATE matches (create/join by code) and freeplay config;
// it shows the 4-letter room code so friends can join over the tailnet.
//
// Hand-rolled DOM, no framework, no top-level DOM access (import-safe in Node).
// Renders from lobby state pushes ({ players, settings, phase } per protocol §7)
// and emits user intent through callbacks:
//   onJoinPrefs({ name, boat, team })  team: 'blue' | 'orange' | null (null = auto)
//   onConfig(partial)                  host only; protocol `config` keys
//   onStart()                          host only
//   onLeave()                          optional (V5): "Menu" button → leaveRoom;
//                                      the button only renders when provided
//
// NOTE the two wave knobs: the host panel's `waveIntensity` (0..2) is the MATCH
// PHYSICS setting sent to the server; the visual `waveDetail` lives in settings.js.

import { BOATS, MATCH, AI, BALL_MODES, DEFAULT_BALL_MODE } from '../../../shared/constants.js';
import { settings, applyTheme } from './settings.js';
import { getBoatThumbnail } from '../rendering/boats.js';

const BOAT_TYPES = Object.keys(BOATS);
const STAT_KEYS = ['speed', 'turn', 'mass', 'size'];
const STAT_LABELS = { speed: 'SPD', turn: 'TRN', mass: 'MASS', size: 'SIZE' };
const BOT_SKILLS = Object.keys(AI); // easy | medium | hard, single source: AI constants
const BALL_MODE_KEYS = Object.keys(BALL_MODES); // single source: BALL_MODES constants
const MATCH_LENGTHS = [...new Set([60, 120, MATCH.lengthSeconds, 600])].sort((a, b) => a - b);
const NAME_MAX = 24;
// "MATCH STARTING" flourish length — must comfortably beat the 3 s server countdown.
const START_TRANSITION_MS = 1500;

// Normalized 0..1 stat bars per boat, derived once from BOATS (never hardcoded).
// Each stat maps min→max across the roster onto 0.16..1 so the weakest bar is
// still visible. size = hitbox volume.
const BOAT_STATS = (() => {
  const raw = {};
  for (const type of BOAT_TYPES) {
    const b = BOATS[type];
    raw[type] = {
      speed: b.maxSpeed,
      turn: b.turnRate,
      mass: b.mass,
      size: b.hitbox[0] * b.hitbox[1] * b.hitbox[2]
    };
  }
  const out = {};
  for (const type of BOAT_TYPES) out[type] = {};
  for (const key of STAT_KEYS) {
    let min = Infinity;
    let max = -Infinity;
    for (const type of BOAT_TYPES) {
      min = Math.min(min, raw[type][key]);
      max = Math.max(max, raw[type][key]);
    }
    const span = max - min || 1;
    for (const type of BOAT_TYPES) {
      out[type][key] = 0.16 + 0.84 * ((raw[type][key] - min) / span);
    }
  }
  return out;
})();

function teamName(t) {
  return t === 1 || t === 'orange' ? 'orange' : 'blue';
}

function fmtLength(secs) {
  const m = secs / 60;
  return Number.isInteger(m) ? `${m} min` : `${Math.floor(m)}:${String(secs % 60).padStart(2, '0')}`;
}

function capitalize(s) {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

// Full label for the select ('Soccer — Trionda'); the short half ('Soccer')
// for the non-host one-line summary.
function ballModeShort(mode) {
  const label = BALL_MODES[mode] ? BALL_MODES[mode].label : capitalize(String(mode));
  return label.split(' — ')[0];
}

/**
 * createLobby({ root, onConfig, onStart, onJoinPrefs, onLeave })
 *   → { el, setSelf(id), update(lobbyState), setRoomCode(code),
 *       show(), hide(), destroy() }
 *
 * setSelf: call with our player id from the `welcome` message. update: call with
 * every `lobby` push. setRoomCode: 4-letter private code (null/'' hides the
 * chip; click copies it when the clipboard API exists). The overlay auto-hides
 * when phase leaves 'lobby' and re-shows if it returns (rematch).
 */
export function createLobby({ root, onConfig, onStart, onJoinPrefs, onLeave } = {}) {
  if (!root) throw new Error('createLobby: root element required');
  const doc = root.ownerDocument;

  const el = (tag, cls, text) => {
    const node = doc.createElement(tag);
    if (cls) node.className = cls;
    if (text != null) node.textContent = text;
    return node;
  };

  const state = { players: [], settings: {}, phase: 'lobby' };
  let selfId = null;
  const sel = { boat: BOAT_TYPES[0], team: null };

  const cfg = (key, fallback) => state.settings[key] ?? fallback;
  const emitPrefs = () => onJoinPrefs?.({ name: settings.get('name'), boat: sel.boat, team: sel.team });
  const emitConfig = (partial) => {
    Object.assign(state.settings, partial); // optimistic; server echo confirms
    onConfig?.(partial);
    renderHost();
    renderSummary();
  };

  // ---- skeleton -----------------------------------------------------------
  const overlay = el('div', 'rw-lobby rw-hidden'); // V9: born hidden — slow loads flashed the V1 lobby before the menu took over

  // slanted team-color split panels behind everything (RL splash energy);
  // pure CSS transforms, colors ride --rw-team-* so colorblind swap Just Works
  const bg = el('div', 'rw-lobby-bg');
  bg.append(el('div', 'rw-split rw-split-blue'), el('div', 'rw-split rw-split-orange'));
  overlay.appendChild(bg);

  const inner = el('div', 'rw-lobby-inner');
  overlay.appendChild(inner);

  const head = el('header', 'rw-lobby-head');
  const h1 = el('h1', 'rw-wordmark');
  h1.append(el('span', 'rw-wordmark-a', 'Rocket'), el('span', 'rw-wordmark-b', ' Wake'));
  head.appendChild(h1);
  head.appendChild(el('p', 'rw-tagline', 'multiplayer boat soccer'));

  // V5 room code chip — private-room invite code, click to copy.
  const codeChip = el('button', 'rw-roomcode rw-hidden');
  codeChip.type = 'button';
  codeChip.title = 'click to copy';
  codeChip.appendChild(el('span', 'rw-roomcode-label', 'room code'));
  const codeText = el('span', 'rw-roomcode-code', '');
  codeChip.appendChild(codeText);
  codeChip.addEventListener('click', () => {
    const nav = doc.defaultView?.navigator;
    if (codeText.textContent && nav?.clipboard?.writeText) {
      nav.clipboard.writeText(codeText.textContent).then(
        () => {
          codeChip.classList.add('rw-copied');
          setTimeout(() => codeChip.classList.remove('rw-copied'), 900);
        },
        () => {} // clipboard denied — the code is right there to read anyway
      );
    }
  });
  head.appendChild(codeChip);
  head.appendChild(el('div', 'rw-wavedivider'));
  inner.appendChild(head);

  // V5 back-to-menu button (leaveRoom) — only exists when the conductor wires it.
  if (onLeave) {
    const backBtn = el('button', 'rw-btn rw-btn-ghost rw-lobby-back', '‹ Menu');
    backBtn.type = 'button';
    backBtn.addEventListener('click', () => onLeave());
    inner.insertBefore(backBtn, head);
  }

  // MATCH STARTING transition flourish — hidden until the phase leaves 'lobby'
  const startFlash = el('div', 'rw-startflash rw-hidden');
  startFlash.append(el('div', 'rw-slash rw-slash-blue'), el('div', 'rw-slash rw-slash-orange'));
  const startFlashCenter = el('div', 'rw-startflash-center');
  startFlashCenter.append(
    el('div', 'rw-startflash-text', 'Match starting'),
    el('div', 'rw-startflash-sub', 'good luck, captains')
  );
  startFlash.appendChild(startFlashCenter);
  overlay.appendChild(startFlash);

  const grid = el('div', 'rw-lobby-grid');
  inner.appendChild(grid);
  const colMain = el('div', 'rw-col rw-col-main');
  const colSide = el('div', 'rw-col rw-col-side');
  grid.append(colMain, colSide);

  // ---- captain name -------------------------------------------------------
  const namePanel = el('section', 'rw-panel');
  namePanel.appendChild(el('h3', 'rw-section-title', 'Captain'));
  const nameInput = el('input', 'rw-input');
  nameInput.type = 'text';
  nameInput.maxLength = NAME_MAX;
  nameInput.placeholder = 'your name';
  nameInput.autocomplete = 'off';
  nameInput.spellcheck = false;
  nameInput.value = settings.get('name');
  nameInput.addEventListener('input', () => settings.set('name', nameInput.value));
  nameInput.addEventListener('change', emitPrefs);
  namePanel.appendChild(nameInput);
  colMain.appendChild(namePanel);

  // ---- boat picker ----------------------------------------------------------
  const boatPanel = el('section', 'rw-panel');
  boatPanel.appendChild(el('h3', 'rw-section-title', 'Boat'));
  const boatGrid = el('div', 'rw-boatgrid');
  boatPanel.appendChild(boatGrid);
  colMain.appendChild(boatPanel);

  let destroyed = false;
  const boatCards = {};
  for (const type of BOAT_TYPES) {
    const card = el('button', 'rw-boatcard');
    card.type = 'button';
    card.dataset.type = type;

    // real model thumbnail (async fill below); while it loads the card is the
    // classic stat-bar look with a shimmering water placeholder in the slot
    const thumb = el('span', 'rw-boatthumb');
    const img = doc.createElement('img');
    img.className = 'rw-boatthumb-img';
    img.alt = '';
    img.draggable = false;
    thumb.appendChild(img);
    card.appendChild(thumb);

    card.appendChild(el('span', 'rw-boatname', BOATS[type].label));
    const stats = el('span', 'rw-stats');
    for (const key of STAT_KEYS) {
      const srow = el('span', 'rw-statrow');
      srow.appendChild(el('span', 'rw-statlabel', STAT_LABELS[key]));
      const bar = el('span', 'rw-bar');
      const fill = el('i');
      fill.style.width = `${Math.round(BOAT_STATS[type][key] * 100)}%`;
      bar.appendChild(fill);
      srow.appendChild(bar);
      stats.appendChild(srow);
    }
    card.appendChild(stats);
    card.addEventListener('click', () => {
      sel.boat = type;
      renderBoats();
      emitPrefs();
    });
    boatGrid.appendChild(card);
    boatCards[type] = card;

    getBoatThumbnail(type).then(
      (url) => {
        if (destroyed || !url) return;
        img.addEventListener('load', () => card.classList.add('rw-thumb-ready'), { once: true });
        img.src = url;
      },
      () => {
        // thumbnail renderer unavailable — collapse the slot back to the pure
        // stat-bar card (the pre-V2 look); nothing else changes
        if (!destroyed) card.classList.add('rw-nothumb');
      }
    );
  }

  // ---- team picker -----------------------------------------------------------
  const teamPanel = el('section', 'rw-panel');
  teamPanel.appendChild(el('h3', 'rw-section-title', 'Team'));
  const teamRow = el('div', 'rw-teamrow');
  teamPanel.appendChild(teamRow);
  colMain.appendChild(teamPanel);

  const teamBtns = {};
  const teamCounts = {};
  for (const team of ['blue', 'orange']) {
    const btn = el('button', 'rw-teambtn');
    btn.type = 'button';
    btn.dataset.team = team;
    btn.appendChild(el('span', 'rw-teamname', team.toUpperCase()));
    const count = el('span', 'rw-teamcount', '0');
    btn.appendChild(count);
    btn.addEventListener('click', () => {
      sel.team = team;
      renderTeams();
      emitPrefs();
    });
    teamRow.appendChild(btn);
    teamBtns[team] = btn;
    teamCounts[team] = count;
  }

  // ---- player list ------------------------------------------------------------
  const playersPanel = el('section', 'rw-panel');
  const playersHead = el('div', 'rw-section-head');
  playersHead.appendChild(el('h3', 'rw-section-title', 'Players'));
  const playersTally = el('span', 'rw-hint', '0');
  playersHead.appendChild(playersTally);
  playersPanel.appendChild(playersHead);
  const playerList = el('ul', 'rw-playerlist');
  playersPanel.appendChild(playerList);
  colSide.appendChild(playersPanel);

  // ---- host panel ---------------------------------------------------------------
  const hostPanel = el('section', 'rw-panel rw-hostpanel rw-hidden');
  hostPanel.appendChild(el('h3', 'rw-section-title', 'Match settings'));
  colSide.appendChild(hostPanel);

  const steppers = {};
  function makeStepper(labelText, key, min, max, fallback) {
    const r = el('div', 'rw-row');
    r.appendChild(el('label', 'rw-row-label', labelText));
    const ctl = el('div', 'rw-stepper');
    const minus = el('button', 'rw-stepbtn', '−');
    minus.type = 'button';
    const value = el('span', 'rw-stepval', String(fallback));
    const plus = el('button', 'rw-stepbtn', '+');
    plus.type = 'button';
    const bump = (dir) => {
      const cur = Number(cfg(key, fallback));
      const next = Math.min(max, Math.max(min, (Number.isFinite(cur) ? cur : fallback) + dir));
      if (next !== cur) emitConfig({ [key]: next });
    };
    minus.addEventListener('click', () => bump(-1));
    plus.addEventListener('click', () => bump(1));
    ctl.append(minus, value, plus);
    r.appendChild(ctl);
    hostPanel.appendChild(r);
    steppers[key] = { value, min, max, fallback };
  }

  makeStepper('Team size', 'teamSize', 1, MATCH.maxPerTeam, 2);
  makeStepper('Bots · blue', 'botsBlue', 0, MATCH.maxPerTeam, 0);
  makeStepper('Bots · orange', 'botsOrange', 0, MATCH.maxPerTeam, 0);

  const skillSelect = el('select', 'rw-select');
  for (const skill of BOT_SKILLS) {
    const opt = el('option', null, capitalize(skill));
    opt.value = skill;
    skillSelect.appendChild(opt);
  }
  skillSelect.addEventListener('change', () => emitConfig({ botSkill: skillSelect.value }));
  const skillRow = el('div', 'rw-row');
  skillRow.appendChild(el('label', 'rw-row-label', 'Bot skill'));
  skillRow.appendChild(skillSelect);
  hostPanel.appendChild(skillRow);

  const lengthSelect = el('select', 'rw-select');
  for (const secs of MATCH_LENGTHS) {
    const opt = el('option', null, fmtLength(secs));
    opt.value = String(secs);
    lengthSelect.appendChild(opt);
  }
  lengthSelect.addEventListener('change', () => emitConfig({ matchLength: Number(lengthSelect.value) }));
  const lengthRow = el('div', 'rw-row');
  lengthRow.appendChild(el('label', 'rw-row-label', 'Match length'));
  lengthRow.appendChild(lengthSelect);
  hostPanel.appendChild(lengthRow);

  // Ball mode (V4) — same emit pattern as matchLength; options come straight
  // from BALL_MODES labels, never hardcoded.
  const ballSelect = el('select', 'rw-select');
  for (const mode of BALL_MODE_KEYS) {
    const opt = el('option', null, BALL_MODES[mode].label);
    opt.value = mode;
    ballSelect.appendChild(opt);
  }
  ballSelect.value = DEFAULT_BALL_MODE;
  ballSelect.addEventListener('change', () => emitConfig({ ballMode: ballSelect.value }));
  const ballRow = el('div', 'rw-row');
  ballRow.appendChild(el('label', 'rw-row-label', 'Ball'));
  ballRow.appendChild(ballSelect);
  hostPanel.appendChild(ballRow);

  const waveWrap = el('div', 'rw-sliderwrap');
  const waveSlider = el('input', 'rw-range');
  waveSlider.type = 'range';
  waveSlider.min = '0';
  waveSlider.max = '2';
  waveSlider.step = '0.1';
  waveSlider.value = '1';
  const waveOut = el('output', 'rw-readout', '1.0');
  waveSlider.addEventListener('input', () => {
    waveOut.textContent = Number(waveSlider.value).toFixed(1);
  });
  waveSlider.addEventListener('change', () => emitConfig({ waveIntensity: Number(waveSlider.value) }));
  waveWrap.append(waveSlider, waveOut);
  const waveRowEl = el('div', 'rw-row');
  const waveLabel = el('label', 'rw-row-label', 'Wave intensity');
  waveLabel.appendChild(el('span', 'rw-hint', 'match physics — affects everyone'));
  waveRowEl.appendChild(waveLabel);
  waveRowEl.appendChild(waveWrap);
  hostPanel.appendChild(waveRowEl);

  // non-host read-only summary of the host's settings
  const summary = el('p', 'rw-summary');
  colSide.appendChild(summary);

  // ---- start area -------------------------------------------------------------
  const startArea = el('div', 'rw-startarea');
  const startBtn = el('button', 'rw-btn rw-btn-start rw-hidden', 'Start match');
  startBtn.type = 'button';
  startBtn.addEventListener('click', () => onStart?.());
  const waitText = el('p', 'rw-wait', 'Waiting for the host to start…');
  startArea.append(startBtn, waitText);
  colSide.appendChild(startArea);

  // ---- rendering -----------------------------------------------------------------
  function selfEntry() {
    return selfId == null ? undefined : state.players.find((p) => p.id === selfId);
  }

  function isHost() {
    return !!selfEntry()?.host;
  }

  function renderBoats() {
    for (const type of BOAT_TYPES) {
      boatCards[type].classList.toggle('rw-selected', type === sel.boat);
    }
    inner.style.setProperty(
      '--rw-self-team',
      sel.team ? `var(--rw-team-${sel.team})` : 'var(--rw-accent)'
    );
  }

  function renderTeams() {
    let blue = 0;
    let orange = 0;
    for (const p of state.players) {
      if (teamName(p.team) === 'blue') blue++;
      else orange++;
    }
    teamCounts.blue.textContent = String(blue);
    teamCounts.orange.textContent = String(orange);
    for (const team of ['blue', 'orange']) {
      teamBtns[team].classList.toggle('rw-selected', sel.team === team);
    }
    renderBoats(); // --rw-self-team follows the team choice
  }

  function renderPlayers() {
    playerList.textContent = '';
    playersTally.textContent = String(state.players.length);
    const sorted = [...state.players].sort((a, b) => {
      const ta = teamName(a.team) === 'blue' ? 0 : 1;
      const tb = teamName(b.team) === 'blue' ? 0 : 1;
      if (ta !== tb) return ta - tb;
      return (b.host === true) - (a.host === true) || (a.bot === true) - (b.bot === true);
    });
    for (const p of sorted) {
      const li = el('li', 'rw-player');
      if (p.id != null && p.id === selfId) li.classList.add('rw-me');
      const dot = el('span', 'rw-teamdot');
      dot.style.background = `var(--rw-team-${teamName(p.team)})`;
      li.appendChild(dot);
      li.appendChild(el('span', 'rw-playername', p.name || 'Captain'));
      if (p.host) li.appendChild(el('span', 'rw-crown', '♛'));
      if (p.bot) li.appendChild(el('span', 'rw-chip rw-chip-bot', 'BOT'));
      if (p.boat && BOATS[p.boat]) li.appendChild(el('span', 'rw-chip', BOATS[p.boat].label));
      const ready = el('span', 'rw-ready', '✓');
      ready.classList.toggle('rw-ready-yes', !!p.ready || !!p.bot);
      li.appendChild(ready);
      playerList.appendChild(li);
    }
  }

  function renderHost() {
    const host = isHost();
    hostPanel.classList.toggle('rw-hidden', !host);
    startBtn.classList.toggle('rw-hidden', !host);
    waitText.classList.toggle('rw-hidden', host);
    if (!host) return;
    for (const [key, s] of Object.entries(steppers)) {
      s.value.textContent = String(cfg(key, s.fallback));
    }
    if (doc.activeElement !== skillSelect) {
      skillSelect.value = String(cfg('botSkill', 'medium'));
    }
    if (doc.activeElement !== lengthSelect) {
      const len = Number(cfg('matchLength', MATCH.lengthSeconds));
      if (![...lengthSelect.options].some((o) => Number(o.value) === len)) {
        const opt = el('option', null, fmtLength(len));
        opt.value = String(len);
        lengthSelect.appendChild(opt);
      }
      lengthSelect.value = String(len);
    }
    if (doc.activeElement !== ballSelect) {
      const bm = String(cfg('ballMode', DEFAULT_BALL_MODE));
      // unknown modes (mid-rollout server) coerce to the default option
      ballSelect.value = BALL_MODES[bm] ? bm : DEFAULT_BALL_MODE;
    }
    if (doc.activeElement !== waveSlider) {
      const wi = Number(cfg('waveIntensity', 1));
      waveSlider.value = String(wi);
      waveOut.textContent = wi.toFixed(1);
    }
  }

  function renderSummary() {
    if (isHost()) {
      summary.classList.add('rw-hidden');
      return;
    }
    summary.classList.remove('rw-hidden');
    const ts = cfg('teamSize', 2);
    summary.textContent =
      `${ts}v${ts} · ${fmtLength(Number(cfg('matchLength', MATCH.lengthSeconds)))}` +
      ` · ${ballModeShort(cfg('ballMode', DEFAULT_BALL_MODE))}` +
      ` · waves ${Number(cfg('waveIntensity', 1)).toFixed(1)}` +
      ` · ${cfg('botSkill', 'medium')} bots`;
  }

  // ---- phase visibility + MATCH STARTING flourish ---------------------------
  // Leaving 'lobby' after a real lobby stint plays the transition (skewed
  // team slashes + "MATCH STARTING") before hiding; joining mid-match or a
  // manual hide() snaps instantly. Returning to 'lobby' (rematch) cancels.
  let transitionTimer = null;
  let sawLobbyPhase = false; // only flourish after we actually showed a lobby

  function cancelTransition() {
    if (transitionTimer !== null) {
      clearTimeout(transitionTimer);
      transitionTimer = null;
    }
    overlay.classList.remove('rw-leaving');
    startFlash.classList.add('rw-hidden');
  }

  function applyPhaseVisibility() {
    if (state.phase === 'lobby') {
      cancelTransition();
      overlay.classList.remove('rw-hidden');
      return;
    }
    if (overlay.classList.contains('rw-hidden') || transitionTimer !== null) return;
    if (!sawLobbyPhase) {
      // reconnected straight into a live match — no fanfare
      overlay.classList.add('rw-hidden');
      return;
    }
    overlay.classList.add('rw-leaving');
    startFlash.classList.remove('rw-hidden'); // display flip restarts the CSS animations
    transitionTimer = setTimeout(() => {
      transitionTimer = null;
      overlay.classList.remove('rw-leaving');
      startFlash.classList.add('rw-hidden');
      overlay.classList.add('rw-hidden');
    }, START_TRANSITION_MS);
  }

  function renderAll() {
    renderPlayers();
    renderTeams();
    renderHost();
    renderSummary();
    applyPhaseVisibility();
  }

  // ---- public API ---------------------------------------------------------------
  function update(lobbyState) {
    if (!lobbyState) return;
    if (Array.isArray(lobbyState.players)) state.players = lobbyState.players;
    if (lobbyState.settings && typeof lobbyState.settings === 'object') {
      state.settings = { ...lobbyState.settings };
    }
    if (lobbyState.phase) state.phase = lobbyState.phase;
    if (state.phase === 'lobby') sawLobbyPhase = true;
    // server truth wins for our own boat/team once it knows us
    const me = selfEntry();
    if (me) {
      if (me.boat && BOATS[me.boat]) sel.boat = me.boat;
      if (me.team != null) sel.team = teamName(me.team);
    }
    renderAll();
  }

  const unsubscribe = settings.subscribe((key) => {
    if (key === 'colorblind') applyTheme(doc);
    if (key === 'name' && doc.activeElement !== nameInput) nameInput.value = settings.get('name');
  });

  applyTheme(doc);
  renderAll();
  root.appendChild(overlay);

  return {
    el: overlay,
    update,
    setRoomCode(code) {
      const c = code ? String(code).toUpperCase() : '';
      codeText.textContent = c;
      codeChip.classList.toggle('rw-hidden', !c);
    },
    setSelf(id) {
      selfId = id;
      const me = selfEntry();
      if (me?.team != null) sel.team = teamName(me.team);
      renderAll();
    },
    show() {
      cancelTransition();
      overlay.classList.remove('rw-hidden');
    },
    hide() {
      cancelTransition();
      overlay.classList.add('rw-hidden');
    },
    destroy() {
      destroyed = true;
      cancelTransition();
      unsubscribe();
      overlay.remove();
    }
  };
}
