import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { defaultStateDir } from '../config/local-config.ts';
import { terminalSafe } from '../render/terminal-text.ts';
import type { ProjectRecord, TaskRecord, WorkDb } from '../store/work-db.ts';
import { archiveCheckout } from './checkout-archive.ts';
import { checkoutRoot } from './limits.ts';
import { LOCAL_REVIEW_PATCH } from './local-runner.ts';
import {
  branchExists, branchMergedInto, deleteBranch, openTrustedWorktree, removeWorktree, worktreeHasChanges,
  type TrustedWorktree,
} from './pardev-worktree.ts';

const FINISHED_STATUSES = new Set<TaskRecord['status']>(['done', 'failed', 'rejected']);
const RUNNER_BRANCH_PREFIX = 'pardev/';

export interface CleanupItem {
  readonly taskId: number;
  readonly kind: 'implementation' | 'review';
  readonly worktree: string;
  readonly branch: string | null;
  readonly removeWorktree: boolean;
  readonly deleteBranch: boolean;
  readonly archiveDir?: string;
  /** Why something is kept. */
  readonly reason?: string;
}

interface CleanupOptions {
  readonly pardevHome?: string;
  readonly archiveDirty?: boolean;
  readonly archiveDir?: string;
}

interface Candidate {
  readonly task: TaskRecord;
  readonly project: ProjectRecord;
  readonly kind: CleanupItem['kind'];
  readonly worktree: string;
  readonly branch: string | null;
}

function checkoutHasChanges(tree: TrustedWorktree, kind: CleanupItem['kind']): boolean {
  // The built-in runner reserves this path for input to its read-only review.
  return worktreeHasChanges(tree, kind === 'review' ? LOCAL_REVIEW_PATCH : undefined);
}

/** Lists checkouts and branches of finished tasks that can be removed. Nothing is changed. */
export function planCleanup(db: WorkDb, options: CleanupOptions = {}): readonly CleanupItem[] {
  const archiveDir = options.archiveDirty
    ? resolve(options.archiveDir ?? process.env.TABANE_WORK_ARCHIVE_DIR ?? join(defaultStateDir(), 'archived-checkouts'))
    : undefined;
  return candidates(db, checkoutRoot(options.pardevHome)).map((candidate) => planItem(db, candidate, archiveDir));
}

function candidates(db: WorkDb, home: string): readonly Candidate[] {
  const found: Candidate[] = [];
  for (const task of db.listTasks().toSorted((a, b) => a.id - b.id)) {
    const project = db.getProject(task.projectId);
    if (!project || !FINISHED_STATUSES.has(task.status)) continue;
    // A failed rework restores its checkout when approved again, so keep it.
    if (task.worktreePath && !(task.status === 'failed' && task.reviewRounds > 0)) {
      found.push({ task, project, kind: 'implementation', worktree: task.worktreePath, branch: task.branch });
    }
    if (task.reviewPardevRun && task.reviewPardevTask) {
      // Only the built-in runner's review checkouts have a location that tabane-work decides.
      const worktree = join(home, task.reviewPardevRun, task.reviewPardevTask, 'worktree-checkout');
      const branch = `${RUNNER_BRANCH_PREFIX}${task.reviewPardevRun}/${task.reviewPardevTask}`;
      if (existsSync(worktree)) found.push({ task, project, kind: 'review', worktree, branch });
    }
  }
  return found.filter(({ worktree }) => existsSync(worktree));
}

function planItem(db: WorkDb, { task, project, kind, worktree, branch }: Candidate, archiveDir?: string): CleanupItem {
  const keep = (reason: string): CleanupItem => ({
    taskId: task.id, kind, worktree, branch, removeWorktree: false, deleteBranch: false, reason,
  });
  if (kind === 'review' && task.reviewStatus === 'running') return keep('the review is still running');
  let tree: TrustedWorktree;
  let dirty: boolean;
  try {
    tree = openTrustedWorktree(db.validateRepoPath(project.repoPath), db.validateRepoPath(worktree));
    dirty = checkoutHasChanges(tree, kind);
    if (dirty && archiveDir === undefined) return keep('the checkout has uncommitted changes or untracked files');
  } catch (error) {
    return keep(`not a trusted checkout: ${error instanceof Error ? error.message : String(error)}`);
  }
  const item = {
    taskId: task.id, kind, worktree: tree.path, branch, removeWorktree: true,
    ...(dirty && archiveDir !== undefined ? { archiveDir } : {}),
  };
  if (!branch || !branchExists(project.repoPath, branch)) return { ...item, deleteBranch: false };
  if (!branch.startsWith(RUNNER_BRANCH_PREFIX)) {
    return { ...item, deleteBranch: false, reason: 'the branch was not created by tabane-work' };
  }
  if (!branchMergedInto(project.repoPath, branch, project.defaultBranch)) {
    return { ...item, deleteBranch: false, reason: `the branch is not merged into ${project.defaultBranch}` };
  }
  return { ...item, deleteBranch: true };
}

function archiveName(task: TaskRecord, kind: CleanupItem['kind']): string {
  const run = kind === 'review' ? task.reviewPardevRun : task.pardevRun;
  const slug = kind === 'review' ? task.reviewPardevTask : task.pardevTask;
  const safe = (value: string) => value.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 100);
  return `${safe(run || 'task')}-${safe(slug || `t${task.id}`)}`;
}

/** Applies a plan from `planCleanup`, checking each checkout again right before removing it. */
export function applyCleanup(db: WorkDb, items: readonly CleanupItem[]): readonly CleanupItem[] {
  const failures: CleanupItem[] = [];
  const removalPaths = items.filter((item) => item.removeWorktree).map((item) => item.worktree);
  for (const item of items) {
    if (!item.removeWorktree) continue;
    const task = db.getTask(item.taskId);
    const project = task && db.getProject(task.projectId);
    if (!task || !project || !FINISHED_STATUSES.has(task.status)) continue;
    if (item.kind === 'review' && task.reviewStatus === 'running') continue;
    const repo = db.validateRepoPath(project.repoPath);
    const tree = openTrustedWorktree(repo, db.validateRepoPath(item.worktree));
    if (checkoutHasChanges(tree, item.kind)) {
      if (item.archiveDir === undefined) continue;
      try {
        archiveCheckout(tree, { taskId: task.id, projectId: project.id, branch: item.branch }, {
          dir: item.archiveDir, name: archiveName(task, item.kind), removalPaths,
        });
      } catch (error) {
        const reason = `could not archive the checkout: ${error instanceof Error ? error.message : String(error)}`;
        failures.push({ ...item, reason, removeWorktree: false, deleteBranch: false });
        continue;
      }
    }
    removeWorktree(repo, tree);
    if (item.kind === 'implementation') db.clearTaskWorktree(task.id);
    if (item.deleteBranch && item.branch && branchMergedInto(repo, item.branch, project.defaultBranch)) {
      deleteBranch(repo, item.branch);
    }
  }
  return failures;
}

/** One plan entry for a terminal; every value from git, the worker or the config is escaped. */
export function describeCleanupItem(item: CleanupItem): string {
  const what = `${item.kind === 'review' ? 'review checkout' : 'checkout'} of task #${item.taskId}`;
  const verb = item.removeWorktree ? (item.archiveDir === undefined ? 'remove' : 'archive and remove') : 'keep';
  const action = `${verb} ${what}: ${terminalSafe(item.worktree)}`;
  const branch = item.branch === null ? [] : [`  ${item.deleteBranch ? 'delete' : 'keep'} branch ${terminalSafe(item.branch)}`];
  // The reason can carry git's stderr, so it is as untrusted as the path and the branch name.
  return [action, ...branch, ...(item.reason ? [`  (${terminalSafe(item.reason)})`] : [])].join('\n');
}
