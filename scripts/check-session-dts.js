#!/usr/bin/env node
/**
 * 构建门:dist/session.d.ts 必须自包含(docs/session-api-v1.md §6)。
 * 消费方装不到 atomix-core(未发布 fork)与 @anthropic-ai/sdk,d.ts 里一旦出现对它们的 import,
 * `import { openSession } from 'atomix-cli/session'` 的类型就会解析失败。dts-bundle-generator 把
 * atomix-core 当外部包处理,只要公开类型面(src/sessionTypes.ts)不引它就不会出现;这里兜底校验。
 */
const fs = require('fs');
const path = require('path');

const file = path.join(__dirname, '..', 'dist', 'session.d.ts');
const text = fs.readFileSync(file, 'utf8');
// 只查 import 语句(注释里提到包名无害)
const banned = [/from\s+['"]atomix-core/, /import\(\s*['"]atomix-core/, /from\s+['"]@anthropic-ai\/sdk/, /import\(\s*['"]@anthropic-ai\/sdk/, /from\s+['"]\.\.?\//];
const hits = banned.filter((re) => re.test(text));
if (hits.length) {
  console.error(`dist/session.d.ts 不自包含,含外部/相对 import:${hits.map(String).join(' ')}`);
  process.exit(1);
}
const mustExport = ['openSession', 'createSessionCore', 'startSession', 'attachStreamEvents', 'listSessions', 'listHarnesses'];
const missing = mustExport.filter((n) => !new RegExp(`export declare const ${n}\\b`).test(text));
if (missing.length) {
  console.error(`dist/session.d.ts 缺少导出:${missing.join(', ')}`);
  process.exit(1);
}
console.log(`session.d.ts ok（${text.split('\n').length} 行，自包含）`);
