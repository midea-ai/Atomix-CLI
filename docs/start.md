# Quick start

The CLI declares Node.js ≥ 20.9.0. Use Node.js 22 for the source build and examples below.

## Install from npm

```bash
npm install -g atomix-cli
atomix --version
```

## Build from source

The archive in `vendor/` includes the compiled `atomix-core` runtime and type declarations. You can build and test the CLI without a separate core checkout.

```bash
git clone https://github.com/midea-ai/Atomix-CLI.git
cd Atomix-CLI
npm ci
npm run build
node dist/cli.js --version
```

Use `npm link` to make this build available as `atomix`, or substitute `node /absolute/path/to/Atomix-CLI/dist/cli.js` for `atomix` below.

## Connect a model

Run `atomix` in a trusted project directory. On first launch, the wizard guides you through choosing a provider and model and entering an API key if needed. The terminal UI (TUI) opens after setup.

```bash
atomix
```

In the TUI, use `/model add` to add a model or `/model list` to see configured models.

You can also run `atomix model add` or `atomix model list` from your shell. Settings are saved in `~/.atomix/model.conf`. Choose a model that supports tool calls.

Anthropic · OpenAI · DeepSeek · Kimi · GLM · Qwen · MiniMax · OpenRouter · Custom endpoints

## Ask your first question

In a project containing a README, try this prompt. Approve the file read if prompted. Check the answer against the file.

> Read README.md and identify the test command. Cite the section where you found it.

Use `/help` to see commands and `atomix -r` to resume later. If a script reports `No model configured`, run `atomix model add` under the same account and `ATOMIX_ROOT`.

## Run a script

> **Unattended runs** (`-p`, `serve` sessions and `openSession`) default to `free-style`. Tools can edit files and execute commands without prompting. Set `action-check` explicitly to restrict automatic approvals. Use a sandbox for isolation.

```bash
atomix -p "Read README.md and identify the test command. Cite the section where you found it." --permission-mode action-check --output-format json
```

Next, [configure a reviewer](harness.md).
