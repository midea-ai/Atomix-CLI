/**
 * 选择列表：↑/↓ 移动，数字键直选，Enter 确认；multi 模式空格勾选、Enter 提交全部。
 * 选项按终端高度开窗显示（/resume 十余项在小终端会把动态帧撑过视口），高亮项始终可见。
 */
import { useEffect, useState } from 'react';
import { Box, Text, useInput, useStdout } from 'ink';
import { theme } from '../../theme';
import { G } from '../glyphs';
import { t } from '../../i18n';
import { clipToWidth } from '../preview';
import { selectWindow } from '../selectWindow';

export interface SelectOption {
  label: string;
  hint?: string;
  value: string;
}

interface Props {
  options: SelectOption[];
  multi?: boolean;
  color?: string;
  onSubmit: (values: string[]) => void;
  onCancel?: () => void;
}

export function SelectList({ options, multi = false, color = theme.accent, onSubmit, onCancel }: Props) {
  const [index, setIndex] = useState(0);
  const [checked, setChecked] = useState<Set<number>>(new Set());
  const optionIdentity = JSON.stringify(options.map(option => option.value));
  useEffect(() => { setIndex(0); setChecked(new Set()); }, [optionIdentity]);
  const selectedIndex = Math.max(0, Math.min(options.length - 1, index));

  useInput((input, key) => {
    if (onCancel && (key.escape || (key.ctrl && input === 'c'))) { onCancel(); return; }
    if (!options.length) return;
    if (key.upArrow) return setIndex((i) => (i - 1 + options.length) % options.length);
    if (key.downArrow) return setIndex((i) => (i + 1) % options.length);
    if (key.return) {
      if (multi) {
        const picked = checked.size ? [...checked].filter(i => i < options.length) : [selectedIndex];
        onSubmit(picked.sort((a, b) => a - b).map((i) => options[i].value));
      } else {
        onSubmit([options[selectedIndex].value]);
      }
      return;
    }
    if (multi && input === ' ') {
      setChecked((prev) => {
        const next = new Set(prev);
        if (next.has(index)) next.delete(index);
        else next.add(index);
        return next;
      });
      return;
    }
    const n = Number(input);
    if (Number.isInteger(n) && n >= 1 && n <= options.length) {
      if (multi) {
        setChecked((prev) => {
          const next = new Set(prev);
          if (next.has(n - 1)) next.delete(n - 1);
          else next.add(n - 1);
          return next;
        });
        setIndex(n - 1);
      } else {
        onSubmit([options[n - 1].value]);
      }
    }
  });

  // 卡片/状态区域预留 8 行；列表提示也计入剩余预算，高亮项始终在窗口内。
  const { stdout } = useStdout();
  const { winStart, count: maxVisible, hints } = selectWindow(options.length, selectedIndex, stdout?.rows ?? 24);
  const columns = Math.max(1, (stdout?.columns ?? 80) - 4);
  const line = (text: string) => clipToWidth(text.replace(/\s+/g, ' '), columns);
  const visible = options.slice(winStart, winStart + maxVisible);

  return (
    <Box flexDirection="column">
      {hints && winStart > 0 ? <Text dimColor>{line('  ' + t('cli.tui.moreAbove', { n: winStart }))}</Text> : null}
      {visible.map((o, vi) => {
        const i = winStart + vi;
        const active = i === selectedIndex;
        const mark = multi ? (checked.has(i) ? G.radioOn : G.radioOff) : active ? G.pointer : ' ';
        return (
          <Text key={i} color={active ? color : undefined} dimColor={!active}>
            {line(`${mark} ${i + 1}. ${o.label}${o.hint ? `  ${o.hint}` : ''}`)}
          </Text>
        );
      })}
      {hints && winStart + maxVisible < options.length ? (
        <Text dimColor>{line('  ' + t('cli.tui.moreBelow', { n: options.length - winStart - maxVisible }))}</Text>
      ) : null}
      {hints ? <Text dimColor>
        {line(multi ? '  ' + t('cli.tui.multiHint', { sep: G.sep, sep2: G.sep }) : '  ' + t('cli.tui.singleHint', { updown: G.updown, sep: G.sep, sep2: G.sep }))}
      </Text> : null}
    </Box>
  );
}
