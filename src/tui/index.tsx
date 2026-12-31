/**
 * TUI 入口（独立 ESM bundle：dist/tui.mjs，由 CJS 主入口动态加载）
 *
 * 流程：建 AtomixCore（单目录模式）→ readline 模型向导（ink 挂载前）→
 * createSession → 挂载 ink App → 退出时 dispose。
 */
import { errText } from '../errText';
import * as readline from 'readline';
import { render } from 'ink';
import { useEffect } from 'react';
import { resumeTimer } from '../resumeTiming';
import { getAtomixRoot } from '../paths';
import { quietSemaCoreLogs } from '../quiet';
import { ensureModelConfigured } from '../modelWizard';
import { makeCancellableAsk } from '../cancellableAsk';
import { createSessionCore, startSession, discardSessionCore, type AtomixSession } from '../session';
import { withTerminationCleanup } from '../terminationCleanup';
import { takeoverNotice, isYes } from '../sessionTakeover';
import type { PermissionMode } from '../permissionMode';
import { loadReplay } from '../resume';
import { bold, gray } from '../ui';
import { paint } from '../theme';
import { applyConfiguredTheme, configuredGlyphMode, suggestionsEnabled } from '../appConfig';
import { initProcessLocale, prescanLangArg, type LocaleInfo } from '../locale';
import { setGlyphMode } from './glyphs';
import { effectiveModels, appliedThinking } from '../harness';
import { Bridge } from './bridge';
import { DraftStore } from './draftStore';
import type { ModalPrograms } from './modalPrograms';
import type { ProgramCommand } from './App';
import { createScrollbackGuard } from './stdoutGuard';
import { App } from './App';
import { t } from '../i18n';
import { VERSION } from '../version';


export interface TuiOptions {
  resumeSessionId?: string;
  /** 会话级 harness 覆盖（cli --harness；不读写项目态） */
  harness?: string;
  /** 初始权限模式（cli --permission-mode；缺省 step-by-step） */
  permissionMode?: PermissionMode;
  /** 界面语言与来源:cli.ts 已解析;tui.mjs 是独立 bundle,模块态不共享,入口必须再 setLocale 一次(i18n-v1 §2.1) */
  localeInfo?: LocaleInfo;
}

function StartupProbe({ onReady }: { onReady: () => void }): null {
  useEffect(onReady, [onReady]);
  return null;
}

export async function startTui(cwd: string, options: TuiOptions = {}): Promise<void> {
  const endFirstCommit = resumeTimer('TUI startup to first commit');
  const { resumeSessionId } = options;
  // 第一件事定语言:之后所有 t() 与会话绑定 translator 都依赖它;未传(dev 直载)则自己按 argv / env / config 解析
  const { locale } = initProcessLocale(options.localeInfo ? { info: options.localeInfo } : { argLang: prescanLangArg() });
  applyConfiguredTheme();
  // 环境变量 ATOMIX_GLYPHS 已在 glyphs 模块加载时生效，优先于持久化配置
  if (!process.env.ATOMIX_GLYPHS) {
    const mode = configuredGlyphMode();
    if (mode) setGlyphMode(mode);
  }
  // 装配走 session.ts 两段式（docs/session-api-v1.md §4）：先建 core 跑模型向导，再 startSession
  const handle = createSessionCore({ cwd, interactive: true, permissionMode: options.permissionMode, locale });
  const { core, appConfig } = handle;
  // SIGTERM / SIGHUP:先释放会话(写租约)再退出;modal 子程序排在其后,不占用释放租约的时限
  const live: { session?: AtomixSession; programs?: ModalPrograms | null } = {};
  const exitCode = await withTerminationCleanup(async () => {
    await (live.session ? live.session.dispose() : discardSessionCore(handle)).catch(() => {});
    await live.programs?.close().catch(() => {});
  }, async () => {

    // ink 挂载前用 readline 跑模型向导（挂载后交互走 PromptCard）
    {
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      const { ask, dispose } = makeCancellableAsk(rl);
      let ok: boolean;
      try {
        ok = await ensureModelConfigured(core, ask);
      } finally {
        // 向导内部未捕获的异常会走 CLI 的 TUI→REPL 回退，必须先清掉
        // keypress 监听与 readline，否则残留 listener 会与回退后的输入处理叠加
        dispose();
        rl.close();
      }
      if (!ok) {
        console.log(gray(t('cli.repl.wizardAborted')));
        return 1;
      }
    }

    const bridge = new Bridge(core);
    // createSession → harness → 启停名单 → 项目级 MCP override（session.ts 统一顺序）
    if (resumeSessionId) console.error(gray(t('cli.resume.loading')));
    // ink 尚未挂载:接管确认直接用 readline 提问;stdin 关闭按拒绝处理
    const confirmTakeover = async (holders: Parameters<typeof takeoverNotice>[1]): Promise<boolean> => {
      console.error(takeoverNotice(t, holders));
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      try {
        return isYes(await new Promise<string>((resolve) => {
          rl.once('close', () => resolve(''));
          rl.question(t('cli.resume.takeoverPrompt'), resolve);
        }));
      } finally {
        rl.close();
      }
    };
    let session: AtomixSession;
    try {
      session = await startSession(handle, { sessionId: resumeSessionId, harness: options.harness, confirmTakeover });
    } catch (e: unknown) {
      console.error(t('cli.repl.initFailed', { error: errText(e, handle) }));
      return 1;
    }
    live.session = session;
    // 模型名须在 startSession(initHarness)之后取:之前 harness 尚未应用,拿到的是 base 的指针
    bridge.setModelName(effectiveModels(core).main); // 生效值(harness 覆盖优先)

    // banner 走 transcript（而非 console.log 直写）：resize 全量重写时才不会丢失
    const accent = paint('accent');
    const muted = paint('muted');
    bridge.notice(
      [
        accent('╭─ ') + bold('◆ atomix') + muted(` v${VERSION}`),
        accent('│  ') + muted(`cwd   ${cwd}`),
        accent('│  ') + muted(`root  ${getAtomixRoot()}`),
        accent('│  ') + muted(`model ${effectiveModels(core).main}`),
        accent('╰─ ') + muted(t('cli.tui.helpHint')),
      ].join('\n'),
    );
    bridge.attachSession(session, { cwd, suggestions: suggestionsEnabled(appConfig) });
    bridge.setPermissionMode(handle.permissionMode, { silent: true }); // UI 镜像与 core 构造值同源（--permission-mode）
    bridge.setSessionId(session.ready.sessionId);
    bridge.setUsage(session.ready.usage);
    bridge.syncThinking(appliedThinking(core) ?? false); // harness 在 startSession 内 initHarness 时才应用,须在其后同步镜像
    // projectInputHistory 本身即最新在前（ConfManager 倒序存储），与 LineInput 约定一致
    const initialHistory: string[] = [...(session.ready.projectInputHistory ?? [])];
    for (const n of session.noteItems) bridge.notice(n.message, n.tone);
    if (resumeSessionId) {
      bridge.seedReplay(loadReplay(cwd, resumeSessionId));
    }

    // 输入框草稿由入口持有:打断时未发出的文本回填、端点 ui.draft 都写这里
    const draftStore = new DraftStore();
    bridge.onRefill = (text, origin) => { draftStore.setDraft(text, 'append', origin ?? 'unsent'); };
    // config.json modal.programs:语音 / OCR 等模态程序作为子进程拉起,stdio 上说 serve 协议(§12.6);随 TUI 退出
    let programs: ModalPrograms | null = null;
    let programCommands: ProgramCommand[] = [];
    {
      const { resolveModalPrograms, readModalProjectState, startModalPrograms } = await import('./modalPrograms');
      const onInvalid = (detail: string): void => bridge.notice(t('cli.tui.programConfigInvalid', { detail }), 'warn');
      // 项目级开关 <cwd>/.atomix/modal-state.json 只能停用程序，启动授权和 command 只认全局配置
      // 程序命令与内建 / 自定义命令的冲突在这里一次裁决(App 只装载、不再二审),所以自定义命令要先加载出来
      const { loadSlashCommands } = await import('../slashCommands');
      const specs = resolveModalPrograms(appConfig.modal?.programs, onInvalid, readModalProjectState(cwd, onInvalid), new Set(await loadSlashCommands(core)));
      if (specs.length) {
        programs = startModalPrograms({
          session, cwd, version: VERSION, programs: specs,
          ui: {
            draft: (text, mode) => draftStore.setDraft(text, mode, 'modal'),
            status: (text, ttlMs) => bridge.setExtStatus(text, ttlMs),
            remoteInput: (text) => bridge.remoteInput(text),
          },
          onExit: (name, code, tail) => bridge.notice(t('cli.tui.programExited', { name, code: String(code), detail: tail ? `\n${tail}` : '' }), 'warn'),
        });
        bridge.notice(t('cli.tui.programsStarted', { names: specs.map((p) => p.name).join(', ') }));
        live.programs = programs;
        const running = programs;
        programCommands = specs.flatMap((p) => (p.commands ?? []).map((c) => ({
          name: `/${c.name}`, program: p.name, description: c.description ?? '',
          run: (args: string) => running.command(p.name, c.name, args),
        })));
      }
    }

    // ===== resize 处理 =====
    // 终端变宽/变窄会让已渲染行重新折行，ink 按旧行数上移擦除必然错位；且缩放后
    // 视口里的历史若不处理，要么被 ink 的错位擦除破坏，要么被清屏就地销毁。分两步：
    //
    // 1) 手势首个事件（一次拖动触发几十个 resize 事件，按 300ms 间隔分手势）：整屏
    //    滚出——写满屏 \n，换行在底边界触发的滚动把视口内容（含历史）逐行推进
    //    scrollback 保底，再光标归位清屏。本监听先于 ink render 时注册的监听，保证
    //    发生在 ink 的 resize 重绘之前。拖动中间不重复滚出（错位残影只短暂留在视口）。
    //
    // 2) 末次事件后 150ms 收尾：bridge.refreshAfterResize(force)——清屏（onCommit）
    //    并重挂 <Static>，把尾部约两屏的历史快照按新宽度重新写进视口（见
    //    bridge.staticEpoch 说明）。用户缩放后看到的仍是最近对话，而不是只剩输入框
    //    的空屏；重放本身即强制 ink 写屏，不需要额外脉冲（空 transcript 时 bridge
    //    退化为 redrawPulse）。
    //
    // 另：ink 自身在动态帧高度 ≥ 终端行数时会写 clearTerminal（含 ESC[3J，清空
    // scrollback）——这是"resize 后历史全丢"的根因。App 的行预算保证常规终端下帧高
    // 恒 < 视口；万一越过（极小终端/预算失准的过渡帧），render 时传入的
    // createScrollbackGuard(stdout) 在流层拦截为视口尾部重绘（见 stdoutGuard）。
    const ESC = String.fromCharCode(27);
    const HOME_AND_CLEAR = `${ESC}[H${ESC}[2J`;
    const scrollOutViewport = (): void => {
      const rows = process.stdout.rows || 24;
      process.stdout.write('\n'.repeat(rows) + HOME_AND_CLEAR);
    };
    // 清屏放在 onCommit（真正执行重放时才清）：先清屏再调用的话，一旦本次被去抖，
    // 视口会停在空屏没有任何重绘。settle 是手势收尾，必须重绘 → force
    const refreshTail = (force: boolean): void => {
      bridge.refreshAfterResize((process.stdout.rows || 24) * 2, process.stdout.columns || 80, {
        force,
        onCommit: () => process.stdout.write(HOME_AND_CLEAR),
      });
    };
    const GESTURE_GAP_MS = 300;
    const SETTLE_MS = 150;
    let lastResizeAt = 0;
    let resizeTimer: ReturnType<typeof setTimeout> | null = null;
    const onResize = (): void => {
      const now = Date.now();
      if (now - lastResizeAt > GESTURE_GAP_MS) scrollOutViewport(); // 手势首个事件
      lastResizeAt = now;
      if (resizeTimer) clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => refreshTail(true), SETTLE_MS);
    };
    process.stdout.on('resize', onResize);

    // render/waitUntilExit 抛错会走 CLI 的 TUI→REPL 回退，resize 监听和 core 必须
    // 随之清理：监听不摘，回退后的每次 resize 仍会清屏；core 不 dispose，回退 REPL
    // 新建 core 后旧实例仍存活
    // 超高帧突发结束后重放尾部历史：突发期间 ink 的静态输出没有真实落屏（guard 只画
    // 视口尾部），靠这次重放补进 scrollback。与 settle 的重放同源，bridge 去抖合并
    const guard = createScrollbackGuard(process.stdout, { onBurstEnd: () => refreshTail(false) });
    try {
      const instance = render(<><App bridge={bridge} cwd={cwd} initialHistory={initialHistory} appConfig={appConfig} draftStore={draftStore} programCommands={programCommands} /><StartupProbe onReady={endFirstCommit} /></>, {
        exitOnCtrlC: false,
        stdout: guard.stdout,
      });
      // ink 的 patchConsole 在 render 时接管 console.log（不经过既有覆盖），
      // 在其之上再装一层 sema-core 调试输出过滤，漏网日志才不会打进 UI
      quietSemaCoreLogs();

      await instance.waitUntilExit();
    } finally {
      process.stdout.off('resize', onResize);
      if (resizeTimer) clearTimeout(resizeTimer);
      guard.flush(); // 若退出时仍处于超高帧突发，把最后一帧完整落入 scrollback
      process.stdout.write(`${ESC}[?2004l`); // 关 bracketed paste（LineInput 卸载时会关，异常退出兜底）
    }
    return 0;
  });
  // Exit only after shared cleanup has finished and yielded to any termination signal.
  if (exitCode === 0) console.log(gray('bye'));
  process.exit(exitCode);
}
