/**
 * 按终端显示宽度对齐(docs/i18n-v1.md §7):CJK 占两列、ANSI 转义不占列,`padEnd` 按字符数对齐在中英切换后列会歪。
 */
import stringWidth from 'string-width';

export function displayWidth(s: string): number {
  return stringWidth(s);
}

/** 右侧补空格到指定显示宽度;已超宽则原样返回 */
export function padDisplay(s: string, width: number): string {
  const w = displayWidth(s);
  return w >= width ? s : s + ' '.repeat(width - w);
}

/** 两列表格:左列按最宽项对齐,列间 gap 个空格 */
export function alignColumns(rows: ReadonlyArray<readonly [string, string]>, gap = 2): string[] {
  const w = Math.max(0, ...rows.map(([l]) => displayWidth(l)));
  return rows.map(([l, r]) => (r ? `${padDisplay(l, w)}${' '.repeat(gap)}${r}` : l));
}
