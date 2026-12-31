import fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { getAtomixRoot } from './paths';

export function checkedDirectory(dir: string): string {
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) throw new Error(`Expected directory without symlinks: ${dir}`);
  return dir;
}

function checkFile(file: string, stat = fs.lstatSync(file, { throwIfNoEntry: false })): void {
  if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error(`Expected regular file without links: ${file}`);
}

// The caller authorizes the root (which may itself be a symlink). Never
// recursively create a path through an unchecked descendant of that root.
function storagePath(root: string, file: string, create: boolean): string {
  const relative = path.relative(root, file);
  if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
    throw new Error(`Outside storage root: ${file}`);
  }
  if (create) fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  let dir = fs.realpathSync(root);
  const parts = relative.split(path.sep);
  const name = parts.pop()!;
  for (const part of parts) {
    dir = path.join(dir, part);
    if (create) {
      try {
        fs.mkdirSync(dir, { mode: 0o700 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
    }
    checkedDirectory(dir);
  }
  return path.join(dir, name);
}

// Recheck the parent and the opened object before I/O. Path-based Node APIs
// still require that untrusted users cannot concurrently rename parent directories.
function verifyParent(dir: string, expected: fs.Stats): void {
  const current = fs.lstatSync(dir);
  if (!current.isDirectory() || current.dev !== expected.dev || current.ino !== expected.ino ||
      fs.realpathSync(dir) !== dir) {
    throw new Error(`Storage directory changed: ${dir}`);
  }
}

function verifyEntry(file: string, opened: fs.Stats): void {
  checkFile(file, opened);
  const current = fs.lstatSync(file);
  checkFile(file, current);
  if (current.dev !== opened.dev || current.ino !== opened.ino) {
    throw new Error(`Storage file changed: ${file}`);
  }
}

const safeFlags = (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);

function withStorageFile<T>(file: string, flags: number, use: (fd: number) => T): T {
  const dir = path.dirname(file);
  const parent = fs.lstatSync(dir);
  checkFile(file);
  const fd = fs.openSync(file, flags | safeFlags, 0o600);
  try {
    verifyParent(dir, parent);
    verifyEntry(file, fs.fstatSync(fd));
    return use(fd);
  } finally {
    fs.closeSync(fd);
  }
}

// Ordinary preferences may be shared via dotfiles or a relative path from cwd.
// Keep the regular-file check so a FIFO cannot block the CLI at startup.
export function readStorageFile(file: string): string {
  const fd = fs.openSync(path.resolve(file), fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
  try {
    if (!fs.fstatSync(fd).isFile()) throw new Error(`Expected regular file: ${file}`);
    return fs.readFileSync(fd, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
}

// Use for grants, executable configuration, model input and read-modify-write.
export function readProtectedStorageFile(file: string, root = getAtomixRoot()): string {
  return withStorageFile(storagePath(root, file, false), fs.constants.O_RDONLY, fd => fs.readFileSync(fd, 'utf8'));
}

export function appendStorageLog(file: string, text: string, root = getAtomixRoot()): void {
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND;
  withStorageFile(storagePath(root, file, true), flags, fd => fs.writeFileSync(fd, text));
}

export function writeStorageFile(file: string, text: string, root = getAtomixRoot()): void {
  const target = storagePath(root, file, true);
  const dir = path.dirname(target);
  const parent = fs.lstatSync(dir);
  checkFile(target);
  const temp = path.join(dir, `.atomix-${randomUUID()}.tmp`);
  const fd = fs.openSync(temp, 'wx', 0o600);
  let opened: fs.Stats | undefined;
  try {
    try {
      opened = fs.fstatSync(fd);
      verifyParent(dir, parent);
      verifyEntry(temp, opened);
      fs.writeFileSync(fd, text);
    } finally {
      fs.closeSync(fd);
    }
    verifyParent(dir, parent);
    verifyEntry(temp, opened);
    checkFile(target);
    fs.renameSync(temp, target);
  } catch (error) {
    // Only remove the entry we created. Preserve the original error on cleanup failure.
    if (opened) {
      try {
        verifyParent(dir, parent);
        verifyEntry(temp, opened);
        fs.unlinkSync(temp);
      } catch { /* directory or temporary file may have been replaced */ }
    }
    throw error;
  }
}
