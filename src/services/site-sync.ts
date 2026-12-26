import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { devNull } from 'node:os';
import { dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { ensurePrivateDirectory } from '../store/private-state.ts';
import type { PendingSiteResult, SiteBranchToDelete, SiteHarvest } from '../store/site-results.ts';
import type { ProjectRecord, WorkDb } from '../store/work-db.ts';
import { MAX_GIT_OUTPUT_BYTES, SAFE_GIT_ARGS } from './git-safety.ts';
import { openTrustedWorktree, readWorktreeDiffStat, removeWorktree } from './pardev-worktree.ts';

const NETWORK_TIMEOUT_MS = 120_000;
const objectId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
/** Symlinks could point reviewers outside the checkout; gitlinks hide changes from the review diff. */
const REFUSED_MODES = new Set(['120000', '160000']);
const NOT_RUN_SUMMARY = 'site tests passed; site work is not run on the VPS before review';
const PUSH_GUARDS = ['-c', 'remote.origin.mirror=false', '-c', 'push.recurseSubmodules=no'] as const;

export interface SiteSyncOptions {
  /** Private directory that holds the review checkouts of site work. */
  readonly checkoutRoot: string;
  readonly now: Date;
}

export interface SiteSyncReport {
  readonly bases: readonly string[];
  readonly harvested: readonly { readonly taskId: number; readonly outcome: SiteHarvest['outcome'] }[];
  readonly deleted: readonly string[];
  readonly errors: readonly string[];
}

class RejectedSiteWork extends Error {}

/** Runs git without inherited GIT_* variables, hooks or prompts. Output is not shown to users. */
function git(repo: string, args: readonly string[], expected: readonly number[] = [0]): { code: number; stdout: string } {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.toUpperCase().startsWith('GIT_')));
  const result = spawnSync('git', [...SAFE_GIT_ARGS, '-C', repo, ...args], {
    encoding: 'utf8', maxBuffer: MAX_GIT_OUTPUT_BYTES, timeout: NETWORK_TIMEOUT_MS, env: { ...env, GIT_TERMINAL_PROMPT: '0' },
  });
  const code = result.status ?? -1;
  if (result.error || !expected.includes(code)) throw new Error(`git ${args[0]} failed`);
  return { code, stdout: result.stdout.trim() };
}

function siteBranch(siteId: string, taskId: number, attemptId: string): string {
  return `tw/${siteId}/${taskId}-${attemptId}`;
}

function servedProjects(db: WorkDb): readonly ProjectRecord[] {
  const ids = new Set(db.sites.list().filter((site) => site.status === 'active').flatMap((site) => site.projects));
  return db.listProjects().filter((project) => project.enabled && ids.has(project.id));
}

/** Publishes each served project's default branch as `tw/base/<project>`; the push is never forced. */
function pushBases(db: WorkDb, errors: string[]): string[] {
  const pushed: string[] = [];
  for (const project of servedProjects(db)) {
    try {
      const repo = db.validateRepoPath(project.repoPath);
      const target = `refs/heads/tw/base/${project.id}`;
      git(repo, ['check-ref-format', target]);
      const commit = git(repo, ['rev-parse', '--verify', '--end-of-options', `refs/heads/${project.defaultBranch}^{commit}`]).stdout;
      git(repo, [...PUSH_GUARDS, 'push', '--quiet', '--no-verify', '--no-follow-tags', '--recurse-submodules=no',
        '--', 'origin', `${commit}:${target}`]);
      pushed.push(project.id);
    } catch {
      errors.push(`${project.id}: could not publish the base branch`);
    }
  }
  return pushed;
}

function failedHarvest(pending: PendingSiteResult, reason: string): SiteHarvest {
  return {
    outcome: 'failed', resultSummary: `site ${pending.siteId}: ${pending.result.summary}`.slice(0, 1500),
    verificationSummary: reason, worktreePath: null, baseCommit: null,
  };
}

interface FetchRequest {
  readonly repo: string;
  readonly project: ProjectRecord;
  readonly pending: PendingSiteResult;
  readonly scratch: string;
}

/** Refuses symlinks and gitlinks anywhere in the change. */
function assertPlainFiles(repo: string, base: string, commit: string): void {
  const raw = git(repo, ['diff-tree', '-r', '--no-renames', '--raw', '-z', base, commit]).stdout;
  const modes = raw.split('\0').filter((field) => field.startsWith(':')).flatMap((field) => field.slice(1).split(' ').slice(0, 2));
  if (modes.some((mode) => REFUSED_MODES.has(mode))) throw new RejectedSiteWork('site work must not add symlinks or submodules');
}

/** Fetches the work branch into a private ref and returns the base, the single parent of the reported commit. */
function fetchSiteCommit({ repo, project, pending, scratch }: FetchRequest): string {
  const { result } = pending;
  if (result.branch !== siteBranch(pending.siteId, pending.taskId, pending.attemptId)) {
    throw new RejectedSiteWork('site reported an unexpected branch');
  }
  if (!objectId.test(result.commit)) throw new RejectedSiteWork('site reported an invalid commit');
  try {
    git(repo, ['fetch', '--quiet', '--no-tags', '--no-recurse-submodules', '--no-write-fetch-head', '--refmap=',
      'origin', `+refs/heads/${result.branch}:${scratch}`]);
  } catch {
    throw new Error('could not fetch the site work branch');
  }
  if (git(repo, ['rev-parse', '--verify', `${scratch}^{commit}`]).stdout !== result.commit) {
    throw new RejectedSiteWork('site work branch does not match the reported commit');
  }
  const [, base, extra] = git(repo, ['rev-list', '--parents', '-n', '1', result.commit]).stdout.split(' ');
  const onBase = base !== undefined && extra === undefined
    && git(repo, ['merge-base', '--is-ancestor', base, `refs/heads/${project.defaultBranch}`], [0, 1]).code === 0;
  if (!onBase) throw new RejectedSiteWork(`site work must be one commit on top of the base from ${project.defaultBranch}`);
  assertPlainFiles(repo, base, result.commit);
  return base;
}

/** A checkout left by an interrupted run is removed so the attempt can be harvested again. */
function clearLeftover(repo: string, path: string): void {
  if (!existsSync(path)) return;
  git(repo, ['worktree', 'remove', '--force', '--', path], [0, 128]);
  rmSync(path, { recursive: true, force: true });
  git(repo, ['worktree', 'prune']);
}

/** Checks out with attributes from an empty tree, so the site's .gitattributes cannot start filters. */
function checkoutSiteCommit(repo: string, path: string, commit: string): void {
  const emptyTree = git(repo, ['hash-object', '-t', 'tree', devNull]).stdout;
  git(repo, [`--attr-source=${emptyTree}`, 'worktree', 'add', '--quiet', '--detach', '--', path, commit]);
}

function reviewHarvest(db: WorkDb, pending: PendingSiteResult, options: SiteSyncOptions): SiteHarvest {
  const project = db.getProject(pending.projectId);
  if (!project) throw new RejectedSiteWork('project is missing');
  const repo = db.validateRepoPath(project.repoPath);
  const scratch = `refs/tabane-work/site-results/${pending.attemptId}`;
  const path = join(options.checkoutRoot, pending.attemptId);
  let base: string;
  try {
    base = fetchSiteCommit({ repo, project, pending, scratch });
    mkdirSync(options.checkoutRoot, { recursive: true, mode: 0o700 });
    clearLeftover(repo, path);
    checkoutSiteCommit(repo, path, pending.result.commit);
  } finally {
    git(repo, ['update-ref', '-d', scratch]);
  }
  const tree = openTrustedWorktree(repo, path);
  // The site ran its tests before pushing. Running site code here would let a site run code on the VPS.
  const changed = readWorktreeDiffStat(tree, base).length > 0;
  return {
    outcome: changed ? 'review' : 'done',
    resultSummary: `site ${pending.siteId}: ${pending.result.summary}`.slice(0, 1500),
    verificationSummary: changed ? NOT_RUN_SUMMARY : 'site work changed no files', worktreePath: tree.path, baseCommit: base,
  };
}

function harvestOne(db: WorkDb, pending: PendingSiteResult, options: SiteSyncOptions): SiteHarvest {
  if (pending.result.status === 'failed') return failedHarvest(pending, 'site reported a failure');
  try {
    return reviewHarvest(db, pending, options);
  } catch (error) {
    if (error instanceof RejectedSiteWork) return failedHarvest(pending, error.message);
    throw error;
  }
}

// A separate SQLite file per attempt keeps network I/O outside the work DB's write
// transaction. The OS releases the lock on process exit. Never unlink a lock file
// while another sync could have the same inode open.
function lockAttempt(checkoutRoot: string, attemptId: string): DatabaseSync | null {
  const directory = join(dirname(checkoutRoot), 'site-sync-locks');
  ensurePrivateDirectory(directory);
  const lock = new (process.getBuiltinModule('node:sqlite').DatabaseSync)(join(directory, attemptId));
  try {
    lock.exec('BEGIN IMMEDIATE');
    return lock;
  } catch (error) {
    lock.close();
    if (error instanceof Error && 'errcode' in error && error.errcode === 5) return null; // SQLITE_BUSY
    throw error;
  }
}

function harvest(db: WorkDb, options: SiteSyncOptions, errors: string[]): SiteSyncReport['harvested'] {
  const done: { taskId: number; outcome: SiteHarvest['outcome'] }[] = [];
  for (const { attemptId, taskId } of db.siteResults.pending()) {
    let lock: DatabaseSync | null = null;
    try {
      lock = lockAttempt(options.checkoutRoot, attemptId);
      if (!lock) continue;
      const [pending] = db.siteResults.pending(attemptId);
      if (!pending) continue;
      const result = harvestOne(db, pending, options);
      if (db.siteResults.apply(pending, result, options.now)) {
        done.push({ taskId, outcome: result.outcome });
      } else if (result.worktreePath) {
        // A person may have released the attempt while git was running.
        const project = db.getProject(pending.projectId);
        if (project) removeWorktree(project.repoPath, openTrustedWorktree(project.repoPath, result.worktreePath));
      }
    } catch (error) {
      errors.push(`task #${taskId}: ${error instanceof Error ? error.message : 'could not apply the site result'}`);
    } finally {
      lock?.close();
    }
  }
  return done;
}

/** Deletes only the attempt's own `tw/<site>/<task>-<attempt>` branch, never another ref. */
function deleteBranch(db: WorkDb, item: SiteBranchToDelete): string {
  const project = db.getProject(item.projectId);
  if (!project) throw new Error('project is missing');
  const branch = siteBranch(item.siteId, item.taskId, item.attemptId);
  const repo = db.validateRepoPath(project.repoPath);
  const ref = `refs/heads/${branch}`;
  git(repo, ['check-ref-format', ref]);
  const deleted = git(repo, [...PUSH_GUARDS, 'push', '--quiet', '--no-verify', '--recurse-submodules=no',
    '--', 'origin', `:${ref}`], [0, 1]).code === 0;
  // Ask the push destination itself whether the branch is gone; a separate fetch URL could be another remote.
  const pushUrl = git(repo, ['remote', 'get-url', '--push', 'origin']).stdout;
  if (git(repo, ['ls-remote', '--heads', '--', pushUrl, ref]).stdout !== '') {
    throw new Error(deleted ? 'the site work branch is still on the remote' : 'could not delete the site work branch');
  }
  return branch;
}

function deleteBranches(db: WorkDb, options: SiteSyncOptions, errors: string[]): string[] {
  const deleted: string[] = [];
  for (const item of db.siteResults.branchesToDelete()) {
    try {
      const branch = deleteBranch(db, item);
      db.siteResults.markBranchDeleted(item.attemptId, options.now);
      deleted.push(branch);
    } catch (error) {
      errors.push(`task #${item.taskId}: ${error instanceof Error ? error.message : 'could not delete the branch'}`);
    }
  }
  return deleted;
}

/** Publishes base branches, applies site results and deletes work branches of finished tasks. */
export function syncSites(db: WorkDb, options: SiteSyncOptions): SiteSyncReport {
  const errors: string[] = [];
  const bases = pushBases(db, errors);
  const harvested = harvest(db, options, errors);
  const deleted = deleteBranches(db, options, errors);
  return { bases, harvested, deleted, errors };
}
