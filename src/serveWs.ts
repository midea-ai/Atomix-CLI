/**
 * `atomix serve --listen`:WebSocket 传输(docs/session-api-v1.md §9,S4b / S4c)。
 *
 * 每条 ws 文本帧 = 一条请求(帧内有换行也按整帧解析);记录逐条以文本帧回发。协议内容与 stdio 完全一致。
 * 鉴权在握手期:token 走 `Authorization: Bearer` 头或 `?token=` 查询参数,失败直接 401 关掉 upgrade,
 * 未鉴权的连接永远进不到协议层。带 Origin 头(浏览器发起)的连接缺省一律 403,`--allow-origin` 放行指定来源(防 CSWSH)。
 * 连接数超过 maxConnections → 503。
 *
 * 单帧上限 = maxPayload:ws 协议层没有"拒一帧不断连"的能力,超限即以 1009 关闭该连接(其他连接不受影响)。
 * 每连接背压:bufferedAmount 超过 maxBufferedBytes 视为该连接读端已死 → 断该连接,不关服务(服务还有别的客户端)。
 * 心跳:每 heartbeatMs 发一次 ping,上一轮没回 pong 的连接 terminate(对端死机不回 FIN 时也能释放持有者)。
 */
import * as http from 'http';
import * as https from 'node:https';
import { isIPv4 } from 'node:net';
import * as crypto from 'crypto';
import { WebSocketServer, WebSocket } from 'ws';
import { t } from './i18n';
import type { ServeRecord } from './sessionTypes';
import type { ConnId, ConnCloseReason, ServeTransport } from './serveTransport';

export interface WsListenOptions {
  host: string;
  port: number;
  token: string;
  allowRemote?: boolean;
  tls?: { cert: Buffer; key: Buffer };
  /** 允许的 Origin(完整 origin,大小写不敏感);undefined = 拒绝所有带 Origin 头的连接 */
  allowOrigins?: string[];
  maxConnections: number;
  /** 单帧字节上限(ws maxPayload) */
  maxPayloadBytes: number;
  /** 每连接未写出字节上限,超限断该连接 */
  maxBufferedBytes: number;
  /** 心跳间隔;0 = 关闭 */
  heartbeatMs?: number;
}

export const DEFAULT_WS_HEARTBEAT_MS = 30_000;

// Pin localhost to a literal address so DNS cannot move a plaintext listener off loopback.
export function loopbackAddress(host: string): string | undefined {
  const h = host.toLowerCase().replace(/^\[(.+:.+)\]$/, '$1');
  if (h === 'localhost') return '127.0.0.1';
  if (isIPv4(h) && h.startsWith('127.')) return h;
  if (h === '::1' || h === '::ffff:127.0.0.1' || h === '::ffff:7f00:1') return h;
  return undefined;
}

export function isLoopbackHost(host: string): boolean {
  return loopbackAddress(host) !== undefined;
}

/** 解析 `host:port` / `[v6]:port` / 纯端口(→ 127.0.0.1);port 0 = 随机 */
export function parseListenAddress(raw: string): { host: string; port: number } | null {
  const s = raw.trim();
  let host: string;
  let portStr: string;
  const v6 = /^\[([^\]]+)\]:(\d+)$/.exec(s);
  if (v6) {
    host = v6[1];
    portStr = v6[2];
  } else if (/^\d+$/.test(s)) {
    host = '127.0.0.1';
    portStr = s;
  } else {
    const i = s.lastIndexOf(':');
    if (i <= 0) return null;
    host = s.slice(0, i);
    portStr = s.slice(i + 1);
  }
  if (!/^\d+$/.test(portStr)) return null;
  const port = Number(portStr);
  if (!Number.isInteger(port) || port < 0 || port > 65535 || !host) return null;
  return { host, port };
}

export function generateToken(): string {
  return crypto.randomBytes(24).toString('base64url');
}

/** 常量时间比较(先哈希再比,长度不同也不泄露) */
function tokenEquals(a: string, b: string): boolean {
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function tokenOf(req: http.IncomingMessage): string | null {
  const auth = req.headers.authorization;
  if (typeof auth === 'string') {
    const m = /^Bearer\s+(\S+)\s*$/i.exec(auth);
    if (m) return m[1];
  }
  try {
    const url = new URL(req.url ?? '/', 'ws://placeholder');
    return url.searchParams.get('token');
  } catch {
    return null;
  }
}

function rejectUpgrade(socket: import('net').Socket, status: number, text: string): void {
  const body = Buffer.from(text + '\n', 'utf8');
  socket.write(
    `HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${body.length}\r\n\r\n`,
  );
  socket.end(body);
}

interface Conn {
  ws: WebSocket;
  alive: boolean;
  reason: ConnCloseReason;
}

export class WsTransport implements ServeTransport {
  private readonly httpServer: http.Server | https.Server;
  private readonly bindHost: string;
  private readonly wss: WebSocketServer;
  private readonly conns = new Map<ConnId, Conn>();
  private seq = 0;
  private closing = false;
  private heartbeat: NodeJS.Timeout | null = null;
  private connectCb: ((conn: ConnId) => void) | null = null;
  private messageCb: ((conn: ConnId, text: string) => void) | null = null;
  private closeCb: ((conn: ConnId, reason: ConnCloseReason) => void) | null = null;

  constructor(private readonly opts: WsListenOptions) {
    const local = loopbackAddress(opts.host);
    this.bindHost = local ?? opts.host;
    if (!local && !opts.allowRemote) throw new Error(t('cli.cli.remoteNeedsFlag', { host: opts.host }));
    if (!local && !opts.tls) throw new Error(t('cli.cli.remoteNeedsTls'));
    if (!opts.token.trim()) throw new Error(t('cli.cli.tokenEmpty'));
    const handler: http.RequestListener = (_req, res) => {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('atomix serve: WebSocket only\n');
    };
    if (opts.tls) {
      try {
        this.httpServer = https.createServer({ ...opts.tls, minVersion: 'TLSv1.2' }, handler);
      } catch {
        throw new Error(t('cli.cli.badTls'));
      }
    } else {
      this.httpServer = http.createServer(handler);
    }
    this.wss = new WebSocketServer({ noServer: true, maxPayload: opts.maxPayloadBytes });
    this.httpServer.on('upgrade', (req, socket, head) => this.upgrade(req, socket as import('net').Socket, head));
  }

  onConnect(cb: (conn: ConnId) => void): void { this.connectCb = cb; }
  onMessage(cb: (conn: ConnId, text: string) => void): void { this.messageCb = cb; }
  onClose(cb: (conn: ConnId, reason: ConnCloseReason) => void): void { this.closeCb = cb; }

  private upgrade(req: http.IncomingMessage, socket: import('net').Socket, head: Buffer): void {
    socket.on('error', () => { /* 握手期对端断开:忽略 */ });
    if (this.closing) return rejectUpgrade(socket, 503, 'Service Unavailable');
    const origin = req.headers.origin;
    if (typeof origin === 'string') {
      const allowed = this.opts.allowOrigins?.some((o) => o.toLowerCase() === origin.toLowerCase()) ?? false;
      if (!allowed) return rejectUpgrade(socket, 403, 'Forbidden');
    }
    const token = tokenOf(req);
    if (!token || !tokenEquals(token, this.opts.token)) return rejectUpgrade(socket, 401, 'Unauthorized');
    if (this.conns.size >= this.opts.maxConnections) return rejectUpgrade(socket, 503, 'Service Unavailable');
    this.wss.handleUpgrade(req, socket, head, (ws) => this.accept(ws));
  }

  private accept(ws: WebSocket): void {
    const id: ConnId = `c${++this.seq}`;
    const conn: Conn = { ws, alive: true, reason: 'end' };
    this.conns.set(id, conn);
    ws.on('pong', () => { conn.alive = true; });
    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        this.send(id, { type: 'response', id: null, ok: false, error: { type: 'protocol', message: 'only text frames are accepted' } });
        return;
      }
      const text = Buffer.isBuffer(data) ? data.toString('utf8')
        : Array.isArray(data) ? Buffer.concat(data).toString('utf8')
          : Buffer.from(new Uint8Array(data)).toString('utf8');
      this.messageCb?.(id, text);
    });
    ws.on('error', () => { conn.reason = 'error'; }); // 超帧上限(1009)/ 协议错误:ws 随后自行关闭
    ws.on('close', () => {
      if (!this.conns.delete(id)) return;
      this.closeCb?.(id, conn.reason);
    });
    this.connectCb?.(id);
  }

  /** 开始监听;返回实际地址(port 0 → 随机端口) */
  listen(): Promise<{ host: string; port: number; url: string }> {
    return new Promise((resolve, reject) => {
      this.httpServer.once('error', reject);
      this.httpServer.listen(this.opts.port, this.bindHost, () => {
        this.httpServer.off('error', reject);
        const addr = this.httpServer.address();
        const port = typeof addr === 'object' && addr ? addr.port : this.opts.port;
        const host = this.opts.host;
        const urlHost = host.includes(':') ? `[${host}]` : host;
        const hb = this.opts.heartbeatMs ?? DEFAULT_WS_HEARTBEAT_MS;
        if (hb > 0) {
          this.heartbeat = setInterval(() => {
            for (const c of this.conns.values()) {
              if (!c.alive) { c.reason = 'error'; c.ws.terminate(); continue; }
              c.alive = false;
              c.ws.ping();
            }
          }, hb);
          this.heartbeat.unref();
        }
        resolve({ host, port, url: `${this.httpServer instanceof https.Server ? 'wss' : 'ws'}://${urlHost}:${port}` });
      });
    });
  }

  send(conn: ConnId, record: ServeRecord): void {
    const c = this.conns.get(conn);
    if (!c || c.ws.readyState !== WebSocket.OPEN) return;
    const data = JSON.stringify(record);
    // 读端停读而事件持续产生:该连接的未写出字节不能无界。超限 = 这个客户端已死,断它,别的连接照常
    if (c.ws.bufferedAmount + Buffer.byteLength(data, 'utf8') > this.opts.maxBufferedBytes) {
      c.reason = 'error';
      c.ws.terminate();
      return;
    }
    c.ws.send(data);
  }

  get connections(): number {
    return this.conns.size;
  }

  /** 向每个连接写 final 后以 1001 关闭;2s 内没关完的 terminate;最后停监听 */
  async close(final?: ServeRecord): Promise<void> {
    this.closing = true;
    if (this.heartbeat) clearInterval(this.heartbeat);
    const closes: Array<Promise<void>> = [];
    for (const c of this.conns.values()) {
      closes.push(new Promise<void>((resolve) => {
        const timer = setTimeout(() => { c.ws.terminate(); }, 2000);
        c.ws.once('close', () => { clearTimeout(timer); resolve(); });
        if (c.ws.readyState !== WebSocket.OPEN) { c.ws.terminate(); return; }
        const done = (): void => c.ws.close(1001, 'server shutdown');
        if (final) c.ws.send(JSON.stringify(final), () => done());
        else done();
      }));
    }
    await Promise.all(closes);
    await new Promise<void>((resolve) => { this.wss.close(() => resolve()); });
    await new Promise<void>((resolve) => { this.httpServer.close(() => resolve()); });
  }
}
