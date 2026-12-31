/**
 * 扩展通道的消息层(docs/modality-extension-v1.md A3):三分类(请求 / 响应 / 通知)、id 分配、超时、cancel、
 * 断连结算、每扩展速率上限。与传输无关——只依赖 `write(msg)` 出、`receive(msg)` 入,可单测。
 *
 * 不变量:
 * - 收到的每个请求**恰好一条响应**:处理器返回 → ok;抛 RpcError → 对应 error;抛其他 → internal;
 *   对端 cancel 后处理器仍在跑 → 处理器自己看 signal;来得及就抛 cancelled,做完了就回正常结果。
 * - 发出的每个请求由本端计时:超时自行结算 timeout 并发 cancel;迟到的响应静默丢弃。
 * - 速率超限:请求回 busy(reason:'rate'),通知静默丢;每类第一次超限回调一次(notice 一次)。
 */

export type RpcErrorType =
  | 'args' | 'forbidden' | 'not_found' | 'busy' | 'stale' | 'failed' | 'timeout' | 'cancelled' | 'unavailable' | 'exited' | 'internal';

export class RpcError extends Error {
  constructor(readonly type: RpcErrorType, message: string, readonly reason?: string) {
    super(message);
    this.name = 'RpcError';
  }
  toShape(): { type: RpcErrorType; message: string; reason?: string } {
    return this.reason ? { type: this.type, message: this.message, reason: this.reason } : { type: this.type, message: this.message };
  }
}

export interface RpcRequest { type: string; id: string; [k: string]: unknown }
export interface RpcNotification { type: string; [k: string]: unknown }

export type RpcIncoming = RpcRequest | RpcNotification;

/** 每类请求的滑动窗口上限(次 / 分钟) */
export interface RpcLimits { input: number; quick: number; control: number; other: number }
export const DEFAULT_LIMITS: RpcLimits = { input: 10, quick: 20, control: 10, other: 120 };

export type LimitCategory = keyof RpcLimits;

export function limitCategory(type: string): LimitCategory {
  if (type === 'input.submit' || type === 'input.draft') return 'input';
  if (type === 'llm.quick') return 'quick';
  if (type === 'session.interrupt' || type === 'session.permit') return 'control';
  return 'other';
}

/** 一分钟滑动窗口计数(每类独立) */
export class RateLimiter {
  private readonly hits = new Map<LimitCategory, number[]>();
  constructor(private readonly limits: RpcLimits, private readonly windowMs = 60_000, private readonly now: () => number = Date.now) {}

  /** 记一次;返回是否在上限内 */
  allow(category: LimitCategory): boolean {
    const t = this.now();
    const arr = this.hits.get(category) ?? [];
    while (arr.length && t - arr[0] >= this.windowMs) arr.shift();
    this.hits.set(category, arr);
    if (arr.length >= this.limits[category]) return false;
    arr.push(t);
    return true;
  }
}

export interface RequestContext {
  /** 对端已 cancel 时触发;处理器可据此提前结束 */
  signal: AbortSignal;
}

export interface RpcEndpointOptions {
  /** 写一条消息给对端(传输层负责序列化 / 排队) */
  write: (msg: Record<string, unknown>) => void;
  /** 本端分配的 id 前缀:宿主 'h'、扩展 'e' */
  idPrefix: string;
  /** 收到对端请求;返回 result 或抛 RpcError */
  onRequest: (req: RpcRequest, ctx: RequestContext) => Promise<unknown> | unknown;
  /** 收到对端通知 */
  onNotify?: (msg: RpcNotification) => void;
  /** 对端请求 / 通知的速率上限;缺省 DEFAULT_LIMITS */
  limits?: RpcLimits;
  /** 某类首次超限(整个端点生命周期只回调一次 / 类) */
  onRateExceeded?: (category: LimitCategory, type: string) => void;
  /** 计时器与时钟(测试注入) */
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (h: unknown) => void;
}

interface Pending {
  resolve: (v: unknown) => void;
  reject: (e: RpcError) => void;
  timer: unknown;
  type: string;
}

export class RpcEndpoint {
  private seq = 0;
  private readonly pending = new Map<string, Pending>();
  /** 对端在途请求的取消器(收到 cancel 时 abort) */
  private readonly inbound = new Map<string, AbortController>();
  private readonly limiter: RateLimiter;
  private readonly warned = new Set<LimitCategory>();
  private closed = false;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (h: unknown) => void;

  constructor(private readonly opts: RpcEndpointOptions) {
    this.limiter = new RateLimiter(opts.limits ?? DEFAULT_LIMITS);
    this.setTimer = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = opts.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
  }

  get pendingCount(): number {
    return this.pending.size;
  }

  /** 发请求;超时 → reject RpcError('timeout') 并向对端发 cancel */
  request<T = unknown>(type: string, params: Record<string, unknown>, timeoutMs: number): Promise<T> {
    if (this.closed) return Promise.reject(new RpcError('exited', `peer is gone; cannot send ${type}`));
    const id = `${this.opts.idPrefix}${++this.seq}`;
    return new Promise<T>((resolve, reject) => {
      const timer = this.setTimer(() => {
        if (!this.pending.delete(id)) return;
        this.safeWrite({ type: 'cancel', id });
        reject(new RpcError('timeout', `${type} timed out after ${timeoutMs} ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer, type });
      this.safeWrite({ type, id, ...params });
    });
  }

  /** 取消本端发出的在途请求:本地立即以 cancelled 结算,并通知对端 */
  cancel(id: string): void {
    const p = this.pending.get(id);
    if (!p) return;
    this.pending.delete(id);
    this.clearTimer(p.timer);
    this.safeWrite({ type: 'cancel', id });
    p.reject(new RpcError('cancelled', `${p.type} cancelled by caller`));
  }

  /** 最近一次 request 分配的 id(调用方需要 cancel 时用) */
  get lastRequestId(): string {
    return `${this.opts.idPrefix}${this.seq}`;
  }

  notify(type: string, fields: Record<string, unknown> = {}): void {
    if (this.closed) return;
    this.safeWrite({ type, ...fields });
  }

  /** 传输层收到一条已解析的消息 */
  receive(raw: unknown): void {
    if (this.closed || !raw || typeof raw !== 'object') return;
    const msg = raw as Record<string, unknown>;
    const type = msg.type;
    if (typeof type !== 'string') return;
    if (type === 'response') {
      this.onResponse(msg);
      return;
    }
    if (type === 'cancel') {
      const id = msg.id;
      if (typeof id === 'string') this.inbound.get(id)?.abort();
      return;
    }
    const id = msg.id;
    if (id === undefined) {
      if (!this.limiter.allow(limitCategory(type))) {
        this.warnRate(limitCategory(type), type);
        return; // 通知超限静默丢
      }
      this.opts.onNotify?.(msg as RpcNotification);
      return;
    }
    if (typeof id !== 'string' && typeof id !== 'number') return;
    const sid = String(id);
    const cat = limitCategory(type);
    if (!this.limiter.allow(cat)) {
      this.warnRate(cat, type);
      this.respondError(sid, new RpcError('busy', `rate limit for ${cat} requests exceeded`, 'rate'));
      return;
    }
    void this.handleRequest({ ...msg, id: sid, type } as RpcRequest);
  }

  private async handleRequest(req: RpcRequest): Promise<void> {
    const ac = new AbortController();
    this.inbound.set(req.id, ac);
    try {
      const result = await this.opts.onRequest(req, { signal: ac.signal });
      this.respondOk(req.id, result);
    } catch (e) {
      if (e instanceof RpcError) this.respondError(req.id, e);
      else if (ac.signal.aborted) this.respondError(req.id, new RpcError('cancelled', `${req.type} cancelled`));
      else this.respondError(req.id, new RpcError('internal', e instanceof Error ? e.message : String(e)));
    } finally {
      this.inbound.delete(req.id);
    }
  }

  private onResponse(msg: Record<string, unknown>): void {
    const id = typeof msg.id === 'string' ? msg.id : typeof msg.id === 'number' ? String(msg.id) : null;
    if (id === null) return;
    const p = this.pending.get(id);
    if (!p) return; // 迟到 / 已取消 / 已超时:静默丢弃
    this.pending.delete(id);
    this.clearTimer(p.timer);
    if (msg.ok === true) {
      p.resolve(msg.result);
      return;
    }
    const err = (msg.error ?? {}) as { type?: unknown; message?: unknown; reason?: unknown };
    const type = typeof err.type === 'string' ? (err.type as RpcErrorType) : 'internal';
    p.reject(new RpcError(type, typeof err.message === 'string' ? err.message : `${p.type} failed`, typeof err.reason === 'string' ? err.reason : undefined));
  }

  private respondOk(id: string, result: unknown): void {
    this.safeWrite({ type: 'response', id, ok: true, result: result ?? {} });
  }

  private respondError(id: string, e: RpcError): void {
    this.safeWrite({ type: 'response', id, ok: false, error: e.toShape() });
  }

  private warnRate(cat: LimitCategory, type: string): void {
    if (this.warned.has(cat)) return;
    this.warned.add(cat);
    this.opts.onRateExceeded?.(cat, type);
  }

  private safeWrite(msg: Record<string, unknown>): void {
    if (this.closed) return;
    try {
      this.opts.write(msg);
    } catch {
      // 写端已死:由传输层的 close 路径结算
    }
  }

  /**
   * 断连结算(A3):本端所有在途请求以 `type` 结算(扩展退出 → exited;宿主关闭 → cancelled),
   * 对端在途请求全部 abort(处理器自行收尾,响应无人收)。之后拒绝一切收发。
   */
  close(type: 'exited' | 'cancelled' = 'exited'): void {
    if (this.closed) return;
    this.closed = true;
    for (const [id, p] of this.pending) {
      this.clearTimer(p.timer);
      p.reject(new RpcError(type, `${p.type} (${id}) settled: peer ${type}`));
    }
    this.pending.clear();
    for (const ac of this.inbound.values()) ac.abort();
    this.inbound.clear();
  }
}
