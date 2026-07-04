# Rocket Wake — V2 Overhaul Contract (John's feedback round)

Addendum to DESIGN.md; where they conflict, THIS file wins. Same ground rules (ESM, three
math, shared/ determinism, no placeholder code, hot paths allocation-free).

John's verdict on v1: water feels like "moving solid terrain", boats noclip through waves,
ball sinks and lacks loft, wake invisible, A/D inverted, boats don't look real, stadium low
effort, no replay, lobby not Rocket League enough. V2 fixes ALL of it. Aesthetic target:
**cartoony-premium UI, realistic water/physics feel.**

## 0. New constants (already applied to shared/constants.js — import, never redefine)

`BALL`: gravityScale, maxSubmergeFrac, loftCarry, skimRestitution, squashTime (visual).
`WAVES.amplitudes`: reduced ~60% (calm ambient swell — the boats make the waves now).
`WAKE`: grid 128×192, waveSpeed (wave-equation c, m/s), damping, injection scales
(jumpRing/landRing/ballRing/goalShockwave), vHalfAngleDeg, lobeSideFrac, centerFrac,
depositRate/maxHeight raised.
`MATCH.goalResetSeconds = 7` (replay window).
`REPLAY`: { bufferSeconds, playbackRate, leadInSeconds }.
`STADIUM`: bowl dims/tiers/sway. `CROWD`: counts per quality, section layout, egg palette.
`AUDIO`: default levels. `BUOY.dampingRatio` raised; every BOATS entry now has SIX buoyPoints
(4 corners + bow center + stern center).

## 1. Steering canon (the A/D fix) — shared/boatSim.js + tests

Canonical rule, world Y-up, boat forward = local +Z, chase camera behind the boat:
**input.steer = +1 (the D key / stick right) must move the nose toward SCREEN RIGHT, which is
a NEGATIVE rotation about world +Y when facing +Z** (clockwise seen from above; nose swings
from +Z toward −X). The current code has it backwards (positive yaw about +Y = screen LEFT).
Fix in shared/boatSim.js (water yaw rate AND air yaw torque AND the alignment logic if it
references steer). Do NOT fix it in input.js — the input layer's A=−1/D=+1 mapping is correct
and gamepads share it.
**Car-like reverse**: when local forward velocity < −0.5 m/s, effective steer sign flips
(back up like a car/RL, not like a tank).
Verify empirically FIRST (script: face +Z, steer +1, 1 s → assert forward vector rotated
clockwise-from-above: cross(fwd0, fwd1).y < 0), fix, then lock with tests: forward-drive
steer=+1 ⇒ clockwise; reversing steer=+1 ⇒ counterclockwise heading change; air yaw same
convention. Also verify ai.js still aims correctly after the flip (its signed-angle steer
must match the new canon — fix its sign if needed, then headless 6-bot run must still produce
touches + goals).

## 2. Boats LIVE IN the water, not on terrain

- **Surface unification** (client/src/rendering/water.js): vertex shader displacement becomes
  PURE VERTICAL — exactly sum(amp·cos(k·(d·p) − ω·t + φ)) + wake texture height, matching
  shared/waves.js `height()` to the digit. DELETE the horizontal Q displacement from the
  vertex stage (keep q only for crest-pinch foam/normal styling in the fragment). Result: the
  rendered surface IS the physics surface; hulls sit exactly on visible water.
- **Buoyancy** (shared/buoyancy.js): consume 6 points; dampingRatio from constants; slightly
  stronger vertical damping near equilibrium so hulls track the surface crisply instead of
  slicing through crests. Planing unchanged.
- **Visual waterline lock** (client/src/main.js render step, own+remote boats): when a boat's
  flags say onWater, nudge the RENDERED y (never the sim state) toward
  waves.height+wake at its (x,z) by up to ±0.25 m — kills any residual hull/wave clipping.
- **Wave-slope rocking**: already emerges from point buoyancy; verify visibly after the
  damping change (a resting boat must visibly pitch/roll with each swell).

## 3. Beach ball (shared/ballSim.js + client/src/rendering/ball.js)

Physics: gravity × BALL.gravityScale while airborne (floaty hang). **Never fully submerges**:
if center drops below surface − maxSubmergeFrac·radius, clamp position to that depth and
apply an upward pop (overdamped spring, splash-worthy vertical velocity) — it can bobble
down, never disappear. Boat hits: add loftCarry × |impulse| extra UPWARD component so touches
launch it skyward like RL. **Crest skimming**: impacting water shallow (<20° incidence) and
fast (>12 m/s) ⇒ skip off the surface with skimRestitution (beach balls skip; delightful and
real). Magnus raised per constants.
Visual (ball.js): squash-and-stretch on any impact (scale 1.25 along impact normal inverse,
recover in BALL.squashTime with overshoot), visible gore spin, wet sheen band at the
waterline while floating.

## 4. The water IS the wake — real ripple simulation (shared/wake.js)

**John's direction: calm ambient water; most wave action comes FROM the boats.** Two changes:

(a) Ambient Gerstner is now a gentle swell: WAVES.amplitudes reduced ~60% (already in
constants), longer-feeling, never launches anyone by itself. Host wave-intensity slider
still scales it for chaos lovers.

(b) shared/wake.js becomes a true 2D WAVE-EQUATION solver (same class name/interface —
WakeField — so nothing upstream renames): grid upgraded to WAKE.gridW×gridH = 128×192
(0.625 m cells), classic two-buffer scheme
  next[i] = damping · ( (cur[l]+cur[r]+cur[u]+cur[d])/2 − prev[i] )
with WAKE.waveSpeed (CFL-checked vs DT — assert c·dt/dx < 0.7 at module init), per-step
exponential damping, and **REFLECTIVE boundaries at the arena walls and goal cavities**
(boundary cells mirror their inner neighbor — Neumann): wakes visibly bounce off the glass
and roll back, then disperse. Deterministic: fixed-order loops, no randomness; step(dt)
subdivides into fixed sub-steps if needed for CFL. deposit() becomes inject(x, z, amount,
radius) (velocity injection into the field; keep a deposit() alias). depositBoatWake keeps
its Kelvin-V shape: two lobes ±hitbox-width·lobeSideFrac off the stern angled vHalfAngleDeg
from the velocity axis + centerFrac turbulence straight behind.

**Everything injects**: boat wakes (∝ speed), jump take-offs (small ring), landings (ring ∝
impact speed), ball water impacts (ring ∝ impact), the ball resting/bobbing (tiny periodic),
goal explosion (big expanding shockwave ring from the goal mouth — boats FEEL it). Server
injects from sim events (deterministic); client mirrors from rendered states + events.
Buoyancy already samples waves+wake, so returning wall-ripples rock boats and bob the ball
near walls. This field is the star of the game feel — crossing a fresh wake at speed still
launches you (physics, not visuals).

Fragment shader: wake height + its time-derivative drive BRIGHT churned foam with streaky
detail that outlives the height bump, so a fast drive-by paints an unmissable white V and
wall reflections show interference patterns. Rooster-tail spray from the stern above 20 m/s
(effects.js, velocity-inherited, sun-lit).

## 5. Stadium: floating FIFA bowl with egg crowd (client/src/rendering/arena.js)

Replace sparse barges with a full elliptical bowl OUTSIDE the glass walls: 4 tiers of stands
on all sides with corner sections, roof lip, light masts, two jumbotrons (canvas texture:
score + clock, updated ~1 Hz from arena.update args). The whole bowl is a FLOATING ring —
sample waves at 3 probe points → gentle roll/pitch/heave (STADIUM.sway*), visibly alive with
the water. **Crowd**: InstancedMesh egg spectators (CROWD.count by quality; per-instance
color: blue bank behind blue goal, orange behind orange, mixed sides + rare rainbow eggs),
animated in the vertex shader via onBeforeCompile: per-instance phase idle bob; `uExcite`
(0..1) + `uExciteTeam` uniforms ramp jump height; `uWave` runs a traveling stadium-wave pulse
around the bowl during quiet play. arena.update(t, padMask, mood) — mood {excite, team,
wave} supplied by main.js from events (goal ⇒ scoring team's banks erupt for ~6 s; save/big
touch ⇒ small pop). Boost pads: bob on waves.height + tilt to waves.normal, spin, glow pulse
on respawn. Water-line wall foam: water.js fragment adds a churned band where the surface
meets walls/goalposts (distance-to-wall uniform math, animated), and effects.js emits
occasional splash bursts at wall points where wave height peaks (main samples 8 fixed wall
probes per frame, fires when crest > threshold).

## 6. Real boat models (client/src/rendering/boats.js)

Assets at client/assets/models/<type>/{model.glb, diffuse.jpg, normal.png, roughness.png,
metallic.png} for jetski/speedboat/pontoon/yacht (already decimated; GLBs have NO materials —
build MeshStandardMaterial from the texture files, sRGB diffuse, envMapIntensity ~1.2).
`createBoatMesh(type, teamColorHex)` keeps its sync signature: returns the Group immediately
containing a minimal placeholder hull; GLTFLoader swap-in when ready (cache+clone per type;
one load per type ever). MODEL_TUNE table per type: yawOffset (models face unknown axis —
find long axis, orient bow to +Z; John/screenshot pass corrects via this one table),
yOffset (waterline), uniform scale so model LENGTH == BOATS[type].hitbox[0] exactly (hitboxes
and physics are UNCHANGED — fairness). Team identity on real models: tinted trim (rim-light
shell or hull-stripe mesh), team pennant, underglow puck at night— keep it classy, the model
textures stay dominant. castShadow on, anchors (stern/bow/nameAnchor) preserved.
Lobby thumbnails: expose `getBoatThumbnail(type) → Promise<dataURL>` (tiny offscreen renderer,
one frame per type, cached) for lobby cards.

## 7. Goal replays (client/src/replay.js, wired by main.js)

Ring buffer of decoded snapshots (REPLAY.bufferSeconds at 30 Hz, preallocated, reused
arrays). On goal event: freeze-window cinematic — timeline from goalTick − leadInSeconds to
goalTick + ~1 s, played at REPLAY.playbackRate using the same interpolation math as
prediction (reuse, don't duplicate: import the lerp helpers), cinematic camera (slow orbit
arc framing ball + scorer, cut to low water-level angle for the final second), letterbox bars
+ "REPLAY" badge + scorer name via hud.js hooks, fade out when server countdown arrives.
API: createReplay(deps) → { onSnapshot(snap), onEvent(evt), get active(), update(dt, camera)
→ boolean } (true = replay owns the camera this frame; main.js skips chase cam + marks HUD).
Server MATCH.goalResetSeconds is 7 — the replay must fit and exit gracefully if a countdown
arrives early (rematch edge cases).

## 8. Procedural audio (client/src/audio.js — new, self-contained)

WebAudio, zero asset files, unlocked on first user gesture (`resume()`):
engine (own boat: detuned saw pair → lowpass; pitch+gain by speed/throttle, muffled
underwater-ish when hull deep), boost roar (filtered noise swell + sub), wind by speed,
splash bursts (landing/wall, gain by impact), ball touches (membrane thump: sine pitch-drop +
click, distance-attenuated), goal horn (chord glide) + crowd eruption, countdown blips + GO,
supersonic transition whoosh, boost-pad pickup blip, UI hover/click ticks, crowd ambience
loop (shaped noise, swells with `excite`). API: createAudio(settingsStore) →
{ resume(), update(dt, renderStates, ownFlags), onEvent(evt), dispose() }. Reads volume keys
from settings (audio.master/sfx/crowd — settings UI adds three sliders). Distance
attenuation from camera position (passed in update). No allocations per frame.

## 9. Rocket League lobby + flow polish

- lobby.js/style.css/settings.js: RL energy — slanted team-color split panels, big condensed
  uppercase type, glossy chunky buttons with hover shine, boat cards using real model
  thumbnails (getBoatThumbnail) + stat bars, animated wave-crest divider, countdown-style
  "MATCH STARTING" transition. Cartoony-premium; the live 3D arena stays visible behind
  (lighter blur than v1). Settings adds: audio sliders, replay toggle.
- Flow (main.js + hud.js/scoreboard.js + server/net/rooms.js + server/game/match.js):
  match end screen gets REMATCH (host; sends start) / "waiting for host…" + LEAVE buttons;
  server auto-returns room to lobby phase 12 s after 'over' (broadcast lobby so every client
  shows the lobby UI again); "Leave match" becomes a clean SPA transition back to the lobby
  overlay (tear down game view, KEEP the websocket — no location.reload()); host migration:
  if the host socket closes, host passes to the next LIVE human immediately (reconnect does
  not steal host back); ResizeObserver on the canvas container replaces resize-event-only
  handling; supersonic FOV kick (+6°, 150 ms in, 400 ms out) and mild boost FOV (+3°).

## 10. Sky, clouds, atmosphere, ambient life (client/src/rendering/sky.js + effects)

Golden-hour realism, all procedural:
- **Clouds**: 2–3 FBM noise layers on the sky dome — broken cumulus band near the horizon,
  thin cirrus above, slow independent drift, sun-facing silver lining + warm underlit bases
  (sun elevation aware). Quality scales octaves. No billboards-only cheat for the main deck;
  a few soft billboard cumulus clusters MAY add parallax near the horizon.
- **Aerial perspective**: distance haze tinted warm toward the sun azimuth, cool away from
  it (replaces flat fog); horizon washout REDUCED (John: current look too pale).
- **Sun**: crisp disc + subtle glare sprite + water sparkle glints in the fragment shader
  (micro-glitter where view·halfway aligns).
- **Ambient life**: 4–6 gulls gliding lazy arcs high over the stadium (cheap flapping via
  vertex sin, spline paths, occasional cry in audio.js), stand pennants + team flags waving
  (vertex sway), faint mist bank far outside the bowl at water level.
- Effects detail pass: spray/foam particles get sun-tinted rim lighting, foam bubbles linger
  and pop on the surface after big splashes, splash rings double as wake-field injections
  (§4) so visuals and physics agree.

## 11. Verification gates (all must pass before done)

1. `npx vitest run` green (update tests to V2 canon INTENTIONALLY: steering direction tests
   per §1, ball never-submerge + loft, 6-point buoyancy equilibrium — no silent weakening).
2. `node server/index.js --headless --ticks 3600 --bots 4` ×2 → identical digests; and
   `--bots 6 --skill hard --ticks 18000` → ball touches AND ≥1 goal (bots must still play
   after the steering flip).
3. `npx vite build` green; built bundle imports clean.
4. Screenshot pass (done by the orchestrator, not agents): lobby reskin, each model floating
   at rest (rocking with swell, zero wave-through-deck), A/D direction on screen, wake V from
   a fast drive-by, ball loft + skim + never-submerged, pads bobbing, stadium + crowd idle /
   goal eruption, replay letterbox, rematch flow. Anything failing loops back as a fix task.
