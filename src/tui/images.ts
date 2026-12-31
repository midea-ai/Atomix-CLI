/**
 * 图片/剪贴板输入支持（TUI，dev-plan §4 之外的增量能力）：
 * - Ctrl+V 粘贴图片：macOS 经 osascript、Windows 经 PowerShell 把剪贴板图片
 *   （PNG 表示）落盘临时文件，输入框插入 [图片#N] 占位符，提交时转 image block（文件留到退出）
 * - Ctrl+V 粘贴文件：Finder/资源管理器里 ⌘C 复制的文件，剪贴板是文件 URL；此时 macOS 附带的
 *   PNG 表示是**文件图标**（1024×1024 通用图标）而非内容，所以先读文件 URL：是图片就直接
 *   登记原路径为占位符（不拷贝、退出时不删），多选复制则多个占位符；不是图片回退为粘贴文本（路径）
 * - Ctrl+V 粘贴文本：剪贴板无图片时回退为读文本（pbpaste / Get-Clipboard /
 *   xclip），由输入框直接插入
 * - @路径 引用：图片扩展名的 @引用 转 image block，并把 token 改写为普通文本
 *   （避免 core 的文件引用管线把二进制当文本读，见 core fileReference.ts）
 * - 改写后的占位文本带绝对路径（`[图片: shot.png (/abs/shot.png)]`）：主代理模型无视觉时
 *   adapter 会把 image block 降级成 `[image: base64-data]`，只剩文本里的路径可交给视觉子代理去 Read
 *   （docs/vision-read-v1.md）。粘贴图片同理：发送后临时文件保留到进程退出，不再用后即焚
 *
 * 发送走 core.processUserInput 的多模态入参（text + image blocks）；
 * 图片规范化（大小校验/缩放/base64）复用 core 的 loadImageAsBlock。
 */
import { execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { promisify } from 'util';
import { AtomixCore, loadImageAsBlock } from 'atomix-core';
import { sanitizePastedText } from './pasteText';

const execFileP = promisify(execFile);

/** core.processUserInput 的入参类型（string | ContentBlockParam[]），不直接依赖 @anthropic-ai/sdk */
export type CoreUserInput = Parameters<AtomixCore['processUserInput']>[0];
type ContentBlocks = Exclude<CoreUserInput, string>;

const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp)$/i;

// ===== Ctrl+V 粘贴 =====

/** 占位符 → 图片路径（跨提交保留：占位符可能被编辑到后续输入里）；值可能是临时文件或用户原文件 */
const pastedImages = new Map<string, string>();
/** 由本进程落盘的临时文件（退出时清）；Finder 复制来的用户原文件不在其中 */
const ownedTempFiles = new Set<string>();
let pasteSeq = 0;
let housekeepingDone = false;

/** 一次性登记：退出时清未发送的临时文件；首次粘贴时清历史进程遗留（崩溃/未发送，>24h） */
function ensureHousekeeping(dir: string): void {
  if (housekeepingDone) return;
  housekeepingDone = true;
  process.on('exit', () => {
    for (const file of ownedTempFiles) {
      try {
        fs.unlinkSync(file);
      } catch {
        /* ignore */
      }
    }
  });
  try {
    const cutoff = Date.now() - 24 * 60 * 60 * 1000;
    for (const name of fs.readdirSync(dir)) {
      const p = path.join(dir, name);
      try {
        if (fs.statSync(p).mtimeMs < cutoff) fs.unlinkSync(p);
      } catch {
        /* ignore */
      }
    }
  } catch {
    /* ignore */
  }
}

/**
 * macOS/Windows：剪贴板里的文件 URL 列表（Finder / 资源管理器复制文件）。
 * 无文件、不支持的平台或读取失败返回 []。
 */
async function readClipboardFileUrls(): Promise<string[]> {
  try {
    if (process.platform === 'darwin') {
      // NSPasteboard 读 file URL（多选复制返回多个；`the clipboard as «class furl»` 只给第一个）
      const script = [
        'ObjC.import("AppKit");',
        'const pb = $.NSPasteboard.generalPasteboard;',
        'const opts = $.NSDictionary.dictionaryWithObjectForKey(true, "NSPasteboardURLReadingFileURLsOnlyKey");',
        'const urls = pb.readObjectsForClassesOptions($.NSArray.arrayWithObject($.NSURL.class), opts);',
        'const out = [];',
        'if (!urls.isNil()) for (let i = 0; i < urls.count; i++) out.push(ObjC.unwrap(urls.objectAtIndex(i).path));',
        'JSON.stringify(out);',
      ].join('\n');
      const { stdout } = await execFileP('osascript', ['-l', 'JavaScript', '-e', script]);
      const parsed: unknown = JSON.parse(stdout.trim() || '[]');
      return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string' && x.length > 0) : [];
    }
    if (process.platform === 'win32') {
      const script = [
        'Add-Type -AssemblyName System.Windows.Forms',
        '$files = [System.Windows.Forms.Clipboard]::GetFileDropList()',
        'if ($files -ne $null) { $files | ForEach-Object { $_ } }',
      ].join('; ');
      const { stdout } = await execFileP('powershell', ['-STA', '-NoProfile', '-Command', script]);
      return stdout
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l.length > 0);
    }
  } catch {
    /* 读不到当作无文件 */
  }
  return [];
}

/** macOS/Windows：把剪贴板图片以 PNG 落盘临时文件，返回路径；无图/不支持的平台返回 null */
async function readClipboardImage(seq: number): Promise<string | null> {
  if (process.platform !== 'darwin' && process.platform !== 'win32') return null;
  const dir = path.join(os.tmpdir(), 'atomix-paste');
  fs.mkdirSync(dir, { recursive: true });
  ensureHousekeeping(dir);
  const file = path.join(dir, `paste-${process.pid}-${seq}.png`);
  try {
    if (process.platform === 'darwin') {
      const script = [
        'set pngData to the clipboard as «class PNGf»',
        `set f to open for access POSIX file "${file}" with write permission`,
        'write pngData to f',
        'close access f',
      ].join('\n');
      await execFileP('osascript', ['-e', script]);
    } else {
      // 剪贴板 API 需要 STA 线程；无图时 GetImage() 返回 $null，不落盘
      const psFile = file.replace(/'/g, "''");
      const script = [
        'Add-Type -AssemblyName System.Windows.Forms',
        'Add-Type -AssemblyName System.Drawing',
        '$img = [System.Windows.Forms.Clipboard]::GetImage()',
        `if ($img -ne $null) { $img.Save('${psFile}', [System.Drawing.Imaging.ImageFormat]::Png) }`,
      ].join('; ');
      await execFileP('powershell', ['-STA', '-NoProfile', '-Command', script]);
    }
    if (fs.existsSync(file) && fs.statSync(file).size > 0) {
      ownedTempFiles.add(file);
      return file;
    }
  } catch {
    // 剪贴板中不是图片（转换失败）
  }
  try {
    fs.unlinkSync(file);
  } catch {
    /* 未创建 */
  }
  return null;
}

/**
 * 剪贴板文本（图片粘贴的回退）：darwin 用 pbpaste，win32 用 PowerShell，
 * linux 尽力 xclip / wl-paste。读不到或为空返回 null。
 * 控制字符清理见 pasteText.sanitizePastedText。
 */
export async function readClipboardText(): Promise<string | null> {
  let raw: string;
  try {
    if (process.platform === 'darwin') {
      raw = (await execFileP('pbpaste', [], { maxBuffer: 4 * 1024 * 1024 })).stdout;
    } else if (process.platform === 'win32') {
      raw = (
        await execFileP('powershell', ['-NoProfile', '-Command', 'Get-Clipboard -Raw'], { maxBuffer: 4 * 1024 * 1024 })
      ).stdout;
    } else {
      raw = await execFileP('xclip', ['-selection', 'clipboard', '-o'], { maxBuffer: 4 * 1024 * 1024 })
        .then((r) => r.stdout)
        .catch(async () => (await execFileP('wl-paste', ['--no-newline'], { maxBuffer: 4 * 1024 * 1024 })).stdout);
    }
  } catch {
    return null;
  }
  const text = sanitizePastedText(raw);
  return text || null;
}

/** 序号在入口锁定（贯穿临时文件名与占位符），并发粘贴不撞号 */
function registerPastedImage(file: string, seq = ++pasteSeq): string {
  const placeholder = `[image#${seq}]`; // 进模型上下文的占位:恒英文(i18n-v1 §1)
  pastedImages.set(placeholder, file);
  return placeholder;
}

/**
 * 复制的文件列表按剪贴板顺序拆成图片与其它文件（都只保留存在的路径）。
 * 导出仅供测试。
 */
export function splitPastedFiles(files: string[]): { images: string[]; others: string[] } {
  const existing = files.filter((f) => fs.existsSync(f));
  return {
    images: existing.filter((f) => IMAGE_EXT_RE.test(f)),
    others: existing.filter((f) => !IMAGE_EXT_RE.test(f)),
  };
}

/**
 * 读剪贴板图片并登记占位符；无图返回 null。多个占位符以空格连接。
 * 优先级：复制的图片文件（引用原路径）> 剪贴板位图（落盘临时文件）。
 * 图片文件与其它文件混合复制时，其它文件以路径原样插入（顺序保持），不能因为有图片就丢掉。
 * 剪贴板是文件但都不是图片时返回 null，交给调用方回退为粘贴文本（即路径）。
 */
export async function capturePastedImage(): Promise<string | null> {
  const files = await readClipboardFileUrls();
  if (files.length > 0) {
    const { images, others } = splitPastedFiles(files);
    if (images.length === 0) return null;
    const imageSet = new Set(images);
    const kept = new Set([...images, ...others]);
    return files
      .filter((f) => kept.has(f))
      .map((f) => (imageSet.has(f) ? registerPastedImage(f) : f))
      .join(' ');
  }
  const seq = ++pasteSeq;
  const file = await readClipboardImage(seq);
  if (!file) return null;
  return registerPastedImage(file, seq);
}

// ===== 提交时组装多模态输入 =====

function resolveImagePath(ref: string, cwd: string): string {
  const expanded = ref.startsWith('~/') ? path.join(os.homedir(), ref.slice(2)) : ref;
  return path.isAbsolute(expanded) ? expanded : path.resolve(cwd, expanded);
}

/**
 * 把输入文本组装为 processUserInput 入参：
 * 无图片时原样返回字符串；有图片时返回 [text block, ...image blocks]，
 * 文本中的 @图片引用 改写为 [图片: 文件名]（防 core 二次读取），粘贴占位符保留原样。
 * 图片加载失败抛 ImageLoadError（调用方提示后中止发送）。
 */
export async function buildUserInput(
  text: string,
  cwd: string,
): Promise<{ input: CoreUserInput; display: string }> {
  const sources: string[] = [];
  let rewritten = text;

  // 粘贴占位符：改写为带路径的文本（新文本不再匹配原占位符，后续输入不会误重附）；
  // 临时文件保留到退出（exit 钩子统一清），无视觉主代理才能把路径转给视觉子代理
  for (const [placeholder, file] of pastedImages) {
    if (rewritten.includes(placeholder)) {
      sources.push(file);
      rewritten = rewritten.split(placeholder).join(`${placeholder.slice(0, -1)}: ${file}]`);
    }
  }

  // @图片路径 引用（正则与 core fileReference.ts 一致）
  for (const match of [...text.matchAll(/(?<=^|\s)@([^\s]+)/g)]) {
    const ref = match[1];
    if (!IMAGE_EXT_RE.test(ref)) continue;
    const abs = resolveImagePath(ref, cwd);
    if (!fs.existsSync(abs)) continue; // 不存在的留给 core 报"文件未找到"
    sources.push(abs);
    rewritten = rewritten.replace(match[0], `[image: ${path.basename(abs)} (${abs})]`);
  }

  if (sources.length === 0) return { input: text, display: text };

  const blocks: ContentBlocks = [
    { type: 'text', text: rewritten },
    ...(await Promise.all(sources.map((src) => loadImageAsBlock(src)))),
  ];
  return { input: blocks, display: rewritten };
}
