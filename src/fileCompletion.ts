/**
 * @文件引用 的路径补全。
 *
 * 供两处使用：TUI LineInput 的光标感知候选菜单，与 readline REPL 的 Tab completer。
 * token 判定与 core fileReference.ts 的引用正则一致：@ 前必须是行首或空白，
 * 保证"补全能看见的"与"提交后 core 能解析的"是同一批 token。
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/** 候选上限（超出的靠继续输入过滤，UI 侧另有展示条数限制） */
const CANDIDATE_MAX = 50;

export interface PathCandidate {
  /** 写回输入的路径（相对/绝对前缀保留用户写法，~/ 展开为绝对路径，目录带尾 /） */
  insert: string;
  isDir: boolean;
}

/** @ 后的部分路径（如 "src/re" / "~/Doc" / "/usr/lo"）→ 所在目录的绝对路径 */
function resolveDir(dirPart: string, cwd: string): string {
  if (dirPart === '') return cwd;
  const expanded = dirPart.startsWith('~/') ? path.join(os.homedir(), dirPart.slice(2)) : dirPart;
  return path.isAbsolute(expanded) ? expanded : path.resolve(cwd, expanded);
}

/** 目录判定：符号链接按指向目标算（指向目录的链接补全后应可继续下钻） */
function entryIsDir(e: fs.Dirent, dirAbs: string): boolean {
  if (e.isDirectory()) return true;
  if (!e.isSymbolicLink()) return false;
  try {
    return fs.statSync(path.join(dirAbs, e.name)).isDirectory();
  } catch {
    return false; // 悬空链接
  }
}

/**
 * 对 @后的部分路径列出候选：目录部分定位目录，基名部分做前缀过滤。
 * 隐藏文件仅在基名以 . 起头时列出；目录优先、同类按字典序。
 * 含空白的文件名不给候选：core 的引用正则 @([^\s]+) 到空白即止，补出来也解析不了。
 * ~/ 前缀写回展开后的绝对路径：core 的普通文件引用只对相对路径 resolve(cwd)，
 * @~/... 会被错误解析成 <cwd>/~/...（图片引用自行展开 ~ 不受影响，此处统一写绝对路径）。
 * 目录不存在/无权限时返回空（不报错，输入过程中的半截路径很常见）。
 */
export function completeFilePaths(prefix: string, cwd: string): PathCandidate[] {
  const slash = prefix.lastIndexOf('/');
  const dirPart = slash >= 0 ? prefix.slice(0, slash + 1) : ''; // 含尾 /，拼回 insert
  const basePart = slash >= 0 ? prefix.slice(slash + 1) : prefix;
  const dirAbs = resolveDir(dirPart, cwd);
  const insertDir = dirPart.startsWith('~/') ? dirAbs.replace(/\/?$/, '/') : dirPart;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dirAbs, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter(
      (e) =>
        e.name.startsWith(basePart) &&
        (basePart.startsWith('.') || !e.name.startsWith('.')) &&
        !/\s/.test(e.name),
    )
    .map((e) => ({ name: e.name, isDir: entryIsDir(e, dirAbs) }))
    .sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.name.localeCompare(b.name))
    .slice(0, CANDIDATE_MAX)
    .map(({ name, isDir }) => ({ insert: insertDir + name + (isDir ? '/' : ''), isDir }));
}

export interface AtToken {
  /** '@' 的码点下标 */
  start: number;
  /** token 结束（不含）：下一空白或行尾 */
  end: number;
  /** @ 之后到光标处的部分路径（补全匹配用） */
  prefix: string;
}

/**
 * 光标所在的 @token（chars 为码点数组，cursor 为码点下标）。
 * token = 以 @ 起头的空白分隔词，@ 前必须是行首或空白（排除 email 等词中 @）；
 * 光标须落在 @ 之后（含 token 尾部紧邻处），否则返回 null。
 */
export function findAtToken(chars: string[], cursor: number): AtToken | null {
  let start = cursor;
  while (start > 0 && !/\s/.test(chars[start - 1])) start--;
  if (chars[start] !== '@' || cursor <= start) return null;
  let end = cursor;
  while (end < chars.length && !/\s/.test(chars[end])) end++;
  return { start, end, prefix: chars.slice(start + 1, cursor).join('') };
}
