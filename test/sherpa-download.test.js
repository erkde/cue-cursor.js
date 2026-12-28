import test from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { readFileSync } from 'node:fs';
import { setImmediate as tick } from 'node:timers/promises';

const source = readFileSync(new URL('../src/models/sherpa-worker.js', import.meta.url), 'utf8');
test('Sherpa resumes pending parts after screen lock and assembles out of order', async () => {
  const parts = [0, 1, 2, 3, 4].map((i) => ({ file: String(i), size: 1, integrity: 'hash' + i }));
  const progress = [];
  const calls = [];
  const pending = new Map();
  let bytes;
  const self = {
    fetch(file, options) {
      if (file === './manifest.json') return { ok: true, json: () => ({ parts, totalBytes: 5 }) };
      assert.equal(options.integrity, 'hash' + file);
      calls.push(file);
      return new Promise((resolve, reject) => {
        pending.set(file, {
          fail: () => reject(new Error('Load failed')),
          finish: () =>
            resolve({ ok: true, arrayBuffer: () => Uint8Array.of(Number(file)).buffer }),
        });
      });
    },
    postMessage(data) {
      progress.push(data.progress?.loadedBytes ?? data.error);
    },
    importScripts() {
      bytes = Array.from(new Uint8Array(self.Module.getPreloadedPackage()));
    },
  };
  runInNewContext(source, { self, setTimeout: (fn) => fn() });
  await tick();
  assert.deepEqual(calls, ['0', '1', '2']);
  self.onmessage({ data: { type: 'visibility', hidden: true } });
  pending.get('2').finish();
  pending.get('1').fail();
  pending.get('0').finish();
  await tick();
  assert.equal(calls.length, 3);
  assert.deepEqual(progress, [1, 2]);
  self.onmessage({ data: { type: 'visibility', hidden: false } });
  await tick();
  assert.deepEqual(calls.slice(3).sort(), ['1', '3', '4']);
  for (const file of ['4', '3', '1']) pending.get(file).finish();
  await tick();
  assert.deepEqual(bytes, [0, 1, 2, 3, 4]);
  assert.deepEqual(progress.slice(0, 5), [1, 2, 3, 4, 5]);
});

test('Sherpa hidden-page fetch aborts do not consume the retry budget', async () => {
  const parts = [{ file: '0', size: 1, integrity: 'hash0' }];
  const errors = [];
  let pending;
  let bytes;
  const self = {
    fetch(file) {
      if (file === './manifest.json') return { ok: true, json: () => ({ parts, totalBytes: 1 }) };
      return new Promise((resolve, reject) => {
        pending = {
          fail: () => reject(new Error('Load failed')),
          finish: () => resolve({ ok: true, arrayBuffer: () => Uint8Array.of(7).buffer }),
        };
      });
    },
    postMessage(data) {
      if (data.error) errors.push(data.error);
    },
    importScripts() {
      bytes = Array.from(new Uint8Array(self.Module.getPreloadedPackage()));
    },
  };
  runInNewContext(source, { self, setTimeout: (fn) => fn() });
  await tick();

  for (let lock = 0; lock < 3; lock += 1) {
    self.onmessage({ data: { type: 'visibility', hidden: true } });
    pending.fail();
    await tick();
    self.onmessage({ data: { type: 'visibility', hidden: false } });
    await tick();
  }
  assert.deepEqual(errors, []);

  // Two visible transient failures should still retry and succeed on the third try.
  pending.fail();
  await tick();
  pending.fail();
  await tick();
  pending.finish();
  await tick();

  assert.deepEqual(errors, []);
  assert.deepEqual(bytes, [7]);
});

test('Sherpa streams model parts, compiles WASM in parallel, and frees MEMFS files', async () => {
  const minimalWasm = Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0);
  const parts = [{ file: 'part-0', size: 4, integrity: 'hash0' }];
  const fetched = [];
  const messages = [];
  const unlinked = [];
  let attempt = 0;
  let bytes;
  let instantiated;
  let finish;
  const done = new Promise((resolve) => {
    finish = resolve;
  });

  const self = {
    WebAssembly,
    fetch(file) {
      fetched.push(file);
      if (file === './sherpa-onnx-wasm-main-asr.wasm') {
        return Promise.resolve({
          ok: true,
          arrayBuffer: () => Promise.resolve(minimalWasm.buffer.slice(0)),
        });
      }
      if (file === './manifest.json') {
        return Promise.resolve({ ok: true, json: () => ({ parts, totalBytes: 4 }) });
      }
      attempt += 1;
      const failMidStream = attempt === 1;
      const chunks = [Uint8Array.of(10, 20), Uint8Array.of(30, 40)];
      let index = 0;
      return Promise.resolve({
        ok: true,
        body: {
          getReader() {
            return {
              async read() {
                if (failMidStream && index === 1) throw new Error('stream dropped');
                if (index >= chunks.length) return { done: true };
                return { done: false, value: chunks[index++] };
              },
              async cancel() {},
            };
          },
        },
      });
    },
    postMessage(data) {
      messages.push(data);
      if (data.ready || data.error) finish(data);
    },
    createOnlineRecognizer() {
      return {};
    },
    importScripts() {
      bytes = Array.from(new Uint8Array(self.Module.getPreloadedPackage()));
      self.Module.FS_unlink = (file) => unlinked.push(file);
      assert.equal(typeof self.Module.instantiateWasm, 'function');
      self.Module.instantiateWasm({}, (instance) => {
        instantiated = instance;
        self.Module.onRuntimeInitialized();
      });
    },
  };

  runInNewContext(source, { self, setTimeout: (fn) => fn() });
  await done;

  assert.equal(fetched[0], './sherpa-onnx-wasm-main-asr.wasm');
  assert.equal(fetched[1], './manifest.json');
  assert.equal(attempt, 2);
  assert.deepEqual(bytes, [10, 20, 30, 40]);
  assert.ok(instantiated instanceof WebAssembly.Instance);
  assert.equal('instantiateWasm' in self.Module, false);
  assert.ok(unlinked.includes('/encoder.onnx'));
  assert.ok(unlinked.includes('/tokens.txt'));
  assert.equal(messages.at(-1)?.ready, true);
  assert.equal(
    messages.some((m) => m.error),
    false,
  );
});
