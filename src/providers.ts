/**
 * LLM provider 预置表（移植自 semaclaw web SettingsPanel 的 PROVIDERS / MODEL_LIMITS_TABLE）。
 * CLI 的 `/model add` 向导据此提供「选序号即填好 baseURL/协议/限额」的免手输体验。
 */

export interface ProviderDef {
  /** 稳定标识（写入 model.conf 的 provider 字段，也是 modelId 里的 [provider]） */
  key: string;
  /** 展示名 */
  name: string;
  /** 默认推理 baseURL；custom 为空表示必填 */
  baseURL: string;
  /** 拉取模型列表的地址（部分厂商与推理地址不同，如 deepseek/openrouter） */
  modelsUrl?: string;
  /** custom 场景下 baseURL 输入提示 */
  baseURLPlaceholder?: string;
  /** apiKey 输入提示里的厂商名(cli.model.apiKeyPlaceholder);缺省用通用提示 */
  apiKeyVendor?: string;
  /** 显示名走消息表的条目(custom);有则优先于 name */
  nameKey?: 'cli.model.customProvider';
  /** 默认协议适配器 */
  defaultAdapt: 'openai' | 'anthropic';
  /** 命中不到 MODEL_LIMITS_TABLE 时的兜底限额 */
  defaultMaxTokens?: number;
  defaultContextLength?: number;
  /** 自动探测 apiKey 的环境变量名（按序取第一个有值的） */
  apiKeyEnv?: string[];
}

/** 预置 provider，顺序即向导里的展示顺序 */
export const PROVIDERS: ProviderDef[] = [
  { key: 'anthropic',   name: 'Anthropic',        baseURL: 'https://api.anthropic.com',                          defaultAdapt: 'anthropic', apiKeyVendor: 'Anthropic', apiKeyEnv: ['ANTHROPIC_API_KEY'] },
  { key: 'openai',      name: 'OpenAI',           baseURL: 'https://api.openai.com/v1',                          defaultAdapt: 'openai',    apiKeyVendor: 'OpenAI',    apiKeyEnv: ['OPENAI_API_KEY'] },
  { key: 'deepseek',    name: 'DeepSeek',         baseURL: 'https://api.deepseek.com/anthropic', modelsUrl: 'https://api.deepseek.com/v1', defaultAdapt: 'anthropic', apiKeyVendor: 'DeepSeek', apiKeyEnv: ['DEEPSEEK_API_KEY'] },
  { key: 'kimi',        name: 'Kimi (Moonshot)',  baseURL: 'https://api.moonshot.cn/v1',                         defaultAdapt: 'openai',    apiKeyVendor: 'Moonshot',  apiKeyEnv: ['MOONSHOT_API_KEY', 'KIMI_API_KEY'] },
  // 智谱：OpenAI 协议走 /api/paas/v4，Anthropic 协议走 /api/anthropic；core 的 providerEndpoint 按 adapter 自动重写
  { key: 'glm',         name: 'GLM (Zhipu)',       baseURL: 'https://open.bigmodel.cn/api/paas/v4',               defaultAdapt: 'openai',    apiKeyVendor: 'Zhipu',       apiKeyEnv: ['ZHIPU_API_KEY', 'GLM_API_KEY'] },
  { key: 'qwen',        name: 'Qwen (Alibaba)',    baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1',  defaultAdapt: 'openai',    apiKeyVendor: 'Alibaba Cloud',     apiKeyEnv: ['DASHSCOPE_API_KEY', 'QWEN_API_KEY'] },
  { key: 'minimax',     name: 'MiniMax',          baseURL: 'https://api.minimaxi.com/anthropic',                 defaultAdapt: 'anthropic', apiKeyVendor: 'MiniMax',   apiKeyEnv: ['MINIMAX_API_KEY'] },
  { key: 'openrouter',  name: 'OpenRouter',       baseURL: 'https://openrouter.ai/api/v1',                       defaultAdapt: 'openai',    apiKeyVendor: 'OpenRouter', apiKeyEnv: ['OPENROUTER_API_KEY'] },
  // 小米 MiMo：模型列表挂 /v1，推理可走 /v1 或 /anthropic；core 的 providerEndpoint 按 adapter 自动重写
  { key: 'xiaomi-mimo', name: 'Xiaomi MiMo',      baseURL: 'https://api.xiaomimimo.com/v1',                      defaultAdapt: 'anthropic', apiKeyVendor: 'MiMo',      apiKeyEnv: ['MIMO_API_KEY'], defaultMaxTokens: 64000, defaultContextLength: 512000 },
  { key: 'custom',      name: 'custom', nameKey: 'cli.model.customProvider', baseURL: '',                                                   defaultAdapt: 'openai',    baseURLPlaceholder: 'https://your-api.com/v1' },
];

/** 按前缀匹配的模型限额表（前缀越具体越靠前） */
const MODEL_LIMITS_TABLE: Array<[string, { maxTokens: number; contextLength: number }]> = [
  // Anthropic Claude
  ['claude-opus-4',     { maxTokens: 32000,  contextLength: 200000 }],
  ['claude-sonnet-4',   { maxTokens: 64000,  contextLength: 200000 }],
  ['claude-haiku-4',    { maxTokens: 16000,  contextLength: 200000 }],
  ['claude-3-7-sonnet', { maxTokens: 64000,  contextLength: 200000 }],
  ['claude-3-5-sonnet', { maxTokens: 8192,   contextLength: 200000 }],
  ['claude-3-5-haiku',  { maxTokens: 8192,   contextLength: 200000 }],
  ['claude-3-opus',     { maxTokens: 4096,   contextLength: 200000 }],
  ['claude-3-sonnet',   { maxTokens: 4096,   contextLength: 200000 }],
  ['claude-3-haiku',    { maxTokens: 4096,   contextLength: 200000 }],
  // OpenAI
  ['o3-mini',           { maxTokens: 65536,  contextLength: 200000 }],
  ['o3',                { maxTokens: 100000, contextLength: 200000 }],
  ['o1-mini',           { maxTokens: 65536,  contextLength: 128000 }],
  ['o1',                { maxTokens: 32768,  contextLength: 200000 }],
  ['gpt-4o-mini',       { maxTokens: 16384,  contextLength: 128000 }],
  ['gpt-4o',            { maxTokens: 16384,  contextLength: 128000 }],
  ['gpt-4-turbo',       { maxTokens: 4096,   contextLength: 128000 }],
  ['gpt-4',             { maxTokens: 8192,   contextLength: 8192   }],
  ['gpt-3.5-turbo',     { maxTokens: 4096,   contextLength: 16384  }],
  // DeepSeek
  ['deepseek-r1',       { maxTokens: 32000,  contextLength: 64000  }],
  ['deepseek-v3',       { maxTokens: 32000,  contextLength: 64000  }],
  ['deepseek-chat',     { maxTokens: 8192,   contextLength: 64000  }],
  ['deepseek-reasoner', { maxTokens: 8192,   contextLength: 64000  }],
  ['deepseek-coder',    { maxTokens: 8192,   contextLength: 16000  }],
  // Kimi / Moonshot
  ['kimi-k2',           { maxTokens: 32000,  contextLength: 131072 }],
  ['moonshot-v1-128k',  { maxTokens: 8192,   contextLength: 128000 }],
  ['moonshot-v1-32k',   { maxTokens: 8192,   contextLength: 32000  }],
  ['moonshot-v1-8k',    { maxTokens: 8192,   contextLength: 8000   }],
  // MiniMax
  ['minimax-m1',        { maxTokens: 40960,  contextLength: 1000000 }],
  ['abab6.5',           { maxTokens: 8192,   contextLength: 245760 }],
  // 小米 MiMo（更具体的 -pro 在前）
  ['mimo-v2.5-pro',     { maxTokens: 64000,  contextLength: 512000 }],
  ['mimo-v2.5',         { maxTokens: 64000,  contextLength: 512000 }],
  ['mimo-v2-pro',       { maxTokens: 100000, contextLength: 256000 }],
  ['mimo-v2',           { maxTokens: 100000, contextLength: 256000 }],
  // GLM / 智谱
  ['glm-4-long',        { maxTokens: 8192,   contextLength: 1000000 }],
  ['glm-4-flash',       { maxTokens: 8192,   contextLength: 128000 }],
  ['glm-4',             { maxTokens: 8192,   contextLength: 128000 }],
  ['glm-z1',            { maxTokens: 32768,  contextLength: 32768  }],
  // Qwen / 通义
  ['qwen3',             { maxTokens: 32768,  contextLength: 256000 }],
  ['qwen-long',         { maxTokens: 8192,   contextLength: 1000000 }],
  ['qwen-max',          { maxTokens: 8192,   contextLength: 256000 }],
  ['qwen-plus',         { maxTokens: 8192,   contextLength: 131072 }],
  ['qwen-turbo',        { maxTokens: 8192,   contextLength: 131072 }],
  ['qwq',               { maxTokens: 32768,  contextLength: 131072 }],
  // Gemini
  ['gemini-2.5-pro',    { maxTokens: 65536,  contextLength: 1000000 }],
  ['gemini-2.5-flash',  { maxTokens: 65536,  contextLength: 1000000 }],
  ['gemini-2.0-flash',  { maxTokens: 8192,   contextLength: 1000000 }],
  ['gemini-1.5-pro',    { maxTokens: 8192,   contextLength: 1000000 }],
  ['gemini-1.5-flash',  { maxTokens: 8192,   contextLength: 1000000 }],
  // Llama
  ['llama-3.3',         { maxTokens: 32768,  contextLength: 131072 }],
  ['llama-3.1',         { maxTokens: 32768,  contextLength: 131072 }],
  ['llama-3',           { maxTokens: 8192,   contextLength: 8192   }],
];

/** 按模型名前缀推断 maxTokens / contextLength，命中返回限额，否则 null */
export function lookupModelLimits(modelName: string): { maxTokens: number; contextLength: number } | null {
  const lower = modelName.toLowerCase();
  for (const [prefix, limits] of MODEL_LIMITS_TABLE) {
    if (lower.startsWith(prefix)) return limits;
  }
  return null;
}

/** 从预置 provider 的候选环境变量里取第一个有值的 apiKey */
export function detectApiKeyFromEnv(def: ProviderDef): string | undefined {
  for (const name of def.apiKeyEnv ?? []) {
    const v = process.env[name];
    if (v && v.trim()) return v.trim();
  }
  return undefined;
}
