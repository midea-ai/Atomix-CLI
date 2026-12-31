/**
 * stream-json 事件映射测试（docs/session-api-v1.md §6）：core 事件 → 扁平记录，解除订阅后不再触发；
 * 以及 -p 的 json / stream-json result 记录形状（oneshot.buildResultRecord）。
 */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';

type Listener = (d: unknown) => void;
function makeEmitter() {
  const listeners = new Map<string, Set<Listener>>();
  return {
    on(ev: string, l: Listener) { (listeners.get(ev) ?? listeners.set(ev, new Set()).get(ev)!).add(l); return this; },
    off(ev: string, l: Listener) { listeners.get(ev)?.delete(l); return this; },
    emit(ev: string, d: unknown) { for (const l of [...(listeners.get(ev) ?? [])]) l(d); },
    count() { let n = 0; for (const s of listeners.values()) n += s.size; return n; },
  };
}

test('BTW stream events retain routing scope without main event names or raw tool payloads', async () => {
  const { attachStreamEvents } = await import('../src/streamEvents');
  const core = makeEmitter();
  const out: Array<Record<string, unknown>> = [];
  const detach = attachStreamEvents(core as never, event => out.push(event));
  const scope = { sessionId: 's', generation: 2, threadId: 'side', requestId: 'r' };
  const events = [
    { type: 'btw:chunk', chunk: { type: 'text', content: 'hi', delta: 'hi' } },
    { type: 'btw:chunk', chunk: { type: 'reset', attempt: 2 } },
    { type: 'btw:message', message: { type: 'assistant', message: { content: [{ type: 'text', text: 'answer' }, { type: 'thinking', thinking: 'private' }] } } },
    { type: 'btw:usage', usage: { input_tokens: 12 } },
    { type: 'btw:tool', name: 'Read', toolUseId: 't', readAt: 42, data: { large: 'raw tool data' } },
    { type: 'btw:ended', status: 'completed' },
  ];
  for (const event of events) core.emit(event.type, { ...scope, ...event });
  assert.deepEqual(out.map(event => event.type), ['btw_chunk', 'btw_chunk', 'btw_message', 'btw_usage', 'btw_tool', 'btw_ended']);
  for (const event of out) for (const [key, value] of Object.entries(scope)) assert.equal(event[key], value);
  assert.deepEqual(out[2], { ...scope, type: 'btw_message', role: 'assistant', content: 'answer' });
  assert.deepEqual(out[4], { ...scope, type: 'btw_tool', name: 'Read', toolUseId: 't', readAt: 42 });
  detach();
  assert.equal(core.count(), 0);
  core.emit('btw:ended', { ...scope, type: 'btw:ended', status: 'cancelled' });
  assert.equal(out.length, 6);
});

test('attachStreamEvents:逐类映射、字段固定、detach 后不再触发', async () => {
  const { attachStreamEvents } = await import('../src/streamEvents');
  const core = makeEmitter();
  const out: unknown[] = [];
  const detach = attachStreamEvents(core as never, (e) => out.push(e));
  assert.ok(core.count() > 0);

  core.emit('state:update', { state: 'processing' });
  core.emit('message:text:chunk', { content: 'he', delta: 'he' });
  core.emit('message:text:chunk', { content: 'he', delta: '' }); // 空 delta 不发
  core.emit('message:thinking:chunk', { content: 't', delta: 't' });
  core.emit('tool:execution:complete', { agentId: 'main', toolName: 'Read', title: 'Read a.ts', summary: '12 lines', content: { big: 'x'.repeat(1000) } });
  core.emit('tool:execution:error', { agentId: 'main', toolName: 'Bash', title: 'ls', content: 'boom' });
  core.emit('tool:permission:request', { agentId: 'main', toolName: 'Edit', title: 'a.ts', content: 'diff', options: [] });
  core.emit('ask:question:request', { agentId: 'main', questions: [{ question: 'q?', header: 'h', options: [{ label: 'A', description: 'a' }], multiSelect: false }] });
  core.emit('form:request', { agentId: 'main', title: 'f', surface: 'inline', submitLabel: 'ok', fields: [{ type: 'text', key: 'k', label: 'K' }] });
  core.emit('task:agent:start', { taskId: 't1', subagent_type: 'Explore', description: 'find', prompt: 'p' });
  core.emit('task:agent:end', { taskId: 't1', status: 'completed', content: 'Done' });
  core.emit('conversation:usage', { usage: { useTokens: 1, maxTokens: 2, promptTokens: 1 } });
  core.emit('compact:start', { messageCount: 40 });
  core.emit('compact:exec', { tokenBefore: 100, tokenCompact: 20, compactRate: 0.2, errMsg: 'x' });
  core.emit('session:interrupted', { agentId: 'main', content: 'cancelled' });
  core.emit('session:error', { type: 'api_error', error: { code: '500', message: 'bad' } });
  core.emit('message:complete', { agentId: 'main', reasoning: '', content: 'hi', hasToolCalls: false });

  const types = (out as Array<{ type: string }>).map((e) => e.type);
  assert.deepEqual(types, [
    'state', 'text', 'thinking', 'tool_complete', 'tool_error', 'permission_request', 'question_request', 'form_request',
    'agent_start', 'agent_end', 'usage', 'compact', 'compact', 'interrupted', 'error', 'message',
  ]);
  assert.deepEqual(out[6], { type: 'question_request', agentId: 'main', questions: [{ question: 'q?', header: 'h', options: [{ label: 'A', description: 'a' }], multiSelect: false }] });
  assert.deepEqual(out[7], { type: 'form_request', agentId: 'main', title: 'f', surface: 'inline', submitLabel: 'ok', fields: [{ type: 'text', key: 'k', label: 'K' }] });
  // 不透传 core 大字段(content 对象 / prompt / options)
  assert.deepEqual(out[3], { type: 'tool_complete', agentId: 'main', toolName: 'Read', title: 'Read a.ts', summary: '12 lines' });
  assert.deepEqual(out[8], { type: 'agent_start', taskId: 't1', subagentType: 'Explore', description: 'find' });
  assert.deepEqual(out[10], { type: 'usage', agentId: 'main', usage: { useTokens: 1, maxTokens: 2, promptTokens: 1 } });
  assert.deepEqual(out[12], { type: 'compact', phase: 'done', agentId: 'main', tokenBefore: 100, tokenCompact: 20, error: 'x' });
  assert.deepEqual(out[14], { type: 'error', errorType: 'api_error', message: 'bad' });

  detach();
  assert.equal(core.count(), 0);
  core.emit('message:complete', { agentId: 'main', reasoning: '', content: 'again', hasToolCalls: false });
  assert.equal(out.length, 16);
});

test('result 协议:成功 / 失败两种形状字段集合一致,参数 / 初始化失败同形', async () => {
  const { buildResultRecord, buildFailureRecord, parseOutputFormat, OUTPUT_FORMATS } = await import('../src/oneshot');
  assert.deepEqual(OUTPUT_FORMATS, ['text', 'json', 'stream-json']);
  assert.equal(parseOutputFormat(undefined), 'text');
  assert.equal(parseOutputFormat('stream-json'), 'stream-json');
  assert.equal(parseOutputFormat('xml'), null);

  const session = { sessionId: 's1', harness: 'persona-a', permissionMode: 'action-check', cwd: '/p', notes: ['n'], model: { main: 'a[p]', quick: 'b[p]' } };
  const ok = buildResultRecord(session as never, { text: 'hi', texts: ['hi'], blocked: [], usage: { useTokens: 1, maxTokens: 2, promptTokens: 1 } });
  assert.deepEqual(ok, {
    type: 'result', ok: true, cwd: '/p', sessionId: 's1', harness: 'persona-a', permissionMode: 'action-check', model: { main: 'a[p]', quick: 'b[p]' }, notes: ['n'],
    text: 'hi', texts: ['hi'], blocked: [], usage: { useTokens: 1, maxTokens: 2, promptTokens: 1 },
  });
  const bad = buildResultRecord(session as never, { text: '', texts: [], blocked: [{ kind: 'permission', name: 'Bash' }], error: { type: 'timeout', message: 't' } });
  assert.equal(bad.ok, false);
  if (bad.ok) throw new Error('unreachable');
  assert.equal(bad.error.type, 'timeout');
  assert.equal(bad.blocked[0].name, 'Bash');

  // 参数 / 初始化失败:同一套字段(text/texts/blocked/notes 取空),元数据能给多少给多少
  const argsFail = buildFailureRecord('/p', { type: 'args', message: 'bad' });
  assert.deepEqual(argsFail, { type: 'result', ok: false, cwd: '/p', notes: [], text: '', texts: [], blocked: [], error: { type: 'args', message: 'bad' } });
  const initFail = buildFailureRecord('/p', { type: 'init', message: 'no model' }, { sessionId: 'x', harness: 'h', permissionMode: 'free-style' });
  assert.equal(initFail.sessionId, 'x');
  assert.equal(initFail.harness, 'h');
  assert.equal(initFail.permissionMode, 'free-style');
  // 三种失败与成功的键集合只差 error / usage(可选)
  const keys = (o: object) => Object.keys(o).filter((k) => k !== 'error' && k !== 'usage' && k !== 'sessionId' && k !== 'harness' && k !== 'permissionMode' && k !== 'model').sort();
  assert.deepEqual(keys(ok), keys(argsFail));
  assert.deepEqual(keys(bad), keys(initFail));
});
