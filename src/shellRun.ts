/**
 * ! 前缀 shell 直通执行（TUI 与 readline REPL 共用）
 *
 * 语义：
 * - 输入以 !（或全角 ！）开头 → 命令直接交给 $SHELL -c 执行，输出纯本地显示，不进模型上下文
 * - stdin ignore（不支持交互式命令，要密码/TTY 的会挂到超时）
 * - stdout/stderr 合并按到达序累计；buffer 封顶 1MB（头尾各半，超出丢中间）
 * - 30 秒未退出 → 通过 onTimeout 回调询问处置：继续等 / 终止 / 转后台
 * - 终止杀整个进程组（detached + kill(-pid)），SIGTERM 2 秒后补 SIGKILL
 * - 转后台：停止收集输出并 unref；CLI 退出后子进程写管道可能收到 SIGPIPE 而结束
 */
import { spawn } from 'child_process';
import { t } from './i18n';

export const SHELL_TIMEOUT_MS = 30_000;
const BUFFER_CAP = 1024 * 1024;
const HALF_CAP = BUFFER_CAP / 2;
const LINE_WIDTH_CAP = 400;

// eslint-disable-next-line no-control-regex
const ANSI_RE = /[\x1b\x9b][[\]()#;?]*(?:[0-9]{1,4}(?:;[0-9]{0,4})*)?[0-9A-ORZcf-nqry=><]/g;

/** 超时处置：继续等一个周期 / 杀进程组 / 转后台 */
export type TimeoutAction = 'wait' | 'kill' | 'detach';

export interface ShellRunResult {
  /** 已 strip ANSI、\r 归一为 \n 的合并输出（可能被 buffer 封顶截断） */
  output: string;
  exitCode: number | null;
  signal: string | null;
  durationMs: number;
  status: 'exited' | 'killed' | 'detached';
  pid?: number;
  /** buffer 超限丢弃的字节数（0 = 完整） */
  droppedBytes: number;
}

/**
 * 识别 ! 前缀输入。返回 null = 不是 ! 命令；返回 '' = 只敲了 !（调用方提示用法）。
 * 只归一开头第一个字符的全角 ！，命令体内容原样保留（中文文件名/参数不能动）。
 */
export function parseBangCommand(raw: string): string | null {
  return splitBangInput(raw)?.command ?? null;
}

/** Only the first physical line can reach shell -c. Never rescan the remaining text. */
export function splitBangInput(raw: string): { command: string; draft: string } | null {
  if (!raw.startsWith('!') && !raw.startsWith('！')) return null; // i18n-allow: 全角感叹号是输入语法
  const newline = /\r\n?|\n/.exec(raw);
  return {
    command: raw.slice(1, newline?.index).trim(),
    draft: newline ? raw.slice(newline.index + newline[0].length) : '',
  };
}

function stripControl(s: string): string {
  return s.replace(ANSI_RE, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

/** 头 head 行 + 尾 tail 行截断，中间行数以省略标记显示；单行超宽也截断（防 minified 长行刷屏） */
export function truncateLines(text: string, head = 10, tail = 10): { text: string; omitted: number } {
  const lines = text
    .replace(/\n+$/, '')
    .split('\n')
    .map((l) => (l.length > LINE_WIDTH_CAP ? l.slice(0, LINE_WIDTH_CAP) + '…' : l));
  if (lines.length <= head + tail + 1) return { text: lines.join('\n'), omitted: 0 };
  const omitted = lines.length - head - tail;
  return {
    text: [...lines.slice(0, head), t('cli.shell.omitted', { n: omitted }), ...lines.slice(-tail)].join('\n'),
    omitted,
  };
}

/** 结果尾行摘要：exit 码 / 终止 / 转后台 + 耗时 + 截断提示 */
export function summarizeShellResult(r: ShellRunResult): { text: string; error: boolean } {
  const sec = (r.durationMs / 1000).toFixed(1);
  const dropped = r.droppedBytes > 0 ? t('cli.shell.dropped', { kb: Math.round(r.droppedBytes / 1024) }) : '';
  if (r.status === 'detached') return { text: t('cli.shell.backgrounded', { pid: r.pid ?? '?', sec, dropped }), error: false };
  if (r.status === 'killed') return { text: t('cli.shell.killed', { sec, dropped }), error: true };
  const code = r.exitCode ?? (r.signal ? `signal ${r.signal}` : '?');
  return { text: `exit ${code} · ${sec}s${dropped}`, error: r.exitCode !== 0 };
}

export interface ShellRunOptions {
  cwd: string;
  timeoutMs?: number;
  /**
   * 每满一个超时周期未退出时询问处置；'wait' 再等一个周期后重新询问。
   * 询问期间进程退出（自行结束或被强杀）时 signal 会 abort，调用方必须据此撤销
   * pending 的询问 UI 并让 Promise 尽快落定（返回值此时不再被消费）。
   */
  onTimeout: (info: { signal: AbortSignal }) => Promise<TimeoutAction>;
  /** 注册强杀入口（Esc/Ctrl+C）；调用后按 kill 语义收尾 */
  registerKill?: (kill: () => void) => void;
}

export async function runShellCommand(cmd: string, opts: ShellRunOptions): Promise<ShellRunResult> {
  const { cwd, timeoutMs = SHELL_TIMEOUT_MS, onTimeout, registerKill } = opts;
  const shell = process.env.SHELL || '/bin/sh';
  const start = Date.now();
  const child = spawn(shell, ['-c', cmd], { cwd, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });

  // 累计 buffer：头尾各留一半，超出丢中间（防 yes / 狂刷日志的服务打爆内存）
  let head = '';
  let tailBuf = '';
  let dropped = 0;
  const append = (chunk: string): void => {
    if (head.length < HALF_CAP) {
      const room = HALF_CAP - head.length;
      head += chunk.slice(0, room);
      chunk = chunk.slice(room);
    }
    if (!chunk) return;
    tailBuf += chunk;
    if (tailBuf.length > HALF_CAP) {
      dropped += tailBuf.length - HALF_CAP;
      tailBuf = tailBuf.slice(tailBuf.length - HALF_CAP);
    }
  };
  child.stdout.on('data', (b: Buffer) => append(b.toString()));
  child.stderr.on('data', (b: Buffer) => append(b.toString()));

  let killed = false;
  const killTree = (): void => {
    killed = true;
    if (!child.pid) return;
    try {
      process.kill(-child.pid, 'SIGTERM');
    } catch {
      // 进程组已退出
    }
    const t = setTimeout(() => {
      try {
        process.kill(-child.pid!, 'SIGKILL');
      } catch {
        // 已退出
      }
    }, 2000);
    t.unref();
  };
  registerKill?.(killTree);

  let exitInfo: { code: number | null; signal: string | null } | null = null;
  const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
    child.on('close', (code, signal) => resolve({ code, signal }));
    child.on('error', (e) => {
      append(t('cli.shell.spawnFailed', { error: e.message }));
      resolve({ code: null, signal: null });
    });
  });
  void exited.then((x) => (exitInfo = x));

  const finalize = (status: ShellRunResult['status']): ShellRunResult => ({
    output: stripControl(head + tailBuf),
    exitCode: exitInfo?.code ?? null,
    signal: exitInfo?.signal ?? null,
    durationMs: Date.now() - start,
    status,
    pid: child.pid,
    droppedBytes: dropped,
  });

  // unref：命令先退出时废弃的超时 timer 不得拖住事件循环
  const delay = (ms: number) =>
    new Promise<'timeout'>((r) => {
      const t = setTimeout(() => r('timeout'), ms);
      t.unref();
    });

  for (;;) {
    const raced = await Promise.race([exited, delay(timeoutMs)]);
    if (raced !== 'timeout') break;
    // 询问与进程退出赛跑：退出（含 Esc 强杀）即 abort 撤销询问，不等用户作答
    const ac = new AbortController();
    const action = await Promise.race([
      onTimeout({ signal: ac.signal }).catch(() => 'wait' as const),
      exited.then(() => 'exited' as const),
    ]);
    ac.abort(); // 进程已退出或询问已有答案：撤销 pending 询问（幂等）
    if (action === 'exited' || exitInfo) break;
    if (action === 'wait') continue;
    if (action === 'kill') {
      killTree();
      await exited;
      break;
    }
    // detach：停止收集，unref 让 CLI 可正常退出；进程继续运行（CLI 退出后写管道可能 SIGPIPE）
    child.stdout.removeAllListeners('data');
    child.stderr.removeAllListeners('data');
    child.stdout.resume();
    child.stderr.resume();
    (child.stdout as unknown as { unref?: () => void }).unref?.();
    (child.stderr as unknown as { unref?: () => void }).unref?.();
    child.unref();
    return finalize('detached');
  }
  return finalize(killed ? 'killed' : 'exited');
}
