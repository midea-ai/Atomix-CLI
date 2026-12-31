import type { BtwEvent, BtwScope } from 'atomix-core';

export interface BtwReplOutput { threadId: string; kind: 'text' | 'reset' | 'ended' | 'error'; text: string }

/** Serializes side output around readline prompts; permission answers own the terminal. */
export class ReplBtwStream {
  private sessionId = '';
  private scope: BtwScope | null = null;
  private retired = new Set<string>();
  private emitted = '';
  private latest = '';
  private queue: BtwReplOutput[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  constructor(private readonly write: (output: BtwReplOutput[]) => void, private readonly canWrite: () => boolean) {}
  bind(sessionId: string): void {
    this.dispose();
    this.sessionId = sessionId;
    this.scope = null;
    this.retired.clear();
    this.emitted = this.latest = '';
  }
  event(event: BtwEvent): void {
    if (event.sessionId !== this.sessionId || this.retired.has(event.requestId)) return;
    if (this.scope && (this.scope.requestId !== event.requestId || this.scope.threadId !== event.threadId || this.scope.generation !== event.generation)) return;
    this.scope ??= event;
    if (event.type === 'btw:chunk') {
      if (event.chunk.type === 'thinking') return;
      if (event.chunk.type === 'reset') {
        this.latest = this.emitted = '';
        this.queue.push({ threadId: event.threadId, kind: 'reset', text: '' });
      } else this.latest = event.chunk.content;
    } else if (event.type === 'btw:message' && event.message.type === 'assistant') {
      this.latest = event.message.message.content.filter(block => block.type === 'text').map(block => block.text).join('');
      this.enqueueText();
      this.latest = this.emitted = '';
    } else if (event.type === 'btw:ended') {
      this.enqueueText();
      this.queue.push({ threadId: event.threadId, kind: 'ended', text: event.status });
      this.retired.add(event.requestId);
      this.scope = null;
      this.latest = this.emitted = '';
    } else return;
    this.schedule();
  }
  private enqueueText(): void {
    if (!this.scope || this.latest === this.emitted) return;
    const incremental = this.latest.startsWith(this.emitted);
    if (!incremental) this.queue.push({ threadId: this.scope.threadId, kind: 'reset', text: '' });
    const text = incremental ? this.latest.slice(this.emitted.length) : this.latest;
    if (text) this.queue.push({ threadId: this.scope.threadId, kind: 'text', text });
    this.emitted = this.latest;
  }
  error(threadId: string, text: string): void {
    this.queue.push({ threadId, kind: 'error', text });
    this.schedule();
  }
  flush(): void {
    if (!this.canWrite()) { this.schedule(); return; }
    this.enqueueText();
    const output = this.queue.splice(0);
    if (output.length) this.write(output);
  }
  private schedule(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => { this.timer = null; this.flush(); }, 100);
    this.timer.unref();
  }
  dispose(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.queue = [];
  }
}
