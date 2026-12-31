/**
 * Ask 抽象的取消语义：用户按 Esc 中止当前询问时，ask reject AskCancelled，
 * 由流程方（modelWizard 等）捕获后中止整个向导，而不是只能关掉 CLI。
 *
 * readline 侧用 makeCancellableAsk 包装；TUI 侧由 PromptCard 的 Esc 键
 * 触发 bridge.ask 的 reject（见 tui/bridge.ts）。
 */
import * as readline from 'readline';

/** 用户 Esc 取消当前询问时 ask reject 的错误 */
export class AskCancelled extends Error {
  constructor() {
    super('cancelled');
    this.name = 'AskCancelled';
  }
}

/**
 * 包装 readline：返回支持 Esc 取消的 ask。
 * 依赖 rl 为 terminal 模式（readline 自动在 stdin 上接线 keypress 事件）；
 * 非 TTY（管道输入）下 Esc 不会触发，行为与普通 ask 一致。
 * dispose() 移除 keypress 监听，应在 rl.close() 前调用。
 */
export function makeCancellableAsk(rl: readline.Interface): {
  ask: (q: string) => Promise<string>;
  dispose: () => void;
} {
  let cancel: (() => void) | null = null;
  const onKeypress = (_s: unknown, key?: { name?: string }): void => {
    if (key?.name === 'escape') cancel?.();
  };
  process.stdin.on('keypress', onKeypress);
  const ask = (q: string): Promise<string> =>
    new Promise<string>((resolve, reject) => {
      const ac = new AbortController();
      cancel = () => {
        cancel = null;
        ac.abort(); // 撤销 pending question（Node 会清掉当前输入行）
        process.stdout.write('\n');
        reject(new AskCancelled());
      };
      rl.question(q, { signal: ac.signal }, (answer) => {
        cancel = null;
        resolve(answer);
      });
    });
  return {
    ask,
    dispose: () => {
      process.stdin.removeListener('keypress', onKeypress);
    },
  };
}
