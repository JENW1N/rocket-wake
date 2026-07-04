// Rocket Wake — single source of tuning truth.
// Units: meters, seconds, radians, kg. Y up. See DESIGN.md §0 for the coordinate contract.

export const TICK_RATE = 60;
export const DT = 1 / TICK_RATE;
export const SNAPSHOT_RATE = 30;

export const GRAVITY = 16; // m/s² — floatier than Earth, RL-feel at boat scale

export const ARENA = {
  halfWidth: 40,   // x extent  (field is 80 m wide)
  halfLength: 60,  // z extent  (field is 120 m long; blue goal at z=-60, orange at z=+60)
  ceiling: 24,
  cornerRadius: 8,   // vertical quarter-cylinder ramps at the four wall-wall corners
  wallRestitution: 0.45,   // boats
  goal: {
    width: 18,   // opening in the end wall, centered on x=0
    height: 7,
    depth: 5     // cavity behind the goal line
  }
};

export const WATER = { level: 0 };

export const WAVES = {
  defaultSeed: 1337,
  componentCount: 5,
  // Geometric ladder of Gerstner components; amplitudes scaled by match waveIntensity (0..2).
  wavelengths: [34, 21, 13, 8, 5],
  amplitudes: [0.42, 0.26, 0.15, 0.08, 0.05],
  steepness: 0.32,        // Q factor cap per component (keep ≤0.35: physics samples ignore horizontal displacement)
  directionSpread: 0.9,   // radians of jitter around the primary swell direction
  gravity: 9.81           // used only for the dispersion relation (visual wave speeds)
};

export const WAKE = {
  gridW: 64,          // covers arena footprint: 80m / 64 = 1.25 m cells
  gridH: 96,          // 120m / 96 = 1.25 m cells
  cellSize: 1.25,
  decayTau: 2.5,      // seconds — exponential height decay
  diffusion: 0.08,    // per-step neighbor blend factor
  maxHeight: 1.4,
  depositRate: 0.055, // height per (m/s of boat speed) per second, deposited at the stern
  depositMinSpeed: 6, // below this a boat leaves no meaningful wake
  radiusScale: 0.9    // deposit radius = boat width * radiusScale
};

export const BUOY = {
  dampingRatio: 0.35,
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
    label: 'Jetski', mass: 90, hitbox: [2.6, 1.1, 1.3], draft: 0.32,
    maxSpeed: 30, throttleAccel: 16, reverseSpeed: 12,
    turnRate: 2.9, turnRateHighSpeed: 1.6, grip: 6.5,
    boostAccel: 22, jumpImpulse: 8.5, airTorque: { pitch: 14, yaw: 9.5, roll: 15 },
    buoyPoints: [[-0.45, -0.42, 1.05], [0.45, -0.42, 1.05], [-0.45, -0.42, -1.05], [0.45, -0.42, -1.05]]
  }),
  speedboat: boat({
    label: 'Speedboat', mass: 150, hitbox: [3.6, 1.5, 1.15], draft: 0.38,
    maxSpeed: 33, throttleAccel: 15, reverseSpeed: 11,
    turnRate: 2.2, turnRateHighSpeed: 1.25, grip: 5.5,
    boostAccel: 23, jumpImpulse: 8.2, airTorque: { pitch: 12, yaw: 8.5, roll: 13 },
    buoyPoints: [[-0.62, -0.38, 1.5], [0.62, -0.38, 1.5], [-0.62, -0.38, -1.5], [0.62, -0.38, -1.5]]
  }),
  pontoon: boat({
    label: 'Pontoon', mass: 200, hitbox: [3.8, 2.7, 1.25], draft: 0.42,
    maxSpeed: 26, throttleAccel: 11, reverseSpeed: 10,
    turnRate: 1.7, turnRateHighSpeed: 1.05, grip: 7.5,
    boostAccel: 18, jumpImpulse: 7.8, airTorque: { pitch: 10, yaw: 7.5, roll: 10.5 },
    buoyPoints: [[-1.15, -0.45, 1.6], [1.15, -0.45, 1.6], [-1.15, -0.45, -1.6], [1.15, -0.45, -1.6]]
  }),
  yacht: boat({
    label: 'Small Yacht', mass: 280, hitbox: [4.8, 2.1, 2.0], draft: 0.55,
    maxSpeed: 25, throttleAccel: 10, reverseSpeed: 9,
    turnRate: 1.5, turnRateHighSpeed: 0.95, grip: 6.0,
    boostAccel: 17, jumpImpulse: 7.4, airTorque: { pitch: 9, yaw: 7, roll: 9 },
    buoyPoints: [[-0.85, -0.7, 2.0], [0.85, -0.7, 2.0], [-0.85, -0.7, -2.0], [0.85, -0.7, -2.0]]
  })
});

export const MOVE = {
  maxSpeed: 46,            // absolute cap (boosting) — this IS supersonic-cap territory
  supersonicSpeed: 42,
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
  flipWindow: 1.5,
  surfaceGraceTicks: 2,
  angDamp: 3.0,            // air angular damping when no input on an axis (per second)
  wallDriveMinSpeed: 12,
  stickAccel: 22,          // toward wall while attached
  alignTorque: 18,         // up-vector alignment spring on surfaces
  slideGrip: 1.2,          // lateral grip while powersliding (vs BOATS.grip)
  // Floating boost rings: [x, z, big?]. Small +12 (4 s respawn), big +100 (10 s respawn).
  pads: [
    [-30, 0, 1], [30, 0, 1],
    [-15, -30, 0], [15, -30, 0], [-15, 30, 0], [15, 30, 0],
    [0, -42, 0], [0, 42, 0]
  ],
  padSmallAmount: 12,
  padBigAmount: 100,
  padSmallRespawn: 4,
  padBigRespawn: 10,
  padRadius: 2.2
};

export const BALL = {
  radius: 2.1,
  mass: 12,
  spawnHeight: 3.2,
  buoyFactor: 2.2,     // × mass·g at full submersion — beach ball floats high
  buoyDamp: 1.6,       // vertical damping in water
  dragQuad: 0.055,     // quadratic air/water drag (it's big and light)
  magnus: 0.30,
  spinDamp: 0.35,      // per second
  restitution: 0.72,   // walls/posts
  carryFactor: 0.65,   // fraction of boat velocity added on touch (RL-ish powered touches)
  hitElasticity: 1.45, // impulse scale boat→ball
  maxSpeed: 46,
  maxSpin: 6
};

export const MATCH = {
  lengthSeconds: 300,
  countdownSeconds: 3,
  goalResetSeconds: 3.5,
  maxPerTeam: 3,
  // Kickoff spots per team size, for the team defending z<0 (blue); mirror z (and yaw) for orange.
  // [x, z, yawFacingCenter] — yaw 0 faces +z.
  kickoffSpots: {
    1: [[0, -43, 0]],
    2: [[-13, -38, 0.32], [13, -38, -0.32]],
    3: [[-13, -38, 0.32], [13, -38, -0.32], [0, -47, 0]]
  }
};

export const AI = {
  easy:   { reactionTicks: 22, aimNoise: 0.30, boostUse: 0.4, dodgeSkill: 0.3 },
  medium: { reactionTicks: 13, aimNoise: 0.14, boostUse: 0.7, dodgeSkill: 0.65 },
  hard:   { reactionTicks: 7,  aimNoise: 0.05, boostUse: 0.95, dodgeSkill: 0.9 }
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

export const TEAMS = Object.freeze({ blue: 0, orange: 1 });
export const TEAM_COLORS = Object.freeze({
  default: { blue: 0x2277ff, orange: 0xff7722 },
  colorblind: { blue: 0x00c8ff, orange: 0xff4dc4 }
});
