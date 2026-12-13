// Moonshine WASM 0.1.6 wraps its worker constructor and overrides the WASM
// locator even for an empty base URL. Expose both assets to Vite's bundler.
function runtimeTransform(file, before, after) {
  return {
    name: `cue-streaming:${file}`,
    enforce: 'pre',
    transform(code, id) {
      if (!id.split('?')[0].endsWith(`/@moonshine-ai/moonshine-wasm/dist/${file}`)) return null;
      if (!code.includes(before)) throw new Error(`Unexpected Moonshine runtime in ${file}`);
      return code.replace(before, after);
    },
  };
}

export function cueStreaming() {
  const wasm = () =>
    runtimeTransform(
      'stt-worker.js',
      'const moduleOptions = {',
      'const moduleOptions = !msg.wasmBaseUrl ? {} : {',
    );
  return [
    wasm(),
    {
      ...runtimeTransform(
        'stt-worker-host.js',
        "spawnModuleWorker(new URL('./stt-worker.js', import.meta.url))",
        "new Worker(new URL('./stt-worker.js', import.meta.url), { type: 'module' })",
      ),
      config() {
        return {
          optimizeDeps: { exclude: ['cue-cursor.js', '@moonshine-ai/moonshine-wasm'] },
          worker: { format: 'es', plugins: () => [wasm()] },
        };
      },
    },
  ];
}
