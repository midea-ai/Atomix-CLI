import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import React from 'react';
import { render } from 'ink';
import { SelectList } from '../src/tui/components/SelectList';
import { estimateWidth } from '../src/tui/preview';

const settle = () => new Promise(resolve => setTimeout(resolve, 50));

test('selection resets across menus, survives equivalent option arrays, and handles cancellation', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  Object.assign(input, { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
  Object.assign(output, { isTTY: true, columns: 30, rows: 12 });
  let rendered = '';
  const frames: string[] = [];
  output.on('data', chunk => { rendered += chunk.toString(); frames.push(chunk.toString()); });
  output.resume();
  const selected: string[][] = [];
  let cancels = 0;
  const element = (values: string[]) => React.createElement(SelectList, {
    options: values.map(value => ({ value, label: value.repeat(80), hint: 'long hint '.repeat(30) })),
    onSubmit: (values: string[]) => selected.push(values), onCancel: () => { cancels++; },
  });
  const view = render(element(['a', 'b', 'c']), { stdin: input as unknown as NodeJS.ReadStream,
    stdout: output as unknown as NodeJS.WriteStream, stderr: output as unknown as NodeJS.WriteStream,
    exitOnCtrlC: false, patchConsole: false, debug: true });
  try {
    await settle();
    input.write('\u001b[B'); await settle();
    view.rerender(element(['a', 'b', 'c'])); await settle();
    input.write('\r'); await settle();
    assert.deepEqual(selected, [['b']], 'a normal rerender must not reset keyboard selection: ' + rendered);
    view.rerender(element(['new'])); await settle();
    input.write('\r'); await settle();
    assert.deepEqual(selected, [['b'], ['new']]);
    input.write('\u001b'); await settle();
    input.write('\u0003'); await settle();
    assert.equal(cancels, 2);
    view.rerender(element([])); await settle();
    input.write('\r'); await settle();
    assert.equal(selected.length, 2);
    for (const frame of frames) {
      const lines = frame.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '').trimEnd().split('\n');
      assert.ok(lines.length <= 4, `list frame overflow: ${lines.length}`);
      assert.ok(lines.every(line => estimateWidth(line) <= 30), 'long option wrapped beyond viewport');
    }
  } finally {
    view.unmount(); view.cleanup(); input.destroy(); output.destroy();
  }
});
