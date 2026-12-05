import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { selectWorker, type BudgetSummary, type WorkerName } from '../domain/budget.ts';
import type { WorkDb } from '../store/work-db.ts';
import { buildAutoScanPrompt, buildCrossReviewPrompt, buildTaskPrompt } from './dispatch-prompts.ts';
import type { DispatchPlan, PlannedAssignment } from './dispatcher.ts';
import { implementationBase, latestReviewBase, readMetadata, readWorktreePatch } from './pardev-worktree.ts';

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
  readonly budget?: BudgetSummary;
  readonly pardevBin?: string;
  readonly pardevHome?: string;
  readonly stateDir?: string;
  readonly now?: Date;
}

interface LaunchContext {
  readonly orchestrator: string;
  readonly pardevBin: string;
  readonly pardevHome: string;
  readonly artifactDir: string;
  readonly runId: string;
  readonly now: Date;
}

export function executeDispatchPlan(db: WorkDb, plan: DispatchPlan, options: DispatchOptions): readonly ExecutedTask[] {
  const now = options.now ?? new Date();
  const runId = `tw-${now.toISOString().replace(/[-:]/g, '').slice(0, 15)}-${randomUUID().slice(0, 8)}`;
  const ctx: LaunchContext = {
    orchestrator: options.orchestrator,
    pardevBin: options.pardevBin ?? join(homedir(), '.local/bin/pardev'),
    pardevHome: options.pardevHome ?? process.env.PARDEV_HOME ?? join(homedir(), '.local/state/pardev'),
    artifactDir: join(options.stateDir ?? join(homedir(), '.local/state/tabane'), 'prompts', runId),
    runId, now,
  };
  if (plan.reviewAssignments.length + plan.assignments.length + plan.autoScanProjects.length === 0) return [];
  mkdirSync(ctx.artifactDir, { recursive: true, mode: 0o700 });
  const started: ExecutedTask[] = [];

  for (const item of plan.reviewAssignments) {
    const review = launchReview(db, item, ctx);
    if (review) started.push(review);
  }

  for (const item of plan.assignments) started.push(launchImplementation(db, item, ctx));

  for (const projectId of plan.autoScanProjects) {
    const project = db.getProject(projectId);
    if (!project) continue;
    const worker = plan.autoScanWorkers?.[projectId]
      ?? (options.budget && selectWorker(options.budget, 'propose')?.worker) ?? 'agy';
    const task = db.createTask({
      projectId, title: `改善スキャンと新規タスク提案 (${project.id})`,
      description: '余剰枠による自動監査と改善提案の抽出',
      kind: 'propose', category: 'docs', risk: 'low', priority: 40, proposed: false,
      preferredWorker: worker, createdBy: options.orchestrator,
    }, now);
    started.push(launchImplementation(db, { task, project, worker, prompt: buildAutoScanPrompt(project) }, ctx));
    db.touchProjectScanned(projectId, now);
  }
  return started;
}

type LauncherInput = Pick<PlannedAssignment, 'project' | 'task' | 'worker'>;

function launchImplementation(
  db: WorkDb,
  item: LauncherInput & { readonly prompt?: string },
  ctx: LaunchContext,
): ExecutedTask {
  const { project, task, worker } = item;
  const slug = `t${task.id}`;
  const env: NodeJS.ProcessEnv = { ...process.env, PARDEV_HOME: ctx.pardevHome };
  if (worker === 'agy' && task.kind !== 'propose' && task.kind !== 'research') {
    env.PARDEV_AGY_YOLO = '1';
  } else {
    delete env.PARDEV_AGY_YOLO;
  }

  let base = project.defaultBranch;
  // pardev creates a new checkout on every launch. Restore the prior work before its worker starts.
  if (task.reviewRounds > 0) {
    if (!task.worktreePath) throw new Error(`Task #${task.id} has no worktree to resume`);
    base = implementationBase(project, task, ctx.pardevHome);
    const patch = readWorktreePatch(task.worktreePath, base);
    if (patch) {
      const path = writeArtifact(ctx, `${slug}.patch`, patch);
      env.PARDEV_SETUP = `git apply --whitespace=nowarn -- ${shellQuote(path)} || exit $?\n${env.PARDEV_SETUP ?? DEFAULT_SETUP}`;
    }
  }

  const prompt = item.prompt ?? buildTaskPrompt(project, task);
  const result = startPardev(item, ctx, { slug, base, prompt, env });
  const meta = join(ctx.pardevHome, ctx.runId, slug);
  db.markTaskRunning(task.id, {
    worker, orchestrator: ctx.orchestrator, pardevRun: ctx.runId, pardevTask: slug,
    branch: readMetadata(meta, 'branch') || `pardev/${ctx.runId}/${slug}`,
    worktreePath: result.worktreePath,
  }, ctx.now);
  return result;
}

const DEFAULT_SETUP = [
  'if [ -f pnpm-lock.yaml ]; then pnpm install --frozen-lockfile --prefer-offline;',
  'elif [ -f package-lock.json ]; then npm ci --prefer-offline --no-audit --no-fund; fi',
].join(' ');

function shellQuote(value: string): string {
  return "'" + value.replaceAll("'", "'\"'\"'") + "'";
}

function launchReview(db: WorkDb, item: PlannedAssignment, ctx: LaunchContext): ExecutedTask | null {
  const { task, worker, project } = item;
  const slug = `r${task.id}-${task.reviewRounds}`;
  const run = { pardevRun: ctx.runId, pardevTask: slug };
  db.markReviewRunning(task.id, { ...run, worker, expectedRound: task.reviewRounds }, ctx.now);
  try {
    if (!task.worktreePath) throw new Error(`Task #${task.id} has no implementation worktree`);
    const base = implementationBase(project, task, ctx.pardevHome);
    const patch = writeArtifact(ctx, `${slug}.patch`, readWorktreePatch(task.worktreePath, base));
    const prompt = [
      `実装開始時のベース: ${base}`,
      `レビュー対象の git diff（追跡済み・未追跡ファイルを含む）: ${patch}`,
      '',
      buildCrossReviewPrompt(project, task),
    ].join('\n');
    return startPardev(item, ctx, {
      slug, base: latestReviewBase(project), prompt, env: reviewEnvironment(item, ctx, slug),
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message.split('\n')[0] : String(error);
    db.markReviewFinished(task.id, {
      reviewStatus: 'needs_fix', reviewNotes: `cross-review could not start: ${detail}`, expectedRun: run,
    }, ctx.now);
    return null;
  }
}

interface PardevStart {
  readonly slug: string;
  readonly base: string;
  readonly prompt: string;
  readonly env: NodeJS.ProcessEnv;
}

function startPardev(item: LauncherInput, ctx: LaunchContext, start: PardevStart): ExecutedTask {
  const { project, task, worker } = item;
  const { slug, base, prompt, env } = start;
  const promptPath = writeArtifact(ctx, `${slug}.md`, prompt);
  execFileSync(ctx.pardevBin, ['add', project.repoPath, ctx.runId, slug, worker, promptPath, base], {
    env, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'],
  });
  return {
    taskId: task.id, projectId: project.id, worker, pardevRun: ctx.runId, pardevTask: slug,
    worktreePath: readMetadata(join(ctx.pardevHome, ctx.runId, slug), 'worktree'),
  };
}

function writeArtifact(ctx: LaunchContext, name: string, content: string, mode = 0o600): string {
  const path = join(ctx.artifactDir, name);
  writeFileSync(path, content, { flag: 'wx', mode });
  return path;
}

function reviewEnvironment(item: PlannedAssignment, ctx: LaunchContext, slug: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PARDEV_HOME: ctx.pardevHome,
    PARDEV_SETUP: '',
    TABANE_REVIEW_SOURCE: item.task.worktreePath ?? '',
    TABANE_REVIEW_ARTIFACTS: ctx.artifactDir,
  };
  delete env.PARDEV_AGY_YOLO;
  if (item.worker === 'codex') {
    env.TABANE_REVIEW_BIN = env.PARDEV_CODEX ?? join(homedir(), '.local/bin/codex');
    env.PARDEV_CODEX_ARGS = '--ask-for-approval never';
    env.PARDEV_CODEX = writeArtifact(ctx, `${slug}-codex`, CODEX_REVIEW, 0o700);
  } else if (item.worker === 'claude') {
    env.TABANE_REVIEW_BIN = env.PARDEV_CLAUDE ?? join(homedir(), '.local/bin/claude');
    env.PARDEV_CLAUDE_ARGS = '--restricted --permission-mode dontAsk --tools Read,Grep,Glob';
    env.PARDEV_CLAUDE = writeArtifact(ctx, `${slug}-claude`, CLAUDE_REVIEW, 0o700);
  } else {
    env.PARDEV_AGY = writeArtifact(ctx, `${slug}-agy`, AGY_REVIEW, 0o700);
  }
  return env;
}

// pardev currently hard-codes workspace-write for Codex and offers no agy plan-mode flag.
const CODEX_REVIEW = [
  '#!/usr/bin/env bash',
  'set -eu',
  'args=()',
  'restricted=0',
  'while (( $# )); do',
  '  if [[ "$1" == --sandbox ]]; then args+=(--sandbox read-only); restricted=1; shift 2;',
  '  else args+=("$1"); shift; fi',
  'done',
  'if [[ "$restricted" == 0 ]]; then echo "pardev did not supply a Codex sandbox flag" >&2; exit 1; fi',
  'exec "$TABANE_REVIEW_BIN" "${args[@]}"',
].join('\n');

const CLAUDE_REVIEW = [
  '#!/usr/bin/env bash',
  'set -eu',
  'exec "$TABANE_REVIEW_BIN" "$@" --add-dir "$TABANE_REVIEW_SOURCE" "$TABANE_REVIEW_ARTIFACTS"',
].join('\n');

const AGY_REVIEW = [
  '#!/usr/bin/env bash',
  'set -eu',
  'exec agy --mode plan --sandbox --disable-slash-commands --add-dir "$TABANE_REVIEW_SOURCE"' +
    ' --add-dir "$TABANE_REVIEW_ARTIFACTS" --model "${AGY_DELEGATE_MODEL:-Gemini 4 Neon (High)}"' +
    ' --print-timeout "${AGY_PRINT_TIMEOUT:-60m}" --print "$1"',
].join('\n');
