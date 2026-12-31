/**
 * TUI 托管的模态程序(docs/modality-extension-v1.md §0.7 G1;协议见 docs/session-api-v1.md §12.6)。
 *
 * 语音 / OCR 这类程序不内置,是独立进程。TUI 按 config.json 的 `modal.programs` 把它们作为子进程拉起,
 * 在子进程的 stdio 上说 serve 的 NDJSON 协议——TUI 是服务端(子进程 stdout = 请求,stdin = 应答与事件),
 * 与 `atomix serve` 的 stdio 模式逐字相同,所以同一个程序既能被 TUI 托管,也能自己起 headless serve。
 * 不开端口、不要 token;子进程随 TUI 退出。会话是 TUI 自己的(ServeServer.adopt):程序 `session.list` 拿到 id 即可用,
 * 不能 open / close / shutdown;权限 / 提问 / 表单仍由 TUI 的交互卡应答。
 */
import * as fs from 'fs';
import * as path from 'path';
import { spawn, type ChildProcess } from 'child_process';
import { listSessions } from '../resume';
import { listHarnesses } from '../harness';
import { ServeServer, DEFAULT_SERVE_LIMITS, type ServeUi } from '../serve';
import { LineSplitter, NdjsonWriter, type ServeTransport, type ConnId, type ConnCloseReason } from '../serveTransport';
import type { ServeRecord } from '../sessionTypes';
import type { AtomixSession } from '../session';

export interface ModalProgramSpec {
  name: string;
  /** argv:第一项是可执行文件 */
  command: string[];
  /** 程序声明的斜杠命令(不含斜杠):用户执行时 TUI 只通知这个程序(`ui_command` 事件),不解释参数 */
  commands?: ModalProgramCommand[];
  /** 程序自己的设置:atomix 不解释,原样经环境变量 ATOMIX_MODAL_CONFIG(JSON)交给子进程 */
  config?: Record<string, unknown>;
}

/** 托管时把 `modal.programs[].config` 交给子进程的环境变量(JSON 对象);没写 config 就不设 */
export const MODAL_CONFIG_ENV = 'ATOMIX_MODAL_CONFIG';
/**
 * 该程序实际登记成功的斜杠命令名(JSON 字符串数组,不含斜杠;冲突被拒的不在内);没有就不设。
 * 命令名由用户定,程序的提示文案("/v 开始")要用真名,只能由宿主告诉它。
 */
export const MODAL_COMMANDS_ENV = 'ATOMIX_MODAL_COMMANDS';

export interface ModalProgramCommand { name: string; description?: string }

const NAME_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;
const COMMAND_PATTERN = /^[a-z][a-z0-9-]{0,15}$/;
const STDERR_TAIL_CHARS = 400;
/**
 * 关闭分三段,每段有上限,整个关闭有界:FLUSH 内把 shutdown 记录写出去 → 真正关闭子进程 stdin(EOF = 请它退出),
 * 给 EOF 这么久正常收尾(存状态、放麦克风)→ SIGTERM 等 KILL 这么久 → SIGKILL
 */
export const CLOSE_FLUSH_MS = 500;
export const CLOSE_EOF_MS = 1000;
export const CLOSE_KILL_MS = 1500;
const SHUTDOWN_SETTLE_MS = 2000;

/** 项目级开关只能关闭程序，true 或未提及均继承全局设置 */
export type ModalProjectState = Record<string, boolean>;

export function modalProjectStatePath(cwd: string): string {
  return path.join(cwd, '.atomix', 'modal-state.json');
}

/**
 * 项目级停用列表 `<cwd>/.atomix/modal-state.json`:{ "programs": { "voice": false } }。
 * 只覆盖开关,不能定义程序:command 是要执行的 argv,只认全局 config.json——否则 clone 一个仓库就能让 TUI 执行任意命令。
 * 文件不存在 = 无覆盖;读不了 / 形状不对 = 整份不用并经 onInvalid 报出;值不是布尔的条目单独丢弃。
 */
export function readModalProjectState(cwd: string, onInvalid?: (detail: string) => void): ModalProjectState {
  const file = modalProjectStatePath(cwd);
  let text: string;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return {}; }
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { onInvalid?.(`${file} is not valid JSON; ignored`); return {}; }
  const programs = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>).programs : undefined;
  if (programs === undefined) return {};
  if (!programs || typeof programs !== 'object' || Array.isArray(programs)) { onInvalid?.(`${file}: programs must be an object of name → true | false; ignored`); return {}; }
  const out: ModalProjectState = {};
  for (const [name, value] of Object.entries(programs as Record<string, unknown>)) {
    if (typeof value === 'boolean') out[name] = value;
    else onInvalid?.(`${file}: programs.${name} must be true or false; ignored`);
  }
  return out;
}

/**
 * config.json `modal.programs`:[{ name, command:[...], enabled?, config? }];不合法的条目丢弃并经 onInvalid 报出。
 * `config` 是给程序自己看的不透明对象(用户只需要维护 config.json 一处);形状不对只丢 config、程序照常拉起。
 * projectState 只能按名字停用;提到全局没有的名字不报(同一仓库在没装该程序的机器上打开是常态)。
 */
function resolveCommands(program: string, raw: unknown, earlier: ModalProgramSpec[], reserved: ReadonlySet<string>, onInvalid?: (detail: string) => void): ModalProgramCommand[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) { onInvalid?.(`modal.programs.${program}.commands must be an array; ignored`); return []; }
  const out: ModalProgramCommand[] = [];
  for (const item of raw) {
    const o = item && typeof item === 'object' && !Array.isArray(item) ? (item as Record<string, unknown>) : null;
    const name = typeof item === 'string' ? item : o && typeof o.name === 'string' ? o.name : '';
    // 已有命令(内建 + 自定义)不能被顶掉——包括它的缩写:`/st` 是用户敲 `/status` 的手感(唯一前缀展开)。两个方向都算:
    // 程序占了 `/st` 是精确命中抢走展开;程序注册 `/statusx` 则让 `/st` 变成歧义。所以互为前缀一律拒
    const taken = commandClashes(`/${name}`, reserved) || out.some((c) => c.name === name) || earlier.some((p) => p.commands?.some((c) => c.name === name));
    if (!COMMAND_PATTERN.test(name) || taken) {
      // 程序之间重名先到先得
      onInvalid?.(`modal.programs.${program}.commands: "${name || JSON.stringify(item)?.slice(0, 40)}" is invalid or already taken; ignored`);
      continue;
    }
    out.push({ name, ...(o && typeof o.description === 'string' && o.description ? { description: o.description } : {}) });
  }
  return out;
}

/**
 * 程序命令(含斜杠)与已有命令集是否冲突:重名或互为前缀。装载时用它裁决;运行中命令集变了(/marketplace 启停插件带来
 * 新的自定义命令)App 再用它复核——自定义命令优先,程序这条即刻不可用
 */
export function commandClashes(full: string, reserved: Iterable<string>): boolean {
  for (const r of reserved) if (r.startsWith(full) || full.startsWith(r)) return true;
  return false;
}

/** `reserved`:已有命令名(内建 + 自定义,含斜杠);程序声明的命令不能与之重名,也不能互为前缀。这里是唯一裁决处:交给子进程的 ATOMIX_MODAL_COMMANDS、/help、分发用的都是这份结果 */
export function resolveModalPrograms(raw: unknown, onInvalid?: (detail: string) => void, projectState: ModalProjectState = {}, reserved: ReadonlySet<string> = new Set()): ModalProgramSpec[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) { onInvalid?.('modal.programs must be an array'); return []; }
  const out: ModalProgramSpec[] = [];
  for (const item of raw) {
    const o = item && typeof item === 'object' && !Array.isArray(item) ? (item as Record<string, unknown>) : null;
    const name = o && typeof o.name === 'string' ? o.name : '';
    const command = o && Array.isArray(o.command) && o.command.length > 0 &&
      o.command.every((x): x is string => typeof x === 'string' && x.length > 0 && !x.includes('\0')) ? o.command : null;
    if (!o || !NAME_PATTERN.test(name) || !command || out.some((p) => p.name === name)) {
      onInvalid?.('modal.programs entry ignored: invalid name, duplicate program or invalid command');
      continue;
    }
    // Project files travel with the repository. They cannot authorize a process.
    if (o.enabled !== undefined && typeof o.enabled !== 'boolean') {
      onInvalid?.(`modal.programs.${name}.enabled must be a boolean; ignored`);
      continue;
    }
    if (o.enabled === false || projectState[name] === false) continue;
    const executable = command[0];
    if (!executable.trim() || (!path.isAbsolute(executable) && /[\\/:]/.test(executable))) {
      onInvalid?.(`modal.programs.${name}.command requires an absolute executable path or a name on PATH; ignored`);
      continue;
    }
    let config: Record<string, unknown> | undefined;
    if (o.config !== undefined) {
      if (o.config && typeof o.config === 'object' && !Array.isArray(o.config)) config = o.config as Record<string, unknown>;
      else onInvalid?.(`modal.programs.${name}.config must be an object; ignored`);
    }
    const commands = resolveCommands(name, o.commands, out, reserved, onInvalid);
    out.push({ name, command, ...(commands.length ? { commands } : {}), ...(config ? { config } : {}) });
  }
  return out;
}

interface ChildConn {
  child: ChildProcess;
  writer: NdjsonWriter;
  /** 协议连接已断(stdout 结束 / 写端失败);进程可能还活着 */
  closed: boolean;
}

const hasExited = (child: ChildProcess): boolean => child.exitCode !== null || child.signalCode !== null;

/** 每个子进程一条连接:读它的 stdout(请求),写它的 stdin(应答 / 事件) */
export class ChildTransport implements ServeTransport {
  private readonly conns = new Map<ConnId, ChildConn>();
  /**
   * 进程集合独立于连接:子进程关掉 stdout(或写端失败)只是协议断了,进程可能还在跑——
   * 只有真正 exit(或根本没起来)才移除,close() 按这张表清理,不会漏掉"断了线但还活着"的进程
   */
  private readonly procs = new Map<ConnId, ChildConn>();
  private connectCb: ((conn: ConnId) => void) | null = null;
  private messageCb: ((conn: ConnId, text: string) => void) | null = null;
  private closeCb: ((conn: ConnId, reason: ConnCloseReason) => void) | null = null;

  constructor(private readonly limits: { maxLineBytes: number; maxOutputBytes: number }) {}

  onConnect(cb: (conn: ConnId) => void): void { this.connectCb = cb; }
  onMessage(cb: (conn: ConnId, text: string) => void): void { this.messageCb = cb; }
  onClose(cb: (conn: ConnId, reason: ConnCloseReason) => void): void { this.closeCb = cb; }

  get connections(): number { return this.conns.size; }

  add(conn: ConnId, child: ChildProcess): void {
    if (!child.stdin || !child.stdout) throw new Error('modal program needs piped stdin / stdout');
    const writer = new NdjsonWriter(child.stdin, this.limits.maxOutputBytes);
    const entry: ChildConn = { child, writer, closed: false };
    const splitter = new LineSplitter(
      this.limits.maxLineBytes,
      (line) => this.messageCb?.(conn, line),
      (bytes) => writer.write({ type: 'response', id: null, ok: false, error: { type: 'protocol', message: `request exceeds the per-line limit of ${this.limits.maxLineBytes} bytes (${bytes} bytes discarded)` } }),
    );
    const drop = (reason: ConnCloseReason): void => {
      if (entry.closed) return;
      entry.closed = true;
      this.conns.delete(conn);
      this.closeCb?.(conn, reason);
    };
    writer.onFailure = () => drop('error');
    child.stdout.on('data', (chunk: Buffer | string) => splitter.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk));
    child.stdout.once('end', () => { splitter.end(); drop('end'); });
    child.once('exit', () => { this.procs.delete(conn); drop('end'); });
    child.once('error', () => { if (child.pid === undefined) this.procs.delete(conn); drop('error'); }); // 没起来:不会有 exit
    this.procs.set(conn, entry);
    this.conns.set(conn, entry);
    this.connectCb?.(conn);
  }

  send(conn: ConnId, record: ServeRecord): void {
    const c = this.conns.get(conn);
    if (c && !c.closed) c.writer.write(record);
  }

  async close(final?: ServeRecord): Promise<void> {
    await Promise.all([...this.procs.values()].map(async (c) => {
      if (hasExited(c.child)) return;
      const exited = new Promise<void>((resolve) => c.child.once('exit', () => resolve()));
      const wait = (ms: number): Promise<void> => new Promise((resolve) => { const t = setTimeout(resolve, ms); void exited.then(() => { clearTimeout(t); resolve(); }); });
      // 子进程可能不读 stdin(管道写满,flush 永远不返回):flush 只在限时内等,不能挡住后面的强制终止
      if (!c.closed) {
        if (final) c.writer.write(final);
        await Promise.race([c.writer.flush().catch(() => undefined), wait(CLOSE_FLUSH_MS)]);
      }
      // NdjsonWriter.end() 只是标记"正常结束";EOF 要关流本身才发得出去(评审 P2)。协议已断的程序 stdin 可能还开着,同样关
      c.writer.end();
      const stdin = c.child.stdin;
      if (stdin && !stdin.destroyed) {
        stdin.once('error', () => undefined); // 对端已关:EPIPE 不算事
        stdin.end();
      }
      await wait(CLOSE_EOF_MS); // 程序退出即提前返回
      if (hasExited(c.child)) return;
      c.child.kill('SIGTERM');
      await wait(CLOSE_KILL_MS);
      if (!hasExited(c.child)) {
        c.child.kill('SIGKILL');
        await exited;
      }
    }));
  }
}

export interface ModalProgramsOptions {
  session: AtomixSession;
  cwd: string;
  version: string;
  programs: ModalProgramSpec[];
  ui: ServeUi;
  /** 程序退出(code 为 null = 被信号结束 / 起不来);stderrTail 给诊断用 */
  onExit?: (name: string, code: number | null, stderrTail: string) => void;
  /** 测试注入 */
  spawnProgram?: (spec: ModalProgramSpec) => ChildProcess;
}

export interface ModalPrograms {
  readonly running: string[];
  /** 把一条程序声明的斜杠命令交给该程序;程序不在运行 → false */
  command(program: string, command: string, args: string): boolean;
  close(): Promise<void>;
}

export function startModalPrograms(opts: ModalProgramsOptions): ModalPrograms {
  const limits = DEFAULT_SERVE_LIMITS;
  const transport = new ChildTransport(limits);
  const server = new ServeServer({
    open: () => Promise.reject(new Error('a TUI-hosted program uses the TUI session; find it with session.list')),
    listHistory: listSessions,
    listHarnesses,
    defaultCwd: opts.cwd,
    version: opts.version,
    isDirectory: (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } },
    ui: opts.ui,
  }, transport, limits, { connectionRole: 'client' });
  server.adopt(opts.session);

  const running = new Set<string>();
  let closing = false;
  for (const spec of opts.programs) {
    let child: ChildProcess;
    try {
      child = opts.spawnProgram ? opts.spawnProgram(spec) : spawn(spec.command[0], spec.command.slice(1), {
        cwd: opts.cwd,
        shell: false,
        stdio: ['pipe', 'pipe', 'pipe'], // stderr 也接管:不能写进 ink 的终端
        env: {
          ...process.env, ATOMIX_MODAL_HOST: 'tui',
          ...(spec.config ? { [MODAL_CONFIG_ENV]: JSON.stringify(spec.config) } : {}),
          ...(spec.commands?.length ? { [MODAL_COMMANDS_ENV]: JSON.stringify(spec.commands.map((c) => c.name)) } : {}),
        },
      });
    } catch (e) {
      opts.onExit?.(spec.name, null, e instanceof Error ? e.message : String(e));
      continue;
    }
    let tail = '';
    child.stderr?.on('data', (c: Buffer | string) => { tail = (tail + c.toString()).slice(-STDERR_TAIL_CHARS); });
    child.once('error', (e) => { tail = (tail + e.message).slice(-STDERR_TAIL_CHARS); });
    const finished = (code: number | null): void => {
      if (!running.delete(spec.name) || closing) return;
      opts.onExit?.(spec.name, code, tail.trim());
    };
    child.once('exit', (code) => finished(code));
    child.once('error', () => finished(null));
    running.add(spec.name);
    transport.add(`program:${spec.name}`, child);
  }

  return {
    get running() { return [...running]; },
    command: (program, command, args) => running.has(program) && server.uiCommand(`program:${program}`, command, args),
    async close(): Promise<void> {
      if (closing) return;
      closing = true;
      // 在途请求(如 llm.quick)结算不了也不能挡住退出:限时等,之后照常结束子进程
      await Promise.race([server.shutdown(), new Promise<void>((r) => { setTimeout(r, SHUTDOWN_SETTLE_MS).unref?.(); })]);
      await transport.close({ type: 'server', status: 'shutdown', version: opts.version, pid: process.pid, cwd: opts.cwd });
    },
  };
}
