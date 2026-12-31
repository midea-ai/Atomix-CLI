import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
// docs/i18n-v1.md §8 / M5:裸中文 lint 守卫
// @ts-expect-error 纯 JS 脚本,无类型声明
import { scanSource, checkProject } from '../scripts/check-i18n.mjs';

const kinds = (src: string) => (scanSource(src) as { line: number; kind: string }[]).map((p) => `${p.line}:${p.kind}`);

test('check-i18n: 代码里的中文串被抓,注释放行', () => {
  const src = [
    "const a = '已保存';",            // 1 抓
    '// 注释里的中文不算',             // 2 放
    '/* 块注释 中文 */ const b = 1;',   // 3 放
    '/**',                              // 4
    ' * JSDoc 中文',                    // 5 放
    ' */',                              // 6
    'const c = `模板 ${x}`;',           // 7 抓
    'const d = "双引号 中文";',          // 8 抓
  ].join('\n');
  assert.deepEqual(kinds(src), ['1:cjk', '7:cjk', '8:cjk']);
});

test('check-i18n: 串里的 // 不算注释开头', () => {
  assert.deepEqual(kinds("const url = 'http://x'; ui.print('失败');"), ['1:cjk']);
  assert.deepEqual(kinds("const re = /\\/\\//; ui.print('失败');"), ['1:cjk']);
  assert.deepEqual(kinds("const s = '不是注释 // 也不是';"), ['1:cjk']);
});

test('check-i18n: 模板串 ${} 内嵌套串与花括号', () => {
  const src = 'const s = `a ${cond ? `b ${obj({ k: "v" })}` : \'c\'} 中文`;';
  assert.deepEqual(kinds(src), ['1:cjk']);
  const ok = 'const s = `a ${cond ? `b ${obj({ k: "v" })}` : \'c\'} d`; // 中文只在注释';
  assert.deepEqual(kinds(ok), []);
});

test('check-i18n: JSX 文本与正则里的中文同样被抓', () => {
  assert.deepEqual(kinds('<Text>处理中</Text>'), ['1:cjk']);
  assert.deepEqual(kinds('const re = /粘贴#\\d+/g;'), ['1:cjk']);
});

test('check-i18n: i18n-allow 带原因放行,无原因失败', () => {
  assert.deepEqual(kinds("const re = /粘贴#\\d+/g; // i18n-allow: 占位符两种语言都要识别"), []);
  assert.deepEqual(kinds("const re = /粘贴#\\d+/g; // i18n-allow"), ['1:allow-no-reason']);
  assert.deepEqual(kinds("const re = /粘贴#\\d+/g; // i18n-allow:   "), ['1:allow-no-reason']);
  assert.deepEqual(kinds('const s = [1, // i18n-allow: 标记在上一行不算\n  `中文 ${x}`];'), ['2:cjk']);
  assert.deepEqual(kinds('const o = {\n  a: /中文/, // i18n-allow: 对象属性行\n  b: 1,\n};'), []);
  assert.deepEqual(kinds('const o = {\n  a: /中文/, // i18n-allow: 最后一项\n};'), []);
});

test('check-i18n: JSX 文本里的 // 与插值里的注释按语法处理(评审 P2-1)', () => {
  assert.deepEqual(kinds('<Text>https://example.com 中文提示</Text>'), ['1:cjk']);
  assert.deepEqual(kinds('const s = `value: ${/* 中文注释 */ value}`;'), []);
  assert.deepEqual(kinds('const s = `a\n${x // 行尾中文注释\n}b`;'), []);
  assert.deepEqual(kinds('<Text>ok</Text>{/* 中文注释 */}'), []);
});

test('check-i18n: 白名单只认真实调用与真实注释,串内文本不触发(评审 P2-2)', () => {
  assert.deepEqual(kinds("const msg = 'logInfo(中文提示)';"), ['1:cjk']);
  assert.deepEqual(kinds("const msg = `x\n// i18n-allow: text 中文\ny`;"), ['2:cjk']);
  assert.deepEqual(kinds("const s = '// i18n-allow: 假的'; ui.print('中文');"), ['1:cjk']);
  assert.deepEqual(kinds("foo.logDebug(`跳过 ${x}`);"), []);
  assert.deepEqual(kinds("log('x', logInfo, '中文');"), ['1:cjk']);
});

test('check-i18n: logInfo / logDebug 行放行,logWarn 不放', () => {
  assert.deepEqual(kinds("logInfo('已加载 harness');"), []);
  assert.deepEqual(kinds("logDebug(`跳过 ${x}`);"), []);
  assert.deepEqual(kinds("logWarn('已加载 harness');"), ['1:cjk']);
});

test('check-i18n: 只扫 src/**,排除 src/i18n/** 与 test/**', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atomix-i18n-'));
  try {
    fs.mkdirSync(path.join(root, 'src/i18n'), { recursive: true });
    fs.mkdirSync(path.join(root, 'src/tui'), { recursive: true });
    fs.mkdirSync(path.join(root, 'test'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src/i18n/zh-CN.ts'), "export const zh = { a: '中文' };\n");
    fs.writeFileSync(path.join(root, 'test/x.test.ts'), "assert.equal(s, '中文');\n");
    fs.writeFileSync(path.join(root, 'src/ok.ts'), "export const a = t('cli.x'); // 中文注释\n");
    fs.writeFileSync(path.join(root, 'src/tui/bad.tsx'), "export const a = 1;\nexport const b = '漏网';\n");
    const found = checkProject(root) as { file: string; line: number; kind: string }[];
    assert.deepEqual(found.map((f) => `${f.file}:${f.line}:${f.kind}`), ['src/tui/bad.tsx:2:cjk']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('check-i18n: 本仓库 src/** 当前干净', () => {
  const root = path.join(__dirname, '..');
  const found = checkProject(root) as { file: string; line: number; text: string }[];
  assert.deepEqual(found, []);
});
