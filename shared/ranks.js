// shared/ranks.js — V9.2 competitive ladder (John).
//
// Unranked (10 placement matches) → Copper/Silver/Gold/Emerald/Diamond/Master,
// each with tiers I–III and TWO divisions per tier (RL uses four — halving them
// makes ranks move faster, per John). Above it all: LEGEND #xxx — no divisions,
// seasonal top-100 by COMBINED Elo (1v1+2v2+3v3); a playlist displays Legend
// only when that playlist sits at Master III.
//
// MMR bands: 36 divisions cover 640 → 2260 (45 MMR per division). Elo starts
// at 1000 = Silver II exactly, K=32 — a placement run can land you Copper→Gold.

export const PLACEMENT_GAMES = 10;
export const RANK_NAMES = Object.freeze(['Copper', 'Silver', 'Gold', 'Emerald', 'Diamond', 'Master']);
export const TIER_NAMES = Object.freeze(['I', 'II', 'III']);
export const DIVISIONS_PER_TIER = 2;
export const LEGEND_CUT = 100;

export const RANK_COLORS = Object.freeze({
  Copper: 0xb87848,
  Silver: 0xc9d4dc,
  Gold: 0xffd75e,
  Emerald: 0x3ddc84,
  Diamond: 0x4d9fff,
  Master: 0xb15bff,
  Legend: 0xff4d6a,
  Unranked: 0x5b7484
});

const BASE_MMR = 640;
const DIV_STEP = 45;
const TOTAL_DIVS = RANK_NAMES.length * TIER_NAMES.length * DIVISIONS_PER_TIER; // 36

// games = wins + losses in that playlist.
export function rankFromMmr(mmr, games) {
  if ((games ?? 0) < PLACEMENT_GAMES) {
    return {
      placement: true,
      games: games ?? 0,
      need: PLACEMENT_GAMES,
      name: 'Unranked',
      label: `Unranked — ${games ?? 0}/${PLACEMENT_GAMES} placements`,
      color: RANK_COLORS.Unranked
    };
  }
  let idx = Math.floor(((mmr ?? 0) - BASE_MMR) / DIV_STEP);
  if (idx < 0) idx = 0;
  if (idx > TOTAL_DIVS - 1) idx = TOTAL_DIVS - 1;
  const perRank = TIER_NAMES.length * DIVISIONS_PER_TIER;      // 6
  const rank = RANK_NAMES[Math.floor(idx / perRank)];
  const inRank = idx % perRank;
  const tier = TIER_NAMES[Math.floor(inRank / DIVISIONS_PER_TIER)];
  const div = (inRank % DIVISIONS_PER_TIER) + 1;
  return {
    placement: false,
    name: rank,
    tier,
    div,
    label: `${rank} ${tier} · Div ${div}`,
    color: RANK_COLORS[rank],
    isMasterIII: rank === 'Master' && tier === 'III'
  };
}

// Combined ladder Elo: the three ranked playlists summed (absent = the 1000 start).
export function combinedMmr(playlists) {
  let sum = 0;
  for (const pl of ['ranked-1', 'ranked-2', 'ranked-3']) {
    sum += playlists?.[pl]?.mmr ?? 1000;
  }
  return sum;
}

// The displayed rank for one playlist, Legend-aware: legendRank is the player's
// position on the combined top-100 (null when outside it).
export function displayRank(playlistStats, legendRank) {
  const games = (playlistStats?.wins ?? 0) + (playlistStats?.losses ?? 0);
  const r = rankFromMmr(playlistStats?.mmr ?? 1000, games);
  if (!r.placement && r.isMasterIII && legendRank != null && legendRank <= LEGEND_CUT) {
    return { ...r, name: 'Legend', label: `Legend #${legendRank}`, color: RANK_COLORS.Legend, legend: true };
  }
  return r;
}
