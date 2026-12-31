import { test, type TestContext } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { tmpdir } from 'node:os';
import { Marketplace } from '../src/marketplace';

function fixture(t: TestContext) {
  const temp = fs.mkdtempSync(path.join(tmpdir(), 'atomix-discovery-'));
  const root = fs.realpathSync.native(temp);
  const previous = process.env.ATOMIX_ROOT;
  process.env.ATOMIX_ROOT = path.join(root, 'config');
  t.after(() => {
    if (previous === undefined) delete process.env.ATOMIX_ROOT;
    else process.env.ATOMIX_ROOT = previous;
    fs.rmSync(temp, { recursive: true, force: true });
  });
  const source = path.join(root, 'source');
  const outside = path.join(root, 'source-other');
  fs.mkdirSync(source);
  fs.mkdirSync(outside);
  const mp = new Marketplace();
  const add = (localPath = source) => mp.addSource({ name: 'local', type: 'local', localPath });
  return { root, source, outside, mp, add };
}

function put(file: string, value = '{}') {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, value);
}

function manifest(dir: string, name: string, conf = '.atomix-plugin') {
  put(path.join(dir, conf, 'plugin.json'), JSON.stringify({ name }));
}

test('discovery keeps root, flat and grouped layouts, priority and in-root aliases', t => {
  const { root, source, outside, mp, add } = fixture(t);
  const alias = path.join(root, 'alias');
  fs.symlinkSync(source, alias, 'dir');
  add(alias);
  const flat = path.join(source, 'flat');
  manifest(flat, 'flat');
  manifest(flat, 'lower', '.claude-plugin');
  manifest(path.join(flat, 'ignored'), 'nested');
  manifest(path.join(source, 'group', 'child'), 'grouped', '.semaclaw-plugin');
  fs.symlinkSync(flat, path.join(source, 'copy'), 'dir');
  fs.symlinkSync(source, path.join(source, 'loop'), 'dir');
  assert.deepEqual(mp.listPlugins().map(p => p.name).sort(), ['flat', 'grouped']);
  manifest(source, 'root', '.claude-plugin');
  assert.deepEqual(mp.listPlugins().map(p => p.name), ['root']);
  const config = path.join(root, 'external.json');
  manifest(outside, 'external');
  put(config, JSON.stringify({ sources: [{ id: 'external', type: 'git', localPath: outside, enabled: true }] }));
  put(path.join(root, 'config', 'config.json'), JSON.stringify({ ecosystem: { marketplaceExtraConfigs: [config] } }));
  mp.reload();
  assert.ok(mp.listPlugins().some(p => p.external && p.name === 'external'));
});

test('rejects source escapes, sibling manifests, broken links and invalid metadata without fallback activation', t => {
  const { source, outside, mp, add } = fixture(t);
  const { id } = add();
  manifest(outside, 'external');
  fs.symlinkSync(outside, path.join(source, 'outside'), 'dir');
  const valid = path.join(source, 'valid');
  manifest(valid, 'valid');
  const bad = path.join(source, 'bad');
  fs.mkdirSync(bad);
  fs.symlinkSync(path.join(valid, '.atomix-plugin'), path.join(bad, '.atomix-plugin'), 'dir');
  const conf = path.join(source, 'redirect', '.atomix-plugin');
  fs.mkdirSync(conf, { recursive: true });
  fs.symlinkSync(path.join(outside, '.atomix-plugin', 'plugin.json'), path.join(conf, 'plugin.json'));
  fs.symlinkSync(path.join(outside, 'missing'), path.join(source, 'broken'), 'dir');
  put(path.join(source, 'invalid', '.atomix-plugin', 'plugin.json'), '{');
  for (const name of ['bad', 'redirect', 'invalid']) {
    put(path.join(source, name, 'hooks', 'hooks.json'));
    mp.setPluginEnabled(id, name, true);
  }
  assert.deepEqual(mp.listPlugins().map(p => p.name), ['valid']);
  assert.deepEqual(mp.getHookEntries(), []);
});

test('resource escapes are excluded from both the listing and the active plugin', t => {
  const { source, outside, mp, add } = fixture(t);
  const { id } = add();
  manifest(source, 'demo');
  mp.setPluginEnabled(id, 'demo', true);
  put(path.join(outside, 'hooks.json'));
  put(path.join(outside, 'test.md'));
  put(path.join(outside, 'mcp.json'), '{"servers":[{"name":"bad"}]}');
  put(path.join(outside, 'SKILL.md'));
  for (const dir of ['hooks', 'commands', 'mcp', 'subagents']) {
    fs.symlinkSync(outside, path.join(source, dir), 'dir');
  }
  fs.mkdirSync(path.join(source, 'agents'));
  fs.symlinkSync(path.join(outside, 'test.md'), path.join(source, 'agents', 'test.md'));
  const skill = path.join(source, 'skills', 'entry');
  fs.mkdirSync(skill, { recursive: true });
  fs.symlinkSync(path.join(outside, 'SKILL.md'), path.join(skill, 'SKILL.md'));
  const [info] = mp.listPlugins();
  assert.equal(info.hasHooks, false);
  assert.equal(info.skillCount + info.commandCount + info.mcpServerCount, 0);
  assert.deepEqual(mp.getHookEntries(), []);
  assert.deepEqual(mp.getCommandDirs(), []);
  assert.deepEqual(mp.getSubagentDirs(), []);
  assert.deepEqual(mp.getMCPServerDefs(), []);
  assert.deepEqual(mp.getSkillExtraDirs(), []);
});

test('in-plugin links resolve to canonical files and valid channels stay available', t => {
  const { source, mp, add } = fixture(t);
  const { id } = add();
  const data = path.join(source, 'data');
  put(path.join(data, 'plugin.json'), '{"name":"demo"}');
  fs.symlinkSync(data, path.join(source, '.atomix-plugin'), 'dir');
  put(path.join(data, 'hooks.json'));
  fs.symlinkSync(data, path.join(source, 'hooks'), 'dir');
  put(path.join(data, 'mcp.json'), '{"local":{"command":"node"}}');
  fs.symlinkSync(path.join(data, 'mcp.json'), path.join(source, '.mcp.json'));
  put(path.join(source, 'commands', 'hello.md'));
  put(path.join(source, 'agents', 'demo.md'));
  put(path.join(data, 'SKILL.md'));
  fs.mkdirSync(path.join(source, 'skills'));
  fs.symlinkSync(data, path.join(source, 'skills', 'demo'), 'dir');
  mp.setPluginEnabled(id, 'demo', true);
  const [info] = mp.listPlugins();
  assert.equal(info.hasHooks, true);
  assert.equal(info.skillCount, 1);
  assert.equal(info.commandCount, 1);
  assert.equal(info.mcpServerCount, 1);
  assert.equal(mp.getHookEntries()[0].file, path.join(data, 'hooks.json'));
  assert.equal(mp.getMCPServerDefs()[0].name, 'mkt__demo__local');
  assert.equal(mp.getCommandDirs().length, 1);
  assert.equal(mp.getSubagentDirs().length, 1);
  assert.equal(mp.getSkillExtraDirs().length, 1);
});
