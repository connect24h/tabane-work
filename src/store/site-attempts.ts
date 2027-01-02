import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { DEFAULT_WORK_LIMITS } from '../config/local-config.ts';
import { isInQuietHours, TASK_CATEGORIES, TASK_RISKS } from '../domain/autonomy.ts';
import { TASK_KINDS, WORKER_NAMES, WRITING_TASK_KINDS, type WorkerName } from '../domain/budget.ts';
import { activeImplementations, implementationKey, orderReadyTasks } from '../services/allocation.ts';
import { countBacklog, reviewWaitingStopReason } from '../services/limits.ts';
import { siteIdSchema, type SiteRecord } from './sites.ts';
import type { TaskRecord, WorkDb } from './work-db.ts';

export const SITE_ATTEMPTS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS site_attempts (
  id TEXT PRIMARY KEY NOT NULL,
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  site_id TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK (generation > 0),
  base_ref TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('running', 'expired', 'reported', 'released')),
  claimed_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  last_report_at TEXT,
  result_json TEXT,
  UNIQUE (task_id, generation)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_site_attempts_active_task ON site_attempts(task_id) WHERE status = 'running';
CREATE INDEX IF NOT EXISTS idx_site_attempts_active_site ON site_attempts(site_id) WHERE status = 'running';
CREATE INDEX IF NOT EXISTS idx_site_attempts_active_expiry ON site_attempts(expires_at) WHERE status = 'running';

CREATE TABLE IF NOT EXISTS site_audit (
  ts TEXT NOT NULL,
  site_id TEXT,
  action TEXT NOT NULL,
  detail TEXT NOT NULL
);
`;

// VPS launches and reviews use task state. A site task only occupies a slot while its lease is running.
export const PROJECT_SLOT_COUNT_SQL = `
  (SELECT COUNT(*) FROM tasks AS local WHERE local.project_id = project.id
    AND ((local.status = 'running' AND COALESCE(local.orchestrator, '') NOT GLOB 'site:*')
      OR (local.status = 'review' AND local.review_status = 'running')))
  + (SELECT COUNT(*) FROM site_attempts AS attempt JOIN tasks AS remote ON remote.id = attempt.task_id
    WHERE remote.project_id = project.id AND attempt.status = 'running')
`;

const LEASE_MS = 10 * 60_000;
const HEARTBEAT_MAX_AGE_MS = 2 * 60_000;
/** Audit rows older than this are deleted during site operations. */
export const SITE_AUDIT_RETENTION_MS = 30 * 24 * 60 * 60_000;
export const siteAttemptIdSchema = z.uuidv4();
export const objectIdSchema = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
export const siteClaimSchema = z.strictObject({
  baseRef: z.string().min(1).optional(),
  worker: z.enum(WORKER_NAMES).optional(),
});
export const siteHeartbeatSchema = z.strictObject({
  freeDiskGb: z.number().nonnegative().nullish(),
  worker: z.enum(WORKER_NAMES).optional(),
});
const generation = z.number().int().positive();
export const siteProgressSchema = z.strictObject({ generation, note: z.string() });
const resultSchema = z.strictObject({
  status: z.enum(['succeeded', 'failed']),
  branch: z.string(),
  commit: z.string(),
  summary: z.string().refine((text) => [...text].length <= 2_000),
});
export const siteResultSchema = resultSchema.extend({ generation });

const claimedTaskSchema = z.object({
  id: z.number().int(), projectId: z.string(), title: z.string(), description: z.string(),
  kind: z.enum(TASK_KINDS), category: z.enum(TASK_CATEGORIES), risk: z.enum(TASK_RISKS),
  assignedWorker: z.enum(WORKER_NAMES).nullish(),
  reviewNotes: z.string().optional(),
  reviewedWork: z.strictObject({
    siteId: siteIdSchema, attemptId: siteAttemptIdSchema, commit: objectIdSchema,
  }).optional(),
});

const attemptRowSchema = z.object({
  id: siteAttemptIdSchema, task_id: z.number().int(), site_id: z.string(), generation,
  base_ref: z.string(), status: z.enum(['running', 'expired', 'reported', 'released']),
  claimed_at: z.string(), expires_at: z.string(), last_report_at: z.string().nullable(),
  result_json: z.string().nullable(),
});

export const siteClaimReplySchema = z.strictObject({
  task: claimedTaskSchema.extend({ id: z.int().positive() }),
  attempt: z.strictObject({ id: siteAttemptIdSchema, generation, expiresAt: z.iso.datetime() }),
});
export type SiteClaim = z.infer<typeof siteClaimReplySchema>;

export interface SiteClaimPolicy {
  readonly minFreeDiskGB: number;
  /** Tasks in review at which a project gets no new claims; 0 turns the limit off. */
  readonly maxReviewWaitingPerProject: number;
  /** IANA time zone used to evaluate project quiet hours. */
  readonly timeZone: string;
  readonly hasQuota: (worker: WorkerName, label: string, now: Date) => boolean;
}

type ClaimOperation = z.infer<typeof siteClaimSchema> & {
  readonly action: 'claim';
  readonly policy?: SiteClaimPolicy;
};

type HeartbeatOperation = z.infer<typeof siteHeartbeatSchema> & { readonly action: 'heartbeat' };

type ClaimCandidate =
  | { readonly task: TaskRecord; readonly worker: WorkerName; readonly skippedForQuota: boolean }
  | { readonly action: 'claim_empty' | 'claim_no_quota' };

type ClaimData = Pick<WorkDb, 'sites' | 'goals' | 'getTask' | 'listTasks' | 'listRecentStarts' | 'listProjects'>;

type SiteResult = z.infer<typeof resultSchema>;
type Report = { readonly id: string; readonly generation: number } & (
  | { readonly action: 'progress'; readonly note: string }
  | { readonly action: 'result'; readonly result: SiteResult }
);
export type SiteOperation =
  | ClaimOperation
  | HeartbeatOperation
  | Report;

export type SiteOperationReply = { readonly kind: 'claimed'; readonly claim: SiteClaim }
  | { readonly kind: 'empty' | 'ok' | 'unauthorized' | 'not-found' | 'conflict' };

export interface SiteCredentials {
  readonly id: string;
  readonly token: string;
}

interface AuditEntry {
  readonly siteId: string | null;
  readonly action: string;
  readonly detail?: { readonly attemptId: string; readonly generation: number; readonly note?: string };
}

function mapAttempt(row: Record<string, unknown>) {
  const attempt = attemptRowSchema.parse(row);
  return {
    id: attempt.id, taskId: attempt.task_id, siteId: attempt.site_id, generation: attempt.generation,
    baseRef: attempt.base_ref, status: attempt.status, claimedAt: attempt.claimed_at, expiresAt: attempt.expires_at,
    lastReportAt: attempt.last_report_at,
    result: attempt.result_json === null ? null : resultSchema.parse(JSON.parse(attempt.result_json)),
  };
}

function expiresAt(now: Date): string {
  return new Date(now.getTime() + LEASE_MS).toISOString();
}

export class SiteAttemptStore {
  private readonly db: DatabaseSync;
  private readonly work: ClaimData;

  constructor(db: DatabaseSync, work: ClaimData) {
    this.db = db;
    this.work = work;
  }

  list(): readonly ReturnType<typeof mapAttempt>[] {
    return this.db.prepare('SELECT * FROM site_attempts ORDER BY task_id, generation').all().map(mapAttempt);
  }

  expire(now: Date): void {
    this.db.prepare("UPDATE site_attempts SET status = 'expired' WHERE status = 'running' AND expires_at <= ?")
      .run(now.toISOString());
  }

  audit(entry: AuditEntry, now: Date): void {
    this.db.prepare('INSERT INTO site_audit (ts, site_id, action, detail) VALUES (?, ?, ?, ?)')
      .run(now.toISOString(), entry.siteId, entry.action, JSON.stringify(entry.detail ?? {}));
  }

  /** Idle sites poll every 30 seconds and each poll is audited, so old rows are dropped as new ones arrive. */
  private pruneAudit(now: Date): void {
    this.db.prepare('DELETE FROM site_audit WHERE ts < ?')
      .run(new Date(now.getTime() - SITE_AUDIT_RETENTION_MS).toISOString());
  }

  operate(auth: SiteCredentials, operation: SiteOperation, now: Date): SiteOperationReply {
    return this.write(() => {
      this.expire(now);
      this.pruneAudit(now);
      if (!this.work.sites.verifySiteToken(auth.id, auth.token)) {
        this.audit({ siteId: auth.id, action: 'auth_failed' }, now);
        return { kind: 'unauthorized' };
      }
      switch (operation.action) {
        case 'claim':
          return this.claim(auth.id, operation, now);
        case 'heartbeat':
          this.heartbeat(auth.id, operation, now);
          return { kind: 'ok' };
        default:
          return this.report(auth.id, operation, now);
      }
    });
  }

  release(id: string, now: Date): void {
    this.write(() => {
      const attempt = this.latestAttempt(id);
      if (!attempt || attempt.status === 'released') throw new Error('No releasable site attempt with that ID.');
      const updated = this.db.prepare(`
        UPDATE tasks SET status = 'ready', assigned_worker = NULL, orchestrator = NULL,
          pardev_run = NULL, pardev_task = NULL, started_at = NULL, updated_at = ?
        WHERE id = ? AND status = 'running' AND orchestrator = ?
      `).run(now.toISOString(), attempt.taskId, `site:${attempt.siteId}`);
      if (updated.changes !== 1) throw new Error('The task is no longer held by that site attempt.');
      this.db.prepare("UPDATE site_attempts SET status = 'released' WHERE id = ?").run(id);
      this.audit({ siteId: attempt.siteId, action: 'release', detail: { attemptId: id, generation: attempt.generation } }, now);
    });
  }

  private write<T>(operation: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = operation();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private claim(siteId: string, operation: ClaimOperation, now: Date): SiteOperationReply {
    const resumed = this.resumeClaim(siteId, now, operation.worker);
    if (resumed) return resumed;
    const site = this.work.sites.get(siteId);
    if (!site) throw new Error('The authenticated site is missing.');
    const age = site.lastSeenAt === null ? Infinity : now.getTime() - Date.parse(site.lastSeenAt);
    const minimum = operation.policy?.minFreeDiskGB ?? DEFAULT_WORK_LIMITS.minFreeDiskGB;
    if (site.freeDiskGb === null || site.freeDiskGb < minimum) {
      this.audit({ siteId, action: 'claim_low_disk' }, now);
      return { kind: 'empty' };
    }
    if (!(age >= 0 && age <= HEARTBEAT_MAX_AGE_MS)) {
      this.audit({ siteId, action: 'claim_stale' }, now);
      return { kind: 'empty' };
    }
    const candidate = this.pickCandidate(site, operation, now);
    if ('action' in candidate) {
      this.audit({ siteId, action: candidate.action }, now);
      return { kind: 'empty' };
    }
    if (candidate.skippedForQuota) this.audit({ siteId, action: 'claim_no_quota' }, now);
    const { task, worker } = candidate;
    const attempt = this.startAttempt({ siteId, task, worker, baseRef: operation.baseRef }, now);
    if (site.accounts[worker] === undefined) {
      this.audit({ siteId, action: 'quota_unknown', detail: { attemptId: attempt.id, generation: attempt.generation } }, now);
    }
    return { kind: 'claimed', claim: { task: this.claimTask(task, siteId, worker), attempt } };
  }

  private claimTask(task: TaskRecord | null, siteId: string, assignedWorker = task?.assignedWorker) {
    if (!task) throw new Error('The claimed task is missing.');
    // Released attempts and unharvested reports were never presented to the reviewer.
    const reviewedWork = task.reviewRounds > 0 ? this.db.prepare(`
      SELECT attempt.site_id AS siteId, attempt.id AS attemptId, json_extract(attempt.result_json, '$.commit') AS "commit"
      FROM site_attempts AS attempt JOIN site_harvests AS harvest ON harvest.attempt_id = attempt.id
      WHERE attempt.task_id = ? AND harvest.outcome = 'review'
      ORDER BY attempt.generation DESC LIMIT 1
    `).get(task.id) : undefined;
    return claimedTaskSchema.parse({
      ...task, assignedWorker, reviewedWork: reviewedWork?.siteId === siteId ? reviewedWork : undefined,
      reviewNotes: task.reviewRounds > 0 ? task.reviewNotes ?? undefined : undefined,
    });
  }

  private resumeClaim(siteId: string, now: Date, worker?: WorkerName): SiteOperationReply | null {
    const row = this.db.prepare(`
      SELECT * FROM site_attempts WHERE site_id = ? AND status = 'running'
      ORDER BY claimed_at, id LIMIT 1
    `).get(siteId);
    if (!row) return null;
    const { id, taskId, generation, expiresAt } = mapAttempt(row);
    const task = this.claimTask(this.work.getTask(taskId), siteId);
    if (worker !== undefined && worker !== task.assignedWorker) return { kind: 'empty' };
    this.audit({ siteId, action: 'claim_resume', detail: { attemptId: id, generation } }, now);
    return { kind: 'claimed', claim: { task, attempt: { id, generation, expiresAt } } };
  }

  private pickCandidate(site: SiteRecord, operation: ClaimOperation, now: Date): ClaimCandidate {
    const workers = site.workers.filter((worker) => operation.worker === undefined || worker === operation.worker);
    if (workers.length === 0) return { action: 'claim_empty' };
    const projects = new Map(this.work.listProjects().map((project) => [project.id, project]));
    const timeZone = operation.policy?.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
    // Focus and quiet hours only gate new claims, as in VPS dispatch. A running attempt resumes before this point.
    const open = site.projects.filter((id) => {
      const project = projects.get(id);
      if (!project) return false;
      const focused = project.focusedUntil !== null && Date.parse(project.focusedUntil) > now.getTime();
      return !focused && !isInQuietHours(now, project.quietHours, timeZone);
    });
    const eligible = new Set(this.db.prepare(`
      SELECT task.id
      FROM tasks AS task JOIN projects AS project ON project.id = task.project_id
      WHERE task.status = 'ready'
        AND ((project.site_only = 0 AND task.kind = 'implement' AND task.review_rounds = 0)
          OR (project.site_only = 1 AND task.kind IN (SELECT value FROM json_each(?))))
        AND project.enabled = 1 AND project.id IN (SELECT value FROM json_each(?))
        AND (${PROJECT_SLOT_COUNT_SQL}) < project.concurrency
        AND NOT EXISTS (SELECT 1 FROM site_attempts WHERE task_id = task.id AND status = 'running')
    `).all(JSON.stringify(WRITING_TASK_KINDS), JSON.stringify(open)).map((row) => row.id));
    if (eligible.size === 0) return { action: 'claim_empty' };
    const history = this.work.listTasks();
    const ready = orderReadyTasks({
      ready: history.filter((task) => task.status === 'ready'),
      projects,
      recentStarts: this.work.listRecentStarts(now),
      activeGoalIds: new Set(this.work.goals.list().map(({ id }) => id)),
    });
    const available = new Set(workers.filter((worker) => {
      const label = site.accounts[worker];
      return label === undefined || operation.policy?.hasQuota(worker, label, now);
    }));
    const active = activeImplementations(history);
    const limits = operation.policy ?? DEFAULT_WORK_LIMITS;
    const backlog = countBacklog(history);
    let skippedForQuota = false;
    for (const task of ready) {
      if (task.requiredCheck || !eligible.has(task.id) || reviewWaitingStopReason(limits, backlog, task.projectId)) continue;
      // Rework continues its own implementation, so only first rounds count as duplicates.
      if (task.kind === 'implement' && task.reviewRounds === 0 && active.has(implementationKey(task))) continue;
      // Only site-only projects reach this point for rework. The Codex default is for local dispatch.
      const compatible = task.reviewRounds > 0 || task.preferredWorker === null
        ? workers
        : workers.filter((worker) => worker === task.preferredWorker);
      const worker = compatible.find((worker) => available.has(worker));
      if (worker) return { task, worker, skippedForQuota };
      skippedForQuota ||= compatible.length > 0;
    }
    return { action: skippedForQuota ? 'claim_no_quota' : 'claim_empty' };
  }

  private startAttempt(
    { siteId, task, worker, baseRef }: {
      siteId: string; task: TaskRecord; worker: WorkerName; baseRef: string | undefined;
    },
    now: Date,
  ): SiteClaim['attempt'] {
    const at = now.toISOString();
    const updated = this.db.prepare(`
      UPDATE tasks SET status = 'running',
        assigned_worker = ?,
        orchestrator = ?, pardev_run = NULL, pardev_task = NULL,
        started_at = ?, updated_at = ?, finished_at = NULL
      WHERE id = ? AND status = 'ready'
    `).run(worker, `site:${siteId}`, at, at, task.id);
    if (updated.changes !== 1) throw new Error('The ready task changed during claim.');
    const id = randomUUID();
    const expiration = expiresAt(now);
    const row = this.db.prepare(`
      INSERT INTO site_attempts (id, task_id, site_id, generation, base_ref, status, claimed_at, expires_at)
      VALUES (?, ?, ?, (SELECT COALESCE(MAX(generation), 0) + 1 FROM site_attempts WHERE task_id = ?),
        ?, 'running', ?, ?) RETURNING generation
    `).get(id, task.id, siteId, task.id, baseRef ?? `tw/base/${task.projectId}`, at, expiration);
    const attempt = { id, generation: generation.parse(row?.generation), expiresAt: expiration };
    this.audit({ siteId, action: 'claim', detail: { attemptId: id, generation: attempt.generation } }, now);
    return attempt;
  }

  private heartbeat(siteId: string, { freeDiskGb, worker }: HeartbeatOperation, now: Date): void {
    const at = now.toISOString();
    this.db.prepare(`
      UPDATE sites SET last_seen_at = ?, free_disk_gb = CASE WHEN ? THEN ? ELSE free_disk_gb END,
        updated_at = ? WHERE id = ?
    `).run(at, freeDiskGb === undefined ? 0 : 1, freeDiskGb ?? null, at, siteId);
    // Clients that predate the worker field omit it, so their heartbeats still extend every running attempt.
    this.db.prepare(`
      UPDATE site_attempts SET expires_at = ? WHERE site_id = ? AND status = 'running'
        AND (? OR task_id IN (SELECT id FROM tasks WHERE assigned_worker = ?))
    `).run(expiresAt(now), siteId, worker === undefined ? 1 : 0, worker ?? null);
  }

  private report(siteId: string, report: Report, now: Date): SiteOperationReply {
    const { id, generation, action } = report;
    const detail = { attemptId: id, generation };
    const owned = this.db.prepare('SELECT 1 FROM site_attempts WHERE id = ? AND site_id = ?').get(id, siteId);
    if (!owned) {
      this.audit({ siteId, action: `${action}_not_found`, detail }, now);
      return { kind: 'not-found' };
    }
    const attempt = this.latestAttempt(id);
    if (attempt?.status !== 'running' || attempt.generation !== generation) {
      this.audit({ siteId, action: `${action}_conflict`, detail }, now);
      return { kind: 'conflict' };
    }
    this.db.prepare('UPDATE site_attempts SET status = ?, last_report_at = ?, result_json = ? WHERE id = ?')
      .run(action === 'result' ? 'reported' : 'running', now.toISOString(),
        action === 'result' ? JSON.stringify(report.result) : null, id);
    const auditDetail = action === 'progress'
      ? { ...detail, note: report.note.replace(/[A-Za-z0-9_-]{43,}/g, '[redacted]') }
      : detail;
    this.audit({ siteId, action, detail: auditDetail }, now);
    return { kind: 'ok' };
  }

  private latestAttempt(id: string): ReturnType<typeof mapAttempt> | null {
    const row = this.db.prepare(`
      SELECT * FROM site_attempts AS attempt WHERE id = ?
        AND generation = (SELECT MAX(generation) FROM site_attempts WHERE task_id = attempt.task_id)
    `).get(id);
    return row ? mapAttempt(row) : null;
  }
}
