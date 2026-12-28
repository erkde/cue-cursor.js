import test from 'node:test';
import assert from 'node:assert/strict';
import { Microphone } from '../src/microphone.js';
import {
  enoughAudioForAsr,
  RMS_THRESHOLD,
  RMS_WINDOW_SECONDS,
  rms,
  rmsGateOpen,
} from '../src/speech-gate.js';

function signal(sampleRate, seconds, amplitude) {
  return new Float32Array(Math.floor(sampleRate * seconds)).fill(amplitude);
}

test('the RMS gate uses the caller sample rate', () => {
  const sampleRate = 8_000;
  assert.equal(rmsGateOpen(signal(sampleRate, 0.25, 0), { sampleRate }), false);
  assert.equal(rmsGateOpen(signal(sampleRate, 0.25, 0.02), { sampleRate }), true);
});

test('minimum audio duration uses the model input requirements', () => {
  const input = { sampleRate: 8_000, minimumSeconds: 2 };
  assert.equal(enoughAudioForAsr(15_999, input), false);
  assert.equal(enoughAudioForAsr(16_000, input), true);
});

test('Microphone.rms computes recent ring-buffer RMS across wrap-around without copying', () => {
  const sampleRate = 16_000;
  // Use a 3 s buffer (batch size) to verify only the trailing 0.25 s window is measured.
  const mic = new Microphone({ sampleRate, bufferSeconds: 3, chunkMs: 40 });
  const speech = new Float32Array(640).fill(0.05);
  const silence = new Float32Array(640);

  // Under 0.25 s, rms() returns null.
  for (let i = 0; i < 6; i += 1) mic.push(speech);
  assert.equal(mic.rms(RMS_WINDOW_SECONDS), null);

  // Fill past 3 s so writeIndex wraps, ending with speech.
  for (let i = 0; i < 80; i += 1) mic.push(silence);
  for (let i = 0; i < 7; i += 1) mic.push(speech);
  const speechRms = mic.rms(RMS_WINDOW_SECONDS);
  assert.ok(speechRms != null && speechRms >= RMS_THRESHOLD);
  assert.ok(Math.abs(speechRms - rms(mic.latest(RMS_WINDOW_SECONDS))) < 1e-6);

  // Push 0.25 s of silence so only the trailing window is silent while earlier buffer has speech.
  for (let i = 0; i < 7; i += 1) mic.push(silence);
  const silentRms = mic.rms(RMS_WINDOW_SECONDS);
  assert.ok(silentRms != null && silentRms < RMS_THRESHOLD);
});
