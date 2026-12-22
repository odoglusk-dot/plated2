// Wake-word matching for the voice logger — standalone, zero-dependency ES
// module so it can be unit-tested with node:test and imported directly by
// index.html's <script type="module">.
//
// IMPORTANT: docs/voice-reference.html (the prototype this was meant to be
// lifted from) isn't present in this repo — this is a from-scratch
// reimplementation of what the product spec describes (wake(), dist(), snd(),
// "allow small mishearings and sound-alikes"), not a port of the original.
// If the real prototype turns up later, diff this against it.
//
// Approach: speech-to-text mishearings are usually consonant swaps within
// the same "sound family" (c/k, b/p, d/t...) with vowels landing wherever —
// "Erik" vs "Eric", "Mike" vs "Mic". snd() strips vowels and folds
// consonants into those families, then wake() slides a window the same
// length (in words) as the assistant's name across the transcript and
// accepts the first window whose devoweled skeleton (or raw spelling, for
// short names where the skeleton is too lossy) is close enough by edit
// distance. This also catches reorderings like "Jarvis" -> "Travis" (an
// almost-transposition once vowels drop: "jrvs" -> "trvs", edit distance 1).

const VOWELS = new Set(['a', 'e', 'i', 'o', 'u', 'y']);

// Letters that commonly get confused for each other by both human mishearing
// and speech-to-text engines, folded to one representative symbol each.
const CONSONANT_CLASS = {
  b: 'b', p: 'b',
  f: 'f', v: 'f',
  c: 'k', k: 'k', q: 'k',
  s: 's', z: 's',
  d: 't', t: 't',
  g: 'g',
  j: 'j',
  l: 'l', m: 'm', n: 'n', r: 'r',
  x: 'ks',
};

export function normalize(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Plain Levenshtein edit distance (insert/delete/substitute, each cost 1).
export function dist(a, b) {
  a = String(a || ''); b = String(b || '');
  const m = a.length, n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const row = [i];
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      row.push(Math.min(
        row[j - 1] + 1,      // insertion
        prev[j] + 1,         // deletion
        prev[j - 1] + cost,  // substitution
      ));
    }
    prev = row;
  }
  return prev[n];
}

// Devoweled, consonant-class-folded "sounds like" skeleton of a word or
// phrase (spaces stripped too — word *count* is handled separately by
// wake()'s window size, not by this function).
export function snd(s) {
  let out = '';
  for (const ch of normalize(s)) {
    if (ch === ' ' || VOWELS.has(ch)) continue;
    out += CONSONANT_CLASS[ch] ?? ch;
  }
  return out;
}

// How many edits we'll tolerate for a string of this length — short names
// need a tight absolute cap (else almost anything "matches"); longer names
// get a proportional allowance.
function tolerance(len) {
  if (len <= 2) return 0;
  if (len <= 4) return 1;
  return Math.max(1, Math.floor(len * 0.34));
}

// `exact` is true only when the candidate has the same word count as the
// name itself. Phonetic-skeleton matching (for honest sound-alikes, e.g.
// "Travis" for "Jarvis") is only trustworthy at that exact width — once the
// window is widened/narrowed to chase a word-count mismatch (see wake()),
// comparing *skeletons* of differently-segmented text collides far too
// easily (e.g. "time is" and "Atlas" skeleton-match), so a non-exact width
// only accepts a close literal spelling, which is what a split/merged word
// actually produces.
function isCloseEnough(candidate, name, exact = true) {
  const rawName = normalize(name).replace(/\s+/g, '');
  const rawCandidate = normalize(candidate).replace(/\s+/g, '');
  if (dist(rawCandidate, rawName) <= tolerance(rawName.length)) return true;
  if (!exact) return false;

  const skelName = snd(name);
  const skelCandidate = snd(candidate);
  if (!skelName) return false; // an all-vowel "name" has nothing to match on
  return dist(skelCandidate, skelName) <= tolerance(skelName.length);
}

// Scans `transcript` for the first word-window that sounds like
// `assistantName`. Returns { matched: false } if nothing qualifies (covers
// "ignoring unrelated speech"), otherwise { matched: true, command } where
// `command` is everything *after* the matched window (trimmed; empty string
// if the name was said on its own).
//
// Window width isn't locked to the name's own word count: the speech
// engine's language model strongly favors real dictionary words/phrases, so
// an uncommon one-word name (e.g. "Atlas") routinely comes back split into
// two recognized words ("at last", "add less") — and a multi-word name can
// just as easily get merged into one. isCloseEnough already strips spaces
// before comparing, so a split/merged candidate naturally collapses to the
// same letters; only the *window width* needs to flex to find it. At each
// position we still try the name's exact width first, so an exact-length
// match at an earlier position always wins over a wider/narrower one later.
export function wake(transcript, assistantName) {
  const nameWords = normalize(assistantName).split(' ').filter(Boolean);
  const words = normalize(transcript).split(' ').filter(Boolean);
  const w = nameWords.length;
  if (!w || !words.length) return { matched: false };

  const widths = [w, w + 1, ...(w > 1 ? [w - 1] : [])];
  for (let i = 0; i < words.length; i++) {
    for (const width of widths) {
      if (width < 1 || i + width > words.length) continue;
      const candidate = words.slice(i, i + width).join(' ');
      if (isCloseEnough(candidate, assistantName, width === w)) {
        return { matched: true, command: words.slice(i + width).join(' ').trim() };
      }
    }
  }
  return { matched: false };
}
