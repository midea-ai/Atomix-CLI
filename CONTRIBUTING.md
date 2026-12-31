# Contributing to Atomix-CLI

[Development guide](docs/contributing.md) · [中文贡献指南](docs/zh-CN/contributing.md)

Use [Issues](https://github.com/midea-ai/Atomix-CLI/issues) for reproducible bugs and design proposals. Describe the workflow you want to improve, the choices you considered and the observable result. For sensitive reports see [SECURITY.md](SECURITY.md).

Keep pull requests focused. Include tests for behavior changes and update both language editions when changing user-facing behavior.

## Documentation publishing

The two Markdown indexes define navigation order. Each entry uses `- [Title](slug.md) — Summary` under a group heading. Keep filenames identical across locales. The site builds without the CLI, model credentials or a separate core checkout.

For the first deployment, set **Settings → Pages → Build and deployment → Source** to **GitHub Actions**. The [workflow](.github/workflows/docs.yml) builds on pull requests and publishes the default branch. After enabling Pages, run **Documentation** on the default branch to publish immediately. Check the deployment URL and the language switcher.

Generated HTML stays in `docs/_site/` and is excluded from version control.

Before release, preview both languages on desktop and mobile. Check navigation, section links, search, theme switching and code copying. Confirm that wide tables and code blocks scroll within the article.
