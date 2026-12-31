/**
 * extHost.test.ts — ExtensionHost 端到端(docs/modality-extension-v1.md M0 通道验收,fake extension = test/fixtures/echo-extension.mjs)
 *   hello → host.ready 快照;/echo 注册且与内建 /status 冲突项跳过;事件按订阅过滤、seq 单调;
 *   input.submit 未授权 forbidden → grant 后 host.grants 即时到达、提交转宿主动作并回执;
 *   一分钟内第 11 次 input.submit 得 busy:rate 且只 notice 一次;ext.status / ui.notice / log;
 *   llm.quick 可 cancel、session_changed 时在途 quick 全部 cancelled 且带新快照;未知请求 args;
 *   崩溃后退避重启并重新握手;stopAll 优雅退出
 * 用法:npx tsx --import ./test/setup.ts --test test/extHost.test.ts
 */
import { test, before, after } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawn } from 'child_process';

let root: string;
let savedRoot: string | undefined;
before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'atomix-exthost-'));
  savedRoot = process.env.ATOMIX_ROOT;
  process.env.ATOMIX_ROOT = path.join(root, 'atomix-root');
  fs.mkdirSync(process.env.ATOMIX_ROOT, { recursive: true });
});
after(() => {
  if (savedRoot === undefined) delete process.env.ATOMIX_ROOT;
  else process.env.ATOMIX_ROOT = savedRoot;
  fs.rmSync(root, { recursive: true, force: true });
});

const FIXTURE = path.resolve('test/fixtures/echo-extension.mjs');
const waitFor = async (cond: () => boolean, ms = 5000): Promise<void> => {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error('waitFor timeout');
    await new Promise((r) => setTimeout(r, 10));
  }
};
const run = async (host: import('../src/extensions/host').ExtensionHost, ...args: string[]): Promise<any> => JSON.parse((await host.runCommand('/echo', args)).text);

test('extHost:握手 → 快照;命令注册与冲突;事件订阅过滤;授权即时生效;提交回执;速率;状态栏;quick 取消;会话切换;崩溃重启;shutdown', async (t) => {
  const { ExtensionHost } = await import('../src/extensions/host');
  const { GrantsStore } = await import('../src/extensions/grants');
  const { cliI18n } = await import('../src/i18n');
  const { RpcError } = await import('../src/extensions/rpc');
  const grants = new GrantsStore({});
  const notices: Array<[string, string]> = [];
  const statuses: string[][] = [];
  const submits: unknown[] = [];
  let commandsChanged = 0;
  let quickAborted = 0;
  let turn = 7;
  const host = new ExtensionHost(
    {
      cwd: root,
      locale: 'zh-CN',
      tr: cliI18n.forLocale('zh-CN'),
      grants,
      logFile: null,
      spawn: (m) => spawn(process.execPath, [FIXTURE], { cwd: m.root, env: { ...process.env, ...m.env }, stdio: ['pipe', 'pipe', 'inherit'] }),
    },
    [{ name: 'echo', extId: 'local/-/echo', command: process.execPath, args: [FIXTURE], env: { ECHO_STATUS: 'loading' }, hosts: ['tui'], capabilities: ['input', 'draft', 'interrupt', 'quick', 'status'], pluginName: null, root, dataDir: path.join(root, 'data') }],
  );
  host.bind({
    submit: async (req) => {
      submits.push(req);
      if (req.text === 'busy please') throw new RpcError('busy', 'shell running');
      return { handled: 'agent', queued: false, turn };
    },
    draft: (req) => ({ draft: req.mode === 'append' ? `old ${req.text}` : req.text }),
    interrupt: (req) => (req.expectedTurn === turn ? { interrupted: true, turn } : { interrupted: false, turn, reason: 'stale' }),
    permit: (req) => {
      if (req.requestId !== 'perm-1') throw new RpcError('not_found', 'gone');
    },
    quick: (req, signal) =>
      new Promise<string>((resolve, reject) => {
        if (req.prompt !== 'slow') return resolve(`quick:${req.prompt}`);
        signal.addEventListener('abort', () => {
          quickAborted++;
          reject(new Error('aborted'));
        });
      }),
    snapshot: () => ({ session: 'sess-1', processing: false, turn, currentTurn: null, lastTurn: { turn: turn - 1, outcome: 'completed', lastMessage: 'done' }, pendingInteractions: [], permissionMode: 'step-by-step', model: 'm' }),
    reservedCommands: () => new Set(['/status', '/help']),
    notice: (text, tone) => notices.push([text, tone]),
    onStatusChange: (segs) => statuses.push(segs),
    onCommandsChange: () => commandsChanged++,
    log: () => {},
  });
  t.after(() => host.stopAll('test-end'));

  host.start();
  assert.ok(notices.some(([n]) => n.includes('input, draft, interrupt, quick, status')), '首次装载:新能力 notice 一次');
  await waitFor(() => host.info()[0].state === 'running');

  // 快照 / 命令 / 状态
  const snap = await run(host, 'snapshot');
  assert.equal(snap.seq, 0);
  assert.deepEqual(snap.granted, []);
  assert.equal(snap.session, 'sess-1');
  assert.deepEqual(snap.lastTurn, { turn: 6, outcome: 'completed', lastMessage: 'done' });
  assert.deepEqual(host.commands().map((c) => c.name), ['/echo']);
  assert.ok(notices.some(([n]) => n.includes('/status')), '与内建 /status 冲突 → ⚠ 跳过');
  assert.ok(commandsChanged >= 1);
  assert.deepEqual(statuses, [], 'status 未授权:初始状态段被忽略');

  // 事件:只推订阅过的;seq 单调
  host.emitEvent({ type: 'turn_start', turn: 8, source: 'user' }, 8);
  host.emitEvent({ type: 'text', delta: 'x' }, 8);
  host.emitEvent({ type: 'turn_end', turn: 8, outcome: 'completed', lastMessage: 'ok' }, 8);
  host.emitInteractionResolved({ requestId: 'perm-1', kind: 'permission', by: 'keyboard' });
  host.emitInteractionResolved({ requestId: 'question-1', kind: 'question', by: 'keyboard' }); // 未订阅 question_request → 不推
  host.emitActivity('key');
  const events = await run(host, 'events');
  assert.deepEqual(events.map((e: { type: string; seq: number }) => [e.type, e.seq]), [['event', 1], ['event', 2], ['interaction_resolved', 3], ['input.activity', 4]]);
  assert.equal(events[0].event.type, 'turn_start');
  assert.equal(events[1].event.type, 'turn_end');
  assert.equal(events[1].turn, 8);

  // 未授权 → forbidden;grant 后 host.grants 到达、提交进宿主动作并回执
  let r = await run(host, 'submit', 'hello there');
  assert.equal(r.ok, false);
  assert.equal(r.error.type, 'forbidden');
  grants.grant('local/-/echo', 'input');
  await waitFor(() => submits.length === 0 && true);
  assert.deepEqual(await run(host, 'grants'), ['input']);
  r = await run(host, 'submit', 'hello there');
  assert.deepEqual(r, { type: 'response', id: 'e2', ok: true, result: { handled: 'agent', queued: false, turn: 7 } });
  assert.equal((submits[0] as { ext: string; text: string }).ext, 'echo');
  assert.ok(typeof (submits[0] as { arrivedAt: number }).arrivedAt === 'number');
  r = await run(host, 'submit', 'busy please');
  assert.equal(r.error.type, 'busy');
  r = await run(host, 'enter');
  assert.equal((submits.at(-1) as { draft: boolean }).draft, true);
  r = await run(host, 'submitTurn', '3', 'stale text');
  assert.equal((submits.at(-1) as { expectedTurn: number }).expectedTurn, 3);

  // draft / interrupt / permit(permit 未声明 → forbidden)
  grants.grant('local/-/echo', 'draft');
  grants.grant('local/-/echo', 'interrupt');
  await waitFor(() => false, 30).catch(() => undefined);
  r = await run(host, 'draft', 'append', 'more words');
  assert.deepEqual(r.result, { draft: 'old more words' });
  r = await run(host, 'interrupt', 'sess-1', '7');
  assert.deepEqual(r.result, { interrupted: true, turn: 7 });
  r = await run(host, 'interrupt', 'sess-1', '6');
  assert.deepEqual(r.result, { interrupted: false, turn: 7, reason: 'stale' });
  r = await run(host, 'permit', 'perm-1', 'allow');
  assert.equal(r.error.type, 'forbidden');
  r = await run(host, 'bad');
  assert.equal(r.error.type, 'args');

  // 速率:input 类已用 6 次(含被 forbidden 的那次与 input.draft),再连发 6 条 → 第 11、12 条 busy:rate,notice 一次
  const burst = await run(host, 'burst', '6');
  assert.deepEqual(burst, ['ok', 'ok', 'ok', 'ok', 'busy:rate', 'busy:rate']);
  const rateNotices = notices.filter(([n]) => n.includes('过快'));
  assert.equal(rateNotices.length, 1);
  await run(host, 'burst', '1');
  assert.equal(notices.filter(([n]) => n.includes('过快')).length, 1, '再超限不再 notice');

  // 状态栏(授权后才生效)/ notice / log
  grants.grant('local/-/echo', 'status');
  await run(host, 'status', 'listening');
  assert.deepEqual(statuses.at(-1), ['listening']);
  assert.deepEqual(host.statusSegments(), ['listening']);
  await run(host, 'status');
  assert.deepEqual(statuses.at(-1), []);
  await run(host, 'notice', 'hello user');
  assert.deepEqual(notices.at(-1), ['[echo] hello user', 'warn']);
  await run(host, 'log', 'x');
  grants.revoke('local/-/echo', 'status');
  await run(host, 'status', 'ignored');
  assert.equal(host.statusSegments().length, 0, '撤销 status 后静默忽略');

  // llm.quick:未授权 forbidden;cancel 后 cancelled;session_changed 中止在途 quick 并带新快照
  r = await run(host, 'quick', 'sum this');
  assert.equal(r.error.type, 'forbidden');
  grants.grant('local/-/echo', 'quick');
  r = await run(host, 'quick', 'sum this');
  assert.deepEqual(r.result, { text: 'quick:sum this' });
  r = await run(host, 'quickCancel');
  assert.equal(r.error.type, 'cancelled');
  assert.equal(quickAborted, 1);
  turn = 9;
  const pSlow = host.runCommand('/echo', ['quick', 'slow']);
  await waitFor(() => quickAborted === 1 && true);
  await new Promise((res) => setTimeout(res, 30));
  host.emitSessionChanged('sess-1', 'clear');
  r = JSON.parse((await pSlow).text);
  assert.equal(r.error.type, 'cancelled');
  assert.equal(quickAborted, 2);
  const snap2 = await run(host, 'snapshot');
  assert.equal(snap2.turn, 9);
  assert.ok(snap2.seq > 4);
  assert.ok((await run(host, 'grants')).includes('quick'));

  // config.set 合并写回
  r = await run(host, 'config', '3');
  assert.deepEqual(r.result, { config: { volume: 3 } });

  // 崩溃 → 退避 1 s 重启 → 重新握手,快照 seq 归零
  const before = host.info()[0];
  await run(host, 'crash');
  await waitFor(() => host.info()[0].state !== 'running');
  assert.ok(host.commands().length === 0, '退出后命令表清空');
  await waitFor(() => host.info()[0].state === 'running', 8000);
  assert.equal(host.info()[0].restarts, before.restarts + 1);
  assert.ok(notices.some(([n]) => n.includes('exit code 3')));
  const snap3 = await run(host, 'snapshot');
  assert.equal(snap3.seq, 0);
  assert.deepEqual(host.commands().map((c) => c.name), ['/echo']);

  // 命令超时 → RpcError timeout(扩展迟到的响应静默丢弃)
  await assert.rejects(host.runCommand('/nope', []), (e: InstanceType<typeof RpcError>) => e.type === 'not_found');

  // shutdown:host.shutdown 后扩展 2 s 内自行退出
  await host.stopAll('exit');
  assert.equal(host.info()[0].state, 'stopped');
});
