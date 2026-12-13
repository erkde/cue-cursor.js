import type { CueStreamingModel } from '../index.js';

export interface MoonshineStreamingOptions {
  language?: string;
  sampleRate?: number;
  updateInterval?: number;
  includeSpelling?: boolean;
  reportPassMetrics?: boolean;
  priority?: number;
  wasmBaseUrl?: string;
  requireCrossOriginIsolation?: boolean;
  modelOptions?: Record<string, string>;
  modelFiles?: Record<string, string>;
}

export function moonshineStreaming(options?: MoonshineStreamingOptions): CueStreamingModel;
