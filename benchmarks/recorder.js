const STALL_THRESHOLD_MS = 2_000;
const JUMP_THRESHOLD_WORDS = 5;

export function percentile(values, fraction) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return Math.round(sorted[Math.floor((sorted.length - 1) * fraction)]);
}

function emptyOutcomes() {
  return { unmatched: 0, held: 0, stationary: 0, moved: 0 };
}

function emptyUnmatchedByLength() {
  return { oneWord: 0, twoWords: 0, threeOrMoreWords: 0 };
}

function emptyInferenceOutcomes() {
  return { empty: 0, duplicate: 0, transcript: 0, discarded: 0 };
}

export class BenchmarkRecorder {
  #now;
  #dateNow;
  #hardwareConcurrency;
  #active = false;
  #meta = null;
  #startedAt = 0;
  #speechActive = false;
  #lastSpeechProgressAt = 0;
  #outcomes = emptyOutcomes();
  #unmatchedByLength = emptyUnmatchedByLength();
  #inferenceOutcomes = emptyInferenceOutcomes();
  #inferenceMs = [];
  #audioMs = [];
  #passInferenceMs = [];
  #speechGapsMs = [];
  #forwardSteps = [];
  #forwardJumps = [];
  #backwardMoves = 0;
  #noMoveStreak = 0;
  #maxNoMoveStreak = 0;
  #totalWordsAdvanced = 0;
  #finalPosition = 0;
  #stallCount = 0;
  #stallMs = 0;
  #maxSpeechGapMs = 0;
  #tabHiddenCount = 0;
  #transcriptSamples = [];

  constructor({
    now = () => performance.now(),
    dateNow = () => Date.now(),
    hardwareConcurrency = globalThis.navigator?.hardwareConcurrency ?? null,
  } = {}) {
    this.#now = now;
    this.#dateNow = dateNow;
    this.#hardwareConcurrency = hardwareConcurrency;
  }

  get active() {
    return this.#active;
  }

  start({
    label = 'unnamed',
    modelId = 'unknown',
    inputSource = 'microphone',
    scriptWordCount = 0,
    includeTranscript = false,
  } = {}) {
    this.#active = true;
    this.#meta = {
      label: String(label).trim() || 'unnamed',
      modelId,
      inputSource,
      scriptWordCount,
      includeTranscript: Boolean(includeTranscript),
    };
    this.#startedAt = this.#now();
    this.#speechActive = false;
    this.#lastSpeechProgressAt = 0;
    this.#outcomes = emptyOutcomes();
    this.#unmatchedByLength = emptyUnmatchedByLength();
    this.#inferenceOutcomes = emptyInferenceOutcomes();
    this.#inferenceMs = [];
    this.#audioMs = [];
    this.#passInferenceMs = [];
    this.#speechGapsMs = [];
    this.#forwardSteps = [];
    this.#forwardJumps = [];
    this.#backwardMoves = 0;
    this.#noMoveStreak = 0;
    this.#maxNoMoveStreak = 0;
    this.#totalWordsAdvanced = 0;
    this.#finalPosition = 0;
    this.#stallCount = 0;
    this.#stallMs = 0;
    this.#maxSpeechGapMs = 0;
    this.#tabHiddenCount = 0;
    this.#transcriptSamples = [];
  }

  observeTranscript({ text = '', isFinal = null, match }) {
    if (!this.#active || !match) return;
    const spokenWordCount = text.trim().split(/\s+/).filter(Boolean).length;
    const outcome = match.outcome;
    if (Object.hasOwn(this.#outcomes, outcome)) {
      this.#outcomes[outcome] += 1;
    }
    if (outcome === 'unmatched') {
      if (spokenWordCount <= 1) this.#unmatchedByLength.oneWord += 1;
      else if (spokenWordCount === 2) this.#unmatchedByLength.twoWords += 1;
      else this.#unmatchedByLength.threeOrMoreWords += 1;
    }
    if (outcome === 'moved') {
      this.#noMoveStreak = 0;
    } else {
      this.#noMoveStreak += 1;
      this.#maxNoMoveStreak = Math.max(this.#maxNoMoveStreak, this.#noMoveStreak);
    }
    if (this.#meta.includeTranscript) {
      this.#transcriptSamples.push({
        elapsedMs: Math.round(this.#now() - this.#startedAt),
        text,
        isFinal: isFinal ?? null,
        match,
      });
    }
  }

  observeSpeechActivity(active) {
    if (!this.#active) return;
    const now = this.#now();
    if (active && !this.#speechActive) {
      this.#speechActive = true;
      this.#lastSpeechProgressAt = now;
    } else if (!active && this.#speechActive) {
      this.#recordSpeechGap(now - this.#lastSpeechProgressAt);
      this.#speechActive = false;
      this.#lastSpeechProgressAt = 0;
    }
  }

  observePosition({ source, position, previousPosition }) {
    if (!this.#active || source !== 'speech') return;
    const now = this.#now();
    this.#finalPosition = Math.max(this.#finalPosition, position);
    const delta = position - previousPosition;
    if (delta > 0) {
      this.#totalWordsAdvanced += delta;
      this.#forwardSteps.push(delta);
      if (delta > JUMP_THRESHOLD_WORDS) this.#forwardJumps.push(delta);
    } else if (delta < 0) {
      this.#backwardMoves += 1;
    }
    if (this.#speechActive && this.#lastSpeechProgressAt) {
      this.#recordSpeechGap(now - this.#lastSpeechProgressAt);
      this.#lastSpeechProgressAt = now;
    }
  }

  observeInference({ outcome, inferenceMs, audioMs }) {
    if (!this.#active) return;
    if (Object.hasOwn(this.#inferenceOutcomes, outcome)) {
      this.#inferenceOutcomes[outcome] += 1;
    }
    if (Number.isFinite(inferenceMs)) this.#inferenceMs.push(inferenceMs);
    if (Number.isFinite(audioMs)) this.#audioMs.push(audioMs);
  }

  observePass({ inferenceMs }) {
    if (!this.#active) return;
    if (Number.isFinite(inferenceMs)) this.#passInferenceMs.push(inferenceMs);
  }

  observeVisibilityHidden() {
    if (!this.#active) return;
    this.#tabHiddenCount += 1;
  }

  finish() {
    if (!this.#active) return null;
    const now = this.#now();
    if (this.#speechActive && this.#lastSpeechProgressAt) {
      this.#recordSpeechGap(now - this.#lastSpeechProgressAt);
    }
    this.#active = false;
    this.#speechActive = false;

    const durationMs = Math.round(now - this.#startedAt);
    const gaps = this.#speechGapsMs;
    const jumps = this.#forwardJumps;
    const maxIndex = Math.max(0, this.#meta.scriptWordCount - 1);
    const scriptCompletionPct =
      maxIndex > 0 ? Math.min(100, Math.round((this.#finalPosition / maxIndex) * 100)) : 0;

    return {
      label: this.#meta.label,
      modelId: this.#meta.modelId,
      inputSource: this.#meta.inputSource,
      startedAt: new Date(this.#dateNow() - durationMs).toISOString(),
      durationMs,
      hardwareConcurrency: this.#hardwareConcurrency,
      scriptWordCount: this.#meta.scriptWordCount,
      finalPosition: this.#finalPosition,
      scriptCompletionPct,
      inferenceCount: this.#inferenceMs.length,
      inferP50Ms: percentile(this.#inferenceMs, 0.5),
      inferP90Ms: percentile(this.#inferenceMs, 0.9),
      audioP50Ms: percentile(this.#audioMs, 0.5),
      passCount: this.#passInferenceMs.length,
      passInferP50Ms: percentile(this.#passInferenceMs, 0.5),
      passInferP90Ms: percentile(this.#passInferenceMs, 0.9),
      matchOutcomes: { ...this.#outcomes },
      unmatchedBySpokenWordCount: { ...this.#unmatchedByLength },
      inferenceOutcomes: { ...this.#inferenceOutcomes },
      noMoveStreakMax: this.#maxNoMoveStreak,
      speechGapCount: gaps.length,
      speechGapP50Ms: percentile(gaps, 0.5),
      speechGapP90Ms: percentile(gaps, 0.9),
      cursorMoveCount: this.#outcomes.moved,
      speechGapsOver2s: this.#stallCount,
      speechGapExcessMs: Math.round(this.#stallMs),
      speechGapMaxMs: Math.round(this.#maxSpeechGapMs),
      wordsAdvanced: this.#totalWordsAdvanced,
      cursorStepP50Words: percentile(this.#forwardSteps, 0.5),
      cursorStepP90Words: percentile(this.#forwardSteps, 0.9),
      cursorStepMaxWords: this.#forwardSteps.length ? Math.max(...this.#forwardSteps) : 0,
      jumpsOver5Words: jumps.length,
      largestForwardJump: jumps.length ? Math.max(...jumps) : 0,
      backwardMoves: this.#backwardMoves,
      tabHiddenCount: this.#tabHiddenCount,
      localOnly: true,
      includesTranscriptText: this.#meta.includeTranscript,
      ...(this.#meta.includeTranscript ? { transcriptSamples: this.#transcriptSamples } : {}),
    };
  }

  #recordSpeechGap(durationMs) {
    this.#speechGapsMs.push(Math.round(durationMs));
    this.#maxSpeechGapMs = Math.max(this.#maxSpeechGapMs, durationMs);
    if (durationMs > STALL_THRESHOLD_MS) {
      this.#stallCount += 1;
      this.#stallMs += durationMs - STALL_THRESHOLD_MS;
    }
  }
}

export function formatRunSummary(result) {
  const passLine = result.passCount
    ? `pass inference p50/p90: ${result.passInferP50Ms ?? '—'}/${result.passInferP90Ms ?? '—'} ms (${result.passCount} passes)`
    : null;
  const hiddenLine = result.tabHiddenCount
    ? `WARNING: tab was hidden ${result.tabHiddenCount}x during run (capture paused; coverage may be incomplete)`
    : null;
  return [
    `${result.label} · ${Math.round(result.durationMs / 1000)}s · ${result.scriptCompletionPct}% of ${result.scriptWordCount} words`,
    ...(hiddenLine ? [hiddenLine] : []),
    `input: ${result.inputSource}`,
    `inference p50/p90: ${result.inferP50Ms ?? '—'}/${result.inferP90Ms ?? '—'} ms (audio p50: ${result.audioP50Ms ?? '—'} ms)`,
    ...(passLine ? [passLine] : []),
    `speech gaps p50/p90/max: ${result.speechGapP50Ms ?? '—'}/${result.speechGapP90Ms ?? '—'}/${result.speechGapMaxMs ?? '—'} ms`,
    `cursor step p50/p90/max: ${result.cursorStepP50Words ?? '—'}/${result.cursorStepP90Words ?? '—'}/${result.cursorStepMaxWords} words`,
    `>2s speech gaps: ${result.speechGapsOver2s} · jumps >5 words: ${result.jumpsOver5Words} · backward: ${result.backwardMoves}`,
    `match outcomes: ${JSON.stringify(result.matchOutcomes)}`,
    `unmatched by word count: ${JSON.stringify(result.unmatchedBySpokenWordCount)}`,
    `inference outcomes: ${JSON.stringify(result.inferenceOutcomes)}`,
  ].join('\n');
}
