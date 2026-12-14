import test from 'node:test';
import assert from 'node:assert/strict';

import { createCue } from '../src/index.js';
import { Microphone } from '../src/microphone.js';

async function streamingCue(t, script = 'alpha bravo charlie delta') {
  t.mock.method(Microphone, 'prime', async () => {});
  t.mock.method(Microphone.prototype, 'start', async () => {});
  let emit;
  const cue = createCue({
    script,
    model: {
      input: { mode: 'streaming', sampleRate: 16_000 },
      async prepare() {},
      async startStream({ onResult }) {
        emit = onResult;
      },
      addAudio() {},
      async stopStream() {},
      async dispose() {},
    },
  });
  t.after(() => cue.destroy());
  await cue.start();
  return { cue, emit: (result) => emit(result) };
}

test('advances on the exact next word across a confirmed streaming boundary', async (t) => {
  const { cue, emit } = await streamingCue(t, 'alpha bravo charlie charlie delta');
  const texts = [];
  cue.addEventListener('positionchange', ({ detail }) => texts.push(detail.transcript));
  emit({ lineId: '1', text: 'alpha bravo', isFinal: true });
  emit({ lineId: '2', text: 'Charlie!' });
  assert.equal(cue.position, 2);
  emit({ lineId: '2', text: 'Charlie!', isFinal: true });
  assert.equal(cue.position, 2);
  assert.deepEqual(texts, ['alpha bravo', 'Charlie!']);
});

test('single words cannot skip ahead or reuse context after a seek or restart', async (t) => {
  const { cue, emit } = await streamingCue(t);
  const anchor = { lineId: '1', text: 'alpha bravo', isFinal: true };
  emit(anchor);
  emit({ lineId: '2', text: 'delta' });
  assert.equal(cue.position, 1);
  emit(anchor);
  cue.seek(1);
  emit({ lineId: '2', text: 'charlie' });
  assert.equal(cue.position, 1);
  emit(anchor);
  await cue.stop();
  await cue.start();
  emit({ lineId: '3', text: 'charlie' });
  assert.equal(cue.position, 1);
});

test('publishes a streaming final once when the partial text is unchanged', async (t) => {
  const { cue, emit } = await streamingCue(t);
  const events = [];
  cue.addEventListener('transcript', ({ detail }) => events.push(detail.isFinal));
  for (const isFinal of [false, false, true, true]) {
    emit({ lineId: '1', text: 'alpha bravo charlie', isFinal });
  }
  assert.deepEqual(events, [false, true]);
});

class FakeAudioNode {
  connect(target) {
    return target;
  }

  disconnect() {}
}

class FakeAudioContext {
  constructor() {
    this.state = 'running';
    this.sampleRate = 48_000;
    this.destination = new FakeAudioNode();
    this.audioWorklet = { addModule: async () => {} };
  }

  async resume() {
    this.state = 'running';
  }

  async close() {
    this.state = 'closed';
  }

  createMediaStreamSource() {
    return new FakeAudioNode();
  }

  createGain() {
    const node = new FakeAudioNode();
    node.gain = { value: 1 };
    return node;
  }
}

let workletNode;
class FakeAudioWorkletNode extends FakeAudioNode {
  constructor() {
    super();
    this.port = { onmessage: null, postMessage() {} };
    workletNode = this;
  }
}

const nextEvent = (target, type) =>
  new Promise((resolve) => {
    target.addEventListener(type, resolve, { once: true });
  });

test('publishes capture, speech activity, and transcript match observations', async () => {
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const originalDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const originalAudioContext = Object.getOwnPropertyDescriptor(globalThis, 'AudioContext');
  const originalAudioWorkletNode = Object.getOwnPropertyDescriptor(globalThis, 'AudioWorkletNode');

  const document = Object.assign(new EventTarget(), { visibilityState: 'visible' });
  let trackStopped = false;
  Object.defineProperties(globalThis, {
    navigator: {
      configurable: true,
      value: {
        mediaDevices: {
          async getUserMedia() {
            return {
              getTracks: () => [{ stop: () => (trackStopped = true) }],
            };
          },
        },
      },
    },
    document: { configurable: true, value: document },
    AudioContext: { configurable: true, value: FakeAudioContext },
    AudioWorkletNode: { configurable: true, value: FakeAudioWorkletNode },
  });

  const transcripts = ['alpha bravo charlie', 'words that are nowhere'];
  const model = {
    input: {
      sampleRate: 10,
      windowSeconds: 3,
      minimumSeconds: 1.5,
      intervalMs: 1,
    },
    async prepare() {},
    async transcribe() {
      return { text: transcripts.shift() ?? '' };
    },
    async dispose() {},
  };

  try {
    const cue = createCue({
      script: 'alpha bravo charlie delta echo foxtrot',
      model,
    });
    const capture = [];
    const speech = [];
    cue.addEventListener('capturechange', (event) => capture.push(event.detail));
    cue.addEventListener('speechactivitychange', (event) => speech.push(event.detail));

    await cue.start();
    assert.deepEqual(capture, [{ active: true }]);

    const firstTranscript = nextEvent(cue, 'transcript');
    workletNode.port.onmessage({ data: { samples: new Float32Array(20).fill(0.1) } });
    const firstDetail = (await firstTranscript).detail;
    assert.equal(firstDetail.text, 'alpha bravo charlie');
    assert.ok(Number.isFinite(firstDetail.inferenceMs));
    assert.deepEqual(firstDetail.match, {
      previousPosition: 0,
      candidatePosition: 2,
      position: 2,
      outcome: 'moved',
    });

    const inactive = nextEvent(cue, 'speechactivitychange');
    workletNode.port.onmessage({ data: { samples: new Float32Array(20) } });
    assert.deepEqual((await inactive).detail, { active: false, position: 2 });

    const active = nextEvent(cue, 'speechactivitychange');
    const unmatchedTranscript = nextEvent(cue, 'transcript');
    workletNode.port.onmessage({ data: { samples: new Float32Array(20).fill(0.1) } });
    assert.deepEqual((await active).detail, { active: true, position: 2 });
    assert.deepEqual((await unmatchedTranscript).detail.match, {
      previousPosition: 2,
      candidatePosition: null,
      position: 2,
      outcome: 'unmatched',
    });

    await cue.stop();
    assert.equal(trackStopped, true);
    assert.deepEqual(capture, [{ active: true }, { active: false }]);
    assert.deepEqual(speech, [
      { active: true, position: 0 },
      { active: false, position: 2 },
      { active: true, position: 2 },
      { active: false, position: 2 },
    ]);
    await cue.destroy();
  } finally {
    for (const [name, descriptor] of [
      ['navigator', originalNavigator],
      ['document', originalDocument],
      ['AudioContext', originalAudioContext],
      ['AudioWorkletNode', originalAudioWorkletNode],
    ]) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
    workletNode = undefined;
  }
});
