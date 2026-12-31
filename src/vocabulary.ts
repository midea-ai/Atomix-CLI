/**
 * 项目词表(docs/modality-extension-v1.md §0.3a 整理提示词用):cwd 顶层名 + 近 50 次提交涉及的文件名 + harness 名,
 * 启动时采集一次,给 quick 整理纠正同音 / 识别错误。
 */
import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', '.git', 'target', 'vendor']);

export async function collectVocabulary(cwd: string, harnessName?: string | null): Promise<string[]> {
  const out = new Set<string>();
  if (harnessName && harnessName !== 'base') out.add(harnessName);
  try {
    for (const entry of fs.readdirSync(cwd, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue;
      out.add(entry.name);
    }
  } catch {
    // cwd 不可读
  }
  const gitNames = await new Promise<string[]>((resolve) => {
    execFile('git', ['-C', cwd, 'log', '--name-only', '--pretty=format:', '-n', '50'], { timeout: 3000, maxBuffer: 1 << 20 }, (err, stdout) => {
      if (err) return resolve([]);
      resolve(String(stdout).split('\n').map((l) => l.trim()).filter(Boolean).map((l) => path.basename(l)));
    });
  });
  for (const n of gitNames) {
    if (out.size >= 200) break;
    out.add(n);
  }
  return [...out];
}
