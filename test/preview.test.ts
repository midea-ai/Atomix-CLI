/** 动态区截断（src/tui/preview.ts）：物理行估算、截尾/截头、预折行 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { estimateWidth, tailByRows, headByRows, clipToWidth, hardWrapByWidth } from '../src/tui/preview';

test('estimateWidth：ASCII 1 格、CJK 2 格、忽略 ANSI', () => {
  assert.equal(estimateWidth('abc'), 3);
  assert.equal(estimateWidth('中文'), 4);
  assert.equal(estimateWidth('\x1b[32m中a\x1b[0m'), 3);
});

test('tailByRows：行数未超限时原样返回', () => {
  const r = tailByRows('a\nb\nc', 5, 80);
  assert.equal(r.text, 'a\nb\nc');
  assert.equal(r.hiddenLines, 0);
  assert.equal(r.truncated, false);
});

test('tailByRows：超限时保留尾部并报告省略行数', () => {
  const r = tailByRows('l1\nl2\nl3\nl4\nl5', 2, 80);
  assert.equal(r.text, 'l4\nl5');
  assert.equal(r.hiddenLines, 3);
  assert.equal(r.truncated, true);
});

test('tailByRows：宽行按折行后的物理行数计', () => {
  // 每行 40 个 CJK = 80 格 = 80 列下 1 物理行；限 2 行 → 保留最后 2 行
  const wide = '汉'.repeat(40);
  const r = tailByRows([wide, wide, wide].join('\n'), 2, 80);
  assert.equal(r.hiddenLines, 1);
});

test('tailByRows：单超长行硬截尾且标记 truncated（hiddenLines 为 0 也提示）', () => {
  const long = 'x'.repeat(1000);
  const r = tailByRows(long, 3, 80);
  assert.ok(r.text.length > 0);
  assert.ok(r.text.length < 1000);
  assert.ok(r.text.startsWith('…'));
  assert.equal(r.hiddenLines, 0);
  assert.equal(r.truncated, true);
});

test('tailByRows：窄终端（20 列）下单超长行仍受硬截尾约束', () => {
  const r = tailByRows('x'.repeat(500), 2, 20);
  // 预算 = 2 行 × 20 列 - 2，加省略号后长度必然远小于原文
  assert.ok(r.text.length <= 2 * 20);
  assert.equal(r.truncated, true);
});

test('headByRows：超限时保留头部', () => {
  const r = headByRows('l1\nl2\nl3\nl4', 2, 80);
  assert.equal(r.text, 'l1\nl2');
  assert.equal(r.hiddenLines, 2);
  assert.equal(r.truncated, true);
});

test('headByRows：未超限原样返回', () => {
  const r = headByRows('l1\nl2', 10, 80);
  assert.equal(r.text, 'l1\nl2');
  assert.equal(r.hiddenLines, 0);
  assert.equal(r.truncated, false);
});

test('headByRows：单超长首行按宽度硬截头（压缩 JSON/无换行 diff 场景）', () => {
  const long = 'y'.repeat(4000);
  const r = headByRows(long, 6, 76);
  assert.ok(r.text.length < 4000);
  assert.ok(r.text.length <= 6 * 76);
  assert.ok(r.text.endsWith('…'));
  assert.equal(r.truncated, true);
});

test('headByRows：单超长 CJK 首行按 2 格宽计算截头', () => {
  const long = '汉'.repeat(2000);
  const r = headByRows(long, 4, 80);
  // 预算 4×80-2=318 格，CJK 每字 2 格 → 至多 159 字 + …
  assert.ok([...r.text].length <= 160);
  assert.equal(r.truncated, true);
});

test('hardWrapByWidth：短行原样返回', () => {
  assert.equal(hardWrapByWidth('abc\n中文', 80), 'abc\n中文');
});

test('hardWrapByWidth：每条物理行宽度不超过 columns（CJK 长文）', () => {
  const r = hardWrapByWidth('汉'.repeat(100), 80);
  for (const l of r.split('\n')) assert.ok(estimateWidth(l) <= 80);
  // 内容无丢失
  assert.equal(r.replace(/\n/g, ''), '汉'.repeat(100));
});

test('hardWrapByWidth：ANSI 转义零宽直通且不丢失', () => {
  const styled = `\x1b[1m${'字'.repeat(50)}\x1b[0m`;
  const r = hardWrapByWidth(styled, 40);
  assert.equal(r.replace(/\n/g, ''), styled);
  for (const l of r.split('\n')) assert.ok(estimateWidth(l) <= 40);
});

test('hardWrapByWidth：不在组合 emoji 簇中间断行（ZWJ/肤色/VS16）', () => {
  // 填充至断点恰好落在组合簇处
  for (const cluster of ['👍🏻', '🛡️', '👨‍👩‍👧']) {
    for (let pad = 30; pad <= 40; pad++) {
      const r = hardWrapByWidth('汉'.repeat(pad) + cluster + '尾', 80);
      for (const l of r.split('\n')) {
        // 簇要么整体在某行，要么不在该行——不允许被拆开
        const has = [...cluster].filter((c) => c !== '‍' && c !== '️');
        const present = has.filter((c) => l.includes(c)).length;
        assert.ok(present === 0 || present === has.length, `簇被拆开: ${JSON.stringify(l)}`);
      }
      assert.equal(r.replace(/\n/g, ''), '汉'.repeat(pad) + cluster + '尾');
    }
  }
});

test('hardWrapByWidth：制表符按 8 列 tab stop 展开为空格', () => {
  // 'a' 在第 0 列，tab 展开到第 8 列 = 7 个空格
  assert.equal(hardWrapByWidth('a\tb', 80), 'a' + ' '.repeat(7) + 'b');
  // 表格式多 tab：日志(4 格)→tab 到 8→INFO(4)→tab 到 16
  assert.equal(hardWrapByWidth('日志\tINFO\tok', 80), '日志' + ' '.repeat(4) + 'INFO' + ' '.repeat(4) + 'ok');
});

test('hardWrapByWidth：快速路径不放过含 tab 的行（estimateWidth 口径不符）', () => {
  // estimateWidth('x'×70 + \t + 'yy') = 73 ≤ 78，旧快速路径会原样放行含 \t 的行；
  // 终端实际把 \t 展开到第 72 列。展开后行内不得再有 \t
  const r = hardWrapByWidth('x'.repeat(70) + '\t' + 'yy', 78);
  assert.ok(!r.includes('\t'));
  assert.equal(r, 'x'.repeat(70) + ' '.repeat(2) + 'yy');
});

test('hardWrapByWidth：tab 展开越过行尾时先折行再从行首展开', () => {
  // w=77，tab stop 距离 3，77+3 > 78 → 折行，新行从第 0 列展开 8 格
  const r = hardWrapByWidth('x'.repeat(77) + '\t' + 'y', 78);
  assert.deepEqual(r.split('\n'), ['x'.repeat(77), ' '.repeat(8) + 'y']);
});

test('hardWrapByWidth：columns 低于 20 时按真实宽度折行（布局定宽无 20 下限）', () => {
  const r = hardWrapByWidth('汉'.repeat(30), 18);
  for (const l of r.split('\n')) assert.ok(estimateWidth(l) <= 18, `行宽超 18: ${JSON.stringify(l)}`);
  assert.equal(r.replace(/\n/g, ''), '汉'.repeat(30));
});

test('hardWrapByWidth：预折行后 tailByRows 每逻辑行恰为 1 物理行', () => {
  const long = '这是一段很长的中文流式回复内容包含各种标点符号与英文words混排的情况'.repeat(5);
  const wrapped = hardWrapByWidth(long, 78);
  const r = tailByRows(wrapped, 3, 78);
  assert.equal(r.text.split('\n').length, 3);
});

test('clipToWidth：未超宽原样返回', () => {
  assert.equal(clipToWidth('short todo', 40), 'short todo');
});

test('clipToWidth：超宽截为单行加省略号，CJK 按 2 格', () => {
  const long = '统计各测试用例的通过率并生成汇总报告，然后同步到远端仪表盘';
  const r = clipToWidth(long, 20);
  assert.ok(r.endsWith('…'));
  assert.ok(estimateWidth(r) <= 20);
});
