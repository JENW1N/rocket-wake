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
  function setBoat(type, style = heroStyle) {
    if (!BOATS[type]) return;
    heroStyle = style ?? heroStyle;
    if (slots[0] && slots[0].type === type && !slots[0].drop.falling) {
      if (heroStyle) applyBoatStyle(slots[0].group, heroStyle, { inMatch: false });
      return;
    }
    spawnAt(0, type);   // re-drop even for same type mid-fall — feels intentional
    if (heroStyle) applyBoatStyle(slots[0].group, heroStyle, { inMatch: false });
  }

  // Live garage preview: restyle in place, no re-drop.
  function setStyle(style) {
    heroStyle = style;
    if (slots[0]) applyBoatStyle(slots[0].group, style, { inMatch: false });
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

  // --- camera: slow drift orbit around the hero --------------------------------
  let camT = 0;
  function placeCamera() {
    const a = Math.PI * 0.15 + Math.sin(camT * 0.05) * 0.28;   // lazy sway, never a full orbit
    const r = 11.5;
    camera.position.set(Math.sin(a) * r, 2.6 + Math.sin(camT * 0.11) * 0.35, Math.cos(a) * r);
    // Look PAST the hero to its left: the V5 menu column owns screen-center, so
    // the fleet composes into the right third (Concept A framing).
    camera.lookAt(-4.6, 0.7, -1.2);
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
    placeCamera();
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

  return { scene, camera, setBoat, setStyle, setParty, onResize, update, dispose };
}
