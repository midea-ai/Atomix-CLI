/**
 * 带严重度的界面消息(docs/i18n-v1.md §5 / §7):命令输出、启动备注等不再靠文本里含 `⚠` 判警告色,
 * 由产出方给出结构化 tone;渲染层(REPL 着色 / TUI notice)只看 tone。文本里的 ⚠ 只是视觉记号。
 */
export type Tone = 'info' | 'warn' | 'error' | 'success';

export interface Notice {
  text: string;
  tone: Tone;
}

export function notice(text: string, tone: Tone = 'info'): Notice {
  return { text, tone };
}

/** 兼容仍返回纯文本的命令:纯文本视为 info */
export function toNotice(r: string | Notice, tone: Tone = 'info'): Notice {
  return typeof r === 'string' ? { text: r, tone } : r;
}
