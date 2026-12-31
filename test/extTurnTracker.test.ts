/**
 * extTurnTracker.test.ts — 轮次编号与结果判定(docs/modality-extension-v1.md A6)
 *   completed / interrupted / failed / branched 四种 outcome;lastMessage 只在 completed 带;source 标记;快照;turn 跨会话单调
 * 用法:npx tsx --import ./test/setup.ts --test test/extTurnTracker.test.ts
 */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { TurnTracker } from '../src/turnTracker';

function make() {
  const tt = new TurnTracker(() => 1000);
  const log: unknown[] = [];
  tt.onTurnStart = (e) => log.push(e);
  tt.onTurnEnd = (e) => log.push(e);
  return { tt, log };
}

test('turnTracker:正常完成 → completed 带 lastMessage;source 来自 markSource', () => {
  const { tt, log } = make();
  tt.markSource('extension:voice');
  tt.onState('processing');
  tt.onMessageComplete('main', 'first');
  tt.onMessageComplete('sub-1', 'ignored');
  tt.onMessageComplete('main', 'final answer');
  tt.onMessageComplete('main', '   ');
  tt.onState('idle');
  assert.deepEqual(log, [
    { type: 'turn_start', turn: 1, source: 'extension:voice' },
    { type: 'turn_end', turn: 1, outcome: 'completed', lastMessage: 'final answer' },
  ]);
  assert.deepEqual(tt.snapshot(), { processing: false, turn: 1, currentTurn: null, lastTurn: { turn: 1, outcome: 'completed', lastMessage: 'final answer' } });
});

test('turnTracker:markInterrupt 在 idle 之前置标记 → interrupted 且 lastMessage null;失败 → failed;重复 state 不重复计数', () => {
  const { tt, log } = make();
  tt.onState('processing');
  tt.onState('processing');
  tt.onMessageComplete('main', 'partial');
  tt.markInterrupt();
  tt.onState('idle');
  tt.onState('idle');
  tt.onState('processing');
  tt.onError();
  tt.onState('idle');
  assert.deepEqual(log.filter((e) => (e as { type: string }).type === 'turn_end'), [
    { type: 'turn_end', turn: 1, outcome: 'interrupted', lastMessage: null },
    { type: 'turn_end', turn: 2, outcome: 'failed', lastMessage: null },
  ]);
  assert.equal((log[0] as { source: string }).source, 'user', '未 markSource 缺省 user');
  // 空闲时 markInterrupt 不影响下一轮
  tt.markInterrupt();
  tt.onState('processing');
  tt.onState('idle');
  assert.equal((log.at(-1) as { outcome: string }).outcome, 'completed');
  assert.equal(tt.turn, 3, 'turn 单调,不重置');
  tt.onState('processing');
  assert.deepEqual(tt.snapshot().currentTurn, { turn: 4, startedAt: 1000 });
  assert.equal(tt.processing, true);
});

test('branched closes once with no final message and preserves monotonic continuation turns', () => {
  const { tt, log } = make();
  tt.onState('processing');
  tt.onMessageComplete('main', 'partial task progress');
  tt.onState('idle', 'branched');
  tt.onState('idle', 'branched');
  assert.deepEqual(log.at(-1), { type: 'turn_end', turn: 1, outcome: 'branched', lastMessage: null });
  assert.equal(log.length, 2);
  tt.markSource('diverge');
  tt.onState('processing');
  tt.onMessageComplete('main', 'finished in branch');
  tt.onState('idle');
  assert.deepEqual(log.slice(-2), [
    { type: 'turn_start', turn: 2, source: 'diverge' },
    { type: 'turn_end', turn: 2, outcome: 'completed', lastMessage: 'finished in branch' },
  ]);
});

test('interrupt and failure take precedence over a late branch result', () => {
  for (const outcome of ['interrupted', 'failed']) {
    const { tt, log } = make();
    tt.onState('processing');
    if (outcome === 'interrupted') tt.markInterrupt(); else tt.onError();
    tt.onState('idle', 'branched');
    assert.deepEqual(log.at(-1), { type: 'turn_end', turn: 1, outcome, lastMessage: null });
  }
});
