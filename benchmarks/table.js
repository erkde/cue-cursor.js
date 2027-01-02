export function parseCliArgs(argv) {
  const options = {
    models: [],
    fixture: null,
    script: null,
    out: null,
    chrome: null,
    transcripts: false,
    list: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (arg === '--list' || arg === '-l') {
      options.list = true;
    } else if (arg === '--transcripts') {
      options.transcripts = true;
    } else if (arg === '--fixture' || arg === '-f') {
      options.fixture = argv[++i] ?? null;
      if (!options.fixture) throw new Error('Missing value for --fixture');
    } else if (arg === '--script' || arg === '-s') {
      options.script = argv[++i] ?? null;
      if (!options.script) throw new Error('Missing value for --script');
    } else if (arg === '--out' || arg === '-o') {
      options.out = argv[++i] ?? null;
      if (!options.out) throw new Error('Missing value for --out');
    } else if (arg === '--chrome') {
      options.chrome = argv[++i] ?? null;
      if (!options.chrome) throw new Error('Missing value for --chrome');
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}`);
    } else {
      for (const token of arg.split(',')) {
        const trimmed = token.trim();
        if (trimmed) options.models.push(trimmed);
      }
    }
  }

  return options;
}

function fmt(value) {
  return value == null ? '—' : String(value);
}

export function formatComparisonTable(results) {
  if (!results.length) return 'No benchmark results.';

  const headers = [
    { key: 'model', label: 'Model', align: 'left' },
    { key: 'cov', label: 'Cov', align: 'right' },
    { key: 'infer', label: 'Infer p50/p90', align: 'right' },
    { key: 'pass', label: 'Pass p50/p90', align: 'right' },
    { key: 'gap', label: 'Gap p50/p90/max', align: 'right' },
    { key: 'stalls', label: '>2s', align: 'right' },
    { key: 'step', label: 'Step p50/p90/max', align: 'right' },
    { key: 'jumps', label: 'Jumps>5', align: 'right' },
    { key: 'back', label: 'Back', align: 'right' },
    { key: 'unm', label: 'Unm', align: 'right' },
  ];

  const rows = results.map((run) => ({
    model: run.label || run.modelId,
    cov: `${run.scriptCompletionPct ?? 0}%${run.tabHiddenCount ? '!' : ''}`,
    infer: `${fmt(run.inferP50Ms)}/${fmt(run.inferP90Ms)} ms`,
    pass: run.passCount ? `${fmt(run.passInferP50Ms)}/${fmt(run.passInferP90Ms)} ms` : '—',
    gap: `${fmt(run.speechGapP50Ms)}/${fmt(run.speechGapP90Ms)}/${fmt(run.speechGapMaxMs)} ms`,
    stalls: String(run.speechGapsOver2s ?? 0),
    step: `${fmt(run.cursorStepP50Words)}/${fmt(run.cursorStepP90Words)}/${fmt(run.cursorStepMaxWords)}`,
    jumps: String(run.jumpsOver5Words ?? 0),
    back: String(run.backwardMoves ?? 0),
    unm: String(run.matchOutcomes?.unmatched ?? 0),
  }));

  const widths = Object.fromEntries(
    headers.map((col) => [
      col.key,
      Math.max(col.label.length, ...rows.map((row) => row[col.key].length)),
    ]),
  );

  const pad = (text, col) =>
    col.align === 'right' ? text.padStart(widths[col.key]) : text.padEnd(widths[col.key]);

  const headerLine = headers.map((col) => pad(col.label, col)).join('  ');
  const ruleLine = headers.map((col) => '─'.repeat(widths[col.key])).join('  ');
  const bodyLines = rows.map((row) => headers.map((col) => pad(row[col.key], col)).join('  '));

  const first = results[0];
  const meta = [
    `Fixture: ${first.inputSource.replace(/^file:/, '')}`,
    `Script: ${first.scriptWordCount} words`,
    `Duration: ${(first.durationMs / 1000).toFixed(1)}s`,
    ...(first.hardwareConcurrency ? [`CPU cores: ${first.hardwareConcurrency}`] : []),
  ].join(' · ');

  return [meta, '', headerLine, ruleLine, ...bodyLines].join('\n');
}
