/**
 * 全局配色单一真源 + 主题系统。
 *
 * 两种消费方：
 * - ink 组件：`color={theme.accent}` / `borderColor={theme.warning}`（chalk 颜色名，渲染时读取）
 * - 字符串渲染器（markdown / diff / 基础 REPL）：`paint('accent')('text')` 输出 ANSI（调用时读取）
 *
 * 主题切换：`setTheme(name)` 原地覆写 `theme` 对象，之后的渲染即用新配色
 * （ink <Static> 已落 scrollback 的历史内容保持旧色）。
 *
 * ⚠ 本模块会被 CJS 主 bundle 与 ESM TUI bundle 各打包一份实例，
 * 主题必须在各入口（startRepl / startTui / oneshot）分别 applyConfiguredTheme()。
 *
 * 颜色名限定 ANSI_CODES 表内（终端 16 色，尊重用户终端主题的配色方案）。
 */

export interface Palette {
  /** 交互主色：边框、光标、用户前缀、spinner、选中项、欢迎面板 */
  accent: string;
  /** 助手回复前缀 ● */
  assistant: string;
  /** 成功：工具行 ⏺、任务勾选、success 通知 */
  success: string;
  /** 警告：权限卡、压缩中、warn 通知、ctx 中档 */
  warning: string;
  /** 危险：错误、失败工具行、ctx 高档 */
  danger: string;
  /** Plan 模式专属 */
  plan: string;
  /** 次要信息：灰字、边框、代码块框线、引用条、分隔线 */
  muted: string;
  /** markdown h1/h2 标题（叠加粗体） */
  heading: string;
  /** 行内代码 */
  inlineCode: string;
  /** 代码块正文 */
  codeText: string;
  /** 列表标记 • / 1. */
  listMarker: string;
  /** 链接 URL */
  linkUrl: string;
  /** diff 增删 */
  diffAdd: string;
  diffDel: string;
}

export const PALETTES: Record<string, Palette> = {
  /** 默认：青色系交互 + 绿色内容 + 亮蓝列表 */
  default: {
    accent: 'cyan',
    assistant: 'green',
    success: 'green',
    warning: 'yellow',
    danger: 'red',
    plan: 'magenta',
    muted: 'gray',
    heading: 'cyan',
    inlineCode: 'cyan',
    codeText: 'green',
    listMarker: 'blueBright',
    linkUrl: 'gray',
    diffAdd: 'green',
    diffDel: 'red',
  },
  /** 蓝色系：交互与内容高亮统一蓝调 */
  ocean: {
    accent: 'blueBright',
    assistant: 'cyan',
    success: 'green',
    warning: 'yellow',
    danger: 'red',
    plan: 'magentaBright',
    muted: 'gray',
    heading: 'blueBright',
    inlineCode: 'cyanBright',
    codeText: 'cyan',
    listMarker: 'blueBright',
    linkUrl: 'gray',
    diffAdd: 'green',
    diffDel: 'red',
  },
  /** 极简灰白：仅保留红绿语义色（diff/错误/成功） */
  mono: {
    accent: 'white',
    assistant: 'whiteBright',
    success: 'green',
    warning: 'whiteBright',
    danger: 'red',
    plan: 'whiteBright',
    muted: 'gray',
    heading: 'whiteBright',
    inlineCode: 'whiteBright',
    codeText: 'white',
    listMarker: 'white',
    linkUrl: 'gray',
    diffAdd: 'green',
    diffDel: 'red',
  },
};

/** 活动主题（可变对象，setTheme 原地覆写；ink 渲染与 paint 调用时读取） */
export const theme: Palette = { ...PALETTES.default };

let activeThemeName = 'default';

export function getThemeName(): string {
  return activeThemeName;
}

export function listThemes(): string[] {
  return Object.keys(PALETTES);
}

export function setTheme(name: string): boolean {
  const p = PALETTES[name];
  if (!p) return false;
  Object.assign(theme, p);
  activeThemeName = name;
  return true;
}

export type ThemeToken = keyof Palette;

/** 终端 16 色 → ANSI SGR 前景色码 */
const ANSI_CODES: Record<string, string> = {
  black: '30',
  red: '31',
  green: '32',
  yellow: '33',
  blue: '34',
  magenta: '35',
  cyan: '36',
  white: '37',
  gray: '90',
  grey: '90',
  redBright: '91',
  greenBright: '92',
  yellowBright: '93',
  blueBright: '94',
  magentaBright: '95',
  cyanBright: '96',
  whiteBright: '97',
};

const RESET = '\x1b[0m';

/** token → ANSI 前景色转义序列（调用时读取活动主题，支持运行时切换） */
export function ansiOf(token: ThemeToken): string {
  return `\x1b[${ANSI_CODES[theme[token]] ?? '37'}m`;
}

/** token → 着色函数：paint('accent')('text')。注意返回的函数也是调用时取色 */
export function paint(token: ThemeToken): (s: string) => string {
  return (s: string) => `${ansiOf(token)}${s}${RESET}`;
}
