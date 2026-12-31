/**
 * commandTable.test.ts — M3 cli 附带重构(docs/i18n-v1.md §7)
 *
 *   1. COMMANDS 表:补全表含别名;处理中可执行集合从表生成;help 按界面过滤(/glyphs 只在 TUI)
 *   2. help 从表生成且按显示宽度对齐:说明列起点一致(中文 usage 列占两列宽也不歪);en-US 全英文
 *   3. usageLine:前缀 + 签名按语言;带占位;显式 locale 绑定优先于进程默认
 *   4. padDisplay / alignColumns:CJK 按两列算
 *   5. paintNotice:按 tone 着色,不再嗅 ⚠
 *
 * 用法:npx tsx --import ./test/setup.ts --test test/commandTable.test.ts
 */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { COMMANDS, BUILTIN_COMMANDS, SAFE_WHILE_PROCESSING, commandHelpLines, usageLine, commandDesc, expandSlashInput, loadSlashCommands, commandCollisionReporter } from '../src/slashCommands';
import type { AtomixCore } from 'atomix-core';
import { displayWidth, padDisplay, alignColumns } from '../src/textWidth';
import { paintNotice } from '../src/ui';

test('custom commands shadowed by built-ins warn once, including collisions introduced by plugin refresh', async () => {
  let names = ['btw', 'diverge', 'btw', 'btw-help'];
  const core = { getCustomCommands: async () => names.map(name => ({ name })) } as unknown as AtomixCore;
  const warnings: string[] = [];
  const report = commandCollisionReporter(command => warnings.push(command));
  const commands = await loadSlashCommands(core, report);
  assert.deepEqual(warnings, ['/btw', '/diverge']);
  assert.equal(commands.filter(command => command === '/btw').length, 1);
  assert.ok(commands.includes('/btw-help'));
  assert.deepEqual(expandSlashInput(commands, '/btw question'), { input: '/btw question' });
  await loadSlashCommands(core, report);
  assert.equal(warnings.length, 2);
  names = ['btw-help'];
  await loadSlashCommands(core, report);
  names = ['diverge'];
  await loadSlashCommands(core, report);
  assert.deepEqual(warnings, ['/btw', '/diverge', '/diverge']);
  for (const locale of ['en-US', 'zh-CN'] as const) {
    assert.match(cliI18n.forLocale(locale)('cli.command.customShadowed', { cmd: '/btw' }), /\/btw/);
  }
});
import { cliI18n } from '../src/i18n';

const CJK = /[一-龥]/;
const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, '');

test('COMMANDS 表:补全含别名;安全集合从表生成;help 按界面过滤', () => {
  assert.ok(BUILTIN_COMMANDS.includes('/exit') && BUILTIN_COMMANDS.includes('/quit') && BUILTIN_COMMANDS.includes('/q'));
  assert.ok(BUILTIN_COMMANDS.includes('/clear') && BUILTIN_COMMANDS.includes('/compact'));
  assert.equal(new Set(BUILTIN_COMMANDS).size, BUILTIN_COMMANDS.length, '无重复');
  for (const n of ['/help', '/status', '/tools', '/thinking', '/permissions', '/theme', '/glyphs', '/lang', '/exit', '/quit', '/q']) assert.ok(SAFE_WHILE_PROCESSING.has(n), n);
  for (const n of ['/model', '/resume', '/clear', '/harness']) assert.ok(!SAFE_WHILE_PROCESSING.has(n), n);
  const repl = commandHelpLines('repl').join('\n');
  const tui = commandHelpLines('tui').join('\n');
  assert.doesNotMatch(repl, /\/glyphs/);
  assert.match(tui, /\/glyphs \[auto\|fancy\|ascii\]/);
  assert.equal(commandHelpLines('tui').length, COMMANDS.length);
  assert.equal(commandDesc('/model', cliI18n.forLocale('en-US')), 'Model configuration (list | add | use | quick | temp | vision | del)');
});

test('help 按显示宽度对齐;en-US 全英文且与 zh-CN 行数一致', () => {
  const zh = commandHelpLines('repl', 'zh-CN');
  const en = commandHelpLines('repl', 'en-US');
  assert.equal(zh.length, en.length);
  assert.match(zh.join('\n'), CJK);
  assert.doesNotMatch(en.join('\n'), CJK);
  // 说明列起点:usage 列宽 + 2 空格,所有行相同(按显示宽度而非字符数)
  const descStart = (lines: string[]) => lines.map((l) => {
    const m = /^(\S.*?\S)( {2,})(\S.*)$/.exec(l)!;
    return displayWidth(m[1] + m[2]);
  });
  for (const lines of [zh, en]) {
    const starts = descStart(lines);
    assert.equal(new Set(starts).size, 1, JSON.stringify(starts));
  }
  // zh 的 `/permissions [模式]` 含 CJK:按字符数对齐会比其他行短 2 列
  const perm = zh.find((l) => l.startsWith('/permissions'))!;
  assert.match(perm, /^\/permissions \[模式\] {2,}权限模式/);
});

test('usageLine:前缀与签名按语言;占位插值;显式 locale 优先于进程默认(zh-CN)', () => {
  assert.equal(usageLine('cli.usage.agents.disable'), '用法:/agents disable <名称>');
  assert.equal(usageLine('cli.usage.agents.disable', 'en-US'), 'Usage: /agents disable <name>');
  assert.equal(usageLine('cli.usage.harness.sub', { getLocale: () => 'en-US' as const }, { sub: 'diff' }), 'Usage: /harness diff <name>');
  assert.equal(usageLine('cli.usage.memory.show', { locale: 'zh-CN' as const }, { scopes: 'a|b' }), '用法:/memory show <a|b>');
});

test('displayWidth / padDisplay / alignColumns:CJK 两列,ANSI 不计', () => {
  assert.equal(displayWidth('模型'), 4);
  assert.equal(displayWidth('\x1b[33m模型\x1b[0m'), 4);
  assert.equal(padDisplay('模型', 7), '模型   ');
  assert.equal(padDisplay('defer', 7), 'defer  ');
  assert.equal(padDisplay('超过宽度了', 4), '超过宽度了');
  assert.deepEqual(alignColumns([['模型', 'a'], ['skill', 'b'], ['x', '']]), ['模型   a', 'skill  b', 'x']);
});

test('paintNotice:按 tone 整块着色,文本原样(含 ⚠);字符串视为 info', () => {
  const warn = paintNotice({ text: 'l1\n  ⚠ l2', tone: 'warn' });
  assert.ok(warn.startsWith('\x1b[33m'), '黄色');
  assert.equal(stripAnsi(warn), '  l1\n  ⚠ l2');
  assert.ok(paintNotice({ text: 'x', tone: 'error' }).startsWith('\x1b[31m'));
  assert.ok(paintNotice({ text: 'x', tone: 'success' }).startsWith('\x1b[32m'));
  assert.ok(paintNotice('⚠ still gray').startsWith('\x1b[90m'), '纯文本不因含 ⚠ 变色');
  assert.equal(stripAnsi(paintNotice('x', '')), 'x');
});

test('expandSlashInput 两级解析:程序命令(extra)不改变内建 / 自定义命令的缩写(评审 P2)', () => {
  const base = ['/status', '/help'];
  const extra = ['/stop', '/v'];
  assert.deepEqual(expandSlashInput(base, '/st', extra), { input: '/status' }); // 有 /stop 也不歧义
  assert.deepEqual(expandSlashInput(base, '/sto', extra), { input: '/stop' }); // base 无匹配才看 extra
  assert.deepEqual(expandSlashInput(base, '/stop now', extra), { input: '/stop now' });
  assert.deepEqual(expandSlashInput(base, '/v on', extra), { input: '/v on' });
  assert.deepEqual(expandSlashInput(base, '/st', ['/stop', '/step']), { input: '/status' });
  assert.deepEqual(expandSlashInput(base, '/x', extra), { input: '/x' }); // 两级都无
  assert.deepEqual(expandSlashInput(base, '/s', ['/step']), { input: '/status' }); // 原本唯一,仍唯一
});
