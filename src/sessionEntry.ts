/**
 * npm 库入口：`import { openSession } from 'atomix-cli/session'`（docs/session-api-v1.md §6）。
 *
 * 构建为 dist/session.{js,mjs,d.ts}：atomix-core 一并打进 bundle；d.ts 由 dts-bundle-generator 生成，
 * 只依赖 sessionTypes.ts 的自包含类型（不出现 atomix-core / @anthropic-ai/sdk 的 import）。
 * 每个导出都用公开类型显式标注，实现值来自内部模块——类型不兼容时在此处编译报错，不做强转：
 * 内部实现接收的就是公开句柄 / 会话类型（品牌 symbol 保证来源），返回的内部类型是公开类型的子类型。
 * bootstrap 必须首个 import：把 ATOMIX_ROOT 指到 ~/.atomix（与 cli 主入口一致）。
 */
import './bootstrap';
import * as impl from './session';
import { attachStreamEvents as attachImpl } from './streamEvents';
import { listSessions as listSessionsImpl } from './resume';
import { listHarnesses as listHarnessesImpl, BASE_HARNESS as BASE_HARNESS_IMPL } from './harness';
import { PERMISSION_MODE_ORDER as ORDER_IMPL, DEFAULT_PERMISSION_MODE as DEFAULT_IMPL, parsePermissionMode as parseImpl } from './permissionMode';
import { getAtomixRoot as rootImpl } from './paths';
import { connectServe as connectServeImpl, ServeRequestError as ServeRequestErrorImpl } from './serveClient';
import type {
  OpenSessionOptions,
  SessionCoreOptions,
  StartSessionOptions,
  SessionCoreHandle,
  SessionCoreApi,
  AtomixSession,
  SessionModelInfo,
  PermissionMode,
  StreamEvent,
  SessionEntry,
  ServeTarget,
  ServeClientOptions,
  ServeClient,
} from './sessionTypes';

export type {
  OpenSessionOptions,
  SessionCoreOptions,
  StartSessionOptions,
  SessionCoreHandle,
  SessionCoreApi,
  AtomixSession,
  SendOptions,
  SendResult,
  BlockedItem,
  PermissionMode,
  PermissionDecision,
  PermissionRequestInfo,
  PermissionPolicy,
  AskQuestionOptionInfo,
  AskQuestionInfo,
  QuestionRequestInfo,
  QuestionAnswers,
  QuestionPolicy,
  FormFieldInfo,
  FormRequestInfo,
  FormAnswer,
  FormPolicy,
  LogLevel,
  Usage,
  SessionReadyInfo,
  NoteItem,
  NoteMessage,
  NoteParams,
  NoteParamValue,
  StreamEvent,
  BtwStreamEvent,
  SessionEntry,
  // `atomix serve` 协议(Node 客户端据此写类型化的 stdio / WebSocket 客户端,两种传输通用)
  ServeRequest,
  ServeOp,
  ServeOpenParams,
  ServeSessionInfo,
  ServeOpenResult,
  ServeSendResult,
  ServeAttachResult,
  ServeResult,
  ServeResponse,
  ServeEvent,
  ServeDroppedEvent,
  ServeEventRecord,
  ServeListenInfo,
  ServeServerRecord,
  ServeRecord,
  // 薄客户端
  ServeTarget,
  ServeClientOptions,
  ServeRequestOptions,
  ServeCloseInfo,
  ServeClient,
} from './sessionTypes';

/** 一步到位:构造 + 装配(无人值守缺省)。模型未配置 / session id 非法 / harness 不存在直接抛错 */
export const openSession: (opts: OpenSessionOptions) => Promise<AtomixSession> = impl.openSession;
/** 两段式第一步:只构造 core(交互入口在此之后跑模型向导)。返回不透明句柄 */
export const createSessionCore: (opts: SessionCoreOptions) => SessionCoreHandle = impl.createSessionCore;
/** 两段式第二步:harness → createSession → 启停名单 → MCP override。句柄必须来自 createSessionCore */
export const startSession: (handle: SessionCoreHandle, opts?: StartSessionOptions) => Promise<AtomixSession> = impl.startSession;
/** 构造了 core 但不再启动时释放 */
export const discardSessionCore: (handle: SessionCoreHandle) => Promise<void> = impl.discardSessionCore;
/** 模型是否已配置(未配置时 openSession 会抛错;两段式调用方可先查) */
export const isModelConfigured: (handle: SessionCoreHandle) => Promise<boolean> = impl.isModelConfigured;
/** 进程级准备(openSession / createSessionCore 内部会调;显式调用可提前拿到项目域备注) */
export const prepareProcess: (cwd: string) => string | null = impl.prepareProcess;
/** session id 规则:1–128 个字母 / 数字 / 点 / 下划线 / 连字符;不合规抛错(CLI 与库共用) */
export const validateSessionId: (id: string) => void = impl.validateSessionId;
export const SESSION_ID_PATTERN: RegExp = impl.SESSION_ID_PATTERN;
export const DEFAULT_SYSTEM_PROMPT: string = impl.DEFAULT_SYSTEM_PROMPT;
export const DEFAULT_SEND_TIMEOUT_MS: number = impl.DEFAULT_SEND_TIMEOUT_MS;

/** 订阅 core 事件并转成 stream-json 形状(与 `-p --output-format stream-json` / serve 同一套) */
export const attachStreamEvents: (core: SessionCoreApi, emit: (e: StreamEvent) => void) => () => void = attachImpl;

/** 列出某工作目录的历史会话(新 → 旧) */
export const listSessions: (cwd: string) => SessionEntry[] = listSessionsImpl;
/** 列出可用 harness(base 恒在首位) */
export const listHarnesses: () => string[] = listHarnessesImpl;
export const BASE_HARNESS: string = BASE_HARNESS_IMPL;

export const PERMISSION_MODE_ORDER: readonly PermissionMode[] = ORDER_IMPL;
export const DEFAULT_PERMISSION_MODE: PermissionMode = DEFAULT_IMPL;
/** 解析权限模式参数:全名 / 唯一前缀 / 缩写;无法解析返回 null */
export const parsePermissionMode: (arg: string | undefined) => PermissionMode | null = parseImpl;

/** ~/.atomix(或 ATOMIX_ROOT) */
export const getAtomixRoot: () => string = rootImpl;

/** serve 薄客户端:ws url 或带 stdin/stdout 的子进程 → request(op, params) + onEvent;两种传输同一用法 */
export const connectServe: (target: ServeTarget, opts?: ServeClientOptions) => Promise<ServeClient> = connectServeImpl;
/** request 的 ok:false 结果:type = 协议的 error.type('closed' = 连接断开) */
export const ServeRequestError: typeof ServeRequestErrorImpl = ServeRequestErrorImpl;
