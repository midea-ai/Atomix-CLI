import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import React from 'react';
import { render } from 'ink';
import type { AtomixCore } from 'atomix-core';
import { App } from '../src/tui/App';
import { Bridge } from '../src/tui/bridge';
import { emptyBtwView } from '../src/tui/btwController';
import { estimateWidth } from '../src/tui/preview';
import { DraftStore } from '../src/tui/draftStore';
import { btwPanelLines } from '../src/tui/btwPanel';

const settle = () => new Promise(resolve => setTimeout(resolve, 75));
test('BTW App fits small terminals with active main tool and long side draft', async () => {
  for (const [columns, rows] of [[80, 24], [40, 15], [30, 12], [20, 10], [20, 8]]) for (const draft of ['中文 follow-up '.repeat(30), '', '/btw']) for (const mode of ['btw', 'select']) {
    const input = new PassThrough(), output = new PassThrough();
    Object.assign(input, { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
    Object.assign(output, { isTTY: true, columns, rows });
    let frame = '';
    output.on('data', chunk => { if (chunk.toString().includes('BTW')) frame = chunk.toString(); });
    output.resume();
    let cancelled = 0, interrupted = 0;
    const bridge = new Bridge({ on() {}, interruptSession() { interrupted++; }, getLocale: () => 'en-US', getCustomCommands: async () => [] } as unknown as AtomixCore);
    (bridge as any).set({ processing: true, modelName: 'test-model', sessionId: 'parent', extStatus: 'external status '.repeat(100),
      streamText: 'main reply '.repeat(100), streamThinkingChars: 1000,
      todos: Array.from({ length: 8 }, (_, id) => ({ id, content: 'main todo', activeForm: 'working', status: 'pending' })),
      interactions: mode === 'select' ? [{ kind: 'select', question: 'BTW checkpoint picker '.repeat(20), options: Array.from({ length: 20 }, (_, i) => ({ label: 'long summary '.repeat(30), hint: 'checkpoint-id', value: String(i) })), respond: () => { cancelled++; } }] : [],
      runningTool: { toolName: 'Read', title: 'Reading long/path/to/file.ts', toolUseId: 'read', startedAt: Date.now(), lastLine: 'tool status' },
      btw: { ...emptyBtwView(), open: true, selected: 'thread', threads: [{ threadId: 'thread',
        anchor: { checkpointId: 'anchor' }, requests: [], messages: [{ type: 'assistant', message: { content: [{ type: 'text', text: 'side answer\n'.repeat(100) }] } }],
      }] },
    });
    bridge.btw.draft().set({ value: draft, cursor: Math.min(30, [...draft].length) });
    const view = render(React.createElement(App, { bridge, cwd: '/test/project', initialHistory: [], appConfig: {} }), {
      stdin: input as unknown as NodeJS.ReadStream, stdout: output as unknown as NodeJS.WriteStream,
      stderr: output as unknown as NodeJS.WriteStream, exitOnCtrlC: false, patchConsole: false, debug: true,
    });
    try {
      await settle();
      const lines = frame.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '').trimEnd().split('\n');
      assert.ok(frame.includes('BTW'), 'App did not render BTW');
      assert.ok(lines.length < rows, `${mode} ${columns}x${rows}: frame has ${lines.length} rows:\n${lines.join('\n')}`);
      assert.ok(lines.every(line => estimateWidth(line) <= columns), `frame width exceeds ${columns}`);
      if (mode === 'select') {
        input.write('\u001b'); await settle();
        assert.equal(cancelled, 1);
        assert.equal(interrupted, 0, 'picker cancellation must not interrupt the main task');
      }
    } finally { view.unmount(); view.cleanup(); input.destroy(); output.destroy(); }
  }
});

test('BTW App gives queued permission and multi-question cards exclusive keyboard ownership then restores the side draft', async () => {
  const input = new PassThrough(), output = new PassThrough();
  Object.assign(input, { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
  Object.assign(output, { isTTY: true, columns: 80, rows: 24 });
  let rendered = '';
  output.on('data', chunk => { rendered += chunk.toString(); });
  output.resume();
  const listeners = new Map<string, (event: any) => void>();
  const permissions: any[] = [], answers: any[] = [], sideQuestions: string[] = [];
  let mainInputs = 0;
  const thread = { threadId: 'side', sessionId: 'parent', anchor: { checkpointId: 'anchor' },
    messages: [], requests: [], updatedAt: 1, createdSequence: 1 };
  const core = {
    on(name: string, listener: (event: any) => void) { listeners.set(name, listener); },
    getLocale: () => 'en-US', getCustomCommands: async () => [],
    readBtw: () => thread, listBtw: () => [thread],
    requestBtw: (question: string) => { sideQuestions.push(question); throw new Error('unexpected side submission'); },
    respondToToolPermission: (answer: any) => permissions.push(answer),
    respondToAskQuestion: (answer: any) => answers.push(answer),
    processUserInput: () => { mainInputs++; }, injectUserInput: () => { mainInputs++; return true; },
  } as unknown as AtomixCore;
  const bridge = new Bridge(core);
  bridge.setSessionId('parent');
  bridge.btw.bind('parent');
  bridge.btw.open('side');
  bridge.btw.draft().set({ value: '中文😀tail', cursor: 3 });
  const view = render(<App bridge={bridge} cwd="/tmp/workspace" initialHistory={[]} appConfig={{}} />, {
    stdin: input as any, stdout: output as any, stderr: output as any, patchConsole: false, exitOnCtrlC: false,
  });
  try {
    await settle();
    listeners.get('state:update')!({ state: 'processing' });
    listeners.get('tool:permission:request')!({ agentId: 'main', toolName: 'Write', title: 'Approval', content: 'test patch', options: [] });
    listeners.get('ask:question:request')!({ agentId: 'main', questions: [
      { question: 'Color?', header: 'Color', options: [{ label: 'Red' }, { label: 'Blue' }], multiSelect: false },
      { question: 'Animal?', header: 'Animal', options: [{ label: 'Cat' }, { label: 'Dog' }], multiSelect: false },
    ] });
    await settle();
    input.write('y'); await settle();
    assert.equal(permissions.length, 1);
    assert.equal(permissions[0].selected, 'agree');
    assert.equal(bridge.getState().interactions[0]?.kind, 'question');
    input.write('\r'); await settle();
    assert.equal(answers.length, 0, 'first question must not pop the complete interaction');
    input.write('\u001b[B'); await settle();
    input.write('\r'); await settle();
    assert.deepEqual(answers, [{ agentId: 'main', answers: { 'Color?': 'Red', 'Animal?': 'Dog' } }]);
    assert.equal(bridge.getState().interactions.length, 0);
    assert.equal(bridge.btw.get().open, true);
    assert.deepEqual(bridge.btw.draft().get().value, '中文😀tail');
    input.write('追加'); await settle();
    assert.equal(bridge.btw.draft().get().value, '中文😀追加tail', 'restored input must retain its cursor');
    assert.deepEqual(sideQuestions, []);
    assert.equal(mainInputs, 0);
    const older = { ...thread, createdSequence: 1, messages: [{ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: Array.from({ length: 50 }, (_, i) => `older-row-${i}-end`).join('\n') }] } }] };
    const newer = { ...older, threadId: 'newer', createdSequence: 2 };
    (core as any).listBtw = () => [newer, older];
    (core as any).readBtw = (id: string) => id === 'newer' ? newer : older;
    rendered = '';
    bridge.btw.open('side');
    await settle();
    const saved = { ...bridge.btw.draft().get() };
    const lines = btwPanelLines(bridge.btw.get(), 78);
    const visibleRows = [...rendered.matchAll(/older-row-(\d+)-end/g)].map(match => Number(match[1]));
    assert.ok(visibleRows.length > 0, 'baseline viewport must render before scrolling');
    const firstVisible = lines.findIndex(line => line.includes(`older-row-${Math.min(...visibleRows)}-end`));
    assert.ok(firstVisible > 0, 'fixture must overflow the viewport');
    rendered = '';
    input.write('\u001b[A'); await settle();
    const scroll = bridge.btw.get().scroll;
    assert.equal(scroll, firstVisible - 1, 'first up key moves the actual viewport by one row');
    assert.ok(rendered.includes(lines[firstVisible - 1]), 'the formerly hidden row must actually render');
    assert.deepEqual(bridge.btw.draft().get(), saved, 'up does not recall questions or move the cursor');
    input.write('\u001b[B'); await settle();
    assert.equal(bridge.btw.get().scroll, null, 'down returns to the bottom');
    input.write('\u001b[C'); await settle();
    assert.equal(bridge.btw.get().selected, 'newer');
    input.write('\u001bOD'); await settle();
    assert.equal(bridge.btw.get().selected, 'side');
    assert.deepEqual(bridge.btw.draft().get(), saved, 'switching threads preserves each draft and cursor');
    bridge.btw.command('/btw --list');
    await settle();
    input.write('\u001b[B'); await settle();
    assert.equal(bridge.btw.get().listIndex, 1, 'list down arrow selects the next thread');
    const highlighted = bridge.btw.get().threads[1].threadId;
    input.write('\r'); await settle();
    assert.equal(bridge.btw.get().selected, highlighted, 'Enter opens the highlighted list entry');
    assert.equal(bridge.btw.get().mode, 'detail');
    bridge.btw.input('/btw --close');
    assert.equal(bridge.btw.get().open, true, 'side input no longer executes slash commands');
    assert.deepEqual(sideQuestions, []);
  } finally { view.unmount(); view.cleanup(); input.destroy(); output.destroy(); }
});

test('pending diverge keeps lookalike commands as drafts and routes cancellation keys by phase', async () => {
  const input = new PassThrough(), output = new PassThrough();
  Object.assign(input, { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
  Object.assign(output, { isTTY: true, columns: 80, rows: 24 });
  output.resume();
  let cancellations = 0, interruptions = 0, submitted = 0;
  const bridge = new Bridge({ on() {}, getLocale: () => 'en-US', getCustomCommands: async () => [],
    processUserInput: () => { submitted++; }, injectUserInput: () => { submitted++; return true; },
  } as unknown as AtomixCore);
  bridge.cancelDiverge = () => {
    cancellations++;
    if (bridge.getState().divergeCommitting) return false;
    (bridge as any).set({ divergePending: false });
    return true;
  };
  bridge.interrupt = () => { interruptions++; };
  (bridge as any).set({ processing: true, modelName: 'test', divergePending: true });
  const draft = new DraftStore();
  const view = render(<App bridge={bridge} cwd="/tmp/workspace" initialHistory={[]} appConfig={{}} draftStore={draft} />, {
    stdin: input as any, stdout: output as any, stderr: output as any, patchConsole: false, exitOnCtrlC: false,
  });
  try {
    await settle();
    for (const text of ['/divergent', '/diverge-helper argument', 'keep 中文😀', '!echo keep']) {
      draft.set({ value: text, cursor: [...text].length });
      await settle(); input.write('\r'); await settle();
      assert.equal(draft.get().value, text, 'pending input must remain an editable draft');
      assert.equal(submitted, 0);
    }
    draft.clear(); await settle();
    input.write('\u001b'); await settle();
    assert.equal(cancellations, 1);
    assert.equal(interruptions, 0);
    assert.equal(bridge.getState().processing, true);
    input.write('\u001b'); await settle();
    assert.equal(interruptions, 1, 'second Escape can interrupt the still-running parent');
    (bridge as any).set({ divergePending: true, divergeCommitting: true });
    await settle(); input.write('\u001b'); await settle();
    assert.equal(cancellations, 2);
    assert.equal(interruptions, 1);
    assert.equal(bridge.getState().divergePending, true, 'committing must not display false cancellation');
    input.write('\u0003'); await settle();
    assert.equal(interruptions, 2, 'Ctrl+C reaches the main interrupt path during commit');
  } finally { view.unmount(); view.cleanup(); input.destroy(); output.destroy(); }
});
