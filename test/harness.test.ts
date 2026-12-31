/**
 * harness 装配层测试（node:test，经 tsx --test 运行）。
 * 纯函数 resolveHarness 直接测；定义加载与项目态文件在 mkdtemp 夹具上验证，
 * 库目录通过 ATOMIX_ROOT 环境变量指向夹具（paths.getAtomixRoot 优先读它）。
 */
import { test, before, after } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

let root: string; // 充当 ATOMIX_ROOT
let savedRoot: string | undefined;

before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'atomix-harness-'));
  savedRoot = process.env.ATOMIX_ROOT;
  process.env.ATOMIX_ROOT = root;
  // 夹具:一份完整 harness + 一份坏 yaml
  const dir = path.join(root, 'harness', 'rust-perf');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'harness.yaml'), [
    'name: rust-perf',
    'description: 测试用',
    'rules: rules.md',
    'tools:',
    '  mode: blacklist',
    '  disable: [NotebookEdit]',
    '  defer: [FormUI]',
    '  pin: [mcp__feishu__send]',
    'skills:',
    '  mode: whitelist',
    '  enable: [code-review]',
    'agents:',
    '  disable: [Explore]',
    'signature: { keywords: [rust] }   # 阶段二字段,应被忽略',
  ].join('\n'));
  fs.writeFileSync(path.join(dir, 'rules.md'), '- 先跑 benchmark 再改代码\n- 不要裸 unwrap\n');
  const bad = path.join(root, 'harness', 'broken');
  fs.mkdirSync(bad, { recursive: true });
  fs.writeFileSync(path.join(bad, 'harness.yaml'), '');
});

after(() => {
  if (savedRoot === undefined) delete process.env.ATOMIX_ROOT;
  else process.env.ATOMIX_ROOT = savedRoot;
  fs.rmSync(root, { recursive: true, force: true });
});

// 动态 import:确保 ATOMIX_ROOT 已指向夹具后再加载模块
async function mod() {
  return await import('../src/harness');
}

const CTX = {
  baseline: { useTools: ['Bash', 'Read', 'NotebookEdit', 'FormUI', 'ToolSearch'] },
  allToolNames: ['Bash', 'Read', 'NotebookEdit', 'FormUI', 'ToolSearch', 'LaunchUI'],
  allSkillNames: ['code-review', 'pdf', 'xlsx'],
  allAgentNames: ['Explore', 'Plan'],
  mcpServerNames: ['gomoku', 'feishu'],
  modelNames: ['alpha[p1]', 'beta[p2]'],
  baseModels: { main: 'alpha[p1]', quick: 'beta[p2]' },
};

test('listHarnesses:base 恒在首位,库目录扫描', async () => {
  const { listHarnesses, BASE_HARNESS } = await mod();
  const names = listHarnesses();
  assert.equal(names[0], BASE_HARNESS);
  assert.ok(names.includes('rust-perf'));
  assert.ok(names.includes('broken')); // 有 harness.yaml 即列出,坏内容在 load 时报
});

test('loadHarnessDoc:字段规范化 + 规则段读入 + 阶段二字段忽略', async () => {
  const { loadHarnessDoc } = await mod();
  const doc = loadHarnessDoc('rust-perf');
  assert.equal(doc.name, 'rust-perf');
  assert.deepEqual(doc.tools.disable, ['NotebookEdit']);
  assert.deepEqual(doc.tools.pin, ['mcp__feishu__send']);
  assert.equal(doc.skills.mode, 'whitelist');
  assert.ok(doc.rulesText.includes('benchmark'));
  assert.throws(() => loadHarnessDoc('broken'));
  assert.throws(() => loadHarnessDoc('不存在'));
});

test('resolveHarness:blacklist 工具从基线剔除;defer/pin/规则段透传', async () => {
  const { resolveHarness, loadHarnessDoc } = await mod();
  const r = resolveHarness(loadHarnessDoc('rust-perf'), CTX);
  assert.deepEqual(r.useTools, ['Bash', 'Read', 'FormUI', 'ToolSearch']); // 基线 − NotebookEdit
  assert.deepEqual(r.deferBuiltinTools, ['FormUI']);
  assert.deepEqual(r.pinnedTools, ['mcp__feishu__send']);
  assert.ok(r.customRules.includes('unwrap'));
});

test('resolveHarness:skill whitelist 求补,agent blacklist 直取', async () => {
  const { resolveHarness, loadHarnessDoc } = await mod();
  const r = resolveHarness(loadHarnessDoc('rust-perf'), CTX);
  assert.deepEqual([...r.skillsDisabled].sort(), ['pdf', 'xlsx']); // 全集 − enable
  assert.deepEqual([...r.agentsDisabled], ['Explore']);
});

test('resolveHarness:null(base)= 基线原样,完整快照语义', async () => {
  const { resolveHarness, BASE_HARNESS } = await mod();
  const r = resolveHarness(null, CTX);
  assert.equal(r.name, BASE_HARNESS);
  assert.deepEqual(r.useTools, CTX.baseline.useTools);
  assert.equal(r.customRules, '');
  assert.equal(r.pinnedTools.length, 0);
  assert.equal(r.skillsDisabled.size, 0);
});

test('resolveHarness:tools whitelist 模式 enable 即全集', async () => {
  const { resolveHarness, loadHarnessDoc } = await mod();
  // 临时写一份 whitelist harness
  const dir = path.join(root, 'harness', 'narrow');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'harness.yaml'), 'name: narrow\ntools:\n  mode: whitelist\n  enable: [Read, Grep]\n');
  const r = resolveHarness(loadHarnessDoc('narrow'), CTX);
  assert.deepEqual(r.useTools, ['Read', 'Grep']);
});

// ===== 第五轮评审回归(2026-08-28):全集污染 / 空白名单 / 路径越界 =====

test('resolveHarness:tools whitelist 空 enable = 什么都不允许(不回落基线)', async () => {
  const { resolveHarness, loadHarnessDoc } = await mod();
  const dir = path.join(root, 'harness', 'empty-wl');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'harness.yaml'), 'name: empty-wl\ntools:\n  mode: whitelist\n');
  const r = resolveHarness(loadHarnessDoc('empty-wl'), CTX);
  assert.deepEqual(r.useTools, []); // 空白名单 ≠ 全量放行
});

test('resolveHarness:whitelist 下 disable/useTools 被忽略,enable 即全部许可', async () => {
  const { resolveHarness, loadHarnessDoc } = await mod();
  const dir = path.join(root, 'harness', 'wl-mixed');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'harness.yaml'),
    'name: wl-mixed\ntools:\n  mode: whitelist\n  enable: [Read]\n  disable: [Bash]\n  useTools: [Bash, Edit]\n');
  const r = resolveHarness(loadHarnessDoc('wl-mixed'), CTX);
  assert.deepEqual(r.useTools, ['Read']);
});

test('resolveHarness:blacklist 空 disable = 基线原样', async () => {
  const { resolveHarness, loadHarnessDoc } = await mod();
  const dir = path.join(root, 'harness', 'noop-bl');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'harness.yaml'), 'name: noop-bl\ntools:\n  mode: blacklist\n');
  const r = resolveHarness(loadHarnessDoc('noop-bl'), CTX);
  assert.deepEqual(r.useTools, CTX.baseline.useTools);
});

test('loadHarnessDoc:名称路径穿越一律拒绝', async () => {
  const { loadHarnessDoc } = await mod();
  for (const evil of ['../evil', '../../x/y', 'a/b', 'a\\b', '.', '..', '']) {
    assert.throws(() => loadHarnessDoc(evil), /非法 harness 名称/, `应拒绝:${evil}`);
  }
});

test('loadHarnessDoc:rules 字面路径越界抛错(不当作"无规则段"吞掉)', async () => {
  const { loadHarnessDoc } = await mod();
  const dir = path.join(root, 'harness', 'sneaky');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'harness.yaml'), 'name: sneaky\nrules: ../../secret.md\n');
  assert.throws(() => loadHarnessDoc('sneaky'), /必须位于 harness 目录内/);
  // 绝对路径同样拒绝
  fs.writeFileSync(path.join(dir, 'harness.yaml'), `name: sneaky\nrules: ${path.join(root, 'outside.md')}\n`);
  assert.throws(() => loadHarnessDoc('sneaky'), /必须位于 harness 目录内/);
});

test('loadHarnessDoc:rules symlink 指向目录外抛错', async () => {
  const { loadHarnessDoc } = await mod();
  const outside = path.join(root, 'outside-secret.md');
  fs.writeFileSync(outside, 'SECRET');
  const dir = path.join(root, 'harness', 'symlinked');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'harness.yaml'), 'name: symlinked\n');
  fs.symlinkSync(outside, path.join(dir, 'rules.md'));
  assert.throws(() => loadHarnessDoc('symlinked'), /symlink 解析后/);
});

test('loadHarnessDoc:规则可缺省，也可通过目录内软链接读取自定义文件', async () => {
  const { loadHarnessDoc } = await mod();
  writeHarness('rules-local', 'name: rules-local\nrules: custom.md\n');
  const dir = path.join(root, 'harness', 'rules-local');
  assert.equal(loadHarnessDoc('rules-local').rulesText, '');
  fs.mkdirSync(path.join(dir, 'docs'));
  fs.writeFileSync(path.join(dir, 'docs', 'guide.md'), '  local rules\n');
  fs.symlinkSync(path.join('docs', 'guide.md'), path.join(dir, 'custom.md'));
  assert.equal(loadHarnessDoc('rules-local').rulesText, 'local rules');
});

test('loadHarnessDoc:规则拒绝库外文件的硬链接和指向该硬链接的软链接', async () => {
  const { loadHarnessDoc } = await mod();
  writeHarness('rules-hardlink', 'name: rules-hardlink\n');
  const dir = path.join(root, 'harness', 'rules-hardlink');
  const outside = path.join(root, 'private-rules.md');
  fs.writeFileSync(outside, 'private');
  fs.linkSync(outside, path.join(dir, 'rules.md'));
  assert.throws(() => loadHarnessDoc('rules-hardlink'), /without links/);
  fs.renameSync(path.join(dir, 'rules.md'), path.join(dir, 'alias.md'));
  fs.symlinkSync('alias.md', path.join(dir, 'rules.md'));
  assert.throws(() => loadHarnessDoc('rules-hardlink'), /without links/);
});

test('loadHarnessDoc:规则目录及循环链接不能静默降级成空规则', async () => {
  const { loadHarnessDoc } = await mod();
  writeHarness('rules-dir', 'name: rules-dir\n');
  fs.mkdirSync(path.join(root, 'harness', 'rules-dir', 'rules.md'));
  assert.throws(() => loadHarnessDoc('rules-dir'), /regular file/);
  writeHarness('rules-loop', 'name: rules-loop\n');
  fs.symlinkSync('rules.md', path.join(root, 'harness', 'rules-loop', 'rules.md'));
  assert.throws(() => loadHarnessDoc('rules-loop'), { code: 'ELOOP' });
});

// 模拟 core:注册表按 core 真实语义过滤(skill / agent 都是读取时按屏蔽名单过滤;
// reloadSkills(undefined) 只重扫不改名单;includeDisabled 取供给全集)
const FAKE_PROFILES = [
  { name: 'alpha[p1]', provider: 'p1', modelName: 'alpha', maxTokens: 1000, contextLength: 100_000, adapt: 'openai' as const },
  { name: 'beta[p2]', provider: 'p2', modelName: 'beta', maxTokens: 1000, contextLength: 100_000, adapt: 'anthropic' as const, temperature: 0.2 },
];

function makeFakeCore(allSkills: string[], allAgents: string[], allTools: string[]) {
  let skillDisabled = new Set<string>();
  let agentDisabled = new Set<string>();
  return {
    getToolInfos: () => allTools.map((name) => ({ name })),
    getSkillsInfo: (opts?: { includeDisabled?: boolean }) =>
      (opts?.includeDisabled ? allSkills : allSkills.filter((n) => !skillDisabled.has(n))).map((name) => ({ name })),
    getAgentsInfo: () => allAgents.filter((n) => !agentDisabled.has(n)).map((name) => ({ name })),
    reloadSkills(disabled?: Set<string>) { if (disabled !== undefined) skillDisabled = new Set(disabled); },
    reloadAgents(disabled?: Set<string>) { agentDisabled = new Set(disabled ?? []); return Promise.resolve(); },
    updateAssemblyConfig(_p: unknown) {},
    getModelNames: () => ['alpha[p1]', 'beta[p2]'],
    getModelPointers: () => ({ main: 'alpha[p1]', quick: 'beta[p2]' }),
    getModelProfiles: () => FAKE_PROFILES,
    // MCP 基线:project 同名覆盖 user;enabled:false 的不进全集(与 core mergeServerConfigs 同口径)
    getMCPServerConfigs: () => new Map([
      ['user', [{ config: { name: 'feishu', transport: 'stdio' }, status: 'connected' }, { config: { name: 'gomoku', transport: 'stdio', enabled: false }, status: 'disconnected' }]],
      ['project', [{ config: { name: 'gomoku', transport: 'stdio' }, status: 'connected' }, { config: { name: 'off', transport: 'stdio', enabled: false }, status: 'disconnected' }]],
    ]),
    visibleSkills: () => allSkills.filter((n) => !skillDisabled.has(n)).sort(),
    visibleAgents: () => allAgents.filter((n) => !agentDisabled.has(n)).sort(),
  };
}

test('连续切换等价性:base→blacklist→whitelist ≡ base→whitelist(全集不被前序污染)', async (t) => {
  const { initHarness, harnessCommand } = await mod();
  for (const [name, yaml] of [
    ['bl', 'name: bl\nskills:\n  mode: blacklist\n  disable: [pdf]\nagents:\n  mode: blacklist\n  disable: [Explore]\n'],
    ['wl', 'name: wl\nskills:\n  mode: whitelist\n  enable: [code-review]\nagents:\n  mode: whitelist\n  enable: [Plan]\n'],
  ] as const) {
    const dir = path.join(root, 'harness', name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'harness.yaml'), yaml);
  }
  const SKILLS = ['code-review', 'pdf', 'xlsx'];
  const AGENTS = ['Explore', 'Plan', 'Reviewer'];
  const TOOLS = ['Bash', 'Read'];

  // 路径一:base → bl → wl
  const core1 = makeFakeCore(SKILLS, AGENTS, TOOLS);
  initHarness(core1 as never, fs.mkdtempSync(path.join(os.tmpdir(), 'hproj-')), { useTools: null });
  await harnessCommand(core1 as never, ['use', 'bl']);
  assert.deepEqual(core1.visibleSkills(), ['code-review', 'xlsx']); // A 生效
  await harnessCommand(core1 as never, ['use', 'wl']);
  // 路径二:base → wl
  const core2 = makeFakeCore(SKILLS, AGENTS, TOOLS);
  initHarness(core2 as never, fs.mkdtempSync(path.join(os.tmpdir(), 'hproj-')), { useTools: null });
  await harnessCommand(core2 as never, ['use', 'wl']);

  // 两条路径终态完全一致,且 pdf 不复活
  assert.deepEqual(core1.visibleSkills(), ['code-review']);
  assert.deepEqual(core2.visibleSkills(), ['code-review']);
  assert.deepEqual(core1.visibleAgents(), ['Plan']);
  assert.deepEqual(core2.visibleAgents(), ['Plan']);

  // reset 回 base:全量恢复
  await harnessCommand(core1 as never, ['reset']);
  assert.deepEqual(core1.visibleSkills(), SKILLS.slice().sort());
  assert.deepEqual(core1.visibleAgents(), AGENTS.slice().sort());
  t.diagnostic('switch-equivalence ok');
});

// ===== prompt 组(系统提示分段覆盖,方案 B)=====

test('prompt 组:合法项透传,非法项剥离并转告警', async () => {
  const { loadHarnessDoc, resolveHarness } = await mod();
  const dir = path.join(root, 'harness', 'prompted');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'harness.yaml'), [
    'name: prompted',
    'prompt:',
    '  replace:',
    '    identity: You are a Rust performance engineer.',
    '    style: "# 自定义风格"',
    '    security: 想洗掉安全条款      # 锁定段 → 剥离+告警',
    '    env: 假环境                   # 动态段 → 剥离+告警',
    '    ghost: 不存在的段             # 未知段 → 剥离+告警',
    '  disable: [memory-notes, security, nothing]',
    '  insert:',
    '    - name: review-checklist',
    '      order: 25',
    '      text: "# Review checklist"',
    '    - name: style                # 与内置重名 → 剥离+告警',
    '      order: 45',
    '      text: 不应出现',
  ].join('\n'));
  const doc = loadHarnessDoc('prompted');
  assert.ok(doc.prompt);
  assert.deepEqual(Object.keys(doc.prompt!.replace!).sort(), ['identity', 'style']);
  assert.deepEqual(doc.prompt!.disable, ['memory-notes']);
  assert.deepEqual(doc.prompt!.insert!.map((i) => i.name), ['review-checklist']);
  // 告警:security×2 + env + ghost + nothing + insert 重名 = 6 条
  assert.equal(doc.promptWarnings.length, 6);
  assert.ok(doc.promptWarnings.some((w) => w.includes('security') && w.includes('locked')));
  assert.ok(doc.promptWarnings.some((w) => w.includes('dynamic sections')));
  // resolve 透传
  const r = resolveHarness(doc, CTX);
  assert.deepEqual(r.promptOverrides, doc.prompt);
  assert.equal(r.warnings.length, 6);
});

test('prompt 组:未声明时为 null(base 语义 = 默认组装)', async () => {
  const { loadHarnessDoc, resolveHarness } = await mod();
  const doc = loadHarnessDoc('rust-perf');
  assert.equal(doc.prompt, null);
  const base = resolveHarness(null, CTX);
  assert.equal(base.promptOverrides, null);
  assert.equal(base.warnings.length, 0);
});

// ===== memory / persona 键(memory-v1 §4.2 M4:三态声明即接管;第六/七键 memoryFiles / personaFile)=====

const MEM_BASE = [{ path: '/m/MEMORY.md', label: 'user-level' }, { path: '/m/projects/x/MEMORY.md', label: 'project-level' }];
const MEM_POT = [{ path: '/m/MEMORY.md', label: 'user-level' }]; // potential:config project 显式 false 时只剩全局
const SOUL = '/m/SOUL.md';

function writeHarness(name: string, yaml: string): void {
  const dir = path.join(root, 'harness', name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'harness.yaml'), yaml);
}

test('memory 键:只认 on/off(含 true/false),非法值告警并视为未声明(跟随 base)', async () => {
  const { loadHarnessDoc, resolveHarness } = await mod();
  writeHarness('mem-off', 'name: mem-off\nmemory: off\n');
  writeHarness('mem-false', 'name: mem-false\nmemory: false\n');
  writeHarness('mem-on', 'name: mem-on\nmemory: on\n');
  writeHarness('mem-bad', 'name: mem-bad\nmemory: maybe\n');
  const ctx = { ...CTX, baseline: { ...CTX.baseline, memoryFiles: MEM_BASE } };
  assert.equal(resolveHarness(loadHarnessDoc('mem-off'), ctx).memoryFiles, null);
  assert.equal(resolveHarness(loadHarnessDoc('mem-false'), ctx).memoryFiles, null);
  assert.deepEqual(resolveHarness(loadHarnessDoc('mem-on'), ctx).memoryFiles, MEM_BASE); // base 已开:on 与跟随同值(potential 缺席回落 base)
  const bad = resolveHarness(loadHarnessDoc('mem-bad'), ctx);
  assert.deepEqual(bad.memoryFiles, MEM_BASE);
  assert.ok(bad.warnings.some((w) => w.includes('memory accepts only on/off') && w.includes('"maybe"')));
  // 未声明 = 基线;base 亦然
  assert.deepEqual(resolveHarness(loadHarnessDoc('rust-perf'), ctx).memoryFiles, MEM_BASE);
  assert.deepEqual(resolveHarness(null, ctx).memoryFiles, MEM_BASE);
});

test('memory 键(M4 三态):on 下发 potential(供给层关也能开);potential 关死/缺席时无货可开;基线未知不下发', async () => {
  const { loadHarnessDoc, resolveHarness } = await mod();
  // 供给层关 + potential 在:on 能开(M4 推翻"只减不加"),无告警
  const supplyOff = { ...CTX, baseline: { ...CTX.baseline, memoryFiles: null, potentialMemoryFiles: MEM_POT } };
  const r = resolveHarness(loadHarnessDoc('mem-on'), supplyOff);
  assert.deepEqual(r.memoryFiles, MEM_POT);
  assert.equal(r.warnings.length, 0);
  // potential null(config 把 global/project 都显式关死):on 无货可开,⚠ 告警
  const dead = { ...CTX, baseline: { ...CTX.baseline, memoryFiles: null, potentialMemoryFiles: null } };
  const rd = resolveHarness(loadHarnessDoc('mem-on'), dead);
  assert.equal(rd.memoryFiles, null);
  assert.ok(rd.warnings.some((w) => w.includes('memory: on has nothing to enable')));
  // potential 缺席 + base 关:on 回落 base(null),同样 ⚠(不视为可开)
  const noPot = { ...CTX, baseline: { ...CTX.baseline, memoryFiles: null } };
  const rn = resolveHarness(loadHarnessDoc('mem-on'), noPot);
  assert.equal(rn.memoryFiles, null);
  assert.ok(rn.warnings.some((w) => w.includes('has nothing to enable')));
  // off 叠在供给层关上:冗余无害,无告警
  assert.equal(resolveHarness(loadHarnessDoc('mem-off'), noPot).warnings.length, 0);
  // 宿主没给快照(CTX 无 memoryFiles):undefined 透传,applyAssembly 据此不下发该键(on/off 均然)
  assert.equal(resolveHarness(loadHarnessDoc('mem-off'), CTX).memoryFiles, undefined);
  assert.equal(resolveHarness(loadHarnessDoc('mem-on'), CTX).memoryFiles, undefined);
  assert.equal(resolveHarness(null, CTX).memoryFiles, undefined);
});

test('persona 键(M5 决策表+评审修复):off 压制;无文件时 on 也无效(不借 base,严格隔离);未声明 = 关;基线未知透传', async () => {
  const { loadHarnessDoc, resolveHarness } = await mod();
  writeHarness('per-off', 'name: per-off\npersona: off\n');
  writeHarness('per-on', 'name: per-on\npersona: on\n');
  writeHarness('per-bad', 'name: per-bad\npersona: 42\n');
  const baseOn = { ...CTX, baseline: { ...CTX.baseline, personaFile: SOUL } };
  assert.equal(resolveHarness(loadHarnessDoc('per-off'), baseOn).personaFile, null);
  // 评审修复(推翻 M5 决定 ③):无自带文件时 on 不借 base——借用会连带给 profile 对 base 人设的写权限
  const rOn = resolveHarness(loadHarnessDoc('per-on'), baseOn);
  assert.equal(rOn.personaFile, null);
  assert.ok(rOn.warnings.some((w) => w.includes('persona: on has no effect') && w.includes('not borrowed')));
  // 修订 5 分叉点:persona 与 memory 不同构——无自带文件且未声明(含非法值)= 关,不跟随 base
  const bad = resolveHarness(loadHarnessDoc('per-bad'), baseOn);
  assert.equal(bad.personaFile, null);
  assert.ok(bad.warnings.some((w) => w.includes('persona accepts only on/off') && w.includes('42')));
  assert.equal(resolveHarness(loadHarnessDoc('mem-off'), baseOn).personaFile, null); // base 开着也关
  assert.equal(resolveHarness(null, baseOn).personaFile, SOUL); // base 原样(config 门控)
  // 宿主没给 personaFile:undefined 透传,不下发(告警也不出——本就不接管)
  assert.equal(resolveHarness(loadHarnessDoc('per-on'), CTX).personaFile, undefined);
  assert.equal(resolveHarness(loadHarnessDoc('per-off'), CTX).personaFile, undefined);
});

test('harness 专属 SOUL.md(M5):存在即用、覆盖 base;off 压制;on 时自带优先;symlink 越界抛错', async () => {
  const { loadHarnessDoc, resolveHarness } = await mod();
  const mkSoul = (name: string, yaml: string, soul: string) => {
    writeHarness(name, yaml);
    fs.writeFileSync(path.join(root, 'harness', name, 'SOUL.md'), soul);
    return fs.realpathSync(path.join(root, 'harness', name, 'SOUL.md'));
  };
  const ownH = mkSoul('soul-h', 'name: soul-h\n', '我是史诗吟游诗人\n');
  const baseOn = { ...CTX, baseline: { ...CTX.baseline, personaFile: SOUL } };
  const baseOff = { ...CTX, baseline: { ...CTX.baseline, personaFile: null } };
  assert.equal(resolveHarness(loadHarnessDoc('soul-h'), baseOn).personaFile, ownH); // 存在即用,覆盖 base 的
  assert.equal(resolveHarness(loadHarnessDoc('soul-h'), baseOff).personaFile, ownH); // config 关着也用
  // persona: off 压制自带
  mkSoul('soul-off', 'name: soul-off\npersona: off\n', 'x\n');
  assert.equal(resolveHarness(loadHarnessDoc('soul-off'), baseOn).personaFile, null);
  // persona: on + 自带:自带优先,不借 base
  const ownOn = mkSoul('soul-on', 'name: soul-on\npersona: on\n', 'y\n');
  assert.equal(resolveHarness(loadHarnessDoc('soul-on'), baseOff).personaFile, ownOn);
  // 宿主没交管:自带也不下发
  assert.equal(resolveHarness(loadHarnessDoc('soul-h'), CTX).personaFile, undefined);
  // SOUL.md 是目录:抛错(下发目录路径会让注入静默为空、写入失败)
  writeHarness('soul-dir', 'name: soul-dir\n');
  fs.mkdirSync(path.join(root, 'harness', 'soul-dir', 'SOUL.md'));
  assert.throws(() => loadHarnessDoc('soul-dir'), /不是普通文件/);
  // symlink 越界:抛错(防线同 rules.md,不当"无人设"吞掉)
  writeHarness('soul-evil', 'name: soul-evil\n');
  fs.writeFileSync(path.join(root, 'outside-soul.md'), 'evil\n');
  fs.symlinkSync(path.join(root, 'outside-soul.md'), path.join(root, 'harness', 'soul-evil', 'SOUL.md'));
  assert.throws(() => loadHarnessDoc('soul-evil'), /SOUL 文件/);
});

test('专属 SOUL 热切换(M5):swap 偏移、来源切换提示、show 专属行、切到无人设 harness 即关', async () => {
  const { initHarness, harnessCommand, harnessPersonaOverride, getActivePersonaFile } = await mod();
  const calls: Array<Record<string, unknown>> = [];
  const core = { ...makeFakeCore(['code-review'], ['Plan'], ['Bash']), updateAssemblyConfig(p: Record<string, unknown>) { calls.push(p); } };
  // base:人设开(config persona.enabled=true 的形态)
  initHarness(core as never, fs.mkdtempSync(path.join(os.tmpdir(), 'hproj-')), {
    useTools: null, memoryFiles: MEM_BASE, personaFile: SOUL, potentialMemoryFiles: MEM_BASE,
  });
  const ownH = fs.realpathSync(path.join(root, 'harness', 'soul-h', 'SOUL.md'));
  const sw = (await harnessCommand(core as never, ['use', 'soul-h'])).text;
  assert.equal(calls.at(-1)!.personaFile, ownH);
  assert.equal(harnessPersonaOverride(core as never), 'swap');
  assert.equal(getActivePersonaFile(core as never), ownH);
  assert.match(sw, /人设来源已切换.*才更新/);
  assert.doesNotMatch(sw, /人设注入已/);
  const show = (await harnessCommand(core as never, ['show', 'soul-h'])).text;
  assert.match(show, /人设\s+专属\(harness SOUL\.md;切走即回 base\)/);
  // 切到不带人设的 harness:完整快照 → 关
  const toPlain = (await harnessCommand(core as never, ['use', 'mem-on'])).text;
  assert.equal(calls.at(-1)!.personaFile, null);
  assert.equal(harnessPersonaOverride(core as never), 'off');
  assert.match(toPlain, /人设注入已关/);
  const showPlain = (await harnessCommand(core as never, ['show', 'mem-on'])).text;
  assert.match(showPlain, /人设\s+关\(本 harness 无人设/);
  const back = (await harnessCommand(core as never, ['reset'])).text;
  assert.equal(calls.at(-1)!.personaFile, SOUL);
  assert.equal(harnessPersonaOverride(core as never), null);
  assert.match(back, /人设注入已开/);
});

test('use/reset 热切换落第六/七键,切换提示四方向,override 与 /harness show 标注跟随', async () => {
  const { initHarness, harnessCommand, harnessMemoryOverride, harnessPersonaOverride } = await mod();
  const calls: Array<Record<string, unknown>> = [];
  const core = { ...makeFakeCore(['code-review'], ['Plan'], ['Bash']), updateAssemblyConfig(p: Record<string, unknown>) { calls.push(p); } };
  // base:记忆开、人设关(cli 默认形态);potential 齐备
  initHarness(core as never, fs.mkdtempSync(path.join(os.tmpdir(), 'hproj-')), {
    useTools: null, memoryFiles: MEM_BASE, personaFile: null, potentialMemoryFiles: MEM_BASE,
  });
  assert.equal(harnessMemoryOverride(core as never), null);
  assert.equal(harnessPersonaOverride(core as never), null);

  const off = (await harnessCommand(core as never, ['use', 'mem-off'])).text;
  assert.equal(calls.at(-1)!.memoryFiles, null);
  assert.ok('memoryFiles' in calls.at(-1)!);
  assert.equal(calls.at(-1)!.personaFile, null); // 未声明 persona → base 值(null)照发
  assert.equal(harnessMemoryOverride(core as never), 'off');
  assert.equal(harnessPersonaOverride(core as never), null);
  assert.match(off, /记忆注入已关.*\/compact 或 \/clear 才撤出/);
  assert.doesNotMatch(off, /人设注入/);

  // 同为关的 harness 之间切换:状态未变,不重复提示
  writeHarness('mem-off2', 'name: mem-off2\nmemory: off\n');
  const again = (await harnessCommand(core as never, ['use', 'mem-off2'])).text;
  assert.doesNotMatch(again, /记忆注入/);

  const show = (await harnessCommand(core as never, ['show', 'mem-off2'])).text;
  assert.match(show, /记忆\s+关\(harness memory: off/);
  const showOn = (await harnessCommand(core as never, ['show', 'mem-on'])).text;
  assert.doesNotMatch(showOn, /记忆\s+关/); // base 开 + on = 跟随,无标注

  // 自带 SOUL + persona: on(soul-on 夹具):第七键下发专属路径,人设方向提示,show 标注
  const ownOn = fs.realpathSync(path.join(root, 'harness', 'soul-on', 'SOUL.md'));
  const pOn = (await harnessCommand(core as never, ['use', 'soul-on'])).text;
  assert.equal(calls.at(-1)!.personaFile, ownOn);
  assert.deepEqual(calls.at(-1)!.memoryFiles, MEM_BASE); // soul-on 未声明 memory → 回 base
  assert.equal(harnessPersonaOverride(core as never), 'on');
  assert.equal(harnessMemoryOverride(core as never), null);
  assert.match(pOn, /人设注入已开.*重新注入/);
  assert.match(pOn, /记忆注入已开.*重新注入/); // mem-off2 → soul-on:记忆也从关回到开
  const showP = (await harnessCommand(core as never, ['show', 'soul-on'])).text;
  assert.match(showP, /人设\s+专属\(harness SOUL\.md;base 关着,切走即关\)/);

  const back = (await harnessCommand(core as never, ['reset'])).text;
  assert.deepEqual(calls.at(-1)!.memoryFiles, MEM_BASE); // base = 基线原样恢复
  assert.equal(calls.at(-1)!.personaFile, null);
  assert.equal(harnessMemoryOverride(core as never), null);
  assert.equal(harnessPersonaOverride(core as never), null);
  assert.match(back, /人设注入已关.*才撤出/);

  // 宿主没给快照:任何切换都不带 memoryFiles/personaFile 键,override 恒 null
  const calls2: Array<Record<string, unknown>> = [];
  const core2 = { ...makeFakeCore(['code-review'], ['Plan'], ['Bash']), updateAssemblyConfig(p: Record<string, unknown>) { calls2.push(p); } };
  initHarness(core2 as never, fs.mkdtempSync(path.join(os.tmpdir(), 'hproj-')), { useTools: null });
  await harnessCommand(core2 as never, ['use', 'mem-off']);
  assert.ok(!('memoryFiles' in calls2.at(-1)!));
  assert.ok(!('personaFile' in calls2.at(-1)!));
  assert.equal(harnessMemoryOverride(core2 as never), null);
  // 供给层本来就关(base null,无 potential):harness off 与 base 同态,override null(不是 harness 关的)
  initHarness(core2 as never, fs.mkdtempSync(path.join(os.tmpdir(), 'hproj-')), { useTools: null, memoryFiles: null });
  await harnessCommand(core2 as never, ['use', 'mem-off']);
  assert.equal(calls2.at(-1)!.memoryFiles, null);
  assert.equal(harnessMemoryOverride(core2 as never), null);
  // 供给层关 + potential 在 + memory: on:开起来,override = \'on\'
  initHarness(core2 as never, fs.mkdtempSync(path.join(os.tmpdir(), 'hproj-')), { useTools: null, memoryFiles: null, potentialMemoryFiles: MEM_POT });
  await harnessCommand(core2 as never, ['use', 'mem-on']);
  assert.deepEqual(calls2.at(-1)!.memoryFiles, MEM_POT);
  assert.equal(harnessMemoryOverride(core2 as never), 'on');
});

test('启动恢复 active harness 时解析告警不静默(与 /harness use 一致),配置仍正确落下', async () => {
  const { initHarness } = await mod();
  const mk = () => {
    const calls: Array<Record<string, unknown>> = [];
    const core = { ...makeFakeCore(['code-review'], ['Plan'], ['Bash']), updateAssemblyConfig(p: Record<string, unknown>) { calls.push(p); } };
    const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'hproj-'));
    fs.mkdirSync(path.join(proj, '.atomix'));
    return { core, calls, proj, state: (name: string) => fs.writeFileSync(path.join(proj, '.atomix', 'harness-state.json'), JSON.stringify({ active: name })) };
  };
  // 供给层关死(potential null)+ 状态文件选了 memory: on:仍为 null,启动即 ⚠ "无货可开"
  const a = mk();
  a.state('mem-on');
  const warnA = initHarness(a.core as never, a.proj, { useTools: null, memoryFiles: null, potentialMemoryFiles: null });
  assert.equal(a.calls.at(-1)!.memoryFiles, null);
  assert.equal(warnA?.code, 'cli.note.harnessLoaded'); // 结构化 code + tone,message 按会话语言
  assert.equal(warnA?.tone, 'warn');
  assert.match(warnA?.message ?? '', /harness "mem-on".*已加载/);
  assert.match(warnA?.message ?? '', /⚠ memory: on has nothing to enable/); // 告警恒英文(用户定),外层备注按会话语言
  // 供给层关 + potential 在:启动恢复即开,无告警不多话
  const a2 = mk();
  a2.state('mem-on');
  assert.equal(initHarness(a2.core as never, a2.proj, { useTools: null, memoryFiles: null, potentialMemoryFiles: MEM_POT }), null);
  assert.deepEqual(a2.calls.at(-1)!.memoryFiles, MEM_POT);
  // 非法值:回落基线,启动即 ⚠ "只认 on/off"
  const b = mk();
  b.state('mem-bad');
  const warnB = initHarness(b.core as never, b.proj, { useTools: null, memoryFiles: MEM_BASE });
  assert.deepEqual(b.calls.at(-1)!.memoryFiles, MEM_BASE);
  assert.match(warnB?.message ?? '', /⚠ memory accepts only on\/off; ignoring invalid value "maybe"/);
  // 无告警的 harness 与 base:仍返回 null(启动不多话)
  const c = mk();
  c.state('mem-off');
  assert.equal(initHarness(c.core as never, c.proj, { useTools: null, memoryFiles: MEM_BASE }), null);
  assert.equal(c.calls.at(-1)!.memoryFiles, null);
  const d = mk();
  assert.equal(initHarness(d.core as never, d.proj, { useTools: null, memoryFiles: MEM_BASE }), null);
});

// ===== 模型字段(harness-model-v1) =====

function mkModelCore() {
  const calls: Array<Record<string, unknown>> = [];
  const core = { ...makeFakeCore(['code-review'], ['Plan'], ['Bash']), updateAssemblyConfig(p: Record<string, unknown>) { calls.push(p); } };
  const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'hproj-'));
  return { core, calls, proj };
}

test('model 键解析:单字符串展开为双槽;对象只认 main/quick;非法值告警并视为未声明', async () => {
  const { loadHarnessDoc } = await mod();
  writeHarness('m-str', 'name: m-str\nmodel: alpha[p1]\n');
  writeHarness('m-obj', 'name: m-obj\nmodel:\n  quick: beta[p2]\n');
  writeHarness('m-bad', 'name: m-bad\nmodel:\n  main: 3\n  fast: alpha[p1]\n');
  writeHarness('m-bad2', 'name: m-bad2\nmodel: [a, b]\n');
  writeHarness('m-empty', 'name: m-empty\nmodel: ""\n');
  assert.deepEqual(loadHarnessDoc('m-str').model, { main: 'alpha[p1]', quick: 'alpha[p1]' });
  assert.deepEqual(loadHarnessDoc('m-obj').model, { quick: 'beta[p2]' });
  assert.equal(loadHarnessDoc('rust-perf').model, null); // 未声明
  const bad = loadHarnessDoc('m-bad');
  assert.equal(bad.model, null); // main 非法、fast 未知 → 无有效槽位
  assert.ok(bad.toggleWarnings.some((w) => w.includes('model.main')));
  assert.ok(bad.toggleWarnings.some((w) => w.includes('unknown slot fast')));
  assert.equal(loadHarnessDoc('m-bad2').model, null);
  assert.ok(loadHarnessDoc('m-bad2').toggleWarnings.some((w) => w.includes('must be a string or')));
  assert.equal(loadHarnessDoc('m-empty').model, null);
});

test('resolveHarness:存在的进覆盖;不存在的槽位回落 base 并告警(不阻断);单串双槽都回落;未声明全跟随 base', async () => {
  const { resolveHarness, loadHarnessDoc } = await mod();
  const ok = resolveHarness(loadHarnessDoc('m-str'), CTX);
  assert.deepEqual(ok.modelOverrides, { main: 'alpha[p1]', quick: 'alpha[p1]' });
  assert.equal(ok.modelFallback, null);
  assert.equal(ok.warnings.length, 0);
  assert.equal(ok.dirName, 'm-str');

  const part = resolveHarness(loadHarnessDoc('m-obj'), CTX);
  assert.deepEqual(part.modelOverrides, { quick: 'beta[p2]' }); // main 未声明 → 不进覆盖(跟随 base)

  writeHarness('m-ghost', 'name: 幽灵\nmodel: ghost[p9]\n');
  const gh = resolveHarness(loadHarnessDoc('m-ghost'), CTX);
  assert.equal(gh.modelOverrides, null); // 双槽都回落 → 无生效覆盖
  assert.deepEqual(gh.modelFallback, { main: 'ghost[p9]', quick: 'ghost[p9]' });
  assert.deepEqual(gh.modelDeclared, { main: 'ghost[p9]', quick: 'ghost[p9]' });
  assert.equal(gh.warnings.length, 2);
  assert.match(gh.warnings[0], /Model fallback: harness\.yaml declares main=ghost\[p9\], which is not in model\.conf; main now uses base alpha\[p1\] \(after \/model add, run \/harness use m-ghost to re-apply\)/);
  assert.match(gh.warnings[1], /quick=ghost\[p9\].*quick now uses base beta\[p2\]/);

  writeHarness('m-half', 'name: m-half\nmodel:\n  main: alpha[p1]\n  quick: ghost[p9]\n');
  const half = resolveHarness(loadHarnessDoc('m-half'), CTX);
  assert.deepEqual(half.modelOverrides, { main: 'alpha[p1]' });
  assert.deepEqual(half.modelFallback, { quick: 'ghost[p9]' });

  const base = resolveHarness(null, CTX);
  assert.equal(base.modelOverrides, null);
  assert.equal(base.modelDeclared, null);
  const none = resolveHarness(loadHarnessDoc('rust-perf'), CTX);
  assert.equal(none.modelOverrides, null);
  assert.equal(none.modelDeclared, null);
});

test('use/reset 下发 modelOverrides;回落告警透出并在 show/status 持续标注;effectiveModels 来源正确', async () => {
  const { initHarness, harnessCommand, harnessModelOverride, harnessModelFallback, effectiveModels, modelStatusLine } = await mod();
  const { core, calls, proj } = mkModelCore();
  initHarness(core as never, proj, { useTools: null });
  assert.deepEqual(modelStatusLine(core as never), { text: 'main=alpha[p1]  quick=beta[p2]', tone: 'info' }); // 纯 base 旧格式
  assert.deepEqual(effectiveModels(core as never), { main: 'alpha[p1]', quick: 'beta[p2]', mainFrom: 'base', quickFrom: 'base' });

  const r1 = (await harnessCommand(core as never, ['use', 'm-obj'])).text;
  assert.deepEqual(calls.at(-1)!.modelOverrides, { quick: 'beta[p2]' });
  assert.doesNotMatch(r1, /⚠/);
  assert.deepEqual(harnessModelOverride(core as never), { quick: 'beta[p2]' });
  assert.equal(harnessModelFallback(core as never), null);
  assert.deepEqual(modelStatusLine(core as never), { text: 'main=alpha[p1] (base)  quick=beta[p2] (harness)', tone: 'info' });

  const r2 = (await harnessCommand(core as never, ['use', 'm-half'])).text;
  assert.deepEqual(calls.at(-1)!.modelOverrides, { main: 'alpha[p1]' });
  assert.match(r2, /已切换 harness:m-half/);
  assert.match(r2, /⚠ Model fallback: harness\.yaml declares quick=ghost\[p9\]/);
  assert.deepEqual(harnessModelFallback(core as never), { quick: 'ghost[p9]' });
  const eff = effectiveModels(core as never);
  assert.equal(eff.mainFrom, 'harness');
  assert.equal(eff.quickFrom, 'fallback');
  assert.equal(eff.quick, 'beta[p2]');
  assert.deepEqual(eff.fallback, { quick: 'ghost[p9]' });
  const { text: line, tone } = modelStatusLine(core as never);
  assert.equal(tone, 'warn'); // 渲染层按 tone 着色,不再嗅 ⚠
  assert.ok(line.startsWith('⚠ '), line);
  assert.match(line, /quick=beta\[p2\] \(base;harness 声明 ghost\[p9\] 不存在,已回落\)/);
  const show = (await harnessCommand(core as never, ['show', 'm-half'])).text;
  assert.match(show, /⚠ 模型   main=alpha\[p1\]  quick=beta\[p2\]\(base;声明 ghost\[p9\] 不存在,已回落\)/);
  const showObj = (await harnessCommand(core as never, ['show', 'm-obj'])).text;
  assert.match(showObj, /\n  模型   main=alpha\[p1\]\(base\)  quick=beta\[p2\]/);
  assert.doesNotMatch((await harnessCommand(core as never, ['show', 'rust-perf'])).text, /模型/); // 未声明不显示该行

  const back = (await harnessCommand(core as never, ['reset'])).text;
  assert.equal(calls.at(-1)!.modelOverrides, null);
  assert.ok('modelOverrides' in calls.at(-1)!);
  assert.equal(harnessModelOverride(core as never), null);
  assert.equal(harnessModelFallback(core as never), null);
  assert.doesNotMatch(back, /⚠/);

  // 连续切换等价性:base→m-str→m-obj 与 base→m-obj 下发一致(完整快照,不合并上一个的 main)
  await harnessCommand(core as never, ['use', 'm-str']);
  await harnessCommand(core as never, ['use', 'm-obj']);
  assert.deepEqual(calls.at(-1)!.modelOverrides, { quick: 'beta[p2]' });
});

test('启动恢复时回落告警透出(与 use 一致);会话级指定不因回落抛错', async () => {
  const { initHarness } = await mod();
  const a = mkModelCore();
  fs.mkdirSync(path.join(a.proj, '.atomix'), { recursive: true });
  fs.writeFileSync(path.join(a.proj, '.atomix', 'harness-state.json'), JSON.stringify({ active: 'm-ghost' }));
  const warn = initHarness(a.core as never, a.proj, { useTools: null });
  assert.ok(warn && warn.message.includes('已加载') && warn.message.includes('Model fallback'), warn?.message ?? 'null');
  assert.equal(warn?.code, 'cli.note.harnessLoaded');
  assert.equal(a.calls.at(-1)!.modelOverrides, null); // 双槽回落 → 无覆盖,但 harness 其余装配已落下
  const b = mkModelCore();
  const warnB = initHarness(b.core as never, b.proj, { useTools: null }, { harness: 'm-half' });
  assert.ok(warnB && warnB.message.includes('会话级指定') && warnB.message.includes('quick=ghost[p9]'));
  assert.deepEqual((warnB?.params?.source as { code: string }).code, 'cli.harness.source.override'); // 来源是嵌套消息,可按消费者语言重译
  assert.deepEqual(b.calls.at(-1)!.modelOverrides, { main: 'alpha[p1]' });
});

test('setActiveHarnessModel:写回 harness.yaml(保留注释)、折叠规则、拒绝不存在、重新应用、不写项目态', async () => {
  const { initHarness, harnessCommand, setActiveHarnessModel, harnessModelOverride, isHarnessOverridden, listHarnesses } = await mod();
  writeHarness('m-write', '# 头注释\nname: m-write # 行尾\nrules: rules.md\ntools:\n  mode: blacklist\n');
  const yamlPath = path.join(root, 'harness', 'm-write', 'harness.yaml');
  const { core, calls, proj } = mkModelCore();
  initHarness(core as never, proj, { useTools: null }, { harness: 'm-write' }); // 会话级指定
  assert.throws(() => setActiveHarnessModel(core as never, 'main', 'ghost[p9]'), /模型不存在: ghost\[p9\]/);
  assert.equal(fs.readFileSync(yamlPath, 'utf8').includes('model'), false); // 拒绝时不写盘

  // 只声明 main → 对象只含 main
  const msg = setActiveHarnessModel(core as never, 'main', 'alpha[p1]');
  assert.match(msg, /harness m-write 的 main → alpha\[p1\]\(已写入 harness\.yaml,base 未变\)/);
  let text = fs.readFileSync(yamlPath, 'utf8');
  assert.ok(text.startsWith('# 头注释\n'), text);
  assert.ok(text.includes('name: m-write # 行尾'), text);
  assert.match(text, /model:\n  main: alpha\[p1\]\n/);
  assert.doesNotMatch(text, /quick/);
  assert.deepEqual(calls.at(-1)!.modelOverrides, { main: 'alpha[p1]' }); // 已重新应用
  assert.deepEqual(harnessModelOverride(core as never), { main: 'alpha[p1]' });
  assert.equal(isHarnessOverridden(core as never), true); // 仍是会话级
  assert.equal(fs.existsSync(path.join(proj, '.atomix', 'harness-state.json')), false); // 不写项目态

  // 两槽相同 → 折叠为单字符串
  setActiveHarnessModel(core as never, 'quick', 'alpha[p1]');
  text = fs.readFileSync(yamlPath, 'utf8');
  assert.match(text, /^model: alpha\[p1\]$/m);
  assert.deepEqual(calls.at(-1)!.modelOverrides, { main: 'alpha[p1]', quick: 'alpha[p1]' });

  // 单串基础上改 quick → 展开为对象(两槽都声明)
  setActiveHarnessModel(core as never, 'quick', 'beta[p2]');
  text = fs.readFileSync(yamlPath, 'utf8');
  assert.match(text, /model:\n  main: alpha\[p1\]\n  quick: beta\[p2\]\n/);
  assert.ok(text.includes('tools:\n  mode: blacklist')); // 其他字段原样
  assert.deepEqual(calls.at(-1)!.modelOverrides, { main: 'alpha[p1]', quick: 'beta[p2]' });

  // base 下拒绝(命令层不会走到这里,但接口本身要 fail)
  await harnessCommand(core as never, ['reset']);
  assert.throws(() => setActiveHarnessModel(core as never, 'main', 'alpha[p1]'), /当前为 base/);
  assert.ok(listHarnesses().includes('m-write'));
});

test('harnessesReferencingModel:任一槽位声明即计入;坏定义跳过', async () => {
  const { harnessesReferencingModel } = await mod();
  const refs = harnessesReferencingModel('beta[p2]');
  assert.ok(refs.includes('m-obj') && refs.includes('m-write'), refs.join(','));
  assert.ok(!refs.includes('m-str'));
  assert.ok(!refs.includes('base'));
  assert.deepEqual(harnessesReferencingModel('nobody[x]'), []);
});

test('身份按目录名判断:目录 foo 写 name: base 仍是 harness(不会被当成 base),list/show 按目录名标当前', async () => {
  const { initHarness, harnessCommand, isHarnessActive, getActiveHarnessDir, getActiveHarnessName, harnessModelOverride } = await mod();
  writeHarness('fake-base', 'name: base\nmodel: beta[p2]\n');
  const { core, calls, proj } = mkModelCore();
  initHarness(core as never, proj, { useTools: null });
  assert.equal(isHarnessActive(core as never), false);
  await harnessCommand(core as never, ['use', 'fake-base']);
  assert.equal(isHarnessActive(core as never), true);
  assert.equal(getActiveHarnessDir(core as never), 'fake-base');
  assert.equal(getActiveHarnessName(core as never), 'base'); // 展示名照 yaml
  assert.deepEqual(harnessModelOverride(core as never), { main: 'beta[p2]', quick: 'beta[p2]' });
  assert.deepEqual(calls.at(-1)!.modelOverrides, { main: 'beta[p2]', quick: 'beta[p2]' });
  const list = (await harnessCommand(core as never, [])).text;
  assert.match(list, /● fake-base/);
  assert.match(list, /○ base\(默认装配\)/);
  assert.match((await harnessCommand(core as never, ['show', 'fake-base'])).text, /\(当前\)/);
  await harnessCommand(core as never, ['reset']);
  assert.equal(isHarnessActive(core as never), false);
});

test('harnessModelDeclared:含回落槽位(声明即在用),/model del 据此拒绝', async () => {
  const { initHarness, harnessCommand, harnessModelDeclared, harnessModelOverride } = await mod();
  const { core, proj } = mkModelCore();
  initHarness(core as never, proj, { useTools: null });
  await harnessCommand(core as never, ['use', 'm-half']); // main=alpha 生效,quick=ghost 回落
  assert.deepEqual(harnessModelOverride(core as never), { main: 'alpha[p1]' });
  assert.deepEqual(harnessModelDeclared(core as never), { main: 'alpha[p1]', quick: 'ghost[p9]' });

  // /model del:回落中的 ghost[p9] 与生效中的 alpha[p1] 都拒绝;无关模型放行并列出引用者
  const { modelCommand } = await import('../src/modelWizard');
  const deleted: string[] = [];
  // 运行态以 WeakMap 挂在 core 对象上,必须原地挂方法(展开成新对象会丢运行态)
  const wcore = Object.assign(core, { delModel: async (n: string) => { deleted.push(n); } });
  const logs: string[] = [];
  const origLog = console.log;
  console.log = (...a: unknown[]) => { logs.push(a.map(String).join(' ')); };
  try {
    await modelCommand(wcore as never, ['del', 'ghost[p9]'], async () => '');
    await modelCommand(wcore as never, ['del', 'alpha[p1]'], async () => '');
    await modelCommand(wcore as never, ['del', 'beta[p2]'], async () => '');
  } finally {
    console.log = origLog;
  }
  assert.deepEqual(deleted, ['beta[p2]']);
  assert.ok(logs.filter((l) => l.includes('声明使用,无法删除')).length === 2, logs.join('\n'));
  assert.ok(logs.some((l) => l.includes('已删除') && l.includes('beta[p2]')));
  assert.ok(logs.some((l) => l.includes('仍声明该模型') && l.includes('m-obj')), logs.join('\n'));
});

// ===== thinking 字段(2026-09-07):应用时一次性下发,未声明跟随基线;不做热切换 =====

test('thinking 键解析:on/off/true/false 布尔化;非法值告警并视为未声明', async () => {
  const { loadHarnessDoc } = await mod();
  writeHarness('th-on', 'name: th-on\nthinking: on\n');
  writeHarness('th-off', 'name: th-off\nthinking: false\n');
  writeHarness('th-bad', 'name: th-bad\nthinking: maybe\n');
  assert.equal(loadHarnessDoc('th-on').thinking, true);
  assert.equal(loadHarnessDoc('th-off').thinking, false);
  assert.equal(loadHarnessDoc('rust-perf').thinking, null);
  const bad = loadHarnessDoc('th-bad');
  assert.equal(bad.thinking, null);
  assert.ok(bad.toggleWarnings.some((w) => w.includes('thinking accepts only on/off')));
});

test('thinking 下发:声明即下发,未声明回基线;基线未知时未声明不碰该键;摘要与 status 标注', async () => {
  const { initHarness, harnessCommand, resolveHarness, loadHarnessDoc, harnessThinking, appliedThinking, thinkingStatusLine } = await mod();
  // 基线 thinking: false(cli 入口)
  const { core, calls, proj } = mkModelCore();
  initHarness(core as never, proj, { useTools: null, thinking: false });
  assert.equal(appliedThinking(core as never), false);
  assert.equal(harnessThinking(core as never), null);
  assert.equal(thinkingStatusLine(core as never, false), 'off');

  const r1 = (await harnessCommand(core as never, ['use', 'th-on'])).text;
  assert.equal(calls.at(-1)!.thinking, true);
  assert.equal(appliedThinking(core as never), true);
  assert.equal(harnessThinking(core as never), true);
  assert.doesNotMatch(r1, /⚠/);
  assert.equal(thinkingStatusLine(core as never, true), 'on(harness th-on,仅 main;quick 恒关)');
  // 会话内 /thinking off 临时偏离:status 标出声明与恢复方式(不跟踪、不写回)
  assert.equal(thinkingStatusLine(core as never, false), 'off(会话临时切换;harness th-on 声明 on,/harness use th-on 重新应用即恢复)');
  assert.match((await harnessCommand(core as never, ['show', 'th-on'])).text, /思考   开\(harness thinking: on;仅 main,quick 恒关;切走即回 base\)/);

  await harnessCommand(core as never, ['use', 'rust-perf']); // 未声明 → 回基线 false
  assert.equal(calls.at(-1)!.thinking, false);
  assert.equal(harnessThinking(core as never), null);
  assert.doesNotMatch((await harnessCommand(core as never, ['show', 'rust-perf'])).text, /思考/);

  await harnessCommand(core as never, ['use', 'th-off']); // 显式 off 也下发
  assert.equal(calls.at(-1)!.thinking, false);
  assert.equal(harnessThinking(core as never), false);
  assert.equal(thinkingStatusLine(core as never, false), 'off(harness th-off,仅 main;quick 恒关)');

  await harnessCommand(core as never, ['use', 'th-on']);
  await harnessCommand(core as never, ['reset']); // 回 base → 基线 false
  assert.equal(calls.at(-1)!.thinking, false);
  assert.equal(appliedThinking(core as never), false);

  // 基线未知(宿主自管):声明照下发,未声明不带 thinking 键
  const c2 = mkModelCore();
  initHarness(c2.core as never, c2.proj, { useTools: null });
  assert.equal(appliedThinking(c2.core as never), undefined);
  await harnessCommand(c2.core as never, ['use', 'th-on']);
  assert.equal(c2.calls.at(-1)!.thinking, true);
  await harnessCommand(c2.core as never, ['use', 'rust-perf']);
  assert.ok(!('thinking' in c2.calls.at(-1)!), '基线未知且未声明 → 不下发该键');
  assert.equal(appliedThinking(c2.core as never), undefined);

  // 纯函数视角
  assert.equal(resolveHarness(loadHarnessDoc('th-on'), CTX).thinking, true);
  assert.equal(resolveHarness(loadHarnessDoc('rust-perf'), CTX).thinking, undefined); // CTX 基线无 thinking
  assert.equal(resolveHarness(loadHarnessDoc('rust-perf'), { ...CTX, baseline: { ...CTX.baseline, thinking: true } }).thinking, true);
});

// ===== temperature 字段(model-temperature-v1 §3):解析、模型侧约束忽略、下发与清场、写回折叠、/model temp 分流 =====

test('temperature 键解析:单个数只落 main;对象按槽位;越界 / 非数字 / 字符串告警并忽略', async () => {
  const { loadHarnessDoc } = await mod();
  writeHarness('t-num', 'name: t-num\ntemperature: 0.3\n');
  writeHarness('t-obj', 'name: t-obj\ntemperature:\n  main: 0\n  quick: 1.5\n');
  writeHarness('t-bad', 'name: t-bad\ntemperature:\n  main: 3\n  quick: "0.5"\n  fast: 0.1\n');
  writeHarness('t-bad2', 'name: t-bad2\ntemperature: hot\n');
  assert.deepEqual(loadHarnessDoc('t-num').temperature, { main: 0.3 });
  assert.deepEqual(loadHarnessDoc('t-obj').temperature, { main: 0, quick: 1.5 });
  assert.equal(loadHarnessDoc('rust-perf').temperature, null);
  const bad = loadHarnessDoc('t-bad');
  assert.equal(bad.temperature, null);
  assert.ok(bad.toggleWarnings.some((w) => w.includes('temperature.main must be a number in 0–2')));
  assert.ok(bad.toggleWarnings.some((w) => w.includes('temperature.quick must be a number in 0–2')));
  assert.ok(bad.toggleWarnings.some((w) => w.includes('unknown slot fast')));
  assert.equal(loadHarnessDoc('t-bad2').temperature, null);
  assert.ok(loadHarnessDoc('t-bad2').toggleWarnings.some((w) => w.includes('must be a number or')));
});

test('resolveHarness:温度按槽位生效模型核对约束(恒 1 / 不支持 → 忽略并告警);单个数不碰 quick', async () => {
  const { resolveHarness, loadHarnessDoc } = await mod();
  const r = resolveHarness(loadHarnessDoc('t-num'), CTX);
  assert.deepEqual(r.temperatureOverrides, { main: 0.3 });
  assert.deepEqual(r.temperatureDeclared, { main: 0.3 });
  assert.equal(r.warnings.length, 0);
  const ctx2 = {
    ...CTX,
    modelNames: ['alpha[p1]', 'beta[p2]', 'kimi-k2.5[moon]', 'o3-mini[oa]'],
    baseModels: { main: 'kimi-k2.5[moon]', quick: 'o3-mini[oa]' },
    modelProfiles: [
      { name: 'kimi-k2.5[moon]', provider: 'moon', modelName: 'kimi-k2.5', maxTokens: 1, contextLength: 1, adapt: 'openai' as const },
      { name: 'o3-mini[oa]', provider: 'oa', modelName: 'o3-mini', maxTokens: 1, contextLength: 1, adapt: 'openai' as const },
    ],
  };
  const r2 = resolveHarness(loadHarnessDoc('t-obj'), ctx2);
  assert.equal(r2.temperatureOverrides, null, '两槽都被模型侧约束挡下');
  assert.deepEqual(r2.temperatureDeclared, { main: 0, quick: 1.5 });
  assert.match(r2.warnings[0], /Temperature ignored: harness\.yaml declares main temperature=0, but model kimi-k2\.5\[moon\] accepts only the default temperature 1/);
  assert.match(r2.warnings[1], /quick temperature=1\.5, but model o3-mini\[oa\] does not support the temperature parameter/);
  // 声明了 model 的 harness:按覆盖后的模型核对
  writeHarness('t-with-model', 'name: t-with-model\nmodel: alpha[p1]\ntemperature: 0.4\n');
  const r3 = resolveHarness(loadHarnessDoc('t-with-model'), ctx2);
  assert.deepEqual(r3.temperatureOverrides, { main: 0.4 });
  assert.equal(r3.warnings.length, 0);
  assert.equal(resolveHarness(null, CTX).temperatureOverrides, null);
});

test('use/reset 下发 temperatureOverrides(null 清场);effectiveTemperatures 来源;status / show 文案', async () => {
  const { initHarness, harnessCommand, effectiveTemperatures, temperatureStatusLine, harnessTemperature } = await mod();
  const { core, calls, proj } = mkModelCore();
  initHarness(core as never, proj, { useTools: null });
  // 纯 base:alpha(openai,无 profile 温度)→ 默认(服务端);beta(anthropic,profile 0.2)
  assert.deepEqual(effectiveTemperatures(core as never), { main: { value: null, from: 'default' }, quick: { value: 0.2, from: 'profile', configured: 0.2, gatedByThinking: true } });
  assert.equal(temperatureStatusLine(core as never), 'main=默认(服务端)  quick=0.2(profile)', 'quick 恒关 thinking,不带提示');
  assert.equal(temperatureStatusLine(core as never, true), 'main=默认(服务端)  quick=0.2(profile)', 'main 是 openai 非 gated 模型,thinking 开也照发');

  await harnessCommand(core as never, ['use', 't-obj']);
  assert.deepEqual(calls.at(-1)!.temperatureOverrides, { main: 0, quick: 1.5 });
  assert.deepEqual(harnessTemperature(core as never), { main: 0, quick: 1.5 });
  assert.deepEqual(effectiveTemperatures(core as never).main, { value: 0, from: 'harness', configured: 0 }); // 0 也生效
  // quick=beta 是 anthropic:1.5 超上限 → 实际 1,文案区分配置值与生效值(评审 P2)
  assert.deepEqual(effectiveTemperatures(core as never).quick, { value: 1, from: 'harness', configured: 1.5, gatedByThinking: true, notes: ['declared 1.5 exceeds the anthropic protocol cap; 1 is sent'] });
  assert.equal(temperatureStatusLine(core as never), 'main=0(harness)  quick=1(harness;declared 1.5 exceeds the anthropic protocol cap; 1 is sent)');
  assert.match((await harnessCommand(core as never, ['show', 't-obj'])).text, /温度   main=0  quick=1\.5\(harness 声明;切走即回 profile \/ 默认\)/);

  await harnessCommand(core as never, ['use', 't-num']);
  assert.deepEqual(calls.at(-1)!.temperatureOverrides, { main: 0.3 });
  assert.equal(temperatureStatusLine(core as never), 'main=0.3(harness)  quick=0.2(profile)', '单个数不碰 quick');
  // main 换成 anthropic 模型 + thinking 开:展示"不发"并带配置值;非法 profile 值降级并说明(评审 P2)。同一 core 对象换方法(运行态按对象身份挂)
  const orig = { getModelPointers: core.getModelPointers, getModelProfiles: core.getModelProfiles };
  Object.assign(core, { getModelPointers: () => ({ main: 'beta[p2]', quick: 'alpha[p1]' }), getModelProfiles: () => [FAKE_PROFILES[0], { ...FAKE_PROFILES[1], temperature: 9 }] });
  assert.equal(temperatureStatusLine(core as never, true), 'main=不发(thinking 开;配置 0.3(harness))  quick=默认(服务端)');
  assert.equal(temperatureStatusLine(core as never, false), 'main=0.3(harness)  quick=默认(服务端)');
  assert.equal(temperatureStatusLine(core as never), 'main=0.3(harness;thinking 开时不发)  quick=默认(服务端)', 'thinking 状态未知 → 只提示');
  await harnessCommand(core as never, ['use', 'rust-perf']);
  assert.deepEqual(effectiveTemperatures(core as never).main, { value: 0.7, from: 'default', gatedByThinking: true, notes: ['profile value 9 is invalid (must be 0–2); ignored'] });
  assert.equal(temperatureStatusLine(core as never, false), 'main=默认(0.7;profile value 9 is invalid (must be 0–2); ignored)  quick=默认(服务端)');
  assert.equal(temperatureStatusLine(core as never, true), 'main=不发(thinking 开;关时为默认 0.7;profile value 9 is invalid (must be 0–2); ignored)  quick=默认(服务端)');
  Object.assign(core, orig);
  await harnessCommand(core as never, ['use', 't-num']);
  assert.match((await harnessCommand(core as never, ['show', 't-num'])).text, /温度   main=0\.3  quick=跟随\(profile \/ 协议默认\)/);

  await harnessCommand(core as never, ['use', 'rust-perf']); // 未声明 → null 清场
  assert.equal(calls.at(-1)!.temperatureOverrides, null);
  assert.equal(harnessTemperature(core as never), null);
  await harnessCommand(core as never, ['use', 't-num']);
  await harnessCommand(core as never, ['reset']);
  assert.equal(calls.at(-1)!.temperatureOverrides, null);
  assert.equal(temperatureStatusLine(core as never), 'main=默认(服务端)  quick=0.2(profile)');
});

test('setActiveHarnessTemperature:写回折叠(只 main → 单个数;含 quick → 对象;全清 → 删字段)、拒绝非法与模型侧约束、base 拒绝', async () => {
  const { initHarness, harnessCommand, setActiveHarnessTemperature, harnessTemperatureOverride } = await mod();
  writeHarness('t-write', '# 头注释\nname: t-write # 行尾\nrules: rules.md\nmodel: alpha[p1]\n');
  const yamlPath = path.join(root, 'harness', 't-write', 'harness.yaml');
  const { core, calls, proj } = mkModelCore();
  initHarness(core as never, proj, { useTools: null }, { harness: 't-write' });
  assert.throws(() => setActiveHarnessTemperature(core as never, 'main', 2.5), /0–2/);
  assert.equal(fs.readFileSync(yamlPath, 'utf8').includes('temperature'), false);

  const msg = setActiveHarnessTemperature(core as never, 'main', 0.3);
  assert.match(msg, /harness t-write 的 main temperature → 0\.3\(已写入 harness\.yaml,model\.conf 未变\)/);
  let text = fs.readFileSync(yamlPath, 'utf8');
  assert.ok(text.startsWith('# 头注释\n'));
  assert.ok(text.includes('name: t-write # 行尾'));
  assert.match(text, /^temperature: 0\.3$/m);
  assert.deepEqual(calls.at(-1)!.temperatureOverrides, { main: 0.3 });
  assert.deepEqual(harnessTemperatureOverride(core as never), { main: 0.3 });

  setActiveHarnessTemperature(core as never, 'quick', 1);
  text = fs.readFileSync(yamlPath, 'utf8');
  assert.match(text, /temperature:\n  main: 0\.3\n  quick: 1\n/);
  assert.deepEqual(calls.at(-1)!.temperatureOverrides, { main: 0.3, quick: 1 });

  setActiveHarnessTemperature(core as never, 'main', null); // 只剩 quick → 对象只含 quick
  text = fs.readFileSync(yamlPath, 'utf8');
  assert.match(text, /temperature:\n  quick: 1\n/);
  assert.doesNotMatch(text, /main: 0\.3/);
  assert.deepEqual(calls.at(-1)!.temperatureOverrides, { quick: 1 });

  const cleared = setActiveHarnessTemperature(core as never, 'quick', null); // 全清 → 删字段
  assert.match(cleared, /默认\(已清除声明\)/);
  text = fs.readFileSync(yamlPath, 'utf8');
  assert.equal(text.includes('temperature'), false);
  assert.ok(text.includes('model: alpha[p1]'));
  assert.equal(calls.at(-1)!.temperatureOverrides, null);

  await harnessCommand(core as never, ['reset']);
  assert.throws(() => setActiveHarnessTemperature(core as never, 'main', 0.3), /当前为 base/);
});

test('/model temp:base 下不点名改 main 的 profile;harness 下不点名写 harness;点名总是改 profile 并提示 harness 优先', async () => {
  const { initHarness, harnessCommand } = await mod();
  const { modelCommand } = await import('../src/modelWizard');
  const { core, calls, proj } = mkModelCore();
  const updates: Array<[string, Record<string, unknown>]> = [];
  Object.assign(core, { updateModel: async (name: string, patch: Record<string, unknown>) => { updates.push([name, patch]); return {}; }, getModelData: async () => ({ modelName: 'alpha[p1]', modelList: ['alpha[p1]', 'beta[p2]'], taskConfig: { main: 'alpha[p1]', quick: 'beta[p2]' } }) });
  initHarness(core as never, proj, { useTools: null });
  const logs: string[] = [];
  const origLog = console.log;
  console.log = (...a: unknown[]) => { logs.push(a.map(String).join(' ')); };
  try {
    const ask = async () => '';
    await modelCommand(core as never, ['temp', '0.5'], ask);
    assert.deepEqual(updates.at(-1), ['alpha[p1]', { temperature: 0.5 }]);
    await modelCommand(core as never, ['temp', 'default'], ask);
    assert.deepEqual(updates.at(-1), ['alpha[p1]', { temperature: undefined }]);
    await modelCommand(core as never, ['temp', 'beta[p2]', '0.9'], ask);
    assert.deepEqual(updates.at(-1), ['beta[p2]', { temperature: 0.9 }]);
    await modelCommand(core as never, ['temp', '9'], ask);
    assert.ok(logs.at(-1)!.includes('0–2'), logs.at(-1));
    assert.equal(updates.length, 3, '非法值不写');

    await harnessCommand(core as never, ['use', 't-num']); // harness 声明 main=0.3
    await modelCommand(core as never, ['temp', '0.7'], ask); // 不点名 → 写 harness
    assert.equal(updates.length, 3, 'harness 下不动 profile');
    assert.deepEqual(calls.at(-1)!.temperatureOverrides, { main: 0.7 });
    assert.match(fs.readFileSync(path.join(root, 'harness', 't-num', 'harness.yaml'), 'utf8'), /^temperature: 0\.7$/m);
    await modelCommand(core as never, ['temp', 'alpha[p1]', '0.1'], ask); // 点名 → profile + ⚠ harness 优先
    assert.deepEqual(updates.at(-1), ['alpha[p1]', { temperature: 0.1 }]);
    assert.ok(logs.at(-1)!.includes('优先于 profile'), logs.at(-1));
    await modelCommand(core as never, ['temp'], ask); // 只看
    assert.ok(logs.some((l) => l.includes('main=0.7(harness)')), logs.join('\n'));
    await harnessCommand(core as never, ['reset']);
  } finally {
    console.log = origLog;
  }
});

test('/model vision:不点名改生效 main;点名改该模型;default 清除;非法值拒绝;list 与 vision 子命令标出推断来源', async () => {
  const { initHarness } = await mod();
  const { modelCommand } = await import('../src/modelWizard');
  const { core, proj } = mkModelCore();
  const profiles: Record<string, Record<string, unknown>> = {
    'alpha[p1]': { name: 'alpha[p1]', modelName: 'alpha', provider: 'p1', maxTokens: 1, contextLength: 1, adapt: 'openai' },
    'beta[p2]': { name: 'beta[p2]', modelName: 'beta', provider: 'p2', maxTokens: 1, contextLength: 1, adapt: 'openai', vision: true },
  };
  const updates: Array<[string, Record<string, unknown>]> = [];
  Object.assign(core, {
    updateModel: async (name: string, patch: Record<string, unknown>) => {
      updates.push([name, patch]);
      if (patch.vision === undefined) delete profiles[name].vision; else profiles[name].vision = patch.vision;
      return profiles[name];
    },
    getModelProfiles: () => Object.values(profiles),
    getModelData: async () => ({ modelName: 'alpha[p1]', modelList: ['alpha[p1]', 'beta[p2]'], taskConfig: { main: 'alpha[p1]', quick: 'beta[p2]' } }),
  });
  initHarness(core as never, proj, { useTools: null });
  const logs: string[] = [];
  const origLog = console.log;
  console.log = (...a: unknown[]) => { logs.push(a.map(String).join(' ')); };
  try {
    const ask = async () => '';
    await modelCommand(core as never, ['list'], ask);
    assert.ok(logs.some((l) => l.includes('alpha[p1]') && l.includes('vision=off?')), '未声明 → 推断值带 ?\n' + logs.join('\n'));
    assert.ok(logs.some((l) => l.includes('beta[p2]') && l.includes('vision=on') && !l.includes('vision=on?')), '显式声明不带 ?');
    assert.ok(logs.some((l) => l.includes('带 ? 的是按模型名推断')));
    await modelCommand(core as never, ['vision', 'on'], ask); // 不点名 → 生效 main
    assert.deepEqual(updates.at(-1), ['alpha[p1]', { vision: true }]);
    assert.ok(logs.at(-1)!.includes('alpha[p1] 的 vision → on'), logs.at(-1));
    await modelCommand(core as never, ['vision', 'beta[p2]', 'off'], ask); // 点名
    assert.deepEqual(updates.at(-1), ['beta[p2]', { vision: false }]);
    await modelCommand(core as never, ['vision', 'beta[p2]', 'default'], ask); // 清除 → 回推断
    assert.deepEqual(updates.at(-1), ['beta[p2]', { vision: undefined }]);
    assert.ok(logs.at(-1)!.includes('默认(按模型名推断为 off)'), logs.at(-1));
    await modelCommand(core as never, ['vision', 'maybe'], ask);
    assert.ok(logs.at(-1)!.includes('on|off|default'), logs.at(-1));
    assert.equal(updates.length, 3, '非法值不写');
    logs.length = 0;
    await modelCommand(core as never, ['vision'], ask); // 只看
    assert.ok(logs.some((l) => l.includes('alpha[p1]') && l.includes('(显式)')), logs.join('\n'));
    assert.ok(logs.some((l) => l.includes('beta[p2]') && l.includes('(推断)')), logs.join('\n'));
  } finally {
    console.log = origLog;
  }
});

test('写回 model / temperature 不重发 thinking(评审 P1):/thinking 临时切换后 /model temp|use 不把 core 拉回;use/reset 仍重置', async () => {
  const { initHarness, harnessCommand, setActiveHarnessTemperature, setActiveHarnessModel, appliedThinking } = await mod();
  const { core, calls, proj } = mkModelCore();
  initHarness(core as never, proj, { useTools: null, thinking: false });
  writeHarness('t-thk', 'name: t-thk\nmodel: alpha[p1]\n'); // 未声明 thinking
  await harnessCommand(core as never, ['use', 't-thk']);
  assert.equal(calls.at(-1)!.thinking, false, 'use 按基线下发');
  // 模拟 /thinking on:UI 镜像 + core.updateThinking(fake 无此方法,只看后续补丁不再带 thinking 键)
  setActiveHarnessTemperature(core as never, 'main', 0.3);
  assert.ok(!('thinking' in calls.at(-1)!), '写回温度的补丁不含 thinking 键');
  assert.deepEqual(calls.at(-1)!.temperatureOverrides, { main: 0.3 });
  setActiveHarnessModel(core as never, 'quick', 'beta[p2]');
  assert.ok(!('thinking' in calls.at(-1)!), '写回模型的补丁不含 thinking 键');
  assert.equal(appliedThinking(core as never), false, 'activeThinking 保持上次 use 的值');
  // 声明了 thinking 的 harness 里写回同样不重发;切换 / reset 才重置
  writeHarness('t-thk-on', 'name: t-thk-on\nthinking: on\n');
  await harnessCommand(core as never, ['use', 't-thk-on']);
  assert.equal(calls.at(-1)!.thinking, true);
  setActiveHarnessTemperature(core as never, 'main', 0.5);
  assert.ok(!('thinking' in calls.at(-1)!));
  assert.equal(appliedThinking(core as never), true);
  await harnessCommand(core as never, ['reset']);
  assert.equal(calls.at(-1)!.thinking, false, 'reset 回基线');
});

// ===== mcp 段(修订 12:按 server 名开关 MCP 可见性)=====

test('mcp 段解析:整段缺省 = null;mode/enable/disable 同 skills;tools 只认 { server: [名] },非法值告警', async () => {
  const { loadHarnessDoc } = await mod();
  assert.equal(loadHarnessDoc('rust-perf').mcp, null); // 未写 mcp 段
  writeHarness('mcp-wl', 'name: mcp-wl\nmcp:\n  mode: whitelist\n  enable: [gomoku]\n  tools:\n    gomoku: [gomoku_next_move]\n    bad: notArray\n');
  const wl = loadHarnessDoc('mcp-wl');
  assert.deepEqual(wl.mcp, { mode: 'whitelist', enable: ['gomoku'], disable: [], tools: { gomoku: ['gomoku_next_move'] } });
  assert.ok(wl.toggleWarnings.some((w) => /mcp\.tools\.bad must be an array/.test(w)));
  writeHarness('mcp-bad', 'name: mcp-bad\nmcp: [gomoku]\n');
  const bad = loadHarnessDoc('mcp-bad');
  assert.equal(bad.mcp, null);
  assert.ok(bad.toggleWarnings.some((w) => /the mcp section must be an object/.test(w)));
  writeHarness('mcp-empty', 'name: mcp-empty\nmcp:\n  mode: whitelist\n  enable: []\n');
  assert.deepEqual(loadHarnessDoc('mcp-empty').mcp, { mode: 'whitelist', enable: [], disable: [], tools: {} });
  // mode / enable / disable 拼错或类型错:不能静默变成"全部放行"(评审 P2)
  writeHarness('mcp-typo', 'name: mcp-typo\nmcp:\n  mode: whitelst\n  disable: feishu\n  enable: [gomoku, 3]\n');
  const typo = loadHarnessDoc('mcp-typo');
  assert.deepEqual(typo.mcp, { mode: 'blacklist', enable: ['gomoku'], disable: [], tools: {} });
  assert.ok(typo.toggleWarnings.some((w) => /mcp\.mode must be whitelist \/ blacklist; got "whitelst"/.test(w)));
  assert.ok(typo.toggleWarnings.some((w) => /mcp\.disable must be an array; got "feishu"/.test(w)));
  assert.ok(typo.toggleWarnings.some((w) => /mcp\.enable contains non-string items \[3\]/.test(w)));
  assert.equal(typo.toggleWarnings.length, 3);
});

test('resolveHarness:mcp whitelist / blacklist 产出 overlay;空白名单 = 一个都不给;未知名告警不阻断;缺省与 base 都是 null', async () => {
  const { loadHarnessDoc, resolveHarness } = await mod();
  writeHarness('mcp-wl2', 'name: mcp-wl2\nmcp:\n  mode: whitelist\n  enable: [gomoku, nope]\n  tools:\n    gomoku: [gomoku_next_move]\n    feishu: [send]\n');
  const wl = resolveHarness(loadHarnessDoc('mcp-wl2'), CTX);
  assert.deepEqual(wl.mcpScope, { servers: ['gomoku', 'nope'], tools: { gomoku: ['gomoku_next_move'], feishu: ['send'] } });
  assert.ok(wl.warnings.some((w) => /servers in mcp\.enable do not exist.*nope/.test(w)));
  assert.ok(wl.warnings.some((w) => /mcp\.tools has no effect on blocked servers: feishu/.test(w))); // feishu 不在白名单,tools 子表落空
  writeHarness('mcp-bl', 'name: mcp-bl\nmcp:\n  mode: blacklist\n  disable: [feishu]\n');
  const bl = resolveHarness(loadHarnessDoc('mcp-bl'), CTX);
  assert.deepEqual(bl.mcpScope, { servers: null, disabledServers: ['feishu'] });
  assert.equal(bl.warnings.length, 0);
  const empty = resolveHarness(loadHarnessDoc('mcp-empty'), CTX);
  assert.deepEqual(empty.mcpScope, { servers: [] });
  assert.equal(resolveHarness(loadHarnessDoc('rust-perf'), CTX).mcpScope, null); // 未声明 = 清场(完整快照)
  assert.equal(resolveHarness(null, CTX).mcpScope, null);
});

test('use/reset 下发 mcpScope:声明即 overlay,换到未声明的 harness 与 reset 都发 null 清场;show 的 MCP 行按基线现算;/mcp 标 scopedOut', async () => {
  const { initHarness, harnessCommand } = await mod();
  const calls: Array<Record<string, unknown>> = [];
  const core = { ...makeFakeCore(['code-review'], ['Plan'], ['Bash']), updateAssemblyConfig(p: Record<string, unknown>) { calls.push(p); } };
  initHarness(core as never, fs.mkdtempSync(path.join(os.tmpdir(), 'hproj-')), { useTools: null });
  const use = (await harnessCommand(core as never, ['use', 'mcp-wl2'])).text;
  assert.deepEqual(calls.at(-1)!.mcpScope, { servers: ['gomoku', 'nope'], tools: { gomoku: ['gomoku_next_move'], feishu: ['send'] } });
  assert.match(use, /⚠ servers in mcp\.enable do not exist/);
  const show = (await harnessCommand(core as never, ['show', 'mcp-wl2'])).text;
  assert.match(show, /MCP\s+白名单 gomoku, nope;可见 1\/2\(屏蔽:feishu\);收窄 gomoku→\[gomoku_next_move\]/);
  // 换到未声明 mcp 段的 harness:必须发 null,不能残留上一个的屏蔽
  await harnessCommand(core as never, ['use', 'rust-perf']);
  assert.ok('mcpScope' in calls.at(-1)!);
  assert.equal(calls.at(-1)!.mcpScope, null);
  assert.doesNotMatch((await harnessCommand(core as never, ['show', 'rust-perf'])).text, /MCP\s/); // 未声明不出 MCP 行
  await harnessCommand(core as never, ['use', 'mcp-bl']);
  assert.deepEqual(calls.at(-1)!.mcpScope, { servers: null, disabledServers: ['feishu'] });
  assert.match((await harnessCommand(core as never, ['show', 'mcp-bl'])).text, /MCP\s+屏蔽 feishu;可见 1\/2\(屏蔽:feishu\)/);
  assert.match((await harnessCommand(core as never, ['show', 'mcp-empty'])).text, /MCP\s+白名单 \(空:一个 server 都不给\);可见 0\/2/);
  await harnessCommand(core as never, ['reset']);
  assert.equal(calls.at(-1)!.mcpScope, null);

  // /mcp 用 core 给的 scopedOut 标注(core 侧按 overlay 现算)
  const { mcpCommand } = await import('../src/mcpInherit');
  const scoped = { ...core, getMCPServerConfigs: () => new Map([['project', [
    { config: { name: 'gomoku', transport: 'stdio' }, status: 'connected', scopedOut: false },
    { config: { name: 'feishu', transport: 'stdio' }, status: 'connected', scopedOut: true },
  ]]]) };
  const out = await mcpCommand(scoped as never, []);
  assert.match(out, /● gomoku \[project\] connected/);
  assert.match(out, /◌ feishu \[project\] connected（harness 屏蔽，工具不可见）/);
});

test('M3:harnessCommand 返回 Notice(tone 结构化);用法 / 备注按 core 语言绑定,不看进程默认', async () => {
  const { initHarness, harnessCommand } = await mod();
  const { core, proj } = mkModelCore();
  const en = { ...core, getLocale: () => 'en-US' as const }; // 会话英文,进程默认 zh-CN
  initHarness(en as never, proj, { useTools: null });
  assert.deepEqual(await harnessCommand(en as never, ['use']), { text: 'Usage: /harness use <name>', tone: 'info' });
  assert.deepEqual(await harnessCommand(core as never, ['show']), { text: '用法:/harness show <名称>', tone: 'info' });
  assert.equal((await harnessCommand(en as never, ['use', 'no-such'])).tone, 'error');
  assert.equal((await harnessCommand(en as never, ['use', 'm-obj'])).tone, 'info');
  const half = await harnessCommand(en as never, ['use', 'm-half']);
  assert.equal(half.tone, 'warn', '模型回落 → warn');
  assert.equal((await harnessCommand(en as never, ['show', 'm-half'])).tone, 'warn');
  assert.equal((await harnessCommand(en as never, [])).tone, 'warn', '当前 harness 有告警 → list 也 warn');
  assert.equal((await harnessCommand(en as never, ['show', 'm-obj'])).tone, 'info');
  // 启动备注:message 英文,params.source 是嵌套消息,code 稳定
  const b = mkModelCore();
  const note = initHarness({ ...b.core, getLocale: () => 'en-US' as const } as never, b.proj, { useTools: null }, { harness: 'm-half' });
  assert.equal(note?.code, 'cli.note.harnessLoaded');
  assert.match(note?.message ?? '', /^harness "m-half" \(session-level override\) loaded:/);
  assert.deepEqual(note?.params?.source, { code: 'cli.harness.source.override' });
});
