import test from 'node:test';
import assert from 'node:assert/strict';
import type { BtwEvent } from 'atomix-core';
import { ReplBtwStream, type BtwReplOutput } from '../src/replBtwStream';

const scope = { sessionId: 'parent', threadId: 'thread', requestId: 'request', generation: 1 };
const chunk = (content: string): BtwEvent => ({ ...scope, type: 'btw:chunk', chunk: { type: 'text', content, delta: content } });
const answer = (text: string): BtwEvent => ({ ...scope, type: 'btw:message', message: {
  type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] },
} } as BtwEvent);

function fixture(t: any) {
  const output: BtwReplOutput[] = [];
  let permission = false;
  const stream = new ReplBtwStream(items => output.push(...items), () => !permission);
  stream.bind('parent');
  t.after(() => stream.dispose());
  return { stream, output, setPermission(value: boolean) { permission = value; } };
}

test('REPL BTW emits incremental text, final-only answers, and no duplicate final body', t => {
  const h = fixture(t);
  h.stream.event(chunk('first')); h.stream.flush();
  h.stream.event(chunk('first second')); h.stream.flush();
  h.stream.event(answer('first second')); h.stream.flush();
  h.stream.event(answer('another model step')); h.stream.flush();
  h.stream.event({ ...scope, type: 'btw:ended', status: 'completed' }); h.stream.flush();
  assert.deepEqual(h.output.map(item => item.text), ['first', ' second', 'another model step', 'completed']);
});

test('permission prompts defer the whole stream including final status until released', t => {
  const h = fixture(t);
  h.setPermission(true);
  h.stream.event(chunk('pending')); h.stream.flush();
  h.stream.error(scope.threadId, 'deferred error');
  h.stream.event(answer('pending complete'));
  h.stream.event({ ...scope, type: 'btw:ended', status: 'completed' }); h.stream.flush();
  assert.equal(h.output.length, 0);
  h.setPermission(false); h.stream.flush();
  assert.deepEqual(h.output.map(item => item.text), ['deferred error', 'pending complete', 'completed']);
});

test('retry invalidates partial text, thinking is hidden, cancelled and stale scopes stop writing', t => {
  const h = fixture(t);
  h.stream.event(chunk('old')); h.stream.flush();
  h.stream.event({ ...scope, type: 'btw:chunk', chunk: { type: 'reset', attempt: 2 } });
  h.stream.event({ ...scope, type: 'btw:chunk', chunk: { type: 'thinking', content: 'secret', delta: 'secret' } });
  h.stream.event({ ...chunk('wrong generation'), generation: 2 });
  h.stream.event(chunk('replacement')); h.stream.flush();
  h.stream.event({ ...scope, type: 'btw:ended', status: 'cancelled' }); h.stream.flush();
  h.stream.event(chunk('late')); h.stream.flush();
  assert.deepEqual(h.output.map(item => [item.kind, item.text]), [
    ['text', 'old'], ['reset', ''], ['text', 'replacement'], ['ended', 'cancelled'],
  ]);
  h.stream.bind('child');
  h.stream.event(chunk('old session')); h.stream.flush();
  assert.equal(h.output.length, 4);
});

test('session switch discards permission-deferred output before the next prompt', t => {
  const h = fixture(t);
  h.setPermission(true);
  h.stream.event(answer('parent only'));
  h.stream.bind('child');
  h.setPermission(false); h.stream.flush();
  assert.deepEqual(h.output, []);
});
