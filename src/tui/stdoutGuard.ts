/**
 * scrollback 保护：拦截 ink 的 stdout 写入，消除超高帧分支对终端历史的破坏。
 *
 * 背景：ink 5.2.1 在动态帧高度 ≥ 终端行数时走"超高帧"分支（ink.js onRender）：
 * `ansiEscapes.clearTerminal + fullStaticOutput + output`。两个问题：
 * clearTerminal 含 ESC[3J，直接清空 scrollback（终端里已显示的历史是唯一一份）；
 * 且该分支每次渲染都携带完整 fullStaticOutput，若原样放行，spinner 每 100ms 就
 * 会把整段历史重复灌进 scrollback 一次。
 *
 * 处理：超高帧一律拦截为"清屏 + 只画视口尾部"（tailByRows 保守估算折行，写入
 * ≤ rows-1 物理行），零滚动、scrollback 零增长，动态帧持续可见。历史的落库不由
 * 本层负责——App 层的行预算保证常规终端下帧高恒 < 视口（超高帧只是过渡态），
 * 突发结束时通过 onBurstEnd 回调交给 bridge 做 <Static> 尾部重放（带去抖）。
 * 本层绝不回放 fullStaticOutput：持续超高时等不到"普通帧"（这正是缩放到小终端
 * 的常态），回放全量又会重复已入库的旧历史。
 *
 * 退出兜底（flush）：进程退出时若仍处于突发（极小终端下会话结束），把最后一帧
 * 完整写出一次，突发期间完成的消息才能留在终端里；此时可能重复此前已入库的
 * 内容，属"重复优于丢失"的一次性代价。
 *
 * 其余写入一律剥掉 ESC[3J 兜底。为什么不改 ansi-escapes 本身：其 default 导出是
 * `export * as default` 的模块命名空间对象，属性不可写；esbuild alias 又只在
 * bundle 生效、覆盖不到 tsx dev 直跑。流层拦截对两种形态一致生效。
 *
 * 旧版 Windows conhost 的 clearTerminal 是 2J+0f（无 3J），不匹配超高帧前缀，
 * 走直通——其 scrollback 语义本就不同，维持原状。
 */
import { tailByRows } from './preview';

const ESC = '\u001B';
const CLEAR_SCROLLBACK = `${ESC}[3J`;
/** ansi-escapes 7.x clearTerminal（非旧版 Windows）：2J + 3J + H，仅 ink 超高帧分支写出 */
const INK_CLEAR_TERMINAL = `${ESC}[2J${ESC}[3J${ESC}[H`;

export interface ScrollbackGuardOptions {
  /**
   * 超高帧突发结束（回到普通帧）时回调，异步触发（避免在 ink 写入路径里重入
   * React 渲染）。接线方为 bridge 的 <Static> 尾部重放，把突发期间完成的消息
   * 落进 scrollback；bridge 侧自带去抖（resize settle 常几乎同时触发同一重放）。
   */
  onBurstEnd?: () => void;
}

export interface ScrollbackGuard {
  /** 传给 ink render 的 stdout：write 被拦截，其余成员直通原流 */
  stdout: NodeJS.WriteStream;
  /** 进程退出前调用：仍处于突发时把最后一帧完整写出（重复优于丢失的一次性兜底） */
  flush(): void;
}

export function createScrollbackGuard(stream: NodeJS.WriteStream, opts: ScrollbackGuardOptions = {}): ScrollbackGuard {
  let inBurst = false;
  let lastTallPayload = '';

  const strip3J = (s: string): string => (s.includes(CLEAR_SCROLLBACK) ? s.split(CLEAR_SCROLLBACK).join('') : s);

  const write = (chunk: unknown, ...rest: unknown[]): boolean => {
    if (typeof chunk === 'string' && chunk.startsWith(INK_CLEAR_TERMINAL)) {
      // ink 超高帧分支：清屏后只画视口尾部，历史字节不落盘（见文件头注释）
      lastTallPayload = chunk.slice(INK_CLEAR_TERMINAL.length);
      inBurst = true;
      const rows = stream.rows || 24;
      const columns = stream.columns || 80;
      const tail = tailByRows(lastTallPayload, Math.max(1, rows - 1), columns);
      return stream.write(`${ESC}[2J${ESC}[H` + strip3J(tail.text), ...(rest as []));
    }
    if (inBurst) {
      inBurst = false;
      lastTallPayload = '';
      if (opts.onBurstEnd) setTimeout(opts.onBurstEnd, 0);
    }
    const safe = typeof chunk === 'string' ? strip3J(chunk) : chunk;
    return (stream.write as (...a: unknown[]) => boolean)(safe, ...rest);
  };

  const stdout = new Proxy(stream, {
    get(target, prop) {
      if (prop === 'write') return write;
      const v = Reflect.get(target, prop, target);
      // 方法绑定回原流：EventEmitter/stream 内部状态（_events 等）都在 target 上
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
    set(target, prop, value) {
      Reflect.set(target, prop, value);
      return true;
    },
  });

  return {
    stdout,
    flush() {
      if (!inBurst) return;
      inBurst = false;
      const payload = lastTallPayload;
      lastTallPayload = '';
      if (!payload) return;
      stream.write(`${ESC}[2J${ESC}[H` + strip3J(payload) + '\n');
    },
  };
}
