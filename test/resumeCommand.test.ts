import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { resumeCommand, detectResumeShell } from '../src/resumeCommand';

test('POSIX recovery commands preserve exact arguments without executing substitutions', () => {
  const cwd = "/project with spaces/it's $HOME $(printf injected) `printf injected` & ;";
  const id = "full-session-id-'-$USER";
  const command = resumeCommand(cwd, id, 'posix')!;
  // Replace only the fixed executable with a shell function that reports argv.
  const output = execFileSync('/bin/sh', ['-c', `atomix() { printf '%s\\0' "$@"; }; ${command}`]);
  assert.deepEqual(output.toString().split('\0'), ['-C', cwd, '--resume', id, '']);
});

test('Windows quoting uses explicit shell rules and falls back on ambiguous cmd inputs', () => {
  assert.equal(resumeCommand("C:\\work space\\it's", 'full-id', 'powershell'), "atomix -C 'C:\\work space\\it''s' --resume 'full-id'");
  assert.equal(resumeCommand('C:\\work space', 'full-id', 'cmd'), 'atomix -C "C:\\work space" --resume "full-id"');
  for (const cwd of ['C:\\%USER%', 'C:\\wow!', 'C:\\a"b', 'C:\\', 'C:\\a&b']) {
    assert.equal(resumeCommand(cwd, 'full-id', 'cmd'), null);
  }
  assert.equal(detectResumeShell('win32', '/bin/bash'), 'unknown');
  assert.equal(detectResumeShell('darwin', '/bin/zsh'), 'posix');
  assert.equal(detectResumeShell('linux', '/bin/fish'), 'unknown');
});

test('unknown shells and control characters never produce copyable recovery commands', () => {
  assert.equal(resumeCommand('/workspace', 'full-id', 'unknown'), null);
  for (const shell of ['posix', 'powershell', 'cmd'] as const) {
    assert.equal(resumeCommand('/work\nspace', 'full-id', shell), null);
    assert.equal(resumeCommand('/workspace', 'id\x1b[2J', shell), null);
  }
});
