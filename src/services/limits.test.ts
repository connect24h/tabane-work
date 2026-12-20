import { describe, expect, it } from 'vitest';
import { DEFAULT_WORK_LIMITS } from '../config/local-config.ts';
import { DEFAULT_AUTONOMY } from '../domain/autonomy.ts';
import type { ProjectRecord, TaskRecord } from '../store/work-db.ts';
import { diskStopReason, evaluateLimits, measureFreeDisk } from './limits.ts';

const GB = 1024 ** 3;

function enoent(path: string): Error {
  return Object.assign(new Error(`ENOENT: no such file or directory, statfs '${path}'`), { code: 'ENOENT' });
}

describe('measureFreeDisk', () => {
  it('multiplies available blocks by the block size', () => {
    expect(measureFreeDisk('/tmp/runs', () => ({ bavail: 4n, bsize: 4096n }))).toEqual({ path: '/tmp/runs', freeBytes: 16_384 });
  });

  it('measures at the nearest existing ancestor when the checkout root does not exist yet', () => {
    const seen: string[] = [];
    const reading = measureFreeDisk('/tmp/missing/runs', (path) => {
      seen.push(path);
      if (path !== '/tmp') throw enoent(path);
      return { bavail: 10, bsize: 1024 };
    });
    expect(seen).toEqual(['/tmp/missing/runs', '/tmp/missing', '/tmp']);
    expect(reading).toEqual({ path: '/tmp/missing/runs', freeBytes: 10_240 });
  });

  it('reports a statfs failure instead of throwing', () => {
    const reading = measureFreeDisk('/tmp/runs', () => {
      throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
    });
    expect(reading).toEqual({ path: '/tmp/runs', error: 'EACCES: permission denied' });
  });
});

describe('diskStopReason', () => {
  const limits = { ...DEFAULT_WORK_LIMITS, minFreeDiskGB: 15 };

  it('runs at exactly the minimum and stops just below it', () => {
    expect(diskStopReason(limits, { path: '/tmp/runs', freeBytes: 15 * GB })).toBeNull();
    expect(diskStopReason(limits, { path: '/tmp/runs', freeBytes: 15 * GB - 1 }))
      .toMatch(/free disk space under \/tmp\/runs is 14\.9 GB, below the 15 GB minimum/);
  });

  it('stops when the disk could not be measured', () => {
    expect(diskStopReason(limits, { path: '/tmp/runs', error: 'EIO' })).toMatch(/could not measure free disk space.*EIO/);
    expect(diskStopReason(limits, undefined)).toMatch(/not measured/);
  });

  it('ignores the disk when the limit is 0', () => {
    expect(diskStopReason({ ...limits, minFreeDiskGB: 0 }, { path: '/tmp/runs', error: 'EIO' })).toBeNull();
  });
});

const project = (id: string): ProjectRecord => ({
  id, repoPath: `/tmp/${id}`, defaultBranch: 'main', priority: 50, concurrency: 1, testCommand: null,
  lintCommand: null, slackChannel: null, quietHours: null, autonomy: DEFAULT_AUTONOMY, enabled: true,
  siteOnly: false, sourceManifest: null, lastScannedAt: null, focusedUntil: null, allocation: null,
  createdAt: '2026-12-05T00:00:00.000Z', updatedAt: '2026-12-05T00:00:00.000Z',
});

const task = (id: number, projectId: string, status: TaskRecord['status']): TaskRecord =>
  ({ id, projectId, status, kind: 'implement', updatedAt: `2026-12-0${id === 3 ? 1 : id + 1}T00:00:00.000Z` } as TaskRecord);

describe('evaluateLimits', () => {
  it('reports limits, current counts and every stopped item', () => {
    const tasks = [
      ...[1, 2].map((id) => task(id, 'a', 'proposed')),
      task(3, 'b', 'proposed'),
      task(4, 'a', 'review'),
      task(5, 'a', 'ready'),
    ];
    const limits = { maxProposedPerProject: 2, maxProposedTotal: 3, maxReviewWaitingPerProject: 1, minFreeDiskGB: 15 };
    const disks = [{ path: '/tmp/runs', freeBytes: 10 * GB }];
    const report = evaluateLimits({ limits, projects: [project('a'), project('b')], tasks, disks });

    expect(report.limits).toEqual(limits);
    expect(report.current).toEqual({
      proposedTotal: 3, freeDiskGB: 10, diskPath: '/tmp/runs', disks,
      projects: [{ id: 'a', proposed: 2, reviewWaiting: 1 }, { id: 'b', proposed: 1, reviewWaiting: 0 }],
    });
    expect(report.stopped).toEqual([
      { scope: 'all', project: null, reason: expect.stringMatching(/below the 15 GB minimum/) },
      { scope: 'auto-scan', project: null, reason: '3 proposals await approval in total (limit 3)', oldestWaitingAt: tasks[2]!.updatedAt },
      { scope: 'auto-scan', project: 'a', reason: 'project a has 2 proposals awaiting approval (limit 2)', oldestWaitingAt: tasks[0]!.updatedAt },
      { scope: 'implement', project: 'a', reason: 'project a has 1 tasks waiting for review (limit 1)', oldestWaitingAt: tasks[3]!.updatedAt },
    ]);
    expect(report.acceptingProposals).toBe(false);
    expect(report.acceptingProposalsByProject).toEqual({ a: false, b: false });
  });

  it('stops nothing when every limit is 0 and accepts proposals', () => {
    const tasks = [task(1, 'a', 'proposed'), task(2, 'a', 'review')];
    const limits = { maxProposedPerProject: 0, maxProposedTotal: 0, maxReviewWaitingPerProject: 0, minFreeDiskGB: 0 };
    const report = evaluateLimits({ limits, projects: [project('a')], tasks, disks: [{ path: '/tmp/runs', error: 'EIO' }] });
    expect(report.stopped).toEqual([]);
    expect(report.acceptingProposals).toBe(true);
    expect(report.acceptingProposalsByProject).toEqual({ a: true });
    expect(report.current.freeDiskGB).toBeNull();
  });
});
