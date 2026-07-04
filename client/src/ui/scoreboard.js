// Rocket Wake — Tab-held scoreboard overlay.
//
//   const sb = new Scoreboard(rootEl /* defaults to #ui, else document.body */);
//   sb.update(stats)            // stats: { players: [...], score?: [blue, orange] } or a bare
//                               // player array. Player row shape:
//                               //   { name, team ('blue'|'orange'|0|1), goals, saves,
//                               //     touches, ping, self?, bot? }
//   sb.show(stats?) / sb.hide() / sb.setVisible(bool, stats?) / sb.visible
//   sb.destroy();
//
// main.js drives it from input.scoreboardHeld: setVisible(held, latestStats).
// Rows are pooled and change-cached — holding Tab does zero DOM writes on
// steady frames. No document/window access at module scope.

import { TEAM_COLORS } from '../../../shared/constants.js';

const hex = (n) => '#' + n.toString(16).padStart(6, '0');
const BLUE = hex(TEAM_COLORS.default.blue);
const ORANGE = hex(TEAM_COLORS.default.orange);

const STYLE_ID = 'rw-scoreboard-style';
const FONT = `-apple-system, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif`;

const CSS = `
#rw-scoreboard {
  position: absolute; left: 50%; top: 50%;
  transform: translate(-50%, -50%) scale(0.97);
  min-width: 540px; max-width: min(700px, 92vw);
  padding: 16px 20px 12px; z-index: 20;
  opacity: 0; visibility: hidden; pointer-events: none; user-select: none;
  transition: opacity 120ms ease, transform 120ms ease, visibility 120ms;
  background: rgba(8, 17, 26, 0.74);
  border: 1px solid rgba(150, 210, 255, 0.18);
  border-radius: 14px;
  backdrop-filter: blur(10px) saturate(1.2);
  -webkit-backdrop-filter: blur(10px) saturate(1.2);
  box-shadow: 0 12px 44px rgba(0, 0, 0, 0.5);
  font-family: ${FONT}; color: #eaf6ff;
}
#rw-scoreboard.show { opacity: 1; visibility: visible; transform: translate(-50%, -50%) scale(1); }
#rw-scoreboard .rw-sb-title {
  text-align: center; font-size: 11px; font-weight: 700; letter-spacing: 6px;
  color: rgba(234, 246, 255, 0.5); margin-bottom: 12px;
}
#rw-scoreboard .rw-sb-team {
  margin-bottom: 12px; border-radius: 9px; overflow: hidden;
  background: rgba(255, 255, 255, 0.03);
  border: 1px solid rgba(255, 255, 255, 0.06);
}
#rw-scoreboard .rw-sb-team.blue   { box-shadow: inset 4px 0 0 var(--rw-blue, ${BLUE}); }
#rw-scoreboard .rw-sb-team.orange { box-shadow: inset 4px 0 0 var(--rw-orange, ${ORANGE}); }
#rw-scoreboard .rw-sb-teamhead {
  display: flex; justify-content: space-between; align-items: baseline;
  padding: 7px 14px 5px; background: rgba(255, 255, 255, 0.04);
  font-size: 14px; font-weight: 800; font-style: italic; letter-spacing: 3px;
}
#rw-scoreboard .rw-sb-team.blue   .rw-sb-teamhead { color: var(--rw-blue, ${BLUE}); }
#rw-scoreboard .rw-sb-team.orange .rw-sb-teamhead { color: var(--rw-orange, ${ORANGE}); }
#rw-scoreboard .rw-sb-teamscore {
  font-size: 21px; font-variant-numeric: tabular-nums;
  text-shadow: 0 0 12px currentColor;
}
#rw-scoreboard .rw-sb-cols, #rw-scoreboard .rw-sb-row {
  display: grid; grid-template-columns: minmax(150px, 1fr) 62px 62px 76px 64px;
  align-items: center; padding: 0 14px;
}
#rw-scoreboard .rw-sb-cols {
  padding-top: 6px; padding-bottom: 4px;
  font-size: 9px; font-weight: 700; letter-spacing: 2px; text-transform: uppercase;
  color: rgba(234, 246, 255, 0.42);
}
#rw-scoreboard .rw-sb-cols span:not(:first-child),
#rw-scoreboard .rw-sb-row span:not(:first-child) {
  text-align: center; font-variant-numeric: tabular-nums;
}
#rw-scoreboard .rw-sb-row {
  padding-top: 5px; padding-bottom: 5px; font-size: 13px;
}
#rw-scoreboard .rw-sb-row:nth-child(even) { background: rgba(255, 255, 255, 0.028); }
#rw-scoreboard .rw-sb-row.self { background: rgba(150, 210, 255, 0.10); }
#rw-scoreboard .rw-sb-name {
  font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  padding-right: 10px;
}
#rw-scoreboard .rw-sb-ping.good { color: #6dff9c; }
#rw-scoreboard .rw-sb-ping.ok   { color: #ffd75e; }
#rw-scoreboard .rw-sb-ping.bad  { color: #ff5d5d; }
#rw-scoreboard .rw-sb-foot {
  text-align: center; font-size: 9px; letter-spacing: 2px;
  color: rgba(234, 246, 255, 0.3); padding-top: 2px;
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

function byScore(a, b) {
  return ((b.goals || 0) - (a.goals || 0))
    || ((b.saves || 0) - (a.saves || 0))
    || ((b.touches || 0) - (a.touches || 0))
    || String(a.name || '').localeCompare(String(b.name || ''));
}

function pingClass(p) {
  if (p === null || p === undefined) return '';
  return p < 60 ? 'good' : p < 120 ? 'ok' : 'bad';
}

const COLS = ['PLAYER', 'GOALS', 'SAVES', 'TOUCHES', 'PING'];
const EMPTY = [];

export class Scoreboard {
  constructor(root) {
    const doc = root ? root.ownerDocument
      : (typeof document !== 'undefined' ? document : null);
    if (!doc) throw new Error('Scoreboard requires a DOM document');
    if (!root) root = doc.getElementById('ui') || doc.body;
    injectStyle(doc);
    this._doc = doc;
    this._visible = false;

    this.el = mk(doc, 'div', '', root);
    this.el.id = 'rw-scoreboard';
    mk(doc, 'div', 'rw-sb-title', this.el, 'SCOREBOARD');

    this._secs = {};
    this._rows = { blue: [], orange: [] };
    this._lists = { blue: [], orange: [] }; // reused sort scratch
    for (const team of ['blue', 'orange']) {
      const sec = mk(doc, 'section', 'rw-sb-team ' + team, this.el);
      const head = mk(doc, 'div', 'rw-sb-teamhead', sec);
      mk(doc, 'span', '', head, team.toUpperCase());
      const scoreEl = mk(doc, 'span', 'rw-sb-teamscore', head, '0');
      const cols = mk(doc, 'div', 'rw-sb-cols', sec);
      for (const c of COLS) mk(doc, 'span', '', cols, c);
      const rowsBox = mk(doc, 'div', 'rw-sb-rows', sec);
      this._secs[team] = { scoreEl, rowsBox, lastScore: -1 };
    }
    mk(doc, 'div', 'rw-sb-foot', this.el, 'HOLD TAB');
  }

  get visible() { return this._visible; }

  show(stats) {
    if (stats) this.update(stats);
    if (!this._visible) {
      this._visible = true;
      this.el.classList.add('show');
    }
  }

  hide() {
    if (this._visible) {
      this._visible = false;
      this.el.classList.remove('show');
    }
  }

  setVisible(v, stats) {
    if (v) this.show(stats); else this.hide();
  }

  // Accepts { players, score? } or a bare player array.
  update(stats) {
    const players = Array.isArray(stats) ? stats
      : (stats && Array.isArray(stats.players)) ? stats.players
      : EMPTY;

    const blue = this._lists.blue, orange = this._lists.orange;
    blue.length = 0;
    orange.length = 0;
    for (let i = 0; i < players.length; i++) {
      const p = players[i];
      if (!p) continue;
      if (p.team === 1 || p.team === 'orange') orange.push(p); else blue.push(p);
    }
    blue.sort(byScore);
    orange.sort(byScore);

    let sb, so;
    const sc = (!Array.isArray(stats) && stats) ? stats.score : null;
    if (Array.isArray(sc)) {
      sb = sc[0] | 0; so = sc[1] | 0;
    } else {
      sb = 0; for (let i = 0; i < blue.length; i++) sb += blue[i].goals || 0;
      so = 0; for (let i = 0; i < orange.length; i++) so += orange[i].goals || 0;
    }
    this._setTeamScore('blue', sb);
    this._setTeamScore('orange', so);
    this._renderTeam('blue', blue);
    this._renderTeam('orange', orange);
  }

  _setTeamScore(team, v) {
    const sec = this._secs[team];
    if (v !== sec.lastScore) { sec.lastScore = v; sec.scoreEl.textContent = v; }
  }

  _makeRow(team) {
    const r = mk(this._doc, 'div', 'rw-sb-row', this._secs[team].rowsBox);
    r._cells = [
      mk(this._doc, 'span', 'rw-sb-name', r, ''),
      mk(this._doc, 'span', '', r, ''),
      mk(this._doc, 'span', '', r, ''),
      mk(this._doc, 'span', '', r, ''),
      mk(this._doc, 'span', 'rw-sb-ping', r, '')
    ];
    r._last = ['', '', '', '', ''];
    r._self = false;
    r._pingCls = '';
    r._hidden = false;
    return r;
  }

  _setCell(row, i, txt) {
    if (row._last[i] !== txt) {
      row._last[i] = txt;
      row._cells[i].textContent = txt;
    }
  }

  _renderTeam(team, list) {
    const rows = this._rows[team];
    for (let i = 0; i < list.length; i++) {
      const p = list[i];
      let r = rows[i];
      if (!r) { r = this._makeRow(team); rows.push(r); }
      if (r._hidden) { r._hidden = false; r.style.display = ''; }
      this._setCell(r, 0, String(p.name ?? '—'));
      this._setCell(r, 1, String(p.goals | 0));
      this._setCell(r, 2, String(p.saves | 0));
      this._setCell(r, 3, String(p.touches | 0));
      this._setCell(r, 4, (p.ping === null || p.ping === undefined) ? '—' : String(Math.round(p.ping)));
      const self = !!p.self;
      if (self !== r._self) { r._self = self; r.classList.toggle('self', self); }
      const pc = pingClass(p.ping);
      if (pc !== r._pingCls) { r._pingCls = pc; r._cells[4].className = 'rw-sb-ping' + (pc ? ' ' + pc : ''); }
    }
    for (let i = list.length; i < rows.length; i++) {
      const r = rows[i];
      if (!r._hidden) { r._hidden = true; r.style.display = 'none'; }
    }
  }

  destroy() {
    if (this.el.parentNode) this.el.parentNode.removeChild(this.el);
  }
}
