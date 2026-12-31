/**
 * `atomix serve`:常驻进程,一个进程托管多个会话(docs/session-api-v1.md §6 S3、§9 S4)。
 *
 * 传输二选一(同一进程不同时开两条入口):
 *   缺省 stdio NDJSON:stdin 每行一个请求(ServeRequest),stdout 每行一条记录(ServeRecord);
 *   `--listen host:port` WebSocket:每个文本帧一条请求 / 一条记录,stdout 只写 ready / shutdown 两条 server 记录。
 * 协议内容两种传输完全一致(ServeServer 只认 ServeTransport,见 serveTransport.ts / serveWs.ts):
 *   { type:'server', status:'ready' }                    每个连接建立后的第一条
 *   { type:'response', id, ok, result | error }           每个请求恰好一条,id 原样带回,回发起请求的连接
 *   { type:'event', session, event }                      会话事件流(event 沿用 stream-json 的 StreamEvent 形状),只推给持有者
 * 请求并发处理:不同会话并行;同一会话的 send / close 按到达顺序串行(Entry.chain),带 sessionId 的 open
 * 在途时同 id 的请求先等它——客户端可以把一批请求不等响应一次性写进管道。interrupt 不排队,用来插队打断;
 * close 缺省等前面的 send 跑完,force 则先中止再关。
 *
 * 会话归属(ws 多连接,S4c):open 成功的连接是持有者,事件只推给它;其他连接对该会话 send / interrupt / close
 * 一律 forbidden。持有者断线后会话进入无主态,进行中的 send 跑完、事件缓冲(上限 maxOutputBytes/4,超限丢最早的),
 * detachTtlMs 内可由任一连接 session.attach 接管(按序回放缓冲;丢过的先报一条 dropped 事件),到期 force close。
 * stdio 只有一个连接,恒为持有者,与 S3 行为一字不差。
 *
 * 关闭:stdio 下 stdin 结束 = 排空(等在途请求全部应答)后关闭全部会话 → 退出 0,`printf … | atomix serve` 可当批处理;
 * server.shutdown 请求(任一连接)/ SIGINT / SIGTERM = 立即关闭(进行中的 send 以 disposed 结算);
 * stdio 写失败(宿主关掉读端,EPIPE)/ 输出队列超限 = 立即关闭且退出码 1。ws 下连接断开只影响它持有的会话;
 * stdin 非 TTY 时 stdin 结束仍立即关闭(随宿主生死),`--detached` 关掉这一条;`--idle-exit` 无连接且无会话超时即退。
 *
 * 运行时输入不信任类型断言:params 必须是普通对象,布尔 / 数字严格按类型,cwd 规范化并要求是目录,
 * 在途 id 按连接去重,单条长度、活跃会话数、在途请求数有上限(超限 error.type='limit')。
 *
 * 会话键 = core 的 sessionId(client 传 sessionId 即用它,否则用 core 生成的),同一进程内同一 id 只能打开一次
 * （两个 core 写同一份历史文件会互相覆盖)。依赖经 ServeDeps 注入,测试用假 opener 驱动整套协议。
 *
 * 换 id(docs/session-api-v1.md §10):/clear 换新会话、宿主 /resume 切会话,会话层都发 session_switched,这里同步
 * 把会话重新登记到新键,旧键保留为别名(同一 Entry):还没看到 session_switched 事件的客户端用旧 id 继续 send /
 * interrupt / close 照常命中;事件记录与各响应里的 sessionId 从此都是新 id;session.list 只列新 id;
 * 旧 id 在本进程内不能再 open(conflict)。别名随会话关闭一起清除。
 */
import { randomUUID } from 'node:crypto';
import { t } from './i18n';
import { writeStorageFile } from './storageFiles';
import { errText } from './errText';
import { unsupportedInteractiveCommand } from './interactiveCommand';
import * as fs from 'fs';
import * as path from 'path';
import { openSession, validateSessionId, isQuestionAnswers } from './session';
import type { AtomixSession } from './session';
import { attachStreamEvents } from './streamEvents';
import { listSessions } from './resume';
import { listHarnesses } from './harness';
import { parsePermissionMode } from './permissionMode';
import { StdioTransport } from './serveTransport';
import type { ConnId, ConnCloseReason, ServeTransport } from './serveTransport';
import type {
  OpenSessionOptions, SessionEntry, ServeRequest, ServeRecord, ServeResponse, ServeResult, ServeSessionInfo,
  ServeEventRecord, ServeEvent, ServeListenInfo, PermissionDecision, PermissionRequestInfo,
  QuestionRequestInfo, QuestionAnswers, FormRequestInfo, FormAnswer, SessionLifecycleEvent,
} from './sessionTypes';

export { LineSplitter, NdjsonWriter, StdioTransport, STDIO_CONN } from './serveTransport';
export type { ServeTransport, ConnId, ConnCloseReason } from './serveTransport';

export interface ServeDeps {
  open: (opts: OpenSessionOptions) => Promise<AtomixSession>;
  listHistory: (cwd: string) => SessionEntry[];
  listHarnesses: () => string[];
  /** session.open 未给 cwd 时的缺省(已规范化的绝对路径) */
  defaultCwd: string;
  version: string;
  /** cwd 是否为目录(测试可放宽) */
  isDirectory: (p: string) => boolean;
  ui?: ServeUi;
}

/** TUI 托管模态程序时的界面动词(§12.6):headless serve 不提供,ui.* 一律 unsupported */
export interface ServeUi {
  /** 写输入框草稿;null = replace 时输入框非空(busy)。返回写入后的全文 */
  draft(text: string, mode: 'append' | 'replace'): string | null;
  /** 状态栏短文本;空串 = 清除 */
  status(text: string, ttlMs: number): void;
  /** 远端经 session.send / inject 送进来的文本:界面回显用 */
  remoteInput?(text: string): void;
}

/** ui.status 文本上限。TUI 把它整段显示在状态栏上方(可折行),300 字符在常见宽度下是三五行:够放一句完整的播报,又不至于把输入区顶出屏幕 */
export const UI_STATUS_MAX_CHARS = 300;
export const UI_STATUS_DEFAULT_TTL_MS = 5000;

export interface ServeLimits {
  /** 单条请求最大字节数:stdio 下切行器边读边计数,超过即丢弃到下一个换行(protocol);ws 下即单帧上限(超限 1009 断该连接) */
  maxLineBytes: number;
  /** 本进程活跃会话上限(open 超限 → limit) */
  maxSessions: number;
  /** 在途(尚未应答)请求上限(超限 → limit;控制面请求不受限) */
  maxPending: number;
  /** 输出队列字节上限:stdio 超限视同写端失败(立即关闭,退出码 1);ws 下按连接计,超限断该连接;无主会话事件缓冲上限取其 1/4 */
  maxOutputBytes: number;
  /** ws:持有者断线后会话保留时长,到期 force close;0 = 断线即关。stdio 不适用 */
  detachTtlMs: number;
  /** permissionPrompt:'ask' 下等持有者应答的时长,超时按 deny(§9.7);open 可按会话覆盖 */
  permitTimeoutMs: number;
}

/** llm.quick 每连接并发上限(§0.4):花的是用户额度,超出 busy */
export const QUICK_CONCURRENCY_PER_CONN = 2;

export const DEFAULT_SERVE_LIMITS: ServeLimits = {
  maxLineBytes: 1024 * 1024,
  maxSessions: 32,
  maxPending: 256,
  maxOutputBytes: 32 * 1024 * 1024,
  detachTtlMs: 60_000,
  permitTimeoutMs: 60_000,
};

type AskKind = 'permission' | 'question' | 'form';

/** ask 模式下一次在等持有者应答的交互(权限 / 提问 / 表单共用一张表、同一套超时 / 无主 / 轮次结束规则) */
interface PendingAsk {
  kind: AskKind;
  resolve: (v: unknown) => void;
  timer: NodeJS.Timeout;
}

/** 无人应答时各类交互的结局(fail-closed / 跳过) */
const ASK_FALLBACK: Record<AskKind, unknown> = {
  permission: 'deny' satisfies PermissionDecision,
  question: {} satisfies QuestionAnswers,
  form: { values: {}, submitted: false } satisfies FormAnswer,
};

interface Entry {
  /** 当前会话键(= core 实时 sessionId;/clear 后换新,旧键转为别名) */
  key: string;
  /** Divergence invalidates requests accepted for the parent, even if a later resume returns to its ID. */
  branchGeneration: number;
  session: AtomixSession;
  /** 进行中 + 排队中的 send 的中止器(session.interrupt 全部触发) */
  inflight: Set<AbortController>;
  /** 同一会话的 send / close 按到达顺序串行(close 等前面的 send 跑完;interrupt 不排队,用来插队打断) */
  chain: Promise<unknown>;
  detach: () => void;
  /** 持有者连接;null = 无主(持有者已断线,等 attach 或 TTL) */
  owner: ConnId | null;
  /** 无主期间缓冲的事件(有序) */
  buffer: ServeEventRecord[];
  bufferBytes: number;
  /** 缓冲超限丢掉的最早事件数(attach 时报告并清零) */
  dropped: number;
  ttl: NodeJS.Timeout | null;
  /** permissionPrompt:'ask':在等持有者应答的权限 / 提问 / 表单;null = refuse 模式 */
  permits: Map<string, PendingAsk> | null;
  /** 宿主自己的会话(TUI adopt 进来的):不设持有者——每个连接都能发请求、都收事件;客户端不能 close、关闭时不 dispose(生命周期归宿主) */
  pinned: boolean;
}

class ServeError extends Error {
  constructor(readonly type: string, message: string) {
    super(message);
  }
}

// ===== 运行时参数校验(NDJSON 是不可信输入,不靠 TS 类型)=====

function str(v: unknown, name: string): string {
  if (typeof v !== 'string' || !v) throw new ServeError('args', `parameter ${name} must be a non-empty string`);
  return v;
}
function optStr(v: unknown, name: string): string | undefined {
  return v === undefined ? undefined : str(v, name);
}
/** 只接受真正的 boolean:"false" 这种字符串转真值会把 force / hooks 误开 */
function optBool(v: unknown, name: string): boolean | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== 'boolean') throw new ServeError('args', `parameter ${name} must be a boolean`);
  return v;
}
/** 只接受有限正数:"Infinity" / NaN / 字符串一律拒绝(定时器语义不可控) */
function optPositiveNumber(v: unknown, name: string): number | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) throw new ServeError('args', `parameter ${name} must be a finite positive number`);
  return v;
}
function optNonNegativeInt(v: unknown, name: string): number | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) throw new ServeError('args', `parameter ${name} must be a non-negative integer`);
  return v;
}
function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
/** params 缺省视为 {};给了就必须是普通对象(数组 / 字符串 / null 都拒) */
function paramsOf(req: unknown): Record<string, unknown> {
  const p = (req as { params?: unknown }).params;
  if (p === undefined) return {};
  if (!isPlainObject(p)) throw new ServeError('args', 'params must be an object');
  return p;
}

/** 控制面请求:用来解除拥塞 / 诊断,不受在途上限约束(force 必须是真正的 true,字符串不算) */
function isControlRequest(raw: Record<string, unknown>): boolean {
  const op = raw.op;
  // 应答类(permit / answer / form)也是控制面:等应答的 send 本身占着额度,应答若被限流就只能等超时(评审 P1)
  // inject 也是控制面:它只在有进行中的 send(占着额度)时才有意义,被限流就永远插不进去
  // modal 也是控制面:到达即落盘入缓冲、立即应答,被限流只会让模态程序在长 send 期间白等
  if (op === 'ui.draft' || op === 'ui.status') return true; // 即时完成的小请求,不该被长 send 挡住
  if (op === 'server.shutdown' || op === 'server.ping' || op === 'session.interrupt' || op === 'session.inject' || op === 'session.modal' || op === 'session.permit' || op === 'session.answer' || op === 'session.form') return true;
  if (op === 'session.close') {
    const p = raw.params;
    return isPlainObject(p) && p.force === true;
  }
  return false;
}

export interface ServeServerOptions {
  /**
   * 连接断开策略。'host'(stdio):唯一连接就是宿主,'end' = 排空后关服务,'error' = 立即关服务;
   * 'client'(ws):连接是客户端,断开只让它持有的会话进入无主态
   */
  connectionRole: 'host' | 'client';
  /** 会话 / 连接数量变化时回调(idle 判定用) */
  onActivity?: () => void;
}

export class ServeServer {
  private readonly sessions = new Map<string, Entry>();
  /** /clear 换 id 后的旧键 → 当前键(同一 Entry;会话关闭时一并清除) */
  private readonly aliases = new Map<string, string>();
  /** 带 sessionId 的 open 在途:同 id 的后续请求先等它(一批请求可一次性写进管道) */
  private readonly opening = new Map<string, Promise<unknown>>();
  private readonly pending = new Set<Promise<void>>();
  /** 在途请求 id(按连接;string / number 分开记,避免 1 与 "1" 混淆) */
  private readonly inflightIds = new Set<string>();
  private readonly conns = new Set<ConnId>();
  /** 每连接在途的 llm.quick 数 */
  private readonly quickInflight = new Map<ConnId, number>();
  private permitSeq = 0;
  private readonly limits: ServeLimits;
  private closing = false;
  private shutdownPromise: Promise<void> | null = null;

  constructor(
    private readonly deps: ServeDeps,
    private readonly transport: ServeTransport,
    limits: Partial<ServeLimits> = {},
    private readonly options: ServeServerOptions = { connectionRole: 'host' },
  ) {
    this.limits = { ...DEFAULT_SERVE_LIMITS, ...limits };
    transport.onConnect((conn) => this.connected(conn));
    transport.onMessage((conn, text) => { void this.handle(conn, text); });
    transport.onClose((conn, reason) => this.disconnected(conn, reason));
  }

  private connected(conn: ConnId): void {
    this.conns.add(conn);
    // limits 告诉客户端单条请求上限(薄客户端据此在本地拒绝超限请求:超限响应没有 id,客户端无法关联)
    this.transport.send(conn, { type: 'server', status: 'ready', version: this.deps.version, pid: process.pid, cwd: this.deps.defaultCwd, ...(this.deps.ui ? { capabilities: ['ui.draft', 'ui.status'] } : {}), limits: { maxRequestBytes: this.limits.maxLineBytes } });
    this.options.onActivity?.();
  }

  private disconnected(conn: ConnId, reason: ConnCloseReason): void {
    this.conns.delete(conn);
    this.quickInflight.delete(conn);
    if (this.options.connectionRole === 'host') {
      // stdio:stdin 结束 = 排空后关;写端失败 = 立即关
      void this.shutdown({ drain: reason === 'end' });
      return;
    }
    for (const entry of this.sessions.values()) if (entry.owner === conn) this.orphan(entry);
    this.options.onActivity?.();
  }

  /** 会话仍在本进程登记中(按当前键查;close 先摘键,之后一律 false) */
  private isLive(entry: Entry): boolean {
    return this.sessions.get(entry.key) === entry;
  }

  /** 交给 core 的占用检查:进程内已打开 / 在途 open / 旧 id 别名都算占用(core 提交前同步调用,§10) */
  private isSessionIdTaken(id: string): boolean {
    return this.sessions.has(id) || this.opening.has(id) || this.aliases.has(id);
  }

  /**
   * 换 id(/clear、/resume):重新登记到新键,旧键保留为别名(§10)。core 提交前已用 isSessionIdTaken 查过且与本回调
   * 同步,新键被占用只可能是不变量被破坏——不能静默继续(会把后续请求导向另一个会话),明确报错并关闭本会话
   */
  private rekey(entry: Entry, newKey: string, keepAliases = true): void {
    if (!this.isLive(entry) || newKey === entry.key) return;
    // 切回自己曾用过的 id(/resume A → B → A):那条别名指向的就是本 Entry,不是冲突,回收它即可
    if (this.aliases.get(newKey) === entry.key) this.aliases.delete(newKey);
    if (this.isSessionIdTaken(newKey)) {
      this.emitEvent(entry, { type: 'error', errorType: 'session_id_conflict', message: `the new sessionId conflicts with a session in this process; the session was closed: ${newKey}` });
      for (const ac of entry.inflight) ac.abort();
      const run = entry.chain.then(async () => { if (this.isLive(entry)) await this.close(entry); });
      entry.chain = run.catch(() => undefined);
      return;
    }
    const oldKey = entry.key;
    this.sessions.delete(oldKey);
    this.sessions.set(newKey, entry);
    entry.key = newKey;
    if (!keepAliases) entry.branchGeneration++;
    for (const [k, v] of this.aliases) {
      if (v !== oldKey) continue;
      if (keepAliases) this.aliases.set(k, newKey);
      else this.aliases.delete(k);
    }
    if (keepAliases) this.aliases.set(oldKey, newKey);
  }

  /** 持有者断线:会话进入无主态,TTL 到期 force close(0 = 立即) */
  private orphan(entry: Entry): void {
    entry.owner = null;
    this.denyPendingPermits(entry); // 无主期间一律 deny(§9.7)
    if (this.closing || entry.pinned) return;
    const ttl = this.limits.detachTtlMs;
    const expire = (): void => {
      if (!this.isLive(entry) || entry.owner !== null) return;
      for (const ac of entry.inflight) ac.abort();
      const run = entry.chain.then(async () => {
        if (this.isLive(entry)) await this.close(entry);
      });
      entry.chain = run.catch(() => undefined);
    };
    if (ttl <= 0) expire();
    else entry.ttl = setTimeout(expire, ttl);
  }

  private denyPendingPermits(entry: Entry): void {
    if (!entry.permits) return;
    for (const p of entry.permits.values()) { clearTimeout(p.timer); p.resolve(ASK_FALLBACK[p.kind]); }
    entry.permits.clear();
  }

  /**
   * ask 模式:把交互(权限 / 提问 / 表单)推给持有者(事件带 requestId),等对应的 session.permit / answer / form;
   * 超时 / 无主 / 本轮结束 / 关闭一律按该类交互的 fallback 结算
   */
  private askOwner<T>(entry: Entry, kind: AskKind, timeoutMs: number, event: (requestId: string) => ServeEvent): Promise<T> {
    return new Promise<T>((resolve) => {
      const fallback = ASK_FALLBACK[kind] as T;
      if (!entry.permits || entry.owner === null || !this.isLive(entry)) return resolve(fallback);
      const requestId = `${kind === 'permission' ? 'perm' : kind}-${++this.permitSeq}`;
      const timer = setTimeout(() => {
        if (entry.permits?.delete(requestId)) resolve(fallback);
      }, timeoutMs);
      entry.permits.set(requestId, { kind, resolve: resolve as (v: unknown) => void, timer });
      this.emitEvent(entry, event(requestId));
    });
  }

  /** 应答类 op 共用:只有持有者能答;requestId 不存在 / 已超时 → not_found;类型不符 → args */
  private async takeAsk(conn: ConnId, key: string, requestId: string, kind: AskKind): Promise<PendingAsk & { entry: Entry }> {
    const entry = await this.ownedEntry(conn, key);
    this.assertEntryKey(entry, key);
    const p = entry.permits?.get(requestId);
    if (!p) throw new ServeError('not_found', `interactive request does not exist or has timed out: ${requestId}`);
    if (p.kind !== kind) throw new ServeError('args', `${requestId} is a ${p.kind} request; it cannot be answered with session.${kind === 'permission' ? 'permit' : kind}`);
    entry.permits!.delete(requestId);
    clearTimeout(p.timer);
    return { ...p, entry };
  }

  /** 宿主界面 → 单个托管程序:该程序声明的斜杠命令被执行了。连接不在 / 没有宿主会话 → false */
  uiCommand(conn: ConnId, command: string, args: string): boolean {
    const entry = [...this.sessions.values()].find((e) => e.pinned);
    if (!entry || !this.conns.has(conn)) return false;
    this.transport.send(conn, { type: 'event', session: entry.key, event: { type: 'ui_command', command, args } });
    return true;
  }

  /** 事件路由:有主 → 推给持有者;无主 → 缓冲(超限丢最早的)。ask 模式下 streamEvents 的裸 *_request(不带 requestId)不推(askOwner 推带 requestId 的那条) */
  private emitEvent(entry: Entry, event: ServeEvent): void {
    if (entry.permits && (event.type === 'permission_request' || event.type === 'question_request' || event.type === 'form_request') && event.requestId === undefined) return;
    const rec: ServeEventRecord = { type: 'event', session: entry.key, event };
    if (entry.pinned) {
      // 宿主会话:广播给全部连接(语音、OCR 等多个程序并存);没有连接就丢(宿主界面自己在显示)
      for (const c of this.conns) this.transport.send(c, rec);
      return;
    }
    if (entry.owner !== null) {
      this.transport.send(entry.owner, rec);
      return;
    }
    const cap = Math.max(1, Math.floor(this.limits.maxOutputBytes / 4));
    const bytes = Buffer.byteLength(JSON.stringify(rec), 'utf8');
    entry.buffer.push(rec);
    entry.bufferBytes += bytes;
    // 严格按字节:单条就超上限的事件也丢(否则 attach 回放一条超大事件会把新连接的输出上限撑爆)
    while (entry.bufferBytes > cap && entry.buffer.length > 0) {
      const old = entry.buffer.shift()!;
      entry.bufferBytes -= Buffer.byteLength(JSON.stringify(old), 'utf8');
      entry.dropped++;
    }
  }

  /** 处理一条请求:解析 → 分发 → 恰好写一条 response。永不抛(协议错误也是 response) */
  handle(conn: ConnId, text: string): Promise<void> {
    const p = this.handleInner(conn, text).catch((e: unknown) => {
      this.transport.send(conn, { type: 'response', id: null, ok: false, error: { type: 'internal', message: errText(e) } });
    });
    this.pending.add(p);
    void p.finally(() => this.pending.delete(p));
    return p;
  }

  private async handleInner(conn: ConnId, line: string): Promise<void> {
    if (!line.trim()) return;
    if (Buffer.byteLength(line, 'utf8') > this.limits.maxLineBytes) {
      return this.respond(conn, null, { type: 'protocol', message: `request exceeds the per-request limit of ${this.limits.maxLineBytes} bytes` });
    }
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch (e) {
      return this.respond(conn, null, { type: 'protocol', message: `not valid JSON: ${errText(e)}` });
    }
    if (!isPlainObject(raw)) return this.respond(conn, null, { type: 'protocol', message: 'request must be a JSON object' });
    const rawId = raw.id;
    // 数字 id 必须是安全整数:1e400 解析成 Infinity、序列化成 null,响应就无法关联;小数同理不稳定
    const id = (typeof rawId === 'string' && rawId) || (typeof rawId === 'number' && Number.isSafeInteger(rawId)) ? (rawId as string | number) : null;
    if (id === null) return this.respond(conn, null, { type: 'protocol', message: 'request is missing id (non-empty string | safe integer)' });
    const idKey = `${conn}\0${typeof id}:${String(id)}`;
    if (this.inflightIds.has(idKey)) return this.respond(conn, id, { type: 'protocol', message: `duplicate id: ${String(id)} is still in flight` });
    if (this.closing) return this.respond(conn, id, { type: 'protocol', message: 'serve is shutting down' });
    // 在途上限:计数 = 已进入 dispatch 的请求(含本条)。控制面(shutdown / interrupt / force close / ping)不受限,
    // 否则 pending 被长跑的 send 占满后连解除拥塞的命令都进不来(review P1)
    if (!isControlRequest(raw) && this.inflightIds.size >= this.limits.maxPending) {
      return this.respond(conn, id, { type: 'limit', message: `in-flight requests reached the limit ${this.limits.maxPending}` });
    }
    this.inflightIds.add(idKey);
    try {
      const result = await this.dispatch(conn, raw as unknown as ServeRequest);
      this.respond(conn, id, undefined, result);
    } catch (e) {
      if (e instanceof ServeError) this.respond(conn, id, { type: e.type, message: e.message });
      else this.respond(conn, id, { type: 'internal', message: errText(e) });
    } finally {
      this.inflightIds.delete(idKey);
    }
  }

  private respond(conn: ConnId, id: string | number | null, error?: { type: string; message: string }, result?: ServeResult): void {
    const rec: ServeResponse = error
      ? { type: 'response', id, ok: false, error }
      : { type: 'response', id, ok: true, result: result as ServeResult };
    this.transport.send(conn, rec);
  }

  private resolveCwd(v: unknown, name: string): string {
    const dir = v === undefined ? this.deps.defaultCwd : path.resolve(str(v, name));
    if (!this.deps.isDirectory(dir)) throw new ServeError('args', `parameter ${name} is not a directory: ${dir}`);
    return dir;
  }

  private async dispatch(conn: ConnId, req: ServeRequest): Promise<ServeResult> {
    const params = paramsOf(req);
    switch (req.op) {
      case 'session.open': return this.open(conn, params);
      case 'session.send': {
        const key = str(params.session, 'session');
        const input = str(params.input, 'input');
        const unsupported = unsupportedInteractiveCommand(input);
        if (unsupported) throw new ServeError('unsupported_command', unsupported);
        const timeoutMs = optPositiveNumber(params.timeoutMs, 'timeoutMs');
        const entry = await this.ownedEntry(conn, key);
        this.assertEntryKey(entry, key);
        const acceptedSessionId = entry.key;
        const branchGeneration = entry.branchGeneration;
        // 中止器在排队前就登记:interrupt 能覆盖还没轮到的 send(轮到时直接以 aborted 返回,不进 core)
        const ac = new AbortController();
        entry.inflight.add(ac);
        const run = entry.chain.then(async () => {
          if (entry.branchGeneration !== branchGeneration) return { sessionId: acceptedSessionId, text: '', texts: [], blocked: [], error: { type: 'aborted', message: 'parent session diverged before this request could run' } };
          // 排队期间会话被 close / shutdown 掉:与库层"执行中被 dispose"同一结算(请求已受理,不是 not_found)
          if (!this.isLive(entry)) return { sessionId: entry.key, text: '', texts: [], blocked: [], error: { type: 'disposed', message: 'session disposed' } };
          if (ac.signal.aborted) return { sessionId: entry.key, text: '', texts: [], blocked: [], error: { type: 'aborted', message: 'aborted by caller' } };
          if (entry.pinned) this.deps.ui?.remoteInput?.(input);
          const r = await entry.session.send(input, { timeoutMs, signal: ac.signal });
          return { sessionId: entry.branchGeneration === branchGeneration ? entry.session.sessionId : acceptedSessionId, ...r };
        });
        entry.chain = run.catch(() => undefined);
        try {
          return await run;
        } finally {
          entry.inflight.delete(ac);
          // 本轮结束(正常 / 超时 / 中止 / disposed):还挂着的审批作废,旧 requestId 不能再 permit 到下一轮
          this.denyPendingPermits(entry);
        }
      }
      case 'session.inject': {
        const key = str(params.session, 'session');
        const input = str(params.input, 'input');
        const unsupported = unsupportedInteractiveCommand(input);
        if (unsupported) throw new ServeError('unsupported_command', unsupported);
        const entry = await this.ownedEntry(conn, key);
        this.assertEntryKey(entry, key);
        // 不进 chain:插入的就是"正在跑的这一轮";没有进行中的一轮时 core 返回 false,由调用方决定改走 send
        if (!this.isLive(entry)) throw new ServeError('not_found', `session closed: ${key}`);
        const queued = entry.session.inject(input);
        if (queued && entry.pinned) this.deps.ui?.remoteInput?.(input);
        return { sessionId: entry.session.sessionId, queued };
      }
      case 'session.interrupt': {
        const key = str(params.session, 'session');
        const expectedTurn = optNonNegativeInt(params.expectedTurn, 'expectedTurn');
        const entry = await this.ownedEntry(conn, key);
        this.assertEntryKey(entry, key);
        // expectedTurn 与当前轮不符 → 什么都不做(§0.3b:上一轮说的"停"不能误伤下一轮)
        const { turn } = entry.session.turns;
        if (expectedTurn !== undefined && expectedTurn !== turn) return { sessionId: entry.key, interrupted: 0, turn, reason: 'stale' };
        const n = entry.inflight.size;
        for (const ac of entry.inflight) ac.abort();
        // 模态自动冲刷开的轮次不在 inflight 里,且未交付缓冲要清:由会话层统一处理
        const r = entry.session.interrupt();
        this.denyPendingPermits(entry);
        return { sessionId: entry.key, interrupted: n, turn: r.turn, ...(n === 0 && !r.interrupted && r.reason ? { reason: r.reason } : {}) };
      }
      case 'session.modal': {
        const key = str(params.session, 'session');
        const label = str(params.label, 'label');
        const text = str(params.text, 'text');
        const entry = await this.ownedEntry(conn, key);
        this.assertEntryKey(entry, key);
        if (!this.isLive(entry)) throw new ServeError('not_found', `session closed: ${key}`);
        let receipt;
        try {
          receipt = entry.session.modal(label, text);
        } catch (e) {
          throw new ServeError('args', errText(e));
        }
        return { sessionId: entry.session.sessionId, ...receipt };
      }
      case 'llm.quick': {
        const key = str(params.session, 'session');
        const system = str(params.system, 'system');
        const prompt = str(params.prompt, 'prompt');
        const maxTokens = optPositiveNumber(params.maxTokens, 'maxTokens');
        const entry = await this.ownedEntry(conn, key);
        this.assertEntryKey(entry, key);
        const n = this.quickInflight.get(conn) ?? 0;
        if (n >= QUICK_CONCURRENCY_PER_CONN) throw new ServeError('busy', `llm.quick concurrency limit reached (${QUICK_CONCURRENCY_PER_CONN} per connection)`);
        this.quickInflight.set(conn, n + 1);
        try {
          const text = await entry.session.quick({ system, prompt, ...(maxTokens !== undefined ? { maxTokens: Math.floor(maxTokens) } : {}) });
          return { sessionId: entry.session.sessionId, text };
        } catch (e) {
          throw new ServeError('failed', errText(e));
        } finally {
          const m = (this.quickInflight.get(conn) ?? 1) - 1;
          if (m <= 0) this.quickInflight.delete(conn); else this.quickInflight.set(conn, m);
        }
      }
      case 'session.close': {
        const key = str(params.session, 'session');
        const force = optBool(params.force, 'force') ?? false;
        const entry = await this.ownedEntry(conn, key);
        this.assertEntryKey(entry, key);
        if (entry.pinned) throw new ServeError('forbidden', `session belongs to the host UI and cannot be closed by a client: ${key}`);
        const branchGeneration = entry.branchGeneration;
        // 排在前面的 send 之后;force = 先中止进行中与排队中的 send 再关(等价于 interrupt + close);
        // 已被别的 close / shutdown 关掉则 not_found
        if (force) for (const ac of entry.inflight) ac.abort();
        const run = entry.chain.then(async () => {
          if (entry.branchGeneration !== branchGeneration) throw new ServeError('not_found', `parent session diverged before close: ${key}`);
          if (!this.isLive(entry)) throw new ServeError('not_found', `session closed: ${key}`);
          await this.close(entry);
        });
        entry.chain = run.catch(() => undefined);
        await run;
        return { sessionId: entry.key, closed: true };
      }
      case 'session.attach': {
        const key = str(params.session, 'session');
        const entry = await this.entryAsync(key);
        this.assertEntryKey(entry, key);
        // 宿主会话没有持有者概念:attach 是空操作(让同一份客户端代码两边都能跑)
        if (entry.pinned) return { ...this.info(conn, entry), replayed: 0, dropped: 0 };
        if (entry.owner !== null) {
          throw new ServeError('conflict', entry.owner === conn ? `session is already held by this connection: ${key}` : `session has an owner and cannot be taken over: ${key}`);
        }
        // 等 open 期间本连接已断:不能把一个死连接写成持有者(会永久 detached:false,谁都接管不了)
        if (!this.conns.has(conn)) throw new ServeError('protocol', 'connection closed');
        if (entry.ttl) { clearTimeout(entry.ttl); entry.ttl = null; }
        entry.owner = conn;
        const dropped = entry.dropped;
        const replay = entry.buffer.splice(0);
        entry.bufferBytes = 0;
        entry.dropped = 0;
        if (dropped > 0) this.transport.send(conn, { type: 'event', session: entry.key, event: { type: 'dropped', count: dropped } });
        for (const rec of replay) this.transport.send(conn, rec);
        return { ...this.info(conn, entry), replayed: replay.length, dropped };
      }
      case 'session.permit': {
        const key = str(params.session, 'session');
        const requestId = str(params.requestId, 'requestId');
        const decision = params.decision;
        if (decision !== 'allow' && decision !== 'deny') throw new ServeError('args', 'parameter decision must be \'allow\' | \'deny\'');
        const p = await this.takeAsk(conn, key, requestId, 'permission');
        p.resolve(decision);
        return { sessionId: p.entry.key, requestId, decision };
      }
      case 'session.answer': {
        const key = str(params.session, 'session');
        const requestId = str(params.requestId, 'requestId');
        const answers = params.answers;
        if (!isQuestionAnswers(answers)) throw new ServeError('args', 'parameter answers must be an object mapping each question to an answer string');
        const p = await this.takeAsk(conn, key, requestId, 'question');
        p.resolve(answers);
        return { sessionId: p.entry.key, requestId, answered: true };
      }
      case 'session.form': {
        const key = str(params.session, 'session');
        const requestId = str(params.requestId, 'requestId');
        const values = params.values;
        if (!isPlainObject(values)) throw new ServeError('args', 'parameter values must be an object mapping each field to a value');
        const submitted = optBool(params.submitted, 'submitted') ?? true;
        const p = await this.takeAsk(conn, key, requestId, 'form');
        p.resolve({ values, submitted } satisfies FormAnswer);
        return { sessionId: p.entry.key, requestId, submitted };
      }
      case 'ui.draft': {
        const key = str(params.session, 'session');
        const text = str(params.text, 'text');
        const mode = optStr(params.mode, 'mode') ?? 'append';
        if (mode !== 'append' && mode !== 'replace') throw new ServeError('args', 'parameter mode must be \'append\' | \'replace\'');
        const ui = this.requireUi('ui.draft');
        const entry = await this.ownedEntry(conn, key);
        this.assertEntryKey(entry, key);
        const value = ui.draft(text, mode);
        if (value === null) throw new ServeError('busy', 'the input box is not empty; use mode \'append\' or retry later');
        return { sessionId: entry.key, draft: true, length: [...value].length };
      }
      case 'ui.status': {
        const key = str(params.session, 'session');
        if (typeof params.text !== 'string') throw new ServeError('args', 'parameter text must be a string');
        const text = params.text.replace(/\s+/g, ' ').trim();
        if ([...text].length > UI_STATUS_MAX_CHARS) throw new ServeError('args', `parameter text exceeds ${UI_STATUS_MAX_CHARS} characters`);
        const ttlMs = optPositiveNumber(params.ttlMs, 'ttlMs') ?? UI_STATUS_DEFAULT_TTL_MS;
        const ui = this.requireUi('ui.status');
        const entry = await this.ownedEntry(conn, key);
        this.assertEntryKey(entry, key);
        ui.status(text, ttlMs);
        return { sessionId: entry.key, status: true };
      }
      case 'session.list': return { sessions: [...this.sessions.values()].map((e) => this.info(conn, e)) };
      case 'history.list': {
        const dir = this.resolveCwd(params.cwd, 'cwd');
        return { cwd: dir, sessions: this.deps.listHistory(dir).map((s) => ({ ...s, mtime: s.mtime.toISOString() })) };
      }
      case 'harness.list': return { harnesses: this.deps.listHarnesses() };
      case 'server.ping': return { pong: true, version: this.deps.version, sessions: this.sessions.size };
      case 'server.shutdown': {
        // 宿主界面的生死不归托管的程序管
        if (this.deps.ui) throw new ServeError('forbidden', 'a hosted program cannot shut down its host');
        // 先应答再关:shutdown 会等本请求的 handle 结束,应答必须在那之前写出
        setImmediate(() => void this.shutdown());
        return { shutdown: true };
      }
      default:
        throw new ServeError('protocol', `unknown op: ${String((req as { op?: unknown }).op)}`);
    }
  }

  private requireUi(op: string): ServeUi {
    if (!this.deps.ui) throw new ServeError('unsupported', `${op} is only available when hosted by the TUI`);
    return this.deps.ui;
  }

  /** 按当前键或别名(/clear 前的旧 id)查会话 */
  private lookup(key: string): Entry | undefined {
    return this.sessions.get(key) ?? this.sessions.get(this.aliases.get(key) ?? '');
  }

  private assertEntryKey(entry: Entry, key: string): void {
    if (this.lookup(key) !== entry) throw new ServeError('not_found', `session changed while resolving request: ${key}`);
  }

  private entry(key: string): Entry {
    const e = this.lookup(key);
    if (!e) throw new ServeError('not_found', `session does not exist or is not open: ${key}`);
    return e;
  }

  /** 同 id 的 open 在途时先等它(open 失败也只等,随后照常 not_found) */
  private async entryAsync(key: string): Promise<Entry> {
    const inflight = this.opening.get(key);
    if (inflight) await inflight;
    return this.entry(key);
  }

  /** send / interrupt / close 只有持有者能做;无主会话提示先 attach */
  private async ownedEntry(conn: ConnId, key: string): Promise<Entry> {
    const e = await this.entryAsync(key);
    if (e.pinned || e.owner === conn) return e;
    if (e.owner === null) throw new ServeError('forbidden', `session has no owner (the holder disconnected); call session.attach first: ${key}`);
    throw new ServeError('forbidden', `session is held by another connection: ${key}`);
  }

  private info(conn: ConnId, e: Entry): ServeSessionInfo {
    return {
      sessionId: e.key, cwd: e.session.cwd, harness: e.session.harness, permissionMode: e.session.permissionMode, model: e.session.model,
      pending: e.inflight.size, ...e.session.turns, owned: e.pinned || e.owner === conn, detached: !e.pinned && e.owner === null,
    };
  }

  private async open(conn: ConnId, p: Record<string, unknown>): Promise<ServeResult> {
    const cwd = this.resolveCwd(p.cwd, 'cwd');
    let permissionMode: OpenSessionOptions['permissionMode'];
    if (p.permissionMode !== undefined) {
      const mode = parsePermissionMode(str(p.permissionMode, 'permissionMode'));
      if (!mode) throw new ServeError('args', `unknown permission mode: ${String(p.permissionMode)}`);
      permissionMode = mode;
    }
    const harness = optStr(p.harness, 'harness');
    const systemPrompt = optStr(p.systemPrompt, 'systemPrompt');
    const hooks = optBool(p.hooks, 'hooks');
    const prompt = optStr(p.permissionPrompt, 'permissionPrompt') ?? 'refuse';
    if (prompt !== 'refuse' && prompt !== 'ask') throw new ServeError('args', 'parameter permissionPrompt must be \'refuse\' | \'ask\'');
    const permitTimeoutMs = optPositiveNumber(p.permitTimeoutMs, 'permitTimeoutMs') ?? this.limits.permitTimeoutMs;
    const sessionId = optStr(p.sessionId, 'sessionId');
    if (sessionId !== undefined) {
      try { validateSessionId(sessionId); } catch (e) { throw new ServeError('args', errText(e)); }
      if (this.sessions.has(sessionId) || this.opening.has(sessionId) || this.aliases.has(sessionId)) throw new ServeError('conflict', this.conflictMessage(sessionId));
    }
    // 上限按"已打开 + 在途 open"算,一批并发 open 也挡得住
    if (this.sessions.size + this.opening.size >= this.limits.maxSessions) {
      throw new ServeError('limit', `active sessions reached the limit ${this.limits.maxSessions}`);
    }
    // 带 id 的 open 登记为在途:同 id 的后续请求在 entryAsync 里等它。settled 只在会话已登记进
    // sessions(或 open 已失败)之后才 resolve,等待方醒来时一定能查到结果,不靠微任务顺序。
    // 无 id 的 open 用占位键计入上限,不参与等待
    const key0 = sessionId ?? `\0anon-${randomUUID()}`;
    let markSettled: () => void = () => {};
    this.opening.set(key0, new Promise<void>((r) => { markSettled = r; }));
    try {
      let session: AtomixSession;
      // ask 模式的策略闭包先于 entry 存在:策略被调用时 entry 一定已登记(权限请求只在 send 期间发生)
      let entryRef: Entry | null = null;
      const ask = prompt === 'ask';
      const permissionPolicy = ask
        ? (req: PermissionRequestInfo): Promise<PermissionDecision> => (entryRef
          ? this.askOwner<PermissionDecision>(entryRef, 'permission', permitTimeoutMs, (requestId) =>
            ({ type: 'permission_request', agentId: req.agentId, toolName: req.toolName, title: req.title, requestId, content: req.content, options: req.options }))
          : Promise.resolve('deny'))
        : undefined;
      const questionPolicy = ask
        ? (req: QuestionRequestInfo): Promise<QuestionAnswers> => (entryRef
          ? this.askOwner<QuestionAnswers>(entryRef, 'question', permitTimeoutMs, (requestId) =>
            ({ type: 'question_request', agentId: req.agentId, questions: req.questions, requestId }))
          : Promise.resolve({}))
        : undefined;
      const formPolicy = ask
        ? (req: FormRequestInfo): Promise<FormAnswer> => (entryRef
          ? this.askOwner<FormAnswer>(entryRef, 'form', permitTimeoutMs, (requestId) =>
            ({ type: 'form_request', agentId: req.agentId, title: req.title, surface: req.surface, submitLabel: req.submitLabel, fields: req.fields, requestId }))
          : Promise.resolve({ values: {}, submitted: false }))
        : undefined;
      try {
        session = await this.deps.open({
          cwd, harness, permissionMode, sessionId, systemPrompt, hooks, permissionPolicy, questionPolicy, formPolicy,
          isSessionIdTaken: (id) => this.isSessionIdTaken(id),
          interactive: false,
          multiSession: true,
          stream: true,
        });
      } catch (e) {
        throw new ServeError('init', errText(e));
      }
      const key = session.sessionId;
      if (this.sessions.has(key) || this.aliases.has(key) || this.closing) {
        // open 期间被同 id(core 生成的)抢先 / 服务已开始关闭:不接管,直接释放
        await session.dispose();
        throw new ServeError(this.closing ? 'protocol' : 'conflict', this.closing ? 'serve is shutting down' : this.conflictMessage(key));
      }
      const entry = this.register(session, conn, prompt === 'ask' ? new Map() : null, false);
      entryRef = entry;
      // open 期间发起连接已断:会话直接进入无主态(TTL 内可 attach)
      if (!this.conns.has(conn)) this.orphan(entry);
      this.options.onActivity?.();
      return {
        ...this.info(conn, entry),
        notes: session.notes,
        noteItems: [...session.noteItems],
        historyLoaded: session.ready.historyLoaded,
        usage: session.ready.usage,
      };
    } finally {
      this.opening.delete(key0);
      markSettled();
    }
  }

  /** 登记会话并接上事件转发 */
  private register(session: AtomixSession, owner: ConnId | null, permits: Entry['permits'], pinned: boolean): Entry {
    const entry: Entry = {
      key: session.sessionId, branchGeneration: 0, session, inflight: new Set(), chain: Promise.resolve(), detach: () => {},
      owner, buffer: [], bufferBytes: 0, dropped: 0, ttl: null, permits, pinned,
    };
    // 会话层事件(§0.3b):轮次与模态交付;turn_end 时还挂着的审批作废(模态自动冲刷开的轮不经 send 的 finally)。
    // 换 id(/clear、/resume 都经会话层的 session_switched):先换键再转发,该事件与其后的 session_cleared 事件记录都已带新键写出
    // (会话层在 core 上的订阅早于这里的 attachStreamEvents,所以 session_switched 先于 session_cleared 到)
    const onLifecycle = (e: SessionLifecycleEvent): void => {
      if (e.type === 'session_switched') this.rekey(entry, e.sessionId, e.reason !== 'diverged');
      this.emitEvent(entry, e);
      if (e.type === 'turn_end') this.denyPendingPermits(entry);
    };
    const lifecycleEvents = ['turn_start', 'turn_end', 'modal_delivered', 'modal_dropped', 'session_switched'] as const;
    for (const ev of lifecycleEvents) session.on<SessionLifecycleEvent>(ev, onLifecycle);
    const detachEvents = attachStreamEvents(session.core, (event) => this.emitEvent(entry, event));
    entry.detach = () => {
      for (const ev of lifecycleEvents) session.off(ev, onLifecycle);
      detachEvents();
    };
    this.sessions.set(entry.key, entry);
    return entry;
  }

  /**
   * TUI 托管模态程序(§12.6):把宿主自己已经打开的会话登记进来。不设持有者:每个连接 session.list 拿到 id 即可用,
   * 事件广播给全部连接;不缓冲、不过期;权限 / 提问 / 表单仍由宿主界面应答
   */
  adopt(session: AtomixSession): void {
    if (this.closing) throw new Error('serve is shutting down');
    if (this.isSessionIdTaken(session.sessionId)) throw new Error(this.conflictMessage(session.sessionId));
    this.register(session, null, null, true);
    this.options.onActivity?.();
  }

  private conflictMessage(key: string): string {
    const e = this.lookup(key);
    if (e && e.owner === null) return `session is already open in this process with no owner; session.attach can take it over: ${key}`;
    if (e && e.key !== key) return `session is already open in this process (old id from before /clear; now ${e.key}): ${key}`;
    return `session is already open in this process: ${key}`;
  }

  private async close(entry: Entry): Promise<void> {
    this.sessions.delete(entry.key); // 先摘,后续请求立即 not_found
    for (const [k, v] of this.aliases) if (v === entry.key) this.aliases.delete(k);
    if (entry.ttl) { clearTimeout(entry.ttl); entry.ttl = null; }
    this.denyPendingPermits(entry);
    entry.detach();
    if (entry.pinned) for (const ac of entry.inflight) ac.abort(); // 会话归宿主:只中止经本端点发起的 send
    else await entry.session.dispose(); // 进行中的 send 以 disposed 结算,其 response 随后写出
    this.options.onActivity?.();
  }

  private resolveClosed!: () => void;
  /** shutdown 完成(全部会话已释放、在途响应已写出)时 resolve */
  readonly closed: Promise<void> = new Promise<void>((resolve) => { this.resolveClosed = resolve; });

  /** 等在途请求全部应答(期间新请求照常处理;stdin 已结束时不会再有) */
  private async settle(): Promise<void> {
    while (this.pending.size) await Promise.all([...this.pending]);
  }

  /**
   * 关闭。drain = 先排空在途请求再关会话(stdin 结束用:一批请求可跑完再退出);缺省立即关(进行中的 send
   * 以 disposed 结算)。幂等;排空进行中再收到立即关闭 → 升级为立即。
   */
  shutdown(opts: { drain?: boolean } = {}): Promise<void> {
    const closeAll = (): Promise<void> => {
      this.closing = true; // 之后的请求一律"正在关闭"
      return Promise.all([...this.sessions.values()].map((e) => this.close(e))).then(() => undefined);
    };
    if (this.shutdownPromise) {
      if (!opts.drain && !this.closing) void closeAll(); // 排空中 → 立即
      return this.closed;
    }
    this.shutdownPromise = (async () => {
      if (opts.drain) await this.settle();
      await closeAll();
      await this.settle(); // 被关掉的会话的 send 响应在此写完
      this.resolveClosed();
    })();
    return this.closed;
  }

  get size(): number {
    return this.sessions.size;
  }

  /** 当前连接数(经 transport) */
  get connections(): number {
    return this.transport.connections;
  }
}

// ===== 起服务 =====

export interface ServeListenOptions {
  host: string;
  port: number;
  /** 未给则自动生成 */
  token?: string;
  /** 给了则 token 写入该文件(0600),ready 记录里不回传 token */
  tokenFile?: string;
  allowRemote?: boolean;
  tlsCert?: string;
  tlsKey?: string;
  allowOrigins?: string[];
  maxConnections?: number;
  /** stdin 非 TTY 时,stdin 结束是否仍触发立即关闭(随宿主生死);缺省 true;--detached = false */
  exitOnStdinEnd?: boolean;
  /** 无连接且无活跃会话持续超时即退出;缺省不退 */
  idleExitMs?: number;
  /** 心跳间隔(测试用;缺省 30s) */
  heartbeatMs?: number;
}

export const DEFAULT_MAX_CONNECTIONS = 16;

export interface RunServeOptions {
  cwd: string;
  version: string;
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
  deps?: Partial<ServeDeps>;
  limits?: Partial<ServeLimits>;
  /** 给了即 WebSocket 模式;缺省 stdio */
  listen?: ServeListenOptions;
}

function buildDeps(opts: RunServeOptions): ServeDeps {
  return {
    open: openSession,
    listHistory: listSessions,
    listHarnesses,
    defaultCwd: opts.cwd,
    version: opts.version,
    isDirectory: (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } },
    ...opts.deps,
  };
}

/**
 * 起服务:stdio 下读 input 到结束或收到 shutdown / 信号 / 写端失败;ws 下到 shutdown / 信号 / stdin 结束 / idle 超时。
 * 关闭全部会话、flush 输出后返回退出码(0 正常;1 = stdio 写端失败 / 输出队列超限)。调用方 exit 前不必再等 stdout。
 */
export async function runServe(opts: RunServeOptions): Promise<number> {
  return opts.listen ? runServeWs(opts, opts.listen) : runServeStdio(opts);
}

async function runServeStdio(opts: RunServeOptions): Promise<number> {
  const input = opts.input ?? process.stdin;
  const output = opts.output ?? process.stdout;
  const limits: ServeLimits = { ...DEFAULT_SERVE_LIMITS, ...opts.limits };
  const deps = buildDeps(opts);
  const transport = new StdioTransport({ input, output, maxLineBytes: limits.maxLineBytes, maxOutputBytes: limits.maxOutputBytes });
  // 关闭来源都汇到 server.shutdown()(幂等):stdin 结束 = 排空后关;写端失败 = 立即关(退出码 1);
  // 信号与 server.shutdown 请求(dispatch 内自行调用)= 立即
  const server = new ServeServer(deps, transport, limits, { connectionRole: 'host' });
  transport.start();
  const onSignal = (): void => { void server.shutdown(); };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  await server.closed;
  process.off('SIGINT', onSignal);
  process.off('SIGTERM', onSignal);
  await transport.close({ type: 'server', status: 'shutdown', version: deps.version, pid: process.pid, cwd: opts.cwd });
  return transport.error ? 1 : 0;
}

async function runServeWs(opts: RunServeOptions, listen: ServeListenOptions): Promise<number> {
  const { WsTransport, generateToken, isLoopbackHost, DEFAULT_WS_HEARTBEAT_MS } = await import('./serveWs');
  const { NdjsonWriter } = await import('./serveTransport');
  const input = opts.input ?? process.stdin;
  const output = opts.output ?? process.stdout;
  const limits: ServeLimits = { ...DEFAULT_SERVE_LIMITS, ...opts.limits };
  const deps = buildDeps(opts);
  if (listen.token !== undefined && listen.tokenFile !== undefined) throw new Error(t('cli.cli.tokenBoth'));
  if (listen.tokenFile !== undefined && !listen.tokenFile.trim()) throw new Error(t('cli.cli.emptyTokenFile'));
  if (!isLoopbackHost(listen.host)) {
    if (!listen.allowRemote) throw new Error(t('cli.cli.remoteNeedsFlag', { host: listen.host }));
    if (!listen.token && !listen.tokenFile) throw new Error(t('cli.cli.remoteNeedsToken'));
    if (!listen.tlsCert || !listen.tlsKey) throw new Error(t('cli.cli.remoteNeedsTls'));
  }
  const tokenFile = listen.tokenFile && path.resolve(listen.tokenFile);
  let tls: { cert: Buffer; key: Buffer } | undefined;
  if (listen.tlsCert !== undefined || listen.tlsKey !== undefined) {
    if (!listen.tlsCert || !listen.tlsKey) throw new Error(t('cli.cli.tlsPair'));
    const outputFile = tokenFile ? fs.statSync(tokenFile, { throwIfNoEntry: false }) : undefined;
    for (const file of [listen.tlsCert, listen.tlsKey]) {
      const stat = fs.statSync(file);
      if (!stat.isFile() || !stat.size) throw new Error(t('cli.cli.badTls'));
      if (outputFile && outputFile.dev === stat.dev && outputFile.ino === stat.ino) {
        throw new Error(t('cli.cli.tlsTokenConflict'));
      }
    }
    tls = { cert: fs.readFileSync(listen.tlsCert), key: fs.readFileSync(listen.tlsKey) };
  }
  const token = listen.token ?? generateToken();
  const info: ServeListenInfo = { url: '' };
  const transport = new WsTransport({
    host: listen.host, port: listen.port, token, tls, allowRemote: listen.allowRemote,
    allowOrigins: listen.allowOrigins,
    maxConnections: listen.maxConnections ?? DEFAULT_MAX_CONNECTIONS,
    maxPayloadBytes: limits.maxLineBytes,
    maxBufferedBytes: limits.maxOutputBytes,
    heartbeatMs: listen.heartbeatMs ?? DEFAULT_WS_HEARTBEAT_MS,
  });
  if (tokenFile) {
    info.tokenFile = tokenFile;
    writeStorageFile(tokenFile, token + '\n', path.dirname(tokenFile));
  } else {
    info.token = token;
  }
  // stdout 只承载 ready / shutdown 两条 server 记录;写不出去(宿主没读 stdout)不影响服务
  const stdoutWriter = new NdjsonWriter(output, limits.maxOutputBytes);
  let idleTimer: NodeJS.Timeout | null = null;
  const server = new ServeServer(deps, transport, limits, {
    connectionRole: 'client',
    onActivity: () => {
      if (listen.idleExitMs === undefined) return;
      if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
      if (transport.connections === 0 && server.size === 0) {
        idleTimer = setTimeout(() => { void server.shutdown(); }, listen.idleExitMs);
      }
    },
  });
  const addr = await transport.listen();
  info.url = addr.url;
  // stdout 的两条 server 记录带 listen(宿主读第一行拿接入信息);推给各连接的 shutdown 记录不带(连接已经持有 token,不重复外泄)
  const serverRecord = (status: 'ready' | 'shutdown', withListen: boolean): ServeRecord =>
    ({ type: 'server', status, version: deps.version, pid: process.pid, cwd: opts.cwd, ...(withListen ? { listen: info } : {}) });
  stdoutWriter.write(serverRecord('ready', true));
  // 无连接起步也算 idle
  if (listen.idleExitMs !== undefined) idleTimer = setTimeout(() => { void server.shutdown(); }, listen.idleExitMs);

  // 随宿主生死:非 TTY 的 stdin 结束(spawn 我们的进程退出了)→ 立即关;--detached 关掉这一条
  const watchStdin = (listen.exitOnStdinEnd ?? true) && !(input as { isTTY?: boolean }).isTTY;
  const onStdinEnd = (): void => { void server.shutdown(); };
  if (watchStdin) {
    input.on('data', () => { /* ws 模式不解析 stdin,只看它何时结束 */ });
    input.once('end', onStdinEnd);
    input.once('error', onStdinEnd);
  }
  const onSignal = (): void => { void server.shutdown(); };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  await server.closed;
  if (idleTimer) clearTimeout(idleTimer);
  process.off('SIGINT', onSignal);
  process.off('SIGTERM', onSignal);
  if (watchStdin) {
    input.off('end', onStdinEnd);
    input.off('error', onStdinEnd);
    (input as { pause?: () => void }).pause?.();
  }
  await transport.close(serverRecord('shutdown', false));
  stdoutWriter.write(serverRecord('shutdown', true));
  await stdoutWriter.flush();
  stdoutWriter.end();
  return 0;
}
