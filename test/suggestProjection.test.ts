/**
 * suggestProjection.test.ts — 主历史投影(docs/next-suggestion-v1.md §2)
 *   reminder / 合成文本过滤、tool_result 注入并入本轮、打断后提交算新一轮、turn 注入算新一轮、
 *   压缩 / 截断起点、图片、截断长度、工具摘要、进行中末轮、预算丢最早轮次、确定性(只追加)
 * 用法:npx tsx --import ./test/setup.ts --test test/suggestProjection.test.ts
 */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { projectHistory, USER_TEXT_LIMIT, AGENT_HEAD, AGENT_TAIL } from '../src/suggest/projection';

let seq = 0;
const user = (...content: any[]): any => ({ type: 'user', uuid: `u${++seq}`, message: { role: 'user', content } });
const userStr = (text: string): any => ({ type: 'user', uuid: `u${++seq}`, message: { role: 'user', content: text } });
const asst = (...content: any[]): any => ({ type: 'assistant', uuid: `a${++seq}`, durationMs: 0, message: { role: 'assistant', content } });
const text = (t: string) => ({ type: 'text', text: t });
const reminder = (t: string) => text(`<system-reminder>\n${t}\n</system-reminder>`);
const use = (id: string, name: string, input: any = {}) => ({ type: 'tool_use', id, name, input });
const result = (id: string, isError = false) => ({ type: 'tool_result', tool_use_id: id, content: 'out', ...(isError ? { is_error: true } : {}) });

test('基本轮次:去 reminder;中间文字丢掉只留最终回复;工具摘要带文件与失败数', () => {
  const h = [
    user(reminder('rules'), text('fix the bug in a.ts')),
    asst(text('Let me look.'), use('t1', 'Read', { file_path: '/repo/src/a.ts' })),
    user(result('t1')),
    asst(use('t2', 'Edit', { file_path: '/repo/src/a.ts' }), use('t3', 'Bash', { command: 'npm test' })),
    user(result('t2'), result('t3', true)),
    asst(text('Fixed; one test still fails.')),
  ];
  const p = projectHistory(h, { cwd: '/repo' });
  assert.equal(p.userTurns, 1);
  assert.deepEqual(p.blocks, [
    '[turn 1]\nUser: fix the bug in a.ts\nAgent: Fixed; one test still fails.\nTools: Read×1 (src/a.ts) · Edit×1 (src/a.ts) · Bash×1 (1 failed)',
  ]);
});

test('tool_result 注入并入本轮;打断后提交 = 新一轮;独立纯文本 = 新一轮', () => {
  const h = [
    user(text('q1')),
    asst(use('t1', 'Grep')),
    user(result('t1'), text('also check b.ts')),
    asst(use('t2', 'Grep')),
    user(result('t2'), text('[User side interruption]'), text('stop, do X instead')),
    asst(text('ok doing X')),
    userStr('q3'),
    asst(text('done q3')),
  ];
  const p = projectHistory(h);
  assert.equal(p.userTurns, 3);
  assert.match(p.blocks[0], /User: q1\nUser \(added mid-turn\): also check b\.ts\nAgent: \(no reply\) \[interrupted by user\]\nTools: Grep×2/);
  assert.match(p.blocks[1], /^\[turn 2\]\nUser: stop, do X instead\nAgent: ok doing X$/);
  assert.match(p.blocks[2], /^\[turn 3\]\nUser: q3\nAgent: done q3$/);
});

test('压缩起点:摘要作首块,之前丢掉,其后的 reminder-only 消息不算轮次', () => {
  const h = [
    user(text('old question')),
    asst(text('old answer')),
    userStr('[Context Compression Notice]\nThe conversation has been automatically compressed ...'),
    asst(text('<analysis>thinking</analysis>\n<summary>We refactored X.</summary>')),
    user(reminder('rules again')),
    user(text('next')),
    asst(text('sure')),
  ];
  const p = projectHistory(h);
  assert.equal(p.userTurns, 1);
  assert.deepEqual(p.blocks, ['[earlier summary]\nWe refactored X.', '[turn 1]\nUser: next\nAgent: sure']);
});

test('轮中压缩:起点后直接是工具批次 → 续接轮,不计用户轮次;之后的用户消息照常开新轮', () => {
  const h = [
    user(text('port M4')),
    asst(use('t0', 'Bash')),
    user(result('t0')),
    userStr('[Context Compression Notice]\nThe conversation has been automatically compressed ...'),
    asst(text('<summary>Porting M4.</summary>')),
    user(reminder('rules again')),
    asst(use('t1', 'Bash', { command: 'pytest' })),
    user(result('t1'), text('also run ruff')),
    asst(text('M4 batch one done.')),
  ];
  const p = projectHistory(h);
  assert.equal(p.userTurns, 0);
  assert.deepEqual(p.blocks, [
    '[earlier summary]\nPorting M4.',
    '[turn 1]\nUser: (continued from the summary)\nUser (added mid-turn): also run ruff\nAgent: M4 batch one done.\nTools: Bash×1',
  ]);
  const next = projectHistory([...h, userStr('commit it'), asst(text('committed'))]);
  assert.equal(next.userTurns, 1);
  assert.equal(next.blocks[2], '[turn 2]\nUser: commit it\nAgent: committed');
});

test('截断起点;没有用户轮次 → 空', () => {
  const h = [user(text('a')), asst(text('b')), userStr('Context truncated due to token limit. 5 earlier messages removed.'), user(text('c')), asst(text('d'))];
  assert.deepEqual(projectHistory(h).blocks, ['[turn 1]\nUser: c\nAgent: d']);
  assert.deepEqual(projectHistory([user(reminder('only'))]), { blocks: [], userTurns: 0 });
  assert.deepEqual(projectHistory([]), { blocks: [], userTurns: 0 });
});

test('图片与长文本截断', () => {
  const longUser = 'u'.repeat(USER_TEXT_LIMIT + 50);
  const longAgent = 'H'.repeat(AGENT_HEAD) + 'M'.repeat(3000) + 'T'.repeat(AGENT_TAIL);
  const p = projectHistory([user(text(longUser), { type: 'image', source: {} }, { type: 'image', source: {} }), asst(text(longAgent))]);
  const b = p.blocks[0];
  assert.ok(b.includes('u'.repeat(USER_TEXT_LIMIT) + '…'));
  assert.ok(b.includes('[image ×2]'));
  assert.ok(b.includes(`Agent: ${'H'.repeat(AGENT_HEAD)}\n…\n${'T'.repeat(AGENT_TAIL)}`));
  assert.ok(!b.includes('M'));
});

test('进行中末轮:回复标 in progress,只影响最后一轮', () => {
  const h = [user(text('q1')), asst(text('a1')), user(text('q2')), asst(text('working on it'), use('t1', 'Bash'))];
  const p = projectHistory(h, { inProgress: true });
  assert.match(p.blocks[0], /Agent: a1$/);
  assert.match(p.blocks[1], /Agent \(in progress\): working on it\nTools: Bash×1$/);
});

test('预算:从最早轮次丢,保留摘要与最后一轮;轮次编号不重排', () => {
  const h: any[] = [];
  for (let i = 1; i <= 5; i++) h.push(user(text(`q${i} ${'x'.repeat(100)}`)), asst(text(`a${i}`)));
  const p = projectHistory(h, { maxChars: 300 });
  assert.equal(p.userTurns, 5);
  assert.ok(p.blocks.length < 5);
  assert.match(p.blocks[p.blocks.length - 1], /^\[turn 5\]/);
});

test('确定性:追加一轮后,之前的块逐字相同(旁观请求前缀只追加)', () => {
  const h = [user(text('q1')), asst(text('a1')), user(text('q2')), asst(use('t', 'Read', { path: 'x' })), user(result('t')), asst(text('a2'))];
  const before = projectHistory(h).blocks;
  const after = projectHistory([...h, user(text('q3')), asst(text('a3'))]).blocks;
  assert.deepEqual(after.slice(0, before.length), before);
  assert.equal(after.length, before.length + 1);
});

test('处理中注入再多,一轮的 User 内容累计不超上限;最后一轮也受总预算约束', () => {
  const h: any[] = [user(text('q'))];
  for (let i = 0; i < 40; i++) h.push(asst(use(`t${i}`, 'Bash')), user(result(`t${i}`), text('z'.repeat(2000))));
  h.push(asst(text('done')));
  const one = projectHistory(h).blocks[0];
  const userChars = one.split('\n').filter((l) => l.startsWith('User')).join('').replace(/User( \(added mid-turn\))?: /g, '').length;
  assert.ok(userChars <= USER_TEXT_LIMIT + 50, `user chars ${userChars}`);
  assert.match(one, /\(\+\d+ more\)/);

  const p = projectHistory(h, { maxChars: 1000 });
  const total = p.blocks.reduce((n, b) => n + b.length, 0);
  assert.ok(total <= 1000, `total ${total}`);
  assert.match(p.blocks[0], /^\[turn 1\]/);
});
