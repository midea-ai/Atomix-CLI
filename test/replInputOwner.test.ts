import test from 'node:test';
import assert from 'node:assert/strict';
import { ReplInputOwners, replLineRoute } from '../src/replInputOwner';

test('multi-question interaction restores the outer owner between asks, then returns to BTW', async () => {
  const owners = new ReplInputOwners();
  const closeBtw = owners.enter('btw');
  const closeInteraction = owners.enter('interaction');
  for (let question = 0; question < 3; question++) {
    const closeAsk = owners.enter(owners.current);
    await Promise.resolve();
    assert.equal(owners.current, 'interaction');
    closeAsk();
    assert.equal(owners.current, 'interaction');
  }
  closeInteraction();
  assert.equal(owners.current, 'btw');
  closeBtw();
  assert.equal(owners.current, 'main');
});

test('late and repeated ask cleanup cannot replace the current input owner', () => {
  const owners = new ReplInputOwners();
  const closeMain = owners.enter('main');
  const closeInteraction = owners.enter('interaction');
  closeMain();
  closeMain();
  assert.equal(owners.current, 'interaction');
  closeInteraction();
  assert.equal(owners.current, 'main');
});

test('BTW mode captures literal questions before main injection and pending branch buffering', () => {
  const base = { owner: 'btw' as const, prompting: false, branchReady: true, divergePending: true, btwMode: true };
  for (const text of ['follow-up', '!ls', '@file', '/resume', '/diverge', '/btw --close']) {
    assert.equal(replLineRoute({ ...base, text }), 'btw');
    assert.equal(replLineRoute({ ...base, text, owner: 'interaction', prompting: true }), 'interaction');
  }
});

test('unsolicited BTW commands bypass type-ahead only after initialization', () => {
  const base = { owner: 'main' as const, prompting: false, branchReady: true, divergePending: false };
  assert.equal(replLineRoute({ ...base, text: '/btw !ls' }), 'btw');
  assert.equal(replLineRoute({ ...base, text: '/btw --open id' }), 'btw');
  assert.equal(replLineRoute({ ...base, text: '/btwhatever' }), 'ordinary');
  assert.equal(replLineRoute({ ...base, text: '/btw question', branchReady: false }), 'ordinary');
});

test('permission answers outrank branch commands; pending ordinary and shell text stays held', () => {
  const base = { owner: 'main' as const, prompting: false, branchReady: true, divergePending: true };
  assert.equal(replLineRoute({ ...base, text: '/diverge --cancel' }), 'diverge');
  for (const text of ['permission answer', '/diverge --cancel', '!ls', '/resume']) {
    assert.equal(replLineRoute({ ...base, text, owner: 'interaction', prompting: true }), 'interaction');
  }
  for (const text of ['follow-up', '!ls', '/resume', '/divergent']) {
    assert.equal(replLineRoute({ ...base, text }), 'held');
  }
  assert.equal(replLineRoute({ ...base, text: '/diverge', branchReady: false, divergePending: false }), 'ordinary');
  assert.equal(replLineRoute({ ...base, text: 'follow-up', divergePending: false }), 'ordinary');
});
