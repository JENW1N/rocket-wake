// client/src/ui/endgame.js — V9.5 match ending (John: "an actual ending").
//
// Two screens, driven by main.js off the server phase machine:
//
//   PODIUM ('over', 9s) — "WINNER <TEAM>" over the water while the winning
//   boats sit re-seated facing the camera (server allows jump/boost/spin
//   only). Each winner gets their PLAYER BANNER projected under their boat
//   with RL-style accolade lines (STRIKER — 2 Goals…), MVP chip on the top
//   scorer of the winning team. Chat stays live, like the reference shot.
//
//   STATS BOARD ('stats', 45s) — RLCS-canon postgame table: team score blocks
//   up top, GAME STATS plate, seven stat rows with icons, per-player columns
//   (blue left, orange right), and the blue/orange proportion bar under each
//   category. Countdown at the bottom; QUEUE AGAIN / MENU for matchmade rooms,
//   REMATCH (host) / LEAVE for private rooms. At 0:00 main.js sends everyone
//   home (the server's endTimeout does the same for stragglers).
//
// All DOM, zero framework, CSS injected once (hud.js pattern). No module-scope
// document access.

import { TEAM_COLORS } from '../../../shared/constants.js';
import { bannerCard } from './banner.js';

const hex = (n) => '#' + n.toString(16).padStart(6, '0');
const BLUE = hex(TEAM_COLORS.default.blue);
const ORANGE = hex(TEAM_COLORS.default.orange);

const STYLE_ID = 'rw-endgame-style';
const FONT = `-apple-system, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif`;

// Accolade titles per stat, RL flavor. Leaders (count > 0) earn the line.
const ACCOLADES = [
  ['goals', 'STRIKER', (n) => `${n} Goal${n === 1 ? '' : 's'}`],
  ['assists', 'PLAYMAKER', (n) => `${n} Assist${n === 1 ? '' : 's'}`],
  ['saves', 'GUARDIAN', (n) => `${n} Save${n === 1 ? '' : 's'}`],
  ['shots', 'SHARPSHOOTER', (n) => `${n} Shot${n === 1 ? '' : 's'} on Goal`],
  ['demos', 'EXECUTIONER', (n) => `${n} Demolition${n === 1 ? '' : 's'}`],
  ['touches', 'TACTICIAN', (n) => `${n} Ball Touch${n === 1 ? '' : 'es'}`]
];

// Stat rows on the board, canon order (image 2). [key, LABEL, iconPath]
// Icons are minimal 24×24 strokes/fills — geometric, no emoji.
const BOARD_ROWS = [
  ['goals', 'GOALS', 'M12 2l2.4 4.9 5.4.8-3.9 3.8.9 5.4-4.8-2.5-4.8 2.5.9-5.4L4.2 7.7l5.4-.8z'],
  ['assists', 'ASSISTS', 'M4 14c2-4 5-6 8-6s6 2 8 6M6 14v5M10 12v7M14 12v7M18 14v5'],
  ['saves', 'SAVES', 'M12 5a7 7 0 100 14 7 7 0 000-14zM6 4c1.8-1.2 10.2-1.2 12 0'],
  ['score', 'SCORE', 'M12 3l2 4.2 4.6.6-3.3 3.2.8 4.6L12 13.4l-4.1 2.2.8-4.6L5.4 7.8 10 7.2zM7 19h10'],
  ['shots', 'SHOTS', 'M12 4a8 8 0 100 16 8 8 0 000-16zm0 3a5 5 0 110 10 5 5 0 010-10z'],
  ['demos', 'DEMOS', 'M10 8a6 6 0 106 6 6 6 0 00-6-6zm5-1l3-3m-1-1l2 2'],
  ['touches', 'BALL TOUCHES', 'M9 11V5a1.5 1.5 0 013 0v6m0-2a1.5 1.5 0 013 0v3a6 6 0 01-6 6 6 6 0 01-6-6v-2a1.5 1.5 0 013 0']
];

const CSS = `
#rw-endgame { position: absolute; inset: 0; z-index: 12; pointer-events: none;
  font-family: ${FONT}; color: #eaf6ff; }
#rw-endgame .rw-hiddenx { display: none !important; }

/* ---- podium ---- */
.rw-podium-title {
  position: absolute; left: 0; right: 0; top: 9%;
  display: flex; flex-direction: column; align-items: center; gap: 2px;
  animation: rw-eg-pop 800ms cubic-bezier(.16,1.4,.3,1) both;
}
.rw-podium-winner {
  font-size: 26px; font-weight: 900; font-style: italic; letter-spacing: 12px;
  color: rgba(234,246,255,.85); text-shadow: 0 2px 0 rgba(0,0,0,.4);
}
.rw-podium-team {
  font-size: 92px; line-height: 1.02; font-weight: 900; font-style: italic; letter-spacing: 10px;
  color: #fff; -webkit-text-stroke: 2px rgba(6,20,32,.5);
  text-shadow: 0 0 46px var(--rw-eg-c, ${BLUE}), 0 6px 0 rgba(0,0,0,.45);
}
.rw-podium-score {
  margin-top: 4px; font-size: 22px; font-weight: 900; font-style: italic; letter-spacing: 6px;
  color: rgba(234,246,255,.9);
}
@keyframes rw-eg-pop {
  0% { transform: scale(1.6); opacity: 0; } 22% { opacity: 1; }
  100% { transform: scale(1); opacity: 1; }
}
.rw-podium-cards { position: absolute; inset: 0; }
.rw-podium-card {
  position: absolute; left: 0; top: 0; will-change: transform;
  display: flex; flex-direction: column; align-items: center; gap: 5px;
}
.rw-podium-mvp {
  font-size: 13px; font-weight: 900; font-style: italic; letter-spacing: 5px;
  color: #ffd75e; text-shadow: 0 0 14px rgba(255,215,94,.8);
  padding: 2px 12px; border: 1.5px solid rgba(255,215,94,.65);
  background: rgba(20,14,2,.55);
  clip-path: polygon(0 0, calc(100% - 7px) 0, 100% 7px, 100% 100%, 7px 100%, 0 calc(100% - 7px));
}
.rw-podium-acc { display: flex; flex-direction: column; align-items: center; gap: 1px; }
.rw-podium-acc-title {
  font-size: 13px; font-weight: 900; font-style: italic; letter-spacing: 3px;
  color: var(--rw-eg-c, #ffd75e); text-shadow: 0 0 10px rgba(0,0,0,.6);
}
.rw-podium-acc-sub { font-size: 10.5px; letter-spacing: 1px; color: rgba(234,246,255,.8); }

/* ---- stats board ---- */
.rw-egboard {
  position: absolute; inset: 0; pointer-events: auto;
  background:
    linear-gradient(180deg, rgba(6,24,40,.88) 0%, rgba(6,30,50,.82) 40%, rgba(4,18,32,.9) 100%);
  backdrop-filter: blur(6px); -webkit-backdrop-filter: blur(6px);
  display: flex; flex-direction: column; align-items: center;
  animation: rw-eg-fade 380ms ease both;
}
@keyframes rw-eg-fade { from { opacity: 0; } }

.rw-eg-head { margin-top: 3.5vh; display: flex; align-items: stretch; filter: drop-shadow(0 6px 16px rgba(0,0,0,.5)); }
.rw-eg-headblock {
  min-width: 84px; padding: 6px 20px 8px; text-align: center;
  font-size: 44px; font-weight: 900; font-style: italic; font-variant-numeric: tabular-nums;
  color: #fff; transform: skewX(-10deg);
}
.rw-eg-headblock > span { display: inline-block; transform: skewX(10deg); }
.rw-eg-headblock.blue { background: linear-gradient(180deg, var(--rw-blue, ${BLUE}), color-mix(in srgb, var(--rw-blue, ${BLUE}) 65%, #04101b)); }
.rw-eg-headblock.orange { background: linear-gradient(180deg, var(--rw-orange, ${ORANGE}), color-mix(in srgb, var(--rw-orange, ${ORANGE}) 65%, #1b0a02)); }
.rw-eg-headmid {
  padding: 10px 26px 8px; text-align: center; transform: skewX(-10deg);
  background: linear-gradient(180deg, #0b2337, #06141f);
  border-top: 2px solid rgba(127,231,255,.35);
}
.rw-eg-headmid > div { transform: skewX(10deg); }
.rw-eg-headmid .rw-eg-mode { font-size: 15px; font-weight: 900; font-style: italic; letter-spacing: 3px; color: #eaf6ff; }
.rw-eg-headmid .rw-eg-sub { font-size: 10px; letter-spacing: 2.5px; color: #7fa4b8; margin-top: 1px; }
.rw-eg-gamestats {
  margin-top: -2px; padding: 5px 34px 7px;
  background: #06131d; transform: skewX(-10deg);
  font-size: 19px; font-weight: 900; font-style: italic; letter-spacing: 4px; color: #fff;
  filter: drop-shadow(0 4px 10px rgba(0,0,0,.4));
}
.rw-eg-gamestats > span { display: inline-block; transform: skewX(10deg); }

.rw-eg-names { display: grid; align-items: end; margin-top: 2.5vh; width: min(1500px, 94vw); }
.rw-eg-name {
  text-align: center; font-size: 16px; font-weight: 800; font-style: italic; letter-spacing: 1.5px;
  color: #eaf6ff; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; padding: 0 8px 6px;
}
.rw-eg-name.blue { border-bottom: 3px solid var(--rw-blue, ${BLUE}); }
.rw-eg-name.orange { border-bottom: 3px solid var(--rw-orange, ${ORANGE}); }

.rw-eg-rows { width: min(1500px, 94vw); margin-top: 1vh; flex: 0 1 auto; overflow-y: auto; }
.rw-eg-row { display: grid; align-items: center; padding: 1.05vh 0 .35vh; }
.rw-eg-val {
  text-align: center; font-size: clamp(17px, 2.6vh, 26px); font-weight: 800; font-style: italic;
  font-variant-numeric: tabular-nums; color: #dfeefb;
}
.rw-eg-cat { display: flex; align-items: center; justify-content: center; gap: 10px; }
.rw-eg-cat svg { width: 22px; height: 22px; stroke: #9db7c9; fill: none; stroke-width: 1.6; flex: none; }
.rw-eg-cat .filled { fill: #9db7c9; stroke: none; }
.rw-eg-catlabel {
  font-size: clamp(12px, 1.9vh, 17px); font-weight: 900; font-style: italic; letter-spacing: 2.5px;
  color: #b9cfdf;
}
.rw-eg-barwrap { grid-column: 1 / -1; display: flex; justify-content: center; margin-top: .55vh; }
.rw-eg-bar { position: relative; width: min(330px, 24vw); height: 4px; background: rgba(255,255,255,.10); }
.rw-eg-bar > i { position: absolute; top: 0; bottom: 0; }
.rw-eg-bar .b { left: 0; background: var(--rw-blue, ${BLUE}); }
.rw-eg-bar .o { right: 0; background: var(--rw-orange, ${ORANGE}); }
.rw-eg-bar .tick { left: 50%; width: 2px; margin-left: -1px; background: rgba(234,246,255,.75); }
.rw-eg-row + .rw-eg-row { border-top: 1px solid rgba(127,231,255,.10); }

.rw-eg-foot { margin: auto 0 3.2vh; display: flex; flex-direction: column; align-items: center; gap: 12px; }
.rw-eg-count {
  font-size: 13px; font-weight: 800; letter-spacing: 3px; color: #9fc3d8;
  font-variant-numeric: tabular-nums;
}
.rw-eg-btns { display: flex; gap: 14px; }
.rw-eg-btn {
  pointer-events: auto; cursor: pointer; appearance: none; border: none;
  padding: 12px 34px; font-family: inherit;
  font-size: 15px; font-weight: 900; font-style: italic; letter-spacing: 3px; color: #06131d;
  background: linear-gradient(135deg, #7fe7ff, #00d4ff);
  clip-path: polygon(10px 0, 100% 0, 100% calc(100% - 10px), calc(100% - 10px) 100%, 0 100%, 0 10px);
  transition: transform .12s cubic-bezier(.34,1.56,.64,1), filter .12s;
}
.rw-eg-btn:hover { transform: scale(1.05); filter: brightness(1.1); }
.rw-eg-btn:active { transform: scale(.96); }
.rw-eg-btn.ghost {
  color: #cfeefb; background: linear-gradient(165deg, rgba(28,53,71,.9), rgba(13,33,48,.92));
  box-shadow: inset 0 0 0 1.5px rgba(127,231,255,.4);
}
.rw-eg-btn.gold { background: linear-gradient(135deg, #ffd75e, #ff9f52); color: #3d1b02; }
`;

function injectStyle(doc) {
  if (doc.getElementById(STYLE_ID)) return;
  const s = doc.createElement('style');
  s.id = STYLE_ID;
  s.textContent = CSS;
  doc.head.appendChild(s);
}

function teamName(t) {
  return t === 1 || t === 'orange' ? 'orange' : t === 0 || t === 'blue' ? 'blue' : null;
}

// Accolade assignment: each category's leader (count > 0) earns the title;
// every player carries at most two lines (image-1 canon).
export function deriveAccolades(stats) {
  const byId = new Map(stats.map((r) => [r.id, []]));
  for (const [key, title, subFn] of ACCOLADES) {
    let best = null;
    for (const r of stats) {
      if ((r[key] | 0) > 0 && (!best || r[key] > best[key])) best = r;
    }
    if (best) {
      const list = byId.get(best.id);
      if (list && list.length < 2) list.push({ title, sub: subFn(best[key]) });
    }
  }
  return byId;
}

export function mvpOf(stats, winner) {
  let best = null;
  for (const r of stats) {
    if (winner && r.team !== winner) continue;
    if (!best || r.score > best.score) best = r;
  }
  return best ? best.id : null;
}

export function createEndgame({ root } = {}) {
  if (!root) throw new Error('createEndgame: root element required');
  const doc = root.ownerDocument;
  injectStyle(doc);
  const el = (tag, cls, parent, text) => {
    const n = doc.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    if (parent) parent.appendChild(n);
    return n;
  };

  const wrap = el('div', '', root);
  wrap.id = 'rw-endgame';

  // ---- podium ----------------------------------------------------------------
  const podium = el('div', 'rw-hiddenx', wrap);
  const title = el('div', 'rw-podium-title', podium);
  el('div', 'rw-podium-winner', title, 'WINNER');
  const teamLine = el('div', 'rw-podium-team', title, '');
  const scoreLine = el('div', 'rw-podium-score', title, '');
  const cardLayer = el('div', 'rw-podium-cards', podium);
  const cardPool = []; // { root, bc, mvp, accWrap, id }

  function showPodium({ winner, score, stats }) {
    const t = teamName(winner);
    const c = t === 'orange' ? `var(--rw-orange, ${ORANGE})` : t === 'blue' ? `var(--rw-blue, ${BLUE})` : '#9db7c9';
    teamLine.textContent = t ? t.toUpperCase() : 'DRAW';
    teamLine.style.setProperty('--rw-eg-c', c);
    scoreLine.textContent = Array.isArray(score) ? `${score[0]}  —  ${score[1]}` : '';
    podium.classList.remove('rw-hiddenx');
    board.classList.add('rw-hiddenx');
    api._acc = deriveAccolades(stats || []);
    api._mvp = mvpOf(stats || [], t);
  }

  // cards: [{ id, x, y, visible, name, style, tagText }] — projected by main.js
  // every frame for the WINNING boats only.
  function updatePodiumCards(cards) {
    const acc = api._acc || new Map();
    for (let i = 0; i < cards.length; i++) {
      const cdata = cards[i];
      let card = cardPool[i];
      if (!card) {
        const rootEl = el('div', 'rw-podium-card', cardLayer);
        const mvp = el('div', 'rw-podium-mvp', rootEl, 'MVP');
        const bc = bannerCard(doc, { width: 250, height: 54 });
        rootEl.appendChild(bc.el);
        const accWrap = el('div', 'rw-podium-acc', rootEl);
        card = { root: rootEl, bc, mvp, accWrap, id: null, x: 1e9, y: 1e9, on: true };
        cardPool.push(card);
      }
      if (!cdata.visible) {
        if (card.on) { card.on = false; card.root.style.display = 'none'; }
        continue;
      }
      if (!card.on) { card.on = true; card.root.style.display = ''; }
      if (card.id !== cdata.id) {
        card.id = cdata.id;
        card.bc.setName(cdata.name);
        card.bc.setTag(cdata.tagText ?? null);
        card.bc.render(cdata.style || null);
        card.mvp.style.display = cdata.id === api._mvp ? '' : 'none';
        card.accWrap.textContent = '';
        const t = teamName(cdata.team);
        const color = t === 'orange' ? `var(--rw-orange, ${ORANGE})` : `var(--rw-blue, ${BLUE})`;
        for (const a of acc.get(cdata.id) ?? []) {
          const line = el('div', '', card.accWrap);
          const at = el('div', 'rw-podium-acc-title', line, a.title);
          at.style.setProperty('--rw-eg-c', color);
          el('div', 'rw-podium-acc-sub', line, a.sub);
        }
      }
      const x = Math.round(cdata.x), y = Math.round(cdata.y);
      if (x !== card.x || y !== card.y) {
        card.x = x; card.y = y;
        card.root.style.transform = `translate3d(${x}px, ${y}px, 0) translateX(-50%)`;
      }
    }
    for (let i = cards.length; i < cardPool.length; i++) {
      const card = cardPool[i];
      if (card.on) { card.on = false; card.root.style.display = 'none'; }
    }
  }

  // ---- stats board -------------------------------------------------------------
  const board = el('div', 'rw-egboard rw-hiddenx', wrap);
  const head = el('div', 'rw-eg-head', board);
  const headBlue = el('div', 'rw-eg-headblock blue', head);
  const headBlueN = el('span', '', headBlue, '0');
  const headMid = el('div', 'rw-eg-headmid', head);
  const headMidIn = el('div', '', headMid);
  const modeLine = el('div', 'rw-eg-mode', headMidIn, 'REGATTA');
  el('div', 'rw-eg-sub', headMidIn, 'ROCKET WAKE');
  const headOrange = el('div', 'rw-eg-headblock orange', head);
  const headOrangeN = el('span', '', headOrange, '0');
  const gamestats = el('div', 'rw-eg-gamestats', board);
  el('span', '', gamestats, 'GAME STATS');
  const namesGrid = el('div', 'rw-eg-names', board);
  const rowsWrap = el('div', 'rw-eg-rows', board);
  const foot = el('div', 'rw-eg-foot', board);
  const countLine = el('div', 'rw-eg-count', foot, '');
  const btns = el('div', 'rw-eg-btns', foot);
  const btnQueue = el('button', 'rw-eg-btn', btns, 'QUEUE AGAIN');
  const btnRematch = el('button', 'rw-eg-btn gold', btns, 'REMATCH');
  const btnLeave = el('button', 'rw-eg-btn ghost', btns, 'LEAVE');
  for (const b of [btnQueue, btnRematch, btnLeave]) b.type = 'button';

  let countTimer = null;
  let onTimeout = null;
  btnQueue.addEventListener('click', () => api.onQueueAgain?.());
  btnRematch.addEventListener('click', () => api.onRematch?.());
  btnLeave.addEventListener('click', () => api.onLeave?.());

  const SVGNS = 'http://www.w3.org/2000/svg';
  function icon(pathD, filled) {
    const svg = doc.createElementNS(SVGNS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    const p = doc.createElementNS(SVGNS, 'path');
    p.setAttribute('d', pathD);
    if (filled) p.setAttribute('class', 'filled');
    svg.appendChild(p);
    return svg;
  }

  // { stats, score, seconds, mode: 'queue'|'private', isHost, playlistLabel }
  function showStats({ stats = [], score, seconds = 45, mode = 'queue', isHost = false, playlistLabel = 'REGATTA' }) {
    podium.classList.add('rw-hiddenx');
    board.classList.remove('rw-hiddenx');
    headBlueN.textContent = Array.isArray(score) ? score[0] : '0';
    headOrangeN.textContent = Array.isArray(score) ? score[1] : '0';
    modeLine.textContent = playlistLabel;

    const blue = stats.filter((r) => r.team === 'blue');
    const orange = stats.filter((r) => r.team === 'orange');
    const perSide = Math.max(blue.length, orange.length, 1);
    const cols = `repeat(${perSide}, 1fr) minmax(220px, 300px) repeat(${perSide}, 1fr)`;
    namesGrid.style.gridTemplateColumns = cols;

    namesGrid.textContent = '';
    for (let i = 0; i < perSide; i++) el('div', 'rw-eg-name blue', namesGrid, blue[i]?.name ?? '');
    el('div', '', namesGrid, '');
    for (let i = 0; i < perSide; i++) el('div', 'rw-eg-name orange', namesGrid, orange[i]?.name ?? '');

    rowsWrap.textContent = '';
    for (const [key, label, pathD] of BOARD_ROWS) {
      const row = el('div', 'rw-eg-row', rowsWrap);
      row.style.gridTemplateColumns = cols;
      let bSum = 0, oSum = 0;
      for (let i = 0; i < perSide; i++) {
        const v = blue[i] ? blue[i][key] | 0 : null;
        el('div', 'rw-eg-val', row, v === null ? '' : String(v));
        bSum += v ?? 0;
      }
      const cat = el('div', 'rw-eg-cat', row);
      cat.appendChild(icon(pathD, key === 'goals' || key === 'score'));
      el('div', 'rw-eg-catlabel', cat, label);
      for (let i = 0; i < perSide; i++) {
        const v = orange[i] ? orange[i][key] | 0 : null;
        el('div', 'rw-eg-val', row, v === null ? '' : String(v));
        oSum += v ?? 0;
      }
      // proportion bar: blue share from the left, orange from the right
      const barWrap = el('div', 'rw-eg-barwrap', row);
      const bar = el('div', 'rw-eg-bar', barWrap);
      const total = bSum + oSum;
      const bFrac = total > 0 ? bSum / total : 0.5;
      const bi = el('i', 'b', bar);
      bi.style.width = (bFrac * 100).toFixed(1) + '%';
      const oi = el('i', 'o', bar);
      oi.style.width = ((1 - bFrac) * 100).toFixed(1) + '%';
      el('i', 'tick', bar);
    }

    btnQueue.style.display = mode === 'queue' ? '' : 'none';
    btnRematch.style.display = mode === 'private' && isHost ? '' : 'none';

    let left = Math.max(1, seconds | 0);
    const dest = mode === 'queue' ? 'MENU' : 'DOCK LOBBY';
    const paint = () => {
      countLine.textContent = `RETURNING TO ${dest} IN 0:${String(left).padStart(2, '0')}`;
    };
    paint();
    if (countTimer) clearInterval(countTimer);
    countTimer = setInterval(() => {
      if (--left <= 0) {
        clearInterval(countTimer);
        countTimer = null;
        onTimeout?.();
        return;
      }
      paint();
    }, 1000);
  }

  function hideAll() {
    podium.classList.add('rw-hiddenx');
    board.classList.add('rw-hiddenx');
    if (countTimer) { clearInterval(countTimer); countTimer = null; }
    for (const card of cardPool) {
      if (card.on) { card.on = false; card.root.style.display = 'none'; }
      card.id = null; // force re-render next podium
    }
  }

  const api = {
    showPodium,
    updatePodiumCards,
    showStats,
    hideAll,
    setHost(isHost) { btnRematch.style.display = isHost ? '' : 'none'; },
    set onTimeout(fn) { onTimeout = fn; },
    get podiumActive() { return !podium.classList.contains('rw-hiddenx'); },
    get boardActive() { return !board.classList.contains('rw-hiddenx'); },
    onQueueAgain: null,
    onRematch: null,
    onLeave: null,
    _acc: null,
    _mvp: null,
    destroy() {
      if (countTimer) clearInterval(countTimer);
      wrap.remove();
    }
  };
  return api;
}
