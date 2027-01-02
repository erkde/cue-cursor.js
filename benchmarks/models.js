import { moonshine } from '../src/models/moonshine.js';
import { moonshineStreaming } from '../src/models/moonshine-streaming.js';
import { sherpaStreaming } from '../src/models/sherpa-streaming.js';
import { tinyasrStreaming } from '../src/models/tinyasr.js';

export const MODELS = Object.freeze([
  {
    id: 'tinyasr-40',
    label: 'TinyASR · 40 ms',
    note: 'Requires npm run setup:tinyasr (staged in demo/public/tinyasr/).',
    create: ({ onPass }) => tinyasrStreaming({ chunkMs: 40, onPass }),
  },
  {
    id: 'tinyasr-80',
    label: 'TinyASR · 80 ms',
    note: 'Requires npm run setup:tinyasr (staged in demo/public/tinyasr/).',
    create: ({ onPass }) => tinyasrStreaming({ chunkMs: 80, onPass }),
  },
  {
    id: 'sherpa-20',
    label: 'Sherpa Zipformer · 20 ms',
    note: 'Requires npm run setup:sherpa (staged in demo/public/sherpa/).',
    create: ({ onPass }) => sherpaStreaming({ chunkMs: 20, onPass }),
  },
  {
    id: 'sherpa-40',
    label: 'Sherpa Zipformer · 40 ms',
    note: 'Requires npm run setup:sherpa (staged in demo/public/sherpa/).',
    create: ({ onPass }) => sherpaStreaming({ chunkMs: 40, onPass }),
  },
  {
    id: 'sherpa-80',
    label: 'Sherpa Zipformer · 80 ms',
    note: 'Requires npm run setup:sherpa (staged in demo/public/sherpa/).',
    create: ({ onPass }) => sherpaStreaming({ chunkMs: 80, onPass }),
  },
  {
    id: 'sherpa-128',
    label: 'Sherpa Zipformer · 128 ms',
    note: 'Requires npm run setup:sherpa (staged in demo/public/sherpa/).',
    create: ({ onPass }) => sherpaStreaming({ chunkMs: 128, onPass }),
  },
  {
    id: 'moonshine-stream-tiny-500',
    label: 'Moonshine Tiny streaming · 500 ms',
    note: 'Downloads from the Moonshine catalog on first run (COOP/COEP enabled).',
    create: () =>
      moonshineStreaming({ size: 'tiny', updateInterval: 0.5, reportPassMetrics: true }),
  },
  {
    id: 'moonshine-stream-tiny-250',
    label: 'Moonshine Tiny streaming · 250 ms',
    note: 'Downloads from the Moonshine catalog on first run (COOP/COEP enabled).',
    create: () =>
      moonshineStreaming({
        size: 'tiny',
        updateInterval: 0.25,
        modelOptions: { transcription_interval: '0.25' },
        reportPassMetrics: true,
      }),
  },
  {
    id: 'moonshine-stream-small-250',
    label: 'Moonshine Small streaming · 250 ms',
    note: 'Downloads ~165 MB from the Moonshine catalog on first run.',
    create: () =>
      moonshineStreaming({
        size: 'small',
        updateInterval: 0.25,
        modelOptions: { transcription_interval: '0.25' },
        reportPassMetrics: true,
      }),
  },
  {
    id: 'moonshine-batch',
    label: 'Moonshine Tiny · batch',
    note: 'Sliding-window Transformers.js ONNX model.',
    create: () => moonshine(),
  },
]);

export function getModelSpec(id) {
  return MODELS.find((model) => model.id === id) ?? MODELS[0];
}
