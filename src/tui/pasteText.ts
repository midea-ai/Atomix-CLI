import { t } from '../i18n';
/**
 * 输入框粘贴文本处理（纯逻辑，供测试直接引用）。
 *
 * - 归一化：\r\n / \r → \n（终端粘贴把换行送成 \r），\t → 两空格（tab 会破坏
 *   ink 的宽度记账），剥离其余 C0 控制字符，去掉尾部空行。
 * - 折叠：超过 PASTE_COLLAPSE_CHARS 码点的粘贴不直接进输入行，而是插入占位符
 *   `[粘贴#N 12行]`，真实文本登记在模块级表里，提交时 expandPastes 展开。
 *   输入行因此保持短小，用户可以在占位符前后继续措辞。
 * - 占位符在输入行里只是普通文本：LineInput 对它做原子编辑（←/→ 整体跳过、
 *   退格/Delete 整体删除），被改残后不再展开，按字面提交。
 */

/** 超过该码点数的粘贴折叠为占位符 */
export const PASTE_COLLAPSE_CHARS = 200;

const PLACEHOLDER_RE = /\[(?:粘贴|paste)#\d+ [^[\]]*\]/g; // i18n-allow: 占位符按会话语言生成(cli.tui.pasteTag),两种都要识别
/** 图片占位符（images.ts capturePastedImage 生成），同样按原子 token 编辑 */
const IMAGE_PLACEHOLDER_RE = /\[image#\d+\]/g;

/** 占位符 → 真实文本（跨提交保留：占位符可能被编辑到后续输入里） */
const pastes = new Map<string, string>();
let pasteSeq = 0;

/** 粘贴文本归一化（终端 bracketed paste 与剪贴板读取共用） */
export function sanitizePastedText(raw: string): string {
  return (
    raw
      .replace(/\r\n?/g, '\n')
      .replace(/\t/g, '  ')
      // eslint-disable-next-line no-control-regex
      .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '')
      .replace(/\n+$/, '')
  );
}

/**
 * 超长粘贴登记为占位符并返回；未超长返回 null（调用方直接插入原文）。
 * 多行文本占位符标行数，单行标字数。
 */
export function collapsePaste(text: string): string | null {
  const chars = [...text];
  if (chars.length <= PASTE_COLLAPSE_CHARS) return null;
  const lines = text.split('\n').length;
  const placeholder = t('cli.tui.pasteTag', { seq: ++pasteSeq, size: lines > 1 ? t('cli.tui.pasteLines', { n: lines }) : t('cli.tui.pasteChars', { n: chars.length }) });
  pastes.set(placeholder, text);
  return placeholder;
}

/** 提交时把输入行里的粘贴占位符展开为真实文本（用后即焚；未登记/已改残的按字面保留） */
export function expandPastes(value: string): string {
  return value.replace(PLACEHOLDER_RE, (m) => {
    const text = pastes.get(m);
    if (text === undefined) return m;
    pastes.delete(m);
    return text;
  });
}

/** 是否为登记在案的粘贴占位符 */
export function isPastePlaceholder(token: string): boolean {
  return pastes.has(token);
}

/** 码点区间（end 开区间） */
export interface Span {
  start: number;
  end: number;
}

/** 输入行里应按整体编辑的 token 区间（已登记的粘贴占位符 + 图片占位符），按起点升序 */
export function atomicSpans(value: string): Span[] {
  const spans: Span[] = [];
  const collect = (re: RegExp, accept: (token: string) => boolean): void => {
    for (const m of value.matchAll(re)) {
      if (!accept(m[0])) continue;
      const start = [...value.slice(0, m.index)].length;
      spans.push({ start, end: start + [...m[0]].length });
    }
  };
  collect(PLACEHOLDER_RE, (t) => pastes.has(t));
  collect(IMAGE_PLACEHOLDER_RE, () => true);
  return spans.sort((a, b) => a.start - b.start);
}

/** 以 i 为终点的区间（光标在 token 之后：退格/← 整体处理） */
export function spanEndingAt(spans: Span[], i: number): Span | undefined {
  return spans.find((s) => s.end === i);
}

/** 以 i 为起点的区间（光标在 token 之前：Delete/→ 整体处理） */
export function spanStartingAt(spans: Span[], i: number): Span | undefined {
  return spans.find((s) => s.start === i);
}

/** 仅测试用：清空登记表 */
export function resetPastesForTest(): void {
  pastes.clear();
  pasteSeq = 0;
}
