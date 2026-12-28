import assert from 'node:assert/strict';
import test from 'node:test';

test('moonshine worker returns the model-ready diagnostic on initial prepare', async (t) => {
  const messages = [];
  const originalSelf = Object.getOwnPropertyDescriptor(globalThis, 'self');
  const fakeSelf = {
    navigator: { userAgent: 'Firefox', hardwareConcurrency: 4 },
    crossOriginIsolated: false,
    postMessage(message) {
      messages.push(message);
    },
    close() {},
  };
  Object.defineProperty(globalThis, 'self', { configurable: true, value: fakeSelf });
  t.after(() => {
    if (originalSelf) Object.defineProperty(globalThis, 'self', originalSelf);
    else delete globalThis.self;
  });

  await import('../src/models/moonshine-worker.js');
  const runtimeSource = `
    export const env = {
      version: '4.3.2',
      backends: { onnx: { wasm: { wasmPaths: 'https://cdn.example/', simd: true } } },
    };
    export async function pipeline() {
      return async () => ({ text: 'hello' });
    }
  `;
  const runtimeUrl = `data:text/javascript,${encodeURIComponent(runtimeSource)}`;

  await fakeSelf.onmessage({
    data: {
      id: 1,
      type: 'prepare',
      options: {
        runtimeUrl,
        modelId: 'onnx-community/moonshine-tiny-ONNX',
        revision: 'rev-1',
        dtype: 'q8',
        sampleRate: 16_000,
        threads: 1,
      },
    },
  });

  const prepared = messages.find((message) => message.type === 'prepared');
  assert.equal(prepared?.id, 1);
  assert.equal(prepared?.diagnostic?.kind, 'model-ready');
  assert.equal(prepared?.diagnostic?.cached, true);
  assert.equal(prepared?.diagnostic?.model.id, 'onnx-community/moonshine-tiny-ONNX');
  assert.equal(prepared?.diagnostic?.runtime.version, '4.3.2');

  await fakeSelf.onmessage({ data: { id: 2, type: 'dispose' } });
});
