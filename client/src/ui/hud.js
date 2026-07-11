// Rocket Wake — in-match HUD overlay. Hand-rolled DOM, zero framework.
//
//   const hud = new HUD(rootEl /* defaults to #ui, else document.body */);
//   hud.update({ boost, speed, supersonic, hasFlip, score: [b, o],
//                clock, phase, count, pingMs });          // per frame, all fields optional
//   hud.updateNameTags([{ name, screenX, screenY, visible, team }, …]); // per frame, pooled
//   hud.showGoal(team, scorerName?)                       // team: 'blue'|'orange'|0|1
//   hud.showMatchEnd(winnerTeam, [blue, orange], opts?)   // opts: { isHost, onRematch, onLeave }
//   hud.setMatchEndHost(bool) / hud.hideMatchEnd()        // end-panel host flip / dismiss
//   hud.showReplay(info) / hud.hideReplay()               // V2 §7 letterbox + REPLAY badge + scorer
//   hud.showBanner(text, sub, team|null, holdMs?)         // generic sweep banner
//   hud.showHint(text) / hud.hideHint()                   // spectate / waiting states
//   hud.setPerf(text)                                     // V5 §1 subtle tier/FPS readout ('' hides)
//   hud.setVisible(bool); hud.destroy();
//
// clock is seconds remaining (snap format); clock < 0 means overtime — the HUD
// counts OT up locally ("OT +m:ss"). Every update path is change-cached so a
// steady frame does zero DOM writes. No document/window access at module scope.

import { TEAM_COLORS } from '../../../shared/constants.js';

const hex = (n) => '#' + n.toString(16).padStart(6, '0');
const BLUE = hex(TEAM_COLORS.default.blue);
const ORANGE = hex(TEAM_COLORS.default.orange);

const nowMs = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

const STYLE_ID = 'rw-hud-style';
const FONT = `-apple-system, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif`;

// Team colors always go through the CSS vars so settings.js's colorblind toggle
// (--rw-blue / --rw-orange on :root) recolors the HUD live; constants are fallbacks.
const CSS = `
#rw-hud {
  position: absolute; inset: 0; overflow: hidden; z-index: 10;
  pointer-events: none; user-select: none;
  font-family: ${FONT}; color: #eaf6ff;
  --hud-glass: rgba(8, 17, 26, 0.55);
  --hud-edge: rgba(150, 210, 255, 0.16);
}
#rw-hud.rw-hidden { display: none; }
#rw-hud .rw-glass {
  background: var(--hud-glass);
  border: 1px solid var(--hud-edge);
  border-radius: 10px;
  backdrop-filter: blur(8px) saturate(1.2);
  -webkit-backdrop-filter: blur(8px) saturate(1.2);
  box-shadow: 0 4px 18px rgba(0, 0, 0, 0.35);
}

/* ---- score header — RLCS broadcast blocks (V9.5, John's reference) ---- */
#rw-hud .rw-score {
  position: absolute; top: 0; left: 50%; transform: translateX(-50%);
  display: flex; align-items: stretch;
  filter: drop-shadow(0 5px 14px rgba(0, 0, 0, 0.45));
}
#rw-hud.rw-freeplay .rw-score { display: none; } /* freeplay: no score, no clock */
#rw-hud.rw-freeplay .rw-ping { display: none; } /* V9.8: local freeplay has no wire to ping */
#rw-hud .rw-team {
  min-width: 74px; text-align: center; padding: 7px 16px 6px;
  font-size: 30px; font-weight: 900; font-style: italic; color: #fff;
  font-variant-numeric: tabular-nums;
  transform: skewX(-10deg); margin-top: -1px;
}
#rw-hud .rw-team > span { display: inline-block; transform: skewX(10deg); }
#rw-hud .rw-team.blue {
  background: linear-gradient(180deg, var(--rw-blue, ${BLUE}),
    color-mix(in srgb, var(--rw-blue, ${BLUE}) 60%, #04101b));
  border-bottom: 3px solid color-mix(in srgb, var(--rw-blue, ${BLUE}) 60%, #fff);
  margin-right: -6px;
}
#rw-hud .rw-team.orange {
  background: linear-gradient(180deg, var(--rw-orange, ${ORANGE}),
    color-mix(in srgb, var(--rw-orange, ${ORANGE}) 60%, #1b0a02));
  border-bottom: 3px solid color-mix(in srgb, var(--rw-orange, ${ORANGE}) 60%, #fff);
  margin-left: -6px;
}
#rw-hud .rw-clock {
  position: relative; z-index: 1; min-width: 108px; padding: 9px 18px 6px; text-align: center;
  font-size: 24px; font-weight: 900; font-style: italic; letter-spacing: 1.5px;
  font-variant-numeric: tabular-nums; color: #eaf6ff;
  background:
    repeating-linear-gradient(115deg, rgba(127, 231, 255, .05) 0 2px, transparent 2px 9px),
    linear-gradient(180deg, #0c2438, #06141f);
  transform: skewX(-10deg); border-bottom: 2px solid rgba(127, 231, 255, 0.4);
}
#rw-hud .rw-clock > span { display: inline-block; transform: skewX(10deg); }
#rw-hud .rw-clock.ot { color: #ffd75e; text-shadow: 0 0 12px rgba(255, 200, 80, 0.6); }
#rw-hud .rw-clock.low { color: #ff5d5d; animation: rw-pulse 1s ease-in-out infinite; }
@keyframes rw-pulse { 50% { opacity: 0.55; } }

/* ---- boost gauge — V9.5 premium: keel-cut plate, hot gradient arc ---- */
#rw-hud .rw-boost { position: absolute; right: 24px; bottom: 30px; width: 132px; height: 132px; }
#rw-hud.rw-replaying .rw-boost { display: none; } /* replays are cinema — no gauge */
#rw-hud .rw-boost::before {
  content: ''; position: absolute; inset: 4px;
  background:
    repeating-linear-gradient(115deg, rgba(127, 231, 255, .04) 0 2px, transparent 2px 10px),
    linear-gradient(165deg, rgba(16, 42, 62, .85), rgba(5, 16, 27, .9));
  clip-path: polygon(0 22px, 22px 0, 100% 0, 100% calc(100% - 22px), calc(100% - 22px) 100%, 0 100%);
  box-shadow: inset 0 0 0 1.5px rgba(127, 231, 255, .25);
}
#rw-hud .rw-boost svg { position: absolute; inset: 0; width: 100%; height: 100%; }
#rw-hud .rw-boost circle { fill: none; stroke-width: 8; stroke-linecap: round; }
#rw-hud .rw-boost .rw-track { stroke: rgba(255, 255, 255, 0.10); }
#rw-hud .rw-boost .rw-fill {
  stroke: url(#rw-boost-grad);
  filter: drop-shadow(0 0 7px rgba(255, 159, 82, 0.6));
  transition: filter 120ms linear;
}
#rw-hud .rw-boost.full .rw-fill { filter: drop-shadow(0 0 13px rgba(255, 220, 120, 0.95)); }
#rw-hud .rw-boost.zero .rw-fill { opacity: .5; filter: none; }
#rw-hud .rw-boost-num {
  position: absolute; inset: 0; display: flex; align-items: center; justify-content: center;
  font-size: 37px; font-weight: 900; font-style: italic; padding-bottom: 8px;
  font-variant-numeric: tabular-nums; color: #fff;
  text-shadow: 0 0 14px rgba(255, 170, 80, 0.45), 0 2px 0 rgba(0, 0, 0, 0.4);
}
#rw-hud .rw-boost-label {
  position: absolute; left: 0; right: 0; bottom: 30px; text-align: center;
  font-size: 9px; font-weight: 900; font-style: italic; letter-spacing: 4px;
  color: rgba(255, 200, 120, 0.75);
}
#rw-hud .rw-flip-dot {
  position: absolute; left: 50%; bottom: 6px; transform: translateX(-50%);
  width: 9px; height: 9px; border-radius: 50%;
  background: rgba(255, 255, 255, 0.14); transition: background 100ms, box-shadow 100ms;
}
#rw-hud .rw-flip-dot.on { background: #57ff9a; box-shadow: 0 0 10px #57ff9a; }

/* ---- supersonic callout (the m/s box is gone — V9.5, John) ---- */
#rw-hud .rw-super {
  position: absolute; left: 26px; bottom: 40px; display: none;
  font-size: 13px; font-weight: 900; font-style: italic; letter-spacing: 4px;
  color: #ffd75e; text-shadow: 0 0 14px rgba(255, 200, 80, 0.85);
  animation: rw-flicker 300ms steps(2) infinite;
}
@keyframes rw-flicker { 50% { opacity: 0.6; } }
#rw-hud .rw-super.show { display: block; }

/* ---- ping ---- */
#rw-hud .rw-ping {
  position: absolute; right: 12px; bottom: 8px;
  font-size: 11px; letter-spacing: 1px; font-variant-numeric: tabular-nums; opacity: 0.9;
}

/* ---- perf/tier readout (V5 §1: current quality tier, subtle; FPS via toggle) ---- */
#rw-hud .rw-perf {
  position: absolute; right: 12px; bottom: 24px;
  font-size: 10px; letter-spacing: 1.5px; font-variant-numeric: tabular-nums;
  text-transform: uppercase; color: rgba(234, 246, 255, 0.42);
}
#rw-hud .rw-ping.good { color: #6dff9c; }
#rw-hud .rw-ping.ok   { color: #ffd75e; }
#rw-hud .rw-ping.bad  { color: #ff5d5d; }

/* ---- kickoff countdown ---- */
#rw-hud .rw-count {
  position: absolute; left: 50%; top: 34%; transform: translate(-50%, -50%);
  font-size: min(120px, 18vh); font-weight: 900; font-style: italic; letter-spacing: 4px;
  opacity: 0; text-shadow: 0 0 44px rgba(120, 200, 255, 0.55), 0 4px 0 rgba(0, 0, 0, 0.35);
}
#rw-hud .rw-count.show { animation: rw-pop 850ms cubic-bezier(0.16, 1.4, 0.3, 1) both; }
@keyframes rw-pop {
  0%   { transform: translate(-50%, -50%) scale(2.1); opacity: 0; }
  18%  { opacity: 1; }
  100% { transform: translate(-50%, -50%) scale(1); opacity: 1; }
}

/* ---- goal banner — V9.6 (John): big, cartoony, gamified ---- */
#rw-hud .rw-banner {
  position: absolute; left: 0; right: 0; top: 12%;
  padding: 18px 0 12px;
  display: none; flex-direction: column; align-items: center; justify-content: center;
  overflow: visible; --rw-banner-c: rgba(150, 210, 255, 0.9);
}
#rw-hud .rw-banner.show { display: flex; }
#rw-hud .rw-banner-card {
  margin-top: 6px; display: flex; justify-content: center;
  filter: drop-shadow(0 6px 14px rgba(3,14,22,.5));
  animation: rw-card-in 620ms 120ms cubic-bezier(.16,1.5,.3,1) both;
}
@keyframes rw-card-in {
  0% { transform: translateY(18px) scale(.7); opacity: 0; }
  100% { transform: translateY(0) scale(1); opacity: 1; }
}
#rw-hud .rw-banner-info {
  display: none; margin-top: 7px; padding: 3px 16px 4px;
  font-size: 14px; font-weight: 900; font-style: italic; letter-spacing: 3px;
  color: #fff; text-shadow: 0 1px 2px rgba(0,0,0,.5);
  background: color-mix(in srgb, var(--rw-banner-c) 40%, rgba(4, 16, 27, 0.75));
  clip-path: polygon(0 0, calc(100% - 8px) 0, 100% 8px, 100% 100%, 8px 100%, 0 calc(100% - 8px));
  animation: rw-card-in 620ms 240ms cubic-bezier(.16,1.5,.3,1) both;
}
#rw-hud .rw-banner-info.show { display: block; }
#rw-hud .rw-banner::before {
  content: ''; position: absolute; inset: 0; opacity: 0.30; overflow: hidden;
  clip-path: polygon(0 0, 100% 0, 100% 100%, 0 100%);
  background: linear-gradient(100deg,
    transparent 6%, var(--rw-banner-c) 30%, var(--rw-banner-c) 70%, transparent 94%);
  transform: translateX(-100%);
  animation: rw-sweep 1.1s cubic-bezier(0.2, 0.7, 0.2, 1) forwards;
}
@keyframes rw-sweep { to { transform: translateX(100%); } }
#rw-hud .rw-banner-text {
  position: relative; font-size: 128px; line-height: 1.02; padding: 0 28px;
  font-weight: 900; font-style: italic; letter-spacing: 6px;
  color: #fff;
  -webkit-text-stroke: 5px rgba(6, 20, 32, 0.85);
  paint-order: stroke fill;
  transform: rotate(-2.5deg);
  text-shadow:
    0 0 46px var(--rw-banner-c),
    0 9px 0 color-mix(in srgb, var(--rw-banner-c) 65%, #04101b),
    0 12px 22px rgba(0, 0, 0, 0.5);
  animation: rw-goal-slam 750ms cubic-bezier(0.16, 1.6, 0.3, 1) both;
}
@keyframes rw-goal-slam {
  0%   { transform: rotate(-8deg) scale(2.6); opacity: 0; }
  45%  { transform: rotate(-1.5deg) scale(0.94); opacity: 1; }
  70%  { transform: rotate(-3deg) scale(1.06); }
  100% { transform: rotate(-2.5deg) scale(1); }
}
#rw-hud .rw-banner-sub {
  position: relative; margin-top: 6px; font-size: 19px; font-weight: 900; font-style: italic; letter-spacing: 5px;
  color: rgba(234, 246, 255, 0.92); text-shadow: 0 0 14px var(--rw-banner-c);
}

/* ---- hint (spectate / waiting) ---- */
#rw-hud .rw-hint {
  position: absolute; left: 50%; bottom: 17%; transform: translateX(-50%);
  display: none; padding: 8px 20px; font-size: 13px; letter-spacing: 2px;
  color: rgba(234, 246, 255, 0.9);
}
#rw-hud .rw-hint.show { display: block; }

/* ---- replay letterbox (V2 §7) ---- */
#rw-hud .rw-lb {
  position: absolute; left: 0; right: 0; height: 11vh; background: #000;
  z-index: 6; transition: transform 320ms cubic-bezier(0.3, 0.9, 0.2, 1);
}
#rw-hud .rw-lb-top { top: 0; transform: translateY(-102%); }
#rw-hud .rw-lb-bot { bottom: 0; transform: translateY(102%); }
#rw-hud.rw-replaying .rw-lb-top, #rw-hud.rw-replaying .rw-lb-bot { transform: translateY(0); }
#rw-hud .rw-replay-badge {
  position: absolute; top: calc(11vh + 16px); left: 26px; z-index: 7;
  display: none; align-items: center; gap: 9px;
  font-size: 14px; font-weight: 800; font-style: italic; letter-spacing: 5px;
  color: #fff; text-shadow: 0 0 14px rgba(255, 255, 255, 0.4);
}
#rw-hud.rw-replaying .rw-replay-badge { display: flex; }
#rw-hud .rw-replay-badge::before {
  content: ''; width: 10px; height: 10px; border-radius: 50%;
  background: #ff3b3b; box-shadow: 0 0 10px #ff3b3b;
  animation: rw-blink 1s steps(2) infinite;
}
@keyframes rw-blink { 50% { opacity: 0.25; } }
#rw-hud .rw-replay-scorer {
  position: absolute; bottom: calc(11vh + 14px); left: 50%; transform: translateX(-50%);
  z-index: 7; display: none; padding: 5px 18px 7px; white-space: nowrap;
  font-size: 16px; font-weight: 800; font-style: italic; letter-spacing: 3px;
  color: #fff; text-shadow: 0 0 16px var(--rw-replay-c, rgba(150, 210, 255, 0.9));
  border-bottom: 3px solid var(--rw-replay-c, rgba(150, 210, 255, 0.9));
}
#rw-hud.rw-replaying .rw-replay-scorer { display: block; }
#rw-hud.rw-replaying .rw-banner { display: none; } /* V9.5: the goal splash never rides the letterbox */
#rw-hud .rw-replay-card {
  position: absolute; bottom: calc(11vh + 40px); left: 50%; transform: translateX(-50%);
  z-index: 7; display: none; filter: drop-shadow(0 6px 16px rgba(3, 14, 22, .6));
}
#rw-hud.rw-replaying .rw-replay-card { display: flex; }

/* ---- match end panel (V2 §9) ---- */
#rw-hud .rw-end {
  position: absolute; left: 50%; bottom: 13%; transform: translateX(-50%);
  display: none; flex-direction: column; align-items: center; gap: 12px;
  z-index: 8; pointer-events: auto;
}
#rw-hud .rw-end.show { display: flex; }
#rw-hud .rw-end-wait {
  display: none; padding: 6px 16px; font-size: 13px; letter-spacing: 2px;
  color: rgba(234, 246, 255, 0.85);
}
#rw-hud .rw-end:not(.host) .rw-end-wait { display: block; }
#rw-hud .rw-end-btns { display: flex; gap: 14px; }
#rw-hud .rw-endbtn {
  position: relative; overflow: hidden; cursor: pointer;
  padding: 13px 38px; border-radius: 12px; border: 1px solid rgba(255, 255, 255, 0.25);
  font-family: inherit; font-size: 17px; font-weight: 800; font-style: italic;
  letter-spacing: 3px; color: #fff; text-shadow: 0 1px 0 rgba(0, 0, 0, 0.35);
  transition: transform 120ms ease, filter 120ms ease;
}
#rw-hud .rw-endbtn::after {
  content: ''; position: absolute; inset: 0;
  background: linear-gradient(105deg, transparent 30%, rgba(255, 255, 255, 0.35) 50%, transparent 70%);
  transform: translateX(-120%); transition: transform 450ms ease;
}
#rw-hud .rw-endbtn:hover { transform: translateY(-2px) scale(1.03); filter: brightness(1.1); }
#rw-hud .rw-endbtn:hover::after { transform: translateX(120%); }
#rw-hud .rw-endbtn:active { transform: translateY(0) scale(0.98); }
#rw-hud .rw-end-rematch {
  display: none;
  background: linear-gradient(180deg, #43c974 0%, #1f9a52 55%, #16813f 100%);
  box-shadow: 0 6px 22px rgba(40, 190, 100, 0.35), inset 0 1px 0 rgba(255, 255, 255, 0.4);
}
#rw-hud .rw-end.host .rw-end-rematch { display: block; }
#rw-hud .rw-end-leave {
  background: linear-gradient(180deg, rgba(60, 82, 100, 0.95) 0%, rgba(30, 45, 60, 0.95) 100%);
  box-shadow: 0 6px 18px rgba(0, 0, 0, 0.4), inset 0 1px 0 rgba(255, 255, 255, 0.18);
}

/* ---- name tags ---- */
#rw-hud .rw-tags { position: absolute; inset: 0; }
#rw-hud .rw-tag {
  position: absolute; left: 0; top: 0; will-change: transform;
  padding: 2px 11px 3px; white-space: nowrap;
  font-size: 11.5px; font-weight: 800; letter-spacing: 0.8px; color: #fff;
  text-shadow: 0 1px 2px rgba(0, 0, 0, 0.55);
  clip-path: polygon(0 0, calc(100% - 7px) 0, 100% 7px, 100% 100%, 7px 100%, 0 calc(100% - 7px));
}
#rw-hud .rw-tag.blue {
  background: color-mix(in srgb, var(--rw-blue, ${BLUE}) 78%, transparent);
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--rw-blue, ${BLUE}) 55%, #fff);
}
#rw-hud .rw-tag.orange {
  background: color-mix(in srgb, var(--rw-orange, ${ORANGE}) 78%, transparent);
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--rw-orange, ${ORANGE}) 55%, #fff);
}
`;

function injectStyle(doc) {
  if (doc.getElementById(STYLE_ID)) return;
  const s = doc.createElement('style');
  s.id = STYLE_ID;
  s.textContent = CSS;
  doc.head.appendChild(s);
}

function mk(doc, tag, cls, parent, text) {
  const el = doc.createElement(tag);
  if (cls) el.className = cls;
  if (text !== undefined) el.textContent = text;
  parent.appendChild(el);
  return el;
}

function fmtClock(totalSec) {
  const s = totalSec < 0 ? 0 : totalSec | 0;
  const sec = s % 60;
  return ((s / 60) | 0) + ':' + (sec < 10 ? '0' + sec : sec);
}

function teamName(team) {
  return (team === 1 || team === 'orange') ? 'orange' : 'blue';
}

// Boost arc geometry: pathLength=100 circles, 75 units (=270°) visible, rotated
// so the gap sits at the bottom (gauge fills clockwise from bottom-left).
const ARC_SPAN = 75;

export class HUD {
  constructor(root) {
    const doc = root ? root.ownerDocument
      : (typeof document !== 'undefined' ? document : null);
    if (!doc) throw new Error('HUD requires a DOM document');
    if (!root) root = doc.getElementById('ui') || doc.body;
    injectStyle(doc);
    this._doc = doc;

    this.el = mk(doc, 'div', '', root);
    this.el.id = 'rw-hud';

    // Score header (RLCS blocks — inner spans counter the skew)
    const score = mk(doc, 'div', 'rw-score', this.el);
    const bWrap = mk(doc, 'div', 'rw-team blue', score);
    this._scoreBlue = mk(doc, 'span', '', bWrap, '0');
    const cWrap = mk(doc, 'div', 'rw-clock', score);
    this._clockBox = mk(doc, 'span', '', cWrap, '5:00');
    this._clockWrap = cWrap;
    const oWrap = mk(doc, 'div', 'rw-team orange', score);
    this._scoreOrange = mk(doc, 'span', '', oWrap, '0');

    // Boost gauge
    this._boostBox = mk(doc, 'div', 'rw-boost', this.el);
    const SVGNS = 'http://www.w3.org/2000/svg';
    const svg = doc.createElementNS(SVGNS, 'svg');
    svg.setAttribute('viewBox', '0 0 110 110');
    // hot orange→gold arc gradient (V9.5 premium gauge)
    const defs = doc.createElementNS(SVGNS, 'defs');
    const grad = doc.createElementNS(SVGNS, 'linearGradient');
    grad.setAttribute('id', 'rw-boost-grad');
    grad.setAttribute('x1', '0'); grad.setAttribute('y1', '1');
    grad.setAttribute('x2', '1'); grad.setAttribute('y2', '0');
    for (const [off, col] of [['0%', '#ff7722'], ['55%', '#ff9f52'], ['100%', '#ffd75e']]) {
      const stop = doc.createElementNS(SVGNS, 'stop');
      stop.setAttribute('offset', off);
      stop.setAttribute('stop-color', col);
      grad.appendChild(stop);
    }
    defs.appendChild(grad);
    svg.appendChild(defs);
    const track = doc.createElementNS(SVGNS, 'circle');
    const fill = doc.createElementNS(SVGNS, 'circle');
    for (const c of [track, fill]) {
      c.setAttribute('cx', '55');
      c.setAttribute('cy', '55');
      c.setAttribute('r', '46');
      c.setAttribute('pathLength', '100');
      c.setAttribute('transform', 'rotate(135 55 55)');
      svg.appendChild(c);
    }
    track.setAttribute('class', 'rw-track');
    track.setAttribute('stroke-dasharray', ARC_SPAN + ' ' + (100 - ARC_SPAN));
    fill.setAttribute('class', 'rw-fill');
    fill.setAttribute('stroke-dasharray', '0 100');
    this._boostBox.appendChild(svg);
    this._boostFill = fill;
    this._boostNum = mk(doc, 'div', 'rw-boost-num', this._boostBox, '0');
    mk(doc, 'div', 'rw-boost-label', this._boostBox, 'BOOST');
    this._flipDot = mk(doc, 'div', 'rw-flip-dot', this._boostBox);

    // V9.5 (John): the m/s readout is gone; SUPERSONIC still calls out.
    this._superEl = mk(doc, 'div', 'rw-super', this.el, 'SUPERSONIC');

    // Ping, countdown, banner, hint, name-tag layer
    this._ping = mk(doc, 'div', 'rw-ping', this.el, '');
    this._perf = mk(doc, 'div', 'rw-perf', this.el, ''); // V5 tier/FPS readout
    this._count = mk(doc, 'div', 'rw-count', this.el, '');
    this._banner = mk(doc, 'div', 'rw-banner', this.el);
    this._bannerText = mk(doc, 'div', 'rw-banner-text', this._banner, '');
    this._bannerSub = mk(doc, 'div', 'rw-banner-sub', this._banner, '');
    this._bannerCard = mk(doc, 'div', 'rw-banner-card', this._banner); // V9: scorer's player banner rides the goal splash
    this._bannerInfo = mk(doc, 'div', 'rw-banner-info', this._banner, ''); // V9.6: goal clock + shot speed
    this._hint = mk(doc, 'div', 'rw-hint rw-glass', this.el, '');
    this._tagLayer = mk(doc, 'div', 'rw-tags', this.el);
    this._tagPool = [];

    // Replay letterbox + badge + scorer line (V2 §7 — driven via showReplay/hideReplay)
    this._lbTop = mk(doc, 'div', 'rw-lb rw-lb-top', this.el);
    this._lbBot = mk(doc, 'div', 'rw-lb rw-lb-bot', this.el);
    this._replayBadge = mk(doc, 'div', 'rw-replay-badge', this.el, 'REPLAY');
    this._replayScorer = mk(doc, 'div', 'rw-replay-scorer', this.el, '');
    this._replayCard = mk(doc, 'div', 'rw-replay-card', this.el);
    this.replayCardProvider = null; // main.js: (scorerId) => banner-card element

    // Match end panel (V2 §9): REMATCH (host) / waiting text + LEAVE. The panel
    // opts back into pointer events — the HUD root stays mouse-transparent.
    this._end = mk(doc, 'div', 'rw-end', this.el);
    this._endWait = mk(doc, 'div', 'rw-end-wait', this._end, 'waiting for host — returning to lobby…');
    const endBtns = mk(doc, 'div', 'rw-end-btns', this._end);
    this._endRematch = mk(doc, 'button', 'rw-endbtn rw-end-rematch', endBtns, 'REMATCH');
    this._endLeave = mk(doc, 'button', 'rw-endbtn rw-end-leave', endBtns, 'LEAVE');
    this._endRematch.type = 'button';
    this._endLeave.type = 'button';
    this._onRematch = null;
    this._onLeave = null;
    this._endRematch.addEventListener('click', () => { if (this._onRematch) this._onRematch(); });
    this._endLeave.addEventListener('click', () => { if (this._onLeave) this._onLeave(); });

    // Change caches — steady-state frames touch zero DOM.
    this._c = {
      boost: -1, boostCls: 0, speed: -1, super: null, flip: null,
      blue: -1, orange: -1, clockTxt: '', clockOt: false, clockLow: false,
      ping: -1, pingCls: '', count: -1, hintTxt: '', perf: ''
    };
    this._lastPhase = null;
    this._otStart = -1;
    this._countTimer = null;
    this._bannerTimer = null;
  }

  // s: { boost, speed, supersonic, hasFlip, score, clock, phase, count, pingMs } — all optional.
  update(s) {
    if (!s) return;
    const c = this._c;

    if (typeof s.boost === 'number') {
      let v = Math.round(s.boost);
      v = v < 0 ? 0 : v > 100 ? 100 : v;
      if (v !== c.boost) {
        c.boost = v;
        const on = (v * ARC_SPAN) / 100;
        this._boostFill.setAttribute('stroke-dasharray', on.toFixed(1) + ' ' + (100 - on).toFixed(1));
        this._boostNum.textContent = v;
        const cls = v >= 100 ? 2 : v <= 0 ? 1 : 0;
        if (cls !== c.boostCls) {
          c.boostCls = cls;
          this._boostBox.classList.toggle('full', cls === 2);
          this._boostBox.classList.toggle('zero', cls === 1);
        }
      }
    }

    if (s.supersonic !== undefined && !!s.supersonic !== c.super) {
      c.super = !!s.supersonic;
      this._superEl.classList.toggle('show', c.super);
    }
    if (s.hasFlip !== undefined && !!s.hasFlip !== c.flip) {
      c.flip = !!s.hasFlip;
      this._flipDot.classList.toggle('on', c.flip);
    }

    if (Array.isArray(s.score)) {
      const b = s.score[0] | 0, o = s.score[1] | 0;
      if (b !== c.blue) { c.blue = b; this._scoreBlue.textContent = b; }
      if (o !== c.orange) { c.orange = o; this._scoreOrange.textContent = o; }
    }

    if (typeof s.clock === 'number') {
      let txt;
      const ot = s.clock < 0;
      if (ot) {
        if (this._otStart < 0) this._otStart = nowMs();
        txt = 'OT +' + fmtClock((nowMs() - this._otStart) / 1000);
      } else {
        this._otStart = -1;
        txt = fmtClock(Math.ceil(s.clock));
      }
      if (txt !== c.clockTxt) { c.clockTxt = txt; this._clockBox.textContent = txt; }
      if (ot !== c.clockOt) { c.clockOt = ot; this._clockWrap.classList.toggle('ot', ot); }
      const low = !ot && s.clock < 31 && s.phase === 'play';
      if (low !== c.clockLow) { c.clockLow = low; this._clockWrap.classList.toggle('low', low); }
    }

    if (s.pingMs !== undefined && s.pingMs !== null) {
      const p = Math.max(0, Math.round(s.pingMs));
      if (p !== c.ping) {
        c.ping = p;
        this._ping.textContent = p + ' ms';
        const cls = p < 60 ? 'good' : p < 120 ? 'ok' : 'bad';
        if (cls !== c.pingCls) { c.pingCls = cls; this._ping.className = 'rw-ping ' + cls; }
      }
    }

    const phase = s.phase;
    if (phase !== undefined) {
      if (phase === 'countdown') {
        if (typeof s.count === 'number') {
          const n = Math.max(1, Math.ceil(s.count));
          if (n !== c.count || this._lastPhase !== 'countdown') {
            c.count = n;
            this._flashCount(String(n), 0);
          }
        }
      } else if (this._lastPhase === 'countdown' && (phase === 'kickoff' || phase === 'play')) {
        c.count = -1;
        this._flashCount('GO!', 800);
      } else if (phase !== this._lastPhase && phase !== 'kickoff') {
        c.count = -1;
        if (!this._countTimer) this._count.classList.remove('show');
      }
      this._lastPhase = phase;
    }
  }

  _flashCount(text, autoHideMs) {
    if (this._countTimer) { clearTimeout(this._countTimer); this._countTimer = null; }
    const el = this._count;
    el.textContent = text;
    el.classList.remove('show');
    void el.offsetWidth; // restart the pop animation
    el.classList.add('show');
    if (autoHideMs > 0) {
      this._countTimer = setTimeout(() => {
        el.classList.remove('show');
        this._countTimer = null;
      }, autoHideMs);
    }
  }

  // tags: [{ name, screenX, screenY, visible, team }] — pooled divs, per frame.
  updateNameTags(tags) {
    const pool = this._tagPool;
    const n = tags ? tags.length : 0;
    for (let i = 0; i < n; i++) {
      const t = tags[i];
      let el = pool[i];
      if (!el) {
        el = mk(this._doc, 'div', 'rw-tag', this._tagLayer, '');
        el._x = 1e9; el._y = 1e9; el._name = ''; el._team = ''; el._on = true;
        pool.push(el);
      }
      if (!t.visible) {
        if (el._on) { el._on = false; el.style.display = 'none'; }
        continue;
      }
      if (!el._on) { el._on = true; el.style.display = ''; }
      if (t.name !== el._name) { el._name = t.name; el.textContent = t.name; }
      const team = teamName(t.team);
      if (team !== el._team) { el._team = team; el.className = 'rw-tag ' + team; }
      const x = Math.round(t.screenX), y = Math.round(t.screenY);
      if (x !== el._x || y !== el._y) {
        el._x = x; el._y = y;
        el.style.transform = 'translate3d(' + x + 'px,' + y + 'px,0) translate(-50%,-130%)';
      }
    }
    for (let i = n; i < pool.length; i++) {
      const el = pool[i];
      if (el._on) { el._on = false; el.style.display = 'none'; }
    }
  }

  // V9: cardEl (optional) is the scorer's player-banner element — it rides the
  // goal splash under the GOAL! text, RL-style.
  // info (V9.6, optional): { clock, speed } — stamped under the banner card.
  showGoal(team, scorer, cardEl, info) {
    this._bannerCard.textContent = '';
    if (cardEl) this._bannerCard.appendChild(cardEl);
    this._bannerCard.style.display = cardEl ? '' : 'none';
    let line = '';
    if (info && typeof info.clock === 'number' && info.clock >= 0) line = 'AT ' + fmtClock(info.clock);
    if (info && typeof info.speed === 'number' && info.speed > 0) {
      line += (line ? '  ·  ' : '') + info.speed + ' M/S';
    }
    this._bannerInfo.textContent = line;
    this._bannerInfo.classList.toggle('show', !!line);
    this.showBanner('GOAL!', cardEl ? '' : (scorer ? String(scorer).toUpperCase() : ''), teamName(team), 3200);
  }

  // opts (optional): { isHost, onRematch, onLeave } — shows the end panel with a
  // REMATCH button for the host, else the "waiting for host" line; LEAVE always.
  showMatchEnd(winnerTeam, score, opts) {
    const t = teamName(winnerTeam);
    const sub = Array.isArray(score) ? score[0] + '  —  ' + score[1] : '';
    this.showBanner(t.toUpperCase() + ' WINS', sub, t, 6000);
    if (opts) {
      this._onRematch = typeof opts.onRematch === 'function' ? opts.onRematch : null;
      this._onLeave = typeof opts.onLeave === 'function' ? opts.onLeave : null;
      this.setMatchEndHost(!!opts.isHost);
    }
    this._end.classList.add('show');
  }

  /** Host migration during the over-window flips the panel live. */
  setMatchEndHost(isHost) {
    this._end.classList.toggle('host', !!isHost);
  }

  hideMatchEnd() {
    this._end.classList.remove('show');
  }

  // --- goal replay hooks (V2 §7) — called by replay.js ----------------------
  // info: { kind, team, scorer, scorerName, durationS }
  showReplay(info) {
    const team = info && (info.team === 'orange' || info.team === 1) ? 'orange'
      : info && (info.team === 'blue' || info.team === 0) ? 'blue' : null;
    this._replayScorer.style.setProperty('--rw-replay-c',
      team === 'orange' ? `var(--rw-orange, ${ORANGE})`
      : team === 'blue' ? `var(--rw-blue, ${BLUE})`
      : 'rgba(150, 210, 255, 0.9)');
    const name = info && info.scorerName ? String(info.scorerName).toUpperCase() : '';
    this._replayScorer.textContent = name ? name + '  —  GOAL' : 'GOAL';
    // V9.5 (John): the scorer's PLAYER BANNER rides the bottom of the letterbox.
    this._replayCard.textContent = '';
    const card = this.replayCardProvider && info && info.scorer != null
      ? this.replayCardProvider(info.scorer) : null;
    if (card) {
      this._replayCard.appendChild(card);
      this._replayScorer.style.display = 'none';
    } else {
      this._replayScorer.style.display = '';
    }
    this.el.classList.add('rw-replaying');
  }

  hideReplay() {
    this.el.classList.remove('rw-replaying');
  }

  showBanner(text, sub, team, holdMs = 3000) {
    if (this._bannerTimer) { clearTimeout(this._bannerTimer); this._bannerTimer = null; }
    const b = this._banner;
    b.style.setProperty('--rw-banner-c',
      team === 'orange' ? `var(--rw-orange, ${ORANGE})`
      : team === 'blue' ? `var(--rw-blue, ${BLUE})`
      : 'rgba(150, 210, 255, 0.9)');
    this._bannerText.textContent = text;
    this._bannerSub.textContent = sub || '';
    this._bannerSub.style.display = sub ? '' : 'none';
    if (text !== 'GOAL!' && this._bannerCard) {
      this._bannerCard.textContent = '';
      this._bannerCard.style.display = 'none';
      this._bannerInfo.classList.remove('show');
    }
    b.classList.remove('show');
    void b.offsetWidth; // restart sweep + pop
    b.classList.add('show');
    this._bannerTimer = setTimeout(() => {
      b.classList.remove('show');
      this._bannerTimer = null;
    }, holdMs);
  }

  /** V5 §1: subtle bottom-right readout — active quality tier, plus FPS when the
   *  settings toggle is on. main.js composes the text; '' hides it. Change-cached. */
  setPerf(text) {
    const t = text || '';
    if (t !== this._c.perf) { this._c.perf = t; this._perf.textContent = t; }
  }

  showHint(text) {
    if (text !== this._c.hintTxt) { this._c.hintTxt = text; this._hint.textContent = text; }
    this._hint.classList.add('show');
  }

  hideHint() {
    this._hint.classList.remove('show');
  }

  setVisible(v) {
    this.el.classList.toggle('rw-hidden', !v);
  }

  /** V9.5 (John): freeplay shows no score, no clock — just you and the water. */
  setFreeplay(v) {
    this.el.classList.toggle('rw-freeplay', !!v);
  }

  destroy() {
    if (this._countTimer) clearTimeout(this._countTimer);
    if (this._bannerTimer) clearTimeout(this._bannerTimer);
    this._countTimer = this._bannerTimer = null;
    if (this.el.parentNode) this.el.parentNode.removeChild(this.el);
  }
}
