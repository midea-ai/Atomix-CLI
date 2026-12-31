/**
 * extInteractions.test.ts — 交互登记表(docs/modality-extension-v1.md A8)
 *   一次性结算第一个应答者赢;队列 [A,B] 先答 B 后 A 仍待答;invalidate 全部作废并逐项通知
 * 用法:npx tsx --import ./test/setup.ts --test test/extInteractions.test.ts
 */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { InteractionRegistry } from '../src/extensions/interactions';

test('registry:按 requestId 精确移除;第二个应答者 not_found;interaction_resolved 带 by', () => {
  const reg = new InteractionRegistry();
  const resolved: unknown[] = [];
  reg.onResolved = (e) => resolved.push(e);
  const answers: unknown[] = [];
  const a = reg.register('permission', { agentId: 'main', toolName: 'Bash', title: 'ls' }, (x) => answers.push(['A', x]));
  const b = reg.register('permission', { agentId: 'sub', toolName: 'Write' }, (x) => answers.push(['B', x]));
  assert.deepEqual([a, b], ['perm-1', 'perm-2']);
  assert.ok(reg.resolve(b, 'agree', 'extension:voice'));
  assert.deepEqual(reg.list().map((p) => p.requestId), [a], '先答 B 不能关掉 A');
  assert.ok(!reg.resolve(b, 'refuse', 'keyboard'), '已结算 → false');
  assert.ok(reg.resolve(a, 'refuse', 'keyboard'));
  assert.deepEqual(answers, [['B', 'agree'], ['A', 'refuse']]);
  assert.deepEqual(resolved, [
    { requestId: 'perm-2', kind: 'permission', by: 'extension:voice' },
    { requestId: 'perm-1', kind: 'permission', by: 'keyboard' },
  ]);
  assert.equal(reg.size, 0);
});

test('registry:invalidate 不调 respond,每项发 invalidated + reason;之后应答 not_found', () => {
  const reg = new InteractionRegistry();
  const resolved: unknown[] = [];
  reg.onResolved = (e) => resolved.push(e);
  let called = 0;
  const q = reg.register('question', { agentId: 'main' }, () => called++);
  const f = reg.register('form', { agentId: 'main', title: 'T' }, () => called++);
  assert.deepEqual(reg.invalidate('turn_end'), [q, f]);
  assert.equal(called, 0);
  assert.deepEqual(resolved, [
    { requestId: 'question-1', kind: 'question', by: 'invalidated', reason: 'turn_end' },
    { requestId: 'form-1', kind: 'form', by: 'invalidated', reason: 'turn_end' },
  ]);
  assert.ok(!reg.resolve(q, {}, 'keyboard'));
  assert.equal(reg.get(f), undefined);
});
