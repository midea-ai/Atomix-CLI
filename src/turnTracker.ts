/**
 * 轮次编号与结果判定(docs/modality-extension-v1.md A6)。宿主掌握系统事实,扩展不推断。
 *
 * - state idle→processing:turn += 1,发 turn_start { turn, source }
 * - 本轮内 main 的 message:complete(content 非空)→ 记 lastMainMessage(覆盖式)
 * - processing→idle:发 turn_end { turn, outcome, lastMessage }:
 *   1. 本轮内宿主调过 interruptSession(markInterrupt 先置标记)→ interrupted
 *   2. 本轮内见过 session:error → failed
 *   3. core 明确携带 branched → branched
 *   4. 否则 completed
 * - turn 是宿主进程内单调计数,跨会话不重置(旧会话的 expectedTurn 在新会话里永远 stale)。
 */

export type TurnOutcome = 'completed' | 'interrupted' | 'failed' | 'branched';

export interface TurnInfo {
  turn: number;
  startedAt: number;
  source?: string;
  outcome?: TurnOutcome;
  /** 只在 completed 时带内容,其余 null */
  lastMessage?: string | null;
}

export interface TurnStartEvent { type: 'turn_start'; turn: number; source: string }
export interface TurnEndEvent { type: 'turn_end'; turn: number; outcome: TurnOutcome; lastMessage: string | null }

export interface TurnSnapshot {
  processing: boolean;
  turn: number;
  currentTurn: { turn: number; startedAt: number } | null;
  lastTurn: { turn: number; outcome: TurnOutcome; lastMessage: string | null } | null;
}

export class TurnTracker {
  private _turn = 0;
  private _processing = false;
  private current: TurnInfo | null = null;
  private last: TurnInfo | null = null;
  private interruptFlag = false;
  private errorFlag = false;
  private lastMain: string | null = null;
  private pendingSource: string | null = null;

  onTurnStart: ((e: TurnStartEvent) => void) | null = null;
  onTurnEnd: ((e: TurnEndEvent) => void) | null = null;

  constructor(private readonly now: () => number = Date.now) {}

  /** 当前轮号(空闲时 = 上一轮号) */
  get turn(): number {
    return this._turn;
  }

  get processing(): boolean {
    return this._processing;
  }

  /** 调 interruptSession **之前**调用(core 同步发 idle,标记必须先置) */
  markInterrupt(): void {
    if (this._processing) this.interruptFlag = true;
  }

  /** 下一次 turn_start 的来源:'user' | 'extension:<name>';开新一轮前置 */
  markSource(source: string): void {
    this.pendingSource = source;
  }

  onState(state: string, terminalOutcome?: 'branched'): void {
    const processing = state === 'processing';
    if (processing === this._processing) return;
    this._processing = processing;
    if (processing) {
      this._turn += 1;
      this.interruptFlag = false;
      this.errorFlag = false;
      this.lastMain = null;
      const source = this.pendingSource ?? 'user';
      this.pendingSource = null;
      this.current = { turn: this._turn, startedAt: this.now(), source };
      this.onTurnStart?.({ type: 'turn_start', turn: this._turn, source });
      return;
    }
    const outcome: TurnOutcome = this.interruptFlag ? 'interrupted' : this.errorFlag ? 'failed' : terminalOutcome === 'branched' ? 'branched' : 'completed';
    const lastMessage = outcome === 'completed' ? this.lastMain : null;
    const cur = this.current ?? { turn: this._turn, startedAt: this.now() };
    this.last = { ...cur, outcome, lastMessage };
    this.current = null;
    this.onTurnEnd?.({ type: 'turn_end', turn: cur.turn, outcome, lastMessage });
  }

  onMessageComplete(agentId: string, content: string): void {
    if (agentId !== 'main' || !this._processing) return;
    if (content && content.trim()) this.lastMain = content;
  }

  onError(): void {
    if (this._processing) this.errorFlag = true;
  }

  snapshot(): TurnSnapshot {
    return {
      processing: this._processing,
      turn: this._turn,
      currentTurn: this.current ? { turn: this.current.turn, startedAt: this.current.startedAt } : null,
      lastTurn: this.last ? { turn: this.last.turn, outcome: this.last.outcome!, lastMessage: this.last.lastMessage ?? null } : null,
    };
  }
}
