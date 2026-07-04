// Rocket Wake — client networking (DESIGN.md §9 net.js).
// Client-only module: performance.now()/wall clocks are fine here — the shared/
// determinism rule covers shared/ code only. No document/window/location access at
// module scope so this file imports cleanly in plain Node.

import { NET, TICK_RATE } from '../../shared/constants.js';
import { MSG, packInput, safeParse } from '../../shared/protocol.js';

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
      if (this.token) hello.token = this.token; // reclaim our boat after a drop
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
