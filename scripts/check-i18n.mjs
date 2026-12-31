#!/usr/bin/env node
/**
 * i18n 守卫(docs/i18n-v1.md §8 / M5):src/** 里不允许出现裸中文文案。
 * 用户可见文案必须走消息表(src/i18n/*.ts)+ t()/tr(),否则英文界面会漏出中文。
 *
 * 做法:用 TypeScript 编译器 API 解析成 AST,只检查字面量节点 —— 字符串、模板串各段、JSX 文本、正则。
 * 注释不是节点,天然不算;串里的 `//`、插值里的注释、JSX 文本里的 URL 都按语法处理,不靠正则猜。
 *
 * 白名单(必须显式):
 *   ① src/i18n/**            消息表本身,不扫
 *   ② 注释 / JSDoc            不是字面量
 *   ③ `// i18n-allow: <原因>`  真实的行尾注释(注释 trivia,不是串里的文本);同一行的字面量放行;没写原因即失败
 *   ④ test/**                 不扫(夹具与 zh-CN 断言合法)
 *   ⑤ logInfo( / logDebug(    真实调用(AST 祖先是 logInfo/logDebug 调用)的实参放行;串里写 "logInfo(" 不算
 *
 * 用法:node scripts/check-i18n.mjs [根目录]   有问题退出码 1。
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ts = createRequire(import.meta.url)('typescript');

const CJK_RE = /[⺀-⻿　-〿぀-ヿ㐀-䶿一-鿿豈-﫿＀-￯]/;
const ALLOW_RE = /^\/\/\s*i18n-allow(?::\s*(\S.*?)?)?\s*$/;
const LOG_CALLEES = new Set(['logInfo', 'logDebug']);
const EXT_RE = /\.(?:ts|tsx|mts|cts|js|mjs|cjs|jsx)$/;

const LITERAL_KINDS = new Set([
  ts.SyntaxKind.StringLiteral,
  ts.SyntaxKind.NoSubstitutionTemplateLiteral,
  ts.SyntaxKind.TemplateHead,
  ts.SyntaxKind.TemplateMiddle,
  ts.SyntaxKind.TemplateTail,
  ts.SyntaxKind.JsxText,
  ts.SyntaxKind.RegularExpressionLiteral,
]);

/** 字面量是否在 logInfo(...) / logDebug(...) 的实参里(允许 x.logInfo(...) 的形式) */
function insideLogCall(node) {
  for (let p = node.parent; p; p = p.parent) {
    if (!ts.isCallExpression(p)) continue;
    const callee = p.expression;
    const name = ts.isIdentifier(callee) ? callee.text
      : ts.isPropertyAccessExpression(callee) ? callee.name.text : '';
    if (LOG_CALLEES.has(name)) return true;
  }
  return false;
}

/**
 * 扫一份源码,返回问题列表 [{ line, kind: 'cjk' | 'allow-no-reason', text }]
 * @param {string} src
 * @param {string} [fileName] 决定 TS/TSX 语法;缺省按 .tsx 解析
 */
export function scanSource(src, fileName = 'input.tsx') {
  const sf = ts.createSourceFile(fileName, src, ts.ScriptTarget.Latest, /*setParentNodes*/ true,
    /\.(?:tsx|jsx)$/.test(fileName) ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const lineOf = (pos) => sf.getLineAndCharacterOfPosition(pos).line + 1;
  const lineText = (line) => {
    const start = sf.getPositionOfLineAndCharacter(line - 1, 0);
    const end = src.indexOf('\n', start);
    return src.slice(start, end < 0 ? undefined : end).trim();
  };

  // ① 收集真实注释:每个 token 的前导 / 尾随 trivia
  /** @type {Map<number, string|null>} line -> reason(null = 没写原因) */
  const allowLines = new Map();
  const seen = new Set();
  const noteComment = (r) => {
    if (seen.has(r.pos)) return;
    seen.add(r.pos);
    if (r.kind !== ts.SyntaxKind.SingleLineCommentTrivia) return;
    const m = ALLOW_RE.exec(src.slice(r.pos, r.end));
    if (m) allowLines.set(lineOf(r.pos), m[1] ?? null);
  };
  const collectComments = (node) => {
    for (const r of ts.getLeadingCommentRanges(src, node.getFullStart()) ?? []) noteComment(r);
    for (const r of ts.getTrailingCommentRanges(src, node.getEnd()) ?? []) noteComment(r);
    for (const c of node.getChildren(sf)) collectComments(c);
  };
  collectComments(sf);
  // 文件末尾的注释不是任何 token 的 trivia,单独补
  for (const r of ts.getLeadingCommentRanges(src, sf.endOfFileToken.getFullStart()) ?? []) noteComment(r);

  // ② 字面量节点含 CJK
  const hits = [];
  const visit = (node) => {
    if (LITERAL_KINDS.has(node.kind)) {
      const start = node.getStart(sf);
      const raw = src.slice(start, node.getEnd());
      const m = CJK_RE.exec(raw);
      if (m && !insideLogCall(node)) hits.push(lineOf(start + m.index));
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);

  const problems = [];
  for (const [line, reason] of allowLines) {
    if (reason === null) problems.push({ line, kind: 'allow-no-reason', text: lineText(line) });
  }
  for (const line of new Set(hits)) {
    if (allowLines.has(line)) continue;
    problems.push({ line, kind: 'cjk', text: lineText(line) });
  }
  return problems.sort((a, b) => a.line - b.line);
}

/** 递归列出待扫文件,排除 src/i18n/** */
export function listFiles(root) {
  const out = [];
  const srcDir = path.join(root, 'src');
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) { if (p !== path.join(srcDir, 'i18n')) walk(p); }
      else if (ent.isFile() && EXT_RE.test(ent.name)) out.push(p);
    }
  };
  if (fs.existsSync(srcDir)) walk(srcDir);
  return out.sort();
}

/** @returns {{ file: string, line: number, kind: string, text: string }[]} */
export function checkProject(root) {
  const found = [];
  for (const file of listFiles(root)) {
    for (const p of scanSource(fs.readFileSync(file, 'utf8'), file)) {
      found.push({ file: path.relative(root, file), ...p });
    }
  }
  return found;
}

function main() {
  const root = path.resolve(process.argv[2] ?? path.join(path.dirname(fileURLToPath(import.meta.url)), '..'));
  const found = checkProject(root);
  if (found.length === 0) {
    console.log('check-i18n: ok');
    return;
  }
  for (const f of found) {
    const why = f.kind === 'allow-no-reason'
      ? 'i18n-allow without a reason (write `// i18n-allow: <why>`)'
      : 'CJK text in source; move it to src/i18n/*.ts and render via t()/tr(), or mark `// i18n-allow: <why>`';
    console.error(`${f.file}:${f.line}: ${why}\n    ${f.text}`);
  }
  console.error(`check-i18n: ${found.length} problem(s)`);
  process.exit(1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
