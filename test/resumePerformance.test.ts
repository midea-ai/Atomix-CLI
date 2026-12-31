import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getProjectHistoryDir } from 'atomix-core';
import { findSession, listSessions, loadReplay } from '../src/resume';
import { validateSessionId } from '../src/sessionId';

test('target lookup and replay never read unrelated histories; replay preserves text/order/limits', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atomix-resume-io-'));
  const previous = process.env.ATOMIX_ROOT;
  process.env.ATOMIX_ROOT = root;
  try {
    const cwd = path.join(root, 'project');
    const dir = getProjectHistoryDir(cwd);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, '2025-01-01_target.json');
    const messages = [
      { type: 'user', message: { content: '<system-reminder>hidden</system-reminder>' } },
      { type: 'user', message: { content: [{ type: 'text', text: '<system-reminder>hidden' }, { type: 'text', text: 'first' }] } },
      { type: 'assistant', message: { content: 'answer' } },
      { type: 'user', message: { content: 'last' } },
      { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read' }] } },
    ];
    fs.writeFileSync(file, JSON.stringify({ messages }));
    fs.writeFileSync(path.join(dir, '2026-01-01_other.json'), JSON.stringify({ messages }));
    const expectedEntry = listSessions(cwd).find(e => e.sessionId === 'target');
    const read = fs.readFileSync;
    const reads: string[] = [];
    const spy = t.mock.method(fs, 'readFileSync', (...args: any[]) => {
      const name = String(args[0]);
      if (name.startsWith(dir)) {
        reads.push(name);
        assert.equal(name, file, 'must only open target history');
      }
      return (read as any)(...args);
    });
    assert.deepEqual(findSession(cwd, 'target'), expectedEntry);
    assert.equal(reads.length, 1);
    reads.length = 0;
    assert.deepEqual(loadReplay(cwd, 'target', 2), [{ role: 'assistant', text: 'answer' }, { role: 'user', text: 'last' }]);
    assert.equal(reads.length, 1);
    assert.equal(loadReplay(cwd, 'target', 0).length, 3);
    assert.equal(loadReplay(cwd, 'target', -1).length, 2);
    reads.length = 0;
    for (const id of ['missing', '../target', '/target', 'x/../../target']) {
      assert.equal(findSession(cwd, id), undefined);
      assert.deepEqual(loadReplay(cwd, id), []);
    }
    assert.equal(reads.length, 0);
    spy.mock.restore();
  } finally {
    if (previous === undefined) delete process.env.ATOMIX_ROOT;
    else process.env.ATOMIX_ROOT = previous;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('resume lookup and replay share API ID rules, including dotted IDs and path rejection', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atomix-resume-ids-'));
  const previous = process.env.ATOMIX_ROOT;
  process.env.ATOMIX_ROOT = root;
  try {
    const cwd = path.join(root, 'project');
    const dir = getProjectHistoryDir(cwd);
    fs.mkdirSync(dir, { recursive: true });
    const valid = ['release.v1', 'a.b_c-1', '.legacy', 'a..b', 'A'.repeat(128)];
    for (const id of valid) {
      assert.doesNotThrow(() => validateSessionId(id));
      fs.writeFileSync(path.join(dir, `2025-01-01_${id}.json`), JSON.stringify({
        messages: [{ type: 'user', message: { content: id } }],
      }));
    }
    const entries = listSessions(cwd);
    for (const id of valid) {
      const picked = entries.find(entry => entry.sessionId === id);
      assert.ok(picked, 'session must be available in the picker');
      assert.deepEqual(findSession(cwd, id), picked, 'explicit ID lookup must agree with picker');
      assert.deepEqual(loadReplay(cwd, picked.sessionId), [{ role: 'user', text: id }]);
    }
    // Reject invalid IDs before any filesystem access, even when a matching filename exists.
    for (const id of ['.', '..', 'A'.repeat(129)]) {
      fs.writeFileSync(path.join(dir, `2025-01-01_${id}.json`), '{"messages":[]}');
    }
    const scan = t.mock.method(fs, 'readdirSync', () => { throw new Error('invalid ID must not scan history'); });
    for (const id of ['', '.', '..', '../release.v1', 'a/b', 'a\\b', '/release.v1', 'a b', 'a\nb', 'a:b', '中文', 'A'.repeat(129)]) {
      assert.throws(() => validateSessionId(id), /invalid session id/);
      assert.equal(findSession(cwd, id), undefined);
      assert.deepEqual(loadReplay(cwd, id), []);
    }
    assert.equal(scan.mock.callCount(), 0);
    scan.mock.restore();
  } finally {
    if (previous === undefined) delete process.env.ATOMIX_ROOT;
    else process.env.ATOMIX_ROOT = previous;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
