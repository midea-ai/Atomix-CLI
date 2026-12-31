import test from 'node:test';
import assert from 'node:assert/strict';
import { unsupportedInteractiveCommand } from '../src/interactiveCommand';
import { runPrint } from '../src/oneshot';

test('interactive command guard matches complete command names only', () => {
  for (const text of ['/btw', '/diverge --at checkpoint', '\n /btw question']) {
    assert.match(unsupportedInteractiveCommand(text)!, /requires an interactive/);
  }
  for (const text of ['Explain /btw', '/btwhatever', '/divergent', '`/btw`', '/other']) {
    assert.equal(unsupportedInteractiveCommand(text), null);
  }
});

test('print rejects interactive commands before session initialization in every output format', async () => {
  const stdout = process.stdout.write;
  const stderr = process.stderr.write;
  try {
    for (const outputFormat of ['text', 'json', 'stream-json'] as const) {
      for (const prompt of ['/btw question', '/diverge']) {
        let out = '', error = '';
        process.stdout.write = ((chunk: string) => { out += chunk; return true; }) as typeof stdout;
        process.stderr.write = ((chunk: string) => { error += chunk; return true; }) as typeof stderr;
        assert.equal(await runPrint(prompt, '/does-not-exist/atomix-command-test', { outputFormat }), 1);
        if (outputFormat === 'text') {
          assert.equal(out, '');
          assert.match(error, /requires an interactive/);
        } else {
          const records = out.trim().split('\n').map(line => JSON.parse(line));
          assert.equal(records.length, 1);
          assert.equal(records[0].type, 'result');
          assert.equal(records[0].ok, false);
          assert.equal(records[0].error.type, 'unsupported_command');
        }
      }
    }
  } finally {
    process.stdout.write = stdout;
    process.stderr.write = stderr;
  }
});
