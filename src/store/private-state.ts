import { constants } from 'node:fs';
import { closeSync, fchmodSync, fstatSync, mkdirSync, mkdtempSync, openSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export function assertPrivateDirectory(path: string): void {
  const info = statSync(path);
  const uid = process.getuid?.();
  if (!info.isDirectory()) throw new Error('Expected a state directory.');
  if (uid === undefined) return;
  if (info.uid !== uid) throw new Error('State directory must be owned by the current user.');
  if ((info.mode & 0o022) !== 0 && (info.mode & 0o1000) === 0) {
    throw new Error('Group- or world-writable state directories require the sticky bit.');
  }
}

export function ensurePrivateDirectory(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  assertPrivateDirectory(path);
}

/** Opens or creates an owned, private file for SQLite before it can create its WAL. */
export function ensurePrivateDatabase(path: string): void {
  if (path === ':memory:') return;
  ensurePrivateDirectory(dirname(path));
  const fd = openSync(path, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    const info = fstatSync(fd);
    const uid = process.getuid?.();
    if (!info.isFile() || info.nlink !== 1 || (uid !== undefined && info.uid !== uid)) {
      throw new Error('Expected an owned regular database file.');
    }
    if ((info.mode & 0o077) !== 0) fchmodSync(fd, 0o600);
  } finally {
    closeSync(fd);
  }
}

/** Publishes private state atomically without following a symlink at the destination. */
export function writePrivateState(path: string, value: string): void {
  const dir = dirname(path);
  ensurePrivateDirectory(dir);
  const temporary = mkdtempSync(join(dir, '.tabane-work-'));
  try {
    const file = join(temporary, 'data');
    writeFileSync(file, value, { flag: 'wx', mode: 0o600 });
    renameSync(file, path);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}
