# Atomix-CLI

[English](README.md) · 简体中文 · [文档站](https://midea-ai.github.io/Atomix-CLI/zh-CN/) · [Issues](https://github.com/midea-ai/Atomix-CLI/issues) · [MIT](LICENSE)

Atomix-CLI 让你为不同任务配置、切换和分享 **Agent Harness**。把提示段、工具选择和模型设置一起保存为 Profile，在终端验证，再交给应用复用。

[通用运行时，专用 Harness](docs/zh-CN/design.md) · 35 个任务的实验揭示了平均分掩盖的退步。

## 主要功能

- **审查代码**。限定审查员可用的工具，随时切回默认编码助手。
- **探索其他方案**。用 `/diverge` 创建会话分支，或在任务进行中用 `/btw` 发起只读旁聊。
- **扩展能力**。接入技能、MCP 服务、hooks 与自定义命令。AgentTeam 可并行执行没有依赖关系的子任务。
- **自动执行任务**。通过命令行、stdio、WebSocket 或 Node SDK 驱动会话。

## 快速开始

CLI 声明支持 Node.js ≥ 20.9.0。以下源码构建和示例建议使用 Node.js 22。

```bash
npm install -g atomix-cli
atomix --version
```

在可信项目目录中直接运行 `atomix`。首次启动时，按向导选择服务商和模型，按需填写 API Key，完成后即可进入终端交互界面（TUI）。

```bash
atomix
```

在 TUI 中输入 `/model add` 添加模型，或用 `/model list` 查看已配置的模型。

Anthropic · OpenAI · DeepSeek · Kimi · GLM · Qwen · MiniMax · OpenRouter · 自定义接口

在包含 README 的项目中试试这个问题。

> 阅读 README.md，找出测试命令，并指出依据在哪一节。

## 从源码构建

仓库的 `vendor/` 目录提供预编译的 `atomix-core` 和类型声明。构建和测试 CLI 无需单独下载 core 源码。

```bash
git clone https://github.com/midea-ai/Atomix-CLI.git
cd Atomix-CLI
npm ci
npm run build
node dist/cli.js --version
```

执行 `npm link` 后即可通过 `atomix` 使用本地构建。

## 试用代码审查配置

在仓库根目录复制示例到用户配置目录。命令会保留已有文件。示例只开放 `Read`、`Grep` 和 `Glob`，关闭 MCP 工具、技能与子代理，沿用已配置的模型。

```bash
mkdir -p ~/.atomix/harness
cp -Rn examples/harness/reviewer ~/.atomix/harness/
atomix --harness reviewer --permission-mode action-check
```

查看[配置文件](examples/harness/reviewer/harness.yaml)与[审查规则](examples/harness/reviewer/rules.md)。用 `/harness use reviewer` 保存项目选择，或用 `/harness reset` 恢复默认配置。

## 脚本调用

> [!WARNING]
> **无人值守运行**（`-p`、`serve` 会话和 `openSession`）默认使用 `free-style`，工具可以直接修改文件和执行命令。建议显式指定 `action-check` 限制自动放行的操作。需要隔离时请使用沙箱。

```bash
atomix -p "阅读 README.md，找出测试命令，并指出依据在哪一节。" --permission-mode action-check --output-format json
```

## 文档导航

- [通用运行时，专用 Harness](docs/zh-CN/design.md) — 如何划定一次优化的适用范围
- [快速开始](docs/zh-CN/start.md) — 安装 CLI，连接模型，完成第一次对话
- [Harness 配置](docs/zh-CN/harness.md) — 用三个工具配置代码审查员
- [终端命令](docs/zh-CN/commands.md) — 引用文件，使用快捷键和斜杠命令
- [会话与分支](docs/zh-CN/sessions.md) — 从检查点分支，或在主任务运行时旁聊
- [后台任务](docs/zh-CN/tasks.md) — 跟踪日志，管理长时间运行的命令
- [权限与隐私](docs/zh-CN/permissions.md) — 选择权限模式，保护本地数据
- [数据与配置](docs/zh-CN/configuration.md) — 查找历史记录，配置记忆和人设
- [脚本与 Node SDK](docs/zh-CN/sdk.md) — 自动执行任务并复用会话
- [Serve 与 WebSocket](docs/zh-CN/serve.md) — 通过 stdio 或 WSS 连接客户端
- [参与贡献](docs/zh-CN/contributing.md) — 构建项目、运行测试并维护文档

## 参与贡献

参见[贡献指南](CONTRIBUTING.md)和[安全问题报告说明](SECURITY.md)。

## License

[MIT](LICENSE)
