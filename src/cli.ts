#!/usr/bin/env node
/**
 * atomix — 工作目录绑定的 Agent CLI（基于 atomix-core，与 semaclaw 共享生态）
 *
 * bootstrap 必须是首个 import：它把 ATOMIX_ROOT 指到 ~/.atomix，
 * 使模型配置 / 会话历史 / 项目权限等全部与 semaclaw 隔离（dev-plan §2）。
 */
import './bootstrap';
import { VERSION } from './version';
import { errText } from './errText';
import * as fs from 'fs';
import * as path from 'path';
import * as readline from 'readline';
import { Command } from 'commander';
import { quietSemaCoreLogs, atomixLogLevel } from './quiet';
import { initProcessLocale, prescanLangArg, type LocaleInfo } from './locale';
import { ROOT_OPTIONS } from './cliOptions';
import { commandDesc } from './slashCommands';
import { t } from './i18n';
import type { OutputFormat } from './oneshot';
import type { PermissionMode } from './permissionMode';

/** 交互入口（TUI / REPL）的启动参数 */
interface InteractiveOptions { resumeSessionId?: string; harness?: string; permissionMode?: PermissionMode; localeInfo?: LocaleInfo }

/** stdout 是异步管道:先等已排队的输出交给 OS 再退出,否则 json / stream-json 的最后一条可能被 process.exit 截断 */
function exitAfterFlush(code: number): never {
  process.stdout.write('', () => process.exit(code));
  return undefined as never;
}

quietSemaCoreLogs();
// 界面语言在建 commander 之前定(i18n-v1 §2.1):commander 注册 description 时 t() 就要能用;
// --lang 先于 commander 解析用简单预扫,ATOMIX_LANG / config.json / 系统 locale 在 initProcessLocale 里按优先级取
const localeInfo = initProcessLocale({ argLang: prescanLangArg() });

const program = new Command();

program
  .name('atomix')
  .description(t('cli.cli.rootDesc'))
  .version(VERSION);
// 根命令选项来自同一张表(cliOptions.ts),--lang 预扫按它跳过其他选项消费的值
for (const o of ROOT_OPTIONS) program.option(o.flags, t(o.descKey));
program
  .action(async (opts: {
    cwd?: string; print?: string; resume?: string | boolean; basic?: boolean;
    harness?: string; permissionMode?: string; session?: string; outputFormat?: string;
    timeout?: string; maxSteps?: string;
  }) => {
    const cwd = path.resolve(opts.cwd ?? process.cwd());
    // --permission-mode：接受全名 / 唯一前缀 / 缩写（与 /permissions 同一解析器）；先解析不退出，
    // 由各分支决定错误怎么报（-p 的结构化格式要写 JSON result，review P2 ③）
    const { parsePermissionMode, PERMISSION_MODE_ORDER } = await import('./permissionMode');
    const permissionMode: PermissionMode | undefined =
      (opts.permissionMode !== undefined ? parsePermissionMode(opts.permissionMode) : undefined) ?? undefined;
    const badModeMessage = t('cli.repl.unknownPermMode', { mode: opts.permissionMode, available: PERMISSION_MODE_ORDER.join(' / ') });

    if (opts.print !== undefined) {
      const { runPrint, readStdin, parseOutputFormat, OUTPUT_FORMATS, PRINT_MAX_TIMEOUT_SEC, writeFailure } = await import('./oneshot');
      const { validateSessionId } = await import('./session');
      // 输出格式最先定：之后所有参数 / stdin / 初始化错误都按它输出（json / stream-json 下也是一条 result）
      const outputFormat: OutputFormat | null = parseOutputFormat(opts.outputFormat);
      if (!outputFormat) {
        console.error(t('cli.cli.unknownOutputFormat', { format: opts.outputFormat, available: OUTPUT_FORMATS.join(' / ') }));
        process.exit(1);
      }
      const meta = { sessionId: opts.session, harness: opts.harness, permissionMode };
      // exitAfterFlush 只是排队退出、不会停住流程:每个出口都要 return,否则会落进下面交互式分支的校验
      // (--output-format 等被当成交互误用,以退出码 1 覆盖 -p 的真实结局)
      const fail = (message: string): void =>
        exitAfterFlush(writeFailure(outputFormat, cwd, { type: 'args', message }, meta));
      const intFlag = (flag: string, raw: string | undefined, min: number): number | string | undefined => {
        if (raw === undefined) return undefined;
        const n = Number(raw);
        return Number.isInteger(n) && n >= min ? n : t('cli.cli.intFlag', { flag, kind: t(min === 0 ? 'cli.cli.nonNegative' : 'cli.cli.positive'), value: raw });
      };
      if (!fs.existsSync(cwd)) return fail(t('cli.cli.cwdMissing', { cwd }));
      if (opts.permissionMode !== undefined && !permissionMode) return fail(badModeMessage);
      if (opts.session !== undefined) {
        try { validateSessionId(opts.session); } catch (e) { return fail(errText(e)); }
      }
      const timeoutSec = opts.timeout === undefined ? undefined : Number(opts.timeout);
      if (timeoutSec !== undefined && !(Number.isInteger(timeoutSec) && timeoutSec >= 1 && timeoutSec <= PRINT_MAX_TIMEOUT_SEC)) {
        return fail(t('cli.cli.timeoutRange', { max: PRINT_MAX_TIMEOUT_SEC, value: opts.timeout }));
      }
      const maxSteps = intFlag('--max-steps', opts.maxSteps, 1);
      if (typeof maxSteps === 'string') return fail(maxSteps);
      const prompt = opts.print === '-' ? await readStdin() : opts.print;
      if (!prompt.trim()) return fail(t('cli.cli.emptyPrompt'));
      return exitAfterFlush(await runPrint(prompt, cwd, {
        harness: opts.harness, permissionMode, sessionId: opts.session, outputFormat,
        timeoutMs: timeoutSec === undefined ? undefined : timeoutSec * 1000, maxSteps,
      }));
    }

    if (!fs.existsSync(cwd)) {
      console.error(t('cli.cli.cwdMissing', { cwd }));
      process.exit(1);
    }
    if (opts.permissionMode !== undefined && !permissionMode) {
      console.error(badModeMessage);
      process.exit(1);
    }
    if (opts.session !== undefined || opts.outputFormat !== undefined || opts.timeout !== undefined || opts.maxSteps !== undefined) {
      console.error(t('cli.cli.printOnlyFlags'));
      process.exit(1);
    }

    // resume：确定要恢复的 sessionId（true = 无参数，进入选择器）
    let resumeSessionId: string | undefined;
    if (opts.resume) {
      const { findSession, listSessions, sessionDescription } = await import('./resume');
      if (typeof opts.resume === 'string') {
        // 校验存在性：不存在的 ID 会被 createSession 当作新会话静默创建，看起来像恢复成功
        if (!findSession(cwd, opts.resume)) {
          console.error(t('cli.cli.resumeNotFound', { id: opts.resume }));
          process.exit(1);
        }
        resumeSessionId = opts.resume;
      } else {
        const sessions = listSessions(cwd);
        if (!sessions.length) {
          console.error(t('cli.cli.noHistory'));
          process.exit(1);
        }
        console.log(t('cli.cli.historyHeader'));
        sessions.slice(0, 20).forEach((s, i) => {
          const { label, hint } = sessionDescription(s);
          console.log(`  ${i + 1}. ${label}\n     ${hint}`);
        });
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
        const pick = await new Promise<string>((resolve) => rl.question(t('cli.cli.pickPrompt'), resolve));
        rl.close();
        const n = Number(pick.trim());
        if (!Number.isInteger(n) || n < 1 || n > Math.min(sessions.length, 20)) {
          console.error(t('cli.cli.invalidPick'));
          process.exit(1);
        }
        resumeSessionId = sessions[n - 1].sessionId;
      }
    }

    const useTui = !opts.basic && process.stdout.isTTY && process.stdin.isTTY;
    if (useTui) {
      try {
        // TUI 是独立的 ESM bundle（ink 5 顶层 await 不兼容 CJS），运行时按路径动态加载
        const { pathToFileURL } = await import('url');
        const tuiUrl = pathToFileURL(path.join(__dirname, 'tui.mjs')).href;
        const mod = (await import(tuiUrl)) as { startTui: (cwd: string, opts: InteractiveOptions) => Promise<void> };
        await mod.startTui(cwd, { resumeSessionId, harness: opts.harness, permissionMode, localeInfo });
        return;
      } catch (e) {
        // dev 模式（tsx 直跑源码）没有 dist/tui.mjs，回退直载源码；再失败则回退基础 REPL
        try {
          const devPath = './tui/' + 'index.js'; // 拼接避免 esbuild 静态打包 ink 进 CJS bundle
          const mod = (await import(devPath)) as { startTui: (cwd: string, opts: InteractiveOptions) => Promise<void> };
          await mod.startTui(cwd, { resumeSessionId, harness: opts.harness, permissionMode, localeInfo });
          return;
        } catch {
          console.error(t('cli.cli.tuiFallback'), errText(e));
        }
      }
    }
    const { startRepl } = await import('./repl');
    await startRepl(cwd, { resumeSessionId, harness: opts.harness, permissionMode, locale: localeInfo.locale });
  });

program
  .command('marketplace')
  .description(commandDesc('/marketplace', t))
  .argument('[args...]')
  .allowUnknownOption() // --project 等子命令参数原样交给 marketplaceCommand
  .action(async (args: string[]) => {
    const { initMarketplaceProject } = await import('./marketplace');
    const { marketplaceCommandResult } = await import('./marketplaceCommand');
    initMarketplaceProject(process.cwd()); // --project 作用于当前目录所属项目
    // 无活动会话：改动落盘（marketplace-state / mcp.json），下次启动生效
    const { text, usageError } = await marketplaceCommandResult(null, args.length ? args : ['list']);
    // 参数错误时命令未执行：走 stderr + 退出码 1，脚本不会把没发生的启停当成功
    if (usageError) {
      console.error('  ' + text);
      process.exit(1);
    }
    console.log('  ' + text);
    process.exit(0);
  });

program
  .command('model')
  .description(commandDesc('/model', t))
  .argument('[args...]')
  .action(async (args: string[]) => {
    const { AtomixCore } = await import('atomix-core');
    const { modelCommand } = await import('./modelWizard');
    const { makeCancellableAsk } = await import('./cancellableAsk');
    const core = new AtomixCore({ workingDir: process.cwd(), logLevel: atomixLogLevel(), skipMCPInit: true });
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const { ask, dispose } = makeCancellableAsk(rl);
    try {
      await modelCommand(core, args.length ? args : ['list'], ask);
    } finally {
      dispose();
      rl.close();
    }
    await core.dispose().catch(() => {});
    process.exit(0);
  });

program
  .command('serve')
  .description(t('cli.serve.desc'))
  .option('-C, --cwd <dir>', t('cli.serve.opt.cwd'))
  .option('--max-sessions <n>', t('cli.serve.opt.maxSessions'))
  .option('--max-pending <n>', t('cli.serve.opt.maxPending'))
  .option('--max-output-bytes <n>', t('cli.serve.opt.maxOutputBytes'))
  .option('--max-line-bytes <n>', t('cli.serve.opt.maxLineBytes'))
  .option('--permit-timeout <ms>', t('cli.serve.opt.permitTimeout'))
  .option('--listen <host:port>', t('cli.serve.opt.listen'))
  .option('--token <t>', t('cli.serve.opt.token'))
  .option('--token-file <path>', t('cli.serve.opt.tokenFile'))
  .option('--tls-cert <path>', t('cli.serve.opt.tlsCert'))
  .option('--tls-key <path>', t('cli.serve.opt.tlsKey'))
  .option('--allow-remote', t('cli.serve.opt.allowRemote'))
  .option('--allow-origin <origin...>', t('cli.serve.opt.allowOrigin'))
  .option('--max-connections <n>', t('cli.serve.opt.maxConnections'))
  .option('--detach-ttl <ms>', t('cli.serve.opt.detachTtl'))
  .option('--detached', t('cli.serve.opt.detached'))
  .option('--idle-exit <ms>', t('cli.serve.opt.idleExit'))
  .action(async (opts: {
    cwd?: string; maxSessions?: string; maxPending?: string; maxOutputBytes?: string; maxLineBytes?: string; permitTimeout?: string;
    tlsCert?: string; tlsKey?: string;
    listen?: string; token?: string; tokenFile?: string; allowRemote?: boolean; allowOrigin?: string[];
    maxConnections?: string; detachTtl?: string; detached?: boolean; idleExit?: string;
  }) => {
    const cwd = path.resolve(opts.cwd ?? process.cwd());
    if (!fs.existsSync(cwd)) {
      console.error(t('cli.cli.cwdMissing', { cwd }));
      process.exit(1);
    }
    const intFlag = (flag: string, raw: string | undefined, min: number): number | undefined => {
      if (raw === undefined) return undefined;
      const n = Number(raw);
      if (!Number.isInteger(n) || n < min) {
        console.error(t('cli.cli.intFlag', { flag, kind: t(min === 0 ? 'cli.cli.nonNegative' : 'cli.cli.positive'), value: raw }));
        process.exit(1);
      }
      return n;
    };
    const limits: Record<string, number> = {};
    const flags = [
      ['maxSessions', '--max-sessions', opts.maxSessions],
      ['maxPending', '--max-pending', opts.maxPending],
      ['maxOutputBytes', '--max-output-bytes', opts.maxOutputBytes],
      ['maxLineBytes', '--max-line-bytes', opts.maxLineBytes],
      ['permitTimeoutMs', '--permit-timeout', opts.permitTimeout],
    ] as const;
    for (const [key, flag, raw] of flags) {
      const n = intFlag(flag, raw, 1);
      if (n !== undefined) limits[key] = n;
    }
    const detachTtl = intFlag('--detach-ttl', opts.detachTtl, 0);
    if (detachTtl !== undefined) limits.detachTtlMs = detachTtl;
    const wsOnly = [['--tls-cert', opts.tlsCert], ['--tls-key', opts.tlsKey],
      ['--token', opts.token], ['--token-file', opts.tokenFile], ['--allow-remote', opts.allowRemote], ['--allow-origin', opts.allowOrigin],
      ['--max-connections', opts.maxConnections], ['--detach-ttl', opts.detachTtl], ['--detached', opts.detached], ['--idle-exit', opts.idleExit]] as const;
    let listen: import('./serve').ServeListenOptions | undefined;
    if (opts.listen === undefined) {
      const used = wsOnly.filter(([, v]) => v !== undefined).map(([f]) => f);
      if (used.length) {
        console.error(t('cli.cli.listenOnly', { flags: used.join(' / ') }));
        process.exit(1);
      }
    } else {
      const { parseListenAddress } = await import('./serveWs');
      const addr = parseListenAddress(opts.listen);
      if (!addr) {
        console.error(t('cli.cli.badListen', { value: opts.listen }));
        process.exit(1);
      }
      listen = {
        host: addr.host,
        port: addr.port,
        token: opts.token,
        tokenFile: opts.tokenFile,
        allowRemote: opts.allowRemote,
        tlsCert: opts.tlsCert,
        tlsKey: opts.tlsKey,
        allowOrigins: opts.allowOrigin,
        maxConnections: intFlag('--max-connections', opts.maxConnections, 1),
        exitOnStdinEnd: !opts.detached,
        idleExitMs: intFlag('--idle-exit', opts.idleExit, 1),
      };
    }
    const version = VERSION;
    const { runServe } = await import('./serve');
    // runServe 返回前已 flush 全部输出,这里不用 process.exit 截断;但 core 的 PersistentShell / MCP 子进程
    // 可能让事件循环迟迟不空,兜底 2s 后强退(unref:循环若已自然清空就不会触发)
    let code: number;
    try {
      code = await runServe({ cwd, version, limits, listen });
    } catch (error) {
      console.error(errText(error));
      exitAfterFlush(1);
    }
    process.exitCode = code;
    setTimeout(() => process.exit(code), 2000).unref();
  });

program.parseAsync();
