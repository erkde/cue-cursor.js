import test from 'node:test';
import assert from 'node:assert/strict';
import { tinyasrStreaming } from '../src/models/tinyasr.js';

test('TinyASR uses 40 ms English by default and drops results from stopped streams', async (t) => {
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

  const model = tinyasrStreaming({ language: 'en' });
  assert.deepEqual(model.input, { mode: 'streaming', sampleRate: 16000, chunkMs: 40 });
  const loading = model.prepare();
  assert.equal(host.url, '/tinyasr/worker.js');
  host.onmessage({ data: { ready: true } });
  await loading;

  const received = [];
  const options = { onResult: (result) => received.push(result.text) };
  await model.startStream(options);
  assert.deepEqual(host.message, { type: 'start', language: 'en' });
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

test('TinyASR prepare is idempotent and recovers after a post-prepare worker crash', async (t) => {
  const previous = globalThis.Worker;
  const hosts = [];
  globalThis.Worker = class {
    constructor(url) {
      this.url = url;
      hosts.push(this);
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

  const model = tinyasrStreaming();
  const firstLoad = model.prepare();
  assert.equal(model.prepare(), firstLoad);
  hosts[0].onmessage({ data: { ready: true } });
  await firstLoad;
  await model.prepare();
  assert.equal(hosts.length, 1);

  const errors = [];
  await model.startStream({ onError: (error) => errors.push(error.message) });
  hosts[0].onerror({ message: 'WASM aborted' });
  assert.deepEqual(errors, ['WASM aborted']);
  assert.equal(hosts[0].closed, true);

  const recovery = model.prepare();
  assert.equal(hosts.length, 2);
  hosts[1].onmessage({ data: { ready: true } });
  await recovery;

  const received = [];
  await model.startStream({ onResult: (result) => received.push(result.text) });
  model.addAudio(new Float32Array(640));
  hosts[1].onmessage({ data: { id: hosts[1].message.id, result: { text: 'recovered' } } });
  assert.deepEqual(received, ['recovered']);
  await model.dispose();
});
