import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { splitPastedFiles } from '../src/tui/images';

test('splitPastedFiles：混合复制时非图片文件路径保留，不存在的路径丢弃', () => {
  const dir = mkdtempSync(join(tmpdir(), 'atomix-images-'));
  try {
    const png = join(dir, 'picture.png');
    const txt = join(dir, 'notes.txt');
    writeFileSync(png, 'x');
    writeFileSync(txt, 'y');
    const missing = join(dir, 'gone.jpg');
    assert.deepEqual(splitPastedFiles([png, txt, missing]), { images: [png], others: [txt] });
    assert.deepEqual(splitPastedFiles([txt]), { images: [], others: [txt] });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
