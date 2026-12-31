/**
 * /bashes:后台 Bash 任务管理(dev-docs/bash-async-plan.md §3.5)。TUI 与 readline REPL 共用。
 *
 *   list(默认)      列出后台任务(前台等完的不算)
 *   kill <id>       杀整个进程树(幂等)
 *   detach <id>     移交给系统:不再跟踪 / 不随会话终止 / 不通知模型
 *   bg              把正在跑的前台 Bash 命令转后台(等价 TUI 的 Ctrl+B)
 */
import { t } from './i18n';
import type { BackgroundTaskInfo } from './sessionTypes';

export interface BashesApi {
  listBackgroundTasks(): BackgroundTaskInfo[];
  killBackgroundTask(id: string): Promise<BackgroundTaskInfo | undefined>;
  detachBackgroundTask(id: string): BackgroundTaskInfo | undefined;
  backgroundCurrentCommand(): boolean;
}

export type BashesTone = 'info' | 'warn' | 'error' | 'success';

export function taskStatusText(task: Pick<BackgroundTaskInfo, 'status' | 'exitCode' | 'detached'>): string {
  if (task.detached) return t('cli.bashes.status.detached');
  switch (task.status) {
    case 'running': return t('cli.bashes.status.running');
    case 'exited': return t('cli.bashes.status.exited', { code: task.exitCode ?? '?' });
    case 'killed': return t('cli.bashes.status.killed');
    case 'timed_out': return t('cli.bashes.status.timed_out');
    default: return t('cli.bashes.status.failed');
  }
}

export function taskSeconds(task: Pick<BackgroundTaskInfo, 'startedAt' | 'endedAt'>): string {
  return (((task.endedAt ?? Date.now()) - task.startedAt) / 1000).toFixed(1);
}

function oneLine(cmd: string, max = 80): string {
  const s = cmd.replace(/\s+/g, ' ').trim();
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

export async function bashesCommand(api: BashesApi, args: string[]): Promise<{ text: string; tone: BashesTone }> {
  const [sub, id] = args;
  if (!sub || sub === 'list') {
    const tasks = api.listBackgroundTasks();
    if (!tasks.length) return { text: t('cli.bashes.none'), tone: 'info' };
    const lines = tasks.map((task) =>
      t('cli.bashes.line', { id: task.id, status: taskStatusText(task), sec: taskSeconds(task), cmd: oneLine(task.command) }),
    );
    return { text: lines.join('\n  '), tone: 'info' };
  }
  if (sub === 'bg') {
    return api.backgroundCurrentCommand()
      ? { text: t('cli.bashes.bgRequested'), tone: 'info' }
      : { text: t('cli.tui.bgNoForeground'), tone: 'warn' };
  }
  if ((sub === 'kill' || sub === 'detach') && id) {
    if (sub === 'detach') {
      const task = api.detachBackgroundTask(id);
      return task ? { text: t('cli.bashes.detached', { id }), tone: 'success' } : { text: t('cli.bashes.notFound', { id }), tone: 'error' };
    }
    // 先记下"杀之前是否在跑",再 kill:快照对象可能被实现方原地更新
    const before = api.listBackgroundTasks().find((x) => x.id === id);
    const wasRunning = !!before && before.status === 'running' && !before.detached;
    const task = await api.killBackgroundTask(id);
    if (!task) return { text: t('cli.bashes.notFound', { id }), tone: 'error' };
    if (wasRunning) return { text: t('cli.bashes.killed', { id }), tone: 'success' };
    return { text: t('cli.bashes.alreadyEnded', { id, status: taskStatusText(task) }), tone: 'warn' };
  }
  return { text: t('cli.usage.bashes'), tone: 'warn' };
}
