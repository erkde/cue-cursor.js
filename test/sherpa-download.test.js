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
