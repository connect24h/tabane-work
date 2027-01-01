import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DEFAULT_AUTONOMY } from '../domain/autonomy.ts';
import { WorkDb } from '../store/work-db.ts';
import { applyCleanup, describeCleanupItem, planCleanup, runCleanup, summarizeCleanup } from './cleanup.ts';
import { syncRunningReviews } from './dispatcher.ts';
import { SAFE_GIT_ARGS } from './git-safety.ts';
import { externalCheckoutRoot } from './limits.ts';
import { LOCAL_REVIEW_PATCH } from './local-runner.ts';
import { openTrustedWorktree } from './pardev-worktree.ts';
import { prepareSiblingFileDeps } from './sibling-file-deps.ts';
import { verifyWorktree } from './worktree-verification.ts';

let dir: string;
let repo: string;
let db: WorkDb;
const git = (...args: string[]) => execFileSync('git', [...SAFE_GIT_ARGS, '-C', repo, ...args], { encoding: 'utf-8' }).trim();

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
  return projectTask('demo', { status, branch, change });
}

function projectTask(projectId: string, { status, branch, change }: {
  status: 'done' | 'failed' | 'rejected' | 'running';
  branch: string;
  change?: 'commit' | 'dirty' | undefined;
}) {
  const { id } = db.createTask({
    projectId, title: `Task ${branch}`, description: '', kind: 'implement', category: 'test', risk: 'low',
    priority: 50, proposed: false, createdBy: 'user',
  });
  const worktree = join(dir, 'runs', `t${id}`, 'worktree-checkout');
  git('worktree', 'add', '-q', '-b', branch, worktree, 'main');
  if (change === 'commit') {
    writeFileSync(join(worktree, 'tracked'), 'committed\n');
    execFileSync('git', [...SAFE_GIT_ARGS, '-C', worktree, 'commit', '-q', '-am', 'Worker change']);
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

it('skips a plan when a retry has replaced the checkout', () => {
  const old = task('failed', 'old');
  const plan = planCleanup(db, { pardevHome: join(dir, 'runs') });
  const path = join(dir, 'retry');
  git('worktree', 'add', '-q', '-b', 'retry', path, 'main');
  db.approveTask(old.id);
  const next = db.markTaskRunning(old.id, {
    worker: 'codex', orchestrator: 'test', pardevRun: 'new', pardevTask: 'retry', branch: 'retry', worktreePath: path,
  });
  db.markTaskFinished(next, { status: 'done', resultSummary: '', verificationSummary: '', exitCode: 0, diffStat: '' });
  expect(runCleanup(db, plan)).toMatchObject([{ result: 'skipped', removeWorktree: false, reason: 'a newer run has replaced the checkout' }]);
  expect(db.getTask(old.id)?.worktreePath).toBe(path);
  expect(existsSync(path)).toBe(true);
  expect(existsSync(old.worktree)).toBe(true);
});

const branches = () => git('branch', '--format=%(refname:short)').split('\n').sort();

it.each(['before', 'after'])('keeps the branch when the default branch disappears %s planning', (when) => {
  git('branch', 'old-default');
  db.upsertProject({ ...db.getProject('demo')!, id: 'other', defaultBranch: 'old-default' });
  const first = projectTask('other', { status: 'done', branch: 'pardev/run/t1' });
  const second = task('done', 'pardev/run/t2');
  if (when === 'before') git('branch', '-d', 'old-default');
  const plan = planCleanup(db, { pardevHome: join(dir, 'runs') });
  expect(plan[0]?.deleteBranch).toBe(when === 'after');
  if (when === 'after') git('branch', '-d', 'old-default');

  expect(runCleanup(db, plan)).toMatchObject([
    { taskId: first.id, result: 'removed', removeWorktree: true, deleteBranch: false, reason: expect.stringMatching(/merge/) },
    { taskId: second.id, result: 'removed', deleteBranch: true },
  ]);
  expect(branches()).toEqual(['main', 'pardev/run/t1']);
});

it('continues when a checkout disappears after planning', () => {
  const missing = task('done', 'pardev/run/t1');
  const healthy = task('done', 'pardev/run/t2');
  const plan = planCleanup(db, { pardevHome: join(dir, 'runs') });
  git('worktree', 'remove', missing.worktree);

  expect(runCleanup(db, plan)).toMatchObject([
    { taskId: missing.id, result: 'failed', removeWorktree: false, deleteBranch: false, reason: expect.any(String) },
    { taskId: healthy.id, result: 'removed', deleteBranch: true },
  ]);
  expect(existsSync(healthy.worktree)).toBe(false);
  expect(branches()).toEqual(['main', 'pardev/run/t1']);
});

it('reports the removed checkout and continues when branch deletion fails', () => {
  const first = task('done', 'pardev/run/t1');
  const second = task('done', 'pardev/run/t2');
  const plan = planCleanup(db, { pardevHome: join(dir, 'runs') });
  writeFileSync(join(repo, '.git', 'refs', 'heads', 'pardev', 'run', 't1.lock'), '');

  expect(runCleanup(db, plan)).toMatchObject([
    { taskId: first.id, result: 'removed', removeWorktree: true, deleteBranch: false,
      planned: { deleteBranch: true }, reason: expect.stringMatching(/delete/) },
    { taskId: second.id, result: 'removed', deleteBranch: true },
  ]);
  expect(existsSync(first.worktree)).toBe(false);
  expect(branches()).toEqual(['main', 'pardev/run/t1']);
});

it.each([false, true])('removes verified sibling copies with archiveDirty=%s', (archiveDirty) => {
  const source = join(dir, 'shared', 'lib');
  mkdirSync(source, { recursive: true });
  writeFileSync(join(source, 'index.js'), 'first');
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ dependencies: { lib: 'file:../shared/lib' } }));
  writeFileSync(join(source, 'package.json'), JSON.stringify({ name: 'lib' }));
  writeFileSync(join(repo, 'pnpm-lock.yaml'), 'fixture lockfile');
  git('add', 'package.json', 'pnpm-lock.yaml');
  git('commit', '-qm', 'Add sibling dependency');
  const { worktree } = task('done', 'pardev/run/t1', archiveDirty ? 'dirty' : undefined);
  const copy = join(worktree, '..', 'shared', 'lib');
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'pnpm'), '#!/bin/sh\ntest "$(cat ../shared/lib/index.js)" = fresh\n', { mode: 0o700 });
  vi.stubEnv('TABANE_WORK_TMP_DIR', dir);
  vi.stubEnv('PATH', `${bin}:${process.env.PATH}`);
  try {
    expect(prepareSiblingFileDeps(repo, worktree)).toEqual([]);
    writeFileSync(join(source, 'index.js'), 'fresh');
    const project = db.getProject('demo')!;
    expect(verifyWorktree({
      ...project, testCommand: 'test "$(cat ../shared/lib/index.js)" = fresh',
      autonomy: { ...project.autonomy, run_tests: 'auto' },
    }, openTrustedWorktree(repo, worktree))).toMatchObject({ passed: true });
    expect(statSync(copy).mode & 0o777).toBe(0o555);
    if (archiveDirty) {
      expect(applyCleanup(db, planCleanup(db, { archiveDirty, archiveDir: copy }))).toEqual([
        expect.objectContaining({ reason: expect.stringContaining('dependency copies marked for removal') }),
      ]);
      expect(existsSync(worktree)).toBe(true);
      expect(existsSync(copy)).toBe(true);
    }
    const archiveDir = join(dir, 'archives');
    expect(applyCleanup(db, planCleanup(db, { archiveDirty, archiveDir }))).toEqual([]);
    expect(existsSync(worktree)).toBe(false);
    expect(existsSync(copy)).toBe(false);
    expect(existsSync(archiveDir)).toBe(archiveDirty);
    expect(readFileSync(join(source, 'index.js'), 'utf-8')).toBe('fresh');
  } finally {
    vi.unstubAllEnvs();
    if (existsSync(copy)) chmodSync(copy, 0o700);
  }
// Runs many git and shell processes, which exceeds the default 5 s limit on a loaded host.
}, 30_000);

it('archives a finished checkout before removing it, preserving binary changes and excluding ignored files', () => {
  writeFileSync(join(repo, '.gitignore'), 'node_modules/\n');
  git('add', '.gitignore');
  git('commit', '-qm', 'Ignore dependencies');
  const finished = task('done', 'pardev/run/t1', 'dirty');
  writeFileSync(join(finished.worktree, 'tracked'), 'edited\n');
  writeFileSync(join(finished.worktree, 'binary'), Buffer.from([0, 255]));
  git('-C', finished.worktree, 'add', 'binary');
  writeFileSync(join(finished.worktree, '.gitignore'), 'node_modules/\nlocal-cache/\n');
  for (const ignored of ['node_modules', 'local-cache']) {
    mkdirSync(join(finished.worktree, ignored));
    writeFileSync(join(finished.worktree, ignored, 'dep.js'), 'ignored');
  }
  const archiveDir = join(dir, 'archives');
  const options = { archiveDirty: true, archiveDir };
  const plan = planCleanup(db, options);
  expect(describeCleanupItem(plan[0]!)).toContain('archive and remove');
  expect(existsSync(archiveDir)).toBe(false);
  applyCleanup(db, plan);

  const archive = join(archiveDir, 'run-t1.tar.gz');
  expect(statSync(archiveDir).mode & 0o777).toBe(0o700);
  const list = execFileSync('tar', ['-tzf', archive], { encoding: 'utf-8' });
  expect(list.split('\n')).toEqual(expect.arrayContaining(['changes.patch', 'meta.json', 'untracked']));
  expect(list).not.toMatch(/node_modules|local-cache/);
  const extract = (name: string) => execFileSync('tar', ['-xOzf', archive, name], { encoding: 'utf-8' });
  expect(extract('changes.patch')).toContain('+edited');
  expect(extract('changes.patch')).toContain('GIT binary patch');
  expect(extract('untracked')).toBe('left over\n');
  expect(JSON.parse(extract('meta.json'))).toMatchObject({
    taskId: finished.id, projectId: 'demo', branch: 'pardev/run/t1', baseCommit: git('rev-parse', 'HEAD'),
    archivedAt: expect.any(String),
  });
  expect(existsSync(finished.worktree)).toBe(false);
});

it('keeps the dirty checkout if archive creation fails and reports the error', () => {
  const finished = task('failed', 'pardev/run/t1', 'dirty');
  const archiveDir = join(dir, 'not-a-directory');
  writeFileSync(archiveDir, 'existing file');
  const options = { archiveDirty: true, archiveDir };
  expect(applyCleanup(db, planCleanup(db, options))).toEqual([
    expect.objectContaining({ taskId: finished.id, reason: expect.stringContaining('could not archive') }),
  ]);
  expect(existsSync(finished.worktree)).toBe(true);
  expect(branches()).toContain('pardev/run/t1');
});

it('keeps a populated submodule checkout whose contents cannot be preserved by a superproject patch', () => {
  const { id, worktree } = task('failed', 'pardev/run/t1', 'dirty');
  const nested = join(worktree, 'nested');
  execFileSync('git', ['init', '-q', nested]);
  const head = git('rev-parse', 'HEAD');
  git('-C', worktree, 'update-index', '--add', '--cacheinfo', `160000,${head},nested`);
  writeFileSync(join(nested, 'local.txt'), 'keep this submodule work');

  const options = { archiveDirty: true, archiveDir: join(dir, 'archives') };
  expect(applyCleanup(db, planCleanup(db, options))).toEqual([
    expect.objectContaining({ taskId: id, reason: expect.stringContaining('submodule') }),
  ]);
  expect(existsSync(join(nested, 'local.txt'))).toBe(true);
});

it('uses a suffix when the archive already exists', () => {
  const finished = task('rejected', 'pardev/run/t1', 'dirty');
  const archiveDir = join(dir, 'archives');
  mkdirSync(archiveDir);
  const previous = join(archiveDir, 'run-t1.tar.gz');
  writeFileSync(previous, 'previous archive');
  const options = { archiveDirty: true, archiveDir };
  applyCleanup(db, planCleanup(db, options));
  expect(readFileSync(previous, 'utf-8')).toBe('previous archive');
  expect(existsSync(join(archiveDir, 'run-t1-1.tar.gz'))).toBe(true);
  expect(existsSync(finished.worktree)).toBe(false);
});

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

function reviewCheckout(external = false) {
  const implementation = task('running', 'pardev/run/t1');
  db.markTaskFinished(implementation, { status: 'review', resultSummary: '', verificationSummary: '', exitCode: 0, diffStat: '1 files changed' });
  const slug = `r${implementation.id}-0`;
  db.markReviewRunning(implementation.id, { worker: 'agy', pardevRun: 'review', pardevTask: slug });
  const branch = `pardev/review/${slug}`;
  const metadata = join(dir, 'runs', 'review', slug);
  const review = external ? join(externalCheckoutRoot(repo), 'review', slug) : join(metadata, 'worktree-checkout');
  git('worktree', 'add', '-q', '-b', branch, review, 'main');
  if (external) {
    mkdirSync(metadata, { recursive: true });
    writeFileSync(join(metadata, 'worktree'), review);
    writeFileSync(join(metadata, 'branch'), branch);
  } else {
    writeFileSync(join(review, LOCAL_REVIEW_PATCH), 'review patch\n');
  }
  return { implementation, review, branch, metadata };
}

function finishedReview(external = false) {
  const fixture = reviewCheckout(external);
  db.markReviewFinished(fixture.implementation.id, { reviewStatus: 'passed', reviewNotes: 'ok' });
  db.markTaskDone(fixture.implementation.id);
  return fixture;
}

it('cleans sibling copies from a finished external review checkout', () => {
  const { review } = finishedReview(true);
  mkdirSync(join(dir, 'lib'));
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ dependencies: { lib: 'file:../lib' } }));
  writeFileSync(join(join(dir, 'lib'), 'package.json'), JSON.stringify({ name: 'lib' }));
  expect(prepareSiblingFileDeps(repo, review)).toEqual([]);
  const copy = join(review, '..', 'lib');
  try {
    const plan = planCleanup(db, { pardevHome: join(dir, 'runs') });
    expect(plan.find(({ kind }) => kind === 'review')).toMatchObject({ worktree: review, removeWorktree: true });
    expect(applyCleanup(db, plan)).toEqual([]);
    expect(existsSync(review)).toBe(false);
    expect(existsSync(copy)).toBe(false);
  } finally {
    if (existsSync(copy)) chmodSync(copy, 0o700);
  }
});

it('removes a review checkout that only holds the patch the built-in runner placed there', () => {
  const { implementation, review } = finishedReview();
  const plan = planCleanup(db, { pardevHome: join(dir, 'runs') });
  expect(plan.map(({ worktree }) => worktree)).toEqual([implementation.worktree, review]);
  expect(plan.find(({ kind }) => kind === 'review')).toMatchObject({ removeWorktree: true, deleteBranch: true });
  applyCleanup(db, plan);
  expect(existsSync(review)).toBe(false);
  expect(branches()).toEqual(['main']);
});

it.each(['done', 'rejected'])('keeps a live implementation worker after manual %s until it exits', (status) => {
  const branch = 'pardev/run/t1';
  const { id, worktree } = task('running', branch);
  const metadata = join(worktree, '..');
  writeFileSync(join(metadata, 'state'), 'running');
  writeFileSync(join(metadata, 'pid'), String(process.pid));
  if (status === 'done') db.markTaskDone(id);
  else db.rejectTask(id, 'not needed');

  const options = { pardevHome: join(dir, 'runs') };
  expect(planCleanup(db, options)).toMatchObject([{
    removeWorktree: false, deleteBranch: false, reason: 'the implementation worker is still running',
  }]);
  expect(db.getTask(id)?.worktreePath).toBe(worktree);
  expect(branches()).toContain(branch);

  // A detached worker can die without updating its status files.
  const probe = vi.spyOn(process, 'kill').mockImplementation(() => {
    throw Object.assign(new Error('No such process'), { code: 'ESRCH' });
  });
  try {
    expect(runCleanup(db, planCleanup(db, options))).toMatchObject([{ result: 'removed', deleteBranch: true }]);
  } finally {
    probe.mockRestore();
  }
  expect(existsSync(worktree)).toBe(false);
  expect(db.getTask(id)?.worktreePath).toBeNull();
  expect(branches()).toEqual(['main']);
});

it.each(['', String(process.pid), 'invalid', '0', '01', '2147483648'])(
  'protects a rejected checkout at planning and apply with running worker PID %s',
  (pid) => {
    const branch = 'pardev/run/t1';
    const { id, worktree } = task('rejected', branch, 'dirty');
    const archiveDir = join(dir, 'archives');
    const options = { pardevHome: join(dir, 'runs'), archiveDirty: true, archiveDir };
    const plan = planCleanup(db, options);
    expect(plan).toMatchObject([{ removeWorktree: true, deleteBranch: true, archiveDir }]);

    writeFileSync(join(worktree, '..', 'state'), 'running');
    if (pid) writeFileSync(join(worktree, '..', 'pid'), pid);
    const kept = { removeWorktree: false, deleteBranch: false, reason: 'the implementation worker is still running' };
    const replanned = planCleanup(db, options);
    expect(runCleanup(db, plan)).toMatchObject([{ result: 'skipped', ...kept }]);
    expect(replanned).toMatchObject([kept]);
    expect(existsSync(archiveDir)).toBe(false);
    expect(readFileSync(join(worktree, 'untracked'), 'utf-8')).toBe('left over\n');
    expect(db.getTask(id)?.worktreePath).toBe(worktree);
    expect(branches()).toContain(branch);
  },
);

it.each(['done', 'rejected'] as const)('keeps a live external implementation worker after manual %s until it exits', (status) => {
  const branch = 'pardev/tw-external/t1';
  const { id } = db.createTask({
    projectId: 'demo', title: 'External', description: '', kind: 'implement', category: 'test', risk: 'low',
    priority: 50, proposed: false, createdBy: 'user',
  });
  // The external runner places the checkout beside the repository and keeps state and PID under the run root.
  const worktree = join(externalCheckoutRoot(repo), 'tw-external', `t${id}`);
  git('worktree', 'add', '-q', '-b', branch, worktree, 'main');
  writeFileSync(join(worktree, 'untracked'), 'in progress\n');
  db.markTaskRunning(id, {
    worker: 'codex', orchestrator: 'test', pardevRun: 'tw-external', pardevTask: `t${id}`, branch, worktreePath: worktree,
  });
  const metadata = join(dir, 'runs', 'tw-external', `t${id}`);
  mkdirSync(metadata, { recursive: true });
  writeFileSync(join(metadata, 'state'), 'running');
  if (status === 'done') db.markTaskDone(id);
  else db.rejectTask(id, 'not needed');

  const archiveDir = join(dir, 'archives');
  const options = { pardevHome: join(dir, 'runs'), archiveDirty: true, archiveDir };
  const kept = { removeWorktree: false, deleteBranch: false, reason: 'the implementation worker is still running' };
  // Before the PID is written, and while the recorded process is alive.
  expect(planCleanup(db, options)).toMatchObject([kept]);
  writeFileSync(join(metadata, 'pid'), String(process.pid));
  expect(planCleanup(db, options)).toMatchObject([kept]);

  const probe = vi.spyOn(process, 'kill').mockImplementation(() => {
    throw Object.assign(new Error('No such process'), { code: 'ESRCH' });
  });
  let plan;
  try {
    plan = planCleanup(db, options);
  } finally {
    probe.mockRestore();
  }
  expect(plan).toMatchObject([{ removeWorktree: true, archiveDir }]);
  // The worker is alive again when the plan is applied.
  expect(runCleanup(db, plan)).toMatchObject([{ result: 'skipped', ...kept }]);
  expect(existsSync(archiveDir)).toBe(false);
  expect(readFileSync(join(worktree, 'untracked'), 'utf-8')).toBe('in progress\n');
  expect(db.getTask(id)?.worktreePath).toBe(worktree);
  expect(branches()).toContain(branch);

  writeFileSync(join(metadata, 'state'), 'done');
  const gone = vi.spyOn(process, 'kill').mockImplementation(() => {
    throw Object.assign(new Error('No such process'), { code: 'ESRCH' });
  });
  try {
    expect(runCleanup(db, planCleanup(db, options))).toMatchObject([{ result: 'archived', deleteBranch: true }]);
  } finally {
    gone.mockRestore();
  }
  expect(existsSync(worktree)).toBe(false);
  expect(db.getTask(id)?.worktreePath).toBeNull();
  expect(branches()).toEqual(['main']);
});

it.each([
  ['done', ''], ['rejected', ''], ['done', 'running'], ['rejected', 'running'],
] as const)('protects a review after manual %s until its PID disappears with state "%s"', (status, state) => {
  const { implementation: { id }, review, branch, metadata } = reviewCheckout();
  const options = { pardevHome: join(dir, 'runs') };
  const closed = status === 'done' ? db.markTaskDone(id, 'accepted') : db.rejectTask(id, 'declined');
  const now = new Date(Date.parse(closed.updatedAt) + 120_000);
  const decision = { status, resultSummary: closed.resultSummary, updatedAt: closed.updatedAt, finishedAt: closed.finishedAt };
  const removal = { taskId: id, kind: 'review', runId: 'review', worktree: review, branch, removeWorktree: true, deleteBranch: true } as const;
  writeFileSync(join(metadata, 'pid'), String(process.pid));
  if (state) writeFileSync(join(metadata, 'state'), state);
  syncRunningReviews(db, { ...options, now });
  expect(db.getTask(id)).toMatchObject({ ...decision, reviewStatus: 'running' });
  expect(planCleanup(db, options).find(({ kind }) => kind === 'review')).toMatchObject({
    removeWorktree: false, deleteBranch: false, reason: 'the review is still running',
  });
  expect(runCleanup(db, [removal])).toMatchObject([{ result: 'skipped' }]);
  expect(existsSync(review)).toBe(true);
  expect(branches()).toContain(branch);

  const probe = vi.spyOn(process, 'kill').mockImplementation(() => {
    throw Object.assign(new Error('No such process'), { code: 'ESRCH' });
  });
  try {
    syncRunningReviews(db, { ...options, now });
    expect(probe).toHaveBeenCalledWith(process.pid, 0);
  } finally {
    probe.mockRestore();
  }
  expect(db.getTask(id)).toMatchObject({ ...decision, reviewStatus: 'error' });
  expect(planCleanup(db, options)).toContainEqual(expect.objectContaining(removal));
  expect(runCleanup(db, [removal])).toMatchObject([{ result: 'removed' }]);
  expect(existsSync(review)).toBe(false);
  expect(branches()).not.toContain(branch);
});

it.each(['done', 'rejected'] as const)('keeps manual %s when a completed review asks for rework', (status) => {
  const { implementation: { id }, metadata, review } = reviewCheckout();
  const options = { pardevHome: join(dir, 'runs') };
  const closed = status === 'done' ? db.markTaskDone(id, 'accepted') : db.rejectTask(id, 'declined');
  const now = new Date(Date.parse(closed.updatedAt) + 120_000);
  const expectedRun = { pardevRun: 'review', pardevTask: `r${id}-0` };
  for (const stale of [{ ...expectedRun, pardevRun: 'other' }, { ...expectedRun, pardevTask: 'r1-1' }]) {
    expect(db.finishClosedReview(id, { status, expectedRun: stale, reviewStatus: 'passed', reviewNotes: 'stale' })).toBe(false);
  }
  syncRunningReviews(db, { ...options, now });
  expect(db.getTask(id)).toEqual(closed);
  writeFileSync(join(metadata, 'state'), 'running');
  writeFileSync(join(metadata, 'pid'), '0');
  syncRunningReviews(db, { ...options, now });
  expect(db.getTask(id)).toEqual(closed);

  writeFileSync(join(metadata, 'exit'), '0');
  writeFileSync(join(metadata, 'result.md'), JSON.stringify({ verdict: 'NEEDS_FIX', summary: 'Fix', issues: ['Add tests'] }));
  writeFileSync(join(metadata, 'state'), 'done');
  expect(syncRunningReviews(db, { ...options, now })).toEqual([{ taskId: id, status, reviewStatus: 'needs_fix' }]);
  expect(db.getTask(id)).toEqual({ ...closed, reviewStatus: 'needs_fix', reviewNotes: 'Fix\n- Add tests' });
  expect(syncRunningReviews(db, { ...options, now })).toEqual([]);
  writeFileSync(join(review, 'notes'), 'untracked');
  expect(planCleanup(db, options).find(({ kind }) => kind === 'review')).toMatchObject({
    removeWorktree: false, deleteBranch: false, reason: 'the checkout has uncommitted changes or untracked files',
  });
});

it('plans to keep a running review when its task was manually marked done', () => {
  const { implementation, review } = reviewCheckout();
  writeFileSync(join(review, 'notes'), 'review still running');
  db.markTaskDone(implementation.id);

  const plan = planCleanup(db, { pardevHome: join(dir, 'runs'), archiveDirty: true });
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

function supersededRun(id: number, run: string, slug: string, options: { exit?: string; pid?: string; file?: string } = {}) {
  const metadata = join(dir, 'runs', run, slug);
  const worktree = join(metadata, 'worktree-checkout');
  const branch = `pardev/${run}/${slug}`;
  git('worktree', 'add', '-q', '-b', branch, worktree, 'main');
  if (options.exit !== '') writeFileSync(join(metadata, 'exit'), options.exit ?? '0');
  if (options.pid) writeFileSync(join(metadata, 'pid'), options.pid);
  if (options.file) writeFileSync(join(worktree, options.file), 'left over\n');
  return { id, worktree, branch };
}

it('archives and removes checkouts of earlier runs while the task itself is still open', () => {
  const current = task('running', 'pardev/run/t1');
  const work = supersededRun(current.id, 'tw-old', `t${current.id}`, { file: 'untracked' });
  const review = supersededRun(current.id, 'tw-old', `r${current.id}-0-retry1`, { file: LOCAL_REVIEW_PATCH });
  const archiveDir = join(dir, 'archives');
  const options = { pardevHome: join(dir, 'runs'), archiveDirty: true, archiveDir };

  expect(applyCleanup(db, planCleanup(db, options))).toEqual([]);
  expect(existsSync(work.worktree)).toBe(false);
  expect(existsSync(review.worktree)).toBe(false);
  expect(existsSync(join(archiveDir, `tw-old-t${current.id}.tar.gz`))).toBe(true);
  expect(existsSync(join(archiveDir, `tw-old-r${current.id}-0-retry1.tar.gz`))).toBe(false);
  expect(existsSync(current.worktree)).toBe(true);
  expect(db.getTask(current.id)?.worktreePath).toBe(current.worktree);
  expect(branches()).toEqual(['main', 'pardev/run/t1']);
});

it('keeps the recorded checkout of a finished task when only an earlier run is removed', () => {
  const finished = task('done', 'pardev/run/t1', 'dirty');
  const old = supersededRun(finished.id, 'tw-old', `t${finished.id}`);
  applyCleanup(db, planCleanup(db, { pardevHome: join(dir, 'runs') }));
  expect(existsSync(old.worktree)).toBe(false);
  expect(db.getTask(finished.id)?.worktreePath).toBe(finished.worktree);
});

it('keeps earlier runs with changes unless archiving is requested', () => {
  const current = task('running', 'pardev/run/t1');
  const old = supersededRun(current.id, 'tw-old', `t${current.id}`, { file: 'untracked' });
  const plan = planCleanup(db, { pardevHome: join(dir, 'runs') });
  expect(plan).toEqual([expect.objectContaining({ removeWorktree: false, reason: expect.stringMatching(/changes/) })]);
  applyCleanup(db, plan);
  expect(existsSync(old.worktree)).toBe(true);
});

it('ignores unfinished runs, live workers, unknown tasks and runs not started by tabane-work', () => {
  const { id } = task('running', 'pardev/run/t1');
  supersededRun(id, 'tw-starting', `t${id}`, { exit: '' });
  supersededRun(id, 'tw-live', `t${id}`, { pid: String(process.pid) });
  supersededRun(id, 'tw-unknown', 't999');
  supersededRun(id, 'manual', `t${id}`);
  expect(planCleanup(db, { pardevHome: join(dir, 'runs') })).toEqual([]);
});

it('keeps an earlier run that became the recorded checkout after planning', () => {
  const { id } = db.createTask({
    projectId: 'demo', title: 'Retry', description: '', kind: 'implement', category: 'test', risk: 'low',
    priority: 50, proposed: false, createdBy: 'user',
  });
  const old = supersededRun(id, 'tw-old', `t${id}`);
  const plan = planCleanup(db, { pardevHome: join(dir, 'runs') });
  expect(plan).toEqual([expect.objectContaining({ taskId: id, removeWorktree: true })]);
  db.markTaskRunning(id, {
    worker: 'codex', orchestrator: 'test', pardevRun: 'tw-old', pardevTask: `t${id}`, branch: old.branch, worktreePath: old.worktree,
  });
  applyCleanup(db, plan);
  expect(existsSync(old.worktree)).toBe(true);
});

it('reports what happened to each planned checkout, separately from the plan', () => {
  const clean = task('done', 'pardev/run/t1');
  const edited = task('done', 'pardev/run/t2');
  const reused = task('done', 'pardev/run/t3');
  const dirty = task('failed', 'pardev/run/t4', 'dirty');
  const plan = planCleanup(db, { pardevHome: join(dir, 'runs') });
  expect(plan.map(({ removeWorktree }) => removeWorktree)).toEqual([true, true, true, false]);

  // After the plan: one checkout gets a new file, and one task starts running again.
  writeFileSync(join(edited.worktree, 'late'), 'added after the plan\n');
  const getTask = db.getTask.bind(db);
  vi.spyOn(db, 'getTask').mockImplementation((id) => {
    const found = getTask(id);
    return found && id === reused.id ? { ...found, status: 'running' } : found;
  });

  const outcomes = runCleanup(db, plan);
  expect(outcomes.map(({ taskId, result, removeWorktree, deleteBranch, planned }) => [taskId, result, removeWorktree, deleteBranch, planned])).toEqual([
    [clean.id, 'removed', true, true, { removeWorktree: true, deleteBranch: true }],
    [edited.id, 'skipped', false, false, { removeWorktree: true, deleteBranch: true }],
    [reused.id, 'skipped', false, false, { removeWorktree: true, deleteBranch: true }],
    [dirty.id, 'kept', false, false, { removeWorktree: false, deleteBranch: false }],
  ]);
  expect(outcomes[1]!.reason).toMatch(/changed after the plan/);
  expect(outcomes[2]!.reason).toMatch(/no longer finished/);
  expect([existsSync(clean.worktree), existsSync(edited.worktree), existsSync(reused.worktree), existsSync(dirty.worktree)]).toEqual([false, true, true, true]);
  expect(branches()).toEqual(['main', 'pardev/run/t2', 'pardev/run/t3', 'pardev/run/t4']);
  vi.restoreAllMocks();
  expect(summarizeCleanup(outcomes)).toEqual({ planned: 4, removed: 1, archived: 0, kept: 1, skipped: 2, failed: 0 });
  expect(describeCleanupItem(outcomes[1]!)).toContain('skipped checkout');
});

it('marks an archive failure as failed and an archived checkout as archived', () => {
  const dirty = task('failed', 'pardev/run/t1', 'dirty');
  const archiveDir = join(dir, 'archive');
  const options = { pardevHome: join(dir, 'runs'), archiveDirty: true, archiveDir };
  const blocked = join(dir, 'blocked');
  writeFileSync(blocked, 'a file where a directory is needed\n');
  const failed = runCleanup(db, planCleanup(db, { ...options, archiveDir: blocked }));
  expect(failed.map(({ result, removeWorktree, planned }) => [result, removeWorktree, planned.removeWorktree])).toEqual([['failed', false, true]]);
  expect(existsSync(dirty.worktree)).toBe(true);
  const done = runCleanup(db, planCleanup(db, options));
  expect(done.map(({ result, removeWorktree }) => [result, removeWorktree])).toEqual([['archived', true]]);
  expect(existsSync(dirty.worktree)).toBe(false);
});
