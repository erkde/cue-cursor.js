import type { CueStreamingModel } from '../index.js';

export interface SherpaStreamingOptions {
  chunkMs?: 20 | 40 | 80 | 128;
  workerUrl?: string | URL;
  onPass?: (pass: { audioMs: number; inferenceMs: number }) => void;
}

export function sherpaStreaming(options?: SherpaStreamingOptions): CueStreamingModel;
