// shared/profanity.js — V9.5 chat censor (John). Server-side filter: every
// relayed line passes through censor() before broadcast, so all clients get the
// clean text. Matches whole words case-insensitively, with common evasions
// (repeated letters, simple digit/symbol swaps) folded first; inner letters are
// starred, first letter kept ("s***"). Deliberately a WORD list, not substring —
// "class", "assist", "shell" and friends must never trip it.

const WORDS = [
  'fuck', 'fucking', 'fucker', 'fucked', 'fuk', 'fck',
  'shit', 'shitty', 'bullshit',
  'bitch', 'bitches',
  'asshole', 'assholes',
  'cunt', 'cunts',
  'dick', 'dicks', 'dickhead',
  'cock', 'cocks',
  'pussy', 'pussies',
  'nigger', 'niggers', 'nigga', 'niggas',
  'faggot', 'faggots', 'fag', 'fags',
  'retard', 'retarded', 'retards',
  'whore', 'whores', 'slut', 'sluts',
  'kys'
];

// simple leet folds applied before matching
const FOLDS = [
  [/[@4]/g, 'a'], [/[3€]/g, 'e'], [/[1!|]/g, 'i'],
  [/[0]/g, 'o'], [/[$5]/g, 's'], [/[7+]/g, 't']
];

const SET = new Set(WORDS);

function foldToken(raw) {
  let t = raw.toLowerCase();
  for (const [re, ch] of FOLDS) t = t.replace(re, ch);
  t = t.replace(/(.)\1{2,}/g, '$1$1'); // shiiiit → shiit
  return t;
}

function isBad(token) {
  const t = foldToken(token);
  if (SET.has(t)) return true;
  // collapse doubled letters once more (shiit → shit)
  const squeezed = t.replace(/(.)\1+/g, '$1');
  return SET.has(squeezed);
}

function star(word) {
  if (word.length <= 2) return '*'.repeat(word.length);
  return word[0] + '*'.repeat(word.length - 1);
}

// Censor a chat line. Tokenizes on letters/digits runs; punctuation and spacing
// survive untouched.
export function censor(text) {
  return String(text).replace(/[A-Za-z0-9@$€!|+]{2,}/g, (tok) => (isBad(tok) ? star(tok) : tok));
}
