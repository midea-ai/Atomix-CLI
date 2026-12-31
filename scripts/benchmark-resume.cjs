#!/usr/bin/env node
// Synthetic history only. Run after core build; no models, plugins or user data are loaded.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const args = process.argv.slice(2);
function option(name, fallback) { const i = args.indexOf(name); return i < 0 ? fallback : args[i + 1]; }
const count = Number(option('--count', 100));
const mb = Number(option('--mb', 1));
const runs = Number(option('--runs', 10));
if (![count, mb, runs].every(v => Number.isInteger(v) && v > 0)) throw new Error('count, mb and runs must be positive integers');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atomix-resume-benchmark-'));
process.env.ATOMIX_ROOT = path.join(root, 'storage');
process.env.ATOMIX_LLM_LOG_ROOT = path.join(root, 'llm');
const core = path.resolve(option('--core', path.dirname(path.dirname(require.resolve('atomix-core')))));
const baseline = option('--baseline-core', undefined);
const sessionId = 'benchmark';
const directory = path.join(root, 'history');
const points = path.join(directory, 'session-data', sessionId, 'checkpoints');
const readFileSync = fs.readFileSync;
try {
  fs.mkdirSync(points, { recursive: true });
  if (!args.includes('--no-assets')) fs.mkdirSync(path.join(directory, 'session-data', sessionId, 'assets', 'command-logs'), { recursive: true });
  const messages = Array.from({ length: 100 }, (_, i) => ({ type: i % 2 ? 'assistant' : 'user', uuid: `m${i}`, message: {
    role: i % 2 ? 'assistant' : 'user', content: [{ type: 'text', text: 'x'.repeat(Math.floor(mb * 1024 * 1024 / 100)) }],
  } }));
  for (let i = 1; i <= count; i++) fs.writeFileSync(path.join(points, `c${i}.json`), JSON.stringify({
    schemaVersion: 1, sessionId, checkpointId: `c${i}`, historyRevision: i, createdAt: i,
    kind: 'assistant_completed', continuation: 'awaiting_user', messages, todos: [], commandLogs: [],
  }));
  function measure(coreDir, legacy) {
    const { CheckpointStore } = require(path.join(coreDir, 'dist/util/checkpoints.js'));
    const { collectOrphanCommandLogs } = require(path.join(coreDir, 'dist/util/commandLogRecovery.js'));
    let reads = 0, bytes = 0;
    fs.readFileSync = function(file, ...rest) {
      const result = readFileSync.call(this, file, ...rest);
      if (String(file).startsWith(points + path.sep)) { reads++; bytes += Buffer.byteLength(result); }
      return result;
    };
    const open = () => {
      if (legacy) collectOrphanCommandLogs({ directory, sessionId });
      return new CheckpointStore(directory, sessionId, true);
    };
    const firstStart = performance.now();
    open();
    const firstOpenMs = performance.now() - firstStart;
    const samples = [];
    reads = 0; bytes = 0;
    for (let i = 0; i < runs; i++) { const start = performance.now(); open(); samples.push(performance.now() - start); }
    samples.sort((a, b) => a - b);
    fs.readFileSync = readFileSync;
    return { mode: legacy ? 'baseline-with-startup-gc' : 'indexed-no-startup-gc', firstOpenMs,
      medianMs: samples[Math.floor(runs / 2)], p95Ms: samples[Math.ceil(runs * .95) - 1], maxMs: samples.at(-1),
      checkpointReadsPerRun: reads / runs, checkpointMiBPerRun: bytes / runs / 1048576,
      processMaxRssKiB: process.resourceUsage().maxRSS };
  }
  const results = [];
  if (baseline) results.push(measure(path.resolve(baseline), true));
  results.push(measure(core, false));
  console.log(JSON.stringify({ count, approxCheckpointMiB: mb, runs, assets: !args.includes('--no-assets'), cache: 'warm filesystem; first open reported separately', results }, null, 2));
} finally { fs.readFileSync = readFileSync; fs.rmSync(root, { recursive: true, force: true }); }
