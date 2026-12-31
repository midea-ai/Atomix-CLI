import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import * as os from 'node:os';
import * as fs from 'node:fs';
import * as path from 'node:path';

// Exercise real REPL normal and initialization-failure exits. Only model setup/session
// assembly are stubbed; pause core disposal so a signal deterministically races it.
const script = `
const mode = process.env.ATOMIX_TEST_EXIT_MODE;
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
    if (mode === 'paste') process.stdin.emit('data', Buffer.from('!echo startup\\n'));
    if (mode === 'init-failure') throw new Error('simulated initialization failure');
    return { on() {}, ready: { sessionId: 'exit-test', usage: {}, projectInputHistory: [] }, noteItems: [] };
  },
};
const wizardPath = require.resolve('./src/modelWizard.ts');
const wizard = require(wizardPath);
require.cache[wizardPath].exports = { ...wizard, ensureModelConfigured: async () => mode !== 'wizard-cancel' };
require('./src/repl.ts').startRepl(process.cwd()).then(() => {
  process.send('ready');
}).catch(error => { console.error(error); process.exit(1); });
`;

for (const input of ['exit', 'eof', 'init-failure', 'wizard-cancel'] as const) {
  for (const signal of [undefined, 'SIGTERM', 'SIGHUP'] as const) {
    test(`REPL ${input}: disposal race exits with ${signal ?? 'normal status'}`, { timeout: 20000 }, async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atomix-repl-exit-'));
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
        if (input === 'exit' || input === 'eof') {
          await message('ready');
          const disposing = message('disposing');
          if (input === 'exit') child.stdin!.write('/exit\n');
          else child.stdin!.end();
          await disposing;
        } else {
          await message('disposing');
        }
        if (signal) {
          const received = message('signal');
          child.kill(signal);
          await received;
        }
        child.send('finish disposal');
        const [code] = await exited;
        assert.equal(code, signal ? 128 + os.constants.signals[signal] : (input === 'exit' || input === 'eof' ? 0 : 1), stderr);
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

test('REPL skips shell lines queued at startup or behind another answer on a pipe', { timeout: 20000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atomix-repl-paste-'));
  const child = spawn(process.execPath, ['--import', 'tsx', '-e', script], {
    cwd: path.resolve(__dirname, '..'),
    env: { ...process.env, ATOMIX_TEST_EXIT_MODE: 'paste', ATOMIX_LANG: 'en-US', ATOMIX_ROOT: root, ATOMIX_LLM_LOG_ROOT: path.join(root, 'logs') },
    stdio: ['pipe', 'ignore', 'pipe', 'ipc'],
    signal: t.signal,
  });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let stderr = '';
  child.stderr!.on('data', chunk => { stderr += chunk; });
  child.on('message', message => {
    if (message === 'ready') child.stdin!.write('/help\n!echo one\n！echo two\n/exit\n');
    if (message === 'disposing') child.send('finish disposal');
  });
  const [code] = await once(child, 'close');
  assert.equal(code, 0, stderr);
  assert.equal(stderr.match(/Skipped a buffered shell command/g)?.length, 3, stderr);
});
