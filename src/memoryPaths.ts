/**
 * 记忆 / 人设文件的物理路径（docs/memory-v1.md §3）——三条路径的唯一出处。
 *
 * 独立于 paths.ts：本模块引用 atomix-core（复用 history 的 slug 算法），而 paths.ts 被
 * bootstrap.ts 在任何 core 模块加载前引入，不能带 core 依赖。
 */
import * as fs from 'fs';
import * as path from 'path';
import { projectPathToDirName } from 'atomix-core';
import { getAtomixRoot } from './paths';

export interface MemoryPaths {
  /** realpath 后的 atomix 根目录 */
  root: string;
  /** 项目 slug（与 history/<slug> 同键） */
  slug: string;
  /** ~/.atomix/SOUL.md */
  soul: string;
  /** ~/.atomix/MEMORY.md */
  globalMemory: string;
  /** ~/.atomix/projects/<slug>/ */
  projectDir: string;
  /** ~/.atomix/projects/<slug>/MEMORY.md */
  projectMemory: string;
}

/**
 * - 根目录先取 realpath：core 的 agent-owned 文件校验对声明路径的任一 symlink 祖先
 *   fail closed（§7），若用户 home 或 ATOMIX_ROOT 本身是 symlink（macOS 的 /var → /private/var
 *   即是），不 realpath 就会让"模型写记忆不弹卡"的口子整体失效。
 * - `<slug>` 复用 history 的 `projectPathToDirName(cwd)`，`projects/<slug>/` 与
 *   `history/<slug>/` 一一对应。cwd 必须与传给 core `workingDir` 的字符串一致。
 */
export function getMemoryPaths(cwd: string): MemoryPaths {
  const root = realpathOrSelf(getAtomixRoot());
  const slug = projectPathToDirName(cwd);
  const projectDir = path.join(root, 'projects', slug);
  return {
    root,
    slug,
    soul: path.join(root, 'SOUL.md'),
    globalMemory: path.join(root, 'MEMORY.md'),
    projectDir,
    projectMemory: path.join(projectDir, 'MEMORY.md'),
  };
}

function realpathOrSelf(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return p; // 根目录尚不存在（bootstrap 之前 / 测试夹具）：退回原路径
  }
}
