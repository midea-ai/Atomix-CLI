import test from 'node:test';
import assert from 'node:assert/strict';
import { Bridge } from '../src/tui/bridge';
import { DraftStore } from '../src/tui/draftStore';
import type { AtomixCore } from 'atomix-core';
import type { AtomixSession } from '../src/sessionTypes';

function fixture() {
  const listeners = new Map<string, ((e: any) => void)[]>();
  const coreListeners = new Map<string, (e: any) => void>();
  let held = { generation: 1, segments: [] as any[] };
  const dispositions: string[] = [];
  const core = {
    on: (name: string, fn: (e: any) => void) => coreListeners.set(name, fn),
    requestDiverge: () => ({ accepted: true }),
    cancelDiverge: () => { coreListeners.get('diverge:status')!({ status: 'cancelled' }); return true; },
    interruptSession: () => {},
  } as unknown as AtomixCore;
  const bridge = new Bridge(core);
  const session = {
    on: (type: string, fn: (e: any) => void) => listeners.set(type, [...(listeners.get(type) ?? []), fn]),
    holdForDiverge: () => held.generation,
    releaseDivergeHold: async (_generation: number, disposition: string) => {
      dispositions.push(disposition);
      return structuredClone(held);
    },
    interrupt: () => ({ interrupted: false }),
  } as unknown as AtomixSession<AtomixCore>;
  bridge.attachSession(session);
  const emit = (type: string, e: any) => {
    if (type === 'modal_held') held = e;
    for (const listener of listeners.get(type) ?? []) listener({ type, ...e });
  };
  const finish = async (status: string) => {
    coreListeners.get('diverge:status')!({ status });
    await new Promise(resolve => setImmediate(resolve));
  };
  const segment = (seq: number, text: string, file = '/parent/raw.md') => ({ seq, text, file, label: 'voice', lines: [seq, seq] });
  return { bridge, emit, segment, finish, dispositions };
}

test('diverge hold rejection is visible and does not request or release a branch', () => {
  let requested = 0, released = 0;
  const notices: string[] = [];
  const bridge = new Bridge({ on() {}, requestDiverge() { requested++; } } as unknown as AtomixCore);
  bridge.attachSession({ on() {},
    holdForDiverge() { throw new Error('A session switch is already in progress'); },
    async releaseDivergeHold() { released++; return { generation: 1, segments: [] }; },
  } as unknown as AtomixSession<AtomixCore>);
  bridge.notice = text => { notices.push(text); };
  assert.doesNotThrow(() => bridge.requestDiverge());
  assert.equal(requested, 0);
  assert.equal(released, 0);
  assert.equal(bridge.getState().divergePending, false);
  assert.match(notices[0], /session switch is already in progress/);
});

test('held input becomes a draft once after a successful switch, preserving the existing main draft', async () => {
  const { bridge, emit, segment, finish, dispositions } = fixture();
  const draft = new DraftStore();
  draft.set({ value: 'existing draft', cursor: 14 });
  bridge.onRefill = (text, origin) => { draft.setDraft(text, 'append', origin!); };
  bridge.requestDiverge();
  const segments = [segment(1, 'first voice'), segment(2, 'second voice')];
  emit('modal_held', { generation: 1, segments });
  emit('modal_held', { generation: 1, segments });
  assert.equal(draft.get().value, 'existing draft', 'held input still belongs to the delivery buffer');
  await finish('completed');
  await finish('completed');
  assert.equal(draft.get().value, 'existing draft first voice\nsecond voice');
  assert.equal(draft.get().origin, 'diverge');
  assert.deepEqual(dispositions, ['draft']);
  assert.deepEqual(bridge.getState().items, []);
  assert.equal(bridge.getState().pendingSubmit, false);
});

test('successful held refill survives late input mounting and preserves cross-session source identity', async () => {
  const { bridge, emit, segment, finish } = fixture();
  bridge.requestDiverge();
  emit('modal_held', { generation: 1, segments: [segment(1, 'parent'), segment(1, 'child', '/child/raw.md')] });
  await finish('completed');
  const received: string[] = [];
  bridge.onRefill = text => { received.push(text); };
  assert.deepEqual(received, ['parent\nchild']);
});

test('cancel and failure restore delivery without duplicating held input into the editable draft', async () => {
  for (const status of ['cancelled', 'failed']) {
    const { bridge, emit, segment, finish, dispositions } = fixture();
    const received: string[] = [];
    bridge.onRefill = text => received.push(text);
    bridge.requestDiverge();
    emit('modal_held', { generation: 1, segments: [segment(1, 'restore')] });
    await finish(status);
    assert.deepEqual(dispositions, ['restore']);
    assert.deepEqual(received, []);
    assert.equal(bridge.getState().divergePending, false);
  }
});

test('interrupt during pending diverge retains held input as a draft instead of restarting the task', async () => {
  const { bridge, emit, segment, dispositions } = fixture();
  const received: string[] = [];
  bridge.onRefill = text => received.push(text);
  bridge.requestDiverge();
  emit('modal_held', { generation: 1, segments: [segment(1, 'keep')] });
  bridge.interrupt();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(dispositions, ['draft']);
  assert.deepEqual(received, ['keep']);
});

test('diverged lifecycle updates the TUI identity and inherited todos without submitting its draft', () => {
  const { bridge, emit } = fixture();
  bridge.setSessionId('parent');
  const todos = [{ content: 'continue work', status: 'in_progress', activeForm: 'continuing work' }];
  const usage = { useTokens: 42, maxTokens: 1000, promptTokens: 42 };
  emit('session_switched', {
    sessionId: 'child', previousSessionId: 'parent', reason: 'diverged', usage,
    branch: { requestId: 'request', checkpointId: 'child-point', metadata: { createdAt: 1234 }, todos },
  });
  const state = bridge.getState();
  assert.equal(state.sessionId, 'child');
  assert.equal(state.sessionCreatedAt, 1234);
  assert.deepEqual(state.todos, todos);
  assert.deepEqual(state.usage, usage);
  assert.equal(state.streamText, '');
  assert.equal(state.pendingSubmit, false);
  assert.ok(state.items.some(item => 'text' in item && item.text.includes('parent')));
  emit('session_switched', { sessionId: 'resumed', reason: 'resumed', usage });
  assert.equal(bridge.getState().sessionCreatedAt, null);
  assert.deepEqual(bridge.getState().todos, []);
});

test('branch request returns while pending and releases the held input only on a terminal status', async () => {
  const listeners = new Map<string, (event: any) => void>();
  const calls: string[] = [];
  const core = {
    on: (name: string, listener: (event: any) => void) => { listeners.set(name, listener); },
    requestDiverge: () => { calls.push('request'); listeners.get('diverge:status')!({ status: 'pending' }); return { accepted: true, requestId: 'id' }; },
    cancelDiverge: () => { calls.push('cancel'); listeners.get('diverge:status')!({ status: 'cancelled' }); return true; },
  } as unknown as AtomixCore;
  const bridge = new Bridge(core);
  bridge.attachSession({
    on: () => {},
    holdForDiverge: () => { calls.push('hold'); return 1; },
    releaseDivergeHold: async (generation: number) => { assert.equal(generation, 1); calls.push('release'); return { generation, segments: [] }; },
  } as unknown as AtomixSession<AtomixCore>);
  bridge.requestDiverge();
  assert.deepEqual(calls, ['hold', 'request']);
  assert.equal(bridge.getState().divergePending, true);
  bridge.requestDiverge();
  assert.deepEqual(calls, ['hold', 'request']);
  assert.equal(bridge.cancelDiverge(), true);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ['hold', 'request', 'cancel', 'release']);
  assert.equal(bridge.getState().divergePending, false);
});

test('committing branch stays gated and advertises that cancellation is no longer available', async () => {
  const listeners = new Map<string, (event: any) => void>();
  const core = {
    on: (name: string, fn: (event: any) => void) => listeners.set(name, fn),
    requestDiverge: () => ({ accepted: true }), cancelDiverge: () => false,
  } as unknown as AtomixCore;
  const bridge = new Bridge(core);
  bridge.attachSession({ on: () => {}, holdForDiverge: () => 1,
    releaseDivergeHold: async () => ({ generation: 1, segments: [] }),
  } as unknown as AtomixSession<AtomixCore>);
  bridge.requestDiverge();
  listeners.get('diverge:status')!({ status: 'committing' });
  assert.equal(bridge.getState().divergeCommitting, true);
  assert.equal(bridge.cancelDiverge(), false);
  assert.equal(bridge.getState().divergePending, true);
  listeners.get('diverge:status')!({ status: 'completed' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(bridge.getState().divergeCommitting, false);
  assert.equal(bridge.getState().divergePending, false);
});

test('successful degraded branch shows a warning about unavailable historical command logs', () => {
  const listeners = new Map<string, (event: any) => void>();
  const bridge = new Bridge({ on: (name: string, listener: (event: any) => void) => listeners.set(name, listener) } as unknown as AtomixCore);
  const notices: Array<{ text: string; tone?: string }> = [];
  bridge.notice = (text, tone) => { notices.push({ text, tone }); };
  listeners.get('diverge:status')!({ status: 'completed', missingCommandLogCount: 2 });
  assert.equal(notices.length, 1);
  assert.equal(notices[0].tone, 'warn');
  assert.ok(notices[0].text.includes('2'));
  listeners.get('diverge:status')!({ status: 'completed' });
  assert.equal(notices.length, 1, 'normal branches should not produce a missing-log warning');
});
