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
  PCFSoftShadowMap,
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

import { ARENA, BALL, BOATS, BUOY, DT, TEAMS, TEAM_COLORS, TICK_RATE } from '../../shared/constants.js';
import { BOAT_FLAGS } from '../../shared/protocol.js';
import { NetClient } from './net.js';
import { Predictor } from './prediction.js';
import { InputManager } from './input.js';
import { settings, createPauseMenu } from './ui/settings.js';
import { createLobby } from './ui/lobby.js';
import { HUD } from './ui/hud.js';
import { Scoreboard } from './ui/scoreboard.js';
import { createEffects } from './effects/effects.js';
import { createWater } from './rendering/water.js';
import { createSky } from './rendering/sky.js';
import { createBoatMesh } from './rendering/boats.js';
import { createBallMesh } from './rendering/ball.js';
import { createArena } from './rendering/arena.js';
import { createAmbient } from './rendering/ambient.js';
import { createReplay } from './replay.js';
import { createAudio } from './audio.js';

// ---------------------------------------------------------------------------
// Quality presets (DESIGN §9). Keys match settings.js QUALITY_LEVELS; water.js
// derives its grid (96/160/224) and effects.js its particle multiplier from the
// same preset string.
// ---------------------------------------------------------------------------

const QUALITY = Object.freeze({
  low: { antialias: false, pixelRatioCap: 1, shadowMapSize: 0, bloom: false },
  med: { antialias: true, pixelRatioCap: 1.5, shadowMapSize: 1024, bloom: true },
  high: { antialias: true, pixelRatioCap: 2, shadowMapSize: 2048, bloom: true }
});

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
  const cfg = { quality: 'med', fov: 75, shake: true, colorblind: false };
  function readSettings() {
    const q = settings.get('quality');
    cfg.quality = QUALITY[q] ? q : 'med';
    cfg.fov = clamp(Number(settings.get('fov')) || 75, 55, 115);
    cfg.shake = settings.get('cameraShake') !== false;
    cfg.colorblind = !!settings.get('colorblind');
  }
  readSettings();

  // --- renderer / scene / camera ----------------------------------------
  const bootQ = QUALITY[cfg.quality];
  const renderer = new WebGLRenderer({
    antialias: bootQ.antialias, // fixed at boot; a later preset change keeps the boot AA
    powerPreference: 'high-performance'
  });
  renderer.toneMapping = ACESFilmicToneMapping;
  renderer.outputColorSpace = SRGBColorSpace;
  renderer.shadowMap.enabled = bootQ.shadowMapSize > 0;
  renderer.shadowMap.type = PCFSoftShadowMap;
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
    water = createWater(waves, cfg.quality);
    scene.add(water.mesh);
    if (Array.isArray(water.extraMeshes)) {
      for (let i = 0; i < water.extraMeshes.length; i++) scene.add(water.extraMeshes[i]);
    }
  }
  buildWater();

  let arena = createArena(cfg.quality);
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

  let effects = createEffects(scene, cfg.quality);
  effects.setPixelScale(window.innerHeight, cfg.fov);
  effects.setSunDir(sky.sunDir); // spray rim tint tracks the actual sun (E1 API)

  let ambient = createAmbient(scene, cfg.quality); // gulls / mist / motes (§10)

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
  let playerBoat = 'jetski';

  let welcomed = false;
  let everConnected = false;
  let lastCloseWillRetry = false;
  let lobbyPhase = ''; // room-level phase from lobby msgs; 'lobby' = pre-start
  let mode = 'connecting'; // 'connecting' | 'lobby' | 'game'
  let matchOver = false;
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
  const scoreboard = new Scoreboard(uiRoot);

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
    }
  });
  // Reused wrapper so effects can track boats/splashes during replay playback
  // (renderStates shape: effects only reads own/remotes).
  const replayRemotes = [];
  const replayStates = { own: null, remotes: replayRemotes, ball: null, padMask: 0, hud: null };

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
    onJoinPrefs: (prefs) => {
      if (prefs.name) playerName = prefs.name;
      if (prefs.boat && BOATS[prefs.boat]) playerBoat = prefs.boat;
      if (net.connected) {
        // Boat/team ride the config message; a name change only lands on the next
        // hello (protocol has no rename), which reconnect covers if we ever drop.
        const c = {};
        if (prefs.boat && BOATS[prefs.boat]) c.boat = prefs.boat;
        if (prefs.team !== null && prefs.team !== undefined) c.team = prefs.team;
        if (c.boat !== undefined || c.team !== undefined) net.sendConfig(c);
      } else {
        net.connect({ name: playerName, boat: playerBoat });
      }
    }
  });

  const pauseMenu = createPauseMenu({
    root: uiRoot,
    inputManager: input,
    onResume: () => {},
    onLeave: () => {
      // V2 §9: clean SPA transition back to the lobby overlay — the websocket
      // (and reconnect token) stay alive; NO location.reload().
      leaveToLobby();
    }
  });

  // Connection status chip: main.js owns connecting/waiting states (DESIGN §9);
  // the HUD owns in-game ping display.
  const chip = document.createElement('div');
  chip.id = 'rw-status';
  chip.style.cssText =
    'position:absolute;left:12px;bottom:12px;padding:6px 10px;border-radius:6px;' +
    'background:rgba(4,19,28,0.78);color:#9fc3d8;font:12px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace;' +
    'letter-spacing:0.04em;pointer-events:none;display:none;z-index:40;';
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
    rig.stamp = frameStamp;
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
      rig.group.position.y += dy;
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
    if (!QUALITY[cfg.quality].bloom) return;
    renderer.getSize(_size2);
    const pr = renderer.getPixelRatio();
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
    effects = createEffects(scene, cfg.quality);
    effects.setPixelScale(window.innerHeight, camera.fov); // camera.fov includes any live kick
    effects.setSunDir(sky.sunDir);
  }

  function rebuildAmbient() {
    ambient.dispose(); // removes its own group from the scene
    ambient = createAmbient(scene, cfg.quality);
  }

  function rebuildArena() {
    scene.remove(arena.group);
    disposeObject3D(arena.group);
    arena = createArena(cfg.quality); // crowd count follows the preset (L2)
    scene.add(arena.group);
    applyArenaPalette();
  }

  function applyQuality(rebuildWorld) {
    const q = QUALITY[cfg.quality];
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, q.pixelRatioCap));
    const wantShadows = q.shadowMapSize > 0;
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
  applyQuality(false); // water/effects were just built for this preset; sun + composer weren't

  settings.subscribe((key) => {
    readSettings();
    if (key === 'quality') applyQuality(true);
    if (key === 'colorblind') applyArenaPalette(); // goal trim/flags/crowd banks (L2)
    // colorblind → boat rigs rebuild lazily via their palette key; fov/shake apply per frame
  });

  // --- net wiring -----------------------------------------------------------------------
  net.on('welcome', (w) => {
    welcomed = true;
    everConnected = true;
    // Ball skin follows the room's mode (V4); the predictor's own welcome
    // handler picks up the matching physics params. setMode normalizes
    // unknown/absent modes to DEFAULT_BALL_MODE — same coercion as prediction.
    ballMesh.setMode(w.settings ? w.settings.ballMode : undefined);
    if (w.lobby) {
      if (Array.isArray(w.lobby.players)) applyPlayers(w.lobby.players);
      if (typeof w.lobby.phase === 'string') lobbyPhase = w.lobby.phase;
      else if (!lobbyPhase) lobbyPhase = 'lobby';
      lobby.update(w.lobby);
    } else if (!lobbyPhase) {
      lobbyPhase = 'lobby';
    }
    lobby.setSelf(w.id);
    maybeSetOwnBoat();
    // Predictor rebuilds its wave field from waveSeed/settings on this same event;
    // the water mesh follows via the identity check in the render loop.
  });

  net.on('lobby', (msg) => {
    if (Array.isArray(msg.players)) applyPlayers(msg.players);
    // Host flipped the Ball setting (V4): reskin live. Settings-less lobby
    // rebroadcasts (X3 ping refreshes) leave the current mode alone.
    if (msg.settings) ballMesh.setMode(msg.settings.ballMode);
    if (typeof msg.phase === 'string') lobbyPhase = msg.phase;
    // 'lobby' = back to warmup; any other phase while matchOver = an instant
    // rematch ('over' → 'countdown' never passes through 'lobby') — either way the
    // previous match is done: drop its end screen and its goal tallies.
    if (lobbyPhase === 'lobby' || (matchOver && lobbyPhase !== 'over')) {
      matchOver = false;
      goalsById.clear();
      hud.hideMatchEnd();
    }
    if (lobbyPhase === 'lobby') leftMatch = false; // genuine lobby: SPA leave reconciled
    if (matchOver) hud.setMatchEndHost(isSelfHost()); // host may have migrated mid-over
    maybeSetOwnBoat();
    lobby.update(msg);
    // X3 rebroadcasts lobby (ping refresh) with non-'lobby' phases, which makes
    // update() auto-hide the overlay — re-show it while the user has left.
    if (leftMatch) lobby.show();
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
    pauseMenu.close();
    scoreboard.hide();
    lobby.show();
    syncUiMode();
  }

  net.on('event', (evt) => {
    const mag = effects.onEvent(evt) || 0;
    if (cfg.shake && mag > shakeMag) shakeMag = mag;
    audio.onEvent(evt); // horn/eruption/kickoff whoosh etc. (§8)
    if (evt.kind === 'goal') {
      const name = scorerName(evt.scorer);
      evt.scorerName = name || ''; // replay.js reads this for the scorer line
      hud.showGoal(evt.team, name);
      if (evt.scorer !== undefined && evt.scorer !== null) {
        goalsById.set(evt.scorer, (goalsById.get(evt.scorer) || 0) + 1);
      }
      // Crowd erupts: scoring team's banks jump for ~6 s (V2 §5).
      moodExcite = 1;
      moodTeam = typeof evt.team === 'string' || typeof evt.team === 'number' ? evt.team : null;
      moodTeamTimer = EXCITE_TEAM_HOLD;
    } else if (evt.kind === 'matchEnd') {
      matchOver = true;
      hud.showMatchEnd(evt.winner, evt.score, {
        isHost: isSelfHost(),
        onRematch: () => net.sendStart(), // over-window start = instant rematch (X3)
        onLeave: leaveToLobby
      });
    }
    replay.onEvent(evt); // after scorerName attach; also exits on kickoff/matchEnd
  });

  net.on('close', (info) => {
    lastCloseWillRetry = !!(info && info.willRetry);
  });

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
    const sampled = predictor.sampleInput(inputTap, nextTick());
    if (net.connected && ownKey) net.sendInput(sampled.input, sampled.seq, sampled.tick);
    if (welcomed) predictor.predictTick(DT); // also advances the local wake field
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
    hudFrame.speed = own ? own.vel.length() : 0;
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
    const w = renderer.domElement.clientWidth || window.innerWidth;
    const hgt = renderer.domElement.clientHeight || window.innerHeight;
    const remotes = replayOwns ? EMPTY_REMOTES : res.remotes;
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
      welcomed && now - lastSnapAt > WAITING_AFTER_S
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
    const want = mode === 'game' && (uiBits.scoreboardHeld || matchOver || res.hud.phase === 'over');
    if (want) {
      sbData.players.length = 0;
      roster.forEach(pushSbRow);
      sbData.score = res.hud.score;
    }
    scoreboard.setVisible(want, want ? sbData : undefined);
  }

  // --- UI mode -----------------------------------------------------------------------------
  function syncUiMode() {
    const m = !welcomed ? 'connecting'
      : leftMatch || lobbyPhase === 'lobby' || lobbyPhase === '' ? 'lobby' : 'game';
    if (m === mode) return;
    mode = m;
    hud.setVisible(m === 'game');
    if (m === 'game') goalsById.clear(); // fresh match, fresh tallies
    // The lobby overlay shows/hides itself from lobby.update(phase).
  }

  function updateChip(now) {
    if (!net.connected) {
      setChip(everConnected ? (lastCloseWillRetry ? 'reconnecting…' : 'connection lost') : 'connecting…');
    } else if (!welcomed) {
      setChip('joining…');
    } else if (now - lastSnapAt > WAITING_AFTER_S && mode === 'lobby') {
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
    const res = predictor.renderStates(welcomed ? net.serverTime() : 0);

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

    // Boats: create/update/destroy by id — live prediction or the replay timeline.
    frameStamp++;
    if (replayOwns) {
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
    arena.update(t, res.padMask, mood, waves, frameWake);
    water.update(t, frameWake, sky.sunDir);
    sky.update(t);
    effects.update(dt, replayOwns ? replayStates : res, boatGroups);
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
    if (!replayOwns) updateCamera(dt, res); // replay placed the camera already
    ambient.update(dt, t, camera); // after camera settles — motes wrap around it
    syncUiMode();
    updateHud(res, now, replayOwns);
    updateScoreboard(res);
    updateChip(now);
    audio.update(dt, res, res.own ? res.own.flags : 0, camera.position);

    if (composer) composer.render();
    else renderer.render(scene, camera);
  }

  function animate(nowMs) {
    requestAnimationFrame(animate);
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
  }

  // --- go ------------------------------------------------------------------------------------
  net.connect({ name: playerName, boat: playerBoat });
  requestAnimationFrame(animate);
}

// Import-safe in plain Node (smoke tests); the game only boots in a browser.
if (typeof window !== 'undefined') boot();
