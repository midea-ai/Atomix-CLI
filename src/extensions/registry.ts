/**
 * 扩展注册的命令 / 按键 / 状态栏段落的合并表(docs/modality-extension-v1.md A9 registry.ts)。
 * 命令不能与内建 / core 系统 / 自定义命令同名(冲突跳过并 ⚠),扩展之间先装载者胜。
 */

export interface ExtensionCommand {
  /** 含斜杠 */
  name: string;
  usage: string;
  desc: string;
  safeWhileProcessing: boolean;
  timeoutMs: number;
  /** 所属扩展名 */
  ext: string;
}

export const DEFAULT_COMMAND_TIMEOUT_MS = 30_000;
export const MAX_COMMAND_TIMEOUT_MS = 300_000;

export function parseExtensionCommands(raw: unknown, ext: string): { commands: ExtensionCommand[]; rejected: string[] } {
  const commands: ExtensionCommand[] = [];
  const rejected: string[] = [];
  if (!Array.isArray(raw)) return { commands, rejected };
  for (const c of raw) {
    if (!c || typeof c !== 'object') continue;
    const o = c as Record<string, unknown>;
    const name = typeof o.name === 'string' ? o.name.trim() : '';
    if (!/^\/[a-z0-9][a-z0-9_:-]*$/i.test(name)) {
      rejected.push(String(o.name ?? ''));
      continue;
    }
    const timeout = typeof o.timeoutMs === 'number' && o.timeoutMs > 0 ? Math.min(MAX_COMMAND_TIMEOUT_MS, Math.round(o.timeoutMs)) : DEFAULT_COMMAND_TIMEOUT_MS;
    commands.push({
      name,
      usage: typeof o.usage === 'string' && o.usage ? o.usage : name,
      desc: typeof o.desc === 'string' ? o.desc : '',
      safeWhileProcessing: o.safeWhileProcessing === true,
      timeoutMs: timeout,
      ext,
    });
  }
  return { commands, rejected };
}

export class ExtensionRegistry {
  private readonly commands = new Map<string, ExtensionCommand>();
  private readonly keys = new Map<string, Set<string>>(); // ext → chords
  private readonly status = new Map<string, string>(); // ext → 状态栏段

  /** 登记一个扩展的命令;返回因冲突被跳过的名字 */
  registerCommands(ext: string, cmds: ExtensionCommand[], reserved: ReadonlySet<string>): string[] {
    const skipped: string[] = [];
    for (const c of cmds) {
      const lower = c.name.toLowerCase();
      if (reserved.has(lower) || (this.commands.has(lower) && this.commands.get(lower)!.ext !== ext)) {
        skipped.push(c.name);
        continue;
      }
      this.commands.set(lower, c);
    }
    return skipped;
  }

  unregister(ext: string): void {
    for (const [k, c] of this.commands) if (c.ext === ext) this.commands.delete(k);
    this.keys.delete(ext);
    this.status.delete(ext);
  }

  find(name: string): ExtensionCommand | undefined {
    return this.commands.get(name.toLowerCase());
  }

  list(): ExtensionCommand[] {
    return [...this.commands.values()];
  }

  setKeys(ext: string, chords: string[]): void {
    this.keys.set(ext, new Set(chords));
  }

  /** 注册了该按键组合的扩展 */
  extensionsForKey(chord: string): string[] {
    const out: string[] = [];
    for (const [ext, set] of this.keys) if (set.has(chord)) out.push(ext);
    return out;
  }

  setStatus(ext: string, text: string | null): boolean {
    const prev = this.status.get(ext);
    if (text === null || text.trim() === '') {
      if (prev === undefined) return false;
      this.status.delete(ext);
      return true;
    }
    if (prev === text) return false;
    this.status.set(ext, text);
    return true;
  }

  statusOf(ext: string): string | null {
    return this.status.get(ext) ?? null;
  }

  statusSegments(): string[] {
    return [...this.status.values()];
  }
}
