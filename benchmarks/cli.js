import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { formatComparisonTable, parseCliArgs } from './table.js';
import { createBenchViteConfig, listFixtures } from './vite.config.js';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const defaultScriptPath = fileURLToPath(new URL('./scripts/default.txt', import.meta.url));

const MODEL_IDS = [
  'tinyasr-40',
  'tinyasr-80',
  'sherpa-20',
  'sherpa-40',
  'sherpa-80',
  'sherpa-128',
  'moonshine-stream-tiny-500',
  'moonshine-stream-tiny-250',
  'moonshine-stream-small-250',
  'moonshine-batch',
];

const MAC_APPS = [
  ['Google Chrome.app', 'Google Chrome'],
  ['Google Chrome Beta.app', 'Google Chrome Beta'],
  ['Google Chrome Dev.app', 'Google Chrome Dev'],
  ['Google Chrome Canary.app', 'Google Chrome Canary'],
  ['Chromium.app', 'Chromium'],
  ['Brave Browser.app', 'Brave Browser'],
  ['Microsoft Edge.app', 'Microsoft Edge'],
];

const LINUX_CANDIDATES = [
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
];

function macCandidates() {
  const roots = ['/Applications', join(homedir(), 'Applications')];
  const paths = [];
  for (const root of roots) {
    for (const [app, bin] of MAC_APPS) {
      paths.push(join(root, app, 'Contents/MacOS', bin));
    }
  }
  return paths;
}

function findChromeViaSpotlight() {
  if (process.platform !== 'darwin') return null;
  for (const bundleId of [
    'com.google.Chrome',
    'com.google.Chrome.beta',
    'com.google.Chrome.canary',
    'org.chromium.Chromium',
  ]) {
    try {
      const output = execFileSync('mdfind', [`kMDItemCFBundleIdentifier == '${bundleId}'`], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      for (const appPath of output.split('\n').filter(Boolean)) {
        const bin = join(appPath, 'Contents/MacOS', basename(appPath, '.app'));
        if (existsSync(bin)) return bin;
      }
    } catch {
      // Spotlight unavailable; fall through.
    }
  }
  return null;
}

function printHelp() {
  console.log(`Usage: npm run bench -- [options] [model-id ...]

Runs speech recognition models headlessly in Chrome against a local audio
fixture through the real Cue pipeline and prints a comparison table.

Options:
  -f, --fixture <path|name>  Audio fixture file (default: first file in benchmarks/fixtures/)
  -s, --script <path>        Script text file (default: benchmarks/scripts/default.txt)
  -o, --out <path>           Write full JSON results array to a file
      --transcripts          Include per-event transcript samples in JSON output
      --chrome <path>        Path to Chrome/Chromium binary (or set CHROME_PATH)
  -l, --list                 List available model IDs
  -h, --help                 Show this help

Examples:
  npm run bench
  npm run bench -- tinyasr-40 sherpa-40
  npm run bench -- tinyasr-40 moonshine-stream-tiny-250 --out results.json`);
}

function defaultModels() {
  const models = [];
  if (existsSync(join(repoRoot, 'demo/public/tinyasr/manifest.json'))) {
    models.push('tinyasr-40');
  }
  if (existsSync(join(repoRoot, 'demo/public/sherpa/manifest.json'))) {
    models.push('sherpa-40');
  }
  return models.length ? models : ['moonshine-batch'];
}

function findChrome(override) {
  const requested = override || process.env.CHROME_PATH;
  if (requested) {
    if (!existsSync(requested)) throw new Error(`Chrome binary not found: ${requested}`);
    return requested;
  }
  for (const candidate of [...macCandidates(), ...LINUX_CANDIDATES]) {
    if (existsSync(candidate)) return candidate;
  }
  const spotlight = findChromeViaSpotlight();
  if (spotlight) return spotlight;
  throw new Error(
    'Could not find Chrome/Chromium. Install Google Chrome or pass --chrome /path/to/chrome (or set CHROME_PATH).',
  );
}

function resolveFixture(requested) {
  const fixtures = listFixtures();
  if (!requested) {
    if (!fixtures.length) {
      throw new Error(
        'No audio fixtures found in benchmarks/fixtures/. Run `npm run bench:audio` on macOS or pass `--fixture /path/to/audio.wav`.',
      );
    }
    return { path: fixtures[0].path, name: fixtures[0].name };
  }
  const byName = fixtures.find((fixture) => fixture.name === requested);
  if (byName) return { path: byName.path, name: byName.name };
  const resolved = resolve(requested);
  if (!existsSync(resolved)) throw new Error(`Fixture file not found: ${requested}`);
  return { path: resolved, name: basename(resolved) };
}

function resolveScript(requested) {
  const resolved = requested ? resolve(requested) : defaultScriptPath;
  if (!existsSync(resolved)) throw new Error(`Script file not found: ${resolved}`);
  return resolved;
}

class CdpClient {
  #ws;
  #nextId = 1;
  #pending = new Map();
  #listeners = new Set();

  constructor(ws) {
    this.#ws = ws;
    ws.addEventListener('message', (event) => {
      const msg = JSON.parse(String(event.data));
      if (msg.id != null) {
        const entry = this.#pending.get(msg.id);
        if (!entry) return;
        this.#pending.delete(msg.id);
        if (msg.error) {
          entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        } else {
          entry.resolve(msg.result);
        }
      } else if (msg.method) {
        for (const listener of this.#listeners) {
          listener(msg);
        }
      }
    });
    ws.addEventListener('close', () => {
      for (const entry of this.#pending.values()) {
        entry.reject(new Error('Chrome DevTools connection closed unexpectedly.'));
      }
      this.#pending.clear();
    });
  }

  static async connect(wsUrl) {
    const ws = new globalThis.WebSocket(wsUrl);
    await new Promise((resolveOpen, rejectOpen) => {
      ws.addEventListener('open', resolveOpen, { once: true });
      ws.addEventListener('error', () => rejectOpen(new Error(`Failed to connect to ${wsUrl}`)), {
        once: true,
      });
    });
    return new CdpClient(ws);
  }

  send(method, params = {}, sessionId = undefined) {
    const id = this.#nextId++;
    const payload = { id, method, params, ...(sessionId ? { sessionId } : {}) };
    return new Promise((resolveCmd, rejectCmd) => {
      this.#pending.set(id, { resolve: resolveCmd, reject: rejectCmd });
      this.#ws.send(JSON.stringify(payload));
    });
  }

  onEvent(listener) {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  close() {
    this.#ws.close();
  }
}

async function launchChrome(chromePath) {
  const userDataDir = mkdtempSync(join(tmpdir(), 'cue-bench-chrome-'));
  const args = [
    '--headless=new',
    '--remote-debugging-port=0',
    '--autoplay-policy=no-user-gesture-required',
    '--use-fake-ui-for-media-stream',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
    '--mute-audio',
    `--user-data-dir=${userDataDir}`,
    'about:blank',
  ];

  const child = spawn(chromePath, args, { stdio: ['ignore', 'ignore', 'pipe'] });
  let stderrBuffer = '';

  const wsUrl = await new Promise((resolveUrl, rejectUrl) => {
    const timer = setTimeout(() => {
      rejectUrl(new Error(`Timed out waiting for headless Chrome.\n${stderrBuffer}`));
    }, 15_000);

    child.on('error', (error) => {
      clearTimeout(timer);
      rejectUrl(error);
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      rejectUrl(new Error(`Chrome exited early (code ${code}).\n${stderrBuffer}`));
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      stderrBuffer += chunk;
      const match = /DevTools listening on (ws:\/\/\S+)/.exec(stderrBuffer);
      if (match) {
        clearTimeout(timer);
        resolveUrl(match[1]);
      }
    });
  });

  const cleanup = () => {
    if (!child.killed) {
      child.kill('SIGTERM');
    }
    try {
      rmSync(userDataDir, { recursive: true, force: true });
    } catch {
      // Ignore temp directory cleanup races on exit.
    }
  };

  return { wsUrl, cleanup };
}

function writeStatus(line, isTty) {
  if (isTty) {
    process.stderr.write(`\r\x1b[2K${line}`);
  } else {
    process.stderr.write(`${line}\n`);
  }
}

async function runModel(cdp, { baseUrl, modelId, fixtureName, includeTranscript, index, total }) {
  const isTty = Boolean(process.stderr.isTTY);
  const prefix = `[${index + 1}/${total}] ${modelId}`;
  writeStatus(`${prefix} — loading runner…`, isTty);

  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });

  let lastException = null;
  let loadResolve;
  const loaded = new Promise((resolveLoad) => {
    loadResolve = resolveLoad;
  });

  const unsubscribe = cdp.onEvent((msg) => {
    if (msg.sessionId !== sessionId) return;
    if (msg.method === 'Page.loadEventFired') {
      loadResolve?.();
    } else if (msg.method === 'Runtime.exceptionThrown') {
      const details = msg.params?.exceptionDetails;
      lastException =
        details?.exception?.description || details?.text || 'Unhandled browser exception';
    } else if (msg.method === 'Runtime.consoleAPICalled') {
      const args = msg.params?.args ?? [];
      if (args[0]?.value !== '[cue-bench]' || typeof args[1]?.value !== 'string') return;
      try {
        const event = JSON.parse(args[1].value);
        if (event.type === 'preparing') {
          const action =
            event.phase === 'warmup'
              ? 'warming up'
              : event.phase === 'download'
                ? 'downloading'
                : event.phase;
          const file = event.file ? ` ${event.file}` : '';
          const loaded = event.loadedBytes ? (event.loadedBytes / 1_048_576).toFixed(1) : null;
          const totalMb = event.totalBytes ? (event.totalBytes / 1_048_576).toFixed(1) : null;
          const progress = loaded
            ? totalMb
              ? ` (${loaded}/${totalMb} MB)`
              : ` (${loaded} MB)`
            : '';
          writeStatus(`${prefix} — ${action}${file}${progress}…`, isTty);
        } else if (event.type === 'started') {
          writeStatus(
            `${prefix} — replaying 0/${Math.round(event.durationSeconds)}s (0/${event.scriptWordCount} words)`,
            isTty,
          );
        } else if (event.type === 'progress') {
          writeStatus(
            `${prefix} — replaying ${event.elapsedSeconds}/${event.totalSeconds}s (${event.position}/${event.scriptWordCount} words)`,
            isTty,
          );
        }
      } catch {
        // Ignore non-JSON progress logs.
      }
    }
  });

  try {
    await cdp.send('Page.enable', {}, sessionId);
    await cdp.send('Runtime.enable', {}, sessionId);
    await cdp.send('Page.navigate', { url: `${baseUrl}/runner.html` }, sessionId);
    await loaded;

    const payload = {
      modelId,
      fixtureUrl: '/__cli/fixture',
      fixtureName,
      scriptUrl: '/__cli/script',
      includeTranscript,
    };

    const evaluated = await cdp.send(
      'Runtime.evaluate',
      {
        expression: `window.__cueBenchRun(${JSON.stringify(payload)})`,
        awaitPromise: true,
        returnByValue: true,
      },
      sessionId,
    );

    if (evaluated.exceptionDetails) {
      const message =
        evaluated.exceptionDetails.exception?.description ||
        evaluated.exceptionDetails.text ||
        lastException ||
        'Benchmark run failed';
      throw new Error(message);
    }

    const result = evaluated.result?.value;
    if (!result) throw new Error(`No benchmark result returned for ${modelId}`);

    const summary = `${prefix} — done (${result.scriptCompletionPct}% cov, infer ${result.inferP50Ms ?? '—'}/${result.inferP90Ms ?? '—'} ms, gap ${result.speechGapP50Ms ?? '—'}/${result.speechGapP90Ms ?? '—'} ms)`;
    writeStatus(summary, isTty);
    if (isTty) process.stderr.write('\n');
    return result;
  } finally {
    unsubscribe();
    await cdp.send('Target.closeTarget', { targetId }).catch(() => {});
  }
}

async function main() {
  const options = parseCliArgs(process.argv.slice(2));
  if (options.help) {
    printHelp();
    return;
  }
  if (options.list) {
    console.log(MODEL_IDS.join('\n'));
    return;
  }

  const models = options.models.length ? options.models : defaultModels();
  for (const modelId of models) {
    if (!MODEL_IDS.includes(modelId)) {
      throw new Error(
        `Unknown model "${modelId}". Run \`npm run bench -- --list\` to see options.`,
      );
    }
  }

  const fixture = resolveFixture(options.fixture);
  const scriptPath = resolveScript(options.script);
  const chromePath = findChrome(options.chrome);

  const viteServer = await createServer({
    configFile: false,
    ...createBenchViteConfig({
      customFixturePath: fixture.path,
      customScriptPath: scriptPath,
      host: '127.0.0.1',
      port: 0,
      logLevel: 'error',
    }),
  });
  await viteServer.listen();

  const address = viteServer.httpServer?.address();
  if (!address || typeof address === 'string') {
    await viteServer.close();
    throw new Error('Could not determine local Vite server port.');
  }
  const baseUrl = `http://127.0.0.1:${address.port}`;

  let chrome = null;
  let cdp = null;

  const cleanupAll = async () => {
    cdp?.close();
    chrome?.cleanup();
    await viteServer.close().catch(() => {});
  };

  const onSignal = () => {
    void cleanupAll().finally(() => process.exit(130));
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  try {
    chrome = await launchChrome(chromePath);
    cdp = await CdpClient.connect(chrome.wsUrl);

    const results = [];
    for (let i = 0; i < models.length; i += 1) {
      const result = await runModel(cdp, {
        baseUrl,
        modelId: models[i],
        fixtureName: fixture.name,
        includeTranscript: options.transcripts,
        index: i,
        total: models.length,
      });
      results.push(result);
    }

    console.log('');
    console.log(formatComparisonTable(results));

    if (options.out) {
      const outPath = resolve(options.out);
      writeFileSync(outPath, JSON.stringify(results, null, 2) + '\n');
      console.error(`\nSaved JSON results to ${outPath}`);
    }
  } finally {
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
    await cleanupAll();
  }
}

main().catch((error) => {
  console.error(`\nError: ${error?.message ?? error}`);
  process.exit(1);
});
