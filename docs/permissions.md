# Permissions and privacy

> **Unattended runs** (`-p`, `serve` sessions and `openSession`) default to `free-style`. Tools can edit files and execute commands without prompting. Set `action-check` explicitly to restrict automatic approvals. Use a sandbox for isolation.

## Choose a mode

| Mode | Behavior | Good for |
|---|---|---|
| `step-by-step` (interactive default) | Confirm each action; items in the project's `allowedTools` list skip the prompt | Everyday coding |
| `action-check` | Auto-approve read-only actions (read-only tools, Bash commands the static classifier deems read-only such as `ls` / `git log` / `rg`, MCP tools declaring `readOnlyHint`, loading skills); writes still need confirmation | Exploring code, reading logs |
| `free-style` (unattended default) | Approve everything | Fully trusted unattended tasks |

Use Shift+Tab during a session or `--permission-mode action-check` in a script. In unattended mode, unapproved actions are denied by default and reported in `blocked`.

Automatic approval relies on command classification and tool declarations. Use operating system permissions or a sandbox to enforce file and network restrictions.

## Protect project data

The model provider receives the context used to answer your request. This may include source code, tool output, project instructions and memory. Review your provider settings before opening sensitive projects.

Keep `model.conf`, session history, tokens and logs private. Inspect project hooks and MCP servers before use. A manual `!command` executes directly in your shell. See [local storage](configuration.md).
