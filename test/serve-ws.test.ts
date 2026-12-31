/**
 * `atomix serve --listen`:WebSocket 传输测试(docs/session-api-v1.md §9,S4b / S4c)。
 * 真 ws 客户端连 127.0.0.1:0:stdout ready 带 listen、token 握手(401 / Bearer / ?token=)、Origin 403、
 * 连接数 503、binary 帧 protocol、超帧 1009、全套协议在 ws 上跑、多连接持有者 / forbidden / 事件只推持有者、
 * 断线保留 + attach 回放 + dropped、TTL 到期 force close、detach-ttl 0、慢读端断该连接不影响别的连接、
 * stdin 结束即关 / --detached、idle-exit、shutdown 向每个连接写 shutdown 记录。
 */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { PassThrough } from 'stream';
import WebSocket from 'ws';
import type { AtomixSession } from '../src/session';
import type { ServeRecord, ServeResponse, ServeEventRecord, OpenSessionOptions, ServeServerRecord } from '../src/sessionTypes';
import type { ServeLimits, ServeListenOptions } from '../src/serve';

type Listener = (d: unknown) => void;

interface Behavior {
  neverIdle?: boolean;
  /** idle 前先延迟(毫秒),用来制造"持有者断线时 send 还在跑" */
  delayMs?: number;
  /** 每次 send 发多少条 text 事件,每条 delta 多大(制造大量输出) */
  bulk?: { events: number; deltaBytes: number };
  /** send 先发权限请求并问 opts.permissionPolicy,决定写进回复(echo:<input>:<decision>) */
  permission?: boolean;
  /** send 先发 AskUser 请求并问 opts.questionPolicy,答案写进回复(echo:<input>:<answer|skipped>) */
  question?: boolean;
}

function makeFakeSession(opts: OpenSessionOptions, behavior: Behavior = {}): AtomixSession {
  const listeners = new Map<string, Set<Listener>>();
  const emit = (ev: string, d: unknown) => { for (const l of [...(listeners.get(ev) ?? [])]) l(d); };
  let disposed = false;
  let abortCurrent: ((err: { type: string; message: string }) => void) | null = null;
  let injectInFlight: ((text: string) => void) | null = null; // 进行中的 send 登记;没有 = 空闲(inject 返回 false)
  let modalSeq = 0;
  let turnNo = 0;
  const core = {
    on(ev: string, l: Listener) { (listeners.get(ev) ?? listeners.set(ev, new Set()).get(ev)!).add(l); return core; },
    once(ev: string, l: Listener) { const w: Listener = (d) => { core.off(ev, w); l(d); }; return core.on(ev, w); },
    off(ev: string, l: Listener) { listeners.get(ev)?.delete(l); return core; },
    updatePermissionMode() {}, getPermissionMode: () => opts.permissionMode ?? 'free-style',
    interruptSession() {}, getCurrentSessionId: () => opts.sessionId ?? 'gen',
    respondToToolPermission() {}, respondToAskQuestion() {}, respondToForm() {},
    async dispose() { disposed = true; },
  };
  return {
    core: core as never,
    cwd: opts.cwd,
    harness: opts.harness ?? 'base',
    permissionMode: opts.permissionMode ?? 'free-style',
    model: { main: 'alpha[p1]', quick: 'alpha[p1]' },
    ready: { workingDir: opts.cwd, sessionId: opts.sessionId ?? 'gen', historyLoaded: false, usage: { useTokens: 0, maxTokens: 10, promptTokens: 0 }, projectInputHistory: [] },
    notes: [],
    noteItems: [],
    listBackgroundTasks() { return []; },
    async killBackgroundTask() { return undefined; },
    detachBackgroundTask() { return undefined; },
    backgroundCurrentCommand() { return false; },
    get sessionId() { return opts.sessionId ?? 'gen'; },
    inject(text) {
      if (disposed || !injectInFlight) return false;
      injectInFlight(text);
      emit('input:queued', { agentId: 'main', text, pending: 1 });
      return true;
    },
    // 模态 / 轮次的最小模拟(协议层测试用):modal 立即回执并按 inject / send 交付;turns 从 processing 状态推;quick 回显
    modal(label, text) {
      if (!/^[a-z][a-z0-9-]{0,15}$/.test(label)) throw new Error(`invalid modal label: ${label}`);
      const seq = ++modalSeq;
      const line = `[${label}] ${text}`;
      const mode = injectInFlight ? 'inject' : 'send';
      if (mode === 'inject') this.inject(line); else void this.send(line).catch(() => undefined);
      emit('modal_delivered', { type: 'modal_delivered', mode, seqs: [seq], labels: [label], chars: text.length });
      return { seq, file: '/tmp/modal.md', lines: [1, 1], queued: true, flushAt: Date.now() };
    },
    beginSwitch() { return () => undefined; },
    holdForDiverge() { return 1; },
    async releaseDivergeHold(generation: number) { return { generation, segments: [] }; },
    interrupt(expectedTurn) {
      const turn = turnNo;
      if (expectedTurn !== undefined && expectedTurn !== turn) return { interrupted: false, turn, reason: 'stale' };
      if (!injectInFlight) return { interrupted: false, turn, reason: 'idle' };
      abortCurrent?.({ type: 'aborted', message: 'interrupted' });
      return { interrupted: true, turn };
    },
    get turns() { return { turn: turnNo, processing: !!injectInFlight, lastOutcome: null }; },
    quick: async (o) => `quick:${o.prompt}`,
    submitInteractive: async () => ({ mode: 'send' as const }),
    send(input, sendOpts = {}) {
      if (disposed) return Promise.reject(new Error('session 已释放'));
      return new Promise((resolve) => {
        let done = false;
        let last = `echo:${input}`;
        const injected: string[] = [];
        injectInFlight = (t) => injected.push(t);
        const finish = (error?: { type: string; message: string }) => {
          if (done) return;
          done = true;
          abortCurrent = null;
          injectInFlight = null;
          resolve({ text: error ? '' : last, texts: error ? [] : [last], blocked: [], ...(error ? { error } : {}) });
        };
        abortCurrent = finish;
        sendOpts.signal?.addEventListener('abort', () => finish({ type: 'aborted', message: '调用方中止' }), { once: true });
        turnNo += 1;
        emit('state:update', { state: 'processing' });
        const body = (suffix = ''): void => {
          if (done) return;
          if (behavior.bulk) {
            const delta = 'x'.repeat(behavior.bulk.deltaBytes);
            for (let i = 0; i < behavior.bulk.events; i++) emit('message:text:chunk', { content: delta, delta });
          } else {
            emit('message:text:chunk', { content: 'e', delta: 'e' });
          }
          for (const t of injected.splice(0)) { emit('input:injected', { agentId: 'main', text: t, mode: 'tool_result' }); suffix += `+inj:${t}`; }
          last = `echo:${input}${suffix}`;
          emit('message:complete', { agentId: 'main', content: last, hasToolCalls: false });
          if (!behavior.neverIdle) { emit('state:update', { state: 'idle' }); finish(); }
        };
        if (behavior.permission) {
          const req = { agentId: 'main', toolName: 'Bash', title: 'rm -rf /', content: 'danger', options: { agree: '同意', refuse: '拒绝' } };
          emit('tool:permission:request', req);
          const policy = opts.permissionPolicy;
          void Promise.resolve(policy ? policy(req) : 'deny').then((d) => body(`:${d}`), () => body(':deny'));
        } else if (behavior.question) {
          const req = { agentId: 'main', questions: [{ question: 'q?', header: 'h', options: [{ label: 'A', description: 'a' }, { label: 'B', description: 'b' }], multiSelect: false }] };
          emit('ask:question:request', req);
          const policy = opts.questionPolicy;
          void Promise.resolve(policy ? policy(req) : {}).then((a) => body(`:${a['q?'] ?? 'skipped'}`), () => body(':skipped'));
        } else if (behavior.delayMs) setTimeout(() => body(), behavior.delayMs);
        else setImmediate(() => body());
      });
    },
    on(ev, l) { core.on(ev, l as Listener); },
    off(ev, l) { core.off(ev, l as Listener); },
    async dispose() {
      disposed = true;
      abortCurrent?.({ type: 'disposed', message: 'session 已释放' });
    },
  };
}

/** 一个 ws 客户端:records 收全部记录;request 发请求并等同 id 响应 */
class Client {
  readonly records: ServeRecord[] = [];
  private waiters: Array<() => void> = [];
  readonly closed: Promise<{ code: number; reason: string }>;
  constructor(readonly ws: WebSocket) {
    ws.on('message', (data) => {
      this.records.push(JSON.parse(data.toString()) as ServeRecord);
      for (const w of this.waiters.splice(0)) w();
    });
    this.closed = new Promise((resolve) => ws.on('close', (code, reason) => resolve({ code, reason: reason.toString() })));
  }
  static connect(url: string, opts: { token?: string; bearer?: string; origin?: string } = {}): Promise<Client> {
    return new Promise((resolve, reject) => {
      const full = opts.token !== undefined ? `${url}/?token=${encodeURIComponent(opts.token)}` : url;
      const headers: Record<string, string> = {};
      if (opts.bearer) headers.Authorization = `Bearer ${opts.bearer}`;
      if (opts.origin) headers.Origin = opts.origin;
      const ws = new WebSocket(full, { headers });
      const c = new Client(ws);
      ws.once('open', () => resolve(c));
      ws.once('error', reject);
      ws.once('unexpected-response', (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
    });
  }
  /** 等到某条记录出现 */
  waitFor<T extends ServeRecord>(pred: (r: ServeRecord) => boolean): Promise<T> {
    return new Promise((resolve) => {
      const check = (): boolean => { const r = this.records.find(pred); if (r) { resolve(r as T); return true; } return false; };
      const again = (): void => { if (!check()) this.waiters.push(again); };
      if (!check()) this.waiters.push(again);
    });
  }
  waitReady(): Promise<ServeServerRecord> {
    return this.waitFor((r) => r.type === 'server' && r.status === 'ready');
  }
  send(req: unknown): void { this.ws.send(JSON.stringify(req)); }
  request(id: string | number, op: string, params?: unknown): Promise<ServeResponse> {
    this.send({ id, op, params });
    return this.waitFor<ServeResponse>((r) => r.type === 'response' && r.id === id);
  }
  events(session?: string): ServeEventRecord[] {
    return this.records.filter((r): r is ServeEventRecord => r.type === 'event' && (session === undefined || r.session === session));
  }
  close(): Promise<unknown> { this.ws.close(); return this.closed; }
  terminate(): Promise<unknown> { this.ws.terminate(); return this.closed; }
}

interface Server {
  url: string;
  token: string;
  ready: ServeServerRecord;
  stdout: ServeRecord[];
  input: PassThrough;
  opened: OpenSessionOptions[];
  done: Promise<number>;
  connect(opts?: { token?: string; bearer?: string; origin?: string }): Promise<Client>;
}

interface ServerOptions {
  behavior?: Behavior;
  limits?: Partial<ServeLimits>;
  listen?: Partial<ServeListenOptions>;
  openError?: string;
  /** opener 延迟(制造 open 在途) */
  openDelayMs?: number;
}

async function startServer(o: ServerOptions = {}): Promise<Server> {
  const { runServe } = await import('../src/serve');
  const input = new PassThrough();
  const output = new PassThrough();
  const stdout: ServeRecord[] = [];
  let buf = '';
  const readyP = new Promise<ServeServerRecord>((resolve) => {
    output.on('data', (chunk: Buffer) => {
      buf += chunk.toString();
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const rec = JSON.parse(buf.slice(0, nl)) as ServeRecord;
        stdout.push(rec);
        buf = buf.slice(nl + 1);
        if (rec.type === 'server' && rec.status === 'ready') resolve(rec);
      }
    });
  });
  const opened: OpenSessionOptions[] = [];
  const done = runServe({
    cwd: '/default',
    version: '9.9.9',
    input,
    output,
    limits: o.limits,
    listen: { host: '127.0.0.1', port: 0, heartbeatMs: 0, ...o.listen },
    deps: {
      open: async (opts) => {
        if (o.openError) throw new Error(o.openError);
        if (o.openDelayMs) await sleep(o.openDelayMs);
        opened.push(opts);
        return makeFakeSession(opts, o.behavior);
      },
      listHistory: () => [],
      listHarnesses: () => ['base'],
      isDirectory: () => true,
    },
  });
  const ready = await Promise.race([readyP, done.then(() => { throw new Error('server stopped before ready'); })]);
  const url = ready.listen!.url;
  const token = ready.listen!.token ?? '';
  return {
    url, token, ready, stdout, input, opened, done,
    connect: async (opts = {}) => {
      const c = await Client.connect(url, opts.token === undefined && opts.bearer === undefined ? { ...opts, token } : opts);
      await c.waitReady();
      return c;
    },
  };
}

function ok<T>(r: ServeResponse): T {
  assert.equal(r.ok, true, JSON.stringify(r));
  return (r as unknown as { result: T }).result;
}
function err(r: ServeResponse): { type: string; message: string } {
  assert.equal(r.ok, false, JSON.stringify(r));
  return (r as { error: { type: string; message: string } }).error;
}
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

test('serve-ws:stdout ready 带 listen{url,token};连接后首条 ready;全套协议在 ws 上跑;shutdown 向连接写 shutdown 并 1001 关闭', async () => {
  const s = await startServer();
  assert.match(s.url, /^ws:\/\/127\.0\.0\.1:\d+$/);
  assert.ok(s.token.length >= 24);
  assert.deepEqual(s.ready, { type: 'server', status: 'ready', version: '9.9.9', pid: process.pid, cwd: '/default', listen: { url: s.url, token: s.token } });

  const c = await s.connect();
  assert.deepEqual(c.records[0], { type: 'server', status: 'ready', version: '9.9.9', pid: process.pid, cwd: '/default', limits: { maxRequestBytes: 1024 * 1024 } });

  const open = ok<{ sessionId: string; owned: boolean; detached: boolean; pending: number }>(await c.request(1, 'session.open', { sessionId: 'a', harness: 'p' }));
  assert.equal(open.sessionId, 'a');
  assert.equal(open.owned, true);
  assert.equal(open.detached, false);
  assert.equal(s.opened[0].multiSession, true);

  const sent = ok<{ text: string }>(await c.request('s1', 'session.send', { session: 'a', input: 'hi' }));
  assert.equal(sent.text, 'echo:hi');
  assert.deepEqual(c.events('a').map((e) => e.event.type), ['state', 'text', 'message', 'state']);
  assert.ok(c.records.findIndex((r) => r.type === 'event') < c.records.findIndex((r) => r.type === 'response' && r.id === 's1'));

  // 帧内带换行也按整帧解析
  c.ws.send('{"id":"nl",\n"op":"server.ping"}\n');
  const ping = ok<{ pong: true; sessions: number }>(await c.waitFor((r) => r.type === 'response' && r.id === 'nl'));
  assert.equal(ping.sessions, 1);
  assert.deepEqual(ok(await c.request(2, 'harness.list')), { harnesses: ['base'] });
  assert.equal(ok<{ cwd: string }>(await c.request(3, 'history.list')).cwd, '/default');
  assert.deepEqual(ok(await c.request(4, 'session.close', { session: 'a' })), { sessionId: 'a', closed: true });
  assert.equal(err(await c.request(5, 'session.send', { session: 'a', input: 'x' })).type, 'not_found');

  assert.deepEqual(ok(await c.request(9, 'server.shutdown')), { shutdown: true });
  const closed = await c.closed;
  assert.equal(closed.code, 1001);
  const last = c.records[c.records.length - 1] as ServeServerRecord;
  assert.equal(last.status, 'shutdown');
  assert.equal(await s.done, 0);
  assert.equal((s.stdout[s.stdout.length - 1] as ServeServerRecord).status, 'shutdown');
});

test('serve-ws:鉴权 —— 无 token / 错 token 401;Bearer 头可;Origin 缺省 403、allow-origin 放行;maxConnections 超限 503;--token-file 不回传', async () => {
  const s = await startServer({ listen: { maxConnections: 2, allowOrigins: ['http://ok.example'] } });
  await assert.rejects(Client.connect(s.url), /HTTP 401/);
  await assert.rejects(Client.connect(s.url, { token: 'wrong' }), /HTTP 401/);
  await assert.rejects(Client.connect(s.url, { token: s.token, origin: 'http://evil.example' }), /HTTP 403/);
  const a = await Client.connect(s.url, { bearer: s.token });
  await a.waitReady();
  const b = await Client.connect(s.url, { token: s.token, origin: 'HTTP://OK.example' });
  await b.waitReady();
  await assert.rejects(Client.connect(s.url, { token: s.token }), /HTTP 503/);
  await a.close();
  await sleep(10);
  const c = await s.connect(); // 释放后又能连
  ok(await c.request(1, 'server.ping'));
  ok(await c.request(2, 'server.shutdown'));
  assert.equal(await s.done, 0);

  const os = await import('os');
  const fs = await import('fs');
  const pathMod = await import('path');
  const dir = fs.mkdtempSync(pathMod.join(os.tmpdir(), 'atomix-ws-'));
  const tokenFile = pathMod.join(dir, 'token');
  const s2 = await startServer({ listen: { tokenFile } });
  assert.equal(s2.ready.listen!.token, undefined);
  assert.equal(s2.ready.listen!.tokenFile, tokenFile);
  const fileToken = fs.readFileSync(tokenFile, 'utf8').trim();
  assert.equal(fs.statSync(tokenFile).mode & 0o777, 0o600);
  const c2 = await s2.connect({ token: fileToken });
  ok(await c2.request(1, 'server.shutdown'));
  assert.equal(await s2.done, 0);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('serve-ws:binary 帧 → protocol;超单帧上限 → 1009 断该连接,别的连接不受影响;id 按连接去重', async () => {
  const s = await startServer({ limits: { maxLineBytes: 128 } });
  const a = await s.connect();
  const b = await s.connect();
  a.ws.send(Buffer.from('{"id":1,"op":"server.ping"}'));
  const bin = await a.waitFor<ServeResponse>((r) => r.type === 'response' && r.id === null);
  assert.equal(err(bin).type, 'protocol');
  // 同 id 在两个连接上互不干扰
  ok(await a.request(7, 'server.ping'));
  ok(await b.request(7, 'server.ping'));
  a.ws.send(JSON.stringify({ id: 2, op: 'server.ping', params: { pad: 'x'.repeat(200) } }));
  const closed = await a.closed;
  assert.equal(closed.code, 1009);
  ok(await b.request(8, 'server.ping'));
  ok(await b.request(9, 'server.shutdown'));
  assert.equal(await s.done, 0);
});

test('serve-ws:多连接 —— 事件只推持有者;非持有者 send/interrupt/close forbidden;list 的 owned/detached;attach 有主 conflict', async () => {
  const s = await startServer();
  const a = await s.connect();
  const b = await s.connect();
  ok(await a.request(1, 'session.open', { sessionId: 'sa' }));
  ok(await b.request(1, 'session.open', { sessionId: 'sb' }));
  ok(await a.request(2, 'session.send', { session: 'sa', input: 'x' }));
  ok(await b.request(2, 'session.send', { session: 'sb', input: 'y' }));
  assert.equal(a.events('sa').length, 4);
  assert.equal(a.events('sb').length, 0);
  assert.equal(b.events('sb').length, 4);
  assert.equal(b.events('sa').length, 0);

  assert.equal(err(await b.request(3, 'session.send', { session: 'sa', input: 'z' })).type, 'forbidden');
  assert.equal(err(await b.request(4, 'session.interrupt', { session: 'sa' })).type, 'forbidden');
  assert.equal(err(await b.request(5, 'session.close', { session: 'sa' })).type, 'forbidden');
  assert.equal(err(await b.request(6, 'session.attach', { session: 'sa' })).type, 'conflict');
  assert.equal(err(await a.request(6, 'session.attach', { session: 'sa' })).type, 'conflict'); // 自己持有也不重复 attach
  assert.equal(err(await b.request(7, 'session.open', { sessionId: 'sa' })).type, 'conflict');

  const la = ok<{ sessions: Array<{ sessionId: string; owned: boolean; detached: boolean }> }>(await a.request(8, 'session.list'));
  assert.deepEqual(la.sessions.map((x) => [x.sessionId, x.owned, x.detached]), [['sa', true, false], ['sb', false, false]]);
  const lb = ok<{ sessions: Array<{ sessionId: string; owned: boolean }> }>(await b.request(8, 'session.list'));
  assert.deepEqual(lb.sessions.map((x) => [x.sessionId, x.owned]), [['sa', false], ['sb', true]]);

  ok(await a.request(9, 'server.shutdown')); // 任一连接可 shutdown
  assert.equal((await b.closed).code, 1001);
  assert.equal(await s.done, 0);
});

test('serve-ws:session.inject —— 进行中的 send 排队注入,事件只推持有者;非持有者 forbidden;空闲 queued:false', async () => {
  const s = await startServer({ behavior: { delayMs: 40 } });
  const a = await s.connect();
  const b = await s.connect();
  ok(await a.request(1, 'session.open', { sessionId: 'sa' }));
  assert.deepEqual(ok(await a.request(2, 'session.inject', { session: 'sa', input: 'early' })), { sessionId: 'sa', queued: false });
  const sendP = a.request(3, 'session.send', { session: 'sa', input: 'work' });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(err(await b.request(1, 'session.inject', { session: 'sa', input: 'hijack' })).type, 'forbidden');
  assert.deepEqual(ok(await a.request(4, 'session.inject', { session: 'sa', input: 'also tests' })), { sessionId: 'sa', queued: true });
  assert.equal(ok<{ text: string }>(await sendP).text, 'echo:work+inj:also tests');
  const types = a.events('sa').map((e) => e.event.type);
  assert.ok(types.includes('input_queued') && types.includes('input_injected'), types.join(','));
  assert.equal(b.events('sa').length, 0);
  ok(await a.request(9, 'server.shutdown'));
  assert.equal(await s.done, 0);
});

test('serve-ws:断线保留 —— 持有者断线后 send 跑完、事件缓冲;attach 回放条数正确、之后正常推送;open 同 id 提示 attach', async () => {
  const s = await startServer({ behavior: { delayMs: 40 }, limits: { detachTtlMs: 5000 } });
  const a = await s.connect();
  ok(await a.request(1, 'session.open', { sessionId: 'sa' }));
  a.send({ id: 2, op: 'session.send', params: { session: 'sa', input: 'slow' } });
  await sleep(5); // processing 事件已推给 a
  await a.terminate();
  await sleep(80); // send 在无主期间跑完:text / message / state(idle) 进缓冲

  const b = await s.connect();
  const l = ok<{ sessions: Array<{ sessionId: string; owned: boolean; detached: boolean; pending: number }> }>(await b.request(1, 'session.list'));
  assert.deepEqual(l.sessions, [{ ...l.sessions[0], sessionId: 'sa', owned: false, detached: true, pending: 0 }]);
  assert.equal(err(await b.request(2, 'session.send', { session: 'sa', input: 'x' })).type, 'forbidden');
  assert.match(err(await b.request(3, 'session.open', { sessionId: 'sa' })).message, /attach/);

  const at = ok<{ sessionId: string; owned: boolean; detached: boolean; replayed: number; dropped: number }>(await b.request(4, 'session.attach', { session: 'sa' }));
  assert.equal(at.replayed, 3);
  assert.equal(at.dropped, 0);
  assert.equal(at.owned, true);
  assert.equal(at.detached, false);
  assert.deepEqual(b.events('sa').map((e) => e.event.type), ['text', 'message', 'state']);
  assert.ok(b.records.findIndex((r) => r.type === 'event') < b.records.findIndex((r) => r.type === 'response' && r.id === 4));

  ok(await b.request(5, 'session.send', { session: 'sa', input: 'again' }));
  assert.equal(b.events('sa').length, 7);
  ok(await b.request(6, 'server.shutdown'));
  assert.equal(await s.done, 0);
});

test('serve-ws:缓冲超限 → 丢最早的,attach 先报 dropped 事件;TTL 到期 force close;detach-ttl 0 断线即关', async () => {
  // maxOutputBytes 2000 → 缓冲上限 500 字节;每条 text 事件约 90 字节
  const s = await startServer({ behavior: { bulk: { events: 20, deltaBytes: 40 } }, limits: { maxOutputBytes: 2000, detachTtlMs: 150 } });
  const a = await s.connect();
  ok(await a.request(1, 'session.open', { sessionId: 'sa' }));
  ok(await a.request(2, 'session.open', { sessionId: 'sb' }));
  await a.terminate();
  await sleep(10);
  // 无主期间用另一个连接不能 send;要产生事件得先接管……所以这里用 attach → send → 断线的顺序制造缓冲
  const b = await s.connect();
  ok(await b.request(1, 'session.attach', { session: 'sa' }));
  ok(await b.request(2, 'session.attach', { session: 'sb' }));
  await b.terminate();
  await sleep(10);
  // 走 TTL:150ms 后两个会话被 force close
  await sleep(200);
  const c = await s.connect();
  assert.deepEqual(ok(await c.request(1, 'session.list')), { sessions: [] });
  assert.equal(err(await c.request(2, 'session.attach', { session: 'sa' })).type, 'not_found');

  // 缓冲超限:持有者断线时 send 还在跑,bulk 事件全进缓冲
  const s2 = await startServer({ behavior: { bulk: { events: 20, deltaBytes: 40 }, delayMs: 30 }, limits: { maxOutputBytes: 2000, detachTtlMs: 5000 } });
  const d = await s2.connect();
  ok(await d.request(1, 'session.open', { sessionId: 'x' }));
  d.send({ id: 2, op: 'session.send', params: { session: 'x', input: 'bulk' } });
  await sleep(5);
  await d.terminate();
  await sleep(60);
  const e = await s2.connect();
  const at = ok<{ replayed: number; dropped: number }>(await e.request(1, 'session.attach', { session: 'x' }));
  assert.ok(at.dropped > 0, JSON.stringify(at));
  assert.ok(at.replayed > 0 && at.replayed < 22);
  const evs = e.events('x');
  assert.deepEqual(evs[0].event, { type: 'dropped', count: at.dropped });
  assert.equal(evs.length, at.replayed + 1);
  assert.equal(evs[evs.length - 1].event.type, 'state'); // 最新的保住了
  ok(await e.request(9, 'server.shutdown'));
  assert.equal(await s2.done, 0);
  ok(await c.request(9, 'server.shutdown'));
  assert.equal(await s.done, 0);

  // detach-ttl 0:断线即关
  const s3 = await startServer({ limits: { detachTtlMs: 0 } });
  const f = await s3.connect();
  ok(await f.request(1, 'session.open', { sessionId: 'z' }));
  await f.terminate();
  await sleep(20);
  const g = await s3.connect();
  assert.deepEqual(ok(await g.request(1, 'session.list')), { sessions: [] });
  ok(await g.request(2, 'server.shutdown'));
  assert.equal(await s3.done, 0);
});

test('serve-ws:慢读端(停止读取)超每连接输出上限 → 断该连接;别的连接记录一条不丢', async () => {
  const s = await startServer({ behavior: { bulk: { events: 8, deltaBytes: 64 * 1024 } }, limits: { maxOutputBytes: 256 * 1024 } });
  const slow = await s.connect();
  const fast = await s.connect();
  ok(await slow.request(1, 'session.open', { sessionId: 'slow' }));
  ok(await fast.request(1, 'session.open', { sessionId: 'fast' }));
  // 客户端停读:socket pause 后内核缓冲填满,服务端 bufferedAmount 涨过上限
  const sock = (slow.ws as unknown as { _socket: { pause(): void; resume(): void } })._socket;
  sock.pause();
  for (let i = 0; i < 40; i++) slow.send({ id: 100 + i, op: 'session.send', params: { session: 'slow', input: `m${i}` } });
  // 慢读端自己读不到关闭帧(socket 已 pause),从另一个连接看它持有的会话是否变成无主
  let detached = false;
  for (let i = 0; i < 100 && !detached; i++) {
    await sleep(50);
    const l = ok<{ sessions: Array<{ sessionId: string; detached: boolean }> }>(await fast.request(`p${i}`, 'session.list'));
    detached = l.sessions.find((x) => x.sessionId === 'slow')?.detached ?? false;
  }
  assert.ok(detached, '慢读端应被断开,其会话进入无主态');
  for (let i = 0; i < 5; i++) ok(await fast.request(200 + i, 'session.send', { session: 'fast', input: `f${i}` }));
  assert.equal(fast.events('fast').length, 5 * (8 + 3));
  sock.resume();
  await slow.closed;
  ok(await fast.request(301, 'server.shutdown'));
  assert.equal(await s.done, 0);
});

test('serve-ws:退出条件 —— stdin 结束即立即关(挂住的 send 以 disposed 结算);--detached 不随 stdin;idle-exit 无连接无会话超时退出', async () => {
  const s = await startServer({ behavior: { neverIdle: true } });
  const a = await s.connect();
  ok(await a.request(1, 'session.open', { sessionId: 'h' }));
  a.send({ id: 2, op: 'session.send', params: { session: 'h', input: 'hang' } });
  await sleep(10);
  s.input.end();
  const r = await a.waitFor<ServeResponse>((x) => x.type === 'response' && x.id === 2);
  assert.equal(ok<{ error?: { type: string } }>(r).error?.type, 'disposed');
  assert.equal((await a.closed).code, 1001);
  assert.equal(await s.done, 0);

  const s2 = await startServer({ listen: { exitOnStdinEnd: false, idleExitMs: 80 } });
  s2.input.end();
  const b = await s2.connect(); // stdin 结束后仍活着
  ok(await b.request(1, 'session.open', { sessionId: 'i' }));
  await sleep(150); // 有连接 / 有会话:不退出
  ok(await b.request(2, 'session.close', { session: 'i' }));
  await sleep(150); // 有连接无会话:仍不退出
  ok(await b.request(3, 'server.ping'));
  await b.close();
  const t0 = Date.now();
  assert.equal(await s2.done, 0); // 无连接无会话 80ms 后退出
  assert.ok(Date.now() - t0 < 2000);
});

test('serve-ws:parseListenAddress / isLoopbackHost', async () => {
  const { parseListenAddress, isLoopbackHost } = await import('../src/serveWs');
  assert.deepEqual(parseListenAddress('127.0.0.1:7777'), { host: '127.0.0.1', port: 7777 });
  assert.deepEqual(parseListenAddress('7777'), { host: '127.0.0.1', port: 7777 });
  assert.deepEqual(parseListenAddress('[::1]:0'), { host: '::1', port: 0 });
  assert.deepEqual(parseListenAddress('0.0.0.0:80'), { host: '0.0.0.0', port: 80 });
  assert.equal(parseListenAddress('nope'), null);
  assert.equal(parseListenAddress(':7777'), null);
  assert.equal(parseListenAddress('h:99999'), null);
  assert.equal(isLoopbackHost('127.0.0.1'), true);
  assert.equal(isLoopbackHost('127.5.6.7'), true);
  assert.equal(isLoopbackHost('localhost'), true);
  assert.equal(isLoopbackHost('::1'), true);
  assert.equal(isLoopbackHost('0.0.0.0'), false);
  assert.equal(isLoopbackHost('192.168.1.2'), false);
});

test('serve-ws:评审修复 —— attach 等 open 期间连接已断:不写成持有者,会话仍可被接管;单条超大事件也丢并计入 dropped', async () => {
  const s = await startServer({ openDelayMs: 100, limits: { detachTtlMs: 5000 } });
  const a = await s.connect();
  const b = await s.connect();
  a.send({ id: 1, op: 'session.open', params: { sessionId: 'x' } });
  await sleep(10);
  b.send({ id: 1, op: 'session.attach', params: { session: 'x' } }); // 排在在途 open 之后
  await sleep(10);
  await a.terminate();
  await b.terminate();
  await sleep(150); // open 完成:a 已断 → 无主;b 的 attach 醒来发现自己也断了 → 不能接管
  const c = await s.connect();
  const l = ok<{ sessions: Array<{ sessionId: string; owned: boolean; detached: boolean }> }>(await c.request(1, 'session.list'));
  assert.deepEqual(l.sessions.map((x) => [x.sessionId, x.owned, x.detached]), [['x', false, true]]);
  const at = ok<{ owned: boolean; replayed: number }>(await c.request(2, 'session.attach', { session: 'x' }));
  assert.equal(at.owned, true);
  ok(await c.request(3, 'server.shutdown'));
  assert.equal(await s.done, 0);

  // 单条 4000 字节的 text 事件 > 缓冲上限 500:直接丢,message / state 保住
  const s2 = await startServer({ behavior: { bulk: { events: 1, deltaBytes: 4000 }, delayMs: 30 }, limits: { maxOutputBytes: 2000, detachTtlMs: 5000 } });
  const d = await s2.connect();
  ok(await d.request(1, 'session.open', { sessionId: 'y' }));
  d.send({ id: 2, op: 'session.send', params: { session: 'y', input: 'big' } });
  await sleep(5);
  await d.terminate();
  await sleep(60);
  const e = await s2.connect();
  const at2 = ok<{ replayed: number; dropped: number }>(await e.request(1, 'session.attach', { session: 'y' }));
  assert.equal(at2.dropped, 1);
  assert.equal(at2.replayed, 2);
  assert.deepEqual(e.events('y').map((x) => x.event.type), ['dropped', 'message', 'state']);
  ok(await e.request(9, 'server.shutdown'));
  assert.equal(await s2.done, 0);
});

test('serve-ws:权限往返(S5)—— ask 模式只有持有者能 permit;无主期间一律 deny;接管后回放里能看到结果', async () => {
  const s = await startServer({ behavior: { permission: true }, limits: { detachTtlMs: 5000 } });
  const a = await s.connect();
  const b = await s.connect();
  ok(await a.request(1, 'session.open', { sessionId: 'p', permissionPrompt: 'ask' }));
  a.send({ id: 2, op: 'session.send', params: { session: 'p', input: 'rm' } });
  const req = await a.waitFor<ServeEventRecord>((r) => r.type === 'event' && r.event.type === 'permission_request');
  const requestId = (req.event as { requestId: string }).requestId;
  assert.ok(requestId);
  assert.equal(b.events('p').length, 0); // 请求只推给持有者
  assert.equal(err(await b.request(1, 'session.permit', { session: 'p', requestId, decision: 'allow' })).type, 'forbidden');
  ok(await a.request(3, 'session.permit', { session: 'p', requestId, decision: 'allow' }));
  assert.equal(ok<{ text: string }>(await a.waitFor((r) => r.type === 'response' && r.id === 2)).text, 'echo:rm:allow');

  // 持有者在等应答时断线 → 立即 deny,send 跑完,结果进缓冲
  a.send({ id: 4, op: 'session.send', params: { session: 'p', input: 'rm2' } });
  await a.waitFor((r) => r.type === 'event' && r.event.type === 'permission_request' && (r.event as { requestId: string }).requestId !== requestId);
  await a.terminate();
  await sleep(30);
  const at = ok<{ replayed: number }>(await b.request(2, 'session.attach', { session: 'p' }));
  assert.ok(at.replayed >= 2);
  const msg = b.events('p').find((x) => x.event.type === 'message')?.event as { content: string } | undefined;
  assert.equal(msg?.content, 'echo:rm2:deny');
  // 接管后新的权限请求推给新持有者
  b.send({ id: 5, op: 'session.send', params: { session: 'p', input: 'rm3' } });
  const req3 = await b.waitFor<ServeEventRecord>((r) => r.type === 'event' && r.event.type === 'permission_request');
  ok(await b.request(6, 'session.permit', { session: 'p', requestId: (req3.event as { requestId: string }).requestId, decision: 'deny' }));
  assert.equal(ok<{ text: string }>(await b.waitFor((r) => r.type === 'response' && r.id === 5)).text, 'echo:rm3:deny');
  ok(await b.request(9, 'server.shutdown'));
  assert.equal(await s.done, 0);
});

test('serve-ws:薄客户端 connectServe —— ws:token 握手、request / 事件 / ServeRequestError、服务端 shutdown 时在途请求以 closed 拒绝', async () => {
  const { connectServe, ServeRequestError } = await import('../src/serveClient');
  const s = await startServer({ behavior: { neverIdle: true } });
  await assert.rejects(connectServe(s.url, { token: 'bad' }), /401/);
  const c = await connectServe(s.url, { token: s.token });
  assert.equal(c.ready.status, 'ready');
  const events: string[] = [];
  const off = c.onEvent((rec) => events.push(`${rec.session}:${rec.event.type}`));
  const servers: string[] = [];
  c.onServer((rec) => servers.push(rec.status));
  let closeInfo: { code?: number } | null = null;
  c.onClose((i) => { closeInfo = i; });
  const ping = await c.request<{ pong: true; sessions: number }>('server.ping');
  assert.equal(ping.sessions, 0);
  const open = await c.request<{ sessionId: string; owned: boolean }>('session.open', { sessionId: 'k' });
  assert.equal(open.owned, true);
  await assert.rejects(c.request('session.send', { session: 'nope', input: 'x' }), (e: unknown) => e instanceof ServeRequestError && e.type === 'not_found' && e.op === 'session.send');
  const hanging = c.request('session.send', { session: 'k', input: 'hang' });
  await sleep(20);
  assert.deepEqual(events, ['k:state', 'k:text', 'k:message']);
  off();
  await c.request('server.shutdown');
  // 挂住的 send 被 shutdown 以 disposed 结算:响应本身 ok:true、result.error 记录结局(与 stdio 协议一致)
  assert.equal((await hanging as { error?: { type: string } }).error?.type, 'disposed');
  await sleep(20);
  assert.equal(c.closed, true);
  assert.deepEqual(servers, ['shutdown']);
  assert.equal(closeInfo!.code, 1001);
  await assert.rejects(c.request('server.ping'), (e: unknown) => e instanceof ServeRequestError && e.type === 'closed');
  assert.equal(await s.done, 0);
});

test('serve-ws:薄客户端 connectServe —— stdio:流对(子进程同形)、request / 事件、close 结束 stdin 后服务端排空退出', async () => {
  const { connectServe } = await import('../src/serveClient');
  const { runServe } = await import('../src/serve');
  const input = new PassThrough();
  const output = new PassThrough();
  const done = runServe({
    cwd: '/default', version: '9.9.9', input, output,
    deps: { open: async (opts) => makeFakeSession(opts), listHistory: () => [], listHarnesses: () => ['base'], isDirectory: () => true },
  });
  void done.then(() => output.end()); // 子进程退出时 stdout 才结束;这里用流对模拟
  // 客户端视角:写 stdin = input,读 stdout = output(ChildProcess 的 stdin/stdout 同形)
  const c = await connectServe({ stdin: input, stdout: output });
  assert.deepEqual(c.ready, { type: 'server', status: 'ready', version: '9.9.9', pid: process.pid, cwd: '/default', limits: { maxRequestBytes: 1024 * 1024 } });
  const events: string[] = [];
  c.onEvent((rec) => events.push(rec.event.type));
  await c.request('session.open', { sessionId: 's' });
  const r = await c.request<{ text: string }>('session.send', { session: 's', input: 'hi' });
  assert.equal(r.text, 'echo:hi');
  assert.deepEqual(events, ['state', 'text', 'message', 'state']);
  const closed = new Promise<void>((resolve) => c.onClose(() => resolve()));
  await c.close();
  await closed;
  assert.equal(c.closed, true);
  assert.equal(await done, 0);
});

test('serve-ws:薄客户端评审修复 —— 超限请求本地拒绝不上线;请求超时;无 id 的协议错误交给 onProtocolError', async () => {
  const { connectServe, ServeRequestError } = await import('../src/serveClient');
  const { runServe } = await import('../src/serve');
  const input = new PassThrough();
  const output = new PassThrough();
  let received = 0;
  input.on('data', () => { received++; });
  const done = runServe({
    cwd: '/default', version: '9.9.9', input, output, limits: { maxLineBytes: 200 },
    deps: { open: async (opts) => makeFakeSession(opts, { neverIdle: true }), listHistory: () => [], listHarnesses: () => ['base'], isDirectory: () => true },
  });
  void done.then(() => output.end());
  const c = await connectServe({ stdin: input, stdout: output }, { requestTimeoutMs: 5000 });
  assert.equal(c.maxRequestBytes, 200);
  const before = received;
  await assert.rejects(
    c.request('session.open', { sessionId: 'x'.repeat(300) }),
    (e: unknown) => e instanceof ServeRequestError && e.type === 'protocol' && /blocked locally/.test(e.message),
  );
  assert.equal(received, before); // 没上线
  // 序列化失败:循环引用 / BigInt / toJSON 抛错 → rejected Promise(.catch 能接到,不同步抛),同样不上线
  const cyc: Record<string, unknown> = {}; cyc.self = cyc;
  for (const bad of [cyc, { n: BigInt(1) }, { toJSON() { throw new Error('boom'); } }]) {
    let caught: unknown = null;
    let threwSync = false;
    let p: Promise<unknown>;
    try { p = c.request('session.open', { sessionId: 'x', bad }); } catch (e) { threwSync = true; p = Promise.resolve(); }
    await p.catch((e: unknown) => { caught = e; });
    assert.equal(threwSync, false);
    assert.ok(caught instanceof ServeRequestError && caught.type === 'args', String(caught));
  }
  assert.equal(received, before);
  // 请求超时:挂住的 send 50ms 后以 timeout 拒绝;迟到的响应不会再匹配
  await c.request('session.open', { sessionId: 'h' });
  await assert.rejects(c.request('session.send', { session: 'h', input: 'hang' }, { timeoutMs: 50 }), (e: unknown) => e instanceof ServeRequestError && e.type === 'timeout');
  // 无 id 的协议错误:往同一条 stdin 里塞一行非 JSON,服务端回 id:null 的 protocol 错误
  const protoErrors: Array<{ type: string }> = [];
  c.onProtocolError((e) => protoErrors.push(e));
  input.write('not json\n');
  await sleep(20);
  assert.deepEqual(protoErrors.map((e) => e.type), ['protocol']);
  await c.request('server.shutdown');
  assert.equal(await done, 0);
});

test('serve-ws:AskUser 往返 —— question_request 只推持有者;非持有者 answer forbidden;持有者断线时在等的提问按跳过结算', async () => {
  const s = await startServer({ behavior: { question: true }, limits: { detachTtlMs: 5000 } });
  const a = await s.connect();
  const b = await s.connect();
  ok(await a.request(1, 'session.open', { sessionId: 'q', permissionPrompt: 'ask' }));
  a.send({ id: 2, op: 'session.send', params: { session: 'q', input: 'pick' } });
  const req = await a.waitFor<ServeEventRecord>((r) => r.type === 'event' && r.event.type === 'question_request');
  const requestId = (req.event as { requestId: string }).requestId;
  assert.equal(b.events('q').length, 0);
  assert.equal(err(await b.request(1, 'session.answer', { session: 'q', requestId, answers: { 'q?': 'A' } })).type, 'forbidden');
  ok(await a.request(3, 'session.answer', { session: 'q', requestId, answers: { 'q?': 'A' } }));
  assert.equal(ok<{ text: string }>(await a.waitFor((r) => r.type === 'response' && r.id === 2)).text, 'echo:pick:A');
  a.send({ id: 4, op: 'session.send', params: { session: 'q', input: 'pick2' } });
  await a.waitFor((r) => r.type === 'event' && r.event.type === 'question_request' && (r.event as { requestId: string }).requestId !== requestId);
  await a.terminate();
  await sleep(30);
  ok(await b.request(2, 'session.attach', { session: 'q' }));
  const msg = b.events('q').find((x) => x.event.type === 'message')?.event as { content: string } | undefined;
  assert.equal(msg?.content, 'echo:pick2:skipped');
  ok(await b.request(9, 'server.shutdown'));
  assert.equal(await s.done, 0);
});

test('serve-ws: remote listeners require explicit consent, authentication and TLS before binding', async () => {
  const { runServe } = await import('../src/serve');
  const { connectServe } = await import('../src/serveClient');
  const { isLoopbackHost, loopbackAddress, WsTransport } = await import('../src/serveWs');
  const start = (options: Partial<ServeListenOptions>) => runServe({
    cwd: process.cwd(), version: 'test', input: new PassThrough(), output: new PassThrough(),
    listen: { host: '0.0.0.0', port: 0, idleExitMs: 200, ...options },
  });
  assert.equal(loopbackAddress('LOCALHOST'), '127.0.0.1');
  for (const host of ['::', '127.0.0.999', '127.1.1.01', 'localhost.example', '::ffff:10.1.2.3']) {
    assert.equal(isLoopbackHost(host), false);
  }
  await assert.rejects(start({ token: 'test' }), /--allow-remote/);
  await assert.rejects(start({ allowRemote: true }), /--token-file/);
  await assert.rejects(start({ allowRemote: true, token: 'test' }), /--tls-cert/);
  await assert.rejects(start({ allowRemote: true, tokenFile: '' }), /--token-file/);
  await assert.rejects(start({ host: 'localhost', tlsCert: 'cert' }), /--tls-key/);
  await assert.rejects(start({ host: '::1', tlsKey: 'key' }), /--tls-cert/);
  assert.throws(() => new WsTransport({
    host: '::', port: 0, token: 'test', allowRemote: true,
    maxConnections: 1, maxPayloadBytes: 1024, maxBufferedBytes: 1024,
  }), /--tls-cert/);
  await assert.rejects(connectServe('ws://example.invalid:7777', { token: 'test' }), /wss:/);
  await assert.rejects(connectServe('ws://localhost:7777', { ca: 'test' }), /wss:/);
});

test('serve-ws: TLS handshake, certificate trust, token auth, ping and no plaintext fallback', async t => {
  const { execFileSync } = await import('node:child_process');
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { tmpdir } = await import('node:os');
  const { runServe } = await import('../src/serve');
  const { connectServe } = await import('../src/serveClient');
  const dir = fs.mkdtempSync(path.join(tmpdir(), 'atomix-wss-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const tlsCert = path.join(dir, 'cert.pem');
  const tlsKey = path.join(dir, 'key.pem');
  const tokenFile = path.join(dir, 'token');
  const config = path.join(dir, 'openssl.cnf');
  fs.writeFileSync(config, '[req]\nprompt=no\ndistinguished_name=dn\nx509_extensions=ext\n[dn]\nCN=localhost\n[ext]\nsubjectAltName=IP:127.0.0.1\n');
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
      '-config', config, '-keyout', tlsKey, '-out', tlsCert], { stdio: 'pipe' });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return t.skip('OpenSSL is unavailable');
    throw e;
  }
  const ca = fs.readFileSync(tlsCert, 'utf8');
  const invalid = (key: string, file: string) => runServe({
    cwd: dir, version: 'test', input: new PassThrough(), output: new PassThrough(),
    listen: { host: '127.0.0.1', port: 0, tlsCert, tlsKey: key, tokenFile: file, idleExitMs: 200 },
  });
  await assert.rejects(invalid(tlsKey, tlsCert), /--token-file/);
  assert.equal(fs.readFileSync(tlsCert, 'utf8'), ca);
  await assert.rejects(invalid(config, tokenFile), /PEM/);
  assert.equal(fs.existsSync(tokenFile), false);
  const local = await startServer({ listen: { tlsCert, tlsKey } });
  assert.match(local.url, /^wss:/);
  local.input.end();
  await local.done;

  // Exercise the non-loopback policy without exposing the test service to the network.
  const dns = (await import('node:dns')).default;
  const originalLookup = dns.lookup;
  const lookup = t.mock.method(dns, 'lookup', (host: string, ...args: unknown[]) => {
    assert.equal(host, 'serve.example.test');
    return Reflect.apply(originalLookup, dns, ['127.0.0.1', ...args]);
  });
  const s = await startServer({ listen: { host: 'serve.example.test', allowRemote: true, tlsCert, tlsKey, tokenFile } });
  lookup.mock.restore();
  t.after(async () => { s.input.end(); await s.done; });
  assert.match(s.url, /^wss:\/\/serve\.example\.test:/);
  const url = s.url.replace('serve.example.test', '127.0.0.1');
  assert.equal(s.ready.listen!.token, undefined);
  const token = fs.readFileSync(tokenFile, 'utf8').trim();
  await assert.rejects(connectServe(url, { token }), /self.signed|certificate/i);
  await assert.rejects(connectServe(url, { ca, token: 'wrong' }), /401/);
  await assert.rejects(connectServe(url.replace('wss:', 'ws:'), { token: 'dummy' }));
  const client = await connectServe(url, { ca, token });
  assert.equal((await client.request<{ pong: boolean }>('server.ping')).pong, true);
  await client.request('server.shutdown');
  assert.equal(await s.done, 0);
});
