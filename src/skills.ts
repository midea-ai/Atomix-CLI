/**
 * Skills 多层来源与独立启停（dev-plan §3）。
 *
 * 来源层（低 → 高优先级）：
 *   ecosystem 注入（skillsExtraDirs，最低优先级）：~/.claude/skills、~/.semaclaw/managed/skills、
 *   config.ecosystem.sharedSkillDirs —— 定义共享，启停独立；
 *   atomix-core 原生：~/.atomix/skills（user，ATOMIX_ROOT 域）+ <cwd>/.atomix/skills（project）
 *   —— 同名时 atomix 原生覆盖生态来源。
 *
 * 启停：~/.atomix/disabled-skills.json（按 SKILL.md frontmatter name 屏蔽，
 * 独立于 semaclaw 的 disabled-skills.json）。extraDirs 传父目录原样注入，
 * 过滤统一走 core.reloadSkills(disabled)——enable/disable 即时生效无需重启。
 */
import { readStorageFile, writeStorageFile } from './storageFiles';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { AtomixCore } from 'atomix-core';
import { getAtomixRoot } from './paths';
import { harnessDisabledSkills, recordSkillUniverse } from './harness'; // 惰性循环依赖（harness.ts 动态 import 本模块），仅函数体内调用
import { readConfig } from './appConfig';
import { getMarketplace, listSessionDirs } from './marketplace';
import { usageLine } from './slashCommands';
import { tFor } from './errText';

export type SkillDirEntry = { dir: string; locate: 'user' | 'project' | 'managed' | 'workspace' };

// ===== 启停持久化 =====

function disabledFile(): string {
  return path.join(getAtomixRoot(), 'disabled-skills.json');
}

export function readDisabledSkills(): Set<string> {
  try {
    const parsed = JSON.parse(readStorageFile(disabledFile())) as { disabled?: string[] };
    if (Array.isArray(parsed.disabled)) return new Set(parsed.disabled);
  } catch {
    // 文件缺失/损坏 = 默认全开
  }
  return new Set();
}

function writeDisabledSkills(disabled: Set<string>): void {
  writeStorageFile(disabledFile(), JSON.stringify({ disabled: [...disabled].sort() }, null, 2) + '\n');
}

export function disableSkill(name: string): void {
  const s = readDisabledSkills();
  s.add(name);
  writeDisabledSkills(s);
}

export function enableSkill(name: string): boolean {
  const s = readDisabledSkills();
  if (!s.delete(name)) return false;
  writeDisabledSkills(s);
  return true;
}

// ===== 生态来源目录 =====

function resolveTilde(p: string): string {
  return p.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : path.resolve(p);
}

function computeSkillsExtraDirs(): SkillDirEntry[] {
  const eco = readConfig().ecosystem ?? {};
  const dirs: SkillDirEntry[] = [];

  const claudeSkills = path.join(os.homedir(), '.claude', 'skills');
  if ((eco.inheritClaudeSkills ?? true) && fs.existsSync(claudeSkills)) {
    dirs.push({ dir: claudeSkills, locate: 'user' });
  }
  const semaclawHome = process.env.SEMACLAW_CONFIG_HOME
    ? path.resolve(process.env.SEMACLAW_CONFIG_HOME)
    : path.join(os.homedir(), '.semaclaw');
  const managedSkills = path.join(semaclawHome, 'managed', 'skills');
  if ((eco.inheritSemaclawManagedSkills ?? true) && fs.existsSync(managedSkills)) {
    dirs.push({ dir: managedSkills, locate: 'managed' });
  }
  for (const d of eco.sharedSkillDirs ?? []) {
    const resolved = resolveTilde(d);
    if (fs.existsSync(resolved)) dirs.push({ dir: resolved, locate: 'managed' });
  }
  // marketplace 启用插件的 skills/commands 目录：高于其他生态来源、低于 ~/.atomix/skills
  dirs.push(...getMarketplace().getSkillExtraDirs());
  return dirs;
}

/** 组装 skillsExtraDirs（传给 AtomixCore 构造函数；父目录原样，过滤走 reloadSkills） */
export function buildSkillsExtraDirs(): SkillDirEntry[] {
  return computeSkillsExtraDirs();
}

/** marketplace 启停变更后调用：对所有登记 session（marketplace.registerSessionDirs）原地重算
 * 目录数组（core 持有同一引用），随后由调用方逐 session core.reloadSkills 生效 */
export function refreshSkillsExtraDirs(): void {
  const fresh = computeSkillsExtraDirs();
  for (const [, d] of listSessionDirs()) d.skills.splice(0, d.skills.length, ...fresh);
}

/** 会话就绪后调用：按独立启停状态过滤全部来源（含 sema-core 原生 user/project 层）。
 * 有效禁用集 = 用户手动禁用 ∪ 当前 harness 禁用（docs/harness-plugin-v1.md §5）。
 * 无条件 reload：harness 切换可能是"解禁"（回 base），空集也必须重载恢复可见性。 */
export function applyDisabledSkills(core: AtomixCore): void {
  // 先重扫拿供给全集(core 注册表本身不过滤,includeDisabled 直读),harness whitelist 补集
  // 针对全集算(否则前一个 harness 的禁用项会在下一个 whitelist 下复活/漏禁),再把并集写成本 session 的屏蔽名单
  core.reloadSkills();
  const allNames = core.getSkillsInfo({ includeDisabled: true }).map((s) => s.name);
  recordSkillUniverse(core, allNames);
  const disabled = new Set([...readDisabledSkills(), ...harnessDisabledSkills(core, allNames)]);
  core.reloadSkills(disabled);
}

// ===== /skills 命令 =====

const LOCATE_LABEL: Record<string, string> = {
  user: 'user',
  project: 'project',
  managed: 'managed',
  workspace: 'workspace',
};

/** 来源标签：按实际路径细分（~/.claude 与 semaclaw 目录混在 user/managed 里认不出来） */
function sourceLabel(s: { locate: string; filePath?: string }): string {
  const p = s.filePath ?? '';
  if (p.includes(`${path.sep}.claude${path.sep}`)) return 'claude';
  if (p.includes(`${path.sep}.semaclaw${path.sep}`)) return 'semaclaw';
  if (p.includes(`${path.sep}marketplace${path.sep}`)) return 'marketplace';
  return LOCATE_LABEL[s.locate] ?? s.locate;
}

/** 列表行形如 `name [source]`，整行粘贴时去掉尾部来源标签 */
function stripSourceLabel(s: string): string {
  return s.replace(/\s*\[[^\]]*\]\s*$/, '').trim();
}

/** semaclaw 配置根（与 mcpInherit 同语义） */
function semaclawConfigHome(): string {
  return process.env.SEMACLAW_CONFIG_HOME
    ? path.resolve(process.env.SEMACLAW_CONFIG_HOME)
    : path.join(os.homedir(), '.semaclaw');
}

export async function skillsCommand(core: AtomixCore, args: string[]): Promise<string> {
  const tr = tFor(core);
  const [sub, ...rest] = args;
  const usage = (k: 'cli.usage.skills' | 'cli.usage.skills.enable' | 'cli.usage.skills.disable') => usageLine(k, core);
  const name = rest.join(' ').trim();
  switch (sub) {
    case undefined:
    case 'list': {
      const infos = [...core.getSkillsInfo()].sort(
        (a, b) => a.locate.localeCompare(b.locate) || a.name.localeCompare(b.name),
      );
      const disabledSet = readDisabledSkills();
      // 防御性过滤：禁用名单以文件为准，即使注册表尚未过滤（重建竞态等）也不误显 ●
      const lines = infos
        .filter((s) => !disabledSet.has(s.name))
        .map((s) => {
          const desc = s.description ? ` — ${s.description.length > 60 ? s.description.slice(0, 60) + '…' : s.description}` : '';
          return `● ${s.name} [${sourceLabel(s)}]${desc}`;
        });
      for (const n of [...disabledSet].sort()) lines.push(tr('cli.skills.disabledItem', { name: n }));
      if (!lines.length) lines.push(tr('cli.skills.none'));
      lines.push(tr('cli.skills.legend', { noDisabled: disabledSet.size === 0 ? tr('cli.common.noDisabled') : '', usage: usage('cli.usage.skills') }));
      return lines.join('\n  ');
    }
    case 'disable': {
      if (!name) return usage('cli.usage.skills.disable');
      // 只接受供给全集里的真实名字：写进名单的名字对不上任何 skill 就静默不生效
      const all = new Set(core.getSkillsInfo({ includeDisabled: true }).map((s) => s.name));
      const target = all.has(name) ? name : stripSourceLabel(name);
      if (!all.has(target)) return tr('cli.skills.unknownName', { name });
      disableSkill(target);
      applyDisabledSkills(core);
      return tr('cli.skills.disabled', { name: target });
    }
    case 'enable': {
      if (!name) return usage('cli.usage.skills.enable');
      // 原样优先（可清掉名单里的历史脏条目），再试去掉来源标签
      const target = enableSkill(name) ? name : enableSkill(stripSourceLabel(name)) ? stripSourceLabel(name) : null;
      if (!target) return tr('cli.common.notDisabled', { name });
      applyDisabledSkills(core);
      return tr('cli.skills.enabled', { name: target });
    }
    case 'import-disabled': {
      // 一次性导入 semaclaw 的禁用名单（只取与当前已加载 skill 的交集，
      // 避免导入一堆 atomix 里不存在的名字）。启停状态仍各自独立，此后互不跟随。
      const semaclawDisabled = (() => {
        try {
          const parsed = JSON.parse(
            readStorageFile(path.join(semaclawConfigHome(), 'disabled-skills.json')),
          ) as { disabled?: string[] };
          return Array.isArray(parsed.disabled) ? parsed.disabled : [];
        } catch {
          return [];
        }
      })();
      if (!semaclawDisabled.length) return tr('cli.skills.importNone');
      const known = new Set(core.getSkillsInfo().map((s) => s.name));
      const toImport = semaclawDisabled.filter((n) => known.has(n));
      if (!toImport.length) return tr('cli.skills.importNoMatch', { count: semaclawDisabled.length });
      const merged = readDisabledSkills();
      for (const n of toImport) merged.add(n);
      writeDisabledSkills(merged);
      applyDisabledSkills(core);
      return tr('cli.skills.imported', { count: toImport.length, total: semaclawDisabled.length, names: toImport.join('  ') });
    }
    default:
      return tr('cli.skills.unknownSub', { sub, usage: usage('cli.usage.skills') });
  }
}
