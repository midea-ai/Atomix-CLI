# Serve 与 WebSocket

外部程序要连续追问、多角色协作或保留多个对话时，可以让 Atomix 常驻。客户端选择会话并发送任务，服务端维护每个会话的历史和运行状态。

## 选择连接方式

| 场景 | 建议 | 需要管理的边界 |
|---|---|---|
| 单个脚本调用一次 | [命令行](sdk.md) | 退出状态与结果 |
| Python 等程序启动子进程 | `atomix serve` | 管道关闭时服务退出 |
| 多个本地程序共享服务 | `atomix serve --listen 7777` | 回环地址上的客户端访问 |
| 跨主机连接 | WSS | 令牌、证书和网络访问范围 |

优先考虑 stdio。它无需开放端口，适合由调用方统一管理进程生命周期。

## 设计会话边界

用 `session.open` 创建会话，按需调用 `session.send`，完成后用 `session.close` 释放资源。每个角色使用独立 ID 可以避免混用对话历史。指向同一目录的会话仍会看到彼此的文件修改。

> 会话默认使用 `free-style`。自动审查任务建议在打开会话时显式传入 `permissionMode: "action-check"`，并检查返回结果中的 `blocked`。

## 远程访问

远程监听要求显式开启 `--allow-remote`，同时配置身份验证和 TLS。使用 `--tls-cert` 与 `--tls-key` 提供证书和密钥。使用 `--token-file` 时，服务每次启动会向该路径写入新令牌。请限制文件读取权限，并仅向受信客户端提供令牌。

用 `atomix serve --help` 查看选项。语音与 OCR 的接入示例见 [modal-dictation.mjs](https://github.com/midea-ai/Atomix-CLI/blob/HEAD/examples/modal-dictation.mjs)。
