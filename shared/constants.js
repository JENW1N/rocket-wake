// Rocket Wake — single source of tuning truth.
// Units: meters, seconds, radians, kg. Y up. See DESIGN.md §0 for the coordinate contract.

export const TICK_RATE = 60;
export const DT = 1 / TICK_RATE;
export const SNAPSHOT_RATE = 30;

export const GRAVITY = 16; // m/s² — floatier than Earth, RL-feel at boat scale

export const ARENA = {
  // V7 full upsize (John): +25% field, goals scaled past RL-proportional so they
  // finally read right against boat lengths.
  halfWidth: 50,   // x extent  (field is 100 m wide)
  halfLength: 75,  // z extent  (field is 150 m long; blue goal at z=-75, orange at z=+75)
  ceiling: 30,
  cornerRadius: 10,  // vertical quarter-cylinder ramps at the four wall-wall corners
  wallRestitution: 0.45,   // boats
  goal: {
    width: 28,   // opening in the end wall, centered on x=0
    height: 10,
    depth: 7     // cavity behind the goal line
  }
};

export const WATER = { level: 0 };

export const WAVES = {
  defaultSeed: 1337,
  componentCount: 5,
  // Geometric ladder of Gerstner components; amplitudes scaled by match waveIntensity (0..2).
  wavelengths: [34, 21, 13, 8, 5],
  // V2: calm ambient swell — the boats make the waves now (wake field is the star).
  amplitudes: [0.16, 0.10, 0.055, 0.03, 0.02],
  steepness: 0.32,        // Q factor cap per component (keep ≤0.35: physics samples ignore horizontal displacement)
  directionSpread: 0.9,   // radians of jitter around the primary swell direction
  gravity: 9.81           // used only for the dispersion relation (visual wave speeds)
};

// V2: the wake field is a true 2D wave-equation sim (ripples travel, REFLECT off walls,
// interfere, disperse). CFL: waveSpeed·DT/cellSize = 7/(60·0.625) ≈ 0.19 — safely < 0.7.
export const WAKE = {
  gridW: 160,           // 100 m / 160 = 0.625 m cells (V7 upsize keeps ripple fidelity)
  gridH: 240,           // 150 m / 240 = 0.625 m cells
  cellSize: 0.625,
  waveSpeed: 7,         // wave-equation c (m/s) — ripple travel speed
  dampingHalfLife: 1.6, // seconds for ripple amplitude to halve
  decayTau: 2.5,        // legacy pre-V2 key (kept for API compatibility)
  diffusion: 0.08,      // legacy pre-V2 key
  maxHeight: 1.8,
  depositRate: 0.10,    // stern deposit per (m/s of boat speed) per second
  depositMinSpeed: 5,
  radiusScale: 0.9,     // deposit radius = boat width * radiusScale
  // Kelvin-V shape
  vHalfAngleDeg: 19,
  lobeSideFrac: 0.55,   // lobe lateral offset = width * this
  centerFrac: 0.4,      // center turbulence amount vs lobes
  // Everything-touches-the-water injection scales
  injectJumpRing: 0.25,
  injectLandPerSpeed: 0.035,  // × downward impact m/s
  injectBallPerSpeed: 0.06,   // × ball impact m/s (John: ball ripples must READ)
  injectGoal: 1.2,            // goal-mouth shockwave ring
  // V3: boats DISPLACE water — moving hull pressure dipole + heavier stern churn
  bowPush: 0.45,              // bow mound injection ∝ speed (water visibly parts)
  sternTrough: 0.3,           // matching negative injection just behind the hull
  foamChargeRate: 1.7,        // client foam memory: charge speed from |height|+|dH/dt|
  foamDecayTau: 3.2           // seconds — churned-streak persistence (the visible trail)
};

export const BUOY = {
  dampingRatio: 0.5,   // V2: crisper surface tracking — hulls ride waves, never slice them
  rideHeightBias: 0.15,   // V3: hulls sit this fraction of draft HIGHER than neutral buoyancy
  uprightTorque: 16,      // V3: bottom-heavy self-righting while in water (per unit mass·g·m)
  uprightDeadband: 0.92,  // no righting assist when body-up·world-up exceeds this (level enough)
  planingMinSpeed: 9,
  planingCoef: 0.011,   // lift = coef * mass * speed² * proximity, capped below
  planingMaxLift: 1.35, // × (mass·GRAVITY)
  dragQuad: 0.9,        // quadratic water drag coefficient (× submergedFraction)
  angularDrag: 2.2,     // angular velocity damping while in water (per second)
  contactBand: 0.55     // hull point within this of the surface counts as "on water"
};

// Hitboxes are FULL extents [length(z), width(x), height(y)]; silhouettes must match (fairness).
// buoyPoints are body-local [x, y, z] hull sample offsets; draft = design floating depth (m).
function boat(o) { return Object.freeze(o); }
export const BOATS = Object.freeze({
  jetski: boat({
    label: 'Jetski', mass: 90, hitbox: [2.9, 1.9, 0.95], draft: 0.32, wakeFactor: 0.55, // V7.4: Octane proportions — flat wide roof, dribble platform
    maxSpeed: 33, throttleAccel: 17, reverseSpeed: 12,
    turnRate: 2.9, turnRateHighSpeed: 1.6, grip: 6.5,
    boostAccel: 22, jumpImpulse: 8.5, airTorque: { pitch: 14, yaw: 9.5, roll: 15 },
    buoyPoints: [[-0.45, -0.42, 1.05], [0.45, -0.42, 1.05], [-0.45, -0.42, -1.05], [0.45, -0.42, -1.05], [0, -0.42, 1.24], [0, -0.42, -1.24]]
  }),
  speedboat: boat({
    label: 'Speedboat', mass: 150, hitbox: [3.8, 2.3, 1.0], draft: 0.38, wakeFactor: 1.15, // V7.4: Dominus — long and low
    maxSpeed: 36, throttleAccel: 16, reverseSpeed: 11,
    turnRate: 2.2, turnRateHighSpeed: 1.25, grip: 5.5,
    boostAccel: 23, jumpImpulse: 8.2, airTorque: { pitch: 12, yaw: 8.5, roll: 13 },
    buoyPoints: [[-0.62, -0.38, 1.5], [0.62, -0.38, 1.5], [-0.62, -0.38, -1.5], [0.62, -0.38, -1.5], [0, -0.38, 1.76], [0, -0.38, -1.76]]
  }),
  pontoon: boat({
    label: 'Pontoon', mass: 200, hitbox: [3.8, 2.7, 1.15], draft: 0.34, wakeFactor: 0.85, // V7.4: Merc — the widest deck in the game
    maxSpeed: 28, throttleAccel: 12, reverseSpeed: 10,
    turnRate: 1.7, turnRateHighSpeed: 1.05, grip: 7.5,
    boostAccel: 18, jumpImpulse: 7.8, airTorque: { pitch: 10, yaw: 7.5, roll: 10.5 },
    buoyPoints: [[-1.15, -0.45, 1.6], [1.15, -0.45, 1.6], [-1.15, -0.45, -1.6], [1.15, -0.45, -1.6], [0, -0.45, 1.86], [0, -0.45, -1.86]]
  }),
  yacht: boat({
    label: 'Small Yacht', mass: 280, hitbox: [4.8, 2.8, 1.35], draft: 0.55, wakeFactor: 1.5, // V7.4: Plank — long flat slab (was 2.0 tall: dribbles were impossible)
    maxSpeed: 27, throttleAccel: 11, reverseSpeed: 9,
    turnRate: 1.5, turnRateHighSpeed: 0.95, grip: 6.0,
    boostAccel: 17, jumpImpulse: 7.4, airTorque: { pitch: 9, yaw: 7, roll: 9 },
    buoyPoints: [[-0.85, -0.7, 2.0], [0.85, -0.7, 2.0], [-0.85, -0.7, -2.0], [0.85, -0.7, -2.0], [0, -0.7, 2.3], [0, -0.7, -2.3]]
  })
});

export const MOVE = {
  maxSpeed: 50,            // V7: +8% pace for the upsized field
  supersonicSpeed: 46,
  supersonicHysteresis: 2,
  maxAngVel: 5.5,
  boostStart: 34,
  boostMax: 100,
  boostConsumption: 33,    // per second held
  boostRegen: 4,           // passive per second
  jumpHoldTime: 0.18,      // extra hold-force window after first jump
  jumpHoldAccel: 14,
  jumpDetachTicks: 6,      // buoyancy/surface reattach suppressed after a jump (spring must not recapture)
  doubleJumpImpulse: 6.5,
  dodgeImpulse: 10,
  backDodgeMul: 1.25,
  dodgeAngVel: 9.7,        // ~2π over the dodge duration
  dodgeDuration: 0.65,
  dodgeDeadzone: 0.35,
  flipWindow: 1.25,        // V7.5: RL-canon dodge window (was 1.5)
  surfaceGraceTicks: 2,
  angDamp: 3.0,            // air angular damping when no input on an axis (per second)
  wallDriveMinSpeed: 12,
  stickAccel: 22,          // toward wall while attached
  alignTorque: 18,         // up-vector alignment spring on surfaces
  slideGrip: 1.2,          // lateral grip while powersliding (vs BOATS.grip)
  // Floating boost rings: [x, z, big?]. Small +12 (4 s respawn), big +100 (10 s respawn).
  pads: [
    [-37.5, 0, 1], [37.5, 0, 1],
    [-19, -37.5, 0], [19, -37.5, 0], [-19, 37.5, 0], [19, 37.5, 0],
    [0, -52.5, 0], [0, 52.5, 0]
  ],
  padSmallAmount: 12,
  padBigAmount: 100,
  padSmallRespawn: 4,
  padBigRespawn: 10,
  padRadius: 2.2
};

export const BALL = {
  radius: 1.89,      // V7.1: John — 10% smaller on the upsized field
  mass: 12,
  spawnHeight: 3.2,
  buoyFactor: 2.2,     // × mass·g at full submersion — beach ball floats high
  buoyDamp: 1.6,       // vertical damping in water
  dragQuad: 0.055,     // quadratic air/water drag (it's big and light)
  magnus: 0.38,
  spinDamp: 0.35,      // per second
  // V2 beach-ball feel
  gravityScale: 0.62,     // × GRAVITY while airborne — floaty hang time
  maxSubmergeFrac: 0.35,  // legacy V2 key (superseded by restFloatFrac/maxPressFrac)
  loftCarry: 0.5,         // extra upward fraction added on boat hits — RL-style launches
  skimRestitution: 0.55,  // shallow fast water impacts skip off the surface
  squashTime: 0.15,       // visual squash-and-stretch recovery (client only)
  // V3 (John round 2): the ball NEVER goes under.
  restFloatFrac: 0.8,     // free-float equilibrium: center at surface + this·radius (rides on top)
  maxPressFrac: 0.334,    // pressed by a boat: center never below surface + this·radius (⅓ ball max)
  spinPickup: 1.1,        // tangential-friction spin cap (rebalanced for the low touch restitution)
  ccdMinSpeed: 8,        // relative boat↔ball speed above which swept collision substeps engage
  restitution: 0.72,   // walls/posts
  touchRestitution: 0.3,  // boat contact — RL car-ball touches are barely elastic
  spinPaddle: 0.4,
  deckGrip: 0.7,       // V7.4 dribble: per-tick pull toward hull velocity on soft top contacts — the wave-surge absorber (RL has flat ground; we don't)
  psyonix: 0.55,       // V7.4 ball-only flattened touch impulse scale (RL model; beach = softer pop)        // floating spin swims the ball (ω × up drift — visible, not silly)
  floatSpinDampMul: 0.35, // water keeps spin alive — damp far slower while afloat
  carryFactor: 0.65,   // fraction of boat velocity added on touch (RL-ish powered touches)
  hitElasticity: 1.45, // impulse scale boat→ball
  maxSpeed: 46,
  maxSpin: 6
};

// Ball modes: BALL above is the BASE (beach-ball classic); a mode overlays deltas.
// Effective params = { ...BALL, ...BALL_MODES[mode] }. Radius/mass stay identical
// across modes (hitbox fairness); float behavior stays "sits in the water".
export const BALL_MODES = Object.freeze({
  soccer: Object.freeze({
    label: 'Soccer — Trionda',   // default: Rocket League feel, FIFA 26 look
    gravityScale: 0.85,          // heavier arc than the beach ball
    dragQuad: 0.004,             // V7.4: RL ball drag is ~nothing (linear 0.03/s) — 0.028 quad parachuted every pop-up and long shot
    magnus: 0,                   // NO curve — launches fly dead straight (RL ball); spin is visual only
    spinDamp: 0.5, spinPickup: 1.65, // V7.4: inelastic contact shrank the Coulomb cap — restore the spinny read
    restitution: 0.8, touchRestitution: 0.03, hitElasticity: 1.0, carryFactor: 0, loftCarry: 0, psyonix: 1.0,
    buoyDamp: 2.0, restFloatFrac: 0.72, maxPressFrac: 0.22,
    skimRestitution: 0.45, maxSpeed: 50, maxSpin: 8
  }),
  beach: Object.freeze({ label: 'Beach Ball — classic' })
});
export const DEFAULT_BALL_MODE = 'soccer';

export const MATCH = {
  lengthSeconds: 300,
  countdownSeconds: 3,
  goalResetSeconds: 12,  // V9.6: entry 2.4 + lead-in ~4.4 + aftermath ~3.7 must FIT — 9s clipped the replay ending
  maxPerTeam: 3,
  // Kickoff spots per team size, for the team defending z<0 (blue); mirror z (and yaw) for orange.
  // [x, z, yawFacingCenter] — yaw 0 faces +z.
  kickoffSpots: {
    1: [[0, -54, 0]],
    2: [[-16, -47.5, 0.32], [16, -47.5, -0.32]],
    3: [[-16, -47.5, 0.32], [16, -47.5, -0.32], [0, -59, 0]]
  }
};

export const AI = {
  easy:   { reactionTicks: 22, aimNoise: 0.30, boostUse: 0.4, dodgeSkill: 0.3 },
  medium: { reactionTicks: 13, aimNoise: 0.14, boostUse: 0.7, dodgeSkill: 0.65 },
  hard:   { reactionTicks: 7,  aimNoise: 0.05, boostUse: 0.95, dodgeSkill: 0.9 }
};

// V7.2 demolitions (RL rule): supersonic contact with an opponent explodes them.
export const DEMO = {
  minSpeed: 46,          // = MOVE.supersonicSpeed at contact
  respawnSeconds: 3,
  // blue-authored back-line respawn spots [x, z, yaw]; orange mirrors like kickoffs.
  // The spot farther from the ball is chosen (deterministic).
  respawnSpots: [[-18, -65, 0], [18, -65, 0]]
};

export const NET = {
  port: 3000,
  wsPath: '/ws',
  interpDelayMs: 100,
  inputRate: 60,
  snapshotBufferSize: 32,
  pingIntervalMs: 2000,
  reconnectGraceSec: 60,
  maxInputRate: 120        // server drop threshold
};

export const REPLAY = {
  bufferSeconds: 9,
  playbackRate: 0.8,       // near-realtime — the drama comes from the slow-mo kiss
  leadInSeconds: 3.8,
  postGoalSeconds: 3.6,    // V9.5 (John): longer aftermath — full explosion + scorer beat
  entryDelaySeconds: 2.4,  // V9.5 (John): the live explosion plays ALL the way out first
  slowMoRate: 0.32,        // playback rate inside the impact window
  slowMoWindow: 0.45       // ± seconds around the goal moment
};

export const STADIUM = {
  innerRx: 68,        // bowl inner half-width  (arena halfWidth 50 + moat)
  innerRz: 93,        // bowl inner half-length (arena halfLength 75 + moat)
  tiers: 6,           // V9.5 (John): +2 nosebleed decks — the bowl wraps the sky
  tierRise: 3.2,
  tierDepth: 4.5,
  baseHeight: 2.5,    // first tier above waterline
  swayDeg: 0.5,       // floating-bowl roll/pitch amplitude
  swayPeriod: 9,
  heaveAmp: 0.35
};

export const CROWD = {
  counts: { potato: 1500, low: 3200, med: 8500, high: 17000 }, // V9.5: nosebleeds seated too
  eggHeight: 0.55,
  neutralFrac: 0.35,  // mixed-color side sections
  rainbowFrac: 0.02   // rare party eggs
};

export const AUDIO = {
  master: 0.8,
  sfx: 1.0,
  crowd: 0.7,
  engine: 0.8
};

// V6 §2 — garage style pack. Wire format: small indices into these catalogs
// ({ p, t, f, r, pen, eng }), validated server-side by clamping. Hull paints
// multiply the model texture (white = factory livery). Trim shows in the garage;
// matches keep team-colored trim for readability.
// V6 §2 (RL paint rework, John): per-TEAM loadouts with team-locked primary
// grids — the blue-team boat literally cannot be painted orange. Wire format:
// { blue: {pri, acc, fin}, orange: {pri, acc, fin}, r, pen, eng } — all indices
// into these catalogs, validated server-side by clamping.
export const STYLE = Object.freeze({
  teamPaints: Object.freeze({
    blue: Object.freeze([0x2277ff, 0x35c4e8, 0x00d4ff, 0x1b4fd8, 0x123a8c, 0x59d6a8,
      0x2aa8a0, 0x7fe7ff, 0x8a6cff, 0x4d5fd0, 0x0e2a5c, 0xdfe9f5]),
    orange: Object.freeze([0xff7722, 0xff8a3d, 0xffb066, 0xe05a12, 0xb84a10, 0xffc14d,
      0xffe14d, 0xff5d3d, 0xd83a2a, 0xa03415, 0x7a2c0c, 0xf7e3cf])
  }),
  accents: Object.freeze([0xffffff, 0x22303a, 0xdfe6ea, 0xffe14d, 0x59d6a8, 0x35c4e8,
    0xff5d8a, 0x8a6cff, 0x00d4ff, 0xff8a3d, 0x123a8c, 0x4a1b0c,
    // V8 premium (shop.js owns rarity/price; indices ≥ SHOP.freeMax.accent)
    0xffd75e, 0xf7b2a0, 0xccff33, 0xdff6ff, 0x8f1122, 0x6a00ff, 0x39ff8c, 0x11151b]),
  // Display names (garage item cards; RL-style). EVERYTHING ships as COMMON
  // rarity for now (John: future items won't be, so tag the baseline).
  teamPaintNames: Object.freeze({
    blue: Object.freeze(['Team Blue', 'Lagoon', 'Cyan Surge', 'Regatta', 'Deep Navy', 'Seafoam',
      'Tidepool', 'Skybreak', 'Violet Reef', 'Twilight', 'Abyss', 'Pearl Mist']),
    orange: Object.freeze(['Team Orange', 'Sunrise', 'Apricot', 'Ember', 'Rust', 'Goldrush',
      'Solar', 'Coral Flare', 'Crimson Tide', 'Clay', 'Mahogany', 'Sandbar'])
  }),
  accentNames: Object.freeze(['White', 'Ink', 'Silver', 'Gold', 'Seafoam', 'Lagoon',
    'Pink Buoy', 'Violet', 'Cyan', 'Sunset', 'Navy', 'Driftwood',
    'Gold Chrome', 'Rose Gold', 'Neon Volt', 'Glacier Ice', 'Blood Tide', 'Ultraviolet', 'Toxic Reef', 'Midnight Chrome']),
  trailNames: Object.freeze(['Whitewash', 'Cyan Jet', 'Sunset Spray', 'Gold Rush', 'Sea Glow',
    'Pink Wake', 'Violet Stream', 'Blue Streak',
    'Molten', 'Emerald Wake', 'Royal Flush', 'Blacklight', 'Solar Flare', 'Ghost Wake']),
  finishes: Object.freeze(['gloss', 'matte', 'flake']),
  // V10 Paint Kit: procedural object-space decals — one definition fits every
  // hull, AI-generated or not. Recolored by the ACCENT slot.
  decals: Object.freeze(['none', 'center stripe', 'twin stripes', 'rally slash', 'bow fade', 'dot camo']),
  trails: Object.freeze([0xffffff, 0x00d4ff, 0xff8a3d, 0xffe14d, 0x59d6a8, 0xff5d8a, 0x8a6cff, 0x2277ff,
    0xff4400, 0x00ff88, 0xb15bff, 0x3300ff, 0xffaa00, 0xeeffff]),
  pennants: Object.freeze(['stripes', 'shark', 'wave', 'skull', 'bolt', 'anchor',
    'kraken', 'compass', 'chevrons', 'sunburst']),
  explosions: Object.freeze(['classic', 'frost', 'volt']),
  explosionNames: Object.freeze(['Classic Blast', 'Deep Freeze', 'Voltage']),
  engines: Object.freeze(['sport', 'deep', 'classic']),
  // V8.3 player banners (John's layered-waves standard, tinted by accent colors)
  banners: Object.freeze(['waves']),
  bannerNames: Object.freeze(['Standard Waves']),
  borders: Object.freeze(['none', 'steel', 'keel', 'gold']),
  borderNames: Object.freeze(['None', 'Steel Frame', 'Keel Stripe', 'Gold Regatta']),
  // V9.1 banner tags (John): exactly two, both auto-derived — level and founding year.
  tags: Object.freeze(['none', 'level', 'est']),
  tagNames: Object.freeze(['None', 'Level', 'Est. Year'])
});
export const DEFAULT_STYLE = Object.freeze({
  blue: Object.freeze({ pri: 0, acc: 0, fin: 0, dec: 0 }),
  orange: Object.freeze({ pri: 0, acc: 0, fin: 0, dec: 0 }),
  r: 0, pen: 0, eng: 0, gx: 0, ban: 0, banc: 2, bord: 0, tag: 0 // banc 2 = Silver (John's white-gray default)
});

export const TEAMS = Object.freeze({ blue: 0, orange: 1 });
export const TEAM_COLORS = Object.freeze({
  default: { blue: 0x2277ff, orange: 0xff7722 },
  colorblind: { blue: 0x00c8ff, orange: 0xff4dc4 }
});
