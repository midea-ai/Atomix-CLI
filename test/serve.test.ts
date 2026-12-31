/**
 * `atomix serve` 协议测试(docs/session-api-v1.md §6,S3)。
 * 假 opener 返回模拟 AtomixSession(事件经 core.on 发出;send 等 idle;dispose 让进行中的 send 以 disposed 结算),
 * 覆盖:ready 记录、open/send/事件流/list/interrupt/close/history/harness/ping/shutdown、
 * protocol / args / not_found / conflict / limit / init 错误、stdin 结束即关闭、进行中 close 不挂、
 * 严格参数校验、背压下不丢记录、写端失败即关闭。
 */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as path from 'path';
import { PassThrough, Writable } from 'stream';
import type { AtomixSession } from '../src/session';
import type { ServeRecord, ServeResponse, ServeEventRecord, OpenSessionOptions } from '../src/sessionTypes';
import type { ServeLimits } from '../src/serve';

type Listener = (d: unknown) => void;

test('serve rejects interactive branch/BTW commands before send or injection', async () => {
  const h = await startHarness();
  h.send({ id: 'open', op: 'session.open', params: { sessionId: 'commands' } });
  ok(await h.waitResponse('open'));
  let calls = 0;
  h.sessions[0].send = async () => { calls++; throw new Error('must not send'); };
  h.sessions[0].inject = () => { calls++; return true; };
  for (const op of ['session.send', 'session.inject']) {
    for (const input of ['/btw question', '/diverge', '  /btw\n--list', '/diverge --cancel']) {
      const id = `${op}:${input}`;
      h.send({ id, op, params: { session: 'commands', input } });
      assert.equal(err(await h.waitResponse(id)).type, 'unsupported_command');
    }
  }
  assert.equal(calls, 0);
  h.end();
  assert.equal(await h.done, 0);
});

/** 模拟会话:send 发 processing → message → idle;neverIdle 时挂住直到 abort / dispose */
type FakeSession = AtomixSession & { hooks?: boolean; /** 模拟宿主 /resume:换 id 并发会话层的 session_switched */ _switch: (id: string, reason?: 'resumed' | 'diverged') => void };

test('serve: diverge removes the parent key and all prior aliases without changing resume alias behavior', async () => {
  const h = await startHarness();
  h.send({ id: 1, op: 'session.open', params: { sessionId: 'ancestor' } });
  ok(await h.waitResponse(1));
  h.sessions[0]._switch('parent');
  h.sessions[0]._switch('child', 'diverged');
  for (const [index, id] of ['ancestor', 'parent'].entries()) {
    h.send({ id: 2 + index, op: 'session.send', params: { session: id, input: 'must not reach child' } });
    assert.equal(err(await h.waitResponse(2 + index)).type, 'not_found');
  }
  h.send({ id: 4, op: 'session.send', params: { session: 'child', input: 'child input' } });
  assert.equal(ok<{ sessionId: string }>(await h.waitResponse(4)).sessionId, 'child');
  // The parent ID can now be registered independently, never as a route to the child.
  h.send({ id: 5, op: 'session.open', params: { sessionId: 'parent' } });
  ok(await h.waitResponse(5));
  h.send({ id: 6, op: 'session.list', params: {} });
  assert.deepEqual(ok<{ sessions: Array<{ sessionId: string }> }>(await h.waitResponse(6)).sessions.map(x => x.sessionId).sort(), ['child', 'parent']);
  h.end();
  assert.equal(await h.done, 0);
});

test('serve: sends accepted by the parent cannot execute in or be attributed to a diverged child', async () => {
  const h = await startHarness();
  h.send({ id: 'open', op: 'session.open', params: { sessionId: 'parent' } });
  ok(await h.waitResponse('open'));
  const session = h.sessions[0];
  let release!: () => void, entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  const calls: string[] = [];
  session.send = async input => {
    calls.push(`${session.sessionId}:${input}`);
    entered();
    await gate;
    return { text: 'parent result', texts: ['parent result'], blocked: [] };
  };
  try {
    h.send({ id: 'first', op: 'session.send', params: { session: 'parent', input: 'running' } });
    await started;
    h.send({ id: 'queued', op: 'session.send', params: { session: 'parent', input: 'queued before branch' } });
    h.send({ id: 'close-parent', op: 'session.close', params: { session: 'parent' } });
    await new Promise(resolve => setImmediate(resolve));
    session._switch('child', 'diverged');
    release();
    const first = ok<any>(await h.waitResponse('first'));
    const queued = ok<any>(await h.waitResponse('queued'));
    assert.equal(first.sessionId, 'parent');
    assert.equal(queued.sessionId, 'parent');
    assert.equal(queued.error?.type, 'aborted');
    assert.equal(err(await h.waitResponse('close-parent')).type, 'not_found');
    assert.deepEqual(calls, ['parent:running']);
    h.send({ id: 'child', op: 'session.send', params: { session: 'child', input: 'new child request' } });
    assert.equal(ok<any>(await h.waitResponse('child')).sessionId, 'child');
    assert.deepEqual(calls, ['parent:running', 'child:new child request']);
  } finally { release(); h.end(); await h.done; }
});

test('serve: rekey during asynchronous lookup rejects parent control requests', async () => {
  const h = await startHarness();
  h.send({ id: 'open', op: 'session.open', params: { sessionId: 'parent' } });
  ok(await h.waitResponse('open'));
  const session = h.sessions[0];
  let calls = 0;
  session.inject = () => { calls++; return true; };
  session.interrupt = () => { calls++; return { interrupted: false, turn: 0, reason: 'idle' }; };
  try {
    for (const op of ['session.inject', 'session.interrupt']) {
      h.send({ id: op, op, params: { session: 'parent', ...(op === 'session.inject' ? { input: 'late' } : {}) } });
      session._switch('child', 'diverged');
      assert.equal(err(await h.waitResponse(op)).type, 'not_found');
      session._switch('parent');
    }
    assert.equal(calls, 0);
  } finally { h.end(); await h.done; }
});

function makeFakeSession(opts: OpenSessionOptions, behavior: { neverIdle?: boolean; permission?: boolean; question?: boolean; form?: boolean; delayMs?: number } = {}): FakeSession {
  const listeners = new Map<string, Set<Listener>>();
  const emit = (ev: string, d: unknown) => { for (const l of [...(listeners.get(ev) ?? [])]) l(d); };
  let disposed = false;
  let abortCurrent: ((err: { type: string; message: string }) => void) | null = null;
  let injectInFlight: ((text: string) => void) | null = null; // 进行中的 send 登记;没有 = 空闲(inject 返回 false)
  let modalSeq = 0;
  let turnNo = 0;
  let currentId = opts.sessionId ?? 'gen'; // /clear 换 id(模拟 core:发 session:cleared 后实时 id 变化)
  let clearSeq = 0;
  const core = {
    on(ev: string, l: Listener) { (listeners.get(ev) ?? listeners.set(ev, new Set()).get(ev)!).add(l); return core; },
    once(ev: string, l: Listener) { const w: Listener = (d) => { core.off(ev, w); l(d); }; return core.on(ev, w); },
    off(ev: string, l: Listener) { listeners.get(ev)?.delete(l); return core; },
    updatePermissionMode() {}, getPermissionMode: () => opts.permissionMode ?? 'free-style',
    interruptSession() {}, getCurrentSessionId: () => currentId,
    respondToToolPermission() {}, respondToAskQuestion() {}, respondToForm() {},
    async dispose() { disposed = true; },
  };
  const session: FakeSession = {
    _switch(id, reason = 'resumed') {
      const previousSessionId = currentId;
      currentId = id;
      emit('session_switched', { type: 'session_switched', sessionId: id, previousSessionId, reason, usage: { useTokens: 0, maxTokens: 10, promptTokens: 0 } });
    },
    core: core as never,
    cwd: opts.cwd,
    harness: opts.harness ?? 'base',
    permissionMode: opts.permissionMode ?? 'free-style',
    model: { main: 'alpha[p1]', quick: 'alpha[p1]' },
    hooks: opts.hooks,
    ready: { workingDir: opts.cwd, sessionId: opts.sessionId ?? 'gen', historyLoaded: false, usage: { useTokens: 0, maxTokens: 10, promptTokens: 0 }, projectInputHistory: [] },
    notes: ['note-1'],
    noteItems: [{ code: 'cli.note.mcpOverride', params: { note: 'note-1' }, message: 'note-1', tone: 'info' as const }],
    listBackgroundTasks() { return []; },
    async killBackgroundTask() { return undefined; },
    detachBackgroundTask() { return undefined; },
    backgroundCurrentCommand() { return false; },
    get sessionId() { return currentId; },
    // 同 core.injectUserInput:processing 时入队(发 input:queued)返回 true,空闲 false
    inject(text) {
      if (disposed || !injectInFlight) return false;
      injectInFlight(text);
      emit('input:queued', { agentId: 'main', text, pending: 1 });
      return true;
    },
    // 模态 / 轮次的最小模拟(协议层测试用):modal 立即回执并按 inject / send 交付;turns 从 processing 状态推;quick 回显
    modal(label, text) {
      if (!/^[a-z][a-z0-9-]{0,15}$/.test(label)) throw new Error(`invalid modal label: ${label}`);
      const seq = ++modalSeq;
      const line = `[${label}] ${text}`;
      const mode = injectInFlight ? 'inject' : 'send';
      if (mode === 'inject') this.inject(line); else void this.send(line).catch(() => undefined);
      emit('modal_delivered', { type: 'modal_delivered', mode, seqs: [seq], labels: [label], chars: text.length });
      return { seq, file: '/tmp/modal.md', lines: [1, 1], queued: true, flushAt: Date.now() };
    },
    beginSwitch() { return () => undefined; },
    holdForDiverge() { return 1; },
    async releaseDivergeHold(generation: number) { return { generation, segments: [] }; },
    interrupt(expectedTurn) {
      const turn = turnNo;
      if (expectedTurn !== undefined && expectedTurn !== turn) return { interrupted: false, turn, reason: 'stale' };
      if (!injectInFlight) return { interrupted: false, turn, reason: 'idle' };
      abortCurrent?.({ type: 'aborted', message: 'interrupted' });
      return { interrupted: true, turn };
    },
    get turns() { return { turn: turnNo, processing: !!injectInFlight, lastOutcome: null }; },
    quick: async (o) => `quick:${o.prompt}`,
    submitInteractive: async () => ({ mode: 'send' as const }),
    send(input, sendOpts = {}) {
      if (disposed) return Promise.reject(new Error('session 已释放'));
      return new Promise((resolve) => {
        let done = false;
        let last = `echo:${input}`;
        const injected: string[] = [];
        injectInFlight = (t) => injected.push(t);
        const finish = (error?: { type: string; message: string }) => {
          if (done) return;
          done = true;
          abortCurrent = null;
          injectInFlight = null;
          resolve({ text: error ? '' : last, texts: error ? [] : [last], blocked: [], ...(error ? { error } : {}) });
        };
        abortCurrent = finish;
        sendOpts.signal?.addEventListener('abort', () => finish({ type: 'aborted', message: '调用方中止' }), { once: true });
        turnNo += 1;
        emit('state:update', { state: 'processing' });
        if (input === '/clear') {
          // 与 core / 会话层同序:重置完成 → 会话层 session_switched(带新 id)→ core session:cleared → idle
          const previousSessionId = currentId;
          currentId = `${opts.sessionId ?? 'gen'}-c${++clearSeq}`;
          const usage = { useTokens: 0, maxTokens: 10, promptTokens: 0 };
          emit('session_switched', { type: 'session_switched', sessionId: currentId, previousSessionId, reason: 'cleared', usage });
          emit('session:cleared', { sessionId: currentId, previousSessionId, usage });
          emit('state:update', { state: 'idle' });
          last = '';
          finish();
          return;
        }
        const body = (suffix = ''): void => {
          if (done) return;
          // 模拟 Conversation 排空点:排队消息拼进对话后发 input:injected,回复里带上注入内容
          for (const t of injected.splice(0)) { emit('input:injected', { agentId: 'main', text: t, mode: 'tool_result' }); suffix += `+inj:${t}`; }
          last = `echo:${input}${suffix}`;
          emit('message:text:chunk', { content: 'e', delta: 'e' });
          emit('message:complete', { agentId: 'main', content: last, hasToolCalls: false });
          if (!behavior.neverIdle) { emit('state:update', { state: 'idle' }); finish(); }
        };
        if (behavior.permission) {
          // 模拟 core 发权限请求 + 库层自动应答器问策略:决定后把结果写进回复
          const req = { agentId: 'main', toolName: 'Bash', title: 'rm -rf /', content: 'danger', options: { agree: '同意', refuse: '拒绝' } };
          emit('tool:permission:request', req);
          const policy = opts.permissionPolicy;
          void Promise.resolve(policy ? policy(req) : 'deny').then((d) => body(`:${d}`), () => body(':deny'));
        } else if (behavior.question) {
          const req = { agentId: 'main', questions: [{ question: '选哪个?', header: '方案', options: [{ label: 'A', description: 'a' }, { label: 'B', description: 'b' }], multiSelect: false }] };
          emit('ask:question:request', req);
          const policy = opts.questionPolicy;
          void Promise.resolve(policy ? policy(req) : {}).then((a) => body(`:${a['选哪个?'] ?? 'skipped'}`), () => body(':skipped'));
        } else if (behavior.form) {
          const req = { agentId: 'main', title: '配置', surface: 'inline' as const, submitLabel: '提交', fields: [{ type: 'text', key: 'name', label: '名字' }] };
          emit('form:request', req);
          const policy = opts.formPolicy;
          void Promise.resolve(policy ? policy(req) : { values: {}, submitted: false }).then((a) => body(`:${a.submitted ? `submitted:${String(a.values.name)}` : 'skipped'}`), () => body(':skipped'));
        } else if (behavior.delayMs) {
          setTimeout(() => body(), behavior.delayMs);
        } else {
          setImmediate(() => body());
        }
      });
    },
    on(ev, l) { core.on(ev, l as Listener); },
    off(ev, l) { core.off(ev, l as Listener); },
    async dispose() {
      disposed = true;
      abortCurrent?.({ type: 'disposed', message: 'session 已释放' });
    },
  };
  return session;
}

interface Harness {
  send(req: unknown): void;
  raw(line: string): void;
  end(): void;
  records: ServeRecord[];
  opened: Array<OpenSessionOptions>;
  sessions: FakeSession[];
  waitResponse(id: string | number): Promise<ServeResponse>;
  done: Promise<number>;
}

interface HarnessOptions {
  behavior?: { neverIdle?: boolean; openError?: string; permission?: boolean; question?: boolean; form?: boolean; delayMs?: number };
  limits?: Partial<ServeLimits>;
  output?: NodeJS.WritableStream & { records?: ServeRecord[] };
  isDirectory?: (p: string) => boolean;
}

/** 把任意输出流按行解析进 records(PassThrough 直接读;自定义 Writable 由调用方喂 push) */
function lineCollector(records: ServeRecord[], onRecord: () => void) {
  let buf = '';
  return (chunk: Buffer | string) => {
    buf += chunk.toString();
    let nl: number;
    while ((nl = buf.indexOf('\n')) >= 0) {
      records.push(JSON.parse(buf.slice(0, nl)) as ServeRecord);
      buf = buf.slice(nl + 1);
    }
    onRecord();
  };
}

async function startHarness(o: HarnessOptions = {}): Promise<Harness> {
  const { runServe } = await import('../src/serve');
  const input = new PassThrough();
  const records: ServeRecord[] = [];
  const waiters: Array<() => void> = [];
  const push = lineCollector(records, () => { for (const w of waiters.splice(0)) w(); });
  let output: NodeJS.WritableStream;
  if (o.output) {
    output = o.output;
    o.output.records = records;
    (o.output as unknown as { push: (c: Buffer) => void }).push = push;
  } else {
    const pt = new PassThrough();
    pt.on('data', push);
    output = pt;
  }
  const opened: OpenSessionOptions[] = [];
  const sessions: FakeSession[] = [];
  const done = runServe({
    cwd: '/default',
    version: '9.9.9',
    input,
    output,
    limits: o.limits,
    deps: {
      open: async (opts) => {
        if (o.behavior?.openError) throw new Error(o.behavior.openError);
        opened.push(opts);
        const fake = makeFakeSession(opts, o.behavior);
        sessions.push(fake);
        return fake;
      },
      listHistory: (cwd) => [{ sessionId: 'h1', file: `${cwd}/f.json`, date: '2026-09-03', mtime: new Date(0), preview: 'p' }],
      listHarnesses: () => ['base', 'persona-a'],
      isDirectory: o.isDirectory ?? (() => true),
    },
  });
  const waitResponse = (id: string | number): Promise<ServeResponse> => new Promise((resolve) => {
    const check = (): boolean => {
      const r = records.find((x) => x.type === 'response' && x.id === id) as ServeResponse | undefined;
      if (r) { resolve(r); return true; }
      return false;
    };
    if (!check()) waiters.push(function again() { if (!check()) waiters.push(again); });
  });
  // 等 ready 记录(自定义输出流的用例自己收 chunk,不经 records,不等)
  if (!o.output) await new Promise<void>((resolve) => { const t = setInterval(() => { if (records.length) { clearInterval(t); resolve(); } }, 1); });
  return {
    send: (req) => { input.write(JSON.stringify(req) + '\n'); },
    raw: (line) => { input.write(line + '\n'); },
    end: () => input.end(),
    records,
    opened,
    sessions,
    waitResponse,
    done,
  };
}

function ok<T>(r: ServeResponse): T {
  assert.equal(r.ok, true, JSON.stringify(r));
  return (r as unknown as { result: T }).result;
}
function err(r: ServeResponse): { type: string; message: string } {
  assert.equal(r.ok, false, JSON.stringify(r));
  return (r as { error: { type: string; message: string } }).error;
}

test('serve:ready → open → send(事件流 + 响应)→ list → close → stdin 结束即 shutdown', async () => {
  const h = await startHarness();
  assert.deepEqual(h.records[0], { type: 'server', status: 'ready', version: '9.9.9', pid: process.pid, cwd: '/default', limits: { maxRequestBytes: 1024 * 1024 } });

  h.send({ id: 1, op: 'session.open', params: { sessionId: 'debate-a', harness: 'persona-a', permissionMode: 'ac' } });
  const open = ok<{ sessionId: string; harness: string; permissionMode: string; cwd: string; notes: string[]; pending: number }>(await h.waitResponse(1));
  assert.equal(open.sessionId, 'debate-a');
  assert.equal(open.harness, 'persona-a');
  assert.equal(open.permissionMode, 'action-check'); // 缩写被解析
  assert.equal(open.cwd, '/default');
  assert.deepEqual(open.notes, ['note-1']);
  assert.deepEqual((open as { noteItems?: unknown }).noteItems, [{ code: 'cli.note.mcpOverride', params: { note: 'note-1' }, message: 'note-1', tone: 'info' }]);
  assert.equal(open.pending, 0);

  h.send({ id: 'send-1', op: 'session.send', params: { session: 'debate-a', input: 'hi' } });
  const sent = ok<{ sessionId: string; text: string; blocked: unknown[] }>(await h.waitResponse('send-1'));
  assert.equal(sent.sessionId, 'debate-a');
  assert.equal(sent.text, 'echo:hi');
  const events = h.records.filter((r): r is ServeEventRecord => r.type === 'event');
  assert.deepEqual(events.map((e) => [e.session, e.event.type]), [
    ['debate-a', 'state'], ['debate-a', 'text'], ['debate-a', 'message'], ['debate-a', 'state'],
  ]);
  assert.ok(h.records.findIndex((r) => r.type === 'event') < h.records.findIndex((r) => r.type === 'response' && r.id === 'send-1'));

  h.send({ id: 2, op: 'session.list' });
  const list = ok<{ sessions: Array<{ sessionId: string; pending: number }> }>(await h.waitResponse(2));
  assert.deepEqual(list.sessions.map((s) => s.sessionId), ['debate-a']);

  h.send({ id: 3, op: 'session.close', params: { session: 'debate-a' } });
  assert.deepEqual(ok(await h.waitResponse(3)), { sessionId: 'debate-a', closed: true });
  h.send({ id: 4, op: 'session.send', params: { session: 'debate-a', input: 'x' } });
  assert.equal(err(await h.waitResponse(4)).type, 'not_found');

  h.end();
  assert.equal(await h.done, 0);
  const last = h.records[h.records.length - 1];
  assert.equal(last.type, 'server');
  assert.equal((last as { status: string }).status, 'shutdown');
});

test('serve:多会话并行、同 id conflict、interrupt 中止进行中的 send、force close 立即返回', async () => {
  const h = await startHarness({ behavior: { neverIdle: true } });
  h.send({ id: 1, op: 'session.open', params: { sessionId: 'a' } });
  h.send({ id: 2, op: 'session.open', params: { sessionId: 'b' } });
  await h.waitResponse(1);
  await h.waitResponse(2);
  h.send({ id: 3, op: 'session.open', params: { sessionId: 'a' } });
  assert.equal(err(await h.waitResponse(3)).type, 'conflict');

  h.send({ id: 'sa', op: 'session.send', params: { session: 'a', input: 'slow-a' } });
  h.send({ id: 'sb', op: 'session.send', params: { session: 'b', input: 'slow-b' } });
  await new Promise((r) => setTimeout(r, 20));
  h.send({ id: 4, op: 'session.list' });
  const list = ok<{ sessions: Array<{ sessionId: string; pending: number }> }>(await h.waitResponse(4));
  assert.deepEqual(list.sessions.map((s) => [s.sessionId, s.pending]), [['a', 1], ['b', 1]]);

  h.send({ id: 5, op: 'session.interrupt', params: { session: 'a' } });
  assert.deepEqual(ok(await h.waitResponse(5)), { sessionId: 'a', interrupted: 1, turn: 1 });
  assert.equal(ok<{ error?: { type: string } }>(await h.waitResponse('sa')).error?.type, 'aborted');

  // 缺省 close 排在进行中的 send 之后(会等);force 先中止再关,立即返回
  const t0 = Date.now();
  h.send({ id: 6, op: 'session.close', params: { session: 'b', force: true } });
  assert.deepEqual(ok(await h.waitResponse(6)), { sessionId: 'b', closed: true });
  assert.equal(ok<{ error?: { type: string } }>(await h.waitResponse('sb')).error?.type, 'aborted');
  assert.ok(Date.now() - t0 < 1000);
  h.send({ id: 'sb2', op: 'session.send', params: { session: 'b', input: 'after-close' } });
  assert.equal(err(await h.waitResponse('sb2')).type, 'not_found');

  h.send({ id: 7, op: 'server.shutdown' });
  assert.deepEqual(ok(await h.waitResponse(7)), { shutdown: true });
  assert.equal(await h.done, 0);
});

test('serve:session.inject —— 进行中的 send 排队注入(事件 + 回复带注入内容),空闲 queued:false,不受在途上限限流', async () => {
  const h = await startHarness({ behavior: { delayMs: 40 }, limits: { maxPending: 2 } });
  h.send({ id: 1, op: 'session.open', params: { sessionId: 'a' } });
  ok(await h.waitResponse(1));
  // 空闲:什么都不发生
  h.send({ id: 2, op: 'session.inject', params: { session: 'a', input: 'early' } });
  assert.deepEqual(ok(await h.waitResponse(2)), { sessionId: 'a', queued: false });
  // 进行中(send 占一个在途名额,再占一个把额度用满):inject 是控制面,照样进
  h.send({ id: 3, op: 'session.send', params: { session: 'a', input: 'work' } });
  h.send({ id: 4, op: 'session.send', params: { session: 'a', input: 'next' } });
  await new Promise((r) => setTimeout(r, 10));
  h.send({ id: 5, op: 'session.inject', params: { session: 'a', input: 'also check tests' } });
  assert.deepEqual(ok(await h.waitResponse(5)), { sessionId: 'a', queued: true });
  const r3 = ok<{ text: string }>(await h.waitResponse(3));
  assert.equal(r3.text, 'echo:work+inj:also check tests');
  ok(await h.waitResponse(4));
  const evs = h.records.filter((x): x is ServeEventRecord => x.type === 'event').map((x) => x.event);
  assert.ok(evs.some((e) => e.type === 'input_queued' && e.text === 'also check tests' && e.pending === 1));
  assert.ok(evs.some((e) => e.type === 'input_injected' && e.text === 'also check tests' && e.mode === 'tool_result'));
  // 参数 / 未知会话
  h.send({ id: 6, op: 'session.inject', params: { session: 'a' } });
  assert.equal(err(await h.waitResponse(6)).type, 'args');
  h.send({ id: 7, op: 'session.inject', params: { session: 'nope', input: 'x' } });
  assert.equal(err(await h.waitResponse(7)).type, 'not_found');
  h.send({ id: 8, op: 'server.shutdown' });
  ok(await h.waitResponse(8));
  assert.equal(await h.done, 0);
});

test('serve:协议 / 参数错误与查询类 op', async () => {
  const h = await startHarness();
  h.raw('not json at all');
  h.raw('"a string"');
  h.raw('[1,2]');
  h.send({ op: 'session.list' }); // 缺 id
  h.send({ id: '', op: 'session.list' }); // 空串 id 视同缺
  await new Promise((r) => setTimeout(r, 10));
  const nullId = h.records.filter((r) => r.type === 'response' && r.id === null) as ServeResponse[];
  assert.equal(nullId.length, 5);
  assert.ok(nullId.every((r) => err(r).type === 'protocol'));

  h.send({ id: 1, op: 'nope' });
  assert.equal(err(await h.waitResponse(1)).type, 'protocol');
  h.send({ id: 2, op: 'session.send', params: { session: 'x', input: 'hi' } });
  assert.equal(err(await h.waitResponse(2)).type, 'not_found');
  h.send({ id: 22, op: 'session.send', params: { session: 'x' } }); // 参数校验先于会话查找
  assert.equal(err(await h.waitResponse(22)).type, 'args');
  h.send({ id: 3, op: 'session.open', params: { sessionId: 'a/b' } });
  assert.equal(err(await h.waitResponse(3)).type, 'args');
  h.send({ id: 4, op: 'session.open', params: { permissionMode: 'weird' } });
  assert.equal(err(await h.waitResponse(4)).type, 'args');
  h.send({ id: 5, op: 'session.open', params: { sessionId: 'ok' } });
  ok(await h.waitResponse(5));
  h.send({ id: 6, op: 'session.send', params: { session: 'ok', input: '' } });
  assert.equal(err(await h.waitResponse(6)).type, 'args');
  h.send({ id: 7, op: 'session.send', params: { session: 'ok', input: 'x', timeoutMs: -1 } });
  assert.equal(err(await h.waitResponse(7)).type, 'args');

  h.send({ id: 8, op: 'history.list', params: { cwd: '/some' } });
  const hist = ok<{ cwd: string; sessions: Array<{ sessionId: string; mtime: string }> }>(await h.waitResponse(8));
  assert.equal(hist.cwd, '/some');
  assert.equal(hist.sessions[0].sessionId, 'h1');
  assert.equal(typeof hist.sessions[0].mtime, 'string');
  h.send({ id: 9, op: 'harness.list' });
  assert.deepEqual(ok(await h.waitResponse(9)), { harnesses: ['base', 'persona-a'] });
  h.send({ id: 10, op: 'server.ping' });
  assert.deepEqual(ok(await h.waitResponse(10)), { pong: true, version: '9.9.9', sessions: 1 });
  h.end();
  assert.equal(await h.done, 0);
});

test('serve:运行时严格校验 —— 布尔 / 数字按类型,params 必须是对象,cwd 规范化且须为目录,id 在途去重', async () => {
  const h = await startHarness({ behavior: { neverIdle: true }, isDirectory: (p) => p !== '/nodir' });
  h.send({ id: 1, op: 'session.open', params: { sessionId: 's', hooks: 'false' } });
  assert.equal(err(await h.waitResponse(1)).type, 'args'); // "false" 不是 boolean,不能被当 true
  h.send({ id: 2, op: 'session.open', params: { sessionId: 's', hooks: 1 } });
  assert.equal(err(await h.waitResponse(2)).type, 'args');
  h.send({ id: 3, op: 'session.open', params: { sessionId: 's', hooks: false, cwd: 'rel/dir' } });
  const open = ok<{ cwd: string }>(await h.waitResponse(3));
  assert.ok(path.isAbsolute(open.cwd) && open.cwd.endsWith(path.join('rel', 'dir'))); // 相对 cwd 已 resolve
  assert.equal(h.opened[0].hooks, false);
  h.send({ id: 4, op: 'session.open', params: { sessionId: 't', cwd: '/nodir' } });
  assert.equal(err(await h.waitResponse(4)).type, 'args');
  h.send({ id: 5, op: 'history.list', params: { cwd: '/nodir' } });
  assert.equal(err(await h.waitResponse(5)).type, 'args');

  h.send({ id: 6, op: 'session.send', params: { session: 's', input: 'x', timeoutMs: '5' } });
  assert.equal(err(await h.waitResponse(6)).type, 'args');
  h.send({ id: 7, op: 'session.send', params: { session: 's', input: 'x', timeoutMs: Infinity } });
  assert.equal(err(await h.waitResponse(7)).type, 'args');
  h.send({ id: 8, op: 'session.list', params: [] });
  assert.equal(err(await h.waitResponse(8)).type, 'args');
  h.send({ id: 9, op: 'session.list', params: 'x' });
  assert.equal(err(await h.waitResponse(9)).type, 'args');
  h.send({ id: 10, op: 'session.list', params: null });
  assert.equal(err(await h.waitResponse(10)).type, 'args');

  // force:"false" 不能触发强制关闭:send 仍在进行,close 应等它;先验证 args 拒绝
  h.send({ id: 'hang', op: 'session.send', params: { session: 's', input: 'slow' } });
  await new Promise((r) => setTimeout(r, 10));
  h.send({ id: 11, op: 'session.close', params: { session: 's', force: 'false' } });
  assert.equal(err(await h.waitResponse(11)).type, 'args');
  // 在途 id 重复:第二条立即被拒,第一条不受影响
  h.send({ id: 'hang', op: 'session.list' });
  await new Promise((r) => setTimeout(r, 10));
  const dup = h.records.filter((r) => r.type === 'response' && r.id === 'hang') as ServeResponse[];
  assert.equal(dup.length, 1);
  assert.equal(err(dup[0]).type, 'protocol');
  assert.match(err(dup[0]).message, /duplicate/);
  // 1 与 "1" 不混淆
  h.send({ id: 12, op: 'session.list' });
  ok(await h.waitResponse(12));
  h.send({ id: '12', op: 'session.list' });
  ok(await h.waitResponse('12'));

  h.send({ id: 13, op: 'session.close', params: { session: 's', force: true } });
  assert.deepEqual(ok(await h.waitResponse(13)), { sessionId: 's', closed: true });
  h.end();
  assert.equal(await h.done, 0);
  // id 'hang' 有两条响应:先是重复拒绝(protocol),后是原请求被 force close 中止(aborted)
  const hangs = h.records.filter((r) => r.type === 'response' && r.id === 'hang') as ServeResponse[];
  assert.equal(hangs.length, 2);
  assert.equal(ok<{ error?: { type: string } }>(hangs[1]).error?.type, 'aborted');
});

test('serve:上限 —— 活跃会话数 / 在途请求数 / 单行长度', async () => {
  const h = await startHarness({ behavior: { neverIdle: true }, limits: { maxSessions: 1, maxPending: 3, maxLineBytes: 200 } });
  h.send({ id: 1, op: 'session.open', params: { sessionId: 'a' } });
  ok(await h.waitResponse(1));
  h.send({ id: 2, op: 'session.open', params: { sessionId: 'b' } });
  assert.equal(err(await h.waitResponse(2)).type, 'limit');
  // 在途上限 3:三个挂住的 send 占满,普通请求被拒;被拒的不占名额
  h.send({ id: 7, op: 'session.send', params: { session: 'a', input: 'p' } });
  h.send({ id: 8, op: 'session.send', params: { session: 'a', input: 'q' } });
  h.send({ id: 9, op: 'session.send', params: { session: 'a', input: 'r' } });
  await new Promise((r) => setTimeout(r, 10));
  h.send({ id: 10, op: 'session.list' });
  assert.equal(err(await h.waitResponse(10)).type, 'limit');
  h.send({ id: 'c0', op: 'session.close', params: { session: 'a', force: 'true' } }); // 字符串 force 不算控制面
  assert.equal(err(await h.waitResponse('c0')).type, 'limit');
  // 控制面不受在途上限约束:ping / interrupt 在满载时仍能进,并借此脱困(review P1)
  h.send({ id: 'ping', op: 'server.ping' });
  ok(await h.waitResponse('ping'));
  h.send({ id: 'int', op: 'session.interrupt', params: { session: 'a' } });
  assert.deepEqual(ok(await h.waitResponse('int')), { sessionId: 'a', interrupted: 3, turn: 1 });
  for (const id of [7, 8, 9]) assert.equal(ok<{ error?: { type: string } }>(await h.waitResponse(id)).error?.type, 'aborted');
  h.send({ id: 11, op: 'session.list' }); // 名额已释放
  ok(await h.waitResponse(11));
  // 再次占满,用 force close 与 server.shutdown 脱困
  h.send({ id: 12, op: 'session.send', params: { session: 'a', input: 'p' } });
  h.send({ id: 13, op: 'session.send', params: { session: 'a', input: 'q' } });
  h.send({ id: 14, op: 'session.send', params: { session: 'a', input: 'r' } });
  await new Promise((r) => setTimeout(r, 10));
  h.send({ id: 15, op: 'session.close', params: { session: 'a', force: true } });
  assert.deepEqual(ok(await h.waitResponse(15)), { sessionId: 'a', closed: true });
  h.send({ id: 16, op: 'session.open', params: { sessionId: 'b' } });
  ok(await h.waitResponse(16));
  h.send({ id: 17, op: 'session.send', params: { session: 'b', input: 'p' } });
  h.send({ id: 18, op: 'session.send', params: { session: 'b', input: 'q' } });
  h.send({ id: 19, op: 'session.send', params: { session: 'b', input: 'r' } });
  await new Promise((r) => setTimeout(r, 10));
  h.send({ id: 20, op: 'server.shutdown' });
  assert.deepEqual(ok(await h.waitResponse(20)), { shutdown: true });
  assert.equal(await h.done, 0);
  for (const id of [17, 18, 19]) assert.equal(ok<{ error?: { type: string } }>(await h.waitResponse(id)).error?.type, 'disposed');
});

test('serve:一批请求一次性写入管道:同 id 的 send 等 open;stdin 结束排空后才关', async () => {
  const h = await startHarness();
  h.send({ id: 1, op: 'session.open', params: { sessionId: 'p1', harness: 'x' } });
  h.send({ id: 2, op: 'session.open', params: { sessionId: 'p2' } });
  h.send({ id: 3, op: 'session.send', params: { session: 'p1', input: 'r1' } });
  h.send({ id: 4, op: 'session.send', params: { session: 'p2', input: 'r2' } });
  h.send({ id: 5, op: 'session.send', params: { session: 'p1', input: 'r3' } });
  h.send({ id: 6, op: 'session.close', params: { session: 'p1' } }); // 排在 r1 / r3 之后
  h.end();
  assert.equal(await h.done, 0);
  const byId = (id: number) => h.records.find((r) => r.type === 'response' && r.id === id) as ServeResponse;
  assert.equal(ok<{ text: string }>(byId(3)).text, 'echo:r1');
  assert.equal(ok<{ text: string }>(byId(4)).text, 'echo:r2');
  assert.equal(ok<{ text: string }>(byId(5)).text, 'echo:r3');
  assert.deepEqual(ok(byId(6)), { sessionId: 'p1', closed: true });
  const order = h.records.filter((r) => r.type === 'response' && [3, 5, 6].includes(r.id as number)).map((r) => (r as ServeResponse).id);
  assert.deepEqual(order, [3, 5, 6]);
  const responses = h.records.filter((r) => r.type === 'response');
  assert.equal(responses.length, 6);
  assert.ok(responses.every((r) => (r as ServeResponse).ok), JSON.stringify(responses.filter((r) => !(r as ServeResponse).ok)));
  assert.equal((h.records[h.records.length - 1] as { status: string }).status, 'shutdown');
});

test('serve:排空中收到 server.shutdown → 升级为立即关闭,挂住的 send 以 disposed 结算', async () => {
  const h = await startHarness({ behavior: { neverIdle: true } });
  h.send({ id: 1, op: 'session.open', params: { sessionId: 'p1' } });
  await h.waitResponse(1);
  h.send({ id: 2, op: 'session.send', params: { session: 'p1', input: 'hang' } });
  await new Promise((r) => setTimeout(r, 10));
  h.send({ id: 3, op: 'server.shutdown' });
  h.end();
  const t0 = Date.now();
  assert.equal(await h.done, 0);
  assert.ok(Date.now() - t0 < 1000);
  assert.equal(ok<{ error?: { type: string } }>(await h.waitResponse(2)).error?.type, 'disposed');
});

test('serve:open 失败 → init 错误,不留活跃会话', async () => {
  const h = await startHarness({ behavior: { openError: '未配置模型' } });
  h.send({ id: 1, op: 'session.open', params: {} });
  const e = err(await h.waitResponse(1));
  assert.equal(e.type, 'init');
  assert.match(e.message, /未配置模型/);
  h.send({ id: 2, op: 'session.list' });
  assert.deepEqual(ok(await h.waitResponse(2)), { sessions: [] });
  h.end();
  await h.done;
});

test('serve:背压 —— 读得慢的写端不丢记录,runServe 等全部写完才返回', async () => {
  // highWaterMark 极小 + 每条写入延迟:write 几乎每次都返回 false
  const chunks: string[] = [];
  const slow = new Writable({
    highWaterMark: 8,
    write(chunk: Buffer, _enc, cb) {
      chunks.push(chunk.toString());
      setTimeout(cb, 2);
    },
  }) as Writable & { records?: ServeRecord[]; push?: (c: Buffer) => void };
  const h = await startHarness({ output: slow });
  // 直接从 chunks 解析(startHarness 的 records 靠 push,这里在 done 后统一解析)
  h.send({ id: 1, op: 'session.open', params: { sessionId: 'bp' } });
  for (let i = 0; i < 20; i++) h.send({ id: 100 + i, op: 'session.send', params: { session: 'bp', input: `m${i}` } });
  h.end();
  assert.equal(await h.done, 0);
  const lines = chunks.join('').trim().split('\n').map((l) => JSON.parse(l) as ServeRecord);
  const responses = lines.filter((r) => r.type === 'response') as ServeResponse[];
  assert.equal(responses.length, 21);
  assert.ok(responses.every((r) => r.ok));
  assert.equal(lines.filter((r) => r.type === 'event').length, 20 * 4);
  assert.equal((lines[lines.length - 1] as { status: string }).status, 'shutdown');
  // runServe 返回时最后一条已经交给写端(不是还躺在队列里)
  assert.ok(chunks[chunks.length - 1].includes('"status":"shutdown"'));
});

test('serve:写端失败(EPIPE)→ 立即关闭全部会话,退出码 1,不再尝试写', async () => {
  let writes = 0;
  const broken = new Writable({
    write(_chunk: Buffer, _enc, cb) {
      writes++;
      if (writes >= 3) cb(new Error('EPIPE'));
      else cb();
    },
  }) as Writable & { records?: ServeRecord[]; push?: (c: Buffer) => void };
  broken.on('error', () => { /* 由 writer 处理 */ });
  const h = await startHarness({ output: broken, behavior: { neverIdle: true } });
  h.send({ id: 1, op: 'session.open', params: { sessionId: 'x' } });
  h.send({ id: 2, op: 'session.send', params: { session: 'x', input: 'hang' } }); // 挂住;写端一坏应被 dispose
  const t0 = Date.now();
  assert.equal(await h.done, 1);
  assert.ok(Date.now() - t0 < 1000);
  const after = writes;
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(writes, after); // 失败后没有新的写入尝试
});

test('serve:数字 id 必须是安全整数;超长行边读边丢,不把整行读进内存;CRLF 与无换行结尾', async () => {
  const h = await startHarness({ limits: { maxLineBytes: 64 } });
  h.raw('{"id":1e400,"op":"server.ping"}');
  h.raw('{"id":1.5,"op":"server.ping"}');
  h.raw('{"id":9007199254740993,"op":"server.ping"}');
  await new Promise((r) => setTimeout(r, 10));
  const bad = h.records.filter((r) => r.type === 'response' && r.id === null) as ServeResponse[];
  assert.equal(bad.length, 3);
  assert.ok(bad.every((r) => err(r).type === 'protocol' && /safe integer/.test(err(r).message)));
  // 超长行分多个 chunk 送入(没有换行):切行器在超限后进入丢弃态,只收到一条 protocol,随后的正常行照常处理
  const { LineSplitter } = await import('../src/serve');
  const lines: string[] = [];
  const oversized: number[] = [];
  const sp = new LineSplitter(16, (l) => lines.push(l), (b) => oversized.push(b));
  sp.push(Buffer.from('{"id":1,"op":"x"}\r\n'));      // 18 字节(含 \r)> 16:超限
  sp.push(Buffer.from('x'.repeat(10)));               // 超长行开头
  sp.push(Buffer.from('y'.repeat(10)));               // 累计超限 → 丢弃态,parts 已清空
  sp.push(Buffer.from('z'.repeat(1000) + '\n'));      // 丢到换行
  sp.push(Buffer.from('ab\r\ncd'));                   // CRLF 去 \r;末行无换行
  sp.push(Buffer.from('é'));                          // 多字节字符跨 chunk
  sp.end();
  assert.deepEqual(lines, ['ab', 'cdé']);
  assert.deepEqual(oversized, [18, 1020]);
  // 端到端:超长行只报一次,之后的请求正常
  h.raw('{"id":"long","op":"server.ping","pad":"' + 'x'.repeat(200) + '"}');
  h.send({ id: 'after', op: 'server.ping' });
  ok(await h.waitResponse('after'));
  const tooLong = h.records.filter((r) => r.type === 'response' && r.id === null && /per-line limit/.test((r as { error: { message: string } }).error.message));
  assert.equal(tooLong.length, 1);
  h.end();
  assert.equal(await h.done, 0);
});

test('serve:输出队列超上限(读端停读、事件持续产生)→ 视同写端失败,立即关闭,退出码 1', async () => {
  // 写端第一条之后永不回调:队列只进不出
  let writes = 0;
  const stalled = new Writable({
    write(_chunk: Buffer, _enc, cb) { writes++; if (writes === 1) cb(); /* 之后永不 cb */ },
  }) as Writable & { records?: ServeRecord[]; push?: (c: Buffer) => void };
  const h = await startHarness({ output: stalled, limits: { maxOutputBytes: 2048 } });
  h.send({ id: 1, op: 'session.open', params: { sessionId: 'x' } });
  for (let i = 0; i < 50; i++) h.send({ id: 100 + i, op: 'session.send', params: { session: 'x', input: `m${i}` } });
  const t0 = Date.now();
  assert.equal(await h.done, 1);
  assert.ok(Date.now() - t0 < 2000);
  assert.ok(writes <= 2); // 队列超限后不再有新的写入尝试
});

test('serve:stdin 结束进入排空后写端失败 → 升级为立即关闭,退出码 1(S4 评审 P1)', async () => {
  let writes = 0;
  const broken = new Writable({
    write(_chunk: Buffer, _enc, cb) {
      writes++;
      if (writes >= 4) cb(new Error('EPIPE'));
      else cb();
    },
  }) as Writable & { records?: ServeRecord[]; push?: (c: Buffer) => void };
  broken.on('error', () => { /* 由 writer 处理 */ });
  // 写 1 ready,2 open 响应,3 processing 事件;send 40ms 后才发 text(第 4 次写 → EPIPE),且永不 idle
  const h = await startHarness({ output: broken, behavior: { neverIdle: true, delayMs: 40 } });
  h.send({ id: 1, op: 'session.open', params: { sessionId: 'x' } });
  h.send({ id: 2, op: 'session.send', params: { session: 'x', input: 'hang' } });
  await new Promise((r) => setTimeout(r, 15));
  h.end(); // 进入排空:在等挂住的 send
  const t0 = Date.now();
  assert.equal(await h.done, 1); // 排空期间写端失败 → 立即关闭(send 以 disposed 结算),不能一直等
  assert.ok(Date.now() - t0 < 1500);
});

test('serve:permissionPrompt:"ask" 在 stdio 上 —— permission_request 带 requestId,permit allow / deny / 超时 / 未知 id', async () => {
  const h = await startHarness({ behavior: { permission: true } });
  h.send({ id: 1, op: 'session.open', params: { sessionId: 'a', permissionPrompt: 'ask', permitTimeoutMs: 200 } });
  ok(await h.waitResponse(1));
  h.send({ id: 2, op: 'session.send', params: { session: 'a', input: 'rm' } });
  const req = await new Promise<ServeEventRecord>((resolve) => {
    const t = setInterval(() => {
      const r = h.records.find((x): x is ServeEventRecord => x.type === 'event' && x.event.type === 'permission_request');
      if (r) { clearInterval(t); resolve(r); }
    }, 1);
  });
  const ev = req.event as { requestId?: string; content?: unknown; options?: unknown; toolName: string };
  assert.ok(ev.requestId, JSON.stringify(ev));
  assert.equal(ev.content, 'danger');
  assert.deepEqual(ev.options, { agree: '同意', refuse: '拒绝' });
  h.send({ id: 3, op: 'session.permit', params: { session: 'a', requestId: 'nope', decision: 'allow' } });
  assert.equal(err(await h.waitResponse(3)).type, 'not_found');
  h.send({ id: 4, op: 'session.permit', params: { session: 'a', requestId: ev.requestId, decision: 'yes' } });
  assert.equal(err(await h.waitResponse(4)).type, 'args');
  h.send({ id: 5, op: 'session.permit', params: { session: 'a', requestId: ev.requestId, decision: 'allow' } });
  assert.deepEqual(ok(await h.waitResponse(5)), { sessionId: 'a', requestId: ev.requestId, decision: 'allow' });
  assert.equal(ok<{ text: string }>(await h.waitResponse(2)).text, 'echo:rm:allow');
  h.send({ id: 6, op: 'session.permit', params: { session: 'a', requestId: ev.requestId, decision: 'allow' } }); // 已应答
  assert.equal(err(await h.waitResponse(6)).type, 'not_found');
  // 裸 permission_request(不带 requestId)在 ask 模式下不出现
  assert.ok(h.records.filter((x): x is ServeEventRecord => x.type === 'event' && x.event.type === 'permission_request').every((x) => 'requestId' in x.event));

  // deny
  h.send({ id: 7, op: 'session.send', params: { session: 'a', input: 'rm2' } });
  await new Promise((r) => setTimeout(r, 10));
  const req2 = h.records.filter((x): x is ServeEventRecord => x.type === 'event' && x.event.type === 'permission_request')[1].event as { requestId: string };
  h.send({ id: 8, op: 'session.permit', params: { session: 'a', requestId: req2.requestId, decision: 'deny' } });
  ok(await h.waitResponse(8));
  assert.equal(ok<{ text: string }>(await h.waitResponse(7)).text, 'echo:rm2:deny');

  // 超时 → deny
  h.send({ id: 9, op: 'session.send', params: { session: 'a', input: 'rm3' } });
  assert.equal(ok<{ text: string }>(await h.waitResponse(9)).text, 'echo:rm3:deny');

  // refuse 模式(缺省):裸 permission_request 照旧,策略不介入
  h.send({ id: 10, op: 'session.open', params: { sessionId: 'b' } });
  ok(await h.waitResponse(10));
  h.send({ id: 11, op: 'session.send', params: { session: 'b', input: 'rm4' } });
  assert.equal(ok<{ text: string }>(await h.waitResponse(11)).text, 'echo:rm4:deny');
  const bare = h.records.filter((x): x is ServeEventRecord => x.type === 'event' && x.session === 'b' && x.event.type === 'permission_request');
  assert.equal(bare.length, 1);
  assert.equal('requestId' in bare[0].event, false);
  h.send({ id: 12, op: 'session.open', params: { sessionId: 'c', permissionPrompt: 'maybe' } });
  assert.equal(err(await h.waitResponse(12)).type, 'args');
  h.end();
  assert.equal(await h.done, 0);
});

test('serve:审批评审修复 —— permit 不受在途上限限流;send 结束 / interrupt 后旧 requestId 作废(not_found)', async () => {
  const h = await startHarness({ behavior: { permission: true }, limits: { maxPending: 1 } });
  h.send({ id: 1, op: 'session.open', params: { sessionId: 'a', permissionPrompt: 'ask', permitTimeoutMs: 5000 } });
  ok(await h.waitResponse(1));
  h.send({ id: 2, op: 'session.send', params: { session: 'a', input: 'rm' } }); // 占满 maxPending=1,等审批
  const first = await new Promise<ServeEventRecord>((resolve) => {
    const t = setInterval(() => {
      const r = h.records.find((x): x is ServeEventRecord => x.type === 'event' && x.event.type === 'permission_request');
      if (r) { clearInterval(t); resolve(r); }
    }, 1);
  });
  const rid1 = (first.event as { requestId: string }).requestId;
  h.send({ id: 3, op: 'session.list' });
  assert.equal(err(await h.waitResponse(3)).type, 'limit'); // 普通请求确实被限流
  h.send({ id: 4, op: 'session.permit', params: { session: 'a', requestId: rid1, decision: 'allow' } });
  assert.deepEqual(ok(await h.waitResponse(4)), { sessionId: 'a', requestId: rid1, decision: 'allow' }); // permit 豁免
  assert.equal(ok<{ text: string }>(await h.waitResponse(2)).text, 'echo:rm:allow');

  // interrupt 后旧 requestId 不能再批
  h.send({ id: 5, op: 'session.send', params: { session: 'a', input: 'rm2' } });
  await new Promise((r) => setTimeout(r, 10));
  const reqs = () => h.records.filter((x): x is ServeEventRecord => x.type === 'event' && x.event.type === 'permission_request');
  const rid2 = (reqs()[1].event as { requestId: string }).requestId;
  h.send({ id: 6, op: 'session.interrupt', params: { session: 'a' } });
  ok(await h.waitResponse(6));
  assert.equal(ok<{ error?: { type: string } }>(await h.waitResponse(5)).error?.type, 'aborted');
  h.send({ id: 7, op: 'session.permit', params: { session: 'a', requestId: rid2, decision: 'allow' } });
  assert.equal(err(await h.waitResponse(7)).type, 'not_found');
  // 下一轮拿到的是新 requestId,旧的批不到它
  h.send({ id: 8, op: 'session.send', params: { session: 'a', input: 'rm3' } });
  await new Promise((r) => setTimeout(r, 10));
  const rid3 = (reqs()[2].event as { requestId: string }).requestId;
  assert.notEqual(rid3, rid2);
  h.send({ id: 9, op: 'session.permit', params: { session: 'a', requestId: rid3, decision: 'deny' } });
  ok(await h.waitResponse(9));
  assert.equal(ok<{ text: string }>(await h.waitResponse(8)).text, 'echo:rm3:deny');
  h.end();
  assert.equal(await h.done, 0);
});

test('serve:AskUser / FormUI 往返 —— ask 模式下 question_request / form_request 带 requestId,session.answer / session.form 应答;类型不符 args;refuse 模式裸事件照旧', async () => {
  const waitEvent = (h: Harness, type: string, n = 0) => new Promise<ServeEventRecord>((resolve) => {
    const t = setInterval(() => {
      const r = h.records.filter((x): x is ServeEventRecord => x.type === 'event' && x.event.type === type)[n];
      if (r) { clearInterval(t); resolve(r); }
    }, 1);
  });
  // 提问
  const hq = await startHarness({ behavior: { question: true } });
  hq.send({ id: 1, op: 'session.open', params: { sessionId: 'q', permissionPrompt: 'ask', permitTimeoutMs: 200 } });
  ok(await hq.waitResponse(1));
  hq.send({ id: 2, op: 'session.send', params: { session: 'q', input: 'pick' } });
  const qe = (await waitEvent(hq, 'question_request')).event as { requestId?: string; questions: Array<{ question: string }> };
  assert.ok(qe.requestId);
  assert.equal(qe.questions[0].question, '选哪个?');
  hq.send({ id: 3, op: 'session.permit', params: { session: 'q', requestId: qe.requestId, decision: 'allow' } }); // 类型不符
  assert.equal(err(await hq.waitResponse(3)).type, 'args');
  hq.send({ id: 4, op: 'session.answer', params: { session: 'q', requestId: qe.requestId, answers: { '选哪个?': 1 } } }); // 值须为字符串
  assert.equal(err(await hq.waitResponse(4)).type, 'args');
  hq.send({ id: 5, op: 'session.answer', params: { session: 'q', requestId: qe.requestId, answers: { '选哪个?': 'B' } } });
  assert.deepEqual(ok(await hq.waitResponse(5)), { sessionId: 'q', requestId: qe.requestId, answered: true });
  assert.equal(ok<{ text: string }>(await hq.waitResponse(2)).text, 'echo:pick:B');
  // 超时 → 跳过
  hq.send({ id: 6, op: 'session.send', params: { session: 'q', input: 'pick2' } });
  assert.equal(ok<{ text: string }>(await hq.waitResponse(6)).text, 'echo:pick2:skipped');
  // refuse 模式:裸 question_request 可见但无 requestId,策略不介入
  hq.send({ id: 7, op: 'session.open', params: { sessionId: 'q2' } });
  ok(await hq.waitResponse(7));
  hq.send({ id: 8, op: 'session.send', params: { session: 'q2', input: 'pick3' } });
  assert.equal(ok<{ text: string }>(await hq.waitResponse(8)).text, 'echo:pick3:skipped');
  const bare = hq.records.filter((x): x is ServeEventRecord => x.type === 'event' && x.session === 'q2' && x.event.type === 'question_request');
  assert.equal(bare.length, 1);
  assert.equal('requestId' in bare[0].event, false);
  hq.end();
  assert.equal(await hq.done, 0);

  // 表单
  const hf = await startHarness({ behavior: { form: true } });
  hf.send({ id: 1, op: 'session.open', params: { sessionId: 'f', permissionPrompt: 'ask', permitTimeoutMs: 200 } });
  ok(await hf.waitResponse(1));
  hf.send({ id: 2, op: 'session.send', params: { session: 'f', input: 'fill' } });
  const fe = (await waitEvent(hf, 'form_request')).event as { requestId?: string; title: string; fields: unknown[] };
  assert.ok(fe.requestId);
  assert.equal(fe.title, '配置');
  assert.deepEqual(fe.fields, [{ type: 'text', key: 'name', label: '名字' }]);
  hf.send({ id: 3, op: 'session.form', params: { session: 'f', requestId: fe.requestId, values: { name: 'zed' } } }); // submitted 缺省 true
  assert.deepEqual(ok(await hf.waitResponse(3)), { sessionId: 'f', requestId: fe.requestId, submitted: true });
  assert.equal(ok<{ text: string }>(await hf.waitResponse(2)).text, 'echo:fill:submitted:zed');
  hf.send({ id: 4, op: 'session.send', params: { session: 'f', input: 'fill2' } });
  const fe2 = (await waitEvent(hf, 'form_request', 1)).event as { requestId: string };
  hf.send({ id: 5, op: 'session.form', params: { session: 'f', requestId: fe2.requestId, values: {}, submitted: false } });
  assert.deepEqual(ok(await hf.waitResponse(5)), { sessionId: 'f', requestId: fe2.requestId, submitted: false });
  assert.equal(ok<{ text: string }>(await hf.waitResponse(4)).text, 'echo:fill2:skipped');
  hf.send({ id: 6, op: 'session.form', params: { session: 'f', requestId: fe2.requestId, values: {} } }); // 已应答
  assert.equal(err(await hf.waitResponse(6)).type, 'not_found');
  hf.end();
  assert.equal(await hf.done, 0);
});

test('serve:/clear 换 id(§10)—事件与响应带新 id,新旧 id 都能寻址,list 只列新 id,旧 id 不能再 open,关闭后别名一起清除', async () => {
  const h = await startHarness();
  h.send({ id: 1, op: 'session.open', params: { sessionId: 'k' } });
  ok(await h.waitResponse(1));
  h.send({ id: 2, op: 'session.send', params: { session: 'k', input: '/clear' } });
  const cleared = ok<{ sessionId: string; text: string }>(await h.waitResponse(2));
  assert.equal(cleared.sessionId, 'k-c1'); // 响应里的 sessionId 是实时值
  // 会话层的 session_switched 先到并换键,它本身与随后的 session_cleared 事件记录都按新键写出
  const sw = h.records.filter((r): r is ServeEventRecord => r.type === 'event' && (r.event.type === 'session_switched' || r.event.type === 'session_cleared'));
  assert.deepEqual(sw.map((r) => [r.event.type, r.session]), [['session_switched', 'k-c1'], ['session_cleared', 'k-c1']]);
  assert.deepEqual(sw[0].event, { type: 'session_switched', sessionId: 'k-c1', previousSessionId: 'k', reason: 'cleared', usage: { useTokens: 0, maxTokens: 10, promptTokens: 0 } });
  assert.deepEqual(sw[1].event, { type: 'session_cleared', sessionId: 'k-c1', previousSessionId: 'k', usage: { useTokens: 0, maxTokens: 10, promptTokens: 0 } });
  // 还没看到事件的客户端用旧 id 继续,与用新 id 等价
  h.send({ id: 3, op: 'session.send', params: { session: 'k', input: 'old-id' } });
  const viaOld = ok<{ sessionId: string; text: string }>(await h.waitResponse(3));
  assert.equal(viaOld.sessionId, 'k-c1');
  assert.equal(viaOld.text, 'echo:old-id');
  h.send({ id: 4, op: 'session.send', params: { session: 'k-c1', input: 'new-id' } });
  assert.equal(ok<{ text: string }>(await h.waitResponse(4)).text, 'echo:new-id');
  assert.ok(h.records.filter((r): r is ServeEventRecord => r.type === 'event').every((r) => r.session === 'k' || r.session === 'k-c1'));
  assert.ok(h.records.filter((r): r is ServeEventRecord => r.type === 'event' && r.event.type === 'message').slice(-2).every((r) => r.session === 'k-c1'));
  h.send({ id: 5, op: 'session.list' });
  assert.deepEqual(ok<{ sessions: Array<{ sessionId: string }> }>(await h.waitResponse(5)).sessions.map((s) => s.sessionId), ['k-c1']);
  // 旧 id 在本进程内不能再 open(它仍指向这个会话)
  h.send({ id: 6, op: 'session.open', params: { sessionId: 'k' } });
  const conflict = err(await h.waitResponse(6));
  assert.equal(conflict.type, 'conflict');
  assert.match(conflict.message, /k-c1/);
  // 连清两次:两个旧 id 都指向最新
  h.send({ id: 7, op: 'session.send', params: { session: 'k', input: '/clear' } });
  assert.equal(ok<{ sessionId: string }>(await h.waitResponse(7)).sessionId, 'k-c2');
  h.send({ id: 8, op: 'session.interrupt', params: { session: 'k-c1' } });
  assert.equal(ok<{ sessionId: string }>(await h.waitResponse(8)).sessionId, 'k-c2');
  // 用旧 id 关闭 → 别名一起清除,之后新旧 id 都 not_found,旧 id 可以重新 open
  h.send({ id: 9, op: 'session.close', params: { session: 'k' } });
  assert.deepEqual(ok(await h.waitResponse(9)), { sessionId: 'k-c2', closed: true });
  h.send({ id: 10, op: 'session.send', params: { session: 'k-c2', input: 'x' } });
  assert.equal(err(await h.waitResponse(10)).type, 'not_found');
  h.send({ id: 11, op: 'session.open', params: { sessionId: 'k' } });
  assert.equal(ok<{ sessionId: string }>(await h.waitResponse(11)).sessionId, 'k');
  h.end();
  assert.equal(await h.done, 0);
});

test('serve:session.modal / llm.quick / interrupt expectedTurn(§0.3 / §0.3b / §0.4)', async () => {
  const h = await startHarness({ behavior: { delayMs: 40 } });
  h.send({ id: 1, op: 'session.open', params: { sessionId: 'a' } });
  const info = ok<{ turn: number; processing: boolean; lastOutcome: null }>(await h.waitResponse(1));
  assert.deepEqual([info.turn, info.processing, info.lastOutcome], [0, false, null]);
  // 空闲:模态输入开新一轮(模拟会话直接 send),回执带落盘指针;modal_delivered 事件到达持有者
  h.send({ id: 2, op: 'session.modal', params: { session: 'a', label: 'voice', text: 'hello there' } });
  const r2 = ok<{ sessionId: string; seq: number; queued: true; file: string; lines: [number, number] }>(await h.waitResponse(2));
  assert.equal(r2.sessionId, 'a');
  assert.equal(r2.seq, 1);
  assert.equal(r2.queued, true);
  await new Promise((r) => setTimeout(r, 60));
  const evs = () => h.records.filter((x): x is ServeEventRecord => x.type === 'event').map((x) => x.event);
  assert.ok(evs().some((e) => e.type === 'modal_delivered' && e.mode === 'send' && e.labels[0] === 'voice'));
  assert.ok(evs().some((e) => e.type === 'message' && e.content === 'echo:[voice] hello there'));
  // 处理中:modal 注入(控制面,不占在途额度)
  h.send({ id: 3, op: 'session.send', params: { session: 'a', input: 'work' } });
  await new Promise((r) => setTimeout(r, 10));
  h.send({ id: 4, op: 'session.modal', params: { session: 'a', label: 'ocr', text: 'ERR 42' } });
  ok(await h.waitResponse(4));
  assert.equal(ok<{ text: string }>(await h.waitResponse(3)).text, 'echo:work+inj:[ocr] ERR 42');
  // 标签非法 → args
  h.send({ id: 5, op: 'session.modal', params: { session: 'a', label: 'Bad Label', text: 'x' } });
  assert.equal(err(await h.waitResponse(5)).type, 'args');
  // llm.quick:每连接并发 2,第三个 busy
  h.send({ id: 6, op: 'llm.quick', params: { session: 'a', system: 's', prompt: 'p1' } });
  assert.deepEqual(ok(await h.waitResponse(6)), { sessionId: 'a', text: 'quick:p1' });
  h.send({ id: 7, op: 'llm.quick', params: { session: 'a', system: 's', prompt: 'p2', maxTokens: 0 } });
  assert.equal(err(await h.waitResponse(7)).type, 'args');
  // expectedTurn:过期 → stale 且不中断;匹配 → 中止进行中的 send
  h.send({ id: 8, op: 'session.send', params: { session: 'a', input: 'long' } });
  await new Promise((r) => setTimeout(r, 10));
  h.send({ id: 9, op: 'session.interrupt', params: { session: 'a', expectedTurn: 1 } });
  const r9 = ok<{ interrupted: number; turn: number; reason?: string }>(await h.waitResponse(9));
  assert.equal(r9.interrupted, 0);
  assert.equal(r9.reason, 'stale');
  h.send({ id: 10, op: 'session.interrupt', params: { session: 'a', expectedTurn: r9.turn } });
  const r10 = ok<{ interrupted: number; turn: number; reason?: string }>(await h.waitResponse(10));
  assert.equal(r10.interrupted, 1);
  assert.equal(r10.reason, undefined);
  assert.equal(ok<{ error?: { type: string } }>(await h.waitResponse(8)).error?.type, 'aborted');
  // 空闲时 interrupt:idle
  h.send({ id: 11, op: 'session.interrupt', params: { session: 'a' } });
  assert.equal(ok<{ reason?: string }>(await h.waitResponse(11)).reason, 'idle');
  h.send({ id: 12, op: 'session.interrupt', params: { session: 'a', expectedTurn: -1 } });
  assert.equal(err(await h.waitResponse(12)).type, 'args');
  h.send({ id: 13, op: 'server.shutdown' });
  ok(await h.waitResponse(13));
  assert.equal(await h.done, 0);
});

test('serve:换 id 切回自己用过的 id(/resume A → B → A)不算冲突 —— 别名回收,登记仍在,新旧 id 都能寻址(评审 P1)', async () => {
  const h = await startHarness();
  h.send({ id: 1, op: 'session.open', params: { sessionId: 'a' } });
  ok(await h.waitResponse(1));
  h.sessions[0]._switch('b');
  h.sessions[0]._switch('a');
  h.send({ id: 2, op: 'session.send', params: { session: 'a', input: 'x' } });
  assert.equal(ok<{ sessionId: string; text: string }>(await h.waitResponse(2)).sessionId, 'a');
  const errors = h.records.filter((r): r is ServeEventRecord => r.type === 'event' && r.event.type === 'error');
  assert.deepEqual(errors, [], 'no session_id_conflict');
  const sw = h.records.filter((r): r is ServeEventRecord => r.type === 'event' && r.event.type === 'session_switched').map((r) => r.session);
  assert.deepEqual(sw, ['b', 'a']);
  h.send({ id: 3, op: 'session.send', params: { session: 'b', input: 'y' } }); // 曾用过的 id 仍是别名
  assert.equal(ok<{ sessionId: string; text: string }>(await h.waitResponse(3)).sessionId, 'a');
  h.send({ id: 4, op: 'session.list', params: {} });
  assert.deepEqual(ok<{ sessions: Array<{ sessionId: string }> }>(await h.waitResponse(4)).sessions.map((x) => x.sessionId), ['a']);
  h.end();
  assert.equal(await h.done, 0);
});
