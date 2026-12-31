import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTerminalInput, type TerminalInput } from '../src/tui/terminalInput';

const START = '\x1b[200~';
const END = '\x1b[201~';

test('独立 Esc：100ms 后的字符不被合并为 Meta 按键', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const events: TerminalInput[] = [];
  const reader = createTerminalInput((e) => events.push(e));
  try {
    reader.write('\x1b');
    t.mock.timers.tick(100);
    reader.write('c');
    assert.equal(events.length, 2);
    assert.ok(events[0].kind === 'key' && events[0].key.escape);
    assert.ok(events[1].kind === 'key' && events[1].input === 'c' && !events[1].key.meta);
  } finally {
    reader.dispose();
  }
});

test('Esc 分流仍保留 30ms 内的粘贴起始标记分片和显式 Meta 按键', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const events: TerminalInput[] = [];
  const reader = createTerminalInput((e) => events.push(e));
  try {
    reader.write('\x1b');
    t.mock.timers.tick(10);
    reader.write('[200~hello' + END);
    reader.write('\x1bc');
    assert.equal(events.length, 2);
    assert.deepEqual(events[0], { kind: 'paste', text: 'hello' });
    assert.ok(events[1].kind === 'key' && events[1].key.meta);
  } finally {
    reader.dispose();
  }
});

test('bracketed paste：结束标记在任意位置拆片，随后 Enter 正常到达', () => {
  for (let split = 1; split < END.length; split++) {
    const events: TerminalInput[] = [];
    const reader = createTerminalInput((e) => events.push(e));
    try {
      reader.write(START + 'hello' + END.slice(0, split));
      reader.write(END.slice(split));
      reader.write('\r');
      assert.deepEqual(events[0], { kind: 'paste', text: 'hello' });
      assert.equal(events.length, 2);
      assert.ok(events[1].kind === 'key' && events[1].key.return);
    } finally {
      reader.dispose();
    }
  }
});

test('bracketed paste：起始标记跨片，结束后的字符和按键各处理一次', () => {
  const events: TerminalInput[] = [];
  const reader = createTerminalInput((e) => events.push(e));
  try {
    reader.write(START.slice(0, 3));
    reader.write(START.slice(3) + 'hello' + END + 'x');
    reader.write(START + 'world' + END + '\r');
    assert.equal(events.length, 4);
    assert.deepEqual(events[0], { kind: 'paste', text: 'hello' });
    assert.ok(events[1].kind === 'key' && events[1].input === 'x');
    assert.deepEqual(events[2], { kind: 'paste', text: 'world' });
    assert.ok(events[3].kind === 'key' && events[3].key.return);
  } finally {
    reader.dispose();
  }
});

test('非 bracketed：单字符尾片并入原文，Enter 前先冲刷缓冲', () => {
  const events: TerminalInput[] = [];
  const reader = createTerminalInput((e) => events.push(e));
  try {
    reader.write('a'.repeat(256));
    reader.write('z');
    assert.equal(events.length, 0);
    reader.write('\r');
    assert.deepEqual(events[0], { kind: 'paste', text: 'a'.repeat(256) + 'z' });
    assert.equal(events.length, 2);
    assert.ok(events[1].kind === 'key' && events[1].key.return);
  } finally {
    reader.dispose();
  }
});

test('非 bracketed：停歇后提交，切入 bracketed 不丢已有缓冲', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const events: TerminalInput[] = [];
  const reader = createTerminalInput((e) => events.push(e));
  try {
    reader.write('a'.repeat(256));
    reader.write('z');
    t.mock.timers.tick(30);
    assert.deepEqual(events, [{ kind: 'paste', text: 'a'.repeat(256) + 'z' }]);
    reader.write('b'.repeat(256));
    reader.write(START + 'next' + END);
    assert.deepEqual(events.slice(1), [
      { kind: 'paste', text: 'b'.repeat(256) }, { kind: 'paste', text: 'next' },
    ]);
    t.mock.timers.tick(30);
    assert.equal(events.length, 3);
  } finally {
    reader.dispose();
  }
});

test('按键解析：方向、退格、前向 Delete、Ctrl+V、Shift+Tab 保留语义', () => {
  const events: TerminalInput[] = [];
  const reader = createTerminalInput((e) => events.push(e));
  try {
    for (const data of ['\x1b[D', '\x1b[C', '\x7f', '\x1b[3~', '\x16', '\x1b[Z']) reader.write(data);
    const keys = events.map((e) => {
      assert.equal(e.kind, 'key');
      return e as Extract<TerminalInput, { kind: 'key' }>;
    });
    assert.equal(keys.length, 6);
    assert.ok(keys[0].key.leftArrow);
    assert.ok(keys[1].key.rightArrow);
    assert.ok(keys[2].key.backspace && !keys[2].key.delete);
    assert.ok(keys[3].key.delete && !keys[3].key.backspace);
    assert.ok(keys[4].key.ctrl && keys[4].input === 'v');
    assert.ok(keys[5].key.tab && keys[5].key.shift);
  } finally {
    reader.dispose();
  }
});

test('dispose：卸载后不提交尚未完成的粘贴', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const events: TerminalInput[] = [];
  const reader = createTerminalInput((e) => events.push(e));
  reader.write('a'.repeat(256));
  reader.dispose();
  t.mock.timers.tick(100);
  assert.deepEqual(events, []);
});
