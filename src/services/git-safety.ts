import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { devNull } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';

export const MAX_GIT_OUTPUT_MIB = 32;
export const MAX_GIT_OUTPUT_BYTES = MAX_GIT_OUTPUT_MIB * 1024 * 1024;
export const SAFE_GIT_ARGS = ['-c', 'core.fsmonitor=false', '-c', `core.hooksPath=${devNull}`] as const;

export const GIT_INSPECTION_ENV = {
  GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: devNull, GIT_ATTR_NOSYSTEM: '1', GIT_LFS_SKIP_SMUDGE: '1',
} as const;

function resolveLfsExecutable(candidate: string): string | undefined {
  if (!isAbsolute(candidate)) return undefined;
  try {
    const path = realpathSync(candidate);
    const stat = statSync(path);
    if (!stat.isFile() || (stat.mode & 0o022) !== 0 || (stat.uid !== 0 && stat.uid !== process.getuid?.())) {
      return undefined;
    }
    accessSync(path, constants.X_OK);
    return path;
  } catch {
    return undefined;
  }
}

export function resolveLfsFilterArgs(candidates: readonly string[]): readonly string[] {
  for (const candidate of candidates) {
    const path = resolveLfsExecutable(candidate);
    if (path === undefined) continue;
    // Separate any literal %f in the executable path from Git's filename placeholder.
    const command = `'${path.replaceAll("'", "'\\''").replaceAll('%f', "%''f")}'`;
    return [
      '-c', `filter.lfs.clean=${command} clean -- %f`,
      '-c', `filter.lfs.smudge=${command} smudge -- %f`,
      '-c', `filter.lfs.process=${command} filter-process`,
      '-c', 'filter.lfs.required=true',
    ];
  }
  return [];
}

const lfsArgsByGit = new Map<string, readonly string[]>();

export function gitLfsFilterArgs(gitExecutable: string): readonly string[] {
  const cached = lfsArgsByGit.get(gitExecutable);
  if (cached !== undefined) return cached;
  const args = resolveLfsFilterArgs(['/usr/bin/git-lfs', '/usr/local/bin/git-lfs', join(dirname(gitExecutable), 'git-lfs')]);
  lfsArgsByGit.set(gitExecutable, args);
  return args;
}
