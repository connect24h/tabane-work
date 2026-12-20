import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { DEFAULT_AUTONOMY } from '../domain/autonomy.ts';
import { WorkDb } from '../store/work-db.ts';
import { applyCleanup, describeCleanupItem, planCleanup } from './cleanup.ts';
import { LOCAL_REVIEW_PATCH } from './local-runner.ts';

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

function reviewCheckout() {
  const implementation = task('running', 'pardev/run/t1');
  db.markTaskFinished(implementation, { status: 'review', resultSummary: '', verificationSummary: '', exitCode: 0, diffStat: '1 files changed' });
  const slug = `r${implementation.id}-0`;
  db.markReviewRunning(implementation.id, { worker: 'agy', pardevRun: 'review', pardevTask: slug });
  const branch = `pardev/review/${slug}`;
  const review = join(dir, 'runs', 'review', slug, 'worktree-checkout');
  git('worktree', 'add', '-q', '-b', branch, review, 'main');
  writeFileSync(join(review, LOCAL_REVIEW_PATCH), 'review patch\n');
  return { implementation, review, branch };
}

function finishedReview() {
  const fixture = reviewCheckout();
  db.markReviewFinished(fixture.implementation.id, { reviewStatus: 'passed', reviewNotes: 'ok' });
  db.markTaskDone(fixture.implementation.id);
  return fixture;
}

it('removes a review checkout that only holds the patch the built-in runner placed there', () => {
  const { implementation, review } = finishedReview();
  const plan = planCleanup(db, { pardevHome: join(dir, 'runs') });
  expect(plan.map(({ worktree }) => worktree)).toEqual([implementation.worktree, review]);
  expect(plan.find(({ kind }) => kind === 'review')).toMatchObject({ removeWorktree: true, deleteBranch: true });
  applyCleanup(db, plan);
  expect(existsSync(review)).toBe(false);
  expect(branches()).toEqual(['main']);
});

it('plans to keep a running review when its task was manually marked done', () => {
  const { implementation, review } = reviewCheckout();
  db.markTaskDone(implementation.id);

  const plan = planCleanup(db, { pardevHome: join(dir, 'runs') });
  expect(plan.find(({ kind }) => kind === 'review')).toMatchObject({
    worktree: review, removeWorktree: false, deleteBranch: false, reason: 'the review is still running',
  });
});

it('keeps a running review when applying a previously approved removal', () => {
  const { implementation, review, branch } = reviewCheckout();
  db.markTaskDone(implementation.id);

  applyCleanup(db, [{
    taskId: implementation.id, kind: 'review', worktree: review, branch, removeWorktree: true, deleteBranch: true,
  }]);
  expect(existsSync(review)).toBe(true);
  expect(branches()).toContain(branch);
});

it.each([
  ['another untracked file', (review: string) => writeFileSync(join(review, 'notes'), 'reviewer output\n')],
  ['a tracked change', (review: string) => writeFileSync(join(review, 'tracked'), 'edited\n')],
  ['the patch staged for commit', (review: string) => git('-C', review, 'add', '--', LOCAL_REVIEW_PATCH)],
  ['a staged change reverted in the checkout', (review: string) => {
    writeFileSync(join(review, 'tracked'), 'staged edit\n');
    git('-C', review, 'add', '--', 'tracked');
    writeFileSync(join(review, 'tracked'), 'original\n');
  }],
  ['the patch name in a subdirectory', (review: string) => {
    mkdirSync(join(review, 'sub'));
    writeFileSync(join(review, 'sub', LOCAL_REVIEW_PATCH), 'nested\n');
  }],
  ['the patch name replaced by a symlink', (review: string) => {
    rmSync(join(review, LOCAL_REVIEW_PATCH));
    symlinkSync('tracked', join(review, LOCAL_REVIEW_PATCH));
  }],
] as const)('keeps a review checkout with %s at planning and removal', (_label, change) => {
  const { review, branch } = finishedReview();
  const options = { pardevHome: join(dir, 'runs') };
  const cleanPlan = planCleanup(db, options);
  expect(cleanPlan.find(({ kind }) => kind === 'review')).toMatchObject({ removeWorktree: true, deleteBranch: true });

  change(review);

  const plan = planCleanup(db, options);
  expect(plan.find(({ kind }) => kind === 'review')).toMatchObject({ removeWorktree: false, deleteBranch: false });
  applyCleanup(db, cleanPlan);
  expect(existsSync(review)).toBe(true);
  expect(branches()).toContain(branch);
});

it('does not treat the review patch name as placed in an implementation checkout', () => {
  const finished = task('done', 'pardev/run/t1');
  writeFileSync(join(finished.worktree, LOCAL_REVIEW_PATCH), 'worker output\n');

  const [item] = planCleanup(db, { pardevHome: join(dir, 'runs') });
  expect(item).toMatchObject({ taskId: finished.id, kind: 'implementation', removeWorktree: false });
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
