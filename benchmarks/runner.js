import { createCue } from '../src/index.js';
import { FileAudioFeed } from './audio-source.js';
import { getModelSpec, MODELS } from './models.js';
import { BenchmarkRecorder } from './recorder.js';

function report(event) {
  console.info('[cue-bench]', JSON.stringify(event));
}

window.__cueBenchModels = MODELS.map(({ id, label }) => ({ id, label }));

window.__cueBenchRun = async function runBenchmark({
  modelId,
  fixtureUrl,
  fixtureName,
  scriptUrl,
  includeTranscript = false,
}) {
  const spec = getModelSpec(modelId);
  if (spec.id !== modelId) {
    throw new Error(`Unknown model "${modelId}".`);
  }

  const [scriptResponse, audioResponse] = await Promise.all([
    window.fetch(scriptUrl),
    window.fetch(fixtureUrl),
  ]);
  if (!scriptResponse.ok) {
    throw new Error(`Could not fetch script (${scriptResponse.status}): ${scriptUrl}`);
  }
  if (!audioResponse.ok) {
    throw new Error(`Could not fetch audio fixture (${audioResponse.status}): ${fixtureUrl}`);
  }

  const [scriptText, audioBuffer] = await Promise.all([
    scriptResponse.text(),
    audioResponse.arrayBuffer(),
  ]);

  const recorder = new BenchmarkRecorder();
  const fileFeed = new FileAudioFeed();
  const cue = createCue({
    script: scriptText.trim(),
    model: spec.create({
      onPass: (metrics) => recorder.observePass(metrics),
    }),
  });

  const onVisibility = () => {
    if (document.hidden) recorder.observeVisibilityHidden();
  };
  document.addEventListener('visibilitychange', onVisibility);

  let settled = false;
  let resolveRun;
  let rejectRun;
  const completed = new Promise((resolve, reject) => {
    resolveRun = resolve;
    rejectRun = reject;
  });

  const fail = (error) => {
    if (settled) return;
    settled = true;
    rejectRun(error instanceof Error ? error : new Error(String(error)));
  };

  let lastProgressReportAt = 0;

  cue.addEventListener('statechange', ({ detail }) => {
    if (detail.status === 'preparing') {
      report({
        type: 'preparing',
        modelId: spec.id,
        phase: detail.phase ?? 'download',
        file: detail.file ?? null,
        loadedBytes: detail.loadedBytes ?? null,
        totalBytes: detail.totalBytes ?? null,
      });
    } else if (detail.status === 'error') {
      fail(detail.error ?? 'Model error');
    }
  });

  cue.addEventListener('transcript', ({ detail }) => recorder.observeTranscript(detail));
  cue.addEventListener('speechactivitychange', ({ detail }) =>
    recorder.observeSpeechActivity(detail.active),
  );
  cue.addEventListener('positionchange', ({ detail }) => recorder.observePosition(detail));
  cue.addEventListener('diagnostic', ({ detail }) => {
    if (detail.kind === 'inference') recorder.observeInference(detail);
    if (detail.kind === 'stream-pass') recorder.observePass({ inferenceMs: detail.inferenceMs });
  });

  try {
    await fileFeed.install(audioBuffer, {
      monitor: false,
      onPlaybackStart: ({ durationSeconds }) => {
        recorder.start({
          label: spec.label,
          modelId: spec.id,
          inputSource: `file:${fixtureName}`,
          scriptWordCount: cue.words.length,
          includeTranscript,
        });
        report({
          type: 'started',
          modelId: spec.id,
          durationSeconds,
          scriptWordCount: cue.words.length,
        });
      },
      onProgress: ({ elapsedSeconds, totalSeconds }) => {
        const now = performance.now();
        if (now - lastProgressReportAt < 1000 && elapsedSeconds < totalSeconds) return;
        lastProgressReportAt = now;
        report({
          type: 'progress',
          modelId: spec.id,
          elapsedSeconds: Math.round(elapsedSeconds),
          totalSeconds: Math.round(totalSeconds),
          position: cue.position,
          scriptWordCount: cue.words.length,
        });
      },
      onEnded: () => {
        if (settled) return;
        settled = true;
        resolveRun(recorder.finish());
      },
    });

    await cue.start();
    const result = await completed;
    return result;
  } finally {
    document.removeEventListener('visibilitychange', onVisibility);
    await fileFeed.cleanup().catch(() => {});
    await cue.destroy().catch(() => {});
  }
};
