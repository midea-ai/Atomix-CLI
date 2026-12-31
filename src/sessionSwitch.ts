/**
 * 交互态会话切换（/resume）：createSession(sessionId) 等到 session:ready，
 * 再重新应用 skill / subagent 启停名单（createSession 会无过滤地重建注册表）。
 *
 * /clear 不走这里：它是 core 系统命令（清空上下文并换新 sessionId，各入口经 session:cleared 同步），
 * 统一覆盖 TUI / REPL / session 库 / serve，不在各入口重复拦截。
 */
import { resumeTimer } from './resumeTiming';
import { tFor, errText } from './errText';
import { renderNote, type AtomixSession } from './session';
import type { ConfirmSessionTakeover, NoteItem } from './sessionTypes';
import { createSessionWithTakeover } from './sessionTakeover';
import type { AtomixCore } from 'atomix-core';
import type { SessionReadyData } from 'atomix-core/event';
import { applyDisabledSkills } from './skills';
import { applyDisabledAgents } from './agents';

export interface SwitchSessionResult {
  ready: SessionReadyData;
  /** 切换成功但装配步骤有告警(如 subagent 名单应用失败),调用方应展示;已按会话语言渲染,tone 定色 */
  notes: NoteItem[];
}

/**
 * `session`(会话层,交互入口都有):切换前作废旧会话的模态输入并挂起发送队列,createSession 完成后放行——
 * core 换 id 到 session:ready 之间有一段异步窗口,只靠 ready 时的处理拦不住这段里整理完成的旧语音
 */
export async function switchSession(core: AtomixCore, sessionId?: string, session?: Pick<AtomixSession, 'beginSwitch'>, confirmTakeover?: ConfirmSessionTakeover): Promise<SwitchSessionResult> {
  const endTiming = resumeTimer('interactive session switch including hooks');
  let ready: SessionReadyData | undefined;
  const onReady = (d: SessionReadyData): void => {
    ready = d;
  };
  const endSwitch = session?.beginSwitch();
  core.once<SessionReadyData>('session:ready', onReady);
  try {
    // 与 startSession 同步：完整等到 SessionStart hook 跑完、状态 idle 才返回
    await createSessionWithTakeover(core, sessionId, confirmTakeover);
  } finally {
    core.off('session:ready', onReady);
    endSwitch?.();
    endTiming();
  }
  if (!ready) throw new Error('createSession returned without a session:ready event');
  const notes: NoteItem[] = [];
  applyDisabledSkills(core);
  await applyDisabledAgents(core).catch((e: unknown) => {
    notes.push(renderNote(tFor(core), { code: 'cli.note.agentsApplyFailed', params: { error: errText(e, core) } }, 'warn'));
  });
  return { ready, notes };
}
