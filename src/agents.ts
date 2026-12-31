/**
 * Subagent 人设的独立启停（模式同 skills.ts）。
 *
 * 状态存 ~/.atomix/disabled-agents.json（按人设 frontmatter name 屏蔽，
 * 独立于 semaclaw 的 disabled-subagents.json）。所有来源层统一受控
 * （builtin / marketplace managed / user / project），过滤走
 * core.reloadAgents(disabled)——读取时过滤，enable/disable 即时生效无需重启。
 * 被禁用的人设对 AgentTeam 不可见（校验与执行都拿不到）。
 */
import { readStorageFile, writeStorageFile } from './storageFiles';
import * as path from 'path';
import { AtomixCore, describeAgentExtensions } from 'atomix-core';
import type { AgentDiagnostic } from 'atomix-core';
import * as os from 'os';
import { getAtomixRoot } from './paths';
import { harnessDisabledAgents, recordAgentUniverse } from './harness'; // 惰性循环依赖，仅函数体内调用
import { usageLine } from './slashCommands';
import { tFor } from './errText';
import { t, type CliMessageKey } from './i18n';
import type { Translator } from 'atomix-core';

function disabledFile(): string {
  return path.join(getAtomixRoot(), 'disabled-agents.json');
}

export function readDisabledAgents(): Set<string> {
  try {
    const parsed = JSON.parse(readStorageFile(disabledFile())) as { disabled?: string[] };
    if (Array.isArray(parsed.disabled)) return new Set(parsed.disabled);
  } catch {
    // 文件缺失/损坏 = 默认全开
  }
  return new Set();
}

function writeDisabledAgents(disabled: Set<string>): void {
  writeStorageFile(disabledFile(), JSON.stringify({ disabled: [...disabled].sort() }, null, 2) + '\n');
}

export function disableAgent(name: string): void {
  const s = readDisabledAgents();
  s.add(name);
  writeDisabledAgents(s);
}

export function enableAgent(name: string): boolean {
  const s = readDisabledAgents();
  if (!s.delete(name)) return false;
  writeDisabledAgents(s);
  return true;
}

/** 会话就绪后调用：应用持久化的屏蔽名单。有效禁用集 = 用户手动 ∪ 当前 harness；
 * 无条件 reload（harness 回 base 时空集也要重载恢复可见性）。 */
export async function applyDisabledAgents(core: AtomixCore): Promise<void> {
  // 两段式同 applyDisabledSkills:agents 注册表读取时按 config 名单过滤,先清空过滤
  // 重扫拿真实全集(mtime 缓存,二次 init 便宜),回写 harness 侧缓存,再按并集过滤
  await core.reloadAgents(new Set());
  const allNames = core.getAgentsInfo().map((a) => a.name);
  recordAgentUniverse(core, allNames);
  const disabled = new Set([...readDisabledAgents(), ...harnessDisabledAgents(core, allNames)]);
  await core.reloadAgents(disabled);
}

/** 诊断块(`/agents list` 自查):✗ = error(未加载),△ = warn(已加载但被收窄 / 覆盖);无诊断返回空 */
export function formatAgentDiagnostics(diagnostics: AgentDiagnostic[], tr: Translator<CliMessageKey> = t): string[] {
  if (!diagnostics.length) return [];
  const home = os.homedir();
  const tilde = (p: string) => (home && p.startsWith(home + path.sep) ? '~' + p.slice(home.length) : p);
  const order = { error: 0, warn: 1 } as const;
  const sorted = [...diagnostics].sort((a, b) => order[a.level] - order[b.level] || a.file.localeCompare(b.file));
  const lines = [tr('cli.agents.diagHeader', { count: sorted.length })];
  for (const d of sorted) {
    const mark = d.level === 'error' ? '✗' : '△';
    const subject = d.level === 'error' || !d.name ? tilde(d.file) : d.name;
    lines.push(`  ${mark} ${subject} [${d.locate}] — ${d.message}`);
  }
  return lines;
}

/** /agents 命令：列表与启停 */
export async function agentsCommand(core: AtomixCore, args: string[]): Promise<string> {
  const tr = tFor(core);
  const [sub, ...rest] = args;
  const usage = (k: 'cli.usage.agents' | 'cli.usage.agents.enable' | 'cli.usage.agents.disable') => usageLine(k, core);
  const name = rest.join(' ').trim();
  switch (sub) {
    case undefined:
    case 'list': {
      const infos = [...core.getAgentsInfo()].sort(
        (a, b) => a.locate.localeCompare(b.locate) || a.name.localeCompare(b.name),
      );
      const disabledSet = readDisabledAgents();
      // 防御性过滤：禁用名单以文件为准（同 skillsCommand）
      const diagnostics = core.getAgentsDiagnostics();
      const warned = new Set(diagnostics.filter((d) => d.level === 'warn' && d.name).map((d) => d.name));
      const lines = infos
        .filter((a) => !disabledSet.has(a.name))
        .map((a) => {
          const desc = a.description ? ` — ${a.description.length > 60 ? a.description.slice(0, 60) + '…' : a.description}` : '';
          // 扩展字段摘要(harness-plugin-v1 §9 修订 13)与 △(已加载但被收窄)标记共存
          const ext = describeAgentExtensions(a);
          const mark = warned.has(a.name) ? ' △' : '';
          return `● ${a.name} [${a.locate}]${ext ? ' ' + ext : ''}${desc}${mark}`;
        });
      for (const n of [...disabledSet].sort()) lines.push(tr('cli.agents.disabledItem', { name: n }));
      if (!lines.length) lines.push(tr('cli.agents.none'));
      lines.push(tr('cli.agents.legend', { noDisabled: disabledSet.size === 0 ? tr('cli.common.noDisabled') : '', usage: usage('cli.usage.agents') }));
      lines.push(...formatAgentDiagnostics(diagnostics, tr));
      return lines.join('\n  ');
    }
    case 'disable': {
      if (!name) return usage('cli.usage.agents.disable');
      disableAgent(name);
      await applyDisabledAgents(core);
      return tr('cli.agents.disabled', { name });
    }
    case 'enable': {
      if (!name) return usage('cli.usage.agents.enable');
      if (!enableAgent(name)) return tr('cli.common.notDisabled', { name });
      await applyDisabledAgents(core);
      return tr('cli.agents.enabled', { name });
    }
    default:
      return tr('cli.agents.unknownSub', { sub, usage: usage('cli.usage.agents') });
  }
}
