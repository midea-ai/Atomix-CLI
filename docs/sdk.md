# Scripts and Node SDK

> **Unattended runs** (`-p`, `serve` sessions and `openSession`) default to `free-style`. Tools can edit files and execute commands without prompting. Set `action-check` explicitly to restrict automatic approvals. Use a sandbox for isolation.

## One-shot calls

```bash
atomix -p "Read README.md and identify the test command. Cite the section where you found it." --permission-mode action-check --output-format json
```

Add `--session review-1` to create or resume a session in this project. Use `-p -` to read stdin and `-C <dir>` to choose a directory.

Choose `json` when another program needs the final result and `stream-json` for live progress. Check the exit status and the `blocked` list before treating a task as complete.

## Node SDK

Use the SDK when a Node application needs to preserve context across turns. Install `atomix-cli` locally and import `openSession` from `atomix-cli/session`. Keep one session per independent task, call `send` for follow-ups and release the session with `dispose` when finished.

For clients in other languages, see [Serve](serve.md).
