import { test } from 'node:test';
import assert from 'node:assert/strict';
import { selectWindow } from '../src/tui/selectWindow';

test('selection windows preserve small lists and bound hints plus options to the row budget', () => {
  for (const length of [0, 1, 2, 11, 100]) for (const rows of [8, 10, 12, 16, 24, 40]) {
    for (let index = 0; index < Math.max(1, length); index++) {
      const w = selectWindow(length, index, rows);
      assert.ok(w.winStart >= 0);
      assert.ok(w.winStart + w.count <= length);
      if (length) assert.ok(index >= w.winStart && index < w.winStart + w.count);
      assert.ok(w.count + (w.hints ? 3 : 0) <= Math.max(1, rows - 8));
    }
  }
  assert.equal(selectWindow(2, 1, 24).count, 2);
  assert.equal(selectWindow(2, 1, 24).winStart, 0);
});
