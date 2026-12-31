/**
 * core 事件 → 面向外部程序的扁平事件（docs/session-api-v1.md §6）。
 *
 * `-p --output-format stream-json` 与 `atomix serve`（S3）共用同一套形状：每条一个 JSON 对象，
 * `type` 区分种类，字段名固定，不透传 core 内部结构（content 大对象、toolCalls 参数等不外泄）。
 * 会话级的 session / result 记录由调用方自己写（它们不是 core 事件）。
 *
 * 输入侧只声明用到的字段（不 import atomix-core 事件类型）：公开 d.ts 要自包含（sessionTypes.ts）。
 */
import type { SessionCoreApi, StreamEvent, Usage, AskQuestionInfo, FormFieldInfo } from './sessionTypes';
import type { BtwEvent } from 'atomix-core';

export type { StreamEvent } from './sessionTypes';

const MAIN = 'main';

// core 事件里本模块用到的字段(结构子集;session.ts 里有编译期断言保证 atomix-core/event 的对应类型能喂进来)
export interface ChunkData { delta: string }
export interface MessageData { agentId: string; content: string; hasToolCalls: boolean }
export interface ToolCompleteData { agentId: string; toolName: string; title: string; summary: string }
export interface ToolErrorData { agentId: string; toolName: string; title: string; content: string }
export interface PermissionData { agentId: string; toolName: string; title: string }
export interface QuestionData { agentId: string; questions: AskQuestionInfo[] }
export interface FormData { agentId: string; title: string; surface: 'inline' | 'dock'; submitLabel: string; fields: FormFieldInfo[] }
export interface AgentStartData { taskId: string; subagent_type: string; description: string }
export interface ToolStartData { agentId: string; toolName: string; toolUseId: string; title: string }
export interface BashTaskStartData { id: string; agentId: string; command: string; description: string; pid: number | undefined; reason: 'requested' | 'wait_timeout' | 'user_message' | 'user_background' }
export interface BashTaskEndData { id: string; agentId: string; command: string; status: 'running' | 'exited' | 'killed' | 'timed_out' | 'failed'; exitCode: number | null; durationMs: number; tail: string }
export interface AgentEndData { taskId: string; status: string; content: string }
export interface UsageData { agentId?: string; usage: Usage }
export interface CompactStart { agentId?: string; messageCount: number }
export interface CompactExec { agentId?: string; tokenBefore: number; tokenCompact: number; errMsg?: string; skipped?: string }
export interface InterruptedData { agentId: string; content: string }
export interface InputQueued { agentId: string; text: string; pending: number }
export interface InputInjected { agentId: string; text: string; mode: 'tool_result' | 'turn' }
export interface InputDropped { agentId: string; texts: string[]; reason: 'interrupted' | 'turn_ended' }
export interface ErrorData { type: string; error?: { code?: string; message?: string } }
export interface StateData { state: string }
export interface ClearedData { sessionId: string; previousSessionId: string | null; usage: Usage }

/** 订阅 core 事件并逐条转成 StreamEvent 交给 emit；返回解除订阅函数。 */
export function attachStreamEvents(core: SessionCoreApi, emit: (e: StreamEvent) => void): () => void {
  const subs: Array<[string, (d: never) => void]> = [];
  const on = <T>(event: string, fn: (d: T) => void): void => {
    core.on<T>(event, fn);
    subs.push([event, fn as (d: never) => void]);
  };
  on<StateData>('state:update', (d) => emit({ type: 'state', state: d.state }));
  on<ChunkData>('message:text:chunk', (d) => { if (d.delta) emit({ type: 'text', delta: d.delta }); });
  on<ChunkData>('message:thinking:chunk', (d) => { if (d.delta) emit({ type: 'thinking', delta: d.delta }); });
  on<MessageData>('message:complete', (d) =>
    emit({ type: 'message', agentId: d.agentId, content: d.content, hasToolCalls: d.hasToolCalls }));
  on<ToolStartData>('tool:execution:start', (d) =>
    emit({ type: 'tool_start', agentId: d.agentId, toolName: d.toolName, toolUseId: d.toolUseId, title: d.title }));
  on<ToolCompleteData>('tool:execution:complete', (d) =>
    emit({ type: 'tool_complete', agentId: d.agentId, toolName: d.toolName, title: d.title, summary: d.summary }));
  on<ToolErrorData>('tool:execution:error', (d) =>
    emit({ type: 'tool_error', agentId: d.agentId, toolName: d.toolName, title: d.title, content: d.content }));
  on<PermissionData>('tool:permission:request', (d) =>
    emit({ type: 'permission_request', agentId: d.agentId, toolName: d.toolName, title: d.title }));
  on<QuestionData>('ask:question:request', (d) => emit({ type: 'question_request', agentId: d.agentId, questions: d.questions }));
  on<FormData>('form:request', (d) =>
    emit({ type: 'form_request', agentId: d.agentId, title: d.title, surface: d.surface, submitLabel: d.submitLabel, fields: d.fields }));
  on<AgentStartData>('task:agent:start', (d) =>
    emit({ type: 'agent_start', taskId: d.taskId, subagentType: d.subagent_type, description: d.description }));
  on<AgentEndData>('task:agent:end', (d) => emit({ type: 'agent_end', taskId: d.taskId, status: d.status, content: d.content }));
  on<BashTaskStartData>('task:bash:start', (d) =>
    emit({ type: 'bash_task_start', id: d.id, agentId: d.agentId, command: d.command, description: d.description, pid: d.pid ?? null, reason: d.reason }));
  on<BashTaskEndData>('task:bash:end', (d) =>
    emit({ type: 'bash_task_end', id: d.id, agentId: d.agentId, command: d.command, status: d.status, exitCode: d.exitCode, durationMs: d.durationMs, tail: d.tail }));
  on<UsageData>('conversation:usage', (d) => emit({ type: 'usage', agentId: d.agentId ?? MAIN, usage: d.usage }));
  on<CompactStart>('compact:start', (d) => emit({ type: 'compact', phase: 'start', agentId: d.agentId ?? MAIN, messageCount: d.messageCount }));
  on<CompactExec>('compact:exec', (d) =>
    emit({ type: 'compact', phase: 'done', agentId: d.agentId ?? MAIN, tokenBefore: d.tokenBefore, tokenCompact: d.tokenCompact, ...(d.errMsg ? { error: d.errMsg } : {}), ...(d.skipped ? { skipped: d.skipped } : {}) }));
  on<InterruptedData>('session:interrupted', (d) => emit({ type: 'interrupted', agentId: d.agentId, content: d.content }));
  on<InputQueued>('input:queued', (d) => emit({ type: 'input_queued', agentId: d.agentId, text: d.text, pending: d.pending }));
  on<InputInjected>('input:injected', (d) => emit({ type: 'input_injected', agentId: d.agentId, text: d.text, mode: d.mode }));
  on<InputDropped>('input:dropped', (d) => emit({ type: 'input_dropped', agentId: d.agentId, texts: d.texts, reason: d.reason }));
  on<ErrorData>('session:error', (d) => emit({ type: 'error', errorType: d.type, message: d.error?.message ?? d.error?.code ?? '' }));
  on<ClearedData>('session:cleared', (d) => emit({ type: 'session_cleared', sessionId: d.sessionId, previousSessionId: d.previousSessionId, usage: d.usage }));
  const sideEvent = (d: BtwEvent): void => {
    const scope = { sessionId: d.sessionId, generation: d.generation, threadId: d.threadId, requestId: d.requestId };
    switch (d.type) {
      case 'btw:chunk': emit({ ...scope, type: 'btw_chunk', chunk: d.chunk }); break;
      case 'btw:usage': emit({ ...scope, type: 'btw_usage', usage: d.usage }); break;
      case 'btw:tool': emit({ ...scope, type: 'btw_tool', toolUseId: d.toolUseId, name: d.name, readAt: d.readAt }); break;
      case 'btw:ended': emit({ ...scope, type: 'btw_ended', status: d.status, ...(d.error ? { error: d.error } : {}) }); break;
      case 'btw:message': {
        if (d.message.type !== 'user' && d.message.type !== 'assistant') break;
        const blocks = d.message.message.content;
        const content = typeof blocks === 'string' ? blocks : blocks.filter(block => block.type === 'text').map(block => block.text).join('\n');
        emit({ ...scope, type: 'btw_message', role: d.message.type, content });
        break;
      }
    }
  };
  for (const event of ['btw:chunk', 'btw:message', 'btw:usage', 'btw:tool', 'btw:ended']) on<BtwEvent>(event, sideEvent);
  return () => { for (const [ev, fn] of subs) core.off(ev, fn); };
}
