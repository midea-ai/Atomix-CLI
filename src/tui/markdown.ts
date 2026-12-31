/**
 * 轻量 Markdown → ANSI 渲染（自研，避免 marked-terminal/cli-highlight 的动态
 * require 在 esbuild ESM bundle 里的兼容问题）。颜色取自全局 theme。
 *
 * 支持：标题 / 粗体 / 斜体 / 删除线 / 行内代码 / 围栏代码块 / 无序·有序列表 /
 * 引用 / 分隔线 / 链接 / 表格。流式场景下按当前全文重渲染，未闭合围栏按代码块
 * 处理，表格按已收到的行渲染（表头分隔行未到达前按普通文本）。
 */
import { ansiOf } from '../theme';
import { displayWidth } from '../textWidth';
import { G } from './glyphs';

const ESC = '\x1b[';
const R = `${ESC}0m`;
const BOLD = `${ESC}1m`;
const DIM = `${ESC}2m`;
const ITALIC = `${ESC}3m`;
const UNDER = `${ESC}4m`;
const STRIKE = `${ESC}9m`;

/**
 * 行内元素。顺序敏感：
 * 1. 行内代码先抽走（\x00 哨兵占位，避免与正文数字碰撞）
 * 2. 链接必须在粗体/斜体之前处理——否则已生成的 ANSI 转义（\x1b[...）里的
 *    "[" 会被链接正则误吞
 */
function renderInline(line: string): string {
  // 调用时取色（支持运行时 setTheme 切换，不能缓存在模块顶层）
  const CODE = ansiOf('inlineCode');
  const LINK_URL = ansiOf('linkUrl');
  const codeSpans: string[] = [];
  let s = line.replace(/`([^`]+)`/g, (_m, code: string) => {
    codeSpans.push(code);
    return `\x00${codeSpans.length - 1}\x00`;
  });

  s = s
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, `${UNDER}$1${R}${LINK_URL} ($2)${R}`)
    .replace(/\*\*\*([^*]+)\*\*\*/g, `${BOLD}${ITALIC}$1${R}`)
    .replace(/\*\*([^*]+)\*\*/g, `${BOLD}$1${R}`)
    .replace(/__([^_]+)__/g, `${BOLD}$1${R}`)
    .replace(/(?<![\w*])\*([^*\n]+)\*(?![\w*])/g, `${ITALIC}$1${R}`)
    .replace(/(?<![\w_])_([^_\n]+)_(?![\w_])/g, `${ITALIC}$1${R}`)
    .replace(/~~([^~]+)~~/g, `${STRIKE}$1${R}`);

  return s.replace(/\x00(\d+)\x00/g, (_m, i: string) => `${CODE}${codeSpans[Number(i)]}${R}`);
}

const FENCE_WIDTH = 40;

type Align = 'left' | 'right' | 'center';

/** GFM 表头分隔行：`|---|:--:|--:|`，至少一个单元格 */
const TABLE_DELIM = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;

/** 会开启新块的行：标题 / 围栏 / 分隔线 / 引用 / 列表——遇到即结束表格 */
const BLOCK_START = /^(\s*#{1,6}\s|\s*```|\s*(-{3,}|\*{3,}|_{3,})\s*$|\s*>|\s*[-*+]\s|\s*\d+[.)]\s)/;

function isTableRow(line: string): boolean {
  return line.includes('|') && !BLOCK_START.test(line);
}

/** 按未转义的 `|` 拆单元格；去掉首尾外侧竖线产生的空项；`\|` 还原为 `|` */
function splitCells(line: string): string[] {
  const cells: string[] = [];
  let cur = '';
  let inCode = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '\\' && line[i + 1] === '|') {
      cur += '|';
      i++;
      continue;
    }
    if (ch === '`') inCode = !inCode;
    if (ch === '|' && !inCode) {
      cells.push(cur);
      cur = '';
      continue;
    }
    cur += ch;
  }
  cells.push(cur);
  if (cells.length && cells[0].trim() === '') cells.shift();
  if (cells.length && cells[cells.length - 1].trim() === '') cells.pop();
  return cells.map((c) => c.trim());
}

function parseAligns(delim: string): Align[] {
  return splitCells(delim).map((c) => {
    const l = c.startsWith(':');
    const r = c.endsWith(':');
    return l && r ? 'center' : r ? 'right' : 'left';
  });
}

function padCell(s: string, width: number, align: Align): string {
  const gap = Math.max(0, width - displayWidth(s));
  if (align === 'right') return ' '.repeat(gap) + s;
  if (align === 'center') {
    const left = Math.floor(gap / 2);
    return ' '.repeat(left) + s + ' '.repeat(gap - left);
  }
  return s + ' '.repeat(gap);
}

/**
 * 渲染表格块：header 为表头行，rows 为数据行（已排除分隔行）。
 * 列宽按渲染后的显示宽度取最大（displayWidth 忽略 ANSI、CJK 记 2 格）。
 */
function renderTable(header: string, aligns: Align[], rows: string[], muted: string): string[] {
  const ncol = Math.max(aligns.length, splitCells(header).length);
  const norm = (line: string): string[] => {
    const cells = splitCells(line).map(renderInline);
    while (cells.length < ncol) cells.push('');
    return cells.slice(0, ncol);
  };
  const head = norm(header);
  const body = rows.map(norm);
  const widths = head.map((_, i) =>
    Math.max(displayWidth(head[i]), ...body.map((r) => displayWidth(r[i]))),
  );
  const al = (i: number): Align => aligns[i] ?? 'left';
  const sepV = `${muted}${G.tableV}${R}`;
  const line = (cells: string[]): string =>
    `${sepV} ${cells.map((c, i) => padCell(c, widths[i], al(i))).join(` ${sepV} `)} ${sepV}`;
  const rule = `${muted}${G.tableV}${widths.map((w) => G.divider.repeat(w + 2)).join(G.tableCross)}${G.tableV}${R}`;
  const out: string[] = [];
  out.push(line(head.map((c) => `${BOLD}${c}${R}`)));
  out.push(rule);
  for (const r of body) out.push(line(r));
  return out;
}

export function renderMarkdown(text: string): string {
  // 调用时取色（支持运行时 setTheme 切换）
  const HEADING = ansiOf('heading');
  const CODE_TEXT = ansiOf('codeText');
  const MARKER = ansiOf('listMarker');
  const MUTED = ansiOf('muted');
  const DONE = ansiOf('success');
  const out: string[] = [];
  let inFence = false;
  let fenceLang = '';
  const lines = text.split('\n');

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];

    // 围栏代码块
    const fence = line.match(/^\s*```(.*)$/);
    if (fence) {
      if (!inFence) {
        inFence = true;
        fenceLang = fence[1].trim();
        const label = ` ${fenceLang || 'code'} `;
        const tail = G.divider.repeat(Math.max(2, FENCE_WIDTH - G.fenceTop.length - label.length));
        out.push(`${MUTED}${G.fenceTop}${label}${tail}${R}`);
      } else {
        inFence = false;
        out.push(`${MUTED}${G.divider.repeat(FENCE_WIDTH)}${R}`);
      }
      continue;
    }
    if (inFence) {
      out.push(`${CODE_TEXT}${line}${R}`);
      continue;
    }

    // 表格：当前行含 `|` 且下一行是表头分隔行
    // （GFM：表头与分隔行单元格数必须一致，否则按普通文本）
    if (
      isTableRow(line) &&
      idx + 1 < lines.length &&
      TABLE_DELIM.test(lines[idx + 1]) &&
      splitCells(lines[idx + 1]).length === splitCells(line).length
    ) {
      const aligns = parseAligns(lines[idx + 1]);
      const rows: string[] = [];
      let j = idx + 2;
      while (j < lines.length && isTableRow(lines[j])) {
        rows.push(lines[j]);
        j++;
      }
      out.push(...renderTable(line, aligns, rows, MUTED));
      idx = j - 1;
      continue;
    }

    // 标题
    const h = line.match(/^(#{1,6})\s+(.*)$/);
    if (h) {
      const level = h[1].length;
      const title = renderInline(h[2]);
      out.push(level <= 2 ? `${BOLD}${HEADING}${title}${R}` : `${BOLD}${title}${R}`);
      continue;
    }

    // 分隔线
    if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      out.push(`${MUTED}${G.divider.repeat(32)}${R}`);
      continue;
    }

    // 引用
    const quote = line.match(/^\s*>\s?(.*)$/);
    if (quote) {
      out.push(`${MUTED}${G.quoteBar}${DIM}${renderInline(quote[1])}${R}`);
      continue;
    }

    // 列表
    const ul = line.match(/^(\s*)[-*+]\s+(.*)$/);
    if (ul) {
      // checkbox 列表
      const task = ul[2].match(/^\[([ xX])\]\s+(.*)$/);
      if (task) {
        const mark = task[1] === ' ' ? `${MUTED}${G.todoPending}${R}` : `${DONE}${G.todoDone}${R}`;
        out.push(`${ul[1]}${mark} ${renderInline(task[2])}`);
      } else {
        out.push(`${ul[1]}${MARKER}${G.listDot}${R} ${renderInline(ul[2])}`);
      }
      continue;
    }
    const ol = line.match(/^(\s*)(\d+)[.)]\s+(.*)$/);
    if (ol) {
      out.push(`${ol[1]}${MARKER}${ol[2]}.${R} ${renderInline(ol[3])}`);
      continue;
    }

    out.push(renderInline(line));
  }

  return out.join('\n');
}
