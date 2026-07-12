// Rocket Wake — main-menu landing (DESIGN-V5 §3 client).
//
// The .io front door: big logo over the LIVE orbiting arena (the overlay tint is
// feather-light so the 3D canvas stays the backdrop), one persisted name field,
// giant play panel (FREE PLAY · 1v1 · 2v2 · 3v3 with a Casual/Ranked toggle),
// PRIVATE MATCH create/join-by-code, sign-in modal, queue overlay and a
// match-found flash.
//
// Hand-rolled DOM like lobby.js: no framework, no top-level DOM access
// (import-safe in plain Node — everything happens inside createMenu()).
//
// WIRING CHOICE (documented per the V5 contract): menu.js is PURE callbacks +
// state pushes — it never touches the NetClient. The conductor owns the single
// net⇄UI wiring point, exactly like lobby.js established, which keeps this file
// trivially testable and keeps reconnect/queue edge cases in one place.
//
//   createMenu({ root, onQueue, onFreeplay, onPrivateCreate, onPrivateJoin,
//                onAuth, onCancelQueue })
//     → { el, update(state), show(), hide(), openAuth(), closeAuth(), destroy() }
//
// Callbacks (all optional):
//   onQueue(playlistId, ranked)  playlistId: 'casual-1'…'ranked-3' (DESIGN-V5 ids)
//   onFreeplay()                 instant solo room (existing lobby config inside)
//   onPrivateCreate()            → server replies roomCode; room opens the lobby UI
//   onPrivateJoin(code)          4-letter code, upper-cased before emit
//   onAuth({ name, pass, register })   sign-in modal submit
//   onCancelQueue()              queue overlay CANCEL
//
// update(state) — partial merge; only supplied keys change:
//   session:    { connected: bool, authed: bool, name?: string }
//   profile:    { name, mmr?: { [playlistId]: number }, wins?, losses? } | null
//   queueState: { status: 'idle'|'queued'|'found', playlist?, ranked?, pos?,
//                 countdown?, roomCode? } | null      (null → idle)
//   authError:  string        shown in the sign-in modal ('' clears)
//   authPending: bool         disables the modal submit while in flight
//
// A successful sign-in is signalled by session.authed flipping true — the modal
// closes itself. The queue elapsed timer is local (client file: Date.now is fine).

import { settings, applyTheme } from './settings.js';
import { BOATS, STYLE } from '../../../shared/constants.js';
import { getBoatThumbnail, getPennantThumbnail } from '../rendering/boats.js';
import { SHOP, RARITY_COLORS, itemIdFor, lockedIndex } from '../../../shared/shop.js';
import { bannerCard, drawBanner } from './banner.js';
import { levelFromXp } from '../../../shared/levels.js';
import { displayRank, RANK_COLORS } from '../../../shared/ranks.js';

const NAME_MAX = 24;
const CODE_LEN = 4;
const TEAM_SIZES = [1, 2, 3];
const TICK_MS = 500; // queue elapsed-label refresh

function playlistId(size, ranked) {
  return `${ranked ? 'ranked' : 'casual'}-${size}`;
}

// 'ranked-2' → '2v2 · Ranked'; unknown ids fall through readably.
function playlistLabel(id) {
  const m = /^(casual|ranked)-([123])$/.exec(String(id || ''));
  if (!m) return id === 'freeplay' ? 'Free play' : String(id || 'match');
  return `${m[2]}v${m[2]} · ${m[1] === 'ranked' ? 'Ranked' : 'Casual'}`;
}

function fmtElapsed(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

export function createMenu({
  root,
  onQueue,
  onFreeplay,
  onPrivateCreate,
  onPrivateJoin,
  onAuth,
  onGoogle,   // V8: (idToken) — GIS credential for server-side verification
  onClaimName, // V9: (name) — first Google sign-in claims a captain name
  onSignOut,  // V9: sign out back to guest
  onBuy,      // V8: (itemId) — shop purchase
  onLeaderboard, // V9.2: fetch the combined-Elo top 100
  onRename, // V9.7: account rename (server enforces weekly + uniqueness)
  onCancelQueue,
  onGarage,          // V6 §2: ({ boat?, style? }) — boat swap / loadout change
  onGarageView,      // V6 §1: (open: bool) — garage screen toggled (camera dolly)
  onGarageTeam,      // (team) — garage preview flipped blue/orange
  onGarageTab,       // (tabId) — garage tab switched (explosion preview stage)
  onOptions,         // opens the settings overlay
  garageState = null // { boat, style } initial selection
} = {}) {
  if (!root) throw new Error('createMenu: root element required');
  const doc = root.ownerDocument;

  const el = (tag, cls, text) => {
    const node = doc.createElement(tag);
    if (cls) node.className = cls;
    if (text != null) node.textContent = text;
    return node;
  };

  // ---- state ----------------------------------------------------------------
  const state = {
    renameMsg: null, // V9.7: rename feedback line
    session: { connected: false, authed: false, name: '' },
    profile: null,
    googleClientId: null,   // V8: set by the server session — null hides the button
    shopError: '',
    queueState: null, // null = idle
    authError: '',
    authPending: false
  };
  let ranked = false; // Casual/Ranked toggle (session-local)
  let queuedSince = 0; // Date.now() at the idle→queued transition
  let elapsedTimer = null;

  // ---- skeleton ---------------------------------------------------------------
  const overlay = el('div', 'rw-menu');
  const inner = el('div', 'rw-menu-inner');
  overlay.appendChild(inner);

  // V6 (John): RL home — small wordmark top-left, LEFT button rail, the sunset
  // lobby scene fully in view. The old centered card is gone; sub-screens
  // (garage / profile) dock left so the boat stays visible.
  const head = el('header', 'rw-menu-head rw-menu-head-corner');
  const h1 = el('h1', 'rw-wordmark rw-menu-logo-sm');
  h1.append(el('span', 'rw-wordmark-a', 'Rocket'), el('span', 'rw-wordmark-b', ' Wake'));
  head.appendChild(h1);
  // John's logo replaces the text wordmark the moment /logo.png exists
  // (drop-in: client/assets/logo.png; text stays as the fallback).
  const logoImg = el('img', 'rw-logo-img rw-hidden');
  logoImg.src = '/logo.png';
  logoImg.alt = 'Rocket Wake';
  logoImg.draggable = false;
  logoImg.addEventListener('load', () => { h1.classList.add('rw-hidden'); logoImg.classList.remove('rw-hidden'); });
  head.appendChild(logoImg);
  inner.appendChild(head);

  const rail = el('nav', 'rw-rail');
  inner.appendChild(rail);

  // card survives as a hidden holder so existing update() references stay valid;
  // its children are re-homed into the rail screens below.
  const card = el('div', 'rw-hidden');
  inner.appendChild(card);

  const railPlay = el('button', 'rw-rail-btn rw-rail-play');
  railPlay.type = 'button';
  railPlay.append(el('span', 'rw-rail-big', 'PLAY'), el('span', 'rw-rail-sub', 'hit the water'));
  const railGarage = el('button', 'rw-rail-btn', 'GARAGE');
  railGarage.type = 'button';
  const railShop = el('button', 'rw-rail-btn', 'SHOP');
  railShop.type = 'button';
  const railProfile = el('button', 'rw-rail-btn', 'PROFILE');
  railProfile.type = 'button';
  const railBoards = el('button', 'rw-rail-btn', 'LEADERBOARDS');
  railBoards.type = 'button';
  const railOptions = el('button', 'rw-rail-btn', 'OPTIONS');
  railOptions.type = 'button';
  rail.append(railPlay, railGarage, railShop, railProfile, railBoards, railOptions);

  const garageScreen = el('div', 'rw-screen rw-hidden');
  const shopScreen = el('div', 'rw-screen rw-shop rw-hidden');
  const profileScreen = el('div', 'rw-screen rw-hidden');
  const boardsScreen = el('div', 'rw-screen rw-boards rw-hidden');
  inner.append(garageScreen, shopScreen, profileScreen, boardsScreen);
  // V9: bottom dock — the social strip's backdrop (banner+level left, party
  // middle, friends bottom-right all sit on it).
  const dock = el('div', 'rw-dock');
  overlay.appendChild(dock);
  const identity = el('div', 'rw-identity');
  const idBanner = bannerCard(doc, { width: 264, height: 58 });
  identity.appendChild(idBanner.el);
  // V9: level plate — LV badge + xp progress, right under the banner.
  const levelPlate = el('div', 'rw-level');
  const levelBadge = el('span', 'rw-level-badge', 'LV 1');
  const levelBarWrap = el('div', 'rw-level-bar');
  const levelBarFill = el('i', 'rw-level-fill');
  levelBarWrap.appendChild(levelBarFill);
  const levelXpText = el('span', 'rw-level-xp', '');
  levelPlate.append(levelBadge, levelBarWrap, levelXpText);
  identity.appendChild(levelPlate);
  function renderLevel() {
    const xp = state.profile?.stats?.xp ?? 0;
    const authed = state.session.authed;
    levelPlate.classList.toggle('rw-hidden', !authed);
    if (!authed) return;
    const { level, into, need } = levelFromXp(xp);
    levelBadge.textContent = 'LV ' + level;
    levelBarFill.style.width = Math.round((into / need) * 100) + '%';
    levelXpText.textContent = `${into.toLocaleString()} / ${need.toLocaleString()} XP`;
  }
  inner.appendChild(identity);

  function closeScreens() {
    garageScreen.classList.add('rw-hidden');
    shopScreen.classList.add('rw-hidden');
    profileScreen.classList.add('rw-hidden');
    boardsScreen.classList.add('rw-hidden');
    rail.classList.remove('rw-hidden');
    onGarageView?.(false);
  }
  const screenBack = (parent, label) => {
    const b = el('button', 'rw-social-btn rw-screen-back', '‹ ' + label);
    b.type = 'button';
    b.addEventListener('click', closeScreens);
    parent.appendChild(b);
    return b;
  };
  railGarage.addEventListener('click', () => {
    closeScreens();
    rail.classList.add('rw-hidden');
    garageScreen.classList.remove('rw-hidden');
    onGarageView?.(true);
  });
  railShop.addEventListener('click', () => {
    closeScreens();
    rail.classList.add('rw-hidden');
    shopScreen.classList.remove('rw-hidden');
    renderShop();
  });
  railProfile.addEventListener('click', () => {
    closeScreens();
    rail.classList.add('rw-hidden');
    profileScreen.classList.remove('rw-hidden');
  });
  railBoards.addEventListener('click', () => {
    closeScreens();
    rail.classList.add('rw-hidden');
    boardsScreen.classList.remove('rw-hidden');
    onLeaderboard?.(); // fetch fresh rows
  });
  railOptions.addEventListener('click', () => onOptions?.());
  screenBack(garageScreen, 'BACK');
  screenBack(shopScreen, 'BACK');
  screenBack(profileScreen, 'BACK');
  screenBack(boardsScreen, 'BACK');
  garageScreen.appendChild(el('div', 'rw-social-title', 'GARAGE'));
  shopScreen.appendChild(el('div', 'rw-social-title', 'SHOP'));
  profileScreen.appendChild(el('div', 'rw-social-title', 'PROFILE'));
  boardsScreen.appendChild(el('div', 'rw-social-title', 'LEADERBOARDS'));

  // ---- captain identity (V9.7, John) ---------------------------------------
  // Guests: a sticky, UNCHANGEABLE GuestXXXX (persists per browser). Accounts:
  // rename allowed once a week — server enforces cooldown + name uniqueness.
  const nameWrap = el('div', 'rw-menu-namewrap');
  nameWrap.appendChild(el('label', 'rw-menu-namelabel', 'Captain'));
  if (!settings.get('name') || !/^Guest\d{4}$/.test(settings.get('name'))) {
    // one-time sticky guest identity; old free-typed names are retired
    if (!settings.get('name') || !state.session.authed) {
      settings.set('name', 'Guest' + String(Math.floor(1000 + Math.random() * 9000)));
    }
  }
  const nameStatic = el('div', 'rw-menu-namestatic', settings.get('name'));
  const nameInput = el('input', 'rw-input rw-menu-name rw-hidden');
  nameInput.type = 'text';
  nameInput.maxLength = NAME_MAX;
  nameInput.placeholder = 'new captain name';
  nameInput.autocomplete = 'off';
  nameInput.spellcheck = false;
  const renameBtn = el('button', 'rw-social-btn rw-rename-btn rw-hidden', 'CHANGE NAME');
  renameBtn.type = 'button';
  const renameNote = el('p', 'rw-hint rw-rename-note rw-hidden', '');
  let renameOpen = false;
  renameBtn.addEventListener('click', () => {
    if (!renameOpen) {
      renameOpen = true;
      nameInput.value = '';
      nameInput.classList.remove('rw-hidden');
      renameBtn.textContent = 'SAVE';
      nameInput.focus({ preventScroll: true });
      return;
    }
    const v = nameInput.value.trim();
    if (v) onRename?.(v);
  });
  function renderRename() {
    const authed = state.session.authed;
    nameStatic.textContent = authed ? (state.profile?.name ?? state.session.name ?? '') : settings.get('name');
    renameBtn.classList.toggle('rw-hidden', !authed);
    renameNote.classList.toggle('rw-hidden', !authed);
    if (authed) renameNote.textContent = state.renameMsg || 'one name change per week — choose wisely';
    if (!authed || state.renameMsg === null) {
      renameOpen = false;
      nameInput.classList.add('rw-hidden');
      renameBtn.textContent = 'CHANGE NAME';
    }
  }
  nameWrap.append(nameStatic, nameInput, renameBtn, renameNote);
  profileScreen.appendChild(nameWrap);

  // ---- play panel ----------------------------------------------------------------
  const playGrid = el('div', 'rw-menu-playgrid rw-hidden');
  card.appendChild(playGrid);

  // V6 §4 — pure RL flow: the home card carries ONE hero PLAY button; every
  // queue/freeplay/private choice lives on the full-screen MODE WALL behind it.
  const playHero = el('button', 'rw-playhero');
  playHero.type = 'button';
  playHero.append(el('span', 'rw-playhero-big', 'PLAY'),
    el('span', 'rw-playhero-sub', 'hit the water'));
  playGrid.appendChild(playHero);

  const wall = el('div', 'rw-modewall rw-hidden');
  overlay.appendChild(wall);
  const wallHead = el('div', 'rw-modewall-head');
  const backBtn = el('button', 'rw-social-btn rw-modewall-back', '‹ BACK');
  backBtn.type = 'button';
  wallHead.append(backBtn, el('span', 'rw-modewall-title', 'CHOOSE YOUR WATER'));
  wall.appendChild(wallHead);
  playHero.addEventListener('click', () => wall.classList.remove('rw-hidden'));
  railPlay.addEventListener('click', () => { closeScreens(); wall.classList.remove('rw-hidden'); });
  backBtn.addEventListener('click', () => wall.classList.add('rw-hidden'));

  const freeBtn = el('button', 'rw-playbtn rw-modetile rw-modetile-wide');
  freeBtn.type = 'button';
  {
    const art = el('div', 'rw-modetile-art');
    art.style.backgroundImage = 'url(/covers/freeplay.jpg)';
    const badge = el('img', 'rw-modetile-badge');
    badge.src = '/covers/badges/freeplay.png';
    badge.alt = 'Freeplay';
    badge.draggable = false;
    freeBtn.append(art, badge); // V9.2: no subtitle — it's FREEPLAY, that's the pitch
  }
  freeBtn.addEventListener('click', () => onFreeplay?.());

  const qRow = el('div', 'rw-menu-qrow rw-modewall-qrow');
  wall.appendChild(qRow);
  const qBtns = [];
  // John's key art + mode badges (drop-in replaceable: client/assets/covers/*).
  const COVERS = { 1: 'duel.jpg', 2: 'doubles.jpg', 3: 'standard.jpg' };
  for (const size of TEAM_SIZES) {
    const b = el('button', 'rw-playbtn rw-playbtn-q rw-modetile');
    b.type = 'button';
    b.dataset.size = String(size); // V9.7: rank badge lookup
    const art = el('div', 'rw-modetile-art');
    art.style.backgroundImage = `url(/covers/${COVERS[size]})`;
    const badge = el('img', 'rw-modetile-badge');
    badge.src = `/covers/badges/${size}v${size}.png`;
    badge.alt = `${size}v${size}`;
    badge.draggable = false;
    b.append(art, badge,
      el('span', 'rw-playbtn-sub rw-playbtn-mode', 'casual'));
    b.addEventListener('click', () => onQueue?.(playlistId(size, ranked), ranked));
    qRow.appendChild(b);
    qBtns.push(b);
  }

  // Casual/Ranked segmented toggle + guest sign-in chip
  const rankRow = el('div', 'rw-menu-rankrow');
  const seg = el('div', 'rw-seg');
  const segCasual = el('button', 'rw-seg-btn rw-seg-on', 'Casual');
  segCasual.type = 'button';
  const segRanked = el('button', 'rw-seg-btn', 'Ranked');
  segRanked.type = 'button';
  seg.append(segCasual, segRanked);
  rankRow.appendChild(seg);
  const signinChip = el('button', 'rw-chip-signin rw-hidden', 'sign in to play ranked'); // V9.2: retired — ranked click opens the Google popup
  signinChip.type = 'button';
  signinChip.addEventListener('click', () => openAuth());
  rankRow.appendChild(signinChip);
  wallHead.appendChild(rankRow);

  segCasual.addEventListener('click', () => setRanked(false));
  segRanked.addEventListener('click', () => {
    // V9.2 (John): logged out → the Google popup does the convincing; logged
    // in → just flip the toggle. No more nagging chip.
    if (!state.session.authed) { openAuth(); return; }
    setRanked(true);
  });

  function setRanked(r) {
    ranked = r;
    renderPlaylistMode();
  }

  // ---- private match ---------------------------------------------------------------
  // ---- garage (V6 §2: style pack — boat, paint, trim, trail, finish, pennant, engine)
  const g = {
    boat: garageState?.boat ?? 'jetski',
    style: garageState?.style ?? { blue: { pri: 0, acc: 0, fin: 0 }, orange: { pri: 0, acc: 0, fin: 0 }, r: 0, pen: 0, eng: 0 },
    team: 'blue'   // previewed team (RL: VIEW ORANGE CAR)
  };
  const garage = el('div', 'rw-menu-garage');
  const gHead = el('button', 'rw-garage-toggle');
  gHead.type = 'button';
  gHead.append(el('span', 'rw-garage-title', 'GARAGE'), el('span', 'rw-garage-hint', 'boat + style'));
  const gBody = el('div', 'rw-garage-body rw-hidden');
  gHead.addEventListener('click', () => gBody.classList.toggle('rw-hidden'));
  garage.append(gHead, gBody);

  const emitGarage = (patch) => onGarage?.(patch);
  const emitStyle = () => emitGarage({ style: JSON.parse(JSON.stringify(g.style)) });


  // RL paint block: team toggle, then team-locked PRIMARY grid + free ACCENT grid
  // + finish — each team keeps its own loadout (blue can never wear orange).
  const teamRow = el('div', 'rw-garage-row');
  const teamBlueBtn = el('button', 'rw-garage-pill rw-team-blue', 'BLUE TEAM');
  teamBlueBtn.type = 'button';
  const teamOrangeBtn = el('button', 'rw-garage-pill rw-team-orange', 'VIEW ORANGE');
  teamOrangeBtn.type = 'button';
  teamRow.append(teamBlueBtn, teamOrangeBtn);
  gBody.appendChild(teamRow);
  teamBlueBtn.addEventListener('click', () => { g.team = 'blue'; rebuildPaintRows(); onGarageTeam?.('blue'); });
  teamOrangeBtn.addEventListener('click', () => { g.team = 'orange'; rebuildPaintRows(); onGarageTeam?.('orange'); });

  const priRow = el('div', 'rw-garage-row');
  const accRow = el('div', 'rw-garage-row');
  const finRow = el('div', 'rw-garage-row');
  gBody.append(priRow, accRow, finRow);
  let priBtns = [], accBtns = [], finBtns = [];

  function buildSwatches(row, label, colors, get, set, lockKind = null) {
    row.textContent = '';
    row.appendChild(el('span', 'rw-garage-label', label));
    return colors.map((hex, i) => {
      const sw = el('button', 'rw-swatch');
      sw.type = 'button';
      sw.style.background = '#' + hex.toString(16).padStart(6, '0');
      sw.addEventListener('click', () => {
        if (lockKind && lockedIndex(lockKind, i, invNow())) { openShopFromLock(); return; }
        set(i); syncGarage(); emitStyle();
      });
      sw.classList.toggle('rw-on', get() === i);
      row.appendChild(sw);
      return sw;
    });
  }

  function rebuildPaintRows() {
    const part = g.style[g.team];
    priBtns = buildSwatches(priRow, 'primary', STYLE.teamPaints[g.team], () => part.pri, (i) => { part.pri = i; });
    accBtns = buildSwatches(accRow, 'accent', STYLE.accents, () => part.acc, (i) => { part.acc = i; }, 'accent');
    finRow.textContent = '';
    finRow.appendChild(el('span', 'rw-garage-label', 'finish'));
    finBtns = STYLE.finishes.map((n, i) => {
      const b = el('button', 'rw-garage-pill rw-garage-pill-sm', n);
      b.type = 'button';
      b.addEventListener('click', () => { part.fin = i; syncGarage(); emitStyle(); });
      finRow.appendChild(b);
      return b;
    });
    syncGarage();
    refreshLocks(); // V8: team-switch rebuilds the accent row — re-dim locked swatches
  }

  const swatchRow = (label, colors, key) => {
    const row = el('div', 'rw-garage-row');
    row.appendChild(el('span', 'rw-garage-label', label));
    const btns = [];
    colors.forEach((hex, i) => {
      const sw = el('button', 'rw-swatch');
      sw.type = 'button';
      sw.style.background = '#' + hex.toString(16).padStart(6, '0');
      sw.addEventListener('click', () => { g.style[key] = i; syncGarage(); emitStyle(); });
      row.appendChild(sw);
      btns.push(sw);
    });
    gBody.appendChild(row);
    return btns;
  };
  const pillRow = (label, names, key) => {
    const row = el('div', 'rw-garage-row');
    row.appendChild(el('span', 'rw-garage-label', label));
    const btns = names.map((n, i) => {
      const b = el('button', 'rw-garage-pill rw-garage-pill-sm', n);
      b.type = 'button';
      b.addEventListener('click', () => { g.style[key] = i; syncGarage(); emitStyle(); });
      row.appendChild(b);
      return b;
    });
    gBody.appendChild(row);
    return btns;
  };

  // ---- RL garage browser: tab bar + item-card grids (John) --------------------
  // Everything currently in the game is COMMON rarity (baseline for future drops).
  // V9.9 (John): the tab strip scrolls by ARROW, not by hidden swipe.
  const tabsWrap = el('div', 'rw-gtabswrap');
  const tabsLeft = el('button', 'rw-gtabarrow', '‹');
  tabsLeft.type = 'button';
  const tabsBar = el('div', 'rw-gtabs');
  const tabsRight = el('button', 'rw-gtabarrow', '›');
  tabsRight.type = 'button';
  tabsWrap.append(tabsLeft, tabsBar, tabsRight);
  const tabScroll = (dir) => tabsBar.scrollBy({ left: dir * 170, behavior: 'smooth' });
  tabsLeft.addEventListener('click', () => tabScroll(-1));
  tabsRight.addEventListener('click', () => tabScroll(1));
  function syncTabArrows() {
    const overflow = tabsBar.scrollWidth > tabsBar.clientWidth + 4;
    tabsLeft.style.visibility = overflow && tabsBar.scrollLeft > 4 ? 'visible' : 'hidden';
    tabsRight.style.visibility =
      overflow && tabsBar.scrollLeft < tabsBar.scrollWidth - tabsBar.clientWidth - 4 ? 'visible' : 'hidden';
  }
  tabsBar.addEventListener('scroll', syncTabArrows, { passive: true });
  const tabPanes = new Map();
  const tabBtns = new Map();
  function addTab(id, label) {
    const b = el('button', 'rw-gtab', label);
    b.type = 'button';
    const pane = el('div', 'rw-gpane rw-hidden');
    b.addEventListener('click', () => selectTab(id));
    tabsBar.appendChild(b);
    gBody.appendChild(pane);
    tabPanes.set(id, pane);
    tabBtns.set(id, b);
    return pane;
  }
  function selectTab(id) {
    onGarageTab?.(id);
    tabPanes.forEach((p2, k) => p2.classList.toggle('rw-hidden', k !== id));
    tabBtns.forEach((b, k) => b.classList.toggle('rw-on', k === id));
  }
  gBody.insertBefore(tabsWrap, gBody.firstChild);
  // The strip is display:none until the garage opens — sizes are 0 at build
  // time. ResizeObserver re-syncs the arrows whenever it becomes visible.
  if (typeof ResizeObserver !== 'undefined') new ResizeObserver(syncTabArrows).observe(tabsBar);

  // Engine voicings get drawn waveforms (sawtooth / square / triangle) — an
  // audio item should LOOK like its sound, not like a letter.
  function waveThumb(voice) {
    if (typeof document === 'undefined') return '';
    const cv = doc.createElement('canvas');
    cv.width = 120; cv.height = 64;
    const cx = cv.getContext('2d');
    cx.strokeStyle = '#7fe7ff';
    cx.lineWidth = 4;
    cx.lineJoin = 'round';
    cx.shadowColor = 'rgba(0,212,255,.8)';
    cx.shadowBlur = 7;
    cx.beginPath();
    const mid = 32;
    if (voice === 'deep') {
      for (let x = 0; x <= 120; x += 30) {
        cx.lineTo(x, mid + 15); cx.lineTo(x, mid - 15); cx.lineTo(x + 15, mid - 15); cx.lineTo(x + 15, mid + 15); cx.lineTo(x + 30, mid + 15);
      }
    } else if (voice === 'classic') {
      for (let x = 0; x <= 120; x += 24) {
        cx.lineTo(x + 6, mid - 13); cx.lineTo(x + 18, mid + 13); cx.lineTo(x + 24, mid);
      }
    } else {
      for (let x = 0; x <= 120; x += 16) {
        cx.moveTo(x, mid + 14); cx.lineTo(x + 12, mid - 14); cx.lineTo(x + 12, mid + 14);
      }
    }
    cx.stroke();
    return cv.toDataURL('image/png');
  }

  function itemCard(pane, { name, img, color, rarity, selected, onPick }) {
    // V9 (John): rarity must be OBVIOUS — commons sit on flat gray, rares and
    // up keep the striped glow in their rarity color.
    const card = el('button', 'rw-gcard rw-r-' + (rarity ?? 'common'));
    if (rarity && rarity !== 'common') {
      card.style.setProperty('--rw-rarity', '#' + (RARITY_COLORS[rarity] ?? RARITY_COLORS.common).toString(16).padStart(6, '0'));
    }
    card.type = 'button';
    const cell = el('div', 'rw-gcard-cell');
    if (img) {
      const im = el('img', 'rw-gcard-img');
      im.src = img;
      im.alt = name;
      im.draggable = false;
      cell.appendChild(im);
    } else if (color != null) {
      const chip = el('div', 'rw-gcard-chip');
      chip.style.background = '#' + color.toString(16).padStart(6, '0');
      cell.appendChild(chip);
    }
    const tip = el('div', 'rw-gcard-tip');
    const rar = el('span', 'rw-gcard-rarity', (rarity ?? 'common').toUpperCase());
    if (rarity && rarity !== 'common') {
      rar.style.color = '#' + (RARITY_COLORS[rarity] ?? RARITY_COLORS.common).toString(16).padStart(6, '0');
    }
    tip.append(el('span', 'rw-gcard-tipname', name), rar);
    card.append(cell, el('span', 'rw-gcard-name', name), tip);
    card.classList.toggle('rw-on', !!selected);
    card.addEventListener('click', onPick);
    pane.appendChild(card);
    return card;
  }

  // BODY tab (first, RL order) — rendered boat thumbnails on gray cells.
  const bodyPane = addTab('body', 'BODY');
  const bodyGrid = el('div', 'rw-gcards rw-gcards-body');
  bodyPane.appendChild(bodyGrid);
  const bodyCards = new Map();
  for (const [type, st] of Object.entries(BOATS)) {
    const card = itemCard(bodyGrid, {
      name: st.label,
      img: '',
      selected: type === g.boat,
      onPick: () => { g.boat = type; syncGarage(); emitGarage({ boat: type }); }
    });
    bodyCards.set(type, card);
    getBoatThumbnail(type).then((url) => {
      const im = card.querySelector('.rw-gcard-img') ?? card.querySelector('.rw-gcard-cell').appendChild(el('img', 'rw-gcard-img'));
      im.src = url;
      im.alt = st.label;
    }).catch(() => {});
  }

  // PAINT tab — the RL color-picker screens live here (team toggle + grids).
  const paintPane = addTab('paint', 'PAINT');
  paintPane.append(teamRow, priRow, accRow, finRow);

  // DECALS tab (V10 Paint Kit) — procedural patterns, recolored by your accent.
  const decalPane = addTab('decals', 'DECALS');
  const decalGrid = el('div', 'rw-gcards');
  decalPane.appendChild(decalGrid);
  function decalThumb(i) {
    const cv = doc.createElement('canvas');
    cv.width = 96; cv.height = 64;
    const cx = cv.getContext('2d');
    cx.fillStyle = '#123246';
    cx.fillRect(0, 0, 96, 64);
    cx.fillStyle = '#7fe7ff';
    const name = STYLE.decals[i];
    if (name === 'center stripe') cx.fillRect(41, 0, 14, 64);
    else if (name === 'twin stripes') { cx.fillRect(30, 0, 9, 64); cx.fillRect(57, 0, 9, 64); }
    else if (name === 'rally slash') { for (let k = -1; k < 4; k++) { cx.save(); cx.translate(k * 30, 0); cx.rotate(-0.45); cx.fillRect(20, -20, 10, 110); cx.restore(); } }
    else if (name === 'bow fade') { const gr = cx.createLinearGradient(0, 0, 96, 0); gr.addColorStop(0.4, 'rgba(127,231,255,0)'); gr.addColorStop(1, '#7fe7ff'); cx.fillStyle = gr; cx.fillRect(0, 0, 96, 64); }
    else if (name === 'dot camo') { for (let yy = 8; yy < 64; yy += 18) for (let xx = 10 + (yy % 2) * 8; xx < 96; xx += 20) { cx.beginPath(); cx.arc(xx, yy, 6, 0, Math.PI * 2); cx.fill(); } }
    else { cx.strokeStyle = 'rgba(127,231,255,.5)'; cx.lineWidth = 2; cx.strokeRect(30, 20, 36, 24); }
    return cv.toDataURL();
  }
  const decalCards = STYLE.decals.map((nm, i) => itemCard(decalGrid, {
    name: nm[0].toUpperCase() + nm.slice(1),
    img: decalThumb(i),
    selected: (g.style.blue.dec ?? 0) === i,
    onPick: () => {
      g.style.blue.dec = i;   // decals aren't team-locked — one pick, both loadouts
      g.style.orange.dec = i;
      syncGarage(); emitStyle();
    }
  }));

  // TRAIL tab — color items as cards.
  const trailPane = addTab('trail', 'TRAIL');
  const trailGrid = el('div', 'rw-gcards');
  trailPane.appendChild(trailGrid);
  const trailCards = STYLE.trails.map((hex, i) => itemCard(trailGrid, {
    name: STYLE.trailNames[i] ?? 'Trail',
    color: hex,
    rarity: SHOP.items[itemIdFor('trail', i)]?.rarity,
    selected: g.style.r === i,
    onPick: () => {
      if (lockedIndex('trail', i, invNow())) { openShopFromLock(); return; }
      g.style.r = i; syncGarage(); emitStyle();
    }
  }));

  // FLAG tab — pennant designs rendered as card images.
  const flagPane = addTab('flag', 'FLAG');
  const flagGrid = el('div', 'rw-gcards');
  flagPane.appendChild(flagGrid);
  const flagCards = STYLE.pennants.map((nm, i) => itemCard(flagGrid, {
    name: nm[0].toUpperCase() + nm.slice(1),
    img: getPennantThumbnail(i),
    rarity: SHOP.items[itemIdFor('pennant', i)]?.rarity,
    selected: g.style.pen === i,
    onPick: () => {
      if (lockedIndex('pennant', i, invNow())) { openShopFromLock(); return; }
      g.style.pen = i; syncGarage(); emitStyle();
    }
  }));

  // EXPLOSION tab — goal explosion styles, previewed live on the water stage.
  function burstThumb(i) {
    if (typeof document === 'undefined') return '';
    const cols = [['#fff3d0', '#ff8a2d', '#ffd24d'], ['#eafcff', '#35c4e8', '#bfefff'], ['#fff7d0', '#8a6cff', '#ffe14d']][i] ?? [];
    const cv = doc.createElement('canvas');
    cv.width = 120; cv.height = 76;
    const cx = cv.getContext('2d');
    const cxx = 60, cy = 40;
    cx.strokeStyle = cols[2]; cx.lineWidth = 3; cx.lineCap = 'round';
    let sd = 7 + i;
    const rnd = () => (sd = (sd * 16807) % 2147483647) / 2147483647;
    for (let k = 0; k < 12; k++) {
      const a = (k / 12) * Math.PI * 2 + rnd() * 0.3;
      const r1 = 10 + rnd() * 4, r2 = 24 + rnd() * 10;
      cx.beginPath();
      cx.moveTo(cxx + Math.cos(a) * r1, cy + Math.sin(a) * r1);
      cx.lineTo(cxx + Math.cos(a) * r2, cy + Math.sin(a) * r2);
      cx.stroke();
    }
    const grad = cx.createRadialGradient(cxx, cy, 1, cxx, cy, 15);
    grad.addColorStop(0, cols[0]); grad.addColorStop(0.55, cols[1]); grad.addColorStop(1, 'rgba(0,0,0,0)');
    cx.fillStyle = grad;
    cx.beginPath(); cx.arc(cxx, cy, 15, 0, Math.PI * 2); cx.fill();
    return cv.toDataURL('image/png');
  }
  const gxPane = addTab('explosion', 'EXPLOSION');
  const gxGrid = el('div', 'rw-gcards');
  gxPane.appendChild(gxGrid);
  const gxCards = STYLE.explosions.map((nm, i) => itemCard(gxGrid, {
    name: STYLE.explosionNames[i] ?? nm,
    img: burstThumb(i),
    selected: (g.style.gx ?? 0) === i,
    onPick: () => { g.style.gx = i; syncGarage(); emitStyle(); onGarageTab?.('explosion'); }
  }));

  // BANNER tab (V8.3, John) — the identity banner: live preview, tint swatches
  // (accent catalog, premium tints shop-locked), border picks. Guests included.
  const bannerPane = addTab('banner', 'BANNER');
  const banPreview = bannerCard(doc, { width: 330, height: 72 });
  banPreview.el.classList.add('rw-pbanner-preview');
  bannerPane.appendChild(banPreview.el);
  const banTintRow = el('div', 'rw-garage-row');
  banTintRow.appendChild(el('span', 'rw-garage-label', 'tint'));
  const banTintBtns = STYLE.accents.map((hex, i) => {
    const sw = el('button', 'rw-swatch');
    sw.type = 'button';
    sw.style.background = '#' + hex.toString(16).padStart(6, '0');
    sw.addEventListener('click', () => {
      if (lockedIndex('accent', i, invNow())) { openShopFromLock(); return; }
      g.style.banc = i; syncGarage(); emitStyle();
    });
    banTintRow.appendChild(sw);
    return sw;
  });
  bannerPane.appendChild(banTintRow);
  const borderGrid = el('div', 'rw-gcards');
  bannerPane.appendChild(borderGrid);
  function borderThumb(i) {
    const cv = doc.createElement('canvas');
    cv.width = 120; cv.height = 64;
    drawBanner(cv, { design: 0, colorHex: STYLE.accents[g.style.banc] ?? 0xdfe6ea, border: i });
    return cv.toDataURL('image/png');
  }
  const borderCards = STYLE.borders.map((nm, i) => itemCard(borderGrid, {
    name: STYLE.borderNames[i] ?? nm,
    img: borderThumb(i),
    selected: (g.style.bord ?? 0) === i,
    onPick: () => { g.style.bord = i; syncGarage(); emitStyle(); }
  }));

  // ENGINE tab — sound picks as cards.
  const enginePane = addTab('engine', 'ENGINE');
  const engineGrid = el('div', 'rw-gcards');
  enginePane.appendChild(engineGrid);
  const engineCards = STYLE.engines.map((nm, i) => itemCard(engineGrid, {
    name: nm[0].toUpperCase() + nm.slice(1),
    img: waveThumb(nm),
    selected: g.style.eng === i,
    onPick: () => { g.style.eng = i; syncGarage(); emitStyle(); }
  }));

  // ---- V9.2 LEADERBOARDS — combined-Elo top 100, podium gets full banners ----
  const boardsPodium = el('div', 'rw-lb-podium');
  const boardsList = el('div', 'rw-lb-list');
  const boardsEmpty = el('p', 'rw-hint', 'no ranked captains yet — finish placements to enter the ladder');
  boardsScreen.append(boardsPodium, boardsList, boardsEmpty);
  function setLeaderboard(rows) {
    boardsPodium.textContent = '';
    boardsList.textContent = '';
    boardsEmpty.classList.toggle('rw-hidden', rows.length > 0);
    rows.slice(0, 3).forEach((r, i) => {
      const seat = el('div', 'rw-lb-seat');
      seat.appendChild(el('div', 'rw-lb-place', '#' + (i + 1)));
      const bc = bannerCard(doc, { width: 330, height: 68 });
      bc.setName(r.name);
      const tagIdx = r.style?.tag ?? 0;
      bc.setTag(tagIdx === 1 && r.lv ? 'LEVEL ' + r.lv : tagIdx === 2 && r.est ? 'EST. ' + r.est : null);
      bc.render(r.style);
      seat.appendChild(bc.el);
      const meta = el('div', 'rw-lb-meta');
      meta.append(el('span', 'rw-lb-combined', r.combined + ' COMBINED'));
      for (const [pl, lbl] of [['ranked-1', '1v1'], ['ranked-2', '2v2'], ['ranked-3', '3v3']]) {
        const st = r.playlists?.[pl];
        const rk = displayRank(st ?? null, i + 1 <= 100 ? i + 1 : null);
        const chip = el('span', 'rw-lb-chip', `${lbl} ${rk.placement ? '—' : rk.label}`);
        chip.style.color = '#' + rk.color.toString(16).padStart(6, '0');
        meta.appendChild(chip);
      }
      seat.appendChild(meta);
      boardsPodium.appendChild(seat);
    });
    rows.slice(3).forEach((r, i) => {
      const row = el('div', 'rw-lb-row');
      row.append(
        el('span', 'rw-lb-rowplace', '#' + (i + 4)),
        el('span', 'rw-lb-rowname', r.name),
        el('span', 'rw-lb-rowmmr', String(r.combined))
      );
      boardsList.appendChild(row);
    });
  }

  // ---- V8 SHOP — the earned-doubloon store -----------------------------------
  const invNow = () => (state.profile && Array.isArray(state.profile.inventory) ? state.profile.inventory : []);
  const walletNow = () => (state.profile ? state.profile.wallet | 0 : 0);
  const rarityCss = (r) => '#' + (RARITY_COLORS[r] ?? RARITY_COLORS.common).toString(16).padStart(6, '0');

  const shopWallet = el('div', 'rw-shop-wallet');
  const shopHintLine = el('p', 'rw-hint', 'earn doubloons by playing — every match pays out; wins, goals and demos pay more');
  const shopErr = el('p', 'rw-auth-error rw-hidden');
  const shopGrid = el('div', 'rw-gcards rw-shop-grid');
  shopScreen.append(shopWallet, shopHintLine, shopErr, shopGrid);
  const shopCards = new Map();
  for (const [id, item] of Object.entries(SHOP.items)) {
    const card = el('button', 'rw-gcard rw-shop-card rw-r-' + item.rarity);
    card.type = 'button';
    const cell = el('div', 'rw-gcard-cell');
    if (item.kind === 'pennant') {
      const im = el('img', 'rw-gcard-img');
      im.src = getPennantThumbnail(item.index);
      im.alt = item.name;
      im.draggable = false;
      cell.appendChild(im);
    } else {
      const hex = item.kind === 'trail' ? STYLE.trails[item.index] : STYLE.accents[item.index];
      const chip = el('div', 'rw-gcard-chip');
      chip.style.background = '#' + (hex ?? 0xffffff).toString(16).padStart(6, '0');
      cell.appendChild(chip);
    }
    card.style.setProperty('--rw-rarity', rarityCss(item.rarity));
    const priceTag = el('span', 'rw-shop-price', String(item.price));
    card.append(cell, el('span', 'rw-gcard-name', item.name),
      el('span', 'rw-shop-rarity', item.rarity.toUpperCase()), priceTag);
    card.addEventListener('click', () => {
      if (invNow().includes(id)) return;
      if (!state.session.authed) { state.shopError = 'sign in to buy items'; renderShop(); return; }
      if (walletNow() < item.price) { state.shopError = 'not enough doubloons yet — go score some goals'; renderShop(); return; }
      state.shopError = '';
      onBuy?.(id);
    });
    shopCards.set(id, { card, priceTag, item });
    shopGrid.appendChild(card);
  }
  function renderShop() {
    shopWallet.textContent = state.session.authed
      ? `${walletNow()} DOUBLOONS`
      : 'sign in — doubloons and items live on your account';
    shopErr.textContent = state.shopError;
    shopErr.classList.toggle('rw-hidden', !state.shopError);
    const inv = invNow();
    for (const { card, priceTag, item } of shopCards.values()) {
      const owned = inv.includes(itemIdFor(item.kind, item.index));
      card.classList.toggle('rw-owned', owned);
      priceTag.textContent = owned ? 'OWNED' : `${item.price} dbl`;
    }
  }

  // Locked garage picks route to the shop (that's where they unlock).
  function openShopFromLock() {
    closeScreens();
    rail.classList.add('rw-hidden');
    shopScreen.classList.remove('rw-hidden');
    renderShop();
  }

  // V9.1 (John): the garage shows only what you OWN — locked items don't
  // exist here at all; the SHOP is where the catalog lives.
  function refreshLocks() {
    const inv = invNow();
    trailCards.forEach((c, i) => { c.style.display = lockedIndex('trail', i, inv) ? 'none' : ''; });
    flagCards.forEach((c, i) => { c.style.display = lockedIndex('pennant', i, inv) ? 'none' : ''; });
    accBtns.forEach((b, i) => { b.style.display = lockedIndex('accent', i, inv) ? 'none' : ''; });
    banTintBtns.forEach((b, i) => { b.style.display = lockedIndex('accent', i, inv) ? 'none' : ''; });
  }

  selectTab('body');

  function syncGarage() {
    bodyCards.forEach((c, type) => c.classList.toggle('rw-on', type === g.boat));
    teamBlueBtn.classList.toggle('rw-on', g.team === 'blue');
    teamOrangeBtn.classList.toggle('rw-on', g.team === 'orange');
    const part = g.style[g.team];
    priBtns.forEach((b, i) => b.classList.toggle('rw-on', i === part.pri));
    accBtns.forEach((b, i) => b.classList.toggle('rw-on', i === part.acc));
    finBtns.forEach((b, i) => b.classList.toggle('rw-on', i === part.fin));
    trailCards.forEach((c, i) => c.classList.toggle('rw-on', i === g.style.r));
    decalCards.forEach((c, i) => c.classList.toggle('rw-on', i === (g.style.blue.dec ?? 0)));
    flagCards.forEach((c, i) => c.classList.toggle('rw-on', i === g.style.pen));
    banTintBtns.forEach((b, i) => b.classList.toggle('rw-on', i === (g.style.banc ?? 0)));
    borderCards.forEach((c, i) => {
      c.classList.toggle('rw-on', i === (g.style.bord ?? 0));
      const im = c.querySelector('.rw-gcard-img');
      if (im) im.src = borderThumb(i); // border thumbs follow the picked tint
    });
    banPreview.render(g.style);
    renderIdentity();
    engineCards.forEach((c, i) => c.classList.toggle('rw-on', i === g.style.eng));
    gxCards.forEach((c, i) => c.classList.toggle('rw-on', i === (g.style.gx ?? 0)));
  }
  rebuildPaintRows();
  gBody.classList.remove('rw-hidden');
  gHead.classList.add('rw-hidden');
  garageScreen.appendChild(garage);

  const row2 = el('div', 'rw-modewall-row2');
  wall.appendChild(row2);
  row2.appendChild(freeBtn);
  // V9.4 (John): same shimmer/hover as the other tiles — it's a real button now
  const privTile = el('button', 'rw-playbtn rw-modetile rw-modetile-wide');
  privTile.type = 'button';
  {
    const art = el('div', 'rw-modetile-art');
    art.style.backgroundImage = 'url(/covers/private.jpg)';
    const badge = el('img', 'rw-modetile-badge');
    badge.src = '/covers/badges/private.png';
    badge.alt = 'Private match';
    badge.draggable = false;
    privTile.append(art, badge);
  }
  row2.appendChild(privTile);
  privTile.addEventListener('click', () => priv.classList.toggle('rw-hidden'));

  const priv = el('div', 'rw-menu-priv rw-privpop rw-hidden');
  priv.appendChild(el('h3', 'rw-section-title', 'Private match'));
  const privRow = el('div', 'rw-menu-privrow');
  const createBtn = el('button', 'rw-btn rw-btn-private', 'Create room');
  createBtn.type = 'button';
  createBtn.addEventListener('click', () => onPrivateCreate?.());
  privRow.appendChild(createBtn);

  const joinWrap = el('div', 'rw-menu-joinwrap');
  const codeInput = el('input', 'rw-input rw-codeinput');
  codeInput.type = 'text';
  codeInput.maxLength = CODE_LEN;
  codeInput.placeholder = 'CODE';
  codeInput.autocomplete = 'off';
  codeInput.spellcheck = false;
  const joinBtn = el('button', 'rw-btn rw-btn-join', 'Join');
  joinBtn.type = 'button';
  joinBtn.disabled = true;
  const submitJoin = () => {
    const code = codeInput.value.trim().toUpperCase();
    if (code.length === CODE_LEN) onPrivateJoin?.(code);
  };
  codeInput.addEventListener('input', () => {
    // letters only, forced upper — friend codes are shouted across the room
    const clean = codeInput.value.toUpperCase().replace(/[^A-Z]/g, '').slice(0, CODE_LEN);
    if (clean !== codeInput.value) codeInput.value = clean;
    joinBtn.disabled = clean.length !== CODE_LEN;
  });
  codeInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') submitJoin();
  });
  joinBtn.addEventListener('click', submitJoin);
  joinWrap.append(codeInput, joinBtn);
  privRow.appendChild(joinWrap);
  priv.appendChild(privRow);
  wall.appendChild(priv);

  // ---- session footer (guest / signed-in chip) ---------------------------------------
  const sessionRow = el('div', 'rw-menu-session');
  const sessionText = el('span', 'rw-menu-sessiontext', 'playing as guest');
  const sessionBtn = el('button', 'rw-btn rw-btn-ghost rw-btn-small', 'Sign in');
  sessionBtn.type = 'button';
  sessionBtn.addEventListener('click', () => openAuth());
  const signOutBtn = el('button', 'rw-btn rw-btn-danger rw-btn-small rw-hidden', 'Sign out');
  signOutBtn.type = 'button';
  signOutBtn.addEventListener('click', () => onSignOut?.());
  sessionRow.append(sessionText, sessionBtn, signOutBtn);
  // V8.3: the profile leads with the player banner (name rides on it).
  const profBanner = bannerCard(doc, { width: 380, height: 74 });
  profBanner.el.classList.add('rw-pbanner-profile');
  profileScreen.appendChild(profBanner.el);

  // V9.1: equip a banner tag (LEVEL xx / EST. yyyy / none) — profile menu.
  const tagRow = el('div', 'rw-garage-row rw-tagrow');
  tagRow.appendChild(el('span', 'rw-garage-label', 'banner tag'));
  const tagBtns = STYLE.tags.map((t, i) => {
    const b = el('button', 'rw-garage-pill rw-garage-pill-sm', STYLE.tagNames[i] ?? t);
    b.type = 'button';
    b.addEventListener('click', () => {
      g.style.tag = i;
      emitStyle();
      renderIdentity();
      renderProfileStats();
    });
    tagRow.appendChild(b);
    return b;
  });
  profileScreen.appendChild(tagRow);

  // V8: lifetime stats — saved on the account, shown on the PROFILE screen.
  const statsWrap = el('div', 'rw-pstats');
  profileScreen.appendChild(statsWrap);
  function renderProfileStats() {
    const pname = state.session.authed
      ? (state.profile?.name || state.session.name || settings.get('name'))
      : settings.get('name') + ' · guest';
    profBanner.setName(pname);
    profBanner.setTag(ownTagText());
    profBanner.render(g.style);
    tagRow.classList.toggle('rw-hidden', !state.session.authed);
    tagBtns.forEach((b, i) => b.classList.toggle('rw-on', (g.style.tag ?? 0) === i));
    statsWrap.textContent = '';
    const p = state.profile;
    if (!state.session.authed || !p) {
      statsWrap.appendChild(el('p', 'rw-hint', 'sign in — lifetime stats save to your account'));
      return;
    }
    // V9.2: competitive ranks per playlist (placements until 10 games).
    for (const [pl, lbl] of [['ranked-1', '1v1'], ['ranked-2', '2v2'], ['ranked-3', '3v3']]) {
      const rk = displayRank(p.playlists?.[pl] ?? null, p.legendRank ?? null);
      const row = el('div', 'rw-pstat rw-rankrow');
      const hex = '#' + rk.color.toString(16).padStart(6, '0');
      // V9.7: John's badge art (bronze/silver still pending → shield fallback)
      const artKey = rk.placement ? null : (rk.legend ? 'diamond' : rk.name.toLowerCase());
      let badge;
      if (rk.placement) {
        badge = el('img', 'rw-rankimg');
        badge.src = `/ranks/unranked-${Math.min(9, rk.games)}.png`;
      } else if (['bronze', 'silver', 'gold', 'emerald', 'ruby', 'diamond'].includes(artKey)) {
        badge = el('img', 'rw-rankimg');
        badge.src = `/ranks/${artKey}-${['I', 'II', 'III'].indexOf(rk.tier ?? 'III') + 1}.png`;
      } else {
        badge = el('span', 'rw-rankbadge');
        badge.style.background = hex;
      }
      if (badge.tagName === 'IMG') { badge.alt = ''; badge.draggable = false; }
      const val = el('span', 'rw-pstat-v', rk.label);
      val.style.color = hex;
      row.append(el('span', 'rw-pstat-k', 'RANKED ' + lbl), badge, val);
      statsWrap.appendChild(row);
    }
    const st = p.stats ?? {};
    const rows = [
      ['Matches', st.matches], ['Wins', st.wins], ['Losses', st.losses],
      ['Goals', st.goals], ['Demolitions', st.demos], ['Doubloons', p.wallet]
    ];
    for (const [k, v] of rows) {
      const row = el('div', 'rw-pstat');
      row.append(el('span', 'rw-pstat-k', k), el('span', 'rw-pstat-v', String(v | 0)));
      statsWrap.appendChild(row);
    }
  }

  profileScreen.appendChild(sessionRow);

  // ---- sign-in modal ------------------------------------------------------------------
  const authOverlay = el('div', 'rw-authmodal rw-hidden');
  const authPanel = el('div', 'rw-panel rw-auth-panel');
  authOverlay.appendChild(authPanel);
  authPanel.appendChild(el('h2', 'rw-title', 'Sign in'));
  const authHint = el('p', 'rw-hint rw-auth-hint',
    'name + password, stored on this server only — no email, ever');
  authPanel.appendChild(authHint);

  // V8: Google Sign-In (feature-flagged — the server advertises a client id).
  const gsiWrap = el('div', 'rw-gsi rw-hidden');
  const gsiDivider = el('div', 'rw-auth-div rw-hidden', 'or an existing name + password');
  authPanel.append(gsiWrap, gsiDivider);
  let gsiLoaded = false;
  function mountGoogle() {
    const cid = state.googleClientId;
    gsiWrap.classList.toggle('rw-hidden', !cid);
    gsiDivider.classList.add('rw-hidden');                    // V9: password UI retired when Google is live
    if (cid) {
      // Google-only (V9): the old name+password form disappears entirely.
      for (const n of [authName, authPass, regRow, authSubmit]) n.classList.add('rw-hidden');
      authHint.textContent = 'your stats, level and garage save to your Google account';
    } else {
      for (const n of [authName, authPass, regRow, authSubmit]) n.classList.remove('rw-hidden');
    }
    renderCta();
    if (!cid || gsiLoaded) return;
    gsiLoaded = true;
    const scr = doc.createElement('script');
    scr.src = 'https://accounts.google.com/gsi/client';
    scr.async = true;
    scr.onload = () => {
      const gApi = doc.defaultView.google;
      if (!gApi?.accounts?.id) return;
      gApi.accounts.id.initialize({
        client_id: cid,
        callback: (resp) => { if (resp?.credential) onGoogle?.(resp.credential); }
      });
      gApi.accounts.id.renderButton(gsiWrap, { theme: 'filled_black', shape: 'pill', text: 'signin_with', width: 280 });
      gApi.accounts.id.renderButton(ctaGsi, { theme: 'filled_black', shape: 'pill', text: 'signin_with', width: 260 });
    };
    doc.head.appendChild(scr);
  }

  // V9: right-middle Google CTA — the standing invitation for guests.
  const ctaPanel = el('div', 'rw-gcta rw-hidden');
  ctaPanel.append(
    el('div', 'rw-gcta-title', 'KEEP YOUR PROGRESS'),
    el('p', 'rw-gcta-copy', 'levels, lifetime stats and your garage save to your account — sign in and they follow you anywhere')
  );
  const ctaGsi = el('div', 'rw-gcta-btn');
  ctaPanel.appendChild(ctaGsi);
  overlay.appendChild(ctaPanel);
  function renderCta() {
    ctaPanel.classList.toggle('rw-hidden', !state.googleClientId || state.session.authed);
  }

  // V9: claim-your-captain-name modal (first Google sign-in).
  const claimOverlay = el('div', 'rw-authmodal rw-hidden');
  const claimPanel = el('div', 'rw-panel rw-auth-panel');
  claimOverlay.appendChild(claimPanel);
  claimPanel.appendChild(el('h2', 'rw-title', 'Claim your name'));
  claimPanel.appendChild(el('p', 'rw-hint', 'this is who friends add and opponents fear — 3–16 characters, letters, numbers and _'));
  const claimInput = el('input', 'rw-input');
  claimInput.type = 'text';
  claimInput.maxLength = 16;
  claimInput.placeholder = 'CaptainName';
  claimInput.autocomplete = 'off';
  claimInput.spellcheck = false;
  claimPanel.appendChild(claimInput);
  const claimErr = el('p', 'rw-auth-error rw-hidden');
  claimPanel.appendChild(claimErr);
  const claimBtns = el('div', 'rw-auth-btns');
  const claimSubmit = el('button', 'rw-btn rw-btn-primary', 'Claim');
  claimSubmit.type = 'button';
  claimBtns.appendChild(claimSubmit);
  claimPanel.appendChild(claimBtns);
  const CLAIM_RE = /^[A-Za-z0-9_]{3,16}$/;
  function submitClaim() {
    const v = claimInput.value.trim();
    if (!CLAIM_RE.test(v)) {
      claimErr.textContent = '3–16 characters: letters, numbers, _';
      claimErr.classList.remove('rw-hidden');
      return;
    }
    claimErr.classList.add('rw-hidden');
    onClaimName?.(v);
  }
  claimSubmit.addEventListener('click', submitClaim);
  claimInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') submitClaim(); });
  claimInput.addEventListener('input', () => {
    claimSubmit.disabled = !CLAIM_RE.test(claimInput.value.trim());
  });
  overlay.appendChild(claimOverlay);
  function openClaimName(suggest) {
    closeAuth();
    claimErr.classList.add('rw-hidden');
    claimInput.value = (suggest || '').replace(/[^A-Za-z0-9_]/g, '').slice(0, 16);
    claimSubmit.disabled = !CLAIM_RE.test(claimInput.value);
    claimOverlay.classList.remove('rw-hidden');
    claimInput.focus({ preventScroll: true });
  }
  function closeClaimName() { claimOverlay.classList.add('rw-hidden'); }
  function claimError(reason) {
    claimErr.textContent = reason;
    claimErr.classList.remove('rw-hidden');
  }

  const authName = el('input', 'rw-input');
  authName.type = 'text';
  authName.maxLength = NAME_MAX;
  authName.placeholder = 'captain name';
  authName.autocomplete = 'username';
  authName.spellcheck = false;
  const authPass = el('input', 'rw-input');
  authPass.type = 'password';
  authPass.placeholder = 'password';
  authPass.autocomplete = 'current-password';
  authPanel.append(authName, authPass);

  const regRow = el('label', 'rw-auth-regrow');
  const regToggle = el('input', 'rw-toggle');
  regToggle.type = 'checkbox';
  regRow.appendChild(regToggle);
  regRow.appendChild(el('span', 'rw-auth-reglabel', 'new here — register this name'));
  authPanel.appendChild(regRow);

  const authErrLine = el('p', 'rw-auth-error rw-hidden');
  authPanel.appendChild(authErrLine);

  const authBtns = el('div', 'rw-auth-btns');
  const authCancel = el('button', 'rw-btn rw-btn-ghost', 'Cancel');
  authCancel.type = 'button';
  authCancel.addEventListener('click', () => closeAuth());
  const authSubmit = el('button', 'rw-btn rw-btn-primary', 'Sign in');
  authSubmit.type = 'button';
  authBtns.append(authCancel, authSubmit);
  authPanel.appendChild(authBtns);

  const submitAuth = () => {
    const name = authName.value.trim();
    const pass = authPass.value;
    if (!name || !pass || state.authPending) return;
    onAuth?.({ name, pass, register: regToggle.checked });
  };
  authSubmit.addEventListener('click', submitAuth);
  authPass.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') submitAuth();
  });
  regToggle.addEventListener('change', () => {
    authSubmit.textContent = regToggle.checked ? 'Register' : 'Sign in';
  });
  authOverlay.addEventListener('click', (e) => {
    if (e.target === authOverlay) closeAuth(); // click-outside dismiss
  });

  // ---- queue overlay -----------------------------------------------------------------
  const queueOverlay = el('div', 'rw-queue rw-hidden');
  const queueCard = el('div', 'rw-panel rw-queue-card');
  queueOverlay.appendChild(queueCard);
  const queueTitle = el('div', 'rw-queue-title', 'Searching');
  const queuePlaylist = el('div', 'rw-queue-playlist', '');
  const dots = el('div', 'rw-queue-dots');
  for (let i = 0; i < 5; i++) dots.appendChild(el('i'));
  const queueElapsed = el('div', 'rw-queue-elapsed', '0:00');
  const queueCode = el('div', 'rw-queue-code rw-hidden');
  const queueCancel = el('button', 'rw-btn rw-btn-danger rw-queue-cancel', 'Cancel');
  queueCancel.type = 'button';
  queueCancel.addEventListener('click', () => onCancelQueue?.());
  queueCard.append(queueTitle, queuePlaylist, dots, queueElapsed, queueCode, queueCancel);

  // ---- match-found flash ---------------------------------------------------------------
  const foundFlash = el('div', 'rw-mfound rw-hidden');
  const foundCenter = el('div', 'rw-mfound-center');
  const foundText = el('div', 'rw-mfound-text', 'Match found');
  const foundSub = el('div', 'rw-mfound-sub', '');
  foundCenter.append(foundText, foundSub);
  foundFlash.appendChild(foundCenter);

  overlay.append(authOverlay, queueOverlay, foundFlash);

  // ---- rendering ---------------------------------------------------------------------
  // V9.7 (John): ranked mode replaces the corner tag with YOUR rank badge for
  // that playlist — or the unranked hex progression with "n/10" while placing.
  const BADGE_ART = new Set(['bronze', 'silver', 'gold', 'emerald', 'ruby', 'diamond']); // full set (V9.7.1)
  function rankChipFor(size) {
    const st = state.profile?.playlists?.['ranked-' + size] ?? null;
    const rk = displayRank(st, state.profile?.legendRank ?? null);
    const wrap = el('span', 'rw-rankchip');
    if (rk.placement) {
      const img = el('img', 'rw-rankchip-img');
      img.src = `/ranks/unranked-${Math.min(9, rk.games)}.png`;
      img.alt = '';
      img.draggable = false;
      wrap.append(img, el('span', 'rw-rankchip-txt', `${rk.games}/${rk.need}`));
      wrap.title = `placements: ${rk.games} of ${rk.need} played`;
      return wrap;
    }
    const key = (rk.legend ? 'diamond' : rk.name.toLowerCase());
    if (BADGE_ART.has(key)) {
      const img = el('img', 'rw-rankchip-img');
      img.src = `/ranks/${key}-${['I', 'II', 'III'].indexOf(rk.tier ?? 'III') + 1}.png`;
      img.alt = '';
      img.draggable = false;
      wrap.appendChild(img);
    } else {
      const shield = el('span', 'rw-rankbadge');
      shield.style.background = '#' + rk.color.toString(16).padStart(6, '0');
      wrap.appendChild(shield);
    }
    const txt = el('span', 'rw-rankchip-txt', rk.label);
    txt.style.color = '#' + rk.color.toString(16).padStart(6, '0');
    wrap.appendChild(txt);
    return wrap;
  }

  function renderPlaylistMode() {
    segCasual.classList.toggle('rw-seg-on', !ranked);
    segRanked.classList.toggle('rw-seg-on', ranked);
    for (const b of qBtns) {
      b.classList.toggle('rw-playbtn-ranked', ranked);
      const chip = b.querySelector('.rw-playbtn-mode');
      chip.textContent = '';
      if (ranked && state.session.authed) {
        chip.appendChild(rankChipFor(b.dataset.size));
      } else {
        chip.textContent = ranked ? 'ranked' : 'casual';
      }
    }
  }

  // V9.1: the equipped banner tag's display text (auto-derived, never typed).
  function ownTagText() {
    if (!state.session.authed || !state.profile) return null;
    const t = STYLE.tags[g.style.tag ?? 0];
    if (t === 'level') return 'LEVEL ' + levelFromXp(state.profile.stats?.xp ?? 0).level;
    if (t === 'est' && state.profile.est) return 'EST. ' + state.profile.est;
    return null;
  }

  function renderIdentity() {
    const name = state.session.authed
      ? (state.profile?.name || state.session.name || settings.get('name'))
      : settings.get('name');
    const tag = state.session.authed ? '' : ' · guest';
    idBanner.setName(name + tag);
    idBanner.setTag(ownTagText());
    idBanner.render(g.style); // V8.3: the identity IS the player banner now
  }

  function renderSession() {
    renderIdentity();
    const authed = state.session.authed;
    segRanked.classList.toggle('rw-seg-locked', !authed);
    renderPlaylistMode(); // V9.7: rank chips follow the live profile
    renderRename();
    // V9.2: signinChip stays retired — clicking Ranked opens the auth popup instead
    if (!authed && ranked) setRanked(false); // signed out mid-session: ranked is gone
    if (authed) {
      const p = state.profile;
      let text = `signed in as ${p?.name || state.session.name || 'captain'}`;
      if (p && (p.wins !== undefined || p.losses !== undefined)) {
        text += ` · ${p.wins | 0}W ${p.losses | 0}L`;
      }
      sessionText.textContent = text;
      sessionBtn.classList.add('rw-hidden');
      signOutBtn.classList.remove('rw-hidden');
      closeAuth();
      closeClaimName();
    } else {
      signOutBtn.classList.add('rw-hidden');
      sessionText.textContent = 'playing as guest';
      sessionBtn.classList.remove('rw-hidden');
    }
  }

  function renderAuth() {
    authErrLine.textContent = state.authError || '';
    authErrLine.classList.toggle('rw-hidden', !state.authError);
    authSubmit.disabled = !!state.authPending;
    authSubmit.classList.toggle('rw-pending', !!state.authPending);
  }

  function stopElapsed() {
    if (elapsedTimer !== null) {
      clearInterval(elapsedTimer);
      elapsedTimer = null;
    }
  }

  function tickElapsed() {
    queueElapsed.textContent = fmtElapsed(Date.now() - queuedSince);
  }

  function renderQueue() {
    const q = state.queueState;
    const status = q ? q.status : 'idle';

    // queue overlay
    const queued = status === 'queued';
    if (queued) {
      queuePlaylist.textContent = playlistLabel(q.playlist);
      queueTitle.textContent = q.pos > 1 ? `Searching · #${q.pos} in line` : 'Searching';
      if (q.roomCode) {
        queueCode.textContent = q.roomCode;
        queueCode.classList.remove('rw-hidden');
        queueTitle.textContent = 'Room ready — share the code';
      } else {
        queueCode.classList.add('rw-hidden');
      }
      if (elapsedTimer === null && !overlay.classList.contains('rw-hidden')) {
        queuedSince = Date.now();
        tickElapsed();
        elapsedTimer = setInterval(tickElapsed, TICK_MS); // never ticks while hidden
      }
    } else {
      stopElapsed();
    }
    queueOverlay.classList.toggle('rw-hidden', !queued);

    // match-found flash — V9.7 (John): BOTH queuers must see it, no matter
    // where they are in the menu: close every screen/wall so nothing buries it.
    const found = status === 'found';
    if (found) {
      closeScreens();
      wall.classList.add('rw-hidden');
      foundSub.textContent = q.countdown
        ? `${playlistLabel(q.playlist)} — launching in ${q.countdown}`
        : playlistLabel(q.playlist);
    }
    foundFlash.classList.toggle('rw-hidden', !found);
  }

  function renderAll() {
    renderPlaylistMode();
    renderSession();
    renderAuth();
    renderQueue();
  }

  // ---- public API ------------------------------------------------------------------------
  function update(next) {
    if (!next || typeof next !== 'object') return;
    if ('renameMsg' in next) { state.renameMsg = next.renameMsg; renderRename(); }
    if (next.session && typeof next.session === 'object') {
      Object.assign(state.session, next.session);
    }
    if ('profile' in next) state.profile = next.profile;
    if ('queueState' in next) state.queueState = next.queueState;
    if ('authError' in next) state.authError = String(next.authError || '');
    if ('authPending' in next) state.authPending = !!next.authPending;
    if ('googleClientId' in next) { state.googleClientId = next.googleClientId || null; mountGoogle(); }
    if ('shopError' in next) state.shopError = String(next.shopError || '');
    renderAll();
    renderProfileStats();
    renderShop();
    refreshLocks();
    renderLevel();
    renderCta();
  }

  function openAuth() {
    state.authError = '';
    mountGoogle();
    renderAuth();
    authOverlay.classList.remove('rw-hidden');
    authName.value = authName.value || settings.get('name');
    (authName.value ? authPass : authName).focus({ preventScroll: true });
  }

  function closeAuth() {
    authOverlay.classList.add('rw-hidden');
    authPass.value = '';
  }

  const unsubscribe = settings.subscribe((key) => {
    if (key === 'colorblind') applyTheme(doc);
    if (key === 'name' && doc.activeElement !== nameInput) nameInput.value = settings.get('name');
  });

  applyTheme(doc);
  renderAll();
  root.appendChild(overlay);

  return {
    el: overlay,
    update,
    show() {
      overlay.classList.remove('rw-hidden');
      renderQueue(); // restart the elapsed ticker if we re-show mid-queue
    },
    hide() {
      overlay.classList.add('rw-hidden');
      stopElapsed(); // no background interval while the menu is away
    },
    openAuth,
    closeAuth,
    openClaimName,
    closeClaimName,
    claimError,
    updateLeaderboard: setLeaderboard,
    destroy() {
      stopElapsed();
      unsubscribe();
      overlay.remove();
    }
  };
}
