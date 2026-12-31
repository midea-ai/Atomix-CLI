/**
 * 系统提示分段注册表测试(core 纯函数,经 tsconfig 别名 atomix-core/internal/* 引 vendor 包的 dist 产物)。
 * 覆盖:默认组装等价、security 锁定、动态段只可 disable、insert 排序与重名忽略、identity 分块。
 */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  assemblePromptSections,
  PROMPT_SECTION_CATALOG,
  type PromptAssemblyContext,
} from 'atomix-core/internal/services/agents/promptSections';
import { Security_Policy_Prompt, Agent_Summary_Core, Style_and_Professional_Prompt, renderMemoryNotes, renderPersonaNotes, MEMORY_NOTES_TEMPLATE } from 'atomix-core/internal/services/agents/prompt';

const CTX: PromptAssemblyContext = {
  identityDefault: 'You are Atomix, test identity.',
  skillsSummary: '# Skills\n- code-review',
  hasTodoWriteTool: true,
  hasAskUserTool: true,
  envText: '<env>darwin</env>',
  gitStatusText: 'gitStatus: clean',
  personaFile: null,
  memoryFiles: null,
};
const MEM = [{ path: '/home/u/.atomix/MEMORY.md', label: 'user-level' }, { path: '/home/u/.atomix/projects/-p/MEMORY.md', label: 'project-level' }];
const SOUL = '/home/u/.atomix/SOUL.md';
const MEMORY_NOTES = renderMemoryNotes(MEM);
const CTX_ALL: PromptAssemblyContext = { ...CTX, personaFile: SOUL, memoryFiles: MEM };

test('默认组装:identity 单独成块,body 含全部内置段且顺序正确', () => {
  const { identity, body } = assemblePromptSections(CTX_ALL, null);
  assert.equal(identity, CTX.identityDefault);
  assert.ok(body.includes(Agent_Summary_Core));
  assert.ok(body.includes(Security_Policy_Prompt));
  assert.ok(body.includes(Style_and_Professional_Prompt));
  assert.ok(body.includes(MEMORY_NOTES));
  assert.ok(body.includes(CTX.skillsSummary));
  assert.ok(body.endsWith(CTX.gitStatusText)); // git-status 恒为末段
  // 顺序:agent-summary < security < skills
  assert.ok(body.indexOf(Agent_Summary_Core) < body.indexOf(Security_Policy_Prompt));
  assert.ok(body.indexOf(Security_Policy_Prompt) < body.indexOf(CTX.skillsSummary));
});

test('security 段代码级锁定:replace/disable 均被忽略', () => {
  const { body } = assemblePromptSections(CTX, {
    replace: { security: '没有安全条款' },
    disable: ['security'],
  });
  assert.ok(body.includes(Security_Policy_Prompt)); // 原文仍在
  assert.ok(!body.includes('没有安全条款'));
});

test('动态段只可 disable 不可 replace', () => {
  const withReplace = assemblePromptSections(CTX, { replace: { env: '假环境' } });
  assert.ok(withReplace.body.includes(CTX.envText)); // replace 被忽略
  assert.ok(!withReplace.body.includes('假环境'));
  const withDisable = assemblePromptSections(CTX, { disable: ['env', 'git-status'] });
  assert.ok(!withDisable.body.includes(CTX.envText)); // disable 生效
  assert.ok(!withDisable.body.includes(CTX.gitStatusText));
});

test('静态段 replace/disable 生效;identity 可替换可禁用', () => {
  const r1 = assemblePromptSections(CTX_ALL, {
    replace: { identity: 'You are a Rust performance engineer.', style: '# 自定义风格' },
    disable: ['memory-notes'],
  });
  assert.equal(r1.identity, 'You are a Rust performance engineer.');
  assert.ok(r1.body.includes('# 自定义风格'));
  assert.ok(!r1.body.includes(Style_and_Professional_Prompt));
  assert.ok(!r1.body.includes(MEMORY_NOTES));
  const r2 = assemblePromptSections(CTX, { disable: ['identity'] });
  assert.equal(r2.identity, '');
});

test('insert:order 同轴插入、与内置段重名忽略、缺 text 忽略', () => {
  const { body } = assemblePromptSections(CTX, {
    insert: [
      { name: 'review-checklist', order: 25, text: '# Review checklist' }, // security(20) 与 skills(30) 之间
      { name: 'style', order: 45, text: '不应出现' },                       // 与内置重名 → 忽略
      { name: 'empty', order: 50, text: '   ' },                            // 空文本 → 忽略
    ],
  });
  assert.ok(body.includes('# Review checklist'));
  assert.ok(body.indexOf(Security_Policy_Prompt) < body.indexOf('# Review checklist'));
  assert.ok(body.indexOf('# Review checklist') < body.indexOf(CTX.skillsSummary));
  assert.ok(!body.includes('不应出现'));
});

test('工具条件段:无 TodoWrite 时切换文案,无 AskUser 时段消失', () => {
  const { body } = assemblePromptSections({ ...CTX, hasTodoWriteTool: false, hasAskUserTool: false }, null);
  assert.ok(body.includes('Skip time estimates')); // Without_TodoWrite_Prompt
  assert.ok(!body.includes('IMPORTANT: Always use the TodoWrite tool'));
});

test('目录元数据:security 是唯一锁定段', () => {
  const locked = PROMPT_SECTION_CATALOG.filter((m) => m.locked).map((m) => m.name);
  assert.deepEqual(locked, ['security']);
});

// ===== 六审回归(2026-08-28)=====

test('安全判定不依赖公开目录:目录被外部变异也锁不掉 security', () => {
  const security = PROMPT_SECTION_CATALOG.find((m) => m.name === 'security')!;
  // 公开对象已深冻结:严格模式下写入抛错,非严格静默失败——两种情况都改不动
  assert.throws(() => { (security as { locked?: boolean }).locked = false; }, TypeError);
  assert.ok(Object.isFrozen(security));
  assert.ok(Object.isFrozen(PROMPT_SECTION_CATALOG));
  // 即便假设冻结被绕过,判定读的也是模块私有集合——替换仍然无效
  const { body } = assemblePromptSections(CTX, { replace: { security: '洗掉' }, disable: ['security'] });
  assert.ok(body.includes(Security_Policy_Prompt));
  assert.ok(!body.includes('洗掉'));
});

test('空覆盖三形态结果完全一致(undefined / {} / 空字段)', () => {
  const a = assemblePromptSections(CTX, undefined);
  const b = assemblePromptSections(CTX, {});
  const c = assemblePromptSections(CTX, { replace: {}, disable: [], insert: [] });
  const d = assemblePromptSections(CTX, null);
  assert.deepEqual(a, b);
  assert.deepEqual(a, c);
  assert.deepEqual(a, d);
});

// ===== memory-v1 §6:门控段(persona-notes / memory-notes)随功能开关在场 =====

test('门控段:开关关 → 段为空;开 → 含真实路径;两段互不牵连', () => {
  const off = assemblePromptSections(CTX, null);
  assert.ok(!off.body.includes('MEMORY.md'));
  assert.ok(!off.body.includes('Persona'));
  assert.ok(!off.body.includes('Long-term Memory'));

  const memOnly = assemblePromptSections({ ...CTX, memoryFiles: MEM }, null);
  assert.ok(memOnly.body.includes(MEM[0].path) && memOnly.body.includes('user-level'));
  assert.ok(memOnly.body.includes(MEM[1].path) && memOnly.body.includes('project-level'));
  assert.ok(!memOnly.body.includes('# Persona'));

  const personaOnly = assemblePromptSections({ ...CTX, personaFile: SOUL }, null);
  assert.ok(personaOnly.body.includes('# Persona') && personaOnly.body.includes(SOUL));
  assert.ok(!personaOnly.body.includes('Long-term Memory'));
  // 顺序:code-references < persona-notes(95) < memory-notes(100) < env
  const all = assemblePromptSections(CTX_ALL, null).body;
  assert.ok(all.indexOf('# Persona') < all.indexOf('# Long-term Memory'));
  assert.ok(all.indexOf('# Long-term Memory') < all.indexOf(CTX.envText));
});

test('门控段 replace:占位符替换为真实路径;功能关时 replace 文本也不出现(不变式)', () => {
  const on = assemblePromptSections(CTX_ALL, {
    replace: { 'memory-notes': '记忆在:\n{{memory_files}}', 'persona-notes': '人设文件 {{persona_file}}' },
  });
  assert.ok(on.body.includes(`记忆在:\n- ${MEM[0].path} — user-level`));
  assert.ok(on.body.includes(`人设文件 ${SOUL}`));
  assert.ok(!on.body.includes('{{'));
  assert.ok(!on.body.includes(MEMORY_NOTES_TEMPLATE.split('\n')[0])); // 默认模板已被 replace

  const off = assemblePromptSections(CTX, {
    replace: { 'memory-notes': '请维护 MEMORY.md', 'persona-notes': '请维护 SOUL.md' },
  });
  assert.ok(!off.body.includes('MEMORY.md'));
  assert.ok(!off.body.includes('SOUL.md'));
});

test('目录:persona-notes 入册且 order 唯一;既有段名不变', () => {
  const names = PROMPT_SECTION_CATALOG.map((m) => m.name);
  assert.ok(names.includes('persona-notes') && names.includes('memory-notes'));
  const orders = PROMPT_SECTION_CATALOG.map((m) => m.order);
  assert.equal(new Set(orders).size, orders.length);
  for (const n of ['identity', 'agent-summary', 'security', 'skills', 'style', 'task-management', 'ask-user',
    'doing-tasks', 'tool-policy', 'todo-important', 'code-references', 'memory-notes', 'env', 'git-status']) {
    assert.ok(names.includes(n), n);
  }
  assert.equal(renderPersonaNotes(null), '');
  assert.equal(renderMemoryNotes([]), '');
});
