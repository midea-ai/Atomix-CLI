/**
 * `/memory` 命令（docs/memory-v1.md §11 L5）：查看 / 编辑长期记忆与人设文件。
 *
 * 输入是会话启动时的配置快照（§9 不做热重读）：展示的启用状态 = 本会话实际生效的状态；
 * 磁盘上 config.json 之后的改动要重启会话才生效，输出里明示。
 *
 * 写入只提供 `write`（末尾追加一行，仅 global/project）：记忆是"往后记"的东西。
 * soul 不开放命令行写（评审修订）：人设要整体看整体改——会话里由模型维护（persona-notes 段已授权），
 * 或用外部编辑器（`path` 给路径）。
 * 仿 `/harness` 纯文本返回，由宿主决定渲染。
 *
 * harness 三态(memory-v1 §4.2 M4)是取舍层的会话内状态,由宿主经 opts.harnessMemory / harnessPersona 传入
 * (取值 = harness.harnessMemoryOverride():'off' = harness 关了 base 开着的,'on' = 开了 base 关着的,null = 跟随):
 * 供给层(●/○)照常按 config 快照显示,只在首行后缀、说明行与 write 提示里标注 harness 偏移。
 *
 * `config` 子命令(M4):写 ~/.atomix/config.json 单个开关,只写盘不热应用(用户拍板),重启会话生效。
 *
 * 修订 5(M5):soul 的 show/write/path 作用于**当前生效**的人设文件(opts.personaPath,harness 专属 SOUL 生效时
 * 指向 harness 目录);list 的 soul 行仍按 config 快照显示 base 文件,专属生效时加说明行。
 */
import { errText, tFor } from './errText';
import type { Translator } from 'atomix-core';
import type { CliMessageKey } from './i18n';
import * as fs from 'fs';
import * as path from 'path';
import type { AtomixConfig } from './appConfig';
import { resolveMemorySettings, memoryStatusLine, writeMemoryToggle, readConfig, configFilePath, type MemoryStatusOptions } from './appConfig';
import { getMemoryPaths } from './memoryPaths';
import { usageLine } from './slashCommands';
import { padDisplay } from './textWidth';
import type { LocaleSource } from './errText';

export type MemoryScope = 'global' | 'project' | 'soul';
const SCOPES: MemoryScope[] = ['global', 'project', 'soul'];
const SHOW_MAX_LINES = 200;

interface ScopeInfo {
  scope: MemoryScope;
  label: string;
  path: string;
  /** base(config 快照)是否注入 / 开放该文件 */
  enabled: boolean;
  /** harness `on` 强制开时该项是否在场(尊重 config global/project 细分,显式 false 不越过;soul 恒 true) */
  potentialEnabled: boolean;
}

function scopeInfos(cwd: string, config: AtomixConfig): ScopeInfo[] {
  const s = resolveMemorySettings(config);
  const p = getMemoryPaths(cwd);
  return [
    { scope: 'global', label: 'user-level memory', path: p.globalMemory, enabled: s.memoryGlobal, potentialEnabled: config.memory?.global !== false },
    { scope: 'project', label: 'project-level memory', path: p.projectMemory, enabled: s.memoryProject, potentialEnabled: config.memory?.project !== false },
    { scope: 'soul', label: 'persona (SOUL.md)', path: p.soul, enabled: s.persona, potentialEnabled: true },
  ];
}

function fileSize(p: string, tr: Translator<CliMessageKey>): string {
  try {
    const st = fs.statSync(p);
    if (!st.isFile()) return tr('cli.memory.notFile');
    if (st.size < 1024) return `${st.size} B`;
    return `${(st.size / 1024).toFixed(1)} KB`;
  } catch {
    return tr('cli.memory.missing');
  }
}


function parseScope(arg: string | undefined): MemoryScope | null {
  return arg && (SCOPES as string[]).includes(arg) ? (arg as MemoryScope) : null;
}

export interface MemoryCommandOptions {
  /** 当前 harness 相对 base 的记忆注入偏移(harness.harnessMemoryOverride()) */
  harnessMemory?: 'on' | 'off' | null;
  /** 同上,人设(harness.harnessPersonaOverride());swap = 修订 5 专属人设替换 base 的 */
  harnessPersona?: 'on' | 'off' | 'swap' | null;
  /** 当前生效的人设文件(harness.getActivePersonaFile(),memory-v1 修订 5):soul 的 show/write/path 目标。
   * string = 生效文件;null = 当前无人设(回落 base 路径,预攒语义);undefined = 宿主不传,同回落 */
  personaPath?: string | null;
  /** 文案语言来源(core / 会话句柄 / locale);不传走进程默认 */
  locale?: LocaleSource;
}

export async function memoryCommand(cwd: string, config: AtomixConfig, args: string[], opts: MemoryCommandOptions = {}): Promise<string> {
  const tr = tFor(opts.locale);
  const [sub, scopeArg, ...restArgs] = args;
  const usage = (k: 'cli.usage.memory' | 'cli.usage.memory.show' | 'cli.usage.memory.path' | 'cli.usage.memory.write' | 'cli.usage.memory.config', params?: Record<string, string>) => usageLine(k, opts.locale, params);
  const infos = scopeInfos(cwd, config);
  const memOv = opts.harnessMemory ?? null;
  const personaOv = opts.harnessPersona ?? null;
  const statusOpts: MemoryStatusOptions = { harnessMemory: memOv, harnessPersona: personaOv };
  const baseSoul = infos.find((i) => i.scope === 'soul')!;
  // soul 的读写目标 = 当前生效人设文件(修订 5 专属 SOUL 生效时指向 harness 目录);无人设/未传时回落 base 路径(预攒)
  const soulTarget = typeof opts.personaPath === 'string' ? opts.personaPath : baseSoul.path;
  const soulIsHarnessOwned = soulTarget !== baseSoul.path;
  const targetPath = (i: ScopeInfo) => (i.scope === 'soul' ? soulTarget : i.path);
  // harness 显式关掉了 base 开着的人设(偏移 off):soul 读写一律明确拒绝,不隐式回落写 base
  // (base 本来就关、无 harness 偏移时仍回落 base 路径——那是预攒语义,写的就是将来要开的文件)
  const soulOffMsg = tr('cli.memory.soulOff', { path: baseSoul.path });
  switch (sub) {
    case undefined:
    case 'list': {
      const lines = [tr('cli.memory.sessionLine', { status: memoryStatusLine(config, statusOpts, tr) }), ''];
      for (const i of infos) {
        lines.push(`${i.enabled ? '●' : '○'} ${padDisplay(i.scope, 8)} ${padDisplay(i.label, 21)} ${i.path}  (${fileSize(i.path, tr)})`);
      }
      const harnessNotes: string[] = [];
      if (memOv === 'off') harnessNotes.push(tr('cli.memory.harnessMemOff'));
      else if (memOv === 'on') harnessNotes.push(tr('cli.memory.harnessMemOn'));
      if (personaOv === 'off') harnessNotes.push(tr('cli.memory.harnessPersonaOff'));
      else if (personaOv === 'on') harnessNotes.push(tr('cli.memory.harnessPersonaOn', { path: soulTarget }));
      else if (personaOv === 'swap') harnessNotes.push(tr('cli.memory.harnessPersonaSwap', { path: soulTarget }));
      lines.push(
        '',
        tr('cli.memory.legend'),
        ...harnessNotes,
        tr('cli.memory.switches', { file: configFilePath() }),
        usage('cli.usage.memory'),
      );
      return lines.join('\n');
    }
    case 'show': {
      const scope = parseScope(scopeArg);
      if (!scope) return usage('cli.usage.memory.show', { scopes: SCOPES.join('|') });
      if (scope === 'soul' && personaOv === 'off') return soulOffMsg;
      const info = infos.find((i) => i.scope === scope)!;
      const file = targetPath(info);
      let text: string;
      try {
        text = fs.readFileSync(file, 'utf8');
      } catch {
        const create = scope === 'soul' ? tr('cli.memory.createSoul') : tr('cli.memory.createHint', { scope });
        return tr('cli.memory.fileMissing', { file, state: tr(info.enabled ? 'cli.memory.stateOn' : 'cli.memory.stateOff'), create });
      }
      const all = text.replace(/\s+$/, '').split('\n');
      const body = all.slice(0, SHOW_MAX_LINES);
      const owned = scope === 'soul' && soulIsHarnessOwned ? tr('cli.memory.harnessOwned') : '';
      const head = `${file}(${fileSize(file, tr)}${owned}${info.enabled || owned ? '' : tr('cli.memory.notEnabledTag')})`;
      const tail = all.length > body.length ? tr('cli.memory.truncated', { total: all.length, shown: SHOW_MAX_LINES }) : '';
      return [head, '', ...body, tail].filter((l, idx, arr) => !(idx === arr.length - 1 && l === '')).join('\n');
    }
    case 'path': {
      const scope = parseScope(scopeArg);
      if (!scope) return usage('cli.usage.memory.path', { scopes: SCOPES.join('|') });
      if (scope === 'soul' && personaOv === 'off') return soulOffMsg;
      return targetPath(infos.find((i) => i.scope === scope)!);
    }
    case 'write': {
      const scope = parseScope(scopeArg);
      const line = restArgs.join(' ').trim();
      // soul 不开放命令行写(评审修订):追加一行对人设无意义,且"回落写谁"的边界问题一并消失
      if (scope === 'soul') return tr('cli.memory.soulNoWrite');
      if (!scope || !line) return usage('cli.usage.memory.write');
      const info = infos.find((i) => i.scope === scope)!;
      const file = info.path;
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        let prefix = '';
        try {
          const cur = fs.readFileSync(file, 'utf8');
          if (cur.length && !cur.endsWith('\n')) prefix = '\n'; // 上一行没换行则先补
        } catch {
          // 不存在:appendFileSync 会创建
        }
        fs.appendFileSync(file, `${prefix}${line}\n`);
      } catch (e) {
        return tr('cli.memory.writeFailed', { error: errText(e) });
      }
      // /memory 是本地命令,追加的内容不进模型消息;core 只在首轮与 compact 后重读文件(memory-v1 §9)。
      // 生效判定按 harness 偏移:'on' 看 potential(config 显式 false 不越过),'off' 恒不读,null 跟随 config 快照
      const effective = memOv === 'on' ? info.potentialEnabled : memOv === 'off' ? false : info.enabled;
      const note = effective
        ? memOv === 'on'
          ? tr('cli.memory.writtenHarnessOn')
          : tr('cli.memory.written')
        : memOv === 'off'
          ? tr('cli.memory.writtenHarnessOff')
          : memOv === 'on'
            ? tr('cli.memory.writtenConfigOff', { scope })
            : tr('cli.memory.writtenNotEnabled', { scope, scope2: scope });
      return tr('cli.memory.appended', { file, size: fileSize(file, tr), line, note });
    }
    case 'config': {
      const key = scopeArg;
      const val = restArgs[0];
      const KEYS = ['persona', 'global', 'project'] as const;
      if (!key || !(KEYS as readonly string[]).includes(key) || (val !== 'on' && val !== 'off') || restArgs.length > 1) {
        return usage('cli.usage.memory.config', { file: configFilePath() });
      }
      const on = val === 'on';
      try {
        writeMemoryToggle(key as (typeof KEYS)[number], on);
      } catch (e) {
        return tr('cli.memory.writeFailed', { error: errText(e) });
      }
      const target = key === 'persona' ? 'persona.enabled' : `memory.${key}`;
      // config 是启动快照(§9):本会话与 /status、/memory list 的显示都不变,不做热应用(M4 用户拍板)。
      // 总开关提示看磁盘现值(readConfig),不是启动快照——用户可能会话中手改过 enabled
      const gateNote = key !== 'persona' && on && readConfig().memory?.enabled === false
        ? '\n' + tr('cli.memory.gateNote')
        : '';
      return tr('cli.memory.configWritten', { file: configFilePath(), key: target, value: on, gate: gateNote });
    }
    default:
      return tr('cli.memory.unknownSub', { sub });
  }
}
