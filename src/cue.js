import { Matcher } from './matcher.js';
import { Microphone } from './microphone.js';
import { tokenizeScript } from './script.js';
import { enoughAudioForAsr, RMS_THRESHOLD, RMS_WINDOW_SECONDS } from './speech-gate.js';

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

function isStreamingModel(model) {
  return model.input.mode === 'streaming';
}

function isAudioError(error) {
  return error?.phase === 'microphone' || error?.phase === 'audio-prime';
}

export class Cue extends EventTarget {
  #model;
  #matcher = null;
  #state = Object.freeze({ status: 'idle' });
  #prepared = false;
  #preparing = null;
  #active = false;
  #startGeneration = 0;
  #destroyed = false;
  #microphone = null;
  #streamActive = false;
  #streamGeneration = 0;
  #captureActive = false;
  #speechActive = false;
  #captureSync = Promise.resolve();
  #timer = null;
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
    this.#visibilityHandler = () => this.#onVisibilityChange();
    this.#modelDiagnosticHandler = (event) => this.#emitDiagnostic(event.detail);
    globalThis.document?.addEventListener('visibilitychange', this.#visibilityHandler);
    this.#model.addEventListener?.('diagnostic', this.#modelDiagnosticHandler);
  }

  get state() {
    return this.#state;
  }

  setScript(script) {
    this.#assertUsable();
    if (this.#active)
      throw new DOMException('Stop Cue before replacing its script', 'InvalidStateError');
    this.words = tokenizeScript(script);
    this.#matcher = new Matcher(this.words.map((word) => word.normalized));
    this.position = this.words.length ? 0 : -1;
    this.#lastTranscriptKey = '';
    this.#positionVersion += 1;
    return this.words;
  }

  prepare() {
    this.#assertUsable();
    if (this.#prepared) return Promise.resolve();
    if (this.#preparing) return this.#preparing;

    this.#setState({ status: 'preparing', phase: 'download' });
    this.#preparing = this.#model
      .prepare({
        onProgress: (progress) => {
          this.#setState({
            status: 'preparing',
            phase: progress.phase ?? 'download',
            ...(progress.file ? { file: progress.file } : {}),
            ...(progress.loadedBytes == null ? {} : { loadedBytes: progress.loadedBytes }),
            ...(progress.totalBytes == null ? {} : { totalBytes: progress.totalBytes }),
          });
        },
      })
      .then(() => {
        if (this.#destroyed) return;
        this.#prepared = true;
        if (!this.#active) this.#setState({ status: 'ready' });
      })
      .catch((error) => {
        this.#setState({ status: 'error', error });
        throw error;
      })
      .finally(() => {
        this.#preparing = null;
      });
    return this.#preparing;
  }

  start() {
    this.#assertUsable();
    if (this.#active) return Promise.resolve();
    if (!this.words.length) {
      return Promise.reject(
        new DOMException('Load a script before starting Cue', 'InvalidStateError'),
      );
    }

    // Creating/resuming the AudioContext must happen before the first await and
    // directly in the initiating click/tap stack on Mobile Safari.
    const prime = Microphone.prime();
    this.#active = true;
    const generation = ++this.#startGeneration;
    return this.#finishStart(prime, generation);
  }

  async #finishStart(prime, generation) {
    try {
      await prime;
      if (generation !== this.#startGeneration) return;
      await this.prepare();
      if (generation !== this.#startGeneration) return;
      await this.#syncCapture();
      if (generation !== this.#startGeneration) return;
      this.#setState({ status: 'listening' });
      if (this.#microphone && !isStreamingModel(this.#model)) this.#scheduleInference(0);
    } catch (error) {
      if (generation !== this.#startGeneration) throw error;
      this.#active = false;
      if (!isAudioError(error)) this.#prepared = false;
      await this.#syncCapture().catch(() => {});
      this.#setState({ status: 'error', error });
      throw error;
    } finally {
      if (!this.#active) await Microphone.releasePrime().catch(() => {});
    }
  }

  async stop() {
    this.#assertUsable();
    const generation = ++this.#startGeneration;
    this.#active = false;
    this.#positionVersion += 1;
    clearTimeout(this.#timer);
    this.#timer = null;
    await this.#syncCapture();
    if (generation !== this.#startGeneration) return;
    await Microphone.releasePrime();
    if (generation !== this.#startGeneration) return;
    if (this.#prepared) this.#setState({ status: 'ready' });
    else if (!this.#preparing) this.#setState({ status: 'idle' });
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
    if (this.#destroyed) return;
    await this.stop();
    if (this.#destroyed) return;
    globalThis.document?.removeEventListener('visibilitychange', this.#visibilityHandler);
    try {
      await this.#model.dispose();
    } finally {
      this.#model.removeEventListener?.('diagnostic', this.#modelDiagnosticHandler);
      if (!this.#destroyed) {
        this.#destroyed = true;
        this.#setState({ status: 'destroyed' });
      }
    }
  }

  terminate() {
    if (this.#destroyed) return;
    this.#active = false;
    this.#startGeneration += 1;
    this.#positionVersion += 1;
    clearTimeout(this.#timer);
    this.#timer = null;
    const microphone = this.#microphone;
    this.#microphone = null;
    this.#streamActive = false;
    this.#streamGeneration += 1;
    void microphone?.stop().catch(() => {});
    this.#setSpeechActive(false);
    this.#setCaptureActive(false);
    void Microphone.releasePrime().catch(() => {});
    globalThis.document?.removeEventListener('visibilitychange', this.#visibilityHandler);
    try {
      if (typeof this.#model.terminate === 'function') this.#model.terminate();
      else void this.#model.dispose().catch(() => {});
    } catch {
      // Emergency page-lifecycle cleanup must not interrupt the caller.
    } finally {
      this.#model.removeEventListener?.('diagnostic', this.#modelDiagnosticHandler);
      this.#destroyed = true;
      this.#setState({ status: 'destroyed' });
    }
  }

  #assertUsable() {
    if (this.#destroyed) throw new DOMException('Cue has been destroyed', 'InvalidStateError');
  }

  #setState(state) {
    if (this.#destroyed && state.status !== 'destroyed') return;
    this.#state = Object.freeze(state);
    this.#emit('statechange', this.#state);
  }

  #emit(type, detail) {
    this.dispatchEvent(new DetailEvent(type, detail));
  }

  #emitDiagnostic(detail) {
    if (!detail || typeof detail.kind !== 'string') return;
    this.#emit('diagnostic', Object.freeze({ ...detail, version: 1 }));
  }

  #setCaptureActive(active) {
    if (this.#captureActive === active) return;
    this.#captureActive = active;
    this.#emit('capturechange', Object.freeze({ active }));
  }

  #setSpeechActive(active) {
    if (this.#speechActive === active) return;
    this.#speechActive = active;
    this.#emit('speechactivitychange', Object.freeze({ active, position: this.position }));
  }

  #isVisible() {
    return !globalThis.document || globalThis.document.visibilityState === 'visible';
  }

  #wantsCapture() {
    return this.#active && !this.#destroyed && this.#prepared && this.#isVisible();
  }

  #onVisibilityChange() {
    if (!this.#active) return;
    this.#syncCapture()
      .then(() => {
        if (this.#active && this.#microphone && !isStreamingModel(this.#model)) {
          this.#scheduleInference(0);
        }
      })
      .catch((error) => this.#fail(error));
  }

  #syncCapture() {
    this.#captureSync = this.#captureSync
      .catch(() => {})
      .then(async () => {
        if (this.#wantsCapture() && !this.#microphone) {
          if (isStreamingModel(this.#model)) {
            await this.#startModelStream();
            if (!this.#wantsCapture()) {
              await this.#stopModelStream().catch(() => {});
              return;
            }
          }
          const microphone = new Microphone({
            sampleRate: this.#model.input.sampleRate,
            chunkMs: this.#model.input.chunkMs,
            bufferSeconds: isStreamingModel(this.#model)
              ? RMS_WINDOW_SECONDS
              : this.#model.input.windowSeconds,
            onAudio: isStreamingModel(this.#model)
              ? (samples) => this.#onStreamingAudio(microphone, samples)
              : null,
          });
          this.#microphone = microphone;
          try {
            await microphone.start();
          } catch (error) {
            if (this.#microphone === microphone) this.#microphone = null;
            await this.#stopModelStream().catch(() => {});
            throw error;
          }
          if (!this.#wantsCapture()) {
            if (this.#microphone === microphone) this.#microphone = null;
            await microphone.stop().catch(() => {});
            await this.#stopModelStream().catch(() => {});
            return;
          }
          this.#setCaptureActive(true);
          this.#emitDiagnostic({ kind: 'capture-started' });
        } else if (!this.#wantsCapture()) {
          const microphone = this.#microphone;
          this.#microphone = null;
          clearTimeout(this.#timer);
          this.#timer = null;
          const stopping = microphone?.stop();
          this.#setSpeechActive(false);
          if (microphone) {
            this.#setCaptureActive(false);
            await stopping;
          }
          await this.#stopModelStream();
          if (microphone) this.#emitDiagnostic({ kind: 'capture-stopped' });
        }
      });
    return this.#captureSync;
  }

  async #startModelStream() {
    if (!isStreamingModel(this.#model) || this.#streamActive) return;
    this.#lastTranscriptKey = '';
    this.#matcher.resetContext();
    const generation = ++this.#streamGeneration;
    await this.#model.startStream({
      onResult: (result) => {
        if (
          generation !== this.#streamGeneration ||
          !this.#active ||
          !this.#microphone ||
          !this.#isVisible()
        ) {
          return;
        }
        this.#acceptStreamingResult(result);
      },
      onError: (error) => {
        if (generation === this.#streamGeneration) void this.#fail(error);
      },
    });
    if (generation === this.#streamGeneration) this.#streamActive = true;
  }

  async #stopModelStream() {
    if (!isStreamingModel(this.#model) || !this.#streamActive) return;
    this.#streamActive = false;
    this.#streamGeneration += 1;
    await this.#model.stopStream();
  }

  #isSpeechActive(microphone) {
    const level = microphone.rms(RMS_WINDOW_SECONDS);
    return level != null && level >= RMS_THRESHOLD;
  }

  #onStreamingAudio(microphone, samples) {
    if (this.#microphone !== microphone || !this.#streamActive) return;
    try {
      this.#model.addAudio(samples);
      this.#setSpeechActive(this.#isSpeechActive(microphone));
    } catch (error) {
      void this.#fail(error);
    }
  }

  #acceptStreamingResult(result) {
    const inferenceMs = Number.isFinite(result.inferenceMs) ? result.inferenceMs : 0;
    const audioMs = Number.isFinite(result.audioMs) ? result.audioMs : 0;
    const outcome = this.#acceptTranscript({ ...result, inferenceMs });
    this.#emitDiagnostic({ kind: 'inference', inferenceMs, audioMs, ...outcome });
  }

  #scheduleInference(delay = this.#model.input.intervalMs) {
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => this.#runInference(), delay);
  }

  async #runInference() {
    if (!this.#active || !this.#microphone) return;
    const { sampleRate, windowSeconds, minimumSeconds } = this.#model.input;
    const available = Math.min(this.#microphone.total, this.#microphone.buffer.length);
    if (!enoughAudioForAsr(available, { sampleRate, minimumSeconds })) {
      this.#scheduleInference();
      return;
    }
    const speechActive = this.#isSpeechActive(this.#microphone);
    this.#setSpeechActive(speechActive);
    if (!speechActive) {
      this.#scheduleInference();
      return;
    }
    const audio = this.#microphone.latest(windowSeconds);

    const positionVersion = this.#positionVersion;
    const audioMs = Math.round((audio.length / sampleRate) * 1000);
    try {
      const startedAt = performance.now();
      const result = await this.#model.transcribe(audio);
      const inferenceMs = Number.isFinite(result.inferenceMs)
        ? result.inferenceMs
        : Math.round(performance.now() - startedAt);
      if (!this.#active || positionVersion !== this.#positionVersion) {
        this.#emitDiagnostic({
          kind: 'inference',
          inferenceMs,
          audioMs,
          outcome: 'discarded',
          moved: false,
        });
        return;
      }
      const outcome = this.#acceptTranscript({ ...result, inferenceMs });
      this.#emitDiagnostic({
        kind: 'inference',
        inferenceMs,
        audioMs,
        ...outcome,
      });
    } catch (error) {
      await this.#fail(error);
      return;
    }
    if (this.#active && this.#microphone) this.#scheduleInference();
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
    if (this.#destroyed) return;
    this.#active = false;
    this.#startGeneration += 1;
    if (!isAudioError(error)) this.#prepared = false;
    clearTimeout(this.#timer);
    this.#timer = null;
    await this.#syncCapture().catch(() => {});
    this.#setState({ status: 'error', error });
  }
}
