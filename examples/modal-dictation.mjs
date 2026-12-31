#!/usr/bin/env node
/**
 * 示例模态程序(docs/modality-extension-v1.md Part 0,G0):不依赖 TUI,经 `atomix serve` 接入一个会话,
 * 把"任何来源的文字"当作模态输入交给 agent。这里用 stdin 每行模拟一次语音转写 / OCR 结果:
 *
 *   node examples/modal-dictation.mjs [-C <cwd>] [--harness <name>]        # 自己起一个 headless serve
 *
 * 被 TUI 托管(G1):config.json 里写
 *   "modal": { "programs": [{ "name": "dictation", "command": ["node", "<本文件绝对路径>", "--hosted", "--from", "/absolute/private/voice.txt"] }] }
 * TUI 启动时把本程序作为子进程拉起,协议走本进程的 stdio(所以"转写"改从 --from 文件的新增行读:`echo 把按钮改成蓝色 >> /absolute/private/voice.txt`)。
 * 会话是 TUI 自己的:session.list 拿到 id 即可用,不 open / close。
 *
 *   > 把登录按钮改成蓝色                      → session.modal { label:'voice' }(缺省标签)
 *   > ocr: Error: ECONNREFUSED 127.0.0.1:5432  → session.modal { label:'ocr' }
 *   > /stop                                     → session.interrupt { expectedTurn:<当前轮> }
 *   > /quick 一句话总结上一条回复                → llm.quick(演示播报端的摘要用法)
 *   > /draft 帮我看看这个报错                    → ui.draft(仅被 TUI 托管时:写进输入框,由用户按 Enter;无此能力则降级为 session.modal)
 *   > /status listening…                        → ui.status(仅被 TUI 托管时:状态栏短文本)
 *
 * 观察点:回执里的落盘指针(file / lines);10 s 内的多行攒成一批、按标签拼接后一次交付(modal_delivered);
 * turn_start / turn_end(outcome)事件;长文本被压缩并带原文指针。真正的语音插件把 stdin 换成 ASR 即可。
 */
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';

const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const cwd = path.resolve(opt('-C') ?? process.cwd());
const harness = opt('--harness');

const here = path.dirname(fileURLToPath(import.meta.url));
const { connectServe } = await import(path.join(here, '..', 'dist', 'session.mjs'));

// 以子进程方式起 serve(stdio NDJSON);也可以连一个已在跑的 `atomix serve --listen`,把 child 换成 ws url + token
// --hosted:被 TUI 拉起——同一份客户端代码,只是"线"换成本进程的 stdio(写 stdout = 请求,读 stdin = 应答 / 事件),会话用 TUI 的
const hosted = args.includes('--hosted');
let child = null;
let client;
let opened;
if (hosted) {
  client = await connectServe({ stdin: process.stdout, stdout: process.stdin });
  const { sessions } = await client.request('session.list');
  opened = sessions[0];
} else {
  child = spawn(process.execPath, [path.join(here, '..', 'dist', 'cli.js'), 'serve'], { stdio: ['pipe', 'pipe', 'inherit'] });
  client = await connectServe(child);
  opened = await client.request('session.open', { cwd, ...(harness ? { harness } : {}), permissionMode: 'action-check' });
}
// 托管时 stdout 是协议通道,日志一律走 stderr(TUI 只在程序异常退出时显示其末尾)
const log = hosted ? (...a) => console.error(...a) : (...a) => console.log(...a);
const caps = new Set(client.ready.capabilities ?? []);
const session = opened.sessionId;
let turn = opened.turn;
log(`[session ${session}] turn=${turn} processing=${opened.processing}`);

client.onEvent(({ session: s, event: e }) => {
  if (s !== session && !s.startsWith(session)) return;
  switch (e.type) {
    case 'turn_start': turn = e.turn; log(`\n[turn ${e.turn} start] source=${e.source}`); break;
    case 'turn_end': log(`[turn ${e.turn} end] ${e.outcome}${e.lastMessage ? `\n${e.lastMessage}` : ''}`); break;
    case 'modal_delivered': log(`[modal delivered] mode=${e.mode} seqs=${e.seqs.join(',')} labels=${e.labels.join(',')} chars=${e.chars}`); break;
    case 'modal_dropped':
      // 打断时未交付的原文交回用户侧:TUI 会回填输入框;这里打印出来让用户决定是否重发
      log(`[modal dropped] reason=${e.reason}; unsent:`);
      for (const seg of e.segments) log(`  #${seg.seq} [${seg.label}] ${seg.text}`);
      break;
    case 'input_injected': log(`[injected] ${e.text.split('\n')[0]}…`); break;
    case 'permission_request': log(`[permission] ${e.toolName} ${e.title}`); break;
    case 'error': log(`[error] ${e.errorType}: ${e.message}`); break;
    default: break;
  }
});

// 输入源:自起 serve 时读终端;托管时 stdin 归协议,改为跟读 --from 文件的新增行
const rl = hosted ? null : createInterface({ input: process.stdin });
rl?.setPrompt('> ');
rl?.prompt();
const onLine = async (line) => {
  const text = line.trim();
  try {
    if (!text) return;
    if (text === '/stop') {
      const r = await client.request('session.interrupt', { session, expectedTurn: turn });
      log(`[interrupt] interrupted=${r.interrupted} turn=${r.turn}${r.reason ? ` reason=${r.reason}` : ''}`);
      return;
    }
    if (text.startsWith('/quick ')) {
      const r = await client.request('llm.quick', { session, system: 'Answer in one short sentence.', prompt: text.slice(7) });
      log(`[quick] ${r.text}`);
      return;
    }
    if (text.startsWith('/status ')) {
      if (!caps.has('ui.status')) { log('[status] not hosted by the TUI; skipped'); return; }
      await client.request('ui.status', { session, text: text.slice(8) });
      return;
    }
    if (text.startsWith('/draft ') && caps.has('ui.draft')) {
      const r = await client.request('ui.draft', { session, text: text.slice(7) });
      log(`[draft] input box now holds ${r.length} chars`);
      return;
    }
    const m = /^([a-z][a-z0-9-]{0,15}):\s*(.+)$/s.exec(text.startsWith('/draft ') ? text.slice(7) : text);
    const label = m ? m[1] : 'voice';
    const body = m ? m[2] : (text.startsWith('/draft ') ? text.slice(7) : text); // /draft 在非 TUI 端点降级为模态文字
    const r = await client.request('session.modal', { session, label, text: body });
    log(`[modal #${r.seq}] ${label} → ${r.file} lines ${r.lines[0]}-${r.lines[1]}; flush in ${Math.max(0, r.flushAt - Date.now())} ms`);
  } catch (e) {
    log(`[request failed] ${e?.type ?? ''} ${e?.message ?? e}`);
  } finally {
    rl?.prompt();
  }
};
rl?.on('line', onLine);
if (hosted) {
  const from = opt('--from');
  if (from) {
    // Keep the original descriptor so replacing the pathname cannot redirect input.
    const flags = fs.constants.O_RDONLY | fs.constants.O_CREAT | (fs.constants.O_NOFOLLOW ?? 0)
      | (fs.constants.O_NONBLOCK ?? 0);
    if (fs.lstatSync(from, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error('Invalid input link');
    const fd = fs.openSync(from, flags, 0o600);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o022)))) {
      fs.closeSync(fd);
      throw new Error('Use a regular input file owned and writable only by the current user');
    }
    process.once('exit', () => fs.closeSync(fd));
    let pos = stat.size;
    let rest = '';
    const decoder = new TextDecoder();
    setInterval(() => {
      const size = fs.fstatSync(fd).size;
      if (size < pos) { pos = 0; rest = ''; decoder.decode(); }
      if (size === pos) return;
      const buf = Buffer.alloc(Math.min(size - pos, 65536));
      const count = fs.readSync(fd, buf, 0, buf.length, pos);
      pos += count;
      const parts = (rest + decoder.decode(buf.subarray(0, count), { stream: true })).split('\n');
      rest = parts.pop() ?? '';
      for (const l of parts) void onLine(l);
    }, 300);
  }
  client.onClose(() => process.exit(0)); // TUI 退出
}
rl?.on('close', async () => {
  await client.request('session.close', { session, force: true }).catch(() => undefined);
  await client.close();
  child?.kill();
  process.exit(0);
});
