/**
 * 模型配置管理（独立于 semaclaw：model.conf 落在 ~/.atomix/ 下，见 bootstrap.ts）
 *
 * 复用 sema-core ModelManager 的现成 API：
 *   addModel（默认带连通性验证）/ delModel / switchModel / applyTaskModel /
 *   getModelData / fetchAvailableModels
 */
import { errText, tFor } from './errText';
import { t, type CliMessageKey } from './i18n';
import type { Translator } from 'atomix-core';

type Tr = Translator<CliMessageKey>;
import { AtomixCore, modelForcesTemperatureOne, modelRejectsTemperature, modelTemperatureGatedByThinking, isValidTemperature, DEFAULT_ANTHROPIC_TEMPERATURE, modelHasVision, inferVision, visionSource } from 'atomix-core';
import { gray, green, red, yellow, cyan, bold, dim } from './ui';
import { PROVIDERS, lookupModelLimits, detectApiKeyFromEnv, ProviderDef } from './providers';
import { AskCancelled } from './cancellableAsk';
import { usageLine } from './slashCommands';
import { isHarnessActive, getActiveHarnessDir, effectiveModels, setActiveHarnessModel, harnessModelDeclared, harnessesReferencingModel, setActiveHarnessTemperature, temperatureStatusLine, harnessTemperatureOverride } from './harness';

/** 询问抽象；实现应在用户 Esc 取消时 reject AskCancelled（向导据此中止） */
export type Ask = (q: string) => Promise<string>;

/** 模型 profile 标识格式：modelName[provider]（sema-core 约定） */
function modelId(modelName: string, provider: string): string {
  return `${modelName}[${provider}]`;
}

/** 遮蔽 apiKey 只留首尾，用于回显 */
function maskKey(key: string): string {
  if (key.length <= 8) return '****';
  return `${key.slice(0, 4)}…${key.slice(-4)}`;
}

/**
 * 带默认值的输入：回车即接受 def（def 为空时表示必填）。
 * 返回 trim 后的字符串；必填但为空时返回 ''（调用方判空）。
 */
async function askWithDefault(ask: Ask, label: string, def: string, placeholder: string | undefined, tr: Tr): Promise<string> {
  const hint = def ? `${gray(tr('cli.model.enterDefault'))}${cyan(def)}` : placeholder ? gray(placeholder) : '';
  const raw = (await ask(`  ${label}${hint ? ' [' + hint + gray(']') : ''}: `)).trim();
  return raw || def;
}

/** 要求正有限整数：回车用默认；非正整数（含负数/小数/Infinity）提示并重试 */
async function askPositiveInt(ask: Ask, label: string, def: number, tr: Tr): Promise<number> {
  for (;;) {
    const raw = (await ask(`  ${label} [${gray(tr('cli.model.enterDefault'))}${cyan(String(def))}${gray(']')}: `)).trim();
    if (!raw) return def;
    const n = Number(raw);
    if (Number.isInteger(n) && n > 0) return n;
    console.log(red('  ' + tr('cli.model.askPositiveInt')));
  }
}

/** 可选温度(model-temperature-v1):回车 = 不设(按协议默认);非 0–2 的数字提示并重试 */
async function askOptionalTemperature(ask: Ask, defHint: string, tr: Tr): Promise<number | undefined> {
  for (;;) {
    const raw = (await ask(`  temperature [${gray(tr('cli.model.tempPrompt', { hint: defHint }))}${gray(']')}: `)).trim();
    if (!raw) return undefined;
    const n = Number(raw);
    if (isValidTemperature(n)) return n;
    console.log(red('  ' + tr('cli.model.askTemperature')));
  }
}

/** y/n 问答:回车用默认;其他输入提示并重试 */
async function askYesNo(ask: Ask, label: string, def: boolean, tr: Tr): Promise<boolean> {
  for (;;) {
    const raw = (await ask(`  ${label} [${gray(tr('cli.model.yesNoHint'))}${cyan(def ? 'y' : 'n')}${gray(']')}: `)).trim().toLowerCase();
    if (!raw) return def;
    if (raw === 'y' || raw === 'yes') return true;
    if (raw === 'n' || raw === 'no') return false;
    console.log(red('  ' + tr('cli.model.askYesNo')));
  }
}

/** 让用户从编号列表里选一项，返回选中索引（回车默认；非法输入提示并重试） */
async function askSelect(ask: Ask, label: string, items: string[], defaultIdx: number, tr: Tr): Promise<number> {
  items.forEach((it, i) => console.log(`    ${cyan(String(i + 1))}. ${it}`));
  for (;;) {
    const raw = (await ask(`  ${label} [${gray(tr('cli.model.selectHint'))}${cyan(String(defaultIdx + 1))}${gray(']')}: `)).trim();
    if (!raw) return defaultIdx;
    const n = Number(raw);
    if (Number.isInteger(n) && n >= 1 && n <= items.length) return n - 1;
    console.log(red('  ' + tr('cli.model.askSelect', { max: items.length })));
  }
}

/** 确保至少配置了一个模型且 main 指针有效；没有则进入添加向导 */
export async function ensureModelConfigured(core: AtomixCore, ask: Ask): Promise<boolean> {
  const tr = tFor(core);
  const data = await core.getModelData().catch(() => null);
  if (data && data.modelList?.length && data.taskConfig?.main) return true;
  console.log(yellow('\n' + tr('cli.model.wizardIntro')));
  return addModelWizard(core, ask);
}

/**
 * 交互式添加模型。任一输入等待步骤按 Esc 取消 → 中止并返回 false；
 * 网络请求（拉取模型列表 / 连通性验证）进行中没有 pending ask，Esc 不生效。
 */
export async function addModelWizard(core: AtomixCore, ask: Ask): Promise<boolean> {
  const tr = tFor(core);
  try {
    return await runAddWizard(core, ask);
  } catch (e) {
    if (e instanceof AskCancelled) {
      console.log(yellow('  ' + tr('cli.model.addCancelled')));
      return false;
    }
    throw e;
  }
}

async function runAddWizard(core: AtomixCore, ask: Ask): Promise<boolean> {
  const tr = tFor(core);
  // 1) 选 provider（预置表，选序号即带出默认 baseURL / 协议 / 限额）
  console.log(bold('\n  ' + tr('cli.model.pickProvider')) + gray(tr('cli.model.escCancel')));
  const provIdx = await askSelect(
    ask,
    'provider',
    PROVIDERS.map((p) => `${p.nameKey ? tr(p.nameKey) : p.name}${p.baseURL ? gray('  ' + p.baseURL) : gray('  ' + tr('cli.model.customUrl'))}`),
    0,
    tr,
  );
  const def: ProviderDef = PROVIDERS[provIdx];
  const isCustom = def.key === 'custom';

  // custom 允许自定义 provider 名（默认 'custom'），避免多个自建源在 modelId 里撞名
  let provider = def.key;
  if (isCustom) {
    provider = (await askWithDefault(ask, tr('cli.model.providerName'), 'custom', undefined, tr)) || 'custom';
  }

  // 2) baseURL：预置有默认值→回车接受，可覆盖；custom 必填
  const baseURL = await askWithDefault(ask, 'baseURL', def.baseURL, def.baseURLPlaceholder, tr);
  if (!baseURL) {
    console.log(red('  ' + tr('cli.model.baseUrlRequired')));
    return false;
  }

  // 3) apiKey：优先探测环境变量，命中则回车即用
  const envKey = detectApiKeyFromEnv(def);
  if (envKey) console.log(gray('  ' + tr('cli.model.apiKeyFromEnv', { key: maskKey(envKey) })));
  const apiKeyHint = def.apiKeyVendor ? tr('cli.model.apiKeyPlaceholder', { vendor: def.apiKeyVendor }) : tr('cli.model.apiKeyPlaceholderGeneric');
  const apiKey = (await ask(`  apiKey${envKey ? gray(tr('cli.model.apiKeyEnvHint')) : gray(' [' + apiKeyHint + ']')}: `)).trim() || envKey || '';
  if (!apiKey) {
    console.log(red('  ' + tr('cli.model.apiKeyRequired')));
    return false;
  }

  // 4) 协议适配：默认取预置值，回车即用；需要时可改
  const adaptPick = await askSelect(
    ask,
    tr('cli.model.adaptLabel'),
    [tr('cli.model.adaptOpenai'), tr('cli.model.adaptAnthropic')],
    def.defaultAdapt === 'anthropic' ? 1 : 0, tr);
  const adapt: 'openai' | 'anthropic' = adaptPick === 1 ? 'anthropic' : 'openai';

  // 5) 拉取模型列表辅助选择（用 modelsUrl 优先；失败不阻塞，手动输入即可）
  let modelName = '';
  try {
    console.log(gray('  ' + tr('cli.model.fetching')));
    // 预置的 modelsUrl 仅在用户沿用预置 baseURL 时才用；一旦用户改了 baseURL
    // （走代理 / 私有网关），必须用用户地址拉列表，避免把 apiKey 发到预置厂商域名
    const listBaseURL = def.modelsUrl && baseURL === def.baseURL ? def.modelsUrl : baseURL;
    const fetched = await core.fetchAvailableModels({ provider, baseURL: listBaseURL, apiKey, adapt });
    if (fetched.success && fetched.models?.length) {
      const list = fetched.models.slice(0, 30);
      list.forEach((m, i) => console.log(`    ${cyan(String(i + 1))}. ${m.id}`));
      const raw = (await ask(`  ${tr('cli.model.pickModel')} [${gray(tr('cli.model.pickModelHint'))}${cyan('1')}${gray(']')}: `)).trim();
      const n = Number(raw);
      modelName = !raw ? list[0].id : Number.isInteger(n) && n >= 1 && n <= list.length ? list[n - 1].id : raw;
    } else if (fetched.message) {
      console.log(dim('  ' + tr('cli.model.fetchFailed', { error: fetched.message })));
    }
  } catch (e) {
    if (e instanceof AskCancelled) throw e; // Esc 是取消向导，不是"拉取失败"
    // 列表拉取失败走手动输入
  }
  if (!modelName) modelName = (await ask('  ' + tr('cli.model.modelNamePrompt'))).trim();
  if (!modelName) {
    console.log(red('  ' + tr('cli.model.modelNameRequired')));
    return false;
  }

  // 6) maxTokens / contextLength：按模型名自动识别，回车接受
  const limits = lookupModelLimits(modelName);
  const defMax = limits?.maxTokens ?? def.defaultMaxTokens ?? 8192;
  const defCtx = limits?.contextLength ?? def.defaultContextLength ?? 128000;
  if (limits) console.log(gray('  ' + tr('cli.model.limitsInferred', { maxTokens: defMax, contextLength: defCtx })));
  const maxTokens = await askPositiveInt(ask, 'maxTokens', defMax, tr);
  const contextLength = await askPositiveInt(ask, 'contextLength', defCtx, tr);

  // 7) temperature(model-temperature-v1):回车 = 默认;模型侧不接受的直接跳过不问
  let temperature: number | undefined;
  if (modelForcesTemperatureOne(modelName)) console.log(gray('  ' + tr('cli.model.tempFixedSkip')));
  else if (modelRejectsTemperature(modelName)) console.log(gray('  ' + tr('cli.model.tempUnsupportedSkip')));
  else {
    if (modelTemperatureGatedByThinking(modelName)) console.log(gray('  ' + tr('cli.model.tempGatedNote')));
    temperature = await askOptionalTemperature(ask, adapt === 'anthropic' ? tr('cli.model.tempDefaultHint', { value: DEFAULT_ANTHROPIC_TEMPERATURE }) : tr('cli.model.tempServerDefault'), tr);
  }

  // 8) vision:推断只当默认值,总是显式落盘(自建端点 / 新一代命名靠名字猜不准,Read 图片分流与 adapter 降级都读这个字段)
  const inferred = inferVision(modelName);
  console.log(gray('  ' + tr('cli.model.visionInferred', { support: tr(inferred ? 'cli.model.visionYes' : 'cli.model.visionNo') })));
  const vision = await askYesNo(ask, tr('cli.model.visionLabel'), inferred, tr);

  console.log(gray('  ' + tr('cli.model.verifying')));
  try {
    await core.addModel({ provider, modelName, baseURL, apiKey, maxTokens, contextLength, adapt, vision, ...(temperature !== undefined ? { temperature } : {}) });
  } catch (e) {
    console.log(red('  ' + tr('cli.model.addFailed', { error: errText(e, core) })));
    return false;
  }

  const id = modelId(modelName, provider);
  const data = await core.getModelData();
  if (!data.taskConfig?.main || !data.modelList.includes(data.taskConfig.main)) {
    // 首个可用模型：main/quick 都指向它
    await core.applyTaskModel({ main: id, quick: id });
    console.log(green('  ' + tr('cli.model.addedAsMain', { id })));
  } else {
    // 模型已保存，此处 Esc 只是"不切换"，不能整体报取消
    const raw = await ask('  ' + tr('cli.model.setMainPrompt')).catch((e: unknown) => {
      if (e instanceof AskCancelled) return '';
      throw e;
    });
    const sw = raw.trim().toLowerCase();
    if (sw === 'y' || sw === 'yes') await core.switchModel(id);
    console.log(green('  ' + tr('cli.model.added', { id })));
  }
  return true;
}

async function printModelList(core: AtomixCore): Promise<void> {
  const tr = tFor(core);
  const data = await core.getModelData().catch(() => null);
  if (!data || !data.modelList?.length) {
    console.log(gray('  ' + tr('cli.model.noModels')));
    return;
  }
  // 生效值(harness 覆盖优先)标 main/quick;被覆盖的 base 指针另标 main(base)/quick(base)
  const eff = effectiveModels(core);
  const profiles = new Map(core.getModelProfiles().map((p) => [p.name, p]));
  const tempOf = (name: string): string => {
    const p = profiles.get(name);
    if (!p) return '';
    if (modelForcesTemperatureOne(p.modelName)) return tr('cli.model.tempFixedTag');
    if (modelRejectsTemperature(p.modelName)) return tr('cli.model.tempUnsupportedTag');
    return p.temperature !== undefined ? `temp=${p.temperature}` : tr('cli.model.tempDefaultTag');
  };
  // 显式声明照写;推断值带 ? 提醒是猜的(/model vision <名称> on|off 落定)
  const visionOf = (name: string): string => {
    const p = profiles.get(name);
    if (!p) return '';
    const on = modelHasVision(p);
    return `vision=${on ? 'on' : 'off'}${visionSource(p) === 'inferred' ? '?' : ''}`;
  };
  for (const name of data.modelList) {
    const marks: string[] = [];
    if (name === eff.main) marks.push(green(eff.mainFrom === 'harness' ? 'main(harness)' : 'main'));
    else if (name === data.taskConfig?.main && eff.mainFrom === 'harness') marks.push(gray('main(base)'));
    if (name === eff.quick) marks.push(cyan(eff.quickFrom === 'harness' ? 'quick(harness)' : 'quick'));
    else if (name === data.taskConfig?.quick && eff.quickFrom === 'harness') marks.push(gray('quick(base)'));
    const m = marks.join(' ');
    console.log(`  ${m ? '● ' : '  '}${name}${gray('  ' + tempOf(name) + '  ' + visionOf(name))}${m ? gray('  ← ') + m : ''}`);
  }
  console.log(gray(`  temperature: ${temperatureStatusLine(core)}`));
  if (data.modelList.some((n) => { const p = profiles.get(n); return p && visionSource(p) === 'inferred'; })) {
    console.log(gray('  ' + tr('cli.model.visionInferredNote')));
  }
  if (eff.fallback) {
    for (const slot of ['main', 'quick'] as const) {
      if (eff.fallback[slot]) console.log(yellow('  ' + tr('cli.model.harnessFallback', { slot, declared: eff.fallback[slot], slot2: slot, base: eff[slot] || '-' })));
    }
  }
}

/** 非 base harness 下 `/model use|quick` 改的是当前 harness 定义(harness-model-v1 §1.4),不是 model.conf 指针 */
function inHarness(core: AtomixCore): boolean {
  return isHarnessActive(core); // 按运行态身份判断,不按展示名(yaml name 可写成 base)
}

/** /model 命令入口（REPL 内与 `atomix model` 子命令共用） */
export async function modelCommand(core: AtomixCore, args: string[], ask: Ask): Promise<void> {
  const tr = tFor(core);
  const [sub, ...rest] = args;
  const usage = (k: 'cli.usage.model' | 'cli.usage.model.use' | 'cli.usage.model.quick' | 'cli.usage.model.temp' | 'cli.usage.model.vision' | 'cli.usage.model.del') => usageLine(k, core);
  const name = rest.join(' ').trim();
  try {
    switch (sub) {
      case undefined:
      case 'list':
        await printModelList(core);
        if (!sub) console.log(gray('  ' + usage('cli.usage.model')));
        break;
      case 'add':
        await addModelWizard(core, ask);
        break;
      case 'use': {
        if (!name) return console.log(red('  ' + usage('cli.usage.model.use')));
        if (inHarness(core)) {
          console.log(green(`  ✓ ${setActiveHarnessModel(core, 'main', name)}`));
          break;
        }
        const r = await core.switchModel(name);
        console.log(green('  ' + tr('cli.model.mainSet', { name: r.taskConfig.main })));
        break;
      }
      case 'quick': {
        if (!name) return console.log(red('  ' + usage('cli.usage.model.quick')));
        if (inHarness(core)) {
          console.log(green(`  ✓ ${setActiveHarnessModel(core, 'quick', name)}`));
          break;
        }
        const cur = await core.getModelData();
        const r = await core.applyTaskModel({ main: cur.taskConfig.main, quick: name });
        console.log(green('  ' + tr('cli.model.quickSet', { name: r.taskConfig.quick })));
        break;
      }
      case 'temp': {
        // /model temp                       → 显示各槽位生效温度与来源
        // /model temp <值|default>          → base:改当前 main 模型的 profile;harness:写当前 harness 的 temperature(main,镜像 /model use)
        // /model temp <模型名> <值|default>  → 改该模型 profile(model.conf),base / harness 下都一样:点名 = 改全局资产
        if (!rest.length) {
          console.log(gray(`  temperature: ${temperatureStatusLine(core)}`));
          console.log(gray('  ' + usage('cli.usage.model.temp')));
          break;
        }
        const parseVal = (s: string): number | null => {
          if (s === 'default') return null;
          const n = Number(s);
          if (!s || !isValidTemperature(n)) throw new Error(tr('cli.model.tempParse', { value: JSON.stringify(s) }));
          return n;
        };
        const fmt = (v: number | null) => (v === null ? tr('cli.model.default') : String(v));
        if (rest.length >= 2) {
          const target = rest.slice(0, -1).join(' ');
          const v = parseVal(rest[rest.length - 1]);
          await core.updateModel(target, { temperature: v ?? undefined });
          console.log(green('  ' + tr('cli.model.tempSet', { target, value: fmt(v) })));
          const eff = effectiveModels(core);
          const over = harnessTemperatureOverride(core);
          for (const slot of ['main', 'quick'] as const) {
            if (eff[slot] === target && over?.[slot] !== undefined) console.log(yellow('  ' + tr('cli.model.tempHarnessNote', { dir: getActiveHarnessDir(core), slot, value: over[slot] })));
          }
          break;
        }
        const v = parseVal(rest[0]);
        if (inHarness(core)) {
          console.log(green(`  ✓ ${setActiveHarnessTemperature(core, 'main', v)}`));
          break;
        }
        const main = effectiveModels(core).main;
        if (!main) return console.log(red('  ' + tr('cli.model.noMain')));
        await core.updateModel(main, { temperature: v ?? undefined });
        console.log(green('  ' + tr('cli.model.tempSet', { target: main, value: fmt(v) })));
        break;
      }
      case 'vision': {
        // /model vision                       → 各模型视觉能力与来源(显式 / 推断)
        // /model vision <on|off|default>      → 改当前生效 main 模型的 profile
        // /model vision <模型名> <on|off|default> → 改该模型 profile(model.conf);vision 是模型资产,与 harness 无关,不分流
        const parseVision = (s: string): boolean | null => {
          const v = s.toLowerCase();
          if (v === 'default') return null;
          if (v === 'on' || v === 'true' || v === 'yes') return true;
          if (v === 'off' || v === 'false' || v === 'no') return false;
          throw new Error(tr('cli.model.visionParse', { value: JSON.stringify(s) }));
        };
        if (!rest.length) {
          for (const p of core.getModelProfiles()) {
            const on = modelHasVision(p);
            const src = visionSource(p) === 'explicit' ? tr('cli.model.visionExplicit') : tr('cli.model.visionInferredTag');
            console.log(`  ${on ? green('on ') : gray('off')}  ${p.name}${gray('  (' + src + ')')}`);
          }
          console.log(gray('  ' + tr('cli.model.visionInferNote') + usage('cli.usage.model.vision')));
          break;
        }
        const target = rest.length >= 2 ? rest.slice(0, -1).join(' ') : effectiveModels(core).main;
        if (!target) return console.log(red('  ' + tr('cli.model.noMain')));
        const v = parseVision(rest[rest.length - 1]);
        const info = await core.updateModel(target, { vision: v ?? undefined });
        const shown = v === null ? tr('cli.model.visionDefaultShown', { inferred: modelHasVision(info) ? 'on' : 'off' }) : v ? 'on' : 'off';
        console.log(green('  ' + tr('cli.model.visionSet', { target, shown })));
        break;
      }
      case 'del': {
        if (!name) return console.log(red('  ' + usage('cli.usage.model.del')));
        // 当前 harness 声明的模型先挡(base 指针引用由 core 的 deleteModel 挡)。
        // 按 yaml 声明(生效 + 回落并集)判断:回落中的声明在 /model add 补上后仍处于"声明在用"态,不能删
        const decl = harnessModelDeclared(core);
        if (decl && (decl.main === name || decl.quick === name)) {
          return console.log(red('  ' + tr('cli.model.delBlockedByHarness', { dir: getActiveHarnessDir(core) })));
        }
        await core.delModel(name);
        console.log(green('  ' + tr('cli.model.deleted', { name })));
        const refs = harnessesReferencingModel(name);
        if (refs.length) console.log(yellow('  ' + tr('cli.model.delHarnessRefs', { refs: refs.join(' / ') })));
        break;
      }
      default:
        console.log(bold('  ' + tr('cli.model.unknownSub', { sub })));
        console.log(gray('  ' + usage('cli.usage.model')));
    }
  } catch (e) {
    console.log(red('  ' + tr('cli.model.opFailed', { error: errText(e, core) })));
  }
}
