#!/usr/bin/env node
// Run npm run vendor:core, then npm install to refresh the lockfile.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const cliRoot = fileURLToPath(new URL('../', import.meta.url));
const coreDir = path.resolve(process.env.ATOMIX_CORE_DIR ?? path.join(cliRoot, '../atomix-core'));
const vendorDir = path.join(cliRoot, 'vendor');
const readPackage = dir => JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
const writePackage = (dir, pkg) => fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(pkg, null, 2) + '\n');
const core = readPackage(coreDir);
if (core.name !== 'atomix-core') throw new Error('Expected atomix-core in ' + coreDir);
const tsc = path.join(coreDir, 'node_modules/typescript/bin/tsc');
if (!fs.existsSync(tsc)) {
  execFileSync('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: coreDir, stdio: 'inherit' });
}

fs.mkdirSync(vendorDir, { recursive: true });
const stage = fs.mkdtempSync(path.join(vendorDir, '.pack-'));
try {
  // Some npm versions run prepare even with --ignore-scripts, rebuilding with maps.
  delete core.scripts;
  writePackage(stage, core);
  for (const file of ['LICENSE', 'README.md']) {
    fs.copyFileSync(path.join(coreDir, file), path.join(stage, file));
  }
  execFileSync(process.execPath, [tsc, '--outDir', path.join(stage, 'dist'),
    '--sourceMap', 'false', '--declarationMap', 'false', '--inlineSourceMap', 'false'],
    { cwd: coreDir, stdio: 'inherit' });
  const [pack] = JSON.parse(execFileSync('npm', ['pack', '--ignore-scripts', '--json'], { cwd: stage, encoding: 'utf8' }));
  const files = pack.files.map(file => file.path);
  for (const file of ['dist/index.js', 'dist/index.d.ts', 'LICENSE']) {
    if (!files.includes(file)) throw new Error('Missing ' + file);
  }
  for (const file of files) {
    if (!/^(package\.json|LICENSE|README\.md|dist\/.+\.(js|d\.ts|json))$/.test(file)) {
      throw new Error('Unexpected vendor file: ' + file);
    }
  }

  // Core snapshots may share a version. Give each distinct archive a fresh npm cache key.
  const archive = path.join(stage, pack.filename);
  const hash = createHash('sha256').update(fs.readFileSync(archive)).digest('hex').slice(0, 12);
  const filename = 'atomix-core-' + core.version + '-' + hash + '.tgz';
  const cli = readPackage(cliRoot);
  const previous = cli.devDependencies['atomix-core'];
  const spec = 'file:vendor/' + filename;
  fs.renameSync(archive, path.join(vendorDir, filename));
  if (previous !== spec) {
    cli.devDependencies['atomix-core'] = spec;
    writePackage(cliRoot, cli);
    if (/^file:vendor\/atomix-core-[\w.-]+\.tgz$/.test(previous)) {
      fs.rmSync(path.join(vendorDir, path.basename(previous)), { force: true });
    }
  }
  console.log(spec, files.length, 'files. Run npm install to refresh package-lock.json.');
} finally {
  fs.rmSync(stage, { recursive: true, force: true });
}
