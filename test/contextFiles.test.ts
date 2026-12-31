/**
 * 上下文文件注入测试(memory-v1 §5 / §7 / §8;node:test,经 tsx --test 运行)。
 * 被测对象是 atomix-core 的三层纯函数 + 权限判定(跨包相对路径直引源码,tsx 即时编译)。
 * 路径解析与读取在 mkdtemp 夹具上验证,不依赖 engine 上下文(dirs 显式传入)。
 */
import { test, before, after } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  resolveContextFiles,
  normalizeMemoryFiles,
  readContextSections,
  renderContextReminder,
  getAgentOwnedFilePaths,
  HARNESS_RULES_HEADER,
} from 'atomix-core/internal/util/rules';
import { isAgentOwnedFile } from 'atomix-core/internal/util/filePermission';
import { hasSymlinkComponent, hasDotDotSegment } from 'atomix-core/internal/util/pathIdentity';

let root: string;      // 充当 ~/.atomix
let project: string;   // 充当 cwd
const w = (p: string, content: string) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, content); };

before(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'atomix-ctx-root-')));
  project = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'atomix-ctx-proj-')));
  w(path.join(root, 'SOUL.md'), '# 我是谁\n温和、简洁。');
  w(path.join(root, 'MEMORY.md'), '- 用户偏好中文');
  w(path.join(root, 'projects', '-proj', 'MEMORY.md'), '- 本项目用 pnpm');
  w(path.join(project, 'AGENTS.md'), '# 项目协议\n跑 npm test');
  w(path.join(project, 'CLAUDE.md'), '# 旧协议(应被 AGENTS.md 压掉)');
  w(path.join(project, 'MEMORY.md'), '- 遗留:cwd 下的记忆');
});
after(() => {
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(project, { recursive: true, force: true });
});

const dirs = () => ({ workingDir: project, agentDataDir: project });
// 与 core getAgentOwnedFilePaths 同规则,但吃显式 resolved(测试里 dirs 手动注入,不走 engine 上下文)
const getAgentOwnedFilePathsFor = (r: ReturnType<typeof resolveContextFiles>) =>
  [...(r.personaWriteFile ? [r.personaWriteFile] : []), ...r.memoryFiles.map(m => m.path)];
const memSpecs = () => [
  { path: path.join(root, 'MEMORY.md'), label: 'user-level' },
  { path: path.join(root, 'projects', '-proj', 'MEMORY.md'), label: 'project-level' },
];

// ===== §5.2 路径解析 =====

test('resolveContextFiles:显式键——persona null 不读(cwd/SOUL.md 存在也不读),memory 列表规范化,project 单目录模式下正常读到', () => {
  w(path.join(project, 'SOUL.md'), '# 落在 cwd 的旧人设');
  const r = resolveContextFiles({ personaFile: null, memoryFiles: memSpecs() }, dirs());
  assert.equal(r.personaReadFile, null);
  assert.equal(r.personaWriteFile, null);
  assert.deepEqual(r.memoryFiles.map(m => m.path), memSpecs().map(m => m.path));
  assert.equal(r.memoryFiles[0].label, 'user-level');
  assert.equal(r.projectFile, path.join(project, 'AGENTS.md')); // 不再因 workingDir === agentDataDir 跳过
  fs.rmSync(path.join(project, 'SOUL.md'));
  // 只有 CLAUDE.md 的目录:不读(AGENTS.md 是通用标准,CLAUDE.md 暂不处理)
  const onlyClaude = fs.mkdtempSync(path.join(os.tmpdir(), 'atomix-ctx-claude-'));
  w(path.join(onlyClaude, 'CLAUDE.md'), '# 不应被读');
  assert.equal(resolveContextFiles({ personaFile: null, memoryFiles: null }, { workingDir: onlyClaude, agentDataDir: onlyClaude }).projectFile, null);
  fs.rmSync(onlyClaude, { recursive: true, force: true });
});

test('resolveContextFiles:显式 persona 路径不查存在性(人设可由模型创建);memory null = 关', () => {
  const soul = path.join(root, 'not-yet', 'SOUL.md');
  const r = resolveContextFiles({ personaFile: soul, memoryFiles: null }, dirs());
  assert.equal(r.personaReadFile, soul);
  assert.equal(r.personaWriteFile, soul);
  assert.deepEqual(r.memoryFiles, []);
});

test('resolveContextFiles:undefined 走遗留推导(fork 兼容)——人设只认 agentDataDir/SOUL.md,与 AGENTS.md 无任何降级关系', () => {
  // 单目录遗留:无 SOUL.md → 人设读取源 null;AGENTS.md 作为项目协议直接加载(不再被当人设);写入目标仍是 SOUL.md
  const r = resolveContextFiles({}, dirs());
  assert.equal(r.personaReadFile, null);
  assert.equal(r.personaWriteFile, path.join(project, 'SOUL.md'));
  assert.equal(r.projectFile, path.join(project, 'AGENTS.md'));
  assert.deepEqual(r.memoryFiles.map(m => m.path), [path.join(project, 'MEMORY.md')]);
  // getAgentOwnedFilePaths({}) 走 engine 上下文(process.cwd),遗留推导下含 cwd/SOUL.md + cwd/MEMORY.md,但绝不含 AGENTS.md
  assert.ok(getAgentOwnedFilePaths({}).every(p => path.basename(p) !== 'AGENTS.md' && path.basename(p) !== 'CLAUDE.md'));
  const owned = getAgentOwnedFilePathsFor(r);
  assert.ok(!owned.includes(path.join(project, 'AGENTS.md')));
  assert.ok(owned.includes(path.join(project, 'SOUL.md')));
  // 无任何候选:读取源 null,但写入目标仍在(旧提示词无条件要求维护 SOUL.md,功能不应因文件缺席而消失)
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'atomix-ctx-empty-'));
  const r0 = resolveContextFiles(undefined, { workingDir: empty, agentDataDir: empty });
  assert.equal(r0.personaReadFile, null);
  assert.equal(r0.personaWriteFile, path.join(empty, 'SOUL.md'));
  fs.rmSync(empty, { recursive: true, force: true });
  // 双目录遗留:人设目录 ≠ 工作目录,两段各自独立
  const r2 = resolveContextFiles(undefined, { workingDir: project, agentDataDir: root });
  assert.equal(r2.personaReadFile, path.join(root, 'SOUL.md'));
  assert.equal(r2.personaWriteFile, path.join(root, 'SOUL.md'));
  assert.equal(r2.projectFile, path.join(project, 'AGENTS.md'));
  assert.deepEqual(r2.memoryFiles.map(m => m.path), [path.join(root, 'MEMORY.md')]);
});

test('resolveContextFiles:去重按 realpath——显式 persona 是 cwd/AGENTS.md 的 symlink 别名时不重复注入;记忆列表 symlink 别名去重', () => {
  const alias = path.join(root, 'persona-alias.md');
  fs.symlinkSync(path.join(project, 'AGENTS.md'), alias);
  const r = resolveContextFiles({ personaFile: alias, memoryFiles: null }, dirs());
  assert.equal(r.personaReadFile, alias);
  assert.equal(r.projectFile, null); // 同一物理文件,只注 persona 一次
  const memAlias = path.join(root, 'memory-alias.md');
  fs.symlinkSync(path.join(root, 'MEMORY.md'), memAlias);
  const m = normalizeMemoryFiles([path.join(root, 'MEMORY.md'), memAlias]);
  assert.equal(m.length, 1);
  fs.rmSync(alias); fs.rmSync(memAlias);
});

test('normalizeMemoryFiles:string 与对象混用、去重保序、空项剔除', () => {
  const a = path.join(root, 'MEMORY.md');
  const out = normalizeMemoryFiles([a, { path: a, label: '重复' }, { path: '  ' }, { path: path.join(root, 'x.md'), label: 'x' }]);
  assert.deepEqual(out, [{ path: a }, { path: path.join(root, 'x.md'), label: 'x' }]);
  assert.deepEqual(normalizeMemoryFiles(null), []);
});

// ===== §5.2 / §8 读取与子代理子集 =====

test('readContextSections:主代理四段齐全且顺序 persona → memory → project → rules;空文件跳过', () => {
  w(path.join(root, 'EMPTY.md'), '   \n');
  const r = resolveContextFiles({
    personaFile: path.join(root, 'SOUL.md'),
    memoryFiles: [...memSpecs(), { path: path.join(root, 'EMPTY.md') }],
  }, dirs());
  assert.equal(r.personaReadFile, r.personaWriteFile); // 显式配置:读写同文件
  const sections = readContextSections(r, { customRules: '- 只审不改' });
  assert.deepEqual(sections.map(s => s.kind), ['persona', 'memory', 'memory', 'project', 'rules']);
  assert.ok(sections[1].heading.includes('(user-level)'));
  assert.ok(sections[2].heading.includes('(project-level)'));
  assert.equal(sections[2].content, '- 本项目用 pnpm');
  assert.equal(sections[3].filePath, path.join(project, 'AGENTS.md'));
  assert.equal(sections[4].heading, HARNESS_RULES_HEADER);
});

test('readContextSections:子代理只拿 memory + rules,不拿人设与项目协议', () => {
  const r = resolveContextFiles({ personaFile: path.join(root, 'SOUL.md'), memoryFiles: memSpecs() }, dirs());
  const sections = readContextSections(r, { forSubagent: true, customRules: '- 只审不改' });
  assert.deepEqual(sections.map(s => s.kind), ['memory', 'memory', 'rules']);
  const none = readContextSections(r, { forSubagent: true });
  assert.deepEqual(none.map(s => s.kind), ['memory', 'memory']);
});

// ===== §6 不变式:关掉零残留 =====

test('renderContextReminder:总提示句按实际小节拼;四段全空 → null(零注入)', () => {
  const rOff = resolveContextFiles({ personaFile: null, memoryFiles: null }, { workingDir: root, agentDataDir: root }); // root 下无 AGENTS/CLAUDE
  assert.equal(renderContextReminder(readContextSections(rOff)), null);

  const rMem = resolveContextFiles({ personaFile: null, memoryFiles: memSpecs() }, { workingDir: root, agentDataDir: root });
  const memOnly = renderContextReminder(readContextSections(rMem))!;
  assert.ok(memOnly.includes('Memory is accumulated context'));
  assert.ok(!memOnly.includes('persona'));
  assert.ok(!memOnly.includes('project context'));

  const rAll = resolveContextFiles({ personaFile: path.join(root, 'SOUL.md'), memoryFiles: memSpecs() }, dirs());
  const all = renderContextReminder(readContextSections(rAll, { customRules: '- 规则' }))!;
  assert.ok(all.includes('Treat persona directives as authoritative'));
  assert.ok(all.includes('Apply project context'));
  assert.ok(all.includes(`Path: ${path.join(root, 'SOUL.md')}`));
  assert.ok(all.includes(`## ${HARNESS_RULES_HEADER}`));
  assert.ok(all.startsWith('<system-reminder>') && all.endsWith('</system-reminder>'));

  const sub = renderContextReminder(readContextSections(rAll, { forSubagent: true }), { forSubagent: true })!;
  assert.ok(sub.includes('read-only for you'));
  assert.ok(!sub.includes('persona'));
});

// ===== §7 权限口子 =====

test('getAgentOwnedFilePaths:人设 + 记忆;功能关 → 空', () => {
  const owned = getAgentOwnedFilePaths({ personaFile: path.join(root, 'SOUL.md'), memoryFiles: memSpecs() });
  assert.deepEqual(owned, [path.join(root, 'SOUL.md'), ...memSpecs().map(m => m.path)]);
  assert.deepEqual(getAgentOwnedFilePaths({ personaFile: null, memoryFiles: null }), []);
  // 只关一个只收一个
  assert.deepEqual(getAgentOwnedFilePaths({ personaFile: null, memoryFiles: memSpecs() }), memSpecs().map(m => m.path));
});

test('isAgentOwnedFile:目标路径含 .. 直接拒绝(不能先词法折叠再鉴权)', () => {
  // owned = root/MEMORY.md;写入路径 root/link/../MEMORY.md,link → 外部目录:
  // 词法折叠后等于 owned,但实际访问先经 link 落到 <outside>/MEMORY.md
  const outsideDir = path.join(project, 'outside');
  fs.mkdirSync(outsideDir, { recursive: true });
  const link = path.join(root, 'link');
  fs.symlinkSync(outsideDir, link);
  const owned = [path.join(root, 'MEMORY.md')];
  assert.equal(hasDotDotSegment(`${root}/link/../MEMORY.md`), true); // 注意 path.join 会词法折叠 ..,鉴权必须看原始字符串
  assert.equal(isAgentOwnedFile(`${root}/link/../MEMORY.md`, owned), false);
  assert.equal(isAgentOwnedFile(`${root}/./MEMORY.md`, owned), true); // 单点无害
  assert.equal(isAgentOwnedFile(path.join(root, 'MEMORY.md'), [`${root}/x/../MEMORY.md`]), false); // owned 声明含 .. 同样作废
  fs.rmSync(link);
});

test('isAgentOwnedFile:owned 声明祖先目录是 symlink → 整条作废;不存在的尾部组件不算 symlink', () => {
  // ~/.atomix/projects/<slug> 本身链到外部目录,其下 MEMORY.md 是普通文件
  const outsideProj = path.join(project, 'outside-proj');
  w(path.join(outsideProj, 'MEMORY.md'), 'x');
  const slugLink = path.join(root, 'projects', '-linked');
  fs.symlinkSync(outsideProj, slugLink);
  const owned = path.join(slugLink, 'MEMORY.md');
  assert.equal(hasSymlinkComponent(owned), true);
  assert.equal(isAgentOwnedFile(path.join(outsideProj, 'MEMORY.md'), [owned]), false);
  assert.equal(isAgentOwnedFile(owned, [owned]), false);
  // 正常声明:尾部尚不存在(首次写入)→ 不是 symlink,可放行
  const fresh = path.join(root, 'projects', '-fresh', 'MEMORY.md');
  assert.equal(hasSymlinkComponent(fresh), false);
  assert.equal(isAgentOwnedFile(fresh, [fresh]), true);
  fs.rmSync(slugLink);
});

test('isAgentOwnedFile:精确到文件;同目录其他文件不放行;尚不存在的记忆文件可放行;symlink:目标别名放行、owned 声明本身是 symlink 拒绝', () => {
  const owned = [path.join(root, 'MEMORY.md'), path.join(root, 'projects', '-new', 'MEMORY.md')];
  assert.equal(isAgentOwnedFile(path.join(root, 'MEMORY.md'), owned), true);
  assert.equal(isAgentOwnedFile(path.join(root, 'model.conf'), owned), false);          // 同目录不放行
  assert.equal(isAgentOwnedFile(root, owned), false);                                    // 目录本身不放行
  assert.equal(isAgentOwnedFile(path.join(root, 'MEMORY.md'), []), false);              // 功能关
  fs.mkdirSync(path.join(root, 'projects', '-new'), { recursive: true });
  assert.equal(isAgentOwnedFile(path.join(root, 'projects', '-new', 'MEMORY.md'), owned), true); // 首次写入,文件尚不存在
  // symlink → 记忆文件:按物理路径命中
  const link = path.join(root, 'link-to-memory.md');
  fs.symlinkSync(path.join(root, 'MEMORY.md'), link);
  assert.equal(isAgentOwnedFile(link, owned), true);
  // owned 声明本身是 symlink(链到外部文件):整条声明作废——既不放行外部文件,也不放行经由该 symlink 的写入(评审 P1)
  const outside = path.join(project, 'secret.md');
  w(outside, 'x');
  const trap = path.join(root, 'projects', '-trap', 'MEMORY.md');
  fs.mkdirSync(path.dirname(trap), { recursive: true });
  fs.symlinkSync(outside, trap);
  assert.equal(isAgentOwnedFile(outside, [trap]), false);
  assert.equal(isAgentOwnedFile(trap, [trap]), false);
  assert.equal(isAgentOwnedFile(path.join(project, 'other.md'), [trap]), false);
  // 但同一列表里的正常声明不受影响
  assert.equal(isAgentOwnedFile(path.join(root, 'MEMORY.md'), [trap, path.join(root, 'MEMORY.md')]), true);
});
