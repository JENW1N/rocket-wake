# Rocket Wake — V6 Contract: RL garage-lobby on zen water (LOCKED with John)

John's decisions (2026-07-04): garage equip = STYLE PACK; parties = FULL FRIENDS LIST +
party codes for guests; lobby mood = GOLDEN SUNSET zen water; flow = PURE RL (no quick-
queue chip). Aesthetic: neo-brutalist-but-soft, marine aqua + orange/blue — Concept A's
chunky bordered blocks softened toward Concept B's glass where it helps readability.
Reference: RL main menu (car on field, left nav) + RL play screen (mode tiles).

## 1. Home = garage on endless golden-sunset water (client)

- New menu scene replaces the arena-flythrough backdrop when in menu: OWN 3D scene —
  endless calm water (existing water material, no arena walls/wake grid; gentle swell,
  long sun path), golden sunset sky (sky.js with low warm sun), the player's CURRENT boat
  floating hero-center-right, slow orbit drift, gulls. Cheap: reuse modules, no sim.
- Left vertical nav (Concept A style): PLAY / GARAGE / PROFILE / OPTIONS. Chunky bordered
  blocks, offset shadows, bouncy hover, aqua-cream on the sunset scene.
- Boat swap IN PLACE: picking a different boat drops the new hull from ~3 m — real splash
  (particles + a local ripple ring on the menu water) and bob-settle. Reactive, not a cut.
- Party members' boats float in BESIDE the player's (staggered formation); joining/leaving
  animates a slide-in drop/despawn. Party bar bottom (names, leader crown, ready states,
  + invite).

## 2. Garage (style pack)

Equip surface per boat, persisted per account (server) or localStorage (guest):
- Hull paint (primary + trim color pickers from a curated palette incl. team-neutral),
  finish (gloss/matte/metallic-flake — material params).
- Boost-trail color (tints boost flame + rooster spray).
- Pennant flag design (6 procedural designs: stripes, shark, wave, skull, lightning, JD).
- Engine sound pick (3 procedural voicings from audio.js: sport/deep/classic).
Garage UI: boat carousel (same splash-swap), style panels right, live preview on the hero
boat. Loadout rides the wire: hello/config gains a compact `style` object; server echoes
into lobby/welcome so other clients render your paint/trail/pennant in matches.

## 3. Friends + parties (server + client)

- accounts.js grows: friends (mutual, by exact name request/accept), pending requests,
  presence (online/in-menu/in-match via session registry), persisted in accounts.json.
- Party: leader invites friend (push) OR anyone joins by 4-char party code (guests OK).
  Party state lives server-side (partyId, members, leader). Members' menu scenes show
  the party fleet (section 1). Queue: leader queues the PARTY as a unit (party size must
  fit playlist team size; ranked requires all signed-in). Match found → whole party same
  team. Leaving/disconnect handled (leader passes, queue cancels).
- Protocol additions: friendRequest/friendAccept/friendRemove/friendsList push,
  partyCreate→{code}, partyJoin{code}, partyLeave, partyInvite{name}, partyState push,
  queue carries partyId implicitly (server knows).
- UI: FRIENDS panel (top-right chip → drawer): list w/ presence dots, add-by-name field,
  pending requests, invite-to-party buttons. Party bar per section 1.

## 4. PLAY = mode wall (pure RL flow, Concept C)

Full-screen overlay over the sunset scene: three large key-art tiles (1v1/2v2/3v3, art in
client/assets/covers/{duel,doubles,standard}.jpg + badges) with casual/ranked toggle and
per-playlist rank chip when signed in; second row: FREE PLAY + PRIVATE MATCH tiles (John's
cover art pending — dashed-slot placeholders read from covers/freeplay.jpg +
covers/private.jpg the moment the files exist). QUEUE action bottom-right shows party
size. No home-screen quick-queue (pure flow). BACK returns to garage.

## 5. Order of build (hand-built, no subagent fleets — spend limit)

1. Server: friends/presence/party in accounts.js+rooms.js+protocol; party-aware queue.
2. Client: menu scene rebuild (sunset water + hero boat + splash swap + party fleet).
3. Garage style pack (client UI + wire + render hooks: paint/trail/pennant/engine).
4. Mode wall (Concept C) + friends drawer + party bar.
5. Gates: vitest suite + party/friends unit tests + matchmaking smoke incl. party queue;
   screenshot pass; deploy.
Keep every existing gate green (101 tests, determinism, bots score). Commit per phase.

## 6. Paint rework (John, RL-canon) — SHIPPED

Per-team loadouts: style = { blue: {pri, acc, fin}, orange: {pri, acc, fin}, r, pen, eng }.
PRIMARY grids are TEAM-LOCKED catalogs (STYLE.teamPaints.blue / .orange — a blue-team boat
cannot wear orange, RL rule); ACCENT is a free palette (trim + pennant). Factory paint
(pri 0) keeps the original livery texture; any other primary swaps the hull to a grayscale
diffuse (client/assets/models/<type>/diffuse-gray.jpg) so paint reads TRUE solid color with
texture detail preserved. Garage previews per team (VIEW ORANGE), camera dollies to 4.4 m.

## 7. Roadmap (John, locked for later — do NOT build yet)

- ITEM SHOP (deferred by John explicitly).
- Profiles with stats pages.
- AUTH MIGRATION: logins become Google-account registration ONLY (replaces the current
  name/password accounts.js flow when built; keep guest flow).
