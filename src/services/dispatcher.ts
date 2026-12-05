import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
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
  selectWorker,
  type BudgetSummary,
  type WorkerName,
} from '../domain/budget.ts';
import type { ProjectRecord, TaskRecord, WorkDb } from '../store/work-db.ts';

export interface PlannedAssignment {
  readonly task: TaskRecord;
  readonly project: ProjectRecord;
  readonly worker: WorkerName;
  readonly reason: string;
}

export interface DispatchPlan {
  readonly promotedTaskIds: readonly number[];
  readonly assignments: readonly PlannedAssignment[];
  readonly autoScanProjects: readonly string[];
  readonly skippedReasons: readonly string[];
}

export interface PlanDispatchOptions {
  readonly now?: Date;
  readonly maxDispatch?: number;
  readonly timeZone?: string;
  readonly allowAutoScan?: boolean;
  readonly scanCooldownHours?: number;
}

const DEFAULT_SCAN_COOLDOWN_HOURS = 6;

function scanCooldownElapsed(project: ProjectRecord, now: Date, cooldownHours: number): boolean {
  if (!project.lastScannedAt) return true;
  const elapsedHours = (now.getTime() - Date.parse(project.lastScannedAt)) / 3_600_000;
  return elapsedHours >= cooldownHours;
}

export function planDispatch(
  db: WorkDb,
  budget: BudgetSummary,
  options: PlanDispatchOptions = {},
): DispatchPlan {
  const now = options.now ?? new Date();
  const timeZone = options.timeZone ?? 'Asia/Tokyo';
  const maxDispatch = options.maxDispatch ?? Math.max(1, budget.totalConcurrency);
  const scanCooldownHours = options.scanCooldownHours ?? DEFAULT_SCAN_COOLDOWN_HOURS;

  const promoted = db.autoPromotePending(now);
  const skippedReasons: string[] = [];

  if (budget.mode === 'stop') {
    return {
      promotedTaskIds: promoted.map((t) => t.id),
      assignments: [],
      autoScanProjects: [],
      skippedReasons: ['all CLI workers reached hard stop threshold'],
    };
  }

  const projects = db.listProjects();
  const projectMap = new Map(projects.map((p) => [p.id, p]));
  const runningPerProject = new Map<string, number>();
  const runningPerWorker = new Map<WorkerName, number>();

  for (const project of projects) {
    runningPerProject.set(project.id, db.countRunningTasksByProject(project.id));
  }
  for (const w of ['claude', 'codex', 'agy'] as const) {
    runningPerWorker.set(w, db.countRunningTasksByWorker(w));
  }

  const readyTasks = db
    .listTasks({ status: 'ready' })
    .toSorted((a, b) => {
      const pa = projectMap.get(a.projectId)?.priority ?? 0;
      const pb = projectMap.get(b.projectId)?.priority ?? 0;
      return pb + b.priority - (pa + a.priority) || a.id - b.id;
    });

  const assignments: PlannedAssignment[] = [];
  for (const task of readyTasks) {
    if (assignments.length >= maxDispatch) break;
    const project = projectMap.get(task.projectId);
    if (!project || !project.enabled) {
      skippedReasons.push(`task #${task.id}: project ${task.projectId} is disabled`);
      continue;
    }
    if (isInQuietHours(now, project.quietHours, timeZone)) {
      skippedReasons.push(`task #${task.id}: project ${project.id} is in quiet hours`);
      continue;
    }
    const projRunning = runningPerProject.get(project.id) ?? 0;
    if (projRunning >= project.concurrency) {
      skippedReasons.push(`task #${task.id}: project ${project.id} concurrency (${project.concurrency}) full`);
      continue;
    }

    const picked = pickAvailableWorker(budget, task, runningPerWorker);
    if (!picked) {
      skippedReasons.push(`task #${task.id}: no worker capacity left under 95% pacing cap`);
      continue;
    }

    assignments.push({ task, project, worker: picked.worker, reason: picked.reason });
    runningPerProject.set(project.id, projRunning + 1);
    runningPerWorker.set(picked.worker, (runningPerWorker.get(picked.worker) ?? 0) + 1);
  }

  const autoScanProjects: string[] = [];
  const hasSlackForScan = budget.mode === 'accelerate' || budget.totalSlack >= 15;
  if (options.allowAutoScan && assignments.length === 0 && hasSlackForScan) {
    for (const project of projects) {
      if (autoScanProjects.length >= maxDispatch) break;
      if (!project.enabled) continue;
      if (isInQuietHours(now, project.quietHours, timeZone)) continue;
      if ((runningPerProject.get(project.id) ?? 0) >= project.concurrency) continue;
      if (!scanCooldownElapsed(project, now, scanCooldownHours)) continue;
      autoScanProjects.push(project.id);
    }
  }

  return {
    promotedTaskIds: promoted.map((t) => t.id),
    assignments,
    autoScanProjects,
    skippedReasons,
  };
}

function pickAvailableWorker(
  budget: BudgetSummary,
  task: TaskRecord,
  runningPerWorker: ReadonlyMap<WorkerName, number>,
): { readonly worker: WorkerName; readonly reason: string } | null {
  const filteredWorkers = {
    claude: adjustWorkerCap(budget.workers.claude, runningPerWorker.get('claude') ?? 0),
    codex: adjustWorkerCap(budget.workers.codex, runningPerWorker.get('codex') ?? 0),
    agy: adjustWorkerCap(budget.workers.agy, runningPerWorker.get('agy') ?? 0),
  };
  const adjustedBudget: BudgetSummary = { ...budget, workers: filteredWorkers };
  return selectWorker(adjustedBudget, task.kind, task.preferredWorker);
}

function adjustWorkerCap(
  worker: BudgetSummary['workers'][WorkerName],
  running: number,
): BudgetSummary['workers'][WorkerName] {
  if (worker.blocked || running >= worker.recommendedConcurrency) {
    return { ...worker, blocked: true, recommendedConcurrency: 0 };
  }
  return worker;
}

export function buildTaskPrompt(project: ProjectRecord, task: TaskRecord): string {
  const verifyLines: string[] = [];
  if (project.testCommand) verifyLines.push(`- テスト: \`${project.testCommand}\``);
  if (project.lintCommand) verifyLines.push(`- Lint: \`${project.lintCommand}\``);
  const verifySection =
    verifyLines.length > 0 ? verifyLines.join('\n') : '- リポジトリの標準テスト・型チェックを実行すること';

  return [
    `# タスク #${task.id}: ${task.title}`,
    '',
    `- プロジェクト: ${project.id} (${project.repoPath})`,
    `- 種別: ${task.kind} / カテゴリ: ${task.category} / リスク: ${task.risk}`,
    `- 許可範囲: worktree 内の編集と検証のみ（push / merge / deploy / マイグレーション / 保護対象の変更は禁止）`,
    '',
    '## 依頼内容',
    task.description || task.title,
    '',
    '## 完了条件',
    verifySection,
    '- 変更したファイル・検証結果・残る懸念を簡潔に報告すること。',
    '- commit は不要（親が差分検証後に `pardev merge` で取り込む）。',
  ].join('\n');
}

export function buildAutoScanPrompt(project: ProjectRecord): string {
  return [
    `# 改善スキャンと新規タスク提案 (${project.id})`,
    '',
    `リポジトリ \`${project.repoPath}\` を読み取り専用で調査し、価値の高い改善点・未テスト領域・バグ要因・次期機能提案を最大3件まで抽出してください。`,
    '',
    '## ルール',
    '- このタスクではソースコードを直接編集・作成しないこと。',
    '- 根拠のない抽象論や大規模リライトは提案しないこと。',
    '- 回答の末尾に、以下の形式の JSON 配列を ```json ... ``` コードブロックで必ず出力すること（0件なら `[]`）。',
    '',
    '```json',
    '[',
    '  {',
    '    "title": "具体的なタスクタイトル",',
    '    "description": "対象ファイル・根拠・完了条件",',
    '    "category": "test | lint | typecheck | docs | refactor-safe | bugfix | feature | security | dependency",',
    '    "risk": "low | medium | high",',
    '    "priority": 60',
    '  }',
    ']',
    '```',
  ].join('\n');
}

const proposalItemSchema = z.object({
  title: z.string().min(3).max(160),
  description: z.string().max(2000).default(''),
  category: z.enum(TASK_CATEGORIES).default('feature'),
  risk: z.enum(TASK_RISKS).default('medium'),
  priority: z.number().int().min(1).max(100).default(50),
});

export interface ParsedProposal {
  readonly title: string;
  readonly description: string;
  readonly category: TaskCategory;
  readonly risk: TaskRisk;
  readonly priority: number;
}

export function parseProposalsFromOutput(text: string): readonly ParsedProposal[] {
  const blocks = [...text.matchAll(/```json\s*([\s\S]*?)```/gi)];
  const candidates = blocks.length > 0 ? blocks.map((m) => m[1] ?? '').reverse() : [text.trim()];
  for (const raw of candidates) {
    try {
      const parsed = JSON.parse(raw);
      const checked = z.array(proposalItemSchema).max(5).safeParse(parsed);
      if (checked.success) return checked.data;
    } catch {
      continue;
    }
  }
  return [];
}

export interface ExecutedTask {
  readonly taskId: number;
  readonly projectId: string;
  readonly worker: WorkerName;
  readonly pardevRun: string;
  readonly pardevTask: string;
  readonly worktreePath: string;
}

export function executeDispatchPlan(
  db: WorkDb,
  plan: DispatchPlan,
  options: {
    readonly orchestrator: string;
    readonly budget?: BudgetSummary;
    readonly pardevBin?: string;
    readonly pardevHome?: string;
    readonly stateDir?: string;
    readonly now?: Date;
  },
): readonly ExecutedTask[] {
  const now = options.now ?? new Date();
  const pardevBin = options.pardevBin ?? join(homedir(), '.local/bin/pardev');
  const pardevHome = options.pardevHome ?? join(homedir(), '.local/state/pardev');
  const promptDir = join(options.stateDir ?? join(homedir(), '.local/state/tabane'), 'prompts');
  mkdirSync(promptDir, { recursive: true, mode: 0o700 });

  const runId = `tw-${now.toISOString().replace(/[-:TZ.]/g, '').slice(0, 14)}`;
  const started: ExecutedTask[] = [];

  for (const item of plan.assignments) {
    started.push(
      launchTaskOnPardev(db, item.project, item.task, {
        worker: item.worker,
        orchestrator: options.orchestrator,
        runId,
        promptText: buildTaskPrompt(item.project, item.task),
        pardevBin,
        pardevHome,
        promptDir,
        now,
      }),
    );
  }

  for (const projectId of plan.autoScanProjects) {
    const project = db.getProject(projectId);
    if (!project) continue;
    const picked = options.budget ? selectWorker(options.budget, 'propose') : null;
    const worker: WorkerName = picked?.worker ?? 'agy';
    const scanTask = db.createTask(
      {
        projectId: project.id,
        title: `改善スキャンと新規タスク提案 (${project.id})`,
        description: '余剰枠による自動監査と改善提案の抽出',
        kind: 'propose',
        category: 'docs',
        risk: 'low',
        priority: 40,
        proposed: false,
        preferredWorker: worker,
        createdBy: options.orchestrator,
      },
      now,
    );
    db.touchProjectScanned(project.id, now);
    started.push(
      launchTaskOnPardev(db, project, scanTask, {
        worker,
        orchestrator: options.orchestrator,
        runId,
        promptText: buildAutoScanPrompt(project),
        pardevBin,
        pardevHome,
        promptDir,
        now,
      }),
    );
  }

  return started;
}

function launchTaskOnPardev(
  db: WorkDb,
  project: ProjectRecord,
  task: TaskRecord,
  ctx: {
    readonly worker: WorkerName;
    readonly orchestrator: string;
    readonly runId: string;
    readonly promptText: string;
    readonly pardevBin: string;
    readonly pardevHome: string;
    readonly promptDir: string;
    readonly now: Date;
  },
): ExecutedTask {
  const taskSlug = `t${task.id}`;
  const promptPath = join(ctx.promptDir, `${ctx.runId}-${taskSlug}.md`);
  writeFileSync(promptPath, ctx.promptText, { mode: 0o600 });

  const env: NodeJS.ProcessEnv = { ...process.env, PARDEV_HOME: ctx.pardevHome };
  if (ctx.worker === 'agy' && task.kind !== 'propose' && task.kind !== 'research') {
    env.PARDEV_AGY_YOLO = '1';
  }
  execFileSync(
    ctx.pardevBin,
    ['add', project.repoPath, ctx.runId, taskSlug, ctx.worker, promptPath, project.defaultBranch],
    { env, encoding: 'utf-8' },
  );

  const taskMetaDir = join(ctx.pardevHome, ctx.runId, taskSlug);
  const branch = readTrimmed(join(taskMetaDir, 'branch')) || `pardev/${ctx.runId}/${taskSlug}`;
  const worktreePath = readTrimmed(join(taskMetaDir, 'worktree'));

  db.markTaskRunning(
    task.id,
    {
      worker: ctx.worker,
      orchestrator: ctx.orchestrator,
      pardevRun: ctx.runId,
      pardevTask: taskSlug,
      branch,
      worktreePath,
    },
    ctx.now,
  );
  return {
    taskId: task.id,
    projectId: project.id,
    worker: ctx.worker,
    pardevRun: ctx.runId,
    pardevTask: taskSlug,
    worktreePath,
  };
}

export interface SyncedTaskResult {
  readonly taskId: number;
  readonly status: 'running' | 'review' | 'done' | 'failed';
  readonly verificationSummary: string;
}

export function syncRunningTasks(
  db: WorkDb,
  options: { readonly pardevHome?: string; readonly now?: Date } = {},
): readonly SyncedTaskResult[] {
  const now = options.now ?? new Date();
  const pardevHome = options.pardevHome ?? join(homedir(), '.local/state/pardev');
  const running = db.listTasks({ status: 'running' });
  const results: SyncedTaskResult[] = [];

  for (const task of running) {
    if (!task.pardevRun || !task.pardevTask) continue;
    const metaDir = join(pardevHome, task.pardevRun, task.pardevTask);
    const statePath = join(metaDir, 'state');
    const initialState = readTrimmed(statePath);
    const missingPid = initialState === 'running' ? findMissingWorkerPid(metaDir) : null;
    // A worker can write its final state and exit between the read and the PID probe.
    const state = missingPid === null ? initialState : readTrimmed(statePath);
    const deadPid = state === 'running' ? missingPid : null;
    if (state === '' || (state === 'running' && deadPid === null)) {
      results.push({ taskId: task.id, status: 'running', verificationSummary: 'still running' });
      continue;
    }
    results.push(syncFinishedTask(db, task, { metaDir, deadPid, now }));
  }

  return results;
}

const workerPidSchema = z.string().regex(/^[1-9]\d*$/).transform(Number).pipe(z.int32().positive());

function findMissingWorkerPid(metaDir: string): number | null {
  const pid = workerPidSchema.safeParse(readTrimmed(join(metaDir, 'pid')));
  if (!pid.success) return null;

  try {
    process.kill(pid.data, 0);
  } catch (error) {
    if (error instanceof Error && 'code' in error) {
      if (error.code === 'ESRCH') return pid.data;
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
): SyncedTaskResult {
  const exitCode = deadPid === null ? Number(readTrimmed(join(metaDir, 'exit')) || '1') : 1;
  const fullResultText = readTrimmed(join(metaDir, 'result.md'));
  const project = db.getProject(task.projectId);
  const diffStat =
    task.worktreePath && existsSync(task.worktreePath) ? readGitDiffStat(task.worktreePath) : '';

  let verificationSummary = deadPid === null ? `worker exited ${exitCode}` : `worker PID ${deadPid} no longer exists`;
  let verifyPassed = exitCode === 0;

  if (verifyPassed && task.kind === 'propose') {
    const registered = registerProposals(db, task, fullResultText, now);
    verificationSummary = `registered ${registered} proposals from scan`;
  } else if (
    verifyPassed && project?.testCommand && task.worktreePath && existsSync(task.worktreePath) && diffStat.length > 0
  ) {
    const check = spawnSync('bash', ['-lc', project.testCommand], {
      cwd: task.worktreePath,
      encoding: 'utf-8',
      timeout: 300_000,
    });
    verifyPassed = check.status === 0;
    verificationSummary = verifyPassed
      ? `verified: ${project.testCommand}`
      : `verify failed (${check.status ?? 'timeout'}): ${project.testCommand}`;
  }

  const nextStatus = !verifyPassed
    ? 'failed'
    : task.kind === 'propose' || diffStat.length === 0
      ? 'done'
      : 'review';
  db.markTaskFinished(task.id, {
    status: nextStatus,
    resultSummary: fullResultText.slice(0, 1500) || verificationSummary,
    verificationSummary,
    exitCode,
    diffStat,
  }, now);
  return { taskId: task.id, status: nextStatus, verificationSummary };
}

function registerProposals(db: WorkDb, sourceTask: TaskRecord, output: string, now: Date): number {
  const proposals = parseProposalsFromOutput(output);
  if (proposals.length === 0) return 0;
  const existingTitles = new Set(
    db
      .listTasks({ projectId: sourceTask.projectId })
      .filter((t) => t.status !== 'rejected')
      .map((t) => t.title.toLowerCase()),
  );
  let count = 0;
  for (const item of proposals) {
    if (existingTitles.has(item.title.toLowerCase())) continue;
    db.createTask(
      {
        projectId: sourceTask.projectId,
        title: item.title,
        description: item.description,
        kind: 'implement',
        category: item.category,
        risk: item.risk,
        priority: item.priority,
        proposed: true,
        createdBy: `auto-scan:${sourceTask.assignedWorker ?? 'worker'}`,
      },
      now,
    );
    existingTitles.add(item.title.toLowerCase());
    count += 1;
  }
  return count;
}

function readTrimmed(path: string): string {
  return existsSync(path) ? readFileSync(path, 'utf-8').trim() : '';
}

function readGitDiffStat(worktreePath: string): string {
  const res = spawnSync('git', ['-C', worktreePath, 'status', '--porcelain'], {
    encoding: 'utf-8',
  });
  if (res.status !== 0) return '';
  const lines = res.stdout.trim().split('\n').filter(Boolean);
  return lines.length === 0 ? '' : `${lines.length} files changed`;
}
