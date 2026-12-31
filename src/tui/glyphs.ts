/**
 * 终端字形单一真源。
 *
 * 背景：传统 Windows 控制台（cmd/conhost，中文环境 GBK 点阵字体）把"东亚歧义
 * 宽度"（EAW Ambiguous）字符（· ─ ░ █ ● ↑ 与圆角边框等）渲染为 2 格，而 ink
 * 的宽度计算（string-width，Ambiguous 按 1 格）按 1 格记账。两者不一致时逻辑
 * 行在终端里被自动折行，log-update 按 \n 计数擦行就会每帧少擦——表现为打字时
 * 上方不断冒出空行、权限卡完成后黄色框线残留。
 *
 * 对策：传统控制台默认退回 ASCII / CJK 字形（CJK 为 EAW Wide，两侧口径一致，
 * 安全）；现代终端（Windows Terminal / VS Code / ConEmu / macOS / Linux）保持
 * Unicode 字形。可经 /glyphs 命令（config.glyphs）或 ATOMIX_GLYPHS 环境变量
 * 强制 fancy/ascii——cmd 里字体/代码页配置得当（如 chcp 65001 + 等宽西文字体）
 * 时可以切回 fancy，代价是配置不当会复现空行/残框。
 *
 * 仅动态区（每帧重绘）必须使用本表；Static 区历史内容不参与擦除，用本表只为
 * 观感统一。消费方须在渲染时读 G 的属性（勿在模块顶层解构缓存），才能吃到
 * setGlyphMode 的运行时切换。
 */
import type { Boxes } from 'cli-boxes';

/** ink Box 的 borderStyle 取值：内置名或自定义八角字符 */
type BorderStyle = keyof Boxes | Boxes[keyof Boxes];

export const isLegacyConsole: boolean =
  process.platform === 'win32' &&
  !process.env.WT_SESSION && // Windows Terminal
  !process.env.ConEmuANSI && // ConEmu / cmder
  process.env.TERM_PROGRAM !== 'vscode'; // VS Code 集成终端

interface GlyphSet {
  spinner: string[];
  prompt: string;
  cursor: string;
  menuPointer: string;
  pointer: string;
  radioOn: string;
  radioOff: string;
  sep: string;
  barFilled: string;
  barEmpty: string;
  todoDone: string;
  todoDoing: string;
  todoPending: string;
  warn: string;
  bullet: string;
  toolDot: string;
  think: string;
  form: string;
  refresh: string;
  updown: string;
  /** 输入框下权限模式状态行的前导标记 */
  permMode: string;
  /** goal 模式:状态行与裁判指令条目的前导标记 */
  goal: string;
  /**
   * Static 区（历史内容）专用变体：落屏后不再擦除，宽度误差无害，
   * 传统控制台也可用 GBK 能渲染的观赏字形（仍避开字体缺字的 ⏺ ✻ 等）
   */
  sBullet: string;
  sToolDot: string;
  sThink: string;
  fenceTop: string;
  quoteBar: string;
  listDot: string;
  divider: string;
  /** Markdown 表格：列分隔竖线 / 表头分隔行与竖线的交叉点 */
  tableV: string;
  tableCross: string;
  border: BorderStyle;
}

const fancy: GlyphSet = {
  spinner: ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'],
  prompt: '❯ ',
  cursor: '▏',
  menuPointer: '▸ ',
  pointer: '❯',
  radioOn: '◉',
  radioOff: '○',
  sep: ' · ',
  barFilled: '█',
  barEmpty: '░',
  todoDone: '☑',
  todoDoing: '◐',
  todoPending: '☐',
  warn: '⚠',
  bullet: '●',
  toolDot: '⏺',
  think: '✻',
  form: '▤',
  refresh: '⟳',
  updown: '↑↓',
  permMode: '⇧⇥',
  goal: '⟳',
  sBullet: '●',
  sToolDot: '⏺',
  sThink: '✻',
  fenceTop: '──',
  quoteBar: '▍ ',
  listDot: '•',
  divider: '─',
  tableV: '│',
  tableCross: '┼',
  border: 'round',
};

const ascii: GlyphSet = {
  spinner: ['-', '\\', '|', '/'],
  prompt: '> ',
  cursor: '|',
  menuPointer: '> ',
  pointer: '>',
  radioOn: '[x]',
  radioOff: '[ ]',
  sep: ' | ',
  barFilled: '#',
  barEmpty: '-',
  todoDone: '[x]',
  todoDoing: '[-]',
  todoPending: '[ ]',
  warn: '!',
  bullet: '*',
  toolDot: '*',
  think: '*',
  form: '#',
  refresh: '~',
  updown: 'Up/Down',
  permMode: '[perm]',
  goal: '[goal]',
  sBullet: '●',
  sToolDot: '●',
  sThink: '※',
  fenceTop: '--',
  quoteBar: '| ',
  listDot: '-',
  divider: '-',
  tableV: '|',
  tableCross: '+',
  border: {
    topLeft: '+',
    top: '-',
    topRight: '+',
    left: '|',
    right: '|',
    bottomLeft: '+',
    bottom: '-',
    bottomRight: '+',
  },
};

export type GlyphMode = 'auto' | 'fancy' | 'ascii';

function resolve(mode: GlyphMode): GlyphSet {
  if (mode === 'fancy') return fancy;
  if (mode === 'ascii') return ascii;
  return isLegacyConsole ? ascii : fancy;
}

const envMode = process.env.ATOMIX_GLYPHS;
let activeMode: GlyphMode = envMode === 'fancy' || envMode === 'ascii' ? envMode : 'auto';

/** 活动字形表（可变对象，setGlyphMode 原地覆写；渲染时读取属性） */
export const G: GlyphSet = { ...resolve(activeMode) };

export function getGlyphMode(): GlyphMode {
  return activeMode;
}

export function listGlyphModes(): GlyphMode[] {
  return ['auto', 'fancy', 'ascii'];
}

export function setGlyphMode(mode: string): boolean {
  if (mode !== 'auto' && mode !== 'fancy' && mode !== 'ascii') return false;
  activeMode = mode;
  Object.assign(G, resolve(mode));
  return true;
}
