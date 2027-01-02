import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WorkDb } from '../store/work-db.ts';
import { SAFE_GIT_ARGS } from './git-safety.ts';
import { formatReport } from './report-markdown.ts';
import { collectReport, reportOptions } from './report.ts';

const HOUR = 60 * 60 * 1000;
const NOW = new Date('2026-12-11T00:00:00Z');

function at(day: string, hour = 0): string {
  return new Date(`2026-${day}T${String(hour).padStart(2, '0')}:00:00Z`).toISOString();
}

interface FixtureTask {
  readonly id: number;
  readonly status: string;
  readonly created: string;
  readonly updated?: string;
  readonly project?: string;
  readonly kind?: string;
  readonly started?: string;
  readonly finished?: string;
  readonly review?: string;
  readonly rounds?: number;
  readonly source?: string;
  readonly runs?: readonly string[];
  readonly worktree?: string;
}

function insertTask(db: DatabaseSync, task: FixtureTask): void {
  db.prepare(`INSERT INTO tasks (
    id, project_id, title, description, kind, status, created_by, created_at, updated_at,
    started_at, finished_at, review_status, review_rounds, worktree_path
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    task.id, task.project ?? 'alpha', 'Private task text', 'Private task description',
    task.kind ?? 'implement', task.status, task.source ?? 'bot', task.created, task.updated ?? task.created,
    task.started ?? null, task.finished ?? null, task.review ?? 'pending', task.rounds ?? 0, task.worktree ?? null,
  );
  const run = db.prepare('INSERT INTO runs (task_id, worker, orchestrator, started_at) VALUES (?, ?, ?, ?)');
  for (const started of task.runs ?? []) run.run(task.id, 'codex', 'cli', started);
}

function insertSiteAttempts(db: DatabaseSync, taskId: number, claims: readonly string[]): void {
  const insert = db.prepare(`INSERT INTO site_attempts
    (id, task_id, site_id, generation, base_ref, status, claimed_at, expires_at)
    VALUES (?, ?, 'fixture-site', ?, 'tw/base/alpha', 'reported', ?, ?)`);
  for (const [index, claimedAt] of claims.entries()) {
    const generation = index + 1;
    insert.run(`attempt-${taskId}-${generation}`, taskId, generation, claimedAt, at('12-13'));
  }
}

const TASKS: readonly FixtureTask[] = [
  { id: 1, status: 'done', created: at('11-01'), started: at('12-02'), finished: at('12-03'),
    updated: at('12-04'), review: 'passed', runs: [at('12-02')] },
  { id: 2, status: 'done', created: at('12-05'), started: at('12-07'), finished: at('12-07', 4),
    updated: at('12-08', 4), review: 'passed', rounds: 1, runs: [at('12-06'), at('12-07')] },
  { id: 3, status: 'rejected', created: at('12-06'), updated: at('12-07') },
  { id: 4, project: 'beta', source: 'review-bot', status: 'rejected', created: at('12-07'), started: at('12-08'),
    finished: at('12-08', 2), updated: at('12-08', 8), review: 'needs_fix', runs: [at('12-08')] },
  { id: 5, source: 'cli', status: 'failed', kind: 'propose', created: at('12-07'), started: at('12-08'),
    finished: at('12-08', 6), updated: at('12-10') },
  { id: 6, project: 'beta', source: 'user', status: 'failed', created: at('12-07'), started: at('12-08'),
    finished: at('12-08', 8), updated: at('12-10') },
  { id: 7, source: 'auto-scan:codex', status: 'review', created: at('12-07'), started: at('12-09'), finished: at('12-09', 10),
    updated: at('12-09', 10) },
  { id: 8, status: 'proposed', created: at('11-11') },
  { id: 9, project: 'beta', status: 'proposed', created: at('11-12') },
  { id: 10, project: 'beta', status: 'proposed', created: at('10-01'), updated: at('12-10'),
    review: 'needs_fix', rounds: 1, runs: [at('12-02'), at('12-03')] },
  { id: 11, project: 'beta', status: 'ready', created: at('12-05'), updated: at('12-07') },
  { id: 12, project: 'beta', status: 'done', created: at('12-12') },
  { id: 13, status: 'review', created: at('11-29'), started: at('11-30'), finished: at('12-01'), updated: at('12-01') },
];

describe('weekly report', () => {
  let dir: string;
  let dbPath: string;
  let db: DatabaseSync;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'tabane-report-'));
    dbPath = join(dir, 'work.db');
    new WorkDb(dbPath).close();
    db = new DatabaseSync(dbPath);
    const insert = db.prepare(`INSERT INTO projects
      (id, repo_path, autonomy_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`);
    for (const project of ['alpha', 'beta', 'empty']) {
      insert.run(project, join(dir, project), '{}', at('10-01'), at('10-01'));
    }
  });

  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function report(values: Parameters<typeof reportOptions>[0] = {}) {
    return collectReport(dbPath, reportOptions(values, NOW), { worktreeRoot: join(dir, 'runner') });
  }

  it('counts current and legacy review failures as incomplete in the read-only report', () => {
    insertTask(db, { id: 1, status: 'review', created: at('12-09'), review: 'error' });
    insertTask(db, { id: 2, status: 'review', created: at('12-09'), review: 'needs_fix' });
    insertTask(db, { id: 3, status: 'review', created: at('12-09'), review: 'needs_fix' });
    db.prepare('UPDATE tasks SET review_notes = ? WHERE id = ?').run('cross-review returned no valid verdict', 2);
    db.prepare('UPDATE tasks SET review_notes = ? WHERE id = ?').run('Add a boundary test', 3);

    const result = report();
    expect(result.overall).toMatchObject({
      reviewIncomplete: 2, reviewPending: 1,
      rework: { needsFix: 1, reviewed: 1, rate: 1 },
    });
    expect(formatReport(result)).toContain('レビュー未実施数 2件');
    expect(db.prepare('SELECT review_status FROM tasks WHERE id = 2').get()?.review_status).toBe('needs_fix');
  });

  it('aggregates dated outcomes, durations, reviews, reruns and decisions by project and overall', () => {
    for (const task of TASKS) insertTask(db, task);

    const result = report();
    expect(result.period).toEqual({ since: at('12-04'), until: at('12-11') });
    expect(result.overall).toMatchObject({
      done: 2, rejected: 2, failed: { total: 2, byKind: { implement: 1, scan: 1 } },
      medianExecutionMs: 6 * HOUR, medianReviewWaitMs: 24 * HOUR,
      rework: { needsFix: 3, reviewed: 4, rate: 0.75 }, rerunTasks: 1,
      acceptanceBySource: expect.arrayContaining([
        { source: 'bot', accepted: 2, decided: 3, rate: 2 / 3 },
        { source: 'review-bot', accepted: 1, decided: 1, rate: 1 },
        { source: 'auto-scan:codex', accepted: 1, decided: 1, rate: 1 },
      ]),
      approvalPending: { count: 3, oldestAt: at('11-11') }, reviewPending: 2,
      disk: { worktreeBytes: 0, availableBytes: null },
    });
    expect(result.projects).toMatchObject([
      { projectId: 'alpha', done: 2, rejected: 1, failed: { total: 1, byKind: { implement: 0, scan: 1 } },
        medianExecutionMs: 6 * HOUR, medianReviewWaitMs: 24 * HOUR,
        rework: { needsFix: 1, reviewed: 2, rate: 0.5 }, rerunTasks: 1,
        acceptanceBySource: expect.arrayContaining([{ source: 'bot', accepted: 1, decided: 2, rate: 0.5 }]),
        approvalPending: { count: 1, oldestAt: at('11-11') }, reviewPending: 2 },
      { projectId: 'beta', done: 0, rejected: 1, failed: { total: 1, byKind: { implement: 1, scan: 0 } },
        medianExecutionMs: 5 * HOUR, medianReviewWaitMs: 6 * HOUR,
        rework: { needsFix: 2, reviewed: 2, rate: 1 }, rerunTasks: 0,
        acceptanceBySource: expect.arrayContaining([{ source: 'bot', accepted: 1, decided: 1, rate: 1 }]),
        approvalPending: { count: 2, oldestAt: at('11-12') }, reviewPending: 0 },
      { projectId: 'empty', done: 0, medianExecutionMs: null, medianReviewWaitMs: null,
        rework: { needsFix: 0, reviewed: 0, rate: null }, acceptanceBySource: [],
        approvalPending: { count: 0, oldestAt: null }, reviewPending: 0 },
    ]);
    expect(result.overall.acceptanceBySource.map(({ source }) => source)).not.toContain('cli');
    const markdown = formatReport(result);
    expect(markdown).toContain('## プロジェクト alpha');
    expect(markdown).toContain('失敗数 2件（implement 1件 / scan 1件）');
    expect(markdown).toContain('差し戻し率 75.0%（3/4件）');
    expect(markdown).toContain('- #8（alpha） 2026-11-11');
  });

  it('measures only the retry when a running task is manually completed', () => {
    insertTask(db, { id: 1, status: 'failed', created: at('12-05'), started: at('12-06'),
      finished: at('12-06', 1), updated: at('12-06', 1), runs: [at('12-06')] });
    expect(report().overall.medianExecutionMs).toBe(HOUR);

    const store = new WorkDb(dbPath);
    try {
      store.approveTask(1, new Date(at('12-07')));
      store.markTaskRunning(1, {
        worker: 'codex', orchestrator: 'cli', pardevRun: 'run-2', pardevTask: 't1',
        branch: 'test', worktreePath: join(dir, 'runner', 't1'),
      }, new Date(at('12-08')));
      expect(report().overall.medianExecutionMs).toBeNull();

      store.markTaskDone(1, 'completed', new Date(at('12-08', 3)));
      expect(report().overall).toMatchObject({ done: 1, medianExecutionMs: 3 * HOUR, medianReviewWaitMs: 0 });
    } finally {
      store.close();
    }
  });

  it('keeps other failure kinds and masks free-text source values', () => {
    insertTask(db, { id: 1, kind: 'research', status: 'failed', created: at('12-05'),
      finished: at('12-06'), source: 'fixture@example.invalid' });
    expect(report().overall.failed).toEqual({ total: 1, byKind: { implement: 0, scan: 0, research: 1 } });
    expect(report().overall.acceptanceBySource).toEqual([{ source: null, accepted: 1, decided: 1, rate: 1 }]);
  });

  it('counts a site task rejected after rework as accepted on its first claim', () => {
    insertTask(db, { id: 1, status: 'rejected', created: at('12-04'), updated: at('12-10'),
      review: 'needs_fix', rounds: 1 });
    insertSiteAttempts(db, 1, [at('12-06')]);

    expect(report().overall.acceptanceBySource).toEqual([{ source: 'bot', accepted: 1, decided: 1, rate: 1 }]);
    expect(report({ since: '2026-12-09' }).overall.acceptanceBySource).toEqual([]);
  });

  it('counts repeated site claims and mixed starts for tasks awaiting reapproval', () => {
    insertTask(db, { id: 1, status: 'proposed', created: at('12-04'), updated: at('12-10'),
      review: 'needs_fix', rounds: 2 });
    insertSiteAttempts(db, 1, [at('12-06'), at('12-08')]);
    insertTask(db, { id: 2, status: 'proposed', created: at('12-01'), updated: at('12-10'),
      review: 'needs_fix', rounds: 2, runs: [at('12-05')], source: 'mixed' });
    insertSiteAttempts(db, 2, [at('12-02')]);
    insertTask(db, { id: 3, status: 'proposed', created: at('12-01'), updated: at('12-10'),
      review: 'needs_fix', rounds: 1, runs: [at('12-02')], source: 'future' });
    insertSiteAttempts(db, 3, [at('12-12')]);

    const { overall } = report();
    expect(overall.rerunTasks).toBe(2);
    expect(overall.acceptanceBySource).toEqual([{ source: 'bot', accepted: 1, decided: 1, rate: 1 }]);
    expect(report({ since: '2026-12-07' }).overall.rerunTasks).toBe(1);
  });

  it('uses local runs when the legacy database has no site_attempts table', () => {
    db.exec('DROP TABLE site_attempts');
    insertTask(db, { id: 1, status: 'rejected', created: at('12-04'), updated: at('12-10'),
      runs: [at('12-06'), at('12-08')], review: 'needs_fix', rounds: 1 });

    expect(report().overall).toMatchObject({
      acceptanceBySource: [{ source: 'bot', accepted: 1, decided: 1, rate: 1 }],
      rerunTasks: 1,
    });
    expect(db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'site_attempts'").get()).toBeUndefined();
  });

  it('lists stale proposals oldest first independently of the outcome period and leaves task text private', () => {
    for (const task of TASKS) insertTask(db, task);
    expect(report({ since: '2026-12-10' }).staleProposals).toEqual([
      { taskId: 8, projectId: 'alpha', pendingSince: at('11-11') },
    ]);
    expect(report({ staleDays: '29' }).staleProposals.map(({ taskId }) => taskId)).toEqual([8, 9]);
    expect(report({ staleDays: '1' }).staleProposals.map(({ taskId }) => taskId)).toEqual([8, 9, 10]);
    expect(JSON.stringify(report())).not.toContain('Private task');
  });

  it('preserves the re-proposal date when linking and unlinking a goal', () => {
    insertTask(db, { id: 1, status: 'review', review: 'running', created: at('10-01') });
    db.prepare('UPDATE tasks SET review_pardev_run = ?, review_pardev_task = ? WHERE id = ?').run('run', 'task', 1);
    const store = new WorkDb(dbPath);
    const pendingSince = at('11-11');
    function expectPending() {
      const snapshot = report();
      expect(snapshot.overall.approvalPending).toEqual({ count: 1, oldestAt: pendingSince });
      expect(snapshot.staleProposals).toEqual([{ taskId: 1, projectId: 'alpha', pendingSince }]);
    }
    try {
      const goal = store.goals.add('alpha', { title: 'Faster reviews', metric: 'hours' }, new Date(at('11-01')));
      store.proposeTaskRework(1, { reviewNotes: 'Add tests' }, new Date(pendingSince));
      expectPending();
      store.linkTaskToGoal(1, goal.id, new Date(at('12-09')));
      expectPending();
      store.linkTaskToGoal(1, null, new Date(at('12-10')));
      expectPending();
    } finally {
      store.close();
    }
  });

  it('reads a live WAL and legacy schema without migrating or modifying the data', () => {
    db.exec('PRAGMA user_version = 2');
    insertTask(db, { id: 1, status: 'proposed', created: at('10-01') });
    db.exec('ALTER TABLE tasks DROP COLUMN review_rounds; ALTER TABLE tasks DROP COLUMN review_status');

    expect(report().overall.approvalPending.count).toBe(1);
    expect(db.prepare('PRAGMA user_version').get()).toMatchObject({ user_version: 2 });
    expect(db.prepare('SELECT status FROM tasks WHERE id = ?').get(1)).toMatchObject({ status: 'proposed' });
    expect(db.prepare('PRAGMA table_info(tasks)').all().map((column) => column.name)).not.toContain('review_rounds');
  });

  it('measures tracked checkout blocks once and skips missing checkouts', () => {
    const repo = join(dir, 'alpha');
    const root = join(dir, 'runner');
    const worktree = join(root, 'checkout');
    mkdirSync(root);
    execFileSync('git', ['init', '-q', repo]);
    execFileSync('git', [...SAFE_GIT_ARGS, '-C', repo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
      'commit', '-qm', 'fixture', '--allow-empty']);
    execFileSync('git', ['-C', repo, 'worktree', 'add', '-qd', worktree]);
    writeFileSync(join(worktree, 'fixture'), 'fixture');
    insertTask(db, { id: 1, status: 'review', created: at('12-01'), worktree });
    const first = report();
    expect(first.overall.disk.worktreeBytes).toBeGreaterThan(0);
    expect(first.overall.disk.availableBytes).toEqual(expect.any(Number));

    insertTask(db, { id: 2, status: 'review', created: at('12-02'), worktree });
    expect(report().overall.disk.worktreeBytes).toBe(first.overall.disk.worktreeBytes);

    const reviewCheckout = join(root, 'fixture-run', 'fixture-review', 'worktree-checkout');
    mkdirSync(join(reviewCheckout, '..'), { recursive: true });
    execFileSync('git', ['-C', repo, 'worktree', 'add', '-qd', reviewCheckout]);
    db.prepare('UPDATE tasks SET review_pardev_run = ?, review_pardev_task = ? WHERE id = ?')
      .run('fixture-run', 'fixture-review', 1);
    const withReview = report();
    expect(withReview.overall.disk.worktreeBytes).toBeGreaterThan(first.overall.disk.worktreeBytes!);

    insertTask(db, { id: 3, project: 'beta', status: 'review', created: at('12-03'), worktree: join(root, 'absent') });
    const withMissing = report();
    expect(withMissing.overall.disk.worktreeBytes).toBe(withReview.overall.disk.worktreeBytes);
    expect(withMissing.overall.disk.availableBytes).toEqual(expect.any(Number));
    expect(withMissing.projects.find(({ projectId }) => projectId === 'beta')?.disk)
      .toEqual({ worktreeBytes: 0, availableBytes: expect.any(Number) });
    expect(JSON.stringify(withMissing)).not.toContain(dir);
  });

  it('reports free space when a checkout exists but its usage cannot be measured', () => {
    const root = join(dir, 'runner');
    const worktree = join(root, 'unregistered');
    mkdirSync(worktree, { recursive: true });
    insertTask(db, { id: 1, status: 'review', created: at('12-03'), worktree });
    const incomplete = report();
    expect(incomplete.overall.disk).toEqual({ worktreeBytes: null, availableBytes: expect.any(Number) });
    expect(incomplete.projects.find(({ projectId }) => projectId === 'alpha')?.disk)
      .toEqual({ worktreeBytes: null, availableBytes: expect.any(Number) });
    expect(JSON.stringify(incomplete)).not.toContain(dir);
  });
});
