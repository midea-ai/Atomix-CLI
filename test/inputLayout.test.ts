/** 输入框多行布局（src/tui/inputLayout.ts）：折行、光标行列、↑↓ 行移动、可见窗口、渲染分段 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { layoutRows, rowOfCursor, moveVertical, lineStart, lineEnd, scrollTop, segmentRow, columnOf } from '../src/tui/inputLayout';

test('layoutRows：空文本一行；换行切行；尾部换行之后有空行', () => {
  assert.deepEqual(layoutRows([], 80), [{ start: 0, end: 0 }]);
  assert.deepEqual(layoutRows([...'ab\ncd'], 80), [
    { start: 0, end: 2 },
    { start: 3, end: 5 },
  ]);
  assert.deepEqual(layoutRows([...'ab\n'], 80), [
    { start: 0, end: 2 },
    { start: 3, end: 3 },
  ]);
});

test('layoutRows：超宽逻辑行按显示宽度硬折（CJK 按 2 格）', () => {
  const rows = layoutRows([...'abcdefgh'], 3);
  assert.deepEqual(rows, [
    { start: 0, end: 3 },
    { start: 3, end: 6 },
    { start: 6, end: 8 },
  ]);
  // 4 列放不下第 3 个 CJK（6 格）→ 两个一行
  assert.deepEqual(layoutRows([...'汉字测试'], 4), [
    { start: 0, end: 2 },
    { start: 2, end: 4 },
  ]);
});

test('layoutRows：折行不落在组合簇中间（ZWJ 序列整体换行）', () => {
  const family = '👨‍👩‍👧'; // 5 码点
  const chars = [...('ab' + family)];
  const rows = layoutRows(chars, 4);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0], { start: 0, end: 2 });
  assert.deepEqual(rows[1], { start: 2, end: chars.length });
});

test('rowOfCursor：折行边界归后行行首，逻辑行末归前行行尾', () => {
  const chars = [...'abcdef\ngh'];
  const rows = layoutRows(chars, 3); // abc | def | gh
  assert.equal(rowOfCursor(rows, 0), 0);
  assert.equal(rowOfCursor(rows, 3), 1); // 折行边界
  assert.equal(rowOfCursor(rows, 6), 1); // \n 之前：第二行行尾
  assert.equal(rowOfCursor(rows, 7), 2);
  assert.equal(rowOfCursor(rows, 9), 2);
});

test('moveVertical：按显示列上下移动；首行 ↑ / 末行 ↓ 返回 null', () => {
  const chars = [...'hello\nwo\n汉字abc'];
  const rows = layoutRows(chars, 80);
  // 第一行 'hello' 光标在 4（列 4）→ 下移到 'wo' 行：列 4 超行宽，落行尾（下标 8）
  assert.equal(moveVertical(chars, rows, 4, 1), 8);
  // 'wo' 行尾（列 2）→ 下移到 '汉字abc'：列 2 = '汉' 之后（下标 10）
  assert.equal(moveVertical(chars, rows, 8, 1), 10);
  // 从第三行 'a'（下标 11，列 4）上移到 'wo'：落行尾 8
  assert.equal(moveVertical(chars, rows, 11, -1), 8);
  assert.equal(moveVertical(chars, rows, 2, -1), null);
  assert.equal(moveVertical(chars, rows, 12, 1), null);
  assert.equal(columnOf(chars, rows[2], 11), 4);
});

test('lineStart / lineEnd：按逻辑行（\\n）取首尾', () => {
  const chars = [...'ab\ncde\nf'];
  assert.equal(lineStart(chars, 5), 3);
  assert.equal(lineEnd(chars, 4), 6);
  assert.equal(lineStart(chars, 0), 0);
  assert.equal(lineEnd(chars, 8), 8);
});

test('scrollTop：最小移动保证光标行可见，总行数不足时归零', () => {
  assert.equal(scrollTop(3, 2, 5, 0), 0);
  assert.equal(scrollTop(10, 2, 3, 0), 0); // 已可见不动
  assert.equal(scrollTop(10, 5, 3, 0), 3); // 光标越过底部：贴底
  assert.equal(scrollTop(10, 1, 3, 3), 1); // 光标越过顶部：贴顶
  assert.equal(scrollTop(10, 9, 3, 20), 7); // 上次窗口越界先夹回
});

test('segmentRow：占位符单独成段，光标字符反显段，行尾光标为空 cursor 段', () => {
  const value = 'say [粘贴#1 3行] ok';
  const chars = [...value];
  const row = { start: 0, end: chars.length };
  const spans = [{ start: 4, end: 13 }]; // [粘贴#1 3行] 共 9 码点
  const segs = segmentRow(chars, row, spans, 5);
  assert.deepEqual(segs, [
    { text: 'say ', kind: 'text' },
    { text: '[', kind: 'placeholder' },
    { text: '粘', kind: 'cursor' },
    { text: '贴#1 3行]', kind: 'placeholder' },
    { text: ' ok', kind: 'text' },
  ]);
  const tail = segmentRow(chars, row, spans, chars.length);
  assert.deepEqual(tail[tail.length - 1], { text: '', kind: 'cursor' });
  // 光标不在本行：无 cursor 段
  assert.ok(segmentRow(chars, row, spans, null).every((s) => s.kind !== 'cursor'));
});

test('moveVertical：软折行行尾归下一行时，上移仍必须落在目标行', () => {
  for (const [text, columns] of [['abcdef', 3], ['汉字测试', 4], ['abe\u0301xyz', 3]] as const) {
    const chars = [...text];
    const rows = layoutRows(chars, columns);
    const moved = moveVertical(chars, rows, chars.length, -1)!;
    assert.equal(rowOfCursor(rows, moved), rows.length - 2);
    // 组合字符应一起保留，不能把光标放到附加符号上。
    assert.notEqual(chars[moved], '\u0301');
  }
});

test('moveVertical：下移到较短的软折行也不越过目标行', () => {
  const chars = [...'abc\n汉字'];
  const rows = layoutRows(chars, 3);
  const moved = moveVertical(chars, rows, 3, 1)!;
  assert.equal(moved, 4);
  assert.equal(rowOfCursor(rows, moved), 1);
});
