import { spawnSync } from 'node:child_process';
import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { devNull } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { z } from 'zod';
import type { ProjectRecord, TaskRecord } from '../store/work-db.ts';
import { SAFE_GIT_ARGS } from './git-safety.ts';

const gitObjectId = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
const diffFlags = ['--binary', '--no-ext-diff', '--no-textconv', '--src-prefix=a/', '--dst-prefix=b/'] as const;

/** A worker checkout bound to the git admin directory that the project repository registered for it. */
export interface TrustedWorktree {
  readonly path: string;
  readonly gitDir: string;
}

/**
 * Treats every file in the checkout as worker-controlled. Git later runs with the registered admin directory
 * instead of following the checkout's `.git`, so only the user's own config can define filters and drivers.
 */
export function openTrustedWorktree(repo: string, worktree: string): TrustedWorktree {
  const repoPath = realpathSync(repo);
  const path = realpathSync(worktree);
  if (path === repoPath) throw new Error('Expected a separate worktree belonging to the registered project.');
  const commonDir = realpathSync(git(repoPath, ['rev-parse', '--path-format=absolute', '--git-common-dir']).trim());
  const gitDir = registeredGitDir(commonDir, path);

  const marker = join(path, '.git');
  if (!lstatSync(marker, { throwIfNoEntry: false })?.isFile()) {
    throw new Error('Worktree .git must be a regular file.');
  }
  const target = /^gitdir: (.+?)\r?\n?$/.exec(readFileSync(marker, 'utf-8'))?.[1];
  if (target === undefined || realpathOrNull(resolve(path, target)) !== gitDir) {
    throw new Error('Worktree .git does not point to its registered git directory.');
  }
  for (const name of ['config', 'config.worktree']) {
    if (lstatSync(join(gitDir, name), { throwIfNoEntry: false })) {
      throw new Error(`Worktree git directory must not contain ${name}.`);
    }
  }
  return { path, gitDir };
}

function registeredGitDir(commonDir: string, worktree: string): string {
  const root = join(commonDir, 'worktrees');
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const adminDir = join(root, entry.name);
    const recorded = readMetadata(adminDir, 'gitdir');
    if (basename(recorded) !== '.git') continue;
    if (realpathOrNull(dirname(resolve(adminDir, recorded))) === worktree) return realpathSync(adminDir);
  }
  throw new Error('Worktree is not registered with the project repository.');
}

function realpathOrNull(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    return null;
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
  return runGit(['-C', cwd], args, expectedStatus);
}

function worktreeGit(tree: TrustedWorktree, args: readonly string[], expectedStatus = 0): string {
  return runGit(['-C', tree.path, `--git-dir=${tree.gitDir}`, `--work-tree=${tree.path}`], args, expectedStatus);
}

function runGit(location: readonly string[], args: readonly string[], expectedStatus: number): string {
  const result = spawnSync('git', [...SAFE_GIT_ARGS, '--no-optional-locks', '-c', 'core.quotePath=true', ...location, ...args], {
    encoding: 'utf-8', maxBuffer: 32 * 1024 * 1024, timeout: 30_000,
  });
  if (result.error) throw result.error;
  if (result.status !== expectedStatus) throw new Error(`git ${args[0]} failed (${result.status}): ${result.stderr.trim()}`);
  return result.stdout;
}

export function implementationBase(
  project: ProjectRecord, task: TaskRecord, tree: TrustedWorktree, pardevHome: string,
): string {
  const saved = task.pardevRun && task.pardevTask
    ? readMetadata(join(pardevHome, task.pardevRun, task.pardevTask), 'base')
    : '';
  return gitObjectId.parse(saved || worktreeGit(tree, ['merge-base', 'HEAD', project.defaultBranch]).trim());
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

function untrackedPaths(tree: TrustedWorktree): readonly string[] {
  return worktreeGit(tree, ['ls-files', '--others', '--exclude-standard', '-z']).split('\0').filter(Boolean);
}

const sensitiveUntrackedName = /^(?:\.env|id_|credentials)|\.(?:pem|key)$/i;

export function readWorktreePatch(tree: TrustedWorktree, base: string): string {
  const tracked = worktreeGit(tree, ['diff', ...diffFlags, '--ignore-submodules=all', base, '--']);
  const untracked = untrackedPaths(tree)
    .filter((file) => !file.split('/').some((name) => sensitiveUntrackedName.test(name)))
    .map((file) => worktreeGit(tree, ['diff', '--no-index', ...diffFlags, '--', devNull, file], 1));
  return [tracked, ...untracked].join('');
}

export function readWorktreeDiffStat(tree: TrustedWorktree, base?: string): string {
  const changed = worktreeGit(tree, [
    'diff', '--no-ext-diff', '--no-textconv', '--ignore-submodules=all', '--name-only', '-z', base || 'HEAD', '--',
  ]);
  const count = new Set([...changed.split('\0').filter(Boolean), ...untrackedPaths(tree)]).size;
  return count === 0 ? '' : `${count} files changed`;
}
