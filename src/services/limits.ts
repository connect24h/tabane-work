import { readFileSync, realpathSync, statfsSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import type { WorkLimits } from '../config/local-config.ts';
import type { ProjectRecord, TaskRecord } from '../store/work-db.ts';

export const BYTES_PER_GB = 1024 ** 3;

/** Free space under the directory that holds worker checkouts, or why it could not be measured. */
export type DiskReading =
  | { readonly path: string; readonly freeBytes: number }
  | { readonly path: string; readonly error: string };

export function checkoutRoot(home = process.env.PARDEV_HOME): string {
  return resolve(home ?? join(homedir(), '.local/state/pardev'));
}

/** pardev places checkouts beside the repository, under <root>/<run>/<task>. */
export function externalCheckoutRoot(repo: string): string {
  return join(dirname(repo), '.pardev-wt', basename(repo));
}

type StatfsFn = (path: string) => { readonly bavail: number | bigint; readonly bsize: number | bigint };

function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

/** Measures with statfs at the nearest existing ancestor, since the checkout root may not exist yet. */
export function measureFreeDisk(path: string, statfs: StatfsFn = statfsSync): DiskReading {
  let current = resolve(path);
  for (;;) {
    try {
      const stats = statfs(current);
      const freeBytes = Number(stats.bavail) * Number(stats.bsize);
      if (!Number.isFinite(freeBytes) || freeBytes < 0) return { path, error: 'statfs returned an invalid size' };
      return { path, freeBytes };
    } catch (error) {
      const parent = dirname(current);
      if (!isMissing(error) || parent === current) {
        return { path, error: error instanceof Error ? error.message : String(error) };
      }
      current = parent;
    }
  }
}

export function measureCheckoutDisks(
  projects: readonly ProjectRecord[], measure: (path: string) => DiskReading = measureFreeDisk,
): readonly DiskReading[] {
  const roots = new Set([checkoutRoot()]);
  const failures: DiskReading[] = [];
  if (process.env.PARDEV_BIN !== undefined) {
    for (const { enabled, repoPath } of projects) {
      if (!enabled) continue;
      try {
        roots.add(externalCheckoutRoot(realpathSync(repoPath)));
      } catch (error) {
        const path = externalCheckoutRoot(repoPath);
        if (isMissing(error)) roots.add(path);
        else failures.push({ path, error: error instanceof Error ? error.message : String(error) });
      }
    }
  }
  const readings = [...roots].map((path) => measure(path));
  return readings.concat(failures);
}

export function leastFreeDisk(disks: readonly DiskReading[] = []): DiskReading | undefined {
  let least: Extract<DiskReading, { freeBytes: number }> | undefined;
  for (const disk of disks) {
    if ('error' in disk) return disk;
    if (!least || disk.freeBytes < least.freeBytes) least = disk;
  }
  return least;
}

export function freeDiskGB(disk: DiskReading | undefined): number | null {
  if (!disk || !('freeBytes' in disk)) return null;
  return Math.floor((disk.freeBytes / BYTES_PER_GB) * 10) / 10;
}

/** Why the free-space limit stops all new work, or null; an unmeasured disk counts as full. */
export function diskStopReason(limits: WorkLimits, disk: DiskReading | undefined): string | null {
  if (!(limits.minFreeDiskGB > 0)) return null;
  if (!disk) return 'free disk space was not measured; stopping new work';
  if ('error' in disk) return `could not measure free disk space under ${disk.path} (${disk.error}); stopping new work`;
  if (disk.freeBytes >= limits.minFreeDiskGB * BYTES_PER_GB) return null;
  return `free disk space under ${disk.path} is ${freeDiskGB(disk)} GB, below the ${limits.minFreeDiskGB} GB minimum`;
}

const MEMINFO_PATH = '/proc/meminfo';

/** MemAvailable in MB; null off Linux or when /proc/meminfo cannot be read, so the memory limit does not apply. */
export function readAvailableMemoryMB(
  platform: string = process.platform, read: () => string = () => readFileSync(MEMINFO_PATH, 'utf8'),
): number | null {
  if (platform !== 'linux') return null;
  try {
    const match = /^MemAvailable:\s+(\d+)\s+kB\s*$/m.exec(read());
    return match ? Math.floor(Number(match[1]) / 1024) : null;
  } catch {
    return null;
  }
}

/** Why low memory pauses new tasks and auto-scans, or null; an unknown reading pauses nothing. */
export function memoryStopReason(limits: WorkLimits, availableMB: number | null | undefined): string | null {
  if (!(limits.minFreeMemoryMB > 0) || availableMB === null || availableMB === undefined) return null;
  if (availableMB >= limits.minFreeMemoryMB) return null;
  return `available memory is ${availableMB} MB, below the ${limits.minFreeMemoryMB} MB minimum; new tasks and auto-scan are paused`;
}

export interface BacklogCounts {
  readonly proposedTotal: number;
  readonly proposedByProject: ReadonlyMap<string, number>;
  readonly reviewByProject: ReadonlyMap<string, number>;
}

export function countBacklog(tasks: readonly TaskRecord[]): BacklogCounts {
  const proposedByProject = new Map<string, number>();
  const reviewByProject = new Map<string, number>();
  for (const task of tasks) {
    const counts = task.status === 'proposed' ? proposedByProject : task.status === 'review' ? reviewByProject : null;
    if (counts) counts.set(task.projectId, (counts.get(task.projectId) ?? 0) + 1);
  }
  const proposedTotal = [...proposedByProject.values()].reduce((sum, count) => sum + count, 0);
  return { proposedTotal, proposedByProject, reviewByProject };
}

const reached = (count: number, limit: number): boolean => limit > 0 && count >= limit;

export function totalProposalStopReason(limits: WorkLimits, counts: BacklogCounts): string | null {
  return reached(counts.proposedTotal, limits.maxProposedTotal)
    ? `${counts.proposedTotal} proposals await approval in total (limit ${limits.maxProposedTotal})`
    : null;
}

export function projectProposalStopReason(limits: WorkLimits, counts: BacklogCounts, projectId: string): string | null {
  const count = counts.proposedByProject.get(projectId) ?? 0;
  return reached(count, limits.maxProposedPerProject)
    ? `project ${projectId} has ${count} proposals awaiting approval (limit ${limits.maxProposedPerProject})`
    : null;
}

export function reviewWaitingStopReason(
  limits: Pick<WorkLimits, 'maxReviewWaitingPerProject'>, counts: Pick<BacklogCounts, 'reviewByProject'>, projectId: string,
): string | null {
  const count = counts.reviewByProject.get(projectId) ?? 0;
  return reached(count, limits.maxReviewWaitingPerProject)
    ? `project ${projectId} has ${count} tasks waiting for review (limit ${limits.maxReviewWaitingPerProject})`
    : null;
}

export type LimitScope = 'all' | 'new-work' | 'auto-scan' | 'implement';

export interface LimitStop {
  /** `all` stops implementations, auto-scans and cross-reviews; `new-work` leaves cross-reviews running. */
  readonly scope: LimitScope;
  readonly project: string | null;
  readonly reason: string;
  readonly oldestWaitingAt?: string;
}

export interface LimitsReport {
  readonly limits: WorkLimits;
  readonly current: {
    readonly proposedTotal: number;
    readonly freeDiskGB: number | null;
    readonly diskPath: string | null;
    readonly disks: readonly DiskReading[];
    /** MemAvailable in MB; null when it was not read (not Linux, or /proc/meminfo unreadable). */
    readonly availableMemoryMB: number | null;
    readonly projects: readonly { readonly id: string; readonly proposed: number; readonly reviewWaiting: number }[];
  };
  readonly stopped: readonly LimitStop[];
  /** False when new proposals would exceed the total limit or the disk is short; external importers should wait. */
  readonly acceptingProposals: boolean;
  readonly acceptingProposalsByProject: Readonly<Record<string, boolean>>;
}

export interface LimitsInput {
  readonly limits: WorkLimits;
  readonly projects: readonly ProjectRecord[];
  readonly tasks: readonly TaskRecord[];
  readonly disks: readonly DiskReading[];
  /** MemAvailable in MB; the memory limit does not apply when null or omitted. */
  readonly availableMemoryMB?: number | null;
}

function collectStops(input: LimitsInput, counts: BacklogCounts, disk: DiskReading | undefined): LimitStop[] {
  const { limits, projects, tasks } = input;
  const stops: LimitStop[] = [];
  const add = (scope: LimitScope, project: string | null, reason: string | null): void => {
    if (!reason) return;
    const oldestWaitingAt = scope === 'all' || scope === 'new-work' ? undefined : oldestWaiting(tasks, scope, project);
    stops.push({ scope, project, reason, ...(oldestWaitingAt === undefined ? {} : { oldestWaitingAt }) });
  };
  add('all', null, diskStopReason(limits, disk));
  add('new-work', null, memoryStopReason(limits, input.availableMemoryMB));
  add('auto-scan', null, totalProposalStopReason(limits, counts));
  for (const { id } of projects) {
    add('auto-scan', id, projectProposalStopReason(limits, counts, id));
    add('implement', id, reviewWaitingStopReason(limits, counts, id));
  }
  return stops;
}

function oldestWaiting(tasks: readonly TaskRecord[], scope: LimitScope, project: string | null): string | undefined {
  const status = scope === 'implement' ? 'review' : 'proposed';
  let oldest: string | undefined;
  for (const task of tasks) {
    if (task.status !== status || (project !== null && task.projectId !== project)) continue;
    if (status === 'review' && task.reviewStatus === 'running') continue;
    if (oldest === undefined || task.updatedAt < oldest) oldest = task.updatedAt;
  }
  return oldest;
}

export function evaluateLimits(input: LimitsInput): LimitsReport {
  const counts = countBacklog(input.tasks);
  const disk = leastFreeDisk(input.disks);
  const stopped = collectStops(input, counts, disk);
  // Low memory pauses local workers only; proposals can still be registered.
  const proposalStops = new Set(stopped
    .filter(({ scope }) => scope === 'all' || scope === 'auto-scan').map(({ project }) => project));
  const acceptingProposals = !proposalStops.has(null);
  return {
    limits: input.limits,
    current: {
      proposedTotal: counts.proposedTotal,
      freeDiskGB: freeDiskGB(disk),
      diskPath: disk?.path ?? null,
      disks: input.disks,
      availableMemoryMB: input.availableMemoryMB ?? null,
      projects: input.projects.map(({ id }) => ({
        id, proposed: counts.proposedByProject.get(id) ?? 0, reviewWaiting: counts.reviewByProject.get(id) ?? 0,
      })),
    },
    stopped,
    acceptingProposals,
    acceptingProposalsByProject: Object.fromEntries(input.projects.map(({ id }) => [id, acceptingProposals && !proposalStops.has(id)])),
  };
}
