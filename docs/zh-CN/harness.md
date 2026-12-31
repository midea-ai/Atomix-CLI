# Harness 配置

如果每次审查都要重新解释哪些文件可以读、能否改代码、结论需要什么证据，就适合把这些选择写成一份 Harness。规则告诉助手怎样判断，工具清单决定它能采取哪些行动。切换角色时，两者一起改变。

默认的 `base` 适合日常编码。临时审查可以只在本次启动时指定角色。若整个项目都需要同样的审查流程，再保存为项目默认选择。

## 试用代码审查员

在仓库根目录复制示例到用户配置目录。命令会保留已有文件。示例只开放 `Read`、`Grep` 和 `Glob`，关闭 MCP 工具、技能与子代理，沿用已配置的模型。

```bash
mkdir -p ~/.atomix/harness
cp -Rn examples/harness/reviewer ~/.atomix/harness/
atomix --harness reviewer --permission-mode action-check
```

请助手审查 `src/cli.ts`，用 `/harness show reviewer` 检查工具列表。也可以手动创建以下目录，将配置保存为 `harness.yaml`。

```text
~/.atomix/harness/reviewer/
├── harness.yaml   # 装配：工具、MCP、skills、子代理、提示段、模型、开关
├── rules.md       # 可选：行为规则
└── SOUL.md        # 可选：该 harness 专属人设
```

```yaml
name: reviewer
description: Review code using file search and reading tools
tools:
  mode: whitelist
  enable: [Read, Grep, Glob]
mcp:
  mode: whitelist
  enable: []
skills:
  mode: whitelist
  enable: []
agents:
  mode: whitelist
  enable: []
memory: off
```

## 添加审查规则

将以下内容写入 `rules.md`。仅安装可信配置，其中的规则会直接进入模型上下文。

```text
Review the requested files for correctness and missing test coverage.
For each finding, cite a file and line, describe the impact, and suggest a test.
Distinguish observed behavior from assumptions. State what you could not verify.
```

## 切换配置

| 命令 | 作用 |
|---|---|
| `/harness` / `/harness list` | 查看当前 harness 与可用列表 |
| `/harness use <名称>` / `/harness reset` | 本项目切换（写入 `<项目>/.atomix/harness-state.json`）/ 回到 `base` |
| `atomix --harness <名称>` | 仅本会话使用，不动项目态（适合脚本与多角色场景） |
| `/harness show <名称>` / `/harness diff <名称>` | 预览 profile / 查看相对当前的变化，不切换 |

非 base 下 `/model use|quick|temp` 改的是该 harness 的 `harness.yaml`，不动 `model.conf`。

配置限制可用工具。请另外检查[权限设置](permissions.md)和项目 hooks。
