import assert from 'node:assert/strict';
import test from 'node:test';
import { BenchmarkRecorder, formatRunSummary, percentile } from '../benchmarks/recorder.js';

test('percentile handles empty and unsorted inputs', () => {
  assert.equal(percentile([], 0.5), null);
  assert.equal(percentile([30, 10, 20, 40, 50], 0.5), 30);
  assert.equal(percentile([30, 10, 20, 40, 50], 0.9), 40);
});

test('BenchmarkRecorder computes inference, gap, step, and coverage metrics', () => {
  let clock = 1000;
  const recorder = new BenchmarkRecorder({
    now: () => clock,
    dateNow: () => 1_700_000_000_000 + clock,
    hardwareConcurrency: 8,
  });

  recorder.start({
    label: 'TinyASR 40 ms',
    modelId: 'tinyasr-40',
    inputSource: 'file:default.wav',
    scriptWordCount: 21,
    includeTranscript: true,
  });

  clock = 1200;
  recorder.observeSpeechActivity(true);
  recorder.observePass({ inferenceMs: 4.2 });
  recorder.observeInference({ outcome: 'transcript', inferenceMs: 4, audioMs: 40 });
  recorder.observeTranscript({
    text: 'welcome to the cue',
    isFinal: false,
    match: { outcome: 'moved' },
  });
  recorder.observePosition({ source: 'speech', previousPosition: 0, position: 3 });

  clock = 3700; // 2500 ms speech gap -> 1 stall > 2s, 500 ms excess
  recorder.observePass({ inferenceMs: 12.6 });
  recorder.observeInference({ outcome: 'transcript', inferenceMs: 12, audioMs: 80 });
  recorder.observeTranscript({ text: 'noise', isFinal: false, match: { outcome: 'unmatched' } });
  recorder.observeTranscript({
    text: 'benchmark script testing words',
    isFinal: true,
    match: { outcome: 'moved' },
  });
  recorder.observePosition({ source: 'speech', previousPosition: 3, position: 10 }); // jump of 7 (> 5)

  clock = 4000;
  recorder.observePosition({ source: 'speech', previousPosition: 10, position: 9 }); // backward move
  recorder.observePosition({ source: 'seek', previousPosition: 9, position: 0 }); // ignored
  recorder.observeSpeechActivity(false);

  clock = 4200;
  const result = recorder.finish();

  assert.equal(result.label, 'TinyASR 40 ms');
  assert.equal(result.modelId, 'tinyasr-40');
  assert.equal(result.inputSource, 'file:default.wav');
  assert.equal(result.durationMs, 3200);
  assert.equal(result.hardwareConcurrency, 8);
  assert.equal(result.scriptWordCount, 21);
  assert.equal(result.finalPosition, 10);
  assert.equal(result.scriptCompletionPct, 50);
  assert.equal(result.inferenceCount, 2);
  assert.equal(result.inferP50Ms, 4);
  assert.equal(result.audioP50Ms, 40);
  assert.equal(result.passCount, 2);
  assert.equal(result.speechGapsOver2s, 1);
  assert.equal(result.speechGapExcessMs, 500);
  assert.equal(result.speechGapMaxMs, 2500);
  assert.equal(result.wordsAdvanced, 10);
  assert.equal(result.jumpsOver5Words, 1);
  assert.equal(result.largestForwardJump, 7);
  assert.equal(result.backwardMoves, 1);
  assert.equal(result.tabHiddenCount, 0);
  assert.deepEqual(result.matchOutcomes, { unmatched: 1, held: 0, stationary: 0, moved: 2 });
  assert.deepEqual(result.unmatchedBySpokenWordCount, {
    oneWord: 1,
    twoWords: 0,
    threeOrMoreWords: 0,
  });
  assert.equal(result.includesTranscriptText, true);
  assert.equal(result.transcriptSamples.length, 3);

  const summary = formatRunSummary(result);
  assert.match(summary, /TinyASR 40 ms/);
  assert.match(summary, /50% of 21 words/);
  assert.match(summary, /jumps >5 words: 1/);
  assert.doesNotMatch(summary, /WARNING: tab was hidden/);

  recorder.start({ label: 'Interrupted', modelId: 'sherpa-40', scriptWordCount: 10 });
  recorder.observeVisibilityHidden();
  const interrupted = recorder.finish();
  assert.equal(interrupted.tabHiddenCount, 1);
  assert.match(formatRunSummary(interrupted), /WARNING: tab was hidden 1x/);
});
