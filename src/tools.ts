/**
 * atomix 工具白名单 = sema-core 内置工具去掉 opt-in 的宿主 UI 工具（LaunchUI / FormUI）。
 *
 * LaunchUI 面向 web 工作台（workbench 面板），终端没有渲染面（dev-plan §4）。
 * FormUI 在 core 里是 opt-in（OPT_IN_TOOL_NAMES，须显式列出才启用），默认不进
 * 白名单——TUI 保留了它的逐字段降级渲染，需要时由 harness 显式开启
 * （`tools.useTools` 列出，或 whitelist 模式 `enable` 列出）。
 *
 * 注意：sema-core 无运行时工具注册 API，此列表需与其 getBuiltinTools() 保持同步
 * （src/tools/base/tools.ts），升级 vendor 包时检查。
 */
export const ATOMIX_TOOLS = [
  'Bash',
  'Glob',
  'Grep',
  'Read',
  'Write',
  'Edit',
  'TodoWrite',
  'Skill',
  'AgentTeam',
  'NotebookEdit',
  'AskUser',
  'ToolSearch',
];

/**
 * 默认转 deferred 的内置工具:构建但初始不进工具数组,只在 ToolSearch 的
 * catalog 里列名,模型按需通过 ToolSearch 激活(core `deferBuiltinTools`,
 * 仅 ToolSearch 在白名单时生效)。
 *
 * NotebookEdit 只服务 .ipynb,绝大多数会话用不到,常驻只是白占系统提示。
 * harness.yaml 的 `tools.defer` 非空时覆盖此默认(见 harness.ts resolveHarness)。
 */
export const ATOMIX_DEFER_TOOLS = ['NotebookEdit'];
