// client/src/ui/chat.js — V9.1 match chat (John: "extremely clean").
//
// Lines stack bottom-left above the dock, fade out after a few seconds, and
// never trap the mouse. Enter opens the input (game/lobby scope only), Enter
// sends, Escape closes. While typing, keystrokes stay in the box — input.js
// ignores keys targeted at form fields. Bots have no sockets, so they can't
// talk by construction; the server relays humans only.

import { TEAM_COLORS } from '../../../shared/constants.js';

const LINE_TTL_MS = 9000;
const FADE_MS = 600;
const MAX_LINES = 6;
const MAX_LEN = 120;

export function createChat({ root, onSend, canType = () => true } = {}) {
  const doc = root.ownerDocument;
  const el = (tag, cls, text) => {
    const n = doc.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  };

  const wrap = el('div', 'rw-chat rw-hidden');
  const lines = el('div', 'rw-chat-lines');
  const inputRow = el('div', 'rw-chat-inputrow');
  const input = el('input', 'rw-chat-input');
  input.type = 'text';
  input.maxLength = MAX_LEN;
  input.placeholder = 'say something…';
  input.autocomplete = 'off';
  input.spellcheck = false;
  const hint = el('div', 'rw-chat-hint', 'ENTER SEND · ESC CLOSE');
  inputRow.append(input, hint);
  wrap.append(lines, inputRow);
  root.appendChild(wrap);

  let visible = false;
  const timers = new Set();

  function teamColor(team) {
    const t = team === 'orange' || team === 1 ? 'orange' : team === 'blue' || team === 0 ? 'blue' : null;
    if (!t) return '#cfeefb';
    return '#' + TEAM_COLORS.default[t].toString(16).padStart(6, '0');
  }

  function add({ name, team, text, self = false } = {}) {
    if (!text) return;
    const line = el('div', 'rw-chat-line');
    const nm = el('span', 'rw-chat-name', (name ?? '?') + (self ? ' (you)' : ''));
    nm.style.color = teamColor(team);
    line.append(nm, doc.createTextNode(String(text).slice(0, MAX_LEN)));
    lines.appendChild(line);
    while (lines.childElementCount > MAX_LINES) lines.firstElementChild.remove();
    const t1 = setTimeout(() => {
      line.classList.add('rw-fading');
      const t2 = setTimeout(() => line.remove(), FADE_MS);
      timers.add(t2);
    }, LINE_TTL_MS);
    timers.add(t1);
  }

  function openInput() {
    wrap.classList.add('rw-typing');
    input.focus({ preventScroll: true });
  }
  function closeInput() {
    wrap.classList.remove('rw-typing');
    input.value = '';
    input.blur();
  }
  function send() {
    const text = input.value.trim();
    if (text) onSend?.(text.slice(0, MAX_LEN));
    closeInput();
  }

  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); send(); }
    else if (e.key === 'Escape') { e.preventDefault(); closeInput(); }
    e.stopPropagation(); // typing never leaks into the boat controls
  });
  input.addEventListener('blur', () => {
    // click-away closes; keep any typed text loss-free is overkill for chat
    setTimeout(() => { if (doc.activeElement !== input) closeInput(); }, 0);
  });

  const onKey = (e) => {
    if (e.key !== 'Enter' || !visible || !canType()) return;
    const a = doc.activeElement;
    if (a && (a.tagName === 'INPUT' || a.tagName === 'TEXTAREA')) return; // some other field
    e.preventDefault();
    openInput();
  };
  doc.defaultView.addEventListener('keydown', onKey);

  return {
    el: wrap,
    add,
    isTyping: () => wrap.classList.contains('rw-typing'),
    setVisible(v) {
      visible = !!v;
      wrap.classList.toggle('rw-hidden', !v);
      if (!v) closeInput();
    },
    destroy() {
      doc.defaultView.removeEventListener('keydown', onKey);
      for (const t of timers) clearTimeout(t);
      wrap.remove();
    }
  };
}
