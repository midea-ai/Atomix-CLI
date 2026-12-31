/**
 * 【L3 休眠】docs/modality-extension-v1.md Part 0(r16):CLI 自动拉起插件进程的宿主。通用模态接入已改走 serve 协议
 * (session.modal / llm.quick,见 session-api-v1 §12),本文件与 rpc / registry / manifest / grants / extensionsCommand 目前不接线,
 * 等 marketplace 分发扩展有真实需求时再启用。
 *
 * ExtensionHost(docs/modality-extension-v1.md A3–A9):按清单 spawn 扩展进程(stdio NDJSON),hello → host.ready,
 * 单出站有序队列(seq 单调、超 1024 条视为对端卡死 → kill 重启),崩溃重启退避,shutdown 分级;
 * 把扩展的请求分发给宿主动作(HostActions,由 App/bridge 实现),能力位执行前重读 grants。
 *
 * 宿主是确定性控制面:扩展只能请求,所有落地都走现有语义(提交 = 键盘同一入口、中断 = interruptSession、权限 = 登记表)。
 */
import { spawn, type ChildProcess } from 'child_process';
import { appendStorageLog, checkedDirectory } from '../storageFiles';
import * as path from 'path';
import { LineSplitter } from '../serveTransport';
import { readConfig, writeConfig } from '../appConfig';
import type { Tone } from '../notice';
import type { CliMessageKey } from '../i18n';
import type { Translator } from 'atomix-core';
import type { StreamEvent } from '../sessionTypes';
import { RpcEndpoint, RpcError, DEFAULT_LIMITS, type RpcLimits, type RpcRequest, type RpcNotification, type RequestContext } from './rpc';
import { GrantsStore, type Capability } from './grants';
import { extensionsRoot, type ExtensionManifest } from './manifest';
import { ExtensionRegistry, parseExtensionCommands, type ExtensionCommand } from './registry';
import type { TurnStartEvent, TurnEndEvent, TurnSnapshot } from '../turnTracker';
import type { InteractionResolved, PendingInteraction } from './interactions';

export const PROTOCOL_VERSION = 1;
export const MAX_LINE_BYTES = 1 << 20;
export const MAX_OUTBOUND_QUEUE = 1024;
export const HELLO_TIMEOUT_MS = 10_000;
export const SHUTDOWN_GRACE_MS = 2_000;
export const MAX_RESTARTS = 3;
/** 扩展→宿主的请求超时(扩展侧计时);宿主据此推导准备阶段截止 */
export const EXT_REQUEST_TIMEOUT_MS = 5_000;

export const HOST_CAPABILITIES = ['input.submit', 'input.draft', 'session.interrupt', 'session.permit', 'llm.quick', 'config.set', 'ext.status', 'ui.notice', 'log'] as const;

export type ExtState = 'starting' | 'running' | 'failed' | 'stopped';

export interface SubmitReceipt {
  handled: 'agent' | 'command' | 'shell' | 'refused';
  queued?: boolean;
  turn: number;
  reason?: string;
}

export interface SubmitRequest {
  ext: string;
  text?: string;
  draft?: boolean;
  expectedTurn?: number;
  /** 请求到达时刻(准备阶段截止从它算) */
  arrivedAt: number;
}

export interface DraftRequest { ext: string; text: string; mode: 'replace' | 'append' }
export interface InterruptRequest { ext: string; session: string; expectedTurn: number }
export interface InterruptResult { interrupted: boolean; turn: number; reason?: 'stale' | 'idle' }
export interface PermitRequest { ext: string; requestId: string; decision: 'allow' | 'deny' }
export interface QuickRequest { ext: string; system: string; prompt: string; maxTokens?: number }

export interface HostSnapshotBase extends TurnSnapshot {
  session: string;
  pendingInteractions: PendingInteraction[];
  permissionMode: string;
  model: string;
}

export type ExtEvent = StreamEvent | TurnStartEvent | TurnEndEvent;

/** 宿主动作:由 TUI(App + bridge)实现;抛 RpcError 表示按协议拒绝 */
export interface HostActions {
  submit(req: SubmitRequest, signal: AbortSignal): Promise<SubmitReceipt>;
  draft(req: DraftRequest): { draft: string };
  interrupt(req: InterruptRequest): InterruptResult;
  permit(req: PermitRequest): void;
  quick(req: QuickRequest, signal: AbortSignal): Promise<string>;
  snapshot(): HostSnapshotBase;
  /** 内建 + core 系统 + 自定义命令(小写,含斜杠):扩展不得同名 */
  reservedCommands(): ReadonlySet<string>;
  notice(text: string, tone: Tone): void;
  onStatusChange(segments: string[]): void;
  onCommandsChange(): void;
  log(level: string, text: string): void;
}

export interface HostEnv {
  cwd: string;
  locale: string;
  tr: Translator<CliMessageKey>;
  grants: GrantsStore;
  /** 测试注入:替代 spawn */
  spawn?: (m: ExtensionManifest) => ChildProcess;
  /** 宿主日志落盘(缺省 ~/.atomix/extensions/host.log);不上屏 */
  logFile?: string | null;
  now?: () => number;
}

export interface ExtensionInfo {
  name: string;
  extId: string;
  state: ExtState;
  version: string | null;
  declared: Capability[];
  granted: Capability[];
  commands: string[];
  status: string | null;
  lastError: string | null;
  restarts: number;
}

interface Runtime {
  manifest: ExtensionManifest;
  state: ExtState;
  proc: ChildProcess | null;
  rpc: RpcEndpoint | null;
  seq: number;
  ready: boolean;
  subscribe: Set<string>;
  version: string | null;
  outQueue: string[];
  writing: boolean;
  restarts: number;
  restartTimer: ReturnType<typeof setTimeout> | null;
  quickInflight: Set<AbortController>;
  stopping: boolean;
  lastError: string | null;
  /** 本次进程的代际:旧进程迟到的 exit / 数据不影响新进程 */
  gen: number;
}

const VALID_TONES: ReadonlySet<string> = new Set(['info', 'warn', 'error', 'success']);

export function parseLimits(raw: unknown): RpcLimits {
  const o = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const pick = (k: keyof RpcLimits): number => (typeof o[k] === 'number' && (o[k] as number) > 0 ? Math.round(o[k] as number) : DEFAULT_LIMITS[k]);
  return { input: pick('input'), quick: pick('quick'), control: pick('control'), other: pick('other') };
}

export class ExtensionHost {
  private readonly runtimes = new Map<string, Runtime>();
  readonly registry = new ExtensionRegistry();
  private actions: HostActions | null = null;
  private stopped = false;
  private readonly now: () => number;

  constructor(private readonly env: HostEnv, manifests: ExtensionManifest[]) {
    this.now = env.now ?? Date.now;
    for (const m of manifests) {
      this.runtimes.set(m.name, {
        manifest: m,
        state: 'stopped',
        proc: null,
        rpc: null,
        seq: 0,
        ready: false,
        subscribe: new Set(),
        version: null,
        outQueue: [],
        writing: false,
        restarts: 0,
        restartTimer: null,
        quickInflight: new Set(),
        stopping: false,
        lastError: null,
        gen: 0,
      });
    }
    env.grants.onChange = (extId, _granted) => this.onGrantsChanged(extId);
  }

  /** TUI 挂载后绑定动作;之前到达的请求一律 unavailable */
  bind(actions: HostActions): void {
    this.actions = actions;
  }

  get size(): number {
    return this.runtimes.size;
  }

  names(): string[] {
    return [...this.runtimes.keys()];
  }

  /** 启动全部扩展:先对齐 grants(新增能力 notice 一次),再 spawn */
  start(): void {
    for (const rt of this.runtimes.values()) {
      const added = this.env.grants.reconcile(rt.manifest.extId, rt.manifest.capabilities);
      if (added.length) this.notice(this.env.tr('cli.ext.newCapabilities', { name: rt.manifest.name, caps: added.join(', ') }), 'warn');
      this.launch(rt);
    }
  }

  info(): ExtensionInfo[] {
    return [...this.runtimes.values()].map((rt) => ({
      name: rt.manifest.name,
      extId: rt.manifest.extId,
      state: rt.state,
      version: rt.version,
      declared: rt.manifest.capabilities,
      granted: this.effective(rt),
      commands: this.registry.list().filter((c) => c.ext === rt.manifest.name).map((c) => c.name),
      status: this.registry.statusOf(rt.manifest.name),
      lastError: rt.lastError,
      restarts: rt.restarts,
    }));
  }

  has(name: string): boolean {
    return this.runtimes.has(name);
  }

  manifest(name: string): ExtensionManifest | undefined {
    return this.runtimes.get(name)?.manifest;
  }

  // ===== 命令 / 状态 =====

  commands(): ExtensionCommand[] {
    return this.registry.list();
  }

  findCommand(name: string): ExtensionCommand | undefined {
    return this.registry.find(name);
  }

  /** 用户敲了扩展命令 → 请求扩展执行;响应 { text?, tone? } */
  async runCommand(name: string, args: string[]): Promise<{ text: string; tone: Tone }> {
    const cmd = this.registry.find(name);
    if (!cmd) throw new RpcError('not_found', `unknown extension command ${name}`);
    const rt = this.runtimes.get(cmd.ext);
    if (!rt || !rt.rpc || !rt.ready) throw new RpcError('unavailable', `extension ${cmd.ext} is not running`);
    const r = (await rt.rpc.request<{ text?: unknown; tone?: unknown }>('command', { name: cmd.name, args }, cmd.timeoutMs)) ?? {};
    const tone = typeof r.tone === 'string' && VALID_TONES.has(r.tone) ? (r.tone as Tone) : 'info';
    return { text: typeof r.text === 'string' ? r.text : '', tone };
  }

  statusSegments(): string[] {
    return this.registry.statusSegments();
  }

  // ===== 有序流(每扩展一个 seq;订阅过滤只作用于 event.type)——同时实现 bridge 的 BridgeExtSink =====

  event(e: ExtEvent, turn: number): void {
    this.emitEvent(e, turn);
  }

  interactionResolved(e: InteractionResolved): void {
    this.emitInteractionResolved(e);
  }

  sessionChanged(previousSession: string, reason: 'resume' | 'clear'): void {
    this.emitSessionChanged(previousSession, reason);
  }

  emitEvent(event: ExtEvent, turn: number): void {
    for (const rt of this.runtimes.values()) {
      if (!rt.ready || !rt.subscribe.has(event.type)) continue;
      this.sendState(rt, 'event', { turn, event });
    }
  }

  emitInteractionResolved(e: InteractionResolved): void {
    const sub = `${e.kind}_request`;
    for (const rt of this.runtimes.values()) {
      if (!rt.ready || !rt.subscribe.has(sub)) continue;
      this.sendState(rt, 'interaction_resolved', { requestId: e.requestId, by: e.by, ...(e.reason ? { reason: e.reason } : {}) });
    }
  }

  /** 会话身份变更:在途 llm.quick 全部 abort,再发带完整新快照的 session_changed */
  emitSessionChanged(previousSession: string, reason: 'resume' | 'clear'): void {
    for (const rt of this.runtimes.values()) {
      this.abortQuick(rt);
      if (!rt.ready) continue;
      this.sendState(rt, 'session_changed', { snapshot: this.snapshotFor(rt), previousSession, reason });
    }
  }

  emitActivity(kind: 'key' | 'submit'): void {
    for (const rt of this.runtimes.values()) if (rt.ready) this.sendState(rt, 'input.activity', { kind });
  }

  emitKey(chord: string): void {
    for (const ext of this.registry.extensionsForKey(chord)) {
      const rt = this.runtimes.get(ext);
      if (rt?.ready) this.sendState(rt, 'key', { chord });
    }
  }

  private sendState(rt: Runtime, type: string, fields: Record<string, unknown>): void {
    rt.seq += 1;
    this.write(rt, { type, seq: rt.seq, ...fields });
  }

  private snapshotFor(rt: Runtime): Record<string, unknown> {
    const base = this.actions?.snapshot() ?? { session: '', processing: false, turn: 0, currentTurn: null, lastTurn: null, pendingInteractions: [], permissionMode: '', model: '' };
    return { seq: rt.seq, granted: this.effective(rt), ...base };
  }

  // ===== 生命周期 =====

  private launch(rt: Runtime): void {
    if (this.stopped) return;
    rt.gen += 1;
    const gen = rt.gen;
    rt.state = 'starting';
    rt.stopping = false;
    rt.ready = false;
    rt.seq = 0; // 新进程以新快照为基线,seq 从头计
    rt.subscribe = new Set();
    rt.outQueue = [];
    rt.writing = false;
    rt.lastError = null;
    let proc: ChildProcess;
    try {
      proc = this.env.spawn
        ? this.env.spawn(rt.manifest)
        : spawn(rt.manifest.command, rt.manifest.args, {
            cwd: rt.manifest.root,
            env: { ...process.env, ...rt.manifest.env, ATOMIX_PLUGIN_ROOT: rt.manifest.root, ATOMIX_EXTENSION_DATA_DIR: rt.manifest.dataDir },
            stdio: ['pipe', 'pipe', 'inherit'],
          });
    } catch (e) {
      this.fail(rt, e instanceof Error ? e.message : String(e));
      return;
    }
    rt.proc = proc;
    const rpc = new RpcEndpoint({
      write: (msg) => this.write(rt, msg),
      idPrefix: 'h',
      limits: parseLimits(this.extConfig(rt.manifest.name).limits),
      onRequest: (req, ctx) => this.handleRequest(rt, req, ctx),
      onNotify: (msg) => this.handleNotify(rt, msg),
      onRateExceeded: (cat) => this.notice(this.env.tr('cli.ext.rateExceeded', { name: rt.manifest.name, category: cat }), 'warn'),
    });
    rt.rpc = rpc;
    const splitter = new LineSplitter(
      MAX_LINE_BYTES,
      (line) => {
        if (rt.gen !== gen || !line.trim()) return;
        let msg: unknown;
        try {
          msg = JSON.parse(line);
        } catch {
          this.log(rt, 'warn', `dropped non-JSON line from ${rt.manifest.name}`);
          return;
        }
        rpc.receive(msg);
      },
      (bytes) => this.log(rt, 'warn', `dropped oversized line (${bytes} bytes) from ${rt.manifest.name}`),
    );
    proc.stdout?.on('data', (chunk: Buffer | string) => splitter.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk));
    proc.stdin?.on('error', () => {
      /* 对端已关读端:exit 路径统一收尾 */
    });
    proc.on('error', (e) => {
      if (rt.gen !== gen) return;
      this.onExit(rt, gen, null, e.message);
    });
    proc.on('exit', (code, signal) => {
      if (rt.gen !== gen) return;
      this.onExit(rt, gen, code, signal ? `signal ${signal}` : null);
    });

    const cfg = this.extConfig(rt.manifest.name);
    const { limits: _l, ...extCfg } = cfg;
    rpc
      .request<Record<string, unknown>>('host.hello', {
        protocol: PROTOCOL_VERSION,
        host: 'tui',
        hostCapabilities: [...HOST_CAPABILITIES],
        granted: this.effective(rt),
        locale: this.env.locale,
        cwd: this.env.cwd,
        config: extCfg,
        dataDir: rt.manifest.dataDir,
        limits: parseLimits(cfg.limits),
      }, HELLO_TIMEOUT_MS)
      .then(
        (res) => {
          if (rt.gen !== gen || rt.stopping) return;
          this.onHello(rt, res ?? {});
        },
        (e: RpcError) => {
          if (rt.gen !== gen || rt.stopping) return;
          this.notice(this.env.tr('cli.ext.helloFailed', { name: rt.manifest.name, error: e.message }), 'warn');
          rt.lastError = e.message;
          this.kill(rt, 'hello_failed');
        },
      );
  }

  /** hello 响应 → 登记订阅 / 命令 / 按键 / 初始状态,同一同步段内取快照发 host.ready */
  private onHello(rt: Runtime, res: Record<string, unknown>): void {
    const name = rt.manifest.name;
    if (typeof res.name === 'string' && res.name !== name) this.log(rt, 'warn', `extension ${name} reported a different name ${res.name}; manifest name wins`);
    rt.version = typeof res.version === 'string' ? res.version : null;
    rt.subscribe = new Set(Array.isArray(res.subscribe) ? res.subscribe.filter((s): s is string => typeof s === 'string') : []);
    const { commands, rejected } = parseExtensionCommands(res.commands, name);
    for (const r of rejected) this.notice(this.env.tr('cli.ext.commandRejected', { name, cmd: r }), 'warn');
    const skipped = this.registry.registerCommands(name, commands, this.actions?.reservedCommands() ?? new Set());
    for (const s of skipped) this.notice(this.env.tr('cli.ext.commandConflict', { name, cmd: s }), 'warn');
    this.registry.setKeys(name, Array.isArray(res.keys) ? res.keys.filter((k): k is string => typeof k === 'string') : []);
    if (typeof res.status === 'string' && this.effective(rt).includes('status')) {
      if (this.registry.setStatus(name, res.status)) this.actions?.onStatusChange(this.registry.statusSegments());
    }
    rt.state = 'running';
    rt.ready = true;
    this.write(rt, { type: 'host.ready', snapshot: this.snapshotFor(rt) });
    this.actions?.onCommandsChange();
  }

  private onExit(rt: Runtime, gen: number, code: number | null, error: string | null): void {
    if (rt.gen !== gen) return;
    const wasRunning = rt.state === 'running';
    rt.proc = null;
    rt.ready = false;
    rt.rpc?.close('exited');
    rt.rpc = null;
    this.abortQuick(rt);
    const hadStatus = this.registry.statusSegments().length;
    this.registry.unregister(rt.manifest.name);
    if (hadStatus !== this.registry.statusSegments().length) this.actions?.onStatusChange(this.registry.statusSegments());
    this.actions?.onCommandsChange();
    if (rt.stopping || this.stopped) {
      rt.state = 'stopped';
      return;
    }
    const why = error ?? (code === null ? 'exited' : `exit code ${code}`);
    rt.lastError = why;
    if (rt.restarts >= MAX_RESTARTS) {
      this.fail(rt, why);
      return;
    }
    const delay = Math.min(8000, 1000 * 2 ** rt.restarts);
    rt.restarts += 1;
    rt.state = 'starting';
    if (wasRunning) this.notice(this.env.tr('cli.ext.crashedRestart', { name: rt.manifest.name, why, sec: delay / 1000 }), 'warn');
    rt.restartTimer = setTimeout(() => {
      rt.restartTimer = null;
      this.launch(rt);
    }, delay);
  }

  private fail(rt: Runtime, why: string): void {
    rt.state = 'failed';
    rt.lastError = why;
    this.notice(this.env.tr('cli.ext.failed', { name: rt.manifest.name, why }), 'error');
  }

  /** 立即杀(队列溢出 / hello 失败);exit 路径决定是否重启 */
  private kill(rt: Runtime, why: string): void {
    this.log(rt, 'warn', `killing extension ${rt.manifest.name}: ${why}`);
    rt.lastError = why;
    rt.proc?.kill('SIGKILL');
  }

  /** 优雅停止一个扩展:host.shutdown → 2 s SIGTERM → 2 s SIGKILL;不重启 */
  stop(name: string, reason: string): Promise<void> {
    const rt = this.runtimes.get(name);
    if (!rt) return Promise.resolve();
    return this.shutdownRuntime(rt, reason);
  }

  private shutdownRuntime(rt: Runtime, reason: string): Promise<void> {
    rt.stopping = true;
    if (rt.restartTimer) {
      clearTimeout(rt.restartTimer);
      rt.restartTimer = null;
    }
    const proc = rt.proc;
    if (!proc) {
      rt.state = 'stopped';
      return Promise.resolve();
    }
    this.write(rt, { type: 'host.shutdown', reason });
    rt.rpc?.close('cancelled');
    this.abortQuick(rt);
    return new Promise<void>((resolve) => {
      let done = false;
      const finish = (): void => {
        if (done) return;
        done = true;
        clearTimeout(t1);
        clearTimeout(t2);
        resolve();
      };
      proc.once('exit', finish);
      const t1 = setTimeout(() => proc.kill('SIGTERM'), SHUTDOWN_GRACE_MS);
      const t2 = setTimeout(() => {
        proc.kill('SIGKILL');
        setTimeout(finish, 200);
      }, SHUTDOWN_GRACE_MS * 2);
    });
  }

  async restart(name: string): Promise<boolean> {
    const rt = this.runtimes.get(name);
    if (!rt) return false;
    await this.shutdownRuntime(rt, 'restart');
    rt.restarts = 0;
    this.launch(rt);
    return true;
  }

  /** 宿主退出:全部扩展 shutdown */
  async stopAll(reason: string): Promise<void> {
    this.stopped = true;
    await Promise.all([...this.runtimes.values()].map((rt) => this.shutdownRuntime(rt, reason)));
  }

  // ===== 出站队列 =====

  private write(rt: Runtime, msg: Record<string, unknown>): void {
    const proc = rt.proc;
    if (!proc?.stdin || proc.stdin.destroyed) return;
    if (rt.outQueue.length >= MAX_OUTBOUND_QUEUE) {
      this.notice(this.env.tr('cli.ext.queueOverflow', { name: rt.manifest.name }), 'warn');
      this.kill(rt, 'outbound queue overflow');
      return;
    }
    rt.outQueue.push(JSON.stringify(msg) + '\n');
    this.pumpWrite(rt);
  }

  private pumpWrite(rt: Runtime): void {
    if (rt.writing) return;
    const proc = rt.proc;
    const stdin = proc?.stdin;
    if (!stdin) return;
    rt.writing = true;
    const gen = rt.gen;
    const next = (): void => {
      if (rt.gen !== gen || !rt.proc?.stdin || rt.proc.stdin.destroyed) {
        rt.writing = false;
        return;
      }
      const line = rt.outQueue.shift();
      if (line === undefined) {
        rt.writing = false;
        return;
      }
      try {
        rt.proc.stdin.write(line, () => next());
      } catch {
        rt.writing = false;
      }
    };
    next();
  }

  // ===== 能力 / 授权 =====

  private effective(rt: Runtime): Capability[] {
    return this.env.grants.effective(rt.manifest.extId, rt.manifest.capabilities);
  }

  private require(rt: Runtime, cap: Capability): void {
    if (!this.effective(rt).includes(cap)) throw new RpcError('forbidden', `capability ${cap} is not granted to extension ${rt.manifest.name}`);
  }

  private onGrantsChanged(extId: string): void {
    for (const rt of this.runtimes.values()) {
      if (rt.manifest.extId !== extId) continue;
      const granted = this.effective(rt);
      if (!granted.includes('quick')) this.abortQuick(rt);
      if (!granted.includes('status') && this.registry.setStatus(rt.manifest.name, null)) this.actions?.onStatusChange(this.registry.statusSegments());
      if (rt.ready) this.sendState(rt, 'host.grants', { granted });
    }
  }

  private abortQuick(rt: Runtime): void {
    for (const ac of rt.quickInflight) ac.abort();
    rt.quickInflight.clear();
  }

  private extConfig(name: string): Record<string, unknown> {
    const all = (readConfig() as { extensions?: Record<string, unknown> }).extensions;
    const c = all?.[name];
    return c && typeof c === 'object' && !Array.isArray(c) ? (c as Record<string, unknown>) : {};
  }

  // ===== 扩展 → 宿主 =====

  private async handleRequest(rt: Runtime, req: RpcRequest, ctx: RequestContext): Promise<unknown> {
    const actions = this.actions;
    if (!actions) throw new RpcError('unavailable', 'host is not ready yet');
    switch (req.type) {
      case 'input.submit': {
        this.require(rt, 'input');
        const text = req.text;
        const draft = req.draft;
        if ((typeof text !== 'string' || !text.trim()) && draft !== true) throw new RpcError('args', 'input.submit needs a non-empty "text" or "draft:true"');
        if (typeof text === 'string' && draft === true) throw new RpcError('args', 'input.submit takes either "text" or "draft:true", not both');
        if (req.expectedTurn !== undefined && typeof req.expectedTurn !== 'number') throw new RpcError('args', '"expectedTurn" must be a number');
        return actions.submit({ ext: rt.manifest.name, text: typeof text === 'string' ? text : undefined, draft: draft === true, expectedTurn: req.expectedTurn as number | undefined, arrivedAt: this.now() }, ctx.signal);
      }
      case 'input.draft': {
        this.require(rt, 'draft');
        if (typeof req.text !== 'string') throw new RpcError('args', 'input.draft needs "text"');
        const mode = req.mode ?? 'replace';
        if (mode !== 'replace' && mode !== 'append') throw new RpcError('args', '"mode" must be replace | append');
        return actions.draft({ ext: rt.manifest.name, text: req.text, mode });
      }
      case 'session.interrupt': {
        this.require(rt, 'interrupt');
        if (typeof req.session !== 'string' || typeof req.expectedTurn !== 'number') throw new RpcError('args', 'session.interrupt needs "session" and "expectedTurn"');
        return actions.interrupt({ ext: rt.manifest.name, session: req.session, expectedTurn: req.expectedTurn });
      }
      case 'session.permit': {
        this.require(rt, 'permit');
        if (typeof req.requestId !== 'string') throw new RpcError('args', 'session.permit needs "requestId"');
        if (req.decision !== 'allow' && req.decision !== 'deny') throw new RpcError('args', '"decision" must be allow | deny');
        actions.permit({ ext: rt.manifest.name, requestId: req.requestId, decision: req.decision });
        return { requestId: req.requestId, decision: req.decision };
      }
      case 'llm.quick': {
        this.require(rt, 'quick');
        if (typeof req.prompt !== 'string' || !req.prompt) throw new RpcError('args', 'llm.quick needs "prompt"');
        const ac = new AbortController();
        const onCancel = (): void => ac.abort();
        ctx.signal.addEventListener('abort', onCancel, { once: true });
        rt.quickInflight.add(ac);
        try {
          const text = await actions.quick({ ext: rt.manifest.name, system: typeof req.system === 'string' ? req.system : '', prompt: req.prompt, maxTokens: typeof req.maxTokens === 'number' ? req.maxTokens : undefined }, ac.signal);
          if (ac.signal.aborted) throw new RpcError('cancelled', 'llm.quick cancelled');
          return { text };
        } catch (e) {
          if (e instanceof RpcError) throw e;
          if (ac.signal.aborted) throw new RpcError('cancelled', 'llm.quick cancelled');
          throw new RpcError('failed', e instanceof Error ? e.message : String(e), 'quick');
        } finally {
          rt.quickInflight.delete(ac);
          ctx.signal.removeEventListener('abort', onCancel);
        }
      }
      case 'config.set': {
        if (!req.patch || typeof req.patch !== 'object' || Array.isArray(req.patch)) throw new RpcError('args', 'config.set needs an object "patch"');
        const all = (readConfig() as { extensions?: Record<string, unknown> }).extensions ?? {};
        const cur = this.extConfig(rt.manifest.name);
        const merged = { ...cur, ...(req.patch as Record<string, unknown>) };
        writeConfig({ extensions: { ...all, [rt.manifest.name]: merged } });
        const { limits: _l, ...visible } = merged;
        return { config: visible };
      }
      default:
        throw new RpcError('args', `unknown request type ${req.type}`);
    }
  }

  private handleNotify(rt: Runtime, msg: RpcNotification): void {
    switch (msg.type) {
      case 'ext.status': {
        if (!this.effective(rt).includes('status')) return; // 未授权静默忽略
        const text = msg.text === null ? null : typeof msg.text === 'string' ? msg.text : null;
        if (this.registry.setStatus(rt.manifest.name, text)) this.actions?.onStatusChange(this.registry.statusSegments());
        return;
      }
      case 'ui.notice': {
        if (typeof msg.text !== 'string' || !msg.text) return;
        const tone = typeof msg.tone === 'string' && VALID_TONES.has(msg.tone) ? (msg.tone as Tone) : 'info';
        this.notice(this.env.tr('cli.ext.noticePrefix', { name: rt.manifest.name, text: msg.text }), tone);
        return;
      }
      case 'log':
        this.log(rt, typeof msg.level === 'string' ? msg.level : 'info', typeof msg.text === 'string' ? msg.text : JSON.stringify(msg));
        return;
      default:
        this.log(rt, 'warn', `unknown notification ${msg.type} from ${rt.manifest.name}`);
    }
  }

  private notice(text: string, tone: Tone): void {
    this.actions?.notice(text, tone);
  }

  /** 追加一行宿主日志(扩展 `log` 通知、宿主自己的告警);失败静默 */
  appendLog(level: string, text: string): void {
    const file = this.env.logFile === undefined ? path.join(extensionsRoot(), 'host.log') : this.env.logFile;
    if (!file) return;
    try {
      const root = this.env.logFile ? checkedDirectory(path.dirname(file)) : undefined;
      appendStorageLog(file, `${new Date().toISOString()} [${level}] ${text}\n`, root);
    } catch {
      // 日志写不进去不影响主对话
    }
  }

  private log(rt: Runtime, level: string, text: string): void {
    this.appendLog(level, `[ext:${rt.manifest.name}] ${text}`);
  }
}
