# 数据与配置

## 本地文件

```
~/.atomix/                # 用户级（环境变量 ATOMIX_ROOT 可覆盖）
├── config.json           # 主题 / 字形 / 生态共享 / persona / memory 开关
├── model.conf            # 模型配置
├── history/<项目>/       # 会话历史，按项目隔离
├── MEMORY.md             # 用户级长期记忆（模型可维护）
├── projects/<项目>/MEMORY.md   # 项目级长期记忆（与 history/<项目> 同键）
├── SOUL.md               # 人设（可选，persona.enabled=true 时读取）
├── harness/<名称>/       # harness 定义（harness.yaml + rules.md）
└── skills/ agents/ commands/ mcp.json hooks.json

<项目目录>/
├── AGENTS.md             # 项目协议（存在即默认加载；入库）
└── .atomix/              # 项目级 skills / agents / commands / mcp.json / hooks.json / harness-state.json
```

## 规则放在哪里

团队共同遵守的约定适合写入随仓库提交的 `AGENTS.md`。个人偏好放在用户记忆里。只与当前项目有关、希望下次继续使用的本地经验，可以放进项目记忆。

## 新会话会保留什么

开启的记忆会在会话开始和上下文压缩后加载。主助手可以直接维护记忆，无需逐次确认。建议定期用 `/memory list` 检查。执行 `/memory config project off` 并重启后可停用项目记忆。

在 Harness 中设置 `memory: off` 可以让这个角色不加载记忆。角色人设可以写入专属的 `SOUL.md`。希望切换角色后继续沿用的项目约定，请写入项目指令。
