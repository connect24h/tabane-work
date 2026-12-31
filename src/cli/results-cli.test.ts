import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DEFAULT_AUTONOMY } from '../domain/autonomy.ts';
import { evaluateBudget } from '../domain/budget.ts';
import { renderWorkBoard } from '../render/work-board.ts';
import { WorkDb, type TaskRecord } from '../store/work-db.ts';
import { runCli } from './main.ts';

const NOW = new Date('2026-12-11T04:00:00.000Z');
const OLD = new Date('2026-11-01T04:00:00.000Z');
let dir: string;
let dbPath: string;
let repoPath: string;
let db: WorkDb;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'tabane-work-results-'));
  dbPath = join(dir, 'work.db');
  repoPath = join(dir, 'repo');
  mkdirSync(repoPath);
  vi.stubEnv('TABANE_WORK_CONFIG', join(dir, 'config.json'));
  db = new WorkDb(dbPath);
});

afterEach(() => {
  db.close();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

function project(id: string, enabled = true): void {
  db.upsertProject({
    id, enabled, repoPath, defaultBranch: 'main', priority: 50, concurrency: 1, testCommand: null,
    lintCommand: null, slackChannel: null, quietHours: null, autonomy: DEFAULT_AUTONOMY, sourceManifest: null,
  }, OLD);
}

type FixtureTask = Partial<Pick<TaskRecord, 'status' | 'reviewStatus' | 'title' | 'updatedAt' | 'finishedAt'>>;

function task(projectId: string, fixture: FixtureTask): number {
  const { id } = db.createTask({
    projectId, title: fixture.title ?? 'Fixture task', description: 'Internal description', kind: 'implement',
    category: 'test', risk: 'low', priority: 50, proposed: false, createdBy: 'fixture',
  }, OLD);
  using raw = new DatabaseSync(dbPath);
  raw.prepare('UPDATE tasks SET status = ?, review_status = ?, updated_at = ?, finished_at = ? WHERE id = ?').run(
    fixture.status ?? 'ready', fixture.reviewStatus ?? 'pending', fixture.updatedAt ?? OLD.toISOString(),
    fixture.finishedAt ?? null, id,
  );
  return id;
}

function exec(...argv: string[]) {
  let out = '';
  let err = '';
  const code = runCli(argv, {
    dbPath, now: () => NOW,
    stdout: { write: (text) => { out += text; } }, stderr: { write: (text) => { err += text; } },
  });
  return { code, out, err };
}

it('exports the exact ledger document for the inclusive seven-day window', () => {
  project('active');
  project('paused-recent', false);
  project('paused-stale', false);
  project('zero');
  const cutoff = '2026-12-04T04:00:00.000Z';
  const done = task('active', { status: 'done', updatedAt: cutoff, finishedAt: OLD.toISOString() });
  const failed = task('active', { status: 'failed', finishedAt: '2026-12-10T20:00:00-06:00' });
  const rejected = task('active', { status: 'rejected', updatedAt: NOW.toISOString() });
  task('active', { status: 'proposed' });
  task('active', { status: 'review', reviewStatus: 'passed' });
  task('active', { status: 'review', reviewStatus: 'error' });
  task('active', { status: 'review', reviewStatus: 'needs_fix' });
  task('active', { status: 'review', reviewStatus: 'pending' });
  task('active', { status: 'failed', finishedAt: '2026-12-04T03:59:59.999Z', updatedAt: NOW.toISOString() });
  task('active', { status: 'done', updatedAt: '2026-12-11T04:00:00.001Z' });
  task('paused-recent', { status: 'running', updatedAt: NOW.toISOString() });
  task('paused-stale', { status: 'proposed' });

  const { code, out, err } = exec('results', '--json');
  expect({ code, err }).toEqual({ code: 0, err: '' });
  const empty = { done: 0, failed: 0, rejected: 0, waiting: { merge: 0, proposals: 0, attention: 0 }, recent: [] };
  expect(JSON.parse(out)).toStrictEqual({
    schema: 'tabane-work-results/v1', generatedAt: NOW.toISOString(), days: 7,
    projects: [
      {
        id: 'active', done: 1, failed: 1, rejected: 1, waiting: { merge: 1, proposals: 1, attention: 3 },
        recent: [
          { id: rejected, title: 'Fixture task', status: 'rejected', finishedAt: NOW.toISOString() },
          { id: failed, title: 'Fixture task', status: 'failed', finishedAt: '2026-12-11T02:00:00.000Z' },
          { id: done, title: 'Fixture task', status: 'done', finishedAt: cutoff },
        ],
      },
      { id: 'zero', ...empty },
      { id: 'paused-recent', ...empty },
    ],
  });

  const board = renderWorkBoard({
    budget: evaluateBudget({ windows: [], failures: [], warning: false }, NOW),
    projects: db.listProjects(), tasks: db.listTasks(), recentStarts: [], generatedAt: NOW, timeZone: 'UTC',
    links: [], boardMode: 'results',
  });
  expect(board).toContain('<tr><th scope="row">active</th><td>1</td><td>1</td><td>1</td><td>1</td><td>1</td><td>3</td></tr>');
  expect(board).not.toContain('<th scope="row">paused-stale</th>');
});

it('applies --days to outcomes and failed inbox counts and prints a text table', () => {
  project('demo');
  task('demo', { status: 'done', updatedAt: '2026-12-09T04:00:00.000Z' });
  task('demo', { status: 'failed', updatedAt: NOW.toISOString() });
  task('demo', { status: 'proposed' });

  const { out } = exec('results', '--days', '1', '--json');
  expect(JSON.parse(out)).toMatchObject({
    days: 1,
    projects: [{ done: 0, failed: 1, waiting: { proposals: 1, attention: 1 }, recent: [{ status: 'failed' }] }],
  });
  const table = exec('results', '--days', '1');
  expect(table.code).toBe(0);
  expect(table.out).toMatch(/Project\s+Done\s+Failed\s+Rejected\s+Merge\s+Proposals\s+Attention/);
  expect(table.out).toMatch(/demo\s+0\s+1\s+0\s+0\s+1\s+1/);
});

it('keeps closed tasks outside the window out of the results when task link changes their goal', () => {
  project('demo');
  const goal = db.goals.add('demo', { title: 'Faster reviews', metric: 'hours' }, OLD);
  const recent = task('demo', { status: 'done', updatedAt: NOW.toISOString() });
  const closed = [task('demo', { status: 'done' }), task('demo', { status: 'rejected' })];
  const before = exec('results', '--json').out;
  expect(JSON.parse(before)).toMatchObject({ projects: [{ done: 1, rejected: 0, recent: [{ id: recent }] }] });

  for (const [target, goalId] of [[String(goal.id), goal.id], ['none', null]] as const) {
    for (const id of closed) {
      expect(exec('task', 'link', String(id), target)).toMatchObject({ code: 0, err: '' });
      expect(db.getTask(id)).toMatchObject({ goalId, updatedAt: OLD.toISOString() });
    }
    expect(exec('results', '--json').out).toBe(before);
  }
});

it('strips title controls and keeps only the newest 20 items per project', () => {
  project('demo');
  project('other');
  const ids = Array.from({ length: 23 }, (_, i) => task('demo', {
    status: 'done', updatedAt: new Date(NOW.getTime() - (22 - i) * 60_000).toISOString(),
    title: `\n\t\u001b\x7f\u009b\u202e${'x'.repeat(205)}`,
  }));
  const otherId = task('other', { status: 'rejected', updatedAt: NOW.toISOString() });

  const { out } = exec('results', '--json');
  expect(JSON.parse(out)).toMatchObject({ projects: [
    { done: 23, recent: ids.reverse().slice(0, 20).map((id) => ({ id, title: 'x'.repeat(200) })) },
    { rejected: 1, recent: [{ id: otherId }] },
  ] });
});

it('warns on invalid project IDs and caps valid projects at 100', () => {
  const valid = [`a${'x'.repeat(63)}`, 'a._-9', ...Array.from({ length: 100 }, (_, i) => `p-${100 + i}`)].sort();
  const invalid = ['Upper', '-leading', `a${'x'.repeat(64)}`, 'with space', 'with\nnewline'];
  for (const id of [...valid, ...invalid]) project(id);

  const { out, err } = exec('results', '--json');
  expect(JSON.parse(out)).toMatchObject({ projects: valid.slice(0, 100).map((id) => ({ id })) });
  expect(err.trimEnd().split('\n')).toHaveLength(invalid.length + 1);
  expect(err).toContain('omitted 2 projects');
  expect(err).toContain('with\\nnewline');
  expect(err).toContain('Upper');
});

it.each(['0', '-1', '2.5', 'NaN', '9007199254740992'])('rejects an invalid --days value %s', (days) => {
  expect(() => exec('results', `--days=${days}`)).toThrow(/--days.*positive integer/);
});

it('shows the ledger pipeline in help', () => {
  expect(exec('results', '--help').out).toContain('tabane-work results --json | tabane work-results publish');
});

it('shares project totals without recent task identifiers or titles when requested', () => {
  project('active');
  task('active', { status: 'done', updatedAt: NOW.toISOString() });
  const full = JSON.parse(exec('results', '--json').out);
  expect(full.projects[0].recent).toHaveLength(1);
  const restricted = exec('results', '--json', '--counts-only');
  expect(restricted.code).toBe(0);
  expect(JSON.parse(restricted.out)).toEqual({ ...full, projects: [{ ...full.projects[0], recent: [] }] });
});
