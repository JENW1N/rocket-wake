// Rocket Wake — friends drawer + party bar (DESIGN-V6 §3 client).
// Pure callbacks + state pushes, like menu.js/lobby.js: no NetClient access here.
//
// createSocial({ root, onFriendRequest, onFriendAccept, onFriendRemove,
//                onPartyCreate, onPartyJoin, onPartyLeave, onPartyInvite })
//   → { updateFriends({friends, pending}), updateParty(stateOrGone),
//       setSession(session), setInvite({from, code}), show(), hide(), destroy() }
//
// friends: [{ name, presence: 'menu'|'queue'|'match'|'offline' }], pending: [name].
// Party bar shows whenever a partyState with members arrives; {gone:true} clears.

const PRESENCE_DOT = { menu: '#59d6a8', queue: '#ffe14d', match: '#ff8a3d', offline: '#5b7484' };

export function createSocial({
  root,
  onFriendRequest,
  onFriendAccept,
  onFriendRemove,
  onPartyCreate,
  onPartyJoin,
  onPartyLeave,
  onPartyInvite
} = {}) {
  if (!root) throw new Error('createSocial: root element required');
  const doc = root.ownerDocument;
  const el = (tag, cls, text) => {
    const n = doc.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  };

  let session = { authed: false, name: '' };
  let friends = [];
  let pending = [];
  let party = null;        // last partyState (with members) or null
  let invite = null;       // { from, code } toast

  // ---- top-right chip + drawer -------------------------------------------------
  const chip = el('button', 'rw-social-chip rw-social-chip-text', 'FRIENDS');
  chip.type = 'button';
  chip.title = 'friends & party';
  const drawer = el('div', 'rw-social-drawer rw-hidden');
  chip.addEventListener('click', () => drawer.classList.toggle('rw-hidden'));

  const dTitle = el('div', 'rw-social-title', 'FRIENDS');
  drawer.appendChild(dTitle);
  const guestNote = el('div', 'rw-social-note', 'sign in to add friends — parties work for guests via code');
  drawer.appendChild(guestNote);

  const addRow = el('div', 'rw-social-addrow');
  const addInput = el('input', 'rw-input rw-social-addinput');
  addInput.placeholder = 'add by name';
  addInput.maxLength = 20;
  const addBtn = el('button', 'rw-social-btn', 'add');
  addBtn.type = 'button';
  addBtn.addEventListener('click', () => {
    const v = addInput.value.trim();
    if (v) { onFriendRequest?.(v); addInput.value = ''; }
  });
  addInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') addBtn.click(); });
  addRow.append(addInput, addBtn);
  drawer.appendChild(addRow);

  const pendingList = el('div', 'rw-social-list');
  const friendList = el('div', 'rw-social-list');
  drawer.append(pendingList, friendList);

  // V9.2 (John): party is not a friends-drawer footnote — it gets its own
  // button on the dock, right of the identity banner, with its own panel.
  const partyChip = el('button', 'rw-social-chip rw-social-chip-text rw-party-chipbtn', 'PARTY');
  partyChip.type = 'button';
  partyChip.title = 'party up';
  const partyPanel = el('div', 'rw-social-drawer rw-party-panel rw-hidden');
  partyChip.addEventListener('click', () => {
    partyPanel.classList.toggle('rw-hidden');
    drawer.classList.add('rw-hidden');
  });
  chip.addEventListener('click', () => partyPanel.classList.add('rw-hidden'));
  const partySec = el('div', 'rw-social-party');
  partyPanel.appendChild(partySec);

  // ---- bottom party bar ----------------------------------------------------------
  const bar = el('div', 'rw-party-bar rw-hidden');

  // ---- invite toast ----------------------------------------------------------------
  const toast = el('div', 'rw-party-toast rw-hidden');

  root.append(chip, drawer, partyChip, partyPanel, bar, toast);

  function renderFriends() {
    guestNote.classList.toggle('rw-hidden', session.authed);
    addRow.classList.toggle('rw-hidden', !session.authed);
    pendingList.textContent = '';
    for (const name of pending) {
      const row = el('div', 'rw-social-row rw-social-pending');
      row.appendChild(el('span', 'rw-social-name', name));
      const ok = el('button', 'rw-social-btn rw-social-accept', 'accept');
      ok.type = 'button';
      ok.addEventListener('click', () => onFriendAccept?.(name));
      row.appendChild(ok);
      pendingList.appendChild(row);
    }
    friendList.textContent = '';
    for (const f of friends) {
      const row = el('div', 'rw-social-row');
      const dot = el('span', 'rw-social-dot');
      dot.style.background = PRESENCE_DOT[f.presence] ?? PRESENCE_DOT.offline;
      dot.title = f.presence;
      // V9 presence detail: offline / in menu / queueing / in game (type + clock)
      // — freeplay reads "in training" with no clock.
      let sub = f.presence === 'offline' ? 'offline'
        : f.presence === 'queue' ? 'queueing'
        : f.presence === 'match' ? 'in game'
        : 'in menu';
      if (f.game) {
        if (f.game.training) sub = 'in training';
        else {
          const clock = typeof f.game.clock === 'number'
            ? (f.game.clock < 0 ? 'OT' : `${Math.floor(f.game.clock / 60)}:${String(f.game.clock % 60).padStart(2, '0')} left`)
            : '';
          sub = `in game · ${f.game.type ?? ''}${clock ? ' · ' + clock : ''}`;
        }
      }
      const nameWrap = el('span', 'rw-social-namewrap');
      nameWrap.append(el('span', 'rw-social-name', f.name), el('span', 'rw-social-sub', sub));
      row.append(dot, nameWrap);
      if (f.presence !== 'offline') {
        const inv = el('button', 'rw-social-btn', 'invite');
        inv.type = 'button';
        inv.addEventListener('click', () => onPartyInvite?.(f.name));
        row.appendChild(inv);
      }
      const rm = el('button', 'rw-social-btn rw-social-rm', '×');
      rm.type = 'button';
      rm.title = 'remove friend';
      rm.addEventListener('click', () => onFriendRemove?.(f.name));
      row.appendChild(rm);
      friendList.appendChild(row);
    }
    if (session.authed && friends.length === 0 && pending.length === 0) {
      friendList.appendChild(el('div', 'rw-social-note', 'no friends yet — add a captain by name'));
    }
  }

  function renderParty() {
    partySec.textContent = '';
    bar.textContent = '';
    if (!party) {
      const mk = el('button', 'rw-social-btn rw-social-partybtn', 'create party');
      mk.type = 'button';
      mk.addEventListener('click', () => onPartyCreate?.());
      const joinRow = el('div', 'rw-social-addrow');
      const code = el('input', 'rw-input rw-social-addinput');
      code.placeholder = 'party code';
      code.maxLength = 4;
      const jb = el('button', 'rw-social-btn', 'join');
      jb.type = 'button';
      jb.addEventListener('click', () => { const v = code.value.trim().toUpperCase(); if (v) onPartyJoin?.(v); });
      joinRow.append(code, jb);
      partySec.append(el('div', 'rw-social-title', 'PARTY'), mk, joinRow);
      partyChip.classList.remove('rw-party-on');
      bar.classList.add('rw-hidden');
      return;
    }
    partyChip.classList.add('rw-party-on');
    partySec.append(
      el('div', 'rw-social-title', 'PARTY'),
      el('div', 'rw-social-note', `code ${party.code} — share it, guests welcome`)
    );
    const leave = el('button', 'rw-social-btn rw-social-rm', 'leave party');
    leave.type = 'button';
    leave.addEventListener('click', () => onPartyLeave?.());
    partySec.appendChild(leave);

    bar.classList.remove('rw-hidden');
    bar.appendChild(el('span', 'rw-party-label', `PARTY · ${party.code}`));
    for (const m of party.members) {
      const chipEl = el('span', 'rw-party-chip');
      chipEl.textContent = (m.name === party.leader ? '👑 ' : '') + m.name + (m.authed ? '' : ' (guest)');
      bar.appendChild(chipEl);
    }
    const plus = el('button', 'rw-party-invitehint', '+ invite from friends');
    plus.type = 'button';
    plus.addEventListener('click', () => drawer.classList.remove('rw-hidden'));
    bar.appendChild(plus);
  }

  function renderToast() {
    if (!invite) { toast.classList.add('rw-hidden'); return; }
    toast.textContent = '';
    toast.classList.remove('rw-hidden');
    toast.appendChild(el('span', null, `${invite.from} invited you to a party`));
    const join = el('button', 'rw-social-btn rw-social-accept', 'join');
    join.type = 'button';
    const inviteCode = invite.code;
    join.addEventListener('click', () => { onPartyJoin?.(inviteCode); invite = null; renderToast(); });
    const no = el('button', 'rw-social-btn rw-social-rm', 'dismiss');
    no.type = 'button';
    no.addEventListener('click', () => { invite = null; renderToast(); });
    toast.append(join, no);
  }

  renderFriends();
  renderParty();

  return {
    updateFriends(msg) {
      friends = Array.isArray(msg?.friends) ? msg.friends : [];
      pending = Array.isArray(msg?.pending) ? msg.pending : [];
      renderFriends();
    },
    updateParty(state) {
      party = state && !state.gone && Array.isArray(state.members) ? state : null;
      renderParty();
    },
    setSession(s) {
      session = { authed: !!s?.authed, name: s?.name ?? '' };
      renderFriends();
    },
    setInvite(inv) {
      invite = inv && inv.code ? { from: inv.from ?? 'someone', code: inv.code } : null;
      renderToast();
    },
    show() { chip.classList.remove('rw-hidden'); partyChip.classList.remove('rw-hidden'); },
    hide() {
      chip.classList.add('rw-hidden'); drawer.classList.add('rw-hidden');
      partyChip.classList.add('rw-hidden'); partyPanel.classList.add('rw-hidden');
    },
    destroy() { chip.remove(); drawer.remove(); partyChip.remove(); partyPanel.remove(); bar.remove(); toast.remove(); }
  };
}
