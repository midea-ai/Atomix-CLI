import { test } from 'node:test';
import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

test('LineInput：分片粘贴、尾随字符及 Enter 按实际输入顺序提交', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'atomix-line-input-'));
  try {
    const outfile = join(dir, 'test.mjs');
    // 与 TUI 构建一致使用 ESM，Ink/Yoga 含顶层 await，不能经 tsx 的 CJS 路径加载。
    await build({
      entryPoints: [resolve('test/fixtures/lineInput.tsx')],
      outfile,
      bundle: true,
      platform: 'node',
      format: 'esm',
      external: ['sharp', '@vscode/ripgrep'],
      alias: { 'react-devtools-core': resolve('src/tui/devtools-stub.ts') },
      banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
    });
    execFileSync(process.execPath, [outfile], { timeout: 15000, stdio: 'pipe' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
