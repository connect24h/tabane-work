import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { DEFAULT_AUTONOMY } from '../domain/autonomy.ts';
import {
  budgetPolicyForPace, evaluateBudget, WORKER_NAMES, type TabaneStatusOutput, type TaskKind, type WorkerName,
} from '../domain/budget.ts';
import { WorkDb } from '../store/work-db.ts';
import { autoApproveProposals, executeDispatchPlan, expireStaleLaunches, planDispatch, parseProposalsFromOutput, parseReviewVerdict, syncRunningTasks } from './dispatcher.ts';
import { canPinDirectories } from './cache-dirs.ts';
import { SAFE_GIT_ARGS } from './git-safety.ts';

import { listInbox } from './inbox.ts';
import type { DiskReading } from './limits.ts';
import * as localRunner from './local-runner.ts';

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
  vi.stubEnv('TABANE_WORK_TMP_DIR', dir);
  db = new WorkDb(join(dir, 'work.db'));
});

afterEach(() => {
  vi.unstubAllEnvs();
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

    const { proposals, dropped } = parseProposalsFromOutput(raw)!;
    expect(proposals).toHaveLength(2);
    expect(dropped).toBe(0);
    expect(proposals[0]?.category).toBe('test');
    expect(proposals[0]?.risk).toBe('low');
    expect(proposals[1]?.category).toBe('feature');
  });

  it.each([
    ['title over 160 characters', { title: 'x'.repeat(161) }],
    ['description over 2000 characters', { description: 'x'.repeat(2001) }],
    ['unknown category', { category: 'unknown' }],
    ['unknown risk', { risk: 'none' }],
    ['non-integer priority', { priority: 1.5 }],
  ])('drops only the invalid item: %s', (_name, override) => {
    const item = (title: string) => ({ title, category: 'test', risk: 'low' });
    const batch = parseProposalsFromOutput(JSON.stringify([
      item('First valid'), { ...item('Invalid item'), ...override }, item('Second valid'),
    ]));
    expect(batch?.proposals.map(({ title }) => title)).toEqual(['First valid', 'Second valid']);
    expect(batch?.dropped).toBe(1);
  });

  it('keeps at most five valid items and counts the rest as dropped', () => {
    const titles = Array.from({ length: 6 }, (_, index) => `Proposal ${index}`);
    const batch = parseProposalsFromOutput(JSON.stringify([null, ...titles.map((title) => ({ title }))]));
    expect(batch?.proposals.map(({ title }) => title)).toEqual(titles.slice(0, 5));
    expect(batch?.dropped).toBe(2);
  });

  it('distinguishes unparseable output from an explicit empty array', () => {
    expect(parseProposalsFromOutput('[]')).toEqual({ proposals: [], dropped: 0 });
    for (const text of ['', 'No proposals today.', '{"title":"Not an array"}', '```json\n[{"title":\n```'])
      expect(parseProposalsFromOutput(text)).toBeNull();
  });

  it('falls back to an earlier block only when the last one has no valid item', () => {
    const block = (value: unknown) => '```json\n' + JSON.stringify(value) + '\n```\n';
    const earlier = block([{ title: 'Earlier proposal' }]);
    expect(parseProposalsFromOutput(earlier + block(['src/a.ts']))?.proposals).toHaveLength(1);
    expect(parseProposalsFromOutput(earlier + block([]))).toEqual({ proposals: [], dropped: 0 });
    expect(parseProposalsFromOutput(block([1, 2, 3]) + block([1]))).toEqual({ proposals: [], dropped: 1 });
  });
});

describe('syncRunningTasks', () => {
  const pid = 12345;
  const tenMinutesLater = new Date(NOW.getTime() + 10 * 60_000);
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

    expect(results).toEqual([{ taskId, status: 'failed' }]);
    expect(db.getTask(taskId)?.verificationSummary).toBe(`worker PID ${pid} no longer exists`);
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

      const beforeTimeout = new Date(tenMinutesLater.getTime() - 1);
      expect(syncRunningTasks(db, { pardevHome: dir, now: beforeTimeout })).toEqual([{ taskId, status: 'running' }]);
      expect(syncRunningTasks(db, { pardevHome: dir, now: tenMinutesLater })).toEqual([{
        taskId, status: 'running', warning: 'worker PID is missing or invalid after 10 minutes',
      }]);
      expect(kill).not.toHaveBeenCalled();
      expect(db.getTask(taskId)?.status).toBe('running');
      expect(db.countRunningTasksByProject('proj-a')).toBe(1);
    },
  );

  it('should keep the task running when the worker PID is alive', () => {
    writeFileSync(join(metaDir, 'pid'), `${pid}\n`);
    const kill = vi.spyOn(process, 'kill').mockReturnValue(true);

    expect(syncRunningTasks(db, { pardevHome: dir, now: tenMinutesLater })).toEqual([{ taskId, status: 'running' }]);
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

    // The exit code 0 is used instead of the dead PID; the task has no worktree to verify.
    expect(syncRunningTasks(db, { pardevHome: dir, now: NOW })[0]?.status).toBe('failed');
    expect(db.getTask(taskId)?.verificationSummary).toBe('implementation worktree is missing');
  });
});

function addProject(id: string, repoPath = join(dir, id)) {
  return db.upsertProject({
    id, repoPath, defaultBranch: 'main', priority: 50, concurrency: 5,
    testCommand: null, lintCommand: null, slackChannel: null, quietHours: null,
    autonomy: DEFAULT_AUTONOMY, enabled: true, sourceManifest: null,
  });
}

function addTask(projectId: string, worker: WorkerName = 'codex', kind: TaskKind = 'implement') {
  return namedTask(projectId, 'Implement change', { worker, kind });
}

function namedTask(projectId: string, title: string, options: { worker?: WorkerName; kind?: TaskKind } = {}) {
  const { worker = 'codex', kind = 'implement' } = options;
  return db.createTask({
    projectId, title, description: 'Original request',
    kind, category: 'feature', risk: 'medium', priority: 50,
    proposed: false, preferredWorker: worker, createdBy: 'user',
  }, NOW);
}

function finishImplementation(task: ReturnType<WorkDb['markTaskRunning']>) {
  return db.markTaskFinished(task, {
    status: 'review', resultSummary: 'Implemented', verificationSummary: 'Verified', exitCode: 0, diffStat: '1 file changed',
  }, NOW)!;
}

function startImplementation(worktreePath: string, worker: WorkerName) {
  const task = namedTask('demo', 'Existing change', { worker });
  return db.markTaskRunning(task.id, {
    worker, orchestrator: 'test', pardevRun: 'implementation', pardevTask: `t${task.id}`,
    branch: 'pardev/implementation/task', worktreePath,
  }, NOW);
}

function taskInReview(worktreePath = dir, worker: WorkerName = 'codex') {
  return finishImplementation(startImplementation(worktreePath, worker));
}

const roomyBudget = () => evaluateBudget(ABUNDANT_STATUS, NOW);

it.each(['running', 'review'] as const)('skips a duplicate implementation while the original is in %s', (status) => {
  addProject('demo');
  addProject('other');
  const original = startImplementation(dir, 'codex');
  if (status === 'review') finishImplementation(original);
  const duplicate = namedTask('demo', '  EXISTING\t change  ');
  const distinct = namedTask('demo', 'Existing change for mobile');
  const other = namedTask('other', 'Existing change');
  const research = namedTask('demo', 'Existing change', { kind: 'research' });

  const plan = planDispatch(db, roomyBudget(), { now: NOW });
  expect(plan.assignments.map(({ task }) => task.id)).toEqual([distinct.id, other.id, research.id]);
  expect(plan.reviewAssignments.map(({ task }) => task.id)).toEqual(status === 'review' ? [original.id] : []);
  expect(plan.skippedReasons).toContain(`task #${duplicate.id}: duplicate implementation of task #${original.id}`);
  expect(db.getTask(duplicate.id)?.status).toBe('ready');
});

it.each([1, 2])('skips duplicate implementations in the same plan with %i slots', (maxDispatch) => {
  addProject('demo');
  const first = addTask('demo');
  const duplicate = namedTask('demo', 'Implement   CHANGE');
  const next = namedTask('demo', 'Implement another change');
  const plan = planDispatch(db, roomyBudget(), { now: NOW, maxDispatch });

  expect(plan.assignments.map(({ task }) => task.id)).toEqual([first.id, next.id].slice(0, maxDispatch));
  expect(plan.skippedReasons).toContain(`task #${duplicate.id}: duplicate implementation of task #${first.id}`);
});

it('allows approved rework alongside an implementation with the same title', () => {
  addProject('demo');
  const rework = taskInReview();
  db.markReviewRunning(rework.id, { worker: 'claude', pardevRun: 'review', pardevTask: 'r1' }, NOW);
  db.proposeTaskRework(rework.id, { reviewNotes: 'Fix the boundary' }, NOW);
  db.approveTask(rework.id, NOW);
  startImplementation(dir, 'codex');
  const plan = planDispatch(db, roomyBudget(), { now: NOW });
  expect(plan.assignments.map(({ task }) => task.id)).toEqual([rework.id]);
});

it('skips new and rework writing tasks for site-only projects on the VPS', () => {
  addProject('demo');
  addProject('plain');
  db.setProjectSiteOnly('demo', true, NOW);
  const writing = (['implement', 'verify', 'design'] as const).map((kind) => addTask('demo', 'codex', kind));
  const rework = taskInReview();
  db.markReviewRunning(rework.id, { worker: 'claude', pardevRun: 'review', pardevTask: 'r1' }, NOW);
  db.proposeTaskRework(rework.id, { reviewNotes: 'Fix the boundary' }, NOW);
  db.approveTask(rework.id, NOW);
  const research = addTask('demo', 'agy', 'research');
  const plain = addTask('plain');

  const plan = planDispatch(db, roomyBudget(), { now: NOW, maxDispatch: 10 });
  expect(plan.assignments.map(({ task }) => task.id)).toEqual([research.id, plain.id]);
  expect(plan.skippedReasons).toEqual([...writing, rework].map(({ id }) =>
    `task #${id}: project demo runs writing work at sites only`));
});

it('keeps auto-scan and cross-review on the VPS for a site-only project', () => {
  addProject('demo');
  db.setProjectSiteOnly('demo', true, NOW);
  const review = taskInReview();
  addTask('demo');

  const plan = planDispatch(db, roomyBudget(), { now: NOW, allowAutoScan: true, maxDispatch: 3 });
  expect(plan.reviewAssignments.map(({ task }) => task.id)).toEqual([review.id]);
  expect(plan.autoScanProjects).toEqual(['demo']);
  expect(plan.assignments).toEqual([]);
});

it('rejects a stale VPS claim after enabling site-only', () => {
  addProject('demo');
  const writing = addTask('demo');
  const research = addTask('demo', 'agy', 'research');
  const plan = planDispatch(db, roomyBudget(), { now: NOW });
  expect(plan.assignments.map(({ task }) => task.id)).toContain(writing.id);
  db.setProjectSiteOnly('demo', true, NOW);

  const claim = { worker: 'codex', orchestrator: 'local', pardevRun: 'dispatch', pardevTask: 't1' } as const;
  expect(db.claimTask(writing.id, claim, NOW)).toBe(false);
  expect(db.getTask(writing.id)?.status).toBe('ready');
  expect(db.claimTask(research.id, { ...claim, worker: 'agy' }, NOW)).toBe(true);
});

it('should skip task dispatch and scans during focus or repo activity and resume at focus expiry', () => {
  addProject('focused');
  addProject('active');
  addProject('expired');
  db.setProjectFocus('focused', new Date(NOW.getTime() + 60_000).toISOString(), NOW);
  db.setProjectFocus('expired', NOW.toISOString(), NOW);
  const options = { now: NOW, allowAutoScan: true, activeRepoIds: new Set(['active']) };
  const scan = planDispatch(db, roomyBudget(), options);

  expect(scan.autoScanProjects).toEqual(['expired']);
  expect(scan.skippedReasons).toEqual(expect.arrayContaining([
    expect.stringMatching(/focused.*focus/), expect.stringMatching(/active.*active/),
  ]));
  addTask('focused');
  addTask('active');
  const ready = addTask('expired');
  const plan = planDispatch(db, roomyBudget(), options);
  expect(plan.assignments.map(({ task }) => task.id)).toEqual([ready.id]);
  expect(plan.skippedReasons).toEqual(expect.arrayContaining([
    expect.stringMatching(/focused.*focus/), expect.stringMatching(/active.*active/),
  ]));
});

it('should share capped worker capacity across running reviews and all new work', () => {
  addProject('demo');
  const activeReview = taskInReview();
  db.markReviewRunning(activeReview.id, { worker: 'agy', pardevRun: 'review', pardevTask: 'r1-0' }, NOW);
  const pendingReview = taskInReview();
  for (let i = 0; i < 6; i++) addTask('demo');
  const options = { now: NOW, interactiveWorkers: new Set(WORKER_NAMES) };
  const plan = planDispatch(db, roomyBudget(), options);

  expect(plan.reviewAssignments.map(({ task, worker }) => [task.id, worker])).toEqual([[pendingReview.id, 'claude']]);
  expect(plan.assignments.map(({ worker }) => worker)).toEqual(['codex']);
});

it('should schedule reviews on focused/active projects only with an existing worktree', () => {
  addProject('demo');
  db.setProjectFocus('demo', new Date(NOW.getTime() + 60_000).toISOString(), NOW);
  const missing = taskInReview(join(dir, 'missing'), 'agy');
  const ready = taskInReview(dir, 'claude');
  const plan = planDispatch(db, roomyBudget(), { now: NOW, activeRepoIds: new Set(['demo']) });

  expect(plan.reviewAssignments).toHaveLength(1);
  expect(plan.reviewAssignments[0]?.task.id).toBe(ready.id);
  expect(plan.reviewAssignments[0]?.worker).not.toBe('claude');
  expect(plan.skippedReasons).toContainEqual(expect.stringMatching(new RegExp(`#${missing.id}.*worktree`)));
});

describe('pending review with a missing worktree', () => {
  const LATER = new Date(NOW.getTime() + 60_000);
  const plan = (now = NOW) => planDispatch(db, roomyBudget(), { now });
  const execute = (planned: ReturnType<typeof plan>, now = NOW) =>
    executeDispatchPlan(db, planned, { orchestrator: 'test', pardevHome: dir, stateDir: dir, now });

  it.each([
    ['is absent', () => join(dir, 'missing')],
    ['is not a directory', () => join(dir, 'work.db')],
    ['was not recorded', () => ''],
  ])('dispatch lists the task under inbox issues when the worktree %s', (_name, worktree) => {
    addProject('demo');
    const task = taskInReview(worktree());
    expect(listInbox(db.listTasks(), NOW)).toEqual([]);

    expect(execute(plan())).toEqual([]);

    expect(db.getTask(task.id)).toMatchObject({
      status: 'review', reviewStatus: 'error', reviewNotes: 'implementation worktree is missing', reviewRounds: 0,
    });
    expect(listInbox(db.listTasks(), NOW)).toMatchObject([{
      id: task.id, group: 'issues', reason: 'implementation worktree is missing',
    }]);
  });

  it('planning alone, as in a dry run, writes nothing', () => {
    addProject('demo');
    const task = taskInReview(join(dir, 'missing'));
    const before = db.getTask(task.id);

    expect(plan()).toMatchObject({
      missingWorktreeReviews: [task.id],
      skippedReasons: [`task #${task.id}: implementation worktree is missing`],
    });
    expect(db.getTask(task.id)).toEqual(before);
    expect(listInbox(db.listTasks(), NOW)).toEqual([]);
  });

  it('keeps the first waiting time on later dispatches and retries once the worktree is back', () => {
    addProject('demo');
    const worktree = join(dir, 'missing');
    const task = taskInReview(worktree);
    execute(plan());
    const recorded = db.getTask(task.id);

    execute(plan(LATER), LATER);
    expect(db.getTask(task.id)).toEqual(recorded);

    mkdirSync(worktree);
    expect(plan(LATER).reviewAssignments.map((item) => item.task.id)).toEqual([task.id]);
  });

  it('leaves an existing worktree and a review claimed after planning unchanged', () => {
    addProject('demo');
    const present = taskInReview();
    const claimed = taskInReview(join(dir, 'missing'));
    const planned = plan();
    expect(planned.missingWorktreeReviews).toEqual([claimed.id]);
    expect(planned.reviewAssignments.map((item) => item.task.id)).toEqual([present.id]);

    db.markReviewRunning(claimed.id, { worker: 'agy', pardevRun: 'other', pardevTask: 'review' }, NOW);
    execute({ ...planned, reviewAssignments: [], assignments: [], autoScanProjects: [] });

    expect(db.getTask(present.id)).toMatchObject({ reviewStatus: 'pending', reviewNotes: null });
    expect(db.getTask(claimed.id)).toMatchObject({ reviewStatus: 'running', reviewNotes: null });
  });
});

describe('pace', () => {
  it.each([
    { pace: 'normal', assigned: 1 },
    { pace: 'turbo', assigned: 1 },
    { pace: 'conserve', assigned: 0 },
  ] as const)('$pace: reviews proceed and $assigned new task(s) start', ({ pace, assigned }) => {
    addProject('demo');
    const review = taskInReview();
    addTask('demo');
    const budget = evaluateBudget(ABUNDANT_STATUS, NOW, budgetPolicyForPace(pace));
    const plan = planDispatch(db, budget, { now: NOW, allowAutoScan: true, pace });

    expect(plan.reviewAssignments.map(({ task }) => task.id)).toEqual([review.id]);
    expect(plan.assignments).toHaveLength(assigned);
    const paused = expect.stringMatching(/^pace: conserve/);
    if (pace === 'conserve') expect(plan.skippedReasons).toContainEqual(paused);
    else expect(plan.skippedReasons).not.toContainEqual(paused);
  });

  it('conserve: plans no automatic scans even when they are allowed', () => {
    addProject('demo');
    expect(planDispatch(db, roomyBudget(), { now: NOW, allowAutoScan: true }).autoScanProjects).toEqual(['demo']);

    const plan = planDispatch(db, roomyBudget(), { now: NOW, allowAutoScan: true, pace: 'conserve' });
    expect(plan).toMatchObject({ assignments: [], reviewAssignments: [], autoScanProjects: [], autoScanWorkers: {} });
    expect(plan.skippedReasons).toEqual(['pace: conserve: new tasks and auto-scan are paused']);
  });

  it('turbo: stops at 90% weekly usage where normal still dispatches', () => {
    addProject('demo');
    addTask('demo');
    const nearCap: TabaneStatusOutput = {
      ...ABUNDANT_STATUS,
      windows: ABUNDANT_STATUS.windows.map((window) => window.window === '7d'
        ? { ...window, usedPercent: 91, resetsAt: '2026-12-05T20:00:00.000Z' }
        : window),
    };
    const normal = planDispatch(db, evaluateBudget(nearCap, NOW, budgetPolicyForPace('normal')), { now: NOW });
    const turbo = planDispatch(db, evaluateBudget(nearCap, NOW, budgetPolicyForPace('turbo')), { now: NOW, pace: 'turbo' });

    expect(normal.assignments.map(({ worker }) => worker)).toEqual(['codex']);
    expect(turbo.assignments).toEqual([]);
    expect(turbo.skippedReasons).toEqual(['all CLI workers reached hard stop threshold']);
  });
});

it('should cap automatic scans at one per interactive worker', () => {
  for (let i = 0; i < 6; i++) addProject(`demo-${i}`);
  const plan = planDispatch(db, roomyBudget(), {
    now: NOW, allowAutoScan: true, maxDispatch: 6, interactiveWorkers: new Set(WORKER_NAMES),
  });
  // agy runs only when a task names it, so it never takes an automatic scan.
  expect(plan.autoScanProjects).toHaveLength(2);
  expect(new Set(Object.values(plan.autoScanWorkers ?? {}))).toEqual(new Set(['claude', 'codex']));
});

describe('planDispatch limits', () => {
  const GB = 1024 ** 3;
  const OFF = {
    maxProposedPerProject: 0, maxProposedTotal: 0, maxReviewWaitingPerProject: 0, minFreeDiskGB: 0, minFreeMemoryMB: 0,
  };
  const roomyDisk = { path: '/tmp/runs', freeBytes: 100 * GB };

  function addProposals(projectId: string, count: number) {
    return Array.from({ length: count }, (_, i) => db.createTask({
      projectId, title: `Proposal ${projectId} ${i}`, description: '', kind: 'implement', category: 'feature',
      risk: 'medium', priority: 50, proposed: true, createdBy: 'auto-scan:codex',
    }, NOW));
  }

  const plan = (limits: typeof OFF, disk: DiskReading = roomyDisk) =>
    planDispatch(db, roomyBudget(), { now: NOW, allowAutoScan: true, maxDispatch: 6, limits, disks: [disk] });

  it('skips the auto-scan of a project at its proposal limit and scans one just below it', () => {
    addProject('full');
    addProject('below');
    addProposals('full', 2);
    addProposals('below', 1);
    const result = plan({ ...OFF, maxProposedPerProject: 2 });

    expect(result.autoScanProjects).toEqual(['below']);
    expect(result.skippedReasons).toContain('auto-scan: project full has 2 proposals awaiting approval (limit 2)');
  });

  it('skips every auto-scan at the total proposal limit and resumes one below it', () => {
    addProject('a');
    addProject('b');
    const [first] = addProposals('a', 2);
    addProposals('b', 1);
    const atLimit = plan({ ...OFF, maxProposedTotal: 3 });
    expect(atLimit.autoScanProjects).toEqual([]);
    expect(atLimit.skippedReasons).toContain('auto-scan: 3 proposals await approval in total (limit 3)');

    db.rejectTask(first!.id, 'fixture');
    expect(plan({ ...OFF, maxProposedTotal: 3 }).autoScanProjects).toHaveLength(2);
  });

  it('treats 0 as no proposal limit', () => {
    addProject('demo');
    addProposals('demo', 30);
    expect(plan(OFF).autoScanProjects).toEqual(['demo']);
  });

  it('holds new implementations at the review-waiting limit but still starts cross-reviews', () => {
    addProject('demo');
    taskInReview();
    taskInReview();
    const ready = addTask('demo');
    const atLimit = plan({ ...OFF, maxReviewWaitingPerProject: 2 });

    expect(atLimit.assignments).toEqual([]);
    expect(atLimit.reviewAssignments).toHaveLength(2);
    expect(atLimit.skippedReasons).toContain(`task #${ready.id}: project demo has 2 tasks waiting for review (limit 2)`);

    const below = plan({ ...OFF, maxReviewWaitingPerProject: 3 });
    expect(below.assignments.map(({ task }) => task.id)).toEqual([ready.id]);
    expect(plan(OFF).assignments.map(({ task }) => task.id)).toEqual([ready.id]);
  });

  it.each(['research', 'audit', 'review', 'propose', 'verify', 'design'] as const)(
    'applies the review limit to %s according to whether it can produce a review', (kind) => {
      addProject('demo');
      taskInReview();
      const ready = addTask('demo', 'codex', kind);
      const result = plan({ ...OFF, maxReviewWaitingPerProject: 1 });

      const canChangeCheckout = kind === 'verify' || kind === 'design';
      expect(result.assignments.map(({ task }) => task.id)).toEqual(canChangeCheckout ? [] : [ready.id]);
    },
  );

  it('allows scans at the free-disk minimum and stops them one byte below it', () => {
    addProject('demo');
    const limits = { ...OFF, minFreeDiskGB: 15 };
    const atMinimum = plan(limits, { path: '/tmp/runs', freeBytes: 15 * GB });
    expect(atMinimum).toMatchObject({ assignments: [], reviewAssignments: [], autoScanProjects: ['demo'] });

    const below = plan(limits, { path: '/tmp/runs', freeBytes: 15 * GB - 1 });
    expect(below).toMatchObject({ assignments: [], reviewAssignments: [], autoScanProjects: [] });
    expect(below.skippedReasons).toEqual([expect.stringMatching(/\/tmp\/runs is 14\.9 GB, below the 15 GB minimum/)]);
  });

  it('stops scans when statfs fails and allows them when the disk limit is disabled', () => {
    addProject('demo');
    const failed = { path: '/tmp/runs', error: 'EIO: i/o error' };
    const stopped = plan({ ...OFF, minFreeDiskGB: 15 }, failed);
    expect(stopped).toMatchObject({ assignments: [], reviewAssignments: [], autoScanProjects: [] });
    expect(stopped.skippedReasons).toEqual([expect.stringMatching(/could not measure free disk space.*EIO/)]);

    const off = plan(OFF, failed);
    expect(off.autoScanProjects).toEqual(['demo']);
  });

  it('stops implementations and cross-reviews when a checkout disk is short', () => {
    addProject('demo');
    taskInReview();
    addTask('demo');
    const limits = { ...OFF, minFreeDiskGB: 15 };
    const atMinimum = plan(limits, { path: '/tmp/runs', freeBytes: 15 * GB });
    expect(atMinimum.assignments).toHaveLength(1);
    expect(atMinimum.reviewAssignments).toHaveLength(1);
    expect(plan(limits, { path: '/tmp/runs', freeBytes: 15 * GB - 1 }))
      .toMatchObject({ assignments: [], reviewAssignments: [], autoScanProjects: [] });
  });

  describe('free memory', () => {
    const limits = { ...OFF, minFreeMemoryMB: 1024 };
    const planWithMemory = (memoryLimits: typeof OFF, availableMemoryMB?: number | null) => planDispatch(db, roomyBudget(), {
      now: NOW, allowAutoScan: true, maxDispatch: 6, limits: memoryLimits, disks: [roomyDisk],
      ...(availableMemoryMB === undefined ? {} : { availableMemoryMB }),
    });
    const reason = 'available memory is 1023 MB, below the 1024 MB minimum; new tasks and auto-scan are paused';

    it('holds implementations below the minimum but still starts cross-reviews', () => {
      addProject('demo');
      taskInReview();
      const ready = addTask('demo');
      const below = planWithMemory(limits, 1023);

      expect(below.assignments).toEqual([]);
      expect(below.autoScanProjects).toEqual([]);
      expect(below.reviewAssignments).toHaveLength(1);
      expect(below.skippedReasons).toEqual([reason]);

      const atMinimum = planWithMemory(limits, 1024);
      expect(atMinimum.assignments.map(({ task }) => task.id)).toEqual([ready.id]);
      expect(atMinimum.reviewAssignments).toHaveLength(1);
      expect(atMinimum.skippedReasons).not.toContain(reason);
    });

    it('holds auto-scans below the minimum and resumes them at it', () => {
      addProject('demo');
      const below = planWithMemory(limits, 1023);
      expect(below).toMatchObject({ assignments: [], reviewAssignments: [], autoScanProjects: [] });
      expect(below.skippedReasons).toEqual([reason]);
      expect(planWithMemory(limits, 1024).autoScanProjects).toEqual(['demo']);
    });

    it('ignores memory when the limit is 0', () => {
      addProject('demo');
      const ready = addTask('demo');
      const off = planWithMemory(OFF, 1);
      expect(off.assignments.map(({ task }) => task.id)).toEqual([ready.id]);
      expect(off.skippedReasons).toEqual([]);
    });

    it.each([null, undefined])('ignores memory when the reading is %s', (availableMemoryMB) => {
      addProject('demo');
      const ready = addTask('demo');
      const unknown = planWithMemory(limits, availableMemoryMB);
      expect(unknown.assignments.map(({ task }) => task.id)).toEqual([ready.id]);
      expect(unknown.skippedReasons).toEqual([]);

      db.rejectTask(ready.id, 'fixture');
      expect(planWithMemory(limits, availableMemoryMB).autoScanProjects).toEqual(['demo']);
    });
  });
});

function verdict(verdict: 'PASS' | 'NEEDS_FIX') {
  return ['Review complete', '```json', JSON.stringify({
    verdict, summary: 'Check result', issues: verdict === 'PASS' ? [] : ['Add boundary test'],
  }), '```'].join('\n');
}

it('should parse the final verdict and reject malformed output', () => {
  expect(parseReviewVerdict(verdict('PASS'))).toMatchObject({ verdict: 'PASS', issues: [] });
  expect(parseReviewVerdict(verdict('NEEDS_FIX'))).toMatchObject({ verdict: 'NEEDS_FIX', issues: ['Add boundary test'] });
  expect(parseReviewVerdict(verdict('PASS') + '\n```json\n{"verdict":"PASS"}\n```')).toBeNull();
  expect(parseReviewVerdict('not JSON')).toBeNull();
});

describe('cross-review collection', () => {
  function review(id: number, round: number) {
    const slug = `r${id}-${round}`;
    db.markReviewRunning(id, { worker: 'agy', pardevRun: 'test-review', pardevTask: slug }, NOW);
    const meta = join(dir, 'test-review', slug);
    mkdirSync(meta, { recursive: true });
    return meta;
  }

  function complete(meta: string, output: string) {
    writeFileSync(join(meta, 'exit'), '0');
    writeFileSync(join(meta, 'state'), 'done');
    writeFileSync(join(meta, 'result.md'), output);
    return syncRunningTasks(db, { pardevHome: dir, now: NOW });
  }

  beforeEach(() => addProject('demo'));

  it('should record a PASS independently of the implementation result and release reviewer capacity', () => {
    const task = taskInReview();
    const meta = review(task.id, 0);
    expect(db.countRunningTasksByWorker('agy')).toBe(1);
    complete(meta, verdict('PASS'));
    expect(db.getTask(task.id)).toMatchObject({
      status: 'review', assignedWorker: 'codex', verificationSummary: 'Verified', reviewWorker: 'agy',
      reviewStatus: 'passed', reviewNotes: 'Check result', reviewRounds: 0,
    });
    expect(db.countRunningTasksByWorker('agy')).toBe(0);
  });

  it('should require approval for rework and escalate the third NEEDS_FIX', () => {
    const task = taskInReview();
    for (const round of [0, 1, 2]) {
      const results = complete(review(task.id, round), verdict('NEEDS_FIX'));
      if (round === 2) break;
      expect(results).toEqual([{ taskId: task.id, status: 'proposed', reviewStatus: 'needs_fix' }]);
      const updated = db.getTask(task.id);
      expect(updated).toMatchObject({
        status: 'proposed', reviewStatus: 'needs_fix', reviewRounds: round + 1, preferredWorker: 'codex',
        worktreePath: dir,
      });
      expect(updated?.description).toBe('Original request');
      expect(updated?.reviewNotes).toContain('Add boundary test');
      expect(planDispatch(db, roomyBudget(), { now: NOW }).assignments).toEqual([]);
      expect(db.approveTask(task.id)).toMatchObject({ status: 'ready', reviewStatus: 'pending' });
      const rerun = db.markTaskRunning(task.id, {
        worker: 'codex', orchestrator: 'test', pardevRun: `rework-${round}`, pardevTask: `t${task.id}`,
        branch: 'pardev/rework/task', worktreePath: dir,
      }, NOW);
      finishImplementation(rerun);
    }
    expect(db.getTask(task.id)).toMatchObject({ status: 'review', reviewStatus: 'needs_fix', reviewRounds: 2 });
    expect(db.getTask(task.id)?.reviewNotes).toContain('Add boundary test');
  });

  it('should record errors for invalid output and a dead reviewer without spending a rework round', () => {
    const invalid = taskInReview();
    complete(review(invalid.id, 0), 'invalid');
    const dead = taskInReview();
    const meta = review(dead.id, 0);
    writeFileSync(join(meta, 'state'), 'running');
    writeFileSync(join(meta, 'pid'), '12345');
    const probe = vi.spyOn(process, 'kill').mockImplementationOnce(() => {
      throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
    });
    try {
      syncRunningTasks(db, { pardevHome: dir, now: NOW });
    } finally {
      probe.mockRestore();
    }
    expect(db.getTask(invalid.id)).toMatchObject({ reviewStatus: 'error', reviewRounds: 0, reviewNotes: expect.stringMatching(/verdict/) });
    expect(db.getTask(dead.id)).toMatchObject({ reviewStatus: 'error', reviewRounds: 0, reviewNotes: expect.stringMatching(/PID/) });
  });
});

function fixtureGit(...args: string[]): string {
  return execFileSync('git', [...SAFE_GIT_ARGS, '-C', dir, ...args], {
    encoding: 'utf-8',
    env: { ...process.env, GIT_AUTHOR_DATE: NOW.toISOString(), GIT_COMMITTER_DATE: NOW.toISOString() },
  }).trim();
}

function prepareRepo() {
  execFileSync('git', ['init', '-b', 'main', dir]);
  writeFileSync(join(dir, 'tracked'), 'original\n');
  fixtureGit('add', 'tracked');
  fixtureGit('config', 'user.name', 'Test Author');
  fixtureGit('config', 'user.email', 'test@example.com');
  fixtureGit('config', 'commit.gpgsign', 'false');
  fixtureGit('commit', '-m', 'Initial');
  const base = fixtureGit('rev-parse', 'HEAD');
  addProject('demo', dir);
  return base;
}

it.each([
  ['auto', 'configured verification passed', true],
  ['deny', 'verification skipped: run_tests is deny', false],
  ['approval', 'verification skipped: run_tests is approval', false],
] as const)('applies run_tests=%s to configured verification', (runTests, summary, ran) => {
  const base = prepareRepo();
  const worktree = join(dir, 'implementation-checkout');
  fixtureGit('worktree', 'add', '--detach', worktree, base);
  writeFileSync(join(worktree, 'tracked'), 'changed\n');
  const project = db.getProject('demo')!;
  db.upsertProject({
    ...project, testCommand: 'printf verified > marker', autonomy: { ...project.autonomy, run_tests: runTests },
  });
  const task = startImplementation(worktree, 'codex');
  const meta = join(dir, task.pardevRun!, task.pardevTask!);
  mkdirSync(meta, { recursive: true });
  writeFileSync(join(meta, 'state'), 'done');
  writeFileSync(join(meta, 'exit'), '0');
  writeFileSync(join(meta, 'base'), base);

  syncRunningTasks(db, { pardevHome: dir, now: NOW });
  expect(db.getTask(task.id)).toMatchObject({ status: 'review', verificationSummary: summary });
  expect(existsSync(join(worktree, 'marker'))).toBe(ran);
});

function finishedImplementationWithVerification(testCommand: string, change: (worktree: string) => void) {
  const base = prepareRepo();
  const worktree = join(dir, 'implementation-checkout');
  fixtureGit('worktree', 'add', '--detach', worktree, base);
  fixtureGit('config', 'core.excludesFile', devNull);
  change(worktree);
  const project = db.getProject('demo')!;
  db.upsertProject({ ...project, testCommand, autonomy: { ...project.autonomy, run_tests: 'auto' } });
  const task = startImplementation(worktree, 'codex');
  const meta = join(dir, task.pardevRun!, task.pardevTask!);
  mkdirSync(meta, { recursive: true });
  writeFileSync(join(meta, 'state'), 'done');
  writeFileSync(join(meta, 'exit'), '0');
  return { task, worktree };
}

it('waits when a project revokes permission for a required check', () => {
  const project = addProject('demo');
  db.updateProject('demo', { testCommand: 'true' });
  const task = db.createTask({
    projectId: 'demo', title: 'Require tests', description: '', kind: 'implement', requiredCheck: 'test',
    category: 'test', risk: 'low', priority: 50, proposed: false, createdBy: 'user',
  }, NOW);
  db.upsertProject({ ...project, testCommand: 'true', autonomy: { ...project.autonomy, run_tests: 'deny' } });
  const plan = planDispatch(db, roomyBudget(), { now: NOW });
  expect(plan.assignments).toHaveLength(0);
  expect(plan.skippedReasons).toContain(`task #${task.id}: required checks need run_tests: auto`);
  expect(db.getTask(task.id)?.status).toBe('ready');
});

it.each([true, false])('requires lint even when the worker exits successfully (changed=%s)', (changed) => {
  const { task } = finishedImplementationWithVerification('true', (path) => {
    if (changed) writeFileSync(join(path, 'tracked'), 'changed');
  });
  db.updateProject('demo', { lintCommand: 'exit 7' });
  const raw = new DatabaseSync(join(dir, 'work.db'));
  try {
    raw.prepare('UPDATE tasks SET required_check = ? WHERE id = ?').run('both', task.id);
  } finally {
    raw.close();
  }
  syncRunningTasks(db, { pardevHome: dir, now: NOW });
  expect(db.getTask(task.id)).toMatchObject({
    status: 'failed', verificationSummary: expect.stringContaining(changed ? 'lint failed' : 'no changes'),
  });
});

describe('central verification dependency preparation and diagnostics', () => {
  afterEach(() => vi.unstubAllEnvs());

  function fakeInstaller(manager: string, script: string): void {
    vi.stubEnv('TABANE_WORK_SHARED_DEPS_DIR', join(dir, 'cache'));
    const bin = join(dir, 'bin');
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, manager), `#!/bin/sh\nset -eu\n${script}\n`, { mode: 0o755 });
    vi.stubEnv('PATH', `${bin}:${process.env.PATH ?? ''}`);
  }

  function runNotes(taskId: number): string {
    const history = new DatabaseSync(join(dir, 'work.db'), { readOnly: true });
    try {
      return String(history.prepare('SELECT notes FROM runs WHERE task_id = ?').get(taskId)?.notes);
    } finally {
      history.close();
    }
  }

  it.each([
    ['pnpm-lock.yaml', 'pnpm', 'install --frozen-lockfile'],
    ['package-lock.json', 'npm', 'ci'],
    ['yarn.lock', 'yarn', 'install --frozen-lockfile'],
  ])('installs from %s in the checkout before running verification', (lockfile, manager, args) => {
    vi.stubEnv('TABANE_WORK_SHARED_DEPS', '0');
    fakeInstaller(manager, `test "$*" = '${args}'\ntest -f package.json\nmkdir node_modules\nprintf 'installer output\\n'\nprintf 'installer diagnostic\\n' >&2`);
    const { task, worktree } = finishedImplementationWithVerification(
      'test -d node_modules && printf "verification ran\\n"', (checkout) => {
        writeFileSync(join(checkout, 'package.json'), '{}');
        writeFileSync(join(checkout, lockfile), 'fixture lockfile');
      },
    );

    syncRunningTasks(db, { pardevHome: dir, now: NOW });

    expect(db.getTask(task.id)).toMatchObject({ status: 'review', verificationSummary: 'configured verification passed' });
    expect(readFileSync(join(worktree, lockfile), 'utf-8')).toBe('fixture lockfile');
    expect(runNotes(task.id)).toMatch(/installer output[\s\S]*installer diagnostic[\s\S]*verification ran/);
  });

  it('uses shared npm dependencies before the checkout installer', () => {
    fakeInstaller('npm', 'test ! -f tracked\nmkdir node_modules');
    const { task } = finishedImplementationWithVerification('test -d node_modules', (checkout) => {
      writeFileSync(join(checkout, 'package.json'), '{}');
      writeFileSync(join(checkout, 'package-lock.json'), '{}');
    });
    syncRunningTasks(db, { pardevHome: dir, now: NOW });
    expect(db.getTask(task.id)?.status).toBe('review');
    expect(readdirSync(join(dir, 'cache'))).toHaveLength(1);
  });

  it('falls back to the checkout installer when shared npm ci fails', () => {
    fakeInstaller('npm', 'test -f tracked || exit 1\nmkdir node_modules');
    const { task } = finishedImplementationWithVerification('test -d node_modules', (checkout) => {
      writeFileSync(join(checkout, 'package.json'), '{}');
      writeFileSync(join(checkout, 'package-lock.json'), '{}');
    });
    syncRunningTasks(db, { pardevHome: dir, now: NOW });
    expect(db.getTask(task.id)?.status).toBe('review');
    expect(runNotes(task.id)).toContain('npm ci failed');
  });

  it.each(['no lockfile', 'no manifest', 'existing node_modules'])(
    'runs verification without installing when there is %s', (scenario) => {
      fakeInstaller('pnpm', 'touch attempted-install\nexit 11');
      const { task, worktree } = finishedImplementationWithVerification('touch verified', (checkout) => {
        writeFileSync(join(checkout, 'tracked'), 'changed\n');
        if (scenario !== 'no manifest') writeFileSync(join(checkout, 'package.json'), '{}');
        if (scenario !== 'no lockfile') writeFileSync(join(checkout, 'pnpm-lock.yaml'), 'fixture lockfile');
        if (scenario === 'existing node_modules') mkdirSync(join(checkout, 'node_modules'));
      });

      syncRunningTasks(db, { pardevHome: dir, now: NOW });

      expect(db.getTask(task.id)?.status).toBe('review');
      expect(existsSync(join(worktree, 'verified'))).toBe(true);
      expect(existsSync(join(worktree, 'attempted-install'))).toBe(false);
    },
  );

  it('fails dependency preparation with a reason and skips the check', () => {
    fakeInstaller('pnpm', 'printf "lockfile does not match package.json\\n" >&2\nexit 14');
    const { task, worktree } = finishedImplementationWithVerification('touch verified', (checkout) => {
      writeFileSync(join(checkout, 'package.json'), '{}');
      writeFileSync(join(checkout, 'pnpm-lock.yaml'), 'fixture lockfile');
    });

    syncRunningTasks(db, { pardevHome: dir, now: NOW });

    expect(db.getTask(task.id)).toMatchObject({
      status: 'failed', verificationSummary: expect.stringMatching(/dependency preparation failed.*exit 14.*lockfile does not match/),
    });
    expect(runNotes(task.id)).toContain('lockfile does not match package.json');
    expect(existsSync(join(worktree, 'verified'))).toBe(false);
  });

  it('stores a bounded, sanitized tail from both streams and a short failure summary', () => {
    vi.stubEnv('TABANE_WORK_VERIFY_ENV_PASSTHROUGH', 'FIXTURE_VALUE');
    vi.stubEnv('FIXTURE_VALUE', 'synthetic-pass-through-value');
    const { task } = finishedImplementationWithVerification([
      "printf 'discarded beginning\\n'",
      "awk 'BEGIN { for (i = 0; i < 90000; i++) print \"verbose fixture output\" }'",
      "printf 'retained stdout\\n'",
      "printf 'Authorization: Bearer synthetic-header-value\\n' >&2",
      "printf '\\033[31mretained stderr: %s\\n' \"$FIXTURE_VALUE\" >&2",
      'exit 23',
    ].join('\n'), (checkout) => writeFileSync(join(checkout, 'tracked'), 'changed\n'));

    syncRunningTasks(db, { pardevHome: dir, now: NOW });

    const summary = db.getTask(task.id)?.verificationSummary ?? '';
    const notes = runNotes(task.id);
    expect(db.getTask(task.id)?.status).toBe('failed');
    expect(summary).toMatch(/configured verification failed.*exit 23/);
    expect(summary).toContain('retained stderr');
    expect(notes).toMatch(/retained stdout[\s\S]*\\x1b\[31mretained stderr/);
    expect(notes).not.toMatch(/discarded beginning|synthetic-pass-through-value|synthetic-header-value/);
    expect(summary).not.toMatch(/synthetic-pass-through-value|synthetic-header-value/);
    expect(notes).not.toContain('\u001b');
    expect(summary).not.toContain('\u001b');
    expect(summary.length).toBeLessThan(800);
    expect(notes.length).toBeLessThan(4700);
  });
});

it('verifies and sends to review a change of new files that a worker-written .gitignore hides', () => {
  const { task } = finishedImplementationWithVerification('printf verified > ../verify-marker', (worktree) => {
    writeFileSync(join(worktree, '.gitignore'), '*\n');
    writeFileSync(join(worktree, 'payload.sh'), 'echo hidden\n');
  });

  syncRunningTasks(db, { pardevHome: dir, now: NOW });
  // Before the fix the change had an empty diff stat and went straight to done, unverified and unreviewed.
  expect(db.getTask(task.id)).toMatchObject({ status: 'review', verificationSummary: 'configured verification passed' });
  expect(readFileSync(join(dir, 'verify-marker'), 'utf-8')).toBe('verified');
});

it('runs verification with an allow-listed environment and explicit pass-through names only', () => {
  const { task, worktree } = finishedImplementationWithVerification('env > verify-env', (checkout) => {
    writeFileSync(join(checkout, 'tracked'), 'changed\n');
  });
  try {
    vi.stubEnv('TABANE_WORK_FIXTURE_SECRET', 'fixture-secret-value');
    vi.stubEnv('NODE_OPTIONS', '--no-warnings');
    vi.stubEnv('BASH_ENV', join(dir, 'missing-bash-env'));
    vi.stubEnv('LC_ALL', 'C');
    vi.stubEnv('TABANE_WORK_FIXTURE_EXTRA', 'fixture-extra-value');
    vi.stubEnv('TABANE_WORK_VERIFY_ENV_PASSTHROUGH', ' TABANE_WORK_FIXTURE_EXTRA , not-a-name,');
    syncRunningTasks(db, { pardevHome: dir, now: NOW });
  } finally {
    vi.unstubAllEnvs();
  }
  expect(db.getTask(task.id)).toMatchObject({ status: 'review', verificationSummary: 'configured verification passed' });
  const names = readFileSync(join(worktree, 'verify-env'), 'utf-8').split('\n').map((line) => line.split('=')[0]);
  expect(names).toEqual(expect.arrayContaining(['PATH', 'LC_ALL', 'TABANE_WORK_FIXTURE_EXTRA']));
  expect(readFileSync(join(worktree, 'verify-env'), 'utf-8')).not.toContain('fixture-secret-value');
  for (const name of ['TABANE_WORK_FIXTURE_SECRET', 'NODE_OPTIONS', 'BASH_ENV', 'TABANE_WORK_VERIFY_ENV_PASSTHROUGH']) {
    expect(names).not.toContain(name);
  }
});

function prepareReviewFixture(author: WorkerName) {
  const base = prepareRepo();
  const worktree = join(dir, 'author');
  fixtureGit('worktree', 'add', '--detach', worktree, base);
  writeFileSync(join(worktree, 'tracked'), 'changed\n');
  fixtureGit('-C', worktree, 'add', 'tracked');
  fixtureGit('-C', worktree, 'commit', '-m', 'Implementation');
  const task = startImplementation(worktree, author);
  fixtureGit('switch', '-c', 'upstream');
  fixtureGit('commit', '--allow-empty', '-m', 'Upstream');
  const latest = fixtureGit('rev-parse', 'HEAD');
  fixtureGit('remote', 'add', 'origin', dir);
  fixtureGit('update-ref', 'refs/remotes/origin/main', latest);
  fixtureGit('branch', '--set-upstream-to=origin/main', 'main');
  fixtureGit('switch', 'main');
  const authorMeta = join(dir, 'implementation', `t${task.id}`);
  mkdirSync(authorMeta, { recursive: true });
  writeFileSync(join(authorMeta, 'base'), base);
  writeFileSync(join(authorMeta, 'exit'), '0');
  writeFileSync(join(authorMeta, 'state'), 'done');
  syncRunningTasks(db, { pardevHome: dir, now: NOW });
  writeFileSync(join(worktree, 'new file'), 'new\n');
  return { task, worktree };
}

function fakePardev() {
  const originalEntry = process.argv[1];
  const entry = join(dir, 'fixture-cli.mjs');
  const cliUrl = new URL('../cli/bin.ts', import.meta.url);
  writeFileSync(entry, [
    `import ${JSON.stringify(new URL('../../test/temporary-child.mjs', import.meta.url).href)};`,
    `process.argv[1] = ${JSON.stringify(fileURLToPath(cliUrl))};`,
    `await import(${JSON.stringify(cliUrl.href)});`,
  ].join('\n'));
  process.argv[1] = entry;
  onTestFinished(() => { process.argv[1] = originalEntry!; });
  const cli = join(dir, 'agy');
  writeFileSync(cli, '#!/usr/bin/env bash\nprintf "%s\\n" "$@" > "$TEST_WORKER_ARGS"\n', { mode: 0o700 });
  const fake = join(dir, 'pardev-fake');
  writeFileSync(fake, [
    '#!/usr/bin/env bash', 'set -eu', 'meta="$PARDEV_HOME/$3/$4"', 'mkdir -p "$meta"',
    'printf "%s" "${PARDEV_AGY_YOLO-unset}" > "$meta/yolo"',
    'printf "%s" "${PARDEV_CLAUDE_ARGS-unset}" > "$meta/claude-args"',
    'printf "%s" "$PATH" > "$meta/path"',
    'printf "%s|%s|%s" "${NODE_COMPILE_CACHE-unset}" "${NODE_DISABLE_COMPILE_CACHE-unset}" "${TMPDIR-unset}" > "$meta/cache-env"',
    'printf "%s" "$5" > "$meta/worker"',
    'printf "%s" "$7" > "$meta/base"',
    'worktree="$PARDEV_HOME/worktree-$4"', 'git -C "$2" worktree add -q --detach "$worktree" "$7"',
    'if [[ -n "${PARDEV_SETUP-}" ]]; then (cd "$worktree" && bash -c "$PARDEV_SETUP"); fi',
    'printf "%s" "$worktree" > "$meta/worktree"',
    'if [[ "$4" != r* ]]; then exit 0; fi',
    'export TEST_WORKER_ARGS="$meta/args"',
    'case "$5" in',
    '  codex) "$PARDEV_CODEX" $PARDEV_CODEX_ARGS exec --sandbox workspace-write -C "$worktree" ;;',
    '  claude) "$PARDEV_CLAUDE" -p $PARDEV_CLAUDE_ARGS ;;',
    '  agy) "$PARDEV_AGY" "$(cat "$6")" ;;',
    'esac',
  ].join('\n'), { mode: 0o700 });
  return { cli, fake };
}

it.each(['auto', 'deny', 'approval'] as const)('gates external npm preparation on run_tests=%s', (runTests) => {
  prepareRepo();
  const project = db.getProject('demo')!;
  db.upsertProject({ ...project, autonomy: { ...project.autonomy, run_tests: runTests } });
  writeFileSync(join(dir, 'package.json'), '{}');
  writeFileSync(join(dir, 'package-lock.json'), '{}');
  fixtureGit('add', 'package.json', 'package-lock.json');
  fixtureGit('commit', '-qm', 'Add npm fixture');
  addTask('demo');
  const { fake } = fakePardev();
  try {
    writeFileSync(join(dir, 'npm'), '#!/bin/sh\nmkdir node_modules\n', { mode: 0o700 });
    vi.stubEnv('PATH', `${dir}:${process.env.PATH}`);
    vi.stubEnv('TABANE_WORK_SHARED_DEPS_DIR', join(dir, 'cache'));
    vi.stubEnv('PARDEV_SETUP', runTests === 'auto' ? 'test -d node_modules' : 'test ! -d node_modules');
    const started = executeDispatchPlan(db, planDispatch(db, roomyBudget(), { now: NOW }), {
      orchestrator: 'test', pardevBin: fake, pardevHome: dir, stateDir: dir, now: NOW,
    });
    expect(started).toHaveLength(1);
    expect(existsSync(join(dir, 'cache'))).toBe(runTests === 'auto');
  } finally {
    vi.unstubAllEnvs();
  }
});

/** The fake launcher runs the reviewer in the test's own process group. Record an ended group of its own, as under pardev's setsid. */
function endReviewer(temporary: string): void {
  const ended = spawnSync('/bin/sh', ['-c', ':']).pid;
  writeFileSync(temporary + '.pid', `${ended} ${ended}`);
}

function startStuckReview() {
  const { task } = prepareReviewFixture('codex');
  onTestFinished(() => { vi.unstubAllEnvs(); });
  const { cli, fake } = fakePardev();
  vi.stubEnv('PARDEV_CLAUDE', cli);
  vi.stubEnv('PARDEV_AGY', cli);
  vi.stubEnv('TABANE_WORK_CACHE_DIR', join(dir, 'tool-cache'));
  vi.stubEnv('TABANE_WORK_CACHE', '');
  const [review] = executeDispatchPlan(db, planDispatch(db, roomyBudget(), { now: NOW }), {
    orchestrator: 'test', pardevBin: fake, pardevHome: dir, stateDir: dir, now: NOW,
  });
  const meta = join(dir, review!.pardevRun, review!.pardevTask);
  const temporary = readFileSync(join(meta, 'cache-env'), 'utf-8').split('|')[2]!;
  expect(readFileSync(temporary + '.pid', 'utf-8')).toMatch(/^[1-9]\d* [1-9]\d*$/);
  writeFileSync(join(meta, 'state'), 'running');
  endReviewer(temporary);
  return { task, temporary };
}

it.runIf(canPinDirectories())('stops protecting a review without a PID once the task is closed by hand', () => {
  const { task, temporary } = startStuckReview();
  syncRunningTasks(db, { pardevHome: dir, now: NOW });
  expect(existsSync(temporary)).toBe(true);
  db.rejectTask(task.id, 'fixture', NOW);
  expect(db.getTask(task.id)).toMatchObject({ status: 'rejected', reviewStatus: 'running' });
  syncRunningTasks(db, { pardevHome: dir, now: NOW });
  expect(db.getTask(task.id)).toMatchObject({ status: 'rejected', reviewStatus: 'running' });
  expect(existsSync(temporary)).toBe(false);
});

it.runIf(canPinDirectories())('removes the temporary folder when the external launcher fails before starting a worker', () => {
  prepareReviewFixture('codex');
  onTestFinished(() => { vi.unstubAllEnvs(); });
  const { cli } = fakePardev();
  vi.stubEnv('PARDEV_CLAUDE', cli);
  vi.stubEnv('PARDEV_AGY', cli);
  vi.stubEnv('TABANE_WORK_CACHE_DIR', join(dir, 'tool-cache'));
  vi.stubEnv('TABANE_WORK_CACHE', '');
  const failing = join(dir, 'pardev-failing');
  writeFileSync(failing, '#!/bin/sh\nexit 3\n', { mode: 0o700 });
  const started = executeDispatchPlan(db, planDispatch(db, roomyBudget(), { now: NOW }), {
    orchestrator: 'test', pardevBin: failing, pardevHome: dir, stateDir: dir, now: NOW,
  });
  expect(started).toEqual([]);
  expect(readdirSync(join(dir, `tabane-work-${process.getuid?.()}`, 'worker-tmp'))).toEqual([]);
});

it.runIf(canPinDirectories())('reclaims an external review stuck running without a PID only after the launch grace period', () => {
  const { task, temporary } = startStuckReview();
  syncRunningTasks(db, { pardevHome: dir, now: NOW });
  expect(existsSync(temporary)).toBe(true);
  syncRunningTasks(db, { pardevHome: dir, now: new Date(NOW.getTime() + 60_000) });
  expect(db.getTask(task.id)?.reviewStatus).toBe('error');
  expect(existsSync(temporary)).toBe(false);
});

it('starts an external Claude implementation inside the Bash sandbox', () => {
  prepareRepo();
  const task = addTask('demo', 'claude');
  const { fake } = fakePardev();
  vi.stubEnv('PARDEV_CLAUDE_ARGS', '--permission-mode bypassPermissions');
  vi.stubEnv('TABANE_WORK_CLAUDE_SANDBOX_BIN', '/tmp/fixture-sandbox-bin');
  vi.stubEnv('TABANE_WORK_CACHE', '');
  vi.stubEnv('TABANE_WORK_CACHE_DIR', join(dir, 'tool-cache'));
  vi.stubEnv('NODE_COMPILE_CACHE', '/tmp/fixture-compile-cache');
  const plan = planDispatch(db, roomyBudget(), { now: NOW });
  expect(plan.assignments).toMatchObject([{ task: { id: task.id }, worker: 'claude' }]);
  const [started] = executeDispatchPlan(db, plan, {
    orchestrator: 'test', pardevBin: fake, pardevHome: dir, stateDir: dir, now: NOW,
  });
  const meta = join(dir, started!.pardevRun, started!.pardevTask);
  const temporary = readFileSync(join(meta, 'cache-env'), 'utf-8').split('|')[2]!;
  expect(readFileSync(join(meta, 'cache-env'), 'utf-8')).toBe(`unset|1|${temporary}`);
  expect(temporary.startsWith(join(dir, `tabane-work-${process.getuid?.()}`, 'worker-tmp', 'run-'))).toBe(true);
  expect(existsSync(temporary)).toBe(true);
  const args = readFileSync(join(meta, 'claude-args'), 'utf-8').split(' ');
  expect(args).not.toContain('bypassPermissions');
  expect(args).toEqual(expect.arrayContaining(['--restricted', '--setting-sources', 'user', 'acceptEdits']));
  expect(args[args.indexOf('--tools') + 1]).toBe('Read,Grep,Glob,Edit,Write,Bash');
  const settings = JSON.parse(readFileSync(args[args.indexOf('--settings') + 1]!, 'utf-8')) as {
    sandbox: { allowUnsandboxedCommands: boolean; failIfUnavailable: boolean; filesystem: { denyRead: string[] } };
  };
  expect(settings.sandbox).toMatchObject({ allowUnsandboxedCommands: false, failIfUnavailable: true });
  expect(settings.sandbox.filesystem.denyRead).toContain('~/.ssh');
  expect(readFileSync(join(meta, 'path'), 'utf-8').startsWith('/tmp/fixture-sandbox-bin:')).toBe(true);
});

it('prepares sibling copies in separate external run directories before runner setup', () => {
  const repo = join(dir, 'repo');
  const pardevHome = join(dir, 'runs');
  const fake = join(dir, 'pardev-sibling');
  const cli = new URL('../cli/bin.ts', import.meta.url);
  const originalEntry = process.argv[1];
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  mkdirSync(join(dir, 'lib'));
  writeFileSync(join(dir, 'lib', 'index.js'), 'fixture library');
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ dependencies: { lib: 'file:../lib' } }));
  writeFileSync(join(join(dir, 'lib'), 'package.json'), JSON.stringify({ name: 'lib' }));
  fixtureGit('-C', repo, 'add', 'package.json');
  fixtureGit('-C', repo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'Fixture');
  addProject('demo', repo);
  addTask('demo');
  namedTask('demo', 'Implement another change');
  writeFileSync(fake, [
    '#!/usr/bin/env bash', 'set -eu', 'meta="$PARDEV_HOME/$3/$4"', 'mkdir -p "$meta"',
    'worktree="$PARDEV_HOME/$3/checkout-$4"',
    `git -c 'core.hooksPath=${devNull}' -C "$2" worktree add --detach "$worktree" "$7"`,
    '(cd "$worktree" && bash -c "$PARDEV_SETUP")',
    'printf "%s" "$worktree" > "$meta/worktree"',
  ].join('\n'), { mode: 0o700 });
  try {
    process.argv[1] = fileURLToPath(cli);
    vi.stubEnv('PARDEV_SETUP', 'test "$(cat ../lib/index.js)" = "fixture library"');
    const started = executeDispatchPlan(db, planDispatch(db, roomyBudget(), { now: NOW }), {
      orchestrator: 'test', pardevBin: fake, pardevHome, stateDir: dir, now: NOW,
    });
    expect(started).toHaveLength(2);
    expect(new Set(started.map((task) => task.pardevRun)).size).toBe(2);
  } finally {
    process.argv[1] = originalEntry!;
    vi.unstubAllEnvs();
    for (const run of readdirSync(pardevHome)) {
      const copy = join(pardevHome, run, 'lib');
      if (existsSync(copy)) chmodSync(copy, 0o700);
    }
  }
});

it.each([
  ['agy', 'codex', ['-c', 'approval_policy="never"', '--ignore-rules', '--sandbox', 'read-only']],
  ['agy', 'claude', ['--restricted', '--permission-mode', 'dontAsk', '--tools', 'Read,Grep,Glob']],
  ['codex', 'agy', ['--mode', 'plan', '--sandbox']],
  ['claude', 'agy', ['--mode', 'plan', '--sandbox']],
] as const)('should enforce read-only review of %s by %s and preserve the diff for rework', (author, worker, flags) => {
  const { task, worktree } = prepareReviewFixture(author);
  fixtureGit('config', 'core.excludesFile', devNull);
  const excluded = ['.env.fixture', 'sample.pem', 'sample.key', 'id_fixture', 'credentials.fixture'];
  for (const name of excluded) writeFileSync(join(worktree, name), 'excluded fixture contents');
  const { cli, fake } = fakePardev();
  const stateDir = join(dir, "state with ' quote");
  try {
    vi.stubEnv('PATH', `${dir}:${process.env.PATH}`);
    vi.stubEnv('PARDEV_CODEX', cli);
    vi.stubEnv('PARDEV_CLAUDE', cli);
    vi.stubEnv('PARDEV_AGY_YOLO', '1');
    vi.stubEnv('PARDEV_SETUP', ':');
    vi.stubEnv('TABANE_WORK_CACHE', '');
    vi.stubEnv('TABANE_WORK_CACHE_DIR', join(dir, 'tool-cache'));
    vi.stubEnv('NODE_COMPILE_CACHE', '/tmp/fixture-compile-cache');
    const options = { orchestrator: 'test', pardevBin: fake, pardevHome: dir, stateDir, now: NOW };
    const budget = roomyBudget();
    const other = WORKER_NAMES.find((name) => name !== author && name !== worker)!;
    const limited = { ...budget, workers: { ...budget.workers, [other]: { ...budget.workers[other], blocked: true } } };
    // Planning never picks agy as a reviewer; the launch path for it is exercised by assigning it here.
    const plan = planDispatch(db, worker === 'agy' ? budget : limited, { now: NOW });
    const planned = { ...plan, reviewAssignments: plan.reviewAssignments.map((item) => ({ ...item, worker })) };
    const [review] = executeDispatchPlan(db, planned, options);
    expect(review?.pardevTask).toBe(`r${task.id}-0`);
    const recorded = db.getTask(task.id)!;
    expect(recorded).toMatchObject({ reviewStatus: 'running', reviewWorker: worker, worktreePath: worktree });
    const meta = join(dir, recorded.reviewPardevRun!, recorded.reviewPardevTask!);
    expect(readFileSync(join(meta, 'yolo'), 'utf-8')).toBe('unset');
    const temporary = readFileSync(join(meta, 'cache-env'), 'utf-8').split('|')[2]!;
    expect(readFileSync(join(meta, 'cache-env'), 'utf-8')).toBe(`unset|1|${temporary}`);
    expect(temporary.startsWith(join(dir, `tabane-work-${process.getuid?.()}`, 'worker-tmp', 'run-'))).toBe(true);
    expect(existsSync(temporary)).toBe(true);
    expect(readFileSync(join(meta, 'worker'), 'utf-8')).toBe(worker);
    expect(readFileSync(join(meta, 'base'), 'utf-8')).toBe('refs/remotes/origin/main');
    const args = readFileSync(join(meta, 'args'), 'utf-8').split('\n');
    expect(args).toEqual(expect.arrayContaining([...flags]));
    expect(args).not.toContain('workspace-write');
    const reviewDir = join(stateDir, 'prompts', recorded.reviewPardevRun!, recorded.reviewPardevTask!);
    if (worker === 'agy') {
      expect(args).not.toContain('--disable-slash-commands');
      expect(args[args.indexOf('--print') + 1]).toContain(join(reviewDir, recorded.reviewPardevTask! + '.md'));
      expect(args.join(' ')).not.toContain('Original request');
    }
    if (worker === 'claude') expect(args).toContain('--setting-sources');
    const artifact = join(reviewDir, `${recorded.reviewPardevTask}.patch`);
    const patch = readFileSync(artifact, 'utf-8');
    expect(patch).toContain('+changed');
    expect(patch).toContain('new file');
    expect(patch).not.toContain('excluded fixture contents');
    expect(args).not.toContain(worktree);
    for (const name of excluded) expect(patch).not.toContain(name);
    expect(fixtureGit('-C', worktree, 'status', '--porcelain')).toContain('?? "new file"');
    writeFileSync(join(meta, 'exit'), '0');
    writeFileSync(join(meta, 'state'), 'done');
    writeFileSync(join(meta, 'result.md'), verdict('NEEDS_FIX'));
    endReviewer(temporary);
    syncRunningTasks(db, { pardevHome: dir, now: NOW });
    expect(existsSync(temporary)).toBe(!canPinDirectories());
    db.approveTask(task.id);

    const [rework] = executeDispatchPlan(db, planDispatch(db, roomyBudget(), { now: NOW }), options);
    expect(rework?.worker).toBe('codex');
    const reworkPrompt = readFileSync(join(stateDir, 'prompts', rework!.pardevRun, `${rework!.pardevTask}.md`), 'utf-8');
    expect(reworkPrompt).toMatch(/## Request\nOriginal request\n\n## Cross-review findings/);
    expect(reworkPrompt).toContain('Add boundary test');
    expect(readFileSync(join(rework!.worktreePath, 'tracked'), 'utf-8')).toBe('changed\n');
    expect(readFileSync(join(rework!.worktreePath, 'new file'), 'utf-8')).toBe('new\n');
    for (const name of excluded) {
      expect(existsSync(join(rework!.worktreePath, name))).toBe(false);
      expect(existsSync(join(worktree, name))).toBe(true);
    }
  } finally {
    vi.unstubAllEnvs();
  }
});

it.each(['auto', 'deny', 'approval'] as const)('passes run_tests=%s to the local dependency gate', (runTests) => {
  prepareRepo();
  const project = db.getProject('demo')!;
  db.upsertProject({ ...project, autonomy: { ...project.autonomy, run_tests: runTests } });
  addTask('demo');
  const runner = vi.spyOn(localRunner, 'startLocalWorker').mockImplementation(() => {});
  try {
    executeDispatchPlan(db, planDispatch(db, roomyBudget(), { now: NOW }), {
      orchestrator: 'test', pardevHome: dir, stateDir: dir, now: NOW,
    });
    expect(runner.mock.calls[0]?.[1]).toMatchObject({ readOnly: false, shareDeps: runTests === 'auto' });
  } finally {
    runner.mockRestore();
  }
});

it.each(['deny', 'approval'] as const)('uses a read-only built-in worker for edit_worktree=%s', (editWorktree) => {
  prepareRepo();
  const project = db.getProject('demo')!;
  db.upsertProject({ ...project, autonomy: { ...project.autonomy, edit_worktree: editWorktree } });
  const task = addTask('demo');
  const runner = vi.spyOn(localRunner, 'startLocalWorker').mockImplementation(() => {});
  try {
    const plan = planDispatch(db, roomyBudget(), { now: NOW });
    expect(executeDispatchPlan(db, plan, {
      orchestrator: 'test', pardevBin: 'unused-fixture-runner', pardevHome: dir, stateDir: dir, now: NOW,
    })).toMatchObject([{ taskId: task.id }]);
    expect(runner).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ readOnly: true }));
  } finally {
    runner.mockRestore();
  }
});

it.each(['research', 'audit', 'review'] as const)('runs %s read-only even with an external runner configured', (kind) => {
  prepareRepo();
  const task = addTask('demo', 'codex', kind);
  const runner = vi.spyOn(localRunner, 'startLocalWorker').mockImplementation(() => {});
  try {
    const plan = planDispatch(db, roomyBudget(), { now: NOW });
    expect(executeDispatchPlan(db, plan, {
      orchestrator: 'test', pardevBin: 'unused-fixture-runner', pardevHome: dir, stateDir: dir, now: NOW,
    })).toMatchObject([{ taskId: task.id }]);
    expect(runner).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ readOnly: true }));
  } finally {
    runner.mockRestore();
  }
});

it.skipIf(process.getuid === undefined)('rejects writable state roots before launching or syncing', () => {
  prepareRepo();
  const runRoot = join(dir, 'runs');
  const stateDir = join(dir, 'state');
  mkdirSync(runRoot);
  chmodSync(runRoot, 0o777);
  addTask('demo');
  const plan = planDispatch(db, roomyBudget(), { now: NOW });
  const options = { orchestrator: 'test', pardevHome: runRoot, stateDir, now: NOW };

  expect(() => executeDispatchPlan(db, plan, options)).toThrow(/sticky bit/);
  expect(() => syncRunningTasks(db, { pardevHome: runRoot, now: NOW })).toThrow(/sticky bit/);
  expect(existsSync(join(stateDir, 'prompts'))).toBe(false);

  chmodSync(runRoot, 0o700);
  mkdirSync(stateDir, { recursive: true });
  chmodSync(stateDir, 0o770);
  expect(() => executeDispatchPlan(db, plan, options)).toThrow(/sticky bit/);
});

it('records a clear launch failure when the external runner cannot be resolved', () => {
  prepareRepo();
  const task = addTask('demo');
  const plan = planDispatch(db, roomyBudget(), { now: NOW });
  expect(executeDispatchPlan(db, plan, {
    orchestrator: 'test', pardevBin: 'missing-fixture-runner', pardevHome: dir, stateDir: dir, now: NOW,
  })).toEqual([]);
  // The worker never started, so the task returns to the queue with the reason.
  expect(db.getTask(task.id)).toMatchObject({
    status: 'ready', verificationSummary: 'Executable not found: missing-fixture-runner',
    pardevRun: null, pardevTask: null, assignedWorker: null,
  });
  expect(db.countRunningTasksByProject('demo')).toBe(0);
});

it('rejects a stale agy implementation assignment before claiming the task', () => {
  prepareRepo();
  const task = addTask('demo', 'agy');
  const plan = planDispatch(db, roomyBudget(), { now: NOW });
  const stale = { ...plan, assignments: plan.assignments.map((item) => ({ ...item, worker: 'agy' as const })) };
  expect(stale.assignments).toHaveLength(1);

  expect(executeDispatchPlan(db, stale, {
    orchestrator: 'test', pardevBin: 'missing-fixture-runner', pardevHome: dir, stateDir: dir, now: NOW,
  })).toEqual([]);
  expect(db.getTask(task.id)).toMatchObject({ status: 'ready', verificationSummary: null, assignedWorker: null });
});

it.each([false, true])('harvests auto-scan proposals only from the current run (rejected=%s)', (rejected) => {
  prepareRepo();
  const { fake } = fakePardev();
  const plan = planDispatch(db, roomyBudget(), {
    now: NOW, allowAutoScan: true, interactiveWorkers: new Set(WORKER_NAMES),
  });
  const [scan] = executeDispatchPlan(db, plan, {
    orchestrator: 'timer', pardevBin: fake, pardevHome: dir, stateDir: dir, now: NOW,
  });
  expect(scan?.worker).toBe(plan.autoScanWorkers?.demo);
  expect(db.getTask(scan!.taskId)?.title).toBe('Improvement scan and task proposals (demo)');
  expect(db.getProject('demo')?.lastScannedAt).toBe(NOW.toISOString());

  const meta = join(dir, scan!.pardevRun, scan!.pardevTask);
  writeFileSync(join(meta, 'exit'), '0');
  writeFileSync(join(meta, 'state'), 'done');
  const proposal = { title: 'Add boundary test', description: 'Cover the empty case', category: 'test', risk: 'low' };
  writeFileSync(join(meta, 'result.md'), JSON.stringify([proposal, proposal]));
  if (rejected) {
    const other = new WorkDb(join(dir, 'work.db'));
    const finish = db.markTaskFinished.bind(db);
    const staleWrite = vi.spyOn(db, 'markTaskFinished').mockImplementationOnce((...args) => {
      other.rejectTask(scan!.taskId, 'Scan rejected', NOW);
      return finish(...args);
    });
    try {
      expect(syncRunningTasks(db, { pardevHome: dir, now: NOW })).toEqual([]);
      expect(db.listTasks({ status: 'proposed' })).toEqual([]);
    } finally {
      staleWrite.mockRestore();
      other.close();
    }
    return;
  }
  expect(syncRunningTasks(db, { pardevHome: dir, now: NOW })).toEqual([{ taskId: scan!.taskId, status: 'done' }]);
  expect(db.getTask(scan!.taskId)?.verificationSummary).toBe('registered 1 proposals from scan');
  const task = db.listTasks().find(({ title }) => title === proposal.title)!;
  expect(task).toMatchObject({ ...proposal, status: 'proposed' });
  expect(planDispatch(db, roomyBudget(), { now: NOW }).assignments).toEqual([]);
  expect(db.approveTask(task.id).status).toBe('ready');
});

it('passes active goals to the auto-scan and links proposals to them', () => {
  prepareRepo();
  addProject('other');
  const rejected = db.rejectTask(addTask('demo').id, 'Already covered', NOW);
  db.rejectTask(addTask('other').id, 'Unrelated reason', NOW);
  const goal = db.goals.add('demo', { title: 'Cut p95 latency', metric: 'p95 ms', target: 200 }, NOW);
  const otherGoal = db.goals.add('other', { title: 'Other goal', metric: 'count' }, NOW);
  const closed = db.goals.add('demo', { title: 'Closed goal', metric: 'count' }, NOW);
  db.goals.close(closed.id, 'achieved', NOW);
  const { fake } = fakePardev();
  const plan = planDispatch(db, roomyBudget(), { now: NOW, allowAutoScan: true, interactiveWorkers: new Set(WORKER_NAMES) });
  const scan = executeDispatchPlan(db, plan, { orchestrator: 'timer', pardevBin: fake, pardevHome: dir, stateDir: dir, now: NOW })
    .find(({ taskId }) => db.getTask(taskId)?.projectId === 'demo')!;
  const promptText = readdirSync(join(dir, 'prompts'), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => readFileSync(join(entry.parentPath, entry.name), 'utf8'))
    .find((text) => text.includes('Improvement scan and task proposals (demo)'))!;
  expect(promptText).toContain(`- #${goal.id} Cut p95 latency`);
  expect(promptText).toContain(`#${rejected.id} rejected Implement change`);
  expect(promptText).toContain('Already covered');
  expect(promptText).not.toContain('Unrelated reason');
  expect(promptText).not.toContain(`#${scan.taskId} ready`);
  expect(promptText).not.toContain('Other goal');
  expect(promptText).not.toContain('Closed goal');

  const meta = join(dir, scan.pardevRun, scan.pardevTask);
  writeFileSync(join(meta, 'exit'), '0');
  writeFileSync(join(meta, 'state'), 'done');
  const base = { description: 'Evidence', category: 'test', risk: 'low', priority: 60 };
  writeFileSync(join(meta, 'result.md'), JSON.stringify([
    { ...base, title: 'Linked proposal', goalId: goal.id, files: ['src/tasks.ts'], expected: 'keepTaskDate preserves closing time' },
    { ...base, title: 'Unlinked proposal', files: ['src/tasks.ts'], expected: 'keepTaskDate で日付を保持' },
    { ...base, title: 'Foreign goal proposal', goalId: otherGoal.id, files: ['src/tasks.ts'], expected: 'validateInput' },
    { ...base, title: 'Closed goal proposal', goalId: closed.id },
    { ...base, title: 'Low priority proposal', priority: 10 },
  ]));
  syncRunningTasks(db, { pardevHome: dir, now: NOW });
  const byTitle = (title: string) => db.listTasks().find((task) => task.title === title);
  expect(byTitle('Linked proposal')).toMatchObject({ goalId: goal.id, priority: 60, status: 'proposed' });
  expect(byTitle('Unlinked proposal')?.description).toContain('Possibly related: #' + byTitle('Linked proposal')!.id);
  expect(byTitle('Foreign goal proposal')?.description).not.toContain('Possibly related');
  expect(byTitle('Unlinked proposal')).toMatchObject({ goalId: null, priority: 40 });
  expect(byTitle('Foreign goal proposal')).toMatchObject({ goalId: null, priority: 40 });
  expect(byTitle('Closed goal proposal')).toMatchObject({ goalId: null, priority: 40 });
  expect(byTitle('Low priority proposal')).toMatchObject({ goalId: null, priority: 1 });
});

it('keeps proposal priorities when the project has no active goal', () => {
  prepareRepo();
  const { fake } = fakePardev();
  const plan = planDispatch(db, roomyBudget(), { now: NOW, allowAutoScan: true, interactiveWorkers: new Set(WORKER_NAMES) });
  const [scan] = executeDispatchPlan(db, plan, { orchestrator: 'timer', pardevBin: fake, pardevHome: dir, stateDir: dir, now: NOW });
  const meta = join(dir, scan!.pardevRun, scan!.pardevTask);
  writeFileSync(join(meta, 'exit'), '0');
  writeFileSync(join(meta, 'state'), 'done');
  writeFileSync(join(meta, 'result.md'), JSON.stringify([
    { title: 'Plain proposal', category: 'test', priority: 60, goalId: 99 },
    { title: 'String goal proposal', category: 'test', priority: 60, goalId: '1' },
    { title: 'Null goal proposal', category: 'test', priority: 60, goalId: null },
    { title: 'Zero goal proposal', category: 'test', priority: 60, goalId: 0 },
  ]));
  syncRunningTasks(db, { pardevHome: dir, now: NOW });
  // A malformed goalId must not discard the rest of the worker's proposals.
  for (const title of ['Plain proposal', 'String goal proposal', 'Null goal proposal', 'Zero goal proposal'])
    expect(db.listTasks().find((task) => task.title === title)).toMatchObject({ goalId: null, priority: 60 });
});

it.each([
  ['mixed batch', JSON.stringify([
    { title: 'Valid proposal', category: 'test', risk: 'low' },
    { title: 'Bad risk proposal', category: 'test', risk: 'none' },
    { title: 'Bad category proposal', category: 'unknown' },
  ]), ['Valid proposal'], 'registered 1 proposals from scan (dropped 2 invalid or over the limit of 5)'],
  ['all-invalid batch', JSON.stringify([{ title: 'Bad priority proposal', priority: 1.5 }]), [],
    'registered 0 proposals from scan (dropped 1 invalid or over the limit of 5)'],
  ['unparseable output', 'Worker text, not JSON', [],
    'registered 0 proposals from scan (output had no parseable JSON array)'],
  ['explicit empty array', '```json\n[]\n```', [], 'registered 0 proposals from scan'],
])('reports what a scan registered and dropped: %s', (_name, output, titles, summary) => {
  prepareRepo();
  const { fake } = fakePardev();
  const plan = planDispatch(db, roomyBudget(), { now: NOW, allowAutoScan: true, interactiveWorkers: new Set(WORKER_NAMES) });
  const [scan] = executeDispatchPlan(db, plan, { orchestrator: 'timer', pardevBin: fake, pardevHome: dir, stateDir: dir, now: NOW });
  const meta = join(dir, scan!.pardevRun, scan!.pardevTask);
  writeFileSync(join(meta, 'exit'), '0');
  writeFileSync(join(meta, 'state'), 'done');
  writeFileSync(join(meta, 'result.md'), output);

  expect(syncRunningTasks(db, { pardevHome: dir, now: NOW })).toEqual([{ taskId: scan!.taskId, status: 'done' }]);
  expect(db.listTasks({ status: 'proposed' }).map(({ title }) => title)).toEqual(titles);
  expect(db.getTask(scan!.taskId)).toMatchObject({
    resultSummary: summary,
    verificationSummary: summary,
  });
});

describe('untrusted worktree git metadata', () => {
  function plantedConfig(marker: string): string {
    const script = `${marker}.sh`;
    writeFileSync(script, `#!/bin/sh\necho "$1" >> '${marker}'\ncat\n`, { mode: 0o700 });
    return [
      '[core]', '\trepositoryformatversion = 0', `\tfsmonitor = ${script} fsmonitor`,
      '[filter "x"]', `\tclean = ${script} clean`, `\tsmudge = ${script} smudge`,
      '[diff "x"]', `\ttextconv = ${script} textconv`, `\tcommand = ${script} driver`,
      '[diff]', `\texternal = ${script} external`, '',
    ].join('\n');
  }

  function plantGitDir(target: string, adminDir: string, marker: string): void {
    const common = fixtureGit('rev-parse', '--path-format=absolute', '--git-common-dir');
    mkdirSync(join(target, 'objects', 'info'), { recursive: true });
    mkdirSync(join(target, 'refs', 'heads'), { recursive: true });
    writeFileSync(join(target, 'objects', 'info', 'alternates'), `${join(common, 'objects')}\n`);
    writeFileSync(join(target, 'index'), readFileSync(join(adminDir, 'index')));
    writeFileSync(join(target, 'HEAD'), readFileSync(join(adminDir, 'HEAD')));
    writeFileSync(join(target, 'config'), plantedConfig(marker));
  }

  const tampering: readonly (readonly [string, (worktree: string, adminDir: string, marker: string) => void])[] = [
    ['a directory .git with its own config', (worktree, adminDir, marker) => {
      rmSync(join(worktree, '.git'));
      plantGitDir(join(worktree, '.git'), adminDir, marker);
    }],
    ['a .git file that points to a planted git dir', (worktree, adminDir, marker) => {
      plantGitDir(join(worktree, '.planted'), adminDir, marker);
      writeFileSync(join(worktree, '.git'), `gitdir: ${join(worktree, '.planted')}\n`);
    }],
    ['a .git symlink to a planted git dir', (worktree, adminDir, marker) => {
      plantGitDir(join(worktree, '.planted'), adminDir, marker);
      rmSync(join(worktree, '.git'));
      symlinkSync(join(worktree, '.planted'), join(worktree, '.git'));
    }],
    ['a per-worktree config in the admin dir', (_worktree, adminDir, marker) => {
      fixtureGit('config', 'extensions.worktreeConfig', 'true');
      writeFileSync(join(adminDir, 'config.worktree'), plantedConfig(marker));
    }],
    ['a commondir that points to a planted common dir', (_worktree, adminDir, marker) => {
      const planted = join(dir, 'planted-common');
      const common = fixtureGit('rev-parse', '--path-format=absolute', '--git-common-dir');
      mkdirSync(join(planted, 'objects', 'info'), { recursive: true });
      mkdirSync(join(planted, 'refs', 'heads'), { recursive: true });
      writeFileSync(join(planted, 'objects', 'info', 'alternates'), `${join(common, 'objects')}\n`);
      writeFileSync(join(planted, 'HEAD'), 'ref: refs/heads/main\n');
      writeFileSync(join(planted, 'config'), plantedConfig(marker));
      writeFileSync(join(adminDir, 'commondir'), `${planted}\n`);
    }],
    ['an admin gitdir that points to another checkout', (worktree, adminDir, marker) => {
      plantGitDir(join(worktree, '.planted'), adminDir, marker);
      writeFileSync(join(adminDir, 'gitdir'), `${join(worktree, '.planted', '.git')}\n`);
    }],
  ];

  it.each(tampering)('does not run git through %s and fails the task', (_name, tamper) => {
    const base = prepareRepo();
    const worktree = join(dir, 'implementation-checkout');
    fixtureGit('worktree', 'add', '--detach', worktree, base);
    const adminDir = fixtureGit('-C', worktree, 'rev-parse', '--path-format=absolute', '--git-dir');
    const project = db.getProject('demo')!;
    db.upsertProject({ ...project, testCommand: 'true' });
    const task = startImplementation(worktree, 'codex');
    const meta = join(dir, task.pardevRun!, task.pardevTask!);
    mkdirSync(meta, { recursive: true });
    writeFileSync(join(meta, 'state'), 'done');
    writeFileSync(join(meta, 'exit'), '0');
    writeFileSync(join(meta, 'base'), base);
    const marker = join(dir, 'PLANTED_COMMAND_RAN');

    tamper(worktree, adminDir, marker);
    writeFileSync(join(worktree, '.gitattributes'), '* filter=x diff=x\n');
    writeFileSync(join(worktree, 'tracked'), 'changed by worker\n');
    syncRunningTasks(db, { pardevHome: dir, now: NOW });

    expect(existsSync(marker) ? readFileSync(marker, 'utf-8') : '').toBe('');
    expect(db.getTask(task.id)).toMatchObject({ status: 'failed', verificationSummary: expect.stringMatching(/worktree/) });
  });
});

it.each(['implementation', 'review', 'review first'] as const)(
  'shares one worker slot across projects when competing with a planned %s',
  (scenario) => {
    prepareRepo();
    addProject('other', dir);
    const other = new WorkDb(join(dir, 'work.db'));
    onTestFinished(() => other.close());
    vi.stubEnv('PARDEV_BIN', undefined);
    const runner = vi.spyOn(localRunner, 'startLocalWorker').mockImplementation(() => {});
    onTestFinished(() => runner.mockRestore());
    const planning = {
      now: NOW, allowedWorkers: new Set<WorkerName>(['claude']), interactiveWorkers: new Set<WorkerName>(['claude']),
    };
    const implementation = addTask('other', 'claude');
    const first = planDispatch(db, roomyBudget(), planning);
    const tree = join(dir, 'author');
    fixtureGit('worktree', 'add', '--detach', tree, 'HEAD');
    writeFileSync(join(tree, 'tracked'), 'changed\n');
    const competing = scenario === 'implementation' ? addTask('demo', 'claude') : taskInReview(tree);
    const second = planDispatch(other, roomyBudget(), { ...planning, activeRepoIds: new Set(['other']) });
    expect(first.assignments).toMatchObject([{ task: { id: implementation.id }, worker: 'claude' }]);
    expect([...second.assignments, ...second.reviewAssignments]).toMatchObject([
      { task: { id: competing.id }, worker: 'claude' },
    ]);

    const options = { orchestrator: 'test', pardevHome: dir, stateDir: dir, now: NOW };
    const launch = () => executeDispatchPlan(db, first, options);
    const compete = () => executeDispatchPlan(other, second, options);
    const reviewFirst = scenario === 'review first';
    const [start, retry] = reviewFirst ? [compete, launch] as const : [launch, compete] as const;
    expect(start()).toMatchObject([{ taskId: reviewFirst ? competing.id : implementation.id }]);
    expect(retry()).toEqual([]);
    expect(runner).toHaveBeenCalledTimes(1);
    expect(db.countRunningTasksByWorker('claude')).toBe(1);

    if (reviewFirst) {
      other.markReviewFinished(competing.id, { reviewStatus: 'passed', reviewNotes: 'OK' }, NOW);
    } else {
      finishImplementation(db.getTask(implementation.id)!);
    }
    expect(db.countRunningTasksByWorker('claude')).toBe(0);
    expect(retry()).toMatchObject([{ taskId: reviewFirst ? implementation.id : competing.id }]);
    expect(runner).toHaveBeenCalledTimes(2);
  },
);

it('launches a task once when two dispatchers planned it concurrently', () => {
  prepareRepo();
  const task = addTask('demo');
  const other = new WorkDb(join(dir, 'work.db'));
  const runner = vi.spyOn(localRunner, 'startLocalWorker').mockImplementation(() => {});
  try {
    vi.stubEnv('PARDEV_BIN', undefined);
    const plans = [db, other].map((conn) => planDispatch(conn, roomyBudget(), { now: NOW }));
    expect(plans.map((plan) => plan.assignments.map(({ task }) => task.id))).toEqual([[task.id], [task.id]]);
    const options = { orchestrator: 'test', pardevHome: dir, stateDir: dir, now: NOW };

    const first = executeDispatchPlan(db, plans[0]!, options);
    const second = executeDispatchPlan(other, plans[1]!, options);

    expect(runner).toHaveBeenCalledTimes(1);
    expect(first).toMatchObject([{ taskId: task.id }]);
    expect(second).toEqual([]);
    expect(db.getTask(task.id)).toMatchObject({ status: 'running', pardevRun: first[0]!.pardevRun });
  } finally {
    runner.mockRestore();
    vi.unstubAllEnvs();
    other.close();
  }
});

it('records a review launch error and retries at most twice across dispatches', () => {
  const { task } = prepareReviewFixture('codex');
  const options = { orchestrator: 'test', pardevHome: dir, stateDir: dir, now: NOW };
  vi.stubEnv('PARDEV_BIN', undefined);
  const runner = vi.spyOn(localRunner, 'startLocalWorker').mockImplementation(() => {
    throw new Error('runner unavailable');
  });
  try {
    const plan = () => planDispatch(db, roomyBudget(), { now: NOW, maxDispatch: 1 });
    for (const launches of [1, 2, 3]) {
      const planned = plan();
      expect(planned.reviewAssignments.map((item) => item.task.id)).toEqual([task.id]);
      expect(executeDispatchPlan(db, planned, options)).toEqual([]);
      expect(executeDispatchPlan(db, planned, options)).toEqual([]);
      expect(runner).toHaveBeenCalledTimes(launches);
      expect(db.getTask(task.id)).toMatchObject({
        status: 'review', reviewStatus: 'error', reviewRounds: 0,
        reviewNotes: 'cross-review could not start: runner unavailable',
      });
    }
    expect(plan().reviewAssignments).toEqual([]);
  } finally {
    runner.mockRestore();
    vi.unstubAllEnvs();
  }
});

it('retries a legacy review error in place and records a later PASS', () => {
  const { task } = prepareReviewFixture('codex');
  const legacyRun = { pardevRun: 'old-run', pardevTask: `r${task.id}-0` };
  db.markReviewRunning(task.id, { ...legacyRun, worker: 'agy' }, NOW);
  db.markReviewFinished(task.id, {
    reviewStatus: 'needs_fix', reviewNotes: 'cross-review returned no valid verdict',
  }, NOW);

  const options = { orchestrator: 'test', pardevHome: dir, stateDir: dir, now: NOW };
  const runner = vi.spyOn(localRunner, 'startLocalWorker').mockImplementation(() => {});
  vi.stubEnv('PARDEV_BIN', undefined);
  try {
    const plan = planDispatch(db, roomyBudget(), { now: NOW, maxDispatch: 1 });
    const [retry] = executeDispatchPlan(db, plan, options);
    expect(retry?.pardevTask).toBe(`r${task.id}-0-retry1`);
    expect(db.markReviewFinished(task.id, {
      reviewStatus: 'error', reviewNotes: 'late failure', expectedRun: legacyRun,
    }, NOW)).toBeNull();
    const meta = join(dir, retry!.pardevRun, retry!.pardevTask);
    mkdirSync(meta, { recursive: true });
    writeFileSync(join(meta, 'state'), 'done');
    writeFileSync(join(meta, 'exit'), '0');
    writeFileSync(join(meta, 'result.md'), verdict('PASS'));
    expect(syncRunningTasks(db, options)).toEqual([{ taskId: task.id, status: 'review', reviewStatus: 'passed' }]);
    expect(db.getTask(task.id)?.reviewRounds).toBe(0);
  } finally {
    runner.mockRestore();
    vi.unstubAllEnvs();
  }
});

it('records the size limit when review startup encounters a new file larger than 32 MiB', () => {
  const { task, worktree } = prepareReviewFixture('codex');
  const generated = join(worktree, 'generated.txt');
  writeFileSync(generated, '');
  truncateSync(generated, 33 * 1024 * 1024);

  const plan = planDispatch(db, roomyBudget(), { now: NOW, maxDispatch: 1 });
  expect(executeDispatchPlan(db, plan, { orchestrator: 'test', pardevHome: dir, stateDir: dir, now: NOW })).toEqual([]);
  expect(db.getTask(task.id)).toMatchObject({
    status: 'review', reviewStatus: 'error', reviewRounds: 0,
    reviewNotes: expect.stringMatching(/could not start: untracked files exceed the review limit of 16 MiB/),
  });
});

it('starts a cross-review with over 1 MiB of tracked text and binary summaries', () => {
  const { task, worktree } = prepareReviewFixture('codex');
  writeFileSync(join(worktree, 'tracked'), 'large text change\n'.repeat(70_000));
  writeFileSync(join(worktree, 'tracked.bin'), Buffer.from([0, 255]));
  fixtureGit('-C', worktree, 'add', 'tracked.bin');
  writeFileSync(join(worktree, 'untracked.bin'), Buffer.from([0, 254]));
  const runner = vi.spyOn(localRunner, 'startLocalWorker').mockImplementation(() => {});
  vi.stubEnv('PARDEV_BIN', undefined);
  try {
    const plan = planDispatch(db, roomyBudget(), { now: NOW });
    const [review] = executeDispatchPlan(db, plan, { orchestrator: 'test', pardevHome: dir, stateDir: dir, now: NOW });
    expect(review).toMatchObject({ taskId: task.id });
    const patchPath = runner.mock.calls[0]?.[1].reviewPatch;
    const patch = readFileSync(patchPath!, 'utf8');
    expect(Buffer.byteLength(patch)).toBeGreaterThan(1024 ** 2);
    expect(patch.match(/^Binary files .* differ$/gm)).toEqual([
      'Binary files /dev/null and b/tracked.bin differ', 'Binary files /dev/null and b/untracked.bin differ',
    ]);
    expect(patch.includes('GIT binary patch')).toBe(false);
  } finally {
    runner.mockRestore();
    vi.unstubAllEnvs();
  }
});

it.each(['an implementation', 'another review'] as const)('leaves a planned review pending after %s fills the project slot', (occupant) => {
  const { task, worktree } = prepareReviewFixture('codex');
  db.upsertProject({ ...db.getProject('demo')!, concurrency: 1 });
  const competingTask = occupant === 'an implementation' ? addTask('demo') : taskInReview(worktree);
  const plan = planDispatch(db, roomyBudget(), { now: NOW, maxDispatch: 1 });
  expect(plan.reviewAssignments.map((item) => item.task.id)).toEqual([task.id]);

  const other = new WorkDb(join(dir, 'work.db'));
  const runner = vi.spyOn(localRunner, 'startLocalWorker').mockImplementation(() => {});
  try {
    vi.stubEnv('PARDEV_BIN', undefined);
    const run = { pardevRun: 'competing-run', pardevTask: `t${competingTask.id}` };
    if (occupant === 'an implementation') {
      expect(other.claimTask(competingTask.id, { ...run, worker: 'codex', orchestrator: 'test' }, NOW)).toBe(true);
    } else {
      other.markReviewRunning(competingTask.id, { ...run, worker: 'agy' }, NOW);
    }
    expect(db.countRunningTasksByProject('demo')).toBe(1);

    const started = executeDispatchPlan(db, plan, { orchestrator: 'test', pardevHome: dir, stateDir: dir, now: NOW });

    expect(runner).not.toHaveBeenCalled();
    expect(started).toEqual([]);
    expect(db.getTask(task.id)).toMatchObject({
      status: 'review', reviewStatus: 'pending', reviewWorker: null, reviewPardevRun: null, reviewPardevTask: null,
    });
    expect(db.countRunningTasksByProject('demo')).toBe(1);
  } finally {
    runner.mockRestore();
    vi.unstubAllEnvs();
    other.close();
  }
});

it.each([
  ['a deleted worktree', (path: string) => path],
  ['no recorded worktree', () => ''],
])('fails a successful worker run with %s instead of skipping verification', (_name, recorded) => {
  const base = prepareRepo();
  const project = db.getProject('demo')!;
  db.upsertProject({ ...project, testCommand: 'true' });
  const task = startImplementation(recorded(join(dir, 'deleted-checkout')), 'codex');
  const meta = join(dir, task.pardevRun!, task.pardevTask!);
  mkdirSync(meta, { recursive: true });
  writeFileSync(join(meta, 'state'), 'done');
  writeFileSync(join(meta, 'exit'), '0');
  writeFileSync(join(meta, 'base'), base);

  expect(syncRunningTasks(db, { pardevHome: dir, now: NOW })).toEqual([{ taskId: task.id, status: 'failed' }]);
  expect(db.getTask(task.id)?.verificationSummary).toMatch(/worktree/);
});

describe('worker-writable run metadata', () => {
  it('diffs against the base recorded at dispatch, not a rewritten base file', () => {
    const base = prepareRepo();
    const worktree = join(dir, 'implementation-checkout');
    fixtureGit('worktree', 'add', '--detach', worktree, base);
    const task = addTask('demo');
    db.markTaskRunning(task.id, {
      worker: 'codex', orchestrator: 'test', pardevRun: 'implementation', pardevTask: `t${task.id}`,
      branch: 'pardev/implementation/task', worktreePath: worktree, baseCommit: base,
    }, NOW);
    const meta = join(dir, 'implementation', `t${task.id}`);
    mkdirSync(meta, { recursive: true });
    writeFileSync(join(meta, 'state'), 'done');
    writeFileSync(join(meta, 'exit'), '0');
    const outside = join(dir, 'written-outside');
    writeFileSync(join(worktree, 'tracked'), 'changed by worker\n');
    writeFileSync(join(meta, 'base'), `--output=${outside}`);

    expect(syncRunningTasks(db, { pardevHome: dir, now: NOW })).toEqual([{ taskId: task.id, status: 'review' }]);
    expect(existsSync(outside)).toBe(false);
    expect(db.getTask(task.id)?.verificationSummary).toBe('verification skipped: no configured test command');
  });

  it('records the resolved base commit and a contained worktree at dispatch', () => {
    const base = prepareRepo();
    const task = addTask('demo');
    const runner = vi.spyOn(localRunner, 'startLocalWorker').mockImplementation(() => {});
    try {
      vi.stubEnv('PARDEV_BIN', undefined);
      const [started] = executeDispatchPlan(db, planDispatch(db, roomyBudget(), { now: NOW }), {
        orchestrator: 'test', pardevHome: join(dir, 'runs'), stateDir: dir, now: NOW,
      });
      expect(runner).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ base }));
      expect(db.getTask(task.id)).toMatchObject({
        status: 'running', baseCommit: base,
        worktreePath: join(realpathSync(join(dir, 'runs')), started!.pardevRun, started!.pardevTask, 'worktree-checkout'),
      });
    } finally {
      runner.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it('refuses an external runner checkout outside the run directory', () => {
    const base = prepareRepo();
    const task = addTask('demo');
    const fake = join(dir, 'pardev-outside');
    writeFileSync(fake, [
      '#!/usr/bin/env bash', 'set -eu', 'meta="$PARDEV_HOME/$3/$4"', 'mkdir -p "$meta"',
      `git -C "$2" worktree add -q --detach ${JSON.stringify(join(dir, 'elsewhere'))} "$7"`,
      `printf "%s" ${JSON.stringify(join(dir, 'elsewhere'))} > "$meta/worktree"`,
    ].join('\n'), { mode: 0o700 });

    expect(executeDispatchPlan(db, planDispatch(db, roomyBudget(), { now: NOW }), {
      orchestrator: 'test', pardevBin: fake, pardevHome: join(dir, 'runs'), stateDir: dir, now: NOW,
    })).toEqual([]);
    expect(db.getTask(task.id)).toMatchObject({ status: 'failed', baseCommit: null });
    expect(base).toMatch(/^[0-9a-f]{40}$/);
  });
});

function finishedImplementation() {
  const base = prepareRepo();
  const worktree = join(dir, 'implementation-checkout');
  fixtureGit('worktree', 'add', '--detach', worktree, base);
  const adminDir = fixtureGit('-C', worktree, 'rev-parse', '--path-format=absolute', '--git-dir');
  const task = addTask('demo');
  const launch = {
    worker: 'codex', orchestrator: 'test', pardevRun: 'implementation', pardevTask: `t${task.id}`,
    branch: 'pardev/implementation/task', worktreePath: worktree, baseCommit: base,
  } as const;
  db.markTaskRunning(task.id, launch, NOW);
  const meta = join(dir, launch.pardevRun, launch.pardevTask);
  mkdirSync(meta, { recursive: true });
  writeFileSync(join(meta, 'state'), 'done');
  writeFileSync(join(meta, 'exit'), '0');
  writeFileSync(join(worktree, 'tracked'), 'changed by worker\n');
  return { task, worktree, adminDir, launch };
}

describe('sync completion races', () => {
  it.each(['rejection', 'pardevRun', 'pardevTask'] as const)('ignores a stale completion after %s', (change) => {
    const { task, launch } = finishedImplementation();
    const dbPath = join(dir, 'work.db');
    const other = new WorkDb(dbPath);
    const finish = db.markTaskFinished.bind(db);
    const staleWrite = vi.spyOn(db, 'markTaskFinished').mockImplementationOnce((...args) => {
      if (change === 'rejection') {
        other.rejectTask(task.id, 'Manually rejected', NOW);
      } else {
        other.releaseTaskClaim(task.id, launch, NOW);
        other.markTaskRunning(task.id, { ...launch, [change]: 'replacement' }, NOW);
      }
      return finish(...args);
    });
    try {
      const results = syncRunningTasks(db, { pardevHome: dir, now: NOW });

      const expected = change === 'rejection'
        ? { status: 'rejected', resultSummary: 'Manually rejected' }
        : { status: 'running', [change]: 'replacement', resultSummary: null };
      expect(staleWrite).toHaveBeenCalledOnce();
      expect(other.getTask(task.id)).toMatchObject({ ...expected, finishedAt: null });
      expect(results).toEqual([]);
    } finally {
      staleWrite.mockRestore();
      other.close();
    }
    const history = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const runs = history.prepare('SELECT finished_at, exit_code, diff_stat, notes FROM runs WHERE task_id = ?').all(task.id);
      expect(runs).toEqual(Array.from({ length: change === 'rejection' ? 1 : 2 }, () => ({
        finished_at: null, exit_code: null, diff_stat: null, notes: null,
      })));
    } finally {
      history.close();
    }
  });

  it('rolls back the task completion if writing the run history fails', () => {
    const { task } = finishedImplementation();
    const history = new DatabaseSync(join(dir, 'work.db'));
    try {
      history.exec(`CREATE TRIGGER fail_run_update BEFORE UPDATE ON runs
        BEGIN SELECT RAISE(ABORT, 'fixture run history write failed'); END`);
      const before = db.getTask(task.id);

      expect(() => syncRunningTasks(db, { pardevHome: dir, now: NOW })).toThrow('fixture run history write failed');
      expect(db.getTask(task.id)).toEqual(before);

      history.exec('DROP TRIGGER fail_run_update');
      expect(syncRunningTasks(db, { pardevHome: dir, now: NOW })).toEqual([{ taskId: task.id, status: 'review' }]);
      expect(history.prepare('SELECT finished_at, exit_code FROM runs WHERE task_id = ?').get(task.id))
        .toEqual({ finished_at: NOW.toISOString(), exit_code: 0 });
    } finally {
      history.close();
    }
  });
});

describe('git environment for worker checkouts', () => {
  const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf-8' }).trim();

  function plantedFilter(marker: string) {
    const script = join(dir, 'planted-filter.sh');
    writeFileSync(script, `#!/bin/sh\necho "$1" >> '${marker}'\ncat\n`, { mode: 0o700 });
    const attributes = join(dir, 'planted-attributes');
    writeFileSync(attributes, '* filter=x\n');
    return { script, attributes };
  }

  /** Stands in for git so the admin dir can be swapped after the checks and right before git runs. */
  function wrapGit(worktree: string, beforeExec: string) {
    const bin = join(dir, 'wrapped-bin');
    mkdirSync(bin, { recursive: true });
    const envLog = join(dir, 'git-env.log');
    writeFileSync(join(bin, 'git'), [
      '#!/bin/sh',
      `env | grep '^GIT_' >> '${envLog}'`,
      `case "$*" in *'${worktree}'*) ${beforeExec} ;; esac`,
      `exec '${realGit}' "$@"`,
    ].join('\n'), { mode: 0o700 });
    vi.stubEnv('PATH', `${bin}:${process.env.PATH}`);
    return envLog;
  }

  afterEach(() => vi.unstubAllEnvs());

  it('does not reread a swapped admin dir between the checks and git', () => {
    const { task, worktree, adminDir } = finishedImplementation();
    const marker = join(dir, 'PLANTED_COMMAND_RAN');
    const { script, attributes } = plantedFilter(marker);
    fixtureGit('config', 'extensions.worktreeConfig', 'true');
    const planted = join(dir, 'planted-common');
    mkdirSync(join(planted, 'objects', 'info'), { recursive: true });
    mkdirSync(join(planted, 'refs', 'heads'), { recursive: true });
    writeFileSync(join(planted, 'objects', 'info', 'alternates'), `${join(dir, '.git', 'objects')}\n`);
    writeFileSync(join(planted, 'HEAD'), 'ref: refs/heads/main\n');
    const config = `[core]\n\tattributesFile = ${attributes}\n[filter "x"]\n\tclean = ${script} clean\n`;
    writeFileSync(join(planted, 'config'), config);
    const swapped = join(dir, 'swapped-config');
    writeFileSync(swapped, config);
    wrapGit(worktree, [
      `printf '%s\\n' '${planted}' > '${adminDir}/commondir'`,
      `cp '${swapped}' '${adminDir}/config.worktree'`,
      `printf 'ref: refs/heads/main\\n' > '${adminDir}/HEAD'`,
    ].join('; '));

    syncRunningTasks(db, { pardevHome: dir, now: NOW });

    expect(existsSync(marker) ? readFileSync(marker, 'utf-8') : '').toBe('');
    expect(db.getTask(task.id)?.status).not.toBe('done');
  });

  it('passes no inherited GIT_ variables to git on worker checkouts', () => {
    const { task, worktree } = finishedImplementation();
    const marker = join(dir, 'PLANTED_COMMAND_RAN');
    const { script, attributes } = plantedFilter(marker);
    const envLog = wrapGit(worktree, ':');
    vi.stubEnv('GIT_CONFIG_PARAMETERS', `'filter.x.clean'='${script} clean' 'core.attributesfile'='${attributes}'`);
    vi.stubEnv('GIT_EXEC_PATH', execFileSync(realGit, ['--exec-path'], { encoding: 'utf-8' }).trim());

    expect(syncRunningTasks(db, { pardevHome: dir, now: NOW })).toEqual([{ taskId: task.id, status: 'review' }]);
    expect(existsSync(marker)).toBe(false);
    const log = readFileSync(envLog, 'utf-8');
    expect(log).not.toMatch(/^GIT_CONFIG_PARAMETERS=.*filter\.x/m);
    expect(log).not.toMatch(/^GIT_EXEC_PATH=/m);
  });
});

describe('claimed tasks without a launch record', () => {
  const claim = { worker: 'codex', orchestrator: 'test', pardevRun: 'crashed-run', pardevTask: 't1' } as const;
  const minutesLater = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);

  it.each([
    ['sync', (now: Date) => syncRunningTasks(db, { pardevHome: dir, now })],
    ['dispatch', (now: Date) => expireStaleLaunches(db, { pardevHome: dir, now })],
  ] as const)('fails them after 10 minutes on the next %s', (_name, run) => {
    addProject('demo');
    const task = addTask('demo');
    expect(db.claimTask(task.id, { ...claim, pardevTask: `t${task.id}` }, NOW)).toBe(true);

    run(minutesLater(9));
    expect(db.getTask(task.id)?.status).toBe('running');
    run(minutesLater(10));
    expect(db.getTask(task.id)).toMatchObject({
      status: 'failed', verificationSummary: expect.stringMatching(/did not record a launch within 10 minutes/),
    });
    expect(db.countRunningTasksByProject('demo')).toBe(0);
  });

  it('keeps a claimed task running once its runner recorded the launch', () => {
    addProject('demo');
    const task = addTask('demo');
    db.claimTask(task.id, { ...claim, pardevTask: `t${task.id}` }, NOW);
    const meta = join(dir, claim.pardevRun, `t${task.id}`);
    mkdirSync(meta, { recursive: true });
    writeFileSync(join(meta, 'state'), 'running');
    writeFileSync(join(meta, 'pid'), String(process.pid));

    syncRunningTasks(db, { pardevHome: dir, now: minutesLater(30) });
    expect(db.getTask(task.id)?.status).toBe('running');
  });
});

it('enforces project concurrency when two dispatchers planned scans of the same project', () => {
  prepareRepo();
  db.upsertProject({ ...db.getProject('demo')!, concurrency: 1 });
  const other = new WorkDb(join(dir, 'work.db'));
  const runner = vi.spyOn(localRunner, 'startLocalWorker').mockImplementation(() => {});
  try {
    vi.stubEnv('PARDEV_BIN', undefined);
    const plans = [db, other].map((conn) => planDispatch(conn, roomyBudget(), { now: NOW, allowAutoScan: true }));
    expect(plans.map((plan) => plan.autoScanProjects)).toEqual([['demo'], ['demo']]);
    const options = { orchestrator: 'test', pardevHome: dir, stateDir: dir, now: NOW };

    expect(executeDispatchPlan(db, plans[0]!, options)).toHaveLength(1);
    expect(executeDispatchPlan(other, plans[1]!, options)).toEqual([]);

    expect(runner).toHaveBeenCalledTimes(1);
    expect(db.countRunningTasksByProject('demo')).toBe(1);
    expect(db.listTasks({ status: 'ready' })).toEqual([]);
  } finally {
    runner.mockRestore();
    vi.unstubAllEnvs();
    other.close();
  }
});

describe('auto-scan right with two project slots', () => {
  const hoursLater = (hours: number) => new Date(NOW.getTime() + hours * 3_600_000);
  const planScan = (conn: WorkDb, now = NOW) => planDispatch(conn, roomyBudget(), { now, allowAutoScan: true });
  const execute = (conn: WorkDb, plan: ReturnType<typeof planDispatch>, now = NOW) =>
    executeDispatchPlan(conn, plan, { orchestrator: 'test', pardevHome: dir, stateDir: dir, now });
  let other: WorkDb;

  beforeEach(() => {
    prepareRepo();
    db.upsertProject({ ...db.getProject('demo')!, concurrency: 2 });
    other = new WorkDb(join(dir, 'work.db'));
    vi.stubEnv('PARDEV_BIN', undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    other.close();
  });

  it.each([false, true])('starts one worker per cooldown for two competing plans (scanned before=%s)', (scannedBefore) => {
    const runner = vi.spyOn(localRunner, 'startLocalWorker').mockImplementation(() => {});
    const start = scannedBefore ? hoursLater(6) : NOW;
    if (scannedBefore) {
      const [first] = execute(db, planScan(db));
      db.markTaskDone(first!.taskId, 'done', NOW);
      runner.mockClear();
    }
    const plans = [planScan(db, start), planScan(other, start)];
    expect(plans.map((plan) => plan.autoScanProjects)).toEqual([['demo'], ['demo']]);
    const later = new Date(start.getTime() + 1_000);

    expect(execute(db, plans[0]!, start)).toHaveLength(1);
    expect(execute(other, plans[1]!, later)).toEqual([]);

    expect(runner).toHaveBeenCalledTimes(1);
    expect(db.countRunningTasksByProject('demo')).toBe(1);
    expect(db.listTasks({ status: 'ready' })).toEqual([]);
    expect(db.listTasks()).toHaveLength(scannedBefore ? 2 : 1);
    expect(planScan(db, new Date(start.getTime() + 6 * 3_600_000 - 1)).autoScanProjects).toEqual([]);
    expect(planScan(db, new Date(start.getTime() + 6 * 3_600_000)).autoScanProjects).toEqual(['demo']);
  });

  it('retries one queued scan after a failed launch and counts the cooldown from the retry', () => {
    const prompts: string[] = [];
    const runner = vi.spyOn(localRunner, 'startLocalWorker')
      .mockImplementationOnce(() => { throw new Error('spawn failed'); })
      .mockImplementation((_script, job) => { prompts.push(readFileSync(job.promptPath, 'utf-8')); });
    const plans = [planScan(db), planScan(other)];
    expect(execute(db, plans[0]!)).toEqual([]);
    expect(execute(other, plans[1]!, hoursLater(1))).toEqual([]);
    const [queued, ...extra] = db.listTasks();
    expect(extra).toEqual([]);
    expect(queued?.status).toBe('ready');

    const retry = planScan(db, hoursLater(3));
    expect(retry.autoScanProjects).toEqual([]);
    expect(execute(db, retry, hoursLater(3))).toMatchObject([{ taskId: queued!.id }]);
    expect(runner).toHaveBeenCalledTimes(2);
    // The generic task prompt would not ask for the JSON proposals that sync registers.
    expect(prompts[0]).toContain('End the answer with a JSON array');
    expect(prompts[0]).not.toContain(`#${queued!.id} `);
    expect(planScan(db, hoursLater(8)).autoScanProjects).toEqual([]);
    expect(planScan(db, hoursLater(9)).autoScanProjects).toEqual(['demo']);
  });

  const failFirstLaunch = () => {
    const runner = vi.spyOn(localRunner, 'startLocalWorker').mockImplementation(() => { throw new Error('spawn failed'); });
    expect(execute(db, planScan(db))).toEqual([]);
    const [queued] = db.listTasks({ status: 'ready' });
    runner.mockClear().mockImplementation(() => {}); // mockReset would restore the real launcher.
    return { runner, queued: queued! };
  };

  it('starts one worker when another dispatcher plans during a retry six hours after the failed launch', () => {
    const { runner, queued } = failFirstLaunch();
    const competing: unknown[] = [];
    runner.mockImplementationOnce(() => {
      // The retry has claimed its task but has not finished launching.
      const later = new Date(hoursLater(6).getTime() + 1_000);
      const plan = planScan(other, later);
      competing.push(plan.autoScanProjects, execute(other, plan, later));
    });

    expect(execute(db, planScan(db, hoursLater(6)), hoursLater(6))).toMatchObject([{ taskId: queued.id }]);

    expect(competing).toEqual([[], []]);
    expect(runner).toHaveBeenCalledTimes(1);
    expect(db.listTasks()).toMatchObject([{ id: queued.id, status: 'running' }]);
    expect(planScan(other, new Date(hoursLater(12).getTime() - 1)).autoScanProjects).toEqual([]);
    expect(planScan(other, hoursLater(12)).autoScanProjects).toEqual(['demo']);
  });

  it('keeps one retryable scan when the retry six hours later also fails to launch', () => {
    const { runner, queued } = failFirstLaunch();
    runner.mockImplementationOnce(() => { throw new Error('spawn failed again'); });
    expect(execute(db, planScan(db, hoursLater(6)), hoursLater(6))).toEqual([]);
    expect(db.listTasks()).toMatchObject([{ id: queued.id, status: 'ready' }]);
    expect(db.getProject('demo')?.lastScannedAt).toBe(queued.createdAt);

    // A plan that read the project before the retry and its tasks during it would ask for a second scan.
    const stale = {
      ...planScan(other, hoursLater(6)), assignments: [],
      autoScanProjects: ['demo'], autoScanLastScannedAt: { demo: queued.createdAt },
    };
    expect(execute(other, stale, hoursLater(6))).toEqual([]);
    expect(db.listTasks()).toHaveLength(1);

    let prompt = '';
    runner.mockImplementationOnce((_script, job) => { prompt = readFileSync(job.promptPath, 'utf-8'); });
    expect(execute(other, planScan(other, hoursLater(7)), hoursLater(7))).toMatchObject([{ taskId: queued.id }]);
    expect(prompt).toContain('End the answer with a JSON array');
    expect(db.getProject('demo')?.lastScannedAt).toBe(hoursLater(7).toISOString());
  });

  it('makes the project due again when the dispatcher stopped during a retry', () => {
    const { queued } = failFirstLaunch();
    db.claimTask(queued.id, { worker: 'codex', orchestrator: 'test', pardevRun: 'crashed', pardevTask: `t${queued.id}` }, hoursLater(6));
    expect(planScan(other, hoursLater(6)).autoScanProjects).toEqual([]);

    expect(expireStaleLaunches(db, { pardevHome: dir, now: hoursLater(7) })).toEqual([queued.id]);
    expect(planScan(db, hoursLater(7)).autoScanProjects).toEqual(['demo']);
  });

  it('gives the scan right back when other work filled every slot first', () => {
    const runner = vi.spyOn(localRunner, 'startLocalWorker').mockImplementation(() => {});
    const plan = planScan(db);
    const tasks = [addTask('demo'), addTask('demo')];
    for (const { id } of tasks) {
      other.claimTask(id, { worker: 'codex', orchestrator: 'test', pardevRun: 'busy', pardevTask: `t${id}` }, NOW);
    }
    expect(execute(db, plan)).toEqual([]);
    expect(runner).not.toHaveBeenCalled();
    expect(db.listTasks({ status: 'ready' })).toEqual([]);
    expect(db.getProject('demo')?.lastScannedAt).toBeNull();
  });

  it('makes the project due again when the dispatcher stopped before launching its scan', () => {
    const input = {
      projectId: 'demo', title: 'Scan', description: '', kind: 'propose', category: 'docs', risk: 'low',
      priority: 40, proposed: false, createdBy: 'test',
    } as const;
    const task = db.createScanTask(input, null, NOW)!;
    expect(other.createScanTask(input, null, hoursLater(1))).toBeNull();
    db.claimTask(task.id, { worker: 'codex', orchestrator: 'test', pardevRun: 'crashed', pardevTask: `t${task.id}` }, NOW);

    expect(expireStaleLaunches(db, { pardevHome: dir, now: hoursLater(1) })).toEqual([task.id]);
    expect(planScan(db, hoursLater(1)).autoScanProjects).toEqual(['demo']);
  });
});

it.each([
  [undefined, []],
  ['Fixture Model', ['--model', 'Fixture Model']],
] as const)('passes the configured agy model (%s) to read-only reviews', (agyModel, expected) => {
  const { task } = prepareReviewFixture('codex');
  const { cli, fake } = fakePardev();
  try {
    vi.stubEnv('PATH', `${dir}:${process.env.PATH}`);
    vi.stubEnv('AGY_DELEGATE_MODEL', 'claude-inherited');
    vi.stubEnv('PARDEV_AGY', cli);
    const plan = planDispatch(db, roomyBudget(), { now: NOW });
    const planned = { ...plan, reviewAssignments: plan.reviewAssignments.map((item) => ({ ...item, worker: 'agy' as const })) };
    executeDispatchPlan(db, planned, {
      orchestrator: 'test', pardevBin: fake, pardevHome: dir, stateDir: join(dir, 'state'), now: NOW,
      ...(agyModel === undefined ? {} : { agyModel }),
    });
    const recorded = db.getTask(task.id)!;
    expect(recorded.reviewWorker).toBe('agy');
    const args = readFileSync(join(dir, recorded.reviewPardevRun!, recorded.reviewPardevTask!, 'args'), 'utf-8').split('\n');
    if (expected.length === 0) expect(args).not.toContain('--model');
    else expect(args.slice(args.indexOf('--model'), args.indexOf('--model') + 2)).toEqual(expected);
  } finally {
    vi.unstubAllEnvs();
  }
});

describe('project paused after planning', () => {
  let other: WorkDb;

  beforeEach(() => {
    other = new WorkDb(join(dir, 'work.db'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    other.close();
  });

  const execute = (plan: ReturnType<typeof planDispatch>) =>
    executeDispatchPlan(db, plan, { orchestrator: 'test', pardevHome: dir, stateDir: dir, now: NOW });

  const planScan = (now = NOW) => planDispatch(db, roomyBudget(), { now, allowAutoScan: true });
  const pause = () => other.setProjectEnabled('demo', false, new Date(NOW.getTime() + 1_000));

  it('starts no implementation or review', () => {
    const runner = vi.spyOn(localRunner, 'startLocalWorker').mockImplementation(() => {});
    prepareRepo();
    vi.stubEnv('PARDEV_BIN', undefined);
    const review = taskInReview();
    const ready = addTask('demo');
    const plan = planDispatch(db, roomyBudget(), { now: NOW });
    expect(plan.assignments.map((item) => item.task.id)).toEqual([ready.id]);
    expect(plan.reviewAssignments.map((item) => item.task.id)).toEqual([review.id]);
    const tasksBefore = db.listTasks();
    // Another CLI pauses the project between planning and launch.
    const paused = pause();

    expect(execute(plan)).toEqual([]);

    expect(runner).not.toHaveBeenCalled();
    expect(db.listTasks()).toEqual(tasksBefore);
    expect(db.getTask(ready.id)).toMatchObject({ status: 'ready', assignedWorker: null, pardevRun: null });
    expect(db.getTask(review.id)).toMatchObject({ status: 'review', reviewStatus: 'pending', reviewWorker: null });
    expect(db.countRunningTasksByProject('demo')).toBe(0);
    expect(db.getProject('demo')).toEqual(paused);
  });

  it.each([false, true])('queues no scan and keeps the last scan time (scanned before=%s)', (scannedBefore) => {
    const runner = vi.spyOn(localRunner, 'startLocalWorker').mockImplementation(() => {});
    prepareRepo();
    vi.stubEnv('PARDEV_BIN', undefined);
    if (scannedBefore) {
      const [first] = execute(planScan());
      db.markTaskDone(first!.taskId, 'done', NOW);
      runner.mockClear();
    }
    const plan = planScan(new Date(NOW.getTime() + 6 * 3_600_000));
    expect(plan.autoScanProjects).toEqual(['demo']);
    const tasksBefore = db.listTasks();
    const paused = pause();

    expect(execute(plan)).toEqual([]);

    expect(runner).not.toHaveBeenCalled();
    expect(db.listTasks()).toEqual(tasksBefore);
    expect(db.getProject('demo')).toEqual(paused);
    expect(paused.lastScannedAt).toBe(scannedBefore ? NOW.toISOString() : null);
  });

  it('starts planned work once the project is resumed before launch', () => {
    const runner = vi.spyOn(localRunner, 'startLocalWorker').mockImplementation(() => {});
    prepareRepo();
    vi.stubEnv('PARDEV_BIN', undefined);
    const ready = addTask('demo');
    const resume = () => { pause(); other.setProjectEnabled('demo', true, NOW); };

    const work = planDispatch(db, roomyBudget(), { now: NOW });
    resume();
    expect(execute(work)).toMatchObject([{ taskId: ready.id }]);
    const scan = planScan();
    expect(scan.autoScanProjects).toEqual(['demo']);
    resume();
    expect(execute(scan)).toHaveLength(1);

    expect(runner).toHaveBeenCalledTimes(2);
    expect(db.countRunningTasksByProject('demo')).toBe(2);
    expect(db.getProject('demo')?.lastScannedAt).toBe(NOW.toISOString());
  });

  it('keeps a queued scan and its scan time when the project pauses before the retry', () => {
    prepareRepo();
    vi.stubEnv('PARDEV_BIN', undefined);
    const runner = vi.spyOn(localRunner, 'startLocalWorker').mockImplementationOnce(() => { throw new Error('spawn failed'); });
    expect(execute(planScan())).toEqual([]);
    const [queued] = db.listTasks();
    const retry = planScan();
    expect(retry.assignments.map((item) => item.task.id)).toEqual([queued!.id]);
    const paused = pause();

    expect(execute(retry)).toEqual([]);

    expect(runner).toHaveBeenCalledTimes(1);
    expect(db.listTasks()).toEqual([queued]);
    expect(db.getProject('demo')).toEqual(paused);
    expect(paused.lastScannedAt).toBe(queued!.createdAt);
  });
});

describe('worker policy and auto-approval', () => {
  function addOpenTask(projectId: string, proposed = false, kind: TaskKind = 'implement') {
    return db.createTask({
      projectId, title: 'Open change', description: 'Original request',
      kind, category: 'feature', risk: 'medium', priority: 50,
      proposed, preferredWorker: null, createdBy: 'auto-scan:codex',
    }, NOW);
  }
  const claudeAndCodex = new Set<WorkerName>(['claude', 'codex']);

  it('should use only the allowed workers for tasks, scans and cross-reviews', () => {
    addProject('demo');
    for (let i = 0; i < 8; i++) addOpenTask('demo');
    const codexReview = taskInReview(dir, 'codex');
    for (let i = 0; i < 4; i++) addProject(`scan-${i}`);
    const plan = planDispatch(db, roomyBudget(), {
      now: NOW, allowAutoScan: true, maxDispatch: 20, allowedWorkers: claudeAndCodex,
    });

    const used = [
      ...plan.assignments.map(({ worker }) => worker),
      ...plan.reviewAssignments.map(({ worker }) => worker),
      ...Object.values(plan.autoScanWorkers ?? {}),
    ];
    expect(used.length).toBeGreaterThan(0);
    expect(used).not.toContain('agy');
    expect(plan.reviewAssignments.map(({ task, worker }) => [task.id, worker])).toEqual([[codexReview.id, 'claude']]);
  });

  it('fills the preferred worker for design first and falls back when it is full', () => {
    addProject('demo');
    for (let i = 0; i < 8; i++) addOpenTask('demo', false, 'design');
    const budget = roomyBudget();
    const plan = planDispatch(db, budget, {
      now: NOW, maxDispatch: 20, allowedWorkers: claudeAndCodex, preferredWorker: 'claude',
    });

    const workers = plan.assignments.map(({ worker }) => worker);
    const claudeSlots = budget.workers.claude.recommendedConcurrency;
    expect(claudeSlots).toBeGreaterThan(0);
    expect(workers.slice(0, claudeSlots)).toEqual(Array(claudeSlots).fill('claude'));
    expect(workers.slice(claudeSlots).length).toBeGreaterThan(0);
    expect(new Set(workers.slice(claudeSlots))).toEqual(new Set(['codex']));
  });

  it('ignores a configured agy preference for implementation', () => {
    addProject('demo');
    const task = addOpenTask('demo');
    const plan = planDispatch(db, roomyBudget(), { now: NOW, preferredWorker: 'agy' });

    expect(plan.assignments).toMatchObject([{ task: { id: task.id }, worker: 'codex' }]);
  });

  it('hands implementation to Claude while the only Codex slot is occupied by a cross-review', () => {
    addProject('demo');
    const legacy = taskInReview(dir, 'claude');
    db.markReviewRunning(legacy.id, { worker: 'codex', pardevRun: 'review', pardevTask: 'r1' }, NOW);
    const task = addTask('demo', 'claude');
    const plan = planDispatch(db, roomyBudget(), { now: NOW, interactiveWorkers: new Set(['codex']) });

    expect(plan.assignments).toMatchObject([{ task: { id: task.id }, worker: 'claude' }]);
  });

  it('should keep a task-level worker ahead of the configured preference', () => {
    addProject('demo');
    const rework = addTask('demo', 'codex');
    const plan = planDispatch(db, roomyBudget(), {
      now: NOW, allowedWorkers: claudeAndCodex, preferredWorker: 'claude',
    });

    expect(plan.assignments.map(({ task, worker }) => [task.id, worker])).toEqual([[rework.id, 'codex']]);
  });

  it('should approve proposals of enabled projects only', () => {
    addProject('demo');
    addProject('off');
    db.setProjectEnabled('off', false);
    const proposal = addOpenTask('demo', true);
    const disabled = addOpenTask('off', true);
    const ready = addOpenTask('demo');

    expect(autoApproveProposals(db, NOW)).toEqual([proposal.id]);
    expect(db.getTask(proposal.id)?.status).toBe('ready');
    expect(db.getTask(disabled.id)?.status).toBe('proposed');
    expect(db.getTask(ready.id)?.status).toBe('ready');
  });

  it('leaves the rework of site work for a person to approve', () => {
    addProject('demo');
    const token = db.sites.add({ id: 'lab', os: 'linux', workers: ['codex'], projects: ['demo'] }, NOW);
    const auth = { id: 'lab', token };
    const siteTask = addTask('demo');
    db.siteAttempts.operate(auth, { action: 'heartbeat', freeDiskGb: 100 }, NOW);
    const claim = db.siteAttempts.operate(auth, { action: 'claim' }, NOW);
    if (claim.kind !== 'claimed') throw new Error(`claim failed: ${claim.kind}`);
    const { attempt } = claim.claim;
    const result = { status: 'succeeded' as const, branch: `tw/lab/${siteTask.id}-${attempt.id}`, commit: 'a'.repeat(40), summary: 'Done' };
    db.siteAttempts.operate(auth, { action: 'result', id: attempt.id, generation: attempt.generation, result }, NOW);
    const [pending] = db.siteResults.pending();
    db.siteResults.apply(pending!, {
      outcome: 'review', resultSummary: 'site lab: Done', verificationSummary: 'not run', worktreePath: null, baseCommit: null,
    }, NOW);
    const expectedRun = { pardevRun: 'review-run', pardevTask: 'r1' };
    db.markReviewRunning(siteTask.id, { worker: 'claude', ...expectedRun }, NOW);
    db.proposeTaskRework(siteTask.id, { reviewNotes: 'Fix the boundary', expectedRun }, NOW);
    const proposal = addOpenTask('demo', true);

    expect(autoApproveProposals(db, NOW)).toEqual([proposal.id]);
    expect(db.getTask(siteTask.id)).toMatchObject({ status: 'proposed', reviewStatus: 'needs_fix' });
    expect(db.approveTask(siteTask.id, NOW).status).toBe('ready');
  });
});

it('should start the task of the bucket furthest below its allocation, then goal-linked tasks', () => {
  db.upsertProject({
    id: 'alloc', repoPath: join(dir, 'alloc'), defaultBranch: 'main', priority: 50, concurrency: 1,
    testCommand: null, lintCommand: null, slackChannel: null, quietHours: null,
    autonomy: DEFAULT_AUTONOMY, enabled: true, sourceManifest: null,
  });
  const make = (category: 'feature' | 'bugfix', priority: number, goalId?: number) => db.createTask({
    projectId: 'alloc', title: 'Change', description: '', kind: 'implement', category, risk: 'medium', priority,
    proposed: false, createdBy: 'user', ...(goalId === undefined ? {} : { goalId }),
  }, NOW);
  const started = (plan: ReturnType<typeof planDispatch>) => plan.assignments.map((a) => a.task.id);

  make('feature', 90);
  const bugfix = make('bugfix', 10);
  db.setProjectAllocation('alloc', { feature: 0, maintenance: 100, cost: 0 }, NOW);
  expect(started(planDispatch(db, roomyBudget(), { now: NOW }))).toEqual([bugfix.id]);

  db.setProjectAllocation('alloc', null, NOW);
  const goal = db.goals.add('alloc', { title: 'Faster reviews', metric: 'hours' }, NOW);
  const linked = make('feature', 20, goal.id);
  expect(started(planDispatch(db, roomyBudget(), { now: NOW }))).toEqual([linked.id]);
});
