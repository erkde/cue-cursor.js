import { createCue } from '../src/index.js';
import { FileAudioFeed } from './audio-source.js';
import { getModelSpec, MODELS } from './models.js';
import { BenchmarkRecorder, formatRunSummary } from './recorder.js';

const STORAGE_SCRIPT = 'cue-bench-script';
const STORAGE_RUNS = 'cue-bench-runs';
const STORAGE_INPUT_MODE = 'cue-bench-input-mode';
const STORAGE_FIXTURE = 'cue-bench-fixture';
const STORAGE_MONITOR = 'cue-bench-monitor';

const modelSelect = document.querySelector('#model');
const inputModeSelect = document.querySelector('#input-mode');
const runLabelInput = document.querySelector('#run-label');
const fileControls = document.querySelector('#file-controls');
const fixtureSelect = document.querySelector('#fixture-select');
const audioFileInput = document.querySelector('#audio-file');
const fileStatus = document.querySelector('#file-status');
const monitorCheckbox = document.querySelector('#monitor-audio');
const scriptInput = document.querySelector('#script');
const resetScriptButton = document.querySelector('#reset-script');
const includeTranscriptCheckbox = document.querySelector('#include-transcript');
const loadButton = document.querySelector('#load');
const startButton = document.querySelector('#start');
const stopButton = document.querySelector('#stop');
const downloadButton = document.querySelector('#download');
const downloadAllButton = document.querySelector('#download-all');
const clearRunsButton = document.querySelector('#clear-runs');
const statusEl = document.querySelector('#status');
const metricsEl = document.querySelector('#metrics');
const playbackWrap = document.querySelector('#playback-wrap');
const playbackProgress = document.querySelector('#playback-progress');
const playbackTime = document.querySelector('#playback-time');
const transcriptEl = document.querySelector('#transcript');
const summaryEl = document.querySelector('#summary');
const runsBody = document.querySelector('#runs-body');
const prompterEl = document.querySelector('#prompter');

const url = new URL(window.location.href);
const modelSpec = getModelSpec(url.searchParams.get('model'));

for (const spec of MODELS) {
  const option = document.createElement('option');
  option.value = spec.id;
  option.textContent = spec.label;
  modelSelect.append(option);
}
modelSelect.value = modelSpec.id;
runLabelInput.value = modelSpec.label;

inputModeSelect.value = window.sessionStorage.getItem(STORAGE_INPUT_MODE) ?? 'file';
monitorCheckbox.checked = window.sessionStorage.getItem(STORAGE_MONITOR) === '1';

const recorder = new BenchmarkRecorder();
const fileFeed = new FileAudioFeed();

let defaultScriptText = '';
let wordElements = [];
let running = false;
let pendingRunMeta = null;
let selectedFileBuffer = null;
let selectedFileName = '';
let latestResult = null;
let sessionRuns = loadStoredRuns();

function loadStoredRuns() {
  try {
    const raw = window.sessionStorage.getItem(STORAGE_RUNS);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function saveStoredRuns() {
  try {
    window.sessionStorage.setItem(STORAGE_RUNS, JSON.stringify(sessionRuns));
  } catch {
    const compact = sessionRuns.map(({ transcriptSamples: _samples, ...rest }) => rest);
    try {
      window.sessionStorage.setItem(STORAGE_RUNS, JSON.stringify(compact));
    } catch {
      // Ignore storage quota errors in private browsing.
    }
  }
}

function formatBytes(bytes) {
  return `${(bytes / 1_048_576).toFixed(1)} MB`;
}

function formatTime(seconds) {
  const total = Math.max(0, Math.round(seconds));
  const mins = Math.floor(total / 60);
  const secs = String(total % 60).padStart(2, '0');
  return `${mins}:${secs}`;
}

function downloadJson(data, filename) {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = objectUrl;
  link.download = filename;
  link.click();
  URL.revokeObjectURL(objectUrl);
}

function showPass({ audioMs, inferenceMs }) {
  recorder.observePass({ audioMs, inferenceMs });
  metricsEl.textContent = `Pass: ${audioMs ?? '—'} ms audio · ${inferenceMs.toFixed(1)} ms inference`;
}

const cue = createCue({
  script: '',
  model: modelSpec.create({ onPass: showPass }),
});

function renderScript() {
  prompterEl.replaceChildren();
  wordElements = cue.words.map((word) => {
    const span = document.createElement('span');
    span.className = 'word';
    span.dataset.position = String(word.index);
    span.textContent = `${word.text} `;
    prompterEl.append(span);
    return span;
  });
  showPosition(cue.position);
}

function showPosition(position) {
  for (let i = 0; i < wordElements.length; i += 1) {
    wordElements[i].classList.toggle('past', i < position);
    wordElements[i].classList.toggle('current', i === position);
  }
  wordElements[position]?.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

function syncInputModeUi() {
  const isFile = inputModeSelect.value === 'file';
  fileControls.hidden = !isFile;
  if (!running) playbackWrap.hidden = true;
}

function setControlsLocked(locked) {
  startButton.disabled = locked;
  stopButton.disabled = !locked;
  modelSelect.disabled = locked;
  inputModeSelect.disabled = locked;
  fixtureSelect.disabled = locked;
  audioFileInput.disabled = locked;
  monitorCheckbox.disabled = locked;
  runLabelInput.disabled = locked;
  loadButton.disabled = locked;
  resetScriptButton.disabled = locked;
  scriptInput.disabled = locked;
  includeTranscriptCheckbox.disabled = locked;
}

function renderRunsTable() {
  runsBody.replaceChildren();
  downloadAllButton.disabled = sessionRuns.length === 0;
  clearRunsButton.disabled = sessionRuns.length === 0;

  if (!sessionRuns.length) {
    const row = document.createElement('tr');
    const cell = document.createElement('td');
    cell.colSpan = 12;
    cell.className = 'empty';
    cell.textContent = 'Run two or more models to compare side by side.';
    row.append(cell);
    runsBody.append(row);
    return;
  }

  for (let i = sessionRuns.length - 1; i >= 0; i -= 1) {
    const run = sessionRuns[i];
    const row = document.createElement('tr');
    const cells = [
      run.label,
      run.inputSource,
      `${Math.round(run.durationMs / 1000)}s`,
      `${run.scriptCompletionPct ?? 0}%${run.tabHiddenCount ? ' (hidden)' : ''}`,
      `${run.inferP50Ms ?? '—'}/${run.inferP90Ms ?? '—'} ms`,
      run.passCount ? `${run.passInferP50Ms ?? '—'}/${run.passInferP90Ms ?? '—'} ms` : '—',
      `${run.speechGapP50Ms ?? '—'}/${run.speechGapP90Ms ?? '—'}/${run.speechGapMaxMs ?? '—'} ms`,
      String(run.speechGapsOver2s),
      `${run.cursorStepP50Words ?? '—'}/${run.cursorStepP90Words ?? '—'}/${run.cursorStepMaxWords}`,
      String(run.jumpsOver5Words),
      String(run.backwardMoves),
    ];
    for (const text of cells) {
      const td = document.createElement('td');
      td.textContent = text;
      row.append(td);
    }
    const actionTd = document.createElement('td');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'small';
    btn.textContent = 'JSON';
    btn.addEventListener('click', () => {
      const slug = run.modelId || 'run';
      downloadJson(run, `cue-bench-${slug}-${i + 1}.json`);
    });
    actionTd.append(btn);
    row.append(actionTd);
    runsBody.append(row);
  }
}

async function finishRun(reason) {
  const result = recorder.finish();
  running = false;
  pendingRunMeta = null;
  await fileFeed.cleanup();
  await cue.stop().catch(() => {});
  setControlsLocked(false);

  if (result) {
    latestResult = result;
    sessionRuns.push(result);
    saveStoredRuns();
    summaryEl.textContent = formatRunSummary(result);
    downloadButton.disabled = false;
    renderRunsTable();
    statusEl.textContent = reason;
  }
}

async function abortRun(message) {
  if (recorder.active) recorder.finish();
  running = false;
  pendingRunMeta = null;
  await fileFeed.cleanup();
  await cue.stop().catch(() => {});
  setControlsLocked(false);
  statusEl.textContent = message;
}

function beginRecordingIfPending() {
  if (!pendingRunMeta || recorder.active) return;
  recorder.start(pendingRunMeta);
  pendingRunMeta = null;
}

cue.addEventListener('statechange', ({ detail }) => {
  if (detail.status === 'preparing') {
    statusEl.textContent =
      detail.phase === 'warmup'
        ? 'Warming up speech model…'
        : `Downloading ${detail.file ?? 'speech model'}${detail.loadedBytes ? ` — ${formatBytes(detail.loadedBytes)}` : '…'}`;
  } else if (detail.status === 'listening') {
    if (inputModeSelect.value === 'mic') {
      beginRecordingIfPending();
      statusEl.textContent = 'Listening on microphone (recording metrics)…';
    } else {
      statusEl.textContent = `Replaying ${selectedFileName} at 1× real time…`;
    }
  } else if (detail.status === 'error') {
    void abortRun(`Error: ${detail.error?.message ?? detail.error}`);
  } else if (!running) {
    statusEl.textContent = detail.status[0].toUpperCase() + detail.status.slice(1);
  }
});

cue.addEventListener('transcript', ({ detail }) => {
  recorder.observeTranscript(detail);
  transcriptEl.textContent = detail.text;
  if (!metricsEl.textContent.startsWith('Pass:')) {
    metricsEl.textContent = `Inference: ${detail.inferenceMs.toFixed(1)} ms`;
  }
});

cue.addEventListener('speechactivitychange', ({ detail }) => {
  recorder.observeSpeechActivity(detail.active);
});

cue.addEventListener('positionchange', ({ detail }) => {
  recorder.observePosition(detail);
  showPosition(detail.position);
});

cue.addEventListener('diagnostic', ({ detail }) => {
  if (detail.kind === 'inference') recorder.observeInference(detail);
  if (detail.kind === 'stream-pass') {
    recorder.observePass({ inferenceMs: detail.inferenceMs });
    metricsEl.textContent = `Pass: ${detail.inferenceMs.toFixed(1)} ms inference`;
  }
});

document.addEventListener('visibilitychange', () => {
  if (document.hidden) recorder.observeVisibilityHidden();
});

modelSelect.addEventListener('change', () => {
  window.sessionStorage.setItem(STORAGE_SCRIPT, scriptInput.value);
  url.searchParams.set('model', modelSelect.value);
  window.location.assign(url.href);
});

inputModeSelect.addEventListener('change', () => {
  window.sessionStorage.setItem(STORAGE_INPUT_MODE, inputModeSelect.value);
  syncInputModeUi();
});

monitorCheckbox.addEventListener('change', () => {
  window.sessionStorage.setItem(STORAGE_MONITOR, monitorCheckbox.checked ? '1' : '0');
});

fixtureSelect.addEventListener('change', () => {
  window.sessionStorage.setItem(STORAGE_FIXTURE, fixtureSelect.value);
  if (fixtureSelect.value) {
    audioFileInput.value = '';
    void loadFixtureAudio(fixtureSelect.value);
  }
});

audioFileInput.addEventListener('change', async () => {
  const file = audioFileInput.files?.[0];
  if (!file) return;
  fixtureSelect.value = '';
  selectedFileBuffer = await file.arrayBuffer();
  selectedFileName = file.name;
  fileStatus.textContent = `Loaded ${file.name} (${formatBytes(file.size)})`;
});

loadButton.addEventListener('click', () => {
  cue.setScript(scriptInput.value);
  window.sessionStorage.setItem(STORAGE_SCRIPT, scriptInput.value);
  transcriptEl.textContent = '';
  statusEl.textContent = `${cue.words.length} words loaded`;
  renderScript();
});

resetScriptButton.addEventListener('click', () => {
  if (!defaultScriptText) return;
  scriptInput.value = defaultScriptText;
  window.sessionStorage.removeItem(STORAGE_SCRIPT);
  cue.setScript(defaultScriptText);
  transcriptEl.textContent = '';
  statusEl.textContent = `${cue.words.length} words loaded (default script)`;
  renderScript();
});

startButton.addEventListener('click', () => {
  if (running) return;
  const mode = inputModeSelect.value;

  if (mode === 'file' && !selectedFileBuffer) {
    statusEl.textContent =
      'Select an audio file or run npm run bench:audio to generate a synthetic fixture first.';
    return;
  }

  cue.setScript(scriptInput.value);
  window.sessionStorage.setItem(STORAGE_SCRIPT, scriptInput.value);
  renderScript();
  transcriptEl.textContent = '';
  metricsEl.textContent = '';

  running = true;
  setControlsLocked(true);

  pendingRunMeta = {
    label: runLabelInput.value.trim() || modelSpec.label,
    modelId: modelSpec.id,
    inputSource: mode === 'file' ? `file:${selectedFileName}` : 'microphone',
    scriptWordCount: cue.words.length,
    includeTranscript: includeTranscriptCheckbox.checked,
  };

  if (mode === 'mic') {
    playbackWrap.hidden = true;
    statusEl.textContent = 'Starting microphone…';
    cue.start().catch(() => {});
    return;
  }

  // Prime playback context directly inside the click handler for Safari.
  fileFeed.prime();
  playbackWrap.hidden = false;
  playbackProgress.value = 0;
  playbackTime.textContent = 'Preparing…';
  statusEl.textContent = `Decoding ${selectedFileName}…`;

  void (async () => {
    try {
      const { totalDurationSeconds } = await fileFeed.install(selectedFileBuffer, {
        monitor: monitorCheckbox.checked,
        onPlaybackStart: ({ durationSeconds }) => {
          playbackProgress.max = durationSeconds;
          playbackTime.textContent = `0:00 / ${formatTime(durationSeconds)}`;
          beginRecordingIfPending();
        },
        onProgress: ({ elapsedSeconds, totalSeconds }) => {
          playbackProgress.max = totalSeconds;
          playbackProgress.value = elapsedSeconds;
          playbackTime.textContent = `${formatTime(elapsedSeconds)} / ${formatTime(totalSeconds)}`;
        },
        onEnded: () => {
          void finishRun(`Run complete (${selectedFileName}).`);
        },
      });
      playbackProgress.max = totalDurationSeconds;
      playbackTime.textContent = `0:00 / ${formatTime(totalDurationSeconds)}`;
      await cue.start();
    } catch (error) {
      await abortRun(`Error: ${error?.message ?? error}`);
    }
  })();
});

stopButton.addEventListener('click', () => {
  if (!running) return;
  void finishRun('Run stopped.');
});

downloadButton.addEventListener('click', () => {
  if (!latestResult) return;
  downloadJson(latestResult, `cue-bench-${latestResult.modelId}-${Date.now()}.json`);
});

downloadAllButton.addEventListener('click', () => {
  if (!sessionRuns.length) return;
  downloadJson(sessionRuns, `cue-bench-session-${Date.now()}.json`);
});

clearRunsButton.addEventListener('click', () => {
  sessionRuns = [];
  latestResult = null;
  window.sessionStorage.removeItem(STORAGE_RUNS);
  summaryEl.textContent = 'No completed runs yet.';
  downloadButton.disabled = true;
  renderRunsTable();
});

async function loadFixtureAudio(fixtureUrl) {
  const option = [...fixtureSelect.options].find((item) => item.value === fixtureUrl);
  const name = option?.dataset.name || fixtureUrl.split('/').pop() || 'fixture';
  fileStatus.textContent = `Loading ${name}…`;
  try {
    const response = await window.fetch(fixtureUrl);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    selectedFileBuffer = await response.arrayBuffer();
    selectedFileName = name;
    fileStatus.textContent = `Ready: ${name} (${formatBytes(selectedFileBuffer.byteLength)})`;
  } catch (error) {
    selectedFileBuffer = null;
    selectedFileName = '';
    fileStatus.textContent = `Could not load ${name}: ${error.message}`;
  }
}

async function init() {
  syncInputModeUi();
  renderRunsTable();
  if (sessionRuns.length) {
    latestResult = sessionRuns[sessionRuns.length - 1];
    summaryEl.textContent = formatRunSummary(latestResult);
    downloadButton.disabled = false;
  }

  try {
    const response = await window.fetch('/scripts/default.txt');
    if (response.ok) defaultScriptText = (await response.text()).trim();
  } catch {
    defaultScriptText = '';
  }

  const initialScript = window.sessionStorage.getItem(STORAGE_SCRIPT) ?? defaultScriptText;
  scriptInput.value = initialScript;
  cue.setScript(initialScript);
  renderScript();
  statusEl.textContent = `${cue.words.length} words loaded`;

  try {
    const response = await window.fetch('/fixtures/index.json');
    const fixtures = response.ok ? await response.json() : [];
    fixtureSelect.replaceChildren();
    if (!fixtures.length) {
      const empty = document.createElement('option');
      empty.value = '';
      empty.textContent = 'No fixtures found — run npm run bench:audio';
      fixtureSelect.append(empty);
      return;
    }

    for (const fixture of fixtures) {
      const option = document.createElement('option');
      option.value = fixture.url;
      option.dataset.name = fixture.name;
      option.textContent = `${fixture.name} (${formatBytes(fixture.sizeBytes)})`;
      fixtureSelect.append(option);
    }

    const storedFixture = window.sessionStorage.getItem(STORAGE_FIXTURE);
    const chosen = fixtures.some((f) => f.url === storedFixture) ? storedFixture : fixtures[0].url;
    fixtureSelect.value = chosen;
    await loadFixtureAudio(chosen);
  } catch {
    // Keep fallback placeholder text.
  }
}

void init();
