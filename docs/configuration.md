# Configuration

## Local files

```
~/.atomix/                # user-level (override with the ATOMIX_ROOT env var)
├── config.json           # theme / glyphs / ecosystem sharing / persona / memory toggles
├── model.conf            # model configuration
├── history/<project>/    # session history, isolated per project
├── MEMORY.md             # user-level long-term memory (maintainable by the model)
├── projects/<project>/MEMORY.md   # project-level long-term memory (same key as history/<project>)
├── SOUL.md               # persona (optional; read when persona.enabled=true)
├── harness/<name>/       # harness definitions (harness.yaml + rules.md)
└── skills/ agents/ commands/ mcp.json hooks.json

<project directory>/
├── AGENTS.md             # project conventions (loaded by default if present; commit it)
└── .atomix/              # project-level skills / agents / commands / mcp.json / hooks.json / harness-state.json
```

## Where should a rule live?

Use `AGENTS.md` for team conventions that should travel with the repository. Keep personal preferences in user memory. Project memory suits local observations that should survive a session but do not belong in version control.

## What survives a new session?

Enabled memory is loaded at the start of a session and after compaction. The main agent can update it without confirming each edit. Review it periodically. Use `/memory list` to see active files and `/memory config project off` followed by a restart to disable project memory.

A profile can set `memory: off` to exclude memory for that role. A profile-specific `SOUL.md` defines its persona. Keep important project constraints in project instructions so they remain available when roles change.
