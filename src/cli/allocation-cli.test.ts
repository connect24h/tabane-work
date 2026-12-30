import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { evaluateBudget, type TabaneStatusOutput } from '../domain/budget.ts';
import { planDispatch } from '../services/dispatcher.ts';
import { WorkDb } from '../store/work-db.ts';
import { runCli } from './main.ts';

const NOW = new Date('2026-12-11T00:00:00.000Z');
const daysAgo = (days: number, ms = 0) => new Date(NOW.getTime() - days * 86_400_000 - ms);
const STATUS: TabaneStatusOutput = {
  windows: [{
    source: 'codex', window: '7d', usedPercent: 10, unusedPercent: 90, projectedPercent: 20, elapsed: 0.5, level: 'ok',
    stale: false, observedAt: NOW.toISOString(), resetsAt: '2026-12-14T00:00:00.000Z',
  }],
  failures: [], warning: false,
};

describe('project allocate', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'tabane-work-allocation-cli-'));
    vi.stubEnv('TABANE_WORK_CONFIG', join(dir, 'config.json'));
    vi.stubEnv('PARDEV_HOME', join(dir, 'runs'));
    vi.stubEnv('TABANE_WORK_PACE', '');
    const repo = join(dir, 'demo');
    execFileSync('git', ['init', '-q', '-b', 'main', repo]);
    run(['project', 'add', '--id', 'demo', '--repo', repo]);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  function run(argv: string[]) {
    let out = '';
    const code = runCli(argv, {
      stdout: { write: (s) => { out += s; } },
      stderr: { write: () => undefined },
      dbPath: join(dir, 'work.db'),
      now: () => NOW,
      isInteractive: false,
      readStatus: () => STATUS,
    });
    return { code, out };
  }

  it('sets, shows and clears a project allocation with the recent starts', () => {
    const set = run(['project', 'allocate', 'demo', '--feature', '50', '--maintenance', '30', '--cost', '20']);
    expect(set).toEqual({
      code: 0,
      out: 'Allocation for demo: feature 50% / maintenance 30% / cost 20% (starts in the last 7 days: feature 0, maintenance 0, cost 0)\n',
    });
    expect(run(['project', 'allocate', 'demo']).out).toBe(set.out);
    expect(JSON.parse(run(['project', 'list', '--json']).out)[0].allocation).toEqual({ feature: 50, maintenance: 30, cost: 20 });
    expect(run(['project', 'allocate', 'demo', '--clear']).out).toBe('Allocation for demo: none\n');
  });

  it('refuses partial, malformed or contradictory allocations', () => {
    expect(() => run(['project', 'allocate', 'demo', '--feature', '50'])).toThrow(/Usage: project allocate/);
    expect(() => run(['project', 'allocate', 'demo', '--feature', '5x', '--maintenance', '45', '--cost', '50'])).toThrow(/Invalid percent "5x"/);
    expect(() => run(['project', 'allocate', 'demo', '--feature', '50', '--maintenance', '30', '--cost', '30'])).toThrow(/add up to 100/);
    expect(() => run(['project', 'allocate', 'demo', '--clear', '--feature', '100', '--maintenance', '0', '--cost', '0'])).toThrow(/Usage: project allocate/);
    expect(() => run(['project', 'allocate'])).toThrow(/Usage: project allocate/);
  });

  describe('counting starts', () => {
    let db: WorkDb;
    let token: string;

    beforeEach(() => {
      db = new WorkDb(join(dir, 'work.db'));
      token = db.sites.add({ id: 'lab', os: 'linux', workers: ['codex'], projects: ['demo'] }, daysAgo(10));
      db.setProjectAllocation('demo', { feature: 50, maintenance: 50, cost: 0 }, daysAgo(10));
    });

    afterEach(() => db.close());

    const add = (category: 'feature' | 'bugfix', priority: number) => db.createTask({
      projectId: 'demo', title: `${category} ${priority}`, description: '', kind: 'implement', category, risk: 'low', priority,
      proposed: false, createdBy: 'user',
    }, daysAgo(10)).id;

    function runLocally(id: number, at: Date, status: 'done' | 'failed' | 'review'): void {
      const task = db.markTaskRunning(id, {
        worker: 'codex', orchestrator: 'cli', pardevRun: `run-${at.getTime()}`, pardevTask: `t${id}`, branch: 'demo', worktreePath: '',
      }, at);
      db.markTaskFinished(task, { status, resultSummary: '', verificationSummary: '', exitCode: 0, diffStat: '' }, at);
    }

    function claimAtSite(at: Date): { taskId: number; attemptId: string } {
      const site = { id: 'lab', token };
      db.siteAttempts.operate(site, { action: 'heartbeat', freeDiskGb: 100 }, at);
      const reply = db.siteAttempts.operate(site, { action: 'claim' }, at);
      if (reply.kind !== 'claimed') throw new Error(`No claim: ${reply.kind}`);
      return { taskId: reply.claim.task.id, attemptId: reply.claim.attempt.id };
    }

    /** Checks both displays, then the order of the ready tasks in VPS dispatch and in a site claim. */
    function expectCounts(feature: number, maintenance: number, nextTask: number): void {
      expect(run(['project', 'allocate', 'demo']).out)
        .toContain(`(starts in the last 7 days: feature ${feature}, maintenance ${maintenance}, cost 0)`);
      const board = join(dir, 'board.html');
      expect(run(['board', '-o', board]).code).toBe(0);
      const section = /<section aria-labelledby="allocation-heading">[\s\S]*?<\/section>/.exec(readFileSync(board, 'utf-8'))?.[0];
      expect([...section!.matchAll(/% · (\d+) \(/g)].map((match) => Number(match[1]))).toEqual([feature, maintenance, 0]);
      expect(planDispatch(db, evaluateBudget(STATUS, NOW), { now: NOW }).assignments.map(({ task }) => task.id)).toEqual([nextTask]);
      expect(claimAtSite(NOW).taskId).toBe(nextTask);
    }

    it('counts a local run and the rerun of the same task at a site', () => {
      runLocally(add('feature', 50), daysAgo(3), 'done');
      const rerun = add('bugfix', 90);
      runLocally(rerun, daysAgo(2), 'failed');
      db.approveTask(rerun, daysAgo(2));
      const claim = claimAtSite(daysAgo(1));
      expect(claim.taskId).toBe(rerun);
      db.siteAttempts.release(claim.attemptId, daysAgo(1));
      expect(db.getTask(rerun)?.startedAt).toBeNull();

      expectCounts(1, 2, add('feature', 10));
    });

    it('still counts a run right after its review sent the task back', () => {
      const reworked = add('bugfix', 90);
      runLocally(reworked, daysAgo(1), 'review');
      const expectedRun = { pardevRun: 'review', pardevTask: 'r1' };
      db.markReviewRunning(reworked, { worker: 'claude', ...expectedRun }, NOW);
      db.proposeTaskRework(reworked, { reviewNotes: 'Fix it', expectedRun }, NOW);
      expect(db.getTask(reworked)?.startedAt).toBeNull();

      add('bugfix', 80);
      expectCounts(0, 1, add('feature', 10));
    });

    it('leaves out the runs of a task that started before the window', () => {
      const repeated = add('bugfix', 90);
      for (const at of [daysAgo(8), daysAgo(7, 1), daysAgo(7)]) {
        runLocally(repeated, at, 'failed');
        db.approveTask(repeated, at);
      }
      for (const at of [daysAgo(2), daysAgo(1)]) runLocally(add('feature', 50), at, 'done');

      add('feature', 95);
      expectCounts(2, 1, repeated);
    });
  });
});
