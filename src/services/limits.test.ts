import { describe, expect, it } from 'vitest';
import { DEFAULT_WORK_LIMITS } from '../config/local-config.ts';
import { DEFAULT_AUTONOMY } from '../domain/autonomy.ts';
import type { ProjectRecord, TaskRecord } from '../store/work-db.ts';
import { diskStopReason, evaluateLimits, measureFreeDisk, memoryStopReason, readAvailableMemoryMB } from './limits.ts';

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

describe('readAvailableMemoryMB', () => {
  const meminfo = 'MemTotal:        6100000 kB\nMemFree:          200000 kB\nMemAvailable:    1048575 kB\nBuffers:           1000 kB\n';

  it('reads MemAvailable on Linux and rounds down to whole MB', () => {
    expect(readAvailableMemoryMB('linux', () => meminfo)).toBe(1023);
  });

  it('returns null off Linux without reading the file', () => {
    const read = (): string => { throw new Error('must not be read'); };
    expect(readAvailableMemoryMB('darwin', read)).toBeNull();
  });

  it('returns null when the file cannot be read or has no MemAvailable line', () => {
    expect(readAvailableMemoryMB('linux', () => { throw new Error('EACCES: permission denied'); })).toBeNull();
    expect(readAvailableMemoryMB('linux', () => 'MemTotal: 6100000 kB\n')).toBeNull();
  });
});

describe('memoryStopReason', () => {
  const limits = { ...DEFAULT_WORK_LIMITS, minFreeMemoryMB: 1024 };

  it('runs at exactly the minimum and stops just below it', () => {
    expect(memoryStopReason(limits, 1024)).toBeNull();
    expect(memoryStopReason(limits, 1023)).toMatch(/available memory is 1023 MB, below the 1024 MB minimum/);
  });

  it('applies nothing when the reading is unknown or the limit is 0', () => {
    expect(memoryStopReason(limits, null)).toBeNull();
    expect(memoryStopReason(limits, undefined)).toBeNull();
    expect(memoryStopReason({ ...limits, minFreeMemoryMB: 0 }, 1)).toBeNull();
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
    const limits = {
      maxProposedPerProject: 2, maxProposedTotal: 3, maxReviewWaitingPerProject: 1, minFreeDiskGB: 15, minFreeMemoryMB: 1024,
    };
    const disks = [{ path: '/tmp/runs', freeBytes: 10 * GB }];
    const report = evaluateLimits({ limits, projects: [project('a'), project('b')], tasks, disks, availableMemoryMB: 900 });

    expect(report.limits).toEqual(limits);
    expect(report.current).toEqual({
      proposedTotal: 3, freeDiskGB: 10, diskPath: '/tmp/runs', disks, availableMemoryMB: 900,
      projects: [{ id: 'a', proposed: 2, reviewWaiting: 1 }, { id: 'b', proposed: 1, reviewWaiting: 0 }],
    });
    expect(report.stopped).toEqual([
      { scope: 'all', project: null, reason: expect.stringMatching(/below the 15 GB minimum/) },
      { scope: 'new-work', project: null, reason: expect.stringMatching(/available memory is 900 MB, below the 1024 MB minimum/) },
      { scope: 'auto-scan', project: null, reason: '3 proposals await approval in total (limit 3)', oldestWaitingAt: tasks[2]!.updatedAt },
      { scope: 'auto-scan', project: 'a', reason: 'project a has 2 proposals awaiting approval (limit 2)', oldestWaitingAt: tasks[0]!.updatedAt },
      { scope: 'implement', project: 'a', reason: 'project a has 1 tasks waiting for review (limit 1)', oldestWaitingAt: tasks[3]!.updatedAt },
    ]);
    expect(report.acceptingProposals).toBe(false);
    expect(report.acceptingProposalsByProject).toEqual({ a: false, b: false });
  });

  it('stops nothing when every limit is 0 and accepts proposals', () => {
    const tasks = [task(1, 'a', 'proposed'), task(2, 'a', 'review')];
    const limits = {
      maxProposedPerProject: 0, maxProposedTotal: 0, maxReviewWaitingPerProject: 0, minFreeDiskGB: 0, minFreeMemoryMB: 0,
    };
    const report = evaluateLimits({
      limits, projects: [project('a')], tasks, disks: [{ path: '/tmp/runs', error: 'EIO' }], availableMemoryMB: 1,
    });
    expect(report.stopped).toEqual([]);
    expect(report.acceptingProposals).toBe(true);
    expect(report.acceptingProposalsByProject).toEqual({ a: true });
    expect(report.current.freeDiskGB).toBeNull();
  });

  it('reports low memory as a new-work stop that still accepts proposals, and nothing when the reading is unknown', () => {
    const limits = { ...DEFAULT_WORK_LIMITS, minFreeDiskGB: 0 };
    const input = { limits, projects: [project('a')], tasks: [task(1, 'a', 'ready')], disks: [] };
    const low = evaluateLimits({ ...input, availableMemoryMB: 512 });
    expect(low.stopped).toEqual([{
      scope: 'new-work', project: null,
      reason: 'available memory is 512 MB, below the 1024 MB minimum; new tasks and auto-scan are paused',
    }]);
    expect(low.acceptingProposals).toBe(true);
    expect(low.acceptingProposalsByProject).toEqual({ a: true });

    expect(evaluateLimits({ ...input, availableMemoryMB: 1024 }).stopped).toEqual([]);
    const unknown = evaluateLimits({ ...input, availableMemoryMB: null });
    expect(unknown.stopped).toEqual([]);
    expect(unknown.current.availableMemoryMB).toBeNull();
    expect(evaluateLimits(input).current.availableMemoryMB).toBeNull();
  });
});
