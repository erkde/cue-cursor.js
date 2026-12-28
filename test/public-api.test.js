import test from 'node:test';
import assert from 'node:assert/strict';
import { createCue } from '../src/index.js';
import { Microphone } from '../src/microphone.js';

function fakeModel() {
  return {
    input: {
      sampleRate: 16_000,
      windowSeconds: 3,
      minimumSeconds: 1.5,
      intervalMs: 180,
    },
    async prepare({ onProgress } = {}) {
      onProgress?.({ phase: 'warmup' });
    },
    async transcribe() {
      return { text: '' };
    },
    async dispose() {},
  };
}

test('the core requires an explicit model', () => {
  assert.throws(
    () => createCue({ script: 'one two three' }),
    /model must provide input requirements, prepare\(\), transcribe\(\), and dispose\(\)/,
  );
});

test('createCue normalizes a plain-text script', async () => {
  const cue = createCue({ script: 'Hello, brave new world!', model: fakeModel() });
  assert.deepEqual(
    cue.words.map(({ index, text, normalized }) => ({ index, text, normalized })),
    [
      { index: 0, text: 'Hello,', normalized: 'hello' },
      { index: 1, text: 'brave', normalized: 'brave' },
      { index: 2, text: 'new', normalized: 'new' },
      { index: 3, text: 'world!', normalized: 'world' },
    ],
  );
  await cue.destroy();
});

test('explicit script words retain caller keys', async () => {
  const cue = createCue({
    script: [
      { text: 'Hello,', key: 'first' },
      { text: 'world!', key: 'second' },
    ],
    model: fakeModel(),
  });
  assert.equal(cue.words[1].key, 'second');
  await cue.destroy();
});

test('seek emits a positionchange event with the clamped position', async () => {
  const cue = createCue({ script: 'one two three', model: fakeModel() });
  const events = [];
  cue.addEventListener('positionchange', (event) => events.push(event.detail));

  assert.equal(cue.seek(99), 2);
  assert.deepEqual(events, [{ position: 2, previousPosition: 0, source: 'seek' }]);
  await cue.destroy();
});

test('prepare reports model progress and settles ready', async () => {
  const cue = createCue({ script: 'one two', model: fakeModel() });
  const states = [];
  cue.addEventListener('statechange', (event) => states.push(event.detail));
  await cue.prepare();

  assert.deepEqual(
    states.map((state) => [state.status, state.phase]),
    [
      ['preparing', 'download'],
      ['preparing', 'warmup'],
      ['ready', undefined],
    ],
  );
  await cue.destroy();
});

test('forwards privacy-safe model diagnostics with a schema version', async () => {
  const model = Object.assign(new EventTarget(), fakeModel());
  const cue = createCue({ script: 'one two', model });
  const diagnostics = [];
  cue.addEventListener('diagnostic', (event) => diagnostics.push(event.detail));

  const event = new Event('diagnostic');
  Object.defineProperty(event, 'detail', {
    value: { kind: 'worker-error', phase: 'boot', message: 'failed' },
  });
  model.dispatchEvent(event);

  assert.deepEqual(diagnostics, [
    { version: 1, kind: 'worker-error', phase: 'boot', message: 'failed' },
  ]);
  await cue.destroy();
});

test('terminate synchronously delegates to models that support it', () => {
  let terminated = false;
  const model = Object.assign(new EventTarget(), fakeModel(), {
    terminate() {
      terminated = true;
      const event = new Event('diagnostic');
      Object.defineProperty(event, 'detail', {
        value: { kind: 'worker-terminated', reason: 'pagehide' },
      });
      this.dispatchEvent(event);
    },
  });
  const cue = createCue({ script: 'one two', model });
  const diagnostics = [];
  cue.addEventListener('diagnostic', (event) => diagnostics.push(event.detail));

  cue.terminate();
  cue.terminate();

  assert.equal(terminated, true);
  assert.equal(cue.state.status, 'destroyed');
  assert.deepEqual(diagnostics, [{ version: 1, kind: 'worker-terminated', reason: 'pagehide' }]);
});

test('destroy settles in the destroyed state when asynchronous cleanup fails', async () => {
  const model = Object.assign(fakeModel(), {
    async dispose() {
      throw new Error('cleanup failed');
    },
  });
  const cue = createCue({ script: 'one two', model });

  await assert.rejects(cue.destroy(), /cleanup failed/);
  assert.equal(cue.state.status, 'destroyed');
});

test('a terminated model load cannot overwrite the destroyed state', async () => {
  let rejectPrepare;
  const model = Object.assign(fakeModel(), {
    prepare() {
      return new Promise((resolve, reject) => {
        rejectPrepare = reject;
      });
    },
    terminate() {},
  });
  const cue = createCue({ script: 'one two', model });
  const preparing = cue.prepare();

  cue.terminate();
  rejectPrepare(new Error('worker terminated'));

  await assert.rejects(preparing, /worker terminated/);
  assert.equal(cue.state.status, 'destroyed');
});

test('Cue re-prepares after a model runtime failure but not after a microphone error', async (t) => {
  t.mock.method(Microphone, 'prime', async () => {});
  let failMic = false;
  t.mock.method(Microphone.prototype, 'start', async () => {
    if (failMic) {
      const error = new Error('Permission denied');
      error.name = 'NotAllowedError';
      error.phase = 'microphone';
      throw error;
    }
  });

  let prepares = 0;
  let prepared = false;
  let triggerError;
  const cue = createCue({
    script: 'alpha bravo',
    model: {
      input: { mode: 'streaming', sampleRate: 16_000 },
      async prepare() {
        prepares += 1;
        prepared = true;
      },
      async startStream({ onError }) {
        if (!prepared) throw new Error('Model not prepared');
        triggerError = onError;
      },
      addAudio() {},
      async stopStream() {},
      async dispose() {},
    },
  });
  t.after(() => cue.destroy());

  await cue.start();
  assert.equal(prepares, 1);

  // Simulate a post-prepare worker crash while listening.
  prepared = false;
  const errored = new Promise((resolve) => {
    cue.addEventListener(
      'statechange',
      ({ detail }) => {
        if (detail.status === 'error') resolve(detail.error);
      },
      { once: true },
    );
  });
  triggerError(new Error('worker crashed'));
  await errored;

  await cue.start();
  assert.equal(prepares, 2);
  assert.equal(cue.state.status, 'listening');

  // A microphone error should leave the prepared model intact.
  await cue.stop();
  failMic = true;
  await assert.rejects(cue.start(), /Permission denied/);
  failMic = false;
  await cue.start();
  assert.equal(prepares, 2);
  assert.equal(cue.state.status, 'listening');
});

test('terminate overlapping an in-flight stop cannot overwrite the destroyed state', async (t) => {
  t.mock.method(Microphone, 'prime', async () => {});
  t.mock.method(Microphone.prototype, 'start', async () => {});
  let finishMicStop;
  t.mock.method(Microphone.prototype, 'stop', () => {
    if (finishMicStop) return Promise.resolve();
    return new Promise((resolve) => {
      finishMicStop = resolve;
    });
  });

  const cue = createCue({ script: 'one two', model: fakeModel() });
  await cue.start();

  const stopping = cue.stop();
  cue.terminate();
  finishMicStop();
  await stopping;

  assert.equal(cue.state.status, 'destroyed');
});

test('stop during streaming startup prevents opening the microphone', async (t) => {
  t.mock.method(Microphone, 'prime', async () => {});
  let micStarts = 0;
  t.mock.method(Microphone.prototype, 'start', async () => {
    micStarts += 1;
  });

  let resolveStream;
  let notifyStreamStarted;
  const streamStarted = new Promise((resolve) => {
    notifyStreamStarted = resolve;
  });
  let streamStops = 0;
  const cue = createCue({
    script: 'one two',
    model: {
      input: { mode: 'streaming', sampleRate: 16_000 },
      async prepare() {},
      startStream() {
        notifyStreamStarted();
        return new Promise((resolve) => {
          resolveStream = resolve;
        });
      },
      addAudio() {},
      async stopStream() {
        streamStops += 1;
      },
      async dispose() {},
    },
  });
  t.after(() => cue.destroy());

  const starting = cue.start();
  await streamStarted;
  const stopping = cue.stop();
  resolveStream();
  await Promise.all([starting, stopping]);

  assert.equal(micStarts, 0);
  assert.equal(streamStops, 1);
  assert.equal(cue.state.status, 'ready');
});

test('rapid start-stop-start during prepare only starts capture and listening once', async (t) => {
  let primeReleases = 0;
  t.mock.method(Microphone, 'prime', async () => {});
  t.mock.method(Microphone, 'releasePrime', async () => {
    primeReleases += 1;
  });
  let micStarts = 0;
  t.mock.method(Microphone.prototype, 'start', async () => {
    micStarts += 1;
  });

  let resolvePrepare;
  let notifyPrepareStarted;
  const prepareStarted = new Promise((resolve) => {
    notifyPrepareStarted = resolve;
  });
  const cue = createCue({
    script: 'one two',
    model: Object.assign(fakeModel(), {
      prepare() {
        notifyPrepareStarted();
        return new Promise((resolve) => {
          resolvePrepare = resolve;
        });
      },
    }),
  });
  t.after(() => cue.destroy());

  const listeningStates = [];
  cue.addEventListener('statechange', ({ detail }) => {
    if (detail.status === 'listening') listeningStates.push(detail);
  });

  const firstStart = cue.start();
  await prepareStarted;
  const stopping = cue.stop();
  const secondStart = cue.start();
  resolvePrepare();
  await Promise.all([firstStart, stopping, secondStart]);

  assert.equal(micStarts, 1);
  assert.equal(listeningStates.length, 1);
  assert.equal(primeReleases, 0);
  assert.equal(cue.state.status, 'listening');
});
