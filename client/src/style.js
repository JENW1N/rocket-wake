// Rocket Wake — client style-pack store (DESIGN-V6 §2). Guest loadouts persist in
// localStorage; signed-in loadouts ALSO live on the account (server echoes them
// back in the profile, which wins over local on sign-in). Wire format is compact
// catalog indices { p, t, f, r, pen, eng } — see shared STYLE.

import { STYLE, DEFAULT_STYLE } from '../../shared/constants.js';

const KEY = 'rw.style';

export function sanitizeStyle(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const idx = (v, n) => (Number.isInteger(v) && v >= 0 && v < n ? v : 0);
  return {
    p: idx(src.p, STYLE.paints.length),
    t: idx(src.t, STYLE.trims.length),
    f: idx(src.f, STYLE.finishes.length),
    r: idx(src.r, STYLE.trails.length),
    pen: idx(src.pen, STYLE.pennants.length),
    eng: idx(src.eng, STYLE.engines.length)
  };
}

export function loadStyle() {
  try {
    if (typeof localStorage !== 'undefined') {
      return sanitizeStyle(JSON.parse(localStorage.getItem(KEY) ?? 'null'));
    }
  } catch { /* fall through */ }
  return { ...DEFAULT_STYLE };
}

export function saveStyle(style) {
  const clean = sanitizeStyle(style);
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(KEY, JSON.stringify(clean));
  } catch { /* private mode etc. */ }
  return clean;
}
