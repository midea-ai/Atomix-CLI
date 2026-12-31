/**
 * MCP 能力面接入（dev-plan §3）。
 *
 * 三个来源，全部由 sema-core 原生加载：
 *   ~/.atomix/mcp.json（用户全局，ATOMIX_ROOT 域）
 *   <cwd>/.atomix/mcp.json（项目）
 *   继承的 semaclaw 能力面（~/.semaclaw/mcp.json）→ 启动时同步进 ~/.atomix/mcp.json，
 *   名称加 `claw__` 前缀标识来源。同步语义（开关隔离）：
 *     - 条目存在性随源：源新增 → 首次复制一份隔离副本（enabled 取源值作初始值）；源删除 → 本地删除
 *     - 连接配置（command/args/url 等）随源更新
 *     - enabled 开关首次复制后本地自治，两边独立控制、互不覆盖
 *   ecosystem.inheritSemaclawMcp=false 时清除全部 claw__ 条目。
 *
 * 控制面 MCP（memory/schedule/dispatch/send 等依赖群组身份的）不引入：
 * semaclaw 侧它们由代码按 agent 动态注入（mcpHelper 工厂），从不写入 ~/.semaclaw/mcp.json
 * （该文件按定义只存能力面：用户手工/UI 编辑），故全量同步即为能力面同步。
 */
import { readProtectedStorageFile, writeStorageFile } from './storageFiles';
import * as os from 'os';
import * as path from 'path';
import { AtomixCore } from 'atomix-core';
import type { MCPServerConfig } from 'atomix-core/mcp';
import { getAtomixRoot } from './paths';
import { readConfig } from './appConfig';
import { tFor } from './errText';

const INHERIT_PREFIX = 'claw__';

/** semaclaw 配置根：尊重 semaclaw 自身的 SEMACLAW_CONFIG_HOME 语义（默认 ~/.semaclaw） */
function semaclawConfigHome(): string {
  return process.env.SEMACLAW_CONFIG_HOME
    ? path.resolve(process.env.SEMACLAW_CONFIG_HOME)
    : path.join(os.homedir(), '.semaclaw');
}

interface McpFile {
  mcpServers: Record<string, Partial<MCPServerConfig>>;
}

function readMcpFile(root: string): McpFile {
  try {
    const parsed = JSON.parse(readProtectedStorageFile(path.join(root, 'mcp.json'), root)) as McpFile;
    if (parsed && typeof parsed.mcpServers === 'object' && parsed.mcpServers) return parsed;
  } catch {
    // 缺失/损坏视为空
  }
  return { mcpServers: {} };
}

/**
 * 启动时同步 semaclaw 能力面 MCP。必须在 AtomixCore 构造前调用
 * （MCPManager 在构造函数中读取全局 mcp.json）。
 */
export function syncInheritedMcp(): { inherited: string[]; removed: string[] } {
  const atomixMcpPath = path.join(getAtomixRoot(), 'mcp.json');
  const atomix = readMcpFile(getAtomixRoot());
  const before = JSON.stringify(atomix.mcpServers);

  // 上次同步的隔离副本：保留在手里用于继承本地开关，存在性由本轮源配置决定
  const localCopies = new Map<string, Partial<MCPServerConfig>>();
  for (const key of Object.keys(atomix.mcpServers)) {
    if (key.startsWith(INHERIT_PREFIX)) {
      localCopies.set(key, atomix.mcpServers[key]);
      delete atomix.mcpServers[key];
    }
  }

  const inherited: string[] = [];
  if (readConfig().ecosystem?.inheritSemaclawMcp ?? true) {
    const semaclaw = readMcpFile(semaclawConfigHome());
    for (const [name, cfg] of Object.entries(semaclaw.mcpServers)) {
      const prefixed = `${INHERIT_PREFIX}${name}`;
      const local = localCopies.get(prefixed);
      // 连接配置随源；enabled 首次复制取源值，此后本地自治（不被源侧开关覆盖）
      atomix.mcpServers[prefixed] = {
        ...cfg,
        name: prefixed,
        ...(local?.enabled !== undefined ? { enabled: local.enabled } : {}),
      };
      inherited.push(prefixed);
    }
  }
  const removed = [...localCopies.keys()].filter((k) => !inherited.includes(k));

  if (JSON.stringify(atomix.mcpServers) !== before) {
    writeStorageFile(atomixMcpPath, JSON.stringify(atomix, null, 2) + '\n');
  }
  return { inherited, removed };
}

/** /mcp 命令：分 scope 列出服务器与状态 */
export async function mcpCommand(core: AtomixCore, args: string[]): Promise<string> {
  const tr = tFor(core);
  const [sub] = args;
  if (sub && sub !== 'list') {
    return tr('cli.mcp.unknownSub', { sub });
  }
  const byScope = core.getMCPServerConfigs();
  const lines: string[] = [];
  for (const [scope, servers] of byScope) {
    for (const s of servers) {
      const name = s.config?.name ?? '?';
      const enabled = s.config?.enabled !== false;
      const inheritedTag = name.startsWith(INHERIT_PREFIX) ? tr('cli.mcp.inherited') : '';
      // scopedOut:已连接但被当前 harness 的 mcp 段屏蔽(只过滤可见性,连接照常;/harness show 看声明)
      const scopedTag = s.scopedOut ? tr('cli.mcp.blocked') : '';
      lines.push(`${enabled ? (s.scopedOut ? '◌' : '●') : '○'} ${name} [${scope}] ${s.status}${s.error ? ` — ${s.error}` : ''}${inheritedTag}${scopedTag}`);
    }
  }
  if (!lines.length) lines.push(tr('cli.mcp.none'));
  lines.push(tr('cli.mcp.configHint'));
  return lines.join('\n  ');
}
