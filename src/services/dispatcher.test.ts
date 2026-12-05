import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_AUTONOMY } from '../domain/autonomy.ts';
import { evaluateBudget, type TabaneStatusOutput } from '../domain/budget.ts';
import { WorkDb } from '../store/work-db.ts';
import { planDispatch, parseProposalsFromOutput, syncRunningTasks } from './dispatcher.ts';

const NOW = new Date('2026-12-05T02:36:00.000Z'); // 11:36 JST

const ABUNDANT_STATUS: TabaneStatusOutput = {
  windows: [
    {
      source: 'claude',
      window: '7d',
      resetsAt: '2026-12-09T17:00:00.000Z',
      observedAt: '2026-12-05T02:36:00.000Z',
      level: 'ok',
      usedPercent: 6,
      elapsed: 0.34,
      projectedPercent: 17.5,
      unusedPercent: 82.5,
      stale: false,
    },
    {
      source: 'codex',
      window: '7d',
      resetsAt: '2026-12-10T08:30:42.000Z',
      observedAt: '2026-12-05T02:28:00.000Z',
      level: 'ok',
      usedPercent: 9,
      elapsed: 0.25,
      projectedPercent: 36,
      unusedPercent: 64,
      stale: false,
    },
    {
      source: 'agy',
      window: '5h',
      resetsAt: '2026-12-05T05:35:15.000Z',
      observedAt: '2026-12-05T02:36:00.000Z',
      level: 'ok',
      usedPercent: 19,
      elapsed: 0.4,
      projectedPercent: 48,
      unusedPercent: 52,
      stale: false,
    },
    {
      source: 'agy',
      window: '7d',
      resetsAt: '2026-12-08T05:58:47.000Z',
      observedAt: '2026-12-05T02:36:00.000Z',
      level: 'ok',
      usedPercent: 18,
      elapsed: 0.55,
      projectedPercent: 33,
      unusedPercent: 67,
      stale: false,
    },
  ],
  failures: [],
  warning: false,
};

let dir: string;
let db: WorkDb;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'tabane-work-dispatch-'));
  db = new WorkDb(join(dir, 'work.db'));
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('planDispatch', () => {
  it('should schedule ready tasks respecting project concurrency and priority order', () => {
    db.upsertProject({
      id: 'proj-a',
      repoPath: '/tmp/a',
      defaultBranch: 'main',
      priority: 90,
      concurrency: 1,
      testCommand: null,
      lintCommand: null,
      slackChannel: null,
      quietHours: null,
      autonomy: DEFAULT_AUTONOMY,
      enabled: true,
      sourceManifest: null,
    });
    db.upsertProject({
      id: 'proj-b',
      repoPath: '/tmp/b',
      defaultBranch: 'main',
      priority: 50,
      concurrency: 1,
      testCommand: null,
      lintCommand: null,
      slackChannel: null,
      quietHours: null,
      autonomy: DEFAULT_AUTONOMY,
      enabled: true,
      sourceManifest: null,
    });

    db.createTask({
      projectId: 'proj-a',
      title: 'Task A1',
      description: 'First A',
      kind: 'implement',
      category: 'feature',
      risk: 'medium',
      priority: 80,
      proposed: false,
      createdBy: 'user',
    });
    db.createTask({
      projectId: 'proj-a',
      title: 'Task A2',
      description: 'Second A (blocked by project concurrency=1)',
      kind: 'implement',
      category: 'feature',
      risk: 'medium',
      priority: 70,
      proposed: false,
      createdBy: 'user',
    });
    db.createTask({
      projectId: 'proj-b',
      title: 'Task B1',
      description: 'First B',
      kind: 'research',
      category: 'docs',
      risk: 'low',
      priority: 60,
      proposed: false,
      createdBy: 'user',
    });

    const budget = evaluateBudget(ABUNDANT_STATUS, NOW);
    const plan = planDispatch(db, budget, { now: NOW, maxDispatch: 3 });

    expect(plan.assignments).toHaveLength(2);
    expect(plan.assignments[0]?.task.title).toBe('Task A1');
    expect(plan.assignments[1]?.task.title).toBe('Task B1');
  });

  it('should emit an improvement-scan proposal task when ready queue is empty and budget has slack', () => {
    db.upsertProject({
      id: 'proj-a',
      repoPath: '/tmp/a',
      defaultBranch: 'main',
      priority: 80,
      concurrency: 1,
      testCommand: null,
      lintCommand: null,
      slackChannel: null,
      quietHours: null,
      autonomy: DEFAULT_AUTONOMY,
      enabled: true,
      sourceManifest: null,
    });

    const budget = evaluateBudget(ABUNDANT_STATUS, NOW);
    const plan = planDispatch(db, budget, { now: NOW, maxDispatch: 2, allowAutoScan: true });

    expect(plan.autoScanProjects).toEqual(['proj-a']);
  });

  it('should skip projects that are paused or in quiet hours', () => {
    db.upsertProject({
      id: 'paused',
      repoPath: '/tmp/paused',
      defaultBranch: 'main',
      priority: 90,
      concurrency: 1,
      testCommand: null,
      lintCommand: null,
      slackChannel: null,
      quietHours: null,
      autonomy: DEFAULT_AUTONOMY,
      enabled: false,
      sourceManifest: null,
    });
    db.createTask({
      projectId: 'paused',
      title: 'Should not run',
      description: '',
      kind: 'implement',
      category: 'bugfix',
      risk: 'low',
      priority: 90,
      proposed: false,
      createdBy: 'user',
    });

    const budget = evaluateBudget(ABUNDANT_STATUS, NOW);
    const plan = planDispatch(db, budget, { now: NOW, maxDispatch: 3 });

    expect(plan.assignments).toHaveLength(0);
    expect(plan.autoScanProjects).toHaveLength(0);
  });

  it('should extract validated proposals from fenced JSON worker output', () => {
    const raw = [
      '調査結果のサマリです。',
      '```json',
      JSON.stringify([
        {
          title: 'Add edge-case test for retry backoff',
          description: 'Verify max retry cap in scheduler.test.ts',
          category: 'test',
          risk: 'low',
          priority: 75,
        },
        {
          title: 'Add webhook signature rotation',
          description: 'Support dual-key rotation without downtime',
          category: 'feature',
          risk: 'medium',
          priority: 65,
        },
      ]),
      '```',
    ].join('\n');

    const proposals = parseProposalsFromOutput(raw);
    expect(proposals).toHaveLength(2);
    expect(proposals[0]?.category).toBe('test');
    expect(proposals[0]?.risk).toBe('low');
    expect(proposals[1]?.category).toBe('feature');
  });
});

describe('syncRunningTasks', () => {
  const pid = 12345;
  let taskId: number;
  let metaDir: string;

  beforeEach(() => {
    db.upsertProject({
      id: 'proj-a',
      repoPath: '/tmp/a',
      defaultBranch: 'main',
      priority: 90,
      concurrency: 1,
      testCommand: null,
      lintCommand: null,
      slackChannel: null,
      quietHours: null,
      autonomy: DEFAULT_AUTONOMY,
      enabled: true,
      sourceManifest: null,
    });
    taskId = db.createTask({
      projectId: 'proj-a',
      title: 'Worker task',
      description: '',
      kind: 'implement',
      category: 'bugfix',
      risk: 'low',
      priority: 90,
      proposed: false,
      createdBy: 'user',
    }, NOW).id;
    db.markTaskRunning(taskId, {
      worker: 'codex',
      orchestrator: 'test',
      pardevRun: 'test-run',
      pardevTask: 't1',
      branch: 'pardev/test-run/t1',
      worktreePath: '',
    }, NOW);
    metaDir = join(dir, 'test-run', 't1');
    mkdirSync(metaDir, { recursive: true });
    writeFileSync(join(metaDir, 'state'), 'running\n');
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('should fail a task and free its project slot when the worker PID no longer exists', () => {
    writeFileSync(join(metaDir, 'pid'), `${pid}\n`);
    const kill = vi.spyOn(process, 'kill').mockImplementationOnce(() => {
      throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
    });

    const results = syncRunningTasks(db, { pardevHome: dir, now: NOW });

    expect(results).toEqual([{ taskId, status: 'failed', verificationSummary: `worker PID ${pid} no longer exists` }]);
    expect(kill).toHaveBeenCalledWith(pid, 0);
    expect(db.getTask(taskId)?.status).toBe('failed');
    expect(db.countRunningTasksByProject('proj-a')).toBe(0);
  });

  it('should keep the task running when the worker PID cannot be probed due to permissions', () => {
    writeFileSync(join(metaDir, 'pid'), `${pid}\n`);
    vi.spyOn(process, 'kill').mockImplementationOnce(() => {
      throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
    });

    expect(syncRunningTasks(db, { pardevHome: dir, now: NOW })[0]?.status).toBe('running');
    expect(db.getTask(taskId)?.status).toBe('running');
  });

  it.each([undefined, '', '-1', '0', 'invalid', '4294967297'])(
    'should keep the task running without probing unusable PID metadata %s',
    (pidFile) => {
      if (pidFile !== undefined) writeFileSync(join(metaDir, 'pid'), pidFile);
      const kill = vi.spyOn(process, 'kill').mockReturnValue(true);

      expect(syncRunningTasks(db, { pardevHome: dir, now: NOW })[0]?.status).toBe('running');
      expect(kill).not.toHaveBeenCalled();
      expect(db.getTask(taskId)?.status).toBe('running');
    },
  );

  it('should keep the task running when the worker PID is alive', () => {
    writeFileSync(join(metaDir, 'pid'), `${pid}\n`);
    const kill = vi.spyOn(process, 'kill').mockReturnValue(true);

    expect(syncRunningTasks(db, { pardevHome: dir, now: NOW })[0]?.status).toBe('running');
    expect(kill).toHaveBeenCalledWith(pid, 0);
    expect(db.getTask(taskId)?.status).toBe('running');
  });

  it('should use the exit result when the worker finishes during the PID probe', () => {
    writeFileSync(join(metaDir, 'pid'), `${pid}\n`);
    vi.spyOn(process, 'kill').mockImplementationOnce(() => {
      writeFileSync(join(metaDir, 'exit'), '0\n');
      writeFileSync(join(metaDir, 'state'), 'done\n');
      throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
    });

    expect(syncRunningTasks(db, { pardevHome: dir, now: NOW })[0]?.status).toBe('done');
    expect(db.getTask(taskId)?.status).toBe('done');
  });
});
