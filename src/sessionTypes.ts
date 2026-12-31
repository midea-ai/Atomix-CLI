/**
 * 会话库的公开类型面（docs/session-api-v1.md §4 / §6）。
 *
 * 自包含:不 import atomix-core 的任何类型。原因是 `atomix-cli/session` 的 d.ts 要发给消费方,
 * 而 atomix-core 是未发布的 fork,其类型又牵着 @anthropic-ai/sdk;这里用结构等价的本地定义,
 * session.ts 里有编译期断言保证与 core 的定义一致(PermissionMode 等)。
 * `core` 字段对外只承诺 SessionCoreApi 这个子集;运行时就是完整的 AtomixCore,内部模块用泛型参数拿到全类型。
 */

export type PermissionMode = 'step-by-step' | 'action-check' | 'free-style';
export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'none';

export interface Usage {
  useTokens: number;
  maxTokens: number;
  promptTokens: number;
  /** 最近一次请求命中缓存的输入 token(含在 promptTokens 内);服务商未返回时缺失 */
  cacheReadTokens?: number;
  /** 最近一次请求写入缓存的 token(仅 Anthropic 格式);服务商未返回时缺失 */
  cacheWriteTokens?: number;
}

/** core `session:ready` 事件数据（结构同 atomix-core 的 SessionReadyData） */
export interface SessionReadyInfo {
  workingDir: string;
  sessionId: string;
  historyLoaded: boolean;
  usage: Usage;
  projectInputHistory: string[];
}

/** 对外承诺的 core 子集:事件、权限应答、中断、释放。完整 AtomixCore 仍可用,但不在类型面上承诺 */
export interface SessionCoreApi {
  on<T>(event: string, listener: (data: T) => void): unknown;
  once<T>(event: string, listener: (data: T) => void): unknown;
  off<T>(event: string, listener: (data: T) => void): unknown;
  updatePermissionMode(mode: PermissionMode): void;
  getPermissionMode(): PermissionMode;
  interruptSession(): unknown;
  /** 处理中插入用户消息(不打断当前轮):processing 时入队返回 true,否则 false 且不入队 */
  injectUserInput(input: string, originalInput?: string): boolean;
  getCurrentSessionId(): string | null;
  respondToToolPermission(response: { toolName: string; selected: string; agentId?: string }): unknown;
  respondToAskQuestion(response: { agentId: string; answers: Record<string, string> }): unknown;
  respondToForm(response: { agentId: string; values: Record<string, unknown>; submitted: boolean }): unknown;
  dispose(): Promise<void>;
}

// ===== 选项 =====

export type PermissionDecision = 'allow' | 'deny';

/** 无人值守下一次工具权限请求(core `tool:permission:request` 的公开子集) */
export interface PermissionRequestInfo {
  agentId: string;
  toolName: string;
  title: string;
  /** 权限说明:字符串或结构化内容(Edit / Write 是 patch 对象) */
  content: string | Record<string, unknown>;
  /** core 提供的可选操作字典(仅供展示;应答只有 allow / deny 两档) */
  options: Record<string, string>;
}

/**
 * 无人值守权限策略(session-api-v1 §9.7,S5):自动应答器遇权限请求先问它,'allow' = 同意一次,'deny' = 拒绝。
 * 抛错 / 返回其他值一律按 deny(fail-closed 不变,只是把"关"之前的窗口让给调用方)。缺省 = 一律 deny
 */
export type PermissionPolicy = (req: PermissionRequestInfo) => PermissionDecision | Promise<PermissionDecision>;

export interface AskQuestionOptionInfo { label: string; description: string }
export interface AskQuestionInfo {
  question: string;
  /** 问题标签(最多 12 字符) */
  header: string;
  /** 2–4 个选项 */
  options: AskQuestionOptionInfo[];
  multiSelect: boolean;
}
/** 无人值守下一次 AskUserQuestion(core `ask:question:request` 的公开子集) */
export interface QuestionRequestInfo {
  agentId: string;
  /** 1–4 个问题 */
  questions: AskQuestionInfo[];
}
/** 问题文本 → 答案(多选用逗号分隔;也可以是选项之外的自由文本);空对象 = 跳过(记入 blocked) */
export type QuestionAnswers = Record<string, string>;
/** 无人值守提问策略:抛错 / 非对象一律按跳过 */
export type QuestionPolicy = (req: QuestionRequestInfo) => QuestionAnswers | Promise<QuestionAnswers>;

/** FormUI 字段(公开面只固定公共属性;type 对应 core FormField 的各成员,其余属性原样透传) */
export interface FormFieldInfo {
  type: string;
  key?: string;
  label?: string;
  required?: boolean;
  help?: string;
}
/** 无人值守下一次 FormUI(core `form:request` 的公开子集) */
export interface FormRequestInfo {
  agentId: string;
  title: string;
  surface: 'inline' | 'dock';
  submitLabel: string;
  fields: FormFieldInfo[];
}
/** 字段 key → 值;submitted:false = 跳过(记入 blocked) */
export interface FormAnswer { values: Record<string, unknown>; submitted: boolean }
/** 无人值守表单策略:抛错 / 非对象一律按跳过 */
export type FormPolicy = (req: FormRequestInfo) => FormAnswer | Promise<FormAnswer>;

/** 界面语言(docs/i18n-v1.md);与 core 的 Locale 同值,公开 d.ts 不能引 atomix-core 所以在此重声明 */
export type SessionLocale = 'zh-CN' | 'en-US';

/** 可嵌套的消息参数:值本身可以是另一条 {code, params}(与 core NestedMessage 同形),消费方可按自己的语言重译 */
export interface NoteMessage {
  code: string;
  params?: NoteParams;
}
export type NoteParamValue = string | number | boolean | null | undefined | NoteMessage;
export type NoteParams = Record<string, NoteParamValue>;

/**
 * 启动 / 切换备注(i18n-v1 §5):`notes: string[]` 保留不动,noteItems 是并行的结构化版本——
 * code + params 稳定,message 已按本会话语言渲染,tone 给渲染层定色(不再靠文本前缀判警告)
 */
export interface NoteItem extends NoteMessage {
  message: string;
  tone: 'info' | 'warn';
}

export interface SessionCoreOptions {
  /** Override config.json btw settings for this session only. */
  btw?: { model?: string; maxSteps?: number; timeoutMs?: number; assets?: { inlineBytes?: number; toolBytes?: number; threadBytes?: number } };
  cwd: string;
  /**
   * 本会话的用户可见文案语言(i18n-v1 §2.2):只保存到实例,不改进程默认;
   * 缺省 = 进程默认(宿主 setLocale,或 ATOMIX_LANG / 系统 locale 惰性初始化)
   */
  locale?: SessionLocale;
  /** 缺省:interactive → step-by-step;headless → free-style(与现行 -p 一致,决策 1) */
  permissionMode?: PermissionMode;
  /** true = 有人值守(权限/提问/表单由宿主 UI 应答);false(默认)= 无人值守,自动应答器 fail-closed 接管(决策 1) */
  interactive?: boolean;
  /** 无人值守下的权限策略;interactive 时忽略 */
  permissionPolicy?: PermissionPolicy;
  /** 无人值守下的 AskUserQuestion 策略;不给 = AskUser 不进工具目录(session-api-v1 §13);interactive 时忽略 */
  questionPolicy?: QuestionPolicy;
  /** 无人值守下的 FormUI 策略;不给 = FormUI 不进工具目录(session-api-v1 §13);interactive 时忽略 */
  formPolicy?: FormPolicy;
  /** 一进程多会话宿主传 true(core multiSession,session-api-v1 §3.2);交互入口保持缺省 */
  multiSession?: boolean;
  /** 缺省跟随 interactive */
  stream?: boolean;
  /** 是否加载 hooks(交互入口 true;-p 现状 false);缺省跟随 interactive */
  hooks?: boolean;
  systemPrompt?: string;
  logLevel?: LogLevel;
  /**
   * 宿主侧 sessionId 占用检查(同步):/clear 换新 id 时 core 会问候选 id 是否已被本宿主占用(serve 传进程内会话表),
   * true 则重新生成。与提交切换在同一同步段完成(session-api-v1 §10)
   */
  isSessionIdTaken?: (sessionId: string) => boolean;
}

/** 占用着会话写租约的其他主机进程;hostname / openedAt 取不到时缺省(旧版本留下的票据只有主机哈希) */
export interface SessionHolder {
  host: string;
  hostname?: string;
  pid: number;
  openedAt?: number;
}

/**
 * 要恢复的会话只被其他主机占用时询问是否接管。本机无法探测其他主机的进程,只能由调用方确认对方已不在运行;
 * 对方若仍在运行不会收到通知,两边会同时写同一份历史。返回 false = 不接管,原占用错误照常抛出
 */
export type ConfirmSessionTakeover = (holders: SessionHolder[]) => Promise<boolean>;

export interface StartSessionOptions {
  /** 会话级 harness 覆盖(不读不写项目态);缺省读 <cwd>/.atomix/harness-state.json;名字不存在直接抛错 */
  harness?: string;
  /** create-or-resume(决策 2):不存在即新建,存在即续;缺省新建 */
  sessionId?: string;
  /** 缺省不接管:会话被占用直接抛错 */
  confirmTakeover?: ConfirmSessionTakeover;
}

export type OpenSessionOptions = SessionCoreOptions & StartSessionOptions;

// ===== 句柄 =====

/**
 * 句柄品牌:公开 d.ts 里这个 symbol 只声明不导出,消费方无法构造带此键的对象,
 * 所以 startSession / discardSessionCore 拿到的句柄只可能来自 createSessionCore(review P2 ④)。
 * 运行时是 Symbol.for,session.ts 据此校验。
 */
export const SESSION_HANDLE_BRAND: unique symbol = Symbol.for('atomix-cli.sessionHandle') as never;

/** createSessionCore 的产物(不透明句柄):只读元数据 + core 子集;完整内容只有库内部知道 */
export interface SessionCoreHandle {
  readonly [SESSION_HANDLE_BRAND]: true;
  readonly core: SessionCoreApi;
  readonly cwd: string;
  readonly interactive: boolean;
  readonly permissionMode: PermissionMode;
  /** 本会话固定的文案语言(open 时解析,之后不变) */
  readonly locale: SessionLocale;
  /** 构造阶段的备注(如 marketplace 项目域与首个 session 不一致) */
  readonly notes: string[];
  /** notes 的结构化版本(同序) */
  readonly noteItems: readonly NoteItem[];
}

export interface BlockedItem {
  kind: 'permission' | 'question' | 'form';
  /** 工具名 / 表单标题 */
  name: string;
  title?: string;
  agentId?: string;
}

export interface HeldModalInputs {
  /** Actual release outcome; interruptions retain input as a draft. Absent on modal_held. */
  disposition?: 'draft' | 'restore';
  generation: number;
  segments: Array<{ seq: number; label: string; text: string; file: string; lines: [number, number] }>;
}

export interface SendResult {
  /** Parent turn handed off; the branch request may still fail before publication. */
  outcome?: 'branched';
  branchRequestId?: string;
  /** 主代理最后一条完整回复(无则空串) */
  text: string;
  /** 本轮内所有主代理完整回复(多轮工具调用间可能有多条) */
  texts: string[];
  /** 无人值守下被拒绝的权限请求 / 被跳过的提问与表单 */
  blocked: BlockedItem[];
  usage?: Usage;
  /** 输入没有发出(合并模态段期间被 interrupt):原文交回,供回填输入框;此时 error.type='aborted' */
  unsent?: string;
  /** type:会话错误类型 | 'branched'(旧轮已交出,不代表分支已发布) | 'timeout' | 'max_steps'(达到 SendOptions.maxSteps)| 'aborted'(调用方 signal / 交付前被 interrupt)| 'disposed'(执行中被 dispose) */
  error?: { type: string; message: string };
}

/** 本会话实际使用的模型(harness-model-v1 §1.5):生效值;`fallback` 列出 harness 声明但不存在、已回落 base 的槽位及声明值 */
export interface SessionModelInfo {
  main: string;
  quick: string;
  fallback?: { main?: string; quick?: string };
  /** 各槽位显式配置的温度(harness 覆盖或 profile 值);走协议默认 / 模型侧固定的槽位不出现。整体缺省 = 全部默认 */
  temperature?: { main?: number; quick?: number };
}

export interface AtomixSession<C extends SessionCoreApi = SessionCoreApi> {
  readonly core: C;
  /** 当前 sessionId(实时值:send('/clear') 后换新 id;ready.sessionId 保持打开时的原值) */
  readonly sessionId: string;
  readonly cwd: string;
  readonly harness: string;
  readonly permissionMode: PermissionMode;
  /** 生效模型(harness 覆盖优先;随 /harness use 变化,每次读取现算) */
  readonly model: SessionModelInfo;
  /** session:ready 原始数据(交互入口要 projectInputHistory) */
  readonly ready: SessionReadyInfo;
  /** harness 加载告警、agent 名单应用失败、MCP override 备注、构造期备注 */
  readonly notes: string[];
  /** notes 的结构化版本(同序):code + params 稳定,message 已按会话语言渲染 */
  readonly noteItems: readonly NoteItem[];
  /** 发送一条用户输入,等到本轮 idle 后返回。多次调用按序排队 */
  send(input: string, opts?: SendOptions): Promise<SendResult>;
  /**
   * 处理中插入用户消息(§11):不打断进行中的 send,在当前工具批次结束后追加到工具结果之后
   * (模型无工具收尾时作为新用户消息在同一轮内续跑,send 的 texts 会多出续跑的回复)。
   * 返回 true = 已排队;false = 此刻没有进行中的一轮(什么都没发生,应改用 send)。
   * 中断 / 本轮未经排空点结束时排队消息被丢弃,以 input_dropped 事件告知。注入内容原样进对话,不走命令 / @文件引用。
   */
  inject(input: string): boolean;
  /** 后台 Bash 任务(dev-docs/bash-async-plan.md §3.5):只列已成为后台任务的(前台等完的不算) */
  listBackgroundTasks(): BackgroundTaskInfo[];
  /** 杀整个进程树;幂等,已结束返回当前状态;不存在返回 undefined */
  killBackgroundTask(id: string): Promise<BackgroundTaskInfo | undefined>;
  /** 移交给系统:不再跟踪、不再随会话终止、不再通知模型 */
  detachBackgroundTask(id: string): BackgroundTaskInfo | undefined;
  /** 把正在跑的前台 Bash 命令转后台(TUI Ctrl+B);false = 此刻没有前台命令 */
  backgroundCurrentCommand(): boolean;
  /**
   * 模态输入(docs/modality-extension-v1.md §0.3):给 agent 的补充文字,不经命令行解析。到达即落盘并入缓冲,
   * 立即返回回执;自动交付间隔 ≥ modal.minIntervalMs(首句不等),空闲 send / 处理中 inject;下一次 send 会先取走
   * 缓冲,整理后拼在键盘文本之前一起交付。label 形如 voice / ocr(/^[a-z][a-z0-9-]{0,15}$/)
   */
  modal(label: string, text: string): ModalReceipt;
  /**
   * 中断当前轮(等价 ESC)并丢弃未交付的模态缓冲。expectedTurn 给了且 ≠ 当前轮号 → 不执行(reason:'stale');
   * 当前空闲 → 只清缓冲(reason:'idle')
   */
  interrupt(expectedTurn?: number): InterruptResult;
  /**
   * 交互式 /resume 的切换闸门(sessionSwitch.ts 用):在 core.createSession 之前调用——旧会话的模态缓冲与在途整理立即作废
   * (modal_dropped { reason:'session_switched' }),此前受理、还没轮到的 send 退回(aborted + unsent),切换完成前不再开轮;
   * 返回的函数在 createSession 完成后调用,放行
   */
  beginSwitch(): () => void;
  /** Freeze automatic delivery for diverge, preserving raw input for explicit resubmission. */
  holdForDiverge(): number;
  /** Restore delivery only after cancellation/rollback to the parent; a successful switch returns a draft. */
  releaseDivergeHold(generation: number, disposition?: 'draft' | 'restore'): Promise<HeldModalInputs>;
  /** 轮次快照(turn 会话内单调,/clear 后继续递增) */
  readonly turns: TurnSnapshot;
  /** 一次 quick 模型调用(无历史、无工具);走本会话的 quick 槽位 */
  quick(opts: QuickOptions): Promise<string>;
  /**
   * 交互式入口(TUI 键盘)的提交:不等本轮结束、不设超时;处理中 → inject,空闲 → 开新一轮。
   * 有未交付的模态段时与 send 同规则先合并(整理后拼在前面,一次交付);合并期间被打断 → 不发,`unsent`。
   * input 可为多模态块数组(此时 original 为其文本形式)。多次调用保序
   */
  submitInteractive(input: string | ReadonlyArray<Record<string, unknown>>, original?: string): Promise<InteractiveSubmitResult>;
  /**
   * 事件:core 事件之外,还有会话层的 turn_start / turn_end / modal_delivered / modal_dropped
   * (data 即 SessionLifecycleEvent)
   */
  on<T>(event: string, listener: (data: T) => void): void;
  off<T>(event: string, listener: (data: T) => void): void;
  /** 立即结束:中断进行中的一轮(其 send 以 error.type='disposed' 返回),排队中的 send 拒绝,再释放 core */
  dispose(): Promise<void>;
}

export interface SendOptions {
  /** 整个任务(本次 send 从发出到 idle)的超时,不是单步;缺省 10 分钟,<=0 不限 */
  timeoutMs?: number;
  signal?: AbortSignal;
  /**
   * 步数上限:一步 = 主代理一次模型回复(子代理的调用不计)。第 N 步回复仍要调工具(任务没完)即中止,
   * error.type='max_steps',第 N 步请求的工具不执行。缺省不限
   */
  maxSteps?: number;
}

// ===== 模态输入 / 轮次(docs/modality-extension-v1.md Part 0)=====

export interface ModalReceipt {
  seq: number;
  /** 原文落盘文件(只追加)与正文行号(1 起,闭区间) */
  file: string;
  lines: [number, number];
  queued: true;
  /** 预计自动交付时刻(epoch ms;键盘提交会提前) */
  flushAt: number | null;
  /** Frozen for a branch; explicit user submission is required after release. */
  held?: true;
}

export interface QuickOptions {
  system: string;
  /** 数组 = 同一条 user 消息里的多个 text 块(只追加的长输入按块切,利于缓存命中) */
  prompt: string | string[];
  maxTokens?: number;
  signal?: AbortSignal;
  /** 给了就写进 `<会话>@<名字>` 分代理 LLM 日志 */
  logAgentId?: string;
}

export type TurnOutcome = 'completed' | 'interrupted' | 'failed' | 'branched';

export interface TurnSnapshot {
  /** 当前轮号(空闲时 = 上一轮号;尚无轮次为 0) */
  turn: number;
  processing: boolean;
  lastOutcome: TurnOutcome | null;
}

export type BackgroundTaskStatus = 'running' | 'exited' | 'killed' | 'timed_out' | 'failed';
export type BackgroundTaskReason = 'requested' | 'wait_timeout' | 'user_message' | 'user_background';

/** 后台 Bash 任务快照(dev-docs/bash-async-plan.md §3.2) */
export interface BackgroundTaskInfo {
  id: string;
  agentId: string;
  command: string;
  description: string;
  pid: number | null;
  status: BackgroundTaskStatus;
  exitCode: number | null;
  startedAt: number;
  endedAt: number | null;
  /** 成为后台任务的原因 */
  reason: BackgroundTaskReason | null;
  detached: boolean;
  /** stdout + stderr 合并日志文件 */
  logFile: string;
}

export interface InterruptResult {
  interrupted: boolean;
  turn: number;
  reason?: 'stale' | 'idle';
}

/** submitInteractive 的结局:modalText = 合并在前面的模态整理稿(界面回显用) */
export type InteractiveSubmitResult =
  | { mode: 'send' | 'inject'; modalText?: string }
  | { mode: 'unsent' };

export interface SessionBranchInfo {
  requestId: string;
  checkpointId: string;
  metadata: {
    schemaVersion: 1; sessionId: string; createdAt?: number; updatedAt: number;
    parentSessionId?: string; forkCheckpointId?: string; forkedAt?: number;
  };
  todos: Array<{ content: string; status: 'pending' | 'in_progress' | 'completed'; activeForm: string }>;
}

export type SessionLifecycleEvent =
  | ({ type: 'modal_held' } & HeldModalInputs)
  | { type: 'turn_start'; turn: number; source: string }
  | { type: 'turn_end'; turn: number; outcome: TurnOutcome; lastMessage: string | null }
  /** text = 实际交给 core 的整理稿(长段为压缩稿 + 原文指针) */
  | { type: 'modal_delivered'; mode: 'send' | 'inject' | 'merged'; seqs: number[]; labels: string[]; chars: number; text: string }
  /** 未交付的模态段被丢弃(打断 / 释放):segments 带原文,客户端可回填输入框让用户决定重发 */
  | { type: 'modal_dropped'; seqs: number[]; reason: string; segments: Array<{ seq: number; label: string; text: string; file: string; lines: [number, number] }> }
  /**
   * 会话换了 id(/clear 换新会话、/resume 切到别的会话),两种情形一个事件:此前的模态缓冲与在途整理已按
   * modal_dropped { reason:'session_switched' } 交回,模态原文改落新会话的文件;客户端应作废对旧会话的迟到输入,此后按新 id 寻址
   */
  | { type: 'session_switched'; sessionId: string; previousSessionId: string | null; reason: 'cleared' | 'resumed' | 'diverged'; usage: Usage; branch?: SessionBranchInfo };

// ===== stream-json / serve 事件(streamEvents.ts)=====

/** Side-thread events never reuse main text, usage or state event names. */
export type BtwStreamEvent = {
  sessionId: string; generation: number; threadId: string; requestId: string;
} & (
  | { type: 'btw_chunk'; chunk: { type: 'text' | 'thinking'; content: string; delta: string } | { type: 'reset'; attempt: number } }
  | { type: 'btw_message'; role: 'user' | 'assistant'; content: string }
  | { type: 'btw_usage'; usage: unknown }
  | { type: 'btw_tool'; toolUseId: string; name: string; readAt: number }
  | { type: 'btw_ended'; status: 'completed' | 'cancelled' | 'failed' | 'limited'; error?: string }
);

export type StreamEvent =
  | BtwStreamEvent
  | { type: 'state'; state: string }
  | { type: 'tool_start'; agentId: string; toolName: string; toolUseId: string; title: string }
  | { type: 'text'; delta: string }
  | { type: 'thinking'; delta: string }
  | { type: 'message'; agentId: string; content: string; hasToolCalls: boolean }
  | { type: 'tool_complete'; agentId: string; toolName: string; title: string; summary: string }
  | { type: 'tool_error'; agentId: string; toolName: string; title: string; content: string }
  /** serve 的 permissionPrompt:'ask' 下带 requestId / content / options,用 session.permit 应答 */
  | { type: 'permission_request'; agentId: string; toolName: string; title: string; requestId?: string; content?: string | Record<string, unknown>; options?: Record<string, string> }
  /** AskUserQuestion;serve 的 permissionPrompt:'ask' 下带 requestId,用 session.answer 应答 */
  | { type: 'question_request'; agentId: string; questions: AskQuestionInfo[]; requestId?: string }
  /** FormUI;serve 的 permissionPrompt:'ask' 下带 requestId,用 session.form 应答 */
  | { type: 'form_request'; agentId: string; title: string; surface: 'inline' | 'dock'; submitLabel: string; fields: FormFieldInfo[]; requestId?: string }
  | { type: 'agent_start'; taskId: string; subagentType: string; description: string }
  | { type: 'agent_end'; taskId: string; status: string; content: string }
  | { type: 'bash_task_start'; id: string; agentId: string; command: string; description: string; pid: number | null; reason: BackgroundTaskReason }
  | { type: 'bash_task_end'; id: string; agentId: string; command: string; status: BackgroundTaskStatus; exitCode: number | null; durationMs: number; tail: string }
  | { type: 'usage'; agentId: string; usage: Usage }
  /** compact done:error = 失败(摘要失败,可能已截断回退);skipped = 没执行压缩的原因(如手动 /compact 时上下文不足窗口 10%),不是失败 */
  | { type: 'compact'; phase: 'start' | 'done'; agentId: string; messageCount?: number; tokenBefore?: number; tokenCompact?: number; error?: string; skipped?: string }
  | { type: 'interrupted'; agentId: string; content: string }
  /** 处理中插入的消息已排队(pending = 队列长度)/ 已拼进对话(mode:tool_result = 追加在工具结果后;turn = 无工具收尾时作为新用户消息续跑)/ 被丢弃 */
  | { type: 'input_queued'; agentId: string; text: string; pending: number }
  | { type: 'input_injected'; agentId: string; text: string; mode: 'tool_result' | 'turn' }
  | { type: 'input_dropped'; agentId: string; texts: string[]; reason: 'interrupted' | 'turn_ended' }
  | { type: 'error'; errorType: string; message: string }
  /** /clear 完成:上下文已清空且换了新 sessionId(旧会话历史文件保留,可 resume);之后按新 id 寻址(serve 下旧 id 仍可用) */
  | { type: 'session_cleared'; sessionId: string; previousSessionId: string | null; usage: Usage };

/** 历史会话条目(resume.ts listSessions) */
export interface SessionEntry {
  sessionId: string;
  file: string;
  date: string;
  mtime: Date;
  /** Legacy histories may lack creation time; mtime is only a sorting fallback. */
  createdAt?: number;
  updatedAt?: number;
  parentSessionId?: string;
  forkCheckpointId?: string;
  /** 首条用户消息摘要 */
  preview: string;
}

// ===== `atomix serve` 协议(serve.ts;docs/session-api-v1.md §6 / §9)=====
// stdio:stdin 每行一个请求,stdout 每行一条记录;WebSocket(`--listen`):每个文本帧一条请求 / 一条记录。
// 记录 type:'server' | 'response' | 'event'。事件记录里的 event 沿用 StreamEvent 形状(外加 ws 多连接下
// 接管时的 dropped);session.send 的响应里是 SendResult。两种传输的协议内容完全一致。

export interface ServeOpenParams {
  /** 缺省 = serve 启动时的 -C / 进程 cwd */
  cwd?: string;
  harness?: string;
  permissionMode?: PermissionMode;
  /** create-or-resume;同一 serve 进程内同一 id 只能打开一次 */
  sessionId?: string;
  systemPrompt?: string;
  hooks?: boolean;
  /**
   * 人在回路(§9.7):'refuse'(缺省)= 无人值守 fail-closed:权限直接拒、AskUser 空答、FormUI 不提交;
   * 'ask' = 把 permission_request / question_request / form_request(带 requestId)推给持有者,
   * 等 session.permit / session.answer / session.form 应答;permitTimeoutMs 内未应答、会话无主、本轮结束一律按拒绝 / 跳过
   */
  permissionPrompt?: 'refuse' | 'ask';
  /** 覆盖本会话的应答等待时长(缺省取 serve 的 --permit-timeout,60000) */
  permitTimeoutMs?: number;
}

export type ServeRequest =
  | { id: string | number; op: 'session.open'; params: ServeOpenParams }
  | { id: string | number; op: 'session.send'; params: { session: string; input: string; timeoutMs?: number } }
  | { id: string | number; op: 'session.interrupt'; params: { session: string; expectedTurn?: number } }
  /** 模态输入(§0.3):label 形如 voice / ocr;结果 ServeModalResult,交付另以 modal_delivered 事件告知 */
  | { id: string | number; op: 'session.modal'; params: { session: string; label: string; text: string } }
  /** 一次 quick 调用(每连接并发上限 2,超出 busy) */
  | { id: string | number; op: 'llm.quick'; params: { session: string; system: string; prompt: string; maxTokens?: number } }
  /** 处理中插入消息(§11):不排队、不打断进行中的 send;queued:false = 此刻没有进行中的一轮。控制面请求,不受在途上限约束 */
  | { id: string | number; op: 'session.inject'; params: { session: string; input: string } }
  /** close 排在该会话前面的 send 之后;force = 先中止进行中与排队中的 send(它们以 aborted 返回)再关 */
  | { id: string | number; op: 'session.close'; params: { session: string; force?: boolean } }
  /** ws 多连接:接管无主(持有者已断线)的会话,成为持有者并按序回放断线期间缓冲的事件;有主 → conflict */
  | { id: string | number; op: 'session.attach'; params: { session: string } }
  /** 应答 permissionPrompt:'ask' 下的权限请求;requestId 不存在或已超时 → not_found;只有持有者能应答 */
  | { id: string | number; op: 'session.permit'; params: { session: string; requestId: string; decision: PermissionDecision } }
  /** 应答 question_request:answers = 问题文本 → 答案(多选逗号分隔);空对象 = 跳过 */
  | { id: string | number; op: 'session.answer'; params: { session: string; requestId: string; answers: QuestionAnswers } }
  /** 应答 form_request:values = 字段 key → 值;submitted 缺省 true,false = 跳过 */
  | { id: string | number; op: 'session.form'; params: { session: string; requestId: string; values: Record<string, unknown>; submitted?: boolean } }
  /**
   * TUI 托管专有(§12.6;ready 记录的 capabilities 里列出才可用,否则 unsupported):写输入框草稿。
   * mode 缺省 'append'(追加到末尾);'replace' 只在输入框为空时成立,非空 → busy
   */
  | { id: string | number; op: 'ui.draft'; params: { session: string; text: string; mode?: 'append' | 'replace' } }
  /** TUI 托管专有:状态栏里显示一段短文本(≤ 80 字符,单行);text 为空 = 清除;ttlMs 到期自动清除(缺省 5000) */
  | { id: string | number; op: 'ui.status'; params: { session: string; text: string; ttlMs?: number } }
  | { id: string | number; op: 'session.list'; params?: Record<string, never> }
  | { id: string | number; op: 'history.list'; params: { cwd?: string } }
  | { id: string | number; op: 'harness.list'; params?: Record<string, never> }
  | { id: string | number; op: 'server.ping'; params?: Record<string, never> }
  | { id: string | number; op: 'server.shutdown'; params?: Record<string, never> };

export type ServeOp = ServeRequest['op'];

/** 本进程内一个活跃会话的摘要 */
export interface ServeSessionInfo {
  sessionId: string;
  cwd: string;
  harness: string;
  permissionMode: PermissionMode;
  model: SessionModelInfo;
  /** 进行中 + 排队中的 send 数 */
  pending: number;
  /** 轮次快照(§0.3b):客户端以此为基线,之后跟 turn_start / turn_end 事件 */
  turn: number;
  processing: boolean;
  lastOutcome: TurnOutcome | null;
  /** 本连接是否持有该会话(stdio 恒 true) */
  owned: boolean;
  /** 当前无主(持有者已断线,等待 attach 或 detach-ttl 到期;stdio 恒 false) */
  detached: boolean;
}

export interface ServeOpenResult extends ServeSessionInfo {
  notes: string[];
  noteItems: NoteItem[];
  historyLoaded: boolean;
  usage: Usage;
}

export interface ServeSendResult extends SendResult {
  sessionId: string;
}

export interface ServeModalResult extends ModalReceipt {
  sessionId: string;
}

export interface ServeAttachResult extends ServeSessionInfo {
  /** 回放的缓冲事件条数 */
  replayed: number;
  /** 缓冲超限被丢弃的最早事件条数(>0 时回放前先推一条 dropped 事件) */
  dropped: number;
}

export type ServeResult =
  | ServeOpenResult
  | ServeSendResult
  /** interrupted = 中止的 send 数;expectedTurn 与当前轮不符时 0 且 reason:'stale' */
  | { sessionId: string; interrupted: number; turn: number; reason?: 'stale' | 'idle' }
  | { sessionId: string; queued: boolean }
  | ServeModalResult
  | { sessionId: string; text: string }
  /** ui.draft:length = 写入后输入框全文的字符数 */
  | { sessionId: string; draft: true; length: number }
  | { sessionId: string; status: true }
  | { sessionId: string; closed: true }
  | ServeAttachResult
  | { sessionId: string; requestId: string; decision: PermissionDecision }
  | { sessionId: string; requestId: string; answered: true }
  | { sessionId: string; requestId: string; submitted: boolean }
  | { sessions: ServeSessionInfo[] }
  | { cwd: string; sessions: Array<Omit<SessionEntry, 'mtime'> & { mtime: string }> }
  | { harnesses: string[] }
  | { pong: true; version: string; sessions: number }
  | { shutdown: true };

/**
 * error.type:'protocol'(不是合法 JSON / 不是对象 / 缺 id(id 须为非空 string 或安全整数)/ id 在途重复 / 未知 op
 * / 超单行上限 / 正在关闭)| 'args'(参数缺失或类型不对:boolean / number 严格按类型,cwd 必须是目录)
 * | 'not_found'(session 不存在 / permit 的 requestId 不存在或已超时)| 'conflict'(session id 已打开 / attach 有主会话)
 * | 'forbidden'(ws 多连接:对非本连接持有的会话 send / interrupt / close;无主会话须先 attach)
 * | 'limit'(活跃会话数 / 在途请求数超上限;shutdown / ping / interrupt / force close 不受在途上限约束)
 * | 'busy'(llm.quick 每连接并发超上限)
 * | 'init'(打开失败)| 'internal'
 */
export type ServeResponse =
  | { type: 'response'; id: string | number | null; ok: true; result: ServeResult }
  | { type: 'response'; id: string | number | null; ok: false; error: { type: string; message: string } };

/** 接管无主会话时,断线期间缓冲超限被丢弃的最早事件条数(回放前推一条) */
export interface ServeDroppedEvent {
  type: 'dropped';
  count: number;
}

/**
 * TUI 托管专有:用户在输入框执行了该程序在 `modal.programs[].commands` 里声明的斜杠命令(§12.6)。
 * 只发给声明它的那个程序;atomix 不解释 args。
 */
export interface ServeUiCommandEvent { type: 'ui_command'; command: string; args: string }

export type ServeEvent = StreamEvent | ServeDroppedEvent | SessionLifecycleEvent | ServeUiCommandEvent;

export interface ServeEventRecord {
  type: 'event';
  session: string;
  event: ServeEvent;
}

/** `--listen` 模式 stdout 的 ready 记录附带接入信息(宿主 spawn 后读第一行即可) */
export interface ServeListenInfo {
  url: string;
  /** 未用 --token-file 时在此回传(自动生成或 --token 指定) */
  token?: string;
  /** --token-file:token 已写入该文件(0600),不回传 */
  tokenFile?: string;
}

export interface ServeServerRecord {
  type: 'server';
  status: 'ready' | 'shutdown';
  version: string;
  pid: number;
  cwd: string;
  listen?: ServeListenInfo;
  /** 每个连接的 ready 记录带:服务端在通用协议之外支持的可选动词(TUI 托管:ui.draft / ui.status);没有则不带 */
  capabilities?: string[];
  /** 每个连接的 ready 记录带:单条请求字节上限(stdio 单行 / ws 单帧);stdout 的两条 server 记录不带 */
  limits?: { maxRequestBytes: number };
}

export type ServeRecord = ServeResponse | ServeEventRecord | ServeServerRecord;

// ===== serve 薄客户端(serveClient.ts;两种传输统一成 request + 事件)=====

/** WebSocket URL (`wss://host:port` or loopback `ws://host:port`,token 走 Authorization 头)或带 stdin / stdout 的对象(ChildProcess 或任意流对) */
export type ServeTarget = string | { stdin: NodeJS.WritableStream | null; stdout: NodeJS.ReadableStream | null };

export interface ServeClientOptions {
  /** Optional PEM CA bundle for WSS, replacing the default trusted roots for this connection. */
  ca?: string;
  /** ws 接入 token(stdout ready 记录里的 listen.token);stdio 不需要 */
  token?: string;
  /** 握手 + 等 ready 记录的超时(缺省 10000) */
  connectTimeoutMs?: number;
  /** 每个请求的缺省超时(缺省不超时:send 可能很长);到点以 type:'timeout' 拒绝,迟到的响应丢弃 */
  requestTimeoutMs?: number;
}

export interface ServeRequestOptions {
  /** 覆盖本次请求的超时 */
  timeoutMs?: number;
}

/** 连接断开信息:ws 带关闭码与原因;stdio 只表示 stdout 结束 */
export interface ServeCloseInfo {
  code?: number;
  reason?: string;
}

export interface ServeClient {
  /** 连接后收到的第一条 ready 记录 */
  readonly ready: ServeServerRecord;
  readonly closed: boolean;
  /** 服务端 ready 记录里给的单条请求字节上限(旧服务端没给时取 1 MiB) */
  readonly maxRequestBytes: number;
  /**
   * 发一个请求,resolve 为 result;ok:false 时 reject ServeRequestError(带 error.type);连接断开时在途请求全部以
   * type:'closed' reject;序列化后超过 maxRequestBytes 的请求在本地以 type:'protocol' reject、不上线(服务端对超限
   * 请求回的是没有 id 的 protocol 错误,客户端无法关联)
   */
  request<R = ServeResult>(op: ServeOp, params?: Record<string, unknown>, opts?: ServeRequestOptions): Promise<R>;
  /** 会话事件(所有会话;按 rec.session 自行分流);返回取消订阅函数 */
  onEvent(listener: (rec: ServeEventRecord) => void): () => void;
  /** 服务端回的无法关联到请求的错误(id 为 null 的 response):本客户端只发合法请求,正常不会出现;出现即协议层异常 */
  onProtocolError(listener: (error: { type: string; message: string }) => void): () => void;
  /** ready 之后的 server 记录(shutdown) */
  onServer(listener: (rec: ServeServerRecord) => void): () => void;
  onClose(listener: (info: ServeCloseInfo) => void): () => void;
  /** 关闭连接:ws 发 1000;stdio 结束 stdin(服务端排空后退出) */
  close(): Promise<void>;
}
