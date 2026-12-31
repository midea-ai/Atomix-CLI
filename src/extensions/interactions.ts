/**
 * 权限 / 提问 / 表单请求的统一登记表(docs/modality-extension-v1.md A8):键盘与扩展共用,
 * 一次性结算(第一个应答者赢),按 requestId 精确移除,每次结算发 interaction_resolved。
 */

export type InteractionKind = 'permission' | 'question' | 'form';

export interface PendingInteraction {
  requestId: string;
  kind: InteractionKind;
  agentId: string;
  toolName?: string;
  title?: string;
}

export interface InteractionResolved {
  requestId: string;
  kind: InteractionKind;
  by: string; // 'keyboard' | 'extension:<name>' | 'invalidated'
  reason?: string;
}

interface Entry extends PendingInteraction {
  respond: (answer: unknown) => void;
}

export class InteractionRegistry {
  private readonly entries = new Map<string, Entry>();
  private readonly counters: Record<InteractionKind, number> = { permission: 0, question: 0, form: 0 };
  onResolved: ((e: InteractionResolved) => void) | null = null;

  register(kind: InteractionKind, data: { agentId: string; toolName?: string; title?: string }, respond: (answer: unknown) => void): string {
    const prefix = kind === 'permission' ? 'perm' : kind;
    const requestId = `${prefix}-${++this.counters[kind]}`;
    this.entries.set(requestId, { requestId, kind, agentId: data.agentId, toolName: data.toolName, title: data.title, respond });
    return requestId;
  }

  has(requestId: string): boolean {
    return this.entries.has(requestId);
  }

  get(requestId: string): PendingInteraction | undefined {
    const e = this.entries.get(requestId);
    return e ? { requestId: e.requestId, kind: e.kind, agentId: e.agentId, toolName: e.toolName, title: e.title } : undefined;
  }

  /** 一次性结算:不存在 / 已结算 → false。成功时先移除、再调 respond、再发 interaction_resolved */
  resolve(requestId: string, answer: unknown, by: string): boolean {
    const e = this.entries.get(requestId);
    if (!e) return false;
    this.entries.delete(requestId);
    try {
      e.respond(answer);
    } finally {
      this.onResolved?.({ requestId, kind: e.kind, by });
    }
    return true;
  }

  /** 全部作废(turn_end / 中断 / 会话切换):不调 respond;每项发 interaction_resolved by:'invalidated'。返回作废的 id */
  invalidate(reason: string): string[] {
    const ids = [...this.entries.keys()];
    const list = [...this.entries.values()];
    this.entries.clear();
    for (const e of list) this.onResolved?.({ requestId: e.requestId, kind: e.kind, by: 'invalidated', reason });
    return ids;
  }

  list(): PendingInteraction[] {
    return [...this.entries.values()].map(({ respond: _r, ...rest }) => rest);
  }

  get size(): number {
    return this.entries.size;
  }
}
