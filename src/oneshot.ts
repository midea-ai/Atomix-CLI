/**
 * 一次性执行模式（atomix -p "prompt"，docs/session-api-v1.md §6）
 *
 * 无人值守：到达 idle 后输出并退出。装配全部走 session.ts，本文件只管 I/O、结果协议与退出码。
 * 权限缺省 free-style（与旧行为一致）；指定其他模式时非放行项被拒绝并报出。
 *
 * 输出格式：
 *   text（默认）  stdout 只有最终回复文本；进度 / 告警 / 错误走 stderr，便于管道
 *   json          stdout 一行 result 记录；stderr 仍有进度
 *   stream-json   stdout 按行输出 NDJSON：session 记录 → 事件流（streamEvents.ts）→ result 记录；stderr 静默
 *
 * 结果协议（review P2 ③）：json / stream-json 下【任何】结局都恰好写一条 result 记录，形状固定为
 * PrintRecord = 成功 | 失败 两种；参数错误 / 初始化失败 / 会话错误 / 超时 都走失败形状，
 * 元数据字段能给多少给多少（参数阶段只有 cwd）。cli.ts 的参数校验也经 writeFailure 走这条协议。
 * 退出码：0 成功；1 参数错误 / 初始化失败 / 会话错误；2 超时（--timeout，整个任务）；3 达到步数上限（--max-steps）。
 */
import { errText } from './errText';
import { unsupportedInteractiveCommand } from './interactiveCommand';
import type { PermissionMode } from 'atomix-core';
import type { ToolExecutionCompleteData } from 'atomix-core/event';
import { openSession, DEFAULT_SEND_TIMEOUT_MS, type AtomixSession, type SendResult } from './session';
import type { BlockedItem, Usage, SessionModelInfo } from './sessionTypes';
import { attachStreamEvents } from './streamEvents';
import { applyConfiguredTheme } from './appConfig';
import { gray, red, truncate } from './ui';
import { t } from './i18n';

export type OutputFormat = 'text' | 'json' | 'stream-json';
/** -p --timeout 的内置上限(秒):一次性任务不需要更长,也不提供"不限" */
export const PRINT_MAX_TIMEOUT_SEC = 3 * 60 * 60;
export const OUTPUT_FORMATS: readonly OutputFormat[] = ['text', 'json', 'stream-json'];

export function parseOutputFormat(raw: string | undefined): OutputFormat | null {
  if (raw === undefined) return 'text';
  return (OUTPUT_FORMATS as readonly string[]).includes(raw) ? (raw as OutputFormat) : null;
}

export interface PrintOptions {
  harness?: string;
  permissionMode?: PermissionMode;
  sessionId?: string;
  /** 整个任务的超时(不是单步);缺省 DEFAULT_SEND_TIMEOUT_MS,CLI 限 1 秒–PRINT_MAX_TIMEOUT_SEC */
  timeoutMs?: number;
  /** 步数上限(主代理模型回复次数);缺省不限 */
  maxSteps?: number;
  outputFormat?: OutputFormat;
}

/** result 记录的公共字段:会话元数据在参数阶段拿不到时为 undefined(JSON 里省略) */
interface PrintRecordBase {
  type: 'result';
  cwd: string;
  sessionId?: string;
  harness?: string;
  permissionMode?: PermissionMode;
  /** 生效模型(harness 覆盖优先;fallback = 声明但不存在、已回落的槽位) */
  model?: SessionModelInfo;
  notes: string[];
  text: string;
  texts: string[];
  blocked: BlockedItem[];
  usage?: Usage;
  /** 轮次结束时仍登记在册的后台 Bash 任务(dev-docs/bash-async-plan.md §3.5):仍在跑的已被终止(killedAtExit) */
  backgroundTasks?: Array<{ id: string; command: string; status: string; exitCode: number | null; durationMs: number; killedAtExit: boolean }>;
}
export type PrintSuccessRecord = PrintRecordBase & { ok: true };
/** error.type:'args'(参数)| 'init'(初始化)| 'timeout' | 'max_steps' | 'aborted' | 'disposed' | core 会话错误类型 */
export type PrintFailureRecord = PrintRecordBase & { ok: false; error: { type: string; message: string } };
export type PrintRecord = PrintSuccessRecord | PrintFailureRecord;

interface SessionMeta {
  sessionId?: string;
  harness?: string;
  permissionMode?: PermissionMode;
  notes?: string[];
}

/** 一轮 send 的结果 → result 记录(成功 / 失败由 result.error 决定) */
export function buildResultRecord(session: AtomixSession, result: SendResult, backgroundTasks?: PrintRecordBase['backgroundTasks']): PrintRecord {
  const base: PrintRecordBase = {
    type: 'result',
    cwd: session.cwd,
    sessionId: session.sessionId,
    harness: session.harness,
    permissionMode: session.permissionMode,
    ...(session.model ? { model: session.model } : {}),
    notes: session.notes,
    text: result.text,
    texts: result.texts,
    blocked: result.blocked,
    ...(result.usage ? { usage: result.usage } : {}),
    ...(backgroundTasks?.length ? { backgroundTasks } : {}),
  };
  return result.error ? { ...base, ok: false, error: result.error } : { ...base, ok: true };
}

/** 没跑到 send 的失败(参数 / 初始化)→ 同形状的失败记录 */
export function buildFailureRecord(cwd: string, error: { type: string; message: string }, meta: SessionMeta = {}): PrintFailureRecord {
  return {
    type: 'result',
    ok: false,
    cwd,
    ...(meta.sessionId !== undefined ? { sessionId: meta.sessionId } : {}),
    ...(meta.harness !== undefined ? { harness: meta.harness } : {}),
    ...(meta.permissionMode !== undefined ? { permissionMode: meta.permissionMode } : {}),
    notes: meta.notes ?? [],
    text: '',
    texts: [],
    blocked: [],
    error,
  };
}

function writeLine(obj: unknown): void {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

/** 统一失败出口:结构化格式写一条失败 result 到 stdout,text 格式写 stderr。返回退出码 */
export function writeFailure(format: OutputFormat, cwd: string, error: { type: string; message: string }, meta: SessionMeta = {}): number {
  if (format === 'text') console.error(red(error.message));
  else writeLine(buildFailureRecord(cwd, error, meta));
  return exitCodeFor(error.type);
}

function exitCodeFor(errorType: string): number {
  return errorType === 'timeout' ? 2 : errorType === 'max_steps' ? 3 : 1;
}

export async function runPrint(prompt: string, cwd: string, opts: PrintOptions = {}): Promise<number> {
  const format: OutputFormat = opts.outputFormat ?? 'text';
  const structured = format !== 'text';
  const unsupported = unsupportedInteractiveCommand(prompt);
  if (unsupported) return writeFailure(format, cwd, { type: 'unsupported_command', message: unsupported },
    { sessionId: opts.sessionId, harness: opts.harness, permissionMode: opts.permissionMode });
  applyConfiguredTheme();

  let session: AtomixSession;
  try {
    session = await openSession({
      cwd,
      harness: opts.harness,
      permissionMode: opts.permissionMode,
      sessionId: opts.sessionId,
      interactive: false,
      stream: format === 'stream-json',
    });
  } catch (e) {
    return writeFailure(format, cwd, { type: 'init', message: errText(e) },
      { sessionId: opts.sessionId, harness: opts.harness, permissionMode: opts.permissionMode });
  }

  let detach: (() => void) | null = null;
  if (format === 'stream-json') {
    writeLine({ type: 'session', sessionId: session.sessionId, harness: session.harness, permissionMode: session.permissionMode, cwd: session.cwd, notes: session.notes });
    detach = attachStreamEvents(session.core, writeLine);
  } else {
    for (const n of session.notes) console.error(gray(`  ${n}`));
    session.on<ToolExecutionCompleteData>('tool:execution:complete', (d) => {
      console.error(gray(truncate(`  ✓ ${d.title}${d.summary ? ' — ' + d.summary : ''}`, 160)));
    });
  }

  const result = await session.send(prompt, { timeoutMs: opts.timeoutMs ?? DEFAULT_SEND_TIMEOUT_MS, maxSteps: opts.maxSteps });
  detach?.();

  // 无人值守:轮次结束即终止仍在跑的后台任务(长驻服务没人管),结果里列出来
  const backgroundTasks = await collectBackgroundTasks(session);
  const record = buildResultRecord(session, result, backgroundTasks);
  if (!structured && backgroundTasks.some((b) => b.killedAtExit)) console.error(gray('  ' + t('cli.oneshot.bgKilled', { n: backgroundTasks.filter((b) => b.killedAtExit).length })));
  if (structured) {
    writeLine(record);
  } else {
    for (const b of result.blocked) {
      const kind = b.kind === 'permission' ? t('cli.oneshot.kindPermission') : b.kind === 'question' ? t('cli.oneshot.kindQuestion') : t('cli.oneshot.kindForm');
      console.error(red('  ' + t('cli.oneshot.blocked', { kind, name: b.name, title: b.title ? ' ' + truncate(b.title, 80) : '', mode: session.permissionMode })));
    }
    if (record.ok) {
      process.stdout.write(result.text + '\n');
    } else {
      const err = record.error;
      console.error(red(err.type === 'timeout' || err.type === 'max_steps' ? err.message : t('cli.tui.sessionError', { type: err.type, message: err.message })));
    }
  }
  await session.dispose();
  return record.ok ? 0 : exitCodeFor(record.error.type);
}

/** 轮次结束:杀掉仍在跑(未移交)的后台任务,返回全部登记(含已结束的) */
export async function collectBackgroundTasks(session: AtomixSession): Promise<NonNullable<PrintRecordBase['backgroundTasks']>> {
  const tasks = session.listBackgroundTasks();
  const out: NonNullable<PrintRecordBase['backgroundTasks']> = [];
  for (const task of tasks) {
    const running = task.status === 'running' && !task.detached;
    const after = running ? await session.killBackgroundTask(task.id) : task;
    const final = after ?? task;
    out.push({ id: final.id, command: final.command, status: final.status, exitCode: final.exitCode, durationMs: (final.endedAt ?? Date.now()) - final.startedAt, killedAtExit: running });
  }
  return out;
}

/** `-p -`：把 stdin 整个读完当 prompt */
export function readStdin(): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    process.stdin.on('data', (c: Buffer) => chunks.push(c));
    process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    process.stdin.on('error', reject);
  });
}
