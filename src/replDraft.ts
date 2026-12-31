import type { Interface } from 'node:readline';

export interface ReplDraft { value: string; cursor: number }

/** readline indexes UTF-16; shared drafts index Unicode code points. */
export function captureReplDraft(rl: Interface): ReplDraft {
  return { value: rl.line, cursor: [...rl.line.slice(0, rl.cursor)].length };
}

export function restoreReplDraft(rl: Interface, draft: ReplDraft): void {
  const value = draft.value.replace(/[\r\n]/g, ' ');
  if (!value) return;
  rl.write(value);
  rl.write(null, { ctrl: true, name: 'a' });
  const cursor = Math.max(0, Math.min([...value].length, draft.cursor));
  for (let i = 0; i < cursor; i++) rl.write(null, { name: 'right' });
}

/** readline emits one answer per physical line, even inside a bracketed paste.
 * Keep asking until Enter outside the paste submits the complete input. */
export function questionWithPaste(
  rl: Interface, prompt: string, signal: AbortSignal, pasting: () => boolean, submit: (text: string) => void,
): void {
  const lines: string[] = [];
  const receive = (line: string): void => {
    lines.push(line);
    if (pasting()) rl.question('', { signal }, receive);
    else submit(lines.join('\n'));
  };
  rl.question(prompt, { signal }, receive);
}
