/**
 * Hooks 合并加载（dev-plan §3）。
 *
 * 来源（同事件追加合并，低 → 高优先级）：
 *   marketplace 启用插件的 hooks/hooks.json（支持 ${ATOMIX|CLAUDE|SEMACLAW_PLUGIN_ROOT}）
 *   ~/.atomix/hooks.json（用户全局）
 *   <cwd>/.atomix/hooks.json（项目层，跨 sema 系工具共享）
 *
 * 文件格式与 sema-core HookConfig 一致：{ "hooks": { "<事件>": [ { matcher?, if?, hooks: [...] } ] } }
 * 非法事件名跳过（stderr 警告）。command 字符串中的 ${ATOMIX_ROOT} / ${AGENT_WORKSPACE}
 * 文本替换 + 同名 hookEnv 环境变量注入。
 *
 * 默认不继承 semaclaw 全局 hooks（有副作用，见 dev-plan §3）。
 * 一次性模式（atomix -p）不加载 hooks（防递归，同 IsolatedRunner 约定）。
 */
import { errText } from './errText';
import * as fs from 'fs';
import * as path from 'path';
import { HOOK_EVENTS } from 'atomix-core';
import type { SemaCoreConfig } from 'atomix-core/types';
import { getAtomixRoot } from './paths';
import { getMarketplace } from './marketplace';

type HookConfig = NonNullable<SemaCoreConfig['hooks']>;
type HookEventConfigs = HookConfig['hooks'];

const VALID_EVENTS = new Set<string>(HOOK_EVENTS as readonly string[]);

function readHookFile(p: string): HookEventConfigs | null {
  if (!fs.existsSync(p)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(p, 'utf8')) as { hooks?: Record<string, unknown> };
    if (!parsed?.hooks || typeof parsed.hooks !== 'object') return null;
    const out: Record<string, unknown[]> = {};
    for (const [event, arr] of Object.entries(parsed.hooks)) {
      if (!VALID_EVENTS.has(event)) {
        console.error(`[atomix] hooks: skipping invalid event "${event}" (${p})`);
        continue;
      }
      if (Array.isArray(arr)) out[event] = arr;
    }
    return out as HookEventConfigs;
  } catch (e) {
    console.error(`[atomix] hooks: failed to parse ${p}: ${errText(e)}`);
    return null;
  }
}

function resolveVars(obj: unknown, vars: Record<string, string>): unknown {
  if (typeof obj === 'string') {
    return obj.replace(/\$\{(\w+)\}/g, (m, key: string) => vars[key] ?? m);
  }
  if (Array.isArray(obj)) return obj.map((x) => resolveVars(x, vars));
  if (obj && typeof obj === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) out[k] = resolveVars(v, vars);
    return out;
  }
  return obj;
}

/** 合并加载 hooks，返回可直接展开进 SemaCoreConfig 的片段 */
export function loadHooks(cwd: string): { hooks?: HookConfig; hookEnv?: Record<string, string> } {
  const vars = {
    ATOMIX_ROOT: getAtomixRoot(),
    AGENT_WORKSPACE: cwd,
  };

  // marketplace hooks 最低优先级，插件根目录变量按文件单独解析
  const sources: Array<{ file: string; vars: Record<string, string> }> = [
    ...getMarketplace().getHookEntries().map(({ file, pluginDir }) => ({
      file,
      vars: { ...vars, ATOMIX_PLUGIN_ROOT: pluginDir, CLAUDE_PLUGIN_ROOT: pluginDir, SEMACLAW_PLUGIN_ROOT: pluginDir },
    })),
    { file: path.join(getAtomixRoot(), 'hooks.json'), vars },
    { file: path.join(cwd, '.atomix', 'hooks.json'), vars },
  ];

  const merged: Record<string, unknown[]> = {};
  for (const src of sources) {
    const cfg = readHookFile(src.file);
    if (!cfg) continue;
    for (const [event, arr] of Object.entries(cfg)) {
      if (!arr) continue;
      merged[event] = [...(merged[event] ?? []), ...(resolveVars(arr, src.vars) as unknown[])];
    }
  }

  if (Object.keys(merged).length === 0) return {};
  return {
    hooks: { hooks: merged } as HookConfig,
    hookEnv: vars,
  };
}
