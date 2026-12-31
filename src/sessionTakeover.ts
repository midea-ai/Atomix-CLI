/**
 * 恢复会话时遇到其他主机留下的写租约:共享存储上一台主机被关机 / 断电后票据留在磁盘,
 * 另一台主机无法探测它的进程,core 只能当作仍在使用。这里把占用者展示给用户,确认后移除票据再恢复。
 * 只要有一张票据属于本机(存活与否 core 自己能判断)就不提供接管。
 */
import { releaseRemoteSessionWriters, type AtomixCore, type SessionInUseError, type Translator } from 'atomix-core';
import type { CliMessageKey } from './i18n';
import type { ConfirmSessionTakeover, SessionHolder } from './sessionTypes';

function remoteHolders(e: unknown): SessionInUseError | null {
  const error = e as Partial<SessionInUseError> | null;
  if (!error || error.code !== 'SESSION_IN_USE' || !Array.isArray(error.holders) || !error.holders.length) return null;
  return error.holders.some((holder) => holder.local) ? null : (error as SessionInUseError);
}

export async function createSessionWithTakeover(core: AtomixCore, sessionId: string | undefined, confirm?: ConfirmSessionTakeover): Promise<void> {
  try {
    return await core.createSession(sessionId);
  } catch (e) {
    const inUse = confirm ? remoteHolders(e) : null;
    if (!inUse) throw e;
    const holders = inUse.holders.map(({ host, hostname, pid, openedAt }) => ({ host, pid, ...(hostname ? { hostname } : {}), ...(openedAt ? { openedAt } : {}) }));
    if (!(await confirm!(holders))) throw e;
    await releaseRemoteSessionWriters(inUse);
    return core.createSession(sessionId);
  }
}

/** 接管确认的说明文字(不含提问行);各入口再按自己的交互方式提问 */
export function takeoverNotice(tr: Translator<CliMessageKey>, holders: SessionHolder[]): string {
  const lines = holders.map((holder) => '  ' + tr('cli.resume.holder', {
    host: holder.hostname ?? holder.host,
    pid: holder.pid,
    time: holder.openedAt ? new Date(holder.openedAt).toLocaleString() : tr('cli.resume.unknown'),
  }));
  return [tr('cli.resume.heldRemote'), ...lines, tr('cli.resume.takeoverRisk')].join('\n');
}

export function isYes(answer: string): boolean {
  return /^(y|yes)$/i.test(answer.trim());
}
