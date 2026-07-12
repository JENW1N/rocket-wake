// Rocket Wake — client style-pack store (DESIGN-V6 §2, RL paint rework). Guest
// loadouts persist in localStorage; signed-in loadouts live on the account and
// win over local on sign-in. Wire shape: per-team {pri, acc, fin} + shared
// {r, pen, eng}, all catalog indices (shared STYLE).

import { STYLE, DEFAULT_STYLE } from '../../shared/constants.js';

const KEY = 'rw.style';

const idx = (v, n) => (Number.isInteger(v) && v >= 0 && v < n ? v : 0);

function teamPart(raw, team) {
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    pri: idx(src.pri, STYLE.teamPaints[team].length),
    acc: idx(src.acc, STYLE.accents.length),
    fin: idx(src.fin, STYLE.finishes.length),
    dec: idx(src.dec, STYLE.decals.length) // V10 Paint Kit
  };
}

export function sanitizeStyle(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  // Legacy single-loadout shape ({p,t,f,...}) migrates into both teams.
  const legacy = Number.isInteger(src.p) && !src.blue;
  const asTeam = legacy ? { pri: 0, acc: idx(src.t, STYLE.accents.length), fin: idx(src.f, STYLE.finishes.length) } : null;
  return {
    blue: legacy ? { ...asTeam } : teamPart(src.blue, 'blue'),
    orange: legacy ? { ...asTeam } : teamPart(src.orange, 'orange'),
    r: idx(src.r, STYLE.trails.length),
    pen: idx(src.pen, STYLE.pennants.length),
    eng: idx(src.eng, STYLE.engines.length),
    gx: idx(src.gx, STYLE.explosions.length),
    tag: idx(src.tag, STYLE.tags.length),
    ban: idx(src.ban, STYLE.banners.length),
    banc: src.banc === undefined ? DEFAULT_STYLE.banc : idx(src.banc, STYLE.accents.length),
    bord: idx(src.bord, STYLE.borders.length)
  };
}

export function loadStyle() {
  try {
    if (typeof localStorage !== 'undefined') {
      return sanitizeStyle(JSON.parse(localStorage.getItem(KEY) ?? 'null'));
    }
  } catch { /* fall through */ }
  return sanitizeStyle(DEFAULT_STYLE);
}

export function saveStyle(style) {
  const clean = sanitizeStyle(style);
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(KEY, JSON.stringify(clean));
  } catch { /* private mode etc. */ }
  return clean;
}
