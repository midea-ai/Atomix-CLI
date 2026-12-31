import type { AtomixCore, BtwEvent, BtwScope, BtwThreadRecord } from 'atomix-core';
import { BtwCommandError, parseBtwCommand } from '../btwCommand';
import { DraftStore } from './draftStore';
import { formatBtwToolDetail } from './btwToolDetail';
import { errText, tFor } from '../errText';

export interface BtwView {
  open: boolean;
  mode: 'detail' | 'list';
  threads: BtwThreadRecord[];
  selected: string | null;
  listIndex: number;
  running: BtwScope | null;
  stream: string;
  error: string | null;
  scroll: number | null;
  unread: boolean;
  latestCheckpointId: string | null;
  expandedTools: number[];
  toolDetails: Record<number, string>;
}
export const emptyBtwView = (): BtwView => ({
  open: false, mode: 'detail', threads: [], selected: null, listIndex: 0,
  running: null, stream: '', error: null, scroll: null, unread: false, latestCheckpointId: null, expandedTools: [], toolDetails: {},
});

/** Owns side-chat focus and drafts; never submits to the main session. */
export class BtwController {
  private state = emptyBtwView();
  private sessionId = '';
  private readonly retired = new Set<string>();
  private readonly drafts = new Map<string, DraftStore>();
  private readonly histories = new Map<string, string[]>();
  private readonly toolExpansions = new Map<string, number[]>();
  constructor(private readonly core: AtomixCore, private readonly changed: (state: BtwView) => void) {
    for (const type of ['btw:chunk', 'btw:message', 'btw:usage', 'btw:tool', 'btw:ended']) {
      core.on<BtwEvent>(type, event => this.event(event));
    }
    core.on<{ sessionId: string; checkpointId: string }>('checkpoint:committed', event => {
      if (event.sessionId === this.sessionId) this.set({ latestCheckpointId: event.checkpointId });
    });
  }
  private get tr() { return tFor(typeof this.core.getLocale === 'function' ? this.core : undefined); }
  private errorText(error: unknown): string {
    return error instanceof BtwCommandError ? this.tr('cli.btw.invalidCommand')
      : errText(error, typeof this.core.getLocale === 'function' ? this.core : undefined);
  }
  get(): BtwView { return this.state; }
  bind(sessionId: string): void {
    if (this.sessionId === sessionId) return;
    this.sessionId = sessionId;
    this.retired.clear();
    this.state = emptyBtwView();
    this.changed(this.state);
  }
  draft(): DraftStore {
    const key = `${this.sessionId}:${this.state.selected ?? 'new'}`;
    if (!this.drafts.has(key)) this.drafts.set(key, new DraftStore());
    return this.drafts.get(key)!;
  }
  history(): string[] { return this.histories.get(`${this.sessionId}:${this.state.selected}`) ?? []; }
  private refresh(): void {
    this.set({ threads: this.core.listBtw().sort((a, b) => b.updatedAt - a.updatedAt || b.createdSequence - a.createdSequence) });
  }
  command(input: string): void {
    try {
      const command = parseBtwCommand(input);
      if (command.action === 'tool') { this.toggleTool(command.index); return; }
      if (command.action === 'question') { this.submit(command.question, true); return; }
      if (command.action === 'cancel') { this.core.cancelBtw(); return; }
      if (command.action === 'close') { this.close(); return; }
      this.refresh();
      if (command.action === 'list') { this.set({ open: true, mode: 'list', listIndex: 0, error: null }); return; }
      const id = (command.action === 'open' ? command.threadId : undefined) ?? this.state.selected ?? this.state.threads[0]?.threadId;
      if (id) this.open(id);
      else this.set({ open: true, mode: 'list', error: null });
    } catch (error) { this.set({ open: true, error: this.errorText(error) }); }
  }
  submit(question: string, newThread = false): void {
    const previousDraft = this.draft();
    try {
      if (this.state.running) throw new Error(this.tr('cli.btw.busy'));
      const scope = this.core.requestBtw(question, newThread ? undefined : this.state.selected ?? undefined);
      const key = `${this.sessionId}:${scope.threadId}`;
      this.histories.set(key, [question, ...(this.histories.get(key) ?? [])].slice(0, 50));
      this.set({ open: true, mode: 'detail', selected: scope.threadId, running: scope, stream: '', scroll: null, error: null, unread: false,
        expandedTools: this.toolExpansions.get(key) ?? [], toolDetails: newThread ? {} : this.state.toolDetails });
      this.refresh();
    } catch (error) {
      previousDraft.setDraft(question, 'append', 'unsent');
      this.set({ open: true, error: this.errorText(error) });
    }
  }
  input(text: string): void {
    if (text.startsWith('/')) {
      this.draft().setDraft(text, 'append', 'unsent');
      this.set({ error: this.tr('cli.btw.closeForMain') });
      return;
    }
    this.submit(text);
  }
  open(threadId: string): void {
    try { this.openThread(threadId); }
    catch (error) { this.set({ open: true, error: this.errorText(error) }); }
  }
  private openThread(threadId: string): void {
    const thread = this.core.readBtw(threadId);
    if (thread.sessionId !== this.sessionId) throw new Error(this.tr('cli.btw.wrongSession'));
    const key = `${this.sessionId}:${threadId}`;
    if (!this.histories.has(key)) this.histories.set(key, thread.requests.map(request => request.question).reverse().slice(0, 50));
    const expandedTools = this.toolExpansions.get(key) ?? [];
    const toolDetails: Record<number, string> = {};
    for (const index of expandedTools) {
      const detail = this.loadToolDetail(thread, index);
      if (detail !== undefined) toolDetails[index] = detail;
    }
    this.set({ open: true, mode: 'detail', selected: threadId, scroll: null, unread: false, error: null, expandedTools, toolDetails,
      threads: [thread, ...this.state.threads.filter(item => item.threadId !== threadId)] });
  }
  close(): void { this.set({ open: false, mode: 'detail' }); }
  moveThread(delta: number): void {
    if (!this.state.open || this.state.mode !== 'detail' || !this.state.selected) return;
    try {
      this.refresh();
      const threads = [...this.state.threads].sort((a, b) => a.createdSequence - b.createdSequence);
      if (!threads.length) return;
      const current = threads.findIndex(thread => thread.threadId === this.state.selected);
      if (current < 0) return;
      const index = Math.max(0, Math.min(threads.length - 1, current + delta));
      if (threads[index].threadId !== this.state.selected || this.state.mode !== 'detail') this.open(threads[index].threadId);
    } catch (error) { this.set({ error: this.errorText(error) }); }
  }
  private loadToolDetail(thread: BtwThreadRecord, index: number): string | undefined {
    let position = 0;
    for (const [messageIndex, message] of thread.messages.entries()) {
      if (!Array.isArray(message.message.content)) continue;
      for (const block of message.message.content) {
        if (block.type !== 'tool_result' || ++position !== index) continue;
        const request = thread.requests.find((item, i) => item.startMessage <= messageIndex && messageIndex < (thread.requests[i + 1]?.startMessage ?? thread.messages.length));
        const tool = request?.tools?.find(item => item.toolUseId === block.tool_use_id);
        if (!request || !tool || tool.output.retained === 'omitted') return undefined;
        const detail = this.core.readBtwTool(thread.threadId, request.requestId, block.tool_use_id);
        const value = detail.value as { data?: unknown } | undefined;
        return formatBtwToolDetail(value?.data ?? detail.value, tFor(typeof this.core.getLocale === 'function' ? this.core : undefined));
      }
    }
    return undefined;
  }
  private toggleTool(index: number): void {
    this.refresh();
    const thread = this.state.threads.find(item => item.threadId === this.state.selected);
    const count = thread?.messages.reduce((total, message) => total + (Array.isArray(message.message.content)
      ? message.message.content.filter(block => block.type === 'tool_result').length : 0), 0) ?? 0;
    if (index > count) throw new Error(this.tr('cli.btw.noToolResult', { index }));
    const expandedTools = this.state.expandedTools.includes(index)
      ? this.state.expandedTools.filter(value => value !== index) : [...this.state.expandedTools, index];
    const toolDetails = { ...this.state.toolDetails };
    if (expandedTools.includes(index) && thread) {
      const detail = this.loadToolDetail(thread, index);
      if (detail !== undefined) toolDetails[index] = detail;
    } else delete toolDetails[index];
    this.toolExpansions.set(`${this.sessionId}:${this.state.selected}`, expandedTools);
    this.set({ open: true, mode: 'detail', expandedTools, toolDetails, error: null });
  }
  escape(): void {
    if (!this.state.open) return;
    if (this.state.mode === 'list' && this.state.selected) { this.set({ mode: 'detail' }); return; }
    if (this.state.running?.threadId === this.state.selected) { this.core.cancelBtw(); return; }
    this.close();
  }
  moveList(delta: number): void { if (!this.state.open || this.state.mode !== 'list') return; this.set({ listIndex: Math.max(0, Math.min(this.state.threads.length - 1, this.state.listIndex + delta)) }); }
  choose(): void { if (!this.state.open || this.state.mode !== 'list') return; const thread = this.state.threads[this.state.listIndex]; if (thread) this.open(thread.threadId); }
  page(delta: number, total: number, pageSize: number, step = pageSize): void {
    const bottom = Math.max(0, total - pageSize);
    const row = Math.max(0, Math.min(bottom, (this.state.scroll ?? bottom) + delta * step));
    this.set({ scroll: row === bottom ? null : row, unread: row === bottom ? false : this.state.unread });
  }
  private event(event: BtwEvent): void {
    try { this.applyEvent(event); }
    catch (error) { this.set({ error: this.errorText(error) }); }
  }
  private applyEvent(event: BtwEvent): void {
    if (event.sessionId !== this.sessionId || this.retired.has(event.requestId)) return;
    let running = this.state.running;
    if (running && running.requestId !== event.requestId) return;
    if (!running || running.requestId !== event.requestId) {
      // Adopt requests initiated outside this UI only after verifying persisted ownership.
      try {
        const thread = this.core.readBtw(event.threadId);
        const request = thread.requests.at(-1);
        if (!request || request.requestId !== event.requestId || request.generation !== event.generation) return;
        if (event.type !== 'btw:ended' && request.status !== 'running') return;
      } catch { return; }
      running = { sessionId: event.sessionId, threadId: event.threadId, requestId: event.requestId, generation: event.generation };
    }
    if (running.generation !== event.generation || running.threadId !== event.threadId) return;
    if (event.type === 'btw:chunk') {
      if (event.chunk.type === 'thinking') return;
      this.set({ running, stream: event.chunk.type === 'reset' ? '' : event.chunk.content,
        unread: this.state.scroll !== null || !this.state.open });
    } else if (event.type === 'btw:message') {
      this.refresh();
      this.set({ running, ...(event.message.type === 'assistant' ? { stream: '' } : {}), unread: this.state.scroll !== null || !this.state.open });
    } else if (event.type === 'btw:ended') {
      this.retired.add(event.requestId);
      // Core can seal a request while its session is closing; reads are then intentionally gated.
      let readError: string | null = null;
      try { this.refresh(); } catch (error) { readError = this.errorText(error); }
      this.set({ running: null, stream: '', error: event.error ?? readError, unread: !this.state.open || this.state.scroll !== null });
    }
  }
  private set(patch: Partial<BtwView>): void { this.state = { ...this.state, ...patch }; this.changed(this.state); }
}
