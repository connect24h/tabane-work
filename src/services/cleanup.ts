import { existsSync, readdirSync, realpathSync } from 'node:fs';
import { basename, join, resolve, sep } from 'node:path';
import { defaultStateDir } from '../config/local-config.ts';
import { terminalSafe } from '../render/terminal-text.ts';
import type { ProjectRecord, TaskRecord, WorkDb } from '../store/work-db.ts';
import { archiveCheckout } from './checkout-archive.ts';
import { checkoutRoot, externalCheckoutRoot } from './limits.ts';
import { LOCAL_REVIEW_PATCH } from './local-runner.ts';
import { openExternalCheckout } from './pardev-dispatch.ts';
import {
  branchExists, branchMergedInto, deleteBranch, openTrustedWorktree, readMetadata, removeWorktree, worktreeHasChanges,
  type TrustedWorktree,
} from './pardev-worktree.ts';
import { removeSiblingFileDeps, siblingFileDepCopies } from './sibling-file-deps.ts';

const FINISHED_STATUSES = new Set<TaskRecord['status']>(['done', 'failed', 'rejected']);
const RUNNER_BRANCH_PREFIX = 'pardev/';
/** Runs started by the dispatcher, and the task or review id at the start of each slug in them. */
const DISPATCHED_RUN = /^tw-[\w-]+$/;
const RUN_SLUG = /^([tr])(\d+)(?:-[\w-]+)?$/;

interface RunRef {
  readonly run: string;
  readonly slug: string;
}

export interface CleanupItem {
  readonly taskId: number;
  readonly kind: 'implementation' | 'review';
  readonly worktree: string;
  readonly branch: string | null;
  readonly removeWorktree: boolean;
  readonly deleteBranch: boolean;
  readonly archiveDir?: string;
  /** Set for a checkout of an earlier run that a retry or a new review replaced. */
  readonly superseded?: RunRef;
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
  readonly superseded?: RunRef;
}

function checkoutHasChanges(tree: TrustedWorktree, kind: CleanupItem['kind']): boolean {
  // The built-in runner reserves this path for input to its read-only review.
  const builtInReview = kind === 'review' && basename(tree.path) === 'worktree-checkout';
  return worktreeHasChanges(tree, builtInReview ? LOCAL_REVIEW_PATCH : undefined);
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
    const review = reviewCandidate(db, { task, project }, home);
    if (review) found.push(review);
  }
  return [...found.filter(({ worktree }) => existsSync(worktree)), ...supersededCandidates(db, home)];
}

/** Checkouts of earlier runs. A task records only its latest run, so nothing else would ever remove these. */
function supersededCandidates(db: WorkDb, home: string): readonly Candidate[] {
  const found: Candidate[] = [];
  for (const run of directories(home).filter((name) => DISPATCHED_RUN.test(name))) {
    for (const slug of directories(join(home, run))) {
      const match = RUN_SLUG.exec(slug);
      const worktree = join(home, run, slug, 'worktree-checkout');
      if (!match || !existsSync(worktree)) continue;
      const task = db.getTask(Number(match[2]));
      const project = task && db.getProject(task.projectId);
      if (!task || !project || !isSuperseded(task, { run, slug }, worktree)) continue;
      found.push({
        task, project, kind: match[1] === 'r' ? 'review' : 'implementation', worktree,
        branch: `${RUNNER_BRANCH_PREFIX}${run}/${slug}`, superseded: { run, slug },
      });
    }
  }
  return found;
}

function directories(path: string): readonly string[] {
  if (!existsSync(path)) return [];
  return readdirSync(path, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map(({ name }) => name).toSorted();
}

/** The run has ended, and the task refers to it neither as its work, its review nor its checkout. */
function isSuperseded(task: TaskRecord, { run, slug }: RunRef, worktree: string): boolean {
  if (task.pardevRun === run && task.pardevTask === slug) return false;
  if (task.reviewPardevRun === run && task.reviewPardevTask === slug) return false;
  if (task.worktreePath && existsSync(task.worktreePath) && realpathSync(task.worktreePath) === realpathSync(worktree)) {
    return false;
  }
  const metadata = join(worktree, '..');
  return readMetadata(metadata, 'exit') !== '' && !processExists(readMetadata(metadata, 'pid'));
}

function processExists(pid: string): boolean {
  if (!/^[1-9]\d*$/.test(pid)) return false;
  try {
    process.kill(Number(pid), 0);
    return true;
  } catch (error) {
    return !(error instanceof Error && 'code' in error && error.code === 'ESRCH');
  }
}

function reviewCandidate(db: WorkDb, { task, project }: Pick<Candidate, 'task' | 'project'>, home: string): Candidate | undefined {
  const { reviewPardevRun: run, reviewPardevTask: slug } = task;
  if (!run || !slug || ![run, slug].every((part) => /^[\w-]+$/.test(part))) return undefined;
  const metadata = join(home, run, slug);
  const builtIn = join(metadata, 'worktree-checkout');
  const candidate = { task, project, kind: 'review' } as const;
  if (existsSync(builtIn)) {
    return { ...candidate, worktree: builtIn, branch: `${RUNNER_BRANCH_PREFIX}${run}/${slug}` };
  }
  try {
    const recorded = readMetadata(metadata, 'worktree');
    if (!recorded) return undefined;
    const repo = db.validateRepoPath(project.repoPath);
    const path = openExternalCheckout(repo, db.validateRepoPath(recorded), home);
    const roots = [realpathSync(home), externalCheckoutRoot(realpathSync(repo))];
    if (!roots.some((root) => path.startsWith(join(root, run) + sep)) || siblingFileDepCopies(repo, path).length === 0) {
      return undefined;
    }
    const branch = readMetadata(metadata, 'branch');
    return { ...candidate, worktree: path, branch: branch === `${RUNNER_BRANCH_PREFIX}${run}/${slug}` ? branch : null };
  } catch {
    return undefined;
  }
}

function planItem(db: WorkDb, candidate: Candidate, archiveDir?: string): CleanupItem {
  const { task, project, kind, worktree, branch, superseded } = candidate;
  const origin = superseded ? { superseded } : {};
  const keep = (reason: string): CleanupItem => ({
    taskId: task.id, kind, worktree, branch, ...origin, removeWorktree: false, deleteBranch: false, reason,
  });
  if (!superseded && kind === 'review' && task.reviewStatus === 'running') return keep('the review is still running');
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
    taskId: task.id, kind, worktree: tree.path, branch, ...origin, removeWorktree: true,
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

function archiveName(task: TaskRecord, { kind, superseded }: CleanupItem): string {
  const run = superseded?.run ?? (kind === 'review' ? task.reviewPardevRun : task.pardevRun);
  const slug = superseded?.slug ?? (kind === 'review' ? task.reviewPardevTask : task.pardevTask);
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
    if (!task || !project) continue;
    if (item.superseded) {
      if (!isSuperseded(task, item.superseded, item.worktree)) continue;
    } else if (!FINISHED_STATUSES.has(task.status) || (item.kind === 'review' && task.reviewStatus === 'running')) continue;
    const repo = db.validateRepoPath(project.repoPath);
    const tree = openTrustedWorktree(repo, db.validateRepoPath(item.worktree));
    if (checkoutHasChanges(tree, item.kind)) {
      if (item.archiveDir === undefined) continue;
      try {
        archiveCheckout(tree, { taskId: task.id, projectId: project.id, branch: item.branch }, {
          dir: item.archiveDir, name: archiveName(task, item),
          removalPaths: [...removalPaths, ...siblingFileDepCopies(repo, tree.path)],
        });
      } catch (error) {
        const reason = `could not archive the checkout: ${error instanceof Error ? error.message : String(error)}`;
        failures.push({ ...item, reason, removeWorktree: false, deleteBranch: false });
        continue;
      }
    }
    try {
      removeSiblingFileDeps(repo, tree.path);
      removeWorktree(repo, tree);
    } catch (error) {
      const reason = `could not remove the checkout: ${error instanceof Error ? error.message : String(error)}`;
      failures.push({ ...item, reason, removeWorktree: false, deleteBranch: false });
      continue;
    }
    if (item.kind === 'implementation' && !item.superseded) db.clearTaskWorktree(task.id);
    if (item.deleteBranch && item.branch && branchMergedInto(repo, item.branch, project.defaultBranch)) {
      deleteBranch(repo, item.branch);
    }
  }
  return failures;
}

/** One plan entry for a terminal; every value from git, the worker or the config is escaped. */
export function describeCleanupItem(item: CleanupItem): string {
  const what = `${item.superseded ? 'earlier ' : ''}${item.kind === 'review' ? 'review checkout' : 'checkout'} of task #${item.taskId}`;
  const verb = item.removeWorktree ? (item.archiveDir === undefined ? 'remove' : 'archive and remove') : 'keep';
  const action = `${verb} ${what}: ${terminalSafe(item.worktree)}`;
  const branch = item.branch === null ? [] : [`  ${item.deleteBranch ? 'delete' : 'keep'} branch ${terminalSafe(item.branch)}`];
  // The reason can carry git's stderr, so it is as untrusted as the path and the branch name.
  return [action, ...branch, ...(item.reason ? [`  (${terminalSafe(item.reason)})`] : [])].join('\n');
}
