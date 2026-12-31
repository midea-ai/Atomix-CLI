/**
 * fileCompletion 纯逻辑测试（node:test，经 tsx --test 运行）。
 * 文件系统场景在 mkdtemp 固定夹具上验证；~/ 场景通过 HOME 环境变量指向夹具
 * （POSIX 下 os.homedir() 优先读 HOME）。
 */
import { test, before, after } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { completeFilePaths, findAtToken } from '../src/fileCompletion';

let cwd: string;
let savedHome: string | undefined;

before(() => {
  cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'atomix-fc-'));
  // 夹具布局：
  //   readme.md  repl.ts  "foo bar.txt"  .hidden
  //   src/{app.ts,util.ts}  src/sub/deep.ts
  //   link-dir -> src（指向目录的符号链接）  link-dead -> 不存在
  fs.writeFileSync(path.join(cwd, 'readme.md'), '');
  fs.writeFileSync(path.join(cwd, 'repl.ts'), '');
  fs.writeFileSync(path.join(cwd, 'foo bar.txt'), '');
  fs.writeFileSync(path.join(cwd, '.hidden'), '');
  fs.mkdirSync(path.join(cwd, 'src', 'sub'), { recursive: true });
  fs.writeFileSync(path.join(cwd, 'src', 'app.ts'), '');
  fs.writeFileSync(path.join(cwd, 'src', 'util.ts'), '');
  fs.writeFileSync(path.join(cwd, 'src', 'sub', 'deep.ts'), '');
  fs.symlinkSync(path.join(cwd, 'src'), path.join(cwd, 'link-dir'));
  fs.symlinkSync(path.join(cwd, 'no-such-target'), path.join(cwd, 'link-dead'));
  savedHome = process.env.HOME;
  process.env.HOME = cwd; // ~/ 场景：os.homedir() 指向夹具
});

after(() => {
  if (savedHome === undefined) delete process.env.HOME;
  else process.env.HOME = savedHome;
  fs.rmSync(cwd, { recursive: true, force: true });
});

const inserts = (prefix: string) => completeFilePaths(prefix, cwd).map((c) => c.insert);

test('空前缀列出 cwd：目录优先、字典序、目录带尾 /', () => {
  assert.deepEqual(inserts(''), ['link-dir/', 'src/', 'link-dead', 'readme.md', 'repl.ts']);
});

test('基名前缀过滤', () => {
  assert.deepEqual(inserts('re'), ['readme.md', 'repl.ts']);
});

test('相对路径目录部分下钻，insert 保留目录前缀', () => {
  assert.deepEqual(inserts('src/'), ['sub/', 'app.ts', 'util.ts'].map((n) => 'src/' + n));
  assert.deepEqual(inserts('src/sub/de'), ['src/sub/deep.ts']);
});

test('绝对路径前缀，insert 保留绝对写法', () => {
  assert.deepEqual(inserts(path.join(cwd, 'src') + '/u'), [path.join(cwd, 'src', 'util.ts')]);
});

test('~/ 展开为绝对路径写回（core 普通引用不认 ~）', () => {
  assert.deepEqual(inserts('~/re'), [path.join(cwd, 'readme.md'), path.join(cwd, 'repl.ts')]);
  for (const c of completeFilePaths('~/', cwd)) assert.ok(path.isAbsolute(c.insert));
});

test('隐藏文件仅在基名以 . 起头时列出', () => {
  assert.ok(!inserts('').includes('.hidden'));
  assert.deepEqual(inserts('.hid'), ['.hidden']);
});

test('含空白的文件名不给候选（core 引用正则到空白即止）', () => {
  assert.deepEqual(inserts('foo'), []);
});

test('符号链接：指向目录的算目录（尾 /），悬空的算文件', () => {
  const cands = completeFilePaths('link', cwd);
  assert.deepEqual(cands, [
    { insert: 'link-dir/', isDir: true },
    { insert: 'link-dead', isDir: false },
  ]);
});

test('目录不存在/无权限返回空', () => {
  assert.deepEqual(completeFilePaths('nope/x', cwd), []);
});

const tok = (s: string, cursor: number) => findAtToken([...s], cursor);

test('findAtToken：行首 @ 与空白后 @', () => {
  assert.deepEqual(tok('@src', 4), { start: 0, end: 4, prefix: 'src' });
  assert.deepEqual(tok('看 @src/re 文件', 9), { start: 2, end: 9, prefix: 'src/re' });
});

test('findAtToken：光标在 token 中间，prefix 只取到光标、end 到 token 尾', () => {
  assert.deepEqual(tok('@src/repl', 5), { start: 0, end: 9, prefix: 'src/' });
});

test('findAtToken：词中 @（email）与光标在 @ 前不触发', () => {
  assert.equal(tok('a@b', 3), null);
  assert.equal(tok('@src', 0), null);
});

test('findAtToken：单独 @ 给空 prefix（列 cwd）', () => {
  assert.deepEqual(tok('@', 1), { start: 0, end: 1, prefix: '' });
});
