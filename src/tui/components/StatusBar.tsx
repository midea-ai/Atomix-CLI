/** 状态栏：cwd · 模型 · context 用量进度条 · thinking/压缩指示 · todos 计数;模态程序的 ui.status 文本单独一行在其上方 */
import * as path from 'path';
import { Box, Text, useStdout } from 'ink';
import { clipToWidth } from '../preview';
import type { Usage } from 'atomix-core/event';
import { theme } from '../../theme';
import { G } from '../glyphs';
import { t } from '../../i18n';

function ctxBar(usage: Usage | null): { bar: string; pct: number } {
  if (!usage || !usage.maxTokens) return { bar: G.barEmpty.repeat(8), pct: 0 };
  const pct = Math.min(100, Math.round((usage.useTokens / usage.maxTokens) * 100));
  const filled = Math.round((pct / 100) * 8);
  return { bar: G.barFilled.repeat(filled) + G.barEmpty.repeat(8 - filled), pct };
}

interface Props {
  cwd: string;
  modelName: string;
  usage: Usage | null;
  thinkingEnabled: boolean;
  compacting: boolean;
  todoStat?: string;
  /** 运行中的后台 Bash 任务数(0 不显示) */
  bgStat?: string;
  /** 模态程序经 ui.status 写的短文本(播报内容、听写状态……) */
  extStatus?: string;
  compact?: boolean;
}

export function StatusBar({ cwd, modelName, usage, thinkingEnabled, compacting, todoStat, extStatus, bgStat, compact }: Props) {
  const { stdout } = useStdout();
  const { bar, pct } = ctxBar(usage);
  if (compact) return <Text dimColor>{clipToWidth([path.basename(cwd), modelName || '-', `ctx ${pct}%`, extStatus].filter(Boolean).join(' · ').replace(/\s+/g, ' '), stdout?.columns ?? 80)}</Text>;
  // 75% 是 sema-core 自动压缩阈值
  const ctxColor = pct >= 70 ? theme.danger : pct >= 45 ? theme.warning : theme.muted;
  return (
    <Box marginTop={1} flexDirection="column">
      {/* 自成一段,放在状态栏上方:原先接在状态栏右端,一句播报会把整条栏挤折行。
          全文显示、自然折行(用户定:播报内容要能看全);长度由 ui.status 的上限兜住(UI_STATUS_MAX_CHARS,几行以内);与状态栏之间空一行;没有文本时连同空行都不占 */}
      {extStatus ? (
        <Box marginBottom={1}>
          <Text color={theme.accent} wrap="wrap">{extStatus}</Text>
        </Box>
      ) : null}
      <Box>
      <Text dimColor>{path.basename(cwd) + G.sep}</Text>
      <Text dimColor>{modelName || '-'}</Text>
      {thinkingEnabled ? <Text color={theme.accent}>{G.sep + 'thinking'}</Text> : null}
      <Text dimColor>{G.sep + 'ctx '}</Text>
      <Text color={ctxColor}>
        {bar} {pct}%
      </Text>
      {compacting ? <Text color={theme.warning}>{t('cli.tui.compacting', { sep: G.sep, refresh: G.refresh })}</Text> : null}
      {todoStat ? <Text dimColor>{`${G.sep}todos ${todoStat}`}</Text> : null}
      {bgStat ? <Text color={theme.accent}>{G.sep + t('cli.tui.bgStat', { n: bgStat })}</Text> : null}
      </Box>
    </Box>
  );
}
