/**
 * 界面语言(docs/i18n-v1.md §2.1 / §3)。
 *
 * 优先级:--lang > ATOMIX_LANG > config.json locale > 系统 LC_ALL / LC_MESSAGES / LANG > en-US。
 * 进程默认只在宿主入口设一次(cli.ts 在建 commander 之前;tui.mjs 是独立 bundle,入口再设一次);
 * createSession 只保存实例 locale,不碰进程默认。
 */
import { errText } from './errText';
import { setLocale, getLocale, normalizeLocale, resolveLocale, systemLocale, SUPPORTED_LOCALES, type Locale } from 'atomix-core';
import { readConfig, writeConfig } from './appConfig';
import { t } from './i18n';
import { ROOT_FLAGS, type ParsedFlags } from './cliOptions';

export type LocaleSource = 'arg' | 'env' | 'config' | 'system' | 'default';
export interface LocaleInfo { locale: Locale; source: LocaleSource }

/**
 * 在 commander 之前扫 `--lang x` / `--lang=x`(commander 注册 description 时 t() 就要能用)。
 * 与 commander 同规则:重复出现取最后一个;`--` 之后不算;其他选项消费的值(`-p '--lang=en-US'`)不算 ——
 * 选项表来自 cliOptions.ts,`<v>` 必带值一律跳过下一个参数,`[v]` 可选值只在下一个参数不以 - 开头时跳过。
 */
export function prescanLangArg(argv: string[] = process.argv.slice(2), flags: readonly ParsedFlags[] = ROOT_FLAGS): string | undefined {
  let found: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') break;
    if (a === '--lang') { found = argv[i + 1]; i++; continue; }
    if (a.startsWith('--lang=')) { found = a.slice('--lang='.length); continue; }
    if (a.includes('=') && a.startsWith('--')) continue; // --opt=value 自带值
    const spec = flags.find((f) => f.long === a || f.short === a);
    if (!spec) continue;
    const next = argv[i + 1];
    if (spec.value === 'required' && next !== undefined) i++;
    else if (spec.value === 'optional' && next !== undefined && !next.startsWith('-')) i++;
  }
  return found;
}

/** 解析并说明来源;不改进程默认。configLocale 显式传 null = 不读 config.json */
export function resolveCliLocale(opts: { argLang?: unknown; env?: NodeJS.ProcessEnv; configLocale?: unknown } = {}): LocaleInfo {
  const env = opts.env ?? process.env;
  const configLocale = opts.configLocale === undefined ? safeConfigLocale() : opts.configLocale;
  const locale = resolveLocale(env, { argLang: opts.argLang, configLocale });
  let source: LocaleSource = 'default';
  if (normalizeLocale(opts.argLang)) source = 'arg';
  else if (normalizeLocale(env.ATOMIX_LANG)) source = 'env';
  else if (normalizeLocale(configLocale)) source = 'config';
  else if (systemLocale(env)) source = 'system';
  return { locale, source };
}

/** config.json 的 locale 原样取出(可能是任意 JSON 值,由 normalizeLocale 判合法);读不到 / 坏文件 → undefined */
function safeConfigLocale(): unknown {
  try {
    return (readConfig() as { locale?: unknown }).locale;
  } catch {
    return undefined;
  }
}

let current: LocaleInfo | undefined;

/**
 * 宿主入口调用:解析 + setLocale(进程默认)。
 * tui 入口传 cli 已算好的 LocaleInfo(含来源),不重复解析,来源也不丢(评审 2)。
 */
export function initProcessLocale(opts: { argLang?: unknown; info?: LocaleInfo } = {}): LocaleInfo {
  const info = opts.info ?? resolveCliLocale({ argLang: opts.argLang });
  setLocale(info.locale);
  current = info;
  return info;
}

/** 当前进程语言与来源(未经 initProcessLocale 时按 env / config 现算) */
export function currentLocaleInfo(): LocaleInfo {
  return current ?? { locale: getLocale(), source: resolveCliLocale().source };
}

export interface LangCommandResult { text: string; tone: 'info' | 'success' | 'warn' }

/** `/lang` 共用实现(repl / TUI):无参显示当前与来源;有参写 config.json,重启会话生效 */
export function langCommand(args: string[]): LangCommandResult {
  const supported = SUPPORTED_LOCALES.join(' / ');
  const info = currentLocaleInfo();
  if (!args[0]) {
    const lines = [
      t('cli.lang.current', { locale: info.locale, source: t(`cli.lang.source.${info.source}` as const) }),
      t('cli.lang.available', { supported }),
    ];
    return { text: lines.join('\n'), tone: 'info' };
  }
  const want = normalizeLocale(args[0]);
  if (!want) return { text: t('cli.lang.unsupported', { locale: args[0], supported }), tone: 'warn' };
  try {
    writeConfig({ locale: want });
  } catch (e) {
    return { text: t('cli.lang.saveFailed', { error: errText(e) }), tone: 'warn' };
  }
  const lines = [t('cli.lang.saved', { locale: want, current: info.locale })];
  if (info.source === 'arg' || info.source === 'env') {
    lines.push(t('cli.lang.overridden', { source: t(`cli.lang.source.${info.source}` as const) }));
  }
  return { text: lines.join('\n'), tone: 'success' };
}
