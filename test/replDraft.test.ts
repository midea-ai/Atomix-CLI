import test from 'node:test';
import assert from 'node:assert/strict';
import * as readline from 'node:readline';
import { PassThrough } from 'node:stream';
import { questionWithPaste, captureReplDraft, restoreReplDraft } from '../src/replDraft';
import { splitBangInput } from '../src/shellRun';
import { replCompletion } from '../src/replCompletion';

test('real readline restores side draft and Unicode cursor across streamed output and repeated questions', t => {
  const input = new PassThrough();
  const output = new PassThrough();
  Object.assign(output, { columns: 40, rows: 20 });
  output.resume();
  const rl = readline.createInterface({ input, output, terminal: true });
  t.after(() => { rl.close(); input.destroy(); output.destroy(); });
  let submits = 0;
  const first = new AbortController();
  rl.question('[BTW] > ', { signal: first.signal }, () => { submits++; });
  rl.write('中文😀tail');
  for (let i = 0; i < 4; i++) rl.write(null, { name: 'left' });
  const draft = captureReplDraft(rl);
  assert.deepEqual(draft, { value: '中文😀tail', cursor: 3 });
  first.abort();
  output.write('\n[BTW] streamed answer\n');
  const second = new AbortController();
  rl.question('[BTW] > ', { signal: second.signal }, () => { submits++; });
  restoreReplDraft(rl, draft);
  assert.deepEqual(captureReplDraft(rl), draft);
  rl.write('追加');
  assert.equal(rl.line, '中文😀追加tail');
  const edited = captureReplDraft(rl);
  second.abort();
  rl.question('[BTW] > ', answer => { assert.equal(answer, edited.value); submits++; });
  restoreReplDraft(rl, edited);
  rl.write(null, { name: 'return' });
  assert.equal(submits, 1, 'aborted questions must not consume the next submitted answer');
});

test('BTW and permission completion never expand workspace references or main commands', () => {
  let pathReads = 0;
  const paths = () => { pathReads++; return ['src/file.ts']; };
  for (const owner of ['btw', 'interaction'] as const) {
    assert.deepEqual(replCompletion('@src/', owner, ['/btw', '/resume'], paths), [[], '@src/']);
    assert.deepEqual(replCompletion('/r', owner, ['/btw', '/resume'], paths), [[], '/r']);
  }
  assert.equal(pathReads, 0);
  assert.deepEqual(replCompletion('/b', 'btw', ['/btw', '/bashes'], paths), [[], '/b']);
  assert.deepEqual(replCompletion('/btw @src/', 'btw', [], paths), [[], '/btw @src/']);
  assert.deepEqual(replCompletion('@src/', 'main', [], paths), [['@src/file.ts'], '@src/']);
  assert.equal(pathReads, 1);
});

test('readline keeps split bracketed pastes together until a separate Enter', t => {
  const input = new PassThrough();
  const output = new PassThrough();
  output.resume();
  const rl = readline.createInterface({ input, output, terminal: true });
  t.after(() => { rl.close(); input.destroy(); output.destroy(); });
  let pasting = false;
  input.on('keypress', (_, key) => {
    if (key.name === 'paste-start') pasting = true;
    if (key.name === 'paste-end') pasting = false;
  });
  const answers: string[] = [];
  const ask = () => questionWithPaste(rl, '> ', new AbortController().signal, () => pasting, line => answers.push(line));
  ask();
  input.write('\x1b[20');
  input.write('0~描述\r\n!one\n');
  input.write('！two\x1b[201~');
  assert.deepEqual(answers, []);
  input.write('\r');
  assert.deepEqual(answers, ['描述\n!one\n！two']);
  assert.equal(splitBangInput(answers[0]), null);
  ask();
  input.write('\x1b[200~！first\r!later\x1b[201~\r');
  assert.deepEqual(splitBangInput(answers[1]), { command: 'first', draft: '!later' });
  ask();
  input.write('!next\r');
  assert.deepEqual(splitBangInput(answers[2]), { command: 'next', draft: '' });
});
