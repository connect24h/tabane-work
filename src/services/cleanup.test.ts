import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { DEFAULT_AUTONOMY } from '../domain/autonomy.ts';
import { WorkDb } from '../store/work-db.ts';
import { applyCleanup, describeCleanupItem, planCleanup } from './cleanup.ts';

let dir: string;
let repo: string;
let db: WorkDb;
const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf-8' }).trim();

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'tabane-work-cleanup-')));
  repo = join(dir, 'repo');
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  writeFileSync(join(repo, 'tracked'), 'original\n');
  git('add', 'tracked');
  git('commit', '-q', '-m', 'Initial');
  db = new WorkDb(join(dir, 'work.db'));
  db.upsertProject({
    id: 'demo', repoPath: repo, defaultBranch: 'main', priority: 50, concurrency: 5, testCommand: null,
    lintCommand: null, slackChannel: null, quietHours: null, autonomy: DEFAULT_AUTONOMY, enabled: true,
    sourceManifest: null,
  });
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

function task(status: 'done' | 'failed' | 'rejected' | 'running', branch: string, change?: 'commit' | 'dirty') {
  const { id } = db.createTask({
    projectId: 'demo', title: `Task ${branch}`, description: '', kind: 'implement', category: 'test', risk: 'low',
    priority: 50, proposed: false, createdBy: 'user',
  });
  const worktree = join(dir, 'runs', `t${id}`, 'worktree-checkout');
  git('worktree', 'add', '-q', '-b', branch, worktree, 'main');
  if (change === 'commit') {
    writeFileSync(join(worktree, 'tracked'), 'committed\n');
    execFileSync('git', ['-C', worktree, 'commit', '-q', '-am', 'Worker change']);
  }
  if (change === 'dirty') writeFileSync(join(worktree, 'untracked'), 'left over\n');
  const running = db.markTaskRunning(id, {
    worker: 'codex', orchestrator: 'test', pardevRun: 'run', pardevTask: `t${id}`, branch, worktreePath: worktree,
  });
  if (status === 'rejected') db.rejectTask(id, 'not needed');
  else if (status !== 'running') {
    db.markTaskFinished(running, { status, resultSummary: '', verificationSummary: '', exitCode: 0, diffStat: '' });
  }
  return { id, worktree, pardevRun: running.pardevRun, pardevTask: running.pardevTask };
}

const branches = () => git('branch', '--format=%(refname:short)').split('\n').sort();

it('removes clean checkouts of finished tasks and deletes only merged pardev branches', () => {
  const merged = task('done', 'pardev/run/t1');
  const unmerged = task('done', 'pardev/run/t2', 'commit');
  const dirty = task('failed', 'pardev/run/t3', 'dirty');
  const running = task('running', 'pardev/run/t4');
  const userBranch = task('rejected', 'feature/keep');

  const plan = planCleanup(db, { pardevHome: join(dir, 'runs') });
  expect(plan.map(({ taskId, removeWorktree, deleteBranch }) => [taskId, removeWorktree, deleteBranch])).toEqual([
    [merged.id, true, true],
    [unmerged.id, true, false],
    [dirty.id, false, false],
    [userBranch.id, true, false],
  ]);
  expect(plan.find(({ taskId }) => taskId === dirty.id)?.reason).toMatch(/changes/);
  expect(plan.find(({ taskId }) => taskId === unmerged.id)?.reason).toMatch(/not merged/);
  expect(plan.find(({ taskId }) => taskId === userBranch.id)?.reason).toMatch(/not created by tabane-work/);

  applyCleanup(db, plan);
  expect(existsSync(merged.worktree)).toBe(false);
  expect(existsSync(unmerged.worktree)).toBe(false);
  expect(existsSync(dirty.worktree)).toBe(true);
  expect(existsSync(running.worktree)).toBe(true);
  expect(branches()).toEqual(['feature/keep', 'main', 'pardev/run/t2', 'pardev/run/t3', 'pardev/run/t4']);
  expect(db.getTask(merged.id)?.worktreePath).toBeNull();
  expect(db.getTask(dirty.id)?.worktreePath).toBe(dirty.worktree);
  expect(planCleanup(db, { pardevHome: join(dir, 'runs') }).map(({ taskId }) => taskId)).toEqual([dirty.id]);
});

it('skips a checkout whose .git no longer points to its registered admin dir', () => {
  const tampered = task('done', 'pardev/run/t1');
  rmSync(join(tampered.worktree, '.git'));
  mkdirSync(join(tampered.worktree, '.git'));

  const [item] = planCleanup(db, { pardevHome: join(dir, 'runs') });
  expect(item).toMatchObject({ taskId: tampered.id, removeWorktree: false, deleteBranch: false });
  applyCleanup(db, [item!]);
  expect(existsSync(tampered.worktree)).toBe(true);
  expect(branches()).toContain('pardev/run/t1');
});

it('removes the built-in runner review checkout of a finished task', () => {
  const finished = task('running', 'pardev/run/t1');
  db.markTaskFinished(finished, { status: 'review', resultSummary: '', verificationSummary: '', exitCode: 0, diffStat: '1 files changed' });
  db.markReviewRunning(finished.id, { worker: 'agy', pardevRun: 'review', pardevTask: `r${finished.id}-0` });
  db.markReviewFinished(finished.id, { reviewStatus: 'passed', reviewNotes: 'ok' });
  db.markTaskDone(finished.id);
  const review = join(dir, 'runs', 'review', `r${finished.id}-0`, 'worktree-checkout');
  git('worktree', 'add', '-q', '-b', `pardev/review/r${finished.id}-0`, review, 'main');

  const plan = planCleanup(db, { pardevHome: join(dir, 'runs') });
  expect(plan.map(({ worktree }) => worktree)).toEqual([finished.worktree, review]);
  applyCleanup(db, plan);
  expect(existsSync(review)).toBe(false);
  expect(branches()).toEqual(['main']);
});

it('escapes control characters from worker- and git-supplied values in the human-readable plan', () => {
  const esc = String.fromCharCode(0x1b);
  const bel = String.fromCharCode(0x07);
  const red = `${esc}[31m`;
  const link = `${esc}]8;;https://example.invalid${bel}click${esc}]8;;${bel}`;
  const text = describeCleanupItem({
    taskId: 9, kind: 'implementation', worktree: `/srv/${red}checkout`, branch: `pardev/${link}`,
    removeWorktree: false, deleteBranch: false, reason: `not a trusted checkout: fatal: ${red}bad${link}\nforged line`,
  });
  expect(text).not.toContain(esc);
  expect(text).not.toContain(bel);
  expect(text).toContain('\\x1b[31m');
  expect(text).toContain('keep checkout of task #9');
  expect(text.split('\n')).toHaveLength(3);
});
