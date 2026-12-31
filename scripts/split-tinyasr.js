import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [source, destination] = process.argv.slice(2);
const modelData = readFileSync(join(source, 'models/en-ru-uk.tzf.gz'));
const vadData = readFileSync(join(source, 'models/silero_vad.onnx.gz'));
const baselineWasm = readFileSync(join(source, 'web/tinyasr.wasm'));
const relaxedWasm = readFileSync(join(source, 'web/tinyasr-relaxed.wasm'));

mkdirSync(destination, { recursive: true });

function hashBuffer(bytes) {
  const digest = createHash('sha256').update(bytes).digest();
  return {
    hex: digest.toString('hex').slice(0, 16),
    integrity: 'sha256-' + digest.toString('base64'),
  };
}

const parts = [];
const limit = 16 * 1024 * 1024;
for (let start = 0; start < modelData.length; start += limit) {
  const bytes = modelData.subarray(start, start + limit);
  const { hex, integrity } = hashBuffer(bytes);
  const file = 'model-' + hex + '.bin';
  writeFileSync(join(destination, file), bytes);
  parts.push({ file, size: bytes.length, integrity });
}

const vadHash = hashBuffer(vadData);
const vadFile = 'vad-' + vadHash.hex + '.bin';
writeFileSync(join(destination, vadFile), vadData);

const baselineHash = hashBuffer(baselineWasm);
const relaxedHash = hashBuffer(relaxedWasm);
writeFileSync(join(destination, 'tinyasr.wasm'), baselineWasm);
writeFileSync(join(destination, 'tinyasr-relaxed.wasm'), relaxedWasm);

copyFileSync(
  new URL('../src/models/tinyasr-worker.js', import.meta.url),
  join(destination, 'worker.js'),
);

writeFileSync(
  join(destination, 'manifest.json'),
  JSON.stringify({
    language: 'en',
    totalBytes: modelData.length,
    parts,
    vad: { file: vadFile, size: vadData.length, integrity: vadHash.integrity },
    wasm: {
      baseline: {
        file: 'tinyasr.wasm',
        size: baselineWasm.length,
        integrity: baselineHash.integrity,
      },
      relaxed: {
        file: 'tinyasr-relaxed.wasm',
        size: relaxedWasm.length,
        integrity: relaxedHash.integrity,
      },
    },
  }),
);

copyFileSync(new URL('../LICENSE', import.meta.url), join(destination, 'LICENSE.txt'));
writeFileSync(
  join(destination, 'NOTICE.txt'),
  `tinyasr (commit 388ffb2eb7d3ba39d9c6b39272f2d6a47b1dc454), Daniil Karaush, Apache License 2.0 (LICENSE.txt)
https://github.com/dkaraush/tinyasr
https://huggingface.co/TelegramMessenger/TinyASR
English/Russian/Ukrainian INT4 Zipformer model (en-ru-uk.tzf.gz), split for static delivery and reassembled verbatim at runtime.
Trained primarily on YODAS v3 (ESPnet, CC BY 3.0: https://creativecommons.org/licenses/by/3.0/).

Silero VAD, MIT License
https://github.com/snakers4/silero-vad
`,
);
