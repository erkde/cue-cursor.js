import { Microphone } from './microphone.js';
import { enoughAudioForAsr, RMS_THRESHOLD, RMS_WINDOW_SECONDS } from './speech-gate.js';

export function isStreamingModel(model) {
  return model.input.mode === 'streaming';
}

export class Capture {
  #model;
  #shouldCapture;
  #getVersion;
  #onStreamStart;
  #onTranscript;
  #onDiscarded;
  #onCaptureChange;
  #onSpeechActivity;
  #onDiagnostic;
  #onError;
  #microphone = null;
  #streamActive = false;
  #streamGeneration = 0;
  #captureActive = false;
  #speechActive = false;
  #sync = Promise.resolve();
  #timer = null;

  constructor({
    model,
    shouldCapture,
    getVersion,
    onStreamStart,
    onTranscript,
    onDiscarded,
    onCaptureChange,
    onSpeechActivity,
    onDiagnostic,
    onError,
  }) {
    this.#model = model;
    this.#shouldCapture = shouldCapture;
    this.#getVersion = getVersion;
    this.#onStreamStart = onStreamStart;
    this.#onTranscript = onTranscript;
    this.#onDiscarded = onDiscarded;
    this.#onCaptureChange = onCaptureChange;
    this.#onSpeechActivity = onSpeechActivity;
    this.#onDiagnostic = onDiagnostic;
    this.#onError = onError;
  }

  sync() {
    this.#sync = this.#sync
      .catch(() => {})
      .then(async () => {
        if (this.#shouldCapture() && !this.#microphone) {
          await this.#start();
        } else if (!this.#shouldCapture()) {
          await this.#stop();
        }
      });
    return this.#sync;
  }

  clearTimer() {
    clearTimeout(this.#timer);
    this.#timer = null;
  }

  terminate() {
    this.clearTimer();
    const microphone = this.#microphone;
    this.#microphone = null;
    this.#streamActive = false;
    this.#streamGeneration += 1;
    void microphone?.stop().catch(() => {});
    this.#setSpeechActive(false);
    this.#setCaptureActive(false);
  }

  async #start() {
    const streaming = isStreamingModel(this.#model);
    if (streaming) {
      await this.#startModelStream();
      if (!this.#shouldCapture()) {
        await this.#stopModelStream().catch(() => {});
        return;
      }
    }

    const microphone = new Microphone({
      sampleRate: this.#model.input.sampleRate,
      chunkMs: this.#model.input.chunkMs,
      bufferSeconds: streaming ? RMS_WINDOW_SECONDS : this.#model.input.windowSeconds,
      onAudio: streaming ? (samples) => this.#onStreamingAudio(microphone, samples) : null,
    });
    this.#microphone = microphone;
    try {
      await microphone.start();
    } catch (error) {
      if (this.#microphone === microphone) this.#microphone = null;
      await this.#stopModelStream().catch(() => {});
      throw error;
    }

    if (!this.#shouldCapture()) {
      if (this.#microphone === microphone) this.#microphone = null;
      await microphone.stop().catch(() => {});
      await this.#stopModelStream().catch(() => {});
      return;
    }

    this.#setCaptureActive(true);
    this.#onDiagnostic({ kind: 'capture-started' });
    if (!streaming) this.#scheduleInference(0);
  }

  async #stop() {
    const microphone = this.#microphone;
    this.#microphone = null;
    this.clearTimer();
    const stopping = microphone?.stop();
    this.#setSpeechActive(false);
    if (microphone) {
      this.#setCaptureActive(false);
      await stopping;
    }
    await this.#stopModelStream();
    if (microphone) this.#onDiagnostic({ kind: 'capture-stopped' });
  }

  async #startModelStream() {
    if (!isStreamingModel(this.#model) || this.#streamActive) return;
    this.#onStreamStart();
    const generation = ++this.#streamGeneration;
    await this.#model.startStream({
      onResult: (result) => {
        if (generation !== this.#streamGeneration || !this.#microphone || !this.#shouldCapture()) {
          return;
        }
        const inferenceMs = Number.isFinite(result.inferenceMs) ? result.inferenceMs : 0;
        const audioMs = Number.isFinite(result.audioMs) ? result.audioMs : 0;
        this.#onTranscript({ ...result, inferenceMs }, { audioMs, inferenceMs });
      },
      onError: (error) => {
        if (generation === this.#streamGeneration) this.#onError(error);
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

  #setCaptureActive(active) {
    if (this.#captureActive === active) return;
    this.#captureActive = active;
    this.#onCaptureChange(active);
  }

  #setSpeechActive(active) {
    if (this.#speechActive === active) return;
    this.#speechActive = active;
    this.#onSpeechActivity(active);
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
      this.#onError(error);
    }
  }

  #scheduleInference(delay = this.#model.input.intervalMs) {
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => this.#runInference(), delay);
  }

  async #runInference() {
    if (!this.#microphone || !this.#shouldCapture()) return;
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
    const version = this.#getVersion();
    const audioMs = Math.round((audio.length / sampleRate) * 1000);
    try {
      const startedAt = performance.now();
      const result = await this.#model.transcribe(audio);
      const inferenceMs = Number.isFinite(result.inferenceMs)
        ? result.inferenceMs
        : Math.round(performance.now() - startedAt);
      if (!this.#shouldCapture() || version !== this.#getVersion()) {
        this.#onDiscarded({ audioMs, inferenceMs });
        return;
      }
      this.#onTranscript({ ...result, inferenceMs }, { audioMs, inferenceMs });
    } catch (error) {
      this.#onError(error);
      return;
    }
    if (this.#microphone && this.#shouldCapture()) this.#scheduleInference();
  }
}
