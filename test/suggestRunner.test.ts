/**
 * suggestRunner.test.ts — 建议 / 回顾调度(docs/next-suggestion-v1.md §1 §3 §4)
 *   触发条件(completed + 有回复 + 开关)、过期结果丢弃、turn_start / 切会话 / 关开关清建议、
 *   回顾阈值(>10 轮且 >10 分钟)、/recap 独立于开关且处理中可用、解析宽容度、请求形状
 * 用法:npx tsx --import ./test/setup.ts --test test/suggestRunner.test.ts
 */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  SuggestRunner, parseSuggestion, parseRecap, SYSTEM_SUGGEST, SYSTEM_SUGGEST_RECAP, SYSTEM_RECAP, LOG_AGENT_ID,
} from '../src/suggest/runner';

const user = (t: string): any => ({ type: 'user', uuid: t, message: { role: 'user', content: [{ type: 'text', text: t }] } });
const asst = (t: string): any => ({ type: 'assistant', uuid: `a-${t}`, durationMs: 0, message: { role: 'assistant', content: [{ type: 'text', text: t }] } });
const turnsOf = (n: number) => Array.from({ length: n }, (_, i) => [user(`q${i + 1}`), asst(`a${i + 1}`)]).flat();

function setup(opts: { enabled?: boolean; history?: any[]; reply?: string; suspended?: () => boolean } = {}) {
  const calls: any[] = [];
  const resolvers: Array<(s: string) => void> = [];
  const state = { turn: 1, processing: false, sessionId: 's1', now: 0, history: opts.history ?? turnsOf(1) };
  const out = { suggestions: [] as (string | null)[], recaps: [] as [string, string][], failed: [] as string[] };
  const runner = new SuggestRunner(
    {
      history: () => state.history,
      quick: (o) => {
        calls.push(o);
        return opts.reply !== undefined ? Promise.resolve(opts.reply) : new Promise<string>((r) => resolvers.push(r));
      },
      turns: () => ({ turn: state.turn, processing: state.processing }),
      sessionId: () => state.sessionId,
      cwd: '/repo',
      now: () => state.now,
      suspended: opts.suspended,
    },
    {
      onSuggestion: (t) => out.suggestions.push(t),
      onRecap: (t, s) => out.recaps.push([t, s]),
      onRecapFailed: (m) => out.failed.push(m),
    },
    { enabled: opts.enabled ?? true },
  );
  return { runner, calls, resolvers, state, out };
}
const flush = () => new Promise((r) => setImmediate(r));

test('completed + 有回复 → 发建议请求(多块、quick 日志名);结果回来显示', async () => {
  const { runner, calls, out } = setup({ reply: '<suggestion>run the tests</suggestion>', history: turnsOf(2) });
  runner.handle({ type: 'turn_start', turn: 1, source: 'user' });
  runner.handle({ type: 'turn_end', turn: 1, outcome: 'completed', lastMessage: 'a2' });
  await flush();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].system, SYSTEM_SUGGEST);
  assert.equal(calls[0].logAgentId, LOG_AGENT_ID);
  assert.deepEqual(calls[0].prompt, ['[turn 1]\nUser: q1\nAgent: a1', '[turn 2]\nUser: q2\nAgent: a2']);
  assert.deepEqual(out.suggestions, ['run the tests']);
});

test('分支 / 打断 / 失败 / 系统命令(无回复)/ 开关关闭 → 不发请求', async () => {
  for (const [enabled, outcome, last] of [[true, 'branched', 'x'], [true, 'branched', null], [true, 'interrupted', 'x'], [true, 'failed', 'x'], [true, 'completed', null], [false, 'completed', 'x']] as const) {
    const { runner, calls } = setup({ enabled, reply: '<suggestion>x</suggestion>' });
    runner.handle({ type: 'turn_end', turn: 1, outcome, lastMessage: last });
    await flush();
    assert.equal(calls.length, 0, `${enabled} ${outcome} ${last}`);
  }
});

test('过期结果丢弃:已开新一轮 / 处理中 / 切了会话', async () => {
  for (const mutate of [
    (s: any) => { s.turn = 2; }, (s: any) => { s.processing = true; }, (s: any) => { s.sessionId = 's2'; },
  ]) {
    const { runner, resolvers, state, out } = setup();
    runner.handle({ type: 'turn_end', turn: 1, outcome: 'completed', lastMessage: 'a1' });
    await flush();
    mutate(state);
    resolvers[0]('<suggestion>stale</suggestion>');
    await flush();
    assert.deepEqual(out.suggestions, []);
  }
});

test('turn_start / session_switched / 关开关 → 取消在途请求并清掉已显示的建议', async () => {
  for (const act of ['turn_start', 'switched', 'disable'] as const) {
    const { runner, calls, out } = setup({ reply: '<suggestion>next</suggestion>' });
    runner.handle({ type: 'turn_end', turn: 1, outcome: 'completed', lastMessage: 'a1' });
    await flush();
    assert.deepEqual(out.suggestions, ['next']);
    if (act === 'turn_start') runner.handle({ type: 'turn_start', turn: 2, source: 'user' });
    else if (act === 'switched') runner.handle({ type: 'session_switched', sessionId: 's2', previousSessionId: 's1', reason: 'cleared', usage: {} as any });
    else runner.setEnabled(false);
    assert.deepEqual(out.suggestions, ['next', null], act);
    assert.equal(calls.length, 1);
  }
  const { runner, resolvers, out } = setup();
  runner.handle({ type: 'turn_end', turn: 1, outcome: 'completed', lastMessage: 'a1' });
  await flush();
  runner.handle({ type: 'turn_start', turn: 2, source: 'user' });
  resolvers[0]('<suggestion>late</suggestion>');
  await flush();
  assert.deepEqual(out.suggestions, [], '在途被取消,迟到结果不显示,也不多发 null');
});

test('回顾阈值:>10 轮且本轮 >10 分钟才要回顾,两者缺一不可', async () => {
  const cases: [number, number, boolean][] = [[11, 11 * 60_000, true], [10, 11 * 60_000, false], [11, 9 * 60_000, false]];
  for (const [n, dur, want] of cases) {
    const { runner, calls, state, out } = setup({ history: turnsOf(n), reply: '<suggestion>s</suggestion>\n<catchup>line1\nline2</catchup>' });
    runner.handle({ type: 'turn_start', turn: 1, source: 'user' });
    state.now = dur;
    runner.handle({ type: 'turn_end', turn: 1, outcome: 'completed', lastMessage: 'x' });
    await flush();
    assert.equal(calls[0].system, want ? SYSTEM_SUGGEST_RECAP : SYSTEM_SUGGEST, `${n} ${dur}`);
    assert.deepEqual(out.recaps, want ? [['line1\nline2', 'auto']] : []);
  }
});

test('/recap:开关关闭也可用、不出建议;处理中末轮标 in progress;空投影不发请求;再次调用取消上一次', async () => {
  const { runner, calls, resolvers, state, out } = setup({ enabled: false });
  state.processing = true;
  assert.equal(runner.recap(), 'started');
  assert.equal(calls[0].system, SYSTEM_RECAP);
  assert.match(calls[0].prompt.at(-1), /Agent \(in progress\): a1/);
  assert.equal(runner.recap(), 'started');
  assert.equal(calls[0].signal.aborted, true, '上一次被取消');
  resolvers[0]('<catchup>old</catchup>');
  resolvers[1]('<catchup>fresh recap</catchup>');
  await flush();
  assert.deepEqual(out.recaps, [['fresh recap', 'manual']]);
  assert.deepEqual(out.suggestions, []);

  const empty = setup({ history: [] });
  assert.equal(empty.runner.recap(), 'empty');
  assert.equal(empty.calls.length, 0);
});

test('/recap 失败交给 onRecapFailed;自动请求失败静默', async () => {
  const s = setup();
  s.runner.recap();
  s.runner.handle({ type: 'turn_end', turn: 1, outcome: 'completed', lastMessage: 'a1' });
  await flush();
  // 两个在途:0 = recap, 1 = auto;让它们都失败
  const failing = new SuggestRunner(
    { history: () => turnsOf(1), quick: () => Promise.reject(new Error('boom')), turns: () => ({ turn: 1, processing: false }), sessionId: () => 's', cwd: '/' },
    { onSuggestion: () => assert.fail('no suggestion'), onRecap: () => assert.fail('no recap'), onRecapFailed: (m) => s.out.failed.push(m) },
    { enabled: true },
  );
  failing.recap();
  failing.handle({ type: 'turn_end', turn: 1, outcome: 'completed', lastMessage: 'a1' });
  await flush();
  assert.deepEqual(s.out.failed, ['boom']);
});

test('解析:标签 / 无标签单行 / 多行取首行 / 去引号 / 空与超长丢弃;回顾标签与全文', () => {
  assert.equal(parseSuggestion('<suggestion>  commit it  </suggestion>'), 'commit it');
  assert.equal(parseSuggestion('<suggestion>"run tests"</suggestion>'), 'run tests');
  assert.equal(parseSuggestion('<suggestion>\nfirst\nsecond</suggestion>'), 'first');
  assert.equal(parseSuggestion('just one line'), 'just one line');
  assert.equal(parseSuggestion('two\nlines'), null);
  assert.equal(parseSuggestion('<suggestion></suggestion>'), null);
  assert.equal(parseSuggestion(`<suggestion>${'x'.repeat(100)}</suggestion>`), 'x'.repeat(100));
  assert.equal(parseSuggestion(`<suggestion>${'x'.repeat(101)}</suggestion>`), null);
  assert.equal(parseSuggestion(`<suggestion>${'\u6d4b'.repeat(50)}</suggestion>`), '\u6d4b'.repeat(50));
  assert.equal(parseSuggestion(`<suggestion>${'\u6d4b'.repeat(51)}</suggestion>`), null, 'CJK 超 50 丢弃');
  assert.equal(parseSuggestion(`<suggestion>run ${'\u6d4b'.repeat(47)}</suggestion>`), null, '混排含 CJK 按 50 算');
  assert.equal(parseSuggestion('<catchup>only recap</catchup>'), null);
  assert.equal(parseRecap('<suggestion>s</suggestion><catchup> r </catchup>', false), 'r');
  assert.equal(parseRecap('plain recap text', true), 'plain recap text');
  assert.equal(parseRecap('plain', false), null);
});

test('挂起(goal 期间):turn_end 不发自动请求;turn_start 仍清旧建议;/recap 不受影响;解除后恢复', async () => {
  let suspended = false;
  const { runner, calls, out } = setup({ reply: '<suggestion>next</suggestion>', history: turnsOf(2), suspended: () => suspended });
  runner.handle({ type: 'turn_start', turn: 1, source: 'user' });
  runner.handle({ type: 'turn_end', turn: 1, outcome: 'completed', lastMessage: 'a2' });
  await flush();
  assert.equal(calls.length, 1);
  assert.deepEqual(out.suggestions, ['next']);

  suspended = true;
  runner.handle({ type: 'turn_start', turn: 2, source: 'user' });
  assert.deepEqual(out.suggestions, ['next', null]); // 清理照常
  runner.handle({ type: 'turn_end', turn: 2, outcome: 'completed', lastMessage: 'a2' });
  await flush();
  assert.equal(calls.length, 1); // 没有新请求
  assert.equal(runner.recap(), 'started');
  await flush();
  assert.equal(calls.length, 2); // 手动回顾照常
  assert.equal(calls[1].system, SYSTEM_RECAP);

  suspended = false;
  runner.handle({ type: 'turn_start', turn: 3, source: 'user' });
  runner.handle({ type: 'turn_end', turn: 3, outcome: 'completed', lastMessage: 'a2' });
  await flush();
  assert.equal(calls.length, 3);
  assert.equal(calls[2].system, SYSTEM_SUGGEST);
});

test('offer:现成建议不发请求,进建议槽并在下一轮 turn_start 清掉;关着开关 / 空文本忽略;取消在途自动请求', async () => {
  const a = setup({ history: turnsOf(2) });
  a.runner.handle({ type: 'turn_start', turn: 1, source: 'user' });
  a.runner.handle({ type: 'turn_end', turn: 1, outcome: 'completed', lastMessage: 'a2' });
  assert.equal(a.calls.length, 1);
  a.runner.offer('  finish the tests  ');
  assert.deepEqual(a.out.suggestions, ['finish the tests']);
  assert.equal(a.calls[0].signal.aborted, true); // 在途自动请求取消,不会覆盖
  a.resolvers[0]('<suggestion>late</suggestion>');
  await flush();
  assert.deepEqual(a.out.suggestions, ['finish the tests']);
  a.runner.handle({ type: 'turn_start', turn: 2, source: 'user' });
  assert.deepEqual(a.out.suggestions, ['finish the tests', null]);

  const b = setup({ enabled: false });
  b.runner.offer('x');
  const c = setup();
  c.runner.offer('   ');
  assert.deepEqual(b.out.suggestions, []);
  assert.deepEqual(c.out.suggestions, []);
});
