import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { execFileSync } from 'node:child_process';

test('test preload overrides inherited storage roots and cleans only its own directory', () => {
  const inherited = mkdtempSync(join(tmpdir(), 'atomix-test-sentinel-'));
  try {
    writeFileSync(join(inherited, 'keep'), 'untouched');
    const script = `
      const fs = require('node:fs');
      const path = require('node:path');
      const roots = [process.env.ATOMIX_ROOT, process.env.ATOMIX_LLM_LOG_ROOT];
      for (const root of roots) {
        fs.mkdirSync(root, { recursive: true });
        fs.writeFileSync(path.join(root, 'probe'), 'test');
      }
      process.stdout.write(JSON.stringify(roots));
      // Cleanup must not follow an environment variable restored by a fixture.
      process.env.ATOMIX_ROOT = process.env.INHERITED_TEST_ROOT;
    `;
    const env = { ...process.env, ATOMIX_ROOT: inherited, ATOMIX_LLM_LOG_ROOT: inherited, INHERITED_TEST_ROOT: inherited };
    delete (env as NodeJS.ProcessEnv).NODE_TEST_CONTEXT;
    const runs = Array.from({ length: 2 }, () => JSON.parse(execFileSync(process.execPath,
      ['--import', 'tsx', '--import', resolve(__dirname, 'setup.ts'), '-e', script],
      { env, encoding: 'utf8' })) as string[]);
    assert.notEqual(runs[0][0], runs[1][0], 'separate processes must not share storage');
    for (const roots of runs) {
      assert.notEqual(roots[0], roots[1]);
      for (const root of roots) {
        assert.notEqual(root, inherited);
        assert.equal(existsSync(dirname(root)), false, 'process exit removes private storage');
      }
    }
    assert.deepEqual(readdirSync(inherited), ['keep']);
    assert.equal(readFileSync(join(inherited, 'keep'), 'utf8'), 'untouched');
  } finally { rmSync(inherited, { recursive: true, force: true }); }
});
