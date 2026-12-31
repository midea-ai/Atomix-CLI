/**
 * shellRun 测试（node:test，经 tsx --test 运行）。
 * 纯逻辑（parseBangCommand / truncateLines）+ 真实子进程的
 * 执行 / 超时终止 / 转后台 / 强杀路径（用短 timeoutMs，不真等 30 秒）。
 */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { parseBangCommand, splitBangInput, runShellCommand, truncateLines, summarizeShellResult } from '../src/shellRun';

const noTimeout = async () => 'wait' as const;

test('parseBangCommand：半角/全角前缀与非命令输入', () => {
  assert.equal(parseBangCommand('!ls -la'), 'ls -la');
  assert.equal(parseBangCommand('！ls -la'), 'ls -la');
  assert.equal(parseBangCommand('! git status'), 'git status');
  assert.equal(parseBangCommand('!'), '');
  assert.equal(parseBangCommand('！'), '');
  assert.equal(parseBangCommand('ls'), null);
  assert.equal(parseBangCommand('/help'), null);
  // 只归一开头的全角 ！，命令体内的全角字符保持原样
  assert.equal(parseBangCommand('!ls 说明！.txt'), 'ls 说明！.txt');
});

test('bang syntax is recognized only at the start of the original submission', () => {
  for (const prefix of ['!', '！']) {
    for (const before of [' ', '\t', '\n', '\r\n', '正文', '正文\n', '中文！\n  ']) {
      assert.equal(splitBangInput(before + prefix + 'pwd'), null);
    }
    for (const newline of ['\n', '\r', '\r\n']) {
      const draft = '!second' + newline + '！third';
      const input = prefix + 'echo hello! ！' + newline + draft;
      assert.deepEqual(splitBangInput(input), { command: 'echo hello! ！', draft });
      assert.equal(parseBangCommand(input), 'echo hello! ！');
      assert.deepEqual(splitBangInput(prefix + newline + 'pwd'), { command: '', draft: 'pwd' });
    }
  }
});

test('truncateLines：短输出原样，长输出头尾截断', () => {
  assert.deepEqual(truncateLines('a\nb\n'), { text: 'a\nb', omitted: 0 });
  const long = Array.from({ length: 50 }, (_, i) => `L${i}`).join('\n');
  const r = truncateLines(long, 3, 3);
  assert.equal(r.omitted, 44);
  assert.equal(r.text, 'L0\nL1\nL2\n… 省略 44 行 …\nL47\nL48\nL49');
});

test('runShellCommand：正常退出，stdout/stderr 合并', async () => {
  const r = await runShellCommand('echo hi; echo err >&2', { cwd: process.cwd(), onTimeout: noTimeout });
  assert.equal(r.status, 'exited');
  assert.equal(r.exitCode, 0);
  assert.match(r.output, /hi/);
  assert.match(r.output, /err/);
  assert.equal(summarizeShellResult(r).error, false);
});

test('runShellCommand：非零退出码标记 error', async () => {
  const r = await runShellCommand('exit 3', { cwd: process.cwd(), onTimeout: noTimeout });
  assert.equal(r.exitCode, 3);
  assert.equal(summarizeShellResult(r).error, true);
});

test('runShellCommand：超时选择终止 → killed', async () => {
  const r = await runShellCommand('sleep 10', {
    cwd: process.cwd(),
    timeoutMs: 200,
    onTimeout: async () => 'kill',
  });
  assert.equal(r.status, 'killed');
});

test('runShellCommand：超时选择转后台 → detached，进程仍存活', async () => {
  const r = await runShellCommand('sleep 10', {
    cwd: process.cwd(),
    timeoutMs: 200,
    onTimeout: async () => 'detach',
  });
  assert.equal(r.status, 'detached');
  assert.ok(r.pid);
  // 进程组仍存活（signal 0 探测），随后清理
  assert.doesNotThrow(() => process.kill(-r.pid!, 0));
  process.kill(-r.pid!, 'SIGKILL');
});

test('runShellCommand：registerKill 强杀（Esc 语义）', async () => {
  let kill: (() => void) | null = null;
  const p = runShellCommand('sleep 10', {
    cwd: process.cwd(),
    timeoutMs: 5000,
    onTimeout: noTimeout,
    registerKill: (k) => (kill = k),
  });
  setTimeout(() => kill?.(), 100);
  const r = await p;
  assert.equal(r.status, 'killed');
  assert.ok(r.durationMs < 4000);
});

test('runShellCommand：超时询问期间强杀 → 撤销询问（signal abort）并返回 killed', async () => {
  let kill: (() => void) | null = null;
  let aborted = false;
  const r = await runShellCommand('sleep 10', {
    cwd: process.cwd(),
    timeoutMs: 100,
    registerKill: (k) => (kill = k),
    // 询问挂起不作答，模拟用户在卡片上按 Esc 强杀
    onTimeout: ({ signal }) =>
      new Promise((resolve) => {
        signal.addEventListener(
          'abort',
          () => {
            aborted = true;
            resolve('wait');
          },
          { once: true },
        );
        setTimeout(() => kill?.(), 100);
      }),
  });
  assert.equal(r.status, 'killed');
  assert.equal(aborted, true);
});

test('runShellCommand：超时询问期间进程自行退出 → 撤销询问并返回 exited', async () => {
  let aborted = false;
  const r = await runShellCommand('sleep 0.3', {
    cwd: process.cwd(),
    timeoutMs: 100,
    onTimeout: ({ signal }) =>
      new Promise((resolve) =>
        signal.addEventListener(
          'abort',
          () => {
            aborted = true;
            resolve('wait');
          },
          { once: true },
        ),
      ),
  });
  assert.equal(r.status, 'exited');
  assert.equal(r.exitCode, 0);
  assert.equal(aborted, true);
});

test('runShellCommand：ANSI 颜色码与 \\r 清洗', async () => {
  const r = await runShellCommand(`printf '\\033[31mred\\033[0m\\r\\n'`, { cwd: process.cwd(), onTimeout: noTimeout });
  assert.equal(r.output, 'red\n');
});
