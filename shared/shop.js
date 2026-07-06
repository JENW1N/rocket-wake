// shared/shop.js — V8 item shop catalog (single source for client UI and
// server-authoritative purchases/equips).
//
// Item ids are `${kind}:${index}` where index points into the STYLE arrays.
// Everything BELOW freeMax[kind] is the free Common baseline every captain has;
// indices at/above it are premium and must be owned (account inventory) to
// equip. Prices are DOUBLOONS — earned by playing (SHOP.earn), never bought
// with real money (that day needs Stripe + a legal entity, not code).

export const RARITY_COLORS = Object.freeze({
  common: 0x9fb2bd,
  rare: 0x4d9fff,
  epic: 0xb15bff,
  legendary: 0xffb84d
});

const item = (kind, index, name, rarity, price) => [
  `${kind}:${index}`,
  Object.freeze({ kind, index, name, rarity, price })
];

export const SHOP = Object.freeze({
  currency: 'Doubloons',
  // Earn rates per finished match (signed-in captains only; both playlists).
  earn: Object.freeze({ match: 50, win: 100, goal: 25, demo: 10 }),
  // First premium index per kind — everything below is the free baseline.
  freeMax: Object.freeze({ accent: 12, trail: 1, pennant: 1, explosion: 3, engine: 3 }), // V9.1 (John): only the default trail + flag are free
  items: Object.freeze(Object.fromEntries([
    // --- accents (trim + pennant tint) --------------------------------------
    item('accent', 12, 'Gold Chrome', 'rare', 500),
    item('accent', 13, 'Rose Gold', 'rare', 500),
    item('accent', 14, 'Neon Volt', 'rare', 500),
    item('accent', 15, 'Glacier Ice', 'rare', 500),
    item('accent', 16, 'Blood Tide', 'epic', 1000),
    item('accent', 17, 'Ultraviolet', 'epic', 1000),
    item('accent', 18, 'Toxic Reef', 'epic', 1000),
    item('accent', 19, 'Midnight Chrome', 'legendary', 2000),
    // --- boost trails (V9.1: everything past Whitewash is earned stock) --------
    item('trail', 1, 'Cyan Jet', 'common', 300),
    item('trail', 2, 'Sunset Spray', 'common', 300),
    item('trail', 3, 'Gold Rush', 'common', 300),
    item('trail', 4, 'Sea Glow', 'common', 300),
    item('trail', 5, 'Pink Wake', 'common', 300),
    item('trail', 6, 'Violet Stream', 'common', 300),
    item('trail', 7, 'Blue Streak', 'common', 300),
    item('trail', 8, 'Molten', 'rare', 600),
    item('trail', 9, 'Emerald Wake', 'rare', 600),
    item('trail', 10, 'Royal Flush', 'epic', 1200),
    item('trail', 11, 'Blacklight', 'epic', 1200),
    item('trail', 12, 'Solar Flare', 'epic', 1200),
    item('trail', 13, 'Ghost Wake', 'legendary', 2400),
    // --- pennant flags (V9.1: everything past Stripes is earned stock) -----------
    item('pennant', 1, 'Shark', 'common', 400),
    item('pennant', 2, 'Wave', 'common', 400),
    item('pennant', 3, 'Skull', 'common', 400),
    item('pennant', 4, 'Bolt', 'common', 400),
    item('pennant', 5, 'Anchor', 'common', 400),
    item('pennant', 6, 'Kraken', 'rare', 800),
    item('pennant', 7, 'Compass', 'rare', 800),
    item('pennant', 8, 'Chevrons', 'epic', 1500),
    item('pennant', 9, 'Sunburst', 'legendary', 2600)
  ]))
});

export function itemIdFor(kind, index) {
  return `${kind}:${index}`;
}

// Is STYLE index `index` of `kind` locked for this inventory? (Free baseline
// indices are never locked; unknown kinds are never locked.)
export function lockedIndex(kind, index, inventory) {
  const freeMax = SHOP.freeMax[kind];
  if (typeof freeMax !== 'number' || index < freeMax) return false;
  const id = itemIdFor(kind, index);
  if (!SHOP.items[id]) return true; // premium slot with no catalog entry: locked
  return !(Array.isArray(inventory) && inventory.includes(id));
}
