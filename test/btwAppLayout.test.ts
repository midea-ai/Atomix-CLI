import test from 'node:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { build } from 'esbuild';

test('BTW full App layout and interaction focus', async t => {
  // Ink/Yoga require ESM; the CLI test runner otherwise transforms imports to CommonJS.
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'atomix-select-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const outfile = path.join(directory, 'btw-app.mjs');
  await build({ entryPoints: ['test/btwAppLayout.fixture.tsx'], outfile, bundle: true,
    platform: 'node', format: 'esm', external: ['sharp', '@vscode/ripgrep'],
    alias: { 'react-devtools-core': path.resolve('src/tui/devtools-stub.ts') },
    banner: { js: `import {createRequire as _createRequire} from 'node:module'; const require = _createRequire(${JSON.stringify(path.resolve('package.json'))});` },
    logLevel: 'silent' });
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  try {
    const output = execFileSync(process.execPath, ['--test', outfile], { encoding: 'utf8', timeout: 20000, env });
    if (!output.includes('BTW App fits') || !output.includes('exclusive keyboard ownership') || !output.includes('routes cancellation keys by phase') || !/pass 3/.test(output)) throw new Error(output);
  }
  catch (error) { throw new Error(String((error as { stdout?: string }).stdout ?? error)); }
});
