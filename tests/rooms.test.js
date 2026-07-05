// tests/rooms.test.js — RoomManager + accounts unit tests (DESIGN-V5 §3).
//
// Fake-ws harness (no network): sockets are plain emitters with the exact surface
// the manager/room touch (on/send/close/terminate/readyState/OPEN). The manager
// gets an injectable clock (queue timers), a memory-only AccountStore and a fixed
// wave seed. Covers: casual match forming, ranked guest rejection, casual bot
// fill after the 15 s timer, private code round-trip, register/sign-in/wrong-pass,
// and team-average Elo application on a ranked matchEnd.

import { describe, it, expect, afterEach } from 'vitest';
import { RoomManager } from '../server/net/rooms.js';
import { AccountStore, START_MMR } from '../server/net/accounts.js';
import { MSG } from '../shared/protocol.js';
import { MATCH } from '../shared/constants.js';

// --- fake ws -----------------------------------------------------------------

class FakeWs {
  constructor() {
    this.OPEN = 1;
    this.readyState = 1;
    this.sent = [];                 // parsed JSON of everything the server sent
    this._handlers = new Map();
  }

  on(ev, fn) {
    let list = this._handlers.get(ev);
    if (!list) { list = []; this._handlers.set(ev, list); }
    list.push(fn);
  }

  emit(ev, ...args) {
    for (const fn of this._handlers.get(ev) ?? []) fn(...args);
  }

  send(payload) { this.sent.push(JSON.parse(payload)); }

  close() { this._die(); }
  terminate() { this._die(); }
  _die() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit('close');
  }

  // test helpers
  recv(obj) { this.emit('message', Buffer.from(JSON.stringify(obj)), false); }
  msgs(t) { return this.sent.filter((m) => m.t === t); }
  last(t) { const a = this.msgs(t); return a.length ? a[a.length - 1] : undefined; }
}

// --- harness -----------------------------------------------------------------

let clockMs = 0;
let managers = [];

function makeManager(opts = {}) {
  const m = new RoomManager({
    accounts: new AccountStore({ filePath: null }),   // memory-only
    now: () => clockMs,
    makeSeed: () => 1337,
    ...opts
  });
  managers.push(m);
  return m;
}

function connect(manager, name, boat = 'jetski') {
  const ws = new FakeWs();
  manager.handleConnection(ws);
  ws.recv({ t: MSG.HELLO, name, boat });
  return ws;
}

// Async manager paths (auth runs scrypt) settle on the microtask/IO queue.
async function until(cond, ms = 3000) {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error('until(): condition never became true');
    await new Promise((r) => setTimeout(r, 5));
  }
}

async function registerAndAuth(manager, ws, name, pass) {
  ws.recv({ t: MSG.AUTH, name, pass, register: true });
  await until(() => ws.last(MSG.AUTH_OK) || ws.last(MSG.AUTH_ERR));
  const ok = ws.last(MSG.AUTH_OK);
  expect(ok, `auth for ${name} failed: ${JSON.stringify(ws.last(MSG.AUTH_ERR))}`).toBeTruthy();
  return ok;
}

// Which team did this client land on? (welcome.id is the boatId; the lobby list
// riding the welcome maps boatId → team.)
function teamOf(ws) {
  const w = ws.last(MSG.WELCOME);
  return w.lobby.players.find((p) => p.id === w.id).team;
}

afterEach(() => {
  for (const m of managers) m.shutdown();   // clears grace + lobby-return timers
  managers = [];
  clockMs = 0;
});

// --- tests ---------------------------------------------------------------------

describe('RoomManager sessions', () => {
  it('hello creates a menu session and replies with a session message', () => {
    const manager = makeManager();
    const ws = connect(manager, 'Ada');
    const s = ws.last(MSG.SESSION);
    expect(s).toBeTruthy();
    expect(s.name).toBe('Ada');
    expect(s.guest).toBe(true);
    expect(ws.msgs(MSG.WELCOME)).toHaveLength(0);   // no room yet — menu scope
  });
});

describe('casual queue', () => {
  it('matches two casual-1 queuers into the same new room with matchFound + welcome', () => {
    const manager = makeManager();
    const a = connect(manager, 'Ada');
    const b = connect(manager, 'Bob', 'speedboat');

    a.recv({ t: MSG.QUEUE, playlist: 'casual-1' });
    expect(a.last(MSG.QUEUED)).toMatchObject({ playlist: 'casual-1', pos: 1 });
    expect(manager.rooms.size).toBe(0);             // still waiting for an opponent

    b.recv({ t: MSG.QUEUE, playlist: 'casual-1' });

    const mfA = a.last(MSG.MATCH_FOUND);
    const mfB = b.last(MSG.MATCH_FOUND);
    expect(mfA).toMatchObject({ playlist: 'casual-1', countdown: MATCH.countdownSeconds });
    expect(mfB.roomId).toBe(mfA.roomId);            // same room for both

    expect(manager.rooms.size).toBe(1);
    const room = manager.rooms.get(mfA.roomId);
    expect(room.playlist).toBe('casual-1');
    expect(room.settings.teamSize).toBe(1);

    // Both seated: welcome + opposing teams, and the match kicked off on its own.
    const wA = a.last(MSG.WELCOME);
    const wB = b.last(MSG.WELCOME);
    expect(wA).toBeTruthy();
    expect(wB).toBeTruthy();
    expect(wA.roomId).toBe(mfA.roomId);
    expect(teamOf(a)).not.toBe(teamOf(b));
    expect(room.sim.match.phase).toBe('countdown');
    expect(room.bots).toHaveLength(0);              // full human lobby — no fill

    // Snapshots flow to the seated players.
    manager.tick();
    manager.broadcastSnapshots();
    expect(a.msgs(MSG.SNAP).length).toBeGreaterThan(0);
    expect(b.msgs(MSG.SNAP).length).toBeGreaterThan(0);
  });

  it('bot-fills a solo casual-2 queue after the fill timer', () => {
    const manager = makeManager();
    const a = connect(manager, 'Ada');
    a.recv({ t: MSG.QUEUE, playlist: 'casual-2' });

    manager.tick();
    expect(manager.rooms.size).toBe(0);             // timer not up — keep waiting

    clockMs += 15000;                               // injectable clock hits 15 s
    manager.tick();

    expect(manager.rooms.size).toBe(1);
    const room = [...manager.rooms.values()][0];
    expect(a.last(MSG.MATCH_FOUND)).toBeTruthy();
    expect(a.last(MSG.WELCOME)).toBeTruthy();
    expect(room.bots).toHaveLength(3);              // 1 human + 3 medium bots = 2v2
    expect(room.settings.botSkill).toBe('medium');
    const lobby = a.last(MSG.LOBBY);
    expect(lobby.players).toHaveLength(4);
    expect(lobby.players.filter((p) => p.team === 'blue')).toHaveLength(2);
    expect(lobby.players.filter((p) => p.team === 'orange')).toHaveLength(2);
    expect(room.sim.match.phase).toBe('countdown'); // started without a host press
  });
});

describe('ranked queue', () => {
  it('rejects guests', () => {
    const manager = makeManager();
    const ws = connect(manager, 'Guesty');
    ws.recv({ t: MSG.QUEUE, playlist: 'ranked-1' });
    const err = ws.last(MSG.ERROR);
    expect(err).toBeTruthy();
    expect(err.for).toBe(MSG.QUEUE);
    expect(ws.msgs(MSG.QUEUED)).toHaveLength(0);
    expect(manager.rooms.size).toBe(0);
  });

  it('applies team-average Elo (K=32) and W/L on a ranked matchEnd, with profile pushes', async () => {
    const manager = makeManager();
    const a = connect(manager, 'Ada');
    const b = connect(manager, 'Bob');
    await registerAndAuth(manager, a, 'Ada', 'hunter22');
    await registerAndAuth(manager, b, 'Bob', 'hunter22');

    a.recv({ t: MSG.QUEUE, playlist: 'ranked-1' });
    b.recv({ t: MSG.QUEUE, playlist: 'ranked-1' });   // both 1000 MMR → instant match

    expect(manager.rooms.size).toBe(1);
    const room = [...manager.rooms.values()][0];
    expect(room.rankedTeams.blue).toHaveLength(1);
    expect(room.rankedTeams.orange).toHaveLength(1);
    expect(room.bots).toHaveLength(0);                // ranked never bot-fills

    // Simulate the match ending: blue wins 1–0. The event rides the sim's event
    // queue exactly like a real matchEnd (room.tick drains + fans it out).
    room.sim.events.push({ kind: 'matchEnd', score: [1, 0], winner: 'blue' });
    room.tick();

    const [winner, loser] = teamOf(a) === 'blue' ? [a, b] : [b, a];
    const accounts = manager.accounts;
    const winAcc = accounts.byKey(teamOf(a) === 'blue' ? 'ada' : 'bob');
    const loseAcc = accounts.byKey(teamOf(a) === 'blue' ? 'bob' : 'ada');

    // Equal 1000-avg teams: expected 0.5, so K·(1−0.5) = ±16.
    expect(winAcc.playlists['ranked-1']).toMatchObject({ mmr: START_MMR + 16, wins: 1, losses: 0 });
    expect(loseAcc.playlists['ranked-1']).toMatchObject({ mmr: START_MMR - 16, wins: 0, losses: 1 });

    const winPush = winner.last(MSG.PROFILE);
    const losePush = loser.last(MSG.PROFILE);
    expect(winPush).toMatchObject({ playlist: 'ranked-1', mmrDelta: 16 });
    expect(losePush).toMatchObject({ playlist: 'ranked-1', mmrDelta: -16 });
    expect(winPush.profile.playlists['ranked-1'].mmr).toBe(START_MMR + 16);
  });
});

describe('private rooms', () => {
  it('create → 4-letter code → join by code lands both in the same lobby', () => {
    const manager = makeManager();
    const host = connect(manager, 'Ada');
    const friend = connect(manager, 'Bob');

    host.recv({ t: MSG.PRIVATE_CREATE });
    const codeMsg = host.last(MSG.ROOM_CODE);
    expect(codeMsg).toBeTruthy();
    expect(codeMsg.code).toMatch(/^[ABCDEFGHJKMNPQRSTUVWXYZ]{4}$/);
    expect(host.last(MSG.WELCOME)).toBeTruthy();
    expect(host.last(MSG.WELCOME).host).toBe(true);   // creator hosts the lobby

    friend.recv({ t: MSG.PRIVATE_JOIN, code: codeMsg.code.toLowerCase() }); // case-insensitive
    const w = friend.last(MSG.WELCOME);
    expect(w).toBeTruthy();
    expect(w.code).toBe(codeMsg.code);
    expect(manager.rooms.size).toBe(1);
    expect(friend.last(MSG.LOBBY).players).toHaveLength(2);

    // Wrong code → menu error, no seat.
    const stray = connect(manager, 'Eve');
    stray.recv({ t: MSG.PRIVATE_JOIN, code: 'ZZZZ' });
    expect(stray.last(MSG.ERROR)).toMatchObject({ for: MSG.PRIVATE_JOIN });
    expect(stray.msgs(MSG.WELCOME)).toHaveLength(0);

    // Leaving empties and destroys the room; sessions return to the menu.
    host.recv({ t: MSG.LEAVE_ROOM });
    friend.recv({ t: MSG.LEAVE_ROOM });
    expect(manager.rooms.size).toBe(0);
    expect(friend.msgs(MSG.SESSION).length).toBeGreaterThan(0);
  });
});

describe('accounts', () => {
  it('register / sign-in / wrong-pass round-trip through auth messages', async () => {
    const manager = makeManager();

    const a = connect(manager, 'Ada');
    const ok = await registerAndAuth(manager, a, 'Ada', 'seaworthy');
    expect(typeof ok.token).toBe('string');
    expect(ok.profile.name).toBe('Ada');

    // Duplicate register is refused.
    const dup = connect(manager, 'Ada2');
    dup.recv({ t: MSG.AUTH, name: 'Ada', pass: 'whatever1', register: true });
    await until(() => dup.last(MSG.AUTH_ERR));
    expect(dup.last(MSG.AUTH_ERR).reason).toMatch(/taken/);

    // Sign-in with the right password works (name lookup is case-insensitive)…
    const b = connect(manager, 'Ada');
    b.recv({ t: MSG.AUTH, name: 'ada', pass: 'seaworthy' });
    await until(() => b.last(MSG.AUTH_OK));
    expect(b.last(MSG.AUTH_OK).profile.name).toBe('Ada');

    // …and the wrong password does not.
    const c = connect(manager, 'Mallory');
    c.recv({ t: MSG.AUTH, name: 'Ada', pass: 'wrong-pass' });
    await until(() => c.last(MSG.AUTH_ERR));
    expect(c.msgs(MSG.AUTH_OK)).toHaveLength(0);
  });

  it('rate-limits auth attempts per session', async () => {
    const manager = makeManager();
    const ws = connect(manager, 'Spam');
    for (let i = 0; i < 5; i++) ws.recv({ t: MSG.AUTH, name: 'Ada', pass: `nope-${i}` });
    await until(() => ws.msgs(MSG.AUTH_ERR).length >= 5);
    ws.recv({ t: MSG.AUTH, name: 'Ada', pass: 'nope-6' });   // 6th inside the window
    await until(() => ws.msgs(MSG.AUTH_ERR).length >= 6);
    expect(ws.last(MSG.AUTH_ERR).reason).toMatch(/too many/i);
  });
});

// --- V6 §3: friends + parties -------------------------------------------------

describe('friends', () => {
  it('request → accept goes mutual, lists carry presence, mutual request auto-accepts', async () => {
    const manager = makeManager();
    const a = connect(manager, 'Ada');
    const b = connect(manager, 'Bob');
    await registerAndAuth(manager, a, 'Ada', 'pass-ada');
    await registerAndAuth(manager, b, 'Bob', 'pass-bob');

    a.recv({ t: MSG.FRIEND_REQUEST, name: 'Bob' });
    await until(() => b.msgs(MSG.FRIENDS).some((m) => m.pending.includes('Ada')));

    b.recv({ t: MSG.FRIEND_ACCEPT, name: 'Ada' });
    await until(() => a.msgs(MSG.FRIENDS).some((m) => m.friends.some((f) => f.name === 'Bob')));
    const aList = a.last(MSG.FRIENDS);
    expect(aList.friends).toEqual([{ name: 'Bob', presence: 'menu' }]);
    expect(b.last(MSG.FRIENDS).friends).toEqual([{ name: 'Ada', presence: 'menu' }]);

    // Mutual request (both directions pending) auto-accepts without a second ack.
    const c = connect(manager, 'Cyd');
    await registerAndAuth(manager, c, 'Cyd', 'pass-cyd');
    a.recv({ t: MSG.FRIEND_REQUEST, name: 'Cyd' });
    await until(() => c.msgs(MSG.FRIENDS).some((m) => m.pending.includes('Ada')));
    c.recv({ t: MSG.FRIEND_REQUEST, name: 'Ada' });
    await until(() => c.msgs(MSG.FRIENDS).some((m) => m.friends.some((f) => f.name === 'Ada')));
    expect(a.last(MSG.FRIENDS).friends.map((f) => f.name).sort()).toEqual(['Bob', 'Cyd']);
  });

  it('friends see presence flip when one queues', async () => {
    const manager = makeManager();
    const a = connect(manager, 'Ada');
    const b = connect(manager, 'Bob');
    await registerAndAuth(manager, a, 'Ada', 'pass-ada');
    await registerAndAuth(manager, b, 'Bob', 'pass-bob');
    a.recv({ t: MSG.FRIEND_REQUEST, name: 'Bob' });
    await until(() => b.msgs(MSG.FRIENDS).length > 0);
    b.recv({ t: MSG.FRIEND_ACCEPT, name: 'Ada' });
    await until(() => a.msgs(MSG.FRIENDS).some((m) => m.friends.length === 1));

    b.recv({ t: MSG.QUEUE, playlist: 'casual-1' });
    await until(() => a.msgs(MSG.FRIENDS).some((m) => m.friends[0]?.presence === 'queue'));
  });
});

describe('parties', () => {
  it('leader passes down when the leader leaves; empty party dissolves', () => {
    const manager = makeManager();
    const a = connect(manager, 'Ada');
    const b = connect(manager, 'Bob');
    a.recv({ t: MSG.PARTY_CREATE });
    const code = a.last(MSG.PARTY_STATE).code;
    b.recv({ t: MSG.PARTY_JOIN, code });
    expect(b.last(MSG.PARTY_STATE).members.length).toBe(2);
    expect(b.last(MSG.PARTY_STATE).leader).toBe('Ada');

    a.recv({ t: MSG.PARTY_LEAVE });
    expect(a.last(MSG.PARTY_STATE).gone).toBe(true);
    expect(b.last(MSG.PARTY_STATE).leader).toBe('Bob');

    b.recv({ t: MSG.PARTY_LEAVE });
    expect(manager.parties.size).toBe(0);
    expect(manager.partiesByCode.size).toBe(0);
  });

  it('guests join by code; ranked queue rejects a party with a guest member', async () => {
    const manager = makeManager();
    const a = connect(manager, 'Ada');
    const guest = connect(manager, 'Gus');   // never signs in
    await registerAndAuth(manager, a, 'Ada', 'pass-ada');
    a.recv({ t: MSG.PARTY_CREATE });
    guest.recv({ t: MSG.PARTY_JOIN, code: a.last(MSG.PARTY_STATE).code });
    expect(guest.last(MSG.PARTY_STATE).members.map((m) => m.authed)).toEqual([true, false]);

    a.recv({ t: MSG.QUEUE, playlist: 'ranked-2' });
    expect(a.last(MSG.ERROR).reason).toMatch(/whole party signed in/i);

    a.recv({ t: MSG.QUEUE, playlist: 'casual-2' });   // casual takes the mixed party fine
    expect(a.last(MSG.QUEUED)).toBeTruthy();
    expect(guest.last(MSG.QUEUED)).toBeTruthy();
  });

  it('a party of 3 packs with a solo trio on the other team (3v3)', () => {
    const manager = makeManager();
    const p1 = connect(manager, 'P1');
    const p2 = connect(manager, 'P2');
    const p3 = connect(manager, 'P3');
    p1.recv({ t: MSG.PARTY_CREATE });
    const code = p1.last(MSG.PARTY_STATE).code;
    p2.recv({ t: MSG.PARTY_JOIN, code });
    p3.recv({ t: MSG.PARTY_JOIN, code });
    p1.recv({ t: MSG.QUEUE, playlist: 'casual-3' });

    const s1 = connect(manager, 'S1');
    const s2 = connect(manager, 'S2');
    const s3 = connect(manager, 'S3');
    for (const w of [s1, s2, s3]) w.recv({ t: MSG.QUEUE, playlist: 'casual-3' });

    for (const w of [p1, p2, p3, s1, s2, s3]) {
      expect(w.last(MSG.MATCH_FOUND)).toBeTruthy();
    }
    const partyTeams = [p1, p2, p3].map((w) => w.last(MSG.WELCOME)?.team ?? w.last(MSG.LOBBY)?.players.find((p) => ['P1','P2','P3'].includes(p.name) && p.id === w.last(MSG.WELCOME)?.id)?.team);
    // Party members share one team via the lobby roster.
    const lob = p1.last(MSG.LOBBY);
    const teamOf = (name) => lob.players.find((p) => p.name === name)?.team;
    expect(teamOf('P1')).toBe(teamOf('P2'));
    expect(teamOf('P2')).toBe(teamOf('P3'));
    expect(teamOf('S1')).not.toBe(teamOf('P1'));
  });
});

describe('garage boat pick (V6, John)', () => {
  it('a menu-scope config boat change is what the queue seats you in', () => {
    const manager = makeManager();
    const a = connect(manager, 'Ada');
    const b = connect(manager, 'Bob');
    a.recv({ t: MSG.CONFIG, boat: 'yacht' });          // garage pick, outside any room
    a.recv({ t: MSG.QUEUE, playlist: 'casual-1' });
    b.recv({ t: MSG.QUEUE, playlist: 'casual-1' });
    const lob = a.last(MSG.LOBBY);
    expect(lob.players.find((p) => p.name === 'Ada').boat).toBe('yacht');
    expect(lob.players.find((p) => p.name === 'Bob').boat).toBe('jetski');
  });

  it('rejects junk boat types at the menu scope', () => {
    const manager = makeManager();
    const a = connect(manager, 'Ada');
    a.recv({ t: MSG.CONFIG, boat: 'submarine' });
    a.recv({ t: MSG.QUEUE, playlist: 'casual-1' });
    const b = connect(manager, 'Bob');
    b.recv({ t: MSG.QUEUE, playlist: 'casual-1' });
    expect(a.last(MSG.LOBBY).players.find((p) => p.name === 'Ada').boat).toBe('jetski');
  });
});
