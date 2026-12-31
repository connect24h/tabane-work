import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';

export const GOAL_STATUSES = ['active', 'achieved', 'dropped'] as const;
export type GoalStatus = (typeof GOAL_STATUSES)[number];
export type GoalCloseStatus = Exclude<GoalStatus, 'active'>;

/** A project's outcome: a metric with its baseline, target, current value and due date. */
export interface GoalRecord {
  readonly id: number;
  readonly projectId: string;
  readonly title: string;
  readonly metric: string;
  readonly baseline: number | null;
  readonly target: number | null;
  readonly current: number | null;
  /** Calendar date (YYYY-MM-DD) the goal is due. */
  readonly dueDate: string | null;
  readonly status: GoalStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly closedAt: string | null;
}

export interface GoalInput {
  readonly title: string;
  readonly metric: string;
  readonly baseline?: number | null;
  readonly target?: number | null;
  readonly current?: number | null;
  readonly dueDate?: string | null;
}

/** Fields to change; null clears an optional value. */
export type GoalChanges = Partial<GoalInput>;

export interface GoalFilter {
  readonly projectId?: string;
  /** Defaults to active goals only. */
  readonly status?: GoalStatus | 'all';
}

export const GOALS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS goals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  metric TEXT NOT NULL,
  baseline REAL,
  target REAL,
  current_value REAL,
  due_date TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  closed_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_goals_project_status ON goals(project_id, status);
`;

const isCalendarDate = (value: string): boolean => {
  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
};

const valueSchema = z.number().finite().nullable().optional();
const goalFieldsSchema = z.strictObject({
  title: z.string().trim().min(1).max(200),
  metric: z.string().trim().min(1).max(200),
  baseline: valueSchema,
  target: valueSchema,
  current: valueSchema,
  dueDate: z.string().refine(isCalendarDate, 'due date must be a calendar date (YYYY-MM-DD)').nullable().optional(),
});
const goalChangesSchema = goalFieldsSchema.partial();

/** Column names for the fields a person can set; parameter values are always bound. */
const COLUMNS: Readonly<Record<keyof GoalInput, string>> = {
  title: 'title', metric: 'metric', baseline: 'baseline', target: 'target', current: 'current_value', dueDate: 'due_date',
};

const optNum = (value: unknown): number | null => (typeof value === 'number' ? value : null);
const optStr = (value: unknown): string | null => (typeof value === 'string' && value.length > 0 ? value : null);

function mapGoal(row: Record<string, unknown>): GoalRecord {
  return {
    id: Number(row.id),
    projectId: String(row.project_id),
    title: String(row.title),
    metric: String(row.metric),
    baseline: optNum(row.baseline),
    target: optNum(row.target),
    current: optNum(row.current_value),
    dueDate: optStr(row.due_date),
    status: String(row.status) as GoalStatus,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    closedAt: optStr(row.closed_at),
  };
}

export class GoalStore {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  add(projectId: string, input: GoalInput, now: Date = new Date()): GoalRecord {
    if (!this.db.prepare('SELECT 1 FROM projects WHERE id = ?').get(projectId)) {
      throw new Error(`Unknown project: ${projectId}`);
    }
    const goal = goalFieldsSchema.parse(input);
    const ts = now.toISOString();
    const res = this.db.prepare(`INSERT INTO goals (
        project_id, title, metric, baseline, target, current_value, due_date, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`)
      .run(projectId, goal.title, goal.metric, goal.baseline ?? null, goal.target ?? null,
        goal.current ?? null, goal.dueDate ?? null, ts, ts);
    return this.require(Number(res.lastInsertRowid));
  }

  get(id: number): GoalRecord | null {
    const row = this.db.prepare('SELECT * FROM goals WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? mapGoal(row) : null;
  }

  list(filter: GoalFilter = {}): readonly GoalRecord[] {
    const status = filter.status ?? 'active';
    const rows = this.db.prepare(`SELECT * FROM goals
      WHERE (? IS NULL OR project_id = ?) AND (? = 'all' OR status = ?)
      ORDER BY project_id ASC, id ASC`)
      .all(filter.projectId ?? null, filter.projectId ?? null, status, status) as Record<string, unknown>[];
    return rows.map(mapGoal);
  }

  update(id: number, changes: GoalChanges, now: Date = new Date()): GoalRecord {
    this.requireActive(id);
    const parsed = goalChangesSchema.parse(changes);
    const fields = (Object.keys(parsed) as (keyof GoalInput)[]).filter((key) => parsed[key] !== undefined);
    if (fields.length === 0) throw new Error('Nothing to update');
    const sets = fields.map((key) => `${COLUMNS[key]} = ?`).join(', ');
    const res = this.db.prepare(`UPDATE goals SET ${sets}, updated_at = ? WHERE id = ? AND status = 'active'`)
      .run(...fields.map((key) => parsed[key] ?? null), now.toISOString(), id);
    if (Number(res.changes) === 0) throw this.conflict(id);
    return this.require(id);
  }

  close(id: number, status: GoalCloseStatus, now: Date = new Date()): GoalRecord {
    if (status !== 'achieved' && status !== 'dropped') throw new Error(`Invalid closing status: ${String(status)}`);
    this.requireActive(id);
    const ts = now.toISOString();
    const res = this.db.prepare(`UPDATE goals SET status = ?, closed_at = ?, updated_at = ? WHERE id = ? AND status = 'active'`)
      .run(status, ts, ts, id);
    if (Number(res.changes) === 0) throw this.conflict(id);
    return this.require(id);
  }

  /** Checks that a task of the project may be linked to the goal. */
  assertLinkable(goalId: number, projectId: string): void {
    const goal = this.requireActive(goalId);
    if (goal.projectId !== projectId) {
      throw new Error(`Goal #${goalId} belongs to project ${goal.projectId}, not ${projectId}`);
    }
  }

  private require(id: number): GoalRecord {
    const goal = this.get(id);
    if (!goal) throw new Error(`Goal not found: ${id}`);
    return goal;
  }

  /** The error for a write that matched no active goal: another process closed or removed it after the check. */
  private conflict(id: number): Error {
    const goal = this.get(id);
    if (!goal) return new Error(`Conflict: goal #${id} was removed by another process; nothing was changed`);
    return new Error(`Conflict: goal #${id} is already ${goal.status} (changed by another process); nothing was changed`);
  }

  private requireActive(id: number): GoalRecord {
    const goal = this.require(id);
    if (goal.status !== 'active') throw new Error(`Goal #${id} is already ${goal.status}`);
    return goal;
  }
}
