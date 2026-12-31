// The worker and versioned model files are installed by scripts/setup-tinyasr.sh.
export function tinyasrStreaming({
  language = 'en',
  chunkMs = 40,
  workerUrl = '/tinyasr/worker.js',
  onPass,
} = {}) {
  if (![20, 40, 80, 128].includes(chunkMs))
    throw new RangeError('Unsupported TinyASR audio chunk size');
  let worker;
  let callbacks;
  let id = 0;
  let ready = false;
  let loading = null;
  let rejectLoad;
  let failure;

  function syncVisibility() {
    worker?.postMessage({ type: 'visibility', hidden: globalThis.document?.hidden === true });
  }

  function terminate() {
    globalThis.document?.removeEventListener('visibilitychange', syncVisibility);
    worker?.terminate();
    worker = null;
    callbacks = null;
    ready = false;
    loading = null;
    rejectLoad?.(new Error('TinyASR loading cancelled'));
    rejectLoad = null;
  }

  return {
    input: { mode: 'streaming', sampleRate: 16000, chunkMs },
    prepare({ onProgress } = {}) {
      if (ready && worker) return Promise.resolve();
      if (loading) return loading;
      onProgress?.({ phase: 'download', file: 'TinyASR (~35 MB)' });
      failure = null;
      let current;
      try {
        current = new Worker(workerUrl);
      } catch (error) {
        return Promise.reject(error);
      }
      loading = new Promise((resolve, reject) => {
        rejectLoad = reject;
        worker = current;
        globalThis.document?.addEventListener('visibilitychange', syncVisibility);
        if (globalThis.document?.hidden) syncVisibility();
        function fail(message) {
          if (worker !== current) return;
          failure = new Error(message);
          const onError = callbacks?.onError;
          reject(failure);
          terminate();
          onError?.(failure);
        }
        current.onerror = (event) => fail(event.message || 'TinyASR worker failed.');
        current.onmessage = ({ data }) => {
          if (worker !== current) return;
          if (data.error) return fail(data.error);
          if (data.progress) return onProgress?.(data.progress);
          if (data.ready) {
            globalThis.document?.removeEventListener('visibilitychange', syncVisibility);
            ready = true;
            loading = null;
            rejectLoad = null;
            resolve();
          } else if (callbacks && data.id === id) {
            onPass?.(data);
            if (data.result) callbacks.onResult?.(data.result);
          }
        };
      });
      return loading;
    },
    async startStream(options) {
      if (!worker || !ready) throw failure ?? new Error('Prepare TinyASR first.');
      if (callbacks) return;
      callbacks = options ?? {};
      id++;
      worker.postMessage({ type: 'start', language });
    },
    addAudio(samples) {
      if (!callbacks) return;
      // Callers may reuse their audio buffers after addAudio returns.
      worker.postMessage({ id, samples });
    },
    async stopStream() {
      callbacks = null;
      worker?.postMessage({ type: 'stop' });
    },
    async dispose() {
      terminate();
    },
    terminate,
  };
}
