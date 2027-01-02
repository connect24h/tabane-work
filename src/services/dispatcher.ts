import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import {
  TASK_CATEGORIES,
  TASK_RISKS,
  isInQuietHours,
  type TaskCategory,
  type TaskRisk,
} from '../domain/autonomy.ts';
import {
  isReadOnlyTaskKind,
  isWorkerEligibleForKind,
  selectCrossReviewer,
  selectWorker,
  WORKER_NAMES,
  type BudgetSummary,
  type Pace,
  type TaskKind,
  type WorkerName,
} from '../domain/budget.ts';
import type { WorkLimits } from '../config/local-config.ts';
import { syncWorkerTmp } from './worker-tmp.ts';
import { assertPrivateDirectory } from '../store/private-state.ts';
import { activeImplementations, implementationKey, orderReadyTasks } from './allocation.ts';
import type { ProjectRecord, TaskRecord, WorkDb } from '../store/work-db.ts';
import {
  implementationBase, openTrustedWorktree, readMetadata, readWorktreeDiffStat, type TrustedWorktree,
} from './pardev-worktree.ts';
import {
  checkoutRoot, countBacklog, diskStopReason, leastFreeDisk, memoryStopReason, projectProposalStopReason, reviewWaitingStopReason,
  totalProposalStopReason,
  type BacklogCounts, type DiskReading,
} from './limits.ts';
import { canDispatchReview, MISSING_WORKTREE_REASON } from './pardev-dispatch.ts';
import { checkBlocker } from '../domain/required-check.ts';
import { verifiedPatch } from './local-merge.ts';
import { verifyWorktree } from './worktree-verification.ts';

export { executeDispatchPlan, type ExecutedTask } from './pardev-dispatch.ts';
export { verificationEnvironment } from './worktree-verification.ts';

export interface PlannedAssignment {
  readonly task: TaskRecord;
  readonly project: ProjectRecord;
  readonly worker: WorkerName;
  readonly reason: string;
}

export interface DispatchPlan {
  readonly workerLimits: Readonly<Record<WorkerName, number>>;
  readonly assignments: readonly PlannedAssignment[];
  readonly reviewAssignments: readonly PlannedAssignment[];
  /** Tasks whose pending review cannot start; executing the plan records the failure, planning never writes. */
  readonly missingWorktreeReviews?: readonly number[];
  readonly autoScanProjects: readonly string[];
  readonly autoScanWorkers?: Readonly<Record<string, WorkerName>>;
  /** Last scan time each scan was planned from; a scan starts only if it is unchanged. Missing means never scanned. */
  readonly autoScanLastScannedAt?: Readonly<Record<string, string | null>>;
  readonly skippedReasons: readonly string[];
}

export interface PlanDispatchOptions {
  readonly now?: Date;
  readonly maxDispatch?: number;
  readonly timeZone?: string;
  readonly allowAutoScan?: boolean;
  readonly scanCooldownHours?: number;
  readonly interactiveWorkers?: ReadonlySet<WorkerName>;
  readonly activeRepoIds?: ReadonlySet<string>;
  /** Backlog, disk and memory limits; none apply when omitted. */
  readonly limits?: WorkLimits;
  /** Free space where worker checkouts are created; a missing reading stops work when the disk limit is on. */
  readonly disks?: readonly DiskReading[];
  /** MemAvailable in MB, read by the caller; the memory limit does not apply when null or omitted. */
  readonly availableMemoryMB?: number | null;
  /** Workers that may receive tasks, scans and cross-reviews; all workers when unset. */
  readonly allowedWorkers?: ReadonlySet<WorkerName>;
  /** Worker tried first for tasks without their own preferred worker, and for scans. */
  readonly preferredWorker?: WorkerName;
  /** Under 'conserve', only cross-reviews of finished implementations are planned. */
  readonly pace?: Pace;
}

export const CONSERVE_PACE_REASON = 'pace: conserve: new tasks and auto-scan are paused';

const DEFAULT_SCAN_COOLDOWN_HOURS = 6;

function scanCooldownElapsed(project: ProjectRecord, now: Date, cooldownHours: number): boolean {
  if (!project.lastScannedAt) return true;
  const elapsedHours = (now.getTime() - Date.parse(project.lastScannedAt)) / 3_600_000;
  return elapsedHours >= cooldownHours;
}

interface PlanningState {
  readonly workerLimits: DispatchPlan['workerLimits'];
  readonly now: Date;
  readonly options: PlanDispatchOptions;
  readonly budget: BudgetSummary;
  readonly projects: ReadonlyMap<string, ProjectRecord>;
  readonly runningPerProject: Map<string, number>;
  readonly runningPerWorker: Map<WorkerName, number>;
  readonly activeImplementations: Map<string, number>;
  readonly skippedReasons: string[];
  readonly missingWorktreeReviews: number[];
  readonly backlog: BacklogCounts | null;
}

export function planDispatch(db: WorkDb, budget: BudgetSummary, options: PlanDispatchOptions = {}): DispatchPlan {
  const now = options.now ?? new Date();
  const maxDispatch = options.maxDispatch ?? Math.max(1, budget.totalConcurrency);
  const projects = db.listProjects();
  const workerLimits = Object.fromEntries(WORKER_NAMES.map((name) => {
    const cap = budget.workers[name].recommendedConcurrency;
    return [name, options.interactiveWorkers?.has(name) ? Math.min(cap, 1) : cap];
  })) as Record<WorkerName, number>;
  const state: PlanningState = {
    now, options, budget, workerLimits,
    projects: new Map(projects.map((project) => [project.id, project])),
    runningPerProject: new Map(projects.map(({ id }) => [id, db.countRunningTasksByProject(id)])),
    runningPerWorker: new Map(WORKER_NAMES.map((worker) => [worker, db.countRunningTasksByWorker(worker)])),
    activeImplementations: new Map(),
    skippedReasons: [],
    missingWorktreeReviews: [],
    backlog: options.limits ? countBacklog(db.listTasks()) : null,
  };
  const stop = budget.mode === 'stop'
    ? 'all CLI workers reached hard stop threshold'
    : options.limits && diskStopReason(options.limits, leastFreeDisk(options.disks));
  if (stop) {
    return { workerLimits, assignments: [], reviewAssignments: [], autoScanProjects: [], autoScanWorkers: {}, skippedReasons: [stop] };
  }

  const reviewAssignments = assignTasks(db.listTasks({ status: 'review' })
    .filter(canDispatchReview), state, maxDispatch);
  const paused = newWorkPauseReasons(options);
  if (paused.length > 0) {
    // Reviews finish work that already ran; new tasks and scans wait for another pace or for memory.
    return {
      workerLimits, assignments: [], reviewAssignments, missingWorktreeReviews: state.missingWorktreeReviews,
      autoScanProjects: [], autoScanWorkers: {},
      skippedReasons: [...paused, ...state.skippedReasons],
    };
  }
  const remaining = maxDispatch - reviewAssignments.length;
  const history = db.listTasks();
  for (const [key, id] of activeImplementations(history)) state.activeImplementations.set(key, id);
  const ready = orderReadyTasks({
    ready: history.filter((task) => task.status === 'ready'),
    projects: state.projects,
    recentStarts: db.listRecentStarts(now),
    activeGoalIds: new Set(db.goals.list().map((goal) => goal.id)),
  });
  const assignments = assignTasks(ready, state, remaining);
  const autoScans = assignments.length === 0 ? planAutoScans(state, remaining) : [];
  return {
    workerLimits, assignments, reviewAssignments, missingWorktreeReviews: state.missingWorktreeReviews,
    autoScanProjects: autoScans.map(([id]) => id),
    autoScanWorkers: Object.fromEntries(autoScans),
    autoScanLastScannedAt: Object.fromEntries(
      autoScans.map(([id]) => [id, state.projects.get(id)?.lastScannedAt ?? null]),
    ),
    skippedReasons: state.skippedReasons,
  };
}

/** Reasons that hold new tasks and auto-scans while cross-reviews continue. */
function newWorkPauseReasons(options: PlanDispatchOptions): string[] {
  const memory = options.limits ? memoryStopReason(options.limits, options.availableMemoryMB) : null;
  return [options.pace === 'conserve' ? CONSERVE_PACE_REASON : null, memory]
    .filter((reason): reason is string => reason !== null);
}

function assignTasks(tasks: readonly TaskRecord[], state: PlanningState, limit: number): PlannedAssignment[] {
  const assignments: PlannedAssignment[] = [];
  for (const task of tasks) {
    const project = state.projects.get(task.projectId);
    const review = task.status === 'review';
    if (!review && project?.siteOnly && !isReadOnlyTaskKind(task.kind)) {
      state.skippedReasons.push(`task #${task.id}: project ${project.id} runs writing work at sites only`);
      continue;
    }
    const key = !review && task.kind === 'implement' ? implementationKey(task) : null;
    const existing = key !== null && task.reviewRounds === 0 ? state.activeImplementations.get(key) : undefined;
    if (existing !== undefined) {
      state.skippedReasons.push(`task #${task.id}: duplicate implementation of task #${existing}`);
      continue;
    }
    if (assignments.length >= limit) continue;
    const requiredBlocker = project && !review && task.requiredCheck ? checkBlocker(project, task.requiredCheck) : null;
    const skip = project
      ? requiredBlocker ?? projectSkipReason(project, state, review) ?? (review ? null : backlogSkipReason(task, state))
      : `project ${task.projectId} is missing`;
    if (!project || skip) {
      state.skippedReasons.push(`task #${task.id}: ${skip}`);
      continue;
    }
    if (review && (!task.worktreePath || !statSync(task.worktreePath, { throwIfNoEntry: false })?.isDirectory())) {
      state.skippedReasons.push(`task #${task.id}: ${MISSING_WORKTREE_REASON}`);
      if (task.reviewStatus === 'pending') state.missingWorktreeReviews.push(task.id);
      continue;
    }

    const budget = availableBudget(state);
    const picked = review
      ? (task.assignedWorker && selectCrossReviewer(budget, task.assignedWorker))
      : pickWorker(state, budget, task.kind, task.preferredWorker);
    if (!picked) {
      const role = review ? 'cross-reviewer' : 'worker';
      state.skippedReasons.push(`task #${task.id}: no ${role} capacity left under dispatch caps`);
      continue;
    }

    assignments.push({ task, project, worker: picked.worker, reason: picked.reason });
    if (key !== null) state.activeImplementations.set(key, task.id);
    reserveSlot(state, project.id, picked.worker);
  }
  return assignments;
}

function projectSkipReason(project: ProjectRecord, state: PlanningState, review = false): string | null {
  const { now, options, runningPerProject } = state;
  if (!project.enabled) return `project ${project.id} is disabled`;
  if (!review) {
    if (project.focusedUntil && Date.parse(project.focusedUntil) > now.getTime()) {
      return `project ${project.id} is focused until ${project.focusedUntil}`;
    }
    if (options.activeRepoIds?.has(project.id)) return `project ${project.id} has recent repo activity (active)`;
  }
  const timeZone = options.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  if (isInQuietHours(now, project.quietHours, timeZone)) {
    return `project ${project.id} is in quiet hours`;
  }
  if ((runningPerProject.get(project.id) ?? 0) >= project.concurrency) {
    return `project ${project.id} concurrency (${project.concurrency}) full`;
  }
  return null;
}

/** Work that can end in review waits while the project's review queue is at its limit; cross-reviews still run. */
function backlogSkipReason(task: TaskRecord, state: PlanningState): string | null {
  if (!state.options.limits || !state.backlog || isReadOnlyTaskKind(task.kind)) return null;
  return reviewWaitingStopReason(state.options.limits, state.backlog, task.projectId);
}

function proposalSkipReason(state: PlanningState, projectId: string | null): string | null {
  const { limits } = state.options;
  if (!limits || !state.backlog) return null;
  return projectId === null
    ? totalProposalStopReason(limits, state.backlog)
    : projectProposalStopReason(limits, state.backlog, projectId);
}

function planAutoScans(state: PlanningState, limit: number): (readonly [string, WorkerName])[] {
  const { options, budget, now } = state;
  const scans: (readonly [string, WorkerName])[] = [];
  if (!options.allowAutoScan || (budget.mode !== 'accelerate' && budget.totalSlack < 15)) return scans;
  const totalStop = proposalSkipReason(state, null);
  if (totalStop) {
    state.skippedReasons.push(`auto-scan: ${totalStop}`);
    return scans;
  }

  for (const project of state.projects.values()) {
    if (scans.length >= limit) break;
    const skip = projectSkipReason(project, state) ?? proposalSkipReason(state, project.id);
    if (skip) {
      state.skippedReasons.push(`auto-scan: ${skip}`);
      continue;
    }
    if (!scanCooldownElapsed(project, now, options.scanCooldownHours ?? DEFAULT_SCAN_COOLDOWN_HOURS)) continue;
    const picked = pickWorker(state, availableBudget(state), 'propose', null);
    if (!picked) break;
    scans.push([project.id, picked.worker]);
    reserveSlot(state, project.id, picked.worker);
  }
  return scans;
}

/** Tries the task or config preference first when eligible, then any eligible worker with room. */
function pickWorker(state: PlanningState, budget: BudgetSummary, kind: TaskKind, taskWorker: WorkerName | null) {
  const preferred = taskWorker ?? state.options.preferredWorker ?? null;
  if (preferred && isWorkerEligibleForKind(preferred, kind)) {
    const others = new Set(WORKER_NAMES.filter((name) => name !== preferred));
    const picked = selectWorker(budget, kind, preferred, others);
    if (picked) return picked;
  }
  return selectWorker(budget, kind);
}

/** Moves every proposal of an enabled project to ready; returns the approved task ids. */
export function autoApproveProposals(db: WorkDb, now: Date = new Date()): number[] {
  const enabled = new Set(db.listProjects().filter((project) => project.enabled).map(({ id }) => id));
  // Rework following a site result requires human approval.
  const siteTasks = db.siteResults.harvestedTaskIds();
  const approved: number[] = [];
  for (const task of db.listTasks({ status: 'proposed' })) {
    if (!enabled.has(task.projectId)) continue;
    if (task.reviewStatus === 'needs_fix' && siteTasks.has(task.id)) continue;
    try {
      db.approveTask(task.id, now);
      approved.push(task.id);
    } catch {
      // Another process changed the task first; it is left as that process wrote it.
    }
  }
  return approved;
}

function reserveSlot(state: PlanningState, projectId: string, worker: WorkerName): void {
  state.runningPerProject.set(projectId, (state.runningPerProject.get(projectId) ?? 0) + 1);
  state.runningPerWorker.set(worker, (state.runningPerWorker.get(worker) ?? 0) + 1);
}

function availableBudget(state: PlanningState): BudgetSummary {
  const workers = { ...state.budget.workers };
  for (const name of WORKER_NAMES) {
    const worker = workers[name];
    const cap = state.workerLimits[name];
    const allowed = state.options.allowedWorkers?.has(name) ?? true;
    const blocked = !allowed || worker.blocked || (state.runningPerWorker.get(name) ?? 0) >= cap;
    workers[name] = { ...worker, blocked, recommendedConcurrency: blocked ? 0 : cap };
  }
  return { ...state.budget, workers };
}

export { buildTaskPrompt, buildAutoScanPrompt, buildCrossReviewPrompt } from './dispatch-prompts.ts';

const reviewVerdictSchema = z.object({
  verdict: z.enum(['PASS', 'NEEDS_FIX']),
  summary: z.string().trim().min(1).max(2_000),
  issues: z.array(z.string().trim().min(1).max(2_000)).max(20),
});

export function parseReviewVerdict(output: string): z.infer<typeof reviewVerdictSchema> | null {
  const text = output.trim();
  const opening = [...text.matchAll(/(?:^|\n)```json[ \t\r\n]+/gi)].at(-1);
  if (opening && !text.endsWith('```')) return null;
  const json = opening ? text.slice(opening.index + opening[0].length, -3) : text;
  try {
    const parsed = reviewVerdictSchema.safeParse(JSON.parse(json));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

const proposalItemSchema = z.object({
  title: z.string().min(3).max(160),
  files: z.array(z.string().regex(/^(?!\/|.*\.\.)(?:[\w.-]+\/)*[\w.-]+$/).max(200)).max(5).optional().catch(undefined),
  expected: z.string().trim().min(1).max(300).optional().catch(undefined),
  description: z.string().max(2000).default(''),
  category: z.enum(TASK_CATEGORIES).default('feature'),
  risk: z.enum(TASK_RISKS).default('medium'),
  priority: z.number().int().min(1).max(100).default(50),
  // Worker output: a malformed goalId reads as no goal instead of rejecting the proposal.
  goalId: z.number().int().positive().optional().catch(undefined),
});

export interface ParsedProposal {
  readonly files?: string[] | undefined;
  readonly expected?: string | undefined;
  readonly title: string;
  readonly description: string;
  readonly category: TaskCategory;
  readonly risk: TaskRisk;
  readonly priority: number;
  /** Goal the worker says the proposal advances; trusted only after the project check. */
  readonly goalId?: number | undefined;
}

/** Points an unlinked proposal loses when its project has active goals. */
const UNLINKED_PROPOSAL_PENALTY = 20;

const MAX_PROPOSALS_PER_BATCH = 5;

export interface ParsedProposalBatch {
  readonly proposals: readonly ParsedProposal[];
  /** Items left out because they failed validation or exceeded the batch limit. */
  readonly dropped: number;
}

/** Validates each item on its own. Returns null when the output holds no JSON array, unlike an explicit `[]`. */
export function parseProposalsFromOutput(text: string): ParsedProposalBatch | null {
  const blocks = [...text.matchAll(/```json\s*([\s\S]*?)```/gi)];
  const candidates = blocks.length > 0 ? blocks.map((m) => m[1] ?? '').reverse() : [text.trim()];
  let allInvalid: ParsedProposalBatch | null = null;
  for (const raw of candidates) {
    const items = parseJsonArray(raw);
    if (!items) continue;
    const proposals = items
      .flatMap((item) => proposalItemSchema.safeParse(item).data ?? [])
      .slice(0, MAX_PROPOSALS_PER_BATCH);
    const batch = { proposals, dropped: items.length - proposals.length };
    if (proposals.length > 0 || items.length === 0) return batch;
    // An earlier block may still hold usable proposals.
    allInvalid ??= batch;
  }
  return allInvalid;
}

function parseJsonArray(raw: string): readonly unknown[] | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export interface SyncedTaskResult {
  readonly taskId: number;
  readonly status: 'running' | 'review' | 'proposed' | 'done' | 'rejected' | 'failed';
  readonly warning?: string;
  readonly reviewStatus?: 'running' | 'passed' | 'needs_fix' | 'error';
}

export function syncRunningTasks(
  db: WorkDb,
  options: { readonly pardevHome?: string; readonly now?: Date } = {},
): readonly SyncedTaskResult[] {
  const now = options.now ?? new Date();
  const home = checkoutRoot(options.pardevHome);
  if (existsSync(home)) assertPrivateDirectory(home);
  const results: SyncedTaskResult[] = [];
  for (const task of db.listTasks({ status: 'running' })) {
    if (task.orchestrator?.startsWith('site:') || !task.pardevRun || !task.pardevTask) continue;
    const meta = inspectRun(join(home, task.pardevRun, task.pardevTask));
    if (failIfUnlaunched(db, task, meta.metaDir, now)) {
      results.push({ taskId: task.id, status: 'failed' });
      continue;
    }
    const result: SyncedTaskResult | null = meta.running
      ? runningTaskResult(task, meta, now)
      : syncFinishedTask(db, task, { ...meta, now });
    if (result) results.push(result);
  }

  return [...results, ...syncRunningReviews(db, { pardevHome: home, now })];
}

export function syncRunningReviews(
  db: WorkDb,
  options: { readonly pardevHome?: string; readonly now?: Date } = {},
): readonly SyncedTaskResult[] {
  const now = options.now ?? new Date();
  const home = checkoutRoot(options.pardevHome);
  if (existsSync(home)) assertPrivateDirectory(home);
  const results: SyncedTaskResult[] = [];
  const startingReviews = new Set<string>();
  for (const task of db.listRunningReviews()) {
    if (!task.reviewPardevRun || !task.reviewPardevTask) continue;
    const metaDir = join(home, task.reviewPardevRun, task.reviewPardevTask);
    const meta = task.status === 'review' ? inspectRun(metaDir) : inspectClosedReview(metaDir);
    const result = syncReviewTask(db, task, { ...meta, now });
    // Only a review that is still open can be about to start. After a manual decision the folder follows its processes.
    if (task.status === 'review' && result?.reviewStatus === 'running' && !meta.hasValidPid) startingReviews.add(metaDir);
    if (result) results.push(result);
  }
  syncWorkerTmp(home, startingReviews);
  return results;
}

const LAUNCH_RECORD_TIMEOUT_MS = 10 * 60_000;

function launchTimedOut(task: TaskRecord, now: Date): boolean {
  const claimedAt = Date.parse(task.startedAt ?? task.updatedAt);
  return now.getTime() - claimedAt >= LAUNCH_RECORD_TIMEOUT_MS;
}

function runningTaskResult(task: TaskRecord, run: RunState, now: Date): SyncedTaskResult {
  const result = { taskId: task.id, status: 'running' } as const;
  if (run.state === 'running' && !run.hasValidPid && launchTimedOut(task, now)) {
    return { ...result, warning: 'worker PID is missing or invalid after 10 minutes' };
  }
  return result;
}

/** Fails running tasks whose dispatcher stopped after claiming them, before the runner recorded a launch. */
export function expireStaleLaunches(
  db: WorkDb,
  options: { readonly pardevHome?: string; readonly now?: Date } = {},
): readonly number[] {
  const now = options.now ?? new Date();
  db.siteAttempts.expire(now);
  const home = checkoutRoot(options.pardevHome);
  if (existsSync(home)) assertPrivateDirectory(home);
  return db.listTasks({ status: 'running' })
    .filter((task) => !task.orchestrator?.startsWith('site:') && task.pardevRun && task.pardevTask &&
      failIfUnlaunched(db, task, join(home, task.pardevRun, task.pardevTask), now))
    .map(({ id }) => id);
}

function failIfUnlaunched(db: WorkDb, task: TaskRecord, metaDir: string, now: Date): boolean {
  if (readMetadata(metaDir, 'state') || readMetadata(metaDir, 'pid')) return false;
  if (!launchTimedOut(task, now)) return false;
  return db.failUnlaunchedTask(task, { pardevRun: task.pardevRun!, pardevTask: task.pardevTask! }, now,
    'worker did not record a launch within 10 minutes of being claimed');
}

interface RunState {
  readonly metaDir: string;
  readonly hasValidPid: boolean;
  readonly deadPid: number | null;
  readonly running: boolean;
  readonly state: string;
}

function inspectRun(metaDir: string): RunState {
  const initial = readMetadata(metaDir, 'state');
  const pid = initial === 'running' ? workerPidSchema.safeParse(readMetadata(metaDir, 'pid')).data : undefined;
  const missingPid = pid === undefined ? null : findMissingWorkerPid(pid);
  // The worker may finish between the state read and the PID probe.
  const state = missingPid === null ? initial : readMetadata(metaDir, 'state');
  const deadPid = state === 'running' ? missingPid : null;
  const running = state === '' || (state === 'running' && deadPid === null);
  return { metaDir, hasValidPid: pid !== undefined, deadPid, running, state };
}

function inspectClosedReview(metaDir: string): RunState {
  const initial = readMetadata(metaDir, 'state');
  const pid = workerPidSchema.safeParse(readMetadata(metaDir, 'pid')).data;
  const missingPid = pid === undefined ? null : findMissingWorkerPid(pid);
  const state = missingPid === null ? initial : readMetadata(metaDir, 'state');
  // A manual decision tells us nothing about when the reviewer started. Never time it out.
  const running = pid === undefined ? state !== 'done' : missingPid === null;
  return { metaDir, state, hasValidPid: pid !== undefined, deadPid: state === 'done' ? null : missingPid, running };
}

function syncReviewTask(db: WorkDb, task: TaskRecord, run: RunState & { readonly now: Date }): SyncedTaskResult | null {
  const { metaDir, deadPid, now, state } = run;
  const { status } = task;
  if (status !== 'review' && status !== 'done' && status !== 'rejected') return null;
  const starting = state === '' || (state === 'running' && !run.hasValidPid);
  const missingMetadata = status === 'review' && starting && now.getTime() - Date.parse(task.updatedAt) >= 60_000;
  if (run.running && !missingMetadata) {
    return { taskId: task.id, status, reviewStatus: 'running' };
  }

  const expectedRun = { pardevRun: task.reviewPardevRun!, pardevTask: task.reviewPardevTask! };
  const exit = readMetadata(metaDir, 'exit') || '1';
  const verdict = deadPid === null && !missingMetadata && exit === '0'
    ? parseReviewVerdict(readMetadata(metaDir, 'result.md'))
    : null;
  const reviewNotes = verdict
    ? [verdict.summary, ...verdict.issues.map((issue) => `- ${issue}`)].join('\n')
    : reviewFailure(deadPid, missingMetadata, exit);
  const reviewStatus = !verdict ? 'error' : verdict.verdict === 'PASS' ? 'passed' : 'needs_fix';
  if (status !== 'review') {
    const updated = db.finishClosedReview(task.id, { status, reviewStatus, reviewNotes, expectedRun });
    return updated ? { taskId: task.id, status, reviewStatus } : null;
  }
  if (verdict?.verdict === 'NEEDS_FIX' && task.reviewRounds < 2) {
    const updated = db.proposeTaskRework(task.id, { reviewNotes, expectedRun }, now);
    return updated ? { taskId: task.id, status: 'proposed', reviewStatus: 'needs_fix' } : null;
  }
  const updated = db.markReviewFinished(task.id, { reviewStatus, reviewNotes, expectedRun }, now);
  return updated ? { taskId: task.id, status: 'review', reviewStatus } : null;
}

function reviewFailure(deadPid: number | null, missingMetadata: boolean, exit: string): string {
  if (deadPid !== null) return `cross-review worker PID ${deadPid} no longer exists`;
  if (missingMetadata) return 'cross-review worker did not register its process metadata';
  return exit === '0' ? 'cross-review returned no valid verdict' : `cross-review worker exited ${exit}`;
}

const workerPidSchema = z.string().regex(/^[1-9]\d*$/).transform(Number).pipe(z.int32().positive());

function findMissingWorkerPid(pid: number): number | null {
  try {
    process.kill(pid, 0);
  } catch (error) {
    if (error instanceof Error && 'code' in error) {
      if (error.code === 'ESRCH') return pid;
      if (error.code === 'EPERM') return null;
    }
    throw error;
  }
  return null;
}

function syncFinishedTask(
  db: WorkDb,
  task: TaskRecord,
  { metaDir, deadPid, now }: { readonly metaDir: string; readonly deadPid: number | null; readonly now: Date },
): SyncedTaskResult | null {
  const exitCode = deadPid === null ? Number(readMetadata(metaDir, 'exit') || '1') : 1;
  const fullResultText = readMetadata(metaDir, 'result.md');
  const project = db.getProject(task.projectId);
  let verificationSummary = deadPid === null ? `worker exited ${exitCode}` : `worker PID ${deadPid} no longer exists`;
  let verificationOutput = '';
  let verifyPassed = exitCode === 0;
  let verifiedDigest: string | undefined;
  let diffStat = '';
  let tree: TrustedWorktree | null = null;
  if (task.worktreePath && existsSync(task.worktreePath)) {
    try {
      if (!project) throw new Error(`project ${task.projectId} is missing`);
      tree = openTrustedWorktree(db.validateRepoPath(project.repoPath), db.validateRepoPath(task.worktreePath));
      diffStat = readWorktreeDiffStat(tree, implementationBase(project, task, tree));
    } catch (error) {
      verifyPassed = false;
      const context = tree ? 'could not inspect implementation diff' : 'refused to inspect an untrusted worktree';
      verificationSummary = `${context}: ${error instanceof Error ? error.message : error}`;
    }
  } else {
    // Without the checkout, a successful exit cannot be inspected or verified.
    verifyPassed = false;
    if (deadPid === null && exitCode === 0) verificationSummary = MISSING_WORKTREE_REASON;
  }

  if (verifyPassed && task.requiredCheck && !diffStat.length) {
    verifyPassed = false;
    verificationSummary = 'required verification failed: no changes';
  }
  if (verifyPassed && task.kind !== 'propose' && project && tree && diffStat.length > 0) {
    if (project.autonomy.local_merge === 'auto' && task.requiredCheck && task.baseCommit) {
      verifiedDigest = verifiedPatch(tree, task.baseCommit);
    }
    const verification = verifyWorktree(project, tree, task.requiredCheck);
    verifyPassed = verification.passed;
    verificationSummary = verification.summary;
    verificationOutput = verification.output ?? '';
  }

  const nextStatus = !verifyPassed
    ? 'failed'
    : task.kind === 'propose' || diffStat.length === 0
      ? 'done'
      : 'review';
  const finished = db.markTaskFinished(task, () => {
    const successfulScan = verifyPassed && task.kind === 'propose';
    const summary = successfulScan
      ? registerScanOutput(db, task, fullResultText, now)
      : verificationSummary;
    return {
      status: nextStatus,
      resultSummary: successfulScan ? summary : fullResultText.slice(0, 1500) || summary,
      ...(verifiedDigest && { verifiedDigest }),
      verificationSummary: summary,
      verificationOutput,
      exitCode,
      diffStat,
    };
  }, now);
  return finished ? { taskId: task.id, status: nextStatus } : null;
}

// A shared file alone is weak evidence. Require a second match on a symbol or expected behavior.
function proposalDescription(item: ParsedProposal, tasks: readonly TaskRecord[]): string {
  const files = item.files ?? [];
  const expected = item.expected ?? '';
  const words = (text: string) => new Set(text.toLowerCase().match(/[a-z_][a-z0-9_]{4,}/g));
  const terms = words(expected);
  const related = tasks.filter((task) => {
    if (!['proposed', 'ready', 'running', 'review'].includes(task.status) || task.kind === 'propose') return false;
    const text = task.title + '\n' + task.description;
    if (!files.some((file) => text.includes(file))) return false;
    if (expected && text.includes(expected)) return true;
    const existing = words(text);
    return [...terms].some((term) => existing.has(term) && !files.some((file) => file.toLowerCase().includes(term)));
  }).slice(0, 3);
  return [
    item.description,
    files.length && 'Files: ' + files.join(', '),
    expected && 'Expected: ' + expected,
    related.length && 'Possibly related: ' + related.map((task) => '#' + task.id).join(', '),
  ].filter(Boolean).join('\n');
}

/** Registers a scan's proposals and returns a summary with counts only, never the worker's text. */
function registerScanOutput(db: WorkDb, sourceTask: TaskRecord, output: string, now: Date): string {
  const batch = parseProposalsFromOutput(output);
  if (!batch) return 'registered 0 proposals from scan (output had no parseable JSON array)';
  const summary = `registered ${registerProposals(db, sourceTask, batch.proposals, now)} proposals from scan`;
  return batch.dropped > 0
    ? `${summary} (dropped ${batch.dropped} invalid or over the limit of ${MAX_PROPOSALS_PER_BATCH})`
    : summary;
}

function registerProposals(
  db: WorkDb, sourceTask: TaskRecord, proposals: readonly ParsedProposal[], now: Date,
): number {
  if (proposals.length === 0) return 0;
  const tasks = [...db.listTasks({ projectId: sourceTask.projectId })];
  const existingTitles = new Set(tasks.filter((task) => task.status !== 'rejected').map((task) => task.title.toLowerCase()));
  const activeGoalIds = new Set(db.goals.list({ projectId: sourceTask.projectId }).map((goal) => goal.id));
  let count = 0;
  for (const item of proposals) {
    if (existingTitles.has(item.title.toLowerCase())) continue;
    const goalId = item.goalId !== undefined && activeGoalIds.has(item.goalId) ? item.goalId : null;
    const penalty = goalId === null && activeGoalIds.size > 0 ? UNLINKED_PROPOSAL_PENALTY : 0;
    const created = db.createTask(
      {
        projectId: sourceTask.projectId,
        title: item.title,
        description: proposalDescription(item, tasks),
        kind: 'implement',
        category: item.category,
        risk: item.risk,
        priority: Math.max(1, item.priority - penalty),
        goalId,
        proposed: true,
        createdBy: `auto-scan:${sourceTask.assignedWorker ?? 'worker'}`,
      },
      now,
    );
    tasks.push(created);
    existingTitles.add(item.title.toLowerCase());
    count += 1;
  }
  return count;
}
