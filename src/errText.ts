/**
 * 错误 → 界面文案(docs/i18n-v1.md §5)。
 * core 抛出的 AtomixError.message 恒英文((C) 类,可能进模型上下文);cli 展示前按目标语言重渲染。
 * cli 的 catch 多在 engine 上下文之外,动态 uiMessage 只能拿到进程默认语言;拿得到会话(core 句柄 / 会话 locale)
 * 的地方必须显式传入,否则「进程英文 + 会话中文」会冒英文(评审)。
 */
import { uiMessageFor, type Locale, type Translator } from 'atomix-core';
import { cliI18n, type CliMessageKey } from './i18n';

/** 能给出会话语言的东西:AtomixCore(getLocale)、会话句柄(locale)或 Locale 本身 */
export type LocaleSource = Locale | { getLocale(): Locale } | { locale: Locale } | null | undefined;

export function errText(e: unknown, source?: LocaleSource): string {
  return uiMessageFor(e, localeOf(source));
}

export function localeOf(source: LocaleSource): Locale | undefined {
  if (!source) return undefined;
  if (typeof source === 'string') return source;
  if ('getLocale' in source) return source.getLocale();
  return source.locale;
}

/**
 * 会话绑定的 cli translator:命令模块(agents / skills / harness / memory …)在 engine 上下文之外跑,
 * 动态 t() 只看得到进程默认;拿得到 core / 句柄的地方用它,拿不到才退回动态 t。
 */
export function tFor(source?: LocaleSource): Translator<CliMessageKey> {
  const l = localeOf(source);
  return l ? cliI18n.forLocale(l) : cliI18n.t;
}
