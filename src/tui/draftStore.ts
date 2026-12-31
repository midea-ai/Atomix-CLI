/**
 * 输入框编辑状态的稳定持有者(docs/modality-extension-v1.md §0.6:M0 留用件;G1 的 `ui.draft` 写入点)。
 * App 层持有一份,LineInput 受控订阅:submitting / 交互卡期间输入框卸载再挂载,草稿不丢。
 * `origin` 标记这段文本来自谁(外部写入的草稿带来源名);输入框清空即清除。
 */

export interface DraftState {
  value: string;
  /** 码点下标 */
  cursor: number;
  origin: string | null;
}

export class DraftStore {
  private state: DraftState = { value: '', cursor: 0, origin: null };
  private readonly listeners = new Set<() => void>();

  get(): DraftState {
    return this.state;
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  /** 编辑写入(键盘路径):value 清空时 origin 一并清除,其余保留 */
  set(next: { value: string; cursor: number }): void {
    const origin = next.value === '' ? null : this.state.origin;
    if (next.value === this.state.value && next.cursor === this.state.cursor && origin === this.state.origin) return;
    this.state = { value: next.value, cursor: next.cursor, origin };
    this.emit();
  }

  clear(): void {
    this.set({ value: '', cursor: 0 });
  }

  /**
   * 扩展写入(input.draft):replace 只在输入框为空时成立(非空返回 null = busy);append 追加到末尾(自动补一个空格)。
   * 写入后 origin 置为 origin 参数,光标移到末尾。返回写入后的全文。
   */
  setDraft(text: string, mode: 'replace' | 'append', origin: string): string | null {
    const cur = this.state.value;
    let value: string;
    if (mode === 'replace') {
      if (cur !== '') return null;
      value = text;
    } else {
      value = cur === '' || /\s$/.test(cur) || /^\s/.test(text) ? cur + text : `${cur} ${text}`;
    }
    this.state = { value, cursor: [...value].length, origin: value === '' ? null : origin };
    this.emit();
    return value;
  }

  private emit(): void {
    for (const fn of this.listeners) fn();
  }
}
