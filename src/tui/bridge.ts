/**
 * TUI 桥接层：AtomixCore 事件流 → 可订阅的 UI 状态（框架无关，React 侧经 useBridgeState 订阅消费）
 *
 * 设计（dev-plan §4 事件 → 渲染映射）：
 * - transcript items：已完成的追加式条目（<Static> 渲染，落终端 scrollback）
 * - stream*：当前轮流式中的文本/思考（动态区渲染）
 * - interactions：交互请求队列（权限/AskUser/FormUI/通用询问），队首为活动卡片
 */
import { AtomixCore } from 'atomix-core';
import { resumeCommand } from '../resumeCommand';
import { BtwController, emptyBtwView, type BtwView } from './btwController';
import { toTaskInfo } from '../session';
import { taskStatusText, type BashesApi } from '../bashesCommand';
import { AskCancelled } from '../cancellableAsk';
import { DEFAULT_PERMISSION_MODE, nextPermissionMode, permissionModeMeta, type PermissionMode } from '../permissionMode';
import { estimateWidth, tailByRows } from './preview';
import type {
  SessionErrorData,
  SessionInterruptedData,
  InputInjectedData,
  InputDroppedData,
  StateUpdateData,
  TextChunkData,
  ThinkingChunkData,
  MessageCompleteData,
  ToolExecutionCompleteData,
  ToolExecutionErrorData,
  ToolExecutionStartData,
  BashProgressData,
  TaskBashStartData,
  TaskBashEndData,
  ToolPermissionRequestData,
  AskQuestionRequestData,
  FormRequestData,
  TodosUpdateData,
  TodoItem,
  ConversationUsageData,
  SessionClearedData,
  CompactStartData,
  CompactExecData,
  TaskAgentStartData,
  TaskAgentEndData,
  Usage,
} from 'atomix-core/event';

const MAIN = 'main';

import type { Tone } from '../notice';
import { tFor } from '../errText';
import { t, type CliMessageKey } from '../i18n';
import type { Translator } from 'atomix-core';
import type { AtomixSession } from '../session';
import type { QuickOptions, SessionLifecycleEvent } from '../sessionTypes';
import { getModelManager } from 'atomix-core';
import { SuggestRunner, type RecapStart } from '../suggest/runner';
import { GoalRunner, type GoalInfo, type GoalEndReason, formatDuration } from '../goal/runner';
import { getActiveUseTools } from '../harness';

/** 打断时回填输入框:超过这个长度的模态段只回填原文指针(整段 OCR 不该塞进输入框) */
const REFILL_SEGMENT_MAX_CHARS = 2000;
export type { Tone };

export type TranscriptItem =
  | { kind: 'user'; text: string }
  | { kind: 'assistant'; text: string }
  | { kind: 'thinking'; chars: number }
  | { kind: 'tool'; agentId: string; title: string; summary?: string; error?: boolean }
  | { kind: 'notice'; text: string; tone: Tone }
  /** 任务回顾(docs/next-suggestion-v1.md §5.2):UI 专用,不进会话历史 */
  | { kind: 'recap'; text: string }
  /** goal 模式发出的消息(第一条 / 裁判指令,docs/goal-mode-v1.md §3):已进主历史,显示上与用户消息区分 */
  | { kind: 'goal'; text: string }
  | { kind: 'shell'; cmd: string; body: string; footer: string; error: boolean };

export type Interaction =
  | { kind: 'permission'; data: ToolPermissionRequestData; respond: (selected: string) => void }
  | { kind: 'question'; data: AskQuestionRequestData; respond: (answers: Record<string, string>) => void }
  | { kind: 'form'; data: FormRequestData; respond: (values: Record<string, unknown>) => void }
  | { kind: 'prompt'; question: string; respond: (answer: string) => void; cancel: () => void }
  | {
      kind: 'select';
      question: string;
      options: Array<{ label: string; hint?: string; value: string }>;
      respond: (value: string) => void;
    };

export interface TuiState {
  btw: BtwView;
  items: TranscriptItem[];
  streamText: string;
  streamThinkingChars: number;
  processing: boolean;
  compacting: boolean;
  usage: Usage | null;
  todos: TodoItem[];
  interactions: Interaction[];
  sessionId: string;
  sessionCreatedAt: number | null;
  divergePending: boolean;
  divergeCommitting: boolean;
  thinkingEnabled: boolean;
  /** 权限模式（core permissionMode 的 UI 镜像；Shift+Tab / /permissions 切换） */
  permissionMode: PermissionMode;
  modelName: string;
  /** 模态程序经 ui.status 写的状态栏短文本(到期自动清除) */
  extStatus: string;
  /** 键盘提交正在等模态整理合并(core 还没进 processing):此时 Esc 也要能取消 */
  pendingSubmit: boolean;
  /** 下一步建议(输入框为空时的灰字,Tab 填入);null = 无 */
  suggestion: string | null;
  /** goal 模式状态(docs/goal-mode-v1.md);null = 不在 goal 中 */
  goal: GoalInfo | null;
  /** 主代理正在执行的工具(tool:execution:start → complete/error);运行中卡片用 */
  runningTool: { toolName: string; title: string; toolUseId: string; startedAt: number; lastLine: string } | null;
  /** 仍在运行的后台 Bash 任务数(状态栏) */
  bgRunning: number;
  /**
   * 强制重绘计数（仅空 transcript 的兜底）：resize 清空视口后若无历史可重放，
   * ink 会因 output === lastOutput 跳过写屏。App 以其为信号渲染一条瞬时空行
   * （脉冲），让帧行数真实变化、触发写屏。行内不可见字符行不通——ink 对每行
   * trimEnd。有历史时走 staticEpoch 重放，重放本身即强制写屏，不需要脉冲。
   */
  redrawNonce: number;
  /**
   * <Static> 重挂纪元：resize 后视口被清空，历史只剩 scrollback 里的旧宽度副本。
   * App 以 staticEpoch 为 <Static> 的 key、以 [...epochItems, ...items.slice(epochBase)]
   * 为条目——纪元 +1 触发重挂，把尾部快照按新终端宽度重新写进视口（超出部分自然
   * 滚入 scrollback），之后新完成的条目从 epochBase 起继续追加渲染。
   * 只重放行级裁剪过的尾部：全量重放会让 ink 内部只增不减的 fullStaticOutput
   * 以 O(n²) 累积，单条超长回复不裁剪也会随每次 resize 整段重复。
   */
  staticEpoch: number;
  /** 当前纪元的尾部重放快照（条目可能经 clipReplayItem 行级裁剪，与 items 元素不同源） */
  epochItems: TranscriptItem[];
  /** 纪元建立时的 items.length：<Static> 追加渲染 items[epochBase..] */
  epochBase: number;
}

function oneLineCmd(cmd: string, max = 80): string {
  const one = cmd.replace(/\s+/g, ' ').trim();
  return one.length > max ? one.slice(0, max - 1) + '…' : one;
}

/** 粗估一条 transcript 条目渲染后的物理行数（含按宽度折行；+2 计装饰/留白，宁可高估） */
function estimateItemRows(item: TranscriptItem, columns: number): number {
  const text =
    item.kind === 'thinking'
      ? ''
      : item.kind === 'tool'
        ? `${item.title} ${item.summary ?? ''}`
        : item.kind === 'shell'
          ? `${item.cmd}\n${item.body}\n${item.footer}`
          : item.text;
  let rows = 2;
  for (const line of text.split('\n')) rows += Math.max(1, Math.ceil(estimateWidth(line) / Math.max(20, columns)));
  return rows;
}

/** 重放用行级裁剪：超预算的条目只保留文本尾部 maxRows 物理行（首行加省略标记） */
function clipReplayItem(item: TranscriptItem, maxRows: number, columns: number): TranscriptItem {
  const tr = t;
  const clip = (text: string): string => {
    const t = tailByRows(text, Math.max(1, maxRows - 1), Math.max(20, columns));
    return t.truncated ? tr('cli.tui.replayOmitted', { what: t.hiddenLines > 0 ? tr('cli.tui.replayLines', { n: t.hiddenLines }) : tr('cli.tui.replayPart'), text: t.text }) : t.text;
  };
  switch (item.kind) {
    case 'user':
    case 'assistant':
    case 'notice':
    case 'recap':
    case 'goal':
      return { ...item, text: clip(item.text) };
    case 'shell':
      return { ...item, body: clip(item.body) };
    default:
      return item; // tool/thinking 本身即行级条目
  }
}

export class Bridge {
  readonly btw: BtwController;
  private state: TuiState = {
    btw: emptyBtwView(),
    items: [],
    streamText: '',
    streamThinkingChars: 0,
    processing: false,
    compacting: false,
    usage: null,
    todos: [],
    interactions: [],
    sessionId: '',
    sessionCreatedAt: null,
    divergePending: false,
    divergeCommitting: false,
    thinkingEnabled: false,
    permissionMode: DEFAULT_PERMISSION_MODE,
    modelName: '',
    extStatus: '',
    pendingSubmit: false,
    suggestion: null,
    goal: null,
    runningTool: null,
    bgRunning: 0,
    redrawNonce: 0,
    staticEpoch: 0,
    epochItems: [],
    epochBase: 0,
  };

  private listeners = new Set<() => void>();
  private lastRefreshAt = 0;

  private session: AtomixSession | null = null;
  private suggest: SuggestRunner | null = null;
  private goal: GoalRunner | null = null;
  /** goal 开始时记下的 useTools(退出时恢复) */
  private goalSavedTools: string[] | null | undefined;
  private extStatusTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingSubmits = 0;
  /** 未发出的文本(打断时的模态段 / 键盘文本)交回输入框;App 挂载后接到 DraftStore */
  private refillHandler: ((text: string, origin?: 'unsent' | 'diverge') => void) | null = null;
  private readonly pendingRefills: Array<{ text: string; origin: 'unsent' | 'diverge' }> = [];

  get onRefill(): ((text: string, origin?: 'unsent' | 'diverge') => void) | null { return this.refillHandler; }
  set onRefill(handler: ((text: string, origin?: 'unsent' | 'diverge') => void) | null) {
    this.refillHandler = handler;
    while (this.refillHandler && this.pendingRefills.length) {
      const next = this.pendingRefills.shift()!;
      this.refillHandler(next.text, next.origin);
    }
  }

  private refill(text: string, origin: 'unsent' | 'diverge' = 'unsent'): void {
    if (!text) return;
    if (this.refillHandler) this.refillHandler(text, origin);
    else this.pendingRefills.push({ text, origin });
  }

  private readonly tr: Translator<CliMessageKey>;
  constructor(readonly core: AtomixCore) {
    this.tr = tFor(core);
    this.btw = new BtwController(core, btw => this.set({ btw }));
    this.wire();
  }

  // ===== 订阅接口（getState 引用稳定，变更时整体替换；React 侧见 App.tsx useBridgeState）=====
  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  getState = (): TuiState => this.state;

  private set(patch: Partial<TuiState>): void {
    this.state = { ...this.state, ...patch };
    for (const fn of this.listeners) fn();
  }

  private push(item: TranscriptItem): void {
    this.set({ items: [...this.state.items, item] });
  }

  notice(text: string, tone: Tone = 'info'): void {
    this.push({ kind: 'notice', text, tone });
  }

  /** /bashes 与 Ctrl+B 共用的后台任务接口(core TaskSnapshot → 公开 BackgroundTaskInfo) */
  bashesApi(): BashesApi {
    const core = this.core;
    return {
      listBackgroundTasks: () => core.listBackgroundTasks().map(toTaskInfo),
      killBackgroundTask: async (id) => { const t = await core.killBackgroundTask(id); return t ? toTaskInfo(t) : undefined; },
      detachBackgroundTask: (id) => { const t = core.detachBackgroundTask(id); return t ? toTaskInfo(t) : undefined; },
      backgroundCurrentCommand: () => core.backgroundForegroundCommand(),
    };
  }

  /** Ctrl+B:把正在跑的前台 Bash 命令转后台;转成功由 task:bash:start 事件报出 */
  backgroundCurrent(): void {
    if (!this.core.backgroundForegroundCommand()) this.notice(this.tr('cli.tui.bgNoForeground'), 'warn');
  }

  refreshBgCount(): void {
    const n = this.core.listBackgroundTasks().filter((t) => t.status === 'running' && !t.detached).length;
    if (n !== this.state.bgRunning) this.set({ bgRunning: n });
  }

  /** ! 直通命令结果（纯本地显示，不进模型上下文） */
  shellResult(item: { cmd: string; body: string; footer: string; error: boolean }): void {
    this.push({ kind: 'shell', ...item });
  }

  /** resume 场景：把历史对话文本预置进 transcript（在 render 前调用） */
  seedReplay(items: Array<{ role: 'user' | 'assistant'; text: string }>): void {
    if (!items.length) return;
    const seeded: TranscriptItem[] = items.map((i) =>
      i.role === 'user' ? { kind: 'user', text: i.text } : { kind: 'assistant', text: i.text },
    );
    seeded.push({ kind: 'notice', text: this.tr('cli.repl.resumedBanner'), tone: 'info' });
    this.set({ items: [...this.state.items, ...seeded] });
  }

  // ===== 动作 =====

  /**
   * 发送用户输入；blocks（多模态，含图）时 display 为 transcript/历史用的文本形式。
   * 处理中不打断当前轮：先试 injectUserInput（core 主代理 processing 时入队，本批工具调用结束后
   * 追加到工具结果之后；模型无工具收尾时作为新用户消息同轮续跑），返回 false（此刻空闲）才开新一轮。
   * 以 core 的状态为准而不是 UI 镜像，idle 事件与提交之间的竞态由 core 一侧裁决。
   */
  sendInput(input: string | Exclude<Parameters<AtomixCore['processUserInput']>[0], string>, display?: string, opts: { kind?: 'user' | 'goal' } = {}): void {
    const text = typeof input === 'string' ? input : (display ?? this.tr('cli.tui.multimodalInput'));
    const kind = opts.kind ?? 'user';
    const session = this.session;
    if (session) {
      // 会话层入口:有未交付的模态段时先合并(整理后排在键盘文本前一次交付);期间被打断 → 不发,文本回到输入框
      const settle = (): void => { this.pendingSubmits -= 1; this.set({ pendingSubmit: this.pendingSubmits > 0 }); };
      this.pendingSubmits += 1;
      this.set({ pendingSubmit: true });
      void session.submitInteractive(input as string | ReadonlyArray<Record<string, unknown>>, typeof input === 'string' ? undefined : text).then((r) => {
        settle();
        if (r.mode === 'unsent') {
          this.refill(text);
          return;
        }
        // 合并在前面的模态整理稿已由 modal_delivered(同步,先于这里)回显
        this.push({ kind, text });
        if (r.mode === 'inject') this.notice(this.tr('cli.tui.queued'));
      }, () => { settle(); this.refill(text); });
      return;
    }
    this.push({ kind, text });
    const queued = typeof input === 'string' ? this.core.injectUserInput(input) : this.core.injectUserInput(input, text);
    if (queued) {
      this.notice(this.tr('cli.tui.queued'));
      return;
    }
    if (typeof input === 'string') this.core.processUserInput(input);
    else this.core.processUserInput(input, text);
  }

  private divergeHold: number | null = null;
  private divergeInterrupted = false;
  private divergeReleasing = false;

  requestDiverge(checkpointId?: string): void {
    if (this.state.goal) { this.notice(this.tr('cli.tui.goalBlocksCommand', { cmd: '/diverge' }), 'warn'); return; }
    if (this.state.divergePending) return;
    const session = this.session;
    if (!session) return;
    this.divergeInterrupted = false;
    try {
      this.divergeHold = session.holdForDiverge();
      this.set({ divergePending: true, divergeCommitting: false });
      this.core.requestDiverge({ checkpointId });
    }
    catch (error) {
      this.notice(String(error), 'error');
      void this.releaseDivergeInput();
    }
  }

  cancelDiverge(): boolean { return this.core.cancelDiverge(); }

  private async releaseDivergeInput(completed = false): Promise<void> {
    const hold = this.divergeHold;
    const session = this.session;
    if (hold === null || !session || this.divergeReleasing) return;
    this.divergeReleasing = true;
    const disposition = completed || this.divergeInterrupted ? 'draft' : 'restore';
    try {
      const held = await session.releaseDivergeHold(hold, disposition);
      if ((held.disposition ?? disposition) === 'draft' && this.session === session) {
        const text = held.segments.map(segment => ([...segment.text].length > REFILL_SEGMENT_MAX_CHARS
          ? `(${segment.label}: ${segment.file} lines ${segment.lines[0]}-${segment.lines[1]})`
          : segment.text)).join('\n');
        this.refill(text, 'diverge');
      }
      this.divergeHold = null;
      this.set({ divergePending: false, divergeCommitting: false });
    } catch (error) {
      this.notice(String(error), 'error');
    } finally { this.divergeReleasing = false; }
  }

  interrupt(): void {
    if (this.state.divergePending) { this.divergeInterrupted = true; this.cancelDiverge(); }
    // goal 模式:Esc 是用户叫停,先结束 goal(裁判在途也取消),再打断当前轮
    this.goal?.interrupt();
    // 经会话层:未交付的模态缓冲一并丢弃(原文经 modal_dropped 回到输入框),轮次记为 interrupted
    if (this.session?.interrupt().interrupted) return;
    // 空闲时(只是取消等待合并的键盘提交)不去碰 core
    if (this.session && !this.state.processing) return;
    this.core.interruptSession();
  }

  /** 接上会话层(startSession 之后):键盘提交 / 打断改走会话,模态交付与丢弃反映到界面 */
  /** 已接上的会话层(startSession 之后总有);/resume 要经它的切换闸门 */
  get attachedSession(): AtomixSession | null { return this.session; }

  attachSession(session: AtomixSession, opts: { cwd?: string; suggestions?: boolean } = {}): void {
    this.session = session;
    // 两个旁观 runner 共用的宿主:同一份历史、同一个 quick 模型、同一个投影预算(quick 上下文的一半,按 1 字符 ≈ 1 token 保守估)
    const observerHost = {
      history: () => this.core.getMessageHistory(),
      quick: (o: QuickOptions) => session.quick(o),
      turns: () => session.turns,
      sessionId: () => session.sessionId,
      cwd: opts.cwd ?? process.cwd(),
      maxChars: () => {
        const len = getModelManager().getModel('quick')?.contextLength;
        return len ? Math.floor(len / 2) : undefined;
      },
    };
    this.suggest?.dispose();
    this.suggest = new SuggestRunner(
      {
        ...observerHost,
        // goal 期间挂起自动建议:裁判的 <next> 就是"用户下一条消息",再算一次只会被下一轮清掉(docs/goal-mode-v1.md)
        suspended: () => !!this.goal?.current,
      },
      {
        onSuggestion: (text) => this.set({ suggestion: text }),
        onRecap: (text) => this.push({ kind: 'recap', text }),
        onRecapFailed: (message) => this.notice(this.tr('cli.tui.recapFailed', { error: message }), 'error'),
      },
      { enabled: opts.suggestions === true },
    );
    this.goal?.dispose();
    this.goal = new GoalRunner(
      {
        ...observerHost,
        send: (text) => this.sendInput(text, undefined, { kind: 'goal' }),
        removeTools: () => this.removeGoalTools(),
        restoreTools: () => this.restoreGoalTools(),
      },
      {
        onChange: (info) => this.set({ goal: info ? { ...info } : null }),
        onEnded: (reason, info, detail) => {
          this.noticeGoalEnded(reason, info, detail);
          // 限时到点时裁判已写好的下一条:不再发出,回填到建议槽(受 /suggest 开关控制),用户回来可 Tab 采纳
          if (reason === 'timeout' && detail) this.suggest?.offer(detail);
        },
      },
    );
    for (const type of ['turn_start', 'turn_end', 'session_switched'] as const) {
      session.on<SessionLifecycleEvent>(type, (e) => {
        if (this.session !== session) return;
        if (e.type === 'session_switched') {
          this.resetSession(e);
          if (e.reason === 'diverged') {
            this.set({ todos: e.branch?.todos ?? [], sessionCreatedAt: e.branch?.metadata.createdAt ?? null });
            if (e.previousSessionId) {
              const cwd = opts.cwd ?? session.cwd ?? process.cwd();
              const command = resumeCommand(cwd, e.previousSessionId);
              this.notice(command ? this.tr('cli.diverge.resumeParent', { command }) : this.tr('cli.diverge.resumeParentManual', {
                cwd: JSON.stringify(cwd), id: JSON.stringify(e.previousSessionId),
              }));
            }
          }
        }
        if (e.type === 'turn_end') this.dropTurnInteractions(); // 轮次已结束(含 Esc 打断):core 侧的权限 / 提问 / 表单请求已随之作废,卡片不能留着吃键盘
        this.suggest?.handle(e);
        this.goal?.handle(e);
      });
    }
    session.on<SessionLifecycleEvent>('modal_delivered', (e) => {
      // 三种 mode 都回显:merged 既可能来自键盘提交,也可能来自远端 session.send(不经 sendInput)
      if (e.type === 'modal_delivered') this.push({ kind: 'user', text: e.text });
    });
    session.on<SessionLifecycleEvent>('modal_dropped', (e) => {
      if (e.type !== 'modal_dropped' || (e.reason !== 'interrupt' && e.reason !== 'aborted')) return;
      const text = e.segments
        .map((s) => ([...s.text].length > REFILL_SEGMENT_MAX_CHARS ? `(${s.label}: ${s.file} lines ${s.lines[0]}-${s.lines[1]})` : s.text))
        .join('\n');
      if (text) this.refill(text);
    });
  }

  get suggestionsEnabled(): boolean { return this.suggest?.isEnabled ?? false; }

  /** /suggest on|off:即时生效;关闭时取消在途请求并清掉当前建议 */
  setSuggestionsEnabled(on: boolean): void {
    this.suggest?.setEnabled(on);
  }

  /** /recap:独立于建议开关;'empty' = 还没有可回顾的用户轮次 */
  recap(): RecapStart {
    return this.suggest?.recap() ?? 'empty';
  }

  // ===== goal 模式(docs/goal-mode-v1.md)=====

  /** false = 已在 goal 中(不覆盖) */
  startGoal(goal: string, limitMs: number | null): boolean {
    return this.goal?.start(goal, limitMs) ?? false;
  }

  /** false = 不在 goal 中 */
  stopGoal(): boolean {
    return this.goal?.stop() ?? false;
  }

  /** /harness use|reset 之前调用:先恢复工具,再让 harness 下发自己的装配 */
  endGoalForHarness(): void {
    this.goal?.endForHarness();
  }

  /** 状态行 / /status 用:`round 3 · 12m / 2h` */
  goalProgressText(info: GoalInfo, now = Date.now()): string {
    const elapsed = formatDuration(now - info.startedAt);
    const time = info.limitMs !== null ? `${elapsed} / ${formatDuration(info.limitMs)}` : elapsed;
    return this.tr('cli.tui.goalProgress', { rounds: info.rounds, time });
  }

  private static readonly GOAL_REMOVED_TOOLS = ['AskUser', 'FormUI', 'LaunchUI'];

  private removeGoalTools(): void {
    const current = getActiveUseTools(this.core) ?? this.core.getToolInfos().filter((t) => t.status === 'enable').map((t) => t.name);
    this.goalSavedTools = getActiveUseTools(this.core);
    const drop = new Set(Bridge.GOAL_REMOVED_TOOLS);
    this.core.updateAssemblyConfig({ useTools: current.filter((n) => !drop.has(n)) });
  }

  private restoreGoalTools(): void {
    if (this.goalSavedTools === undefined) return;
    this.core.updateAssemblyConfig({ useTools: this.goalSavedTools });
    this.goalSavedTools = undefined;
  }

  private noticeGoalEnded(reason: GoalEndReason, info: GoalInfo, detail?: string): void {
    const rounds = info.rounds;
    const tone: Tone = reason === 'done' ? 'success' : reason === 'failed' ? 'error' : 'warn';
    const key = (`cli.tui.goalEnded.${reason}`) as CliMessageKey;
    const text = this.tr(key, { rounds, detail: detail ?? '' });
    this.notice(text, tone);
  }

  /** 远端经端点 session.send / inject 送进来的文本:与键盘输入同样回显 */
  remoteInput(text: string): void {
    this.push({ kind: 'user', text });
  }

  setExtStatus(text: string, ttlMs: number): void {
    if (this.extStatusTimer) { clearTimeout(this.extStatusTimer); this.extStatusTimer = null; }
    this.set({ extStatus: text });
    if (text) {
      this.extStatusTimer = setTimeout(() => { this.extStatusTimer = null; this.set({ extStatus: '' }); }, ttlMs);
      this.extStatusTimer.unref?.();
    }
  }

  setSessionId(id: string): void {
    this.btw.bind(id);
    this.set({ sessionId: id });
  }

  setUsage(usage: Usage): void {
    this.set({ usage });
  }

  /** 会话切换（/resume 的 session:ready、/clear 的 session:cleared）后同步 UI 镜像：新 sessionId/usage，清掉上一会话的 todos 与流式残留 */
  resetSession(d: { sessionId: string; usage: Usage }): void {
    this.btw.bind(d.sessionId);
    this.set({ runningTool: null, bgRunning: 0,  sessionId: d.sessionId, sessionCreatedAt: null, usage: d.usage, todos: [], streamText: '', streamThinkingChars: 0 });
  }

  setThinking(enabled: boolean): void {
    this.set({ thinkingEnabled: enabled });
    this.core.updateThinking(enabled);
  }

  /** 只同步 UI 镜像,不碰 core(harness 应用时 core 已由 applyAssembly 下发)。 */
  syncThinking(enabled: boolean): void {
    this.set({ thinkingEnabled: enabled });
  }

  setModelName(name: string): void {
    this.set({ modelName: name });
  }

  /** 切换权限模式：先写 core（下一次权限检查即生效，已弹出的权限卡不受影响）再更新 UI 镜像 */
  setPermissionMode(mode: PermissionMode, opts?: { silent?: boolean }): void {
    if (mode === this.state.permissionMode) return;
    this.core.updatePermissionMode(mode);
    this.set({ permissionMode: mode });
    if (opts?.silent) return;
    const meta = permissionModeMeta(mode);
    this.notice(this.tr('cli.repl.permModeSet', { label: meta.label, hint: meta.hint }), meta.tone === 'warning' ? 'warn' : 'info');
  }

  /** Shift+Tab：step-by-step → action-check → free-style → … */
  cyclePermissionMode(): void {
    this.setPermissionMode(nextPermissionMode(this.state.permissionMode));
  }

  /**
   * resize（或超高帧突发结束）后的历史重放：重挂 <Static>，把覆盖至多 tailRows
   * 物理行的尾部快照按当前终端宽度重新写进视口（见 staticEpoch 字段说明；超预算
   * 的单条经 clipReplayItem 行级裁剪，几百行的长回复不会整段重复）。transcript
   * 为空时退化为 redrawNonce 脉冲（仅重绘动态帧）。
   *
   * opts.onCommit 在真正执行重放时、状态变更前调用——清空视口必须放在这里而非
   * 调用方：非 force 调用带 300ms 去抖（settle 与突发结束回调常几乎同时到达），
   * 若调用方先清屏再调用而本次被去抖，视口会停留在空屏。settle 传 force=true
   * （手势收尾必须重绘，即便突发结束回调刚刷新过）。
   */
  refreshAfterResize(tailRows: number, columns: number, opts?: { force?: boolean; onCommit?: () => void }): void {
    const now = Date.now();
    if (!opts?.force && now - this.lastRefreshAt < 300) return;
    this.lastRefreshAt = now;
    opts?.onCommit?.();
    const items = this.state.items;
    if (!items.length) {
      this.set({ redrawNonce: this.state.redrawNonce + 1 });
      return;
    }
    const replay: TranscriptItem[] = [];
    let rows = 0;
    for (let i = items.length - 1; i >= 0 && rows < tailRows; i--) {
      const remaining = tailRows - rows;
      const est = estimateItemRows(items[i], columns);
      if (est <= remaining) {
        replay.push(items[i]);
        rows += est;
        continue;
      }
      // 边界条目超出剩余预算：预算还够展示片段时裁剪收录，否则到此为止
      if (remaining >= 4) {
        replay.push(clipReplayItem(items[i], remaining, columns));
      }
      break;
    }
    replay.reverse();
    this.set({ staticEpoch: this.state.staticEpoch + 1, epochItems: replay, epochBase: items.length });
  }

  /**
   * 列表选择（/resume、! 超时询问等），渲染为 SelectCard。
   * opts.signal abort 时撤销询问：卡片从队列移除，resolve ''（调用方视为已失效）。
   */
  askSelect = (
    question: string,
    options: Array<{ label: string; hint?: string; value: string }>,
    opts?: { signal?: AbortSignal },
  ): Promise<string> =>
    new Promise<string>((resolve) => {
      const onAbort = (): void => {
        this.removeInteraction(interaction);
        resolve('');
      };
      const interaction: Interaction = {
        kind: 'select',
        question,
        options,
        respond: (value) => {
          opts?.signal?.removeEventListener('abort', onAbort);
          this.removeInteraction(interaction);
          resolve(value);
        },
      };
      if (opts?.signal) {
        if (opts.signal.aborted) return onAbort();
        opts.signal.addEventListener('abort', onAbort, { once: true });
      }
      this.pushInteraction(interaction);
    });

  /** 通用询问（modelWizard 等复用 Ask 抽象），渲染为 PromptCard；Esc → reject AskCancelled */
  ask = (question: string): Promise<string> =>
    new Promise<string>((resolve, reject) => {
      this.pushInteraction({
        kind: 'prompt',
        question,
        respond: (answer) => {
          this.shiftInteraction();
          resolve(answer);
        },
        cancel: () => {
          this.shiftInteraction();
          reject(new AskCancelled());
        },
      });
    });

  private pushInteraction(i: Interaction): void {
    this.set({ interactions: [...this.state.interactions, i] });
  }

  private shiftInteraction(): void {
    this.set({ interactions: this.state.interactions.slice(1) });
  }

  /** 按对象身份移除（askSelect 撤销时目标未必是队首） */
  private removeInteraction(i: Interaction): void {
    this.set({ interactions: this.state.interactions.filter((x) => x !== i) });
  }

  /**
   * 撤掉属于已结束轮次的 core 请求卡(permission / question / form)。
   * core 在打断时已把这些请求按取消解决(PermissionManager handleAbort),卡片若留着,输入框被它顶掉、
   * 按键被它吞(如打 /goal stop 里的 a 会当成"始终允许")。本地卡(prompt / select,如 modelWizard)不属轮次,不动。
   */
  private dropTurnInteractions(): void {
    const keep = this.state.interactions.filter((x) => x.kind === 'prompt' || x.kind === 'select');
    if (keep.length !== this.state.interactions.length) this.set({ interactions: keep });
  }

  // ===== 事件接线 =====

  private wire(): void {
    const core = this.core;

    core.on<StateUpdateData>('state:update', ({ state }) => {
      this.set({ processing: state === 'processing' });
    });

    core.on<ThinkingChunkData>('message:thinking:chunk', ({ content }) => {
      this.set({ streamThinkingChars: content?.length ?? 0 });
    });

    core.on<TextChunkData>('message:text:chunk', ({ content }) => {
      this.set({ streamText: content ?? '' });
    });

    core.on<MessageCompleteData>('message:complete', (d) => {
      if (d.agentId !== MAIN) return;
      const items = [...this.state.items];
      if (d.reasoning) items.push({ kind: 'thinking', chars: d.reasoning.length });
      if (d.content.trim()) items.push({ kind: 'assistant', text: d.content });
      this.set({ items, streamText: '', streamThinkingChars: 0 });
    });

    core.on<ToolExecutionStartData>('tool:execution:start', (d) => {
      if (d.agentId !== MAIN) return;
      this.set({ runningTool: { toolName: d.toolName, title: d.title, toolUseId: d.toolUseId, startedAt: Date.now(), lastLine: '' } });
    });

    core.on<ToolExecutionCompleteData>('tool:execution:complete', (d) => {
      const patch: Partial<TuiState> = { items: [...this.state.items, { kind: 'tool', agentId: d.agentId, title: d.title, summary: d.summary }] };
      if (d.agentId === MAIN) patch.runningTool = null;
      this.set(patch);
    });

    core.on<ToolExecutionErrorData>('tool:execution:error', (d) => {
      const patch: Partial<TuiState> = { items: [...this.state.items, { kind: 'tool', agentId: d.agentId, title: d.toolName, summary: d.content, error: true }] };
      if (d.agentId === MAIN) patch.runningTool = null;
      this.set(patch);
    });

    // 前台 Bash 的流式输出:只留最后一行非空文本给运行中卡片(不进 transcript)
    core.on<BashProgressData>('tool:bash:progress', (d) => {
      if (d.agentId !== MAIN || !this.state.runningTool) return;
      if (d.toolUseId && d.toolUseId !== this.state.runningTool.toolUseId) return;
      const lines = d.chunk.split('\n').map((l) => l.trim()).filter(Boolean);
      if (!lines.length) return;
      this.set({ runningTool: { ...this.state.runningTool, lastLine: lines[lines.length - 1].slice(0, 200) } });
    });

    // 后台 Bash 任务(dev-docs/bash-async-plan.md §3.5):转后台 / 结束各一条 notice,状态栏计数随之刷新
    core.on<TaskBashStartData>('task:bash:start', (d) => {
      if (d.agentId !== MAIN) return;
      this.notice(this.tr('cli.tui.bgStarted', { id: d.id, cmd: oneLineCmd(d.command), reason: this.tr(`cli.tui.bgReason.${d.reason}`) }));
      this.refreshBgCount();
    });
    core.on<TaskBashEndData>('task:bash:end', (d) => {
      if (d.agentId !== MAIN) return;
      const status = taskStatusText({ status: d.status, exitCode: d.exitCode, detached: false });
      const idle = this.state.processing ? '' : this.tr('cli.tui.bgEndedIdle');
      this.notice(
        this.tr('cli.tui.bgEnded', { id: d.id, status, sec: (d.durationMs / 1000).toFixed(1), cmd: oneLineCmd(d.command), idle }),
        d.status === 'exited' && d.exitCode === 0 ? 'success' : 'warn',
      );
      this.refreshBgCount();
    });

    core.on<ToolPermissionRequestData>('tool:permission:request', (d) => {
      this.pushInteraction({
        kind: 'permission',
        data: d,
        respond: (selected) => {
          // agentId：并行子代理并发请求同名工具权限时的精确匹配键（sema-core >= 1.1.0）
          core.respondToToolPermission({ toolName: d.toolName, selected, agentId: d.agentId });
          this.shiftInteraction();
          const label =
            selected === 'agree' ? this.tr('cli.tui.permAllow') : selected === 'allow' ? this.tr('cli.tui.permAlways') : selected === 'refuse' ? this.tr('cli.tui.permRefuse') : this.tr('cli.tui.permFeedback', { text: selected });
          this.notice(this.tr('cli.tui.permResult', { tool: d.toolName, title: d.title ? ` ${d.title}` : '', label }), selected === 'refuse' ? 'warn' : 'info');
        },
      });
    });

    core.on<AskQuestionRequestData>('ask:question:request', (d) => {
      if (this.goal?.current) {
        // goal 模式:交互工具已摘除,仍到达的(子代理等)按跳过应答,不弹卡片。应答须异步:core 在 emit 之后才注册监听
        this.notice(this.tr('cli.tui.goalSkippedQuestion', { title: d.questions.map((q) => q.question).join(' / ') }), 'warn');
        setImmediate(() => core.respondToAskQuestion({ agentId: d.agentId, answers: {} }));
        return;
      }
      this.pushInteraction({
        kind: 'question',
        data: d,
        respond: (answers) => {
          core.respondToAskQuestion({ agentId: d.agentId, answers });
          this.shiftInteraction();
          this.notice(this.tr('cli.tui.answered', { count: Object.keys(answers).length }));
        },
      });
    });

    core.on<FormRequestData>('form:request', (d) => {
      if (this.goal?.current) {
        this.notice(this.tr('cli.tui.goalSkippedForm', { title: d.title }), 'warn');
        setImmediate(() => core.respondToForm({ agentId: d.agentId, values: {}, submitted: false }));
        return;
      }
      this.pushInteraction({
        kind: 'form',
        data: d,
        respond: (values) => {
          core.respondToForm({ agentId: d.agentId, values, submitted: true });
          this.shiftInteraction();
          this.notice(this.tr('cli.tui.formSubmitted', { title: d.title }));
        },
      });
    });

    core.on<TodosUpdateData>('todos:update', (todos) => {
      this.set({ todos: todos ?? [] });
    });

    // conversation:usage/compact:* 现在子代理也会触发（带 agentId），主会话状态只认 main
    const isMainEvent = (agentId?: string) => !agentId || agentId === MAIN;

    core.on<ConversationUsageData>('conversation:usage', (d) => {
      if (isMainEvent(d.agentId)) this.set({ usage: d.usage });
    });

    core.on<CompactStartData>('compact:start', (d) => {
      if (!isMainEvent(d.agentId)) {
        this.notice(this.tr('cli.repl.compactSub', { agent: d.agentId!.slice(0, 6) }));
        return;
      }
      this.set({ compacting: true });
      this.notice(this.tr('cli.tui.compactStart', { count: d.messageCount }));
    });

    core.on<CompactExecData>('compact:exec', (d) => {
      if (!isMainEvent(d.agentId)) return; // 子代理压缩结果并入其结束摘要，不单独刷屏
      this.set({ compacting: false });
      if (d.errMsg) this.notice(this.tr('cli.tui.compactFailed', { error: d.errMsg }), 'error');
      else if (d.skipped) this.notice(d.skipped); // 没执行压缩不是失败,普通提示
      else this.notice(this.tr('cli.tui.compactDone', { before: d.tokenBefore, after: d.tokenCompact, rate: Math.round(d.compactRate * 100) }), 'success');
    });

    core.on<TaskAgentStartData>('task:agent:start', (d) => {
      this.push({ kind: 'tool', agentId: d.taskId, title: this.tr('cli.tui.subagentStart', { type: d.subagent_type }), summary: d.description });
    });

    core.on<TaskAgentEndData>('task:agent:end', (d) => {
      this.push({
        kind: 'tool',
        agentId: d.taskId,
        title: this.tr('cli.tui.subagentEnd', { status: d.status }),
        summary: d.content,
        error: d.status === 'failed',
      });
    });

    core.on<SessionInterruptedData>('session:interrupted', (d) => {
      if (d.agentId === MAIN) this.notice(this.tr('cli.repl.interrupted'), 'warn');
    });

    // 处理中插入的消息：入队提示在 sendInput 里给（同步、紧跟用户条目）；这里只回报注入与丢弃
    core.on<InputInjectedData>('input:injected', (d) => {
      if (d.agentId !== MAIN) return;
      this.notice(d.mode === 'tool_result' ? this.tr('cli.repl.injectedToolResult') : this.tr('cli.repl.injectedContinue'));
    });

    core.on<InputDroppedData>('input:dropped', (d) => {
      if (d.agentId !== MAIN) return;
      const why = d.reason === 'interrupted' ? this.tr('cli.repl.dropInterrupted') : this.tr('cli.repl.dropEnded');
      const preview = d.texts.map((t) => t.replace(/\s+/g, ' ')).join(' ' + this.tr('cli.tui.textSep'));
      this.notice(this.tr('cli.repl.dropped', { count: d.texts.length, why, texts: preview.length > 120 ? preview.slice(0, 120) + '…' : preview }), 'warn');
    });

    // /clear 走 core 系统命令:清空上下文并换新 sessionId(旧会话历史文件保留,可 /resume);这里只同步 UI 镜像
    core.on<{ status: string; error?: string; missingCommandLogCount?: number }>('diverge:status', (d) => {
      if (d.status === 'pending') {
        if (this.divergeHold === null && this.session) {
          this.divergeInterrupted = false;
          this.divergeHold = this.session.holdForDiverge();
        }
        this.set({ divergePending: true, divergeCommitting: false });
      } else if (d.status === 'committing') {
        this.set({ divergePending: true, divergeCommitting: true });
      } else if (['completed', 'failed', 'cancelled'].includes(d.status)) {
        if (d.error) this.notice(d.error, 'error');
        if (d.status === 'completed' && d.missingCommandLogCount) this.notice(this.tr('cli.diverge.missingLogs', { count: d.missingCommandLogCount }), 'warn');
        void this.releaseDivergeInput(d.status === 'completed');
      }
    });

    core.on<SessionClearedData>('session:cleared', (d) => {
      this.resetSession(d);
      this.notice(this.tr('cli.repl.cleared', { session: d.sessionId, prev: d.previousSessionId ? this.tr('cli.repl.clearedPrev', { prev: d.previousSessionId }) : '' }), 'success');
    });

    core.on<SessionErrorData>('session:error', (d) => {
      this.notice(this.tr('cli.tui.sessionError', { type: d.type, message: d.error?.message ?? d.error?.code ?? '' }), 'error');
    });
  }
}
