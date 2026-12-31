/**
 * 会话装配库测试(docs/session-api-v1.md §4)。
 * 不跑 LLM:startSession / send 用模拟 core 驱动事件;createSessionCore 用真实 core(multiSession,
 * 不动进程级 shell)只验证选项 → 配置的映射。ATOMIX_ROOT 指向夹具,marketplace / mcp 文件都落在夹具里。
 * 模拟 core 与真实 SemaEngine 同序:createSession 先 emit ready 再跑 SessionStart hook 再返回;
 * interruptSession【同步】emit state:update idle(review P1 ①的根因)。
 */
import { test, before, after } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { SessionCoreHandle } from '../src/session';

let root: string;
let savedRoot: string | undefined;

before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'atomix-session-'));
  savedRoot = process.env.ATOMIX_ROOT;
  process.env.ATOMIX_ROOT = path.join(root, 'atomix-root');
  fs.mkdirSync(process.env.ATOMIX_ROOT, { recursive: true });
  const dir = path.join(process.env.ATOMIX_ROOT, 'harness', 'persona-a');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'harness.yaml'), 'name: persona-a\nrules: rules.md\ntools:\n  mode: whitelist\n  enable: []\n');
  fs.writeFileSync(path.join(dir, 'rules.md'), '- 你是辩手 A\n');
  const th = path.join(process.env.ATOMIX_ROOT, 'harness', 'think-on');
  fs.mkdirSync(th, { recursive: true });
  fs.writeFileSync(path.join(th, 'harness.yaml'), 'name: think-on\nthinking: on\n');
  const ak = path.join(process.env.ATOMIX_ROOT, 'harness', 'ask-on');
  fs.mkdirSync(ak, { recursive: true });
  fs.writeFileSync(path.join(ak, 'harness.yaml'), 'name: ask-on\ntools:\n  mode: whitelist\n  enable: [AskUser, FormUI, Bash]\n');
});

after(() => {
  if (savedRoot === undefined) delete process.env.ATOMIX_ROOT;
  else process.env.ATOMIX_ROOT = savedRoot;
  fs.rmSync(root, { recursive: true, force: true });
});

async function mod() {
  return await import('../src/session');
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ===== 模拟 core =====
type Listener = (d: unknown) => void;
interface Behavior { branchRequestId?: string; permissionRequest?: boolean; questionRequest?: boolean; formRequest?: boolean; neverIdle?: boolean; hookDelayMs?: number; hookError?: string; /** createSession 换 id 到 session:ready 之间的耗时(装历史 / 初始化插件) */ readyDelayMs?: number; quickDelayMs?: number; /** 收尾前先走几步带工具调用的回复(被 interrupt 即停) */ toolSteps?: number }
function makeFakeCore(behavior: Behavior = {}) {
  const listeners = new Map<string, Set<Listener>>();
  const emit = (ev: string, d: unknown) => { for (const l of [...(listeners.get(ev) ?? [])]) l(d); };
  const assembly: unknown[] = [];
  const calls: string[] = [];
  const state = {
    sessionId: '', interrupted: 0, disposed: false, createDone: false, processing: false, injected: [] as string[],
    inputs: [] as Array<{ input: string; original?: string }>,
    permissionResponses: [] as string[], questionResponses: [] as unknown[], formResponses: [] as unknown[],
    mcpEntries: new Map(), skillDisabled: new Set<string>(),
  };
  const core = {
    on(ev: string, l: Listener) { (listeners.get(ev) ?? listeners.set(ev, new Set()).get(ev)!).add(l); return core; },
    once(ev: string, l: Listener) { const w: Listener = (d) => { core.off(ev, w); l(d); }; return core.on(ev, w); },
    off(ev: string, l: Listener) { listeners.get(ev)?.delete(l); return core; },
    async createSession(id?: string) {
      calls.push('createSession');
      state.sessionId = id ?? 'generated-id';
      await sleep(behavior.readyDelayMs ?? 1);
      emit('session:ready', { workingDir: '/p', sessionId: state.sessionId, historyLoaded: false, usage: { useTokens: 0, maxTokens: 1000, promptTokens: 0 }, projectInputHistory: ['prev'] });
      await sleep(behavior.hookDelayMs ?? 5); // SessionStart hook 在 ready 之后跑
      if (behavior.hookError) throw new Error(behavior.hookError);
      state.createDone = true;
    },
    getCurrentSessionId: () => state.sessionId || null,
    getModelData: async () => ({ modelList: [{}], taskConfig: { main: 'm' } }),
    getModelNames: () => ['m'],
    getModelPointers: () => ({ main: 'm', quick: 'm' }),
    getModelProfiles: () => [],
    getToolInfos: () => [{ name: 'Bash' }, { name: 'Read' }],
    getSkillsInfo: (opts?: { includeDisabled?: boolean }) =>
      (opts?.includeDisabled ? ['s1', 's2'] : ['s1', 's2'].filter((n) => !state.skillDisabled.has(n))).map((name) => ({ name })),
    getAgentsInfo: () => [] as Array<{ name: string }>,
    reloadSkills(disabled?: Set<string>) { calls.push('reloadSkills'); if (disabled) state.skillDisabled = new Set(disabled); },
    reloadAgents() { calls.push('reloadAgents'); return Promise.resolve(); },
    reloadCustomCommands() { calls.push('reloadCustomCommands'); },
    updateAssemblyConfig(p: unknown) { calls.push('updateAssemblyConfig'); assembly.push(p); },
    getPermissionMode: () => 'action-check',
    updatePermissionMode() {},
    getMCPServerConfigs: () => state.mcpEntries,
    addOrUpdateMCPServer: async () => ({}),
    removeMCPServer: async () => true,
    // 同 core:主代理 processing 时入队返回 true,否则 false
    injectUserInput(input: string) {
      if (!state.processing) return false;
      state.injected.push(input);
      emit('input:queued', { agentId: 'main', text: input, pending: state.injected.length });
      return true;
    },
    processUserInput(input: string, original?: string) {
      state.inputs.push({ input, original });
      state.processing = true;
      emit('state:update', { state: 'processing' });
      const finishTurn = () => {
        if (state.disposed) return;
        state.processing = false;
        emit('message:complete', { agentId: 'main', content: `echo:${input}${state.injected.splice(0).map((t) => `+inj:${t}`).join('')}` });
        emit('conversation:usage', { usage: { useTokens: 42, maxTokens: 1000, promptTokens: 10 } });
        if (!behavior.neverIdle) emit('state:update', { state: 'idle', ...(behavior.branchRequestId ? { outcome: 'branched', branchRequestId: behavior.branchRequestId } : {}) });
      };
      if (behavior.permissionRequest) {
        // 与 core 同序:先 emit 请求,响应监听在之后才存在(同步应答会丢失)
        let answered = false;
        core.on('tool:permission:response', (d: unknown) => {
          if (answered) return;
          answered = true;
          state.permissionResponses.push((d as { selected: string }).selected);
          setImmediate(finishTurn);
        });
        emit('tool:permission:request', { agentId: 'main', toolName: 'Bash', title: 'rm -rf /', content: '', options: [] });
      } else if (behavior.questionRequest) {
        core.once('ask:question:response', (d: unknown) => { state.questionResponses.push(d); setImmediate(finishTurn); });
        emit('ask:question:request', { agentId: 'main', questions: [{ question: '选哪个?', header: '方案', options: [{ label: 'A', description: 'a' }, { label: 'B', description: 'b' }], multiSelect: false }] });
      } else if (behavior.formRequest) {
        core.once('form:response', (d: unknown) => { state.formResponses.push(d); setImmediate(finishTurn); });
        emit('form:request', { agentId: 'main', title: '配置', surface: 'inline', submitLabel: '提交', fields: [{ type: 'text', key: 'name', label: '名字', required: true }] });
      } else if (behavior.toolSteps) {
        let left = behavior.toolSteps;
        const at = state.interrupted;
        const step = () => {
          if (state.interrupted !== at) return; // 同 core:中断后不再发起下一步
          if (left-- <= 0) return finishTurn();
          emit('message:complete', { agentId: 'main', content: `step:${behavior.toolSteps! - left}`, hasToolCalls: true });
          setImmediate(step);
        };
        setImmediate(step);
      } else {
        setImmediate(finishTurn);
      }
    },
    respondToToolPermission(r: { selected: string }) { emit('tool:permission:response', r); },
    // quick 整理:原样回显(保留标签行)
    async queryQuick(o: { prompt: string }) { if (behavior.quickDelayMs) await sleep(behavior.quickDelayMs); return o.prompt.split('\n').filter((l) => l.startsWith('[')).join('\n'); },
    respondToAskQuestion(r: unknown) { emit('ask:question:response', r); },
    respondToForm(r: unknown) { emit('form:response', r); },
    // 同真实 SemaEngine.interruptSession:同步 emit idle
    interruptSession() { state.interrupted++; emit('state:update', { state: 'idle' }); },
    async dispose() { state.disposed = true; listeners.clear(); }, // 同 core:摘掉全部监听
    // 测试观测
    _assembly: assembly,
    _emit: emit,
    _calls: calls,
    _state: state,
  };
  return core;
}

/** 测试用句柄:带品牌 symbol(与 createSessionCore 产物同构;动态 import 拿到的 unique symbol 类型退化,故断言) */
async function makeHandle(core: ReturnType<typeof makeFakeCore>, cwd: string, interactive = false): Promise<SessionCoreHandle> {
  const { SESSION_HANDLE_BRAND } = await import('../src/sessionTypes');
  return {
    [SESSION_HANDLE_BRAND]: true,
    core,
    cwd,
    interactive,
    permissionMode: 'action-check',
    appConfig: {},
    contextFiles: {},
    baseline: { useTools: null },
    locale: 'zh-CN',
    t: (await import('../src/i18n')).cliI18n.forLocale('zh-CN'),
    notes: [],
    noteItems: [],
  } as unknown as SessionCoreHandle;
}

test('startSession:harness 在 createSession 之前落下;完整等到 createSession 返回;会话级覆盖不写项目态', async () => {
  const { startSession } = await mod();
  const cwd = fs.mkdtempSync(path.join(root, 'proj-'));
  const core = makeFakeCore({ hookDelayMs: 20 });
  const s = await startSession(await makeHandle(core, cwd), { harness: 'persona-a', sessionId: 'debate-a' });
  assert.ok(core._calls.indexOf('updateAssemblyConfig') < core._calls.indexOf('createSession'));
  assert.ok(core._calls.indexOf('createSession') < core._calls.indexOf('reloadSkills'));
  assert.equal(core._state.createDone, true); // 不只等 ready,SessionStart hook 跑完才返回
  assert.equal(s.sessionId, 'debate-a');
  assert.equal(s.harness, 'persona-a');
  assert.equal(fs.existsSync(path.join(cwd, '.atomix', 'harness-state.json')), false);
  const first = core._assembly[0] as { useTools: string[] | null; customRules: string };
  assert.deepEqual(first.useTools, []);
  assert.match(first.customRules, /辩手 A/);
  assert.deepEqual(s.ready.projectInputHistory, ['prev']);
  await s.dispose();
  assert.equal(core._state.disposed, true);
});

test('startSession:SessionStart hook 抛错(ready 之后)不被吞,startSession 拒绝', async () => {
  const { startSession } = await mod();
  const cwd = fs.mkdtempSync(path.join(root, 'proj-'));
  await assert.rejects(startSession(await makeHandle(makeFakeCore({ hookError: 'hook boom' }), cwd), {}), /hook boom/);
});

test('startSession:项目态文件仍是缺省来源;指定不存在的 harness 直接抛错', async () => {
  const { startSession } = await mod();
  const cwd = fs.mkdtempSync(path.join(root, 'proj-'));
  fs.mkdirSync(path.join(cwd, '.atomix'), { recursive: true });
  fs.writeFileSync(path.join(cwd, '.atomix', 'harness-state.json'), JSON.stringify({ active: 'persona-a' }));
  const s = await startSession(await makeHandle(makeFakeCore(), cwd), {});
  assert.equal(s.harness, 'persona-a');
  await s.dispose();
  const s2 = await startSession(await makeHandle(makeFakeCore(), cwd), { harness: 'base' });
  assert.equal(s2.harness, 'base');
  await s2.dispose();
  await assert.rejects(startSession(await makeHandle(makeFakeCore(), cwd), { harness: 'nope' }), /harness "nope" 加载失败/);
});

test('session id 校验:CLI 与库共用;非法 id 在任何副作用之前拒绝', async () => {
  const { startSession, openSession, validateSessionId, SESSION_ID_PATTERN } = await mod();
  for (const ok of ['debate-a', 'a.b_c-1', 'x', '0123', 'A'.repeat(128), '3f2504e0-4f89-11d3-9a0c-0305e82c3301']) {
    assert.doesNotThrow(() => validateSessionId(ok), ok);
  }
  for (const bad of ['', 'a/b', 'a\\b', '..', '.', '../x', 'a b', 'a\nb', 'A'.repeat(129), '中文', 'a:b']) {
    assert.throws(() => validateSessionId(bad), /invalid session id/, JSON.stringify(bad));
  }
  assert.ok(SESSION_ID_PATTERN instanceof RegExp);
  const cwd = fs.mkdtempSync(path.join(root, 'proj-'));
  const core = makeFakeCore();
  await assert.rejects(startSession(await makeHandle(core, cwd), { sessionId: '../escape' }), /invalid session id/);
  assert.ok(!core._calls.includes('createSession'), '非法 id 不应走到 createSession');
  // openSession 在建 core 之前就拒绝(不为坏 id 付初始化成本)
  await assert.rejects(openSession({ cwd, sessionId: 'a/b', multiSession: true, logLevel: 'none' }), /invalid session id/);
});

test('句柄品牌:自造对象即使结构齐全也被拒绝', async () => {
  const { startSession, discardSessionCore, isModelConfigured } = await mod();
  const fake = { core: makeFakeCore(), cwd: root, interactive: false, permissionMode: 'action-check', notes: [] };
  await assert.rejects(startSession(fake as never, {}), /invalid session handle/);
  await assert.rejects(discardSessionCore(fake as never), /invalid session handle/);
  await assert.rejects(isModelConfigured(fake as never), /invalid session handle/);
});

test('send:文本 / usage;无人值守权限请求被拒并记入 blocked;多次 send 排队', async () => {
  const { startSession } = await mod();
  const cwd = fs.mkdtempSync(path.join(root, 'proj-'));
  const core = makeFakeCore({ permissionRequest: true });
  const s = await startSession(await makeHandle(core, cwd), {});
  const [r1, r2] = await Promise.all([s.send('hi'), s.send('again')]);
  assert.equal(r1.text, 'echo:hi');
  assert.equal(r2.text, 'echo:again');
  assert.equal(r1.usage?.useTokens, 42);
  assert.equal(r1.blocked.length, 1);
  assert.equal(r1.blocked[0].kind, 'permission');
  assert.equal(r1.blocked[0].name, 'Bash');
  assert.equal(r2.blocked.length, 1); // 各轮只含本轮的
  assert.deepEqual(core._state.permissionResponses, ['refuse', 'refuse']);
  assert.equal(r1.error, undefined);
  await s.dispose();
});

test('inject:进行中的 send 排队注入(同一轮内生效,不另起一轮);空闲 / dispose 后返回 false', async () => {
  const { startSession } = await mod();
  const cwd = fs.mkdtempSync(path.join(root, 'proj-'));
  const core = makeFakeCore();
  const s = await startSession(await makeHandle(core, cwd), {});
  assert.equal(s.inject('too early'), false);
  const queued: string[] = [];
  s.on<{ text: string }>('input:queued', (d) => queued.push(d.text));
  // send 是排队异步起跑的:紧跟 send 的同步 inject 看到的还是空闲(false);等 processing 事件后再插才算进行中
  let injected: boolean | null = null;
  s.on<{ state: string }>('state:update', (d) => { if (d.state === 'processing' && injected === null) injected = s.inject('also this'); });
  const p = s.send('work');
  assert.equal(s.inject('sync right after send'), false);
  const r = await p;
  assert.equal(injected, true);
  assert.equal(r.text, 'echo:work+inj:also this');
  assert.deepEqual(queued, ['also this']);
  assert.equal(s.inject('late'), false);
  await s.dispose();
  assert.equal(s.inject('after dispose'), false);
});

test('send:超时 —— interruptSession 同步发 idle 也不能把超时结算成成功', async () => {
  const { startSession } = await mod();
  const cwd = fs.mkdtempSync(path.join(root, 'proj-'));
  const core = makeFakeCore({ neverIdle: true });
  const s = await startSession(await makeHandle(core, cwd), {});
  const r = await s.send('slow', { timeoutMs: 30 });
  assert.equal(r.error?.type, 'timeout');
  assert.equal(r.text, 'echo:slow'); // 已收到的文本仍返回
  assert.equal(core._state.interrupted, 1);
  // 中断发出的 idle 不会串到下一轮:下一轮正常成功
  const core2 = makeFakeCore();
  const s2 = await startSession(await makeHandle(core2, cwd), {});
  assert.equal((await s2.send('ok')).error, undefined);
  await s.dispose();
  await s2.dispose();
});

test('send:maxSteps —— 第 N 步仍要调工具即中止;步数够用 / 不给则正常结束', async () => {
  const { startSession } = await mod();
  const cwd = fs.mkdtempSync(path.join(root, 'proj-'));
  const core = makeFakeCore({ toolSteps: 5 });
  const s = await startSession(await makeHandle(core, cwd), {});
  const r = await s.send('long', { maxSteps: 3 });
  assert.equal(r.error?.type, 'max_steps');
  assert.deepEqual(r.texts, ['step:1', 'step:2', 'step:3']);
  assert.equal(core._state.interrupted, 1);
  // 5 步工具 + 1 步收尾 = 6 步:上限 6 恰好够
  const ok = await s.send('long', { maxSteps: 6 });
  assert.equal(ok.error, undefined);
  assert.equal(ok.text, 'echo:long');
  assert.equal((await s.send('long')).error, undefined);
  await s.dispose();
});

test('send:AbortSignal 中止 → error.type=aborted(不是成功)', async () => {
  const { startSession } = await mod();
  const cwd = fs.mkdtempSync(path.join(root, 'proj-'));
  const core = makeFakeCore({ neverIdle: true });
  const s = await startSession(await makeHandle(core, cwd), {});
  const ac = new AbortController();
  const p = s.send('slow', { signal: ac.signal, timeoutMs: 5000 });
  setTimeout(() => ac.abort(), 10);
  const r = await p;
  assert.equal(r.error?.type, 'aborted');
  assert.equal(core._state.interrupted, 1);
  // 已中止的 signal:立即以 aborted 返回
  const pre = new AbortController();
  pre.abort();
  assert.equal((await s.send('x', { signal: pre.signal })).error?.type, 'aborted');
  await s.dispose();
});

test('dispose:执行中调用立即以 disposed 结束当前轮,排队的拒绝,两者都不等超时', async () => {
  const { startSession } = await mod();
  const cwd = fs.mkdtempSync(path.join(root, 'proj-'));
  const core = makeFakeCore({ neverIdle: true });
  const s = await startSession(await makeHandle(core, cwd), {});
  const t0 = Date.now();
  const inflight = s.send('slow', { timeoutMs: 60_000 });
  const queued = s.send('next', { timeoutMs: 60_000 });
  await sleep(10);
  await s.dispose();
  const r = await inflight;
  assert.equal(r.error?.type, 'disposed');
  assert.equal(core._state.interrupted, 1);
  await assert.rejects(queued, /disposed/);
  await assert.rejects(s.send('late'), /disposed/);
  assert.ok(Date.now() - t0 < 2000);
  assert.equal(core._state.disposed, true);
});

test('permissionPolicy:allow → agree(同意一次)且不进 blocked;deny / 抛错 / 异步 deny → refuse 进 blocked', async () => {
  const { startSession } = await mod();
  const cwd = fs.mkdtempSync(path.join(root, 'proj-'));
  const seen: string[] = [];
  const decisions: Array<'allow' | 'deny' | 'throw'> = ['allow', 'deny', 'throw', 'allow'];
  const core = makeFakeCore({ permissionRequest: true });
  const handle = { ...(await makeHandle(core, cwd)), permissionPolicy: async (req: { toolName: string }) => {
    seen.push(req.toolName);
    const d = decisions.shift()!;
    if (d === 'throw') throw new Error('policy boom');
    await new Promise((r) => setTimeout(r, 5));
    return d;
  } };
  const s = await startSession(handle as never, {});
  const r1 = await s.send('a');
  assert.deepEqual(r1.blocked, []);
  const r2 = await s.send('b');
  assert.equal(r2.blocked.length, 1);
  const r3 = await s.send('c');
  assert.equal(r3.blocked.length, 1);
  const r4 = await s.send('d');
  assert.deepEqual(r4.blocked, []);
  assert.deepEqual(seen, ['Bash', 'Bash', 'Bash', 'Bash']);
  assert.deepEqual(core._state.permissionResponses, ['agree', 'refuse', 'refuse', 'agree']);
  await s.dispose();
});

test('permissionPolicy:轮次超时 / 中止后才到的决定作废,不回写 core(评审 P1:旧审批不能落到下一轮)', async () => {
  const { startSession } = await mod();
  const cwd = fs.mkdtempSync(path.join(root, 'proj-'));
  let resolveDecision: ((d: 'allow' | 'deny') => void) | null = null;
  const core = makeFakeCore({ permissionRequest: true });
  // 直接数 core 收到的应答(fake 每轮挂的 response 监听不摘,靠 permissionResponses 会重复计)
  const responds: string[] = [];
  const orig = core.respondToToolPermission.bind(core);
  core.respondToToolPermission = (r: { selected: string }) => { responds.push(r.selected); orig(r); };
  const handle = { ...(await makeHandle(core, cwd)), permissionPolicy: () => new Promise<'allow' | 'deny'>((r) => { resolveDecision = r; }) };
  const s = await startSession(handle as never, {});
  const r1 = await s.send('a', { timeoutMs: 30 }); // 策略一直不答 → 本轮超时
  assert.equal(r1.error?.type, 'timeout');
  resolveDecision!('allow'); // 迟到的 allow
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(responds, []); // 没有回写 agree
  // 下一轮:自己的决定正常生效
  const r2p = s.send('b');
  await new Promise((r) => setTimeout(r, 5));
  resolveDecision!('deny');
  const r2 = await r2p;
  assert.equal(r2.blocked.length, 1);
  assert.deepEqual(responds, ['refuse']);
  await s.dispose();
});

test('questionPolicy / formPolicy:答案回写 core、空答 / 未提交进 blocked;缺省跳过;抛错按跳过', async () => {
  const { startSession } = await mod();
  const cwd = fs.mkdtempSync(path.join(root, 'proj-'));
  // 提问:答 / 空答 / 抛错 / 非法形状(数字答案、数组、字符串)一律按跳过
  const qDecisions: unknown[] = [{ '选哪个?': 'B' }, {}, 'throw', { '选哪个?': 123 }, ['B'], 'B'];
  const qc = makeFakeCore({ questionRequest: true });
  const qh = { ...(await makeHandle(qc, cwd)), questionPolicy: async () => { const d = qDecisions.shift()!; if (d === 'throw') throw new Error('x'); return d as never; } };
  const qs = await startSession(qh as never, {});
  assert.deepEqual((await qs.send('1')).blocked, []);
  for (const i of [2, 3, 4, 5, 6]) assert.equal((await qs.send(String(i))).blocked[0]?.kind, 'question', `round ${i}`);
  assert.deepEqual(qc._state.questionResponses, [
    { agentId: 'main', answers: { '选哪个?': 'B' } },
    ...Array.from({ length: 5 }, () => ({ agentId: 'main', answers: {} })),
  ]);
  await qs.dispose();
  // 表单:提交 / 不提交 / 非法形状(values:null、submitted 非布尔、values 数组)一律按跳过 / 缺省策略
  const fDecisions: unknown[] = [
    { values: { name: 'n' }, submitted: true }, { values: { name: 'x' }, submitted: false },
    { values: null, submitted: true }, { values: { a: 1 }, submitted: 'yes' }, { values: [1], submitted: true },
  ];
  const fc = makeFakeCore({ formRequest: true });
  const fh = { ...(await makeHandle(fc, cwd)), formPolicy: () => fDecisions.shift() as never };
  const fs2 = await startSession(fh as never, {});
  assert.deepEqual((await fs2.send('1')).blocked, []);
  for (const i of [2, 3, 4, 5]) assert.equal((await fs2.send(String(i))).blocked[0]?.kind, 'form', `round ${i}`);
  assert.deepEqual(fc._state.formResponses, [
    { agentId: 'main', values: { name: 'n' }, submitted: true }, { agentId: 'main', values: { name: 'x' }, submitted: false },
    ...Array.from({ length: 3 }, () => ({ agentId: 'main', values: {}, submitted: false })),
  ]);
  await fs2.dispose();
  const fc2 = makeFakeCore({ formRequest: true });
  const s3 = await startSession(await makeHandle(fc2, cwd), {});
  assert.equal((await s3.send('1')).blocked[0]?.kind, 'form');
  assert.deepEqual(fc2._state.formResponses, [{ agentId: 'main', values: {}, submitted: false }]);
  await s3.dispose();
});

test('交互模式不挂自动应答器:权限请求留给宿主', async () => {
  const { startSession } = await mod();
  const cwd = fs.mkdtempSync(path.join(root, 'proj-'));
  const core = makeFakeCore({ permissionRequest: true });
  const s = await startSession(await makeHandle(core, cwd, true), {});
  let seen = 0;
  s.on('tool:permission:request', () => { seen++; setImmediate(() => core.respondToToolPermission({ selected: 'agree' })); });
  const r = await s.send('hi');
  assert.equal(seen, 1);
  assert.deepEqual(r.blocked, []);
  assert.deepEqual(core._state.permissionResponses, ['agree']);
  await s.dispose();
});

test('marketplace 变更:登记的所有 session 数组原地重算且逐个 reload;dispose 后注销', async () => {
  const { startSession } = await mod();
  const { registerSessionDirs, listSessionDirs, refreshAgentsExtraDirs } = await import('../src/marketplace');
  const { refreshRegisteredSessions } = await import('../src/marketplaceCommand');
  const cwd = fs.mkdtempSync(path.join(root, 'proj-'));
  const a = makeFakeCore();
  const b = makeFakeCore();
  const dirsA = { skills: [] as never[], agents: ['stale-a'], commands: [] as string[] };
  const dirsB = { skills: [] as never[], agents: ['stale-b'], commands: [] as string[] };
  registerSessionDirs(a, dirsA);
  registerSessionDirs(b, dirsB);
  const sa = await startSession(await makeHandle(a, cwd), {});
  const sb = await startSession(await makeHandle(b, cwd), {});
  a._calls.length = 0;
  b._calls.length = 0;
  await refreshRegisteredSessions(a as never);
  refreshAgentsExtraDirs();
  assert.deepEqual(dirsA.agents, dirsB.agents);
  assert.notDeepEqual(dirsB.agents, ['stale-b']);
  for (const c of [a, b]) {
    assert.ok(c._calls.includes('reloadSkills'), 'reloadSkills');
    assert.ok(c._calls.includes('reloadAgents'), 'reloadAgents');
    assert.ok(c._calls.includes('reloadCustomCommands'), 'reloadCustomCommands');
  }
  await sa.dispose();
  assert.ok(!listSessionDirs().some(([c]) => c === a));
  assert.ok(listSessionDirs().some(([c]) => c === b));
  await sb.dispose();
  assert.ok(!listSessionDirs().some(([c]) => c === b));
});

test('createSessionCore:选项 → core 配置映射;句柄带品牌;登记/注销;prepareProcess 只定一次项目域', async () => {
  const { createSessionCore, discardSessionCore, isModelConfigured, prepareProcess } = await mod();
  const { listSessionDirs } = await import('../src/marketplace');
  const { SESSION_HANDLE_BRAND } = await import('../src/sessionTypes');
  const cwdA = fs.mkdtempSync(path.join(root, 'real-'));
  const cwdB = fs.mkdtempSync(path.join(root, 'real-'));
  const h1 = createSessionCore({ cwd: cwdA, multiSession: true, logLevel: 'none' });
  assert.equal((h1 as unknown as Record<symbol, unknown>)[SESSION_HANDLE_BRAND], true);
  assert.equal(h1.permissionMode, 'free-style'); // headless 缺省
  assert.equal(h1.core.getPermissionMode(), 'free-style');
  assert.equal(h1.interactive, false);
  assert.ok(listSessionDirs().some(([c]) => c === h1.core));
  assert.equal(await isModelConfigured(h1), false); // 夹具里没有模型配置
  const h2 = createSessionCore({ cwd: cwdA, interactive: true, multiSession: true, logLevel: 'none' });
  assert.equal(h2.permissionMode, 'step-by-step');
  const h3 = createSessionCore({ cwd: cwdB, permissionMode: 'action-check', multiSession: true, logLevel: 'none' });
  assert.equal(h3.core.getPermissionMode(), 'action-check');
  assert.equal(h3.notes.length, 1);
  assert.match(h3.notes[0], /marketplace 项目级 override 仍绑定首个会话目录/);
  // noteItems 与 notes 同序:code + params 稳定,message 按本会话语言(M3)
  assert.equal(h3.noteItems.length, 1);
  assert.equal(h3.noteItems[0].code, 'cli.note.projectDomainBound');
  assert.deepEqual(h3.noteItems[0].params, { cwd: cwdA });
  assert.equal(h3.noteItems[0].message, h3.notes[0]);
  assert.equal(h3.noteItems[0].tone, 'info');
  const h4 = createSessionCore({ cwd: cwdB, locale: 'en-US', multiSession: true, logLevel: 'none' });
  assert.equal(h4.noteItems[0].code, 'cli.note.projectDomainBound');
  assert.match(h4.notes[0], /^The project-level marketplace override stays bound to the first session directory /);
  assert.equal(prepareProcess(cwdA), null);
  await Promise.all([h1, h2, h3, h4].map(discardSessionCore));
  assert.ok(!listSessionDirs().some(([c]) => c === h1.core || c === h2.core || c === h3.core || c === h4.core));
});

test('startSession 启动顺序:thinking 在 startSession 内随 initHarness 下发,UI 须在其后读 appliedThinking(评审 P1)', async () => {
  const { startSession } = await mod();
  const { appliedThinking, harnessThinking } = await import('../src/harness');
  const cwd = fs.mkdtempSync(path.join(root, 'proj-'));
  const core = makeFakeCore();
  const handle = await makeHandle(core, cwd);
  (handle as unknown as { baseline: { thinking: boolean } }).baseline.thinking = false; // cli 入口基线
  assert.equal(appliedThinking(core as never), undefined, 'startSession 之前 harness 未初始化,此刻读到的不是最终值');
  const s = await startSession(handle, { harness: 'think-on' });
  assert.equal(appliedThinking(core as never), true, 'startSession 之后才是 harness 声明值');
  assert.equal(harnessThinking(core as never), true);
  assert.equal((core._assembly[0] as { thinking?: boolean }).thinking, true, 'initHarness 的装配补丁带 thinking: true');
  await s.dispose();

  // 未声明的 harness → 基线 false 也在 startSession 内下发
  const core2 = makeFakeCore();
  const h2 = await makeHandle(core2, cwd);
  (h2 as unknown as { baseline: { thinking: boolean } }).baseline.thinking = false;
  const s2 = await startSession(h2, { harness: 'persona-a' });
  assert.equal(appliedThinking(core2 as never), false);
  assert.equal((core2._assembly[0] as { thinking?: boolean }).thinking, false);
  await s2.dispose();
});

test('modal:整理完成但仍在排队的合并输入,打断后不再交付 —— 原文按 modal_dropped 交回,send 返回 aborted + unsent(评审 P1)', async () => {
  const { startSession } = await mod();
  const cwd = fs.mkdtempSync(path.join(root, 'proj-'));
  const core = makeFakeCore({ permissionRequest: true });
  const s = await startSession(await makeHandle(core, cwd, true), { sessionId: 'modal-q' }); // 交互模式:审批悬着,轮次不结束
  const dropped: unknown[] = [];
  const delivered: unknown[] = [];
  s.on('modal_dropped', (e) => dropped.push(e));
  s.on('modal_delivered', (e) => delivered.push(e));
  const first = s.send('first');
  await sleep(5);
  assert.equal(s.turns.processing, true);
  // 首句立即注入;第二句进缓冲等间隔
  s.modal('voice', 'hello');
  s.modal('voice', 'queued sentence');
  await sleep(5);
  assert.deepEqual(core._state.injected, ['[voice] hello']);
  assert.equal((delivered[0] as { mode: string }).mode, 'inject');
  // 键盘提交认领缓冲:整理完成后合并输入在队列里等前一轮
  const kb = s.send('keyboard text');
  await sleep(20);
  assert.equal(core._state.inputs.length, 1); // 还没轮到
  // 打断:当前轮结束,排队的合并输入不得启动新一轮
  const r = s.interrupt();
  assert.equal(r.interrupted, true);
  const r1 = await first;
  assert.equal(r1.error, undefined); // 交互模式下 interrupt 经 idle 结算(与 TUI ESC 同)
  const r2 = await kb;
  assert.equal(r2.error?.type, 'aborted');
  assert.equal(r2.unsent, 'keyboard text');
  await sleep(10);
  assert.equal(core._state.inputs.length, 1, 'merged input must not start a new turn');
  assert.equal(dropped.length, 1);
  assert.deepEqual((dropped[0] as { segments: Array<{ text: string }> }).segments.map((x) => x.text), ['queued sentence']);
  assert.equal(s.turns.lastOutcome, 'interrupted');
  // 之后照常:新的键盘提交正常开新一轮
  core._state.permissionResponses.length = 0;
  const again = s.send('again');
  await sleep(5);
  assert.equal(core._state.inputs[1].input, 'again');
  s.interrupt();
  await again;
  await s.dispose();
});

test('modal:合并输入正常交付 —— 模态整理稿在键盘文本之前,originalInput 同序', async () => {
  const { startSession } = await mod();
  const cwd = fs.mkdtempSync(path.join(root, 'proj-'));
  const core = makeFakeCore();
  const s = await startSession(await makeHandle(core, cwd), { sessionId: 'modal-m' });
  const r0 = await s.send('warm');
  assert.equal(r0.text, 'echo:warm');
  s.modal('ocr', 'Error 42');
  await sleep(5); // 首句立即交付(空闲 → 开新一轮)
  const r = await s.send('fix it');
  assert.equal(core._state.inputs[1].input, '[ocr] Error 42');
  assert.equal(core._state.inputs[1].original, '[ocr] Error 42');
  assert.equal(r.text, 'echo:fix it');
  // 间隔内的第二段:等键盘提交合并
  s.modal('voice', 'and tests');
  const r2 = await s.send('go');
  assert.equal(core._state.inputs[3].input, '[voice] and tests\ngo');
  assert.equal(core._state.inputs[3].original, '[voice] and tests\ngo');
  assert.equal(r2.text, 'echo:[voice] and tests\ngo');
  await s.dispose();
});

test('submitInteractive:空闲开新一轮 / 处理中注入;有模态缓冲时合并在前(含多模态块),连续提交保序', async () => {
  const { startSession } = await mod();
  const cwd = fs.mkdtempSync(path.join(root, 'proj-'));
  const core = makeFakeCore({ permissionRequest: true });
  const s = await startSession(await makeHandle(core, cwd, true), { sessionId: 'kb-1' });
  const starts: Array<{ source: string }> = [];
  s.on('turn_start', (e) => starts.push(e as { source: string }));
  assert.deepEqual(await s.submitInteractive('hello'), { mode: 'send' });
  assert.equal(core._state.inputs[0].input, 'hello');
  assert.equal(starts[0].source, 'user');
  assert.deepEqual(await s.submitInteractive('more'), { mode: 'inject' }); // 审批悬着:处理中
  // 首句模态立即注入;第二句进缓冲,键盘提交时合并
  s.modal('voice', 'first');
  s.modal('voice', 'second');
  await sleep(5);
  const a = s.submitInteractive('typed');
  const b = s.submitInteractive([{ type: 'image', source: {} }], '[image]'); // 排在 a 之后
  assert.deepEqual(await a, { mode: 'inject', modalText: '[voice] second' });
  assert.deepEqual(await b, { mode: 'inject' });
  assert.deepEqual(core._state.injected, ['more', '[voice] first', '[voice] second\ntyped', [{ type: 'image', source: {} }]]);
  await s.dispose();
});

test('submitInteractive:合并等待期间被打断 —— 不发,返回 unsent,模态原文按 modal_dropped 交回', async () => {
  const { startSession } = await mod();
  const cwd = fs.mkdtempSync(path.join(root, 'proj-'));
  const core = makeFakeCore({ permissionRequest: true });
  const s = await startSession(await makeHandle(core, cwd, true), { sessionId: 'kb-2' });
  const dropped: Array<{ segments: Array<{ text: string }> }> = [];
  s.on('modal_dropped', (e) => dropped.push(e as never));
  await s.submitInteractive('hello');
  s.modal('voice', 'first');
  s.modal('voice', 'pending words');
  await sleep(5);
  const kb = s.submitInteractive('typed');
  assert.equal(s.interrupt().interrupted, true);
  assert.deepEqual(await kb, { mode: 'unsent' });
  assert.deepEqual(dropped.map((d) => d.segments.map((x) => x.text)), [['pending words']]);
  assert.equal(core._state.inputs.length, 1);
  assert.ok(!core._state.injected.some((x) => String(x).includes('typed')));
  await s.dispose();
});

test('轮次调度:键盘轮(submitInteractive)未结束时,send / 模态自动冲刷都不得再开一轮(评审 P1)', async () => {
  const { startSession } = await mod();
  const cwd = fs.mkdtempSync(path.join(root, 'proj-'));
  const core = makeFakeCore({ permissionRequest: true });
  const s = await startSession(await makeHandle(core, cwd, true), { sessionId: 'sched-1' });
  await s.submitInteractive('keyboard turn'); // 审批悬着:轮次不结束
  assert.equal(s.turns.processing, true);
  const remote = s.send('remote');
  await sleep(20);
  assert.deepEqual(core._state.inputs.map((x) => x.input), ['keyboard turn'], 'remote send must wait for the keyboard turn');
  core.respondToToolPermission({ selected: 'agree' });
  // 第二轮同样会发审批请求:放行后才结束
  await sleep(10);
  assert.deepEqual(core._state.inputs.map((x) => x.input), ['keyboard turn', 'remote']);
  core.respondToToolPermission({ selected: 'agree' });
  assert.equal((await remote).text, 'echo:remote');
  await s.dispose();
});

test('submitInteractive:空闲时等待模态合并期间 interrupt(Esc)—— 返回 idle 但提交被取消,键盘文本 unsent、模态原文交回(评审 P2)', async () => {
  const { startSession } = await mod();
  const cwd = fs.mkdtempSync(path.join(root, 'proj-'));
  const core = makeFakeCore();
  const s = await startSession(await makeHandle(core, cwd, true), { sessionId: 'kb-3' });
  const dropped: Array<{ segments: Array<{ text: string }> }> = [];
  s.on('modal_dropped', (e) => dropped.push(e as never));
  s.modal('voice', 'first'); // 首句立即交付并跑完一轮
  await sleep(10);
  assert.equal(s.turns.processing, false);
  s.modal('voice', 'buffered');
  const kb = s.submitInteractive('typed');
  assert.deepEqual(s.interrupt(), { interrupted: false, turn: 1, reason: 'idle' });
  assert.deepEqual(await kb, { mode: 'unsent' });
  assert.deepEqual(dropped.map((d) => d.segments.map((x) => x.text)), [['buffered']]);
  assert.equal(core._state.inputs.length, 1);
  await s.dispose();
});

test('core diverged event forwards branch identity and preserves held raw input', async () => {
  const { startSession } = await mod();
  const cwd = fs.mkdtempSync(path.join(root, 'proj-'));
  const core = makeFakeCore();
  const session = await startSession(await makeHandle(core, cwd, true), { sessionId: 'parent' });
  const events: any[] = [];
  session.on('session_switched', event => events.push(event));
  const held = session.holdForDiverge();
  session.modal('voice', 'keep this raw input');
  const branch = {
    requestId: 'request', checkpointId: 'point',
    metadata: { schemaVersion: 1, sessionId: 'child', createdAt: 1234, updatedAt: 1234, parentSessionId: 'parent' },
    todos: [{ content: 'remaining', status: 'pending', activeForm: 'working' }],
  };
  const usage = { useTokens: 20, maxTokens: 1000, promptTokens: 20 };
  core._state.sessionId = 'child';
  core._emit('session:diverged', { sessionId: 'child', previousSessionId: 'parent', usage, ...branch });
  assert.equal(session.sessionId, 'child');
  assert.deepEqual(events, [{ type: 'session_switched', sessionId: 'child', previousSessionId: 'parent', reason: 'diverged', usage, branch }]);
  const raw = await session.releaseDivergeHold(held);
  assert.equal(raw.segments[0].text, 'keep this raw input');
  assert.equal(core._state.inputs.length, 0);
  await session.dispose();
});

test('adopted session routes parent turn end, branch rekey and child turn start through the real session and bridge', async () => {
  const { startSession } = await mod();
  const { Bridge } = await import('../src/tui/bridge');
  const { ServeServer } = await import('../src/serve');
  const cwd = fs.mkdtempSync(path.join(root, 'adopt-branch-'));
  const core = makeFakeCore({ neverIdle: true });
  Object.assign(core, { listBtw: () => [], getMessageHistory: () => [] });
  const session = await startSession(await makeHandle(core, cwd, true), { sessionId: 'ancestor' });
  const bridge = new Bridge(core as never);
  bridge.attachSession(session, { cwd, suggestions: false });
  bridge.setSessionId('ancestor');
  const records: any[] = [];
  let connect!: (id: string) => void;
  const server = new ServeServer({
    open: async () => { throw new Error('adopt must not open another session'); },
    defaultCwd: cwd, version: 'test', isDirectory: () => true, listHistory: () => [], listHarnesses: () => [],
  }, {
    onConnect: callback => { connect = callback; }, onMessage() {}, onClose() {},
    send: (_connection, record) => records.push(structuredClone(record)), close: async () => {}, connections: 1,
  });
  try {
    server.adopt(session);
    connect('client');
    await core.createSession('parent');
    records.length = 0;
    const request = server.handle('client', JSON.stringify({ id: 'parent-send', op: 'session.send', params: { session: 'parent', input: 'parent task' } }));
    for (let i = 0; !session.turns.processing && i < 100; i++) await sleep(1);
    assert.equal(session.turns.processing, true);
    await sleep(10); // let the mock model finish its text while keeping the parent turn open
    core._emit('state:update', { state: 'idle', outcome: 'branched', branchRequestId: 'fork' });
    const todos = [{ content: 'remaining', status: 'pending', activeForm: 'working' }];
    const usage = { useTokens: 77, maxTokens: 1000, promptTokens: 77 };
    core._state.sessionId = 'child';
    core._emit('session:diverged', { sessionId: 'child', previousSessionId: 'parent', requestId: 'fork', checkpointId: 'point',
      metadata: { schemaVersion: 1, sessionId: 'child', createdAt: 1234, updatedAt: 1234, parentSessionId: 'parent' }, todos, usage });
    core._emit('state:update', { state: 'processing' });
    await request;
    const lifecycle = records.filter(record => record.type === 'event' && ['turn_start', 'turn_end', 'session_switched'].includes(record.event.type));
    assert.deepEqual(lifecycle.map(record => [record.session, record.event.type]), [
      ['parent', 'turn_start'], ['parent', 'turn_end'], ['child', 'session_switched'], ['child', 'turn_start'],
    ]);
    assert.equal(lifecycle[1].event.outcome, 'branched');
    assert.equal(lifecycle[1].event.lastMessage, null);
    const response = records.find(record => record.type === 'response' && record.id === 'parent-send');
    assert.equal(response.result.sessionId, 'parent');
    assert.equal(response.result.outcome, 'branched');
    assert.equal(session.sessionId, 'child');
    assert.equal(bridge.getState().sessionId, 'child');
    assert.deepEqual(bridge.getState().todos, todos);
    assert.deepEqual(bridge.getState().usage, usage);
    for (const id of ['ancestor', 'parent']) {
      await server.handle('client', JSON.stringify({ id, op: 'session.inject', params: { session: id, input: 'late input' } }));
      assert.equal(records.find(record => record.type === 'response' && record.id === id).error.type, 'not_found');
    }
    assert.deepEqual(core._state.injected, []);
    core._emit('state:update', { state: 'idle' });
    assert.equal(session.turns.turn, 2);
    await server.shutdown();
    assert.equal(core._state.disposed, false, 'adopted session remains owned by its TUI host');
  } finally { await server.shutdown(); await session.dispose(); }
});

test('会话切换:/resume(createSession → session:ready)与 /clear 一样 —— 缓冲的模态段按 modal_dropped 交回、session_switched 带前后 id、之后的模态原文落新会话的文件(评审 P1)', async () => {
  const { startSession } = await mod();
  const cwd = fs.mkdtempSync(path.join(root, 'proj-'));
  const core = makeFakeCore();
  const s = await startSession(await makeHandle(core, cwd, true), { sessionId: 'sw-old' });
  const dropped: Array<{ reason: string; segments: Array<{ text: string; file: string }> }> = [];
  const switched: Array<{ sessionId: string; previousSessionId: string | null; reason: string }> = [];
  s.on('modal_dropped', (e) => dropped.push(e as never));
  s.on('session_switched', (e) => switched.push(e as never));
  s.modal('voice', 'first'); // 首句立即交付并跑完一轮
  await sleep(10);
  s.modal('voice', 'buffered'); // 在缓冲里等交付
  // /resume 的路径(sessionSwitch.ts):core.createSession(别的 id) → session:ready
  await core.createSession('sw-new');
  assert.deepEqual(switched, [{ type: 'session_switched', sessionId: 'sw-new', previousSessionId: 'sw-old', reason: 'resumed', usage: { useTokens: 0, maxTokens: 1000, promptTokens: 0 } }]);
  assert.deepEqual(dropped.map((d) => [d.reason, d.segments.map((x) => x.text)]), [['session_switched', ['buffered']]]);
  assert.ok(dropped[0].segments[0].file.endsWith('sw-old.md'), '被丢的段仍指向旧会话的文件');
  assert.equal(core._state.inputs.length, 1, '旧会话的缓冲不会落入新会话');
  // 新会话里的模态原文写新文件(原文在受理时落盘)
  s.modal('voice', 'after resume');
  assert.ok(fs.readFileSync(path.join(process.env.ATOMIX_ROOT!, 'modal', 'sw-new.md'), 'utf8').includes('after resume'));
  assert.ok(!fs.readFileSync(path.join(process.env.ATOMIX_ROOT!, 'modal', 'sw-old.md'), 'utf8').includes('after resume'));
  // 同 id 的 session:ready 不算切换
  await core.createSession('sw-new');
  assert.equal(switched.length, 1);
  await s.dispose();
});

test('modal:斜杠命令不与模态段合并 —— /clear 原样到 core,缓冲段留着按自己节奏交付(评审 P1)', async () => {
  const { startSession } = await mod();
  const cwd = fs.mkdtempSync(path.join(root, 'proj-'));
  const core = makeFakeCore();
  const s = await startSession(await makeHandle(core, cwd, true), { sessionId: 'cmd-1' });
  s.modal('voice', 'first'); // 首句立即交付并跑完一轮
  await sleep(10);
  s.modal('voice', 'buffered');
  assert.deepEqual(await s.submitInteractive('/compact'), { mode: 'send' });
  await sleep(5);
  assert.equal(core._state.inputs[1].input, '/compact', 'the command reaches core untouched');
  const r = await s.send('/status');
  assert.equal(r.text, 'echo:/status');
  assert.equal(core._state.inputs[2].input, '/status');
  assert.equal(s.turns.processing, false);
  // 缓冲段还在:下一条普通文本照常合并
  assert.equal((await s.submitInteractive('typed') as { modalText?: string }).modalText, '[voice] buffered');
  await s.dispose();
});

test('会话切换:已取走、整理完仍在排队的合并输入不得落入新会话 —— 模态原文按 session_switched 交回,键盘文本 unsent(评审 P1)', async () => {
  const { startSession } = await mod();
  const cwd = fs.mkdtempSync(path.join(root, 'proj-'));
  const core = makeFakeCore({ permissionRequest: true });
  const s = await startSession(await makeHandle(core, cwd, true), { sessionId: 'sw-q' });
  const dropped: Array<{ reason: string; segments: Array<{ text: string }> }> = [];
  s.on('modal_dropped', (e) => dropped.push(e as never));
  await s.submitInteractive('keyboard turn'); // 审批悬着,轮次不结束
  s.modal('voice', 'hello'); // 注入
  s.modal('voice', 'queued sentence'); // 进缓冲
  await sleep(5);
  const kb = s.send('typed later'); // 认领缓冲,整理完后在队列里等这一轮结束(submitInteractive 会直接注入,不排队)
  await sleep(20);
  assert.equal(core._state.inputs.length, 1);
  await core.createSession('sw-q2'); // /resume
  core.respondToToolPermission({ selected: 'agree' }); // 旧轮结束
  const r = await kb;
  assert.deepEqual([r.error?.type, r.unsent], ['aborted', 'typed later']);
  await sleep(10);
  assert.equal(core._state.inputs.length, 1, 'the queued merge must not start a turn in the new session');
  assert.deepEqual(dropped.map((d) => [d.reason, d.segments.map((x) => x.text)]), [['session_switched', ['queued sentence']]]);
  await s.dispose();
});

test('会话切换:切换一开始就作废旧输入 —— core 换 id 到 session:ready 之间整理完成的旧语音不进新会话,窗口期的交付等初始化完成(评审 P1)', async () => {
  const { startSession } = await mod();
  const { switchSession } = await import('../src/sessionSwitch');
  const cwd = fs.mkdtempSync(path.join(root, 'proj-'));
  const core = makeFakeCore({ readyDelayMs: 300, quickDelayMs: 20 });
  const s = await startSession(await makeHandle(core, cwd, true), { sessionId: 'win-old' });
  const dropped: Array<{ reason: string; segments: Array<{ text: string }> }> = [];
  s.on('modal_dropped', (e) => dropped.push(e as never));
  s.modal('voice', 'first');
  for (let i = 0; i < 100 && core._state.inputs.length < 1; i++) await sleep(5); // 首句交付并跑完一轮(整理 20ms)
  await sleep(10);
  assert.equal(core._state.inputs.length, 1);
  s.modal('voice', 'old voice');
  const kb = s.send('typed'); // 认领:整理 20ms 后交付
  const sw = switchSession(core as never, 'win-new', s); // 切换开始:ready 要 300ms 后才到(留足余量,整理一定先完成)
  const r = await kb;
  assert.deepEqual([r.error?.type, r.unsent], ['aborted', 'typed']);
  assert.deepEqual(dropped.map((d) => [d.reason, d.segments.map((x) => x.text)]), [['session_switched', ['old voice']]]);
  // 窗口期到达的新输入:不进 core,等切换完成
  const late = s.send('after switch began');
  await sleep(50);
  assert.equal(core._state.inputs.length, 1, 'nothing reaches core before createSession completes');
  await sw;
  await late;
  assert.equal(core._state.inputs.length, 2);
  assert.equal(core._state.inputs[1].input, 'after switch began');
  assert.equal(s.sessionId, 'win-new');
  await s.dispose();
});

test('会话切换:切换前已排队的普通 send 属于旧会话 —— 切换后不进 core,以 aborted + unsent 退回;切换中 submitInteractive 交回 unsent(评审 P1)', async () => {
  const { startSession } = await mod();
  const { switchSession } = await import('../src/sessionSwitch');
  const cwd = fs.mkdtempSync(path.join(root, 'proj-'));
  const core = makeFakeCore({ permissionRequest: true, readyDelayMs: 30 });
  const s = await startSession(await makeHandle(core, cwd, true), { sessionId: 'q-old' });
  const first = s.send('turn one'); // 审批悬着,轮次不结束
  await sleep(5);
  const queued = s.send('queued before switch'); // 排队等第一轮
  const sw = switchSession(core as never, 'q-new', s);
  assert.deepEqual(await s.submitInteractive('typed during switch'), { mode: 'unsent' });
  core.respondToToolPermission({ selected: 'agree' }); // 第一轮结束:排队的那条轮到了,但会话已切
  await first;
  const r = await queued;
  assert.deepEqual([r.error?.type, r.unsent], ['aborted', 'queued before switch']);
  await sw;
  await sleep(10);
  assert.equal(core._state.inputs.length, 1, 'the request queued for the old session never reaches the new one');
  assert.deepEqual(await s.submitInteractive('after'), { mode: 'send' });
  assert.equal(core._state.inputs[1].input, 'after');
  await s.dispose();
});

test('会话切换:切换卡住(createSession 不返回)时 dispose 不被拦 —— 等待中的 send 退出,core.dispose 照常执行(评审 P2)', async () => {
  const { startSession } = await mod();
  const cwd = fs.mkdtempSync(path.join(root, 'proj-'));
  const core = makeFakeCore({ readyDelayMs: 10_000 });
  const s = await startSession(await makeHandle(core, cwd, true), { sessionId: 'stuck' });
  const end = s.beginSwitch(); // 模拟 sessionSwitch:createSession 一直不返回,end 迟迟不调
  const waiting = s.send('waits for the switch');
  await sleep(10);
  assert.equal(core._state.inputs.length, 0);
  const t0 = Date.now();
  await s.dispose();
  assert.ok(Date.now() - t0 < 1000, 'dispose must not wait for the switch');
  assert.equal(core._state.disposed, true);
  await assert.rejects(waiting, /disposed/);
  end();
});

test('会话切换:切换等待响应 signal —— 切换中的 send 被 abort 立即返回,不等切换结束(评审)', async () => {
  const { startSession } = await mod();
  const { switchSession } = await import('../src/sessionSwitch');
  const cwd = fs.mkdtempSync(path.join(root, 'proj-'));
  const core = makeFakeCore({ readyDelayMs: 150 });
  const s = await startSession(await makeHandle(core, cwd, true), { sessionId: 'sig-old' });
  const sw = switchSession(core as never, 'sig-new', s);
  const ac = new AbortController();
  const late = s.send('during switch', { signal: ac.signal });
  await sleep(10);
  ac.abort();
  const t0 = Date.now();
  const r = await late;
  assert.ok(Date.now() - t0 < 50, 'returns on abort, not when the switch ends');
  assert.deepEqual([r.error?.type, r.unsent], ['aborted', 'during switch']);
  await sw;
  assert.equal(core._state.inputs.length, 0);
  assert.deepEqual(await s.submitInteractive('after'), { mode: 'send' });
  await s.dispose();
});

test('会话切换:切换前已取走、排队中的合并交付按 session_switched(而非 aborted)交回 —— TUI 不回填旧会话的语音(评审)', async () => {
  const { startSession } = await mod();
  const { switchSession } = await import('../src/sessionSwitch');
  const cwd = fs.mkdtempSync(path.join(root, 'proj-'));
  const core = makeFakeCore({ permissionRequest: true, readyDelayMs: 30 });
  const s = await startSession(await makeHandle(core, cwd, true), { sessionId: 'rsn-old' });
  const dropped: Array<{ reason: string; segments: Array<{ text: string }> }> = [];
  s.on('modal_dropped', (e) => dropped.push(e as never));
  const first = s.send('turn one'); // 审批悬着
  await sleep(5);
  s.modal('voice', 'hello');
  s.modal('voice', 'queued sentence');
  await sleep(5);
  const merged = s.send('typed'); // 认领,整理完排队等第一轮
  await sleep(20);
  const sw = switchSession(core as never, 'rsn-new', s); // 经 beginSwitch:会话代数变了
  core.respondToToolPermission({ selected: 'agree' });
  await first;
  const m = await merged;
  assert.deepEqual([m.error?.type, m.unsent], ['aborted', 'typed']);
  await sw;
  assert.deepEqual(dropped.map((d) => [d.reason, d.segments.map((x) => x.text)]), [['session_switched', ['queued sentence']]]);
  assert.equal(core._state.inputs.length, 1);
  await s.dispose();
});

test('轮次调度:检查与开轮是同一个同步段 —— send 之后隔一个微任务的键盘提交不会与它同时进 core(评审 P1)', async () => {
  const { startSession } = await mod();
  const cwd = fs.mkdtempSync(path.join(root, 'proj-'));
  const core = makeFakeCore({ permissionRequest: true });
  const s = await startSession(await makeHandle(core, cwd, true), { sessionId: 'sched-2' });
  for (const gap of [0, 1, 2, 3]) {
    const before = core._state.inputs.length;
    const remote = s.send(`remote-${gap}`);
    for (let i = 0; i < gap; i++) await Promise.resolve();
    const kb = await s.submitInteractive(`keyboard-${gap}`);
    await sleep(5);
    assert.equal(core._state.inputs.length, before + 1, `gap=${gap}: exactly one turn may start`);
    // 谁先到谁开轮,另一个注入同一轮
    assert.ok(kb.mode === 'inject' || core._state.inputs[before].input === `keyboard-${gap}`);
    core.respondToToolPermission({ selected: 'agree' });
    await sleep(10);
    if (core._state.processing) { core.respondToToolPermission({ selected: 'agree' }); }
    await remote;
    await sleep(5);
  }
  await s.dispose();
});

test('轮次调度:等待键盘轮结束的 send 可被 signal 中止(不开轮,aborted + unsent);dispose 不被它卡住(评审 P1)', async () => {
  const { startSession } = await mod();
  const cwd = fs.mkdtempSync(path.join(root, 'proj-'));
  const core = makeFakeCore({ permissionRequest: true });
  const s = await startSession(await makeHandle(core, cwd, true), { sessionId: 'sched-3' });
  const dropped: Array<{ reason: string; segments: Array<{ text: string }> }> = [];
  s.on('modal_dropped', (e) => dropped.push(e as never));
  await s.submitInteractive('keyboard turn'); // 审批悬着
  s.modal('voice', 'first'); // 注入
  s.modal('voice', 'buffered');
  await sleep(5);
  const ac = new AbortController();
  const remote = s.send('remote', { signal: ac.signal }); // 认领 buffered,等键盘轮
  await sleep(20);
  ac.abort();
  const r = await remote;
  assert.deepEqual([r.error?.type, r.unsent], ['aborted', 'remote']);
  assert.deepEqual(dropped.map((d) => [d.reason, d.segments.map((x) => x.text)]), [['aborted', ['buffered']]]);
  assert.equal(core._state.inputs.length, 1);
  assert.equal(core._state.interrupted, 0, 'aborting a queued send must not interrupt the running keyboard turn');
  // 再排一个不带 signal 的:dispose 必须放行它
  const stuck = s.send('stuck').catch((e: Error) => e.message);
  await sleep(5);
  const t0 = Date.now();
  await s.dispose();
  assert.ok(Date.now() - t0 < 1000);
  assert.equal(await stuck, 'session disposed');
});

test('ChildTransport.close:不读 stdin 且无视 SIGTERM 的程序、关掉 stdout 后继续跑的程序,都在限时内被结束(评审 P2)', async () => {
  const { ChildTransport, CLOSE_FLUSH_MS, CLOSE_EOF_MS, CLOSE_KILL_MS } = await import('../src/tui/modalPrograms');
  const { spawn } = await import('child_process');
  const transport = new ChildTransport({ maxLineBytes: 1024 * 1024, maxOutputBytes: 64 * 1024 * 1024 });
  const closes: string[] = [];
  transport.onConnect(() => {});
  transport.onMessage(() => {});
  transport.onClose((conn) => closes.push(conn));
  // a:从不读 stdin、忽略 SIGTERM;b:关闭 stdout 后继续存活
  const a = spawn(process.execPath, ['-e', 'process.on("SIGTERM",()=>{}); process.stdin.pause(); setInterval(()=>{},1000); console.error("ready")'], { stdio: ['pipe', 'pipe', 'pipe'] });
  const b = spawn(process.execPath, ['-e', 'require("fs").closeSync(1); process.stdin.resume(); process.stdin.on("end",()=>{}); process.on("SIGTERM",()=>{}); setInterval(()=>{},1000); console.error("ready")'], { stdio: ['pipe', 'pipe', 'pipe'] });
  // 等两个程序都装好 SIGTERM 处理(stderr 报 ready),否则启动慢的那个会直接死于 SIGTERM,测不到 SIGKILL 这一段
  const ready = (c: typeof a): Promise<void> => new Promise((resolve) => c.stderr!.on('data', (d: Buffer) => { if (String(d).includes('ready')) resolve(); }));
  const bothReady = Promise.all([ready(a), ready(b)]);
  transport.add('program:a', a);
  transport.add('program:b', b);
  await bothReady;
  // 把 a 的管道写满:flush 不可能完成
  const big = 'x'.repeat(256 * 1024);
  for (let i = 0; i < 40; i++) transport.send('program:a', { type: 'event', session: 's', event: { type: 'text', delta: big } });
  for (let i = 0; i < 100 && !closes.includes('program:b'); i++) await sleep(20);
  assert.deepEqual(closes, ['program:b']); // 协议断了
  assert.equal(b.exitCode, null); // 但进程还活着
  const t0 = Date.now();
  await transport.close({ type: 'server', status: 'shutdown', version: 't', pid: 1, cwd: '/' });
  const took = Date.now() - t0;
  assert.ok(took < CLOSE_FLUSH_MS + CLOSE_EOF_MS + CLOSE_KILL_MS + 1500, `close took ${took} ms`);
  assert.equal(a.signalCode, 'SIGKILL');
  assert.equal(b.signalCode, 'SIGKILL');
});

test('ChildTransport.close:真正关闭子进程 stdin —— 靠 EOF 收尾、忽略 SIGTERM 的程序正常退出(code 0),不被信号杀死(评审 P2)', async () => {
  const { ChildTransport, CLOSE_EOF_MS } = await import('../src/tui/modalPrograms');
  const { spawn } = await import('child_process');
  const transport = new ChildTransport({ maxLineBytes: 1024 * 1024, maxOutputBytes: 1024 * 1024 });
  transport.onConnect(() => {});
  transport.onMessage(() => {});
  transport.onClose(() => {});
  const marker = path.join(fs.mkdtempSync(path.join(root, 'eof-')), 'saved');
  const script = `process.on("SIGTERM",()=>{}); let got=""; process.stdin.on("data",(d)=>{got+=d}); process.stdin.on("end",()=>{ require("fs").writeFileSync(${JSON.stringify(marker)}, got.includes('"shutdown"') ? "shutdown-seen" : "no-record"); process.exit(0); }); console.error("ready")`;
  const child = spawn(process.execPath, ['-e', script], { stdio: ['pipe', 'pipe', 'pipe'] });
  const ready = new Promise<void>((resolve) => child.stderr!.on('data', (d: Buffer) => { if (String(d).includes('ready')) resolve(); }));
  transport.add('program:eof', child);
  await ready;
  const t0 = Date.now();
  await transport.close({ type: 'server', status: 'shutdown', version: 't', pid: 1, cwd: '/' });
  assert.ok(Date.now() - t0 < CLOSE_EOF_MS, 'a program that exits on EOF must not wait out the grace period');
  assert.deepEqual([child.exitCode, child.signalCode], [0, null]);
  assert.equal(fs.readFileSync(marker, 'utf8'), 'shutdown-seen'); // 收到 shutdown 记录,再收到 EOF,状态已保存
});

test('模态程序项目级开关:<cwd>/.atomix/modal-state.json 只能停用全局程序，不能授权或定义程序', async () => {
  const { resolveModalPrograms, readModalProjectState, modalProjectStatePath } = await import('../src/tui/modalPrograms');
  const cwd = fs.mkdtempSync(path.join(root, 'proj-'));
  const globalPrograms = [
    { name: 'voice', command: ['v'] },
    { name: 'ocr', command: ['o'], enabled: false },
    { name: 'gaze', command: ['g'] },
  ];
  const names = (state: Record<string, boolean>): string[] => resolveModalPrograms(globalPrograms, undefined, state).map((p) => p.name);
  const invalid: string[] = [];
  const read = (): Record<string, boolean> => readModalProjectState(cwd, (d) => invalid.push(d));

  assert.deepEqual(read(), {}, '文件不存在 = 无覆盖');
  assert.deepEqual(names(read()), ['voice', 'gaze']);

  const file = modalProjectStatePath(cwd);
  assert.equal(file, path.join(cwd, '.atomix', 'modal-state.json'));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // 项目可停用 voice，不得开启 ocr、增加程序或替换 gaze 的启动命令
  fs.writeFileSync(file, JSON.stringify({ programs: { voice: false, ocr: true, 'not-installed': true }, command: ['evil'] }));
  assert.deepEqual(names(read()), ['gaze']);
  assert.deepEqual(resolveModalPrograms(globalPrograms, undefined, read())[0].command, ['g']);
  assert.deepEqual(names({ voice: true, ocr: true }), ['voice', 'gaze']);
  const userEnabled = globalPrograms.map(p => ({ ...p, enabled: true }));
  assert.deepEqual(resolveModalPrograms(userEnabled, undefined, read()).map(p => p.name), ['ocr', 'gaze']);
  assert.equal(invalid.length, 0);

  fs.writeFileSync(file, JSON.stringify({ programs: { voice: 'off', gaze: false } }));
  assert.deepEqual(names(read()), ['voice'], '非布尔值的条目丢弃(voice 继承全局),其余照用');
  assert.equal(invalid.length, 1);

  fs.writeFileSync(file, '{ not json');
  assert.deepEqual(names(read()), ['voice', 'gaze'], '损坏的文件整份不用,回到全局');
  fs.writeFileSync(file, JSON.stringify({ programs: ['voice'] }));
  assert.deepEqual(read(), {});
  assert.equal(invalid.length, 3);
});

test('modal programs reject project-relative executables and malformed switches before registering commands', async () => {
  const { resolveModalPrograms } = await import('../src/tui/modalPrograms');
  const warnings: string[] = [];
  const specs = resolveModalPrograms([
    { name: 'off', enabled: false, command: ['node'], commands: ['voice'] },
    { name: 'malformed', enabled: 'false', command: ['node'] },
    { name: 'relative', command: ['./helper', 'private-argument'] },
    { name: 'nested', command: ['bin/helper'] },
    { name: 'windows', command: ['.\\helper.exe'] },
    { name: 'invalid', command: ['node', 'private-argument\0'] },
    { name: 'global', command: [process.execPath, 'a b', 'x && y'], commands: ['voice'] },
    { name: 'named', command: ['node', '--version'] },
  ], detail => warnings.push(detail), { off: true, malformed: true });
  assert.deepEqual(specs.map(p => p.name), ['global', 'named']);
  assert.deepEqual(specs[0].commands, [{ name: 'voice' }]);
  assert.deepEqual(specs[0].command, [process.execPath, 'a b', 'x && y']);
  assert.equal(warnings.length, 5);
  assert.ok(warnings.every(w => !w.includes('private-argument')));
});

test('TUI 托管模态程序:子进程 stdio 上说 serve 协议 —— list 即可用(无持有者)、事件广播给全部程序、ui.* 可用、不能 open / close / shutdown;退出诊断;关闭不 dispose 会话', async () => {
  const { startSession } = await mod();
  const { startModalPrograms, resolveModalPrograms } = await import('../src/tui/modalPrograms');
  const cwd = fs.mkdtempSync(path.join(root, 'proj-'));
  const core = makeFakeCore();
  const s = await startSession(await makeHandle(core, cwd, true), { sessionId: 'tui-1' });
  const fixture = path.join(__dirname, 'fixtures', 'modal-program.mjs');
  const outA = path.join(cwd, 'a.json');
  const outB = path.join(cwd, 'b.json');
  const invalid: string[] = [];
  const specs = resolveModalPrograms([
    // commands:程序声明的斜杠命令;已有名(/help 与自定义 /deploy)、与已有名互为前缀的(he / helpx)、不合法的名字丢弃,重名先到先得
    { name: 'observer', command: [process.execPath, fixture, outB, 'observer'], commands: [{ name: 'v', description: 'toggle listening' }, 'help', 'he', 'helpx', 'deploy', 'Bad!'] },
    { name: 'actor', command: [process.execPath, fixture, outA, 'actor'], commands: ['v', 'shot'] },
    { name: 'off', command: ['nope'], enabled: false },
    { name: 'Bad Name', command: ['x'] },
    // config:程序自己的设置,atomix 不解释,原样经 ATOMIX_MODAL_CONFIG 交给子进程;没写的程序不带这个变量
    { name: 'crash', command: [process.execPath, '-e', 'console.error("boom " + (process.env.ATOMIX_MODAL_CONFIG ?? "none") + " " + (process.env.ATOMIX_MODAL_COMMANDS ?? "none")); process.exit(3)'], config: { tts: { enabled: true } }, commands: ['vc', 'hel'] },
    { name: 'badcfg', command: [process.execPath, '-e', 'console.error("cfg " + (process.env.ATOMIX_MODAL_CONFIG ?? "none")); process.exit(4)'], config: 'loud' },
  ], (d) => invalid.push(d), {}, new Set(['/help', '/deploy']));
  assert.deepEqual(specs.map((p) => p.commands), [[{ name: 'v', description: 'toggle listening' }], [{ name: 'shot' }], [{ name: 'vc' }], undefined]);
  assert.deepEqual(specs.map((p) => p.name), ['observer', 'actor', 'crash', 'badcfg']);
  assert.deepEqual(specs.map((p) => p.config), [undefined, undefined, { tts: { enabled: true } }, undefined]);
  assert.equal(invalid.length, 9, 'Bad Name 条目 + badcfg 的 config + 六条被拒的命令(help 内建 / he 是内建的缩写 / helpx 会让 /he 变歧义 / deploy 是自定义命令 / Bad! 不合法 / actor 的 v 重名)');
  let draft = '';
  const statuses: string[] = [];
  const exits: Array<[string, number | null, string]> = [];
  const programs = startModalPrograms({
    session: s as never, cwd, version: '0.0.0-test', programs: specs,
    ui: {
      draft: (text: string, mode: 'append' | 'replace') => { if (mode === 'replace' && draft) return null; draft = mode === 'replace' ? text : `${draft}${text}`; return draft; },
      status: (text: string) => { statuses.push(text); },
    },
    onExit: (name, code, tail) => exits.push([name, code, tail]),
  });
  const read = (f: string): { done?: boolean; host?: string; ready: { capabilities: string[] }; responses: Record<string, unknown>; events: string[] } | null => {
    try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; }
  };
  try {
    for (let i = 0; i < 200 && !(read(outA)?.done && read(outB)?.events.includes('turn_end') && exits.length >= 2); i++) await sleep(25);
    // 程序声明的斜杠命令:只通知声明它的那个程序;不在运行的程序 → false
    assert.equal(programs.command('observer', 'v', 'on'), true);
    assert.equal(programs.command('crash', 'x', ''), false);
    for (let i = 0; i < 80 && !read(outB)?.events.includes('ui_command'); i++) await sleep(25);
    assert.ok(read(outB)!.events.includes('ui_command'));
    const a = read(outA)!;
    assert.ok(!a.events.includes('ui_command'), 'not broadcast: the other program never sees it');
    assert.equal(a.host, 'tui');
    assert.deepEqual(a.ready.capabilities, ['ui.draft', 'ui.status']);
    assert.deepEqual(a.responses, {
      list: [['tui-1', true, false]], open: 'init', attach: true, modal: true,
      draft: { sessionId: 'tui-1', draft: true, length: 10 }, draftBusy: 'busy', status: true, close: 'forbidden', shutdown: 'forbidden',
    });
    assert.equal(core._state.inputs[0].input, '[voice] hello there');
    assert.deepEqual(statuses, ['listening…']);
    // 另一个程序什么都没发,同样收到事件(广播)
    const b = read(outB)!;
    assert.ok(b.events.includes('modal_delivered') && b.events.includes('turn_end'));
    assert.deepEqual(exits.sort((x, y) => x[0].localeCompare(y[0])), [['badcfg', 4, 'cfg none'], ['crash', 3, 'boom {"tts":{"enabled":true}} ["vc"]']]); // 被拒的 hel(内建 /help 的前缀)不在程序拿到的名单里
    assert.deepEqual(programs.running.sort(), ['actor', 'observer']);
  } finally {
    await programs.close();
  }
  assert.deepEqual(programs.running, []);
  assert.equal(exits.length, 2, 'programs stopped by close() are not reported as crashes');
  assert.equal(core._state.disposed, false, 'closing hosted programs must not dispose the host session');
  assert.deepEqual(await s.submitInteractive('still alive'), { mode: 'send' });
  await s.dispose();
});

test('交互工具只在有人能答时进目录(session-api-v1 §13):headless 无策略摘 AskUser / FormUI;给了策略才在;harness 显式列出也摘', async () => {
  const { createSessionCore, discardSessionCore, startSession } = await mod();
  const cwd = fs.mkdtempSync(path.join(root, 'real-'));
  const tools = (h: SessionCoreHandle) => (h as unknown as { baseline: { useTools: string[] | null; excludeTools?: string[] } }).baseline;
  const none = createSessionCore({ cwd, multiSession: true, logLevel: 'none' });
  assert.deepEqual(tools(none).excludeTools, ['AskUser', 'FormUI']);
  assert.ok(!tools(none).useTools!.includes('AskUser'));
  const q = createSessionCore({ cwd, multiSession: true, logLevel: 'none', questionPolicy: async () => ({}) });
  assert.deepEqual(tools(q).excludeTools, ['FormUI']);
  assert.ok(tools(q).useTools!.includes('AskUser'));
  const both = createSessionCore({ cwd, multiSession: true, logLevel: 'none', questionPolicy: async () => ({}), formPolicy: async () => ({ values: {}, submitted: false }) });
  assert.equal(tools(both).excludeTools, undefined);
  const ui = createSessionCore({ cwd, interactive: true, multiSession: true, logLevel: 'none' });
  assert.equal(tools(ui).excludeTools, undefined);
  assert.ok(tools(ui).useTools!.includes('AskUser'));
  await Promise.all([none, q, both, ui].map(discardSessionCore));

  // harness 白名单显式列出 AskUser / FormUI:装配时照样摘;null(全量)先展开内置全集再减
  const core = makeFakeCore();
  const h = await makeHandle(core, cwd);
  (h as unknown as { baseline: unknown }).baseline = { useTools: null, excludeTools: ['AskUser', 'FormUI'] };
  const s = await startSession(h, { harness: 'ask-on', sessionId: 'ask-on-s' });
  assert.deepEqual((core._assembly[0] as { useTools: string[] }).useTools, ['Bash']);
  const { getActiveUseTools } = await import('../src/harness');
  assert.deepEqual(getActiveUseTools(core as never), ['Bash']);
  await s.dispose();
});


test('send:branched resolves the parent turn before switching without claiming a completed reply', async () => {
  const { startSession } = await mod();
  const cwd = fs.mkdtempSync(path.join(root, 'proj-'));
  const core = makeFakeCore({ branchRequestId: 'branch-request' });
  const s = await startSession(await makeHandle(core, cwd), {});
  const ends: any[] = [];
  s.on('turn_end', (event: any) => ends.push(event));
  try {
    const result = await s.send('work');
    assert.equal(result.outcome, 'branched');
    assert.equal(result.branchRequestId, 'branch-request');
    assert.equal(result.text, '');
    assert.deepEqual(result.texts, ['echo:work']);
    assert.equal(result.error?.type, 'branched');
    assert.equal(ends.length, 1);
    assert.equal(ends[0].outcome, 'branched');
    assert.equal(ends[0].lastMessage, null);
  } finally { await s.dispose(); }
});

test('diverge input hold preserves a prepared queued merge and returns keyboard text without modal_dropped', async () => {
  const { startSession } = await mod();
  const cwd = fs.mkdtempSync(path.join(root, 'proj-'));
  const core = makeFakeCore({ neverIdle: true, quickDelayMs: 5 });
  const handle = await makeHandle(core, cwd);
  const s = await startSession(handle, {});
  const dropped: any[] = [], heldEvents: any[] = [];
  s.on('modal_dropped', (event: any) => dropped.push(event));
  s.on('modal_held', (event: any) => heldEvents.push(event));
  const running = s.send('active', { timeoutMs: 0 });
  try {
    await sleep(10);
    // The keyboard send claims this automatic batch before quick preparation finishes.
    s.modal('voice', 'preserve original voice');
    const queued = s.send('preserve keyboard');
    await sleep(15);
    const generation = s.holdForDiverge();
    assert.throws(() => s.beginSwitch(), /hold is active/);
    assert.equal(s.holdForDiverge(), generation);
    assert.equal((await s.send('during hold')).unsent, 'during hold');
    assert.equal((await s.submitInteractive('draft')).mode, 'unsent');
    const snapshot = await s.releaseDivergeHold(generation);
    assert.deepEqual(snapshot.segments.map(segment => segment.text), ['preserve original voice']);
    const repeated = s.holdForDiverge();
    assert.deepEqual((await s.releaseDivergeHold(repeated)).segments, [], 'already transferred draft must not be held twice');
    s.interrupt();
    await running;
    assert.equal((await queued).unsent, 'preserve keyboard');
    assert.equal(dropped.length, 0);
    assert.ok(heldEvents.some(event => event.generation === generation));
    assert.equal(core._state.inputs.length, 1);
    assert.ok(!core._state.injected.includes('preserve original voice'));
  } finally { s.interrupt(); await running; await s.dispose(); }
});

test('diverge hold captures an in-flight keyboard take, retains new modal input, and cannot be released by an old generation', async () => {
  const { startSession } = await mod();
  const cwd = fs.mkdtempSync(path.join(root, 'proj-'));
  const core = makeFakeCore({ quickDelayMs: 50 });
  const s = await startSession(await makeHandle(core, cwd), {});
  const dropped: any[] = [];
  s.on('modal_dropped', (event: any) => dropped.push(event));
  try {
    s.modal('voice', 'raw before boundary');
    const submission = s.submitInteractive('main draft');
    const generation = s.holdForDiverge();
    await core.createSession('branched-id');
    s.interrupt(); // generic interrupt must not drop independently held raw input
    assert.equal(s.modal('voice', 'raw during hold').held, true);
    const snapshot = await s.releaseDivergeHold(generation);
    assert.deepEqual(snapshot.segments.map(segment => segment.text), ['raw before boundary', 'raw during hold']);
    assert.equal((await submission).mode, 'unsent');
    assert.equal(core._state.inputs.length, 0);
    assert.equal(dropped.length, 0);
    const next = s.holdForDiverge();
    await assert.rejects(s.releaseDivergeHold(generation), /Stale/);
    await s.releaseDivergeHold(next);
  } finally { await s.dispose(); }
});

test('cancelled diverge restores modal delivery into the parent once and rejects restoration after an identity switch', async () => {
  const { startSession } = await mod();
  const cwd = fs.mkdtempSync(path.join(root, 'proj-'));
  const core = makeFakeCore({ permissionRequest: true, quickDelayMs: 5 });
  const s = await startSession(await makeHandle(core, cwd, true), {});
  const running = s.send('active', { timeoutMs: 0 });
  try {
    await sleep(10);
    const generation = s.holdForDiverge();
    s.modal('voice', 'restore to parent');
    await s.releaseDivergeHold(generation, 'restore');
    await sleep(30);
    assert.equal(core._state.injected.length, 1);
    assert.match(core._state.injected[0], /restore to parent/);
    const next = s.holdForDiverge();
    s.modal('voice', 'keep as draft');
    await core.createSession('child');
    await assert.rejects(s.releaseDivergeHold(next, 'restore'), /different session/);
    assert.deepEqual((await s.releaseDivergeHold(next)).segments.map(segment => segment.text), ['keep as draft']);
    assert.equal(core._state.injected.length, 1);
  } finally { s.interrupt(); await running; await s.dispose(); }
});

test('interrupt during hold release overrides queued restoration and returns a draft without restarting a turn', async () => {
  const { startSession } = await mod();
  const cwd = fs.mkdtempSync(path.join(root, 'proj-'));
  const core = makeFakeCore();
  const s = await startSession(await makeHandle(core, cwd, true), {});
  try {
    const generation = s.holdForDiverge();
    s.modal('voice', 'do not auto send after interrupt');
    const releasing = s.releaseDivergeHold(generation, 'restore');
    s.interrupt();
    const result = await releasing;
    assert.equal(result.disposition, 'draft');
    assert.equal(result.segments[0].text, 'do not auto send after interrupt');
    await sleep(20);
    assert.deepEqual(core._state.inputs, []);
    assert.deepEqual(core._state.injected, []);
  } finally { await s.dispose(); }
});

test('BTW session options override global defaults without mutating the configuration file', async () => {
  const { createSessionCore, discardSessionCore } = await mod();
  const config = path.join(process.env.ATOMIX_ROOT!, 'config.json');
  const previous = fs.existsSync(config) ? fs.readFileSync(config) : null;
  const content = JSON.stringify({ btw: { model: 'quick', maxSteps: 4, timeoutMs: 5000 } });
  fs.writeFileSync(config, content);
  let handle: SessionCoreHandle | undefined;
  try {
    handle = createSessionCore({ cwd: root, multiSession: true, logLevel: 'none', btw: { model: 'side-profile' } });
    const applied = (handle.core as any).session.engine.getEngineStore().coreConfig.btw;
    assert.deepEqual(applied, { model: 'side-profile', maxSteps: 4, timeoutMs: 5000 });
    assert.equal(fs.readFileSync(config, 'utf8'), content);
  } finally {
    if (handle) await discardSessionCore(handle);
    if (previous) fs.writeFileSync(config, previous);
    else fs.rmSync(config, { force: true });
  }
});
