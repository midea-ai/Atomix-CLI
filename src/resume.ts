/**
 * 会话恢复（dev-plan §5 M2）。
 *
 * sema-core 按 ~/.atomix/history/<projectSlug>/<date>_<sessionId>.json 存储会话
 * （projectSlug 由 workingDir 生成）——每个项目目录天然独立历史。
 * resume = 列出本项目历史会话 → createSession(sessionId) 恢复上下文；
 * UI 侧另从历史文件回放最近的对话文本。
 */
import * as fs from 'fs';
import * as path from 'path';
import { getProjectHistoryDir } from 'atomix-core';
import { t } from './i18n';
import { measureResume } from './resumeTiming';
import { isValidSessionId } from './sessionId';

export interface SessionEntry {
  sessionId: string;
  file: string;
  date: string;
  mtime: Date;
  /** Missing on legacy history; never inferred from mtime or filename. */
  createdAt?: number;
  updatedAt?: number;
  parentSessionId?: string;
  forkCheckpointId?: string;
  /** 首条用户消息摘要 */
  preview: string;
}

interface HistoryMessage {
  type: 'user' | 'assistant' | string;
  message?: { content?: unknown };
}

function extractText(content: unknown): string {
  if (typeof content === 'string') return content.trim().startsWith('<') ? '' : content;
  if (Array.isArray(content)) {
    return content
      .filter((b): b is { type: string; text?: string } => !!b && typeof b === 'object')
      .filter((b) => b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text as string)
      // 系统注入（<system-reminder> 等）与真实输入在同一条 user 消息的不同 block，
      // 按 block 过滤而非整条丢弃
      .filter((t) => !t.trim().startsWith('<'))
      .join('\n');
  }
  return '';
}

function readHistory(file: string): { messages: HistoryMessage[]; todos: unknown[]; metadata: Record<string, unknown> } {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as { messages?: HistoryMessage[]; todos?: unknown; metadata?: unknown };
    return {
      messages: Array.isArray(parsed.messages) ? parsed.messages : [],
      todos: Array.isArray(parsed.todos) ? parsed.todos : [],
      metadata: parsed.metadata && typeof parsed.metadata === 'object' && !Array.isArray(parsed.metadata)
        ? parsed.metadata as Record<string, unknown> : {},
    };
  } catch {
    return { messages: [], todos: [], metadata: {} };
  }
}

function timestamp(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 8.64e15 ? value : undefined;
}

/** Creation is metadata-only; the filename date and mtime are never shown as creation. */
export function sessionDescription(entry: SessionEntry, compact = false): { label: string; hint: string } {
  const created = entry.createdAt === undefined ? t('cli.resume.unknown') : new Date(entry.createdAt).toISOString();
  const short = (id: string) => compact && id.length > 8 ? id.slice(0, 8) + '…' : id;
  const details = [entry.preview];
  if (entry.parentSessionId) details.push(t('cli.resume.parent', { id: short(entry.parentSessionId) }));
  if (entry.forkCheckpointId) details.push(t('cli.resume.checkpoint', { id: short(entry.forkCheckpointId) }));
  return { label: `${entry.sessionId} · ${t('cli.resume.created', { time: created })}`, hint: details.join(' · ') };
}

function readEntry(dir: string, name: string): SessionEntry | undefined {
  const match = name.match(/^(\d{4}-\d{2}-\d{2})_(.+)\.json$/);
  if (!match) return undefined;
  const file = path.join(dir, name);
  const { messages, todos, metadata: rawMetadata } = readHistory(file);
  const metadata = rawMetadata.schemaVersion === 1 && rawMetadata.sessionId === match[2] ? rawMetadata : {};
  // Core now publishes a history file at session creation, before the first turn.
  // Hide unused sessions, but keep explicit branches and side-chat-only sessions.
  if (!messages.length && !todos.length && typeof metadata.parentSessionId !== 'string') {
    const btwDir = path.join(dir, 'session-data', match[2], 'btw');
    try {
      if (!fs.readdirSync(btwDir).some(name => name.endsWith('.json'))) return undefined;
    } catch { return undefined; }
  }
  const firstUser = messages.find((msg) => msg.type === 'user' && extractText(msg.message?.content).trim());
  const preview = extractText(firstUser?.message?.content).trim().split('\n')[0].slice(0, 60);
  return {
    sessionId: match[2],
    file,
    date: match[1],
    mtime: fs.statSync(file).mtime,
    createdAt: timestamp(metadata.createdAt),
    updatedAt: timestamp(metadata.updatedAt),
    parentSessionId: typeof metadata.parentSessionId === 'string' ? metadata.parentSessionId : undefined,
    forkCheckpointId: typeof metadata.forkCheckpointId === 'string' ? metadata.forkCheckpointId : undefined,
    preview: preview || t('cli.resume.noText'),
  };
}

/** Locate only the requested history; never parse unrelated sessions. */
function findSessionInternal(cwd: string, sessionId: string): SessionEntry | undefined {
  if (!isValidSessionId(sessionId)) return undefined;
  const dir = getProjectHistoryDir(cwd);
  if (!fs.existsSync(dir)) return undefined;
  const name = fs.readdirSync(dir).find(name =>
    /^\d{4}-\d{2}-\d{2}_/.test(name) && name.slice(11) === `${sessionId}.json`);
  return name ? readEntry(dir, name) : undefined;
}

/** 列出本项目的历史会话（新 → 旧） */
function listSessionsInternal(cwd: string): SessionEntry[] {
  const dir = getProjectHistoryDir(cwd);
  if (!fs.existsSync(dir)) return [];
  const entries: SessionEntry[] = [];
  for (const name of fs.readdirSync(dir)) {
    const entry = readEntry(dir, name);
    if (entry) entries.push(entry);
  }
  return entries.sort((a, b) => (b.updatedAt ?? b.mtime.getTime()) - (a.updatedAt ?? a.mtime.getTime()));
}

/** 回放条目：恢复会话时在 UI 重现最近的对话文本（工具调用等细节不回放） */
function loadReplayInternal(cwd: string, sessionId: string, maxItems = 20): Array<{ role: 'user' | 'assistant'; text: string }> {
  if (!isValidSessionId(sessionId)) return [];
  const dir = getProjectHistoryDir(cwd);
  if (!fs.existsSync(dir)) return [];
  const name = fs.readdirSync(dir).find(name =>
    /^\d{4}-\d{2}-\d{2}_/.test(name) && name.slice(11) === `${sessionId}.json`);
  if (!name) return [];
  const out: Array<{ role: 'user' | 'assistant'; text: string }> = [];
  const messages = readHistory(path.join(dir, name)).messages;
  // Preserve slice(-maxItems) semantics for zero, negative and fractional limits.
  const bounded = Number.isInteger(maxItems) && maxItems > 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.type !== 'user' && msg.type !== 'assistant') continue;
    const text = extractText(msg.message?.content).trim();
    if (!text) continue;
    out.push({ role: msg.type, text });
    if (bounded && out.length >= maxItems) break;
  }
  out.reverse();
  return bounded ? out : out.slice(-maxItems);
}

export function findSession(cwd: string, sessionId: string): SessionEntry | undefined {
  return measureResume('target lookup', () => findSessionInternal(cwd, sessionId));
}
export function listSessions(cwd: string): SessionEntry[] {
  return measureResume('history list', () => listSessionsInternal(cwd));
}
export function loadReplay(cwd: string, sessionId: string, maxItems = 20): Array<{ role: 'user' | 'assistant'; text: string }> {
  return measureResume('history replay', () => loadReplayInternal(cwd, sessionId, maxItems));
}
