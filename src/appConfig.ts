/**
 * atomix 全局配置（~/.atomix/config.json）。
 * 字段：theme / glyphs / locale / ecosystem / persona / memory / extensions。
 */
import { readProtectedStorageFile, readStorageFile, writeStorageFile } from './storageFiles';
import * as fs from 'fs';
import * as path from 'path';
import type { MemoryFileSpec, BtwConfig } from 'atomix-core';
import { getAtomixRoot } from './paths';
import { getMemoryPaths } from './memoryPaths';
import { setTheme } from './theme';
import { t, type CliMessageKey } from './i18n';
import type { Translator } from 'atomix-core';

/**
 * 生态共享接入配置（dev-plan §2 三层配置域：来源可共享，状态必独立）。
 * 缺省语义 = 自动探测：目录/文件存在即接入；显式设 false 关闭。
 */
export interface EcosystemConfig {
  /** 继承 ~/.claude/skills（与 Claude Code 共享），默认探测到即开 */
  inheritClaudeSkills?: boolean;
  /** 继承 ~/.semaclaw/managed/skills（ClaWHub 安装），默认探测到即开 */
  inheritSemaclawManagedSkills?: boolean;
  /** 继承 ~/.semaclaw/mcp.json 能力面 MCP 服务器，默认探测到即开 */
  inheritSemaclawMcp?: boolean;
  /** 额外共享 skill 父目录（绝对路径或 ~ 开头） */
  sharedSkillDirs?: string[];
  /**
   * 额外 marketplace 源配置文件（只读接入，如 ~/.semaclaw/marketplace.json）。
   * 默认不共享——marketplace 默认走自有域 ~/.atomix/marketplace.json，
   * 需要复用 semaclaw 已装源时在此显式列出；插件启停仍在 atomix 侧独立。
   */
  marketplaceExtraConfigs?: string[];
}

/**
 * 人设（docs/memory-v1.md §4.1）：读 ~/.atomix/SOUL.md 作 persona 段，
 * 同时开放 persona-notes 提示段与主代理对该文件的编辑权限。cli 默认关。
 */
export interface PersonaConfig {
  enabled?: boolean;
}

/**
 * 长期记忆（docs/memory-v1.md §4.1）供给层开关；取舍层走 harness `prompt.disable: [memory-notes]`。
 * 缺省全开：`enabled` 为总开关，`global` = ~/.atomix/MEMORY.md，`project` = ~/.atomix/projects/<slug>/MEMORY.md。
 */
export interface MemoryConfig {
  enabled?: boolean;
  global?: boolean;
  project?: boolean;
}

export interface AtomixConfig {
  /** Read-only side conversation model and per-request limits. */
  btw?: BtwConfig;
  theme?: string;
  /** TUI 字形风格：auto（默认，传统 conhost 降级 ASCII）/ fancy / ascii */
  glyphs?: 'auto' | 'fancy' | 'ascii';
  /** 界面语言(i18n-v1 §3):zh-CN / en-US;环境变量 ATOMIX_LANG 与 --lang 优先于此;启动时读一次 */
  locale?: 'zh-CN' | 'en-US';
  ecosystem?: EcosystemConfig;
  persona?: PersonaConfig;
  memory?: MemoryConfig;
  /**
   * 模态输入(docs/modality-extension-v1.md Part 0 §0.3):交付节流间隔、长短分流阈值、压缩预算与整理段。
   * 缺省见 modal.ts DEFAULT_MODAL_CONFIG。
   */
  modal?: ModalSection;
  /** 下一步建议(docs/next-suggestion-v1.md §6):enabled 缺省 false;自动回顾跟随它,/recap 不受它影响 */
  suggestions?: { enabled?: boolean };
  /** L3 插件装载(休眠):`extensions.<扩展名>` 是各扩展自己的配置;M0 的 `extensions.rephrase` 已由 `modal.rephrase` 取代 */
  extensions?: Record<string, unknown>;
}

export interface ModalSection {
  minIntervalMs?: number;
  longChars?: number;
  condenseTimeoutMs?: number;
  condenseInputChars?: number;
  rephrase?: { enabled?: boolean; timeoutMs?: number; labels?: string[] };
  /** TUI 启动时拉起的模态程序(语音 / OCR…):子进程 stdio 上说 serve 协议(session-api-v1 §12.6) */
  programs?: Array<{ name: string; command: string[]; enabled?: boolean }>;
}

function configPath(): string {
  return path.join(getAtomixRoot(), 'config.json');
}

/** 展示用:config.json 的真实路径(ATOMIX_ROOT 可自定义,提示里不能硬编码 ~/.atomix)。 */
export function configFilePath(): string {
  return configPath();
}

export function readConfig(): AtomixConfig {
  try {
    const file = configPath();
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink() || stat.nlink > 1) {
      // A linked preferences file may supply presentation settings, never program definitions.
      const { theme, glyphs, locale, suggestions } = JSON.parse(readStorageFile(file)) as AtomixConfig;
      return { theme, glyphs, locale, suggestions };
    }
    return JSON.parse(readProtectedStorageFile(file)) as AtomixConfig;
  } catch {
    return {};
  }
}

/**
 * 写入前的严格读取:文件不存在 = 空配置;存在但解析失败/非对象**抛错**——
 * 不能像 readConfig 那样把损坏的 config.json 降级成 {} 再合并写回,那会把用户原配置整个抹掉。
 * 调用方(命令层)负责把异常转成用户提示。
 */
function readConfigForWrite(): AtomixConfig {
  let text: string;
  try {
    text = readProtectedStorageFile(configPath());
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw e;
  }
  const parsed = JSON.parse(text) as unknown; // 解析失败向上抛
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`config.json is not a JSON object; refusing to merge-write: ${configPath()}`);
  }
  return parsed as AtomixConfig;
}

export function writeConfig(patch: Partial<AtomixConfig>): void {
  const next = { ...readConfigForWrite(), ...patch };
  writeStorageFile(configPath(), JSON.stringify(next, null, 2) + '\n');
}

/**
 * 应用持久化的主题选择。
 * ⚠ theme 模块在 CJS 主 bundle 与 ESM TUI bundle 中各有一份实例，
 * 每个入口（startRepl / startTui / oneshot / model 子命令）都要调用一次。
 */
export function applyConfiguredTheme(): void {
  const name = readConfig().theme;
  if (name) setTheme(name);
}

/** 持久化的字形模式（TUI 入口在挂载前读取并应用；环境变量 ATOMIX_GLYPHS 优先于配置） */
export function configuredGlyphMode(): 'auto' | 'fancy' | 'ascii' | undefined {
  return readConfig().glyphs;
}

/** persona / memory 开关的生效值（缺省：persona 关、memory 全开） */
export interface MemorySettings {
  persona: boolean;
  memoryGlobal: boolean;
  memoryProject: boolean;
}

export function resolveMemorySettings(cfg: AtomixConfig = readConfig()): MemorySettings {
  const memoryOn = cfg.memory?.enabled !== false;
  return {
    persona: cfg.persona?.enabled === true,
    memoryGlobal: memoryOn && cfg.memory?.global !== false,
    memoryProject: memoryOn && cfg.memory?.project !== false,
  };
}

/** 传给 core `SemaCoreConfig` 的两个键（`null` = 功能关，core 侧零注入 / 零提示段 / 零权限口子） */
export interface ContextFilesConfig {
  personaFile: string | null;
  memoryFiles: MemoryFileSpec[] | null;
}

/**
 * 由 config.json 算出 core 的 personaFile / memoryFiles（docs/memory-v1.md §4.1、§5.1）。
 * 三入口（repl / tui / oneshot）统一经此产出，避免各写一份。
 *
 * ⚠ 会话快照语义（§9 不做热重读）：入口在启动时 `readConfig()` 一次，同一份快照同时喂给本函数与
 * `memoryStatusLine`，`/status` 展示的才是本会话实际生效的值，而不是"此刻磁盘上、下次启动才生效"的值。
 * 因此这两个函数不再默认重读 config.json。
 *
 * - 记忆文件不预创建（不存在 = 不注入），但 `memory.project` 开启时确保 `projects/<slug>/`
 *   目录存在，否则模型首次写项目记忆会因父目录缺失失败（§3、§7）。
 * - label 进入注入小节标题（"user-level" / "project-level"），让模型分清两份记忆的层级。
 */
export function buildContextFilesConfig(cwd: string, cfg: AtomixConfig): ContextFilesConfig {
  const s = resolveMemorySettings(cfg);
  const p = getMemoryPaths(cwd);
  const memoryFiles: MemoryFileSpec[] = [];
  if (s.memoryGlobal) memoryFiles.push({ path: p.globalMemory, label: 'user-level' });
  if (s.memoryProject) {
    try {
      fs.mkdirSync(p.projectDir, { recursive: true });
    } catch {
      // 目录建不出来不阻断启动：文件不存在即不注入，写入时由工具自己报错
    }
    memoryFiles.push({ path: p.projectMemory, label: 'project-level' });
  }
  return {
    personaFile: s.persona ? p.soul : null,
    memoryFiles: memoryFiles.length ? memoryFiles : null,
  };
}

/**
 * potential 供给（M4 修订 4）：无视 `persona.enabled` / `memory.enabled` 总开关（harness `on` 用它下发），
 * 但尊重 `global` / `project` 细分——用户显式 `false` = "这份永远不要"，harness 不越过。
 * `projects/<slug>/` 目录在此也确保存在（potential ⊇ base，入口两者都调，幂等无害）。
 */
export interface PotentialContextFiles {
  /** null = global/project 都被 config 显式关死，harness `memory: on` 无货可开。
   * 人设无 potential（评审修复，严格隔离）：非 base harness 不借 base 的 SOUL.md。 */
  memoryFiles: MemoryFileSpec[] | null;
}

export function buildPotentialContextFiles(cwd: string, cfg: AtomixConfig): PotentialContextFiles {
  const p = getMemoryPaths(cwd);
  const memoryFiles: MemoryFileSpec[] = [];
  if (cfg.memory?.global !== false) memoryFiles.push({ path: p.globalMemory, label: 'user-level' });
  if (cfg.memory?.project !== false) {
    try {
      fs.mkdirSync(p.projectDir, { recursive: true });
    } catch {
      // 同 buildContextFilesConfig:建不出来不阻断
    }
    memoryFiles.push({ path: p.projectMemory, label: 'project-level' });
  }
  return { memoryFiles: memoryFiles.length ? memoryFiles : null };
}

/**
 * `/memory config` 用：深合并写单个开关（顶层浅合并的 `writeConfig` 直写会覆盖整个嵌套对象）。
 * 只写盘，不热应用（M4 用户拍板）：会话快照不动，重启生效。
 */
export function writeMemoryToggle(scope: 'persona' | 'global' | 'project', enabled: boolean): void {
  const cur = readConfigForWrite(); // 严格读:损坏的 config.json 抛错,不降级 {} 后盖写
  if (scope === 'persona') writeConfig({ persona: { ...cur.persona, enabled } });
  else writeConfig({ memory: { ...cur.memory, [scope]: enabled } });
}

export function suggestionsEnabled(cfg: AtomixConfig): boolean {
  return cfg.suggestions?.enabled === true;
}

/** /suggest on|off 落盘(保留 suggestions 段的其他字段) */
export function writeSuggestionsToggle(enabled: boolean): void {
  const cur = readConfigForWrite(); // 严格读:损坏的 config.json 抛错,不降级 {} 后盖写
  writeConfig({ suggestions: { ...cur.suggestions, enabled } });
}

/** `/status` 用的一行摘要，如 `on (global, project) · persona off`；传入启动快照，不重读磁盘 */
export interface MemoryStatusOptions {
  /** 当前 harness 相对 base 的记忆注入偏移(harness.harnessMemoryOverride());null = 跟随 base,无后缀 */
  harnessMemory?: 'on' | 'off' | null;
  /** 同上,人设(harness.harnessPersonaOverride());swap = 修订 5 专属人设替换 base 的 */
  harnessPersona?: 'on' | 'off' | 'swap' | null;
}

/** tr:会话绑定 translator(调用方传 tFor(core) / memoryCommand 的 opts.locale);缺省进程默认 */
export function memoryStatusLine(cfg: AtomixConfig, opts: MemoryStatusOptions = {}, tr: Translator<CliMessageKey> = t): string {
  const s = resolveMemorySettings(cfg);
  const scopes = [s.memoryGlobal && 'global', s.memoryProject && 'project'].filter(Boolean);
  const memory = scopes.length ? `on (${scopes.join(', ')})` : 'off';
  const notes: string[] = [];
  if (opts.harnessMemory === 'off') notes.push(tr('cli.memory.status.harnessMemOff'));
  else if (opts.harnessMemory === 'on') notes.push(tr('cli.memory.status.harnessMemOn'));
  if (opts.harnessPersona === 'off') notes.push(tr('cli.memory.status.harnessPersonaOff'));
  else if (opts.harnessPersona === 'on') notes.push(tr('cli.memory.status.harnessPersonaOn'));
  else if (opts.harnessPersona === 'swap') notes.push(tr('cli.memory.status.harnessPersonaSwap'));
  return [`${memory} · persona ${s.persona ? 'on' : 'off'}`, ...notes].join(' · ');
}
