/**
 * `atomix serve` 的传输层抽象（docs/session-api-v1.md §9.2，S4a）。
 *
 * ServeServer 只依赖两个点:入口"某连接送来一条请求文本"、出口"向某连接写一条记录",外加连接的来去。
 * stdio 与 WebSocket 各实现一份 ServeTransport,协议内容(请求 / 响应 / 事件形状、校验、上限)与传输无关。
 *
 * stdio 适配器(StdioTransport)承接 S3 的 LineSplitter + NdjsonWriter:连接恒为一个('stdio'),
 * stdin 结束 → onClose('end'),写端失败 / 输出队列超限 → onClose('error');切行、单行上限、有序写队列、
 * 背压、flush 后才返回,全部原样保留。
 */
import type { ServeRecord } from './sessionTypes';

export type ConnId = string;
export type ConnCloseReason = 'end' | 'error';

export interface ServeTransport {
  /** 新连接(stdio 在 start 时触发一次) */
  onConnect(cb: (conn: ConnId) => void): void;
  /** 每条完整请求文本(已切帧、已做单条上限);conn 标识来源连接 */
  onMessage(cb: (conn: ConnId, text: string) => void): void;
  /** 连接断开:'end' = 对端正常结束;'error' = 写端失败 / 读端停读(背压超限)/ 协议层错误 */
  onClose(cb: (conn: ConnId, reason: ConnCloseReason) => void): void;
  /** 向某连接写一条记录;连接不存在或已死则丢弃 */
  send(conn: ConnId, record: ServeRecord): void;
  /** 关服务:停止接收,向每个连接写 final 记录,排空写队列后关闭 */
  close(final?: ServeRecord): Promise<void>;
  /** 当前连接数 */
  readonly connections: number;
}

export const STDIO_CONN: ConnId = 'stdio';

/** 输出队列缺省上限(与 DEFAULT_SERVE_LIMITS.maxOutputBytes 一致;这里不引 serve.ts 以免循环) */
export const DEFAULT_MAX_OUTPUT_BYTES = 32 * 1024 * 1024;

// ===== 输出:有序队列 + 背压 + 写端失败 =====

/**
 * stdout 是异步管道:process.exit 不等未 flush 的数据,消费方读得慢时会截断最后几条记录。
 * 这里维护有序队列,output.write 返回 false 就等 drain,flush() 在队列写空后才 resolve;
 * 写端出错 / 提前关闭后丢弃后续写入并通知 onFailure(→ 立即 shutdown,退出码 1)。
 */
export class NdjsonWriter {
  private queue: string[] = [];
  private queuedBytes = 0;
  private pumping = false;
  private failed: Error | null = null;
  private ended = false;
  private idle: Array<() => void> = [];
  private failResolve!: () => void;
  private readonly failSignal = new Promise<void>((r) => { this.failResolve = r; });
  onFailure: ((e: Error) => void) | null = null;

  constructor(private readonly output: NodeJS.WritableStream, private readonly maxQueuedBytes = DEFAULT_MAX_OUTPUT_BYTES) {
    output.on('error', (e: Error) => this.fail(e));
    // 写端在我们结束前被关(宿主退出):等同失败
    output.on('close', () => { if (!this.ended) this.fail(new Error('output stream closed')); });
  }

  private fail(e: Error): void {
    if (this.failed) return;
    this.failed = e;
    this.queue = [];
    this.queuedBytes = 0;
    this.failResolve(); // 唤醒正在等 write 回调的 pump
    this.onFailure?.(e);
  }

  get error(): Error | null {
    return this.failed;
  }

  /** 当前排队未写出的字节数(监控 / 测试) */
  get pendingBytes(): number {
    return this.queuedBytes;
  }

  write(rec: ServeRecord): void {
    if (this.failed) return;
    const line = JSON.stringify(rec) + '\n';
    const bytes = Buffer.byteLength(line, 'utf8');
    // 读端停读而事件持续产生:应用层队列不能无界。超限视同写端失败(没人在读 = 契约已破),立即关闭
    if (this.queuedBytes + bytes > this.maxQueuedBytes) {
      this.fail(new Error(`output queue exceeded the limit of ${this.maxQueuedBytes} bytes (the reader stopped reading)`));
      return;
    }
    this.queue.push(line);
    this.queuedBytes += bytes;
    void this.pump();
  }

  /**
   * 逐条写,每条都等 write 回调(数据已交给 OS)再写下一条:write 返回 false 时回调自然在 drain 后到,
   * 这一步同时覆盖了背压;写端失败时 failSignal 抢先 resolve,不会卡死
   */
  private async pump(): Promise<void> {
    if (this.pumping) return;
    this.pumping = true;
    try {
      while (this.queue.length && !this.failed) {
        const chunk = this.queue.shift()!;
        this.queuedBytes -= Buffer.byteLength(chunk, 'utf8');
        await Promise.race([
          new Promise<void>((resolve) => {
            this.output.write(chunk, (e?: Error | null) => { if (e) this.fail(e); resolve(); });
          }),
          this.failSignal,
        ]);
      }
    } finally {
      this.pumping = false;
      for (const r of this.idle.splice(0)) r();
    }
  }

  /** 队列写空且最后一条已交给 OS(或写端已失败)时 resolve */
  async flush(): Promise<void> {
    while (this.queue.length || this.pumping) {
      await new Promise<void>((resolve) => { this.idle.push(resolve); });
    }
  }

  /** 标记正常结束(之后的 close 事件不算失败) */
  end(): void {
    this.ended = true;
  }
}

// ===== 输入:增量切行 + 字节上限 =====

/**
 * readline 要把整行读进内存后才能检查长度,几百 MB 不带换行的输入会先把内存吃满。这里按 chunk 增量切行:
 * 累计字节超过上限就进入丢弃态,把当前行剩余字节全部扔掉直到下一个换行,再报一次 protocol 错误。
 * 按字节(0x0A)切,只对完整行做 utf8 解码,多字节字符跨 chunk 也不会切坏;行尾 \r 去掉(CRLF 兼容)。
 */
export class LineSplitter {
  private parts: Buffer[] = [];
  private lineBytes = 0;
  private dropping = false;

  constructor(
    private readonly maxLineBytes: number,
    private readonly onLine: (line: string) => void,
    private readonly onOversized: (bytes: number) => void,
  ) {}

  push(chunk: Buffer): void {
    let start = 0;
    while (start < chunk.length) {
      const nl = chunk.indexOf(0x0a, start);
      const end = nl === -1 ? chunk.length : nl;
      const piece = chunk.subarray(start, end);
      if (this.dropping) {
        this.lineBytes += piece.length;
      } else if (this.lineBytes + piece.length > this.maxLineBytes) {
        this.dropping = true;
        this.parts = [];
        this.lineBytes += piece.length;
      } else {
        this.parts.push(piece);
        this.lineBytes += piece.length;
      }
      if (nl === -1) break;
      this.flushLine();
      start = nl + 1;
    }
  }

  private flushLine(): void {
    if (this.dropping) {
      this.onOversized(this.lineBytes);
    } else {
      let line = Buffer.concat(this.parts).toString('utf8');
      if (line.endsWith('\r')) line = line.slice(0, -1);
      this.onLine(line);
    }
    this.parts = [];
    this.lineBytes = 0;
    this.dropping = false;
  }

  /** 输入结束:最后一行没有换行也要处理 */
  end(): void {
    if (this.lineBytes > 0) this.flushLine();
  }
}

// ===== stdio 适配器 =====

export interface StdioTransportOptions {
  input: NodeJS.ReadableStream;
  output: NodeJS.WritableStream;
  maxLineBytes: number;
  maxOutputBytes: number;
}

/**
 * 单连接('stdio')。start() 开始读 stdin 并触发一次 onConnect;stdin 结束 → onClose('end');
 * 写端失败 / 输出队列超限 → onClose('error')(之后所有写入被丢弃,error 属性非空,退出码由调用方定)。
 */
export class StdioTransport implements ServeTransport {
  private readonly writer: NdjsonWriter;
  private readonly splitter: LineSplitter;
  private connectCb: ((conn: ConnId) => void) | null = null;
  private messageCb: ((conn: ConnId, text: string) => void) | null = null;
  private closeCb: ((conn: ConnId, reason: ConnCloseReason) => void) | null = null;
  private open = false;
  /** 已收到 stdin 结束(排空中);此后写端失败仍要以 'error' 再通知一次,让排空升级为立即关闭 */
  private ended = false;
  private failed = false;
  private readonly onData: (chunk: Buffer | string) => void;
  private readonly onEnd: () => void;

  constructor(private readonly opts: StdioTransportOptions) {
    this.writer = new NdjsonWriter(opts.output, opts.maxOutputBytes);
    this.splitter = new LineSplitter(
      opts.maxLineBytes,
      (line) => this.messageCb?.(STDIO_CONN, line),
      (bytes) => this.writer.write({ type: 'response', id: null, ok: false, error: { type: 'protocol', message: `request exceeds the per-line limit of ${opts.maxLineBytes} bytes (${bytes} bytes discarded)` } }),
    );
    this.onData = (chunk) => this.splitter.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
    this.onEnd = () => { this.splitter.end(); this.closed('end'); };
    this.writer.onFailure = () => this.closed('error');
  }

  private closed(reason: ConnCloseReason): void {
    if (this.failed) return;
    if (reason === 'error') {
      this.failed = true;
    } else {
      if (this.ended) return;
      this.ended = true;
    }
    this.open = false;
    this.closeCb?.(STDIO_CONN, reason);
  }

  onConnect(cb: (conn: ConnId) => void): void { this.connectCb = cb; }
  onMessage(cb: (conn: ConnId, text: string) => void): void { this.messageCb = cb; }
  onClose(cb: (conn: ConnId, reason: ConnCloseReason) => void): void { this.closeCb = cb; }

  /** 开始读输入(回调须已注册) */
  start(): void {
    this.open = true;
    this.connectCb?.(STDIO_CONN);
    this.opts.input.on('data', this.onData);
    this.opts.input.once('end', this.onEnd);
    this.opts.input.once('error', this.onEnd);
  }

  send(_conn: ConnId, record: ServeRecord): void {
    this.writer.write(record);
  }

  get connections(): number {
    return this.open ? 1 : 0;
  }

  /** 写端是否已失败(退出码 1) */
  get error(): Error | null {
    return this.writer.error;
  }

  async close(final?: ServeRecord): Promise<void> {
    this.opts.input.off('data', this.onData);
    this.opts.input.off('end', this.onEnd);
    this.opts.input.off('error', this.onEnd);
    if (final) this.writer.write(final);
    await this.writer.flush();
    this.writer.end();
    this.open = false;
  }
}
