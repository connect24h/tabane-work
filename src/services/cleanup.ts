import { existsSync, lstatSync, readdirSync, realpathSync } from 'node:fs';
import { basename, join, resolve, sep } from 'node:path';
import { z } from 'zod';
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

type Superseded = RunRef | { readonly attemptId: string };

export interface CleanupItem {
  readonly taskId: number;
  readonly kind: 'implementation' | 'review';
  readonly worktree: string;
  readonly branch: string | null;
  readonly runId?: string | null;
  readonly removeWorktree: boolean;
  readonly deleteBranch: boolean;
  readonly archiveDir?: string;
  /** Where the runner keeps the state and PID of the task's implementation run; an external runner keeps them away from the checkout. */
  readonly metadataDir?: string;
  /** Set for a checkout of an earlier run that a retry or a new review replaced. */
  readonly superseded?: Superseded;
  /** Why something is kept. */
  readonly reason?: string;
}

/** What `runCleanup` did with one plan entry. `kept` was never planned for removal; `skipped` was planned but the recheck held it back. */
export type CleanupResult = 'removed' | 'archived' | 'kept' | 'skipped' | 'failed';

/** A plan entry after `runCleanup`: `removeWorktree` and `deleteBranch` say what was done, `planned` what the plan asked for. */
export interface CleanupOutcome extends CleanupItem {
  readonly planned: { readonly removeWorktree: boolean; readonly deleteBranch: boolean };
  readonly result: CleanupResult;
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
  readonly superseded?: Superseded;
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
  const home = checkoutRoot(options.pardevHome);
  return candidates(db, home).map((candidate) => planItem(db, candidate, { archiveDir, home }));
}

function candidates(db: WorkDb, home: string): readonly Candidate[] {
  const found: Candidate[] = [];
  const tasks = db.listTasks().toSorted((a, b) => a.id - b.id);
  for (const task of tasks) {
    const project = db.getProject(task.projectId);
    if (!project || !FINISHED_STATUSES.has(task.status)) continue;
    // A failed rework restores its checkout when approved again, so keep it.
    if (task.worktreePath && !(task.status === 'failed' && task.reviewRounds > 0)) {
      found.push({ task, project, kind: 'implementation', worktree: task.worktreePath, branch: task.branch });
    }
    const review = reviewCandidate(db, { task, project }, home);
    if (review) found.push(review);
  }
  return [
    ...found.filter(({ worktree }) => existsSync(worktree)),
    ...supersededCandidates(db, home),
    ...siteCandidates(db, tasks),
  ];
}

/** Site sync creates one checkout per successful attempt. A failed retry can leave the task with no path. */
function siteCandidates(db: WorkDb, tasks: readonly TaskRecord[], attemptId?: string): readonly Candidate[] {
  const root = join(defaultStateDir(), 'site-checkouts');
  if (!existsSync(root)) return [];
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const current = new Set(tasks.flatMap(({ worktreePath }) =>
    worktreePath && existsSync(worktreePath) ? [realpathSync(worktreePath)] : []));
  const found: Candidate[] = [];
  for (const harvest of db.siteResults.harvestedCheckouts(attemptId)) {
    const path = join(root, harvest.attemptId);
    if (!lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) continue;
    const worktree = realpathSync(path);
    if (current.has(worktree)) continue;
    const task = byId.get(harvest.taskId);
    const project = task && db.getProject(task.projectId);
    if (!task || !project) continue;
    found.push({ task, project, kind: 'implementation', worktree, branch: null, superseded: { attemptId: harvest.attemptId } });
  }
  return found;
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
  if (!readMetadata(metadata, 'exit')) return false;
  const pid = workerPidSchema.safeParse(readMetadata(metadata, 'pid')).data;
  return pid === undefined || !processExists(pid);
}

// Match the dispatcher's worker PID validation before probing the process.
const workerPidSchema = z.string().regex(/^[1-9]\d*$/).transform(Number).pipe(z.int32().positive());

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !(error instanceof Error && 'code' in error && error.code === 'ESRCH');
  }
}

/** The metadata directory of the task's current implementation run, which is where the dispatcher reads its state. */
function implementationMetadataDir({ task, kind, superseded }: Candidate, home: string): string | undefined {
  const { pardevRun: run, pardevTask: slug } = task;
  if (superseded || kind !== 'implementation' || !run || !slug) return undefined;
  return [run, slug].every((part) => /^[\w-]+$/.test(part)) ? join(home, run, slug) : undefined;
}

function implementationWorkerRunning(tree: TrustedWorktree, kind: CleanupItem['kind'], metadataDir: string | undefined): boolean {
  if (kind !== 'implementation') return false;
  // The built-in runner keeps the metadata beside its checkout; an external runner keeps it under the run root only.
  const beside = basename(tree.path) === 'worktree-checkout' ? [join(tree.path, '..')] : [];
  return [...new Set([...beside, ...(metadataDir === undefined ? [] : [metadataDir])])].some((metadata) => {
    // A runner records "running" before it spawns the detached child and writes its PID.
    const state = readMetadata(metadata, 'state');
    const pid = workerPidSchema.safeParse(readMetadata(metadata, 'pid')).data;
    return pid === undefined ? state === 'running' : processExists(pid);
  });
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

function planItem(db: WorkDb, candidate: Candidate, { archiveDir, home }: { archiveDir: string | undefined; home: string }): CleanupItem {
  const { task, project, kind, worktree, branch, superseded } = candidate;
  const metadataDir = implementationMetadataDir(candidate, home);
  const origin = superseded ? { superseded } : {
    runId: kind === 'review' ? task.reviewPardevRun : task.pardevRun, ...(metadataDir === undefined ? {} : { metadataDir }),
  };
  const keep = (reason: string): CleanupItem => ({
    taskId: task.id, kind, worktree, branch, ...origin, removeWorktree: false, deleteBranch: false, reason,
  });
  if (!superseded && kind === 'review' && task.reviewStatus === 'running') return keep('the review is still running');
  let tree: TrustedWorktree;
  let dirty: boolean;
  try {
    tree = openTrustedWorktree(db.validateRepoPath(project.repoPath), db.validateRepoPath(worktree));
    if (implementationWorkerRunning(tree, kind, metadataDir)) return keep('the implementation worker is still running');
    dirty = checkoutHasChanges(tree, kind);
    if (dirty && archiveDir === undefined) return keep('the checkout has uncommitted changes or untracked files');
  } catch (error) {
    return keep(`not a trusted checkout: ${errorMessage(error)}`);
  }
  const item = {
    taskId: task.id, kind, worktree: tree.path, branch, ...origin, removeWorktree: true,
    ...(dirty && archiveDir !== undefined ? { archiveDir } : {}),
  };
  return { ...item, ...planBranch(project, branch) };
}

function planBranch(project: ProjectRecord, branch: string | null): Pick<CleanupItem, 'deleteBranch' | 'reason'> {
  try {
    if (!branch || !branchExists(project.repoPath, branch)) return { deleteBranch: false };
    if (!branch.startsWith(RUNNER_BRANCH_PREFIX)) {
      return { deleteBranch: false, reason: 'the branch was not created by tabane-work' };
    }
    if (!branchMergedInto(project.repoPath, branch, project.defaultBranch)) {
      return { deleteBranch: false, reason: `the branch is not merged into ${project.defaultBranch}` };
    }
    return { deleteBranch: true };
  } catch (error) {
    return { deleteBranch: false, reason: `could not verify branch merge: ${errorMessage(error)}` };
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function archiveName(task: TaskRecord, { kind, superseded }: CleanupItem): string {
  if (superseded && 'attemptId' in superseded) return `site-${superseded.attemptId}`;
  const run = superseded?.run ?? (kind === 'review' ? task.reviewPardevRun : task.pardevRun);
  const slug = superseded?.slug ?? (kind === 'review' ? task.reviewPardevTask : task.pardevTask);
  const safe = (value: string) => value.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 100);
  return `${safe(run || 'task')}-${safe(slug || `t${task.id}`)}`;
}

/** Applies a plan from `planCleanup`, checking each checkout again right before removing it, and reports every entry. */
export function runCleanup(db: WorkDb, items: readonly CleanupItem[]): readonly CleanupOutcome[] {
  const removalPaths = items.filter((item) => item.removeWorktree).map((item) => item.worktree);
  return items.map((item): CleanupOutcome => {
    const planned = { removeWorktree: item.removeWorktree, deleteBranch: item.deleteBranch };
    const notDone = (result: 'skipped' | 'failed', reason: string): CleanupOutcome => ({
      ...item, planned, result, reason, removeWorktree: false, deleteBranch: false,
    });
    if (!item.removeWorktree) return { ...item, planned, result: 'kept' };
    let action = 'recheck the checkout';
    try {
      const task = db.getTask(item.taskId);
      const project = task && db.getProject(task.projectId);
      if (!task || !project) return notDone('skipped', 'the task or its project no longer exists');
      if (item.superseded && 'attemptId' in item.superseded) {
        const [candidate] = siteCandidates(db, db.listTasks(), item.superseded.attemptId);
        if (candidate?.task.id !== task.id || candidate.worktree !== item.worktree) {
          return notDone('skipped', 'the site checkout is in use or no longer matches the harvest');
        }
      } else if (item.superseded) {
        if (!isSuperseded(task, item.superseded, item.worktree)) return notDone('skipped', 'the checkout is in use again');
      } else {
        if (!FINISHED_STATUSES.has(task.status) || (item.kind === 'review' && task.reviewStatus === 'running')) {
          return notDone('skipped', 'the task is no longer finished or its review is running');
        }
        const replaced = item.kind === 'review'
          ? task.reviewPardevRun !== item.runId
          : task.pardevRun !== item.runId || !task.worktreePath || realpathSync(task.worktreePath) !== item.worktree;
        if (replaced) return notDone('skipped', 'a newer run has replaced the checkout');
        if (item.kind === 'implementation' && task.status === 'failed' && task.reviewRounds > 0) {
          return notDone('skipped', 'a failed rework still needs the checkout');
        }
      }
      const repo = db.validateRepoPath(project.repoPath);
      const tree = openTrustedWorktree(repo, db.validateRepoPath(item.worktree));
      const dirty = checkoutHasChanges(tree, item.kind);
      if (implementationWorkerRunning(tree, item.kind, item.metadataDir)) {
        return notDone('skipped', 'the implementation worker is still running');
      }
      if (dirty) {
        if (item.archiveDir === undefined) return notDone('skipped', 'the checkout changed after the plan');
        action = 'archive the checkout';
        archiveCheckout(tree, { taskId: task.id, projectId: project.id, branch: item.branch }, {
          dir: item.archiveDir, name: archiveName(task, item),
          removalPaths: [...removalPaths, ...siblingFileDepCopies(repo, tree.path)],
        });
      }
      action = 'remove the checkout';
      removeSiblingFileDeps(repo, tree.path);
      removeWorktree(repo, tree);
      return finishCleanup(db, { ...item, planned, result: dirty ? 'archived' : 'removed' }, { task, project, repo });
    } catch (error) {
      return notDone('failed', `could not ${action}: ${errorMessage(error)}`);
    }
  });
}

function finishCleanup(db: WorkDb, outcome: CleanupOutcome, { task, project, repo }: {
  task: TaskRecord;
  project: ProjectRecord;
  repo: string;
}): CleanupOutcome {
  let action = 'clear the recorded checkout';
  try {
    if (outcome.kind === 'implementation' && !outcome.superseded && task.worktreePath) {
      db.clearTaskWorktree(task.id, task.worktreePath);
    }
    if (!outcome.deleteBranch || !outcome.branch) return outcome;
    action = 'verify branch merge';
    if (!branchMergedInto(repo, outcome.branch, project.defaultBranch)) {
      return { ...outcome, deleteBranch: false, reason: `the branch is no longer merged into ${project.defaultBranch}` };
    }
    action = 'delete the branch';
    deleteBranch(repo, outcome.branch);
    return outcome;
  } catch (error) {
    return { ...outcome, deleteBranch: false, reason: `could not ${action}: ${errorMessage(error)}` };
  }
}

/** Applies a plan and returns only the entries that failed, in the shape of a kept plan entry. */
export function applyCleanup(db: WorkDb, items: readonly CleanupItem[]): readonly CleanupItem[] {
  return runCleanup(db, items).flatMap(({ planned: _planned, result, ...item }) => (result === 'failed' ? [item] : []));
}

/** Counts per result; the five results add up to `planned`. */
export function summarizeCleanup(outcomes: readonly CleanupOutcome[]): Record<CleanupResult | 'planned', number> {
  const count = (result: CleanupResult) => outcomes.filter((outcome) => outcome.result === result).length;
  return {
    planned: outcomes.length, removed: count('removed'), archived: count('archived'), kept: count('kept'),
    skipped: count('skipped'), failed: count('failed'),
  };
}

/** One plan entry for a terminal; every value from git, the worker or the config is escaped. */
export function describeCleanupItem(item: CleanupItem | CleanupOutcome): string {
  const what = `${item.superseded ? 'earlier ' : ''}${item.kind === 'review' ? 'review checkout' : 'checkout'} of task #${item.taskId}`;
  const result = 'result' in item ? item.result : undefined;
  const done = { removed: 'removed', archived: 'archived and removed', kept: 'kept', skipped: 'skipped', failed: 'failed to remove' };
  const verb = result !== undefined
    ? done[result]
    : item.removeWorktree ? (item.archiveDir === undefined ? 'remove' : 'archive and remove') : 'keep';
  const action = `${verb} ${what}: ${terminalSafe(item.worktree)}`;
  const branchVerb = item.deleteBranch ? (result === undefined ? 'delete' : 'deleted') : (result === undefined ? 'keep' : 'kept');
  const branch = item.branch === null ? [] : [`  ${branchVerb} branch ${terminalSafe(item.branch)}`];
  // The reason can carry git's stderr, so it is as untrusted as the path and the branch name.
  return [action, ...branch, ...(item.reason ? [`  (${terminalSafe(item.reason)})`] : [])].join('\n');
}
