/**
 * SIGTERM / SIGHUP(关机、kill、SSH 断开)时先跑清理再退出。
 * 交互入口不处理这两个信号的话进程直接被杀,会话写租约留在磁盘上;共享存储的另一台主机无法判断
 * 持有者是否还活着,之后 resume 一直报占用。清理有时限,不让一个卡住的子进程拖住关机。
 */
import { constants } from 'os';

const SIGNALS = ['SIGTERM', 'SIGHUP'] as const;

/** Own signals for the entire entry point, including startup failures before UI mount.
 * Normal teardown and signal teardown share one cleanup, so neither can exit while
 * the other is still releasing resources.
 */
export async function withTerminationCleanup<T>(cleanup: () => Promise<unknown>, run: () => Promise<T>): Promise<T> {
  let pending: Promise<unknown> | undefined;
  const cleanOnce = (): Promise<unknown> => pending ??= Promise.resolve().then(cleanup);
  const termination = installTerminationCleanup(cleanOnce);
  try {
    return await run();
  } finally {
    try {
      await termination.settled();
      await cleanOnce();
    } finally {
      // A signal may also have arrived during normal asynchronous cleanup.
      await termination.settled();
      termination.uninstall();
    }
  }
}

export interface TerminationCleanup {
  /** 摘掉监听(入口正常收尾 / 回退到另一个入口时) */
  uninstall(): void;
  /** 信号清理已在进行时永不返回(由它退出进程);否则立即返回。正常退出路径在 process.exit 前等它 */
  settled(): Promise<void>;
}

export function installTerminationCleanup(cleanup: () => Promise<unknown>, graceMs = 5000): TerminationCleanup {
  let fired = false;
  const handlers = SIGNALS.map((signal) => {
    const handler = (): void => {
      if (fired) return;
      fired = true;
      // 终端已断开时写屏会在 stdout / stderr 上报错,不能让它在清理完成前把进程带走
      process.stdout.on('error', () => {});
      process.stderr.on('error', () => {});
      const exit = (): never => process.exit(128 + constants.signals[signal]);
      setTimeout(exit, graceMs);
      Promise.resolve().then(cleanup).then(exit, exit);
    };
    process.on(signal, handler);
    return [signal, handler] as const;
  });
  return {
    uninstall: () => { for (const [signal, handler] of handlers) process.off(signal, handler); },
    settled: () => (fired ? new Promise<void>(() => {}) : Promise.resolve()),
  };
}
