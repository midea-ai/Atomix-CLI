/**
 * 模态输入缓冲(docs/modality-extension-v1.md §0.3 / §0.3a):落盘行号、首句立即交付、间隔节流、按标签拼接、
 * 短段整理与回退、长段压缩 + 指针、压缩失败用摘录、键盘合并预算、打断丢弃与迟到整理作废。
 */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ModalBuffer, ModalStore, resolveModalConfig, acceptRephrase, DEFAULT_MODAL_CONFIG, type ModalDelivery, type ModalConfig, type ModalDroppedInfo } from '../src/modal';

/** 手动时钟 + 定时器 */
function clock() {
  let now = 1_000_000;
  const timers: Array<{ at: number; fn: () => void; id: number }> = [];
  let id = 0;
  return {
    now: () => now,
    setTimer: (fn: () => void, ms: number) => { const t = { at: now + ms, fn, id: ++id }; timers.push(t); return t.id; },
    clearTimer: (h: unknown) => { const i = timers.findIndex((t) => t.id === h); if (i >= 0) timers.splice(i, 1); },
    async advance(ms: number) {
      const target = now + ms;
      for (;;) {
        timers.sort((a, b) => a.at - b.at);
        const next = timers[0];
        if (!next || next.at > target) break;
        now = next.at;
        timers.shift();
        next.fn();
        await flushMicrotasks();
      }
      now = target;
      await flushMicrotasks();
    },
  };
}
const flushMicrotasks = () => new Promise<void>((r) => setImmediate(r));

interface QuickCall { system: string; prompt: string; signal: AbortSignal; resolve: (s: string) => void; reject: (e: Error) => void }

function setup(cfg: Partial<ModalConfig> = {}, deliverMode: 'send' | 'inject' = 'send') {
  const c = clock();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'modal-'));
  const store = new ModalStore(dir, 'sess1');
  const config: ModalConfig = { ...DEFAULT_MODAL_CONFIG, ...cfg, rephrase: { ...DEFAULT_MODAL_CONFIG.rephrase, ...(cfg.rephrase ?? {}) } };
  const delivered: ModalDelivery[] = [];
  const dropped: ModalDroppedInfo[] = [];
  const quicks: QuickCall[] = [];
  const buf = new ModalBuffer({
    store,
    quick: (system, prompt, signal) => new Promise<string>((resolve, reject) => {
      const call: QuickCall = { system, prompt, signal, resolve, reject };
      signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      quicks.push(call);
    }),
    deliver: (d) => { delivered.push(d); return deliverMode; },
    config: () => config,
    vocabulary: () => ['SemaEngine'],
    onDropped: (i) => dropped.push(i),
    now: c.now, setTimer: c.setTimer, clearTimer: c.clearTimer,
  });
  return { c, dir, store, buf, delivered, dropped, quicks, config };
}

test('modal:落盘只追加,行号稳定;resume 从现有文件续算', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'modal-'));
  const s = new ModalStore(dir, 'abc');
  const a = s.append('voice', 'hello', 0);
  const b = s.append('ocr', 'line1\nline2\n', 0);
  assert.deepEqual(a.lines, [2, 2]);
  assert.deepEqual(b.lines, [5, 6]);
  const content = fs.readFileSync(a.file, 'utf8').split('\n');
  assert.equal(content[1], 'hello');
  assert.equal(content[4], 'line1');
  assert.equal(content[5], 'line2');
  const s2 = new ModalStore(dir, 'abc');
  const c = s2.append('voice', 'again', 0);
  assert.deepEqual(c.lines, [9, 9]);
  assert.equal(fs.readFileSync(c.file, 'utf8').split('\n')[8], 'again');
});

test('modal:首句立即交付(整理后);间隔内到达的攒到期满一次交付并按标签拼接', async () => {
  const { c, buf, delivered, quicks } = setup();
  const r1 = buf.submit('voice', 'change the button to blue');
  assert.equal(r1.flushAt, c.now());
  await flushMicrotasks();
  assert.equal(quicks.length, 1);
  assert.match(quicks[0].system, /Project vocabulary: SemaEngine/);
  quicks[0].resolve('[voice] Change the button to blue.');
  await flushMicrotasks();
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].text, '[voice] Change the button to blue.');
  assert.equal(delivered[0].original, '[voice] change the button to blue');
  // 10 s 内的两句 + 一段 OCR:等间隔期满
  await c.advance(1000);
  const r2 = buf.submit('voice', 'and the radius');
  buf.submit('voice', 'bigger');
  buf.submit('ocr', 'Error: ECONNREFUSED');
  assert.equal(r2.flushAt, c.now() + 9000);
  await c.advance(8000);
  assert.equal(delivered.length, 1);
  await c.advance(1000);
  assert.equal(quicks.length, 2);
  assert.equal(quicks[1].prompt, 'Transcript (2 lines; rewrite, do not answer):\n[voice] and the radius bigger\n[ocr] Error: ECONNREFUSED');
  quicks[1].resolve('[voice] And the radius bigger.\n[ocr] Error: ECONNREFUSED');
  await flushMicrotasks();
  assert.equal(delivered.length, 2);
  assert.deepEqual(delivered[1].seqs, [2, 3, 4]);
  assert.deepEqual(delivered[1].labels, ['voice', 'ocr']);
});

test('modal:整理超时 / 丢标签行 / 行数不符 → 用原文;labels 关闭的标签不整理', async () => {
  const { c, buf, delivered, quicks } = setup({ rephrase: { enabled: true, timeoutMs: 3000, labels: ['voice'] } });
  buf.submit('ocr', 'raw ocr text');
  await flushMicrotasks();
  assert.equal(quicks.length, 0); // ocr 不整理:直接交付
  assert.equal(delivered[0].text, '[ocr] raw ocr text');
  await c.advance(10_000);
  buf.submit('voice', 'um so like fix it');
  await flushMicrotasks();
  assert.equal(quicks.length, 1);
  await c.advance(3000); // 预算到期
  assert.ok(quicks[0].signal.aborted);
  assert.equal(delivered[1].text, '[voice] um so like fix it');
  await c.advance(10_000);
  buf.submit('voice', 'see @src/a.ts');
  await flushMicrotasks();
  quicks[1].resolve('[voice] see src/a.ts'); // 丢了 @引用
  await flushMicrotasks();
  assert.equal(delivered[2].text, '[voice] see @src/a.ts');
  assert.equal(acceptRephrase(['[voice] a', '[ocr] b'], '[voice] a'), null);
  assert.equal(acceptRephrase(['[voice] a'], '[ocr] a'), null);
  assert.deepEqual(acceptRephrase(['[voice] a', '[ocr] b'], ' [voice] A \n\n[ocr] B'), ['[voice] A', '[ocr] B']);
});

test('modal:长段压缩 + 宿主拼指针;压缩失败用摘录不回退全文;超长只喂头尾', async () => {
  const { c, buf, delivered, quicks } = setup({ longChars: 50, condenseInputChars: 1000 });
  const long = 'Traceback (most recent call last): ' + 'x'.repeat(200);
  const r = buf.submit('ocr', long);
  await flushMicrotasks();
  assert.equal(quicks.length, 1);
  assert.match(quicks[0].system, /Condense/);
  quicks[0].resolve('Traceback with x');
  await flushMicrotasks();
  assert.equal(delivered[0].text, `[ocr] (condensed; full text: ${r.file} lines ${r.lines[0]}-${r.lines[1]}, 235 chars) Traceback with x`);
  assert.equal(delivered[0].original, `[ocr] (full text: ${r.file} lines ${r.lines[0]}-${r.lines[1]}, 235 chars)`);
  // 失败:摘录 + 指针,不回退全文
  await c.advance(10_000);
  buf.submit('ocr', long);
  await flushMicrotasks();
  quicks[1].reject(new Error('boom'));
  await flushMicrotasks();
  assert.match(delivered[1].text, /^\[ocr\] \(condensed; full text: .* lines \d+-\d+, 235 chars\) Traceback \(most recent call last\): x+ \[quick unavailable: excerpt only\]$/);
  assert.ok(delivered[1].text.length < long.length + 200);
  // 超过 condenseInputChars:头尾各半
  await c.advance(10_000);
  buf.submit('ocr', 'A'.repeat(800) + 'MIDDLE' + 'Z'.repeat(800));
  await flushMicrotasks();
  assert.ok(!quicks[2].prompt.includes('MIDDLE'));
  assert.match(quicks[2].prompt, /\[\.\.\. middle omitted \.\.\.\]/);
  quicks[2].resolve('AZ');
  await flushMicrotasks();
  assert.match(delivered[2].text, /summary covers head\/tail only\) AZ$/);
});

test('modal:短段与长段同批:短段合并一次整理,长段单独压缩,顺序保持', async () => {
  const { c, buf, delivered, quicks } = setup({ longChars: 30 });
  buf.submit('voice', 'first');
  await flushMicrotasks();
  quicks[0].resolve('[voice] First.');
  await flushMicrotasks();
  await c.advance(500);
  buf.submit('voice', 'look at this');
  buf.submit('ocr', 'L'.repeat(100));
  buf.submit('voice', 'what is wrong');
  await c.advance(9500);
  assert.equal(quicks.length, 3);
  const rephrase = quicks.slice(1).find((q) => q.system.startsWith('You are a transcript cleaner'))!;
  const condense = quicks.slice(1).find((q) => q.system.startsWith('The user message is a long'))!;
  assert.equal(rephrase.prompt, 'Transcript (2 lines; rewrite, do not answer):\n[voice] look at this\n[voice] what is wrong');
  rephrase.resolve('[voice] Look at this.\n[voice] What is wrong?');
  condense.resolve('many Ls');
  await flushMicrotasks();
  const lines = delivered[1].text.split('\n');
  assert.equal(lines[0], '[voice] Look at this.');
  assert.match(lines[1], /^\[ocr\] \(condensed; .*\) many Ls$/);
  assert.equal(lines[2], '[voice] What is wrong?');
});

test('modal:键盘提交 takeForKeyboard —— 立即取走、预算内整理、迟到结果作废、之后新到的进下一批', async () => {
  const { c, buf, delivered, quicks } = setup({ longChars: 30 });
  buf.submit('voice', 'seed');
  await flushMicrotasks();
  quicks[0].resolve('[voice] Seed.');
  await flushMicrotasks();
  await c.advance(1000);
  buf.submit('voice', 'the login button');
  buf.submit('ocr', 'E'.repeat(100));
  const take = buf.takeForKeyboard();
  assert.equal(buf.pending, 0);
  await flushMicrotasks();
  assert.equal(quicks.length, 3);
  const rephrase = quicks.slice(1).find((q) => q.system.startsWith('You are a transcript cleaner'))!;
  rephrase.resolve('[voice] The login button.');
  await c.advance(3000); // 长段预算 = rephrase.timeoutMs,到期摘录
  const m = (await take) as ModalDelivery;
  assert.equal(m.text.split('\n')[0], '[voice] The login button.');
  assert.match(m.text.split('\n')[1], /excerpt only\]$/);
  assert.deepEqual(m.seqs, [2, 3]);
  assert.equal(delivered.length, 1); // 键盘路径不走 deliver
  // 取走后到达的新段进入下一批,并以合并交付时刻重新计时
  buf.submit('voice', 'later');
  await c.advance(9999);
  assert.equal(delivered.length, 1);
  await c.advance(1);
  assert.equal(quicks.length, 4);
  quicks[3].resolve('[voice] Later.');
  await flushMicrotasks();
  assert.equal(delivered[1].text, '[voice] Later.');
  assert.equal(await buf.takeForKeyboard(), null);
});

test('modal:drop —— 未交付段与在途批次一并丢弃,quick 取消,迟到结果不交付', async () => {
  const { c, buf, delivered, dropped, quicks } = setup();
  buf.submit('voice', 'stop this');
  await flushMicrotasks();
  await c.advance(100);
  buf.submit('voice', 'queued');
  assert.deepEqual(buf.drop('interrupt'), [1, 2]);
  assert.ok(quicks[0].signal.aborted);
  await flushMicrotasks();
  assert.equal(delivered.length, 0);
  assert.equal(dropped.length, 1);
  assert.deepEqual(dropped[0].seqs, [1, 2]);
  assert.equal(dropped[0].reason, 'interrupt');
  assert.deepEqual(dropped[0].segments.map((x) => [x.seq, x.label, x.text]), [[1, 'voice', 'stop this'], [2, 'voice', 'queued']]);
  assert.ok(dropped[0].segments[0].file.endsWith('sess1.md'));
  // 之后照常工作
  await c.advance(10_000);
  buf.submit('voice', 'fresh');
  await flushMicrotasks();
  quicks[1].resolve('[voice] Fresh.');
  await flushMicrotasks();
  assert.equal(delivered[0].text, '[voice] Fresh.');
});

test('modal:标签 / 文本校验与配置解析', () => {
  const { buf } = setup();
  assert.throws(() => buf.submit('Voice', 'x'), /invalid modal label/);
  assert.throws(() => buf.submit('voice', '   '), /non-empty/);
  const cfg = resolveModalConfig({ minIntervalMs: 500, longChars: 10, rephrase: { enabled: false, timeoutMs: 100, labels: ['voice', 'BAD'] } });
  assert.equal(cfg.minIntervalMs, 500);
  assert.equal(cfg.longChars, 200);
  assert.equal(cfg.rephrase.enabled, false);
  assert.equal(cfg.rephrase.timeoutMs, 500);
  assert.deepEqual(cfg.rephrase.labels, ['voice']);
  assert.deepEqual(resolveModalConfig('junk'), DEFAULT_MODAL_CONFIG);
});

test('modal:键盘取走期间被打断 → cancelled(键盘文本也不发),段以 modal_dropped 带原文报出', async () => {
  const { buf, dropped, quicks } = setup();
  buf.submit('voice', 'seed');
  await flushMicrotasks();
  quicks[0].resolve('[voice] Seed.');
  await flushMicrotasks();
  buf.submit('voice', 'about to be merged');
  const take = buf.takeForKeyboard();
  await flushMicrotasks();
  assert.equal(quicks.length, 2);
  buf.drop('interrupt');
  assert.ok(quicks[1].signal.aborted);
  assert.equal(await take, 'cancelled');
  assert.deepEqual(dropped[0].segments.map((x) => x.text), ['about to be merged']);
});

test('modal:在途自动批次被键盘认领 —— 排在键盘文本前一起交付,不被超车;截止收紧到键盘预算', async () => {
  const { c, buf, delivered, quicks } = setup();
  buf.submit('voice', 'first modal'); // 首句:立即开始整理(在途)
  await flushMicrotasks();
  assert.equal(quicks.length, 1);
  assert.equal(buf.hasUndelivered, true);
  await c.advance(500);
  buf.submit('ocr', 'late segment');
  const take = buf.takeForKeyboard(); // 键盘到来:认领在途批次 + 取走新段
  await flushMicrotasks();
  assert.equal(quicks.length, 2);
  quicks[1].resolve('[ocr] late segment');
  await c.advance(3000); // 在途批次的整理没回来:按键盘预算到期,用原文
  const m = (await take) as ModalDelivery;
  assert.ok(quicks[0].signal.aborted);
  assert.equal(m.text, '[voice] first modal\n[ocr] late segment');
  assert.deepEqual(m.seqs, [1, 2]);
  assert.equal(delivered.length, 0); // 自动路径没有单独交付
  assert.equal(buf.hasUndelivered, false);
});

test('modal:键盘认领的在途批次先整理完、待处理批次仍在整理时打断 —— modal_dropped 恰好报出全部段一次', async () => {
  const { c, buf, delivered, dropped, quicks } = setup();
  buf.submit('voice', 'batch A'); // 首句:在途自动批次 A
  await flushMicrotasks();
  assert.equal(quicks.length, 1);
  await c.advance(500);
  buf.submit('ocr', 'batch B');
  const take = buf.takeForKeyboard(); // 认领 A + 取走 B
  await flushMicrotasks();
  assert.equal(quicks.length, 2);
  quicks[0].resolve('[voice] Batch A.'); // A 先整理完成(flush 的 finally 跑过)
  await flushMicrotasks();
  assert.equal(delivered.length, 0);
  buf.drop('interrupt'); // B 仍在整理:打断
  assert.equal(await take, 'cancelled');
  assert.ok(quicks[1].signal.aborted);
  assert.equal(dropped.length, 1);
  assert.deepEqual(dropped[0].seqs, [1, 2]);
  assert.deepEqual(dropped[0].segments.map((s) => s.text), ['batch A', 'batch B']);
  assert.equal(buf.hasUndelivered, false);
  buf.drop('again');
  assert.equal(dropped.length, 1); // 不重复报
});

test('modal:多个长段共用一个截止时刻 —— 键盘路径最多多等一个预算,到期的段直接摘录', async () => {
  const { c, buf, quicks } = setup({ longChars: 20 });
  buf.submit('voice', 'seed');
  await flushMicrotasks();
  quicks[0].resolve('[voice] Seed.');
  await flushMicrotasks();
  for (let i = 0; i < 4; i++) buf.submit('ocr', `${i}:` + 'x'.repeat(50));
  const start = c.now();
  const take = buf.takeForKeyboard();
  await flushMicrotasks();
  assert.equal(quicks.length, 3); // 并发 2:两个在跑
  await c.advance(3000);
  const m = (await take) as ModalDelivery;
  assert.equal(c.now() - start, 3000);
  assert.equal(quicks.length, 3); // 到期后剩余两段没再发 quick,直接摘录
  assert.equal(m.text.split('\n').length, 4);
  for (const line of m.text.split('\n')) assert.match(line, /excerpt only\]$/);
});

test('diverge hold preserves in-flight and newly arriving raw segments without delivery or dropped receipts', async () => {
  const { buf, quicks, delivered, dropped, c, dir, store } = setup();
  try {
    buf.submit('voice', 'first raw words');
    const taken = buf.takeForKeyboard();
    const hold = buf.holdForDiverge();
    assert.equal(await taken, 'cancelled');
    assert.equal(hold.segments[0].text, 'first raw words');
    const next = buf.submit('voice', 'second raw words');
    assert.equal(next.held, true);
    assert.equal(next.flushAt, null);
    store.setSession('child');
    buf.submit('voice', 'third words after switch');
    quicks[0]?.resolve('[voice] late rewritten words');
    await c.advance(20000);
    assert.deepEqual(delivered, []);
    assert.deepEqual(dropped, []);
    const released = buf.releaseDivergeHold(hold.generation);
    assert.deepEqual(released.segments.map(s => s.text), ['first raw words', 'second raw words', 'third words after switch']);
    await c.advance(20000);
    assert.deepEqual(delivered, [], 'release transfers a draft, it must not automatically send it');
    assert.throws(() => buf.releaseDivergeHold(hold.generation), /Stale/);
  } finally { buf.dispose(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('diverge hold adopts already-taken segments exactly once and snapshots cannot mutate ownership', async () => {
  const { buf, dir, dropped } = setup({ rephrase: { ...DEFAULT_MODAL_CONFIG.rephrase, enabled: false } });
  try {
    buf.submit('voice', 'taken before hold');
    const delivery = await buf.takeForKeyboard();
    assert.ok(delivery && delivery !== 'cancelled');
    const hold = buf.holdForDiverge(delivery.segments);
    hold.segments[0].text = 'mutated client copy';
    const again = buf.holdForDiverge(delivery.segments);
    assert.equal(again.generation, hold.generation);
    assert.equal(again.segments.length, 1);
    assert.equal(again.segments[0].text, 'taken before hold');
    buf.releaseDivergeHold(hold.generation);
    const next = buf.holdForDiverge();
    assert.ok(next.generation > hold.generation);
    assert.throws(() => buf.releaseDivergeHold(hold.generation), /Stale/);
    assert.deepEqual(dropped, []);
    buf.releaseDivergeHold(next.generation);
  } finally { buf.dispose(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('cancelled diverge restores taken and new segments once, in source order without appending raw records', async () => {
  const { buf, dir, store, delivered, dropped, c } = setup({ rephrase: { ...DEFAULT_MODAL_CONFIG.rephrase, enabled: false } });
  try {
    buf.submit('voice', 'first');
    const delivery = await buf.takeForKeyboard();
    assert.ok(delivery && delivery !== 'cancelled');
    const hold = buf.holdForDiverge([...delivery.segments, ...delivery.segments]);
    buf.submit('ocr', 'second');
    const original = fs.readFileSync(store.file, 'utf8');
    buf.releaseDivergeHold(hold.generation, 'restore');
    assert.equal(delivered.length, 0, 'host must be able to release its gate before delivery');
    assert.throws(() => buf.releaseDivergeHold(hold.generation, 'restore'), /Stale/);
    await c.advance(20000);
    assert.equal(delivered.length, 1);
    assert.deepEqual(delivered[0].segments.map(s => s.text), ['first', 'second']);
    assert.deepEqual(delivered[0].seqs, [1, 2]);
    assert.equal(fs.readFileSync(store.file, 'utf8'), original);
    assert.deepEqual(dropped, []);
    await c.advance(20000);
    assert.equal(delivered.length, 1);
  } finally { buf.dispose(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('cancelled diverge invalidates old quick results and can hold the restored queue again', async () => {
  const { buf, dir, delivered, quicks, c } = setup();
  try {
    buf.submit('voice', 'original words');
    const first = buf.holdForDiverge();
    buf.releaseDivergeHold(first.generation, 'restore');
    const second = buf.holdForDiverge();
    assert.deepEqual(second.segments.map(s => s.text), ['original words']);
    quicks[0].resolve('[voice] obsolete rewrite');
    await c.advance(20000);
    assert.equal(delivered.length, 0);
    buf.releaseDivergeHold(second.generation, 'restore');
    await c.advance(0);
    assert.equal(quicks.length, 2);
    quicks[1].resolve('[voice] current rewrite');
    await flushMicrotasks();
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0].text, '[voice] current rewrite');
    assert.deepEqual(delivered[0].seqs, [1]);
  } finally { buf.dispose(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('diverge hold unblocks a take even when quick ignores cancellation; dispose returns held input', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'modal-held-'));
  const dropped: ModalDroppedInfo[] = [];
  const buf = new ModalBuffer({
    store: new ModalStore(dir, 'parent'),
    quick: () => new Promise<string>(() => {}),
    deliver: () => { throw new Error('held input must not be delivered'); },
    config: () => DEFAULT_MODAL_CONFIG,
    onDropped: event => dropped.push(event),
  });
  try {
    buf.submit('voice', 'keep this raw text');
    const take = buf.takeForKeyboard();
    buf.holdForDiverge();
    assert.equal(await take, 'cancelled');
    buf.dispose();
    assert.equal(dropped.length, 1);
    assert.equal(dropped[0].reason, 'disposed');
    assert.equal(dropped[0].segments[0].text, 'keep this raw text');
  } finally { buf.dispose(); fs.rmSync(dir, { recursive: true, force: true }); }
});
