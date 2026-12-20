import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { terminalSafe } from '../render/terminal-text.ts';
import type { ProjectRecord, TaskRecord, WorkDb } from '../store/work-db.ts';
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
  /** Why something is kept. */
  readonly reason?: string;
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
export function planCleanup(db: WorkDb, options: { readonly pardevHome?: string } = {}): readonly CleanupItem[] {
  const home = options.pardevHome ?? process.env.PARDEV_HOME ?? join(homedir(), '.local/state/pardev');
  return candidates(db, home).map((candidate) => planItem(db, candidate));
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

function planItem(db: WorkDb, { task, project, kind, worktree, branch }: Candidate): CleanupItem {
  const keep = (reason: string): CleanupItem => ({
    taskId: task.id, kind, worktree, branch, removeWorktree: false, deleteBranch: false, reason,
  });
  if (kind === 'review' && task.reviewStatus === 'running') return keep('the review is still running');
  let tree: TrustedWorktree;
  try {
    tree = openTrustedWorktree(db.validateRepoPath(project.repoPath), db.validateRepoPath(worktree));
    if (checkoutHasChanges(tree, kind)) return keep('the checkout has uncommitted changes or untracked files');
  } catch (error) {
    return keep(`not a trusted checkout: ${error instanceof Error ? error.message : String(error)}`);
  }
  const item = { taskId: task.id, kind, worktree: tree.path, branch, removeWorktree: true };
  if (!branch || !branchExists(project.repoPath, branch)) return { ...item, deleteBranch: false };
  if (!branch.startsWith(RUNNER_BRANCH_PREFIX)) {
    return { ...item, deleteBranch: false, reason: 'the branch was not created by tabane-work' };
  }
  if (!branchMergedInto(project.repoPath, branch, project.defaultBranch)) {
    return { ...item, deleteBranch: false, reason: `the branch is not merged into ${project.defaultBranch}` };
  }
  return { ...item, deleteBranch: true };
}

/** Applies a plan from `planCleanup`, checking each checkout again right before removing it. */
export function applyCleanup(db: WorkDb, items: readonly CleanupItem[]): void {
  for (const item of items) {
    if (!item.removeWorktree) continue;
    const task = db.getTask(item.taskId);
    const project = task && db.getProject(task.projectId);
    if (!task || !project || !FINISHED_STATUSES.has(task.status)) continue;
    if (item.kind === 'review' && task.reviewStatus === 'running') continue;
    const repo = db.validateRepoPath(project.repoPath);
    const tree = openTrustedWorktree(repo, db.validateRepoPath(item.worktree));
    if (checkoutHasChanges(tree, item.kind)) continue;
    removeWorktree(repo, tree);
    if (item.kind === 'implementation') db.clearTaskWorktree(task.id);
    if (item.deleteBranch && item.branch && branchMergedInto(repo, item.branch, project.defaultBranch)) {
      deleteBranch(repo, item.branch);
    }
  }
}

/** One plan entry for a terminal; every value from git, the worker or the config is escaped. */
export function describeCleanupItem(item: CleanupItem): string {
  const what = `${item.kind === 'review' ? 'review checkout' : 'checkout'} of task #${item.taskId}`;
  const action = `${item.removeWorktree ? 'remove' : 'keep'} ${what}: ${terminalSafe(item.worktree)}`;
  const branch = item.branch === null ? [] : [`  ${item.deleteBranch ? 'delete' : 'keep'} branch ${terminalSafe(item.branch)}`];
  // The reason can carry git's stderr, so it is as untrusted as the path and the branch name.
  return [action, ...branch, ...(item.reason ? [`  (${terminalSafe(item.reason)})`] : [])].join('\n');
}
