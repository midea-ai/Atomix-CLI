/**
 * cli 消息表入口。复用 core 的运行时与 locale(同一 getLocale),自己维护 cli.* 键。
 * 上下文之外的文案(notes / 参数校验)用会话绑定的 handle.t,不用这里的动态 t(docs/i18n-v1.md §2.2)。
 */
import { createTranslator } from 'atomix-core'
import zhCN from './zh-CN'
import enUS from './en-US'

export type { CliMessageKey } from './zh-CN'
export const cliI18n = createTranslator({ 'zh-CN': zhCN, 'en-US': enUS })
/** 按当前语言(会话 > 进程默认) */
export const t = cliI18n.t
