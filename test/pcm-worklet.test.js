import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../src/pcm-worklet.js', import.meta.url), 'utf8');
for (const chunkSamples of [320, 640, 1280, undefined]) {
  test(`48 kHz capture preserves sample timing with ${chunkSamples ?? 'default'} buffer`, () => {
    const chunks = [];
    let Capture;
    runInNewContext(source, {
      sampleRate: 48000,
      AudioWorkletProcessor: class {
        port = { postMessage: ({ samples }) => chunks.push(samples) };
      },
      registerProcessor: (_, processor) => {
        Capture = processor;
      },
    });
    const worklet = new Capture({ processorOptions: { outputRate: 16000, chunkSamples } });
    for (let start = 0; start < 16000; start += 128) {
      worklet.process([[Float32Array.from({ length: 128 }, (_, i) => start + i)]]);
    }
    const size = chunkSamples ?? 2048;
    assert.equal(chunks.length, Math.floor(16000 / 3 / size));
    chunks.forEach((chunk, index) => {
      assert.equal(chunk.length, size);
      chunk.forEach((value, i) => assert.equal(value, 3 * (index * size + i)));
    });
  });
}
