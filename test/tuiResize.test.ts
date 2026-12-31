/**
 * resize 相关纯逻辑测试：
 * - bridge.refreshAfterResize：尾部快照（epochItems/epochBase）、单条超长的行级
 *   裁剪、去抖与 force、onCommit（清屏）与重放的原子性——被去抖的调用绝不清屏
 * - menuPolicy.menuCapturesArrows：历史浏览态优先，其次候选可切换性
 */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { Bridge } from '../src/tui/bridge';
import { menuCapturesArrows } from '../src/tui/menuPolicy';
import type { AtomixCore } from 'atomix-core';

/** Bridge 只在构造时 wire 事件，用空 on 的假 core 即可 */
function makeBridge(): Bridge {
  return new Bridge({ on: () => {} } as unknown as AtomixCore);
}

test('refreshAfterResize：挑覆盖目标物理行数的尾部快照，bump staticEpoch', () => {
  const b = makeBridge();
  for (let i = 0; i < 50; i++) b.notice(`msg-${i}`); // 每条估算约 3 行（1 行文本 + 2 装饰）
  b.refreshAfterResize(20, 80);
  const s = b.getState();
  assert.equal(s.staticEpoch, 1);
  assert.equal(s.epochBase, 50);
  assert.ok(s.epochItems.length >= Math.floor(20 / 3) - 1, '快照过小，覆盖不足');
  assert.ok(s.epochItems.length <= 10, '快照过大，接近全量重放');
  // 快照取自尾部
  const last = s.epochItems[s.epochItems.length - 1];
  assert.ok(last.kind === 'notice' && last.text === 'msg-49');
});

test('refreshAfterResize：单条超长回复行级裁剪，不整段重复', () => {
  const b = makeBridge();
  b.notice('early');
  b.notice(Array.from({ length: 300 }, (_, i) => `line-${i}`).join('\n')); // 一条 300 行
  b.refreshAfterResize(20, 80);
  const s = b.getState();
  assert.equal(s.epochItems.length, 1, '末条已耗尽预算，快照应只含它');
  const clipped = s.epochItems[0];
  assert.ok(clipped.kind === 'notice');
  const lines = (clipped as { text: string }).text.split('\n');
  assert.ok(lines.length <= 20, `裁剪后应 ≤ 预算行数，实际 ${lines.length}`);
  assert.ok(lines[0].includes('重放省略'), '首行应有省略标记');
  assert.ok(lines[lines.length - 1] === 'line-299', '保留的是尾部');
});

test('refreshAfterResize：onCommit 与重放原子——被去抖的调用绝不触发 onCommit（清屏）', () => {
  const b = makeBridge();
  b.notice('x');
  let commits = 0;
  const onCommit = (): void => {
    commits++;
  };
  b.refreshAfterResize(20, 80, { onCommit }); // 突发结束回调（非 force）
  assert.equal(commits, 1);
  assert.equal(b.getState().staticEpoch, 1);
  b.refreshAfterResize(20, 80, { onCommit }); // 300ms 内的第二次非 force：去抖，不得清屏
  assert.equal(commits, 1, '被去抖的调用清了屏就没人重绘——正是缩放后空屏的时序');
  assert.equal(b.getState().staticEpoch, 1);
  b.refreshAfterResize(20, 80, { force: true, onCommit }); // settle：必须重绘
  assert.equal(commits, 2);
  assert.equal(b.getState().staticEpoch, 2);
});

test('refreshAfterResize：空 transcript 退化为 redrawNonce 脉冲（仍先 onCommit）', () => {
  const b = makeBridge();
  let commits = 0;
  b.refreshAfterResize(40, 80, {
    onCommit: () => {
      commits++;
    },
  });
  const s = b.getState();
  assert.equal(s.staticEpoch, 0);
  assert.equal(s.redrawNonce, 1);
  assert.equal(commits, 1);
});

test('menuCapturesArrows：历史浏览态一律放行，非浏览态按候选可切换性', () => {
  // 历史浏览中：召回的 /m、@package 产生多候选也不截获
  assert.equal(menuCapturesArrows(['/m', '/model', '/mcp'], '/m', true), false);
  assert.equal(menuCapturesArrows(['@package.json', '@packages/'], '@package', true), false);
  // 非浏览态：多候选 → 菜单接管
  assert.equal(menuCapturesArrows(['/st', '/status'], '/st', false), true);
  // 唯一候选且与输入完全一致（精确命令 / 已补全路径）→ 放行
  assert.equal(menuCapturesArrows(['/status'], '/status', false), false);
  assert.equal(menuCapturesArrows(['@src/app.ts'], '@src/app.ts', false), false);
  // 唯一候选但仍是前缀补全中 → 菜单接管
  assert.equal(menuCapturesArrows(['/status'], '/stat', false), true);
  // 无候选 → 放行
  assert.equal(menuCapturesArrows([], '/nope', false), false);
});
