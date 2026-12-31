/**
 * harness 规则段注入判定矩阵测试(node:test,经 tsx --test 运行)。
 * 被测对象是 atomix-core 的纯函数(经 tsconfig 别名 atomix-core/internal/* 引 vendor 包的 dist 产物)。
 * 快照是唯一状态来源(内存 + history 的 injectedCustomRules 字段),不从对话文本反推;
 * engine 侧只剩"取 last/调用判定器/记录"的粘合,不在此重复。
 */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  shouldInjectRulesUpdate,
  generateRulesUpdateReminder,
  HARNESS_RULES_HEADER,
} from 'atomix-core/internal/util/rules';

test('续轮矩阵:快照已记录', () => {
  assert.equal(shouldInjectRulesUpdate('A', 'A'), false); // 未切换,零开销
  assert.equal(shouldInjectRulesUpdate('A', 'B'), true);  // 切换 → supersede
  assert.equal(shouldInjectRulesUpdate('A', ''), true);   // reset → clear
  assert.equal(shouldInjectRulesUpdate('', 'A'), true);   // base → harness
  assert.equal(shouldInjectRulesUpdate('', ''), false);   // base 续轮
});

test('快照为 null(仅旧版历史 resume):无条件补注当前状态', () => {
  // 新版历史随 injectedCustomRules 字段持久化快照,resume 时恢复,不会落到 null;
  // null 只出现在旧版历史文件——无条件补注(含 clear),幂等,宁多勿漏(评审 P1/P2 结论)。
  assert.equal(shouldInjectRulesUpdate(null, 'B'), true);
  assert.equal(shouldInjectRulesUpdate(null, ''), true);
});

test('update reminder 文案:supersede / clear 语义明确', () => {
  const sup = generateRulesUpdateReminder('- 只审不改');
  assert.equal(sup.length, 1);
  const supText = (sup[0] as { text: string }).text;
  assert.ok(supText.includes('SUPERSEDE'));
  assert.ok(supText.includes('- 只审不改'));
  assert.ok(supText.includes(HARNESS_RULES_HEADER)); // 携带标记,后续 resume 扫描可识别

  const clr = generateRulesUpdateReminder('');
  const clrText = (clr[0] as { text: string }).text;
  assert.ok(clrText.includes('NO LONGER apply')); // 评审要求的关键断言
  assert.ok(!clrText.includes(HARNESS_RULES_HEADER)); // clear 不带标记,不污染下次扫描
});
