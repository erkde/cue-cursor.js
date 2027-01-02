import assert from 'node:assert/strict';
import test from 'node:test';
import { formatComparisonTable, parseCliArgs } from '../benchmarks/table.js';

test('parseCliArgs parses models, comma-separated models, and flags', () => {
  const parsed = parseCliArgs([
    'tinyasr-40',
    'sherpa-40,moonshine-batch',
    '--fixture',
    'sample.wav',
    '--script',
    'script.txt',
    '--out',
    'results.json',
    '--transcripts',
    '--chrome',
    '/path/to/chrome',
  ]);

  assert.deepEqual(parsed, {
    models: ['tinyasr-40', 'sherpa-40', 'moonshine-batch'],
    fixture: 'sample.wav',
    script: 'script.txt',
    out: 'results.json',
    chrome: '/path/to/chrome',
    transcripts: true,
    list: false,
    help: false,
  });

  assert.throws(() => parseCliArgs(['--bogus']), /Unknown option/);
  assert.throws(() => parseCliArgs(['--out']), /Missing value/);
});

test('formatComparisonTable renders aligned comparison rows', () => {
  const table = formatComparisonTable([
    {
      label: 'TinyASR · 40 ms',
      modelId: 'tinyasr-40',
      inputSource: 'file:default.wav',
      durationMs: 91_655,
      hardwareConcurrency: 14,
      scriptWordCount: 246,
      scriptCompletionPct: 100,
      inferP50Ms: 147,
      inferP90Ms: 233,
      passCount: 271,
      passInferP50Ms: 147,
      passInferP90Ms: 233,
      speechGapP50Ms: 343,
      speechGapP90Ms: 651,
      speechGapMaxMs: 1200,
      speechGapsOver2s: 0,
      cursorStepP50Words: 1,
      cursorStepP90Words: 2,
      cursorStepMaxWords: 3,
      jumpsOver5Words: 0,
      backwardMoves: 0,
      matchOutcomes: { unmatched: 1 },
      tabHiddenCount: 0,
    },
    {
      label: 'Sherpa Zipformer · 40 ms',
      modelId: 'sherpa-40',
      inputSource: 'file:default.wav',
      durationMs: 91_657,
      hardwareConcurrency: 14,
      scriptWordCount: 246,
      scriptCompletionPct: 100,
      inferP50Ms: 51,
      inferP90Ms: 54,
      passCount: 270,
      passInferP50Ms: 51,
      passInferP90Ms: 54,
      speechGapP50Ms: 321,
      speechGapP90Ms: 642,
      speechGapMaxMs: 1036,
      speechGapsOver2s: 0,
      cursorStepP50Words: 1,
      cursorStepP90Words: 2,
      cursorStepMaxWords: 3,
      jumpsOver5Words: 0,
      backwardMoves: 0,
      matchOutcomes: { unmatched: 3 },
      tabHiddenCount: 0,
    },
  ]);

  assert.match(
    table,
    /Fixture: default\.wav · Script: 246 words · Duration: 91\.7s · CPU cores: 14/,
  );
  assert.match(table, /TinyASR · 40 ms/);
  assert.match(table, /Sherpa Zipformer · 40 ms/);
  assert.match(table, /147\/233 ms/);
  assert.match(table, /51\/54 ms/);
});
