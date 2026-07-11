// Rocket Wake — client networking (DESIGN.md §9 net.js).
// Client-only module: performance.now()/wall clocks are fine here — the shared/
// determinism rule covers shared/ code only. No document/window/location access at
// module scope so this file imports cleanly in plain Node.

import { NET, TICK_RATE } from '../../shared/constants.js';
import { MSG, packInput, safeParse } from '../../shared/protocol.js';

// V5 message types (DESIGN-V5 §3). The wire strings are fixed by the design
// contract; prefer shared/protocol.js MSG constants when they exist so a later
// protocol.js addition can never drift from this file.
const V5 = Object.freeze({
  // client → server
  AUTH: MSG.AUTH ?? 'auth',
  QUEUE: MSG.QUEUE ?? 'queue',
  DEQUEUE: MSG.DEQUEUE ?? 'dequeue',
  FREEPLAY: MSG.FREEPLAY ?? 'freeplay',
  PRIVATE_CREATE: MSG.PRIVATE_CREATE ?? 'privateCreate',
  PRIVATE_JOIN: MSG.PRIVATE_JOIN ?? 'privateJoin',
  LEAVE_ROOM: MSG.LEAVE_ROOM ?? 'leaveRoom',
  // server → client
  SESSION: MSG.SESSION ?? 'session',
  AUTH_OK: MSG.AUTH_OK ?? 'authOk',
  AUTH_ERR: MSG.AUTH_ERR ?? 'authErr',
  AUTH_NAME: MSG.AUTH_NAME ?? 'authName',
  CLAIM_NAME: MSG.CLAIM_NAME ?? 'claimName',
  QUEUED: MSG.QUEUED ?? 'queued',
  MATCH_FOUND: MSG.MATCH_FOUND ?? 'matchFound',
  ROOM_CODE: MSG.ROOM_CODE ?? 'roomCode',
  PROFILE: MSG.PROFILE ?? 'profile',
  GOOGLE: MSG.GOOGLE ?? 'google',
  BUY: MSG.BUY ?? 'buy',
  BUY_OK: MSG.BUY_OK ?? 'buyOk',
  BUY_ERR: MSG.BUY_ERR ?? 'buyErr',
  ERROR: MSG.ERROR ?? 'error'
});

// Small tolerance below the exact period so a clean 60 Hz caller with timer jitter
// doesn't get every other input dropped.
const INPUT_MIN_MS = 1000 / NET.inputRate - 1;
const RETRY_LIMIT = 3;
const RETRY_BASE_MS = 500; // 500 → 1000 → 2000
const RTT_EMA = 0.125;
const ST_PONG_WEIGHT = 0.25; // server-time correction weight per pong
const ST_SNAP_WEIGHT = 0.05; // gentler continuous correction from snapshot ticks

export class NetClient {
  constructor() {
    this.id = null;
    this.token = null;
    this.isHost = false;
    this.rttMs = 0;
    // V5 account session: token from authOk, rides every hello as `auth` so a
    // reconnect keeps the signed-in session. profile is the latest server push.
    this.authToken = null;
    this.profile = null;

    this._handlers = new Map();
    this._ws = null;
    this._url = '';
    this._name = '';
    this._boat = '';
    this._pingTimer = null;
    this._retryTimer = null;
    this._retries = 0;
    this._closedByUser = false;
    this._lastInputAt = -Infinity;
    this._hasRtt = false;
    // serverTime(): last blended estimate anchored to a local performance.now()
    // timestamp; between corrections the clock advances at local rate.
    this._stBase = 0;
    this._stBaseAt = 0;
    this._stInit = false;
  }

  get connected() {
    return this._ws !== null && this._ws.readyState === 1;
  }

  on(type, fn) {
    let set = this._handlers.get(type);
    if (!set) {
      set = new Set();
      this._handlers.set(type, set);
    }
    set.add(fn);
    return () => set.delete(fn);
  }

  connect({ url, name, boat } = {}) {
    if (!url) {
      if (typeof location === 'undefined') {
        throw new Error('NetClient.connect: url is required outside the browser');
      }
      url = (location.protocol === 'https:' ? 'wss' : 'ws') + '://' + location.host + NET.wsPath;
    }
    this._url = url;
    if (name !== undefined) this._name = name;
    if (boat !== undefined) this._boat = boat;
    this._closedByUser = false;
    this._retries = 0;
    this._clearTimers();
    this._open();
  }

  // Estimated server sim time (seconds) right now.
  serverTime() {
    if (!this._stInit) return 0;
    return this._stBase + (performance.now() - this._stBaseAt) / 1000;
  }

  // Rate-limited to NET.inputRate; returns true when the input actually went out.
  sendInput(input, seq, tick) {
    const ws = this._ws;
    if (!ws || ws.readyState !== 1) return false;
    const now = performance.now();
    if (now - this._lastInputAt < INPUT_MIN_MS) return false;
    this._lastInputAt = now;
    ws.send(JSON.stringify({ t: MSG.INPUT, seq, tick, u: packInput(input) }));
    return true;
  }

  sendConfig(cfg) {
    this._send({ t: MSG.CONFIG, ...cfg });
  }

  sendStart() {
    this._send({ t: MSG.START });
  }

  // --- V5 menu/queue/account helpers (DESIGN-V5 §3) ------------------------
  // All fire-and-forget over the live socket; replies come back as events:
  // 'session' {name, guest, profile} (hello reply / back-to-menu ack),
  // 'authOk' {token, profile} / 'authErr' {reason}, 'queued' {playlist, pos},
  // 'matchFound' {roomId, playlist, countdown}, 'roomCode' {code},
  // 'profile' {playlist, profile, mmrDelta} after ranked matches, and
  // 'error' {for, reason} when a menu request is denied (bad code, guest-ranked…).
  // Unknown message types emit 'msg' (catch-all) so the conductor can absorb
  // server-side additions without touching net.js.

  /** Restore a persisted account token before connect() (rides hello as `auth`). */
  setAuthToken(token) {
    this.authToken = token || null;
  }

  /** V6 §2: loadout carried on every hello (reconnects keep the paint job). */
  setStyle(style) { this._style = style; }

  /** V6 garage: the boat pick rides every hello (reconnects keep your hull). */
  setBoat(type) { this._boat = type; }

  // --- V6 §3 friends + parties (menu scope) ---------------------------------
  sendFriendRequest(name) { this._send({ t: 'friendRequest', name }); }
  sendFriendAccept(name) { this._send({ t: 'friendAccept', name }); }
  sendFriendRemove(name) { this._send({ t: 'friendRemove', name }); }
  sendPartyCreate() { this._send({ t: 'partyCreate' }); }
  sendPartyJoin(code) { this._send({ t: 'partyJoin', code }); }
  sendPartyLeave() { this._send({ t: 'partyLeave' }); }
  sendPartyInvite(name) { this._send({ t: 'partyInvite', name }); }

  sendAuth({ name, pass, register } = {}) {
    const m = { t: V5.AUTH, name, pass };
    if (register) m.register = true;
    this._send(m);
  }

  // V8: Google Sign-In — GIS credential (ID token) verified server-side.
  sendGoogle(idToken) {
    this._send({ t: V5.GOOGLE, idToken });
  }

  // V8 shop purchase (menu scope). Reply: buyOk {wallet, inventory, profile} / buyErr.
  sendBuy(item) {
    this._send({ t: V5.BUY, item });
  }

  // V9: complete a first Google sign-in by claiming a captain name.
  sendClaimName(name) {
    this._send({ t: V5.CLAIM_NAME, name });
  }

  // V9.2: request the combined-Elo top 100.
  sendRename(name) {
    this._send({ t: MSG.RENAME ?? 'rename', name });
  }

  sendLeaderboard() {
    this._send({ t: 'leaderboard' });
  }

  // V9.1 match chat (room scope).
  sendChat(text) {
    this._send({ t: MSG.CHAT ?? 'chat', text });
  }

  sendQueue(playlist) {
    this._send({ t: V5.QUEUE, playlist });
  }

  sendDequeue() {
    this._send({ t: V5.DEQUEUE });
  }

  sendFreeplay() {
    this._send({ t: V5.FREEPLAY });
  }

  sendPrivateCreate() {
    this._send({ t: V5.PRIVATE_CREATE });
  }

  sendPrivateJoin(code) {
    this._send({ t: V5.PRIVATE_JOIN, code: String(code || '').trim().toUpperCase() });
  }

  sendLeaveRoom() {
    this._send({ t: V5.LEAVE_ROOM });
  }

  close() {
    this._closedByUser = true;
    this._clearTimers();
    const ws = this._ws;
    this._ws = null; // detach first: the socket's own close event must not trigger retries
    if (ws && ws.readyState <= 1) ws.close();
    this._emit('close', { willRetry: false, retries: this._retries });
  }

  // --- internals ---------------------------------------------------------

  _emit(type, payload) {
    const set = this._handlers.get(type);
    if (!set) return;
    for (const fn of set) fn(payload);
  }

  _send(obj) {
    const ws = this._ws;
    if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj));
  }

  _clearTimers() {
    if (this._pingTimer !== null) {
      clearInterval(this._pingTimer);
      this._pingTimer = null;
    }
    if (this._retryTimer !== null) {
      clearTimeout(this._retryTimer);
      this._retryTimer = null;
    }
  }

  _open() {
    const ws = new WebSocket(this._url);
    this._ws = ws;
    ws.onopen = () => {
      if (ws !== this._ws) return;
      const hello = { t: MSG.HELLO, name: this._name, boat: this._boat };
      if (this._style) hello.style = this._style;   // V6 §2 loadout
      if (this.token) hello.token = this.token; // reclaim our boat after a drop
      if (this.authToken) hello.auth = this.authToken; // keep the signed-in session (V5)
      ws.send(JSON.stringify(hello));
      this._sendPing(); // immediate first ping for a fast rtt/serverTime fix
      this._pingTimer = setInterval(() => this._sendPing(), NET.pingIntervalMs);
    };
    ws.onmessage = (ev) => {
      if (ws === this._ws) this._onMessage(ev.data);
    };
    ws.onclose = () => {
      if (ws === this._ws) this._onClose();
    };
    ws.onerror = () => {
      // close always follows an error; retry logic lives in _onClose
    };
  }

  _onClose() {
    this._ws = null;
    this._clearTimers();
    const willRetry = !this._closedByUser && this._retries < RETRY_LIMIT;
    this._emit('close', { willRetry, retries: this._retries });
    if (!willRetry) return;
    this._retries += 1;
    const delay = RETRY_BASE_MS * Math.pow(2, this._retries - 1);
    this._retryTimer = setTimeout(() => {
      this._retryTimer = null;
      this._open();
    }, delay);
  }

  _onMessage(data) {
    const msg = safeParse(data);
    if (!msg) return;
    switch (msg.t) {
      case MSG.WELCOME:
        this.id = msg.id;
        if (msg.token) this.token = msg.token;
        this.isHost = !!msg.host;
        this._retries = 0; // fully (re)joined — reset the reconnect budget
        this._emit('welcome', msg);
        break;
      case MSG.LOBBY:
        this._emit('lobby', msg);
        break;
      case MSG.SNAP:
        if (typeof msg.tick === 'number') {
          // The snap was generated at sim time tick/TICK_RATE and took ~rtt/2 to
          // arrive; fold that estimate in gently (pongs do the heavy lifting).
          this._foldServerTime(msg.tick / TICK_RATE + this.rttMs / 2000, ST_SNAP_WEIGHT);
        }
        this._emit('snap', msg);
        break;
      case MSG.EVENT:
        this._emit('event', msg);
        break;
      case MSG.PONG:
        this._onPong(msg);
        break;
      // --- V5 pre-room flow ------------------------------------------------
      case V5.SESSION:
        // hello reply / back-to-menu ack: {name, guest, profile}
        if (msg.profile) this.profile = msg.profile;
        this._emit('session', msg);
        break;
      case V5.ERROR:
        // menu request denied: {for: <request t>, reason}
        this._emit('error', msg);
        break;
      case V5.AUTH_OK:
        if (msg.token) this.authToken = msg.token;
        if (msg.profile) this.profile = msg.profile;
        this._emit('authOk', msg);
        break;
      case V5.AUTH_ERR:
        this._emit('authErr', msg);
        break;
      case V5.AUTH_NAME:
        this._emit('authName', msg);
        break;
      case 'chat':
        this._emit('chat', msg);
        break;
      case 'leaderboardData':
        this._emit('leaderboard', msg);
        break;
      case 'renameOk':
      case 'renameErr':
        this._emit(msg.t, msg);
        break;
      case V5.BUY_OK:
        if (msg.profile) this.profile = msg.profile;
        this._emit('buyOk', msg);
        break;
      case V5.BUY_ERR:
        this._emit('buyErr', msg);
        break;
      case V5.QUEUED:
        this._emit('queued', msg);
        break;
      case V5.MATCH_FOUND:
        this._emit('matchFound', msg);
        break;
      case V5.ROOM_CODE:
        this._emit('roomCode', msg);
        break;
      case V5.PROFILE:
        if (msg.profile) this.profile = msg.profile;
        this._emit('profile', msg);
        break;
      default:
        // future server additions surface here instead of vanishing
        this._emit('msg', msg);
        break;
    }
  }

  _sendPing() {
    this._send({ t: MSG.PING, cts: performance.now() });
  }

  _onPong(msg) {
    if (typeof msg.cts !== 'number' || typeof msg.st !== 'number') return;
    const rtt = Math.max(0, performance.now() - msg.cts);
    this.rttMs = this._hasRtt ? this.rttMs + (rtt - this.rttMs) * RTT_EMA : rtt;
    this._hasRtt = true;
    this._foldServerTime(msg.st + rtt / 2000, ST_PONG_WEIGHT);
  }

  // Blend a fresh server-time estimate into the locally-advancing clock instead of
  // snapping it — renderStates() feeds off serverTime(), so steps become visible
  // hitches in remote-boat interpolation.
  _foldServerTime(estimate, weight) {
    const now = performance.now();
    if (!this._stInit) {
      this._stBase = estimate;
      this._stBaseAt = now;
      this._stInit = true;
      return;
    }
    const current = this._stBase + (now - this._stBaseAt) / 1000;
    this._stBase = current + (estimate - current) * weight;
    this._stBaseAt = now;
  }
}
