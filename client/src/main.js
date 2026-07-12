// Rocket Wake — client bootstrap & conductor (DESIGN.md §9 main.js).
//
// Owns the renderer, scene, camera, the fixed 60 Hz input/prediction accumulator and
// the per-frame render pass, and glues net ⇄ prediction ⇄ rendering ⇄ UI together.
// Module top level touches no DOM: boot() runs only in a browser (guarded at the
// bottom), so `node -e "import('./client/src/main.js')"` succeeds for smoke tests.

import {
  ACESFilmicToneMapping,
  Color,
  HalfFloatType,
  PCFShadowMap, PCFSoftShadowMap,
  PerspectiveCamera,
  Scene,
  SRGBColorSpace,
  Vector2,
  Vector3,
  WebGLRenderer,
  WebGLRenderTarget
} from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';

import { STYLE, ARENA, BALL, BOATS, BUOY, DEMO, DT, TEAMS, TEAM_COLORS, TICK_RATE } from '../../shared/constants.js';
import { BOAT_FLAGS, MSG, PLAYLISTS } from '../../shared/protocol.js';
import { NetClient } from './net.js';
import { Predictor } from './prediction.js';
import { InputManager } from './input.js';
import { settings, createPauseMenu, QUALITY_OPTIONS } from './ui/settings.js';
import { createLobby } from './ui/lobby.js';
import { createMenu } from './ui/menu.js';
import { createMenuScene } from './rendering/menuScene.js';
import { loadStyle, saveStyle, sanitizeStyle } from './style.js';
import { createSocial } from './ui/social.js';
import { bannerCard } from './ui/banner.js';
import { createChat } from './ui/chat.js';
import { createPadNav } from './ui/padnav.js';
import { createEndgame } from './ui/endgame.js';
import { createLocalPlay } from './localplay.js';
import { createTouchControls, isTouchDevice } from './ui/touch.js';
import { HUD } from './ui/hud.js';
import { Scoreboard } from './ui/scoreboard.js';
import { createEffects } from './effects/effects.js';
import { setParticleQuality } from './effects/particles.js';
import { createWater } from './rendering/water.js';
import { createSky } from './rendering/sky.js';
import { applyBoatStyle, createBoatMesh, setBoatQuality } from './rendering/boats.js';
import { createBallMesh } from './rendering/ball.js';
import { createArena } from './rendering/arena.js';
import { createAmbient } from './rendering/ambient.js';
import { createReplay } from './replay.js';
import { createAudio } from './audio.js';

// ---------------------------------------------------------------------------
// Quality tiers (DESIGN §9 + DESIGN-V5 §1). Keys match settings.js
// QUALITY_LEVELS plus the governor-internal 'potato' floor (never a settings
// value); water.js derives its grid (96/128/256/352), arena.js its crowd count
// and effects.js its particle multiplier from the same tier string.
// ---------------------------------------------------------------------------

const QUALITY = Object.freeze({
  potato: { antialias: false, pixelRatioCap: 1, shadowMapSize: 0, bloom: false },
  low: { antialias: false, pixelRatioCap: 1, shadowMapSize: 0, bloom: false },
  med: { antialias: true, pixelRatioCap: 1.5, shadowMapSize: 1024, bloom: true },
  high: { antialias: true, pixelRatioCap: 2, shadowMapSize: 2048, bloom: true }
});

// V5 §1 auto-quality governor: rolling 2 s frame-time average; a window over
// 22 ms steps the tier down, windows under 14 ms for 10 s straight step it up
// (never above the user's setting — 'auto' roams the whole ladder from 'med').
const TIER_ORDER = Object.freeze(['potato', 'low', 'med', 'high']);
const GOV_WINDOW_S = 2;
const GOV_DOWN_MS = 22; // wall frame-to-frame average — real missed deadlines
// Step-UP measures the frame's BUSY time (work inside the rAF callback), not
// wall dt: rAF is vsync-locked, so on a 60 Hz display wall dt never drops
// below ~16.7 ms even with a 2 ms frame — the spec's "<14 ms sustained" would
// be unreachable and any transient down-step would strand the tier forever.
const GOV_UP_MS = 14;
const GOV_UP_HOLD_S = 10;
const GOV_UP_COOLDOWN_S = 30; // no up-steps right after a down-step (anti-flap)
const GOV_DT_OUTLIER_S = 0.2; // tab-return / rebuild spikes aren't sustained load
const PERF_WINDOW_S = 0.5; // FPS readout refresh (HUD write is change-cached)

// V5 §3 .io flow.
const FOUND_FLASH_MS = 900; // match-found flash lingers this long over the countdown
const MENU_NOTICE_S = 4; // server menu denials ('error' msg) ride the status chip
const AUTH_TOKEN_KEY = 'rw.authToken'; // account token — survives reloads
const REPLAY_EXIT_EVT = Object.freeze({ kind: 'matchEnd' }); // forces an active replay to exit

// Account-token persistence. Deliberately NOT settings.js: the store only
// accepts SETTINGS_DEFAULTS keys (and settings.js is outside this change's
// file list), so the token gets its own guarded localStorage slot.
function readStoredAuth() {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage.getItem(AUTH_TOKEN_KEY);
  } catch {
    return null;
  }
}

function writeStoredAuth(token) {
  try {
    if (typeof localStorage === 'undefined') return;
    if (token) localStorage.setItem(AUTH_TOKEN_KEY, token);
    else localStorage.removeItem(AUTH_TOKEN_KEY);
  } catch {
    /* private mode / quota: sign-in simply doesn't survive reloads */
  }
}

const BLOOM_STRENGTH = 0.35; // tasteful, not soup
const BLOOM_RADIUS = 0.4;
const BLOOM_THRESHOLD = 0.85;

const MAX_CATCHUP_STEPS = 5; // never spiral after a tab-hidden stall
const WAITING_AFTER_S = 2; // "waiting for server" once snaps stop for this long
const COMPOSER_SAMPLES = 4; // MSAA samples for the bloom composer's render target
// serverTime-derived input ticks this far below the last one mean the server's tick
// epoch restarted (process restart) — re-anchor downward instead of clamping forever.
const EPOCH_RESET_TICKS = 2 * TICK_RATE;

// Camera tuning.
const CAM_POS_SMOOTH = 0.13; // s, critically-damped
const CAM_POS_SMOOTH_BALLCAM = 0.1;
const CAM_LOOK_SMOOTH = 0.06;
const CAM_ORBIT_SMOOTH = 0.9;
const CAM_SNAP_DIST_SQ = 60 * 60; // teleports (kickoff resets) snap instead of glide
const CAM_MIN_Y = 0.9; // never dunk the lens
const CAM_ORBIT_RADIUS = ARENA.halfLength * 1.25;
const CAM_ORBIT_HEIGHT = ARENA.ceiling * 1.15;
const CAM_ORBIT_RATE = 0.05; // rad/s — slow lobby drift around the arena
const SHAKE_DECAY = 3.5; // 1/s exponential

// V2 §9 FOV kicks: supersonic +6° (150 ms in / 400 ms out), boosting +3°.
// Replay and lobby are excluded; base FOV comes from settings.
const FOV_KICK_SUPER = 6;
const FOV_KICK_BOOST = 3;
const FOV_KICK_IN_RATE = FOV_KICK_SUPER / 0.15; // deg/s
const FOV_KICK_OUT_RATE = FOV_KICK_SUPER / 0.4;

// V2 §2 waterline lock (V3 retune): rendered hull y nudged toward the VISIBLE
// surface (ambient waves + wake) by up to this much while flags say onWater.
// Render only — sim state is never touched. ±0.4 m absorbs the higher V3 ride
// height plus wake mounds so hulls never visually clip through swell.
const WATERLINE_LOCK_MAX = 0.4;
// Rest height of each hull's center above the surface. V3 contract: physics
// holds the buoy points draft·(1 − BUOY.rideHeightBias) below the surface (the
// ride-height bias lifts hulls above neutral buoyancy), so the center rests
// −buoyPoint.y above that depth. MODEL_TUNE.yOffset in boats.js handles the
// model-mesh half of the alignment; this handles the group half.
const WATERLINE_REST = (() => {
  const o = {};
  for (const k of Object.keys(BOATS)) {
    o[k] = -BOATS[k].buoyPoints[0][1] - BOATS[k].draft * (1 - BUOY.rideHeightBias);
  }
  return o;
})();
// V3 name tags (John: "name tag should always be above their boat so if theyre
// upside down the name tag should be above the underside"): tags anchor at the
// boat's world position + WORLD +Y · (hitbox height/2 + this clearance) — the
// offset is never rotated with the hull.
const TAG_CLEARANCE = 1.0;

// V2 §5 wall splash probes: 8 fixed points just inside the glass. End-wall
// probes clear the goal mouth (|x| = 16 > goal.width/2 = 9).
const WALL_PROBES = [
  [-(ARENA.halfWidth - 0.6), -30], [ARENA.halfWidth - 0.6, -30],
  [-(ARENA.halfWidth - 0.6), 30], [ARENA.halfWidth - 0.6, 30],
  [-16, -(ARENA.halfLength - 0.6)], [16, -(ARENA.halfLength - 0.6)],
  [-16, ARENA.halfLength - 0.6], [16, ARENA.halfLength - 0.6]
];
const WALL_SPLASH_THRESH = 0.55; // total crest height (m) that reads as a wall slap
const WALL_SPLASH_COOLDOWN = 1.3; // s per probe

// V2 §5 crowd mood envelope (arena.update's `mood` argument).
const EXCITE_TAU = 2.0; // goal eruption decays over ~6 s
const EXCITE_TEAM_HOLD = 6; // scoring team's banks stay hot this long (s)
const EXCITE_TOUCH_POP = 0.35; // small pop on ball touches
// Ball Δv in one frame that reads as a touch (m/s). A floor, not a match to any
// one mode: soccer's punchier impulses (hitElasticity 1.6 vs beach 1.45) clear
// it MORE often, which is the point — crowd pops on meaningful touches.
const TOUCH_DV = 6;
const WAVE_GAP_MIN = 22; // stadium-wave scheduling during quiet play (s)
const WAVE_GAP_MAX = 45;
const WAVE_DURATION = 9;

// ---------------------------------------------------------------------------
// Helpers (module scope, no DOM).
// ---------------------------------------------------------------------------

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function teamIndex(team) {
  return team === TEAMS.orange || team === 'orange' || team === 1 ? TEAMS.orange : TEAMS.blue;
}

function disposeMaterial(m) {
  if (!m) return;
  if (m.map && m.map.isTexture) m.map.dispose();
  m.dispose();
}

function disposeObject3D(root) {
  root.traverse((o) => {
    if (o.geometry) o.geometry.dispose();
    const m = o.material;
    if (Array.isArray(m)) {
      for (let i = 0; i < m.length; i++) disposeMaterial(m[i]);
    } else if (m) {
      disposeMaterial(m);
    }
  });
}

// Unity-style critically damped smoothing; mutates cur + vel in place.
function smoothDamp3(cur, target, vel, smoothTime, dt) {
  const omega = 2 / Math.max(1e-4, smoothTime);
  const x = omega * dt;
  const ex = 1 / (1 + x + 0.48 * x * x + 0.235 * x * x * x);
  const cx = cur.x - target.x;
  const cy = cur.y - target.y;
  const cz = cur.z - target.z;
  const tx = (vel.x + omega * cx) * dt;
  const ty = (vel.y + omega * cy) * dt;
  const tz = (vel.z + omega * cz) * dt;
  vel.x = (vel.x - omega * tx) * ex;
  vel.y = (vel.y - omega * ty) * ex;
  vel.z = (vel.z - omega * tz) * ex;
  cur.x = target.x + (cx + tx) * ex;
  cur.y = target.y + (cy + ty) * ex;
  cur.z = target.z + (cz + tz) * ex;
}

// Module-scope temporaries — the render loop allocates nothing per frame.
const _v1 = new Vector3();
const _v2 = new Vector3();
const _fwd = new Vector3();
const _axis = new Vector3();
const _lastCamDir = new Vector3(0, 0, 1);
const _camPos = new Vector3();
const _camVel = new Vector3();
const _look = new Vector3();
const _lookVel = new Vector3();
const _shake = new Vector3();
const _size2 = new Vector2();
const EMPTY_REMOTES = []; // name-tag suppression during replays

// ---------------------------------------------------------------------------
// boot()
// ---------------------------------------------------------------------------

function boot() {
  // --- DOM roots ---------------------------------------------------------
  const appEl = document.getElementById('app') || document.body.appendChild(document.createElement('div'));
  const uiRoot = document.getElementById('ui') || document.body.appendChild(document.createElement('div'));

  // --- settings ----------------------------------------------------------
  // cfg.quality is the USER setting ('auto' | 'low' | 'med' | 'high'); the live
  // render tier lives in `tier` below and is owned by the governor (V5 §1).
  const cfg = { quality: 'auto', fov: 75, shake: true, colorblind: false, fpsReadout: false };
  function readSettings() {
    const q = settings.get('quality');
    cfg.quality = QUALITY_OPTIONS.includes(q) ? q : 'auto';
    cfg.fov = clamp(Number(settings.get('fov')) || 75, 55, 115);
    cfg.shake = settings.get('cameraShake') !== false;
    cfg.colorblind = !!settings.get('colorblind');
    cfg.fpsReadout = !!settings.get('fpsReadout');
  }
  readSettings();

  // Active render tier: an explicit setting pins the start (and the ceiling);
  // 'auto' starts at med and lets the governor roam potato..high.
  let tier = cfg.quality === 'auto' ? 'med' : cfg.quality;

  function tierIndex(t) {
    return TIER_ORDER.indexOf(t);
  }

  function ceilingTier() {
    return cfg.quality === 'auto' ? 'high' : cfg.quality;
  }

  // --- renderer / scene / camera ----------------------------------------
  const bootQ = QUALITY[tier];
  const renderer = new WebGLRenderer({
    antialias: bootQ.antialias, // fixed at boot; a later preset change keeps the boot AA
    powerPreference: 'high-performance'
  });
  renderer.toneMapping = ACESFilmicToneMapping;
  renderer.outputColorSpace = SRGBColorSpace;
  renderer.shadowMap.enabled = bootQ.shadowMapSize > 0;
  // V7.6: soft PCF only at high — med runs plain PCF (visibly close, much cheaper)
  renderer.shadowMap.type = bootQ.shadowMapSize >= 2048 ? PCFSoftShadowMap : PCFShadowMap;
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, bootQ.pixelRatioCap));
  renderer.setSize(window.innerWidth, window.innerHeight);
  appEl.appendChild(renderer.domElement);

  const scene = new Scene();
  scene.background = new Color(0x07141d); // covered by the sky dome once it renders

  const camera = new PerspectiveCamera(cfg.fov, window.innerWidth / window.innerHeight, 0.1, 2000);
  camera.position.set(0, CAM_ORBIT_HEIGHT, -CAM_ORBIT_RADIUS);
  camera.lookAt(0, 2, 0);

  // --- net + prediction (before connect so their welcome handlers fire) ---
  const net = new NetClient();
  const predictor = new Predictor(net);

  // --- world ---------------------------------------------------------------
  const sky = createSky(renderer, scene);

  let waves = predictor.waves; // the exact field physics predicts against
  let water = null;
  function buildWater() {
    if (water) {
      scene.remove(water.mesh);
      if (Array.isArray(water.extraMeshes)) {
        for (let i = 0; i < water.extraMeshes.length; i++) scene.remove(water.extraMeshes[i]);
      }
      if (typeof water.dispose === 'function') water.dispose();
    }
    water = createWater(waves, tier);
    scene.add(water.mesh);
    if (Array.isArray(water.extraMeshes)) {
      for (let i = 0; i < water.extraMeshes.length; i++) scene.add(water.extraMeshes[i]);
    }
  }
  buildWater();

  let arena = createArena(tier);
  scene.add(arena.group);

  function applyArenaPalette() {
    const palette = cfg.colorblind ? TEAM_COLORS.colorblind : TEAM_COLORS.default;
    arena.setTeamColors(palette.blue, palette.orange);
  }
  applyArenaPalette();

  // Built at DEFAULT_BALL_MODE — welcome/lobby settings.ballMode call setMode
  // below (textures cache per mode, so the swap never redraws a canvas).
  const ballMesh = createBallMesh();
  scene.add(ballMesh);

  // V3 (John: the ball NEVER goes under — not even visually): ball.js renders
  // the state y verbatim (no smoothing), but the squash-and-stretch ellipsoid
  // can bulge BELOW the sphere the physics placed — a side hit's perpendicular
  // bulge (1/√0.8 ≈ 1.12×) or the vertical overshoot lobe (~1.06×) would dunk
  // it. After each ballMesh.update, lift the rendered group just enough that
  // the bulge never pierces the surface deeper than the unsquashed bottom.
  // World-vertical support of the scaled ellipsoid is r·‖S·(Qᵀ·up)‖; Qᵀ·up is
  // expanded component-wise from the quaternion so no temporaries are needed.
  function ballSquashLift(t) {
    const s = ballMesh.scale;
    if (s.x === 1 && s.y === 1 && s.z === 1) return; // no squash active
    const q = ballMesh.quaternion;
    const ax = 2 * (q.x * q.y + q.w * q.z);     // (R·ex)·up
    const ay = 1 - 2 * (q.x * q.x + q.z * q.z); // (R·ey)·up
    const az = 2 * (q.y * q.z - q.w * q.x);     // (R·ez)·up
    const sx = s.x * ax;
    const sy = s.y * ay;
    const sz = s.z * az;
    const vertHalf = BALL.radius * Math.sqrt(sx * sx + sy * sy + sz * sz);
    const extra = vertHalf - BALL.radius;
    if (extra <= 0) return; // squashed flatter than the sphere — adds no depth
    const p = ballMesh.position;
    const surf = waves.height(p.x, p.z, t) + frameWake.sample(p.x, p.z);
    const dip = surf - (p.y - vertHalf); // how far the bulge pierces the surface
    if (dip <= 0) return;                // bulge stays clear of the water
    p.y += dip < extra ? dip : extra;    // cap: never above the physics bottom
  }

  let effects = createEffects(scene, tier);
  effects.setPixelScale(window.innerHeight, cfg.fov);
  effects.setSunDir(sky.sunDir); // spray rim tint tracks the actual sun (E1 API)

  let ambient = createAmbient(scene, tier); // gulls / mist / motes (§10)

  // Module-wide tier knobs (P's V5 surfaces): particle spawn scale (potato
  // 0.25×) and boat texture profile (low/potato bind diffuse-512 only).
  setParticleQuality(tier);
  setBoatQuality(tier);

  // --- input -----------------------------------------------------------------
  const input = new InputManager();

  // UI-only bits ride along on input.sample(); this tap stashes them for the render
  // loop so predictor.sampleInput stays the single sample() caller per tick (the
  // InputManager's edge latches are cleared on every sample()).
  const uiBits = { ballcamPressed: false, menuPressed: false, scoreboardHeld: false };
  const inputTap = {
    sample() {
      const raw = input.sample();
      if (raw.ballcamPressed) uiBits.ballcamPressed = true;
      if (raw.menuPressed) uiBits.menuPressed = true;
      uiBits.scoreboardHeld = !!(raw.scoreboardHeld || raw.scoreboard);
      return raw;
    }
  };

  // --- session state -----------------------------------------------------------
  let playerName = settings.get('name') || 'Captain ' + (100 + Math.floor(Math.random() * 900));
  let playerBoat = (() => {
    try {
      const v = typeof localStorage !== 'undefined' ? localStorage.getItem('rw.boat') : null;
      return v && BOATS[v] ? v : 'jetski';
    } catch { return 'jetski'; }
  })();
  let playerStyle = loadStyle();   // V6 §2 garage loadout

  let welcomed = false; // in a room (welcome received, not yet left)
  let userActedRoom = false; // V9.7: this session clicked into a room (vs token auto-resume)
  let sessionUp = false; // hello acknowledged (session or welcome received)
  let everConnected = false;
  let lastCloseWillRetry = false;
  let lobbyPhase = ''; // room-level phase from lobby msgs; 'lobby' = pre-start
  let mode = ''; // 'menu' | 'lobby' | 'game' (menu covers pre-connect too)
  let matchOver = false;
  // V5 .io flow (§3): which room we're in + the menu/queue bookkeeping.
  let roomPlaylist = ''; // welcome.playlist: 'private' | 'freeplay' | PLAYLISTS key
  let roomIsQueue = false; // true for casual-*/ranked-* rooms (no room-lobby UI)
  let roomIsSolo = false;  // V7.3: freeplay = instant solo practice, no room-lobby UI
  let lastQueuedPlaylist = ''; // PLAY AGAIN re-queues this
  let lastSentName = ''; // name the current socket hello'd with (rename = reconnect)
  let pendingAfterSession = null; // menu action deferred until the session ack lands
  let foundHideTimer = null; // match-found flash lingers over the countdown
  let menuNoticeText = ''; // server menu denial, surfaced on the status chip
  let menuNoticeUntil = 0;

  // V9.3 controller: deadzone follows the Options slider; hotplug gets a chip toast.
  input.setDeadzone(settings.get('padDeadzone'));
  settings.subscribe((k, v) => { if (k === 'padDeadzone') input.setDeadzone(v); });
  input.onPadChange = (info, ev) => {
    // ev.connected is the EVENT type — info is whatever pad is active NOW, which
    // differs on multi-pad disconnects (the survivor is not the one that left).
    const short = (id) => String(id ?? '').split('(')[0].trim().slice(0, 44) || 'gamepad';
    menuNoticeText = ev?.connected
      ? `controller connected — ${short(ev.id ?? info?.id)}`
      : info
        ? `controller disconnected — using ${short(info.id)}`
        : 'controller disconnected';
    menuNoticeUntil = performance.now() / 1000 + 4;
  };
  // V2 §9 SPA leave: true = user chose LEAVE — show the lobby overlay and force
  // 'lobby' mode while the websocket (and the room's match) keeps running.
  let leftMatch = false;
  let prevHudPhase = '';
  let ownKey = '';
  let ownType = 'jetski';
  let ownTeam = TEAMS.blue;
  let ballcam = true;
  let lastSnapAt = -Infinity;
  let shakeMag = 0;

  const roster = new Map(); // playerId → latest lobby entry (name/boat/team/bot/host…)
  let rosterStamp = 0;
  const goalsById = new Map(); // client-side scorer tally from goal events

  function applyPlayers(players) {
    rosterStamp++;
    for (let i = 0; i < players.length; i++) {
      const p = players[i];
      if (!p || p.id === undefined || p.id === null) continue;
      let e = roster.get(p.id);
      if (!e) {
        e = {};
        roster.set(p.id, e);
      }
      Object.assign(e, p);
      e._stamp = rosterStamp;
    }
    roster.forEach((e, id) => {
      if (e._stamp !== rosterStamp) roster.delete(id);
    });
  }

  // (Re)binds prediction to our boat only when its type/team actually change —
  // setOwnBoat resets the input ring, so calling it per lobby broadcast would
  // wipe in-flight prediction.
  function maybeSetOwnBoat() {
    if (net.id === null || net.id === undefined) return;
    const me = roster.get(net.id);
    if (!me) return;
    const type = me.boat && BOATS[me.boat] ? me.boat : 'jetski';
    const team = teamIndex(me.team);
    const key = type + '|' + team;
    if (key === ownKey) return;
    ownKey = key;
    ownType = type;
    ownTeam = team;
    playerBoat = type;
    predictor.setOwnBoat(net.id, type, team);
  }

  // --- UI ------------------------------------------------------------------------
  const hud = new HUD(uiRoot);
  // V5 post-match board: PLAY AGAIN re-queues the same playlist, MENU leaves the
  // room. Both handlers are hoisted function declarations defined below.
  const scoreboard = new Scoreboard(uiRoot, {
    onPlayAgain: () => playAgainFromFinal(),
    onMenu: () => leaveRoomToMenu()
  });

  // --- goal replay (V2 §7; V4 true-water re-sim) ---------------------------------
  // hud provides showReplay/hideReplay. `wake` hands the replay the LIVE field to
  // snapshot from (pure reads — snapshotInto never mutates it); boatTypeFor
  // resolves BOATS deposit stats for replayed hulls (roster is authoritative;
  // the own boat can predate its roster entry right after connect).
  const replay = createReplay({
    hud,
    wake: predictor.wake,
    boatTypeFor: (id) => {
      const e = roster.get(id);
      return e ? e.boat : id === net.id ? ownType : null;
    },
    // V7.7: the goal explosion re-detonates INSIDE the replay at the goal
    // moment (often mid slow-mo — the cinematic beat). Visuals only: the horn
    // and banner already played live before the cut.
    onGoalMoment: (evt) => effects.onEvent(evt)
  });
  // Reused wrapper so effects can track boats/splashes during replay playback
  // (renderStates shape: effects only reads own/remotes).
  const replayRemotes = [];
  const replayStates = { own: null, remotes: replayRemotes, ball: null, padMask: 0, hud: null };
  // Menu-scope wrapper (V5): after leaveRoom the predictor still holds the old
  // room's frozen states — effects/audio must not keep spraying/engine-droning
  // from invisible boats, so they get an empty roster while no room is joined.
  const menuStates = { own: null, remotes: EMPTY_REMOTES, ball: null, padMask: 0, hud: null };

  // --- procedural audio (V2 §8) ----------------------------------------------------
  const audio = createAudio(settings);
  // WebAudio unlock: first user gesture of any kind, then the listeners retire.
  function unlockAudio() {
    audio.resume();
    window.removeEventListener('pointerdown', unlockAudio);
    window.removeEventListener('keydown', unlockAudio);
  }
  window.addEventListener('pointerdown', unlockAudio);
  window.addEventListener('keydown', unlockAudio);
  // Menu tick: lobby / pause-menu / end-screen clicks all bubble to the UI root.
  uiRoot.addEventListener('click', (e) => {
    const el = e.target;
    if (el && el.closest && el.closest('button, input, select, [data-type], [data-team]')) {
      audio.uiTick('click');
    }
  });

  // --- crowd mood state (V2 §5; consumed by arena.update) --------------------------
  const mood = { excite: 0, team: null, wave: 0, score: null, clock: 0 };
  let moodExcite = 0;
  let moodTeam = null;
  let moodTeamTimer = 0;
  let waveGapTimer = WAVE_GAP_MIN + Math.random() * (WAVE_GAP_MAX - WAVE_GAP_MIN);
  let waveRunTimer = 0;
  const _prevBallVel = new Vector3();
  let ballVelInit = false;

  const lobby = createLobby({
    root: uiRoot,
    onConfig: (c) => net.sendConfig(c),
    onStart: () => net.sendStart(),
    // V5: private/freeplay rooms can back out to the main menu.
    onLeave: () => leaveRoomToMenu(),
    onJoinPrefs: (prefs) => {
      if (prefs.name) playerName = prefs.name;
      if (prefs.boat && BOATS[prefs.boat]) playerBoat = prefs.boat;
      if (prefs.boat && BOATS[prefs.boat] && menuScene) menuScene.setBoat(prefs.boat);
      if (net.connected) {
        // Boat/team ride the config message; a name change only lands on the next
        // hello (protocol has no rename), which reconnect covers if we ever drop.
        const c = {};
        if (prefs.boat && BOATS[prefs.boat]) c.boat = prefs.boat;
        if (prefs.team !== null && prefs.team !== undefined) c.team = prefs.team;
        if (c.boat !== undefined || c.team !== undefined) net.sendConfig(c);
      } else {
        connectNet();
      }
    }
  });

  // --- V6 §1: the menu IS a scene — hero boat on endless sunset water ------------
  let menuScene = null;
  let menuPrOverride = false;
  let ballPrevVy = 0;
  const ballPrevVh = { x: 0, z: 0 }; // horizontal vel memory for wall-hit flares
  const _ballSplashV = new Vector3();
  function ensureMenuScene() {
    if (menuScene) return menuScene;
    menuScene = createMenuScene({ renderer, quality: tier });
    menuScene.onResize(appEl.clientWidth || window.innerWidth, appEl.clientHeight || window.innerHeight);
    menuScene.setBoat(playerBoat, playerStyle);
    return menuScene;
  }
  function menuPartyUpdate(m) {
    if (!menuScene) return;
    if (m.gone) { menuScene.setParty([]); return; }
    const others = (m.members || []).filter((x) => x.name !== (session.name || playerName));
    menuScene.setParty(others);
  }

  const pauseMenu = createPauseMenu({
    root: uiRoot,
    inputManager: input,
    onResume: () => {},
    onLeave: () => {
      // V2 §9: clean SPA transition, NO location.reload(). Private/freeplay
      // rooms fall back to their room lobby overlay (websocket + room keep
      // running); matchmade rooms have no lobby UI — leaving means the menu
      // (the server rates a ranked walk-out as the loss).
      if (localPlay) stopLocalFreeplay();
      else if (roomIsQueue || roomIsSolo) leaveRoomToMenu(); // solo practice has no room lobby
      else leaveToLobby();
    }
  });

  // --- main menu (V5 §3: the .io front door) ---------------------------------------
  // Pure callbacks + state pushes (menu.js never touches the NetClient); every
  // room-entering action goes through withSession so the name typed on the
  // landing page reaches the server (rename = reconnect; hello carries it).
  const menu = createMenu({
    garageState: { boat: playerBoat, style: playerStyle },
    onGarageView: (open) => {
      const ms = ensureMenuScene();
      if (!open) ms.setPreview('boat');   // closing the garage always restores the boat
      ms.setView(open ? 'garage' : 'home');
    },
    onGarageTeam: (team) => ensureMenuScene().setStyle(playerStyle, team),
    onGarageTab: (tab) => ensureMenuScene().setPreview(
      tab === 'explosion' ? 'explosion' : 'boat',
      { variant: playerStyle.gx ?? 0 }
    ),
    onOptions: () => pauseMenu.toggle(),
    onLeaderboard: () => net.sendLeaderboard(), // V9.2: fresh top-100 on screen open
    onRename: (name) => net.sendRename(name), // V9.7: weekly account rename
    onGarage: (patch) => {
      // V6 §2: garage changes — live splash-preview + persist + ride the wire.
      if (patch.boat && BOATS[patch.boat]) {
        playerBoat = patch.boat;
        try { if (typeof localStorage !== 'undefined') localStorage.setItem('rw.boat', patch.boat); } catch { /* private mode */ }
        net.setBoat(patch.boat);   // reconnect hellos keep the pick
        ensureMenuScene().setBoat(patch.boat, playerStyle);
        if (net.connected) net.sendConfig({ boat: patch.boat });
      }
      if (patch.style) {
        playerStyle = saveStyle(sanitizeStyle(patch.style));
        audio.setEngineVoice?.(STYLE.engines[playerStyle.eng]);
        net.setStyle(playerStyle);
        ensureMenuScene().setStyle(playerStyle);
        if (net.connected) net.sendConfig({ style: playerStyle });
      }
    },
    root: uiRoot,
    onQueue: (playlistId) => {
      if (!PLAYLISTS[playlistId]) return;
      userActedRoom = true;
      withSession(() => {
        lastQueuedPlaylist = playlistId;
        net.sendQueue(playlistId);
        // Optimistic overlay for .io-instant feel; 'queued'/'error' refine it.
        menu.update({
          queueState: { status: 'queued', playlist: playlistId, ranked: !!PLAYLISTS[playlistId].ranked }
        });
      });
    },
    onFreeplay: () => { userActedRoom = true; startLocalFreeplay(); }, // V9.8: zero-lag, no server room
    onPrivateCreate: () => { userActedRoom = true; withSession(() => net.sendPrivateCreate()); },
    onPrivateJoin: (code) => { userActedRoom = true; withSession(() => net.sendPrivateJoin(code)); },
    onAuth: ({ name, pass, register }) => {
      if (!net.connected) {
        menu.update({ authError: 'not connected yet — try again in a second', authPending: false });
        return;
      }
      menu.update({ authPending: true, authError: '' });
      net.sendAuth({ name, pass, register });
    },
    onCancelQueue: () => {
      net.sendDequeue(); // no reply on the wire — clearing locally IS the ack
      menu.update({ queueState: null });
    },
    // V8: Google Sign-In credential → server-side verification.
    onGoogle: (idToken) => {
      if (!net.connected) {
        menu.update({ authError: 'not connected yet — try again in a second', authPending: false });
        return;
      }
      menu.update({ authPending: true, authError: '' });
      net.sendGoogle(idToken);
    },
    // V8 shop: server-authoritative purchase; buyOk/buyErr answer below.
    onBuy: (item) => { if (net.connected) net.sendBuy(item); },
    // V9: first Google sign-in claims a captain name.
    onClaimName: (name) => { if (net.connected) net.sendClaimName(name); },
    // V9: sign out → drop the token and bounce the socket; the fresh hello is a guest.
    onSignOut: () => {
      writeStoredAuth(null);
      net.setAuthToken(null);
      menu.update({ session: { authed: false }, profile: null });
      net.close();
      net.connect({}); // same url/name/boat — token gone, so the session lands as guest
    }
  });

  net.on('authName', (m) => {
    menu.update({ authPending: false });
    menu.openClaimName(m && m.suggest ? m.suggest : '');
  });

  net.on('buyOk', (m) => {
    audio.uiTick('confirm');
    menu.update({ profile: m.profile || net.profile || null, shopError: '' });
  });
  net.on('buyErr', (m) => {
    menu.update({ shopError: String((m && m.reason) || 'purchase failed') });
  });

  // (Re)connect carrying the current name; tracks what the hello said so
  // withSession knows when a rename requires a fresh hello.
  // V6 §3: friends drawer + party bar (menu scope; hidden while in a room)
  // V9.1 match chat — visible in game/room scope, Enter to talk.
  const chat = createChat({
    root: uiRoot,
    onSend: (text) => { if (net.connected && welcomed) net.sendChat(text); },
    canType: () => welcomed && mode !== 'menu'
  });
  net.on('chat', (m) => {
    chat.add({ name: m.name, team: m.team, text: m.text, self: m.from != null && m.from === net.id });
  });

  // --- V9.8 mobile: touch controls + forced 16:9 stage --------------------------------
  const onMobile = isTouchDevice();
  const touch = onMobile ? createTouchControls({ root: uiRoot, onPause: () => pauseMenu.toggle() }) : null;
  if (touch) input.attachTouch(touch.state);
  let rotateOverlay = null;
  if (onMobile) {
    rotateOverlay = document.createElement('div');
    rotateOverlay.style.cssText =
      'position:fixed;inset:0;z-index:200;display:none;place-items:center;background:#04101b;' +
      'color:#7fe7ff;font:900 italic 22px -apple-system,sans-serif;letter-spacing:3px;text-align:center;';
    rotateOverlay.textContent = 'ROTATE YOUR PHONE — ROCKET WAKE PLAYS WIDE';
    document.body.appendChild(rotateOverlay);
  }
  // Forced 16:9 (John): the stage (#app + #ui) letterboxes to the largest
  // centered 16:9 rect; the black body shows as bars. Desktop untouched.
  function applyMobileStage() {
    if (!onMobile) return;
    // visualViewport is the REAL visible rect on iOS/Android — innerWidth/Height
    // drift with dynamic toolbars and auto-zoom (John: bars + horizontal squish).
    const vv = window.visualViewport;
    const W = Math.round(vv ? vv.width : window.innerWidth);
    const H = Math.round(vv ? vv.height : window.innerHeight);
    const portrait = H > W;
    rotateOverlay.style.display = portrait ? 'grid' : 'none';
    let w = W, h = Math.round(W * 9 / 16);
    if (h > H) { h = H; w = Math.round(H * 16 / 9); }
    const x = Math.round((W - w) / 2), y = Math.round((H - h) / 2);
    for (const el of [appEl, uiRoot]) {
      el.style.position = 'fixed';
      el.style.left = x + 'px';
      el.style.top = y + 'px';
      el.style.width = w + 'px';
      el.style.height = h + 'px';
    }
    document.body.style.background = '#000';
  }
  if (onMobile) {
    // Pin the page: no scroll, no rubber-band, no Safari auto-zoom — the stage
    // is the only thing on screen and IT decides the letterbox.
    for (const el of [document.documentElement, document.body]) {
      el.style.position = 'fixed';
      el.style.inset = '0';
      el.style.overflow = 'hidden';
      el.style.width = '100%';
      el.style.height = '100%';
    }
    window.visualViewport?.addEventListener('resize', () => onResize());
    window.addEventListener('orientationchange', () => setTimeout(onResize, 60));
  }
  applyMobileStage();

  // --- V9.8 LOCAL freeplay: the whole sim runs in-browser (zero lag) ------------------
  let localPlay = null;
  function startLocalFreeplay() {
    if (localPlay) return;
    menu.hide();
    localPlay = createLocalPlay({ name: playerName, boat: playerBoat, style: playerStyle });
    net.id = localPlay.id; // downstream self-checks (chat YOU, demo respawn) key on this
    // Through the emitter, not a direct call: prediction.js has its OWN welcome
    // listener (wave seed / ball mode / roster) that must hear this too.
    net._emit('welcome', localPlay.welcome);
    predictor.onSnapshot(localPlay.snapshot()); // first truth before the first frame
  }
  function stopLocalFreeplay() {
    if (!localPlay) return;
    localPlay.destroy();
    localPlay = null;
    net.id = null;
    enterMenuScope(null);
    menu.show();
  }

  // --- V9.5 match ending: podium ('over') → RLCS stats board ('stats') ---------------
  let endgameInfo = null; // { winner, score, stats } from the matchEnd event
  let podiumOwns = false; // renderFrame sets it; updateHud reads it (tag suppression)
  const endgame = createEndgame({ root: uiRoot });
  endgame.onLeave = () => { if (roomIsQueue || roomIsSolo) leaveRoomToMenu(); else leaveToLobby(); };
  endgame.onRematch = () => net.sendStart();
  endgame.onQueueAgain = () => {
    const pl = roomPlaylist;
    leaveRoomToMenu();
    if (PLAYLISTS[pl]) {
      lastQueuedPlaylist = pl;
      net.sendQueue(pl);
      menu.update({ queueState: { status: 'queued', playlist: pl, ranked: !!PLAYLISTS[pl].ranked } });
    }
  };
  endgame.onTimeout = () => {
    // 45s board expired: matchmade rooms go to the menu; private rooms wait for
    // the server's lobby rebuild (endTimeout) — the phase flip hides the board.
    if (roomIsQueue) leaveRoomToMenu();
  };
  // Build a fresh banner-card element for any rostered player (goal splash,
  // replay letterbox). Null when the player is unknown.
  function playerBannerCardFor(id) {
    if (id == null) return null;
    const sp = roster.get(id);
    const name = sp && sp.name ? sp.name : null;
    if (!name) return null;
    const bc = bannerCard(document, { width: 300, height: 64 });
    bc.setName(name);
    const tagIdx = sp.style ? (sp.style.tag ?? 0) : 0;
    bc.setTag(tagIdx === 1 && sp.lv ? 'LEVEL ' + sp.lv
      : tagIdx === 2 && sp.est ? 'EST. ' + sp.est : null);
    bc.render(sp.style ?? null);
    return bc.el;
  }
  hud.replayCardProvider = playerBannerCardFor;

  function playlistLabel() {
    const info = PLAYLISTS[roomPlaylist];
    if (!info) return 'PRIVATE MATCH';
    return `${info.teamSize}v${info.teamSize} ${info.ranked ? 'RANKED' : 'CASUAL'}`;
  }

  // --- V9.4: controller MENU navigation (d-pad/stick + A/B/START) --------------------
  // Layer priority: modal > pause menu > menu/lobby scope. While any layer is
  // active the pad is captured away from gameplay (setPadUiCapture below).
  const shown = (el) => !!el && el.getClientRects().length > 0;
  const padnav = createPadNav({
    root: uiRoot,
    onStart: () => pauseMenu.toggle(),
    suspended: () => input.isPadCapturing(), // options pad-rebind owns the buttons
    layers: [
      {
        resolve: () => [...uiRoot.querySelectorAll('.rw-authmodal')].find(shown) ?? null,
        back: (el) => el.querySelector('.rw-btn-ghost')?.click()
      },
      {
        resolve: () => (shown(pauseMenu.el) ? pauseMenu.el : null),
        back: () => pauseMenu.close()
      },
      {
        resolve: () => {
          const menuUp = shown(uiRoot.querySelector('.rw-menu'));
          const lobbyUp = shown(uiRoot.querySelector('.rw-lobby'));
          return menuUp || lobbyUp ? uiRoot : null;
        },
        back: () => {
          const m = uiRoot.querySelector('.rw-menu');
          if (!shown(m)) return;
          const priv = m.querySelector('.rw-privpop');
          if (priv && !priv.classList.contains('rw-hidden')) { priv.classList.add('rw-hidden'); return; }
          const b = [...m.querySelectorAll('.rw-screen-back, .rw-modewall-back')].find(shown);
          b?.click();
        }
      }
    ]
  });

  const social = createSocial({
    root: uiRoot,
    onFriendRequest: (n) => net.sendFriendRequest(n),
    onFriendAccept: (n) => net.sendFriendAccept(n),
    onFriendRemove: (n) => net.sendFriendRemove(n),
    onPartyCreate: () => net.sendPartyCreate(),
    onPartyJoin: (c) => net.sendPartyJoin(c),
    onPartyLeave: () => net.sendPartyLeave(),
    onPartyInvite: (n) => net.sendPartyInvite(n)
  });

  function connectNet() {
    lastSentName = playerName;
    net.connect({ name: playerName, boat: playerBoat });
  }

  function menuName() {
    const n = String(settings.get('name') || '').trim();
    return n || playerName;
  }

  // Run a menu-scope action against a session whose name matches the landing
  // field. The protocol has no rename, so a changed name forces a quick
  // reconnect (new hello) and the action fires on the session ack.
  function withSession(action) {
    const wanted = menuName();
    if (net.connected && sessionUp && !welcomed && wanted === lastSentName) {
      action();
      return;
    }
    pendingAfterSession = action;
    playerName = wanted;
    if (!net.connected) {
      connectNet();
    } else if (wanted !== lastSentName) {
      net.close(); // detaches first — no retry storm
      connectNet();
    }
    // else: connected but hello still in flight — the session ack runs it.
  }

  // Connection status chip: main.js owns connecting/waiting states (DESIGN §9);
  // the HUD owns in-game ping display.
  const chip = document.createElement('div');
  chip.id = 'rw-status';
  chip.style.cssText =
    'position:absolute;left:12px;bottom:12px;padding:6px 10px;border-radius:6px;' +
    'background:rgba(4,19,28,0.78);color:#9fc3d8;font:12px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace;' +
    'letter-spacing:0.04em;pointer-events:none;display:none;z-index:46;'; // above .rw-menu (45): carries menu denials too
  uiRoot.appendChild(chip);
  let chipText = '';
  function setChip(text) {
    if (text === chipText) return;
    chipText = text;
    chip.textContent = text;
    chip.style.display = text ? 'block' : 'none';
  }

  let hintText = '';
  function setHint(text) {
    if (text === hintText) return;
    hintText = text;
    if (text) hud.showHint(text);
    else hud.hideHint();
  }

  // --- boat meshes, managed by id ------------------------------------------------
  const boatRigs = new Map(); // id → { group, key, stamp }
  const boatGroups = new Map(); // id → THREE.Group (the shape effects.js consumes)
  let frameStamp = 0;
  let frameT = 0; // render-frame world time — upsertRig samples the surface with it
  // Wake field the CURRENT frame renders with (V4): the replay's re-simulated
  // goal-window field while a replay with a restored capture owns the frame,
  // else the live local field. EVERY render-side surface sample — water mesh,
  // arena bobbing, waterline lock, ball squash lift, wall splash probes — reads
  // this one variable so the visible water and everything riding it agree.
  let frameWake = predictor.wake;
  const staleRigIds = [];

  function destroyRig(id) {
    const rig = boatRigs.get(id);
    if (!rig) return;
    scene.remove(rig.group);
    disposeObject3D(rig.group);
    boatRigs.delete(id);
    boatGroups.delete(id);
  }

  function upsertRig(id, type, team, r) {
    if (!type || !BOATS[type]) type = 'jetski';
    const palette = cfg.colorblind ? TEAM_COLORS.colorblind : TEAM_COLORS.default;
    const colorHex = teamIndex(team) === TEAMS.orange ? palette.orange : palette.blue;
    const key = type + '|' + teamIndex(team) + '|' + colorHex;
    let rig = boatRigs.get(id);
    if (rig && rig.key !== key) {
      destroyRig(id); // team/boat/palette changed → rebuild with fresh materials
      rig = null;
    }
    if (!rig) {
      const group = createBoatMesh(type, colorHex);
      scene.add(group);
      rig = { group, key, stamp: 0 };
      boatRigs.set(id, rig);
      boatGroups.set(id, group);
    }
    const rosterStyle = roster.get(id)?.style;
    // Reference compare: lobby pushes rebuild roster entries, so identity change
    // == content change. (A per-frame JSON.stringify here was churning the GC.)
    if (rosterStyle && rig.styleRef !== rosterStyle) {
      applyBoatStyle(rig.group, rosterStyle, { team, inMatch: true });
      rig.styleRef = rosterStyle;
    }
    rig.stamp = frameStamp;
    // V7.2 demolitions: the wreck vanishes (explosion covers the cut); the frozen
    // server state keeps arriving, so skip motion/waterline work while hidden.
    const demolished = ((r.flags | 0) & BOAT_FLAGS.DEMOLISHED) !== 0;
    if (rig.group.visible !== !demolished) rig.group.visible = !demolished;
    if (demolished) return;
    rig.group.position.copy(r.pos);
    rig.group.quaternion.copy(r.quat);
    // V2 §2 waterline lock (V3 retune): while the sim says onWater, pin the
    // RENDERED hull to the visible surface (ambient waves + local wake) +
    // the V3 rest offset by up to ±WATERLINE_LOCK_MAX (0.4 m). Kills residual
    // hull/wave clipping from interp delay and smoothing offsets; corrections
    // beyond the cap (real jumps/launches) still read fully.
    if ((r.flags | 0) & BOAT_FLAGS.ON_WATER) {
      const surf = waves.height(r.pos.x, r.pos.z, frameT) + frameWake.sample(r.pos.x, r.pos.z);
      let dy = surf + WATERLINE_REST[type] - r.pos.y;
      if (dy > WATERLINE_LOCK_MAX) dy = WATERLINE_LOCK_MAX;
      else if (dy < -WATERLINE_LOCK_MAX) dy = -WATERLINE_LOCK_MAX;
      // Smoothed (John: hulls read jittery when the lock snaps against ripples):
      // ease each rig's correction toward the target instead of applying it raw.
      rig.lockY = (rig.lockY ?? 0) + (dy - (rig.lockY ?? 0)) * 0.22;
      rig.group.position.y += rig.lockY;
    } else if (rig.lockY) {
      rig.lockY *= 0.7;   // airborne: bleed the old correction out, no pop on takeoff
      rig.group.position.y += rig.lockY;
    }
  }

  function sweepRigCb(rig, id) {
    if (rig.stamp !== frameStamp) staleRigIds.push(id);
  }

  function sweepRigs() {
    staleRigIds.length = 0;
    boatRigs.forEach(sweepRigCb);
    for (let i = 0; i < staleRigIds.length; i++) destroyRig(staleRigIds[i]);
  }

  // --- bloom composer / quality ------------------------------------------------------
  let composer = null;
  let bloomPass = null;

  function buildComposer() {
    if (composer) {
      if (bloomPass) bloomPass.dispose();
      composer.dispose();
      composer = null;
      bloomPass = null;
    }
    if (!QUALITY[tier].bloom) return; // bloom only ≥ med (V5 §1)
    renderer.getSize(_size2);
    // V7.6 fill-rate: the post chain (bloom mips especially) never needs retina
    // density — cap it at 1.5× while the main pass keeps the tier's full DPR.
    const pr = Math.min(renderer.getPixelRatio(), 1.5);
    // EffectComposer's default target is single-sampled, which silently drops MSAA
    // on exactly the presets that advertise antialiasing — hand it a multisampled
    // HalfFloat target instead (canvas AA only smooths the final blit).
    composer = new EffectComposer(
      renderer,
      new WebGLRenderTarget(
        Math.max(1, Math.round(_size2.x * pr)),
        Math.max(1, Math.round(_size2.y * pr)),
        { type: HalfFloatType, samples: COMPOSER_SAMPLES }
      )
    );
    composer.setPixelRatio(pr);
    composer.setSize(_size2.x, _size2.y);
    composer.addPass(new RenderPass(scene, camera));
    bloomPass = new UnrealBloomPass(
      new Vector2(_size2.x, _size2.y),
      BLOOM_STRENGTH,
      BLOOM_RADIUS,
      BLOOM_THRESHOLD
    );
    composer.addPass(bloomPass);
    composer.addPass(new OutputPass());
  }

  function markMaterialsDirty() {
    scene.traverse((o) => {
      const m = o.material;
      if (!m) return;
      if (Array.isArray(m)) {
        for (let i = 0; i < m.length; i++) m[i].needsUpdate = true;
      } else {
        m.needsUpdate = true;
      }
    });
  }

  function rebuildEffects() {
    if (effects.systems) {
      if (effects.systems.foam) effects.systems.foam.dispose();
      if (effects.systems.glow) effects.systems.glow.dispose();
    }
    effects = createEffects(scene, tier);
    effects.setPixelScale(window.innerHeight, camera.fov); // camera.fov includes any live kick
    effects.setSunDir(sky.sunDir);
  }

  function rebuildAmbient() {
    ambient.dispose(); // removes its own group from the scene
    ambient = createAmbient(scene, tier);
  }

  function rebuildArena() {
    scene.remove(arena.group);
    disposeObject3D(arena.group);
    arena = createArena(tier); // crowd count follows the preset (L2)
    scene.add(arena.group);
    applyArenaPalette();
  }

  function applyQuality(rebuildWorld) {
    const q = QUALITY[tier];
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, q.pixelRatioCap));
    const wantShadows = q.shadowMapSize > 0;
    renderer.shadowMap.type = q.shadowMapSize >= 2048 ? PCFSoftShadowMap : PCFShadowMap;
    if (renderer.shadowMap.enabled !== wantShadows) {
      renderer.shadowMap.enabled = wantShadows;
      markMaterialsDirty(); // shadow toggle requires a program recompile
    }
    const sun = sky.sunLight;
    if (sun) {
      sun.castShadow = wantShadows;
      if (wantShadows && sun.shadow.mapSize.x !== q.shadowMapSize) {
        sun.shadow.mapSize.set(q.shadowMapSize, q.shadowMapSize);
        if (sun.shadow.map) {
          sun.shadow.map.dispose();
          sun.shadow.map = null; // three re-allocates at the new size next frame
        }
      }
    }
    if (rebuildWorld) {
      buildWater();
      rebuildEffects();
      rebuildAmbient();
      rebuildArena();
    }
    buildComposer();
    onResize();
  }
  applyQuality(false); // water/effects were just built for this tier; sun + composer weren't

  // --- auto-quality governor (V5 §1) -----------------------------------------------
  // setTier is the ONLY writer of `tier`. Governor steps take the cheap path
  // (P's live setQuality knobs — water geometry swap, crowd-only arena rebuild,
  // module-wide particle/boat retargets, pixelRatio/shadows/composer); explicit
  // user setting changes keep the original full-rebuild path (pool sizes and
  // ambient counts follow, hitch is user-invoked). Physics/tick logic untouched.
  let govWindowS = 0;
  let govFrames = 0;
  let govBusyS = 0;
  let govUpHoldS = 0;
  let govUpBlockedS = 0; // counts down after a down-step (anti-flap cooldown)

  function setTier(next, fullRebuild) {
    let ni = tierIndex(next);
    if (ni < 0) return;
    const ci = tierIndex(ceilingTier());
    if (ni > ci) ni = ci; // never above the user's pin (V5 §1)
    next = TIER_ORDER[ni];
    if (next === tier) return;
    tier = next;
    setParticleQuality(tier); // before any effects rebuild so new pools scale
    setBoatQuality(tier);
    if (fullRebuild) {
      applyQuality(true);
    } else {
      water.setQuality(tier); // potato boundary = one-off shader recompile (accepted)
      arena.setQuality(tier); // crowd-only, cheap
      applyQuality(false); // pixelRatio / shadows / bloom composer / resize
    }
    govWindowS = 0;
    govFrames = 0;
    govBusyS = 0;
    govUpHoldS = 0;
  }

  // Per-render-frame sample; steps on completed 2 s windows. `busyS` is the
  // time spent inside this rAF callback (see GOV_UP_MS note above).
  function governFrame(dt, busyS) {
    if (dt <= 0 || dt > GOV_DT_OUTLIER_S) return; // spikes (tab return, rebuilds) aren't load
    govWindowS += dt;
    govBusyS += busyS < dt ? busyS : dt;
    govFrames++;
    if (govWindowS < GOV_WINDOW_S) return;
    const wallMs = (govWindowS / govFrames) * 1000;
    const busyMs = (govBusyS / govFrames) * 1000;
    govWindowS = 0;
    govFrames = 0;
    govBusyS = 0;
    if (govUpBlockedS > 0) govUpBlockedS -= GOV_WINDOW_S;
    const ti = tierIndex(tier);
    if (wallMs > GOV_DOWN_MS) {
      govUpHoldS = 0;
      govUpBlockedS = GOV_UP_COOLDOWN_S;
      if (ti > 0) setTier(TIER_ORDER[ti - 1], false);
    } else if (busyMs < GOV_UP_MS) {
      govUpHoldS += GOV_WINDOW_S;
      if (govUpHoldS >= GOV_UP_HOLD_S && govUpBlockedS <= 0) {
        // Up-steps rebuild water/crowd — a guaranteed one-frame hitch. Never do
        // that mid-match (John: random fps drops); the upgrade lands at the menu.
        if (!welcomed) {
          govUpHoldS = 0;
          if (ti < tierIndex(ceilingTier())) setTier(TIER_ORDER[ti + 1], false);
        }
      }
    } else {
      govUpHoldS = 0;
    }
  }

  // FPS readout (V5 §1): tier always shows subtly in-game; the number joins
  // when the settings toggle is on. HUD write is change-cached.
  let perfWindowS = 0;
  let perfFrames = 0;

  function updatePerf(dt) {
    perfWindowS += dt;
    perfFrames++;
    if (perfWindowS < PERF_WINDOW_S) return;
    const fps = Math.round(perfFrames / perfWindowS);
    perfWindowS = 0;
    perfFrames = 0;
    hud.setPerf(cfg.fpsReadout ? fps + ' FPS · ' + tier.toUpperCase() : tier.toUpperCase());
  }

  settings.subscribe((key) => {
    readSettings();
    if (key === 'quality') {
      // Explicit pin jumps straight to it (full rebuild); switching to 'auto'
      // only lifts the ceiling — the governor steps up from the current tier.
      const target = cfg.quality === 'auto' ? tier : cfg.quality;
      setTier(target, true);
    }
    if (key === 'colorblind') applyArenaPalette(); // goal trim/flags/crowd banks (L2)
    // colorblind → boat rigs rebuild lazily via their palette key; fov/shake apply
    // per frame; fpsReadout lands on the next perf window (≤0.5 s)
  });

  // --- net wiring -----------------------------------------------------------------------
  net.on('welcome', handleWelcome);
  function handleWelcome(w) {
    welcomed = true;
    social.hide();
    sessionUp = true;
    everConnected = true;
    // V5: which room this is. Queue rooms (casual/ranked playlists) skip the
    // room-lobby overlay entirely — matchFound → countdown → game.
    roomPlaylist = typeof w.playlist === 'string' ? w.playlist : 'private';
    roomIsQueue = !!PLAYLISTS[roomPlaylist];
    roomIsSolo = roomPlaylist === 'freeplay';
    // V9.7 (John): a fresh page load lands on the MENU. Token resume only
    // sticks when there's a live match to return to — reviving last session's
    // idle private lobby flashed "that funky old ui" over the landing page.
    const phaseAtWelcome = w.lobby && typeof w.lobby.phase === 'string' ? w.lobby.phase : 'lobby';
    console.log('[rw-debug] resume guard', JSON.stringify({ userActedRoom, roomIsQueue, roomPlaylist, phaseAtWelcome }));
    if (!userActedRoom && !roomIsQueue && phaseAtWelcome === 'lobby') {
      welcomed = false; // set true at handler top — undo: we are NOT taking this room
      net.sendLeaveRoom();
      lobby.hide();
      menu.show();
      return;
    }
    hud.setFreeplay(roomIsSolo); // V9.5 (John): freeplay shows no score/clock
    // Fresh room: the previous room's end screens / tallies never bleed in.
    matchOver = false;
    leftMatch = false;
    goalsById.clear();
    hud.hideMatchEnd();
    endgame.hideAll();
    endgameInfo = null;
    scoreboard.clearFinal();
    lobby.setRoomCode(typeof w.code === 'string' && w.code ? w.code : null);
    // Ball skin follows the room's mode (V4); the predictor's own welcome
    // handler picks up the matching physics params. setMode normalizes
    // unknown/absent modes to DEFAULT_BALL_MODE — same coercion as prediction.
    ballMesh.setMode(w.settings ? w.settings.ballMode : undefined);
    if (w.lobby) {
      if (Array.isArray(w.lobby.players)) applyPlayers(w.lobby.players);
      if (typeof w.lobby.phase === 'string') lobbyPhase = w.lobby.phase;
      else if (!lobbyPhase) lobbyPhase = 'lobby';
      if (!roomIsQueue && !roomIsSolo) lobby.update(w.lobby);
    } else if (!lobbyPhase) {
      lobbyPhase = 'lobby';
    }
    lobby.setSelf(w.id);
    // setSelf → renderAll → applyPhaseVisibility, which re-shows the overlay
    // whenever lobby.js's INTERNAL phase still says 'lobby' (stale from an
    // earlier private/freeplay room — queue rooms never push lobby.update).
    // Queue rooms must never show the room-lobby UI: force it back down.
    if (roomIsQueue || roomIsSolo) lobby.hide();
    maybeSetOwnBoat();
    // V7.6: pre-compile every scene material (particle pools included) so the
    // FIRST explosion/splash doesn't stall on a mid-match shader compile.
    try { renderer.compile(scene, camera); } catch { /* headless/lost context */ }
    // Menu handoff: queue rooms keep the match-found flash up briefly over the
    // starting countdown (.io beat); freeplay/private cut straight to the room.
    if (foundHideTimer !== null) {
      clearTimeout(foundHideTimer);
      foundHideTimer = null;
    }
    if (roomIsQueue) {
      foundHideTimer = setTimeout(() => {
        foundHideTimer = null;
        if (welcomed) {
          menu.hide();
          menu.update({ queueState: null });
        }
      }, FOUND_FLASH_MS);
    } else {
      menu.hide();
      menu.update({ queueState: null });
    }
    syncUiMode();
    // Predictor rebuilds its wave field from waveSeed/settings on this same event;
    // the water mesh follows via the identity check in the render loop.
  }

  net.on('lobby', (msg) => {
    if (!welcomed) return; // V9.7: not in a room (e.g. startup guard refused a stale resume)
    if (Array.isArray(msg.players)) applyPlayers(msg.players);
    // Host flipped the Ball setting (V4): reskin live. Settings-less lobby
    // rebroadcasts (X3 ping refreshes) leave the current mode alone.
    if (msg.settings) ballMesh.setMode(msg.settings.ballMode);
    if (typeof msg.phase === 'string') lobbyPhase = msg.phase;
    if (roomIsSolo) {
      // V7.3 freeplay: instant solo practice — roster still applies (rigs/styles),
      // but the room-lobby overlay never shows.
      maybeSetOwnBoat();
      return;
    }
    if (roomIsQueue) {
      // Queue rooms drive no room-lobby UI, and their post-match auto-return to
      // 'lobby' phase must NOT clear the FINAL board — the user acts on it
      // (PLAY AGAIN / MENU) in their own time.
      maybeSetOwnBoat();
      return;
    }
    // 'lobby' = back to warmup; any other phase while matchOver = an instant
    // rematch ('over' → 'countdown' never passes through 'lobby') — either way the
    // previous match is done: drop its end screen and its goal tallies.
    if (lobbyPhase === 'lobby' || (matchOver && lobbyPhase !== 'over' && lobbyPhase !== 'stats')) {
      matchOver = false;
      goalsById.clear();
      hud.hideMatchEnd();
    endgame.hideAll();
    endgameInfo = null;
    }
    if (lobbyPhase === 'lobby') leftMatch = false; // genuine lobby: SPA leave reconciled
    if (matchOver && endgame.boardActive && !roomIsQueue) endgame.setHost(isSelfHost()); // host may migrate mid-board
    maybeSetOwnBoat();
    lobby.update(msg);
    // X3 rebroadcasts lobby (ping refresh) with non-'lobby' phases, which makes
    // update() auto-hide the overlay — re-show it while the user has left.
    if (leftMatch) lobby.show();
  });

  // --- V5 pre-room flow (menu ⇄ queue ⇄ account) -------------------------------------
  net.on('profile', (m) => {
    adoptProfileStyle(m.profile);
    // V8: stats/wallet/inventory ride every profile push — keep the menu live.
    if (m.profile) menu.update({ profile: m.profile });
  });
  net.on('msg', (m) => {
    if (!m) return;
    if (m.t === 'partyState') { menuPartyUpdate(m); social.updateParty(m); }
    else if (m.t === 'partyInvite') social.setInvite(m);
    else if (m.t === 'friends') social.updateFriends(m);
  });
  net.on('leaderboard', (m) => menu.updateLeaderboard(m.rows || [])); // V9.2 top-100

  function adoptProfileStyle(profile) {
    if (!profile || !profile.style) return;
    playerStyle = saveStyle(sanitizeStyle(profile.style));
    net.setStyle(playerStyle);
    if (menuScene) menuScene.setStyle(playerStyle);
  }

  net.on('session', (m) => {
    adoptProfileStyle(m.profile);
    social.setSession({ authed: !m.guest, name: m.name });
    everConnected = true;
    enterMenuScope(m);
  });

  net.on('authOk', (m) => {
    writeStoredAuth(m.token || null); // survives reloads; rides every hello as `auth`
    const session = { authed: true };
    if (m.profile && m.profile.name) session.name = m.profile.name;
    menu.update({ session, profile: m.profile || null, authPending: false, authError: '' });
    // V9.2 fix: the friends drawer was stuck in guest mode after an in-session
    // sign-in — it only heard about sessions at welcome time.
    social.setSession({ authed: true, name: session.name ?? '' });
  });

  net.on('renameOk', (m) => {
    menu.update({
      session: { name: m.profile?.name },
      profile: m.profile || null,
      renameMsg: null // closes the editor; note resets to the weekly hint
    });
  });
  net.on('renameErr', (m) => {
    menu.update({ renameMsg: String((m && m.reason) || 'rename failed') });
  });

  net.on('authErr', (m) => {
    const reason = String((m && m.reason) || 'sign-in failed');
    menu.claimError(reason); // no-op visually unless the claim modal is up
    menu.update({ authError: reason, authPending: false });
  });

  net.on('queued', (m) => {
    lastQueuedPlaylist = m.playlist || lastQueuedPlaylist;
    menu.update({
      queueState: {
        status: 'queued',
        playlist: m.playlist,
        pos: m.pos,
        ranked: !!(PLAYLISTS[m.playlist] && PLAYLISTS[m.playlist].ranked)
      }
    });
  });

  net.on('matchFound', (m) => {
    // The room's welcome follows on this same socket; its handler owns the
    // flash-lingering hide.
    menu.update({
      queueState: { status: 'found', playlist: m.playlist, countdown: m.countdown }
    });
  });

  net.on('roomCode', (m) => {
    // privateCreate ack (arrives just before welcome, which also carries code).
    if (m && typeof m.code === 'string') lobby.setRoomCode(m.code);
  });

  net.on('profile', (m) => {
    // Ranked post-match push: MMR delta onto the FINAL board, profile into the menu.
    scoreboard.setMmrDelta(typeof m.mmrDelta === 'number' ? m.mmrDelta : null);
    menu.update({ profile: m.profile || null });
  });

  net.on('error', (m) => {
    // Menu-scope denial ({for, reason}): surface on the status chip (menu.js has
    // no general error line and is outside this change's file list).
    menuNoticeText = String((m && m.reason) || 'request failed');
    menuNoticeUntil = performance.now() / 1000 + MENU_NOTICE_S;
    if (m && (m.for === MSG.QUEUE || m.for === MSG.FREEPLAY ||
              m.for === MSG.PRIVATE_CREATE || m.for === MSG.PRIVATE_JOIN)) {
      menu.update({ queueState: null }); // optimistic overlay retracts
    }
  });

  net.on('snap', (snap) => {
    replay.onSnapshot(snap); // ring-buffers the decoded window for goal replays
    lastSnapAt = performance.now() / 1000;
    if (!lobbyPhase) lobbyPhase = 'started'; // reconnected mid-match: snaps are the only phase source
  });

  function scorerName(scorer) {
    if (scorer === undefined || scorer === null) return undefined;
    const byId = roster.get(scorer);
    return byId && byId.name ? byId.name : String(scorer);
  }

  // Host flag follows lobby broadcasts (host migration); welcome is the fallback.
  function isSelfHost() {
    const me = net.id !== null && net.id !== undefined ? roster.get(net.id) : null;
    return me && me.host !== undefined ? !!me.host : !!net.isHost;
  }

  // V2 §9 LEAVE: tear down the game VIEW only. The websocket stays connected,
  // the room keeps running; the lobby overlay comes back over the live arena.
  function leaveToLobby() {
    leftMatch = true;
    matchOver = false;
    goalsById.clear();
    hud.hideMatchEnd();
    endgame.hideAll();
    endgameInfo = null;
    pauseMenu.close();
    scoreboard.hide();
    lobby.show();
    syncUiMode();
  }

  // --- V5 §3: menu scope ------------------------------------------------------------
  // Single teardown for "we are (back) on the landing page": server session ack
  // (hello reply / leaveRoom) and the local no-socket fallback both land here.
  function enterMenuScope(m) {
    welcomed = false;
    social.show();
    sessionUp = sessionUp || !!m;
    lobbyPhase = '';
    leftMatch = false;
    matchOver = false;
    roomPlaylist = '';
    roomIsQueue = false;
    ownKey = ''; // next room re-binds prediction (maybeSetOwnBoat)
    goalsById.clear();
    roster.clear();
    net.token = null; // seat is gone — a later reconnect must land in the menu
    if (foundHideTimer !== null) {
      clearTimeout(foundHideTimer);
      foundHideTimer = null;
    }
    // An active goal replay would keep owning the camera — force its exit path
    // (public event API; update() restores camera + letterbox next frame).
    if (replay.active) replay.onEvent(REPLAY_EXIT_EVT);
    hud.hideMatchEnd();
    endgame.hideAll();
    endgameInfo = null;
    scoreboard.clearFinal();
    scoreboard.hide();
    pauseMenu.close();
    lobby.hide();
    lobby.setRoomCode(null);
    if (m) {
      // Server-restart hygiene: tokens are in-memory server-side, so a guest
      // reply while we hold a token means the token is dead — drop it.
      if (m.guest && net.authToken) {
        net.setAuthToken(null);
        writeStoredAuth(null);
      }
      menu.update({
        session: { connected: true, authed: !m.guest, name: m.name || '' },
        profile: m.profile || net.profile || null,
        queueState: null,
        authPending: false,
        googleClientId: m.googleClientId || null   // V8: null hides the Google button
      });
    } else {
      menu.update({ queueState: null });
    }
    menu.show();
    syncUiMode();
    // Deferred menu actions fire only on a REAL session ack — the local
    // no-socket flip must never launch a queue join into the void.
    if (m && pendingAfterSession) {
      const fn = pendingAfterSession;
      pendingAfterSession = null;
      fn();
    }
  }

  // Leave the current room for the main menu. Connected: the server's session
  // ack drives the UI flip (and destroys empty rooms). Disconnected: flip
  // locally — the cleared room token makes any reconnect land in the menu.
  function leaveRoomToMenu() {
    if (localPlay) { stopLocalFreeplay(); return; } // V9.8: local freeplay never held a room
    net.token = null;
    if (net.connected && welcomed) net.sendLeaveRoom();
    else enterMenuScope(null);
  }

  // Scoreboard FINAL → PLAY AGAIN: leave the room and re-queue the same
  // playlist on one socket (server processes leaveRoom → session → queued in
  // order, so the menu shows with the queue overlay already up).
  function playAgainFromFinal() {
    const pl = PLAYLISTS[roomPlaylist] ? roomPlaylist : lastQueuedPlaylist;
    if (!pl || !PLAYLISTS[pl] || !net.connected) {
      leaveRoomToMenu();
      return;
    }
    lastQueuedPlaylist = pl;
    net.token = null;
    if (welcomed) net.sendLeaveRoom();
    net.sendQueue(pl);
  }

  net.on('event', handleEvent);
  function handleEvent(evt) {
    const mag = (() => {
        if (evt.kind === 'goal' && evt.scorer != null) {
          const sp = roster.get(evt.scorer);
          evt.gx = sp && sp.style ? (sp.style.gx ?? 0) : 0;
        }
        if (evt.kind === 'freeplayGoal' && evt.scorer != null) {
          const sp = roster.get(evt.scorer);
          evt.gx = sp && sp.style ? (sp.style.gx ?? 0) : 0;
        }
        if (evt.kind === 'demo' && evt.victim != null) {
          // the victim's own equipped explosion sends them off
          const vp = roster.get(evt.victim);
          evt.gx = vp && vp.style ? (vp.style.gx ?? 0) : 0;
          if (evt.victim === net.id) demoRespawnUntil = performance.now() / 1000 + DEMO.respawnSeconds;
        }
        return effects.onEvent(evt);
      })() || 0;
    if (cfg.shake && mag > shakeMag) shakeMag = mag;
    audio.onEvent(evt); // horn/eruption/kickoff whoosh etc. (§8)
    if (evt.kind === 'goal') {
      const name = scorerName(evt.scorer);
      evt.scorerName = name || ''; // replay.js reads this for the scorer line
      // V9: the scorer's own player banner rides the GOAL splash (and, V9.5,
      // the bottom of the replay letterbox — same builder, fresh element).
      const card = playerBannerCardFor(evt.scorer);
      hud.showGoal(evt.team, name, card, evt); // evt carries clock + shot speed (V9.6)
      if (evt.scorer !== undefined && evt.scorer !== null) {
        goalsById.set(evt.scorer, (goalsById.get(evt.scorer) || 0) + 1);
      }
      // Crowd erupts: scoring team's banks jump for ~6 s (V2 §5).
      moodExcite = 1;
      moodTeam = typeof evt.team === 'string' || typeof evt.team === 'number' ? evt.team : null;
      moodTeamTimer = EXCITE_TEAM_HOLD;
    } else if (evt.kind === 'matchEnd') {
      matchOver = true;
      // V9.5: the podium IS the ending — banners/panels/final scoreboard retired.
      const win = evt.winner === undefined || evt.winner === null ? null
        : evt.winner === 1 || evt.winner === 'orange' ? 'orange' : 'blue';
      endgameInfo = { winner: win, score: evt.score, stats: Array.isArray(evt.stats) ? evt.stats : [] };
      endgame.showPodium(endgameInfo);
    } else if (evt.kind === 'stats') {
      if (endgameInfo) {
        endgame.showStats({
          stats: endgameInfo.stats,
          score: endgameInfo.score,
          seconds: typeof evt.seconds === 'number' ? evt.seconds : 45,
          mode: roomIsQueue || roomIsSolo ? 'queue' : 'private',
          isHost: isSelfHost(),
          playlistLabel: playlistLabel()
        });
      }
    } else if (evt.kind === 'endTimeout') {
      if (roomIsQueue || roomIsSolo) leaveRoomToMenu(); // server fallback: everyone home
    }
    replay.onEvent(evt); // after scorerName attach; also exits on kickoff/matchEnd
  }

  net.on('close', (info) => {
    lastCloseWillRetry = !!(info && info.willRetry);
    sessionUp = false; // next open re-hellos; session/welcome re-arms it
    menu.update({ session: { connected: false }, authPending: false });
  });

  // V9.5 podium lens: parked low in front of the winning team's kickoff line
  // (they face center, so they face the camera); losers sit behind the lens.
  // A whisper of drift keeps it cinematic without a cut.
  function placePodiumCamera(t) {
    const sign = endgameInfo && endgameInfo.winner === 'orange' ? 1 : -1;
    camera.position.set(
      Math.sin(t * 0.07) * 3.0,
      2.7 + Math.sin(t * 0.045) * 0.25,
      sign * 26
    );
    camera.lookAt(0, 1.6, sign * 50);
    camera.updateMatrixWorld();
  }

  // Winner banner cards projected under each winning hull (image-1 canon).
  const _podiumCards = [];
  function updatePodiumOverlay(w, hgt) {
    if (!endgameInfo || !endgame.podiumActive) return;
    const winner = endgameInfo.winner;
    let n = 0;
    for (const row of endgameInfo.stats) {
      if (winner && row.team !== winner) continue;
      const rig = boatRigs.get(row.id);
      if (!rig) continue;
      _v1.copy(rig.group.position);
      _v1.y -= 0.4; // plate hangs under the hull, like the podium pedestals
      _v1.project(camera);
      const entry = roster.get(row.id);
      const sp = entry || {};
      const tagIdx = sp.style ? (sp.style.tag ?? 0) : 0;
      let card = _podiumCards[n];
      if (!card) { card = {}; _podiumCards.push(card); }
      card.id = row.id;
      card.team = row.team;
      card.name = sp.name || row.name || 'Player';
      card.style = sp.style || null;
      card.tagText = tagIdx === 1 && sp.lv ? 'LEVEL ' + sp.lv
        : tagIdx === 2 && sp.est ? 'EST. ' + sp.est : null;
      card.visible = _v1.z > -1 && _v1.z < 1 && Math.abs(_v1.x) < 1.1 && Math.abs(_v1.y) < 1.1;
      card.x = (_v1.x * 0.5 + 0.5) * w;
      card.y = (-_v1.y * 0.5 + 0.5) * hgt + 34;
      n++;
    }
    _podiumCards.length = n;
    endgame.updatePodiumCards(_podiumCards);
  }

  // --- fixed 60 Hz accumulator --------------------------------------------------------
  let lastTick = -1;

  // Input ticks track the estimated server tick AT APPLICATION TIME: the packet
  // spends ~rtt/2 in flight before the server steps it, and env.t on both ends
  // samples the wave field from this tick — an unled stamp is a permanent buoyancy
  // phase bias. Strictly monotonic so the ring never collides (with a downward
  // re-anchor when the server's tick epoch restarts).
  function nextTick() {
    let t = Math.round((net.serverTime() + net.rttMs / 2000) * TICK_RATE);
    if (t <= lastTick) {
      if (t < lastTick - EPOCH_RESET_TICKS) lastTick = t - 1; // server restarted
      t = lastTick + 1;
    }
    lastTick = t;
    return t;
  }

  function fixedStep() {
    if (localPlay) {
      // Local freeplay: sample → feed the in-browser sim → tick → 30 Hz snapshots
      // and events flow through the IDENTICAL pipeline a server room uses.
      const sampled = predictor.sampleInput(inputTap, localPlay.tickCount + 1);
      localPlay.setInput(sampled.input, sampled.seq);
      localPlay.step();
      if (localPlay.tickCount % 2 === 0) {
        const snap = localPlay.snapshot();
        if (snap) predictor.onSnapshot(snap);
      }
      for (const evt of localPlay.drainEvents()) handleEvent(evt);
      if (welcomed) predictor.predictTick(DT);
      else predictor.wake.step(DT);
      return;
    }
    const sampled = predictor.sampleInput(inputTap, nextTick());
    if (net.connected && ownKey) net.sendInput(sampled.input, sampled.seq, sampled.tick);
    if (welcomed) predictor.predictTick(DT); // also advances the local wake field
    // Menu scope (V5): predictTick is idle, but the field must keep stepping or
    // the previous room's residual wake freezes on the menu water. Pure decay —
    // no deposits happen without a predicted boat.
    else predictor.wake.step(DT);
  }

  // --- HUD ---------------------------------------------------------------------------
  const hudFrame = {
    boost: 0,
    speed: 0,
    supersonic: false,
    hasFlip: false,
    score: null,
    clock: 0,
    phase: '',
    count: 0,
    pingMs: 0
  };
  const tagPool = [];
  const tags = [];

  function tagAt(i) {
    let t = tagPool[i];
    if (!t) {
      t = { name: '', team: 0, screenX: 0, screenY: 0, visible: false };
      tagPool[i] = t;
    }
    return t;
  }

  function updateHud(res, now, replayOwns) {
    const h = res.hud;
    const own = res.own;
    const flags = own ? own.flags : 0;
    hudFrame.boost = own ? own.boost : 0;
    // V9.5: speed readout retired (hudFrame.speed no longer displayed)
    hudFrame.supersonic = own ? !!own.supersonic : false;
    hudFrame.hasFlip = (flags & BOAT_FLAGS.HAS_FLIP) !== 0;
    hudFrame.score = h.score;
    hudFrame.clock = h.clock;
    hudFrame.phase = h.phase;
    hudFrame.count = h.count;
    hudFrame.pingMs = h.ping;
    hud.update(hudFrame);

    // Name tags: remote boats projected to CSS pixels. Camera matrices are current —
    // updateCamera ran just before this. During a replay the rigs ride the replay
    // timeline, not res.remotes, so tags would float over nothing — hide them.
    // Menu scope: no rigs exist, same suppression.
    const w = renderer.domElement.clientWidth || window.innerWidth;
    const hgt = renderer.domElement.clientHeight || window.innerHeight;
    updatePodiumOverlay(w, hgt);
    const remotes = replayOwns || !welcomed || podiumOwns ? EMPTY_REMOTES : res.remotes;
    let n = 0;
    for (let i = 0; i < remotes.length; i++) {
      const r = remotes[i];
      const rig = boatRigs.get(r.id);
      if (!rig) continue;
      const tag = tagAt(n);
      // V3 (John): the tag anchor is the boat's rendered WORLD position plus a
      // pure world +Y offset — never rotated with the hull — so an upside-down
      // boat still shows its tag above the underside. userData.nameAnchor
      // stays on the rigs for effects; tags no longer read it.
      _v1.copy(rig.group.position);
      _v1.y += (BOATS[r.type] || BOATS.jetski).hitbox[2] * 0.5 + TAG_CLEARANCE;
      _v1.project(camera);
      const entry = roster.get(r.id);
      tag.name = entry && entry.name ? entry.name : 'Player';
      tag.team = teamIndex(r.team);
      tag.visible = _v1.z > -1 && _v1.z < 1 && Math.abs(_v1.x) < 1.05 && Math.abs(_v1.y) < 1.05;
      tag.screenX = (_v1.x * 0.5 + 0.5) * w;
      tag.screenY = (-_v1.y * 0.5 + 0.5) * hgt;
      tags[n++] = tag;
    }
    tags.length = n;
    hud.updateNameTags(tags);

    setHint(
      welcomed && !localPlay && now - lastSnapAt > WAITING_AFTER_S
        ? 'waiting for server…'
        : mode === 'game' && !res.own
          ? 'spectating'
          : ''
    );
  }

  // --- scoreboard ------------------------------------------------------------------------
  const sbData = { players: [], score: null };

  function sbRow(e, id) {
    let row = e._row;
    if (!row) {
      row = e._row = { name: '', team: 0, goals: 0, saves: 0, touches: 0, ping: 0, self: false, bot: false };
    }
    row.name = e.name || 'Player';
    row.team = teamIndex(e.team);
    row.goals = goalsById.get(id) || 0;
    // Own ping is measured client-side (fresher); remotes use the server-measured
    // RTT from the lobby payload (X3). null (bots/unmeasured) renders as '—'
    // instead of a fake green 0.
    row.ping = id === net.id
      ? Math.round(net.rttMs)
      : Number.isFinite(e.ping) ? Math.round(e.ping) : null;
    row.self = id === net.id;
    row.bot = !!e.bot;
    return row;
  }

  function pushSbRow(e, id) {
    sbData.players.push(sbRow(e, id));
  }

  function updateScoreboard(res) {
    // V5 FINAL board is event-driven (matchEnd handler) and frozen at the final
    // score/rows — the room's post-match auto-return to lobby phase must not
    // retint it with reset 0–0 hud state. Cleared via clearFinal on room exit.
    if (scoreboard.final) return;
    const want = mode === 'game' && uiBits.scoreboardHeld && !endgame.boardActive && !roomIsSolo; // V9.5: no scoreboard in freeplay
    if (want) {
      sbData.players.length = 0;
      roster.forEach(pushSbRow);
      sbData.score = res.hud.score;
    }
    scoreboard.setVisible(want, want ? sbData : undefined);
  }

  // --- UI mode -----------------------------------------------------------------------------
  // V5: 'menu' = no room (landing page, includes pre-connect); queue rooms are
  // always 'game' (no room-lobby UI — and the post-match auto-return to lobby
  // phase must keep the FINAL board up); private/freeplay keep the V2 split.
  function syncUiMode() {
    const m = !welcomed ? 'menu'
      : roomIsQueue || roomIsSolo ? 'game'
      : leftMatch || lobbyPhase === 'lobby' || lobbyPhase === '' ? 'lobby' : 'game';
    if (m === mode) return;
    mode = m;
    hud.setVisible(m === 'game');
    chat.setVisible(m !== 'menu'); // V9.1: chat lives in rooms (match + room lobby)
    touch?.setVisible(m === 'game'); // V9.8: joystick+buttons only on the water
    pauseMenu.setInMatch(m === 'game'); // V9.2: menu/lobby scope = options, no LEAVE MATCH
    if (m === 'game') goalsById.clear(); // fresh match, fresh tallies
    // The lobby overlay shows/hides itself from lobby.update(phase); the menu
    // overlay is driven by the session/welcome handlers.
  }

  let demoRespawnUntil = 0; // wall-clock end of own demo respawn (chip countdown)

  function updateChip(now) {
    if (demoRespawnUntil > now) {
      setChip(`DEMOLISHED — respawn in ${Math.ceil(demoRespawnUntil - now)}`);
      return;
    }
    if (menuNoticeText && now < menuNoticeUntil) {
      setChip(menuNoticeText); // server menu denial (bad code, server full…)
    } else if (!net.connected) {
      setChip(everConnected ? (lastCloseWillRetry ? 'reconnecting…' : 'connection lost') : 'connecting…');
    } else if (!sessionUp && !welcomed) {
      setChip('joining…'); // hello in flight
    } else if (welcomed && now - lastSnapAt > WAITING_AFTER_S && mode === 'lobby') {
      setChip('waiting for server…'); // in-game the HUD hint covers this
    } else {
      setChip('');
    }
  }

  // --- camera --------------------------------------------------------------------------------
  let orbitAngle = Math.PI;
  let camInit = false;
  let fovKick = 0;

  // V2 §9 FOV kicks: supersonic widens the lens +6° (150 ms in / 400 ms out),
  // boosting +3°; replay and lobby excluded; base FOV lives in settings.
  function updateFov(dt, res, replayOwns) {
    let target = 0;
    if (!replayOwns && mode === 'game' && res.own) {
      const flags = res.own.flags | 0;
      if (flags & BOAT_FLAGS.SUPERSONIC) target = FOV_KICK_SUPER;
      else if (flags & BOAT_FLAGS.BOOSTING) target = FOV_KICK_BOOST;
    }
    if (fovKick < target) {
      fovKick += FOV_KICK_IN_RATE * dt;
      if (fovKick > target) fovKick = target;
    } else if (fovKick > target) {
      fovKick -= FOV_KICK_OUT_RATE * dt;
      if (fovKick < target) fovKick = target;
    }
    const want = cfg.fov + fovKick;
    if (camera.fov !== want) {
      camera.fov = want;
      camera.updateProjectionMatrix();
      // Particle sprite sizes are projected with the same perspective factor.
      effects.setPixelScale(renderer.domElement.clientHeight || window.innerHeight, want);
    }
  }

  function updateCamera(dt, res) {
    const own = res.own;
    let posSmooth;
    if (!own || mode !== 'game') {
      // Lobby / spectate: slow orbit around the arena.
      orbitAngle += CAM_ORBIT_RATE * dt;
      _v1.set(
        Math.cos(orbitAngle) * CAM_ORBIT_RADIUS,
        CAM_ORBIT_HEIGHT,
        Math.sin(orbitAngle) * CAM_ORBIT_RADIUS
      );
      _v2.set(0, 2.5, 0);
      posSmooth = CAM_ORBIT_SMOOTH;
    } else {
      const stats = BOATS[ownType] || BOATS.jetski;
      const len = stats.hitbox[0];
      const dist = 5.5 + len * 1.8; // bigger hulls sit further back
      const height = 2.2 + len * 0.65;
      _fwd.set(0, 0, 1).applyQuaternion(own.quat);

      if (ballcam) {
        // RL ballcam: camera on the ball→boat axis, extended behind the boat, eyes
        // on the ball so the boat always frames it.
        _axis.copy(own.pos).sub(res.ball.pos);
        const al = _axis.length();
        if (al < 1e-3) _axis.copy(_fwd).negate();
        else _axis.multiplyScalar(1 / al);
        _axis.y = clamp(_axis.y, -0.15, 0.5); // keep the horizon readable
        _axis.normalize();
        _v1.copy(own.pos).addScaledVector(_axis, dist);
        _v1.y += height * 0.6;
        _v2.copy(res.ball.pos);
        posSmooth = CAM_POS_SMOOTH_BALLCAM;
      } else {
        // Free cam: behind the boat's heading, holding the last good yaw through
        // aerials (a vertical boat has no horizontal forward to sit behind).
        _fwd.y = 0;
        const fl = _fwd.length();
        if (fl > 0.2) {
          _fwd.multiplyScalar(1 / fl);
          _lastCamDir.copy(_fwd);
        } else {
          _fwd.copy(own.vel);
          _fwd.y = 0;
          const vl = _fwd.length();
          if (vl > 1) {
            _fwd.multiplyScalar(1 / vl);
            _lastCamDir.copy(_fwd);
          } else {
            _fwd.copy(_lastCamDir);
          }
        }
        _v1.copy(own.pos).addScaledVector(_fwd, -dist);
        _v1.y = own.pos.y + height;
        _v2.copy(own.pos).addScaledVector(_fwd, 6);
        _v2.y = own.pos.y + 1.8;
        posSmooth = CAM_POS_SMOOTH;
      }
      if (_v1.y < CAM_MIN_Y) _v1.y = CAM_MIN_Y;
    }

    if (!camInit || _camPos.distanceToSquared(_v1) > CAM_SNAP_DIST_SQ) {
      camInit = true;
      _camPos.copy(_v1);
      _look.copy(_v2);
      _camVel.set(0, 0, 0);
      _lookVel.set(0, 0, 0);
    } else {
      smoothDamp3(_camPos, _v1, _camVel, posSmooth, dt);
      smoothDamp3(_look, _v2, _lookVel, CAM_LOOK_SMOOTH, dt);
    }

    if (shakeMag > 1e-3) {
      shakeMag *= Math.exp(-SHAKE_DECAY * dt);
      _shake.set(Math.random() * 2 - 1, (Math.random() * 2 - 1) * 0.6, Math.random() * 2 - 1)
        .multiplyScalar(shakeMag * 0.35);
    } else {
      shakeMag = 0;
      _shake.set(0, 0, 0);
    }

    camera.position.copy(_camPos).add(_shake);
    camera.lookAt(_look);
    camera.updateMatrixWorld();
  }

  // --- resize ------------------------------------------------------------------------------
  function onResize() {
    applyMobileStage(); // V9.8: 16:9 letterbox first — the sizes below read #app
    // The canvas container is the source of truth (V2 §9); window is the fallback.
    const w = appEl.clientWidth || window.innerWidth;
    const h = appEl.clientHeight || window.innerHeight;
    renderer.setSize(w, h);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    if (composer) {
      composer.setPixelRatio(renderer.getPixelRatio());
      composer.setSize(w, h);
    }
    effects.setPixelScale(h, camera.fov);
    if (menuScene) menuScene.onResize(w, h);
  }
  window.addEventListener('resize', onResize);
  // ResizeObserver catches container-only resizes (dev tools, split views) that
  // never fire window.resize; the window listener stays as a belt-and-braces path.
  if (typeof ResizeObserver !== 'undefined') {
    new ResizeObserver(onResize).observe(appEl);
  }

  // --- render loop -----------------------------------------------------------------------------
  let acc = 0;
  let lastNow = 0;

  function worldTime(now) {
    if (localPlay) return localPlay.tickCount * DT; // V9.8: the local sim owns the clock
    // Visuals ride the estimated server clock the moment it exists: buoyancy sampled
    // those wave phases, so water and hulls must agree or boats hover/clip.
    const st = net.serverTime();
    return st > 0 ? st : now;
  }

  // --- crowd mood (V2 §5) — envelope for arena.update's `mood` argument ----------
  function updateMood(dt, res) {
    moodExcite *= Math.exp(-dt / EXCITE_TAU);
    if (moodExcite < 1e-3) moodExcite = 0;
    if (moodTeamTimer > 0) {
      moodTeamTimer -= dt;
      if (moodTeamTimer <= 0) moodTeam = null;
    }

    // Small pop on ball touches: a one-frame Δv spike is the cheapest reliable
    // touch signal the client has (there is no touch event on the wire). Gated
    // to 'play' so kickoff resets / goal freezes never read as touches.
    const bv = res.ball.vel;
    if (ballVelInit && res.hud.phase === 'play') {
      const dvx = bv.x - _prevBallVel.x;
      const dvy = bv.y - _prevBallVel.y;
      const dvz = bv.z - _prevBallVel.z;
      if (dvx * dvx + dvy * dvy + dvz * dvz > TOUCH_DV * TOUCH_DV && moodExcite < EXCITE_TOUCH_POP) {
        moodExcite = EXCITE_TOUCH_POP;
      }
    }
    _prevBallVel.copy(bv);
    ballVelInit = true;

    // Occasional traveling stadium wave while play is quiet.
    if (waveRunTimer > 0) {
      waveRunTimer -= dt;
    } else if (mode === 'game' && res.hud.phase === 'play' && moodExcite < 0.15) {
      waveGapTimer -= dt;
      if (waveGapTimer <= 0) {
        waveRunTimer = WAVE_DURATION;
        waveGapTimer = WAVE_GAP_MIN + Math.random() * (WAVE_GAP_MAX - WAVE_GAP_MIN);
      }
    }

    mood.excite = moodExcite;
    mood.team = moodTeam;
    mood.wave = waveRunTimer > 0 && moodExcite < 0.3 ? 1 : 0;
    mood.score = res.hud.score;
    mood.clock = res.hud.clock;
  }

  // --- wall splash probes (V2 §5) --------------------------------------------------
  // 8 fixed points along the glass; when the total surface (ambient + wake)
  // crests past the threshold, a foam burst slaps the wall. Per-probe cooldown.
  const probeCooldown = new Float32Array(WALL_PROBES.length);

  function updateWallSplashes(dt, t) {
    for (let i = 0; i < WALL_PROBES.length; i++) {
      if (probeCooldown[i] > 0) {
        probeCooldown[i] -= dt;
        continue;
      }
      const px = WALL_PROBES[i][0];
      const pz = WALL_PROBES[i][1];
      const h = waves.height(px, pz, t) + frameWake.sample(px, pz);
      if (h > WALL_SPLASH_THRESH) {
        _v1.set(px, h, pz);
        effects.splashAt(_v1, Math.min(0.3 + (h - WALL_SPLASH_THRESH) * 2.2, 2));
        probeCooldown[i] = WALL_SPLASH_COOLDOWN + Math.random() * 0.4;
      }
    }
  }

  function renderFrame(dt, now) {
    const res = predictor.renderStates(
      localPlay ? localPlay.tickCount * DT : (welcomed ? net.serverTime() : 0), acc);

    // Wave-field swaps (welcome seed / lobby intensity change) rebuild the mesh.
    if (predictor.waves !== waves) {
      waves = predictor.waves;
      buildWater();
    }

    const t = worldTime(now);
    frameT = t;

    // Rematch kicked off while we sat out after LEAVE (over → countdown): rejoin
    // the game view. Mid-match goal countdowns never match — those need prior 'over'.
    if (leftMatch && prevHudPhase === 'over' && res.hud.phase === 'countdown') leftMatch = false;
    prevHudPhase = res.hud.phase;

    // Goal replay (V2 §7): while active it owns the camera AND the rendered world.
    const replayOwns = replay.update(dt, camera);

    // V4 true replay water: while the replay owns the frame (and restored a
    // wake capture) every surface consumer this frame renders the re-simulated
    // goal-window field. The live field keeps stepping in fixedStep untouched;
    // the getter goes null on exit, swapping everything back in one frame.
    frameWake = replay.wakeField || predictor.wake;

    // Boats: create/update/destroy by id — live prediction, the replay
    // timeline, or (menu scope) nothing: stale predictor states never render.
    frameStamp++;
    ballMesh.visible = (welcomed || replayOwns) && (replayOwns || res.hud.phase !== 'goal');
    if (!welcomed && !replayOwns) {
      sweepRigs(); // nothing upserted → every rig retires
      menuStates.ball = res.ball;
      menuStates.hud = res.hud;
    } else if (replayOwns) {
      const rf = replay.frame;
      replayRemotes.length = 0;
      for (let i = 0; i < rf.boatCount; i++) {
        const b = rf.boats[i];
        const entry = roster.get(b.id);
        upsertRig(
          b.id,
          entry ? entry.boat : b.id === net.id ? ownType : 'jetski',
          entry ? entry.team : 0,
          b
        );
        replayRemotes.push(b); // effects track replayed hulls (spray/trails/splashes)
      }
      sweepRigs();
      ballMesh.visible = rf.hasBall; // V7.7: post-goal replay frames have no ball
      if (rf.hasBall) {
        ballMesh.update(rf.ball, dt); // verbatim state y — update() never smooths it
        ballSquashLift(t);
      }
      replayStates.ball = rf.ball;
      replayStates.hud = res.hud;
      shakeMag = 0; // replay cam is shake-free; nothing carries into the return cut
    } else {
      if (res.own && net.id !== null && net.id !== undefined) {
        upsertRig(net.id, ownType, ownTeam, res.own);
      }
      const remotes = res.remotes;
      for (let i = 0; i < remotes.length; i++) {
        const r = remotes[i];
        upsertRig(r.id, r.type, r.team, r);
      }
      sweepRigs();
      ballMesh.update(res.ball, dt); // verbatim state y — update() never smooths it
      ballSquashLift(t);
    }

    updateMood(dt, res);
    // V9.7 (John): no boost pads on the podium/stats screens
    arena.update(t, welcomed && !podiumOwns ? res.padMask : 0, mood, waves, frameWake);
    water.update(t, frameWake, sky.sunDir);
    sky.update(t);
    effects.update(dt, replayOwns ? replayStates : welcomed ? res : menuStates, boatGroups);
    updateWallSplashes(dt, t);

    // UI-only input bits (latched in the fixed loop, consumed here). Ballcam
    // still toggles during a replay (applies on return); menu always works.
    if (uiBits.ballcamPressed) {
      uiBits.ballcamPressed = false;
      ballcam = !ballcam;
    }
    if (uiBits.menuPressed) {
      uiBits.menuPressed = false;
      pauseMenu.toggle();
    }

    updateFov(dt, res, replayOwns);
    podiumOwns = !replayOwns && endgameInfo !== null &&
      (res.hud.phase === 'over' || res.hud.phase === 'stats');
    if (podiumOwns) placePodiumCamera(t);
    else if (!replayOwns) updateCamera(dt, res); // replay placed the camera already
    ambient.update(dt, t, camera); // after camera settles — motes wrap around it
    syncUiMode();
    updateHud(res, now, replayOwns);
    updateScoreboard(res);
    input.setPadUiCapture(padnav.update(now * 1000)); // V9.4: menus own the pad while up
    updateChip(now);
    audio.update(
      dt,
      welcomed ? res : menuStates, // menu scope: engine/spray sources idle out
      welcomed && res.own ? res.own.flags : 0,
      camera.position
    );

    // Ball ↔ water splash visuals (John): a landing throws spray; skips skitter.
    if (welcomed && res.ball) {
      const bp = res.ball.pos, bv = res.ball.vel;
      const surfB = waves.height(bp.x, bp.z, frameT) + frameWake.sample(bp.x, bp.z);
      const nearSurf = bp.y - BALL.radius < surfB + 0.5;
      if (nearSurf && ballPrevVy < -3 && bv.y > ballPrevVy + 2) {
        const impact = -ballPrevVy;
        effects.splashAt?.(_ballSplashV.set(bp.x, surfB, bp.z), Math.min(1.8, impact * 0.12));
      }
      ballPrevVy = bv.y;

      // Wall-hit hexfield flare (V7): a horizontal velocity reversal near the
      // glass means the ball banked off it — light the lattice at the spot.
      const nearWallX = ARENA.halfWidth - Math.abs(bp.x) < BALL.radius + 1.6;
      const nearWallZ = ARENA.halfLength - Math.abs(bp.z) < BALL.radius + 1.6;
      const flippedX = nearWallX && ballPrevVh.x * bv.x < 0 && Math.abs(ballPrevVh.x) > 4;
      const flippedZ = nearWallZ && ballPrevVh.z * bv.z < 0 && Math.abs(ballPrevVh.z) > 4;
      if (flippedX || flippedZ) {
        const wx = flippedX ? Math.sign(bp.x) * ARENA.halfWidth : bp.x;
        const wz = flippedZ ? Math.sign(bp.z) * ARENA.halfLength : bp.z;
        arena.wallImpact?.(wx, Math.max(bp.y, 1), wz);
      }
      ballPrevVh.x = bv.x;
      ballPrevVh.z = bv.z;
    }
    // debug handle for visual verification (screenshot tooling stages flares)
    if (!window.rwDbg) window.rwDbg = {
      wallImpact: (x, y, z) => arena.wallImpact?.(x, y, z),
      demoFx: (x, y, z) => effects.onEvent({ kind: 'demo', pos: { x, y, z }, victimTeam: 'orange', gx: 0, victim: '-' })
    };

    if (!welcomed) {
      // Menu scope renders the garage scene (V6 §1); the arena scene idles.
      // The menu is cheap — render it at full device resolution so hulls are
      // crisp (the in-game tier cap made lobby boats read blurry — John).
      const menuPr = Math.min(window.devicePixelRatio || 1, 2);
      if (renderer.getPixelRatio() !== menuPr) { menuPrOverride = true; renderer.setPixelRatio(menuPr); }
      const ms = ensureMenuScene();
      ms.update(dt);
      renderer.render(ms.scene, ms.camera);
    } else if (composer) {
      if (menuPrOverride) { menuPrOverride = false; applyQuality(false); } // back to tier ratio
      composer.render();
    }
    else {
      if (menuPrOverride) { menuPrOverride = false; applyQuality(false); }
      renderer.render(scene, camera);
    }
  }

  function animate(nowMs) {
    requestAnimationFrame(animate);
    const busyStart = performance.now(); // governor up-rule input (headroom probe)
    const now = nowMs * 0.001;
    if (lastNow === 0) lastNow = now;
    let dt = now - lastNow;
    lastNow = now;
    if (dt > 0.25) dt = 0.25; // tab was hidden — swallow the gap
    acc += dt;
    let steps = 0;
    while (acc >= DT && steps < MAX_CATCHUP_STEPS) {
      fixedStep();
      acc -= DT;
      steps++;
    }
    if (acc > DT) acc = DT; // hit the catch-up cap: shed backlog instead of spiraling
    renderFrame(dt, now);
    // V5 §1: rolling frame-time window drives the tier (wall dt down, busy up).
    governFrame(dt, (performance.now() - busyStart) / 1000);
    updatePerf(dt);
  }

  // --- go ------------------------------------------------------------------------------------
  net.setStyle(playerStyle);   // V6 §2: loadout rides hello
  audio.setEngineVoice?.(STYLE.engines[playerStyle.eng]);
  const storedAuth = readStoredAuth();
  if (storedAuth) net.setAuthToken(storedAuth); // rides hello as `auth` (V5 accounts)
  connectNet();
  requestAnimationFrame(animate);
}

// Import-safe in plain Node (smoke tests); the game only boots in a browser.
if (typeof window !== 'undefined') boot();
