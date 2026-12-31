/**
 * 动态区高度控制。
 *
 * ink 在动态帧高度 ≥ 终端行数时改走 `clearTerminal + 全量重写` 路径，且该路径
 * 绕过 log-update 的行数记账；此后帧变矮会按过期行数擦除，在 scrollback 里留下
 * 成片空行/残影（mac 长流式回复、超屏权限 diff 均可触发）。因此动态区内容必须
 * 截断，保证帧高恒小于视口高度。
 *
 * 宽度估算为近似值（CJK/全角按 2 格），只用于折行行数估算，允许略有高估。
 */

const ANSI_RE = /\x1b\[[0-9;]*m/g;

function isWideChar(c: number): boolean {
  return (
    (c >= 0x1100 && c <= 0x115f) || // Hangul Jamo
    (c >= 0x2e80 && c <= 0x303e) || // CJK 部首/符号
    (c >= 0x3041 && c <= 0x33ff) || // 假名/注音/CJK 符号
    (c >= 0x3400 && c <= 0x4dbf) ||
    (c >= 0x4e00 && c <= 0x9fff) || // CJK 统一表意
    (c >= 0xa000 && c <= 0xa4cf) ||
    (c >= 0xac00 && c <= 0xd7a3) || // Hangul 音节
    (c >= 0xf900 && c <= 0xfaff) ||
    (c >= 0xfe30 && c <= 0xfe4f) ||
    (c >= 0xff00 && c <= 0xff60) || // 全角 ASCII/标点
    (c >= 0xffe0 && c <= 0xffe6) ||
    (c >= 0x1f300 && c <= 0x1faff) || // emoji
    (c >= 0x20000 && c <= 0x3fffd)
  );
}

/** 估算一行的终端显示宽度（忽略 ANSI 转义） */
export function estimateWidth(line: string): number {
  let w = 0;
  for (const ch of line.replace(ANSI_RE, '')) {
    w += isWideChar(ch.codePointAt(0)!) ? 2 : 1;
  }
  return w;
}

/** 单逻辑行按终端宽度折行后的物理行数 */
function physicalRows(line: string, columns: number): number {
  return Math.max(1, Math.ceil(estimateWidth(line) / Math.max(20, columns)));
}

/** 从行尾往前取字符，凑满 budget 显示宽度（超长单行的硬截断） */
function tailOfLine(line: string, budget: number): string {
  const chars = [...line.replace(ANSI_RE, '')];
  let w = 0;
  let i = chars.length;
  while (i > 0) {
    const cw = isWideChar(chars[i - 1].codePointAt(0)!) ? 2 : 1;
    if (w + cw > budget) break;
    w += cw;
    i--;
  }
  return chars.slice(i).join('');
}

/** 从行首往后取字符，凑满 budget 显示宽度（超长单行的硬截断） */
function headOfLine(line: string, budget: number): string {
  const chars = [...line.replace(ANSI_RE, '')];
  let w = 0;
  let i = 0;
  while (i < chars.length) {
    const cw = isWideChar(chars[i].codePointAt(0)!) ? 2 : 1;
    if (w + cw > budget) break;
    w += cw;
    i++;
  }
  return chars.slice(0, i).join('');
}

export interface ClampResult {
  text: string;
  /** 被省略的完整逻辑行数（单行内的字符截断不计入） */
  hiddenLines: number;
  /** 发生了任何截断（含单行内的字符硬截断），用于渲染层提示 */
  truncated: boolean;
}

/** 取文本尾部至多 maxRows 物理行（流式预览：新内容在尾部）。columns 传内容实际可用宽度 */
export function tailByRows(text: string, maxRows: number, columns: number): ClampResult {
  const lines = text.split('\n');
  let rows = 0;
  let i = lines.length;
  while (i > 0) {
    const r = physicalRows(lines[i - 1], columns);
    if (rows + r > maxRows) break;
    rows += r;
    i--;
  }
  if (i === 0) return { text, hiddenLines: 0, truncated: false };
  if (i === lines.length) {
    // 单行即超预算（长段落无换行流式输出）：按宽度硬截尾
    const budget = maxRows * Math.max(20, columns) - 2;
    return {
      text: '…' + tailOfLine(lines[lines.length - 1], budget),
      hiddenLines: lines.length - 1,
      truncated: true,
    };
  }
  return { text: lines.slice(i).join('\n'), hiddenLines: i, truncated: true };
}

/** 取文本头部至多 maxRows 物理行（权限卡 diff：开头信息量最大）。columns 传内容实际可用宽度 */
export function headByRows(text: string, maxRows: number, columns: number): ClampResult {
  const lines = text.split('\n');
  let rows = 0;
  let i = 0;
  while (i < lines.length) {
    const r = physicalRows(lines[i], columns);
    if (rows + r > maxRows) break;
    rows += r;
    i++;
  }
  if (i >= lines.length) return { text, hiddenLines: 0, truncated: false };
  if (i === 0) {
    // 首行即超预算（压缩 JSON、无换行 diff 等超长单行）：按宽度硬截头
    const budget = maxRows * Math.max(20, columns) - 2;
    return {
      text: headOfLine(lines[0], budget) + '…',
      hiddenLines: lines.length - 1,
      truncated: true,
    };
  }
  return { text: lines.slice(0, i).join('\n'), hiddenLines: lines.length - i, truncated: true };
}

const isJoinAfter = (cp: number): boolean =>
  cp === 0xfe0f || // VS16
  (cp >= 0x1f3fb && cp <= 0x1f3ff) || // 肤色修饰符
  (cp >= 0x0300 && cp <= 0x036f) || // 组合附加符号
  (cp >= 0x20d0 && cp <= 0x20ff); // 组合符号用附加符号

/**
 * 从码点下标 i 起的组合簇终点（开区间）：ZWJ 序列 / VS16 / 肤色修饰 / 组合附加符号
 * 并入当前簇，折行不落在簇中间。
 */
export function clusterEnd(chars: string[], i: number): number {
  let j = i + 1;
  while (j < chars.length) {
    const cp = chars[j].codePointAt(0)!;
    if (cp === 0x200d && j + 1 < chars.length) {
      j += 2; // ZWJ 连同后继并入当前簇
      continue;
    }
    if (isJoinAfter(cp)) {
      j++;
      continue;
    }
    break;
  }
  return j;
}

/**
 * 预折行（流式预览专用）：把文本按 estimateWidth 口径硬折成每行显示宽度
 * ≤ columns 的物理行，ink 与终端都不再需要自行折行。
 *
 * 为什么不能交给 ink 折：动态帧的擦行记账（log-update 按 \n 计数）要求
 * "ink 认为的行数 == 终端实际渲染的行数"。两处已知偏差都会让终端多折出一行、
 * ink 每帧少擦一行，帧顶行（thinking 指示）随每次重绘漏一份进 scrollback：
 * 1. ink 对组合 emoji（ZWJ 序列/肤色修饰，如 👍🏻）按单簇 2 格计宽，而
 *    macOS Terminal 等按组件逐字形渲染（占 4 格）；
 * 2. bullet + flexGrow 布局下 yoga 算出小数宽度，ink 取整后按 columns-1 折行
 *    （该处另以显式整数定宽规避，见 App 预览区）。
 * estimateWidth 逐码点求和（emoji 组件各按 2 格）是两侧口径的保守上界，按它
 * 预折后任何终端都不会再自动折行。ANSI 转义零宽直通；断行不落在组合簇
 * （ZWJ/VS16/肤色/组合附加符号）中间。样式跨行由终端流状态自然延续。
 * 制表符按 8 列 tab stop 展开为空格——终端 TAB 的实际宽度取决于所在列，
 * 不展开就无法静态保证行宽（estimateWidth 把 \t 按 1 计，口径不符）。
 *
 * columns 应传内容列的真实布局宽度（下限 1）：这里若擅自抬高到估算兜底的
 * 20，极窄终端下折出的行仍会超宽，前功尽弃。
 */
export function hardWrapByWidth(text: string, columns: number): string {
  const cols = Math.max(1, columns);
  const out: string[] = [];
  for (const line of text.split('\n')) {
    // 快速路径必须排除含 \t 的行：\t 的实际宽度依所在列而定，estimateWidth 的
    // 按 1 计宽不可信
    if (!line.includes('\t') && estimateWidth(line) <= cols) {
      out.push(line);
      continue;
    }
    let cur = '';
    let w = 0;
    // 按 (ANSI | 正文) 分段：split 捕获组使奇数下标恒为 ANSI 转义
    const parts = line.split(/(\x1b\[[0-9;]*m)/);
    for (let p = 0; p < parts.length; p++) {
      const part = parts[p];
      if (!part) continue;
      if (p % 2 === 1) {
        cur += part; // ANSI 零宽直通
        continue;
      }
      const chars = [...part];
      let i = 0;
      while (i < chars.length) {
        if (chars[i] === '\t') {
          // 展开到下一个 8 列 tab stop；越过行尾则折行后从行首展开
          let n = 8 - (w % 8);
          if (w + n > cols) {
            if (w > 0) {
              out.push(cur);
              cur = '';
              w = 0;
              n = 8;
            }
            if (n > cols) n = cols; // 超窄行：单个 tab 至多占满一行
          }
          cur += ' '.repeat(n);
          w += n;
          i++;
          continue;
        }
        const j = clusterEnd(chars, i);
        const cluster = chars.slice(i, j).join('');
        const cw = estimateWidth(cluster);
        if (w + cw > cols && w > 0) {
          out.push(cur);
          cur = '';
          w = 0;
        }
        cur += cluster;
        w += cw;
        i = j;
      }
    }
    out.push(cur);
  }
  return out.join('\n');
}

/** 单行裁剪：显示宽度超过 maxWidth 时截头加 …（todos 等必须恒为 1 物理行的条目） */
export function clipToWidth(line: string, maxWidth: number): string {
  const w = Math.max(1, Math.floor(maxWidth));
  if (estimateWidth(line) <= w) return line;
  return headOfLine(line, w - 1) + '…';
}
