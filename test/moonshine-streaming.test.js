import test from 'node:test';
import assert from 'node:assert/strict';
import { ModelArch } from '@moonshine-ai/moonshine-wasm';
import { moonshineStreaming } from '../src/models/moonshine-streaming.js';

test('streaming worker loads and starts the selected Moonshine architecture', async (t) => {
  const messages = [];
  class FakeWorker {
    postMessage(message) {
      messages.push(message);
      this.onmessage({ data: { type: 'ok', id: message.id } });
    }
    terminate() {}
  }
  for (const [key, value] of Object.entries({ window: {}, document: {}, Worker: FakeWorker })) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => {
      if (original) Object.defineProperty(globalThis, key, original);
      else delete globalThis[key];
    });
  }
  for (const [size, arch] of [
    [undefined, ModelArch.TinyStreaming],
    ['small', ModelArch.SmallStreaming],
  ]) {
    messages.length = 0;
    const model = moonshineStreaming({
      size,
      updateInterval: 0.25,
      requireCrossOriginIsolation: false,
    });
    await model.prepare();
    await model.startStream();
    const [load, stream] = messages;
    assert.equal(load.modelArch, arch);
    assert.equal(load.transcriberId, `moonshine-streaming-${size ?? 'tiny'}`);
    assert.equal(stream.transcriberId, load.transcriberId);
    assert.equal(stream.updateInterval, 0.25);
    await model.dispose();
  }
});
