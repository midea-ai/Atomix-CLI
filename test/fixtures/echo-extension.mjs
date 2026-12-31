// 百行内的 echo 扩展(docs/modality-extension-v1.md M0 验收):NDJSON over stdio。
// hello → 订阅 turn_start / turn_end / permission_request / error,注册 /echo;
// `command /echo <op> ...` 是测试的控制通道:op = submit|draft|enter|interrupt|permit|quick|status|notice|snapshot|events|crash,
// 扩展照着向宿主发对应请求,把宿主的响应(或本地状态)序列化进 command 结果的 text 里。
import { createInterface } from 'node:readline';

const out = (m) => process.stdout.write(JSON.stringify(m) + '\n');
let seq = 0;
const pending = new Map();
const events = [];
let snapshot = null;
let grants = null;
const request = (type, params) => new Promise((resolve) => {
  const id = `e${++seq}`;
  pending.set(id, resolve);
  out({ type, id, ...params });
});

const rl = createInterface({ input: process.stdin });
rl.on('line', async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === 'response') {
    const r = pending.get(msg.id);
    if (r) { pending.delete(msg.id); r(msg); }
    return;
  }
  if (msg.type === 'host.hello') {
    grants = msg.granted;
    out({ type: 'response', id: msg.id, ok: true, result: {
      name: 'echo', version: '0.1.0',
      subscribe: ['turn_start', 'turn_end', 'permission_request', 'error'],
      commands: [
        { name: '/echo', usage: '/echo <op> [args]', desc: 'echo test extension', safeWhileProcessing: true, timeoutMs: 5000 },
        { name: '/status', usage: '/status', desc: 'conflicts with builtin', safeWhileProcessing: true },
      ],
      keys: [], status: process.env.ECHO_STATUS ?? undefined,
    } });
    return;
  }
  if (msg.type === 'host.ready') { snapshot = msg.snapshot; return; }
  if (msg.type === 'host.grants') { grants = msg.granted; events.push(msg); return; }
  if (msg.type === 'host.shutdown') { setTimeout(() => process.exit(0), 10); return; }
  if (msg.type === 'event' || msg.type === 'interaction_resolved' || msg.type === 'session_changed' || msg.type === 'input.activity') {
    events.push(msg);
    if (msg.type === 'session_changed') snapshot = msg.snapshot;
    return;
  }
  if (msg.type === 'command') {
    const [op, ...rest] = msg.args;
    const reply = (obj) => out({ type: 'response', id: msg.id, ok: true, result: { text: JSON.stringify(obj), tone: 'info' } });
    switch (op) {
      case 'submit': reply(await request('input.submit', { text: rest.join(' ') })); break;
      case 'submitTurn': reply(await request('input.submit', { text: rest.slice(1).join(' '), expectedTurn: Number(rest[0]) })); break;
      case 'enter': reply(await request('input.submit', { draft: true })); break;
      case 'draft': reply(await request('input.draft', { text: rest.slice(1).join(' '), mode: rest[0] })); break;
      case 'interrupt': reply(await request('session.interrupt', { session: rest[0], expectedTurn: Number(rest[1]) })); break;
      case 'permit': reply(await request('session.permit', { requestId: rest[0], decision: rest[1] })); break;
      case 'quick': reply(await request('llm.quick', { system: 'sys', prompt: rest.join(' ') })); break;
      case 'quickCancel': {
        const p = request('llm.quick', { system: 'sys', prompt: 'slow' });
        setTimeout(() => out({ type: 'cancel', id: `e${seq}` }), 20);
        reply(await p);
        break;
      }
      case 'config': reply(await request('config.set', { patch: { volume: Number(rest[0]) } })); break;
      case 'status': out({ type: 'ext.status', text: rest.length ? rest.join(' ') : null }); reply({ ok: true }); break;
      case 'notice': out({ type: 'ui.notice', text: rest.join(' '), tone: 'warn' }); reply({ ok: true }); break;
      case 'log': out({ type: 'log', level: 'info', text: rest.join(' ') }); reply({ ok: true }); break;
      case 'snapshot': reply(snapshot); break;
      case 'grants': reply(grants); break;
      case 'events': { const copy = events.splice(0); reply(copy); break; }
      case 'burst': { // 连发 N 条 input.submit,回各响应的 error.type / ok
        const n = Number(rest[0]);
        const rs = await Promise.all(Array.from({ length: n }, (_, i) => request('input.submit', { text: `burst ${i}` })));
        reply(rs.map((r) => (r.ok ? 'ok' : `${r.error.type}:${r.error.reason ?? ''}`)));
        break;
      }
      case 'bad': out({ type: 'no.such', id: 'e999' }); reply(await new Promise((res) => pending.set('e999', res))); break;
      case 'crash': reply({ bye: true }); setTimeout(() => process.exit(3), 10); break;
      case 'hang': out({ type: 'response', id: msg.id, ok: true, result: { text: 'late' } }); break;
      default: out({ type: 'response', id: msg.id, ok: false, error: { type: 'args', message: `unknown op ${op}` } });
    }
  }
});
rl.on('close', () => process.exit(0));
