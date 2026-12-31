/**
 * `atomix serve` 薄客户端(docs/session-api-v1.md §9.6 末尾):把 stdio 与 WebSocket 两种传输统一成
 * `request(op, params) → Promise<result>` + 事件订阅。协议本身不变,这里只做:自动分配 id、按 id 关联响应、
 * ok:false 变成 ServeRequestError、事件与 server 记录分发、连接断开时把在途请求全部拒绝。
 *
 *   const c = await connectServe('ws://127.0.0.1:7777', { token });         // ws
 *   const c = await connectServe(spawn('atomix', ['serve'], { stdio: ['pipe','pipe','inherit'] }));  // stdio
 *   const off = c.onEvent((rec) => …);
 *   const open = await c.request('session.open', { sessionId: 'a' });
 *   await c.close();
 */
import { errText } from './errText';
import WebSocket from 'ws';
import { loopbackAddress } from './serveWs';
import { LineSplitter } from './serveTransport';
import type {
  ServeClient, ServeClientOptions, ServeCloseInfo, ServeEventRecord, ServeOp, ServeRecord, ServeRequestOptions, ServeResult, ServeServerRecord,
  ServeTarget,
} from './sessionTypes';

const DEFAULT_MAX_REQUEST_BYTES = 1024 * 1024;

export class ServeRequestError extends Error {
  constructor(readonly type: string, message: string, readonly op: ServeOp) {
    super(message);
    this.name = 'ServeRequestError';
  }
}

/** 传输层最小接口:发一条文本、收文本回调、关闭 */
interface Wire {
  send(text: string): void;
  onMessage(cb: (text: string) => void): void;
  onClose(cb: (info: ServeCloseInfo) => void): void;
  close(): Promise<void>;
}

const CLIENT_MAX_LINE_BYTES = 64 * 1024 * 1024;

function wsWire(url: string, opts: ServeClientOptions): Promise<Wire> {
  return new Promise((resolve, reject) => {
    const endpoint = new URL(url);
    if (endpoint.protocol === 'ws:') {
      const local = loopbackAddress(endpoint.hostname);
      if (!local || opts.ca !== undefined) throw new Error('Use wss:// for remote connections or a custom CA');
      if (endpoint.hostname === 'localhost') endpoint.hostname = local;
    } else if (endpoint.protocol !== 'wss:') {
      throw new Error('Expected ws:// or wss://');
    }
    const headers: Record<string, string> = {};
    if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
    const ws = new WebSocket(endpoint, { headers, ca: opts.ca, rejectUnauthorized: true, handshakeTimeout: opts.connectTimeoutMs ?? 10_000 });
    let messageCb: ((t: string) => void) | null = null;
    let closeCb: ((i: ServeCloseInfo) => void) | null = null;
    // ready 帧常与 upgrade 响应同一个 TCP 段到达:ws 在 emit 'open' 的同一轮里就 emit 'message',
    // 此时 await 'open' 的续体还没跑、回调未注册——先攒着,注册时补发
    const early: string[] = [];
    let earlyClose: ServeCloseInfo | null = null;
    ws.on('message', (data) => {
      const text = Buffer.isBuffer(data) ? data.toString('utf8') : Array.isArray(data) ? Buffer.concat(data).toString('utf8') : Buffer.from(new Uint8Array(data)).toString('utf8');
      if (messageCb) messageCb(text);
      else early.push(text);
    });
    ws.on('close', (code, reason) => {
      const info = { code, reason: reason.toString() };
      if (closeCb) closeCb(info);
      else earlyClose = info;
    });
    ws.on('unexpected-response', (_req, res) => reject(new Error(`serve rejected the connection: HTTP ${res.statusCode ?? '?'}${res.statusCode === 401 ? '(invalid token)' : res.statusCode === 403 ? '(Origin rejected)' : res.statusCode === 503 ? '(connection limit reached or shutting down)' : ''}`)));
    ws.once('error', reject);
    ws.once('open', () => {
      ws.off('error', reject);
      ws.on('error', () => { /* 之后的错误由 close 收口 */ });
      resolve({
        send: (text) => ws.send(text),
        onMessage: (cb) => { messageCb = cb; for (const t of early.splice(0)) cb(t); },
        onClose: (cb) => { closeCb = cb; if (earlyClose) cb(earlyClose); },
        close: () => new Promise<void>((r) => {
          if (ws.readyState === WebSocket.CLOSED) return r();
          ws.once('close', () => r());
          ws.close(1000, 'client close');
        }),
      });
    });
  });
}

function stdioWire(target: { stdin: NodeJS.WritableStream | null; stdout: NodeJS.ReadableStream | null }): Wire {
  const { stdin, stdout } = target;
  if (!stdin || !stdout) throw new Error('stdio target lacks stdin / stdout (the child process needs stdio: ["pipe","pipe",…])');
  let messageCb: ((t: string) => void) | null = null;
  let closeCb: ((i: ServeCloseInfo) => void) | null = null;
  let closed = false;
  const splitter = new LineSplitter(CLIENT_MAX_LINE_BYTES, (line) => messageCb?.(line), () => { /* 超长记录:跳过 */ });
  const onData = (chunk: Buffer | string): void => splitter.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
  const onEnd = (): void => {
    if (closed) return;
    closed = true;
    splitter.end();
    stdout.off('data', onData);
    closeCb?.({});
  };
  stdout.on('data', onData);
  stdout.once('end', onEnd);
  stdout.once('close', onEnd);
  stdout.once('error', onEnd);
  stdin.on('error', () => { /* 服务端已退出:写失败由 stdout 结束收口 */ });
  return {
    send: (text) => { stdin.write(text + '\n'); },
    onMessage: (cb) => { messageCb = cb; },
    onClose: (cb) => { closeCb = cb; },
    close: () => new Promise<void>((r) => {
      if (closed) return r();
      const prev = closeCb;
      closeCb = (i) => { prev?.(i); r(); };
      stdin.end(); // stdin 结束 = 服务端排空后退出,stdout 随之结束
    }),
  };
}

class ServeClientImpl implements ServeClient {
  private seq = 0;
  private readonly pending = new Map<string, { op: ServeOp; resolve: (r: ServeResult) => void; reject: (e: Error) => void; timer: NodeJS.Timeout | null }>();
  private readonly eventListeners = new Set<(rec: ServeEventRecord) => void>();
  private readonly serverListeners = new Set<(rec: ServeServerRecord) => void>();
  private readonly closeListeners = new Set<(info: ServeCloseInfo) => void>();
  private readonly protocolListeners = new Set<(e: { type: string; message: string }) => void>();
  private closedInfo: ServeCloseInfo | null = null;
  readonly maxRequestBytes: number;

  constructor(private readonly wire: Wire, readonly ready: ServeServerRecord, private readonly opts: ServeClientOptions) {
    this.maxRequestBytes = ready.limits?.maxRequestBytes ?? DEFAULT_MAX_REQUEST_BYTES;
  }

  /** 连接首条记录之后的分发 */
  dispatch(rec: ServeRecord): void {
    if (rec.type === 'response') {
      if (rec.id === null) {
        // 没有 id 的错误无法关联到请求。本客户端只发合法 JSON 对象、带 id、且在本地拦掉超限请求,
        // 所以正常不会收到;真收到了就是协议层异常,交给监听者,不能静默吞掉
        const e = rec.ok ? { type: 'protocol', message: 'received a success response without an id' } : rec.error;
        for (const l of [...this.protocolListeners]) l(e);
        return;
      }
      const p = this.pending.get(String(rec.id));
      if (!p) return; // 已超时 / 已断开:迟到的响应丢弃
      this.pending.delete(String(rec.id));
      if (p.timer) clearTimeout(p.timer);
      if (rec.ok) p.resolve(rec.result);
      else p.reject(new ServeRequestError(rec.error.type, rec.error.message, p.op));
    } else if (rec.type === 'event') {
      for (const l of [...this.eventListeners]) l(rec);
    } else {
      for (const l of [...this.serverListeners]) l(rec);
    }
  }

  onWireClose(info: ServeCloseInfo): void {
    if (this.closedInfo) return;
    this.closedInfo = info;
    for (const [id, p] of this.pending) {
      this.pending.delete(id);
      if (p.timer) clearTimeout(p.timer);
      p.reject(new ServeRequestError('closed', `connection closed${info.code !== undefined ? `(${info.code}${info.reason ? ` ${info.reason}` : ''})` : ''}`, p.op));
    }
    for (const l of [...this.closeListeners]) l(info);
  }

  get closed(): boolean {
    return this.closedInfo !== null;
  }

  request<R = ServeResult>(op: ServeOp, params?: Record<string, unknown>, reqOpts: ServeRequestOptions = {}): Promise<R> {
    if (this.closedInfo) return Promise.reject(new ServeRequestError('closed', 'connection closed', op));
    const id = `c${++this.seq}`;
    // 序列化失败(循环引用 / BigInt / toJSON 抛错)也走 rejected Promise,调用方 .catch() 能接到,不同步抛
    let text: string;
    try {
      text = JSON.stringify(params === undefined ? { id, op } : { id, op, params });
    } catch (e) {
      return Promise.reject(new ServeRequestError('args', `request params cannot be serialized: ${errText(e)}`, op));
    }
    if (typeof text !== 'string') return Promise.reject(new ServeRequestError('args', 'request params cannot be serialized', op));
    const bytes = Buffer.byteLength(text, 'utf8');
    if (bytes > this.maxRequestBytes) {
      return Promise.reject(new ServeRequestError('protocol', `request of ${bytes} bytes exceeds the server's per-request limit of ${this.maxRequestBytes} bytes (blocked locally, not sent)`, op));
    }
    const timeoutMs = reqOpts.timeoutMs ?? this.opts.requestTimeoutMs;
    return new Promise<R>((resolve, reject) => {
      const timer = timeoutMs !== undefined && timeoutMs > 0
        ? setTimeout(() => {
          if (!this.pending.delete(id)) return;
          reject(new ServeRequestError('timeout', `request ${op} got no response within ${timeoutMs}ms`, op));
        }, timeoutMs)
        : null;
      this.pending.set(id, { op, resolve: resolve as (r: ServeResult) => void, reject, timer });
      try {
        this.wire.send(text);
      } catch (e) {
        this.pending.delete(id);
        if (timer) clearTimeout(timer);
        reject(e instanceof Error ? e : new Error(String(e)));
      }
    });
  }

  onProtocolError(listener: (error: { type: string; message: string }) => void): () => void {
    this.protocolListeners.add(listener);
    return () => { this.protocolListeners.delete(listener); };
  }

  onEvent(listener: (rec: ServeEventRecord) => void): () => void {
    this.eventListeners.add(listener);
    return () => { this.eventListeners.delete(listener); };
  }

  onServer(listener: (rec: ServeServerRecord) => void): () => void {
    this.serverListeners.add(listener);
    return () => { this.serverListeners.delete(listener); };
  }

  onClose(listener: (info: ServeCloseInfo) => void): () => void {
    this.closeListeners.add(listener);
    return () => { this.closeListeners.delete(listener); };
  }

  async close(): Promise<void> {
    if (this.closedInfo) return;
    await this.wire.close();
  }
}

function parseRecord(text: string): ServeRecord | null {
  if (!text.trim()) return null;
  try {
    const v = JSON.parse(text) as unknown;
    if (typeof v === 'object' && v !== null && typeof (v as { type?: unknown }).type === 'string') return v as ServeRecord;
  } catch { /* 非协议输出(插件裸 console 等):忽略 */ }
  return null;
}

/**
 * 连接 serve:url(ws://… / wss://…)走 WebSocket;带 stdin / stdout 的对象(ChildProcess 或任意流对)走 stdio。
 * 等到服务端的 ready 记录才 resolve;握手被拒(401 / 403 / 503)、连接失败、ready 之前断开都 reject。
 */
export async function connectServe(target: ServeTarget, opts: ServeClientOptions = {}): Promise<ServeClient> {
  const wire = typeof target === 'string' ? await wsWire(target, opts) : stdioWire(target);
  return new Promise<ServeClient>((resolve, reject) => {
    let client: ServeClientImpl | null = null;
    const early: ServeRecord[] = [];
    const timer = setTimeout(() => {
      if (client) return;
      reject(new Error('timed out waiting for the serve ready record'));
      void wire.close();
    }, opts.connectTimeoutMs ?? 10_000);
    // 先挂 close 再挂 message:注册 onMessage 时可能同步补发已到的 ready(见 wsWire),那一刻 client 就存在了
    wire.onClose((info) => {
      if (client) return client.onWireClose(info);
      clearTimeout(timer);
      reject(new Error(`serve disconnected before ready${info.code !== undefined ? `(${info.code})` : ''}`));
    });
    wire.onMessage((text) => {
      const rec = parseRecord(text);
      if (!rec) return;
      if (client) return client.dispatch(rec);
      if (rec.type === 'server' && rec.status === 'ready') {
        clearTimeout(timer);
        client = new ServeClientImpl(wire, rec, opts);
        for (const r of early) client.dispatch(r);
        resolve(client);
      } else {
        early.push(rec);
      }
    });
  });
}
