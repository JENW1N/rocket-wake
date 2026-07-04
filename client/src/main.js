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

import { ARENA, BOATS, DT, TEAMS, TEAM_COLORS, TICK_RATE } from '../../shared/constants.js';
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

  const arena = createArena();
  scene.add(arena.group);

  const ballMesh = createBallMesh();
  scene.add(ballMesh);

  let effects = createEffects(scene, cfg.quality);
  effects.setPixelScale(window.innerHeight, cfg.fov);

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
      // Leave = clean disconnect + fresh boot; the reconnect token dies with the page.
      net.close();
      window.location.reload();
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
    effects.setPixelScale(window.innerHeight, cfg.fov);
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
    }
    buildComposer();
    onResize();
  }
  applyQuality(false); // water/effects were just built for this preset; sun + composer weren't

  settings.subscribe((key) => {
    readSettings();
    if (key === 'quality') applyQuality(true);
    // colorblind → boat rigs rebuild lazily via their palette key; fov/shake apply per frame
  });

  // --- net wiring -----------------------------------------------------------------------
  net.on('welcome', (w) => {
    welcomed = true;
    everConnected = true;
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
    if (typeof msg.phase === 'string') lobbyPhase = msg.phase;
    // 'lobby' = back to warmup; any other phase while matchOver = an instant
    // rematch ('over' → 'countdown' never passes through 'lobby') — either way the
    // previous match is done: drop its end screen and its goal tallies.
    if (lobbyPhase === 'lobby' || (matchOver && lobbyPhase !== 'over')) {
      matchOver = false;
      goalsById.clear();
    }
    maybeSetOwnBoat();
    lobby.update(msg);
  });

  net.on('snap', () => {
    lastSnapAt = performance.now() / 1000;
    if (!lobbyPhase) lobbyPhase = 'started'; // reconnected mid-match: snaps are the only phase source
  });

  function scorerName(scorer) {
    if (scorer === undefined || scorer === null) return undefined;
    const byId = roster.get(scorer);
    return byId && byId.name ? byId.name : String(scorer);
  }

  net.on('event', (evt) => {
    const mag = effects.onEvent(evt) || 0;
    if (cfg.shake && mag > shakeMag) shakeMag = mag;
    if (evt.kind === 'goal') {
      hud.showGoal(evt.team, scorerName(evt.scorer));
      if (evt.scorer !== undefined && evt.scorer !== null) {
        goalsById.set(evt.scorer, (goalsById.get(evt.scorer) || 0) + 1);
      }
    } else if (evt.kind === 'matchEnd') {
      matchOver = true;
      hud.showMatchEnd(evt.winner, evt.score);
    }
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

  function updateHud(res, now) {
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
    // updateCamera ran just before this.
    const w = renderer.domElement.clientWidth || window.innerWidth;
    const hgt = renderer.domElement.clientHeight || window.innerHeight;
    const remotes = res.remotes;
    let n = 0;
    for (let i = 0; i < remotes.length; i++) {
      const r = remotes[i];
      const rig = boatRigs.get(r.id);
      if (!rig) continue;
      const tag = tagAt(n);
      const anchor = rig.group.userData.nameAnchor;
      if (anchor && typeof anchor.x === 'number') {
        _v1.set(anchor.x, anchor.y, anchor.z);
      } else {
        _v1.set(0, (BOATS[r.type] || BOATS.jetski).hitbox[2] + 0.8, 0);
      }
      _v1.applyQuaternion(rig.group.quaternion).add(rig.group.position).project(camera);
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
    // Only our own ping is measured client-side; null renders as '—' instead of a
    // fake green 0 for every remote/bot.
    row.ping = id === net.id ? Math.round(net.rttMs) : null;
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
    const m = !welcomed ? 'connecting' : lobbyPhase === 'lobby' || lobbyPhase === '' ? 'lobby' : 'game';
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

  function updateCamera(dt, res) {
    if (camera.fov !== cfg.fov) {
      camera.fov = cfg.fov;
      camera.updateProjectionMatrix();
      // Particle sprite sizes are projected with the same perspective factor.
      effects.setPixelScale(window.innerHeight, cfg.fov);
    }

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
    const w = window.innerWidth;
    const h = window.innerHeight;
    renderer.setSize(w, h);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    if (composer) {
      composer.setPixelRatio(renderer.getPixelRatio());
      composer.setSize(w, h);
    }
    effects.setPixelScale(h, cfg.fov);
  }
  window.addEventListener('resize', onResize);

  // --- render loop -----------------------------------------------------------------------------
  let acc = 0;
  let lastNow = 0;

  function worldTime(now) {
    // Visuals ride the estimated server clock the moment it exists: buoyancy sampled
    // those wave phases, so water and hulls must agree or boats hover/clip.
    const st = net.serverTime();
    return st > 0 ? st : now;
  }

  function renderFrame(dt, now) {
    const res = predictor.renderStates(welcomed ? net.serverTime() : 0);

    // Wave-field swaps (welcome seed / lobby intensity change) rebuild the mesh.
    if (predictor.waves !== waves) {
      waves = predictor.waves;
      buildWater();
    }

    const t = worldTime(now);

    // Boats: create/update/destroy by id from own + interpolated remotes.
    frameStamp++;
    if (res.own && net.id !== null && net.id !== undefined) {
      upsertRig(net.id, ownType, ownTeam, res.own);
    }
    const remotes = res.remotes;
    for (let i = 0; i < remotes.length; i++) {
      const r = remotes[i];
      upsertRig(r.id, r.type, r.team, r);
    }
    sweepRigs();

    ballMesh.update(res.ball, dt);
    arena.update(t, res.padMask);
    water.update(t, predictor.wake, sky.sunDir);
    sky.update(t);
    effects.update(dt, res, boatGroups);

    // UI-only input bits (latched in the fixed loop, consumed here).
    if (uiBits.ballcamPressed) {
      uiBits.ballcamPressed = false;
      ballcam = !ballcam;
    }
    if (uiBits.menuPressed) {
      uiBits.menuPressed = false;
      pauseMenu.toggle();
    }

    updateCamera(dt, res);
    syncUiMode();
    updateHud(res, now);
    updateScoreboard(res);
    updateChip(now);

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
