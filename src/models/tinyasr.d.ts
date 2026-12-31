import type { CueStreamingModel } from '../index.js';

export interface TinyAsrStreamingOptions {
  language?: string;
  chunkMs?: 20 | 40 | 80 | 128;
  workerUrl?: string | URL;
  onPass?: (pass: { audioMs: number; inferenceMs: number }) => void;
}

export function tinyasrStreaming(options?: TinyAsrStreamingOptions): CueStreamingModel;
