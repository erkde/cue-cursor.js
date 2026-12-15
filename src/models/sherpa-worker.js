// Classic worker for the Emscripten globals in the pinned browser bundle.
let recognizer;
let stream;
let previous;
let lineId = 0;
let audioMs = 0;

function fail(error) {
  self.postMessage({ error: String(error?.message ?? error) });
}

self.Module = {
  locateFile: (file) => new URL(file, self.location.href).href,
  onAbort: fail,
  onRuntimeInitialized() {
    try {
      recognizer = self.createOnlineRecognizer(self.Module);
      self.postMessage({ ready: true });
    } catch (error) {
      fail(error);
    }
  },
};
self.onunhandledrejection = (event) => fail(event.reason);
self.onmessage = ({ data }) => {
  try {
    if (data.type === 'stop') {
      stream?.free();
      stream = null;
      return;
    }
    if (data.type === 'start') {
      stream = recognizer.createStream();
      previous = '';
      audioMs = 0;
      lineId++;
      return;
    }
    const started = performance.now();
    stream.acceptWaveform(16000, data.samples);
    audioMs += data.samples.length / 16;
    if (!recognizer.isReady(stream)) return;
    do {
      recognizer.decode(stream);
    } while (recognizer.isReady(stream));
    const text = recognizer.getResult(stream).text.trim();
    const isFinal = recognizer.isEndpoint(stream);
    const inferenceMs = performance.now() - started;
    self.postMessage({
      id: data.id,
      audioMs,
      inferenceMs,
      result:
        text && (text !== previous || isFinal)
          ? { text, lineId: String(lineId), isFinal, audioMs, inferenceMs }
          : null,
    });
    audioMs = 0;
    previous = text;
    if (isFinal) {
      recognizer.reset(stream);
      previous = '';
      lineId++;
    }
  } catch (error) {
    fail(error);
  }
};

// Preload the parts into one Emscripten data buffer without keeping a
// second full copy in memory. Each part fits the Workers static asset limit.
async function load() {
  const manifestResponse = await self.fetch('./manifest.json');
  if (!manifestResponse.ok) throw new Error('Could not load the Sherpa model manifest');
  const { parts, totalBytes } = await manifestResponse.json();
  const bytes = new Uint8Array(totalBytes);
  let loadedBytes = 0;
  for (const { file, size, integrity } of parts) {
    const response = await self.fetch(file, { integrity });
    if (!response.ok) throw new Error('Could not load ' + file);
    const part = new Uint8Array(await response.arrayBuffer());
    if (part.length !== size) throw new Error('Incomplete Sherpa model part: ' + file);
    bytes.set(part, loadedBytes);
    loadedBytes += size;
    self.postMessage({
      progress: { phase: 'download', file: 'English Zipformer', loadedBytes, totalBytes },
    });
  }
  if (loadedBytes !== totalBytes) throw new Error('Incomplete Sherpa model');
  self.Module.getPreloadedPackage = () => bytes.buffer;
  self.postMessage({ progress: { phase: 'warmup' } });
  try {
    self.importScripts('./sherpa-onnx-asr.js', './sherpa-onnx-wasm-main-asr.js');
  } finally {
    delete self.Module.getPreloadedPackage;
  }
}
load().catch(fail);
