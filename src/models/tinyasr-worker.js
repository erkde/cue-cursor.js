// Classic worker for TinyASR WebAssembly SIMD streaming recognition.
const BEAM = 1;
const LOW_CPU = 0;

let wasm;
let memory;
let modelsPtr = 0;
let sessionPtr = 0;
let defaultLanguage = 'en';
let committed = [];
let openWords = [];
let tailWords = [];
let previous = '';
let lineId = 0;
let audioMs = 0;

function fail(error) {
  self.postMessage({ error: String(error?.message ?? error) });
}

function memBytes() {
  return new Uint8Array(memory.buffer);
}

function readCString(ptr) {
  if (!ptr) return '';
  const view = memBytes();
  let end = ptr;
  while (view[end]) end += 1;
  return new TextDecoder().decode(view.subarray(ptr, end));
}

function allocBytes(data) {
  const ptr = wasm.tinyasr_alloc(data.length);
  memBytes().set(data, ptr);
  return [ptr, data.length];
}

function allocCString(text) {
  return allocBytes(new TextEncoder().encode(text + '\0'));
}

function freeBytes([ptr, length]) {
  wasm.tinyasr_dealloc(ptr, length);
}

function formatWords(words) {
  if (!Array.isArray(words) || !words.length) return '';
  let out = '';
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i];
    if (!word || !word.text) continue;
    if (out && !word.join) out += ' ';
    out += word.text;
  }
  return out.trim();
}

function closeSession() {
  if (!sessionPtr) return;
  wasm.tinyasr_session_free(sessionPtr);
  sessionPtr = 0;
}

function openSession(language) {
  closeSession();
  const lang = allocCString(language || defaultLanguage);
  const errPtr = wasm.tinyasr_alloc(512);
  memBytes()[errPtr] = 0;
  try {
    sessionPtr = wasm.tinyasr_session_new(
      modelsPtr,
      lang[0],
      wasm.tinyasr_clock(),
      BEAM,
      LOW_CPU,
      errPtr,
      512,
    );
    if (!sessionPtr) {
      throw new Error(readCString(errPtr) || 'Could not start TinyASR session.');
    }
  } finally {
    freeBytes(lang);
    wasm.tinyasr_dealloc(errPtr, 512);
  }
}

function pushSamples(samples) {
  const byteLength = samples.length * 4;
  const ptr = wasm.tinyasr_alloc(byteLength);
  new Float32Array(memory.buffer, ptr, samples.length).set(samples);
  try {
    const jsonPtr = wasm.tinyasr_session_push(sessionPtr, ptr, samples.length);
    return JSON.parse(readCString(jsonPtr) || '[]');
  } finally {
    wasm.tinyasr_dealloc(ptr, byteLength);
  }
}

self.onunhandledrejection = (event) => fail(event.reason);

self.onmessage = ({ data }) => {
  try {
    if (data.type === 'visibility') return setHidden(data.hidden);
    if (data.type === 'stop') {
      closeSession();
      return;
    }
    if (data.type === 'start') {
      openSession(data.language);
      committed = [];
      openWords = [];
      tailWords = [];
      previous = '';
      audioMs = 0;
      lineId += 1;
      return;
    }
    if (!sessionPtr) return;

    const started = performance.now();
    audioMs += data.samples.length / 16;
    const events = pushSamples(data.samples);
    const inferenceMs = performance.now() - started;
    if (!events.length) return;

    let isFinal = false;
    for (const event of events) {
      if (event.type === 'commit') {
        committed.push(...(event.words ?? []));
        if (committed.length > 24) committed = committed.slice(-24);
        openWords = [];
        tailWords = [];
        isFinal = true;
      } else if (event.type === 'replace') {
        committed = (event.words ?? []).slice(-24);
        openWords = [];
        tailWords = [];
        isFinal = true;
      } else if (event.type === 'partial') {
        openWords = event.open ?? [];
        tailWords = event.tail ?? [];
        isFinal = false;
      }
    }

    const recent = [...committed, ...openWords, ...tailWords].slice(-18);
    const text = formatWords(recent);
    const changed = Boolean(text && (text !== previous || isFinal));
    self.postMessage({
      id: data.id,
      audioMs,
      inferenceMs,
      result: changed
        ? {
            text,
            lineId: String(lineId),
            isFinal,
            audioMs,
            inferenceMs,
          }
        : null,
    });
    if (changed) {
      previous = text;
      audioMs = 0;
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
      attempt += 1;
    }
  }
}

async function readPart(response, file, bytes, start, size, onChunk) {
  if (!response.body?.getReader) {
    const part = new Uint8Array(await response.arrayBuffer());
    if (part.length !== size) throw new Error('Incomplete TinyASR model part: ' + file);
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
        throw new Error('Incomplete TinyASR model part: ' + file);
      }
      bytes.set(value, start + written);
      written += value.byteLength;
      onChunk(value.byteLength);
    }
    if (written !== size) throw new Error('Incomplete TinyASR model part: ' + file);
  } catch (error) {
    onChunk(-written);
    await reader.cancel().catch(() => {});
    throw error;
  }
}

async function gunzipIfNeeded(bytes) {
  if (bytes.length < 2 || bytes[0] !== 0x1f || bytes[1] !== 0x8b) return bytes;
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function compileWasm(wasmEntries) {
  const candidates = [wasmEntries?.relaxed, wasmEntries?.baseline].filter(Boolean);
  for (const entry of candidates) {
    const buffer = await download(
      entry.file,
      (response) => response.arrayBuffer(),
      entry.integrity,
    );
    if (self.WebAssembly.validate(buffer)) {
      return await self.WebAssembly.compile(buffer);
    }
  }
  throw new Error('This browser does not support TinyASR WebAssembly SIMD.');
}

async function downloadAssets(manifest) {
  const modelBytes = new Uint8Array(manifest.totalBytes);
  const vadBytes = new Uint8Array(manifest.vad.size);
  const totalBytes = manifest.totalBytes + manifest.vad.size;
  let loadedBytes = 0;
  let lastReportedBytes = -1;
  let lastProgressAt = 0;

  function reportProgress(force = false) {
    if (loadedBytes === lastReportedBytes) return;
    const now = Date.now();
    if (!force && now - lastProgressAt < 100) return;
    lastProgressAt = now;
    lastReportedBytes = loadedBytes;
    self.postMessage({
      progress: { phase: 'download', file: 'TinyASR', loadedBytes, totalBytes },
    });
  }

  const tasks = [];
  let offset = 0;
  for (const part of manifest.parts) {
    const start = offset;
    offset += part.size;
    tasks.push({ ...part, target: modelBytes, start });
  }
  tasks.push({ ...manifest.vad, target: vadBytes, start: 0 });

  let next = 0;
  async function fetchNext() {
    while (next < tasks.length) {
      const task = tasks[next++];
      await download(
        task.file,
        (response) =>
          readPart(response, task.file, task.target, task.start, task.size, (delta, force) => {
            loadedBytes += delta;
            if (delta > 0) reportProgress(force);
          }),
        task.integrity,
      );
      reportProgress(true);
    }
  }

  await Promise.all([fetchNext(), fetchNext(), fetchNext()]);
  if (loadedBytes !== totalBytes) throw new Error('Incomplete TinyASR assets');
  return { modelBytes, vadBytes };
}

async function load() {
  const manifest = await download('./manifest.json', (response) => response.json());
  if (manifest.language) defaultLanguage = manifest.language;
  const [wasmModule, { modelBytes, vadBytes }] = await Promise.all([
    compileWasm(manifest.wasm),
    downloadAssets(manifest),
  ]);
  if (resume) await resume.wait;

  self.postMessage({ progress: { phase: 'warmup' } });
  const [modelRaw, vadRaw] = await Promise.all([
    gunzipIfNeeded(modelBytes),
    gunzipIfNeeded(vadBytes),
  ]);

  const instance = await self.WebAssembly.instantiate(wasmModule, {
    env: { now: () => performance.now() / 1000 },
  });
  wasm = instance.exports;
  memory = wasm.memory;

  const modelAlloc = allocBytes(modelRaw);
  const vadAlloc = allocBytes(vadRaw);
  const errPtr = wasm.tinyasr_alloc(256);
  memBytes()[errPtr] = 0;
  try {
    modelsPtr = wasm.tinyasr_load(
      modelAlloc[0],
      modelAlloc[1],
      vadAlloc[0],
      vadAlloc[1],
      errPtr,
      256,
    );
    if (!modelsPtr) {
      throw new Error(readCString(errPtr) || 'Could not load TinyASR model.');
    }
  } finally {
    freeBytes(modelAlloc);
    freeBytes(vadAlloc);
    wasm.tinyasr_dealloc(errPtr, 256);
  }

  self.postMessage({ ready: true });
}

load().catch(fail);
