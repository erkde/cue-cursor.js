# cue-cursor.js

A browser library for building voice-following teleprompters.

Cue listens to microphone audio, matches recognized speech against a script,
and reports the current word. The application remains responsible for rendering
the script and deciding how to present or review a reading.

## Install

```sh
npm install cue-cursor.js
```

## Create a cursor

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
```

`positionchange` reports the script position whenever speech or an explicit
`seek()` moves the cursor. Cue includes model adapters for
[Sherpa streaming](#sherpa-streaming), [Moonshine streaming](#moonshine-streaming),
and [Moonshine](#moonshine-model).

## Start and stop listening

Call `start()` directly from a click or tap. Browsers generally require a user
gesture before they allow microphone capture.

```js
startButton.addEventListener('click', () => void cue.start());
stopButton.addEventListener('click', () => void cue.stop());
```

`stop()` pauses listening without discarding the model or script. The same Cue
instance can be started again.

### Prepare ahead of time

Call `prepare()` when the application should load and warm the model ahead of time:

```js
await cue.prepare();
```

A later call to `start()` will then request microphone access and begin listening
without waiting for model preparation.

## Provide a script

Pass plain text when creating Cue, or replace it later with `setScript()`.
Stop listening before replacing the script.

Rich-text applications can provide explicit words with stable keys that map
back to rendered elements:

```js
cue.setScript([
  { text: 'Welcome', key: 'word-1' },
  { text: 'back.', key: 'word-2' },
]);
```

## Events

| Event                  | What it reports                                       |
| ---------------------- | ----------------------------------------------------- |
| `capturechange`        | Microphone capture actually starting or stopping      |
| `diagnostic`           | Privacy-safe runtime metadata and performance timings |
| `positionchange`       | Cursor movement caused by speech or `seek()`          |
| `speechactivitychange` | Transitions from Cue's audio gate                     |
| `statechange`          | Model preparation, listening, errors, and shutdown    |
| `transcript`           | Recognized text and its script-match observation      |

### Capture and speech activity

Requested listening and actual microphone capture are not always the same. The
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

The outcomes are:

- `moved`: the cursor moved to the matched position.
- `stationary`: the transcript matched the current position.
- `held`: speech matched slightly behind, but Cue held the cursor steady.
- `unmatched`: Cue found no confident script position.

`candidatePosition` is where the transcript matched. `position` is where Cue
actually left the cursor. They differ for a `held` result.

When several passages score equally, Cue prefers the match nearest the cursor.
If two matches are equally close, it prefers the one ahead.

For streaming results with a `lineId`, Cue matches up to 14 words across the
current line and recent finalized lines. A partial revision replaces the current
line for matching. Transcript events still contain only the current line's text.
Seeking, replacing the script, or starting a new stream clears this context.

### Reading-session timelines

Every browser event includes a monotonic `timeStamp`. Applications can combine
those timestamps into reading-session histories, overlays, or review tools.

Cue deliberately does not decide what constitutes a session, pause, mistake,
or reread. For example, an application may treat each capture period as a new
session, or combine several capture periods into one review.

### Diagnostics

Diagnostics contain model/runtime metadata and timings. They never contain
audio or recognized text.

```js
cue.addEventListener('diagnostic', ({ detail }) => {
  console.debug(detail);
});
```

## Cleanup and page lifecycle

### Normal shutdown

Use `destroy()` when the application can wait for the model to dispose cleanly:

```js
await cue.destroy();
```

### Leaving the page

Use `terminate()` when a `pagehide` handler must stop the model worker
synchronously:

```js
window.addEventListener('pagehide', () => cue.terminate());
```

Termination permanently destroys that Cue instance. If the page is restored
from the back/forward cache, create a new instance during `pageshow` before
listening again.

## Sherpa streaming

Use the Sherpa streaming adapter for low-latency browser recognition with the
English Zipformer model. For an installed package, run the setup script from
your app root to stage the model and worker in a static directory:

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

Serve the entire directory on the app origin in a browser with WASM SIMD. The
worker downloads about 193 MiB on first use and resumes interrupted parts if the
page is hidden. Cache the content-hashed model parts and serve the worker,
manifest, and runtime together. The model and WASM are excluded from the npm
package. The setup script verifies the pinned
[Sherpa release](https://github.com/k2-fsa/sherpa-onnx/releases/tag/v1.12.23).
Pass an existing archive as the first argument to install offline.

## Moonshine streaming

Use the streaming adapter to follow partial transcripts in a browser worker.
Moonshine defaults to English Tiny. Use `moonshineStreaming({ size: 'small' })`
for English Small (about 165 MB of model files). Use HTTPS or localhost for microphone capture. Serve your page
with the following response headers, including in production:

```http
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: require-corp
```

For Vite, add the included worker and WASM plugin to your app's configuration.
The headers below also enable cross-origin isolation during development and preview.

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

The first preparation downloads model files from the Moonshine catalog. You can
supply a URL map with `modelFiles` for self-hosting. The stream accepts mono
16 kHz audio by default and requests updates every 0.5 seconds.

## Moonshine model

Importing the adapter directly keeps the model boundary explicit:

```js
import { moonshine } from 'cue-cursor.js/models/moonshine';
```

The shorter `cue-cursor.js/models` export is also available. A direct import
ensures future built-in models cannot enter the same module graph accidentally.

### Runtime assets

Moonshine loads its pinned Transformers.js runtime as a separate, lazy browser
asset. The ONNX Runtime WASM binary remains an external download and uses the
pinned Transformers.js CDN location by default.

For self-hosting, the adapter accepts `runtimeUrl`, `modelBaseUrl`,
`wasmBaseUrl`, and `wasmPaths`. It does not assume a hosting provider or proxy.

## Local development

The included demo is a development harness. It has no Cloudflare configuration,
service worker, analytics, or deployment setup.

```sh
npm install
npm run dev
```

Open the URL printed by Vite, load the sample script, and select **Start
listening**. The first start downloads and warms the default Moonshine model.

### Testing Sherpa in the library demo

Run `npm run setup:sherpa` once on macOS or Linux to download and verify
the English Zipformer WASM bundle (167 MiB compressed). The extracted assets
stay in the ignored `demo/public/sherpa/` directory. Use a browser with WASM SIMD.

Run `npm run dev` and append `?sherpa=40` to the demo URL, or use the model
selector to compare 20, 40, 80 and 128 ms chunks. Changing the selection reloads
the demo and keeps your script in session storage. Stop listening before switching.

Audio per decode measures how much audio arrived since the last recognition
pass. Inference measures worker processing time for the triggering chunk.
Neither measures word-to-cursor latency. This model typically decodes every
320 ms after startup.

## Commands

```sh
npm test              # unit tests
npm run build         # build and validate package output
npm run size          # report raw, gzip, and Brotli sizes
npm run package:check # run release checks and inspect package contents
```
