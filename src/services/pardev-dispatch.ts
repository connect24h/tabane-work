import { patchDigest } from './local-merge.ts';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { isReadOnlyTaskKind, isWorkerEligibleForKind, selectWorker, type BudgetSummary, type WorkerName } from '../domain/budget.ts';
import { defaultStateDir, type Lang } from '../config/local-config.ts';
import { ensurePrivateDirectory } from '../store/private-state.ts';
import type { TaskRecord, WorkDb } from '../store/work-db.ts';
import {
  autoScanTask, buildAutoScanPrompt, buildCrossReviewPrompt, buildTaskPrompt, crossReviewPreface,
} from './dispatch-prompts.ts';
import type { DispatchPlan, PlannedAssignment } from './dispatcher.ts';
import {
  implementationBase, latestReviewBase, openTrustedWorktree, readMetadata, readWorktreePatch, resolveBaseCommit,
} from './pardev-worktree.ts';
import {
  CLAUDE_SANDBOX_SETTINGS, claudeWorkerArgs, CODEX_NEVER_APPROVE, LOCAL_REVIEW_PATCH, localWorkerEnv, startLocalWorker,
} from './local-runner.ts';
import { confirmWorkerTmp, createWorkerTmp, discardWorkerTmp } from './worker-tmp.ts';
import { TemporaryDirectoryError } from './temporary-base.ts';
import { withCacheEnvironment } from './cache-dirs.ts';
import { ExecutableNotFoundError, resolveExecutable } from './executable.ts';
import { SAFE_GIT_ARGS } from './git-safety.ts';
import { checkoutRoot, externalCheckoutRoot } from './limits.ts';
import { implementationLessons } from './lessons.ts';
import { prepareSharedDependencies } from './shared-deps.ts';
import { COMMAND_TIMEOUT_MS } from './verification-environment.ts';
import { declaresSiblingFileDeps, prepareSiblingFileDeps } from './sibling-file-deps.ts';

export const MISSING_WORKTREE_REASON = 'implementation worktree is missing';

export interface ExecutedTask {
  readonly taskId: number;
  readonly projectId: string;
  readonly worker: WorkerName;
  readonly pardevRun: string;
  readonly pardevTask: string;
  readonly worktreePath: string;
}

interface DispatchOptions {
  readonly orchestrator: string;
  /** Language of the instructions sent to workers, `en` by default. */
  readonly lang?: Lang;
  /** Model passed to agy; agy's own default applies when unset. */
  readonly agyModel?: string;
  readonly budget?: BudgetSummary;
  readonly pardevBin?: string;
  readonly pardevHome?: string;
  readonly stateDir?: string;
  readonly now?: Date;
}

interface LaunchContext {
  readonly workerLimits: DispatchPlan['workerLimits'];
  readonly orchestrator: string;
  readonly lang: Lang;
  readonly agyModel: string | undefined;
  readonly pardevBin: string | undefined;
  readonly pardevHome: string;
  readonly artifactDir: string;
  readonly runId: string;
  readonly now: Date;
  readonly prepareSiblings?: true;
}

export function executeDispatchPlan(db: WorkDb, plan: DispatchPlan, options: DispatchOptions): readonly ExecutedTask[] {
  const now = options.now ?? new Date();
  const runId = `tw-${now.toISOString().replace(/[-:]/g, '').slice(0, 15)}-${randomUUID().slice(0, 8)}`;
  const stateDir = resolve(options.stateDir ?? defaultStateDir());
  const ctx: LaunchContext = {
    workerLimits: plan.workerLimits,
    orchestrator: options.orchestrator,
    lang: options.lang ?? 'en',
    agyModel: options.agyModel,
    pardevBin: options.pardevBin ?? process.env.PARDEV_BIN,
    pardevHome: checkoutRoot(options.pardevHome),
    artifactDir: join(stateDir, 'prompts', runId),
    runId, now,
  };
  for (const id of plan.missingWorktreeReviews ?? []) db.failPendingReview(id, MISSING_WORKTREE_REASON, now);
  if (plan.reviewAssignments.length + plan.assignments.length + plan.autoScanProjects.length === 0) return [];
  ensurePrivateDirectory(ctx.pardevHome);
  ensurePrivateDirectory(stateDir);
  ensurePrivateDirectory(join(stateDir, 'prompts'));
  ensurePrivateDirectory(ctx.artifactDir);
  const started: ExecutedTask[] = [];

  for (const item of plan.reviewAssignments) {
    const review = launchReview(db, item, ctx);
    if (review) started.push(review);
  }

  for (const item of plan.assignments) {
    const launched = tryLaunchImplementation(db, item, ctx);
    if (launched) started.push(launched);
  }

  for (const projectId of plan.autoScanProjects) {
    const project = db.getProject(projectId);
    if (!project) continue;
    const worker = plan.autoScanWorkers?.[projectId]
      ?? (options.budget && selectWorker(options.budget, 'propose')?.worker) ?? 'claude';
    const plannedFrom = plan.autoScanLastScannedAt?.[projectId] ?? null;
    const launched = launchAutoScan(db, { project, worker, plannedFrom }, ctx);
    if (launched) started.push(launched);
  }
  return started;
}

type LauncherInput = Pick<PlannedAssignment, 'project' | 'task' | 'worker'>;

interface AutoScanInput extends Pick<PlannedAssignment, 'project' | 'worker'> {
  readonly plannedFrom: string | null;
}

function launchAutoScan(db: WorkDb, input: AutoScanInput, ctx: LaunchContext): ExecutedTask | null {
  const { project, worker, plannedFrom } = input;
  const task = db.createScanTask({
    projectId: project.id, ...autoScanTask(project, ctx.lang),
    kind: 'propose', category: 'docs', risk: 'low', priority: 40, proposed: false,
    preferredWorker: worker, createdBy: ctx.orchestrator,
  }, plannedFrom, ctx.now);
  if (!task) return null; // Another dispatcher took the scan after this one was planned.
  // If another dispatcher filled the project's slots first, drop this scan instead of queueing it.
  return tryLaunchImplementation(db, { task, project, worker }, ctx,
    () => db.dropQueuedScan(task, plannedFrom, ctx.now));
}

/** A scan whose launch failed stays queued with its scan right, so its retry also needs the scan prompt. */
function implementationPrompt(db: WorkDb, { project, task }: LauncherInput, ctx: LaunchContext): string {
  // The claim moved the last scan time to this launch if the task holds the scan right.
  const isAutoScan = task.kind === 'propose' && db.getProject(project.id)?.lastScannedAt === ctx.now.toISOString();
  if (isAutoScan) return buildAutoScanPrompt(project, ctx.lang, {
    goals: db.goals.list({ projectId: project.id }),
    tasks: db.listScanTasks(project.id).filter(({ id }) => id !== task.id),
  });
  const prompt = buildTaskPrompt(project, task, ctx.lang);
  if (ctx.pardevBin !== undefined || task.kind !== 'implement' || project.autonomy.edit_worktree !== 'auto') return prompt;
  const lessons = implementationLessons(db.listTasks({ projectId: project.id }), project.id, {
    taskId: task.id, now: ctx.now, lang: ctx.lang, canRunTests: project.autonomy.run_tests === 'auto',
  });
  if (!lessons.length) return prompt;
  const heading = ctx.lang === 'ja' ? 'このプロジェクトで繰り返した失敗を防ぐために' : 'Checks for recurring project issues';
  return [prompt, '', `## ${heading}`, ...lessons.map((line) => `- ${line}`)].join('\n');
}

function tryLaunchImplementation(
  db: WorkDb, item: LauncherInput, ctx: LaunchContext, onUnclaimed?: () => void,
): ExecutedTask | null {
  if (!isWorkerEligibleForKind(item.worker, item.task.kind)) return null;
  // The external runner cannot guarantee read-only tasks stay review-free. Scans already finish without review.
  const requiresReadOnly = item.project.autonomy.edit_worktree !== 'auto'
    || (item.task.kind !== 'propose' && isReadOnlyTaskKind(item.task.kind));
  const slug = `t${item.task.id}`;
  const runner = requiresReadOnly ? { ...ctx, pardevBin: undefined } : isolatedExternalRun(ctx, db, item.project.repoPath, slug);
  const claim = {
    worker: item.worker, workerLimit: ctx.workerLimits[item.worker],
    orchestrator: ctx.orchestrator, pardevRun: runner.runId, pardevTask: slug,
  };
  // Another dispatcher may have planned the same task or slot. Only the one that claims it launches a worker.
  if (!db.claimTask(item.task.id, claim, ctx.now)) {
    onUnclaimed?.();
    return null;
  }
  try {
    return launchImplementation(db, item, runner);
  } catch (error) {
    if (error instanceof StartedWorkerError) {
      // The worker is already running, so retrying from the queue would start a second one.
      db.failClaimedTask(item.task.id, claim, ctx.now, `worker started but could not be recorded: ${error.message}`);
    } else {
      const known = error instanceof ExecutableNotFoundError || error instanceof TemporaryDirectoryError;
      db.releaseTaskClaim(item.task.id, claim, ctx.now, known ? error.message : undefined);
    }
    return null;
  }
}

function launchImplementation(
  db: WorkDb,
  item: LauncherInput,
  ctx: LaunchContext,
): ExecutedTask {
  const { project, task, worker } = item;
  const safeItem = { ...item, project: { ...project, repoPath: db.validateRepoPath(project.repoPath) } };
  const slug = `t${task.id}`;
  const readOnly = project.autonomy.edit_worktree !== 'auto' || isReadOnlyTaskKind(task.kind);
  const env = implementationEnvironment(worker, ctx, slug, readOnly);

  let base: string;
  let patchPath: string | undefined;
  // pardev creates a new checkout on every launch. Restore the prior work before its worker starts.
  if (task.reviewRounds > 0) {
    if (!task.worktreePath) throw new Error(`Task #${task.id} has no worktree to resume`);
    const tree = openTrustedWorktree(safeItem.project.repoPath, db.validateRepoPath(task.worktreePath));
    base = implementationBase(project, task, tree);
    const patch = readWorktreePatch(tree, base);
    if (patch) {
      patchPath = writeArtifact(ctx, `${slug}.patch`, patch);
    }
  } else {
    base = resolveBaseCommit(safeItem.project.repoPath, project.defaultBranch);
  }

  const prompt = implementationPrompt(db, item, ctx);
  const result = startPardev(safeItem, ctx, {
    slug, base, prompt, env, readOnly,
    ...(patchPath === undefined ? {} : { patchPath }),
  });
  try {
    const meta = join(ctx.pardevHome, ctx.runId, slug);
    const worktreePath = containedWorktree(ctx, safeItem.project.repoPath, slug, result.worktreePath);
    db.markTaskRunning(task.id, {
      worker, orchestrator: ctx.orchestrator, pardevRun: ctx.runId, pardevTask: slug,
      branch: readMetadata(meta, 'branch') || `pardev/${ctx.runId}/${slug}`,
      worktreePath, baseCommit: base,
    }, ctx.now);
    return { ...result, worktreePath };
  } catch (error) {
    throw new StartedWorkerError(error instanceof Error ? error.message : String(error), { cause: error });
  }
}

class StartedWorkerError extends Error {}

/** Later syncs inspect this path, so it must be a registered checkout of the project under a known run root. */
function containedWorktree(ctx: LaunchContext, repo: string, slug: string, reported: string): string {
  const home = realpathSync(ctx.pardevHome);
  if (ctx.pardevBin === undefined) return join(home, ctx.runId, slug, 'worktree-checkout');
  return openExternalCheckout(repo, reported, home);
}

export function openExternalCheckout(repo: string, reported: string, home: string): string {
  const { path } = openTrustedWorktree(repo, reported);
  const roots = [realpathSync(home), externalCheckoutRoot(realpathSync(repo))];
  if (!roots.some((root) => path.startsWith(root + sep))) throw new Error('Worker checkout is outside the run directories.');
  return path;
}

function isolatedExternalRun(ctx: LaunchContext, db: WorkDb, repo: string, slug: string): LaunchContext {
  if (ctx.pardevBin === undefined) return ctx;
  try {
    if (declaresSiblingFileDeps(db.validateRepoPath(repo))) {
      // External pardev checkouts in the same run share a parent.
      return { ...ctx, runId: `${ctx.runId}-${slug}`, prepareSiblings: true };
    }
  } catch {
    // The launcher validates the repo path when it claims the task.
  }
  return ctx;
}

const PREPARE_SIBLINGS_COMMAND = '__tabane-work-prepare-siblings';

export function handlePardevSiblingFileDeps(args: readonly string[]): boolean {
  if (args[0] !== PREPARE_SIBLINGS_COMMAND) return false;
  const [, repo, home, mode = 'siblings'] = args;
  if (args.length > 4 || repo === undefined || home === undefined || !['siblings', 'shared', 'both'].includes(mode)) {
    throw new Error('Invalid dependency job.');
  }
  const checkout = openExternalCheckout(repo, process.cwd(), home);
  const warnings = mode === 'shared' ? [] : prepareSiblingFileDeps(repo, checkout);
  if (mode !== 'siblings') warnings.push(...prepareSharedDependencies(checkout));
  for (const warning of warnings) process.stderr.write(`tabane-work: ${warning}\n`);
  return true;
}

function shellQuote(value: string): string {
  return "'" + value.replaceAll("'", "'\"'\"'") + "'";
}

const MAX_REVIEW_RETRIES = 2;

function reviewRetries(task: TaskRecord): number {
  // The run's task slug persists the retry index without a schema migration.
  return Number(/-retry([1-9][0-9]*)$/.exec(task.reviewPardevTask ?? '')?.[1] ?? 0);
}

export function canDispatchReview(task: TaskRecord): boolean {
  return task.reviewStatus === 'pending'
    || (task.reviewStatus === 'error' && reviewRetries(task) < MAX_REVIEW_RETRIES);
}

function launchReview(db: WorkDb, item: PlannedAssignment, context: LaunchContext): ExecutedTask | null {
  const { task, worker, project } = item;
  if (!canDispatchReview(task)) return null;
  const retryOf = task.reviewStatus === 'error' ? task : undefined;
  const suffix = retryOf ? `-retry${reviewRetries(task) + 1}` : '';
  const slug = `r${task.id}-${task.reviewRounds}${suffix}`;
  const ctx = isolatedExternalRun(context, db, project.repoPath, slug);
  const run = { pardevRun: ctx.runId, pardevTask: slug };
  try {
    db.markReviewRunning(task.id, {
      ...run, worker, workerLimit: ctx.workerLimits[worker], expectedRound: task.reviewRounds, ...(retryOf && { retryOf }),
    }, ctx.now);
  } catch {
    return null; // The planned review or its project slot may already have been claimed.
  }
  try {
    if (!task.worktreePath) throw new Error(`Task #${task.id} has no implementation worktree`);
    const repo = db.validateRepoPath(project.repoPath);
    const tree = openTrustedWorktree(repo, db.validateRepoPath(task.worktreePath));
    const base = implementationBase(project, task, tree);
    const reviewContext = { ...ctx, artifactDir: join(ctx.artifactDir, slug) };
    mkdirSync(reviewContext.artifactDir, { mode: 0o700 });
    const content = readWorktreePatch(tree, base, { forReview: true });
    const patch = writeArtifact(reviewContext, `${slug}.patch`, content);
    const ref = latestReviewBase({ ...project, repoPath: repo });
    const canMerge = ctx.pardevBin === undefined && project.autonomy.local_merge === 'auto';
    const reviewBase = canMerge ? resolveBaseCommit(repo, ref) : ref;
    if (canMerge && reviewBase === base) {
      db.bindReviewPatch(task.id, run, patchDigest(content));
    }
    const reviewInput = ctx.pardevBin === undefined ? LOCAL_REVIEW_PATCH : patch;
    const prompt = [
      ...crossReviewPreface(base, reviewInput, ctx.lang),
      '',
      buildCrossReviewPrompt(project, task, ctx.lang),
    ].join('\n');
    const safeItem = { ...item, project: { ...project, repoPath: repo } };
    return startPardev(safeItem, reviewContext, {
      slug, base: reviewBase, prompt, readOnly: true,
      env: ctx.pardevBin === undefined ? {} : reviewEnvironment(worker, reviewContext, slug),
      ...(ctx.pardevBin === undefined ? { reviewPatch: patch } : {}),
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message.split('\n')[0] : String(error);
    db.markReviewFinished(task.id, {
      reviewStatus: 'error', reviewNotes: `cross-review could not start: ${detail}`, expectedRun: run,
    }, ctx.now);
    return null;
  }
}

interface PardevStart {
  readonly slug: string;
  readonly base: string;
  readonly prompt: string;
  readonly env: NodeJS.ProcessEnv;
  readonly readOnly: boolean;
  readonly patchPath?: string;
  readonly reviewPatch?: string;
}

function startPardev(item: LauncherInput, ctx: LaunchContext, start: PardevStart): ExecutedTask {
  const { project, task, worker } = item;
  const { slug, base, prompt, env } = start;
  const promptPath = writeArtifact(ctx, `${slug}.md`, prompt);
  const metadata = join(ctx.pardevHome, ctx.runId, slug);
  const shareDeps = project.autonomy.run_tests === 'auto';
  if (ctx.pardevBin === undefined) {
    const script = process.argv[1];
    if (script === undefined) throw new Error('Run tabane-work from its installed CLI to launch local workers.');
    startLocalWorker(script, {
      repo: project.repoPath, base, branch: `pardev/${ctx.runId}/${slug}`, worker, promptPath, metadata,
      worktree: join(metadata, 'worktree-checkout'),
      readOnly: start.readOnly, shareDeps,
      ...(ctx.agyModel === undefined ? {} : { agyModel: ctx.agyModel }),
      ...(start.patchPath === undefined ? {} : { patchPath: start.patchPath }),
      ...(start.reviewPatch === undefined ? {} : { reviewPatch: start.reviewPatch }),
    });
  } else {
    const shared = !start.readOnly && shareDeps && process.env.TABANE_WORK_SHARED_DEPS !== '0';
    const mode = ctx.prepareSiblings ? (shared ? 'both' : 'siblings') : shared ? 'shared' : undefined;
    const setup = externalSetup(project.repoPath, ctx, start, mode);
    const executable = resolveExecutable(ctx.pardevBin);
    const temporary = createWorkerTmp(metadata, 'external');
    try {
      execFileSync(executable, ['add', project.repoPath, ctx.runId, slug, worker, promptPath, base], {
        env: { ...env, PARDEV_SETUP: setup, TMPDIR: temporary }, encoding: 'utf-8', stdio: ['ignore', 'pipe', mode ? 'inherit' : 'pipe'],
        timeout: shared ? COMMAND_TIMEOUT_MS + 30_000 : 30_000,
      });
    } catch (error) {
      discardWorkerTmp(temporary, metadata);
      throw error;
    }
    confirmWorkerTmp(metadata, temporary);
  }
  return {
    taskId: task.id, projectId: project.id, worker, pardevRun: ctx.runId, pardevTask: slug,
    worktreePath: readMetadata(metadata, 'worktree'),
  };
}

function externalSetup(repo: string, ctx: LaunchContext, start: PardevStart, mode?: string): string | undefined {
  const commands: string[] = [];
  if (start.patchPath !== undefined) {
    const args = ['git', ...SAFE_GIT_ARGS, 'apply', '--whitespace=nowarn', '--', start.patchPath];
    commands.push(`${args.map(shellQuote).join(' ')} || exit $?`);
  }
  if (mode) {
    const entry = process.argv[1];
    if (entry === undefined) throw new Error('Run tabane-work from its installed CLI to prepare dependencies.');
    const args = [process.execPath, realpathSync(entry), PREPARE_SIBLINGS_COMMAND, repo, ctx.pardevHome, mode];
    commands.push(`${args.map(shellQuote).join(' ')} || exit $?`);
  }
  if (commands.length === 0) return start.env.PARDEV_SETUP;
  return [...commands, start.env.PARDEV_SETUP ?? ''].join('\n');
}

function writeArtifact(ctx: LaunchContext, name: string, content: string, mode = 0o600): string {
  const path = join(ctx.artifactDir, name);
  writeFileSync(path, content, { flag: 'wx', mode });
  return path;
}

/** The external runner splits PARDEV_CLAUDE_ARGS on spaces, so the sandbox settings travel as a file. */
function implementationEnvironment(
  worker: WorkerName, ctx: LaunchContext, slug: string, readOnly: boolean,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...withCacheEnvironment('worker'), PARDEV_HOME: ctx.pardevHome };
  delete env.PARDEV_AGY_YOLO;
  if (worker !== 'claude' || ctx.pardevBin === undefined) return env;
  const settings = writeArtifact(ctx, `${slug}-claude-settings.json`, CLAUDE_SANDBOX_SETTINGS);
  if (/\s/.test(settings)) throw new Error('Claude sandbox settings path must not contain whitespace.');
  return { ...localWorkerEnv(worker, env), PARDEV_CLAUDE_ARGS: claudeWorkerArgs(readOnly, settings).join(' ') };
}

function reviewEnvironment(worker: WorkerName, ctx: LaunchContext, slug: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...withCacheEnvironment('worker'),
    PARDEV_HOME: ctx.pardevHome,
    PARDEV_SETUP: '',
    TABANE_REVIEW_ARTIFACTS: ctx.artifactDir,
  };
  delete env.PARDEV_AGY_YOLO;
  if (worker === 'codex') {
    env.TABANE_REVIEW_BIN = resolveExecutable(env.PARDEV_CODEX ?? 'codex');
    env.PARDEV_CODEX_ARGS = CODEX_NEVER_APPROVE.join(' ');
    env.PARDEV_CODEX = writeArtifact(ctx, `${slug}-codex`, CODEX_REVIEW, 0o700);
  } else if (worker === 'claude') {
    env.TABANE_REVIEW_BIN = resolveExecutable(env.PARDEV_CLAUDE ?? 'claude');
    env.PARDEV_CLAUDE_ARGS = claudeWorkerArgs(true, CLAUDE_SANDBOX_SETTINGS).join(' ');
    env.PARDEV_CLAUDE = writeArtifact(ctx, `${slug}-claude`, CLAUDE_REVIEW, 0o700);
  } else {
    env.TABANE_REVIEW_BIN = resolveExecutable(env.PARDEV_AGY ?? 'agy');
    if (ctx.agyModel === undefined) delete env.AGY_DELEGATE_MODEL;
    else env.AGY_DELEGATE_MODEL = ctx.agyModel;
    env.TABANE_REVIEW_PROMPT = join(ctx.artifactDir, slug + '.md');
    env.PARDEV_AGY = writeArtifact(ctx, `${slug}-agy`, AGY_REVIEW, 0o700);
  }
  return env;
}

// pardev currently hard-codes workspace-write for Codex and offers no agy plan-mode flag.
const REVIEW_HEADER = [
  '#!/usr/bin/env bash',
  'set -eu',
  // Capture the PID and process group before exec, independently of the external launcher's metadata.
  '(set -C; group=$(/bin/ps -o pgid= -p "$$" 2>/dev/null || true); printf "%s %s" "$$" "${group//[^0-9]/}" > "$TMPDIR.pid")',
];

const CODEX_REVIEW = [
  ...REVIEW_HEADER,
  'args=()',
  'restricted=0',
  'while (( $# )); do',
  '  if [[ "$1" == --sandbox ]]; then args+=(--sandbox read-only --ignore-rules); restricted=1; shift 2;',
  '  else args+=("$1"); shift; fi',
  'done',
  'if [[ "$restricted" == 0 ]]; then echo "pardev did not supply a Codex sandbox flag" >&2; exit 1; fi',
  'exec "$TABANE_REVIEW_BIN" "${args[@]}"',
].join('\n');

const CLAUDE_REVIEW = [
  ...REVIEW_HEADER,
  'exec "$TABANE_REVIEW_BIN" "$@" --add-dir "$TABANE_REVIEW_ARTIFACTS"',
].join('\n');

const AGY_REVIEW = [
  ...REVIEW_HEADER,
  'exec "$TABANE_REVIEW_BIN" --mode plan --sandbox' +
    ' --add-dir "$TABANE_REVIEW_ARTIFACTS" ${AGY_DELEGATE_MODEL:+--model "$AGY_DELEGATE_MODEL"}' +
    ' --print-timeout "${AGY_PRINT_TIMEOUT:-60m}" --print "Read the task file $TABANE_REVIEW_PROMPT first. It is your whole task; follow it exactly."',
].join('\n');
