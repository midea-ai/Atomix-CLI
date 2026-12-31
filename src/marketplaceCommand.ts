/**
 * /marketplace 命令（REPL、TUI 与 `atomix marketplace` 子命令共用）。
 *
 * 用法见 marketplaceHelp：list | sync [源] | add <git-url|路径> [名称] | remove <源> |
 *       source enable|disable <源> | enable|disable <插件> [--project] | inherit <插件>
 *       （enable/disable 默认全局；插件可用 源名/插件名 消歧；未知参数报错，不静默落全局）
 *
 * core 传 null 表示无活动会话（`atomix marketplace` 子命令）：改动只落盘，
 * 下次启动生效；有会话时 skills 热重载 + MCP 热注入，hooks 仍需重启。
 */
import { errText, tFor } from './errText';
import type { AtomixCore } from 'atomix-core';
import { getMarketplace, syncMarketplaceMcp, getEffectiveMcpEntries, refreshAgentsExtraDirs, refreshCommandsExtraDirs, listSessionDirs, MKT_PREFIX, PluginInfo } from './marketplace';
import { applyDisabledSkills, refreshSkillsExtraDirs } from './skills';
import { applyDisabledAgents } from './agents';
import { usageLine } from './slashCommands';
import { alignColumns } from './textWidth';

/** 分行用法：每行"命令 + 说明"，按显示宽度对齐；enable/disable 的全局/项目作用域分两行写明 */
function marketplaceHelp(tr: ReturnType<typeof tFor>): string {
  const P = tr('cli.mkt.help.argPlugin');
  const S = tr('cli.mkt.help.argSource');
  const rows: Array<[string, string]> = [
    ['/marketplace list', tr('cli.mkt.help.list')],
    [`/marketplace enable|disable ${P}`, tr('cli.mkt.help.toggleGlobal')],
    [`/marketplace enable|disable ${P} --project`, tr('cli.mkt.help.toggleProject')],
    [`/marketplace inherit ${P}`, tr('cli.mkt.help.inherit')],
    [`/marketplace source enable|disable ${S}`, tr('cli.mkt.help.source')],
    [`/marketplace sync ${tr('cli.mkt.help.argSourceOpt')}`, tr('cli.mkt.help.sync')],
    [`/marketplace add ${tr('cli.mkt.help.argAdd')}`, tr('cli.mkt.help.add')],
    [`/marketplace remove ${S}`, tr('cli.mkt.help.remove')],
  ];
  return [tr('cli.mkt.help.title'), ...alignColumns(rows).map((l) => '  ' + l), tr('cli.mkt.help.note')].join('\n  ');
}

function isGitRef(s: string): boolean {
  return /^[a-z]+:\/\//i.test(s) || /^git@/.test(s) || s.endsWith('.git');
}

/** 按名称（或 源名/插件名）定位插件；歧义时返回候选 */
function findPlugin(ref: string): { plugin?: PluginInfo; candidates?: PluginInfo[] } {
  const all = getMarketplace().listPlugins();
  const slash = ref.indexOf('/');
  if (slash > 0) {
    const [src, name] = [ref.slice(0, slash), ref.slice(slash + 1)];
    const plugin = all.find((p) => p.sourceName === src && p.name === name);
    return plugin ? { plugin } : {};
  }
  const matches = all.filter((p) => p.name === ref);
  if (matches.length === 1) return { plugin: matches[0] };
  if (matches.length > 1) return { candidates: matches };
  return {};
}

/** MCP 配置指纹：连接相关字段有变化才值得断开重连（键序无关） */
const MCP_FIELDS = ['transport', 'command', 'args', 'env', 'url', 'headers', 'description', 'useTools', 'enabled'] as const;
function mcpFingerprint(c: Record<string, unknown>): string {
  return JSON.stringify(MCP_FIELDS.map((f) => c[f] ?? null));
}

/**
 * MCP 热应用：把运行中 MCPManager 的 mkt__ 连接调整到与本进程 effective
 * 配置一致（增/删/改）。启动时（core 按全局基线文件加载后）用于套上项目
 * override 差异；/marketplace 变更后用于即时生效。导出给入口启动路径复用。
 */
export async function applyMcpHotUpdates(core: AtomixCore): Promise<string[]> {
  const tr = tFor(core);
  const notes: string[] = [];
  const entries = getEffectiveMcpEntries();
  const wanted = new Set(entries.map((e) => e.name));
  const existingByName = new Map<string, Record<string, unknown>>();
  for (const [, servers] of core.getMCPServerConfigs()) {
    for (const s of servers) {
      const n = s.config?.name;
      if (n?.startsWith(MKT_PREFIX)) existingByName.set(n, s.config as unknown as Record<string, unknown>);
    }
  }
  for (const name of existingByName.keys()) {
    if (!wanted.has(name)) {
      await core.removeMCPServer(name, 'user').catch(() => {});
      notes.push(`− MCP ${name}`);
    }
  }
  for (const entry of entries) {
    const current = existingByName.get(entry.name);
    const isNew = !current;
    if (!isNew && mcpFingerprint(current) === mcpFingerprint(entry as unknown as Record<string, unknown>)) continue;
    try {
      await core.addOrUpdateMCPServer(entry, 'user');
      notes.push(isNew ? `+ MCP ${entry.name}` : tr('cli.mkt.mcpUpdated', { name: entry.name }));
    } catch (e) {
      notes.push(tr('cli.mkt.mcpConnectFailed', { name: entry.name, error: errText(e, core) }));
    }
  }
  return notes;
}

/**
 * 启停/同步变更后应用（core 为 null 时只落盘，下次启动生效）：
 * skills/agents/commands 热重载 + MCP 基线同步与 effective 热增删改 + hooks 变更提示。
 */
/**
 * marketplace 启停/同步后：对【所有登记的活跃 session】重算 skills/agents/commands 目录数组并逐 session 重载
 * （session-api-v1 §7）。core 的 agent managed 层以目录数组内容为缓存键，只改数组不 reload 的 session
 * 会切到未初始化的键、暂时读不到 marketplace agent——所以必须逐个 reload，而不只刷发起命令的那个。
 * invoker 未登记时（理论上不会）也一并处理。
 */
export async function refreshRegisteredSessions(invoker?: AtomixCore | null): Promise<void> {
  refreshSkillsExtraDirs();
  refreshAgentsExtraDirs();
  refreshCommandsExtraDirs();
  const cores = new Set<AtomixCore>(listSessionDirs().map(([c]) => c as AtomixCore));
  if (invoker) cores.add(invoker);
  for (const c of cores) {
    // 经统一入口重载:并入 harness 禁用集(直连 reload 只带用户禁用,会把 harness 过滤冲掉),
    // 且顺带刷新 harness 侧全集缓存
    applyDisabledSkills(c);
    await applyDisabledAgents(c).catch(() => {});
    c.reloadCustomCommands(); // 清缓存；调用方随后重新 loadSlashCommands 刷新补全表
  }
}

async function applyChanges(core: AtomixCore | null, opts?: { hooksBefore?: string[]; synced?: boolean }): Promise<string[]> {
  const tr = tFor(core);
  const notes: string[] = [];
  const { synced, removed } = syncMarketplaceMcp(); // 全局基线落盘
  if (!core) {
    if (synced.length || removed.length) notes.push(tr('cli.mkt.mcpGlobalSynced', { added: synced.length, removed: removed.length }));
    return notes;
  }
  await refreshRegisteredSessions(core);

  notes.push(...(await applyMcpHotUpdates(core)));

  // hooks 构造时加载、无法热刷新：文件集合变化（启停/移除源），或 sync 后源内容
  // 可能已变——都要明确提示，避免误以为源已完全停用/更新完全生效
  const hooksNow = getMarketplace().getHookEntries().map((h) => h.file).sort();
  const hooksBefore = [...(opts?.hooksBefore ?? hooksNow)].sort();
  if (JSON.stringify(hooksNow) !== JSON.stringify(hooksBefore) || (opts?.synced && hooksNow.length > 0)) {
    notes.push(tr('cli.mkt.hooksRestart'));
  }
  return notes;
}

/** 用法层错误（参数拼错、缺参、未知子命令）：命令没有执行，`atomix marketplace` 据此返回非零退出码 */
interface UsageError {
  usageError: string;
}
const usageError = (text: string): UsageError => ({ usageError: text });

/** REPL / TUI 用：只要文本 */
export async function marketplaceCommand(core: AtomixCore | null, args: string[]): Promise<string> {
  return (await marketplaceCommandResult(core, args)).text;
}

/** `atomix marketplace` 子命令用：usageError=true 时命令未执行，应以非零码退出 */
export async function marketplaceCommandResult(core: AtomixCore | null, args: string[]): Promise<{ text: string; usageError: boolean }> {
  const r = await runMarketplace(core, args);
  return typeof r === 'string' ? { text: r, usageError: false } : { text: r.usageError, usageError: true };
}

async function runMarketplace(core: AtomixCore | null, args: string[]): Promise<string | UsageError> {
  const tr = tFor(core);
  const USAGE = marketplaceHelp(tr);
  const mp = getMarketplace();
  mp.reload(); // 每次命令前重读：配置可能被另一进程（semaclaw / 另一 atomix 会话）改过
  const [sub, ...restRaw] = args;
  // 以 - 开头的都当参数校验：拼错（--projct）若被静默丢弃，enable/disable 会落到全局
  const flags = restRaw.filter((a) => a.startsWith('-'));
  const badFlag = flags.find((f) => f !== '--project');
  if (badFlag) return usageError([tr('cli.mkt.unknownFlag', { flag: badFlag }), USAGE].join('\n  '));
  const projectScope = flags.length > 0;
  if (projectScope && sub !== 'enable' && sub !== 'disable' && sub !== 'inherit') return usageError(tr('cli.mkt.projectFlagOnly'));
  const rest = restRaw.filter((a) => !a.startsWith('-'));
  const ref = rest[0]?.trim() ?? '';
  // 变更前的 hooks 文件集合快照（applyChanges 据此检测 hooks 增减并提示重启）
  const hooksBefore = mp.getHookEntries().map((h) => h.file);

  switch (sub) {
    case undefined:
    case 'list': {
      const sources = mp.getSources();
      if (!sources.length) return tr('cli.mkt.noSources', { usage: USAGE });
      const plugins = mp.listPlugins();
      const lines: string[] = [];
      for (const s of sources) {
        const tag = [
          s.external ? tr('cli.mkt.tagExternal') : s.type === 'git' ? '' : tr('cli.mkt.tagLocal'),
          s.enabled ? '' : tr('cli.mkt.tagSourceDisabled'),
        ].join('');
        const err = s.syncError ? ` ⚠ ${s.syncError}` : '';
        lines.push(`▸ ${s.name}${tag}  ${s.url ?? s.localPath}${err}`);
        const own = plugins.filter((p) => p.sourceId === s.id);
        if (!own.length) lines.push('    ' + tr('cli.mkt.noPlugins'));
        for (const p of own) {
          const parts = [
            p.skillCount ? `skills ${p.skillCount}` : '',
            p.commandCount ? `commands ${p.commandCount}` : '',
            p.mcpServerCount ? `MCP ${p.mcpServerCount}` : '',
            p.hasHooks ? 'hooks' : '',
          ].filter(Boolean).join(' · ');
          const desc = p.description ? ` — ${p.description.length > 50 ? p.description.slice(0, 50) + '…' : p.description}` : '';
          // ● 表示实际生效（合并态启用且源启用）；插件启用但源禁用时明确标注不生效
          const effective = p.enabled && p.sourceEnabled;
          const note = [
            p.enabled && !p.sourceEnabled ? tr('cli.mkt.pluginSourceDisabled') : '',
            p.projectOverride !== null ? tr('cli.mkt.projectForced', { state: tr(p.projectOverride ? 'cli.common.on' : 'cli.common.off') }) : '',
          ].join('');
          lines.push(`    ${effective ? '●' : '○'} ${p.name}${p.version ? ' v' + p.version : ''}${note}${parts ? tr('cli.mkt.partsWrap', { parts }) : ''}${desc}`);
        }
      }
      lines.push(USAGE);
      return lines.join('\n  ');
    }

    case 'sync': {
      const targets = ref
        ? [mp.findSource(ref)].filter((s): s is NonNullable<typeof s> => !!s)
        : mp.getSources().filter((s) => !s.external && s.type === 'git');
      if (ref && !targets.length) return tr('cli.mkt.sourceNotFound', { ref });
      if (!targets.length) return tr('cli.mkt.noGitSources');
      const lines: string[] = [];
      for (const s of targets) {
        try {
          await mp.syncSource(s);
          lines.push(tr('cli.mkt.synced', { name: s.name }));
        } catch (e) {
          lines.push(tr('cli.mkt.syncFailed', { name: s.name, error: errText(e, core) }));
        }
      }
      lines.push(...(await applyChanges(core, { hooksBefore, synced: true })));
      return lines.join('\n  ');
    }

    case 'add': {
      if (!ref) return usageError(USAGE);
      const name = rest[1]?.trim();
      let source;
      if (isGitRef(ref)) {
        const derived = name || ref.replace(/\.git$/, '').split('/').pop() || 'source';
        source = mp.addSource({ name: derived, type: 'git', url: ref });
        try {
          await mp.syncSource(source);
        } catch (e) {
          return tr('cli.mkt.addedSyncFailed', { name: source.name, error: errText(e, core), name2: source.name });
        }
      } else {
        source = mp.addSource({ name: name || ref.split('/').filter(Boolean).pop() || 'local', type: 'local', localPath: ref });
      }
      const count = mp.listPlugins().filter((p) => p.sourceId === source.id).length;
      return tr('cli.mkt.sourceAdded', { name: source.name, count });
    }

    case 'remove': {
      if (!ref) return usageError(USAGE);
      const source = mp.findSource(ref);
      if (!source) return tr('cli.mkt.sourceNotFound', { ref });
      if (source.external) return tr('cli.mkt.externalRemove', { external: source.external });
      mp.removeSource(source);
      const notes = await applyChanges(core, { hooksBefore });
      return [tr('cli.mkt.sourceRemoved', { name: source.name }), ...notes].join('\n  ');
    }

    case 'source': {
      const action = rest[0]?.trim();
      const srcRef = rest[1]?.trim() ?? '';
      if ((action !== 'enable' && action !== 'disable') || !srcRef) return usageError(usageLine('cli.usage.marketplace.source', core));
      const source = mp.findSource(srcRef);
      if (!source) return tr('cli.mkt.sourceNotFound', { ref: srcRef });
      if (source.external) return tr('cli.mkt.externalToggle', { external: source.external });
      const target = action === 'enable';
      if (source.enabled === target) return tr('cli.mkt.sourceAlready', { name: source.name, state: tr(target ? 'cli.common.enabled' : 'cli.common.disabled') });
      mp.setSourceEnabled(source, target);
      const notes = await applyChanges(core, { hooksBefore });
      return [tr('cli.mkt.sourceToggled', { state: tr(target ? 'cli.common.enabled' : 'cli.common.disabled'), name: source.name }), ...notes].join('\n  ');
    }

    case 'enable':
    case 'disable': {
      if (!ref) return usageError(USAGE);
      const { plugin, candidates } = findPlugin(ref);
      if (candidates) return tr('cli.mkt.pluginAmbiguous', { candidates: candidates.map((p) => `${p.sourceName}/${p.name}`).join('  ') });
      if (!plugin) return tr('cli.mkt.pluginNotFound', { ref });
      // 源禁用时注入路径会整体过滤，enable 只会造成"显示启用但不生效"的假象 → 拒绝并指路
      if (sub === 'enable' && !plugin.sourceEnabled) {
        return plugin.external
          ? tr('cli.mkt.sourceDisabledExternal', { source: plugin.sourceName })
          : tr('cli.mkt.sourceDisabledHint', { source: plugin.sourceName, source2: plugin.sourceName });
      }
      const target = sub === 'enable';
      mp.setPluginEnabled(plugin.sourceId, plugin.name, target, projectScope ? 'project' : 'global');
      const notes = await applyChanges(core, { hooksBefore });
      const extra: string[] = [];
      if (!projectScope && plugin.projectOverride !== null && plugin.projectOverride !== target) {
        // 全局改了但本项目有反向 override：本项目实际不变，明确告知
        extra.push(tr('cli.mkt.overrideNote', { state: tr(plugin.projectOverride ? 'cli.common.on' : 'cli.common.off'), name: plugin.name }));
      }
      return [tr('cli.mkt.pluginToggled', { state: tr(target ? 'cli.common.enabled' : 'cli.common.disabled'), name: plugin.name, scope: tr(projectScope ? 'cli.mkt.scopeProject' : 'cli.mkt.scopeGlobal') }), ...notes, ...extra].join('\n  ');
    }

    case 'inherit': {
      if (!ref) return usageError(usageLine('cli.usage.marketplace.inherit', core));
      const { plugin, candidates } = findPlugin(ref);
      if (candidates) return tr('cli.mkt.pluginAmbiguous', { candidates: candidates.map((p) => `${p.sourceName}/${p.name}`).join('  ') });
      if (!plugin) return tr('cli.mkt.pluginNotFound', { ref });
      if (!mp.clearProjectOverride(plugin.sourceId, plugin.name)) return tr('cli.mkt.noOverride', { name: plugin.name });
      const notes = await applyChanges(core, { hooksBefore });
      return [tr('cli.mkt.overrideCleared', { name: plugin.name, state: tr(plugin.globalEnabled ? 'cli.common.enabled' : 'cli.common.closed') }), ...notes].join('\n  ');
    }

    default:
      return usageError(tr('cli.mkt.unknownSub', { sub, usage: USAGE }));
  }
}
