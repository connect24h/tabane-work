import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { siteAttemptIdSchema } from './site-attempts.ts';

/** One row per site attempt whose result has been applied to its task. */
export const SITE_RESULTS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS site_harvests (
  attempt_id TEXT PRIMARY KEY NOT NULL REFERENCES site_attempts(id) ON DELETE CASCADE,
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  site_id TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('review', 'done', 'failed')),
  harvested_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS site_branch_deletions (
  attempt_id TEXT PRIMARY KEY NOT NULL REFERENCES site_attempts(id) ON DELETE CASCADE,
  deleted_at TEXT NOT NULL
);
`;

const resultSchema = z.object({
  status: z.enum(['succeeded', 'failed']), branch: z.string(), commit: z.string(), summary: z.string(),
});

const pendingRowSchema = z.object({
  attemptId: siteAttemptIdSchema, taskId: z.number().int(), siteId: z.string(), generation: z.number().int(),
  projectId: z.string(), resultJson: z.string(),
});

export interface PendingSiteResult {
  readonly attemptId: string;
  readonly taskId: number;
  readonly siteId: string;
  readonly generation: number;
  readonly projectId: string;
  readonly result: z.infer<typeof resultSchema>;
}

export interface SiteHarvest {
  readonly outcome: 'review' | 'done' | 'failed';
  readonly resultSummary: string;
  readonly verificationSummary: string;
  readonly worktreePath: string | null;
  readonly baseCommit: string | null;
}

const branchRowSchema = z.object({
  attemptId: z.string(), taskId: z.number().int(), siteId: z.string(), projectId: z.string(),
});
export type SiteBranchToDelete = z.infer<typeof branchRowSchema>;

export class SiteResultStore {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  /** Reported attempts whose task the site still holds and that have not been applied yet. */
  pending(attemptId: string | null = null): readonly PendingSiteResult[] {
    return this.db.prepare(`
      SELECT attempt.id AS attemptId, attempt.task_id AS taskId, attempt.site_id AS siteId,
        attempt.generation, task.project_id AS projectId, attempt.result_json AS resultJson
      FROM site_attempts AS attempt JOIN tasks AS task ON task.id = attempt.task_id
      WHERE attempt.status = 'reported' AND attempt.result_json IS NOT NULL
        AND (? IS NULL OR attempt.id = ?)
        AND task.status = 'running' AND task.orchestrator = 'site:' || attempt.site_id
        AND NOT EXISTS (SELECT 1 FROM site_harvests WHERE attempt_id = attempt.id)
      ORDER BY attempt.task_id
    `).all(attemptId, attemptId).map((row) => {
      const { resultJson, ...rest } = pendingRowSchema.parse(row);
      return { ...rest, result: resultSchema.parse(JSON.parse(resultJson)) };
    });
  }

  /** Tasks whose implementation came from a site; their rework waits for a person (12/11 decision). */
  harvestedTaskIds(): ReadonlySet<number> {
    const rows = this.db.prepare('SELECT DISTINCT task_id AS taskId FROM site_harvests').all();
    return new Set(rows.map((row) => z.number().int().parse(row.taskId)));
  }

  /** Only successful harvests created a checkout, even if the task now records a different path. */
  harvestedCheckouts(attemptId: string | null = null): readonly { taskId: number; attemptId: string }[] {
    const rows = this.db.prepare(`
      SELECT task_id AS taskId, attempt_id AS attemptId FROM site_harvests
      WHERE outcome IN ('review', 'done') AND (? IS NULL OR attempt_id = ?)
      ORDER BY task_id, attempt_id
    `).all(attemptId, attemptId);
    const checkout = pendingRowSchema.pick({ taskId: true, attemptId: true });
    return rows.map((row) => checkout.parse(row));
  }

  /** Applies a result under the write lock; false when the attempt was already applied or released. */
  apply(pending: PendingSiteResult, harvest: SiteHarvest, now: Date): boolean {
    const at = now.toISOString();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const updated = this.db.prepare(`
        UPDATE tasks SET status = ?, result_summary = ?, verification_summary = ?, worktree_path = ?,
          base_commit = ?, review_status = 'pending', finished_at = ?, updated_at = ?
        WHERE id = ? AND status = 'running' AND orchestrator = ?
          AND EXISTS (SELECT 1 FROM site_attempts WHERE id = ? AND status = 'reported')
          AND NOT EXISTS (SELECT 1 FROM site_harvests WHERE attempt_id = ?)
      `).run(harvest.outcome, harvest.resultSummary, harvest.verificationSummary, harvest.worktreePath,
        harvest.baseCommit, at, at, pending.taskId, `site:${pending.siteId}`, pending.attemptId, pending.attemptId);
      if (updated.changes === 1) {
        this.db.prepare(`INSERT INTO site_harvests (attempt_id, task_id, site_id, outcome, harvested_at)
          VALUES (?, ?, ?, ?, ?)`)
          .run(pending.attemptId, pending.taskId, pending.siteId, harvest.outcome, at);
      }
      this.db.exec('COMMIT');
      return updated.changes === 1;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /**
   * Attempts whose work branch may still be on the remote and is no longer needed: the task finished, or a
   * person released the attempt. Built from the attempt, so failed and never-harvested attempts are included.
   * A failed rework can be approved again and then restores the last reviewed change, so that branch is kept.
   */
  branchesToDelete(): readonly SiteBranchToDelete[] {
    return this.db.prepare(`
      SELECT attempt.id AS attemptId, attempt.task_id AS taskId, attempt.site_id AS siteId, task.project_id AS projectId
      FROM site_attempts AS attempt JOIN tasks AS task ON task.id = attempt.task_id
      WHERE (task.status IN ('done', 'failed', 'rejected') OR attempt.status = 'released')
        AND attempt.status <> 'running'
        AND NOT (task.status = 'failed' AND task.review_rounds > 0 AND attempt.id IS (
          SELECT reviewed.id
          FROM site_attempts AS reviewed JOIN site_harvests AS harvest ON harvest.attempt_id = reviewed.id
          WHERE reviewed.task_id = task.id AND harvest.outcome = 'review'
          ORDER BY reviewed.generation DESC LIMIT 1))
        AND NOT EXISTS (SELECT 1 FROM site_branch_deletions WHERE attempt_id = attempt.id)
      ORDER BY attempt.task_id, attempt.generation
    `).all().map((row) => branchRowSchema.parse(row));
  }

  markBranchDeleted(attemptId: string, now: Date): void {
    this.db.prepare('INSERT OR IGNORE INTO site_branch_deletions (attempt_id, deleted_at) VALUES (?, ?)')
      .run(attemptId, now.toISOString());
  }
}
