import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_AUTONOMY } from '../domain/autonomy.ts';
import { WorkDb } from './work-db.ts';

describe('WorkDb', () => {
  let dir: string;
  let db: WorkDb;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'tabane-work-db-'));
    db = new WorkDb(join(dir, 'work.db'), ['/tmp/protected-vault']);
  });

  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('should keep SQLite state private and refuse a symlink at the database path', () => {
    const path = join(dir, 'work.db');
    expect(statSync(path).mode & 0o777).toBe(0o600);
    const link = join(dir, 'linked.db');
    symlinkSync(path, link);
    expect(() => new WorkDb(link)).toThrow();
  });

  it.skipIf(process.getuid === undefined)('requires an owned database parent with safe permissions', () => {
    const parent = join(dir, 'database');
    mkdirSync(parent);
    const path = join(parent, 'work.db');
    for (const mode of [0o770, 0o707]) {
      chmodSync(parent, mode);
      expect(() => new WorkDb(path)).toThrow(/sticky bit/);
    }
    chmodSync(parent, 0o1777);
    const uid = process.getuid!();
    const owner = vi.spyOn(process, 'getuid').mockReturnValue(uid + 1);
    try {
      expect(() => new WorkDb(path)).toThrow(/owned by the current user/);
    } finally {
      owner.mockRestore();
    }
    new WorkDb(path).close();
  });

  it('should upsert and list projects while rejecting protected paths', () => {
    const project = db.upsertProject({
      id: 'demo-app',
      repoPath: '/tmp/demo-app',
      defaultBranch: 'main',
      priority: 80,
      concurrency: 2,
      testCommand: 'pnpm test',
      lintCommand: 'pnpm lint',
      slackChannel: 'C0000000000',
      quietHours: { start: '24:00', end: '07:00' },
      autonomy: DEFAULT_AUTONOMY,
      enabled: true,
      sourceManifest: '/tmp/manifests/demo-app.yaml',
    });

    expect(project.id).toBe('demo-app');
    expect(db.listProjects()).toHaveLength(1);

    expect(() =>
      db.upsertProject({
        id: 'vault',
        repoPath: '/tmp/protected-vault',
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
      }),
    ).toThrow(/protected/i);
  });

  it('should list projects with invalid quiet hours stored by older imports', () => {
    const quietHours = { start: '25:00', end: '26:00' };
    db.upsertProject({
      id: 'demo', repoPath: '/tmp/demo', defaultBranch: 'main', priority: 50, concurrency: 1,
      testCommand: null, lintCommand: null, slackChannel: null, quietHours,
      autonomy: DEFAULT_AUTONOMY, enabled: true, sourceManifest: null,
    });
    expect(db.listProjects()).toMatchObject([{ id: 'demo', quietHours }]);
  });

  it('stores site-only settings and defaults new projects to off', () => {
    const project = {
      id: 'demo', repoPath: '/tmp/demo', defaultBranch: 'main', priority: 50, concurrency: 1,
      testCommand: null, lintCommand: null, slackChannel: null, quietHours: null,
      autonomy: DEFAULT_AUTONOMY, enabled: true, sourceManifest: null,
    };
    expect(db.upsertProject(project)).toMatchObject({ siteOnly: false });
    expect(db.upsertProject({ ...project, siteOnly: true })).toMatchObject({ siteOnly: true });
    expect(db.upsertProject({ ...project, priority: 70 })).toMatchObject({ priority: 70, siteOnly: true });
    expect(db.setProjectSiteOnly('demo', false)).toMatchObject({ siteOnly: false });
  });

  it('migrates legacy projects to site-only off and keeps the setting on reopen', () => {
    db.upsertProject({
      id: 'demo', repoPath: '/tmp/demo', defaultBranch: 'main', priority: 50, concurrency: 1,
      testCommand: null, lintCommand: null, slackChannel: null, quietHours: null,
      autonomy: DEFAULT_AUTONOMY, enabled: true, sourceManifest: null,
    });
    const path = join(dir, 'work.db');
    db.close();
    const raw = new DatabaseSync(path);
    if (raw.prepare('SELECT 1 FROM pragma_table_info(?) WHERE name = ?').get('projects', 'site_only')) {
      raw.exec('ALTER TABLE projects DROP COLUMN site_only');
    }
    raw.close();

    db = new WorkDb(path);
    expect(db.getProject('demo')).toMatchObject({ siteOnly: false });
    db.setProjectSiteOnly('demo', true);
    db.close();
    db = new WorkDb(path);
    expect(db.getProject('demo')).toMatchObject({ siteOnly: true });
  });

  it('keeps every open task and the 60 most recently updated closed tasks across statuses for a scan', () => {
    db.upsertProject({
      id: 'demo', repoPath: '/tmp/demo', defaultBranch: 'main', priority: 50, concurrency: 1,
      testCommand: null, lintCommand: null, slackChannel: null, quietHours: null,
      autonomy: DEFAULT_AUTONOMY, enabled: true, sourceManifest: null,
    });
    const fixture = new DatabaseSync(join(dir, 'work.db'));
    const open = ['proposed', 'ready', 'running', 'review'];
    const closed = ['done', 'failed', 'rejected'] as const;
    try {
      const insert = fixture.prepare(`INSERT INTO tasks
        (project_id, title, description, kind, category, risk, priority, status, created_by, created_at, updated_at)
        VALUES ('demo', 'Test', '', 'implement', 'test', 'low', 50, ?, 'user', ?, ?)`);
      const start = new Date('2026-01-01T00:00:00Z');
      for (const status of open) insert.run(status, start.toISOString(), start.toISOString());
      for (let i = 61; i > 0; i--) {
        insert.run(closed[i % 3]!, start.toISOString(), new Date(start.getTime() + i * 1000).toISOString());
      }
    } finally {
      fixture.close();
    }
    const tasks = db.listScanTasks('demo');
    expect(tasks.filter(({ status }) => open.includes(status)).map(({ status }) => status).sort()).toEqual(open.sort());
    expect(tasks.filter(({ id }) => id > 4).map(({ id }) => id)).toEqual(Array.from({ length: 60 }, (_, i) => i + 5));
  });

  it('should migrate persisted project and task rows on every reopen safely', () => {
    const project = db.upsertProject({
      id: 'demo', repoPath: '/tmp/demo', defaultBranch: 'main', priority: 50, concurrency: 1,
      testCommand: null, lintCommand: null, slackChannel: null, quietHours: null,
      autonomy: DEFAULT_AUTONOMY, enabled: true, sourceManifest: null,
    });
    const task = db.createTask({
      projectId: project.id, title: 'Existing task', description: 'Keep me', kind: 'implement',
      category: 'feature', risk: 'medium', priority: 50, proposed: false, createdBy: 'user',
    });
    const path = join(dir, 'work.db');
    db.close();
    const oldDb = new DatabaseSync(path);
    oldDb.exec(`
      ALTER TABLE projects DROP COLUMN focused_until;
      ALTER TABLE tasks DROP COLUMN required_check;
      ALTER TABLE tasks DROP COLUMN review_status;
      ALTER TABLE tasks DROP COLUMN review_worker;
      ALTER TABLE tasks DROP COLUMN review_notes;
      ALTER TABLE tasks DROP COLUMN review_rounds;
      ALTER TABLE tasks DROP COLUMN review_pardev_run;
      ALTER TABLE tasks DROP COLUMN review_pardev_task;
    `);
    oldDb.close();
    db = new WorkDb(path, ['/tmp/protected-vault']);
    expect(db.getProject(project.id)?.focusedUntil).toBeNull();
    expect(db.getTask(task.id)?.requiredCheck).toBeUndefined();
    db.updateProject(project.id, { lintCommand: 'true' });
    const checked = db.createTask({
      projectId: project.id, title: 'New task', description: '', kind: 'implement', requiredCheck: 'lint',
      category: 'lint', risk: 'low', priority: 50, proposed: false, createdBy: 'user',
    });
    expect(db.getTask(task.id)).toMatchObject({
      description: 'Keep me', reviewStatus: 'pending', reviewRounds: 0, reviewPardevRun: null, reviewPardevTask: null,
    });
    const date = '2026-12-05T03:36:00.000Z';
    expect(db.setProjectFocus(project.id, date).focusedUntil).toBe(date);
    db.close();
    db = new WorkDb(path, ['/tmp/protected-vault']);
    expect(db.getTask(checked.id)?.requiredCheck).toBe('lint');
    expect(db.getProject(project.id)?.focusedUntil).toBe(date);
  });

  it('should keep low- and medium-risk proposals pending until approved', () => {
    db.upsertProject({
      id: 'demo',
      repoPath: '/tmp/demo',
      defaultBranch: 'main',
      priority: 70,
      concurrency: 1,
      testCommand: null,
      lintCommand: null,
      slackChannel: null,
      quietHours: null,
      autonomy: DEFAULT_AUTONOMY,
      enabled: true,
      sourceManifest: null,
    });

    const low = db.createTask({
      projectId: 'demo',
      title: 'Add unit tests for parser edge cases',
      description: 'Cover nullish timestamps.',
      kind: 'implement',
      category: 'test',
      risk: 'low',
      priority: 60,
      proposed: true,
      createdBy: 'agy',
    });
    const med = db.createTask({
      projectId: 'demo',
      title: 'Add OAuth login flow',
      description: 'New auth provider.',
      kind: 'implement',
      category: 'feature',
      risk: 'medium',
      priority: 90,
      proposed: true,
      createdBy: 'claude',
    });

    expect(low.status).toBe('proposed');
    expect(med.status).toBe('proposed');

    const path = join(dir, 'work.db');
    const legacy = new DatabaseSync(path);
    legacy.exec('PRAGMA user_version = 0');
    legacy.prepare('UPDATE tasks SET status = ?, created_by = ? WHERE id = ?')
      .run('ready', 'auto-scan:agy', low.id);
    legacy.close();

    const reopened = new WorkDb(path);
    try {
      expect(reopened.getTask(low.id)?.status).toBe('proposed');
      expect(reopened.approveTask(low.id).status).toBe('ready');
    } finally {
      reopened.close();
    }
    expect(db.approveTask(med.id).status).toBe('ready');

    // A guarded reject leaves a task that has moved on untouched; an unguarded one still works as before.
    expect(() => db.rejectTask(med.id, 'late click', new Date(), 'proposed')).toThrow(/changed status/);
    expect(db.getTask(med.id)?.status).toBe('ready');
    expect(db.rejectTask(med.id, 'by hand').status).toBe('rejected');
  });

  function readyTask() {
    db.upsertProject({
      id: 'demo', repoPath: '/tmp/demo', defaultBranch: 'main', priority: 50, concurrency: 1,
      testCommand: null, lintCommand: null, slackChannel: null, quietHours: null,
      autonomy: DEFAULT_AUTONOMY, enabled: true, sourceManifest: null,
    });
    return db.createTask({
      projectId: 'demo', title: 'Fix warning', description: '', kind: 'implement', category: 'lint', risk: 'low',
      priority: 50, proposed: false, createdBy: 'user',
    });
  }

  it.each(['claimTask', 'markTaskRunning'] as const)('clears the previous finish on retry via %s', (start) => {
    const { id } = readyTask();
    const meta = {
      worker: 'codex', orchestrator: 'cli', pardevRun: 'run-1', pardevTask: 't1',
      branch: 'test', worktreePath: '/tmp/wt/t1',
    } as const;
    const first = db.markTaskRunning(id, meta, new Date('2026-12-01T01:00:00Z'));
    const failedAt = new Date('2026-12-01T02:00:00Z');
    const failed = db.markTaskFinished(first, {
      status: 'failed', resultSummary: '', verificationSummary: 'tests failed', exitCode: 1, diffStat: '',
    }, failedAt);
    expect(failed?.finishedAt).toBe(failedAt.toISOString());
    db.approveTask(id, new Date('2026-12-01T03:00:00Z'));

    const retry = { ...meta, pardevRun: 'run-2' };
    const startedAt = new Date('2026-12-01T04:00:00Z');
    if (start === 'claimTask') {
      expect(db.claimTask(id, retry, startedAt)).toBe(true);
    } else {
      db.markTaskRunning(id, retry, startedAt);
    }
    expect(db.getTask(id)).toMatchObject({ status: 'running', startedAt: startedAt.toISOString(), finishedAt: null });
    const doneAt = new Date('2026-12-01T05:00:00Z');
    expect(db.markTaskDone(id, 'completed', doneAt).finishedAt).toBe(doneAt.toISOString());
  });

  it.each(['done', 'rejected'] as const)('preserves the first decision when a task is %s', (status) => {
    const { id } = readyTask();
    const now = new Date('2026-01-01T00:00:00Z');
    const original = status === 'done' ? db.markTaskDone(id, 'original', now) : db.rejectTask(id, 'original', now);
    const error = new RegExp(`Task #${id}.*${status}`);
    expect(() => db.markTaskDone(id, 'replacement', now)).toThrow(error);
    expect(() => db.rejectTask(id, 'replacement', now)).toThrow(error);
    expect(() => db.rejectTask(id, 'replacement', now, status)).toThrow(error);
    expect(db.getTask(id)).toEqual(original);
  });

  it.each(['done', 'rejected'] as const)('detects a concurrent decision before writing %s', (status) => {
    const ready = readyTask();
    const original = status === 'done' ? db.rejectTask(ready.id, 'original') : db.markTaskDone(ready.id, 'original');
    const read = vi.spyOn(db, 'getTask').mockReturnValueOnce(ready);
    try {
      const decide = () => status === 'done' ? db.markTaskDone(ready.id, 'late') : db.rejectTask(ready.id, 'late');
      expect(decide).toThrow(new RegExp(`Task #${ready.id}.*${original.status}`));
    } finally {
      read.mockRestore();
    }
    expect(db.getTask(ready.id)).toEqual(original);
  });

  it('should transition task through claim, review, and done cleanly', () => {
    db.upsertProject({
      id: 'demo',
      repoPath: '/tmp/demo',
      defaultBranch: 'main',
      priority: 70,
      concurrency: 1,
      testCommand: null,
      lintCommand: null,
      slackChannel: null,
      quietHours: null,
      autonomy: DEFAULT_AUTONOMY,
      enabled: true,
      sourceManifest: null,
    });

    const task = db.createTask({
      projectId: 'demo',
      title: 'Fix lint warning',
      description: 'Remove unused var',
      kind: 'implement',
      category: 'lint',
      risk: 'low',
      priority: 50,
      proposed: false,
      createdBy: 'user',
    });

    const claimed = db.markTaskRunning(task.id, {
      worker: 'codex',
      orchestrator: 'agy',
      pardevRun: 'run-1',
      pardevTask: 't1',
      branch: 'pardev/run-1/t1',
      worktreePath: '/tmp/wt/t1',
    });
    expect(claimed.status).toBe('running');
    expect(claimed.assignedWorker).toBe('codex');

    const reviewed = db.markTaskFinished(claimed, {
      status: 'review',
      resultSummary: 'Fixed unused var',
      verificationSummary: 'pnpm check passed',
      exitCode: 0,
      diffStat: '1 file changed',
    });
    expect(reviewed).toMatchObject({ status: 'review', reviewStatus: 'pending', reviewRounds: 0, reviewWorker: null });
    expect(reviewed?.verificationSummary).toBe('pnpm check passed');
  });

  it('clears a finished task checkout without changing when the task last changed', () => {
    db.upsertProject({
      id: 'demo', repoPath: '/tmp/demo', defaultBranch: 'main', priority: 70, concurrency: 1, testCommand: null,
      lintCommand: null, slackChannel: null, quietHours: null, autonomy: DEFAULT_AUTONOMY, enabled: true, sourceManifest: null,
    });
    const task = db.createTask({
      projectId: 'demo', title: 'Fix lint warning', description: '', kind: 'implement', category: 'lint', risk: 'low',
      priority: 50, proposed: false, createdBy: 'user',
    });
    const claimed = db.markTaskRunning(task.id, {
      worker: 'codex', orchestrator: 'timer', pardevRun: 'run-1', pardevTask: 't1', branch: 'pardev/run-1/t1',
      worktreePath: '/tmp/wt/t1',
    });
    const finished = db.markTaskFinished(claimed, {
      status: 'failed', resultSummary: '', verificationSummary: 'tests failed', exitCode: 1, diffStat: '',
    }, new Date('2026-12-01T00:00:00Z'))!;

    // Cleanup is housekeeping: results count finished tasks by this timestamp.
    db.clearTaskWorktree(task.id, '/tmp/wt/old');
    expect(db.getTask(task.id)?.worktreePath).toBe('/tmp/wt/t1');
    db.clearTaskWorktree(task.id, '/tmp/wt/t1');
    expect(db.getTask(task.id)).toMatchObject({ worktreePath: null, updatedAt: finished.updatedAt });
  });
});
