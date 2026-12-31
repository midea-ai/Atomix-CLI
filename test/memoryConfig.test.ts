/**
 * cli 记忆 / 人设配置接线测试（docs/memory-v1.md §12 "cli appConfig"）。
 * 夹具：mkdtemp 充当 ATOMIX_ROOT；core 侧函数直引源码，验证端到端（路径 → 注入 → 权限口子）。
 */
import { test, before, after } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { resolveContextFiles, readContextSections, getAgentOwnedFilePaths } from 'atomix-core/internal/util/rules';
import { isAgentOwnedFile } from 'atomix-core/internal/util/filePermission';
import { getProjectHistoryDir } from 'atomix-core/internal/util/savePath';

let rootLink: string; // ATOMIX_ROOT（本身是 symlink，模拟 home 为 symlink 的场景）
let rootReal: string;
let cwd: string;
let savedRoot: string | undefined;

before(() => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'atomix-memory-')));
  rootReal = path.join(base, 'real-root');
  rootLink = path.join(base, 'root-link');
  fs.mkdirSync(rootReal);
  fs.symlinkSync(rootReal, rootLink);
  cwd = path.join(base, 'project');
  fs.mkdirSync(cwd);
  savedRoot = process.env.ATOMIX_ROOT;
  process.env.ATOMIX_ROOT = rootLink;
});

after(() => {
  if (savedRoot === undefined) delete process.env.ATOMIX_ROOT;
  else process.env.ATOMIX_ROOT = savedRoot;
  fs.rmSync(path.dirname(rootReal), { recursive: true, force: true });
});

async function load() {
  const { buildContextFilesConfig, buildPotentialContextFiles, resolveMemorySettings, memoryStatusLine } = await import('../src/appConfig');
  const { getMemoryPaths } = await import('../src/memoryPaths');
  return { buildContextFilesConfig, buildPotentialContextFiles, resolveMemorySettings, memoryStatusLine, getMemoryPaths };
}

test('getMemoryPaths：根目录取 realpath，slug 与 history/<slug> 同键', async () => {
  const { getMemoryPaths } = await load();
  const p = getMemoryPaths(cwd);
  assert.equal(p.root, rootReal);
  assert.equal(p.soul, path.join(rootReal, 'SOUL.md'));
  assert.equal(p.globalMemory, path.join(rootReal, 'MEMORY.md'));
  assert.equal(p.projectMemory, path.join(rootReal, 'projects', p.slug, 'MEMORY.md'));
  assert.equal(p.slug, path.basename(getProjectHistoryDir(cwd)));
});

test('缺省 config：persona 关、memory 全开，两键值正确且 projects/<slug>/ 已建', async () => {
  const { buildContextFilesConfig, resolveMemorySettings, getMemoryPaths } = await load();
  assert.deepEqual(resolveMemorySettings({}), { persona: false, memoryGlobal: true, memoryProject: true });
  const p = getMemoryPaths(cwd);
  const ctx = buildContextFilesConfig(cwd, {});
  assert.equal(ctx.personaFile, null);
  assert.deepEqual(ctx.memoryFiles, [
    { path: p.globalMemory, label: 'user-level' },
    { path: p.projectMemory, label: 'project-level' },
  ]);
  assert.ok(fs.statSync(p.projectDir).isDirectory());
  assert.ok(!fs.existsSync(p.projectMemory), '记忆文件不预创建');
});

test('memory.enabled=false → memoryFiles null，且不建目录', async () => {
  const { buildContextFilesConfig, getMemoryPaths } = await load();
  const other = path.join(path.dirname(cwd), 'project-off');
  fs.mkdirSync(other);
  const ctx = buildContextFilesConfig(other, { memory: { enabled: false } });
  assert.equal(ctx.memoryFiles, null);
  assert.ok(!fs.existsSync(getMemoryPaths(other).projectDir));
  // global/project 都关 → 同样 null（不给 core 空数组）
  assert.equal(buildContextFilesConfig(other, { memory: { global: false, project: false } }).memoryFiles, null);
});

test('memory.project=false → 只含全局；memory.global=false → 只含项目', async () => {
  const { buildContextFilesConfig, getMemoryPaths } = await load();
  const p = getMemoryPaths(cwd);
  const onlyGlobal = buildContextFilesConfig(cwd, { memory: { project: false } }).memoryFiles;
  assert.deepEqual(onlyGlobal, [{ path: p.globalMemory, label: 'user-level' }]);
  const onlyProject = buildContextFilesConfig(cwd, { memory: { global: false } }).memoryFiles;
  assert.deepEqual(onlyProject, [{ path: p.projectMemory, label: 'project-level' }]);
});

test('persona.enabled=true → personaFile 指向 ~/.atomix/SOUL.md（realpath）', async () => {
  const { buildContextFilesConfig, getMemoryPaths } = await load();
  const ctx = buildContextFilesConfig(cwd, { persona: { enabled: true } });
  assert.equal(ctx.personaFile, getMemoryPaths(cwd).soul);
});

test('端到端：persona 关时 cwd/SOUL.md 不被读；记忆按 用户级→项目级 注入且带 label', async () => {
  const { buildContextFilesConfig, getMemoryPaths } = await load();
  const p = getMemoryPaths(cwd);
  fs.writeFileSync(path.join(cwd, 'SOUL.md'), 'stale project persona');
  fs.writeFileSync(p.globalMemory, '- prefers pnpm');
  fs.writeFileSync(p.projectMemory, '- run tests with tsx');
  const dirs = { workingDir: cwd, agentDataDir: cwd };
  const resolved = resolveContextFiles(buildContextFilesConfig(cwd, {}), dirs);
  assert.equal(resolved.personaReadFile, null);
  assert.equal(resolved.personaWriteFile, null);
  const sections = readContextSections(resolved, { forSubagent: false });
  assert.deepEqual(sections.map((s) => s.kind), ['memory', 'memory']);
  assert.match(sections[0].heading, /user-level/);
  assert.match(sections[1].heading, /project-level/);
  assert.ok(!sections.some((s) => s.content.includes('stale project persona')));
  // 子代理同样拿到两份记忆
  assert.equal(readContextSections(resolved, { forSubagent: true }).length, 2);
});

test('端到端：ATOMIX_ROOT 为 symlink 时，记忆文件仍是 agent-owned（模型写记忆不弹卡）', async () => {
  const { buildContextFilesConfig, getMemoryPaths } = await load();
  const p = getMemoryPaths(cwd);
  const ctx = buildContextFilesConfig(cwd, { persona: { enabled: true } });
  const owned = getAgentOwnedFilePaths(ctx);
  assert.deepEqual(owned, [p.soul, p.globalMemory, p.projectMemory]);
  assert.ok(isAgentOwnedFile(p.projectMemory, owned));
  assert.ok(isAgentOwnedFile(p.globalMemory, owned));
  assert.ok(isAgentOwnedFile(p.soul, owned));
  // 经 symlink 根写同一文件也放行（按 realpath 判）
  assert.ok(isAgentOwnedFile(path.join(rootLink, 'MEMORY.md'), owned));
  // 同目录其他文件不放行
  assert.ok(!isAgentOwnedFile(path.join(p.root, 'model.conf'), owned));
  // 若不 realpath 根目录直接声明，口子会整体作废——这正是 getMemoryPaths 要 realpath 的原因
  assert.ok(!isAgentOwnedFile(p.globalMemory, [path.join(rootLink, 'MEMORY.md')]));
});

test('memoryStatusLine 摘要', async () => {
  const { memoryStatusLine } = await load();
  assert.equal(memoryStatusLine({}), 'on (global, project) · persona off');
  assert.equal(memoryStatusLine({ memory: { project: false }, persona: { enabled: true } }), 'on (global) · persona on');
  assert.equal(memoryStatusLine({ memory: { enabled: false } }), 'off · persona off');
  // harness 偏移(M4 三态)只加后缀,供给层文字不变;null/未传 = 无后缀(override 已保证与 base 异态才非 null)
  assert.equal(memoryStatusLine({}, { harnessMemory: 'off' }), 'on (global, project) · persona off · 当前 harness 已关记忆注入');
  assert.equal(memoryStatusLine({ memory: { enabled: false } }, { harnessMemory: 'on' }), 'off · persona off · 当前 harness 已开记忆注入');
  assert.equal(memoryStatusLine({}, { harnessPersona: 'on' }), 'on (global, project) · persona off · 当前 harness 已开人设注入');
  assert.equal(
    memoryStatusLine({ persona: { enabled: true } }, { harnessMemory: 'off', harnessPersona: 'off' }),
    'on (global, project) · persona on · 当前 harness 已关记忆注入 · 当前 harness 已关人设注入',
  );
  assert.equal(memoryStatusLine({}, { harnessMemory: null, harnessPersona: null }), 'on (global, project) · persona off');
  // 修订 5:专属人设替换 base 的(双方都开,换了文件)
  assert.equal(memoryStatusLine({ persona: { enabled: true } }, { harnessPersona: 'swap' }), 'on (global, project) · persona on · 当前 harness 使用专属人设');
});

test('buildPotentialContextFiles(M4):无视总开关,尊重 global/project 细分;全关死时 memoryFiles 为 null', async () => {
  const { buildPotentialContextFiles, getMemoryPaths } = await load();
  const p = getMemoryPaths(cwd);
  // 总开关关着:potential 仍给全量(harness `memory: on` 用它开;人设无 potential,不借 base)
  const pot = buildPotentialContextFiles(cwd, { persona: { enabled: false }, memory: { enabled: false } });
  assert.ok(!('personaFile' in pot));
  assert.deepEqual(pot.memoryFiles, [
    { path: p.globalMemory, label: 'user-level' },
    { path: p.projectMemory, label: 'project-level' },
  ]);
  assert.ok(fs.existsSync(path.dirname(p.projectMemory))); // projects/<slug>/ 已建
  // 显式 false 的细分不越过
  assert.deepEqual(buildPotentialContextFiles(cwd, { memory: { project: false } }).memoryFiles, [
    { path: p.globalMemory, label: 'user-level' },
  ]);
  // 两个 scope 都显式关死:null(harness `on` 无货可开)
  assert.equal(buildPotentialContextFiles(cwd, { memory: { global: false, project: false } }).memoryFiles, null);
});
