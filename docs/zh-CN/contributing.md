# 参与贡献

## 构建和测试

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

行为变更请附回归测试。报告问题时请提供 CLI 和 Node 版本、操作系统、复现步骤及预期结果，移除凭据和私有代码。

## 预览文档

同步编辑 `docs/` 与 `docs/zh-CN/` 的 Markdown 文件。在 `index.md` 中登记新页面。从仓库根目录构建并访问 `http://127.0.0.1:8000/`。

```bash
npm ci --prefix docs/site
npm run docs:build
python3 -m http.server 8000 --bind 127.0.0.1 --directory docs/_site
```

## 更新打包的运行时

维护者更新 core 时，在 `../atomix-core` 检出目标提交，或用 `ATOMIX_CORE_DIR` 指定源码目录。运行 `npm run vendor:core`，再运行 `npm install` 刷新锁文件。请将 `vendor/`、`package.json` 和 `package-lock.json` 一起提交。
