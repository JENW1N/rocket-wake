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
import { restoreDbIfCloud, startDbSync, cloudSyncActive } from './net/cloudsync.js';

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

let managerRef = null;

// V8.1 — self-contained command-deck dashboard (no external assets; polls
// /admin/stats.json). Angled-cut identity to match the game.
function adminPage(token) {
  return `<!doctype html><html><head><meta charset="utf-8"><title>Rocket Wake — Command Deck</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
  body{margin:0;background:#081826;color:#eaf6ff;font:14px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace}
  .wrap{max-width:1100px;margin:0 auto;padding:28px 20px}
  h1{font:900 italic 26px/1 system-ui;letter-spacing:2px;margin:0 0 4px}
  h1 b{color:#37d5f2}
  .sub{color:#7fa4b8;font-size:12px;letter-spacing:2px;margin-bottom:22px}
  .cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px;margin-bottom:22px}
  .card{background:linear-gradient(165deg,#1c3547,#0d2130);padding:14px 16px;
    clip-path:polygon(0 0,calc(100% - 14px) 0,100% 14px,100% 100%,14px 100%,0 calc(100% - 14px))}
  .card .k{font-size:10px;letter-spacing:2px;color:#7fa4b8;text-transform:uppercase}
  .card .v{font:900 italic 26px/1.3 system-ui;color:#ffd75e}
  h2{font:900 italic 14px system-ui;letter-spacing:2px;color:#7fd8f5;border-left:5px solid #ff7722;padding-left:10px;margin:26px 0 10px}
  table{width:100%;border-collapse:collapse;font-size:13px}
  th{color:#7fa4b8;text-align:left;font-weight:600;font-size:11px;letter-spacing:1px;padding:4px 10px}
  td{padding:5px 10px;background:rgba(255,255,255,.03)}
  tr:nth-child(even) td{background:rgba(255,255,255,.055)}
  .pill{display:inline-block;padding:1px 8px;background:#123a52;color:#7fd8f5;font-size:11px}
  .muted{color:#5b7484}
</style></head><body><div class="wrap">
<h1>ROCKET <b>WAKE</b> — COMMAND DECK</h1>
<div class="sub" id="sub">connecting…</div>
<div class="cards" id="cards"></div>
<h2>LIVE ROOMS</h2><table id="rooms"></table>
<h2>QUEUES</h2><table id="queues"></table>
<h2>TOP CAPTAINS</h2><table id="tops"></table>
<h2>CONNECTED FROM</h2><table id="ips"></table>
<script>
const token=${JSON.stringify(token)};
const fmtUp=(s)=>{const h=Math.floor(s/3600),m=Math.floor(s%3600/60);return h+'h '+m+'m'};
const card=(k,v)=>'<div class="card"><div class="k">'+k+'</div><div class="v">'+v+'</div></div>';
const row=(cells,tag)=>'<tr>'+cells.map(c=>'<'+(tag||'td')+'>'+c+'</'+(tag||'td')+'>').join('')+'</tr>';
async function tick(){
  try{
    const r=await fetch('/admin/stats.json?token='+encodeURIComponent(token));
    const d=await r.json();
    document.getElementById('sub').textContent='up '+fmtUp(d.uptimeSec)+' · refreshed '+new Date().toLocaleTimeString();
    document.getElementById('cards').innerHTML=
      card('players online',d.ccu)+card('peak online',d.peakCcu)+card('connects (boot)',d.totalConnects)+
      card('accounts',d.totals.accounts)+card('matches saved',d.totals.matches)+card('goals saved',d.totals.goals)+
      card('demolitions',d.totals.demos)+card('doubloons held',d.totals.doubloons);
    document.getElementById('rooms').innerHTML=row(['room','playlist','phase','humans','bots'],'th')+
      (d.rooms.length?d.rooms.map(x=>row([x.id+(x.code?' <span class=pill>'+x.code+'</span>':''),x.playlist,x.phase,x.humans,x.bots])).join(''):row(['<span class=muted>no live rooms</span>','','','','']));
    document.getElementById('queues').innerHTML=row(['playlist','waiting'],'th')+
      Object.entries(d.queues).map(([k,v])=>row([k,v])).join('');
    document.getElementById('tops').innerHTML=row(['captain','matches','wins','goals','demos','login'],'th')+
      (d.topCaptains.length?d.topCaptains.map(c=>row([c.name,c.matches,c.wins,c.goals,c.demos,c.google?'google':'password'])).join(''):row(['<span class=muted>no accounts yet</span>','','','','','']));
    document.getElementById('ips').innerHTML=row(['address','sessions'],'th')+
      (d.ips.length?d.ips.map(x=>row([x.ip,x.sessions])).join(''):row(['<span class=muted>nobody connected</span>','']));
  }catch(e){document.getElementById('sub').textContent='stats fetch failed — is the token right?'}
}
tick();setInterval(tick,4000);
</script></div></body></html>`;
}

async function startServer() {
  // V8.2 ephemeral-host support (Replit): pull the durable DB snapshot down
  // BEFORE the account store opens the file, then keep it synced.
  const dataDir = process.env.RW_DATA_DIR || path.join(ROOT, 'server', 'data');
  const dbPath = path.join(dataDir, 'rocketwake.db');
  if (cloudSyncActive()) {
    await restoreDbIfCloud(dbPath);
    startDbSync(dbPath);
  }

  const app = express();
  const distDir = path.join(ROOT, 'client', 'dist');

  // V8.1 admin dashboard: token from env, or a fresh one per boot (printed below
  // with the addresses) so the tailnet server needs zero config to stay private.
  const adminToken = process.env.ADMIN_TOKEN ||
    Math.random().toString(36).slice(2, 10) + Math.random().toString(36).slice(2, 10);
  const adminOk = (req) =>
    req.query.token === adminToken || req.headers.authorization === `Bearer ${adminToken}`;

  // V8.1 analytics (Umami/Plausible-style): when configured, inject the tracker
  // script into the served page at request time — the build stays clean.
  const analyticsTag = process.env.ANALYTICS_SRC && process.env.ANALYTICS_ID
    ? `<script defer src="${process.env.ANALYTICS_SRC}" data-website-id="${process.env.ANALYTICS_ID}"></script>`
    : '';
  const sendIndex = (res) => {
    const indexHtml = path.join(distDir, 'index.html');
    if (!fs.existsSync(indexHtml)) {
      res.type('text/plain').send(
        'Rocket Wake: client build not found.\n' +
        'Run `npm run build` first (or `npm run dev` for the Vite dev server).\n'
      );
      return;
    }
    let html = fs.readFileSync(indexHtml, 'utf8');
    if (analyticsTag) html = html.replace('</head>', `${analyticsTag}\n</head>`);
    res.type('text/html').send(html);
  };

  app.get('/admin/stats.json', (req, res) => {
    if (!adminOk(req)) return res.status(403).json({ error: 'bad token' });
    res.json(managerRef ? managerRef.adminStats() : { error: 'not up yet' });
  });
  app.get('/admin', (req, res) => {
    if (!adminOk(req)) return res.status(403).type('text/plain').send('bad token — /admin?token=…');
    res.type('text/html').send(adminPage(req.query.token ?? ''));
  });

  app.use(express.static(distDir, { index: false }));
  app.get('*', (req, res) => sendIndex(res));

  const server = http.createServer(app);
  // maxPayload: reject oversized frames at the protocol layer (ws closes with 1009)
  // BEFORE buffering them — the Room's 4 KiB check runs after full assembly, and
  // ws's 100 MiB default would let any client OOM the process. Mirrors rooms.js
  // MAX_MSG_BYTES.
  const wss = new WebSocketServer({ server, path: NET.wsPath, maxPayload: 4096 });
  // V5: sessions + queues + up to 16 concurrent Rooms (DESIGN-V5 §3); each room
  // rolls its own waveSeed. Accounts persist at server/data/accounts.json.
  const manager = new RoomManager();
  managerRef = manager;
  console.log(`  admin dashboard: /admin?token=${adminToken}`);

  wss.on('connection', (ws, req) => {
    // V8.1 admin: remember where this socket came from (Caddy forwards the real ip)
    const fwd = req.headers['x-forwarded-for'];
    ws.rwIp = (typeof fwd === 'string' ? fwd.split(',')[0].trim() : '') || req.socket.remoteAddress || 'unknown';
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });
    manager.handleConnection(ws);
  });

  // Protocol-level heartbeat: half-open sockets (sleep lids, dropped wifi) never
  // fire 'close' on their own — terminate them so the reconnect grace can start.
  // V9: friends-list heartbeat — keeps in-game clocks fresh in open drawers.
  const friendsBeat = setInterval(() => manager.refreshFriendsPresence(), 15000);
  friendsBeat.unref();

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
