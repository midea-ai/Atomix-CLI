/**
 * 终端渲染辅助（M0：裸 ANSI；M1 迁移 Ink 后此模块只保留纯函数部分）
 *
 * 语义化着色（diff / ctx 用量 / 权限内容）走全局 theme；
 * 下方原色 helper（gray/red/...）仅供基础 REPL 的非语义排版使用。
 */
import type { Usage } from 'atomix-core/event';
import { paint } from './theme';
import type { Notice, Tone } from './notice';

const wrap = (code: string) => (s: string) => `\x1b[${code}m${s}\x1b[0m`;

export const gray = wrap('90');
export const red = wrap('31');
export const green = wrap('32');
export const yellow = wrap('33');
export const blue = wrap('34');
export const magenta = wrap('35');
export const cyan = wrap('36');
export const bold = wrap('1');
export const dim = wrap('2');

const TONE_COLOR: Record<Tone, (s: string) => string> = { info: gray, warn: yellow, error: red, success: green };

/** 命令输出 / 备注按 tone 整块着色(不再靠文本里的 ⚠ 判色);indent 只加在首行,多行文本自带缩进 */
export function paintNotice(n: Notice | string, indent = '  '): string {
  const { text, tone } = typeof n === 'string' ? { text: n, tone: 'info' as Tone } : n;
  return TONE_COLOR[tone](indent + text);
}

export function truncate(s: string, n: number): string {
  if (s.length <= n) return s;
  return s.slice(0, n) + gray(` …(+${s.length - n} chars)`);
}

/** 对 diff 风格文本按行着色（theme.diffAdd / theme.diffDel），并统一缩进 */
export function colorizeDiff(text: string, indent = '  '): string {
  const add = paint('diffAdd');
  const del = paint('diffDel');
  const ctx = paint('muted');
  return text
    .split('\n')
    .map((line) => {
      if (line.startsWith('+')) return indent + add(line);
      if (line.startsWith('-')) return indent + del(line);
      return indent + ctx(line);
    })
    .join('\n');
}

/** 权限/工具内容通用格式化：对象转 JSON，超长截断 */
export function formatContent(content: string | Record<string, unknown>, maxLen = 3000): string {
  const text = typeof content === 'string' ? content : JSON.stringify(content, null, 2);
  return truncate(text, maxLen);
}

/** Edit/Write 权限请求的结构化 patch 内容（sema-core genToolPermission 产出） */
interface PatchHunk {
  oldStart?: number;
  newStart?: number;
  lines?: string[];
}

/**
 * 权限卡内容渲染：
 * - Edit/Write 的 content 是 { type, patch: [{lines}], diffText } 结构 → 按 diff 着色渲染
 * - 其他字符串（如 Bash 命令说明，可能含 diff 行）→ 整体 diff 着色
 * - 兜底：JSON 展示
 */
export function renderPermissionContent(content: string | Record<string, unknown>, maxLen = 4000): string {
  const muted = paint('muted');
  if (typeof content === 'string') return colorizeDiff(truncate(content, maxLen));
  const patch = (content as { patch?: PatchHunk[] }).patch;
  if (Array.isArray(patch) && patch.length) {
    const rendered = patch
      .map((hunk) => {
        const header = muted(`  @@ ${hunk.oldStart ?? ''} → ${hunk.newStart ?? ''} @@`);
        const body = colorizeDiff((hunk.lines ?? []).filter((l) => !l.startsWith('\\')).join('\n'), '    ');
        return `${header}\n${body}`;
      })
      .join('\n');
    return truncate(rendered, maxLen);
  }
  const diffText = (content as { diffText?: string }).diffText;
  if (typeof diffText === 'string' && diffText.trim()) return colorizeDiff(truncate(diffText, maxLen));
  return muted('  ' + formatContent(content, maxLen).split('\n').join('\n  '));
}

/** /status 的 cache 行:最近一次请求的命中 / 输入 token;服务商没返回命中字段时 '-' */
export function cacheStatusText(usage: Usage | null): string {
  if (!usage || usage.cacheReadTokens === undefined) return '-';
  const pct = usage.promptTokens ? Math.round((usage.cacheReadTokens / usage.promptTokens) * 100) : 0;
  const written = usage.cacheWriteTokens !== undefined ? ` · ${usage.cacheWriteTokens} written` : '';
  return `${usage.cacheReadTokens} / ${usage.promptTokens} prompt tokens hit (${pct}%)${written}`;
}

/**
 * context 用量指示：百分比 + 颜色分档。
 * sema-core 自动压缩阈值为 contextLength 的 75%（compact.ts），
 * >=70% 红色预警（接近触发压缩），>=45% 黄色，其余灰色。
 */
export function usageIndicator(usage: Usage | null): string {
  if (!usage || !usage.maxTokens) return '';
  const pct = Math.min(100, Math.round((usage.useTokens / usage.maxTokens) * 100));
  const text = `ctx ${pct}%`;
  if (pct >= 70) return paint('danger')(text);
  if (pct >= 45) return paint('warning')(text);
  return paint('muted')(text);
}
