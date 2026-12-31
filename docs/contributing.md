# Contributing

## Build and test

```bash
git clone https://github.com/midea-ai/Atomix-CLI.git
cd Atomix-CLI
npm ci
npm run build
node dist/cli.js --version
```

```bash
npm test
```

Include a focused regression test for behavior changes. For bug reports, provide the CLI and Node versions, platform, reproduction steps and expected result. Remove credentials and private code.

## Preview documentation

Edit the matching Markdown files in `docs/` and `docs/zh-CN/`. Register new page names in `index.md`. Build from the repository root and open `http://127.0.0.1:8000/`.

```bash
npm ci --prefix docs/site
npm run docs:build
python3 -m http.server 8000 --bind 127.0.0.1 --directory docs/_site
```

## Update the bundled runtime

To update core, check out the desired revision in `../atomix-core` or set `ATOMIX_CORE_DIR` to its source directory. Run `npm run vendor:core`, then `npm install` to refresh the lockfile. Commit the changes to `vendor/`, `package.json` and `package-lock.json` together.
