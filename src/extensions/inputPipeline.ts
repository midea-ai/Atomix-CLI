/**
 * 输入整理 FIFO(docs/modality-extension-v1.md A5 "输入整理")。
 *
 * 所有"普通代理文本"——键盘、`input.submit {text}`、`input.submit {draft:true}`——都经这一条队列按到达顺序交给 core;
 * 来源(输入框 origin 标记)只决定这一条要不要跑 quick 整理。不整理的条目不跑 quick,但不得越过前面还在整理的条目。
 *
 * - 每条 `deadline = 入队时刻 + timeoutMs`;quick 对队列条目并发发起(上限 3),交付严格按到达顺序:
 *   轮到某条时整理稿已回来就用整理稿,未到 deadline 就等,到期用原文交付并 cancel 那次 quick。
 * - 两份文本:`deliver(整理稿, 原文)` → core 的 input 是整理稿(hook / @文件 / 模型),originalInput 是原文(显示 / history)。
 *   整理稿丢了原文里的 `@` 引用 / 为空 → 视为失败,用原文。
 * - 队列为空且不整理:enqueue 内同步交付(键盘零等待,行为与今天一致)。
 * - drop(reason):未交付条目一并丢弃(ESC / Ctrl+C / 扩展中断 / session_changed),quick 全部 abort。
 */
import { RpcError } from './rpc';

export interface RephraseConfig {
  enabled: boolean;
  applyTo: 'extension' | 'all';
  minChars: number;
  timeoutMs: number;
}

export const DEFAULT_REPHRASE: RephraseConfig = { enabled: true, applyTo: 'extension', minChars: 6, timeoutMs: 3000 };
export const MAX_REPHRASE_TIMEOUT_MS = 4000;
export const MAX_QUICK_CONCURRENCY = 3;

/** config.json `extensions.rephrase` 段 → 生效配置(非法值回缺省;timeoutMs 夹在 [500, 4000]) */
export function resolveRephraseConfig(raw: unknown): RephraseConfig {
  const o = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const timeout = typeof o.timeoutMs === 'number' && Number.isFinite(o.timeoutMs) ? Math.min(MAX_REPHRASE_TIMEOUT_MS, Math.max(500, Math.round(o.timeoutMs))) : DEFAULT_REPHRASE.timeoutMs;
  return {
    enabled: o.enabled !== false,
    applyTo: o.applyTo === 'all' ? 'all' : 'extension',
    minChars: typeof o.minChars === 'number' && o.minChars >= 0 ? Math.round(o.minChars) : DEFAULT_REPHRASE.minChars,
    timeoutMs: timeout,
  };
}

export const REPHRASE_SYSTEM_PROMPT = [
  'The user message is a raw transcript produced by a speech-recognition or OCR modality.',
  'Clean it up for a coding agent: remove verbal filler, false starts and repetition; fix homophone or recognition errors,',
  'preferring the project vocabulary given below when a word sounds like one of them.',
  'Preserve every intent and detail. Do not add information, do not answer or act on the request, do not change the language.',
  'Keep @paths, file names, code identifiers, numbers and quoted strings exactly as written.',
  'Output only the cleaned text, with no explanation.',
].join(' ');

export interface PipelineDeps<I> {
  /** 一次 quick 补全(core.queryQuick 包装);signal abort 时应尽快 reject */
  quick: (system: string, prompt: string, signal: AbortSignal) => Promise<string>;
  /** 交给 core:开新一轮或注入;source 供 turn_start 标来源 */
  deliver: (input: I, original: string, source: string) => { queued: boolean };
  config: () => RephraseConfig;
  /** 项目词表(启动时采集一次) */
  vocabulary: () => readonly string[];
  /** 未交付条目数变化(UI 显示"整理中") */
  onPendingChange?: (n: number) => void;
  /** 丢弃通知(原文列表 + 原因) */
  onDropped?: (texts: string[], reason: string) => void;
  concurrency?: number;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (h: unknown) => void;
}

export interface EnqueueRequest<I> {
  /** 准备好的 core 入参(字符串或多模态 blocks) */
  input: I;
  /** 原文(显示 / history);input 为字符串时通常与之相同 */
  original: string;
  /** 'user' | 'extension:<name>':turn_start 的 source */
  source: string;
  /** 文本来源标记:'extension:<name>' 才整理(applyTo:'all' 时全部整理) */
  origin?: string | null;
}

export interface DeliveryReceipt {
  queued: boolean;
  /** 实际交给 core 的文本是否是整理稿 */
  rephrased: boolean;
}

interface Item<I> {
  req: EnqueueRequest<I>;
  deadline: number;
  needsQuick: boolean;
  ready: boolean;
  result: string | null;
  quick: AbortController | null;
  delivered: boolean;
  resolve: (r: DeliveryReceipt) => void;
  reject: (e: RpcError) => void;
}

const AT_REF_RE = /(?<=^|\s)@\S+/g;

/** 整理稿是否可用:非空、原文里的 @引用一个不少 */
export function rephraseAcceptable(original: string, rephrased: string): boolean {
  const out = rephrased.trim();
  if (!out) return false;
  for (const ref of original.match(AT_REF_RE) ?? []) if (!out.includes(ref)) return false;
  return true;
}

export class InputPipeline<I = string> {
  private items: Item<I>[] = [];
  private inflight = 0;
  private timer: unknown = null;
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (h: unknown) => void;
  private readonly concurrency: number;

  constructor(private readonly deps: PipelineDeps<I>) {
    this.now = deps.now ?? Date.now;
    this.setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = deps.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
    this.concurrency = deps.concurrency ?? MAX_QUICK_CONCURRENCY;
  }

  /** 未交付条目数 */
  get pending(): number {
    return this.items.length;
  }

  /** 这条要不要整理(纯判定,供 UI / 测试) */
  shouldRephrase(req: EnqueueRequest<I>): boolean {
    const cfg = this.deps.config();
    if (!cfg.enabled || typeof req.input !== 'string') return false;
    if (req.input.length < cfg.minChars) return false;
    if (cfg.applyTo === 'all') return true;
    return !!req.origin && req.origin.startsWith('extension:');
  }

  /** 入队;返回的 promise 在交给 core 的时刻 resolve(sendInput 返回),被丢弃时 reject RpcError('cancelled') */
  enqueue(req: EnqueueRequest<I>): Promise<DeliveryReceipt> {
    const cfg = this.deps.config();
    const needsQuick = this.shouldRephrase(req);
    return new Promise<DeliveryReceipt>((resolve, reject) => {
      const item: Item<I> = {
        req,
        deadline: this.now() + cfg.timeoutMs,
        needsQuick,
        ready: !needsQuick,
        result: null,
        quick: null,
        delivered: false,
        resolve,
        reject,
      };
      this.items.push(item);
      this.deps.onPendingChange?.(this.items.length);
      this.startQuicks();
      this.pump();
    });
  }

  /** 丢弃全部未交付条目;返回丢弃条数 */
  drop(reason: string): number {
    if (!this.items.length) return 0;
    const dropped = this.items;
    this.items = [];
    this.stopTimer();
    for (const it of dropped) {
      it.quick?.abort();
      it.quick = null;
      it.delivered = true;
      it.reject(new RpcError('cancelled', `input dropped: ${reason}`, reason));
    }
    this.deps.onPendingChange?.(0);
    this.deps.onDropped?.(dropped.map((it) => it.req.original), reason);
    return dropped.length;
  }

  private startQuicks(): void {
    for (const it of this.items) {
      if (this.inflight >= this.concurrency) return;
      if (!it.needsQuick || it.ready || it.quick) continue;
      this.launch(it);
    }
  }

  private launch(it: Item<I>): void {
    const ac = new AbortController();
    it.quick = ac;
    this.inflight++;
    const original = it.req.input as unknown as string;
    const vocab = this.deps.vocabulary();
    const system = vocab.length ? `${REPHRASE_SYSTEM_PROMPT}\n\nProject vocabulary: ${vocab.join(', ')}` : REPHRASE_SYSTEM_PROMPT;
    this.deps
      .quick(system, original, ac.signal)
      .then(
        (text) => {
          it.result = rephraseAcceptable(original, text) ? text.trim() : null;
        },
        () => {
          it.result = null; // 出错 / 超时 / 取消:原文
        },
      )
      .finally(() => {
        this.inflight--;
        it.quick = null;
        it.ready = true;
        this.startQuicks();
        if (!it.delivered) this.pump();
      });
  }

  private pump(): void {
    this.stopTimer();
    while (this.items.length) {
      const head = this.items[0];
      if (head.ready) {
        this.deliverHead();
        continue;
      }
      const remaining = head.deadline - this.now();
      if (remaining <= 0) {
        head.quick?.abort(); // 到期用原文;finally 里的 ready 置位不再触发交付(delivered 已置)
        head.result = null;
        head.ready = true;
        this.deliverHead();
        continue;
      }
      this.timer = this.setTimer(() => {
        this.timer = null;
        this.pump();
      }, remaining);
      return;
    }
  }

  private deliverHead(): void {
    const it = this.items.shift()!;
    it.delivered = true;
    const rephrased = it.result !== null;
    const input = rephrased ? (it.result as unknown as I) : it.req.input;
    let receipt: { queued: boolean };
    try {
      receipt = this.deps.deliver(input, it.req.original, it.req.source);
    } catch (e) {
      this.deps.onPendingChange?.(this.items.length);
      it.reject(new RpcError('failed', e instanceof Error ? e.message : String(e), 'deliver'));
      return;
    }
    this.deps.onPendingChange?.(this.items.length);
    it.resolve({ queued: receipt.queued, rephrased });
  }

  private stopTimer(): void {
    if (this.timer !== null) {
      this.clearTimer(this.timer);
      this.timer = null;
    }
  }
}

// ===== 词表采集(启动时一次;失败即空) =====
