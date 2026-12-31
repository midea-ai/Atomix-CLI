/**
 * bashes.test.ts — /bashes 命令与 -p 收尾(dev-docs/bash-async-plan.md §3.5)
 *
 *   1. bashesCommand:list 空 / 列表行;kill 运行中 → 已终止;kill 已结束 → 幂等提示;detach;未知 id;bg 有无前台命令;用法
 *   2. collectBackgroundTasks:轮次结束杀掉仍在跑(未移交)的任务,已结束 / 已移交的不动,killedAtExit 标记正确
 *   3. streamEvents:tool:execution:start / task:bash:start / task:bash:end 转成 tool_start / bash_task_start / bash_task_end
 */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { bashesCommand, taskStatusText, type BashesApi } from '../src/bashesCommand';
import { collectBackgroundTasks } from '../src/oneshot';
import { attachStreamEvents } from '../src/streamEvents';
import type { BackgroundTaskInfo, StreamEvent } from '../src/sessionTypes';

function task(p: Partial<BackgroundTaskInfo> & { id: string }): BackgroundTaskInfo {
  return { agentId: 'main', command: `cmd ${p.id}`, description: '', pid: 1, status: 'running', exitCode: null, startedAt: Date.now() - 1500, endedAt: null, reason: 'requested', detached: false, logFile: `/tmp/${p.id}.log`, ...p };
}

function fakeApi(initial: BackgroundTaskInfo[]) {
  const tasks = new Map(initial.map((t) => [t.id, t]));
  const killed: string[] = [];
  let foreground = false;
  const api: BashesApi = {
    listBackgroundTasks: () => [...tasks.values()],
    killBackgroundTask: async (id) => {
      const t = tasks.get(id);
      if (!t) return undefined;
      if (t.status === 'running' && !t.detached) { killed.push(id); Object.assign(t, { status: 'killed', endedAt: Date.now() }); }
      return t;
    },
    detachBackgroundTask: (id) => { const t = tasks.get(id); if (t) t.detached = true; return t; },
    backgroundCurrentCommand: () => foreground,
  };
  return { api, killed, setForeground: (v: boolean) => (foreground = v) };
}

test('bashesCommand:list / kill / detach / bg / 用法', async () => {
  const empty = fakeApi([]);
  assert.equal((await bashesCommand(empty.api, [])).text, '没有后台任务');
  const f = fakeApi([task({ id: 'aaa' }), task({ id: 'bbb', status: 'exited', exitCode: 0, endedAt: Date.now() })]);
  const list = await bashesCommand(f.api, ['list']);
  assert.ok(list.text.includes('aaa') && list.text.includes('运行中') && list.text.includes('bbb') && list.text.includes('已结束(exit 0)'), list.text);
  const k1 = await bashesCommand(f.api, ['kill', 'aaa']);
  assert.equal(k1.tone, 'success');
  assert.deepEqual(f.killed, ['aaa']);
  const k2 = await bashesCommand(f.api, ['kill', 'aaa']);
  assert.equal(k2.tone, 'warn');
  assert.ok(k2.text.includes('已经已终止'), k2.text);
  const k3 = await bashesCommand(f.api, ['kill', 'zzz']);
  assert.equal(k3.tone, 'error');
  const d = await bashesCommand(f.api, ['detach', 'bbb']);
  assert.equal(d.tone, 'success');
  assert.equal(taskStatusText(f.api.listBackgroundTasks().find((t) => t.id === 'bbb')!), '已移交');
  assert.equal((await bashesCommand(f.api, ['bg'])).tone, 'warn');
  f.setForeground(true);
  assert.equal((await bashesCommand(f.api, ['bg'])).tone, 'info');
  assert.equal((await bashesCommand(f.api, ['nope'])).text, '/bashes list | kill <id> | detach <id> | bg');
});

test('collectBackgroundTasks:只杀仍在跑且未移交的,killedAtExit 标记', async () => {
  const f = fakeApi([
    task({ id: 'run1' }),
    task({ id: 'done1', status: 'exited', exitCode: 2, endedAt: Date.now() }),
    task({ id: 'det1', detached: true }),
  ]);
  const session = { listBackgroundTasks: f.api.listBackgroundTasks, killBackgroundTask: f.api.killBackgroundTask } as never;
  const out = await collectBackgroundTasks(session);
  assert.deepEqual(f.killed, ['run1']);
  const byId = Object.fromEntries(out.map((o) => [o.id, o]));
  assert.equal(byId.run1.killedAtExit, true);
  assert.equal(byId.run1.status, 'killed');
  assert.equal(byId.done1.killedAtExit, false);
  assert.equal(byId.done1.exitCode, 2);
  assert.equal(byId.det1.killedAtExit, false);
  assert.equal(byId.det1.status, 'running');
});

test('streamEvents:工具开始 / 后台任务开始 / 结束事件转发', () => {
  const listeners = new Map<string, Set<(d: unknown) => void>>();
  const core = {
    on(ev: string, l: (d: unknown) => void) { (listeners.get(ev) ?? listeners.set(ev, new Set()).get(ev)!).add(l); return core; },
    off(ev: string, l: (d: unknown) => void) { listeners.get(ev)?.delete(l); return core; },
  };
  const events: StreamEvent[] = [];
  const detach = attachStreamEvents(core as never, (e) => events.push(e));
  const emit = (ev: string, d: unknown) => { for (const l of listeners.get(ev) ?? []) l(d); };
  emit('tool:execution:start', { agentId: 'main', toolName: 'Bash', toolUseId: 'tu1', title: 'npm test' });
  emit('task:bash:start', { id: 'abc', agentId: 'main', command: 'npm test', description: 'd', pid: undefined, reason: 'wait_timeout' });
  emit('task:bash:end', { id: 'abc', agentId: 'main', command: 'npm test', status: 'exited', exitCode: 0, durationMs: 1234, tail: 'ok' });
  detach();
  assert.deepEqual(events, [
    { type: 'tool_start', agentId: 'main', toolName: 'Bash', toolUseId: 'tu1', title: 'npm test' },
    { type: 'bash_task_start', id: 'abc', agentId: 'main', command: 'npm test', description: 'd', pid: null, reason: 'wait_timeout' },
    { type: 'bash_task_end', id: 'abc', agentId: 'main', command: 'npm test', status: 'exited', exitCode: 0, durationMs: 1234, tail: 'ok' },
  ]);
  emit('tool:execution:start', { agentId: 'main', toolName: 'Bash', toolUseId: 'tu2', title: 'x' });
  assert.equal(events.length, 3, 'detach 后不再转发');
});
