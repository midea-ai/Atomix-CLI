import test from 'node:test';
import assert from 'node:assert/strict';
import type { AtomixCore } from 'atomix-core';
import { BtwController } from '../src/tui/btwController';
import { btwPanelLines, btwPanelRows, btwStatusLabel, btwThreadSummary } from '../src/tui/btwPanel';
import { parseBtwCommand } from '../src/btwCommand';
import { Bridge } from '../src/tui/bridge';
import { t } from '../src/i18n';
import { formatBtwToolDetail } from '../src/tui/btwToolDetail';
import { estimateWidth } from '../src/tui/preview';
import { tFor } from '../src/errText';

function fixture(locale: 'en-US' | 'zh-CN' = 'en-US') {
  const listeners = new Map<string, (event: any) => void>();
  const threads = new Map<string, any>();
  const questions: string[] = [];
  let seq = 0, cancels = 0, last: any;
  const emit = (type: string, data: any) => listeners.get(type)?.({ type, ...data });
  const core = {
    getLocale: () => locale,
    on: (type: string, listener: (event: any) => void) => listeners.set(type, listener),
    listBtw: () => structuredClone([...threads.values()]),
    readBtw: (id: string) => { if (!threads.has(id)) throw new Error('missing thread'); return structuredClone(threads.get(id)); },
    requestBtw: (question: string, id?: string) => {
      questions.push(question);
      id ??= 'thread-' + ++seq;
      const thread = threads.get(id) ?? { sessionId: 'parent', threadId: id, createdSequence: seq, updatedAt: seq,
        anchor: { checkpointId: 'anchor' }, messages: [], requests: [] };
      last = { sessionId: 'parent', threadId: id, requestId: 'request-' + ++seq, generation: 1 };
      thread.requests.push({ ...last, status: 'running', question, startMessage: thread.messages.length });
      threads.set(id, thread);
      return last;
    },
    cancelBtw: () => { cancels++; threads.get(last.threadId).requests.at(-1).status = 'cancelled'; emit('btw:ended', { ...last, status: 'cancelled' }); return true; },
  } as unknown as AtomixCore;
  const controller = new BtwController(core, () => {});
  controller.bind('parent');
  return { controller, core, emit, threads, questions, get last() { return last; }, get cancels() { return cancels; } };
}

test('BTW summaries use an explicit UTC timestamp independent of display language', () => {
  const h = fixture();
  h.controller.submit('question', true);
  const thread = h.threads.get(h.last.threadId);
  thread.updatedAt = Date.parse('2026-11-06T02:03:04.000Z');
  for (const locale of ['en-US', 'zh-CN'] as const) {
    assert.ok(btwThreadSummary(thread, tFor(locale)).includes('2026-11-06T02:03:04.000Z'));
  }
});

test('BTW command parser preserves literal shell/file questions and rejects ambiguous flags', () => {
  assert.deepEqual(parseBtwCommand('/btw !ls @file'), { action: 'question', question: '!ls @file' });
  assert.deepEqual(parseBtwCommand('/btw -- --list'), { action: 'question', question: '--list' });
  assert.deepEqual(parseBtwCommand('/btw --new why\nnow?'), { action: 'question', question: 'why\nnow?' });
  assert.throws(() => parseBtwCommand('/btw --open a b'));
  assert.deepEqual(parseBtwCommand('/btw --tool 2'), { action: 'tool', index: 2 });
  for (const arg of ['0', '-1', '1.2', '9007199254740992']) assert.throws(() => parseBtwCommand(`/btw --tool ${arg}`));
});

test('BTW local errors and request statuses use the session language', () => {
  for (const locale of ['en-US', 'zh-CN'] as const) {
    const h = fixture(locale);
    const tr = tFor(locale);
    h.controller.command('/btw --unknown');
    assert.equal(h.controller.get().error, tr('cli.btw.invalidCommand'));
    h.controller.input('/clear');
    assert.equal(h.controller.get().error, tr('cli.btw.closeForMain'));
    h.controller.command('/btw first');
    h.controller.input('second');
    assert.equal(h.controller.get().error, tr('cli.btw.busy'));
    assert.deepEqual(h.questions, ['first']);
    assert.match(h.controller.draft().get().value, /second/);
    h.controller.command('/btw --tool 99');
    assert.equal(h.controller.get().error, tr('cli.btw.noToolResult', { index: 99 }));
    h.threads.set('foreign', { sessionId: 'other' });
    assert.doesNotThrow(() => h.controller.open('foreign'));
    assert.equal(h.controller.get().error, tr('cli.btw.wrongSession'));
    for (const status of ['running', 'completed', 'cancelled', 'failed', 'limited', 'interrupted', 'idle']) {
      const label = btwStatusLabel(status, tr);
      assert.equal(/[\u3400-\u9fff]/.test(label), locale === 'zh-CN');
    }
    assert.equal(btwStatusLabel('future-status', tr), 'future-status');
  }
});

test('selecting a missing or corrupt BTW thread displays its error without throwing out of the input handler', () => {
  const h = fixture();
  h.controller.command('/btw saved');
  h.controller.escape();
  h.controller.command('/btw --list');
  h.threads.clear();
  assert.doesNotThrow(() => h.controller.choose());
  assert.match(h.controller.get().error!, /missing thread/);
  assert.equal(h.controller.get().mode, 'list');
  assert.equal(h.questions.length, 1, 'reading failures never retry a model request');
});

test('BTW history refresh failure stays inside the side controller event handler', () => {
  const h = fixture();
  h.controller.command('/btw saved');
  h.core.listBtw = () => { throw new Error('history integrity failure'); };
  assert.doesNotThrow(() => h.emit('btw:message', {
    ...h.last, message: { type: 'assistant', message: { content: [{ type: 'text', text: 'answer' }] } },
  }));
  assert.match(h.controller.get().error!, /history integrity failure/);
  assert.equal(h.controller.get().running?.requestId, h.last.requestId);
  assert.equal(h.questions.length, 1);
  assert.doesNotThrow(() => h.emit('btw:ended', { ...h.last, status: 'completed' }));
  assert.equal(h.controller.get().running, null);
  assert.match(h.controller.get().error!, /history integrity failure/);
});

test('tool expansion is scoped by thread, survives reopening, and never submits a question', () => {
  const h = fixture();
  h.controller.command('/btw first');
  const first = h.last.threadId;
  const thread = h.threads.get(first);
  // Reused provider tool IDs in separate requests must still expand independently.
  thread.messages = ['first saved result', 'second saved result'].map(text => ({ type: 'user', message: {
    content: [{ type: 'tool_result', tool_use_id: 'same-id', content: [{ type: 'text', text },
      { type: 'image', source: { type: 'base64', data: 'SECRET_IMAGE_BYTES', media_type: 'image/png' } }] }],
  } }));
  h.controller.open(first);
  assert.doesNotMatch(btwPanelLines(h.controller.get(), 200).join('\n'), /first saved result/);
  h.controller.command('/btw --tool 2');
  const output = btwPanelLines(h.controller.get(), 200).join('\n');
  assert.match(output, /second saved result/);
  assert.doesNotMatch(output, /first saved result|SECRET_IMAGE_BYTES/);
  assert.equal(h.questions.length, 1);
  assert.deepEqual(h.controller.history(), ['first']);
  h.controller.command('/btw --tool 3');
  assert.match(h.controller.get().error!, /No BTW tool/);
  assert.deepEqual(h.controller.get().expandedTools, [2]);
  h.controller.escape();
  h.controller.command('/btw second');
  assert.deepEqual(h.controller.get().expandedTools, []);
  h.controller.open(first);
  assert.deepEqual(h.controller.get().expandedTools, [2]);
  h.controller.command('/btw --tool 2');
  assert.deepEqual(h.controller.get().expandedTools, []);
  h.controller.bind('child');
  assert.deepEqual(h.controller.get().expandedTools, []);
});

test('BTW tool rows disclose omitted originals using the owning request metadata', () => {
  const h = fixture();
  h.controller.command('/btw read file');
  const thread = h.threads.get(h.last.threadId);
  thread.requests[0].tools = [{ toolUseId: 'read', output: { retained: 'omitted' } }];
  thread.inheritedFrom = { sessionId: 'ancestor', threadId: 'original-thread' };
  thread.messages = [{ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'read', content: 'saved summary' }] } }];
  h.controller.open(thread.threadId);
  assert.ok(btwPanelLines(h.controller.get(), 200).join('\n').includes(t('cli.btw.outputOmitted')));
  assert.ok(btwPanelLines(h.controller.get(), 200).join('\n').includes(t('cli.btw.inheritedFrom', { session: 'ancestor', thread: 'original-thread' })));
});

test('expanding full output resolves request ownership on demand and surfaces read failure', () => {
  const h = fixture();
  h.controller.command('/btw read');
  const thread = h.threads.get(h.last.threadId);
  thread.requests[0].tools = [{ toolUseId: 'read', name: 'Read', output: { retained: 'asset' } }];
  thread.messages = [{ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'read', content: 'model summary' }] } }];
  const reads: string[][] = [];
  h.core.readBtwTool = (threadId, requestId, toolUseId) => {
    reads.push([threadId, requestId, toolUseId]);
    return { name: 'Read', readAt: 1, output: { retained: 'inline', mediaType: 'application/json', bytes: 10, data: {} },
      value: { data: { text: 'complete output' }, resultForAssistant: 'model summary' } };
  };
  h.controller.open(thread.threadId);
  assert.equal(reads.length, 0);
  h.controller.command('/btw --tool 1');
  assert.deepEqual(reads, [[thread.threadId, h.last.requestId, 'read']]);
  assert.match(btwPanelLines(h.controller.get(), 200).join('\n'), /complete output/);
  h.controller.command('/btw --tool 1');
  h.core.readBtwTool = () => { throw new Error('asset integrity failure'); };
  h.controller.command('/btw --tool 1');
  assert.deepEqual(h.controller.get().expandedTools, []);
  assert.match(h.controller.get().error!, /asset integrity failure/);
  assert.equal(h.questions.length, 1);
});

test('full tool detail formatting hides image payloads and escapes terminal controls', () => {
  const text = formatBtwToolDetail({ content: [
    { type: 'text', text: '\u001b[2Jhello' },
    { type: 'image', source: { type: 'base64', data: 'SECRET' } },
  ] });
  assert.doesNotMatch(text, /SECRET|\u001b/);
  assert.match(text, /hello/);
  assert.match(text, /\\u001b/);
});

test('side input uses per-thread history and drafts; escape cancels BTW then closes without main calls', () => {
  const h = fixture();
  h.controller.command('/btw first');
  const first = h.controller.get().selected!;
  h.controller.draft().setDraft('first draft', 'append', 'keyboard');
  h.controller.escape();
  assert.equal(h.cancels, 1);
  assert.equal(h.controller.get().open, true);
  h.controller.escape();
  assert.equal(h.controller.get().open, false);
  h.controller.command('/btw second');
  h.controller.escape();
  h.controller.draft().setDraft('second draft', 'append', 'keyboard');
  h.controller.open(first);
  assert.equal(h.controller.draft().get().value, 'first draft');
  h.controller.input('!ls @file');
  assert.deepEqual(h.questions, ['first', 'second', '!ls @file']);
  assert.deepEqual(h.controller.history(), ['!ls @file', 'first']);
  h.controller.input('/diverge');
  assert.equal(h.questions.length, 3);
  assert.match(h.controller.get().error!, /Close BTW/);
});

test('late events cannot replace the current request or bleed into a different session', () => {
  const h = fixture();
  h.controller.command('/btw first');
  const old = { ...h.last };
  h.controller.escape();
  h.controller.command('/btw second');
  const current = { ...h.last };
  h.emit('btw:chunk', { ...current, chunk: { type: 'text', content: 'current', delta: 'current' } });
  h.emit('btw:ended', { ...old, status: 'failed', error: 'late' });
  assert.equal(h.controller.get().running?.requestId, current.requestId);
  assert.equal(h.controller.get().stream, 'current');
  h.emit('btw:chunk', { ...current, generation: 0, chunk: { type: 'text', content: 'stale', delta: 'stale' } });
  assert.equal(h.controller.get().stream, 'current');
  h.controller.bind('child');
  h.emit('btw:chunk', { ...current, chunk: { type: 'text', content: 'parent', delta: 'parent' } });
  assert.equal(h.controller.get().stream, '');
  assert.equal(h.controller.get().open, false);
});

test('thread arrows respect closed/list focus and list selection opens the highlighted thread', () => {
  const h = fixture();
  for (const [i, id] of ['a', 'b', 'c'].entries()) h.threads.set(id, {
    threadId: id, sessionId: 'parent', createdSequence: i, updatedAt: i,
    anchor: { checkpointId: 'anchor' }, messages: [], requests: [],
  });
  h.controller.command('/btw --list');
  h.controller.moveThread(-1);
  h.controller.moveThread(1);
  assert.equal(h.controller.get().selected, null, 'list arrows do not invent a detail selection');
  h.controller.escape();
  assert.equal(h.controller.get().mode, 'detail');
  h.controller.moveThread(-1);
  assert.equal(h.controller.get().open, false);
  h.controller.command('/btw --list');
  h.controller.moveList(1);
  assert.match(btwPanelLines(h.controller.get(), 80)[1], /^›/);
  h.controller.choose();
  assert.equal(h.controller.get().selected, 'b');
  h.controller.moveThread(-1);
  assert.equal(h.controller.get().selected, 'a');
  h.controller.moveThread(1);
  assert.equal(h.controller.get().selected, 'b');
  h.controller.escape();
  h.controller.moveThread(-1);
  assert.equal(h.controller.get().selected, 'b');
  assert.equal(h.controller.get().open, false);
});

test('question-only panels have no trailing spacer and wrapped errors retain their style', () => {
  const h = fixture();
  h.controller.submit('hi', true);
  const rows = btwPanelRows(h.controller.get(), 80);
  assert.equal(rows.at(-1)?.text, 'hi');
  h.controller.input('/not-allowed');
  const errors = btwPanelRows(h.controller.get(), 10).filter(row => row.kind === 'error');
  assert.ok(errors.length > 1);
  assert.ok(errors.every(row => estimateWidth(row.text) <= 10));
});

test('single-line scrolling uses the real viewport height and moves on the first key', () => {
  const h = fixture();
  h.controller.page(-1, 100, 10, 1);
  assert.equal(h.controller.get().scroll, 89);
  h.controller.page(1, 100, 10, 1);
  assert.equal(h.controller.get().scroll, null);
  h.controller.page(-1, 5, 10, 1);
  assert.equal(h.controller.get().scroll, null, 'short content stays at the bottom');
});

test('browsing keeps its scroll position as new output arrives and hides thinking', () => {
  const h = fixture();
  h.controller.command('/btw question');
  h.controller.page(-1, 100, 8);
  const row = h.controller.get().scroll;
  h.emit('btw:chunk', { ...h.last, chunk: { type: 'text', content: 'answer\n'.repeat(40), delta: 'answer' } });
  h.emit('btw:chunk', { ...h.last, chunk: { type: 'thinking', content: 'private thinking', delta: 'private' } });
  assert.equal(h.controller.get().scroll, row);
  assert.equal(h.controller.get().unread, true);
  const lines = btwPanelLines(h.controller.get(), 30);
  assert.ok(lines.length > 8);
  assert.equal(lines.some(line => line.includes('private thinking')), false);
  h.controller.page(100, lines.length, 8);
  assert.equal(h.controller.get().scroll, null);
  assert.equal(h.controller.get().unread, false);
});

test('Bridge routes BTW output away from the main transcript, preview, usage, todos and processing state', () => {
  const h = fixture();
  const bridge = new Bridge(h.core);
  bridge.setSessionId('parent');
  bridge.btw.command('/btw private');
  h.emit('btw:chunk', { ...h.last, chunk: { type: 'text', content: 'side answer', delta: 'side answer' } });
  h.emit('btw:usage', { ...h.last, usage: { input_tokens: 999, output_tokens: 99 } });
  const state = bridge.getState();
  assert.equal(state.btw.stream, 'side answer');
  assert.equal(state.streamText, '');
  assert.deepEqual(state.items, []);
  assert.deepEqual(state.todos, []);
  assert.equal(state.usage, null);
  assert.equal(state.processing, false);
});

test('question separators and highlighting survive wrapping without treating tool results as questions', () => {
  const h = fixture();
  h.controller.command('/btw first');
  const thread = h.threads.get(h.last.threadId);
  thread.messages = [
    { type: 'user', message: { content: '第一问中文😀\ncontinued question' } },
    { type: 'assistant', message: { content: [{ type: 'text', text: 'first answer' }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'read', content: 'result' }] } },
    { type: 'user', message: { content: [{ type: 'text', text: 'second question' }] } },
    { type: 'assistant', message: { content: [{ type: 'text', text: 'second answer' }] } },
  ];
  h.controller.open(thread.threadId);
  const rows = btwPanelRows(h.controller.get(), 80);
  assert.equal(rows.filter(row => row.kind === 'divider').length, 2);
  assert.deepEqual(rows.filter(row => row.kind === 'question').map(row => row.text), ['第一问中文😀', 'continued question', 'second question']);
  assert.ok(rows.some(row => row.kind === 'body' && row.text.includes('first answer')));
  const narrow = btwPanelRows(h.controller.get(), 8);
  assert.ok(narrow.every(row => estimateWidth(row.text) <= 8));
  assert.ok(narrow.filter(row => row.kind === 'question').length > 3);
});

test('long multiline history questions occupy one list row so selection remains visible', () => {
  const h = fixture();
  h.controller.command('/btw ' + '很长的问题\n'.repeat(20));
  h.controller.escape();
  h.controller.command('/btw second');
  h.controller.escape();
  h.controller.command('/btw --list');
  assert.equal(btwPanelLines(h.controller.get(), 30).length, 2);
});

test('BTW detail and tabbed history stay within the real viewport width after resize', () => {
  const h = fixture();
  h.controller.command('/btw ' + '中文\t👩‍💻\n'.repeat(20));
  h.emit('btw:chunk', { ...h.last, chunk: { type: 'text', content: '结果\t👍🏻\n'.repeat(200), delta: '' } });
  for (const width of [1, 2, 5, 8, 20, 80]) {
    const lines = btwPanelLines(h.controller.get(), width);
    assert.ok(lines.every(line => estimateWidth(line) <= width), `detail overflow at ${width}`);
  }
  h.controller.escape();
  h.controller.command('/btw second\tquestion');
  h.controller.escape();
  h.controller.command('/btw --list');
  h.controller.moveList(1);
  for (const width of [1, 2, 5, 8, 20, 80, 200]) {
    const lines = btwPanelLines(h.controller.get(), width);
    assert.equal(lines.length, 2, `list rows changed at ${width}`);
    assert.ok(lines.every(line => estimateWidth(line) <= width));
    assert.match(lines[1], /^›/);
  }
});

test('BTW list shows anchor, inherited source and status in the requested session language', () => {
  const h = fixture();
  h.controller.command('/btw question');
  const thread = h.threads.get(h.last.threadId);
  thread.anchor.checkpointId = 'checkpoint-1';
  thread.inheritedFrom = { sessionId: 'parent-source', threadId: 'ancestor' };
  h.controller.escape();
  h.controller.command('/btw --list');
  const zh = btwPanelLines(h.controller.get(), 200, tFor('zh-CN')).join('\n');
  const en = btwPanelLines(h.controller.get(), 200, tFor('en-US')).join('\n');
  assert.match(zh, /已取消.*锚点 #checkp.*来自 #parent.*question/);
  assert.match(en, /Cancelled.*Anchor #checkp.*From #parent.*question/);
  h.controller.open(thread.threadId);
  const detail = formatBtwToolDetail({ type: 'image' }, tFor('zh-CN'));
  assert.match(detail, /终端不显示/);
});
