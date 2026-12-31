/**
 * 交互卡片：权限（diff 渲染）/ AskUser / FormUI / 通用询问。
 * 对应 sema-core 4 组 request/response 事件 + modelWizard 的 Ask 抽象。
 */
import { useEffect, useRef, useState } from 'react';
import { Box, Text, useInput, useStdout } from 'ink';
import type { AskQuestionRequestData, FormRequestData, ToolPermissionRequestData, FormField } from 'atomix-core/event';
import { renderPermissionContent } from '../../ui';
import { theme } from '../../theme';
import { G } from '../glyphs';
import { headByRows, clipToWidth } from '../preview';
import { LineInput } from './LineInput';
import { SelectList } from './SelectList';
import { t } from '../../i18n';

// ===== 权限卡 =====

export function PermissionCard({
  data,
  respond,
}: {
  data: ToolPermissionRequestData;
  respond: (selected: string) => void;
}) {
  const [customMode, setCustomMode] = useState(false);
  const { stdout } = useStdout();

  useInput((input) => {
    if (customMode) return;
    if (input === 'y') respond('agree');
    else if (input === 'a') respond('allow');
    else if (input === 'n') respond('refuse');
    else if (input === 'f') setCustomMode(true);
  });

  // 内容按物理行截断：卡片超过视口高度会触发 ink 的 clearTerminal 路径，
  // 完成后按过期行数擦除，把框线残留在 scrollback 里。
  // 行预算按完整帧扣除：卡片自身装饰（边框 2 + 标题 1~2 + 截断提示 1 + 快捷键/输入 1）
  // ≈ 6，状态栏 2，再留 2 行余量（标题折行等）；todos 区 8 行仅在 App 显示它时
  // （rows ≥ 20，见 App 的 showTodos）扣除。下限 2 行保证极小终端仍能看到内容开头
  const rows = stdout?.rows ?? 24;
  // 宽度扣除卡片左右边框与 paddingX（共 4 列），避免低估折行
  const columns = Math.max(20, (stdout?.columns ?? 80) - 4);
  const content = headByRows(renderPermissionContent(data.content), Math.max(2, rows - 10 - (rows >= 20 ? 8 : 0)), columns);

  return (
    <Box flexDirection="column" borderStyle={G.border} borderColor={theme.warning} paddingX={1}>
      <Text color={theme.warning} bold>
        {G.warn} {t('cli.tui.permCardTitle')}{G.sep}
        {data.agentId !== 'main' ? t('cli.tui.subagentTag', { id: data.agentId.slice(0, 6) }) : ''}
        {data.toolName}
        {data.title ? ` ${data.title}` : ''}
      </Text>
      <Text>{content.text}</Text>
      {content.truncated ? (
        <Text dimColor>{'  ' + t('cli.tui.truncated', { hidden: content.hiddenLines > 0 ? t('cli.tui.truncatedLines', { n: content.hiddenLines }) : '' })}</Text>
      ) : null}
      {customMode ? (
        <LineInput prompt={t('cli.tui.feedbackLabel')} color={theme.warning} onSubmit={(v) => respond(v.trim() || 'refuse')} />
      ) : (
        <Text color={theme.warning}>{t('cli.tui.permCardKeys')}</Text>
      )}
    </Box>
  );
}

// ===== AskUser 卡 =====

const OTHER = '__other__';

export function QuestionCard({
  data,
  respond,
}: {
  data: AskQuestionRequestData;
  respond: (answers: Record<string, string>) => void;
}) {
  const [qIndex, setQIndex] = useState(0);
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [otherMode, setOtherMode] = useState(false);

  const q = data.questions[qIndex];
  if (!q) return null;

  const finish = (answer: string) => {
    const next = { ...answers, [q.question]: answer };
    if (qIndex + 1 < data.questions.length) {
      setAnswers(next);
      setQIndex(qIndex + 1);
      setOtherMode(false);
    } else {
      respond(next);
    }
  };

  return (
    <Box flexDirection="column" borderStyle={G.border} borderColor={theme.accent} paddingX={1}>
      <Text color={theme.accent} bold>
        ? {q.header ? `[${q.header}] ` : ''}
        {q.question}
        {data.questions.length > 1 ? `  (${qIndex + 1}/${data.questions.length})` : ''}
      </Text>
      {q.options.map((o, i) => (
        <Text key={i} dimColor>
          {`     ${o.label}`}
          {o.description ? ` — ${o.description}` : ''}
        </Text>
      ))}
      {otherMode ? (
        <LineInput prompt={t('cli.tui.freeAnswerLabel')} onSubmit={(v) => finish(v.trim())} />
      ) : (
        <SelectList
          multi={q.multiSelect}
          options={[
            ...q.options.map((o) => ({ label: o.label, hint: o.description, value: o.label })),
            { label: t('cli.tui.otherOption'), value: OTHER },
          ]}
          onSubmit={(values) => {
            if (values.includes(OTHER)) setOtherMode(true);
            else finish(values.join(','));
          }}
        />
      )}
    </Box>
  );
}

// ===== FormUI 卡（逐字段流转）=====

type ValueField = Exclude<FormField, { type: 'static_text' }>;

export function FormCard({
  data,
  respond,
}: {
  data: FormRequestData;
  respond: (values: Record<string, unknown>) => void;
}) {
  // static_text 直接展示，不参与流转
  const fields = data.fields.filter((f): f is ValueField => f.type !== 'static_text');
  const [fieldIndex, setFieldIndex] = useState(0);
  const [values, setValues] = useState<Record<string, unknown>>({});
  // respond 会 shiftInteraction（弹出队首交互），重复调用会误弹下一个交互 → 必须防重
  const submittedRef = useRef(false);

  const f: ValueField | undefined = fields[fieldIndex];

  const finishField = (value: unknown) => {
    if (!f) return;
    const next = { ...values, [f.key]: value };
    if (fieldIndex + 1 < fields.length) {
      setValues(next);
      setFieldIndex(fieldIndex + 1);
    } else if (!submittedRef.current) {
      submittedRef.current = true;
      respond(next);
    }
  };

  // 自动流转（空表单提交 / editable_table 跳过）不能在 render 阶段触发
  // respond/finishField——那会在渲染期间更新父级状态（React render-phase update）。
  useEffect(() => {
    if (!f) {
      if (!submittedRef.current) {
        submittedRef.current = true;
        respond(values);
      }
      return;
    }
    if (f.type === 'editable_table') {
      // 终端暂不支持表格编辑，保留默认行
      finishField(f.rows ?? []);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fieldIndex]);

  if (!f) return null;
  if (f.type === 'editable_table') {
    return (
      <Box flexDirection="column" borderStyle={G.border} borderColor={theme.accent} paddingX={1}>
        <Text dimColor>{t('cli.tui.formTableUnsupported')}</Text>
      </Box>
    );
  }

  const label = `${f.label}${f.required ? '*' : ''}`;
  let widget: React.ReactNode;
  switch (f.type) {
    case 'select':
    case 'radio':
      widget = (
        <SelectList options={f.options.map((o) => ({ label: o.label, value: o.value }))} onSubmit={(v) => finishField(v[0])} />
      );
      break;
    case 'multiselect':
      widget = (
        <SelectList multi options={f.options.map((o) => ({ label: o.label, value: o.value }))} onSubmit={(v) => finishField(v)} />
      );
      break;
    case 'checkbox':
      widget = (
        <SelectList
          options={[
            { label: t('cli.tui.yes'), value: 'true' },
            { label: t('cli.tui.no'), value: 'false' },
          ]}
          onSubmit={(v) => finishField(v[0] === 'true')}
        />
      );
      break;
    case 'number':
    case 'slider':
      widget = (
        <LineInput
          prompt={t('cli.tui.numberLabel', { def: f.default !== undefined ? t('cli.tui.defaultTag', { value: f.default }) : '' })}
          onSubmit={(v) => finishField(v.trim() === '' ? f.default : Number(v))}
        />
      );
      break;
    default:
      // text / textarea / date
      widget = (
        <LineInput
          prompt={t('cli.tui.inputLabel', { def: f.default ? t('cli.tui.defaultTag', { value: f.default }) : '' })}
          onSubmit={(v) => finishField(v.trim() === '' ? (f.default ?? '') : v)}
        />
      );
  }

  return (
    <Box flexDirection="column" borderStyle={G.border} borderColor={theme.accent} paddingX={1}>
      <Text color={theme.accent} bold>
        {G.form} {data.title}  ({fieldIndex + 1}/{fields.length})
      </Text>
      {data.fields
        .filter((x) => x.type === 'static_text')
        .map((x, i) => (
          <Text key={i} dimColor>
            {(x as { text: string }).text}
          </Text>
        ))}
      <Text>{label}</Text>
      {f.help ? <Text dimColor>{f.help}</Text> : null}
      {widget}
    </Box>
  );
}

// ===== 列表选择卡（/resume 等）=====

export function SelectCard({
  question,
  options,
  respond,
}: {
  question: string;
  options: Array<{ label: string; hint?: string; value: string }>;
  respond: (value: string) => void;
}) {
  const { stdout } = useStdout();
  return (
    <Box flexDirection="column" borderStyle={G.border} borderColor={theme.accent} paddingX={1}>
      <Text color={theme.accent} bold>
        {clipToWidth(question.replace(/\s+/g, ' '), Math.max(1, (stdout?.columns ?? 80) - 4))}
      </Text>
      <SelectList options={options} onSubmit={(v) => respond(v[0])} onCancel={() => respond('')} />
    </Box>
  );
}

// ===== 通用询问卡（modelWizard 等 Ask 抽象）=====

export function PromptCard({
  question,
  respond,
  cancel,
}: {
  question: string;
  respond: (answer: string) => void;
  cancel: () => void;
}) {
  useInput((_input, key) => {
    if (key.escape) cancel();
  });
  return (
    <Box flexDirection="column" borderStyle={G.border} borderColor={theme.accent} paddingX={1}>
      <Text color={theme.accent}>{question.trim()}</Text>
      <LineInput prompt="" onSubmit={(v) => respond(v)} />
      <Text dimColor>{t('cli.tui.enterEsc')}</Text>
    </Box>
  );
}
