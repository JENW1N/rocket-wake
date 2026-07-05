// server/index.js — Rocket Wake entry point.
//
// Default: Express static + ws on ONE http server (port NET.port, 0.0.0.0),
// 60 Hz drift-corrected sim loop, 30 Hz snapshot broadcast.
// `--headless [--ticks N] [--bots N] [--skill easy|medium|hard]`: no HTTP/WS —
// bots-only Simulation run as fast as possible; the sim regression harness.

import http from 'node:http';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import express from 'express';
import { WebSocketServer } from 'ws';

import { AI, BOATS, MATCH, NET, TICK_RATE, WAVES } from '../shared/constants.js';

// RW_PORT env override lets a test instance run beside the live server
const PORT = Number(process.env.RW_PORT || process.env.PORT) || NET.port;
import { Simulation } from './game/simulation.js';
import { RoomManager, startSimMatch } from './net/rooms.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TICK_MS = 1000 / TICK_RATE;
const MAX_CATCHUP_TICKS = 5;      // never spiral after a stall: shed debt instead
const NAN_CHECK_EVERY = 600;      // headless state audit cadence (every 10 s of sim)
const EXPLOSION_POS = 500;        // |coord| beyond this = physics blew up
const EXPLOSION_SPEED = 500;      // sim caps speeds at 46; 500 means NaN-adjacent garbage

// --- CLI ----------------------------------------------------------------------

function parseArgs(argv) {
  const args = { headless: false, ticks: 18000, bots: 6, skill: 'medium' };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--headless') {
      args.headless = true;
    } else if (a === '--ticks') {
      const n = Number.parseInt(argv[++i], 10);
      if (Number.isFinite(n) && n > 0) args.ticks = n;
    } else if (a === '--bots') {
      const n = Number.parseInt(argv[++i], 10);
      if (Number.isFinite(n) && n >= 0) args.bots = Math.min(n, 2 * MATCH.maxPerTeam);
    } else if (a === '--skill') {
      const s = argv[++i];
      if (typeof s === 'string' && Object.hasOwn(AI, s)) {
        args.skill = s;
      } else {
        console.error(`[headless] unknown --skill "${s}" (want easy|medium|hard)`);
        process.exit(2);
      }
    }
  }
  return args;
}

// --- headless harness ------------------------------------------------------------

// Audits a snapshot's boat/ball arrays: every field finite, nothing teleported to
// the moon. Returns a human-readable reason string, or null when healthy.
function stateError(snap) {
  const st = snap && snap.state;
  if (!st) return 'snapshot has no state';
  for (const b of st.boats ?? []) {
    for (let i = 0; i < b.length; i++) {
      if (typeof b[i] !== 'number' || !Number.isFinite(b[i])) {
        return `boat ${b[0]} field[${i}] not finite`;
      }
    }
    if (Math.abs(b[1]) > EXPLOSION_POS || Math.abs(b[2]) > EXPLOSION_POS || Math.abs(b[3]) > EXPLOSION_POS) {
      return `boat ${b[0]} exploded: pos=(${b[1]}, ${b[2]}, ${b[3]})`;
    }
    const speed = Math.hypot(b[8], b[9], b[10]);
    if (speed > EXPLOSION_SPEED) return `boat ${b[0]} exploded: speed=${speed.toFixed(1)}`;
  }
  const ball = st.ball ?? [];
  for (let i = 0; i < ball.length; i++) {
    if (typeof ball[i] !== 'number' || !Number.isFinite(ball[i])) return `ball field[${i}] not finite`;
  }
  if (Math.hypot(ball[0], ball[1], ball[2]) > EXPLOSION_POS) {
    return `ball exploded: pos=(${ball[0]}, ${ball[1]}, ${ball[2]})`;
  }
  return null;
}

// FNV-1a over the exact float64 bits of every dynamic sim quantity — two runs of the
// same headless command must print identical digests (the determinism regression check).
const _digestView = new DataView(new ArrayBuffer(8));
function fnvNumbers(h, ...nums) {
  for (const n of nums) {
    _digestView.setFloat64(0, n);
    for (let i = 0; i < 8; i++) {
      h ^= _digestView.getUint8(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
  }
  return h;
}

function stateDigest(sim) {
  let h = 0x811c9dc5;
  for (const boat of sim.boats.values()) {
    const b = boat.state.body;
    h = fnvNumbers(h, b.pos.x, b.pos.y, b.pos.z, b.vel.x, b.vel.y, b.vel.z,
      b.quat.x, b.quat.y, b.quat.z, b.quat.w, b.angVel.x, b.angVel.y, b.angVel.z,
      boat.state.boost);
  }
  const s = sim.ball.state;
  h = fnvNumbers(h, s.pos.x, s.pos.y, s.pos.z, s.vel.x, s.vel.y, s.vel.z,
    s.spin.x, s.spin.y, s.spin.z);
  return h.toString(16).padStart(8, '0');
}

function logEvent(tick, e) {
  const extras = Object.entries(e)
    .filter(([k]) => k !== 't' && k !== 'kind')
    .map(([k, v]) => `${k}=${v !== null && typeof v === 'object' ? JSON.stringify(v) : v}`)
    .join(' ');
  console.log(`[event] tick=${tick} kind=${e.kind}${extras ? ' ' + extras : ''}`);
}

function runHeadless({ ticks, bots, skill }) {
  const sim = new Simulation({
    waveSeed: WAVES.defaultSeed,
    waveIntensity: 1,
    matchSettings: { matchLength: MATCH.lengthSeconds, botSkill: skill }
  });

  const types = Object.keys(BOATS);
  let watchId = null;             // any real player id, for snapshot() calls
  for (let i = 0; i < bots; i++) {
    const id = i + 1;
    sim.addBoat({
      playerId: id,
      name: `Bot ${id}`,
      type: types[i % types.length],
      team: i % 2 === 0 ? 'blue' : 'orange',
      bot: true
    });
    if (watchId === null) watchId = id;
  }
  startSimMatch(sim);             // lobby → countdown → kickoff, no host needed

  console.log(`[headless] start ticks=${ticks} bots=${bots} skill=${skill} waveSeed=${WAVES.defaultSeed}`);
  const t0 = performance.now();
  try {
    for (let tk = 1; tk <= ticks; tk++) {
      sim.tick();
      const evts = sim.events;
      if (Array.isArray(evts) && evts.length > 0) {
        for (const e of evts.splice(0)) logEvent(sim.tickCount, e);
      }
      if (tk % NAN_CHECK_EVERY === 0) {
        const err = stateError(sim.snapshot(watchId));
        if (err) {
          console.error(`[headless] state check failed at tick=${sim.tickCount}: ${err}`);
          console.error('[headless] result=FAIL reason=state');
          process.exit(1);
        }
      }
    }
  } catch (e) {
    console.error(e);
    console.error('[headless] result=FAIL reason=exception');
    process.exit(1);
  }
  const totalMs = performance.now() - t0;

  const snap = sim.snapshot(watchId);
  const finalErr = stateError(snap);
  const [blue, orange] = snap.state.score ?? [0, 0];
  const bp = sim.ball.state.pos;
  const bv = sim.ball.state.vel;
  console.log(`[headless] done ticks=${ticks} simTime=${sim.simTime.toFixed(2)}s phase=${snap.state.phase}`);
  console.log(`[headless] score blue=${blue} orange=${orange}`);
  console.log(`[headless] ball pos=(${bp.x}, ${bp.y}, ${bp.z}) vel=(${bv.x}, ${bv.y}, ${bv.z})`);
  console.log(`[headless] digest=${stateDigest(sim)}`);
  console.log(
    `[headless] perf totalMs=${totalMs.toFixed(1)} avgMsPerTick=${(totalMs / ticks).toFixed(3)} ` +
    `ticksPerSec=${Math.round(ticks / (totalMs / 1000))}`
  );
  if (finalErr) {
    console.error(`[headless] final state check failed: ${finalErr}`);
    console.error('[headless] result=FAIL reason=state');
    process.exit(1);
  }
  console.log('[headless] result=OK');
  process.exit(0);
}

// --- network server ------------------------------------------------------------

function isTailscale(ip) {
  // CGNAT block 100.64.0.0/10 — what Tailscale hands out.
  const o = ip.split('.').map(Number);
  return o[0] === 100 && o[1] >= 64 && o[1] <= 127;
}

function printAddresses() {
  console.log(`Rocket Wake server — sim ${TICK_RATE} Hz, snapshots ${TICK_RATE / 2} Hz, ws path ${NET.wsPath}`);
  for (const [ifname, addrs] of Object.entries(os.networkInterfaces())) {
    for (const a of addrs ?? []) {
      const isV4 = a.family === 'IPv4' || a.family === 4;
      if (!isV4) continue;
      const tag = isTailscale(a.address) ? ' (tailscale)' : '';
      console.log(`  http://${a.address}:${PORT}${tag}  [${ifname}]`);
    }
  }
}

function startServer() {
  const app = express();
  const distDir = path.join(ROOT, 'client', 'dist');
  app.use(express.static(distDir));
  app.get('*', (req, res) => {
    const indexHtml = path.join(distDir, 'index.html');
    if (fs.existsSync(indexHtml)) {
      res.sendFile(indexHtml);
    } else {
      res.type('text/plain').send(
        'Rocket Wake: client build not found.\n' +
        'Run `npm run build` first (or `npm run dev` for the Vite dev server).\n'
      );
    }
  });

  const server = http.createServer(app);
  // maxPayload: reject oversized frames at the protocol layer (ws closes with 1009)
  // BEFORE buffering them — the Room's 4 KiB check runs after full assembly, and
  // ws's 100 MiB default would let any client OOM the process. Mirrors rooms.js
  // MAX_MSG_BYTES.
  const wss = new WebSocketServer({ server, path: NET.wsPath, maxPayload: 4096 });
  // V5: sessions + queues + up to 16 concurrent Rooms (DESIGN-V5 §3); each room
  // rolls its own waveSeed. Accounts persist at server/data/accounts.json.
  const manager = new RoomManager();

  wss.on('connection', (ws) => {
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });
    manager.handleConnection(ws);
  });

  // Protocol-level heartbeat: half-open sockets (sleep lids, dropped wifi) never
  // fire 'close' on their own — terminate them so the reconnect grace can start.
  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (ws.isAlive === false) { ws.terminate(); continue; }
      ws.isAlive = false;
      ws.ping();
    }
  }, 30000);

  // 60 Hz fixed-step loop on a ~4 ms interval: the accumulator absorbs timer
  // jitter, the catch-up cap absorbs stalls (GC, laptop sleep) without spiraling.
  let last = performance.now();
  let acc = 0;
  let parity = 0;
  const loop = setInterval(() => {
    const now = performance.now();
    acc += now - last;
    last = now;
    let steps = 0;
    while (acc >= TICK_MS && steps < MAX_CATCHUP_TICKS) {
      manager.tick();                                   // all live rooms + matchmaker
      acc -= TICK_MS;
      steps++;
      parity ^= 1;
      if (parity === 0) manager.broadcastSnapshots();   // every 2nd tick → 30 Hz
    }
    if (acc >= TICK_MS) acc = TICK_MS;               // stalled past the cap: shed the debt
  }, 4);

  // ws re-emits http-server errors on the WSS; without a listener there, its
  // throw would preempt the friendly handler below. Swallow it — one report is enough.
  wss.on('error', () => {});
  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`Port ${PORT} is already in use — is another Rocket Wake server running?`);
      process.exit(1);
    }
    throw err;
  });

  server.listen(PORT, '0.0.0.0', printAddresses);

  const shutdown = () => {
    clearInterval(loop);
    clearInterval(heartbeat);
    manager.shutdown();          // stop every room/grace timer before the sockets go
    for (const ws of wss.clients) ws.terminate();
    wss.close();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

// --- entry -----------------------------------------------------------------------

const args = parseArgs(process.argv);
if (args.headless) runHeadless(args);
else startServer();
