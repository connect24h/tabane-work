import { z } from 'zod';
import { TASK_KINDS, type TaskKind } from '../domain/budget.ts';
import { readReportSnapshot, type ReportTask } from '../store/work-db.ts';
import { measureReportDisks, type DiskMetrics, type ReportDiskOptions } from './report-disk.ts';

const DAY_MS = 24 * 60 * 60 * 1000;
const positiveDays = z.string().regex(/^\d+$/).transform(Number).pipe(z.int().min(1));
const isoDate = z.union([z.iso.date(), z.iso.datetime({ offset: true })]);
const taskKind = z.enum(TASK_KINDS);
type FailureKind = Exclude<TaskKind, 'propose'> | 'scan' | 'unknown';

interface Period {
  readonly since: string;
  readonly until: string;
}

interface ReportOptions {
  readonly period: Period;
  readonly staleDays: number;
}

export function reportOptions(
  values: { readonly since?: string; readonly days?: string; readonly staleDays?: string },
  now: Date,
): ReportOptions {
  const days = positiveDays.safeParse(values.days ?? '7');
  if (!days.success) throw new Error('--days には正の整数を指定してください。');
  const staleDays = positiveDays.safeParse(values.staleDays ?? '30');
  if (!staleDays.success) throw new Error('--stale-days には正の整数を指定してください。');
  const since = isoDate.safeParse(values.since);
  if (values.since !== undefined && !since.success) {
    throw new Error('--since には ISO 日付またはタイムゾーン付きの ISO 日時を指定してください。');
  }
  const start = new Date(since.success ? since.data : now.getTime() - days.data * DAY_MS);
  if (Number.isNaN(start.getTime())) throw new Error('--days が日付の範囲を超えています。');
  if (start > now) throw new Error('--since は現在以前の日付を指定してください。');
  return { period: { since: start.toISOString(), until: now.toISOString() }, staleDays: staleDays.data };
}

interface PendingProposal {
  readonly taskId: number;
  readonly projectId: string;
  readonly pendingSince: string;
}

interface Acceptance {
  readonly source: string | null;
  readonly accepted: number;
  readonly decided: number;
  readonly rate: number;
}

interface Metrics {
  readonly done: number;
  readonly rejected: number;
  readonly failed: { readonly total: number; readonly byKind: Readonly<Partial<Record<FailureKind, number>>> };
  readonly medianExecutionMs: number | null;
  readonly medianReviewWaitMs: number | null;
  readonly rework: { readonly needsFix: number; readonly reviewed: number; readonly rate: number | null };
  readonly rerunTasks: number;
  readonly acceptanceBySource: readonly Acceptance[];
  readonly approvalPending: { readonly count: number; readonly oldestAt: string | null };
  readonly reviewPending: number;
  readonly reviewIncomplete: number;
  readonly disk: DiskMetrics;
}

export interface WorkReport extends ReportOptions {
  readonly overall: Metrics;
  readonly projects: readonly (Metrics & { readonly projectId: string })[];
  readonly staleProposals: readonly PendingProposal[];
}

export function collectReport(dbPath: string, options: ReportOptions, diskOptions: ReportDiskOptions): WorkReport {
  const { period, staleDays } = options;
  const { projects, tasks } = readReportSnapshot(dbPath, period.until);
  const byProject = groupByProject(tasks);
  const pending = pendingProposals(tasks);
  const pendingByProject = groupByProject(pending);
  const disks = measureReportDisks(projects.map((project) => ({
    ...project, tasks: byProject.get(project.id) ?? [],
  })), diskOptions);
  const staleCutoff = Date.parse(period.until) - staleDays * DAY_MS;
  return {
    ...options,
    overall: { ...taskMetrics(tasks, pending, period), disk: disks.overall },
    projects: projects.map(({ id }) => ({
      projectId: id,
      ...taskMetrics(byProject.get(id) ?? [], pendingByProject.get(id) ?? [], period),
      disk: disks.projects.get(id)!,
    })),
    staleProposals: pending.filter(({ pendingSince }) => Date.parse(pendingSince) <= staleCutoff),
  };
}

function groupByProject<T extends { readonly projectId: string }>(items: readonly T[]): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const group = groups.get(item.projectId);
    if (group) group.push(item);
    else groups.set(item.projectId, [item]);
  }
  return groups;
}

function pendingProposals(tasks: readonly ReportTask[]): PendingProposal[] {
  return tasks.filter(({ status }) => status === 'proposed')
    .map((task) => ({
      taskId: task.id,
      projectId: task.projectId,
      pendingSince: task.reviewStatus === 'needs_fix' ? task.updatedAt : task.createdAt,
    }))
    .sort((left, right) => left.pendingSince.localeCompare(right.pendingSince) || left.taskId - right.taskId);
}

function taskMetrics(
  tasks: readonly ReportTask[], pending: readonly PendingProposal[], period: Period,
): Omit<Metrics, 'disk'> {
  const outcomes = tasks.filter((task) => inPeriod(task.updatedAt, period));
  const done = outcomes.filter((task) => task.status === 'done');
  // Manual completion fills finishedAt even if only a previous attempt has run.
  const startedDone = done.filter((task) => task.startedAt !== null);
  const rejected = outcomes.filter((task) => task.status === 'rejected');
  const failed = tasks.filter((task) => task.status === 'failed' && inPeriod(task.finishedAt, period));
  const byKind: Partial<Record<FailureKind, number>> = { implement: 0, scan: 0 };
  for (const task of failed) {
    const kind = failureKind(task.kind);
    byKind[kind] = (byKind[kind] ?? 0) + 1;
  }
  const finished = tasks.filter((task) => inPeriod(task.finishedAt, period));
  const reviewed = outcomes.filter((task) => needsFix(task) || task.reviewStatus === 'passed');
  const returned = reviewed.filter(needsFix).length;
  return {
    done: done.length,
    rejected: rejected.length,
    failed: { total: failed.length, byKind },
    medianExecutionMs: median(finished.map((task) => elapsed(task.startedAt, task.finishedAt))),
    medianReviewWaitMs: median([...startedDone, ...rejected].map((task) => elapsed(task.finishedAt, task.updatedAt))),
    rework: { needsFix: returned, reviewed: reviewed.length, rate: reviewed.length ? returned / reviewed.length : null },
    rerunTasks: tasks.filter((task) => task.runCount >= 2 && inPeriod(task.lastRunAt, period)).length,
    acceptanceBySource: acceptanceBySource(tasks, period),
    approvalPending: { count: pending.length, oldestAt: pending[0]?.pendingSince ?? null },
    reviewPending: tasks.filter((task) => task.status === 'review' && task.reviewStatus !== 'error').length,
    reviewIncomplete: tasks.filter((task) => task.status === 'review' && task.reviewStatus === 'error').length,
  };
}

function needsFix(task: ReportTask): boolean {
  return task.reviewRounds > 0 || task.reviewStatus === 'needs_fix';
}

function failureKind(value: string): FailureKind {
  if (isScan(value)) return 'scan';
  const kind = taskKind.safeParse(value);
  return kind.success && kind.data !== 'propose' ? kind.data : 'unknown';
}

function isScan(kind: string): boolean {
  return kind === 'propose' || kind === 'scan';
}

function inPeriod(at: string | null, { since, until }: Period): boolean {
  return at !== null && since <= at && at <= until;
}

function elapsed(start: string | null, end: string | null): number | null {
  if (start === null || end === null) return null;
  const delta = Date.parse(end) - Date.parse(start);
  return Number.isFinite(delta) && delta >= 0 ? delta : null;
}

function median(durations: readonly (number | null)[]): number | null {
  const sorted = durations.filter((value) => value !== null).sort((a, b) => a - b);
  if (!sorted.length) return null;
  const middle = Math.floor(sorted.length / 2);
  return (sorted[Math.floor((sorted.length - 1) / 2)]! + sorted[middle]!) / 2;
}

function acceptanceBySource(tasks: readonly ReportTask[], period: Period): Acceptance[] {
  const counts = new Map<string | null, { accepted: number; decided: number }>();
  for (const task of tasks) {
    if (isScan(task.kind)) continue;
    // The current schema stores neither the approval timestamp nor the initial status.
    const firstStart = task.firstRunAt ?? task.startedAt;
    if (task.status === 'proposed' && firstStart === null) continue;
    const accepted = task.status !== 'rejected' || firstStart !== null;
    if (!inPeriod(firstStart ?? task.updatedAt, period)) continue;
    const source = publicSource(task.createdBy);
    const count = counts.get(source) ?? { accepted: 0, decided: 0 };
    count.decided += 1;
    if (accepted) count.accepted += 1;
    counts.set(source, count);
  }
  return Array.from(counts, ([source, count]) => ({ source, ...count, rate: count.accepted / count.decided }))
    .sort((a, b) => (a.source ?? '').localeCompare(b.source ?? ''));
}

function publicSource(value: string): string | null {
  // Source labels can be supplied through --by. Suppress free text, email addresses and URLs.
  return /^(?:auto-scan:)?[a-zA-Z0-9][a-zA-Z0-9._-]{0,39}$/.test(value) ? value : null;
}
