import { isAbsolute, join, resolve } from 'node:path';

export class TemporaryDirectoryError extends Error {}

export function invalid(reason: string): never {
  throw new TemporaryDirectoryError(`TABANE_WORK_TMP_DIR: ${reason}`);
}

export function temporaryParent(env: NodeJS.ProcessEnv, systemTmp = '/tmp'): string {
  const base = env.TABANE_WORK_TMP_DIR || (process.platform === 'darwin' ? '/private/var/tmp' : '/var/tmp');
  if (!isAbsolute(base) || base.split('/').some((part) => part.startsWith('.'))) {
    invalid('expected an absolute path without dot-prefixed components.');
  }
  const path = resolve(base);
  if ([systemTmp, '/private' + systemTmp].some((root) => path === root || path.startsWith(root + '/'))) {
    invalid('choose a disk directory outside /tmp.');
  }
  const uid = process.getuid?.();
  if (uid === undefined) invalid('cannot determine the current user.');
  return join(path, `tabane-work-${uid}`);
}
