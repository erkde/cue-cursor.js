import test from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { readFileSync } from 'node:fs';
import { setImmediate as tick } from 'node:timers/promises';

const source = readFileSync(new URL('../src/models/tinyasr-worker.js', import.meta.url), 'utf8');

function createFakeTinyAsrWasm(eventQueue) {
  const memory = new WebAssembly.Memory({ initial: 4 });
  const bytes = () => new Uint8Array(memory.buffer);
  let cursor = 1024;
  let loadedModel;
  let loadedVad;
  let lastLang;

  function writeCString(text) {
    const encoded = new TextEncoder().encode(text + '\0');
    const ptr = cursor;
    cursor += (encoded.length + 15) & ~15;
    bytes().set(encoded, ptr);
    return ptr;
  }

  function readCString(ptr) {
    const view = bytes();
    let end = ptr;
    while (view[end]) end += 1;
    return new TextDecoder().decode(view.subarray(ptr, end));
  }

  return {
    get loadedModel() {
      return loadedModel;
    },
    get loadedVad() {
      return loadedVad;
    },
    get lastLang() {
      return lastLang;
    },
    exports: {
      memory,
      tinyasr_alloc(n) {
        const ptr = cursor;
        cursor += (Math.max(1, n) + 15) & ~15;
        return ptr;
      },
      tinyasr_dealloc() {},
      tinyasr_clock() {
        return 1;
      },
      tinyasr_load(modelPtr, modelLen, vadPtr, vadLen) {
        loadedModel = Array.from(bytes().slice(modelPtr, modelPtr + modelLen));
        loadedVad = Array.from(bytes().slice(vadPtr, vadPtr + vadLen));
        return 42;
      },
      tinyasr_session_new(_modelsPtr, langPtr) {
        lastLang = readCString(langPtr);
        return 7;
      },
      tinyasr_session_push() {
        const next = eventQueue.shift() ?? [];
        return writeCString(JSON.stringify(next));
      },
      tinyasr_session_free() {},
    },
  };
}

test('TinyASR resumes parts after screen lock, falls back to baseline WASM, and keeps rolling tail on delayed commit', async () => {
  const parts = [
    { file: 'part-0.bin', size: 2, integrity: 'sha256-p0' },
    { file: 'part-1.bin', size: 2, integrity: 'sha256-p1' },
  ];
  const manifest = {
    language: 'en',
    totalBytes: 4,
    parts,
    vad: { file: 'vad.bin', size: 2, integrity: 'sha256-vad' },
    wasm: {
      relaxed: { file: 'tinyasr-relaxed.wasm', size: 8, integrity: 'sha256-rel' },
      baseline: { file: 'tinyasr.wasm', size: 8, integrity: 'sha256-base' },
    },
  };
  const fakeWasm = createFakeTinyAsrWasm([
    [
      {
        type: 'partial',
        open: [{ text: 'First' }, { text: 'sentence.' }],
        tail: [{ text: 'Second' }, { text: 'starts' }],
      },
    ],
    // Delayed commit of sentence 1 arriving in the same push as sentence 2 partial.
    [
      { type: 'commit', words: [{ text: 'First' }, { text: 'sentence.' }] },
      {
        type: 'partial',
        open: [{ text: 'Second' }, { text: 'starts' }],
        tail: [{ text: 'now' }],
      },
    ],
  ]);

  const messages = [];
  const pending = new Map();
  let finishReady;
  const ready = new Promise((resolve) => {
    finishReady = resolve;
  });

  const self = {
    WebAssembly: {
      validate(buf) {
        return new Uint8Array(buf)[0] === 2;
      },
      async compile(buf) {
        return buf;
      },
      async instantiate() {
        return { exports: fakeWasm.exports };
      },
    },
    fetch(file, options) {
      if (file === './manifest.json') {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(manifest) });
      }
      if (file === 'tinyasr-relaxed.wasm') {
        assert.equal(options.integrity, 'sha256-rel');
        return Promise.resolve({
          ok: true,
          arrayBuffer: () => Promise.resolve(Uint8Array.of(1, 0, 0, 0).buffer),
        });
      }
      if (file === 'tinyasr.wasm') {
        assert.equal(options.integrity, 'sha256-base');
        return Promise.resolve({
          ok: true,
          arrayBuffer: () => Promise.resolve(Uint8Array.of(2, 0, 0, 0).buffer),
        });
      }
      return new Promise((resolve, reject) => {
        pending.set(file, {
          fail: () => reject(new Error('Load failed')),
          finish: (data) => resolve({ ok: true, arrayBuffer: () => Promise.resolve(data.buffer) }),
        });
      });
    },
    postMessage(data) {
      messages.push(data);
      if (data.ready || data.error) finishReady(data);
    },
  };

  runInNewContext(source, {
    self,
    Blob,
    DecompressionStream,
    Response,
    TextDecoder,
    TextEncoder,
    performance,
    setTimeout: (fn) => fn(),
  });
  await tick();

  // Simulate screen lock aborting part-1 without consuming retry budget.
  self.onmessage({ data: { type: 'visibility', hidden: true } });
  pending.get('part-1.bin').fail();
  pending.get('part-0.bin').finish(Uint8Array.of(10, 20));
  pending.get('vad.bin').finish(Uint8Array.of(99, 100));
  await tick();
  self.onmessage({ data: { type: 'visibility', hidden: false } });
  await tick();
  pending.get('part-1.bin').finish(Uint8Array.of(30, 40));

  const readyMessage = await ready;
  assert.equal(readyMessage.ready, true);
  assert.deepEqual(fakeWasm.loadedModel, [10, 20, 30, 40]);
  assert.deepEqual(fakeWasm.loadedVad, [99, 100]);

  self.onmessage({ data: { type: 'start', language: 'en' } });
  assert.equal(fakeWasm.lastLang, 'en');

  self.onmessage({ data: { id: 1, samples: new Float32Array(640) } });
  self.onmessage({ data: { id: 1, samples: new Float32Array(640) } });

  const transcripts = messages.filter((m) => m.result).map((m) => m.result.text);
  assert.deepEqual(transcripts, [
    'First sentence. Second starts',
    'First sentence. Second starts now',
  ]);
});
