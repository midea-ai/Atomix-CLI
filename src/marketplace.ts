/**
 * Marketplace 插件市场（dev-plan §M3，移植自 semaclaw MarketplaceManager，裁剪版）。
 *
 * 域模型（默认自有域，扩展路径兼容 semaclaw——用户决策 2026-07-28）：
 *   自有源配置   ~/.atomix/marketplace.json          （读写，格式与 semaclaw 兼容）
 *   自有 clone   ~/.atomix/marketplace/<sourceId>/
 *   启停状态     ~/.atomix/marketplace-state.json     （自有 + 外部源共用，按 sourceId 键）
 *   外部源       config.json ecosystem.marketplaceExtraConfigs 里列出的其他
 *                marketplace.json（如 ~/.semaclaw/marketplace.json）——只读接入：
 *                源与 clone 归属方管理（add/remove/sync 拒绝），插件启停在 atomix 侧独立。
 *
 * 插件启停语义与 semaclaw 一致：默认关闭（state 里显式 true 才启用）。
 * 项目级 override（三态）：<cwd>/.atomix/marketplace-state.json——未提及 = 继承全局，
 * true/false = 本项目强制开/关。skills/agents/commands/hooks 通道按合并态（effective）注入；
 * MCP 全局 mcp.json 只写全局基线，项目差异由运行时热增删连接修正（见 getEffectiveMcpEntries）。
 * 内容注入走 cli 现有三条通道：skills（buildSkillsExtraDirs）、hooks（loadHooks）、
 * MCP（syncMarketplaceMcp 文件同步，mkt__ 前缀，开关隔离语义同 mcpInherit 的 claw__）。
 * subagent 目录暂不接入（atomix 侧尚无外部 persona 注入通道）。
 */
import { errText } from './errText';
import { readProtectedStorageFile, writeStorageFile, checkedDirectory } from './storageFiles';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { execFile } from 'child_process';
import { promisify } from 'util';
import type { MCPServerConfig } from 'atomix-core/mcp';
import { getAtomixRoot } from './paths';
import { readConfig } from './appConfig';

const execFileP = promisify(execFile);

export const MKT_PREFIX = 'mkt__';

// ===== 类型（marketplace.json 格式与 semaclaw 兼容）=====

export interface MarketplaceSource {
  id: string;
  name: string;
  type: 'git' | 'local';
  url?: string; // git only
  branch?: string; // git only，默认 main
  localPath: string;
  priority: number; // 1 = 最高
  enabled: boolean;
  lastSynced: string | null;
  syncError?: string;
}

/** 运行时源：external 标记来自哪个扩展配置文件（undefined = 自有源） */
export type LoadedSource = MarketplaceSource & { external?: string };

interface MarketplaceConfig {
  sources: MarketplaceSource[];
}

/** 插件启停：plugins[name] = true 才启用（缺省 = 关闭） */
interface SourceItemState {
  plugins: Record<string, boolean>;
}

interface StateFile {
  [sourceId: string]: SourceItemState;
}

export interface PluginInfo {
  name: string;
  description: string;
  version?: string;
  dir: string;
  sourceId: string;
  sourceName: string;
  external: boolean;
  /** 合并态（项目 override ?? 全局）；实际是否生效还需 sourceEnabled */
  enabled: boolean;
  /** 全局启停状态 */
  globalEnabled: boolean;
  /** 项目级 override：null = 继承全局 */
  projectOverride: boolean | null;
  /** 所属源是否启用——源禁用时插件即使 enabled 也不会注入任何内容 */
  sourceEnabled: boolean;
  skillCount: number;
  commandCount: number;
  mcpServerCount: number;
  hasHooks: boolean;
}

interface PluginDef {
  dir: string;
  meta: PluginJson;
}

interface PluginJson {
  name?: string;
  description?: string;
  version?: string;
}

// ===== 路径 =====

function ownConfigPath(): string {
  return path.join(getAtomixRoot(), 'marketplace.json');
}
function clonesDir(): string {
  return path.join(getAtomixRoot(), 'marketplace');
}
function statePath(): string {
  return path.join(getAtomixRoot(), 'marketplace-state.json');
}

// 项目级 override 域：入口（repl/tui/oneshot/子命令）启动时先 initMarketplaceProject(cwd)
let activeProjectDir: string | null = null;

export function initMarketplaceProject(cwd: string): void {
  activeProjectDir = path.resolve(cwd);
  if (_instance) _instance.reload();
}

function projectStatePath(): string | null {
  return activeProjectDir ? path.join(checkedDirectory(path.join(activeProjectDir, '.atomix')), 'marketplace-state.json') : null;
}

function resolveTilde(p: string): string {
  return p.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : path.resolve(p);
}

// ===== git 同步（execFile git，不引入 simple-git 依赖）=====

function managedClone(source: MarketplaceSource): string {
  if (typeof source.id !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,127}$/i.test(source.id)) {
    throw new Error('Invalid git source id');
  }
  const dir = path.join(checkedDirectory(clonesDir()), source.id);
  if (source.localPath !== dir) throw new Error('Unexpected git clone path');
  return checkedDirectory(dir);
}

async function cloneOrPull(url: string, branch: string, localPath: string): Promise<void> {
  if (!branch || branch.startsWith('-') || url.startsWith('-')) throw new Error('Invalid git branch or URL');
  if (fs.existsSync(checkedDirectory(path.join(localPath, '.git')))) {
    await execFileP('git', ['-C', localPath, 'fetch', 'origin'], { timeout: 120_000 });
    await execFileP('git', ['-C', localPath, 'checkout', branch], { timeout: 30_000 });
    await execFileP('git', ['-C', localPath, 'pull', 'origin', branch], { timeout: 120_000 });
  } else {
    // Let git reject nonempty directories. Never erase an unrecognized checkout.
    fs.mkdirSync(path.dirname(localPath), { recursive: true });
    await execFileP('git', ['clone', '--depth', '1', '--branch', branch, '--', url, localPath], { timeout: 300_000 });
  }
}

// ===== Manager =====

export class Marketplace {
  private own: MarketplaceConfig = { sources: [] };
  private external: LoadedSource[] = [];
  private state: StateFile = {};
  private projectState: StateFile = {};

  constructor() {
    this.reload();
  }

  /** 重新读取自有配置、外部配置与启停状态（全局 + 项目 override） */
  reload(): void {
    this.own = readJson<MarketplaceConfig>(ownConfigPath()) ?? { sources: [] };
    if (!Array.isArray(this.own.sources)) this.own = { sources: [] };
    this.state = readJson<StateFile>(statePath()) ?? {};
    const pp = projectStatePath();
    this.projectState = (pp && activeProjectDir ? readJson<StateFile>(pp, activeProjectDir) : null) ?? {};
    this.external = [];
    for (const cfgPath of readConfig().ecosystem?.marketplaceExtraConfigs ?? []) {
      const resolved = resolveTilde(cfgPath);
      const cfg = readJson<MarketplaceConfig>(resolved, path.dirname(resolved));
      if (!cfg || !Array.isArray(cfg.sources)) continue;
      for (const s of cfg.sources) {
        if (s?.id && s.localPath) this.external.push({ ...s, external: resolved });
      }
    }
  }

  // ===== 源管理（仅自有源可写）=====

  /** 全部源（自有 + 外部），priority 升序；同 priority 自有在前 */
  getSources(): LoadedSource[] {
    const all: LoadedSource[] = [...this.own.sources.map((s) => ({ ...s })), ...this.external];
    return all.sort((a, b) => a.priority - b.priority || Number(!!a.external) - Number(!!b.external));
  }

  addSource(data: { name: string; type: 'git' | 'local'; url?: string; branch?: string; localPath?: string }): MarketplaceSource {
    const id = randomUUID();
    const maxPriority = this.getSources().reduce((m, s) => Math.max(m, s.priority), 0);
    const source: MarketplaceSource = {
      id,
      name: data.name,
      type: data.type,
      url: data.url,
      branch: data.branch ?? 'main',
      localPath: data.type === 'git' ? path.join(clonesDir(), id) : resolveTilde(data.localPath ?? ''),
      priority: maxPriority + 1,
      enabled: true,
      lastSynced: null,
    };
    this.own.sources.push(source);
    this.saveOwn();
    return { ...source };
  }

  /** 按名称（或 id 前缀）找源；先自有后外部 */
  findSource(ref: string): LoadedSource | null {
    const all = this.getSources();
    return all.find((s) => s.name === ref) ?? all.find((s) => s.id.startsWith(ref)) ?? null;
  }

  /** 启停自有源（外部源返回 false，其 enabled 归属方的配置文件管理） */
  setSourceEnabled(source: LoadedSource, enabled: boolean): boolean {
    if (source.external) return false;
    const idx = this.own.sources.findIndex((s) => s.id === source.id);
    if (idx === -1) return false;
    this.own.sources[idx] = { ...this.own.sources[idx], enabled };
    this.saveOwn();
    return true;
  }

  /** 移除自有源（外部源返回 false，由归属方管理） */
  removeSource(source: LoadedSource): boolean {
    if (source.external) return false;
    const idx = this.own.sources.findIndex((s) => s.id === source.id);
    if (idx === -1) return false;
    const owned = this.own.sources[idx];
    this.own.sources.splice(idx, 1);
    delete this.state[source.id];
    this.saveOwn();
    this.saveState();
    if (owned.type === 'git') {
      try {
        fs.rmSync(managedClone(owned), { recursive: true, force: true });
      } catch {
        // clone 残留不阻塞
      }
    }
    return true;
  }

  /** 同步自有 git 源（外部源只读，local 源无需同步） */
  async syncSource(source: LoadedSource): Promise<void> {
    if (source.external) throw new Error(`external source (${source.external}) is synced by its owner`);
    if (source.type !== 'git') return;
    if (!source.url) throw new Error('git source lacks url');
    const idx = this.own.sources.findIndex((s) => s.id === source.id);
    try {
      const owned = this.own.sources[idx];
      if (!owned || owned.type !== 'git' || !owned.url) throw new Error('Unknown git source');
      await cloneOrPull(owned.url, owned.branch ?? 'main', managedClone(owned));
      if (idx !== -1) {
        this.own.sources[idx] = { ...this.own.sources[idx], lastSynced: new Date().toISOString(), syncError: undefined };
        this.saveOwn();
      }
    } catch (e) {
      if (idx !== -1) {
        this.own.sources[idx] = { ...this.own.sources[idx], syncError: errText(e) };
        this.saveOwn();
      }
      throw e;
    }
  }

  // ===== 插件启停（全局 state + 项目 override）=====

  setPluginEnabled(sourceId: string, pluginName: string, enabled: boolean, scope: 'global' | 'project' = 'global'): void {
    if (scope === 'project') {
      // 项目层三态：显式 true/false 才是 override，enable/disable 都落值
      const st = (this.projectState[sourceId] ??= { plugins: {} });
      if (!st.plugins) st.plugins = {};
      st.plugins[pluginName] = enabled;
      this.saveProjectState();
      return;
    }
    const st = (this.state[sourceId] ??= { plugins: {} });
    if (!st.plugins) st.plugins = {};
    if (enabled) st.plugins[pluginName] = true;
    else delete st.plugins[pluginName];
    this.saveState();
  }

  /** 清除项目级 override（回到继承全局）；返回是否存在过 override */
  clearProjectOverride(sourceId: string, pluginName: string): boolean {
    const plugins = this.projectState[sourceId]?.plugins;
    if (!plugins || !(pluginName in plugins)) return false;
    delete plugins[pluginName];
    this.saveProjectState();
    return true;
  }

  private globalEnabled(sourceId: string, pluginName: string): boolean {
    return this.state[sourceId]?.plugins?.[pluginName] === true;
  }

  /** 项目级 override；null = 未设置（继承全局） */
  projectOverride(sourceId: string, pluginName: string): boolean | null {
    const v = this.projectState[sourceId]?.plugins?.[pluginName];
    return typeof v === 'boolean' ? v : null;
  }

  /** 合并态：项目 override 优先，未设置时用全局 */
  private isPluginEnabled(sourceId: string, pluginName: string, scope: 'effective' | 'global' = 'effective'): boolean {
    if (scope === 'effective') {
      const override = this.projectOverride(sourceId, pluginName);
      if (override !== null) return override;
    }
    return this.globalEnabled(sourceId, pluginName);
  }

  // ===== 插件发现 =====

  /** 三种布局：源根即插件 / 平铺插件子目录 / 分组目录再下一层 */
  private findPlugins(source: LoadedSource): PluginDef[] {
    let root: string;
    try {
      const configured = source.type === 'git' && !source.external ? managedClone(source) : source.localPath;
      if (typeof configured !== 'string' || !configured) return [];
      // An explicitly configured local or external root may itself be an alias.
      root = fs.realpathSync.native(configured);
      if (!fs.lstatSync(root).isDirectory()) return [];
    } catch {
      return []; // Invalid managed paths remain removable but cannot supply plugins.
    }

    const results: PluginDef[] = [];
    const visited = new Set<string>();
    const visit = (dir: string, depth: number): void => {
      if (visited.has(dir)) return;
      visited.add(dir);
      for (const conf of ['.atomix-plugin', '.semaclaw-plugin', '.claude-plugin']) {
        const manifest = pluginPath(dir, path.join(conf, 'plugin.json'), 'file');
        if (!manifest) continue;
        const meta = readJson<PluginJson>(manifest, dir);
        if (meta && typeof meta === 'object' && !Array.isArray(meta) &&
            (meta.name === undefined || typeof meta.name === 'string')) {
          results.push({ dir, meta });
        }
        return; // Never enable an unreadable or malformed manifest by directory name.
      }
      if (depth === 2) return;
      for (const entry of directoryEntries(dir)) {
        if (entry.name.startsWith('.') || (!entry.isDirectory() && !entry.isSymbolicLink())) continue;
        const child = pluginPath(dir, entry.name, 'directory');
        if (child) visit(child, depth + 1);
      }
    };
    visit(root, 0);
    return results;
  }

  /** 启用的源，按 priority 降序（高优先级源后处理 = 覆盖生效） */
  private enabledSourcesByDescPriority(): LoadedSource[] {
    return this.getSources()
      .filter((s) => s.enabled)
      .reverse();
  }

  /** 遍历启用源里启用插件的目录（scope: effective = 含项目 override；global = 仅全局态） */
  private *enabledPluginDirs(scope: 'effective' | 'global' = 'effective'): Generator<{ source: LoadedSource; def: PluginDef; name: string }> {
    for (const source of this.enabledSourcesByDescPriority()) {
      for (const def of this.findPlugins(source)) {
        const name = def.meta.name || path.basename(def.dir);
        if (this.isPluginEnabled(source.id, name, scope)) yield { source, def, name };
      }
    }
  }

  // ===== 三条注入通道 =====

  /** skills 父目录（顺序低→高优先级，供 skillsExtraDirs 追加；过滤走 reloadSkills）。
   *  注意 commands/ 不在此列——那是 slash command，走 getCommandDirs → commandsExtraDirs */
  getSkillExtraDirs(): Array<{ dir: string; locate: 'managed' }> {
    const result: Array<{ dir: string; locate: 'managed' }> = [];
    for (const { def } of this.enabledPluginDirs()) {
      const dir = markdownDirectory(def.dir, 'skills');
      if (dir) result.push({ dir, locate: 'managed' });
    }
    return result;
  }

  /** 启用插件的 commands/ 目录（低→高优先级，供 commandsExtraDirs；文件名即命令名） */
  getCommandDirs(): string[] {
    const result: string[] = [];
    for (const { def } of this.enabledPluginDirs()) {
      const dir = pluginPath(def.dir, 'commands', 'directory');
      if (dir) result.push(dir);
    }
    return result;
  }

  /** 启用插件的 subagent 人设目录（subagents/ 或 agents/，低→高优先级，供 agentsExtraDirs） */
  getSubagentDirs(): string[] {
    const result: string[] = [];
    for (const { def } of this.enabledPluginDirs()) {
      for (const dirName of ['subagents', 'agents']) {
        const dir = markdownDirectory(def.dir, dirName);
        if (dir) result.push(dir);
      }
    }
    return result;
  }

  /** 启用插件的 hooks.json（低→高优先级），附插件根目录供 ${*_PLUGIN_ROOT} 解析 */
  getHookEntries(): Array<{ file: string; pluginDir: string }> {
    const result: Array<{ file: string; pluginDir: string }> = [];
    for (const { def } of this.enabledPluginDirs()) {
      const file = pluginPath(def.dir, 'hooks/hooks.json', 'file');
      if (file) result.push({ file, pluginDir: def.dir });
    }
    return result;
  }

  /**
   * 启用插件的 MCP 服务器定义，名称加 mkt__<插件>__<服务> 前缀；同名高优先级源覆盖。
   * scope=global 供 syncMarketplaceMcp 写全局基线文件（项目差异不落全局文件，
   * 否则不同项目的进程启动时会互相覆盖）；effective 供本进程运行时热应用。
   */
  getMCPServerDefs(scope: 'effective' | 'global' = 'effective'): MCPServerConfig[] {
    const result = new Map<string, MCPServerConfig>();
    for (const { def, name } of this.enabledPluginDirs(scope)) {
      for (const server of readPluginMCPConfig(def.dir)) {
        const prefixed = { ...server, name: `${MKT_PREFIX}${name}__${server.name}` };
        result.set(prefixed.name, prefixed);
      }
    }
    return [...result.values()];
  }

  // ===== 列表 =====

  listPlugins(): PluginInfo[] {
    const result: PluginInfo[] = [];
    for (const source of this.getSources()) {
      for (const def of this.findPlugins(source)) {
        const { meta } = def;
        const name = meta.name || path.basename(def.dir);
        result.push({
          name,
          description: meta.description ?? '',
          version: meta.version,
          dir: def.dir,
          sourceId: source.id,
          sourceName: source.name,
          external: !!source.external,
          enabled: this.isPluginEnabled(source.id, name),
          globalEnabled: this.globalEnabled(source.id, name),
          projectOverride: this.projectOverride(source.id, name),
          sourceEnabled: source.enabled,
          ...countPluginContents(def.dir),
        });
      }
    }
    return result;
  }

  // ===== 持久化 =====

  private saveOwn(): void {
    writeStorageFile(ownConfigPath(), JSON.stringify(this.own, null, 2) + '\n');
  }

  private saveState(): void {
    writeStorageFile(statePath(), JSON.stringify(this.state, null, 2) + '\n');
  }

  private saveProjectState(): void {
    const pp = projectStatePath();
    if (!pp || !activeProjectDir) throw new Error('project-level override requires initMarketplaceProject(cwd) first');
    writeStorageFile(pp, JSON.stringify(this.projectState, null, 2) + '\n', activeProjectDir);
  }
}

let _instance: Marketplace | null = null;

export function getMarketplace(): Marketplace {
  if (!_instance) _instance = new Marketplace();
  return _instance;
}

// core 持有构造时传入的数组引用（getCoreConfig 浅拷贝不换数组），
// 原地变异 + core.reloadAgents 即可让 marketplace 启停后的人设目录生效
// ===== 活跃 session 登记（一进程多会话，session-api-v1 §7）=====
// core 持有构造时传入的三个数组引用（SemaCoreConfig 浅拷贝不换数组），marketplace 启停后
// 对每个登记的 session 原地重算数组 + 逐 session reload（marketplaceCommand.refreshRegisteredSessions），
// 而不是只刷发起命令的那一个。session 释放时注销，长生命周期 serve 不会累积。

export interface SessionDirs {
  /** 结构同 skills.ts 的 SkillDirEntry（此处不 import，避免 skills ↔ marketplace 循环） */
  skills: Array<{ dir: string; locate: 'user' | 'project' | 'managed' | 'workspace' }>;
  agents: string[];
  commands: string[];
}

const sessionRegistry = new Map<object, SessionDirs>();

export function registerSessionDirs(core: object, dirs: SessionDirs): void {
  sessionRegistry.set(core, dirs);
}
export function unregisterSessionDirs(core: object): void {
  sessionRegistry.delete(core);
}
export function listSessionDirs(): Array<[object, SessionDirs]> {
  return [...sessionRegistry.entries()];
}

/** 组装 agentsExtraDirs（传给 AtomixCore 构造函数；marketplace 启用插件的 subagents/agents 目录） */
export function buildAgentsExtraDirs(): string[] {
  return getMarketplace().getSubagentDirs();
}

/** marketplace 启停变更后调用：对所有登记 session 原地重算（随后由调用方逐 session core.reloadAgents 生效） */
export function refreshAgentsExtraDirs(): void {
  const fresh = getMarketplace().getSubagentDirs();
  for (const [, d] of sessionRegistry) d.agents.splice(0, d.agents.length, ...fresh);
}

/** 组装 commandsExtraDirs（传给 AtomixCore 构造函数；marketplace 启用插件的 commands/ 目录） */
export function buildCommandsExtraDirs(): string[] {
  return getMarketplace().getCommandDirs();
}

/** marketplace 启停变更后调用：对所有登记 session 原地重算（随后由调用方 core.reloadCustomCommands 生效） */
export function refreshCommandsExtraDirs(): void {
  const fresh = getMarketplace().getCommandDirs();
  for (const [, d] of sessionRegistry) d.commands.splice(0, d.commands.length, ...fresh);
}

// ===== MCP 文件同步（启动时调用，须在 AtomixCore 构造前；语义同 mcpInherit 的 claw__）=====
//   条目存在性随插件启停；连接配置随源；enabled 开关首次写入后本地自治。

export function syncMarketplaceMcp(): { synced: string[]; removed: string[]; entries: MCPServerConfig[] } {
  const mcpPath = path.join(getAtomixRoot(), 'mcp.json');
  const file = readJson<{ mcpServers: Record<string, Partial<MCPServerConfig>> }>(mcpPath) ?? { mcpServers: {} };
  if (!file.mcpServers || typeof file.mcpServers !== 'object') file.mcpServers = {};
  const before = JSON.stringify(file.mcpServers);

  const localCopies = new Map<string, Partial<MCPServerConfig>>();
  for (const key of Object.keys(file.mcpServers)) {
    if (key.startsWith(MKT_PREFIX)) {
      localCopies.set(key, file.mcpServers[key]);
      delete file.mcpServers[key];
    }
  }

  const synced: string[] = [];
  const entries: MCPServerConfig[] = [];
  // 只写全局基线（scope=global）：项目 override 差异由各进程运行时热应用，
  // 落全局文件会让不同项目的进程启动时互相覆盖
  for (const def of getMarketplace().getMCPServerDefs('global')) {
    const local = localCopies.get(def.name);
    const merged: MCPServerConfig = {
      ...def,
      ...(local?.enabled !== undefined ? { enabled: local.enabled } : {}),
    };
    file.mcpServers[def.name] = merged;
    synced.push(def.name);
    entries.push(merged); // 合并本地自治 enabled 后的最终配置（热更新必须用它，不能用原始插件定义）
  }
  const removed = [...localCopies.keys()].filter((k) => !synced.includes(k));

  if (JSON.stringify(file.mcpServers) !== before) {
    writeStorageFile(mcpPath, JSON.stringify(file, null, 2) + '\n');
  }
  return { synced, removed, entries };
}

/**
 * 本进程（含项目 override）应生效的 MCP 配置：effective 定义 + 全局文件里的
 * 本地自治 enabled（条目在基线里存在时沿用其 enabled；项目强制开、全局关的
 * 条目不在基线里，用插件定义的 enabled）。供运行时与 core 当前连接做差异热应用。
 */
export function getEffectiveMcpEntries(): MCPServerConfig[] {
  const mcpPath = path.join(getAtomixRoot(), 'mcp.json');
  const file = readJson<{ mcpServers?: Record<string, Partial<MCPServerConfig>> }>(mcpPath);
  const local = file?.mcpServers ?? {};
  return getMarketplace().getMCPServerDefs('effective').map((def) => ({
    ...def,
    ...(local[def.name]?.enabled !== undefined ? { enabled: local[def.name].enabled } : {}),
  }));
}

// ===== 模块级工具 =====

function readJson<T>(p: string, root = getAtomixRoot()): T | null {
  try {
    return JSON.parse(readProtectedStorageFile(p, root)) as T;
  } catch {
    return null;
  }
}

// root is already canonical. Check the final target, including links in intermediate
// directories, and pass that same canonical path to consumers.
function pluginPath(root: string, relative: string, kind: 'directory' | 'file'): string | null {
  try {
    const target = fs.realpathSync.native(path.join(root, relative));
    const rel = path.relative(root, target);
    if (!rel || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) return null;
    const stat = fs.lstatSync(target);
    const valid = kind === 'directory' ? stat.isDirectory() : stat.isFile() && stat.nlink === 1;
    return valid ? target : null;
  } catch {
    return null;
  }
}

function directoryEntries(dir: string): fs.Dirent[] {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

const skillNames = ['SKILL.md', 'skill.md', 'Skill.md'];

// Core accepts whole directories, and follows links for agent files and skill
// entries. Skip just the affected channel when it could read outside the plugin.
function markdownDirectory(root: string, channel: string): string | null {
  const dir = pluginPath(root, channel, 'directory');
  if (!dir) return null;
  try {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const relative = path.join(channel, entry.name);
      if (channel === 'skills' && (entry.isDirectory() || entry.isSymbolicLink())) {
        const skill = pluginPath(root, relative, 'directory');
        if (skill) {
          for (const name of skillNames) {
            if (fs.lstatSync(path.join(skill, name), { throwIfNoEntry: false }) &&
                !pluginPath(root, path.join(relative, name), 'file')) return null;
          }
          continue;
        }
        if (!pluginPath(root, relative, 'file')) return null;
      }
      if (entry.name.toLowerCase().endsWith('.md') && !pluginPath(root, relative, 'file')) return null;
    }
    return dir;
  } catch {
    return null;
  }
}

/** 读插件 MCP 定义：.mcp.json（Claude Code 生态格式，平铺或 mcpServers 嵌套）> mcp/mcp.json（semaclaw servers 数组） */
function readPluginMCPConfig(pluginDir: string): MCPServerConfig[] {
  const dotPath = pluginPath(pluginDir, '.mcp.json', 'file');
  const dotMcp = dotPath && readJson<Record<string, unknown>>(dotPath, pluginDir);
  if (dotMcp) return parseDotMcpJson(dotMcp, pluginDir);
  const file = pluginPath(pluginDir, 'mcp/mcp.json', 'file');
  if (!file) return [];
  const mcpFile = readJson<{ servers?: MCPServerConfig[] }>(file, pluginDir);
  return Array.isArray(mcpFile?.servers) ? mcpFile.servers : [];
}

/** 归一化 type→transport，解析 ${CLAUDE|SEMACLAW|ATOMIX_PLUGIN_ROOT}（其余 ${VAR} 原样保留） */
function parseDotMcpJson(data: Record<string, unknown>, pluginDir: string): MCPServerConfig[] {
  const nested = data.mcpServers;
  const serversObj =
    typeof nested === 'object' && nested !== null && !Array.isArray(nested)
      ? (nested as Record<string, unknown>)
      : data;

  const resolveRoot = (s: string): string =>
    s.replace(/\$\{(CLAUDE|SEMACLAW|ATOMIX)_PLUGIN_ROOT\}/g, pluginDir);

  const result: MCPServerConfig[] = [];
  for (const [name, cfg] of Object.entries(serversObj)) {
    if (typeof cfg !== 'object' || cfg === null || Array.isArray(cfg)) continue;
    const raw = cfg as Record<string, unknown>;
    const transportRaw = (raw.transport ?? raw.type) as string | undefined;
    const transport: MCPServerConfig['transport'] =
      transportRaw === 'stdio' || transportRaw === 'sse' || transportRaw === 'http'
        ? transportRaw
        : raw.url
          ? 'sse'
          : 'stdio';
    const server: MCPServerConfig = { name, transport };
    if (typeof raw.command === 'string') server.command = resolveRoot(raw.command);
    if (Array.isArray(raw.args)) server.args = raw.args.map((a) => (typeof a === 'string' ? resolveRoot(a) : String(a)));
    if (raw.env && typeof raw.env === 'object' && !Array.isArray(raw.env)) {
      server.env = Object.fromEntries(
        Object.entries(raw.env as Record<string, unknown>).map(([k, v]) => [k, typeof v === 'string' ? resolveRoot(v) : String(v)]),
      );
    }
    if (typeof raw.url === 'string') server.url = raw.url;
    if (raw.headers && typeof raw.headers === 'object') server.headers = raw.headers as Record<string, string>;
    if (typeof raw.description === 'string') server.description = raw.description;
    if (typeof raw.enabled === 'boolean') server.enabled = raw.enabled;
    if (Array.isArray(raw.useTools)) server.useTools = raw.useTools as string[];
    result.push(server);
  }
  return result;
}

/** 插件内容概览（列表展示用）：skills 子目录 SKILL.md；commands 平铺 .md 单独计数（slash command 通道） */
function countPluginContents(dir: string): { skillCount: number; commandCount: number; mcpServerCount: number; hasHooks: boolean } {
  const skills = markdownDirectory(dir, 'skills');
  const skillCount = skills ? directoryEntries(skills).filter(entry =>
    !entry.name.startsWith('.') && (entry.isDirectory() || entry.isSymbolicLink()) &&
    skillNames.some(name => pluginPath(dir, path.join('skills', entry.name, name), 'file')),
  ).length : 0;
  const commands = pluginPath(dir, 'commands', 'directory');
  const commandCount = commands ? directoryEntries(commands).filter(entry =>
    entry.isFile() && entry.name.endsWith('.md') && !entry.name.startsWith('.'),
  ).length : 0;
  return {
    skillCount,
    commandCount,
    mcpServerCount: readPluginMCPConfig(dir).length,
    hasHooks: !!pluginPath(dir, 'hooks/hooks.json', 'file'),
  };
}
