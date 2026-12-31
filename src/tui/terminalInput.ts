import { PassThrough } from 'node:stream';
import { emitKeypressEvents, type Key as ReadlineKey } from 'node:readline';
import type { Key } from 'ink';

const BP_START = '\u001b[200~';
const BP_END = '\u001b[201~';
const SETTLE_MS = 30;
const CHUNK_MIN = 256;

export type TerminalInput = { kind: 'paste'; text: string } | { kind: 'key'; input: string; key: Key };

/** 原始输入先拆粘贴，再用 Node 解析按键；回调顺序就是用户的输入顺序。 */
export function createTerminalInput(emit: (event: TerminalInput) => void) {
  let bracketed: string | null = null;
  let fallback = '';
  let prefix = '';
  let timer: ReturnType<typeof setTimeout> | undefined;
  const keys = new PassThrough();
  emitKeypressEvents(keys);
  const onKey = (input: string | undefined, key: ReadlineKey): void => {
    emit({
      kind: 'key',
      input: key.ctrl ? key.name ?? '' : input ?? '',
      key: {
        upArrow: key.name === 'up',
        downArrow: key.name === 'down',
        leftArrow: key.name === 'left',
        rightArrow: key.name === 'right',
        pageUp: key.name === 'pageup',
        pageDown: key.name === 'pagedown',
        return: key.name === 'return' || key.name === 'enter',
        escape: key.name === 'escape',
        tab: key.name === 'tab',
        backspace: key.name === 'backspace',
        delete: key.name === 'delete',
        ctrl: !!key.ctrl,
        shift: !!key.shift,
        meta: !!key.meta,
      },
    });
  };
  keys.on('keypress', onKey);
  const flush = (): void => {
    if (!fallback) return;
    emit({ kind: 'paste', text: fallback });
    fallback = '';
  };
  const ordinary = (data: string, asKeys = false): void => {
    if (!data) return;
    if (data === '\u001b') {
      // 粘贴前缀等待结束后，独立 Esc 不再进入 readline 的 500ms Meta 等待。
      flush();
      onKey('', { name: 'escape', sequence: data });
      return;
    }
    if (asKeys) {
      flush();
      keys.write(data);
      return;
    }
    // 已开始合并时，单字符尾片也必须入缓冲。独立控制键先冲刷文本再处理。
    const singleControl = data.length === 1 && /[\x00-\x1f\x7f]/.test(data);
    if (!data.startsWith('\u001b') && !singleControl && (fallback || [...data].length >= CHUNK_MIN)) {
      fallback += data;
    } else {
      flush();
      if ([...data].length > 1 && !data.startsWith('\u001b')) emit({ kind: 'paste', text: data });
      else keys.write(data);
    }
  };
  const write = (chunk: string): void => {
    clearTimeout(timer);
    let data = prefix + chunk;
    let afterBracket = false;
    prefix = '';
    while (data) {
      if (bracketed !== null) {
        const searchFrom = Math.max(0, bracketed.length - BP_END.length + 1);
        bracketed += data;
        const end = bracketed.indexOf(BP_END, searchFrom);
        if (end < 0) return;
        emit({ kind: 'paste', text: bracketed.slice(0, end) });
        data = bracketed.slice(end + BP_END.length);
        bracketed = null;
        afterBracket = true;
        continue;
      }
      const start = data.indexOf(BP_START);
      if (start >= 0) {
        ordinary(data.slice(0, start), afterBracket);
        flush();
        bracketed = '';
        data = data.slice(start + BP_START.length);
        continue;
      }
      // 起始标记也可能跨片；短暂保留匹配的后缀，单独 Esc 超时后仍作为按键。
      for (let n = Math.min(data.length, BP_START.length - 1); n > 0; n--) {
        if (data.endsWith(BP_START.slice(0, n))) {
          prefix = data.slice(-n);
          data = data.slice(0, -n);
          break;
        }
      }
      ordinary(data, afterBracket);
      break;
    }
    if (prefix || fallback) {
      timer = setTimeout(() => {
        const pending = prefix;
        prefix = '';
        ordinary(pending);
        flush();
      }, SETTLE_MS);
    }
  };
  return {
    write,
    dispose(): void {
      clearTimeout(timer);
      keys.removeAllListeners('keypress');
      keys.destroy();
    },
  };
}
