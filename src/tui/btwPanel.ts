import type { BtwThreadRecord } from 'atomix-core';
import type { BtwView } from './btwController';
import { hardWrapByWidth, clipToWidth } from './preview';
import { t } from '../i18n';

const statusKeys = {
  running: 'cli.btw.status.running', completed: 'cli.btw.status.completed',
  cancelled: 'cli.btw.status.cancelled', failed: 'cli.btw.status.failed',
  limited: 'cli.btw.status.limited', interrupted: 'cli.btw.status.interrupted', idle: 'cli.btw.status.idle',
} as const;

export function btwStatusLabel(status: string, translate: typeof t = t): string {
  return Object.hasOwn(statusKeys, status) ? translate(statusKeys[status as keyof typeof statusKeys]) : status;
}

export function btwThreadSummary(thread: BtwThreadRecord, translate: typeof t = t): string {
  const status = thread.requests.at(-1)?.status ?? 'idle';
  const source = thread.inheritedFrom ? ` · ${translate('cli.btw.inheritedBadge', { id: thread.inheritedFrom.sessionId.slice(0, 6) })}` : '';
  return `#${thread.threadId.slice(0, 6)} · ${new Date(thread.updatedAt).toISOString()} · ${btwStatusLabel(status, translate)} · ${translate('cli.btw.anchor', { id: thread.anchor.checkpointId.slice(0, 6) })}${source} · ${thread.requests[0]?.question ?? ''}`.replace(/\s+/g, ' ');
}

export interface BtwPanelRow { text: string; kind: 'body' | 'question' | 'divider' | 'error' }

/** Style metadata survives wrapping and scrolling without putting ANSI escapes into text. */
export function btwPanelRows(view: BtwView, columns: number, translate: typeof t = t): BtwPanelRow[] {
  const thread = view.threads.find(item => item.threadId === view.selected);
  let lines: string[] = [];
  const styles = new Map<number, BtwPanelRow['kind']>();
  let questionNumber = 0;
  const question = (text: string) => {
    if (lines.length) lines.push('');
    styles.set(lines.length, 'divider');
    lines.push(`── ${translate('cli.btw.you')} · ${++questionNumber} ──`);
    styles.set(lines.length, 'question');
    lines.push(text);
    lines.push('');
  };
  if (view.mode === 'list') {
    lines = view.threads.map((item, index) => {
      const marker = index === view.listIndex ? '›' : ' ';
      const summary = ' ' + btwThreadSummary(item, translate);
      return marker + (columns > 1 ? clipToWidth(summary, columns - 1) : '');
    });
  } else if (thread) {
    let toolIndex = 0;
    if (thread.inheritedFrom) lines.push(translate('cli.btw.inheritedFrom', { session: thread.inheritedFrom.sessionId, thread: thread.inheritedFrom.threadId }));
    for (const [messageIndex, message] of thread.messages.entries()) {
      const content = message.message.content;
      if (message.type === 'user' && (typeof content === 'string' || content.every(block => block.type === 'text'))) {
        question(typeof content === 'string' ? content : content.map(block => block.type === 'text' ? block.text : '').join('\n'));
        continue;
      }
      if (typeof content === 'string') { lines.push(`Atomix: ${content}`); continue; }
      for (const block of content) {
        if (block.type === 'text') lines.push(`${message.type === 'assistant' ? 'Atomix' : translate('cli.btw.you')}: ${block.text}`);
        else if (block.type === 'tool_use') {
          const input = block.input as Record<string, unknown>;
          lines.push(`  ${block.name} ${String(input.file_path ?? input.path ?? input.pattern ?? '')}`);
        } else if (block.type === 'tool_result') {
          toolIndex++;
          const request = thread.requests.find((request, index) => request.startMessage <= messageIndex && messageIndex < (thread.requests[index + 1]?.startMessage ?? thread.messages.length));
          const tool = request?.tools?.find(tool => tool.toolUseId === block.tool_use_id);
          const omitted = tool?.output.retained === 'omitted' ? ` · ${translate('cli.btw.outputOmitted')}` : '';
          const expanded = view.expandedTools.includes(toolIndex);
          lines.push(`  ${expanded ? '▾' : '▸'} [${toolIndex}] ${block.is_error ? '✗' : '✓'} ${tool?.name ?? block.tool_use_id}${omitted}`);
          if (expanded) {
            if (view.toolDetails[toolIndex] !== undefined) {
              lines.push(`  ${translate('cli.btw.fullResult')}`, view.toolDetails[toolIndex]);
            }
            lines.push(`  ${translate('cli.btw.modelResult')}`);
            if (typeof block.content === 'string') lines.push(block.content);
            else for (const part of block.content ?? []) {
              if (part.type === 'text') lines.push(part.text);
              else lines.push(translate('cli.btw.nonTextResult', { type: part.type }));
            }
          }
        }
        else if (block.type === 'image') lines.push(translate('cli.btw.nonTextResult', { type: 'image' }));
      }
    }
    const request = thread.requests[thread.requests.length - 1];
    if (request?.status === 'running' && thread.messages.length === request.startMessage) question(request.question);
    if (view.running?.threadId === thread.threadId && view.stream) lines.push(`Atomix: ${view.stream}`);
    if (request?.error) { styles.set(lines.length, 'error'); lines.push(request.error); }
  }
  if (view.error) { styles.set(lines.length, 'error'); lines.push(view.error); }
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  // A grapheme wider than the entire viewport cannot be wrapped; show an ellipsis for it.
  return (lines.length ? lines : ['']).flatMap((text, index) =>
    hardWrapByWidth(text, Math.max(1, columns)).split('\n').map(line => ({ text: clipToWidth(line, columns), kind: styles.get(index) ?? 'body' })));
}

/** Plain projection for REPL and text consumers. */
export function btwPanelLines(view: BtwView, columns: number, translate: typeof t = t): string[] {
  return btwPanelRows(view, columns, translate).map(row => row.text);
}
