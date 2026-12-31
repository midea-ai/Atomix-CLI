/** 权限模式前端元数据：循环顺序 / 参数解析 / 说明文本（node:test，经 tsx --test 运行） */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  DEFAULT_PERMISSION_MODE,
  PERMISSION_MODE_ORDER,
  nextPermissionMode,
  parsePermissionMode,
  permissionModeMeta,
  describePermissionModes,
} from '../src/permissionMode';

test('默认 step-by-step，Shift+Tab 按 step → action → free 循环', () => {
  assert.equal(DEFAULT_PERMISSION_MODE, 'step-by-step');
  assert.deepEqual([...PERMISSION_MODE_ORDER], ['step-by-step', 'action-check', 'free-style']);
  assert.equal(nextPermissionMode('step-by-step'), 'action-check');
  assert.equal(nextPermissionMode('action-check'), 'free-style');
  assert.equal(nextPermissionMode('free-style'), 'step-by-step');
  // 未知值（类型外）从头开始
  assert.equal(nextPermissionMode('bogus' as never), 'step-by-step');
});

test('/permissions 参数解析：全名 / 无连字符 / 前缀 / 缩写；未知返回 null', () => {
  assert.equal(parsePermissionMode('free-style'), 'free-style');
  assert.equal(parsePermissionMode('freestyle'), 'free-style');
  assert.equal(parsePermissionMode('Free Style'), 'free-style');
  assert.equal(parsePermissionMode('free'), 'free-style');
  assert.equal(parsePermissionMode('f'), 'free-style');
  assert.equal(parsePermissionMode('action'), 'action-check');
  assert.equal(parsePermissionMode('ac'), 'action-check');
  assert.equal(parsePermissionMode('step'), 'step-by-step');
  assert.equal(parsePermissionMode('sbs'), 'step-by-step');
  assert.equal(parsePermissionMode('on'), null);
  assert.equal(parsePermissionMode(''), null);
  assert.equal(parsePermissionMode(undefined), null);
});

test('元数据与说明文本', () => {
  assert.equal(permissionModeMeta('step-by-step').tone, 'muted');
  assert.equal(permissionModeMeta('action-check').tone, 'accent');
  assert.equal(permissionModeMeta('free-style').tone, 'warning');
  const text = describePermissionModes('action-check');
  assert.match(text, /当前权限模式：action check/);
  assert.match(text, /● action-check/);
  assert.match(text, /○ free-style/);
});
