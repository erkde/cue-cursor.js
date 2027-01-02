// Feeds a decoded local audio file through Cue's real Microphone + AudioWorklet
// pipeline at 1x real time by temporarily shimming getUserMedia with a
// MediaStreamAudioDestinationNode. Playback starts only after the model has
// prepared and Cue requests the microphone stream.

function padMonoBuffer(context, decoded, { leadSilenceSeconds, tailSilenceSeconds }) {
  const rate = decoded.sampleRate;
  const leadSamples = Math.round(rate * leadSilenceSeconds);
  const tailSamples = Math.round(rate * tailSilenceSeconds);
  const totalSamples = leadSamples + decoded.length + tailSamples;
  const padded = context.createBuffer(1, totalSamples, rate);
  const output = padded.getChannelData(0);

  const channels = decoded.numberOfChannels;
  for (let ch = 0; ch < channels; ch += 1) {
    const input = decoded.getChannelData(ch);
    for (let i = 0; i < input.length; i += 1) {
      output[leadSamples + i] += input[i] / channels;
    }
  }
  return padded;
}

export class FileAudioFeed {
  #context = null;
  #source = null;
  #destination = null;
  #monitorGain = null;
  #originalGetUserMedia = null;
  #progressTimer = null;
  #durationSeconds = 0;
  #startedAt = 0;
  #cleanedUp = false;

  prime() {
    if (!this.#context || this.#context.state === 'closed') {
      this.#context = new AudioContext();
    }
    if (this.#context.state === 'suspended') {
      void this.#context.resume().catch(() => {});
    }
  }

  async install(
    arrayBuffer,
    {
      monitor = false,
      leadSilenceSeconds = 0.35,
      tailSilenceSeconds = 1.5,
      onPlaybackStart,
      onProgress,
      onEnded,
    } = {},
  ) {
    this.#cleanedUp = false;
    this.prime();
    const context = this.#context;
    if (context.state === 'suspended') await context.resume();

    // decodeAudioData detaches the buffer, so slice a copy first.
    const decoded = await context.decodeAudioData(arrayBuffer.slice(0));
    const padded = padMonoBuffer(context, decoded, { leadSilenceSeconds, tailSilenceSeconds });
    this.#durationSeconds = padded.duration;

    const destination = context.createMediaStreamDestination();
    const source = context.createBufferSource();
    source.buffer = padded;
    source.connect(destination);

    if (monitor) {
      const gain = context.createGain();
      gain.gain.value = 0.7;
      source.connect(gain).connect(context.destination);
      this.#monitorGain = gain;
    }

    this.#destination = destination;
    this.#source = source;

    const mediaDevices = navigator.mediaDevices;
    if (!mediaDevices || typeof mediaDevices.getUserMedia !== 'function') {
      throw new Error('navigator.mediaDevices.getUserMedia is unavailable in this browser.');
    }
    this.#originalGetUserMedia = mediaDevices.getUserMedia;

    let started = false;
    mediaDevices.getUserMedia = async () => {
      if (!started && !this.#cleanedUp) {
        started = true;
        this.#startedAt = performance.now();
        source.onended = () => {
          if (this.#cleanedUp) return;
          onProgress?.({
            elapsedSeconds: this.#durationSeconds,
            totalSeconds: this.#durationSeconds,
          });
          onEnded?.();
        };
        source.start(0);
        onPlaybackStart?.({ durationSeconds: this.#durationSeconds });
        this.#progressTimer = window.setInterval(() => {
          if (this.#cleanedUp) return;
          const elapsedSeconds = Math.min(
            this.#durationSeconds,
            (performance.now() - this.#startedAt) / 1000,
          );
          onProgress?.({ elapsedSeconds, totalSeconds: this.#durationSeconds });
        }, 200);
      }
      return destination.stream;
    };

    return {
      audioDurationSeconds: decoded.duration,
      totalDurationSeconds: padded.duration,
    };
  }

  async cleanup() {
    if (this.#cleanedUp) return;
    this.#cleanedUp = true;

    if (this.#progressTimer != null) {
      window.clearInterval(this.#progressTimer);
      this.#progressTimer = null;
    }
    if (this.#originalGetUserMedia && navigator.mediaDevices) {
      navigator.mediaDevices.getUserMedia = this.#originalGetUserMedia;
      this.#originalGetUserMedia = null;
    }
    if (this.#source) {
      this.#source.onended = null;
      try {
        this.#source.stop();
      } catch {
        // Source may not have started or may already have ended.
      }
      this.#source.disconnect();
      this.#source = null;
    }
    this.#monitorGain?.disconnect();
    this.#monitorGain = null;
    this.#destination?.stream.getTracks().forEach((track) => track.stop());
    this.#destination = null;

    const context = this.#context;
    this.#context = null;
    if (context && context.state !== 'closed') {
      await context.close().catch(() => {});
    }
  }
}
