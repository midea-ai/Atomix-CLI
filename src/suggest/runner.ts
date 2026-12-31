/**
 * 下一步建议 / 任务回顾的调度(docs/next-suggestion-v1.md §1 §3 §4)。
 *
 * - 自动:turn_end(completed 且有回复)→ 投影 → quick → 建议(+ 满足阈值时的回顾)。受 enabled 开关控制
 * - 手动:recap() → 只要回顾,不受开关与阈值影响;处理中也可用(末轮标 in progress)
 * - 结果绑定 (sessionId, turn):回来时会话已切换 / 已开新一轮 / 不在 idle → 自动结果丢弃
 * - 失败静默(自动);手动回顾失败交给 onRecapFailed
 * - 挂起(host.suspended,goal 期间):自动触发跳过,turn_start / 切会话 的清理照常;/recap 不受影响
 * - offer():外部(goal 限时结束时裁判写好的下一条)直接作为建议,受开关控制
 */
import type { Message } from 'atomix-core';
import type { QuickOptions, SessionLifecycleEvent } from '../sessionTypes';
import { projectHistory, OBSERVER } from './projection';

export const RECAP_MIN_TURNS = 10;
export const RECAP_MIN_DURATION_MS = 10 * 60_000;
/** 建议长度上限(与 SUGGEST_RULES 一致):含 CJK 按 50 字,否则 100 字符;按码点数,超长丢弃不截断 */
export const SUGGESTION_MAX_CJK = 50;
export const SUGGESTION_MAX_OTHER = 100;
const CJK = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff]/;
export const RECAP_MAX_CHARS = 2000;
export const LOG_AGENT_ID = 'suggest';

const SUGGEST_RULES = `Predict the single message the user is most likely to send next. Write it in the user's voice (as the user speaking to the agent, not as the agent), in the language the user has been using, as one line of at most 50 CJK characters or 100 other characters. If there is no clear next step, leave the tag empty. Do not explain.`;

const RECAP_RULES = `Write a short recap for a user returning to this session: 3-6 short lines covering what the task is, what has been done, the current state, and the likely next step. Use the language the user has been using. Plain text, no headings.`;

export const SYSTEM_SUGGEST = `${OBSERVER}\n\n${SUGGEST_RULES}\n\nOutput exactly:\n<suggestion>...</suggestion>`;
export const SYSTEM_SUGGEST_RECAP = `${OBSERVER}\n\n${SUGGEST_RULES}\n\n${RECAP_RULES}\n\nOutput exactly:\n<suggestion>...</suggestion>\n<catchup>...</catchup>`;
export const SYSTEM_RECAP = `${OBSERVER}\n\n${RECAP_RULES}\n\nOutput exactly:\n<catchup>...</catchup>`;

const tagged = (raw: string, tag: string): string | null => {
  const m = new RegExp(`<${tag}>([\\s\\S]*?)(?:</${tag}>|$)`).exec(raw);
  return m ? m[1] : null;
};

/** 建议只取第一行;去引号;空或超长 → null。没有任何标签的单行输出也当建议(对格式不稳的 quick 模型宽容) */
export function parseSuggestion(raw: string): string | null {
  const inner = tagged(raw, 'suggestion');
  let text: string;
  if (inner !== null) text = inner;
  else if (!/<\w+>/.test(raw) && raw.trim() && !raw.trim().includes('\n')) text = raw;
  else return null;
  const line = text.split('\n').map((l) => l.trim()).find(Boolean) ?? '';
  const unquoted = line.replace(/^["'“「](.*)["'”」]$/, '$1').trim(); // i18n-allow: CJK quote marks in a regex, not UI text
  const limit = CJK.test(unquoted) ? SUGGESTION_MAX_CJK : SUGGESTION_MAX_OTHER;
  if (!unquoted || [...unquoted].length > limit) return null;
  return unquoted;
}

/** 回顾:取 <catchup>;只要回顾时没有标签就用全文 */
export function parseRecap(raw: string, recapOnly: boolean): string | null {
  const inner = tagged(raw, 'catchup');
  const text = (inner ?? (recapOnly && !/<\w+>/.test(raw) ? raw : '')).trim();
  if (!text) return null;
  return text.length > RECAP_MAX_CHARS ? text.slice(0, RECAP_MAX_CHARS) + '…' : text;
}

export interface SuggestHost {
  history(): Message[];
  quick(opts: QuickOptions): Promise<string>;
  turns(): { turn: number; processing: boolean };
  sessionId(): string;
  cwd: string;
  /** 投影字符预算(quick 模型上下文的一半,按 1 字符 ≈ 1 token 保守估) */
  maxChars?: () => number | undefined;
  now?: () => number;
  /** true = 自动建议挂起(goal 期间:裁判的 <next> 已覆盖建议的全部用途,再算一次是浪费) */
  suspended?: () => boolean;
}

export interface SuggestCallbacks {
  /** null = 清掉当前建议 */
  onSuggestion(text: string | null): void;
  onRecap(text: string, source: 'auto' | 'manual'): void;
  onRecapFailed?(message: string): void;
}

export type RecapStart = 'started' | 'empty';

export class SuggestRunner {
  private enabled: boolean;
  private auto: AbortController | null = null;
  private manual: AbortController | null = null;
  private startedAt = new Map<number, number>();
  private hasSuggestion = false;

  constructor(private host: SuggestHost, private cb: SuggestCallbacks, opts: { enabled: boolean }) {
    this.enabled = opts.enabled;
  }

  get isEnabled(): boolean { return this.enabled; }

  setEnabled(on: boolean): void {
    this.enabled = on;
    if (!on) {
      this.abortAuto();
      this.clearSuggestion();
    }
  }

  handle(e: SessionLifecycleEvent): void {
    switch (e.type) {
      case 'turn_start':
        this.abortAuto();
        this.clearSuggestion();
        this.startedAt.clear();
        this.startedAt.set(e.turn, this.now());
        return;
      case 'turn_end':
        if (e.outcome === 'completed' && e.lastMessage !== null && this.enabled && !this.host.suspended?.()) void this.runAuto(e.turn);
        return;
      case 'session_switched':
        this.abortAuto();
        this.manual?.abort();
        this.manual = null;
        this.clearSuggestion();
        this.startedAt.clear();
        return;
    }
  }

  /** 外部给的现成建议(goal 限时结束时裁判写好的 <next>):不发请求;关着开关 / 空文本 → 忽略 */
  offer(text: string): void {
    const trimmed = text.trim();
    if (!this.enabled || !trimmed) return;
    this.abortAuto();
    this.hasSuggestion = true;
    this.cb.onSuggestion(trimmed);
  }

  /** 手动回顾:独立于开关;再次调用取消上一次 */
  recap(): RecapStart {
    this.manual?.abort();
    const { processing } = this.host.turns();
    const proj = projectHistory(this.host.history(), { cwd: this.host.cwd, inProgress: processing, maxChars: this.host.maxChars?.() });
    if (proj.blocks.length === 0) return 'empty';
    const ac = new AbortController();
    this.manual = ac;
    const sessionId = this.host.sessionId();
    this.host.quick({ system: SYSTEM_RECAP, prompt: proj.blocks, signal: ac.signal, logAgentId: LOG_AGENT_ID }).then(
      (raw) => {
        if (ac.signal.aborted || this.host.sessionId() !== sessionId) return;
        this.manual = null;
        const recap = parseRecap(raw, true);
        if (recap) this.cb.onRecap(recap, 'manual');
        else this.cb.onRecapFailed?.('empty response');
      },
      (err) => {
        if (ac.signal.aborted) return;
        this.manual = null;
        this.cb.onRecapFailed?.(err instanceof Error ? err.message : String(err));
      },
    );
    return 'started';
  }

  dispose(): void {
    this.abortAuto();
    this.manual?.abort();
    this.manual = null;
  }

  private async runAuto(turn: number): Promise<void> {
    this.abortAuto();
    const proj = projectHistory(this.host.history(), { cwd: this.host.cwd, maxChars: this.host.maxChars?.() });
    if (proj.blocks.length === 0) return;
    const started = this.startedAt.get(turn);
    const wantRecap = proj.userTurns > RECAP_MIN_TURNS && started !== undefined && this.now() - started > RECAP_MIN_DURATION_MS;
    const ac = new AbortController();
    this.auto = ac;
    const sessionId = this.host.sessionId();
    let raw: string;
    try {
      raw = await this.host.quick({ system: wantRecap ? SYSTEM_SUGGEST_RECAP : SYSTEM_SUGGEST, prompt: proj.blocks, signal: ac.signal, logAgentId: LOG_AGENT_ID });
    } catch {
      if (this.auto === ac) this.auto = null;
      return;
    }
    if (this.auto === ac) this.auto = null;
    const t = this.host.turns();
    if (ac.signal.aborted || !this.enabled || this.host.sessionId() !== sessionId || t.turn !== turn || t.processing) return;
    const suggestion = parseSuggestion(raw);
    if (suggestion) {
      this.hasSuggestion = true;
      this.cb.onSuggestion(suggestion);
    }
    if (wantRecap) {
      const recap = parseRecap(raw, false);
      if (recap) this.cb.onRecap(recap, 'auto');
    }
  }

  private abortAuto(): void {
    this.auto?.abort();
    this.auto = null;
  }

  private clearSuggestion(): void {
    if (!this.hasSuggestion) return;
    this.hasSuggestion = false;
    this.cb.onSuggestion(null);
  }

  private now(): number {
    return (this.host.now ?? Date.now)();
  }
}
