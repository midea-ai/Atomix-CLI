/**
 * sema-core 日志控制。
 *
 * sema-core 只在 createSession 时应用 config.logLevel（SemaEngine.initialize），
 * 构造期日志需要宿主提前 setLogLevel（sema-core >= 1.1.0 已从包入口导出）。
 *
 * 调试：ATOMIX_LOG=debug|info|warn|error 打开日志（同时作用于 AtomixCore config）。
 */
import { setLogLevel } from 'atomix-core';

export type AtomixLogLevel = 'none' | 'debug' | 'info' | 'warn' | 'error';

const VALID: AtomixLogLevel[] = ['none', 'debug', 'info', 'warn', 'error'];

export function atomixLogLevel(): AtomixLogLevel {
  const env = process.env.ATOMIX_LOG as AtomixLogLevel | undefined;
  return env && VALID.includes(env) ? env : 'none';
}

export function quietSemaCoreLogs(level: AtomixLogLevel = atomixLogLevel()): void {
  setLogLevel(level);
  if (level === 'none') filterSemaDebugConsole();
}

/**
 * 兜底过滤：vendor 包若仍有绕过 logger 的裸 console.log（形如 "[SemaSession:...]"），
 * 按前缀丢弃。1.1.0 起主要调试输出已改走 logDebug，此过滤仅为保险。
 * 注意 ink 的 patchConsole 会在 render 时重新接管 console，TUI 需在 render 后再调一次。
 */
function filterSemaDebugConsole(): void {
  const orig = console.log.bind(console);
  console.log = (...args: unknown[]) => {
    const first = args[0];
    if (typeof first === 'string' && /^\[Sema(Session|Engine)[:\]]/.test(first)) return;
    orig(...args);
  };
}
