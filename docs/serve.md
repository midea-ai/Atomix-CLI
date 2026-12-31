# Serve and WebSocket

Keep Atomix running when another application needs follow-up questions, multiple roles or several conversations. The client routes requests while the server maintains each session’s history and runtime state.

## Choose a transport

| Scenario | Approach | What you manage |
|---|---|---|
| One task in a script | [Command line](sdk.md) | Exit status and result |
| A subprocess owned by a Python application | `atomix serve` | Closing stdin shuts down the service |
| Several local clients | `atomix serve --listen 7777` | Access from loopback clients |
| Clients on another host | WSS | Tokens, certificates and network access |

Start with stdio when the calling application owns the process. It avoids opening a port and keeps the lifecycle under the caller’s control.

## Define session boundaries

Create a session with `session.open`, call `session.send` for each turn and release resources with `session.close`. Give each role a separate ID to keep histories independent. Sessions pointing to the same directory still see each other’s file changes.

> Sessions default to `free-style`. For automated reviews, set `permissionMode: "action-check"` when opening a session and check the returned `blocked` list.

## Remote access

Remote listeners require `--allow-remote`, authentication and TLS. Supply the certificate and key with `--tls-cert` and `--tls-key`. With `--token-file`, each launch writes a fresh token to that path. Restrict file access and share tokens only with trusted clients.

Run `atomix serve --help` for options. For voice and OCR integration see [modal-dictation.mjs](https://github.com/midea-ai/Atomix-CLI/blob/HEAD/examples/modal-dictation.mjs).
