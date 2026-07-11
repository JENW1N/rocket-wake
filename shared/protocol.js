// Rocket Wake — wire protocol (DESIGN.md §7). Compact JSON over WebSocket text.
// Server AND client import this file for every encode/decode: the array layouts and
// bitfields below exist nowhere else. No tuning constants, no randomness, no clocks.

// Message types — every message on the wire is { t: <one of these>, ... }.
export const MSG = Object.freeze({
  // client → server
  HELLO: 'hello',
  CONFIG: 'config',
  START: 'start',
  INPUT: 'input',
  CHAT: 'chat',                   // room scope both ways: C→S {text}, S→C {from, name, team, text} (V9.1)
  PING: 'ping',
  // client → server, menu scope (DESIGN-V5 §3): session must exist (post-hello),
  // and all of them except auth are rejected while the session is seated in a room.
  AUTH: 'auth',                   // {name, pass, register?} → authOk / authErr
  GOOGLE: 'google',               // {idToken} → authOk / authName / authErr (V8/V9)
  CLAIM_NAME: 'claimName',        // {name} → authOk / authErr (V9: first Google sign-in picks a captain name)
  BUY: 'buy',                     // {item} → buyOk / buyErr (V8 shop; menu scope, signed-in)
  LEADERBOARD: 'leaderboard',
  RENAME: 'rename',              // V9.7 {name} — account rename, weekly     // {} → leaderboardData (V9.2: combined-Elo top 100)
  QUEUE: 'queue',                 // {playlist} → queued / error
  DEQUEUE: 'dequeue',             // {} — leave the matchmaking queue
  FREEPLAY: 'freeplay',           // {} → instant private room (welcome follows)
  PRIVATE_CREATE: 'privateCreate', // {} → roomCode + welcome
  PRIVATE_JOIN: 'privateJoin',    // {code} → welcome / error
  LEAVE_ROOM: 'leaveRoom',        // {} → session (back to menu; session persists)
  // server → client
  WELCOME: 'welcome',
  LOBBY: 'lobby',
  SNAP: 'snap',
  EVENT: 'event',
  PONG: 'pong',
  // server → client, menu scope (DESIGN-V5 §3)
  SESSION: 'session',             // hello reply / menu ack: {name, guest, profile}
  AUTH_OK: 'authOk',              // {token, profile}
  AUTH_ERR: 'authErr',            // {reason}
  AUTH_NAME: 'authName',          // {suggest} — verified Google identity needs a captain name (V9)
  BUY_OK: 'buyOk',                // {item, wallet, inventory, profile}
  BUY_ERR: 'buyErr',              // {reason}
  LEADERBOARD_DATA: 'leaderboardData', // {rows: [{name, combined, lv, est, style, ranks}]}
  QUEUED: 'queued',               // {playlist, pos}
  MATCH_FOUND: 'matchFound',      // {roomId, playlist, countdown}
  ROOM_CODE: 'roomCode',          // {code} — reply to privateCreate
  PROFILE: 'profile',             // {playlist, profile, mmrDelta} after ranked matches
  ERROR: 'error',                 // {for: <request t>, reason} — menu request denied

  // friends + parties (DESIGN-V6 §3) — menu scope both ways
  FRIEND_REQUEST: 'friendRequest',// C→S {name} → friends push (or error)
  FRIEND_ACCEPT: 'friendAccept',  // C→S {name} → friends push to both
  FRIEND_REMOVE: 'friendRemove',  // C→S {name} → friends push to both
  FRIENDS: 'friends',             // S→C push {friends:[{name, presence}], pending:[name]}
  PARTY_CREATE: 'partyCreate',    // C→S {} → partyState push (code inside)
  PARTY_JOIN: 'partyJoin',        // C→S {code} → partyState push to all members
  PARTY_LEAVE: 'partyLeave',      // C→S {} → partyState push ({gone:true} to the leaver)
  PARTY_INVITE: 'partyInvite',    // C→S {name} (online friend) · S→C push {from, code}
  PARTY_STATE: 'partyState'       // S→C push {id, code, leader, members:[{name, authed}]} | {gone:true}
});

// Matchmaking playlists (DESIGN-V5 §3). The keys are the wire vocabulary of
// queue.playlist and matchFound.playlist; teamSize is per side. Freeplay and
// private rooms are not playlists — they have their own messages.
export const PLAYLISTS = Object.freeze({
  'casual-1': Object.freeze({ teamSize: 1, ranked: false }),
  'casual-2': Object.freeze({ teamSize: 2, ranked: false }),
  'casual-3': Object.freeze({ teamSize: 3, ranked: false }),
  'ranked-1': Object.freeze({ teamSize: 1, ranked: true }),
  'ranked-2': Object.freeze({ teamSize: 2, ranked: true }),
  'ranked-3': Object.freeze({ teamSize: 3, ranked: true })
});

// Per-boat snapshot flags.
export const BOAT_FLAGS = Object.freeze({
  ON_WATER: 1,
  ON_WALL: 2,
  SUPERSONIC: 4,
  HAS_FLIP: 8,
  DODGING: 16,
  BOOSTING: 32,
  JUMP_HELD: 64,
  DEMOLISHED: 128
});

// Input buttons bitfield (packInput/unpackInput).
export const BUTTONS = Object.freeze({
  JUMP: 1,
  JUMP_PRESSED: 2,
  BOOST: 4,
  SLIDE: 8
});

// All floats cross the wire rounded to 3 decimals.
export function r3(n) {
  return Math.round(n * 1000) / 1000;
}

function clamp1(n) {
  return n < -1 ? -1 : n > 1 ? 1 : n;
}

// --- boats ---------------------------------------------------------------
// [id, x,y,z, qx,qy,qz,qw, vx,vy,vz, wx,wy,wz, boost, flags]

export function encodeBoat(state, id) {
  const p = state.body.pos;
  const q = state.body.quat;
  const v = state.body.vel;
  const w = state.body.angVel;
  let flags = 0;
  if (state.surface === 'water') flags |= BOAT_FLAGS.ON_WATER;
  if (state.surface === 'wall' || state.surface === 'ceiling') flags |= BOAT_FLAGS.ON_WALL;
  if (state.supersonic) flags |= BOAT_FLAGS.SUPERSONIC;
  if (state.hasFlip) flags |= BOAT_FLAGS.HAS_FLIP;
  if (state.dodge && state.dodge.active) flags |= BOAT_FLAGS.DODGING;
  if (state.boosting) flags |= BOAT_FLAGS.BOOSTING; // transient, set by stepBoat while boost fires
  if (state.jumpHeld) flags |= BOAT_FLAGS.JUMP_HELD;
  if (state.demolished) flags |= BOAT_FLAGS.DEMOLISHED;
  return [
    id,
    r3(p.x), r3(p.y), r3(p.z),
    r3(q.x), r3(q.y), r3(q.z), r3(q.w),
    r3(v.x), r3(v.y), r3(v.z),
    r3(w.x), r3(w.y), r3(w.z),
    r3(state.boost),
    flags
  ];
}

// Optional `out` lets interpolation buffers reuse a target object.
export function decodeBoat(arr, out) {
  const o = out ?? {
    id: 0,
    pos: { x: 0, y: 0, z: 0 },
    quat: { x: 0, y: 0, z: 0, w: 1 },
    vel: { x: 0, y: 0, z: 0 },
    angVel: { x: 0, y: 0, z: 0 },
    boost: 0,
    flags: 0
  };
  o.id = arr[0];
  o.pos.x = arr[1]; o.pos.y = arr[2]; o.pos.z = arr[3];
  o.quat.x = arr[4]; o.quat.y = arr[5]; o.quat.z = arr[6]; o.quat.w = arr[7];
  o.vel.x = arr[8]; o.vel.y = arr[9]; o.vel.z = arr[10];
  o.angVel.x = arr[11]; o.angVel.y = arr[12]; o.angVel.z = arr[13];
  o.boost = arr[14];
  o.flags = arr[15] | 0;
  return o;
}

// --- ball ----------------------------------------------------------------
// [x,y,z, vx,vy,vz, sx,sy,sz]

export function encodeBall(state) {
  const p = state.pos;
  const v = state.vel;
  const s = state.spin;
  return [
    r3(p.x), r3(p.y), r3(p.z),
    r3(v.x), r3(v.y), r3(v.z),
    r3(s.x), r3(s.y), r3(s.z)
  ];
}

export function decodeBall(arr, out) {
  const o = out ?? {
    pos: { x: 0, y: 0, z: 0 },
    vel: { x: 0, y: 0, z: 0 },
    spin: { x: 0, y: 0, z: 0 }
  };
  o.pos.x = arr[0]; o.pos.y = arr[1]; o.pos.z = arr[2];
  o.vel.x = arr[3]; o.vel.y = arr[4]; o.vel.z = arr[5];
  o.spin.x = arr[6]; o.spin.y = arr[7]; o.spin.z = arr[8];
  return o;
}

// --- input ---------------------------------------------------------------
// u = [throttle, steer, pitch, yaw, roll, buttons]

export function packInput(input) {
  const buttons =
    (input.jump ? BUTTONS.JUMP : 0) |
    (input.jumpPressed ? BUTTONS.JUMP_PRESSED : 0) |
    (input.boost ? BUTTONS.BOOST : 0) |
    (input.slide ? BUTTONS.SLIDE : 0);
  return [
    r3(clamp1(input.throttle)),
    r3(clamp1(input.steer)),
    r3(clamp1(input.pitch)),
    r3(clamp1(input.yaw)),
    r3(clamp1(input.roll)),
    buttons
  ];
}

// Server-side trust boundary: clamps every axis to [−1, 1], rejects anything
// non-numeric / non-finite / malformed by returning null.
export function unpackInput(u) {
  if (!Array.isArray(u) || u.length !== 6) return null;
  for (let i = 0; i < 6; i++) {
    if (typeof u[i] !== 'number' || !Number.isFinite(u[i])) return null;
  }
  const buttons = u[5] & 15;
  return {
    throttle: clamp1(u[0]),
    steer: clamp1(u[1]),
    pitch: clamp1(u[2]),
    yaw: clamp1(u[3]),
    roll: clamp1(u[4]),
    boost: (buttons & BUTTONS.BOOST) !== 0,
    jump: (buttons & BUTTONS.JUMP) !== 0,
    jumpPressed: (buttons & BUTTONS.JUMP_PRESSED) !== 0,
    slide: (buttons & BUTTONS.SLIDE) !== 0
  };
}

// --- parsing -------------------------------------------------------------

// Returns the parsed message object, or null for anything that isn't a JSON
// object carrying a string `t` (bad JSON, arrays, primitives, Buffers of noise…).
export function safeParse(jsonString) {
  let msg;
  try {
    msg = JSON.parse(jsonString);
  } catch {
    return null;
  }
  if (msg === null || typeof msg !== 'object' || Array.isArray(msg) || typeof msg.t !== 'string') {
    return null;
  }
  return msg;
}
