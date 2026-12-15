import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [source, destination] = process.argv.slice(2);
const data = readFileSync(join(source, 'sherpa-onnx-wasm-main-asr.data'));
mkdirSync(destination, { recursive: true });
const parts = [];
const limit = 16 * 1024 * 1024;
for (let start = 0; start < data.length; start += limit) {
  const bytes = data.subarray(start, start + limit);
  const hash = createHash('sha256').update(bytes).digest();
  const file = 'model-' + hash.toString('hex').slice(0, 16) + '.bin';
  writeFileSync(join(destination, file), bytes);
  parts.push({ file, size: bytes.length, integrity: 'sha256-' + hash.toString('base64') });
}
for (const file of [
  'sherpa-onnx-asr.js',
  'sherpa-onnx-wasm-main-asr.js',
  'sherpa-onnx-wasm-main-asr.wasm',
]) {
  copyFileSync(join(source, file), join(destination, file));
}
copyFileSync(
  new URL('../src/models/sherpa-worker.js', import.meta.url),
  join(destination, 'worker.js'),
);
writeFileSync(
  join(destination, 'manifest.json'),
  JSON.stringify({ totalBytes: data.length, parts }),
);
copyFileSync(new URL('../LICENSE', import.meta.url), join(destination, 'LICENSE.txt'));
writeFileSync(
  join(destination, 'NOTICE.txt'),
  `Sherpa ONNX v1.12.23, k2-fsa contributors, Apache License 2.0 (LICENSE.txt)
https://github.com/k2-fsa/sherpa-onnx/releases/tag/v1.12.23
English streaming Zipformer 2023-06-21, Apache License 2.0 (LICENSE.txt)
https://huggingface.co/csukuangfj/sherpa-onnx-streaming-zipformer-en-2023-06-21
Model data split for static delivery and reassembled verbatim at runtime.

ONNX Runtime, Copyright (c) Microsoft Corporation. All rights reserved.
MIT License

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
`,
);
