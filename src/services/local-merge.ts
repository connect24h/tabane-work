import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { loadLocalConfig } from '../config/local-config.ts';
import { isInQuietHours } from '../domain/autonomy.ts';
import { checkBlocker } from '../domain/required-check.ts';
import type { TaskRecord, WorkDb } from '../store/work-db.ts';
import { MAX_GIT_OUTPUT_BYTES, SAFE_GIT_ARGS } from './git-safety.ts';
import { openTrustedWorktree, readWorktreePatch, type TrustedWorktree } from './pardev-worktree.ts';

const oid = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);

export const HELD_REASONS = ['policy', 'missing-evidence', 'target-changed', 'git-in-progress', 'patch-changed',
  'sensitive-path', 'unsupported-entry', 'git-error', 'unknown'] as const;
export type HeldReason = typeof HELD_REASONS[number];
export type LocalMergeResult = { id: number; state: 'ready' | 'merged' } | { id: number; state: 'held'; reason: HeldReason };

// Only these fixed codes leave this module. Messages from any other error may contain paths or Git output.
class Held extends Error {
  readonly reason: HeldReason;
  constructor(reason: HeldReason) {
    super(reason);
    this.reason = reason;
  }
}

export function patchDigest(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

// Missing evidence disables automatic integration without blocking ordinary review.
export function verifiedPatch(tree: TrustedWorktree, base: string): string | undefined {
  try {
    return patchDigest(readWorktreePatch(tree, base, { forReview: true, requireComplete: true }));
  } catch {
    return undefined;
  }
}

function git(repo: string, args: string[], options: { index?: string; input?: string; objects?: string } = {}): string {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  if (options.index) env.GIT_INDEX_FILE = options.index;
  if (options.objects) {
    env.GIT_OBJECT_DIRECTORY = options.objects;
    env.GIT_ALTERNATE_OBJECT_DIRECTORIES = git(repo, ['rev-parse', '--path-format=absolute', '--git-path', 'objects']);
  }
  const result = spawnSync('git', [...SAFE_GIT_ARGS, '-C', repo, ...args], {
    env, encoding: 'utf8', input: options.input, timeout: 30_000, maxBuffer: MAX_GIT_OUTPUT_BYTES,
  });
  if (result.status !== 0) throw new Held('git-error');
  return result.stdout.trimEnd();
}

function cleanTarget(repo: string, branch: string, base: string): void {
  if (git(repo, ['symbolic-ref', 'HEAD']) !== `refs/heads/${branch}`
    || git(repo, ['rev-parse', 'HEAD']) !== base || git(repo, ['status', '--porcelain', '--untracked-files=normal', '--ignore-submodules=none'])) {
    throw new Held('target-changed');
  }
  const admin = git(repo, ['rev-parse', '--absolute-git-dir']);
  for (const marker of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-apply', 'rebase-merge', 'sequencer', 'BISECT_LOG']) {
    if (existsSync(join(admin, marker))) throw new Held('git-in-progress');
  }
}

// A complete patch is refused only when an untracked file has a sensitive name.
function completePatch(tree: TrustedWorktree, base: string): string {
  try {
    return readWorktreePatch(tree, base, { forReview: true, requireComplete: true });
  } catch (error) {
    if (error instanceof Error && error.message === 'Incomplete review patch') throw new Held('sensitive-path');
    throw error;
  }
}

function candidate(db: WorkDb, task: TaskRecord) {
  const project = db.getProject(task.projectId);
  if (!project?.enabled || (project.focusedUntil && Date.parse(project.focusedUntil) > Date.now())
    || project.autonomy.local_merge !== 'auto' || project.autonomy.local_commit !== 'auto'
    || task.kind !== 'implement' || task.risk !== 'low' || !task.worktreePath || !task.assignedWorker
    || !task.reviewWorker || task.reviewWorker === task.assignedWorker
    || !task.requiredCheck || task.requiredCheck === 'lint' || checkBlocker(project, task.requiredCheck)
    || isInQuietHours(new Date(), project.quietHours, loadLocalConfig().timeZone)
    || !/^configured verification( and lint)? passed$/.test(task.verificationSummary ?? '')) throw new Held('policy');
  const digest = db.reviewedDigest(task.id);
  if (!digest) throw new Held('missing-evidence');
  const base = oid.parse(task.baseCommit);
  const repo = db.validateRepoPath(project.repoPath);
  const branch = project.defaultBranch;
  cleanTarget(repo, branch, base);
  const tree = openTrustedWorktree(repo, db.validateRepoPath(task.worktreePath));
  const input = completePatch(tree, base);
  if (!input || input.includes('\uFFFD') || /^Binary files /m.test(input) || patchDigest(input) !== digest) {
    throw new Held('patch-changed');
  }
  return { repo, branch, base, input, id: task.id };
}

// Build a single commit from the exact review input, never from the worker branch or the user's index.
function integrate({ repo, branch, base, input, id }: ReturnType<typeof candidate>, apply: boolean): void {
  const scratch = mkdtempSync(join(tmpdir(), 'tabane-work-merge-'));
  try {
    const index = resolve(scratch, 'index');
    const objects = join(scratch, 'objects');
    mkdirSync(objects);
    const options = { index, objects };
    git(repo, ['read-tree', base], options);
    git(repo, ['apply', '--cached', '--whitespace=nowarn', '-'], { ...options, input });
    const paths = git(repo, ['diff', '--cached', '--no-renames', '--name-only', '-z', base], options);
    if (!paths || paths.split('\0').some(path => /(^|\/)(\.env|\.git|credentials|id_)|\.(pem|key)$/i.test(path))) {
      throw new Held('sensitive-path');
    }
    const raw = git(repo, ['diff', '--cached', '--raw', '--no-renames', '-z', base], options);
    if (/(^|\0):\d+ (120000|160000) /.test(raw)) throw new Held('unsupported-entry');
    if (!apply) return;
    git(repo, ['read-tree', base], { index });
    git(repo, ['apply', '--cached', '--whitespace=nowarn', '-'], { index, input });
    const tree = oid.parse(git(repo, ['write-tree'], { index }));
    const commit = oid.parse(git(repo, ['commit-tree', tree, '-p', base, '-m', `Integrate reviewed task #${id}`]));
    cleanTarget(repo, branch, base);
    git(repo, ['merge', '--ff-only', '--no-overwrite-ignore', '--no-autostash', commit]);
    if (git(repo, ['rev-parse', 'HEAD']) !== commit) throw new Held('target-changed');
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export function mergeLocal(db: WorkDb, projectId: string, apply: boolean): LocalMergeResult[] {
  return db.listTasks({ projectId, status: 'review' }).filter(task => task.reviewStatus === 'passed').map(task => {
    const id = task.id;
    try {
      if (!apply) integrate(candidate(db, task), false);
      else if (!db.reviewedDigest(id)) throw new Held('missing-evidence');
      else db.applyLocalMerge(id, current => integrate(candidate(db, current), true));
      return { id, state: apply ? 'merged' : 'ready' };
    } catch (error) {
      return { id, state: 'held', reason: error instanceof Held ? error.reason : 'unknown' };
    }
  });
}
