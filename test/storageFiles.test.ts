import { after, test } from 'node:test';
import * as assert from 'node:assert/strict';
import fs from 'node:fs';
import * as path from 'node:path';
import { tmpdir } from 'node:os';
import { Marketplace } from '../src/marketplace';
import { loadHarnessDoc } from '../src/harness';
import { readConfig, writeConfig } from '../src/appConfig';
import { readDisabledSkills } from '../src/skills';
import { readDisabledAgents } from '../src/agents';
import { appendStorageLog, readProtectedStorageFile, readStorageFile, writeStorageFile } from '../src/storageFiles';

const root = fs.mkdtempSync(path.join(tmpdir(), 'atomix-storage-'));
const previous = process.env.ATOMIX_ROOT;
process.env.ATOMIX_ROOT = root;
after(() => {
  if (previous === undefined) delete process.env.ATOMIX_ROOT;
  else process.env.ATOMIX_ROOT = previous;
  fs.rmSync(root, { recursive: true, force: true });
});

test('protected reads, writes and appends reject links while ordinary reads follow them', () => {
  const target = path.join(root, 'target');
  writeStorageFile(target, 'first');
  writeStorageFile(target, 'second');
  appendStorageLog(target, '!');
  assert.equal(readStorageFile(target), 'second!');
  if (process.platform !== 'win32') assert.equal(fs.statSync(target).mode & 0o077, 0);
  for (const kind of ['symbolic', 'hard']) {
    const file = path.join(root, kind);
    if (kind === 'symbolic') fs.symlinkSync(target, file);
    else fs.linkSync(target, file);
    assert.equal(readStorageFile(file), 'second!');
    assert.throws(() => readProtectedStorageFile(file), /without links/);
    assert.throws(() => writeStorageFile(file, 'changed'), /without links/);
    assert.throws(() => appendStorageLog(file, 'changed'), /without links/);
    assert.equal(fs.readFileSync(target, 'utf8'), 'second!');
  }
});

test('harness rejects linked YAML and linked definition directories', () => {
  const dir = path.join(root, 'harness', 'demo');
  fs.mkdirSync(dir, { recursive: true });
  fs.symlinkSync(path.join(root, 'target'), path.join(dir, 'harness.yaml'));
  assert.throws(() => loadHarnessDoc('demo'), /without links/);
  fs.symlinkSync(dir, path.join(root, 'harness', 'alias'), 'dir');
  assert.throws(() => loadHarnessDoc('alias'), /without symlinks/);
});

test('marketplace refuses redirected sync and leaves unrelated files intact on removal', async () => {
  const outside = path.join(root, 'unrelated');
  const marker = path.join(outside, 'marker');
  writeStorageFile(marker, 'keep');
  for (const id of ['../unrelated', 'redirected', 'linked']) {
    const localPath = id === 'linked' ? path.join(root, 'marketplace', id) : outside;
    if (id === 'linked') {
      fs.mkdirSync(path.dirname(localPath), { recursive: true });
      fs.symlinkSync(outside, localPath, 'dir');
    }
    const source = { id, localPath, type: 'git', name: id, url: outside };
    writeStorageFile(path.join(root, 'marketplace.json'), JSON.stringify({ sources: [source] }));
    const mp = new Marketplace();
    const [item] = mp.getSources();
    await assert.rejects(mp.syncSource(item), /Invalid git source id|Unexpected git clone path|without symlinks/);
    assert.ok(mp.removeSource(item));
    assert.equal(fs.readFileSync(marker, 'utf8'), 'keep');
  }
});

test('marketplace preserves nonempty directories during sync and rejects option-like branches', async () => {
  const mp = new Marketplace();
  const item = mp.addSource({ name: 'demo', type: 'git', url: path.join(root, 'missing') });
  const marker = path.join(item.localPath, 'marker');
  writeStorageFile(marker, 'keep');
  await assert.rejects(mp.syncSource(item));
  assert.equal(readStorageFile(marker), 'keep');
  const bad = mp.addSource({ name: 'bad', type: 'git', url: root, branch: '--help' });
  await assert.rejects(mp.syncSource(bad), /Invalid git branch/);
});

test('storage confines operations to the selected root, including when that root is an alias', () => {
  const project = path.join(root, 'project');
  const alias = path.join(root, 'project-alias');
  fs.mkdirSync(project);
  fs.symlinkSync(project, alias, 'dir');
  const state = path.join(alias, '.atomix', 'state.json');
  writeStorageFile(state, 'ok', alias);
  assert.equal(readProtectedStorageFile(state, alias), 'ok');
  const sibling = path.join(root, 'project-backup', 'state.json');
  assert.throws(() => readProtectedStorageFile(sibling, project), /Outside storage root/);
  assert.throws(() => writeStorageFile(sibling, 'bad', project), /Outside storage root/);
  assert.throws(() => appendStorageLog(sibling, 'bad', project), /Outside storage root/);
  assert.equal(fs.existsSync(path.dirname(sibling)), false);
});

test('storage rejects intermediate links before creating any descendant', () => {
  const other = path.join(root, 'other');
  fs.mkdirSync(other);
  const link = path.join(root, 'redirect');
  fs.symlinkSync(other, link, 'dir');
  const file = path.join(link, 'nested', 'data');
  assert.throws(() => readProtectedStorageFile(file), /without symlinks/);
  assert.throws(() => writeStorageFile(file, 'changed'), /without symlinks/);
  assert.throws(() => appendStorageLog(file, 'changed'), /without symlinks/);
  assert.deepEqual(fs.readdirSync(other), []);
});

test('storage rechecks link count on the descriptor before reading or appending', t => {
  const open = fs.openSync;
  const file = path.join(root, 'race');
  const canonical = path.join(fs.realpathSync(root), 'race');
  const link = path.join(root, 'race-link');
  fs.writeFileSync(file, 'initial');
  t.mock.method(fs, 'openSync', (...args: Parameters<typeof open>) => {
    const fd = open(...args);
    if (args[0] === canonical) fs.linkSync(file, link);
    return fd;
  });
  assert.throws(() => readProtectedStorageFile(file), /without links/);
  fs.unlinkSync(link);
  assert.throws(() => appendStorageLog(file, 'bad'), /without links/);
  t.mock.restoreAll();
  assert.equal(fs.readFileSync(file, 'utf8'), 'initial');
});

test('failed replacement preserves the original and cleans up its temporary file', t => {
  const dir = path.join(root, 'failed');
  const file = path.join(dir, 'config.json');
  writeStorageFile(file, 'initial');
  t.mock.method(fs, 'renameSync', () => { throw new Error('rename failed'); });
  assert.throws(() => writeStorageFile(file, 'bad'), /rename failed/);
  assert.equal(readStorageFile(file), 'initial');
  assert.deepEqual(fs.readdirSync(dir), ['config.json']);
});

test('cleanup leaves a substituted temporary entry untouched', t => {
  const dir = path.join(root, 'substitution');
  const file = path.join(dir, 'config.json');
  writeStorageFile(file, 'initial');
  t.mock.method(fs, 'renameSync', (temp: string) => {
    fs.unlinkSync(temp);
    fs.linkSync(file, temp);
    throw new Error('replacement interrupted');
  });
  assert.throws(() => writeStorageFile(file, 'bad'), /replacement interrupted/);
  const remaining = fs.readdirSync(dir).find(name => name.endsWith('.tmp'));
  assert.ok(remaining);
  assert.equal(fs.readFileSync(path.join(dir, remaining), 'utf8'), 'initial');
});

test('a replaced parent stops the write before rename or cleanup in the new directory', t => {
  const dir = path.join(root, 'moving');
  const moved = path.join(root, 'moved');
  const file = path.join(dir, 'config.json');
  writeStorageFile(file, 'original');
  const close = fs.closeSync;
  t.mock.method(fs, 'closeSync', (fd: number) => {
    close(fd);
    fs.renameSync(dir, moved);
    fs.mkdirSync(dir);
  }, { times: 1 });
  assert.throws(() => writeStorageFile(file, 'bad'), /Storage directory changed/);
  assert.deepEqual(fs.readdirSync(dir), []);
  assert.equal(readStorageFile(path.join(moved, 'config.json')), 'original');
});

test('ordinary reads accept relative paths and linked preference files outside the storage root', t => {
  const shared = fs.mkdtempSync(path.join(tmpdir(), 'atomix-prefs-'));
  t.after(() => fs.rmSync(shared, { recursive: true, force: true }));
  const prefs = path.join(shared, 'disabled.json');
  const data = JSON.stringify({ disabled: ['demo'] });
  fs.writeFileSync(prefs, data);
  assert.equal(readStorageFile(path.relative(process.cwd(), prefs)), data);
  assert.throws(() => readProtectedStorageFile(prefs), /Outside storage root/);
  for (const name of ['disabled-agents.json', 'disabled-skills.json']) {
    fs.symlinkSync(prefs, path.join(root, name));
  }
  assert.ok(readDisabledAgents().has('demo'));
  assert.ok(readDisabledSkills().has('demo'));
  assert.throws(() => readStorageFile(shared), /regular file|EISDIR/);
});

test('linked config supplies UI preferences but cannot launch programs or receive writes', () => {
  const prefs = path.join(root, 'dotfile');
  const data = JSON.stringify({ locale: 'en-US', theme: 'dark', modal: { programs: [{ name: 'demo', command: ['demo'] }] } });
  fs.writeFileSync(prefs, data);
  fs.symlinkSync(prefs, path.join(root, 'config.json'));
  const config = readConfig();
  assert.equal(config.locale, 'en-US');
  assert.equal(config.theme, 'dark');
  assert.equal(config.modal, undefined);
  assert.throws(() => writeConfig({ locale: 'zh-CN' }), /without links/);
  assert.equal(fs.readFileSync(prefs, 'utf8'), data);
});
