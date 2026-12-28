import { Capture, isStreamingModel } from './capture.js';
import { Matcher } from './matcher.js';
import { Microphone } from './microphone.js';
import { tokenizeScript } from './script.js';

// Allowed lifecycle transitions for Cue.state.status. "destroyed" is terminal.
const TRANSITIONS = Object.freeze({
  idle: new Set(['idle', 'preparing', 'error', 'destroyed']),
  preparing: new Set(['preparing', 'ready', 'listening', 'error', 'destroyed']),
  ready: new Set(['ready', 'listening', 'error', 'destroyed']),
  listening: new Set(['ready', 'error', 'destroyed']),
  error: new Set(['idle', 'preparing', 'ready', 'listening', 'error', 'destroyed']),
  destroyed: new Set(),
});

class DetailEvent extends Event {
  constructor(type, detail) {
    super(type);
    this.detail = detail;
  }
}

function assertModel(model) {
  const input = model?.input;
  const commonValid =
    model &&
    input &&
    Number.isFinite(input.sampleRate) &&
    input.sampleRate > 0 &&
    typeof model.prepare === 'function' &&
    typeof model.dispose === 'function';
  const streamingValid =
    commonValid &&
    input.mode === 'streaming' &&
    typeof model.startStream === 'function' &&
    typeof model.addAudio === 'function' &&
    typeof model.stopStream === 'function';
  const batchValid =
    commonValid &&
    input.mode !== 'streaming' &&
    Number.isFinite(input.windowSeconds) &&
    input.windowSeconds > 0 &&
    Number.isFinite(input.minimumSeconds) &&
    input.minimumSeconds > 0 &&
    input.minimumSeconds <= input.windowSeconds &&
    Number.isFinite(input.intervalMs) &&
    input.intervalMs >= 0 &&
    typeof model.transcribe === 'function';
  if (!streamingValid && !batchValid) {
    throw new TypeError(
      'model must provide input requirements, prepare(), transcribe(), and dispose(), or the streaming transcription methods',
    );
  }
}

function isAudioError(error) {
  return error?.phase === 'microphone' || error?.phase === 'audio-prime';
}

export class Cue extends EventTarget {
  #model;
  #capture;
  #matcher = null;
  #state = Object.freeze({ status: 'idle' });
  #modelState = 'unprepared'; // 'unprepared' | 'preparing' | 'ready'
  #preparing = null;
  #session = null; // Non-null token while listening is requested.
  #positionVersion = 0;
  #lastTranscriptKey = '';
  #visibilityHandler;
  #modelDiagnosticHandler;

  constructor({ script = [], model }) {
    super();
    assertModel(model);
    this.#model = model;
    this.words = Object.freeze([]);
    this.position = -1;
    this.setScript(script);

    this.#capture = new Capture({
      model,
      shouldCapture: () => this.#wantsCapture(),
      getVersion: () => this.#positionVersion,
      onStreamStart: () => {
        this.#lastTranscriptKey = '';
        this.#matcher.resetContext();
      },
      onTranscript: (result, metrics) => {
        const outcome = this.#acceptTranscript(result);
        this.#emitDiagnostic({ kind: 'inference', ...metrics, ...outcome });
      },
      onDiscarded: (metrics) => {
        this.#emitDiagnostic({ kind: 'inference', ...metrics, outcome: 'discarded', moved: false });
      },
      onCaptureChange: (active) => this.#emit('capturechange', Object.freeze({ active })),
      onSpeechActivity: (active) =>
        this.#emit('speechactivitychange', Object.freeze({ active, position: this.position })),
      onDiagnostic: (detail) => this.#emitDiagnostic(detail),
      onError: (error) => void this.#fail(error),
    });

    this.#visibilityHandler = () => {
      if (!this.#session) return;
      this.#capture.sync().catch((error) => this.#fail(error));
    };
    this.#modelDiagnosticHandler = (event) => this.#emitDiagnostic(event.detail);
    globalThis.document?.addEventListener('visibilitychange', this.#visibilityHandler);
    this.#model.addEventListener?.('diagnostic', this.#modelDiagnosticHandler);
  }

  get state() {
    return this.#state;
  }

  setScript(script) {
    this.#assertUsable();
    if (this.#session) {
      throw new DOMException('Stop Cue before replacing its script', 'InvalidStateError');
    }
    this.words = tokenizeScript(script);
    this.#matcher = new Matcher(this.words.map((word) => word.normalized));
    this.position = this.words.length ? 0 : -1;
    this.#lastTranscriptKey = '';
    this.#positionVersion += 1;
    return this.words;
  }

  prepare() {
    this.#assertUsable();
    if (this.#modelState === 'ready') return Promise.resolve();
    if (this.#preparing) return this.#preparing;

    this.#modelState = 'preparing';
    this.#transition({ status: 'preparing', phase: 'download' });
    this.#preparing = this.#model
      .prepare({
        onProgress: (progress) => {
          this.#transition({
            status: 'preparing',
            phase: progress.phase ?? 'download',
            ...(progress.file ? { file: progress.file } : {}),
            ...(progress.loadedBytes == null ? {} : { loadedBytes: progress.loadedBytes }),
            ...(progress.totalBytes == null ? {} : { totalBytes: progress.totalBytes }),
          });
        },
      })
      .then(() => {
        if (this.#isDestroyed()) return;
        this.#modelState = 'ready';
        if (!this.#session) this.#transition({ status: 'ready' });
      })
      .catch((error) => {
        if (!this.#isDestroyed()) {
          this.#modelState = 'unprepared';
          this.#transition({ status: 'error', error });
        }
        throw error;
      })
      .finally(() => {
        this.#preparing = null;
      });
    return this.#preparing;
  }

  start() {
    this.#assertUsable();
    if (this.#session) return Promise.resolve();
    if (!this.words.length) {
      return Promise.reject(
        new DOMException('Load a script before starting Cue', 'InvalidStateError'),
      );
    }

    // Creating/resuming the AudioContext must happen before the first await and
    // directly in the initiating click/tap stack on Mobile Safari.
    const prime = Microphone.prime();
    const session = {};
    this.#session = session;
    return this.#finishStart(prime, session);
  }

  async #finishStart(prime, session) {
    try {
      await prime;
      if (this.#session !== session) return;
      await this.prepare();
      if (this.#session !== session) return;
      await this.#capture.sync();
      if (this.#session !== session) return;
      this.#transition({ status: 'listening' });
    } catch (error) {
      if (this.#session !== session) throw error;
      this.#session = null;
      if (!isAudioError(error)) this.#modelState = 'unprepared';
      await this.#capture.sync().catch(() => {});
      this.#transition({ status: 'error', error });
      throw error;
    } finally {
      if (!this.#session) await Microphone.releasePrime().catch(() => {});
    }
  }

  async stop() {
    this.#assertUsable();
    this.#session = null;
    this.#positionVersion += 1;
    this.#capture.clearTimer();
    await this.#capture.sync();
    if (this.#session || this.#isDestroyed()) return;
    await Microphone.releasePrime();
    if (this.#session || this.#isDestroyed()) return;
    this.#settleIdleState();
  }

  seek(position) {
    this.#assertUsable();
    if (!Number.isFinite(position)) throw new TypeError('position must be a finite number');
    const previousPosition = this.position;
    const nextPosition = this.#matcher.seek(position);
    if (nextPosition == null) return -1;

    this.position = nextPosition;
    this.#positionVersion += 1;
    this.#lastTranscriptKey = '';
    if (nextPosition !== previousPosition) {
      this.#emit('positionchange', {
        position: nextPosition,
        previousPosition,
        source: 'seek',
      });
    }
    return nextPosition;
  }

  async destroy() {
    if (this.#isDestroyed()) return;
    await this.stop();
    if (this.#isDestroyed()) return;
    globalThis.document?.removeEventListener('visibilitychange', this.#visibilityHandler);
    try {
      await this.#model.dispose();
    } finally {
      this.#model.removeEventListener?.('diagnostic', this.#modelDiagnosticHandler);
      this.#transition({ status: 'destroyed' });
    }
  }

  terminate() {
    if (this.#isDestroyed()) return;
    this.#session = null;
    this.#positionVersion += 1;
    this.#capture.terminate();
    void Microphone.releasePrime().catch(() => {});
    globalThis.document?.removeEventListener('visibilitychange', this.#visibilityHandler);
    try {
      if (typeof this.#model.terminate === 'function') this.#model.terminate();
      else void this.#model.dispose().catch(() => {});
    } catch {
      // Emergency page-lifecycle cleanup must not interrupt the caller.
    } finally {
      this.#model.removeEventListener?.('diagnostic', this.#modelDiagnosticHandler);
      this.#transition({ status: 'destroyed' });
    }
  }

  #isDestroyed() {
    return this.#state.status === 'destroyed';
  }

  #assertUsable() {
    if (this.#isDestroyed()) throw new DOMException('Cue has been destroyed', 'InvalidStateError');
  }

  #transition(next) {
    if (!TRANSITIONS[this.#state.status].has(next.status)) return;
    this.#state = Object.freeze(next);
    this.#emit('statechange', this.#state);
  }

  #settleIdleState() {
    if (this.#modelState === 'ready') this.#transition({ status: 'ready' });
    else if (this.#modelState === 'unprepared') this.#transition({ status: 'idle' });
  }

  #wantsCapture() {
    return (
      Boolean(this.#session) &&
      !this.#isDestroyed() &&
      this.#modelState === 'ready' &&
      (!globalThis.document || globalThis.document.visibilityState === 'visible')
    );
  }

  #emit(type, detail) {
    this.dispatchEvent(new DetailEvent(type, detail));
  }

  #emitDiagnostic(detail) {
    if (!detail || typeof detail.kind !== 'string') return;
    this.#emit('diagnostic', Object.freeze({ ...detail, version: 1 }));
  }

  #acceptTranscript(result) {
    const { text, lineId } = result;
    if (!text) return { outcome: 'empty', moved: false };
    const transcriptKey = JSON.stringify([lineId, text, result.isFinal === true]);
    if (transcriptKey === this.#lastTranscriptKey) {
      return { outcome: 'duplicate', moved: false };
    }
    this.#lastTranscriptKey = transcriptKey;
    const positionVersion = this.#positionVersion;
    const match = this.#matcher.feedWithResult(
      text,
      isStreamingModel(this.#model) ? result : undefined,
    );
    this.#emit('transcript', {
      ...result,
      match: Object.freeze({ ...match }),
    });

    // A transcript listener may deliberately seek before dispatch returns.
    // Keep that explicit application action authoritative over this match.
    if (
      match.outcome !== 'moved' ||
      this.#positionVersion !== positionVersion ||
      this.position !== match.previousPosition
    ) {
      return { outcome: 'transcript', moved: false };
    }
    this.position = match.position;
    this.#emit('positionchange', {
      position: match.position,
      previousPosition: match.previousPosition,
      source: 'speech',
      transcript: text,
    });
    return { outcome: 'transcript', moved: true };
  }

  async #fail(error) {
    if (this.#isDestroyed()) return;
    this.#session = null;
    if (!isAudioError(error)) this.#modelState = 'unprepared';
    this.#capture.clearTimer();
    await this.#capture.sync().catch(() => {});
    this.#transition({ status: 'error', error });
  }
}
