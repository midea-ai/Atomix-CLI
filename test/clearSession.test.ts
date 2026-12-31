/**
 * /clear 换 id(docs/session-api-v1.md §10):真实 atomix-core(multiSession,ATOMIX_ROOT 指向夹具,不跑 LLM)。
 * 断言:清空后 sessionId 变化、session:cleared 顺序在 idle 之前、旧会话历史文件一个字节都不动、
 * 之后 session.sessionId 实时值 = 新 id 而 ready.sessionId 保持原值。
 */
import { test, before, after } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

let root: string;
let savedRoot: string | undefined;
before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'atomix-clear-'));
  savedRoot = process.env.ATOMIX_ROOT;
  process.env.ATOMIX_ROOT = path.join(root, 'atomix-root');
  fs.mkdirSync(process.env.ATOMIX_ROOT, { recursive: true });
});
after(() => {
  if (savedRoot === undefined) delete process.env.ATOMIX_ROOT;
  else process.env.ATOMIX_ROOT = savedRoot;
  fs.rmSync(root, { recursive: true, force: true });
});

test('/clear:换新 sessionId,旧会话历史文件原样保留,事件序 cleared → idle', async () => {
  const { createSessionCore, startSession, discardSessionCore } = await import('../src/session');
  const { getProjectHistoryDir } = await import('atomix-core');
  const cwd = fs.mkdtempSync(path.join(root, 'proj-'));
  // 预置一份旧会话历史(resume 它),内容随后必须原样保留
  const dir = getProjectHistoryDir(cwd);
  fs.mkdirSync(dir, { recursive: true });
  const oldFile = path.join(dir, '2026-09-08_old-sess.json');
  const oldBody = JSON.stringify({ messages: [{ type: 'user', message: { role: 'user', content: [{ type: 'text', text: '旧对话' }] } }], todos: [] }, null, 2);
  fs.writeFileSync(oldFile, oldBody);
  const handle = createSessionCore({ cwd, multiSession: true, logLevel: 'none' });
  const session = await startSession(handle, { sessionId: 'old-sess' });
  try {
    assert.equal(session.sessionId, 'old-sess');
    assert.equal(session.ready.historyLoaded, true);
    assert.equal(fs.readFileSync(oldFile, 'utf8'), oldBody, '恢复本身不重写旧历史或更新排序时间');
    const seq: string[] = [];
    let cleared: { sessionId: string; previousSessionId: string | null; usage: { useTokens: number } } | undefined;
    session.on<{ sessionId: string; previousSessionId: string | null; usage: { useTokens: number } }>('session:cleared', (d) => { cleared = d; seq.push('cleared'); });
    session.on<{ state: string }>('state:update', (d) => seq.push(d.state));
    const r = await session.send('/clear', { timeoutMs: 5000 });
    assert.equal(r.error, undefined, JSON.stringify(r));
    assert.ok(cleared, '应收到 session:cleared');
    assert.equal(cleared!.previousSessionId, 'old-sess');
    assert.notEqual(cleared!.sessionId, 'old-sess');
    assert.equal(cleared!.usage.useTokens, 0);
    assert.equal(session.sessionId, cleared!.sessionId, '实时 sessionId = 新 id');
    assert.equal(session.ready.sessionId, 'old-sess', 'ready 保持打开时的原值');
    assert.equal(session.core.getCurrentSessionId(), cleared!.sessionId);
    const ci = seq.indexOf('cleared');
    assert.ok(ci >= 0 && seq.slice(ci + 1).includes('idle'), `cleared 在 idle 之前:${seq.join(',')}`);
    assert.equal(fs.readFileSync(oldFile, 'utf8'), oldBody, '旧历史文件不能被覆盖');
    const newFile = fs.readdirSync(dir).find((f) => f.endsWith(`_${cleared!.sessionId}.json`));
    assert.ok(newFile, '新空会话落盘以保存真实创建时间');
    const newHistory = JSON.parse(fs.readFileSync(path.join(dir, newFile!), 'utf8'));
    assert.deepEqual(newHistory.messages, []);
    assert.deepEqual(newHistory.todos, []);
    assert.equal(newHistory.metadata.sessionId, cleared!.sessionId);
    assert.ok(Number.isFinite(newHistory.metadata.createdAt));
    assert.match(cleared!.sessionId, /^[0-9a-f-]{36}$/, '新 id 是完整 UUID');
  } finally {
    await session.dispose().catch(() => undefined);
    await discardSessionCore(handle).catch(() => undefined);
  }
});

test('/clear:宿主占用检查——被拒的候选 id 重新生成,提交的是首个未占用的', async () => {
  const { createSessionCore, startSession, discardSessionCore } = await import('../src/session');
  const cwd = fs.mkdtempSync(path.join(root, 'proj-'));
  const asked: string[] = [];
  const handle = createSessionCore({ cwd, multiSession: true, logLevel: 'none', isSessionIdTaken: (id) => { asked.push(id); return asked.length <= 2; } });
  const session = await startSession(handle, { sessionId: 'base-sess' });
  try {
    let cleared: { sessionId: string } | undefined;
    session.on<{ sessionId: string }>('session:cleared', (d) => { cleared = d; });
    const r = await session.send('/clear', { timeoutMs: 5000 });
    assert.equal(r.error, undefined, JSON.stringify(r));
    assert.ok(cleared);
    // 前两个候选被宿主拒绝;第三个候选提交前还会再问一次(登记后复查),所以回调至少 4 次且提交的 id 不在被拒集合里
    assert.ok(asked.length >= 4, `回调次数 ${asked.length}`);
    assert.ok(!asked.slice(0, 2).includes(cleared!.sessionId));
    assert.equal(asked[asked.length - 1], cleared!.sessionId, '提交前最后一次检查的就是提交的 id');
    assert.equal(session.sessionId, cleared!.sessionId);
  } finally {
    await session.dispose().catch(() => undefined);
    await discardSessionCore(handle).catch(() => undefined);
  }
});

test('/clear:准备期间本轮被中断 → 不换 id、不发 cleared,旧会话原样', async () => {
  const { createSessionCore, startSession, discardSessionCore } = await import('../src/session');
  const cwd = fs.mkdtempSync(path.join(root, 'proj-'));
  // 确定性中断点:占用检查回调在"生成候选 id 之后、等待日志登记之前"同步调用——在这里中断本轮,
  // 清空流程等待归来后必须发现已取消、释放候选句柄、保留原会话(setImmediate 之类的时序注入不可靠:
  // 整个准备 + 提交只要十几毫秒)
  let interrupts = 0;
  let coreRef: { interruptSession(): void } | null = null;
  const handle = createSessionCore({ cwd, multiSession: true, logLevel: 'none', isSessionIdTaken: () => { if (interrupts++ === 0) coreRef?.interruptSession(); return false; } });
  const session = await startSession(handle, { sessionId: 'keep-sess' });
  coreRef = session.core;
  try {
    let clearedCount = 0;
    session.on('session:cleared', () => { clearedCount++; });
    const r = await session.send('/clear', { timeoutMs: 5000 });
    assert.equal(r.error, undefined, JSON.stringify(r)); // 中断由 core 侧发 idle 结束本轮,send 本身不报错
    await new Promise((res) => setTimeout(res, 300)); // 给被取消的清空流程一个机会犯错
    assert.equal(interrupts, 1, '候选 id 只被问了一次:取消后不再复查、不再重试');
    assert.equal(clearedCount, 0);
    assert.equal(session.sessionId, 'keep-sess');
    assert.equal(session.core.getCurrentSessionId(), 'keep-sess');
    // 之后 /clear 照常
    const ok = await session.send('/clear', { timeoutMs: 5000 });
    assert.equal(ok.error, undefined);
    assert.equal(clearedCount, 1);
  } finally {
    await session.dispose().catch(() => undefined);
    await discardSessionCore(handle).catch(() => undefined);
  }
});

test('/clear 后新消息落到新 id 文件,旧 id 仍能恢复出原历史', async () => {
  const { createSessionCore, startSession, discardSessionCore } = await import('../src/session');
  const { switchSession } = await import('../src/sessionSwitch');
  const { getProjectHistoryDir } = await import('atomix-core');
  const cwd = fs.mkdtempSync(path.join(root, 'proj-'));
  const dir = getProjectHistoryDir(cwd);
  fs.mkdirSync(dir, { recursive: true });
  const oldFile = path.join(dir, '2026-09-08_hist-sess.json');
  const oldBody = JSON.stringify({ messages: [{ type: 'user', message: { role: 'user', content: [{ type: 'text', text: '旧对话第一句' }] } }], todos: [] }, null, 2);
  fs.writeFileSync(oldFile, oldBody);
  const handle = createSessionCore({ cwd, multiSession: true, logLevel: 'none' });
  const session = await startSession(handle, { sessionId: 'hist-sess' });
  try {
    let cleared: { sessionId: string } | undefined;
    session.on<{ sessionId: string }>('session:cleared', (d) => { cleared = d; });
    assert.equal((await session.send('/clear', { timeoutMs: 5000 })).error, undefined);
    assert.ok(cleared);
    const newId = cleared!.sessionId;
    // 夹具里没有模型:这条消息会以 session:error 结束,但用户消息已进历史并落盘——落的必须是新 id 的文件
    await session.send('清空后的新消息', { timeoutMs: 10000 });
    const files = fs.readdirSync(dir);
    const newFile = files.find((f) => f.endsWith(`_${newId}.json`));
    assert.ok(newFile, `新 id 应有历史文件:${files.join(',')}`);
    const newBody = JSON.parse(fs.readFileSync(path.join(dir, newFile!), 'utf8')) as { messages: Array<{ type: string }> };
    assert.ok(newBody.messages.length >= 1 && JSON.stringify(newBody).includes('清空后的新消息'));
    assert.equal(fs.readFileSync(oldFile, 'utf8'), oldBody, '旧文件一字不改');
    // 恢复旧会话:历史还是原来那一条
    const { ready } = await switchSession(session.core, 'hist-sess');
    assert.equal(ready.sessionId, 'hist-sess');
    assert.equal(ready.historyLoaded, true);
    const { loadReplay } = await import('../src/resume');
    assert.deepEqual(loadReplay(cwd, 'hist-sess').map((i) => i.text), ['旧对话第一句'], '旧历史仍是原来那一条');
  } finally {
    await session.dispose().catch(() => undefined);
    await discardSessionCore(handle).catch(() => undefined);
  }
});
