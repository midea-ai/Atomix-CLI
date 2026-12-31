/**
 * /resume、/clear 共用的会话切换（src/sessionSwitch.ts）。
 * 模拟 core 与真实 SemaEngine 同序：createSession 先 emit session:ready 再跑 SessionStart hook 再返回。
 * 关键断言：/clear 走 createSession()（新 sessionId），而不是 core 的 /clear 系统命令（同 id 清消息，
 * 旧对话会被 /resume 过滤、且被下一条消息覆盖）。
 */
import { test, before, after } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

let root: string;
let savedRoot: string | undefined;
before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'atomix-switch-'));
  savedRoot = process.env.ATOMIX_ROOT;
  process.env.ATOMIX_ROOT = path.join(root, 'atomix-root');
  fs.mkdirSync(process.env.ATOMIX_ROOT, { recursive: true });
});
after(() => {
  if (savedRoot === undefined) delete process.env.ATOMIX_ROOT;
  else process.env.ATOMIX_ROOT = savedRoot;
  fs.rmSync(root, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
type Listener = (d: unknown) => void;

function makeFakeCore(opts: { agentsError?: string | Error; noReady?: boolean; locale?: 'zh-CN' | 'en-US' } = {}) {
  const listeners = new Map<string, Set<Listener>>();
  const emit = (ev: string, d: unknown) => { for (const l of [...(listeners.get(ev) ?? [])]) l(d); };
  const calls: string[] = [];
  const state = { sessionId: 'old-id', processed: [] as string[], createDone: false };
  const core = {
    on(ev: string, l: Listener) { (listeners.get(ev) ?? listeners.set(ev, new Set()).get(ev)!).add(l); return core; },
    once(ev: string, l: Listener) { const w: Listener = (d) => { core.off(ev, w); l(d); }; return core.on(ev, w); },
    off(ev: string, l: Listener) { listeners.get(ev)?.delete(l); return core; },
    async createSession(id?: string) {
      calls.push(`createSession:${id ?? '<new>'}`);
      state.sessionId = id ?? 'generated-id';
      await sleep(1);
      if (!opts.noReady) {
        emit('session:ready', { workingDir: '/p', sessionId: state.sessionId, historyLoaded: !!id, usage: { useTokens: 7, maxTokens: 1000, promptTokens: 0 }, projectInputHistory: [] });
      }
      await sleep(3); // SessionStart hook 在 ready 之后跑
      state.createDone = true;
    },
    getCurrentSessionId: () => state.sessionId,
    getSkillsInfo: () => [] as Array<{ name: string }>,
    getAgentsInfo: () => [] as Array<{ name: string }>,
    reloadSkills() { calls.push('reloadSkills'); },
    reloadAgents() { calls.push('reloadAgents'); return opts.agentsError ? Promise.reject(typeof opts.agentsError === 'string' ? new Error(opts.agentsError) : opts.agentsError) : Promise.resolve(); },
    getLocale() { return opts.locale ?? 'zh-CN'; },
    processUserInput(input: string) { state.processed.push(input); },
    _calls: calls,
    _state: state,
  };
  return core;
}

async function mod() {
  return await import('../src/sessionSwitch');
}

test('switchSession()：无参 = 开新会话，等 createSession 完整返回，随后重应用启停名单', async () => {
  const { switchSession } = await mod();
  const core = makeFakeCore();
  const { ready, notes } = await switchSession(core as never);
  assert.equal(ready.sessionId, 'generated-id');
  assert.equal(ready.usage.useTokens, 7);
  assert.deepEqual(notes, []);
  assert.ok(core._state.createDone, 'SessionStart hook 跑完才返回');
  assert.equal(core._calls[0], 'createSession:<new>');
  assert.ok(core._calls.includes('reloadSkills') && core._calls.includes('reloadAgents'), 'createSession 后重应用 skill/agent 名单');
  // 绝不走 core 的 /clear 系统命令（那条路沿用旧 sessionId）
  assert.deepEqual(core._state.processed, []);
});

test('switchSession(id)：按 id 恢复', async () => {
  const { switchSession } = await mod();
  const core = makeFakeCore();
  const { ready } = await switchSession(core as never, 'abc123');
  assert.equal(ready.sessionId, 'abc123');
  assert.equal(ready.historyLoaded, true);
  assert.equal(core._calls[0], 'createSession:abc123');
});

test('switchSession：subagent 名单应用失败不吞，作为 note 返回', async () => {
  const { switchSession } = await mod();
  const core = makeFakeCore({ agentsError: 'boom' });
  const { ready, notes } = await switchSession(core as never);
  assert.equal(ready.sessionId, 'generated-id');
  assert.equal(notes.length, 1);
  assert.equal(notes[0].code, 'cli.note.agentsApplyFailed');
  assert.equal(notes[0].tone, 'warn');
  assert.match(notes[0].message, /boom/);
});

test('switchSession：createSession 返回但未收到 session:ready 则抛错', async () => {
  const { switchSession } = await mod();
  const core = makeFakeCore({ noReady: true });
  await assert.rejects(switchSession(core as never), /session:ready/);
});

test('switchSession:core 抛的 AtomixError 进 note 时是按会话语言渲染好的字符串,不是键名(评审)', async () => {
  const { switchSession } = await mod();
  const { AtomixError } = await import('atomix-core');
  const err = new AtomixError('model.notFound', { name: 'ghost[p]' });
  const zh = await switchSession(makeFakeCore({ agentsError: err, locale: 'zh-CN' }) as never);
  assert.equal(typeof zh.notes[0].params?.error, 'string');
  assert.match(zh.notes[0].message, /:模型不存在: ghost\[p\]$/);
  const en = await switchSession(makeFakeCore({ agentsError: err, locale: 'en-US' }) as never);
  assert.match(en.notes[0].message, /: Model does not exist: ghost\[p\]$/);
});
