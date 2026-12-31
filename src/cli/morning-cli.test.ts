import { mkdtempSync, readFileSync, statSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { DEFAULT_AUTONOMY } from '../domain/autonomy.ts';
import { WorkDb, type TaskRecord } from '../store/work-db.ts';
import { handleMorning } from './morning-cli.ts';

const now = new Date('2026-12-11T04:00:00.000Z');
const cutoff = '2026-12-10T04:00:00.000Z';
const old = '2026-12-01T04:00:00.000Z';
let dir: string;
let db: WorkDb;
let raw: DatabaseSync;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'tabane-work-morning-'));
  const path = join(dir, 'work.db');
  db = new WorkDb(path);
  raw = new DatabaseSync(path);
  db.upsertProject({
    id: 'demo', enabled: true, repoPath: dir, defaultBranch: 'main', priority: 50, concurrency: 1,
    testCommand: null, lintCommand: null, slackChannel: null, quietHours: null, autonomy: DEFAULT_AUTONOMY,
    sourceManifest: null,
  }, now);
});

afterEach(() => {
  raw.close();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

function task(status: TaskRecord['status'], fixture: Partial<TaskRecord> = {}) {
  const { id } = db.createTask({
    projectId: 'demo', title: 'Private title', description: 'Private description', kind: 'implement',
    category: 'test', risk: 'low', priority: 50, proposed: false, createdBy: 'fixture',
  }, now);
  raw.prepare(`UPDATE tasks SET status = ?, review_status = ?, review_rounds = ?, updated_at = ?, finished_at = ?,
    verification_summary = ?, result_summary = ?, review_notes = ? WHERE id = ?`).run(
    status, fixture.reviewStatus ?? 'pending', fixture.reviewRounds ?? 0, fixture.updatedAt ?? now.toISOString(),
    fixture.finishedAt ?? null, fixture.verificationSummary ?? 'Private verification', 'Private result', 'Private review', id,
  );
  return id;
}

function run(...args: string[]) {
  let out = '';
  const code = handleMorning(args, join(dir, 'work.db'), {
    now: () => now, stdout: { write: (text) => { out += text; } }, stderr: { write: () => {} },
  });
  expect(code).toBe(0);
  expect(out).not.toContain('Private');
  return out;
}

it('lists outstanding decisions and merge candidates and follows the inbox failure window', () => {
  const approval = task('proposed', { updatedAt: old });
  const needsFix = task('review', { reviewStatus: 'needs_fix' });
  const error = task('review', { reviewStatus: 'error' });
  const passed = task('review', { reviewStatus: 'passed', updatedAt: old });
  const failed = task('failed', { finishedAt: '2026-12-05T04:00:00.000Z' });
  task('failed', { finishedAt: old });
  task('review');
  const data = JSON.parse(run('--json'));
  expect(data.decisions).toEqual([approval, needsFix, error].map(id => expect.objectContaining({ id })));
  expect(data.reviewPassed).toEqual([expect.objectContaining({ id: passed })]);
  expect(data.failed).toEqual([expect.objectContaining({ id: failed })]);
  expect(run()).toContain(`#${passed}`);
});

it('uses the decision time for done and rework and the worker finish time for skipped verification', () => {
  const skipped = 'verification skipped: no configured test command';
  const done = task('done', { updatedAt: cutoff, finishedAt: old, verificationSummary: skipped });
  const rework = task('proposed', { reviewStatus: 'needs_fix', reviewRounds: 1 });
  const checked = task('review', { reviewStatus: 'passed', finishedAt: cutoff, verificationSummary: skipped });
  task('done', { updatedAt: old, reviewRounds: 1 });
  task('done', { updatedAt: '2026-12-11T04:00:00.001Z' });
  task('review', { verificationSummary: 'test failed: verification skipped: example', finishedAt: cutoff });
  expect(JSON.parse(run('--json')).last24h).toEqual({
    done: [expect.objectContaining({ id: done })],
    rework: [expect.objectContaining({ id: rework })],
    verificationSkipped: [expect.objectContaining({ id: checked })],
  });
  expect(run()).toContain(`検証スキップ 1件  #${checked}`);
});

it('shows zeroes for an empty database and rejects unsupported flags', () => {
  expect(run()).toContain('要判断 0件');
  expect(() => run('--days', '2')).toThrow();
});

it('saves private dated and latest reports without disclosing task details', () => {
  task('proposed');
  const text = run('--save');
  for (const file of ['2026-12-11.md', 'latest.md']) {
    const path = join(dir, 'morning', file);
    expect(readFileSync(path, 'utf8')).toContain(text.trim().split('\n')[0]);
    expect(readFileSync(path, 'utf8')).not.toContain('Private');
    expect(statSync(path).mode & 0o777).toBe(0o600);
  }
});
