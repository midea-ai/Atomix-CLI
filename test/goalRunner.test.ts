/**
 * goalRunner.test.ts — 目标模式调度(docs/goal-mode-v1.md §1 §2)
 *   参数解析(末 token 时限)、开始(摘工具 + 第一条消息)、三种判定、限时在 turn_end / 裁判返回后两处生效且不进提示词、
 *   过期结果丢弃(用户插话不退出)、stop / interrupt / failed / 切会话、工具恢复时机、解析宽容度
 * 用法:npx tsx --import ./test/setup.ts --test test/goalRunner.test.ts
 */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { GoalRunner, parseGoalArgs, parseVerdict, formatDuration, systemForGoal, firstMessage, LOG_AGENT_ID, MIN_LIMIT_MS, type GoalInfo } from '../src/goal/runner';

const user = (t: string): any => ({ type: 'user', uuid: t, message: { role: 'user', content: [{ type: 'text', text: t }] } });
const asst = (t: string): any => ({ type: 'assistant', uuid: `a-${t}`, durationMs: 0, message: { role: 'assistant', content: [{ type: 'text', text: t }] } });
const turnsOf = (n: number) => Array.from({ length: n }, (_, i) => [user(`q${i + 1}`), asst(`a${i + 1}`)]).flat();
const flush = () => new Promise((r) => setImmediate(r));

function setup(opts: { reply?: string | (() => string) } = {}) {
  const calls: any[] = [];
  const resolvers: Array<{ resolve: (s: string) => void; reject: (e: unknown) => void }> = [];
  const state = { turn: 1, processing: false, sessionId: 's1', now: 0, history: turnsOf(1) };
  const out = { sent: [] as string[], removed: 0, restored: 0, changes: [] as (GoalInfo | null)[], ended: [] as Array<[string, number, string | undefined]> };
  const runner = new GoalRunner(
    {
      history: () => state.history,
      quick: (o) => {
        calls.push(o);
        if (opts.reply !== undefined) return Promise.resolve(typeof opts.reply === 'function' ? opts.reply() : opts.reply);
        return new Promise<string>((resolve, reject) => resolvers.push({ resolve, reject }));
      },
      turns: () => ({ turn: state.turn, processing: state.processing }),
      sessionId: () => state.sessionId,
      cwd: '/repo',
      now: () => state.now,
      send: (text) => out.sent.push(text),
      removeTools: () => { out.removed += 1; },
      restoreTools: () => { out.restored += 1; },
    },
    {
      onChange: (info) => out.changes.push(info ? { ...info } : null),
      onEnded: (reason, info, detail) => out.ended.push([reason, info.rounds, detail]),
    },
  );
  return { runner, calls, resolvers, state, out };
}
const end = (turn: number, outcome: 'completed' | 'interrupted' | 'failed' | 'branched' = 'completed', last: string | null = 'reply') =>
  ({ type: 'turn_end', turn, outcome, lastMessage: last }) as const;

test('parseGoalArgs:末 token 是时限才剥离;单 token 时限当目标;最小 1 分钟;空 → null', () => {
  assert.deepEqual(parseGoalArgs(['fix', 'tests', '2h']), { goal: 'fix tests', limitMs: 2 * 3600_000 });
  assert.deepEqual(parseGoalArgs(['fix', 'tests', '1h30m']), { goal: 'fix tests', limitMs: 90 * 60_000 });
  assert.deepEqual(parseGoalArgs(['fix', 'tests', '30m']), { goal: 'fix tests', limitMs: 30 * 60_000 });
  assert.deepEqual(parseGoalArgs(['fix', 'tests']), { goal: 'fix tests', limitMs: null });
  assert.deepEqual(parseGoalArgs(['fix', '0m']), { goal: 'fix', limitMs: MIN_LIMIT_MS });
  assert.deepEqual(parseGoalArgs(['2h']), { goal: '2h', limitMs: null });
  assert.deepEqual(parseGoalArgs(['fix', 'tests', '2hours']), { goal: 'fix tests 2hours', limitMs: null });
  assert.equal(parseGoalArgs([]), null);
  assert.equal(parseGoalArgs(['', ' ']), null);
});

test('formatDuration / parseVerdict', () => {
  assert.equal(formatDuration(30_000), '<1m');
  assert.equal(formatDuration(12 * 60_000), '12m');
  assert.equal(formatDuration(60 * 60_000), '1h');
  assert.equal(formatDuration(72 * 60_000), '1h12m');
  assert.deepEqual(parseVerdict('<verdict>continue</verdict>\n<next>run the tests</next>'), { verdict: 'continue', next: 'run the tests' });
  assert.deepEqual(parseVerdict('<VERDICT> Done </VERDICT>'), { verdict: 'done', next: '' });
  assert.deepEqual(parseVerdict('<verdict>blocked</verdict><next>needs credentials'), { verdict: 'blocked', next: 'needs credentials' });
  assert.equal(parseVerdict('continue: run tests'), null);
  assert.equal(parseVerdict('<verdict>maybe</verdict>'), null);
});

test('开始:摘工具 → 第一条消息(前言 + 目标,不含时间);重复开始被拒', () => {
  const { runner, out } = setup();
  assert.equal(runner.start('fix the tests', 3600_000), true);
  assert.equal(out.removed, 1);
  assert.equal(out.sent.length, 1);
  assert.equal(out.sent[0], firstMessage('fix the tests'));
  assert.match(out.sent[0], /Goal: fix the tests$/);
  assert.doesNotMatch(out.sent[0], /3600|1h|limit|deadline/i);
  assert.equal(runner.start('other', null), false);
  assert.equal(out.removed, 1);
  assert.equal(out.changes[0]?.rounds, 1);
});

test('turn_end → 裁判请求(目标在 system,投影为块,goal 日志名;system 不含时间)', async () => {
  const { runner, calls, state } = setup();
  state.history = turnsOf(2);
  runner.start('fix the tests', 3600_000);
  runner.handle(end(1));
  await flush();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].system, systemForGoal('fix the tests'));
  assert.match(calls[0].system, /<goal>fix the tests<\/goal>/);
  assert.doesNotMatch(calls[0].system, /limit|remaining|deadline|minutes/i);
  assert.equal(calls[0].logAgentId, LOG_AGENT_ID);
  assert.deepEqual(calls[0].prompt, ['[turn 1]\nUser: q1\nAgent: a1', '[turn 2]\nUser: q2\nAgent: a2']);
});

test('continue → 发 <next> 并计一轮;done → 结束恢复工具;blocked → 结束带说明', async () => {
  const c = setup({ reply: '<verdict>continue</verdict><next>now run npm test</next>' });
  c.runner.start('g', null);
  c.runner.handle(end(1));
  await flush();
  assert.deepEqual(c.out.sent.slice(1), ['now run npm test']);
  assert.equal(c.runner.current?.rounds, 2);
  assert.equal(c.runner.current?.lastVerdict, 'continue');
  assert.equal(c.out.restored, 0);

  const d = setup({ reply: '<verdict>done</verdict><next></next>' });
  d.runner.start('g', null);
  d.runner.handle(end(1));
  await flush();
  assert.equal(d.runner.current, null);
  assert.equal(d.out.restored, 1);
  assert.deepEqual(d.out.ended, [['done', 1, undefined]]);
  assert.equal(d.out.changes.at(-1), null);

  const b = setup({ reply: '<verdict>blocked</verdict><next>which database?</next>' });
  b.runner.start('g', null);
  b.runner.handle(end(1));
  await flush();
  assert.deepEqual(b.out.ended, [['blocked', 1, 'which database?']]);
  assert.equal(b.out.restored, 1);
});

test('限时:turn_end 时已到 → 不进裁判直接 timeout;裁判返回后到点 → 不发下一轮', async () => {
  const a = setup({ reply: '<verdict>continue</verdict><next>go on</next>' });
  a.runner.start('g', 10 * 60_000);
  a.state.now = 10 * 60_000;
  a.runner.handle(end(1));
  await flush();
  assert.equal(a.calls.length, 0);
  assert.deepEqual(a.out.ended, [['timeout', 1, undefined]]);
  assert.equal(a.out.sent.length, 1);
  assert.equal(a.out.restored, 1);

  const b = setup();
  b.runner.start('g', 10 * 60_000);
  b.state.now = 9 * 60_000;
  b.runner.handle(end(1));
  await flush();
  assert.equal(b.calls.length, 1);
  b.state.now = 11 * 60_000;
  b.resolvers[0].resolve('<verdict>continue</verdict><next>go on</next>');
  await flush();
  assert.deepEqual(b.out.ended, [['timeout', 1, 'go on']]); // 裁判写好的 <next> 不发出,作为 detail 交出去(回填建议槽)
  assert.equal(b.out.sent.length, 1);

  // 不限时:同样的时间推进不结束
  const c = setup({ reply: '<verdict>continue</verdict><next>go on</next>' });
  c.runner.start('g', null);
  c.state.now = 99 * 3600_000;
  c.runner.handle(end(1));
  await flush();
  assert.equal(c.runner.current?.rounds, 2);
});

test('用户插话不退出:裁判在途时开了新一轮 → 结果丢弃,goal 继续,下一次 turn_end 再判', async () => {
  const { runner, calls, resolvers, state, out } = setup();
  runner.start('g', null);
  runner.handle(end(1));
  await flush();
  assert.equal(calls.length, 1);
  // 用户开了第 2 轮(turn_start 取消在途裁判);即便结果回来也不采用
  state.turn = 2;
  state.processing = true;
  runner.handle({ type: 'turn_start', turn: 2, source: 'user' });
  resolvers[0].resolve('<verdict>done</verdict>');
  await flush();
  assert.equal(runner.current !== null, true);
  assert.equal(out.ended.length, 0);
  // 第 2 轮结束 → 再判
  state.processing = false;
  runner.handle(end(2));
  await flush();
  assert.equal(calls.length, 2);
  // 迟到结果:轮号对但 core 又在处理中 → 丢弃
  state.processing = true;
  resolvers[1].resolve('<verdict>continue</verdict><next>x</next>');
  await flush();
  assert.equal(out.sent.length, 1);
  assert.equal(runner.current?.rounds, 1);
});

test('stop:空闲立即结束;处理中等 turn_end;interrupt 立即结束;打断 / 失败的轮次结束 goal;空轮跳过', async () => {
  const a = setup();
  a.runner.start('g', null);
  assert.equal(a.runner.stop(), true);
  assert.deepEqual(a.out.ended, [['stopped', 1, undefined]]);
  assert.equal(a.runner.stop(), false);

  const b = setup();
  b.runner.start('g', null);
  b.state.processing = true;
  assert.equal(b.runner.stop(), true);
  assert.equal(b.runner.current?.stopRequested, true);
  assert.equal(b.out.ended.length, 0);
  b.state.processing = false;
  b.runner.handle(end(1));
  await flush();
  assert.deepEqual(b.out.ended, [['stopped', 1, undefined]]);
  assert.equal(b.calls.length, 0);

  const c = setup();
  c.runner.start('g', null);
  c.runner.handle(end(1));
  await flush();
  c.runner.interrupt();
  assert.deepEqual(c.out.ended, [['interrupted', 1, undefined]]);
  c.resolvers[0].resolve('<verdict>continue</verdict><next>x</next>');
  await flush();
  assert.equal(c.out.sent.length, 1);

  for (const [outcome, reason] of [['interrupted', 'interrupted'], ['failed', 'failed']] as const) {
    const d = setup();
    d.runner.start('g', null);
    d.runner.handle(end(1, outcome));
    assert.deepEqual(d.out.ended, [[reason, 1, undefined]]);
    assert.equal(d.out.restored, 1);
  }

  const e = setup();
  e.runner.start('g', null);
  e.runner.handle(end(1, 'completed', null));
  await flush();
  assert.equal(e.calls.length, 0);
  assert.equal(e.runner.current !== null, true);
});

test('裁判出错 / 解析失败 / next 为空 → failed;切会话 → switched 且恢复工具', async () => {
  const a = setup();
  a.runner.start('g', null);
  a.runner.handle(end(1));
  await flush();
  a.resolvers[0].reject(new Error('boom'));
  await flush();
  assert.deepEqual(a.out.ended, [['failed', 1, 'boom']]);

  const b = setup({ reply: 'no tags here' });
  b.runner.start('g', null);
  b.runner.handle(end(1));
  await flush();
  assert.equal(b.out.ended[0][0], 'failed');

  const c = setup({ reply: '<verdict>continue</verdict><next></next>' });
  c.runner.start('g', null);
  c.runner.handle(end(1));
  await flush();
  assert.equal(c.out.ended[0][0], 'failed');
  assert.equal(c.out.sent.length, 1);

  const d = setup();
  d.runner.start('g', null);
  d.runner.handle({ type: 'session_switched', sessionId: 's2', previousSessionId: 's1', reason: 'cleared', usage: {} as any });
  assert.deepEqual(d.out.ended, [['switched', 1, undefined]]);
  assert.equal(d.out.restored, 1);
  assert.equal(d.runner.current, null);
});


test('branched ends the goal without judging or sending another turn', async () => {
  const { runner, calls, out } = setup();
  runner.start('g', null);
  runner.handle(end(1, 'branched', null));
  await flush();
  assert.deepEqual(out.ended, [['switched', 1, undefined]]);
  assert.equal(calls.length, 0);
  assert.equal(runner.current, null);
});
