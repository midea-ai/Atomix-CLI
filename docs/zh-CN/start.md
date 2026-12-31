# 快速开始

CLI 声明支持 Node.js ≥ 20.9.0。以下源码构建和示例建议使用 Node.js 22。

## 从 npm 安装

```bash
npm install -g atomix-cli
atomix --version
```

## 从源码构建

仓库的 `vendor/` 目录提供预编译的 `atomix-core` 和类型声明。构建和测试 CLI 无需单独下载 core 源码。

```bash
git clone https://github.com/midea-ai/Atomix-CLI.git
cd Atomix-CLI
npm ci
npm run build
node dist/cli.js --version
```

使用 `npm link` 将本地构建注册为 `atomix` 命令，或将下文的 `atomix` 替换为 `node /绝对路径/Atomix-CLI/dist/cli.js`。

## 配置模型

在可信项目目录中直接运行 `atomix`。首次启动时，按向导选择服务商和模型，按需填写 API Key，完成后即可进入终端交互界面（TUI）。

```bash
atomix
```

在 TUI 中输入 `/model add` 添加模型，或用 `/model list` 查看已配置的模型。

也可以在命令行运行 `atomix model add` 或 `atomix model list`。配置保存在 `~/.atomix/model.conf`。建议选择支持工具调用的模型。

Anthropic · OpenAI · DeepSeek · Kimi · GLM · Qwen · MiniMax · OpenRouter · 自定义接口

## 第一次对话

在有 README 的项目中输入以下问题。如有提示，请确认读取文件，并对照原文检查回答。

> 阅读 README.md，找出测试命令，并指出依据在哪一节。

输入 `/help` 查看命令，之后可用 `atomix -r` 恢复会话。脚本提示 `No model configured` 时，请用相同账号和 `ATOMIX_ROOT` 运行 `atomix model add`。

## 运行脚本

> **无人值守运行**（`-p`、`serve` 会话和 `openSession`）默认使用 `free-style`，工具可以直接修改文件和执行命令。建议显式指定 `action-check` 限制自动放行的操作。需要隔离时请使用沙箱。

```bash
atomix -p "阅读 README.md，找出测试命令，并指出依据在哪一节。" --permission-mode action-check --output-format json
```

下一步，[配置代码审查员](harness.md)。
