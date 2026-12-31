/**
 * atomix 交互 REPL（M0：readline 版；M1 迁移 React Ink）
 *
 * AtomixCore 单目录模式：agentDataDir 缺省 = workingDir = cwd；
 * 项目协议 = cwd/AGENTS.md，人设 / 记忆走 ~/.atomix（docs/memory-v1.md）。
 *
 * 事件 → 渲染映射见 dev-plan §4。
 */
import { resumeTimer } from './resumeTiming';
import { errText } from './errText';
import { resumeCommand } from './resumeCommand';
import * as readline from 'readline';
import type {
  SessionErrorData,
  SessionInterruptedData,
  InputInjectedData,
  InputDroppedData,
  SessionClearedData,
  StateUpdateData,
  TextChunkData,
  ThinkingChunkData,
  MessageCompleteData,
  ToolExecutionCompleteData,
  ToolExecutionErrorData,
  ToolPermissionRequestData,
  AskQuestionRequestData,
  FormRequestData,
  TodosUpdateData,
  ConversationUsageData,
  CompactStartData,
  CompactExecData,
  TaskAgentStartData,
  TaskAgentEndData,
  Usage,
} from 'atomix-core/event';
import type { Locale } from 'atomix-core';
import { getAtomixRoot } from './paths';
import { applyConfiguredTheme, memoryStatusLine } from './appConfig';
import { langCommand } from './locale';
import { ensureModelConfigured, modelCommand } from './modelWizard';
import { makeCancellableAsk, AskCancelled } from './cancellableAsk';
import { ReplBtwStream } from './replBtwStream';
import { BtwController } from './tui/btwController';
import { btwPanelLines, btwThreadSummary, btwStatusLabel } from './tui/btwPanel';
import { skillsCommand } from './skills';
import { agentsCommand } from './agents';
import { harnessCommand, getActiveHarnessName, isHarnessOverridden, harnessMemoryOverride, harnessPersonaOverride, getActivePersonaFile, modelStatusLine, effectiveModels, appliedThinking, thinkingStatusLine, temperatureStatusLine } from './harness';
import { createSessionCore, startSession, discardSessionCore, toTaskInfo } from './session';
import { bashesCommand } from './bashesCommand';
import { memoryCommand } from './memoryCommand';
import { mcpCommand } from './mcpInherit';
import { marketplaceCommand } from './marketplaceCommand';
import { listSessions, loadReplay, sessionDescription } from './resume';
import { switchSession } from './sessionSwitch';
import { takeoverNotice, isYes } from './sessionTakeover';
import { installTerminationCleanup } from './terminationCleanup';
import { loadSlashCommands, commandCollisionReporter, expandSlashInput, commandHelpLines, usageLine } from './slashCommands';
import { parseBangCommand, splitBangInput, runShellCommand, truncateLines, summarizeShellResult, type TimeoutAction } from './shellRun';
import { completeFilePaths } from './fileCompletion';
import { nextPermissionMode, permissionModeMeta, parsePermissionMode, describePermissionModes, PERMISSION_MODE_ORDER, type PermissionMode } from './permissionMode';
import {
  gray,
  red,
  green,
  yellow,
  cyan,
  bold,
  dim,
  truncate,
  renderPermissionContent,
  usageIndicator, paintNotice, cacheStatusText,} from './ui';
import { tFor } from './errText';
import { VERSION } from './version';
import { ReplInputOwners, replLineRoute, type ReplInputOwner } from './replInputOwner';
import { questionWithPaste, captureReplDraft, restoreReplDraft } from './replDraft';
import { pickDivergeCheckpoint } from './checkpointPicker';
import { replCompletion } from './replCompletion';

const MAIN = 'main';

export interface ReplOptions {
  resumeSessionId?: string;
  /** 会话级 harness 覆盖（cli --harness；不读写项目态） */
  harness?: string;
  /** 初始权限模式（cli --permission-mode；缺省 step-by-step） */
  permissionMode?: PermissionMode;
  /** 界面语言(cli.ts 已 setLocale;这里只透传给会话) */
  locale?: Locale;
}

export async function startRepl(cwd: string, options: ReplOptions = {}): Promise<void> {
  const endStartup = resumeTimer('REPL startup to prompt loop');
  const { resumeSessionId } = options;
  const tr = tFor(options.locale); // 会话语言(cli.ts 已 setLocale;未传则进程默认)
  applyConfiguredTheme();
  // 装配走 session.ts 两段式（docs/session-api-v1.md §4）：先建 core 跑模型向导，再 startSession
  const handle = createSessionCore({ cwd, interactive: true, permissionMode: options.permissionMode, locale: options.locale });
  const { core, appConfig } = handle;

  const reportCommandCollisions = commandCollisionReporter(command => {
    printMainNotice(() => console.log(yellow(tr('cli.command.customShadowed', { cmd: command }))));
  });
  let slashCommands: string[] = []; // 启动时加载（内建 + 自定义），供 Tab 补全与前缀展开
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    // Tab 补全：整行还只是命令 token（/xx，无空格）时补全 slash 命令；
    // 行尾 token 形如 @路径（@ 前为行首或空白，与 core fileReference 判定一致）时补全工作目录文件
    completer: (line: string): [string[], string] => {
      const owner = inputOwners.current === 'interaction' ? 'interaction' : btw.get().open ? 'btw' : inputOwners.current;
      return replCompletion(line, owner, slashCommands, prefix => completeFilePaths(prefix, cwd).map(item => item.insert));
    },
  });
  let pasting = false;
  if (process.stdin.isTTY && process.stdout.isTTY) {
    process.stdout.write('\x1b[?2004h');
    process.once('exit', () => process.stdout.write('\x1b[?2004l'));
  }
  let rlClosed = false;
  let shuttingDown = false;
  // stdin EOF（管道输入耗尽 / Ctrl+D）→ 优雅退出；已关闭后 ask 挂起等待 shutdown 收尾
  rl.on('close', () => {
    rlClosed = true;
    if (!shuttingDown) void shutdown();
  });
  // SIGTERM / SIGHUP:释放会话(写租约)后退出
  const termination = installTerminationCleanup(async () => {
    shuttingDown = true;
    await core.dispose();
  });
  // type-ahead 缓冲：没有 pending question 时（会话初始化/处理中）用户敲的行
  // 会走 'line' 事件而非 question 回调，缓冲起来供下一次 ask 消费，避免静默丢失。
  // 处理中的普通文本改为即时注入（core 排队、本批工具调用结束后拼进对话）；斜杠命令延后处理，缓存的 Shell 输入只回填
  const typeAhead: string[] = [];
  const interactionAhead: string[] = [];
  // readline can emit the rest of a pasted batch before the first question's
  // Promise resumes. Route those lines only after that answer changes focus.
  const afterAnswer: string[] = [];
  let answerPendingDispatch = false;
  const heldDrafts: string[] = [];
  const shellDraftLines: string[] = [];
  const inputOwners = new ReplInputOwners();
  let activePrompt: { controller: AbortController; save: () => void } | null = null;
  let previousBtwFocus = '';
  let previousBtwError: string | null = null;
  const btw = new BtwController(core, view => {
    const focus = `${view.open}:${view.mode}:${view.selected}:${view.expandedTools.join(',')}`;
    if (focus !== previousBtwFocus) {
      previousBtwFocus = focus;
      suspendPrompt();
      if (view.open) console.log(cyan('\n' + btwPanelLines(view, process.stdout.columns ?? 80, tr).join('\n')));
      setTimeout(() => void promptLoop(), 0);
    }
    if (view.error && view.error !== previousBtwError) btwStream.error(view.selected ?? '—', view.error);
    previousBtwError = view.error;
  });
  function suspendPrompt(): void {
    const prompt = activePrompt;
    activePrompt = null;
    prompt?.save();
    prompt?.controller.abort();
  }
  let branchReady = false;
  let divergePending = false;
  let divergeCommitting = false;
  let divergeHold: number | null = null;
  let divergeInterrupted = false;
  let divergeReleasing = false;
  rl.on('line', (l) => {
    if (answerPendingDispatch && inputOwners.current !== 'interaction') { afterAnswer.push(l); return; }
    const t = l.trim();
    const route = replLineRoute({ text: l, owner: inputOwners.current, prompting, branchReady, divergePending, btwMode: btw.get().open });
    // Interaction answers always win, including gaps between questions in one AskUser task.
    if (route === 'interaction') { interactionAhead.push(l); return; }
    if (route === 'btw') { handleBtwInput(t); return; }
    if (divergePending && ['/exit', '/quit', '/q'].includes(t)) { void shutdown(); return; }
    if (route === 'diverge') {
      void handleDiverge(t.split(/\s+/).slice(1));
      return;
    }
    if (route === 'held') { heldDrafts.push(l); return; }
    if (processing && !prompting && t && !t.startsWith('/') && parseBangCommand(l) === null && core.injectUserInput(t)) {
      console.log(gray('  ' + tr('cli.repl.queued', { text: truncate(t, 80) })));
      return;
    }
    typeAhead.push(l);
  });
  const ask = async (q: string, owner: ReplInputOwner = inputOwners.current): Promise<string> => {
    const restore = inputOwners.enter(owner);
    const controller = new AbortController();
    // History swapping relies on one active readline question: focus changes abort
    // the old prompt via suspendPrompt, promptLoop guards re-entry, and interaction
    // tasks are serialized. Restore only after that prompt's finally has settled;
    // a concurrent main ask here would have its new history overwritten on exit.
    const savedHistory = [...((rl as unknown as { history: string[] }).history ?? [])];
    const sideDraft = owner === 'btw' ? btw.draft() : null;
    if (owner !== 'main') (rl as unknown as { history: string[] }).history = owner === 'btw' ? [...btw.history()] : [];
    const prompt = {
      controller,
      save: () => {
        const value = rl.line;
        if (!value) return;
        if (sideDraft) sideDraft.set(captureReplDraft(rl));
        else if (owner === 'main') heldDrafts.push(value);
      },
    };
    if (owner !== 'interaction' && prompting) activePrompt = prompt;
    try {
      const answer = await new Promise<string>((resolve, reject) => {
        if (rlClosed) { reject(new AskCancelled()); return; }
        const buffered = owner === 'interaction' ? interactionAhead.shift() : afterAnswer.shift() ?? (owner === 'main' ? typeAhead.shift() : undefined);
        const mainPrompt = owner === 'main' && prompting;
        if (buffered !== undefined) {
          if (!mainPrompt || parseBangCommand(buffered) === null) {
            process.stdout.write(q + buffered + '\n');
            resolve(buffered);
            return;
          }
          // No editor on a pipe. Never execute, echo or send a queued shell line.
          if (!rl.terminal) {
            console.error(yellow(tr('cli.repl.bangSkipped')));
            resolve('');
            return;
          }
        }
        controller.signal.addEventListener('abort', () => reject(new AskCancelled()), { once: true });
        const receive = (answer: string): void => {
          if (owner !== 'interaction' && prompting) answerPendingDispatch = true;
          resolve(answer);
        };
        if (mainPrompt) {
          questionWithPaste(rl, q, controller.signal, () => pasting, receive);
        } else {
          rl.question(q, { signal: controller.signal }, receive);
        }
        // Unmarked paste and type-ahead lines must never authorize shell execution.
        if (buffered !== undefined) rl.write(buffered);
        else if (sideDraft?.get().value) restoreReplDraft(rl, sideDraft.get());
        else if (mainPrompt && shellDraftLines.length) rl.write(shellDraftLines.shift()!);
        else if (owner === 'main' && heldDrafts.length) rl.write(heldDrafts.splice(0).join(' ').replace(/[\r\n]/g, ' '));
      });
      sideDraft?.clear();
      return answer;
    } finally {
      if (activePrompt === prompt) activePrompt = null;
      if (owner !== 'main') (rl as unknown as { history: string[] }).history = savedHistory;
      restore();
    }
  };
  // 模型向导专用 ask：Esc 取消当前询问（reject AskCancelled，向导捕获后中止）；
  // typeAhead / rlClosed 语义与普通 ask 保持一致
  const { ask: askEsc } = makeCancellableAsk(rl);
  const wizardAsk = (q: string): Promise<string> => {
    if (rlClosed) return new Promise<string>(() => {});
    const buffered = typeAhead.shift();
    if (buffered !== undefined) {
      process.stdout.write(q + buffered + '\n');
      return Promise.resolve(buffered);
    }
    return askEsc(q);
  };
  // 交互串行队列：并行子代理（Task fan-out / AgentTeam）可能同时发起权限/AskUser/表单请求，
  // 而 readline 不支持并发 question——后到的 question 回调会被静默丢弃、其 Promise 永不 resolve，
  // 对应工具调用将永久挂起。整段交互（可能含多次 ask）按到达顺序排队执行。
  let interactionQueue: Promise<void> = Promise.resolve();
  const enqueueInteraction = (task: () => Promise<void>): void => {
    interactionQueue = interactionQueue.then(async () => {
      suspendPrompt();
      await Promise.resolve();
      const restore = inputOwners.enter('interaction');
      try { await task(); }
      finally { interactionAhead.length = 0; restore(); setTimeout(() => void promptLoop(), 0); }
    }).catch((e: unknown) => {
      console.log(red('  ' + tr('cli.repl.interactionFailed', { error: errText(e, core) })));
    });
  };
  // Tool notices share the permission queue so they cannot overwrite an active answer.
  const printMainNotice = (print: () => void): void => {
    const ownerSessionId = sessionId;
    if (btw.get().open || inputOwners.current === 'interaction') enqueueInteraction(async () => {
      if (sessionId === ownerSessionId && !shuttingDown) print();
    });
    else print();
  };

  // ===== 会话状态 =====
  let processing = false;
  let prompting = false;
  let thinkingShown = false;
  let thinkingEnabled = false; // startSession(initHarness)之后再按 appliedThinking 同步,此刻 harness 尚未应用
  let permissionMode: PermissionMode = handle.permissionMode; // core 已按此构造;UI 镜像同源
  let sessionId = '';
  let lastUsage: Usage | null = null;
  // ! 直通命令运行中的强杀入口（Esc/Ctrl+C 触发）
  let shellKill: (() => void) | null = null;

  // ===== 中断：Esc 中断当前轮，Ctrl+C 处理中=中断 / 空闲=退出；! 命令运行中两者均为强杀 =====
  readline.emitKeypressEvents(process.stdin);
  if (process.stdin.isTTY) process.stdin.setRawMode(true);
  const setPermissionMode = (mode: PermissionMode): void => {
    if (mode === permissionMode) return;
    permissionMode = mode;
    core.updatePermissionMode(mode);
    const meta = permissionModeMeta(mode);
    const line = '  ' + tr('cli.repl.permModeSet', { label: meta.label, hint: meta.hint });
    console.log(meta.tone === 'warning' ? yellow(line) : gray(line));
  };
  process.stdin.on('keypress', (_str, key) => {
    if (key?.name === 'paste-start') pasting = true;
    if (key?.name === 'paste-end') pasting = false;
    if (btw.get().open && inputOwners.current !== 'interaction') {
      if (key?.name === 'escape') { suspendPrompt(); btw.escape(); setTimeout(() => void promptLoop(), 0); }
      return;
    }
    // Shift+Tab（\x1b[Z）：循环权限模式；readline 自身对 tab 只在有补全候选时才改行，空行/普通输入下无副作用
    if (key?.name === 'tab' && key.shift) {
      setPermissionMode(nextPermissionMode(permissionMode));
      if (prompting) rl.prompt(true); // 主提示挂起中：重画提示符与已输入内容
      return;
    }
    if (key?.name !== 'escape') return;
    if (divergePending && inputOwners.current !== 'interaction') { core.cancelDiverge(); return; }
    if (shellKill) shellKill();
    else if (processing) core.interruptSession();
  });
  rl.on('SIGINT', () => {
    if (btw.get().open && inputOwners.current !== 'interaction') { suspendPrompt(); btw.escape(); setTimeout(() => void promptLoop(), 0); return; }
    if (divergePending) { divergeInterrupted = true; core.cancelDiverge(); session.interrupt(); return; }
    if (shellKill) shellKill();
    else if (processing) core.interruptSession();
    else void shutdown();
  });

  async function shutdown(): Promise<never> {
    console.log(gray('\nbye'));
    return exitRepl(0);
  }

  // All explicit REPL exits share cleanup and signal precedence. Set the flag
  // before closing readline so initialization failures cannot also start shutdown(0).
  async function exitRepl(code: number): Promise<never> {
    btwStream.dispose();
    shuttingDown = true;
    if (!rlClosed) rl.close();
    try {
      await discardSessionCore(handle);
    } catch {
      // 一次性资源，失败可忽略
    }
    // A signal received while dispose was pending owns the exit status.
    await termination.settled();
    termination.uninstall();
    process.exit(code);
  }

  const btwStream = new ReplBtwStream(outputs => {
    suspendPrompt();
    for (const output of outputs) {
      if (output.kind === 'error') {
        console.log(red(`\n[BTW #${output.threadId.slice(0, 6)}] ${output.text}`));
        continue;
      }
      const label = output.kind === 'reset' ? tr('cli.btw.retryOutput') : output.kind === 'ended' ? btwStatusLabel(output.text, tr) : tr('cli.btw.streaming');
      console.log(cyan(`\n[BTW #${output.threadId.slice(0, 6)} · ${label}]`));
      if (output.kind === 'text') console.log(output.text);
    }
    setTimeout(() => void promptLoop(), 0);
  }, () => !rlClosed && inputOwners.current !== 'interaction');

  // ===== 事件 → 渲染 =====
  let mainStreamHidden = false;

  core.on<StateUpdateData>('state:update', ({ state }) => {
    processing = state === 'processing';
    if (state === 'idle') setTimeout(() => void promptLoop(), 50);
  });

  core.on<ThinkingChunkData>('message:thinking:chunk', ({ delta }) => {
    if (btw.get().open || mainStreamHidden || inputOwners.current === 'interaction') return;
    if (!thinkingShown) {
      process.stdout.write(gray('\n✻ thinking '));
      thinkingShown = true;
    }
    process.stdout.write(dim(gray(delta || '')));
  });

  core.on<TextChunkData>('message:text:chunk', ({ delta }) => {
    if (btw.get().open || mainStreamHidden || inputOwners.current === 'interaction') { mainStreamHidden = true; return; }
    if (thinkingShown) {
      process.stdout.write('\n');
      thinkingShown = false;
    }
    process.stdout.write(delta || '');
  });

  core.on<MessageCompleteData>('message:complete', (d) => {
    if (d.agentId !== MAIN) return;
    thinkingShown = false;
    if (mainStreamHidden) {
      mainStreamHidden = false;
      printMainNotice(() => { if (d.content) console.log(`\n[${MAIN}]\n${d.content}`); });
      return;
    }
    printMainNotice(() => process.stdout.write('\n'));
  });

  core.on<ToolExecutionCompleteData>('tool:execution:complete', (d) => {
    const sub = d.agentId !== MAIN ? `[${d.agentId.slice(0, 6)}] ` : '';
    printMainNotice(() => console.log(gray(truncate(`  ✓ ${sub}${d.title}${d.summary ? ' — ' + d.summary : ''}`, 160))));
  });

  core.on<ToolExecutionErrorData>('tool:execution:error', (d) => {
    printMainNotice(() => console.log(red(truncate(`  ✗ ${d.toolName}: ${d.content}`, 300))));
  });

  // 权限卡：Edit/Write 的 content 是结构化 patch，按 diff 着色渲染
  core.on<ToolPermissionRequestData>('tool:permission:request', (d) => enqueueInteraction(async () => {
    console.log('\n' + yellow(tr('cli.repl.permRequest', { tool: d.toolName })) + (d.title ? ` ${bold(d.title)}` : ''));
    console.log(renderPermissionContent(d.content));
    const ans = (await ask(yellow('  ' + tr('cli.repl.permPrompt')))).trim();
    const map: Record<string, string> = { '': 'agree', y: 'agree', yes: 'agree', a: 'allow', n: 'refuse', no: 'refuse' };
    // agentId：并行子代理并发请求同名工具权限时的精确匹配键（sema-core >= 1.1.0）
    core.respondToToolPermission({ toolName: d.toolName, selected: map[ans.toLowerCase()] ?? ans, agentId: d.agentId });
  }));

  // AskUser：单/多选选择器 + 自由文本
  core.on<AskQuestionRequestData>('ask:question:request', (d) => enqueueInteraction(async () => {
    const answers: Record<string, string> = {};
    for (const q of d.questions) {
      console.log('\n' + cyan(`? ${q.header ? `[${q.header}] ` : ''}${q.question}`));
      q.options.forEach((o, i) =>
        console.log(`    ${i + 1}. ${o.label}` + (o.description ? gray(' — ' + o.description) : '')),
      );
      const hint = q.multiSelect ? tr('cli.repl.answerHintMulti') : tr('cli.repl.answerHint');
      const raw = (await ask(cyan('  ' + tr('cli.repl.answerPrompt', { hint })))).trim();
      const picks = raw
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
        .map((p) => {
          const n = Number(p);
          return Number.isInteger(n) && n >= 1 && n <= q.options.length ? q.options[n - 1].label : p;
        });
      answers[q.question] = picks.join(',') || raw;
    }
    core.respondToAskQuestion({ agentId: d.agentId, answers });
  }));

  // FormUI：逐字段问答式降级渲染（editable_table 保留默认行）
  core.on<FormRequestData>('form:request', (d) => enqueueInteraction(async () => {
    console.log('\n' + cyan(tr('cli.repl.formTitle', { title: d.title })));
    const values: Record<string, unknown> = {};
    for (const f of d.fields) {
      if (f.type === 'static_text') {
        console.log(gray('  ' + f.text));
        continue;
      }
      const label = `${f.label}${f.required ? '*' : ''}`;
      switch (f.type) {
        case 'select':
        case 'radio': {
          f.options.forEach((o, i) => console.log(`    ${i + 1}. ${o.label}`));
          const raw = (await ask(cyan('  ' + tr('cli.repl.formSelect', { label })))).trim();
          const n = Number(raw);
          values[f.key] =
            Number.isInteger(n) && n >= 1 && n <= f.options.length ? f.options[n - 1].value : (f.default ?? raw);
          break;
        }
        case 'multiselect': {
          f.options.forEach((o, i) => console.log(`    ${i + 1}. ${o.label}`));
          const raw = (await ask(cyan('  ' + tr('cli.repl.formMultiSelect', { label })))).trim();
          values[f.key] = raw
            .split(',')
            .map((s) => Number(s.trim()))
            .filter((n) => Number.isInteger(n) && n >= 1 && n <= f.options.length)
            .map((n) => f.options[n - 1].value);
          break;
        }
        case 'checkbox': {
          const raw = (await ask(cyan('  ' + tr('cli.repl.formCheckbox', { label, def: f.default ? 'y' : 'n' })))).trim().toLowerCase();
          values[f.key] = raw ? raw === 'y' || raw === 'yes' : !!f.default;
          break;
        }
        case 'number':
        case 'slider': {
          const raw = (await ask(cyan('  ' + tr('cli.repl.formNumber', { label, def: f.default !== undefined ? tr('cli.repl.formDefault', { value: f.default }) : '' })))).trim();
          values[f.key] = raw === '' ? f.default : Number(raw);
          break;
        }
        case 'editable_table': {
          console.log(gray('  ' + tr('cli.repl.formTableUnsupported')));
          values[f.key] = f.rows ?? [];
          break;
        }
        default: {
          // text / textarea / date
          const def = f.default;
          const raw = await ask(cyan(`  ${label}${def ? tr('cli.repl.formDefaultBracket', { value: def }) : ''}: `));
          values[f.key] = raw.trim() === '' ? (def ?? '') : raw;
        }
      }
    }
    core.respondToForm({ agentId: d.agentId, values, submitted: true });
  }));

  core.on<TodosUpdateData>('todos:update', (todos) => {
    if (!todos?.length) return;
    const lines = todos.map(t => {
      const mark = t.status === 'completed' ? green('☑') : t.status === 'in_progress' ? yellow('◐') : gray('☐');
      return `    ${mark} ${t.status === 'in_progress' ? t.activeForm : t.content}`;
    });
    printMainNotice(() => console.log([gray('  ┄ todos'), ...lines].join('\n')));
  });

  // conversation:usage/compact:* 现在子代理也会触发（带 agentId），主会话展示只认 main
  const isMainEvent = (agentId?: string) => !agentId || agentId === MAIN;

  core.on<ConversationUsageData>('conversation:usage', (d) => {
    if (isMainEvent(d.agentId)) lastUsage = d.usage;
  });

  core.on<CompactStartData>('compact:start', (d) => printMainNotice(() => {
    if (isMainEvent(d.agentId)) console.log(gray('\n' + tr('cli.repl.compactStart', { count: d.messageCount })));
    else console.log(gray('  ' + tr('cli.repl.compactSub', { agent: d.agentId!.slice(0, 6) })));
  }));

  core.on<CompactExecData>('compact:exec', (d) => printMainNotice(() => {
    if (!isMainEvent(d.agentId)) return; // 子代理压缩结果并入其结束摘要，不单独刷屏
    if (d.errMsg) console.log(red(tr('cli.repl.compactFailed', { error: d.errMsg })));
    else if (d.skipped) console.log(gray(tr('cli.repl.compactSkipped', { reason: d.skipped })));
    else
      console.log(
        gray(tr('cli.repl.compactDone', { before: d.tokenBefore, after: d.tokenCompact, rate: Math.round(d.compactRate * 100) })),
      );
  }));

  core.on<TaskAgentStartData>('task:agent:start', (d) => printMainNotice(() => {
    console.log(gray('  ' + tr('cli.repl.subagentStart', { type: d.subagent_type, desc: d.description })));
  }));

  core.on<TaskAgentEndData>('task:agent:end', (d) => printMainNotice(() => {
    console.log(gray('  ' + tr('cli.repl.subagentEnd', { status: d.status, content: d.content })));
  }));

  core.on<SessionInterruptedData>('session:interrupted', (d) => printMainNotice(() => {
    if (d.agentId === MAIN) console.log(yellow('\n' + tr('cli.repl.interrupted')));
  }));

  core.on<InputInjectedData>('input:injected', (d) => printMainNotice(() => {
    if (d.agentId === MAIN) console.log(gray(d.mode === 'tool_result' ? '  ' + tr('cli.repl.injectedToolResult') : '  ' + tr('cli.repl.injectedContinue')));
  }));

  core.on<InputDroppedData>('input:dropped', (d) => printMainNotice(() => {
    if (d.agentId !== MAIN) return;
    const why = d.reason === 'interrupted' ? tr('cli.repl.dropInterrupted') : tr('cli.repl.dropEnded');
    console.log(yellow('  ' + tr('cli.repl.dropped', { count: d.texts.length, why, texts: truncate(d.texts.join(tr('cli.tui.textSep')), 120) })));
  }));

  // /clear 走 core 系统命令:清空上下文并换新 sessionId(旧会话历史文件保留,可 /resume)
  core.on<SessionClearedData>('session:cleared', (d) => {
    sessionId = d.sessionId;
    lastUsage = d.usage;
    printMainNotice(() => console.log(green('\n  ' + tr('cli.repl.cleared', { session: d.sessionId, prev: d.previousSessionId ? tr('cli.repl.clearedPrev', { prev: d.previousSessionId }) : '' }))));
  });

  core.on<SessionErrorData>('session:error', (d) => printMainNotice(() => {
    console.log(red('\n' + tr('cli.repl.sessionError', { type: d.type, message: d.error?.message ?? d.error?.code ?? '' })));
  }));

  // ===== 输入循环 =====

  function promptStr(): string {
    const usage = usageIndicator(lastUsage);
    return `\n${cyan('atomix')}${usage ? ' ' + usage : ''} ${gray('❯')} `;
  }

  async function handleDiverge(args: string[]): Promise<void> {
    if (args.length === 1 && args[0] === '--cancel') { core.cancelDiverge(); return; }
    if (divergePending) { console.log(gray(tr(divergeCommitting ? 'cli.diverge.committing' : 'cli.diverge.pending'))); return; }
    let checkpointId: string | undefined;
    if (args.length === 2 && args[0] === '--at') checkpointId = args[1];
    else if (args.length === 1 && args[0] === '--pick') {
      // A picker must not steal a question that may arrive from a running tool batch.
      if (processing) { console.log(yellow(tr('cli.tui.busyCommand', { cmd: '/diverge --pick' }))); return; }
      try {
        checkpointId = await pickDivergeCheckpoint(core, async (title, choices) => {
          choices.forEach((choice, index) => console.log(`  ${index + 1}. ${choice.label}${choice.hint ? '\n     ' + choice.hint : ''}`));
          const pick = Number((await ask(title + ' > ', 'interaction')).trim());
          return Number.isInteger(pick) ? choices[pick - 1]?.value : undefined;
        }, tr);
      } catch (error) {
        if (!(error instanceof AskCancelled)) printMainNotice(() => console.log(red(errText(error, core))));
        return;
      }
      if (!checkpointId) return;
    } else if (args.length) { console.log(yellow(tr('cli.cmd.diverge.usage'))); return; }
    if (!branchReady) return;
    divergeInterrupted = false;
    try {
      divergeHold = session.holdForDiverge();
      divergePending = true;
      heldDrafts.push(...typeAhead.splice(0), ...afterAnswer.splice(0));
      core.requestDiverge({ checkpointId });
    }
    catch (error) {
      console.log(red(errText(error, core)));
      await releaseBranchInput();
    }
  }

  async function releaseBranchInput(completed = false): Promise<void> {
    const hold = divergeHold;
    if (hold === null || divergeReleasing) return;
    divergeReleasing = true;
    const disposition = completed || divergeInterrupted ? 'draft' : 'restore';
    try {
      const held = await session.releaseDivergeHold(hold, disposition);
      if ((held.disposition ?? disposition) === 'draft') heldDrafts.push(...held.segments.map(segment => segment.text));
      divergeHold = null;
      divergePending = false;
      divergeCommitting = false;
      setTimeout(() => void promptLoop(), 0);
    } catch (error) {
      printMainNotice(() => console.log(red(errText(error, core))));
    } finally { divergeReleasing = false; }
  }

  function handleBtwInput(raw: string): void {
    if (!raw.trim()) { setTimeout(() => void promptLoop(), 0); return; }
    if (/^\/btw(?:\s|$)/.test(raw)) btw.command(raw);
    else if (btw.get().mode === 'list' && /^\d+$/.test(raw)) {
      const thread = btw.get().threads[Number(raw) - 1];
      if (thread) btw.open(thread.threadId);
    } else btw.input(raw);
    if (btw.get().mode === 'list') {
      const threads = btw.get().threads;
      if (!threads.length) console.log(gray(tr('cli.btw.empty')));
      threads.forEach((thread, index) => console.log(`${index + 1}. ${btwThreadSummary(thread, tr)}`));
    }
    setTimeout(() => void promptLoop(), 0);
  }

  async function promptLoop(): Promise<void> {
    if (rlClosed || prompting || (processing && !btw.get().open) || divergePending || inputOwners.current === 'interaction') return;
    prompting = true;
    const side = btw.get().open;
    let input: string;
    try {
      const label = side ? `\n[BTW #${btw.get().selected?.slice(0, 6) ?? 'history'} ${tr('cli.btw.readOnly')}] > ` : promptStr();
      input = await ask(label, side ? 'btw' : 'main');
    } catch (error) {
      if (!(error instanceof AskCancelled)) console.log(red(errText(error, core)));
      return;
    } finally { prompting = false; answerPendingDispatch = false; }
    if (side) handleBtwInput(input.trim());
    else await handleInput(input);
  }

  function printHelp(): void {
    // 命令部分从 COMMANDS 表生成(i18n-v1 §7),其余交互说明留待 M4 迁表
    console.log(gray(
      [
        ...commandHelpLines('repl', core),
        tr('cli.help.replCompletion'),
        tr('cli.help.replBang'),
        tr('cli.help.replAt'),
        tr('cli.help.replProcessing'),
      ].map((l) => '  ' + l).join('\n'),
    ));
  }

  async function runBang(cmd: string): Promise<void> {
    console.log(gray('  ' + tr('cli.repl.bangRunning')));
    try {
      const r = await runShellCommand(cmd, {
        cwd,
        registerKill: (k) => (shellKill = k),
        // 不走通用 ask：需要 signal 撤销——询问期间进程退出/被 Esc 强杀时清掉 pending question
        onTimeout: ({ signal }) =>
          new Promise<TimeoutAction>((resolve) => {
            const map = (raw: string): TimeoutAction => {
              const a = raw.trim().toLowerCase();
              return a === 'k' ? 'kill' : a === 'b' ? 'detach' : 'wait';
            };
            signal.addEventListener(
              'abort',
              () => {
                process.stdout.write('\n');
                resolve('wait'); // 询问已撤销，返回值不再被消费
              },
              { once: true },
            );
            const buffered = typeAhead.shift();
            if (buffered !== undefined) return resolve(map(buffered));
            if (rlClosed) return; // 永不作答；进程退出时经 abort 收尾
            rl.question(yellow('  ' + tr('cli.repl.bangTimeoutPrompt', { cmd })), { signal }, (ans) =>
              resolve(map(ans)),
            );
          }),
      });
      const { text: body } = truncateLines(r.output);
      console.log(body ? body.replace(/^/gm, '  ') : gray('  ' + tr('cli.repl.noOutput')));
      const { text: footer, error } = summarizeShellResult(r);
      console.log(error ? red(`  ${footer}`) : gray(`  ${footer}`));
    } finally {
      shellKill = null;
    }
  }

  async function handleInput(submitted: string): Promise<void> {
    const raw = submitted.trim();
    if (!raw) return void promptLoop();
    if (divergePending && !/^\/diverge(?:\s|$)/.test(raw) && !['/exit', '/quit', '/q'].includes(raw)) {
      heldDrafts.push(submitted);
      console.log(yellow(tr('cli.diverge.blocked')));
      return;
    }
    // ! 直通命令：在 slash 前缀展开之前拦截（! 开头不参与命令匹配）
    const bang = splitBangInput(submitted);
    if (bang !== null) {
      // readline submits embedded newlines on write. Restore one line per explicit Enter.
      if (bang.draft) shellDraftLines.push(...bang.draft.split(/\r\n?|\n/));
      if (!bang.command) console.log(gray('  ' + usageLine('cli.usage.bang', core)));
      else await runBang(bang.command);
      return void promptLoop();
    }
    // 命令前缀匹配：唯一前缀展开为完整命令（如 /st → /status），歧义时提示候选
    const expanded = expandSlashInput(slashCommands, raw);
    if (expanded.ambiguous) {
      console.log(gray('  ' + tr('cli.repl.ambiguous', { cmd: raw.split(/\s/, 1)[0], candidates: expanded.ambiguous.join('  ') })));
      return void promptLoop();
    }
    const input = expanded.input;
    const [cmd, ...rest] = input.split(/\s+/);
    switch (cmd) {
      case '/exit':
      case '/quit':
      case '/q':
        return shutdown();
      case '/help':
        printHelp();
        return void promptLoop();
      case '/model':
        await modelCommand(core, rest, wizardAsk);
        return void promptLoop();
      case '/btw':
        handleBtwInput(input);
        return;
      case '/diverge':
        await handleDiverge(rest);
        return void promptLoop();
      case '/resume': {
        const sessions = listSessions(cwd)
          .filter((x) => x.sessionId !== sessionId)
          .slice(0, 20);
        if (!sessions.length) {
          console.log(gray('  ' + tr('cli.repl.noOtherSessions')));
          return void promptLoop();
        }
        sessions.forEach((x, i) => {
          const { label, hint } = sessionDescription(x);
          console.log(gray(`  ${i + 1}. ${label}\n     ${hint}`));
        });
        const pick = (await ask(cyan('  ' + tr('cli.repl.pickSessionPrompt')))).trim();
        const n = Number(pick);
        if (!pick || !Number.isInteger(n) || n < 1 || n > sessions.length) return void promptLoop();
        const target = sessions[n - 1].sessionId;
        try {
          console.log(gray(tr('cli.resume.loading')));
          const { ready, notes } = await switchSession(core, target, session, async (holders) => {
            console.log(yellow(takeoverNotice(tr, holders)));
            return isYes(await ask(cyan('  ' + tr('cli.resume.takeoverPrompt'))));
          });
          sessionId = ready.sessionId;
          lastUsage = ready.usage;
          for (const note of notes) console.log(paintNotice({ text: note.message, tone: note.tone }));
          for (const item of loadReplay(cwd, target)) {
            if (item.role === 'user') console.log('\n' + cyan('❯ ') + gray(truncate(item.text, 200)));
            else console.log(gray(truncate(item.text, 400)));
          }
          console.log(green('  ' + tr('cli.repl.switched', { id: target })));
        } catch (e) {
          console.log(red('  ' + tr('cli.repl.switchFailed', { error: errText(e, core) })));
        }
        return void promptLoop();
      }
      case '/skills':
        console.log(gray('  ' + (await skillsCommand(core, rest))));
        return void promptLoop();
      case '/agents':
        console.log(gray('  ' + (await agentsCommand(core, rest))));
        return void promptLoop();
      case '/harness': {
        console.log(paintNotice(await harnessCommand(core, rest))); // tone=warn(模型回落等)整块黄色
        if (rest[0] === 'use' || rest[0] === 'reset') thinkingEnabled = appliedThinking(core) ?? thinkingEnabled; // 应用时按声明重置(list/show 不动)
        return void promptLoop();
      }
      case '/memory':
        console.log(gray('  ' + (await memoryCommand(cwd, appConfig, rest, { harnessMemory: harnessMemoryOverride(core), harnessPersona: harnessPersonaOverride(core), personaPath: getActivePersonaFile(core), locale: core }))));
        return void promptLoop();
      case '/mcp':
        console.log(gray('  ' + (await mcpCommand(core, rest))));
        return void promptLoop();
      case '/marketplace':
        console.log(gray('  ' + (await marketplaceCommand(core, rest))));
        slashCommands = await loadSlashCommands(core, reportCommandCollisions); // 插件 commands 可能增减，刷新补全表
        return void promptLoop();
      case '/status': {
        const md = await core.getModelData().catch(() => null);
        console.log(gray(`  session  ${sessionId}`));
        console.log(gray(`  cwd      ${cwd}`));
        console.log(gray(`  harness  ${getActiveHarnessName(core)}${isHarnessOverridden(core) ? tr('cli.tui.harnessOverridden') : ''}`));
        console.log(gray(`  memory   ${memoryStatusLine(appConfig, { harnessMemory: harnessMemoryOverride(core), harnessPersona: harnessPersonaOverride(core) }, tr)}`));
        const modelLine = modelStatusLine(core);
        console.log(paintNotice({ text: `model    ${modelLine.text}`, tone: modelLine.tone })); // 回落时整行黄色
        console.log(gray(`  temp     ${temperatureStatusLine(core, thinkingEnabled)}`));
        console.log(gray(`  context  ${lastUsage ? `${lastUsage.useTokens} / ${lastUsage.maxTokens} tokens` : '-'}`));
        console.log(gray(`  cache    ${cacheStatusText(lastUsage)}`));
        console.log(gray(`  thinking ${thinkingStatusLine(core, thinkingEnabled)}`));
        console.log(gray('  ' + tr('cli.repl.permsLine', { label: permissionModeMeta(permissionMode).label, mode: permissionMode })));
        return void promptLoop();
      }
      case '/permissions': {
        if (!rest[0]) {
          console.log(gray('  ' + describePermissionModes(permissionMode).replace(/\n/g, '\n  ')));
        } else {
          const mode = parsePermissionMode(rest[0]);
          if (!mode) console.log(red('  ' + tr('cli.repl.unknownPermMode', { mode: rest[0], available: PERMISSION_MODE_ORDER.join(' / ') })));
          else if (mode === permissionMode) console.log(gray('  ' + tr('cli.repl.permModeAlready', { label: permissionModeMeta(mode).label })));
          else setPermissionMode(mode);
        }
        return void promptLoop();
      }
      case '/tools': {
        core.getToolInfos().forEach((t) => console.log(gray(`  ${t.status === 'enable' ? '●' : '○'} ${t.name}`)));
        return void promptLoop();
      }
      case '/bashes': {
        const out = await bashesCommand({
          listBackgroundTasks: () => core.listBackgroundTasks().map(toTaskInfo),
          killBackgroundTask: async (id) => { const x = await core.killBackgroundTask(id); return x ? toTaskInfo(x) : undefined; },
          detachBackgroundTask: (id) => { const x = core.detachBackgroundTask(id); return x ? toTaskInfo(x) : undefined; },
          backgroundCurrentCommand: () => core.backgroundForegroundCommand(),
        }, rest);
        console.log((out.tone === 'error' ? red : out.tone === 'warn' ? yellow : gray)('  ' + out.text.replace(/\n/g, '\n  ')));
        return void promptLoop();
      }
      case '/theme': {
        const name = rest[0];
        const { setTheme, listThemes, getThemeName } = await import('./theme');
        const { writeConfig } = await import('./appConfig');
        if (!name) console.log(gray('  ' + tr('cli.repl.themeCurrent', { name: getThemeName(), available: listThemes().join(' / ') })));
        else if (setTheme(name)) {
          try {
            writeConfig({ theme: name });
            console.log(green('  ' + tr('cli.repl.themeSet', { name })));
          } catch (e) {
            console.log(red('  ' + tr('cli.repl.themeSaveFailed', { error: errText(e, core) })));
          }
        } else console.log(red('  ' + tr('cli.repl.themeUnknown', { name, available: listThemes().join(' / ') })));
        return void promptLoop();
      }
      case '/lang': {
        const r = langCommand(rest);
        const paintFn = r.tone === 'warn' ? red : r.tone === 'success' ? green : gray;
        console.log(paintFn(r.text.split('\n').map((l) => `  ${l}`).join('\n')));
        return void promptLoop();
      }
      case '/thinking': {
        thinkingEnabled = rest[0] ? rest[0] === 'on' : !thinkingEnabled;
        core.updateThinking(thinkingEnabled);
        console.log(gray(`  thinking ${thinkingEnabled ? 'on' : 'off'}`));
        return void promptLoop();
      }
      default:
        // 含 /clear /compact（core 系统命令；/clear 换新 sessionId，经 session:cleared 同步）与 ~/.atomix/commands、<cwd>/.atomix/commands 自定义命令
        core.processUserInput(input);
    }
  }

  // ===== 启动 =====

  console.log(bold('◆ atomix') + gray(` v${VERSION}`));
  console.log(gray(`  cwd  ${cwd}`));
  console.log(gray(`  root ${getAtomixRoot()}`));

  slashCommands = await loadSlashCommands(core, reportCommandCollisions);

  const ok = await ensureModelConfigured(core, wizardAsk);
  if (!ok) {
    console.log(red(tr('cli.repl.wizardAborted')));
    return exitRepl(1);
  }
  // createSession → harness → 启停名单 → 项目级 MCP override（session.ts 统一顺序）
  if (resumeSessionId) console.error(gray(tr('cli.resume.loading')));
  const session = await startSession(handle, {
    sessionId: resumeSessionId, harness: options.harness,
    confirmTakeover: async (holders) => {
      console.log(yellow(takeoverNotice(tr, holders)));
      return isYes(await wizardAsk(cyan(tr('cli.resume.takeoverPrompt'))));
    },
  }).catch(async (e: unknown) => {
    console.error(red(tr('cli.repl.initFailed', { error: errText(e, handle) })));
    return exitRepl(1);
  });
  branchReady = true;
  session.on<import('./sessionTypes').SessionLifecycleEvent>('session_switched', event => {
    if (event.type !== 'session_switched') return;
    sessionId = event.sessionId;
    mainStreamHidden = false;
    btw.bind(sessionId);
    btwStream.bind(sessionId);
    lastUsage = event.usage;
    if (event.reason === 'diverged') {
      console.log(green(tr('cli.repl.switched', { id: sessionId })));
      if (event.previousSessionId) {
        const command = resumeCommand(cwd, event.previousSessionId);
        console.log(gray(command ? tr('cli.diverge.resumeParent', { command }) : tr('cli.diverge.resumeParentManual', {
          cwd: JSON.stringify(cwd), id: JSON.stringify(event.previousSessionId),
        })));
      }
    }
  });
  for (const type of ['btw:chunk', 'btw:message', 'btw:ended']) {
    core.on<import('atomix-core').BtwEvent>(type, event => {
      if (event.sessionId !== sessionId) return;
      // Controller has already checked persisted ownership and rejected old generations.
      const view = btw.get();
      const request = view.threads.find(thread => thread.threadId === event.threadId)?.requests.at(-1);
      const scope = view.running ?? request;
      if (!scope || scope.requestId !== event.requestId || scope.generation !== event.generation) return;
      btwStream.event(event);
    });
  }
  core.on<{ status: string; error?: string; missingCommandLogCount?: number }>('diverge:status', event => {
    if (event.status === 'pending') {
      if (divergeHold === null) {
        divergeInterrupted = false;
        divergeHold = session.holdForDiverge();
      }
      divergePending = true;
      console.log(gray(tr('cli.diverge.pending')));
    } else if (event.status === 'committing') {
      divergeCommitting = true;
      console.log(gray(tr('cli.diverge.committing')));
    } else if (['completed', 'cancelled', 'failed'].includes(event.status)) {
      if (event.error) console.log(red(event.error));
      if (event.status === 'completed' && event.missingCommandLogCount) console.log(yellow(tr('cli.diverge.missingLogs', { count: event.missingCommandLogCount })));
      void releaseBranchInput(event.status === 'completed');
    }
  });
  console.log(gray(`  model ${effectiveModels(core).main}`)); // startSession(initHarness)之后取:生效值(harness 覆盖优先),之前拿到的是 base 的指针
  sessionId = session.ready.sessionId;
  btw.bind(sessionId);
  btwStream.bind(sessionId);
  lastUsage = session.ready.usage;
  thinkingEnabled = appliedThinking(core) ?? false; // harness 声明的 thinking 在 startSession 内 initHarness 时已下发,镜像同源
  if (session.ready.projectInputHistory?.length) {
    // readline history 与 projectInputHistory 均为最近的在前，无需反转
    (rl as unknown as { history: string[] }).history = [...session.ready.projectInputHistory];
  }
  for (const n of session.noteItems) console.log(paintNotice({ text: n.message, tone: n.tone }));
  if (resumeSessionId) {
    for (const item of loadReplay(cwd, resumeSessionId)) {
      if (item.role === 'user') console.log('\n' + cyan('❯ ') + gray(truncate(item.text, 200)));
      else console.log(gray(truncate(item.text, 400)));
    }
    console.log(gray('  ' + tr('cli.repl.resumedBanner')));
  }
  console.log(gray('  ' + tr('cli.repl.ready', { id: sessionId })));
  endStartup();
  void promptLoop();
}
