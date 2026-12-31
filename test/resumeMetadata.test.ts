import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { getProjectHistoryDir } from 'atomix-core';
import { listSessions, loadReplay, sessionDescription } from '../src/resume';
import { t } from '../src/i18n';

test('resume sorts by activity without inventing legacy creation time; reads branch lineage', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atomix-resume-metadata-'));
  const previous = process.env.ATOMIX_ROOT;
  process.env.ATOMIX_ROOT = root;
  try {
    const cwd = path.join(root, 'project');
    const dir = getProjectHistoryDir(cwd);
    fs.mkdirSync(dir, { recursive: true });
    const messages = [{ type: 'user', message: { content: 'first question' } }];
    const write = (id: string, metadata?: unknown) => {
      const file = path.join(dir, `2026-01-01_${id}.json`);
      fs.writeFileSync(file, JSON.stringify({ messages, metadata }));
      fs.utimesSync(file, new Date(3000), new Date(3000));
    };
    write('legacy');
    write('branch', { schemaVersion: 1, sessionId: 'branch', createdAt: 1000, updatedAt: 2000, parentSessionId: 'legacy', forkCheckpointId: 'checkpoint' });
    write('mismatch', { schemaVersion: 1, sessionId: 'other', createdAt: 1000, updatedAt: 9000 });
    write('invalid-time', { schemaVersion: 1, sessionId: 'invalid-time', createdAt: 1e30 });
    const emptyFile = path.join(dir, '2026-01-01_unused.json');
    fs.writeFileSync(emptyFile, JSON.stringify({ messages: [], todos: [], metadata: { schemaVersion: 1, sessionId: 'unused' } }));
    fs.writeFileSync(path.join(dir, '2026-01-01_side-only.json'), JSON.stringify({ messages: [], todos: [] }));
    const btwDir = path.join(dir, 'session-data', 'side-only', 'btw');
    fs.mkdirSync(btwDir, { recursive: true });
    fs.writeFileSync(path.join(btwDir, 'f434a0af-5754-4e0e-9eef-d462602a057d.json'), JSON.stringify({ messages: [], requests: [{ question: 'hi' }] }));
    fs.writeFileSync(path.join(dir, '2026-01-01_todos-only.json'), JSON.stringify({ messages: [], todos: [{ content: 'pending task' }] }));
    fs.writeFileSync(path.join(dir, '2026-01-01_empty-branch.json'), JSON.stringify({ messages: [], metadata: {
      schemaVersion: 1, sessionId: 'empty-branch', parentSessionId: 'legacy',
    } }));
    for (const [id, subdir] of [['empty-btw', 'btw'], ['checkpoint-only', 'checkpoints']]) {
      fs.writeFileSync(path.join(dir, `2026-01-01_${id}.json`), JSON.stringify({ messages: [], todos: [] }));
      fs.mkdirSync(path.join(dir, 'session-data', id, subdir), { recursive: true });
    }
    const entries = listSessions(cwd);
    assert.ok(!entries.some(e => ['unused', 'empty-btw', 'checkpoint-only'].includes(e.sessionId)), 'unused startup records should not appear in resume');
    for (const id of ['side-only', 'todos-only', 'empty-branch']) assert.ok(entries.some(e => e.sessionId === id), id);
    assert.ok(fs.existsSync(emptyFile), 'filtering must not delete history');
    const branch = entries.find(e => e.sessionId === 'branch')!;
    assert.equal(entries.at(-1)!.sessionId, 'branch');
    assert.equal(branch.createdAt, 1000);
    assert.equal(branch.parentSessionId, 'legacy');
    assert.equal(branch.forkCheckpointId, 'checkpoint');
    assert.equal(entries.find(e => e.sessionId === 'legacy')!.createdAt, undefined);
    assert.equal(entries.find(e => e.sessionId === 'mismatch')!.createdAt, undefined);
    assert.equal(entries.find(e => e.sessionId === 'invalid-time')!.createdAt, undefined);
    const legacy = sessionDescription(entries.find(e => e.sessionId === 'legacy')!);
    assert.ok(legacy.label.includes(t('cli.resume.unknown')));
    assert.ok(!legacy.label.includes('2026-01-01'));
    const description = sessionDescription(branch);
    assert.ok(description.label.includes(new Date(1000).toISOString()));
    assert.ok(description.hint.includes(t('cli.resume.parent', { id: 'legacy' })));
    assert.ok(description.hint.includes(t('cli.resume.checkpoint', { id: 'checkpoint' })));
    assert.ok(sessionDescription(branch, true).hint.includes('checkpoi…'));
    assert.deepEqual(loadReplay(cwd, 'branch'), [{ role: 'user', text: 'first question' }]);
  } finally {
    if (previous === undefined) delete process.env.ATOMIX_ROOT;
    else process.env.ATOMIX_ROOT = previous;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
