/** transcript 条目渲染（<Static> 内，落终端 scrollback） */
import { Box, Text, useStdout } from 'ink';
import type { TranscriptItem } from '../bridge';
import { theme } from '../../theme';
import { G } from '../glyphs';
import { renderMarkdown } from '../markdown';
import { t } from '../../i18n';

const TONE_COLOR: Record<string, string | undefined> = {
  info: undefined,
  warn: theme.warning,
  error: theme.danger,
  success: theme.success,
};

export function ItemView({ item }: { item: TranscriptItem }) {
  const { stdout } = useStdout();
  // 内容列显式整数定宽：bullet + flexGrow 下 yoga 会算出小数宽度，ink 取整后按
  // columns-1 折行，折出的段加缩进超终端宽度 1 列，被终端再折出孤字尾行。
  // 下限 1 而非 20：前缀(2) + 内容列必须 ≤ 终端宽度，极窄终端下取 20 会让
  // yoga 再次收缩出小数宽度
  const textWidth = Math.max(1, (stdout?.columns ?? 80) - 2);
  switch (item.kind) {
    case 'user':
      return (
        <Box marginTop={1}>
          <Text color={theme.accent} bold>
            {G.prompt}
          </Text>
          <Box flexDirection="column" width={textWidth}>
            <Text dimColor>{item.text}</Text>
          </Box>
        </Box>
      );
    case 'assistant':
      return (
        <Box marginTop={1}>
          <Text color={theme.assistant}>{G.sBullet} </Text>
          <Box flexDirection="column" width={textWidth}>
            <Text>{renderMarkdown(item.text)}</Text>
          </Box>
        </Box>
      );
    case 'thinking':
      return (
        <Text dimColor italic>
          {G.sThink} {t('cli.tui.thinkingDone', { chars: item.chars })}
        </Text>
      );
    case 'tool': {
      const sub = item.agentId !== 'main' ? `[${item.agentId.slice(0, 6)}] ` : '';
      return (
        <Text>
          {'  '}
          <Text color={item.error ? theme.danger : theme.success}>{G.sToolDot}</Text>
          <Text> {sub}{item.title}</Text>
          {item.summary ? <Text dimColor> — {item.summary}</Text> : null}
        </Text>
      );
    }
    case 'shell':
      return (
        <Box flexDirection="column" marginTop={1}>
          <Text>
            <Text color={theme.accent} bold>
              !{' '}
            </Text>
            <Text>{item.cmd}</Text>
          </Text>
          {item.body ? <Text dimColor>{item.body.replace(/^/gm, '  ')}</Text> : null}
          <Text color={item.error ? theme.danger : undefined} dimColor={!item.error}>
            {`  ${item.footer}`}
          </Text>
        </Box>
      );
    case 'notice':
      return (
        <Text color={TONE_COLOR[item.tone]} dimColor={item.tone === 'info'}>
          {item.text.replace(/^/gm, '  ')}
        </Text>
      );
    case 'recap':
      return (
        <Box flexDirection="column" marginTop={1}>
          <Text dimColor bold>{`  ${t('cli.tui.recapTitle')}`}</Text>
          <Text dimColor>{item.text.replace(/^/gm, '  ')}</Text>
        </Box>
      );
    case 'goal':
      return (
        <Box marginTop={1}>
          <Text color={theme.accent}>{G.goal} </Text>
          <Box flexDirection="column" width={textWidth}>
            <Text dimColor>{item.text}</Text>
          </Box>
        </Box>
      );
  }
}
