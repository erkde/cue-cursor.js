// Classic worker for the Emscripten globals in the pinned browser bundle.
let recognizer;
let stream;
let previous;
let lineId = 0;
let audioMs = 0;

// Every MEMFS entry from the preloaded package holds a subarray view into the
// same 191 MiB ArrayBuffer; unlinking all of them lets GC reclaim it after init.
const PACKAGE_FILES = [
  '/encoder.onnx',
  '/decoder.onnx',
  '/joiner.onnx',
  '/tokens.txt',
  '/README.md',
  '/.gitignore',
];

function fail(error) {
  self.postMessage({ error: String(error?.message ?? error) });
}

self.Module = {
  locateFile: (file) => new URL(file, self.location.href).href,
  onAbort: fail,
  onRuntimeInitialized() {
    try {
      recognizer = self.createOnlineRecognizer(self.Module);
      for (const file of PACKAGE_FILES) {
        try {
          self.Module.FS_unlink?.(file);
        } catch {
          // Ignore missing files if a different Sherpa bundle layout is used.
        }
      }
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
      const response = await self.fetch(file, integrity ? { integrity } : undefined);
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

function compileWasm() {
  const wasm = self.WebAssembly;
  if (!wasm) return null;
  return download('./sherpa-onnx-wasm-main-asr.wasm', async (response) => {
    if (
      typeof wasm.compileStreaming === 'function' &&
      response.headers?.get('content-type')?.includes('application/wasm')
    ) {
      return await wasm.compileStreaming(response);
    }
    return await wasm.compile(await response.arrayBuffer());
  });
}

async function readPart(response, file, bytes, start, size, onChunk) {
  if (!response.body?.getReader) {
    const part = new Uint8Array(await response.arrayBuffer());
    if (part.length !== size) throw new Error('Incomplete Sherpa model part: ' + file);
    bytes.set(part, start);
    onChunk(size, true);
    return;
  }
  const reader = response.body.getReader();
  let written = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (written + value.byteLength > size) {
        throw new Error('Incomplete Sherpa model part: ' + file);
      }
      bytes.set(value, start + written);
      written += value.byteLength;
      onChunk(value.byteLength);
    }
    if (written !== size) throw new Error('Incomplete Sherpa model part: ' + file);
  } catch (error) {
    onChunk(-written);
    await reader.cancel().catch(() => {});
    throw error;
  }
}

async function downloadModel(parts, totalBytes) {
  const bytes = new Uint8Array(totalBytes);
  let loadedBytes = 0;
  let lastReportedBytes = -1;
  let lastProgressAt = 0;
  let next = 0;
  let offset = 0;

  function reportProgress(force = false) {
    if (loadedBytes === lastReportedBytes) return;
    const now = Date.now();
    if (!force && now - lastProgressAt < 100) return;
    lastProgressAt = now;
    lastReportedBytes = loadedBytes;
    self.postMessage({
      progress: { phase: 'download', file: 'English Zipformer', loadedBytes, totalBytes },
    });
  }

  // Reserve each destination before awaiting I/O. Responses can arrive in any order.
  async function fetchNext() {
    while (next < parts.length) {
      const { file, size, integrity } = parts[next++];
      const start = offset;
      offset += size;
      await download(
        file,
        (response) =>
          readPart(response, file, bytes, start, size, (delta, force = false) => {
            loadedBytes += delta;
            if (delta > 0) reportProgress(force);
          }),
        integrity,
      );
      reportProgress(true);
    }
  }

  await Promise.all([fetchNext(), fetchNext(), fetchNext()]);
  if (loadedBytes !== totalBytes) throw new Error('Incomplete Sherpa model');
  return bytes;
}

function startRuntime(bytes, wasmModule) {
  self.Module.getPreloadedPackage = () => bytes.buffer;
  if (wasmModule) {
    const wasm = self.WebAssembly;
    self.Module.instantiateWasm = (info, receiveInstance) => {
      delete self.Module.instantiateWasm;
      wasm.instantiate(wasmModule, info).then(receiveInstance, fail);
      return {};
    };
  }
  self.postMessage({ progress: { phase: 'warmup' } });
  try {
    self.importScripts('./sherpa-onnx-asr.js', './sherpa-onnx-wasm-main-asr.js');
  } finally {
    delete self.Module.getPreloadedPackage;
  }
}

async function load() {
  const wasmPromise = compileWasm();
  wasmPromise?.catch(() => {});
  const { parts, totalBytes } = await download('./manifest.json', (response) => response.json());
  const [wasmModule, bytes] = await Promise.all([wasmPromise, downloadModel(parts, totalBytes)]);
  if (resume) await resume.wait;
  startRuntime(bytes, wasmModule);
}
load().catch(fail);
