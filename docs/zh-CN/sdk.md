# 脚本与 Node SDK

> **无人值守运行**（`-p`、`serve` 会话和 `openSession`）默认使用 `free-style`，工具可以直接修改文件和执行命令。建议显式指定 `action-check` 限制自动放行的操作。需要隔离时请使用沙箱。

## 单次调用

```bash
atomix -p "阅读 README.md，找出测试命令，并指出依据在哪一节。" --permission-mode action-check --output-format json
```

加上 `--session review-1` 在当前项目创建或恢复会话。用 `-p -` 读取标准输入，`-C <dir>` 指定工作目录。

只关心最终结果时选择 `json`，需要实时显示进度时用 `stream-json`。自动化流程应同时检查退出状态和 `blocked` 列表，确认关键操作是否执行。

## Node SDK

当 Node 应用需要连续多轮追问时，可以在项目内安装 `atomix-cli`，从 `atomix-cli/session` 引入 `openSession`。每个独立任务使用一个会话，后续追问复用它的 `send` 方法，完成后用 `dispose` 释放资源。

其他语言客户端可以使用 [Serve](serve.md)。
