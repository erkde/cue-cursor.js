# cue-cursor.js

A browser library for building voice-following teleprompters.

Cue listens to microphone audio, matches recognized speech against a script in
the browser, and reports the current word position. Your application stays in
charge of rendering, scrolling, and presentation.

- [Install](#install)
- [Quick start](#quick-start)
- [Supported models](#supported-models)
- [Core usage](#core-usage)
- [Events](#events)
- [Model setup](#model-setup)
- [Local development](#local-development)
- [Benchmarks](#benchmarks)
- [Commands](#commands)

## Install

```sh
npm install cue-cursor.js
```

## Quick start

```js
import { createCue } from 'cue-cursor.js';
import { moonshine } from 'cue-cursor.js/models/moonshine';

const cue = createCue({
  script: 'The words that should appear in the teleprompter.',
  model: moonshine(),
});

cue.addEventListener('positionchange', ({ detail }) => {
  highlightWord(detail.position);
});

// Call start() directly from a click or tap so the browser allows mic capture.
startButton.addEventListener('click', () => void cue.start());
stopButton.addEventListener('click', () => void cue.stop());
```

`positionchange` fires whenever speech or an explicit `seek()` moves the cursor.
`stop()` pauses listening without discarding the loaded model or script, so the
same instance can be started again.

## Supported models

Cue requires an explicit model adapter so unused runtimes stay out of your
bundle. Pick the adapter that fits your latency and hosting setup:

| Model                                       | Import                                     | Mode           | First download            | Hosting requirements      | Best for                        |
| ------------------------------------------- | ------------------------------------------ | -------------- | ------------------------- | ------------------------- | ------------------------------- |
| [TinyASR streaming](#tinyasr-streaming)     | `cue-cursor.js/models/tinyasr`             | Streaming      | ~35 MB (self-hosted)      | WASM SIMD + static assets | Compact download & multilingual |
| [Sherpa streaming](#sherpa-streaming)       | `cue-cursor.js/models/sherpa-streaming`    | Streaming      | ~193 MB (self-hosted)     | WASM SIMD + static assets | Lowest-CPU live tracking        |
| [Moonshine streaming](#moonshine-streaming) | `cue-cursor.js/models/moonshine-streaming` | Streaming      | Tiny or ~165 MB Small     | HTTPS + COOP/COEP headers | Streaming without staging bins  |
| [Moonshine (batch)](#moonshine-batch)       | `cue-cursor.js/models/moonshine`           | Sliding window | Tiny ONNX (CDN or hosted) | Plain HTTPS (no headers)  | Quickest setup / simple hosts   |

A combined `cue-cursor.js/models` export is also available, though direct
subpath imports keep other adapters out of your module graph.

## Core usage

### Prepare ahead of time

Call `prepare()` if you want to download and warm the model before the user
presses start:

```js
await cue.prepare();
```

A later `start()` then opens the microphone immediately without waiting for
model startup.

### Provide or replace a script

Pass plain text when creating Cue, or replace it later with `setScript()`
(stop listening first). Rich-text apps can supply explicit words with stable
keys that map back to rendered elements:

```js
cue.setScript([
  { text: 'Welcome', key: 'word-1' },
  { text: 'back.', key: 'word-2' },
]);
```

Use `cue.seek(index)` to jump to a specific word position explicitly.

### Cleanup and page lifecycle

Use `destroy()` for normal shutdown when you can wait for the model to dispose
cleanly:

```js
await cue.destroy();
```

Use `terminate()` in `pagehide` when the model worker must stop synchronously:

```js
window.addEventListener('pagehide', () => cue.terminate());
```

Termination permanently destroys that instance. If the page is restored from
the back/forward cache, create a new instance in `pageshow` before listening
again.

## Events

| Event                  | What it reports                                       |
| ---------------------- | ----------------------------------------------------- |
| `positionchange`       | Cursor movement caused by speech or `seek()`          |
| `statechange`          | Model preparation, listening, errors, and shutdown    |
| `capturechange`        | Microphone capture actually starting or stopping      |
| `speechactivitychange` | Transitions from Cue's audio gate                     |
| `transcript`           | Recognized text and its script-match observation      |
| `diagnostic`           | Privacy-safe runtime metadata and performance timings |

### Capture and speech activity

Requested listening and actual microphone capture are not always the same: the
model may still be preparing, or the page may have become hidden.

```js
cue.addEventListener('capturechange', ({ detail }) => {
  console.log('capturing:', detail.active);
});

cue.addEventListener('speechactivitychange', ({ detail, timeStamp }) => {
  console.log('speech activity:', detail.active, detail.position, timeStamp);
});
```

Speech activity is an estimate from Cue's audio gate, not a definitive voice
classification. Short transitions may need smoothing before being shown in a
review interface.

### Transcript matches

Each non-empty, non-duplicate transcript includes a neutral match observation:

```js
cue.addEventListener('transcript', ({ detail, timeStamp }) => {
  const { previousPosition, candidatePosition, position, outcome } = detail.match;
  console.log({
    timeStamp,
    previousPosition,
    candidatePosition,
    position,
    outcome,
  });
});
```

Outcomes:

- `moved`: the cursor moved to the matched position.
- `stationary`: the transcript matched the current position.
- `held`: speech matched slightly behind, so Cue held the cursor steady.
- `unmatched`: Cue found no confident script position.

`candidatePosition` is where the transcript matched; `position` is where Cue
left the cursor (they differ on `held`). When several passages score equally,
Cue prefers the match nearest the cursor, breaking ties forward.

For streaming results with a `lineId`, Cue matches up to 14 words across the
current line and recent finalized lines. A partial revision replaces the current
line for matching, while `transcript` events still report only the current
line's text. Seeking, replacing the script, or starting a new stream clears
this context.

### Reading-session timelines

Every event includes a monotonic `timeStamp` so applications can build
reading-session histories, overlays, or review tools. Cue deliberately does not
define what counts as a session, pause, mistake, or reread.

### Diagnostics

`diagnostic` events report model/runtime metadata and timings. They never
contain audio or recognized text.

```js
cue.addEventListener('diagnostic', ({ detail }) => {
  console.debug(detail);
});
```

## Model setup

### TinyASR streaming

Compact INT4 Zipformer streaming in a browser worker (~35 MB first download for
the English/Russian/Ukrainian pack + Silero VAD, Apache-2.0). Stage the pinned
model, WASM runtime, and worker into your app's static directory:

```sh
sh node_modules/cue-cursor.js/scripts/setup-tinyasr.sh "" public/tinyasr
```

```js
import { createCue } from 'cue-cursor.js';
import { tinyasrStreaming } from 'cue-cursor.js/models/tinyasr';

const cue = createCue({
  script: 'Start here and follow the words as you read.',
  model: tinyasrStreaming({ language: 'en', chunkMs: 40, workerUrl: '/tinyasr/worker.js' }),
});
cue.addEventListener('positionchange', ({ detail }) => highlightWord(detail.position));
startButton.onclick = () => cue.start();
stopButton.onclick = () => cue.stop();
```

Serve the entire staged directory from your app origin in a browser with WASM
SIMD (Relaxed SIMD is selected automatically where supported; no COOP/COEP
headers required). The worker downloads about 35 MB on first use, verifies
content hashes, and resumes interrupted parts if the page is hidden. Model and
WASM assets are excluded from the npm package; the setup script verifies pinned
SHA-256 checksums from [tinyasr](https://github.com/dkaraush/tinyasr) (pass a
local checkout directory as the first argument to install offline).

### Sherpa streaming

Low-latency English Zipformer streaming in a browser worker. Stage the pinned
model and worker into your app's static directory:

```sh
sh node_modules/cue-cursor.js/scripts/setup-sherpa.sh "" public/sherpa
```

```js
import { createCue } from 'cue-cursor.js';
import { sherpaStreaming } from 'cue-cursor.js/models/sherpa-streaming';

const cue = createCue({
  script: 'Start here and follow the words as you read.',
  model: sherpaStreaming({ chunkMs: 40, workerUrl: '/sherpa/worker.js' }),
});
cue.addEventListener('positionchange', ({ detail }) => highlightWord(detail.position));
startButton.onclick = () => cue.start();
stopButton.onclick = () => cue.stop();
```

Serve the entire staged directory from your app origin in a browser with WASM
SIMD. The worker downloads about 193 MB on first use and resumes interrupted
parts if the page is hidden. Cache the content-hashed model parts and serve the
worker, manifest, and runtime together. Model and WASM assets are excluded from
the npm package; the setup script verifies the pinned
[Sherpa release](https://github.com/k2-fsa/sherpa-onnx/releases/tag/v1.12.23)
(pass an existing archive as the first argument to install offline).

### Moonshine streaming

Streaming partial transcripts in a browser worker. Defaults to English Tiny;
pass `moonshineStreaming({ size: 'small' })` for English Small (~165 MB).
Requires HTTPS (or localhost) and cross-origin isolation headers, including in
production:

```http
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: require-corp
```

For Vite, add the included plugin and headers:

```js
import { defineConfig } from 'vite';
import { cueStreaming } from 'cue-cursor.js/vite';

const headers = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
};

export default defineConfig({
  plugins: [cueStreaming()],
  server: { headers },
  preview: { headers },
});
```

```js
import { createCue } from 'cue-cursor.js';
import { moonshineStreaming } from 'cue-cursor.js/models/moonshine-streaming';

const cue = createCue({
  script: 'Start here and follow the words as you read.',
  model: moonshineStreaming(),
});
cue.addEventListener('positionchange', ({ detail }) => highlightWord(detail.position));
startButton.onclick = () => cue.start();
stopButton.onclick = () => cue.stop();
```

First preparation downloads model files from the Moonshine catalog (or from a
URL map passed via `modelFiles` for self-hosting). The stream accepts mono
16 kHz audio by default and requests updates every 0.5 seconds.

### Moonshine (batch)

```js
import { moonshine } from 'cue-cursor.js/models/moonshine';
```

Loads its pinned Transformers.js runtime as a separate, lazy browser asset.
The ONNX Runtime WASM binary is fetched from the pinned Transformers.js CDN by
default. For self-hosting, pass `runtimeUrl`, `modelBaseUrl`, `wasmBaseUrl`,
and `wasmPaths`; the adapter does not assume any hosting provider or proxy.

## Local development

The included demo is a minimal development example with no deployment setup,
service worker, or analytics.

```sh
npm install
npm run dev
```

Open the URL printed by Vite, load the sample script, and select **Start
listening**. The first start downloads and warms the default Moonshine model.

### Testing TinyASR and Sherpa in the demo

Run `npm run setup:tinyasr` (~35 MB into ignored `demo/public/tinyasr/`) or
`npm run setup:sherpa` (167 MB compressed into ignored `demo/public/sherpa/`)
once on macOS or Linux. Both require a browser with WASM SIMD.

Run `npm run dev` and pick a model from the selector (or append `?model=tinyasr`
or `?sherpa=40` to the demo URL). Changing the selection reloads the demo and
keeps your script in session storage (stop listening before switching).

Audio per decode measures how much audio arrived since the last recognition
pass, and inference measures worker processing time for that chunk; neither
measures word-to-cursor latency.

## Benchmarks

A local benchmark suite lives in `benchmarks/` (excluded from the published npm
package) for comparing Cue's model adapters end to end through the real browser
pipeline (`AudioWorklet`, Web Workers, adapter framing, and Cue's `Matcher`):

```sh
npm run bench:audio                        # macOS: synthesize 16 kHz mono WAV from benchmarks/scripts/default.txt
npm run bench                              # run staged models headlessly in Chrome and print a table
npm run bench -- tinyasr-40 sherpa-40      # benchmark specific models (see --list)
npm run bench:ui                           # optional interactive browser harness (live mic or mobile testing)
```

Both commands reuse staged assets from `demo/public/`, enable COOP/COEP headers
for Moonshine streaming, and replay synthetic fixtures from the ignored
`benchmarks/fixtures/` directory (or any file passed via `--fixture`) at 1× real
time.

### Reference run

Measured on a 14-core Apple M4 Max in headless Chrome replaying the 246-word
`benchmarks/scripts/default.txt` synthesized via macOS `say` at 165 WPM
(91.7 s clip) via:

```sh
npm run bench -- tinyasr-40 sherpa-40 moonshine-stream-tiny-500 moonshine-stream-small-250 moonshine-batch
```

| Model                              | Coverage | Infer p50 / p90 | Speech gap p50 / p90 / max | Stalls > 2 s | Step p50 / p90 / max | Jumps > 5 | Backward | Unmatched |
| ---------------------------------- | -------: | --------------: | -------------------------: | -----------: | -------------------: | --------: | -------: | --------: |
| TinyASR · 40 ms                    |     100% |    146 / 227 ms |        369 / 678 / 1274 ms |            0 |            1 / 2 / 3 |         0 |        0 |         1 |
| Sherpa Zipformer · 40 ms           |     100% |      51 / 53 ms |        321 / 641 / 1056 ms |            0 |            1 / 2 / 3 |         0 |        0 |         5 |
| Moonshine Tiny streaming · 500 ms  |     100% |      43 / 66 ms |       516 / 1017 / 2246 ms |            2 |           2 / 3 / 11 |         1 |        0 |         3 |
| Moonshine Small streaming · 250 ms |     100% |    112 / 149 ms |        279 / 712 / 3070 ms |            1 |            1 / 2 / 7 |         1 |        0 |        11 |
| Moonshine Tiny · batch             |     100% |    122 / 135 ms |        318 / 913 / 4969 ms |            2 |           1 / 3 / 12 |         3 |        1 |        22 |

**Reading the metrics:** _Speech gap_ measures time between cursor advances
while speech is active (so _Stalls > 2 s_ captures noticeable pauses in
tracking); _Step_ is words advanced per cursor move (_Jumps > 5_ and _Backward_
flag abrupt catch-ups or reversals); _Infer_ is worker decode time per emitted
transcript, not end-to-end word latency. Synthetic TTS speech is cleaner than
live room audio, and each adapter shapes its model's output for Cue differently,
so treat these numbers as a controlled comparison of Cue's shipped adapters
rather than standalone ASR benchmarks.

## Commands

```sh
npm test              # unit tests
npm run bench         # headless CLI benchmark comparison table
npm run bench:ui      # interactive browser benchmark harness
npm run bench:audio   # synthesize local TTS fixture (macOS)
npm run build         # build and validate package output
npm run size          # report raw, gzip, and Brotli sizes
npm run package:check # run release checks and inspect package contents
```
