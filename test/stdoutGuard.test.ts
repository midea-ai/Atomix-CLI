/**
 * stdoutGuard 测试：ink 超高帧分支（clearTerminal 前缀）拦截为视口尾部重绘——
 * 持续超高时零滚动、scrollback 零增长、历史零重复；突发结束回调 onBurstEnd
 * （历史落库由 bridge 尾部重放负责，本层不回放）；退出 flush 仅在突发中兜底一次。
 * 普通写入剥离 ESC[3J；其余成员直通原流。用 PassThrough 冒充 WriteStream。
 */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { PassThrough } from 'stream';
import { createScrollbackGuard } from '../src/tui/stdoutGuard';

const ESC = '\u001B';
/** ansi-escapes 7.x 的 clearTerminal 原样（ink 超高帧分支的写入前缀） */
const INK_CLEAR = `${ESC}[2J${ESC}[3J${ESC}[H`;

const ROWS = 24;

function makeFake(): { stream: NodeJS.WriteStream; written: () => string; reset: () => void } {
  const pt = new PassThrough();
  let chunks: Buffer[] = [];
  pt.on('data', (c: Buffer) => chunks.push(c));
  const stream = Object.assign(pt, { rows: ROWS, columns: 80, isTTY: true }) as unknown as NodeJS.WriteStream;
  return {
    stream,
    written: () => Buffer.concat(chunks).toString('utf8'),
    reset: () => {
      chunks = [];
    },
  };
}

/** 构造超高帧 payload：hist 条历史行 + 一行动态帧 */
function tallChunk(hist: number, frame: string): string {
  const lines = Array.from({ length: hist }, (_, i) => `HIST-${String(i).padStart(3, '0')}`);
  return INK_CLEAR + lines.join('\n') + '\n' + frame;
}

test('持续超高帧：每次只画视口尾部，历史头部永不写出、无 3J、零滚动', () => {
  const { stream, written } = makeFake();
  const { stdout } = createScrollbackGuard(stream);
  for (let k = 0; k <= 20; k++) stdout.write(tallChunk(100, `spin-${k}`));
  const out = written();
  assert.ok(!out.includes(`${ESC}[3J`), '不得写出 ESC[3J');
  assert.ok(!out.includes('HIST-000'), '历史头部不得写出（含首帧——落库走 bridge 尾部重放）');
  assert.ok(out.includes('spin-20'), '动态帧需持续更新');
  // 每次重绘 ≤ rows-1 行：清屏后写入不产生滚动，即 scrollback 零增长
  for (const seg of out.split(`${ESC}[2J${ESC}[H`).slice(1)) {
    assert.ok(seg.split('\n').length <= ROWS - 1, `单次重绘超出视口预算：${seg.split('\n').length} 行`);
  }
});

test('突发结束：不回放任何历史字节，异步触发 onBurstEnd 回调', async () => {
  const { stream, written, reset } = makeFake();
  let burstEnds = 0;
  const { stdout } = createScrollbackGuard(stream, { onBurstEnd: () => burstEnds++ });
  for (let k = 0; k < 5; k++) stdout.write(tallChunk(100, `spin-${k}`));
  reset();
  stdout.write('normal-frame');
  assert.equal(written(), 'normal-frame', '突发结束只放行普通写入，无历史回放');
  assert.equal(burstEnds, 0, '回调必须异步（不在写入路径内重入渲染）');
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(burstEnds, 1, '突发结束后回调恰好一次');
  // 非突发期间的普通写入不再触发回调
  stdout.write('another');
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(burstEnds, 1);
});

test('退出 flush：仍在突发中则完整写出最后一帧（重复优于丢失），否则空操作', () => {
  const { stream, written, reset } = makeFake();
  const guard = createScrollbackGuard(stream);
  guard.flush();
  assert.equal(written(), '', '非突发 flush 为空操作');
  guard.stdout.write(tallChunk(50, 'spin'));
  reset();
  guard.flush();
  const out = written();
  assert.ok(out.includes('HIST-000') && out.includes('HIST-049'), 'flush 应完整写出最后一帧');
  assert.ok(!out.includes(`${ESC}[3J`));
  reset();
  guard.flush();
  assert.equal(written(), '', '重复 flush 为空操作');
});

test('普通写入剥离 ESC[3J；正文字面 "[3J"（无 ESC）不受影响', () => {
  const { stream, written } = makeFake();
  const { stdout } = createScrollbackGuard(stream);
  stdout.write(`${ESC}[3J a [3J b ${ESC}[3J`);
  assert.equal(written(), ' a [3J b ');
});

test('非字符串 chunk 与普通写入原样直通', () => {
  const { stream, written } = makeFake();
  const { stdout } = createScrollbackGuard(stream);
  stdout.write('plain');
  stdout.write(Buffer.from(' buf'));
  assert.equal(written(), 'plain buf');
});

test('属性与事件直通原流：rows 可读、resize 监听收发一致', () => {
  const { stream } = makeFake();
  const { stdout } = createScrollbackGuard(stream);
  assert.equal(stdout.rows, ROWS);
  let fired = 0;
  const onResize = (): void => {
    fired++;
  };
  stdout.on('resize', onResize);
  stream.emit('resize'); // 原流上触发，代理注册的监听应收到
  stdout.off('resize', onResize);
  stream.emit('resize');
  assert.equal(fired, 1);
});
