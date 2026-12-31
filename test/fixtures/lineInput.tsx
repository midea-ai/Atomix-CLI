/** 用真实 Ink 事件链验证粘贴与紧随按键的 React 状态顺序。 */
import React from 'react';
import { render } from 'ink';
import { PassThrough } from 'node:stream';
import assert from 'node:assert/strict';
import { LineInput } from '../../src/tui/components/LineInput';

const pause = (ms = 50) => new Promise((resolve) => setTimeout(resolve, ms));
// React 开发构建的 "Maximum update depth exceeded" 走 console.error；计数以便断言输入队列排空不触发它
let depthWarnings = 0;
const rawError = console.error;
console.error = (...args: unknown[]) => {
  if (String(args[0]).includes('Maximum update depth')) depthWarnings++;
  else rawError(...args);
};
const start = '\x1b[200~';
const end = '\x1b[201~';
async function submit(chunks: Array<string | [string, number]>, commands: string[] = [], tabFill?: string): Promise<string[]> {
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
  const stdout = Object.assign(new PassThrough(), { columns: 80, rows: 24 });
  stdout.resume();
  const submitted: string[] = [];
  const app = render(<LineInput onSubmit={(v) => submitted.push(v)} commands={commands} tabFill={tabFill} />, {
    stdin: stdin as unknown as NodeJS.ReadStream,
    stdout: stdout as unknown as NodeJS.WriteStream,
    stderr: stdout as unknown as NodeJS.WriteStream,
    exitOnCtrlC: false,
    debug: true,
  });
  try {
    await pause();
    for (const item of chunks) {
      const [chunk, ms] = typeof item === 'string' ? [item, 50] : item;
      stdin.write(chunk);
      await pause(ms);
    }
    // 每个用例都以 Enter 收尾：等到真的提交再返回（上限 5s）。队列逐帧排空，
    // 上百个按键在并行跑测试的机器上不一定能在固定等待时间内消费完。
    for (let i = 0; i < 100 && submitted.length === 0; i++) await pause();
    return submitted;
  } finally {
    app.unmount();
    stdin.destroy();
    stdout.destroy();
  }
}

assert.deepEqual(await submit([start + 'hello\x1b[20', '1~', '\r']), ['hello']);
assert.deepEqual(await submit([start + 'hello' + end + 'x', '\r']), ['hellox']);
assert.deepEqual(await submit([start + 'hello' + end + 'x\r']), ['hellox']);
assert.deepEqual(await submit([['a'.repeat(256), 5], 'z', '\r']), ['a'.repeat(256) + 'z ']);
assert.deepEqual(await submit([['a'.repeat(256), 5], '\r']), ['a'.repeat(256) + ' ']);
// 光标和删除事件同样必须等粘贴上屏；Delete 与退格仍各自保留方向。
assert.deepEqual(await submit([start + 'abc' + end + '\x1b[D\x1b[3~\x7f\r']), ['a']);
assert.deepEqual(await submit(['ab', ['\x1b', 100], 'c', '\r']), ['abc']);
// 一个 chunk 解析出上百个按键（慢帧期间键盘重复合并）：必须全部按序消费，且不能把
// React 的被动效应嵌套计数推过 50（否则报 Maximum update depth exceeded）。
assert.deepEqual(await submit(['abc', ['\x1b[D'.repeat(200), 300], 'x', '\r']), ['xabc']);
assert.equal(depthWarnings, 0);
// slash 菜单：↓ 主动选中第二项后 Enter 执行它；一旦编辑过文本（即使退格恢复成原文本），
// 旧选择必须永久作废，Enter 提交原始输入而不是复活之前选中的命令。
const cmds = ['/help', '/history'];
assert.deepEqual(await submit(['/h', '\x1b[B', '\r'], cmds), ['/history']);
assert.deepEqual(await submit(['/h', '\x1b[B', 'x', '\x7f', '\r'], cmds), ['/h']);
assert.equal(depthWarnings, 0);
// 下一步建议:空输入 Tab 填入(不提交,可继续编辑);已有文本时 Tab 不覆盖;slash 菜单优先于填入
assert.deepEqual(await submit(['\t', ' now', '\r'], [], 'run tests'), ['run tests now']);
assert.deepEqual(await submit(['ab', '\t', '\r'], [], 'run tests'), ['ab']);
assert.deepEqual(await submit(['/he', '\t', '\r'], cmds, 'run tests'), ['/help ']);
