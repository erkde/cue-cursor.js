// The worker and versioned model files are installed by scripts/setup-sherpa.sh.
export function sherpaStreaming({ chunkMs = 40, workerUrl = '/sherpa/worker.js', onPass } = {}) {
  if (![20, 40, 80, 128].includes(chunkMs))
    throw new RangeError('Unsupported Sherpa audio chunk size');
  let worker;
  let callbacks;
  let id = 0;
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
    rejectLoad?.(new Error('Sherpa loading cancelled'));
    rejectLoad = null;
  }

  return {
    input: { mode: 'streaming', sampleRate: 16000, chunkMs },
    prepare({ onProgress } = {}) {
      if (worker) throw new Error('Sherpa worker is already running');
      onProgress?.({ phase: 'download', file: 'English Zipformer (193 MiB)' });
      failure = null;
      return new Promise((resolve, reject) => {
        const current = new Worker(workerUrl);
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
        current.onerror = (event) => fail(event.message || 'Sherpa worker failed.');
        current.onmessage = ({ data }) => {
          if (worker !== current) return;
          if (data.error) return fail(data.error);
          if (data.progress) return onProgress?.(data.progress);
          if (data.ready) {
            globalThis.document?.removeEventListener('visibilitychange', syncVisibility);
            rejectLoad = null;
            resolve();
          } else if (callbacks && data.id === id) {
            onPass?.(data);
            if (data.result) callbacks.onResult?.(data.result);
          }
        };
      });
    },
    async startStream(options) {
      if (!worker) throw failure ?? new Error('Prepare Sherpa first.');
      if (callbacks) return;
      callbacks = options ?? {};
      id++;
      worker.postMessage({ type: 'start' });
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
