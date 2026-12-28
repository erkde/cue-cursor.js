export const normalizeWord = (word) =>
  word
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[^\p{L}\p{N}']/gu, '');

function editDistanceAtMost1(a, b) {
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  let j = 0;
  let edits = 0;

  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      i += 1;
      j += 1;
      continue;
    }
    if ((edits += 1) > 1) return false;
    if (a.length > b.length) i += 1;
    else if (b.length > a.length) j += 1;
    else {
      i += 1;
      j += 1;
    }
  }

  return edits + (a.length - i) + (b.length - j) <= 1;
}

function similarity(a, b) {
  if (a === b) return 1;
  if (a.length >= 4 && b.length >= 4) {
    if (editDistanceAtMost1(a, b)) return 0.8;
    if (a.startsWith(b) || b.startsWith(a)) return 0.7;
  }
  return 0;
}

const MATCH = 2;
const GAP = -0.7;
const MISMATCH = -1;
const BACK_TOLERANCE = 8;
const MAX_WORDS = 14;

export class Matcher {
  #history = [];

  constructor(tokens) {
    this.tokens = tokens;
    this.cursor = 0;
  }

  resetContext() {
    this.#history = [];
  }

  seek(position) {
    this.resetContext();
    if (!this.tokens.length) return null;
    this.cursor = Math.max(0, Math.min(this.tokens.length - 1, Math.round(position)));
    return this.cursor;
  }

  feed(text) {
    const result = this.feedWithResult(text);
    return result.outcome === 'unmatched' ? null : result.position;
  }

  feedWithResult(text, { lineId, isFinal } = {}) {
    const words = text.split(/\s+/).map(normalizeWord).filter(Boolean).slice(-MAX_WORDS);
    if (lineId == null) {
      this.resetContext();
      return this.#align(words);
    }

    // Partials replace the current line. Only finalized words carry over to
    // another line, and a revised final must not count its earlier text twice.
    const prior = this.#history.filter((entry) => entry.lineId !== lineId);
    const spoken = prior
      .map((entry) => entry.word)
      .concat(words)
      .slice(-MAX_WORDS);
    if (isFinal) {
      this.#history = prior.concat(words.map((word) => ({ lineId, word }))).slice(-MAX_WORDS);
    }
    if (!words.length) return this.#align(words);
    return this.#align(spoken, words.length === 1);
  }

  #canAdvance(spoken, position) {
    const step = position - this.cursor;
    if (step === 1) return similarity(spoken.at(-1), this.tokens[position]) > 0;
    // After a missed word, require two new exact words before catching up.
    return (
      step >= 3 &&
      step <= 5 &&
      spoken.at(-2) === this.tokens[position - 1] &&
      spoken.at(-1) === this.tokens[position]
    );
  }

  #align(spoken, singleWord = false) {
    const previousPosition = this.cursor;
    if (spoken.length < 2) {
      return {
        previousPosition,
        candidatePosition: null,
        position: previousPosition,
        outcome: 'unmatched',
      };
    }

    const lo = Math.max(0, this.cursor - 25);
    const hi = Math.min(this.tokens.length, this.cursor + 90);
    const window = this.tokens.slice(lo, hi);
    if (!window.length) {
      return {
        previousPosition,
        candidatePosition: null,
        position: previousPosition,
        outcome: 'unmatched',
      };
    }

    const rowCount = spoken.length;
    const columnCount = window.length;
    const cursorColumn = previousPosition - lo + 1;
    let previous = new Float32Array(columnCount + 1);
    let current = new Float32Array(columnCount + 1);
    let finalCandidate = null;
    let prefixCandidate = null;

    for (let row = 1; row <= rowCount; row += 1) {
      current[0] = 0;
      let rowBest = 0;
      let rowBestColumn = -1;

      for (let column = 1; column <= columnCount; column += 1) {
        const score = similarity(spoken[row - 1], window[column - 1]);
        const diagonal = previous[column - 1] + (score > 0 ? MATCH * score : MISMATCH);
        current[column] = Math.max(0, diagonal, previous[column] + GAP, current[column - 1] + GAP);
        // On equal scores prefer the nearest endpoint. Scanning left to right
        // gives the forward match priority when distances are equal too.
        if (
          current[column] > rowBest ||
          (current[column] === rowBest &&
            rowBest > 0 &&
            Math.abs(column - cursorColumn) <= Math.abs(rowBestColumn - cursorColumn))
        ) {
          rowBest = current[column];
          rowBestColumn = column;
        }
      }

      if (row === rowCount - 1) {
        prefixCandidate = { score: rowBest, column: rowBestColumn, words: row };
      }
      if (row === rowCount) {
        finalCandidate = { score: rowBest, column: rowBestColumn, words: row };
      }
      [previous, current] = [current, previous];
    }

    const confident = (candidate) =>
      candidate?.words >= 2 &&
      candidate.column >= 0 &&
      candidate.score >= Math.min(5, 1.6 * candidate.words);
    const candidate = confident(finalCandidate)
      ? finalCandidate
      : confident(prefixCandidate)
        ? prefixCandidate
        : null;
    const candidatePosition = candidate ? lo + candidate.column - 1 : null;
    if (candidatePosition == null || (singleWord && !this.#canAdvance(spoken, candidatePosition))) {
      return {
        previousPosition,
        candidatePosition: null,
        position: previousPosition,
        outcome: 'unmatched',
      };
    }

    if (
      candidatePosition < previousPosition &&
      previousPosition - candidatePosition <= BACK_TOLERANCE
    ) {
      return {
        previousPosition,
        candidatePosition,
        position: previousPosition,
        outcome: 'held',
      };
    }
    this.cursor = candidatePosition;
    return {
      previousPosition,
      candidatePosition,
      position: candidatePosition,
      outcome: candidatePosition === previousPosition ? 'stationary' : 'moved',
    };
  }
}
