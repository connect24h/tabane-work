import type { DatabaseSync } from 'node:sqlite';
import { checkBlocker, requiredCheckSchema, type RequiredCheck } from '../domain/required-check.ts';
import { z } from 'zod';
import {
  assertSafeRepoPath,
  autonomySchema,
  quietHoursSchema,
  type ProjectAutonomy,
  type QuietHours,
  type TaskCategory,
  type TaskRisk,
} from '../domain/autonomy.ts';
import { WRITING_TASK_KINDS, type TaskKind, type WorkerName } from '../domain/budget.ts';
import { ALLOCATION_WINDOW_DAYS, parseAllocation, type Allocation } from '../domain/allocation.ts';
import { GOALS_SCHEMA_SQL, GoalStore } from './goals.ts';
import { ensurePrivateDatabase } from './private-state.ts';
import { PROJECT_SLOT_COUNT_SQL, SITE_ATTEMPTS_SCHEMA_SQL, SiteAttemptStore } from './site-attempts.ts';
import { SITE_RESULTS_SCHEMA_SQL, SiteResultStore } from './site-results.ts';
import { SITES_SCHEMA_SQL, SiteStore } from './sites.ts';

export const TASK_STATUSES = [
  'proposed',
  'ready',
  'running',
  'review',
  'done',
  'rejected',
  'failed',
] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];
export type ScanTask = Pick<TaskRecord, 'id' | 'status' | 'title' | 'resultSummary'>;

export type ReviewStatus = 'pending' | 'running' | 'passed' | 'needs_fix' | 'error';

export interface ProjectRecord {
  readonly id: string;
  readonly repoPath: string;
  readonly defaultBranch: string;
  readonly priority: number;
  readonly concurrency: number;
  readonly testCommand: string | null;
  readonly lintCommand: string | null;
  readonly slackChannel: string | null;
  readonly quietHours: QuietHours | null;
  readonly autonomy: ProjectAutonomy;
  readonly enabled: boolean;
  readonly siteOnly: boolean;
  readonly sourceManifest: string | null;
  readonly lastScannedAt: string | null;
  readonly focusedUntil: string | null;
  /** Target shares of new work by bucket; set by `project allocate`, kept on import. */
  readonly allocation: Allocation | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface UpsertProjectInput {
  readonly id: string;
  readonly repoPath: string;
  readonly defaultBranch: string;
  readonly priority: number;
  readonly concurrency: number;
  readonly testCommand: string | null;
  readonly lintCommand: string | null;
  readonly slackChannel: string | null;
  readonly quietHours: QuietHours | null;
  readonly autonomy: ProjectAutonomy;
  readonly enabled: boolean;
  readonly siteOnly?: boolean;
  readonly sourceManifest: string | null;
}

/** Settings to change on a registered project; an undefined one keeps its stored value. */
export interface ProjectChanges {
  readonly repoPath?: string | undefined;
  readonly defaultBranch?: string | undefined;
  readonly priority?: number | undefined;
  readonly concurrency?: number | undefined;
  readonly testCommand?: string | undefined;
  readonly lintCommand?: string | undefined;
  readonly enabled?: boolean | undefined;
  readonly siteOnly?: boolean | undefined;
}

export interface TaskRecord {
  readonly requiredCheck?: RequiredCheck;
  readonly id: number;
  readonly projectId: string;
  readonly title: string;
  readonly description: string;
  readonly kind: TaskKind;
  readonly category: TaskCategory;
  readonly risk: TaskRisk;
  readonly priority: number;
  readonly status: TaskStatus;
  readonly preferredWorker: WorkerName | null;
  readonly assignedWorker: WorkerName | null;
  readonly orchestrator: string | null;
  readonly pardevRun: string | null;
  readonly pardevTask: string | null;
  readonly branch: string | null;
  readonly worktreePath: string | null;
  /** Commit the implementation started from, resolved by the orchestrator at dispatch. */
  readonly baseCommit: string | null;
  /** Project goal the task works toward, if any. */
  readonly goalId: number | null;
  readonly resultSummary: string | null;
  readonly verificationSummary: string | null;
  readonly reviewStatus: ReviewStatus;
  readonly reviewWorker: WorkerName | null;
  readonly reviewNotes: string | null;
  readonly reviewRounds: number;
  readonly reviewPardevRun: string | null;
  readonly reviewPardevTask: string | null;
  readonly createdBy: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly startedAt: string | null;
  readonly finishedAt: string | null;
}

/** One start of a task, on this machine or at a site. */
export type TaskStart = Pick<TaskRecord, 'projectId' | 'category'>;

export interface CreateTaskInput {
  readonly requiredCheck?: RequiredCheck;
  readonly projectId: string;
  readonly title: string;
  readonly description: string;
  readonly kind: TaskKind;
  readonly category: TaskCategory;
  readonly risk: TaskRisk;
  readonly priority: number;
  readonly proposed: boolean;
  readonly preferredWorker?: WorkerName | null;
  readonly createdBy: string;
  /** Active goal of the same project. */
  readonly goalId?: number | null;
}

export interface RunningMeta {
  readonly worker: WorkerName;
  readonly orchestrator: string;
  readonly pardevRun: string;
  readonly pardevTask: string;
  readonly branch: string;
  readonly worktreePath: string;
  readonly baseCommit?: string | null;
}

export type TaskClaim = Pick<RunningMeta, 'worker' | 'orchestrator' | 'pardevRun' | 'pardevTask'> & {
  readonly workerLimit?: number;
};

const WORKER_SLOT_COUNT_SQL = `SELECT COUNT(*) AS cnt FROM tasks
  WHERE (assigned_worker = ? AND status = 'running' AND COALESCE(orchestrator, '') NOT GLOB 'site:*')
     OR (review_worker = ? AND status = 'review' AND review_status = 'running')`;

export interface FinishMeta {
  readonly verifiedDigest?: string;
  readonly status: 'review' | 'done' | 'failed';
  readonly resultSummary: string;
  readonly verificationSummary: string;
  readonly verificationOutput?: string;
  readonly exitCode: number;
  readonly diffStat: string;
}

interface ReviewRun {
  readonly pardevRun: string;
  readonly pardevTask: string;
}

interface ReviewFeedback {
  readonly reviewNotes: string;
  readonly expectedRun?: ReviewRun;
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  repo_path TEXT NOT NULL,
  default_branch TEXT NOT NULL DEFAULT 'main',
  priority INTEGER NOT NULL DEFAULT 50,
  concurrency INTEGER NOT NULL DEFAULT 1,
  test_command TEXT,
  lint_command TEXT,
  slack_channel TEXT,
  quiet_hours_json TEXT,
  autonomy_json TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  site_only INTEGER NOT NULL DEFAULT 0,
  source_manifest TEXT,
  last_scanned_at TEXT,
  focused_until TEXT,
  allocation_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  required_check TEXT,
  kind TEXT NOT NULL DEFAULT 'implement',
  category TEXT NOT NULL DEFAULT 'feature',
  risk TEXT NOT NULL DEFAULT 'medium',
  priority INTEGER NOT NULL DEFAULT 50,
  status TEXT NOT NULL DEFAULT 'ready',
  preferred_worker TEXT,
  assigned_worker TEXT,
  orchestrator TEXT,
  pardev_run TEXT,
  pardev_task TEXT,
  branch TEXT,
  worktree_path TEXT,
  base_commit TEXT,
  goal_id INTEGER REFERENCES goals(id) ON DELETE SET NULL,
  result_summary TEXT,
  verification_summary TEXT,
  review_status TEXT NOT NULL DEFAULT 'pending',
  review_worker TEXT,
  review_notes TEXT,
  review_rounds INTEGER NOT NULL DEFAULT 0,
  review_pardev_run TEXT,
  review_pardev_task TEXT,
  created_by TEXT NOT NULL DEFAULT 'user',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT
);

CREATE TABLE IF NOT EXISTS local_merge_checks (
  task_id INTEGER PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
  digest TEXT NOT NULL,
  review_run TEXT,
  review_task TEXT
);

CREATE TABLE IF NOT EXISTS runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  worker TEXT NOT NULL,
  orchestrator TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  exit_code INTEGER,
  diff_stat TEXT,
  notes TEXT
);

CREATE INDEX IF NOT EXISTS idx_tasks_status_priority ON tasks(status, priority DESC, id ASC);
CREATE INDEX IF NOT EXISTS idx_tasks_project_status ON tasks(project_id, status);
`;

const COLUMN_MIGRATIONS = [
  ['PRAGMA table_info(projects)', [
    ['focused_until', 'ALTER TABLE projects ADD COLUMN focused_until TEXT'],
    ['allocation_json', 'ALTER TABLE projects ADD COLUMN allocation_json TEXT'],
    ['site_only', 'ALTER TABLE projects ADD COLUMN site_only INTEGER NOT NULL DEFAULT 0'],
  ]],
  ['PRAGMA table_info(tasks)', [
    ['required_check', 'ALTER TABLE tasks ADD COLUMN required_check TEXT'],
    ['review_status', "ALTER TABLE tasks ADD COLUMN review_status TEXT NOT NULL DEFAULT 'pending'"],
    ['review_worker', 'ALTER TABLE tasks ADD COLUMN review_worker TEXT'],
    ['review_notes', 'ALTER TABLE tasks ADD COLUMN review_notes TEXT'],
    ['review_rounds', 'ALTER TABLE tasks ADD COLUMN review_rounds INTEGER NOT NULL DEFAULT 0'],
    ['review_pardev_run', 'ALTER TABLE tasks ADD COLUMN review_pardev_run TEXT'],
    ['review_pardev_task', 'ALTER TABLE tasks ADD COLUMN review_pardev_task TEXT'],
    ['base_commit', 'ALTER TABLE tasks ADD COLUMN base_commit TEXT'],
    ['goal_id', 'ALTER TABLE tasks ADD COLUMN goal_id INTEGER REFERENCES goals(id) ON DELETE SET NULL'],
  ]],
] as const;

function migrateColumns(db: DatabaseSync): void {
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const [pragma, migrations] of COLUMN_MIGRATIONS) {
      const columns = new Set(db.prepare(pragma).all().map((column) => column.name));
      for (const [name, sql] of migrations) {
        if (!columns.has(name)) db.exec(sql);
      }
    }
    migrateData(db);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function migrateData(db: DatabaseSync): void {
  const version = Number(db.prepare('PRAGMA user_version').get()?.user_version);
  if (version === 0) {
    db.prepare(`UPDATE tasks SET status = 'proposed'
      WHERE status = 'ready' AND (created_by LIKE ? OR created_by IN (?, ?, ?, ?))
      AND NOT EXISTS (SELECT 1 FROM runs WHERE task_id = tasks.id)`)
      .run('auto-scan:%', 'agent', 'agy', 'claude', 'codex');
  }
  if (version < 2) {
    // Older imports stored no distinction between inferred and explicitly configured commands.
    db.prepare('UPDATE projects SET test_command = NULL WHERE source_manifest IS NOT NULL AND test_command IN (?, ?, ?)')
      .run('pnpm check', 'pnpm test', 'npm test');
  }
  if (version < 3) {
    db.prepare('UPDATE tasks SET status = ?, review_status = ? WHERE status = ? AND review_rounds > ?')
      .run('proposed', 'needs_fix', 'ready', 0);
    db.exec('PRAGMA user_version = 3');
  }
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function optStr(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function num(value: unknown): number {
  return typeof value === 'number' ? value : Number(value ?? 0);
}

/** A damaged stored allocation reads as none, so dispatch keeps running and `project allocate` can replace it. */
function readAllocation(raw: unknown): Allocation | null {
  const json = optStr(raw);
  if (!json) return null;
  try {
    return parseAllocation(JSON.parse(json));
  } catch {
    return null;
  }
}

function mapProject(row: Record<string, unknown>): ProjectRecord {
  const quietRaw = optStr(row.quiet_hours_json);
  return {
    id: str(row.id),
    repoPath: str(row.repo_path),
    defaultBranch: str(row.default_branch),
    priority: num(row.priority),
    concurrency: num(row.concurrency),
    testCommand: optStr(row.test_command),
    lintCommand: optStr(row.lint_command),
    slackChannel: optStr(row.slack_channel),
    quietHours: quietRaw ? quietHoursSchema.parse(JSON.parse(quietRaw)) : null,
    autonomy: autonomySchema.parse(JSON.parse(str(row.autonomy_json))),
    enabled: num(row.enabled) === 1,
    siteOnly: num(row.site_only) === 1,
    sourceManifest: optStr(row.source_manifest),
    lastScannedAt: optStr(row.last_scanned_at),
    focusedUntil: optStr(row.focused_until),
    allocation: readAllocation(row.allocation_json),
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
  };
}

// Older dispatchers stored these operational failures as needs_fix. Read them in place,
// including in the read-only report, so existing databases need no backfill.
const legacyReviewFailure = /^(?:cross-review could not start: [^\r\n]*|cross-review returned no valid verdict|cross-review worker (?:PID [0-9]+ no longer exists|did not register its process metadata|exited [^\r\n]*))$/u;

function readReviewStatus(row: Record<string, unknown>): ReviewStatus {
  const status = str(row.review_status) as ReviewStatus;
  return status === 'needs_fix' && row.status === 'review' && legacyReviewFailure.test(str(row.review_notes))
    ? 'error' : status;
}

function mapTask(row: Record<string, unknown>): TaskRecord {
  return {
    id: num(row.id),
    projectId: str(row.project_id),
    title: str(row.title),
    description: str(row.description),
    ...(row.required_check == null ? {} : { requiredCheck: requiredCheckSchema.parse(row.required_check) }),
    kind: str(row.kind) as TaskKind,
    category: str(row.category) as TaskCategory,
    risk: str(row.risk) as TaskRisk,
    priority: num(row.priority),
    status: str(row.status) as TaskStatus,
    preferredWorker: optStr(row.preferred_worker) as WorkerName | null,
    assignedWorker: optStr(row.assigned_worker) as WorkerName | null,
    orchestrator: optStr(row.orchestrator),
    pardevRun: optStr(row.pardev_run),
    pardevTask: optStr(row.pardev_task),
    branch: optStr(row.branch),
    worktreePath: optStr(row.worktree_path),
    baseCommit: optStr(row.base_commit),
    goalId: row.goal_id === null || row.goal_id === undefined ? null : num(row.goal_id),
    resultSummary: optStr(row.result_summary),
    verificationSummary: optStr(row.verification_summary),
    reviewStatus: readReviewStatus(row),
    reviewWorker: optStr(row.review_worker) as WorkerName | null,
    reviewNotes: optStr(row.review_notes),
    reviewRounds: num(row.review_rounds),
    reviewPardevRun: optStr(row.review_pardev_run),
    reviewPardevTask: optStr(row.review_pardev_task),
    createdBy: str(row.created_by),
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
    startedAt: optStr(row.started_at),
    finishedAt: optStr(row.finished_at),
  };
}

export interface ReportTask extends Pick<TaskRecord,
  'id' | 'projectId' | 'status' | 'worktreePath' | 'reviewStatus' | 'reviewRounds' |
  'reviewPardevRun' | 'reviewPardevTask' | 'createdBy' | 'createdAt' | 'updatedAt' | 'startedAt' | 'finishedAt'> {
  readonly kind: string;
  readonly runCount: number;
  readonly firstRunAt: string | null;
  readonly lastRunAt: string | null;
}

interface ReportSnapshot {
  readonly projects: readonly Pick<ProjectRecord, 'id' | 'repoPath'>[];
  readonly tasks: readonly ReportTask[];
}

/** Uses one read snapshot without opening the write connection or initializing the schema. */
export function readReportSnapshot(dbPath: string, until: string): ReportSnapshot {
  const db = new (process.getBuiltinModule('node:sqlite').DatabaseSync)(dbPath, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 5000; BEGIN');
    const projects = db.prepare('SELECT id, repo_path FROM projects ORDER BY id').all()
      .map((row) => ({ id: str(row.id), repoPath: str(row.repo_path) }));
    return { projects, tasks: readReportTasks(db, until) };
  } finally {
    db.close();
  }
}

export function readMorningTasks(dbPath: string): readonly TaskRecord[] {
  const db = new (process.getBuiltinModule('node:sqlite').DatabaseSync)(dbPath, { readOnly: true });
  try {
    return db.prepare('SELECT * FROM tasks ORDER BY priority DESC, id ASC').all().map(mapTask);
  } finally {
    db.close();
  }
}

export function readTraceTasks(dbPath: string, filter: { id: number } | { since: string; until: string }) {
  const db = new (process.getBuiltinModule('node:sqlite').DatabaseSync)(dbPath, { readOnly: true });
  try {
    const fields = 'SELECT id, kind, title, created_at, finished_at FROM tasks';
    const rows = 'id' in filter
      ? db.prepare(`${fields} WHERE id = ?`).all(filter.id)
      : db.prepare(`${fields} WHERE updated_at BETWEEN ? AND ? ORDER BY updated_at DESC, id`).all(filter.since, filter.until);
    return rows.map(row => ({
      id: num(row.id), kind: str(row.kind), title: str(row.title),
      createdAt: str(row.created_at), finishedAt: optStr(row.finished_at),
    }));
  } finally {
    db.close();
  }
}

function readReportTasks(db: DatabaseSync, until: string): readonly ReportTask[] {
  // Older schemas can be read in place, with absent review data treated as pending.
  const columns = new Set(db.prepare('PRAGMA table_info(tasks)').all().map((row) => row.name));
  const reviewStatus = columns.has('review_status') ? 't.review_status' : "'pending'";
  const reviewNotes = columns.has('review_notes') ? 't.review_notes' : 'NULL';
  const reviewRounds = columns.has('review_rounds') ? 't.review_rounds' : '0';
  const reviewRun = columns.has('review_pardev_run') ? 't.review_pardev_run' : 'NULL';
  const reviewTask = columns.has('review_pardev_task') ? 't.review_pardev_task' : 'NULL';
  const hasSiteAttempts = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'site_attempts'").get();
  const siteStarts = hasSiteAttempts ? 'UNION ALL SELECT task_id, claimed_at FROM site_attempts' : '';
  return db.prepare(`
    WITH starts AS (
      SELECT task_id, started_at FROM runs
      ${siteStarts}
    ), run_totals AS (
      SELECT task_id, COUNT(*) AS run_count, MIN(started_at) AS first_run_at, MAX(started_at) AS last_run_at
      FROM starts WHERE started_at <= ? GROUP BY task_id
    )
    SELECT t.id, t.project_id, t.kind, t.status, t.worktree_path, t.created_by,
           t.created_at, t.updated_at, t.started_at, t.finished_at,
           ${reviewStatus} AS review_status, ${reviewNotes} AS review_notes, ${reviewRounds} AS review_rounds,
           ${reviewRun} AS review_pardev_run, ${reviewTask} AS review_pardev_task,
           r.run_count, r.first_run_at, r.last_run_at
    FROM tasks AS t LEFT JOIN run_totals AS r ON t.id = r.task_id
    WHERE t.created_at <= ?
  `).all(until, until).map((row) => ({
    id: num(row.id),
    projectId: str(row.project_id),
    kind: str(row.kind),
    status: str(row.status) as TaskStatus,
    worktreePath: optStr(row.worktree_path),
    reviewStatus: readReviewStatus(row),
    reviewRounds: num(row.review_rounds),
    reviewPardevRun: optStr(row.review_pardev_run),
    reviewPardevTask: optStr(row.review_pardev_task),
    createdBy: str(row.created_by),
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
    startedAt: optStr(row.started_at),
    finishedAt: optStr(row.finished_at),
    runCount: num(row.run_count),
    firstRunAt: optStr(row.first_run_at),
    lastRunAt: optStr(row.last_run_at),
  }));
}

export class WorkDb {
  private readonly db: DatabaseSync;
  private readonly protectedPaths: readonly string[];
  readonly goals: GoalStore;
  readonly sites: SiteStore;
  readonly siteAttempts: SiteAttemptStore;
  readonly siteResults: SiteResultStore;

  constructor(dbPath: string, protectedPaths: readonly string[] = []) {
    ensurePrivateDatabase(dbPath);
    this.protectedPaths = protectedPaths;
    // Loaded at run time so the CLI can report an unsupported Node.js release instead of a link error.
    this.db = new (process.getBuiltinModule('node:sqlite').DatabaseSync)(dbPath);
    try {
      this.db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
      this.db.exec(SCHEMA_SQL);
      this.db.exec(GOALS_SCHEMA_SQL);
      this.db.exec(SITES_SCHEMA_SQL);
      this.db.exec(SITE_ATTEMPTS_SCHEMA_SQL);
      this.db.exec(SITE_RESULTS_SCHEMA_SQL);
      this.goals = new GoalStore(this.db);
      this.sites = new SiteStore(this.db);
      this.siteAttempts = new SiteAttemptStore(this.db, this);
      this.siteResults = new SiteResultStore(this.db);
      migrateColumns(this.db);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }

  validateRepoPath(repoPath: string): string {
    return assertSafeRepoPath(repoPath, this.protectedPaths);
  }

  upsertProject(input: UpsertProjectInput, now: Date = new Date()): ProjectRecord {
    const safePath = assertSafeRepoPath(input.repoPath, this.protectedPaths);
    const ts = now.toISOString();
    const siteOnly = input.siteOnly === undefined ? null : Number(input.siteOnly);
    this.db
      .prepare(
        `INSERT INTO projects (
          id, repo_path, default_branch, priority, concurrency, test_command, lint_command,
          slack_channel, quiet_hours_json, autonomy_json, enabled, source_manifest, created_at, updated_at, site_only
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, 0))
        ON CONFLICT(id) DO UPDATE SET
          repo_path = excluded.repo_path,
          default_branch = excluded.default_branch,
          priority = excluded.priority,
          concurrency = excluded.concurrency,
          test_command = excluded.test_command,
          lint_command = excluded.lint_command,
          slack_channel = excluded.slack_channel,
          quiet_hours_json = excluded.quiet_hours_json,
          autonomy_json = excluded.autonomy_json,
          enabled = excluded.enabled,
          source_manifest = excluded.source_manifest,
          updated_at = excluded.updated_at,
          site_only = COALESCE(?, projects.site_only)`,
      )
      .run(
        input.id,
        safePath,
        input.defaultBranch,
        input.priority,
        input.concurrency,
        input.testCommand,
        input.lintCommand,
        input.slackChannel,
        input.quietHours ? JSON.stringify(input.quietHours) : null,
        JSON.stringify(input.autonomy),
        input.enabled ? 1 : 0,
        input.sourceManifest,
        ts,
        ts,
        siteOnly,
        siteOnly,
      );
    const record = this.getProject(input.id);
    if (!record) throw new Error(`Failed to read project after upsert: ${input.id}`);
    return record;
  }

  /**
   * Changes only the given settings. The other columns are not rewritten from a parsed record,
   * so autonomy keys that this version's schema does not know also survive.
   */
  updateProject(id: string, changes: ProjectChanges, now: Date = new Date()): ProjectRecord {
    const columns: readonly (readonly [string, string | number | undefined])[] = [
      ['repo_path', changes.repoPath === undefined ? undefined : this.validateRepoPath(changes.repoPath)],
      ['default_branch', changes.defaultBranch],
      ['priority', changes.priority],
      ['concurrency', changes.concurrency],
      ['test_command', changes.testCommand],
      ['lint_command', changes.lintCommand],
      ['enabled', changes.enabled === undefined ? undefined : Number(changes.enabled)],
      ['site_only', changes.siteOnly === undefined ? undefined : Number(changes.siteOnly)],
      ['updated_at', now.toISOString()],
    ];
    const given = columns.flatMap(([column, value]) => (value === undefined ? [] : [{ column, value }]));
    const res = this.db
      .prepare(`UPDATE projects SET ${given.map(({ column }) => `${column} = ?`).join(', ')} WHERE id = ?`)
      .run(...given.map(({ value }) => value), id);
    if (res.changes === 0) throw new Error(`Project not found: ${id}`);
    const updated = this.getProject(id);
    if (!updated) throw new Error(`Project not found after update: ${id}`);
    return updated;
  }

  getProject(id: string): ProjectRecord | null {
    const row = this.db.prepare('SELECT * FROM projects WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? mapProject(row) : null;
  }

  listProjects(): readonly ProjectRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM projects ORDER BY enabled DESC, priority DESC, id ASC')
      .all() as Record<string, unknown>[];
    return rows.map(mapProject);
  }

  setProjectEnabled(id: string, enabled: boolean, now: Date = new Date()): ProjectRecord {
    const res = this.db
      .prepare('UPDATE projects SET enabled = ?, updated_at = ? WHERE id = ?')
      .run(enabled ? 1 : 0, now.toISOString(), id);
    if (res.changes === 0) throw new Error(`Project not found: ${id}`);
    const updated = this.getProject(id);
    if (!updated) throw new Error(`Project not found after update: ${id}`);
    return updated;
  }

  setProjectAllocation(id: string, allocation: Allocation | null, now: Date = new Date()): ProjectRecord {
    const json = allocation === null ? null : JSON.stringify(parseAllocation(allocation));
    const updated = this.db
      .prepare('UPDATE projects SET allocation_json = ?, updated_at = ? WHERE id = ? RETURNING *')
      .get(json, now.toISOString(), id);
    if (!updated) throw new Error(`Project not found: ${id}`);
    return mapProject(updated);
  }

  setProjectSiteOnly(id: string, siteOnly: boolean, now: Date = new Date()): ProjectRecord {
    const updated = this.db
      .prepare('UPDATE projects SET site_only = ?, updated_at = ? WHERE id = ? RETURNING *')
      .get(Number(siteOnly), now.toISOString(), id);
    if (!updated) throw new Error(`Project not found: ${id}`);
    return mapProject(updated);
  }

  setProjectFocus(id: string, untilIso: string | null, now: Date = new Date()): ProjectRecord {
    const until = untilIso === null ? null : z.iso.datetime({ offset: true }).parse(untilIso);
    const updated = this.db
      .prepare('UPDATE projects SET focused_until = ?, updated_at = ? WHERE id = ? RETURNING *')
      .get(until, now.toISOString(), id);
    if (!updated) throw new Error(`Project not found: ${id}`);
    return mapProject(updated);
  }

  /**
   * Atomically takes the project's scan right and queues its scan. Returns null when another dispatcher took the
   * right after `plannedFrom` was read, the project was paused, or a queued scan still holds it. A queued scan holds the right while
   * last_scanned_at equals its creation time, and a claimed one while it equals its start time.
   */
  createScanTask(input: CreateTaskInput, plannedFrom: string | null, now: Date = new Date()): TaskRecord | null {
    const ts = now.toISOString();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const taken = this.db
        .prepare(`UPDATE projects SET last_scanned_at = ?, updated_at = ? WHERE id = ? AND enabled = 1
          AND last_scanned_at IS ? AND NOT EXISTS (SELECT 1 FROM tasks WHERE project_id = projects.id AND kind = 'propose'
            AND status = 'ready' AND created_at = projects.last_scanned_at)`)
        .run(ts, ts, input.projectId, plannedFrom).changes === 1;
      const task = taken ? this.createTask(input, now) : null;
      this.db.exec('COMMIT');
      return task;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /** Rejects a scan that is still queued and gives its scan right back; a scan someone else started is left alone. */
  dropQueuedScan(task: TaskRecord, plannedFrom: string | null, now: Date = new Date()): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const dropped = this.db
        .prepare("UPDATE tasks SET status = 'rejected', result_summary = ?, updated_at = ? WHERE id = ? AND status = 'ready'")
        .run('auto-scan skipped: project concurrency is full', now.toISOString(), task.id).changes === 1;
      if (dropped) this.moveScanTime(task, { from: task.createdAt, to: plannedFrom }, now);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /** Changes the last scan time only while this task holds the scan right; null makes the project due again. */
  private moveScanTime(task: TaskRecord, { from, to }: { from: string | null; to: string | null }, now: Date): void {
    if (task.kind !== 'propose' || from === null) return;
    this.db
      .prepare('UPDATE projects SET last_scanned_at = ?, updated_at = ? WHERE id = ? AND last_scanned_at = ?')
      .run(to, now.toISOString(), task.projectId, from);
  }

  createTask(input: CreateTaskInput, now: Date = new Date()): TaskRecord {
    const project = this.getProject(input.projectId);
    if (!project) throw new Error(`Unknown project: ${input.projectId}`);
    if (input.requiredCheck !== undefined) {
      if (input.kind !== 'implement') throw new Error('Required checks are only available for implement tasks');
      const blocker = checkBlocker(project, requiredCheckSchema.parse(input.requiredCheck));
      if (blocker) throw new Error(blocker);
    }
    const goalId = input.goalId ?? null;
    if (goalId !== null) this.goals.assertLinkable(goalId, input.projectId);
    const initialStatus: TaskStatus = input.proposed ? 'proposed' : 'ready';

    const ts = now.toISOString();
    const res = this.db
      .prepare(
        `INSERT INTO tasks (
          project_id, title, description, kind, category, risk, priority, status,
          preferred_worker, created_by, goal_id, required_check, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.projectId,
        input.title.trim(),
        input.description.trim(),
        input.kind,
        input.category,
        input.risk,
        input.priority,
        initialStatus,
        input.preferredWorker ?? null,
        input.createdBy,
        goalId,
        input.requiredCheck ?? null,
        ts,
        ts,
      );
    const created = this.getTask(Number(res.lastInsertRowid));
    if (!created) throw new Error('Failed to load task after insert');
    return created;
  }

  /** Links a task to an active goal of its project, or unlinks it with null. */
  linkTaskToGoal(taskId: number, goalId: number | null, now: Date = new Date()): TaskRecord {
    const task = this.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    if (goalId !== null) this.goals.assertLinkable(goalId, task.projectId);
    this.db.prepare(`UPDATE tasks SET goal_id = ?,
      updated_at = CASE WHEN status IN ('done', 'rejected', 'failed') THEN updated_at ELSE ? END
      WHERE id = ?`).run(goalId, now.toISOString(), taskId);
    return this.getTask(taskId)!;
  }

  getTask(id: number): TaskRecord | null {
    const row = this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? mapTask(row) : null;
  }

  latestTaskStartedAt(): string | null {
    const row = this.db.prepare(`SELECT MAX(started_at) AS started_at FROM (
      SELECT MAX(started_at) AS started_at FROM runs
      UNION ALL
      SELECT MAX(started_at) AS started_at FROM tasks
    )`).get();
    return optStr(row?.started_at);
  }

  /**
   * Every start within the allocation window up to `now`. Reruns and rework reset `tasks.started_at`,
   * so starts are read from the local runs and the site claims, which are kept.
   */
  listRecentStarts(now: Date): readonly TaskStart[] {
    const since = new Date(now.getTime() - ALLOCATION_WINDOW_DAYS * 24 * 60 * 60 * 1000);
    return this.db.prepare(`
      SELECT task.project_id, task.category FROM (
        SELECT task_id, started_at FROM runs
        UNION ALL
        SELECT task_id, claimed_at FROM site_attempts
      ) AS start JOIN tasks AS task ON task.id = start.task_id
      WHERE start.started_at BETWEEN ? AND ?
    `).all(since.toISOString(), now.toISOString()).map((row) => ({
      projectId: str(row.project_id), category: str(row.category) as TaskCategory,
    }));
  }

  listTasks(filter?: {
    readonly projectId?: string;
    readonly status?: TaskStatus;
    readonly limit?: number;
  }): readonly TaskRecord[] {
    const clauses: string[] = [];
    const params: (string | number)[] = [];
    if (filter?.projectId) {
      clauses.push('project_id = ?');
      params.push(filter.projectId);
    }
    if (filter?.status) {
      clauses.push('status = ?');
      params.push(filter.status);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = filter?.limit ? `LIMIT ${Math.max(1, Math.min(500, filter.limit))}` : '';
    const rows = this.db
      .prepare(`SELECT * FROM tasks ${where} ORDER BY priority DESC, id ASC ${limit}`)
      .all(...params) as Record<string, unknown>[];
    return rows.map(mapTask);
  }

  listRunningReviews(): readonly TaskRecord[] {
    const rows = this.db.prepare(`SELECT * FROM tasks WHERE review_status = 'running'
      AND status IN ('review', 'done', 'rejected') ORDER BY priority DESC, id ASC`).all();
    return rows.map(mapTask);
  }

  listScanTasks(projectId: string): readonly ScanTask[] {
    // Rejection sets updated_at but may leave finished_at empty.
    const rows = this.db.prepare(`
      WITH recent AS (
        SELECT id FROM tasks WHERE project_id = ? AND status IN ('done', 'rejected', 'failed')
        ORDER BY updated_at DESC, id DESC LIMIT 60
      )
      SELECT id, status, title, CASE WHEN status = 'rejected' THEN result_summary END AS reason
      FROM tasks WHERE project_id = ? AND (
        status IN ('proposed', 'ready', 'running', 'review') OR id IN (SELECT id FROM recent)
      ) ORDER BY updated_at DESC, id DESC
    `).all(projectId, projectId);
    return rows.map((row) => ({
      id: num(row.id), status: str(row.status) as TaskStatus, title: str(row.title), resultSummary: optStr(row.reason),
    }));
  }

  countRunningTasksByProject(projectId: string): number {
    const row = this.db
      .prepare(`SELECT (${PROJECT_SLOT_COUNT_SQL}) AS cnt FROM projects AS project WHERE project.id = ?`)
      .get(projectId) as Record<string, unknown>;
    return num(row?.cnt);
  }

  countRunningTasksByWorker(worker: WorkerName): number {
    const row = this.db
      .prepare(WORKER_SLOT_COUNT_SQL)
      .get(worker, worker) as Record<string, unknown>;
    return num(row.cnt);
  }

  approveTask(id: number, now: Date = new Date()): TaskRecord {
    const task = this.getTask(id);
    if (!task) throw new Error(`Task not found: ${id}`);
    if (task.status !== 'proposed' && task.status !== 'failed') {
      throw new Error(`Task #${id} cannot be approved from status "${task.status}"`);
    }
    const updated = this.db.prepare(`
      UPDATE tasks SET status = 'ready', updated_at = ?,
        review_status = CASE WHEN status = 'proposed' AND review_status = 'needs_fix'
          THEN 'pending' ELSE review_status END
      WHERE id = ? AND status = ?
      RETURNING *
    `).get(now.toISOString(), id, task.status);
    if (!updated) throw new Error(`Task #${id} is no longer awaiting approval`);
    return mapTask(updated);
  }

  private decisionStatus(id: number): TaskStatus {
    const task = this.getTask(id);
    if (!task) throw new Error(`Task not found: ${id}`);
    if (task.status === 'done' || task.status === 'rejected') {
      throw new Error(`Task #${id} is already "${task.status}"`);
    }
    return task.status;
  }

  private saveDecision(id: number, update: () => Record<string, unknown> | undefined): TaskRecord {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const updated = update();
      if (!updated) {
        const task = this.getTask(id);
        if (!task) throw new Error(`Task not found: ${id}`);
        throw new Error(`Task #${id} changed status before the decision was saved (current status "${task.status}")`);
      }
      const task = mapTask(updated);
      this.db.prepare("UPDATE site_attempts SET status = 'released' WHERE task_id = ? AND status = 'running'").run(id);
      this.db.exec('COMMIT');
      return task;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /** With `onlyFrom`, the task is rejected only if it is still in that status when the row is written. */
  rejectTask(id: number, reason: string, now: Date = new Date(), onlyFrom?: TaskStatus): TaskRecord {
    const status = this.decisionStatus(id);
    if (onlyFrom !== undefined && onlyFrom !== status) {
      throw new Error(`Task #${id} changed status before it could be rejected (current status "${status}")`);
    }
    return this.saveDecision(id, () => this.db
      .prepare("UPDATE tasks SET status = 'rejected', result_summary = ?, updated_at = ? WHERE id = ? AND status = ? RETURNING *")
      .get(reason, now.toISOString(), id, status));
  }

  bindReviewPatch(id: number, run: ReviewRun, digest: string): void {
    this.db.prepare(`UPDATE local_merge_checks SET review_run = ?, review_task = ?
      WHERE task_id = ? AND digest = ?`).run(run.pardevRun, run.pardevTask, id, digest);
  }

  reviewedDigest(id: number): string | null {
    const row = this.db.prepare(`SELECT digest FROM local_merge_checks c JOIN tasks t ON t.id = c.task_id
      WHERE t.id = ? AND t.status = 'review' AND t.review_status = 'passed'
      AND c.review_run = t.review_pardev_run AND c.review_task = t.review_pardev_task`).get(id);
    return row ? str(row.digest) : null;
  }

  applyLocalMerge(id: number, apply: (task: TaskRecord) => void): void {
    this.saveDecision(id, () => {
      const current = this.getTask(id);
      if (!current || !this.reviewedDigest(id)) return undefined;
      apply(current);
      return this.db.prepare("UPDATE tasks SET status = 'done', updated_at = ? WHERE id = ? RETURNING *")
        .get(new Date().toISOString(), id);
    });
  }

  markTaskDone(id: number, summary?: string, now: Date = new Date()): TaskRecord {
    const status = this.decisionStatus(id);
    const ts = now.toISOString();
    return this.saveDecision(id, () => this.db.prepare(`
      UPDATE tasks SET status = 'done', result_summary = COALESCE(?, result_summary),
        finished_at = COALESCE(finished_at, ?), updated_at = ?
      WHERE id = ? AND status = ? RETURNING *
    `).get(summary ?? null, ts, ts, id, status));
  }

  /** Closes a rejected task as done, for example when the task it duplicated is finished. The decision date is kept. */
  resolveRejectedTask(id: number, reason: string): TaskRecord {
    const updated = this.db
      .prepare("UPDATE tasks SET status = 'done', result_summary = ? WHERE id = ? AND status = 'rejected' RETURNING *")
      .get(reason, id);
    if (updated) return mapTask(updated);
    const task = this.getTask(id);
    if (!task) throw new Error(`Task not found: ${id}`);
    throw new Error(`Task #${id} is "${task.status}", not "rejected"`);
  }

  /**
   * Atomically takes a ready task for one launch, so concurrent dispatchers cannot start it twice or exceed the
   * project or worker concurrency between planning and launch, or start it in a project paused since planning.
   * A queued scan's cooldown restarts in the same transaction,
   * so no dispatcher can plan another scan while this one is launching.
   */
  claimTask(id: number, claim: TaskClaim, now: Date = new Date()): boolean {
    const ts = now.toISOString();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = this.db.prepare(`UPDATE tasks SET
          status = 'running', assigned_worker = ?, orchestrator = ?, pardev_run = ?, pardev_task = ?,
          started_at = ?, finished_at = NULL, updated_at = ?
        WHERE id = ? AND status = 'ready'
          AND (${WORKER_SLOT_COUNT_SQL}) < ?
          AND (SELECT project.enabled = 1 AND (${PROJECT_SLOT_COUNT_SQL}) < project.concurrency
            AND (project.site_only = 0 OR tasks.kind NOT IN (SELECT value FROM json_each(?)))
            FROM projects AS project WHERE project.id = tasks.project_id)`)
        .run(claim.worker, claim.orchestrator, claim.pardevRun, claim.pardevTask, ts, ts, id,
          claim.worker, claim.worker, claim.workerLimit ?? Number.MAX_SAFE_INTEGER, JSON.stringify(WRITING_TASK_KINDS));
      const claimed = result.changes === 1;
      const task = claimed ? this.getTask(id) : null;
      if (task) this.moveScanTime(task, { from: task.createdAt, to: ts }, now);
      this.db.exec('COMMIT');
      return claimed;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  markTaskRunning(id: number, meta: RunningMeta, now: Date = new Date()): TaskRecord {
    const task = this.getTask(id);
    if (!task) throw new Error(`Task not found: ${id}`);
    const ts = now.toISOString();
    // A task is either still ready, or was claimed for exactly this launch.
    const result = this.db
      .prepare(
        `UPDATE tasks SET
          status = 'running', assigned_worker = ?, orchestrator = ?,
          pardev_run = ?, pardev_task = ?, branch = ?, worktree_path = ?, base_commit = ?,
          started_at = ?, finished_at = NULL, updated_at = ?
        WHERE id = ? AND (status = 'ready' OR (status = 'running' AND pardev_run = ? AND pardev_task = ?))`,
      )
      .run(
        meta.worker,
        meta.orchestrator,
        meta.pardevRun,
        meta.pardevTask,
        meta.branch,
        meta.worktreePath,
        meta.baseCommit ?? null,
        ts,
        ts,
        id,
        meta.pardevRun,
        meta.pardevTask,
      );
    if (result.changes !== 1) {
      throw new Error(`Task #${id} must be "ready" before starting (got "${task.status}")`);
    }
    this.db
      .prepare('INSERT INTO runs (task_id, worker, orchestrator, started_at) VALUES (?, ?, ?, ?)')
      .run(id, meta.worker, meta.orchestrator, ts);
    return this.getTask(id)!;
  }

  /** A finish callback can persist related results on this connection after the run check. */
  markTaskFinished(
    run: Pick<TaskRecord, 'id' | 'pardevRun' | 'pardevTask'>,
    finish: FinishMeta | (() => FinishMeta),
    now: Date = new Date(),
  ): TaskRecord | null {
    const ts = now.toISOString();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      // Keep the run check and all result writes under the same SQLite write lock.
      const current = this.db.prepare(`
        SELECT 1 FROM tasks WHERE id = ? AND status = 'running' AND pardev_run = ? AND pardev_task = ?
      `).get(run.id, run.pardevRun, run.pardevTask);
      if (!current) {
        this.db.exec('COMMIT');
        return null;
      }
      const meta = typeof finish === 'function' ? finish() : finish;
      const updated = this.db.prepare(
        `UPDATE tasks SET
          status = ?, result_summary = ?, verification_summary = ?,
          finished_at = ?, updated_at = ?
        WHERE id = ? RETURNING *`,
      ).get(meta.status, meta.resultSummary, meta.verificationSummary, ts, ts, run.id);
      this.db.prepare('DELETE FROM local_merge_checks WHERE task_id = ?').run(run.id);
      if (meta.verifiedDigest && meta.status === 'review') {
        this.db.prepare('INSERT INTO local_merge_checks(task_id, digest) VALUES (?, ?)').run(run.id, meta.verifiedDigest);
      }
      const notes = [meta.verificationSummary, meta.verificationOutput].filter(Boolean).join('\n\n');
      this.db.prepare(
        `UPDATE runs SET finished_at = ?, exit_code = ?, diff_stat = ?, notes = ?
        WHERE id = (SELECT id FROM runs WHERE task_id = ? ORDER BY id DESC LIMIT 1)`,
      ).run(ts, meta.exitCode, meta.diffStat, notes, run.id);
      const task = mapTask(updated!);
      this.db.exec('COMMIT');
      return task;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /** Forgets the checkout of a finished task after `cleanup` removed it. */
  /** Housekeeping only: updated_at keeps the closing time that the results summary counts by. */
  clearTaskWorktree(id: number, expectedPath: string): void {
    this.db.prepare(`UPDATE tasks SET worktree_path = NULL
      WHERE id = ? AND worktree_path = ? AND status IN ('done', 'failed', 'rejected')`).run(id, expectedPath);
  }

  /** Returns a claimed task to the queue when its worker never started. A scan keeps its right for the retry. */
  releaseTaskClaim(id: number, claim: ReviewRun, now: Date, summary = 'worker could not start'): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const task = this.getTask(id);
      const released = this.db.prepare(`UPDATE tasks SET status = 'ready', verification_summary = ?, assigned_worker = NULL,
        orchestrator = NULL, pardev_run = NULL, pardev_task = NULL, started_at = NULL, updated_at = ?
        WHERE id = ? AND status = 'running' AND pardev_run = ? AND pardev_task = ?`)
        .run(summary, now.toISOString(), id, claim.pardevRun, claim.pardevTask).changes === 1;
      if (task && released) this.moveScanTime(task, { from: task.startedAt, to: task.createdAt }, now);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /** Fails a claimed task whose launch was never recorded. Such a scan must not hold back the next one. */
  failUnlaunchedTask(task: TaskRecord, claim: ReviewRun, now: Date, summary: string): boolean {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const failed = this.failClaimedTask(task.id, claim, now, summary);
      if (failed) this.moveScanTime(task, { from: task.startedAt, to: null }, now);
      this.db.exec('COMMIT');
      return failed;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /** Fails a claimed task, for example when its worker started but could not be recorded. */
  failClaimedTask(id: number, claim: ReviewRun, now: Date, summary: string): boolean {
    const at = now.toISOString();
    return this.db.prepare(`UPDATE tasks SET status = 'failed', verification_summary = ?,
      finished_at = ?, updated_at = ?
      WHERE id = ? AND status = 'running' AND pardev_run = ? AND pardev_task = ?`)
      .run(summary, at, at, id, claim.pardevRun, claim.pardevTask).changes === 1;
  }

  /** Reserves the review, project slot and worker slot in the same SQLite update. */
  markReviewRunning(
    id: number,
    meta: ReviewRun & {
      readonly worker: WorkerName;
      readonly workerLimit?: number;
      readonly expectedRound?: number;
      readonly retryOf?: Pick<TaskRecord, 'reviewPardevRun' | 'reviewPardevTask' | 'reviewNotes'>;
    },
    now: Date = new Date(),
  ): TaskRecord {
    const previous = meta.retryOf;
    const current = previous ? this.getTask(id) : null;
    if (previous && current?.reviewStatus !== 'error') {
      throw new Error(`Task #${id} has no failed review to retry`);
    }
    const updated = this.db.prepare(`
      UPDATE tasks SET review_status = 'running', review_worker = ?, review_notes = NULL,
        review_pardev_run = ?, review_pardev_task = ?, updated_at = ?
      WHERE id = ? AND status = 'review'
        AND ((? = 0 AND review_status = 'pending')
          OR (? = 1 AND review_status IN ('error', 'needs_fix') AND review_pardev_run IS ?
            AND review_pardev_task IS ? AND review_notes IS ?))
        AND assigned_worker <> ? AND review_rounds = COALESCE(?, review_rounds)
        AND (${WORKER_SLOT_COUNT_SQL}) < ?
        AND (SELECT project.enabled = 1 AND (${PROJECT_SLOT_COUNT_SQL}) < project.concurrency
          FROM projects AS project WHERE project.id = tasks.project_id)
      RETURNING *
    `).get(meta.worker, meta.pardevRun, meta.pardevTask, now.toISOString(), id,
      Number(Boolean(previous)), Number(Boolean(previous)), previous?.reviewPardevRun ?? null,
      previous?.reviewPardevTask ?? null, previous?.reviewNotes ?? null, meta.worker, meta.expectedRound ?? null,
      meta.worker, meta.worker, meta.workerLimit ?? Number.MAX_SAFE_INTEGER);
    if (!updated) throw new Error(`Task #${id} could not reserve a review slot for ${meta.worker}`);
    return mapTask(updated);
  }

  /** Records why a pending review cannot start; a review that another process already claimed is left alone. */
  failPendingReview(id: number, reviewNotes: string, now: Date = new Date()): boolean {
    return this.db.prepare(`UPDATE tasks SET review_status = 'error', review_notes = ?, updated_at = ?
      WHERE id = ? AND status = 'review' AND review_status = 'pending'`)
      .run(reviewNotes, now.toISOString(), id).changes === 1;
  }

  /** Only the review may change after a manual decision. Keep the decision's timestamps for reporting. */
  finishClosedReview(
    id: number,
    meta: ReviewFeedback & {
      readonly status: 'done' | 'rejected';
      readonly expectedRun: ReviewRun;
      readonly reviewStatus: 'passed' | 'needs_fix' | 'error';
    },
  ): boolean {
    return this.db.prepare(`UPDATE tasks SET review_status = ?, review_notes = ?
      WHERE id = ? AND status = ? AND status IN ('done', 'rejected') AND review_status = 'running'
        AND review_pardev_run = ? AND review_pardev_task = ?`)
      .run(meta.reviewStatus, meta.reviewNotes, id, meta.status, meta.expectedRun.pardevRun, meta.expectedRun.pardevTask)
      .changes === 1;
  }

  markReviewFinished(
    id: number,
    meta: ReviewFeedback & { readonly reviewStatus: 'passed' | 'needs_fix' | 'error' },
    now: Date = new Date(),
  ): TaskRecord | null {
    const updated = this.db.prepare(`
      UPDATE tasks SET review_status = ?, review_notes = ?, updated_at = ?
      WHERE id = ? AND status = 'review' AND review_status = 'running'
        AND review_pardev_run = COALESCE(?, review_pardev_run)
        AND review_pardev_task = COALESCE(?, review_pardev_task)
      RETURNING *
    `).get(meta.reviewStatus, meta.reviewNotes, now.toISOString(), id,
      meta.expectedRun?.pardevRun ?? null, meta.expectedRun?.pardevTask ?? null);
    if (!updated && meta.expectedRun) return null;
    if (!updated) throw new Error(`Task #${id} does not have a matching running review`);
    return mapTask(updated);
  }

  proposeTaskRework(id: number, meta: ReviewFeedback, now: Date = new Date()): TaskRecord | null {
    const updated = this.db.prepare(`
      UPDATE tasks SET status = 'proposed', review_status = 'needs_fix', preferred_worker = 'codex',
        review_notes = ?, review_rounds = review_rounds + 1,
        review_pardev_run = NULL, review_pardev_task = NULL,
        started_at = NULL, finished_at = NULL, updated_at = ?
      WHERE id = ? AND status = 'review' AND review_status = 'running' AND review_rounds < 2
        AND review_pardev_run = COALESCE(?, review_pardev_run)
        AND review_pardev_task = COALESCE(?, review_pardev_task)
      RETURNING *
    `).get(meta.reviewNotes, now.toISOString(), id,
      meta.expectedRun?.pardevRun ?? null, meta.expectedRun?.pardevTask ?? null);
    if (!updated && meta.expectedRun) return null;
    if (!updated) throw new Error(`Task #${id} does not have a matching review eligible for rework`);
    return mapTask(updated);
  }
}
