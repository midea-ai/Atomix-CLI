/**
 * slash 命令元数据表与前缀匹配(docs/i18n-v1.md §7)。
 *
 * COMMANDS 是唯一的命令表:名字 / 别名、usage 与说明的消息键、处理中是否可执行、只在哪个界面提供。
 * REPL `/help`、TUI `/help`、commander 子命令 description 三处都从这里生成,不再各自手写一份。
 * 静态表只存 key,展示时才 t()(§2.1);usageLine() 给各命令模块的「用法:…」提示用。
 *
 * 命令匹配覆盖三类:内建命令、core 系统命令(/clear /compact)、
 * ~/.atomix/commands 与 <cwd>/.atomix/commands 自定义命令(名称形如 foo 或 dir:foo)。
 * 启动时 loadSlashCommands 一次性加载(自定义命令 core 侧有缓存),此后匹配均为同步查表,
 * 供两处使用:输入过程中的候选菜单 / Tab 补全,与提交时的唯一前缀展开兜底。
 */
import type { AtomixCore, Translator } from 'atomix-core';
import type { CliMessageKey } from './i18n';
import { tFor, type LocaleSource } from './errText';
import { alignColumns } from './textWidth';

export type CommandUi = 'repl' | 'tui';

export interface CommandMeta {
  /** 主名(含斜杠) */
  name: string;
  /** 别名(同样进补全表) */
  aliases?: readonly string[];
  /** 展示列:`/model [子命令]` */
  usageKey: CliMessageKey;
  /** 说明列 */
  descKey: CliMessageKey;
  /** 处理中仍可受理;handler 负责只读展示、独立旁聊或边界调度，其余命令须等本轮结束 */
  safeWhileProcessing?: boolean;
  /** 只在某个界面提供(缺省两个都有) */
  only?: CommandUi;
}

export const COMMANDS: readonly CommandMeta[] = [
  { name: '/help', usageKey: 'cli.cmd.help.usage', descKey: 'cli.cmd.help.desc', safeWhileProcessing: true },
  { name: '/model', usageKey: 'cli.cmd.model.usage', descKey: 'cli.cmd.model.desc' },
  { name: '/skills', usageKey: 'cli.cmd.skills.usage', descKey: 'cli.cmd.skills.desc' },
  { name: '/agents', usageKey: 'cli.cmd.agents.usage', descKey: 'cli.cmd.agents.desc' },
  { name: '/harness', usageKey: 'cli.cmd.harness.usage', descKey: 'cli.cmd.harness.desc' },
  { name: '/memory', usageKey: 'cli.cmd.memory.usage', descKey: 'cli.cmd.memory.desc' },
  { name: '/btw', usageKey: 'cli.cmd.btw.usage', descKey: 'cli.cmd.btw.desc', safeWhileProcessing: true },
  { name: '/diverge', usageKey: 'cli.cmd.diverge.usage', descKey: 'cli.cmd.diverge.desc', safeWhileProcessing: true },
  { name: '/resume', usageKey: 'cli.cmd.resume.usage', descKey: 'cli.cmd.resume.desc' },
  { name: '/mcp', usageKey: 'cli.cmd.mcp.usage', descKey: 'cli.cmd.mcp.desc' },
  { name: '/marketplace', usageKey: 'cli.cmd.marketplace.usage', descKey: 'cli.cmd.marketplace.desc' },
  { name: '/status', usageKey: 'cli.cmd.status.usage', descKey: 'cli.cmd.status.desc', safeWhileProcessing: true },
  { name: '/tools', usageKey: 'cli.cmd.tools.usage', descKey: 'cli.cmd.tools.desc', safeWhileProcessing: true },
  { name: '/bashes', usageKey: 'cli.cmd.bashes.usage', descKey: 'cli.cmd.bashes.desc', safeWhileProcessing: true },
  { name: '/theme', usageKey: 'cli.cmd.theme.usage', descKey: 'cli.cmd.theme.desc', safeWhileProcessing: true },
  { name: '/glyphs', usageKey: 'cli.cmd.glyphs.usage', descKey: 'cli.cmd.glyphs.desc', safeWhileProcessing: true, only: 'tui' },
  { name: '/suggest', usageKey: 'cli.cmd.suggest.usage', descKey: 'cli.cmd.suggest.desc', safeWhileProcessing: true, only: 'tui' },
  { name: '/recap', usageKey: 'cli.cmd.recap.usage', descKey: 'cli.cmd.recap.desc', safeWhileProcessing: true, only: 'tui' },
  { name: '/goal', usageKey: 'cli.cmd.goal.usage', descKey: 'cli.cmd.goal.desc', safeWhileProcessing: true, only: 'tui' },
  { name: '/lang', usageKey: 'cli.cmd.lang.usage', descKey: 'cli.cmd.lang.desc', safeWhileProcessing: true },
  { name: '/thinking', usageKey: 'cli.cmd.thinking.usage', descKey: 'cli.cmd.thinking.desc', safeWhileProcessing: true },
  { name: '/permissions', usageKey: 'cli.cmd.permissions.usage', descKey: 'cli.cmd.permissions.desc', safeWhileProcessing: true },
  { name: '/clear', usageKey: 'cli.cmd.clear.usage', descKey: 'cli.cmd.clear.desc' },
  { name: '/compact', usageKey: 'cli.cmd.compact.usage', descKey: 'cli.cmd.compact.desc' },
  { name: '/exit', aliases: ['/quit', '/q'], usageKey: 'cli.cmd.exit.usage', descKey: 'cli.cmd.exit.desc', safeWhileProcessing: true },
];

/** 前端内建命令(含别名)与 core 系统命令:补全表用 */
export const BUILTIN_COMMANDS: string[] = COMMANDS.flatMap((c) => [c.name, ...(c.aliases ?? [])]);

/** 处理中仍可执行的命令(含别名) */
export const SAFE_WHILE_PROCESSING: ReadonlySet<string> = new Set(
  COMMANDS.filter((c) => c.safeWhileProcessing).flatMap((c) => [c.name, ...(c.aliases ?? [])]),
);

/** `/help` 的命令部分:usage 列按显示宽度对齐,说明列跟在后面;按界面过滤 */
export function commandHelpLines(ui: CommandUi, source?: LocaleSource): string[] {
  const tr = tFor(source);
  const rows = COMMANDS.filter((c) => !c.only || c.only === ui).map((c) => [tr(c.usageKey), tr(c.descKey)] as const);
  return alignColumns(rows);
}

/** 命令说明(commander 子命令 description 等单独取一条) */
export function commandDesc(name: string, tr: Translator<CliMessageKey>): string {
  const c = COMMANDS.find((x) => x.name === name);
  if (!c) throw new Error(`unknown command ${name}`);
  return tr(c.descKey);
}

export type UsageKey = Extract<CliMessageKey, `cli.usage.${string}`>;

/** 「用法:/agents disable <名称>」一整行;params 给带占位的签名(如 harness.sub 的 {sub}) */
export function usageLine(key: Exclude<UsageKey, 'cli.usage.prefix'>, source?: LocaleSource, params?: Record<string, string | number>): string {
  const tr = tFor(source);
  return tr('cli.usage.prefix', { usage: tr(key, params) });
}

/** 全量命令名(内建 + 自定义)。core 对自定义命令有缓存,重复调用开销极小 */
export async function loadSlashCommands(core: AtomixCore, onShadowed?: (commands: string[]) => void): Promise<string[]> {
  const custom = await core.getCustomCommands().catch(() => []);
  onShadowed?.([...new Set(custom.map(c => '/' + c.name).filter(name => BUILTIN_COMMANDS.includes(name)))]);
  return [...new Set([...BUILTIN_COMMANDS, ...custom.map((c) => '/' + c.name)])];
}

/** Report a collision once per presence, including commands added after a plugin refresh. */
export function commandCollisionReporter(warn: (command: string) => void): (commands: string[]) => void {
  let previous = new Set<string>();
  return commands => {
    const current = new Set(commands);
    for (const command of current) if (!previous.has(command)) warn(command);
    previous = current;
  };
}

export type SlashResolution =
  | { kind: 'ok'; cmd: string }
  | { kind: 'ambiguous'; candidates: string[] }
  | { kind: 'none' };

/** 解析首 token(形如 "/xx")。精确命中优先;否则做唯一前缀匹配 */
export function resolveSlashCommand(commands: readonly string[], cmd: string): SlashResolution {
  if (commands.includes(cmd)) return { kind: 'ok', cmd };
  const candidates = commands.filter((c) => c.startsWith(cmd));
  if (candidates.length === 1) return { kind: 'ok', cmd: candidates[0] };
  if (candidates.length > 1) return { kind: 'ambiguous', candidates };
  return { kind: 'none' };
}

/**
 * 对整行输入做命令前缀展开:返回展开后的输入,歧义时返回候选列表。
 * 非 slash 输入原样返回;未知 /xxx 保持原样(仍按原逻辑发给 core / LLM)。
 */
export function expandSlashInput(
  commands: readonly string[],
  input: string,
  extra: readonly string[] = [],
): { input: string; ambiguous?: string[] } {
  if (!input.startsWith('/') || input.length < 2) return { input };
  const token = input.split(/\s/, 1)[0];
  // 分两级:先只在 commands(内建 + 自定义)里解析,它们的缩写不因 extra(模态程序声明的命令)而改变——
  // 程序注册了 /stop,`/st` 仍是 /status;extra 只在 commands 完全无匹配时才参与
  let r = resolveSlashCommand(commands, token);
  if (r.kind === 'none' && extra.length) r = resolveSlashCommand(extra, token);
  if (r.kind === 'ambiguous') return { input, ambiguous: r.candidates };
  if (r.kind === 'ok') return { input: r.cmd + input.slice(token.length) };
  return { input };
}
