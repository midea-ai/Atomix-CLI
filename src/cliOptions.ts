/**
 * 根命令(`atomix [options]`)的选项表:commander 注册与 --lang 预扫共用同一份定义(i18n-v1 §2.1 / §7)。
 * 预扫要知道哪些选项会消费下一个参数(`<v>` 必带值 / `[v]` 可选值),否则 `-p '--lang=en-US'` 会被误认成语言参数。
 * description 只存消息表 key(descKey),注册 commander 时再 t()(i18n-v1 §2.1)。
 */
import type { CliMessageKey } from './i18n'

export interface RootOptionSpec {
  /** commander flags 串,如 '-C, --cwd <dir>' */
  flags: string
  descKey: CliMessageKey
}

export const ROOT_OPTIONS: readonly RootOptionSpec[] = [
  { flags: '-C, --cwd <dir>', descKey: 'cli.opt.cwd' },
  { flags: '-p, --print <prompt>', descKey: 'cli.opt.print' },
  { flags: '-r, --resume [sessionId]', descKey: 'cli.opt.resume' },
  { flags: '--harness <name>', descKey: 'cli.opt.harness' },
  { flags: '--permission-mode <mode>', descKey: 'cli.opt.permissionMode' },
  { flags: '--session <id>', descKey: 'cli.opt.session' },
  { flags: '--output-format <fmt>', descKey: 'cli.opt.outputFormat' },
  { flags: '--timeout <sec>', descKey: 'cli.opt.timeout' },
  { flags: '--max-steps <n>', descKey: 'cli.opt.maxSteps' },
  { flags: '--basic', descKey: 'cli.opt.basic' },
  { flags: '--lang <locale>', descKey: 'cli.opt.lang' },
]

export interface ParsedFlags {
  short?: string
  long: string
  /** 'required' = `<v>` 必带值;'optional' = `[v]` 下一个参数不以 - 开头才当值;'none' = 布尔 */
  value: 'required' | 'optional' | 'none'
}

/** '-C, --cwd <dir>' → { short: '-C', long: '--cwd', value: 'required' }(与 commander 的解析规则一致) */
export function parseFlags(flags: string): ParsedFlags {
  const value = flags.includes('<') ? 'required' : flags.includes('[') ? 'optional' : 'none'
  const names = flags.replace(/[<[].*$/, '').split(/[\s,|]+/).filter(Boolean)
  const short = names.find((n) => /^-[^-]$/.test(n))
  const long = names.find((n) => n.startsWith('--')) ?? short ?? ''
  return { short, long, value }
}

export const ROOT_FLAGS: readonly ParsedFlags[] = ROOT_OPTIONS.map((o) => parseFlags(o.flags))
