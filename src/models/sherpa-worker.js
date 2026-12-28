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
    if (data.type === 'visibility') return setHidden(data.hidden);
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

// Keep completed parts in place when a connection drops. A hidden page may
// suspend the worker, so do not consume the retry budget until it returns.
let resume;
function setHidden(hidden) {
  if (hidden && !resume) {
    let resolve;
    const wait = new Promise((done) => {
      resolve = done;
    });
    resume = { wait, resolve };
  } else if (!hidden && resume) {
    resume.resolve();
    resume = null;
  }
}

async function download(file, read, integrity) {
  let attempt = 0;
  while (true) {
    if (resume) await resume.wait;
    let status;
    try {
      const response = await self.fetch(file, { integrity });
      status = response.status;
      if (!response.ok) throw new Error('HTTP ' + status);
      return await read(response);
    } catch (error) {
      if (status >= 400 && status < 500 && status !== 408 && status !== 429) throw error;
      if (resume) continue;
      if (attempt >= 2)
        throw new Error(
          'Could not download ' + file + '. Check your connection and press Start to retry.',
        );
      await new Promise((done) => {
        setTimeout(done, 1000 * 2 ** attempt);
      });
      attempt++;
    }
  }
}

async function load() {
  const { parts, totalBytes } = await download('./manifest.json', (response) => response.json());
  const bytes = new Uint8Array(totalBytes);
  let loadedBytes = 0;
  let next = 0;
  let offset = 0;
  // Reserve each destination before awaiting I/O. Responses can arrive in any order.
  async function fetchParts() {
    while (next < parts.length) {
      const { file, size, integrity } = parts[next++];
      const start = offset;
      offset += size;
      await download(
        file,
        async (response) => {
          const part = new Uint8Array(await response.arrayBuffer());
          if (part.length !== size) throw new Error('Incomplete Sherpa model part: ' + file);
          bytes.set(part, start);
        },
        integrity,
      );
      loadedBytes += size;
      self.postMessage({
        progress: { phase: 'download', file: 'English Zipformer', loadedBytes, totalBytes },
      });
    }
  }
  await Promise.all([fetchParts(), fetchParts(), fetchParts()]);
  if (loadedBytes !== totalBytes) throw new Error('Incomplete Sherpa model');
  if (resume) await resume.wait;
  self.Module.getPreloadedPackage = () => bytes.buffer;
  self.postMessage({ progress: { phase: 'warmup' } });
  try {
    self.importScripts('./sherpa-onnx-asr.js', './sherpa-onnx-wasm-main-asr.js');
  } finally {
    delete self.Module.getPreloadedPackage;
  }
}
load().catch(fail);
