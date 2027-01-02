import { createReadStream, existsSync, readdirSync, statSync } from 'node:fs';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import { cueStreaming } from '../vite/streaming.js';

const benchRoot = fileURLToPath(new URL('.', import.meta.url));
const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const publicDir = fileURLToPath(new URL('../demo/public', import.meta.url));
const fixturesDir = fileURLToPath(new URL('./fixtures', import.meta.url));
const sherpaWorkerPath = fileURLToPath(new URL('../src/models/sherpa-worker.js', import.meta.url));
const tinyAsrWorkerPath = fileURLToPath(
  new URL('../src/models/tinyasr-worker.js', import.meta.url),
);

export const AUDIO_TYPES = Object.freeze({
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.flac': 'audio/flac',
});

const headers = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
  'Cross-Origin-Resource-Policy': 'same-origin',
};

export function listFixtures() {
  if (!existsSync(fixturesDir)) return [];
  return readdirSync(fixturesDir)
    .filter(
      (name) => !name.startsWith('.') && Object.hasOwn(AUDIO_TYPES, extname(name).toLowerCase()),
    )
    .sort()
    .map((name) => {
      const stat = statSync(join(fixturesDir, name));
      return {
        name,
        path: join(fixturesDir, name),
        url: `/fixtures/${encodeURIComponent(name)}`,
        sizeBytes: stat.size,
      };
    });
}

function serveFile(req, res, next, filePath, contentType) {
  const stat = statSync(filePath, { throwIfNoEntry: false });
  if (!stat?.isFile()) return next();
  res.setHeader('Content-Type', contentType);
  res.setHeader('Content-Length', stat.size);
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'HEAD') return res.end();
  createReadStream(filePath).on('error', next).pipe(res);
}

function benchmarkMiddlewarePlugin({ customFixturePath = null, customScriptPath = null } = {}) {
  return {
    name: 'cue-benchmark-middleware',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        // Set isolation headers up front so static/304 responses from demo/public
        // (such as /sherpa/worker.js) never lose COEP/CORP.
        for (const [key, value] of Object.entries(headers)) {
          res.setHeader(key, value);
        }

        const pathname = req.url?.split('?')[0] ?? '';

        // Always serve live worker sources from src/models/ so stale copies in
        // demo/public/ or browser caches from npm run dev cannot break runs.
        if (pathname === '/sherpa/worker.js') {
          return serveFile(req, res, next, sherpaWorkerPath, 'text/javascript');
        }
        if (pathname === '/tinyasr/worker.js') {
          return serveFile(req, res, next, tinyAsrWorkerPath, 'text/javascript');
        }

        if (pathname === '/__cli/fixture' && customFixturePath) {
          const mime = AUDIO_TYPES[extname(customFixturePath).toLowerCase()] ?? 'audio/wav';
          return serveFile(req, res, next, customFixturePath, mime);
        }
        if (pathname === '/__cli/script' && customScriptPath) {
          return serveFile(req, res, next, customScriptPath, 'text/plain; charset=utf-8');
        }

        if (pathname === '/fixtures/index.json') {
          res.setHeader('Content-Type', 'application/json');
          res.setHeader('Cache-Control', 'no-store');
          res.end(
            JSON.stringify(
              listFixtures().map(({ name, url, sizeBytes }) => ({ name, url, sizeBytes })),
            ),
          );
          return;
        }
        if (!pathname.startsWith('/fixtures/')) return next();

        const rawName = decodeURIComponent(pathname.slice('/fixtures/'.length));
        if (!rawName || rawName.includes('/') || rawName.includes('\\') || rawName.includes('..')) {
          res.statusCode = 400;
          res.end('Invalid fixture name');
          return;
        }
        const mime = AUDIO_TYPES[extname(rawName).toLowerCase()];
        if (!mime) return next();

        const filePath = join(fixturesDir, rawName);
        if (!statSync(filePath, { throwIfNoEntry: false })?.isFile()) {
          res.statusCode = 404;
          res.end('Fixture not found');
          return;
        }
        return serveFile(req, res, next, filePath, mime);
      });
    },
  };
}

export function createBenchViteConfig({
  customFixturePath = null,
  customScriptPath = null,
  host,
  port,
  strictPort = false,
  logLevel,
} = {}) {
  return defineConfig({
    root: benchRoot,
    publicDir,
    ...(logLevel ? { logLevel } : {}),
    plugins: [
      ...cueStreaming(),
      benchmarkMiddlewarePlugin({ customFixturePath, customScriptPath }),
    ],
    resolve: {
      conditions: [
        'onnxruntime-web-use-extern-wasm',
        'module',
        'browser',
        'development|production',
      ],
    },
    worker: {
      format: 'es',
    },
    server: {
      headers,
      ...(host ? { host } : {}),
      ...(port == null ? {} : { port }),
      strictPort,
      fs: {
        allow: [repoRoot],
      },
    },
    preview: {
      headers,
    },
  });
}

export default createBenchViteConfig();
