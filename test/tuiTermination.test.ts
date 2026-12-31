import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import * as os from 'node:os';
import * as fs from 'node:fs';
import * as path from 'node:path';

// Exercise the real TUI startup failure paths, pausing core disposal to race signals.
// Ink and App are stubbed because these paths exit before mounting the UI.
const script = `
const mode = process.env.ATOMIX_TEST_EXIT_MODE;
const Module = require('node:module');
const load = Module._load;
Module._load = function(id, ...args) {
  if (id === 'ink') return { render() { throw new Error('Unexpected UI mount'); } };
  return load.call(this, id, ...args);
};
const appPath = require.resolve('./src/tui/App.tsx');
require.cache[appPath] = { id: appPath, filename: appPath, loaded: true, exports: { App() {} } };
for (const signal of ['SIGTERM', 'SIGHUP']) process.on(signal, () => process.send('signal'));
const sessionPath = require.resolve('./src/session.ts');
const session = require(sessionPath);
require.cache[sessionPath].exports = {
  ...session,
  createSessionCore(options) {
    const handle = session.createSessionCore({ ...options, multiSession: true });
    const dispose = handle.core.dispose.bind(handle.core);
    let pending;
    handle.core.dispose = () => pending ??= (async () => {
      process.send('disposing');
      await new Promise(resolve => process.once('message', resolve));
      await dispose();
    })();
    return handle;
  },
  async startSession() {
    if (mode === 'init-failure') throw new Error('simulated initialization failure');
    return { on() {}, ready: { sessionId: 'exit-test', usage: {}, projectInputHistory: [] }, noteItems: [] };
  },
};
const wizardPath = require.resolve('./src/modelWizard.ts');
const wizard = require(wizardPath);
require.cache[wizardPath].exports = { ...wizard, ensureModelConfigured: async () => mode !== 'wizard-cancel' };
require('./src/tui/index.tsx').startTui(process.cwd()).catch(error => { console.error(error); process.exit(1); });
`;

for (const input of ['init-failure', 'wizard-cancel'] as const) {
  for (const signal of [undefined, 'SIGTERM', 'SIGHUP'] as const) {
    test(`TUI ${input}: disposal race exits with ${signal ?? 'normal status'}`, { timeout: 20000 }, async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atomix-tui-exit-'));
      const child = spawn(process.execPath, ['--import', 'tsx', '-e', script], {
        cwd: path.resolve(__dirname, '..'),
        env: { ...process.env, ATOMIX_TEST_EXIT_MODE: input, ATOMIX_ROOT: root, ATOMIX_LLM_LOG_ROOT: path.join(root, 'logs') },
        stdio: ['pipe', 'ignore', 'pipe', 'ipc'],
      });
      let stderr = '';
      child.stderr!.on('data', chunk => { stderr += chunk; });
      const exited = once(child, 'exit');
      async function message(expected: string) {
        const result = await Promise.race([
          once(child, 'message'),
          exited.then(([code]) => { throw new Error(`Exited early (${code}): ${stderr}`); }),
        ]);
        assert.equal(result[0], expected);
      }
      try {
        await message('disposing');
        if (signal) {
          const received = message('signal');
          child.kill(signal);
          await received;
        }
        child.send('finish disposal');
        const [code] = await exited;
        assert.equal(code, signal ? 128 + os.constants.signals[signal] : 1, stderr);
      } finally {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGKILL');
          await exited;
        }
        fs.rmSync(root, { recursive: true, force: true });
      }
    });
  }
}
