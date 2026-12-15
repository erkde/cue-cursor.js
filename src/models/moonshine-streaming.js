import { ModelArch, SttWorkerHost, sttWorkerSupported } from '@moonshine-ai/moonshine-wasm';

const RUNTIME_VERSION = '0.1.6';

const DEFAULT_OPTIONS = Object.freeze({
  language: 'en',
  sampleRate: 16_000,
  updateInterval: 0.5,
  includeSpelling: false,
  reportPassMetrics: false,
  requireCrossOriginIsolation: true,
});

class DetailEvent extends Event {
  constructor(type, detail) {
    super(type);
    this.detail = detail;
  }
}

class MoonshineStreamingModel extends EventTarget {
  constructor(options) {
    super();
    this.options = { ...DEFAULT_OPTIONS, ...options };
    const size = options.size ?? 'tiny';
    if (size !== 'tiny' && size !== 'small')
      throw new RangeError('Expected Moonshine size tiny or small');
    this.transcriberId = `moonshine-streaming-${size}`;
    this.modelArch = size === 'small' ? ModelArch.SmallStreaming : ModelArch.TinyStreaming;
    this.input = Object.freeze({
      mode: 'streaming',
      sampleRate: this.options.sampleRate,
    });
    this.host = null;
    this.prepared = false;
    this.streamId = null;
    this.nextStreamId = 1;
    this.onResult = null;
    this.onError = null;
    this.lastPassMs = 0;
  }

  emitDiagnostic(detail) {
    this.dispatchEvent(new DetailEvent('diagnostic', Object.freeze(detail)));
  }

  assertEnvironment() {
    if (!sttWorkerSupported()) {
      throw new Error('Moonshine streaming requires browser Web Worker support.');
    }
    if (this.options.requireCrossOriginIsolation && globalThis.crossOriginIsolated !== true) {
      throw new Error(
        'Moonshine streaming requires a cross-origin-isolated page. Send Cross-Origin-Opener-Policy: same-origin and Cross-Origin-Embedder-Policy: require-corp.',
      );
    }
  }

  async prepare({ onProgress } = {}) {
    if (this.prepared) return;
    this.assertEnvironment();

    const startedAt = performance.now();
    // An empty base URL lets the bundled WASM loader use Vite's emitted asset
    // URL. Explicit URLs are forwarded for apps that self-host the runtime.
    const host = new SttWorkerHost(this.options.wasmBaseUrl ?? '');
    this.host = host;
    host.onProgress = (_transcriberId, loaded, total, file) => {
      onProgress?.({
        phase: 'download',
        file: file?.split('/').pop(),
        loadedBytes: loaded,
        ...(total == null ? {} : { totalBytes: total }),
      });
    };
    host.onPass = (streamId, milliseconds) => {
      if (streamId !== this.streamId) return;
      this.lastPassMs = milliseconds;
      if (this.options.reportPassMetrics) {
        this.emitDiagnostic({ kind: 'stream-pass', inferenceMs: milliseconds });
      }
    };

    try {
      await host.loadTranscriber({
        transcriberId: this.transcriberId,
        modelArch: this.modelArch,
        ...(this.options.modelOptions ? { options: this.options.modelOptions } : {}),
        source: this.options.modelFiles
          ? { kind: 'urls', files: this.options.modelFiles }
          : {
              kind: 'catalog',
              language: this.options.language,
              includeSpelling: this.options.includeSpelling,
            },
      });
      onProgress?.({ phase: 'warmup' });
      this.prepared = true;
      const totalMs = Math.round(performance.now() - startedAt);
      this.emitDiagnostic({
        kind: 'model-ready',
        cached: false,
        totalMs,
        downloadMs: totalMs,
        warmupMs: 0,
        model: {
          id: `moonshine-ai/${this.transcriberId}`,
          revision: 'catalog',
          dtype: 'native',
        },
        runtime: {
          name: 'moonshine-wasm',
          version: RUNTIME_VERSION,
          backend: 'wasm',
          wasmBinary: 'runtime-default',
          threads: globalThis.navigator?.hardwareConcurrency ?? 1,
          isolated: globalThis.crossOriginIsolated === true,
          cores: globalThis.navigator?.hardwareConcurrency ?? null,
          simd: true,
          ios: /iP(?:hone|ad|od)/.test(globalThis.navigator?.userAgent ?? ''),
        },
      });
    } catch (error) {
      host.close();
      if (this.host === host) this.host = null;
      this.emitDiagnostic({
        kind: 'worker-error',
        phase: 'download',
        message: String(error?.message ?? error),
      });
      throw error;
    }
  }

  async startStream({ onResult, onError } = {}) {
    if (!this.prepared || !this.host) {
      throw new Error('Moonshine streaming has not been prepared.');
    }
    if (this.streamId) return;

    const streamId = `${this.transcriberId}-${this.nextStreamId}`;
    this.nextStreamId += 1;
    this.onResult = onResult ?? null;
    this.onError = onError ?? null;
    this.lastPassMs = 0;
    const emitted = new Map();
    const emitLine = (line) => {
      const state = `${line.text}\u0000${line.isComplete}`;
      if (!line.text || emitted.get(line.id) === state) return;
      emitted.set(line.id, state);
      this.onResult?.({
        text: line.text.trim(),
        inferenceMs: line.lastTranscriptionLatencyMs || this.lastPassMs,
        audioMs: Math.round(line.duration * 1000),
        lineId: `${streamId}:${line.id}`,
        isFinal: line.isComplete,
      });
    };

    await this.host.createStream(this.transcriberId, streamId, {
      updateInterval: this.options.updateInterval,
      ...(this.options.priority == null ? {} : { priority: this.options.priority }),
    });
    this.streamId = streamId;
    this.host.setListener(streamId, {
      onLineTextChanged: ({ line }) => emitLine(line),
      onLineCompleted: ({ line }) => emitLine(line),
      onError: ({ error }) => {
        this.emitDiagnostic({
          kind: 'worker-error',
          phase: 'inference',
          message: String(error?.message ?? error),
        });
        this.onError?.(error);
      },
    });
    try {
      await this.host.start(streamId);
    } catch (error) {
      this.streamId = null;
      this.onResult = null;
      this.onError = null;
      await this.host.closeStream(streamId).catch(() => {});
      throw error;
    }
  }

  addAudio(audio) {
    if (!this.host || !this.streamId) return;
    this.host.addAudio(this.streamId, audio, this.input.sampleRate);
  }

  async stopStream() {
    const host = this.host;
    const streamId = this.streamId;
    if (!host || !streamId) return;
    this.streamId = null;
    this.onResult = null;
    this.onError = null;
    try {
      await host.stop(streamId);
    } finally {
      await host.closeStream(streamId);
    }
  }

  async dispose() {
    try {
      await this.stopStream();
    } finally {
      const host = this.host;
      this.host = null;
      this.prepared = false;
      host?.close();
      if (host) this.emitDiagnostic({ kind: 'worker-terminated', reason: 'dispose' });
    }
  }

  terminate() {
    const host = this.host;
    this.host = null;
    this.streamId = null;
    this.onResult = null;
    this.onError = null;
    this.prepared = false;
    host?.close();
    if (host) this.emitDiagnostic({ kind: 'worker-terminated', reason: 'pagehide' });
  }
}

export function moonshineStreaming(options = {}) {
  return new MoonshineStreamingModel(options);
}
