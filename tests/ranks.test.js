// tests/ranks.test.js — V9.2 competitive ladder math (shared/ranks.js).
import { describe, it, expect } from 'vitest';
import {
  rankFromMmr, combinedMmr, displayRank,
  PLACEMENT_GAMES, RANK_COLORS, LEGEND_CUT
} from '../shared/ranks.js';

describe('V9.2 ranked ladder', () => {
  it('hides rank behind 10 placement matches', () => {
    const r = rankFromMmr(1400, 9);
    expect(r.placement).toBe(true);
    expect(r.label).toBe('Unranked — 9/10 placements');
    expect(rankFromMmr(1400, PLACEMENT_GAMES).placement).toBe(false);
  });

  it('maps the MMR bands: floor, start, ceiling', () => {
    expect(rankFromMmr(640, 10).label).toBe('Copper I · Div 1');
    expect(rankFromMmr(500, 10).label).toBe('Copper I · Div 1'); // clamped floor
    expect(rankFromMmr(1000, 10).label).toBe('Silver II · Div 1'); // fresh Elo lands here

    const top = rankFromMmr(99999, 10); // clamped ceiling
    expect(top.label).toBe('Master III · Div 2');
    expect(top.isMasterIII).toBe(true);
  });

  it('walks divisions in 45-MMR steps, 2 per tier', () => {
    expect(rankFromMmr(640 + 45, 10).label).toBe('Copper I · Div 2');
    expect(rankFromMmr(640 + 90, 10).label).toBe('Copper II · Div 1');
    expect(rankFromMmr(640 + 6 * 45, 10).name).toBe('Silver'); // 6 divs per rank
  });

  it('sums combined Elo with 1000 defaults for unplayed playlists', () => {
    expect(combinedMmr({})).toBe(3000);
    expect(combinedMmr({ 'ranked-1': { mmr: 1234 } })).toBe(1234 + 2000);
  });

  it('promotes Master III to Legend #n only inside the top 100', () => {
    const m3 = { mmr: 99999, wins: 20, losses: 5 };
    expect(displayRank(m3, 7).label).toBe('Legend #7');
    expect(displayRank(m3, 7).color).toBe(RANK_COLORS.Legend);
    expect(displayRank(m3, LEGEND_CUT + 1).label).toBe('Master III · Div 2');
    expect(displayRank(m3, null).legend).toBeUndefined();
    // Gold on the combined top-100 still shows Gold — Legend needs Master III
    expect(displayRank({ mmr: 1300, wins: 8, losses: 4 }, 3).name).toBe('Gold');
  });
});
