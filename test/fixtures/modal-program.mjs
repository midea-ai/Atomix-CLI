// 被 TUI 托管的模态程序(测试夹具):stdio 上说 serve NDJSON——stdout 发请求,stdin 收应答 / 事件。
// argv[2] = 结果文件;argv[3] = 'actor'(发请求)| 'observer'(只看事件)
import fs from 'node:fs';
import { createInterface } from 'node:readline';
const [out, role] = process.argv.slice(2);
const result = { host: process.env.ATOMIX_MODAL_HOST, ready: null, responses: {}, events: [] };
const save = () => fs.writeFileSync(out, JSON.stringify(result));
const pending = new Map();
let seq = 0;
const request = (op, params) => new Promise((resolve) => { const id = ++seq; pending.set(id, resolve); process.stdout.write(JSON.stringify({ id, op, params }) + '\n'); });
const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const rec = JSON.parse(line);
  if (rec.type === 'server' && rec.status === 'ready') { result.ready = rec; void run(); }
  else if (rec.type === 'response') pending.get(rec.id)?.(rec);
  else if (rec.type === 'event') { result.events.push(rec.event.type); save(); }
});
rl.on('close', () => { save(); process.exit(0); });
async function run() {
  const list = await request('session.list');
  const session = list.result.sessions[0].sessionId;
  result.responses.list = list.result.sessions.map((s) => [s.sessionId, s.owned, s.detached]);
  if (role === 'actor') {
    result.responses.open = (await request('session.open', {})).error?.type;
    result.responses.attach = (await request('session.attach', { session })).ok;
    result.responses.modal = (await request('session.modal', { session, label: 'voice', text: 'hello there' })).ok;
    result.responses.draft = (await request('ui.draft', { session, text: 'draft text', mode: 'replace' })).result;
    result.responses.draftBusy = (await request('ui.draft', { session, text: 'x', mode: 'replace' })).error?.type;
    result.responses.status = (await request('ui.status', { session, text: ' listening…\n' })).ok;
    result.responses.close = (await request('session.close', { session })).error?.type;
    result.responses.shutdown = (await request('server.shutdown')).error?.type;
  }
  result.done = true;
  save();
}
