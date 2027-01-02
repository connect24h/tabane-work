import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readSync, statSync } from 'node:fs';
import type { Server } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { defaultDbPath, defaultStateDir, loadLocalConfig, type LocalConfig } from '../config/local-config.ts';
import {
  DEFAULT_AUTONOMY,
  TASK_CATEGORIES,
  TASK_RISKS,
  type TaskCategory,
  type TaskRisk,
} from '../domain/autonomy.ts';
import {
  TASK_KINDS,
  WORKER_NAMES,
  bindWorkerAccounts,
  budgetPolicyForPace,
  evaluateBudget,
  isActiveQuotaWindow,
  selectWorker,
  type BudgetSummary,
  type TaskKind,
  type WorkerName,
} from '../domain/budget.ts';
import { taskEnvironment, verifyEnvironment } from '../config/task-environment.ts';
import { renderWorkBoard } from '../render/work-board.ts';
import { handleProjectAllocate } from './allocation-cli.ts';
import { handleGoal, handleTaskLink, parseGoalId } from './goal-cli.ts';
import { requiredCheckSchema } from '../domain/required-check.ts';
import { mergeLocal } from '../services/local-merge.ts';
import { handleMorning } from './morning-cli.ts';
import { handleInbox } from './inbox-cli.ts';
import { handleResults } from './results-cli.ts';
import { handleTrace, weeklyTrace } from './trace-cli.ts';
import { terminalSafe } from '../render/terminal-text.ts';
import {
  autoApproveProposals,
  CONSERVE_PACE_REASON,
  executeDispatchPlan,
  expireStaleLaunches,
  planDispatch,
  syncRunningReviews,
  syncRunningTasks,
} from '../services/dispatcher.ts';
import { boardActionToken, createBoardActionsServer, loadBoardActionsSecret } from '../services/board-actions.ts';
import { pruneCache } from '../services/cache-dirs.ts';
import { describeCleanupItem, planCleanup, runCleanup, summarizeCleanup } from '../services/cleanup.ts';
import { buildTaskPrompt } from '../services/dispatch-prompts.ts';
import { MAX_GIT_OUTPUT_BYTES, SAFE_GIT_ARGS } from '../services/git-safety.ts';
import {
  evaluateLimits, measureCheckoutDisks, readAvailableMemoryMB, type DiskReading, type LimitsReport,
} from '../services/limits.ts';
import { importPlatformManifests } from '../services/importer.ts';
import { detectInteractiveWorkers, isRepoRecentlyActive } from '../services/interactive.ts';
import { implementationBase, openTrustedWorktree, readWorktreePatch } from '../services/pardev-worktree.ts';
import { collectReport, reportOptions } from '../services/report.ts';
import { formatReport } from '../services/report-markdown.ts';
import { readTabaneStatus } from '../services/tabane-status.ts';
import {
  TASK_STATUSES, WorkDb, type ProjectChanges, type TaskRecord, type TaskStatus, type UpsertProjectInput,
} from '../store/work-db.ts';
import { writePrivateState } from '../store/private-state.ts';
import { handleSite, handleSiteRun } from './site-cli.ts';

declare const __TABANE_WORK_VERSION__: string;

export interface CliRuntime {
  readonly stdout: { write(chunk: string): void };
  readonly stderr: { write(chunk: string): void };
  readonly dbPath?: string;
  readonly readStatus?: () => ReturnType<typeof readTabaneStatus>;
  readonly now?: () => Date;
  /** Whether a person can answer prompts. Defaults to whether stdin and stdout are terminals. */
  readonly isInteractive?: boolean;
  readonly confirm?: (question: string) => boolean;
  /** Measures free space where worker checkouts are created; defaults to statfs. */
  readonly measureDisk?: (path: string) => DiskReading;
  /** Reads available memory in MB, or null when unknown; defaults to MemAvailable in /proc/meminfo on Linux. */
  readonly readMemory?: () => number | null;
}

function readMemory(rt: CliRuntime): number | null {
  return rt.readMemory ? rt.readMemory() : readAvailableMemoryMB();
}

function readLimits(db: WorkDb, cfg: LocalConfig, rt: CliRuntime): LimitsReport {
  const projects = db.listProjects();
  const disks = measureCheckoutDisks(projects, rt.measureDisk);
  return evaluateLimits({ limits: cfg.limits, projects, tasks: db.listTasks(), disks, availableMemoryMB: readMemory(rt) });
}

function describeLimits(report: LimitsReport): string {
  const { limits, current } = report;
  const limit = (value: number): string => (value > 0 ? String(value) : 'off');
  return [
    `proposed: ${current.proposedTotal} (total limit ${limit(limits.maxProposedTotal)}, per project ${limit(limits.maxProposedPerProject)})`,
    `review waiting per project limit: ${limit(limits.maxReviewWaitingPerProject)}`,
    `free disk: ${current.freeDiskGB ?? 'unknown'} GB (minimum ${limit(limits.minFreeDiskGB)})`,
    `available memory: ${current.availableMemoryMB ?? 'unknown'} MB (minimum ${limit(limits.minFreeMemoryMB)})`,
    ...current.projects.map((p) => `  ${terminalSafe(p.id).padEnd(16)} proposed:${p.proposed} review:${p.reviewWaiting}`),
    ...(report.stopped.length === 0 ? ['nothing stopped'] : report.stopped.map((s) => `stopped ${s.scope}: ${terminalSafe(s.reason)}`)),
  ].join('\n');
}

function handleLimits(args: readonly string[], db: WorkDb, { cfg, rt }: ProjectCliContext): number {
  const { values } = parseArgs({ args: [...args], options: { json: { type: 'boolean', default: false } } });
  const report = readLimits(db, cfg, rt);
  writeOut(rt, report, Boolean(values.json), describeLimits(report));
  return 0;
}

const HELP = `Usage: tabane-work <command> [options]

Workspace commands (tabane-work):
  budget [--kind <kind>] [--json]       Show the pacing budget, active pace and recommended worker
  project list|add|import|enable|pause  Manage tracked repositories and autonomy rules
  project add --id ID --repo PATH [--branch NAME] [--paused] [--if-new]
                                        --if-new keeps an existing registration unchanged
  project focus <id> [--minutes 60]     Pause work on a repository during an interactive session
  project unfocus <id>                 Clear the focus period
  project allocate <id> [--feature N --maintenance N --cost N | --clear]  Share of new work by kind (percent)
  project site-only <id> on|off         Run writing tasks only at sites (also: project add --site-only)
  site add <id> --os <os> --worker <name> [--worker ...] [--project <id> ...] [--account <worker>=<label> ...]
  site list [--json]                    List registered sites
  site pause|resume <id>                Change a site's status
  site remove <id> [--yes]              Remove a site after confirmation (--yes without a terminal)
  site rotate-token <id>                Replace a site's token and print it once
  site serve [--port N]                 Serve the site API on 127.0.0.1 (default port 8787, HTTP)
  site run [--once] [--config <path>]    Run assigned tasks at a site
  site sync [--json]                    Publish base branches, apply site results, delete finished work branches
  site attempt list [--json]            List site attempts
  site attempt release <attempt-id> [--yes]  Return the task to ready (--yes without a terminal)
  task list|add|propose|approve|reject|done  Manage backlog and auto-discovered proposals
  task add|propose ... [--require test|lint|both]  Enforce local implementation checks
  task done <id> [--] [summary]         Mark a task done (use -- before text starting with a dash)
  task done <id> --resolved [--] <reason>  Close a rejected task as done, keeping its decision date
  task reject <id> [--] <reason>        Reject a task; the reason is required
  task diff <id>                        Print a task's changes through the trusted worktree checks
  task approve <id> [--yes]             Show the worker prompt, then confirm (--yes without a terminal)
  task link <id> <goal-id|none>         Link a task to an active goal of its project (task add --goal <id> too)
  merge-local --project <id> [--apply]  Preview or integrate verified low-risk changes locally
  morning [--json] [--save]             Show pending decisions and the last 24 hours of activity
  inbox [--json]                        Show tasks waiting for a decision and recent failures
  results [--json] [--counts-only] [--days 7]  Summarize project outcomes and waiting tasks
                                       tabane-work results --json | tabane work-results publish
  goal list|add|update|close            Manage project goals: metric, baseline, target, current value, due date
  dispatch [--dry-run] [--allow-auto-scan] [--max N] [--orchestrator <cli>] [--json]
  sync [--json]                         Harvest finished pardev runs and run verification
  trace <id> [--json]                   Summarize a task's local Claude and Codex sessions
  report [--since <ISO date>] [--days 7] [--stale-days 30] [--json]  Show weekly operating metrics
  board [-o <path>]                     Render HTML project & task board
  serve [--port N]                      Serve the board's approve/reject buttons on 127.0.0.1 (needs boardActions)
  cleanup [--yes] [--json] [--archive-dirty] [--archive-dir <path>]
                                       Remove finished checkouts and merged runner branches, optionally archiving dirty checkouts
                                       Archive directory defaults to archived-checkouts in the state directory (TABANE_WORK_ARCHIVE_DIR overrides it)
  limits [--json]                       Show backlog and disk limits, current counts and what they stop
`;

function asEnum<T extends string>(value: string | undefined, allowed: readonly T[], fallback: T): T {
  if (value === undefined) return fallback;
  if ((allowed as readonly string[]).includes(value)) return value as T;
  throw new Error(`Invalid value "${value}". Expected one of: ${allowed.join(', ')}`);
}

function asOptWorker(value: string | undefined): WorkerName | null {
  if (!value || value === 'auto') return null;
  if ((WORKER_NAMES as readonly string[]).includes(value)) return value as WorkerName;
  throw new Error(`Invalid worker "${value}". Expected one of: ${WORKER_NAMES.join(', ')}, auto`);
}

function writeOut(rt: CliRuntime, data: unknown, json: boolean, text: string): void {
  rt.stdout.write(json ? `${JSON.stringify(data, null, 2)}\n` : `${text}\n`);
}

function evaluatePacedBudget(status: Parameters<typeof evaluateBudget>[0], now: Date, cfg: LocalConfig): BudgetSummary {
  const policy = budgetPolicyForPace(cfg.pace, cfg.weeklyUsageCapPercent, cfg.weeklyUsageCapPercentByWorker);
  return evaluateBudget(status, now, policy);
}

function weeklyCapLines(cfg: LocalConfig): string[] {
  const global = cfg.weeklyUsageCapPercent === null ? [] : [`${cfg.weeklyUsageCapPercent}% (config)`];
  const overrides = WORKER_NAMES.flatMap((name) => {
    const cap = cfg.weeklyUsageCapPercentByWorker?.[name];
    return cap === undefined ? [] : [`${name} ${cap}%`];
  });
  const caps = [...global, overrides.join(', ')].filter(Boolean);
  return caps.length ? [`weekly cap: ${caps.join(' | ')}`] : [];
}

function readQuotaStatus(cfg: LocalConfig, rt: CliRuntime): ReturnType<typeof readTabaneStatus> {
  return rt.readStatus?.() ?? readTabaneStatus({ quotaSource: cfg.quotaSource });
}

function readBudget(cfg: LocalConfig, rt: CliRuntime) {
  const status = bindWorkerAccounts(readQuotaStatus(cfg, rt), cfg.workerAccounts, cfg.agyModel);
  const now = (rt.now ?? (() => new Date()))();
  const readings = status.windows.map(({ source, window, observedAt, resetsAt, observingEnv }) => ({
    source, window, observedAt, resetsAt, observingEnv, cached: status.cachedSources?.includes(source) ?? false,
  }));
  const quota = {
    requested: cfg.quotaSource,
    ledgerState: cfg.quotaSource === 'ledger' ? status.ledgerState ?? 'unknown' : 'off',
    readings,
  };
  const lines = WORKER_NAMES.map((worker) => {
    const windows = status.windows.filter((entry) => entry.source === worker && isActiveQuotaWindow(entry, now.getTime()));
    const observed = windows.map((entry) => entry.observedAt).sort((a, b) => Date.parse(a) - Date.parse(b))[0] ?? 'unknown';
    const resets = windows.flatMap((entry) => entry.resetsAt ? [entry.resetsAt] : []);
    const reset = resets.sort((a, b) => Date.parse(a) - Date.parse(b))[0] ?? 'unknown';
    const envs = [...new Set(windows.flatMap((entry) => entry.observingEnv ? [entry.observingEnv] : []))];
    const origin = envs.length ? ' from ' + envs.join(', ') : '';
    const cached = status.cachedSources?.includes(worker) ? ' (cache)' : '';
    return `  ${worker}${cached}${origin}: oldest observation ${observed}, next reset ${reset}`;
  });
  const budget = { ...evaluatePacedBudget(status, now, cfg), quota };
  return { status, now, budget, diagnostics: [`quota: ${quota.requested} | ledger: ${quota.ledgerState}`, ...lines] };
}

function handleBudget(args: readonly string[], { cfg, rt }: ProjectCliContext): number {
  const { values } = parseArgs({
    args: [...args],
    options: {
      json: { type: 'boolean', default: false },
      kind: { type: 'string' },
      preferred: { type: 'string' },
    },
    allowPositionals: true,
  });
  const { status, budget, diagnostics } = readBudget(cfg, rt);
  const kind = asEnum(values.kind, TASK_KINDS, 'implement');
  const recommended = selectWorker(budget, kind, asOptWorker(values.preferred));
  const payload = {
    ...budget, pace: cfg.pace, paceSource: cfg.paceSource, weeklyUsageCapPercent: cfg.weeklyUsageCapPercent,
    weeklyUsageCapPercentByWorker: cfg.weeklyUsageCapPercentByWorker,
    taskKind: kind, recommended, failures: status.failures,
  };

  const lines = [
    `pace: ${cfg.pace} (${cfg.paceSource})${cfg.pace === 'conserve' ? ': dispatch starts no new tasks' : ''}`,
    ...weeklyCapLines(cfg),
    `mode: ${budget.mode} | totalSlack: ${budget.totalSlack}% | totalConcurrency: ${budget.totalConcurrency}`,
    ...WORKER_NAMES.map((name) => {
      const w = budget.workers[name];
      const used = w.usedPercent === null ? 'n/a' : `${w.usedPercent}%`;
      const fiveH = w.fiveHourUsedPercent === null ? '' : ` | 5h:${w.fiveHourUsedPercent}%`;
      return `  ${name.padEnd(7)} used:${used.padEnd(6)} target:${w.targetPercent}% slack:${w.slack}% conc:${w.recommendedConcurrency}${fiveH} (${w.reason})`;
    }),
    `recommended(${kind}): ${recommended ? `${recommended.worker} [${recommended.reason}]` : 'none (no eligible worker)'}`,
    ...diagnostics,
    ...status.failures.map(terminalSafe),
  ];
  writeOut(rt, payload, Boolean(values.json), lines.join('\n'));
  return budget.mode === 'stop' ? 2 : 0;
}

interface ProjectCliContext {
  readonly cfg: LocalConfig;
  readonly rt: CliRuntime;
}

function handleProject(args: readonly string[], db: WorkDb, { cfg, rt }: ProjectCliContext): number {
  const sub = args[0] ?? 'list';
  const rest = args.slice(1);
  if (sub === 'list') {
    const { values } = parseArgs({ args: [...rest], options: { json: { type: 'boolean', default: false } } });
    const projects = db.listProjects();
    const text =
      projects.length === 0
        ? 'No projects registered.'
        : projects
            .map(
              (p) =>
                `${p.id.padEnd(16)} ${(p.enabled ? 'enabled' : 'paused').padEnd(8)} prio:${String(p.priority).padEnd(3)} conc:${p.concurrency} ${p.siteOnly ? 'site-only ' : ''}${p.repoPath}`,
            )
            .join('\n');
    writeOut(rt, projects, Boolean(values.json), text);
    return 0;
  }
  if (sub === 'import') return handleProjectImport(rest, db, { cfg, rt });
  if (sub === 'add') return handleProjectAdd(rest, db, rt);
  if (sub === 'focus' || sub === 'unfocus') return handleProjectFocus(args, db, rt);
  if (sub === 'allocate') return handleProjectAllocate(rest, db, { stdout: rt.stdout, now: (rt.now ?? (() => new Date()))() });
  if (sub === 'site-only') return handleProjectSiteOnly(rest, db, rt);
  if (sub === 'enable' || sub === 'pause') {
    const id = rest[0];
    if (!id) throw new Error(`Usage: project ${sub} <id>`);
    const record = db.setProjectEnabled(id, sub === 'enable');
    rt.stdout.write(`Project ${record.id}: ${record.enabled ? 'enabled' : 'paused'}\n`);
    return 0;
  }
  throw new Error(`Unknown project subcommand: ${sub}`);
}

function handleProjectSiteOnly(args: readonly string[], db: WorkDb, rt: CliRuntime): number {
  const [id, value] = args;
  const state = z.enum(['on', 'off']).safeParse(value);
  if (args.length !== 2 || !id || !state.success) throw new Error('Usage: project site-only <id> on|off');
  const project = db.setProjectSiteOnly(id, state.data === 'on', rt.now?.());
  rt.stdout.write(`Project ${terminalSafe(project.id)}: site-only ${project.siteOnly ? 'on' : 'off'}\n`);
  return 0;
}

function handleProjectImport(rest: readonly string[], db: WorkDb, { cfg, rt }: ProjectCliContext): number {
  const { values } = parseArgs({
    args: [...rest],
    options: {
      dir: { type: 'string' },
      disable: { type: 'string' },
      json: { type: 'boolean', default: false },
    },
  });
  const dir = values.dir ?? cfg.manifestsDir;
  if (!dir) {
    throw new Error('Usage: project import --dir <manifests-dir> (or set manifestsDir in local config)');
  }
  const cliDisabled = (values.disable ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const disabledIds = new Set([...cfg.defaultDisabledProjects, ...cliDisabled]);
  const imported = importPlatformManifests(db, dir, {
    disabledIds,
    protectedPaths: cfg.protectedPaths,
  });
  writeOut(
    rt,
    imported,
    Boolean(values.json),
    `Imported ${imported.length} projects: ${imported.map((p) => `${p.id}(${p.enabled ? 'on' : 'paused'})`).join(', ')}`,
  );
  return 0;
}

function handleProjectAdd(rest: readonly string[], db: WorkDb, rt: CliRuntime): number {
  const { values } = parseArgs({
    args: [...rest],
    options: {
      id: { type: 'string' },
      repo: { type: 'string' },
      branch: { type: 'string' },
      priority: { type: 'string' },
      concurrency: { type: 'string' },
      test: { type: 'string' },
      lint: { type: 'string' },
      paused: { type: 'boolean' },
      'if-new': { type: 'boolean' },
      'site-only': { type: 'boolean' },
      json: { type: 'boolean', default: false },
    },
  });
  const { id, repo } = values;
  const existing = id ? db.getProject(id) : null;
  // Only a registered project already has a repository to fall back on.
  if (!id || repo === '' || (repo === undefined && !existing)) throw new Error('Usage: project add --id <id> --repo <path>');
  const changes: ProjectChanges = {
    repoPath: repo === undefined ? undefined : assertGitWorkTree(db.validateRepoPath(repo)),
    defaultBranch: values.branch,
    priority: values.priority === undefined ? undefined : parsePriority(values.priority, 'project add'),
    concurrency: values.concurrency === undefined ? undefined : parseConcurrency(values.concurrency),
    testCommand: values.test,
    lintCommand: values.lint,
    enabled: values.paused ? false : undefined,
    siteOnly: values['site-only'] ? true : undefined,
  };
  if (values['if-new']) {
    if (existing) {
      if (changes.repoPath && existing.repoPath !== changes.repoPath) {
        throw new Error('Project ID is registered to a different repository. Check project list.');
      }
      writeOut(rt, existing, Boolean(values.json), `Kept project ${existing.id} unchanged.`);
      return 0;
    }
    if (db.listProjects().some((project) => project.repoPath === changes.repoPath)) {
      throw new Error('Repository is already registered under a different ID. Check project list.');
    }
  }
  const record = existing ? db.updateProject(id, changes) : db.upsertProject(newProject(id, changes));
  writeOut(rt, record, Boolean(values.json), `Saved project ${record.id} (${record.repoPath})`);
  return 0;
}

/** Number() alone would let "abc" through as NaN and "" as 0. */
function parseIntegerOption(raw: string): number | null {
  if (!/^-?\d+$/.test(raw)) return null;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function parsePositiveOption(flag: string, raw: string, max: number): number {
  const parsed = z.number().int().min(1).max(max).safeParse(parseIntegerOption(raw));
  if (!parsed.success) {
    throw new Error(`${flag} must be an integer from 1 to ${max} (got ${JSON.stringify(raw)})`);
  }
  return parsed.data;
}

function parseTaskId(args: readonly string[], usage: string): number {
  const raw = args[0];
  const id = raw && /^[1-9]\d*$/.test(raw) ? Number(raw) : NaN;
  if (args.length !== 1 || !Number.isSafeInteger(id)) throw new Error(usage);
  return id;
}

function parsePriority(raw: string, command: string): number {
  const parsed = parseIntegerOption(raw);
  if (parsed === null) throw new Error(`Usage: ${command} --priority <integer> (got ${JSON.stringify(raw)})`);
  return parsed;
}

/** A concurrency below 1 would leave the project without a slot, so it would never dispatch. */
function parseConcurrency(raw: string): number {
  const parsed = parseIntegerOption(raw);
  if (parsed === null || parsed < 1 || parsed > 5) {
    throw new Error(`Usage: project add --concurrency <integer from 1 to 5> (got ${JSON.stringify(raw)})`);
  }
  return parsed;
}

/** Fills in the defaults that apply only when a project is registered for the first time. */
function newProject(id: string, given: ProjectChanges): UpsertProjectInput {
  if (given.repoPath === undefined) throw new Error('A new project needs a repository path');
  return {
    id,
    repoPath: given.repoPath,
    defaultBranch: given.defaultBranch ?? 'main',
    priority: given.priority ?? 50,
    concurrency: given.concurrency ?? 1,
    testCommand: given.testCommand ?? null,
    lintCommand: given.lintCommand ?? null,
    slackChannel: null,
    quietHours: null,
    autonomy: DEFAULT_AUTONOMY,
    enabled: given.enabled ?? true,
    siteOnly: given.siteOnly ?? false,
    sourceManifest: null,
  };
}

/** A typo in --repo would otherwise register a project that every later dispatch skips silently. */
function assertGitWorkTree(repoPath: string): string {
  if (!existsSync(repoPath)) throw new Error(`Repository path does not exist: ${repoPath}`);
  let inside = '';
  try {
    inside = execFileSync('git', [...SAFE_GIT_ARGS, '-C', repoPath, 'rev-parse', '--is-inside-work-tree'], {
      encoding: 'utf-8', maxBuffer: MAX_GIT_OUTPUT_BYTES, timeout: 5_000, stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    // Not a directory, not inside a repository, or Git is missing.
  }
  if (inside !== 'true') throw new Error(`Repository path is not a Git work tree: ${repoPath}`);
  return repoPath;
}

const focusMinutes = z.coerce.number().int().positive();
const focusDate = z.date();

function handleProjectFocus(args: readonly string[], db: WorkDb, rt: CliRuntime): number {
  const focus = args[0] === 'focus';
  const { positionals, values } = parseArgs({
    args: [...args.slice(1)],
    allowPositionals: true,
    options: focus ? { minutes: { type: 'string', default: '60' } } : {},
  });
  const [id] = positionals;
  if (!id || positionals.length !== 1) throw new Error(`Usage: project ${args[0]} <id>`);
  const now = (rt.now ?? (() => new Date()))();
  let until: string | null = null;
  if (focus) {
    const minutes = focusMinutes.safeParse(values.minutes);
    if (!minutes.success) throw new Error('--minutes must be a positive integer');
    const date = focusDate.safeParse(new Date(now.getTime() + minutes.data * 60_000));
    if (!date.success) throw new Error('--minutes exceeds the supported date range');
    until = date.data.toISOString();
  }
  const project = db.setProjectFocus(id, until, now);
  rt.stdout.write(`Project ${project.id}: ${until ? `focused until ${until}` : 'focus cleared'}\n`);
  return 0;
}

function awaitsApproval(task: TaskRecord): boolean {
  return task.status === 'proposed' || task.status === 'failed';
}

/** Everything that approval sends to a worker: the request and, for rework, the review findings. */
function approvalRequestLines(task: TaskRecord): string[] {
  const quote = (text: string) => text.split('\n').map((line) => `      | ${terminalSafe(line)}`);
  const findings = task.reviewRounds > 0 && task.reviewNotes ? ['      review findings:', ...quote(task.reviewNotes)] : [];
  return [...(task.description ? quote(task.description) : []), ...findings];
}

function confirmOnTerminal(rt: CliRuntime, question: string): boolean {
  rt.stdout.write(question);
  const byte = Buffer.alloc(1);
  let answer = '';
  while (readSync(0, byte, 0, 1, null) === 1 && byte[0] !== 0x0a) answer += byte.toString('latin1');
  return /^y(?:es)?$/i.test(answer.trim());
}

/** Prints a task's changes; git runs only through the registered admin dir, never the checkout's own .git. */
function handleTaskDiff(rest: readonly string[], db: WorkDb, rt: CliRuntime): number {
  const id = parseTaskId(rest, 'Usage: task diff <id>');
  const task = db.getTask(id);
  if (!task) throw new Error(`Task not found: ${id}`);
  const project = db.getProject(task.projectId);
  if (!project) throw new Error(`Project not found: ${task.projectId}`);
  if (!task.worktreePath) throw new Error(`Task #${id} has no worktree`);
  const tree = openTrustedWorktree(db.validateRepoPath(project.repoPath), db.validateRepoPath(task.worktreePath));
  const patch = readWorktreePatch(tree, implementationBase(project, task, tree));
  // Raw output can be piped to `git apply`; a terminal gets escaped control characters instead.
  const terminal = rt.isInteractive ?? Boolean(process.stdout.isTTY);
  rt.stdout.write(terminal ? patch.split('\n').map(terminalSafe).join('\n') : patch);
  return 0;
}

/** Applies the age and size limits to the folder of worker and verification caches. It holds nothing that cannot be rebuilt. */
function pruneCacheFolder(rt: CliRuntime, json: boolean): void {
  try {
    const { files, bytes } = pruneCache();
    if (files > 0 && !json) {
      rt.stdout.write(`Removed ${files} file${files === 1 ? '' : 's'} (${Math.round(bytes / 1024)} KiB) from the cache folder.\n`);
    }
  } catch (error) {
    rt.stderr.write(`Could not prune the cache folder: ${terminalSafe(error instanceof Error ? error.message : String(error))}\n`);
  }
}

/** Removes eligible checkouts and their merged runner branches after confirmation. */
function handleCleanup(args: readonly string[], db: WorkDb, rt: CliRuntime): number {
  const { values } = parseArgs({
    args: [...args],
    options: { yes: { type: 'boolean' }, json: { type: 'boolean' }, 'archive-dirty': { type: 'boolean' }, 'archive-dir': { type: 'string' } },
  });
  const options = { archiveDirty: Boolean(values['archive-dirty']), ...(values['archive-dir'] === undefined ? {} : { archiveDir: values['archive-dir'] }) };
  if (values.yes) pruneCacheFolder(rt, Boolean(values.json));
  const plan = planCleanup(db, options);
  const lines = plan.map(describeCleanupItem);
  const removable = plan.some((item) => item.removeWorktree);
  if (!removable) {
    writeOut(rt, plan, Boolean(values.json), [...lines, 'Nothing to clean up.'].join('\n'));
    return 0;
  }
  if (!values.json) rt.stdout.write(`${lines.join('\n')}\n`);
  if (!values.yes) {
    const interactive = rt.isInteractive ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
    if (!interactive) {
      if (values.json && options.archiveDirty) writeOut(rt, plan, true, '');
      else rt.stdout.write('Nothing removed. Review the list above and rerun with --yes to remove it.\n');
      return 1;
    }
    if (!(rt.confirm ?? ((q: string) => confirmOnTerminal(rt, q)))('Remove these checkouts and branches? [y/N] ')) {
      rt.stdout.write('Nothing removed.\n');
      return 1;
    }
  }
  // The plan above says what was intended; the outcomes say what was done after the recheck.
  const outcomes = runCleanup(db, plan);
  const counts = summarizeCleanup(outcomes);
  if (values.json) writeOut(rt, outcomes, true, '');
  else {
    for (const [index, outcome] of outcomes.entries()) {
      // A new reason on a removed checkout means that a later step did not go as planned, such as deleting its branch.
      const deviates = outcome.deleteBranch !== outcome.planned.deleteBranch || outcome.reason !== plan[index]?.reason;
      if (outcome.result === 'skipped' || outcome.result === 'failed' || deviates) {
        rt.stdout.write(`${describeCleanupItem(outcome)}\n`);
      }
    }
    rt.stdout.write(`Result: ${counts.removed} removed, ${counts.archived} archived and removed, ${counts.kept} kept, ${counts.skipped} skipped, ${counts.failed} failed (of ${counts.planned} listed).\n`);
    rt.stdout.write(counts.failed ? 'Cleanup finished with archive failures.\n' : 'Cleanup finished.\n');
  }
  return counts.failed ? 1 : 0;
}

/** The prompt that dispatch builds for the task, framed so that no line of it can pass for tool output. */
function workerPromptLines(task: TaskRecord, db: WorkDb, lang: LocalConfig['lang']): string[] {
  const project = db.getProject(task.projectId);
  if (!project) throw new Error(`Project not found: ${task.projectId}`);
  return buildTaskPrompt(project, task, lang).split('\n').map((line) => `  | ${terminalSafe(line)}`);
}

function handleApprove(rest: readonly string[], db: WorkDb, { cfg, rt }: ProjectCliContext): number {
  const { positionals, values } = parseArgs({
    args: [...rest], allowPositionals: true, options: { yes: { type: 'boolean', default: false } },
  });
  const id = parseTaskId(positionals, 'Usage: task approve <id> [--yes]');
  const task = db.getTask(id);
  if (!task) throw new Error(`Task not found: ${id}`);
  if (awaitsApproval(task)) {
    rt.stdout.write([
      `Task #${task.id} (${terminalSafe(task.projectId)}) sends this prompt to a worker on dispatch:`,
      ...workerPromptLines(task, db, cfg.lang),
      '',
    ].join('\n'));
  }
  if (!values.yes) {
    const interactive = rt.isInteractive ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
    if (!interactive) {
      rt.stdout.write('Not approved. Review the prompt above and rerun with --yes to approve it.\n');
      return 1;
    }
    const question = 'Approve this prompt for a worker? [y/N] ';
    if (!(rt.confirm ?? ((q: string) => confirmOnTerminal(rt, q)))(question)) {
      rt.stdout.write('Not approved.\n');
      return 1;
    }
  }
  const updated = db.approveTask(id);
  rt.stdout.write(`Approved task #${updated.id} -> ${updated.status}\n`);
  return 0;
}

function handleTask(args: readonly string[], db: WorkDb, { cfg, rt }: ProjectCliContext): number {
  const sub = args[0] ?? 'list';
  const rest = args.slice(1);
  if (sub === 'list') {
    const { values } = parseArgs({
      args: [...rest],
      options: {
        project: { type: 'string' },
        status: { type: 'string' },
        json: { type: 'boolean', default: false },
      },
    });
    const statusFilter = values.status ? asEnum<TaskStatus>(values.status, TASK_STATUSES, 'ready') : undefined;
    const tasks = db.listTasks({
      ...(values.project ? { projectId: values.project } : {}),
      ...(statusFilter ? { status: statusFilter } : {}),
    });
    const text =
      tasks.length === 0
        ? 'No matching tasks.'
        : tasks
            .map((t) => [
              `#${String(t.id).padEnd(4)} ${terminalSafe(t.projectId).padEnd(14)} ${t.status.padEnd(9)} ${t.category}/${t.risk} prio:${t.priority} ${t.goalId === null ? '' : `goal:#${t.goalId} `}${terminalSafe(t.title)}`,
              ...(t.requiredCheck ? [`      require: ${t.requiredCheck}`] : []),
              ...(t.reviewStatus === 'error'
                ? [`      ${cfg.lang === 'ja' ? 'レビュー未実施' : 'Review incomplete'}${t.reviewNotes ? ` (${terminalSafe(t.reviewNotes)})` : ''}`]
                : t.reviewStatus === 'needs_fix' ? [cfg.lang === 'ja' ? '      要修正' : '      Needs fix'] : []),
              // Approval sends this request to a worker, so show all of it before `task approve`.
              ...(awaitsApproval(t) ? approvalRequestLines(t) : []),
            ].join('\n'))
            .join('\n');
    writeOut(rt, tasks, Boolean(values.json), text);
    return 0;
  }
  if (sub === 'add' || sub === 'propose') {
    const { values } = parseArgs({
      args: [...rest],
      options: {
        project: { type: 'string' },
        title: { type: 'string' },
        desc: { type: 'string', default: '' },
        kind: { type: 'string', default: 'implement' },
        category: { type: 'string', default: 'feature' },
        risk: { type: 'string', default: 'medium' },
        priority: { type: 'string', default: '50' },
        worker: { type: 'string' },
        require: { type: 'string' },
        by: { type: 'string', default: sub === 'propose' ? 'agent' : 'user' },
        goal: { type: 'string' },
        json: { type: 'boolean', default: false },
      },
    });
    if (!values.project || !values.title) {
      throw new Error(`Usage: task ${sub} --project <id> --title <title> [--desc <text>]`);
    }
    const requiredCheck = requiredCheckSchema.optional().safeParse(values.require);
    if (!requiredCheck.success) throw new Error('--require must be test, lint or both');
    const created = db.createTask({
      projectId: values.project,
      title: values.title,
      description: values.desc,
      ...(requiredCheck.data === undefined ? {} : { requiredCheck: requiredCheck.data }),
      kind: asEnum<TaskKind>(values.kind, TASK_KINDS, 'implement'),
      category: asEnum<TaskCategory>(values.category, TASK_CATEGORIES, 'feature'),
      risk: asEnum<TaskRisk>(values.risk, TASK_RISKS, 'medium'),
      priority: parsePriority(values.priority, `task ${sub}`),
      proposed: sub === 'propose',
      preferredWorker: asOptWorker(values.worker),
      createdBy: values.by,
      goalId: values.goal === undefined ? null : parseGoalId(values.goal),
    });
    writeOut(
      rt,
      created,
      Boolean(values.json),
      `Task #${created.id} [${created.status}] (${terminalSafe(created.projectId)}): ${terminalSafe(created.title)}`,
    );
    return 0;
  }
  if (sub === 'approve') return handleApprove(rest, db, { cfg, rt });
  if (sub === 'diff') return handleTaskDiff(rest, db, rt);
  if (sub === 'link') return handleTaskLink(rest, db, rt);
  if (sub === 'reject' || sub === 'done') {
    const usage = sub === 'reject' ? 'Usage: task reject <id> [--] <reason>' : 'Usage: task done <id> [--resolved] [--] [summary]';
    const id = parseTaskId(rest.slice(0, 1), usage);
    const { values, positionals } = parseArgs({
      args: rest.slice(1),
      options: sub === 'done' ? { resolved: { type: 'boolean' as const } } : {},
      allowPositionals: true,
    });
    const text = positionals.join(' ');
    const resolved = 'resolved' in values && values.resolved === true;
    if ((sub === 'reject' || resolved) && !text.trim()) throw new Error(`${usage} (a reason is required)`);
    if (sub === 'reject') {
      db.rejectTask(id, text.trim());
      rt.stdout.write(`Rejected task #${id}\n`);
    } else {
      if (resolved) db.resolveRejectedTask(id, text.trim());
      else db.markTaskDone(id, text || undefined);
      rt.stdout.write(`Completed task #${id}\n`);
    }
    return 0;
  }
  throw new Error(`Unknown task subcommand: ${sub}`);
}

function parseDispatchOptions(args: readonly string[]) {
  const { values } = parseArgs({
    args: [...args],
    options: {
      'dry-run': { type: 'boolean', default: false },
      'allow-auto-scan': { type: 'boolean', default: false },
      max: { type: 'string' },
      orchestrator: { type: 'string', default: process.env.TABANE_ORCHESTRATOR ?? 'cli' },
      json: { type: 'boolean', default: false },
    },
  });
  return {
    ...values,
    maxDispatch: values.max === undefined ? undefined : parsePositiveOption('--max', values.max, 100),
  };
}

function handleDispatch(values: ReturnType<typeof parseDispatchOptions>, db: WorkDb, { cfg, rt }: ProjectCliContext): number {
  // Read the quota before taking `now`: an observation stamped after `now` does not count as fresh.
  const { status, now, budget, diagnostics } = readBudget(cfg, rt);
  // Claims left by a dispatcher that stopped before launching would otherwise hold project slots forever.
  if (!values['dry-run']) {
    expireStaleLaunches(db, { now });
    syncRunningReviews(db, { now });
  }
  const autoApproved = cfg.autoApprove && !values['dry-run'] ? autoApproveProposals(db, now) : [];
  const pace = { pace: cfg.pace, paceSource: cfg.paceSource };
  const projects = db.listProjects();
  const plan = planDispatch(db, budget, {
    now,
    pace: cfg.pace,
    timeZone: cfg.timeZone,
    ...(values.maxDispatch === undefined ? {} : { maxDispatch: values.maxDispatch }),
    allowAutoScan: Boolean(values['allow-auto-scan']),
    interactiveWorkers: cfg.interactiveCap ? detectInteractiveWorkers() : new Set(),
    ...(cfg.workers ? { allowedWorkers: new Set(cfg.workers) } : {}),
    ...(cfg.preferredWorker ? { preferredWorker: cfg.preferredWorker } : {}),
    activeRepoIds: new Set(projects
      .filter((project) => project.enabled && isRepoRecentlyActive(project.repoPath, now))
      .map((project) => project.id)),
    limits: cfg.limits,
    disks: measureCheckoutDisks(projects, rt.measureDisk),
    availableMemoryMB: readMemory(rt),
  });

  if (values['dry-run']) {
    const text = [
      `mode: ${budget.mode} (dry-run) | pace: ${cfg.pace} (${cfg.paceSource})`,
      `assignments: ${plan.assignments.map((a) => `#${a.task.id}->${a.worker}`).join(', ') || 'none'}`,
      `reviews: ${plan.reviewAssignments.map((a) => `#${a.task.id}->${a.worker}`).join(', ') || 'none'}`,
      `autoScan: ${plan.autoScanProjects.join(', ') || 'none'}`,
      ...plan.skippedReasons.map(terminalSafe),
      ...diagnostics,
      ...WORKER_NAMES.filter((name) => budget.workers[name].blocked).map((name) => `${name}: ${budget.workers[name].reason}`),
      ...status.failures.map(terminalSafe),
    ].join('\n');
    writeOut(rt, { ...pace, budget, plan, executed: [] }, Boolean(values.json), text);
    return 0;
  }

  const executed = executeDispatchPlan(db, plan, {
    orchestrator: values.orchestrator, stateDir: defaultStateDir(), now, lang: cfg.lang,
    ...(cfg.agyModel === undefined ? {} : { agyModel: cfg.agyModel }),
  });
  const text = [
    ...(autoApproved.length > 0 ? [`auto-approved ${autoApproved.length} proposals: ${autoApproved.map((id) => `#${id}`).join(' ')}`] : []),
    ...(executed.length === 0
      ? [`No tasks dispatched (mode: ${budget.mode}, pace: ${cfg.pace}).`]
      : executed.map((e) => `started #${e.taskId} (${e.projectId}) on ${e.worker} -> ${e.pardevRun}/${e.pardevTask}`)),
    ...(cfg.pace === 'conserve' ? [CONSERVE_PACE_REASON] : []),
    // The journal is where unattended runs are read, so it needs the same reasons as the dry run.
    ...plan.skippedReasons.filter((reason) => reason !== CONSERVE_PACE_REASON).map(terminalSafe),
    ...status.failures.map(terminalSafe),
  ].join('\n');
  writeOut(rt, { ...pace, budget, plan, executed }, Boolean(values.json), text);
  return 0;
}

function handleSync(args: readonly string[], db: WorkDb, rt: CliRuntime): number {
  const { values } = parseArgs({ args: [...args], options: { json: { type: 'boolean', default: false } } });
  const results = syncRunningTasks(db, { now: (rt.now ?? (() => new Date()))() });
  const text =
    results.length === 0
      ? 'No running tasks.'
      : results.map((r) => {
        const status = r.reviewStatus ? `${r.status} ${r.reviewStatus}` : r.status;
        const warning = r.warning ? ` (warning: ${r.warning})` : '';
        return `#${r.taskId} -> ${status}${warning}`;
      }).join('\n');
  writeOut(rt, results, Boolean(values.json), text);
  return 0;
}

function readReport(args: readonly string[], rt: CliRuntime) {
  const { values } = parseArgs({
    args: [...args],
    options: {
      since: { type: 'string' },
      days: { type: 'string' },
      'stale-days': { type: 'string' },
      json: { type: 'boolean', default: false },
    },
  });
  const options = reportOptions({
    ...(values.since === undefined ? {} : { since: values.since }),
    ...(values.days === undefined ? {} : { days: values.days }),
    ...(values['stale-days'] === undefined ? {} : { staleDays: values['stale-days'] }),
  }, (rt.now ?? (() => new Date()))());
  const dbPath = rt.dbPath ?? defaultDbPath();
  const report = collectReport(dbPath, options, {
    worktreeRoot: process.env.PARDEV_HOME ?? join(homedir(), '.local/state/pardev'),
    protectedPaths: loadLocalConfig().protectedPaths,
  });
  return { report, dbPath, json: values.json };
}

function handleReport(args: readonly string[], rt: CliRuntime): number {
  const { report, json } = readReport(args, rt);
  writeOut(rt, report, json, json ? '' : formatReport(report));
  return 0;
}

function environmentResults(path: string | undefined): unknown {
  if (!path) return taskEnvironment();
  const info = statSync(path);
  if (!info.isFile() || info.size > 32 * 1024 * 1024) throw new Error('Expected a work-results export up to 32 MiB');
  let input: unknown;
  try {
    input = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    throw new Error('Cannot read work-results export');
  }
  return verifyEnvironment(input);
}

function writeBoard(db: WorkDb, cfg: LocalConfig, rt: CliRuntime, output: string): void {
  const { now, budget } = readBudget(cfg, rt);
  const secret = cfg.boardMode === 'actions' && cfg.boardActions ? loadBoardActionsSecret(defaultStateDir()) : null;
  const html = renderWorkBoard({
    environments: environmentResults(process.env.TABANE_WORK_ENVIRONMENTS),
    budget,
    projects: db.listProjects(),
    tasks: db.listTasks(),
    recentStarts: db.listRecentStarts(now),
    goals: db.goals.list(),
    generatedAt: now,
    timeZone: cfg.timeZone,
    links: cfg.boardLinks,
    lang: cfg.lang,
    boardMode: cfg.boardMode,
    lastTaskStartedAt: db.latestTaskStartedAt(),
    limitStops: readLimits(db, cfg, rt).stopped,
    actions: cfg.boardActions && secret
      ? { url: cfg.boardActions.url, token: (taskId, action) => boardActionToken(secret, taskId, action) }
      : null,
  });
  writePrivateState(output, html);
}

function handleBoard(args: readonly string[], db: WorkDb, cfg: LocalConfig, rt: CliRuntime): number {
  const { values } = parseArgs({
    args: [...args],
    options: {
      output: { type: 'string', short: 'o', default: cfg.boardOutputPath },
    },
  });
  writeBoard(db, cfg, rt, values.output);
  rt.stdout.write(`Board: ${values.output}\n`);
  return 0;
}

/**
 * Starts the endpoint behind the board's approve and reject buttons. It listens on 127.0.0.1 only:
 * a reverse proxy in front of it must authenticate the person before forwarding.
 */
export function startServe(args: readonly string[], rt: CliRuntime): Server {
  const { values } = parseArgs({ args: [...args], options: { port: { type: 'string' } } });
  const requestedPort = values.port === undefined ? undefined : parsePositiveOption('--port', values.port, 65535);
  const cfg = loadLocalConfig();
  const actions = cfg.boardActions;
  if (!actions) throw new Error('serve needs boardActions in the local config (url, origin, returnUrl).');
  const port = requestedPort ?? actions.port;
  if (actions.proxyKeyFile !== undefined && (statSync(actions.proxyKeyFile).mode & 0o077) !== 0) {
    throw new Error(`The proxy key file ${actions.proxyKeyFile} must not be readable by other users (mode 0600).`);
  }
  const proxyKey = actions.proxyKeyFile === undefined ? null : readFileSync(actions.proxyKeyFile, 'utf-8').trim();
  if (proxyKey !== null && proxyKey.length < 32) throw new Error(`The proxy key in ${actions.proxyKeyFile} must be at least 32 characters.`);
  const dbPath = rt.dbPath ?? defaultDbPath();
  const openDb = () => new WorkDb(dbPath, cfg.protectedPaths);
  const server = createBoardActionsServer({
    openDb,
    secret: loadBoardActionsSecret(defaultStateDir()),
    allowedOrigin: actions.origin,
    returnUrl: actions.returnUrl,
    lang: cfg.lang,
    proxyKey,
    refresh: () => {
      const db = openDb();
      try {
        writeBoard(db, cfg, rt, cfg.boardOutputPath);
      } finally {
        db.close();
      }
      const [command, ...commandArgs] = actions.publishCommand ?? [];
      if (command) execFileSync(command, commandArgs, { timeout: 30_000, stdio: ['ignore', 'ignore', 'pipe'] });
    },
    log: (line) => rt.stderr.write(`${line}\n`),
  });
  server.listen(port, '127.0.0.1', () => rt.stdout.write(`tabane-work serve: listening on http://127.0.0.1:${port}\n`));
  return server;
}

/** `--help` or `-h` anywhere before a `--` separator, so `<command> --help` works without parsing its options. */
function wantsHelp(argv: readonly string[]): boolean {
  const end = argv.indexOf('--');
  return (end === -1 ? argv : argv.slice(0, end)).some((arg) => arg === '--help' || arg === '-h');
}

export async function runCliCommand(argv: readonly string[], rt: CliRuntime): Promise<number> {
  if (wantsHelp(argv)) return runCli(argv, rt);
  if (argv[0] === 'site' && argv[1] === 'run') return handleSiteRun(argv.slice(2), rt);
  const binary = process.env.TABANE_WORK_STRATUM_TRACE;
  if (argv[0] === 'trace') {
    const { positionals, values } = parseArgs({
      args: argv.slice(1), allowPositionals: true, options: { json: { type: 'boolean', default: false } },
    });
    const id = parseTaskId(positionals, 'Usage: trace <id> [--json]');
    return handleTrace(id, values.json, { binary: binary ?? '', dbPath: rt.dbPath ?? defaultDbPath(), rt });
  }
  if (argv[0] === 'report' && binary) {
    const { report, dbPath, json } = readReport(argv.slice(1), rt);
    const trace = await weeklyTrace({ binary, dbPath, rt }, report.period.until);
    const data = { ...report, trace };
    writeOut(rt, data, json, json ? '' : formatReport(data));
    return 0;
  }
  return runCli(argv, rt);
}

export function runCli(argv: readonly string[], rt: CliRuntime): number {
  const cmd = argv[0];
  if (cmd === '--version') {
    rt.stdout.write(`${typeof __TABANE_WORK_VERSION__ === 'undefined' ? 'dev' : __TABANE_WORK_VERSION__}\n`);
    return 0;
  }
  if (!cmd || wantsHelp(argv)) {
    rt.stdout.write(HELP);
    return 0;
  }
  if (cmd === 'budget') return handleBudget(argv.slice(1), { cfg: loadLocalConfig(), rt });
  if (cmd === 'morning') return handleMorning(argv.slice(1), rt.dbPath ?? defaultDbPath(), rt);
  if (cmd === 'report') return handleReport(argv.slice(1), rt);

  const dispatch = cmd === 'dispatch' ? parseDispatchOptions(argv.slice(1)) : undefined;
  const cfg = loadLocalConfig();
  const db = new WorkDb(rt.dbPath ?? defaultDbPath(), cfg.protectedPaths);
  try {
    if (dispatch) return handleDispatch(dispatch, db, { cfg, rt });
    switch (cmd) {
      case 'merge-local': {
        const { values } = parseArgs({ args: argv.slice(1), options: {
          project: { type: 'string' }, apply: { type: 'boolean' },
        } });
        if (!values.project || !db.getProject(values.project)) throw new Error('Expected a registered --project <id>');
        const results = mergeLocal(db, values.project, Boolean(values.apply));
        rt.stdout.write(`${JSON.stringify(results)}\n`);
        return 0;
      }
      case 'project':
        return handleProject(argv.slice(1), db, { cfg, rt });
      case 'site':
        return handleSite(argv.slice(1), db, rt);
      case 'task':
        return handleTask(argv.slice(1), db, { cfg, rt });
      case 'inbox':
        return handleInbox(argv.slice(1), db, rt);
      case 'results':
        return handleResults(argv.slice(1), db, rt);
      case 'sync':
        return handleSync(argv.slice(1), db, rt);
      case 'board':
        return handleBoard(argv.slice(1), db, cfg, rt);
      case 'cleanup':
        return handleCleanup(argv.slice(1), db, rt);
      case 'limits':
        return handleLimits(argv.slice(1), db, { cfg, rt });
      case 'goal':
        return handleGoal(argv.slice(1), db, rt);
      default:
        rt.stderr.write(`Unknown command: ${cmd}\n`);
        return 2;
    }
  } finally {
    db.close();
  }
}
