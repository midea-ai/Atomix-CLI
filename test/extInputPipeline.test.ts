/**
 * extInputPipeline.test.ts — 输入整理 FIFO(docs/modality-extension-v1.md A5 "输入整理" / r14 / r15)
 *   键盘零等待同步交付;扩展原文整理后 deliver(整理稿, 原文);整理返回顺序颠倒仍按到达顺序进 core;
 *   不整理的键盘条目排在整理中的语音条目后面;到 deadline 用原文并 cancel;丢 @引用 → 原文;
 *   两条间隔 100ms 各自 3s 内进 core;drop 全部 reject 并通知;quick 并发上限 3
 * 用法:npx tsx --import ./test/setup.ts --test test/extInputPipeline.test.ts
 */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { InputPipeline, resolveRephraseConfig, rephraseAcceptable, DEFAULT_REPHRASE } from '../src/extensions/inputPipeline';
import type { RpcError } from '../src/extensions/rpc';

interface Quick { system: string; prompt: string; resolve: (s: string) => void; reject: (e: Error) => void; signal: AbortSignal }

function make(cfg = DEFAULT_REPHRASE, opts: { queued?: boolean; concurrency?: number } = {}) {
  const delivered: Array<[string, string, string]> = [];
  const quicks: Quick[] = [];
  const dropped: Array<[string[], string]> = [];
  const pendings: number[] = [];
  const pipe = new InputPipeline<string>({
    quick: (system, prompt, signal) =>
      new Promise<string>((resolve, reject) => {
        const q = { system, prompt, resolve, reject, signal };
        signal.addEventListener('abort', () => reject(new Error('aborted')));
        quicks.push(q);
      }),
    deliver: (input, original, source) => {
      delivered.push([input, original, source]);
      return { queued: !!opts.queued };
    },
    config: () => cfg,
    vocabulary: () => ['atomix', 'bridge.ts'],
    onDropped: (t, r) => dropped.push([t, r]),
    onPendingChange: (n) => pendings.push(n),
    concurrency: opts.concurrency,
  });
  return { pipe, delivered, quicks, dropped, pendings };
}

const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));

test('pipeline:键盘输入队列为空时同步交付,不跑 quick;短于 minChars 的扩展文本也不整理', async () => {
  const { pipe, delivered, quicks } = make();
  const p = pipe.enqueue({ input: 'hello world', original: 'hello world', source: 'user', origin: null });
  assert.deepEqual(delivered, [['hello world', 'hello world', 'user']], 'enqueue 返回前已交付');
  assert.deepEqual(await p, { queued: false, rephrased: false });
  pipe.enqueue({ input: 'hi', original: 'hi', source: 'extension:voice', origin: 'extension:voice' });
  assert.equal(quicks.length, 0);
  assert.equal(delivered.length, 2);
});

test('pipeline:扩展原文整理后 deliver(整理稿, 原文);词表进 system;整理稿丢 @引用 → 原文', async () => {
  const { pipe, delivered, quicks } = make();
  const p1 = pipe.enqueue({ input: '那个 把 bridge 点 ts 的颜色 呃 改一下 @src/tui/bridge.ts', original: '那个 把 bridge 点 ts 的颜色 呃 改一下 @src/tui/bridge.ts', source: 'extension:voice', origin: 'extension:voice' });
  assert.equal(quicks.length, 1);
  assert.match(quicks[0].system, /Project vocabulary: atomix, bridge\.ts/);
  quicks[0].resolve('把 bridge.ts 的颜色改一下 @src/tui/bridge.ts');
  assert.deepEqual(await p1, { queued: false, rephrased: true });
  assert.deepEqual(delivered[0], ['把 bridge.ts 的颜色改一下 @src/tui/bridge.ts', '那个 把 bridge 点 ts 的颜色 呃 改一下 @src/tui/bridge.ts', 'extension:voice']);
  const p2 = pipe.enqueue({ input: '看看 @README.md 里怎么写的', original: '看看 @README.md 里怎么写的', source: 'extension:voice', origin: 'extension:voice' });
  quicks[1].resolve('看看 README 里怎么写的');
  assert.deepEqual(await p2, { queued: false, rephrased: false });
  assert.equal(delivered[1][0], '看看 @README.md 里怎么写的');
  assert.ok(!rephraseAcceptable('a @x.md', '   '));
});

test('pipeline:两条整理返回顺序颠倒仍按提交顺序进 core;键盘条目不整理但排在整理中的条目后面;队列空后键盘零等待', async () => {
  const { pipe, delivered, quicks } = make();
  const a = pipe.enqueue({ input: 'voice sentence A', original: 'voice sentence A', source: 'extension:voice', origin: 'extension:voice' });
  const b = pipe.enqueue({ input: 'voice sentence B', original: 'voice sentence B', source: 'extension:voice', origin: 'extension:voice' });
  const k = pipe.enqueue({ input: 'keyboard text C', original: 'keyboard text C', source: 'user', origin: null });
  assert.equal(quicks.length, 2, '并发发起');
  assert.equal(delivered.length, 0, '键盘条目不得越过整理中的');
  quicks[1].resolve('B clean');
  await tick();
  assert.equal(delivered.length, 0, 'B 已回但 A 未回:等 A');
  quicks[0].resolve('A clean');
  await Promise.all([a, b, k]);
  assert.deepEqual(delivered.map((d) => d[0]), ['A clean', 'B clean', 'keyboard text C']);
  pipe.enqueue({ input: 'keyboard D', original: 'keyboard D', source: 'user', origin: null });
  assert.equal(delivered.length, 4, '队列空:同步交付');
});

test('pipeline:到 deadline 用原文交付并 abort quick;迟到的整理结果不再交付;两条间隔 100ms 各自 3s 内进 core', async () => {
  const cfg = { ...DEFAULT_REPHRASE, timeoutMs: 60 };
  const { pipe, delivered, quicks } = make(cfg);
  const t0 = Date.now();
  const a = pipe.enqueue({ input: 'slow one here', original: 'slow one here', source: 'extension:voice', origin: 'extension:voice' });
  await tick(30);
  const b = pipe.enqueue({ input: 'second one here', original: 'second one here', source: 'extension:voice', origin: 'extension:voice' });
  const ra = await a;
  assert.deepEqual(ra, { queued: false, rephrased: false });
  assert.ok(quicks[0].signal.aborted, '到期 cancel 那次 quick');
  assert.ok(Date.now() - t0 < 200);
  quicks[1].resolve('second clean');
  const rb = await b;
  assert.equal(rb.rephrased, true);
  assert.deepEqual(delivered.map((d) => d[0]), ['slow one here', 'second clean']);
  assert.equal(pipe.pending, 0);
});

test('pipeline:drop 丢弃全部未交付条目——reject cancelled、abort quick、通知一次;处理中 queued 透传;并发上限', async () => {
  const { pipe, delivered, quicks, dropped, pendings } = make(DEFAULT_REPHRASE, { queued: true, concurrency: 2 });
  const ps = ['aaaaaaa', 'bbbbbbb', 'ccccccc'].map((t) => pipe.enqueue({ input: t, original: t, source: 'extension:voice', origin: 'extension:voice' }));
  assert.equal(quicks.length, 2, '并发上限 2');
  assert.equal(pipe.drop('interrupted'), 3);
  for (const p of ps) await assert.rejects(p, (e: RpcError) => e.type === 'cancelled' && e.reason === 'interrupted');
  assert.ok(quicks.every((q) => q.signal.aborted));
  assert.deepEqual(dropped, [[['aaaaaaa', 'bbbbbbb', 'ccccccc'], 'interrupted']]);
  assert.deepEqual(pendings, [1, 2, 3, 0]);
  assert.equal(delivered.length, 0);
  const r = await pipe.enqueue({ input: 'plain', original: 'plain', source: 'user', origin: null });
  assert.deepEqual(r, { queued: true, rephrased: false });
});

test('pipeline:配置解析——timeoutMs 夹在 [500, 4000],applyTo all 让键盘也整理,enabled false 全不整理', () => {
  assert.deepEqual(resolveRephraseConfig(undefined), DEFAULT_REPHRASE);
  assert.equal(resolveRephraseConfig({ timeoutMs: 9000 }).timeoutMs, 4000);
  assert.equal(resolveRephraseConfig({ timeoutMs: 10 }).timeoutMs, 500);
  assert.equal(resolveRephraseConfig({ applyTo: 'weird' }).applyTo, 'extension');
  const all = make(resolveRephraseConfig({ applyTo: 'all' }));
  all.pipe.enqueue({ input: 'keyboard long text', original: 'keyboard long text', source: 'user', origin: null });
  assert.equal(all.quicks.length, 1);
  const off = make(resolveRephraseConfig({ enabled: false }));
  off.pipe.enqueue({ input: 'voice long text', original: 'voice long text', source: 'extension:voice', origin: 'extension:voice' });
  assert.equal(off.quicks.length, 0);
  assert.equal(off.delivered.length, 1);
});
