import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { type AddressInfo } from 'node:net';
import { type AtomixCore, testApiConnection } from 'atomix-core';
import { addModelWizard } from '../src/modelWizard';
import { PROVIDERS } from '../src/providers';

for (const adapt of ['anthropic', 'openai'] as const) {
  for (const trailingSlash of ['', '/']) {
    test(`OpenRouter wizard: ${adapt}, trailing slash ${Boolean(trailingSlash)}`, async (t) => {
      const requests: string[] = [];
      const server = createServer((req, res) => {
        requests.push(req.url!);
        let body = '';
        req.on('data', (chunk) => { body += chunk; });
        req.on('end', () => {
          const request = JSON.parse(body);
          res.setHeader('Content-Type', 'application/json');
          if (request.thinking?.type === 'disabled' || request.reasoning_effort === 'none') {
            res.statusCode = 400;
            res.end(JSON.stringify({ error: 'Reasoning is mandatory for this endpoint and cannot be disabled.' }));
            return;
          }
          res.end(JSON.stringify(adapt === 'anthropic'
            ? { content: [{ type: 'text', text: 'YES' }] }
            : { choices: [{ message: { content: 'YES' } }] }));
        });
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      t.after(() => new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve())));
      t.mock.method(console, 'log', () => {});
      const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const baseURL = `${origin}/api/v1${trailingSlash}`;
      const modelName = 'anthropic/claude-fable-5.2';
      let saved: Parameters<AtomixCore['addModel']>[0] | undefined;
      let discovery: { baseURL: string; adapt: string } | undefined;
      let validation: Awaited<ReturnType<typeof testApiConnection>> | undefined;
      const core = {
        getLocale: () => 'en-US',
        fetchAvailableModels: async (params: { baseURL: string; adapt: string }) => {
          discovery = params;
          return { success: true, models: [{ id: modelName }] };
        },
        addModel: async (params: Parameters<AtomixCore['addModel']>[0]) => {
          saved = params;
          // 使用本地服务验证 core 的真实请求，在向导外断言，避免失败被 catch 吞掉。
          validation = await testApiConnection(params);
        },
        getModelData: async () => ({ modelList: [] }),
        applyTaskModel: async () => {},
      } as unknown as AtomixCore;
      const answers = [
        String(PROVIDERS.findIndex((p) => p.key === 'openrouter') + 1),
        baseURL, 'test-key', adapt === 'anthropic' ? '2' : '1',
        '', '', '', '', '',
      ];
      const added = await addModelWizard(core, async () => {
        assert.ok(answers.length, 'unexpected wizard prompt');
        return answers.shift()!;
      });
      assert.ok(validation, '向导应执行连通性验证');
      assert.equal(validation.success, true, validation.message);
      assert.equal(discovery?.baseURL, baseURL, '拉取模型列表应保留原始地址');
      assert.equal(discovery?.adapt, adapt);
      assert.equal(added, true);
      assert.equal(answers.length, 0);
      assert.equal(saved?.baseURL, baseURL, '保存模型应保留用户输入的地址');
      assert.equal(saved?.adapt, adapt);
      assert.deepEqual(requests, [adapt === 'anthropic' ? '/api/v1/messages' : '/api/v1/chat/completions']);
    });
  }
}
