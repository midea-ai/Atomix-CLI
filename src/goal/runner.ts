/**
 * 目标模式(/goal)调度(docs/goal-mode-v1.md §2)。
 *
 * - 开始:摘掉交互工具 → 发第一条消息(前言 + 目标)
 * - turn_end:stop 已请求 / 打断 / 失败 / 限时已到 → 结束;空轮(lastMessage null)跳过;其余进 quick 裁判
 * - 裁判:done → 结束;blocked → 结束并带说明;continue → 再查限时,未到则把 <next> 作为下一轮发出
 * - 结果绑定 (sessionId, turn):会话切换 / 轮号变化 / core 处理中 → 丢弃,等下一次 turn_end
 * - 时间不进提示词:限时只在 turn_end 与裁判返回后两处由代码检查
 * - 用户插话不退出:处理中注入 / 空闲开轮都只是让裁判晚一轮接手
 * - 裁判返回 continue 但限时已到:<next> 不发,作为 timeout 的 detail 交出去(bridge 回填到建议槽,用户回来可 Tab 采纳)
 */
import type { Message } from 'atomix-core';
import type { QuickOptions, SessionLifecycleEvent } from '../sessionTypes';
import { projectHistory, OBSERVER } from '../suggest/projection';

export const LOG_AGENT_ID = 'goal';
export const MIN_LIMIT_MS = 60_000;

export type GoalVerdict = 'done' | 'continue' | 'blocked';
export type GoalEndReason = 'done' | 'blocked' | 'timeout' | 'stopped' | 'interrupted' | 'failed' | 'switched';

export interface GoalInfo {
  goal: string;
  startedAt: number;
  /** null = 不限时 */
  limitMs: number | null;
  /** goal 发出的消息数 = 当前第几轮(第一条消息算第 1 轮) */
  rounds: number;
  lastVerdict: GoalVerdict | null;
  stopRequested: boolean;
}

export interface GoalHost {
  history(): Message[];
  quick(opts: QuickOptions): Promise<string>;
  turns(): { turn: number; processing: boolean };
  sessionId(): string;
  cwd: string;
  maxChars?: () => number | undefined;
  now?: () => number;
  /** 发一条消息(与键盘同路;显示为 goal 条目) */
  send(text: string): void;
  /** 摘掉 / 恢复交互工具(docs/goal-mode-v1.md §2.1 §2.3) */
  removeTools(): void;
  restoreTools(): void;
}

export interface GoalCallbacks {
  /** 状态变化(开始 / 每轮 / 结束 → null) */
  onChange(info: GoalInfo | null): void;
  /** detail:blocked 的说明 / failed 的错误 / timeout 时裁判已写好但未发出的下一条消息(可能没有) */
  onEnded(reason: GoalEndReason, info: GoalInfo, detail?: string): void;
}

const JUDGE_RULES = `Judge the latest state against the goal and output exactly one verdict:
- done: the goal is fully achieved. Be strict: partial progress is not done.
- continue: not done yet; write, in the user's voice and language, the single next message that moves the agent toward the goal. If the agent asked a question, answer it on the user's behalf according to the goal.
- blocked: progress needs a decision or information only the real user can give, or the agent is looping without progress. Explain briefly.

Output exactly:
<verdict>done|continue|blocked</verdict>
<next>...</next>`;

export function systemForGoal(goal: string): string {
  return `${OBSERVER}\n\nThe user left the agent with this goal and is away:\n<goal>${goal}</goal>\n\n${JUDGE_RULES}`;
}

const PREAMBLE = `[goal mode] You are running unattended toward the goal below. No human will answer questions during this run, so do not ask; make the decision yourself, prefer the reversible option, and state the assumption you made. When the goal is fully achieved, say so explicitly in your final reply.`;

export function firstMessage(goal: string): string {
  return `${PREAMBLE}\n\nGoal: ${goal}`;
}

/** `/goal <目标> [时限]`:末 token 形如 30m / 2h / 1h30m 才算时限;目标为空 → null */
export function parseGoalArgs(rest: readonly string[]): { goal: string; limitMs: number | null } | null {
  const words = rest.filter(Boolean);
  if (words.length === 0) return null;
  let limitMs: number | null = null;
  const last = words[words.length - 1];
  const m = /^(?:(\d+)h)?(?:(\d+)m)?$/.exec(last);
  if (m && (m[1] !== undefined || m[2] !== undefined) && words.length > 1) {
    limitMs = Math.max(MIN_LIMIT_MS, (Number(m[1] ?? 0) * 60 + Number(m[2] ?? 0)) * 60_000);
    words.pop();
  }
  const goal = words.join(' ').trim();
  return goal ? { goal, limitMs } : null;
}

/** 时长 → `1h12m` / `12m` / `<1m` */
export function formatDuration(ms: number): string {
  const mins = Math.floor(ms / 60_000);
  if (mins < 1) return '<1m';
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return h > 0 ? (m > 0 ? `${h}h${m}m` : `${h}h`) : `${m}m`;
}

const tagged = (raw: string, tag: string): string | null => {
  const m = new RegExp(`<${tag}>([\\s\\S]*?)(?:</${tag}>|$)`, 'i').exec(raw);
  return m ? m[1] : null;
};

/** 没有 <verdict> 或值不在三态内 → null(按 failed 处理) */
export function parseVerdict(raw: string): { verdict: GoalVerdict; next: string } | null {
  const v = (tagged(raw, 'verdict') ?? '').trim().toLowerCase();
  if (v !== 'done' && v !== 'continue' && v !== 'blocked') return null;
  const next = (tagged(raw, 'next') ?? '').trim();
  return { verdict: v, next };
}

export class GoalRunner {
  private info: GoalInfo | null = null;
  private judge: AbortController | null = null;

  constructor(private host: GoalHost, private cb: GoalCallbacks) {}

  get current(): GoalInfo | null {
    return this.info;
  }

  /** 已在 goal 中 → false(不覆盖) */
  start(goal: string, limitMs: number | null): boolean {
    if (this.info) return false;
    this.info = { goal, startedAt: this.now(), limitMs, rounds: 1, lastVerdict: null, stopRequested: false };
    this.host.removeTools();
    this.cb.onChange(this.info);
    this.host.send(firstMessage(goal));
    return true;
  }

  /** /goal stop:空闲(含裁判在途)即结束;处理中等本轮结束。返回 false = 不在 goal 中 */
  stop(): boolean {
    if (!this.info) return false;
    if (this.host.turns().processing) {
      this.info.stopRequested = true;
      this.cb.onChange(this.info);
    } else {
      this.end('stopped');
    }
    return true;
  }

  /** Esc:用户叫停,立即结束(处理中那轮的 turn_end 到时已无 goal) */
  interrupt(): void {
    if (this.info) this.end('interrupted');
  }

  /** /harness use|reset 之前:先恢复工具再让 harness 下发自己的 */
  endForHarness(): void {
    if (this.info) this.end('stopped');
  }

  handle(e: SessionLifecycleEvent): void {
    if (!this.info) return;
    switch (e.type) {
      case 'turn_start':
        this.abortJudge(); // 结果反正会因轮号变化丢弃
        return;
      case 'turn_end':
        this.onTurnEnd(e);
        return;
      case 'session_switched':
        this.end('switched'); // TUI 已禁止 goal 期间切会话;真发生了也照常恢复工具(/clear /resume 不重跑 initHarness)
        return;
    }
  }

  dispose(): void {
    this.abortJudge();
    this.info = null;
  }

  private onTurnEnd(e: Extract<SessionLifecycleEvent, { type: 'turn_end' }>): void {
    const info = this.info!;
    if (info.stopRequested) return this.end('stopped');
    if (e.outcome === 'interrupted') return this.end('interrupted');
    if (e.outcome === 'failed') return this.end('failed');
    if (e.outcome === 'branched') return this.end('switched');
    if (this.expired()) return this.end('timeout');
    if (e.lastMessage === null) return; // 系统命令那种空轮
    void this.runJudge(e.turn);
  }

  private async runJudge(turn: number): Promise<void> {
    this.abortJudge();
    const info = this.info!;
    const proj = projectHistory(this.host.history(), { cwd: this.host.cwd, maxChars: this.host.maxChars?.() });
    if (proj.blocks.length === 0) return;
    const ac = new AbortController();
    this.judge = ac;
    const sessionId = this.host.sessionId();
    let raw: string;
    try {
      raw = await this.host.quick({ system: systemForGoal(info.goal), prompt: proj.blocks, signal: ac.signal, logAgentId: LOG_AGENT_ID });
    } catch (err) {
      if (this.judge === ac) this.judge = null;
      if (ac.signal.aborted || this.info !== info) return;
      return this.end('failed', { detail: err instanceof Error ? err.message : String(err) });
    }
    if (this.judge === ac) this.judge = null;
    if (ac.signal.aborted || this.info !== info) return;
    const t = this.host.turns();
    if (this.host.sessionId() !== sessionId || t.turn !== turn || t.processing) return; // 过期:等下一次 turn_end
    if (info.stopRequested) return this.end('stopped');
    const parsed = parseVerdict(raw);
    if (!parsed) return this.end('failed', { detail: 'unparseable verdict' });
    info.lastVerdict = parsed.verdict;
    if (parsed.verdict === 'done') return this.end('done');
    if (parsed.verdict === 'blocked') return this.end('blocked', { detail: parsed.next });
    if (this.expired()) return this.end('timeout', { detail: parsed.next || undefined });
    if (!parsed.next) return this.end('failed', { detail: 'empty next message' });
    info.rounds += 1;
    this.cb.onChange(info);
    this.host.send(parsed.next);
  }

  private expired(): boolean {
    const info = this.info;
    return !!info && info.limitMs !== null && this.now() - info.startedAt >= info.limitMs;
  }

  private end(reason: GoalEndReason, opts: { detail?: string } = {}): void {
    const info = this.info;
    if (!info) return;
    this.abortJudge();
    this.info = null;
    this.host.restoreTools();
    this.cb.onChange(null);
    this.cb.onEnded(reason, info, opts.detail);
  }

  private abortJudge(): void {
    this.judge?.abort();
    this.judge = null;
  }

  private now(): number {
    return (this.host.now ?? Date.now)();
  }
}
