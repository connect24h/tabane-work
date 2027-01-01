import { execFileSync } from 'node:child_process';
import { lstatSync, mkdirSync, mkdtempSync, rmSync, type Stats } from 'node:fs';
import { join, resolve } from 'node:path';
import { invalid, temporaryParent, TemporaryDirectoryError } from './temporary-base.ts';

function privateFolder(path: string, create: boolean): boolean {
  if (create) {
    try {
      mkdirSync(path, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat && !create) return false;
  if (!stat?.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o700) {
    invalid('expected an owned, private directory (0700) without links.');
  }
  return true;
}

// Linux ignores umask when inheriting a default ACL. Two masks also catch an ACL that
// happens to match the caller's umask. Use a subprocess so other threads keep their umask.
function checkAcl(path: string): void {
  const probe = mkdtempSync(join(path, 'permissions-'));
  try {
    execFileSync('/bin/sh', ['-c', 'umask 027 && : > shared && umask 077 && : > private'], {
      cwd: probe, env: {}, stdio: 'ignore',
    });
    const mode = (name: string): number => lstatSync(join(probe, name)).mode & 0o777;
    if (mode('shared') !== 0o640 || mode('private') !== 0o600) {
      invalid('inherited default ACL or unexpected file permissions. Choose a directory without a default ACL.');
    }
  } catch (error) {
    if (error instanceof TemporaryDirectoryError) throw error;
    invalid('cannot check ACL inheritance. Check directory permissions.');
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
}

function checkBase(path: string, stat: Stats): void {
  if (!stat.isDirectory() || ![0, process.getuid?.()].includes(stat.uid)) {
    invalid('expected a trusted directory without links.');
  }
  if ((stat.mode & 0o022) !== 0 && (stat.mode & 0o1000) === 0) {
    invalid('shared writable directories require the sticky bit.');
  }
}

export function temporaryDirectory(scope: 'worker-tmp' | 'verify', create: true, env?: NodeJS.ProcessEnv): string;
export function temporaryDirectory(scope: 'worker-tmp' | 'verify', create: false, env?: NodeJS.ProcessEnv): string | undefined;
export function temporaryDirectory(scope: 'worker-tmp' | 'verify', create: boolean, env = process.env): string | undefined {
  const parent = temporaryParent(env);
  const base = resolve(parent, '..');
  const path = join(parent, scope);
  try {
    let ancestor = '/';
    for (const name of base.split('/').filter(Boolean)) {
      ancestor = join(ancestor, name);
      checkBase(ancestor, lstatSync(ancestor));
    }
    if (!privateFolder(parent, create) || !privateFolder(path, create)) return undefined;
    if (create) checkAcl(path);
    return path;
  } catch (error) {
    if (error instanceof TemporaryDirectoryError) throw error;
    invalid('cannot access the temporary directory. Check its location and permissions.');
  }
}
