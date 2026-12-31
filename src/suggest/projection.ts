/**
 * 主会话历史 → 旁观 agent 的输入投影(docs/next-suggestion-v1.md §2)。纯函数,无状态:
 * 同样的历史永远投影出同样的块,旁观请求的前缀只追加,缓存可命中。
 *
 * 每个用户轮次一个块:用户原始输入 + 本轮最终回复 + 确定性工具摘要。
 * 起点:最后一次压缩提示(摘要作为首块)或截断提示之后。
 * 轮中压缩(工具批次之间)后,起点与下一条用户消息之间的消息算一个续接轮,不计入用户轮次数。
 */
import * as path from 'path';
import type { Message } from 'atomix-core';

// 与 atomix-core constants/message.ts、util/compact.ts 的文本保持一致(core 未导出)
const INTERRUPT_MESSAGE = '[User side interruption]';
const SYNTHETIC_TEXTS = new Set([
  INTERRUPT_MESSAGE,
  '[Tool use interrupted by user]',
  "The user rejected this action right now. STOP and wait for the user's request.",
  "The tool use was rejected by user. Stop your actions and wait for user's next request.",
  'No need to response',
  '(no content)',
]);
const SYNTHETIC_PREFIXES = ['The tool use was rejected by user (no tool result available for this run).', 'API Error'];
const COMPACT_NOTICE = '[Context Compression Notice]';
const TRUNCATE_NOTICE = 'Context truncated due to token limit';

/** 每轮 User 内容(首条 + 处理中注入)累计上限 */
export const USER_TEXT_LIMIT = 2000;
export const TOOLS_LINE_LIMIT = 500;
export const AGENT_HEAD = 1000;
export const AGENT_TAIL = 500;
export const SUMMARY_LIMIT = 4000;
const FILES_SHOWN = 3;
const CONTINUED = '(continued from the summary)';

/** 旁观 agent 的 system 前言:描述投影的块格式(suggest / goal 共用) */
export const OBSERVER = `You observe a coding session between a user and an AI coding agent. The conversation is given as turns: what the user asked, the agent's final reply, and a digest of the tools it used.`;

export interface ProjectionOptions {
  /** 用于把工具里的绝对路径缩成相对路径 */
  cwd?: string;
  /** 最后一轮还在处理中(/recap 于 processing 时):回复标为 in progress */
  inProgress?: boolean;
  /** 总字符预算;超出从最早的轮次开始丢(保留摘要块) */
  maxChars?: number;
}

export interface Projection {
  /** 按顺序:[摘要块?, 轮次块...];空数组 = 没有可投影的用户轮次 */
  blocks: string[];
  /** 起点之后的用户轮次数(丢预算前) */
  userTurns: number;
}

interface ToolCall { name: string; input: any; failed: boolean }
interface Turn {
  user: string[];
  images: number;
  midTurn: string[];
  agentText: string;
  tools: ToolCall[];
  interrupted: boolean;
  /** 起点落在轮中:没有本轮的用户输入 */
  continued?: boolean;
}

type Block = { type?: string; [k: string]: any };

const blocksOf = (content: unknown): Block[] =>
  typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? (content as Block[]) : [];

const isSynthetic = (text: string): boolean =>
  SYNTHETIC_TEXTS.has(text) || SYNTHETIC_PREFIXES.some((p) => text.startsWith(p));

/** 用户消息里真正由人写的文本:去掉 <system-reminder> 类注入(与 resume 同一启发式)与合成文本 */
function humanTexts(blocks: Block[]): string[] {
  const out: string[] = [];
  for (const b of blocks) {
    if (b.type !== 'text' || typeof b.text !== 'string') continue;
    const t = b.text.trim();
    if (!t || t.startsWith('<') || isSynthetic(t)) continue;
    out.push(t);
  }
  return out;
}

function assistantText(blocks: Block[]): string {
  return blocks
    .filter((b) => b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text.trim())
    .filter((t) => t && !isSynthetic(t))
    .join('\n');
}

function extractSummary(text: string): string {
  const m = /<summary>([\s\S]*?)(?:<\/summary>|$)/.exec(text);
  const body = (m ? m[1] : text.replace(/<analysis>[\s\S]*?<\/analysis>/, '')).trim();
  return clip(body, SUMMARY_LIMIT);
}

const imageMark = (n: number): string => (n === 0 ? '' : n === 1 ? ' [image]' : ` [image ×${n}]`);

const clip = (text: string, limit: number): string => (text.length > limit ? text.slice(0, limit) + '…' : text);

const clipMiddle = (text: string, limit: number): string => {
  if (text.length <= limit) return text;
  const keep = Math.max(0, limit - 3);
  const front = Math.ceil(keep * 2 / 3);
  return `${text.slice(0, front)}\n…\n${text.slice(text.length - (keep - front))}`;
};

const headTail = (text: string): string =>
  text.length > AGENT_HEAD + AGENT_TAIL ? `${text.slice(0, AGENT_HEAD)}\n…\n${text.slice(-AGENT_TAIL)}` : text;

/** 起点:最后一次压缩 / 截断提示。返回 [开始扫描的下标, 摘要文本] */
function findStart(messages: Message[]): [number, string | null] {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.type !== 'user') continue;
    const first = blocksOf(m.message.content).find((b) => b.type === 'text');
    const text = typeof first?.text === 'string' ? first.text.trimStart() : '';
    if (text.startsWith(COMPACT_NOTICE)) {
      const next = messages[i + 1];
      if (next?.type === 'assistant') {
        const summary = extractSummary(assistantText(blocksOf(next.message.content)));
        return [i + 2, summary || null];
      }
      return [i + 1, null];
    }
    if (text.startsWith(TRUNCATE_NOTICE)) return [i + 1, null];
  }
  return [0, null];
}

function collectTurns(messages: Message[], start: number): Turn[] {
  const turns: Turn[] = [];
  const pending = new Map<string, ToolCall>();
  let cur: Turn | null = null;
  const open = (texts: string[], images: number): Turn => {
    const t: Turn = { user: texts, images, midTurn: [], agentText: '', tools: [], interrupted: false };
    turns.push(t);
    return t;
  };

  for (let i = start; i < messages.length; i++) {
    const m = messages[i];
    const blocks = blocksOf(m.message.content);
    if (m.type === 'assistant') {
      if (!cur) {
        cur = open([], 0);
        cur.continued = true;
      }
      const text = assistantText(blocks);
      if (text) cur.agentText = text;
      for (const b of blocks) {
        if (b.type !== 'tool_use') continue;
        const call: ToolCall = { name: String(b.name ?? '?'), input: b.input ?? {}, failed: false };
        cur.tools.push(call);
        if (typeof b.id === 'string') pending.set(b.id, call);
      }
      continue;
    }

    // user
    let hasToolResult = false;
    let afterInterrupt = false;
    const texts: string[] = [];
    const images = blocks.filter((b) => b.type === 'image').length;
    for (const b of blocks) {
      if (b.type === 'tool_result') {
        hasToolResult = true;
        const call = typeof b.tool_use_id === 'string' ? pending.get(b.tool_use_id) : undefined;
        if (call && b.is_error) call.failed = true;
      } else if (b.type === 'text' && typeof b.text === 'string' && b.text.trim() === INTERRUPT_MESSAGE) {
        afterInterrupt = true;
        if (cur) cur.interrupted = true;
      }
    }
    texts.push(...humanTexts(blocks));
    if (texts.length === 0 && images === 0) continue;

    // 纯文本用户消息 = 新一轮;打断之后提交的文本也是新一轮(core 会把它并进 tool_result 消息);
    // 其余 tool_result 消息里尾随的文本 = 处理中注入,并入本轮
    if (!hasToolResult || afterInterrupt || !cur) cur = open(texts, images);
    else cur.midTurn.push((texts.join('\n') + imageMark(images)).trim());
  }
  return turns;
}

function toolDigest(tools: ToolCall[], cwd?: string): string {
  const groups = new Map<string, { count: number; failed: number; files: string[] }>();
  for (const t of tools) {
    const g = groups.get(t.name) ?? { count: 0, failed: 0, files: [] };
    g.count++;
    if (t.failed) g.failed++;
    const raw = t.input?.file_path ?? t.input?.notebook_path ?? t.input?.path;
    if (typeof raw === 'string' && raw) {
      const rel = cwd && path.isAbsolute(raw) && !path.relative(cwd, raw).startsWith('..') ? path.relative(cwd, raw) || '.' : raw;
      if (!g.files.includes(rel)) g.files.push(rel);
    }
    groups.set(t.name, g);
  }
  return [...groups.entries()]
    .map(([name, g]) => {
      const parts: string[] = [];
      if (g.files.length) {
        const shown = g.files.slice(0, FILES_SHOWN).join(', ');
        parts.push(g.files.length > FILES_SHOWN ? `${shown}, +${g.files.length - FILES_SHOWN}` : shown);
      }
      if (g.failed) parts.push(`${g.failed} failed`);
      return `${name}×${g.count}${parts.length ? ` (${parts.join('; ')})` : ''}`;
    })
    .join(' · ');
}

function renderTurn(n: number, t: Turn, last: boolean, opts: ProjectionOptions): string {
  const userText = t.continued ? CONTINUED : (clip(t.user.join('\n'), USER_TEXT_LIMIT) + imageMark(t.images)).trim();
  const lines = [`[turn ${n}]`, `User: ${userText}`];
  // 处理中注入与首条共用 USER_TEXT_LIMIT:注入再多,一轮的 User 内容也有界
  let remaining = USER_TEXT_LIMIT - userText.length;
  let omitted = 0;
  for (const extra of t.midTurn) {
    if (remaining <= 0) { omitted++; continue; }
    const shown = clip(extra, remaining);
    lines.push(`User (added mid-turn): ${shown}`);
    remaining -= shown.length;
  }
  if (omitted) lines.push(`User (added mid-turn): (+${omitted} more)`);
  const inProgress = last && opts.inProgress;
  const label = inProgress ? 'Agent (in progress)' : 'Agent';
  const reply = t.agentText ? headTail(t.agentText) : '(no reply)';
  lines.push(`${label}: ${reply}${t.interrupted && !inProgress ? ' [interrupted by user]' : ''}`);
  const digest = toolDigest(t.tools, opts.cwd);
  if (digest) lines.push(`Tools: ${clip(digest, TOOLS_LINE_LIMIT)}`);
  return lines.join('\n');
}

export function projectHistory(messages: Message[], opts: ProjectionOptions = {}): Projection {
  const [start, summary] = findStart(messages);
  const turns = collectTurns(messages, start);
  if (turns.length === 0) return { blocks: [], userTurns: 0 };

  let head = summary ? [`[earlier summary]\n${summary}`] : [];
  let body = turns.map((t, i) => renderTurn(i + 1, t, i === turns.length - 1, opts));
  if (opts.maxChars) {
    const size = (arr: string[]) => arr.reduce((n, s) => n + s.length, 0);
    // 摘要最多占一半预算;从最早的轮次开始丢;只剩最后一轮仍超就截它(保头尾)
    if (size(head) > opts.maxChars / 2) head = head.map((h) => clip(h, Math.floor(opts.maxChars! / 2)));
    const budget = opts.maxChars - size(head);
    while (body.length > 1 && size(body) > budget) body = body.slice(1);
    if (size(body) > budget) body = [clipMiddle(body[0], Math.max(budget, 0))];
  }
  return { blocks: [...head, ...body], userTurns: turns.filter((t) => !t.continued).length };
}
