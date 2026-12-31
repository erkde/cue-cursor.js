import { defineConfig } from 'vite';

export default defineConfig({
  // Library assets must resolve relative to the importing module so consumers
  // can host Cue at any origin or subpath (for example, /cue/).
  base: './',
  resolve: {
    // Keep ONNX Runtime's large WASM binary external. Transformers.js supplies
    // its CDN URL by default, while Moonshine's wasmBaseUrl option can point at
    // self-hosted runtime files.
    conditions: ['onnxruntime-web-use-extern-wasm', 'module', 'browser', 'development|production'],
  },
  worker: {
    format: 'es',
  },
  build: {
    // Leave Moonshine's runtime to the consuming app's bundler. Its module
    // worker must be emitted as a worker chunk, rather than inlined as data.
    rollupOptions: {
      external: ['@moonshine-ai/moonshine-wasm'],
    },
    lib: {
      entry: {
        cue: 'src/index.js',
        models: 'src/models/index.js',
        'models/sherpa-streaming': 'src/models/sherpa-streaming.js',
        'models/tinyasr': 'src/models/tinyasr.js',
        'models/moonshine': 'src/models/moonshine.js',
        'models/moonshine-streaming': 'src/models/moonshine-streaming.js',
      },
      formats: ['es'],
      fileName: (_, entryName) => `${entryName}.js`,
    },
  },
});
