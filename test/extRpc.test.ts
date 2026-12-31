/**
 * extRpc.test.ts — 扩展通道消息层(docs/modality-extension-v1.md A3)
 *   请求恰好一条响应;超时结算 + cancel;对端 cancel 让处理器看到 signal;迟到响应静默;速率上限 busy:rate 且只 notice 一次;close 结算在途
 * 用法:npx tsx --import ./test/setup.ts --test test/extRpc.test.ts
 */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { RpcEndpoint, RpcError, RateLimiter, limitCategory } from '../src/extensions/rpc';

function pair(opts: { onRequest?: (req: Record<string, unknown>, ctx: { signal: AbortSignal }) => unknown; limits?: { input: number; quick: number; control: number; other: number }; onRate?: (c: string) => void }) {
  const written: Record<string, unknown>[] = [];
  const ep = new RpcEndpoint({
    write: (m) => written.push(m),
    idPrefix: 'h',
    onRequest: (req, ctx) => (opts.onRequest ? opts.onRequest(req, ctx) : { echoed: req.type }),
    limits: opts.limits,
    onRateExceeded: (c) => opts.onRate?.(c),
    setTimer: (fn, ms) => setTimeout(fn, ms),
    clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
  });
  return { ep, written };
}

const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));

test('rpc:发请求得响应;超时结算 timeout 并发 cancel;迟到响应静默丢弃', async () => {
  const { ep, written } = pair({});
  const p = ep.request('command', { name: '/x' }, 1000);
  assert.deepEqual(written[0], { type: 'command', id: 'h1', name: '/x' });
  ep.receive({ type: 'response', id: 'h1', ok: true, result: { text: 'hi' } });
  assert.deepEqual(await p, { text: 'hi' });
  const slow = ep.request('command', { name: '/y' }, 20);
  await assert.rejects(slow, (e: RpcError) => e.type === 'timeout');
  assert.deepEqual(written.at(-1), { type: 'cancel', id: 'h2' });
  ep.receive({ type: 'response', id: 'h2', ok: true, result: {} }); // 迟到:不抛不写
  assert.equal(written.length, 3);
  ep.receive({ type: 'response', id: 'h3', ok: false, error: { type: 'failed', message: 'x' } });
  assert.equal(ep.pendingCount, 0);
});

test('rpc:对端请求恰好一条响应;RpcError → 对应 type;其他异常 → internal;通知不应答', async () => {
  let notified = 0;
  const { ep, written } = pair({
    onRequest: async (req) => {
      if (req.type === 'boom') throw new RpcError('forbidden', 'nope', 'cap');
      if (req.type === 'crash') throw new Error('oops');
      return { got: req.text };
    },
  });
  const ep2 = new RpcEndpoint({ write: () => {}, idPrefix: 'x', onRequest: () => ({}), onNotify: () => notified++ });
  ep.receive({ type: 'input.submit', id: 'e1', text: 'hi' });
  ep.receive({ type: 'boom', id: 'e2' });
  ep.receive({ type: 'crash', id: 'e3' });
  ep2.receive({ type: 'ext.status', text: 'x' });
  await tick();
  assert.deepEqual(written, [
    { type: 'response', id: 'e1', ok: true, result: { got: 'hi' } },
    { type: 'response', id: 'e2', ok: false, error: { type: 'forbidden', message: 'nope', reason: 'cap' } },
    { type: 'response', id: 'e3', ok: false, error: { type: 'internal', message: 'oops' } },
  ]);
  assert.equal(notified, 1);
});

test('rpc:对端 cancel → 处理器 signal abort;来得及抛 cancelled,做完了回正常结果', async () => {
  const { ep, written } = pair({
    onRequest: (req, ctx) =>
      new Promise((resolve, reject) => {
        ctx.signal.addEventListener('abort', () => reject(new RpcError('cancelled', 'c')));
        if (req.type === 'fast') resolve({ done: true });
      }),
  });
  ep.receive({ type: 'slow', id: 'e1' });
  ep.receive({ type: 'cancel', id: 'e1' });
  ep.receive({ type: 'fast', id: 'e2' });
  ep.receive({ type: 'cancel', id: 'e2' });
  await tick();
  assert.equal(written.filter((w) => w.id === 'e1').length, 1);
  assert.equal((written.find((w) => w.id === 'e1') as { error: { type: string } }).error.type, 'cancelled');
  assert.deepEqual(written.find((w) => w.id === 'e2'), { type: 'response', id: 'e2', ok: true, result: { done: true } });
});

test('rpc:速率上限——第 N+1 次请求 busy:rate,首次超限只回调一次;通知超限静默丢', async () => {
  const rates: string[] = [];
  const { ep, written } = pair({ limits: { input: 2, quick: 20, control: 10, other: 1 }, onRate: (c) => rates.push(c) });
  for (let i = 1; i <= 4; i++) ep.receive({ type: 'input.submit', id: `e${i}`, text: 'x' });
  ep.receive({ type: 'ext.status', text: 'a' });
  ep.receive({ type: 'ext.status', text: 'b' });
  await tick();
  const errs = written.filter((w) => w.ok === false).map((w) => (w as { error: { type: string; reason?: string } }).error);
  assert.equal(errs.length, 2);
  assert.deepEqual(errs[0], { type: 'busy', message: 'rate limit for input requests exceeded', reason: 'rate' });
  assert.deepEqual(rates, ['input', 'other']);
  assert.equal(limitCategory('session.permit'), 'control');
  const now = { t: 0 };
  const lim = new RateLimiter({ input: 1, quick: 1, control: 1, other: 1 }, 1000, () => now.t);
  assert.ok(lim.allow('quick'));
  assert.ok(!lim.allow('quick'));
  now.t = 1000;
  assert.ok(lim.allow('quick'), '窗口滑过后放行');
});

test('rpc:close 把在途请求按 exited 结算、对端在途 abort,之后拒绝收发', async () => {
  let aborted = false;
  const { ep, written } = pair({ onRequest: (_r, ctx) => new Promise((_res, rej) => ctx.signal.addEventListener('abort', () => { aborted = true; rej(new RpcError('cancelled', 'x')); })) });
  const p = ep.request('command', {}, 10_000);
  ep.receive({ type: 'llm.quick', id: 'e1', prompt: 'p' });
  ep.close('exited');
  await assert.rejects(p, (e: RpcError) => e.type === 'exited');
  await tick();
  assert.ok(aborted);
  const n = written.length;
  ep.notify('event', {});
  await assert.rejects(ep.request('command', {}, 10), (e: RpcError) => e.type === 'exited');
  assert.equal(written.length, n);
});
