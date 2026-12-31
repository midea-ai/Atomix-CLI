/**
 * locale.test.ts — 界面语言(docs/i18n-v1.md §2.1 / §2.2 / §3)
 *
 *   1. prescanLangArg:--lang x / --lang=x / `--` 之后不算
 *   2. resolveCliLocale 优先级:--lang > ATOMIX_LANG > config.json > LANG > en-US,来源标注正确
 *   3. langCommand:无参显示当前 + 来源(按当前语言);非法值拒绝;有参写 config.json 且提示重启;被 env / --lang 覆盖时加注
 *   4. createSessionCore:实例 locale 存句柄 + 会话绑定 translator,不改进程默认;缺省会话跟进程默认
 *   5. initProcessLocale:tui 入口传 cli 算好的 LocaleInfo,语言与来源都沿用
 *   6. cli 消息表:en-US 覆盖 zh-CN 全部键,插值参数名一致
 */
import { test, before, after, beforeEach } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

let root: string;
let savedRoot: string | undefined;
const savedEnv: Record<string, string | undefined> = {};
const ENV_KEYS = ['ATOMIX_LANG', 'LC_ALL', 'LC_MESSAGES', 'LANG'];

before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'atomix-locale-'));
  savedRoot = process.env.ATOMIX_ROOT;
  process.env.ATOMIX_ROOT = path.join(root, 'atomix-root');
  fs.mkdirSync(process.env.ATOMIX_ROOT, { recursive: true });
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
});
after(() => {
  if (savedRoot === undefined) delete process.env.ATOMIX_ROOT;
  else process.env.ATOMIX_ROOT = savedRoot;
  for (const k of ENV_KEYS) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; }
  fs.rmSync(root, { recursive: true, force: true });
});
beforeEach(() => {
  for (const k of ENV_KEYS) delete process.env[k];
  fs.rmSync(path.join(process.env.ATOMIX_ROOT!, 'config.json'), { force: true });
});

async function mod() { return await import('../src/locale'); }
const configPath = () => path.join(process.env.ATOMIX_ROOT!, 'config.json');
const writeCfg = (o: Record<string, unknown>) => fs.writeFileSync(configPath(), JSON.stringify(o));
const readCfg = () => JSON.parse(fs.readFileSync(configPath(), 'utf-8')) as Record<string, unknown>;

test('prescanLangArg:两种写法;重复取最后一个(与 commander 一致);-- 之后不算;没有 → undefined', async () => {
  const { prescanLangArg } = await mod();
  assert.equal(prescanLangArg(['-C', '.', '--lang', 'en-US', '-p', 'x']), 'en-US');
  assert.equal(prescanLangArg(['--lang=zh_CN']), 'zh_CN');
  assert.equal(prescanLangArg(['--lang', 'zh-CN', '--lang', 'en-US']), 'en-US', '评审 4:最后一个生效');
  assert.equal(prescanLangArg(['--lang=zh-CN', '--lang', 'en-US']), 'en-US');
  assert.equal(prescanLangArg(['--lang', 'en-US', '--', '--lang', 'zh-CN']), 'en-US', '-- 之后的不算');
  assert.equal(prescanLangArg(['--', '--lang', 'en']), undefined);
  assert.equal(prescanLangArg(['-p', 'hi']), undefined);
  assert.equal(prescanLangArg(['--lang']), undefined);
  // 其他选项消费的值不算语言参数(评审:-p '--lang=en-US' 是 prompt);与 commander 用同一张选项表实际对照
  const { Command } = await import('commander');
  const { ROOT_OPTIONS } = await import('../src/cliOptions');
  const commanderLang = (argv: string[]) => {
    const c = new Command().allowExcessArguments();
    for (const o of ROOT_OPTIONS) c.option(o.flags, o.descKey);
    return c.parse(argv, { from: 'user' }).opts<{ lang?: string }>().lang;
  };
  for (const argv of [
    ['--lang', 'zh-CN', '--lang', 'en-US'],
    ['--lang', 'zh-CN', '-p', '--lang=en-US'],
    ['--lang', 'zh-CN', '--print', '--lang', 'en-US'],
    ['-p', 'hi', '--lang=en-US'],
    ['-r', '--lang', 'en-US'],            // -r 可选值:下一个以 - 开头不消费
    ['-r', 'sid', '--lang', 'en-US'],
    ['--harness', 'x', '--lang', 'zh-CN', '--basic'],
    ['--cwd=/tmp', '--lang', 'zh-CN'],
    ['--basic', '--lang', 'en-US'],
  ]) {
    assert.equal(prescanLangArg(argv), commanderLang(argv), argv.join(' '));
  }
  assert.equal(prescanLangArg(['--lang', 'zh-CN', '-p', '--lang=en-US']), 'zh-CN');
});

test('cliOptions.parseFlags:与 commander 的值规则一致', async () => {
  const { parseFlags } = await import('../src/cliOptions');
  assert.deepEqual(parseFlags('-C, --cwd <dir>'), { short: '-C', long: '--cwd', value: 'required' });
  assert.deepEqual(parseFlags('-r, --resume [sessionId]'), { short: '-r', long: '--resume', value: 'optional' });
  assert.deepEqual(parseFlags('--basic'), { short: undefined, long: '--basic', value: 'none' });
});

test('resolveCliLocale 优先级链与来源:--lang > ATOMIX_LANG > config.json > LANG > 默认', async () => {
  const { resolveCliLocale, initProcessLocale } = await mod();
  writeCfg({ locale: 'zh-CN' });
  process.env.LANG = 'en_US.UTF-8';
  assert.deepEqual(resolveCliLocale({ argLang: 'en' }), { locale: 'en-US', source: 'arg' });
  process.env.ATOMIX_LANG = 'en-US';
  assert.deepEqual(resolveCliLocale(), { locale: 'en-US', source: 'env' });
  delete process.env.ATOMIX_LANG;
  assert.deepEqual(resolveCliLocale(), { locale: 'zh-CN', source: 'config' });
  fs.rmSync(configPath());
  assert.deepEqual(resolveCliLocale(), { locale: 'en-US', source: 'system' });
  process.env.LANG = 'zh_CN.UTF-8';
  assert.deepEqual(resolveCliLocale(), { locale: 'zh-CN', source: 'system' });
  delete process.env.LANG;
  assert.deepEqual(resolveCliLocale(), { locale: 'en-US', source: 'default' });
  // 非法值跳层:--lang 认不出 → 落到 config
  writeCfg({ locale: 'zh-CN' });
  assert.deepEqual(resolveCliLocale({ argLang: 'klingon' }), { locale: 'zh-CN', source: 'config' });
  // config.json 坏掉不抛,跳过该层
  fs.writeFileSync(configPath(), '{not json');
  assert.deepEqual(resolveCliLocale(), { locale: 'en-US', source: 'default' });
  // 评审 1:locale 不是字符串(true / 数字 / 对象)不抛,跳到下一层
  for (const bad of [true, 42, { zh: 1 }, null]) {
    writeCfg({ locale: bad });
    process.env.LANG = 'zh_CN.UTF-8';
    assert.deepEqual(resolveCliLocale(), { locale: 'zh-CN', source: 'system' }, JSON.stringify(bad));
    assert.doesNotThrow(() => initProcessLocale({}));
  }
  delete process.env.LANG;
  // 评审 3:系统层 LC_ALL=C 覆盖 LANG=zh,结果英文且来源 system
  fs.rmSync(configPath());
  process.env.LC_ALL = 'C';
  process.env.LANG = 'zh_CN.UTF-8';
  assert.deepEqual(resolveCliLocale(), { locale: 'en-US', source: 'system' });
});

test('入口冒烟:config.json locale 为非字符串时 cli --help 仍能启动,走系统语言回退(评审 1)', async () => {
  const { spawnSync } = await import('child_process');
  const smokeRoot = fs.mkdtempSync(path.join(root, 'smoke-root-'));
  fs.writeFileSync(path.join(smokeRoot, 'config.json'), JSON.stringify({ locale: true }));
  // 不传 --lang、不设 ATOMIX_LANG:解析必须真正读到非法的 config.locale 再回退到系统层
  const env: NodeJS.ProcessEnv = { ...process.env, ATOMIX_ROOT: smokeRoot };
  delete env.ATOMIX_LANG;
  env.LANG = 'zh_CN.UTF-8';
  const r = spawnSync(process.execPath, [require.resolve('tsx/cli'), path.join(__dirname, '..', 'src', 'cli.ts'), '--help'], { encoding: 'utf-8', timeout: 60000, env });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stderr, /trim is not a function/);
  assert.match(r.stdout, /--lang <locale>/);
  // 同一份非法配置在库内解析:回退到系统语言而不是抛错
  const { resolveCliLocale } = await mod();
  assert.deepEqual(resolveCliLocale({ env: { LANG: 'zh_CN.UTF-8' }, configLocale: true }), { locale: 'zh-CN', source: 'system' });
  assert.deepEqual(resolveCliLocale({ env: {}, configLocale: true }), { locale: 'en-US', source: 'default' });
});

test('langCommand:无参按当前语言显示当前与来源;非法拒绝;有参写 config.json 并提示重启;env 覆盖时加注', async () => {
  const { langCommand, initProcessLocale } = await mod();
  const { getLocale } = await import('atomix-core');
  writeCfg({ theme: 'x' });
  initProcessLocale({}); // 无 env / config → default en-US
  assert.equal(getLocale(), 'en-US');
  let r = langCommand([]);
  assert.equal(r.tone, 'info');
  assert.match(r.text, /Current language: en-US \(source: default\)/);
  assert.match(r.text, /zh-CN \/ en-US/);
  r = langCommand(['klingon']);
  assert.equal(r.tone, 'warn');
  assert.match(r.text, /Unsupported locale klingon/);
  assert.equal(readCfg().locale, undefined, '非法值不落盘');
  r = langCommand(['zh_CN']);
  assert.equal(r.tone, 'success');
  assert.match(r.text, /Language saved: zh-CN .*this session stays en-US/);
  assert.equal(readCfg().locale, 'zh-CN', '规范化后落盘');
  assert.equal(readCfg().theme, 'x', '其它字段保留');
  assert.equal(getLocale(), 'en-US', '本会话不热切换');
  // 重启后按 config 生效,无参输出变中文,来源 config.json
  initProcessLocale({});
  assert.equal(getLocale(), 'zh-CN');
  r = langCommand([]);
  assert.match(r.text, /当前语言:zh-CN\(来源:config\.json\)/);
  // env 覆盖时写 config 加注
  process.env.ATOMIX_LANG = 'en-US';
  initProcessLocale({});
  r = langCommand(['zh-CN']);
  assert.match(r.text, /overridden by environment variable ATOMIX_LANG/);
  r = langCommand([]);
  assert.match(r.text, /source: environment variable ATOMIX_LANG/);
  delete process.env.ATOMIX_LANG;
  initProcessLocale({ argLang: 'en' });
  assert.match(langCommand([]).text, /source: command line --lang/);
});

test('createSessionCore:实例 locale 进句柄与会话 translator,不改进程默认;缺省会话跟进程默认', async () => {
  const { initProcessLocale } = await mod();
  const { createSessionCore, discardSessionCore } = await import('../src/session');
  const { getLocale } = await import('atomix-core');
  initProcessLocale({ info: { locale: 'zh-CN', source: 'arg' } });
  const cwd = fs.mkdtempSync(path.join(root, 'proj-'));
  const en = createSessionCore({ cwd, locale: 'en-US', multiSession: true, logLevel: 'none' });
  assert.equal(en.locale, 'en-US');
  assert.equal(en.t.locale, 'en-US');
  assert.match(en.t('cli.lang.unsupported', { locale: 'x', supported: 's' }), /^Unsupported locale x/);
  assert.equal(getLocale(), 'zh-CN', '开 en-US 会话不改进程默认');
  const dflt = createSessionCore({ cwd, multiSession: true, logLevel: 'none' });
  assert.equal(dflt.locale, 'zh-CN', '缺省会话 = 进程默认,不继承前一个会话');
  assert.match(dflt.t('cli.lang.unsupported', { locale: 'x', supported: 's' }), /^不支持的语言 x/);
  await Promise.all([en, dflt].map(discardSessionCore));
  assert.equal(getLocale(), 'zh-CN');
});

test('initProcessLocale:tui 入口传 cli 算好的 LocaleInfo,语言与来源都沿用(评审 2)', async () => {
  const { initProcessLocale, currentLocaleInfo, langCommand } = await mod();
  const { getLocale } = await import('atomix-core');
  process.env.ATOMIX_LANG = 'zh-CN';
  const info = initProcessLocale({ info: { locale: 'en-US', source: 'config' } });
  assert.deepEqual(info, { locale: 'en-US', source: 'config' });
  assert.equal(getLocale(), 'en-US', 'cli 已算好的值优先于本进程 env(两个 bundle 各自初始化,以 cli 为准)');
  assert.deepEqual(currentLocaleInfo(), { locale: 'en-US', source: 'config' });
  assert.match(langCommand([]).text, /source: config\.json/, '来源不再误报为 --lang');
  writeCfg({});
  assert.doesNotMatch(langCommand(['zh-CN']).text, /overridden/, '来源是 config 时保存后不加"被覆盖"注');
  delete process.env.ATOMIX_LANG;
});

test('cli 消息表:键集合一致,插值参数名一致', async () => {
  const zh = (await import('../src/i18n/zh-CN')).default as Record<string, string>;
  const en = (await import('../src/i18n/en-US')).default as Record<string, string>;
  assert.deepEqual(Object.keys(en).sort(), Object.keys(zh).sort());
  const names = (s: string) => [...s.matchAll(/\{\s*([A-Za-z_][\w]*)\s*[,}]/g)].map((m) => m[1]).sort();
  for (const k of Object.keys(zh)) {
    assert.ok(zh[k].length && en[k].length, k);
    assert.deepEqual(names(en[k]), names(zh[k]), `参数名不一致:${k}`);
  }
});

test('errText 绑定会话语言:进程英文 + 会话 zh-CN 时按会话语言渲染 core 抛的 AtomixError(评审 3)', async () => {
  const { initProcessLocale } = await mod();
  const { errText, localeOf } = await import('../src/errText');
  const { createSessionCore, discardSessionCore } = await import('../src/session');
  const { AtomixError } = await import('atomix-core');
  initProcessLocale({ info: { locale: 'en-US', source: 'arg' } });
  const cwd = fs.mkdtempSync(path.join(root, 'proj-'));
  const zh = createSessionCore({ cwd, locale: 'zh-CN', multiSession: true, logLevel: 'none' });
  try {
    const e = new AtomixError('model.notFound', { name: 'missing[p]' });
    assert.equal(e.message, 'Model does not exist: missing[p]');
    assert.equal(errText(e), 'Model does not exist: missing[p]', '无绑定 = 进程默认(英文)');
    assert.equal(zh.core.getLocale(), 'zh-CN');
    assert.equal(errText(e, zh.core), '模型不存在: missing[p]', '绑定 core → 会话语言');
    assert.equal(errText(e, zh), '模型不存在: missing[p]', '绑定句柄');
    assert.equal(errText(e, 'zh-CN'), '模型不存在: missing[p]');
    assert.equal(errText(new Error('plain'), zh.core), 'plain');
    assert.equal(localeOf(null), undefined);
    // 真实路径:updateModel 找不到模型 → core 抛 AtomixError,cli 侧按会话语言
    await assert.rejects(zh.core.updateModel('missing[p]', { temperature: 0.3 }), (err: unknown) => errText(err, zh.core) === '模型不存在: missing[p]');
  } finally {
    await discardSessionCore(zh);
  }
});
