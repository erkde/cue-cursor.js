import test from 'node:test';
import assert from 'node:assert/strict';
import { Matcher, normalizeWord } from '../src/matcher.js';

const SCRIPT =
  'alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima mike november oscar papa quebec romeo sierra tango'.split(
    ' ',
  );
const fresh = () => new Matcher([...SCRIPT]);

test('normalizeWord handles punctuation, apostrophes, and Unicode', () => {
  assert.equal(normalizeWord('Hello,'), 'hello');
  assert.equal(normalizeWord("DON'T"), "don't");
  assert.equal(normalizeWord('I’m'), "i'm");
  assert.equal(normalizeWord('it’s'), "it's");
  assert.equal(normalizeWord('‘tis'), "'tis");
  assert.equal(normalizeWord('café'), 'café');
  assert.equal(normalizeWord('...'), '');
});

test('feed matches short contractions written with typographic apostrophes', () => {
  const matcher = new Matcher(['I’m', 'sure', 'it’s', 'fine'].map(normalizeWord));
  assert.equal(matcher.feed("I'm sure it's fine"), 3);
});

test('feed advances to the end of a confident match', () => {
  const matcher = fresh();
  assert.equal(matcher.feed('alpha bravo charlie'), 2);
  assert.equal(matcher.feed('delta echo foxtrot'), 5);
});

test('feed tolerates one bad trailing recognition word', () => {
  const matcher = new Matcher(['welcome', 'to', 'cue', 'good', 'evening']);
  assert.equal(matcher.feed('welcome to queue'), 1);
});

test('small backward wobble is ignored but a genuine reread is honored', () => {
  const matcher = fresh();
  matcher.feed('oscar papa quebec');
  const held = matcher.cursor;
  const observation = matcher.feedWithResult('november oscar papa');
  assert.deepEqual(observation, {
    previousPosition: held,
    candidatePosition: 15,
    position: held,
    outcome: 'held',
  });
  assert.equal(matcher.cursor, held);
  matcher.feed('alpha bravo charlie');
  assert.ok(matcher.cursor <= 3);
});

test('feedWithResult distinguishes unmatched, stationary, and moved transcripts', () => {
  const matcher = fresh();

  assert.deepEqual(matcher.feedWithResult('unrelated language'), {
    previousPosition: 0,
    candidatePosition: null,
    position: 0,
    outcome: 'unmatched',
  });
  assert.deepEqual(matcher.feedWithResult('alpha bravo'), {
    previousPosition: 0,
    candidatePosition: 1,
    position: 1,
    outcome: 'moved',
  });
  assert.deepEqual(matcher.feedWithResult('alpha bravo'), {
    previousPosition: 1,
    candidatePosition: 1,
    position: 1,
    outcome: 'stationary',
  });
});

test('seek clamps and reanchors the matcher', () => {
  const matcher = fresh();
  assert.equal(matcher.seek(12), 12);
  assert.equal(matcher.seek(-10), 0);
  assert.equal(matcher.seek(999), SCRIPT.length - 1);
});

test('repeated phrases stay near the cursor as partial transcripts grow', () => {
  const matcher = new Matcher(
    'we are going home after the long day of meetings and then we are going north'.split(' '),
  );
  matcher.seek(11);
  assert.equal(matcher.feed('we are'), 13);
  assert.equal(matcher.feed('we are'), 13);
  assert.equal(matcher.feed('we are going'), 14);
  assert.equal(matcher.feed('we are going north'), 15);
  // Stronger evidence still allows a deliberate reread.
  assert.equal(matcher.feed('we are going home'), 3);
});

test('equally distant matching endpoints favor forward movement', () => {
  const matcher = new Matcher('we are here and we are ready'.split(' '));
  matcher.seek(3);
  assert.equal(matcher.feed('we are'), 5);
});

test('only finalized words from other identified lines provide context', () => {
  for (const [text, isFinal, nextId, word] of [
    ['alpha bravo', false, '2', 'charlie'],
    ['alpha bravo', true, '1', 'charlie'],
    ['alpha bravo', true, undefined, 'charlie'],
  ]) {
    const matcher = fresh();
    matcher.feedWithResult(text, { lineId: '1', isFinal });
    assert.equal(matcher.cursor, 1);
    assert.equal(matcher.feedWithResult(word, { lineId: nextId }).outcome, 'unmatched');
  }
});

test('slow reading advances across isolated words including a spelling error', () => {
  const matcher = new Matcher('your browser caches it for next time'.split(' '));
  for (const [index, text] of 'your browser cashes it for next time'.split(' ').entries()) {
    const lineId = String(index);
    for (const isFinal of [false, true]) {
      assert.equal(matcher.feedWithResult(text, { lineId, isFinal }).position, index);
    }
  }
});

test('a revised partial replaces the earlier words, including before finalization', () => {
  const matcher = fresh();
  matcher.feedWithResult('alpha', { lineId: '1', isFinal: true });
  matcher.feedWithResult('unrelated words', { lineId: '2' });
  assert.equal(matcher.feedWithResult('bravo', { lineId: '2', isFinal: true }).position, 1);
  assert.equal(matcher.feedWithResult('charlie', { lineId: '3' }).position, 2);
});

test('a lone word cannot jump over the expected word or move backwards', () => {
  const matcher = fresh();
  matcher.feedWithResult('alpha bravo charlie delta', { lineId: '1', isFinal: true });
  assert.equal(matcher.feedWithResult('foxtrot', { lineId: '2' }).position, 3);
  assert.equal(matcher.feedWithResult('echo', { lineId: '2' }).position, 4);
});

test('isolated words recover after a misrecognition once two new words agree', () => {
  const matcher = new Matcher('your browser caches it for next time'.split(' '));
  const positions = 'your browser nonsense it for next time'
    .split(' ')
    .map(
      (text, index) =>
        matcher.feedWithResult(text, { lineId: String(index), isFinal: true }).position,
    );
  assert.deepEqual(positions, [0, 1, 1, 1, 4, 5, 6]);
});
