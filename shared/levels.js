// shared/levels.js — V9 player levels (John: "rigorous like Rocket League").
//
// RL's canon curve: early levels ramp, then a flat 20,000 XP per level forever.
// Ours: level n → n+1 costs min(2000·n, 20000) — so 1→2 is 2k, 9→10 is 18k,
// and everything from 10→11 on is the flat 20k grind. No level rewards (yet);
// the level is the badge.
//
// XP flows at matchEnd for signed-in captains only (same rule as stats).

export const XP_LEVEL_CAP_COST = 20000;

export const XP_AWARDS = Object.freeze({
  match: 250,   // finishing a real match (either playlist; freeplay pays nothing)
  win: 150,
  goal: 50,
  demo: 20
});

// cost of going from level n to n+1 (n ≥ 1)
export function xpCostForLevel(n) {
  return Math.min(2000 * Math.max(1, n), XP_LEVEL_CAP_COST);
}

// total xp → { level, into, need } (into/need describe progress inside the level)
export function levelFromXp(xp) {
  let level = 1;
  let rest = Math.max(0, Math.floor(xp || 0));
  for (;;) {
    const need = xpCostForLevel(level);
    if (rest < need) return { level, into: rest, need };
    rest -= need;
    level += 1;
    if (level > 5000) return { level: 5000, into: 0, need: XP_LEVEL_CAP_COST }; // absurdity guard
  }
}

export function xpForMatch({ won = false, goals = 0, demos = 0 } = {}) {
  return XP_AWARDS.match + (won ? XP_AWARDS.win : 0) +
    goals * XP_AWARDS.goal + demos * XP_AWARDS.demo;
}
