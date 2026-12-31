# Atomix-CLI

English · [简体中文](README.zh-CN.md) · [Documentation](https://midea-ai.github.io/Atomix-CLI/) · [Issues](https://github.com/midea-ai/Atomix-CLI/issues) · [MIT](LICENSE)

Configure, switch and share **agent harnesses** with Atomix-CLI. Capture prompt sections, tool choices and model settings in a profile, test it in the terminal and reuse it in an application.

[One Runtime, Many Harnesses](docs/design.md) · What the average score hid across 35 tasks.

## What you can do

- **Review code** with a limited tool set, or switch back to the default coding assistant.
- **Explore another approach** with `/diverge`, or ask a read-only question with `/btw` while a task runs.
- **Extend the agent** with skills, MCP servers, hooks and custom commands. AgentTeam can run independent subtasks in parallel.
- **Automate workflows** with one-shot prompts, persistent sessions over stdio or WebSocket, or the Node SDK.

## Quick start

The CLI declares Node.js ≥ 20.9.0. Use Node.js 22 for the source build and examples below.

```bash
npm install -g atomix-cli
atomix --version
```

Run `atomix` in a trusted project directory. On first launch, the wizard guides you through choosing a provider and model and entering an API key if needed. The terminal UI (TUI) opens after setup.

```bash
atomix
```

In the TUI, use `/model add` to add a model or `/model list` to see configured models.

Anthropic · OpenAI · DeepSeek · Kimi · GLM · Qwen · MiniMax · OpenRouter · Custom endpoints

Try this in a project with a README.

> Read README.md and identify the test command. Cite the section where you found it.

## Build from source

The archive in `vendor/` includes the compiled `atomix-core` runtime and type declarations. You can build and test the CLI without a separate core checkout.

```bash
git clone https://github.com/midea-ai/Atomix-CLI.git
cd Atomix-CLI
npm ci
npm run build
node dist/cli.js --version
```

Run `npm link` to use the local build as `atomix`.

## Try a code review profile

From the repository root, copy the example to your user profiles. The command keeps existing files. The example exposes only `Read`, `Grep` and `Glob`, disables MCP tools, skills and subagents, and inherits your model.

```bash
mkdir -p ~/.atomix/harness
cp -Rn examples/harness/reviewer ~/.atomix/harness/
atomix --harness reviewer --permission-mode action-check
```

Inspect the [profile](examples/harness/reviewer/harness.yaml) and [rules](examples/harness/reviewer/rules.md). Use `/harness use reviewer` to persist the choice for this project or `/harness reset` to return to the default.

## Run from scripts

> [!WARNING]
> **Unattended runs** (`-p`, `serve` sessions and `openSession`) default to `free-style`. Tools can edit files and execute commands without prompting. Set `action-check` explicitly to restrict automatic approvals. Use a sandbox for isolation.

```bash
atomix -p "Read README.md and identify the test command. Cite the section where you found it." --permission-mode action-check --output-format json
```

## Documentation

- [One Runtime, Many Harnesses](docs/design.md) — Decide how far an improvement should travel
- [Quick start](docs/start.md) — Install the CLI and connect a model
- [Harness profiles](docs/harness.md) — Build a code reviewer with three tools
- [Terminal commands](docs/commands.md) — Reference files and use slash commands
- [Sessions and branches](docs/sessions.md) — Branch a session or ask a side question
- [Background tasks](docs/tasks.md) — Follow logs and manage long commands
- [Permissions and privacy](docs/permissions.md) — Choose a permission mode and protect local data
- [Configuration](docs/configuration.md) — Locate history and configure memory
- [Scripts and Node SDK](docs/sdk.md) — Automate a task and reuse a session
- [Serve and WebSocket](docs/serve.md) — Connect clients over stdio or WSS
- [Contributing](docs/contributing.md) — Build, test and improve the docs

## Contributing

See [the contribution guide](CONTRIBUTING.md) and [security reporting instructions](SECURITY.md).

## License

[MIT](LICENSE)
