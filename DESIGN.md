# Rocket Wake — Design Contract

This document is the **binding contract** between all modules. Every implementer reads this
first, plus `shared/constants.js` and `shared/waves.js` (already written — import, never
duplicate, their values). If you must deviate, note it in your final report; do not silently
change an interface.

## 0. Ground rules

- Pure ESM everywhere (`"type": "module"`). Node ≥ 20 on the server, Vite on the client.
- ALL imports of shared code are **relative paths** (e.g. from `client/src/`:
  `import { BOATS } from '../../shared/constants.js'`; from `server/game/`:
  `../../shared/constants.js`). No bundler aliases — every module must be importable in
  plain Node for smoke tests (client modules therefore do NOT touch `document`/`window` at
  module top level; DOM work happens inside constructors/functions).
- **Three.js math is the math library everywhere, including the server**: `Vector3`,
  `Quaternion`, `Matrix3`, `Euler` from `'three'`. No homegrown vec libs.
- **Determinism**: nothing under `shared/` may call `Math.random`, `Date.now`, or
  `performance.now`. Randomness comes from `mulberry32(seed)` (exported by `shared/waves.js`).
  Time is always passed in as an argument. This is load-bearing: the client replays the
  server's exact boat simulation for prediction, and waves must produce identical heights on
  both ends.
- Units: meters, seconds, radians, kg. **Y is up.** The arena is centered at the origin:
  X = width (±40), Z = length (±60). **Blue team defends the goal at z = −60, orange defends
  z = +60.** Mean water level is y = 0. Boat "forward" is its local **+Z** axis; local +Y is up.
- Angular velocity is stored in **world space** (rad/s).
- Code quality: production-grade, no placeholder stubs, no TODO-and-move-on. Comments only
  where the physics/netcode is genuinely non-obvious.

## 1. Architecture

Server-authoritative simulation at 60 Hz fixed timestep; snapshots to clients at 30 Hz;
clients send inputs at 60 Hz. Client predicts its own boat by re-running the shared boat step
locally and reconciling against acked server state; remote boats and ball are interpolated
~100 ms in the past.

All **deterministic simulation code lives in `shared/`** so client prediction and the server
run literally the same functions:

```
shared/constants.js   ← already written; the single source of tuning truth
shared/waves.js       ← already written; deterministic Gerstner field + mulberry32
shared/physics.js     ← rigid body integrate, OBB/sphere/arena collision
shared/wake.js        ← boat wake heightfield (grid, deposit, decay, sample)
shared/buoyancy.js    ← 4-point hull buoyancy + planing lift + water drag
shared/boatSim.js     ← THE SOUL: boat state + full RL movement state machine step
shared/ballSim.js     ← beach ball step + goal detection
shared/protocol.js    ← message encode/decode helpers shared by both ends
```

`server/game/*` orchestrates (entities, match flow, AI, snapshots); `client/src/*` renders,
predicts, and handles UI. The spec's `server/game/physics.js` etc. are realized as the
shared modules above — server files import from `shared/`.

## 2. shared/physics.js

```js
// A body is a plain object (serializable, no class instances in state):
// { pos: {x,y,z}, vel: {x,y,z}, quat: {x,y,z,w}, angVel: {x,y,z},
//   mass, invMass, inertia: {x,y,z}, invInertia: {x,y,z} }   // inertia = diagonal, body space
export function makeBody(mass, inertiaDiag)            // → body at origin, identity quat
export function integrateBody(body, dt)                 // symplectic Euler: v→pos, ω→quat; renormalize quat
export function applyImpulse(body, impulse, point)      // world-space impulse at world point (affects vel + angVel)
export function localToWorld(body, localVec, out)       // rotate+translate a body-local point to world
export function worldDirToLocal(body, worldVec, out)
export function bodyAxes(body)                           // → { forward, up, right } world-space unit Vector3s (forward = local +Z)
export function clampSpeed(body, maxLinear, maxAngular)

// Collisions — impulse-based, restitution+friction from constants:
export function collideOBBSphere(boatBody, halfExtents, ballBody, ballRadius, opts)
//   → null | { normal, depth, point }; also resolves (applies impulses to both) when opts.resolve !== false.
//     Boat→ball hits add a "carry" boost along boat velocity (BALL.carryFactor) so shots feel like RL touches.
export function collideOBBOBB(bodyA, halfA, bodyB, halfB)   // SAT, resolve with split impulse; boats bumping
export function collideArena(body, collisionRadius)
//   Analytic arena: walls at |x| = ARENA.halfWidth, |z| = ARENA.halfLength (with goal mouths cut out,
//   goal cavities behind them, ARENA.goal), ceiling at ARENA.ceiling, rounded vertical corner ramps
//   (quarter-cylinders, ARENA.cornerRadius) blending the four wall-wall corners.
//   → null | { normal, depth, surface: 'wall'|'ceiling'|'corner'|'goalBack'|'post' } — deepest contact;
//     resolves position + bounce impulse (restitution per constants) and returns contact for the caller
//     (boatSim uses normal+surface for wall-driving and jump resets).
//   There is NO floor plane: the water (buoyancy) is the floor. Below-water positions are legal transients.
```

## 3. shared/wake.js

```js
export class WakeField {
  constructor()                       // grid WAKE.gridW × WAKE.gridH over the arena footprint, Float32Array heights
  deposit(x, z, amount, radius)       // stamp a smooth (cosine falloff) bump, clamped to WAKE.maxHeight
  sample(x, z)                        // bilinear height, 0 outside grid
  gradient(x, z, out2)                // [dH/dx, dH/dz] for foam/normal shading
  step(dt)                            // exponential decay (WAKE.decayTau) + one cheap 4-neighbor diffusion pass (WAKE.diffusion)
  depositBoatWake(boatState, dt)      // helper: deposits behind the stern ∝ speed (only when on water), per WAKE constants
  data                                // the Float32Array (client uploads it as a DataTexture)
  clear()
}
```

Wake is **physical**: total water height everywhere = `waves.height(x,z,t) + wake.sample(x,z)`.
Buoyancy samples that sum, so crossing a big wake launches you. The wake grid is NOT networked:
server keeps the authoritative one; the client maintains its own from rendered boat states each
frame (same deposit rules) — visually indistinguishable, and its own predicted boat feeds it too.

## 4. shared/buoyancy.js

```js
export function applyBuoyancy(body, boatStats, waves, wake, t, dt)
// Samples the 4 hull points (boatStats.buoyPoints, body-local) against total water height.
// For each submerged point (depth d > 0):
//   spring force  k·d  upward, applied AT the point (this rights the boat and tilts it with wave slope)
//   damping       −c·(point vertical velocity)
//   k is derived: k = mass·GRAVITY / (4·draft)  → equilibrium at design draft regardless of tuning
//   c = 2·√(k·m/4)·BUOY.dampingRatio
// Planing lift: when forward speed > BUOY.planingMinSpeed and hull is near surface, add lift
//   ∝ speed² (capped, BUOY.planingCoef) so speed ⇒ ride height ⇒ launching off crests.
// Water drag while any point submerged: quadratic linear drag (BUOY.dragQuad·submergedFraction)
//   + angular damping (BUOY.angularDrag), lateral grip handled in boatSim, not here.
// → { submerged: 0..4, onWater: bool, waterNormal: Vector3 }   // onWater = hull is surface-borne (≥2 points within contact band)
```

## 5. shared/boatSim.js — the movement soul (get RL exactly right)

```js
export function createBoatState(type /* 'jetski'|... */, pos, yawRad, team)
// → plain serializable object:
// { type, team, body: <physics body per BOATS[type]>,
//   boost: MOVE.boostStart, onSurface: false, surface: 'air'|'water'|'wall'|'ceiling',
//   surfaceNormal: {x,y,z},          // last surface normal while attached (water ⇒ wave normal ≈ up)
//   hasJump: true, hasFlip: false, flipTimer: 0,        // flipTimer counts DOWN from MOVE.flipWindow in air
//   dodge: { active: false, timer: 0, axis: {x,y,z}, isStall: false },  // axis = world torque axis at dodge start
//   jumpHeld: false, supersonic: false, demolished: false }

export function stepBoat(state, input, env, dt)
// input: { throttle, steer, pitch, yaw, roll ∈ [−1,1], boost, jump, slide: bool, jumpPressed: bool (edge-triggered) }
// env:   { waves, wake, t (sim seconds), arena: true }   // t = tick / TICK_RATE — NEVER wall clock
```

State machine rules (RL-faithful, this is the checklist the tests enforce):

1. **Surfaces.** `onSurface` = on water (buoyancy `onWater`) OR attached to wall/ceiling.
   Touching ANY surface restores `hasJump = true`, clears `hasFlip`/dodge, after
   MOVE.surfaceGraceTicks of continuous contact (2 ticks — prevents same-tick jump eating).
2. **First jump**: only when `onSurface` and `jumpPressed`. Impulse `MOVE.jumpImpulse[type-scaled]`
   along surface normal + small hold-force for up to MOVE.jumpHoldTime while `jump` held.
   On leaving surface via jump (or driving off a crest): `hasFlip = true`, `flipTimer = MOVE.flipWindow`.
3. **Second jump / dodge**: while airborne with `hasFlip` and `flipTimer > 0`, on `jumpPressed`:
   - If |pitch| + |yaw| + |roll| + |steer| < MOVE.dodgeDeadzone → **double jump**: impulse
     MOVE.doubleJumpImpulse along body up, velocity otherwise preserved.
   - Else → **dodge/flip**: direction from (pitch, yaw|steer) in car-local space.
     Vertical velocity is ZEROED at dodge start (RL rule), then impulse MOVE.dodgeImpulse in the
     flip direction projected to the horizontal-of-body plane; backflips get MOVE.backDodgeMul.
     Sets `dodge.active`, `dodge.timer = MOVE.dodgeDuration`, angular velocity along flip axis
     = MOVE.dodgeAngVel. Consumes `hasFlip`.
   - **Stall**: roll input opposite yaw input at dodge time (e.g. air-roll-left + dodge-right)
     with |pitch| small → cancels: no impulse, tiny torque, consumes flip (dodge.isStall).
4. **Flip cancel**: during an active front/back dodge, holding opposite pitch cancels the pitch
   component of dodge angular velocity (lets you flip-reset style recover / half-flip).
5. `flipTimer` decrements only while airborne; at 0 the flip is lost (unused) — exactly 1.5 s.
6. **Air control**: torques scaled by BOATS[type].airTorque (pitch/yaw/roll), suppressed on the
   dodge axis while `dodge.active`. Angular velocity clamped to MOVE.maxAngVel. Air drag on
   angular velocity MOVE.angDamp when no input on that axis.
7. **Boost**: while `boost` held and boost > 0: force MOVE-scaled boostAccel along body forward
   (works airborne — aerials), consume MOVE.boostConsumption/s. Passive regen MOVE.boostRegen/s
   up to 100 (plus pads, handled by simulation.js). Supersonic when speed ≥ MOVE.supersonicSpeed
   (hysteresis: stays supersonic until < supersonicSpeed − 2).
8. **Water driving** (surface == 'water'): throttle force along forward projected onto water
   plane; steering yaw rate BOATS.turnRate (interpolated toward turnRateHighSpeed by speed),
   lateral velocity killed at BOATS.grip per second (slide: MOVE.slideGrip) — powerslide drifts.
   Speed capped at boat maxSpeed (throttle alone) / MOVE.maxSpeed (with boost, = supersonic cap 46).
9. **Wall/ceiling driving**: on wall contact with speed ≥ MOVE.wallDriveMinSpeed, attach:
   gravity replaced by MOVE.stickAccel toward the surface (−normal), drive/steer relative to
   the wall plane, up-vector aligned to surface normal (spring-torque alignment, MOVE.alignTorque).
   Below min speed or jumping off → detach (jump impulse along wall normal). Ceiling same but
   requires ≥ wallDriveMinSpeed and resets jumps like any surface.
10. **Gravity** applies whenever not wall-attached: −GRAVITY·y. Buoyancy (applyBuoyancy) runs
    every step (it no-ops when out of water). Boats never take fall damage; no demolitions in v1.
11. Order per step: timers → surface detect (uses previous-tick contacts passed via state) →
    jump/dodge logic → drive/air forces → boost → buoyancy → gravity → integrate →
    arena collision (record wall contact into state for next tick) → clamps.

`stepBoat` must be **bit-deterministic** given (state, input, env): same inputs replayed ⇒ same
result. It mutates `state` in place and returns it. No allocation-heavy code (runs 60×/s ×6 boats
server-side and every predicted tick client-side); reuse module-scope temp Vector3s.

## 6. shared/ballSim.js

```js
export function createBallState()                       // pos {0, BALL.spawnHeight, 0}, zero vel/spin
export function stepBall(state, env, dt)                // env: { waves, wake, t }
// Beach ball: gravity; partial buoyancy from submerged fraction (BALL.buoyFactor·mass·g·frac,
// + vertical damping) so it bobs, sits ~half out of the water; quadratic drag BALL.dragQuad
// (high — it's light and big); Magnus lift BALL.magnus·(spin × vel) so glancing hits curve;
// spin decays BALL.spinDamp. Arena collision via collideArena (restitution BALL.restitution,
// tangential friction imparts spin). Speed cap BALL.maxSpeed.
export function checkGoal(state)                        // → null | 'blue' | 'orange'  (team SCORED ON…
// …no: returns the team that CONCEDED? NO — returns the team that SCORED:
// ball fully past plane z = −ARENA.halfLength (blue's goal line) ⇒ 'orange' scored ⇒ returns 'orange'.
// Ball fully past +halfLength ⇒ returns 'blue'. Must be past by BALL.radius, within goal mouth.
```

Boat↔ball touches: handled in simulation.js via `collideOBBSphere` each tick.

## 7. shared/protocol.js

Compact JSON over WebSocket (text). Every message: `{ t: <type>, ... }`. Types (export as `MSG`):

```
C→S  hello    { name, boat, token? }                    // token = reconnect token from a previous welcome
C→S  config   { slot changes / bots / settings }        // host only; shape: { teamSize?, botsBlue?, botsOrange?, botSkill?, matchLength?, waveIntensity?, boat?, team? }
C→S  start    { }                                       // host only
C→S  input    { seq, tick, u: [throttle, steer, pitch, yaw, roll, buttons] }
              // buttons bitfield: 1 jump-held, 2 jumpPressed, 4 boost, 8 slide  (floats rounded to 3 dp)
C→S  ping     { cts }                                   // client ms timestamp

S→C  welcome  { id, token, host: bool, waveSeed, settings, lobby }
S→C  lobby    { players: [{id,name,boat,team,bot,ready,host}], settings, phase }
S→C  snap     { tick, ack, state }                      // ack = last processed input seq FOR THIS CLIENT
              // state: { boats: [[id, x,y,z, qx,qy,qz,qw, vx,vy,vz, wx,wy,wz, boost, flags], …],
              //          ball: [x,y,z, vx,vy,vz, sx,sy,sz],
              //          pads: <bitmask int>, score: [blue,orange], clock: <secs remaining, −1 in OT>,
              //          phase: 'countdown'|'kickoff'|'play'|'goal'|'over', count: <countdown secs, opt> }
S→C  event    { kind: 'goal'|'kickoff'|'matchEnd'|'explode', ... }  // goal: {team, scorer, pos}; matchEnd: {score, winner}
S→C  pong     { cts, st }                               // st = server sim time (seconds) at receipt
```

Flags bitfield (export as `BOAT_FLAGS`): 1 onWater, 2 onWall, 4 supersonic, 8 hasFlip,
16 dodging, 32 boosting, 64 jumpHeld. Export `encodeBoat(state, id)`, `decodeBoat(arr)`,
`encodeBall/decodeBall`, `packInput/unpackInput` used by BOTH ends — one codepath, zero drift.
All numbers rounded to 3 decimals via a shared `r3()` before send.

## 8. Server

### server/game/simulation.js
```js
export class Simulation {
  constructor({ waveSeed, waveIntensity, matchSettings })   // builds waves, wake, ball, match
  addBoat({ playerId, name, type, team, bot })              // → boatId (kickoff spawn position)
  removeBoat(boatId)
  setInput(boatId, decodedInput, seq)                       // stores latest input + seq (input dedup/ordering here)
  tick()                                                    // ONE 60 Hz step: match phase gates movement
                                                            // (countdown freezes boats), bots compute inputs (ai.js),
                                                            // stepBoat all, boat-boat + boat-ball collisions,
                                                            // wake deposit+step, stepBall, goals → match, pads
  get tickCount, simTime
  snapshot(forPlayerId)                                     // → snap payload (per §7) with that player's ack
  events                                                    // drained-by-caller array of event msgs since last tick
}
```
Boost pads: MOVE.pads (positions in constants) — floating rings; pickup radius, respawn ticks,
bitmask state in snapshot.

### server/game/match.js
`export class Match` — phases `lobby → countdown(3s) → play → goal(3.5s freeze+reset) →
countdown … → overtime (golden goal, clock −1) → over`. Kickoff placements from
MATCH.kickoffSpots per team size (mirrored ±z, facing ball); ball at center, zero vel. Clock in
ticks, scoring, `onEvent` callback. Unlimited-time lobby warmup (free play, no clock) until host starts.

### server/game/boat.js / server/game/ball.js
Thin server entities: wrap shared state + per-entity server concerns (input buffer for boats,
last-touch tracking on ball for scorer attribution). Keep them under ~80 lines each.

### server/game/ai.js
```js
export function botInput(sim, boatState, ball, difficulty, tick) // → input object (§5 shape)
```
Utility AI: nearest-to-ball attacker chases and shoots (steer to hit ball on ball→enemy-goal
line, dodge into ball when close + lined up, boost when chasing far), others rotate to back-post
on own half and face play; if ball moving fast toward own goal and bot is nearest defender →
drive to intercept line, jump/dodge save when arrival times align. Difficulty from AI constants:
reaction delay (ticks), aim noise (mulberry32-seeded per bot), boost usage. Bots use wake sense:
avoid crossing big wakes unless attacking. No cheating: bots emit normal inputs.

### server/net/rooms.js
`export class Room` — one room per server (friends over Tailscale). Player sessions keyed by
ws; join → slot (team with fewer humans), host = first joiner, reconnect tokens (crypto UUID)
with ROOM.reconnectGraceSec (bot takes over the boat meanwhile — flag it `bot:true, name+" 🤖"`);
rejoining reclaims the boat. Host leaving promotes next human. Handles lobby config msgs,
broadcasts lobby state. Rate-limit inputs (drop > 120/s), validate all messages (never trust
client floats: clamp to [−1,1], NaN-reject).

### server/index.js
Express + `ws` on ONE http server, port NET.port (3000), bind 0.0.0.0. Serves `client/dist`
when present (else a plain-text hint to run `npm run build`). WS at path `/ws`. 60 Hz sim loop
(setInterval + drift-corrected accumulator; never spiral: cap 5 catch-up ticks), 30 Hz snapshot
broadcast. On boot print all IPv4 interface addresses as `http://<ip>:3000`, tagging the
100.64.0.0/10 one as `(tailscale)`. `--headless [--ticks N] [--bots 6]`: no network, fill with
bots, run N ticks (default 18000 = 5 min), print score + perf stats (ms/tick), exit 0 —
this is the sim test harness.

## 9. Client

### client/src/net.js
`export class NetClient` — `connect({url, name, boat})`, emits `welcome/lobby/snap/event/close`
(tiny event emitter, `on(type, fn)`), `sendInput(input, seq, tick)` (rate-limited to 60 Hz),
`sendConfig(cfg)`, `sendStart()`. Ping every 2 s → maintains `rttMs` and `serverTime()` estimate
(server sim seconds NOW, ema-smoothed from pongs + snap ticks). WS URL: `ws(s)://location.host/ws`
(works in dev via Vite proxy and in prod).

### client/src/prediction.js
```js
export class Predictor {
  constructor(net)                       // builds its own waves (from welcome waveSeed) + local WakeField
  setOwnBoat(id, type, team)
  onSnapshot(snap)                       // buffer snapshots; for own boat: rewind to server state,
                                         //   replay inputs with seq > ack via stepBoat, then set
                                         //   smoothing offset (visual error decays 90%/100 ms; snap if > 3 m)
  sampleInput(inputMgr, tick)            // record input in ring buffer (seq++), return for sending
  predictTick(dt)                        // advance own boat one fixed step locally
  renderStates(nowServerTime)            // → { own: {pos,quat,…smoothed}, remotes: [...], ball, padMask, hud: {...} }
                                         //   remotes+ball: interpolate buffer at nowServerTime − NET.interpDelayMs,
                                         //   hermite for ball (vel available), slerp quats; extrapolate ≤ 100 ms on gap
}
```
Countdown/goal-freeze phases: prediction obeys `snap.phase` (no movement when frozen — mirror
simulation.js gating or you'll rubber-band at every kickoff).

### client/src/input.js
`export class InputManager` — keyboard + Gamepad API, **rebindable** (settings UI reads/writes
binding map, persisted localStorage `rw.bindings`). Defaults:
W/S throttle (and pitch down/up in air), A/D steer (yaw in air), Space jump, LShift boost,
LCtrl/C powerslide, Q/E air-roll-left/right, R ballcam toggle, Tab scoreboard, Esc menu.
Gamepad: left stick steer/pitch, RT/LT throttle/reverse, A jump, B slide, X boost, Y ballcam,
LB/RB air roll. `sample()` → §5 input shape (+ `ballcamPressed`, `scoreboard`, `menuPressed`
consumed by UI, not sent). Edge-detection for jumpPressed lives here.

### client/src/main.js
Bootstrap: renderer (WebGL2, ACESFilmicToneMapping, outputColorSpace sRGB, PCFSoftShadowMap,
pixelRatio capped by quality), scene, loop:
fixed 60 Hz prediction accumulator (send input + predictTick) decoupled from rAF render;
per-frame: advance local wake (own+remote boats), update water/sky/effects/HUD, ballcam camera
(smooth chase: behind own boat looking at boat, or boat→ball framing when ballcam on; FOV from
settings; camera shake on goals/landings if enabled). Quality presets LOW/MED/HIGH from
settings (shadow map 0/1024/2048, water grid 96/160/224 segments, particle multiplier, bloom off/on/on,
pixelRatio cap 1/1.5/2). Wire lobby → game start. Show ping + `waiting for server` states.

### client/src/rendering/  (one file per item)
- `water.js` — `createWater(waves, quality)` → `{ mesh, update(t, wakeField, sunDir) }`.
  Custom ShaderMaterial: vertex displaces a (re-centered on camera? no — arena-sized, fine)
  plane grid by the SAME Gerstner formula (components passed as uniforms from
  `waves.uniformsArray()`) + wake DataTexture height; fragment: deep/shallow water colors,
  fresnel env reflection (uses scene envMap from sky.js), sun specular (Blinn), foam where
  wake > threshold OR Gerstner jacobian pinches (crests) — foam is bright, slightly emissive;
  subtle animated procedural detail normals (two scrolling noise octaves computed in-shader).
  Outside the arena walls, extend a second, cheaper ring mesh to the horizon (same waves, no wake).
- `sky.js` — `createSky(renderer, scene)` → `{ sunDir, update() }`: procedural gradient sky dome
  (or three/addons Sky), sun disc, hemisphere + directional light (castShadow, tuned
  shadow camera covering arena), PMREM env from the sky for reflections. Late-afternoon look.
- `boats.js` — `createBoatMesh(type, teamColorHex)` → `THREE.Group` sized EXACTLY to
  BOATS[type].hitbox (silhouette = hitbox: tests of fairness are visual). Procedural geometry,
  smooth-shaded, MeshPhysicalMaterial (clearcoat hulls, metal rails, glass windshields):
  jetski (seat, handlebars, hull with chine), speedboat (v-hull, windshield, outboard),
  pontoon (two tubes, flat deck, rail, bimini frame), yacht (hull, cabin w/ windows, bow rail).
  Team color as accent stripes + hull tint; name sprite anchor at `group.userData.nameAnchor`;
  stern position for wake/boost at `userData.stern`. No flat shading; bevels/fillets where cheap.
- `ball.js` — `createBallMesh()` → beach ball: sphere, 6-gore alternating colors via small
  procedural CanvasTexture, clearcoat, slight translucency; `update(state)` applies pos + spin.
- `arena.js` — `createArena()` → Group: waterline buoy-rope perimeter, glass wall panels
  (fresnel-ish transparent material, visible but not occluding), goal structures (frame +
  procedural net using LineSegments, team-colored glow), floating boost-pad rings at MOVE.pads
  (spin/bob animation via `update(t, padMask)` — dim when consumed), a few distant bleacher
  barges outside the walls for parallax. Everything procedural.

### client/src/effects/
`effects.js` facade `createEffects(scene, quality)` → `{ update(dt, states), goalExplosion(pos, colorHex),
onEvent(evt) }` plus internal modules as needed (`particles.js` pooled GPU point sprites):
bow spray when planing fast (emit from bow, velocity-inherited), landing splash scaled by
impact speed, boost flame + trail from stern anchor, wake foam handled by water shader,
goal explosion (radial foam ring + spray column + camera shake hook), supersonic speed lines.
All pooled; zero allocation per frame in steady state.

### client/src/ui/
- `lobby.js` — DOM overlay: name entry (persisted), boat picker (4 cards w/ stat bars:
  speed/turn/mass/size), team picker, host panel (team size 1–3, bots per team, bot skill,
  match length, wave intensity), player list w/ ready states, START for host. Clean dark
  nautical style, no framework — hand-rolled DOM in JS, one shared stylesheet `ui/style.css`.
- `hud.js` — boost gauge (radial), score + clock (center top), speed (+SUPERSONIC flare),
  flip indicator dot, ping, kickoff countdown numerals, goal banner, name tags above remote
  boats (projected 3D→2D, hidden behind camera), spectate hint when demolished/disconnected.
- `scoreboard.js` — Tab overlay: per-player goals/saves/touches/ping.
- `settings.js` — Esc menu: FOV slider, camera shake toggle, wave-intensity VISUAL detail
  (never physics), colorblind palette toggle (blue/orange → cyan/magenta swaps via CSS var +
  material color swap), quality preset, key rebinding UI, ping graph toggle. Persist
  localStorage `rw.settings`, `export const settings` reactive store (get/set/subscribe).

### client/index.html
Vite entry: `<div id=app>` (canvas mounts here) + `<div id=ui>` overlay root, loads
`/src/main.js`, dark background, viewport meta, favicon emoji ⚓ inline SVG data URI.

## 10. Tests (vitest, in /tests)

- `waves.test.js` — same seed ⇒ identical heights at 100 random points/times across two
  independent `createWaveField` instances; different seeds differ; heights finite & bounded;
  gradient matches numeric differentiation within 1e−3.
- `boatSim.test.js` — the state-machine checklist of §5: first-jump only on surface; flip
  window expires at exactly 1.5 s airborne; wall touch resets flip; double jump preserves
  vertical velocity, dodge zeroes it; side dodge imparts lateral impulse; stall consumes flip
  without impulse; no third jump; flip-cancel kills dodge pitch rotation; determinism (two
  identical replays ⇒ identical state hash).
- `buoyancy.test.js` — boat dropped from 2 m settles floating near design draft (|y−eq| < 0.15
  within 5 s, oscillation decaying); rolled 25° rights itself; planing: ride height at 25 m/s
  > ride height at 5 m/s; ball bobs (never sinks below −2·radius, never flies off).
- `sim.test.js` — headless Simulation: 6 bots, 3600 ticks, no NaN in any state, ball stays in
  arena bounds, at least one boat touch; goal reset returns everyone to kickoff spots.

## 11. Definition of done (v1)

`npm install && npm start` → open `http://<tailscale-ip>:3000` on two laptops → both pick
boats, host adds 2 bots, starts 2v2 → countdown, kickoff, waves rolling, wakes launch boats,
jumps/dodges/air-roll feel RL-crisp at 30 ms RTT, boost aerials work, goals explode, score,
clock, overtime, rematch → no console errors, 60 fps on an M-series laptop at MED.
