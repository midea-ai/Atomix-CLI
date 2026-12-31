/**
 * extManifest.test.ts — 清单收集与授权持久化(docs/modality-extension-v1.md A2 / A7)
 *   插件声明 + 本地扩展;${ATOMIX_PLUGIN_ROOT};重名跳过;非法项 ⚠;hosts 过滤;dataDir 创建;
 *   grants:首次装载全部未授权、新增能力默认未授权、declared ∩ granted、grant/revoke 落盘并回调
 * 用法:npx tsx --import ./test/setup.ts --test test/extManifest.test.ts
 */
import { test, before, after } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

let root: string;
let savedRoot: string | undefined;
before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'atomix-ext-'));
  savedRoot = process.env.ATOMIX_ROOT;
  process.env.ATOMIX_ROOT = path.join(root, 'atomix-root');
  fs.mkdirSync(process.env.ATOMIX_ROOT, { recursive: true });
});
after(() => {
  if (savedRoot === undefined) delete process.env.ATOMIX_ROOT;
  else process.env.ATOMIX_ROOT = savedRoot;
  fs.rmSync(root, { recursive: true, force: true });
});

test('manifest:插件声明与本地扩展合并;PLUGIN_ROOT 解析;重名 / 非法 / 非 tui 处理;dataDir 已创建', async () => {
  const { collectExtensions, extensionsRoot } = await import('../src/extensions/manifest');
  const localRoot = extensionsRoot();
  fs.mkdirSync(path.join(localRoot, 'ocr2'), { recursive: true });
  fs.writeFileSync(path.join(localRoot, 'ocr2', 'extension.json'), JSON.stringify({ command: 'python3', args: ['${ATOMIX_PLUGIN_ROOT}/main.py'], capabilities: ['input', 'bogus'] }));
  fs.mkdirSync(path.join(localRoot, 'ocr'), { recursive: true });
  fs.writeFileSync(path.join(localRoot, 'ocr', 'extension.json'), JSON.stringify({ command: 'python3' })); // 与插件的 ocr 重名:后加载跳过
  fs.mkdirSync(path.join(localRoot, 'voice', 'data'), { recursive: true }); // 只有 data/ 的目录不是本地扩展
  fs.mkdirSync(path.join(localRoot, 'broken'), { recursive: true });
  fs.writeFileSync(path.join(localRoot, 'broken', 'extension.json'), '{not json');
  const plugins = [
    { pluginName: 'atomix-voice', sourceId: 'src1', pluginDir: '/p/voice', extensions: [
      { name: 'voice', command: 'uv', args: ['run', '--directory', '${ATOMIX_PLUGIN_ROOT}/sidecar'], env: { ROOT: '${ATOMIX_PLUGIN_ROOT}' }, hosts: ['tui', 'serve'], capabilities: ['input', 'draft', 'interrupt', 'quick', 'status', 'permit', 'input'] },
      { name: 'Bad Name!', command: 'x' },
      { name: 'noCmd' },
      { name: 'ocr', command: 'dup' },
      { name: 'serveonly', command: 'x', hosts: ['serve'] },
    ] },
    { pluginName: 'weird', sourceId: 'src1', pluginDir: '/p/weird', extensions: { not: 'array' } },
  ];
  const { manifests, warnings } = collectExtensions(plugins, 'tui', localRoot);
  assert.deepEqual(manifests.map((m) => m.name), ['voice', 'ocr', 'ocr2']);
  const voice = manifests[0];
  assert.equal(voice.extId, 'src1/atomix-voice/voice');
  assert.deepEqual(voice.args, ['run', '--directory', '/p/voice/sidecar']);
  assert.deepEqual(voice.env, { ROOT: '/p/voice' });
  assert.deepEqual(voice.hosts, ['tui']);
  assert.deepEqual(voice.capabilities, ['input', 'draft', 'interrupt', 'quick', 'status', 'permit']);
  assert.ok(fs.existsSync(voice.dataDir) && voice.dataDir === path.join(localRoot, 'voice', 'data'));
  const ocr = manifests[2];
  assert.equal(ocr.extId, 'local/-/ocr2');
  assert.deepEqual(ocr.args, [path.join(localRoot, 'ocr2', 'main.py')]);
  assert.deepEqual(ocr.capabilities, ['input']);
  const reasons = warnings.map((w) => `${w.code}:${w.params.reason ?? w.params.name}`);
  assert.ok(reasons.some((r) => r.includes('unsupported host "serve"')));
  assert.ok(reasons.some((r) => r.includes('invalid extension name')));
  assert.ok(reasons.some((r) => r.includes('"command" is required')));
  assert.ok(reasons.some((r) => r.startsWith('cli.ext.warnDuplicate:ocr')), '本地 ocr 后加载被跳过');
  assert.ok(reasons.some((r) => r.includes('must be an array')));
  assert.ok(reasons.some((r) => r.includes('invalid JSON')));
  assert.ok(reasons.some((r) => r.includes('unknown capability "bogus"')));
  // 插件的 ocr 先到,本地 ocr 被跳过 → 生效的是插件那份
  assert.equal(manifests[1].extId, 'src1/atomix-voice/ocr');
});

test('grants:首次装载全部未授权;新增能力默认未授权并返回;declared ∩ granted;grant / revoke 落盘并回调', async () => {
  const { GrantsStore, grantsFilePath } = await import('../src/extensions/grants');
  const g = new GrantsStore({});
  const changes: Array<[string, string[]]> = [];
  g.onChange = (id, caps) => changes.push([id, caps]);
  assert.deepEqual(g.reconcile('src1/p/voice', ['input', 'quick']), ['input', 'quick'], '首次:全部是新增');
  assert.deepEqual(g.effective('src1/p/voice', ['input', 'quick']), []);
  assert.ok(g.grant('src1/p/voice', 'input'));
  assert.ok(!g.grant('src1/p/voice', 'input'));
  assert.deepEqual(g.effective('src1/p/voice', ['input', 'quick']), ['input']);
  // 插件更新新增 permit:只有 permit 是新增,已授的 input 保留
  assert.deepEqual(g.reconcile('src1/p/voice', ['input', 'quick', 'permit']), ['permit']);
  assert.deepEqual(g.effective('src1/p/voice', ['input', 'quick', 'permit']), ['input']);
  // 从磁盘重读一致
  const reread = new GrantsStore();
  assert.deepEqual(reread.record('src1/p/voice')?.granted, ['input']);
  assert.deepEqual(reread.record('src1/p/voice')?.declaredAt, ['input', 'quick', 'permit']);
  assert.ok(g.revoke('src1/p/voice', 'input'));
  assert.ok(!g.revoke('src1/p/voice', 'input'));
  assert.deepEqual(changes, [['src1/p/voice', ['input']], ['src1/p/voice', []]]);
  assert.ok(fs.existsSync(grantsFilePath()));
  // 声明缩减:granted 里不再声明的能力被剔除
  g.grant('src1/p/voice', 'quick');
  g.reconcile('src1/p/voice', ['input']);
  assert.deepEqual(g.record('src1/p/voice')?.granted, []);
});
