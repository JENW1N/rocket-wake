# Rocket Wake — V5 Contract: .io flow, RL flip canon, universal-device performance

Addendum; where it conflicts with DESIGN.md/DESIGN-V2.md, THIS wins. Same ground rules
(ESM, shared/ determinism, allocation-free hot paths, current code = ground truth).

## 1. Performance: smooth on everything (client)

Target: 60 fps on M-series/desktop GPU at MED-HIGH, 40+ fps on weak integrated GPUs at LOW,
no hitching from GC or texture uploads.

- **Auto-quality governor** (main.js): rolling 2 s frame-time average; sustained > 22 ms ⇒
  step preset down (high→med→low→potato), sustained < 14 ms for 10 s ⇒ step up (never
  above the user's chosen setting — settings gains quality 'auto' as the DEFAULT, plus the
  explicit low/med/high which pin). New 'potato' floor tier: pixelRatio 1, shadows off,
  bloom off, water 96 segs, crowd 1200, particles 0.25×, no detail normals (water shader
  QUALITY_LOW define skips the noise octaves + sparkle). HUD shows current tier subtly;
  settings shows an FPS readout toggle.
- **Asset weight**: model.glb files still embed a duplicate diffuse (9–14 MB each). Strip
  embedded images via gltf-transform (toolchain in the scratchpad; verify TEXCOORD_0
  SURVIVES with inspect — this exact step once destroyed UVs; backups first). Target
  ≤ 4 MB per GLB. LOW/potato use diffuse at 512 (pre-generate <type>/diffuse-512.jpg) and
  skip normal/roughness maps.
- **Render cost**: verify total draw calls < 120 at MED (merge any strays); crowd counts
  per tier from CROWD.counts (+ potato 1200); water per-fragment wake taps skip at potato
  (vertex-level only); bloom only ≥ med; ensure zero per-frame allocations remain in
  main/update paths (heap-snapshot or manual audit of the frame path).
- **Never** change physics/tick logic for perf — render-side only.

## 2. Rocket League flip canon, 1:1 (shared/boatSim.js)

RESEARCH FIRST (WebSearch: RLBot physics docs, samuelpmish/RLUtilities notes, RL wiki dodge
mechanics), then port to our units (RL uu → m is 1:100; our scale ≈ 2× RL car scale; keep
OUR existing magnitudes as the base — the point is the RULES, ratios and axis behavior, not
raw numbers). Canon behaviors to implement exactly:

- **Dodge direction & torque**: stick direction (pitch/yaw+steer) normalized in CAR frame
  sets both the flip torque axis AND the impulse; diagonal flips are first-class (45°
  dodges must produce combined pitch+yaw rotation and diagonal impulse, like RL).
- **Dodge impulse rules** (RL canon): impulse is horizontal-only (car-local XY plane
  projected to world horizontal); FORWARD dodges get a speed-dependent multiplier
  (RL: ×(1 + 0.9·forwardFrac) style — research exact curve); BACKWARD dodges stronger
  (backDodgeMul exists); dodging while moving adds to velocity but total stays under
  maxSpeed cap. Vertical velocity: RL zeroes vz ONLY if vz would be reduced... research
  the actual rule (RL: dodge sets vz to 0 if |vz| small / applies -0.35·vz style damping —
  get it right and document it in-code with the source).
- **Flip cancel**: holding opposite PITCH cancels ONLY the pitch component of the flip
  torque (yaw/roll components continue). This is what makes **half-flips** possible:
  back-dodge → cancel at ~90° → air-roll 180° → land forward. Must work with our timings.
- **Speed flip**: diagonal front dodge + immediate cancel + roll — falls out of correct
  diagonal torque + pitch-only cancel; verify with a scripted input test that reproduces
  the technique (ends faster than plain boost, minimal height loss).
- **Tornado spin**: holding air-roll while deflecting pitch/yaw stacks body-frame torques
  up to MOVE.maxAngVel — verify sustained corkscrew rotation is achievable (test: 2 s of
  airroll+pitch input reaches and holds near maxAngVel with combined axis).
- **Stall** unchanged; **flip window/reset** rules unchanged.
- Tests: each technique gets a scripted-input test (half-flip lands forward within X°,
  speed-flip beats plain-drive distance, diagonal dodge axis ≈ 45° ±5°, forward-dodge
  speed multiplier curve, cancel leaves yaw component intact). Determinism replay stays.

## 3. .io flow: jump in → name → PLAY (client + server)

Feel: cartoony, instant, zero friction — agar.io/krunker energy with our nautical look.

### Server (net layer rework — rooms.js becomes a room MANAGER + queue service)
- **Session layer**: hello {name, token?, auth?} → session. Messages route pre-room
  (menu/queue) or in-room (existing flow, unchanged shapes).
- **Rooms**: multiple concurrent Room instances (id, playlist, Simulation each). Lifecycle:
  created on match-found / freeplay request; destroyed when empty. The 60 Hz loop drives
  all live sims (perf fine: ~0.14 ms/tick each; cap concurrent rooms at 16).
- **Playlists**: freeplay (instant solo room, bots addable via existing config), casual-1/2/3,
  ranked-1/2/3. Queue: FIFO; casual auto-fills remaining seats with medium bots after 15 s;
  ranked requires signed-in sessions, matches within ±150 MMR expanding +100/10 s, never
  bot-fills. **Private match** (the current friend-lobby flow) stays: create → 4-letter
  room code → friends join by code. This is how tailnet friend games keep working.
- **Accounts** (self-hosted, simple): server/data/accounts.json via a tiny store module —
  register/sign-in with name+password (node crypto scrypt hash), session token returned;
  per-playlist MMR (Elo, K=32, team-average, start 1000) + W/L. NO email, NO OAuth.
  Rate-limit auth attempts. Guests play everything except ranked.
- **Protocol additions**: auth {name, pass, register?} → authOk {token, profile} / authErr;
  queue {playlist} → queued {playlist, pos}; matchFound {roomId, playlist, countdown};
  dequeue; freeplay {}; privateCreate {} → roomCode; privateJoin {code}; leaveRoom →
  back to menu (session persists); profile pushes after ranked matches (mmr delta).

### Client
- **Main menu** (new ui/menu.js, replaces lobby-as-landing): big ROCKET WAKE logo over the
  live orbiting arena, one name field (persisted), giant PLAY panel: FREE PLAY · 1v1 ·
  2v2 · 3v3 with a Casual/Ranked toggle (ranked greyed for guests with a "sign in" chip),
  PRIVATE MATCH (create/join by code — opens the EXISTING lobby UI inside the room).
  Sign-in modal (name/pass, register toggle). Queue overlay: playlist, elapsed, animated
  wave dots, CANCEL; match-found flash → countdown → game. Post-match: scoreboard gains
  PLAY AGAIN (re-queue same playlist) / MENU buttons; ranked shows MMR ±delta.
- **Cartoony pass** (style.css + menu): chunkier rounded shapes, bouncy hover/press
  transforms, brighter accent palette, wave-crest motifs, playful button wobble — UI is
  cartoony; the 3D water/boats stay realistic (John's split).
- net.js: new message helpers; reconnect keeps session + room. prediction/replay/game
  loop untouched by the flow change (room join hands off to the existing in-room path).

### Non-negotiables
- Private-match friend flow keeps working over the tailnet exactly as today (code entry).
- Headless mode + all existing tests keep passing; new Room-manager unit test (two fake
  clients queue casual-1 → matched into one room; ranked guest rejected; bot fill fires).
- Determinism per-room unchanged.
