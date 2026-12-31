/** 粘贴文本处理（src/tui/pasteText.ts）：归一化、超长折叠占位符、提交展开、原子编辑区间 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  PASTE_COLLAPSE_CHARS,
  sanitizePastedText,
  collapsePaste,
  expandPastes,
  isPastePlaceholder,
  atomicSpans,
  spanEndingAt,
  spanStartingAt,
  resetPastesForTest,
} from '../src/tui/pasteText';

beforeEach(() => resetPastesForTest());

test('sanitizePastedText：\\r 归一为 \\n、tab 转空格、剥离 C0、去尾部空行', () => {
  assert.equal(sanitizePastedText('a\r\nb\rc\td\x07\n\n'), 'a\nb\nc  d');
  assert.equal(sanitizePastedText('\n\n'), '');
});

test('collapsePaste：未超长返回 null，不登记', () => {
  assert.equal(collapsePaste('a'.repeat(PASTE_COLLAPSE_CHARS)), null);
  assert.equal(collapsePaste('短文本\n两行'), null);
});

test('collapsePaste：超长多行按行数标注，超长单行按字数标注；提交时展开并用后即焚', () => {
  const multi = Array.from({ length: 12 }, (_, i) => `line ${i} ${'x'.repeat(20)}`).join('\n');
  const ph = collapsePaste(multi)!;
  assert.equal(ph, '[粘贴#1 12行]');
  assert.ok(isPastePlaceholder(ph));

  const single = '汉'.repeat(PASTE_COLLAPSE_CHARS + 1); // 按码点计数，不按 UTF-16 长度
  const ph2 = collapsePaste(single)!;
  assert.equal(ph2, `[粘贴#2 ${PASTE_COLLAPSE_CHARS + 1}字]`);

  const value = `看下这段：${ph}\n和 ${ph2} 有何不同`;
  assert.equal(expandPastes(value), `看下这段：${multi}\n和 ${single} 有何不同`);
  assert.ok(!isPastePlaceholder(ph));
  assert.equal(expandPastes(value), value); // 已焚毁：按字面保留
});

test('expandPastes：手打的伪占位符与改残的占位符按字面保留', () => {
  const ph = collapsePaste('y'.repeat(300))!;
  assert.equal(expandPastes('[粘贴#9 5行]'), '[粘贴#9 5行]');
  const broken = ph.slice(0, -1);
  assert.equal(expandPastes(broken), broken);
});

test('atomicSpans：登记的粘贴占位符与图片占位符按码点区间返回（升序），未登记的不算', () => {
  const ph = collapsePaste('z'.repeat(300))!; // [粘贴#1 300字]
  const value = `汉 [image#2] ${ph} 尾 [粘贴#7 2行]`;
  const spans = atomicSpans(value);
  const chars = [...value];
  assert.equal(spans.length, 2);
  assert.equal(chars.slice(spans[0].start, spans[0].end).join(''), '[image#2]');
  assert.equal(chars.slice(spans[1].start, spans[1].end).join(''), ph);
  assert.equal(spanEndingAt(spans, spans[1].end), spans[1]);
  assert.equal(spanStartingAt(spans, spans[0].start), spans[0]);
  assert.equal(spanEndingAt(spans, spans[1].end - 1), undefined);
});

test('buildUserInput:@图片 改写为带绝对路径的占位文本,并附 image block(无视觉主代理可把路径转给视觉子代理)', async () => {
  const os = await import('os');
  const fs = await import('fs');
  const path = await import('path');
  const { buildUserInput } = await import('../src/tui/images');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atomix-img-'));
  const png = path.join(dir, 'shot.png');
  fs.writeFileSync(png, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64'));
  try {
    const { input, display } = await buildUserInput('看看 @shot.png 有什么问题', dir);
    assert.ok(Array.isArray(input));
    const blocks = input as Array<{ type: string; text?: string }>;
    assert.equal(blocks[0].type, 'text');
    assert.equal(blocks[0].text, `看看 [image: shot.png (${png})] 有什么问题`);
    assert.equal(display, blocks[0].text);
    assert.equal(blocks[1].type, 'image');
    // 不存在的图片不改写,留给 core 报错
    const miss = await buildUserInput('@nope.png', dir);
    assert.equal(miss.input, '@nope.png');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
