/** Markdown 表格渲染（src/tui/markdown.ts） */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderMarkdown } from '../src/tui/markdown';
import { setGlyphMode } from '../src/tui/glyphs';

const strip = (s: string): string => s.replace(/\x1b\[[0-9;]*m/g, '');

test('表格：识别表头分隔行并按显示宽度对齐（CJK 记 2 格）', () => {
  setGlyphMode('ascii');
  const md = ['| 模型 | 参数量 | Elo |', '|---|---|---|', '| **Kokoro-82M** | 82M | 1061 |', '| XTTS v2 | 467M | 915 |'].join(
    '\n',
  );
  const lines = strip(renderMarkdown(md)).split('\n');
  assert.deepEqual(lines, [
    '| 模型       | 参数量 | Elo  |',
    '|------------+--------+------|',
    '| Kokoro-82M | 82M    | 1061 |',
    '| XTTS v2    | 467M   | 915  |',
  ]);
});

test('表格：对齐标记生效，表头粗体，缺列补空，无竖线的行结束表格', () => {
  setGlyphMode('ascii');
  const md = ['a | b | c', ':--|:-:|--:', '1 | 22 | 333', 'x |', 'plain'].join('\n');
  const out = renderMarkdown(md);
  assert.ok(out.includes('\x1b[1ma\x1b[0m'));
  const lines = strip(out).split('\n');
  assert.deepEqual(lines, ['| a | b  |   c |', '|---+----+-----|', '| 1 | 22 | 333 |', '| x |    |     |', 'plain']);
});

test('表格：无分隔行时按普通文本；表格结束后恢复普通渲染', () => {
  setGlyphMode('ascii');
  assert.equal(strip(renderMarkdown('a | b\nc | d')), 'a | b\nc | d');
  const lines = strip(renderMarkdown('a|b\n-|-\n1|2\n\nafter')).split('\n');
  assert.equal(lines.length, 5);
  assert.equal(lines[3], '');
  assert.equal(lines[4], 'after');
});

test('表格：`\\|` 与行内代码里的竖线不拆列', () => {
  setGlyphMode('ascii');
  const lines = strip(renderMarkdown('h1|h2\n-|-\n`a|b`|c\\|d')).split('\n');
  assert.equal(lines[2], '| a|b | c|d |');
});

test('表格：表头与分隔行列数不一致时按普通文本', () => {
  setGlyphMode('ascii');
  assert.equal(strip(renderMarkdown('a | b\n---')), 'a | b\n' + strip(renderMarkdown('---')));
  assert.equal(strip(renderMarkdown('a | b\n-|-|-\n1|2')), 'a | b\n-|-|-\n1|2');
});

test('表格：标题 / 列表 / 引用行即使含竖线也结束表格', () => {
  setGlyphMode('ascii');
  const md = 'a|b\n-|-\n1|2\n# next | heading | lost\n- item | x\n> q | y\n3|4';
  const lines = strip(renderMarkdown(md)).split('\n');
  assert.equal(lines.length, 7);
  assert.equal(lines[2], '| 1 | 2 |');
  assert.equal(lines[3], 'next | heading | lost');
  assert.equal(lines[4], '- item | x');
  assert.equal(lines[5], '| q | y');
  assert.equal(lines[6], '3|4');
});
