/**
 * 输入框的多行布局（纯逻辑，供测试直接引用）。
 *
 * 输入内容按码点数组处理，先按换行切逻辑行，再按 estimateWidth 口径硬折成
 * 物理行（口径与 hardWrapByWidth 一致：折行不落在组合簇中间；宽度为保守上界，
 * 每个物理行单独渲染后终端不会再自行折行，ink 的擦行记账才准确）。
 *
 * 光标是码点下标；一个下标落在物理行上的规则：取最后一个 start ≤ cursor 的行。
 * 折行边界处（前行 end == 后行 start）光标归后行行首，逻辑行末（\n 之前）归前行行尾。
 */
import { estimateWidth, clusterEnd } from './preview';
import type { Span } from './pasteText';

/** 物理行的码点区间：end 开区间，不含行尾 \n */
export interface Row {
  start: number;
  end: number;
}

/** 把码点数组折成物理行；空文本也有一行，尾部 \n 之后有一空行 */
export function layoutRows(chars: string[], columns: number): Row[] {
  const cols = Math.max(1, columns);
  const rows: Row[] = [];
  let rowStart = 0;
  let w = 0;
  let i = 0;
  while (i < chars.length) {
    if (chars[i] === '\n') {
      rows.push({ start: rowStart, end: i });
      i++;
      rowStart = i;
      w = 0;
      continue;
    }
    const j = clusterEnd(chars, i);
    const cw = estimateWidth(chars.slice(i, j).join(''));
    if (w + cw > cols && w > 0) {
      rows.push({ start: rowStart, end: i });
      rowStart = i;
      w = 0;
    }
    w += cw;
    i = j;
  }
  rows.push({ start: rowStart, end: chars.length });
  return rows;
}

/** 光标所在物理行下标 */
export function rowOfCursor(rows: Row[], cursor: number): number {
  let r = 0;
  for (let i = 0; i < rows.length; i++) {
    if (rows[i].start <= cursor) r = i;
    else break;
  }
  return r;
}

/** 光标在行内的显示列（行首为 0） */
export function columnOf(chars: string[], row: Row, cursor: number): number {
  return estimateWidth(chars.slice(row.start, Math.min(cursor, row.end)).join(''));
}

/** 行内显示列 → 码点下标（取不超过该列的最后一个簇起点；列超出行宽落在行尾） */
export function indexAtColumn(chars: string[], row: Row, column: number): number {
  let w = 0;
  let i = row.start;
  while (i < row.end) {
    const j = clusterEnd(chars, i);
    const cw = estimateWidth(chars.slice(i, j).join(''));
    if (w + cw > column) break;
    w += cw;
    i = j;
  }
  return i;
}

/** 光标上/下移一物理行（保持显示列）；已在首/末行返回 null（由调用方决定是否转历史导航） */
export function moveVertical(chars: string[], rows: Row[], cursor: number, delta: -1 | 1): number | null {
  const r = rowOfCursor(rows, cursor);
  const target = r + delta;
  if (target < 0 || target >= rows.length) return null;
  const row = rows[target];
  const index = indexAtColumn(chars, row, columnOf(chars, rows[r], cursor));
  if (index === row.end && rows[target + 1]?.start === row.end) {
    // 软折行的 end 属于下一行，退到目标行最后一个完整簇的起点。
    let last = row.start;
    for (let i = row.start; i < row.end; i = clusterEnd(chars, i)) last = i;
    return last;
  }
  return index;
}

/** 光标所在逻辑行的起点（上一个 \n 之后） */
export function lineStart(chars: string[], cursor: number): number {
  let i = cursor;
  while (i > 0 && chars[i - 1] !== '\n') i--;
  return i;
}

/** 光标所在逻辑行的终点（下一个 \n 之前） */
export function lineEnd(chars: string[], cursor: number): number {
  let i = cursor;
  while (i < chars.length && chars[i] !== '\n') i++;
  return i;
}

/**
 * 可见行窗口的首行：在上次窗口基础上最小移动，保证光标行可见
 * （逐键重算却不跟随光标居中，避免每次按键都整体跳动）。
 */
export function scrollTop(total: number, cursorRow: number, visible: number, prevTop: number): number {
  const maxTop = Math.max(0, total - visible);
  let top = Math.min(Math.max(0, prevTop), maxTop);
  if (cursorRow < top) top = cursorRow;
  else if (cursorRow >= top + visible) top = cursorRow - visible + 1;
  return top;
}

export interface Segment {
  text: string;
  /** cursor：光标所在字符（text 为空表示光标在行尾，渲染层画光标字形） */
  kind: 'text' | 'placeholder' | 'cursor';
}

/**
 * 把一个物理行切成渲染段：占位符区间单独成段（着色），光标字符单独成段（反显）。
 * cursor 传 null 表示光标不在本行。
 */
export function segmentRow(chars: string[], row: Row, spans: Span[], cursor: number | null): Segment[] {
  const segs: Segment[] = [];
  const push = (text: string, kind: Segment['kind']): void => {
    const last = segs[segs.length - 1];
    if (last && last.kind === kind && kind !== 'cursor') last.text += text;
    else segs.push({ text, kind });
  };
  let s = 0; // spans 按起点升序，单调推进
  for (let i = row.start; i < row.end; i++) {
    while (s < spans.length && spans[s].end <= i) s++;
    const inSpan = s < spans.length && spans[s].start <= i && i < spans[s].end;
    if (i === cursor) push(chars[i], 'cursor');
    else push(chars[i], inSpan ? 'placeholder' : 'text');
  }
  if (cursor === row.end) segs.push({ text: '', kind: 'cursor' });
  return segs;
}
