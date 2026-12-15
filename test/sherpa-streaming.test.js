import test from 'node:test';
import assert from 'node:assert/strict';
import { sherpaStreaming } from '../src/models/sherpa-streaming.js';

test('Sherpa uses 40 ms by default and drops results from stopped streams', async (t) => {
  const previous = globalThis.Worker;
  let host;
  globalThis.Worker = class {
    constructor(url) {
      host = this;
      this.url = url;
    }
    postMessage(message) {
      this.message = message;
    }
    terminate() {
      this.closed = true;
    }
  };
  t.after(() => {
    if (previous) globalThis.Worker = previous;
    else delete globalThis.Worker;
  });
  const model = sherpaStreaming();
  assert.deepEqual(model.input, { mode: 'streaming', sampleRate: 16000, chunkMs: 40 });
  const loading = model.prepare();
  assert.equal(host.url, '/sherpa/worker.js');
  host.onmessage({ data: { ready: true } });
  await loading;
  const received = [];
  const options = { onResult: (result) => received.push(result.text) };
  await model.startStream(options);
  model.addAudio(new Float32Array(640));
  const old = host.message.id;
  await model.stopStream();
  await model.startStream(options);
  model.addAudio(new Float32Array(640));
  host.onmessage({ data: { id: old, result: { text: 'late' } } });
  host.onmessage({ data: { id: host.message.id, result: { text: 'current' } } });
  assert.deepEqual(received, ['current']);
  await model.dispose();
  assert.equal(host.closed, true);
});
