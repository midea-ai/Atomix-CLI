/**
 * 恢复会话时接管其他主机留下的写租约(src/sessionTakeover.ts)与 SIGTERM / SIGHUP 清理(src/terminationCleanup.ts)。
 */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { SessionInUseError, type AtomixCore } from 'atomix-core';
import { createSessionWithTakeover, takeoverNotice } from '../src/sessionTakeover';
import { tFor } from '../src/errText';
import { withTerminationCleanup } from '../src/terminationCleanup';

const REMOTE = 'ffffffffffffffff';

function fixture(local = false) {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'atomix-takeover-'));
  const lockDirectory = path.join(project, '.session-writers', 's1');
  fs.mkdirSync(lockDirectory, { recursive: true });
  const ticket = `${REMOTE}.4312-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.ticket`;
  const file = path.join(lockDirectory, ticket);
  fs.writeFileSync(file, '1');
  const error = new SessionInUseError('s1', [{ ticket, host: REMOTE, pid: 4312, local, hostname: 'gpu-02', openedAt: 1_700_000_000_000 }], lockDirectory);
  let calls = 0;
  const core = {
    async createSession() { if (++calls === 1) throw error; },
  } as unknown as AtomixCore;
  return { core, file, error, calls: () => calls, cleanup: () => fs.rmSync(project, { recursive: true, force: true }) };
}

test('确认后移除其他主机的票据并重试;传给确认回调的信息不含票据文件名', async () => {
  const f = fixture();
  try {
    let seen: unknown;
    await createSessionWithTakeover(f.core, 's1', async (holders) => { seen = holders; return true; });
    assert.deepEqual(seen, [{ host: REMOTE, pid: 4312, hostname: 'gpu-02', openedAt: 1_700_000_000_000 }]);
    assert.equal(fs.existsSync(f.file), false);
    assert.equal(f.calls(), 2);
  } finally { f.cleanup(); }
});

test('拒绝接管:原错误抛出,票据保留,不重试', async () => {
  const f = fixture();
  try {
    await assert.rejects(createSessionWithTakeover(f.core, 's1', async () => false), (e) => e === f.error);
    assert.equal(fs.existsSync(f.file), true);
    assert.equal(f.calls(), 1);
  } finally { f.cleanup(); }
});

test('未提供确认回调(headless)或占用者在本机:不询问,直接抛出', async () => {
  for (const [local, withConfirm] of [[false, false], [true, true]] as const) {
    const f = fixture(local);
    try {
      let asked = false;
      await assert.rejects(createSessionWithTakeover(f.core, 's1', withConfirm ? async () => { asked = true; return true; } : undefined), (e) => e === f.error);
      assert.equal(asked, false);
      assert.equal(fs.existsSync(f.file), true);
    } finally { f.cleanup(); }
  }
});

test('其他错误原样抛出', async () => {
  const boom = new Error('boom');
  const core = { async createSession() { throw boom; } } as unknown as AtomixCore;
  await assert.rejects(createSessionWithTakeover(core, 's1', async () => true), (e) => e === boom);
});

test('接管说明包含主机名、pid 与风险提示;旧票据退回主机哈希', () => {
  const text = takeoverNotice(tFor('zh-CN'), [{ host: REMOTE, hostname: 'gpu-02', pid: 4312, openedAt: 1_700_000_000_000 }, { host: REMOTE, pid: 7 }]);
  assert.match(text, /gpu-02（pid 4312/);
  assert.match(text, new RegExp(REMOTE + '（pid 7，未知 打开）'));
  assert.match(text, /历史会损坏/);
});

const CLEANUP_MODULE = JSON.stringify(path.resolve(__dirname, '../src/terminationCleanup.ts'));

function runChild(body: string) {
  const script = 'const { installTerminationCleanup, withTerminationCleanup } = require(' + CLEANUP_MODULE + ');' + body + ";process.send('ready');setInterval(() => {}, 1000);";
  return spawn(process.execPath, ['--import', 'tsx', '-e', script], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
}

test('startup failure cleans resources and restores signal listeners before fallback', async () => {
  const before = (['SIGTERM', 'SIGHUP'] as const).map(signal => process.listeners(signal));
  const failure = new Error('wizard failed before render');
  let cleaned = 0;
  await assert.rejects(withTerminationCleanup(async () => { cleaned++; }, async () => {
    throw failure;
  }), error => error === failure);
  assert.equal(cleaned, 1);
  assert.deepEqual((['SIGTERM', 'SIGHUP'] as const).map(signal => process.listeners(signal)), before);
});

test('cleanup failure also uninstalls entry point signal listeners', async () => {
  const before = (['SIGTERM', 'SIGHUP'] as const).map(signal => process.listeners(signal));
  await assert.rejects(withTerminationCleanup(async () => { throw new Error('cleanup failed'); }, async () => {}), /cleanup failed/);
  assert.deepEqual((['SIGTERM', 'SIGHUP'] as const).map(signal => process.listeners(signal)), before);
});

test('signal after startup fallback waits for the current entry point cleanup', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atomix-fallback-'));
  const marker = path.join(dir, 'cleaned');
  const child = runChild(`
    withTerminationCleanup(async () => {}, async () => { throw new Error('startup failed'); })
      .catch(() => {
        installTerminationCleanup(async () => {
          await new Promise(r => setTimeout(r, 50));
          require('fs').writeFileSync(${JSON.stringify(marker)}, 'ok');
        });
        process.kill(process.pid, 'SIGTERM');
      });
  `);
  try {
    const [code] = await once(child, 'exit');
    assert.equal(code, 128 + os.constants.signals.SIGTERM);
    assert.equal(fs.readFileSync(marker, 'utf8'), 'ok');
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('signal during normal cleanup shares cleanup and preserves signal exit status', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atomix-cleanup-race-'));
  const marker = path.join(dir, 'cleaned');
  const child = runChild(`
    let calls = 0;
    withTerminationCleanup(async () => {
      calls++;
      process.kill(process.pid, 'SIGTERM');
      await new Promise(r => setTimeout(r, 50));
      require('fs').writeFileSync(${JSON.stringify(marker)}, String(calls));
    }, async () => {}).then(() => process.exit(0));
  `);
  try {
    const [code] = await once(child, 'exit');
    assert.equal(code, 128 + os.constants.signals.SIGTERM);
    assert.equal(fs.readFileSync(marker, 'utf8'), '1');
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

for (const signal of ['SIGTERM', 'SIGHUP'] as const) {
  test(`${signal}:清理完成后以 128+signo 退出`, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atomix-term-'));
    const marker = path.join(dir, 'cleaned');
    const child = runChild('installTerminationCleanup(async () => { await new Promise(r => setTimeout(r, 50)); require("fs").writeFileSync(' + JSON.stringify(marker) + ', "ok"); });');
    try {
      await once(child, 'message');
      child.kill(signal);
      const [code] = await once(child, 'exit');
      assert.equal(code, 128 + os.constants.signals[signal]);
      assert.equal(fs.readFileSync(marker, 'utf8'), 'ok');
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

test('清理卡住时到时限强制退出', async () => {
  const child = runChild('installTerminationCleanup(() => new Promise(() => {}), 200);');
  try {
    await once(child, 'message');
    child.kill('SIGTERM');
    const [code] = await once(child, 'exit');
    assert.equal(code, 128 + os.constants.signals.SIGTERM);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
});

test('signal timeout with stuck MCP cleanup leaves no session writer ticket', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atomix-term-lease-'));
  const coreDir = path.dirname(require.resolve('atomix-core'));
  const child = runChild(`
    (async () => {
      const { SemaSession } = require(${JSON.stringify(path.join(coreDir, 'core/SemaSession.js'))});
      const { acquireSessionWriteLease } = require(${JSON.stringify(path.join(coreDir, 'util/sessionWriteLease.js'))});
      const session = new SemaSession({ workingDir: ${JSON.stringify(dir)}, skipMCPInit: true });
      await session.configPromise;
      session.engine.historyLease = await acquireSessionWriteLease(${JSON.stringify(dir)}, 'held');
      session.instanceMCPManager.dispose = () => new Promise(() => {});
      installTerminationCleanup(() => session.dispose(), 200);
      process.kill(process.pid, 'SIGTERM');
    })().catch(error => { console.error(error); process.exit(1); });
  `);
  try {
    const [code] = await once(child, 'exit');
    assert.equal(code, 128 + os.constants.signals.SIGTERM);
    assert.deepEqual(fs.readdirSync(path.join(dir, '.session-writers', 'held')), []);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
