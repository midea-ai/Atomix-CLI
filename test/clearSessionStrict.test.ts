/**
 * /clear 准备阶段失败(LLM 日志登记失败,严格模式 ATOMIX_LLM_LOG_STRICT=1):旧会话原样保留,send 返回错误。
 * 严格开关是 core 模块加载时读的常量,所以单独成文件、在 import 之前设 env;登记失败靠把日志根目录指到一个
 * 普通文件底下(mkdir ENOTDIR)注入,只在 startSession 之后切换,建会话本身不受影响。
 */
import { test, before, after } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

let root: string;
const saved: Record<string, string | undefined> = {};
before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'atomix-clear-strict-'));
  for (const k of ['ATOMIX_ROOT', 'ATOMIX_LLM_LOG_ROOT', 'ATOMIX_LLM_LOG_STRICT']) saved[k] = process.env[k];
  process.env.ATOMIX_ROOT = path.join(root, 'atomix-root');
  process.env.ATOMIX_LLM_LOG_ROOT = path.join(root, 'llm-logs');
  process.env.ATOMIX_LLM_LOG_STRICT = '1';
  fs.mkdirSync(process.env.ATOMIX_ROOT, { recursive: true });
  fs.mkdirSync(process.env.ATOMIX_LLM_LOG_ROOT, { recursive: true });
});
after(() => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  fs.rmSync(root, { recursive: true, force: true });
});

test('/clear:日志登记失败(严格模式)→ session:error,id / 消息 / 日志句柄全部保留', async () => {
  const { createSessionCore, startSession, discardSessionCore } = await import('../src/session');
  const cwd = fs.mkdtempSync(path.join(root, 'proj-'));
  const handle = createSessionCore({ cwd, multiSession: true, logLevel: 'none' });
  const session = await startSession(handle, { sessionId: 'strict-sess' });
  try {
    // 注入登记失败:根目录指到普通文件之下
    const blocker = path.join(root, 'blocker-file');
    fs.writeFileSync(blocker, 'x');
    process.env.ATOMIX_LLM_LOG_ROOT = path.join(blocker, 'sub');
    let clearedCount = 0;
    const errors: Array<{ type: string }> = [];
    session.on('session:cleared', () => { clearedCount++; });
    session.on<{ type: string }>('session:error', (d) => errors.push(d));
    const r = await session.send('/clear', { timeoutMs: 5000 });
    assert.ok(r.error, '严格模式下登记失败必须以错误结束');
    assert.equal(r.error!.type, 'clear_failed');
    assert.equal(clearedCount, 0);
    assert.equal(errors.length, 1);
    assert.equal(session.sessionId, 'strict-sess');
    assert.equal(session.core.getCurrentSessionId(), 'strict-sess');
    // 恢复根目录后 /clear 正常
    process.env.ATOMIX_LLM_LOG_ROOT = path.join(root, 'llm-logs');
    const ok = await session.send('/clear', { timeoutMs: 5000 });
    assert.equal(ok.error, undefined, JSON.stringify(ok));
    assert.equal(clearedCount, 1);
    assert.notEqual(session.sessionId, 'strict-sess');
  } finally {
    await session.dispose().catch(() => undefined);
    await discardSessionCore(handle).catch(() => undefined);
  }
});
