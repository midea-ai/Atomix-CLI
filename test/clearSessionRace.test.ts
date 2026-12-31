import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

for (const cancelNext of [false, true]) {
  test(`/clear 取消后立即开始下一轮：旧轮收尾不能${cancelNext ? '破坏新轮中断' : '提前结束新轮'}`, async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atomix-clear-race-'));
    const saved = [process.env.ATOMIX_ROOT, process.env.ATOMIX_LLM_LOG_ROOT];
    process.env.ATOMIX_ROOT = path.join(root, 'config');
    process.env.ATOMIX_LLM_LOG_ROOT = path.join(root, 'logs');
    const { createSessionCore, startSession } = await import('../src/session');
    const s = await startSession(createSessionCore({ cwd: root, multiSession: true, logLevel: 'none' }), { sessionId: 'original' });
    // 只替换日志登记边界，真实 core / SessionImpl 负责输入、中断、事件和收尾。
    const engine = (s.core as unknown as { session: { engine: {
      acquireLlmLogHandle(id: string): Promise<unknown>;
      myStateManager: { currentAbortController: AbortController | null };
      myHookManager: unknown;
    } } }).session.engine;
    const entered = [deferred<void>(), deferred<void>()];
    const gates = [deferred<null>(), deferred<null>()];
    let calls = 0;
    engine.acquireLlmLogHandle = () => {
      const i = calls++;
      entered[i].resolve();
      return gates[i].promise;
    };
    let stopHooks = 0;
    engine.myHookManager = {
      hasHooksForEvent: (event: string) => event === 'Stop',
      getMatchingHooks: () => { stopHooks++; return []; },
    };
    let cleared = 0;
    s.on('session:cleared', () => { cleared++; });
    try {
      const ac = new AbortController();
      const first = s.send('/clear', { signal: ac.signal });
      await entered[0].promise;
      ac.abort();
      assert.equal((await first).error?.type, 'aborted');
      let settled = false;
      const nextAc = new AbortController();
      const next = s.send('/clear', { signal: nextAc.signal }).then((r) => { settled = true; return r; });
      await entered[1].promise;
      const controller = engine.myStateManager.currentAbortController;
      assert.ok(controller);
      gates[0].resolve(null);
      // 排空已释放的第一轮 Promise 链；第二轮仍被独立 gate 阻塞，不依赖毫秒延迟。
      await new Promise<void>((r) => setImmediate(r));
      assert.equal(settled, false, '旧轮 idle 不得结算新轮 send');
      assert.equal(engine.myStateManager.currentAbortController, controller, '旧轮不得清掉新轮控制器');
      assert.equal(stopHooks, 0, '旧轮不得为新会话执行 Stop hook');
      assert.equal(s.sessionId, 'original');
      assert.equal(cleared, 0);
      if (cancelNext) {
        nextAc.abort();
        assert.equal((await next).error?.type, 'aborted');
        assert.equal(controller.signal.aborted, true, '新轮仍能中断 core');
      }
      gates[1].resolve(null);
      const result = await next;
      await new Promise<void>((r) => setImmediate(r));
      if (cancelNext) {
        assert.equal(s.sessionId, 'original');
        assert.equal(cleared, 0);
        assert.equal(stopHooks, 0);
      } else {
        assert.equal(result.error, undefined);
        assert.notEqual(s.sessionId, 'original');
        assert.equal(cleared, 1);
        assert.equal(stopHooks, 1);
      }
    } finally {
      gates.forEach((g) => g.resolve(null));
      await s.dispose();
      for (const [i, key] of ['ATOMIX_ROOT', 'ATOMIX_LLM_LOG_ROOT'].entries()) {
        if (saved[i] === undefined) delete process.env[key]; else process.env[key] = saved[i];
      }
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}
