/**
 * 多行文本输入（自实现，避免 ink-text-input 版本耦合）：
 * ←/→ 移动光标、任意位置插入/删除；Delete 前向删除；Ctrl+A/E 跳逻辑行首/行尾；Enter 提交。
 * ↑/↓：内容有多个物理行时先在行间移动；光标已在首行按 ↑ / 末行按 ↓ 才进入历史导航，
 *   进入前保留当前草稿（↓ 翻回最新之后恢复草稿，不会丢已输入内容）。
 * 粘贴：开启终端 bracketed paste，Cmd/Ctrl+V 直接粘贴的分片在此合并；Ctrl+V 走 onPaste
 *   （优先剪贴板图片）。超过 PASTE_COLLAPSE_CHARS 的粘贴折叠为 [粘贴#N …] 占位符，
 *   提交时展开（见 pasteText.ts）；占位符按整体 token 编辑。
 * 输入 /xx 时显示 slash 命令候选菜单：Tab 补全高亮项，↑/↓ 在菜单内选择（此时不走历史），Enter 执行选中项。
 * 光标落在 @token 内时显示文件路径候选菜单：Tab 补全高亮项，↑/↓ 选择后 Enter 上屏（补进输入行，不提交）。
 * 编辑按 Unicode 码点进行，避免拆坏代理对（emoji 等）。
 * 显示层只渲染光标附近至多 inputRows 个物理行（防止输入区把动态帧撑过视口），真实文本不受影响。
 */
import { useEffect, useRef, useState } from 'react';
import { Box, Text, useStdin, useStdout, type Key } from 'ink';
import { theme } from '../../theme';
import { G } from '../glyphs';
import { estimateWidth } from '../preview';
import { menuCapturesArrows } from '../menuPolicy';
import { findAtToken, type PathCandidate } from '../../fileCompletion';
import { atomicSpans, collapsePaste, expandPastes, sanitizePastedText, spanEndingAt, spanStartingAt } from '../pasteText';
import { createTerminalInput, type TerminalInput } from '../terminalInput';
import { layoutRows, rowOfCursor, moveVertical, lineStart, lineEnd, scrollTop, segmentRow } from '../inputLayout';
import { DraftStore } from '../draftStore';
import { t } from '../../i18n';

/** 候选菜单最多展示条数 */
const MENU_MAX = 8;

const BP_ENABLE = '\u001B[?2004h';
const BP_DISABLE = '\u001B[?2004l';

interface Props {
  prompt?: string;
  placeholder?: string;
  history?: string[]; // 最近的在前
  color?: string;
  /** meta.origin:草稿来源标记(DraftStore.origin;'extension:<name>' 表示由扩展写入) */
  onSubmit: (value: string, meta: { origin: string | null }) => void;
  /**
   * 编辑状态的外部持有者(App 层;卸载不丢、扩展可写)。不传则组件内部自持,行为与从前一致。
   */
  store?: DraftStore;
  /** 每处理一个按键 / 粘贴事件回调一次(只报"有动作",不带内容;扩展 input.activity 用) */
  onActivity?: () => void;
  /**
   * Ctrl+V：返回要插入的内容，null = 剪贴板无可用内容。
   * pad = true 时（图片占位符）在两侧按需补空格与已有文本隔开；文本粘贴走折叠/直接插入。
   */
  onPaste?: () => Promise<{ insert: string; pad: boolean } | null>;
  /** slash 命令全集（含 /）。提供后启用输入中的候选菜单与 Tab 补全 */
  commands?: string[];
  /** @文件引用的路径补全（入参为 @ 后的部分路径）。提供后启用 @token 候选菜单 */
  completePaths?: (prefix: string) => PathCandidate[];
  /** 输入为空、无候选菜单时按 Tab 填入的文本(下一步建议);只填入不提交 */
  tabFill?: string;
  /** Parent frame budget, including the optional scroll hint. */
  maxRows?: number;
  /** The surrounding panel owns arrow navigation instead of the editor/history. */
  panelArrows?: boolean;
}

interface EditState {
  value: string;
  cursor: number; // 码点下标，0..len
}

/** 在 cursor 处插入文本；pad 时两侧按需补空格与已有文本隔开 */
function insertAt({ value, cursor }: EditState, text: string, pad: boolean): EditState {
  const chars = [...value];
  let insert = text;
  if (pad) {
    const spaceBefore = cursor > 0 && chars[cursor - 1] !== ' ' ? ' ' : '';
    const spaceAfter = chars[cursor] === ' ' || chars[cursor] === '\n' ? '' : ' ';
    insert = spaceBefore + text + spaceAfter;
  }
  const ins = [...insert];
  chars.splice(cursor, 0, ...ins);
  return { value: chars.join(''), cursor: cursor + ins.length };
}

export function LineInput({ prompt = G.prompt, placeholder = '', history = [], color = theme.accent, onSubmit, onPaste, commands = [], completePaths, store, onActivity, tabFill, maxRows, panelArrows = false }: Props) {
  // 受控:编辑状态放在 DraftStore(App 层持有,卸载不丢);未传 store 时自持一份,语义不变
  const ownStore = useRef<DraftStore | null>(null);
  if (!store && !ownStore.current) ownStore.current = new DraftStore();
  const draft = store ?? ownStore.current!;
  const [state, setLocal] = useState<EditState>(() => ({ value: draft.get().value, cursor: draft.get().cursor }));
  useEffect(() => {
    const sync = (): void => {
      const d = draft.get();
      setLocal((s) => (s.value === d.value && s.cursor === d.cursor ? s : { value: d.value, cursor: d.cursor }));
    };
    sync();
    return draft.subscribe(sync);
  }, [draft]);
  const setState = (u: EditState | ((s: EditState) => EditState)): void => {
    const cur = draft.get();
    const next = typeof u === 'function' ? u({ value: cur.value, cursor: cur.cursor }) : u;
    draft.set(next);
  };
  const [histIdx, setHistIdx] = useState(-1); // -1 = 未进入历史
  // 菜单选中项：与选中时的输入文本绑定，文本一变即永久作废（高亮回到首项；之后即使
  // 退格恢复成原文本也不会让旧选择复活）。作废放在渲染期而非 useEffect：效应里 setState
  // 会把每次按键的被动效应链再拉长一节，队列排空时连续 50 帧都在效应里调 setState 就会
  // 触发 React 的 Maximum update depth 告警；渲染期 setState 由 React 就地重跑本组件，不入效应链。
  const [menuSel, setMenuSel] = useState<{ value: string; idx: number } | null>(null);
  if (menuSel && menuSel.value !== state.value) setMenuSel(null);
  const selIdx = menuSel && menuSel.value === state.value ? menuSel.idx : null;
  const setSelIdx = (idx: number | null): void => setMenuSel(idx === null ? null : { value: state.value, idx });

  // slash 候选菜单：仅在整行还只是命令 token（/xx，无空格）时出现
  const slashMatches = commands.length > 0 && /^\/\S*$/.test(state.value) ? commands.filter((c) => c.startsWith(state.value)) : [];
  // @路径候选菜单：光标落在 @token 内时出现（slash 菜单优先，两者互斥）
  const atToken = slashMatches.length === 0 && completePaths ? findAtToken([...state.value], state.cursor) : null;
  const pathMatches = atToken && completePaths ? completePaths(atToken.prefix) : [];
  const isPathMenu = slashMatches.length === 0 && pathMatches.length > 0;
  const matches = isPathMenu ? pathMatches.map((c) => '@' + c.insert) : slashMatches;
  const menu = matches.slice(0, MENU_MAX);
  const sel = menu.length > 0 ? Math.min(selIdx ?? 0, menu.length - 1) : 0;
  // 历史浏览态：上次 ↑↓ 召回的文本未经编辑（编辑后 value 与召回值不再一致，自动退出；编辑结果视为新草稿）
  const histValueRef = useRef<string | null>(null);
  const browsingHistory = histIdx >= 0 && state.value === histValueRef.current;
  // 进入历史前的草稿：翻回最新之后恢复，↑↓ 不丢已输入内容
  const draftRef = useRef<EditState>({ value: '', cursor: 0 });
  // ↑↓ 归属：历史浏览中一律归历史；否则菜单有真实可切换候选时归菜单（见 menuCapturesArrows）
  const arrowsToMenu = menuCapturesArrows(menu, isPathMenu && atToken ? '@' + atToken.prefix : state.value, browsingHistory);

  /** 把选中的路径候选写回输入行：替换整个 @token，文件补尾部空格，目录停在 / 上便于继续下钻 */
  function applyPathCompletion(cand: PathCandidate): void {
    if (!atToken) return;
    const chars = [...state.value];
    const ins = [...('@' + cand.insert + (cand.isDir ? '' : ' '))];
    const next = [...chars.slice(0, atToken.start), ...ins, ...chars.slice(atToken.end)];
    setState({ value: next.join(''), cursor: atToken.start + ins.length });
  }
  const pastingRef = useRef(false); // 同步锁：吞掉提交与重复粘贴（state 异步更新不可靠）
  const [pasting, setPasting] = useState(false); // 仅供显示指示
  const inputQueue = useRef<TerminalInput[]>([]);
  const [inputVersion, wakeInput] = useState(0);

  /** 粘贴文本入框：归一化后超长折叠为占位符，否则原文（含换行）插入光标处 */
  function insertPaste(raw: string): void {
    const text = sanitizePastedText(raw);
    if (!text) return;
    const ph = collapsePaste(text);
    setState((s) => (ph ? insertAt(s, ph, true) : insertAt(s, text, false)));
  }

  const { internal_eventEmitter, setRawMode } = useStdin();
  const { stdout } = useStdout();
  useEffect(() => {
    const reader = createTerminalInput((event) => {
      // 只在队列由空变非空时唤醒：一个 stdin chunk 可能解析出几十个按键，逐个唤醒会在
      // 同一调用栈里连续同步渲染几十帧，每帧的被动效应又各调一次 setState，正是
      // React "Maximum update depth exceeded" 告警的计数方式。队列非空说明排空效应
      // 已在进行，后续事件由它（微任务再唤醒）顺序消费。
      inputQueue.current.push(event);
      if (inputQueue.current.length === 1) wakeInput((n) => n + 1);
    });
    setRawMode(true);
    stdout?.write(BP_ENABLE);
    internal_eventEmitter?.on('input', reader.write);
    return () => {
      internal_eventEmitter?.off('input', reader.write);
      reader.dispose();
      inputQueue.current = [];
      stdout?.write(BP_DISABLE);
      setRawMode(false);
    };
  }, [internal_eventEmitter, stdout, setRawMode]);

  // ===== 布局：物理行、光标行、可见窗口 =====
  const { value, cursor } = state;
  const chars = [...value];
  const termColumns = stdout?.columns ?? 80;
  const termRows = stdout?.rows ?? 24;
  const promptWidth = estimateWidth(prompt);
  // 外层 Box 边框 2 + padding 2 + 提示符 + 行尾光标字形 1 的余量
  const columns = Math.max(1, termColumns - 5 - promptWidth);
  const inputRows = maxRows === undefined ? Math.max(2, Math.min(6, termRows - 16)) : Math.max(1, maxRows);
  const rows = layoutRows(chars, columns);
  const curRow = rowOfCursor(rows, cursor);
  const clipped = rows.length > inputRows;
  const showRowsHint = clipped && inputRows > 1;
  const visible = showRowsHint ? inputRows - 1 : inputRows;
  const topRef = useRef(0);
  topRef.current = scrollTop(rows.length, curRow, visible, topRef.current);
  const top = topRef.current;
  const spans = atomicSpans(value);

  function handleKey(input: string, key: Key): void {
    if (panelArrows && (key.upArrow || key.downArrow || key.leftArrow || key.rightArrow)) return;
    if (key.return) {
      if (pastingRef.current) return; // 占位符尚未插入，先不提交（指示消失后再 Enter）
      // 路径菜单里用 ↑↓ 主动选过 → Enter 上屏（补进输入行继续编辑），不提交
      if (isPathMenu && selIdx !== null && menu.length > 0) {
        applyPathCompletion(pathMatches[sel]);
        return;
      }
      // slash 菜单里用 ↑↓ 主动选过 → 执行选中命令；否则提交原始输入（唯一前缀由提交侧展开兜底）
      const v = !isPathMenu && selIdx !== null && menu.length > 0 ? menu[sel] : state.value;
      const origin = draft.get().origin;
      setState({ value: '', cursor: 0 });
      setHistIdx(-1);
      histValueRef.current = null;
      draftRef.current = { value: '', cursor: 0 };
      setSelIdx(null);
      onSubmit(expandPastes(v), { origin });
      return;
    }
    if (key.tab) {
      if (key.shift) return; // Shift+Tab 归 App 层（权限模式循环），不做补全
      if (isPathMenu) {
        applyPathCompletion(pathMatches[sel]);
      } else if (menu.length > 0) {
        const completed = menu[sel] + ' ';
        setState({ value: completed, cursor: [...completed].length });
      } else if (!state.value && tabFill) {
        setState({ value: tabFill, cursor: [...tabFill].length });
      }
      return;
    }
    if (key.delete) {
      setState(({ value, cursor }) => {
        const chars = [...value];
        const span = spanStartingAt(atomicSpans(value), cursor);
        chars.splice(cursor, span ? span.end - span.start : 1);
        return { value: chars.join(''), cursor };
      });
      return;
    }
    if (key.backspace) {
      setState(({ value, cursor }) => {
        if (cursor === 0) return { value, cursor };
        const chars = [...value];
        const span = spanEndingAt(atomicSpans(value), cursor);
        const n = span ? span.end - span.start : 1;
        chars.splice(cursor - n, n);
        return { value: chars.join(''), cursor: cursor - n };
      });
      return;
    }
    if (key.leftArrow) {
      const span = spanEndingAt(spans, cursor);
      setState(({ value, cursor }) => ({ value, cursor: span ? span.start : Math.max(0, cursor - 1) }));
      return;
    }
    if (key.rightArrow) {
      const span = spanStartingAt(spans, cursor);
      setState(({ value, cursor }) => ({ value, cursor: span ? span.end : Math.min([...value].length, cursor + 1) }));
      return;
    }
    if (key.upArrow) {
      if (arrowsToMenu) {
        setSelIdx((sel - 1 + menu.length) % menu.length);
        return;
      }
      // 先在内容行内上移（召回的多行历史也一样）；光标已在首行才翻历史
      const moved = moveVertical(chars, rows, cursor, -1);
      if (moved !== null) {
        setState({ value, cursor: moved });
        return;
      }
      if (history.length === 0) return;
      const base = browsingHistory ? histIdx : -1;
      if (base === -1) draftRef.current = state; // 从草稿进入历史：保留草稿
      const next = Math.min(base + 1, history.length - 1);
      const v = history[next] ?? '';
      setHistIdx(next);
      histValueRef.current = v;
      setState({ value: v, cursor: [...v].length });
      return;
    }
    if (key.downArrow) {
      if (arrowsToMenu) {
        setSelIdx((sel + 1) % menu.length);
        return;
      }
      const moved = moveVertical(chars, rows, cursor, 1);
      if (moved !== null) {
        setState({ value, cursor: moved });
        return;
      }
      if (!browsingHistory) return; // 末行且不在历史浏览态：不再清空已输入内容（原先会清空）
      if (histIdx <= 0) {
        setHistIdx(-1);
        histValueRef.current = null;
        setState(draftRef.current); // 翻回最新之后恢复草稿
        return;
      }
      const next = histIdx - 1;
      const v = history[next] ?? '';
      setHistIdx(next);
      histValueRef.current = v;
      setState({ value: v, cursor: [...v].length });
      return;
    }
    if (key.ctrl && input === 'a') {
      setState(({ value, cursor }) => ({ value, cursor: lineStart([...value], cursor) }));
      return;
    }
    if (key.ctrl && input === 'e') {
      setState(({ value, cursor }) => ({ value, cursor: lineEnd([...value], cursor) }));
      return;
    }
    if (key.ctrl && input === 'v' && onPaste) {
      if (pastingRef.current) return; // 上一次粘贴未完成，忽略
      pastingRef.current = true;
      setPasting(true);
      void onPaste()
        .then((r) => {
          if (!r) return;
          if (r.pad) setState((s) => insertAt(s, r.insert, true)); // 图片占位符
          else insertPaste(r.insert); // 剪贴板文本：与终端粘贴同一路径（归一化 + 超长折叠）
        })
        .catch(() => {
          /* 失败提示由 onPaste 一侧 notice，此处仅防未处理 rejection */
        })
        .finally(() => {
          pastingRef.current = false;
          setPasting(false);
        });
      return;
    }
    if (key.ctrl || key.meta || key.escape || key.pageDown || key.pageUp) {
      return; // 控制键交给上层 useInput（Esc/Ctrl+C 等）
    }
    if (input) {
      setState((s) => insertAt(s, input, false));
    }
  }

  // 每次渲染处理一个事件，使紧接粘贴的 Enter/方向键看到更新后的草稿和菜单。
  // 不向全局 emitter 重放，避免 App 层重复处理控制键。
  // 队列未空时的再唤醒放到微任务：React 在开发构建下统计"连续在被动效应里调度更新"的
  // 帧数，超过 50 即告警 Maximum update depth exceeded。慢帧期间键盘重复/非括号粘贴
  // 会把几十个按键合并进一个 stdin chunk，同步唤醒会让这条链和队列一样长；微任务里
  // 唤醒发生在效应冲刷之外，计数每个事件都归零。微任务仍先于下一个 stdin chunk 执行，输入顺序不变。
  useEffect(() => {
    const event = inputQueue.current.shift();
    if (!event) return;
    onActivity?.();
    if (event.kind === 'paste') insertPaste(event.text);
    else handleKey(event.input, event.key);
    if (inputQueue.current.length) {
      queueMicrotask(() => {
        if (inputQueue.current.length) wakeInput((n) => n + 1);
      });
    }
  }, [inputVersion]);

  const pastingHint = pasting ? <Text dimColor> {G.refresh} {t('cli.tui.pasting')}</Text> : null;
  const indent = ' '.repeat(promptWidth);

  return (
    <Box flexDirection="column">
      {value ? (
        rows.slice(top, top + visible).map((row, i) => {
          const r = top + i;
          const segs = segmentRow(chars, row, spans, r === curRow ? cursor : null);
          return (
            <Text key={r} wrap="truncate-end">
              <Text color={color}>{r === 0 ? prompt : indent}</Text>
              {segs.map((s, j) =>
                s.kind === 'cursor' ? (
                  s.text ? (
                    <Text key={j} inverse>
                      {s.text}
                    </Text>
                  ) : (
                    <Text key={j} color={color}>
                      {G.cursor}
                    </Text>
                  )
                ) : (
                  <Text key={j} color={s.kind === 'placeholder' ? color : undefined}>
                    {s.text}
                  </Text>
                ),
              )}
              {r === curRow ? pastingHint : null}
            </Text>
          );
        })
      ) : (
        <Text wrap="truncate-end">
          <Text color={color}>{prompt}</Text>
          <Text color={color}>{G.cursor}</Text>
          <Text dimColor>{placeholder}</Text>
          {pastingHint}
        </Text>
      )}
      {showRowsHint ? <Text dimColor wrap="truncate-end">{'  ' + t('cli.tui.rowsWindow', { total: rows.length, from: top + 1, to: top + visible, updown: G.updown })}</Text> : null}
      {menu.map((c, i) => (
        <Text key={c} color={i === sel ? color : undefined} dimColor={i !== sel} wrap="truncate-end">
          {i === sel ? G.menuPointer : '  '}
          {c}
        </Text>
      ))}
      {matches.length > menu.length ? <Text dimColor>{'  ' + t('cli.tui.matchesMore', { count: matches.length })}</Text> : null}
      {menu.length > 0 && (maxRows === undefined || termRows >= 16) ? (
        <Text dimColor wrap="truncate-end">{'  ' + t('cli.tui.menuHint', { sep: G.sep, updown: G.updown, action: t(isPathMenu ? 'cli.tui.menuInsert' : 'cli.tui.menuRun') })}</Text>
      ) : null}
    </Box>
  );
}
