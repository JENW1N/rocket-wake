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
import { BOATS, DT as DT_FIXED, WAVES } from '../../../shared/constants.js';
import { createWaveField } from '../../../shared/waves.js';
import { WakeField } from '../../../shared/wake.js';
import { createWater } from './water.js';
import { createSky } from './sky.js';
import { createAmbient } from './ambient.js';
import { applyBoatStyle, createBoatMesh } from './boats.js';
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

  return { scene, camera, setBoat, setStyle, setParty, setView, onResize, update, dispose };
}
