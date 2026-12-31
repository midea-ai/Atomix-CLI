/**
 * 会话装配库（docs/session-api-v1.md §4）。
 *
 * 把 oneshot / repl / tui 三处重复的"建 core → harness → createSession → 启停名单 → 项目级 MCP override"
 * 收成一份,并给外部程序(辩论/面试/桌游模拟器、serve)一个成品会话句柄:
 *   openSession({ cwd, harness, permissionMode, sessionId }) → { send(text) → 回复, dispose() }
 *
 * 两段式给交互入口用(模型向导必须在 createSession 之前跑):
 *   createSessionCore(opts) 只构造 core;startSession(handle, opts) 做其余装配。
 *
 * 公开类型面在 sessionTypes.ts(自包含,不依赖 atomix-core 类型);本文件是实现,core 用完整 AtomixCore。
 * 句柄带品牌 symbol(SESSION_HANDLE_BRAND):公开面上只能从 createSessionCore 拿到,内部据此安全地取完整 core。
 * 本模块不碰 stdout/stderr:进度与告警都以 notes / 事件的形式交给调用方。
 */
import { validateSessionId } from './sessionId';
import { resumeTimer } from './resumeTiming';
import { errText } from './errText';
import { createSessionWithTakeover } from './sessionTakeover';
import { AtomixCore, DEFAULT_PERMISSION_MODE, getLocale, normalizeLocale } from 'atomix-core';
import type { PermissionMode as CorePermissionMode, LogLevel as CoreLogLevel, Translator } from 'atomix-core';
import { cliI18n, t, type CliMessageKey } from './i18n';
import type {
  SessionReadyData,
  SessionClearedData,
  MessageCompleteData,
  StateUpdateData,
  SessionErrorData,
  ConversationUsageData,
  ToolPermissionRequestData,
  AskQuestionRequestData,
  FormRequestData,
  ToolExecutionCompleteData,
  ToolExecutionErrorData,
  TaskAgentStartData,
  TaskAgentEndData,
  CompactStartData,
  CompactExecData,
  SessionInterruptedData,
  InputQueuedData,
  InputInjectedData,
  InputDroppedData,
  TextChunkData,
  Usage,
} from 'atomix-core/event';
import {
  SESSION_HANDLE_BRAND,
  type PermissionMode,
  type PermissionPolicy,
  type PermissionDecision,
  type QuestionPolicy,
  type QuestionAnswers,
  type FormPolicy,
  type FormAnswer,
  type LogLevel,
  type Usage as PublicUsage,
  type SessionReadyInfo,
  type SessionCoreOptions,
  type StartSessionOptions,
  type OpenSessionOptions,
  type SessionCoreHandle as PublicSessionCoreHandle,
  type AtomixSession as PublicAtomixSession,
  type SendOptions,
  type SendResult,
  type BlockedItem,
  type SessionModelInfo,
  type NoteItem,
  type NoteMessage,
  type ModalReceipt,
  type SessionBranchInfo,
  type QuickOptions,
  type TurnSnapshot,
  type InterruptResult,
  type InteractiveSubmitResult,
  type SessionLifecycleEvent,
  type BackgroundTaskInfo,
  type BackgroundTaskStatus,
  type BackgroundTaskReason,
} from './sessionTypes';
import type {
  ChunkData, MessageData, ToolCompleteData, ToolErrorData, PermissionData, QuestionData, FormData, AgentStartData, AgentEndData,
  UsageData, CompactStart, CompactExec, InterruptedData, ErrorData, StateData, InputQueued, InputInjected, InputDropped,
} from './streamEvents';
import { ATOMIX_TOOLS, ATOMIX_DEFER_TOOLS } from './tools';
import { buildSkillsExtraDirs, applyDisabledSkills } from './skills';
import { applyDisabledAgents } from './agents';
import { initHarness, verifyHarnessMcpNames, getActiveHarnessName, effectiveModels, effectiveTemperatures, type HarnessBaseline } from './harness';
import { syncInheritedMcp } from './mcpInherit';
import {
  syncMarketplaceMcp, buildAgentsExtraDirs, buildCommandsExtraDirs, initMarketplaceProject,
  registerSessionDirs, unregisterSessionDirs,
} from './marketplace';
import { applyMcpHotUpdates } from './marketplaceCommand';
import { loadHooks } from './hooksLoader';
import { atomixLogLevel } from './quiet';
import { readConfig, buildContextFilesConfig, buildPotentialContextFiles, type AtomixConfig, type ContextFilesConfig } from './appConfig';
import { TurnTracker } from './turnTracker';
import { ModalBuffer, ModalStore, modalDir, resolveModalConfig, type ModalConfig, type ModalDelivery, type KeyboardTake, type ModalHeldInfo } from './modal';
import { collectVocabulary } from './vocabulary';

export type {
  SessionCoreOptions, StartSessionOptions, OpenSessionOptions, SendOptions, SendResult, BlockedItem, NoteItem, NoteMessage,
  ModalReceipt, QuickOptions, TurnSnapshot, InterruptResult, InteractiveSubmitResult, SessionLifecycleEvent,
  BackgroundTaskInfo, BackgroundTaskStatus, BackgroundTaskReason,
} from './sessionTypes';

// ===== 公开类型面与 core 定义的编译期一致性断言(sessionTypes / streamEvents 不 import core 类型,靠这里兜底)=====
type Equal<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
/** core 事件数据必须能喂给 streamEvents 的输入子集 */
type Feeds<Core, Local> = [Core] extends [Local] ? true : false;
const _typeChecks: [
  Equal<PermissionMode, CorePermissionMode>,
  Equal<LogLevel, CoreLogLevel>,
  Equal<PublicUsage, Usage>,
  Equal<SessionReadyInfo, SessionReadyData>,
  Feeds<StateUpdateData, StateData>,
  Feeds<TextChunkData, ChunkData>,
  Feeds<MessageCompleteData, MessageData>,
  Feeds<ToolExecutionCompleteData, ToolCompleteData>,
  Feeds<ToolExecutionErrorData, ToolErrorData>,
  Feeds<ToolPermissionRequestData, PermissionData>,
  Feeds<AskQuestionRequestData, QuestionData>,
  Feeds<FormRequestData, FormData>,
  Feeds<TaskAgentStartData, AgentStartData>,
  Feeds<TaskAgentEndData, AgentEndData>,
  Feeds<ConversationUsageData, UsageData>,
  Feeds<CompactStartData, CompactStart>,
  Feeds<CompactExecData, CompactExec>,
  Feeds<SessionInterruptedData, InterruptedData>,
  Feeds<InputQueuedData, InputQueued>,
  Feeds<InputInjectedData, InputInjected>,
  Feeds<InputDroppedData, InputDropped>,
  Feeds<SessionErrorData, ErrorData>,
] = [true, true, true, true, true, true, true, true, true, true, true, true, true, true, true, true, true, true, true, true, true, true];
void _typeChecks;

/** 内部句柄:core 是完整 AtomixCore,配置快照带具体类型(公开面上只有只读元数据 + core 子集) */
export interface SessionCoreHandle extends PublicSessionCoreHandle {
  readonly core: AtomixCore;
  readonly appConfig: AtomixConfig;
  /** 会话绑定 translator(i18n-v1 §2.2):engine 上下文之外的 cli 文案(notes / 校验)用它,不用进程默认 */
  readonly t: Translator<CliMessageKey>;
  readonly contextFiles: ContextFilesConfig;
  readonly baseline: HarnessBaseline;
  /** 无人值守权限 / 提问 / 表单策略(构造期记下,startSession 时交给自动应答器) */
  readonly permissionPolicy?: PermissionPolicy;
  readonly questionPolicy?: QuestionPolicy;
  readonly formPolicy?: FormPolicy;
}
/** 内部会话:core 是完整 AtomixCore */
export type AtomixSession = PublicAtomixSession<AtomixCore>;

/** 公开句柄 → 内部句柄:品牌 symbol 保证只可能来自 createSessionCore(review P2 ④) */
function internalHandle(handle: PublicSessionCoreHandle): SessionCoreHandle {
  if (!handle || (handle as { [SESSION_HANDLE_BRAND]?: unknown })[SESSION_HANDLE_BRAND] !== true) {
    throw new Error('invalid session handle: it must come from createSessionCore()');
  }
  return handle as SessionCoreHandle;
}

const MAIN = 'main';
export const DEFAULT_SYSTEM_PROMPT = 'You are Atomix, a CLI coding agent bound to the current working directory.';
export const DEFAULT_SEND_TIMEOUT_MS = 10 * 60 * 1000;

// ===== session id 校验(review P1 ②;CLI 与 npm API 共用)=====

export { SESSION_ID_PATTERN, validateSessionId } from './sessionId';

// ===== 进程级准备(一次) =====

let preparedCwd: string | null = null;

/**
 * marketplace 项目域 + 全局 MCP 文件同步,须在 AtomixCore 构造前(MCPManager 构造期读全局 mcp.json)。
 * marketplace 项目域是进程级的(session-api-v1 §7):首个 cwd 定域,后续不同 cwd 的 session 不改域,返回备注。
 */
export function prepareProcessNote(cwd: string): NoteMessage | null {
  if (preparedCwd === null) {
    initMarketplaceProject(cwd);
    syncInheritedMcp();
    syncMarketplaceMcp();
    preparedCwd = cwd;
    return null;
  }
  if (preparedCwd !== cwd) {
    return { code: 'cli.note.projectDomainBound', params: { cwd: preparedCwd } };
  }
  return null;
}

/** 公开版(契约不变:string | null):备注按进程默认语言渲染;createSessionCore 内部用 prepareProcessNote 拿结构化版本 */
export function prepareProcess(cwd: string): string | null {
  const n = prepareProcessNote(cwd);
  return n ? cliI18n.t(n.code as CliMessageKey, n.params) : null;
}

/** 备注按会话语言渲染一次;code / params 原样保留给程序化消费者重译 */
export function renderNote(t: Translator<CliMessageKey>, m: NoteMessage, tone: NoteItem['tone']): NoteItem {
  return { code: m.code, params: m.params, message: t(m.code as CliMessageKey, m.params), tone };
}

// ===== 阶段一:构造 core =====

export function createSessionCore(opts: SessionCoreOptions): SessionCoreHandle {
  const interactive = opts.interactive ?? false;
  const permissionMode: PermissionMode = opts.permissionMode ?? (interactive ? DEFAULT_PERMISSION_MODE : 'free-style');
  // 语言只存到实例(core 配置 + 会话绑定 translator),不 setLocale:先开 en-US 会话不能让后面的缺省会话跟着变英文
  const locale = normalizeLocale(opts.locale) ?? getLocale();
  const t = cliI18n.forLocale(locale);
  const noteItems: NoteItem[] = [];
  const prepNote = prepareProcessNote(opts.cwd);
  if (prepNote) noteItems.push(renderNote(t, prepNote, 'info'));
  const notes = noteItems.map((n) => n.message);
  const appConfig = readConfig();
  // 记忆 / 人设配置只在启动时读一次:core 拿的是这份快照,/status 也展示这份(docs/memory-v1.md §9);
  // memoryFiles 同时作 harness 记忆基线
  const contextFiles = buildContextFilesConfig(opts.cwd, appConfig);
  const hookCfg = (opts.hooks ?? interactive) ? loadHooks(opts.cwd) : {};
  // session-api-v1 §13:交互工具只在有人能答时进目录。headless 下没给策略的那个就摘(harness 显式列出也摘,见 HarnessBaseline.excludeTools)
  const excludeTools = interactive ? [] : [...(opts.questionPolicy ? [] : ['AskUser']), ...(opts.formPolicy ? [] : ['FormUI'])];
  const useTools = ATOMIX_TOOLS.filter((n) => !excludeTools.includes(n));
  // 三个目录数组 core 持有同一引用;登记后 marketplace 启停可对本 session 原地重算(§7)
  const dirs = { skills: buildSkillsExtraDirs(), agents: buildAgentsExtraDirs(), commands: buildCommandsExtraDirs() };
  const core = new AtomixCore({
    workingDir: opts.cwd,
    logLevel: opts.logLevel ?? atomixLogLevel(),
    locale,
    stream: opts.stream ?? interactive,
    btw: { ...appConfig.btw, ...opts.btw,
      ...(appConfig.btw?.assets || opts.btw?.assets ? { assets: { ...appConfig.btw?.assets, ...opts.btw?.assets } } : {}),
    },
    useTools,
    deferBuiltinTools: ATOMIX_DEFER_TOOLS,
    skillsExtraDirs: dirs.skills,
    agentsExtraDirs: dirs.agents,
    commandsExtraDirs: dirs.commands,
    ...hookCfg,
    ...contextFiles,
    permissionMode,
    // 交互模式下文件编辑必须过权限卡;无人值守靠 permissionMode(free-style 全放行,其余由自动应答器 fail-closed)
    skipFileEditPermission: false,
    multiSession: opts.multiSession ?? false,
    systemPrompt: opts.systemPrompt ?? DEFAULT_SYSTEM_PROMPT,
    ...(opts.isSessionIdTaken ? { isSessionIdTaken: opts.isSessionIdTaken } : {}),
  });
  registerSessionDirs(core, dirs);
  const potential = buildPotentialContextFiles(opts.cwd, appConfig);
  const baseline: HarnessBaseline = {
    useTools,
    deferBuiltinTools: ATOMIX_DEFER_TOOLS,
    ...(excludeTools.length ? { excludeTools } : {}),
    memoryFiles: contextFiles.memoryFiles,
    personaFile: contextFiles.personaFile,
    potentialMemoryFiles: potential.memoryFiles,
    thinking: false, // cli 构造 core 时 thinking 关;harness 未声明即回到这里
  };
  return { [SESSION_HANDLE_BRAND]: true, core, cwd: opts.cwd, interactive, permissionMode, locale, t, appConfig, contextFiles, baseline, notes, noteItems, permissionPolicy: opts.permissionPolicy, questionPolicy: opts.questionPolicy, formPolicy: opts.formPolicy };
}

/** 模型是否已配置(headless 入口在 startSession 前检查;交互入口走向导) */
export async function isModelConfigured(handle: PublicSessionCoreHandle): Promise<boolean> {
  const md = await internalHandle(handle).core.getModelData().catch(() => null);
  return !!(md && md.modelList?.length && md.taskConfig?.main);
}

/** 构造了 core 但不再 startSession(向导取消等)时释放:注销登记 + dispose core */
export async function discardSessionCore(handle: PublicSessionCoreHandle): Promise<void> {
  const h = internalHandle(handle);
  unregisterSessionDirs(h.core);
  await h.core.dispose().catch(() => {});
}

// ===== 阶段二:harness + createSession + 装配 =====

/**
 * 顺序(review P1):
 *   1. initHarness —— 只 mutate initialConfig,不依赖已启动会话;放在 createSession 之前,SessionStart hook
 *      与首轮看到的就是调用方指定的装配,而不是 base
 *   2. await core.createSession —— 完整等到 SessionStart hook 跑完、状态 idle 才返回;hook 抛错在这里冒出来
 *      (session:ready 只是中间事件,只等它会与 hook 并发、吞掉 hook 错误)
 *   3. skill/agent 启停名单(依赖 createSession 建好的注册表)→ 项目级 MCP override → harness mcp 段名字核对
 *      (verifyHarnessMcpNames:initHarness 时 MCP 视图还没读 mcp.json,对空集核对必然全"不存在")
 */
export async function startSession(handle: PublicSessionCoreHandle, opts: StartSessionOptions = {}): Promise<AtomixSession> {
  const endAssembly = resumeTimer('session assembly total');
  const h = internalHandle(handle);
  const { core, cwd } = h;
  if (opts.sessionId !== undefined) validateSessionId(opts.sessionId);
  const noteItems: NoteItem[] = [...h.noteItems];
  const warn = initHarness(core, cwd, h.baseline, opts.harness !== undefined ? { harness: opts.harness } : {});
  if (warn) noteItems.push(warn);

  let ready: SessionReadyData | undefined;
  const endReady = resumeTimer('core ready event');
  const endCore = resumeTimer('core createSession including hooks');
  const onReady = (d: SessionReadyData): void => { ready = d; endReady(); };
  core.once<SessionReadyData>('session:ready', onReady);
  try {
    await createSessionWithTakeover(core, opts.sessionId, opts.confirmTakeover);
  } finally {
    core.off('session:ready', onReady);
    endCore();
  }
  if (!ready) throw new Error('createSession returned without a session:ready event');

  applyDisabledSkills(core);
  await applyDisabledAgents(core).catch((e: unknown) => {
    // 不吞:harness 的 agent 黑/白名单可能因此没生效,调用方得知道
    // 错误详情直接放渲染好的字符串(errText 按会话语言):cli 表翻不了 core 的 code,不做跨表嵌套(评审)
    noteItems.push(renderNote(h.t, { code: 'cli.note.agentsApplyFailed', params: { error: errText(e, core) } }, 'warn'));
  });
  // 项目级 MCP override:core 按全局基线加载,这里增删差异连接
  const endMcp = resumeTimer('MCP overrides');
  const mcpNotes = await applyMcpHotUpdates(core).catch(() => [] as string[]);
  endMcp();
  noteItems.push(...mcpNotes.map((n) => renderNote(h.t, { code: 'cli.note.mcpOverride', params: { note: n } }, 'info')));
  // harness mcp 段的名字核对:initHarness 时 MCP 视图还是空的,基线到这里才齐
  const mcpWarn = verifyHarnessMcpNames(core);
  if (mcpWarn) noteItems.push(mcpWarn);

  const responder = h.interactive ? null : attachHeadlessResponder(core, { permission: h.permissionPolicy, question: h.questionPolicy, form: h.formPolicy });
  const session = new SessionImpl(h, ready, noteItems, responder);
  endAssembly();
  return session;
}

/** 一步到位:构造 + 装配。headless 入口用;模型未配置 / session id 非法 / harness 不存在直接抛错 */
export async function openSession(opts: OpenSessionOptions): Promise<AtomixSession> {
  if (opts.sessionId !== undefined) validateSessionId(opts.sessionId); // 先于任何副作用(不为一个坏 id 建 core)
  const handle = createSessionCore(opts);
  if (!(await isModelConfigured(handle))) {
    await discardSessionCore(handle);
    throw new Error(`No model configured: run \`atomix model add\` first`);
  }
  try {
    return await startSession(handle, opts);
  } catch (e) {
    await discardSessionCore(handle);
    throw e;
  }
}

// ===== 无人值守自动应答器(决策 1:fail-closed) =====

interface HeadlessResponder {
  blocked: BlockedItem[];
  detach(): void;
  /** 一轮 send 开始 / 结束(含超时、中止、dispose):之后到达的旧轮决定一律丢弃,不回写 core */
  beginTurn(): void;
  endTurn(): void;
}

/**
 * 权限请求 → refuse;AskUser → 空答案;FormUI → 未提交。全部记入 blocked。
 * 提问 / 表单这两条是安全网(session-api-v1 §13):没给策略的工具已不在目录里,正常路径走不到;
 * 子代理等极端情况下仍到达的请求不应答 core 会永久挂起,所以保留。
 * 应答必须异步(setImmediate):core 在 emit 请求之后才注册 response 监听,同步应答会丢失导致永久挂起。
 */
function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
/** 与 serve 的 session.answer 校验一致:非数组对象且值全为字符串 */
export function isQuestionAnswers(v: unknown): v is QuestionAnswers {
  return isPlainRecord(v) && Object.values(v).every((x) => typeof x === 'string');
}
/** 与 serve 的 session.form 校验一致:values 非数组对象,submitted 布尔 */
export function isFormAnswer(v: unknown): v is FormAnswer {
  return isPlainRecord(v) && isPlainRecord(v.values) && typeof v.submitted === 'boolean';
}

interface HeadlessPolicies {
  permission?: PermissionPolicy;
  question?: QuestionPolicy;
  form?: FormPolicy;
}

function attachHeadlessResponder(core: AtomixCore, policies: HeadlessPolicies = {}): HeadlessResponder {
  const policy = policies.permission;
  const blocked: BlockedItem[] = [];
  // 轮次代数:每轮开始与结束各 +1。core 只按 agentId + toolName 匹配应答,一个迟到的旧轮决定(异步策略在轮次
  // 超时 / 中止后才 resolve,或已排进 setImmediate 的应答)会被下一轮同名工具的等待者收下——所以请求时记下代数,
  // 决定到达与真正 respond 前各查一次,变了就丢
  let gen = 0;
  const onPermission = (d: ToolPermissionRequestData): void => {
    const g = gen;
    const fresh = (): boolean => gen === g;
    const respond = (selected: 'agree' | 'refuse'): void => {
      setImmediate(() => { if (fresh()) core.respondToToolPermission({ toolName: d.toolName, selected, agentId: d.agentId }); });
    };
    const deny = (): void => {
      if (!fresh()) return;
      blocked.push({ kind: 'permission', name: d.toolName, title: d.title, agentId: d.agentId });
      respond('refuse');
    };
    if (!policy) return deny();
    // 策略可以异步(serve 的 ask 模式在等持有者应答);抛错 / 非 allow 一律 deny。'agree' = 同意一次(不写项目级 allow)
    let decided: Promise<PermissionDecision>;
    try {
      decided = Promise.resolve(policy({ agentId: d.agentId, toolName: d.toolName, title: d.title, content: d.content as string | Record<string, unknown>, options: d.options }));
    } catch {
      decided = Promise.resolve('deny');
    }
    void decided.then(
      (decision) => {
        if (!fresh()) return; // 轮次已结束:旧决定作废
        if (decision === 'allow') respond('agree');
        else deny();
      },
      () => deny(),
    );
  };
  /**
   * 问策略;同步抛 / 异步拒绝 / 返回值不合形状(valid 不过)→ fallback,与 serve 入口的校验同一标准:策略返回值
   * 是调用方代码给的,不比 NDJSON 更可信,数字答案 / values:null 这类不能当有效应答回写 core。过期(轮次已结束)则一律不回写
   */
  const decide = <T>(fn: (() => T | Promise<T>) | undefined, valid: (v: unknown) => v is T, fallback: T, g: number, apply: (v: T, fresh: boolean) => void): void => {
    let decided: Promise<unknown>;
    try {
      decided = fn ? Promise.resolve(fn()) : Promise.resolve(fallback);
    } catch {
      decided = Promise.resolve(fallback);
    }
    void decided.then(
      (v) => apply(valid(v) ? v : fallback, gen === g),
      () => apply(fallback, gen === g),
    );
  };
  const onQuestion = (d: AskQuestionRequestData): void => {
    const g = gen;
    const q = policies.question;
    decide<QuestionAnswers>(q ? () => q({ agentId: d.agentId, questions: d.questions }) : undefined, isQuestionAnswers, {}, g, (answers, fresh) => {
      if (!fresh) return;
      const skipped = Object.keys(answers).length === 0;
      if (skipped) blocked.push({ kind: 'question', name: 'AskUserQuestion', title: d.questions.map((x) => x.question).join(' / '), agentId: d.agentId });
      setImmediate(() => { if (gen === g) core.respondToAskQuestion({ agentId: d.agentId, answers }); });
    });
  };
  const onForm = (d: FormRequestData): void => {
    const g = gen;
    const f = policies.form;
    const fallback: FormAnswer = { values: {}, submitted: false };
    decide<FormAnswer>(f ? () => f({ agentId: d.agentId, title: d.title, surface: d.surface, submitLabel: d.submitLabel, fields: d.fields }) : undefined, isFormAnswer, fallback, g, (a, fresh) => {
      if (!fresh) return;
      if (!a.submitted) blocked.push({ kind: 'form', name: 'FormUI', title: d.title, agentId: d.agentId });
      setImmediate(() => { if (gen === g) core.respondToForm({ agentId: d.agentId, values: a.values, submitted: a.submitted }); });
    });
  };
  core.on<ToolPermissionRequestData>('tool:permission:request', onPermission);
  core.on<AskQuestionRequestData>('ask:question:request', onQuestion);
  core.on<FormRequestData>('form:request', onForm);
  return {
    blocked,
    beginTurn() { gen++; },
    endTurn() { gen++; },
    detach() {
      gen++;
      core.off('tool:permission:request', onPermission);
      core.off('ask:question:request', onQuestion);
      core.off('form:request', onForm);
    },
  };
}

// ===== 会话实现 =====

const DISPOSED_ERROR = 'session disposed';

/** 会话层自己发的事件(不经 core):on/off 按名字分流 */
const LIFECYCLE_EVENTS = new Set<string>(['turn_start', 'turn_end', 'modal_delivered', 'modal_dropped', 'modal_held', 'session_switched']);

/**
 * 斜杠命令(core 系统命令 /clear /compact、自定义命令)不与模态段合并:拼上 `[voice] …` 前缀后 core 就认不出命令了。
 * 只看首字符——命令行解析是 core 的事,这里不复制它的规则;模态段留在缓冲里按自己的节奏交付
 */
function isSlashCommand(input: string | ReadonlyArray<Record<string, unknown>>): boolean {
  return typeof input === 'string' && input.trimStart().startsWith('/');
}

/** 键盘 / API 文本前拼上模态段(§0.3 第 6 条) */
function mergeModal(m: ModalDelivery, input: string): { input: string; original: string } {
  return { input: `${m.text}\n${input}`, original: `${m.original}\n${input}` };
}

/** core TaskSnapshot → 公开 BackgroundTaskInfo(pid undefined → null;公开 d.ts 自包含,不 import core 类型) */
export function toTaskInfo(t: { id: string; agentId: string; command: string; description: string; pid: number | undefined; status: BackgroundTaskStatus; exitCode: number | null; startedAt: number; endedAt: number | null; reason: BackgroundTaskReason | null; detached: boolean; logFile: string }): BackgroundTaskInfo {
  return { id: t.id, agentId: t.agentId, command: t.command, description: t.description, pid: t.pid ?? null, status: t.status, exitCode: t.exitCode, startedAt: t.startedAt, endedAt: t.endedAt, reason: t.reason, detached: t.detached, logFile: t.logFile };
}

class SessionImpl implements AtomixSession {
  readonly core: AtomixCore;
  readonly cwd: string;
  private readonly initialPermissionMode: PermissionMode;
  readonly ready: SessionReadyData;
  readonly notes: string[];
  readonly noteItems: readonly NoteItem[];
  private queue: Promise<unknown> = Promise.resolve();
  private disposed = false;
  /** 进行中一轮的强制收尾(dispose 用):以给定错误结束 send 并中断 core */
  private abortCurrent: ((error: SendResult['error']) => void) | null = null;
  private readonly tracker = new TurnTracker();
  /** 本会话层当前认的会话 id;与 core 的实时值一致,只在 onSessionSwitched 里换——用来判定 session:ready 是不是切换、以及 previousSessionId */
  private currentSessionId: string;
  private readonly modalStore: ModalStore;
  private readonly modalBuffer: ModalBuffer;
  private divergeHoldGeneration: number | null = null;
  private readonly pendingModalDeliveries = new Set<ModalDelivery>();
  private readonly heldModalDeliveries = new WeakSet<ModalDelivery>();
  private readonly pendingModalTakes = new Set<Promise<KeyboardTake>>();
  private modalConfig: ModalConfig;
  private vocabulary: string[] = [];
  private readonly lifecycle = new Map<string, Set<(data: never) => void>>();
  /** 打断代数:排队中(整理已完成但还没轮到)的模态交付在真正交给 core 前再查一次,变了就作废并把原文交回 */
  /** 交付代数:interrupt 与会话切换都递增;排队中的交付(合并 / 自动冲刷)交给 core 前复查,变了就作废 */
  private interruptGen = 0;
  /** 最近一次递增的原因:作废时 modal_dropped.reason 用它 */
  private dropReason: 'interrupt' | 'session_switched' = 'interrupt';
  /**
   * 会话代数:交互式 /resume(beginSwitch)递增。send 在受理时记下代数,开轮前复查——切换前排队、切换后才轮到的请求
   * 属于旧会话,不得进新会话(以 aborted + unsent 返回)。/clear 经 send 走的是调用方自己排的序,不递增
   */
  private sessionGen = 0;
  /** 切换进行中(beginSwitch 到 createSession 完成);开轮入口在此期间等待,不进 core */
  private switching = false;
  private switchWaiters: Array<() => void> = [];
  private readonly interactive: boolean;
  /** submitInteractive 的保序链:只在有合并等待时非空 */
  private kbChain: Promise<unknown> | null = null;
  /** 等当前轮结束的排队者(turnEnded):turn_end / dispose 时放行 */
  private idleWaiters: Array<() => void> = [];
  private readonly coreSubs: Array<[string, (d: never) => void]> = [];

  constructor(
    handle: SessionCoreHandle,
    ready: SessionReadyData,
    noteItems: NoteItem[],
    private readonly responder: HeadlessResponder | null,
  ) {
    this.core = handle.core;
    this.interactive = handle.interactive;
    this.cwd = handle.cwd;
    this.initialPermissionMode = handle.permissionMode;
    this.ready = ready;
    this.noteItems = noteItems;
    this.notes = noteItems.map((n) => n.message);
    this.modalConfig = resolveModalConfig(handle.appConfig.modal);
    this.currentSessionId = this.sessionId;
    this.modalStore = new ModalStore(modalDir(), this.currentSessionId);
    this.modalBuffer = new ModalBuffer({
      store: this.modalStore,
      quick: (system, prompt, signal) => this.core.queryQuick({ system, prompt, signal }),
      deliver: (d) => this.deliverModal(d),
      config: () => this.modalConfig,
      vocabulary: () => this.vocabulary,
      onDelivered: (info) => this.emitLifecycle({ type: 'modal_delivered', mode: info.mode, seqs: info.seqs, labels: info.labels, chars: info.chars, text: info.text }),
      onDropped: (info) => this.emitLifecycle({ type: 'modal_dropped', seqs: info.seqs, reason: info.reason, segments: info.segments }),
      onHeld: (info) => { this.divergeHoldGeneration = info.generation; this.emitLifecycle({ type: 'modal_held', ...info }); },
    });
    // 轮次事实由会话层判定(§0.3b):state 边沿 → turn_start / turn_end;main 完整回复 → lastMessage;错误 → failed
    this.tracker.onTurnStart = (e) => this.emitLifecycle({ type: 'turn_start', turn: e.turn, source: e.source });
    this.tracker.onTurnEnd = (e) => {
      this.emitLifecycle({ type: 'turn_end', turn: e.turn, outcome: e.outcome, lastMessage: e.lastMessage });
      for (const w of this.idleWaiters.splice(0)) w();
    };
    this.subCore<StateUpdateData>('state:update', (d) => this.tracker.onState(d.state, d.outcome));
    this.subCore<MessageCompleteData>('message:complete', (d) => this.tracker.onMessageComplete(d.agentId, d.content));
    this.subCore<SessionErrorData>('session:error', () => this.tracker.onError());
    // 会话换 id 的两条路走同一处理:/clear(core 发 session:cleared)与 /resume(sessionSwitch 的 createSession 发 session:ready)。
    // 初建时的 session:ready 早于本订阅,不会重复进来;同 id 的 ready 不算切换
    this.subCore<SessionClearedData>('session:cleared', (d) => this.onSessionSwitched(d.sessionId, 'cleared', d.usage));
    this.subCore<SessionBranchInfo & { sessionId: string; usage: Usage }>('session:diverged', (d) => {
      const { requestId, checkpointId, metadata, todos } = d;
      this.onSessionSwitched(d.sessionId, 'diverged', d.usage, { requestId, checkpointId, metadata, todos });
    });
    this.subCore<SessionReadyData>('session:ready', (d) => { if (d.sessionId !== this.currentSessionId) this.onSessionSwitched(d.sessionId, 'resumed', d.usage); });
    void collectVocabulary(this.cwd, this.harness).then((words) => { this.vocabulary = words; }, () => undefined);
  }

  /**
   * 交互式 /resume 的切换闸门(sessionSwitch.ts 在 core.createSession 之前调用,返回的 end 在其完成后调用)。
   * core 的 createSession 先换 id、再异步装历史 / 初始化插件、最后才发 session:ready——只在 ready 时作废旧输入太晚:
   * 这段窗口里整理完成的旧语音会交付进新会话。所以切换一开始就作废(与 session:ready 时的处理幂等),并进入 switching:
   * 开轮入口(sendWhenIdle / 自动冲刷 / submitInteractive)在切换完成前不进 core;切换前受理、还没轮到的 send 属于旧会话,
   * 以会话代数识别并退回。不把等待挂进发送队列:dispose 要能在切换卡住(初始化 / hook 不返回)时照常退出
   */
  beginSwitch(): () => void {
    if (this.divergeHoldGeneration !== null) throw new Error('A diverge input hold is active');
    this.interruptGen += 1;
    this.dropReason = 'session_switched';
    this.modalBuffer.drop('session_switched');
    this.sessionGen += 1;
    this.switching = true;
    return () => {
      this.switching = false;
      for (const w of this.switchWaiters.splice(0)) w();
    };
  }

  private divergeHoldSessionId: string | null = null;
  private divergeHoldInterruptGen = -1;

  holdForDiverge(): number {
    if (this.disposed) throw new Error(DISPOSED_ERROR);
    if (this.divergeHoldGeneration !== null) return this.divergeHoldGeneration;
    if (this.switching) throw new Error('A session switch is already in progress');
    this.divergeHoldSessionId = this.sessionId;
    this.switching = true;
    this.interruptGen += 1;
    this.divergeHoldInterruptGen = this.interruptGen;
    this.sessionGen += 1;
    this.dropReason = 'session_switched';
    const external = [...this.pendingModalDeliveries];
    for (const delivery of external) this.heldModalDeliveries.add(delivery);
    const hold = this.modalBuffer.holdForDiverge(external.flatMap(delivery => delivery.segments));
    this.divergeHoldGeneration = hold.generation;
    return hold.generation;
  }

  async releaseDivergeHold(generation: number, disposition: 'draft' | 'restore' = 'draft'): Promise<ModalHeldInfo> {
    if (this.divergeHoldGeneration !== generation) throw new Error('Stale diverge input hold');
    // Only await preparation, never the send queue which is intentionally frozen by this hold.
    await Promise.allSettled([...this.pendingModalTakes]);
    if (this.disposed || this.divergeHoldGeneration !== generation) throw new Error('Stale diverge input hold');
    if (disposition === 'restore' && this.sessionId !== this.divergeHoldSessionId) {
      throw new Error('Cannot restore held delivery in a different session');
    }
    if (this.interruptGen !== this.divergeHoldInterruptGen) disposition = 'draft';
    const held = this.modalBuffer.releaseDivergeHold(generation, disposition);
    for (const delivery of this.pendingModalDeliveries) {
      if (this.heldModalDeliveries.has(delivery)) this.pendingModalDeliveries.delete(delivery);
    }
    this.divergeHoldGeneration = null;
    this.divergeHoldSessionId = null;
    this.switching = false;
    for (const wake of this.switchWaiters.splice(0)) wake();
    return { ...held, disposition };
  }

  private takeModalForKeyboard(): Promise<KeyboardTake> {
    const take = this.modalBuffer.takeForKeyboard().then(delivery => {
      if (delivery && delivery !== 'cancelled') {
        this.pendingModalDeliveries.add(delivery);
        if (this.divergeHoldGeneration !== null) {
          this.heldModalDeliveries.add(delivery);
          this.modalBuffer.holdForDiverge(delivery.segments);
        }
      }
      return delivery;
    });
    this.pendingModalTakes.add(take);
    void take.then(() => this.pendingModalTakes.delete(take), () => this.pendingModalTakes.delete(take));
    return take;
  }

  private returnUndeliveredModal(delivery: ModalDelivery, reason: string): void {
    this.pendingModalDeliveries.delete(delivery);
    if (this.heldModalDeliveries.has(delivery)) return;
    this.emitLifecycle({ type: 'modal_dropped', seqs: delivery.seqs, reason, segments: delivery.segments });
  }

  /** 切换进行中就等;dispose 与调用方的 signal 同样放行(调用方随后各自看 disposed / aborted);signal 触发时把等待者摘掉 */
  private async untilSwitched(signal?: AbortSignal): Promise<void> {
    while (this.switching && !this.disposed && !signal?.aborted) {
      await new Promise<void>((resolve) => {
        const wake = (): void => {
          signal?.removeEventListener('abort', wake);
          const i = this.switchWaiters.indexOf(wake);
          if (i >= 0) this.switchWaiters.splice(i, 1);
          resolve();
        };
        this.switchWaiters.push(wake);
        signal?.addEventListener('abort', wake, { once: true });
      });
    }
  }

  private sessionSwitchedResult(input: string): SendResult {
    return { text: '', texts: [], blocked: [], unsent: input, error: { type: 'aborted', message: 'the session was switched before delivery; the input was not sent' } };
  }

  /**
   * 会话切换:旧会话的模态缓冲与在途整理作废并交回(modal_dropped),原文存储换到新会话的文件,再向上发 session_switched——
   * serve 据此把登记换到新键、模态程序据此作废对旧会话的迟到输入。顺序固定:先丢(按旧会话报出)、再换、再通知
   */
  private onSessionSwitched(sessionId: string, reason: 'cleared' | 'resumed' | 'diverged', usage: Usage, branch?: SessionBranchInfo): void {
    const previousSessionId = this.currentSessionId;
    // 已取走、整理完仍在排队等前一轮结束的合并交付,同样不得落入新会话:与 interrupt 一样递增代数,排队处复查时作废
    // (经 beginSwitch 进来的 /resume 这里是第二次,幂等;/clear 只有这一次)
    this.interruptGen += 1;
    this.dropReason = 'session_switched';
    if (this.divergeHoldGeneration === null) this.modalBuffer.drop('session_switched');
    this.currentSessionId = sessionId;
    this.modalStore.setSession(sessionId);
    this.emitLifecycle({ type: 'session_switched', sessionId, previousSessionId, reason, usage, ...(branch ? { branch } : {}) });
  }

  private subCore<T>(event: string, fn: (d: T) => void): void {
    this.core.on<T>(event, fn);
    this.coreSubs.push([event, fn as (d: never) => void]);
  }

  /** 等"当前轮结束 / dispose / signal 中止"三者之一。只负责唤醒,醒来后由调用方在同一个同步段里复查并开轮 */
  private turnEnded(signal?: AbortSignal): Promise<void> {
    return new Promise<void>((resolve) => {
      const wake = (): void => { signal?.removeEventListener('abort', wake); resolve(); };
      this.idleWaiters.push(wake);
      signal?.addEventListener('abort', wake, { once: true });
    });
  }

  /**
   * 轮次调度的唯一闸门:经 queue 开新一轮的入口(send / 合并 send)都从这里进 core。交互式入口(submitInteractive)不进 queue、
   * 直接开轮,光靠 queue 串行挡不住"键盘轮还在跑,远端 send 又开一轮"——core 会换掉轮次代数与 AbortController,两轮重叠。
   * 原子性:最后一次 await 醒来之后,while 复查 → before() → sendNow 里的 core.processUserInput 在**同一个同步段**内完成
   * (core 进 processing 也是同步的),中间没有微任务边界,别的入口插不进来(评审 P1:检查与开轮不能分在两个回调里)。
   * 等待可取消:signal 中止 → 不开轮,以 aborted + unsent 返回(否则键盘轮悬在审批上时,排队的 send 会卡住 shutdown)。
   */
  /** 排队开轮的唯一闸门。sessionGen = 受理时的会话代数:开轮前(等空闲、等切换之后)复查,变了就不发 */
  private async sendWhenIdle(
    input: string, original: string | undefined, opts: SendOptions, sessionGen: number,
    hooks: { before?: () => SendResult | null; notStarted?: (reason: 'aborted' | 'session_switched') => void } = {},
  ): Promise<SendResult> {
    while (!this.disposed && !opts.signal?.aborted && (this.switching || this.tracker.processing)) {
      if (!this.switching && sessionGen !== this.sessionGen) {
        hooks.notStarted?.('session_switched');
        return this.sessionSwitchedResult(input);
      }
      if (this.switching) await this.untilSwitched(opts.signal);
      else await this.turnEnded(opts.signal);
    }
    if (!this.disposed && opts.signal?.aborted) {
      hooks.notStarted?.('aborted');
      return { text: '', texts: [], blocked: [], unsent: input, error: { type: 'aborted', message: 'aborted by caller' } };
    }
    if (!this.disposed && sessionGen !== this.sessionGen) {
      hooks.notStarted?.('session_switched'); // 真实原因:TUI 对 session_switched 不回填输入框(旧会话的语音不进新会话草稿)
      return this.sessionSwitchedResult(input);
    }
    const early = hooks.before?.();
    if (early) return early;
    return this.sendNow(input, original, opts);
  }

  private emitLifecycle(e: SessionLifecycleEvent): void {
    const set = this.lifecycle.get(e.type);
    if (!set) return;
    for (const fn of [...set]) (fn as (d: SessionLifecycleEvent) => void)(e);
  }

  /** 实时值:交互式入口(TUI Shift+Tab)会在会话中途改 core 的模式 */
  get permissionMode(): PermissionMode {
    return (this.core as { getPermissionMode?: () => PermissionMode }).getPermissionMode?.() ?? this.initialPermissionMode;
  }

  get turns(): TurnSnapshot {
    const s = this.tracker.snapshot();
    return { turn: s.turn, processing: s.processing, lastOutcome: s.lastTurn?.outcome ?? null };
  }

  modal(label: string, text: string): ModalReceipt {
    if (this.disposed) throw new Error(DISPOSED_ERROR);
    return this.modalBuffer.submit(label, text);
  }

  /** 自动冲刷:处理中(或有排队的 send)→ inject;否则开新一轮。inject 落空(刚好转空闲)→ 改 send */
  private deliverModal(d: ModalDelivery): 'send' | 'inject' {
    if (this.disposed) return 'send';
    if (this.tracker.processing && this.core.injectUserInput(d.text, d.original)) return 'inject';
    this.pendingModalDeliveries.add(d);
    this.tracker.markSource('modal');
    const gen = this.interruptGen;
    const run = this.queue.then(async () => {
      // 排队期间别的入口(键盘)开了轮:能注入就注入,否则等它结束
      // (醒来后 while 复查到 sendNow 之间全程同步,与 sendWhenIdle 同理)
      while (!this.disposed && this.interruptGen === gen && (this.switching || this.tracker.processing)) {
        if (this.switching) { await this.untilSwitched(); continue; } // 切换窗口期到达的段属于新会话,等它初始化完成
        if (this.core.injectUserInput(d.text, d.original)) { this.pendingModalDeliveries.delete(d); return undefined; }
        await this.turnEnded();
      }
      if (this.disposed) return undefined;
      // 排队期间被打断:不交给 core,原文交回用户侧
      if (this.interruptGen !== gen) {
        this.returnUndeliveredModal(d, this.dropReason);
        return undefined;
      }
      // 交互式会话(TUI)里模态开的轮与键盘开的轮一样不设超时
      this.pendingModalDeliveries.delete(d);
      return this.sendNow(d.text, d.original, this.interactive ? { timeoutMs: 0 } : {});
    });
    this.queue = run.catch(() => undefined);
    return 'send';
  }

  interrupt(expectedTurn?: number): InterruptResult {
    const turn = this.tracker.turn;
    if (expectedTurn !== undefined && expectedTurn !== turn) return { interrupted: false, turn, reason: 'stale' };
    this.interruptGen += 1;
    this.dropReason = 'interrupt';
    if (this.divergeHoldGeneration === null) this.modalBuffer.drop('interrupt');
    if (!this.tracker.processing) {
      // A branch may have yielded the parent turn but not installed the child yet.
      // Forward the intent so the coordinator can suppress its pending continuation.
      if (this.divergeHoldGeneration !== null) this.core.interruptSession();
      return { interrupted: false, turn, reason: 'idle' };
    }
    this.tracker.markInterrupt();
    this.core.interruptSession();
    return { interrupted: true, turn };
  }

  quick(opts: QuickOptions): Promise<string> {
    if (this.disposed) return Promise.reject(new Error(DISPOSED_ERROR));
    return this.core.queryQuick(opts);
  }

  get sessionId(): string {
    return this.core.getCurrentSessionId() ?? this.ready.sessionId;
  }

  get harness(): string {
    return getActiveHarnessName(this.core);
  }

  get model(): SessionModelInfo {
    const m = effectiveModels(this.core);
    const t = effectiveTemperatures(this.core);
    const temperature: { main?: number; quick?: number } = {};
    for (const slot of ['main', 'quick'] as const) {
      const e = t[slot];
      if ((e.from === 'harness' || e.from === 'profile') && e.value !== null) temperature[slot] = e.value;
    }
    return { main: m.main, quick: m.quick, ...(m.fallback ? { fallback: m.fallback } : {}), ...(Object.keys(temperature).length ? { temperature } : {}) };
  }

  on<T>(event: string, listener: (data: T) => void): void {
    if (LIFECYCLE_EVENTS.has(event)) {
      let set = this.lifecycle.get(event);
      if (!set) this.lifecycle.set(event, (set = new Set()));
      set.add(listener as (data: never) => void);
      return;
    }
    this.core.on<T>(event, listener);
  }
  off<T>(event: string, listener: (data: T) => void): void {
    if (LIFECYCLE_EVENTS.has(event)) {
      this.lifecycle.get(event)?.delete(listener as (data: never) => void);
      return;
    }
    this.core.off<T>(event, listener);
  }

  inject(input: string): boolean {
    if (this.disposed) return false;
    return this.core.injectUserInput(input);
  }

  listBackgroundTasks(): BackgroundTaskInfo[] {
    if (this.disposed) return [];
    return this.core.listBackgroundTasks().map(toTaskInfo);
  }
  async killBackgroundTask(id: string): Promise<BackgroundTaskInfo | undefined> {
    if (this.disposed) return undefined;
    const t = await this.core.killBackgroundTask(id);
    return t ? toTaskInfo(t) : undefined;
  }
  detachBackgroundTask(id: string): BackgroundTaskInfo | undefined {
    if (this.disposed) return undefined;
    const t = this.core.detachBackgroundTask(id);
    return t ? toTaskInfo(t) : undefined;
  }
  backgroundCurrentCommand(): boolean {
    if (this.disposed) return false;
    return this.core.backgroundForegroundCommand();
  }

  send(input: string, opts: SendOptions = {}): Promise<SendResult> {
    if (this.disposed) return Promise.reject(new Error(DISPOSED_ERROR));
    // Public API/serve callers own this input and need it returned explicitly.
    // submitInteractive instead returns mode=unsent so its UI can refill its draft.
    if (this.divergeHoldGeneration !== null) return Promise.resolve({
      text: '', texts: [], blocked: [], unsent: input,
      error: { type: 'held', message: 'Input retained for explicit submission after diverge' },
    });
    // 键盘 / API 提交触发优先合并交付(§0.3 第 6 条):此刻取走未交付的模态段(排队期间新到的进下一批),
    // 整理在预算内完成后拼在本文本之前,一次交付
    const sessionGen = this.sessionGen;
    const take = this.modalBuffer.hasUndelivered && !isSlashCommand(input) ? this.takeModalForKeyboard() : null;
    if (!take) return this.sendRaw(input, undefined, opts, sessionGen);
    this.tracker.markSource('user');
    const gen = this.interruptGen;
    const unsent = (): SendResult => ({ text: '', texts: [], blocked: [], unsent: input, error: { type: 'aborted', message: 'interrupted before delivery; the input was not sent' } });
    const run = this.queue.then(async () => {
      const m = await take;
      // 取走期间被打断:模态段已按 modal_dropped(带原文)报出,键盘文本同样不发,交回调用方(unsent)
      if (m === 'cancelled') return unsent();
      if (!m) return this.sendWhenIdle(input, undefined, opts, sessionGen);
      const merged = mergeModal(m, input);
      const r = await this.sendWhenIdle(merged.input, merged.original, opts, sessionGen, {
        before: () => {
          // 整理完成后仍在排队(前一轮还没结束)期间被打断:同样不发,模态原文按 modal_dropped 交回
          if (this.interruptGen !== gen) {
            this.returnUndeliveredModal(m, this.dropReason);
            return unsent();
          }
          this.pendingModalDeliveries.delete(m);
          this.emitLifecycle({ type: 'modal_delivered', mode: 'merged', seqs: m.seqs, labels: m.labels, chars: m.chars, text: m.text });
          return null;
        },
        // 等待期间被调用方中止:取走的模态段没有交付,原文同样交回
        notStarted: (reason) => this.returnUndeliveredModal(m, reason),
      });
      return r.unsent !== undefined ? { ...r, unsent: input } : r; // unsent 只报键盘原文,模态段走 modal_dropped
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  submitInteractive(input: string | ReadonlyArray<Record<string, unknown>>, original?: string): Promise<InteractiveSubmitResult> {
    if (this.disposed) return Promise.reject(new Error(DISPOSED_ERROR));
    type CoreInput = Parameters<AtomixCore['processUserInput']>[0];
    const deliver = (inp: CoreInput, orig: string | undefined): 'send' | 'inject' => {
      // 以 core 的状态为准:inject 返回 false(此刻空闲)才开新一轮
      if (this.core.injectUserInput(inp, orig)) return 'inject';
      this.tracker.markSource('user');
      this.core.processUserInput(inp, orig);
      return 'send';
    };
    // 切换进行中(/resume 未完成)不开轮:交互入口不排队,交回输入框(unsent)
    if (this.switching) return Promise.resolve({ mode: 'unsent' });
    const take = this.modalBuffer.hasUndelivered && !isSlashCommand(input) ? this.takeModalForKeyboard() : null;
    if (!take && !this.kbChain) return Promise.resolve({ mode: deliver(input as CoreInput, original) });
    const gen = this.interruptGen;
    const run = (this.kbChain ?? Promise.resolve()).then(async (): Promise<InteractiveSubmitResult> => {
      const m = take ? await take : null;
      if (this.disposed || m === 'cancelled' || this.switching) {
        if (m && m !== 'cancelled') this.returnUndeliveredModal(m, this.dropReason);
        return { mode: 'unsent' };
      }
      if (!m) return this.interruptGen !== gen ? { mode: 'unsent' } : { mode: deliver(input as CoreInput, original) };
      if (this.interruptGen !== gen) {
        this.returnUndeliveredModal(m, this.dropReason);
        return { mode: 'unsent' };
      }
      const text = typeof input === 'string' ? input : (original ?? '');
      const merged: CoreInput = typeof input === 'string' ? `${m.text}\n${input}` : ([{ type: 'text', text: m.text }, ...input] as unknown as CoreInput);
      this.pendingModalDeliveries.delete(m);
      const mode = deliver(merged, `${m.original}\n${text}`);
      this.emitLifecycle({ type: 'modal_delivered', mode: 'merged', seqs: m.seqs, labels: m.labels, chars: m.chars, text: m.text });
      return { mode, modalText: m.text };
    });
    const tail: Promise<unknown> = run.catch(() => undefined).then(() => { if (this.kbChain === tail) this.kbChain = null; });
    this.kbChain = tail;
    return run;
  }

  private sendRaw(input: string, original: string | undefined, opts: SendOptions, sessionGen: number): Promise<SendResult> {
    // 串行:core 单会话同一时刻只处理一轮;后到的排队而不是打断前一轮
    const run = this.queue.then(() => this.sendWhenIdle(input, original, opts, sessionGen));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private sendNow(input: string, original: string | undefined, opts: SendOptions): Promise<SendResult> {
    if (this.disposed) return Promise.reject(new Error(DISPOSED_ERROR)); // 排队期间被 dispose
    const core = this.core;
    const timeoutMs = opts.timeoutMs ?? DEFAULT_SEND_TIMEOUT_MS;
    const blockedStart = this.responder?.blocked.length ?? 0;
    this.responder?.beginTurn();
    return new Promise<SendResult>((resolve) => {
      const texts: string[] = [];
      let usage: Usage | undefined;
      let sawProcessing = false;
      let done = false;

      let steps = 0;
      const onMessage = (d: MessageCompleteData): void => {
        if (d.agentId !== MAIN) return;
        if (d.content.trim()) texts.push(d.content);
        // 步数上限:第 N 步还要调工具(或处理中插入的输入要续跑第 N+1 步)= 没做完,在工具执行前中断
        steps++;
        if (opts.maxSteps !== undefined && opts.maxSteps > 0 && (steps > opts.maxSteps || (steps === opts.maxSteps && d.hasToolCalls))) {
          interruptWith({ type: 'max_steps', message: `max steps reached (${opts.maxSteps})` });
        }
      };
      const onState = (d: StateUpdateData): void => {
        if (d.state === 'processing') sawProcessing = true;
        else if (d.state === 'idle' && sawProcessing) {
          if (d.outcome === 'branched') finish(
            { type: 'branched', message: 'Turn handed off to a session branch' },
            { outcome: 'branched', branchRequestId: d.branchRequestId },
          );
          else finish();
        }
      };
      const onError = (d: SessionErrorData): void => {
        finish({ type: d.type, message: d.error?.message ?? d.error?.code ?? '' });
      };
      const onUsage = (d: ConversationUsageData): void => {
        if (d.agentId === undefined || d.agentId === MAIN) usage = d.usage;
      };
      /**
       * 先以错误结算并摘掉本轮监听,再中断 core(review P1 ①):core.interruptSession 会【同步】发
       * state:update idle,反过来的顺序会让 onState 先无错 finish,超时 / 中止 / dispose 全部被记成成功。
       */
      const interruptWith = (error: SendResult['error']): void => {
        if (done) return;
        finish(error);
        this.tracker.markInterrupt(); // 先于 interruptSession:core 同步发 idle,turn_end 要判成 interrupted
        core.interruptSession();
      };
      const onAbort = (): void => interruptWith({ type: 'aborted', message: 'aborted by caller' });
      const timer = timeoutMs > 0 ? setTimeout(() => interruptWith({ type: 'timeout', message: `timeout (${timeoutMs / 1000}s)` }), timeoutMs) : undefined;

      const finish = (error?: SendResult['error'], branch?: Pick<SendResult, 'outcome' | 'branchRequestId'>): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.abortCurrent = null;
        this.responder?.endTurn(); // 本轮之后到达的权限决定作废(评审 P1:旧审批不能落到下一轮)
        core.off('message:complete', onMessage);
        core.off('state:update', onState);
        core.off('session:error', onError);
        core.off('conversation:usage', onUsage);
        opts.signal?.removeEventListener('abort', onAbort);
        resolve({
          text: branch ? '' : texts[texts.length - 1] ?? '',
          ...branch,
          texts,
          blocked: this.responder ? this.responder.blocked.slice(blockedStart) : [],
          usage,
          ...(error ? { error } : {}),
        });
      };

      this.abortCurrent = interruptWith;
      core.on<MessageCompleteData>('message:complete', onMessage);
      core.on<StateUpdateData>('state:update', onState);
      core.on<SessionErrorData>('session:error', onError);
      core.on<ConversationUsageData>('conversation:usage', onUsage);
      if (opts.signal) {
        if (opts.signal.aborted) return onAbort();
        opts.signal.addEventListener('abort', onAbort, { once: true });
      }
      core.processUserInput(input, original);
    });
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    // 先结束进行中的一轮(core.dispose 会摘掉全部监听,之后 send 只能等超时),排队中的 send 在 sendNow 入口拒绝
    this.modalBuffer.dispose();
    for (const w of this.idleWaiters.splice(0)) w();
    for (const w of this.switchWaiters.splice(0)) w(); // /resume 未完成(初始化 / SessionStart hook 卡住)也不拦退出
    this.abortCurrent?.({ type: 'disposed', message: DISPOSED_ERROR });
    await this.queue.catch(() => undefined);
    this.responder?.detach();
    for (const [ev, fn] of this.coreSubs) this.core.off(ev, fn);
    this.lifecycle.clear();
    unregisterSessionDirs(this.core);
    await this.core.dispose().catch(() => {});
  }
}
