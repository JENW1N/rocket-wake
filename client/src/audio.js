// Rocket Wake — fully procedural WebAudio (DESIGN-V2 §8). Zero asset files.
//
// createAudio(settingsStore) → { resume(), update(dt, renderStates, ownFlags, cameraPos),
//                                onEvent(evt), uiTick(kind), gullCry(), dispose() }
//
// The AudioContext is created LAZILY inside resume() (first user gesture — the
// conductor calls it); nothing here touches AudioContext/window at module top
// level, so the module imports clean in plain Node.
//
// Graph:  master(audio.master) ← sfx(audio.sfx)   ← engine / boost / wind / one-shot voices
//                              ← crowd(audio.crowd) ← ambience loop / eruption voices
//
// Allocation discipline: every continuous sound (engine saws, boost roar, wind,
// crowd loop) is a persistent node chain built once. One-shots go through a
// fixed pool of {filter → gain} voices; only the intrinsically single-use
// source nodes (OscillatorNode / AudioBufferSourceNode — the WebAudio spec
// forbids restarting them) are created per EVENT, never per frame. update()
// allocates nothing: it only writes AudioParam values and a few closure floats.

import { AUDIO, MOVE } from '../../shared/constants.js';
import { BOAT_FLAGS } from '../../shared/protocol.js';

// --- tuning (audio-only feel numbers; gameplay tuning stays in constants) ---
const REF_DIST = 30;          // distance (m) at which point sounds fall to half power
const VOICES = 14;            // one-shot voice pool size
const ENGINE_BASE_HZ = 44;    // saw pair idle pitch
const ENGINE_SPAN_HZ = 175;   // added across 0..1 drive
const ENGINE_DETUNE_CENTS = 11;
const LAND_MIN_IMPACT = 2.5;  // downward m/s before a landing splashes
const BALL_TOUCH_DV = 3.2;    // ball Δv (vs short EMA) that reads as a touch
const PAD_PICKUP_JUMP = 5;    // boost units gained in one frame ⇒ pad pickup
const EXCITE_TAU = 2.4;       // crowd excitement decay (≈6 s audible after a goal)
const HORN_FREQS = [220, 330, 440]; // module-const so the horn loop allocates no array

const F_WATER = BOAT_FLAGS.ON_WATER;
const F_SUPER = BOAT_FLAGS.SUPERSONIC;
const F_BOOST = BOAT_FLAGS.BOOSTING;

function clamp01(v) { return v < 0 ? 0 : v > 1 ? 1 : v; }

// Exponential approach: frame-rate independent smoothing for AudioParam targets.
function approach(cur, target, rate, dt) {
  return cur + (target - cur) * (1 - Math.exp(-rate * dt));
}

export function createAudio(settingsStore) {
  // ---- context + buses (built lazily in resume()) --------------------------
  let ctx = null;
  let masterBus = null, sfxBus = null, crowdBus = null;
  let disposed = false;

  // persistent chains
  let engOscA = null, engOscB = null, engLevel = null, engFilter = null;
  let boostGain = null, boostSub = null;
  let windGain = null, windFilter = null;
  let crowdAmb = null, crowdFilter = null;
  const liveSources = []; // persistent osc/loop sources, stopped on dispose()

  // shared noise buffers (built once)
  let whiteBuf = null, brownBuf = null;

  // one-shot voice pool: source(s) → v.f (biquad) → v.g (gain) → bus
  let voices = null;

  // ---- per-frame smoothed values -------------------------------------------
  let engFreqCur = ENGINE_BASE_HZ, engCutCur = 240, engGainCur = 0;
  let boostCur = 0, windCur = 0, crowdCur = 0, crowdCutCur = 750;

  // ---- state trackers (transitions fire the one-shots) ----------------------
  let flagsInit = false, prevFlags = 0, prevVelY = 0, prevBoost = -1;
  let ballInit = false, emaBvx = 0, emaBvy = 0, emaBvz = 0;
  let prevPhase = '', prevCount = -1;
  let camX = 0, camY = 6, camZ = 40, camInit = false;
  let thumpCd = 0, padCd = 0, goCd = 0, splashCd = 0;
  let excite = 0, swellCur = 0.5, swellTarget = 0.5, swellTimer = 0;
  let gullTimer = 14;

  // ---- settings -------------------------------------------------------------
  function vol(key, fallback) {
    if (settingsStore && typeof settingsStore.get === 'function') {
      const v = Number(settingsStore.get(key));
      if (Number.isFinite(v)) return clamp01(v);
    }
    return fallback;
  }

  function applyVolumes() {
    if (!ctx) return;
    const now = ctx.currentTime;
    masterBus.gain.setTargetAtTime(vol('audio.master', AUDIO.master), now, 0.03);
    sfxBus.gain.setTargetAtTime(vol('audio.sfx', AUDIO.sfx), now, 0.03);
    crowdBus.gain.setTargetAtTime(vol('audio.crowd', AUDIO.crowd), now, 0.03);
  }

  const unsubscribe = settingsStore && typeof settingsStore.subscribe === 'function'
    ? settingsStore.subscribe((key) => {
        if (typeof key === 'string' && key.indexOf('audio.') === 0) applyVolumes();
      })
    : null;

  // ---- graph construction ----------------------------------------------------
  function makeNoiseBuffer(seconds, brown) {
    const len = Math.max(1, Math.floor(ctx.sampleRate * seconds));
    const buf = ctx.createBuffer(1, len, ctx.sampleRate);
    const d = buf.getChannelData(0);
    if (brown) {
      // leaky-integrated white ⇒ brown-ish rumble; normalized after
      let acc = 0, peak = 0;
      for (let i = 0; i < len; i++) {
        acc = acc * 0.985 + (Math.random() * 2 - 1) * 0.06;
        d[i] = acc;
        const a = Math.abs(acc);
        if (a > peak) peak = a;
      }
      if (peak > 0) { const inv = 1 / peak; for (let i = 0; i < len; i++) d[i] *= inv; }
    } else {
      for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
    }
    return buf;
  }

  function loopSource(buf) {
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.loop = true;
    src.start();
    liveSources.push(src);
    return src;
  }

  function build() {
    const AC = (typeof window !== 'undefined' && (window.AudioContext || window.webkitAudioContext))
      || (typeof AudioContext !== 'undefined' ? AudioContext : null);
    if (!AC) return; // plain Node / unsupported browser: stay a silent no-op
    ctx = new AC();

    masterBus = ctx.createGain();
    masterBus.connect(ctx.destination);
    sfxBus = ctx.createGain();
    sfxBus.connect(masterBus);
    crowdBus = ctx.createGain();
    crowdBus.connect(masterBus);

    whiteBuf = makeNoiseBuffer(1.5, false);
    brownBuf = makeNoiseBuffer(5, true);

    // Engine: two detuned saws → level → lowpass → sfx. Near-silent at idle.
    engLevel = ctx.createGain();
    engLevel.gain.value = 0;
    engFilter = ctx.createBiquadFilter();
    engFilter.type = 'lowpass';
    engFilter.frequency.value = engCutCur;
    engFilter.Q.value = 0.8;
    engLevel.connect(engFilter);
    engFilter.connect(sfxBus);
    engOscA = ctx.createOscillator();
    engOscA.type = 'sawtooth';
    engOscA.frequency.value = ENGINE_BASE_HZ;
    engOscB = ctx.createOscillator();
    engOscB.type = 'sawtooth';
    engOscB.frequency.value = ENGINE_BASE_HZ;
    engOscB.detune.value = ENGINE_DETUNE_CENTS;
    applyEngineVoice();   // voicing picked before resume() lands on fresh oscillators
    engOscA.connect(engLevel);
    engOscB.connect(engLevel);
    engOscA.start();
    engOscB.start();
    liveSources.push(engOscA, engOscB);

    // Boost roar: filtered noise + sub sine behind one swell gain.
    boostGain = ctx.createGain();
    boostGain.gain.value = 0;
    boostGain.connect(sfxBus);
    const boostFilter = ctx.createBiquadFilter();
    boostFilter.type = 'bandpass';
    boostFilter.frequency.value = 520;
    boostFilter.Q.value = 0.7;
    const boostNoiseMix = ctx.createGain();
    boostNoiseMix.gain.value = 0.8;
    loopSource(whiteBuf).connect(boostFilter);
    boostFilter.connect(boostNoiseMix);
    boostNoiseMix.connect(boostGain);
    boostSub = ctx.createOscillator();
    boostSub.type = 'sine';
    boostSub.frequency.value = 52;
    const boostSubMix = ctx.createGain();
    boostSubMix.gain.value = 0.5;
    boostSub.connect(boostSubMix);
    boostSubMix.connect(boostGain);
    boostSub.start();
    liveSources.push(boostSub);

    // Wind: lowpassed noise, gain by speed².
    windFilter = ctx.createBiquadFilter();
    windFilter.type = 'lowpass';
    windFilter.frequency.value = 700;
    windFilter.Q.value = 0.4;
    windGain = ctx.createGain();
    windGain.gain.value = 0;
    loopSource(whiteBuf).connect(windFilter);
    windFilter.connect(windGain);
    windGain.connect(sfxBus);

    // Crowd ambience: shaped brown loop, slow random swells + excite in update().
    crowdFilter = ctx.createBiquadFilter();
    crowdFilter.type = 'lowpass';
    crowdFilter.frequency.value = crowdCutCur;
    crowdFilter.Q.value = 0.5;
    crowdAmb = ctx.createGain();
    crowdAmb.gain.value = 0;
    loopSource(brownBuf).connect(crowdFilter);
    crowdFilter.connect(crowdAmb);
    crowdAmb.connect(crowdBus);

    // One-shot voice pool.
    voices = [];
    for (let i = 0; i < VOICES; i++) {
      const f = ctx.createBiquadFilter();
      f.type = 'lowpass';
      f.frequency.value = 18000;
      f.Q.value = 0.7;
      const g = ctx.createGain();
      g.gain.value = 0;
      f.connect(g);
      voices.push({ f, g, busyUntil: 0, bus: null });
    }

    applyVolumes();
  }

  function ready() {
    return !!ctx && ctx.state === 'running' && !disposed;
  }

  // ---- one-shot machinery ------------------------------------------------------
  function acquireVoice(dur, bus) {
    const now = ctx.currentTime;
    let v = null, oldest = voices[0];
    for (let i = 0; i < voices.length; i++) {
      const c = voices[i];
      if (c.busyUntil < oldest.busyUntil) oldest = c;
      if (c.busyUntil <= now) { v = c; break; }
    }
    if (!v) v = oldest; // pool exhausted: steal the voice closest to done
    v.busyUntil = now + dur;
    const dest = bus || sfxBus;
    if (v.bus !== dest) {
      try { v.g.disconnect(); } catch { /* not connected yet */ }
      v.g.connect(dest);
      v.bus = dest;
    }
    v.f.frequency.cancelScheduledValues(now);
    v.f.frequency.setValueAtTime(18000, now);
    v.f.type = 'lowpass';
    v.f.Q.value = 0.7;
    v.g.gain.cancelScheduledValues(now);
    v.g.gain.setValueAtTime(0.0001, now);
    return v;
  }

  // attack/decay envelope (exponential release; never ramp from/to true zero)
  function envAD(param, t0, peak, attack, decay) {
    param.setValueAtTime(0.0001, t0);
    param.linearRampToValueAtTime(Math.max(peak, 0.0002), t0 + attack);
    param.exponentialRampToValueAtTime(0.0001, t0 + attack + decay);
  }

  function distAtt(x, y, z) {
    if (!camInit) return 1;
    const dx = x - camX, dy = y - camY, dz = z - camZ;
    const d2 = dx * dx + dy * dy + dz * dz;
    return REF_DIST * REF_DIST / (REF_DIST * REF_DIST + d2);
  }

  // splash burst: noise through a sweeping lowpass, gain by impact speed
  function splash(impact) {
    const inten = clamp01(impact / 16);
    const dur = 0.28 + 0.34 * inten;
    const t0 = ctx.currentTime;
    const v = acquireVoice(dur + 0.1);
    v.f.frequency.setValueAtTime(3200 + 2200 * inten, t0);
    v.f.frequency.exponentialRampToValueAtTime(420, t0 + dur);
    const src = ctx.createBufferSource();
    src.buffer = whiteBuf;
    src.connect(v.f);
    envAD(v.g.gain, t0, 0.22 + 0.6 * inten, 0.012, dur);
    src.start(t0);
    src.stop(t0 + dur + 0.05);
  }

  // membrane thump: sine pitch-drop + a short noise click sharing one envelope
  function thump(gain, pitchMul) {
    const t0 = ctx.currentTime;
    const v = acquireVoice(0.34);
    v.f.frequency.setValueAtTime(1700, t0);
    const osc = ctx.createOscillator();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(175 * pitchMul, t0);
    osc.frequency.exponentialRampToValueAtTime(55, t0 + 0.16);
    osc.connect(v.f);
    const click = ctx.createBufferSource();
    click.buffer = whiteBuf;
    click.connect(v.f);
    envAD(v.g.gain, t0, gain, 0.004, 0.28);
    osc.start(t0);
    osc.stop(t0 + 0.32);
    click.start(t0);
    click.stop(t0 + 0.02); // just the attack transient
  }

  function blip(freq, dur, gain, type) {
    const t0 = ctx.currentTime;
    const v = acquireVoice(dur + 0.05);
    const osc = ctx.createOscillator();
    osc.type = type || 'triangle';
    osc.frequency.setValueAtTime(freq, t0);
    osc.connect(v.f);
    envAD(v.g.gain, t0, gain, 0.006, dur);
    osc.start(t0);
    osc.stop(t0 + dur + 0.03);
  }

  // boost-pad pickup: quick ascending arpeggio on a single oscillator
  function padPickup(big) {
    const t0 = ctx.currentTime;
    const dur = big ? 0.3 : 0.22;
    const v = acquireVoice(dur + 0.05);
    const osc = ctx.createOscillator();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(660, t0);
    osc.frequency.setValueAtTime(990, t0 + 0.07);
    if (big) osc.frequency.setValueAtTime(1320, t0 + 0.14);
    osc.connect(v.f);
    envAD(v.g.gain, t0, 0.3, 0.008, dur);
    osc.start(t0);
    osc.stop(t0 + dur + 0.03);
  }

  // supersonic transition: bandpass noise sweep up-then-down
  function whoosh() {
    const t0 = ctx.currentTime;
    const v = acquireVoice(0.75);
    v.f.type = 'bandpass';
    v.f.Q.value = 1.1;
    v.f.frequency.setValueAtTime(260, t0);
    v.f.frequency.exponentialRampToValueAtTime(3200, t0 + 0.26);
    v.f.frequency.exponentialRampToValueAtTime(900, t0 + 0.62);
    const src = ctx.createBufferSource();
    src.buffer = whiteBuf;
    src.connect(v.f);
    envAD(v.g.gain, t0, 0.5, 0.09, 0.55);
    src.start(t0);
    src.stop(t0 + 0.72);
  }

  // goal horn: three saws glide into a chord, hold, release
  function goalHorn(long) {
    const dur = long ? 2.6 : 1.8;
    const t0 = ctx.currentTime;
    const v = acquireVoice(dur + 0.2);
    v.f.frequency.setValueAtTime(1500, t0);
    for (let i = 0; i < HORN_FREQS.length; i++) {
      const f = HORN_FREQS[i];
      const osc = ctx.createOscillator();
      osc.type = 'sawtooth';
      osc.frequency.setValueAtTime(f * 0.82, t0);
      osc.frequency.exponentialRampToValueAtTime(f, t0 + 0.14);
      osc.connect(v.f);
      osc.start(t0);
      osc.stop(t0 + dur + 0.1);
    }
    const g = v.g.gain;
    g.setValueAtTime(0.0001, t0);
    g.linearRampToValueAtTime(0.42, t0 + 0.06);
    g.setValueAtTime(0.42, t0 + dur - 0.5);
    g.exponentialRampToValueAtTime(0.0001, t0 + dur);
  }

  // crowd eruption: broadband roar swell routed to the crowd bus
  function eruption(strength) {
    const t0 = ctx.currentTime;
    const v = acquireVoice(3.6, crowdBus);
    v.f.type = 'bandpass';
    v.f.Q.value = 0.6;
    v.f.frequency.setValueAtTime(1100, t0);
    const src = ctx.createBufferSource();
    src.buffer = whiteBuf;
    src.loop = true;
    src.connect(v.f);
    envAD(v.g.gain, t0, 0.7 * clamp01(strength), 0.25, 3.0);
    src.start(t0);
    src.stop(t0 + 3.5);
  }

  // low boom (demolition / goal punch), distance-attenuated
  function boom(att) {
    const t0 = ctx.currentTime;
    const v = acquireVoice(0.6);
    v.f.frequency.setValueAtTime(500, t0);
    const osc = ctx.createOscillator();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(85, t0);
    osc.frequency.exponentialRampToValueAtTime(30, t0 + 0.4);
    osc.connect(v.f);
    const src = ctx.createBufferSource();
    src.buffer = whiteBuf;
    src.connect(v.f);
    envAD(v.g.gain, t0, 0.6 * att, 0.008, 0.5);
    osc.start(t0);
    osc.stop(t0 + 0.55);
    src.start(t0);
    src.stop(t0 + 0.12);
  }

  function goSound() {
    const t0 = ctx.currentTime;
    const v = acquireVoice(0.4);
    const oscA = ctx.createOscillator();
    oscA.type = 'triangle';
    oscA.frequency.setValueAtTime(1046, t0);
    const oscB = ctx.createOscillator();
    oscB.type = 'triangle';
    oscB.frequency.setValueAtTime(1568, t0);
    oscA.connect(v.f);
    oscB.connect(v.f);
    envAD(v.g.gain, t0, 0.45, 0.008, 0.34);
    oscA.start(t0);
    oscA.stop(t0 + 0.38);
    oscB.start(t0);
    oscB.stop(t0 + 0.38);
  }

  // lazy two-note gull chirp, far away and quiet (§10 ambient life)
  function gullCry() {
    if (!ready()) return;
    const t0 = ctx.currentTime;
    const v = acquireVoice(0.55);
    v.f.type = 'highpass';
    v.f.frequency.setValueAtTime(600, t0);
    const osc = ctx.createOscillator();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(1250, t0);
    osc.frequency.exponentialRampToValueAtTime(880, t0 + 0.12);
    osc.frequency.setValueAtTime(1180, t0 + 0.2);
    osc.frequency.exponentialRampToValueAtTime(820, t0 + 0.34);
    osc.connect(v.f);
    const g = v.g.gain;
    g.setValueAtTime(0.0001, t0);
    g.linearRampToValueAtTime(0.05, t0 + 0.03);
    g.linearRampToValueAtTime(0.008, t0 + 0.16);
    g.linearRampToValueAtTime(0.045, t0 + 0.22);
    g.exponentialRampToValueAtTime(0.0001, t0 + 0.5);
    osc.start(t0);
    osc.stop(t0 + 0.52);
  }

  // ---- public API ---------------------------------------------------------------
  function resume() {
    if (disposed) return;
    if (!ctx) build();
    if (ctx && ctx.state === 'suspended') {
      const p = ctx.resume();
      if (p && typeof p.catch === 'function') p.catch(() => {});
    }
  }

  function update(dt, renderStates, ownFlags, cameraPos) {
    if (!(dt > 0) || disposed) return;
    if (dt > 0.25) dt = 0.25; // tab-restore spike: don't slam the smoothers

    if (thumpCd > 0) thumpCd = thumpCd > dt ? thumpCd - dt : 0;
    if (padCd > 0) padCd = padCd > dt ? padCd - dt : 0;
    if (goCd > 0) goCd = goCd > dt ? goCd - dt : 0;
    if (splashCd > 0) splashCd = splashCd > dt ? splashCd - dt : 0;

    if (cameraPos && typeof cameraPos.x === 'number') {
      camX = cameraPos.x; camY = cameraPos.y; camZ = cameraPos.z;
      camInit = true;
    }

    const rs = renderStates;
    const own = rs ? rs.own : null;
    const hud = rs ? rs.hud : null;
    const flags = typeof ownFlags === 'number' ? ownFlags | 0
      : own ? own.flags | 0
      : hud ? hud.flags | 0 : 0;
    const isReady = ready();

    // --- own boat continuous layers -----------------------------------------
    let speed = 0, velY = 0, ownDeep = false;
    if (own && own.vel) {
      const v = own.vel;
      speed = Math.sqrt(v.x * v.x + v.y * v.y + v.z * v.z);
      velY = v.y;
      if (own.pos) ownDeep = own.pos.y < -0.45; // hull buried → muffle
    }
    const speedNorm = clamp01(speed / MOVE.maxSpeed);
    const boosting = (flags & F_BOOST) !== 0;

    if (isReady) {
      // Engine: pitch/gain follow speed (+ a kick while boosting); near-silent
      // at idle drift; lowpass collapses when the hull is deep (underwater muffle).
      const drive = own ? Math.max(speedNorm, boosting ? 0.5 : 0) : 0;
      let fT = ENGINE_BASE_HZ + ENGINE_SPAN_HZ * drive + (boosting ? 18 : 0);
      let cT = 240 + 2900 * drive * drive;
      let gT = own ? AUDIO.engine * (0.045 + 0.62 * Math.pow(drive, 1.25)) : 0;
      if (ownDeep) { cT *= 0.3; gT *= 0.75; }
      engFreqCur = approach(engFreqCur, fT, 6, dt);
      engCutCur = approach(engCutCur, cT, 8, dt);
      engGainCur = approach(engGainCur, gT, 10, dt);
      engOscA.frequency.value = engFreqCur;
      engOscB.frequency.value = engFreqCur;
      engFilter.frequency.value = engCutCur;
      engLevel.gain.value = engGainCur;

      // Boost roar: fast attack, slower release; sub pitch rides speed a little.
      boostCur = approach(boostCur, boosting ? 0.8 : 0, boosting ? 22 : 7, dt);
      boostGain.gain.value = boostCur;
      boostSub.frequency.value = 50 + 28 * speedNorm;

      // Wind ∝ speed².
      windCur = approach(windCur, 0.5 * speedNorm * speedNorm, 4, dt);
      windGain.gain.value = windCur;
      windFilter.frequency.value = 500 + 1300 * speedNorm;
    }

    // --- own flag / boost transitions ----------------------------------------
    if (own) {
      if (flagsInit) {
        const wasWater = (prevFlags & F_WATER) !== 0;
        const isWater = (flags & F_WATER) !== 0;
        if (!wasWater && isWater && splashCd <= 0) {
          const impact = -prevVelY;
          if (impact > LAND_MIN_IMPACT && isReady) {
            splash(impact);
            splashCd = 0.25;
          }
        }
        if ((flags & F_SUPER) !== 0 && (prevFlags & F_SUPER) === 0 && isReady) whoosh();
        const boost = own.boost || 0;
        if (prevBoost >= 0 && boost - prevBoost > PAD_PICKUP_JUMP && padCd <= 0) {
          // Regen is 4/s — a same-frame jump this big can only be a pad pickup.
          if (isReady) padPickup(boost - prevBoost > 50);
          padCd = 0.2;
        }
        prevBoost = boost;
      } else {
        prevBoost = own.boost || 0;
        flagsInit = true;
      }
      prevFlags = flags;
      prevVelY = velY;
    }

    // --- ball touch thumps -----------------------------------------------------
    const ball = rs ? rs.ball : null;
    if (ball && ball.vel && ball.pos) {
      const bv = ball.vel;
      if (ballInit) {
        const dvx = bv.x - emaBvx, dvy = bv.y - emaBvy, dvz = bv.z - emaBvz;
        const dv = Math.sqrt(dvx * dvx + dvy * dvy + dvz * dvz);
        if (dv > BALL_TOUCH_DV && thumpCd <= 0 && isReady) {
          // boat within reach ⇒ full membrane touch; otherwise a duller bounce
          let nearBoat = false;
          const bp = ball.pos;
          if (own && own.pos) {
            const dx = own.pos.x - bp.x, dy = own.pos.y - bp.y, dz = own.pos.z - bp.z;
            nearBoat = dx * dx + dy * dy + dz * dz < 42;
          }
          const remotes = rs.remotes;
          if (!nearBoat && remotes) {
            for (let i = 0; i < remotes.length; i++) {
              const rp = remotes[i].pos;
              if (!rp) continue;
              const dx = rp.x - bp.x, dy = rp.y - bp.y, dz = rp.z - bp.z;
              if (dx * dx + dy * dy + dz * dz < 42) { nearBoat = true; break; }
            }
          }
          const att = distAtt(bp.x, bp.y, bp.z);
          const punch = clamp01(dv / 18);
          thump(
            (nearBoat ? 0.85 : 0.4) * (0.35 + 0.65 * punch) * att,
            (nearBoat ? 1 : 0.75) * (0.92 + 0.16 * Math.random())
          );
          thumpCd = 0.09;
        }
        // short EMA — catches hits that interpolation smears across frames
        const k = 1 - Math.exp(-12 * dt);
        emaBvx += (bv.x - emaBvx) * k;
        emaBvy += (bv.y - emaBvy) * k;
        emaBvz += (bv.z - emaBvz) * k;
      } else {
        emaBvx = bv.x; emaBvy = bv.y; emaBvz = bv.z;
        ballInit = true;
      }
    }

    // --- countdown blips + GO ----------------------------------------------------
    if (hud) {
      const phase = hud.phase || '';
      const count = hud.count | 0;
      if (phase === 'countdown' && count !== prevCount && count > 0 && isReady) {
        blip(740, 0.09, 0.4);
      }
      if (prevPhase === 'countdown' && phase !== 'countdown' && phase !== '' && goCd <= 0) {
        if (isReady) goSound();
        goCd = 1;
        excite = Math.max(excite, 0.3);
      }
      prevPhase = phase;
      prevCount = count;
    }

    // --- crowd ambience: slow random swells + event excitement --------------------
    excite *= Math.exp(-dt / EXCITE_TAU);
    swellTimer -= dt;
    if (swellTimer <= 0) {
      swellTarget = 0.25 + 0.75 * Math.random();
      swellTimer = 4 + 6 * Math.random();
    }
    swellCur = approach(swellCur, swellTarget, 0.5, dt);
    if (isReady) {
      const target = Math.min(1.1, (0.26 + 0.2 * swellCur) * (1 + 2.4 * excite));
      crowdCur = approach(crowdCur, target, 2.5, dt);
      crowdAmb.gain.value = crowdCur;
      crowdCutCur = approach(crowdCutCur, 750 + 1900 * excite, 3, dt);
      crowdFilter.frequency.value = crowdCutCur;
    }

    // --- ambient gull, rarely ------------------------------------------------------
    gullTimer -= dt;
    if (gullTimer <= 0) {
      gullTimer = 12 + 18 * Math.random();
      gullCry();
    }
  }

  function onEvent(evt) {
    if (!evt || !evt.kind || disposed) return;
    switch (evt.kind) {
      case 'goal':
        excite = 1;
        if (ready()) {
          goalHorn(false);
          eruption(1);
          if (evt.pos) boom(distAtt(evt.pos.x || 0, evt.pos.y || 0, evt.pos.z || 0));
        }
        break;
      case 'demo':
        excite = Math.max(excite, 0.5); // crowd stirs for a wreck
        if (ready() && evt.pos) boom(distAtt(evt.pos.x || 0, evt.pos.y || 0, evt.pos.z || 0) * 0.8);
        break;
      case 'freeplayGoal':
        if (ready() && evt.pos) boom(distAtt(evt.pos.x || 0, evt.pos.y || 0, evt.pos.z || 0) * 0.7);
        break;
      case 'kickoff':
        excite = Math.max(excite, 0.25);
        if (goCd <= 0) {
          if (ready()) goSound();
          goCd = 1; // phase-transition GO and the kickoff event share one cooldown
        }
        break;
      case 'matchEnd':
        excite = 1;
        if (ready()) {
          goalHorn(true);
          eruption(1);
        }
        break;
      case 'explode':
        if (ready()) {
          boom(evt.pos ? distAtt(evt.pos.x || 0, evt.pos.y || 0, evt.pos.z || 0) : 1);
        }
        break;
      case 'countdown':
        if (ready()) blip(740, 0.09, 0.4);
        break;
      default:
        break;
    }
  }

  // menu hover/click ticks — lobby + pause menu call these directly
  function uiTick(kind) {
    if (!ready()) return;
    if (kind === 'hover') blip(1900, 0.03, 0.08);
    else blip(1250, 0.045, 0.18);
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    if (unsubscribe) unsubscribe();
    for (let i = 0; i < liveSources.length; i++) {
      try { liveSources[i].stop(); } catch { /* already stopped */ }
    }
    liveSources.length = 0;
    if (ctx) {
      try { masterBus.disconnect(); } catch { /* detached */ }
      const p = ctx.close();
      if (p && typeof p.catch === 'function') p.catch(() => {});
      ctx = null;
    }
  }

  // V6 §2: three engine voicings — waveform + register + filter character.
  let engineVoice = 'sport';
  function applyEngineVoice() {
    if (!engOscA) return;
    if (engineVoice === 'deep') {
      engOscA.type = 'sawtooth'; engOscB.type = 'square';
      engOscA.frequency.value = ENGINE_BASE_HZ * 0.62;
      engOscB.frequency.value = ENGINE_BASE_HZ * 0.62;
      engOscB.detune.value = ENGINE_DETUNE_CENTS * 0.6;
      if (engFilter) engFilter.Q.value = 0.6;
    } else if (engineVoice === 'classic') {
      engOscA.type = 'triangle'; engOscB.type = 'sawtooth';
      engOscA.frequency.value = ENGINE_BASE_HZ * 0.85;
      engOscB.frequency.value = ENGINE_BASE_HZ * 0.85;
      engOscB.detune.value = ENGINE_DETUNE_CENTS * 1.8;
      if (engFilter) engFilter.Q.value = 1.4;
    } else {
      engOscA.type = 'sawtooth'; engOscB.type = 'sawtooth';
      engOscA.frequency.value = ENGINE_BASE_HZ;
      engOscB.frequency.value = ENGINE_BASE_HZ;
      engOscB.detune.value = ENGINE_DETUNE_CENTS;
      if (engFilter) engFilter.Q.value = 0.8;
    }
  }
  function setEngineVoice(v) { engineVoice = v || 'sport'; applyEngineVoice(); }

  return { resume, update, onEvent, uiTick, gullCry, dispose, setEngineVoice };
}
