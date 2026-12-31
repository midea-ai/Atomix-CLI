# Harness profiles

A harness is useful when every review starts with the same questions. Which files can the agent inspect? Can it edit code? What evidence should it provide? Rules describe the judgment you expect. The tool list determines which actions are available. Switching profiles changes both together.

Use `base` for everyday coding. Select a reviewer for one session when you need a second opinion. Save it as the project default if review is the usual workflow.

## Try the reviewer

From the repository root, copy the example to your user profiles. The command keeps existing files. The example exposes only `Read`, `Grep` and `Glob`, disables MCP tools, skills and subagents, and inherits your model.

```bash
mkdir -p ~/.atomix/harness
cp -Rn examples/harness/reviewer ~/.atomix/harness/
atomix --harness reviewer --permission-mode action-check
```

Ask the agent to review `src/cli.ts`. Check the active tools with `/harness show reviewer`. To install manually, create the following directory and save the YAML as `harness.yaml`.

```text
~/.atomix/harness/reviewer/
├── harness.yaml   # assembly: tools, MCP, skills, subagents, prompt sections, model, switches
├── rules.md       # optional: behavior rules
└── SOUL.md        # optional: this harness's own persona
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

## Add review instructions

Place the following in `rules.md`. Only install trusted profiles. Their instructions enter the model context directly.

```text
Review the requested files for correctness and missing test coverage.
For each finding, cite a file and line, describe the impact, and suggest a test.
Distinguish observed behavior from assumptions. State what you could not verify.
```

## Switch profiles

| Command | Effect |
|---|---|
| `/harness` / `/harness list` | Show the active harness and the available ones |
| `/harness use <name>` / `/harness reset` | Switch for this project (written to `<project>/.atomix/harness-state.json`) / back to `base` |
| `atomix --harness <name>` | Use a harness for this session only, without touching project state (good for scripts and multi-role setups) |
| `/harness show <name>` / `/harness diff <name>` | Preview a profile / see what it changes relative to the current one, without switching |

Under a non-base harness, `/model use|quick|temp` edit that harness's `harness.yaml` instead of `model.conf`.

A profile limits available tools. Review [permissions](permissions.md) and project hooks separately.
