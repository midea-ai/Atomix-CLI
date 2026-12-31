/**
 * `/memory` 命令测试（docs/memory-v1.md §11 L5）。夹具：mkdtemp 充当 ATOMIX_ROOT。
 */
import { test, before, after } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

let root: string;
let cwd: string;
let savedRoot: string | undefined;

before(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'atomix-memcmd-')));
  cwd = path.join(root, 'project');
  fs.mkdirSync(cwd);
  savedRoot = process.env.ATOMIX_ROOT;
  process.env.ATOMIX_ROOT = root;
});

after(() => {
  if (savedRoot === undefined) delete process.env.ATOMIX_ROOT;
  else process.env.ATOMIX_ROOT = savedRoot;
  fs.rmSync(root, { recursive: true, force: true });
});

async function load() {
  const { memoryCommand } = await import('../src/memoryCommand');
  const { getMemoryPaths } = await import('../src/memoryPaths');
  return { memoryCommand, getMemoryPaths };
}

test('list：三条路径、本会话启用状态、文件大小与重启提示', async () => {
  const { memoryCommand, getMemoryPaths } = await load();
  const p = getMemoryPaths(cwd);
  fs.writeFileSync(p.globalMemory, '- prefers pnpm\n');
  const out = await memoryCommand(cwd, {}, []);
  assert.match(out, /^本会话:memory on \(global, project\) · persona off/);
  assert.match(out, new RegExp(`● global\\s+user-level memory\\s+${p.globalMemory.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s+\\(15 B\\)`));
  assert.match(out, /● project\s+project-level memory\s+.*\(不存在\)/);
  assert.match(out, /○ soul\s+persona \(SOUL\.md\)/);
  assert.match(out, /重启会话生效/);
  // 关掉的项标 ○,并且状态来自传入的快照而不是磁盘
  const off = await memoryCommand(cwd, { memory: { enabled: false }, persona: { enabled: true } }, ['list']);
  assert.match(off, /memory off · persona on/);
  assert.match(off, /○ global/);
  assert.match(off, /● soul/);
});

test('show：打印内容;不存在时提示;超长截断', async () => {
  const { memoryCommand, getMemoryPaths } = await load();
  const p = getMemoryPaths(cwd);
  assert.match(await memoryCommand(cwd, {}, ['show', 'global']), /prefers pnpm/);
  assert.match(await memoryCommand(cwd, {}, ['show', 'soul']), /不存在\(本会话未开启该项;人设由模型在会话中维护,或用编辑器创建\)/);
  assert.match(await memoryCommand(cwd, {}, ['show']), /^用法/);
  assert.match(await memoryCommand(cwd, {}, ['show', 'bogus']), /^用法/);
  fs.mkdirSync(p.projectDir, { recursive: true });
  fs.writeFileSync(p.projectMemory, Array.from({ length: 250 }, (_, i) => `line ${i}`).join('\n'));
  const big = await memoryCommand(cwd, {}, ['show', 'project']);
  assert.match(big, /line 199/);
  assert.doesNotMatch(big, /line 200\b/);
  assert.match(big, /共 250 行,仅显示前 200 行/);
});

test('path：只输出路径', async () => {
  const { memoryCommand, getMemoryPaths } = await load();
  assert.equal(await memoryCommand(cwd, {}, ['path', 'soul']), getMemoryPaths(cwd).soul);
});

test('write：末尾追加一行;缺父目录时创建;上一行无换行先补;未开启项附提示', async () => {
  const { memoryCommand, getMemoryPaths } = await load();
  const p = getMemoryPaths(cwd);
  // 全局:已有内容且以换行结尾 → 直接追加
  const out = await memoryCommand(cwd, {}, ['write', 'global', '-', 'tests', 'run', 'via', 'tsx']);
  assert.match(out, /^已追加到 /);
  assert.match(out, /需 \/compact、\/clear 或新会话后重新注入/);
  assert.doesNotMatch(out, /子代理/);
  assert.equal(fs.readFileSync(p.globalMemory, 'utf8'), '- prefers pnpm\n- tests run via tsx\n');
  // 上一行没换行 → 先补换行
  fs.writeFileSync(p.globalMemory, 'no newline');
  await memoryCommand(cwd, {}, ['write', 'global', 'next']);
  assert.equal(fs.readFileSync(p.globalMemory, 'utf8'), 'no newline\nnext\n');
  // soul 不开放命令行写(评审修订):整体看整体改,任何开关状态下一律拒绝且不创建文件
  const soulOut = await memoryCommand(cwd, {}, ['write', 'soul', '称呼用户为船长']);
  assert.match(soulOut, /不支持命令行追加写/);
  assert.match(soulOut, /persona-notes/);
  assert.ok(!fs.existsSync(p.soul));
  const soulOn = await memoryCommand(cwd, { persona: { enabled: true } }, ['write', 'soul', '语气简洁']);
  assert.match(soulOn, /不支持命令行追加写/);
  assert.ok(!fs.existsSync(p.soul));
  // 缺父目录:换一个 cwd,其 projects/<slug>/ 尚未建
  const other = path.join(root, 'project-b');
  fs.mkdirSync(other);
  const pb = getMemoryPaths(other);
  assert.ok(!fs.existsSync(pb.projectDir));
  await memoryCommand(other, {}, ['write', 'project', 'hello']);
  assert.equal(fs.readFileSync(pb.projectMemory, 'utf8'), 'hello\n');
  // 用法错误
  assert.match(await memoryCommand(cwd, {}, ['write']), /^用法/);
  assert.match(await memoryCommand(cwd, {}, ['write', 'global']), /^用法/);
  assert.match(await memoryCommand(cwd, {}, ['write', 'bogus', 'x']), /^用法/);
});

test('未知子命令', async () => {
  const { memoryCommand } = await load();
  assert.match(await memoryCommand(cwd, {}, ['nope']), /未知子命令:nope/);
});

test('harness 三态(M4):list 首行后缀与说明行;write 提示按偏移区分;persona 偏移管 soul', async () => {
  const { memoryCommand, getMemoryPaths } = await load();
  const cwd2 = path.join(root, 'project-harness');
  fs.mkdirSync(cwd2, { recursive: true });
  const p = getMemoryPaths(cwd2);
  const offOpts = { harnessMemory: 'off' as const };

  const list = await memoryCommand(cwd2, {}, [], offOpts);
  assert.match(list, /^本会话:memory on \(global, project\) · persona off · 当前 harness 已关记忆注入/);
  assert.match(list, /● global/); // 供给层照常显示
  assert.match(list, /当前 harness 以 memory: off 关掉了记忆注入/);
  assert.doesNotMatch(await memoryCommand(cwd2, {}, []), /当前 harness/); // 未传 = 不提 harness

  const w = await memoryCommand(cwd2, {}, ['write', 'global', 'likes', 'tabs'], offOpts);
  assert.match(w, /已写入;当前 harness 已关注入\(memory: off\),本 harness 下不读取/);
  assert.doesNotMatch(w, /主会话需/);
  assert.ok(fs.readFileSync(p.globalMemory, 'utf8').endsWith('likes tabs\n')); // 全局文件与前面的 write 用例共享,只看末行

  // 供给层关(无 harness 偏移):提示改 config,给出 /memory config 指引
  const off = await memoryCommand(cwd2, { memory: { enabled: false } }, ['write', 'project', 'x']);
  assert.match(off, /本会话未开启 project/);
  assert.match(off, /\/memory config project on/);
  assert.doesNotMatch(off, /当前 harness/);

  // soul 不开放命令行写:无论 harness 偏移如何一律拒绝(评审修订);show/path 在偏移 off 时仍显式拒绝
  const soul = await memoryCommand(cwd2, { persona: { enabled: true } }, ['write', 'soul', '语气简洁'], offOpts);
  assert.match(soul, /不支持命令行追加写/);
  const soulOff = await memoryCommand(cwd2, { persona: { enabled: true } }, ['write', 'soul', 'x'], { harnessPersona: 'off' });
  assert.match(soulOff, /不支持命令行追加写/);
  assert.match(await memoryCommand(cwd2, { persona: { enabled: true } }, ['show', 'soul'], { harnessPersona: 'off' }), /当前 harness 无人设/);

  // harness memory: on(base 关):写入即读取,提示注明;config 显式关死的 scope 不越过
  const onW = await memoryCommand(cwd2, { memory: { enabled: false } }, ['write', 'global', 'y'], { harnessMemory: 'on' });
  assert.match(onW, /已写入;当前 harness 以 memory: on 开启注入/);
  const blocked = await memoryCommand(cwd2, { memory: { enabled: false, global: false } }, ['write', 'global', 'z'], { harnessMemory: 'on' });
  assert.match(blocked, /config 显式关闭了 global,harness memory: on 不越过/);
  const onList = await memoryCommand(cwd2, { memory: { enabled: false } }, [], { harnessMemory: 'on', harnessPersona: 'on' });
  assert.match(onList, /^本会话:memory off · persona off · 当前 harness 已开记忆注入 · 当前 harness 已开人设注入/);
  assert.match(onList, /当前 harness 以 memory: on 开启了记忆注入/);
  assert.match(onList, /当前 harness 以专属 SOUL\.md 开启了人设注入/); // on 只可能来自自带文件(不借 base)
});

test('config 子命令(M4):深合并写盘、只写盘不热应用、用法与总开关提示', async () => {
  const { memoryCommand } = await load();
  const cfgPath = path.join(root, 'config.json');
  try {
    const res = await memoryCommand(cwd, {}, ['config', 'persona', 'on']);
    assert.match(res, /persona\.enabled = true;重启会话后生效/);
    assert.equal(JSON.parse(fs.readFileSync(cfgPath, 'utf8')).persona.enabled, true);

    // 深合并:改 memory.global 不动 persona,也不覆盖 memory 其余键
    await memoryCommand(cwd, {}, ['config', 'global', 'off']);
    const cfg2 = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    assert.equal(cfg2.persona.enabled, true);
    assert.equal(cfg2.memory.global, false);

    // 用法错误:scope 非法 / 值非法 / 参数缺失或多余
    assert.match(await memoryCommand(cwd, {}, ['config']), /^用法:\/memory config/);
    assert.match(await memoryCommand(cwd, {}, ['config', 'soul', 'on']), /^用法:\/memory config/);
    assert.match(await memoryCommand(cwd, {}, ['config', 'global', 'maybe']), /^用法:\/memory config/);
    assert.match(await memoryCommand(cwd, {}, ['config', 'global', 'on', 'extra']), /^用法:\/memory config/);

    // 总开关 gate:磁盘上 enabled=false 时开细分键要提示(看磁盘现值,不看传入快照)
    fs.writeFileSync(cfgPath, JSON.stringify({ memory: { enabled: false } }) + '\n');
    const gated = await memoryCommand(cwd, {}, ['config', 'global', 'on']);
    assert.match(gated, /memory\.enabled 总开关当前为 false/);
    assert.equal(JSON.parse(fs.readFileSync(cfgPath, 'utf8')).memory.global, true);

    // 损坏的 config.json:拒绝合并写入(不降级 {} 盖写),原文件原样保留(评审修复)
    fs.writeFileSync(cfgPath, '{broken');
    const bad = await memoryCommand(cwd, {}, ['config', 'persona', 'on']);
    assert.match(bad, /^写入失败/);
    assert.equal(fs.readFileSync(cfgPath, 'utf8'), '{broken');
  } finally {
    fs.rmSync(cfgPath, { force: true }); // 不让 config.json 泄漏给其他用例(它们都显式传快照,但保持夹具干净)
  }
});

test('personaPath(M5):soul 的 path/show 作用于当前生效文件;write 一律拒绝;list 行仍按 config 快照', async () => {
  const { memoryCommand, getMemoryPaths } = await load();
  const cwd3 = path.join(root, 'project-soul');
  fs.mkdirSync(cwd3, { recursive: true });
  const p = getMemoryPaths(cwd3);
  const ownSoul = path.join(cwd3, 'own-SOUL.md'); // 模拟 harness 专属文件路径
  fs.writeFileSync(ownSoul, '专属一行\n');
  const swapOpts = { harnessPersona: 'swap' as const, personaPath: ownSoul };

  assert.equal(await memoryCommand(cwd3, { persona: { enabled: true } }, ['path', 'soul'], swapOpts), ownSoul);
  const w = await memoryCommand(cwd3, { persona: { enabled: true } }, ['write', 'soul', '专属一行'], swapOpts);
  assert.match(w, /不支持命令行追加写/); // 评审修订:专属人设也不开放命令行写
  const shown = await memoryCommand(cwd3, { persona: { enabled: true } }, ['show', 'soul'], swapOpts);
  assert.match(shown, /own-SOUL\.md\(.*harness 专属\)/);
  assert.match(shown, /专属一行/);

  const list = await memoryCommand(cwd3, { persona: { enabled: true } }, [], swapOpts);
  assert.match(list, /当前 harness 使用专属人设/);
  assert.match(list, new RegExp(`● soul.*${p.soul.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`)); // list 行仍是 base 文件

  // harness 偏移 off:path/show/write 一律显式拒绝
  assert.match(await memoryCommand(cwd3, {}, ['path', 'soul'], { harnessPersona: 'off', personaPath: null }), /当前 harness 无人设/);
  assert.match(await memoryCommand(cwd3, {}, ['show', 'soul'], { harnessPersona: 'off', personaPath: null }), /当前 harness 无人设/);
  // 无偏移(base 本来就关)时才回落 base 路径(预攒语义)
  assert.equal(await memoryCommand(cwd3, {}, ['path', 'soul'], { personaPath: null }), p.soul);
  // memory 三 scope 不受 personaPath 影响
  assert.equal(await memoryCommand(cwd3, {}, ['path', 'global'], swapOpts), p.globalMemory);
});

test('/memory list 状态摘要按会话语言:进程 zh-CN + opts.locale en-US 时整行英文(评审)', async () => {
  const { memoryCommand } = await load();
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'memcmd-locale-'));
  try {
    const out = await memoryCommand(cwd, {}, ['list'], { locale: 'en-US', harnessMemory: 'off', harnessPersona: 'swap' });
    const first = out.split('\n')[0];
    assert.match(first, /^This session: memory on \(global, project\) · persona off · harness memory injection off · harness uses its own persona$/);
    assert.doesNotMatch(first, /[一-龥]/);
    const zh = (await memoryCommand(cwd, {}, ['list'], { harnessMemory: 'off' })).split('\n')[0];
    assert.match(zh, /^本会话:memory .* · 当前 harness 已关记忆注入$/);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});
