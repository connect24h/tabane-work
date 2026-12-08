import { constants } from 'node:fs';
import { closeSync, fchmodSync, fstatSync, mkdirSync, mkdtempSync, openSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** Opens or creates an owned, private file for SQLite before it can create its WAL. */
export function ensurePrivateDatabase(path: string): void {
  if (path === ':memory:') return;
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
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
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const temporary = mkdtempSync(join(dir, '.tabane-work-'));
  try {
    const file = join(temporary, 'data');
    writeFileSync(file, value, { flag: 'wx', mode: 0o600 });
    renameSync(file, path);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}
