/** atomix TUI 根组件（M1，dev-plan §4） */
import { errText, tFor, type LocaleSource } from '../errText';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Box, Static, Text, useApp, useInput, useStdout } from 'ink';
import type { Bridge, TuiState } from './bridge';
import { modelCommand } from '../modelWizard';
import { skillsCommand } from '../skills';
import { agentsCommand } from '../agents';
import { harnessCommand, getActiveHarnessName, isHarnessOverridden, harnessMemoryOverride, harnessPersonaOverride, getActivePersonaFile, modelStatusLine, effectiveModels, appliedThinking, thinkingStatusLine, temperatureStatusLine } from '../harness';
import { mcpCommand } from '../mcpInherit';
import { marketplaceCommand } from '../marketplaceCommand';
import { renderMarkdown } from './markdown';
import { theme, setTheme, listThemes, getThemeName } from '../theme';
import { writeConfig, memoryStatusLine, writeSuggestionsToggle, type AtomixConfig } from '../appConfig';
import { memoryCommand } from '../memoryCommand';
import { ItemView } from './components/ItemView';
import { StatusBar } from './components/StatusBar';
import { LineInput } from './components/LineInput';
import { DraftStore } from './draftStore';
import { pickDivergeCheckpoint } from '../checkpointPicker';
import { btwPanelRows } from './btwPanel';
import { PermissionCard, QuestionCard, FormCard, PromptCard, SelectCard } from './components/cards';
import { listSessions, loadReplay, sessionDescription } from '../resume';
import { buildUserInput, capturePastedImage, readClipboardText } from './images';
import { G, getGlyphMode, setGlyphMode, listGlyphModes, isLegacyConsole } from './glyphs';
import { tailByRows, clipToWidth, hardWrapByWidth } from './preview';
import { BUILTIN_COMMANDS, SAFE_WHILE_PROCESSING, loadSlashCommands, commandCollisionReporter, expandSlashInput, commandHelpLines, usageLine } from '../slashCommands';
import { commandClashes } from './modalPrograms';
import { splitBangInput, runShellCommand, truncateLines, summarizeShellResult, type TimeoutAction } from '../shellRun';
import { completeFilePaths } from '../fileCompletion';
import { permissionModeMeta, parsePermissionMode, describePermissionModes, PERMISSION_MODE_ORDER } from '../permissionMode';
import { switchSession } from '../sessionSwitch';
import { takeoverNotice } from '../sessionTakeover';
import { langCommand } from '../locale';
import { t } from '../i18n';
import { bashesCommand } from '../bashesCommand';
import { parseGoalArgs, formatDuration } from '../goal/runner';
import { cacheStatusText } from '../ui';

/** ! 命令运行指示：spinner + 耗时 */
function ShellRunningLine({ cmd }: { cmd: string }) {
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => setTick((x) => x + 1), 100);
    return () => clearInterval(t);
  }, []);
  const sec = Math.floor(tick / 10);
  return (
    <Text dimColor>
      <Text color={theme.accent}>{G.spinner[tick % G.spinner.length]}</Text> {t('cli.tui.shellRunning', { cmd, sec })}
    </Text>
  );
}

// 命令部分从 COMMANDS 表生成(i18n-v1 §7,按会话语言);其余交互说明留待 M4 迁表
/** goal 期间禁止的会话切换命令(docs/goal-mode-v1.md §2.4) */
const GOAL_BLOCKED_COMMANDS = new Set(['/clear', '/resume', '/diverge']);
const HELP_EXTRA_KEYS = ['cli.help.tuiMenu', 'cli.help.tuiAt', 'cli.help.tuiBang', 'cli.help.tuiProcessing'] as const;
const helpText = (source: LocaleSource): string => [...commandHelpLines('tui', source), ...HELP_EXTRA_KEYS.map((k) => tFor(source)(k))].join('\n  ');

/** 处理中指示：spinner + 耗时 */
/** 主代理正在执行工具:标题 + 已用时 + 最后一行输出(前台 Bash 流式) */
function ToolRunningLine({ title, startedAt, lastLine, columns, compact }: { title: string; startedAt: number; lastLine: string; columns: number; compact?: boolean }) {
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => setTick((x) => x + 1), 100);
    return () => clearInterval(t);
  }, []);
  const sec = Math.floor((Date.now() - startedAt) / 1000);
  if (compact) return <Text dimColor>{clipToWidth(`${G.spinner[tick % G.spinner.length]} ${title.replace(/\s+/g, ' ')} · ${sec}s`, columns)}</Text>;
  return (
    <Box flexDirection="column">
      <Text dimColor>
        <Text color={theme.accent}>{G.spinner[tick % G.spinner.length]}</Text> {t('cli.tui.toolRunning', { title: clipToWidth(title.replace(/\s+/g, ' '), Math.max(20, columns - 40)), sec })}
      </Text>
      {lastLine ? <Text dimColor>{'  ' + clipToWidth(lastLine, columns - 4)}</Text> : null}
    </Box>
  );
}

function ProcessingLine() {
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => setTick((x) => x + 1), 100);
    return () => clearInterval(t);
  }, []);
  const sec = Math.floor(tick / 10);
  return (
    <Text dimColor>
      <Text color={theme.accent}>{G.spinner[tick % G.spinner.length]}</Text> {t('cli.tui.processing', { sec })}
    </Text>
  );
}

/**
 * 订阅 bridge 状态。不用 useSyncExternalStore：它在每次提交后的被动效应里比对快照，
 * 流式输出时两次效应冲刷之间几乎总有新状态，于是每帧都在效应里 forceStoreRerender；
 * React 开发构建把"连续在被动效应里调度更新"计到 50 就打 Maximum update depth exceeded。
 * Ink 是同步的 legacy 根，不存在并发撕裂，直接由 bridge 回调 setState 即可。
 */
function useBridgeState(bridge: Bridge): TuiState {
  const [state, setState] = useState<TuiState>(bridge.getState);
  useEffect(() => {
    const unsubscribe = bridge.subscribe(() => setState(bridge.getState()));
    setState(bridge.getState()); // 补上渲染到订阅之间的变更（引用相同则 React 直接跳过）
    return unsubscribe;
  }, [bridge]);
  return state;
}

interface Props {
  bridge: Bridge;
  cwd: string;
  initialHistory: string[];
  /** 启动时读取的 config.json 快照：core 用的就是这份，/status 与 /memory 据此展示本会话实际生效值 */
  appConfig: AtomixConfig;
  /** 入口持有的草稿(TUI 端点的 ui.draft 与打断回填写这里);未给则 App 自建 */
  draftStore?: DraftStore;
  /** 托管的模态程序声明的斜杠命令(config.json modal.programs[].commands):执行 = 通知该程序,处理中也可用 */
  programCommands?: ProgramCommand[];
}

export interface ProgramCommand {
  /** 含斜杠 */
  name: string;
  program: string;
  description: string;
  /** false = 程序已不在运行 */
  run(args: string): boolean;
}

export function App({ bridge, cwd, initialHistory, appConfig, draftStore, programCommands = [] }: Props) {
  const tr = tFor(bridge.core); // 会话语言
  const s = useBridgeState(bridge);
  const { exit } = useApp();
  const { stdout } = useStdout();
  const [inputHistory, setInputHistory] = useState<string[]>(initialHistory);
  // slash 命令全集：启动时加载一次（含自定义命令），/marketplace 后刷新；补全/展开均为同步查表。
  // 程序命令在装载时已裁决过不与内建 / 自定义命令重名或互为前缀(modalPrograms resolveCommands);但命令集运行中会变
  // (/marketplace 启用的插件带来新的自定义命令),所以每次命令集变了都按同一规则复核:被新命令顶掉的程序命令即刻停用并告知
  // (子进程启动时拿到的 ATOMIX_MODAL_COMMANDS 不再更新)。补全表并入可用的程序命令,前缀展开放在第二级
  // (expandSlashInput 的 extra):内建 / 自定义命令的缩写不因程序命令而改变
  const [slashCommands, setSlashCommands] = useState<string[]>(BUILTIN_COMMANDS);
  const activeProgramCommands = useMemo(() => programCommands.filter((c) => !commandClashes(c.name, slashCommands)), [programCommands, slashCommands]);
  const programCommandNames = activeProgramCommands.map((c) => c.name);
  const shadowedRef = useRef(new Set<string>());
  useEffect(() => {
    for (const c of programCommands) {
      const shadowed = !activeProgramCommands.includes(c);
      if (shadowed && !shadowedRef.current.has(c.name)) bridge.notice(tr('cli.tui.programCommandShadowed', { cmd: c.name, name: c.program }), 'warn');
      if (shadowed) shadowedRef.current.add(c.name); else shadowedRef.current.delete(c.name);
    }
  }, [activeProgramCommands]);
  const reportCommandCollisions = useMemo(() => commandCollisionReporter(command => {
    bridge.notice(tr('cli.command.customShadowed', { cmd: command }), 'warn');
  }), [bridge]);
  useEffect(() => {
    void loadSlashCommands(bridge.core, reportCommandCollisions).then(setSlashCommands);
  }, [bridge]);
  // 本地提交锁：防止 handleSubmit 内 await 期间（如图片加载）重复提交导致 processUserInput 重叠。
  // 与 s.processing 独立：处理中输入框照常可用（文本经 bridge.sendInput → core.injectUserInput 排队注入），此锁只管提交落地。
  const submittingRef = useRef(false);
  // 输入框草稿放在 App 层:submitting / 交互卡期间输入框卸载再挂载,草稿不丢(G1 TUI 端点的 ui.draft 也写这里)
  const draftRef = useRef<DraftStore | null>(null);
  if (!draftRef.current) draftRef.current = draftStore ?? new DraftStore();
  const [submitting, setSubmitting] = useState(false);

  const active = s.interactions[0];
  const btwFocused = s.btw.open && !active;

  // ! 命令运行态：killRef 为强杀入口（Esc/Ctrl+C），cmd 用于运行指示行
  const shellKillRef = useRef<(() => void) | null>(null);
  const [shellCmd, setShellCmd] = useState<string | null>(null);

  useInput((input, key) => {
    if (btwFocused) {
      if (key.escape || (key.ctrl && input === 'c')) { bridge.btw.escape(); return; }
      if (s.btw.mode === 'list') {
        if (key.upArrow || key.downArrow) bridge.btw.moveList(key.upArrow ? -1 : 1);
        else if (key.return) bridge.btw.choose();
      } else {
        if (key.leftArrow || key.rightArrow) bridge.btw.moveThread(key.leftArrow ? -1 : 1);
        else if (key.upArrow || key.downArrow) bridge.btw.page(key.upArrow ? -1 : 1, btwLines.length, btwBodyRows, 1);
      }
      return; // No implicit main-session Shift+Tab or Ctrl+B while BTW owns focus.
    }
    if (active?.kind === 'select') return; // Selection owns cancellation and navigation.
    if (key.escape) {
      if (!active && s.divergePending) { bridge.cancelDiverge(); return; }
      if (shellKillRef.current) shellKillRef.current();
      else if (s.processing || s.pendingSubmit || s.goal) bridge.interrupt(); // pendingSubmit:键盘提交还在等模态整理合并;goal:裁判在途(空闲)也要能停
      return;
    }
    // Shift+Tab：循环权限模式（处理中也可切，对下一次权限检查生效；LineInput 对 shift+tab 不做补全）
    if (key.tab && key.shift) {
      bridge.cyclePermissionMode();
      return;
    }
    // Ctrl+B:正在跑的前台 Bash 命令转后台(dev-docs/bash-async-plan.md 决策 3);LineInput 不吃 ctrl 组合键
    if (key.ctrl && input === 'b') {
      bridge.backgroundCurrent();
      return;
    }
    if (key.ctrl && input === 'c') {
      if (shellKillRef.current) shellKillRef.current();
      else if (s.processing || s.pendingSubmit || s.goal || s.divergePending) bridge.interrupt(); // Cancel pending branch and interrupt the main task
      else exit();
    }
  });

  async function handleSubmit(raw: string) {
    const trimmed = raw.trim();
    if (!trimmed) return;
    if (submittingRef.current) return; // 上一次提交尚未落地
    if (btwFocused) { bridge.btw.input(trimmed); return; }
    if (bridge.getState().divergePending && !/^\/diverge(?:\s|$)/.test(trimmed) && !['/exit', '/quit', '/q'].includes(trimmed)) {
      draftRef.current?.setDraft(raw, 'replace', 'unsent');
      bridge.notice(tr('cli.diverge.blocked'), 'warn');
      return;
    }
    setInputHistory((h) => [raw, ...h].slice(0, 50));
    // ! 直通命令：在 slash 前缀展开之前拦截（! 开头不参与命令匹配）
    const bang = splitBangInput(raw);
    if (bang !== null) {
      if (bang.draft) draftRef.current?.setDraft(bang.draft, 'replace', 'unsent');
      if (!bang.command) {
        bridge.notice(usageLine('cli.usage.bang', bridge.core), 'warn');
        return;
      }
      submittingRef.current = true;
      setSubmitting(true);
      try {
        await runBang(bang.command);
      } finally {
        submittingRef.current = false;
        setSubmitting(false);
      }
      return;
    }
    // 命令前缀匹配兜底：唯一前缀展开为完整命令（如 /st → /status），歧义时提示候选
    const expanded = expandSlashInput(slashCommands, trimmed, programCommandNames);
    if (expanded.ambiguous) {
      bridge.notice(tr('cli.repl.ambiguous', { cmd: trimmed.split(/\s/, 1)[0], candidates: expanded.ambiguous.join('  ') }), 'warn');
      return;
    }
    const text = expanded.input;
    // 处理中：只有普通文本（注入）与少数本地命令可执行；会话类命令 / 自定义命令会开新一轮或改上下文，须等本轮结束
    const programCommand = text.startsWith('/') ? activeProgramCommands.find((c) => c.name === text.split(/\s+/, 1)[0]) : undefined;
    if (programCommand) {
      // 只是给程序递个话(如 /v 开始听写),不碰会话:处理中也可用,不占提交锁
      if (!programCommand.run(text.slice(programCommand.name.length).trim())) bridge.notice(tr('cli.tui.programNotRunning', { cmd: programCommand.name, name: programCommand.program }), 'warn');
      return;
    }
    if (bridge.getState().processing && text.startsWith('/') && !SAFE_WHILE_PROCESSING.has(text.split(/\s+/, 1)[0])) {
      bridge.notice(tr('cli.tui.busyCommand', { cmd: text.split(/\s+/, 1)[0] }), 'warn');
      return;
    }
    // goal 期间不切会话(docs/goal-mode-v1.md §2.4):/clear /resume 先 /goal stop
    if (bridge.getState().goal && GOAL_BLOCKED_COMMANDS.has(text.split(/\s+/, 1)[0])) {
      bridge.notice(tr('cli.tui.goalBlocksCommand', { cmd: text.split(/\s+/, 1)[0] }), 'warn');
      return;
    }
    submittingRef.current = true;
    setSubmitting(true);
    try {
      await dispatch(text);
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  }

  async function runBang(cmd: string) {
    setShellCmd(cmd);
    try {
      const r = await runShellCommand(cmd, {
        cwd,
        registerKill: (k) => (shellKillRef.current = k),
        onTimeout: async ({ signal }) => {
          const v = await bridge.askSelect(
            tr('cli.tui.bangTimeoutTitle', { cmd }),
            [
              { label: tr('cli.tui.bangWait'), value: 'wait' },
              { label: tr('cli.tui.bangKill'), hint: tr('cli.tui.bangKillHint'), value: 'kill' },
              { label: tr('cli.tui.bangBackground'), hint: tr('cli.tui.bangBackgroundHint'), value: 'detach' },
            ],
            { signal },
          );
          return (v || 'wait') as TimeoutAction; // '' = 询问被撤销，返回值不再被消费
        },
      });
      const { text: body } = truncateLines(r.output);
      const { text: footer, error } = summarizeShellResult(r);
      bridge.shellResult({ cmd, body: body || tr('cli.repl.noOutput'), footer, error });
    } finally {
      shellKillRef.current = null;
      setShellCmd(null);
    }
  }

  async function dispatch(text: string) {
    const [cmd, ...rest] = text.split(/\s+/);
    switch (cmd) {
      case '/exit':
      case '/quit':
      case '/q':
        exit();
        return;
      case '/help':
        bridge.notice([helpText(bridge.core), ...activeProgramCommands.map((c) => `${c.name}  ${c.description || tr('cli.tui.programCommandDesc', { name: c.program })}`)].join('\n  '));
        return;
      case '/model': {
        await modelCommand(bridge.core, rest, bridge.ask);
        bridge.setModelName(effectiveModels(bridge.core).main); // 生效值(harness 覆盖优先)
        return;
      }
      case '/btw':
        bridge.btw.command(text);
        return;
      case '/diverge': {
        if (rest.length === 1 && rest[0] === '--cancel') { bridge.cancelDiverge(); return; }
        if (rest.length === 0) { bridge.requestDiverge(); return; }
        if (rest.length === 2 && rest[0] === '--at') { bridge.requestDiverge(rest[1]); return; }
        if (rest.length === 1 && rest[0] === '--pick') {
          const picked = await pickDivergeCheckpoint(bridge.core, bridge.askSelect, tr);
          if (picked) bridge.requestDiverge(picked);
          return;
        }
        bridge.notice(tr('cli.cmd.diverge.usage'), 'warn');
        return;
      }
      case '/resume': {
        const sessions = listSessions(cwd)
          .filter((x) => x.sessionId !== s.sessionId)
          .slice(0, 20);
        if (!sessions.length) {
          bridge.notice(tr('cli.repl.noOtherSessions'));
          return;
        }
        const picked = await bridge.askSelect(tr('cli.tui.pickSession'), [
          ...sessions.map((x) => ({ ...sessionDescription(x, true), value: x.sessionId })),
          { label: tr('cli.tui.cancel'), value: '' },
        ]);
        if (!picked) return;
        try {
          bridge.notice(tr('cli.resume.loading'));
          const { ready, notes } = await switchSession(bridge.core, picked, bridge.attachedSession ?? undefined, async (holders) => {
            bridge.notice(takeoverNotice(tr, holders), 'warn');
            // 取消排在首位:默认选中项不能是接管
            return (await bridge.askSelect(tr('cli.resume.takeoverPrompt'), [
              { label: tr('cli.tui.cancel'), value: '' },
              { label: tr('cli.resume.takeoverConfirm'), value: 'takeover' },
            ])) === 'takeover';
          });
          bridge.resetSession(ready);
          for (const n of notes) bridge.notice(n.message, n.tone);
          bridge.seedReplay(loadReplay(cwd, picked));
          bridge.notice(tr('cli.repl.switched', { id: picked }), 'success');
        } catch (e) {
          bridge.notice(tr('cli.repl.switchFailed', { error: errText(e, bridge.core) }), 'error');
        }
        return;
      }
      case '/skills':
        bridge.notice(await skillsCommand(bridge.core, rest));
        return;
      case '/agents':
        bridge.notice(await agentsCommand(bridge.core, rest));
        return;
      case '/harness': {
        if (rest[0] === 'use' || rest[0] === 'reset') bridge.endGoalForHarness(); // 先恢复 goal 摘掉的工具,再让 harness 下发自己的装配
        const out = await harnessCommand(bridge.core, rest);
        bridge.notice(out.text, out.tone); // 模型回落等告警 tone=warn,整条黄色
        bridge.setModelName(effectiveModels(bridge.core).main);
        if (rest[0] === 'use' || rest[0] === 'reset') { const t = appliedThinking(bridge.core); if (t !== undefined) bridge.syncThinking(t); } // 应用时按声明重置
        return;
      }
      case '/memory':
        bridge.notice(await memoryCommand(cwd, appConfig, rest, { harnessMemory: harnessMemoryOverride(bridge.core), harnessPersona: harnessPersonaOverride(bridge.core), personaPath: getActivePersonaFile(bridge.core), locale: bridge.core }));
        return;
      case '/mcp':
        bridge.notice(await mcpCommand(bridge.core, rest));
        return;
      case '/marketplace':
        bridge.notice(await marketplaceCommand(bridge.core, rest));
        setSlashCommands(await loadSlashCommands(bridge.core, reportCommandCollisions)); // 插件 commands 可能增减，刷新补全表
        return;
      case '/status': {
        const modelLine = modelStatusLine(bridge.core);
        bridge.notice(
          [
            `session  ${s.sessionId}`,
            `cwd      ${cwd}`,
            `harness  ${getActiveHarnessName(bridge.core)}${isHarnessOverridden(bridge.core) ? tr('cli.tui.harnessOverridden') : ''}`,
            `memory   ${memoryStatusLine(appConfig, { harnessMemory: harnessMemoryOverride(bridge.core), harnessPersona: harnessPersonaOverride(bridge.core) }, tr)}`,
            `model    ${modelLine.text}`,
            `temp     ${temperatureStatusLine(bridge.core, s.thinkingEnabled)}`,
            `context  ${s.usage ? `${s.usage.useTokens} / ${s.usage.maxTokens} tokens` : '-'}`,
            `cache    ${cacheStatusText(s.usage)}`,
            `thinking ${thinkingStatusLine(bridge.core, s.thinkingEnabled)}`,
            tr('cli.repl.permsLine', { label: permissionModeMeta(s.permissionMode).label, mode: s.permissionMode }),
            ...(s.goal ? [`${tr('cli.tui.goalLine')}     ${bridge.goalProgressText(s.goal)}`] : []),
          ].join('\n  '),
          modelLine.tone, // 模型回落时整条黄色
        );
        return;
      }
      case '/permissions': {
        if (!rest[0]) {
          bridge.notice(describePermissionModes(s.permissionMode));
          return;
        }
        const mode = parsePermissionMode(rest[0]);
        if (!mode) {
          bridge.notice(tr('cli.repl.unknownPermMode', { mode: rest[0], available: PERMISSION_MODE_ORDER.join(' / ') }), 'warn');
          return;
        }
        if (mode === s.permissionMode) bridge.notice(tr('cli.repl.permModeAlready', { label: permissionModeMeta(mode).label }));
        else bridge.setPermissionMode(mode);
        return;
      }
      case '/tools':
        bridge.notice(bridge.core.getToolInfos().map((t) => `${t.status === 'enable' ? '●' : '○'} ${t.name}`).join('\n  '));
        return;
      case '/bashes': {
        const out = await bashesCommand(bridge.bashesApi(), rest);
        bridge.notice(out.text, out.tone);
        bridge.refreshBgCount();
        return;
      }
      case '/theme': {
        const name = rest[0];
        if (!name) {
          bridge.notice(tr('cli.tui.themeCurrent', { name: getThemeName(), available: listThemes().join(' / ') }));
          return;
        }
        if (setTheme(name)) {
          try {
            writeConfig({ theme: name });
            bridge.notice(tr('cli.tui.themeSet', { name }), 'success');
          } catch (e) {
            bridge.notice(tr('cli.repl.themeSaveFailed', { error: errText(e, bridge.core) }), 'warn');
          }
        } else {
          bridge.notice(tr('cli.repl.themeUnknown', { name, available: listThemes().join(' / ') }), 'warn');
        }
        return;
      }
      case '/glyphs': {
        const mode = rest[0];
        if (!mode) {
          bridge.notice(
            tr('cli.tui.glyphCurrent', { mode: getGlyphMode(), resolved: getGlyphMode() === 'auto' ? tr('cli.tui.glyphResolved', { as: isLegacyConsole ? 'ascii' : 'fancy' }) : '' }) +
              '  ' + tr('cli.tui.glyphAvailable', { available: listGlyphModes().join(' / ') }) +
              '  ' + tr('cli.tui.glyphNote'),
          );
          return;
        }
        if (setGlyphMode(mode)) {
          try {
            writeConfig({ glyphs: mode as 'auto' | 'fancy' | 'ascii' });
            bridge.notice(tr('cli.tui.glyphSet', { mode }), 'success');
          } catch (e) {
            bridge.notice(tr('cli.tui.glyphSaveFailed', { error: errText(e, bridge.core) }), 'warn');
          }
        } else {
          bridge.notice(tr('cli.tui.glyphUnknown', { mode, available: listGlyphModes().join(' / ') }), 'warn');
        }
        return;
      }
      case '/suggest': {
        const arg = rest[0];
        const label = (on: boolean) => (on ? 'on' : 'off');
        if (!arg) {
          bridge.notice(tr('cli.tui.suggestState', { state: label(bridge.suggestionsEnabled) }));
          return;
        }
        if (arg !== 'on' && arg !== 'off') {
          bridge.notice(tr('cli.tui.suggestUsage'), 'warn');
          return;
        }
        const on = arg === 'on';
        bridge.setSuggestionsEnabled(on);
        try {
          writeSuggestionsToggle(on);
          bridge.notice(tr('cli.tui.suggestSet', { state: label(on) }), 'success');
        } catch (e) {
          bridge.notice(tr('cli.tui.suggestSaveFailed', { state: label(on), error: errText(e, bridge.core) }), 'warn');
        }
        return;
      }
      case '/recap': {
        if (bridge.recap() === 'empty') bridge.notice(tr('cli.tui.recapEmpty'));
        else bridge.notice(tr('cli.tui.recapStarted'));
        return;
      }
      case '/goal': {
        // docs/goal-mode-v1.md §1:无参 = 状态;stop = 停止;其余 = 目标 [时限]
        if (!rest[0]) {
          if (!s.goal) bridge.notice(tr('cli.tui.goalUsage'));
          else bridge.notice(tr('cli.tui.goalStatus', { goal: s.goal.goal, progress: bridge.goalProgressText(s.goal), verdict: s.goal.lastVerdict ? tr('cli.tui.goalVerdict', { verdict: s.goal.lastVerdict }) : '' }));
          return;
        }
        if (rest[0] === 'stop' && rest.length === 1) {
          if (!bridge.stopGoal()) bridge.notice(tr('cli.tui.goalUsage'));
          else if (bridge.getState().goal) bridge.notice(tr('cli.tui.goalStopRequested'));
          return;
        }
        const parsed = parseGoalArgs(rest);
        if (!parsed) {
          bridge.notice(tr('cli.tui.goalUsage'), 'warn');
          return;
        }
        if (bridge.getState().processing) {
          bridge.notice(tr('cli.tui.goalBusy'), 'warn');
          return;
        }
        if (!bridge.startGoal(parsed.goal, parsed.limitMs)) {
          bridge.notice(tr('cli.tui.goalAlready'), 'warn');
          return;
        }
        bridge.notice(tr('cli.tui.goalStarted', { goal: parsed.goal, limit: parsed.limitMs !== null ? tr('cli.tui.goalLimit', { limit: formatDuration(parsed.limitMs) }) : '' }), 'success');
        if (s.permissionMode !== 'free-style') bridge.notice(tr('cli.tui.goalPermWarn'), 'warn');
        return;
      }
      case '/lang': {
        const r = langCommand(rest);
        bridge.notice(r.text, r.tone);
        return;
      }
      case '/thinking':
        bridge.setThinking(rest[0] ? rest[0] === 'on' : !s.thinkingEnabled);
        return;
      default:
        // 含 /clear /compact（core 系统命令；/clear 换新 sessionId，UI 经 session:cleared 同步）与自定义命令
        try {
          const { input, display } = await buildUserInput(text, cwd);
          bridge.sendInput(input, display);
        } catch (e) {
          bridge.notice(tr('cli.tui.imageLoadFailed', { error: errText(e, bridge.core) }), 'error');
        }
    }
  }

  /** Ctrl+V：优先取剪贴板图片（占位符插入），无图回退为剪贴板文本直接插入 */
  async function handlePaste(): Promise<{ insert: string; pad: boolean } | null> {
    try {
      const placeholder = await capturePastedImage();
      if (placeholder) return { insert: placeholder, pad: true };
      const text = await readClipboardText();
      if (text) return { insert: text, pad: false };
      bridge.notice(tr('cli.tui.clipboardEmpty'), 'warn');
      return null;
    } catch (e) {
      bridge.notice(tr('cli.tui.pasteFailed', { error: errText(e, bridge.core) }), 'error');
      return null;
    }
  }

  const pendingTodos = s.todos.filter((t) => t.status !== 'completed').length;
  const permMeta = permissionModeMeta(s.permissionMode);

  // goal 状态行的时间每 30 秒刷新一次(docs/goal-mode-v1.md §3)
  const [goalTick, setGoalTick] = useState(0);
  useEffect(() => {
    if (!s.goal) return;
    const timer = setInterval(() => setGoalTick((x) => x + 1), 30_000);
    return () => clearInterval(timer);
  }, [s.goal !== null]);
  void goalTick;

  // resize 强制重绘脉冲（仅空 transcript 兜底）：ink 对 output === lastOutput 的帧
  // 跳过写屏，且逐行 trimEnd 使行内不可见字符无法制造差异。这里在 redrawNonce 变化
  // 后让帧真实多出一条空行、50ms 后收回——帧行数两次变化即两次写屏。有历史时
  // bridge 走 staticEpoch 重放（重放本身即强制写屏），不会触发本脉冲。
  const [redrawPulse, setRedrawPulse] = useState(false);
  useEffect(() => {
    if (s.redrawNonce === 0) return;
    setRedrawPulse(true);
    const t = setTimeout(() => setRedrawPulse(false), 50);
    return () => clearTimeout(t);
  }, [s.redrawNonce]);

  // ===== 动态帧行预算：总帧高必须 < 终端行数 =====
  // 帧高一旦 ≥ 行数，ink 改走 clearTerminal 全量重写路径（stdoutGuard 会拦截为
  // 视口尾部重绘，无损但降级）。这里统一协调各区块，保证常规小终端下帧恒 < 视口：
  // 降级顺序 thinking → todos → 流式预览收缩/隐藏 → 提示行。各值均为物理行估算，
  // 宁可高估。完整文本在 message:complete 时进 <Static> 落 scrollback，截尾不丢内容。
  const termRows = stdout?.rows ?? 24;
  const termColumns = stdout?.columns ?? 80;
  const showThinking = !btwFocused && !active && s.streamThinkingChars > 0 && termRows >= 16;
  // todos 块最多 1(margin)+6+1(溢出行) = 8 行；小终端整块隐藏（状态栏 todoStat 兜底）
  const showTodos = !btwFocused && !active && s.todos.length > 0 && termRows >= 20;
  // 固定占用 = 状态栏 2 + processing 1 = 3，预览自身装饰 2（margin + 截断提示），余量 2（状态栏折行等），
  // todos 8、thinking 1；processing 中输入框仍显示（注入用）：边框 2 + 输入行 2 + 权限行 1 + 提示行 1 再扣 6
  const showHint = termRows >= 14; // 输入框下的快捷键提示行
  const previewBudget = termRows - 8 - (showTodos ? 8 : 0) - (showThinking ? 1 : 0) - (s.processing ? 5 + (showHint ? 1 : 0) : 0);
  // 宽度扣除左侧 bullet 缩进（2 列），物理行估算才不至于低估折行。
  // 预览折行不能交给 ink：ink 记账行数一旦少于终端实际渲染行数，每帧就少擦一行，
  // 帧顶行（thinking 指示）会随每次重绘漏一份进 scrollback，表现为
  // "✻ thinking…（N chars）" 重复堆积。两处已知偏差（组合 emoji 计宽、yoga 小数
  // 宽度取整）见 hardWrapByWidth 注释——这里先按保守口径预折行，再以显式整数
  // 宽度定宽内容列，双保险让 ink 与终端的行数记账严格一致。
  // 下限 1 而非 20：这是布局定宽，bullet(2) + 内容列必须 ≤ 终端宽度，否则极窄
  // 终端下 yoga 再次收缩出小数宽度，重新引入折行记账偏差（20 只是估算函数
  // 内部的兜底口径，不适用于布局）
  const previewWidth = Math.max(1, termColumns - 2);
  const streamPreview =
    !btwFocused && !active && s.streamText && previewBudget >= 3
      ? tailByRows(hardWrapByWidth(renderMarkdown(s.streamText), previewWidth), previewBudget, previewWidth)
      : null;

  const btwWidth = Math.max(1, termColumns - 2);
  const btwLocale = tr('cli.btw.readOnly');
  // Main streaming/status updates must not rewrap retained side-chat tool output.
  const btwRows = useMemo(() => btwFocused ? btwPanelRows(s.btw, btwWidth, tr) : [], [btwFocused, s.btw, btwWidth, btwLocale]);
  const btwLines = btwRows.map(row => row.text);
  const btwBodyRows = termRows < 16 ? 2 : Math.max(2, Math.min(Math.floor(termRows / 2) - 2, termRows - 12));
  const selectedBtw = s.btw.threads.find(thread => thread.threadId === s.btw.selected);
  const btwStart = s.btw.mode === 'list'
    ? Math.max(0, Math.min(s.btw.listIndex, btwLines.length - btwBodyRows))
    : Math.min(s.btw.scroll ?? Math.max(0, btwLines.length - btwBodyRows), Math.max(0, btwLines.length - btwBodyRows));
  const btwText = s.btw.threads.length || s.btw.error ? btwLines.slice(btwStart, btwStart + btwBodyRows).join('\n') : hardWrapByWidth(tr('cli.btw.empty'), btwWidth).split('\n').slice(0, btwBodyRows).map(line => clipToWidth(line, btwWidth)).join('\n');

  return (
    <Box flexDirection="column">
      {/* key=staticEpoch：resize 后重挂，把行级裁剪过的尾部快照（epochItems）按新宽度
          重放回视口，其后新完成的条目从 epochBase 起继续追加（bridge.refreshAfterResize）。
          重挂会把重放条目再次累积进 ink 的 fullStaticOutput，超高帧分支由 stdoutGuard
          拦截，不会因此重复灌入 scrollback */}
      <Static key={s.staticEpoch} items={[...s.epochItems, ...s.items.slice(s.epochBase)]}>
        {(item, i) => <ItemView key={i} item={item} />}
      </Static>

      {showThinking ? (
        <Text dimColor italic>
          {G.think} {t('cli.tui.thinkingStream', { chars: s.streamThinkingChars })}
        </Text>
      ) : null}
      {streamPreview ? (
        <Box marginTop={1} flexDirection="column">
          {streamPreview.truncated ? (
            <Text dimColor>{'  ' + tr('cli.tui.previewTail')}</Text>
          ) : null}
          <Box>
            <Text color={theme.assistant}>{G.bullet} </Text>
            <Box flexDirection="column" width={previewWidth}>
              <Text>{streamPreview.text}</Text>
            </Box>
          </Box>
        </Box>
      ) : null}

      {active?.kind === 'permission' ? <PermissionCard data={active.data} respond={active.respond} /> : null}
      {active?.kind === 'question' ? <QuestionCard data={active.data} respond={active.respond} /> : null}
      {active?.kind === 'form' ? <FormCard data={active.data} respond={active.respond} /> : null}
      {active?.kind === 'prompt' ? <PromptCard question={active.question} respond={active.respond} cancel={active.cancel} /> : null}
      {active?.kind === 'select' ? <SelectCard question={active.question} options={active.options} respond={active.respond} /> : null}

      {showTodos ? (
        <Box flexDirection="column" marginTop={1}>
          {s.todos.slice(0, 6).map((t, i) => {
            const mark = t.status === 'completed' ? G.todoDone : t.status === 'in_progress' ? G.todoDoing : G.todoPending;
            // 单行裁剪：长 todo 折行会撑高动态帧（帧高 ≥ 视口即触发 clearTerminal 路径）
            const text = (t.status === 'in_progress' ? t.activeForm : t.content).replace(/\s+/g, ' ');
            return (
              <Text key={i} dimColor>
                {`  ${mark} ${clipToWidth(text, termColumns - 8)}`}
              </Text>
            );
          })}
          {s.todos.length > 6 ? <Text dimColor>{'  ' + tr('cli.tui.todoMore', { count: s.todos.length })}</Text> : null}
        </Box>
      ) : null}

      <StatusBar
        compact={btwFocused || active?.kind === 'select'}
        cwd={cwd}
        modelName={s.modelName}
        usage={s.usage}
        thinkingEnabled={s.thinkingEnabled}
        compacting={s.compacting}
        extStatus={s.divergePending ? tr(s.divergeCommitting ? 'cli.diverge.committing' : 'cli.diverge.pending') : [s.extStatus, !s.btw.open && (s.btw.running || s.btw.unread) ? 'BTW •' : ''].filter(Boolean).join(' · ')}
        todoStat={s.todos.length ? `${s.todos.length - pendingTodos}/${s.todos.length}` : undefined}
        bgStat={s.bgRunning ? String(s.bgRunning) : undefined}
      />
      {redrawPulse ? <Text> </Text> : null}

      {s.processing && !active && s.runningTool ? <ToolRunningLine title={s.runningTool.title} startedAt={s.runningTool.startedAt} lastLine={s.runningTool.lastLine} columns={termColumns} compact={btwFocused} /> : null}
      {s.processing && !active && !s.runningTool ? <ProcessingLine /> : null}
      {shellCmd && !active ? <ShellRunningLine cmd={shellCmd} /> : null}
      {btwFocused ? (
        <Box flexDirection="column">
          <Text color={theme.accent}>{clipToWidth(`BTW #${s.btw.selected?.slice(0, 6) ?? '—'} · ${tr('cli.btw.readOnly')} · #${selectedBtw?.anchor.checkpointId.slice(0, 6) ?? '—'}${selectedBtw && s.btw.latestCheckpointId && selectedBtw.anchor.checkpointId !== s.btw.latestCheckpointId ? ' · ' + tr('cli.btw.stale') : ''}`, termColumns)}</Text>
          <Text>{s.btw.threads.length || s.btw.error ? btwRows.slice(btwStart, btwStart + btwBodyRows).map((row, index) => (
            <Text key={btwStart + index} bold={row.kind === 'question'} color={row.kind === 'error' ? theme.danger : row.kind === 'body' ? undefined : theme.accent} dimColor={row.kind === 'divider'}>
              {index > 0 ? '\n' : ''}{row.text}
            </Text>
          )) : btwText}</Text>
          {termRows >= 16 ? <Text dimColor>{clipToWidth(tr(s.btw.mode === 'list' ? 'cli.btw.listHint' : 'cli.btw.hint') + (s.btw.unread ? ' •' : ''), termColumns)}</Text> : null}
        </Box>
      ) : null}
      {/* 处理中输入框不再隐藏：文本提交经 core 排队、本批工具调用结束后注入；交互卡 / 本地提交中仍隐藏 */}
      {!active && !submitting && (!btwFocused || s.btw.mode === 'detail') ? (
        <Box flexDirection="column">
          <Box borderStyle={btwFocused && termRows < 12 ? undefined : G.border} borderColor={theme.muted} paddingX={btwFocused && termRows < 12 ? 0 : 1}>
            <Box flexGrow={1}>
              <LineInput
                key={btwFocused ? `btw:${s.sessionId}:${s.btw.selected}` : 'main'}
                prompt={btwFocused ? '> ' : undefined}
                maxRows={btwFocused ? (termRows < 12 ? 1 : 2) : undefined}
                history={btwFocused ? [] : inputHistory}
                panelArrows={btwFocused}
                placeholder={btwFocused ? tr('cli.btw.readOnly') : s.processing ? tr('cli.tui.placeholderProcessing') : (s.suggestion ?? tr('cli.tui.placeholder'))}
                tabFill={btwFocused || s.processing ? undefined : (s.suggestion ?? undefined)}
                commands={btwFocused ? [] : [...slashCommands, ...programCommandNames]}
                completePaths={btwFocused ? undefined : (prefix) => completeFilePaths(prefix, cwd)}
                onSubmit={(v) => void handleSubmit(v)}
                onPaste={btwFocused ? async () => { const text = await readClipboardText(); return text ? { insert: text, pad: false } : null; } : handlePaste}
                store={btwFocused ? bridge.btw.draft() : draftRef.current}
              />
            </Box>
          </Box>
          {/* 权限模式状态行：常驻（不受 showHint 行预算裁剪），Shift+Tab 循环 */}
          {!btwFocused ? <Text>
            <Text color={theme[permMeta.tone]}>{`  ${G.permMode} ${permMeta.label}`}</Text>
            <Text dimColor>{`${G.sep}Shift+Tab switch`}</Text>
            {s.goal ? <Text color={theme.accent}>{`${G.sep}${G.goal} ${tr('cli.tui.goalLine')}${G.sep}${bridge.goalProgressText(s.goal)}`}</Text> : null}
          </Text> : null}
          {showHint && !btwFocused ? (
            <Text dimColor>
              {s.processing
                ? '  ' + tr('cli.tui.hintProcessing', { sep: G.sep, sep2: G.sep, updown: G.updown, sep3: G.sep })
                : '  ' + tr('cli.tui.hint', { sep: G.sep, updown: G.updown, sep2: G.sep, sep3: G.sep })}
            </Text>
          ) : null}
        </Box>
      ) : null}
    </Box>
  );
}
