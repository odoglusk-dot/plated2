import { test } from 'node:test';
import assert from 'node:assert/strict';
import { wake, dist, snd } from './wake-word.js';

test('dist: identical strings', () => {
  assert.equal(dist('jarvis', 'jarvis'), 0);
});

test('dist: single substitution', () => {
  assert.equal(dist('mike', 'mice'), 1);
});

test('snd: folds c/k and drops vowels the same way', () => {
  assert.equal(snd('Mike'), snd('Mic'));
  assert.equal(snd('Eric'), snd('Erik'));
});

test('wake: "Travis" is heard as a mishearing of "Jarvis"', () => {
  const r = wake('travis I had three eggs and toast', 'Jarvis');
  assert.equal(r.matched, true);
  assert.equal(r.command, 'i had three eggs and toast');
});

test('wake: "Big Mic" is heard as a mishearing of "Big Mike"', () => {
  const r = wake('big mic log a water', 'Big Mike');
  assert.equal(r.matched, true);
  assert.equal(r.command, 'log a water');
});

test('wake: "Eric" is heard as a mishearing of "Erik"', () => {
  const r = wake('eric delete the last one', 'Erik');
  assert.equal(r.matched, true);
  assert.equal(r.command, 'delete the last one');
});

test('wake: ignores unrelated speech with no name present', () => {
  const r = wake('what time is the game on tonight', 'Jarvis');
  assert.equal(r.matched, false);
});

test('wake: ignores a transcript that only superficially resembles the name', () => {
  const r = wake('just talking about nothing in particular here', 'Jarvis');
  assert.equal(r.matched, false);
});

test('wake: name said alone returns an empty command', () => {
  const r = wake('jarvis', 'Jarvis');
  assert.equal(r.matched, true);
  assert.equal(r.command, '');
});

test('wake: everything before the wake word is discarded, not just ignored', () => {
  const r = wake('yeah so anyway jarvis log three eggs', 'Jarvis');
  assert.equal(r.matched, true);
  assert.equal(r.command, 'log three eggs');
  assert.ok(!r.command.includes('anyway'));
});

test('wake: two-letter name only matches near-exactly', () => {
  // Guards against a very short name swallowing unrelated speech.
  const r = wake('the cat sat on the mat', 'Al');
  assert.equal(r.matched, false);
});

test('wake: an uncommon one-word name split into two recognized words still matches', () => {
  // Speech recognition's language model favors real dictionary words, so an
  // uncommon proper noun like "Atlas" often comes back as two short common
  // words instead of one — here, "at last".
  const r = wake('at last log my breakfast', 'Atlas');
  assert.equal(r.matched, true);
  assert.equal(r.command, 'log my breakfast');
});

test('wake: a word-split match still requires a close literal spelling, not just a sound-alike', () => {
  // "time is" phonetically skeleton-matches "Atlas" closely enough to pass
  // at the name's own width, but letting that same loose tolerance apply to
  // a *different* word split (width 2, chasing the one-word name "Atlas")
  // would make ordinary speech trigger constantly. The literal spelling
  // ("timeis" vs "atlas") isn't close, so this must not match.
  const r = wake('what time is the game on tonight', 'Atlas');
  assert.equal(r.matched, false);
});
