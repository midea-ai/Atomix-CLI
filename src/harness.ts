/**
 * Harness 装配层（docs/harness-plugin-v1.md,阶段一 P0/P1）。
 *
 * 概念:harness = 四张清单(规则段/工具/skill/subagent)的具名完整快照(非 delta)。
 *   供给(插件加东西)走 marketplace 既有通道;本模块只管取舍(哪些在场)+ 规则段。
 *
 * 存储(§5):
 *   定义(profile 库)  ~/.atomix/harness/<name>/harness.yaml + rules.md(+ SOUL.md,修订 5 专属人设,存在即用)—— 用户资产,全局
 *   选择(项目态)      <cwd>/.atomix/harness-state.json { "active": "<name>" } —— 不存在 = base
 *   base 是隐式 harness(默认装配基线),永远存在,不需要目录。
 *
 * 应用(§7):resolveHarness 为纯函数;应用 = core.updateAssemblyConfig(七键:工具四键 + prompt 组 + memoryFiles + personaFile)
 *   + reloadSkills/reloadAgents(与用户手动禁用名单取并)。切换 = 整体替换回基线再套新快照。
 */
import { errText, tFor } from './errText';
import { notice, type Notice } from './notice';
import { usageLine } from './slashCommands';
import { padDisplay } from './textWidth';
import type { NoteItem } from './sessionTypes';
import { t, type CliMessageKey } from './i18n';
import type { Translator } from 'atomix-core';
import { displayWidth } from './textWidth';

type Tr = Translator<CliMessageKey>;
import { readProtectedStorageFile, writeStorageFile, checkedDirectory } from './storageFiles';
import * as fs from 'fs';
import * as path from 'path';
import YAML from 'yaml';
import { PROMPT_SECTION_CATALOG } from 'atomix-core';
import type { AtomixCore, PromptOverrides, PromptSectionInsert, MemoryFileSpec, ModelOverrides, TemperatureOverrides, ModelProfileInfo, MCPScope, SelectionSpec, MCPSpec, ListMode } from 'atomix-core';
import { modelForcesTemperatureOne, modelRejectsTemperature, modelTemperatureGatedByThinking, isValidTemperature, DEFAULT_ANTHROPIC_TEMPERATURE, computeDisabledFrom } from 'atomix-core';
import { getAtomixRoot } from './paths';

// ===== 类型(§6 schema) =====

// SelectionSpec / MCPSpec / ListMode 与 computeDisabledFrom 已下沉进 core(harness-plugin-v1 §9 修订 13:
// subagent frontmatter 与 harness.yaml 共用同一子 schema,避免两份实现漂移);这里 re-export 保持既有 import 路径
export type { SelectionSpec, MCPSpec, ListMode } from 'atomix-core';
export { computeDisabledFrom } from 'atomix-core';

/** 模型槽位(harness-model-v1 §1.1):yaml 单字符串展开为双槽;对象形式未写的槽位跟随 base。 */
export interface ModelSlots { main?: string; quick?: string }
/** 温度槽位(model-temperature-v1 §1.2):yaml 单个数只落 main(quick 沿用下层);对象按槽位。 */
export interface TemperatureSlots { main?: number; quick?: number }
const MODEL_SLOTS = ['main', 'quick'] as const;
type ModelSlot = (typeof MODEL_SLOTS)[number];

interface HarnessDoc {
  name: string;
  description?: string;
  version?: string;
  rulesText: string; // rules.md 内容(已读入;yaml 的 rules 字段是文件名)
  tools: { mode: ListMode; useTools: string[] | null; disable: string[]; enable: string[]; defer: string[]; pin: string[] };
  skills: SelectionSpec;
  agents: SelectionSpec;
  mcp: MCPSpec | null;             // `mcp` 段(修订 12):null = 整段缺省(跟随 mcp.json 基线,不下发 overlay)
  prompt: PromptOverrides | null;  // 系统提示分段覆盖(security 锁定段等非法项已剥离)
  promptWarnings: string[];        // 解析时剥离项的告警(切换/show 时透出)
  memory: 'on' | 'off' | null;     // memory-v1 §4.2(M4 三态):off = 关记忆注入,on = 强制开(下发 potential),null = 跟随 base
  persona: 'on' | 'off' | null;    // 人设开关键(M4);修订 5 起与 soulPath 组合成决策表(见 resolveHarness)
  soulPath: string | null;         // 修订 5:harness 专属人设 <dir>/SOUL.md,存在即用(固定文件名,yaml 不接受路径)
  model: ModelSlots | null;        // harness-model-v1 §1.1:声明的模型(单串已展开为双槽);null = 未声明(跟随 base)
  thinking: boolean | null;        // thinking 开关(2026-09-07):true/false = 应用 harness 时下发;null = 未声明(跟随 base)。只对 main 生效,quick 恒关(core 既有设定)
  temperature: TemperatureSlots | null; // 温度(model-temperature-v1 §1.2):单个数已展开为 { main };null = 未声明(跟随 profile / 协议默认)
  toggleWarnings: string[];        // memory / persona / model / thinking / temperature 键非法值告警
  dir: string;
}

/** 装配基线 = 默认装配(base)。入口构造 AtomixCore 时传入的取舍侧初值。 */
export interface HarnessBaseline {
  useTools: string[] | null;
  deferBuiltinTools?: string[];
  /** 记忆注入的启动快照(cli buildContextFilesConfig 产出;null = 供给层关)。undefined = 宿主未提供 → harness 不碰该键。 */
  memoryFiles?: MemoryFileSpec[] | null;
  /** 人设的启动快照(同上;null = 供给层关)。undefined = 宿主未提供 → harness 不碰该键。 */
  personaFile?: string | null;
  /** potential 供给(buildPotentialContextFiles 产出,harness `memory: on` 时下发):无视总开关,尊重 global/project 细分。
   * null = config 把可用项全部关死,`on` 无货可开;undefined = 宿主未提供 → `on` 回落 base 值。
   * 人设无 potential(评审修复,推翻 M5 决定 ③):严格隔离,非 base harness 不借 base 的 SOUL.md。 */
  potentialMemoryFiles?: MemoryFileSpec[] | null;
  /** thinking 的启动值(cli 构造 core 时为关)。undefined = 宿主未提供 → 未声明的 harness 不碰该键。 */
  thinking?: boolean;
  /** 任何装配下都摘掉的工具(session-api-v1 §13:headless 会话没人能答的交互工具)。harness 显式列出也摘;useTools 为 null 时先展开全集再减。 */
  excludeTools?: string[];
}

/** 解析结果:可直接落到热更新入口的完整装配。 */
export interface ResolvedHarness {
  name: string;
  useTools: string[] | null;
  deferBuiltinTools: string[];
  pinnedTools: string[];
  customRules: string;
  promptOverrides: PromptOverrides | null; // 系统提示分段覆盖;null = 默认组装
  memoryFiles: MemoryFileSpec[] | null | undefined; // null = 不注入记忆(harness 关或供给层关);undefined = 基线未知,不下发该键
  personaFile: string | null | undefined;  // 同上,人设(M4)
  warnings: string[];                      // 解析剥离项告警(security 锁定段等)
  dirName: string;                         // 库目录名(/harness use 的参数;与 yaml name 可不同)。base = 'base'
  modelOverrides: ModelOverrides | null;   // 实际生效的会话级模型覆盖(已剔除回落槽位);null = 全跟随 base
  modelDeclared: ModelSlots | null;        // yaml 声明原值(单串已展开);show / status 标注用
  modelFallback: ModelSlots | null;        // 回落槽位 → 声明值(声明的模型不在 model.conf,该槽位改用 base);null = 无回落
  thinkingDeclared: boolean | null;        // yaml thinking 原值;null = 未声明(摘要 / status 标注用)
  temperatureOverrides: TemperatureOverrides | null; // 实际下发的会话级温度覆盖(已剔除模型侧不接受的槽位);null = 无
  temperatureDeclared: TemperatureSlots | null;      // yaml 声明原值(单个数已展开为 { main });摘要 / 写回用
  thinking: boolean | undefined;           // 应用时下发的值(声明 ?? 基线);undefined = 基线未知且未声明,不下发该键
  skillsSpec: SelectionSpec | null; // null = base(无取舍);运行期过滤按 spec + 实时全集重算
  agentsSpec: SelectionSpec | null;
  /** MCP overlay(修订 12):每次应用都下发,null = 清场(base / 整段缺省都是 null,完整快照:换 harness 不残留上一个的屏蔽) */
  mcpScope: MCPScope | null;
  mcpDeclared: MCPSpec | null;      // yaml 原声明;show 用
  skillsDisabled: Set<string>; // resolve 时全集下的展示值(show/diff 用)
  agentsDisabled: Set<string>;
}

export const BASE_HARNESS = 'base';

// ===== 运行态(每 core 实例一份,session-api-v1 §3.3) =====

/**
 * 一个 AtomixCore 实例对应一份 harness 运行态。以 WeakMap 挂在 core 上:同一进程内多个 session
 * 各自选 harness 互不干扰,调用方仍只传 core,不必自己持有句柄。
 */
interface HarnessRuntime {
  baseline: HarnessBaseline;
  activeMemoryFiles: MemoryFileSpec[] | null | undefined; // 最近一次 applyAssembly 下发的记忆注入值
  activePersonaFile: string | null | undefined;           // 同上,人设(M4)
  activeThinking: boolean | undefined;                    // 最近一次 applyAssembly 下发的 thinking(不跟踪之后的 /thinking 临时切换)
  projectDir: string;
  active: ResolvedHarness | null; // null = base
  /** 会话级覆盖(initHarness 传入名字):不来自项目态文件,也不写回。/harness 摘要据此标注 */
  overridden: boolean;
  // 全集缓存:applyDisabledSkills/Agents 每次全量重扫后回写。
  // agent 注册表是"已过滤视图"(读取时过滤),whitelist 求补必须针对未过滤全集,否则上一个
  // harness 的禁用项会污染下一个的补集(被 A 拉黑的项不在 B 的"全集"里 → B 白名单算不出它 → 复活)。
  fullSkillNames: string[] | null;
  fullAgentNames: string[] | null;
}

const runtimes = new WeakMap<object, HarnessRuntime>();

function runtimeOf(core: AtomixCore): HarnessRuntime | null {
  return runtimes.get(core) ?? null;
}
function requireRuntime(core: AtomixCore): HarnessRuntime {
  const rt = runtimeOf(core);
  if (!rt) throw new Error('harness not initialized (initHarness not called)');
  return rt;
}

export type HarnessToggleOverride = 'on' | 'off' | null;
/** 人设偏移多一态 swap:base 与 harness 都开但换了文件(修订 5 专属人设替换 base 的)。 */
export type HarnessPersonaOverride = 'on' | 'off' | 'swap' | null;

/** 当前值相对 base 的偏移:off = harness 关了 base 开着的,on = 开了 base 关着的,null = 跟随 base(含宿主未交管)。 */
function overrideOf(activeValue: unknown, baseValue: unknown): HarnessToggleOverride {
  if (baseValue === undefined || activeValue === undefined) return null;
  const baseOn = baseValue !== null;
  const activeOn = activeValue !== null;
  return activeOn === baseOn ? null : activeOn ? 'on' : 'off';
}

function personaOverrideOf(activeValue: string | null | undefined, baseValue: string | null | undefined): HarnessPersonaOverride {
  const basic = overrideOf(activeValue, baseValue);
  if (basic !== null) return basic;
  // 同为开但路径不同 = 专属替换(修订 5)
  if (activeValue && baseValue && activeValue !== baseValue) return 'swap';
  return null;
}

/** 当前 harness 相对 base 的记忆注入偏移(memory-v1 §4.2 M4);`/status`、`/memory` 展示用。未初始化 = 跟随 base。 */
export function harnessMemoryOverride(core: AtomixCore): HarnessToggleOverride {
  const rt = runtimeOf(core);
  return rt ? overrideOf(rt.activeMemoryFiles, rt.baseline.memoryFiles) : null;
}
/** 同上,人设(修订 5 起含 swap 态)。 */
export function harnessPersonaOverride(core: AtomixCore): HarnessPersonaOverride {
  const rt = runtimeOf(core);
  return rt ? personaOverrideOf(rt.activePersonaFile, rt.baseline.personaFile) : null;
}
/** 当前生效的人设文件(memory-v1 修订 5):`/memory` 的 soul 读写目标。undefined = 宿主未交管,null = 当前无人设。 */
export function getActivePersonaFile(core: AtomixCore): string | null | undefined {
  return runtimeOf(core)?.activePersonaFile;
}

export function getActiveHarnessName(core: AtomixCore): string {
  return runtimeOf(core)?.active?.name ?? BASE_HARNESS;
}
/** 当前 harness 的库目录名(`/harness use` 的参数;身份判断用这个,yaml name 只用于展示)。base = 'base'。 */
export function getActiveHarnessDir(core: AtomixCore): string {
  return runtimeOf(core)?.active?.dirName ?? BASE_HARNESS;
}
/** 当前是否处于非 base harness(身份判断,与展示名无关)。 */
export function isHarnessActive(core: AtomixCore): boolean {
  return !!runtimeOf(core)?.active;
}
/** 基线 excludeTools 过滤(session-api-v1 §13):无排除项时原样返回(null 仍是 null);有排除项时 null 先展开成内置全集再减。 */
function withoutExcluded(core: AtomixCore, rt: HarnessRuntime, useTools: string[] | null): string[] | null {
  const ex = rt.baseline.excludeTools;
  if (!ex?.length) return useTools;
  const drop = new Set(ex);
  return (useTools ?? core.getToolInfos().map((t) => t.name)).filter((n) => !drop.has(n));
}

/** 当前生效的工具白名单(harness 解析值 ?? 基线,已过 excludeTools);null = 全量。goal 模式摘除 / 恢复交互工具用(docs/goal-mode-v1.md §2.1)。 */
export function getActiveUseTools(core: AtomixCore): string[] | null {
  const rt = runtimeOf(core);
  if (!rt) return null;
  const v = withoutExcluded(core, rt, rt.active?.useTools ?? rt.baseline.useTools);
  return v ? [...v] : null;
}

// ===== thinking 开关(harness thinking 字段,2026-09-07) =====
// 语义:harness.yaml `thinking: on|off` 在应用 harness 时(启动 / /harness use|reset)一次性下发 core,未声明 = 基线(cli 为关)。
// 不做热切换:会话内 /thinking 仍是临时开关,不写回 harness.yaml,也不跟踪;切换 harness 时按声明重置。
// 只对 main 生效、quick 恒关是 core queryLLM 的既有设定,这里不另加槽位。

/** 当前 harness yaml 声明的 thinking;null = 未声明 / base。 */
export function harnessThinking(core: AtomixCore): boolean | null {
  return runtimeOf(core)?.active?.thinkingDeclared ?? null;
}
/** 最近一次应用 harness 时下发的 thinking 值(UI 在启动 / 切换后据此同步自己的开关状态);undefined = 宿主自管,从未下发。 */
export function appliedThinking(core: AtomixCore): boolean | undefined {
  return runtimeOf(core)?.activeThinking;
}
/** `/status` 的 thinking 行:current = UI 当前开关;声明来源与临时偏离都标出来。 */
export function thinkingStatusLine(core: AtomixCore, current: boolean): string {
  const tr = tFor(core);
  const on = (v: boolean) => (v ? 'on' : 'off');
  const declared = harnessThinking(core);
  if (declared === null) return on(current);
  const dir = getActiveHarnessDir(core);
  return declared === current
    ? tr('cli.harness.thinking.declared', { on: on(current), dir })
    : tr('cli.harness.thinking.diverged', { on: on(current), dir, declared: on(declared), dir2: dir });
}

// ===== 温度(model-temperature-v1) =====

/** 当前 harness yaml 声明的温度原值;null = 未声明 / base。 */
export function harnessTemperature(core: AtomixCore): TemperatureSlots | null {
  return runtimeOf(core)?.active?.temperatureDeclared ?? null;
}
/** 当前实际下发的会话级温度覆盖(已剔除模型侧不接受的槽位);null = 无。 */
export function harnessTemperatureOverride(core: AtomixCore): TemperatureOverrides | null {
  return runtimeOf(core)?.active?.temperatureOverrides ?? null;
}

export type TemperatureSource = 'harness' | 'profile' | 'default' | 'fixed' | 'unsupported';
/**
 * 一个槽位的温度:区分"配置值"与"实际生效值"(评审 P2)。镜像 core `resolveTemperature` 的规则:
 * 非法配置逐层降级、anthropic 上限截断、thinking 开时不发——core 里静默处理的,这里都给出原因文案。
 */
export interface EffectiveTemperature {
  /** thinking 关时实际会发的值;null = 不发(openai 协议默认 / 模型不支持) */
  value: number | null;
  from: TemperatureSource;
  /** 配置原值(harness / profile);被截断时与 value 不同 */
  configured?: number;
  /** thinking 开时不发:gpt-5.1 / 5.2(effort ≠ none 不接受)与 anthropic 原生协议(extended thinking 不接受非 1) */
  gatedByThinking?: boolean;
  /** 降级 / 截断 / 忽略的原因(可能多条) */
  notes?: string[];
}
/** 各槽位的生效温度与来源(镜像 core `resolveTemperature`;thinking 维度由展示层按当前开关决定)。 */
export function effectiveTemperatures(core: AtomixCore): { main: EffectiveTemperature; quick: EffectiveTemperature } {
  const tr = tFor(core);
  const models = effectiveModels(core);
  const profiles = core.getModelProfiles();
  const over = harnessTemperatureOverride(core);
  const one = (slot: ModelSlot): EffectiveTemperature => {
    const prof = profiles.find((p) => p.name === models[slot]);
    const mn = prof?.modelName;
    if (mn && modelForcesTemperatureOne(mn)) return { value: 1, from: 'fixed' };
    if (mn && modelRejectsTemperature(mn)) return { value: null, from: 'unsupported' };
    const anthropic = prof?.adapt === 'anthropic';
    const gatedByThinking = anthropic || (mn ? modelTemperatureGatedByThinking(mn) : false);
    const notes: string[] = [];
    // 逐层取值,非法的跳过并记原因(core 同样降级,只是静默)
    let from: TemperatureSource = 'default';
    let raw: number | undefined;
    const o = over?.[slot];
    if (o !== undefined) {
      if (isValidTemperature(o)) { raw = o; from = 'harness'; }
      else notes.push(`harness value ${JSON.stringify(o)} is invalid (must be 0–2); ignored`);
    }
    if (raw === undefined && prof?.temperature !== undefined) {
      if (isValidTemperature(prof.temperature)) { raw = prof.temperature; from = 'profile'; }
      else notes.push(`profile value ${JSON.stringify(prof.temperature)} is invalid (must be 0–2); ignored`);
    }
    if (raw === undefined) {
      return { value: anthropic ? DEFAULT_ANTHROPIC_TEMPERATURE : null, from: 'default', ...(gatedByThinking ? { gatedByThinking } : {}), ...(notes.length ? { notes } : {}) };
    }
    let value = raw;
    if (anthropic && value > 1) { value = 1; notes.push(`declared ${raw} exceeds the anthropic protocol cap; 1 is sent`); }
    return { value, from, configured: raw, ...(gatedByThinking ? { gatedByThinking } : {}), ...(notes.length ? { notes } : {}) };
  };
  return { main: one('main'), quick: one('quick') };
}
/**
 * 单槽位文案。thinkingOn 已知且该槽位 thinking 开时不发 → 以"不发"开头并带上配置值;未知时只提示"thinking 开时不发"。
 * 例:`0.3(harness)` / `1(harness;声明 1.5 超 anthropic 协议上限,实际按 1 发)` / `不发(thinking 开;配置 0.3(harness))` / `默认(服务端)` / `1(模型固定)` / `不支持`
 */
export function formatTemperature(e: EffectiveTemperature, thinkingOn?: boolean, tr: Tr = t): string {
  if (e.from === 'fixed') return tr('cli.temp.fixed');
  if (e.from === 'unsupported') return tr('cli.temp.unsupported');
  const notes = e.notes?.length ? ';' + e.notes.join(';') : '';
  const hint = e.gatedByThinking && thinkingOn === undefined ? tr('cli.temp.gatedHint') : '';
  if (e.from === 'default') {
    if (thinkingOn && e.gatedByThinking) return tr('cli.temp.notSentDefault', { whenOff: e.value === null ? tr('cli.temp.offServerDefault') : tr('cli.temp.offDefault', { value: e.value }), notes });
    return tr('cli.temp.default', { value: e.value === null ? tr('cli.temp.server') : e.value, notes, hint });
  }
  const cfg = `${e.configured ?? e.value}(${e.from})`;
  if (thinkingOn && e.gatedByThinking) return tr('cli.temp.notSentConfigured', { cfg, notes });
  return `${e.value}(${e.from}${notes}${hint})`;
}
/** `/status` 的 temp 行;传入 UI 当前 thinking 开关即可标出"当前不发"。quick 恒关 thinking,不带该维度。 */
export function temperatureStatusLine(core: AtomixCore, thinkingOn?: boolean): string {
  const t = effectiveTemperatures(core);
  const tr = tFor(core);
  return `main=${formatTemperature(t.main, thinkingOn, tr)}  quick=${formatTemperature(t.quick, false, tr)}`;
}

/** 当前 harness 实际生效的会话级模型覆盖(harness-model-v1);base / 未声明 / 全部回落 = null。 */
export function harnessModelOverride(core: AtomixCore): ModelOverrides | null {
  return runtimeOf(core)?.active?.modelOverrides ?? null;
}
/** 当前 harness 声明了但 model.conf 里不存在、已回落 base 的槽位(槽位 → 声明值);无回落 = null。 */
export function harnessModelFallback(core: AtomixCore): ModelSlots | null {
  return runtimeOf(core)?.active?.modelFallback ?? null;
}
/** 当前 harness yaml 声明的模型原值(生效 + 回落的并集);`/model del` 的拒绝依据——回落中的声明也算"在用"。 */
export function harnessModelDeclared(core: AtomixCore): ModelSlots | null {
  return runtimeOf(core)?.active?.modelDeclared ?? null;
}

export type ModelSource = 'base' | 'harness' | 'fallback';
/** 本会话各槽位实际使用的模型与来源(`/status`、TUI、serve 元数据共用)。 */
export interface EffectiveModels {
  main: string;
  quick: string;
  mainFrom: ModelSource;
  quickFrom: ModelSource;
  /** 回落槽位 → yaml 声明值;无回落时缺省 */
  fallback?: ModelSlots;
}
export function effectiveModels(core: AtomixCore): EffectiveModels {
  const base = core.getModelPointers();
  const over = harnessModelOverride(core);
  const fb = harnessModelFallback(core);
  const pick = (slot: ModelSlot): [string, ModelSource] =>
    over?.[slot] ? [over[slot]!, 'harness'] : [base[slot], fb?.[slot] ? 'fallback' : 'base'];
  const [main, mainFrom] = pick('main');
  const [quick, quickFrom] = pick('quick');
  return { main, quick, mainFrom, quickFrom, ...(fb ? { fallback: fb } : {}) };
}

/** `/status` 的 model 行:纯 base 保持旧格式;有 harness 覆盖标来源;有回落整行以 ⚠ 起头且 tone=warn(渲染层按 tone 着色)。 */
export function modelStatusLine(core: AtomixCore): Notice {
  const tr = tFor(core);
  const m = effectiveModels(core);
  if (m.mainFrom === 'base' && m.quickFrom === 'base') return notice(`main=${m.main || '-'}  quick=${m.quick || '-'}`);
  const part = (slot: ModelSlot): string => {
    const v = m[slot] || '-';
    const from = slot === 'main' ? m.mainFrom : m.quickFrom;
    if (from === 'fallback') return tr('cli.harness.modelSlotFallback', { slot, value: v, declared: m.fallback?.[slot] });
    return `${slot}=${v} (${from})`;
  };
  return notice(`${m.fallback ? '⚠ ' : ''}${part('main')}  ${part('quick')}`, m.fallback ? 'warn' : 'info');
}

/** 当前 harness 是否为会话级覆盖(initHarness 传名,未写项目态)。 */
export function isHarnessOverridden(core: AtomixCore): boolean {
  return runtimeOf(core)?.overridden ?? false;
}

export function recordSkillUniverse(core: AtomixCore, names: string[]): void {
  const rt = runtimeOf(core);
  if (rt) rt.fullSkillNames = names.slice();
}
export function recordAgentUniverse(core: AtomixCore, names: string[]): void {
  const rt = runtimeOf(core);
  if (rt) rt.fullAgentNames = names.slice();
}

/** 镜像 core `isServerScopedOut`:server 是否被 overlay 整个屏蔽(先白后黑)。show / 告警用,不依赖 core 实例。 */
export function isServerScopedOutBy(server: string, scope: MCPScope | null): boolean {
  if (!scope) return false;
  if (scope.servers !== null && !scope.servers.includes(server)) return true;
  return scope.disabledServers?.includes(server) ?? false;
}

/** skills.ts / agents.ts 取并用:当前 harness 的禁用集(base 为空集)。
 * 按调用方传入的实时全集计算——marketplace 新装项也被 whitelist 补集正确覆盖。 */
export function harnessDisabledSkills(core: AtomixCore, allNames: string[]): Set<string> {
  return computeDisabledFrom(runtimeOf(core)?.active?.skillsSpec ?? null, allNames);
}
export function harnessDisabledAgents(core: AtomixCore, allNames: string[]): Set<string> {
  return computeDisabledFrom(runtimeOf(core)?.active?.agentsSpec ?? null, allNames);
}

// ===== 路径与状态文件 =====

function libraryDir(): string {
  return checkedDirectory(path.join(getAtomixRoot(), 'harness'));
}
function harnessDirectory(name: string, tr: Tr): string {
  assertSafeHarnessName(name, tr);
  return checkedDirectory(path.join(libraryDir(), name));
}
function statePath(cwd: string): string {
  return path.join(checkedDirectory(path.join(cwd, '.atomix')), 'harness-state.json');
}

function readState(cwd: string): string {
  try {
    const parsed = JSON.parse(readProtectedStorageFile(statePath(cwd), cwd)) as { active?: string };
    return typeof parsed.active === 'string' && parsed.active ? parsed.active : BASE_HARNESS;
  } catch {
    return BASE_HARNESS; // 文件不存在 = base
  }
}

function writeState(cwd: string, name: string): void {
  const p = statePath(cwd);
  if (name === BASE_HARNESS) {
    // 与写 "base" 等价的规范形:删文件(§8 reset 语义)
    try { fs.unlinkSync(p); } catch { /* 不存在即目标态 */ }
    return;
  }
  writeStorageFile(p, JSON.stringify({ active: name }, null, 2) + '\n', cwd);
}

// ===== 定义加载 =====

export function listHarnesses(): string[] {
  let names: string[] = [];
  try {
    names = fs.readdirSync(libraryDir(), { withFileTypes: true })
      .filter((e) => e.isDirectory() && fs.existsSync(path.join(libraryDir(), e.name, 'harness.yaml')))
      .map((e) => e.name)
      .sort();
  } catch { /* 库目录不存在 = 空库 */ }
  return [BASE_HARNESS, ...names.filter((n) => n !== BASE_HARNESS)];
}

function asStrArr(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
}
function asMode(v: unknown): ListMode {
  return v === 'whitelist' ? 'whitelist' : 'blacklist';
}

/**
 * 规范化 harness.yaml 的 prompt 组(系统提示分段覆盖,§B 案)。
 * 非法项在此剥离并转为告警(切换/show 时透出);core 侧 assemblePromptSections
 * 有同规则兜底,这里是面向作者的前置提示:
 *   security 段锁定不可碰;动态段只可 disable;insert 不得与内置段重名。
 */
function normalizePromptGroup(raw: unknown): { overrides: PromptOverrides | null; warnings: string[] } {
  const warnings: string[] = [];
  if (!raw || typeof raw !== 'object') return { overrides: null, warnings };
  const g = raw as Record<string, unknown>;
  const meta = new Map(PROMPT_SECTION_CATALOG.map((m) => [m.name, m]));

  const replace: Record<string, string> = {};
  if (g.replace && typeof g.replace === 'object') {
    for (const [name, text] of Object.entries(g.replace as Record<string, unknown>)) {
      const m = meta.get(name);
      if (!m) { warnings.push(`prompt.replace: unknown section ${name} (available: ${[...meta.keys()].join(' / ')})`); continue; }
      if (m.locked) { warnings.push(`prompt.replace ignores ${name}: the security section is locked in code`); continue; }
      if (m.dynamic) { warnings.push(`prompt.replace ignores ${name}: dynamic sections (recomputed every turn) can only be disabled`); continue; }
      if (typeof text !== 'string') { warnings.push(`prompt.replace.${name} is not a string; ignored`); continue; }
      replace[name] = text;
    }
  }

  const disable: string[] = [];
  for (const name of asStrArr(g.disable)) {
    const m = meta.get(name);
    if (!m) { warnings.push(`prompt.disable: unknown section ${name}`); continue; }
    if (m.locked) { warnings.push(`prompt.disable ignores ${name}: the security section is locked in code`); continue; }
    disable.push(name);
  }

  const insert: PromptSectionInsert[] = [];
  if (Array.isArray(g.insert)) {
    for (const item of g.insert) {
      if (!item || typeof item !== 'object') continue;
      const it = item as Record<string, unknown>;
      const name = typeof it.name === 'string' ? it.name : '';
      const text = typeof it.text === 'string' ? it.text : '';
      if (!name || !text.trim()) { warnings.push('prompt.insert ignores entries missing name/text'); continue; }
      if (meta.has(name)) { warnings.push(`prompt.insert ignores ${name}: same name as a built-in section (use replace to change built-ins)`); continue; }
      const order = typeof it.order === 'number' && Number.isFinite(it.order) ? it.order : 999;
      insert.push({ name, order, text });
    }
  }

  const overrides: PromptOverrides = {};
  if (Object.keys(replace).length) overrides.replace = replace;
  if (disable.length) overrides.disable = disable;
  if (insert.length) overrides.insert = insert;
  return { overrides: Object.keys(overrides).length ? overrides : null, warnings };
}

/** harness 名必须是单层目录名:harness-state.json 可被手改、启动时直接进 loadHarnessDoc,
 * 不校验则 "../../x" 会经 path.join 规范化逃出库目录。 */
function assertSafeHarnessName(name: string, tr: Tr): void {
  if (!name || name === '.' || name === '..'
    || name.includes('/') || name.includes('\\') || path.basename(name) !== name) {
    throw new Error(tr('cli.harness.badName', { name: JSON.stringify(name) }));
  }
}

function assertInsideDir(dir: string, target: string, what: string, tr: Tr): void {
  const rel = path.relative(dir, target);
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(tr('cli.harness.outsideDir', { what, target }));
  }
}

/** 读取并规范化一份 harness 定义;不存在/非法时抛错(调用方转用户提示)。 */
export function loadHarnessDoc(name: string, tr: Tr = t): HarnessDoc {
  const dir = harnessDirectory(name, tr);
  const yamlPath = path.join(dir, 'harness.yaml');
  const raw = YAML.parse(readProtectedStorageFile(yamlPath)) as Record<string, unknown> | null;
  if (!raw || typeof raw !== 'object') throw new Error(tr('cli.harness.yamlEmpty', { path: yamlPath }));
  const t = (raw.tools ?? {}) as Record<string, unknown>;
  const sk = (raw.skills ?? {}) as Record<string, unknown>;
  const ag = (raw.agents ?? {}) as Record<string, unknown>;
  // rules 内容不经工具权限确认直接进模型上下文,第三方 harness(P3)不可信:
  // 字面路径 + symlink 实路径双重包含检查,越界一律抛错(不能当"无规则段"吞掉)
  let rulesText = '';
  const rulesFile = typeof raw.rules === 'string' ? raw.rules : 'rules.md';
  const rulesPath = path.resolve(dir, rulesFile);
  assertInsideDir(path.resolve(dir), rulesPath, tr('cli.harness.what.rules'), tr);
  let rulesReal: string | null = null;
  try {
    rulesReal = fs.realpathSync(rulesPath);
  } catch (e) {
    // 规则文件可缺省，权限错误、链接循环等不能当成空规则。
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
  if (rulesReal !== null) {
    const realDir = fs.realpathSync(dir);
    assertInsideDir(realDir, rulesReal, tr('cli.harness.what.rulesReal'), tr);
    // 允许目录内软链接，但真实目标必须是单链接普通文件，打开后复核文件身份。
    rulesText = readProtectedStorageFile(rulesReal, realDir).trim();
  }
  // SOUL.md(memory-v1 修订 5,harness 专属人设):固定文件名、存在即用;防线同 rules.md——
  // 人设内容进上下文且标 authoritative,symlink 越界一律抛错(不当"无人设"吞掉)
  let soulPath: string | null = null;
  let soulReal: string | null = null;
  try {
    soulReal = fs.realpathSync(path.resolve(dir, 'SOUL.md'));
  } catch (e) {
    // 只吞"不存在";权限等其他错误不能当"无人设"静默处理
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
  if (soulReal !== null) {
    assertInsideDir(fs.realpathSync(dir), soulReal, tr('cli.harness.what.soulReal'), tr);
    // 目录/设备文件不收:下发目录路径会让 persona 注入静默为空、写入失败
    const soulStat = fs.statSync(soulReal);
    if (!soulStat.isFile()) throw new Error(tr('cli.harness.soulNotFile', { path: soulReal }));
    // 多硬链接拒绝:硬链接不经 realpath 暴露,可让"目录内文件"与库外文件(如 base SOUL)共享同一 inode,
    // 绕过路径包含检查拿到对库外内容的注入与写权限。加载期挡分发型攻击;激活后的本地换链
    // 属"本地攻击者已有文件系统写权"范畴,由 core PermissionManager 的 symlink fail-closed 规则兜底
    if (soulStat.nlink > 1) throw new Error(tr('cli.harness.soulHardlink', { path: soulReal }));
    soulPath = soulReal;
  }
  const promptGroup = normalizePromptGroup(raw.prompt);
  // memory / persona(memory-v1 §4.2 M4):三态整体开关,只认 on/off(YAML 1.2 下 on/off 是字符串,顺带收 true/false);
  // 其余值告警并视为未声明(= 跟随 base)
  const toggleWarnings: string[] = [];
  const parseToggle = (v: unknown, key: string): 'on' | 'off' | null => {
    if (v === undefined || v === null) return null;
    if (v === 'off' || v === false) return 'off';
    if (v === 'on' || v === true) return 'on';
    toggleWarnings.push(`${key} accepts only on/off; ignoring invalid value ${JSON.stringify(v)}`);
    return null;
  };
  const memory = parseToggle(raw.memory, 'memory');
  const persona = parseToggle(raw.persona, 'persona');
  // mcp 段(修订 12):整段缺省 = null;mode / enable / disable 校验同 skills 段;tools 只认 { server: [名...] }
  let mcp: MCPSpec | null = null;
  if (raw.mcp !== undefined && raw.mcp !== null) {
    if (typeof raw.mcp !== 'object' || Array.isArray(raw.mcp)) {
      toggleWarnings.push(`the mcp section must be an object with mode / enable / disable / tools; ignoring invalid value ${JSON.stringify(raw.mcp)}`);
    } else {
      const m = raw.mcp as Record<string, unknown>;
      const tools: Record<string, string[]> = {};
      if (m.tools !== undefined && m.tools !== null) {
        if (typeof m.tools !== 'object' || Array.isArray(m.tools)) toggleWarnings.push('mcp.tools must map server name to an array of tool names; ignored');
        else for (const [server, v] of Object.entries(m.tools as Record<string, unknown>)) {
          if (Array.isArray(v)) tools[server] = asStrArr(v);
          else toggleWarnings.push(`mcp.tools.${server} must be an array; ignored`);
        }
      }
      // mode / enable / disable 显式校验(评审 P2):静默转换会把 `mode: whitelst` 当 blacklist、`disable: feishu` 当空数组,
      // 结果全部放行且无声——名字类字段拼错必须让作者知道
      if (m.mode !== undefined && m.mode !== null && m.mode !== 'whitelist' && m.mode !== 'blacklist') {
        toggleWarnings.push(`mcp.mode must be whitelist / blacklist; got ${JSON.stringify(m.mode)}; treating as blacklist`);
      }
      const strList = (key: 'enable' | 'disable'): string[] => {
        const v = m[key];
        if (v === undefined || v === null) return [];
        if (!Array.isArray(v)) { toggleWarnings.push(`mcp.${key} must be an array; got ${JSON.stringify(v)}; ignored`); return []; }
        const bad = v.filter((x) => typeof x !== 'string');
        if (bad.length) toggleWarnings.push(`mcp.${key} contains non-string items ${JSON.stringify(bad)}; those items are ignored`);
        return asStrArr(v);
      };
      mcp = { mode: asMode(m.mode), enable: strList('enable'), disable: strList('disable'), tools };
    }
  }
  // model(harness-model-v1 §1.1):单字符串 = main/quick 都用它;对象只认 main / quick 两槽;非法值告警并视为未声明
  const parseModel = (v: unknown): ModelSlots | null => {
    if (v === undefined || v === null) return null;
    if (typeof v === 'string') {
      const id = v.trim();
      if (id) return { main: id, quick: id };
      toggleWarnings.push('model is an empty string; ignored (treated as undeclared, follows base)');
      return null;
    }
    if (typeof v === 'object' && !Array.isArray(v)) {
      const o = v as Record<string, unknown>;
      const out: ModelSlots = {};
      for (const slot of MODEL_SLOTS) {
        const x = o[slot];
        if (x === undefined || x === null) continue;
        if (typeof x === 'string' && x.trim()) out[slot] = x.trim();
        else toggleWarnings.push(`model.${slot} must be a model id string (modelName[provider]); ignoring invalid value ${JSON.stringify(x)}`);
      }
      for (const k of Object.keys(o)) if (!(MODEL_SLOTS as readonly string[]).includes(k)) toggleWarnings.push(`model: unknown slot ${k} (only main / quick); ignored`);
      if (!out.main && !out.quick) { toggleWarnings.push('model declares no valid slot; treated as undeclared (follows base)'); return null; }
      return out;
    }
    toggleWarnings.push(`model must be a string or an object with main / quick; ignoring invalid value ${JSON.stringify(v)}`);
    return null;
  };
  const model = parseModel(raw.model);
  // thinking:与 memory / persona 同一三态解析(on/off/true/false),布尔化;非法值告警并视为未声明
  const thinkingToggle = parseToggle(raw.thinking, 'thinking');
  const thinking = thinkingToggle === null ? null : thinkingToggle === 'on';
  // temperature(model-temperature-v1 §1.2):单个数 = 只落 main;对象只认 main / quick;0–2 之外或非数字告警并忽略该槽位
  const parseTemperature = (v: unknown): TemperatureSlots | null => {
    if (v === undefined || v === null) return null;
    const num = (x: unknown, label: string): number | undefined => {
      if (isValidTemperature(x)) return x;
      toggleWarnings.push(`${label} must be a number in 0–2; ignoring invalid value ${JSON.stringify(x)}`);
      return undefined;
    };
    if (typeof v === 'number') {
      const t = num(v, 'temperature');
      return t === undefined ? null : { main: t };
    }
    if (typeof v === 'object' && !Array.isArray(v)) {
      const o = v as Record<string, unknown>;
      const out: TemperatureSlots = {};
      for (const slot of MODEL_SLOTS) {
        const x = o[slot];
        if (x === undefined || x === null) continue;
        const t = num(x, `temperature.${slot}`);
        if (t !== undefined) out[slot] = t;
      }
      for (const k of Object.keys(o)) if (!(MODEL_SLOTS as readonly string[]).includes(k)) toggleWarnings.push(`temperature: unknown slot ${k} (only main / quick); ignored`);
      if (out.main === undefined && out.quick === undefined) { toggleWarnings.push('temperature declares no valid slot; treated as undeclared'); return null; }
      return out;
    }
    toggleWarnings.push(`temperature must be a number or an object with main / quick; ignoring invalid value ${JSON.stringify(v)}`);
    return null;
  };
  const temperature = parseTemperature(raw.temperature);
  // signature/provenance/evidence 为阶段二字段,v1 直接忽略(§6)
  return {
    name: typeof raw.name === 'string' && raw.name ? raw.name : name,
    description: typeof raw.description === 'string' ? raw.description : undefined,
    version: typeof raw.version === 'string' ? raw.version : undefined,
    rulesText,
    tools: {
      mode: asMode(t.mode),
      useTools: Array.isArray(t.useTools) ? asStrArr(t.useTools) : null,
      disable: asStrArr(t.disable),
      enable: asStrArr(t.enable),
      defer: asStrArr(t.defer),
      pin: asStrArr(t.pin),
    },
    skills: { mode: asMode(sk.mode), disable: asStrArr(sk.disable), enable: asStrArr(sk.enable) },
    agents: { mode: asMode(ag.mode), disable: asStrArr(ag.disable), enable: asStrArr(ag.enable) },
    mcp,
    prompt: promptGroup.overrides,
    promptWarnings: promptGroup.warnings,
    memory,
    persona,
    soulPath,
    model,
    thinking,
    temperature,
    toggleWarnings,
    dir,
  };
}

// ===== 纯函数应用器(§7) =====

export interface ResolveContext {
  baseline: HarnessBaseline;
  allToolNames: string[];   // 内置全集(whitelist/blacklist 求补用)
  allSkillNames: string[];
  allAgentNames: string[];
  mcpServerNames: string[] | null; // MCP 基线全集(mcp.json 合并后 enabled !== false 的 server 名;mcp 段名字核对用);null = MCP 尚未初始化(启动期),跳过核对,由 verifyHarnessMcpNames 事后补
  modelNames: string[];     // model.conf 已配置模型标识(harness-model-v1:声明存在性核对)
  baseModels: { main: string; quick: string }; // model.conf 指针(base);回落文案与 show 用
  modelProfiles?: ModelProfileInfo[]; // 去 key 的 profile 视图(model-temperature-v1):温度声明按模型侧约束核对;缺省 = 不核对
  /** show 文案的语言(会话绑定);缺省进程默认。解析告警恒英文(用户定:告警给 agent / 程序消费,不做多语种) */
  tr?: Tr;
}

/** base 的解析结果 = 基线原样。 */
function resolveBase(ctx: ResolveContext): ResolvedHarness {
  return {
    name: BASE_HARNESS,
    useTools: ctx.baseline.useTools,
    deferBuiltinTools: ctx.baseline.deferBuiltinTools ?? [],
    pinnedTools: [],
    customRules: '',
    promptOverrides: null,
    memoryFiles: ctx.baseline.memoryFiles,
    personaFile: ctx.baseline.personaFile,
    warnings: [],
    dirName: BASE_HARNESS,
    modelOverrides: null,
    modelDeclared: null,
    modelFallback: null,
    thinkingDeclared: null,
    temperatureOverrides: null,
    temperatureDeclared: null,
    thinking: ctx.baseline.thinking,
    skillsSpec: null,
    agentsSpec: null,
    mcpScope: null,
    mcpDeclared: null,
    skillsDisabled: new Set(),
    agentsDisabled: new Set(),
  };
}

/**
 * 纯函数:一份 harness 定义 + 环境清单 → 完整装配。
 * 完整快照语义(§5):所有输出字段都被 harness 完全决定(未写的字段回落基线),
 * 不与"上一个 harness"发生任何合并。
 */
export function resolveHarness(doc: HarnessDoc | null, ctx: ResolveContext): ResolvedHarness {
  if (!doc) return resolveBase(ctx);
  // 工具:mode 优先于数组内容——whitelist 时 enable 即全部许可(空数组 = 什么都不允许),
  // useTools/disable 一律忽略;若按"enable 非空才生效"判断,空白名单会静默退化成全量放行,语义恰好反转
  let useTools: string[] | null;
  if (doc.tools.mode === 'whitelist') {
    useTools = doc.tools.enable.slice();
  } else {
    useTools = doc.tools.useTools ?? ctx.baseline.useTools;
    if (doc.tools.disable.length) {
      const src = useTools ?? ctx.allToolNames;
      const drop = new Set(doc.tools.disable);
      useTools = src.filter((n) => !drop.has(n));
    }
  }
  // 记忆/人设(memory-v1 §4.2 M4 三态):off 置 null;on 下发 potential(config 细分已在 potential 里尊重);
  // 未声明跟随基线(base = config 快照)。基线 undefined = 宿主没交给 harness 管,声明也不下发
  // (否则会把宿主自己配的注入误改);potential 缺席时 on 回落 base 值(不视为可开)。
  const warnings = [...doc.promptWarnings, ...doc.toggleWarnings];
  const resolveToggle = <T,>(
    toggle: 'on' | 'off' | null,
    base: T | null | undefined,
    potential: T | null | undefined,
    emptyWarning: string,
  ): T | null | undefined => {
    if (base === undefined) return undefined;
    if (toggle === 'off') return null;
    if (toggle === 'on') {
      const p = potential === undefined ? base : potential;
      if (p === null) { warnings.push(emptyWarning); return null; }
      return p;
    }
    return base;
  };
  const memoryFiles = resolveToggle(doc.memory, ctx.baseline.memoryFiles, ctx.baseline.potentialMemoryFiles,
    'memory: on has nothing to enable: config.json explicitly disables both global and project');
  // 人设(修订 5 决策表 + 评审修复,与 memory 不同构):自带 SOUL.md 存在即用(off 可压制);
  // 无自带文件 = 关(完整快照:没带就是没有,不跟随 base)——`on` 也不借 base 的 SOUL.md
  // (严格隔离,推翻 M5 决定 ③:借用会连带给 profile 对 base 持久人设的写权限)
  let personaFile: string | null | undefined;
  if (ctx.baseline.personaFile === undefined) {
    personaFile = undefined; // 宿主没交管,声明/自带均不下发
  } else if (doc.persona === 'off') {
    personaFile = null;
  } else if (doc.soulPath) {
    personaFile = doc.soulPath;
  } else {
    if (doc.persona === 'on') warnings.push('persona: on has no effect: this harness has no SOUL.md of its own (strict isolation, the base persona is not borrowed; put a SOUL.md in the harness directory to enable it)');
    personaFile = null;
  }
  // 模型(harness-model-v1 §1.2):逐槽核对存在性;不存在的槽位不进覆盖(= 跟随 base)并告警,不阻断加载。
  // 回落只在此刻判定:之后 /model add 补上也不自动重新应用,文案里带操作指引
  const dirName = path.basename(doc.dir);
  const modelOverrides: ModelOverrides = {};
  const modelFallback: ModelSlots = {};
  if (doc.model) {
    for (const slot of MODEL_SLOTS) {
      const want = doc.model[slot];
      if (!want) continue;
      if (ctx.modelNames.includes(want)) modelOverrides[slot] = want;
      else {
        modelFallback[slot] = want;
        warnings.push(`Model fallback: harness.yaml declares ${slot}=${want}, which is not in model.conf; ${slot} now uses base ${ctx.baseModels[slot] || '-'} (after /model add, run /harness use ${dirName} to re-apply)`);
      }
    }
  }
  // 温度(model-temperature-v1 §1.2):按该槽位实际生效的模型核对模型侧约束(恒 1 / 不接受)→ 忽略并告警;其余原样下发。
  // core resolveTemperature 也会兜底,这里的告警只为让用户知道"这一句没生效"
  const temperatureOverrides: TemperatureOverrides = {};
  if (doc.temperature) {
    for (const slot of MODEL_SLOTS) {
      const t = doc.temperature[slot];
      if (t === undefined) continue;
      const effModel = modelOverrides[slot] ?? ctx.baseModels[slot];
      const mn = ctx.modelProfiles?.find((p) => p.name === effModel)?.modelName;
      if (mn && modelForcesTemperatureOne(mn)) { warnings.push(`Temperature ignored: harness.yaml declares ${slot} temperature=${t}, but model ${effModel} accepts only the default temperature 1`); continue; }
      if (mn && modelRejectsTemperature(mn)) { warnings.push(`Temperature ignored: harness.yaml declares ${slot} temperature=${t}, but model ${effModel} does not support the temperature parameter`); continue; }
      temperatureOverrides[slot] = t;
    }
  }
  // mcp 段(修订 12):按 server 名 whitelist / blacklist 产出 overlay;tools 子表按 server 收窄。
  // 名字不存在(拼错 / 本项目没装)只告警不阻断——与 agents 名单同处理;core 侧对未知名天然无事发生
  let mcpScope: MCPScope | null = null;
  if (doc.mcp) {
    mcpScope = doc.mcp.mode === 'whitelist' ? { servers: doc.mcp.enable.slice() } : { servers: null, disabledServers: doc.mcp.disable.slice() };
    const toolEntries = Object.entries(doc.mcp.tools);
    if (toolEntries.length) {
      mcpScope.tools = Object.fromEntries(toolEntries.map(([k, v]) => [k, v.slice()]));
      const shadowed = toolEntries.map(([k]) => k).filter((k) => isServerScopedOutBy(k, mcpScope!));
      if (shadowed.length) warnings.push(`mcp.tools has no effect on blocked servers: ${shadowed.join(', ')}`);
    }
    // 名字核对要有基线可对:启动期 MCP 视图还没读 mcp.json(core 在 createSession 里才 init),此时对空集必然全部"不存在"
    if (ctx.mcpServerNames !== null) warnings.push(...mcpNameWarnings(mcpScope, ctx.mcpServerNames));
  }
  return {
    name: doc.name,
    dirName,
    mcpScope,
    mcpDeclared: doc.mcp,
    temperatureOverrides: Object.keys(temperatureOverrides).length ? temperatureOverrides : null,
    temperatureDeclared: doc.temperature,
    modelOverrides: Object.keys(modelOverrides).length ? modelOverrides : null,
    modelDeclared: doc.model,
    modelFallback: Object.keys(modelFallback).length ? modelFallback : null,
    // thinking:声明即下发;未声明跟随基线(基线未知则不下发该键,与 memoryFiles 同规则)
    thinkingDeclared: doc.thinking,
    thinking: doc.thinking ?? ctx.baseline.thinking,
    useTools,
    deferBuiltinTools: doc.tools.defer.length ? doc.tools.defer : (ctx.baseline.deferBuiltinTools ?? []),
    pinnedTools: doc.tools.pin,
    customRules: doc.rulesText,
    promptOverrides: doc.prompt,
    memoryFiles,
    personaFile,
    warnings,
    skillsSpec: doc.skills,
    agentsSpec: doc.agents,
    skillsDisabled: computeDisabledFrom(doc.skills, ctx.allSkillNames),
    agentsDisabled: computeDisabledFrom(doc.agents, ctx.allAgentNames),
  };
}

// ===== 应用与切换 =====

/** mcp 段里写了、基线里却没有的 server 名(拼错 / 本项目没装 / enabled:false);只告警不阻断——core 侧对未知名天然无事发生 */
function mcpNameWarnings(scope: MCPScope, known: string[]): string[] {
  const set = new Set(known);
  const unknown = (names: string[]) => names.filter((n) => !set.has(n));
  const out: string[] = [];
  const where = (field: string, u: string[]) => `servers in mcp.${field} do not exist (not configured in this project's mcp.json, or disabled): ${u.join(', ')}`;
  if (scope.servers !== null) { const u = unknown(scope.servers); if (u.length) out.push(where('enable', u)); }
  else { const u = unknown(scope.disabledServers ?? []); if (u.length) out.push(where('disable', u)); }
  if (scope.tools) { const u = unknown(Object.keys(scope.tools)); if (u.length) out.push(where('tools', u)); }
  return out;
}

/**
 * 启动期补做的 mcp 名字核对(initHarness 时 MCP 视图还是空的):createSession + 项目级 MCP override 之后调用,
 * 基线才齐。返回与 initHarness 同款的告警 NoteItem;base / 无 mcp 段 / 名字都在 → null
 */
export function verifyHarnessMcpNames(core: AtomixCore): NoteItem | null {
  const rt = runtimeOf(core);
  const r = rt?.active;
  if (!rt || !r || !r.mcpDeclared || !r.mcpScope) return null;
  const warnings = mcpNameWarnings(r.mcpScope, mcpServerNamesOf(core));
  if (!warnings.length) return null;
  const tr = tFor(core);
  const source = { code: rt.overridden ? 'cli.harness.source.override' : 'cli.harness.source.state' } as const;
  const params = { name: r.name, source, warnings: warnings.join('\n  ⚠ ') };
  return { code: 'cli.note.harnessLoaded', params, message: tr('cli.note.harnessLoaded', params), tone: 'warn' };
}

function buildContext(core: AtomixCore, opts: { mcpLoaded?: boolean } = {}): ResolveContext {
  const rt = requireRuntime(core);
  return {
    baseline: rt.baseline,
    // 工具:getToolInfos 恒返回内置全集(禁用项带 status),可直读;
    // skill:core 按 session 读取时过滤,includeDisabled 直接取供给全集;
    // agent:注册表是已过滤视图,优先用 applyDisabledAgents 回写的全集缓存,
    // 缓存为空只在启动初始化时(此刻尚未过滤,直读即全集)
    allToolNames: core.getToolInfos().map((t) => t.name),
    allSkillNames: rt.fullSkillNames ?? core.getSkillsInfo({ includeDisabled: true }).map((s) => s.name),
    allAgentNames: rt.fullAgentNames ?? core.getAgentsInfo().map((a) => a.name),
    mcpServerNames: opts.mcpLoaded === false ? null : mcpServerNamesOf(core),
    modelNames: core.getModelNames(),
    baseModels: core.getModelPointers(),
    modelProfiles: core.getModelProfiles(),
    tr: tFor(core),
  };
}

/** MCP 基线全集:mcp.json 合并后(project 同名覆盖 user)enabled !== false 的 server 名——与 core mergeServerConfigs 同口径。 */
function mcpServerNamesOf(core: AtomixCore): string[] {
  const byScope = core.getMCPServerConfigs();
  const merged = new Map<string, boolean>();
  for (const scope of ['user', 'project'] as const) {
    for (const s of byScope.get(scope) ?? []) merged.set(s.config.name, s.config.enabled !== false);
  }
  return [...merged.entries()].filter(([, on]) => on).map(([n]) => n);
}

/** 七键落盘(取舍侧);skill/agent 清单由调用方随后经 applyDisabled* 取并生效。 */
/**
 * preserveThinking(评审 P1):写回 model / temperature 后的 reapply 只改了那两个字段,不重发 thinking——
 * thinking 定为"只在 use/reset 时按声明重置,不热切换",重发会把用户会话内 /thinking 的临时切换悄悄拉回,UI 镜像随之失真。
 */
function applyAssembly(core: AtomixCore, rt: HarnessRuntime, r: ResolvedHarness, opts: { preserveThinking?: boolean } = {}): void {
  core.updateAssemblyConfig({
    useTools: withoutExcluded(core, rt, r.useTools),
    deferBuiltinTools: r.deferBuiltinTools,
    pinnedTools: r.pinnedTools,
    customRules: r.customRules,
    promptOverrides: r.promptOverrides, // null = 回默认组装(base 清场)
    // 基线未知(宿主没给快照)时不下发该键:传 undefined 会被 core 当 null 落,把供给层开着的注入误关
    ...(r.memoryFiles !== undefined ? { memoryFiles: r.memoryFiles } : {}),
    ...(r.personaFile !== undefined ? { personaFile: r.personaFile } : {}),
    modelOverrides: r.modelOverrides, // null = 回 model.conf 指针(base 清场)
    temperatureOverrides: r.temperatureOverrides, // null = 回 profile / 协议默认(base 清场)
    mcpScope: r.mcpScope, // null = 回 mcp.json 基线(base / 未声明都清场,不残留上一个 harness 的屏蔽)
    ...(!opts.preserveThinking && r.thinking !== undefined ? { thinking: r.thinking } : {}), // 声明 ?? 基线;只在 use/reset/启动 下发,不做热切换
  });
  rt.activeMemoryFiles = r.memoryFiles;
  rt.activePersonaFile = r.personaFile;
  if (!opts.preserveThinking) rt.activeThinking = r.thinking;
  // 身份按库目录名判断(dirName),不按 yaml name:目录 foo 写 name: base 也是 harness,不能被当成 base(否则 /model use 会误写 model.conf)
  rt.active = r.dirName === BASE_HARNESS ? null : r;
}

export interface InitHarnessOptions {
  /** 会话级覆盖:指定即用(含 'base' = 强制默认装配),不读也不写项目态文件(session-api-v1 §3.3)。 */
  harness?: string;
}

/**
 * 入口启动时调用(core 构造后、applyDisabledSkills/Agents 之前):
 * 记基线、读项目态(或取会话级覆盖)、若有 active harness 则应用。加载失败降级 base 并返回告警(NoteItem:
 * code + params 进 session.noteItems,message 按会话语言渲染)。重复调用(如 /clear 后)会替换该 core 的运行态。
 */
export function initHarness(core: AtomixCore, cwd: string, base: HarnessBaseline, opts: InitHarnessOptions = {}): NoteItem | null {
  const rt: HarnessRuntime = {
    baseline: {
      useTools: base.useTools ? [...base.useTools] : null,
      deferBuiltinTools: base.deferBuiltinTools?.slice(),
      memoryFiles: base.memoryFiles,
      personaFile: base.personaFile,
      potentialMemoryFiles: base.potentialMemoryFiles,
      thinking: base.thinking,
      excludeTools: base.excludeTools?.length ? [...base.excludeTools] : undefined,
    },
    activeMemoryFiles: base.memoryFiles,
    activePersonaFile: base.personaFile,
    activeThinking: base.thinking,
    projectDir: cwd,
    active: null,
    overridden: opts.harness !== undefined,
    fullSkillNames: null,
    fullAgentNames: null,
  };
  runtimes.set(core, rt);
  const name = opts.harness ?? readState(cwd);
  const tr = tFor(core);
  const source = { code: rt.overridden ? 'cli.harness.source.override' : 'cli.harness.source.state' } as const;
  const note = (code: CliMessageKey, params: NoteItem['params']): NoteItem => ({ code, params, message: tr(code, params), tone: 'warn' });
  if (name === BASE_HARNESS) return null;
  try {
    const doc = loadHarnessDoc(name, tr);
    // 启动期 MCP 视图未初始化(core 在 createSession 里才读 mcp.json):名字核对留给 verifyHarnessMcpNames(startSession 里 MCP 就绪后)
    const r = resolveHarness(doc, buildContext(core, { mcpLoaded: false }));
    applyAssembly(core, rt, r);
    // 解析告警(prompt 组剥离项 / memory・persona 非法值或无货可开)与 switchTo 同样透出:
    // 配置本身已正确落下,但用户得知道 harness 里哪一句没按字面生效——尤其 oneshot 之后不会再 /harness show
    return r.warnings.length ? note('cli.note.harnessLoaded', { name: r.name, source, warnings: r.warnings.join('\n  ⚠ ') }) : null;
  } catch (e) {
    // 会话级指定的 harness 不存在/坏了:这是调用方参数错误,不静默降级(编程接入拿到 base 会以为人设生效了)
    if (rt.overridden) throw new Error(tr('cli.harness.loadFailedStrict', { name, error: errText(e, core) }));
    return note('cli.note.harnessLoadFailed', { name, source, error: errText(e, core) });
  }
}

/** 切换(含 reset):落配置 + 写项目态 + 重载 skill/agent 视图。 */
async function switchTo(core: AtomixCore, name: string): Promise<Notice> {
  const rt = requireRuntime(core);
  const tr = tFor(core);
  const ctx = buildContext(core);
  const r = name === BASE_HARNESS ? resolveBase(ctx) : resolveHarness(loadHarnessDoc(name, tr), ctx);
  // 注入在场性变化提示用(undefined = 宿主自管,恒视为无变化)
  const wasOn = (v: unknown) => v !== null && v !== undefined;
  const memWasOn = wasOn(rt.activeMemoryFiles);
  const personaWas = rt.activePersonaFile;
  applyAssembly(core, rt, r);
  const memNowOn = wasOn(rt.activeMemoryFiles);
  const personaNow = rt.activePersonaFile;
  writeState(rt.projectDir, name);
  rt.overridden = false; // 显式 use/reset 即回到项目态语义
  // 惰性循环依赖:skills/agents ↔ harness 互相 import,均只在函数体内调用,无初始化顺序问题
  const { applyDisabledSkills } = await import('./skills');
  const { applyDisabledAgents } = await import('./agents');
  applyDisabledSkills(core);
  await applyDisabledAgents(core);
  const warn = r.warnings.length ? '\n  ⚠ ' + r.warnings.join('\n  ⚠ ') : '';
  // 注入只在首轮与 compact 后进历史(memory-v1 §9):切换只管以后,历史里已注入/未注入的内容要用户自己收口。
  // 四个方向(记忆/人设 × 开/关)各一句,只在在场性变化时出现
  const hints: string[] = [];
  if (memWasOn !== memNowOn) hints.push(memNowOn
    ? tr('cli.harness.hint.memoryOn')
    : tr('cli.harness.hint.memoryOff'));
  const pWasOn = wasOn(personaWas);
  const pNowOn = wasOn(personaNow);
  if (pWasOn !== pNowOn) hints.push(pNowOn
    ? tr('cli.harness.hint.personaOn')
    : tr('cli.harness.hint.personaOff'));
  else if (pWasOn && pNowOn && personaWas !== personaNow) hints.push(tr('cli.harness.hint.personaSwapped')); // 修订 5:专属 SOUL 换源
  const hintText = hints.map((h) => `\n  ${h}`).join('');
  return notice((name === BASE_HARNESS ? tr('cli.harness.backToBase') : tr('cli.harness.switched', { name: r.name })) + hintText + warn, r.warnings.length ? 'warn' : 'info');
}

// ===== 模型写回(harness-model-v1 §1.4) =====

/** 按当前 active 定义重新解析并应用(不写项目态、不改 overridden、不重载 skill/agent 视图、不重发 thinking)。 */
function reapply(core: AtomixCore, rt: HarnessRuntime): ResolvedHarness {
  const r = resolveHarness(loadHarnessDoc(rt.active!.dirName, tFor(core)), buildContext(core));
  applyAssembly(core, rt, r, { preserveThinking: true });
  return r;
}

/**
 * 非 base 下 `/model use|quick <名>`:改当前 harness 定义文件的 `model` 槽位并重新应用,model.conf 不动。
 * 写回规则:取已声明的槽位套上本次改动;两槽都声明且相同 → 折叠为单字符串,否则对象只含声明过的槽位。
 * 用 parseDocument 改节点,保留注释与其他字段顺序。名字不在 model.conf 里直接拒绝(不把本机没有的模型写进定义)。
 */
export function setActiveHarnessModel(core: AtomixCore, slot: ModelSlot, name: string): string {
  const rt = requireRuntime(core);
  const tr = tFor(core);
  if (!rt.active) throw new Error(tr('cli.harness.baseModelPointer'));
  if (!core.getModelNames().includes(name)) throw new Error(tr('cli.harness.modelNotFound', { name }));
  const dirName = rt.active.dirName;
  const declared: ModelSlots = { ...(rt.active.modelDeclared ?? {}) };
  declared[slot] = name;
  const value: string | ModelSlots = declared.main && declared.quick && declared.main === declared.quick ? declared.main : declared;
  const yamlPath = path.join(harnessDirectory(dirName, tr), 'harness.yaml');
  const ydoc = YAML.parseDocument(readProtectedStorageFile(yamlPath));
  ydoc.set('model', typeof value === 'string' ? value : ydoc.createNode(value));
  writeStorageFile(yamlPath, ydoc.toString());
  const r = reapply(core, rt);
  const warn = r.warnings.length ? '\n  ⚠ ' + r.warnings.join('\n  ⚠ ') : '';
  return tr('cli.harness.modelWritten', { dir: dirName, slot, name }) + warn;
}

/**
 * 非 base 下不点名的 `/model temp <值|default>`:改当前 harness 定义的 `temperature` 槽位并重新应用,model.conf 不动。
 * 写回规则:只剩 main → 单个数(§1.2 单个数 = 只落 main);含 quick → 对象只含声明过的槽位;全空 → 删字段。
 * value = null 表示清除该槽位。模型侧不接受的(恒 1 / 不支持)直接拒绝,不把注定无效的值写进定义。
 */
export function setActiveHarnessTemperature(core: AtomixCore, slot: ModelSlot, value: number | null): string {
  const rt = requireRuntime(core);
  const tr = tFor(core);
  if (!rt.active) throw new Error(tr('cli.harness.baseTemperature'));
  if (value !== null) {
    if (!isValidTemperature(value)) throw new Error(tr('cli.harness.tempRange', { value: JSON.stringify(value) }));
    const effModel = effectiveModels(core)[slot];
    const mn = core.getModelProfiles().find((p) => p.name === effModel)?.modelName;
    if (mn && modelForcesTemperatureOne(mn)) throw new Error(tr('cli.harness.tempFixedModel', { model: effModel }));
    if (mn && modelRejectsTemperature(mn)) throw new Error(tr('cli.harness.tempUnsupportedModel', { model: effModel }));
  }
  const dirName = rt.active.dirName;
  const declared: TemperatureSlots = { ...(rt.active.temperatureDeclared ?? {}) };
  if (value === null) delete declared[slot];
  else declared[slot] = value;
  const yamlPath = path.join(harnessDirectory(dirName, tr), 'harness.yaml');
  const ydoc = YAML.parseDocument(readProtectedStorageFile(yamlPath));
  if (declared.main === undefined && declared.quick === undefined) ydoc.delete('temperature');
  else if (declared.quick === undefined) ydoc.set('temperature', declared.main);
  else ydoc.set('temperature', ydoc.createNode(declared));
  writeStorageFile(yamlPath, ydoc.toString());
  const r = reapply(core, rt);
  const warn = r.warnings.length ? '\n  ⚠ ' + r.warnings.join('\n  ⚠ ') : '';
  return tr('cli.harness.tempWritten', { dir: dirName, slot, value: value === null ? tr('cli.harness.tempCleared') : value }) + warn;
}

/** 库里声明了该模型(任一槽位)的 harness 目录名;坏定义跳过。`/model del` 后提示用。 */
export function harnessesReferencingModel(name: string): string[] {
  const out: string[] = [];
  for (const n of listHarnesses()) {
    if (n === BASE_HARNESS) continue;
    try {
      const m = loadHarnessDoc(n).model;
      if (m && (m.main === name || m.quick === name)) out.push(n);
    } catch { /* 坏定义不影响删除 */ }
  }
  return out;
}

// ===== /harness 命令(§8 命令面) =====

const SHOW_LABELS = ['tools', 'rules', 'prompt', 'memory', 'persona', 'model', 'thinking', 'temperature'] as const;
function summarize(r: ResolvedHarness, ctx: ResolveContext): string {
  const tr = ctx.tr ?? t;
  const lines: string[] = [];
  // 标签列按显示宽度对齐,中英切换后不歪:宽度 = 最宽标签 + 1(zh 恰为 7,与旧格式一致)
  const colWidth = Math.max(7, ...SHOW_LABELS.map((k) => displayWidth(tr(`cli.harness.show.label.${k}`)) + 1));
  const col = (label: string): string => padDisplay(label, colWidth);
  const L = (k: (typeof SHOW_LABELS)[number]): string => col(tr(`cli.harness.show.label.${k}`));
  const base = resolveBase(ctx);
  const baseSet = new Set(base.useTools ?? ctx.allToolNames);
  const curSet = new Set(r.useTools ?? ctx.allToolNames);
  const removed = [...baseSet].filter((n) => !curSet.has(n));
  const added = [...curSet].filter((n) => !baseSet.has(n));
  lines.push(`${L('tools')}${r.useTools ? tr('cli.harness.show.toolsCount', { count: curSet.size }) : tr('cli.harness.show.toolsAll')}${removed.length ? tr('cli.harness.show.toolsFewer', { names: removed.join(', ') }) : ''}${added.length ? tr('cli.harness.show.toolsMore', { names: added.join(', ') }) : ''}`);
  if (r.deferBuiltinTools.length) lines.push(`${col('defer')}${r.deferBuiltinTools.join(', ')}`);
  if (r.pinnedTools.length) lines.push(`${col('pin')}${r.pinnedTools.join(', ')}`);
  // 按当前 ctx 全集现算(而非 r 里 resolve 时的冻结值):切换后磁盘可能已变
  const skillsDisabled = computeDisabledFrom(r.skillsSpec, ctx.allSkillNames);
  const agentsDisabled = computeDisabledFrom(r.agentsSpec, ctx.allAgentNames);
  lines.push(`${col('skill')}${skillsDisabled.size ? tr('cli.harness.show.disabled', { names: [...skillsDisabled].join(', ') }) : tr('cli.harness.show.allVisible')}`);
  lines.push(`${col('agent')}${agentsDisabled.size ? tr('cli.harness.show.disabled', { names: [...agentsDisabled].join(', ') }) : tr('cli.harness.show.allVisible')}`);
  if (r.mcpDeclared) lines.push(`${col('MCP')}${describeMcpScope(r.mcpScope, ctx.mcpServerNames ?? [], tr)}`);
  lines.push(`${L('rules')}${r.customRules ? tr('cli.harness.show.rulesLines', { count: r.customRules.split('\n').length }) : tr('cli.harness.show.rulesNone')}`);
  const p = r.promptOverrides;
  const promptDesc = p
    ? [
        p.replace && Object.keys(p.replace).length ? tr('cli.harness.show.replace', { names: Object.keys(p.replace).join(', ') }) : '',
        p.disable?.length ? tr('cli.harness.show.disable', { names: p.disable.join(', ') }) : '',
        p.insert?.length ? tr('cli.harness.show.insert', { names: p.insert.map((i) => i.name).join(', ') }) : '',
      ].filter(Boolean).join(';')
    : tr('cli.harness.show.promptDefault');
  lines.push(`${L('prompt')}${promptDesc}`);
  const mo = overrideOf(r.memoryFiles, ctx.baseline.memoryFiles);
  if (mo === 'off') lines.push(L('memory') + tr('cli.harness.show.memoryOff'));
  else if (mo === 'on') lines.push(L('memory') + tr('cli.harness.show.memoryOn'));
  const po = personaOverrideOf(r.personaFile, ctx.baseline.personaFile);
  // off 措辞中性:显式 persona: off 与"没带人设"(修订 5 完整快照默认关)都落在这里
  if (po === 'off') lines.push(L('persona') + tr('cli.harness.show.personaOff'));
  else if (po === 'swap') lines.push(L('persona') + tr('cli.harness.show.personaSwap'));
  else if (po === 'on') lines.push(L('persona') + tr('cli.harness.show.personaOn')); // on 只可能来自自带文件(不借 base)
  if (r.modelDeclared) {
    const parts = MODEL_SLOTS.map((slot) => {
      const d = r.modelDeclared![slot];
      if (!d) return `${slot}=${ctx.baseModels[slot] || '-'}(base)`;
      return r.modelFallback?.[slot]
        ? tr('cli.harness.show.modelFallback', { slot, value: ctx.baseModels[slot] || '-', declared: d })
        : `${slot}=${d}`;
    });
    lines.push(`${r.modelFallback ? '⚠ ' : ''}${L('model')}${parts.join('  ')}`);
  }
  if (r.thinkingDeclared !== null) lines.push(L('thinking') + tr('cli.harness.show.thinking', { state: tr(r.thinkingDeclared ? 'cli.common.on' : 'cli.common.off'), raw: r.thinkingDeclared ? 'on' : 'off' }));
  if (r.temperatureDeclared) {
    const parts = MODEL_SLOTS.map((slot) => {
      const d = r.temperatureDeclared![slot];
      if (d === undefined) return tr('cli.harness.show.tempFollow', { slot });
      return r.temperatureOverrides?.[slot] === undefined ? tr('cli.harness.show.tempIgnored', { slot, value: d }) : `${slot}=${d}`;
    });
    lines.push(L('temperature') + tr('cli.harness.show.temperature', { parts: parts.join('  ') }));
  }
  if (r.warnings.length) lines.push(...r.warnings.map((w) => `⚠ ${w}`));
  return lines.join('\n  ');
}

/** `/harness show` 的 MCP 行:按当前基线全集现算被屏蔽 / 放行 / 收窄的 server(只过滤可见性,连接照常)。 */
function describeMcpScope(scope: MCPScope | null, allServers: string[], tr: Tr): string {
  if (!scope) return tr('cli.harness.show.mcpAll');
  const blocked = allServers.filter((n) => isServerScopedOutBy(n, scope));
  const visible = allServers.filter((n) => !isServerScopedOutBy(n, scope));
  const parts: string[] = [];
  if (scope.servers !== null) parts.push(tr('cli.harness.show.mcpWhitelist', { servers: scope.servers.length ? scope.servers.join(', ') : tr('cli.harness.show.mcpWhitelistEmpty') }));
  else if (scope.disabledServers?.length) parts.push(tr('cli.harness.show.mcpBlocked', { servers: scope.disabledServers.join(', ') }));
  parts.push(tr('cli.harness.show.mcpVisible', { visible: visible.length, total: allServers.length, blocked: blocked.length ? tr('cli.harness.show.mcpBlockedList', { servers: blocked.join(', ') }) : '' }));
  const narrowed = Object.entries(scope.tools ?? {}).filter(([k]) => !isServerScopedOutBy(k, scope));
  if (narrowed.length) parts.push(tr('cli.harness.show.mcpNarrowed', { entries: narrowed.map(([k, v]) => `${k}→[${v.join(', ')}]`).join(' ') }));
  return parts.join(';') + tr('cli.harness.show.mcpTail');
}

export async function harnessCommand(core: AtomixCore, args: string[]): Promise<Notice> {
  const [sub, ...rest] = args;
  const tr = tFor(core);
  const arg = rest.join(' ').trim() || undefined;
  const names = listHarnesses();
  switch (sub) {
    case undefined:
    case 'list': {
      const cur = getActiveHarnessDir(core); // 列表按目录名标当前,与 use 的参数一致
      const rt = runtimeOf(core);
      const lines = names.map((n) => `${n === cur ? '●' : '○'} ${n}${n === BASE_HARNESS ? tr('cli.harness.list.baseTag') : ''}`);
      let tone: Notice['tone'] = 'info';
      if (sub === undefined && rt?.active) {
        const ctx = buildContext(core);
        if (rt.active.warnings.length) tone = 'warn';
        const where = rt.overridden ? tr('cli.harness.where.override') : tr('cli.harness.where.project', { file: path.join('.atomix', 'harness-state.json') });
        lines.unshift(tr('cli.harness.current', { name: cur, where }), '  ' + summarize(rt.active, ctx), '');
      } else if (sub === undefined) {
        lines.unshift(rt?.overridden ? tr('cli.harness.currentBaseOverride') : tr('cli.harness.currentBase'), '');
      }
      lines.push('', usageLine('cli.usage.harness', core));
      lines.push(tr('cli.harness.libraryDir', { dir: libraryDir() }));
      return notice(lines.join('\n'), tone);
    }
    case 'use': {
      if (!arg) return notice(usageLine('cli.usage.harness.use', core));
      if (!names.includes(arg)) return notice(tr('cli.harness.notFound', { name: arg, available: names.join(' / ') }), 'error');
      try {
        return await switchTo(core, arg);
      } catch (e) {
        return notice(tr('cli.harness.switchFailed', { error: errText(e, core) }), 'error');
      }
    }
    case 'reset':
      return await switchTo(core, BASE_HARNESS);
    case 'show':
    case 'diff': {
      if (!arg) return notice(usageLine('cli.usage.harness.sub', core, { sub }));
      if (arg === BASE_HARNESS) return notice(tr('cli.harness.baseNoShow'));
      try {
        const ctx = buildContext(core);
        const r = resolveHarness(loadHarnessDoc(arg, tr), ctx);
        return notice(`${r.name}${arg === getActiveHarnessDir(core) ? tr('cli.harness.currentTag') : ''}\n  ${summarize(r, ctx)}`, r.warnings.length ? 'warn' : 'info');
      } catch (e) {
        return notice(tr('cli.harness.readFailed', { error: errText(e, core) }), 'error');
      }
    }
    default:
      return notice(tr('cli.harness.unknownSub', { sub }), 'error');
  }
}
