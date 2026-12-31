import test from 'node:test';
import assert from 'node:assert/strict';
import type { AtomixCore, CheckpointRef } from 'atomix-core';
import { pickDivergeCheckpoint, type CheckpointChoice } from '../src/checkpointPicker';
import { tFor } from '../src/errText';

function fixture() {
  let sessionId = 'parent';
  const kinds: CheckpointRef['kind'][] = ['restored', 'user_committed', 'tools_settled', 'assistant_completed', 'user_committed', 'tools_settled', 'assistant_completed', 'restored'];
  const points = kinds.map((kind, index): CheckpointRef => ({
    sessionId, checkpointId: 'point-' + index, historyRevision: index + 1, createdAt: index * 1000,
    lastMessageUuid: null, kind, continuation: kind === 'user_committed' || kind === 'tools_settled' ? 'awaiting_model' : 'awaiting_user',
  }));
  const reads: string[] = [];
  const core = {
    getCurrentSessionId: () => sessionId,
    listCheckpoints: () => [...points].reverse(),
    readCheckpoint: (id: string) => {
      reads.push(id);
      return { ...points.find(point => point.checkpointId === id), messages: [
        { type: 'user', message: { content: id === 'point-0' ? 'old history' : id === 'point-1' ? 'first\nquestion' : 'second question' } },
        { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'read', content: 'must not be a user summary' }] } },
      ] };
    },
  } as unknown as Pick<AtomixCore, 'listCheckpoints' | 'readCheckpoint' | 'getCurrentSessionId'>;
  return { core, points, reads, switchSession: () => { sessionId = 'child'; } };
}

test('picker groups persisted turns, defaults to completed reply and exposes exact tool boundaries', async () => {
  const h = fixture();
  const menus: CheckpointChoice[][] = [];
  const picked = await pickDivergeCheckpoint(h.core, async (_title, choices) => {
    menus.push(choices);
    return menus.length === 1 ? choices[0].value : 'point-5';
  }, tFor('en-US'));
  assert.equal(picked, 'point-5');
  assert.deepEqual(h.reads, ['point-0', 'point-1', 'point-4']);
  assert.match(menus[0][0].label, /Saved turn 2.*second question/);
  assert.match(menus[0][1].label, /first question/);
  assert.match(menus[0][2].label, /History start/);
  assert.equal(menus[1][0].value, 'point-6');
  assert.match(menus[1].find(item => item.value === 'point-5')!.hint!, /Continue model/);
  assert.match(menus[1][0].hint!, /Wait for user/);
  assert.ok(!JSON.stringify(menus).includes('must not be a user summary'));
});

test('back and cancellation do not select an implicit position; unknown selection is rejected', async () => {
  const h = fixture();
  let calls = 0;
  assert.equal(await pickDivergeCheckpoint(h.core, async () => ['0', 'back', ''][calls++], tFor('zh-CN')), undefined);
  assert.equal(calls, 3);
  calls = 0;
  assert.equal(await pickDivergeCheckpoint(h.core, async () => calls++ === 0 ? '1' : 'invented-id'), undefined);
});

test('session changes while the picker is open fail before a checkpoint is returned', async () => {
  const h = fixture();
  await assert.rejects(pickDivergeCheckpoint(h.core, async () => {
    h.switchSession();
    return '1';
  }), /session changed/);
});

test('empty histories offer cancellation and do not fabricate a recoverable turn', async () => {
  const h = fixture();
  h.points.length = 0;
  assert.equal(await pickDivergeCheckpoint(h.core, async (_title, choices) => {
    assert.equal(choices.length, 1);
    assert.equal(choices[0].value, '');
    return '';
  }), undefined);
  assert.equal(h.reads.length, 0);
});

test('known unrecoverable checkpoints are never offered as selectable positions', async () => {
  const h = fixture();
  h.points.forEach(point => { point.recoverable = false; });
  assert.equal(await pickDivergeCheckpoint(h.core, async (_title, choices) => {
    assert.deepEqual(choices.map(choice => choice.value), ['']);
    return '';
  }), undefined);
  assert.equal(h.reads.length, 0);
});
