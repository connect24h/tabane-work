import { spawnSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { devNull } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import type { ProjectRecord, TaskRecord } from '../store/work-db.ts';
import { SAFE_GIT_ARGS } from './git-safety.ts';

const gitObjectId = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
const diffFlags = ['--binary', '--no-ext-diff', '--no-textconv', '--src-prefix=a/', '--dst-prefix=b/'] as const;

/** Ensures verification uses a separate checkout of the project's git repository. */
export function assertProjectWorktree(repo: string, worktree: string): void {
  const commonDir = (path: string) => realpathSync(git(path, ['rev-parse', '--path-format=absolute', '--git-common-dir']).trim());
  if (realpathSync(repo) === realpathSync(worktree) || commonDir(repo) !== commonDir(worktree)) {
    throw new Error('Expected a separate worktree belonging to the registered project.');
  }
}

export function readMetadata(dir: string, name: string): string {
  try {
    return readFileSync(join(dir, name), 'utf-8').trim();
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return '';
    throw error;
  }
}

function git(cwd: string, args: readonly string[], expectedStatus = 0): string {
  const result = spawnSync('git', [...SAFE_GIT_ARGS, '--no-optional-locks', '-c', 'core.quotePath=true', '-C', cwd, ...args], {
    encoding: 'utf-8', maxBuffer: 32 * 1024 * 1024, timeout: 30_000,
  });
  if (result.error) throw result.error;
  if (result.status !== expectedStatus) throw new Error(`git ${args[0]} failed (${result.status}): ${result.stderr.trim()}`);
  return result.stdout;
}

export function implementationBase(project: ProjectRecord, task: TaskRecord, pardevHome: string): string {
  if (!task.worktreePath) throw new Error(`Task #${task.id} has no implementation worktree`);
  const saved = task.pardevRun && task.pardevTask
    ? readMetadata(join(pardevHome, task.pardevRun, task.pardevTask), 'base')
    : '';
  return gitObjectId.parse(saved || git(task.worktreePath, ['merge-base', 'HEAD', project.defaultBranch]).trim());
}

export function latestReviewBase(project: ProjectRecord): string {
  const path = project.repoPath;
  const ref = git(path, ['rev-parse', '--symbolic-full-name', '--verify', '--end-of-options', project.defaultBranch]).trim();
  if (!ref.startsWith('refs/heads/')) return project.defaultBranch;
  const upstream = git(path, ['for-each-ref', '--format=%(upstream)', '--', ref]).trim();
  if (!upstream) return ref;

  const newer = spawnSync('git', [...SAFE_GIT_ARGS, '-C', path, 'merge-base', '--is-ancestor', ref, upstream], { timeout: 30_000 });
  return newer.status === 0 ? upstream : ref;
}

function untrackedPaths(worktree: string): readonly string[] {
  return git(worktree, ['ls-files', '--others', '--exclude-standard', '-z']).split('\0').filter(Boolean);
}

const sensitiveUntrackedName = /^(?:\.env|id_|credentials)|\.(?:pem|key)$/i;

export function readWorktreePatch(worktree: string, base: string): string {
  const tracked = git(worktree, ['diff', ...diffFlags, base, '--']);
  const untracked = untrackedPaths(worktree)
    .filter((file) => !file.split('/').some((name) => sensitiveUntrackedName.test(name)))
    .map((file) => git(worktree, ['diff', '--no-index', ...diffFlags, '--', devNull, file], 1));
  return [tracked, ...untracked].join('');
}

export function readWorktreeDiffStat(worktree: string, base?: string): string {
  const changed = git(worktree, ['diff', '--no-ext-diff', '--no-textconv', '--name-only', '-z', base || 'HEAD', '--']);
  const count = new Set([...changed.split('\0').filter(Boolean), ...untrackedPaths(worktree)]).size;
  return count === 0 ? '' : `${count} files changed`;
}
