// Rocket Wake — menu/garage scene (DESIGN-V6 §1): the player's boat floating on
// ENDLESS golden-sunset water. Its own Scene + camera, completely separate from
// the arena: no walls, no sim — just the shared wave field for bobbing, a menu-
// local WakeField so splashes cast REAL ripples, and the party fleet floating in
// beside the hero. Boat swaps drop the new hull from above with a splash (§1).
//
// createMenuScene({ renderer, quality }) →
//   { scene, camera, setBoat(type), setParty(members), onResize(w, h),
//     update(dt), dispose() }
// members: [{ name, boat?, you? }] — hero excluded; fleet renders up to 2 more.
// No DOM at module top level; Node-import safe.

import {
  PerspectiveCamera,
  Scene,
  Vector3
} from 'three';
import { ARENA, BOATS, DT as DT_FIXED, WAVES } from '../../../shared/constants.js';
import { createWaveField } from '../../../shared/waves.js';
import { WakeField } from '../../../shared/wake.js';
import { createWater } from './water.js';
import { createSky } from './sky.js';
import { createAmbient } from './ambient.js';
import { applyBoatStyle, createBoatMesh } from './boats.js';
import { createBallMesh } from './ball.js';
import {
  BoxGeometry, CylinderGeometry, LineSegments, LineBasicMaterial, BufferGeometry,
  Float32BufferAttribute, MeshStandardMaterial, Mesh as _Mesh, Group as _Group
} from 'three';
import { createEffects } from '../effects/effects.js';
import { TEAM_COLORS } from '../../../shared/constants.js';

const MENU_SEED = 7331;          // fixed calm seed — the garage always looks "yours"
const MENU_SWELL = 0.7;          // slightly softer than match water
const DROP_HEIGHT = 3.2;         // boat-swap entry height (m)
const DROP_G = 14;               // stylized fall accel — snappy, not floaty
const FLEET_SLOTS = [            // hero at origin; party boats moor alongside
  new Vector3(0, 0, 0),
  new Vector3(-5.2, 0, -2.4),
  new Vector3(5.4, 0, -3.1)
];

export function createMenuScene({ renderer, quality = 'med' } = {}) {
  const scene = new Scene();
  const camera = new PerspectiveCamera(58, 16 / 9, 0.1, 1200);

  const waves = createWaveField(MENU_SEED, MENU_SWELL);
  const wake = new WakeField();   // splash rings live here → real water displacement

  // Golden hour: sun ~7° over the horizon, behind-left of the hero so hulls rim-light.
  const sky = createSky(renderer, scene, quality, { sunElevationDeg: 7, sunAzimuthRad: -2.9 });
  // The arena fog palette reads overcast-silver on an endless ocean: warm it into
  // amber and push it out so the swell keeps its color to the horizon (V6 §1).
  if (scene.fog) {
    scene.fog.color.setRGB(0.98, 0.72, 0.45);
    scene.fog.near = 420;
    scene.fog.far = 1050;
  }
  const water = createWater(waves, quality, { wallFoam: false });
  const wu = water.mesh.material?.uniforms;
  if (wu) {
    wu.uFogColor?.value?.setRGB?.(0.98, 0.72, 0.45);
    if (wu.uDeepColor?.value?.setRGB) wu.uDeepColor.value.setRGB(0.045, 0.19, 0.24);
    if (wu.uShallowColor?.value?.setRGB) wu.uShallowColor.value.setRGB(0.32, 0.55, 0.55);
  }
  scene.add(water.mesh);
  const ambient = createAmbient(scene, quality);
  const effects = createEffects(scene, quality, { sunDir: sky.sunDir });

  // --- fleet ------------------------------------------------------------------
  // slots[i] = { group, type, drop, bobPhase } — slot 0 is the hero.
  const slots = [null, null, null];

  function spawnAt(i, type) {
    despawn(i);
    const group = createBoatMesh(type, TEAM_COLORS.default.blue);
    const anchor = FLEET_SLOTS[i];
    group.position.set(anchor.x, DROP_HEIGHT, anchor.z);
    // Face the camera three-quarter, RL-garage style, with slot variety.
    // Bow-forward three-quarter toward the camera (John: front, not stern).
    group.rotation.y = -Math.PI * 0.16 + i * 0.24;
    scene.add(group);
    slots[i] = { group, type, drop: { vy: 0, falling: true }, bobPhase: i * 2.1 };
  }

  function despawn(i) {
    const s = slots[i];
    if (!s) return;
    scene.remove(s.group);
    s.group.traverse((o) => {
      if (o.geometry) o.geometry.dispose?.();
    });
    slots[i] = null;
  }

  let heroStyle = null;
  let heroTeam = 'blue';   // garage preview team (RL: VIEW ORANGE CAR)
  function restyleHero() {
    if (slots[0] && heroStyle) applyBoatStyle(slots[0].group, heroStyle, { team: heroTeam, inMatch: false });
  }
  function setBoat(type, style = heroStyle) {
    if (!BOATS[type]) return;
    heroStyle = style ?? heroStyle;
    if (slots[0] && slots[0].type === type && !slots[0].drop.falling) { restyleHero(); return; }
    spawnAt(0, type);   // re-drop even for same type mid-fall — feels intentional
    restyleHero();
  }

  // Live garage preview: restyle in place, no re-drop.
  function setStyle(style, team = heroTeam) {
    heroStyle = style;
    heroTeam = team === 'orange' ? 'orange' : 'blue';
    restyleHero();
  }

  // members: party WITHOUT the hero (main.js filters self), max 2 rendered.
  function setParty(members) {
    for (let i = 1; i < FLEET_SLOTS.length; i++) {
      const want = members[i - 1];
      const cur = slots[i];
      if (!want) { despawn(i); continue; }
      const type = BOATS[want.boat] ? want.boat : 'speedboat';
      if (!cur || cur.type !== type) spawnAt(i, type);
    }
  }

  // --- camera: two views (V6, John) ---------------------------------------------
  // 'home': wide RL-lobby drift, hero right-of-center clear of the left rail.
  // 'garage': dollied close, low, slow — the showroom shot. Radius/height/target
  // ease between views so GARAGE feels like a camera move, not a cut.
  let camT = 0;
  let view = 'home';
  const camCur = { r: 11.5, h: 2.6, tx: 1.6, ty: 0.7, tz: 0 };
  const CAM_VIEWS = {
    explosion: { r: 34, h: 6.5, tx: 0, ty: 4.2, tz: -10 },
    home:   { r: 11.5, h: 2.6, tx: 1.6, ty: 0.7, tz: 0 },
    garage: { r: 4.4,  h: 1.15, tx: 0.15, ty: 0.5, tz: 0 }   // right up next to the hull (John)
  };
  function setView(v) { view = CAM_VIEWS[v] ? v : 'home'; }
  function placeCamera(dt) {
    const tgt = CAM_VIEWS[view];
    const k = Math.min(1, dt * 3.2);
    camCur.r += (tgt.r - camCur.r) * k;
    camCur.h += (tgt.h - camCur.h) * k;
    camCur.tx += (tgt.tx - camCur.tx) * k;
    camCur.ty += (tgt.ty - camCur.ty) * k;
    camCur.tz += ((tgt.tz ?? 0) - camCur.tz) * k;
    const sway = view === 'garage' ? 0.12 : 0.28;
    const a = Math.PI * 0.15 + Math.sin(camT * 0.05) * sway;
    camera.position.set(Math.sin(a) * camCur.r, camCur.h + Math.sin(camT * 0.11) * 0.3, Math.cos(a) * camCur.r);
    camera.lookAt(camCur.tx, camCur.ty, camCur.tz);
  }

  let simT = 0;
  let wakeAcc = 0;   // fixed-quantum stepping — the solver must NEVER see a variable dt
  const _n = { x: 0, y: 1, z: 0 };

  function update(dt) {
    simT += dt;
    camT += dt;
    wakeAcc += Math.min(dt, 0.25);
    while (wakeAcc >= DT_FIXED) { wake.step(DT_FIXED); wakeAcc -= DT_FIXED; }
    sky.update(simT);
    ambient?.update?.(dt, simT, camera);

    for (let i = 0; i < slots.length; i++) {
      const s = slots[i];
      if (!s) continue;
      const anchor = FLEET_SLOTS[i];
      const stats = BOATS[s.type];
      const surface = waves.height(anchor.x, anchor.z, simT) + wake.sample(anchor.x, anchor.z);
      const restY = surface + stats.hitbox[2] * 0.18;

      if (s.drop.falling) {
        // Hold at altitude until the real hull is swapped in — nobody ever sees
        // the placeholder skeleton drop (John).
        if (!s.group.userData.realModel) { s.drop.vy = 0; continue; }
        s.drop.vy -= DROP_G * dt;
        s.group.position.y += s.drop.vy * dt;
        if (s.group.position.y <= restY) {
          s.group.position.y = restY;
          s.drop.falling = false;
          const splash = Math.min(1.6, -s.drop.vy * 0.16 + 0.35);
          wake.inject(anchor.x, anchor.z, splash * 0.5, stats.hitbox[1] * 1.4);
          effects.splashAt?.(new Vector3(anchor.x, surface, anchor.z), splash);
        }
      } else {
        // Bob on the swell: height from the shared field, attitude from its normal.
        s.group.position.y += (restY - s.group.position.y) * Math.min(1, dt * 7);
        waves.normal(anchor.x, anchor.z, simT, _n);
        const roll = Math.atan2(_n.x, _n.y) * 0.6 + Math.sin(simT * 0.9 + s.bobPhase) * 0.015;
        const pitch = Math.atan2(_n.z, _n.y) * 0.6;
        s.group.rotation.x = pitch;
        s.group.rotation.z = -roll;
      }
    }

    updatePreview(dt);
    water.update(simT, wake, sky.sunDir);
    effects.update?.(dt, null, null);
    placeCamera(dt);
  }

  function onResize(w, h) {
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
  }

  function dispose() {
    for (let i = 0; i < slots.length; i++) despawn(i);
    water.dispose?.();
    sky.dispose?.();
    ambient?.dispose?.();
  }

  // --- goal-explosion preview stage (garage EXPLOSION tab) ----------------------
  // Boat clears out, a goal drops in with a splash, and a ball is served into the
  // net every few seconds — the picked explosion style detonates at the entry.
  let gxOn = false;
  let gxVariant = 0;
  let gxGoal = null;       // { group, drop } — goal frame dropping in
  let gxBall = null;       // ball mesh while a serve is in flight
  let gxBallVel = new Vector3();
  let gxTimer = 0;
  let gxPhase = 'idle';    // idle | dropping | waiting | flight
  const GX_GOAL_Z = -20;

  function buildGoalFrame() {
    // V7.3 (John): the preview goal is the REAL thing — REGATTA design at the
    // arena's exact 28×10×7, so ball and goal read at true scale in the garage.
    const g = new _Group();
    const gw = ARENA.goal.width, gh = ARENA.goal.height, gd = ARENA.goal.depth;
    const postMat = new MeshStandardMaterial({ color: 0xeef0f2, roughness: 0.45, metalness: 0.1 });
    const trimMat = new MeshStandardMaterial({ color: 0x3b82f6, emissive: 0x3b82f6, emissiveIntensity: 2.0, roughness: 0.4 });
    const postH = gh + 1.75;
    for (const sx of [-1, 1]) {
      const post = new _Mesh(new CylinderGeometry(0.62, 0.62, postH, 18), postMat);
      post.position.set(sx * (gw / 2 + 0.62), postH / 2 - 0.6, 0);
      g.add(post);
    }
    const bar = new _Mesh(new CylinderGeometry(0.55, 0.55, gw + 2.5, 18), postMat);
    bar.rotation.z = Math.PI / 2;
    bar.position.set(0, gh + 0.55, 0);
    g.add(bar);
    const boom = new _Mesh(new CylinderGeometry(0.5, 0.5, gw + 1.2, 14), postMat);
    boom.rotation.z = Math.PI / 2;
    boom.position.set(0, 0.1, -(gd - 0.35));
    g.add(boom);
    for (const sx of [-1, 1]) {
      const strip = new _Mesh(new BoxGeometry(0.12, gh, 0.12), trimMat);
      strip.position.set(sx * (gw / 2 + 0.02), gh / 2, 0);
      g.add(strip);
    }
    const under = new _Mesh(new BoxGeometry(gw + 0.2, 0.12, 0.12), trimMat);
    under.position.set(0, gh - 0.06, 0);
    g.add(under);
    // droop net (same silhouette family as the arena net, light line version)
    const pts = [];
    const P = 0.62, z0 = -0.35, zBack = -(gd - 0.2);
    const prof = (y) => z0 + (zBack - z0) * Math.pow(Math.max(0, 1 - y / gh), P);
    const nx = 19, ny = 8;
    for (let i = 0; i < nx; i++) {
      const x = -gw / 2 + 0.2 + ((gw - 0.4) * i) / (nx - 1);
      let pyy = gh, pzz = prof(gh);
      for (let k = 1; k <= ny; k++) {
        const y = gh - (gh * k) / ny;
        const z = prof(y);
        pts.push(x, pyy, pzz, x, y, z);
        pyy = y; pzz = z;
      }
    }
    for (let k = 0; k <= ny; k += 2) {
      const y = gh - (gh * k) / ny;
      const z = prof(y);
      pts.push(-gw / 2 + 0.2, y, z, gw / 2 - 0.2, y, z);
    }
    const netGeo = new BufferGeometry();
    netGeo.setAttribute('position', new Float32BufferAttribute(pts, 3));
    g.add(new LineSegments(netGeo, new LineBasicMaterial({ color: 0xd9e6ec, transparent: true, opacity: 0.6 })));
    return g;
  }

  function setPreview(mode, opts = {}) {
    gxVariant = typeof opts.variant === 'number' ? opts.variant : gxVariant;
    const want = mode === 'explosion';
    if (want && !gxOn) {
      gxOn = true;
      if (slots[0]) slots[0].group.visible = false;   // boat clears the stage
      gxGoal = { group: buildGoalFrame(), drop: { vy: 0 } };
      gxGoal.group.position.set(0, DROP_HEIGHT + 2, GX_GOAL_Z);
      scene.add(gxGoal.group);
      gxPhase = 'dropping';
      setView('explosion');
    } else if (!want && gxOn) {
      gxOn = false;
      if (gxGoal) { scene.remove(gxGoal.group); gxGoal = null; }
      if (gxBall) { scene.remove(gxBall); gxBall = null; }
      gxPhase = 'idle';
      if (slots[0]) slots[0].group.visible = true;
      setView('garage');
    }
  }

  function updatePreview(dt) {
    if (!gxOn) return;
    if (gxPhase === 'dropping' && gxGoal) {
      gxGoal.drop.vy -= DROP_G * dt;
      gxGoal.group.position.y += gxGoal.drop.vy * dt;
      const rest = waves.height(0, GX_GOAL_Z, simT) + 0.15;
      if (gxGoal.group.position.y <= rest) {
        gxGoal.group.position.y = rest;
        wake.inject(0, GX_GOAL_Z, 0.9, 5);
        effects.splashAt?.(new Vector3(0, rest, GX_GOAL_Z), 1.4);
        gxPhase = 'waiting';
        gxTimer = 0.8;
      }
      return;
    }
    if (gxGoal) {
      // goal rides the swell gently
      const rest = waves.height(0, GX_GOAL_Z, simT) + wake.sample(0, GX_GOAL_Z) + 0.15;
      gxGoal.group.position.y += (rest - gxGoal.group.position.y) * Math.min(1, dt * 6);
    }
    if (gxPhase === 'waiting') {
      gxTimer -= dt;
      if (gxTimer <= 0) {
        if (!gxBall) { gxBall = createBallMesh(); scene.add(gxBall); }
        gxBall.visible = true;
        // serve from behind the camera side, arcing into a varied spot in the mouth
        const tx = Math.sin(simT * 3.7) * 10;
        const ty = 1.4 + Math.abs(Math.sin(simT * 2.3)) * 6.5;
        gxBall.position.set(tx * 0.4, 1.4, 18);
        const T = 0.85;
        gxBallVel.set(
          (tx - gxBall.position.x) / T,
          (ty - gxBall.position.y) / T + 0.5 * 9 * T,
          (GX_GOAL_Z + 0.4 - gxBall.position.z) / T
        );
        gxPhase = 'flight';
      }
      return;
    }
    if (gxPhase === 'flight' && gxBall) {
      gxBallVel.y -= 9 * dt;
      gxBall.position.addScaledVector(gxBallVel, dt);
      if (gxBall.position.z <= GX_GOAL_Z + 0.4) {
        const p = gxBall.position;
        effects.goalExplosion?.(p, 0x2277ff, gxVariant);
        wake.inject(p.x, p.z, 0.8, 4);
        gxBall.visible = false;
        gxPhase = 'waiting';
        gxTimer = 2.6;
      }
      return;
    }
  }

  return { scene, camera, setBoat, setStyle, setParty, setView, setPreview, onResize, update, dispose };
}
