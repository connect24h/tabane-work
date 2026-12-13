import { spawnSync } from 'node:child_process';
import { lstatSync, statfsSync } from 'node:fs';
import { join } from 'node:path';
import { assertSafeRepoPath } from '../domain/autonomy.ts';
import type { ReportTask } from '../store/work-db.ts';
import { openTrustedWorktree } from './pardev-worktree.ts';

const checkoutSegment = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

export interface DiskMetrics {
  readonly worktreeBytes: number | null;
  readonly availableBytes: number | null;
}

export interface ReportDiskOptions {
  readonly worktreeRoot: string;
  readonly protectedPaths?: readonly string[];
}

interface ReportProject {
  readonly id: string;
  readonly repoPath: string;
  readonly tasks: readonly ReportTask[];
}

export function measureReportDisks(projects: readonly ReportProject[], options: ReportDiskOptions) {
  const root = checkedMeasurement(options.worktreeRoot, options.protectedPaths, availableBytes);
  const measured = new Map<string, DiskMetrics>();
  const all = new Map<string, DiskMetrics>();
  const perProject = new Map<string, DiskMetrics>();

  for (const project of projects) {
    const trees = new Map<string, DiskMetrics>();
    const recordedPaths = new Set(project.tasks.flatMap((task) => checkoutPaths(task, options.worktreeRoot)));
    for (const recorded of recordedPaths) {
      const path = checkedMeasurement(recorded, options.protectedPaths, (candidate) => {
        if (!lstatSync(candidate, { throwIfNoEntry: false })) return undefined;
        return openTrustedWorktree(assertSafeRepoPath(project.repoPath, options.protectedPaths), candidate).path;
      });
      if (path === undefined) continue;
      if (path !== null && !measured.has(path)) {
        measured.set(path, { worktreeBytes: checkoutBytes(path), availableBytes: availableBytes(path) });
      }
      const disk = (path !== null ? measured.get(path) : undefined) ??
        { worktreeBytes: null, availableBytes: null };
      trees.set(path ?? recorded, disk);
      // Keep a failed project binding distinct from any other project's verified checkout.
      all.set(path ?? JSON.stringify([project.id, recorded]), disk);
    }
    perProject.set(project.id, combineDisks(trees, root));
  }
  return { overall: combineDisks(all, root), projects: perProject };
}

function checkoutPaths(task: ReportTask, root: string): string[] {
  const paths = task.worktreePath ? [task.worktreePath] : [];
  const { reviewPardevRun, reviewPardevTask } = task;
  if (!reviewPardevRun || !reviewPardevTask ||
      !checkoutSegment.test(reviewPardevRun) || !checkoutSegment.test(reviewPardevTask)) return paths;
  return [...paths, join(root, reviewPardevRun, reviewPardevTask, 'worktree-checkout')];
}

function checkedMeasurement<T>(
  path: string, protectedPaths: readonly string[] | undefined, measure: (path: string) => T,
): T | null {
  try {
    return measure(assertSafeRepoPath(path, protectedPaths));
  } catch {
    return null;
  }
}

function availableBytes(path: string): number | null {
  try {
    const stats = statfsSync(path);
    const available = stats.bsize * stats.bavail;
    return Number.isSafeInteger(available) && available >= 0 ? available : null;
  } catch {
    return null;
  }
}

function checkoutBytes(path: string): number | null {
  const result = spawnSync('du', ['-skx', path], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000, env: { ...process.env, LC_ALL: 'C' },
  });
  if (result.status !== 0) return null;
  const kib = /^(\d+)\t/.exec(result.stdout)?.[1];
  const bytes = Number(kib) * 1024;
  return Number.isSafeInteger(bytes) ? bytes : null;
}

function combineDisks(disks: ReadonlyMap<string, DiskMetrics>, root: number | null): DiskMetrics {
  let total: number | null = 0;
  let free: number | null = null;
  for (const disk of disks.values()) {
    total = total === null || disk.worktreeBytes === null ? null : total + disk.worktreeBytes;
    if (disk.availableBytes !== null) free = Math.min(free ?? Infinity, disk.availableBytes);
  }
  return { worktreeBytes: total !== null && Number.isSafeInteger(total) ? total : null, availableBytes: free ?? root };
}
